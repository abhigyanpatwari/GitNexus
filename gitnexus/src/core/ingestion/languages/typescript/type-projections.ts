import { rangesEqual } from 'gitnexus-shared/scope-resolution/scope-tree.js';
import {
  makeScopeId,
  rangesOverlap,
  type BindingRef,
  type IndexOperand,
  type ParsedFile,
  type Range,
  type ReferenceSite,
  type ScopeId,
  type SourcePosition,
  type SymbolDefinition,
  type TypeRef,
} from 'gitnexus-shared';
import type {
  ElementAccessRoute,
  TypeReferenceBinding,
} from '../../scope-resolution/contract/scope-resolver.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  bindsTypeParameter,
  findClassBindingInScope,
  findReceiverTypeBinding,
  isShapeLike,
  lookupNameClaim,
  sourcePositionInScope,
} from '../../scope-resolution/scope/walkers.js';
import { publishedNamespaceMember } from '../../scope-resolution/scope/published-namespace-member.js';
import { directYieldValue } from './iteration.js';
import { simpleQualifiedName } from '../../scope-resolution/graph-bridge/ids.js';
import {
  outerParenthesizedExpression,
  sourceRangeKey,
  syntheticCapture,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import {
  decodeReceiverChain,
  type DecodedReceiverChain,
} from '../../utils/receiver-chain-codec.js';
import { decodeStringLiteral } from '../../utils/ecmascript-literals.js';
import {
  typeApplicationArguments,
  splitTopLevelArguments,
} from '../../utils/template-arguments.js';
import {
  canonicalTypeScriptName,
  canonicalTypeSpelling,
  constAssertionOperand,
  unwrapLiteral,
  literalMethodName,
  hasParameterPropertyModifier,
  methodPropertyName,
  primitiveInitializerType,
  qualifiedHeritageName,
  SIMPLE_IDENT_RE,
  staticGetterKey,
  unwrappedType,
} from './identifiers.js';
import {
  arrayElement,
  boundIndexSignature,
  projectedSlot,
  atSource,
  declaredTupleOwner,
  indexedOwners,
  mappedOptionalModifier,
  uniqueDeclaration,
} from './index-signatures.js';
import { exportedTypeCompanion } from './merge-bindings.js';
import {
  assignedClass,
  callNullModes,
  callStrictNullChecks,
  classValue,
  singleRootProgram,
} from './global-declarations.js';
import {
  isNamedType,
  nonNullableArms,
  qualifiedTypeHead,
  stripNullableUnion,
  appliedTypeParameter,
  tsAppliedName,
  tsQualifiedTypeLookupSpelling,
} from './interpret.js';
import { TUPLE_BINDING_PREFIX } from './tuple-elements.js';
import { namedUnion, type Guard, type ReceiverGuards } from './receiver-guards.js';
import {
  isAnyOrNever,
  isLiteralParameter,
  argumentLiteral,
  openArraySpread,
  isTypeKeyword,
  literalResultSpelling,
  literalValue,
  resultTypeArgument,
} from './argument-evidence.js';
import { declarationScope, memberShape, type ParamAccessGuard } from './module-kind.js';
import {
  CALLBACK_RESULT_PREFIX,
  INTERSECTION_LIMIT,
  classMemberBindings,
  projectionWorkspace,
  registerProjectionWorkspace,
  type Workspace,
} from './projection-declarations.js';
import {
  callableFieldSignature,
  closureFieldInitializer,
  hasMethodModifier,
  isCallableFieldDefinition,
  isClassField,
  isStaticField,
} from './callable-fields.js';
import { literalBindings, originalCallable } from './callable-aliases.js';
import { classMemberSide, classScope, type ReceiverFacts } from './awaited.js';
import {
  callableKinds,
  directReturnValue,
  returnAfterConst,
  singleReturnExpression,
} from './default-factory.js';
import { newExprConstructorName, normalizeDestructureParamType } from './param-destructuring.js';
import { prototypeOwner } from './receiver-binding.js';
import {
  guardedAliasOwner,
  guardedInstanceField,
  guardedTupleChainOwner,
  indexReceiverGuards,
  snapshotGuard,
} from './union-receiver.js';
import {
  constrainedParameterAt,
  namespaceFieldOwner,
  namespaceMemberBinding,
  indexedPropertyName,
  indexedReceiverAccess,
  permitsOptional,
  staticIndexOwner,
  validateTsIndexElement,
} from './index-operand.js';

// The key and owner names come from grammar nodes. Only their scopes and declaration
// identities are deferred until imports and lexical bindings are available.
type TypeAliasProjection =
  | { kind: 'alias'; type: string }
  | { kind: 'application'; type: string; argument?: string }
  | { kind: 'import'; type: string; at: Range; value?: true; args?: readonly string[] };

type ContextualFunction = {
  kind: 'contextual';
  range: Range;
  base: string;
  key?: string;
  nonNullable?: boolean;
  parameters: ({ name: string; range: Range } | null)[];
};

type Projection =
  | ContextualFunction
  | { kind: 'overloads'; signatures: { parameterTypes: string[]; returnType: string }[] }
  | { kind: 'object-methods'; range: Range; blocked?: true | Record<string, true> }
  | { kind: 'signature'; range: Range; parameters: (string | null)[]; result?: string }
  | TypeAliasProjection
  | { kind: 'module'; at: Range }
  | { kind: 'identity' }
  | { kind: 'nullable'; type: string; undefinedOnly?: true }
  | { kind: 'union'; type: string }
  | { kind: 'index' | 'pick'; base: string; key: string }
  | Intersection
  | { kind: 'opaque'; argumentType?: string }
  | { kind: 'map'; type: string; key: string; value: string }
  | { kind: 'optional'; type: string }
  | {
      kind: 'constructor-members';
      members: Record<string, { role: 'constructor' | 'instance' | 'static'; blocked?: true }>;
    }
  | { kind: 'method-access'; access?: 'private' | 'protected'; accessor: boolean }
  | {
      kind: 'shape';
      members: number;
      abstract?: true;
      explicitConstructor?: true;
      /** No instance fields, accessors, decorators or constructor interfere with a base write. */
      forwardsConstructor?: true;
      /** A direct closure is callable. Resolve identifiers in the declaring module. */
      fieldInitializers?: Record<string, string | true>;
      constructorResult?: string;
      // A leading colon marks an inferred primitive (e.g. :number).
      // null means a method body with no proved return type.
      methodResults?: Record<string, string | null>;
      restrictions?: Record<string, 'private' | 'protected'>;
      accessors?: Record<string, true>;
      bases?: string[];
      nonRequired?: string[];
      optionalFields?: Record<string, true>;
      parameterFields?: string[];
      parameterProperties?: Record<string, string | true>;
      // Keep optional keys out of the required instance contract.
      optionalParameterProperties?: Record<string, string | true>;
      readonlyFields?: Record<string, string | true>;
    }
  | MappedProjection
  | { kind: 'conditional'; test: string; yes: string; no: string };
type Intersection = { kind: 'intersection'; bases: string[]; otherKeys: string[] };
type MappedProjection = { kind: 'mapped'; remap?: MappedKey; optional?: boolean };
type MappedKey = {
  prefix: string;
  suffix: string;
  capitalize: boolean;
  step: 'field' | 'call';
};
export type TypeProjections = Record<string, Projection>;

function name(node?: SyntaxNode | null) {
  if (node?.type === 'type_identifier') return canonicalTypeScriptName(node.text);
}

function literal(node?: SyntaxNode | null) {
  if (node?.type === 'literal_type') return literalMethodName(node.firstNamedChild);
}

const primitives = new Set(['number', 'string', 'boolean', 'bigint', 'symbol']);

function intersectionKeys(type: SyntaxNode, bases: string[], keys: string[]) {
  if (type.type !== 'object_type') {
    const base = name(type);
    if (!base) return false;
    bases.push(base);
    return true;
  }
  for (const member of type.namedChildren) {
    if (member.isExtra) continue;
    const key = member.childForFieldName('name');
    if (
      (member.type !== 'property_signature' && member.type !== 'method_signature') ||
      key?.type !== 'property_identifier'
    )
      return false;
    keys.push(canonicalTypeScriptName(key.text));
  }
  return true;
}

/** Inline members may shadow a named member but have no named owner. */
function intersectionProjection(type: SyntaxNode): Intersection | undefined {
  const bases: string[] = [];
  const otherKeys: string[] = [];
  const pending = [type];
  for (const part of pending) {
    if (part.type === 'intersection_type' || part.type === 'parenthesized_type') {
      if (pending.length + part.namedChildCount > 2 * INTERSECTION_LIMIT) return;
      for (const child of part.namedChildren) if (!child.isExtra) pending.push(child);
    } else if (!intersectionKeys(part, bases, otherKeys)) return;
  }
  if (bases.length) return { kind: 'intersection', bases, otherKeys };
}

type ProjectionShape = Extract<Projection, { kind: 'shape' }>;

function recordReadonlyProperty(shape: ProjectionShape, node: SyntaxNode, tokens = node.children) {
  const annotation = node.childForFieldName('type');
  if (!tokens.some((token) => token.type === 'readonly')) return;
  const key = node.childForFieldName('name') ?? node.childForFieldName('pattern');
  if (key?.type !== 'identifier' && key?.type !== 'property_identifier') return;
  // Literal members and parameter properties can lack a class type binding.
  const parameter = node.type === 'required_parameter' || node.type === 'optional_parameter';
  const value = parameter || node.type === 'property_signature' ? annotation?.lastNamedChild : null;
  const base = value?.type === 'generic_type' ? value.childForFieldName('name') : value;
  let type = parameter ? name(value) : undefined;
  if (base?.type === 'nested_type_identifier') type = qualifiedHeritageName(base);
  shape.readonlyFields ??= {};
  shape.readonlyFields[':' + canonicalTypeScriptName(key.text)] = type ?? true;
}

// Only parameter properties contribute keys to a class instance. The
// constructor's ordinary parameters do not participate in assignability.
function recordParameterProperty(shape: ProjectionShape, parameter: SyntaxNode) {
  const key = parameter.childForFieldName('pattern');
  if (key?.type !== 'identifier') return;
  const tokens = parameter.children;
  if (!hasParameterPropertyModifier(tokens)) return;
  recordReadonlyProperty(shape, parameter, tokens);
  const name = ':' + canonicalTypeScriptName(key.text);
  const access = tokens.find((token) => token.type === 'accessibility_modifier')?.text;
  if (access === 'private' || access === 'protected') {
    // A static method can use this name with a different visibility.
    shape.restrictions ??= {};
    shape.restrictions['parameter' + name] = access;
  }
  const type = parameter.childForFieldName('type')?.lastNamedChild;
  let kind = type?.type === 'predefined_type' ? type.text : undefined;
  if (!type) kind = primitiveInitializerType(parameter.childForFieldName('value'));
  const fields =
    parameter.type === 'optional_parameter' ? 'optionalParameterProperties' : 'parameterProperties';
  shape[fields] ??= {};
  shape[fields][name] = kind && primitives.has(kind) ? kind : true;
}

function shapeMemberName(key: SyntaxNode | null) {
  return key?.type === 'property_identifier'
    ? canonicalTypeScriptName(key.text)
    : literalMethodName(key);
}

// A callable field is declared at its initializer, including when a wrapper
// separates it from the field's visibility and optionality tokens.
function memberPosition(member: SyntaxNode) {
  const { row, column } = (closureFieldInitializer(member) ?? member).startPosition;
  return row + 1 + ':' + column;
}

function recordReadonlyParameters(shape: ProjectionShape, member: SyntaxNode) {
  const key = member.childForFieldName('name');
  const name = shapeMemberName(key);
  // A computed ['constructor'] is an ordinary method, unlike a quoted constructor.
  if (name === undefined) return;
  const computedConstructor = name === 'constructor' && key?.type === 'computed_property_name';
  const access = member.namedChildren.find((node) => node.type === 'accessibility_modifier')?.text;
  if (access === 'private' || access === 'protected') {
    shape.restrictions ??= {};
    if (member.type !== 'public_field_definition' && !computedConstructor)
      shape.restrictions[':' + name] = access;
    // Static and instance methods may share a name and differ in visibility.
    shape.restrictions[memberPosition(member)] = access;
  }
  if (member.type === 'public_field_definition' || name !== 'constructor' || computedConstructor)
    return;
  shape.explicitConstructor = true;
  for (const parameter of member.childForFieldName('parameters')?.namedChildren ?? []) {
    if (parameter.type === 'required_parameter' || parameter.type === 'optional_parameter')
      recordParameterProperty(shape, parameter);
  }
}

function recordShape(
  shape: ProjectionShape,
  member: SyntaxNode,
  modifiers: boolean,
  hasReadonly: boolean,
) {
  // A static or optional key is not required on the instance.
  if (member.childCount === member.namedChildCount) return;
  const tokens = member.children;
  if (tokens.some((token) => token.type === 'get' || token.type === 'set')) {
    shape.accessors ??= {};
    shape.accessors[memberPosition(member)] = true;
    if (tokens.some((token) => token.type === 'get'))
      recordFunctionType(shape, member, member.childForFieldName('return_type'));
  }
  if (modifiers && tokens.some((token) => token.type === '?' || token.type === 'static')) {
    const name = shapeMemberName(member.childForFieldName('name'));
    if (name !== undefined) {
      shape.nonRequired ??= [];
      shape.nonRequired.push(name);
    }
    // A static declaration and an optional instance method can share a name.
    if (tokens.some((token) => token.type === 'static')) return;
    if (
      member.type === 'public_field_definition' ||
      member.type === 'method_definition' ||
      member.type === 'method_signature'
    ) {
      shape.optionalFields ??= {};
      shape.optionalFields[memberPosition(member)] = true;
    }
  }
  if (
    hasReadonly &&
    (member.type === 'public_field_definition' || member.type === 'property_signature')
  ) {
    recordReadonlyProperty(shape, member, tokens);
  }
}

/** A single const can name the constructed value. No other declarations
 * or writes may intervene, and the local cannot shadow its constructor. */
function returnedConstruction(body: SyntaxNode) {
  const pair = returnAfterConst(body);
  if (
    pair?.returned.type !== 'identifier' ||
    canonicalTypeScriptName(pair.returned.text) !== pair.local
  )
    return;
  const ctor = newExprConstructorName(pair.initializer);
  if (ctor && ctor !== pair.local && !ctor.startsWith(pair.local + '.')) return ctor;
}

function methodResultKey(member: SyntaxNode) {
  const key = member.childForFieldName('name');
  const name = shapeMemberName(key);
  if (name === undefined) return;
  // A computed method can share its name with the actual constructor.
  if (name !== 'constructor' || key?.type !== 'computed_property_name') return ':' + name;
  return memberPosition(member);
}

// Preserve the expression kind until the consuming program supplies
// its strict-null policy. Ordinary literal returns widen to primitives.
function directResultType(expression: SyntaxNode | null) {
  const value = unwrapLiteral(expression);
  if (!value) return;
  if (value.type === 'null' || value.type === 'undefined') return '?' + value.type;
  const fixed = unwrapLiteral(constAssertionOperand(value) ?? null);
  if (!fixed) return primitiveInitializerType(value);
  if (fixed.endIndex - fixed.startIndex > 4096) return;
  const spelling = argumentLiteral(fixed);
  if (spelling) return literalResultSpelling(spelling);
}

// Keep the instantiated result at the exact method position. The name-based
// entry is used separately for constructor and factory forwarding.
function recordAsyncResult(shape: ProjectionShape, fn: SyntaxNode, result?: string) {
  if (!result) return;
  shape.methodResults ??= {};
  shape.methodResults[memberPosition(fn)] = 'Promise<' + result + '>';
}

// A zero-argument function has no contextual inputs to infer. Limit
// structural comparison to one returned signature with a known scalar result.
function scalarFunctionResult(fn: SyntaxNode) {
  if (
    fn.childForFieldName('type_parameters') ||
    fn.childForFieldName('parameters')?.namedChildCount !== 0
  )
    return;
  const annotation = fn.childForFieldName('return_type');
  if (annotation) {
    const result = unwrappedType(
      fn.type === 'function_type' ? annotation : annotation.lastNamedChild,
    );
    if (!result || result.endIndex - result.startIndex > 4096) return;
    const spelling = result.text;
    return isTypeKeyword(spelling) ? spelling : literalResultSpelling(spelling);
  }
  if (fn.type === 'generator_function' || hasMethodModifier(fn, 'async')) return;
  const body = fn.childForFieldName('body');
  if (body?.type === 'statement_block' && !body.namedChildCount) return 'void';
  const type = directResultType(directReturnValue(fn) ?? null);
  if (type && !type.startsWith('?')) return type;
}

function recordReturnedFunction(
  shape: ProjectionShape,
  member: SyntaxNode,
  value: SyntaxNode | null | undefined,
) {
  if (!value || (value.type !== 'function_type' && !callableKinds.has(value.type))) return;
  const result = scalarFunctionResult(value);
  if (!result) return;
  shape.methodResults ??= {};
  shape.methodResults[memberPosition(member)] = CALLBACK_RESULT_PREFIX + result;
}

// A method returning a type predicate promises more than a boolean.
// Retain the receiver binding for self and the built-in object type.
// Named targets need their own declaration identity.
function recordAnnotatedResult(shape: ProjectionShape, member: SyntaxNode, annotation: SyntaxNode) {
  const result = unwrappedType(annotation.lastNamedChild);
  if (result?.type !== 'type_predicate') return recordReturnedFunction(shape, member, result);
  if (result.childForFieldName('name')?.type !== 'this') return;
  const target = result.childForFieldName('type');
  if (
    target?.type !== 'this_type' &&
    !(target?.type === 'predefined_type' && target.text === 'object')
  )
    return;
  shape.methodResults ??= {};
  shape.methodResults[memberPosition(member)] = ':this is ' + target.text;
}

/** A single ordinary yield widens like a return. A union of distinct
 * literal yields keeps the individual alternatives. */
function literalYields(steps: readonly SyntaxNode[]) {
  const items = new Set<string>();
  let fixed = false;
  let widened: string | undefined;
  for (const step of steps) {
    const value = directYieldValue(step);
    if (!value || value.endIndex - value.startIndex > 4096) return;
    const assertion = constAssertionOperand(value);
    const operand = unwrapLiteral(assertion ?? value);
    if (!operand) return;
    const text = argumentLiteral(operand);
    const literal = text && literalResultSpelling(text);
    if (!literal) return;
    items.add(literal);
    if (assertion) fixed = true;
    widened = primitiveInitializerType(operand);
  }
  if (items.size === 1 && !fixed) return widened;
  if (items.has('false') && items.has('true')) {
    items.delete('false');
    items.delete('true');
    items.add('boolean');
  }
  return [...items].join('|');
}

function generatorElements(steps: readonly SyntaxNode[]) {
  if (!steps.length) return 'never';
  if (steps.length > 1) return literalYields(steps);
  const value = directYieldValue(steps[0]);
  if (value) return directResultType(value);
  // A delegated array yields its elements. Avoid assigning the array itself.
  const source = directYieldValue(steps[0], true);
  if (source?.type !== 'array' || source.namedChildCount > INTERSECTION_LIMIT) return;
  const spread = openArraySpread(source);
  if (typeof spread === 'object' && 'spread' in spread) return spread.elementType;
}

/** A bounded sequence of yields followed by an optional return fixes both
 * output types without tracing branches or interpreting the generator. */
function recordGeneratorResult(shape: ProjectionShape, member: SyntaxNode, body: SyntaxNode) {
  if (body.namedChildCount > INTERSECTION_LIMIT || body.hasError) return;
  const steps = body.namedChildren.filter((n) => !n.isExtra);
  const last = steps.at(-1);
  const returned = last?.type === 'return_statement';
  if (returned) steps.pop();
  const yielded = generatorElements(steps);
  const value = returned ? last.namedChildren.find((n) => !n.isExtra) : undefined;
  const final = value ? directResultType(value) : 'void';
  if (!yielded || !final || yielded.startsWith('?') || final.startsWith('?')) return;
  const wrapper = hasMethodModifier(member, 'async') ? 'AsyncGenerator' : 'Generator';
  shape.methodResults ??= {};
  shape.methodResults[memberPosition(member)] = wrapper + '<' + yielded + ',' + final + ',unknown>';
}

function recordMethodResult(shape: ProjectionShape, member: SyntaxNode) {
  const parameters = member.childForFieldName('parameters');
  if (!parameters) return;
  const annotation = member.childForFieldName('return_type');
  if (annotation) return recordAnnotatedResult(shape, member, annotation);
  const body = member.childForFieldName('body');
  if (!body) return;
  const key = methodResultKey(member);
  const tokens = member.children;
  if (
    key === undefined ||
    tokens.some(
      (token) =>
        token.type === '?' ||
        token.type === 'get' ||
        token.type === 'set' ||
        token.type === 'static',
    )
  )
    return;
  if (tokens.some((token) => token.type === '*')) return recordGeneratorResult(shape, member, body);
  const async = tokens.some((token) => token.type === 'async');
  // Class methods without a return statement infer void, even if they throw.
  // Use the implementation position so overloads keep their declared results.
  if (
    body.namedChildCount &&
    body.endIndex - body.startIndex <= 4096 &&
    !body.text.includes('return')
  ) {
    if (key !== ':constructor' && !body.hasError) {
      shape.methodResults ??= {};
      shape.methodResults[memberPosition(member)] = async ? 'Promise<void>' : 'void';
    }
    return;
  }
  recordBodyResult(shape, member, key, body, parameters.namedChildCount === 0, async);
}

function recordBodyResult(
  shape: ProjectionShape,
  member: SyntaxNode,
  key: string,
  body: SyntaxNode,
  unbound: boolean,
  async: boolean,
) {
  const result = singleReturnExpression(member);
  if (!unbound && body.namedChildCount && !result) return;
  const literal = directResultType(result ?? null);
  // A parameter can shadow a constructor in the body.
  let value: string | undefined;
  if (!body.namedChildCount) value = 'void';
  else if (unbound) value = result ? newExprConstructorName(result) : returnedConstruction(body);
  let type = !async && literal ? ':' + literal : (value ?? null);
  if (async) {
    if (value) type = 'Promise<' + value + '>';
    recordAsyncResult(shape, member, body.namedChildCount ? literal : 'void');
  } else if (!literal && result) recordReturnedFunction(shape, member, unwrapLiteral(result));
  shape.methodResults ??= {};
  shape.methodResults[key] = type;
}

// A getter's own arity is unrelated to the callable that it returns.
function recordFunctionType(
  shape: ProjectionShape,
  member: SyntaxNode,
  annotation: SyntaxNode | null,
) {
  const signature = unwrappedType(annotation?.lastNamedChild);
  if (signature?.type !== 'function_type') return;
  const type = scalarFunctionResult(signature);
  if (!type) return;
  shape.methodResults ??= {};
  shape.methodResults[memberPosition(member)] = ':' + type;
}

function recordCallableResult(shape: ProjectionShape, member: SyntaxNode) {
  const fn = closureFieldInitializer(member);
  if (!fn) return recordFunctionType(shape, member, member.childForFieldName('type'));
  // A written field or assertion can expose a different signature.
  if (callableFieldSignature(member, fn) !== fn) return;
  const annotation = fn.childForFieldName('return_type');
  if (annotation) return recordAnnotatedResult(shape, fn, annotation);
  const body = fn.childForFieldName('body');
  if (fn.type === 'generator_function') {
    if (body) recordGeneratorResult(shape, fn, body);
    return;
  }
  const value = directReturnValue(fn);
  const literal = directResultType(value ?? null);
  const async = hasMethodModifier(fn, 'async');
  if (!literal && (body?.type !== 'statement_block' || body.namedChildCount)) {
    if (!async) recordReturnedFunction(shape, fn, value);
    return;
  }
  if (async) return recordAsyncResult(shape, fn, literal ?? 'void');
  shape.methodResults ??= {};
  shape.methodResults[memberPosition(fn)] = literal ? ':' + literal : 'void';
}

function recordClassMethod(
  shape: ProjectionShape,
  member: SyntaxNode,
  parameters: boolean,
  constructions: boolean,
) {
  if (member.type === 'public_field_definition') {
    if (parameters) recordReadonlyParameters(shape, member);
    if (constructions) recordCallableResult(shape, member);
    return;
  }
  if (member.type !== 'method_definition' && member.type !== 'method_signature') return;
  if (parameters) recordReadonlyParameters(shape, member);
  if (constructions && member.type === 'method_definition') recordMethodResult(shape, member);
}

/** Only a public instance field written as the parameter itself forwards its type. */
function parameterField(shape: ProjectionShape, member: SyntaxNode, parameter: string) {
  if (member.type !== 'public_field_definition' && member.type !== 'property_signature') return;
  const key = member.childForFieldName('name');
  if (key?.type !== 'property_identifier') return;
  if (name(member.childForFieldName('type')?.lastNamedChild) !== parameter) return;
  const access = member.namedChildren.find((child) => child.type === 'accessibility_modifier');
  if (access && access.text !== 'public') return;
  shape.parameterFields ??= [];
  shape.parameterFields.push(canonicalTypeScriptName(key.text));
}

// A later initializer can write to an earlier field. Keep evidence only
// when every initializer is a direct function or a read of a binding.
function simpleClassMember(shape: ProjectionShape, member: SyntaxNode) {
  if (member.type === 'method_definition') return true;
  if (!isClassField(member) || hasMethodModifier(member, 'accessor')) return false;
  const key = member.childForFieldName('name') ?? member.childForFieldName('property');
  const value = member.childForFieldName('value');
  if (key?.type !== 'property_identifier' || !value) return false;
  if (value.type !== 'identifier' && !closureFieldInitializer(member)) return false;
  shape.fieldInitializers ??= {};
  if (!isStaticField(member))
    shape.fieldInitializers[':' + canonicalTypeScriptName(key.text)] =
      value.type === 'identifier' ? canonicalTypeScriptName(value.text) : true;
  return true;
}

function shapeMembers(type: SyntaxNode, parameter: string | undefined, forwards: boolean) {
  const shape: ProjectionShape = { kind: 'shape', members: 0 };
  // Avoid enumerating each member's tokens on the usual modifier-free
  // path. Bound the prefilter even for deeply nested declarations.
  const classBody = type.type === 'class_body';
  const text = type.endIndex - type.startIndex <= 4096 ? type.text : '';
  const modifiers = !text || /static|\?|\b(?:get|set)\b/u.test(text);
  const hasReadonly = !text || text.includes('readonly');
  const constructions = classBody && (!text || text.includes('(') || text.includes('=>'));
  const parameters = classBody && (!text || /private|protected|constructor|\\/.test(text));
  const decorators = forwards && (!text || text.includes('@'));
  for (const member of type.namedChildren) {
    if (member.isExtra) continue;
    // Both sibling and attached decorators can add instance initializers.
    forwards &&=
      shape.members < INTERSECTION_LIMIT &&
      (!decorators || !member.childForFieldName('decorator')) &&
      simpleClassMember(shape, member);
    if (member.type === 'decorator') continue;
    shape.members++;
    if (shape.members <= INTERSECTION_LIMIT) recordMember(member);
  }
  if (!forwards || shape.explicitConstructor || shape.accessors) delete shape.fieldInitializers;
  else if (!shape.fieldInitializers) shape.forwardsConstructor = true;
  return shape;

  function recordMember(member: SyntaxNode) {
    if (parameters || constructions) recordClassMethod(shape, member, parameters, constructions);
    if (modifiers || hasReadonly) recordShape(shape, member, modifiers, hasReadonly);
    if (parameter) parameterField(shape, member, parameter);
  }
}

function shapeBases(anchor: SyntaxNode) {
  if (anchor.namedChildCount === 2) return;
  const heritage = anchor.namedChildren.find(
    (part) => part.type === 'extends_type_clause' || part.type === 'class_heritage',
  );
  if (!heritage) return;
  const bases: string[] = [];
  for (const part of heritage.namedChildren) {
    if (part.isExtra) continue;
    const parent = part.type === 'extends_clause' ? part.childForFieldName('value') : part;
    if (parent?.type !== 'type_identifier' && parent?.type !== 'identifier') return null;
    bases.push(canonicalTypeScriptName(parent.text));
  }
  return bases;
}

/** A quoted property, computed key or index signature can be absent from scope
 * bindings. Comparing counts prevents an incomplete scope proving uniqueness. */
function shapeEvidence(
  anchor: SyntaxNode,
  type: SyntaxNode,
  parameter?: string,
): Projection | undefined {
  if (type.type !== 'interface_body' && type.type !== 'class_body' && type.type !== 'object_type')
    return;
  const bases = shapeBases(anchor);
  if (bases === null) return;
  const forwards =
    anchor.type === 'class_declaration' &&
    (!bases || bases.length === 1) &&
    !anchor.childForFieldName('decorator') &&
    !anchor.parent?.childForFieldName('decorator');
  const shape = shapeMembers(type, parameter, forwards);
  if (anchor.type === 'abstract_class_declaration') shape.abstract = true;
  if (bases) shape.bases = bases;
  return shape;
}

/** One string-key substitution. Escape sequences, additional placeholders and
 * arbitrary type functions cannot be inverted from the member spelling. */
function mappedKeyTemplate(
  alias: SyntaxNode,
  key: string,
  step: MappedKey['step'],
): MappedKey | undefined {
  if (alias.type !== 'template_literal_type') return;
  let prefix = '',
    suffix = '';
  let expr: SyntaxNode | undefined;
  for (const part of alias.namedChildren) {
    if (part.type === 'template_type' && !expr) expr = part.firstNamedChild;
    else if (part.type !== 'string_fragment') return;
    else if (expr) suffix += part.text;
    else prefix += part.text;
  }
  const capitalize = expr?.type === 'generic_type';
  if (capitalize) {
    const args = expr.childForFieldName('type_arguments');
    if (name(expr.childForFieldName('name')) !== 'Capitalize' || args?.namedChildCount !== 1)
      return;
    expr = args.firstNamedChild;
  }
  if (expr?.type !== 'intersection_type' || expr.namedChildCount !== 2) return;
  const left = expr.firstNamedChild,
    right = expr.lastNamedChild;
  if (
    (name(left) === key && right.text === 'string') ||
    (name(right) === key && left.text === 'string')
  )
    return { prefix, suffix, capitalize, step };
}

function mappedFields(annotation: string | undefined, remap?: MappedKey): MappedProjection {
  const fact: MappedProjection = { kind: 'mapped' };
  if (remap) fact.remap = remap;
  const optional = mappedOptionalModifier(annotation);
  if (optional !== undefined) fact.optional = optional;
  return fact;
}

function mappedProjection(type: SyntaxNode, parameter: string): Projection | undefined {
  if (type.type !== 'object_type' || type.namedChildCount !== 1) return;
  const item = type.firstNamedChild;
  const clause = item?.firstNamedChild;
  if (clause?.type !== 'mapped_type_clause') return;
  const key = name(clause.childForFieldName('name'));
  const domain = clause.childForFieldName('type');
  const annotation = item?.childForFieldName('type');
  if (
    !key ||
    key === parameter ||
    domain?.type !== 'index_type_query' ||
    name(domain.firstNamedChild) !== parameter
  )
    return;
  // T[K] is the child of the type field for all four modifiers (plain, ?, +?, -?).
  // Optionality changes presence, while a successful read still belongs to T's key.
  let value = annotation?.firstNamedChild;
  const getter = value?.type === 'function_type';
  if (getter) {
    if (
      value.childForFieldName('type_parameters') ||
      value.childForFieldName('parameters')?.namedChildCount !== 0
    )
      return;
    value = value.childForFieldName('return_type');
  }
  if (
    value?.type !== 'lookup_type' ||
    name(value.firstNamedChild) !== parameter ||
    name(value.lastNamedChild) !== key
  )
    return;
  const alias = clause.childForFieldName('alias');
  if (!alias) return getter ? undefined : mappedFields(annotation?.type);
  const remap = mappedKeyTemplate(alias, key, getter ? 'call' : 'field');
  if (remap) return mappedFields(annotation?.type, remap);
}

function projectionForParameter(type: SyntaxNode, parameter: string): Projection | undefined {
  if (name(type) === parameter) return { kind: 'identity' };
  if (type.type === 'conditional_type' && name(type.childForFieldName('left')) === parameter) {
    const test = type.childForFieldName('right')?.text;
    const yes = name(type.childForFieldName('consequence'));
    const no = name(type.childForFieldName('alternative'));
    if (test && primitives.has(test) && yes && no) return { kind: 'conditional', test, yes, no };
  }
  return mappedProjection(type, parameter);
}

function indexedProjection(type: SyntaxNode): Projection | undefined {
  const container = type.firstNamedChild;
  if (container?.type === 'array_type' && type.lastNamedChild?.text === 'number') {
    const item = container.firstNamedChild;
    if (!item) return;
    const target = name(item);
    return target ? { kind: 'alias', type: target } : typeAliasApplication(item);
  }
  const base =
    container?.type === 'generic_type' ? canonicalTypeSpelling(container.text) : name(container);
  const key = literal(type.lastNamedChild);
  if (
    key &&
    !key.includes('.') &&
    container?.type === 'type_query' &&
    container.firstChild?.text !== ''
  )
    return importTypeAlias(container, key);
  if (base && key) return { kind: 'index', base, key };
}

/** A written module query can project an export at a later member access. */
function moduleProjection(type: SyntaxNode): Projection | undefined {
  const call = type.lastNamedChild;
  if (
    type.firstChild?.text === 'typeof' &&
    call?.type === 'call_expression' &&
    call.childForFieldName('function')?.type === 'import'
  )
    return { kind: 'module', at: syntheticCapture('@import.statement', call, '').range };
}

function projection(type: SyntaxNode, parameter?: string): Projection | undefined {
  if (type.hasError) return;
  if (type.type === 'member_expression') return importTypeAlias(type);
  if (type.type === 'type_query') return moduleProjection(type);
  if (parameter) return projectionForParameter(type, parameter);
  const alias = name(type);
  if (alias) return { kind: 'alias', type: alias };
  if (type.type === 'lookup_type') return indexedProjection(type);
  if (type.type === 'generic_type' && name(type.childForFieldName('name')) === 'Pick') {
    const args = type.childForFieldName('type_arguments');
    const base = name(args?.firstNamedChild);
    const key = literal(args?.lastNamedChild);
    if (args?.namedChildCount === 2 && base && key) return { kind: 'pick', base, key };
  }
  if (type.type === 'intersection_type') return intersectionProjection(type) ?? { kind: 'opaque' };
}

export function importTypePath(call: SyntaxNode | null, path = '') {
  while (call?.type === 'member_expression') {
    // On import types the grammar's property field can point through
    // the object to the innermost name. Take this node's own property.
    const property = call.lastNamedChild;
    if (property?.type !== 'property_identifier') return;
    const part = canonicalTypeScriptName(property.text);
    path = path ? part + '.' + path : part;
    call = call.childForFieldName('object');
  }
  if (
    !path ||
    call?.type !== 'call_expression' ||
    call.childForFieldName('function')?.type !== 'import'
  )
    return;
  return { path, call };
}

/** An inline import names a published type without declaring a local binding. */
function importTypeAlias(type: SyntaxNode, key?: string): TypeAliasProjection | undefined {
  // A missing semicolon can split Item['field'] or Item[] after Item.
  // The member alone then names the wrong receiver.
  if (type.parent?.hasError) return;
  const query = type.type === 'type_query' ? type : type.parent;
  // A recovered generic import has an empty marker. Only a written typeof queries a value.
  const value = query?.type === 'type_query' && query.firstChild?.text !== '';
  let call: SyntaxNode | null = type;
  if (type.type === 'type_query') {
    const applied = type.firstNamedChild;
    if (value) call = applied;
    else if (applied?.type === 'instantiation_expression')
      call = applied.childForFieldName('function');
    else return;
  }
  const target = importApplicationTarget(call, key);
  if (!target) return;
  const applied = call?.parent;
  const args =
    applied?.type === 'instantiation_expression'
      ? applied
          .childForFieldName('type_arguments')
          ?.namedChildren.filter((n) => !n.isExtra)
          .map(resultTypeArgument)
      : undefined;
  return {
    kind: 'import',
    type: target.path,
    ...(value && { value: true }),
    ...(args && { args }),
    at: syntheticCapture('@import.statement', target.call, '').range,
  };
}

// The zero-width qualifier is an export assignment, never a named or
// default export. Keep it out of importTypePath's reference captures.
function importApplicationTarget(member: SyntaxNode | null, key?: string) {
  if (!key && member?.type === 'member_expression' && member.lastNamedChild?.text === '') {
    const call = member.childForFieldName('object');
    if (call?.childForFieldName('function')?.type === 'import') return { call, path: '' };
  }
  return importTypePath(member, key);
}

function typeAliasApplication(type: SyntaxNode): Projection | undefined {
  if (type.type === 'type_query' && type.firstNamedChild?.type === 'identifier')
    return { kind: 'alias', type: 'typeof ' + canonicalTypeScriptName(type.firstNamedChild.text) };
  if (type.type === 'type_query') return importTypeAlias(type);
  if (type.type === 'union_type') return primitiveUnionProjection(type) ?? nullableAlias(type);
  if (
    type.type === 'literal_type' ||
    (type.type === 'predefined_type' &&
      (isAnyOrNever(type.text) || type.text === 'unknown' || type.text === 'void'))
  )
    return { kind: 'opaque', argumentType: type.text };
  if (type.type === 'predefined_type' && primitives.has(type.text))
    return { kind: 'alias', type: type.text };
  if (type.type === 'nested_type_identifier') {
    const target = qualifiedHeritageName(type);
    if (target) return { kind: 'application', type: target };
  }
  if (type.type !== 'generic_type') return;
  const args = type.childForFieldName('type_arguments');
  if (args?.namedChildCount !== 1) return;
  const base = type.childForFieldName('name');
  const value = args.firstNamedChild;
  const target = name(base) ?? (base && qualifiedHeritageName(base));
  if (!target || !value) return;
  // Direct methods need only the owner. Keep a named argument separately
  // for the property substitution path.
  return {
    kind: 'application',
    type: target,
    argument: name(value) ?? qualifiedHeritageName(value),
  };
}

export const MAP_APPLICATION = /^(Map|ReadonlyMap|WeakMap)\s*</u;

/** Keep the non-null owner or the union still needed to check receiver ambiguity. */
function nullableAlias(type: SyntaxNode): Projection | undefined {
  if (type.endIndex - type.startIndex > 4096) return;
  const spelling = type.text;
  const arms = nonNullableArms(spelling);
  if (arms.length === 1 && isNamedType(arms[0]))
    return {
      kind: 'nullable',
      type: arms[0],
      undefinedOnly: normalizeDestructureParamType(spelling, true) === arms[0] ? true : undefined,
    };
  if (arms.length > 1 && arms.length <= INTERSECTION_LIMIT && arms.some(isNamedType))
    return { kind: 'union', type: spelling };
}

/** Only self-contained primitive alternatives can be read in a consumer's scope. */
function primitiveUnionProjection(type: SyntaxNode): Projection | undefined {
  const parts = namedUnion(type, true);
  if (
    parts?.every(
      (part) =>
        primitives.has(part) ||
        part === 'null' ||
        part === 'undefined' ||
        part === 'unknown' ||
        part === 'any' ||
        part === 'void' ||
        isLiteralParameter(part),
    )
  )
    return { kind: 'opaque', argumentType: parts.join('|') };
}

function mapApplication(type: SyntaxNode): Projection | undefined {
  if (type.type !== 'generic_type' || type.hasError) return;
  const container = MAP_APPLICATION.exec(type.text)?.[1];
  const args = container && typeApplicationArguments(type.text);
  if (container && args?.length === 2)
    return { kind: 'map', type: container, key: args[0], value: args[1] };
}

export function projectedMapAlias(name: string, source: TypeRef, indexes: ScopeResolutionIndexes) {
  const projection = projectedCollectionAlias(name, source, indexes);
  if (projection?.kind === 'map') return projection;
}

export function projectedCollectionAlias(
  name: string,
  source: TypeRef,
  indexes: ScopeResolutionIndexes,
) {
  const workspace = projectionWorkspace(indexes);
  if (!workspace?.active) return;
  const alias = declaration(name, {
    scope: source.declaredAtScope,
    position: source.lookupPosition,
    indexes,
  });
  if (alias?.type !== 'TypeAlias' || !alias.declarationRange) return;
  const fact = at(workspace, alias.filePath, alias.declarationRange);
  if (
    fact?.kind === 'identity' ||
    (fact?.kind === 'nullable' && alias.typeParameters?.[0]?.name === fact.type)
  ) {
    const args = typeApplicationArguments(
      stripNullableUnion(source.declaredSpelling ?? source.rawName),
    );
    if (args?.length === 1) return { kind: fact.kind, source: atSource(source, source, args[0]) };
    return;
  }
  if (
    fact?.kind !== 'map' &&
    fact?.kind !== 'application' &&
    fact?.kind !== 'alias' &&
    fact?.kind !== 'nullable' &&
    (fact?.kind !== 'union' || alias.typeParameters?.length)
  )
    return;
  const { scope, position } = contextFor(alias.filePath, alias.declarationRange, indexes);
  const binding: TypeRef = {
    source: 'annotation',
    rawName: fact.type,
    declaredAtScope: scope,
    lookupPosition: position,
    lookupPurpose: 'type',
  };
  return { ...fact, parameters: alias.typeParameters, source: binding };
}

/** Only an unparameterized construct signature or a single return of a
 * class value can establish a constructor result without substitution. */
function constructorResult(body: SyntaxNode, shape: ProjectionShape) {
  if (shape.members !== 1 || (!shape.explicitConstructor && body.type !== 'interface_body')) return;
  const member = body.namedChildren.find((child) => !child.isExtra);
  const parameters = member?.childForFieldName('parameters');
  if (!member || !parameters || parameters.namedChildren.some((child) => !child.isExtra)) return;
  if (member.type === 'construct_signature' && !member.childForFieldName('type_parameters'))
    return name(member.childForFieldName('type')?.lastNamedChild);
  if (
    member.type !== 'method_definition' ||
    shape.methodResults?.[':constructor'] !== null ||
    shape.restrictions?.[':constructor']
  )
    return;
  const result = singleReturnExpression(member);
  if (result?.type === 'identifier') return canonicalTypeScriptName(result.text);
}

function contextualMember(member: SyntaxNode) {
  const object = member.parent;
  if (object?.type !== 'object' || object.parent?.type !== 'variable_declarator') return;
  const base = name(object.parent.childForFieldName('type')?.lastNamedChild);
  if (!base) return;
  const key = member.childForFieldName(member.type === 'pair' ? 'key' : 'name');
  if (key?.type === 'property_identifier') return { base, key: canonicalTypeScriptName(key.text) };
}

function contextualType(fn: SyntaxNode) {
  if (fn.type === 'method_definition') return contextualMember(fn);
  if (fn.type !== 'arrow_function' && fn.type !== 'function_expression') return;
  const parent = fn.parent;
  if (parent?.type === 'pair') return contextualMember(parent);
  if (parent?.type !== 'variable_declarator') return;
  const type = parent.childForFieldName('type')?.lastNamedChild;
  if (!type || type.hasError) return;
  const base = name(type);
  if (base) return { base };
  const nonNullable =
    type.type === 'generic_type' && name(type.childForFieldName('name')) === 'NonNullable';
  const args = nonNullable ? type.childForFieldName('type_arguments') : null;
  const indexed = args?.namedChildCount === 1 ? args.firstNamedChild : type;
  if (indexed?.type !== 'lookup_type') return;
  const selected = projection(indexed);
  if (selected?.kind === 'index') return { base: selected.base, key: selected.key, nonNullable };
}

function signatureParameter(parameter: SyntaxNode) {
  if (
    parameter.type !== 'required_parameter' ||
    parameter.childForFieldName('type')?.lastNamedChild?.type !== 'type_identifier'
  )
    return null;
  const id = parameter.childForFieldName('pattern');
  return id?.type === 'identifier' ? canonicalTypeScriptName(id.text) : null;
}

function contextualParameter(parameter: SyntaxNode) {
  if (
    parameter.type !== 'identifier' &&
    (parameter.type !== 'required_parameter' ||
      parameter.childForFieldName('type') ||
      parameter.childForFieldName('value'))
  )
    return null;
  const id = parameter.type === 'identifier' ? parameter : parameter.childForFieldName('pattern');
  if (id?.type !== 'identifier') return null;
  return {
    name: canonicalTypeScriptName(id.text),
    range: syntheticCapture('@type-binding.parameter', parameter, '').range,
  };
}

function parameterProjectionAnchor(fn: SyntaxNode) {
  // On either side of the assignment a setter takes the entire callable.
  if (
    (fn.type === 'method_signature' || fn.type === 'method_definition') &&
    hasMethodModifier(fn, 'set')
  )
    return;
  if (fn.type !== 'function_type') return fn;
  const owner = fn.parent?.type === 'type_annotation' ? fn.parent.parent : fn.parent;
  if (owner?.type === 'property_signature' || owner?.type === 'type_alias_declaration')
    return owner;
}

/** Check data keys for overwrites and leave ordered type overloads intact.
 * Calling a getter result never invokes the accessor as a method. */
function blockedObjectMembers(literal: SyntaxNode): true | Record<string, true> | undefined {
  const fields = literal.type === 'object' ? literalBindings(literal) : undefined;
  if (literal.type === 'object' && !fields) return true;
  let blocked: Record<string, true> | undefined;
  for (const member of fields?.values() ?? literal.namedChildren) {
    if (member.type !== 'method_definition' && member.type !== 'method_signature') continue;
    if (!hasMethodModifier(member, 'get') && !hasMethodModifier(member, 'set')) continue;
    const key = member.childForFieldName('name');
    const name =
      key?.type === 'property_identifier'
        ? canonicalTypeScriptName(key.text)
        : methodPropertyName(key);
    if (name === undefined) return true;
    blocked ??= {};
    blocked['.' + name] = true;
  }
  return blocked;
}

export function recordObjectConstraint(literal: SyntaxNode, facts?: TypeProjections) {
  const type = literal.parent?.type === 'parenthesized_type' ? literal.parent : literal;
  const parameter = type.parent?.type === 'constraint' ? type.parent.parent : undefined;
  const fn = parameter?.parent?.parent;
  const key = name(parameter?.childForFieldName('name'));
  return key && fn ? recordInlineObject(literal, fn, facts, ':' + key) : facts;
}

function recordInlineObject(
  literal: SyntaxNode,
  anchor: SyntaxNode,
  facts?: TypeProjections,
  suffix = '',
) {
  const { row, column } = anchor.startPosition;
  const key = 'object:' + (row + 1) + ':' + column + suffix;
  facts ??= {};
  facts[key] ??= {
    kind: 'object-methods',
    range: syntheticCapture('@scope.object', literal, '').range,
    blocked: blockedObjectMembers(literal),
  };
  return facts;
}

/** An inferred mutable object keeps its original member declarations. */
function recordLiteralMethods(literal: SyntaxNode | null, facts?: TypeProjections) {
  if (literal?.type !== 'object') return facts;
  const declaration = outerParenthesizedExpression(literal).parent;
  if (
    declaration?.type !== 'variable_declarator' ||
    declaration.childForFieldName('type') ||
    declaration.parent?.childForFieldName('kind')?.type !== 'let'
  )
    return facts;
  return recordInlineObject(literal, literal, facts);
}

function recordInlineMethod(fn: SyntaxNode, facts?: TypeProjections) {
  const literal = fn.parent;
  if (literal?.type !== 'object_type') return facts;
  let type = literal;
  while (type.parent?.type === 'union_type' || type.parent?.type === 'parenthesized_type')
    type = type.parent;
  if (type.type === 'union_type' && stripNullableUnion(type.text) !== literal.text) return facts;
  const annotation = type.parent;
  const declaration = annotation?.type === 'type_annotation' ? annotation.parent : undefined;
  if (!declaration) return facts;
  // Parameters and variables use their type's own span, whereas a return
  // belongs to the function that declares it.
  const anchor =
    type.type !== 'union_type' && declaration.childForFieldName('type')?.id === annotation?.id
      ? literal
      : declaration;
  return recordInlineObject(literal, anchor, facts);
}

/** Retain slot order, including holes for explicit parameters and destructuring.
 * The declaration's scope already holds the annotation for every named slot. */
export function recordParameterProjection(
  fn: SyntaxNode,
  range: Range,
  parameters: (node: SyntaxNode) => SyntaxNode[],
  facts?: TypeProjections,
) {
  if (fn.type === 'method_signature') facts = recordInlineMethod(fn, facts);
  if (fn.type === 'method_definition') facts = recordLiteralMethods(fn.parent, facts);
  // A return containing fields alone has no method signature to record its owner.
  const returned = unwrappedType(fn.childForFieldName('return_type')?.firstNamedChild);
  if (returned?.type === 'object_type') facts = recordInlineObject(returned, fn, facts);
  const signature = fn.type === 'function_type' || fn.type === 'method_signature';
  const context = signature ? undefined : contextualType(fn);
  if ((!signature && !context) || fn.childForFieldName('type_parameters')) return facts;
  const anchor = parameterProjectionAnchor(fn);
  if (!anchor) return facts;
  const result =
    anchor.type === 'type_alias_declaration'
      ? name(fn.childForFieldName('return_type'))
      : undefined;
  const slots = parameters(fn);
  if (!slots.length && !result) return facts;
  const fact: Projection = context
    ? { kind: 'contextual', range, parameters: slots.map(contextualParameter), ...context }
    : { kind: 'signature', range, parameters: slots.map(signatureParameter), result };
  if (!result && !fact.parameters.some(Boolean)) return facts;
  const { row, column } = anchor.startPosition;
  facts ??= {};
  facts[row + 1 + ':' + column] ??= fact;
  return facts;
}

// A constraint does not change the argument forwarded by a named alias.
function projectionParameter(parameter: SyntaxNode | null, type: SyntaxNode) {
  if (parameter?.namedChildCount === 1) return true;
  return (
    parameter?.namedChildCount === 2 &&
    parameter.childForFieldName('constraint') &&
    type.type === 'generic_type'
  );
}

/** A computed or static constructor key defines a method, even if the class
 * also declares its own constructor. Keep overload signatures independent. */
export function recordConstructorMember(node: SyntaxNode, facts?: TypeProjections) {
  if (node.parent?.type !== 'class_body') return facts;
  const { row, column } = node.startPosition;
  const key = row + 1 + ':' + column;
  const access = facts?.[key];
  const computed = node.childForFieldName('name')?.type === 'computed_property_name';
  const instance = computed ? 'instance' : 'constructor';
  const role = hasMethodModifier(node, 'static') ? 'static' : instance;
  const blocked =
    hasMethodModifier(node, 'get') ||
    hasMethodModifier(node, 'set') ||
    node.namedChildren.some(
      (token) => token.type === 'accessibility_modifier' && token.text === 'private',
    ) ||
    (access?.kind === 'method-access' && access.access === 'private');
  facts ??= {};
  const group = (facts.constructors ??= { kind: 'constructor-members', members: {} });
  if (group.kind === 'constructor-members')
    group.members[key] = { role, ...(blocked && { blocked: true }) };
  return facts;
}

export function recordProjection(
  anchor: SyntaxNode,
  type: SyntaxNode | null,
  facts?: TypeProjections,
) {
  if (!type) return facts;
  const parameters = anchor.childForFieldName('type_parameters');
  const parameter = parameters?.firstNamedChild;
  const map = anchor.type === 'type_alias_declaration' && mapApplication(type);
  if (
    !map &&
    // Access modifiers apply independently of the number of class parameters.
    type.type !== 'class_body' &&
    parameters &&
    (parameters.namedChildCount !== 1 || !projectionParameter(parameter, type))
  )
    return facts;
  const parameterName =
    parameters?.namedChildCount === 1 ? name(parameter?.childForFieldName('name')) : undefined;
  const fact: Projection | false | undefined =
    map ||
    (anchor.type === 'property_signature'
      ? { kind: 'optional', type: canonicalTypeSpelling(type.text) }
      : (projection(type, parameterName) ??
        (!type.hasError &&
          ((anchor.type === 'type_alias_declaration' && typeAliasApplication(type)) ||
            shapeEvidence(anchor, type, parameterName)))));
  if (fact) {
    if (fact.kind === 'shape' && anchor.namedChildCount === 2) {
      const result = constructorResult(type, fact);
      if (result) fact.constructorResult = result;
    }
    facts ??= {};
    const { row, column } = anchor.startPosition;
    facts[row + 1 + ':' + column] = fact;
  }
  return facts;
}

const restrictedConstructors = new WeakMap<ScopeResolutionIndexes['scopeTree'], Workspace>();

function restrictsConstruction(fact: Projection) {
  return fact.kind === 'shape' && !!(fact.abstract || fact.restrictions?.[':constructor']);
}

/** The lexical pass removes a published constructor if its value changes. */
function exportedClassName(def: SymbolDefinition, workspace?: Workspace) {
  if (def.type !== 'Class' || !def.declarationRange) return;
  const key = simpleQualifiedName(def);
  const source = workspace?.files.get(def.filePath);
  if (key && source?.exportedConstructors?.[':' + key] === sourceRangeKey(def.declarationRange))
    return key;
}

/** Look up the actual constructor in the producer, never by its name at the call. */
function bindImportedResult(
  {
    scope,
    name,
    at: position,
    getter,
    iteration,
  }: NonNullable<ReceiverFacts['importedResults']>[number],
  workspace: Workspace,
  indexes: ScopeResolutionIndexes,
) {
  const value = lookupNameClaim(scope, name, indexes, { position, purpose: 'value' });
  if (value.bindings.length !== 1 || value.scope?.kind !== 'Module') return;
  const { origin, def } = value.bindings[0];
  if (origin !== 'import' || def.type !== 'Class' || !def.declarationRange) return;
  const type = lookupNameClaim(value.scope.id, name, indexes, { position, purpose: 'type' });
  if (type.bindings.length !== 1 || type.bindings[0].def.nodeId !== def.nodeId) return;
  if (!exportedClassName(def, workspace)) return;
  const target = constructorDeclaration(def.nodeId, def.nodeId, indexes);
  if (!target || target.shape.explicitConstructor) return;
  const fn = indexes.scopeTree.getScope(scope);
  const parent = indexes.scopeTree.getParent(scope);
  const producer = fn?.ownedDefs.find((d) => d.type === 'Method' || d.type === 'Function');
  if (!fn || !parent || !producer || producer.isOverloadSignature) return;
  const member = simpleQualifiedName(producer);
  const peers = member ? parent.bindings.get(member) : undefined;
  if (
    !peers ||
    (!iteration && peers.length !== 1) ||
    originalCallable(peers)?.nodeId !== producer.nodeId
  )
    return;
  if (!getter && !iteration) {
    workspace.importedResults ??= new Map();
    workspace.importedResults.set(producer.nodeId, producer);
  }
  // Only the run's scope maps are writable. Reused declarations retain no import decision.
  const bindings = parent.typeBindings as Map<string, TypeRef>;
  bindings.set(iteration ?? (getter ? staticGetterKey(scope) : scope), {
    source: 'constructor-inferred',
    rawName: name,
    bindingRange: fn.range,
    declaredAtScope: value.scope.id,
    lookupPosition: position,
    lookupPurpose: 'value',
  });
}

function includeProjection(
  channel: ReturnType<typeof declarationScope>,
): channel is NonNullable<typeof channel> {
  return !!(
    channel?.projections ||
    channel?.returnedCallables?.getters ||
    channel?.changedLiteralCalls ||
    channel?.referencePaths ||
    channel?.assignedExport ||
    channel?.commonJsObjectExport ||
    channel?.indexedInvocations?.nullableMembers ||
    channel?.indexedInvocations?.callGuards ||
    channel?.indexedInvocations?.contractOperands ||
    channel?.indexedInvocations?.contractReceivers ||
    channel?.receiverGuards ||
    channel?.valueAliases ||
    channel?.replacedLiteralMembers ||
    channel?.overloadBodies ||
    channel?.delegatedMethods ||
    channel?.changedReceivers ||
    channel?.opaqueMemberWrites ||
    channel?.explicitCallTypes ||
    channel?.annotatedCallables ||
    channel?.callArguments
  );
}

function contextualDeclaration(site: ContextualFunction, context: Context) {
  if (
    site.nonNullable &&
    (bindsTypeParameter(context.scope, 'NonNullable', context.indexes) ||
      lookupNameClaim(context.scope, 'NonNullable', context.indexes, {
        purpose: 'type',
        position: context.position,
      }).status !== 'absent')
  )
    return declaration('NonNullable', context);
  const owner = declaration(site.base, context);
  if (!owner || owner.typeParameters?.length) return;
  if (!site.key) return owner.type === 'TypeAlias' ? owner : undefined;
  const members = classScope(context.indexes, owner.nodeId)?.bindings.get(site.key);
  if (members?.length === 1 && members[0].def.ownerId === owner.nodeId) return members[0].def;
}

function bindContextualParameters(
  site: ContextualFunction,
  filePath: string,
  workspace: Workspace,
  indexes: ScopeResolutionIndexes,
) {
  const tree = indexes.scopeTree;
  const fn = tree.getScope(makeScopeId({ filePath, range: site.range, kind: 'Function' }));
  if (!fn) return;
  const parent = tree.getParent(fn.id);
  const scope = parent?.kind === 'Object' ? parent.parent : parent?.id;
  if (!scope) return;
  const member = contextualDeclaration(site, { scope, position: site.range, indexes });
  if (!member) return;
  const signature = at(workspace, member.filePath, member.declarationRange);
  if (signature?.kind !== 'signature') return;
  const source = tree.getScope(
    makeScopeId({ filePath: member.filePath, range: signature.range, kind: 'Function' }),
  );
  if (!source) return;
  const bindings = fn.typeBindings as Map<string, TypeRef>;
  for (const [index, local] of site.parameters.entries()) {
    const formal = signature.parameters[index];
    if (!formal || !local || bindings.has(local.name)) continue;
    const annotation = source.typeBindings.get(formal);
    if (annotation?.source !== 'parameter-annotation') continue;
    if (
      !declaration(annotation.rawName, {
        scope: annotation.declaredAtScope,
        position: annotation.lookupPosition,
        indexes,
      })
    )
      continue;
    // Resolve in the producer's module even when the consumer has a namesake.
    bindings.set(local.name, { ...annotation, bindingRange: local.range });
  }
}

export function indexTypeProjections(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
) {
  const workspace: Workspace = {
    files: new Map(),
    getters: false,
    active: false,
    program: singleRootProgram(files),
  };
  let pending: NonNullable<ReceiverFacts['importedResults']>[] | undefined;
  let callbacks: { filePath: string; site: ContextualFunction }[] | undefined;
  let restricted = false;
  let guarded = false;
  const sites = new Map<string, readonly ReferenceSite[]>();
  function collectProjections(filePath: string, facts: TypeProjections) {
    for (const key in facts) {
      const fact = facts[key];
      if (fact.kind === 'contextual') {
        callbacks ??= [];
        callbacks.push({ filePath, site: fact });
        continue;
      }
      if (fact.kind === 'overloads') {
        workspace.documentedOverloads = true;
        continue;
      }
      if (fact.kind === 'module') workspace.moduleQueries = true;
      if (fact.kind === 'signature') {
        workspace.callbackResults ||= Boolean(fact.result);
        continue;
      }
      if (
        fact.kind === 'constructor-members' ||
        fact.kind === 'object-methods' ||
        (workspace.getters && restricted)
      )
        continue;
      workspace.active ||=
        fact.kind !== 'shape' && fact.kind !== 'optional' && fact.kind !== 'method-access';
      restricted ||= restrictsConstruction(fact);
      workspace.getters ||= fact.kind === 'mapped' && fact.remap?.step === 'call';
    }
  }
  for (const file of files) {
    const channel = declarationScope(file.captureSideChannel);
    if (channel?.importedResults) {
      pending ??= [];
      pending.push(channel.importedResults);
    }
    sites.set(file.filePath, file.referenceSites);
    if (!includeProjection(channel)) continue;
    workspace.files.set(file.filePath, channel);
    guarded ||= !!channel.receiverGuards;
    if (channel.projections) collectProjections(file.filePath, channel.projections);
  }
  // Guarded class intersections need the shape evidence even when the
  // project has no aliases. Keep the projection fast path disabled there.
  registerProjectionWorkspace(indexes, workspace);
  pending?.forEach((results) =>
    results.forEach((result) => bindImportedResult(result, workspace, indexes)),
  );
  callbacks?.forEach(({ filePath, site }) =>
    bindContextualParameters(site, filePath, workspace, indexes),
  );
  if (restricted) restrictedConstructors.set(indexes.scopeTree, workspace);
  if (guarded) indexReceiverGuards(workspace.files, indexes, sites);
}

/** The receiver's original lookup position distinguishes a parameter or
 * copied initializer from a same-name return member. Null means the
 * object was found but this member cannot establish a unique target. */
export function annotatedObjectScope(
  binding: TypeRef,
  indexes: ScopeResolutionIndexes,
  member = '',
  constraint?: string,
) {
  const initialized = binding.source === 'self' && binding.lookupPurpose === 'value';
  if (!initialized && !constraint && !binding.rawName.startsWith('{')) return;
  const scope = indexes.scopeTree.getScope(binding.declaredAtScope);
  if (!scope) return;
  const source =
    binding.source === 'assignment-inferred' || binding.source === 'return-annotation'
      ? scope.range
      : (initialized || instanceAnnotation(binding)) && binding.lookupPosition;
  if (!source) return;
  const file = projectionWorkspace(indexes)?.files.get(scope.filePath);
  const fact =
    file?.projections?.[
      'object:' + source.startLine + ':' + source.startCol + (constraint ? ':' + constraint : '')
    ];
  if (fact?.kind === 'object-methods' && (fact.blocked === true || fact.blocked?.['.' + member]))
    return null;
  const range =
    fact?.kind === 'object-methods'
      ? fact.range
      : instanceAnnotation(binding) && binding.bindingRange;
  if (!range) return;
  const id = makeScopeId({ filePath: scope.filePath, range, kind: 'Object' });
  const literal = indexes.scopeTree.getScope(id);
  if (literal?.parent === scope.id) return literal;
}

export function importedConstructionResults(indexes: ScopeResolutionIndexes) {
  return projectionWorkspace(indexes)?.importedResults;
}

function at(workspace: Pick<Workspace, 'files'> | undefined, file: string, range?: SourcePosition) {
  return range && workspace?.files.get(file)?.projections?.[range.startLine + ':' + range.startCol];
}

/** The construct signature and the implementation must name the same
 * unmodified class in the producer's module. Structural compatibility
 * alone would permit another class with identical methods. */
export function constructedResult(factory: SymbolDefinition, indexes: ScopeResolutionIndexes) {
  const workspace = projectionWorkspace(indexes);
  const shape = at(workspace, factory.filePath, factory.declarationRange);
  if (shape?.kind !== 'shape' || !shape.explicitConstructor || !shape.constructorResult) return;
  const key = exportedClassName(factory, workspace);
  if (!key) return;
  const owner = classScope(indexes, factory.nodeId);
  const scope = owner && indexes.scopeTree.getParent(owner.id);
  const peers = scope?.bindings.get(key);
  if (!scope || peers?.length !== 2 || !peers.some(({ def }) => def.nodeId === factory.nodeId))
    return;
  const signature = peers.find(({ def }) => def.type === 'Interface')?.def;
  if (!signature || signature.filePath !== factory.filePath) return;
  const contract = at(workspace, signature.filePath, signature.declarationRange);
  const result = shape.constructorResult;
  if (contract?.kind !== 'shape' || contract.constructorResult !== result) return;
  const values = scope.bindings.get(result);
  const target = values?.length === 1 ? values[0].def : undefined;
  if (target?.filePath !== factory.filePath || exportedClassName(target, workspace) !== result)
    return;
  const child = constructorDeclaration(target.nodeId, target.nodeId, indexes);
  if (child && !child.shape.explicitConstructor) return target;
}

type InlineConstruction = { file: ParsedFile; inner: ReferenceSite; outer: ReferenceSite };

// Static members and instance fields aren't on the prototype. An accessor
// can supply a callable result, but the accessor itself isn't the callee.
export function prototypeMethod(
  path: readonly string[],
  name: string,
  indexes: ScopeResolutionIndexes,
) {
  for (const id of path) {
    const members = classScope(indexes, id)?.bindings.get(name);
    const member = members?.find(
      ({ def }) => classMemberSide(def, id, indexes) === 'instance',
    )?.def;
    if (!member || isCallableFieldDefinition(member)) continue;
    const owner = indexes.defs.get(id);
    const { declarationRange: range, nameRange: key } = member;
    if (!owner || !range) return;
    if (key?.startLine === range.startLine && key.startCol === range.startCol) return owner;
    const shape = at(projectionWorkspace(indexes), owner.filePath, owner.declarationRange);
    if (
      shape?.kind !== 'shape' ||
      shape.members > INTERSECTION_LIMIT ||
      shape.accessors?.[range.startLine + ':' + range.startCol]
    )
      return;
    return owner;
  }
}

/** Use the receiver written at the call. A protected method inherited from
 * Base is inaccessible through a Base-typed receiver inside a subclass. */
export function directReceiverOwner(call: ReferenceSite, indexes: ScopeResolutionIndexes) {
  const receiver = call.explicitReceiver;
  if (!receiver?.name) return;
  const type = findReceiverTypeBinding(call.inScope, receiver.name, indexes, {
    purpose: 'value',
    position: call.atRange,
  });
  return type && receiverClassForType(type, indexes);
}

export function receiverClassForType(type: TypeRef, indexes: ScopeResolutionIndexes) {
  const qualified = tsQualifiedTypeLookupSpelling(type, indexes);
  if (qualified === null) return;
  const name = type.declaredSpelling ? type.rawName : (tsAppliedName(type.rawName) ?? type.rawName);
  return findClassBindingInScope(
    qualified?.scope ?? type.declaredAtScope,
    qualified?.spelling ?? name,
    indexes,
    undefined,
    {
      purpose: type.lookupPurpose ?? 'type',
      position: sourcePositionInScope(
        type.lookupPosition,
        type.declaredAtScope,
        qualified?.scope,
        indexes,
      ),
      uniqueQualifiedNameFallback: false,
    },
  );
}

/** A documented receiver does not turn a getter's result into the getter method. */
export function documentedMethodRejection(
  def: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  receiver?: string,
) {
  if (!def.ownerId || !def.declarationRange) return 'unknown';
  const workspace = projectionWorkspace(indexes);
  const member = at(workspace, def.filePath, def.declarationRange);
  if (member?.kind === 'method-access') {
    if (member.access === 'protected') receiver ??= directReceiverOwner(site, indexes)?.nodeId;
    if (!accessibleFrom(def.ownerId, member.access, site, indexes, receiver)) return 'inapplicable';
    return member.accessor ? 'unknown' : undefined;
  }
  const owner = indexes.defs.get(def.ownerId);
  const shape = owner && at(workspace, owner.filePath, owner.declarationRange);
  if (shape?.kind !== 'shape' || shape.members > INTERSECTION_LIMIT)
    return /\.[cm]?jsx?$/iu.test(def.filePath) ? undefined : 'unknown';
  const { startLine, startCol } = def.declarationRange;
  const key = startLine + ':' + startCol;
  if (!accessibleFrom(def.ownerId, shape.restrictions?.[key], site, indexes, receiver))
    return 'inapplicable';
  if (shape.accessors?.[key]) return 'unknown';
}

export function methodAccess(def: SymbolDefinition, indexes: ScopeResolutionIndexes) {
  if (!def.ownerId || !def.declarationRange) return;
  const owner = indexes.defs.get(def.ownerId);
  if (!owner) return;
  const shape = at(projectionWorkspace(indexes), owner.filePath, owner.declarationRange);
  if (shape?.kind !== 'shape' || !shape.restrictions) return;
  const { startLine, startCol } = def.declarationRange;
  return shape.restrictions[startLine + ':' + startCol];
}

export function accessibleFrom(
  owner: string,
  access: 'private' | 'protected' | undefined,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  receiver?: string,
) {
  if (!access) return true;
  let scope = indexes.scopeTree.getScope(site.inScope);
  while (scope) {
    const caller =
      scope.kind === 'Class' ? scope.ownedDefs.find((def) => def.type === 'Class') : undefined;
    if (caller?.nodeId === owner) return true;
    if (
      caller &&
      access === 'protected' &&
      indexes.methodDispatch.mroFor(caller.nodeId).includes(owner)
    ) {
      // A subclass may construct its base, but may only use a protected method
      // through its own instance type or one of its descendants.
      if (
        !receiver ||
        receiver === caller.nodeId ||
        indexes.methodDispatch.mroFor(receiver).includes(caller.nodeId)
      )
        return true;
    }
    scope = indexes.scopeTree.getParent(scope.id);
  }
  return false;
}

function constructorDeclaration(
  id: string,
  receiver: string,
  indexes: ScopeResolutionIndexes,
  inline?: InlineConstruction | ParsedFile,
) {
  const file = inline && ('file' in inline ? inline.file : inline);
  const cls = indexes.defs.get(id);
  const pos = cls?.declarationRange;
  if (!pos || (inline && 'inner' in inline && cls.filePath !== file?.filePath)) return;
  const channel =
    file?.filePath === cls.filePath
      ? declarationScope(file.captureSideChannel)
      : projectionWorkspace(indexes)?.files.get(cls.filePath);
  const shape = channel?.projections?.[pos.startLine + ':' + pos.startCol];
  if (shape?.kind !== 'shape' || shape.members > INTERSECTION_LIMIT) return;
  const access = shape.restrictions;
  if (
    inline &&
    'inner' in inline &&
    access &&
    [inline.inner, inline.outer].some(
      (site) => !accessibleFrom(id, access[':' + site.name], site, indexes, receiver),
    )
  )
    return;
  const scope = classScope(indexes, id);
  if (!scope) return;
  const constructors = shape.explicitConstructor ? scope.bindings.get('constructor') : undefined;
  if (shape.explicitConstructor && !constructors) return;
  return { shape, constructors };
}

/** An implicit derived constructor forwards to the first explicit constructor.
 * Only the constructed class itself must be concrete. An inline receiver
 * requires a complete local declaration, even in files without projections. */
export function constructorEvidence(
  owner: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  inline?: InlineConstruction | ParsedFile,
) {
  if (site.callForm !== 'constructor' || owner.type !== 'Class') return;
  if (!inline && !restrictedConstructors.has(indexes.scopeTree)) return;
  let constructors: readonly BindingRef[] | undefined;
  for (const id of [owner.nodeId, ...indexes.methodDispatch.mroFor(owner.nodeId)]) {
    const entry = constructorDeclaration(id, owner.nodeId, indexes, inline);
    if (!entry) return;
    const { shape } = entry;
    if (
      (id === owner.nodeId && shape.abstract) ||
      (!constructors && !accessibleFrom(id, shape.restrictions?.[':constructor'], site, indexes))
    )
      return 'inaccessible';
    constructors ??= entry.constructors;
    if (!shape.bases?.length || (!inline && constructors)) return constructors ?? 'default';
  }
}

type Context = Parameters<typeof uniqueDeclaration>[1];
function declaration(spelling: string, context: Context) {
  if (bindsTypeParameter(context.scope, spelling, context.indexes)) return;
  const def = uniqueDeclaration(spelling, context);
  if (def?.declarationRange && isShapeLike(def.type)) return def;
}

/** A callable alias provides a return contract without identifying a runtime
 * implementation. Look up supplied arguments where the alias was applied. */
export function declaredCallbackResult(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  const workspace = projectionWorkspace(indexes);
  if (!workspace?.callbackResults || site.spreadArguments) return;
  const claim = lookupNameClaim(site.inScope, site.name, indexes, {
    purpose: 'value',
    position: site.atRange,
  });
  // Assignment can change the implementation, while the parameter still
  // supplies the selected signature for a call through its declared type.
  const binding =
    claim.fromTakeover && claim.claims.length === 1 && claim.claims[0].isParameter
      ? claim.scope?.typeBindings.get(site.name)
      : claim.typeBinding;
  if (binding?.source !== 'parameter-annotation') return;
  const spelling = binding.declaredSpelling ?? binding.rawName;
  const context = { scope: binding.declaredAtScope, position: binding.lookupPosition, indexes };
  const alias = contractDeclaration(tsAppliedName(spelling) ?? spelling, context);
  if (alias?.type !== 'TypeAlias' || !alias.declarationRange) return;
  const signature = at(workspace, alias.filePath, alias.declarationRange);
  if (
    signature?.kind !== 'signature' ||
    !signature.result ||
    site.arity !== signature.parameters.length
  )
    return;
  const argument = appliedTypeParameter(alias.typeParameters ?? [], spelling, signature.result);
  if (argument === null) return;
  const name = argument?.text ?? signature.result;
  const from =
    argument && !argument.defaulted
      ? context
      : contextFor(alias.filePath, alias.declarationRange, indexes);
  const owner = contractDeclaration(name, from);
  if (owner?.type !== 'Class' && owner?.type !== 'Interface') return;
  return {
    def: owner,
    declaredSpelling: name,
    source: { declaredAtScope: from.scope, lookupPosition: from.position },
  };
}

/** Keep an opaque declared alias distinct from a spelling without an alias. */
export function projectedParameterAlias(type: string, context: Context) {
  const direct = primitiveResultAlias(type, context, true);
  if (direct) return direct;
  const owner = contractDeclaration(type, context);
  if (!owner?.declarationRange || owner.type !== 'TypeAlias' || owner.typeParameters?.length)
    return;
  const fact = at(projectionWorkspace(context.indexes), owner.filePath, owner.declarationRange);
  return fact?.kind === 'opaque' ? (fact.argumentType ?? null) : null;
}

export function primitiveResultAlias(
  spelling: string | SymbolDefinition,
  context: Context,
  argument = false,
  source?: Pick<Workspace, 'files'>,
) {
  const owner = typeof spelling === 'string' ? declaration(spelling, context) : spelling;
  if (owner?.type !== 'TypeAlias' || owner.typeParameters?.length) return;
  const fact = at(
    source ?? projectionWorkspace(context.indexes),
    owner.filePath,
    owner.declarationRange,
  );
  if (argument && fact?.kind === 'opaque') return fact.argumentType;
  if (fact?.kind === 'alias' && primitives.has(fact.type)) return fact.type;
}

function contextFor(filePath: string, position: Range, indexes: ScopeResolutionIndexes) {
  const scope = makeScopeId({ filePath, range: position, kind: 'Class' });
  return { scope, position, indexes };
}

function closedMembers(
  def: SymbolDefinition,
  ancestors: readonly string[],
  indexes: ScopeResolutionIndexes,
) {
  if (!def.declarationRange || def.typeParameters?.length) return;
  const context = contextFor(def.filePath, def.declarationRange, indexes);
  const evidence = at(projectionWorkspace(indexes), def.filePath, def.declarationRange);
  const members = indexes.scopeTree.getScope(context.scope)?.bindings;
  if (evidence?.kind !== 'shape' || evidence.members !== members?.size) return;
  for (const base of evidence.bases ?? []) {
    const parent = declaration(base, context);
    if (!parent || !ancestors.includes(parent.nodeId)) return;
  }
  return members;
}

/** A missing declaration or an opaque alias cannot establish that the member
 * belongs to a different arm. Return null on incomplete or conflicting evidence. */
function declaringOwner(owner: SymbolDefinition, key: string, indexes: ScopeResolutionIndexes) {
  const ancestors = indexes.methodDispatch.mroFor(owner.nodeId);
  if (ancestors.length > INTERSECTION_LIMIT) return null;
  let selected: SymbolDefinition | undefined;
  for (const id of [owner.nodeId, ...ancestors]) {
    const def = indexes.defs.get(id);
    if (!def) return null;
    const members = closedMembers(def, ancestors, indexes);
    if (!members) return null;
    if (!members.has(key)) continue;
    if (id === owner.nodeId) return owner;
    if (selected && selected.nodeId !== id) return null;
    selected = def;
  }
  return selected;
}

type EmptyRestCheck = (
  method: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
) => boolean | undefined;

type ClassSignatureChecks = {
  empty: EmptyRestCheck;
  constructors: (
    actual: SymbolDefinition,
    required: SymbolDefinition,
    indexes: ScopeResolutionIndexes,
  ) => boolean | undefined;
};

/** Closed class bodies give evidence about required instance methods.
 * Declaration merging, parameter properties and bases need a wider shape. */
function argumentClass(
  def: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
  checkRest?: EmptyRestCheck,
) {
  const facts = projectionWorkspace(indexes);
  const shape = at(facts, def.filePath, def.declarationRange);
  if (shape?.kind !== 'shape' || shape.members > INTERSECTION_LIMIT || shape.parameterProperties)
    return;
  const scope = classScope(indexes, def.nodeId);
  if (!scope || !def.qualifiedName) return;
  const bindings = indexes.scopeTree.getParent(scope.id)?.bindings.get(def.qualifiedName);
  if (bindings?.length !== 1 || bindings[0].def.nodeId !== def.nodeId) return;
  const members = closedMembers(def, [], indexes);
  if (!members) return;
  const constructors = shape.explicitConstructor ? members.get('constructor') : undefined;
  if (shape.explicitConstructor && constructors?.length !== 1) return;
  return {
    members,
    shape,
    ctor: constructors?.[0].def,
    indexes,
    checkRest,
    fields: facts?.files.get(def.filePath)?.indexedInvocations,
  };
}

type ArgumentClass = NonNullable<ReturnType<typeof argumentClass>>;

// A rest tuple can still require arguments after its fixed prefix.
function restAcceptsEmpty(target: SymbolDefinition, right: ArgumentClass) {
  if (target.parameterCount === undefined && target.parameterTypes?.at(-1) === 'params')
    return right.checkRest?.(target, right.indexes);
  return true;
}

function argumentReceiver(method: SymbolDefinition, side: ArgumentClass) {
  const at = method.declarationRange;
  return at && side.fields?.contractReceivers?.[at.startLine + ':' + at.startCol];
}

// A void return discards only the result. An erased receiver can still make
// the implementation incompatible with a zero-argument method.
function compatibleArgumentReceiver(
  left: ArgumentClass,
  right: ArgumentClass,
  method: SymbolDefinition,
  target: SymbolDefinition,
) {
  const wanted = argumentReceiver(method, left);
  if (!wanted) return true;
  const actual = argumentReceiver(target, right);
  if (!actual || actual === 'void') return true;
  if (primitives.has(wanted) && primitives.has(actual)) return wanted === actual;
}

function argumentMethod(
  left: ArgumentClass,
  right: ArgumentClass,
  name: string,
  method: SymbolDefinition,
) {
  if (method.type !== 'Method' || method.parameterCount !== 0) return;
  const peers = right.members.get(name);
  if (!peers || right.shape.nonRequired?.includes(name))
    return Object.hasOwn(Object.prototype, name) ? undefined : false;
  if (peers.length !== 1) return;
  const target = peers[0].def;
  const shape = memberShape(target, right.fields);
  // A getter takes no arguments. Its result can require several.
  const required = typeof shape === 'object' ? shape.min : target.requiredParameterCount;
  if (typeof shape === 'string' || required || right.shape.restrictions?.[':' + name]) return false;
  const empty = restAcceptsEmpty(target, right);
  if (!empty) return empty;
  const receiver = compatibleArgumentReceiver(left, right, method, target);
  if (!receiver) return receiver;
  const want = left.shape.methodResults?.[':' + name];
  // A void method ignores the return value but still requires a callable member.
  if (
    want === 'void' &&
    target.type === 'Method' &&
    shape !== undefined &&
    (required ?? target.parameterCount) === 0
  )
    return true;
  const got = right.shape.methodResults?.[':' + name];
  if (want?.startsWith(':') && got?.startsWith(':')) return want === got;
}

/** Compare closed instance shapes. A typeof parameter also requires a
 * compatible constructor, whereas a constructed value has no such requirement. */
export function classArgumentMatch(
  required: SymbolDefinition,
  actual: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
  side: 'constructor' | 'instance' = 'constructor',
  checks?: ClassSignatureChecks,
) {
  const left = argumentClass(required, indexes);
  const right = argumentClass(actual, indexes, checks?.empty);
  if (!left || !right || left.shape.nonRequired?.length || left.shape.restrictions) return;
  if (side === 'instance') return instanceMethodsMatch(left, right);
  if (left.ctor?.parameterCount) return;
  const compatible = constructorSignatureMatch(left, right, checks);
  if (compatible === false) return false;
  return instanceMethodsMatch(left, right) && compatible;
}

function constructorSignatureMatch(
  left: ArgumentClass,
  right: ArgumentClass,
  checks?: ClassSignatureChecks,
) {
  // The compiler compares constructor visibility only if both signatures
  // have declarations. Implicit constructors have no visibility declaration.
  if (
    (right.shape.abstract && !left.shape.abstract) ||
    (left.ctor && right.shape.restrictions?.[':constructor'])
  )
    return false;
  if (!right.ctor || right.ctor.parameterCount === 0) return true;
  if (left.ctor && left.ctor.parameterCount === undefined)
    return checks?.constructors(right.ctor, left.ctor, right.indexes);
  if (right.ctor.requiredParameterCount) return false;
  if (right.ctor.requiredParameterCount === 0) return restAcceptsEmpty(right.ctor, right);
}

function instanceMethodsMatch(left: ArgumentClass, right: ArgumentClass) {
  let complete = true;
  for (const [name, entries] of left.members) {
    if (name === 'constructor' && left.ctor) continue;
    if (entries.length !== 1) return;
    const match = argumentMethod(left, right, name, entries[0].def);
    if (match === false) return false;
    if (!match) complete = false;
  }
  if (complete) return true;
}

function intersectionMember(
  base: string,
  member: string,
  context: Context,
  pending: { fact: Intersection; context: Context }[],
) {
  const { indexes } = context;
  const owner = declaration(base, context);
  if (!owner?.declarationRange) return null;
  if (owner.type === 'TypeAlias') {
    const nested = at(projectionWorkspace(indexes), owner.filePath, owner.declarationRange);
    if (nested?.kind === 'intersection') {
      pending.push({
        fact: nested,
        context: contextFor(owner.filePath, owner.declarationRange, indexes),
      });
      return;
    }
  }
  return declaringOwner(owner, member, indexes);
}

/** Follow intersections in the alias's declaration scope. The shared budget
 * bounds both recursive aliases and repeated references to the same subgraph. */
function intersectionOwner(root: Intersection, source: Context, member: string) {
  const pending = [{ fact: root, context: source }];
  let selected: SymbolDefinition | undefined;
  let remaining = INTERSECTION_LIMIT;
  for (const { fact, context } of pending) {
    if (fact.otherKeys.includes(member)) return null;
    for (const base of fact.bases) {
      if (--remaining < 0) return null;
      const match = intersectionMember(base, member, context, pending);
      if (match === null || (match && selected && selected.nodeId !== match.nodeId)) return null;
      selected = match ?? selected;
    }
  }
  return selected ?? null;
}

type FieldGuard = ParamAccessGuard | false;

function guardedFieldSpelling(spelling: string | undefined, guard: FieldGuard) {
  if (!spelling?.includes('|')) return spelling;
  if (guard !== true) {
    const arms = splitTopLevelArguments(spelling, '|');
    if (guard !== 'undefined' && arms.includes('undefined')) return;
    if (guard !== 'null' && arms.includes('null')) return;
  }
  return stripNullableUnion(spelling);
}

/** The field belongs to the class, but its type argument belongs to the application. */
function genericFieldType(
  receiver: TypeRef | undefined,
  owner: SymbolDefinition,
  field: SymbolDefinition,
  key: string,
  read: PropertyRead,
  indexes: ScopeResolutionIndexes,
  written: string,
) {
  if (!receiver || owner.typeParameters?.length !== 1 || field.ownerId !== owner.nodeId) return;
  const memberRead = read === 'saved' || read;
  const shape = at(projectionWorkspace(indexes), owner.filePath, owner.declarationRange);
  if (
    shape?.kind !== 'shape' ||
    shape.members > INTERSECTION_LIMIT ||
    (!permitsOptional(memberRead) && shape.nonRequired?.includes(key))
  )
    return;
  // parameterFields describes exact T for assignability. Only a checked
  // read can also select T from a field declared as T | null or T | undefined.
  if (
    !shape.parameterFields?.includes(key) &&
    (!written.includes('|') || (owner.type === 'Class' && !mappedClassField(owner, key, indexes)))
  )
    return;
  const args = typeApplicationArguments(receiver.declaredSpelling ?? receiver.rawName);
  if (args?.length !== 1) return;
  const context = { scope: receiver.declaredAtScope, position: receiver.lookupPosition, indexes };
  const spelling = guardedFieldSpelling(args[0], memberRead);
  if (!spelling) return;
  const type = qualifiedTypeHead(spelling);
  const def = declaration(tsAppliedName(type) ?? type, context);
  if (def?.type !== 'Class' && def?.type !== 'Interface') return;
  const declaredSpelling =
    read === 'saved'
      ? substitutedField(written, canonicalTypeScriptName(owner.typeParameters[0].name), args[0])
      : type;
  return { def, declaredSpelling, scope: context.scope, position: context.position };
}

function classFieldAnnotation(
  binding: TypeRef | undefined,
  field: SymbolDefinition,
  generic: boolean,
) {
  if (binding?.source !== 'annotation' || !binding.bindingRange || !field.declarationRange) return;
  const range = binding.bindingRange;
  const declaration = field.declarationRange;
  if (range.startLine !== declaration.startLine || range.startCol !== declaration.startCol) return;
  if (generic && !rangesEqual(range, declaration)) return;
  return binding.declaredSpelling ?? binding.rawName;
}

/** Resolve the field's annotation where the field was declared. The caller can
 * have a different declaration with the same spelling, even in the same file. */
type PropertyRead = FieldGuard | 'saved';
type PropertyModifier = 'optional' | 'strict' | 'exact';

function optionalSpelling(type: string) {
  if (type.includes('undefined') && splitTopLevelArguments(type, '|').includes('undefined'))
    return type;
  return type + ' | undefined';
}

function projectedPropertySpelling(
  field: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
  read: PropertyRead,
  modifier?: PropertyModifier,
  type?: string,
) {
  if (!modifier && read !== 'saved' && !permitsOptional(read)) return;
  if (!type) {
    const fact = at(projectionWorkspace(indexes), field.filePath, field.declarationRange);
    if (fact?.kind !== 'optional') return;
    type = fact.type;
  }
  // A non-exact -? removes undefined from an optional property, but
  // never null and never an explicit union on a required property.
  if (modifier === 'strict' && type.includes('|'))
    return splitTopLevelArguments(type, '|')
      .filter((arm) => arm !== 'undefined')
      .join(' | ');
  return read === 'saved' && !modifier ? optionalSpelling(type) : type;
}

/** Documented fields can name forwarded aliases in their declaring scope. */
export function fieldDeclaration(
  spelling: string,
  context: Context,
  site?: Pick<ReferenceSite, 'inScope' | 'nameRange'>,
  documented?: TypeRef,
) {
  const name = tsAppliedName(spelling) ?? spelling;
  if (site && name.includes('|')) return guardedInstanceField(name, site, context, documented);
  return documented ? contractDeclaration(name, context) : declaration(name, context);
}

function fieldType(
  owner: SymbolDefinition,
  key: string,
  indexes: ScopeResolutionIndexes,
  read: PropertyRead = false,
  receiver?: TypeRef,
  modifier?: PropertyModifier,
  site?: Pick<ReferenceSite, 'inScope' | 'nameRange'>,
) {
  if (!owner.declarationRange) return;
  const memberRead = read === 'saved' || read;
  const context = contextFor(owner.filePath, owner.declarationRange, indexes);
  const body = indexes.scopeTree.getScope(context.scope);
  const entries = body?.bindings.get(key);
  const field = entries?.[0]?.def;
  if (entries?.length !== 1 || field?.type !== 'Property') return;
  let type = field.declaredType;
  if (owner.type === 'Class') {
    type = classFieldAnnotation(body?.typeBindings.get(key), field, !!owner.typeParameters?.length);
    if (!type) return;
    const fact = at(projectionWorkspace(indexes), owner.filePath, owner.declarationRange);
    if (fact?.kind === 'shape' && fact.nonRequired?.includes(key))
      type = projectedPropertySpelling(field, indexes, read, modifier, type);
  } else type ??= projectedPropertySpelling(field, indexes, read, modifier);
  if (read === 'saved' && type && modifier === 'optional') type = optionalSpelling(type);
  const written = type;
  const saved = read === 'saved' ? written : undefined;
  type = guardedFieldSpelling(written, memberRead);
  if (!written || !type) return;
  if (owner.typeParameters?.some((parameter) => type === canonicalTypeScriptName(parameter.name)))
    return genericFieldType(receiver, owner, field, key, read, indexes, written);
  const def = fieldDeclaration(type, { ...context, position: field.declarationRange }, site);
  if (def)
    return {
      def,
      declaredSpelling: saved ?? type,
      scope: context.scope,
      position: field.declarationRange,
    };
}

/** A capitalization can collapse distinct keys. Check the forward spelling
 * against the complete source shape and require exactly one match. */
function remappedKey(owner: SymbolDefinition, key: MappedKey, member: string, context: Context) {
  const { indexes, scope, position } = context;
  if (!owner.declarationRange || (owner.type === 'Class' && key.step !== 'field')) return;
  if (
    key.capitalize &&
    (bindsTypeParameter(scope, 'Capitalize', indexes) ||
      lookupNameClaim(scope, 'Capitalize', indexes, { purpose: 'type', position }).status !==
        'absent')
  )
    return;
  const evidence = at(projectionWorkspace(indexes), owner.filePath, owner.declarationRange);
  if (evidence?.kind !== 'shape' || evidence.bases?.length || evidence.members > 128) return;
  const source = contextFor(owner.filePath, owner.declarationRange, indexes);
  const members = indexes.scopeTree.getScope(source.scope)?.bindings;
  if (members?.size !== evidence.members) return;
  let match: string | undefined;
  for (const candidate of members.keys()) {
    const mapped = key.capitalize
      ? candidate.charAt(0).toUpperCase() + candidate.slice(1)
      : candidate;
    if (key.prefix + mapped + key.suffix !== member) continue;
    if (match !== undefined) return;
    match = candidate;
  }
  return match;
}

function projectionTarget(
  owner: SymbolDefinition | null | undefined,
  key: string,
  mapped?: MappedProjection,
) {
  if (!owner) return null;
  return mapped ? { owner, key, mapped } : { owner, key };
}

/** Private identifiers resolve lexically, even when a receiver declares a namesake. */
export function privateMemberOwner(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  let scope = indexes.scopeTree.getScope(site.inScope);
  while (scope && (scope.kind !== 'Class' || !scope.bindings.has(site.name))) {
    scope = indexes.scopeTree.getParent(scope.id);
  }
  return scope?.ownedDefs.find((def) => def.type === 'Class');
}

function boundArrayElement(base: string, receiver: TypeRef, context: Context) {
  const { indexes } = context;
  const item = arrayElement(base, receiver, indexes);
  if (item) return declaration(tsAppliedName(item) ?? item, context);
  if (!boundIndexSignature(tsAppliedName(base) ?? base, context)?.array) return;
  const result = projectedSlot(receiver, receiver, base, 0, false, indexes);
  if (!result) return;
  return declaration(tsAppliedName(result.rawName) ?? result.rawName, {
    scope: result.declaredAtScope,
    position: result.lookupPosition,
    indexes,
  });
}

export function inlineFieldBinding(
  receiver: TypeRef,
  key: string,
  indexes: ScopeResolutionIndexes,
  memberRead: FieldGuard,
  constraint?: string,
) {
  const body = annotatedObjectScope(receiver, indexes, key, constraint);
  const field = body?.typeBindings.get(key);
  if (!body || !field || !instanceAnnotation(field)) return;
  if (
    !permitsOptional(memberRead) &&
    at(projectionWorkspace(indexes), body.filePath, field.bindingRange)?.kind === 'optional'
  )
    return;
  return field;
}

function inlineFieldType(
  receiver: TypeRef,
  key: string,
  indexes: ScopeResolutionIndexes,
  constraint?: string,
  memberRead: FieldGuard = true,
) {
  const field = inlineFieldBinding(receiver, key, indexes, memberRead, constraint);
  if (field) return fieldBindingResult(field, indexes);
}

function fieldBindingResult(field: TypeRef, indexes: ScopeResolutionIndexes) {
  const scope = field.declaredAtScope;
  const position = field.lookupPosition;
  const def = declaration(field.rawName, { scope, position, indexes });
  if (def) return { def, declaredSpelling: field.rawName, scope, position };
}

function fieldAlias(owner: SymbolDefinition, indexes: ScopeResolutionIndexes) {
  if (owner.type !== 'TypeAlias') return;
  const fact = at(projectionWorkspace(indexes), owner.filePath, owner.declarationRange);
  if (fact?.kind === 'application' || fact?.kind === 'alias' || fact?.kind === 'import')
    return fact;
}

// Keep the use-site argument when an alias forwards its own parameter.
// A closed application instead resolves its argument in the alias's module.
function indexedFieldOwner(
  receiver: TypeRef,
  key: string,
  indexes: ScopeResolutionIndexes,
  memberRead: FieldGuard,
) {
  const source = { scope: receiver.declaredAtScope, position: receiver.lookupPosition, indexes };
  const head = tsAppliedName(receiver.rawName) ?? receiver.rawName;
  let owner = aliasTypeOwner({ kind: 'alias', type: head }, source);
  for (let depth = 0; owner?.declarationRange && depth < INTERSECTION_LIMIT; depth++) {
    const fact = fieldAlias(owner, indexes);
    if (!fact) return fieldType(owner, key, indexes, memberRead, receiver)?.def;
    const context = contextFor(owner.filePath, owner.declarationRange, indexes);
    const parameters = owner.typeParameters;
    if (parameters?.length) {
      if (
        fact.kind !== 'application' ||
        parameters.length !== 1 ||
        parameters[0].name !== fact.argument
      )
        return;
    } else if (fact.kind === 'application') {
      receiver = {
        source: 'annotation',
        rawName: fact.argument ? fact.type + '<' + fact.argument + '>' : fact.type,
        declaredAtScope: context.scope,
        lookupPosition: context.position,
      };
    }
    owner = aliasTypeOwner(fact, context);
  }
}

function indexedBoundOwner(
  base: string,
  key: string | undefined,
  context: Context,
  memberRead: FieldGuard = false,
) {
  const { indexes, scope, position } = context;
  let receiver: TypeRef = {
    rawName: base,
    source: 'annotation',
    declaredAtScope: scope,
    lookupPosition: position,
  };
  if (key === undefined) return boundArrayElement(base, receiver, context);
  if (!isNamedType(base)) return;
  const parameter = constrainedParameterAt(base, scope, indexes);
  if (parameter?.parameter) {
    const bound = parameter.parameter.bound?.trim();
    if (!bound) return;
    receiver = {
      ...receiver,
      rawName: bound,
      declaredAtScope: parameter.scope.id,
      lookupPosition: parameter.scope.range,
    };
    if (bound.startsWith('{') || bound.startsWith('('))
      return inlineFieldType(receiver, key, indexes, parameter.parameter.name, memberRead)?.def;
    if (!isNamedType(bound)) return;
  }
  return indexedFieldOwner(receiver, key, indexes, memberRead);
}

function indexedTypeBound(bound: string, context: Context) {
  const open = bound.lastIndexOf('[');
  if (open <= 0) return null;
  const raw = bound.slice(open + 1, -1).trim();
  const key = raw === 'number' ? undefined : decodeStringLiteral(raw);
  if (key === null || (key !== undefined && !isNamedType(key))) return null;
  return indexedBoundOwner(bound.slice(0, open).trimEnd(), key, context) ?? null;
}

// A type parameter owns its spelling even when its bound is opaque. Only
// an exact declaration can supply a member, never a class named like T.
export function constrainedReceiverOwner(
  name: string,
  scope: ScopeId,
  indexes: ScopeResolutionIndexes,
  member: string,
): SymbolDefinition | null | undefined {
  // Bare type keywords cannot name an imported class, even when a
  // saved result has the placeholder type unknown.
  if (isTypeKeyword(name)) return null;
  const owner = constrainedParameterAt(name, scope, indexes);
  if (!owner) return;
  const spelling = 'local' in owner ? name : owner.parameter.bound?.trim();
  if (!spelling || isTypeKeyword(spelling)) return null;
  const bound = canonicalTypeSpelling(spelling);
  const context = { scope: owner.scope.id, position: owner.scope.range, indexes };
  if (bound.endsWith(']')) return indexedTypeBound(bound, context);
  const head = tsAppliedName(bound) ?? qualifiedTypeHead(bound);
  if (!isNamedType(head)) return null;
  const def = 'local' in owner ? owner.local : declaration(head, context);
  if (!def || !isShapeLike(def.type) || declaringOwner(def, member, indexes) === undefined)
    return null;
  if (def.type !== 'TypeAlias') return def;
  const binding: TypeRef = {
    rawName: bound,
    source: 'annotation',
    declaredAtScope: context.scope,
    lookupPosition: context.position,
  };
  const projected = projectedMember(binding, member, indexes, undefined, def);
  return projected?.key === member ? projected.owner : null;
}

function constrainedArray(
  owner: ReturnType<typeof constrainedParameterAt>,
  indexes: ScopeResolutionIndexes,
) {
  const raw = owner?.parameter?.bound;
  if (!owner || !raw) return;
  const bound = raw.includes('.') && !/['"`]/u.test(raw) ? qualifiedTypeHead(raw) : raw;
  return arrayElement(
    bound,
    {
      rawName: bound,
      source: 'annotation',
      declaredAtScope: owner.scope.id,
      lookupPosition: owner.scope.range,
    },
    indexes,
  );
}

function projectedIndexKey(via: Extract<ElementAccessRoute, { kind: 'index' }>) {
  const context = via.declarationContext;
  const binding = context?.operandBinding;
  if (!context || !binding || via.operand?.kind !== 'type') return;
  const type = via.operand.value;
  if (primitives.has(type) || !isNamedType(type)) return;
  return projectedParameterAlias(type, {
    scope: binding.declaredAtScope,
    position: binding.lookupPosition,
    indexes: context.indexes,
  });
}

// A nearer alias may shadow a type parameter, or be imported from a
// module whose underlying class is private. Resolve it where it is declared.
function indexedReceiverOwner(
  slot: string,
  scope: ScopeId,
  indexes: ScopeResolutionIndexes,
  member: string,
) {
  const constrained = constrainedReceiverOwner(slot, scope, indexes, member);
  if (constrained !== undefined || !isNamedType(slot)) return constrained;
  const projected = projectedMember(
    { rawName: slot, source: 'annotation', declaredAtScope: scope },
    member,
    indexes,
  );
  if (projected?.key === member) return projected.owner;
}

export function validateProjectedElement(container: string, via: ElementAccessRoute) {
  if (via.kind !== 'index' || !via.selectedMember || !via.declarationContext)
    return validateTsIndexElement(container, via);
  const { scope, indexes, useSite } = via.declarationContext;
  const owner = constrainedParameterAt(container, scope, indexes);
  const item = constrainedArray(owner, indexes);
  const key = projectedIndexKey(via);
  const route =
    key && typeof literalValue(key) === 'string'
      ? { ...via, operand: { kind: 'type' as const, value: key } }
      : via;
  const slot = validateTsIndexElement(item ? item + '[]' : container, route, 'type', true);
  // A private slot has no local spelling. Let the chain select its exact
  // declaration before the ordinary element lookup discards the placeholder.
  if (!slot || (slot === 'unknown' && key !== null)) return slot;
  const at = item && owner ? owner.scope.id : scope;
  let def = indexedReceiverOwner(slot, at, indexes, via.selectedMember);
  if (item && owner && def === undefined) {
    def =
      declaration(tsAppliedName(slot) ?? qualifiedTypeHead(slot), {
        scope: at,
        position: owner.scope.range,
        indexes,
      }) ?? null;
  }
  if (def === null || (def && key === null)) return via.rejectOperand?.();
  if (def && useSite.atRange) indexedOwners.set(useSite.atRange, { def, declaredSpelling: slot });
  return slot;
}

/** Only a declared property can make a type alias a value's member owner. */
export function aliasPropertyOwner(
  receiver: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  if (site.kind !== 'read' && site.kind !== 'write') return;
  if (!instanceAnnotation(receiver)) return;
  return propertyAlias(receiver, receiver.declaredSpelling ?? receiver.rawName, site.name, indexes);
}

function propertyAlias(
  receiver: TypeRef,
  spelling: string,
  key: string,
  indexes: ScopeResolutionIndexes,
) {
  if (!isNamedType(spelling)) return;
  const owner = contractDeclaration(spelling, {
    scope: receiver.declaredAtScope,
    position: receiver.lookupPosition,
    indexes,
  });
  if (owner?.type !== 'TypeAlias') return;
  const fields = classScope(indexes, owner.nodeId)?.bindings.get(key);
  if (fields?.length === 1 && fields[0].def.type === 'Property') return owner;
}

export function projectedOwner(
  receiver: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  early?: Workspace['files'],
): SymbolDefinition | null | undefined {
  // Generic results are bound before the workspace projection index exists.
  // An inline Pick only needs its annotation and lexical declaration scope.
  if (early) {
    const { declaredAtScope: scope, lookupPosition: position } = receiver;
    if (!instanceAnnotation(receiver) || !position) return;
    const file = indexes.scopeTree.getScope(scope)?.filePath;
    if (!file) return;
    const fact = early.get(file)?.projections?.[position.startLine + ':' + position.startCol];
    if (fact?.kind !== 'pick') return;
    const context = { scope, position, indexes };
    const picked = resolveProjectedMember(fact, site.name, context, context);
    return picked === null ? null : picked?.owner;
  }
  const target = projectedMember(receiver, site.name, indexes, undefined, undefined, site);
  if (target === undefined) return aliasPropertyOwner(receiver, site, indexes);
  return target && guardedAliasOwner(target.owner, receiver, site, indexes);
}

export function importedMember(
  fact: Extract<TypeAliasProjection, { kind: 'import' }>,
  scope: ScopeId,
  indexes: ScopeResolutionIndexes,
  moduleField = false,
) {
  const edge = indexes.imports
    .edgesAt(scope)
    ?.find((item) => item.typeOnly && item.atRange && rangesEqual(item.atRange, fact.at));
  if (!edge?.targetFile) return;
  if (moduleField) {
    // A module field is a single value export, even for x['a.b'].
    const field = indexes.moduleExports?.get(edge.targetFile, fact.type);
    return field?.typeOnly ? undefined : field?.def;
  }
  if (!fact.type) {
    const name = projectionWorkspace(indexes)?.files.get(edge.targetFile)?.assignedExport;
    const moduleScope = indexes.moduleScopes.get(edge.targetFile);
    if (name && moduleScope) return assignedClass(edge.targetFile, moduleScope, name, indexes);
    return;
  }
  // The same published name can carry a type and a distinct runtime value.
  const def = fact.type.includes('.')
    ? publishedNamespaceMember([], fact.type.split('.'), indexes, 'type', [
        { ...edge, kind: 'namespace' },
      ])?.def
    : indexes.moduleExports?.get(edge.targetFile, fact.type)?.def;
  return fact.value ? def : (exportedTypeCompanion(def) ?? def);
}

/** Query the exported binding in its own module, including through renamed exports. */
function importedVariableType(def: SymbolDefinition | undefined, indexes: ScopeResolutionIndexes) {
  if (def?.type !== 'Variable' && def?.type !== 'Const') return;
  const module = indexes.moduleScopes.get(def.filePath);
  if (!module) return;
  const type = namespaceMemberBinding({ scope: module, local: def.qualifiedName, def }, indexes);
  if (!type) return;
  const { declaredAtScope: scope, lookupPosition: position } = type;
  const declaredSpelling = type.declaredSpelling ?? type.rawName;
  let owner;
  if (type.source === 'constructor-inferred' && type.lookupPurpose === 'value')
    owner = classValue(scope, type.rawName, indexes, position);
  else if (instanceAnnotation(type))
    owner = declaration(declaredSpelling, { scope, position, indexes });
  if (owner) return { def: owner, declaredSpelling, scope, position };
}

function aliasTypeOwner(fact: TypeAliasProjection, context: Context) {
  const { scope, indexes, position } = context;
  if (fact.kind === 'import') {
    const def = importedMember(fact, scope, indexes);
    if (fact.value) return importedVariableType(def, indexes)?.def;
    // TS2694: module.exports = { Item } publishes a constructor value, but no
    // named instance type. Inspect the declaring file even through a barrel.
    if (
      def?.type === 'Class' &&
      projectionWorkspace(indexes)?.files.get(def.filePath)?.commonJsObjectExport
    )
      return;
    return def && isShapeLike(def.type) ? def : undefined;
  }
  if (!fact.type.includes('.')) return declaration(fact.type, context);
  const owner = findClassBindingInScope(scope, fact.type, indexes, undefined, {
    purpose: 'type',
    position,
    uniqueQualifiedNameFallback: false,
  });
  if (owner || (fact.kind === 'application' && fact.argument)) return owner;
  const companion = exportedTypeCompanion(uniqueDeclaration(fact.type, context));
  if (!companion?.typeParameters?.length) return companion;
}

/** A type-only import resolves in the declaration's module. Its written
 * type arguments still refer to names in the consumer. */
export function appliedImportReceiver(
  receiver: TypeRef,
  indexes: ScopeResolutionIndexes,
  declared?: SymbolDefinition,
) {
  const source = projectionSource(receiver, indexes);
  if (!source) return;
  if (source.inline?.kind === 'import') return importedApplication(source.inline, source, receiver);
  if (
    source.inline ||
    declared?.type !== 'TypeAlias' ||
    declared.typeParameters?.length ||
    !declared.declarationRange
  )
    return;
  const fact = fieldAlias(declared, indexes);
  if (fact?.kind !== 'import') return;
  const alias = contextFor(declared.filePath, declared.declarationRange, indexes);
  return importedApplication(fact, alias, {
    ...receiver,
    source: 'annotation',
    declaredAtScope: alias.scope,
    lookupPosition: alias.position,
  });
}

function importedApplication(
  fact: Extract<TypeAliasProjection, { kind: 'import' }>,
  context: Context,
  origin: TypeRef,
) {
  if (fact.value) return;
  const owner = aliasTypeOwner(fact, context);
  return owner ? { owner, args: fact.args, origin } : null;
}

function importTypeRanges(file: ParsedFile) {
  let inline: Map<string, Range> | undefined;
  let namespaces: Set<string> | undefined;
  for (const entry of file.parsedImports) {
    if (entry.kind === 'namespace') {
      namespaces ??= new Set();
      namespaces.add(entry.localName);
      continue;
    }
    if (entry.kind !== 'side-effect' || !('typeOnly' in entry && entry.typeOnly) || !entry.atRange)
      continue;
    inline ??= new Map();
    inline.set(entry.atRange.startLine + ':' + entry.atRange.startCol, entry.atRange);
  }
  if (inline || namespaces) return { inline, namespaces };
}

function importedTypeBinding(
  site: ReferenceSite,
  imports: NonNullable<ReturnType<typeof importTypeRanges>>,
  indexes: ScopeResolutionIndexes,
): TypeReferenceBinding | undefined {
  const name = site.rawQualifiedName;
  if (!name || site.lookupPurpose === 'value') return;
  if (site.lookupPurpose !== 'type') {
    const dot = name.indexOf('.');
    if (dot < 1 || !imports.namespaces?.has(name.slice(0, dot))) return;
    const scope = site.lookupScope ?? site.inScope;
    const definition = exportedTypeCompanion(
      uniqueDeclaration(name, { scope, position: site.atRange, indexes }),
    );
    return definition && { definition };
  }
  // Inline imports have no lexical binding. Only the import at the
  // reference's own start can select a target, including on cache replay.
  const at = imports.inline?.get(site.atRange.startLine + ':' + site.atRange.startCol);
  if (!at) return;
  const definition = aliasTypeOwner(
    { kind: 'import', type: name, at },
    { scope: site.inScope, position: at, indexes },
  );
  return definition
    ? { definition }
    : {
        reason: 'type-reference-unresolved',
        detail: 'No unique published type at this inline import',
      };
}

export function bindImportTypeReferences(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
) {
  const bindings = new Map<ReferenceSite, TypeReferenceBinding>();
  for (const file of files) {
    const imports = importTypeRanges(file);
    if (!imports) continue;
    for (const site of file.referenceSites) {
      if (site.kind !== 'type-reference') continue;
      const binding = importedTypeBinding(site, imports, indexes);
      if (binding) bindings.set(site, binding);
    }
  }
  return bindings;
}

/** Follow plain type aliases in their own modules, preserving nominal identity. */
export function contractDeclaration(name: string, context: Context, keepPrimitive = false) {
  const workspace = projectionWorkspace(context.indexes);
  let def = keepPrimitive
    ? declaration(name, context)
    : aliasTypeOwner({ kind: 'alias', type: name }, context);
  for (let i = 0; i < INTERSECTION_LIMIT; i++) {
    if (def?.type !== 'TypeAlias' || def.typeParameters?.length || !def.declarationRange)
      return def;
    const next = at(workspace, def.filePath, def.declarationRange);
    if (next?.kind !== 'alias' && next?.kind !== 'import') return def;
    // Primitive keywords have no declaration. Keep the alias carrying its scalar evidence.
    if (keepPrimitive && next.kind === 'alias' && primitives.has(next.type)) return def;
    def = aliasTypeOwner(next, contextFor(def.filePath, def.declarationRange, context.indexes));
  }
}

function aliasProjectionTarget(
  fact: TypeAliasProjection,
  context: Context,
  member: string,
  direct: boolean,
) {
  const { indexes } = context;
  const workspace = projectionWorkspace(indexes);
  // Each alias supplies its own lexical scope, even across imported and
  // re-exported types. A cycle or an unknown target gives no owner.
  for (let depth = 0; depth < INTERSECTION_LIMIT; depth++) {
    const owner = aliasTypeOwner(fact, context);
    if (!owner?.declarationRange) return null;
    if (owner.type !== 'TypeAlias') return projectionTarget(owner, member);
    const next = at(workspace, owner.filePath, owner.declarationRange);
    if (
      next?.kind !== 'alias' &&
      next?.kind !== 'import' &&
      (!direct || next?.kind !== 'application')
    )
      return projectionTarget(owner, member);
    fact = next;
    context = contextFor(owner.filePath, owner.declarationRange, indexes);
  }
  return null;
}

function completeMappedClass(owner: SymbolDefinition, indexes: ScopeResolutionIndexes) {
  const body = classMemberBindings(owner.nodeId, indexes, 0);
  return body && !body.namespace;
}

/** Ordinary identity mappings can retain an explicitly declared property.
 * A remap must also account for constructor parameters outside the class scope. */
function mappedClassField(
  owner: SymbolDefinition,
  key: string,
  indexes: ScopeResolutionIndexes,
  remap?: MappedKey,
) {
  if (!owner.declarationRange || !SIMPLE_IDENT_RE.test(key)) return false;
  const shape = at(projectionWorkspace(indexes), owner.filePath, owner.declarationRange);
  if (shape?.kind !== 'shape') return false;
  if (
    remap &&
    (shape.parameterProperties ||
      shape.optionalParameterProperties ||
      !completeMappedClass(owner, indexes))
  )
    return false;
  const field = classScope(indexes, owner.nodeId)?.bindings.get(key)?.[0]?.def;
  if (field?.type !== 'Property' || field.ownerId !== owner.nodeId || !field.declarationRange)
    return false;
  const { startLine, startCol } = field.declarationRange;
  // Modifier evidence is bounded. A name at the very start cannot be private or static.
  if (shape.members > INTERSECTION_LIMIT)
    return field.nameRange?.startLine === startLine && field.nameRange.startCol === startCol;
  const pos = startLine + ':' + startCol;
  return (
    !shape.restrictions?.[pos] &&
    !shape.accessors?.[pos] &&
    (!shape.nonRequired?.includes(key) || !!shape.optionalFields?.[pos])
  );
}

function mappedOwner(
  mapped: MappedProjection,
  member: string,
  source: Context,
  context: Context,
  step?: MappedKey['step'],
  argument?: string,
) {
  const owner = argument && declaration(argument, source);
  if (!owner) return null;
  const { remap } = mapped;
  if (remap && step !== remap.step) return null;
  const key = remap ? remappedKey(owner, remap, member, context) : member;
  if (key === undefined) return null;
  if (
    owner.type === 'Class' &&
    step === 'field' &&
    !mappedClassField(owner, key, source.indexes, remap)
  )
    return null;
  return projectionTarget(owner, key, mapped);
}

// typeof selects a class value through bindConstructorAliases. Its
// annotation cannot supply instance members, including through a chain.
function instanceAnnotation(receiver: TypeRef) {
  return (
    receiver.lookupPurpose !== 'value' &&
    (receiver.source === 'parameter-annotation' || receiver.source === 'annotation')
  );
}

/** Type queries normally name constructors. A query of a published variable
 * uses that variable's type without creating a local value binding. */
function projectionSource(
  receiver: TypeRef,
  indexes: ScopeResolutionIndexes,
  step?: MappedKey['step'],
  site?: ReferenceSite,
) {
  if (receiver.source !== 'parameter-annotation' && receiver.source !== 'annotation') return;
  const workspace = projectionWorkspace(indexes);
  const parameterCall = site?.kind === 'call' && receiver.source === 'parameter-annotation';
  if (!(workspace?.active || step || parameterCall)) return;
  const { declaredAtScope: scope, lookupPosition: position } = receiver;
  const file = indexes.scopeTree.getScope(scope)?.filePath;
  if (!file) return;
  const inline = at(workspace, file, position);
  if (receiver.lookupPurpose === 'value' && !(inline?.kind === 'import' && inline.value)) return;
  return { scope, position, indexes, site, inline, workspace, parameterCall };
}

/** A local initializer can provide a concrete implementation. On a parameter
 * a type literal's own method signatures identify the declared contract. */
function plainAliasMember(
  owner: SymbolDefinition,
  member: string,
  indexes: ScopeResolutionIndexes,
  step: MappedKey['step'] | undefined,
  parameterCall: boolean,
) {
  if (step === 'field') return projectionTarget(owner, member);
  if (!parameterCall || owner.typeParameters?.length) return;
  const methods = classScope(indexes, owner.nodeId)?.bindings.get(member);
  if (
    methods?.length &&
    methods.every(
      ({ def }) =>
        def.type === 'Method' && def.ownerId === owner.nodeId && !def.typeParameters?.length,
    )
  )
    return projectionTarget(owner, member);
}

/** The type argument belongs to the use scope, while names in the alias
 * body belong to its own scope. A remapped key can change the field name. */
function projectedMember(
  receiver: TypeRef,
  member: string,
  indexes: ScopeResolutionIndexes,
  step?: MappedKey['step'],
  selected?: SymbolDefinition,
  site?: ReferenceSite,
) {
  const source = projectionSource(receiver, indexes, step, site);
  if (!source) return;
  const { inline, workspace } = source;
  if (inline) return resolveProjectedMember(inline, member, source, source, step);
  const spelling = receiver.declaredSpelling ?? receiver.rawName;
  const open = spelling.indexOf('<');
  const base = open < 0 ? spelling : spelling.slice(0, open).trim();
  const named =
    selected ?? (base.includes('.') ? uniqueDeclaration(base, source) : declaration(base, source));
  const companion = exportedTypeCompanion(named);
  const alias = companion ?? named;
  if (
    (step === 'field' || (companion && source.parameterCall)) &&
    (alias?.type === 'Class' || alias?.type === 'Interface')
  )
    return projectionTarget(alias, member);
  if (alias?.type !== 'TypeAlias' || !alias.declarationRange) return;
  const fact = at(workspace, alias.filePath, alias.declarationRange);
  if (!fact || fact.kind === 'shape' || (step && fact.kind === 'application'))
    return open < 0
      ? plainAliasMember(
          alias,
          member,
          indexes,
          step,
          source.parameterCall && fact?.kind === 'shape',
        )
      : undefined;
  const context = contextFor(alias.filePath, alias.declarationRange, indexes);
  if (open < 0) return resolveProjectedMember(fact, member, context, source, step);
  const args = typeApplicationArguments(spelling);
  if (args?.length !== 1 || alias.typeParameters?.length !== 1) return null;
  return resolveProjectedMember(
    fact,
    member,
    context,
    source,
    step,
    canonicalTypeScriptName(args[0]),
  );
}

/** A partial guard cannot reintroduce nullability in a loose project. */
function fieldReadGuard(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  guard: FieldGuard = false,
): FieldGuard {
  return guard === true || callStrictNullChecks(site, indexes) === false ? true : guard;
}

function optionalMemberRead(
  site: ReferenceSite | undefined,
  indexes: ScopeResolutionIndexes,
): FieldGuard {
  if (!site?.nameRange) return false;
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  const uses =
    file && projectionWorkspace(indexes)?.files.get(file)?.receiverGuards?.optionalAccess;
  return fieldReadGuard(
    site,
    indexes,
    uses?.[site.nameRange.startLine + ':' + site.nameRange.startCol],
  );
}

export function checkedMethodReceiver(
  receiver: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const written = receiver.declaredSpelling;
  if (!written?.includes('|')) return receiver;
  const selected = guardedFieldSpelling(written, optionalMemberRead(site, indexes));
  return selected && selected !== written ? { ...receiver, declaredSpelling: selected } : receiver;
}

function moduleProjectionTarget(
  at: Range,
  member: string,
  context: Context,
  step?: MappedKey['step'],
) {
  if (step !== 'field') return null;
  const def = importedMember(
    { kind: 'import', type: member, at },
    context.scope,
    context.indexes,
    true,
  );
  return def?.type === 'Variable' || def?.type === 'Const' ? projectionTarget(def, member) : null;
}

function resolveProjectedMember(
  fact: Projection,
  member: string,
  context: Context,
  source: Context & { site?: ReferenceSite },
  step?: MappedKey['step'],
  argument?: string,
) {
  const { indexes } = context;
  if (step === 'call' && (fact.kind !== 'mapped' || !fact.remap)) return null;
  switch (fact.kind) {
    case 'opaque':
      return null;
    case 'module':
      return moduleProjectionTarget(fact.at, member, context, step);
    case 'application':
    case 'import':
    case 'alias':
      return aliasProjectionTarget(fact, context, member, !step);
    case 'conditional':
      if (!argument || !primitives.has(argument)) return null;
      return projectionTarget(
        declaration(argument === fact.test ? fact.yes : fact.no, context),
        member,
      );
    case 'mapped':
      return mappedOwner(fact, member, source, context, step, argument);
    case 'intersection':
      return projectionTarget(intersectionOwner(fact, context, member), member);
    case 'pick':
      if (bindsTypeParameter(context.scope, 'Pick', indexes)) return null;
      // A user-defined Pick has its own members. Retain ordinary declaration lookup.
      if (
        lookupNameClaim(context.scope, 'Pick', indexes, {
          purpose: 'type',
          position: context.position,
        }).status !== 'absent'
      )
        return;
      if (member !== fact.key) return null;
      return projectionTarget(declaration(fact.base, context), member);
    case 'index':
      return projectionTarget(
        indexedBoundOwner(fact.base, fact.key, context, optionalMemberRead(source.site, indexes)),
        member,
      );
  }
}

/** A site-local instanceof binding names the tested constructor. An earlier
 * guard or a more specific annotation can still determine the method. */
export function guardedReceiverBinding(
  receiver: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  if (site.kind !== 'call') return;
  const at = receiver.bindingRange;
  if (
    at &&
    receiver.lookupPurpose === 'value' &&
    receiver.declaredAtScope !== site.inScope &&
    rangesOverlap(at, site.atRange)
  )
    return receiver;
  return snapshotGuard(receiver, site, indexes);
}

/** A closure can use a copy initialized under an outer guard or an
 * enclosing parameter with an inline signature. */
export function guardedCallBinding(
  site: ReferenceSite,
  name: string,
  indexes: ScopeResolutionIndexes,
  active = false,
) {
  if (!active) {
    const scope = indexes.scopeTree.getScope(site.inScope);
    const direct = scope?.typeBindings.get(name);
    if (!scope || direct) return direct;
    const file = projectionWorkspace(indexes)?.files.get(scope.filePath);
    if (!file?.receiverGuards?.uses && !file?.projections) return;
  }
  return findReceiverTypeBinding(site.inScope, name, indexes, {
    purpose: 'value',
    position: site.atRange,
  });
}

export function isProjectedCall(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  if (!site.explicitReceiver) return false;
  const active = !!projectionWorkspace(indexes)?.active;
  if (site.receiverChain) return active && !!projectedChainOwner(site, indexes);
  const type = guardedCallBinding(site, site.explicitReceiver.name, indexes, active);
  const written = type?.declaredSpelling ?? type?.rawName;
  // Preserve the selected method's return type for direct and saved chains.
  return (
    !!type &&
    ((written?.includes('|') && written.includes('.')) ||
      !!guardedReceiverBinding(type, site, indexes) ||
      !!annotatedObjectScope(type, indexes, site.name)?.bindings.has(site.name) ||
      ((active || type.source === 'parameter-annotation') && !!projectedOwner(type, site, indexes)))
  );
}

/** The slot was bound in the consuming file even if the applied type is private to its producer. */
function immutableTupleBinding(
  receiver: TypeRef,
  indexes: ScopeResolutionIndexes,
  bindingScope: Context['scope'],
) {
  if (
    receiver.source !== 'assignment-inferred' ||
    receiver.lookupPurpose !== 'type' ||
    !receiver.bindingRange
  )
    return false;
  const file = indexes.scopeTree.getScope(bindingScope)?.filePath;
  if (!file) return false;
  const aliases = projectionWorkspace(indexes)?.files.get(file)?.valueAliases;
  return !!aliases?.[sourceRangeKey(receiver.bindingRange)]?.startsWith(TUPLE_BINDING_PREFIX);
}

function substitutedField(spelling: string, parameter: string, argument: string) {
  return spelling === parameter
    ? argument
    : splitTopLevelArguments(spelling, '|')
        .map((arm) => (arm === parameter ? argument : arm))
        .join(' | ');
}

function genericMemberSpelling(
  owner: SymbolDefinition,
  receiver: TypeRef,
  spelling: string,
  indexes: ScopeResolutionIndexes,
) {
  const type = receiver.declaredSpelling ?? receiver.rawName;
  if (!type.includes('|') || owner.typeParameters?.length !== 1) return spelling;
  const parameter = canonicalTypeScriptName(owner.typeParameters[0].name);
  if (
    stripNullableUnion(spelling) !== parameter ||
    declaredFieldOwner(receiver, indexes)?.nodeId !== owner.nodeId
  )
    return spelling;
  const args = typeApplicationArguments(type);
  if (args?.length !== 1 || stripNullableUnion(args[0]) === args[0]) return spelling;
  return substitutedField(spelling, parameter, args[0]);
}

function clearedField(
  owner: SymbolDefinition,
  key: string,
  written: 'null' | 'undefined' | 'nullish',
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  receiver: TypeRef,
) {
  if (!owner.declarationRange || callStrictNullChecks(site, indexes) === false) return false;
  const shape = at(projectionWorkspace(indexes), owner.filePath, owner.declarationRange);
  if (shape?.kind !== 'shape') return false;
  const optional = shape.nonRequired?.includes(key);
  if (written === 'undefined' && optional) return true;
  // A setter may accept null or undefined independently of its getter.
  const body = classScope(indexes, owner.nodeId);
  const field = instanceProperty(body, key);
  const spelling =
    body?.typeBindings.get(key)?.declaredSpelling ??
    field?.declaredType ??
    (field && projectedPropertySpelling(field, indexes, true)) ??
    (shape.parameterFields?.includes(key) ? owner.typeParameters?.[0]?.name : undefined);
  const read = spelling && genericMemberSpelling(owner, receiver, spelling, indexes);
  return !!read?.includes('|') && clearedMemberSpelling(read, written, optional);
}

// A documented inline record already supplies the selected binding. A
// lookup on the root alone would lose the final field of a nested path.
export function clearedRecordField(
  spelling: string,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const written = instanceGuard(site, indexes);
  return (
    typeof written === 'string' &&
    callStrictNullChecks(site, indexes) !== false &&
    clearedMemberSpelling(spelling, written)
  );
}

function clearedMemberSpelling(
  spelling: string,
  written: 'null' | 'undefined' | 'nullish',
  optional = false,
) {
  const arms = splitTopLevelArguments(spelling, '|');
  if (written === 'nullish')
    return arms.includes('null') && (optional || arms.includes('undefined'));
  return arms.includes(written);
}

/** A tested accessor supplies its read type, independently of the setter. */
function testedFieldType(
  receiver: TypeRef,
  key: string,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const value = projectedFieldType(receiver, key, indexes, site.inScope, site);
  if (value || !testedProperty(site, indexes)) return value;
  const target = projectedFieldTarget(receiver, key, indexes, site);
  if (target?.owner.type !== 'Class' || target.mapped) return;
  const { owner } = target;
  const body = classScope(indexes, owner.nodeId);
  const field = body?.typeBindings.get(target.key);
  const range = field?.bindingRange;
  if (field?.source !== 'return-annotation' || !range) return;
  const shape = at(projectionWorkspace(indexes), owner.filePath, owner.declarationRange);
  const position = range.startLine + ':' + range.startCol;
  if (shape?.kind !== 'shape' || !shape.accessors?.[position]) return;
  if (!accessibleFrom(owner.nodeId, shape.restrictions?.[position], site, indexes, owner.nodeId))
    return;
  const getter = body?.bindings
    .get(target.key)
    ?.find(({ def }) => def.declarationRange && rangesEqual(def.declarationRange, range))?.def;
  if (getter?.parameterCount !== 0 || classMemberSide(getter, owner.nodeId, indexes) !== 'instance')
    return;
  if (
    field.declaredSpelling &&
    guardedFieldSpelling(field.declaredSpelling, true) !== field.rawName
  )
    return;
  return fieldBindingResult(field, indexes);
}

function declaredFieldOwner(binding: TypeRef, indexes: ScopeResolutionIndexes) {
  const head = tsAppliedName(binding.declaredSpelling ?? binding.rawName) ?? binding.rawName;
  return declaration(head, {
    scope: binding.declaredAtScope,
    position: binding.lookupPosition,
    indexes,
  });
}

/** A chain must not fall back to a field it cannot legally read. */
export function inaccessibleField(
  binding: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  if (!site.receiverChain || !instanceAnnotation(binding) || site.kind !== 'call') return false;
  const chain = decodeReceiverChain(site.receiverChain);
  const step = chain?.steps[0];
  if (step?.kind !== 'field' || chain?.truncated || chain?.steps.length !== 1) return false;
  const tested = instanceGuard(site, indexes);
  if (tested === null) return true;
  if (Array.isArray(tested)) {
    const original = testedFieldType(binding, step.name, site, indexes);
    if (!original || !guardedAliasOwner(original.def, undefined, site, indexes, undefined, tested))
      return true;
  }
  const owner = declaredFieldOwner(binding, indexes);
  if (
    typeof tested === 'string' &&
    owner &&
    clearedField(owner, step.name, tested, site, indexes, binding)
  )
    return true;
  if (owner?.type !== 'Class' || !owner.declarationRange) return false;
  const shape = at(projectionWorkspace(indexes), owner.filePath, owner.declarationRange);
  if (shape?.kind !== 'shape') return false;
  return deniedField(owner, shape, step.name, site, indexes);
}

/** Only the instance declaration supplies a field, even when the same
 * class declares a static member with the same name. */
function instanceProperty(body: ReturnType<typeof classScope>, key: string) {
  const entries = body?.bindings.get(key);
  if (!entries?.length) return;
  if (entries.length === 1) return entries[0].def;
  const binding = body?.typeBindings.get(key);
  return entries.find(({ def }) => classFieldAnnotation(binding, def, false))?.def;
}

function deniedField(
  owner: SymbolDefinition,
  shape: ProjectionShape,
  key: string,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const body = classScope(indexes, owner.nodeId);
  const field = instanceProperty(body, key);
  if (field?.type !== 'Property' || !field.declarationRange) return false;
  const { startLine, startCol } = field.declarationRange;
  const atField = startLine + ':' + startCol;
  const guard = optionalMemberRead(site, indexes);
  if (shape.optionalFields?.[atField] && !permitsOptional(guard)) return true;
  const spelling = body.typeBindings.get(key)?.declaredSpelling;
  if (spelling && !guardedFieldSpelling(spelling, guard)) return true;
  const access = shape.restrictions?.[atField];
  return !!access && !accessibleFrom(owner.nodeId, access, site, indexes, owner.nodeId);
}

function narrowSavedField(
  result: NonNullable<ReturnType<typeof projectedFieldType>>,
  tests: Guard[],
  scope: Context['scope'],
  indexes: ScopeResolutionIndexes,
) {
  const selected = activeInstanceTests(
    tests,
    { inScope: scope, saved: result.declaredSpelling },
    indexes,
  );
  if (selected === false) return result;
  if (!selected) return;
  const def = guardedAliasOwner(result.def, undefined, null, indexes, undefined, selected);
  if (!def) return;
  let field = def.nodeId === result.def.nodeId ? result : undefined;
  let checked = false;
  let cleared: 'null' | 'undefined' | undefined;
  for (const { test, negate } of selected) {
    if (negate || test.kind !== 'instanceof') continue;
    checked ||= !test.whenPresent;
    cleared ??= test.whenPresent;
    if (field) continue;
    const target = fieldBindingResult(test.type, indexes);
    if (target?.def.nodeId === def.nodeId) field = target;
  }
  if (!field) return;
  const name = stripNullableUnion(field.declaredSpelling);
  return { ...field, declaredSpelling: checked || !cleared ? name : name + ' | ' + cleared };
}

// Keep the value proved at initialization even if the source is changed later.
export function savedFieldGuard(
  result: ReturnType<typeof projectedFieldType>,
  binding: TypeRef,
  indexes: ScopeResolutionIndexes,
  facts?: ReceiverGuards,
) {
  const at = binding.bindingRange;
  if (!at || !result || (!facts?.instanceAccess && !facts?.uses)) return result;
  const scope = binding.declaredAtScope;
  const key = at.startLine + ':' + at.startCol;
  const written = facts.instanceAccess?.[key];
  if (
    typeof written === 'string' &&
    clearedMemberSpelling(result.declaredSpelling, written) &&
    callStrictNullChecks({ inScope: scope }, indexes) !== false
  )
    return;
  const tests = facts.uses?.[key];
  if (tests === undefined) return result;
  if (tests) return narrowSavedField(result, tests, scope, indexes);
}

function appliedFieldOwner(
  receiver: TypeRef,
  indexes: ScopeResolutionIndexes,
  bindingScope: Context['scope'],
) {
  const head = tsAppliedName(receiver.declaredSpelling ?? receiver.rawName);
  if (
    !head ||
    (!instanceAnnotation(receiver) && !immutableTupleBinding(receiver, indexes, bindingScope))
  )
    return;
  const owner = declaration(head, {
    scope: receiver.declaredAtScope,
    position: receiver.lookupPosition,
    indexes,
  });
  if (owner?.typeParameters?.length !== 1) return;
  if (owner.type === 'Class' || owner.type === 'Interface') return owner;
  if (
    owner.type === 'TypeAlias' &&
    at(projectionWorkspace(indexes), owner.filePath, owner.declarationRange)?.kind === 'shape'
  )
    return owner;
}

export function projectedFieldType(
  receiver: TypeRef,
  name: string,
  indexes: ScopeResolutionIndexes,
  bindingScope: Context['scope'],
  site?: ReferenceSite,
  savedOptional = false,
) {
  const inline = inlineFieldType(receiver, name, indexes);
  if (inline) return inline;
  const owner = appliedFieldOwner(receiver, indexes, bindingScope);
  if (owner)
    return fieldType(
      owner,
      name,
      indexes,
      site ? optionalMemberRead(site, indexes) : 'saved',
      receiver,
    );
  const target = projectedFieldTarget(receiver, name, indexes, site);
  if (!target) return;
  const readSite = site ?? { inScope: bindingScope };
  const optionalBase = target.mapped && receiverAccess(receiver, readSite, indexes) === null;
  if (optionalBase && !savedOptional) return;
  if (target.owner.type === 'Variable' || target.owner.type === 'Const')
    return receiverAccess(receiver, site, indexes) === null
      ? undefined
      : importedVariableType(target.owner, indexes);
  return projectedPropertyType(
    target,
    indexes,
    site ? optionalMemberRead(site, indexes) : 'saved',
    readSite,
    optionalBase,
  );
}

function projectedPropertyType(
  target: NonNullable<ReturnType<typeof projectionTarget>>,
  indexes: ScopeResolutionIndexes,
  read: PropertyRead,
  site?: Pick<ReferenceSite, 'inScope' | 'nameRange'>,
  optionalBase = false,
) {
  const { owner, key, mapped } = target;
  if (mapped?.optional && read !== 'saved' && !permitsOptional(read)) return;
  let modifier: PropertyModifier | undefined;
  if (mapped?.optional) modifier = 'optional';
  if (mapped?.optional === false)
    modifier = site && callNullModes(site, indexes).includes('exact') ? 'exact' : 'strict';
  const result = fieldType(owner, key, indexes, read, undefined, modifier, site);
  return optionalBase && result
    ? { ...result, declaredSpelling: optionalSpelling(result.declaredSpelling) }
    : result;
}

/** Check nullable module and mapped receivers before projecting a field. */
function projectedFieldTarget(
  receiver: TypeRef,
  name: string,
  indexes: ScopeResolutionIndexes,
  site?: ReferenceSite,
) {
  const target = projectedMember(receiver, name, indexes, 'field');
  const spelling = receiver.declaredSpelling ?? receiver.rawName;
  if (
    !spelling.includes('|') ||
    (!spelling.includes('<') && !projectionWorkspace(indexes)?.moduleQueries)
  )
    return target;
  if (target && !target.mapped && target.owner.type !== 'Variable' && target.owner.type !== 'Const')
    return target;
  const guard = site
    ? fieldReadGuard(site, indexes, receiverAccess(receiver, site, indexes)?.base)
    : false;
  if (!target && !guard) return;
  const checked = guardedFieldSpelling(spelling, guard);
  if (!checked) return;
  if (target) return target;
  if (checked !== receiver.rawName) return;
  const narrowed = projectedMember(
    { ...receiver, declaredSpelling: receiver.rawName },
    name,
    indexes,
    'field',
  );
  if (narrowed?.mapped || narrowed?.owner.type === 'Variable' || narrowed?.owner.type === 'Const')
    return narrowed;
}

function receiverAccess(
  receiver: TypeRef,
  site: Parameters<typeof indexedReceiverAccess>[2],
  indexes: ScopeResolutionIndexes,
) {
  const binding = receiver.source === 'parameter-annotation' ? receiver.bindingRange : undefined;
  return indexedReceiverAccess(receiver.declaredAtScope, binding, site, indexes);
}

function indexedTupleReceiver(
  tuple: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  steps: DecodedReceiverChain['steps'],
) {
  const access = receiverAccess(tuple, site, indexes);
  if (access !== null) return declaredTupleOwner(tuple, steps, indexes, site, access?.field);
}

function nestedIndexOwner(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  chain: DecodedReceiverChain,
) {
  const [first, second] = chain.steps;
  if (
    chain.steps.length === 2 &&
    first.kind === 'index' &&
    first.operand &&
    second.kind === 'field'
  )
    return indexedAliasReceiver(site, indexes, chain);
  if (
    chain.steps.length === 2 &&
    second.kind === 'index' &&
    ((first.kind === 'field' && first.name === 'prototype') ||
      (first.kind === 'index' &&
        first.operand?.kind === 'literal' &&
        first.operand.value === 'p:prototype'))
  ) {
    const instance = staticIndexOwner(site, indexes, chain.baseReceiverName, second.operand, true);
    if (instance) return instance;
  }
  if (
    (first?.kind !== 'index' && first?.kind !== 'field') ||
    !chain.steps.every(
      (step, i) => !i || (step.kind === 'index' && step.operand?.kind === 'literal'),
    )
  )
    return;
  const tuple = findReceiverTypeBinding(site.inScope, chain.baseReceiverName, indexes, {
    position: site.atRange,
    purpose: 'value',
  });
  if (tuple) return indexedTupleReceiver(tuple, site, indexes, chain.steps);
  if (first.kind === 'index')
    return staticIndexOwner(
      site,
      indexes,
      chain.baseReceiverName,
      first.operand,
      false,
      chain.steps,
    );
}

/** The receiver pass checks the index first. A read of rows[i].field and
 * a following rows[i].field.run() keep distinct owners and source ranges. */
export function indexedAliasReceiver(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  chain: DecodedReceiverChain,
) {
  const field = chain.steps[1];
  if (chain.steps.length > 2 || (field && field.kind !== 'field')) return;
  if (!field && site.kind !== 'read' && site.kind !== 'write') return;
  const receiver = findReceiverTypeBinding(site.inScope, chain.baseReceiverName, indexes, {
    position: site.atRange,
    purpose: 'value',
  });
  if (!receiver?.declaredSpelling || !instanceAnnotation(receiver)) return;
  const element = arrayElement(receiver.declaredSpelling, receiver, indexes);
  if (!element) return;
  const owner = propertyAlias(receiver, element, field?.name ?? site.name, indexes);
  if (!owner) return;
  return field
    ? fieldType(owner, field.name, indexes, optionalMemberRead(site, indexes))
    : { def: owner, declaredSpelling: element };
}

function indexedProjectionResult(
  receiver: TypeRef,
  source: NonNullable<ReturnType<typeof projectionSource>>,
  target: ReturnType<typeof projectedFieldTarget>,
  memberRead: FieldGuard,
) {
  if (!target) return;
  const { owner, key } = target;
  if (source.inline?.kind === 'import')
    return fieldType(owner, key, source.indexes, memberRead, receiver);
  if (
    !target.mapped ||
    (owner.type !== 'Interface' && owner.type !== 'TypeAlias' && owner.type !== 'Class')
  )
    return;
  if (owner.type === 'Class' && !target.mapped.remap && !completeMappedClass(owner, source.indexes))
    return;
  return projectedPropertyType(target, source.indexes, memberRead, source.site);
}

function projectedModuleIndex(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  name: string,
  operand: IndexOperand,
) {
  if (operand.kind !== 'literal') return;
  const modules = projectionWorkspace(indexes)?.moduleQueries;
  if (!modules && operand.value.startsWith('n:')) return;
  const receiver = findReceiverTypeBinding(site.inScope, name, indexes, {
    position: site.atRange,
    purpose: 'value',
  });
  if (!receiver) return;
  const access = receiverAccess(receiver, site, indexes);
  if (access === null) return;
  const key = indexedPropertyName(operand.value, access?.key);
  if (key === undefined) return;
  const source = projectionSource(receiver, indexes, 'field', site);
  if (!source) return;
  const target =
    source.inline || modules || (receiver.declaredSpelling ?? receiver.rawName).includes('<')
      ? projectedFieldTarget(receiver, key, indexes, site)
      : undefined;
  if (target?.owner.type === 'Variable' || target?.owner.type === 'Const')
    return importedVariableType(target.owner, indexes);
  if (!instanceAnnotation(receiver) || !SIMPLE_IDENT_RE.test(key)) return;
  const memberRead = access?.field || optionalMemberRead(site, indexes);
  // An inline type owns its import location. Do not retry its spelling in
  // the consumer if the module or its named member is missing.
  if (source.inline || target?.mapped)
    return indexedProjectionResult(receiver, source, target, memberRead);
  const type = guardedFieldSpelling(
    receiver.declaredSpelling ?? receiver.rawName,
    access?.base ?? false,
  );
  if (!type) return;
  const def = indexedBoundOwner(type, key, source, memberRead);
  if (def) return { def, declaredSpelling: def.qualifiedName };
}

/** A syntax check without a matching lexical constructor must not
 * fall back to the original property annotation. */
export function testedProperty(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  const guard = instanceGuard(site, indexes);
  return guard === null ? null : Array.isArray(guard);
}

function instanceGuard(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  if (!site.nameRange) return false;
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  if (!file) return false;
  const guards = projectionWorkspace(indexes)?.files.get(file)?.receiverGuards;
  if (!guards?.instanceAccess) return false;
  const key = site.nameRange.startLine + ':' + site.nameRange.startCol;
  const test = guards.instanceAccess[key];
  if (test !== true) return test ?? false;
  const uses = guards.uses?.[key];
  if (!uses) return null;
  return activeInstanceTests(uses, site, indexes);
}

function activeInstanceTests(uses: Guard[], site: FieldReadSite, indexes: ScopeResolutionIndexes) {
  let checked = false;
  let conditional: 'null' | 'undefined' | undefined;
  for (const { test, negate } of uses) {
    if (negate || test.kind !== 'instanceof') continue;
    if (test.whenPresent) conditional = test.whenPresent;
    else checked = true;
  }
  if (!conditional && !checked) return 'saved' in site ? false : null;
  if (!conditional) return uses;
  const keep = conditionalFieldGuard(site, indexes, conditional);
  if (keep === null) return null;
  if (keep) return uses;
  // A second instance check after the write still narrows the selected value.
  return checked
    ? uses.filter(({ test }) => test.kind !== 'instanceof' || !test.whenPresent)
    : false;
}

type FieldReadSite = ReferenceSite | { inScope: Context['scope']; saved: string };

function conditionalFieldGuard(
  site: FieldReadSite,
  indexes: ScopeResolutionIndexes,
  written: 'null' | 'undefined',
) {
  const mode = callStrictNullChecks(site, indexes);
  if (mode === 'mixed') return null;
  if (!mode) return false;
  if ('saved' in site) return clearedMemberSpelling(site.saved, written);
  const chain = decodeReceiverChain(site.receiverChain);
  const step = chain?.steps[0];
  if (step?.kind !== 'field' || chain?.truncated || chain?.steps.length !== 1) return null;
  const receiver = findReceiverTypeBinding(site.inScope, chain.baseReceiverName, indexes, {
    position: site.atRange,
    purpose: 'value',
  });
  if (!receiver) return null;
  const target = projectedFieldTarget(receiver, step.name, indexes, site);
  if (target)
    return target.mapped
      ? null
      : clearedField(target.owner, target.key, written, site, indexes, receiver);
  // A type argument can determine the member's class independently of
  // the explicit nullish arm on its generic declaration.
  if (!tsAppliedName(receiver.declaredSpelling ?? receiver.rawName)) return null;
  const owner = declaredFieldOwner(receiver, indexes);
  if (
    owner?.type === 'TypeAlias' &&
    clearedField(owner, step.name, written, site, indexes, receiver)
  )
    return true;
  return null;
}

function guardedResult(
  result: ReturnType<typeof staticIndexOwner>,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  selected?: readonly Guard[],
) {
  if (!result) return;
  const def = guardedAliasOwner(result.def, undefined, site, indexes, undefined, selected);
  if (def) return def === result.def ? result : { def, declaredSpelling: def.qualifiedName };
}
export function checkedProperty(
  result: ReturnType<typeof staticIndexOwner>,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  if (!result) return;
  const tested = instanceGuard(site, indexes);
  if (tested !== null)
    return Array.isArray(tested) ? guardedResult(result, site, indexes, tested) : result;
}

export function projectedChainOwner(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  const chain = decodeReceiverChain(site.receiverChain);
  const prototype = prototypeOwner(site, indexes, prototypeMethod, chain);
  if (prototype) return prototype;
  if (!chain || chain.truncated) return;
  if (chain.steps.length !== 1)
    return indexedOwners.get(site.atRange) ?? nestedIndexOwner(site, indexes, chain);
  const [step] = chain.steps;
  if (step.kind === 'index')
    return (
      guardedTupleChainOwner(site, indexes, chain.baseReceiverName) ??
      guardedResult(
        staticIndexOwner(site, indexes, chain.baseReceiverName, step.operand),
        site,
        indexes,
      ) ??
      indexedOwners.get(site.atRange) ??
      (step.operand &&
        (indexedAliasReceiver(site, indexes, chain) ??
          checkedProperty(
            projectedModuleIndex(site, indexes, chain.baseReceiverName, step.operand),
            site,
            indexes,
          )))
    );
  if (step.kind !== 'field' && step.kind !== 'call') return;
  // The chain codec records a call but omits its arguments.
  if (
    step.kind === 'call' &&
    (!projectionWorkspace(indexes)?.getters || !site.explicitReceiver?.name.endsWith('()'))
  )
    return;
  const receiver = findReceiverTypeBinding(site.inScope, chain.baseReceiverName, indexes, {
    position: site.atRange,
    purpose: 'value',
  });
  if (step.kind === 'field')
    return receiver
      ? checkedProperty(testedFieldType(receiver, step.name, site, indexes), site, indexes)
      : guardedResult(
          namespaceFieldOwner(site, indexes, chain.baseReceiverName, step.name),
          site,
          indexes,
        );
  if (!receiver) return;
  const target = projectedMember(receiver, step.name, indexes, step.kind);
  if (target) return fieldType(target.owner, target.key, indexes, true);
}
