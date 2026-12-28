import {
  makeScopeId,
  soleBindingDefinition,
  type BindingRef,
  type CallResultAssignmentSite,
  type IndexOperand,
  type ParsedFile,
  type Range,
  type ReferenceSite,
  type Scope,
  type ScopeId,
  type ScopeTree,
  type SymbolDefinition,
  type TypeBindingTakeover,
  type TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import {
  bindsTypeParameter,
  findAllCallableBindingsInScope,
  findClassBindingInScope,
  findReceiverTypeBinding,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import { sourceRangeKey, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { indexAccessRoute } from '../../scope-resolution/passes/index-access.js';
import { savedIndexElement, validateTsIndexElement } from './index-operand.js';
import { atSource, indexedOwners, uniqueDeclaration } from './index-signatures.js';
import {
  PROMISE_APPLICATION,
  awaitedBinding,
  classMemberSide,
  classScope,
  shadowsPromiseName,
  tsAwaitedType,
  constructorParameterScope,
  mayHaveParameterProperty,
} from './awaited.js';
import { canonicalTypeScriptName } from './identifiers.js';
import { isTypeKeyword, literalValue, resultTypeArgument } from './argument-evidence.js';
import { singleReturnExpression } from './default-factory.js';
import { nonNullableArms, stripNullableUnion, tsQualifiedTypeLookupSpelling } from './interpret.js';
import { newExprConstructorName } from './param-destructuring.js';
import { declarationScope, memberShape } from './module-kind.js';
import { declaredConstruction } from './class-values.js';
import { classValue } from './global-declarations.js';
import { genericArgumentName } from './local-loaders.js';
import {
  acceptsGenericMethodCall,
  acceptsMethodResultTypes,
  hasTypedRestSignature,
  methodOnClassSide,
  nestedLiteralTargets,
  rejectsFunctionCall,
  classParameterResult,
  declaredGenericResult,
  resultBases,
  primitiveTypes,
  receiverCallProducer,
  resolveTsOverloadSet,
  rememberInterfaceGuard,
  selectTsPrimitiveOverload,
  refineLiteralConstructions,
  rememberGenericWrite,
} from './call-arguments.js';
import {
  appliedImportReceiver,
  guardedCallBinding,
  guardedReceiverBinding,
  privateMemberOwner,
  projectedOwner,
  primitiveResultAlias,
} from './type-projections.js';
import { INTERSECTION_LIMIT, projectionDeclarations } from './projection-declarations.js';
import { assignmentAt, type Guard } from './receiver-guards.js';
import {
  declaredTag,
  excludedInstance,
  guardedAliasOwner,
  guardAliasUnion,
  predicateTarget,
} from './union-receiver.js';
import { representativeUnionOwner } from './member-dispatch.js';

/** A result T can come from an explicit type argument or from one
 * unambiguous parameter of type T or new () => T. No structural inference. */
type Signature = { slot: number; infer?: 'construct' | 'value' };
type Declarations = Map<string, Record<string, Signature>>;
export type Input = {
  receiver?: string;
  types?: string[];
  binding?: string;
  instance?: string;
  narrowed?: TypeRef | null;
  guarded?: TypeRef;
  readonlyGuard?: (Pick<Input, 'guarded' | 'predicates'> & { checkReadonly?: true })[] | null;
  rootGuards?: Input['readonlyGuard'];
  predicates?: Extract<Guard['test'], { kind: 'predicate' }>[];
  callee?: TypeRef;
  returned?: TypeRef;
  local?: string;
  aliases?: string[];
  /** Union argument that supplied provisional, position-limited constructor writes. */
  writtenUnion?: { slot?: number; names: string[]; writes: Record<string, string> };
};

export interface GenericResults {
  argumentSources?: [consumer: string, slot: number, producer: string][];
  signatures?: Record<string, Signature>;
  calls?: Record<string, ExplicitResult>;
  hasDeclaredResults?: true;
  hasStatementCall?: true;
  annotatedConstructors?: Record<string, true>;
}

function onlyChild(node?: SyntaxNode | null) {
  const children = node?.namedChildren.filter((child) => !child.isExtra);
  return children?.length === 1 ? children[0] : undefined;
}

function inferredConstName(node: SyntaxNode | null, allowLet = false) {
  if (node?.type !== 'variable_declarator' || node.childForFieldName('type')) return;
  const kind = node.parent?.childForFieldName('kind')?.type;
  if (kind !== 'const' && !(allowLet && kind === 'let')) return;
  const name = node.childForFieldName('name');
  if (name?.type === 'identifier') return canonicalTypeScriptName(name.text);
}

function identityBody(fn: SyntaxNode, param: SyntaxNode | undefined, construct: boolean) {
  const body = fn.childForFieldName('body');
  const value = body?.type === 'statement_block' ? singleReturnExpression(fn) : body;
  const name = param?.childForFieldName('pattern');
  if (name?.type !== 'identifier') return false;
  return construct
    ? newExprConstructorName(value) === canonicalTypeScriptName(name.text)
    : value?.type === 'identifier' && name.text === value.text;
}

export function captureGenericResult(facts: GenericResults, fn: SyntaxNode, at: Range) {
  const typeParams = fn.childForFieldName('type_parameters');
  if (!typeParams || fn.children.some((child) => child.type === 'async' || child.type === '*'))
    return;
  if (
    (fn.type === 'arrow_function' || fn.type === 'function_expression') &&
    !inferredConstName(fn.parent)
  )
    return;
  const param = onlyChild(fn.childForFieldName('parameters'));
  const input =
    param?.type === 'required_parameter' ? onlyChild(param.childForFieldName('type')) : undefined;
  const construct =
    input?.type === 'constructor_type' && !input.childForFieldName('type_parameters');
  const parameter = construct ? input.childForFieldName('type') : input;
  const annotation = fn.childForFieldName('return_type');
  if (!annotation && !identityBody(fn, param, construct)) return;
  const result = annotation ? onlyChild(annotation) : parameter;
  if (result?.type !== 'type_identifier') return;
  const slot = typeParams.namedChildren
    .filter((n) => !n.isExtra)
    .findIndex((n) => n.childForFieldName('name')?.text === result.text);
  if (slot < 0) return;
  const signature: Signature = { slot };
  if (parameter?.type === 'type_identifier' && parameter.text === result.text)
    signature.infer = construct ? 'construct' : 'value';
  facts.signatures ??= {};
  facts.signatures[sourceRangeKey(at)] = signature;
}

function resultUse(call: SyntaxNode): ExplicitResult | undefined {
  let expression = call;
  while (
    expression.parent?.type === 'parenthesized_expression' ||
    expression.parent?.type === 'non_null_expression'
  )
    expression = expression.parent;
  const parent = expression.parent;
  if (
    (parent?.type === 'member_expression' || parent?.type === 'subscript_expression') &&
    parent.childForFieldName('object')?.id === expression.id
  ) {
    const outer = parent.parent;
    if (outer?.type !== 'call_expression' || outer.childForFieldName('function')?.id !== parent.id)
      return;
    return {
      receiver: sourceRangeKey(syntheticCapture('@reference.call.member', outer, '').range),
    };
  }
  const name = inferredConstName(parent, true);
  if (name) return { local: name };
  if (
    parent?.type === 'assignment_expression' &&
    parent.childForFieldName('right')?.id === call.id
  ) {
    const left = parent.childForFieldName('left');
    if (left?.type === 'identifier') return { write: true };
  }
}

// Only direct member calls supply a result. A wrapper, optional chain
// or preceding spread can change the value or its argument position.
function recordMethodArguments(facts: GenericResults, at: Range, args: readonly SyntaxNode[]) {
  for (let slot = 0; slot < args.length; slot++) {
    const arg = args[slot];
    if (arg.type === 'spread_element') break;
    if (arg.type !== 'call_expression') continue;
    const member = arg.childForFieldName('function');
    if (
      member?.type !== 'member_expression' ||
      arg.childForFieldName('arguments')?.namedChildCount !== 0
    )
      continue;
    const object = member.childForFieldName('object');
    if (object?.type !== 'identifier' && object?.type !== 'subscript_expression') continue;
    if (
      [arg, member, object].some((node) =>
        node.children.some((n) => n.type === 'optional_chain' || n.type === '?.'),
      )
    )
      continue;
    const producer = syntheticCapture('@reference.call.member', arg, '').range;
    facts.argumentSources ??= [];
    facts.argumentSources.push([sourceRangeKey(at), slot, sourceRangeKey(producer)]);
  }
}

export function captureGenericCall(
  facts: GenericResults,
  call: SyntaxNode,
  at: Range,
  args: readonly SyntaxNode[],
) {
  recordMethodArguments(facts, at, args);
  const input = resultUse(call);
  if (!input) {
    if (!facts.hasStatementCall && args.length && call.parent?.type === 'expression_statement')
      facts.hasStatementCall = true;
    return;
  }
  const types = call.childForFieldName('type_arguments');
  if (types) {
    input.types = types.namedChildren.filter((type) => !type.isExtra).map(resultTypeArgument);
  } else if (args.length === 1) {
    const arg = args[0];
    const binding = genericArgumentName(arg);
    if (binding) input.binding = binding;
    else input.instance = newExprConstructorName(arg);
  }
  facts.calls ??= {};
  facts.calls[sourceRangeKey(at)] = input;
}

function declaredValueInput(
  name: string,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  facts: GenericResults,
) {
  const type = findReceiverTypeBinding(site.inScope, name, indexes, {
    purpose: 'value',
    position: site.atRange,
  });
  if (type?.source === 'annotation' || type?.source === 'parameter-annotation') return type;
  // A structural annotation can hide a concrete initializer. It cannot
  // authorize substituting the constructor's class at the call site.
  if (
    type?.source === 'constructor-inferred' &&
    (!type.bindingRange || !facts.annotatedConstructors?.[sourceRangeKey(type.bindingRange)])
  )
    return type;
}

// A missing constructor scope cannot rule out a thenable parameter property.
function constructorHasThen(ctor: SymbolDefinition | undefined, indexes: ScopeResolutionIndexes) {
  const scope = constructorParameterScope(ctor, indexes);
  return scope === null || scope?.bindings.has('then') || scope?.typeBindings.has('then');
}

/** Resolve an inherited then method at its own declaration. A simple name
 * is only usable if it recovers this exact base in the class scope. */
function inheritedThen(owner: SymbolDefinition, scope: Scope, indexes: ScopeResolutionIndexes) {
  const type: TypeRef = {
    rawName: owner.qualifiedName,
    declaredAtScope: scope.id,
    lookupPosition: owner.declarationRange,
    lookupPurpose: 'type',
    source: 'assignment-inferred',
  };
  if (instanceOwner(type, indexes, true)?.nodeId !== owner.nodeId) return;
  const value = awaitedBinding(type, indexes);
  if (value !== type) return value;
}

function genericPropertyUtility(
  name: 'Readonly' | 'Awaited',
  argument: TypeRef,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
) {
  if (name === 'Readonly') return argument;
  const source = instanceOwner(argument, indexes, true);
  const own = source && guardClassShape(source, indexes, files);
  if (own?.nonRequired?.includes('then') && !own.base) return argument;
  return verifiedDelivery(argument, indexes, files, source, own);
}

function verifiedDelivery(
  argument: TypeRef,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
  source: SymbolDefinition | undefined,
  own: GuardShape | undefined,
) {
  let value = awaitedBinding(argument, indexes);
  // This pass precedes MRO construction. A base may supply a thenable.
  let owner = value && instanceOwner(value, indexes, true);
  for (let i = 0; owner && i < INTERSECTION_LIMIT; i++) {
    const shape =
      owner.nodeId === source?.nodeId ? own : guardClassShape(owner, indexes, files, true);
    if (
      !shape ||
      shape.readonlyFields?.[':then'] ||
      constructorHasThen(shape.bindings.get('constructor')?.[0]?.def, indexes)
    )
      return;
    if (shape.bindings.has('then')) {
      if (value !== argument || owner.nodeId === source?.nodeId) return;
      value = inheritedThen(owner, shape.scope, indexes);
      owner = value && instanceOwner(value, indexes, true);
      continue;
    }
    if (!shape.base) return value;
    owner = shape.base;
  }
}

/** Receiver chains may shorten List<M.T> or M.T[] to T. A property
 * access or an identity call uses the container itself. A bare name
 * needs no change, while null blocks an unsafe element fallback. */
function genericPropertyApplication(
  type: TypeRef,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
) {
  const spelling = type.declaredSpelling ?? type.rawName;
  const open = spelling.search(/[<[]/);
  if (open < 0) return;
  if (spelling[open] !== '<') return null;
  const args = typeApplicationArguments(spelling);
  if (!args) return null;
  const rawName = spelling.slice(0, open).trim();
  if (
    (rawName === 'Readonly' || rawName === 'Awaited') &&
    !bindsTypeParameter(type.declaredAtScope, rawName, indexes) &&
    lookupNameClaim(type.declaredAtScope, rawName, indexes, {
      purpose: 'type',
      position: type.lookupPosition,
    }).status === 'absent'
  ) {
    if (args.length !== 1) return null;
    const argument = {
      ...type,
      rawName: canonicalTypeScriptName(args[0]),
      declaredSpelling: undefined,
    };
    const value = genericPropertyUtility(rawName, argument, indexes, files);
    return value ? { type: value, args: undefined } : null;
  }
  return { args, type: { ...type, rawName, declaredSpelling: undefined } };
}

/** Keep a namespace qualifier in its declaration scope when the result
 * is assigned to a caller-local variable. */
function propertyTypeName(type: TypeRef): TypeRef {
  const dot = type.rawName.lastIndexOf('.');
  if (dot < 0 || type.declaredSpelling) return type;
  return { ...type, rawName: type.rawName.slice(dot + 1), declaredSpelling: type.rawName };
}

function genericPropertyOwner(type: TypeRef, indexes: ScopeResolutionIndexes) {
  const owner = receiverDeclaration(type, indexes);
  if (owner || type.lookupPurpose === 'value') return owner;
  const spelling = type.declaredSpelling ?? type.rawName;
  if (!spelling.includes('.')) return;
  return uniqueDeclaration(spelling, {
    scope: type.declaredAtScope,
    position: type.lookupPosition,
    indexes,
  });
}

// A forwarded parameter stays in the caller's scope. A fixed argument
// belongs to the alias declaration even if the caller reuses its name.
function genericPropertyAlias(
  type: TypeRef,
  argument: string | undefined,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
) {
  let origin = type;
  for (let depth = 0; depth < INTERSECTION_LIMIT; depth++) {
    const owner = genericPropertyOwner(type, indexes);
    if (!owner || (argument && owner.typeParameters?.length !== 1)) return;
    const range = owner.declarationRange;
    const alias =
      range &&
      owner.type === 'TypeAlias' &&
      files.get(owner.filePath)?.projections?.[range.startLine + ':' + range.startCol];
    if (!range || !alias || (alias.kind !== 'application' && alias.kind !== 'alias'))
      return { owner, origin, argument, type };
    if (!argument && owner.typeParameters?.length) return;
    type = propertyTypeName({
      rawName: alias.type,
      declaredAtScope: makeScopeId({ filePath: owner.filePath, range, kind: 'Class' }),
      lookupPosition: range,
      lookupPurpose: 'type',
      source: 'annotation',
    });
    const actual = alias.kind === 'application' ? alias.argument : undefined;
    if (actual !== owner.typeParameters?.[0]?.name) {
      origin = type;
      argument = actual;
    }
  }
}

type GuardShape = NonNullable<ReturnType<typeof guardClassShape>>;

function propertyBase(owner: SymbolDefinition, shape: GuardShape, indexes: ScopeResolutionIndexes) {
  // A parameter property without an annotation can be absent from
  // the class bindings. A merged declaration can add an override.
  if (!shape.base) return;
  const ctor = owner.type === 'Class' && shape.bindings.get('constructor')?.[0]?.def;
  if (ctor && ctor.parameterCount !== 0) return;
  const family = indexes.scopeTree
    .getParent(shape.scope.id)
    ?.bindings.get(owner.qualifiedName ?? '');
  if (family?.length !== 1 || family[0].def.nodeId !== owner.nodeId) return;
  return shape.base;
}

// A field written as T takes the argument in its original scope. A
// concrete field type still belongs to the declaring class.
function propertyArgument(
  origin: TypeRef,
  argument: string | undefined,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
  allowInterface = false,
) {
  if (!argument) {
    const value = genericPropertyApplication(origin, indexes, files);
    if (value !== null) return propertyTypeName(value?.type ?? origin);
    return;
  }
  const type = propertyTypeName({
    ...origin,
    rawName: canonicalTypeScriptName(argument),
    declaredSpelling: undefined,
    lookupPurpose: 'type',
  });
  const target = genericPropertyAlias(type, undefined, indexes, files);
  if (target?.owner.type === 'Class' || (allowInterface && target?.owner.type === 'Interface'))
    return target.type;
}

// Only an absent member (undefined) permits inherited lookup. An
// untyped or conflicting declaration (null) shadows the base member.
function declaredProperty(
  owner: SymbolDefinition,
  shape: GuardShape,
  key: string,
  resolved: NonNullable<ReturnType<typeof genericPropertyAlias>>,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
) {
  const readonly = shape.readonlyFields?.[':' + key];
  const annotation = shape.scope.typeBindings.get(key);
  const direct = annotation?.source === 'annotation';
  if (!direct && !readonly && shape.nonRequired?.includes(key)) return null;
  const members = shape.bindings.get(key);
  if (!members && !annotation && !readonly) return;
  const field = members?.length === 1 ? members[0].def : undefined;
  if (!direct && field && (field.type !== 'Property' || field.ownerId !== owner.nodeId))
    return null;
  const fallback = typeof readonly === 'string' ? readonly : field?.declaredType;
  const rawName = direct ? annotation.rawName : fallback;
  if (!rawName) return null;
  let type: TypeRef | undefined;
  if (
    resolved.argument &&
    !annotation?.declaredSpelling &&
    rawName === owner.typeParameters?.[0]?.name
  ) {
    type = propertyArgument(resolved.origin, resolved.argument, indexes, files);
  } else if (direct) {
    type = propertyArgument(annotation, undefined, indexes, files);
  } else {
    type = propertyTypeName({
      rawName,
      declaredAtScope: shape.scope.id,
      lookupPosition: field?.declarationRange ?? owner.declarationRange,
      lookupPurpose: 'type',
      source: 'annotation',
    });
  }
  return type ? { type, readonly: !!readonly } : null;
}

function appliedReceiver(
  selected: TypeRef,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
  method = false,
) {
  const application = genericPropertyApplication(selected, indexes, files);
  if (application === null) return;
  const type = application?.type ?? selected;
  const args = application?.args;
  if (method) {
    const declared = receiverDeclaration(type, indexes);
    const imported = appliedImportReceiver(type, indexes, declared);
    if (imported === null) return;
    const owner = imported?.owner ?? declared;
    if (owner?.type === 'Class' || owner?.type === 'Interface') {
      const supplied = imported?.args ?? args;
      const parameters = owner.typeParameters ?? [];
      const count = supplied?.length ?? 0;
      const infer = !count && type.source === 'constructor-inferred';
      if (
        parameters.length > INTERSECTION_LIMIT ||
        count > parameters.length ||
        (count < parameters.length && !parameters[count].defaultType && !infer)
      )
        return;
      return {
        owner,
        origin: imported?.origin ?? type,
        argument: undefined,
        args: supplied ?? [],
        type,
      };
    }
  }
  if (args && args.length !== 1) return;
  return genericPropertyAlias(type, args?.[0], indexes, files);
}

function namedPropertyInput(
  binding: string,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  facts: GenericResults,
  files: TagsByFile,
  guards?: NonNullable<Input['rootGuards']>,
) {
  const [root, key] = binding.split('.');
  const receiver = declaredValueInput(root, site, indexes, facts);
  const selected = guards ? guardedReceiver(receiver, guards, indexes, files) : receiver;
  if (!selected || 'left' in selected) return;
  const resolved = appliedReceiver(selected, indexes, files);
  if (!resolved) return;
  let owner: SymbolDefinition | undefined = resolved.owner;
  for (let depth = 0; owner && depth < INTERSECTION_LIMIT; depth++) {
    if (owner.typeParameters?.length && (depth || !resolved.argument)) return;
    const shape = guardClassShape(owner, indexes, files, key);
    if (!shape || shape.bindings.size > INTERSECTION_LIMIT) return;
    const property = declaredProperty(owner, shape, key, resolved, indexes, files);
    if (property !== undefined) return property;
    owner = propertyBase(owner, shape, indexes);
  }
}

function inputGuardTarget(
  input: Pick<Input, 'guarded' | 'predicates'>,
  indexes: ScopeResolutionIndexes,
  guards: TagsByFile,
) {
  let selected = input.guarded;
  if (!input.predicates) return selected;
  for (const predicate of input.predicates) {
    const target = predicateTarget(predicate, guards, indexes);
    if (!target) continue;
    if (selected && instanceOwner(selected, indexes)?.nodeId !== target.owner.nodeId) return null;
    selected = target.type;
  }
  return selected;
}

type InferredValue = TypeRef | ClassIntersection | undefined;

function isClassIntersection(value: InferredValue): value is ClassIntersection {
  return value !== undefined && 'left' in value;
}

/** The innermost guard is captured first. Reapply tests in source order
 * so checking a known derived receiver against a base keeps its declaration. */
function guardedReceiver(
  actual: InferredValue,
  tests: NonNullable<Input['rootGuards']>,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
  readonly = false,
) {
  for (let i = tests.length - 1; i >= 0; i--) {
    if (tests[i].checkReadonly && !readonly) continue;
    const target = inputGuardTarget(tests[i], indexes, files);
    if (target === null) return;
    if (!target) continue;
    actual = narrowedInputType(actual, target, indexes, files);
    if (!actual) return;
  }
  return actual;
}

// Generic assignments precede MRO construction. Walk only published
// class bases and reject an opaque or inherited Symbol.hasInstance.
function excludedArgument(
  owner: SymbolDefinition,
  excluded: (owner: SymbolDefinition) => boolean,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
) {
  let matches = false;
  for (let depth = 0; depth < INTERSECTION_LIMIT; depth++) {
    const shape = guardClassShape(owner, indexes, files, true);
    if (!shape || shape.scope.bindings.has('[Symbol.hasInstance]')) return;
    matches ||= excluded(owner);
    if (!shape.base) return matches;
    owner = shape.base;
  }
}

function guardedUnionInput(
  type: TypeRef | undefined,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
) {
  if (!type?.rawName.includes('|')) return type;
  const excluded = excludedInstance(site, type, indexes, files);
  if (!excluded) return type;
  const names = nonNullableArms(type.declaredSpelling ?? type.rawName);
  if (names.length > INTERSECTION_LIMIT) return;
  let remaining: TypeRef | undefined;
  for (const rawName of names) {
    const arm = { ...type, rawName, declaredSpelling: undefined };
    const owner = instanceOwner(arm, indexes);
    if (!owner) return;
    const matched = excludedArgument(owner, excluded, indexes, files);
    if (matched === undefined) return;
    if (matched) continue;
    if (remaining) return;
    remaining = arm;
  }
  return remaining;
}

function inferredBinding(
  input: Input,
  binding: string,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  facts: GenericResults,
  guards: TagsByFile,
): InferredValue {
  if (input.rootGuards === null || input.readonlyGuard === null) return;
  const dotted = binding.includes('.');
  const property =
    dotted && (!input.narrowed || input.rootGuards)
      ? namedPropertyInput(binding, site, indexes, facts, guards, input.rootGuards)
      : undefined;
  const selected = inputGuardTarget(input, indexes, guards);
  const alias = input.readonlyGuard;
  if (selected === null) return;
  if (!selected && !alias) {
    if (input.narrowed === null) return;
    if (dotted) return property?.type ?? input.narrowed;
    return (
      input.narrowed ??
      guardedUnionInput(declaredValueInput(binding, site, indexes, facts), site, indexes, guards)
    );
  }
  const actual =
    property?.type ??
    input.narrowed ??
    findReceiverTypeBinding(site.inScope, binding, indexes, {
      purpose: 'value',
      position: site.atRange,
    });
  const prior = selected ? narrowedInputType(actual, selected, indexes, guards) : actual;
  return alias ? guardedReceiver(prior, alias, indexes, guards, property?.readonly) : prior;
}

function inferredInput(
  input: Input,
  signature: Signature,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  facts: GenericResults,
  guards: TagsByFile,
): InferredValue {
  if (!input.types && signature.infer === 'value' && input.binding)
    return inferredBinding(input, input.binding, site, indexes, facts, guards);
  let name = input.types?.[signature.slot];
  if (!input.types && signature.infer)
    name = signature.infer === 'construct' ? input.binding : input.instance;
  if (!name || (input.types && isTypeKeyword(name))) return;
  const result: TypeRef = {
    rawName: name,
    declaredAtScope: site.inScope,
    lookupPosition: site.atRange,
    lookupPurpose: input.types ? 'type' : 'value',
    source: 'assignment-inferred',
  };
  if (!input.types) return result;
  if (name.includes(' & ')) return intersectionResult(result, indexes, guards);
  // A plain type alias can fix a different declaration from a value of the
  // same name. Resolve it where it is declared, before saving the result.
  const expanded = genericPropertyAlias(result, undefined, indexes, guards);
  return expanded && !expanded.argument ? expanded.type : result;
}

/** A disjoint data-only arm cannot contribute an instance method. Only
 * inspect two complete shapes without inherited or synthesized keys. */
function intersectionResult(type: TypeRef, indexes: ScopeResolutionIndexes, files: TagsByFile) {
  const parts = type.rawName.split(' & ').map((rawName) => {
    const member = { ...type, rawName };
    const owner = instanceOwner(member, indexes, true);
    const shape = owner && guardClassShape(owner, indexes, files);
    if (
      !shape ||
      shape.base ||
      shape.parameterProperties ||
      shape.bindings.size > INTERSECTION_LIMIT
    )
      return;
    return { member, bindings: shape.bindings };
  });
  const [a, b] = parts;
  if (!a || !b || parts.length !== 2) return;
  for (const name of a.bindings.keys()) if (b.bindings.has(name)) return;
  const fields = (part: typeof a) =>
    Array.from(part.bindings.values()).every((list) => {
      const field = soleBindingDefinition(list);
      return field?.type === 'Property' && typeof guardMemberShape(field, files) === 'string';
    });
  if (fields(b)) return a.member;
  if (fields(a)) return b.member;
}

function selfOwner(
  site: ReferenceSite,
  name: string,
  indexes: ScopeResolutionIndexes,
  explicit?: TagsByFile,
) {
  const receiver = guardedCallBinding(site, name, indexes, true);
  if (!receiver) return;
  // A class value alias calls the static method even when the instance has a namesake.
  if (explicit && receiver.lookupPurpose === 'value' && receiver.source !== 'constructor-inferred')
    return;
  const tested = guardedReceiverBinding(receiver, site, indexes);
  if (tested) return narrowedReceiverOwner(receiver, site, indexes, tested);
  if (explicit) {
    const projected = projectedOwner(receiver, site, indexes, explicit);
    if (projected !== undefined) return projected;
  }
  return receiverDeclaration(receiver, indexes);
}

/** An inherited method returns the instance on which it was invoked.
 * Stop at the first declaration, including fields and unknown overrides. */
function selfMethod(owner: SymbolDefinition, name: string, indexes: ScopeResolutionIndexes) {
  for (const id of [owner.nodeId, ...indexes.methodDispatch.mroFor(owner.nodeId)]) {
    const entries = classScope(indexes, id)?.bindings.get(name);
    if (!entries) continue;
    if (indexes.defs.get(id)?.type === 'Interface') return soleBindingDefinition(entries);
    const instances =
      entries.length === 1
        ? entries
        : entries.filter(({ def }) => classMemberSide(def, id, indexes) !== 'static');
    const method = soleBindingDefinition(instances);
    if (method && classMemberSide(method, id, indexes) === 'instance') return method;
    return;
  }
}

// The body classifier also marks methods returning this when the declared
// result names the defining class. That annotation fixes the result's owner.
function instanceReturn(
  def: SymbolDefinition,
  owner: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  if (def.returnType === 'this') return owner;
  if (def.untypedReturnKind !== 'self' || def.parameterCount !== 0 || site.arity !== 0) return;
  return def.returnType && def.ownerId ? indexes.defs.get(def.ownerId) : owner;
}

// An indexed local can be guarded at its later use. Keep the optional
// slot separate from the selected class or substituted type parameter.
type SelfProjection =
  | 'await'
  | ReferenceSite
  | readonly IndexOperand[]
  | { saved: readonly IndexOperand[]; optional: boolean };
// A formal parameter lookup stops at its declaring class before overload selection.
type MethodProjection = SelfProjection | { declaration: ScopeId; parameter: string };

function selfIndices(via: Exclude<SelfProjection, 'await'>) {
  if ('saved' in via) return via.saved;
  if (!('kind' in via)) return via;
  const chain = decodeReceiverChain(via.receiverChain);
  if (!chain || chain.truncated) return;
  const operands = [];
  for (let i = chain.steps.length - 1; i >= 0; i--) {
    const step = chain.steps[i];
    if (step.kind !== 'index') break;
    operands.push(step.operand);
  }
  return operands.reverse();
}

/** The declaration owns wrapper names and the caller owns indices. */
function selectedSelfElement(
  owner: SymbolDefinition,
  def: SymbolDefinition,
  via: SelfProjection,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const rawName = def.returnType;
  const scope = def.ownerId && classScope(indexes, def.ownerId);
  if (!scope || !rawName?.includes('this')) return;
  const source = declaredMethodType(rawName, def, scope);
  if (via !== 'await')
    return selectedIndexType(source, via, site, indexes) === 'this' ? owner : undefined;
  if (!PROMISE_APPLICATION.test(rawName) || awaitedBinding(source, indexes)?.rawName !== 'this')
    return;
  // Promise<this> can deliver a different value for a thenable receiver.
  const body = def.ownerId === owner.nodeId ? scope : classScope(indexes, owner.nodeId);
  if (!body) return;
  const declared = declaredMethodType(owner.qualifiedName, owner, body);
  const delivered = awaitedBinding(declared, indexes);
  if (delivered === declared) return owner;
  return (delivered && instanceOwner(delivered, indexes, true)) ?? null;
}

function declaredMethodType(rawName: string, def: SymbolDefinition, scope: Scope): TypeRef {
  return {
    rawName,
    declaredAtScope: scope.id,
    lookupPosition: def.declarationRange,
    lookupPurpose: 'type',
    source: 'annotation',
  };
}

function selectedIndexType(
  source: TypeRef,
  via: Exclude<SelfProjection, 'await'>,
  site: ReferenceSite | CallResultAssignmentSite,
  indexes: ScopeResolutionIndexes,
  method?: SymbolDefinition,
) {
  const saved = 'saved' in via;
  const indices = selfIndices(via);
  if (!indices?.length) return;
  const assignment = 'callSite' in site;
  const lookup = assignment ? { inScope: site.inScope, atRange: site.callSite } : site;
  let type: string | undefined = source.rawName;
  let unknown = false;
  for (let i = 0; i < indices.length; i++) {
    if (!type) return;
    const route = indexAccessRoute(indices[i], lookup, indexes, source);
    unknown ||= !route.operand;
    if (unknown && !method) return;
    type =
      assignment || saved
        ? savedIndexElement(type, route, i + 1 === indices.length, !!method)
        : validateTsIndexElement(type, route);
  }
  if (saved && type?.endsWith('?')) {
    via.optional = true;
    type = type.slice(0, -1);
  }
  if (!unknown) return type;
  // A missing key cannot establish a result, but a homogeneous container
  // still identifies a formal whose constraint must not become the target.
  if (type && method && classParameterResult(method, indexes, type)) return null;
}

export const tsIndexedResult: NonNullable<ScopeResolver['callResultElementType']> = (
  _callee,
  returned,
  route,
  indexes,
  assignment,
) => {
  if (!assignment || !route.startsWith('index')) return;
  const file = indexes.scopeTree.getScope(assignment.inScope)?.filePath;
  const operands =
    file &&
    projectionDeclarations(indexes)?.get(file)?.indexedResults?.[
      sourceRangeKey(assignment.callSite)
    ];
  if (!operands) return;
  const rawName = stripNullableUnion(returned.rawName);
  if (rawName !== returned.rawName && route !== 'index-access') return;
  const optional = route === 'index-call' || rawName !== returned.rawName;
  const source = rawName === returned.rawName ? returned : { ...returned, rawName };
  const type = selectedIndexType(source, operands, assignment, indexes);
  if (!type) return;
  const result = atSource(returned, returned, optional && !type.endsWith('?') ? type + '?' : type);
  if (!bindsTypeParameter(result.declaredAtScope, result.rawName, indexes)) return result;
};

function implicitInstanceMethod(method: SymbolDefinition, indexes: ScopeResolutionIndexes) {
  const range = method.declarationRange;
  if (method.type !== 'Method' || !range) return false;
  const scope = indexes.scopeTree.getScope(
    makeScopeId({ filePath: method.filePath, range, kind: 'Function' }),
  );
  // A signature can omit this. An implementation's implicit this spans
  // the body, while a written receiver occupies the argument list.
  if (!scope || scope.lookupPolicy?.ownsClassStaticReceiver) return false;
  const anchor = scope.typeBindings.get('this')?.bindingRange;
  return !anchor || (anchor.endLine === range.endLine && anchor.endCol === range.endCol);
}

function instanceSignatures(
  owner: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
  entries: readonly BindingRef[],
) {
  if (!entries.length || entries.length > INTERSECTION_LIMIT) return;
  let body: SymbolDefinition | undefined;
  const signatures: SymbolDefinition[] = [];
  for (const { def } of entries) {
    if (def.ownerId !== owner.nodeId || !implicitInstanceMethod(def, indexes)) return;
    if (def.isOverloadSignature) signatures.push(def);
    else if (body) return;
    else body = def;
  }
  // An ambient class can mix static and instance signatures under one name.
  if (!body && owner.type === 'Class' && signatures.length > 1) return;
  if (!signatures.length && body) signatures.push(body);
  return signatures;
}

function appliedResultSignature(
  owner: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  entries: readonly BindingRef[],
) {
  const signatures = instanceSignatures(owner, indexes, entries);
  if (!signatures) return;
  if (signatures.length > 1 && signatures.some((s) => s.typeParameters?.length)) {
    const match = resolveTsOverloadSet(signatures, site, indexes);
    if (match.kind === 'resolved') return match.definition;
    return match.kind === 'inapplicable' ? null : undefined;
  }
  if (signatures.length === 1 && signatures[0].typeParameters?.length) {
    const [signature] = signatures;
    return acceptsGenericMethodCall(signature, site, indexes) ? signature : null;
  }
  return selectTsPrimitiveOverload(signatures, site, indexes);
}

// Defaults use the declaration scope. A default that forwards an earlier
// type parameter keeps the original argument in its caller's scope.
function classResultArgument(
  receiver: {
    owner: SymbolDefinition;
    origin: TypeRef;
    declaration?: Scope;
    args?: readonly string[];
    argument?: string;
  },
  name: string,
  indexes: ScopeResolutionIndexes,
) {
  const { owner, origin } = receiver;
  const infer = owner.type === 'Method' && !receiver.args;
  const parameters = owner.typeParameters;
  if (!parameters || parameters.length > INTERSECTION_LIMIT) return;
  let index = parameters.findIndex((parameter) => parameter.name === name);
  while (index >= 0) {
    const argument = receiver.args?.[index] ?? receiver.argument;
    // A supplied opaque type also rules out the declaration's constraint.
    if (argument === '') return null;
    if (argument) return { origin, argument };
    // With no inference candidate or default a generic method uses its
    // constraint. An opaque or supplied argument never takes this path.
    const fallback = parameters[index].defaultType ?? (infer && parameters[index].bound);
    if (!fallback) return;
    const previous = parameters.findIndex((parameter) => parameter.name === fallback);
    if (previous >= index) return;
    if (previous < 0) {
      const scope = receiver.declaration ?? classScope(indexes, owner.nodeId);
      return scope && { origin: declaredMethodType(fallback, owner, scope), argument: fallback };
    }
    index = previous;
  }
}

function projectedParameter(
  method: SymbolDefinition,
  scope: Scope,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  via?: SelfProjection,
) {
  const name = declaredGenericResult(method);
  if (!name) return;
  if (!via) return classParameterResult(method, indexes, name) ? name : undefined;
  if (!classParameterResult(method, indexes)) return;
  const origin = declaredMethodType(name, method, scope);
  const selected =
    via === 'await'
      ? (tsAwaitedType(name, (wrapper) => shadowsPromiseName(origin, wrapper, indexes)) ?? name)
      : selectedIndexType(origin, via, site, indexes, method);
  if (!selected) return selected;
  if (classParameterResult(method, indexes, selected)) return selected;
  // Index signatures only return concrete spellings verified at the
  // container declaration. A fixed tuple element has the same ownership.
  if (via !== 'await' && selected !== 'this') return { origin, argument: selected };
}

function typedConstructionArgument(
  site: ReferenceSite,
  input: string,
  indexes: ScopeResolutionIndexes,
) {
  const lookup = site.argumentDetails?.[0]?.lookup;
  if (lookup?.kind !== 'call' || canonicalTypeScriptName(input) !== lookup.name) return;
  const owner = declaredConstruction(site.inScope, lookup.name, site.atRange, indexes);
  if (owner === undefined) return;
  if (!owner?.qualifiedName || owner.typeParameters?.length) return null;
  const scope = classScope(indexes, owner.nodeId);
  if (!scope) return null;
  const type = declaredMethodType(owner.qualifiedName, owner, scope);
  return { origin: type, argument: type.rawName };
}

function inferredMethodArgument(
  site: ReferenceSite,
  origin: TypeRef,
  input: string,
  indexes: ScopeResolutionIndexes,
) {
  if (input) {
    const constructed = typedConstructionArgument(site, input, indexes);
    if (constructed !== undefined) return constructed;
    const value = instanceOwner({ ...origin, rawName: input, lookupPurpose: 'value' }, indexes);
    if (value && instanceOwner({ ...origin, rawName: input }, indexes)?.nodeId === value.nodeId)
      return { origin, argument: input };
    return null;
  }
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  const facts = file ? projectionDeclarations(indexes)?.get(file) : undefined;
  const operand = facts?.callArguments?.[sourceRangeKey(site.atRange)]?.[0];
  // A narrowed or assigned operand can have a different type at this use.
  if (!operand || typeof operand !== 'object' || !('binding' in operand)) return null;
  if (Object.keys(operand).length !== 1) return null;
  const type = declaredValueInput(operand.binding, site, indexes, facts?.genericResults ?? {});
  return type ? { origin: type, argument: type.declaredSpelling ?? type.rawName } : null;
}

/** A method parameter with the same spelling shadows the class parameter.
 * Explicit arguments belong to the caller. Defaults belong to the method. */
function specializedParameter(
  selected: string,
  method: SymbolDefinition,
  owner: SymbolDefinition,
  scope: Scope,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  types?: true | readonly string[],
) {
  const parameters = method.typeParameters;
  if ((parameters?.length ?? 0) > INTERSECTION_LIMIT) return null;
  if (!parameters?.some((p) => p.name === selected)) return selected;
  if (types === true) return null;
  const origin: TypeRef = {
    rawName: selected,
    declaredAtScope: site.inScope,
    lookupPosition: site.atRange,
    source: 'annotation',
    lookupPurpose: 'type',
  };
  const input =
    site.arity === 1 && method.parameterTypes?.[0] === selected
      ? site.argumentTypes?.[0]
      : undefined;
  if (!types && site.arity !== 0)
    return input === undefined ? null : inferredMethodArgument(site, origin, input, indexes);
  if (input && primitiveTypes.has(input)) return null;
  const chosen = classResultArgument(
    { owner: method, origin, args: types, declaration: scope },
    selected,
    indexes,
  );
  if (
    chosen &&
    chosen.origin !== origin &&
    owner.typeParameters?.some((p) => p.name === chosen.argument)
  )
    return chosen.argument;
  return chosen ?? null;
}

function declaredResultParameter(
  owner: SymbolDefinition,
  scope: Scope,
  entries: readonly BindingRef[],
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  application: ReceiverApplication,
  via?: MethodProjection,
) {
  if (typeof via === 'object' && 'parameter' in via)
    return via.declaration === scope.id ? via.parameter : null;
  const method = appliedResultSignature(owner, site, indexes, entries);
  // Only a generic result can leak a constraint into the next call.
  // Leave ordinary failed calls to the invocation and receiver checks.
  if (!method)
    return entries.length <= INTERSECTION_LIMIT &&
      entries.some(({ def }) => def.type === 'Method' && classParameterResult(def, indexes))
      ? null
      : undefined;
  return methodArgument(method, owner, scope, site, indexes, application, via);
}

function methodArgument(
  method: SymbolDefinition,
  owner: SymbolDefinition,
  scope: Scope,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  application: ReceiverApplication | { file: string },
  via?: SelfProjection,
) {
  const { file } = application;
  if (rejectsFunctionCall(method, site, indexes, file)) return null;
  const selected = projectedParameter(method, scope, site, indexes, via);
  if (!selected) return selected;
  const types =
    projectionDeclarations(indexes)?.get(file)?.explicitCallTypes?.[sourceRangeKey(site.atRange)];
  if (
    !acceptsMethodResultTypes(method, types, site, indexes, (declaration, parameter) =>
      'resolved' in application
        ? selectedMethodArgument(application, site, indexes, { declaration, parameter })
        : undefined,
    )
  )
    return null;
  return typeof selected === 'string'
    ? specializedParameter(selected, method, owner, scope, site, indexes, types)
    : selected;
}

/** Follow only the first declaration. Unwind one type argument at a time:
 * a direct parameter continues toward the caller, a fixed type stays in the
 * extends clause's scope. Null prevents fallback to an unrelated constraint. */
function methodResultParameter(
  owner: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  application: ReceiverApplication,
  via?: MethodProjection,
  depth = 0,
): string | { origin: TypeRef; argument: string } | null | undefined {
  const scope = classScope(indexes, owner.nodeId);
  if (!scope) return;
  if (depth >= INTERSECTION_LIMIT) return null;
  const entries = scope.bindings.get(site.name);
  if (
    entries &&
    !(entries.length === 1 && classMemberSide(entries[0].def, owner.nodeId, indexes) === 'static')
  )
    return declaredResultParameter(owner, scope, entries, site, indexes, application, via);
  const base = resultBases.get(scope);
  const bases = indexes.methodDispatch.mroFor(owner.nodeId);
  if (!bases.length) return;
  if (!base && bases.length > INTERSECTION_LIMIT) return null;
  const parentId = base
    ? bases[0]
    : bases.find((id) => classScope(indexes, id)?.bindings.has(site.name));
  const parent = parentId && indexes.defs.get(parentId);
  if (!parent) return;
  const inherited = methodResultParameter(parent, site, indexes, application, via, depth + 1);
  if (inherited == null) return inherited;
  if (!base?.typeArguments || mayHaveParameterProperty(scope, site.name, indexes)) return null;
  if (typeof inherited !== 'string') return inherited;
  return inheritedResultArgument(owner, parent, base, inherited, indexes);
}

function inheritedResultArgument(
  owner: SymbolDefinition,
  parent: SymbolDefinition,
  base: ReferenceSite,
  inherited: string,
  indexes: ScopeResolutionIndexes,
) {
  const origin: TypeRef = {
    rawName: base.name,
    source: 'annotation',
    declaredAtScope: base.inScope,
    lookupPosition: base.atRange,
    lookupPurpose: 'type',
  };
  const actual = classResultArgument(
    { owner: parent, origin, args: base.typeArguments },
    inherited,
    indexes,
  );
  if (
    actual?.origin === origin &&
    owner.typeParameters?.some((parameter) => parameter.name === actual.argument)
  )
    return actual.argument;
  return actual ?? null;
}

type ConstructedInput = { owner: SymbolDefinition; site: ReferenceSite };

function appliedConstructorQuery(inline: ConstructedInput, indexes: ScopeResolutionIndexes) {
  const { site, owner } = inline;
  if (!owner.typeParameters?.length || site.rawQualifiedName) return;
  const origin = lookupNameClaim(site.inScope, site.name, indexes, {
    purpose: 'value',
    position: site.atRange,
  }).typeBinding;
  if (origin?.source !== 'assignment-inferred' || !origin.declaredSpelling?.startsWith('typeof '))
    return;
  const args = typeApplicationArguments(origin.declaredSpelling);
  if (args) return { owner, origin, args };
}

function methodApplication(
  site: ReferenceSite,
  name: string,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
  inline?: ConstructedInput,
) {
  if (inline) {
    const query = appliedConstructorQuery(inline, indexes);
    if (query) return query;
    const origin: TypeRef = {
      rawName: inline.owner.qualifiedName,
      source: 'constructor-inferred',
      lookupPurpose: 'value',
      declaredAtScope: inline.site.inScope,
      lookupPosition: inline.site.atRange,
    };
    const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
    const types =
      file && files.get(file)?.indexedInvocations?.receiverTypes?.[sourceRangeKey(site.atRange)];
    return {
      owner: inline.owner,
      origin,
      args: types ? typeApplicationArguments(types) : undefined,
    };
  }
  const receiver = guardedCallBinding(site, name, indexes, true);
  if (
    !receiver ||
    (receiver.lookupPurpose === 'value' && receiver.source !== 'constructor-inferred') ||
    guardedReceiverBinding(receiver, site, indexes)
  )
    return;
  return appliedReceiver(receiver, indexes, files, true);
}

// Without explicit arguments a constructor parameter may infer a different
// type. Use defaults only when there is no source of inference.
function inferredConstruction(
  receiver: NonNullable<ReturnType<typeof methodApplication>>,
  indexes: ScopeResolutionIndexes,
  inline?: ConstructedInput,
  declarations?: ReturnType<typeof declarationScope>,
) {
  const { owner, origin } = receiver;
  if (origin.source !== 'constructor-inferred' || ('args' in receiver && receiver.args?.length))
    return false;
  if (inline)
    return (
      inline.site.arity !== 0 ||
      !!declarations?.explicitCallTypes?.[sourceRangeKey(inline.site.atRange)]
    );
  const ids = indexes.methodDispatch.mroFor(owner.nodeId);
  if (ids.length >= INTERSECTION_LIMIT) return true;
  return [owner.nodeId, ...ids].some((id) =>
    classScope(indexes, id)
      ?.bindings.get('constructor')
      ?.some(({ def }) => def.parameterCount !== 0),
  );
}

type ReceiverApplication = {
  file: string;
  resolved: NonNullable<ReturnType<typeof methodApplication>>;
  declarations?: ReturnType<typeof declarationScope>;
  inline?: ConstructedInput;
};

/** A method returning its class's type parameter reads the argument where
 * the receiver was declared. A method's own type parameter is independent. */
function selectedMethodArgument(
  application: ReceiverApplication,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  via?: MethodProjection,
) {
  const { resolved, inline, declarations } = application;
  const parameter = methodResultParameter(resolved.owner, site, indexes, application, via);
  if (parameter === null) return null;
  if (parameter === undefined) return;
  if (
    typeof parameter === 'string' &&
    inferredConstruction(resolved, indexes, inline, declarations)
  )
    return null;
  return typeof parameter === 'string'
    ? classResultArgument(resolved, parameter, indexes)
    : parameter;
}

// A class value provides the static method, but supplies no instance type
// arguments. An inherited method still owns its defaults and constraints.
function staticMethodArgument(
  file: string,
  site: ReferenceSite,
  name: string,
  indexes: ScopeResolutionIndexes,
  via?: MethodProjection,
) {
  if (typeof via === 'object' && 'parameter' in via) return;
  const literal = site.receiverChain && nestedLiteralTargets.get(site);
  const owner = literal ? literal.owner.def : classValue(site.inScope, name, indexes, site.atRange);
  if (owner?.type !== 'Class') return;
  const member = literal ? literal.member : methodOnClassSide(owner, site.name, indexes, 'static');
  if (member?.kind !== 'resolved') return;
  const method = member.definition;
  if (!method.typeParameters?.length || !method.ownerId) return;
  const scope = classScope(indexes, method.ownerId);
  if (!scope || !acceptsGenericMethodCall(method, site, indexes)) return null;
  const selected = methodArgument(method, owner, scope, site, indexes, { file }, via);
  return typeof selected === 'string' ? null : selected;
}

// A scalar type can constrain a method's own type argument, but cannot
// identify the owner of a subsequent application call.
function appliedMethodResult(
  site: ReferenceSite,
  name: string,
  indexes: ScopeResolutionIndexes,
  inline?: ConstructedInput,
  via?: MethodProjection,
): SymbolDefinition | null | undefined {
  const files = projectionDeclarations(indexes);
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  if (!files || !file) return;
  const resolved = methodApplication(site, name, indexes, files, inline);
  if (resolved && resolved.owner.type !== 'Class' && resolved.owner.type !== 'Interface') return;
  const selected = resolved
    ? selectedMethodArgument(
        { file, resolved, inline, declarations: files.get(file) },
        site,
        indexes,
        via,
      )
    : staticMethodArgument(file, site, name, indexes, via);
  if (selected === undefined) return;
  if (!selected || isTypeKeyword(selected.argument)) return null;
  if (
    typeof via === 'object' &&
    'parameter' in via &&
    bindsTypeParameter(selected.origin.declaredAtScope, selected.argument, indexes)
  )
    return null;
  const value = propertyArgument(selected.origin, selected.argument, indexes, files, true);
  const result = value && via === 'await' ? awaitedBinding(value, indexes) : value;
  // An opaque argument still overrides the class constraint.
  return (result && instanceOwner(result, indexes, true)) ?? null;
}

function indexedApplication(site: ReferenceSite) {
  const selected = indexedOwners.get(site.atRange);
  if (!selected) return;
  const args = typeApplicationArguments(selected.declaredSpelling);
  if (!args?.every((arg) => primitiveTypes.has(arg))) return;
  const origin: TypeRef = {
    rawName: selected.declaredSpelling,
    declaredAtScope: site.inScope,
    lookupPosition: site.atRange,
    source: 'annotation',
  };
  return { owner: selected.def, args, origin };
}

/** A scalar result can select an overload even though it has no project owner. */
export function primitiveMethodArgument(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  const files = projectionDeclarations(indexes);
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  const name = site.explicitReceiver?.name;
  if (!file || !files || !name || site.callForm !== 'member' || site.arity !== 0) return;
  const resolved = site.receiverChain
    ? indexedApplication(site)
    : methodApplication(site, name, indexes, files);
  if (!resolved) return;
  const result = selectedMethodArgument(
    { file, resolved, declarations: files.get(file) },
    site,
    indexes,
  );
  if (result && primitiveTypes.has(result.argument)) return result.argument;
}

/** Reuse the receiver's substitutions before ranking a parameter of type T. */
export function appliedClassParameter(
  site: ReferenceSite,
  declaration: ScopeId,
  parameter: string,
  indexes: ScopeResolutionIndexes,
) {
  const name = site.explicitReceiver?.name;
  if (!name || site.callForm !== 'member' || site.receiverChain) return;
  return appliedMethodResult(site, name, indexes, undefined, { declaration, parameter });
}

export function selfResult(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  constructed?: SymbolDefinition,
  via?: SelfProjection,
  nested?: ReferenceSite,
) {
  const name = site.explicitReceiver?.name;
  if (!name || site.callForm !== 'member') return;
  if (
    site.receiverChain &&
    !constructed &&
    nestedLiteralTargets.get(site)?.owner.def.type !== 'Class'
  )
    return;
  if (!constructed || nested?.callForm === 'constructor') {
    const result = appliedMethodResult(
      site,
      name,
      indexes,
      constructed && nested ? { owner: constructed, site: nested } : undefined,
      via,
    );
    if (result !== undefined) return result;
  }
  const owner = constructed ?? selfOwner(site, name, indexes);
  if (!owner?.qualifiedName || (owner.type !== 'Class' && owner.type !== 'Interface')) return;
  const def = selfMethod(owner, site.name, indexes);
  if (def?.type !== 'Method') return;
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  if (!file || rejectsFunctionCall(def, site, indexes, file)) return;
  return via
    ? selectedSelfElement(owner, def, via, site, indexes)
    : instanceReturn(def, owner, site, indexes);
}

function instanceOwner(type: TypeRef, indexes: ScopeResolutionIndexes, allowInterface = false) {
  const owner = receiverDeclaration(type, indexes);
  if (owner?.type === 'Class' || (allowInterface && owner?.type === 'Interface')) return owner;
}

function receiverDeclaration(type: TypeRef, indexes: ScopeResolutionIndexes) {
  const { rawName, declaredAtScope, lookupPosition, lookupPurpose } = type;
  const qualified = tsQualifiedTypeLookupSpelling(type, indexes);
  if (type.declaredSpelling && !qualified) return;
  if (
    qualified ||
    rawName.includes('.') ||
    (lookupPurpose !== 'value' && bindsTypeParameter(declaredAtScope, rawName, indexes))
  ) {
    return findClassBindingInScope(
      qualified?.scope ?? declaredAtScope,
      qualified?.spelling ?? rawName,
      indexes,
      undefined,
      {
        purpose: lookupPurpose ?? 'type',
        position: lookupPosition,
        uniqueQualifiedNameFallback: false,
      },
    );
  }
  const { bindings } = lookupNameClaim(declaredAtScope, rawName, indexes, {
    purpose: lookupPurpose ?? 'type',
    position: lookupPosition,
  });
  return soleBindingDefinition(bindings);
}

type TagsByFile = Map<string, NonNullable<ReturnType<typeof declarationScope>>>;

function hasInstanceProperty(owner: SymbolDefinition, body: Scope, property: string) {
  const pair = body.bindings.get(property);
  const type = body.typeBindings.get(property);
  if (pair?.length !== 2 || type?.source !== 'annotation' || !type.bindingRange) return false;
  const at = sourceRangeKey(type.bindingRange);
  return pair.some(
    ({ def }) =>
      def.type === 'Property' &&
      def.ownerId === owner.nodeId &&
      def.declarationRange &&
      sourceRangeKey(def.declarationRange) === at,
  );
}

/** An interface in the class's own scope augments the instance side.
 * A namespace with the same name augments the constructor instead. */
function mergedClassKeys(
  owner: SymbolDefinition,
  body: Scope,
  files: TagsByFile,
  indexes: ScopeResolutionIndexes,
): Scope['bindings'] | undefined {
  const declarations = indexes.scopeTree.getParent(body.id)?.bindings.get(owner.qualifiedName);
  if (!declarations || declarations.length === 1) return body.bindings;
  if (declarations.length > INTERSECTION_LIMIT) return;
  let remaining = INTERSECTION_LIMIT - body.bindings.size;
  let combined;
  for (const { def } of declarations) {
    if (def.type !== 'Interface') continue;
    const part = guardClassScope(def, indexes, files, true);
    if (!part || part.shape.bases?.length || part.body.bindings.size > remaining) return;
    remaining -= part.body.bindings.size;
    combined ??= new Map(body.bindings);
    for (const [key, entries] of part.body.bindings) {
      if (!combined.has(key) && !part.shape.nonRequired?.includes(key)) combined.set(key, entries);
    }
  }
  return combined ?? body.bindings;
}

function guardClassScope(
  owner: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
  // true asks for member keys without instantiating a generic class.
  property?: string | true,
) {
  const { filePath, declarationRange: range } = owner;
  if (!range) return;
  const shape = files.get(filePath)?.projections?.[range.startLine + ':' + range.startCol];
  if (shape?.kind !== 'shape') return;
  if (!property && owner.typeParameters?.length) return;
  const scope = makeScopeId({ filePath, range, kind: 'Class' });
  const body = indexes.scopeTree.getScope(scope);
  if (!body) return;
  // Static and instance members can share one name. Only a verified
  // instance declaration allows this exception to whole-shape comparison.
  if (
    body.bindings.size !== shape.members &&
    (typeof property !== 'string' ||
      owner.type !== 'Class' ||
      shape.members > INTERSECTION_LIMIT ||
      !shape.nonRequired?.includes(property) ||
      !hasInstanceProperty(owner, body, property))
  )
    return;
  return { range, body, shape };
}

function guardClassShape(
  owner: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
  property?: string | true,
) {
  const local = guardClassScope(owner, indexes, files, property);
  if (!local) return;
  const { range, body, shape } = local;
  let base: SymbolDefinition | undefined;
  if (shape.bases?.length) {
    if (shape.bases.length !== 1) return;
    const isClass = owner.type === 'Class';
    base = receiverDeclaration(
      {
        rawName: shape.bases[0],
        declaredAtScope: body.id,
        lookupPurpose: isClass ? 'value' : 'type',
        lookupPosition: range,
        source: 'annotation',
      },
      indexes,
    );
    if (!base || (isClass && base.type !== 'Class')) return;
  }
  const bindings =
    property === true && owner.type === 'Class'
      ? mergedClassKeys(owner, body, files, indexes)
      : body.bindings;
  if (!bindings) return;
  return {
    owner,
    bindings,
    scope: body,
    base,
    nonRequired: shape.nonRequired,
    optionalFields: shape.optionalFields,
    readonlyFields: shape.readonlyFields,
    parameterProperties: shape.parameterProperties,
    parameterFields: shape.parameterFields,
    methodResults: shape.methodResults,
  };
}

type ClassIntersection = {
  left: Scope['bindings'];
  right: Scope['bindings'];
  original: TypeRef;
  guard?: { annotation: SymbolDefinition; tested: TypeRef; target: string };
};

type GuardMember = SymbolDefinition | string | true;

function guardMemberShape(member: GuardMember, files: TagsByFile) {
  return typeof member === 'object'
    ? memberShape(member, files.get(member.filePath)?.indexedInvocations)
    : member;
}

function conflictsWithField(field: string, peer: ReturnType<typeof guardMemberShape>) {
  if (field === 'primitive') return false;
  if (typeof peer === 'string') return peer !== 'primitive' && field !== peer;
  // A method or a getter returning a function cannot satisfy a scalar
  // field. Object and nullish types alone do not prove a conflict.
  return (
    primitiveTypes.has(field) &&
    field !== 'null' &&
    field !== 'undefined' &&
    (typeof peer === 'number' || typeof peer === 'object')
  );
}

function conflictingMemberType(a: GuardMember, b: GuardMember, files: TagsByFile) {
  const first = guardMemberShape(a, files);
  const second = guardMemberShape(b, files);
  if (typeof first === 'string') return conflictsWithField(first, second);
  if (typeof second === 'string') return conflictsWithField(second, first);
  if (
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    (a.type === 'Property' && b.type === 'Property')
  )
    return false;
  const left = a.parameterTypes;
  const right = b.parameterTypes;
  if (!left || !right || !a.requiredParameterCount || !b.requiredParameterCount) return false;
  const required = Math.min(a.requiredParameterCount, b.requiredParameterCount, INTERSECTION_LIMIT);
  for (let i = 0; i < required; i++) {
    if (left[i] !== right[i] && primitiveTypes.has(left[i]) && primitiveTypes.has(right[i]))
      return true;
  }
  return false;
}

/** The intersection orders signatures by arm. Only the particular member
 * and its arguments decide which declaration wins. */
function commonGuardMethods(
  { left, right }: ClassIntersection,
  name: string,
  indexes: ScopeResolutionIndexes,
  site?: ReferenceSite,
) {
  const a = soleBindingDefinition(left.get(name) ?? []);
  const b = soleBindingDefinition(right.get(name) ?? []);
  if (
    a?.type !== 'Method' ||
    b?.type !== 'Method' ||
    !a.ownerId ||
    !b.ownerId ||
    a.typeParameters?.length ||
    b.typeParameters?.length
  )
    return null;
  if ((!site || site.arity === 0) && a.parameterCount === 0 && b.parameterCount === 0)
    return a.ownerId;
  if (!site) return null;
  if (site.arity === 0 && a.requiredParameterCount === 0 && b.requiredParameterCount === 0)
    return a.ownerId;
  const order = new Map([
    [a.ownerId, 0],
    [b.ownerId, 1],
  ]);
  return selectTsPrimitiveOverload([a, b], site, indexes, order)?.ownerId ?? null;
}

/** A saved result has no member site yet. Preserve the first arm only
 * when the second adds no other callable signature. */
function localIntersectionType(
  pair: ClassIntersection,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
) {
  let shared = false;
  for (const [name, entries] of pair.right) {
    if (name === 'constructor') continue;
    const member = soleBindingDefinition(entries);
    if (
      member?.type === 'Property' &&
      typeof memberShape(member, files.get(member.filePath)?.indexedInvocations) === 'string'
    )
      continue;
    if (!commonGuardMethods(pair, name, indexes)) return;
    shared = true;
  }
  if (shared) return pair.original;
}

function originalGuardOwner(type: TypeRef, indexes: ScopeResolutionIndexes, files?: TagsByFile) {
  const definition = receiverDeclaration(type, indexes);
  if (definition?.type === 'Class' || definition?.type === 'Interface') return definition;
  if (!files || (definition?.type !== 'TypeAlias' && !type.rawName.includes('<'))) return;
  const alias = appliedReceiver(type, indexes, files);
  if (alias?.owner.type === 'Interface') return alias.owner;
}

/** Testing a derived value against its base keeps the derived declaration.
 * The dispatch index is not populated at this point. Use the class's own
 * heritage evidence, and avoid guessing an intersection's method owner. */
function narrowedInputType(
  actual: InferredValue,
  tested: TypeRef,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
): InferredValue {
  if (!actual) return tested;
  if ('left' in actual) return;
  const prior = originalGuardOwner(actual, indexes, files);
  const target = instanceOwner(tested, indexes);
  if (!prior || !target || prior.nodeId === target.nodeId) return tested;
  const isInterface = prior.type === 'Interface';
  const fallback = isInterface ? tested : undefined;
  const left = guardClassShape(prior, indexes, files, isInterface || undefined);
  if (!isInterface && left?.base?.nodeId === target.nodeId) return actual;
  const right = guardClassShape(target, indexes, files);
  if (right?.base?.nodeId === prior.nodeId) return tested;
  if (
    !left ||
    !right ||
    left.bindings.size > INTERSECTION_LIMIT ||
    right.bindings.size > INTERSECTION_LIMIT
  )
    return fallback;
  if (!isInterface && left.base && left.base.nodeId !== right.base?.nodeId) {
    return hasAncestor(left.base, target, indexes, files) ? actual : undefined;
  }
  const result = narrowedSiblings(actual, tested, left, right, indexes, files);
  if (isInterface && isClassIntersection(result))
    result.guard = { annotation: prior, tested, target: target.nodeId };
  return result ?? fallback;
}

function resultSpelling(receiver: GuardShape | Scope, key: string, method: SymbolDefinition) {
  if (method.returnType) return method.returnType;
  if (
    'methodResults' in receiver &&
    method.requiredParameterCount === 0 &&
    method.untypedReturnKind !== 'self'
  )
    return receiver.methodResults?.[':' + key];
}

function methodResultShape(
  receiver: GuardShape | Scope,
  key: string,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
) {
  const method = soleBindingDefinition(receiver.bindings.get(key) ?? []);
  if (method?.type !== 'Method' || method.typeParameters?.length) return;
  const rawName = resultSpelling(receiver, key, method);
  if (!rawName) return rawName;
  if (rawName.startsWith(':')) return rawName;
  if (
    method.returnType &&
    primitiveTypes.has(rawName) &&
    rawName !== 'null' &&
    rawName !== 'undefined'
  )
    return ':' + rawName;
  const source: TypeRef = {
    rawName,
    declaredAtScope: 'scope' in receiver ? receiver.scope.id : receiver.id,
    lookupPosition: method.declarationRange,
    lookupPurpose: method.returnType ? 'type' : 'value',
    source: 'annotation',
  };
  const wrapper = PROMISE_APPLICATION.exec(rawName)?.[1];
  const type = wrapper ? awaitedBinding(source, indexes) : source;
  if (!type) return;
  const owner = instanceOwner(type, indexes);
  if (!owner || owner.typeParameters?.length) return;
  const shape = guardClassShape(owner, indexes, files, true);
  if (shape && shape.bindings.size <= INTERSECTION_LIMIT) return { type, owner, shape, wrapper };
}

/** Compare at most one level of return types. An opaque value result (null)
 * cannot prove that the tested signature replaces the original. */
function incompatibleMethodReturn(
  left: GuardShape | Scope,
  right: GuardShape | Scope,
  key: string,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
) {
  // Explicit any permits the concrete signature unless the original
  // interface is more specific across the full tested contract.
  if (
    'owner' in left &&
    left.owner.type === 'Interface' &&
    soleBindingDefinition(right.bindings.get(key) ?? [])?.returnType === 'any'
  )
    return false;
  const first = methodResultShape(left, key, indexes, files);
  if (!first) return first;
  const second = methodResultShape(right, key, indexes, files);
  if (!second) return null;
  if (typeof first === 'string') return first !== second;
  if (typeof second === 'string' || second.wrapper !== first.wrapper) return null;
  const result = narrowedSiblings(
    first.type,
    second.type,
    first.shape,
    second.shape,
    indexes,
    files,
  );
  return result && 'left' in result;
}

/** Even a large or incomplete class can prove a conflicting return through
 * two direct, uniquely declared instance methods. No member enumeration. */
function directGuardMethod(
  owner: SymbolDefinition,
  target: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
) {
  if (site.arity !== 0) return;
  function methodScope(source: SymbolDefinition) {
    const scope = classScope(indexes, source.nodeId);
    const method = soleBindingDefinition(scope?.bindings.get(site.name) ?? []);
    if (
      method?.parameterCount === 0 &&
      classMemberSide(method, source.nodeId, indexes) === 'instance'
    )
      return scope;
  }
  const left = methodScope(owner);
  const right = left && methodScope(target);
  if (left && right && incompatibleMethodReturn(left, right, site.name, indexes, files))
    return owner;
}

/** Unrelated classes can keep both arms of a structural intersection.
 * Override the constructor result only with a proven competing signature. */
function intersectionGuardOwner(
  owner: SymbolDefinition,
  target: SymbolDefinition,
  prior: TypeRef,
  tested: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  needsProjection: boolean,
) {
  // Leave ordinary constructor dispatch intact when the class is too
  // large to compare. A projection still needs a proven declaration.
  const unknown = needsProjection ? null : undefined;
  const files = projectionDeclarations(indexes);
  if (!files) return unknown;
  const left = guardClassShape(owner, indexes, files, true);
  const right = guardClassShape(target, indexes, files, true);
  if (
    !left ||
    !right ||
    left.bindings.size > INTERSECTION_LIMIT ||
    right.bindings.size > INTERSECTION_LIMIT
  )
    return directGuardMethod(owner, target, site, indexes, files) ?? unknown;
  const intersection = narrowedSiblings(prior, tested, left, right, indexes, files);
  if (!intersection || (owner.type !== 'Interface' && left.nonRequired?.includes(site.name)))
    return;
  if (!('left' in intersection)) {
    const conflict = incompatibleMethodReturn(left, right, site.name, indexes, files);
    if (conflict === false) return target;
    if (!conflict) return conflict;
  }
  if (owner.type === 'Interface') {
    rememberInterfaceGuard(indexes.scopeTree, site, owner);
    return target;
  }
  const pair = { left: left.bindings, right: right.bindings, original: prior };
  const selected = commonGuardMethods(pair, site.name, indexes, site);
  if (selected === owner.nodeId) return owner;
  return selected === target.nodeId ? target : null;
}

function declaredGuardOwner(
  prior: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  current: TypeRef,
) {
  if (prior.source !== 'parameter-annotation' && prior.source !== 'annotation') return;
  if (prior.lookupPurpose === 'value') return;
  const owner = originalGuardOwner(prior, indexes, projectionDeclarations(indexes));
  return owner && guardedAliasOwner(owner, prior, site, indexes, current);
}

/** An ECMAScript private name belongs to the nearest enclosing class
 * that declares it. A derived instance can carry that base class brand
 * even when the derived class declares another field with the same name. */
function privateReceiverOwner(
  receiver: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const projected = projectedOwner(receiver, site, indexes);
  const owner = projected === undefined ? instanceOwner(receiver, indexes) : projected;
  if (!owner) return owner;
  const lexical = privateMemberOwner(site, indexes);
  if (!lexical) return null;
  if (lexical.nodeId === owner.nodeId) return projected;
  const instance = receiver.lookupPurpose === 'type' || receiver.source === 'constructor-inferred';
  return instance && indexes.methodDispatch.mroFor(owner.nodeId).includes(lexical.nodeId)
    ? lexical
    : null;
}

// A synthetic block at the member expression gives direct instanceof tests
// precedence over the receiver declaration. Recover the original binding to
// preserve a narrower declaration or an earlier positive guard.
export function narrowedReceiverOwner(
  receiver: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  tested = guardedReceiverBinding(receiver, site, indexes),
) {
  if (site.name.startsWith('#')) return privateReceiverOwner(tested ?? receiver, site, indexes);
  if (!tested && receiver.source === 'assignment-inferred')
    rememberInterfaceGuard(indexes.scopeTree, site, receiver);
  const name = site.explicitReceiver?.name;
  if (!name || !tested) return projectedOwner(receiver, site, indexes);
  const binding =
    tested === receiver
      ? findReceiverTypeBinding(receiver.declaredAtScope, name, indexes, {
          purpose: 'value',
          position: receiver.bindingRange,
        })
      : receiver;
  if (!binding) return;
  // A positive instanceof excludes null and undefined. Keep every other
  // wrapper and any union with a second concrete alternative intact.
  const spelling = binding.declaredSpelling;
  const prior =
    spelling?.includes('|') && stripNullableUnion(spelling) === binding.rawName
      ? { ...binding, declaredSpelling: undefined }
      : binding;
  const projected = projectedOwner(prior, site, indexes);
  const owner =
    projected === undefined ? declaredGuardOwner(prior, site, indexes, tested) : projected;
  if (owner === null) return null;
  if (owner?.type !== 'Class' && owner?.type !== 'Interface') return;
  const target = instanceOwner(tested, indexes);
  if (!target) return null;
  if (
    owner.nodeId === target.nodeId ||
    indexes.methodDispatch.mroFor(owner.nodeId).includes(target.nodeId)
  )
    return owner;
  if (indexes.methodDispatch.mroFor(target.nodeId).includes(owner.nodeId)) return target;
  return intersectionGuardOwner(
    owner,
    target,
    prior,
    tested,
    site,
    indexes,
    !!projected || tested !== receiver,
  );
}

/** A chain from a method without an annotation may be folded through
 * the tested constructor. Prefer the selected method's own direct construction. */
export function narrowedCallResult(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  const producer = receiverCallProducer(site);
  const name = producer?.explicitReceiver?.name;
  if (!name || producer?.arity !== 0 || producer.receiverChain) return;
  const receiver = guardedCallBinding(producer, name, indexes);
  const tested = receiver && guardedReceiverBinding(receiver, producer, indexes);
  if (!receiver || !tested) return;
  const files = projectionDeclarations(indexes);
  if (!files) return;
  const selected = narrowedReceiverOwner(receiver, producer, indexes, tested);
  if (!selected) return;
  const shape = guardClassShape(selected, indexes, files, true);
  if (!shape?.methodResults?.[':' + producer.name]) return;
  const result = methodResultShape(shape, producer.name, indexes, files);
  if (typeof result !== 'string' && result?.type.lookupPurpose === 'value' && !result.wrapper)
    return { def: result.owner, declaredSpelling: result.type.rawName };
}

function hasAncestor(
  parent: SymbolDefinition,
  target: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
) {
  for (let depth = 1; depth < INTERSECTION_LIMIT; depth++) {
    const next = guardClassShape(parent, indexes, files)?.base;
    if (!next) return false;
    if (next.nodeId === target.nodeId) return true;
    parent = next;
  }
  return false;
}

function hasClassKey(shape: GuardShape, key: string) {
  return (
    shape.parameterProperties?.[':' + key] !== undefined ||
    (shape.bindings.has(key) && !shape.nonRequired?.includes(key))
  );
}

/** A missing optional interface field is allowed, but an incompatible field
 * of the same name still prevents substitution. Ignore static class members. */
function classKeyEvidence(
  shape: GuardShape,
  present: (key: string, member: GuardMember) => boolean | undefined,
) {
  for (const [key, entries] of shape.bindings) {
    if (
      key === 'constructor' ||
      (shape.owner.type !== 'Interface' && shape.nonRequired?.includes(key))
    )
      continue;
    if (entries.length !== 1) return;
    const matches = present(key, entries[0].def);
    if (matches !== true) return matches;
  }
  if (!shape.parameterProperties) return true;
  let remaining = INTERSECTION_LIMIT;
  for (const encoded in shape.parameterProperties) {
    if (--remaining < 0) return;
    const matches = present(encoded.slice(1), shape.parameterProperties[encoded]);
    if (matches !== true) return matches;
  }
  return true;
}

/** Narrow only on incompatible concrete return types. For a void target the
 * result can be discarded. An unknown or generic body supplies no evidence. */
function assignedMethodReturn(shape: GuardShape, key: string, indexes: ScopeResolutionIndexes) {
  const method = soleBindingDefinition(shape.bindings.get(key) ?? []);
  if (method?.type !== 'Method' || method.typeParameters?.length) return;
  const rawName = resultSpelling(shape, key, method);
  if (!rawName) return;
  const wrapper = PROMISE_APPLICATION.exec(rawName)?.[1];
  let type = rawName;
  if (wrapper) {
    const source: TypeRef = {
      rawName,
      declaredAtScope: shape.scope.id,
      lookupPosition: method.declarationRange,
      lookupPurpose: 'type',
      source: 'annotation',
    };
    type = awaitedBinding(source, indexes)?.rawName ?? rawName;
  }
  if (type.startsWith(':')) type = type.slice(1);
  if (type === 'null' || type === 'undefined') return;
  const value = literalValue(type);
  if (value !== undefined) return { type: typeof value, wrapper, value };
  if (primitiveTypes.has(type) || type === 'void' || type === 'unknown' || type === 'never')
    return { type, wrapper };
  if (!method.returnType || !method.declarationRange) return;
  const alias = primitiveResultAlias(type, {
    scope: shape.scope.id,
    position: method.declarationRange,
    indexes,
  });
  if (alias) return { type: alias, wrapper };
}

function differentMethodResult(
  left: GuardShape,
  right: GuardShape,
  key: string,
  indexes: ScopeResolutionIndexes,
) {
  if (key === 'constructor' || left.nonRequired?.includes(key) || right.nonRequired?.includes(key))
    return false;
  const want = assignedMethodReturn(left, key, indexes);
  if (!want || want.type === 'unknown' || (!want.wrapper && want.type === 'void')) return false;
  const got = assignedMethodReturn(right, key, indexes);
  if (got?.type === undefined || got.type === 'never' || got.wrapper !== want.wrapper) return false;
  return want.type !== got.type || (want.value !== undefined && got.value !== want.value);
}

function compatibleArm(
  peer: TypeRef,
  write: TypeRef,
  target: SymbolDefinition,
  right: GuardShape,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
) {
  const other = instanceOwner(peer, indexes);
  if (other?.nodeId === target.nodeId) return 'assigned';
  const left = other && guardClassShape(other, indexes, files, true);
  if (!left || left.bindings.size > INTERSECTION_LIMIT) return;
  for (const key of left.bindings.keys()) {
    const tag = declaredTag(other, files, key);
    if (tag !== undefined) {
      const assigned = declaredTag(target, files, key);
      if (assigned !== undefined && assigned !== tag) return false;
    } else if (differentMethodResult(left, right, key, indexes)) return false;
  }
  const comparison = narrowedSiblings(peer, write, left, right, indexes, files);
  if (comparison) return !('left' in comparison);
}

function assignedArms(
  names: readonly string[],
  receiver: TypeRef,
  write: TypeRef,
  target: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
) {
  const right = guardClassShape(target, indexes, files, true);
  if (!right || right.bindings.size > INTERSECTION_LIMIT) return;
  const remaining: string[] = [];
  let included = false;
  for (const rawName of names) {
    const peer = { ...receiver, rawName, declaredSpelling: undefined };
    const accepts = compatibleArm(peer, write, target, right, indexes, files);
    if (accepts === undefined) return;
    if (accepts === 'assigned') included = true;
    if (accepts) remaining.push(rawName);
  }
  if (included) return remaining;
}

/** A write can eliminate some arms but leave several compatible method
 * declarations. Preserve their order and use the same signature checks. */
export function assignedUnionOwner(...args: Parameters<typeof representativeUnionOwner>) {
  const [receiver, site, indexes, model, staticOnly] = args;
  if (site.kind !== 'call') return;
  const direct = receiver.rawName.includes('|');
  if (!direct && receiver.source !== 'annotation' && receiver.source !== 'parameter-annotation')
    return;
  const files = projectionDeclarations(indexes);
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  if (!files || !file) return;
  const write = assignmentAt(
    files.get(file)?.receiverGuards,
    site.nameRange,
    receiver,
    file,
    indexes,
  );
  if (write === undefined) return;
  const alias = direct
    ? undefined
    : guardAliasUnion(
        receiver.rawName,
        {
          scope: receiver.declaredAtScope,
          position: receiver.lookupPosition,
          indexes,
        },
        files,
      );
  if (!direct && !alias) return;
  if (!write || receiverCallProducer(site)?.callForm === 'constructor') return null;
  const names = alias?.union ?? nonNullableArms(receiver.rawName);
  if (names.length > INTERSECTION_LIMIT) return null;
  const source = alias
    ? { ...receiver, declaredAtScope: alias.context.scope, lookupPosition: alias.context.position }
    : receiver;
  const target = instanceOwner(write, indexes);
  if (!target) return null;
  const remaining = assignedArms(names, source, write, target, indexes, files);
  if (!remaining) return null;
  if (remaining.length === 1) return target;
  if (remaining.length === names.length) return;
  const narrowed = { ...source, rawName: remaining.join(' | '), declaredSpelling: undefined };
  return representativeUnionOwner(narrowed, site, indexes, model, staticOnly) ?? null;
}

function declaredGuardProperty(
  shape: GuardShape,
  key: string,
  member: GuardMember,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
) {
  if (typeof member !== 'object' || member.type !== 'Property') return member;
  const type = shape.scope.typeBindings.get(key);
  if (
    type?.source !== 'annotation' ||
    type.declaredSpelling ||
    primitiveTypes.has(type.rawName) ||
    !member.declarationRange ||
    !type.bindingRange ||
    sourceRangeKey(type.bindingRange) !== sourceRangeKey(member.declarationRange)
  )
    return member;
  return (
    primitiveResultAlias(
      type.rawName,
      { scope: type.declaredAtScope, position: type.lookupPosition, indexes },
      false,
      { files },
    ) ?? member
  );
}

function absentGuardKey(
  target: GuardShape,
  key: string,
  original: GuardMember,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
) {
  const annotation = target.scope.typeBindings.get(key);
  if (!mayHaveParameterProperty(target.scope, key, indexes)) return 'wider';
  if (annotation?.source !== 'annotation' || !primitiveTypes.has(annotation.rawName)) return;
  return !conflictingMemberType(original, annotation.rawName, files);
}

function optionalGuardKey(
  shape: GuardShape,
  member: SymbolDefinition | undefined,
  indexes: ScopeResolutionIndexes,
) {
  if (member?.type === 'Method')
    return classMemberSide(member, shape.owner.nodeId, indexes) !== 'static';
  const at = member?.declarationRange;
  return at && shape.optionalFields?.[at.startLine + ':' + at.startCol];
}

function compatibleInterfaceResult(
  source: GuardShape,
  target: GuardShape,
  key: string,
  original: GuardMember,
  peer: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
) {
  if (source.owner.type !== 'Interface' || peer.type !== 'Method') return true;
  if (differentMethodResult(source, target, key, indexes)) return false;
  if (
    peer.returnType === 'any' &&
    typeof original === 'object' &&
    primitiveTypes.has(original.returnType ?? '')
  )
    return 'wider';
  return true;
}

function compatibleGuardMember(
  source: GuardShape,
  target: GuardShape,
  key: string,
  original: GuardMember,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
) {
  const property = target.parameterProperties?.[':' + key];
  if (property !== undefined) return !conflictingMemberType(original, property, files);
  const peers = target.bindings.get(key);
  const optional = source.nonRequired?.includes(key) === true;
  if (target.nonRequired?.includes(key)) {
    if (!optional) return target.base ? undefined : false;
    if (!optionalGuardKey(target, peers?.[0]?.def, indexes)) return 'wider';
  }
  if (!peers) return optional ? absentGuardKey(target, key, original, indexes, files) : false;
  if (peers.length !== 1) return;
  const peer = declaredGuardProperty(target, key, peers[0].def, indexes, files);
  if (conflictingMemberType(original, peer, files)) return false;
  return compatibleInterfaceResult(source, target, key, original, peers[0].def, indexes);
}

/** When the tested type admits more values, the interface can remain strictly
 * narrower. Require the class's own instance contract to match first. */
function includesClassContract(
  left: GuardShape,
  right: GuardShape,
  inherited: GuardShape | undefined,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
) {
  if (right.base) return false;
  return classKeyEvidence(right, (key, member) => {
    const source = left.bindings.has(key) ? left : inherited;
    if (!source || !hasClassKey(source, key)) return false;
    const peer = soleBindingDefinition(source.bindings.get(key) ?? []);
    if (!peer) return false;
    if (typeof member === 'object' && member.type === 'Method') {
      if (member.requiredParameterCount !== 0 || peer.parameterCount !== 0) return false;
      const a = assignedMethodReturn(source, key, indexes);
      if (member.returnType === 'any' || member.returnType === 'unknown') return !!a;
      const b = assignedMethodReturn(right, key, indexes);
      return !!a && a.type === b?.type && a.value === b.value && a.wrapper === b.wrapper;
    }
    const type = guardMemberShape(peer, files);
    return (
      typeof type === 'string' && type !== 'primitive' && type === guardMemberShape(member, files)
    );
  });
}

function narrowedSiblings(
  actual: TypeRef,
  tested: TypeRef,
  left: GuardShape,
  right: GuardShape,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
): InferredValue {
  const pair = { left: left.bindings, right: right.bindings, original: actual };
  if (left.owner.type === 'Interface' && left.base?.nodeId === right.owner.nodeId) return pair;
  const argument = left.parameterFields && appliedReceiver(actual, indexes, files)?.argument;
  let ancestors: GuardShape[] | undefined;
  let checkSpecificity = false;
  let inherited: GuardShape | undefined;
  // A required key absent from the tested class and its bases keeps the
  // original arm. Read each additional declaration at most once per test.
  function siblingMember(key: string, original: GuardMember, source = left) {
    original =
      argument && primitiveTypes.has(argument) && source.parameterFields?.includes(key)
        ? argument
        : declaredGuardProperty(source, key, original, indexes, files);
    let shape = right;
    let depth = 0;
    while (shape.base && !hasClassKey(shape, key)) {
      if (depth === INTERSECTION_LIMIT) return;
      const parent = ancestors?.[depth] ?? guardClassShape(shape.base, indexes, files, true);
      if (!parent || parent.bindings.size > INTERSECTION_LIMIT) return;
      ancestors ??= [];
      ancestors[depth] = parent;
      depth++;
      shape = parent;
    }
    const result = compatibleGuardMember(source, shape, key, original, indexes, files);
    if (result !== 'wider') return result;
    checkSpecificity = true;
    return true;
  }
  let present = classKeyEvidence(left, siblingMember);
  // A distinct base may supply a required field. An override on the
  // derived class already participated in the first comparison.
  if (present && left.base && left.base.nodeId !== right.base?.nodeId) {
    const base = guardClassShape(left.base, indexes, files, true);
    if (!base || base.base || base.bindings.size > INTERSECTION_LIMIT) return;
    inherited = base;
    present = classKeyEvidence(
      base,
      (key, member) => hasClassKey(left, key) || siblingMember(key, member, base),
    );
  }
  if (present === undefined) return;
  if (
    !present ||
    (checkSpecificity && includesClassContract(left, right, inherited, indexes, files))
  )
    return pair;
  return tested;
}

/** Structural overlap may keep a union intact after assignment. Require a
 * common literal discriminator and identical class and constructor bindings. */
function distinctUnion(
  names: string[],
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  tags: TagsByFile,
) {
  let first: ScopeId | undefined;
  const owners = [];
  for (const rawName of names) {
    const type: TypeRef = {
      rawName,
      declaredAtScope: site.inScope,
      lookupPosition: site.atRange,
      source: 'annotation',
    };
    const owner = instanceOwner(type, indexes);
    const range = owner?.declarationRange;
    const fields = owner && tags.get(owner.filePath)?.receiverGuards?.tags;
    if (
      !owner ||
      !range ||
      !fields ||
      instanceOwner({ ...type, lookupPurpose: 'value' }, indexes)?.nodeId !== owner.nodeId
    )
      return false;
    first ??= makeScopeId({ filePath: owner.filePath, range, kind: 'Class' });
    owners.push({ fields, prefix: range.startLine + ':' + range.startCol + ':' });
  }
  const scope = first && indexes.scopeTree.getScope(first);
  if (!scope) return false;
  for (const name of scope.bindings.keys()) {
    if (!owners[0].fields[owners[0].prefix + name]) continue;
    const values = new Set<string | undefined>(
      owners.map(({ fields, prefix }) => fields[prefix + name]),
    );
    if (!values.has(undefined) && values.size === owners.length) return true;
  }
  return false;
}

type Assignment = {
  call?: string;
  type?: TypeRef;
  writes?: Record<string, string> | null;
  annotation?: SymbolDefinition;
};
type Results = Map<ScopeId, Map<string, Assignment>>;
// The tree is scoped to one resolution run. Replaying the same source
// against a changed import graph must reselect the generic declaration.
const assignments = new WeakMap<ScopeTree, Results>();

export function hasGenericAssignment(
  site: CallResultAssignmentSite,
  indexes: ScopeResolutionIndexes,
) {
  const initial = assignments.get(indexes.scopeTree)?.get(site.inScope)?.get(site.lhs);
  // A generic initializer with a fixed type owns all later writes to the
  // same local. A second producer must not replace that declared result.
  return (
    initial?.call !== undefined &&
    (initial.writes === null || initial.call === sourceRangeKey(site.callSite))
  );
}

// The parser leaves these spans untyped. Publishing constructors sooner
// would let an alias copy a provisional type before imports are resolved.
function activateWrites(scope: Scope, name: string, writes: Record<string, string> | null) {
  const spans = scope.typeBindingTakeovers as Map<string, TypeBindingTakeover[]> | undefined;
  const slots = spans?.get(name);
  if (!slots) return;
  if (!writes) {
    // A fixed return type or another type parameter still owns the result.
    spans?.delete(name);
    return;
  }
  for (const [i, slot] of slots.entries()) {
    const rawName = writes[sourceRangeKey(slot.declaration)];
    if (!rawName) continue;
    slots[i] = {
      ...slot,
      type: {
        rawName,
        bindingRange: slot.declaration,
        lookupPosition: slot.declaration,
        declaredAtScope: scope.id,
        source: 'constructor-inferred',
        lookupPurpose: 'value',
      },
    };
  }
}

export function bindGenericAssignments(indexes: ScopeResolutionIndexes) {
  const results = assignments.get(indexes.scopeTree);
  if (!results) return;
  for (const [id, names] of results) {
    const scope = indexes.scopeTree.getScope(id);
    if (!scope) continue;
    bindAssignments(scope, names, indexes.scopeTree);
  }
}

function bindAssignments(scope: Scope, names: Map<string, Assignment>, tree: ScopeTree) {
  const bindings = scope.typeBindings as Map<string, TypeRef>;
  for (const [name, { type, call, writes, annotation }] of names) {
    if (writes !== undefined) activateWrites(scope, name, writes);
    if (!call) continue;
    const existing = bindings.get(name);
    if (existing?.source === 'annotation' || existing?.source === 'parameter-annotation') continue;
    if (type) {
      const assigned: TypeRef = { ...type, bindingRange: undefined, source: 'assignment-inferred' };
      if (annotation) rememberInterfaceGuard(tree, assigned, annotation);
      bindings.set(name, assigned);
    } else bindings.delete(name);
  }
}

/** An unrelated call leaves ordinary resolution intact (undefined).
 * A generic with no unique substitution must block raw T fallback (null). */
function signatureAt(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  signatures: Declarations,
  input: Input,
  tags: TagsByFile,
) {
  if (input.returned) return;
  if (site.callForm === 'member') return memberSignature(site, indexes, input.types, tags);
  const alias = input.callee;
  const targets = findAllCallableBindingsInScope(
    alias?.declaredAtScope ?? site.inScope,
    alias?.rawName ?? site.name,
    indexes,
    {
      purpose: 'value',
      position: alias?.lookupPosition ?? site.atRange,
      callee: true,
    },
  );
  const fn = targets.length === 1 ? targets[0] : undefined;
  if (fn?.type !== 'Function' || !fn.declarationRange) return;
  const defs = signatures.get(fn.filePath);
  if (!defs) return;
  const signature = defs[sourceRangeKey(fn.declarationRange)];
  if (!signature && !fn.isOverloadSignature) return;
  // Lexical lookup can return just the last declaration of an overload set.
  const scope = makeScopeId({
    filePath: fn.filePath,
    range: fn.declarationRange,
    kind: 'Function',
  });
  const family = indexes.scopeTree.getParent(scope)?.bindings.get(fn.qualifiedName ?? '');
  const competing = family?.some(
    ({ def }) =>
      def.type === 'Function' &&
      def.nodeId !== fn.nodeId &&
      (signature || (def.declarationRange && defs[sourceRangeKey(def.declarationRange)])),
  );
  if (competing || (signature && site.arity !== fn.parameterCount)) return null;
  return signature;
}

type DirectReceivers = Map<string, string | null | ClassIntersection>;

function applyDirectRefinements(
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  direct: DirectReceivers,
  replacements: Map<ReferenceSite, ReferenceSite>,
) {
  for (const site of file.referenceSites) {
    if (!site.explicitReceiver || site.kind !== 'call') continue;
    const selected = direct.get(sourceRangeKey(site.atRange));
    if (selected === undefined) continue;
    let typeId: string | null = null;
    const guard = typeof selected === 'object' && selected?.guard;
    if (typeof selected === 'string') typeId = selected;
    else if (guard) typeId = guard.target;
    else if (selected !== null) typeId = commonGuardMethods(selected, site.name, indexes, site);
    const refined = { ...site, explicitReceiver: { ...site.explicitReceiver, typeId } };
    if (guard) rememberInterfaceGuard(indexes.scopeTree, refined, guard.annotation);
    replacements.set(site, refined);
  }
}

function assignmentWrites(
  union: NonNullable<Input['writtenUnion']>,
  signature: Signature | null | undefined,
  type: TypeRef | undefined,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  tags: TagsByFile,
) {
  const returned =
    union.slot !== undefined
      ? signature?.slot === union.slot
      : signature?.infer === 'value' && type?.rawName.includes('|');
  return returned && distinctUnion(union.names, site, indexes, tags) ? union.writes : null;
}

/** Only an instance method whose declared result is exactly one of its own
 * type parameters can substitute that slot at the call site. */
function memberSignature(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  types: Input['types'],
  tags: TagsByFile,
) {
  const name = site.explicitReceiver?.name;
  if (!name || site.receiverChain) return;
  const owner = selfOwner(site, name, indexes, tags);
  const method = owner && selfMethod(owner, site.name, indexes);
  if (method?.type !== 'Method' || !method.typeParameters || !declaredGenericResult(method)) return;
  // Rest tuples and aliases need the declaration index built after this pass.
  if (hasTypedRestSignature(method)) return;
  const slot = method.typeParameters.findIndex((type) => type.name === method.returnType);
  if (slot < 0) return;
  // A default can refer to an earlier explicit argument. Keep the result
  // selected in the declaration scope instead of clearing it at a missing slot.
  if (types && slot >= types.length && method.typeParameters[slot].defaultType) return;
  if (
    !acceptsGenericMethodCall(method, site, indexes) ||
    !acceptsMethodResultTypes(method, types, site, indexes, (declaration, parameter) => {
      const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
      const resolved = methodApplication(site, name, indexes, tags);
      return file && resolved
        ? selectedMethodArgument({ file, resolved }, site, indexes, { declaration, parameter })
        : undefined;
    })
  )
    return null;
  return { slot };
}

type ExplicitResult = Input & { scope?: ScopeId; awaited?: boolean; write?: true };

/** Reuse the producer span recorded for an assignment or an immediate
 * receiver. The compiler arguments belong to the producer, not its consumer. */
function explicitAssignments(file: ParsedFile, channel: ReturnType<typeof declarationScope>) {
  const types = channel?.explicitCallTypes;
  if (!types) return;
  let slots: Map<string, ExplicitResult> | undefined;
  function add(key: string, use: ExplicitResult) {
    const supplied = types?.[key];
    if (!supplied || supplied === true || channel?.genericResults?.calls?.[key]) return;
    slots ??= new Map();
    slots.set(key, { ...use, types: [...supplied] });
  }
  for (const assignment of file.callResultAssignmentSites ?? []) {
    if (assignment.element && assignment.element !== 'await') continue;
    add(sourceRangeKey(assignment.callSite), {
      local: assignment.lhs,
      scope: assignment.inScope,
      awaited: assignment.element === 'await',
    });
  }
  for (const receiver in channel.wrappedReceiverCalls)
    add(channel.wrappedReceiverCalls[receiver], { receiver });
  for (const receiver in channel.awaitedReceiverCalls)
    add(channel.awaitedReceiverCalls[receiver], { receiver, awaited: true });
  return slots;
}

function localResult(
  value: InferredValue,
  indexes: ScopeResolutionIndexes,
  files: TagsByFile,
): Assignment {
  if (!isClassIntersection(value)) return { type: value };
  if (value.guard) return { type: value.guard.tested, annotation: value.guard.annotation };
  return { type: localIntersectionType(value, indexes, files) };
}

// Direct calls select a receiver now. A later read of an assigned value
// uses the same owner but must pass the ordinary write and copy checks.
function bindCallResult(
  value: InferredValue,
  input: ExplicitResult,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  direct: DirectReceivers,
) {
  if (isClassIntersection(value)) {
    if (input.receiver) direct.set(input.receiver, value);
    return;
  }
  const owner = value && instanceOwner(value, indexes, !!input.types);
  if (input.receiver) direct.set(input.receiver, owner?.nodeId ?? null);
  else if (value && owner) rememberGenericWrite(site, indexes, owner, value);
}

function assignmentResult(
  value: InferredValue,
  input: ExplicitResult,
  signature: Signature | null | undefined,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  tags: TagsByFile,
) {
  const selected = localResult(value, indexes, tags);
  const type = selected.type;
  if (type && !instanceOwner(type, indexes, !!input.types)) selected.type = undefined;
  const union = input.writtenUnion;
  if (union) selected.writes = assignmentWrites(union, signature, type, site, indexes, tags);
  // A concrete generic initializer fixes the declaration type. A later write
  // to an evolving local instead has an explicit assignment scope.
  else if (selected.type && !input.scope) selected.writes = null;

  return selected;
}

function refineFile(
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  signatures: Declarations,
  replacements: Map<ReferenceSite, ReferenceSite>,
  results: Results,
  tags: TagsByFile,
) {
  const declarations = declarationScope(file.captureSideChannel);
  const facts = declarations?.genericResults ?? {};
  const calls = facts.calls;
  const explicit = explicitAssignments(file, declarations);
  if (
    !explicit &&
    (!calls || (!signatures.size && !facts.hasDeclaredResults && !declarations?.explicitCallTypes))
  )
    return;
  const direct: DirectReceivers = new Map();
  const refineCall = (
    site: ReferenceSite,
    input: ExplicitResult,
    call: string | undefined,
    signature: Signature | null | undefined,
  ) => {
    let value = signature
      ? inferredInput(input, signature, site, indexes, facts, tags)
      : input.returned;
    if (input.awaited && value && !isClassIntersection(value))
      value = genericPropertyUtility('Awaited', value, indexes, tags);
    if (input.receiver || input.write) return bindCallResult(value, input, site, indexes, direct);
    if (!input.local) return;
    const selected = assignmentResult(value, input, signature, site, indexes, tags);
    selected.call = call;
    const scope = input.scope ?? site.inScope;
    const locals = results.get(scope) ?? new Map<string, Assignment>();
    locals.set(input.local, selected);
    if (input.aliases && !selected.writes)
      for (const name of input.aliases) locals.set(name, selected);
    results.set(scope, locals);
  };
  for (const site of file.referenceSites) {
    if (site.kind !== 'call' || (site.callForm !== 'free' && !declarations?.explicitCallTypes))
      continue;
    const call = sourceRangeKey(site.atRange);
    const input = calls?.[call] ?? explicit?.get(call);
    if (!input) continue;
    const signature = signatureAt(site, indexes, signatures, input, tags);
    const recognized = !!input.returned || signature !== undefined;
    if (!recognized && !input.writtenUnion) continue;
    refineCall(site, input, recognized ? call : undefined, signature);
  }
  if (direct.size) applyDirectRefinements(file, indexes, direct, replacements);
}

export const refineGenericResults: NonNullable<ScopeResolver['refineImportedReferences']> = (
  files,
  indexes,
) => {
  const signatures: Declarations = new Map();
  const tags: TagsByFile = new Map();
  let hasDeclaredResults = false;
  for (const file of files) {
    const channel = declarationScope(file.captureSideChannel);
    if (channel?.projections || channel?.receiverGuards) tags.set(file.filePath, channel);
    const facts = channel?.genericResults;
    if (facts?.signatures) signatures.set(file.filePath, facts.signatures);
    if (facts?.hasDeclaredResults || channel?.explicitCallTypes) hasDeclaredResults = true;
  }
  const replacements = refineLiteralConstructions(files, indexes);
  if (!signatures.size && !hasDeclaredResults) return replacements;
  const results: Results = new Map();
  for (const file of files) refineFile(file, indexes, signatures, replacements, results, tags);
  if (results.size) assignments.set(indexes.scopeTree, results);
  return replacements;
};
