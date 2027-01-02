/** Lexical names and statically named loaders shared by TS, JS, and Vue scripts. */
import { partitionPoint } from 'gitnexus-shared/scope-resolution/partition-point.js';
import { isArrayElementIndex } from '../../utils/ecmascript-literals.js';
import {
  getLanguageFromFilename,
  makeScopeId,
  SupportedLanguages,
  type Capture,
  type CaptureMatch,
  type NameClaim,
  type Range,
  type ScopeId,
  type ScopeKind,
  type ScopeLookupPolicy,
  type TypeRef,
} from 'gitnexus-shared';
import { parseJsConstOperands } from './js-const-operands.js';
import { isLexicalDeclaration } from '../javascript/lexical-declarations.js';
import {
  followsCallSite,
  getterExpression,
  getterFactory,
  getterPair,
  literalDeclaration,
  literalPrototype,
  setterTarget,
} from './literal-accessors.js';
import {
  directYieldValue,
  emptyInvocation,
  freshIteratorStep,
  generatorResultKey,
  type GeneratorRead,
  iterationAdvance,
  ITERATOR_ALIAS_PREFIX,
  iterationResultRead,
  iteratorValueReceiver,
} from './iteration.js';
import {
  nodeToCapture,
  outerParenthesizedExpression,
  sourceRangeKey as rangeKey,
  syntheticCapture,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import { indexNamedTree, type NamedTree } from '../../utils/named-tree.js';
import type { ReceiverFacts } from './awaited.js';
import type { ReturnedCallables } from './returned-callables.js';
import {
  blockFunctionAssignment,
  isDirectEval,
  isSloppyScript,
  scriptScopeCapture,
  strictBody,
} from './script-scope.js';
import {
  hasEsmSyntax,
  type EsmExportEvidence,
  type LocalExportSpecifier,
} from '../../ts-js-export-marker.js';
import {
  cjsExportedName,
  fixedNodeModuleFormat,
  isCommonJsModule,
  isExportsObject,
} from './cjs-export-assignment.js';
import {
  type ArgumentPaths,
  adjacentBranches,
  argumentBranch,
  assignedPaths,
  assignmentTargets,
  booleanAssignments,
  boundNames,
  branchEffect,
  branchTail,
  containsNode,
  countedMemberStore,
  crossesLoopWrite,
  discardedOperand,
  expressionBranch,
  firstWriteIndex,
  guardedAssignment,
  independentTest,
  inertDeclaration,
  invocationSite,
  invocationStatement,
  latestWrite,
  logicalChain,
  logicalWrite,
  loopPaths,
  matchesMemberStore,
  nextStatement,
  previousWriteStatement,
  conditionName,
  guardedMemberStores,
  memberInitializer,
  optionalKeyStore,
  passiveFields,
  priorMemberBinding,
  immediateMemberAlias,
  nestedPaths,
  priorArgument,
  reachesUse,
  receiverAssignmentKind,
  singleBranch,
  terminatesBranch,
  unwrapWriteTarget,
} from './write-paths.js';
import {
  canonicalTypeScriptName,
  canonicalTypeSpelling,
  isValueIdentifier,
  constAssertionOperand,
  literalMethodName,
  methodPropertyName,
  wellKnownSymbolMethodName,
  isLexicalPropertyKey,
  unwrapLiteral,
  numericType,
  primitiveInitializerType,
  signedNumericLiteral,
  SIMPLE_IDENT_RE,
  qualifiedHeritageName,
  assertionTypeTail,
  staticGetterKey,
} from './identifiers.js';
import { declaredSymbolKey, indexInitializer, symbolKeyOf } from './index-values.js';
import {
  addImportClaim,
  deferredImportCall,
  dynamicImportAllowsCode,
  literalModuleSpecifier,
  forwardedAssignmentMatches,
  forwardedImportMatches,
  publishExportedAssignment,
} from './import-decomposer.js';
import type { GenericResults, Input as GenericInput } from './generic-results.js';
import {
  namedReceiverArm,
  combineGuardTests,
  MAX_TESTS_PER_RECEIVER,
  namedUnion,
  positionOf,
  guardUseKey,
  recordGuardedUse,
  tagTest,
  type Guard,
  type ReceiverGuards,
} from './receiver-guards.js';
import {
  arrayBindings,
  arrayParameterPattern,
  clearedPropertyValue,
  immediatePropertyWrite,
  leadingStatement,
  newExprConstructorName,
  recordClearedField,
  singleWriterExpression,
  typedParameterElements,
} from './param-destructuring.js';
import {
  directReturnValue,
  factoryResultUse,
  returnAfterConst,
  singleReturnExpression,
} from './default-factory.js';
import { conditionalFunctionBlock, immediateInvocation } from './unbound-callables.js';
import { parseTypeParameterList } from '../../utils/type-parameters.js';
import {
  acceptsArgumentEvidence,
  acceptsConstructionTypes,
  constructionTypes,
  resultTypeArgument,
  argumentLiteral,
  constTupleSpread,
  openArraySpread,
  literalValue,
  tsJsCallArguments,
  visitMutatedKeys,
  type ArgumentEvidence,
  type CallEvidence,
  type ArgumentGuard,
} from './argument-evidence.js';
import {
  escapesLiteral,
  literalCondition,
  choiceOperator,
  selectedOperand,
  type CallableSelector,
  type IndexedCalls,
  immediateLiteralMember,
  assignedLiteralRegistrations,
  literalBindings,
  literalCallable,
  literalReplacement,
  localReceiverAlias,
  literalWriteOffset,
  localCallableAliases,
  namedObjectAssignment,
  type AliasWrite,
  type LiteralReceivers,
  type LiteralUse,
} from './callable-aliases.js';
import {
  clearRegistrationHandles,
  deriveDefaultExportHocName,
  nodeTimerFunctions,
  isComponentHelper,
  omitRegistrationFunctions,
  registrationGlobal,
} from '../../ts-js-hoc-utils.js';
import {
  isDefinitePropertyBody,
  lastOperand,
  propertyValueNode,
  loopWriteBoundary,
  LOOP_TYPES,
} from './property-assignment-loop.js';
import { instanceFieldReceiver } from './receiver-binding.js';
import {
  assignedCallableType,
  closureFieldInitializer,
  enclosingCallableField,
  hasMethodModifier,
  isClassField,
  isStaticField,
} from './callable-fields.js';

const STATIC_METHOD_FORMS = new Set(['method_definition', 'method_signature']);
const FUNCTION_TYPES = new Set([
  'function_declaration',
  'generator_function_declaration',
  'function_signature',
  'function_expression',
  'generator_function',
  'arrow_function',
  ...STATIC_METHOD_FORMS,
  'abstract_method_signature',
  'class_static_block',
]);
const SCOPE_TAGS: Readonly<Record<string, ScopeKind>> = {
  '@scope.module': 'Module',
  '@scope.namespace': 'Namespace',
  '@scope.class': 'Class',
  '@scope.function': 'Function',
  '@scope.block': 'Block',
  '@scope.object': 'Object',
};
interface LexicalScope {
  readonly anchor: Capture;
  readonly kind: ScopeKind;
  readonly matchIndex: number;
  node?: SyntaxNode;
  parent?: LexicalScope;
  readonly claims: NameClaim[];
  readonly names: Set<string>;
  variableAnnotations?: Map<string, SyntaxNode>;
}
interface LocatedNode {
  readonly node: SyntaxNode;
  readonly scope: LexicalScope;
}
type InstanceofChain = Map<string, Map<string, InstanceofGuard>>;
interface InstanceofGuard {
  readonly alternative?: boolean;
  readonly primitive?: ArgumentGuard;
  /** A later lexical declaration can hide a comparison operand seen in preorder. */
  readonly compared?: readonly { name: string; owner?: LexicalScope }[];
  readonly aliased?: ReturnType<typeof guardAlias>;
  checkReadonly?: true;
  /** The tested declaration is not known until imports are linked. */
  readonly deferred?: Guard & {
    facts: ReceiverGuards;
  };
  /** End of the enclosing test, including operands after this guard. */
  readonly conditionEnd?: number;
  readonly branchStart?: number;
  outer?: InstanceofGuard;
  baseGuard?: InstanceofGuard;
  previousTest?: InstanceofGuard;
  testDepth?: number;
  chain?: InstanceofChain;
  readonly name: string;
  readonly type: SyntaxNode;
  readonly consequence: SyntaxNode;
  readonly scope: LexicalScope;
  readonly uses: Array<
    LocatedNode & {
      readonly receiver: SyntaxNode;
      readonly input?: GenericInput;
      readonly snapshot?: ReceiverGuards;
      readonly argument?: {
        values: (ArgumentEvidence | null)[];
        index: number;
        beforeWrite?: ArgumentGuard;
      };
    }
  >;
}
type BindingWrite = LocatedNode & {
  readonly name: string;
  readonly executionScope: LexicalScope;
};
type WriteSite = LocatedNode & { readonly names: readonly SyntaxNode[] };
type ParameterRegion = Pick<InstanceofGuard, 'scope' | 'uses' | 'name' | 'consequence'> & {
  readonly aliases?: GuardAliases;
  readonly initializer?: SyntaxNode;
  readonly defaultConstructor?: string;
  writeScopes?: Map<number, LexicalScope>;
  invoked?: ReturnType<typeof invokedReceiverWrites>;
  readonly arms: string[];
  readonly argumentType?: readonly string[];
};

const scopeKey = (range: Range | string, kind: ScopeKind) =>
  `${kind}:${typeof range === 'string' ? range : rangeKey(range)}`;
const rangeOf = (node: SyntaxNode): Range => {
  const start = node.startPosition;
  const end = node.endPosition;
  return {
    startLine: start.row + 1,
    startCol: start.column,
    endLine: end.row + 1,
    endCol: end.column,
  };
};
const atEnd = (node: SyntaxNode) => ({
  startLine: node.endPosition.row + 1,
  startCol: node.endPosition.column,
});

function functionOwner(scope: LexicalScope, parameterBodies?: ReadonlySet<number>): LexicalScope {
  let current = scope;
  while (
    current.parent &&
    current.kind !== 'Function' &&
    current.kind !== 'Module' &&
    current.kind !== 'Namespace' &&
    current.node?.type !== 'class_static_block' &&
    !(current.node && parameterBodies?.has(current.node.id))
  )
    current = current.parent;
  return current;
}

/** Sloppy scripts can assign a second binding outside the declaration's block.
 * A plain catch parameter permits a var of the same name. Destructuring does not. */
function blockFunctionOwner(
  block: LexicalScope,
  name: string,
  parameterBodies?: ReadonlySet<number>,
) {
  let owner = block.parent;
  while (owner?.kind === 'Block' && !parameterBodies?.has(owner.node?.id)) {
    const simpleCatch =
      owner.node?.type === 'catch_clause' &&
      owner.node.childForFieldName('parameter')?.type === 'identifier';
    if (!simpleCatch && owner.names.has(name)) return;
    owner = owner.parent;
  }
  if (owner?.kind !== 'Block' && owner?.kind !== 'Function' && owner?.kind !== 'Module') return;
  for (let scope: LexicalScope | undefined = owner; scope; scope = scope.parent) {
    if (scope.kind === 'Class') return;
    if (scope.kind === 'Function' && strictBody(scope.node?.childForFieldName('body') ?? null))
      return;
  }
  return owner;
}

function blockFunctionCanExecute(block: LexicalScope) {
  return literalBranch(block.node)?.taken !== false;
}

function literalBranch(arm: SyntaxNode | null | undefined) {
  const parent = arm?.parent;
  const alternate = parent?.type === 'else_clause';
  const test = alternate ? parent.parent : parent;
  if (test?.type !== 'if_statement') return;
  const condition = unwrapWriteTarget(test.childForFieldName('condition'), false);
  const known = condition ? literalCondition(condition) : undefined;
  if (known !== undefined) return { taken: Boolean(known) !== alternate, owner: test.parent?.id };
}

function recordBlockFunctions(
  declarations: readonly LocatedNode[] | undefined,
  root: SyntaxNode,
  text: string,
  file: string,
  parameterBodies?: ReadonlySet<number>,
) {
  if (
    !declarations ||
    getLanguageFromFilename(file) !== SupportedLanguages.JavaScript ||
    !isSloppyScript(root, text, file)
  )
    return;
  for (const { node, scope } of declarations) {
    const identifier = node.childForFieldName('name');
    if (!identifier) continue;
    const name = canonicalTypeScriptName(identifier.text);
    const owner = blockFunctionOwner(scope, name, parameterBodies);
    if (!owner) continue;
    const declared = owner.names.has(name);
    if (
      declared &&
      !owner.claims.some(
        (claim) =>
          claim.hoisted && !claim.isParameter && canonicalTypeScriptName(claim.name) === name,
      )
    )
      continue;
    // A new variable shadows outer bindings from entry. An existing function
    // retains its original value until control can reach the block declaration.
    if (declared && !blockFunctionCanExecute(scope)) continue;
    owner.names.add(name);
    owner.claims.push({
      name,
      range: rangeOf(node),
      kind: 'blocked',
      purpose: 'value',
      ...(declared ? { availableFrom: blockFunctionAssignment(node) } : { hoisted: true }),
    });
  }
}

function bindingOwner(
  scope: LexicalScope,
  name: string,
  escapedNames?: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
): LexicalScope | undefined {
  for (let current: LexicalScope | undefined = scope; current; current = current.parent) {
    if (current.names.has(name) || escapedNames?.get(current)?.has(name)) return current;
  }
  return undefined;
}

// Node ESM emits a private createRequire alias, independent of a local
// binding named require. Retain that condition on both imports and reexports.
function markNodeLoader(matches: CaptureMatch[], start: number, node: SyntaxNode) {
  const marker = syntheticCapture('@import.node-loader', node, '');
  for (let i = start; i < matches.length; i++) {
    const match = matches[i];
    if (match['@import.statement'] && !match['@import.type-only'])
      matches[i] = { ...match, '@import.node-loader': marker };
  }
}

function extraBlock(node: SyntaxNode): boolean {
  if (node.type === 'for_statement') {
    const initializer = node.childForFieldName('initializer');
    return !!initializer && isLexicalDeclaration(initializer);
  }
  return (
    node.type === 'class_static_block' ||
    node.type === 'catch_clause' ||
    node.type === 'switch_body' ||
    (node.type === 'for_in_statement' &&
      ['let', 'const', 'using', 'await'].includes(node.childForFieldName('kind')?.text ?? ''))
  );
}
function nodeScopeKind(node: SyntaxNode): ScopeKind | undefined {
  if (FUNCTION_TYPES.has(node.type)) return 'Function';
  switch (node.type) {
    case 'program':
      return 'Module';
    case 'internal_module':
      return 'Namespace';
    case 'class':
    case 'class_declaration':
    case 'abstract_class_declaration':
    case 'interface_declaration':
    case 'enum_declaration':
    case 'type_alias_declaration':
      return 'Class';
    case 'object':
      return 'Object';
    case 'statement_block':
      return 'Block';
    default:
      return extraBlock(node) ? 'Block' : undefined;
  }
}
/** A hoisted var initialized conditionally cannot prove a namespace value. */
function conditionalVar(node: SyntaxNode, owner: LexicalScope): boolean {
  if (node.parent?.type !== 'variable_declaration') return false;
  for (
    let current = node.parent.parent;
    current && current.id !== owner.node?.id;
    current = current.parent
  ) {
    if (
      [
        'if_statement',
        'switch_case',
        'switch_default',
        'for_statement',
        'for_in_statement',
        'while_statement',
        'do_statement',
        'catch_clause',
        'try_statement',
      ].includes(current.type)
    )
      return true;
  }
  return false;
}

/** Keep a single direct selector paired with its lexical root. */
export function genericArgumentName(value: SyntaxNode | null): string | undefined {
  if (value?.type === 'identifier') return canonicalTypeScriptName(value.text);
  if (!value || (value.type !== 'member_expression' && value.type !== 'subscript_expression'))
    return;
  if (value.childForFieldName('optional_chain')) return;
  const root = value.childForFieldName('object');
  if (root?.type !== 'identifier') return;
  const key = value.childForFieldName('property') ?? value.childForFieldName('index');
  const member =
    key?.type === 'property_identifier'
      ? canonicalTypeScriptName(key.text)
      : methodPropertyName(key);
  if (member && !member.includes('.')) return canonicalTypeScriptName(root.text) + '.' + member;
}

function writtenBindingName(write: SyntaxNode, name: SyntaxNode) {
  // A delete through ?. can clear the same property as a direct delete.
  const member =
    write.type === 'unary_expression' ? qualifiedHeritageName(name) : genericArgumentName(name);
  return member ?? canonicalTypeScriptName(name.text);
}

function readInstanceofGuard(
  condition: SyntaxNode,
  consequence: SyntaxNode,
  scope: LexicalScope,
): InstanceofGuard | undefined {
  if (
    condition?.type !== 'binary_expression' ||
    condition.childForFieldName('operator')?.type !== 'instanceof'
  )
    return undefined;
  const name = genericArgumentName(condition.childForFieldName('left'));
  const type = condition.childForFieldName('right');
  if (!name || !type || (type.type !== 'identifier' && !qualifiedHeritageName(type))) return;
  return { name, type, consequence, scope, uses: [] };
}

type GuardAlias = LocatedNode & { readonly key?: SyntaxNode };
type GuardAliases = Map<LexicalScope, Map<string, GuardAlias>>;

function guardTuple(pattern: SyntaxNode, value: SyntaxNode) {
  if (value.type !== 'type_identifier' && value.type !== 'identifier') return;
  const slots = [...arrayBindings(pattern)];
  if (
    slots.length !== 2 ||
    slots.some(
      ({ path, rest, defaulted }, i) =>
        path.length !== 1 || path[0] !== i || rest || defaulted !== undefined,
    )
  )
    return;
  return slots;
}

/** An inferred const carries an aliased condition. A pair of unassigned
 * destructured names can also preserve a tuple discriminant. */
function registerGuardAlias(
  aliases: GuardAliases,
  scope: LexicalScope,
  pattern: SyntaxNode,
  value: SyntaxNode,
) {
  const store = (local: SyntaxNode, key?: SyntaxNode, node = value) => {
    const names = aliases.get(scope) ?? new Map<string, GuardAlias>();
    names.set(canonicalTypeScriptName(local.text), { scope, node, key });
    aliases.set(scope, names);
  };
  if (isValueIdentifier(pattern)) {
    if (
      value.type === 'identifier' ||
      value.type === 'null' ||
      value.type === 'undefined' ||
      primitiveInitializerType(value) ||
      [
        'call_expression',
        'new_expression',
        'member_expression',
        'subscript_expression',
        'binary_expression',
        'unary_expression',
      ].includes(value.type)
    ) {
      store(pattern);
    }
    return;
  }
  if (pattern.type === 'array_pattern') {
    const slots = guardTuple(pattern, value);
    if (!slots) return;
    const [first, second] = slots;
    store(first.local, first.local, second.local);
    store(second.local, second.local, first.local);
    return;
  }
  if (pattern.type !== 'object_pattern' || value.type !== 'identifier') return;
  for (const property of pattern.namedChildren) {
    if (property.type === 'shorthand_property_identifier_pattern') store(property, property);
    if (property.type !== 'pair_pattern') continue;
    const key = property.childForFieldName('key');
    const local = property.childForFieldName('value');
    if (key?.type === 'property_identifier' && local?.type === 'identifier') store(local, key);
  }
}

function guardAlias(aliases: GuardAliases | undefined, scope: LexicalScope, node: SyntaxNode) {
  if (node.type !== 'identifier' || !aliases?.size) return;
  const name = canonicalTypeScriptName(node.text);
  const owner = bindingOwner(scope, name);
  const alias = owner && aliases.get(owner)?.get(name);
  if (alias?.node.type === 'identifier' && !alias.key) return;
  return alias && { ...alias, name, lookupScope: scope };
}

type GuardVisitor = (
  name: string,
  anchor: SyntaxNode,
  guard: Guard,
  origin?: ReturnType<typeof guardAlias>,
  compared?: InstanceofGuard['compared'],
) => void;

function readPredicateArguments(
  expression: SyntaxNode,
  scope: LexicalScope,
  filePath: string,
  negate: boolean,
  emit: GuardVisitor,
) {
  const fn = expression.childForFieldName('function');
  const args = expression.childForFieldName('arguments');
  if (!fn || args?.type !== 'arguments') return;
  const callee =
    fn.type === 'identifier' ? canonicalTypeScriptName(fn.text) : qualifiedHeritageName(fn);
  if (!callee) return;
  let argument = 0;
  for (const child of args.namedChildren) {
    if (child.isExtra) continue;
    if (child.type === 'spread_element') break;
    const value = unwrapWriteTarget(child, false);
    const name = genericArgumentName(value);
    if (value && name) {
      const test: Guard['test'] = {
        kind: 'predicate',
        name: callee,
        position: rangeOf(fn),
        scope: makeScopeId({ filePath, range: scope.anchor.range, kind: scope.kind }),
        argument,
      };
      emit(name, value, { test, negate });
    }
    argument++;
  }
}

function typedGuardKey(type: SyntaxNode) {
  if (type.type !== 'literal_type' && type.type !== 'type_query') return;
  const item = type.parent?.parent;
  if (item?.type === 'required_parameter') return methodPropertyName(type.lastNamedChild);
  if (
    item?.type !== 'variable_declarator' ||
    item.parent?.childForFieldName('kind')?.type !== 'const'
  )
    return;
  const value = indexInitializer(item.childForFieldName('value'))?.node;
  if (!value) return;
  if (type.type === 'type_query') return symbolKeyOf(item, value);
  const key = methodPropertyName(type.firstNamedChild);
  if (key === methodPropertyName(value)) return key;
}

function literalMemberKey(member: SyntaxNode, scope: LexicalScope) {
  if (member.type !== 'member_expression' && member.type !== 'subscript_expression') return;
  const type = parameterPropertyType(member, scope);
  if (type?.type === 'literal_type') return methodPropertyName(type.firstNamedChild);
}

function guardLiteralKey(
  owner: LexicalScope,
  name: string,
  aliases: GuardAliases | undefined,
  remaining = MAX_TESTS_PER_RECEIVER,
): string | undefined {
  const alias = aliases?.get(owner)?.get(name);
  if (!alias) {
    const annotation = bindingAnnotation(owner, name);
    return annotation && typedGuardKey(annotation);
  }
  if (alias.key) return;
  const value = alias.node;
  if (value.type === 'identifier' && remaining > 0) {
    const source = canonicalTypeScriptName(value.text);
    const scope = bindingOwner(owner, source);
    const key = scope && guardLiteralKey(scope, source, aliases, remaining - 1);
    if (!key?.startsWith('[Symbol.')) return key;
  }
  // Unlike a literal, a bare const initialized from Symbol.iterator widens.
  if (primitiveInitializerType(value) || value.type === 'unary_expression')
    return methodPropertyName(value);
  return literalMemberKey(value, owner);
}

// A key assertion contributes only when it preserves the literal initializer.
function guardKeyInitializer(value: SyntaxNode) {
  if (
    value.type !== 'as_expression' &&
    value.type !== 'satisfies_expression' &&
    value.type !== 'type_assertion'
  )
    return value;
  const literal = indexInitializer(value)?.node;
  if (literal && primitiveInitializerType(literal)) return literal;
  const type = value.lastNamedChild;
  if (value.type === 'as_expression' && type?.type === 'literal_type') {
    const asserted = methodPropertyName(type.firstNamedChild);
    const initial = unwrapLiteral(value.firstNamedChild);
    if (asserted !== undefined && initial && methodPropertyName(initial) === asserted)
      return initial;
  }
  return value;
}

function propertyGuardKey(
  left: SyntaxNode,
  scope: LexicalScope,
  aliases: GuardAliases | undefined,
) {
  const value = guardKeyInitializer(left);
  const literal =
    value.type === 'member_expression' || value.type === 'subscript_expression'
      ? wellKnownSymbolMethodName(value, 'typed-initializer')
      : methodPropertyName(value);
  if (literal !== undefined) return { key: literal };
  const name = genericArgumentName(value)?.split('.', 1)[0];
  if (!name) return;
  const owner = bindingOwner(scope, name);
  if (!owner) return;
  const key =
    value.type === 'identifier'
      ? guardLiteralKey(owner, name, aliases)
      : literalMemberKey(value, scope);
  if (key !== undefined) return { key, compared: [{ name, owner }] };
}

function readTagComparison(
  expression: SyntaxNode,
  scope: LexicalScope,
  negate: boolean,
  aliases: GuardAliases | undefined,
  emit: GuardVisitor,
) {
  const op = expression.childForFieldName('operator')?.type;
  const left = unwrapWriteTarget(expression.childForFieldName('left'), false);
  const right = unwrapWriteTarget(expression.childForFieldName('right'), false);
  if (!left || !right) return;
  if (op === 'in' && right.type === 'identifier') {
    const property = propertyGuardKey(left, scope, aliases);
    if (property)
      emit(
        canonicalTypeScriptName(right.text),
        left,
        { test: { kind: 'presence', key: property.key }, negate },
        undefined,
        property.compared,
      );
    return;
  }
  const loose = op === '==' || op === '!=';
  if (!loose && op !== '===' && op !== '!==') return;
  const a = guardAlias(aliases, scope, left);
  const b = guardAlias(aliases, scope, right);
  const result =
    tagTest(a?.node ?? left, right, loose, a?.key) ??
    tagTest(b?.node ?? right, left, loose, b?.key);
  if (result)
    emit(
      result.name,
      result.type,
      {
        test: result.test,
        negate: negate !== (op === '!==' || op === '!='),
      },
      a ?? b,
    );
}

function readUnionGuard(
  expression: SyntaxNode,
  scope: LexicalScope,
  filePath: string,
  negate: boolean,
  aliases: GuardAliases | undefined,
  emit: GuardVisitor,
): void {
  const alias = guardAlias(aliases, scope, expression);
  if (alias && !alias.key) {
    let value: SyntaxNode | null = alias.node;
    while (
      value?.type === 'unary_expression' &&
      value.childForFieldName('operator')?.type === '!'
    ) {
      negate = !negate;
      value = unwrapWriteTarget(value.childForFieldName('argument'), false);
    }
    // One hop only. Do not expand chains or revisit an initializer via itself.
    if (value)
      readUnionGuard(
        value,
        alias.scope,
        filePath,
        negate,
        value.type === 'binary_expression' && value.childForFieldName('operator')?.type === 'in'
          ? aliases
          : undefined,
        (name, anchor, guard, _source, compared) => emit(name, anchor, guard, alias, compared),
      );
    return;
  }
  if (expression.type === 'call_expression')
    return readPredicateArguments(expression, scope, filePath, negate, emit);
  if (expression.type === 'binary_expression')
    return readTagComparison(expression, scope, negate, aliases, emit);
  const result = tagTest(alias?.node ?? expression, undefined, false, alias?.key);
  if (result) emit(result.name, result.type, { test: result.test, negate }, alias);
}

function readWriteSite(
  node: SyntaxNode,
  scope: LexicalScope,
  target: SyntaxNode | null,
  members?: SyntaxNode[],
): WriteSite | undefined {
  // A direct property write cannot rebind the receiver.
  if (!members && (target?.type === 'member_expression' || target?.type === 'subscript_expression'))
    return;
  const names = assignmentTargets(target, 'write', members);
  return names.length > 0 ? { node, scope, names } : undefined;
}

/** A top-level comma sequence evaluates its operands in order. */
function sequenceWriteStart(statement: SyntaxNode, write: SyntaxNode): number | undefined {
  let expression =
    statement.type === 'expression_statement'
      ? (statement.namedChildren.find((child) => child.type !== 'comment') ?? null)
      : statement;
  while (expression?.type === 'parenthesized_expression') {
    expression = expression.namedChildren.find((child) => child.type !== 'comment') ?? null;
  }
  if (expression?.type !== 'sequence_expression') return undefined;
  for (let operand = write; operand.parent; operand = operand.parent) {
    if (operand.parent.id === expression.id) return operand.startIndex;
    if (operand.id === expression.id) break;
  }
  return undefined;
}

/** First possible write, with statement-level cutoffs for control-flow backedges. */
function narrowingCutoff(
  guard: InstanceofGuard,
  writes: readonly SyntaxNode[],
  start = guard.branchStart ?? guard.consequence.startIndex,
): number {
  const { consequence, conditionEnd } = guard;
  // Later operands can assign to the tested variable. A write in the other
  // arm of an if/else, or in a terminated switch case, cannot reach this arm.
  if (conditionEnd !== undefined && writes.length) {
    const next = writes[firstWriteIndex(writes, guard.type.endIndex)];
    if (next && next.startIndex < conditionEnd) return consequence.startIndex;
  }
  const write = writes[firstWriteIndex(writes, start)];
  if (!write || write.startIndex >= consequence.endIndex) return consequence.endIndex;
  if (consequence.type !== 'statement_block' && consequence.type !== 'expression_statement') {
    return consequence.startIndex;
  }
  let statement = write;
  if (statement.id === consequence.id) return consequence.startIndex;
  for (
    let parent = statement.parent;
    parent && parent.id !== consequence.id;
    parent = parent.parent
  )
    statement = parent;
  if (consequence.type === 'statement_block' || consequence.type === 'expression_statement') {
    // With a block consequence, only the direct expression statement is
    // ordered here. A write inside a loop can affect earlier sites on another iteration.
    if (statement.type === 'expression_statement' || consequence.type === 'expression_statement') {
      return sequenceWriteStart(statement, write) ?? statement.startIndex;
    }
  }
  return statement.startIndex;
}

function indexBindingWrites(writes: readonly BindingWrite[]) {
  const writesByOwner = new Map<LexicalScope, Map<string, Map<LexicalScope, SyntaxNode[]>>>();
  for (const { scope, name, node, executionScope } of writes) {
    let byName = writesByOwner.get(scope);
    if (!byName) {
      byName = new Map();
      writesByOwner.set(scope, byName);
    }
    let byExecution = byName.get(name);
    if (!byExecution) {
      byExecution = new Map();
      byName.set(name, byExecution);
    }
    const nodes = byExecution.get(executionScope);
    if (nodes) nodes.push(node);
    else byExecution.set(executionScope, [node]);
  }
  return writesByOwner;
}

function bindingAnnotation(owner: LexicalScope, name: string): SyntaxNode | undefined {
  const variable = owner.variableAnnotations?.get(name);
  if (variable) return variable;
  for (const parameter of owner.node?.childForFieldName('parameters')?.namedChildren ?? []) {
    const pattern = parameter.childForFieldName('pattern');
    if (
      (pattern?.type === 'identifier' || pattern?.type === 'undefined') &&
      canonicalTypeScriptName(pattern.text) === name
    )
      return parameter.childForFieldName('type')?.lastNamedChild ?? undefined;
  }
}

function receiverInitializer(
  region: ParameterRegion | undefined,
  use: SyntaxNode,
  writes: readonly SyntaxNode[],
  init = region?.initializer,
) {
  if (!region || !init || init.endIndex > use.startIndex) return;
  // A var is hoisted, but its initializer only runs on paths through the statement.
  const statement = init.parent;
  if (
    statement?.type === 'variable_declaration' &&
    statement.parent?.type !== 'program' &&
    !reachesUse(statement, use)
  )
    return;
  if (writes.length && crossesLoopWrite(use, init, writes, region)) return;
  const rhs = init.childForFieldName('value');
  if (rhs)
    return {
      rhs,
      kind: 'assignment' as const,
      scope: region.writeScopes?.get(init.id) ?? region.scope,
      write: init,
    };
  if (
    init.parent?.parent?.type === 'ambient_declaration' ||
    init.children.some((child) => child.type === '!')
  )
    return;
  return null;
}

function invokedStatement(fn: SyntaxNode, node: SyntaxNode) {
  const body = fn.childForFieldName('body');
  if (body?.type !== 'statement_block') return unwrapWriteTarget(body, false)?.id === node.id;
  const statement = outerParenthesizedExpression(node).parent;
  if (statement?.type !== 'expression_statement' || statement.parent?.id !== body.id) return false;
  let remaining = MAX_TESTS_PER_RECEIVER;
  for (let prior = statement.previousNamedSibling; prior; prior = prior.previousNamedSibling) {
    if (
      --remaining < 0 ||
      (prior.type !== 'expression_statement' && prior.type !== 'lexical_declaration')
    )
      return false;
  }
  return true;
}

function synchronousInvocation(fn: SyntaxNode | undefined) {
  if (fn?.type !== 'arrow_function' && fn?.type !== 'function_expression') return;
  const call = immediateInvocation(fn);
  if (call && !fn.children.some((part) => part.type === 'async')) return call;
}

// A direct, synchronous call can update the enclosing binding. Leave
// deferred writers alone, and retain an opaque immediate write as a barrier.
function receiverInvocation(scope: LexicalScope, owner: LexicalScope, selected: SyntaxNode | null) {
  let remaining = MAX_TESTS_PER_RECEIVER;
  while (scope !== owner) {
    const fn = scope.node;
    if (!scope.parent || !fn) return;
    const call = synchronousInvocation(fn);
    if (!call) return;
    if (--remaining < 0) return null;
    selected = selected && invokedStatement(fn, selected) ? call : null;
    scope = functionOwner(scope.parent);
  }
  return selected;
}

function invokedReceiverWrites(
  writes: Map<LexicalScope, SyntaxNode[]> | undefined,
  owner: LexicalScope,
  facts?: ReceiverGuards,
) {
  if (!facts || !writes || (writes.size === 1 && writes.has(owner))) return;
  let invoked: { nodes: SyntaxNode[]; calls: Map<number, SyntaxNode | null> } | undefined;
  for (const [scope, nodes] of writes) {
    const write = nodes.at(-1);
    if (scope === owner || !write) continue;
    const call = receiverInvocation(scope, owner, write);
    if (call === undefined) continue;
    invoked ??= { nodes: [...(writes.get(owner) ?? [])], calls: new Map() };
    invoked.nodes.push(write);
    invoked.calls.set(write.id, call);
  }
  invoked?.nodes.sort((a, b) => a.startIndex - b.startIndex);
  return invoked;
}

function branchReceiverWrite(
  path: NonNullable<ReturnType<typeof expressionBranch>>,
  write: SyntaxNode,
  use: SyntaxNode,
  writes: readonly SyntaxNode[],
  region: ParameterRegion,
) {
  const effect = branchEffect(path);
  if (effect === 'written') return write;
  if (effect !== 'prior') return;
  const prior = latestWrite(writes, write);
  if (prior && priorArgument(prior, use, path.statement, path.opposite, writes, region))
    return prior;
}

function receiverBranchSource(
  use: SyntaxNode,
  writes: readonly SyntaxNode[],
  region: ParameterRegion,
) {
  const write = latestWrite(writes, use);
  if (
    write?.type !== 'assignment_expression' ||
    !isValueIdentifier(write.childForFieldName('left'))
  )
    return;
  const invocation =
    region.invoked?.nodes === writes ? region.invoked.calls.get(write.id) : undefined;
  if (invocation === null || crossesLoopWrite(use, write, writes, region))
    return invocation === undefined ? undefined : null;
  const group = invocation ? outerParenthesizedExpression(invocation) : write;
  const expression = group.parent?.type === 'unary_expression' ? group.parent : group;
  const path = expressionBranch(expression);
  const source = (node: SyntaxNode) => ({
    rhs: node.childForFieldName('right'),
    kind: 'assignment' as const,
    scope: region.writeScopes?.get(node.id),
    write: node,
  });
  const selected =
    path && reachesUse(path.statement, use)
      ? branchReceiverWrite(path, write, use, writes, region)
      : undefined;
  if (selected) return source(selected);
  if (!invocation) return;
  return reachesUse(expression, use) ? source(write) : null;
}

function receiverWrite(
  use: SyntaxNode,
  writes: readonly SyntaxNode[],
  guard: InstanceofGuard | ParameterRegion,
) {
  const write = latestWrite(writes, use);
  const region = 'arms' in guard ? guard : undefined;
  if (!write || write.type === 'variable_declarator')
    return receiverInitializer(region, use, writes, write);
  const inCondition =
    'conditionEnd' in guard &&
    guard.conditionEnd !== undefined &&
    write.startIndex >= guard.type.endIndex &&
    write.endIndex <= guard.conditionEnd;
  if (!inCondition && !containsNode(guard.consequence, write)) return;
  const kind = receiverAssignmentKind(use, write, writes, guard);
  if (kind)
    return {
      rhs: write.childForFieldName('right'),
      kind,
      scope: region?.writeScopes?.get(write.id),
      write,
    };
}

function assignedReceiverType(
  use: SyntaxNode,
  atUse: LexicalScope,
  writes: readonly SyntaxNode[],
  writesByOwner: ReturnType<typeof indexBindingWrites>,
  escapedNames: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
  guard: InstanceofGuard | ParameterRegion,
  declaredIn: LexicalScope,
):
  | { type: SyntaxNode; qualified?: string; scope: LexicalScope; constructor: boolean }
  | null
  | undefined {
  const region = 'arms' in guard ? guard : undefined;
  let source = receiverWrite(use, writes, guard);
  if (source === undefined && writes.length && region?.aliases)
    source = receiverBranchSource(use, writes, region);
  if (source === null) return null;
  if (!source) return;
  const arms = region?.arms ?? namedUnion(bindingAnnotation(declaredIn, guard.name));
  const alias = 'deferred' in guard && guard.deferred?.test.kind === 'tag';
  if (!arms && !alias) return;
  let lookup = source.scope ?? atUse;
  while (lookup.parent && lookup.node && !containsNode(lookup.node, source.write))
    lookup = lookup.parent;
  const rhs = unwrapWriteTarget(source.rhs, false);
  const isDeclaredArm = (type: SyntaxNode, at: LexicalScope) => {
    // File facts are checked by declaration identity after import linking.
    // Synthetic bindings require proof in the current file.
    if (region?.aliases || alias) return true;
    const name = canonicalTypeScriptName(type.text);
    return (
      arms.includes(name) &&
      bindingOwner(at, name, escapedNames) === bindingOwner(declaredIn, name, escapedNames)
    );
  };
  if (rhs?.type === 'new_expression' && source.kind === 'assignment')
    return assignedConstruction(rhs, lookup, isDeclaredArm);
  if (!rhs) return;
  const resolve = rhs.type === 'identifier' ? assignedIdentifierType : projectAssignment;
  return resolve(
    rhs,
    lookup,
    source.kind,
    writesByOwner,
    escapedNames,
    isDeclaredArm,
    region?.aliases,
  );
}

function assignedConstruction(
  value: SyntaxNode,
  scope: LexicalScope,
  accept: (type: SyntaxNode, at: LexicalScope) => boolean,
) {
  const type = value.childForFieldName('constructor');
  if (type?.type === 'identifier' && accept(type, scope)) return { type, scope, constructor: true };
  if (
    type?.type === 'member_expression' &&
    !type.hasError &&
    type.endIndex - type.startIndex <= 4096 &&
    accept(type, scope)
  ) {
    const qualified = qualifiedHeritageName(type);
    if (qualified) return { type, qualified, scope, constructor: true };
  }
  return null;
}

// Keep a const copy at its initializer. A later write to the original cannot
// change that value, and a mutable copy cannot stand in for its initializer.
function assignedBindingSource(
  rhs: SyntaxNode,
  lookup: LexicalScope,
  bindings: ReturnType<typeof indexBindingWrites>,
  escaped: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
  aliases?: GuardAliases,
) {
  let name = canonicalTypeScriptName(rhs.text);
  let owner = bindingOwner(lookup, name, escaped);
  if (!owner) return;
  let remaining = MAX_TESTS_PER_RECEIVER;
  let alias = aliases?.get(owner)?.get(name);
  while (alias?.node.type === 'identifier' && !alias.key) {
    if (--remaining < 0 || alias.node.endIndex > rhs.startIndex || bindings.get(owner)?.has(name))
      return null;
    rhs = alias.node;
    lookup = alias.scope;
    name = canonicalTypeScriptName(rhs.text);
    owner = bindingOwner(lookup, name, escaped);
    if (!owner) return null;
    alias = aliases?.get(owner)?.get(name);
  }
  const writes = bindings.get(owner)?.get(name);
  if (writes && !aliases) return;
  const type = bindingAnnotation(owner, name);
  if (writes && !stableAssignmentInput(rhs, owner, writes, type, escaped)) return null;
  return { owner, name, type };
}

function stableAssignmentInput(
  rhs: SyntaxNode,
  owner: LexicalScope,
  writes: Map<LexicalScope, SyntaxNode[]>,
  type: SyntaxNode | undefined,
  escaped: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
) {
  if (!type || !namedReceiverArm(type, true) || writes.size !== 1) return false;
  const local = writes.get(owner);
  if (!local) return false;
  const prior = latestWrite(local, rhs);
  if (!prior) return true;
  // Both annotations and the write itself must refer to the same lexical body.
  if (
    prior.type !== 'assignment_expression' ||
    prior.parent?.parent?.id !== owner.node?.childForFieldName('body')?.id ||
    !reachesUse(prior, rhs)
  )
    return false;
  const value = unwrapWriteTarget(prior.childForFieldName('right'), false);
  if (!isValueIdentifier(value)) return false;
  const name = canonicalTypeScriptName(value.text);
  return (
    bindingOwner(owner, name, escaped) === owner &&
    bindingAnnotation(owner, name)?.text === type.text
  );
}

function assertedOperand(node: SyntaxNode) {
  if (node.endIndex - node.startIndex > 4096 || node.hasError) return;
  let suffix = '';
  if (node.type === 'member_expression') {
    const object = node.childForFieldName('object');
    const tail = assertionTypeTail(object);
    if (!object || !tail) return;
    suffix = '.' + canonicalTypeScriptName(tail.text);
    node = object;
  }
  if (node.type === 'satisfies_expression' || node.type === 'non_null_expression')
    return { value: node.firstNamedChild };
  const angle = node.type === 'type_assertion';
  if (!angle && node.type !== 'as_expression') return;
  const type = angle ? node.firstNamedChild?.firstNamedChild : node.lastNamedChild;
  if (type?.type !== 'nested_type_identifier') return;
  const name = qualifiedHeritageName(type);
  if (name)
    return { value: angle ? node.lastNamedChild : node.firstNamedChild, name: name + suffix };
}

// An assertion can replace or erase the declared type. Retain an unchanged
// qualified name only after checking both the value and its lexical binding.
function projectAssignment(...input: Parameters<typeof assignedIdentifierType>) {
  const [rhs, scope, kind, writes, escaped, accept, aliases] = input;
  if (!aliases || kind !== 'assignment') return;
  const assertion = assertedOperand(rhs);
  if (!assertion) return;
  const value = unwrapWriteTarget(assertion.value, false);
  if (value?.type !== 'new_expression' && value?.type !== 'identifier') return null;
  const sourceKind = rhs.type === 'non_null_expression' ? 'non-null' : kind;
  const source =
    value.type === 'new_expression'
      ? assignedConstruction(value, scope, accept)
      : assignedIdentifierType(value, scope, sourceKind, writes, escaped, accept, aliases);
  const name = assertion.name;
  if (!name) return source;
  if (!source || qualifiedHeritageName(source.type) !== name) return null;
  const root = name.slice(0, name.indexOf('.'));
  return bindingOwner(source.scope, root, escaped) === bindingOwner(scope, root, escaped)
    ? source
    : null;
}

function assignedIdentifierType(
  rhs: SyntaxNode,
  lookup: LexicalScope,
  kind: 'iteration' | 'assignment' | 'non-null',
  writesByOwner: ReturnType<typeof indexBindingWrites>,
  escapedNames: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
  isDeclaredArm: (type: SyntaxNode, at: LexicalScope) => boolean,
  aliases?: GuardAliases,
) {
  const source = assignedBindingSource(
    rhs,
    lookup,
    writesByOwner,
    escapedNames,
    kind === 'iteration' ? undefined : aliases,
  );
  if (source === null) return null;
  if (!source) return;
  const { owner, name } = source;
  let type = source.type;
  if (kind === 'non-null' && type?.type === 'union_type') {
    const arms = namedUnion(type, false, 'skip', true);
    if (arms?.length !== 1) return null;
    return { type, qualified: arms[0], scope: owner, constructor: false };
  }
  const value = !type && kind !== 'iteration' ? aliases?.get(owner)?.get(name)?.node : undefined;
  if (value?.type === 'new_expression') return assignedConstruction(value, owner, isDeclaredArm);
  if (kind === 'iteration') {
    if (type?.type !== 'array_type') return undefined;
    type = type.firstNamedChild ?? undefined;
  }
  if (type && namedReceiverArm(type, !!aliases) && isDeclaredArm(type, owner))
    return { type, scope: owner, constructor: false };
  return undefined;
}

type GuardDeclarations = {
  aliases: GuardAliases;
  parameters: ReadonlyMap<LexicalScope, ReadonlyMap<string, ParameterRegion>>;
  classes: ReadonlyMap<LexicalScope, ReadonlyMap<string, SyntaxNode>>;
};

type GuardChecks = GuardDeclarations & {
  facts?: ReceiverGuards;
  unions: Map<number, boolean>;
  plainClasses?: Map<number, boolean>;
};

function plainGuardClass(node: SyntaxNode | undefined, checks: GuardChecks) {
  if (!node) return false;
  checks.plainClasses ??= new Map();
  const known = checks.plainClasses.get(node.id);
  if (known !== undefined) return known;
  // A computed static member can implement a custom Symbol.hasInstance predicate.
  const plain =
    plainResultOwner(node) &&
    !node
      .childForFieldName('body')
      ?.namedChildren.some(
        (member) =>
          (member.childForFieldName('name') ?? member.childForFieldName('property'))?.type ===
            'computed_property_name' && hasMethodModifier(member, 'static'),
      );
  checks.plainClasses.set(node.id, plain);
  return plain;
}

function remainingGuardTypes(
  guard: InstanceofGuard,
  owner: LexicalScope,
  escapedNames: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
  checks: GuardChecks,
): string | undefined {
  const { name, type, scope } = guard;
  const parameter = checks.parameters.get(owner)?.get(name);
  // A default can remove undefined. Subtract a tested class only when the
  // default names an arm and neither local class can inherit from the other.
  const arms =
    parameter?.defaultConstructor &&
    !parameter.writeScopes &&
    parameter.arms.length === 2 &&
    parameter.arms.includes(parameter.defaultConstructor) &&
    parameter.arms.every((arm) => {
      const home = bindingOwner(owner, arm, escapedNames);
      return home && plainGuardClass(checks.classes.get(home)?.get(arm), checks);
    })
      ? parameter.arms
      : namedUnion(bindingAnnotation(owner, name));
  const excluded = canonicalTypeScriptName(type.text);
  if (
    !arms?.includes(excluded) ||
    bindingOwner(scope, excluded, escapedNames) !== bindingOwner(owner, excluded, escapedNames)
  )
    return;
  const firstTests = guard.chain?.get(name);
  return arms
    .filter((arm) => {
      if (arm === excluded) return false;
      const first = firstTests?.get(arm);
      return (
        !first ||
        first.type.startIndex >= type.startIndex ||
        bindingOwner(first.scope, arm, escapedNames) !== bindingOwner(owner, arm, escapedNames)
      );
    })
    .join(' | ');
}

/** Track same-scope const aliases without following chains at each use.
 * A copied function is looked up at its initializer, even under a later shadow. */
function resultAliasCollector(
  filePath: string,
  facts: GenericResults,
  explicit?: ReceiverFacts['explicitCallTypes'],
) {
  if (!facts.calls && !explicit) return;
  const calls = facts.calls ?? {};
  let changes: ReturnType<typeof indexBindingWrites> | undefined;
  // The lexical pass sees grouped initializers and inline signatures that
  // the assignment query cannot express. Never carry a result past a write.
  function specialized(entry: LocatedNode, value: SyntaxNode, writes: readonly BindingWrite[]) {
    if (!explicit) return;
    const root = unwrapWriteTarget(value, false);
    const awaited = root?.type === 'await_expression';
    const call = awaited
      ? unwrapWriteTarget(root.namedChildren.find((child) => !child.isExtra) ?? null, false)
      : root;
    if (call?.type !== 'call_expression') return;
    const key = rangeKey(rangeOf(call));
    const supplied = explicit[key];
    if (!supplied || supplied === true || calls[key]) return;
    const { node, scope } = entry;
    const name = node.childForFieldName('name');
    if (name?.type !== 'identifier' || node.childForFieldName('type')) return;
    const local = canonicalTypeScriptName(name.text);
    const kind = node.parent?.childForFieldName('kind')?.type;
    if (kind === 'let') {
      changes ??= indexBindingWrites(writes);
      if (changes.get(scope)?.has(local)) return;
    } else if (kind !== 'const') return;
    const types = supplied.includes('')
      ? call
          .childForFieldName('type_arguments')
          ?.namedChildren.filter((type) => !type.isExtra)
          .map((type, i) => supplied[i] || resultTypeArgument(type))
      : undefined;
    facts.calls = calls;
    calls[key] = {
      local,
      awaited,
      types: types ?? [...supplied],
      scope: makeScopeId({ filePath, range: scope.anchor.range, kind: scope.kind }),
    };
  }
  type Origin = GenericInput | SyntaxNode;
  const names = new Map<LexicalScope, Map<string, Origin>>();
  const snapshots = new Map<number, GenericInput>();
  let members: Map<number, Map<string, SyntaxNode | null>> | undefined;

  // A wide inline parameter may supply many arguments. Read its syntax once
  // per file, and release the nodes with this collector.
  function objectTypeMember(shape: SyntaxNode, key: string) {
    let byName = members?.get(shape.id);
    if (!byName) {
      byName = new Map();
      for (const member of shape.namedChildren) {
        if (member.type !== 'property_signature' && member.type !== 'method_signature') continue;
        const name = member.childForFieldName('name');
        if (!name) continue;
        const property = canonicalTypeScriptName(name.text);
        byName.set(property, byName.has(property) ? null : member);
      }
      members ??= new Map();
      members.set(shape.id, byName);
    }
    return byName.get(key);
  }
  function propertyInput(
    scope: LexicalScope,
    path: string,
    escaped?: ReturnType<typeof indexEscapedNames>,
  ) {
    const [root, key] = path.split('.');
    const declared = bindingOwner(scope, root, escaped);
    const shape = declared && names.get(declared)?.get(root);
    if (!declared || !shape || !('type' in shape) || shape.type !== 'object_type') return;
    const property = objectTypeMember(shape, key);
    if (property?.type === 'property_signature') return { property, declared };
  }
  let hasAlias = false;
  function remember(scope: LexicalScope, name: string, source: Origin) {
    const local = names.get(scope) ?? new Map<string, Origin>();
    local.set(name, source);
    names.set(scope, local);
    if ('type' in source) hasAlias = true;
  }
  function annotation(type: SyntaxNode, scope: LexicalScope) {
    if (type.parent?.type !== 'type_annotation') return;
    const node = type.parent.parent;
    let name: SyntaxNode | null | undefined;
    if (node?.type === 'required_parameter' && node.parent?.parent?.id === scope.node?.id)
      name = node.childForFieldName('pattern');
    else if (node?.type === 'variable_declarator' && node.parent?.type === 'lexical_declaration')
      name = node.childForFieldName('name');
    if (name?.type === 'identifier') remember(scope, canonicalTypeScriptName(name.text), type);
  }
  const declaration = (node: SyntaxNode, scope: LexicalScope, value: SyntaxNode | null) => {
    if (value?.type !== 'call_expression' && value?.type !== 'identifier') return;
    const kind = node.parent?.childForFieldName('kind')?.type;
    if (
      node.childForFieldName('type') ||
      (kind !== 'const' && !(kind === 'let' && value.type === 'call_expression'))
    )
      return;
    const input =
      value.type === 'call_expression'
        ? calls[rangeKey(rangeOf(value))]
        : (snapshots.get(value.id) ??
          names.get(scope)?.get(canonicalTypeScriptName(value.text)) ??
          value);
    if (!input) return;
    const name = node.childForFieldName('name');
    if (name?.type !== 'identifier') return;
    const local = canonicalTypeScriptName(name.text);
    remember(scope, local, input);
    if (value.type === 'identifier' && !('type' in input)) {
      if (input.local) {
        input.aliases ??= [];
        input.aliases.push(local);
      } else hasAlias = true;
    }
  };
  function reference(node: SyntaxNode, scope: LexicalScope, byValue = false): TypeRef {
    return {
      rawName: canonicalTypeScriptName(node.text),
      declaredAtScope: makeScopeId({ filePath, range: scope.anchor.range, kind: scope.kind }),
      lookupPosition: rangeOf(node),
      lookupPurpose: byValue ? 'value' : 'type',
      source: byValue ? 'assignment-inferred' : 'annotation',
    };
  }
  function callee(
    input: GenericInput,
    source: Origin,
    owner: LexicalScope,
    node: SyntaxNode,
    scope: LexicalScope,
  ) {
    if (!('type' in source) || source.endIndex > node.startIndex) return;
    if (source.type === 'identifier') input.callee = reference(source, owner, true);
    if (source.type !== 'function_type' && source.type !== 'method_signature') return;
    const annotation = source.childForFieldName('return_type');
    const result =
      annotation?.type === 'type_annotation'
        ? annotation.namedChildren.find((child) => !child.isExtra)
        : annotation;
    if (result?.type !== 'type_identifier') return;
    const types = source.childForFieldName('type_parameters');
    if (types && !input.types) return;
    const name = canonicalTypeScriptName(result.text);
    const slot =
      types?.namedChildren
        .filter((p) => !p.isExtra)
        .findIndex(
          (p) => canonicalTypeScriptName(p.childForFieldName('name')?.text ?? '') === name,
        ) ?? -1;
    if (slot < 0) input.returned = reference(result, owner);
    else {
      const argument = node
        .childForFieldName('type_arguments')
        ?.namedChildren.filter((child) => !child.isExtra)[slot];
      if (argument?.type !== 'type_identifier') return;
      input.returned = reference(argument, scope);
    }
    facts.hasDeclaredResults = true;
  }
  function bindCallee(
    input: GenericInput,
    node: SyntaxNode,
    scope: LexicalScope,
    fn: SyntaxNode | null,
    escaped?: ReturnType<typeof indexEscapedNames>,
  ) {
    const member = fn?.type === 'member_expression';
    const target = member ? fn.childForFieldName('object') : fn;
    if (target?.type !== 'identifier') return;
    const name = canonicalTypeScriptName(target.text);
    const owner = bindingOwner(scope, name, escaped);
    const source = owner && names.get(owner)?.get(name);
    if (!owner || !source) return;
    if (!member) return callee(input, source, owner, node, scope);
    const key = fn.childForFieldName('property');
    if (!key || !('type' in source) || source.type !== 'object_type') return;
    const method = objectTypeMember(source, canonicalTypeScriptName(key.text));
    if (method?.type === 'method_signature') callee(input, method, owner, node, scope);
  }
  function applySnapshot(input: GenericInput, fact: GenericInput, dot: number) {
    if (dot >= 0) {
      if (input.rootGuards === null || fact.rootGuards === null) {
        input.rootGuards = null;
        return;
      }
      const prior = fact.rootGuards ?? [fact];
      const tests = input.rootGuards ? [...input.rootGuards, ...prior] : prior;
      input.rootGuards = tests.length <= MAX_TESTS_PER_RECEIVER ? tests : null;
      return;
    }
    if (input.narrowed === null || input.guarded || input.predicates) return;
    input.narrowed = fact.narrowed;
    input.guarded = fact.guarded;
    input.predicates = fact.predicates;
  }
  const use = (
    node: SyntaxNode,
    scope: LexicalScope,
    fn: SyntaxNode | null,
    escaped?: ReturnType<typeof indexEscapedNames>,
  ) => {
    if (!hasAlias) return;
    const input = calls[rangeKey(rangeOf(node))];
    if (!input) return;
    bindCallee(input, node, scope, fn, escaped);
    if (!input.binding || input.narrowed) return;
    const dot = input.binding.indexOf('.');
    if (snapshots.size) {
      const root = dot < 0 ? input.binding : input.binding.slice(0, dot);
      const at = bindingOwner(scope, root, escaped);
      const fact = at && names.get(at)?.get(root);
      if (fact && !('type' in fact) && !fact.local && !fact.receiver) {
        return applySnapshot(input, fact, dot);
      }
    }
    if (dot < 0) return;
    const member = propertyInput(scope, input.binding, escaped);
    const type = member?.property.childForFieldName('type')?.lastNamedChild;
    if (type?.type === 'type_identifier') input.narrowed = reference(type, member.declared);
  };
  return { annotation, declaration, use, calls, snapshots, propertyInput, specialized };
}

function emitNarrowedUse(
  filePath: string,
  out: CaptureMatch[],
  { node, receiver, input, snapshot }: InstanceofGuard['uses'][number],
  fact: NonNullable<ReturnType<typeof assignedReceiverType>> & { deferredLookup?: boolean },
  remaining?: string,
  tested: boolean | 'null' | 'undefined' = false,
) {
  const lookupScope = makeScopeId({
    filePath,
    range: fact.scope.anchor.range,
    kind: fact.scope.kind,
  });
  if (input) {
    input[tested ? 'guarded' : 'narrowed'] = {
      rawName: canonicalTypeScriptName(remaining ?? fact.type.text),
      declaredAtScope: lookupScope,
      lookupPurpose: fact.constructor ? 'value' : 'type',
      lookupPosition: fact.deferredLookup ? undefined : rangeOf(fact.type),
      source: 'assignment-inferred',
    };
    if (!snapshot || !tested || !input.guarded) return;
    const test: Guard['test'] = { kind: 'instanceof', type: input.guarded };
    if (tested !== true) test.whenPresent = tested;
    recordGuardedUse(snapshot, node, test);
    return;
  }
  // Anchor only the member expression, so the fact cannot leak to other
  // statements or become a new home for a lexical declaration. The
  // receiver range is strictly inside this scope and will not auto-hoist.
  out.push(
    { '@scope.block': syntheticCapture('@scope.block', node, '') },
    {
      '@type-binding.name': nodeToCapture('@type-binding.name', receiver),
      '@type-binding.type': remaining
        ? syntheticCapture('@type-binding.type', fact.type, remaining)
        : nodeToCapture('@type-binding.type', fact.type),
      '@type-binding.instanceof-narrow': syntheticCapture(
        '@type-binding.instanceof-narrow',
        receiver,
        '1',
      ),
      ...(fact.constructor && {
        '@type-binding.constructor': syntheticCapture('@type-binding.constructor', receiver, ''),
      }),
      ...(fact.deferredLookup && {
        '@type.lookup-deferred': syntheticCapture('@type.lookup-deferred', receiver, ''),
      }),
      '@type.lookup-scope': syntheticCapture('@type.lookup-scope', receiver, lookupScope),
    },
  );
}

function guardAnnotation(annotation: SyntaxNode | undefined, unions: Map<number, boolean>) {
  if (annotation?.type !== 'union_type') return annotation?.type === 'type_identifier';
  let supported = unions.get(annotation.id);
  if (supported === undefined) {
    supported = !!namedUnion(annotation, false, 'skip', true);
    unions.set(annotation.id, supported);
  }
  return supported;
}

// An inferred const can carry a predicate on the receiver or on a generic input.
// A tuple slot is invalid after either member changes.
function guardApplicability(
  guard: InstanceofGuard,
  owner: LexicalScope,
  writesByOwner: ReturnType<typeof indexBindingWrites>,
  checks: GuardChecks,
  escapedNames: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
) {
  if (
    guard.primitive &&
    guard.primitive.truth === undefined &&
    guard.type.type === 'undefined' &&
    bindingOwner(guard.scope, 'undefined', escapedNames)
  )
    return false;
  if (
    guard.compared?.some(
      ({ name, owner: original }) => bindingOwner(guard.scope, name, escapedNames) !== original,
    )
  )
    return false;
  const { deferred, name } = guard;
  if (deferred?.test.kind !== 'tag') return true;
  const tuple = deferred.test.tuple;
  if (tuple) return !writesByOwner.get(owner)?.has(tuple.name);
  // A copied identifier keeps its source annotation. The resolver verifies
  // its owner after imports are linked, using the copy's own guard and writes.
  const alias = checks.aliases.get(owner)?.get(name);
  if (
    alias?.node.type === 'identifier' &&
    !alias.key &&
    alias.node.endIndex <= guard.type.startIndex
  )
    return true;
  return name.includes('.') || guardAnnotation(bindingAnnotation(owner, name), checks.unions);
}

// A function can close over a namespace whose classes appear later in the
// same file. Keep source order for eager execution and local value shadows.
function deferredConstructor(
  guard: InstanceofGuard,
  fn: LexicalScope,
  escapedNames: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
) {
  if (
    guard.deferred ||
    guard.primitive ||
    guard.type.type !== 'member_expression' ||
    fn.kind !== 'Function' ||
    !fn.node ||
    fn.node.type === 'class_static_block' ||
    immediateInvocation(fn.node)
  )
    return false;
  const name = qualifiedHeritageName(guard.type)?.split('.', 1)[0];
  const owner = name && bindingOwner(guard.scope, name, escapedNames);
  return !!owner && functionOwner(owner) !== fn;
}

/** Imported aliases need the excluded constructor through link time.
 * Keep the use-site shadowing and write cutoff shared with other guards. */
function excludedConstructor(
  guard: InstanceofGuard,
  filePath: string,
  checks: GuardChecks,
  owner: LexicalScope,
  deferredLookup = false,
): InstanceofGuard['deferred'] {
  const { facts } = checks;
  // Destructured defaults acquire their union in remainingGuardTypes.
  // Other receivers can compare constructor identities after linking.
  if (
    !facts ||
    guard.primitive ||
    checks.parameters.get(owner)?.get(guard.name)?.defaultConstructor
  )
    return;
  const { type, scope } = guard;
  return {
    facts,
    negate: false,
    test: {
      kind: 'instanceof',
      type: {
        rawName: canonicalTypeScriptName(type.text),
        declaredAtScope: makeScopeId({ filePath, range: scope.anchor.range, kind: scope.kind }),
        lookupPosition: deferredLookup ? undefined : rangeOf(type),
        lookupPurpose: 'value',
        source: 'constructor-inferred',
      },
    },
  };
}

function receiverCutoff(
  guard: InstanceofGuard,
  direct: readonly SyntaxNode[],
  fields?: readonly SyntaxNode[],
  start?: number,
) {
  return Math.min(
    narrowingCutoff(guard, direct, start),
    fields ? narrowingCutoff(guard, fields, start) : Infinity,
  );
}

// A field clear is conclusive only when its own expression ends the arm.
// Match it against the selected binding's write index to exclude shadows.
function clearingWrite(branch: SyntaxNode, fields: readonly SyntaxNode[]) {
  const statement = branchTail(branch);
  if (statement?.type !== 'expression_statement') return;
  const write = fields[firstWriteIndex(fields, statement.startIndex)];
  if (write?.parent?.id !== statement.id) return;
  const value = clearedPropertyValue(write);
  if (value) return { statement, value };
}

function continuingGuard(
  path: NonNullable<ReturnType<typeof expressionBranch>>,
  oppositeEnd: number,
  fields?: readonly SyntaxNode[],
) {
  const clear = fields && clearingWrite(path.branch, fields);
  const effect = branchEffect(path);
  if (effect === 'written') return { definite: clear?.statement };
  if (path.opposite && oppositeEnd < path.opposite.endIndex) {
    const other = fields && clearingWrite(path.opposite, fields);
    if (other && (effect === 'prior' || clear?.value === other.value))
      return { definite: other.statement };
    return {};
  }
  if (effect === 'prior') return { terminal: !terminatesBranch(path.opposite ?? null) };
  if (effect === 'conditional') return { cleared: clear?.value };
  return {};
}

// A terminating branch cannot change the selected field on the continuing
// path. The next write to either the receiver or the field still cuts it off.
function guardedWriteBranch(
  guard: InstanceofGuard,
  cutoff: number,
  direct: readonly SyntaxNode[],
  fields?: readonly SyntaxNode[],
  from = guard.branchStart ?? guard.type.endIndex,
  incoming?: 'null' | 'undefined',
) {
  const root = direct[firstWriteIndex(direct, from)];
  const field = fields?.[firstWriteIndex(fields, from)];
  const write = !root || (field && field.startIndex < root.startIndex) ? field : root;
  const path = write && expressionBranch(write);
  // A write in the condition or a loop can invalidate even an earlier use.
  if (path?.statement.startIndex !== cutoff) return;
  const end = receiverCutoff(guard, direct, fields, path.statement.endIndex);
  const { opposite } = path;
  const oppositeEnd =
    opposite && !path.alternate
      ? receiverCutoff({ ...guard, consequence: opposite }, direct, fields, opposite.startIndex)
      : path.statement.endIndex;
  const stable =
    !guard.alternative && !guard.deferred && (!root || root.startIndex >= path.statement.endIndex);
  const { terminal, cleared, definite } = continuingGuard(
    path,
    oppositeEnd,
    stable ? fields : undefined,
  );
  return {
    ...path,
    write,
    terminal,
    end,
    oppositeEnd,
    incoming,
    cleared: incoming && incoming !== cleared ? undefined : cleared,
    definite,
  };
}

// Visit an ordered branch at most once per tested field. A write in a
// returning arm leaves the previous value available to the next branch.
// After a conditional clear, only a present value can still pass the test.
function guardedBranches(
  guard: InstanceofGuard,
  cutoff: number,
  direct: readonly SyntaxNode[],
  fields?: readonly SyntaxNode[],
) {
  let branch = guardedWriteBranch(guard, cutoff, direct, fields);
  if (!branch) return;
  const branches = [branch];
  while (branches.length < MAX_TESTS_PER_RECEIVER && (branch.terminal || branch.cleared)) {
    const start = branch.statement.endIndex;
    if (branch.end < start || branch.end >= guard.consequence.endIndex) break;
    const next = guardedWriteBranch(
      guard,
      branch.end,
      direct,
      fields,
      start,
      branch.cleared ?? branch.incoming,
    );
    if (!next) break;
    branches.push(next);
    branch = next;
  }
  // The newest branch at the call site carries every still-active condition.
  return branches.reverse();
}

function retainsGuard(use: SyntaxNode, path: NonNullable<ReturnType<typeof guardedWriteBranch>>) {
  if (use.startIndex < path.write.startIndex) return true;
  if (use.startIndex >= path.end) return false;
  if (path.opposite && containsNode(path.opposite, use)) return use.startIndex < path.oppositeEnd;
  return path.terminal && use.startIndex >= path.statement.endIndex;
}

// A conditional clear leaves only the tested instance on paths where
// the receiver is present. The declaration and the caller's strict-null
// mode decide that after all modules are linked.
function guardedAfterClear(
  { node, receiver, snapshot }: InstanceofGuard['uses'][number],
  path: NonNullable<ReturnType<typeof guardedWriteBranch>>,
) {
  const retained = retainsGuard(node, path);
  if (retained && !path.incoming) return true;
  if (!snapshot || receiver.type !== 'member_expression') return;
  if (!retained) {
    if (node.startIndex < path.statement.endIndex || node.startIndex >= path.end) return;
    if (path.definite) {
      recordClearedField(path.definite, receiver, node, snapshot);
      return;
    }
  }
  const cleared = retained ? path.incoming : path.cleared;
  if (!cleared) return;
  // A saved value retains this nullish arm until its own guarded read.
  if (node.type === 'variable_declarator' || node.childForFieldName('optional_chain'))
    return cleared;
  const key = guardUseKey(node);
  const checked = key && snapshot.optionalAccess?.[key];
  if (checked === true || checked === cleared) return cleared;
}

function emitInstanceofGuard(
  guard: InstanceofGuard,
  writesByOwner: ReturnType<typeof indexBindingWrites>,
  checks: GuardChecks,
  filePath: string,
  out: CaptureMatch[],
  escapedNames: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
) {
  if (!guard.uses.length) return;
  const { name, type, scope } = guard;
  const dot = name.indexOf('.');
  const root = dot < 0 ? name : name.slice(0, dot);
  const owner = bindingOwner(scope, root, escapedNames);
  if (!owner || !guardApplicability(guard, owner, writesByOwner, checks, escapedNames)) return;
  const functionScope = functionOwner(scope);
  const deferredLookup = deferredConstructor(guard, functionScope, escapedNames);
  let { deferred } = guard;
  let remaining: string | undefined;
  if (!deferred && guard.alternative) {
    remaining = remainingGuardTypes(guard, owner, escapedNames, checks);
    deferred = excludedConstructor(guard, filePath, checks, owner, deferredLookup);
    if (!deferred && !remaining) return;
  }
  const bindingWrites = writesByOwner.get(owner)?.get(root);
  const propertyWrites = dot < 0 ? undefined : writesByOwner.get(owner)?.get(name);
  if (guard.aliased && (bindingWrites || propertyWrites)) return;
  const directWrites = bindingWrites?.get(functionScope) ?? [];
  const fields = propertyWrites?.get(functionScope);
  const cutoff = receiverCutoff(guard, directWrites, fields);
  const branches =
    dot >= 0 && cutoff < guard.consequence.endIndex
      ? guardedBranches(guard, cutoff, directWrites, fields)
      : undefined;
  const guarded = {
    type,
    scope: guard.alternative ? owner : scope,
    constructor: !guard.alternative,
    deferredLookup,
  };
  function applyGuard(use: InstanceofGuard['uses'][number]) {
    if (guard.primitive && use.argument) {
      use.argument.values[use.argument.index] = { binding: name, ...guard.primitive };
      return;
    }
    // Property chains still use lexical bindings before call dispatch.
    if (!deferred || (remaining && !use.input && !guardedCall(use.node))) {
      emitNarrowedUse(filePath, out, use, guarded, remaining, !guard.alternative);
      return;
    }
    const negate = deferred.negate !== !!guard.alternative;
    if (use.input && deferred.test.kind === 'predicate' && !negate) {
      use.input.predicates ??= [];
      use.input.predicates.push(deferred.test);
    }
    // A generic argument and the call's own receiver can have different
    // guards. Key the argument by the same producer span as GenericResults.
    const producer =
      use.input && use.node.type === 'call_expression' && deferred.test.kind === 'instanceof'
        ? rangeKey(rangeOf(use.node))
        : undefined;
    recordGuardedUse(deferred.facts, use.node, deferred.test, negate, producer);
  }
  function applyUse(use: InstanceofGuard['uses'][number]) {
    if (bindingOwner(use.scope, root, escapedNames) !== owner) {
      if (use.input) delete use.input.narrowed;
      return;
    }
    if ((bindingWrites || dot >= 0) && functionOwner(use.scope) !== functionScope) return;
    // The checker preserves a guard across ordinary calls. A write in a
    // different function is not an assignment in this control-flow graph.
    if (use.node.startIndex < cutoff) return applyGuard(use);
    const path = branches?.find(({ statement }) => statement.startIndex <= use.node.startIndex);
    const present = path && guardedAfterClear(use, path);
    if (present === true) return applyGuard(use);
    if (present) return emitNarrowedUse(filePath, out, use, guarded, remaining, present);
    if (guard.primitive && use.argument) use.argument.beforeWrite = guard.primitive;
    const region = checks.parameters.get(owner)?.get(name);
    const linked =
      !guard.deferred &&
      !use.input &&
      region?.aliases &&
      region.arms.length &&
      guardedCall(use.node);
    applyWrite(use, linked ? region : undefined);
  }
  function applyWrite(use: InstanceofGuard['uses'][number], region?: ParameterRegion) {
    // The underlying parameter or constructor region owns assignments.
    // Several deferred predicates can apply to a single source expression.
    if (guard.primitive || dot >= 0) return;
    if (
      deferred &&
      deferred.test.kind !== 'instanceof' &&
      (deferred.test.kind !== 'tag' || bindingAnnotation(owner, name)?.type !== 'type_identifier')
    )
      return;
    const fact = assignedReceiverType(
      use.node,
      use.scope,
      directWrites,
      writesByOwner,
      escapedNames,
      guard,
      owner,
    );
    // A simple union arm proven at its declaration retains its exact
    // per-use binding. Qualified names and aliases require linked identities.
    if (!fact && region) {
      region.uses.push(use);
      return;
    }
    if (deferred) {
      if (fact !== undefined) recordUnionWrite(deferred.facts, use.node, fact, filePath);
      if (fact && use.input && deferred.test.kind === 'instanceof')
        emitNarrowedUse(filePath, out, use, fact);
      return;
    }
    if (fact) emitNarrowedUse(filePath, out, use, fact);
    else if (use.input && bindingAnnotation(owner, name)?.type === 'type_identifier')
      delete use.input.narrowed;
  }
  for (const use of guard.uses) applyUse(use);
}

/** Only a non-hoisted closure created after the final write can retain a
 * narrowing. A write in another execution scope disables that inference. */
function capturedWrite(
  scope: LexicalScope,
  owner: LexicalScope,
  region: ParameterRegion,
  writes?: Map<LexicalScope, SyntaxNode[]>,
) {
  if (region.initializer?.parent?.type === 'variable_declaration') return;
  const direct = writes?.get(owner);
  if (writes && (!direct || writes.size !== 1)) return;
  const last = direct?.at(-1) ?? region.initializer;
  if (last && capturesAfter(scope, owner, last)) return direct ?? [];
}

function capturesAfter(scope: LexicalScope, owner: LexicalScope, last: SyntaxNode) {
  for (let current = scope; current !== owner; ) {
    const fn = current.node;
    if (!fn || !current.parent || fn.startIndex < last.endIndex || fn.type.endsWith('_declaration'))
      return false;
    current = functionOwner(current.parent);
  }
  return true;
}

function visibleWrites(
  use: ParameterRegion['uses'][number],
  region: ParameterRegion,
  fn: LexicalScope,
  writes?: Map<LexicalScope, SyntaxNode[]>,
) {
  const execution = functionOwner(use.scope);
  const direct = writes?.get(execution);
  if (execution === fn) {
    if (!use.argument && region.invoked) return region.invoked.nodes;
    return direct ?? [];
  }
  if (!direct) return capturedWrite(execution, fn, region, writes);
  if (latestWrite(direct, use.node)) return direct;
}

function retainedTest(
  test: SyntaxNode,
  negate: boolean,
  name: string,
  owner: LexicalScope,
  aliases?: GuardAliases,
): ArgumentGuard | undefined {
  const names = bindingOwner(owner, name)?.names;
  function match(value: SyntaxNode | null) {
    let node = unwrapWriteTarget(value, false);
    if (!node) return;
    const inverted = node.childForFieldName('operator')?.type === '!';
    if (inverted) node = unwrapWriteTarget(node.childForFieldName('argument'), false);
    if (!node) return;
    const guard = primitiveGuard(node, negate !== inverted, names, owner, aliases);
    if (
      guard?.name === name &&
      (guard.type.type !== 'undefined' || !bindingOwner(owner, 'undefined'))
    )
      return guard.primitive;
  }
  const relation = test.childForFieldName('operator')?.type;
  if (relation === (negate ? '||' : '&&'))
    return match(test.childForFieldName('left')) ?? match(test.childForFieldName('right'));
  return match(test);
}

/** Logical assignment retains the left operand on its short-circuit path.
 * The same applies to a simple assignment on the right of ||, && or ??. */
function shortCircuitPaths(
  write: SyntaxNode,
  use: SyntaxNode,
  name: string,
  scope: LexicalScope,
  aliases?: GuardAliases,
): ArgumentPaths | undefined {
  const binary = logicalWrite(write);
  if (!binary) return;
  const { expression, test, operator } = binary;
  const { chain, parent } = logicalChain(expression, operator);
  const written = write.childForFieldName('right');
  if (!written) return;
  if (
    !reachesUse(chain, use) &&
    !(
      parent?.type === 'if_statement' &&
      unwrapWriteTarget(parent.childForFieldName('condition'), false)?.id === chain.id &&
      reachesUse(parent, use)
    )
  ) {
    if (
      parent?.type === 'binary_expression' &&
      parent.childForFieldName('operator')?.type === '&&' &&
      (reachesUse(parent, use) ||
        reachesUse(outerParenthesizedExpression(parent).parent ?? parent, use))
    )
      return { written };
    return;
  }
  if (operator === '??' || operator === '??=') {
    if (test.type !== 'identifier' || canonicalTypeScriptName(test.text) !== name) return;
    return { written, retained: { exclude: 'nullish' } };
  }
  const and = operator.startsWith('&&');
  const arm = parent?.childForFieldName(and ? 'alternative' : 'consequence');
  const retained = retainedTest(test, and, name, scope, aliases);
  if (
    chain.id === expression.id &&
    arm &&
    containsNode(arm, use) &&
    knownTruth(written, scope, aliases) === and
  )
    return { retained };
  return { written, retained };
}

function knownTruth(value: SyntaxNode, scope: LexicalScope, aliases?: GuardAliases) {
  if (value.type === 'undefined' && primitiveReference(value, scope, aliases) === 'undefined')
    return false;
  // A literal null is falsy. An unknown expression must keep both paths.
  const test = literalCondition(value);
  if (test !== undefined) return Boolean(test);
}

type ArgumentSource = Pick<
  ParameterRegion,
  'name' | 'scope' | 'consequence' | 'aliases' | 'writeScopes' | 'argumentType'
>;

function conditionalArgument(
  use: SyntaxNode,
  write: SyntaxNode,
  writes: readonly SyntaxNode[],
  region: ArgumentSource,
): ArgumentPaths | undefined {
  if (crossesLoopWrite(use, write, writes, region)) return;
  const path = argumentBranch(write);
  if (path) return joinedArgument(path, use, write, writes, region);
  const owner = region.writeScopes?.get(write.id) ?? region.scope;
  const paths = shortCircuitPaths(write, use, region.name, owner, region.aliases);
  if (!paths) return loopPaths(write, use, writes);
  const prior = latestWrite(writes, write);
  if (!prior) return paths;
  const before = priorArgument(prior, use, write, undefined, writes, region);
  if (before) return { ...paths, prior: before };
}

function joinedArgument(
  path: NonNullable<ReturnType<typeof argumentBranch>>,
  use: SyntaxNode,
  write: SyntaxNode,
  writes: readonly SyntaxNode[],
  region: ArgumentSource,
): ArgumentPaths | undefined {
  const { statement, alternate, branch, opposite } = path;
  const otherUse = opposite && containsNode(opposite, use);
  if (!otherUse && !reachesUse(statement, use))
    return nestedPaths(statement, use, write, !!region.argumentType, writes);
  const prior = latestWrite(writes, write);
  const condition = unwrapWriteTarget(statement.childForFieldName('condition'), false);
  if (!condition) return;
  const one = condition.type === 'true' || condition.type === 'false';
  const taken = (condition.type === 'true') !== alternate;
  const written = write.childForFieldName('right');
  if (!written) return;
  if (!otherUse && (one ? taken : terminatesBranch(opposite ?? null))) return { prior: written };
  const selected = priorArgument(prior, use, statement, opposite, writes, region);
  if (selected === null)
    return adjacentBranches(prior, statement, condition, written, writes, region);
  const fallback = otherUse || one || terminatesBranch(branch);
  let owner = region.writeScopes?.get(write.id) ?? region.scope;
  while (owner.parent && owner.node && !containsNode(owner.node, statement)) owner = owner.parent;
  const test =
    prior && containsNode(statement, prior)
      ? undefined
      : retainedTest(condition, !alternate, region.name, owner, region.aliases);
  return {
    prior: selected,
    written: fallback ? undefined : written,
    retained: test,
  };
}

/** Stop at the first executable statement. A missing proof is distinct from
 * reaching the block's start, where the enclosing if may guard this write. */
function priorSourceTest(statement: SyntaxNode, source: string, receiver?: string) {
  let remaining = MAX_TESTS_PER_RECEIVER;
  for (let prior = statement.previousNamedSibling; prior; prior = prior.previousNamedSibling) {
    if (--remaining < 0) return;
    if (prior.isExtra) continue;
    if (
      prior.type !== 'lexical_declaration' &&
      !(receiver && prior.type === 'variable_declaration')
    )
      return prior;
    remaining -= prior.namedChildCount;
    if (remaining < 0) return;
    if (!inertDeclaration(prior, source, receiver)) return prior;
  }
  return null;
}

function sourceGuard(value: SyntaxNode, scope: LexicalScope, before?: SyntaxNode) {
  const write = outerParenthesizedExpression(value).parent;
  if (write?.type !== 'assignment_expression' || write.parent?.type !== 'expression_statement')
    return;
  const name = canonicalTypeScriptName(value.text);
  const branch = before ? undefined : argumentBranch(write);
  const prior =
    branch?.branch.id === write.parent.id ? null : priorSourceTest(before ?? write.parent, name);
  const test = prior === null ? branch?.statement : prior;
  if (test?.type !== 'if_statement') return;
  if (
    prior &&
    (prior.childForFieldName('alternative') ||
      !terminatesBranch(prior.childForFieldName('consequence')))
  )
    return;
  const condition = unwrapWriteTarget(test.childForFieldName('condition'), false);
  if (condition) return retainedTest(condition, !!prior || !!branch?.alternate, name, scope);
}

function assignedReference(value: SyntaxNode, annotation: SyntaxNode, scope: LexicalScope) {
  const declaration = annotation.parent?.parent;
  if (declaration?.type === 'variable_declarator') {
    const initial = declaration.childForFieldName('value');
    if (!initial || initial.endIndex > value.startIndex) return;
    if (annotation.text === 'boolean' && (initial.type === 'true' || initial.type === 'false'))
      return initial.text;
    if (annotation.type === 'union_type' && primitiveInitializerType(initial))
      return argumentLiteral(initial) ?? undefined;
  }
  if (declaration?.type !== 'required_parameter') return;
  const known = sourceGuard(value, scope);
  if (annotation.text === 'boolean' && known?.truth !== undefined) return String(known.truth);
  const parts = namedUnion(annotation, true);
  if (
    !parts?.every((type) => /^(?:string|number|boolean|bigint|symbol|null|undefined)$/.test(type))
  )
    return;
  if (known?.truth || known?.exclude === 'nullish')
    return parts.filter((type) => type !== 'null' && type !== 'undefined').join('|');
  if (known) return;
  return parts.join('|');
}

function literalAssignment(
  rhs: SyntaxNode,
  region: ParameterRegion,
  escapedNames: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
  bindings: ReturnType<typeof indexBindingWrites>,
) {
  const value = unwrapWriteTarget(rhs, false);
  if (!value) return;
  if (isValueIdentifier(value)) {
    let declaration = outerParenthesizedExpression(rhs).parent;
    if (declaration?.type === 'ternary_expression')
      declaration = outerParenthesizedExpression(declaration).parent;
    const scope = declaration && region.writeScopes?.get(declaration.id);
    return primitiveReference(value, scope ?? region.scope, region.aliases, escapedNames, bindings);
  }
  if (value.type !== 'null' && !primitiveInitializerType(value)) return;
  return argumentLiteral(value);
}

function argumentPaths(
  region: ParameterRegion,
  use: SyntaxNode,
  direct: readonly SyntaxNode[],
): ArgumentPaths | undefined {
  const source = receiverWrite(use, direct, region);
  if (source?.kind === 'assignment' && source.rhs) {
    const logical = logicalWrite(source.write);
    if (logical)
      return { prior: source.rhs, retained: { truth: logical.operator.startsWith('&&') } };
    return assignedPaths(source.rhs);
  }
  const last = latestWrite(direct, use);
  if (!last) return;
  const paths = conditionalArgument(use, last, direct, region);
  if (!paths || paths.unreachable || paths.prior || !region.initializer) return paths;
  if (paths.earlier) return;
  const initial = receiverInitializer(region, use, direct);
  if (initial) return { ...paths, prior: initial.rhs };
}

function assignedArgument(
  region: ParameterRegion,
  use: ParameterRegion['uses'][number],
  escapedNames: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
  bindings: ReturnType<typeof indexBindingWrites>,
  direct?: readonly SyntaxNode[],
) {
  if (!use.argument || !region.argumentType) return;
  const { values, index } = use.argument;
  const arg = values[index];
  if (!arg || typeof arg === 'string' || !('binding' in arg)) return;
  const declared = { ...arg, union: region.argumentType };
  if (
    !direct ||
    arg.narrowed ||
    arg.exclude ||
    arg.truth !== undefined ||
    (!region.initializer && !latestWrite(direct, use.receiver))
  ) {
    values[index] = declared;
    return;
  }
  const paths = argumentPaths(region, use.receiver, direct);
  if (!paths) return;
  const assigned = paths.prior && literalAssignment(paths.prior, region, escapedNames, bindings);
  const branch = paths.written && literalAssignment(paths.written, region, escapedNames, bindings);
  if ((paths.prior && !assigned) || (paths.written && !branch)) return;
  const previous = paths.retained ?? (!assigned && branch ? use.argument.beforeWrite : undefined);
  values[index] = {
    ...declared,
    ...previous,
    assigned: assigned ?? undefined,
    branch: branch ?? undefined,
  };
}

function emitBranchWrite(
  region: ParameterRegion,
  owner: LexicalScope,
  writesByOwner: ReturnType<typeof indexBindingWrites>,
  filePath: string,
  out: CaptureMatch[],
  escapedNames: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
  facts?: ReceiverGuards,
): void {
  if (!region.uses.length) return;
  const fn = functionOwner(owner);
  const writes = writesByOwner.get(owner)?.get(region.name);
  if (!writes && !region.initializer && !region.argumentType) return;
  region.invoked = invokedReceiverWrites(writes, fn, facts);
  for (const use of region.uses) {
    if (bindingOwner(use.scope, region.name, escapedNames) !== owner) continue;
    const direct = visibleWrites(use, region, fn, writes);
    if (use.argument) {
      assignedArgument(region, use, escapedNames, writesByOwner, direct);
      continue;
    }
    if (!direct) continue;
    const fact = assignedReceiverType(
      use.node,
      use.scope,
      direct,
      writesByOwner,
      escapedNames,
      region,
      owner,
    );
    if (fact === undefined) continue;
    if (facts) recordUnionWrite(facts, use.node, fact, filePath);
    else if (fact) emitNarrowedUse(filePath, out, use, fact);
  }
}

/** Keep the original annotation until we know which arms are incompatible
 * with the assigned value. A synthetic binding here would erase the union. */
function recordUnionWrite(
  facts: ReceiverGuards,
  use: SyntaxNode,
  fact: ReturnType<typeof assignedReceiverType>,
  filePath: string,
) {
  const key = guardUseKey(use);
  if (!key) return;
  facts.assignments ??= {};
  facts.assignments[key] = fact
    ? {
        rawName: fact.qualified ?? canonicalTypeScriptName(fact.type.text),
        declaredAtScope: makeScopeId({
          filePath,
          range: fact.scope.anchor.range,
          kind: fact.scope.kind,
        }),
        lookupPosition: rangeOf(fact.type),
        construction: fact.constructor && fact.type.parent ? rangeOf(fact.type.parent) : undefined,
        lookupPurpose: fact.constructor ? 'value' : 'type',
        source: 'assignment-inferred',
      }
    : null;
}

function emitInstanceofNarrowings(
  guards: readonly InstanceofGuard[],
  declarations: GuardDeclarations,
  writes: readonly BindingWrite[],
  filePath: string,
  out: CaptureMatch[],
  escapedNames: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
  facts?: ReceiverGuards,
): void {
  const writesByOwner = indexBindingWrites(writes);
  if (guards.length) {
    const checks: GuardChecks = { ...declarations, unions: new Map(), facts };
    let fallbacks: Map<InstanceofGuard, InstanceofGuard | undefined> | undefined;
    function visibleGuard(guard: InstanceofGuard) {
      // Preorder lookup can miss a later hoist or an escaped shadow. Recheck
      // the condition's own scope now that all declarations are known.
      const alias = guard.aliased;
      if (alias && bindingOwner(alias.lookupScope, alias.name, escapedNames) !== guard.scope) {
        const outer = guard.outer;
        const prior = outer && fallbacks?.has(outer) ? fallbacks.get(outer) : outer;
        fallbacks ??= new Map();
        fallbacks.set(guard, prior);
        // Deferred tests already recorded enclosing evidence at each use.
        if (guard.deferred || !prior) return;
        return { ...prior, uses: guard.uses };
      }
      return guard;
    }
    for (const scheduled of guards) {
      const guard = visibleGuard(scheduled);
      if (guard) emitInstanceofGuard(guard, writesByOwner, checks, filePath, out, escapedNames);
    }
  }
  for (const [owner, regions] of declarations.parameters) {
    for (const region of regions.values()) {
      emitBranchWrite(region, owner, writesByOwner, filePath, out, escapedNames, facts);
    }
  }
}

function indexEscapedNames(scopes: Iterable<LexicalScope>) {
  const escapedNames = new Map<LexicalScope, Set<string>>();
  for (const scope of scopes) {
    for (const name of scope.names) {
      if (!name.includes('\\')) continue;
      let names = escapedNames.get(scope);
      if (!names) {
        names = new Set();
        escapedNames.set(scope, names);
      }
      names.add(canonicalTypeScriptName(name));
    }
  }
  return escapedNames;
}

function recordFirstTest(guard: InstanceofGuard, chain: InstanceofChain): void {
  guard.chain = chain;
  let tests = chain.get(guard.name);
  if (!tests) {
    tests = new Map();
    chain.set(guard.name, tests);
  }
  const type = canonicalTypeScriptName(guard.type.text);
  if (!tests.has(type)) tests.set(type, guard);
}

/** Observe narrowing events during the same tree walk as loader discovery. */
function registerUnionRegion(
  parameters: Map<LexicalScope, Map<string, ParameterRegion>>,
  annotation: SyntaxNode,
  region: Pick<
    ParameterRegion,
    'scope' | 'name' | 'consequence' | 'aliases' | 'initializer' | 'defaultConstructor'
  >,
  argumentNames?: ReadonlySet<string>,
) {
  const { name, scope, initializer } = region;
  const argument = argumentNames?.has(name);
  const assigned = !!region.aliases;
  const arms = namedUnion(annotation, false, argument ? undefined : 'skip', assigned);
  let argumentType: string[] | undefined;
  if (!arms && argument) {
    argumentType =
      annotation.type === 'type_identifier'
        ? [canonicalTypeScriptName(annotation.text)]
        : namedUnion(annotation, true);
  }
  const receiverArms =
    arms ?? (argument ? namedUnion(annotation, false, 'skip', assigned) : undefined);
  if (!receiverArms && !argumentType) return;
  const regions = parameters.get(scope) ?? new Map<string, ParameterRegion>();
  // Redeclaring a var (including a parameter) writes to the same binding.
  if (initializer?.parent?.type === 'variable_declaration' && regions.has(name)) return;
  regions.set(name, {
    ...region,
    arms: receiverArms ?? [],
    argumentType,
    uses: [],
  });
  parameters.set(scope, regions);
}

function mayHaveUnionType(annotation: SyntaxNode, includeAliases: boolean): boolean {
  return (
    (includeAliases && annotation.lastNamedChild?.type === 'type_identifier') ||
    annotation.text.includes('|')
  );
}

function memberDefaultConstructor(param: SyntaxNode, local: SyntaxNode) {
  if (param.childForFieldName('pattern')?.type === 'object_pattern')
    return newExprConstructorName(local.parent?.childForFieldName('right'));
}

function registerParameterUnions(
  node: SyntaxNode,
  scope: LexicalScope,
  parameters: Map<LexicalScope, Map<string, ParameterRegion>>,
  aliases?: GuardAliases,
  argumentNames?: ReadonlySet<string>,
) {
  const body = node.childForFieldName('body');
  if (!body) return;
  for (const param of node.childForFieldName('parameters')?.namedChildren ?? []) {
    const annotation = param.childForFieldName('type');
    if (!annotation) continue;
    const pattern =
      aliases &&
      annotation.lastNamedChild?.type === 'type_identifier' &&
      arrayParameterPattern(param.childForFieldName('pattern'));
    if (pattern) registerGuardAlias(aliases, scope, pattern, annotation.lastNamedChild);
    if (!mayHaveUnionType(annotation, !!argumentNames)) continue;
    for (const { local, type } of typedParameterElements(param)) {
      if (type.type !== 'union_type' && type.type !== 'type_identifier') continue;
      const name = canonicalTypeScriptName(local.text);
      const defaultConstructor = memberDefaultConstructor(param, local);
      registerUnionRegion(
        parameters,
        type,
        { scope, name, consequence: body, aliases, defaultConstructor },
        argumentNames,
      );
    }
  }
}

/** A switch break reaches the next statement. Only exclude a case if its
 * entire body exits, without an intervening conditional break. */
function switchExit(body: SyntaxNode): boolean {
  let statement = body;
  while (statement.type === 'statement_block') {
    const children = statement.namedChildren.filter((child) => !child.isExtra);
    if (children.length !== 1) return false;
    statement = children[0];
  }
  return (
    statement.type === 'return_statement' ||
    statement.type === 'throw_statement' ||
    statement.type === 'continue_statement'
  );
}

function guardedCall(node: SyntaxNode): boolean {
  let parent = node.parent;
  while (parent?.type === 'parenthesized_expression' || parent?.type === 'non_null_expression') {
    node = parent;
    parent = node.parent;
  }
  return parent?.type === 'call_expression' && parent.childForFieldName('function')?.id === node.id;
}

/** Replacing either slot can break the correlation without rebinding the pair. */
function recordTupleWrite(
  node: SyntaxNode,
  scope: LexicalScope,
  receiver: SyntaxNode,
  writes: WriteSite[],
) {
  const parent = node.parent;
  if (
    ((parent?.type === 'assignment_expression' ||
      parent?.type === 'augmented_assignment_expression') &&
      parent.childForFieldName('left')?.id === node.id) ||
    parent?.type === 'update_expression' ||
    (parent?.type === 'unary_expression' && parent.childForFieldName('operator')?.type === 'delete')
  )
    writes.push({ node: parent, scope, names: [receiver] });
}

function previousGuardTest(guard: InstanceofGuard) {
  const outer = guard.outer;
  if (!outer?.deferred) return;
  const test = guard.deferred?.test;
  const prior = outer.deferred.test;
  if (
    test?.kind === 'predicate' &&
    prior.kind === 'predicate' &&
    !guard.aliased &&
    !outer.aliased &&
    guard.deferred?.negate === outer.deferred.negate &&
    guard.alternative === outer.alternative &&
    test.name === prior.name &&
    test.assertion === prior.assertion &&
    test.scope === prior.scope &&
    test.argument === prior.argument
  )
    return outer.previousTest;
  return outer;
}

function collectGuardTests(
  guard: InstanceofGuard,
  node: SyntaxNode,
  scope: LexicalScope,
  receiver: SyntaxNode,
  input?: GenericInput,
) {
  if (guard.deferred && (guard.testDepth ?? 0) > MAX_TESTS_PER_RECEIVER) {
    if (input) input.narrowed = null;
    recordGuardedUse(guard.deferred.facts, node, null);
    return;
  }
  const use = { node, scope, receiver, input };
  for (let test: InstanceofGuard | undefined = guard; test; test = test.previousTest) {
    if (!test.checkReadonly) test.uses.push(use);
  }
}

function collectInputGuards(
  guard: InstanceofGuard,
  node: SyntaxNode,
  scope: LexicalScope,
  receiver: SyntaxNode,
  snapshot?: ReceiverGuards,
) {
  const inputs: NonNullable<GenericInput['rootGuards']> = [];
  let test: InstanceofGuard | undefined = guard;
  while (test) {
    if (inputs.length === MAX_TESTS_PER_RECEIVER) {
      if (snapshot) recordGuardedUse(snapshot, node, null);
      return null;
    }
    const input: (typeof inputs)[number] = {};
    if (test.checkReadonly) input.checkReadonly = true;
    inputs.push(input);
    test.uses.push({ node, scope, receiver, input, snapshot });
    test = test.deferred ? (test.previousTest ?? test.baseGuard) : test.outer;
  }
  return inputs;
}

/** A truthy optional access excludes null and undefined. It doesn't prove
 * the receiver itself truthy, e.g. ''.includes('') is true. */
function optionalAccessGuard(expression: SyntaxNode, names?: ReadonlySet<string>) {
  const member =
    expression.type === 'call_expression' ? expression.childForFieldName('function') : expression;
  if (!member?.childForFieldName('optional_chain')) return;
  const receiver = member.childForFieldName('object');
  if (receiver?.type !== 'identifier') return;
  const name = canonicalTypeScriptName(receiver.text);
  if (!names || names.has(name)) return { name, type: receiver, primitive: { exclude: 'nullish' } };
}

function scalarAnnotation(type: SyntaxNode | null | undefined) {
  if (
    type?.type === 'predefined_type' &&
    /^(?:string|number|boolean|bigint|symbol)$/.test(type.text)
  )
    return type.text;
}

/** A lone initializer may reset the source, e.g. const saved = (y = undefined). */
function resetStatement(write: SyntaxNode) {
  if (
    write.type !== 'assignment_expression' ||
    write.childForFieldName('left')?.type !== 'identifier'
  )
    return;
  const item = outerParenthesizedExpression(write).parent;
  if (item?.type === 'expression_statement') return item;
  if (
    item?.type === 'variable_declarator' &&
    item.childForFieldName('name')?.type === 'identifier' &&
    item.parent?.type === 'lexical_declaration' &&
    item.parent.namedChildCount === 1
  )
    return item.parent;
}

function copiedReset(
  value: SyntaxNode,
  annotation: SyntaxNode,
  scope: LexicalScope,
  writes: readonly SyntaxNode[] | undefined,
  escapedNames?: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
) {
  if (writes?.length !== 1) return;
  const [write] = writes;
  const reset = write.childForFieldName('right');
  if (
    reset?.type !== 'null' &&
    (reset?.type !== 'undefined' || bindingOwner(scope, 'undefined', escapedNames))
  )
    return;
  const copy = outerParenthesizedExpression(value).parent;
  if (copy?.type !== 'assignment_expression' || copy.parent?.type !== 'expression_statement')
    return;
  const name = canonicalTypeScriptName(value.text);
  const previous = priorSourceTest(copy.parent, name);
  const statement = resetStatement(write);
  if (!previous || !statement) return;
  const parts = namedUnion(annotation, true);
  if (!parts?.includes(reset.type)) return;
  if (previous.id === statement.id) return reset.type;

  // A one-sided reset joins the missing nullish arm back into a proven
  // non-null input. A boolean might have narrowed to a literal.
  if (
    previous.type !== 'if_statement' ||
    previous.childForFieldName('alternative') ||
    previous.childForFieldName('consequence')?.id !== statement.id ||
    !independentTest(previous.childForFieldName('condition'), name)
  )
    return;
  if (parts.length !== 2 || !parts.some((part) => /^(?:string|number|bigint|symbol)$/.test(part)))
    return;
  const prior = sourceGuard(value, scope, previous);
  if (prior?.truth || prior?.exclude === 'nullish') return parts.join('|');
}

/** A required primitive parameter, explicit annotation or preceding literal
 * const can prove that an optional chain did not short-circuit. */
function primitiveReference(
  value: SyntaxNode,
  scope: LexicalScope,
  aliases?: GuardAliases,
  escapedNames?: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
  bindings?: ReturnType<typeof indexBindingWrites>,
) {
  const name = canonicalTypeScriptName(value.text);
  const owner = bindingOwner(scope, name, escapedNames);
  if (!owner) return value.type === 'undefined' ? 'undefined' : undefined;
  const annotation = bindingAnnotation(owner, name);
  const declaration = annotation?.parent?.parent;
  if (declaration?.type === 'optional_parameter') return;
  const writes = bindings?.get(owner)?.get(name);
  if (annotation && bindings && !writes) {
    const input = assignedReference(value, annotation, scope);
    if (input) return input;
  }
  if (
    writes?.size === 1 &&
    declaration?.type === 'required_parameter' &&
    annotation?.type === 'union_type' &&
    owner === functionOwner(scope)
  ) {
    return copiedReset(value, annotation, scope, writes.get(owner), escapedNames);
  }
  const scalar = scalarAnnotation(annotation);
  if (scalar) return scalar;
  const initial = aliases?.get(owner)?.get(name)?.node;
  if (!initial || initial.endIndex > value.startIndex) return;
  if (initial.type === 'undefined' && bindingOwner(owner, 'undefined', escapedNames)) return;
  if (initial.type === 'undefined' || initial.type === 'null' || primitiveInitializerType(initial))
    return argumentLiteral(initial) ?? undefined;
}

type PrimitiveTerm = Pick<InstanceofGuard, 'name' | 'type' | 'compared'> & {
  primitive: ArgumentGuard;
};

function optionalDisjunction(
  expression: SyntaxNode,
  negate: boolean,
  names: ReadonlySet<string>,
  scope: LexicalScope,
  aliases?: GuardAliases,
) {
  function operand(field: string) {
    let node = unwrapWriteTarget(expression.childForFieldName(field), false);
    const inverted = node?.childForFieldName('operator')?.type === '!';
    if (inverted) node = unwrapWriteTarget(node?.childForFieldName('argument'), false);
    if (!node) return;
    const term = primitiveTerm(node, negate !== inverted, names, scope, aliases);
    const fact: ArgumentGuard | undefined = term?.primitive;
    if (fact?.truth || fact?.exclude === 'nullish') return term;
  }
  const first = operand('left');
  if (!first) return;
  const second = operand('right');
  if (first.name !== second?.name) return;
  const type = first.type.type === 'undefined' ? first.type : second.type;
  const compared =
    first.compared && second.compared
      ? first.compared.concat(second.compared)
      : (first.compared ?? second.compared);
  const primitive =
    first.primitive.truth && second.primitive.truth ? { truth: true } : { exclude: 'nullish' };
  return { name: first.name, type, compared, primitive };
}

function primitiveGuard(
  expression: SyntaxNode,
  negate: boolean,
  names: ReadonlySet<string> | undefined,
  scope: LexicalScope,
  aliases?: GuardAliases,
) {
  if (!names) return;
  if (expression.childForFieldName('operator')?.type === (negate ? '&&' : '||'))
    return optionalDisjunction(expression, negate, names, scope, aliases);
  return primitiveTerm(expression, negate, names, scope, aliases);
}

function primitiveTerm(
  expression: SyntaxNode,
  negate: boolean,
  names: ReadonlySet<string>,
  scope: LexicalScope,
  aliases?: GuardAliases,
): PrimitiveTerm | undefined {
  if (isValueIdentifier(expression)) {
    const name = canonicalTypeScriptName(expression.text);
    if (names.has(name)) return { name, type: expression, primitive: { truth: !negate } };
    return;
  }
  const operator = expression.childForFieldName('operator')?.type;
  if (!operator) return negate ? undefined : optionalAccessGuard(expression, names);
  if (!['==', '===', '!=', '!=='].includes(operator)) return;
  const left = unwrapWriteTarget(expression.childForFieldName('left'), false);
  const right = unwrapWriteTarget(expression.childForFieldName('right'), false);
  if (!left || !right) return;
  const exclude = operator.startsWith('!') !== negate;
  const loose = operator.length === 2;
  return (
    primitiveTest(left, right, loose, exclude, scope, aliases) ??
    primitiveTest(right, left, loose, exclude, scope, aliases)
  );
}

/** Only the immediate RHS of a true conjunction inherits the left identifier's truth. */
function testedComparator(value: SyntaxNode, owner: LexicalScope, name: string) {
  const comparison = outerParenthesizedExpression(value).parent;
  if (comparison?.type !== 'binary_expression') return false;
  const right = outerParenthesizedExpression(comparison);
  const conjunction = right.parent;
  if (
    conjunction?.childForFieldName('operator')?.type !== '&&' ||
    conjunction.childForFieldName('right')?.id !== right.id
  )
    return false;
  const left = unwrapWriteTarget(conjunction.childForFieldName('left'), false);
  if (left?.type !== 'identifier' || canonicalTypeScriptName(left.text) !== name) return false;
  const annotation = bindingAnnotation(owner, name);
  const parts = namedUnion(annotation, true);
  return (
    !!scalarAnnotation(annotation) ||
    parts?.every((part) => /^(?:string|number|boolean|bigint|symbol|null|undefined)$/.test(part))
  );
}

function parameterPropertyType(member: SyntaxNode, scope: LexicalScope) {
  const path = genericArgumentName(member);
  if (!path) return;
  const [root, key] = path.split('.');
  const owner = bindingOwner(scope, root);
  if (!owner || owner !== functionOwner(scope)) return;
  const shape = bindingAnnotation(owner, root);
  if (
    shape?.type !== 'object_type' ||
    shape.parent?.parent?.type !== 'required_parameter' ||
    shape.namedChildCount > MAX_TESTS_PER_RECEIVER
  )
    return;
  for (const property of shape.namedChildren) {
    if (property.type !== 'property_signature') continue;
    const name = property.childForFieldName('name');
    if (name?.type !== 'property_identifier' || canonicalTypeScriptName(name.text) !== key)
      continue;
    if (property.children.some((token) => token.type === '?')) return;
    return property.childForFieldName('type')?.lastNamedChild;
  }
}

/** A const can copy a required primitive field of an inline parameter.
 * Resolve the object at the initializer, even if the comparison occurs under a shadow. */
function scalarPropertyCopy(alias: GuardAlias | undefined, use: SyntaxNode) {
  if (!alias || alias.key || alias.node.endIndex > use.startIndex) return;
  const member = alias.node;
  if (member.type !== 'member_expression') return;
  return scalarAnnotation(parameterPropertyType(member, alias.scope));
}

function optionalComparison(
  value: SyntaxNode,
  type: SyntaxNode,
  loose: boolean,
  exclude: boolean,
  scope: LexicalScope,
  aliases?: GuardAliases,
) {
  const guard = optionalAccessGuard(value);
  if (!guard) return;
  // Short-circuiting produces undefined. A branch proves receiver presence
  // only if that result cannot satisfy the comparison.
  if (!isValueIdentifier(type)) {
    const known = type.type === 'null' ? 'null' : primitiveInitializerType(type);
    return known && provesPresence(known, exclude, loose) ? guard : undefined;
  }
  const name = canonicalTypeScriptName(type.text);
  const owner = bindingOwner(scope, name);
  const reference =
    primitiveReference(type, scope, aliases) ??
    scalarPropertyCopy(owner && aliases?.get(owner)?.get(name), type);
  const proven = reference
    ? provesPresence(reference, exclude, loose)
    : !exclude && owner && testedComparator(type, owner, name);
  if (proven) return { ...guard, compared: [{ name, owner }] };
}

function provesPresence(reference: string, exclude: boolean, loose: boolean) {
  if (reference === 'undefined') return exclude;
  if (reference === 'null') return exclude === loose;
  return !exclude;
}

function primitiveTest(
  value: SyntaxNode,
  type: SyntaxNode,
  loose: boolean,
  exclude: boolean,
  scope: LexicalScope,
  aliases?: GuardAliases,
) {
  if (isValueIdentifier(value)) {
    const primitive = comparedPrimitive(type, loose, exclude);
    if (primitive) return { name: canonicalTypeScriptName(value.text), type, primitive };
    return;
  }
  if (value.type !== 'unary_expression')
    return optionalComparison(value, type, loose, exclude, scope, aliases);
  if (type.type !== 'string' && type.type !== 'template_string') return;
  const literal = argumentLiteral(type);
  if (!literal) return;
  if (value.childForFieldName('operator')?.type !== 'typeof') return;
  const identifier = unwrapWriteTarget(value.childForFieldName('argument'), false);
  const primitive = literalValue(literal);
  if (
    isValueIdentifier(identifier) &&
    typeof primitive === 'string' &&
    /^(?:number|string|symbol|bigint|boolean|undefined)$/.test(primitive)
  )
    return {
      name: canonicalTypeScriptName(identifier.text),
      type,
      primitive: exclude ? { exclude: primitive } : { narrowed: primitive },
    };
}

function comparedPrimitive(
  type: SyntaxNode,
  loose: boolean,
  exclude: boolean,
): ArgumentGuard | undefined {
  if (type.type === 'null' || type.type === 'undefined') {
    const name = loose ? 'nullish' : type.type;
    return exclude ? { exclude: name } : { equalsNullish: name };
  }
  if (!primitiveInitializerType(type)) return;
  const literal = argumentLiteral(type);
  if (!literal) return;
  if (exclude) return { exclude: literal };
  return loose ? { narrowed: literal, looseEquality: true } : { narrowed: literal };
}

function booleanValue(retained?: ArgumentGuard) {
  if (!retained) return;
  if (retained.narrowed === 'true' || retained.exclude === 'false') return 'true';
  if (retained.narrowed === 'false' || retained.exclude === 'true') return 'false';
  return retained.truth?.toString();
}

function createInstanceofNarrowingCollector(
  filePath: string,
  facts?: ReceiverGuards,
  results?: ReturnType<typeof resultAliasCollector>,
  callArguments?: CallEvidence,
  argumentNames?: ReadonlySet<string>,
) {
  const resultCalls = results?.calls;
  const writes: WriteSite[] = [];
  const parameters = new Map<LexicalScope, Map<string, ParameterRegion>>();
  const guards: InstanceofGuard[] = [];
  const pending = new Map<number, InstanceofGuard[]>();
  const active: InstanceofGuard[] = [];
  const byName = new Map<string, InstanceofGuard>();
  const byArgument = new Map<string, InstanceofGuard>();
  const guardIndex = (guard: InstanceofGuard) => (guard.primitive ? byArgument : byName);
  const aliases: GuardAliases = new Map();
  let snapshots: (LocatedNode & { source: string; local: string })[] | undefined;
  function schedule(guard: InstanceofGuard, start = guard.consequence) {
    // An aliased condition preserves a property test only on a readonly path.
    if (guard.aliased && guard.name.includes('.')) {
      const member = results?.propertyInput(guard.scope, guard.name);
      if (!member) guard.checkReadonly = true;
      else if (!member.property.children.some((token) => token.type === 'readonly')) return;
    }
    guards.push(guard);
    const existing = pending.get(start.id);
    if (existing) existing.push(guard);
    else pending.set(start.id, [guard]);
  }
  function updateActiveGuards(node: SyntaxNode): void {
    while (active.length) {
      const guard = active.at(-1)!;
      if (node.startIndex < guard.consequence.endIndex) break;
      active.pop();
      const current = guardIndex(guard);
      if (guard.outer) current.set(guard.name, guard.outer);
      else current.delete(guard.name);
    }
    const begins = pending.size > 0 ? pending.get(node.id) : undefined;
    if (!begins) return;
    pending.delete(node.id);
    for (const guard of begins) {
      const current = guardIndex(guard);
      guard.outer = current.get(guard.name);
      guard.baseGuard = guard.outer?.deferred ? guard.outer.baseGuard : guard.outer;
      if (guard.deferred) {
        guard.previousTest = previousGuardTest(guard);
        guard.testDepth = (guard.previousTest?.testDepth ?? 0) + 1;
      }
      active.push(guard);
      current.set(guard.name, guard);
    }
  }
  function recordBranch(
    condition: SyntaxNode,
    scope: LexicalScope,
    consequence: SyntaxNode,
    negate: boolean,
    // A short-circuit test takes effect at the next operand, not at the
    // beginning of the expression containing both operands.
    branch: SyntaxNode | null = consequence,
    assertion = false,
  ) {
    if (!facts) return;
    const terms = [{ expression: condition, negate }];
    function expand(
      expression: SyntaxNode,
      operator: string | undefined,
      term: (typeof terms)[number],
    ) {
      if (operator === '!') {
        const argument = expression.childForFieldName('argument');
        if (argument) terms.push({ expression: argument, negate: !term.negate });
        return true;
      }
      if (operator === (term.negate ? '||' : '&&')) {
        // Only a true conjunction or a false disjunction proves both operands.
        const left = expression.childForFieldName('left');
        const right = expression.childForFieldName('right');
        if (right) terms.push({ expression: right, negate: term.negate });
        if (left) terms.push({ expression: left, negate: term.negate });
        return true;
      }
      return false;
    }
    function recordTest(
      expression: SyntaxNode,
      operator: string | undefined,
      term: (typeof terms)[number],
      start: SyntaxNode,
    ) {
      const conditionEnd = branch ? condition.endIndex : expression.endIndex;
      const alias = guardAlias(aliases, scope, expression);
      const source = alias && !alias.key ? alias.node : expression;
      const primitive = primitiveGuard(
        source,
        term.negate,
        argumentNames,
        alias?.scope ?? scope,
        aliases,
      );
      if (primitive) {
        schedule(
          {
            ...primitive,
            aliased: alias,
            consequence,
            scope: alias?.scope ?? scope,
            uses: [],
            branchStart: start.startIndex,
            conditionEnd,
          },
          start,
        );
      }
      const tested =
        alias && !alias.key && alias.node.childForFieldName('operator')?.type === 'instanceof';
      if (operator === 'instanceof' || tested) {
        const guard = tested
          ? readInstanceofGuard(alias.node, consequence, alias.scope)
          : readInstanceofGuard(expression, consequence, scope);
        if (guard)
          schedule(
            {
              ...guard,
              aliased: alias,
              alternative: term.negate,
              branchStart: start.startIndex,
              conditionEnd,
            },
            start,
          );
      } else {
        readUnionGuard(
          expression,
          scope,
          filePath,
          term.negate,
          aliases,
          (name, type, guard, origin, compared) => {
            if (assertion) {
              if (guard.test.kind !== 'predicate') return;
              guard.test.assertion = true;
            }
            schedule(
              {
                name,
                type,
                consequence,
                scope: origin?.scope ?? scope,
                aliased: origin,
                compared,
                uses: [],
                branchStart: start.startIndex,
                conditionEnd,
                deferred: { facts, ...guard },
              },
              start,
            );
          },
        );
      }
    }
    for (let term = terms.pop(); term; term = terms.pop()) {
      const expression = unwrapWriteTarget(term.expression, false);
      if (!expression) continue;
      const operator = expression.childForFieldName('operator')?.type;
      if (expand(expression, operator, term)) continue;
      const start = branch ?? terms.at(-1)?.expression;
      if (start) recordTest(expression, operator, term, start);
    }
  }
  function recordShortCircuit(node: SyntaxNode, scope: LexicalScope) {
    const op = node.childForFieldName('operator')?.type;
    if (op !== '&&' && op !== '||') return;
    // The outer walk already expands both operands of matching groups,
    // including negations like !(a || b) && c. Don't rescan each prefix.
    let parent = outerParenthesizedExpression(node).parent;
    let negate = op === '||';
    while (
      parent?.type === 'unary_expression' &&
      parent.childForFieldName('operator')?.type === '!'
    ) {
      negate = !negate;
      parent = outerParenthesizedExpression(parent).parent;
    }
    if (parent?.childForFieldName('operator')?.type === (negate ? '||' : '&&')) return;
    recordBranch(node, scope, node, op === '||', null);
  }
  function recordIfGuards(node: SyntaxNode, scope: LexicalScope): void {
    const condition = unwrapWriteTarget(node.childForFieldName('condition'), false);
    const consequence = node.childForFieldName('consequence');
    if (!condition || !consequence) return;
    const other = node.childForFieldName('alternative');
    const alternative = other?.type === 'else_clause' ? other.lastNamedChild : other;
    if (
      facts &&
      !alternative &&
      node.parent?.type === 'statement_block' &&
      terminatesBranch(consequence)
    ) {
      const next = nextStatement(node);
      if (next) recordBranch(condition, scope, node.parent, true, next);
    }
    const guard = readInstanceofGuard(condition, consequence, scope);
    if (!guard) {
      recordBranch(condition, scope, consequence, false);
      if (alternative) recordBranch(condition, scope, alternative, true);
      return;
    }
    schedule(guard);
    if (!alternative) return;
    const opposite: InstanceofGuard = {
      ...guard,
      consequence: alternative,
      alternative: true,
      uses: [],
    };
    // Direct else-if tests have no intervening receiver write or lexical declaration.
    // Keep only the first test of each constructor on each receiver in this chain.
    const outer = active.at(-1);
    if (
      !guard.deferred &&
      outer?.alternative &&
      !outer.deferred &&
      outer.consequence.id === node.id
    ) {
      const chain = outer.chain ?? new Map();
      if (!outer.chain) recordFirstTest(outer, chain);
      recordFirstTest(opposite, chain);
    }
    schedule(opposite);
  }
  function recordSwitchGuards(node: SyntaxNode, scope: LexicalScope, facts: ReceiverGuards) {
    const member = unwrapWriteTarget(node.childForFieldName('value'), false);
    if (!member) return;
    const alias = guardAlias(aliases, scope, member);
    if (
      member.type !== 'member_expression' &&
      member.type !== 'subscript_expression' &&
      member.type !== 'true' &&
      !alias?.key
    )
      return;
    const block = node.parent;
    const next = block?.type === 'statement_block' ? nextStatement(node) : null;
    let fallthrough = false;
    let groupStart = 0;
    const cases: InstanceofGuard[] = [];
    function recordCase(clause: SyntaxNode) {
      const result = tagTest(
        alias?.node ?? member,
        clause.childForFieldName('value'),
        false,
        alias?.key,
      );
      if (result) {
        const { name, type, test } = result;
        const guard: InstanceofGuard = {
          name,
          type,
          consequence: clause,
          scope: alias?.scope ?? scope,
          uses: [],
          aliased: alias,
          deferred: { facts, test, negate: false },
        };
        if (!fallthrough) schedule(guard);
        cases.push(guard);
      } else if (!fallthrough && clause.type === 'switch_default' && !clause.nextNamedSibling) {
        for (const guard of cases)
          schedule({ ...guard, consequence: clause, alternative: true, uses: [] });
      }
      const body = clause.childForFieldName('body');
      if (!body) return;
      const start = groupStart;
      groupStart = cases.length;
      // Empty case labels fall through to the first body. A write anywhere
      // in the switch may reach the continuation, so start the cutoff there.
      if (!block || !next || !switchExit(body)) return;
      for (let i = start; i < cases.length; i++) {
        schedule(
          {
            ...cases[i],
            consequence: block,
            alternative: true,
            branchStart: node.startIndex,
            uses: [],
          },
          next,
        );
      }
    }
    for (const clause of node.childForFieldName('body')?.namedChildren ?? []) {
      if (clause.isExtra) continue;
      if (member.type === 'true') {
        const condition = clause.childForFieldName('value');
        if (!fallthrough && condition) recordBranch(condition, scope, clause, false);
      } else recordCase(clause);
      fallthrough = !terminatesBranch(clause.lastNamedChild);
    }
  }
  function recordAssertion(node: SyntaxNode, scope: LexicalScope) {
    const first = node.firstNamedChild;
    const call = byName.size ? unwrapLiteral(first) : first;
    if (call?.type !== 'call_expression') return;
    if (!call.childForFieldName('arguments')?.namedChildCount) {
      // Only an unconditional call in this guard's own block can replace
      // a tested property. The original write still belongs to the closure.
      const write = byName.size ? immediatePropertyWrite(call) : undefined;
      if (
        write &&
        byName.get(writtenBindingName(write.node, write.target))?.consequence.id === node.parent?.id
      )
        writes.push({ node: write.node, scope, names: [write.target] });
      return;
    }
    if (first !== call) return;
    // Only a declared assertion signature can refine a later use.
    const block = node.parent;
    if (block?.type !== 'statement_block' && block?.type !== 'program') return;
    const next = nextStatement(node);
    if (next) recordBranch(call, scope, block, false, next, true);
  }
  function recordGuardDeclaration(node: SyntaxNode, scope: LexicalScope) {
    // A var initializer can overwrite an existing parameter or var.
    if (node.parent?.type === 'variable_declaration' && node.childForFieldName('value') !== null) {
      // The binding belongs to its function, but the initializer sees the
      // enclosing block, including any shadow of a parameter.
      const write = readWriteSite(node, scope, node.childForFieldName('name'));
      if (write) writes.push(write);
    }
    if (!facts) return;
    const kind = node.parent?.childForFieldName('kind')?.type;
    if (kind !== 'const' && kind !== 'let') return;
    const pattern = node.childForFieldName('name');
    const annotation = node.childForFieldName('type');
    if (annotation) {
      if (kind === 'const' && pattern?.type === 'array_pattern' && annotation.lastNamedChild)
        registerGuardAlias(aliases, scope, pattern, annotation.lastNamedChild);
      return;
    }
    const receiver = unwrapWriteTarget(node.childForFieldName('value'), false);
    if (kind === 'const' && pattern && receiver)
      registerGuardAlias(aliases, scope, pattern, guardKeyInitializer(receiver));
    if (pattern?.type === 'identifier' && receiver) recordSnapshot(node, scope, receiver, pattern);
  }
  function recordSnapshot(
    node: SyntaxNode,
    scope: LexicalScope,
    receiver: SyntaxNode,
    pattern: SyntaxNode,
  ) {
    if (receiver.type === 'member_expression') return recordSelectedUse(node, scope, receiver);
    if (receiver.type !== 'identifier') return;
    const source = canonicalTypeScriptName(receiver.text);
    const guard = byName.get(source);
    if (!guard && facts) unionAtReference(scope, source)?.uses.push({ node, scope, receiver });
    if (!guard && !snapshots) return;
    snapshots ??= [];
    snapshots.push({ node, scope, source, local: canonicalTypeScriptName(pattern.text) });
    if (!guard) return;
    // A copy infers the source type at initialization, before later writes to the source.
    const input: GenericInput = {};
    results?.snapshots.set(receiver.id, input);
    if (guard.outer) {
      input.rootGuards = collectInputGuards(guard, node, scope, receiver, facts);
      if (!results) return;
    }
    if (guard.deferred) collectGuardTests(guard, node, scope, receiver, input);
    else
      guard.uses.push({ node, scope, receiver, input, snapshot: guard.outer ? undefined : facts });
  }
  function copySnapshots(escaped: ReturnType<typeof indexEscapedNames>) {
    const uses = facts?.uses;
    if (!uses || !snapshots || snapshots.length < 2) return;
    const byScope = new Map<LexicalScope, Map<string, Guard[] | null>>();
    for (const { node, scope, source, local } of snapshots) {
      const owner = bindingOwner(scope, source, escaped);
      const previous = owner && byScope.get(owner)?.get(source);
      const key = positionOf(node);
      const tests = combineGuardTests(previous, uses[key]);
      if (tests === undefined) continue;
      uses[key] = tests;
      const names = byScope.get(scope) ?? new Map<string, Guard[] | null>();
      names.set(local, tests);
      byScope.set(scope, names);
    }
  }
  function recordGuardUse(
    guard: InstanceofGuard,
    node: SyntaxNode,
    scope: LexicalScope,
    receiver: SyntaxNode,
    input?: GenericInput,
  ) {
    // A failed constructor test can depend on earlier exclusions. The
    // synthetic scope alone only records the innermost positive test.
    if (facts && guard.outer && (input ? guard.alternative : guardedCall(node)))
      collectInputGuards(guard.outer, node, scope, receiver, facts);
    guard.uses.push({ node, scope, receiver, input });
  }
  function recordInputGuards(node: SyntaxNode, scope: LexicalScope, input: GenericInput) {
    if (!input.binding) return;
    let guard = byName.get(input.binding);
    const dot = input.binding.indexOf('.');
    const root = dot < 0 ? undefined : byName.get(input.binding.slice(0, dot));
    if (!guard && !root) return;
    const receiver = node.childForFieldName('arguments')?.namedChildren.find((n) => !n.isExtra);
    if (!receiver) return;
    if (root) input.rootGuards = collectInputGuards(root, node, scope, receiver);
    if (!guard) return;
    if (dot >= 0 && (guard.checkReadonly || guard.outer)) {
      input.readonlyGuard = collectInputGuards(guard, node, scope, receiver);
      return;
    }
    if (guard.deferred) {
      collectGuardTests(guard, node, scope, receiver, input);
      if (guard.deferred.test.kind === 'tag') input.narrowed = null;
      guard = guard.baseGuard;
    }
    if (!guard || guard.checkReadonly) return;
    if (!guard.aliased && !guard.alternative) input.narrowed = null;
    recordGuardUse(guard, node, scope, receiver, input);
  }
  function recordPrimitiveArguments(node: SyntaxNode, scope: LexicalScope) {
    const values = callArguments?.[rangeKey(rangeOf(node))];
    if (!values) return;
    let args: SyntaxNode[] | undefined;
    for (const [index, arg] of values.entries()) {
      if (!arg || typeof arg === 'string' || !('binding' in arg)) continue;
      const guard = byArgument.get(arg.binding);
      const region = unionAtReference(scope, arg.binding, undefined, true);
      if (!guard && !region) continue;
      args ??= tsJsCallArguments(node);
      if (!args[index]) continue;
      const use = { node, scope, receiver: args[index], argument: { values, index } };
      guard?.uses.push(use);
      region?.uses.push(use);
    }
  }
  function unionAtReference(
    scope: LexicalScope,
    name: string,
    member?: SyntaxNode,
    argument = false,
  ) {
    if (!parameters.size) return;
    const owner = bindingOwner(scope, name);
    const region = owner && parameters.get(owner)?.get(name);
    // A nullable union may supply both primitive argument facts and object receivers.
    if (argument ? !region?.argumentType : !region?.arms.length) return;
    if (region && facts && member && !guardedCall(member)) return;
    return region;
  }
  // A test of C.key also guards the same literal selector in C['key'].run().
  function recordSelectedUse(
    node: SyntaxNode,
    scope: LexicalScope,
    receiver: SyntaxNode | undefined | null,
  ) {
    if (
      !facts ||
      !receiver ||
      !byName.size ||
      (node.type !== 'variable_declarator' && !guardedCall(node))
    )
      return;
    const key = genericArgumentName(receiver);
    const selected = key && byName.get(key);
    if (selected && !selected.deferred && !selected.checkReadonly)
      collectInputGuards(selected, node, scope, receiver, facts);
  }

  function recordMemberUse(node: SyntaxNode, scope: LexicalScope) {
    if (!byName.size && !parameters.size) return;
    let receiver = unwrapWriteTarget(node.childForFieldName('object'), false);
    while (receiver?.type === 'non_null_expression')
      receiver = unwrapWriteTarget(receiver.firstNamedChild, false);
    if (receiver?.type !== 'identifier') return recordSelectedUse(node, scope, receiver);
    const name = canonicalTypeScriptName(receiver.text);
    let guard = byName.get(name);
    const test = guard?.deferred?.test;
    if (
      node.type === 'subscript_expression' &&
      test?.kind === 'tag' &&
      (test.key === '0' || test.key === '1')
    )
      recordTupleWrite(node, scope, receiver, writes);
    // Deferred tests only refine method calls. In a long conjunction
    // of property tests skip the whole chain for each ordinary read.
    let use = node;
    if (guard?.deferred && !guardedCall(node)) {
      if (
        node.type === 'subscript_expression' &&
        node.parent?.type === 'member_expression' &&
        guardedCall(node.parent)
      )
        use = node.parent;
      else guard = guard.baseGuard;
    }
    // A candidate predicate might resolve to an ordinary boolean function.
    // Retain enclosing evidence until the imported declaration is known.
    if (guard?.deferred) {
      collectGuardTests(guard, use, scope, receiver);
      guard = guard.baseGuard;
    }
    if (guard) return recordGuardUse(guard, node, scope, receiver);
    unionAtReference(scope, name, node)?.uses.push({ node, scope, receiver });
  }
  return {
    writes,
    annotate(scope: LexicalScope, name: string, annotation: SyntaxNode) {
      scope.variableAnnotations ??= new Map();
      scope.variableAnnotations.set(name, annotation);
      if (
        !facts ||
        !scope.node ||
        (annotation.type !== 'union_type' && annotation.type !== 'type_identifier')
      )
        return;
      const declaration = annotation.parent?.parent;
      if (declaration?.type === 'variable_declarator')
        registerUnionRegion(
          parameters,
          annotation,
          { scope, name, consequence: scope.node, aliases, initializer: declaration },
          argumentNames,
        );
    },
    observe(node: SyntaxNode, scope: LexicalScope): void {
      updateActiveGuards(node);
      if (FUNCTION_TYPES.has(node.type))
        return registerParameterUnions(node, scope, parameters, facts && aliases, argumentNames);
      switch (node.type) {
        case 'if_statement':
          return recordIfGuards(node, scope);
        case 'variable_declarator':
          return recordGuardDeclaration(node, scope);
        case 'member_expression':
        case 'subscript_expression':
          return recordMemberUse(node, scope);
        case 'call_expression': {
          if (byArgument.size || (argumentNames && parameters.size))
            recordPrimitiveArguments(node, scope);
          const input = byName.size && resultCalls?.[rangeKey(rangeOf(node))];
          if (input) recordInputGuards(node, scope, input);
          return;
        }
      }
      if (!facts) return;
      switch (node.type) {
        case 'ternary_expression':
          return recordIfGuards(node, scope);
        case 'binary_expression':
          return recordShortCircuit(node, scope);
        case 'switch_statement':
          return recordSwitchGuards(node, scope, facts);
        case 'expression_statement':
          return recordAssertion(node, scope);
        case 'while_statement': {
          const condition = node.childForFieldName('condition');
          const body = node.childForFieldName('body');
          if (condition && body) recordBranch(condition, scope, body, false);
        }
      }
    },
    emit(
      out: CaptureMatch[],
      classes: GuardDeclarations['classes'],
      escaped?: ReturnType<typeof indexEscapedNames>,
    ): void {
      if (!parameters.size && !guards.some((guard) => guard.uses.length > 0)) return;
      const escapedNames = escaped ?? new Map<LexicalScope, Set<string>>();
      const bindingWrites: BindingWrite[] = [];
      for (const { node, scope, names } of writes) {
        const executionScope = functionOwner(scope);
        for (const name of names) {
          const spelling = writtenBindingName(node, name);
          const dot = spelling.indexOf('.');
          const owner = bindingOwner(
            scope,
            dot < 0 ? spelling : spelling.slice(0, dot),
            escapedNames,
          );
          if (!owner) continue;
          bindingWrites.push({ node, scope: owner, name: spelling, executionScope });
          const region = parameters.get(owner)?.get(spelling);
          if (region) {
            region.writeScopes ??= new Map();
            region.writeScopes.set(node.id, scope);
          }
        }
      }
      emitInstanceofNarrowings(
        guards,
        { parameters, classes, aliases },
        bindingWrites,
        filePath,
        out,
        escapedNames,
        facts,
      );
      copySnapshots(escapedNames);
    },
  };
}

/** Immutable aliases read the wrapper at their declaration, even if it is reassigned later. */
function indexConstWrapperAliases(
  declarations: readonly LocatedNode[],
  moduleScope: LexicalScope,
  escaped: ReturnType<typeof indexEscapedNames> | undefined,
) {
  const aliases = new Map<LexicalScope, Map<string, number>>();
  for (const { node, scope } of declarations) {
    if (node.parent?.childForFieldName('kind')?.type !== 'const') continue;
    const name = node.childForFieldName('name');
    const value = unwrapWriteTarget(node.childForFieldName('value'));
    if (
      name?.type !== 'identifier' ||
      value?.type !== 'identifier' ||
      canonicalTypeScriptName(value.text) !== 'module'
    )
      continue;
    const owner = bindingOwner(scope, 'module', escaped);
    if (owner && owner !== moduleScope) continue;
    let local = aliases.get(scope);
    if (!local) {
      local = new Map();
      aliases.set(scope, local);
    }
    local.set(canonicalTypeScriptName(name.text), node.endIndex);
  }
  return aliases;
}

interface MutableObjectBinding {
  readonly declarations: number[];
  readonly origin: Capture;
  fresh?: Capture;
  loop?: Capture;
  shared: boolean;
}

/** A var redeclaration in a nested block still writes the same function-local
 * binding. Keep a single list of replacement positions for all its spellings. */
function indexMutableObjects(
  filePath: string,
  candidates: ReadonlyMap<string, number>,
  declarations: readonly LocatedNode[],
  out: CaptureMatch[],
  bodies: Map<number, boolean>,
): Map<string, Map<LexicalScope, MutableObjectBinding>> {
  const bindings = new Map<string, Map<LexicalScope, MutableObjectBinding>>();
  const parameters = new Map<LexicalScope, Set<string>>();
  if (!candidates.size) return bindings;
  for (const { node, scope } of declarations) {
    const name = node.childForFieldName('name');
    if (name?.type !== 'identifier') continue;
    const index = candidates.get(rangeKey(rangeOf(name)));
    if (index === undefined) continue;
    const spelling = canonicalTypeScriptName(name.text);
    let owners = bindings.get(spelling);
    if (!owners) {
      owners = new Map();
      bindings.set(spelling, owners);
    }
    let binding = owners.get(scope);
    if (!binding) {
      binding = {
        declarations: [],
        origin: out[index]['@declaration.name'],
        shared: !!out[index]['@declaration.var-owner'] && isParameter(scope, spelling, parameters),
      };
      owners.set(scope, binding);
    }
    // Both class static blocks and function bodies with parameter expressions
    // own their var names separately from the enclosing lexical environment.
    if (out[index]['@declaration.var-owner'] && scope.kind === 'Block') {
      out[index] = {
        ...out[index],
        '@declaration.var-owner': {
          ...out[index]['@declaration.var-owner'],
          text: makeScopeId({ filePath, range: scope.anchor.range, kind: scope.kind }),
        },
      };
    }
    recordObjectDeclaration(binding, out, index, node, bodies);
  }
  return bindings;
}

/**
 * The names bound by a destructured or rest parameter with a type annotation
 * (`{ value }: { value: Base }`, `...xs: Base[]`). A later assignment cannot
 * replace the declared type, even when the pattern needs a separate
 * projection to identify that type (#4483).
 */
function operandName(arg: Exclude<ArgumentEvidence, string>) {
  if ('binding' in arg) return arg.binding;
  if ('spread' in arg) return arg.spread;
}

function operandNames(argumentsByCall?: CallEvidence) {
  if (!argumentsByCall) return;
  let names: Set<string> | undefined;
  for (const key in argumentsByCall)
    for (const arg of argumentsByCall[key]) {
      if (!arg || typeof arg === 'string') continue;
      const name = operandName(arg);
      if (!name && !('deferredTemplate' in arg)) continue;
      names ??= new Set();
      if (name) names.add(name);
    }
  return names;
}

function opaqueParameterNames(
  parameters: SyntaxNode | null,
  operand?: (parameter: SyntaxNode, name: SyntaxNode) => void,
): Set<string> {
  const names = new Set<string>();
  for (const parameter of parameters?.namedChildren ?? []) {
    const assignment = parameter.type === 'assignment_pattern';
    const required = parameter.type === 'required_parameter';
    if (!assignment && !required && parameter.type !== 'optional_parameter') continue;
    const name = parameter.childForFieldName(assignment ? 'left' : 'pattern');
    if (isValueIdentifier(name)) {
      operand?.(parameter, name);
      continue;
    }
    if (parameter.childForFieldName('type') === null) continue;
    for (const name of boundNames(parameter)) names.add(canonicalTypeScriptName(name.text));
  }
  return names;
}

function isParameter(
  scope: LexicalScope,
  name: string,
  cache: Map<LexicalScope, Set<string>>,
): boolean {
  let names = cache.get(scope);
  if (!names) {
    names = new Set(
      scope.claims
        .filter((claim) => claim.isParameter)
        .map((claim) => canonicalTypeScriptName(claim.name)),
    );
    cache.set(scope, names);
  }
  return names.has(name);
}

function recordObjectDeclaration(
  binding: MutableObjectBinding,
  out: CaptureMatch[],
  index: number,
  node: SyntaxNode,
  bodies: Map<number, boolean>,
): void {
  const declaration = out[index];
  binding.declarations.push(index);
  const fresh = declaration['@declaration.fresh-object'];
  if (!fresh) {
    // A bare redeclaration does not assign undefined again.
    if (node.childForFieldName('value')) binding.shared = true;
    return;
  }
  if (!binding.fresh) binding.loop = declaration['@declaration.fresh-object-loop'];
  else binding.loop = undefined;
  binding.fresh = fresh;
  if (
    binding.declarations.length > 1 &&
    isDefinitePropertyBody(node.parent?.parent ?? null, bodies)
  ) {
    out.push({
      '@property-owner.declaration': binding.origin,
      '@property-owner.reset': syntheticCapture('@property-owner.reset', node, ''),
    });
  }
}

function finishMutableObject(binding: MutableObjectBinding, out: CaptureMatch[]): void {
  const fresh = binding.shared ? undefined : binding.fresh;
  const loop = binding.shared ? undefined : binding.loop;
  for (const index of binding.declarations) {
    const original = out[index];
    if (
      binding.declarations.length === 1 &&
      original['@declaration.fresh-object'] === fresh &&
      original['@declaration.fresh-object-loop'] === loop
    )
      continue;
    const declaration = { ...original };
    if (binding.declarations.length > 1)
      declaration['@declaration.property-owner-origin'] = binding.origin;
    if (fresh) declaration['@declaration.fresh-object'] = fresh;
    else delete declaration['@declaration.fresh-object'];
    if (loop) declaration['@declaration.fresh-object-loop'] = loop;
    else delete declaration['@declaration.fresh-object-loop'];
    out[index] = declaration;
  }
}

// Only expressions evaluated on every path to the next sibling can supply a
// replacement. A skipped arm (false) is different from an unknown one.
function writeEvaluationStep(parent: SyntaxNode, child: SyntaxNode) {
  switch (parent.type) {
    case 'ternary_expression':
    case 'binary_expression': {
      const op = choiceOperator(parent);
      if (!op || parent.childForFieldName(op === '?' ? 'condition' : 'left')?.id === child.id)
        return true;
      const selected = selectedOperand(parent);
      if (selected.id !== parent.id) return containsNode(child, selected);
      return;
    }
    case 'member_expression':
    case 'subscript_expression': {
      const receiver = parent.childForFieldName('object');
      if (receiver?.id === child.id) return true;
      // A primary receiver has no earlier optional link which can skip
      // evaluating this key, unlike a?.items[index].
      if (
        receiver &&
        parent.childForFieldName('index')?.id === child.id &&
        !parent.childForFieldName('optional_chain') &&
        ['array', 'object', 'string', 'identifier', 'this', 'parenthesized_expression'].includes(
          receiver.type,
        )
      )
        return true;
      return;
    }
    case 'call_expression':
      return parent.childForFieldName('function')?.id === child.id || undefined;
    case 'assignment_expression':
      return parent.childForFieldName('right')?.id === child.id || undefined;
    case 'pair':
    case 'object':
    case 'array':
    case 'computed_property_name':
    case 'spread_element':
    case 'template_substitution':
    case 'template_string':
    case 'unary_expression':
    case 'sequence_expression':
      return true;
  }
}

// Return the expression directly under its statement or its declarator.
// Null means dead code, undefined means the write is conditional.
export function embeddedMemberWrite(node: SyntaxNode) {
  let value = outerParenthesizedExpression(node);
  if (node.type !== 'assignment_expression') return value;
  for (let parent = value.parent; parent; parent = value.parent) {
    if (parent.type === 'return_statement' || parent.type === 'expression_statement') return value;
    if (parent.type === 'variable_declarator')
      return parent.childForFieldName('value')?.id === value.id ? parent : undefined;
    const active = writeEvaluationStep(parent, value);
    if (active !== true) return active === false ? null : undefined;
    value = outerParenthesizedExpression(parent);
  }
}

function propertyBody(scope: LexicalScope): LexicalScope {
  while (scope.kind === 'Block' && scope.parent) scope = scope.parent;
  return scope;
}

/** An alias may carry a write from a previous invocation. Only a definite
 * literal replacement kills the old allocation on every path to a later call. */
function recordMutableObjectWrite(
  out: CaptureMatch[],
  binding: MutableObjectBinding,
  node: SyntaxNode,
  sameBody: boolean,
  bodies: Map<number, boolean>,
  nestedWrites?: ReadonlySet<number>,
) {
  if (binding.shared) return;
  if (binding.loop?.text === 'receiver-guard') binding.loop = undefined;
  const left = unwrapWriteTarget(node.childForFieldName('left'));
  const value = propertyValueNode(node.childForFieldName('right') ?? undefined);
  if (
    node.type !== 'assignment_expression' ||
    left?.type !== 'identifier' ||
    (value?.type !== 'object' && value?.type !== 'array')
  ) {
    binding.shared = true;
    return;
  }
  binding.fresh ??= syntheticCapture('@declaration.fresh-object', value, 'var');
  // An inline store in an initializer may still target the previous object.
  const simple =
    sameBody &&
    binding.fresh.text === 'let' &&
    value.type === 'object' &&
    !nestedWrites?.has(value.id);
  const fields = simple ? literalBindings(value) : undefined;
  const statement = node.parent;
  if (
    sameBody &&
    statement?.type === 'expression_statement' &&
    isDefinitePropertyBody(statement.parent, bodies)
  ) {
    out.push({
      '@property-owner.declaration': binding.origin,
      // A plain literal installs its own registrations on the new receiver.
      '@property-owner.reset': syntheticCapture(
        '@property-owner.reset',
        fields?.size ? value : node,
        '',
      ),
    });
  }
  return fields;
}

export interface LocalImportFacts {
  readonly commonJsCalls?: ReturnedCallables['commonJsCalls'];
  /** Scope nodes declaring a type that shadows a standard promise wrapper. */
  readonly promiseShadows?: ReadonlyMap<number, ReadonlySet<string>>;
  readonly validRequireCalls: ReadonlyMap<number, ReadonlySet<string>>;
  /** First possible write to each module binding. A deferred write may run before any store. */
  readonly writtenModuleBindings?: ReadonlyMap<string, number>;
  readonly wrapperWrites: readonly {
    node: SyntaxNode;
    savedAt?: number;
    globalUndefined?: boolean;
  }[];
  /** Name ranges (`sourceRangeKey`) of the `var` declarations that redeclare
   *  a parameter of their own function (#4483). */
  readonly parameterRedeclarations: ReadonlySet<string>;
  /** Name ranges of writes whose declared type comes from a parameter pattern
   *  (#4483) or a lexical iteration binding. */
  readonly opaqueParameterWrites: ReadonlySet<string>;
  /** Repeated declarations writing a variable with an established type. */
  readonly varRedeclarations?: ReadonlySet<string>;
  readonly selectCallable?: CallableSelector;
  readonly callableAliases?: ReturnType<typeof localCallableAliases>;
  readonly indexedCalls?: IndexedCalls;
}

/** Keep the call (and its arguments) but withhold name-only dispatch on
 * values produced by runtime keys or by opaque calls. Bindings are lexical,
 * so another function's same-named receiver remains independent. */
function markDynamicReceiverUses(
  declarations: readonly LocatedNode[],
  writes: readonly WriteSite[],
  calls: readonly LocatedNode[],
  out: CaptureMatch[],
  escaped: ReturnType<typeof indexEscapedNames> | undefined,
  parameters: Map<LexicalScope, Set<string>>,
  {
    erased,
    changedMethods,
    receiverCopies,
    receiverCopy,
  }: {
    receiverCopies?: ReadonlyMap<number, LocatedNode>;
    receiverCopy: (copy: LocatedNode, call: LocatedNode) => boolean;
    erased?: Map<string, Set<LexicalScope>>;
    changedMethods?: LiteralReceivers<LexicalScope>['changedMethods'];
  },
) {
  if (!calls.length) return;
  const sources = new Map<string, Map<LexicalScope, number>>();
  function isDynamic(node: SyntaxNode, scope: LexicalScope) {
    const name = canonicalTypeScriptName(node.text);
    const owners = sources.get(name);
    const imports = erased?.get(name);
    if (!owners && !imports) return false;
    const owner = bindingOwner(scope, name, escaped);
    // A type-only import supplies no runtime object. A same-named local
    // still owns its value and can dispatch through a registered property.
    if (!owner && imports) {
      for (let at: LexicalScope | undefined = scope; at; at = at.parent)
        if (imports.has(at)) return true;
    }
    const start = owner && owners?.get(owner);
    return start !== undefined && (owner !== scope || start <= node.startIndex);
  }
  function needsOwner(node: SyntaxNode, scope: LexicalScope) {
    const member = propertyValueNode(node.childForFieldName('function') ?? undefined);
    const receiver = propertyValueNode(member?.childForFieldName('object') ?? undefined);
    if (!member || receiver?.type !== 'identifier') return false;
    if (isDynamic(receiver, scope)) return true;
    if (!changedMethods) return false;
    const name = canonicalTypeScriptName(receiver.text);
    const owners = changedMethods.get(name);
    if (!owners) return false;
    const owner = bindingOwner(scope, name, escaped);
    if (!owner) return false;
    const property = member.childForFieldName('property');
    const key = property
      ? canonicalTypeScriptName(property.text)
      : methodPropertyName(member.childForFieldName('index'));
    const times = owners.get(owner);
    if (!times) return false;
    const write = times.get(key);
    const local =
      owner === scope || (typeof write === 'object' && propertyBody(owner) === propertyBody(scope));
    const at = Math.min(
      literalWriteOffset(write, local ? node.startIndex : undefined),
      literalWriteOffset(times.get(undefined)),
    );
    return at !== Infinity && (owner !== scope || at <= node.startIndex);
  }
  function dynamicCallee(fn: SyntaxNode | null, scope: LexicalScope) {
    if (fn?.type === 'identifier') {
      const name = canonicalTypeScriptName(fn.text);
      const owner = bindingOwner(scope, name, escaped);
      return owner
        ? isParameter(owner, name, parameters) || isDynamic(fn, scope)
        : name === 'eval' || name === 'Proxy';
    }
    if (
      fn?.type === 'member_expression' &&
      fn.childForFieldName('property')?.text === 'get' &&
      fn.childForFieldName('object')?.text === 'Reflect'
    ) {
      const owner = bindingOwner(scope, 'Reflect', escaped);
      return !owner || isParameter(owner, 'Reflect', parameters);
    }
  }
  function dynamicValue(value: SyntaxNode | null, scope: LexicalScope) {
    for (let depth = 0; depth < 8; ++depth) {
      const current = propertyValueNode(value ?? undefined);
      if (!current) break;
      switch (current.type) {
        case 'identifier':
          return isDynamic(current, scope);
        case 'call_expression':
        case 'new_expression': {
          const fn = current.childForFieldName(
            current.type === 'call_expression' ? 'function' : 'constructor',
          );
          const resolved = dynamicCallee(fn, scope);
          if (resolved !== undefined) return resolved;
          value = fn;
          break;
        }
        case 'subscript_expression':
        case 'member_expression':
          if (
            current.type === 'subscript_expression' &&
            !methodPropertyName(current.childForFieldName('index'))
          )
            return true;
          value = current.childForFieldName('object');
          break;
        default:
          return false;
      }
    }
    return false;
  }
  function record(name: string, scope: LexicalScope, at: number) {
    const key = canonicalTypeScriptName(name);
    const owner = bindingOwner(scope, key, escaped);
    if (!owner) return;
    const entries = sources.get(key) ?? new Map();
    entries.set(owner, owner === scope ? Math.min(entries.get(owner) ?? at, at) : 0);
    sources.set(key, entries);
  }
  let next = 0;
  function recordWrites(before: number) {
    while (next < writes.length && writes[next].node.startIndex < before) {
      const { node, scope, names } = writes[next++];
      if (names.length === 1 && dynamicValue(node.childForFieldName('right'), scope))
        record(names[0].text, scope, node.endIndex);
    }
  }
  for (const { node, scope } of declarations) {
    recordWrites(node.startIndex);
    const name = node.childForFieldName('name');
    if (name?.type === 'identifier' && dynamicValue(node.childForFieldName('value'), scope))
      record(name.text, scope, node.endIndex);
  }
  recordWrites(Infinity);
  const dynamic = sources.size || erased || changedMethods;
  if (!dynamic && !receiverCopies) return;
  const affected = new Map<string, 'this' | 'unknown'>();
  for (const call of calls) {
    const { node, scope } = call;
    const copy = receiverCopies?.get(node.startIndex);
    if (copy && receiverCopy(copy, call)) affected.set(rangeKey(rangeOf(node)), 'this');
    else if (dynamic && needsOwner(node, scope)) affected.set(rangeKey(rangeOf(node)), 'unknown');
  }
  if (affected.size) resolveCurrentReceivers(out, affected);
}

// Refine only the dispatch receiver. The alias still owns its lexical
// reads and the reference keeps the call and member spans from source.
function resolveCurrentReceivers(
  out: CaptureMatch[],
  affected: ReadonlyMap<string, 'this' | 'unknown'>,
) {
  for (let i = 0; i < out.length; i++) {
    const match = out[i];
    const call = match['@reference.call.member'];
    const receiver = match['@reference.receiver'];
    if (!call || !receiver) continue;
    const owner = affected.get(rangeKey(call.range));
    if (owner === 'this')
      out[i] = { ...match, '@reference.receiver': { ...receiver, text: 'this' } };
    else if (owner === 'unknown')
      out[i] = {
        ...match,
        '@reference.property-owner': { ...receiver, name: '@reference.property-owner', text: '' },
      };
  }
}

function plainResultOwner(node: SyntaxNode | null | undefined, ownConstruction = false) {
  return (
    node?.type === 'class_declaration' &&
    !node.namedChildren.some(
      (child) =>
        (!ownConstruction && child.type === 'class_heritage') || child.type === 'decorator',
    ) &&
    !(node.parent?.type === 'export_statement' && node.parent.childForFieldName('decorator'))
  );
}

/** A const expression has a single implementation. An explicit variable
 * type would supply the public signature instead of the initializer. */
function constFunctionBinding(value: SyntaxNode, allowGenerator = false) {
  if (
    value.type !== 'arrow_function' &&
    value.type !== 'function_expression' &&
    !(allowGenerator && value.type === 'generator_function')
  )
    return;
  const declarator = value.parent;
  if (
    declarator?.type !== 'variable_declarator' ||
    declarator.parent?.childForFieldName('kind')?.type !== 'const' ||
    declarator.childForFieldName('type')
  )
    return;
  return declarator;
}

/** A sequence of zero-argument calls cannot reassign a local parameter.
 * Reject assignments, argument expressions, control flow and extra returns. */
function returnAfterCalls(fn: SyntaxNode) {
  const body = fn.childForFieldName('body');
  if (body?.type !== 'statement_block') return;
  let last = body.lastNamedChild;
  while (last?.isExtra) last = last.previousNamedSibling;
  if (last?.type !== 'return_statement') return;
  for (
    let statement = last.previousNamedSibling;
    statement;
    statement = statement.previousNamedSibling
  ) {
    if (
      statement.isExtra ||
      statement.type === 'empty_statement' ||
      statement.type === 'function_declaration'
    )
      continue;
    const call = statement.namedChildren.find((child) => !child.isExtra);
    if (
      statement.type !== 'expression_statement' ||
      call?.type !== 'call_expression' ||
      call.childForFieldName('function')?.type !== 'identifier' ||
      tsJsCallArguments(call).length
    )
      return;
  }
  const result = last.namedChildren.find((child) => !child.isExtra);
  return result && unwrapLiteral(result);
}

/** Rest creates a fresh array. Only a literal index or a simple binding
 * position can identify one of the actual arguments. */
function forwardedRestSlot(
  pattern: SyntaxNode,
  result: SyntaxNode,
  offset: number,
  slot: number | undefined,
) {
  const rest = pattern.namedChildren.find((child) => !child.isExtra);
  if (result.type === 'subscript_expression') {
    const object = unwrapLiteral(result.childForFieldName('object'));
    if (
      rest?.type !== 'identifier' ||
      object?.type !== 'identifier' ||
      canonicalTypeScriptName(object.text) !== canonicalTypeScriptName(rest.text)
    )
      return;
    const key = literalMethodName(result.childForFieldName('index'));
    const index = Number(key);
    if (isArrayElementIndex(index) && String(index) === key) return offset + index;
    return;
  }
  if (rest?.type === 'identifier') return slot;
  if (
    rest?.type !== 'array_pattern' ||
    rest.namedChildren.some((child) => !child.isExtra && child.type !== 'identifier')
  )
    return;
  const returned = canonicalTypeScriptName(result.text);
  for (const { local, path } of arrayBindings(rest)) {
    if (canonicalTypeScriptName(local.text) !== returned) continue;
    if (slot !== undefined) return;
    slot = offset + path[0];
  }
  return slot;
}

function wrapperResult(fn: SyntaxNode) {
  const result = directReturnValue(fn) ?? returnAfterCalls(fn);
  if (!result || fn.hasError || fn.children.some((c) => c.type === 'async' || c.type === '*'))
    return;
  return result;
}

/** A signature can lie about a value. Require the body to forward one actual argument. */
function forwardedParameter(fn: SyntaxNode, result: SyntaxNode) {
  if (result.type !== 'identifier' && result.type !== 'subscript_expression') return;
  const parameters = fn.childForFieldName('parameters');
  const returned = result.type === 'identifier' ? canonicalTypeScriptName(result.text) : undefined;
  let slot: number | undefined;
  let index = 0;
  for (const parameter of parameters?.namedChildren ?? [fn.childForFieldName('parameter')]) {
    const key = parameter?.childForFieldName('pattern') ?? parameter;
    if (!key || key.isExtra || key.type === 'this') continue;
    if (key.type === 'rest_pattern') return forwardedRestSlot(key, result, index, slot);
    if (key.type !== 'identifier' || parameter?.childForFieldName('value')) return;
    if (canonicalTypeScriptName(key.text) === returned) {
      if (slot !== undefined) return;
      slot = index;
    }
    index++;
  }
  return slot;
}

export function constFunctionResult(value: SyntaxNode) {
  const annotation = value.childForFieldName('return_type');
  if (!annotation || !constFunctionBinding(value)) return;
  const result = annotation.namedChildren.find((child) => !child.isExtra);
  if (!result || result.type === 'predefined_type') return;
  // An open signature needs call-site substitution. Its generic callback
  // result must keep the callable-flow evidence at every invocation.
  const parameters = value.childForFieldName('type_parameters');
  if (
    parameters &&
    (result.type !== 'type_identifier' ||
      parameters.namedChildren.some(
        (param) =>
          canonicalTypeScriptName(param.childForFieldName('name')?.text ?? '') ===
          canonicalTypeScriptName(result.text),
      ))
  )
    return;
  return result;
}

function methodConstruction(value: SyntaxNode | undefined) {
  const created = unwrapWriteTarget(value ?? null, false);
  if (created?.type !== 'new_expression') return;
  const name = newExprConstructorName(created);
  if (name) return { name, created };
}

function generatorFunction(node: SyntaxNode) {
  return node.type === 'generator_function_declaration' || node.type === 'generator_function';
}

function delegatedProducer(fn: SyntaxNode) {
  const body = fn.childForFieldName('body');
  if (body?.namedChildCount !== 1 || body.firstNamedChild?.type !== 'expression_statement') return;
  const id = emptyInvocation(directYieldValue(body.firstNamedChild, true) ?? null);
  if (id?.type === 'identifier') return canonicalTypeScriptName(id.text);
}

function yieldedConstructor(statement: SyntaxNode) {
  if (statement.type === 'return_statement') {
    const value = unwrapLiteral(statement.namedChildren.find((n) => !n.isExtra) ?? null);
    return methodConstruction(value ?? undefined);
  }
  const created = directYieldValue(statement);
  if (created?.type !== 'new_expression' || created.childForFieldName('arguments')?.namedChildCount)
    return;
  return methodConstruction(created);
}

type Construction = NonNullable<ReturnType<typeof methodConstruction>>;
type FactoryResult = Construction & {
  slot?: GeneratorRead;
  terminal?: Construction;
};

/** Each yield must agree. A final return can name an independent constructor.
 * Without a return only a guard or optional read can select the yielded value. */
function singleYieldConstructor(fn: SyntaxNode): FactoryResult | undefined {
  const statements = fn.childForFieldName('body')?.namedChildren.filter((node) => !node.isExtra);
  if (statements?.[0]?.type !== 'expression_statement') return;
  const first = yieldedConstructor(statements[0]);
  if (!first) return;
  for (let i = 1; i < statements.length; i++) {
    const statement = statements[i];
    const item = yieldedConstructor(statement);
    if (!item) return;
    const same = item.created.text === first.created.text;
    if (statement.type === 'return_statement') {
      if (
        i !== statements.length - 1 ||
        item.created.childForFieldName('arguments')?.namedChildCount
      )
        return;
      return same ? { ...first, slot: 'unchecked' } : { ...first, slot: 'yield', terminal: item };
    }
    if (!same) return;
  }
  return { ...first, slot: 'present' };
}

function yieldBinding(node: SyntaxNode, scope: string, slot: GeneratorRead) {
  return generatorResultKey(
    scope,
    node.children.some((token) => token.type === 'async'),
    slot,
  );
}

function returnedInstanceCall(method: SyntaxNode, direct: SyntaxNode) {
  if (
    direct.type !== 'call_expression' ||
    direct.childForFieldName('type_arguments') ||
    direct.childForFieldName('arguments')?.namedChildCount !== 0 ||
    method.childForFieldName('parameters')?.namedChildCount !== 0 ||
    method.childForFieldName('type_parameters')
  )
    return;
  const member = direct.childForFieldName('function');
  if (member?.childForFieldName('object')?.type === 'this') return { member };
}

function methodConstructor(method: SyntaxNode) {
  const direct = singleReturnExpression(method);
  if (direct) return methodConstruction(direct) ?? returnedInstanceCall(method, direct);
  const pair = returnAfterConst(method.childForFieldName('body'));
  if (!pair) return;
  const { local, initializer, returned } = pair;
  if (returned.type === 'identifier' && canonicalTypeScriptName(returned.text) === local) {
    const instance = methodConstruction(initializer);
    if (instance && instance.name !== local) return instance;
    return;
  }
  const value = unwrapWriteTarget(initializer, false);
  if (value?.type !== 'identifier') return;
  const result = methodConstruction(returned);
  return result?.name === local ? { ...result, name: canonicalTypeScriptName(value.text) } : result;
}

function valueTypeQuery(scope: LexicalScope, name: string) {
  const type = bindingAnnotation(scope, name);
  if (type?.type !== 'type_query' || type.parent?.parent?.type !== 'required_parameter') return;
  const value = type.firstNamedChild;
  if (value?.type === 'identifier') return canonicalTypeScriptName(value.text);
}

function acceptsTypeArguments(target: SyntaxNode, types: SyntaxNode) {
  const parameters = target.childForFieldName('type_parameters');
  return (
    !!parameters &&
    acceptsConstructionTypes(
      parseTypeParameterList(canonicalTypeSpelling(parameters.text)),
      constructionTypes(types),
    )
  );
}

/** Store the origin by callable identity. Static and instance methods
 * can share the same qualified name, even on a single line. */
function recordConstructorResult(
  out: CaptureMatch[],
  filePath: string,
  method: SyntaxNode,
  name: string,
  owner: LexicalScope,
  getter: boolean,
  slot?: GeneratorRead,
) {
  const id = makeScopeId({ filePath, kind: 'Function', range: rangeOf(method) });
  let key = getter ? staticGetterKey(id) : id;
  if (slot) key = yieldBinding(method, id, slot);
  const lookup = makeScopeId({ filePath, kind: owner.kind, range: owner.anchor.range });
  out.push({
    '@type-binding.name': syntheticCapture('@type-binding.name', method, key),
    '@type-binding.type': syntheticCapture('@type-binding.type', method, name),
    '@type-binding.constructor': syntheticCapture('@type-binding.constructor', method, ''),
    '@type.lookup-scope': syntheticCapture('@type.lookup-scope', method, lookup),
  });
}

/** An unannotated method can prove a concrete result with a single return.
 * An own method can construct a value independently of its base class.
 * Delegation still depends on resolving the inherited members. */
function methodBodyResult(method: SyntaxNode) {
  if (
    method.type !== 'method_definition' ||
    method.hasError ||
    method.childForFieldName('return_type')
  )
    return;
  const name = methodConstructor(method);
  if (
    !name ||
    !plainResultOwner(
      method.parent?.parent,
      'created' in name && !hasMethodModifier(method, 'get'),
    ) ||
    method.children.some(
      (child) =>
        ['set', 'async', '*', 'decorator'].includes(child.type) ||
        (child.type === 'get' && !hasMethodModifier(method, 'static')),
    )
  )
    return;
  // The TypeScript grammar places a method decorator before the method in the class body.
  let previous = method.previousNamedSibling;
  while (previous?.isExtra) previous = previous.previousNamedSibling;
  if (previous?.type !== 'decorator') return name;
}

export function explicitConstructor(member: SyntaxNode): boolean {
  if (member.type !== 'method_definition') return false;
  const key = member.childForFieldName('name');
  return (
    !!key &&
    key.type !== 'computed_property_name' &&
    (methodPropertyName(key) ?? key.text) === 'constructor' &&
    !hasMethodModifier(member, 'static')
  );
}

/** Empty constructor bodies cannot return a replacement object. Only
 * public signatures can admit a call when the implementation is overloaded. */
function localResultClass(node: SyntaxNode, typed: boolean) {
  if (node.hasError || !plainResultOwner(node)) return;
  const members = node.childForFieldName('body')?.namedChildren;
  if (!members) return;
  const ctor = members.find(explicitConstructor);
  if (!ctor) return typed ? [[]] : null;
  const body = ctor.childForFieldName('body');
  if (!typed || !body || body.namedChildren.some((child) => !child.isExtra)) return;
  if (
    ctor.namedChildren.some(
      (child) => child.type === 'accessibility_modifier' && child.text !== 'public',
    )
  )
    return;
  const contracts = members.filter(
    (member) =>
      member.type === 'method_signature' &&
      member.childForFieldName('name')?.text === 'constructor',
  );
  return (contracts.length ? contracts : [ctor]).map(
    (signature) =>
      signature.childForFieldName('parameters')?.namedChildren.filter((p) => !p.isExtra) ?? [],
  );
}

function acceptsConstructionParameter(scope: LexicalScope, param: SyntaxNode, arg: SyntaxNode) {
  const type = param.childForFieldName('type')?.lastNamedChild;
  if (param.type !== 'required_parameter' || !type || param.childForFieldName('value'))
    return false;
  const value = unwrapWriteTarget(arg, false);
  if (!value) return false;
  if (value.type !== 'identifier') {
    const signed = value.type === 'unary_expression' ? signedNumericLiteral(value) : undefined;
    const primitive = signed ? numericType(signed) : primitiveInitializerType(value);
    if (!primitive) return false;
    return (
      primitive === type.text ||
      acceptsArgumentEvidence(type.text, primitive, signed ?? value.text) === true
    );
  }
  const annotation = bindingAnnotation(scope, canonicalTypeScriptName(value.text));
  return (
    annotation?.type === 'predefined_type' &&
    annotation.text === type.text &&
    annotation.parent?.parent?.type === 'required_parameter'
  );
}

function emptyConstructionSpread(arg: SyntaxNode, scope: LexicalScope) {
  if (arg.type !== 'spread_element') return false;
  const operand = unwrapWriteTarget(arg.firstNamedChild, false);
  if (operand?.type === 'identifier') {
    const tuple = bindingAnnotation(scope, canonicalTypeScriptName(operand.text));
    return tuple?.type === 'tuple_type' && tuple.namedChildCount === 0;
  }
  if (operand?.type !== 'as_expression') return false;
  const tuple = operand.lastNamedChild;
  const literal = operand.firstNamedChild;
  return (
    literal?.type === 'array' &&
    literal.childCount === 2 &&
    ((tuple?.type === 'tuple_type' && tuple.namedChildCount === 0) ||
      operand.lastChild?.type === 'const')
  );
}

function validConstruction(
  target: SyntaxNode,
  signatures: ReturnType<typeof localResultClass>,
  created: SyntaxNode,
  scope: LexicalScope,
) {
  if (signatures === undefined) return false;
  const types = created.childForFieldName('type_arguments');
  if (types && !acceptsTypeArguments(target, types)) return false;
  if (signatures === null) return true;
  const args =
    created
      .childForFieldName('arguments')
      ?.namedChildren.filter((item) => !item.isExtra && !emptyConstructionSpread(item, scope)) ??
    [];
  return signatures.some(
    (params) =>
      args.length === params.length &&
      args.every((arg, i) => acceptsConstructionParameter(scope, params[i], arg)),
  );
}

/** A namespace augments a declaration in its own lexical scope. A second
 * ordered value may rebind that name and prevents merging. */
function mergeNamespaceClaims(claims: NameClaim[], names: Set<string>) {
  const values = new Set<string>();
  for (const claim of claims) {
    if (claim.kind !== 'binding' || claim.purpose !== 'value' || claim.hoisted) continue;
    if (!names.has(claim.name)) continue;
    if (values.has(claim.name)) names.delete(claim.name);
    else values.add(claim.name);
  }
  for (const [i, claim] of claims.entries()) {
    if (claim.kind === 'binding' && names.has(claim.name)) claims[i] = { ...claim, merge: true };
  }
}

interface PendingLocal {
  readonly declaration: SyntaxNode;
  readonly writes: SyntaxNode[];
  /** A let without an initializer evolves with each definite assignment. */
  readonly initializer: SyntaxNode | null;
  readonly union?: { input: GenericInput; slot?: number; arms: Set<string> };
}

type PendingLocals = Map<string, Map<LexicalScope, PendingLocal>>;

function unionInitializer(value: SyntaxNode | null, scope: LexicalScope, results?: GenericResults) {
  if (value?.type !== 'call_expression' || !results?.calls) return;
  const input = results.calls[rangeKey(rangeOf(value))];
  if (!input?.local) return;
  const types = value
    .childForFieldName('type_arguments')
    ?.namedChildren.filter((child) => !child.isExtra);
  const slot = types?.findIndex((child) => child.type === 'union_type');
  const parameter = input.binding;
  let annotation: SyntaxNode | undefined;
  if (types && slot !== undefined) annotation = types[slot];
  else if (parameter && scope.names.has(parameter))
    annotation = bindingAnnotation(scope, parameter);
  const arms = namedUnion(annotation);
  if (arms) {
    results.hasDeclaredResults = true;
    return { input, slot, arms: new Set(arms) };
  }
}

const localReceiverInitializers = new Set([
  'new_expression',
  'call_expression',
  'identifier',
  'object',
]);

function assignsLocalReceiver(node: SyntaxNode) {
  const rhs = node.childForFieldName('right');
  return (
    rhs?.type === 'call_expression' || rhs?.type === 'new_expression' || rhs?.type === 'identifier'
  );
}

function uninitializedLocals(
  declarations: readonly LocatedNode[],
  hasDeclaredType?: (declaration: SyntaxNode) => boolean,
  results?: GenericResults,
) {
  const locals: PendingLocals = new Map();
  for (const { node, scope } of declarations) {
    if (node.parent?.childForFieldName('kind')?.type !== 'let' || node.childForFieldName('type'))
      continue;
    const name = node.childForFieldName('name');
    if (name?.type !== 'identifier') continue;
    const value = unwrapWriteTarget(node.childForFieldName('value'));
    const union = unionInitializer(value, scope, results);
    if (value && !union && !localReceiverInitializers.has(value.type)) continue;
    if (hasDeclaredType?.(node.parent)) continue;
    const key = canonicalTypeScriptName(name.text);
    const owners = locals.get(key) ?? new Map<LexicalScope, PendingLocal>();
    owners.set(scope, {
      declaration: node,
      writes: [],
      union,
      initializer: value,
    });
    locals.set(key, owners);
  }
  return locals;
}

/** A loop or compound statement can revisit earlier uses after a write.
 * Stop at the start of the enclosing statement, before any of its operands. */
function assignmentExtent(block: SyntaxNode, next: SyntaxNode): Capture {
  let statement = next;
  for (let parent = next.parent; parent && parent.id !== block.id; parent = parent.parent) {
    statement = parent;
  }
  const { row, column } = statement.startPosition;
  return {
    name: '@type-binding.extent',
    text: '',
    range: { ...rangeOf(block), endLine: row + 1, endCol: column },
  };
}

interface LocalAssignmentEvidence {
  readonly module: LexicalScope;
  unions?: Map<string, SyntaxNode>;
  factories?: Map<string, string>;
  namespaceCalls?: Map<string, CaptureMatch>;
}

function assignedReceiverName(
  scope: LexicalScope,
  value: SyntaxNode | null,
  evidence: LocalAssignmentEvidence,
) {
  if (value?.type === 'call_expression') {
    const callee = value.childForFieldName('function');
    if (callee?.type !== 'identifier') return;
    const name = canonicalTypeScriptName(callee.text);
    if (bindingOwner(scope, name) === evidence.module) return evidence.factories?.get(name);
    return;
  }
  if (value?.type !== 'identifier') return newExprConstructorName(value);
  const name = canonicalTypeScriptName(value.text);
  const owner = bindingOwner(scope, name);
  const type = owner && bindingAnnotation(owner, name);
  if (type?.type === 'type_identifier') return canonicalTypeScriptName(type.text);
}

/** A typed parameter fixes a copy's inferred type. A union can instead
 * narrow to one of its declared arms at a definite assignment. */
function localAssignmentKind(
  scope: LexicalScope,
  { initializer }: PendingLocal,
  evidence: LocalAssignmentEvidence,
) {
  if (initializer === null) return 'evolving';
  if (initializer?.type === 'object') return 'fixed';
  if (initializer?.type !== 'identifier') return;
  const source = canonicalTypeScriptName(initializer.text);
  const owner = bindingOwner(scope, source);
  if (!owner) return 'opaque';
  let annotation = bindingAnnotation(owner, source);
  let declaredIn = owner;
  if (annotation?.type === 'type_identifier') {
    const name = canonicalTypeScriptName(annotation.text);
    const alias = evidence.unions?.get(name);
    if (!alias) return 'fixed';
    for (
      let current: LexicalScope | undefined = owner;
      current && current !== evidence.module;
      current = current.parent
    ) {
      if (current.claims.some((claim) => claim.purpose !== 'value' && claim.name === name))
        return 'opaque';
    }
    annotation = alias;
    declaredIn = evidence.module;
  }
  const arms = namedUnion(annotation);
  return arms ? { arms, owner: declaredIn } : 'opaque';
}

function acceptsReceiverAssignment(
  scope: LexicalScope,
  union: { arms: string[]; owner: LexicalScope },
  value: SyntaxNode | null,
  evidence: LocalAssignmentEvidence,
) {
  const name = assignedReceiverName(scope, value, evidence);
  // A local class may shadow the arm visible at the parameter declaration.
  return (
    name &&
    union.arms.includes(name) &&
    bindingOwner(scope, name) === bindingOwner(union.owner, name)
  );
}

function acceptsUnionWrite(
  union: NonNullable<PendingLocal['union']>,
  node: SyntaxNode,
  right: SyntaxNode | null,
) {
  if (!right || node.type !== 'assignment_expression') return false;
  const constructor = newExprConstructorName(right);
  if (!constructor || !union.arms.has(constructor)) return false;
  union.input.writtenUnion ??= { slot: union.slot, names: [...union.arms], writes: {} };
  union.input.writtenUnion.writes[rangeKey(rangeOf(right))] = constructor;
  return true;
}

function assignmentBlock({ declaration, writes, union }: PendingLocal) {
  // The file-level fast path must not activate an unrelated local.
  if (!writes.length || (!union && !writes.some(assignsLocalReceiver))) return;
  const block = declaration.parent?.parent;
  return block?.type === 'statement_block' || block?.type === 'program' ? block : undefined;
}

/** The first unresolved write bounds the original value. A later write
 * cannot extend that value across an intervening assignment. */
function restrictReceiverBeforeWrite(
  windows: Map<string, CaptureMatch | null>,
  declaration: SyntaxNode,
  block: SyntaxNode,
  write: SyntaxNode,
) {
  const key = rangeKey(rangeOf(declaration));
  if (!windows.has(key))
    windows.set(key, { '@type-binding.extent': assignmentExtent(block, write) });
}

// With no initializer, a conditional write need not change the receiver
// identity. Check the constructor in the same lexical block on every path.
function sameAssignedClass(writes: readonly SyntaxNode[], block: SyntaxNode) {
  let name: string | undefined;
  for (const node of writes) {
    const stmt = node.parent;
    if (stmt?.type !== 'expression_statement' || node.type !== 'assignment_expression')
      return false;
    const parent = stmt.parent;
    const guard = parent?.type === 'else_clause' ? parent.parent : parent;
    if (
      parent?.id !== block.id &&
      !(guard?.type === 'if_statement' && guard.parent?.id === block.id)
    )
      return false;
    const right = node.childForFieldName('right');
    const ctor =
      right?.type === 'new_expression' ? right.childForFieldName('constructor') : undefined;
    if (ctor?.type !== 'identifier' || (name !== undefined && name !== ctor.text)) return false;
    name = ctor.text;
  }
  return true;
}

function fixedAssignments(
  local: PendingLocal,
  block: SyntaxNode,
  kind: ReturnType<typeof localAssignmentKind>,
  windows: Map<string, CaptureMatch | null>,
) {
  const { declaration, writes } = local;
  const stable = local.initializer === null && sameAssignedClass(writes, block);
  if (!stable && kind !== 'fixed' && kind !== 'opaque') return false;
  if (kind === 'opaque') restrictReceiverBeforeWrite(windows, declaration, block, writes[0]);
  for (const write of writes) windows.set(rangeKey(rangeOf(write)), null);
  if (stable)
    windows.set(rangeKey(rangeOf(writes[0])), {
      '@type-binding.resume': syntheticCapture('@type-binding.resume', writes[0], ''),
    });
  return true;
}

function assignmentWindows(
  scope: LexicalScope,
  local: PendingLocal,
  windows: Map<string, CaptureMatch | null>,
  evidence: LocalAssignmentEvidence,
) {
  const { declaration, writes, union } = local;
  const block = assignmentBlock(local);
  if (!block) return;
  const kind = localAssignmentKind(scope, local, evidence);
  if (fixedAssignments(local, block, kind, windows)) return;
  const aliases = kind === 'evolving' || typeof kind === 'object';
  const constructed = declaration.childForFieldName('value')?.type === 'new_expression';
  for (const [index, node] of writes.entries()) {
    const key = rangeKey(rangeOf(node));
    const right = node.childForFieldName('right');
    // An unknown later assignment must not erase earlier proven writes.
    if (typeof kind === 'object' && !acceptsReceiverAssignment(scope, kind, right, evidence)) {
      restrictReceiverBeforeWrite(windows, declaration, block, node);
      windows.set(key, null);
      continue;
    }
    if (
      (constructed && right?.type === 'identifier') ||
      node.startIndex < declaration.endIndex ||
      node.parent?.type !== 'expression_statement' ||
      node.parent.parent?.id !== block.id ||
      (union && !acceptsUnionWrite(union, node, right))
    ) {
      windows.set(key, null);
      continue;
    }
    windows.set(key, assignmentFacts(local, node, right, writes[index + 1], block, aliases));
  }
}

function assignmentFacts(
  { declaration, union }: PendingLocal,
  node: SyntaxNode,
  right: SyntaxNode | null,
  next: SyntaxNode | undefined,
  block: SyntaxNode,
  aliases: boolean,
): CaptureMatch {
  return {
    // A call's own assignment must identify its result slot. Copies keep
    // the original declaration so a later binding cannot claim the read.
    ...(right?.type === 'call_expression' && receiverCall(node.childForFieldName('left'), right)),
    ...(aliases &&
      right?.type === 'identifier' && {
        '@type-binding.alias': nodeToCapture('@type-binding.alias', declaration),
      }),
    ...(union &&
      right && {
        '@type-binding.constructor': nodeToCapture('@type-binding.constructor', right),
        '@type-binding.untyped': syntheticCapture('@type-binding.untyped', right, ''),
      }),
    '@type-binding.resume': syntheticCapture('@type-binding.resume', node, ''),
    ...(next && { '@type-binding.extent': assignmentExtent(block, next) }),
  };
}

function receiverCall(name: SyntaxNode | null, call: SyntaxNode): CaptureMatch {
  if (name?.type !== 'identifier') return {};
  return {
    '@call-result-assignment.lhs': nodeToCapture('@call-result-assignment.lhs', name),
    '@call-result-assignment.scope': syntheticCapture('@call-result-assignment.scope', name, ''),
    '@call-result-assignment.call': nodeToCapture('@call-result-assignment.call', call),
  };
}

/** A later conditional write ends the original result even if it cannot
 * establish a replacement. Deferred mutations were excluded at capture. */
function recordInitialCall(
  local: PendingLocal,
  windows: Map<string, CaptureMatch | null>,
  out: CaptureMatch[],
) {
  const { initializer: call, declaration, writes } = local;
  if (call?.type !== 'call_expression' || call.parent?.id !== declaration.id) return;
  if (writes.length) {
    const block = declaration.parent?.parent;
    if (!block || (block.type !== 'statement_block' && block.type !== 'program')) return;
    restrictReceiverBeforeWrite(windows, declaration, block, writes[0]);
  }
  out.push(receiverCall(declaration.childForFieldName('name'), call));
}

/** Only unconditional writes within the declaration's block can establish
 * the next value. Discard broader inference for writes on other paths. */
function bindAssignedResults(
  locals: PendingLocals,
  out: CaptureMatch[],
  evidence: LocalAssignmentEvidence,
) {
  const windows = new Map<string, CaptureMatch | null>();
  for (const owners of locals.values()) {
    for (const [scope, local] of owners) {
      assignmentWindows(scope, local, windows, evidence);
      recordInitialCall(local, windows, out);
    }
  }
  if (!windows.size) return;
  evidence.namespaceCalls?.forEach((call, key) => {
    if (windows.get(key)) out.push(call);
  });
  let count = 0;
  for (const match of out) {
    const anchor = match['@type-binding.alias'] ?? match['@type-binding.constructor'];
    const window = anchor && windows.get(rangeKey(anchor.range));
    if (window === null) continue;
    out[count++] = window ? { ...match, ...window } : match;
  }
  out.length = count;
}

interface LocalImportOptions {
  exportSpecifiers?: EsmExportEvidence['localSpecifiers'];
  /** The emitter also supplies constructor facts for wrapped initializers. */
  wrappedConstructors?: true;
  typeOnlyImports?: (comment: string) => Iterable<string>;
  onProgramRequire?: (specifier: string, position: SyntaxNode['startPosition']) => void;
  onModuleBindingWrite?: (name: string, write: SyntaxNode) => void;
  cachedTree?: unknown;
  receiverGuards?: ReceiverGuards;
  results?: GenericResults;
  hasDeclaredType?: (declaration: SyntaxNode) => boolean;
  documentedTemplates?: ReadonlyMap<number, { parameters?: Capture }>;
  receiverFacts?: ReceiverFacts;
  returnedCallables?: ReturnedCallables;
}

/**
 * Add scope facts and imports in one AST pass. Returned identities and blocked
 * binding names let CommonJS forwarding reject shadowed loaders and written handles.
 * Computed sources and indirect promise/loader chains never become aliases.
 */
export function synthesizeTsLocalImports(
  source: SyntaxNode | NamedTree,
  filePath: string,
  out: CaptureMatch[],
  options: LocalImportOptions = {},
): LocalImportFacts {
  const {
    onModuleBindingWrite,
    cachedTree,
    receiverGuards,
    results,
    hasDeclaredType,
    receiverFacts,
  } = options;
  const valueAliases = receiverFacts?.valueAliases;
  const resultCalls = results?.calls;
  const aliases =
    results && resultAliasCollector(filePath, results, receiverFacts?.explicitCallTypes);
  const { root, nodes, depths, parentById } = 'nodes' in source ? source : indexNamedTree(source);
  clearRegistrationHandles(root, cachedTree);
  const scopes = new Map<string, LexicalScope>();
  const scopesAt = new Map<string, LexicalScope>();
  // Evaluating decorators, computed keys and extends expressions precedes
  // binding the new method's receiver. Keep the lexical owner of these
  // expressions while walking the already indexed syntax nodes.
  type CreationReceiver = {
    end: number;
    owner: LexicalScope;
    caller?: LexicalScope;
    method?: Capture;
  };
  let decoratorCallers: Map<string, Capture> | undefined;
  const creation = new Map<LexicalScope, CreationReceiver>();
  const creationReceivers = new Map<string, CreationReceiver>();
  const definiteBodies = new Map<number, boolean>();
  const calls: LocatedNode[] = [];
  type ArgumentConstant = {
    expression: SyntaxNode;
    widened?: string;
    literal?: string | null;
    fixed?: boolean;
    origin?: LexicalScope;
    optional?: boolean;
    writes?: SyntaxNode[];
    copied?: boolean;
    mutableBoolean?: boolean;
    invalid?: boolean;
    tuple?: ArgumentEvidence | null;
  };
  const typed = /\.[cm]?tsx?$/i.test(filePath);
  const argumentNames = operandNames(receiverFacts?.callArguments);
  // Include the recorded sources of simple const copies. The declaration walk
  // below still checks the lexical owner and the order of each initializer.
  if (argumentNames && valueAliases)
    for (const key in valueAliases) {
      const source = valueAliases[key];
      if (!source.includes('.')) argumentNames.add(source);
    }
  let argumentConstants: Map<string, Map<LexicalScope, ArgumentConstant>> | undefined;
  const writes: WriteSite[] = [];
  const bindingWrites: BindingWrite[] = [];
  let writtenModuleBindings: Map<string, number> | undefined;
  let deferredModuleWrites: Map<string, string> | undefined;
  const text = root.text;
  const captureScriptScope = scriptScopeCapture(options.returnedCallables, root, text, filePath);
  const hasTemplates = !!argumentNames && text.includes('${');
  const hasBind = text.includes('bind');
  const trackImportWrites = text.includes('import');
  const hasStatics = root.hasError || text.includes('static');
  const fieldReceiver = fieldReceiverScope(text, hasStatics, out);
  const hasTypeParameters = root.hasError || text.includes('<');
  let aliasWrites: AliasWrite<LexicalScope>[] | undefined;
  let literalUses: LiteralUse<LexicalScope>[] | undefined;
  let needsReceiverAliases = false;
  let literals: Set<string> | undefined;
  let prototypeWrite = false;
  let nestedWrites: Set<number> | undefined;
  let hasPropertyWrites = false;
  let constructed: Map<LexicalScope, Map<string, SyntaxNode>> | undefined;
  let localInstances: Map<string, Map<LexicalScope, SyntaxNode>> | undefined;
  let receiverAliases: Map<LexicalScope, Record<string, Range>> | undefined;
  let receiverCopyInputs: Map<LexicalScope, Map<string, SyntaxNode>> | undefined;
  let receiverWriteScopes: Map<number, LexicalScope> | undefined;
  let callableWrites: Map<LexicalScope, Record<string, Range[]>> | undefined;
  let assignedFields: Map<string, Capture | null> | undefined;
  let parameterResets: { cursors: Map<readonly unknown[], number>; seen: Set<string> } | undefined;
  let uncertainCopies: Set<string> | undefined;
  let identicalMemberWrites: Set<number> | undefined;
  let selectedMemberValues: Map<number, SyntaxNode> | undefined;
  type FunctionUse = {
    reads: SyntaxNode[];
    escaped?: true;
    allReads?: SyntaxNode[];
    otherBodies?: SyntaxNode[];
  };
  const setterReads = new Map<string, Map<LexicalScope, FunctionUse> | undefined>();
  let mergedWrites: Set<Range[]> | undefined;
  type MemberInvocation = NonNullable<
    ScopeLookupPolicy['callableMemberInvocation']
  >[string][number];
  let memberInvocations: Map<LexicalScope, Record<string, MemberInvocation[]>> | undefined;
  type LocalSetter = { owner: LexicalScope; name: string; write: SyntaxNode; direct?: SyntaxNode };
  let setters: LocalSetter[] | undefined;

  // Include calls before a hoisted declaration and reads from earlier closures.
  // Only assigned functions can supply a wrapper result through a variable.
  let hasAssignedFunctions = false;
  function indexLocalFunction(capture: CaptureMatch) {
    const body = capture['@declaration.function']?.range;
    const key = capture['@declaration.name'];
    if (!key) return;
    if (body) {
      const { endLine, endCol } = key.range;
      if (endLine < body.startLine || (endLine === body.startLine && endCol <= body.startCol))
        hasAssignedFunctions = true;
      else if (capture['@declaration.is-exported']?.text === 'true') return;
    } else {
      // Index reads of a possible holder before visiting its initializer.
      // A field's value can be callable without naming the holder itself.
      if (capture['@declaration.fresh-object']?.text !== 'const') return;
      const holder = capture['@declaration.const'] ?? capture['@declaration.variable'];
      if (!holder?.text.includes('(') && !holder?.text.includes('=>')) return;
    }
    setterReads.set(canonicalTypeScriptName(key.text), undefined);
  }
  // Discarding a function value does not execute it. This concerns only
  // activation evidence. Ordinary references still belong to the reader.
  function discardedSetterRead(parent: SyntaxNode | undefined) {
    if (parent?.type === 'expression_statement') return true;
    const unary = discardedOperand(parent);
    if (unary) return outerParenthesizedExpression(unary).parent?.type === 'expression_statement';
    return (
      parent?.type === 'call_expression' &&
      inactiveMemberStatement(outerParenthesizedExpression(parent).parent)
    );
  }
  function recordSetterRead(scope: LexicalScope, node: SyntaxNode, name: string) {
    let parent = parentById.get(node.id);
    // A grouped reference is still the callee or alias initializer. Keep
    // other operands intact so a conditional or index cannot become a call.
    if (parent?.type === 'parenthesized_expression') {
      node = outerParenthesizedExpression(parent);
      parent = parentById.get(node.id);
    }
    if (discardedSetterRead(parent)) return;
    // A shorthand initializer reads its binding when the object is created.
    // The read belongs to the enclosing function, even for a later method call.
    if (
      valueAliases &&
      node.type === 'shorthand_property_identifier' &&
      scope.kind === 'Object' &&
      scope.parent
    ) {
      needsReceiverAliases = true;
      scope = scope.parent;
    }
    if (
      (parent?.type === 'variable_declarator' ||
        parent?.type === 'function_declaration' ||
        parent?.type === 'generator_function_declaration') &&
      parent.childForFieldName('name')?.id === node.id
    )
      return;
    const copy =
      parent?.type === 'variable_declarator' &&
      parent.parent?.childForFieldName('kind')?.type === 'const'
        ? parent.childForFieldName('name')
        : undefined;
    if (copy?.type === 'identifier') {
      const alias = canonicalTypeScriptName(copy.text);
      if (!setterReads.has(alias)) setterReads.set(alias, undefined);
    }
    const reads = setterReads.get(name);
    const use = reads?.get(scope);
    if (use) use.reads.push(node);
    else if (reads) reads.set(scope, { reads: [node] });
    else setterReads.set(name, new Map([[scope, { reads: [node] }]]));
  }
  function localSetterBinding(fn: SyntaxNode, owner: LexicalScope) {
    if (fn.type !== 'function_declaration' && fn.type !== 'generator_function_declaration')
      return constFunctionBinding(fn, true);
    if (owner.kind === 'Function') return fn;
    // A non-simple parameter list gives the function body a separate block.
    // Do not assume a declaration inside a nested block has only one binding.
    if (
      owner.node &&
      owner.parent?.kind === 'Function' &&
      owner.node.id === owner.parent.node?.childForFieldName('body')?.id
    )
      return fn;
  }
  // A function can also be retained by a private literal. Only follow
  // direct slots, never a spread, a computed key or an invoked expression.
  function storedSetterBinding(fn: SyntaxNode) {
    if (
      fn.type !== 'arrow_function' &&
      fn.type !== 'function_expression' &&
      fn.type !== 'method_definition'
    )
      return;
    let holder = outerParenthesizedExpression(fn);
    const pair = holder.parent;
    if (pair?.type === 'pair' && pair.childForFieldName('value')?.id === holder.id) holder = pair;
    const container = holder.parent;
    if (container?.type === 'object' || container?.type === 'array')
      holder = outerParenthesizedExpression(container);
    const declaration = holder.parent;
    if (
      declaration?.type === 'variable_declarator' &&
      declaration.parent?.childForFieldName('kind')?.type === 'const' &&
      declaration.childForFieldName('value')?.id === holder.id
    )
      return declaration;
  }
  function recordSetter(scope: LexicalScope, write: SyntaxNode) {
    const fn = scope.node;
    const owner = scope.parent?.kind === 'Object' ? scope.parent.parent : scope.parent;
    if (
      !fn ||
      (owner?.kind !== 'Function' && owner?.kind !== 'Block') ||
      write.type !== 'assignment_expression'
    )
      return;
    // A writer with its own calls still needs local property dispatch.
    const body = fn.childForFieldName('body');
    const expression = outerParenthesizedExpression(write);
    const statement = expression.parent;
    if (
      body?.id !== expression.id &&
      (body?.namedChildCount !== 1 ||
        (statement?.type !== 'expression_statement' && statement?.type !== 'return_statement') ||
        statement.parent?.id !== body.id)
    )
      return;
    const binding = localSetterBinding(fn, owner);
    const writer = binding ?? storedSetterBinding(fn);
    const key = writer?.childForFieldName('name');
    if (key?.type !== 'identifier') return;
    const name = canonicalTypeScriptName(key.text);
    if (!setterReads.has(name)) return;
    setters ??= [];
    const direct = binding && expression.id === write.id ? fn : undefined;
    setters.push({ owner, name, direct, write });
  }
  const mayAssign = text.includes('assign') || text.includes(String.raw`\u`);
  function installSource(target: SyntaxNode) {
    if (!mayAssign) return;
    const outer = outerParenthesizedExpression(target);
    const args = outer.parent;
    if (args?.type !== 'arguments') return;
    const first = args.firstNamedChild;
    if (!first?.isExtra && first?.id !== outer.id) return;
    const assignment = namedObjectAssignment(args);
    if (assignment?.target.id !== target.id || assignment.args.length !== 2) return;
    const source = assignment.args[1];
    if (source.type === 'object') return source;
  }

  function memberWriteScope(scope: LexicalScope, write: SyntaxNode) {
    if (scope.kind !== 'Object') return scope;
    if (scope.node) {
      nestedWrites ??= new Set();
      nestedWrites.add(scope.node.id);
    }
    const anchor = embeddedMemberWrite(write);
    const body = anchor?.parent?.parent;
    if (!body || !isDefinitePropertyBody(body, definiteBodies)) return scope;
    // Field values execute in the surrounding lexical scope. Stop at a
    // method or closure, whose invocation determines the order instead.
    while (scope.kind === 'Object' && scope.parent) scope = scope.parent;
    return scope;
  }

  function countedAliasWrite(scope: LexicalScope, name: string, write?: SyntaxNode) {
    if (!write?.parent || !countedStores?.get(write.parent.id)?.taken) return false;
    const owner = bindingOwner(scope, name);
    return owner && propertyBody(owner) === propertyBody(scope);
  }

  function writesFunctionPrototype(target: SyntaxNode) {
    return (
      target.childForFieldName('property')?.text === 'prototype' &&
      target.childForFieldName('object')?.text === 'Function'
    );
  }

  const recordAliasWrite = (
    target: SyntaxNode | null | undefined,
    scope: LexicalScope,
    at: number,
    write?: SyntaxNode,
  ) => {
    if (!target) return;
    if (target.type === 'member_expression' || target.type === 'subscript_expression') {
      // An own bind can be written through any alias of a private field.
      needsReceiverAliases ||= hasBind && !!write;
      prototypeWrite ||= writesFunctionPrototype(target);
      target = target.childForFieldName('object');
    }
    if (target?.type !== 'identifier' && target?.type !== 'shorthand_property_identifier') return;
    const name = canonicalTypeScriptName(target.text);
    if (hasBind || literals?.has(name)) {
      // A method can assign through the captured literal name without using this.
      needsReceiverAliases ||= !!write && scope.parent?.kind === 'Object';
      const active = countedAliasWrite(scope, name, write);
      aliasWrites ??= [];
      aliasWrites.push({
        name,
        scope: write ? memberWriteScope(scope, write) : scope,
        at: active ? write.endIndex : at,
        activated: active || undefined,
        write,
        installed: write ? undefined : installSource(target),
        read: target,
      });
    }
  };
  // Both instanceof checks and assignments to union parameters narrow uses.
  const guardPattern = receiverGuards
    ? /instanceof|\||&&|\?|\b(?:if|switch|while)\b/
    : /instanceof|\|/;
  // An imported assertion can be the only guard in the file. Its argument
  // and annotation can both be imports, including a namespace member call.
  const mayAssert =
    receiverGuards &&
    (results?.hasStatementCall || (text.includes('import') && text.includes('*')));
  const narrowing =
    guardPattern.test(text) || mayAssert
      ? createInstanceofNarrowingCollector(
          filePath,
          receiverGuards,
          aliases,
          receiverFacts?.callArguments,
          argumentNames,
        )
      : undefined;
  type StaticAssignment = LocatedNode & { target: SyntaxNode };
  let staticAssignments: StaticAssignment[] | undefined;
  let wrapperProperties: Array<LocatedNode & { name: string }> | undefined;
  const memberWrites: SyntaxNode[] = [];
  let assignReceivers: LocatedNode[] | undefined;
  function assignReceiver(
    scope: LexicalScope,
    receiver?: SyntaxNode | null,
    member?: SyntaxNode | null,
  ) {
    if (!receiver || (receiver.type !== 'identifier' && receiver.type !== 'member_expression'))
      return;
    const property = member?.childForFieldName('property');
    if (property && canonicalTypeScriptName(property.text) !== 'assign') return;
    assignReceivers ??= [];
    assignReceivers.push({ node: receiver, scope });
  }
  let methodWrites: (LocatedNode & { receiver: SyntaxNode; member?: SyntaxNode })[] | undefined;
  function rememberMethodWrite(
    node: SyntaxNode,
    scope: LexicalScope,
    receiver: SyntaxNode | null | undefined,
    member?: SyntaxNode,
  ) {
    if (mayAssign) assignReceiver(scope, receiver, member);
    if ((!trackMethods && !trackImportWrites) || !receiver) return;
    if (
      receiver.type !== 'identifier' &&
      !(trackMethods && (receiver.type === 'this' || receiver.type === 'super')) &&
      !(indexedNamespace && receiver.type === 'subscript_expression')
    )
      return;
    methodWrites ??= [];
    methodWrites.push({ node, scope, receiver, member });
  }
  const guardClasses = narrowing && text.includes('instanceof');
  const guardedMembers = resultCalls || (receiverGuards && guardClasses);
  function recordCommonJsProperty(node: SyntaxNode, scope: LexicalScope, target: SyntaxNode) {
    if (node.type !== 'assignment_expression') return;
    const value = node.childForFieldName('right');
    if (!value || !FUNCTION_TYPES.has(value.type)) return;
    const name =
      cjsExportedName(value, root) ??
      (isExportsObject(target) ? deriveDefaultExportHocName(filePath) : undefined);
    if (!name) return;
    wrapperProperties ??= [];
    wrapperProperties.push({ node: value, scope, name: canonicalTypeScriptName(name) });
  }
  function memberWriteOwner(scope: LexicalScope, receiver: SyntaxNode, name: string) {
    while (scope.kind === 'Object' && scope.parent) scope = scope.parent;
    const parameter = copiedParameter(scope, receiver);
    if (parameter) return parameter;
    if (scope.kind !== 'Block' || !constructed) return scope;
    const owner = bindingOwner(scope, name);
    return owner && constructed.get(owner)?.has(name) && propertyBody(scope) === propertyBody(owner)
      ? owner
      : scope;
  }

  function parameterGuard(owner: LexicalScope, condition: SyntaxNode | null) {
    const guard = conditionName(condition);
    if (guard && isParameter(propertyBody(owner), guard.name, parameterNames)) return guard;
  }
  // Compare the two straight paths to a guarded write. Neither path may
  // introduce another binding or execute a call before reading the value.
  function otherMemberStore(node: SyntaxNode, owner: LexicalScope, name: string, source: string) {
    const branch = expressionBranch(node);
    if (branch && singleBranch(branch.branch)?.id !== node.parent?.id) return;
    if (branch?.opposite) return branch.alternate ? singleBranch(branch.opposite) : undefined;
    const logical = branch ? undefined : guardedAssignment(node);
    const statement = branch?.statement ?? logical?.expression.parent;
    if (!statement || (logical && statement.type !== 'expression_statement')) return;
    if (!parameterGuard(owner, logical?.test ?? statement.childForFieldName('condition'))) return;
    return priorSourceTest(statement, source, name);
  }

  // A second read of a parameter immediately inside its branch observes
  // the same value. Neither another statement nor a new binding may intervene.
  function guardedMemberChoice(
    guard: SyntaxNode,
    alternate: boolean,
    repeated: SyntaxNode,
    scope: LexicalScope,
  ) {
    const outer = parameterGuard(scope, guard.childForFieldName('condition'));
    if (!outer) return;
    const inner = parameterGuard(scope, repeated.childForFieldName('condition'));
    if (inner?.name !== outer.name) return;
    return alternate ? inner.negated !== outer.negated : inner.negated === outer.negated;
  }
  function selectedMemberArm(node: SyntaxNode, scope: LexicalScope) {
    const body = node.parent?.type === 'statement_block' ? node.parent : node;
    const parent = body.parent;
    const alternate = parent?.type === 'else_clause';
    const guard = alternate ? parent.parent : parent;
    if (
      guard?.type === 'if_statement' &&
      singleBranch(body)?.id === node.id &&
      isDefinitePropertyBody(guard.parent, definiteBodies)
    )
      return guardedMemberChoice(guard, alternate, node, scope);
  }
  function testedMemberValue(node: SyntaxNode, value: SyntaxNode, scope: LexicalScope) {
    const write = outerParenthesizedExpression(node);
    const branch = expressionBranch(write);
    if (!branch || singleBranch(branch.branch)?.id !== write.parent?.id) return;
    const selected = guardedMemberChoice(branch.statement, branch.alternate, value, scope);
    if (selected !== undefined)
      return unwrapWriteTarget(value.childForFieldName(selected ? 'consequence' : 'alternative'));
  }

  function sameMemberStore(
    node: SyntaxNode,
    owner: LexicalScope,
    name: string,
    key: string,
    value: SyntaxNode | null,
  ) {
    const selected =
      value?.type === 'ternary_expression' ? testedMemberValue(node, value, owner) : value;
    if (selected?.type !== 'identifier') return false;
    const source = canonicalTypeScriptName(selected.text);
    const prior = otherMemberStore(node, owner, name, source);
    const same = matchesMemberStore(prior, name, key, source, staticKey);
    if (same && value && value !== selected) recordMemberSelection(value, selected);
    return same;
  }

  function recordMemberSelection(value: SyntaxNode, selected: SyntaxNode) {
    selectedMemberValues ??= new Map();
    selectedMemberValues.set(value.id, selected);
  }
  function joinedMemberValue(
    write: SyntaxNode,
    scope: LexicalScope,
    name: string,
    declaration?: SyntaxNode,
  ) {
    const right = write.childForFieldName('right');
    const value = unwrapWriteTarget(right);
    if (!value || !right) return false;
    if (!declaration && value.type !== 'ternary_expression') return value.type === 'identifier';
    const selected = declaration
      ? immediateMemberAlias(declaration, name, value)
      : testedMemberValue(write, value, scope);
    if (selected?.type !== 'identifier') return false;
    if (selected.id === value.id) return true;
    registerSelectedMember(right, value, selected);
    return true;
  }

  function registerSelectedMember(
    right: SyntaxNode | null,
    value: SyntaxNode,
    selected: SyntaxNode,
  ) {
    if (value.type === 'ternary_expression') recordMemberSelection(value, selected);
    if (!right) return;
    assignedFields ??= new Map();
    assignedFields.set(
      rangeKey(rangeOf(right)),
      syntheticCapture('@reference.name', selected, canonicalTypeScriptName(selected.text)),
    );
  }

  function branchMemberAssignment(arm: SyntaxNode, scope: LexicalScope) {
    let statement = singleBranch(arm);
    while (statement?.type === 'if_statement') {
      const test = unwrapWriteTarget(statement.childForFieldName('condition'));
      const taken =
        test?.type === 'true' || test?.type === 'false'
          ? test.type === 'true'
          : selectedMemberArm(statement, scope);
      if (taken === undefined) return;
      const selected = taken
        ? statement.childForFieldName('consequence')
        : statement.childForFieldName('alternative')?.lastNamedChild;
      if (!selected) return;
      arm = selected;
      statement = singleBranch(arm);
    }
    const declaration =
      arm.type === 'statement_block' && arm.namedChildCount === 2 ? arm.firstNamedChild : undefined;
    if (declaration) statement = arm.lastNamedChild;
    if (statement?.type !== 'expression_statement') return;
    const write = unwrapWriteTarget(statement.firstNamedChild);
    if (write?.type === 'assignment_expression') return { write, declaration };
  }
  function literalMemberSlot(
    target: SyntaxNode | null,
    constant?: { name: string; value: SyntaxNode },
    source?: string,
  ) {
    const member = unwrapWriteTarget(target);
    const receiver = member?.childForFieldName('object');
    const property = member?.childForFieldName('property') ?? member?.childForFieldName('index');
    if (receiver?.type !== 'identifier' || !property) return;
    const index =
      constant &&
      property.type === 'identifier' &&
      canonicalTypeScriptName(property.text) === constant.name
        ? constant.value
        : property;
    const key = staticKey(index) ?? indexedWriteKey(property);
    const name = canonicalTypeScriptName(receiver.text);
    if (key && (source === undefined ? literals?.has(name) : source === name))
      return { receiver, name, property, key };
  }

  function singleArmMemberWrite(arm: SyntaxNode, scope: LexicalScope) {
    const branch = branchMemberAssignment(arm, scope);
    if (!branch) return;
    const { write, declaration } = branch;
    const slot = literalMemberSlot(write.childForFieldName('left'));
    if (slot && joinedMemberValue(write, scope, slot.name, declaration ?? undefined))
      return { ...slot, start: declaration?.parent?.firstChild ?? slot.property };
  }

  function clearJoinedMemberWrite(node: SyntaxNode, scope: LexicalScope) {
    if (!literals || (!hasPropertyWrites && !indexedAssignments)) return;
    if (!isDefinitePropertyBody(node.parent, definiteBodies)) return;
    if (recordMemberPaths(node, scope)) return;
    const other = node.childForFieldName('alternative')?.lastNamedChild;
    if (!other) return;
    const arm = node.childForFieldName('consequence');
    if (!arm || literalBranch(arm)) return;
    const first = singleArmMemberWrite(arm, scope);
    if (!first) return;
    const second = singleArmMemberWrite(other, scope);
    if (first.name !== second?.name || first.key !== second.key) return;
    // Either arm replaces the previous callback. Clear only that value
    // after evaluating the condition, retaining both possible stores.
    const { receiver, property, key } = first;
    const straight = syntheticCapture('@reference.property-owner-straight', receiver, 'standalone');
    // A branch-local alias reads its value at the declaration, before
    // the property assignment. The reset must precede that read too.
    clearAssignedProperty(receiver, property, key, rangeOf(first.start), straight);
  }

  function uncertainMemberSource(
    owner: LexicalScope,
    name: string,
    receiver: SyntaxNode,
    property: SyntaxNode,
    method: string,
    node: SyntaxNode,
    anchor: SyntaxNode | undefined,
  ) {
    const local = constructed?.get(owner)?.has(name);
    const right = node.childForFieldName('right');
    // An inline function has its own source range. Its synthetic qualified
    // name points at the overwritten member and would seed a stale copy.
    const value = unwrapWriteTarget(right);
    const conditional = !anchor || !methodWriteOffset(owner, node, anchor);
    if (conditional && local && sameMemberStore(node, owner, name, method, value)) {
      identicalMemberWrites ??= new Set();
      identicalMemberWrites.add(node.id);
      return false;
    }
    if (local && right && (conditional || anchor.id !== outerParenthesizedExpression(node).id)) {
      if (conditional) {
        // A conditional write can hide the previous method without establishing a replacement.
        assignedFields ??= new Map();
        assignedFields.set(rangeKey(rangeOf(right)), null);
      }
      const straight = syntheticCapture(
        '@reference.property-owner-straight',
        receiver,
        'standalone',
      );
      clearAssignedProperty(receiver, property, method, rangeOf(node), straight);
    }
    if (!conditional && (!value || !FUNCTION_TYPES.has(value.type))) return false;
    if (receiverFacts && local) {
      receiverFacts.opaqueMemberWrites ??= {};
      receiverFacts.opaqueMemberWrites[rangeKey(rangeOf(node))] = true;
    }
    return conditional || local || isParameter(owner, name, parameterNames);
  }

  function inactiveMemberStatement(
    statement: SyntaxNode | null | undefined,
    scope?: LexicalScope,
  ): boolean {
    if (statementBranch(statement)?.taken === false) return true;
    const body = statement?.parent?.type === 'statement_block' ? statement.parent : statement;
    const loop = body?.parent;
    const guard = loop?.type === 'else_clause' ? loop.parent : loop;
    if (scope && guard?.type === 'if_statement')
      return (
        inactiveMemberStatement(guard) ||
        selectedMemberArm(guard, scope) === (loop?.type === 'else_clause')
      );
    return (
      (loop?.type === 'for_statement' || loop?.type === 'while_statement') &&
      loop.childForFieldName('body')?.id === body?.id &&
      propertyValueNode(loop.childForFieldName('condition') ?? undefined)?.type === 'false'
    );
  }

  type MemberTest = NonNullable<ReceiverFacts['memberFallbacks']>[string];
  type FallbackMode = Extract<MemberTest, { name: string }>['mode'];
  let savedFallbacks:
    | { identifier: SyntaxNode; scope: LexicalScope; property: SyntaxNode; guarded?: SyntaxNode }[]
    | undefined;

  function freshReceiverRead(node: SyntaxNode, scope: LexicalScope, read: SyntaxNode) {
    const receiver = read.childForFieldName('object');
    if (receiver?.type !== 'identifier') return false;
    const name = canonicalTypeScriptName(receiver.text);
    const binding = constructed?.get(scope)?.get(name);
    if (binding?.childForFieldName('value')?.type !== 'new_expression') return false;
    const declaration = binding.parent;
    if (declaration?.namedChildCount !== 1) return false;
    // An earlier operand of this same expression may already have exposed the object.
    let parent = outerParenthesizedExpression(read).parent;
    while (parent?.type === 'binary_expression' && parent.id !== node.id)
      parent = outerParenthesizedExpression(parent).parent;
    if (parent?.id !== node.id) return false;
    const statement = outerParenthesizedExpression(node).parent;
    return (
      (statement?.type === 'expression_statement' ||
        (statement?.type === 'lexical_declaration' && statement.namedChildCount === 1)) &&
      priorSourceTest(statement, name, name)?.id === declaration.id
    );
  }

  function fallbackOperand(left: SyntaxNode | null | undefined, scope?: LexicalScope) {
    if (!left) return;
    if (left.type === 'identifier')
      return { name: canonicalTypeScriptName(left.text), read: rangeOf(left) };
    const receiver = left.childForFieldName('object');
    if (receiver?.type !== 'identifier') return;
    const key = scope
      ? writtenKey(left, scope)
      : staticKey(left.childForFieldName('property') ?? left.childForFieldName('index'));
    if (!key || key.includes('.')) return;
    const binding = scope && outerParenthesizedExpression(left).parent;
    const fresh =
      scope && binding?.type === 'variable_declarator' && freshReceiverRead(binding, scope, left);
    return {
      name: canonicalTypeScriptName(receiver.text) + '.' + key,
      read: rangeOf(left),
      ...(fresh && { fresh: true as const }),
    };
  }

  function recordFallbackRead(
    left: SyntaxNode | null,
    property: SyntaxNode,
    mode?: FallbackMode,
    fresh = false,
    scope?: LexicalScope,
  ) {
    const operand = fallbackOperand(left, scope);
    if (!receiverFacts || !operand) return false;
    receiverFacts.memberFallbacks ??= {};
    receiverFacts.memberFallbacks[rangeKey(rangeOf(property))] = {
      ...operand,
      ...(mode && { mode }),
      ...(fresh && { fresh: true }),
    };
    return true;
  }

  function recordAlternatives(
    identifier: SyntaxNode | null,
    property: SyntaxNode,
    a: SyntaxNode | null | undefined,
    b?: SyntaxNode | null,
    scope?: LexicalScope,
  ) {
    if (!receiverFacts || !identifier) return;
    const first = fallbackOperand(a, scope);
    const second = fallbackOperand(b, scope);
    if (!first || (b && !second)) return;
    receiverFacts.memberFallbacks ??= {};
    receiverFacts.memberFallbacks[rangeKey(rangeOf(property))] = {
      read: rangeOf(identifier),
      requires: second ? [first, second] : [first],
    };
    return true;
  }

  function fallbackTest(value: SyntaxNode) {
    for (let depth = 0; depth < 8; depth++) {
      const op = value.type === 'binary_expression' && choiceOperator(value);
      if (op !== '||' && op !== '??') return depth ? value : undefined;
      const operand = value.childForFieldName('left');
      const left = operand && receiverExpression(operand);
      if (!left) return;
      value = left;
    }
  }

  function fallbackArm(left: SyntaxNode, property: SyntaxNode, guarded: boolean) {
    if (left.type !== 'ternary_expression') return left;
    const a = left.childForFieldName('consequence');
    const b = left.childForFieldName('alternative');
    if (a && b && a.type === b.type && a.text === b.text) return a;
    if (a && b && !guarded) recordAlternatives(left, property, a, b);
  }

  function guardMode(
    guard: ReturnType<typeof guardedAssignment>,
    value?: SyntaxNode,
  ): FallbackMode | undefined {
    if (!guard) return;
    if (!guard.operator.startsWith('&&')) return 'keep';
    // One captured callback can hide an untracked alternative such as undefined.
    return value?.type === 'identifier' ? 'assign-binding' : 'assign';
  }

  function recordExposedChoice(value: SyntaxNode | null | undefined, property: SyntaxNode) {
    if (value?.type !== 'ternary_expression') return;
    const test = value.childForFieldName('condition');
    if (test?.type !== 'call_expression') return;
    const receiver = test.childForFieldName('function')?.childForFieldName('object');
    if (receiver?.type !== 'identifier') return;
    for (const field of ['consequence', 'alternative']) {
      const arm = value.childForFieldName(field);
      const read = arm && fallbackTest(arm);
      if (read?.childForFieldName('object')?.text === receiver.text) {
        recordFallbackRead(read, property, 'opaque');
        return;
      }
    }
  }

  function recordMemberFallback(node: SyntaxNode, scope: LexicalScope, property: SyntaxNode) {
    const guard = guardedAssignment(node);
    const rhs = node.childForFieldName('right');
    const value = rhs && receiverExpression(rhs);
    const test = guard?.test ?? (value && fallbackTest(value));
    const read = test && fallbackArm(test, property, !!guard);
    if (!read) {
      recordExposedChoice(value, property);
      return;
    }
    if (read.type === 'identifier') {
      savedFallbacks ??= [];
      savedFallbacks.push({ identifier: read, scope, property, guarded: guard && node });
      return;
    }
    if (read.type === 'assignment_expression') {
      recordFallbackRead(read.childForFieldName('left'), property, 'stored');
      return;
    }
    if (!guard && choiceOperator(read) === '&&') {
      const right = read.childForFieldName('right');
      recordAlternatives(right, property, read.childForFieldName('left'), right);
      return;
    }
    const sameRead =
      guard?.operator.startsWith('&&') && value && fallbackTest(value)?.text === read.text;
    if (guard && rhs && node.type === 'augmented_assignment_expression' && receiverFacts) {
      assignedFields ??= new Map();
      assignedFields.set(rangeKey(rangeOf(rhs)), null);
      receiverFacts.opaqueMemberWrites ??= {};
      receiverFacts.opaqueMemberWrites[rangeKey(rangeOf(node))] = true;
    }
    const fresh = freshReceiverRead(guard?.expression ?? node, scope, read);
    const mode = sameRead ? 'keep' : guardMode(guard, value);
    if (recordFallbackRead(read, property, mode, fresh) && guard)
      return outerParenthesizedExpression(guard.expression);
  }

  let fallbackInitializers: Map<LexicalScope, Map<string, SyntaxNode>> | undefined;
  function recordMutableInitializer(node: SyntaxNode, scope: LexicalScope, value: SyntaxNode) {
    const name = node.childForFieldName('name');
    if (name?.type !== 'identifier') return;
    fallbackInitializers ??= new Map();
    const bindings = fallbackInitializers.get(scope) ?? new Map<string, SyntaxNode>();
    bindings.set(canonicalTypeScriptName(name.text), value);
    fallbackInitializers.set(scope, bindings);
  }

  // A negated test establishes a truthy value on the skipped path.
  function defaultsMissingValue(write: SyntaxNode, name: string, read: SyntaxNode) {
    const branch = argumentBranch(write);
    if (
      !branch ||
      branch.opposite ||
      singleBranch(branch.branch)?.id !== write.parent?.id ||
      !reachesUse(branch.statement, read)
    )
      return;
    const test = unwrapWriteTarget(branch.statement.childForFieldName('condition'));
    if (test?.type !== 'unary_expression' || test.firstChild?.type !== '!') return;
    const left = unwrapWriteTarget(test.childForFieldName('argument'));
    return left?.type === 'identifier' && canonicalTypeScriptName(left.text) === name;
  }

  function savedInput(input: LocatedNode, owner: LexicalScope) {
    if (input.scope === owner) return input.node;
    if (input.node.type === 'identifier') return outerOperand(input.node, input.scope, owner);
  }

  function savedInputs(
    local: SyntaxNode[],
    scope: LexicalScope,
    name: string,
    read: SyntaxNode,
    initial: SyntaxNode | undefined,
  ) {
    // Reuse the same tuple slots, branch joins and lexical owners as receiver copies.
    const pending: LocatedNode[] = [];
    const complete = localReceiverInputs(local, scope, name, read, pending);
    if (!pending.length) return { value: initial };
    const first = savedInput(pending[0], scope);
    if (!first) return;
    if (complete && pending.length === 1) return { value: first };
    if (complete && pending.length === 2) {
      const second = savedInput(pending[1], scope);
      return second && { first, second };
    }
    const prior = latestWrite(local, read);
    if (pending.length !== 1 || !prior || prior.endIndex > read.startIndex) return;
    const op = guardedAssignment(prior)?.operator;
    if (op === '||=' || op === '??=') return { value: initial };
    if (defaultsMissingValue(prior, name, read)) return { first };
    return { first: initial, second: first };
  }

  function savedOperandValue(
    read: SyntaxNode,
    scope: LexicalScope,
    property: SyntaxNode,
    use: SyntaxNode,
  ) {
    const name = canonicalTypeScriptName(read.text);
    if (bindingOwner(scope, name, escaped) !== scope) return;
    literalWrites ??= indexBindingWrites(bindingWrites);
    const mutations = literalWrites.get(scope)?.get(name);
    const initial =
      conditionValues?.get(scope)?.get(name) ?? fallbackInitializers?.get(scope)?.get(name);
    if (!mutations) return initial;
    const local = mutations.get(propertyBody(scope));
    if (local && mutations.size === 1 && local.length <= MAX_TESTS_PER_RECEIVER) {
      const inputs = savedInputs(local, scope, name, read, initial);
      if (inputs?.value) return inputs.value;
      if (inputs?.first && recordAlternatives(use, property, inputs.first, inputs.second)) return;
    }
    // A closure or an unproved branch can install a different callback.
    recordFallbackRead(read, property, 'opaque');
  }

  function savedChoice(arm: SyntaxNode | null, scope: LexicalScope) {
    if (arm?.type !== 'identifier') return arm;
    const name = canonicalTypeScriptName(arm.text);
    const value = fallbackInitializers?.get(scope)?.get(name);
    if (!value || value.endIndex > arm.startIndex) return arm;
    literalWrites ??= indexBindingWrites(bindingWrites);
    const changes = literalWrites.get(scope)?.get(name);
    if (!changes) return value;
    const local = changes.get(propertyBody(scope));
    return local &&
      changes.size === 1 &&
      !latestWrite(local, arm) &&
      !loopWriteBoundary(arm, scope.node)
      ? value
      : arm;
  }

  function capturedFallback(
    identifier: SyntaxNode,
    scope: LexicalScope,
    property: SyntaxNode,
    saved: ReceiverBinding,
  ) {
    const receiver = saved.value?.childForFieldName('object');
    if (
      !saved.value ||
      receiver?.type !== 'identifier' ||
      propertyBody(saved.owner) !== propertyBody(scope)
    )
      return;
    const name = canonicalTypeScriptName(receiver.text);
    const owner = bindingOwner(saved.owner, name, escaped);
    if (owner && bindingOwner(scope, name, escaped) === owner)
      return recordAlternatives(identifier, property, saved.value, undefined, saved.owner);
    recordFallbackRead(identifier, property, 'opaque');
  }

  function savedOperand(
    identifier: SyntaxNode,
    scope: LexicalScope,
    property: SyntaxNode,
    saved: ReturnType<typeof stableBinding>,
  ) {
    if (
      saved?.owner === module &&
      saved.read?.id === identifier.id &&
      importedValues?.has(saved.name)
    )
      return recordFallbackRead(identifier, property);
    if (saved?.value && saved.owner !== scope)
      return capturedFallback(identifier, scope, property, saved);
    const alias = saved?.owner === scope && saved.readScope === scope ? saved.read : undefined;
    const value =
      saved?.value ?? savedOperandValue(alias ?? identifier, scope, property, identifier);
    if (!value || value.endIndex > identifier.startIndex) return;
    if (value.type === 'ternary_expression')
      return recordAlternatives(
        identifier,
        property,
        savedChoice(value.childForFieldName('consequence'), scope),
        savedChoice(value.childForFieldName('alternative'), scope),
      );
    recordFallbackRead(value, property, undefined, false, scope);
  }

  function resolveSavedFallbacks() {
    if (!savedFallbacks) return;
    for (const { identifier, scope, property, guarded } of savedFallbacks) {
      const saved = stableBinding(identifier, scope);
      if (!guarded) {
        savedOperand(identifier, scope, property, saved);
        continue;
      }
      if (!saved?.value || saved.owner !== scope) continue;
      const guard = guardedAssignment(guarded);
      if (
        guard?.operator === '&&' &&
        !methodWriteOffset(scope, guarded, outerParenthesizedExpression(guard.expression))
      )
        continue;
      if (!recordFallbackRead(saved.value, property, guardMode(guard))) continue;
      uncertainCopies?.delete(rangeKey(rangeOf(property)));
      if (receiverFacts?.opaqueMemberWrites)
        delete receiverFacts.opaqueMemberWrites[rangeKey(rangeOf(guarded))];
    }
  }

  function assignedMethodKey(
    target: SyntaxNode,
    scope: LexicalScope,
    owner: LexicalScope,
    receiver: SyntaxNode,
    name: string,
    node: SyntaxNode,
    resolved?: string,
  ) {
    // Only constructed receivers have the assignment history used to prove
    // a logical write. Object literals retain their reaching alternatives.
    const instance = constructed?.get(owner)?.has(name);
    if (node.type === 'augmented_assignment_expression' && !instance) return;
    const property = target.childForFieldName('property') ?? target.childForFieldName('index');
    if (!property) return;
    const anchor = embeddedMemberWrite(node);
    if (anchor === null || inactiveMemberStatement(anchor?.parent, scope)) {
      omitRegistration(node);
      return uncertainCopy(property);
    }
    const method = resolved ?? directWriteKey(property, name, target, scope);
    if (!method || method.includes('.')) return;
    const guarded =
      maySelect && receiverFacts && instance
        ? recordMemberFallback(node, scope, property)
        : undefined;
    if (uncertainMemberSource(owner, name, receiver, property, method, node, anchor ?? guarded))
      uncertainCopy(property);
    return method;
  }

  // A saved method observes its value at the read, before later assignments.
  function recordQualifiedWrite(
    node: SyntaxNode,
    scope: LexicalScope,
    raw: SyntaxNode,
    resolved?: string,
  ) {
    const target = raw.type === 'parenthesized_expression' ? unwrapWriteTarget(raw) : raw;
    if (!target) return;
    const member = target.type === 'member_expression' || target.type === 'subscript_expression';
    const statement = outerParenthesizedExpression(node).parent;
    if (!member && !constructed && !accessorNames) return;
    const receiver = unwrapWriteTarget(target.childForFieldName('object') ?? target);
    if (receiver?.type !== 'identifier') return;
    const name = canonicalTypeScriptName(receiver.text);
    const owner = member ? memberWriteOwner(scope, receiver, name) : scope;
    // The closure invocation determines which captured writes took effect,
    // including assignments evaluated before the first yield or await.
    if (statement?.type !== 'expression_statement' && (!member || !owner.names.has(name))) return;
    if (target.type === 'identifier' && accessorNames) recordAccessorAlias(node, target, scope);
    let key = name;
    if (member) {
      const method = assignedMethodKey(target, scope, owner, receiver, name, node, resolved);
      if (!method) return;
      key += '.' + method;
    } else if (
      constructed?.get(scope)?.get(name)?.parent?.parent?.id !== statement?.parent?.id ||
      !newExprConstructorName(node.childForFieldName('right'))
    )
      return;
    const updates = callableUpdates(owner);
    updates[key] ??= [];
    updates[key].push(rangeOf(node));
  }
  let inactiveMemberReceivers: Set<number> | undefined;

  function omitRegistration(node: SyntaxNode) {
    // Preserve the RHS as a lexical read, even if no call can observe it.
    const value = node.childForFieldName('right');
    if (!value) return;
    assignedFields ??= new Map();
    assignedFields.set(rangeKey(rangeOf(value)), null);
  }

  type MemberStores = NonNullable<ReturnType<typeof guardedMemberStores>>;
  let guardedLoops: { scope: LexicalScope; writes: MemberStores }[] | undefined;
  let countedStores: Map<number, { taken: boolean; owner: number }> | undefined;
  let counterKeys: Map<number, string> | undefined;
  function recordEnclosedStores(node: SyntaxNode, scope: LexicalScope) {
    if (!literals || (!hasPropertyWrites && !indexedAssignments)) return;
    const parent = node.parent;
    if (parent?.type !== 'statement_block' && parent?.type !== 'program') return;
    if (!isDefinitePropertyBody(parent, definiteBodies)) return;
    if (node.type === 'for_statement') {
      const store = countedMemberStore(node);
      if (store && !store.guard) {
        countedStores ??= new Map();
        countedStores.set(store.statement.id, { taken: store.taken, owner: parent.id });
        if (store.key) {
          counterKeys ??= new Map();
          counterKeys.set(store.key.id, store.key.name);
        }
      }
    }
    const writes = guardedMemberStores(node, undefined, literalBindings, literalMemberSlot);
    if (!writes) return;
    if (!writes.guard) return publishMemberStores(writes, true);
    guardedLoops ??= [];
    guardedLoops.push({ scope, writes });
  }

  // Replay a single local assignment only at its statement. The receiver
  // may be allocated between the assignment and the first tested store.
  function parameterChange(
    node: SyntaxNode,
    change: SyntaxNode | undefined,
    writes: readonly SyntaxNode[],
  ) {
    if (writes.length !== 1 || writes[0].type !== 'assignment_expression') return;
    const write = outerParenthesizedExpression(writes[0]);
    const direct = write.parent;
    if (direct?.type !== 'expression_statement') return;
    const branch = expressionBranch(write);
    const statement =
      branch && !branch.opposite && singleBranch(branch.branch)?.id === direct.id
        ? branch.statement
        : direct;
    if (statement.id === previousWriteStatement(node)?.id) return { change: statement };
    if (statement.id === nextStatement(node)?.id) return { change, followingWriteId: statement.id };
    const allocation = previousWriteStatement(change ?? node);
    if (
      allocation?.type === 'lexical_declaration' &&
      previousWriteStatement(allocation)?.id === statement.id
    )
      return { change, beforeAllocation: statement };
  }

  // A skipped initializer can leave an adjacent store in effect. Resolve
  // its condition separately, in the same lexical scope.
  function fixedMemberGuard(
    node: SyntaxNode,
    scope: LexicalScope,
    condition: SyntaxNode,
    taken: boolean,
  ) {
    const prior = previousWriteStatement(node);
    const next = prior?.type === 'if_statement' ? prior : nextStatement(node);
    const adjacent = next?.type === 'expression_statement' ? nextStatement(next) : next;
    const test = adjacent?.type === 'if_statement' && adjacent.childForFieldName('condition');
    if (!test) return { condition, taken };
    const change = adjacent === prior ? prior : undefined;
    const parameter = parameterGuardEvidence(scope, test);
    if (parameter?.local && !hasDirectEval && !options.returnedCallables?.dynamicScopes) {
      const replay = parameterChange(node, change, parameter.local);
      if (replay) return { condition, taken, flag: parameter.test.name, ...replay };
    }
    if (adjacent !== next) return { condition, taken };
    if (parameter && !parameter.local)
      return { condition, taken, flag: parameter.test.name, change };
    const outcome = memberCondition(test, scope);
    if (outcome === undefined) return { condition, taken };
    return { condition, taken, change, adjacent: { condition: test, taken: outcome } };
  }

  // Only ordinary properties of a fresh object can be changed without
  // invoking user code. A setter could change the tested parameter.
  function recordMemberPaths(
    node: SyntaxNode,
    scope: LexicalScope,
    condition = node.childForFieldName('condition'),
    taken?: boolean,
  ) {
    const guard =
      taken === undefined
        ? parameterGuard(scope, condition)?.name
        : condition && fixedMemberGuard(node, scope, condition, taken);
    if (!guard) return;
    const writes = guardedMemberStores(node, guard, literalBindings, literalMemberSlot);
    if (!writes) return;
    publishMemberStores(writes);
    return true;
  }

  function conditionalMemberUse(statement: SyntaxNode | null) {
    const saved = statement?.type === 'lexical_declaration' ? statement : undefined;
    const declaration = saved?.firstNamedChild;
    const id = declaration?.childForFieldName('name');
    if (saved) {
      if (
        saved.firstChild?.type !== 'const' ||
        saved.namedChildCount !== 1 ||
        id?.type !== 'identifier'
      )
        return;
      statement = nextStatement(saved);
    }
    if (statement?.type !== 'return_statement' && statement?.type !== 'expression_statement')
      return;
    const call = unwrapWriteTarget(statement.firstNamedChild);
    if (call?.type !== 'call_expression') return;
    const callee = unwrapWriteTarget(call.childForFieldName('function'));
    if (!declaration || !id) return { call, target: callee };
    const name = canonicalTypeScriptName(id.text);
    if (callee?.type === 'identifier' && canonicalTypeScriptName(callee.text) === name)
      return { call, name, target: declaration.childForFieldName('value') };
  }

  function registerConditionalMember(
    statement: SyntaxNode | null,
    field: SyntaxNode,
    write: SyntaxNode | undefined,
    dataMember: NonNullable<ReturnType<typeof guardedMemberStores>>['dataMember'],
    copied?: SyntaxNode,
  ) {
    if (!options.returnedCallables) return;
    const use = conditionalMemberUse(statement);
    if (!use) return;
    const member = dataMember(use.target);
    if (member?.field !== field) return;
    const original = copied ?? literalCallable(field);
    // Direct identifier fields participate in ordinary property dispatch.
    if (
      !original ||
      (!copied &&
        !use.name &&
        (original.type === 'identifier' || original.type === 'shorthand_property_identifier'))
    )
      return;
    if (copied?.parent?.type === 'return_statement') captureCallableRead(copied);
    const initial = copied ? assignedMemberRange(original) : rangeOf(original);
    if (!write) return supplyMemberAlternatives(use, member, [initial]);
    const right = write.childForFieldName('right');
    if (right) supplyMemberAlternatives(use, member, [initial, assignedMemberRange(right)]);
  }

  // An immediate branch alias is registered at its initializer. The
  // selected arm of a ternary is registered on the complete expression.
  function assignedMemberRange(value: SyntaxNode) {
    const at = rangeOf(value);
    const alias = value.type === 'identifier' ? assignedFields?.get(rangeKey(at)) : undefined;
    return alias?.range ?? at;
  }

  function supplyMemberAlternatives(
    use: NonNullable<ReturnType<typeof conditionalMemberUse>>,
    member: { key: string; name: string },
    ranges: Range[],
  ) {
    const facts = options.returnedCallables;
    if (!facts) return;
    facts.conditionalMembers ??= {};
    facts.conditionalMembers[rangeKey(rangeOf(use.call))] = ranges.map((range) => ({
      name: use.name ?? member.key,
      owner: member.name,
      source: rangeKey(range),
    }));
  }

  function publishMemberStores(
    { writes, next, dataMember, spread }: MemberStores,
    innerBlock = false,
  ) {
    writes.forEach((entries, field) => {
      let covered = 0;
      let active;
      let earlier;
      for (let i = entries.length - 1; i >= 0; i--) {
        const { paths, write, choice } = entries[i];
        if (!(paths & ~covered)) {
          // A nested initializer can also seed a bound-member copy. Keep
          // the RHS read, but neither route can publish this overwritten value.
          omitRegistration(write);
          uncertainCopy(entries[i].slot.property);
          continue;
        }
        if (choice)
          registerSelectedMember(write.childForFieldName('right'), choice.value, choice.selected);
        if (active && (spread || next?.type === 'lexical_declaration'))
          earlier = write.childForFieldName('right');
        active ??= entries[i];
        covered |= paths;
      }
      // An extracted callback or a spread may retain both writes. Supply
      // each source at its assignment, before a later edit changes the field.
      if (covered !== 3 || earlier) {
        const copied = earlier ?? (spread ? literalCallable(field) : undefined);
        registerConditionalMember(next, field, active?.write, dataMember, copied);
      }
      if (covered !== 3) return;
      // A nested initializer registers its seed inside its block. Carry
      // only the reaching source to the immediate use outside that scope.
      const source = innerBlock && active?.paths === 3 && active.write.childForFieldName('right');
      if (source) registerConditionalMember(next, field, undefined, dataMember, source);
      const { receiver, property, key } = entries[0].slot;
      const straight = syntheticCapture(
        '@reference.property-owner-straight',
        receiver,
        'standalone',
      );
      // The selected value of an immediate alias belongs to its declarator.
      // Clear the old field at the binding name, before reading the initializer.
      const binding = entries[0].choice?.selected.parent?.childForFieldName('name');
      clearAssignedProperty(receiver, property, key, rangeOf(binding ?? property), straight);
    });
  }

  function recordInactiveWrite(node: SyntaxNode) {
    omitRegistration(node);
    inactiveMemberReceivers ??= new Set();
    for (const member of memberWrites) {
      const receiver = unwrapWriteTarget(member.childForFieldName('object'));
      if (receiver) inactiveMemberReceivers.add(receiver.id);
    }
    memberWrites.length = 0;
  }

  // A single known assignment to the parameter can rule out a key. An
  // intervening or deferred write leaves the selection unproved.
  function indexChoices(choice: SyntaxNode, allocation: SyntaxNode, scope: LexicalScope) {
    const parameter = parameterGuardEvidence(scope, choice.childForFieldName('condition'));
    if (!parameter) return;
    const { test: guard, local } = parameter;
    const yes = staticKey(unwrapWriteTarget(choice.childForFieldName('consequence')));
    const no = staticKey(unwrapWriteTarget(choice.childForFieldName('alternative')));
    if (!yes || !no) return;
    if (!local) return [yes, no];
    const previous = previousBindingWrite(local, choice, guard.name);
    if (!previous) return [yes, no];
    const before = previous.parent;
    if (
      previous.type !== 'assignment_expression' ||
      before?.type !== 'expression_statement' ||
      nextStatement(before)?.id !== allocation.id
    )
      return;
    const value = previous.childForFieldName('right');
    const known = value && literalCondition(value);
    if (known !== undefined) return [Boolean(known) !== guard.negated ? yes : no];
  }

  // Retain alternatives for this exact read without assigning a runtime
  // key to the write. Both keys must refer to own data properties.
  let indexAlternatives: LocatedNode[] | undefined;
  // A direct write between the allocation and the key choice supplies
  // the value on paths where the chosen key is different.
  function priorIndexWrite(statement: SyntaxNode) {
    const before = previousWriteStatement(statement);
    if (!before) return;
    let branch = before;
    let guard;
    if (before.type === 'if_statement') {
      guard = conditionName(before.childForFieldName('condition'));
      const yes = before.childForFieldName('consequence');
      if (!guard || !yes || before.childForFieldName('alternative')) return;
      branch = yes;
    }
    if (branch.type !== 'expression_statement') return;
    const write = unwrapWriteTarget(branch.firstNamedChild);
    if (write?.type !== 'assignment_expression') return;
    const slot = literalMemberSlot(write.childForFieldName('left'));
    const value = write.childForFieldName('right');
    if (slot && value?.type === 'identifier')
      return { statement: before, write, slot, value, guard };
  }

  // A receiver alias and the key can be declared in either order. Follow
  // only adjacent declarations back to the allocation with no intervening code.
  function indexWriteOrigin(statement: SyntaxNode, index: SyntaxNode) {
    let choice = unwrapWriteTarget(index);
    let prior = priorIndexWrite(statement);
    let owner = priorMemberBinding(prior?.statement ?? statement);
    let alias: { name: string; source: string } | undefined;
    for (let step = 0; step < 2 && owner && owner.value.type !== 'object'; step++) {
      const value = unwrapWriteTarget(owner.value);
      if (choice?.type === 'identifier' && owner.name === canonicalTypeScriptName(choice.text))
        choice = value;
      else if (!alias && value?.type === 'identifier')
        alias = { name: owner.name, source: canonicalTypeScriptName(value.text) };
      else return;
      const store = prior ? undefined : priorIndexWrite(owner.statement);
      prior ??= store;
      owner = priorMemberBinding(store?.statement ?? owner.statement);
    }
    if (choice?.type !== 'ternary_expression' || owner?.value.type !== 'object') return;
    return { owner, choice, prior, alias };
  }

  function indexWriteReceiver(
    statement: SyntaxNode,
    index: SyntaxNode,
    writer: string,
    reader: string,
  ) {
    const origin = indexWriteOrigin(statement, index);
    if (!origin) return;
    const { owner, alias, prior } = origin;
    if (alias && alias.source !== owner.name) return;
    const matches = (name: string) => name === owner.name || name === alias?.name;
    if (matches(writer) && matches(reader) && (!prior || matches(prior.slot.name))) return origin;
  }
  function recordIndexChoice({ node, scope }: LocatedNode) {
    const index = node.childForFieldName('index');
    const receiver = unwrapWriteTarget(node.childForFieldName('object'));
    const write = outerParenthesizedExpression(node).parent;
    if (!index || !receiver || !write) return;
    const statement = outerParenthesizedExpression(write).parent;
    const right = write.childForFieldName('right');
    if (
      receiver.type !== 'identifier' ||
      !right ||
      unwrapWriteTarget(right)?.type !== 'identifier' ||
      statement?.type !== 'expression_statement' ||
      !isDefinitePropertyBody(statement.parent, definiteBodies)
    )
      return;
    const use = conditionalMemberUse(nextStatement(statement));
    const slot = use && literalMemberSlot(use.target);
    if (!use || !slot) return;
    const target = indexWriteReceiver(
      statement,
      index,
      canonicalTypeScriptName(receiver.text),
      slot.name,
    );
    if (!target) return;
    const result = indexWriteTargets(target, slot.key, write, right, scope);
    if (!result) return;
    const { ranges, overwritten } = result;
    if (overwritten) {
      omitRegistration(overwritten.write);
      uncertainCopy(overwritten.slot.property);
    }
    supplyMemberAlternatives(use, slot, ranges);
  }

  function indexWriteTargets(
    { owner, choice, prior }: NonNullable<ReturnType<typeof indexWriteOrigin>>,
    key: string,
    write: SyntaxNode,
    right: SyntaxNode,
    scope: LexicalScope,
  ) {
    const keys = indexChoices(choice, owner.statement, scope);
    const fields = keys && literalBindings(owner.value, filePath);
    const initial = literalCallable(fields?.get(key));
    if (!keys || !initial || keys.some((k) => !literalCallable(fields?.get(k)))) return;
    if (prior && !literalCallable(fields?.get(prior.slot.key))) return;
    const same = prior?.slot.key === key ? prior : undefined;
    // A guarded store is dead if the indexed assignment always replaces it
    // on the same arm of the same parameter.
    if (same?.guard) {
      const guard = conditionName(choice.childForFieldName('condition'));
      if (
        keys.length !== 2 ||
        write.type !== 'assignment_expression' ||
        guard?.name !== same.guard.name ||
        keys[guard.negated === same.guard.negated ? 0 : 1] !== key
      )
        return;
    }
    const original = same?.guard ? initial : (same?.value ?? initial);
    const ranges = indexedMemberValues(write, original, right, scope, keys, key);
    if (!ranges) return;
    const source = same && rangeKey(rangeOf(same.value));
    return {
      ranges,
      overwritten: source && ranges.some((r) => rangeKey(r) === source) ? undefined : same,
    };
  }

  function indexedMemberValues(
    write: SyntaxNode,
    original: SyntaxNode,
    right: SyntaxNode,
    scope: LexicalScope,
    keys: readonly string[],
    key: string,
  ) {
    const applied = appliesIndexAssignment(write, original, scope);
    if (applied === undefined) return;
    if (!applied || !keys.includes(key)) return [rangeOf(original)];
    // The parser emits a reference for direct stores. A computed logical
    // assignment needs that same read only on the path that takes the RHS.
    const augmented = write.type === 'augmented_assignment_expression';
    const source = augmented ? unwrapWriteTarget(right) : right;
    if (!source) return;
    if (augmented) captureCallableRead(source);
    const targets = [rangeOf(source)];
    if (keys.some((k) => k !== key)) targets.push(rangeOf(original));
    return targets;
  }

  function appliesIndexAssignment(write: SyntaxNode, original: SyntaxNode, scope: LexicalScope) {
    if (write.type === 'assignment_expression') return true;
    if (write.type !== 'augmented_assignment_expression') return;
    // An existing function is truthy and cannot be nullish. An identifier
    // alone does not prove that the property currently contains one.
    const value =
      original.type === 'identifier' || original.type === 'shorthand_property_identifier'
        ? stableBinding(original, scope)?.value
        : original;
    if (!value || !FUNCTION_TYPES.has(value.type)) return;
    const op = write.childForFieldName('operator')?.type;
    if (op === '||=' || op === '??=') return false;
    if (op === '&&=') return true;
  }

  type KeyStore = NonNullable<ReturnType<typeof optionalKeyStore>>;
  let optionalStores: { scope: LexicalScope; key: KeyStore }[] | undefined;
  function optionalMemberStore({ scope, key }: { scope: LexicalScope; key: KeyStore }) {
    if (key.absent?.type === 'undefined' && bindingOwner(scope, 'undefined', escaped)) return;
    if (key.flag && !isParameter(propertyBody(scope), key.flag, parameterNames)) return;
    const value = key.write.childForFieldName('right');
    const selected = value?.type === 'identifier' && stableValue(value, scope);
    if (!selected || !FUNCTION_TYPES.has(selected.type)) return;
    const writes = guardedMemberStores(
      key.start,
      key.flag,
      literalBindings,
      literalMemberSlot,
      key,
    );
    if (!writes) return;
    publishMemberStores(writes);
    const use = conditionalMemberUse(writes.next);
    const member = use && writes.dataMember(use.target);
    if (member && !writes.writes.has(member.field))
      registerConditionalMember(writes.next, member.field, undefined, writes.dataMember);
  }
  function captureKeyStore(statement: SyntaxNode, node: SyntaxNode, scope: LexicalScope) {
    const key = optionalKeyStore(statement, node);
    if (key && isDefinitePropertyBody(key.statement.parent, definiteBodies)) {
      optionalStores ??= [];
      optionalStores.push({ scope, key });
    }
  }
  function recordMemberWrites(node: SyntaxNode, scope: LexicalScope) {
    const statement = outerParenthesizedExpression(node).parent;
    if (inactiveMemberStatement(statement, scope)) return recordInactiveWrite(node);
    if (
      literals &&
      (statement?.type === 'member_expression' || statement?.type === 'sequence_expression')
    ) {
      captureKeyStore(statement, node, scope);
    }
    if (literals && statement?.type === 'binary_expression') {
      const parent = statement.parent;
      const guard = guardedAssignment(node);
      if (
        parent?.type === 'expression_statement' &&
        guard &&
        isDefinitePropertyBody(parent.parent, definiteBodies)
      )
        recordMemberPaths(parent, scope, guard.test);
    }
    if (narrowing && guardedMembers)
      narrowing.writes.push({ node, scope, names: memberWrites.slice() });
    for (const member of memberWrites) {
      const receiver = unwrapWriteTarget(member.childForFieldName('object'));
      rememberMethodWrite(node, scope, receiver, member);
      if (hasBind || literals) recordAliasWrite(receiver, scope, node.startIndex, node);
    }
    memberWrites.length = 0;
  }
  type PendingKey = LocatedNode & { write?: { key: string | null } };
  let pendingKeys: PendingKey[] | undefined;
  let objectAccessors: LocatedNode[] | undefined;
  let accessorNames: Set<string | undefined> | undefined;
  let letAccessorCopies: Map<LexicalScope, Map<string, SyntaxNode>> | undefined;
  let accessorKeys: ReturnType<typeof literalAccessorKeys>;
  let accessorWrites: Map<string, Map<string, LocatedNode | undefined>> | undefined;
  let indexedAssignments: Map<string, { index: number; match: CaptureMatch }> | undefined;
  function directWriteKey(
    property: SyntaxNode | null,
    name: string,
    target: SyntaxNode,
    scope: LexicalScope,
  ) {
    const key = staticKey(property);
    if (key && (accessorNames?.has(name) || accessorNames?.has(undefined))) {
      pendingKeys ??= [];
      pendingKeys.push({ node: target, scope });
    }
    return key;
  }
  function recordIndexedWrite(target: SyntaxNode | null, scope: LexicalScope, wrapped = false) {
    if (!receiverFacts || !target) return;
    const index = target.childForFieldName('index');
    const key = staticKey(index ?? target.childForFieldName('property'));
    // A cast on the receiver can hide its binding from the ordinary write site.
    const named = !wrapped && key !== undefined;
    if (named && key !== '[Symbol.hasInstance]') return;
    const object = target.childForFieldName('object');
    const receiver = unwrapWriteTarget(object);
    if (!receiver || (named && receiver.id === object?.id)) return;
    const name =
      receiver.type === 'identifier'
        ? canonicalTypeScriptName(receiver.text)
        : qualifiedHeritageName(receiver);
    if (!name) return;
    const write = {
      scope: makeScopeId({ filePath, range: scope.anchor.range, kind: scope.kind }),
      key: key ?? null,
      write: rangeOf(target),
      receiver: name,
    };
    receiverFacts.staticMemberBlockers ??= [];
    receiverFacts.staticMemberBlockers.push(write);
    // Resolve const keys after all lexical declarations and writes are known.
    if (isLexicalPropertyKey(index)) {
      pendingKeys ??= [];
      pendingKeys.push({ node: target, scope, write });
    }
  }
  function recordDeletion(node: SyntaxNode, scope: LexicalScope) {
    if (node.childForFieldName('operator')?.type !== 'delete') return;
    const member = node.childForFieldName('argument');
    const target = unwrapWriteTarget(member);
    recordIndexedWrite(target, scope, true);
    const receiver = target?.childForFieldName('object');
    if (target && receiver?.type === 'this') rememberMethodWrite(node, scope, receiver, target);
    else if (mayAssign) assignReceiver(scope, receiver, target);
    // Only an immediate property access changes the declared flow type.
    if (narrowing && guardedMembers && member?.type === 'member_expression')
      narrowing.writes.push({ node, scope, names: [member] });
  }
  function recordObjectAccessor(node: SyntaxNode, scope: LexicalScope) {
    if (node.type !== 'method_definition') return;
    const literal = parentById.get(node.id);
    if (literal?.type !== 'object') return;
    if (!hasMethodModifier(node, 'get') && !hasMethodModifier(node, 'set')) return;
    objectAccessors ??= [];
    objectAccessors.push({ node, scope });
    const declaration = parentById.get(literal.id);
    const name =
      declaration?.type === 'variable_declarator' && declaration.childForFieldName('name');
    accessorNames ??= new Set();
    accessorNames.add(name?.type === 'identifier' ? canonicalTypeScriptName(name.text) : undefined);
  }
  // This is only a candidate filter. The write still has to resolve to
  // the exact object after lexical claims and assignments are known.
  function recordAccessorAlias(node: SyntaxNode, name: SyntaxNode, scope: LexicalScope) {
    if (!accessorNames) return;
    const field = node.type === 'variable_declarator' ? 'value' : 'right';
    const value = propertyValueNode(node.childForFieldName(field) ?? undefined);
    const prototype = literalPrototype(value);
    const source = prototype ?? value;
    if (source?.type !== 'identifier') return;
    if (!accessorNames.has(undefined) && !accessorNames.has(canonicalTypeScriptName(source.text)))
      return;
    const alias = canonicalTypeScriptName(name.text);
    accessorNames.add(alias);
    if (prototype) return;
    // Inferred let bindings already have an ordered PendingLocal.
    if (
      node.parent?.childForFieldName('kind')?.type !== 'let' ||
      (!node.childForFieldName('type') && !hasDeclaredType?.(node.parent))
    )
      return;
    letAccessorCopies ??= new Map();
    const copies = letAccessorCopies.get(scope) ?? new Map();
    copies.set(alias, source);
    letAccessorCopies.set(scope, copies);
  }
  function accessorKey(node: SyntaxNode, scope: LexicalScope) {
    const operand = unwrapLiteral(node.childForFieldName('name'));
    const key = operand?.type === 'identifier' ? stableValue(operand, scope) : operand;
    return staticKey(key ?? null);
  }
  function literalAccessorKeys() {
    if (!objectAccessors) return;
    const keys = new Map<string, Set<string | undefined>>();
    for (const { node, scope } of objectAccessors) {
      const literal = node.parent;
      if (!literal) continue;
      const id = rangeKey(rangeOf(literal));
      const names = keys.get(id) ?? new Set<string | undefined>();
      names.add(accessorKey(node, scope));
      keys.set(id, names);
    }
    return keys;
  }
  // A plain local assignment to itself preserves the previous value.
  // Stay within the alias budget even on generated chains of copies.
  function previousBindingWrite(writes: readonly SyntaxNode[], at: SyntaxNode, name: string) {
    let i = firstWriteIndex(writes, at.startIndex);
    for (let remaining = 8; i > 0 && remaining > 0; remaining--) {
      const write = writes[i - 1];
      if (
        write.type !== 'assignment_expression' ||
        write.childForFieldName('left')?.type !== 'identifier'
      )
        break;
      const source = write.childForFieldName('right');
      const same = source?.type === 'identifier' && canonicalTypeScriptName(source.text) === name;
      if (!same && statementBranch(write.parent)?.taken !== false) break;
      i--;
    }
    return writes[i - 1];
  }
  function currentLiteral(binding: NonNullable<ReturnType<typeof stableBinding>>) {
    const { owner, name } = binding;
    const local = assigned?.get(name)?.get(owner);
    if (
      !local ||
      !binding.read ||
      local.initializer?.type === 'new_expression' ||
      local.initializer?.type === 'call_expression'
    )
      return;
    if (local.declaration.endIndex > binding.read.startIndex) return;
    if (!local.writes.length) return local.initializer;
    if (propertyBody(owner) !== propertyBody(binding.readScope)) return;
    const write = previousBindingWrite(local.writes, binding.read, name);
    if (!write) return local.initializer;
    if (
      write.endIndex > binding.read.startIndex ||
      write.parent?.type !== 'expression_statement' ||
      write.parent.parent?.id !== local.declaration.parent?.parent?.id
    )
      return;
    return assignedValue(write, name, false);
  }
  function literalOwner(binding: ReturnType<typeof stableBinding>, depth = 0): string | undefined {
    if (!binding || depth > 8) return;
    const value = binding.value ?? currentLiteral(binding);
    const { owner, name } = binding;
    if (value) return literalAllocation(value, owner, depth);
    const source = letAccessorCopies?.get(owner)?.get(name);
    const mutable = mutableBindings.get(name)?.get(owner);
    if (!source && (mutable?.shared || mutable?.fresh?.text !== 'let')) return;
    literalWrites ??= indexBindingWrites(bindingWrites);
    if (literalWrites.get(owner)?.has(name)) return;
    if (source) return literalOwner(stableBinding(source, owner), depth + 1);
    if (mutable?.fresh) return rangeKey(mutable.fresh.range);
  }
  function literalAllocation(value: SyntaxNode | undefined, scope: LexicalScope, depth = 0) {
    if (value?.type === 'object') return rangeKey(rangeOf(value));
    if (value?.type === 'identifier') return literalOwner(stableBinding(value, scope), depth + 1);
  }
  function emptySetter(method: SyntaxNode) {
    if (
      !hasMethodModifier(method, 'set') ||
      method.childForFieldName('body')?.namedChildCount !== 0
    )
      return false;
    const parameter = method.childForFieldName('parameters')?.firstNamedChild;
    if (parameter?.type === 'identifier') return true;
    return (
      parameter?.type === 'required_parameter' &&
      !parameter.childForFieldName('value') &&
      parameter.childForFieldName('pattern')?.type === 'identifier'
    );
  }
  function getterFunctions(value: SyntaxNode, scope: LexicalScope): SyntaxNode[] | undefined {
    while (value.type === 'ternary_expression') {
      const condition = value.childForFieldName('condition');
      if (!condition) return;
      const known = literalCondition(condition);
      const left = value.childForFieldName('consequence');
      const right = value.childForFieldName('alternative');
      if (!left || !right) return;
      if (known === undefined) {
        if (!stableParameterGuard(scope, condition)) return;
        return getterAlternatives(left, right, scope);
      }
      value = known ? left : right;
    }
    const fn = getterIdentifier(value, scope);
    if (fn) return [fn];
  }

  function getterAlternatives(left: SyntaxNode, right: SyntaxNode, scope: LexicalScope) {
    const a = getterIdentifier(left, scope);
    const b = getterIdentifier(right, scope);
    if (a && b) return a.id === b.id ? [a] : [a, b];
  }

  function getterIdentifier(value: SyntaxNode, scope: LexicalScope) {
    if (value.type !== 'identifier') return;
    const binding = stableBinding(value, scope);
    if (!binding || literalWrites?.get(binding.owner)?.has(binding.name)) return;
    const fn = binding.value ?? currentLiteral(binding);
    if (fn?.type === 'function_declaration') return fn;
    if (fn?.type === 'identifier' && fn.endIndex <= value.startIndex) {
      const target = stableBinding(fn, binding.owner);
      if (
        target?.value?.type === 'function_declaration' &&
        !literalWrites?.get(target.owner)?.has(target.name)
      )
        return target.value;
    }
  }

  function getterReturn(
    getter: SyntaxNode,
    value: SyntaxNode,
    scope: LexicalScope,
    call: SyntaxNode,
    key: string,
    chained = false,
  ) {
    literalWrites ??= indexBindingWrites(bindingWrites);
    const targets = getterFunctions(value, scope);
    if (!targets) return;
    const first = targets[0];
    const name = first.childForFieldName('name');
    if (
      !chained &&
      targets.length === 1 &&
      first.type === 'function_declaration' &&
      name?.text === value.text
    ) {
      return {
        name: canonicalTypeScriptName(name.text),
        at: rangeOf(value),
        method: rangeOf(getter),
      };
    }
    const facts = options.returnedCallables;
    if (!facts || !receiverFacts) return;
    // Restrict fallback registrations to exactly these lexical declarations.
    // A module can also contain unrelated data properties with this key.
    const inputs = [];
    for (const fn of targets) {
      const local = fn.childForFieldName('name');
      const owner = scopes.get(scopeKey(rangeOf(fn), 'Function'))?.parent;
      if (fn.type !== 'function_declaration' || !local || !owner) return;
      inputs.push({
        name: canonicalTypeScriptName(local.text),
        atRange: rangeOf(local),
        inScope: makeScopeId({ filePath, range: owner.anchor.range, kind: owner.kind }),
      });
    }
    const site = rangeKey(rangeOf(call));
    receiverFacts.invokedArgumentTargets ??= {};
    receiverFacts.invokedArgumentTargets[site] = inputs;
    facts.conditionalMembers ??= {};
    facts.conditionalMembers[site] = targets.map((fn) => ({
      name: key,
      source: rangeKey(rangeOf(fn)),
    }));
  }

  function nextGetterWrite(statement: SyntaxNode, write: LocatedNode, owner: LexicalScope) {
    const { node, scope } = write;
    const next = nextStatement(statement);
    if (!next) return;
    if (scope !== owner) {
      const fn = functionOwner(scope);
      if (fn.node?.id !== next.id || fn.node?.childForFieldName('body')?.namedChildCount !== 1)
        return;
      const invocation = literalActivation(fn, functionOwner(owner), node);
      if (invocation?.parent?.id === nextStatement(next)?.id) return invocation?.parent;
      return;
    }
    const assigned = node.parent;
    if (assigned?.type !== 'expression_statement') return;
    if (next.id === assigned.id) return assigned;
    // A const alias of this literal may be the receiver of the write.
    const receiver = node.childForFieldName('left')?.childForFieldName('object');
    const alias = next.firstNamedChild;
    if (
      next.namedChildCount === 1 &&
      next.firstChild?.type === 'const' &&
      alias?.childForFieldName('name')?.text === receiver?.text &&
      alias?.childForFieldName('value')?.type === 'identifier' &&
      nextStatement(next)?.id === assigned.id
    )
      return assigned;
  }

  function getterDescriptor(
    literal: SyntaxNode,
    key: string,
    scope: LexicalScope,
    statement: SyntaxNode,
  ) {
    const parent = literalPrototype(literal);
    if (parent) {
      const source = stableBinding(parent, scope)?.value;
      const prior = source && literalDeclaration(source);
      if (!source || !prior || nextStatement(prior)?.id !== statement.id) return;
      literal = source;
    }
    return getterPair(literal, (node) => accessorKey(node, scope) === key);
  }

  // A simple setter assignment can update the binding read by the getter.
  // Require its sole write and read the argument in the writer's scope.
  function writtenGetterValue(
    setter: SyntaxNode,
    value: SyntaxNode,
    write: LocatedNode,
    scope: LexicalScope,
  ) {
    if (emptySetter(setter)) return value;
    const target = setterTarget(setter);
    if (!target) return;
    const changes = replacements?.get(target.local)?.get(scope);
    if (
      changes?.declaration?.parent?.firstChild?.type !== 'let' ||
      changes.writes.length !== 1 ||
      changes.writes[0].id !== target.write.id
    )
      return;
    if (value.type === 'identifier' && canonicalTypeScriptName(value.text) === target.local) {
      if (write.scope !== scope) return;
      return propertyValueNode(write.node.childForFieldName('right') ?? undefined);
    }
    return value;
  }

  function adjacentGetterCall(
    call: SyntaxNode,
    scope: LexicalScope,
    binding: NonNullable<ReturnType<typeof stableBinding>>,
    key: string,
    write?: LocatedNode,
  ) {
    if (hasDirectEval || binding.owner !== scope || binding.value?.type !== 'object') return;
    const statement = literalDeclaration(binding.value);
    if (!statement) return;
    const before = write ? nextGetterWrite(statement, write, scope) : statement;
    if (!before || !followsCallSite(before, call)) return;
    const pair = getterDescriptor(binding.value, key, scope, statement);
    if (!pair) return;
    let value = getterExpression(pair.getter);
    if (!value) return;
    if (write) {
      if (
        !pair.setter ||
        propertyValueNode(write.node.childForFieldName('right') ?? undefined)?.type !== 'identifier'
      )
        return;
      value = writtenGetterValue(pair.setter, value, write, scope);
    }
    if (value) return getterReturn(pair.getter, value, scope, call, key);
  }
  function inheritedAccessor(binding: ReturnType<typeof stableBinding>) {
    const parent = literalPrototype(binding?.value);
    if (binding && parent) return literalOwner(stableBinding(parent, binding.owner));
  }

  function accessorOwner(
    binding: ReturnType<typeof stableBinding>,
    key: string,
    accessors?: NonNullable<ReturnType<typeof literalAccessorKeys>>,
  ) {
    function matches(owner: string) {
      if (!accessors) return true;
      const names = accessors.get(owner);
      return names?.has(key) || names?.has(undefined);
    }
    const owner = literalOwner(binding);
    if (owner) {
      if (matches(owner)) return owner;
      const parent = inheritedAccessor(binding);
      return parent && matches(parent) ? owner : undefined;
    }
    if (!binding?.read) return;
    const local = assigned?.get(binding.name)?.get(binding.owner);
    if (
      !local?.initializer ||
      local.writes.length !== 1 ||
      propertyBody(binding.owner) !== propertyBody(binding.readScope)
    )
      return;
    const [write] = local.writes;
    const path = argumentBranch(write);
    if (
      !path ||
      path.statement.parent?.id !== local.declaration.parent?.parent?.id ||
      path.statement.endIndex > binding.read.startIndex
    )
      return;
    // A conditional replacement can direct the same store to a setter
    // or a data property. Key this uncertainty to the write, not either object.
    const id = rangeKey(rangeOf(write));
    if (!accessors) return id;
    const prior = literalAllocation(local.initializer, binding.owner);
    const scope = scopes.get(scopeKey(rangeOf(path.branch), 'Block')) ?? binding.owner;
    const taken = literalAllocation(assignedValue(write, binding.name, false), scope);
    if (!prior || !taken) return;
    const effect = branchEffect(path);
    if ((effect !== 'written' && matches(prior)) || (effect !== 'prior' && matches(taken)))
      return id;
  }
  // A setter receives the value without installing it as a callable field.
  // Retain the RHS read while blocking both registration and copy edges.
  function suppressAccessorWrite(
    assignment: SyntaxNode,
    scope: LexicalScope,
    index: SyntaxNode,
    key: string,
    binding: ReturnType<typeof stableBinding>,
    accessors: NonNullable<ReturnType<typeof literalAccessorKeys>>,
  ) {
    const owner = accessorOwner(binding, key, accessors);
    if (!owner) return false;
    const right = assignment.childForFieldName('right');
    if (!right) return false;
    uncertainCopy(index);
    assignedFields ??= new Map();
    assignedFields.set(rangeKey(rangeOf(right)), null);
    accessorWrites ??= new Map();
    const receivers = accessorWrites.get(key) ?? new Map();
    receivers.set(owner, receivers.has(owner) ? undefined : { node: assignment, scope });
    accessorWrites.set(key, receivers);
    return true;
  }
  // The copy must precede a single unconditional store to the source.
  function originalLiteral(scope: LexicalScope, name: string, at: SyntaxNode) {
    const local = assigned?.get(name)?.get(scope);
    if (local?.initializer?.type !== 'object' || local.writes.length !== 1) return;
    const [write] = local.writes;
    if (local.declaration.endIndex > at.startIndex || write.startIndex < at.endIndex) return;
    const reset = replacementValue(local.declaration, write, name, false);
    if (reset?.type === 'object') return { initial: local.initializer, reset };
  }
  function writableLiteral(
    binding: NonNullable<ReturnType<typeof stableBinding>>,
    receiver: SyntaxNode,
    assignment: SyntaxNode,
  ) {
    if (binding.value) return binding.value.type === 'object';
    if (!binding.read) return false;
    const local = assigned?.get(binding.name)?.get(binding.owner);
    // A copy taken before the source is rebound retains the receiver
    // that was current at the read, just like an unmodified binding.
    if (binding.read.id !== receiver.id || local?.initializer?.type === 'identifier')
      return (
        !!local?.initializer &&
        (!local.writes.length ||
          (binding.read.id !== receiver.id &&
            !!originalLiteral(binding.owner, binding.name, binding.read))) &&
        methodWriteOffset(binding.owner, assignment) > 0 &&
        !!literalAllocation(local.initializer, binding.owner)
      );
    // A mutable literal can be replaced. Promote only a direct store
    // on its own binding, where property dispatch tracks those resets.
    const mutable = mutableBindings.get(binding.name)?.get(binding.owner);
    return (
      mutable?.fresh?.text === 'let' &&
      !mutable.shared &&
      methodWriteOffset(binding.owner, assignment) > 0 &&
      currentLiteral(binding)?.type === 'object'
    );
  }
  // Both branch joins and saved fields must use the same key, and only
  // after the lexical and receiver checks in resolveIndexedWrites.
  function indexedWriteKey(key: SyntaxNode) {
    const pending = indexedAssignments?.get(rangeKey(rangeOf(key)));
    return pending?.match['@reference.property-key']?.text || undefined;
  }
  function guardedMemberPath(assignment: SyntaxNode, scope: LexicalScope) {
    const write = outerParenthesizedExpression(assignment);
    const branch = expressionBranch(write);
    if (
      !branch ||
      singleBranch(branch.branch)?.id !== write.parent?.id ||
      !isDefinitePropertyBody(branch.statement.parent, definiteBodies)
    )
      return;
    if (stableParameterGuard(scope, branch.statement.childForFieldName('condition'))) return branch;
  }
  function parameterGuardEvidence(scope: LexicalScope, condition: SyntaxNode | null) {
    const owner = propertyBody(scope);
    const test = parameterGuard(owner, condition);
    if (!test || bindingOwner(scope, test.name, escaped) !== owner) return;
    if (bindingWrites.length) literalWrites ??= indexBindingWrites(bindingWrites);
    const changes = literalWrites?.get(owner)?.get(test.name);
    if (!changes) return { test };
    const local = changes.get(owner);
    if (local && changes.size === 1) return { test, local };
  }
  function stableParameterGuard(scope: LexicalScope, condition: SyntaxNode | null) {
    const evidence = parameterGuardEvidence(scope, condition);
    return evidence?.local ? undefined : evidence?.test;
  }
  function recoverIndexedAssignment(
    assignment: SyntaxNode,
    scope: LexicalScope,
    index: SyntaxNode,
    key: string,
  ) {
    const pending = indexedAssignments?.get(rangeKey(rangeOf(index)));
    if (!pending) return;
    let branch;
    if (!pending.match['@reference.property-owner-straight']) {
      branch = guardedMemberPath(assignment, scope);
      if (!branch) return;
    }
    // bindAssignedResults can compact out before a saved field is resolved.
    // Keep the proved key with its original write.
    pending.match = {
      ...pending.match,
      '@reference.property-key': syntheticCapture('@reference.property-key', index, key),
    };
    out[pending.index] = pending.match;
    // If both arms have computed keys the first one cannot complete the
    // join. The second will see the previously resolved assignment.
    if (branch?.opposite) clearJoinedMemberWrite(branch.statement, scope);
  }
  function resolveIndexedWrites() {
    accessorKeys = literalAccessorKeys();
    if (!pendingKeys || !conditionValues) return;
    for (const entry of pendingKeys) resolveIndexedWrite(entry, accessorKeys);
  }

  function resolveIndexedWrite(
    entry: PendingKey,
    accessors: ReturnType<typeof literalAccessorKeys>,
  ) {
    const { node, scope, write } = entry;
    const key = writtenKey(node, scope);
    if (write) write.key = key ?? null;
    if (!key) {
      if (write && literals) {
        indexAlternatives ??= [];
        indexAlternatives.push(entry);
      }
      return;
    }
    const index = node.childForFieldName('index') ?? node.childForFieldName('property');
    const assignment = outerParenthesizedExpression(node).parent;
    const receiver = unwrapWriteTarget(node.childForFieldName('object'));
    if (!index || !receiver || assignment?.type !== 'assignment_expression') return;
    const binding = stableBinding(receiver, scope);
    if (accessors && suppressAccessorWrite(assignment, scope, index, key, binding, accessors))
      return;
    if (!write) return;
    tested ??= new Map();
    tested.set(index.id, scope);
    // An enclosing literal can be read before a nested writer executes,
    // including when the writer gives the literal another local name.
    if (
      indexedAssignments &&
      binding &&
      propertyBody(binding.owner) === propertyBody(scope) &&
      writableLiteral(binding, receiver, assignment)
    )
      recoverIndexedAssignment(assignment, scope, index, key);
    recordQualifiedWrite(assignment, scope, node, key);
  }
  const recordWrite = (node: SyntaxNode, scope: LexicalScope, target: SyntaxNode | null) => {
    if (target?.type === 'subscript_expression') recordIndexedWrite(target, scope);
    if (target?.type === 'parenthesized_expression')
      recordIndexedWrite(unwrapWriteTarget(target), scope, true);
    if (
      target &&
      (node.type === 'assignment_expression' ||
        (node.type === 'augmented_assignment_expression' &&
          target.type !== 'identifier' &&
          guardedAssignment(node)))
    )
      recordQualifiedWrite(node, scope, target);
    if (target?.type === 'member_expression') {
      recordCommonJsProperty(node, scope, target);
      if (trackSetters) recordSetter(scope, node);
    }
    if (
      receiverFacts &&
      target &&
      node.type === 'assignment_expression' &&
      (scope.kind === 'Class' || scope.node?.type === 'class_static_block')
    ) {
      staticAssignments ??= [];
      staticAssignments.push({ node, scope, target });
    }
    const write = readWriteSite(
      node,
      scope,
      target,
      trackMethods || trackImportWrites || hasBind || literals || (narrowing && guardedMembers)
        ? memberWrites
        : undefined,
    );
    if (memberWrites.length) recordMemberWrites(node, scope);
    if (!write) return;
    writes.push(write);
    narrowing?.writes.push(write);
  };
  const uninitializedVarClaims = new Set<NameClaim>();
  let uninitializedModuleVars: Set<string> | undefined;
  const declarations: Array<LocatedNode & { readonly claimIndex: number }> = [];
  const equalsImports: LocatedNode[] = [];
  let declaredReceivers: number[] | undefined;
  const mutableObjects = new Map<string, number>();
  const untypedMethods: number[] = [];
  const factories: number[] | undefined =
    text.includes('new') &&
    (text.includes('=>') ||
      (text.includes('function') && (text.includes('return') || text.includes('yield'))))
      ? []
      : undefined;
  const trackWrappers = options.returnedCallables?.calls;
  let forwarded = argumentNames && trackWrappers && options.returnedCallables;
  // Overload resolution returns the signature. The existing graph-position
  // capture identifies its implementation without a second name lookup.
  let signatureKeys: Map<string, string[]> | undefined;
  // Most constructor assignments are data. Retain only declared methods or
  // keys actually called on this. An external consumer can call either one.
  const hasConstructor = receiverFacts && text.includes('constructor');
  let instanceCalls: Set<string> | undefined;
  function indexResultCandidate(i: number) {
    const match = out[i];
    if (hasConstructor) {
      const key = match['@declaration.method']
        ? match['@declaration.name']?.text
        : match['@reference.call.member'] &&
          match['@reference.receiver']?.text === 'this' &&
          match['@reference.name']?.text;
      if (key) {
        instanceCalls ??= new Set();
        instanceCalls.add(canonicalTypeScriptName(key));
      }
    }
    if (trackWrappers && match['@declaration.function'] && match['@declaration.graph-position']) {
      const key = rangeKey(match['@declaration.graph-position'].range);
      const signature = rangeKey(match['@declaration.function'].range);
      signatureKeys ??= new Map();
      const prior = signatureKeys.get(key);
      if (prior) prior.push(signature);
      else signatureKeys.set(key, [signature]);
    }
    if (match['@declaration.method'] || match['@declaration.function'])
      indexCallableResult(match, i);
  }
  function indexCallableResult(match: CaptureMatch, i: number) {
    const member = match['@declaration.method'];
    const method = member?.declaration;
    if (method?.untypedReturnKind === 'unknown' && !method.returnType) untypedMethods.push(i);
    if (!factories || match['@declaration.return-type'] || match['@declaration.overload-signature'])
      return;
    if (match['@declaration.function']) factories.push(i);
    // Callable fields are declared at their initializer and have no method body classification.
    if (member && !method) untypedMethods.push(i);
  }
  const localClasses = new Map<LexicalScope, Map<string, SyntaxNode>>();
  let namespaceNames: Map<LexicalScope, Set<string>> | undefined;
  const trackGeneratorValues = receiverFacts && text.includes('next') && text.includes('value');
  type IteratorUse = 'loop' | 'advance' | 'opaque';
  type IterationUses = {
    declarations: Map<LexicalScope, SyntaxNode>;
    reads: Map<LexicalScope, IteratorUse>;
  };
  function recordIteratorRead(
    reads: Map<LexicalScope, IteratorUse>,
    scope: LexicalScope,
    kind: IteratorUse,
  ) {
    const prior = reads.get(scope);
    reads.set(scope, !prior || (prior === 'loop' && kind === 'loop') ? kind : 'opaque');
  }
  let iterationSources: Map<string, IterationUses> | undefined;
  function indexIterationSource(item: string) {
    const name = item.slice(item.indexOf(':') + 1);
    if (iterationSources?.has(name) || !SIMPLE_IDENT_RE.test(name)) return;
    iterationSources ??= new Map();
    iterationSources.set(name, { declarations: new Map(), reads: new Map() });
  }

  function indexObjectBinding(i: number) {
    const match = out[i];
    const iteration = match['@type.iteration'];
    if (iteration) indexIterationSource(iteration.text);
    if (
      trackGeneratorValues &&
      ((match['@reference.read.member'] && match['@reference.name']?.text === 'value') ||
        (match['@reference.call.member'] && match['@reference.name']?.text === 'next'))
    )
      indexIterationSource(match['@reference.receiver']?.text ?? '');
    const allocation = match['@declaration.fresh-object']?.text;
    if (
      allocation === 'const' ||
      allocation === 'let' ||
      allocation === 'var' ||
      (literals && match['@declaration.object-choice'])
    ) {
      literals ??= new Set();
      literals.add(canonicalTypeScriptName(match['@declaration.name'].text));
    }
    // A closure may read an alias before its initializer is visited.
    const alias = match['@type-binding.alias'];
    if (literals && alias && valueAliases) {
      const source = valueAliases[rangeKey(alias.range)];
      const name = match['@type-binding.name']?.text;
      if (name && literals.has(source)) literals.add(canonicalTypeScriptName(name));
    }
    if (allocation === 'let' || match['@declaration.var-owner'])
      mutableObjects.set(rangeKey(match['@declaration.name'].range), i);
  }
  let computedCalls = false;
  let indexedNamespace = false;
  type IndexedConstructor = LocatedNode & { receiverOnly?: string };
  let computedConstructors: IndexedConstructor[] | undefined;
  const mayIndex = text.includes('[');
  const mayIndexAliases =
    receiverFacts && mayIndex && (text.includes('new') || receiverFacts.callArguments);
  let indexedAliases: Set<string> | undefined;
  // The first argument can be a class whose static members are replaced.
  // Preserve the indexed callee just as for a saved constructor. Only its
  // declaration can identify a mutator after imports have been linked.
  function indexedAliasUse(match: CaptureMatch) {
    if (match['@reference.call.constructor']) return true;
    const call = match['@reference.call.free'];
    if (!call) return false;
    const args = receiverFacts?.callArguments?.[rangeKey(call.range)];
    if (!args || args.length < 2) return false;
    const target = args[0];
    return target !== null && typeof target === 'object' && 'binding' in target;
  }
  function indexComputedUse(i: number) {
    const match = out[i];
    const key = match['@reference.property-key'];
    if (key?.text === '') {
      // Preserve the RHS read even if an unstable binding or direct eval
      // prevents resolving this key. Only a proven key restores the write.
      if (match['@reference.property-owner']) {
        indexedAssignments ??= new Map();
        indexedAssignments.set(rangeKey(key.range), { index: i, match });
      }
      const name = match['@reference.name'];
      out[i] = name
        ? { '@reference.value-ref': match['@reference.value-ref'], '@reference.name': name }
        : {};
      return;
    }
    if (match['@computed.constructor']) computedConstructors ??= [];
    if (mayIndexAliases && indexedAliasUse(match) && !match['@reference.qualified-name']) {
      const name = match['@reference.name']?.text;
      if (name) {
        indexedAliases ??= new Set();
        indexedAliases.add(canonicalTypeScriptName(name));
      }
    }
    indexedNamespace ||= !!(
      mayIndex &&
      receiverFacts &&
      match['@import.kind']?.text === 'namespace' &&
      !match['@import.type-only']
    );
    computedCalls ||=
      indexedNamespace ||
      !!match['@computed.key'] ||
      !!computedConstructors ||
      !!indexedAliases?.size;
  }
  function indexInitialCaptures() {
    const scopeTags = Object.entries(SCOPE_TAGS);
    for (let i = 0; i < out.length; i++) {
      indexComputedUse(i);
      indexResultCandidate(i);
      indexLocalFunction(out[i]);
      // Logical assignments have a member write even when no value is
      // registered for property dispatch.
      if (
        out[i]['@reference.write.member'] ||
        (out[i]['@reference.property-owner'] && out[i]['@reference.value-ref'])
      )
        hasPropertyWrites = true;
      indexObjectBinding(i);
      if (
        out[i]['@type-binding.this'] &&
        (out[i]['@type.declared-this'] || out[i]['@type.class-this'])
      ) {
        declaredReceivers ??= [];
        declaredReceivers.push(i);
      }
      for (const [tag, kind] of scopeTags) {
        const anchor = out[i][tag];
        if (anchor)
          scopes.set(scopeKey(anchor.range, kind), {
            anchor,
            kind,
            matchIndex: i,
            claims: [],
            names: new Set(),
          });
      }
    }
  }
  indexInitialCaptures();
  const trackMethods =
    computedCalls ||
    !!instanceCalls ||
    !!(
      receiverFacts &&
      (text.includes('new') ||
        ((hasPropertyWrites || untypedMethods.length) && text.includes('this')))
    );
  let mayCopyThis: boolean | undefined;
  function canCopyReceiver() {
    mayCopyThis ??= text.includes('this') && text.includes('const');
    return mayCopyThis;
  }
  const trackSetters = hasPropertyWrites && setterReads.size > 0;
  // A helper can run a receiver's callback even in a file with no
  // member assignments. Only its activation is needed in that case.
  const trackClosureReads =
    trackSetters || (!!literals && setterReads.size > 0 && canCopyReceiver());
  const module = scopes.get(scopeKey(rangeOf(root), 'Module'));
  if (!module)
    return {
      validRequireCalls: new Map(),
      wrapperWrites: [],
      parameterRedeclarations: new Set(),
      opaqueParameterWrites: new Set(),
    };

  // An overload, a reassignment or a competing declaration can give
  // the same spelling a different result.
  const returned = options.returnedCallables?.factories;
  const localAssignmentEvidence: LocalAssignmentEvidence = { module };
  let forwardedParameters: Record<string, number> | undefined;
  // A consumer can import a top-level identity function under a wrapper name.
  const mayExport = text.includes('export');
  let moduleIdentity = false;
  let forwardedMembers: Record<string, number> | undefined;
  let stableArguments: Record<string, true> | undefined;
  let tested: Map<number, LexicalScope> | undefined;
  const maySelect = text.includes('?') || text.includes('||') || text.includes('&&');
  const memberResults = literals && (returned || argumentNames || hasAssignedFunctions);
  let wrappers: Map<number, SyntaxNode | undefined> | undefined;
  let defaultWrapper: LocatedNode | undefined;
  const trackFactories =
    factories?.length ||
    returned ||
    trackWrappers ||
    mayExport ||
    maySelect ||
    computedCalls ||
    memberResults;
  let wrapperInputs: (LocatedNode & { name?: SyntaxNode; args: SyntaxNode[] })[] | undefined;
  let changedFactories: Map<LexicalScope, Set<string>> | undefined;
  let importedConstructors: Set<string> | undefined;
  function factoryWrite(owner: LexicalScope, name: string) {
    if (owner === module) {
      importedConstructors?.delete(name);
      delete receiverFacts?.exportedConstructors?.[':' + name];
    }
    if (!trackFactories) return;
    changedFactories ??= new Map();
    const names = changedFactories.get(owner);
    if (names) names.add(name);
    else changedFactories.set(owner, new Set([name]));
  }
  const add = (
    scope: LexicalScope,
    node: SyntaxNode,
    names: readonly SyntaxNode[],
    extra: Partial<NameClaim> = {},
  ) => {
    for (const name of names) {
      const spelling = name.text;
      if (extra.purpose !== 'type') {
        if (trackFactories && scope.names.has(spelling))
          factoryWrite(scope, canonicalTypeScriptName(spelling));
        scope.names.add(spelling);
        // Guards can read a preceding declaration during capture, before the
        // completed scope tree is available to index escaped import names.
        if (spelling.includes('\\')) scope.names.add(canonicalTypeScriptName(spelling));
      }
      scope.claims.push({
        name: spelling,
        range: rangeOf(node),
        kind: 'binding',
        purpose: 'value',
        ...extra,
      });
    }
  };
  const parameterNames = new Map<LexicalScope, Set<string>>();
  const parameterRedeclarations = new Set<string>();
  // Parameters with a written type that no parameter fact reads (#4483).
  const opaqueParameters = new Map<LexicalScope, Set<string>>();
  const opaqueParameterWrites = new Set<string>();
  let varRedeclarations: Set<string> | undefined;
  // Only a consecutive, inferred constructor can be replaced. Null locks the first fact.
  let establishedVars: Map<LexicalScope, Map<string, SyntaxNode | null>> | undefined;
  // A `var` that names a parameter of its own function declares nothing: the
  // parameter's claim already owns that one variable, which keeps the
  // parameter's declared type (#4483). Remember the name for its type facts.
  const undeclaredByVar = (owner: LexicalScope, names: readonly SyntaxNode[]) =>
    names.filter((name) => {
      const canonical = canonicalTypeScriptName(name.text);
      if (!isParameter(owner, canonical, parameterNames)) return true;
      if (opaqueParameters.get(owner)?.has(canonical))
        opaqueParameterWrites.add(rangeKey(rangeOf(name)));
      else parameterRedeclarations.add(rangeKey(rangeOf(name)));
      return false;
    });
  let staticInitializers: Set<number> | undefined;
  let parameterBodies: Set<number> | undefined;
  function enterScope(node: SyntaxNode, parent: LexicalScope) {
    if (fieldReceiver && isClassField(node)) {
      const initializer = fieldReceiver(node);
      if (initializer !== undefined) {
        staticInitializers ??= new Set();
        staticInitializers.add(initializer);
      }
    }
    const kind = nodeScopeKind(node);
    let scope = kind ? scopes.get(scopeKey(rangeOf(node), kind)) : undefined;
    if (kind === 'Block' && !scope && (extraBlock(node) || parameterBodies?.has(node.id))) {
      const anchor = nodeToCapture('@scope.block', node);
      scope = { anchor, kind: 'Block', matchIndex: out.length, claims: [], names: new Set() };
      scopes.set(scopeKey(anchor.range, 'Block'), scope);
      out.push({ '@scope.block': anchor });
    }
    if (scope && scope !== parent) {
      scope.parent = parent;
      // Arrows keep the lexical receiver but own calls in their bodies.
      const entry = (kind === 'Block' || node.type === 'arrow_function') && creation.get(parent);
      if (entry && node.endIndex <= entry.end) creation.set(scope, { ...entry, caller: scope });
    }
    if (scope) scope.node = node;
    return scope ?? parent;
  }

  // A mutable iterator method can be replaced through an alias or an
  // unknown computed key. Require an unescaped const initializer.
  function recordIterationUse(uses: IterationUses, node: SyntaxNode, current: LexicalScope) {
    const parent = parentById.get(node.id);
    if (trackGeneratorValues && iterationResultRead(parent)) return;
    if (parent?.type === 'for_in_statement' && parent.childForFieldName('right')?.id === node.id)
      return recordIteratorRead(uses.reads, current, 'loop');
    if (
      parent?.type !== 'variable_declarator' ||
      parent.childForFieldName('name')?.id !== node.id
    ) {
      recordIteratorRead(
        uses.reads,
        current,
        trackGeneratorValues && iterationAdvance(parent) ? 'advance' : 'opaque',
      );
      return;
    }
    const call = parent.childForFieldName('value');
    if (
      parent.parent?.firstChild?.type === 'const' &&
      !parent.childForFieldName('type') &&
      !hasDeclaredType?.(parent.parent) &&
      parent.parent.parent?.type !== 'export_statement' &&
      ((call?.type === 'call_expression' &&
        call.childForFieldName('function')?.type === 'identifier') ||
        (trackGeneratorValues && freshIteratorStep(call)))
    )
      uses.declarations.set(current, parent);
  }

  function recordReceiverUse(node: SyntaxNode, current: LexicalScope) {
    // A method can publish or replace members through its receiver.
    let owner = functionOwner(current);
    while (owner.node?.type === 'arrow_function' && owner.parent)
      owner = functionOwner(owner.parent);
    const literal = owner.parent;
    if (literal?.kind === 'Object' && literal.node) {
      literalUses ??= [];
      literalUses.push({ receiver: literal.node.id, node, method: owner.node, atScope: current });
    } else if (
      literals &&
      literal &&
      owner.node?.type === 'function_declaration' &&
      node.parent?.type !== 'required_parameter'
    ) {
      literalUses ??= [];
      literalUses.push({ declaration: literal, node, method: owner.node, atScope: current });
      needsReceiverAliases ||= valueAliases !== undefined;
    } else return;
    // Track stores and escapes through a second name for this literal.
    if (literals) {
      const alias = localReceiverAlias(node);
      if (alias) literals.add(canonicalTypeScriptName(alias.text));
    }
    needsReceiverAliases ||= node.parent?.childForFieldName('index')?.type === 'identifier';
  }

  // Earlier closures can capture a local before its declaration. A call,
  // construction or getter can run one before the first visible use.
  let activeAccess = -1;
  let previousAccess = -1;
  function observeInstanceAccess(node: SyntaxNode) {
    // Chained calls on one receiver share a start in the preorder walk.
    if (!localInstances?.size || activeAccess === node.startIndex) return;
    previousAccess = activeAccess;
    activeAccess = node.startIndex;
  }

  function recordFirstInstanceCall(node: SyntaxNode, current: LexicalScope) {
    if (!localInstances?.size || !receiverFacts) return;
    const name = canonicalTypeScriptName(node.text);
    const owners = localInstances.get(name);
    if (!owners) return;
    const owner = bindingOwner(current, name);
    const creation = owner && owners.get(owner);
    if (!owner || !creation || node.startIndex < creation.endIndex) return;
    owners.delete(owner);
    if (!owners.size) localInstances.delete(name);
    const member = parentById.get(node.id);
    const call = member && parentById.get(member.id);
    if (
      owner !== current ||
      call?.type !== 'call_expression' ||
      member?.childForFieldName('object')?.id !== node.id
    )
      return;
    if (previousAccess >= creation.endIndex) return;
    receiverFacts.firstInstanceCalls ??= {};
    receiverFacts.firstInstanceCalls[rangeKey(rangeOf(creation))] = rangeKey(rangeOf(call));
  }

  // A closure may read a freshly assigned callable even in files with no
  // method bodies or computed keys. Collect values only for its direct call.
  function capturedReceiverCall(member: SyntaxNode, scope: LexicalScope, name: string) {
    if (member.type !== 'member_expression' || scope.names.has(name)) return false;
    const call = parentById.get(member.id);
    if (call?.type !== 'call_expression' || call.childForFieldName('function')?.id !== member.id)
      return false;
    const use = parentById.get(call.id)?.type;
    if (use !== 'return_statement' && use !== 'arrow_function') return false;
    const parent = propertyBody(scope).parent;
    return !!parent && propertyBody(parent).kind === 'Function';
  }

  function recordLiteralUse(node: SyntaxNode, current: LexicalScope) {
    if (node.type === 'this' || node.type === 'super') return recordReceiverUse(node, current);
    if (!isValueIdentifier(node) && node.type !== 'shorthand_property_identifier') return;
    const name = canonicalTypeScriptName(node.text);
    const uses = iterationSources?.get(name);
    if (uses) recordIterationUse(uses, node, current);
    if (trackClosureReads && setterReads.has(name)) recordSetterRead(current, node, name);
    // A declared function used as a data property can return the next
    // receiver. Keep its existing binding record for local object calls.
    if (
      !needsReceiverAliases &&
      literals &&
      current.kind === 'Object' &&
      (valueAliases || setterReads.has(name))
    )
      needsReceiverAliases =
        node.type === 'shorthand_property_identifier' || parentById.get(node.id)?.type === 'pair';
    if (!literals?.has(name) || inactiveMemberReceivers?.has(node.id)) return;
    const owner = parentById.get(node.id);
    if (owner && FUNCTION_TYPES.has(owner.type) && owner.childForFieldName('name')?.id === node.id)
      return;
    if (escapesLiteral(node, owner, current.names))
      return recordAliasWrite(node, current, node.startIndex);
    if (
      owner?.type === 'member_expression' ||
      owner?.type === 'subscript_expression' ||
      owner?.type === 'arguments' ||
      owner?.type === 'parenthesized_expression'
    ) {
      literalUses ??= [];
      literalUses.push({ node, scope: current });
      needsReceiverAliases ||= trackSetters && capturedReceiverCall(owner, current, name);
    }
  }

  function recordBindOverride(node: SyntaxNode, current: LexicalScope) {
    const fn = node.childForFieldName('function');
    if (
      fn?.type === 'member_expression' &&
      /^(?:defineProperty|defineProperties|assign|set)$/.test(
        fn.childForFieldName('property')?.text ?? '',
      )
    ) {
      let target = node.childForFieldName('arguments')?.firstNamedChild ?? null;
      while (target?.isExtra) target = target.nextNamedSibling;
      const receiver = unwrapWriteTarget(target);
      const api = fn.childForFieldName('object')?.text;
      if (api === 'Object' || api === 'Reflect') rememberMethodWrite(node, current, receiver);
      if (hasBind) recordAliasWrite(receiver, current, node.startIndex);
    }
  }

  function recordCreationOwner(node: SyntaxNode, current: LexicalScope) {
    const container = current.node?.type === 'method_definition' ? current.parent : current;
    if (!container?.parent || (container.kind !== 'Class' && container.kind !== 'Object')) return;
    const end = node.endIndex;
    if ((creation.get(current)?.end ?? -1) >= end) return;
    const entry: CreationReceiver = { end, owner: container.parent };
    creation.set(current, entry);
    // Method decorators are siblings of the method. Attribute calls to it
    // without exposing its parameters. Visit a decorator list only once.
    if (node.type !== 'decorator' || node.parent?.type !== 'class_body') return;
    let method = node.nextNamedSibling;
    while (method && (method.isExtra || method.type === 'decorator')) {
      entry.end = method.endIndex;
      method = method.nextNamedSibling;
    }
    if (method?.type !== 'method_definition') return;
    const range = rangeOf(method);
    if (scopes.has(scopeKey(range, 'Function')))
      entry.method = {
        name: '@reference.caller-scope',
        range,
        text: makeScopeId({ filePath, range, kind: 'Function' }),
      };
  }

  function recordCreationReceiver(node: SyntaxNode, current: LexicalScope) {
    const type = node.type;
    if (type === 'computed_property_name' || type === 'class_heritage' || type === 'decorator') {
      recordCreationOwner(node, current);
    } else if (creation.size && (type === 'call_expression' || type === 'new_expression')) {
      const entry = creation.get(current);
      if (!entry?.method || entry.caller || node.endIndex > entry.end) return;
      decoratorCallers ??= new Map();
      decoratorCallers.set(rangeKey(rangeOf(node)), entry.method);
    } else if (creation.size && (type === 'this' || type === 'super' || type === 'identifier')) {
      const entry = creation.get(current);
      if (!entry || node.endIndex > entry.end) return;
      // The decorator grammar emits identifiers for both receiver keywords.
      const name = node.text;
      if (name !== 'this' && name !== 'super') return;
      const at = node.startPosition;
      creationReceivers.set(at.row + 1 + ':' + at.column, entry);
    }
  }

  type GeneratorSource = { scope: LexicalScope; result?: FactoryResult };
  let generators: Map<LexicalScope, Map<string, GeneratorSource>> | undefined;
  function rememberGenerator(
    node: SyntaxNode,
    scope: LexicalScope,
    owner: LexicalScope,
    name: SyntaxNode,
  ) {
    if (
      node.type !== 'generator_function_declaration' ||
      node.hasError ||
      node.childForFieldName('parameters')?.namedChildCount ||
      node.childForFieldName('return_type') ||
      node.childForFieldName('type_parameters') ||
      hasDeclaredType?.(node)
    )
      return;
    generators ??= new Map();
    const entries = generators.get(owner) ?? new Map<string, GeneratorSource>();
    // A producer can appear in many yield* expressions. Inspect its body once.
    entries.set(canonicalTypeScriptName(name.text), {
      scope,
      result: singleYieldConstructor(node),
    });
    generators.set(owner, entries);
  }

  // A synchronous, parameterless writer with no other statements binds both
  // names in the enclosing scope. Keep the function as the owner of its USES.
  function recordImmediateWrite(fn: SyntaxNode, caller: LexicalScope, owner: LexicalScope) {
    if (fn.type !== 'arrow_function' && fn.type !== 'function_expression') return;
    const callee = outerParenthesizedExpression(fn);
    const call = callee.parent;
    if (
      call?.parent?.type !== 'expression_statement' ||
      emptyInvocation(call)?.id !== callee.id ||
      !isDefinitePropertyBody(call.parent.parent, definiteBodies)
    )
      return;
    const write = singleWriterExpression(fn);
    if (write?.type !== 'assignment_expression') return;
    const receiver = write.childForFieldName('left')?.childForFieldName('object');
    const value = write.childForFieldName('right');
    if (receiver?.type !== 'identifier' || value?.type !== 'identifier') return;
    // Ordinary function expressions introduce an implicit arguments binding.
    if (
      canonicalTypeScriptName(receiver.text) === 'arguments' ||
      canonicalTypeScriptName(value.text) === 'arguments'
    )
      return;
    const at = value.startPosition;
    creationReceivers.set(at.row + 1 + ':' + at.column, { end: write.endIndex, owner, caller });
  }

  let blockFunctions: LocatedNode[] | undefined;
  function registerFunction(node: SyntaxNode, current: LexicalScope, parent: LexicalScope) {
    recordObjectAccessor(node, parent);
    // A bare arrow uses the singular field. Only an explicit empty list
    // can skip both binding and argument collection.
    const parameters = node.childForFieldName('parameters');
    if (parameters?.namedChildCount !== 0) {
      add(current, node, boundNames(parameters ?? node.childForFieldName('parameter')), {
        hoisted: true,
        isParameter: true,
      });
      const opaque = opaqueParameterNames(
        parameters,
        argumentNames
          ? (parameter, name) => recordParameterArgument(current, parameter, name)
          : undefined,
      );
      if (opaque.size > 0) opaqueParameters.set(current, opaque);
    } else if (hasPropertyWrites && current !== parent) {
      recordImmediateWrite(node, current, parent);
    }
    const declaration =
      node.type === 'function_declaration' ||
      node.type === 'generator_function_declaration' ||
      node.type === 'function_signature';
    if (!declaration && node.type !== 'function_expression' && node.type !== 'generator_function')
      return;
    const name = node.childForFieldName('name');
    let owner = declaration ? parent : current;
    const delimiter = conditionalFunctionBlock(node);
    if (delimiter && current !== parent) {
      // Each arm must contain the function without enclosing the condition.
      // A block and a function with identical ranges have ambiguous ownership.
      const start = delimiter.startPosition;
      const range = { ...rangeOf(node), startLine: start.row + 1, startCol: start.column };
      const anchor = { name: '@scope.block', text: '', range };
      owner = {
        anchor,
        kind: 'Block',
        node,
        parent,
        matchIndex: out.length,
        claims: [],
        names: new Set(),
      };
      current.parent = owner;
      scopes.set(scopeKey(range, 'Block'), owner);
      out.push({ '@scope.block': anchor });
    }
    if (name) {
      add(owner, node, [name], { hoisted: true });
      rememberGenerator(node, current, owner, name);
    }
    if (
      owner.kind === 'Block' &&
      !parameterBodies?.has(owner.node?.id) &&
      node.type === 'function_declaration' &&
      node.firstChild?.type === 'function'
    ) {
      blockFunctions ??= [];
      blockFunctions.push({ node, scope: owner });
    }
  }

  // An immediately overwritten initializer has no intervening reads. Compare
  // the next named node in the existing preorder, skipping comments and var.
  function immediateConstructorWrite(
    previous: SyntaxNode,
    node: SyntaxNode,
    value: SyntaxNode,
    local: string,
  ) {
    const prior = previous.parent;
    const current = node.parent;
    if (!prior || !current || prior.parent?.id !== current.parent?.id) return false;
    let i = firstWriteIndex(nodes, previous.endIndex);
    while (nodes[i]?.isExtra || nodes[i]?.type === 'variable_declaration') i++;
    if (nodes[i]?.id !== node.id || hasDeclaredType?.(prior) || hasDeclaredType?.(current))
      return false;
    const constructor = newExprConstructorName(value);
    if (!constructor || constructor === local || constructor.startsWith(local + '.')) return false;
    // A constructor argument such as x.save() still uses the first x.
    const args = value.childForFieldName('arguments');
    return (
      !args ||
      args.namedChildren.every(
        (arg) => arg.isExtra || (arg.type !== 'template_string' && primitiveInitializerType(arg)),
      )
    );
  }

  function repeatedVar(
    node: SyntaxNode,
    name: SyntaxNode,
    owner: LexicalScope,
    local: string,
    typed: boolean,
  ) {
    const prior = establishedVars?.get(owner);
    const value = typed ? null : node.childForFieldName('value');
    const initializer = options.wrappedConstructors ? unwrapWriteTarget(value) : value;
    const created = initializer?.type === 'new_expression';
    if (prior?.has(local)) {
      const previous = prior.get(local);
      if (
        previous &&
        created &&
        !isParameter(owner, local, parameterNames) &&
        immediateConstructorWrite(previous, node, initializer, local)
      ) {
        prior.set(local, node);
      } else {
        prior.set(local, null);
        varRedeclarations ??= new Set();
        varRedeclarations.add(rangeKey(rangeOf(name)));
      }
      return true;
    }
    if (typed || created || value?.type === 'call_expression') {
      establishedVars ??= new Map();
      const initial = created ? node : null;
      if (prior) prior.set(local, initial);
      else establishedVars.set(owner, new Map([[local, initial]]));
    }
    return false;
  }
  function registerLocalType(
    node: SyntaxNode,
    name: SyntaxNode | null,
    owner: LexicalScope,
    isVar: boolean,
  ) {
    if ((!narrowing && !isVar) || !isValueIdentifier(name)) return false;
    const type = node.childForFieldName('type')?.lastNamedChild;
    if (!type && !isVar) return false;
    const local = canonicalTypeScriptName(name.text);
    if (isVar && repeatedVar(node, name, owner, local, !!type)) return true;
    if (type) narrowing?.annotate(owner, local, type);
    return false;
  }
  function recordVarWrite(
    node: SyntaxNode,
    current: LexicalScope,
    owner: LexicalScope,
    declared: readonly SyntaxNode[],
  ) {
    const name = node.childForFieldName('name');
    if (name?.type === 'identifier') {
      const local = canonicalTypeScriptName(name.text);
      // A single unconditional initializer following a bare module var
      // supplies its live export. A later initializer is still a write.
      if (
        owner === module &&
        uninitializedModuleVars?.delete(local) &&
        current === owner &&
        local !== 'module'
      )
        return;
      // A repeated var with an initializer writes the existing binding.
      if (owner.names.has(local) && !isParameter(owner, local, parameterNames)) {
        writes.push({ node, scope: current, names: [name] });
        return;
      }
    }
    // A top-level var initializer writes Node's module parameter at this site.
    if (owner !== module) return;
    const wrapper = declared.find((part) => canonicalTypeScriptName(part.text) === 'module');
    if (wrapper && !node.closest(['ambient_declaration', 'class_static_block']))
      writes.push({ node, scope: current, names: [wrapper] });
  }
  // A body variable named after a parameter starts with the parameter value.
  // Its initializer, if present, writes only when execution reaches it.
  function copiedParameter(body: LexicalScope, name: SyntaxNode | null) {
    if (
      !body.node ||
      !parameterBodies?.has(body.node.id) ||
      !body.parent ||
      !isValueIdentifier(name)
    )
      return;
    if (isParameter(body.parent, canonicalTypeScriptName(name.text), parameterNames))
      return body.parent;
  }

  function addVariableClaims(
    owner: LexicalScope,
    node: SyntaxNode,
    anchor: SyntaxNode,
    declared: readonly SyntaxNode[],
    isVar: boolean,
    uninitializedVar: boolean,
  ) {
    if (uninitializedVar && owner === module && declared.length === 1) {
      const local = canonicalTypeScriptName(declared[0].text);
      if (!owner.names.has(local)) {
        uninitializedModuleVars ??= new Set();
        uninitializedModuleVars.add(local);
      }
    }
    const start = owner.claims.length;
    add(
      owner,
      anchor,
      isVar ? undeclaredByVar(owner, declared) : declared,
      uninitializedVar ? { hoisted: true } : { availableFrom: atEnd(node) },
    );
    if (uninitializedVar) {
      for (let i = start; i < owner.claims.length; i++) uninitializedVarClaims.add(owner.claims[i]);
    }
  }

  function callbackArgument(node: SyntaxNode) {
    return node.type === 'arrow_function' || node.type === 'function_expression';
  }
  function literalWrapper(call: SyntaxNode, fn: SyntaxNode, declaration: SyntaxNode) {
    const receiver = fn.childForFieldName('object');
    return (
      receiver?.type === 'identifier' &&
      literals?.has(canonicalTypeScriptName(receiver.text)) &&
      !call.childForFieldName('type_arguments') &&
      !declaration.childForFieldName('type') &&
      !hasDeclaredType?.(declaration.parent)
    );
  }
  function recordWrapperInputs(
    node: SyntaxNode,
    name: SyntaxNode | undefined,
    scope: LexicalScope,
  ) {
    if (name ? node.parent?.childForFieldName('kind')?.type !== 'const' : !memberResults) return;
    const call = node.childForFieldName('value');
    if (call?.type !== 'call_expression') return;
    const fn = call.childForFieldName('function');
    if (!fn) return;
    const member = fn.type !== 'identifier';
    if (
      member
        ? !literalWrapper(call, fn, node)
        : !name || !trackWrappers || !setterReads.has(canonicalTypeScriptName(name.text))
    )
      return;
    const args = tsJsCallArguments(call);
    const callbacks = (args.length > 1 || returned) && args.some(callbackArgument);
    const memberCall = member && (returned || args.some((arg) => arg.type === 'identifier'));
    if (
      (!callbacks && !memberCall) ||
      args.some(
        (arg) => arg.type === 'spread_element' || (callbackArgument(arg) && isComponentHelper(arg)),
      )
    )
      return;
    if (member) {
      wrappers ??= new Map();
      wrappers.set(call.id, undefined);
      if (argumentNames) forwarded = options.returnedCallables;
    }
    if (!name) defaultWrapper = { node: call, scope };
    wrapperInputs ??= [];
    wrapperInputs.push({ node: member ? call : fn, name, scope, args });
  }

  type MemberComparison = LocatedNode & { condition: SyntaxNode };
  let comparisons: MemberComparison[] | undefined;

  // Each stable function initializer creates its own object. A const copy
  // can still refer to the same declaration through a different binding.
  function memberCondition(condition: SyntaxNode, scope: LexicalScope) {
    const test = unwrapWriteTarget(condition);
    if (!test) return;
    if (isValueIdentifier(test)) {
      const value = testValue(test, scope);
      return value === undefined ? undefined : Boolean(value);
    }
    const operator = test.childForFieldName('operator')?.type;
    if (operator !== '===' && operator !== '!==') {
      if (['true', 'false', 'number', 'null', 'string', 'template_string'].includes(test.type))
        return knownTruth(test, scope);
      return;
    }
    const lhs = unwrapWriteTarget(test.childForFieldName('left'));
    const rhs = unwrapWriteTarget(test.childForFieldName('right'));
    const left = isValueIdentifier(lhs) && stableValue(lhs, scope);
    const right = isValueIdentifier(rhs) && stableValue(rhs, scope);
    if (!left || !right || !FUNCTION_TYPES.has(left.type) || !FUNCTION_TYPES.has(right.type))
      return;
    return (operator === '===') === (left.id === right.id);
  }

  function compareInitializer({ node, scope, condition }: MemberComparison) {
    // A comma expression evaluates the store before testing its final operand.
    let test = unwrapWriteTarget(condition);
    if (test?.type === 'sequence_expression') {
      if (unwrapWriteTarget(test.firstNamedChild)?.type !== 'assignment_expression') return;
      test = test.lastNamedChild;
    }
    if (test) recordMemberPaths(node, scope, condition, memberCondition(test, scope));
  }

  function recordInitializerGuard(node: SyntaxNode, statement: SyntaxNode, scope: LexicalScope) {
    if (!literals || !hasPropertyWrites) return;
    const value = memberInitializer(node.childForFieldName('value'));
    if (!value) return;
    const op = choiceOperator(value);
    if (!op || op === '??') return;
    const condition = value.childForFieldName(op === '?' ? 'condition' : 'left');
    if (!condition || !isDefinitePropertyBody(statement.parent, definiteBodies)) return;
    comparisons ??= [];
    comparisons.push({ node: statement, scope, condition });
  }

  function registerVariable(node: SyntaxNode, current: LexicalScope) {
    const isVar = node.parent?.type === 'variable_declaration';
    const body = isVar ? functionOwner(current, parameterBodies) : current;
    const name = node.childForFieldName('name');
    const copied = isVar ? copiedParameter(body, name) : undefined;
    const owner = copied ?? body;
    const repeated = registerLocalType(node, name, owner, isVar);
    // Declaration queries anchor values on the whole declaration (and JS
    // also captures its export wrapper). The claim must contain those exact
    // declaration ranges while activation still follows this initializer.
    const declaration = node.parent ?? node;
    const anchor =
      declaration.parent?.type === 'export_statement' ? declaration.parent : declaration;
    const uninitializedVar = isVar && node.childForFieldName('value') === null;
    const claimStart = owner.claims.length;
    const declared = boundNames(name);
    if (copied && !uninitializedVar) writes.push({ node, scope: current, names: declared });
    else if (isVar && !uninitializedVar) recordVarWrite(node, current, owner, declared);
    if (!repeated) addVariableClaims(owner, node, anchor, declared, isVar, uninitializedVar);
    declarations.push({ node, scope: owner, claimIndex: claimStart });
    if (name?.type === 'identifier' && (memberResults || (trackWrappers && hasAssignedFunctions)))
      recordWrapperInputs(node, name, owner);
    if ((hasPropertyWrites || trackMethods) && !isVar && name?.type === 'identifier') {
      recordAccessorAlias(node, name, owner);
      recordConstruction(owner, name, node, anchor);
      recordInitializerGuard(node, declaration, owner);
    }
    captureScriptScope?.(node, valueAliases);
  }

  function recordConstruction(
    owner: LexicalScope,
    name: SyntaxNode,
    node: SyntaxNode,
    anchor: SyntaxNode,
  ) {
    const creation = node.childForFieldName('value');
    if (!creation || !anchor.parent) return;
    if (creation.type === 'identifier') {
      // A copy has its own lexical declaration even when the object is
      // shared. Collect its writes there until rebinding checks finish.
      const locals = constructed?.get(owner);
      if (locals?.has(canonicalTypeScriptName(creation.text)))
        locals.set(canonicalTypeScriptName(name.text), node);
      return;
    }
    if (creation.type !== 'new_expression') return;
    const key = canonicalTypeScriptName(name.text);
    if (hasPropertyWrites || mayAssign) {
      constructed ??= new Map();
      const locals = constructed.get(owner) ?? new Map<string, SyntaxNode>();
      locals.set(key, node);
      constructed.set(owner, locals);
    }
    if (
      !receiverFacts ||
      anchor.firstChild?.type !== 'const' ||
      anchor.parent.type !== 'statement_block'
    )
      return;
    localInstances ??= new Map();
    const owners = localInstances.get(key) ?? new Map<LexicalScope, SyntaxNode>();
    owners.set(owner, creation);
    localInstances.set(key, owners);
  }

  let namespaceSources: Map<string, string> | undefined;
  let namespaceForwards: Map<string, LocalExportSpecifier[]> | undefined;
  // A top-level `import Copy = Original` can expose an imported module
  // directly or through a later export list. Only verified loaders publish it.
  function rememberModuleAlias(name: SyntaxNode, local: string, target: string, exported: boolean) {
    const source = namespaceSources?.get(target) ?? target;
    namespaceSources ??= new Map();
    namespaceSources.set(local, source);
    const aliases = options.exportSpecifiers?.get(local);
    if (!exported && !aliases?.length) return;
    namespaceForwards ??= new Map();
    const forwards = namespaceForwards.get(source) ?? [];
    if (exported) forwards.push({ publicName: name, typeOnly: false });
    if (aliases) forwards.push(...aliases);
    namespaceForwards.set(source, forwards);
  }

  function recordImportAlias(node: SyntaxNode, current: LexicalScope) {
    const [name, value] = node.namedChildren.filter((child) => !child.isExtra);
    if (name?.type !== 'identifier' || !value) return;
    add(current, node, [name], { purpose: 'both' });
    const target =
      value.type === 'identifier'
        ? canonicalTypeScriptName(value.text)
        : qualifiedHeritageName(value);
    if (receiverFacts && target) {
      const local = canonicalTypeScriptName(name.text);
      const exported = current === module && node.parent?.type === 'export_statement';
      if (current === module && value.type === 'identifier')
        rememberModuleAlias(name, local, target, exported);
      receiverFacts.namespaceAliases ??= [];
      receiverFacts.namespaceAliases.push({
        scope: makeScopeId({ filePath, range: current.anchor.range, kind: current.kind }),
        name: local,
        target,
        range: rangeOf(node),
        exported,
      });
    }
  }

  function registerType(node: SyntaxNode, current: LexicalScope, parent: LexicalScope) {
    const name = node.childForFieldName('name');
    if (!name) return;
    switch (node.type) {
      case 'class':
        add(current, node, [name], { purpose: 'both', hoisted: true });
        return;
      case 'class_declaration':
      case 'abstract_class_declaration':
        if (
          receiverFacts &&
          parent === module &&
          parentById.get(node.id)?.type === 'export_statement' &&
          !node.hasError &&
          !node.childForFieldName('type_parameters') &&
          plainResultOwner(node)
        ) {
          receiverFacts.exportedConstructors ??= {};
          receiverFacts.exportedConstructors[':' + canonicalTypeScriptName(name.text)] = rangeKey(
            rangeOf(node),
          );
        }
        if (
          (untypedMethods.length || factories?.length || guardClasses) &&
          node.type === 'class_declaration'
        ) {
          const classes = localClasses.get(parent) ?? new Map<string, SyntaxNode>();
          classes.set(canonicalTypeScriptName(name.text), node);
          localClasses.set(parent, classes);
        }
        add(parent, node, [name], { availableFrom: atEnd(node) });
        add(parent, node, [name], { purpose: 'type', hoisted: true });
        return;
      case 'internal_module':
      case 'enum_declaration':
        if (node.type === 'internal_module') {
          namespaceNames ??= new Map();
          const names = namespaceNames.get(parent) ?? new Set<string>();
          names.add(name.text);
          namespaceNames.set(parent, names);
        } else {
          // The enum's type is visible before its value is initialized.
          add(parent, node, [name], { purpose: 'type', hoisted: true });
        }
        add(parent, node, [name], {
          purpose: node.type === 'enum_declaration' ? 'value' : 'both',
          availableFrom: {
            startLine: node.startPosition.row + 1,
            startCol: node.startPosition.column,
          },
        });
        return;
      case 'interface_declaration':
      case 'type_alias_declaration':
        recordTypeAlias(node, name, parent);
        add(parent, node, [name], { purpose: 'type', hoisted: true });
    }
  }

  function recordTypeAlias(node: SyntaxNode, name: SyntaxNode, parent: LexicalScope) {
    if (parent !== module || node.type !== 'type_alias_declaration') return;
    const value = node.childForFieldName('value');
    if (value?.type !== 'union_type' || node.childForFieldName('type_parameters')) return;
    localAssignmentEvidence.unions ??= new Map();
    localAssignmentEvidence.unions.set(canonicalTypeScriptName(name.text), value);
  }

  let erased: Map<string, Set<LexicalScope>> | undefined;
  function recordErasedImports(node: SyntaxNode, current: LexicalScope) {
    if (!options.typeOnlyImports) return;
    for (const name of options.typeOnlyImports(node.text)) {
      erased ??= new Map();
      const owners = erased.get(name);
      if (owners) owners.add(current);
      else erased.set(name, new Set([current]));
    }
  }

  // A body declaration is invisible to default initializers and computed pattern keys.
  function recordParameterExpression(node: SyntaxNode, current: LexicalScope) {
    const body = current.node?.childForFieldName('body');
    if (body?.type !== 'statement_block' || node.endIndex > body.startIndex) return;
    parameterBodies ??= new Set();
    parameterBodies.add(body.id);
  }

  function recordIterationVariable(node: SyntaxNode, current: LexicalScope) {
    if (node.child(1)?.type === 'await') recordSuspension(current, node);
    const kind = node.childForFieldName('kind')?.text;
    const pattern = node.childForFieldName('left');
    const owner = kind === 'var' ? functionOwner(current, parameterBodies) : current;
    if (kind === 'var') add(owner, pattern ?? node, undeclaredByVar(owner, boundNames(pattern)));
    else if (kind) add(owner, pattern ?? node, boundNames(pattern));
    if (kind === undefined || kind === 'var') recordWrite(node, owner, pattern);
  }

  let suspensions: Map<number, SyntaxNode[]> | undefined;
  function recordSuspension(scope: LexicalScope, node: SyntaxNode) {
    if (!trackMethods || !hasPropertyWrites) return;
    const body = propertyBody(scope).node;
    if (!body) return;
    suspensions ??= new Map();
    const points = suspensions.get(body.id);
    if (points) points.push(node);
    else suspensions.set(body.id, [node]);
  }

  function recordComputedKey(node: SyntaxNode, current: LexicalScope) {
    const field = node.parent;
    if (field?.type === 'pair_pattern') return recordParameterExpression(node, current);
    if (!field || !isClassField(field)) return;
    // Key expressions run in the enclosing lexical environment, before
    // the field acquires its instance or static receiver.
    out.push({ '@scope.block': syntheticCapture('@scope.block', node, '') });
    if (isStaticField(field)) recordStaticMember(node, current);
  }

  let copyConstructions: LocatedNode[] | undefined;
  function recordConstructionInputs(node: SyntaxNode, scope: LexicalScope) {
    if (!node.childForFieldName('arguments')?.namedChildCount || !canCopyReceiver()) return;
    copyConstructions ??= [];
    copyConstructions.push({ node, scope });
  }

  function recordNode(node: SyntaxNode, current: LexicalScope, parent: LexicalScope) {
    if (FUNCTION_TYPES.has(node.type)) return registerFunction(node, current, parent);
    switch (node.type) {
      case 'identifier':
      case 'undefined':
      case 'shorthand_property_identifier':
        return recordFirstInstanceCall(node, current);
      case 'comment':
        return recordErasedImports(node, current);
      case 'required_parameter':
      case 'optional_parameter':
        if (node.childCount >= 3 && node.childForFieldName('value'))
          recordParameterExpression(node, current);
        return;
      case 'assignment_pattern':
      case 'object_assignment_pattern':
        return recordParameterExpression(node, current);
      case 'computed_property_name':
        return recordComputedKey(node, current);
      case 'statement_block':
      case 'for_statement':
        return recordEnclosedStores(node, current);
      case 'if_statement':
        return clearJoinedMemberWrite(node, current);
      case 'variable_declarator':
        return registerVariable(node, current);
      case 'export_statement':
        return recordWrapperInputs(node, undefined, current);
      case 'import_alias':
        return recordImportAlias(node, current);
      case 'catch_clause':
        add(
          current,
          node.childForFieldName('parameter') ?? node,
          boundNames(node.childForFieldName('parameter')),
        );
        return;
      case 'await_expression':
      case 'yield_expression':
        return recordSuspension(current, node);
      case 'for_in_statement':
        return recordIterationVariable(node, current);
      case 'class':
      case 'class_declaration':
      case 'abstract_class_declaration':
      case 'internal_module':
      case 'enum_declaration':
      case 'interface_declaration':
      case 'type_alias_declaration':
        return registerType(node, current, parent);
      case 'binary_expression':
      case 'ternary_expression': {
        if (maySelect && choiceOperator(node)) {
          tested ??= new Map();
          tested.set(node.id, current);
        }
        return;
      }
      case 'with_statement':
        captureScriptScope?.(node);
        return;
      case 'new_expression':
        observeInstanceAccess(node);
        computedConstructors?.push({ node, scope: current });
        return recordConstructionInputs(node, current);
      case 'member_expression':
      case 'subscript_expression':
        return observeInstanceAccess(node);
      case 'call_expression':
        observeInstanceAccess(node);
        captureScriptScope?.(node);
        calls.push({ node, scope: current });
        return;
      case 'assignment_expression':
      case 'augmented_assignment_expression':
        recordWrite(node, current, node.childForFieldName('left'));
        return;
      case 'update_expression':
        recordWrite(node, current, node.childForFieldName('argument'));
        return;
      case 'unary_expression':
        return recordDeletion(node, current);
      case 'import_statement':
        scopesAt.set(rangeKey(rangeOf(node)), current);
        if (node.namedChildren.some((child) => child.type === 'import_require_clause'))
          equalsImports.push({ node, scope: current });
    }
  }

  // In preorder each parent establishes the scope for its children. Siblings
  // read the same slot even after a nested declaration opened another scope.
  function collectLexicalFacts() {
    const enclosing = [module];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const depth = depths[i];
      const parent = enclosing[depth];
      const current = enterScope(node, parent);
      if (literals || trackSetters || iterationSources) recordLiteralUse(node, current);
      if ((hasBind || trackMethods || mayAssign) && node.type === 'call_expression')
        recordBindOverride(node, current);
      enclosing[depth + 1] = current;
      recordCreationReceiver(node, current);
      narrowing?.observe(node, current);
      if (aliases && (node.type === 'function_type' || node.type === 'object_type'))
        aliases.annotation(node, current);
      recordNode(node, current, parent);
    }
  }
  collectLexicalFacts();
  // Direct eval can replace an exported class or local binding even in a strict module.
  const hasDirectEval =
    (text.includes('eval') || text.includes(String.raw`\u`)) &&
    calls.some(({ node }) => isDirectEval(node));
  if (receiverFacts?.exportedConstructors && hasDirectEval)
    delete receiverFacts.exportedConstructors;

  type TimerImport = { scope: LexicalScope; namespace: boolean; availableAt?: number };
  let timerImports: Map<string, TimerImport[]> | undefined;
  const rememberTimerImport = (match: CaptureMatch, scope: LexicalScope, availableAt?: number) => {
    const source = match['@import.source']?.text;
    if (
      (source !== 'node:timers' && source !== 'timers') ||
      match['@import.type-only'] ||
      match['@import.data']
    )
      return;
    const kind = match['@import.kind']?.text;
    const name = match['@import.name']?.text;
    const namespace = kind === 'namespace' && availableAt === undefined;
    if (!namespace && (!name || !nodeTimerFunctions.has(canonicalTypeScriptName(name)))) return;
    const local = match['@import.alias']?.text ?? name;
    if (!local) return;
    timerImports ??= new Map();
    const key = canonicalTypeScriptName(local);
    const records = timerImports.get(key) ?? [];
    records.push({ scope, namespace, availableAt });
    timerImports.set(key, records);
  };

  let importedNamespaces: Set<string> | undefined;
  let importedValues: Set<string> | undefined;
  function rememberImportedValue(kind: string, name: string, match: CaptureMatch) {
    if (namespaceForwards && kind === 'namespace' && !match['@import.data'])
      out.push(...forwardedImportMatches([match], namespaceForwards));
    if (match['@import.type-only']) return;
    if ((computedCalls || methodWrites?.length) && kind !== 'namespace') {
      importedValues ??= new Set();
      importedValues.add(canonicalTypeScriptName(name));
    }
    if ((computedCalls || options.returnedCallables) && kind === 'namespace') {
      importedNamespaces ??= new Set();
      importedNamespaces.add(canonicalTypeScriptName(name));
    }
    if (
      (factories?.length || untypedMethods.length) &&
      (kind === 'named' || kind === 'named-alias' || kind === 'default')
    ) {
      importedConstructors ??= new Set();
      importedConstructors.add(canonicalTypeScriptName(name));
    }
  }
  // Static imports establish loader identity before any require call is inspected.
  function registerStaticImports() {
    for (const match of out) {
      const anchor = match['@import.statement'];
      const kind = match['@import.kind']?.text;
      if (
        !anchor ||
        !kind ||
        kind.startsWith('reexport') ||
        kind === 'dynamic' ||
        kind === 'side-effect'
      )
        continue;
      const name = match['@import.alias']?.text ?? match['@import.name']?.text;
      const scope = scopesAt.get(rangeKey(anchor.range));
      if (!name || !scope) continue;
      scope.names.add(name);
      if (scope === module) rememberImportedValue(kind, name, match);
      rememberTimerImport(match, scope);
      const claim: NameClaim = {
        name,
        range: anchor.range,
        kind: 'import',
        purpose: match['@import.type-only'] ? 'type' : 'both',
        hoisted: true,
      };
      addImportClaim(scope.claims, claim);
    }
    for (const { node, scope } of equalsImports) {
      const clause = node.namedChildren.find((child) => child.type === 'import_require_clause')!;
      const name = clause.namedChildren.find((child) => child.type === 'identifier');
      if (name) scope.names.add(name.text);
    }
  }
  registerStaticImports();
  recordBlockFunctions(blockFunctions, root, text, filePath, parameterBodies);

  // An assignment to an actual local shadow does not mutate the ambient loader.
  // A write to the ambient loader makes its identity unknown for this file.
  const assigned = text.includes('let')
    ? uninitializedLocals(declarations, hasDeclaredType, results)
    : undefined;
  const mutableBindings = indexMutableObjects(
    filePath,
    mutableObjects,
    declarations,
    out,
    definiteBodies,
  );
  let ambientLoaderWritten = false;
  let ambientObjectWritten = false;
  const wrapperWrites: Array<LocalImportFacts['wrapperWrites'][number]> = [];
  let wrapperAliases: ReturnType<typeof indexConstWrapperAliases> | undefined;
  // All lexical declarations and static imports are known. A name's identity
  // must not depend on whether an unrelated write or loader was observed.
  const escaped = text.includes('\\') ? indexEscapedNames(scopes.values()) : undefined;
  function unescapedIteratorCalls(sources: Map<string, IterationUses>) {
    const slots = new Set<string>();
    for (const [name, uses] of sources) {
      const reads = new Map<LexicalScope, IteratorUse>();
      for (const [scope, kind] of uses.reads) {
        const owner = bindingOwner(scope, name, escaped);
        if (owner) recordIteratorRead(reads, owner, kind);
      }
      for (const [owner, kind] of reads) {
        const node = uses.declarations.get(owner);
        if (!node) continue;
        if (
          kind === 'opaque' ||
          node.childForFieldName('value')?.childForFieldName('function')?.type !== 'identifier'
        )
          uses.declarations.delete(owner);
        else if (kind === 'loop') slots.add(rangeKey(rangeOf(node)));
      }
    }
    return slots;
  }
  function bindSavedIterators(sources: Map<string, IterationUses>) {
    const slots = unescapedIteratorCalls(sources);
    if (!slots.size) return;
    for (const [i, match] of out.entries()) {
      const alias = match['@type-binding.alias'];
      if (!alias || !slots.has(rangeKey(alias.range))) continue;
      const type = match['@type-binding.type'];
      if (type)
        out[i] = {
          ...match,
          '@type.iterator': {
            ...type,
            name: '@type.iterator',
            text: ITERATOR_ALIAS_PREFIX + 'call:' + canonicalTypeScriptName(type.text),
          },
        };
    }
  }
  if (iterationSources && !hasDirectEval) bindSavedIterators(iterationSources);

  function savedIteration(node: SyntaxNode, scope: LexicalScope, before: number) {
    if (node.type !== 'identifier') return { node, scope };
    const name = canonicalTypeScriptName(node.text);
    const owner = bindingOwner(scope, name, escaped);
    const declared = owner && iterationSources?.get(name)?.declarations.get(owner);
    if (!owner || !declared || declared.endIndex > before) return;
    const value = declared.childForFieldName('value');
    if (value) return { node: value, scope: owner };
  }

  function recordGeneratorValue({ node, scope }: LocatedNode) {
    if (!receiverFacts) return;
    const read = iteratorValueReceiver(node);
    if (!read || (read.requiresUndefined && bindingOwner(scope, 'undefined', escaped))) return;
    const result = savedIteration(read.receiver, scope, read.start);
    const step = result && freshIteratorStep(result.node);
    if (!result || !step) return;
    const producer = savedIteration(step.producer, result.scope, step.call.startIndex);
    const name = producer && emptyInvocation(producer.node);
    if (!producer || name?.type !== 'identifier') return;
    receiverFacts.generatorValues ??= {};
    receiverFacts.generatorValues[rangeKey(rangeOf(node))] = {
      name: canonicalTypeScriptName(name.text),
      scope: makeScopeId({
        filePath,
        kind: producer.scope.kind,
        range: producer.scope.anchor.range,
      }),
      ...(step.producer.type === 'identifier' && { origin: rangeOf(name) }),
      at: rangeOf(step.call),
      awaited: step.awaited,
      read: read.kind,
    };
  }
  // Exported properties are published for qualified lookups. A bare spelling
  // still needs a lexical declaration, which may appear later in the file.
  wrapperProperties?.forEach(({ node, scope, name }) => {
    if (!bindingOwner(scope, name, escaped))
      scope.claims.push({ name, range: rangeOf(node), kind: 'blocked', purpose: 'value' });
  });
  function recordWrapperWrite(node: SyntaxNode, scope: LexicalScope) {
    const rhs = unwrapWriteTarget(
      node.childForFieldName(node.type === 'variable_declarator' ? 'value' : 'right'),
    );
    let savedAt: number | undefined;
    const alias = rhs?.type === 'identifier' ? canonicalTypeScriptName(rhs.text) : undefined;
    if (alias && alias !== 'module') {
      const owner = bindingOwner(scope, alias, escaped);
      if (owner) {
        wrapperAliases ??= indexConstWrapperAliases(declarations, module, escaped);
        savedAt = wrapperAliases.get(owner)?.get(alias);
      }
    }
    const globalUndefined = rhs?.type === 'undefined' && !bindingOwner(scope, 'undefined', escaped);
    wrapperWrites.push({ node, savedAt, globalUndefined });
  }

  // An immediately invoked function can end the caller's current value.
  // Its inner assignment cannot establish a new value in the outer block.
  function immediateWriter(body: LexicalScope, owner: LexicalScope) {
    return body.parent && propertyBody(body.parent) === owner && synchronousInvocation(body.node);
  }

  function recordLocalWrite(
    node: SyntaxNode,
    scope: LexicalScope,
    canonical: string,
    owner: LexicalScope | undefined,
  ) {
    const mutable = mutableBindings.get(canonical);
    const pending = assigned?.get(canonical);
    if (owner) {
      localClasses.get(owner)?.delete(canonical);
      factoryWrite(owner, canonical);
    }
    if (!onModuleBindingWrite && canonical !== 'module' && !mutable && !pending) return;
    if (owner && pending) {
      // A deferred mutation can run at any invocation, in either order.
      const body = propertyBody(scope);
      const declared = propertyBody(owner);
      if (body !== declared && !immediateWriter(body, declared)) pending.delete(owner);
      else pending.get(owner)?.writes.push(node);
    }
    const binding = owner && mutable?.get(owner);
    // recordObjectDeclaration already classified var initializers, including
    // repeated declarations. Treating one as an opaque assignment here would
    // discard the evidence that its new object replaced the old receiver.
    const replacement =
      binding && owner && node.type !== 'variable_declarator'
        ? recordMutableObjectWrite(
            out,
            binding,
            node,
            propertyBody(scope) === propertyBody(owner),
            definiteBodies,
            nestedWrites,
          )
        : undefined;
    if (owner === module) onModuleBindingWrite?.(canonical, node);
    if (canonical === 'module' && (!owner || owner === module)) recordWrapperWrite(node, scope);
    return replacement;
  }

  function uncertainCopy(target: SyntaxNode) {
    uncertainCopies ??= new Set();
    uncertainCopies.add(rangeKey(rangeOf(target)));
  }

  function callableUpdates(scope: LexicalScope): Record<string, Range[]> {
    callableWrites ??= new Map();
    const names = callableWrites.get(scope) ?? Object.create(null);
    callableWrites.set(scope, names);
    return names;
  }

  function statementBranch(statement: SyntaxNode | null | undefined) {
    const counted = statement && countedStores?.get(statement.id);
    if (counted) return counted;
    return literalBranch(
      statement?.parent?.type === 'statement_block' ? statement.parent : statement,
    );
  }

  function recordCallableWrite(write: BindingWrite, target: SyntaxNode) {
    const { node, scope, executionScope: body, name } = write;
    const deferred = body !== propertyBody(scope);
    // A closure can order its own assignments. Its owner cannot predict
    // when it runs, so no captured initializer is safe across invocations.
    if (deferred) callableUpdates(scope)[name] ??= [];
    if (body.kind !== 'Function') return;
    if (!deferred && (scope !== body || !isParameter(scope, name, parameterNames))) return;
    if (!assignedValue(node, name, false)) return;
    const bodyId = body.node?.childForFieldName('body')?.id;
    const branch = node.type === 'variable_declarator' ? statementBranch(node.parent) : undefined;
    if (branch?.taken !== false) {
      const updates = callableUpdates(body);
      updates[name] ??= [];
      updates[name].push(rangeOf(node));
    }
    // A conditional store ends certainty about the previous value without
    // proving that the replacement reaches a later invocation.
    if (!directAssignment(node, bodyId) && !(branch?.taken && branch.owner === bodyId)) {
      uncertainCopy(target);
    }
  }

  function recordModuleWrite(node: SyntaxNode, scope: LexicalScope, canonical: string) {
    writtenModuleBindings ??= new Map();
    const body = functionOwner(scope);
    const at = body === module ? node.startIndex : 0;
    const writer =
      body.node?.type === 'function_declaration' && body.parent === module
        ? body.node.childForFieldName('name')
        : undefined;
    if (writer && !writtenModuleBindings.has(canonical)) {
      deferredModuleWrites ??= new Map();
      deferredModuleWrites.set(canonical, canonicalTypeScriptName(writer.text));
    } else deferredModuleWrites?.delete(canonical);
    writtenModuleBindings.set(
      canonical,
      Math.min(at, writtenModuleBindings.get(canonical) ?? Infinity),
    );
  }

  function applyBindingWrite(node: SyntaxNode, scope: LexicalScope, name: SyntaxNode) {
    const canonical = canonicalTypeScriptName(name.text);
    const owner = bindingOwner(scope, canonical, escaped);
    const replacement = recordLocalWrite(node, scope, canonical, owner);
    if (canonical === 'require' && !owner) ambientLoaderWritten = true;
    if (canonical === 'Object' && !owner) ambientObjectWritten = true;
    if (!owner) return;
    const write = { node, scope: owner, name: canonical, executionScope: propertyBody(scope) };
    if (methodWrites && constructed && scope !== owner) {
      receiverWriteScopes ??= new Map();
      receiverWriteScopes.set(node.id, scope);
    }
    bindingWrites.push(write);
    recordCallableWrite(write, name);
    if (owner === module) recordModuleWrite(node, scope, canonical);
    if (hasBind || literals || valueAliases) {
      aliasWrites ??= [];
      aliasWrites.push({
        name: canonical,
        scope,
        at: node.startIndex,
        assignment: true,
        replacement,
        write: node,
      });
    }
    // The loop's element type owns a lexical binding, even before a later
    // assignment in the body. A local shadow has a different owner.
    const loop = owner.node;
    if (
      (loop?.type === 'for_in_statement' && loop.childForFieldName('operator')?.type === 'of') ||
      opaqueParameters.get(owner)?.has(canonical)
    )
      opaqueParameterWrites.add(rangeKey(rangeOf(name)));
  }
  function resolveWrites() {
    for (const { node, scope, names } of writes) {
      for (const name of names) applyBindingWrite(node, scope, name);
    }
    if (options.returnedCallables) {
      if (hasDirectEval) options.returnedCallables.moduleWrites = 'dynamic';
      else if (writtenModuleBindings) {
        options.returnedCallables.moduleWrites = [...writtenModuleBindings.keys()];
        if (deferredModuleWrites?.size)
          options.returnedCallables.deferredModuleWrites = [...deferredModuleWrites];
      }
    }
    for (const owners of mutableBindings.values()) {
      for (const binding of owners.values()) finishMutableObject(binding, out);
    }
    narrowing?.emit(out, localClasses, escaped);
  }
  resolveWrites();
  // Function declarations can be reassigned, including from a nested scope.
  if (returned && changedFactories) {
    for (const key in returned) {
      const factory = scopes.get(scopeKey(returned[key], 'Function'));
      if (factory?.node?.type !== 'function_declaration') continue;
      const name = factory.node.childForFieldName('name');
      if (
        !factory.parent ||
        !name ||
        changedFactories.get(factory.parent)?.has(canonicalTypeScriptName(name.text))
      )
        delete returned[key];
    }
    if (!Object.keys(returned).length) delete options.returnedCallables?.factories;
  }
  // A receiver annotation belongs to the signature. A same-named class
  // declared in the function body is invisible there, even after hoisting.
  function resolveDeclaredReceivers() {
    if (!declaredReceivers) return;
    for (const i of declaredReceivers) {
      const declared = out[i]['@type.declared-this'];
      const receiver = declared ?? out[i]['@type.class-this'];
      const binding = declared && out[i]['@type-binding.this'];
      if (receiverFacts && binding) {
        receiverFacts.declaredReceivers ??= {};
        receiverFacts.declaredReceivers[rangeKey(binding.range)] = true;
      }
      const scope = scopes.get(scopeKey(receiver.range, 'Function'));
      if (!scope?.parent) continue;
      const self = receiver.text === 'this';
      if (!self && !bodyShadowsReceiver(scope, receiver.text)) continue;
      // A class declaration's outer binding precedes its own type parameters.
      const enclosing = scope.parent;
      const owner =
        self && enclosing.node?.type.endsWith('class_declaration')
          ? (enclosing.parent ?? enclosing)
          : enclosing;
      out[i] = {
        ...out[i],
        '@type.lookup-scope': {
          ...receiver,
          name: '@type.lookup-scope',
          text: makeScopeId({ filePath, range: owner.anchor.range, kind: owner.kind }),
        },
      };
    }
  }

  function bodyShadowsReceiver(scope: LexicalScope, spelling: string) {
    const value = spelling.startsWith('typeof ');
    const path = value ? spelling.slice(7) : spelling;
    const name = canonicalTypeScriptName(path.split('.', 1)[0]);
    let bodyValue = false;
    for (const claim of scope.claims) {
      if (canonicalTypeScriptName(claim.name) !== name) continue;
      if (!value) {
        if (claim.purpose !== 'value' || path.includes('.')) return true;
      } else if (claim.purpose !== 'type') {
        // Parameters and hoisted functions remain visible to a value query.
        if (claim.hoisted) return false;
        bodyValue = true;
      }
    }
    return bodyValue;
  }

  function resolveCreationReceivers() {
    if (!creationReceivers.size && !decoratorCallers) return;
    for (let i = 0; i < out.length; i++) {
      const receiver =
        out[i]['@reference.receiver'] ??
        (out[i]['@reference.property-owner-straight'] && out[i]['@reference.name']);
      const entry =
        receiver && creationReceivers.get(receiver.range.startLine + ':' + receiver.range.startCol);
      if (!entry) {
        if (!decoratorCallers) continue;
        const call =
          out[i]['@reference.call.free'] ??
          out[i]['@reference.call.member'] ??
          out[i]['@reference.call.constructor'];
        const caller = call && decoratorCallers.get(rangeKey(call.range));
        if (caller) out[i] = { ...out[i], '@reference.caller-scope': caller };
        continue;
      }
      const { owner, caller } = entry;
      out[i] = {
        ...out[i],
        '@reference.lookup-scope': {
          ...receiver,
          name: '@reference.lookup-scope',
          text: makeScopeId({ filePath, range: owner.anchor.range, kind: owner.kind }),
        },
        ...(caller && {
          '@reference.caller-scope': {
            ...receiver,
            name: '@reference.caller-scope',
            text: makeScopeId({ filePath, range: caller.anchor.range, kind: caller.kind }),
          },
        }),
      };
    }
  }

  function localResult(scope: LexicalScope, name: string) {
    let owner = bindingOwner(scope, name, escaped);
    if (owner === scope) {
      const ref = valueTypeQuery(scope, name);
      if (!ref) return;
      name = ref;
      owner = bindingOwner(scope, name, escaped);
    }
    const target = owner && localClasses.get(owner)?.get(name);
    if (target && owner) return { name, owner, target };
  }

  // Follow a single local yield* call. The callee must supply the
  // constructor directly, so cycles and conditional paths stay unresolved.
  function delegatedConstructor(scope: LexicalScope, node: SyntaxNode) {
    if (!generators || hasDirectEval) return;
    const name = delegatedProducer(node);
    const owner = name && bindingOwner(scope, name, escaped);
    if (!name || !owner || changedFactories?.get(owner)?.has(name)) return;
    const producer = generators.get(owner)?.get(name);
    if (!producer?.scope.node || !producer.result) return;
    const { scope: target, result } = producer;
    if (target.node?.firstChild?.type === 'async' && node.firstChild?.type !== 'async') return;
    if (bindingOwner(scope, result.name, escaped) !== bindingOwner(target, result.name, escaped))
      return;
    // A bare yield* forwards yielded elements but discards the return.
    return { name: result.name, created: result.created, slot: 'present' as const };
  }

  function untypedFactory(node: SyntaxNode) {
    return (
      !node.hasError &&
      !node.childForFieldName('return_type') &&
      // A parameterless declaration can directly construct a fixed local
      // class independently of its erased type arguments.
      (!node.childForFieldName('type_parameters') ||
        (node.type === 'function_declaration' &&
          !node.childForFieldName('parameters')?.namedChildCount)) &&
      !hasDeclaredType?.(node)
    );
  }
  function freeFactoryResult(node: SyntaxNode, scope: LexicalScope) {
    const owner = scope.parent;
    const declaration =
      node.type === 'function_declaration' || node.type === 'generator_function_declaration'
        ? node
        : constFunctionBinding(node, true);
    const name = declaration?.childForFieldName('name');
    if (
      !owner ||
      name?.type !== 'identifier' ||
      changedFactories?.get(owner)?.has(canonicalTypeScriptName(name.text)) ||
      !untypedFactory(node)
    )
      return;
    if (generatorFunction(node)) {
      const producer = generators?.get(owner)?.get(canonicalTypeScriptName(name.text));
      const result = producer?.scope === scope ? producer.result : singleYieldConstructor(node);
      return result ?? delegatedConstructor(scope, node);
    }
    return factoryConstruction(node);
  }
  function factoryConstruction(node: SyntaxNode) {
    if (node.children.some((child) => child.type === 'async')) return;
    const body = node.childForFieldName('body');
    return methodConstruction(
      body && body.type !== 'statement_block' ? body : singleReturnExpression(node),
    );
  }
  function inlineThisMethod(value: SyntaxNode) {
    if (value.type !== 'arrow_function' && value.type !== 'function_expression') return false;
    const write = value.parent;
    const left =
      write?.type === 'assignment_expression' ? write.childForFieldName('left') : undefined;
    return left?.type === 'member_expression' && left.childForFieldName('object')?.type === 'this';
  }
  function inferredMethodResult(node: SyntaxNode, owner: LexicalScope | undefined, name?: string) {
    if (node.type === 'method_definition') return methodBodyResult(node);
    if (inlineThisMethod(node) && untypedFactory(node)) return factoryConstruction(node);
    const field = enclosingCallableField(node);
    if (
      !field ||
      owner?.kind !== 'Class' ||
      !plainResultOwner(owner.node, true) ||
      field.childForFieldName('decorator') ||
      assignedCallableType(field, node) ||
      generatorFunction(node) ||
      hasDeclaredType?.(field) ||
      !untypedFactory(node)
    )
      return;
    if (
      hasDirectEval ||
      options.returnedCallables?.dynamicScopes ||
      !name ||
      classMemberChanged(owner, field, canonicalTypeScriptName(name))
    )
      return;
    return factoryConstruction(node);
  }
  function recordImportedResult(
    scope: LexicalScope,
    result: Construction,
    getter: boolean,
    slot?: GeneratorRead,
  ) {
    const { name, created } = result;
    const node = scope.node;
    if (!node) return;
    const member = node.type === 'method_definition' && scope.parent?.kind === 'Class';
    const ordinary =
      (node.type === 'function_declaration' || generatorFunction(node)) && scope.parent === module;
    if (
      !receiverFacts ||
      !importedConstructors?.has(name) ||
      (!ordinary && !member) ||
      node.childForFieldName('type_parameters') ||
      node.childForFieldName('parameters')?.namedChildCount ||
      (!slot && node.childForFieldName('body')?.namedChildCount !== 1) ||
      created.childForFieldName('constructor')?.type !== 'identifier' ||
      created.childForFieldName('type_arguments') ||
      created.childForFieldName('arguments')?.namedChildCount ||
      bindingOwner(scope, name, escaped) !== module
    )
      return;
    if (member && (scope.parent?.parent !== module || explicitConstructor(node))) return;
    const id = makeScopeId({ filePath, kind: 'Function', range: rangeOf(node) });
    receiverFacts.importedResults ??= [];
    receiverFacts.importedResults.push({
      scope: id,
      ...(slot && { iteration: yieldBinding(node, id, slot) }),
      name,
      at: rangeOf(created),
      ...(getter && { getter: true as const }),
    });
    return true;
  }
  function recordFactory(scope: LexicalScope, owner: LexicalScope, name: string) {
    if (
      !assigned?.size ||
      owner !== module ||
      scope.parent !== module ||
      scope.node?.type !== 'function_declaration'
    )
      return;
    const fn = scope.node.childForFieldName('name');
    if (!fn) return;
    localAssignmentEvidence.factories ??= new Map();
    localAssignmentEvidence.factories.set(canonicalTypeScriptName(fn.text), name);
  }

  let delegated: { scope: LexicalScope; member: SyntaxNode }[] | undefined;
  // Only a direct, earlier base in the same scope can supply a local contract.
  function localBase(target: SyntaxNode, owner: LexicalScope) {
    const heritage = target.namedChildren.find((node) => node.type === 'class_heritage');
    const clause = heritage?.namedChildren.find((node) => !node.isExtra);
    const ref = clause?.type === 'extends_clause' ? clause.childForFieldName('value') : clause;
    if (ref?.type !== 'identifier') return;
    const name = canonicalTypeScriptName(ref.text);
    const base = localClasses.get(owner)?.get(name);
    if (
      !base ||
      base.endIndex > target.startIndex ||
      base.childForFieldName('type_parameters') ||
      changedFactories?.get(owner)?.has(name)
    )
      return;
    return base;
  }

  // A derived class without its own constructor forwards its arguments.
  function resultConstructor(target: SyntaxNode, owner: LexicalScope) {
    const own = localResultClass(target, typed);
    if (own !== undefined || target.hasError || !plainResultOwner(target, true)) return own;
    if (target.childForFieldName('body')?.namedChildren.some(explicitConstructor)) return;
    const base = localBase(target, owner);
    if (base) return localResultClass(base, typed);
  }
  function resolveMethodResults() {
    if (!localClasses.size && !importedConstructors?.size) return;
    const constructors = new Map<SyntaxNode, ReturnType<typeof localResultClass>>();
    let members: Map<number, Map<string, SyntaxNode>> | undefined;
    function instanceMembers(node: SyntaxNode) {
      const known = members?.get(node.id);
      if (known) return known;
      const keys = new Map<string, SyntaxNode>();
      for (const member of node.childForFieldName('body')?.namedChildren ?? []) {
        const key = member.childForFieldName('name') ?? member.childForFieldName('property');
        if (!key || hasMethodModifier(member, 'static') || explicitConstructor(member)) continue;
        keys.set(methodPropertyName(key) ?? key.text, member);
      }
      members ??= new Map();
      members.set(node.id, keys);
      return keys;
    }

    // A fluent base may promise the receiver itself, or a named structural
    // result. Reject a conflicting construction before it reaches saved values.
    function conflictsWithFluentBase(
      method: SyntaxNode,
      parent: LexicalScope | undefined,
      target: SyntaxNode,
    ) {
      const home = parent?.node;
      if (
        method.type !== 'method_definition' ||
        !home ||
        !parent.parent ||
        home.id === target.id ||
        hasMethodModifier(method, 'static')
      )
        return false;
      const base = localBase(home, parent.parent);
      const key = method.childForFieldName('name');
      if (!base || !key) return false;
      const overridden = instanceMembers(base).get(methodPropertyName(key) ?? key.text);
      if (
        overridden?.type !== 'method_definition' ||
        singleReturnExpression(overridden)?.type !== 'this'
      )
        return false;
      const result = overridden.childForFieldName('return_type')?.lastNamedChild;
      if (!result) return !hasDeclaredType?.(overridden);
      if (result.type === 'this_type') return true;
      if (result.type !== 'type_identifier' || !plainResultOwner(target)) return false;
      const contract = localClasses.get(parent.parent)?.get(canonicalTypeScriptName(result.text));
      if (!contract || contract.id === target.id) return false;
      const actual = instanceMembers(target);
      for (const [name, member] of instanceMembers(contract)) {
        if (!actual.has(name) && !member.children.some((token) => token.type === '?')) return true;
      }
      // Matching member names alone cannot prove structural compatibility.
      // Keep the construction tied to the overriding body for the provider.
      return undefined;
    }

    function publish(
      scope: LexicalScope,
      result: Construction,
      getter: boolean,
      slot?: GeneratorRead,
    ) {
      if (!scope.node) return;
      const origin = localResult(scope, result.name);
      if (!origin) return recordImportedResult(scope, result, getter, slot) ? null : undefined;
      const { name, owner, target } = origin;
      if (!constructors.has(target)) constructors.set(target, resultConstructor(target, owner));
      if (!validConstruction(target, constructors.get(target), result.created, scope)) return;
      const conflict = conflictsWithFluentBase(scope.node, scope.parent, target);
      if (conflict) return;
      recordConstructorResult(out, filePath, scope.node, name, owner, getter, slot);
      return conflict === undefined ? null : origin;
    }
    const infer = (i: number, tag: '@declaration.method' | '@declaration.function') => {
      const method = out[i][tag];
      const scope = scopes.get(scopeKey(method.range, 'Function'));
      if (!scope?.node) return;
      const result: FactoryResult | { member: SyntaxNode } | undefined =
        tag === '@declaration.method'
          ? inferredMethodResult(scope.node, scope.parent, out[i]['@declaration.name']?.text)
          : freeFactoryResult(scope.node, scope);
      if (!result) return;
      if ('member' in result) {
        delegated ??= [];
        delegated.push({ scope, member: result.member });
        return;
      }
      const getter = tag === '@declaration.method' && hasMethodModifier(scope.node, 'get');
      if (getter) {
        const home = scope.parent?.node;
        const key = home?.childForFieldName('name');
        if (!key || localResult(scope, canonicalTypeScriptName(key.text))?.target.id !== home?.id)
          return;
      }
      const generic =
        tag === '@declaration.function' && scope.node.childForFieldName('type_parameters');
      if (generic && result.created.childForFieldName('type_arguments')) return;
      const origin = publish(scope, result, getter, result.slot);
      if (result.terminal) publish(scope, result.terminal, false, 'return');
      // Keep generic origins on the function scope until its call has been checked.
      if (origin === undefined || getter || result.slot || generic) return;
      if (origin) recordFactory(scope, origin.owner, origin.name);
      out[i] = {
        ...out[i],
        [tag]: {
          ...method,
          declaration: {
            ...method.declaration,
            ...(origin && { returnType: origin.name }),
            untypedReturnKind: 'unknown',
          },
        },
      };
    };
    for (const i of untypedMethods) infer(i, '@declaration.method');
    if (factories) for (const i of factories) infer(i, '@declaration.function');
  }
  resolveDeclaredReceivers();
  resolveCreationReceivers();

  const validRequireCalls = new Map<number, Set<string>>();
  // Loaders need the exact initializer. Timer registrations also allow
  // grouping and assertions around a call, without relaxing loader identity.
  const declarationByValue = new Map<number, LocatedNode>();
  let wrappedCalls: Map<number, SyntaxNode> | undefined;
  let functions: Map<string, Map<LexicalScope, number>> | undefined;
  function recordFunction(entry: LocatedNode, until = Infinity) {
    const key = entry.node.childForFieldName('name');
    if (key?.type !== 'identifier') return;
    functions ??= new Map();
    const name = canonicalTypeScriptName(key.text);
    const owners = functions.get(name) ?? new Map<LexicalScope, number>();
    owners.set(entry.scope, until);
    functions.set(name, owners);
  }

  function callsDeclaredFunction(callee: SyntaxNode | undefined, scope: LexicalScope) {
    if (!functions || callee?.type !== 'identifier') return false;
    const name = canonicalTypeScriptName(callee.text);
    const owners = functions.get(name);
    const owner = owners && bindingOwner(scope, name, escaped);
    const until = owner && owners.get(owner);
    return until !== undefined && callee.startIndex < until;
  }

  function callbackWrites() {
    type Updates = {
      writes: SyntaxNode[];
      declaration?: SyntaxNode;
      deferred?: boolean;
      deferredWrite?: SyntaxNode;
    };
    const byName = new Map<string, Map<LexicalScope, Updates>>();
    for (const { scope, name, node, executionScope } of bindingWrites) {
      const owners = byName.get(name) ?? new Map<LexicalScope, Updates>();
      const entry: Updates = owners.get(scope) ?? { writes: [] };
      entry.writes.push(node);
      if (executionScope !== propertyBody(scope)) entry.deferredWrite ??= node;
      owners.set(scope, entry);
      byName.set(name, owners);
    }
    // A deferred callee can execute on either side of the write.
    for (const { node, scope } of calls) {
      const callee = propertyValueNode(node.childForFieldName('function') ?? undefined);
      if (callee?.type !== 'identifier') continue;
      const name = canonicalTypeScriptName(callee.text);
      const owners = byName.get(name);
      const owner = owners && bindingOwner(scope, name, escaped);
      const entry = owner && owners.get(owner);
      if (owner && entry && propertyBody(scope) !== propertyBody(owner)) entry.deferred = true;
    }
    return byName;
  }

  function directWriteBody(node: SyntaxNode) {
    let owner = node.parent?.parent;
    if (owner?.type === 'export_statement') owner = owner.parent;
    // Ordinary nested blocks are unconditional. Stop at control flow,
    // including a loop or a conditional around the block.
    while (
      owner?.type === 'statement_block' &&
      (owner.parent?.type === 'statement_block' || owner.parent?.type === 'program')
    )
      owner = owner.parent;
    return owner?.id;
  }

  function assignedValue(write: SyntaxNode, name: string, declared: boolean) {
    const variable = write.type === 'variable_declarator';
    if (
      !variable &&
      (write.type !== 'assignment_expression' ||
        unwrapWriteTarget(write.childForFieldName('left'))?.type !== 'identifier')
    )
      return;
    const right = propertyValueNode(
      write.childForFieldName(variable ? 'value' : 'right') ?? undefined,
    );
    if (!right || (declared && right.type !== 'identifier' && !FUNCTION_TYPES.has(right.type)))
      return;
    if (right.type === 'identifier' && canonicalTypeScriptName(right.text) === name) return;
    return right;
  }

  function directAssignment(write: SyntaxNode, body: number | undefined) {
    return (
      body !== undefined &&
      (write.type === 'variable_declarator' || write.parent?.type === 'expression_statement') &&
      directWriteBody(write) === body
    );
  }

  function replacementValue(
    node: SyntaxNode,
    write: SyntaxNode,
    name: string,
    declared: boolean,
    scope?: LexicalScope,
  ) {
    if (write.startIndex < node.endIndex) return;
    if (
      !directAssignment(write, directWriteBody(node)) &&
      (!scope || !methodWriteOffset(scope, write))
    )
      return;
    return assignedValue(write, name, declared);
  }

  // Simple consecutive assignments to a lexical binding cannot run a
  // closure between writes. An intervening statement or a possible getter
  // makes the value seen by a deferred read uncertain.
  function uninterruptedAssignments(
    node: SyntaxNode,
    scope: LexicalScope,
    writes: readonly SyntaxNode[],
  ) {
    const declaration = node.parent;
    if (declaration?.type !== 'lexical_declaration' || declaration.lastNamedChild?.id !== node.id)
      return false;
    let previous =
      declaration.parent?.type === 'export_statement' ? declaration.parent : declaration;
    for (const write of writes) {
      const statement = write.parent;
      if (
        statement?.type !== 'expression_statement' ||
        nextStatement(previous)?.id !== statement.id
      )
        return false;
      const value = propertyValueNode(write.childForFieldName('right') ?? undefined);
      if (
        value?.type !== 'identifier' ||
        !bindingOwner(scope, canonicalTypeScriptName(value.text), escaped)
      )
        return false;
      previous = statement;
    }
    return true;
  }

  let replacements: ReturnType<typeof callbackWrites> | undefined;
  // Keep activation separate from lexical claims: saving or passing a new
  // value must not erase the type of the receiver or hide its declaration.
  function recordReplacedAlias(
    node: SyntaxNode,
    scope: LexicalScope,
    name: string,
    writes: readonly SyntaxNode[],
  ) {
    const ranges: Range[] = [];
    for (const write of writes)
      if (replacementValue(node, write, name, false, scope)) ranges.push(rangeOf(write));
    if (!ranges.length) return;
    if (ranges.length === writes.length && uninterruptedAssignments(node, scope, writes)) {
      const last = ranges.length - 1;
      const finalWrite = { ...ranges[last], reachesDeferredReads: true as const };
      ranges[last] = finalWrite;
    }
    callableUpdates(scope)[name] = ranges;
  }

  function invalidateCallable(
    entry: (typeof declarations)[number],
    key: SyntaxNode,
    write: SyntaxNode,
  ) {
    const { node, scope } = entry;
    // A deferred writer can appear above the declaration it captures.
    // Keep the actual spans and rank the store after initialization.
    const declaration = scope.claims[entry.claimIndex];
    const earlier =
      write.startIndex < node.startIndex &&
      declaration?.kind === 'binding' &&
      declaration.name === key.text;
    if (earlier) scope.claims[entry.claimIndex] = { ...declaration, order: 0 };
    scope.claims.push({
      name: key.text,
      range: rangeOf(write),
      ...(earlier ? { order: 1 } : {}),
      kind: 'blocked',
      purpose: 'value',
      invalidatesValue: true,
      availableFrom: atEnd(write),
    });
  }

  function recordReplacedFunction(entry: (typeof declarations)[number], value?: SyntaxNode) {
    const { node, scope } = entry;
    if (!bindingWrites.length || node.parent?.firstChild?.type === 'const') return;
    const declared = value !== undefined && FUNCTION_TYPES.has(value.type);
    if (
      value &&
      !declared &&
      value.type !== 'identifier' &&
      value.type !== 'member_expression' &&
      value.type !== 'ternary_expression' &&
      value.type !== 'binary_expression'
    )
      return;
    const key = node.childForFieldName('name');
    if (key?.type !== 'identifier') return;
    replacements ??= callbackWrites();
    const name = canonicalTypeScriptName(key.text);
    const changes = replacements.get(name)?.get(scope);
    // Keep the initializer for a setter called before the first write.
    // Later var declarations must not reset it or rescan earlier stores.
    if (!changes || changes.declaration) return;
    changes.declaration = node;
    if (!declared) return recordReplacedAlias(node, scope, name, changes.writes);
    if (changes.deferredWrite) return invalidateCallable(entry, key, changes.deferredWrite);
    if (changes.deferred || changes.writes.length !== 1) return;
    const write = changes.writes[0];
    const right = replacementValue(node, write, name, true);
    if (!right) return;
    invalidateCallable(entry, key, write);
    recordFunction(entry, right.type === 'identifier' ? write.endIndex : Infinity);
  }

  function constantValue(node: SyntaxNode, initial: SyntaxNode): ArgumentConstant | undefined {
    const expression = unwrapWriteTarget(initial, false);
    if (!expression) return;
    const declared = node.childForFieldName('type')?.lastNamedChild;
    if (declared) return annotatedArgument(declared, expression);
    const assertion = expression.type === 'as_expression' ? expression.lastNamedChild : undefined;
    if (assertion?.type === 'predefined_type') return { expression, widened: assertion.text };
    const primitive = primitiveInitializerType(expression);
    const array = typed && (expression.type === 'array' || assertion?.type === 'array_type');
    if (
      !primitive &&
      !array &&
      expression.type !== 'unary_expression' &&
      !constAssertionOperand(expression)
    )
      return;
    const declaration = node.parent;
    if (!declaration || hasDeclaredType?.(declaration)) return;
    switch (declaration.firstChild?.type) {
      case 'const':
        return { expression };
      case 'let':
        if (primitive === 'boolean') return { expression, mutableBoolean: true };
        if (array || constAssertionOperand(expression)) return { expression };
        return primitive === 'string' || primitive === 'number'
          ? { expression, widened: primitive }
          : undefined;
    }
  }

  function annotatedArgument(type: SyntaxNode, initial?: SyntaxNode): ArgumentConstant | undefined {
    if (type.type === 'predefined_type' && type.text === 'boolean') {
      const expression =
        initial && primitiveInitializerType(initial) === 'boolean' ? initial : type;
      return { expression, mutableBoolean: true };
    }
    if (type.type === 'literal_type' && type.firstNamedChild)
      return { expression: type.firstNamedChild, fixed: true };
    if (
      type.type === 'predefined_type' &&
      (type.text === 'unknown' || type.text === 'any' || (hasTemplates && type.text === 'string'))
    )
      return { expression: type, widened: type.text };
  }

  function saveArgument(scope: LexicalScope, spelling: string, entry?: ArgumentConstant) {
    if (!entry) return;
    argumentConstants ??= new Map();
    const owners = argumentConstants.get(spelling) ?? new Map<LexicalScope, ArgumentConstant>();
    entry.origin ??= scope;
    owners.set(scope, entry);
    argumentConstants.set(spelling, owners);
  }

  function recordParameterArgument(scope: LexicalScope, parameter: SyntaxNode, name: SyntaxNode) {
    const spelling = canonicalTypeScriptName(name.text);
    if (!hasTemplates && !argumentNames?.has(spelling)) return;
    const declared = parameter.childForFieldName('type')?.lastNamedChild;
    if (declared && parameter.type === 'optional_parameter')
      return saveArgument(scope, spelling, {
        expression: declared,
        optional: true,
        widened: declared.type === 'literal_type' ? declared.text : undefined,
      });
    if (declared) return saveArgument(scope, spelling, annotatedArgument(declared));
    const initial = parameter.childForFieldName(
      parameter.type === 'assignment_pattern' ? 'right' : 'value',
    );
    const asserted =
      initial?.type === 'as_expression' && initial.lastNamedChild?.type === 'predefined_type'
        ? initial.lastNamedChild.text
        : undefined;
    const widened = asserted ?? primitiveInitializerType(initial);
    if (initial && widened) saveArgument(scope, spelling, { expression: initial, widened });
  }

  function recordArgumentConstant({ node, scope }: LocatedNode, value: SyntaxNode) {
    if (!argumentNames) return;
    const name = node.childForFieldName('name');
    if (!isValueIdentifier(name)) return;
    const spelling = canonicalTypeScriptName(name.text);
    if (!hasTemplates && !argumentNames.has(spelling)) return;
    const source = value.type === 'identifier' && valueAliases?.[rangeKey(rangeOf(node))];
    if (
      source &&
      !node.childForFieldName('type') &&
      node.parent?.firstChild?.type === 'const' &&
      !hasDeclaredType?.(node.parent)
    ) {
      const owner = bindingOwner(scope, source, escaped);
      const entry = owner && argumentConstants?.get(source)?.get(owner);
      if (entry && entry.expression.endIndex <= value.startIndex) {
        entry.copied = true;
        saveArgument(scope, spelling, entry);
      }
      return;
    }
    saveArgument(scope, spelling, constantValue(node, value));
  }

  function argumentConstant(arg: ArgumentEvidence | null, { scope, node }: LocatedNode) {
    if (!arg || typeof arg !== 'object') return arg;
    const name = operandName(arg);
    if (!name) return arg;
    const owners = argumentConstants?.get(name);
    const owner = owners && bindingOwner(scope, name, escaped);
    const entry = owner && owners?.get(owner);
    // The projected array element drops the optional parameter's undefined arm.
    if (entry?.optional && 'spread' in arg) return { spread: null };
    if (!owner || !entry || entry.invalid || entry.expression.endIndex > node.startIndex)
      return arg;
    if ('spread' in arg) {
      // Aliases share the initializer, but their names resolve at each use.
      if (entry.tuple !== undefined) return entry.tuple ?? arg;
      const tuple = constTupleSpread(entry.expression) ?? openArraySpread(entry.expression);
      entry.tuple = tuple ?? null;
      return tuple ?? arg;
    }
    if (!('binding' in arg)) return arg;
    return recordedArgument(entry, arg, scope, owner, node);
  }

  function recordedArgument(
    entry: ArgumentConstant,
    arg: Extract<ArgumentEvidence, { binding: string }>,
    scope: LexicalScope,
    owner: LexicalScope,
    node: SyntaxNode,
  ) {
    if (entry.widened || entry.optional)
      return { ...arg, widened: entry.widened, optional: entry.optional };
    if (
      entry.mutableBoolean &&
      !capturesAfter(
        functionOwner(scope),
        functionOwner(owner),
        entry.writes?.at(-1) ?? entry.expression,
      )
    )
      return { ...arg, widened: 'boolean' };
    if (entry.mutableBoolean && arg.truth !== undefined) return { ...arg, widened: 'boolean' };
    if (entry.writes && owner.node)
      return booleanArgument(entry.expression, entry.writes, owner.node, node, owner, arg) ?? arg;
    if (entry.literal === null) return arg;
    entry.literal ??= literalArgumentValue(entry, entry.origin ?? owner);
    return entry.literal ?? arg;
  }

  function booleanOperand(value: SyntaxNode, owner: LexicalScope) {
    if (primitiveInitializerType(value) === 'boolean') return value.text;
    if (value.type !== 'identifier') return;
    if (primitiveReference(value, owner) !== 'boolean') return;
    return booleanValue(sourceGuard(value, owner)) ?? 'boolean';
  }

  function booleanArgument(
    initial: SyntaxNode,
    writes: readonly SyntaxNode[],
    consequence: SyntaxNode,
    node: SyntaxNode,
    owner: LexicalScope,
    arg: Extract<ArgumentEvidence, { binding: string }>,
  ) {
    const last = latestWrite(writes, node);
    const guard = { consequence, name: arg.binding, scope: owner };
    let paths: ArgumentPaths | undefined;
    if (!last) {
      if (!crossesLoopWrite(node, initial, writes, guard)) return initial.text;
      paths = loopPaths(writes[0], node, writes);
    } else if (receiverAssignmentKind(node, last, writes, guard) === 'assignment') {
      const right = last.childForFieldName('right');
      if (right) paths = assignedPaths(right);
    } else paths = conditionalArgument(node, last, writes, guard);
    if (!paths) {
      if (!last || crossesLoopWrite(node, initial, writes, guard)) return;
      const result = booleanAssignments(last, writes, node, initial, arg.binding);
      return result === 'boolean' ? { ...arg, widened: 'boolean' } : result;
    }
    if (paths.unreachable) return { ...arg, widened: 'boolean' };
    return guardedChoice(
      paths,
      initial,
      owner,
      arg,
      !last || !crossesLoopWrite(node, paths.prior ?? initial, writes, guard),
    );
  }

  function guardedChoice(
    paths: ArgumentPaths,
    initial: SyntaxNode,
    owner: LexicalScope,
    arg: Extract<ArgumentEvidence, { binding: string }>,
    known: boolean,
  ) {
    const prior = paths.prior ?? initial;
    const state =
      booleanValue(paths.retained) ?? (known ? booleanOperand(prior, owner) : undefined);
    if (!paths.written) return state;
    const alternative = booleanOperand(paths.written, owner);
    if (state === alternative && (!paths.earlier || state === booleanOperand(paths.earlier, owner)))
      return state;
    if (alternative) return { ...arg, widened: 'boolean' };
  }

  function templateBinding(
    name: string,
    node: SyntaxNode,
    scope: LexicalScope,
    saved: boolean,
  ): string | undefined {
    const owner = bindingOwner(scope, name, escaped);
    if (!owner) return name === 'undefined' ? 'undefined' : undefined;
    const entry = argumentConstants?.get(name)?.get(owner);
    if (!entry || entry.invalid || entry.expression.endIndex > node.startIndex) return;
    if (entry.widened)
      return entry.widened === 'string' || entry.widened === 'number' ? 'string' : undefined;
    const fixed = constAssertionOperand(entry.expression);
    if (saved && (entry.fixed || fixed)) return 'string';
    const value = fixed ?? entry.expression;
    if (value.type === 'template_string' || !primitiveInitializerType(value)) return;
    return value.text;
  }

  function templateAddition(node: SyntaxNode, scope: LexicalScope, saved: boolean) {
    const terms = parseJsConstOperands(node, 0, true);
    if (!terms) return;
    let text = '';
    for (const term of terms) {
      if (term.kind === 'literal') text += term.value;
      else {
        const value = templateBinding(canonicalTypeScriptName(term.name), node, scope, saved);
        if (value === 'string') return value;
        const item = value && literalValue(value);
        if (typeof item !== 'string') return;
        text += item;
      }
    }
    return JSON.stringify(text);
  }

  function templateOperand(node: SyntaxNode, scope: LexicalScope, saved: boolean) {
    if (isValueIdentifier(node))
      return templateBinding(canonicalTypeScriptName(node.text), node, scope, saved);
    if (node.type === 'binary_expression') return templateAddition(node, scope, saved);
    if (node.type !== 'call_expression') return;
    const fn = node.childForFieldName('function');
    if (
      fn?.type === 'identifier' &&
      fn.text === 'String' &&
      !bindingOwner(scope, 'String', escaped)
    )
      return 'string';
  }

  function literalArgumentValue(entry: ArgumentConstant, scope: LexicalScope) {
    const value = constAssertionOperand(entry.expression) ?? entry.expression;
    if (entry.fixed && (value.type === 'null' || value.type === 'undefined')) return value.type;
    if (primitiveInitializerType(value) || value.type === 'unary_expression')
      return argumentLiteral(value, value === entry.expression, (part, saved) =>
        templateOperand(part, scope, saved),
      );
    return null;
  }

  function recordLiteralArgument(call: LocatedNode) {
    const evidence = receiverFacts?.callArguments?.[rangeKey(rangeOf(call.node))];
    if (!evidence) return;
    let args: SyntaxNode[] | undefined;
    for (const [i, arg] of evidence.entries()) {
      if (arg && typeof arg === 'object' && 'deferredTemplate' in arg) {
        args ??= tsJsCallArguments(call.node);
        const value = unwrapLiteral(args[i]);
        evidence[i] = value
          ? argumentLiteral(value, false, (part, saved) => templateOperand(part, call.scope, saved))
          : null;
      } else evidence[i] = argumentConstant(arg, call);
    }
  }
  let literalWrites: ReturnType<typeof indexBindingWrites> | undefined;
  // Overload signatures repeat a binding without replacing its implementation.
  function stableFactory(owner: LexicalScope, name: string, signatures?: readonly string[]) {
    if (!changedFactories?.get(owner)?.has(name)) return true;
    if (!signatures) return false;
    literalWrites ??= indexBindingWrites(bindingWrites);
    return !literalWrites.get(owner)?.has(name);
  }
  // Record values once their lexical owners and all writes are known. A
  // selector in a nested scope can see a different declaration of the name.
  const importedCopies = importedValues && valueAliases;
  const conditionValues =
    (tested ??
      wrapperInputs ??
      pendingKeys ??
      objectAccessors ??
      importedCopies ??
      (computedCalls || needsReceiverAliases || (trackMethods && methodWrites))) &&
    !hasDirectEval &&
    !options.returnedCallables?.dynamicScopes
      ? new Map<LexicalScope, Map<string, SyntaxNode>>()
      : undefined;
  // Carry the verified import through const initializers as they are
  // recorded. Long copy chains then need no extra lookup depth. Keep the
  // initializer itself so its position still guards the temporal dead zone.
  let importOrigins: Map<number, string> | undefined;
  function recordImportOrigin(scope: LexicalScope, value: SyntaxNode) {
    if (!methodWrites || !importedValues || value.type !== 'identifier') return;
    const source = canonicalTypeScriptName(value.text);
    const owner = bindingOwner(scope, source, escaped);
    if (!owner) return;
    let imported = owner === module && importedValues.has(source) ? source : undefined;
    if (!imported) {
      const previous = conditionValues.get(owner)?.get(source);
      if (!previous || previous.endIndex > value.startIndex) return;
      imported = importOrigins?.get(previous.id);
    }
    if (!imported) return;
    importOrigins ??= new Map();
    importOrigins.set(value.id, imported);
  }
  function recordConditionValue(owner: LexicalScope, node: SyntaxNode, value: SyntaxNode) {
    const name = node.childForFieldName('name');
    if (name?.type !== 'identifier') return;
    const key = canonicalTypeScriptName(name.text);
    const signatures =
      wrapperInputs && node.type === 'function_declaration'
        ? signatureKeys?.get(rangeKey(rangeOf(node)))
        : undefined;
    if (!stableFactory(owner, key, signatures)) return;
    recordImportOrigin(owner, value);
    const values = conditionValues.get(owner);
    if (values) values.set(key, value);
    else conditionValues.set(owner, new Map([[key, value]]));
  }
  let privateModule: boolean | undefined;
  function hasPrivateModuleScope() {
    privateModule ??= fixedNodeModuleFormat(filePath) !== undefined || hasEsmSyntax(root, text);
    return privateModule;
  }

  function stableBinding(node: SyntaxNode, scope: LexicalScope) {
    // Resolve copies where they were made, respecting the temporal dead zone.
    for (let depth = 0; depth < 8; depth++) {
      const name = canonicalTypeScriptName(node.text);
      const owner = bindingOwner(scope, name, escaped);
      if (!owner) return;
      const value = conditionValues?.get(owner)?.get(name);
      if (
        !value ||
        value.type === 'function_declaration' ||
        value.type === 'generator_function_declaration'
      ) {
        // A script-level function can also be replaced through the global object.
        if (value && owner === module && !hasPrivateModuleScope()) return;
        // A saved alias observes a mutable source at the copy, even when
        // the member is invoked after a later assignment.
        return { owner, name, value, read: node, readScope: scope };
      }
      if (value.endIndex > node.startIndex) return;
      if (value.type !== 'identifier') return { owner, name, value };
      const imported = importOrigins?.get(value.id);
      if (imported) return { owner: module, name: imported, value: undefined };
      node = value;
      scope = owner;
    }
  }
  function stableValue(node: SyntaxNode, scope: LexicalScope) {
    return stableBinding(node, scope)?.value;
  }
  function testValue(node: SyntaxNode, scope: LexicalScope) {
    const value = stableValue(node, scope);
    if (!value) return;
    if (value.type === 'function_declaration' || value.type === 'generator_function_declaration')
      return true;
    return literalCondition(value);
  }
  function conditionFacts(node: SyntaxNode) {
    const selected = selectedMemberValues?.get(node.id);
    if (selected) return selected;
    const scope = tested?.get(node.id);
    if (scope && node.type === 'identifier' && node.parent?.type === 'subscript_expression')
      return stableValue(node, scope) ?? node;
    return scope
      ? selectedOperand(node, undefined, (name) => testValue(name, scope))
      : selectedOperand(node);
  }
  function inferredConst(node: SyntaxNode) {
    return (
      node.parent?.firstChild?.type === 'const' &&
      !node.childForFieldName('type') &&
      !hasDeclaredType?.(node.parent)
    );
  }
  // Even without a local construction, a write through a saved namespace
  // member can replace a method on the exported value.
  function namespaceSelection(target: SyntaxNode, scope: LexicalScope) {
    if (!importedNamespaces || target.type !== 'subscript_expression') return;
    const receiver = target.childForFieldName('object');
    const source = receiver?.type === 'identifier' && stableBinding(receiver, scope);
    if (source?.owner === module && importedNamespaces.has(source.name)) return source;
  }
  function indexConstructorAlias(entry: LocatedNode, value: SyntaxNode) {
    if (!mayIndex || !receiverFacts || (!indexedAliases && !importedNamespaces)) return;
    const target = unwrapLiteral(value);
    if (target?.type !== 'subscript_expression' && target?.type !== 'identifier') return;
    const name = entry.node.childForFieldName('name');
    if (name?.type !== 'identifier' || !inferredConst(entry.node)) return;
    const local = canonicalTypeScriptName(name.text);
    const receiverOnly = !indexedAliases?.has(local);
    if (receiverOnly && !namespaceSelection(target, entry.scope)) return;
    // An intervening copy keeps the original member selection and scope.
    let selected = entry;
    if (target.type === 'identifier') {
      const root = stableBinding(target, entry.scope);
      if (root?.value?.type !== 'subscript_expression') return;
      const node = outerParenthesizedExpression(root.value).parent;
      if (node?.type !== 'variable_declarator' || !inferredConst(node)) return;
      selected = { node, scope: root.owner };
    }
    computedConstructors ??= [];
    computedConstructors.push(receiverOnly ? { ...selected, receiverOnly: local } : selected);
  }
  let savedReceivers: Map<LexicalScope, Map<string, SyntaxNode>> | undefined;
  function rememberReceiverCopy({ node, scope }: LocatedNode, value: SyntaxNode) {
    if (!mayAssign || !valueAliases || value.type !== 'identifier' || !callableWrites?.has(scope))
      return;
    const source = valueAliases[rangeKey(rangeOf(node))];
    if (!source || !callableWrites.get(scope)?.[source]?.length) return;
    const copy = node.childForFieldName('name');
    if (copy?.type !== 'identifier') return;
    savedReceivers ??= new Map();
    const saved = savedReceivers.get(scope) ?? new Map<string, SyntaxNode>();
    saved.set(canonicalTypeScriptName(copy.text), value);
    savedReceivers.set(scope, saved);
  }
  // A constant can be re-exported through a barrel. At the use site we
  // require the import resolver to return this exact declaration.
  let moduleKeys: Map<string, string> | undefined;
  function moduleKeyValue(value: SyntaxNode) {
    const literal = indexInitializer(value)?.node;
    if (!literal) return;
    switch (literal.type) {
      case 'identifier':
        return moduleKeys?.get(canonicalTypeScriptName(literal.text));
      case 'string':
      case 'number':
      case 'template_string':
      case 'unary_expression':
        return methodPropertyName(literal, filePath);
    }
  }
  function recordModuleKey(node: SyntaxNode, value: SyntaxNode) {
    const id = node.childForFieldName('name');
    if (id?.type !== 'identifier' || hasDeclaredType?.(node.parent)) return;
    const key = moduleKeyValue(value);
    if (key === undefined) return;
    const name = canonicalTypeScriptName(id.text);
    if (!stableFactory(module, name)) return;
    const annotation = node.childForFieldName('type')?.lastNamedChild;
    if (
      annotation &&
      (annotation.type !== 'literal_type' ||
        methodPropertyName(annotation.firstNamedChild, filePath) !== key)
    )
      return;
    moduleKeys ??= new Map();
    moduleKeys.set(name, key);
    if (node.parent?.parent?.type !== 'export_statement' && !options.exportSpecifiers?.has(name))
      return;
    receiverFacts.exportedKeys ??= {};
    receiverFacts.exportedKeys[rangeKey(rangeOf(id))] = key;
  }

  function recordConstant({ node, scope }: LocatedNode, value: SyntaxNode, collectKeys: boolean) {
    if (!conditionValues && (!collectKeys || scope !== module)) return;
    const kind = node.parent?.childForFieldName('kind')?.type;
    if (kind === 'let' && conditionValues && savedFallbacks)
      recordMutableInitializer(node, scope, propertyValueNode(value) ?? value);
    if (kind !== 'const') return;
    if (conditionValues) recordConditionValue(scope, node, propertyValueNode(value) ?? value);
    if (collectKeys && scope === module) recordModuleKey(node, value);
  }

  // Neither a parameter initializer nor an earlier statement may have
  // published the receiver before its first read through this local copy.
  let receiverCopies: Map<number, LocatedNode> | undefined;
  // Mutable aliases can publish an instance. Only consecutive const
  // bindings can contribute to an immediate read of that instance.
  let copySources: Map<string, SyntaxNode> | undefined;
  function copySlot(owner: LexicalScope, name: string) {
    return owner.matchIndex + ':' + canonicalTypeScriptName(name);
  }
  // A JSDoc cast can select a different declaration at any depth.
  function copiedThis(value: SyntaxNode | null, scope?: LexicalScope) {
    while (value?.type === 'parenthesized_expression' && !hasDeclaredType?.(value))
      value = value.firstNamedChild;
    if (scope && value?.type === 'identifier') return copySources?.get(copySlot(scope, value.text));
    return value?.type === 'this' ? value : undefined;
  }
  function copyReadStart(statement: SyntaxNode, scope: LexicalScope, receiver: SyntaxNode) {
    let next = nextStatement(statement);
    while (next?.type === 'lexical_declaration') {
      const declaration = next.firstNamedChild;
      const name = declaration?.childForFieldName('name');
      const source = copiedThis(declaration?.childForFieldName('value') ?? null, scope);
      if (!name || source?.id !== receiver.id || !isReceiverCopy(next, source)) break;
      copySources?.set(copySlot(scope, name.text), receiver);
      next = nextStatement(next);
    }
    return leadingRead(next);
  }
  function recordReceiverCopy(entry: LocatedNode, value: SyntaxNode) {
    if (hasDirectEval || options.returnedCallables?.dynamicScopes) return;
    const name = entry.node.childForFieldName('name');
    if (name?.type !== 'identifier') return;
    copySources ??= new Map();
    copySources.set(copySlot(entry.scope, name.text), value);
    const statement = entry.node.parent;
    if (!statement || !isReceiverCopy(statement, value)) return;
    const { node: method, parent: owner } = propertyBody(entry.scope);
    if (
      method?.type !== 'method_definition' ||
      method.childForFieldName('body')?.firstNamedChild?.id !== statement.id
    )
      return;
    const cls = owner?.node;
    const id = cls?.childForFieldName('name');
    if (!id || !cls || !owner?.parent || !plainResultOwner(cls)) return;
    for (const parameter of method.childForFieldName('parameters')?.namedChildren ?? []) {
      const pattern = parameter.childForFieldName('pattern') ?? parameter;
      if (
        (pattern.type !== 'identifier' && pattern.type !== 'this') ||
        parameter.childForFieldName('value')
      )
        return;
    }
    const start = copyReadStart(statement, entry.scope, value);
    if (start === undefined) return;
    receiverCopies ??= new Map();
    receiverCopies.set(start, { node: value, scope: entry.scope });
    copySources.set(copySlot(owner.parent, id.text), cls);
  }

  function narrowReceiverCopy(copy: LocatedNode, { node, scope }: LocatedNode) {
    if (copy.scope !== scope) return false;
    const callee = node.childForFieldName('function');
    const receiver = callee?.childForFieldName('object');
    if (receiver?.type !== 'identifier' || copiedThis(receiver, scope)?.id !== copy.node.id)
      return false;
    const { node: method, parent: owner } = propertyBody(scope);
    const key = callee && writtenKey(callee, scope);
    return (
      !!method && owner?.kind === 'Class' && !!key && !classMemberChanged(owner, method, key, node)
    );
  }

  // Construction and class evaluation can publish this before any method
  // runs. Passing the constructor itself only invalidates its static side.
  let escapedCopies: Map<string, number | null> | undefined;

  function copyReceiverOwner(value: SyntaxNode | undefined, scope: LexicalScope, invoked: boolean) {
    let instance = false;
    // stableBinding follows const copies. A mutable copy or a construction
    // needs one more lookup at its own declaration.
    for (let i = 0; i < 2 && value?.type === 'identifier'; i++) {
      const source = stableBinding(value, scope);
      if (!source) return;
      scope = source.owner;
      value =
        source.value ?? copySources?.get(copySlot(scope, source.name)) ?? currentLiteral(source);
      if (value?.type === 'new_expression') {
        value = value.childForFieldName('constructor') ?? undefined;
        instance = true;
      }
    }
    if (!invoked && value?.type === 'class_declaration')
      return (instance ? 'this:' : 'static:') + value.id;
    return eagerReceiver(value);
  }
  function eagerReceiver(value: SyntaxNode | undefined) {
    if (value?.type !== 'this') return;
    const member = value.closest([
      'method_definition',
      'class_static_block',
      'public_field_definition',
      'field_definition',
    ]);
    const cls = member?.parent?.parent;
    if (!member || !cls || (member.type === 'method_definition' && !explicitConstructor(member)))
      return;
    return (
      (member.type === 'class_static_block' || isStaticField(member) ? 'static:' : 'this:') + cls.id
    );
  }

  function recordCopyEscape(node: SyntaxNode, scope: LexicalScope, callee?: SyntaxNode) {
    function expose(value: SyntaxNode | null, invoked = false) {
      const owner = copyReceiverOwner(propertyValueNode(value ?? undefined), scope, invoked);
      if (!owner || inactiveMemberStatement(node.parent)) return;
      // The member is read before this invocation can replace it. A second
      // exposure no longer proves a unique first read.
      escapedCopies ??= new Map();
      const previous = escapedCopies.get(owner);
      escapedCopies.set(owner, previous === undefined || previous === node.id ? node.id : null);
    }
    const receiver = callee?.childForFieldName('object');
    if (receiver) expose(receiver, true);
    if (!node.childForFieldName('arguments')?.namedChildCount) return;
    for (const argument of tsJsCallArguments(node)) {
      const value = argument.type === 'spread_element' ? argument.firstNamedChild : argument;
      if (value?.type === 'array' || value?.type === 'object') {
        for (const item of value.namedChildren)
          expose(item.type === 'pair' ? item.childForFieldName('value') : item);
      } else expose(value);
    }
  }

  function indexInitializers() {
    const collectKeys = !!receiverFacts && !hasDirectEval && text.includes('export');
    for (const entry of declarations) {
      const value = entry.node.childForFieldName('value');
      if (!value) {
        recordReplacedFunction(entry);
        continue;
      }
      const self = copiedThis(value);
      if (self) recordReceiverCopy(entry, self);
      recordConstant(entry, value, collectKeys);
      recordReceiverAlias(entry, value);
      rememberReceiverCopy(entry, value);
      indexConstructorAlias(entry, value);
      recordArgumentConstant(entry, value);
      aliases?.specialized(entry, value, bindingWrites);
      aliases?.declaration(entry.node, entry.scope, value);
      if (constFunctionResult(value)) recordFunction(entry);
      if (value.type === 'call_expression' || value.type === 'await_expression') {
        declarationByValue.set(value.id, entry);
        continue;
      }
      const call = unwrapWriteTarget(value);
      if (call) recordReplacedFunction(entry, call);
      if (call?.type === 'call_expression') {
        wrappedCalls ??= new Map();
        wrappedCalls.set(call.id, entry.node);
      }
    }
    if (receiverCopies)
      copyConstructions?.forEach(({ node, scope }) => recordCopyEscape(node, scope));
  }
  indexInitializers();
  resolveIndexedWrites();
  resolveSavedFallbacks();
  function registerLoaderClaim(
    scope: LexicalScope,
    name: SyntaxNode,
    statement: Capture,
    available: ReturnType<typeof atEnd> | undefined,
    typeOnly: boolean,
  ) {
    scope.names.add(name.text);
    // A loader initializer supplies the variable's value; its ordinary
    // declaration must not compete with the imported target at this site.
    for (let i = scope.claims.length - 1; i >= 0; i--) {
      const claim = scope.claims[i];
      if (
        claim.name === name.text &&
        claim.kind === 'binding' &&
        claim.availableFrom?.startLine === available?.startLine &&
        claim.availableFrom?.startCol === available?.startCol
      )
        scope.claims.splice(i, 1);
    }
    const claim: NameClaim = {
      name: name.text,
      range: statement.range,
      kind: 'import',
      purpose: typeOnly ? 'type' : 'both',
      ...(available ? { availableFrom: available } : { hoisted: true }),
    };
    addImportClaim(scope.claims, claim);
  }
  const emit = (
    at: SyntaxNode,
    sourceNode: SyntaxNode,
    source: string,
    kind: string,
    scope: LexicalScope,
    name?: SyntaxNode,
    imported?: string,
    available?: ReturnType<typeof atEnd>,
    typeOnly = false,
  ) => {
    const match: Record<string, Capture> = {
      '@import.statement': nodeToCapture('@import.statement', at),
      '@import.kind': syntheticCapture('@import.kind', at, kind),
      '@import.source': syntheticCapture('@import.source', sourceNode, source),
      '@import.loader': syntheticCapture(
        '@import.loader',
        at,
        at.childForFieldName('function')?.type === 'import' || deferredImportCall(at)
          ? 'import'
          : 'require',
      ),
      '@import.lookup-scope': syntheticCapture(
        '@import.lookup-scope',
        at,
        makeScopeId({ filePath, range: scope.anchor.range, kind: scope.kind }),
      ),
    };
    if (typeOnly) match['@import.type-only'] = syntheticCapture('@import.type-only', at, 'true');
    if (name) {
      match['@import.alias'] = nodeToCapture('@import.alias', name);
      if (imported) match['@import.name'] = syntheticCapture('@import.name', name, imported);
      registerLoaderClaim(scope, name, match['@import.statement'], available, typeOnly);
    }
    // A destructured const retains the imported function, including an aliased property.
    // A mutable CommonJS namespace object does not give that guarantee for later calls.
    const loaderDeclaration = declarationByValue.get(at.id)?.node;
    if (loaderDeclaration?.parent?.childForFieldName('kind')?.type === 'const') {
      rememberTimerImport(match, scope, loaderDeclaration.endIndex);
    }
    out.push(match);
  };
  let registrationHandles: Map<number, string> | undefined;
  const recordRegistration = (call: SyntaxNode, declaration: SyntaxNode) => {
    const name = declaration.childForFieldName('name');
    if (
      name?.type === 'identifier' &&
      call
        .childForFieldName('arguments')
        ?.namedChildren.some(
          (arg) => arg.type === 'arrow_function' || arg.type === 'function_expression',
        )
    ) {
      registrationHandles ??= new Map();
      registrationHandles.set(declaration.startIndex, rangeKey(rangeOf(name)));
    }
  };
  function emitLoaderBindings(
    node: SyntaxNode,
    sourceNode: SyntaxNode,
    source: string,
    declaration: LocatedNode,
  ) {
    const name = declaration.node.childForFieldName('name');
    const available = atEnd(declaration.node);
    if (name?.type === 'identifier') {
      emit(node, sourceNode, source, 'namespace', declaration.scope, name, undefined, available);
      return;
    }
    if (name?.type !== 'object_pattern') return;
    for (const field of name.namedChildren) {
      if (field.type === 'shorthand_property_identifier_pattern') {
        emit(node, sourceNode, source, 'named', declaration.scope, field, field.text, available);
      } else if (field.type === 'pair_pattern') {
        const key = field.childForFieldName('key');
        const local = field.childForFieldName('value');
        if (
          key &&
          ['property_identifier', 'identifier', 'string'].includes(key.type) &&
          local?.type === 'identifier'
        ) {
          emit(
            node,
            sourceNode,
            source,
            'named-alias',
            declaration.scope,
            local,
            key.type === 'string' ? key.text.slice(1, -1) : key.text,
            available,
          );
        }
      }
    }
  }

  function resolveLoader(node: SyntaxNode, scope: LexicalScope, loader: string) {
    const importCall = loader === 'import';
    const requireCall = !importCall;
    const args =
      node
        .childForFieldName('arguments')
        ?.namedChildren.filter((child) => child.type !== 'comment') ?? [];
    const sourceNode = args[0];
    if (!sourceNode || (requireCall && args.length !== 1)) return;
    if (importCall && args[1] && !dynamicImportAllowsCode(args[1])) return;
    const source = literalModuleSpecifier(sourceNode);
    if (source === undefined) return;
    // TypeScript visits a literal JS require before checking lexical ownership.
    if (loader === 'require') options.onProgramRequire?.(source, node.startPosition);
    if (requireCall && (ambientLoaderWritten || bindingOwner(scope, 'require', escaped))) return;
    if (requireCall) validRequireCalls.set(node.id, new Set());
    const value = importCall && node.parent?.type === 'await_expression' ? node.parent : node;
    if (importCall && value === node) return; // A promise is not a module namespace.
    const declaration = declarationByValue.get(value.id);
    if (declaration) emitLoaderBindings(node, sourceNode, source, declaration);
    else if (requireCall) emit(node, sourceNode, source, 'side-effect', scope);
  }

  // Static initialization runs before export. Resolve a possible class name
  // only after all block-local declarations, including hoisted ones, are known.
  let replaced: Map<LexicalScope, Set<string>> | undefined;
  function staticWriteKey(target: SyntaxNode | null, scope: LexicalScope, body: LexicalScope) {
    const receiver = target?.childForFieldName('object');
    if (!target || !receiver) return;
    if (receiver.type !== 'this') {
      const name = body.node?.childForFieldName('name');
      if (
        receiver.type !== 'identifier' ||
        !name ||
        receiver.text !== name.text ||
        bindingOwner(scope, canonicalTypeScriptName(name.text), escaped) === scope
      )
        return;
    }
    return staticKey(target.childForFieldName('property') ?? target.childForFieldName('index'));
  }
  function replacementFunction(node: SyntaxNode, scope: LexicalScope) {
    if (callsDeclaredFunction(node, scope)) return true;
    const name = canonicalTypeScriptName(node.text);
    const owner = bindingOwner(scope, name, escaped);
    if (!owner || !stableFactory(owner, name)) return false;
    const claim = owner.claims.find(
      (c) => c.hoisted && c.purpose === 'value' && canonicalTypeScriptName(c.name) === name,
    );
    return (
      claim && scopes.get(scopeKey(claim.range, 'Function'))?.node?.type === 'function_declaration'
    );
  }
  function staticWrite({ node, scope, target }: StaticAssignment) {
    const init = outerParenthesizedExpression(node);
    const parent = init.parent;
    const block = scope.node?.type === 'class_static_block';
    const body = block ? scope.parent : scope;
    if (!parent || body?.kind !== 'Class') return;
    if (block) {
      if (
        parent.type !== 'expression_statement' ||
        !isDefinitePropertyBody(parent.parent, definiteBodies)
      )
        return;
    } else if (
      !isClassField(parent) ||
      !isStaticField(parent) ||
      parent.childForFieldName('value')?.id !== init.id
    )
      return;
    const key = staticWriteKey(target, scope, body);
    const right = unwrapWriteTarget(node.childForFieldName('right'));
    // Calls and copied identifiers can rebind the same method.
    if (
      !key ||
      !right ||
      right.type === 'call_expression' ||
      (right.type === 'identifier' && !replacementFunction(right, scope)) ||
      key === staticWriteKey(right, scope, body)
    )
      return;
    blockStaticMember(body, key, rangeOf(node));
    replaced ??= new Map();
    const names = replaced.get(body) ?? new Set<string>();
    names.add(key);
    replaced.set(body, names);
  }
  staticAssignments?.forEach(staticWrite);
  // Even a fully unresolved computed constructor must drop its provisional capture.
  let indexedCalls: IndexedCalls | undefined = computedConstructors ? new Map() : undefined;
  function writtenKey(node: SyntaxNode, scope: LexicalScope) {
    const key =
      node.childForFieldName('property') ?? unwrapLiteral(node.childForFieldName('index'));
    if (key?.type === 'ternary_expression') return staticKey(conditionFacts(key));
    if (key?.type !== 'identifier') return staticKey(key);
    const counter = counterKeys?.get(key.id);
    if (counter !== undefined) return counter;
    const value = stableValue(key, scope);
    if (!typed || (value?.type !== 'member_expression' && value?.type !== 'subscript_expression'))
      return staticKey(value ?? null);
    // A copy can widen even if the original alias names a unique symbol.
    // Require the annotation on the binding at this subscript.
    const name = canonicalTypeScriptName(key.text);
    const owner = bindingOwner(scope, name, escaped);
    const initializer = owner && conditionValues?.get(owner)?.get(name);
    const declaration = initializer && outerParenthesizedExpression(initializer).parent;
    if (declaration?.type === 'variable_declarator') return symbolKeyOf(declaration, value);
  }
  // An imported value or a constructed instance can own a changed method.
  // Keep its registrations separate from same-named receivers and keys.
  let importedChanges: LiteralReceivers<LexicalScope>['changedMethods'];
  // Once a dynamic key invalidates an installed method, only a fresh
  // assignment can make it a candidate for the next invalidation.
  let activeKeys: WeakMap<ReadonlyMap<string | undefined, unknown>, Set<string>> | undefined;
  function rememberOwnedWrite(
    owner: LexicalScope,
    name: string,
    key: string | undefined,
    at: number,
  ) {
    importedChanges ??= new Map();
    const owners = importedChanges.get(name) ?? new Map();
    const times = owners.get(owner) ?? new Map();
    times.set(key, Math.min(times.get(key) ?? Infinity, at));
    if (key) activeKeys?.get(times)?.add(key);
    owners.set(owner, times);
    importedChanges.set(name, owners);
  }
  function methodWriteOffset(
    owner: LexicalScope,
    node: SyntaxNode,
    anchor = embeddedMemberWrite(node),
  ) {
    if (!anchor) return 0;
    const body = propertyBody(owner).node;
    const id = body?.type === 'program' ? body.id : body?.childForFieldName('body')?.id;
    if (node.type !== 'assignment_expression')
      return directAssignment(anchor, id) ? node.endIndex : 0;
    if (id === undefined) return 0;
    if (directWriteBody(anchor) === id) return node.endIndex;
    const branch = statementBranch(anchor.parent);
    return branch?.taken && branch.owner === id ? node.endIndex : 0;
  }
  // Arrows keep the enclosing receiver. An ordinary nested function may
  // have a different one. Writes in another method can precede this call.
  function methodBinding(receiver: SyntaxNode, scope: LexicalScope) {
    const binding = receiver.type === 'identifier' ? stableBinding(receiver, scope) : undefined;
    if (receiver.type === 'identifier' && binding?.value?.type !== 'this') return binding;
    if (!binding && receiver.type !== 'this' && receiver.type !== 'super') return;
    let body = binding?.owner ?? scope;
    while (body.parent && (body.kind === 'Block' || body.node?.type === 'arrow_function'))
      body = body.parent;
    if (body.node?.type === 'class_static_block' && body.parent?.kind === 'Class')
      return { owner: body.parent, name: 'static', method: body.node };
    const owner = body.node?.type === 'method_definition' ? body.parent : body;
    if (owner?.kind === 'Class') {
      const name = body.node && hasMethodModifier(body.node, 'static') ? 'static' : 'this';
      return { owner, name, method: body.node };
    }
  }
  type Changes = {
    first: number;
    dynamic?: SyntaxNode;
    keys: Map<string | undefined, number>;
    initialized?: Map<string, NonNullable<ReceiverFacts['changedLiteralCalls']>[string]>;
  };
  // A field initializer or base constructor can invoke this method before
  // the assignment. In that case no single value covers every invocation.
  function assignedTarget(scope: LexicalScope, method: SyntaxNode, node: SyntaxNode) {
    if (!conditionValues) return null;
    const target = literalReplacement(method, node);
    if (
      !target ||
      !plainResultOwner(method.parent?.parent) ||
      // Creating a closure does not run its body. An eager initializer
      // or a decorator can still observe the original method.
      method.parent?.namedChildren.some(
        (field) =>
          isClassField(field) &&
          (!closureFieldInitializer(field) || !!field.childForFieldName('decorator')),
      )
    )
      return null;
    return installedValue(scope, target.value, rangeOf(method));
  }
  function installedValue(scope: LexicalScope, value: SyntaxNode, method?: Range) {
    const copy = method ? undefined : stableBinding(value, scope);
    const name = copy?.name ?? canonicalTypeScriptName(value.text);
    const owner = bindingOwner(scope, name, escaped);
    if (!owner || (copy && owner !== copy.owner)) return null;
    if (bindingWrites.length) {
      literalWrites ??= indexBindingWrites(bindingWrites);
      if (literalWrites.get(owner)?.has(name)) return null;
    }
    return { name, at: rangeOf(value), method };
  }
  function constructorWrite(
    changed: Changes,
    key: string | undefined,
    scope: LexicalScope,
    node: SyntaxNode,
  ) {
    if (!key || !instanceCalls?.has(key)) return;
    const method = propertyBody(scope).node;
    if (method && explicitConstructor(method)) {
      changed.initialized ??= new Map();
      changed.initialized.set(
        key,
        changed.keys.has(key) ? null : assignedTarget(scope, method, node),
      );
    } else if (changed.initialized?.has(key)) changed.initialized.set(key, null);
  }
  // A mutator in a static block runs before the class can escape.
  // Its receiver may be a lexical copy of this.
  function staticMutation(call: SyntaxNode, scope: LexicalScope, owner: LexicalScope) {
    if (scope.node?.type !== 'class_static_block' || scope.parent !== owner) return;
    const api = call.childForFieldName('function')?.childForFieldName('property')?.text;
    const arg = call.childForFieldName('arguments')?.namedChildren.filter((n) => !n.isExtra)[1];
    const key = api === 'defineProperty' || api === 'set' ? staticKey(arg ?? null) : undefined;
    blockStaticMember(owner, key ?? null, rangeOf(call));
  }
  function unreadLocalFunction(body: LexicalScope) {
    const name = body.node?.childForFieldName('name');
    return !!(
      body.parent &&
      name &&
      unreadLocalDeclaration(body, propertyBody(body.parent)) &&
      !setterReads.get(canonicalTypeScriptName(name.text))
    );
  }

  // A nested call has no common execution order with the other uses.
  // Only its own argument writes can still establish a callback.
  function deferredClosureUse(
    prior: FunctionUse | undefined,
    use: FunctionUse,
    reader: LexicalScope,
  ): FunctionUse {
    if (!prior) return { reads: use.reads, escaped: true };
    prior.escaped = true;
    const extra = (prior.otherBodies ??= []);
    if (!unreadLocalFunction(propertyBody(reader))) {
      for (const read of use.reads) {
        if (extra.length >= 8) break;
        extra.push(read);
      }
    }
    return prior;
  }
  // Nested blocks share the enclosing execution order. A read in a
  // different function can occur later, even when it appears first.
  function groupClosureReads(name: string, reads: Map<LexicalScope, FunctionUse>) {
    let joined: Set<FunctionUse> | undefined;
    for (const [reader, use] of reads) {
      const owner = bindingOwner(reader, name, escaped);
      if (!owner || reader === owner) continue;
      const prior = reads.get(owner);
      if (propertyBody(reader) !== propertyBody(owner)) {
        reads.set(owner, deferredClosureUse(prior, use, reader));
        continue;
      }
      if (!prior) {
        reads.set(owner, use);
        continue;
      }
      for (const node of use.reads) prior.reads.push(node);
      joined ??= new Set();
      joined.add(prior);
    }
    if (joined) for (const use of joined) use.reads.sort((a, b) => a.startIndex - b.startIndex);
  }
  let groupedUses: Set<string> | undefined;
  function soleFunctionUse(parent: LexicalScope, name: string) {
    const reads = setterReads.get(name);
    if (!reads) return;
    // Resolve free reads against their lexical owner once per spelling.
    // Unrelated functions can declare their own same-named setter.
    if (!groupedUses?.has(name)) {
      groupedUses ??= new Set();
      groupedUses.add(name);
      groupClosureReads(name, reads);
    }
    return reads.get(parent);
  }

  function closureUses(scope: LexicalScope): FunctionUse | undefined {
    const fn = scope.node;
    const parent = scope.parent;
    if (!fn || !parent || propertyBody(parent).kind !== 'Function' || hasDirectEval) return;
    const outer = outerParenthesizedExpression(fn);
    if (
      outer.parent?.type === 'call_expression' &&
      outer.parent.childForFieldName('function')?.id === outer.id
    )
      return { reads: [outer] };
    const binding =
      fn.type === 'function_declaration' || fn.type === 'generator_function_declaration'
        ? fn
        : constFunctionBinding(fn, true);
    const declared = binding?.childForFieldName('name');
    if (!declared) return;
    const name = canonicalTypeScriptName(declared.text);
    if (bindingOwner(parent, name, escaped) === parent) return closureReads(parent, name, 0);
  }

  function closureAlias(read: SyntaxNode, parent: LexicalScope) {
    const declaration = read.parent;
    if (declaration?.type !== 'variable_declarator') return;
    const copy = declaration.childForFieldName('name');
    if (copy?.type !== 'identifier') return;
    const name = canonicalTypeScriptName(copy.text);
    const block = declaration.parent?.parent;
    const scope =
      block?.type === 'statement_block'
        ? (scopes.get(scopeKey(rangeOf(block), 'Block')) ?? parent)
        : parent;
    if (conditionValues) {
      const value = conditionValues.get(scope)?.get(name);
      if (value && value.id === propertyValueNode(read)?.id) return { scope, name };
      return;
    }
    // The index for conditional values is optional. A direct const
    // initializer supplies the same evidence in a plain local block.
    if (
      block?.type === 'statement_block' &&
      declaration.parent?.childForFieldName('kind')?.type === 'const' &&
      declaration.childForFieldName('value')?.id === read.id &&
      !options.returnedCallables?.dynamicScopes &&
      scope.names.has(name) &&
      stableFactory(scope, name)
    )
      return { scope, name };
  }

  function closureReads(
    parent: LexicalScope,
    name: string,
    depth: number,
  ): FunctionUse | undefined {
    const use = soleFunctionUse(parent, name);
    if (!use || use.escaped || depth === 8) return use;
    let reads: SyntaxNode[] | undefined;
    for (const [index, read] of use.reads.entries()) {
      const alias = closureAlias(read, parent);
      if (!alias) {
        reads?.push(read);
        continue;
      }
      const nested = closureReads(alias.scope, alias.name, depth + 1);
      if (nested?.escaped) return { reads: use.reads, escaped: true };
      reads ??= use.reads.slice(0, index);
      if (nested) for (const next of nested.reads) reads.push(next);
    }
    // An alias may be declared before another direct call but invoked after it.
    if (!reads) return use;
    reads.sort((a, b) => a.startIndex - b.startIndex);
    return { reads };
  }

  // Creating a generator does not execute the body. The first direct
  // next() runs only the statements preceding its first suspension.
  function initialGeneratorStep(call: SyntaxNode) {
    const parent = outerParenthesizedExpression(call).parent;
    if (parent?.type === 'expression_statement' || discardedOperand(parent)) return null;
    const step = freshIteratorStep(parent?.parent ?? null);
    if (step?.producer.id === call.id) return step.call;
  }

  // A delegated yield can complete without suspending (e.g. yield* []).
  function firstSuspension(node: SyntaxNode | null, call: SyntaxNode) {
    if (node?.type === 'yield_expression') {
      if (!node.children.some((child) => child.type === '*')) return null;
    } else if (node?.type === 'await_expression') {
      return call.type === 'await_expression' ? call : null;
    }
  }

  // A synchronous caller cannot observe a write after the first await.
  // Awaiting the setter itself proves completion on normal return.
  function synchronousAccess(statement: SyntaxNode, call: SyntaxNode) {
    const prior = statement.previousNamedSibling;
    if (!prior) return call;
    if (prior.type !== 'expression_statement') return;
    return firstSuspension(prior.firstNamedChild, call);
  }

  // A straight-line setter can replace several methods. Build one summary
  // per activation, where a saved alias still denotes the instance it copied.
  let finalWrites: Map<number, Set<number> | null> | undefined;
  function finalMemberWrite(body: SyntaxNode, call: SyntaxNode, owner: LexicalScope) {
    const known = finalWrites?.get(call.id);
    if (known !== undefined) return known;
    finalWrites ??= new Map();
    const writes = setterEffects(body, call, owner);
    finalWrites.set(call.id, writes);
    return writes;
  }

  function setterCopy(statement: SyntaxNode) {
    if (statement.type !== 'lexical_declaration') return false;
    const kind = statement.childForFieldName('kind')?.type;
    if (kind !== 'let' && kind !== 'const') return false;
    return statement.namedChildren.every((item) => {
      if (item.isExtra) return true;
      const value = item.childForFieldName('value');
      return (
        item.childForFieldName('name')?.type === 'identifier' &&
        (value?.type === 'identifier' || (!value && kind === 'let'))
      );
    });
  }

  // The local operand and its caller can spell the same captured
  // receiver differently. Stop at the first binding in the parent.
  function outerOperand(
    receiver: SyntaxNode,
    scope: LexicalScope,
    boundary?: LexicalScope,
  ): SyntaxNode | undefined {
    for (let depth = 0; depth < 8; depth++) {
      const name = canonicalTypeScriptName(receiver.text);
      const owner = bindingOwner(scope, name, escaped);
      if (!owner) return;
      const outside = boundary ? bindingOwner(boundary, name, escaped) : scope.parent;
      if (owner === outside) return receiver;
      if (!boundary && owner !== scope) return;
      const source =
        conditionValues?.get(owner)?.get(name) ??
        (boundary
          ? currentLiteral({ owner, name, value: undefined, read: receiver, readScope: scope })
          : undefined);
      if (source?.type !== 'identifier' || source.endIndex > receiver.startIndex) return;
      receiver = source;
      scope = owner;
    }
  }

  function capturedReceiver(receiver: SyntaxNode, scope: LexicalScope, owner = scope.parent) {
    if (owner !== scope.parent) {
      if (
        scope.parent?.kind !== 'Block' ||
        !owner ||
        propertyBody(scope.parent) !== propertyBody(owner)
      )
        return;
      const name = canonicalTypeScriptName(receiver.text);
      return bindingOwner(scope, name, escaped) === owner ? name : undefined;
    }
    const source = outerOperand(receiver, scope);
    return source && canonicalTypeScriptName(source.text);
  }

  function setterSlot(target: SyntaxNode | null, scope: LexicalScope, call: SyntaxNode) {
    const receiver = target?.childForFieldName('object');
    const property = target?.childForFieldName('property');
    const owner = scope.parent;
    if (!owner || receiver?.type !== 'identifier' || property?.type !== 'property_identifier')
      return;
    const name = capturedReceiver(receiver, scope);
    if (!name) return;
    const alias = receiverAliases?.get(owner)?.[name];
    const at = alias && finalInstance(owner, name, call);
    if (alias && !at) return;
    return (at ? rangeKey(at) : name) + '.' + canonicalTypeScriptName(property.text);
  }

  function recordSetterWrite(
    write: SyntaxNode | null,
    scope: LexicalScope,
    call: SyntaxNode,
    last: Map<string, number>,
  ) {
    if (
      write?.type !== 'assignment_expression' ||
      write.childForFieldName('right')?.type !== 'identifier'
    )
      return false;
    const target = write.childForFieldName('left');
    if (target?.type === 'identifier') {
      const name = canonicalTypeScriptName(target.text);
      if (assigned?.get(name)?.has(scope)) return true;
      const owner = scope.parent;
      if (
        !owner ||
        bindingOwner(scope, name, escaped) !== owner ||
        constructed?.get(owner)?.has(name)
      )
        return false;
      return replacements?.get(name)?.get(owner)?.declaration?.parent?.firstChild?.type === 'let';
    }
    const slot = setterSlot(target, scope, call);
    if (!slot) return false;
    last.set(slot, write.id);
    return true;
  }

  // Default parameters give the caller's body its own lexical scope.
  function enclosesSetter(owner: LexicalScope, parent?: LexicalScope) {
    return (
      parent === owner ||
      (parent?.node && parent.node.id === owner.node?.childForFieldName('body')?.id)
    );
  }

  function setterEffects(body: SyntaxNode, call: SyntaxNode, owner: LexicalScope) {
    const scope = body.parent && scopes.get(scopeKey(rangeOf(body.parent), 'Function'));
    if (!scope || !enclosesSetter(owner, scope.parent)) return null;
    const last = new Map<string, number>();
    for (const statement of body.namedChildren) {
      if (statement.isExtra || setterCopy(statement)) continue;
      const done = statement.type === 'return_statement';
      if (!done && statement.type !== 'expression_statement') return null;
      const expression = unwrapLiteral(statement.firstNamedChild);
      const resume = firstSuspension(expression, call);
      const write =
        resume === undefined ? expression : unwrapLiteral(expression?.lastNamedChild ?? null);
      if (write && write.type !== 'number' && !recordSetterWrite(write, scope, call, last))
        return null;
      if (done || resume === null) break;
    }
    return new Set(last.values());
  }

  function closureActivation(fn: SyntaxNode, read: SyntaxNode) {
    const invocation = read.parent;
    if (
      invocation?.type !== 'call_expression' ||
      invocation.childForFieldName('function')?.id !== read.id ||
      invocation.childForFieldName('arguments')?.namedChildCount !== 0 ||
      fn.childForFieldName('parameters')?.namedChildCount !== 0
    )
      return;
    const generator = generatorFunction(fn);
    const step = generator ? initialGeneratorStep(invocation) : invocation;
    if (!step) return step;
    const outer = outerParenthesizedExpression(step);
    return outer.parent?.type === 'await_expression' ? outer.parent : outer;
  }

  function singleClosureCall(
    fn: SyntaxNode,
    access: SyntaxNode,
    call: SyntaxNode,
    owner: LexicalScope,
  ) {
    const body = fn.childForFieldName('body');
    if (body?.id === access.id) return call;
    if (!body) return;
    const statement = access.parent;
    const direct =
      statement?.parent?.id === body.id &&
      (statement.type === 'expression_statement' || statement.type === 'return_statement');
    if (direct && body.namedChildCount === 1) return call;
    if (access.type === 'assignment_expression') {
      const visible = finalMemberWrite(body, call, owner);
      if (visible?.has(access.id)) return call;
      if (visible) return null;
      // An unsupported branch may overwrite even a definite earlier write.
      if (statement?.type === 'expression_statement' && synchronousAccess(statement, call) === null)
        return null;
      return;
    }
    if (direct && (generatorFunction(fn) || fn.firstChild?.type === 'async'))
      return synchronousAccess(statement, call);
  }

  function definitelyInvoked(call: SyntaxNode, owner: LexicalScope) {
    call = invocationSite(call);
    const body = propertyBody(owner).node?.childForFieldName('body');
    if (directAssignment(call, body?.id)) return true;
    const statement = call.parent;
    if (statement?.type === 'expression_statement') {
      const condition = statementBranch(statement);
      if (condition?.taken && condition.owner === body?.id) return true;
    }
    const sequence = call.parent;
    return (
      sequence?.type === 'sequence_expression' &&
      sequence.parent?.type === 'return_statement' &&
      sequence.parent.parent?.id === body?.id
    );
  }

  function addCapturedWrite(owner: LexicalScope, member: string, at: Range, source?: Range) {
    const writes = (callableUpdates(owner)[member] ??= []);
    if (writes.length) {
      mergedWrites ??= new Set();
      mergedWrites.add(writes);
    }
    const current: NonNullable<ScopeLookupPolicy['callableWrites']>[string][number] = source
      ? { ...at, sameValueAs: source }
      : at;
    writes.push(current);
  }

  function inactiveBranch(read: SyntaxNode) {
    const parent = read.parent;
    return statementBranch(parent && outerParenthesizedExpression(parent).parent)?.taken === false;
  }

  function recordPossibleMutation(
    owner: LexicalScope,
    name: string,
    key: string | undefined,
    node: SyntaxNode,
  ) {
    const loop = loopMemberBoundary(node, owner.node);
    const write = rangeOf(node);
    const invalidate = (member: string) => {
      const slot = name + '.' + member;
      if (loop) unknownMemberWrite(owner, slot, loop);
      unknownMemberWrite(owner, slot, write);
    };
    if (key) return invalidate(key);
    const methods = importedChanges?.get(name)?.get(owner);
    if (!methods) return;
    activeKeys ??= new WeakMap();
    const pending = activeKeys.get(methods);
    for (const member of pending ?? methods.keys()) if (member) invalidate(member);
    if (pending) pending.clear();
    else activeKeys.set(methods, new Set());
  }

  function memberBoundary(node: SyntaxNode): Range {
    const { startLine, startCol } = atEnd(node);
    return { startLine, startCol, endLine: startLine, endCol: startCol };
  }

  // Initializers and iterable expressions run once, before a loop can
  // overwrite a method. Only the condition and body may see a later pass.
  function loopMemberBoundary(node: SyntaxNode, owner: SyntaxNode | undefined) {
    const entry = loopWriteBoundary(node, owner);
    if (!entry) return;
    const loop = entry.parent;
    let input;
    if (loop?.type === 'for_statement') input = loop.childForFieldName('initializer');
    if (loop?.type === 'for_in_statement') input = loop.childForFieldName('right');
    return input ? memberBoundary(input) : rangeOf(entry);
  }

  function recordLoopWrite(owner: LexicalScope, member: string, node: SyntaxNode) {
    const at = loopMemberBoundary(node, owner.node);
    if (at) unknownMemberWrite(owner, member, at);
  }

  function unknownMemberWrite(owner: LexicalScope, member: string, at: Range) {
    addCapturedWrite(owner, member, at);
    if (!receiverFacts) return;
    receiverFacts.opaqueMemberWrites ??= {};
    receiverFacts.opaqueMemberWrites[rangeKey(at)] = true;
  }

  // A detached setter can replace a later synchronous write whenever
  // its caller yields control. Do not infer the order of promise reactions.
  let pendingWrites: Map<LexicalScope, Map<string, SyntaxNode>> | undefined;
  function pendingSetter(
    owner: LexicalScope,
    member: string,
    at: SyntaxNode,
    activation: SyntaxNode | null | undefined,
  ) {
    if (activation === null || activation?.type === 'await_expression') return;
    pendingWrites ??= new Map();
    let pending = pendingWrites.get(owner);
    if (!pending) {
      pending = new Map();
      pendingWrites.set(owner, pending);
    }
    const earlier = pending.get(member);
    if (!earlier || at.endIndex < earlier.endIndex) pending.set(member, at);
  }

  function compareWriteEnd(a: Range, b: Range) {
    return a.endLine - b.endLine || a.endCol - b.endCol;
  }

  function nextResume(points: readonly Range[], after: Range) {
    let first = 0;
    let last = points.length;
    while (first < last) {
      const mid = (first + last) >>> 1;
      if (compareWriteEnd(points[mid], after) <= 0) first = mid + 1;
      else last = mid;
    }
    return points[first];
  }

  // A pending write remains opaque until an explicit write restores a
  // candidate. Record the next suspension after each such change, once.
  function invalidatePendingWrites(owner: LexicalScope, members: Map<string, SyntaxNode>) {
    const fn = propertyBody(owner).node;
    const pauses = fn && suspensions?.get(fn.id);
    if (!pauses) return;
    const points = pauses
      .map((point) => {
        const { startLine, startCol } = atEnd(point);
        return { startLine, startCol, endLine: startLine, endCol: startCol };
      })
      .sort(compareWriteEnd);
    const updates = callableWrites?.get(owner);
    const copies = receiverAliases?.get(owner);
    const copied = copies && updates && copiedMemberWrites(updates, copies);
    for (const [member, after] of members) {
      const first = nextResume(points, rangeOf(after));
      if (!first) continue;
      const dot = member.indexOf('.');
      const name = member.slice(0, dot);
      const writes = copies?.[name] ? copied?.get(member.slice(dot)) : updates?.[member];
      const markers = new Set([first]);
      scheduleResumes(markers, points, first, writes);
      scheduleResumes(markers, points, first, updates?.[name]);
      for (const at of markers) unknownMemberWrite(owner, member, at);
    }
  }

  function scheduleResumes(
    markers: Set<Range>,
    points: readonly Range[],
    first: Range,
    writes?: readonly Range[],
  ) {
    if (!writes) return;
    for (const write of writes) {
      if (compareWriteEnd(write, first) < 0) continue;
      const resume = nextResume(points, write);
      if (resume) markers.add(resume);
    }
  }

  // A later assignment may use the spelling of a retained receiver.
  function copiedMemberWrites(
    updates: Record<string, Range[]>,
    copies: Readonly<Record<string, Range>>,
  ) {
    const byKey = new Map<string, Range[]>();
    for (const [member, writes] of Object.entries(updates)) {
      const dot = member.indexOf('.');
      if (dot < 0 || !copies[member.slice(0, dot)]) continue;
      const key = member.slice(dot);
      const group = byKey.get(key);
      if (!group) byKey.set(key, writes.slice());
      else for (const write of writes) group.push(write);
    }
    return byKey;
  }

  // A direct assignment in this setter takes precedence over the value
  // at the call. Follow only reads made after the assignment in the
  // same straight-line body, never across a suspension.
  function setterOperand(rhs: SyntaxNode, scope: LexicalScope, owner: LexicalScope) {
    let value = outerOperand(rhs, scope, owner);
    for (let depth = 0; value && depth < 8; depth++) {
      const name = canonicalTypeScriptName(value.text);
      const writes = literalWrites?.get(owner)?.get(name)?.get(scope);
      if (!writes) return value;
      const prior = previousBindingWrite(writes, value, name);
      if (!prior) return value;
      if (
        prior.endIndex > value.startIndex ||
        !directAssignment(prior, scope.node?.childForFieldName('body')?.id)
      )
        return;
      const pauses = scope.node && suspensions?.get(scope.node.id);
      const pause = pauses?.[firstWriteIndex(pauses, prior.endIndex)];
      if (pause && pause.startIndex < value.startIndex) return;
      const source = assignedValue(prior, name, false);
      if (source?.type !== 'identifier') return;
      value = outerOperand(source, scope, owner);
    }
  }

  // A setter reads the outer callback at invocation. A write from a
  // different closure or an intervening branch can leave it unknown.
  function capturedCallback(
    scope: LexicalScope,
    owner: LexicalScope,
    node: SyntaxNode,
    use: FunctionUse,
  ) {
    const rhs = node.type === 'assignment_expression' && node.childForFieldName('right');
    if (rhs?.type !== 'identifier') return null;
    if (!bindingWrites.length) return;
    literalWrites ??= indexBindingWrites(bindingWrites);
    const value = setterOperand(rhs, scope, owner);
    if (!value) return null;
    const binding = stableBinding(value, owner);
    if (!binding) return;
    const changed = literalWrites.get(binding.owner)?.has(binding.name);
    const saved = binding.owner === owner && assigned?.get(binding.name)?.has(owner);
    if (!changed && !saved && rhs.id === value.id) return;
    if (hasDirectEval) return null;
    if (changed && (binding.owner !== owner || !binding.read)) return null;
    // An alias made outside the setter captures the source at the copy.
    // Inside it, the same expression observes the source at invocation.
    return {
      scope,
      reads: use.allReads ?? use.reads,
      name: binding.name,
      before: binding.read?.id !== value.id ? binding.read : undefined,
      fixed: changed || saved ? undefined : value,
      sources: new Map<string, Range>(),
    };
  }

  function callbackAssignment(initial: SyntaxNode, write: SyntaxNode, name: string) {
    const value = replacementValue(initial, write, name, false);
    if (
      value ||
      write.startIndex < initial.endIndex ||
      write.parent?.type !== 'expression_statement'
    )
      return value;
    const branch = statementBranch(write.parent);
    if (branch?.taken && branch.owner === initial.parent?.parent?.id)
      return assignedValue(write, name, false);
  }

  function previousSetterRead(reads: readonly SyntaxNode[], at: SyntaxNode) {
    let index = firstWriteIndex(reads, at.startIndex);
    for (
      let remaining = 8;
      index > 0 && remaining > 0 && inactiveBranch(reads[index - 1]);
      remaining--
    )
      index--;
    return reads[index - 1];
  }

  type SetterInput = NonNullable<ReturnType<typeof capturedCallback>>;
  // A single straight-line setter can read a binding and change it for
  // the next invocation. Compare its last activation to the caller's
  // own writes. Other writers or a conditional activation are ambiguous.
  function callbackActivation(
    owner: LexicalScope,
    name: string,
    at: SyntaxNode,
    input: SetterInput,
  ) {
    const { scope, reads } = input;
    const fn = scope.node;
    if (!fn || generatorFunction(fn) || fn.firstChild?.type === 'async') return;
    const updates = literalWrites?.get(owner)?.get(name);
    const inner = updates?.get(scope);
    const local = updates?.get(propertyBody(owner));
    if (!inner || updates?.size !== (local ? 2 : 1)) return;
    const write = local && previousBindingWrite(local, at, name);
    const prior = previousSetterRead(reads, at);
    if (!prior || (write && write.startIndex > prior.endIndex)) return { write };
    const activation = closureActivation(fn, prior);
    if (!activation || !definitelyInvoked(activation, owner)) return;
    const body = fn.childForFieldName('body');
    const end = body?.lastChild;
    const last = end && previousBindingWrite(inner, end, name);
    if (!last) return { write };
    if (!directAssignment(last, body?.id)) return;
    const value = assignedValue(last, name, false);
    const source = value?.type === 'identifier' && setterOperand(value, scope, owner);
    if (source) return { source, activation };
  }

  function callbackValue(owner: LexicalScope, name: string, at: SyntaxNode, input?: SetterInput) {
    const changes = replacements?.get(name)?.get(owner);
    if (!changes) {
      const saved = assigned?.get(name)?.get(owner);
      return saved && !saved.writes.length && saved.declaration.endIndex <= at.startIndex
        ? { source: saved.initializer }
        : undefined;
    }
    const initial = changes.declaration;
    if (!initial || initial.endIndex > at.startIndex) return;
    const prior = changes.deferredWrite
      ? input && callbackActivation(owner, name, at, input)
      : { write: previousBindingWrite(changes.writes, at, name) };
    if (!prior) return;
    if (prior.activation) return { source: prior.source, activation: prior.activation };
    if (!prior.write || prior.write.id === initial.id)
      return { source: assignedValue(initial, name, false) };
    return { source: callbackAtWrite(owner, name, initial, prior.write, at) };
  }

  function callbackAtWrite(
    owner: LexicalScope,
    name: string,
    initial: SyntaxNode,
    write: SyntaxNode,
    at: SyntaxNode,
  ) {
    if (write.endIndex > at.startIndex) return;
    const value = callbackAssignment(initial, write, name);
    if (value?.type !== 'identifier') return;
    const declarationBody = initial.parent?.parent;
    // Bare statement blocks without declarations may share their parent's scope.
    for (
      let block = write.parent?.parent;
      block?.type === 'statement_block' && block.id !== declarationBody?.id;
      block = block.parent
    ) {
      const scope = scopes.get(scopeKey(rangeOf(block), 'Block'));
      if (scope) return outerOperand(value, scope, owner);
    }
    return value;
  }

  function callbackSource(owner: LexicalScope, name: string, at: SyntaxNode, input?: SetterInput) {
    for (let depth = 0; depth < 8; depth++) {
      const read = callbackValue(owner, name, at, input);
      if (read?.source?.type !== 'identifier') return;
      const value = read.source;
      const binding = stableBinding(value, owner);
      if (!binding) return;
      if (
        !literalWrites?.get(binding.owner)?.has(binding.name) &&
        !assigned?.get(binding.name)?.has(binding.owner)
      )
        return value;
      if (binding.owner !== owner || !binding.read) return;
      at = read.activation && binding.read.id === value.id ? read.activation : binding.read;
      name = binding.name;
    }
  }

  function storeCallback(
    owner: LexicalScope,
    member: string,
    call: SyntaxNode,
    binding: SetterInput,
    at: Range,
  ) {
    const value =
      binding.fixed ?? callbackSource(owner, binding.name, binding.before ?? call, binding);
    if (!value) return unknownMemberWrite(owner, member, at);
    // Each source is a stable binding in this owner's lexical scope.
    // Keep every activation, but propagate the same value only once.
    const name = canonicalTypeScriptName(value.text);
    const prior = binding.sources.get(name);
    addCapturedWrite(owner, member, at, prior);
    if (prior) return;
    binding.sources.set(name, at);
    copyAtSetter(owner, call, member, value, name);
  }

  function copyAtSetter(
    owner: LexicalScope,
    call: SyntaxNode,
    member: string,
    value: SyntaxNode,
    name: string,
  ) {
    out.push({
      '@callable-flow.destination-scope': {
        name: '@callable-flow.destination-scope',
        range: owner.anchor.range,
        text: '',
      },
      '@callable-flow.copy': nodeToCapture('@callable-flow.copy', call),
      '@callable-flow.destination': syntheticCapture(
        '@callable-flow.destination',
        call,
        member.slice(member.indexOf('.') + 1),
      ),
      '@callable-flow.destination-kind': syntheticCapture(
        '@callable-flow.destination-kind',
        call,
        'bound-member',
      ),
      '@callable-flow.destination-qualified-name': syntheticCapture(
        '@callable-flow.destination-qualified-name',
        call,
        member,
      ),
      '@callable-flow.source': syntheticCapture('@callable-flow.source', value, name),
      '@callable-flow.source-kind': syntheticCapture(
        '@callable-flow.source-kind',
        value,
        'binding',
      ),
    });
  }

  // An uncertain activation invalidates the previous method without
  // supplying a new value. Repeated calls of the same direct setter
  // keep distinct activation points and share the proven source.
  function activateCapturedWrite(
    owner: LexicalScope,
    member: string,
    fn: SyntaxNode,
    node: SyntaxNode,
    use: FunctionUse,
    binding: ReturnType<typeof capturedCallback>,
  ) {
    let source: Range | undefined;
    const pause = suspensions?.get(fn.id)?.[0];
    const deferred = pause && pause.startIndex < node.endIndex && fn.firstChild?.type === 'async';
    for (const read of use.reads) {
      if (inactiveBranch(read)) continue;
      const activation = use.escaped ? undefined : closureActivation(fn, read);
      if (deferred) pendingSetter(owner, member, read, activation);
      const call = activation && singleClosureCall(fn, node, activation, owner);
      if (call === null) continue;
      const at = rangeOf(call ?? read);
      if (binding === null || !call || !definitelyInvoked(call, owner)) {
        recordLoopWrite(owner, member, read);
        unknownMemberWrite(owner, member, at);
        continue;
      }
      if (binding) {
        storeCallback(owner, member, call, binding, at);
        continue;
      }
      addCapturedWrite(owner, member, at, source);
      source ??= at;
    }
    return source;
  }

  // Consecutive calls to the same synchronous setter expose only the
  // last write to the caller. Keep both sides of any intervening statement.
  let setterUses: Map<LexicalScope, FunctionUse> | undefined;
  function setterInvocations(scope: LexicalScope, fn: SyntaxNode) {
    const known = setterUses?.get(scope);
    if (known) return known;
    const use = closureUses(scope);
    if (
      !use ||
      use.escaped ||
      use.reads.length < 2 ||
      generatorFunction(fn) ||
      fn.firstChild?.type === 'async'
    )
      return use;
    let preceding: SyntaxNode | undefined;
    let reduced: SyntaxNode[] | undefined;
    for (const [index, read] of use.reads.entries()) {
      const call = closureActivation(fn, read);
      const statement =
        call?.type === 'call_expression' && call.parent?.type === 'expression_statement'
          ? call.parent
          : undefined;
      if (preceding && statement && nextStatement(preceding)?.id === statement.id) {
        reduced ??= use.reads.slice(0, index);
        reduced[reduced.length - 1] = read;
      } else {
        reduced?.push(read);
      }
      preceding = statement;
    }
    // The final write supersedes consecutive writes to a member. A
    // captured variable can still carry a value between these calls.
    const result = reduced ? { reads: reduced, allReads: use.reads } : use;
    setterUses ??= new Map();
    setterUses.set(scope, result);
    return result;
  }

  function singleMemberAccess(
    scope: LexicalScope,
    receiver: SyntaxNode,
    node: SyntaxNode,
    owner: LexicalScope,
    name: string,
    key: string,
    write: boolean,
  ) {
    if (!constructed?.get(owner)?.has(name) || receiver.type !== 'identifier' || !scope.node)
      return;
    if (write) {
      const right = node.childForFieldName('right');
      if (right) {
        assignedFields ??= new Map();
        assignedFields.set(rangeKey(rangeOf(right)), null);
      }
    }
    const use = write ? setterInvocations(scope, scope.node) : closureUses(scope);
    if (!use) return;
    const outer = capturedReceiver(receiver, scope, owner);
    if (!outer) return;
    const member = canonicalTypeScriptName(receiver.text) + '.' + key;
    const qualifiedName = outer + '.' + key;
    const at = write
      ? activateCapturedWrite(
          owner,
          qualifiedName,
          scope.node,
          node,
          use,
          capturedCallback(scope, owner, node, use),
        )
      : capturedRead(scope.node, node, use, owner);
    if (at) {
      memberInvocations ??= new Map();
      let calls = memberInvocations.get(scope);
      if (!calls) {
        calls = Object.create(null) as Record<string, MemberInvocation[]>;
        memberInvocations.set(scope, calls);
      }
      const entries = (calls[member] ??= []);
      entries.push({ at, source: rangeOf(node), qualifiedName });
    } else if (!write && receiverFacts && !callableWrites?.get(scope)?.[member]?.length) {
      receiverFacts.changedLiteralCalls ??= {};
      receiverFacts.changedLiteralCalls[rangeKey(rangeOf(node))] = null;
    }
  }

  // Multiple evaluations share the same point only when both operands
  // are these direct calls. No intervening call, assignment or suspension
  // may change the selected member.
  function pairedReads(left: SyntaxNode, right: SyntaxNode) {
    const parent = left.parent;
    if (!parent || parent.id !== right.parent?.id) return;
    if (parent.type === 'binary_expression') return parent;
    if (parent.type === 'ternary_expression') {
      const condition = parent.childForFieldName('condition');
      if (condition && condition.id !== left.id && condition.id !== right.id) return parent;
    }
  }

  function capturedRead(fn: SyntaxNode, node: SyntaxNode, use: FunctionUse, owner: LexicalScope) {
    if (use.escaped) return;
    let group: SyntaxNode | undefined;
    let first: SyntaxNode | undefined;
    for (const read of use.reads) {
      const activation = closureActivation(fn, read);
      const call = activation && singleClosureCall(fn, node, activation, owner);
      if (!call) return;
      if (!first || call.startIndex < first.startIndex) first = call;
      if (use.reads.length === 1) return rangeOf(call);
      const current = outerParenthesizedExpression(call);
      if (!group) {
        group = current;
        continue;
      }
      const combined = pairedReads(group, current);
      if (!combined) return;
      group = outerParenthesizedExpression(combined);
    }
    if (first) return rangeOf(first);
  }

  let firstReads:
    | Map<
        LexicalScope,
        { at: number; reads?: readonly SyntaxNode[]; inputs?: readonly SyntaxNode[] }
      >
    | undefined;
  type ReceiverBinding = NonNullable<ReturnType<typeof stableBinding>>;
  type ReceiverStore = {
    node: SyntaxNode;
    key?: string;
    value?: SyntaxNode;
    callback?: SetterInput;
  };

  function recordSavedMemberWrite(
    source: ReceiverBinding,
    { node, key, value, callback }: ReceiverStore,
  ) {
    const { owner, name } = source;
    if (!key || !value || literalWrites?.get(owner)?.has(name))
      return recordPossibleMutation(owner, name, key, node);
    const slot = name + '.' + key;
    const at = rangeOf(node);
    if (callback) return storeCallback(owner, slot, node, callback, at);
    addCapturedWrite(owner, slot, at);
    copyAtSetter(owner, node, slot, value, canonicalTypeScriptName(value.text));
  }

  // A parallel assignment reads its source before rebinding the target.
  function receiverTuple(pattern: SyntaxNode, value: SyntaxNode, name: string) {
    for (const slot of arrayBindings(pattern)) {
      if (
        slot.path.length !== 1 ||
        slot.rest ||
        slot.defaulted !== undefined ||
        canonicalTypeScriptName(slot.local.text) !== name
      )
        continue;
      let index = 0;
      for (const child of value.children) {
        if (child.type === 'spread_element') return;
        if (child.type === ',') index++;
        if (child.isNamed && !child.isExtra && index === slot.path[0]) return child;
      }
    }
  }

  // The RHS of a store may be shadowed at the receiver's declaration or
  // at the eventual use. Keep its lexical scope until choosing its owner.
  function receiverInput(write: SyntaxNode, owner: LexicalScope, name: string) {
    const scope = receiverWriteScopes?.get(write.id) ?? owner;
    const target = write.childForFieldName('left');
    const value = write.childForFieldName('right');
    if (target?.type === 'array_pattern' && value?.type === 'array') {
      const node = receiverTuple(target, value, name);
      if (node) return { node, scope };
    }
    const node = assignedValue(write, name, false);
    if (node) return { node, scope };
    if (write.type !== 'assignment_expression' || target?.type !== 'identifier')
      return { node: write, scope };
  }

  function oppositeInput(
    sites: readonly SyntaxNode[],
    i: number,
    owner: LexicalScope,
    name: string,
    read: SyntaxNode,
  ) {
    const branch = argumentBranch(sites[i]);
    if (!branch?.alternate || !branch.opposite || !i || !reachesUse(branch.statement, read)) return;
    const earlier = sites[i - 1];
    if (argumentBranch(earlier)?.branch.id === branch.opposite.id)
      return receiverInput(earlier, owner, name);
  }

  // A store later in this loop can reach the same read on the next pass.
  function loopReceiverInputs(
    sites: readonly SyntaxNode[],
    start: number,
    owner: LexicalScope,
    name: string,
    read: SyntaxNode,
    pending: LocatedNode[],
  ) {
    const loop = loopWriteBoundary(read, owner.node)?.parent;
    if (!loop) return;
    for (let i = start; i < sites.length && sites[i].startIndex < loop.endIndex; i++) {
      const input = receiverInput(sites[i], owner, name);
      if (input) pending.push(input);
    }
  }

  function capturedReceiverInputs(
    changes: Map<LexicalScope, SyntaxNode[]>,
    body: LexicalScope,
    name: string,
    read: SyntaxNode,
    pending: LocatedNode[],
  ) {
    let definite = false;
    for (const [scope, writes] of changes) {
      if (scope === body) continue;
      const first = literalReads(scope, body);
      if (first && first.at >= read.endIndex && !loopWriteBoundary(read, body.node)) continue;
      for (const write of writes) {
        const value = receiverInput(write, scope, name);
        pending.push(value ?? { node: write, scope });
      }
      // A single immediate writer replaces the initial receiver. Other
      // writers retain every possible source and never prove a transfer.
      if (changes.size !== 1 || writes.length !== 1) continue;
      const call = literalActivation(scope, body, writes[0]);
      if (call && call.endIndex <= read.startIndex) definite = true;
    }
    return definite;
  }

  type ReceiverTargets = { sources: Map<number, ReceiverBinding>; complete: boolean };
  type ReceiverCursor = { end: number; targets?: ReceiverTargets };
  let receiverCursors: WeakMap<readonly SyntaxNode[], ReceiverCursor> | undefined;

  function receiverCursor({ owner, name }: ReceiverBinding) {
    const changes = literalWrites?.get(owner)?.get(name);
    if (changes?.size !== 1) return;
    const sites = changes.get(propertyBody(owner));
    if (!sites || sites.length < 2) return;
    receiverCursors ??= new WeakMap();
    let cursor = receiverCursors.get(sites);
    if (!cursor) {
      cursor = { end: 0 };
      receiverCursors.set(sites, cursor);
    }
    return cursor;
  }

  function definiteReceiverWrite(write: SyntaxNode, owner: LexicalScope, read: SyntaxNode) {
    if (write.type !== 'assignment_expression' && write.type !== 'variable_declarator')
      return false;
    return methodWriteOffset(owner, write) || reachesUse(write, read);
  }

  function localReceiverInputs(
    sites: readonly SyntaxNode[],
    owner: LexicalScope,
    name: string,
    read: SyntaxNode,
    pending: LocatedNode[],
    cursor?: ReceiverCursor,
  ) {
    const end = firstWriteIndex(sites, read.startIndex);
    const start = cursor && cursor.end <= end ? cursor.end : 0;
    if (cursor) {
      if (cursor.end > end) cursor.targets = undefined;
      cursor.end = end;
    }
    if (end < sites.length) loopReceiverInputs(sites, end, owner, name, read, pending);
    for (let i = end - 1; i >= start; i--) {
      const write = sites[i];
      if (statementBranch(write.parent)?.taken === false) continue;
      const value = receiverInput(write, owner, name);
      if (!value) continue;
      pending.push(value);
      if (definiteReceiverWrite(write, owner, read)) return true;
      const other = oppositeInput(sites, i, owner, name, read);
      if (other) {
        pending.push(other);
        return true;
      }
    }
    return false;
  }

  function priorReceiverInputs(
    { owner, name }: ReceiverBinding,
    read: SyntaxNode,
    pending: LocatedNode[],
    cursor?: ReceiverCursor,
  ) {
    const changes = literalWrites?.get(owner)?.get(name);
    const body = propertyBody(owner);
    const sites = changes?.get(body);
    if (
      changes &&
      changes.size > (sites ? 1 : 0) &&
      capturedReceiverInputs(changes, body, name, read, pending)
    )
      return true;
    if (sites && localReceiverInputs(sites, owner, name, read, pending, cursor)) return true;
    if (cursor?.targets) return cursor.targets;
    const node = receiverCopyInputs?.get(owner)?.get(name);
    if (!node || node.endIndex > read.startIndex) return false;
    pending.push({ node, scope: owner });
    return true;
  }

  function expandedReceiver(binding: ReceiverBinding) {
    return (
      binding.read &&
      (receiverCopyInputs?.get(binding.owner)?.has(binding.name) ||
        literalWrites?.get(binding.owner)?.has(binding.name))
    );
  }

  function receiverExpression(node: SyntaxNode) {
    let source = propertyValueNode(node);
    while (source?.type === 'sequence_expression')
      source = propertyValueNode(lastOperand(source) ?? undefined);
    return source;
  }

  function possibleIterationInputs(loop: SyntaxNode, scope: LexicalScope, pending: LocatedNode[]) {
    const source = loop.childForFieldName('right');
    if (!source || loop.childForFieldName('operator')?.type !== 'of') return;
    const inputs = [source];
    while (inputs.length) {
      const value = conditionFacts(inputs.pop()!);
      if (value.type === 'array')
        for (const node of value.namedChildren) pending.push({ node, scope });
      if (value.type === 'ternary_expression') inputs.push(...value.namedChildren.slice(1));
    }
  }

  function receiverChoices(target: SyntaxNode, scope: LexicalScope, pending: LocatedNode[]) {
    const sides =
      target.type === 'ternary_expression' ? ['consequence', 'alternative'] : ['left', 'right'];
    for (const side of sides) {
      const arm = target.childForFieldName(side);
      if (arm) pending.push({ node: arm, scope });
    }
  }

  function receiverValue({ node, scope }: LocatedNode, pending: LocatedNode[]) {
    const operand = receiverExpression(node);
    if (!operand) return null;
    const target = conditionFacts(operand);
    if (target.type === 'for_in_statement') possibleIterationInputs(target, scope, pending);
    if (choiceOperator(target)) return receiverChoices(target, scope, pending);
    const source = target.type === 'identifier' ? stableBinding(target, scope) : undefined;
    if (!source) return null;
    if (source.value && choiceOperator(source.value)) {
      pending.push({ node: source.value, scope: source.owner });
      return;
    }
    if (expandedReceiver(source) && source.read)
      return priorReceiverInputs(source, source.read, pending) ? undefined : null;
    return constructed?.get(source.owner)?.has(source.name) ? source : null;
  }

  // Visit each saved read once. Reassignment and conditional copies may
  // lead back to the same binding, but earlier reads have distinct spans.
  function recordAliasMutation(
    pending: LocatedNode[],
    store: ReceiverStore,
    initial: boolean | ReceiverTargets,
  ) {
    const targets =
      typeof initial === 'boolean'
        ? { sources: new Map<number, ReceiverBinding>(), complete: initial }
        : initial;
    const visited = new Set<number>();
    while (pending.length) {
      const input = pending.pop()!;
      if (visited.has(input.node.id)) continue;
      visited.add(input.node.id);
      const source = receiverValue(input, pending);
      if (source === null) targets.complete = false;
      if (!source) continue;
      const declaration = constructed?.get(source.owner)?.get(source.name);
      if (declaration) targets.sources.set(declaration.id, source);
    }
    const proof =
      targets.complete && targets.sources.size === 1 ? store : { node: store.node, key: store.key };
    for (const source of targets.sources.values()) recordSavedMemberWrite(source, proof);
    return targets;
  }

  function recordReceiverStore(
    binding: ReceiverBinding,
    input: SyntaxNode,
    store: ReceiverStore,
    cursor?: ReceiverCursor,
  ) {
    const pending: LocatedNode[] = [];
    const initial = priorReceiverInputs(binding, input, pending, cursor);
    const targets = recordAliasMutation(pending, store, initial);
    if (cursor) cursor.targets = targets;
  }

  function receiverStoreCall(
    fn: SyntaxNode,
    node: SyntaxNode,
    site: SyntaxNode,
    owner: LexicalScope,
    use: FunctionUse,
  ) {
    if (use.escaped) return;
    const activation = closureActivation(fn, site);
    return activation && singleClosureCall(fn, node, activation, owner);
  }

  function capturedReceiverStore(
    binding: ReceiverBinding,
    read: SyntaxNode,
    body: LexicalScope,
    store: ReceiverStore,
  ) {
    const { owner } = binding;
    const { node, key, value } = store;
    const fn = body.node;
    const use = fn && setterInvocations(body, fn);
    if (!use) {
      if (!unreadLocalDeclaration(body, propertyBody(owner)))
        recordReceiverStore(binding, read, { node, key });
      return;
    }
    const fixed = propertyBody(binding.readScope ?? body) !== body;
    const callback = capturedCallback(body, owner, node, use);
    for (const site of use.reads) {
      if (inactiveBranch(site)) continue;
      const call = receiverStoreCall(fn, node, site, owner, use);
      if (call === null) continue;
      const definite = call && callback !== null && definitelyInvoked(call, owner);
      recordReceiverStore(binding, fixed ? read : site, {
        node: call || site,
        key,
        value: definite ? value : undefined,
        callback: callback ?? undefined,
      });
    }
  }

  function recordMutableMutation(
    binding: ReceiverBinding,
    key: string | undefined,
    write: MethodWrite,
    at: number,
  ) {
    const { owner, name, read, value } = binding;
    if (!constructed || (!read && value?.type !== 'ternary_expression')) return;
    literalWrites ??= indexBindingWrites(bindingWrites);
    const { node, scope } = write;
    const rhs = node.type === 'assignment_expression' && node.childForFieldName('right');
    const right = rhs?.type === 'identifier' ? rhs : undefined;
    const store = { node, key, value: at ? right : undefined };
    if (value?.type === 'ternary_expression')
      return recordAliasMutation([{ node: value, scope: owner }], store, true);
    if (!read || !expandedReceiver(binding) || receiverAliases?.get(owner)?.[name]) return;
    const body = propertyBody(scope);
    if (body === propertyBody(owner)) {
      // Direct stores visit the same local in execution order. A saved
      // alias or a conditional store can observe an earlier state.
      const cursor = at && read.id === write.receiver.id ? receiverCursor(binding) : undefined;
      return recordReceiverStore(binding, read, store, cursor);
    }
    capturedReceiverStore(binding, read, body, { node, key, value: right });
  }

  function iterationBlock(statement: SyntaxNode) {
    let block = statement.parent;
    if (block?.type !== 'statement_block') return;
    while (block.parent?.type === 'statement_block') block = block.parent;
    const kind = block.parent?.type;
    if (kind && (LOOP_TYPES.has(kind) || kind === 'if_statement' || kind === 'else_clause'))
      return block;
  }

  function recordIterationWrite(
    owner: LexicalScope,
    name: string,
    key: string,
    { scope, node, receiver, member }: MethodWrite,
  ) {
    if (propertyBody(scope) !== propertyBody(owner)) return;
    const statement = outerParenthesizedExpression(node).parent;
    if (statement?.type !== 'expression_statement') return;
    const block = iterationBlock(statement);
    if (!block) return;
    const local = canonicalTypeScriptName(receiver.text);
    const target = member?.childForFieldName('property') ?? member?.childForFieldName('index');
    const slot = name + '.' + key;
    const known =
      local === name || receiverAliases?.get(bindingOwner(scope, local, escaped) ?? scope)?.[local];
    if (known && target && node.childForFieldName('right')?.type === 'identifier')
      uncertainCopies?.delete(rangeKey(rangeOf(target)));
    if (!known) unknownMemberWrite(owner, slot, rangeOf(node));
    // A do loop always executes its first statement. Other paths can
    // leave the block without executing this assignment.
    if (block.parent?.type !== 'do_statement' || block.firstNamedChild?.id !== statement.id)
      unknownMemberWrite(owner, slot, memberBoundary(block));
    return true;
  }

  function recordOwnedMutation(
    owner: LexicalScope,
    name: string,
    key: string | undefined,
    write: MethodWrite,
    at: number,
  ) {
    const local = constructed?.get(owner)?.has(name);
    if (local || (owner === module && importedValues?.has(name)))
      rememberOwnedWrite(owner, name, key, at);
    if (!local) return;
    if (!key) recordPossibleMutation(owner, name, key, write.node);
    else if (!at) {
      recordLoopWrite(owner, name + '.' + key, write.node);
      return recordIterationWrite(owner, name, key, write);
    }
  }

  function invalidateMutation(
    node: SyntaxNode,
    scope: LexicalScope,
    owner: LexicalScope,
    name: string,
  ) {
    if (owner.kind === 'Class') return staticMutation(node, scope, owner);
    if (!constructed?.get(owner)?.has(name)) return;
    const method = node.childForFieldName('function')?.childForFieldName('property')?.text;
    const args = receiverFacts?.callArguments?.[rangeKey(rangeOf(node))];
    if (method)
      visitMutatedKeys(method, args, (key) =>
        recordPossibleMutation(owner, name, key ?? undefined, node),
      );
  }

  function recordMethodMutation(
    write: MethodWrite,
    binding: NonNullable<ReturnType<typeof methodBinding>>,
    key: string | undefined,
  ) {
    const { node, scope, member, receiver } = write;
    const { owner, name } = binding;
    const at = identicalMemberWrites?.has(node.id) ? node.endIndex : methodWriteOffset(owner, node);
    if (member) {
      if ('value' in binding) recordMutableMutation(binding, key, write, at);
      if (recordOwnedMutation(owner, name, key, write, at)) return at;
      if (key && owner !== scope)
        singleMemberAccess(propertyBody(scope), receiver, node, owner, name, key, true);
    } else if (node.type === 'call_expression') invalidateMutation(node, scope, owner, name);
    return at;
  }
  // Track only writes in the same invocation. The previous method can no
  // longer be assumed after a branch, a dynamic key or an unknown value.
  type MethodWrite = NonNullable<typeof methodWrites>[number];
  let localWrites: Map<number, Map<string | undefined, number>> | undefined;
  let localValues: Map<number, { key: string; value: SyntaxNode }> | undefined;
  function recordThisWrite(
    method: SyntaxNode | undefined,
    write: MethodWrite,
    key: string | undefined,
  ) {
    const { node, member, scope } = write;
    if (
      method?.type !== 'method_definition' ||
      explicitConstructor(method) ||
      propertyBody(scope).node?.id !== method.id
    )
      return;
    const value =
      node.type === 'assignment_expression' ? node.childForFieldName('right') : undefined;
    if (value?.type === 'member_expression' && value.text === member?.text) return;
    localWrites ??= new Map();
    const keys = localWrites.get(method.id) ?? new Map<string | undefined, number>();
    keys.set(key, Math.min(keys.get(key) ?? Infinity, node.endIndex));
    localWrites.set(method.id, keys);
    if (
      !conditionValues ||
      !key ||
      !value ||
      (value.type !== 'identifier' && !inlineThisMethod(value)) ||
      node.childForFieldName('left')?.id !== member?.id
    )
      return;
    const at = immediateRead(node);
    if (at !== undefined && plainResultOwner(method.parent?.parent, true)) {
      localValues ??= new Map();
      localValues.set(at, { key, value });
    }
  }
  function inactiveNamespaceWriter(write: MethodWrite) {
    const anchor = embeddedMemberWrite(write.node);
    const statement = anchor?.parent;
    if (anchor === null || inactiveMemberStatement(statement)) return true;
    if (!write.member && statement && anchor && writeEvaluationStep(statement, anchor) === false)
      return true;
    if (!trackSetters || anchor !== write.node || statement?.type !== 'expression_statement')
      return false;
    // Even a never-called local function can read the method after changing it.
    // Only ignore a trailing store when no use of the function can run it.
    const body = propertyBody(write.scope);
    if (!body.parent || body.node?.childForFieldName('body')?.lastNamedChild?.id !== statement.id)
      return false;
    return unreadLocalFunction(body);
  }
  function namespaceWrite(
    target: SyntaxNode,
    scope: LexicalScope,
    write: MethodWrite,
    key: string | undefined,
  ) {
    const source = namespaceSelection(target, scope);
    if (!source || !receiverFacts || inactiveNamespaceWriter(write)) return;
    const selected = writtenKey(target, scope);
    if (!selected || !SIMPLE_IDENT_RE.test(selected)) return;
    const receiver = source.name + '.' + selected;
    const owner = makeScopeId({
      filePath,
      range: source.owner.anchor.range,
      kind: source.owner.kind,
    });
    const block = (member: string | null) => {
      receiverFacts.staticMemberBlockers ??= [];
      receiverFacts.staticMemberBlockers.push({ scope: owner, receiver, key: member });
    };
    if (write.member) return block(key ?? null);
    const callee = write.node.childForFieldName('function');
    const host = callee?.childForFieldName('object')?.text;
    const method = callee?.childForFieldName('property')?.text;
    if (!method || !host || bindingOwner(write.scope, host, escaped)) return;
    visitMutatedKeys(method, receiverFacts.callArguments?.[rangeKey(rangeOf(write.node))], block);
  }
  // Copying this into one local cannot run a getter or another initializer.
  function isReceiverCopy(statement: SyntaxNode, receiver?: SyntaxNode) {
    if (
      statement.type !== 'lexical_declaration' ||
      statement.namedChildCount !== 1 ||
      statement.childForFieldName('kind')?.type !== 'const'
    )
      return false;
    const declarator = statement.firstNamedChild;
    if (declarator?.childForFieldName('name')?.type !== 'identifier') return false;
    if (!receiver) return declarator.childForFieldName('value')?.type === 'this';
    return (
      receiver.type === 'this' &&
      !declarator.childForFieldName('type') &&
      !hasDeclaredType?.(statement)
    );
  }
  // In a chain the first call starts at its receiver. Arguments and later
  // declarators can already have run arbitrary code.
  function immediateRead(write: SyntaxNode) {
    const statement = write.parent;
    if (statement?.type !== 'expression_statement' || statement.parent?.type !== 'statement_block')
      return;
    let next = nextStatement(statement);
    if (next && isReceiverCopy(next)) next = nextStatement(next);
    return leadingRead(next);
  }
  function leadingRead(next: SyntaxNode | null) {
    const first = next?.firstNamedChild;
    const expression =
      first?.type === 'variable_declarator' ? first.childForFieldName('value') : first;
    if (expression && leadingStatement(expression)?.id === next?.id) return expression.startIndex;
  }
  // A local instance may reach a method after its field has been replaced.
  let assignedInstanceFields: Map<number, Set<string | undefined>> | undefined;
  function recordClassWrite(
    binding: NonNullable<ReturnType<typeof methodBinding>>,
    write: MethodWrite,
    key: string | undefined,
  ) {
    if ('method' in binding) return recordThisWrite(binding.method, write, key);
    const { value: source, owner: scope } = binding;
    if (
      source?.type === 'subscript_expression' &&
      importedNamespaces &&
      !indexedAliases?.has(binding.name)
    )
      return namespaceWrite(source, scope, write, key);
    if ((!factories && !receiverCopies) || source?.type !== 'new_expression') return;
    const ctor = source.childForFieldName('constructor');
    if (ctor?.type !== 'identifier') return;
    const name = canonicalTypeScriptName(ctor.text);
    const owner = bindingOwner(scope, name, escaped);
    const target =
      owner && (localClasses.get(owner)?.get(name) ?? copySources?.get(copySlot(owner, name)));
    if (target?.type !== 'class_declaration') return;
    assignedInstanceFields ??= new Map();
    const keys = assignedInstanceFields.get(target.id) ?? new Set<string | undefined>();
    keys.add(key);
    assignedInstanceFields.set(target.id, keys);
  }
  function updateChangedMethod(
    entries: Map<string, Changes>,
    name: string,
    key: string | undefined,
    at: number,
    write: MethodWrite,
  ) {
    const changed = entries.get(name) ?? { first: at, keys: new Map<string | undefined, number>() };
    changed.first = Math.min(changed.first, at);
    if (write.member && !key) changed.dynamic ??= write.node;
    if (name === 'this') constructorWrite(changed, key, write.scope, write.node);
    changed.keys.set(key, Math.min(at, changed.keys.get(key) ?? Infinity));
    entries.set(name, changed);
  }

  function methodWriteBinding(write: MethodWrite) {
    const { receiver, scope, member } = write;
    if (receiver.type !== 'subscript_expression') return methodBinding(receiver, scope);
    namespaceWrite(receiver, scope, write, member && writtenKey(member, scope));
  }

  // A dynamic property write can replace any method on the receiver.
  // Only order direct assignments in the caller's own execution scope.
  function indexMethodWrites() {
    if (!methodWrites) return;
    const overwritten = trackMethods ? new Map<LexicalScope, Map<string, Changes>>() : undefined;
    for (const write of methodWrites) {
      const { node, scope, receiver, member } = write;
      // A const copy can write to an import with a different spelling.
      if (
        !overwritten &&
        !importedCopies &&
        !importedValues?.has(canonicalTypeScriptName(receiver.text))
      )
        continue;
      const binding = methodWriteBinding(write);
      if (!binding) continue;
      const { owner, name } = binding;
      const key = member && writtenKey(member, scope);
      if (member && inactiveMemberStatement(node.parent)) continue;
      const at = recordMethodMutation(write, binding, key);
      if (!overwritten) continue;
      const entries = overwritten.get(owner) ?? new Map<string, Changes>();
      updateChangedMethod(entries, name, key, at, write);
      recordClassWrite(binding, write, key);
      overwritten.set(owner, entries);
    }
    return overwritten;
  }
  const overwritten = indexMethodWrites();
  function classMemberChanged(
    owner: LexicalScope,
    member: SyntaxNode,
    key: string,
    copy?: SyntaxNode,
  ) {
    const side = hasMethodModifier(member, 'static') ? 'static' : 'this';
    const writes = overwritten?.get(owner)?.get(side)?.keys;
    if (writes?.has(undefined) || writes?.has(key)) return true;
    const escape = copy && escapedCopies?.get(side + ':' + owner.node?.id);
    if (escape !== undefined && escape !== copy?.id) return true;
    if (side !== 'this' || (!copy && !isClassField(member)) || !owner.node) return false;
    const external = assignedInstanceFields?.get(owner.node.id);
    return external?.has(undefined) || external?.has(key);
  }
  // A write in another method may already have replaced the field initializer.
  resolveMethodResults();
  function publishConstructorMethods() {
    if (!receiverFacts) return;
    if (hasDirectEval || options.returnedCallables?.dynamicScopes)
      delete receiverFacts.firstInstanceCalls;
    if (!overwritten || !instanceCalls) return;
    for (const [owner, methods] of overwritten) {
      const writes = methods.get('this');
      if (!writes?.initialized) continue;
      const scope = makeScopeId({ filePath, range: owner.anchor.range, kind: 'Class' });
      receiverFacts.initializedMethods ??= [];
      for (const [key, target] of writes.initialized) {
        receiverFacts.initializedMethods.push({
          scope,
          key,
          target: writes.keys.has(undefined) ? null : target,
        });
      }
    }
  }
  publishConstructorMethods();
  if (receiverFacts && delegated && !hasDirectEval && !options.returnedCallables?.dynamicScopes) {
    for (const { scope, member } of delegated) {
      if (!scope.node || scope.parent?.kind !== 'Class') continue;
      const key = writtenKey(member, scope);
      if (key === undefined || classMemberChanged(scope.parent, scope.node, key)) continue;
      receiverFacts.delegatedMethods ??= {};
      receiverFacts.delegatedMethods[rangeKey(rangeOf(scope.node))] = key;
    }
  }
  function reachesReceiver(at: number, call: SyntaxNode, scope: LexicalScope, owner: LexicalScope) {
    return at <= call.startIndex || (at < Infinity && propertyBody(owner) !== propertyBody(scope));
  }
  function localMemberValue(call: SyntaxNode, scope: LexicalScope, key: string, copy: boolean) {
    const direct = localValues?.get(call.startIndex);
    let value;
    if (direct?.key === key) {
      value =
        direct.value.type === 'identifier'
          ? installedValue(scope, direct.value)
          : { name: key, at: rangeOf(direct.value), inline: true as const };
    }
    // A typed copy still denotes this after the slot's value becomes unknown.
    if (copy) return { ...(value ?? { name: null }), onThis: true as const };
    return value ?? null;
  }
  function constructorMember(
    receiver: SyntaxNode,
    callee: SyntaxNode,
    call: SyntaxNode,
    scope: LexicalScope,
    copy = false,
  ) {
    const binding = methodBinding(receiver, scope);
    if (!receiverFacts || !binding || !('method' in binding) || !binding.method) return;
    const body = binding.method;
    const local = localWrites?.get(body.id);
    const writes =
      !copy && binding.name === 'this' ? overwritten?.get(binding.owner)?.get('this') : undefined;
    if (!local && !writes?.initialized) return;
    const key = writtenKey(callee, scope);
    if (!key || body.type !== 'method_definition' || explicitConstructor(body)) return;
    if (
      local &&
      Math.min(local.get(key) ?? Infinity, local.get(undefined) ?? Infinity) <= call.startIndex
    ) {
      receiverFacts.changedLiteralCalls ??= {};
      receiverFacts.changedLiteralCalls[rangeKey(rangeOf(call))] = localMemberValue(
        call,
        scope,
        key,
        copy,
      );
    } else if (writes?.initialized?.has(key)) {
      receiverFacts.changedLiteralCalls ??= {};
      receiverFacts.changedLiteralCalls[rangeKey(rangeOf(call))] = writes.keys.has(undefined)
        ? null
        : (writes.initialized.get(key) ?? null);
    }
  }
  // The method selected after import can call a different member of this
  // receiver. Retain a single known changed key without expanding per call.
  function recordChangedReceiver(
    callee: SyntaxNode | undefined,
    call: SyntaxNode,
    scope: LexicalScope,
  ) {
    const receiver = callee?.childForFieldName('object');
    if ((instanceCalls || localWrites) && callee && receiver?.type === 'this')
      return constructorMember(receiver, callee, call, scope);
    if (!receiverFacts || receiver?.type !== 'identifier') return;
    const binding = stableBinding(receiver, scope);
    if (!binding) return;
    if (
      localWrites &&
      callee &&
      binding.value?.type === 'this' &&
      propertyBody(binding.owner) === propertyBody(scope)
    )
      return constructorMember(binding.value, callee, call, scope, true);
    const changes = overwritten?.get(binding.owner)?.get(binding.name);
    if (!changes || !reachesReceiver(changes.first, call, scope, binding.owner)) return;
    const property = callee?.childForFieldName('property');
    if (property) {
      const key = canonicalTypeScriptName(property.text);
      if (
        changes.dynamic &&
        !changes.keys.has(key) &&
        constructed?.get(binding.owner)?.has(binding.name)
      ) {
        recordPossibleMutation(binding.owner, binding.name, key, changes.dynamic);
        changes.keys.set(key, changes.keys.get(undefined) ?? 0);
      }
      if (binding.owner !== scope && (changes.keys.has(key) || changes.keys.has(undefined)))
        singleMemberAccess(scope, receiver, call, binding.owner, binding.name, key, false);
    }
    receiverFacts.changedReceivers ??= {};
    receiverFacts.changedReceivers[rangeKey(rangeOf(call))] =
      changes.keys.size === 1 ? (changes.keys.keys().next().value ?? null) : null;
  }
  function importedKey(key: SyntaxNode | null, scope: LexicalScope) {
    if (key?.type === 'identifier') {
      const source = importedValues && stableBinding(key, scope);
      if (source?.owner === module && !source.value && importedValues.has(source.name))
        return source.name;
    }
    if (key?.type !== 'member_expression' || !importedNamespaces) return;
    const namespace = key.childForFieldName('object');
    const member = key.childForFieldName('property');
    if (namespace?.type !== 'identifier' || member?.type !== 'property_identifier') return;
    const name = canonicalTypeScriptName(namespace.text);
    if (importedNamespaces.has(name) && bindingOwner(scope, name, escaped) === module)
      return name + '.' + canonicalTypeScriptName(member.text);
  }
  function computedCall(
    name: string | undefined,
    index: SyntaxNode,
    call: SyntaxNode,
    scope: LexicalScope,
  ) {
    if (call.type !== 'call_expression') return;
    if (name !== undefined) return { name, call };
    if (!receiverFacts) return;
    const source = importedKey(index, scope);
    if (!source) return;
    // Keep the site and its arguments. Only import linking can supply a
    // method name, including the empty string, or withhold the call.
    receiverFacts.importedKeys ??= {};
    receiverFacts.importedKeys[rangeKey(rangeOf(call))] = source;
    return { name: '', call };
  }

  function changedMethod(
    binding: { owner: LexicalScope; name: string },
    name: string | undefined,
    call: SyntaxNode,
    scope: LexicalScope,
  ) {
    const writes = overwritten?.get(binding.owner)?.get(binding.name);
    if (!writes) return false;
    const at =
      name === undefined
        ? writes.first
        : Math.min(writes.keys.get(undefined) ?? Infinity, writes.keys.get(name) ?? Infinity);
    return reachesReceiver(at, call, scope, binding.owner);
  }

  function computedMethod(
    callee: SyntaxNode | undefined,
    call: SyntaxNode,
    scope: LexicalScope,
  ): ReturnType<IndexedCalls['get']> {
    if (!conditionValues || callee?.type !== 'subscript_expression') return;
    const receiver = callee.childForFieldName('object');
    const index = unwrapLiteral(callee.childForFieldName('index'));
    if (!receiver || !index) return;
    const construction = call.type === 'variable_declarator';
    if (!construction && index.type !== 'identifier' && index.type !== 'member_expression') return;
    const name =
      !construction && index.type === 'member_expression' ? undefined : writtenKey(callee, scope);
    if (receiver.type === 'new_expression') return computedCall(name, index, call, scope);
    const binding = methodBinding(receiver, scope);
    if (!binding || changedFactories?.get(binding.owner)?.has(binding.name)) return;
    if (receiver.type !== 'super' && changedMethod(binding, name, call, scope)) return;
    if (call.type === 'call_expression') return computedCall(name, index, call, scope);
    if (name === undefined || !SIMPLE_IDENT_RE.test(name)) return;
    const { owner, name: object } = binding;
    if (bindingOwner(scope, object, escaped) === owner)
      return { name, call, path: object + '.' + name };
    // A saved namespace member can still be checked at its initializer
    // through the immutable copy, even when a local hides the import.
    if (
      construction &&
      receiver.type === 'identifier' &&
      owner === module &&
      importedNamespaces?.has(object)
    )
      return { name, call, path: canonicalTypeScriptName(receiver.text) + '.' + name };
  }
  // Object fields and class static initializers run with the module body.
  // Instance initializers and closures can run after the module finishes.
  function isImmediateCommonJsCall(callee: SyntaxNode) {
    for (let node = callee.parent; node; node = node.parent) {
      if (node.type === 'class_static_block') continue;
      if (FUNCTION_TYPES.has(node.type) || node.type === 'internal_module') return false;
      if (isClassField(node) && !isStaticField(node)) {
        const value = node.childForFieldName('value');
        if (value && containsNode(value, callee)) return false;
      }
    }
    return true;
  }
  function captureCommonJsMembers(callee: SyntaxNode | undefined, scope: LexicalScope) {
    if (
      !options.returnedCallables ||
      (callee?.type !== 'member_expression' && callee?.type !== 'subscript_expression')
    )
      return;
    const receiver = callee.childForFieldName('object');
    if (!isExportsObject(receiver) || !isImmediateCommonJsCall(callee)) return;
    const rootName = receiver?.type === 'identifier' ? 'exports' : 'module';
    if (bindingOwner(scope, rootName, escaped) || !isCommonJsModule(root, filePath)) return;
    const key = callee.childForFieldName('property') ?? callee.childForFieldName('index');
    if (!key) return;
    options.returnedCallables.commonJsCalls ??= {};
    options.returnedCallables.commonJsCalls[rangeKey(rangeOf(key))] = null;
    return true;
  }
  let staticImports: ReturnType<typeof importSpellings> | undefined;
  function captureCallableRead(value: SyntaxNode, name = canonicalTypeScriptName(value.text)) {
    out.push({
      '@reference.name': syntheticCapture('@reference.name', value, name),
      '@reference.value-ref': nodeToCapture('@reference.value-ref', value),
    });
  }

  function captureImmediateMember(
    callee: SyntaxNode | undefined,
    scope: LexicalScope,
    call: SyntaxNode,
  ) {
    const evidence = options.returnedCallables;
    const member = evidence && immediateLiteralMember(callee);
    if (!evidence || !member) return;
    const { value, captured } = member;
    const name = canonicalTypeScriptName(value.text);
    // A write can invalidate the callable without hiding the identifier read.
    if (!captured) captureCallableRead(value, name);
    const owner = bindingOwner(scope, name, escaped);
    if (!owner) return;
    if (bindingWrites.length) {
      literalWrites ??= indexBindingWrites(bindingWrites);
      if (literalWrites.get(owner)?.has(name)) return;
    }
    // An import binding is immutable even in the presence of direct eval.
    if (hasDirectEval) {
      if (owner !== module) return;
      staticImports ??= importSpellings(module);
      if (!staticImports.has(name)) return;
    }
    evidence.memberCalls ??= {};
    evidence.memberCalls[rangeKey(rangeOf(value))] = rangeOf(call);
  }

  /** Only a direct replacement can sever the connection to this parameter.
   * A local name may simply be a saved alias of the same object. */
  function firstReceiverReset(owner: LexicalScope, name: string, at: SyntaxNode) {
    if (!callableWrites?.get(owner)?.[name]?.length) return;
    literalWrites ??= indexBindingWrites(bindingWrites);
    const writes = literalWrites.get(owner)?.get(name)?.get(owner);
    if (!writes) return;
    parameterResets ??= { cursors: new Map(), seen: new Set() };
    const index = partitionPoint(
      parameterResets,
      writes,
      (write) => write.startIndex < at.endIndex,
    );
    const next = writes[index];
    const body = owner.node?.childForFieldName('body');
    if (!next || !directAssignment(next, body?.id)) return;
    const value = assignedValue(next, name, false);
    if (!value) return;
    const saved =
      value.type === 'identifier' &&
      savedReceivers?.get(owner)?.get(canonicalTypeScriptName(value.text));
    if (
      saved &&
      canonicalTypeScriptName(saved.text) === name &&
      saved.endIndex < next.startIndex &&
      (!index || writes[index - 1].endIndex <= saved.startIndex)
    )
      return;
    return rangeOf(next);
  }

  function clearAssignedProperty(
    target: SyntaxNode,
    field: SyntaxNode,
    key: string,
    at: Range,
    straight: Capture,
  ) {
    // Several writes to a key can share the same subsequent parameter reset.
    if (parameterResets) {
      const token = rangeKey(at) + '.' + key;
      if (parameterResets.seen.has(token)) return;
      parameterResets.seen.add(token);
    }
    out.push({
      '@reference.value-ref': { name: '@reference.value-ref', range: at, text: '' },
      '@reference.property-key': syntheticCapture('@reference.property-key', field, key),
      '@reference.property-owner': syntheticCapture(
        '@reference.property-owner',
        target,
        canonicalTypeScriptName(target.text),
      ),
      '@reference.property-owner-clobber': syntheticCapture(
        '@reference.property-owner-clobber',
        target,
        'true',
      ),
      '@reference.property-owner-straight': straight,
    });
  }
  function assignmentOwner(
    node: SyntaxNode,
    scope: LexicalScope,
    name: string,
    keys: ReadonlyMap<string, SyntaxNode>,
    definite: boolean,
  ) {
    const owner = bindingOwner(scope, name, escaped);
    if (!owner) return;
    const body = propertyBody(scope);
    if (!constructed?.get(owner)?.has(name))
      return definite && body === owner && isParameter(owner, name, parameterNames)
        ? owner
        : undefined;
    // A default parameter or nested block can put the declaration below the function.
    if (!receiverFacts || propertyBody(owner) !== body) return;
    // Exclude unrelated registrations even when the assigned callback is unknown.
    rememberOwnedWrite(owner, name, undefined, node.endIndex);
    receiverFacts.opaqueMemberWrites ??= {};
    // The merger visits fields in reverse. A later getter or setter can
    // change a previously copied key before the call returns.
    receiverFacts.opaqueMemberWrites[rangeKey(rangeOf(node))] = definite
      ? (keys.keys().next().value ?? true)
      : true;
    return owner;
  }
  // Resolve lexical owners after collecting declarations. A property
  // store through a local name for Object also changes the built-in.
  function isAmbientObject({ node, scope }: LocatedNode) {
    for (let depth = 0; depth < 8; depth++) {
      if (node.type !== 'identifier')
        return (
          qualifiedHeritageName(node) === 'globalThis.Object' &&
          !bindingOwner(scope, 'globalThis', escaped)
        );
      const name = canonicalTypeScriptName(node.text);
      const owner = bindingOwner(scope, name, escaped);
      if (!owner) return name === 'Object';
      const value = conditionValues?.get(owner)?.get(name);
      if (!value || value.endIndex > node.startIndex) return false;
      node = value;
      scope = owner;
    }
    return false;
  }
  function builtinAssign() {
    if (
      !mayAssign ||
      hasDirectEval ||
      options.returnedCallables?.dynamicScopes ||
      ambientObjectWritten ||
      assignReceivers?.some(isAmbientObject)
    )
      return;
    return (scope: LexicalScope) => !bindingOwner(scope, 'Object', escaped);
  }
  const intactAssign = builtinAssign();
  function assignObject(node: SyntaxNode, scope: LexicalScope, callee: SyntaxNode | undefined) {
    if (!mayAssign || callee?.type !== 'member_expression') return;
    const assignment = namedObjectAssignment(node.childForFieldName('arguments'));
    if (!assignment) return;
    const { target, args } = assignment;
    const shadowed = !intactAssign?.(scope);
    assignedFields ??= new Map();
    const keys = assignedLiteralRegistrations(args, shadowed ? undefined : target, assignedFields);
    if (shadowed || !keys.size || node.parent?.type !== 'expression_statement') return;
    const definite = isDefinitePropertyBody(node.parent.parent, definiteBodies);
    const name = canonicalTypeScriptName(target.text);
    const owner = assignmentOwner(node, scope, name, keys, definite);
    if (!owner) return;
    const updates = callableUpdates(owner);
    const write = rangeOf(node);
    const reset = firstReceiverReset(owner, name, node);
    const straight = syntheticCapture('@reference.property-owner-straight', target, 'standalone');
    for (const [key, field] of keys) {
      const entry = name + '.' + key;
      updates[entry] ??= [];
      const writes = updates[entry];
      if (writes.length) {
        mergedWrites ??= new Set();
        mergedWrites.add(writes);
        assignedFields.set(rangeKey(straight.range), straight);
        const value = field.childForFieldName('value') ?? field;
        if (!assignedFields.get(rangeKey(rangeOf(value))))
          clearAssignedProperty(target, field, key, write, straight);
      }
      if (reset) clearAssignedProperty(target, field, key, reset, straight);
      writes.push(write);
    }
  }

  // Record the instance that the copy reads, even when a later direct
  // construction rebinds the original. A conditional or deferred write
  // cannot participate in a single ordered sequence.
  function finalInstance(scope: LexicalScope, name: string, value: SyntaxNode) {
    const initial = constructed?.get(scope)?.get(name)?.childForFieldName('value');
    if (initial?.type !== 'new_expression') return receiverAliases?.get(scope)?.[name];
    if (initial.endIndex > value.startIndex) return;
    let current = initial;
    if (bindingWrites.length) {
      literalWrites ??= indexBindingWrites(bindingWrites);
      const writes = literalWrites.get(scope)?.get(name);
      if (writes) {
        const sequence = writes.get(propertyBody(scope));
        if (writes.size !== 1 || !sequence) return;
        const recorded = callableWrites?.get(scope)?.[name];
        if (sequence.length !== recorded?.length) return;
        parameterResets ??= { cursors: new Map(), seen: new Set() };
        const end = partitionPoint(
          parameterResets,
          sequence,
          (write) => write.endIndex <= value.startIndex,
        );
        if (end) current = sequence[end - 1];
      }
    }
    const creation = rangeOf(initial);
    instanceAt(scope, name, creation);
    return current === initial ? creation : rangeOf(current);
  }

  function instanceAt(scope: LexicalScope, name: string, at: Range) {
    receiverAliases ??= new Map();
    let names = receiverAliases.get(scope);
    if (!names) {
      names = Object.create(null) as Record<string, Range>;
      receiverAliases.set(scope, names);
    }
    names[name] = at;
  }

  function recordMutableReceiver(node: SyntaxNode, scope: LexicalScope, initial: SyntaxNode) {
    if (!methodWrites || !constructed || node.parent?.childForFieldName('kind')?.type === 'const')
      return;
    const value = receiverExpression(initial);
    if (!value || (value.type !== 'identifier' && !choiceOperator(value))) return;
    const target = node.childForFieldName('name');
    if (target?.type !== 'identifier') return;
    const name = canonicalTypeScriptName(target.text);
    receiverCopyInputs ??= new Map();
    const map = receiverCopyInputs.get(scope) ?? new Map<string, SyntaxNode>();
    if (!map.has(name)) map.set(name, value);
    receiverCopyInputs.set(scope, map);
  }

  function recordReceiverAlias({ node, scope }: LocatedNode, value: SyntaxNode) {
    recordMutableReceiver(node, scope, value);
    if (
      !constructed ||
      !conditionValues ||
      value.type !== 'identifier' ||
      node.childForFieldName('type')
    )
      return;
    const key = node.childForFieldName('name');
    if (key?.type !== 'identifier') return;
    const name = canonicalTypeScriptName(key.text);
    const source = canonicalTypeScriptName(value.text);
    const owner = bindingOwner(scope, source, escaped);
    if (
      !owner ||
      propertyBody(owner) !== propertyBody(scope) ||
      node.parent?.type !== 'lexical_declaration'
    )
      return;
    if (node.parent.childForFieldName('kind')?.type !== 'const' && bindingWrites.length) {
      literalWrites ??= indexBindingWrites(bindingWrites);
      if (literalWrites.get(scope)?.has(name)) return;
    }
    const at = finalInstance(owner, source, value);
    if (at) instanceAt(scope, name, at);
  }

  // A new allocation replaces every member of the previous receiver.
  // Preserve alternatives at the read rather than joining by property name.
  function recordReboundMembers() {
    if (!options.returnedCallables || hasDirectEval || (!assigned?.size && !mutableBindings.size))
      return;
    for (const { name, scope, node, executionScope } of bindingWrites) {
      if (
        node.type !== 'assignment_expression' ||
        node.parent?.type !== 'expression_statement' ||
        scope === module
      )
        continue;
      const value = assignedValue(node, name, false);
      if (value?.type !== 'object' && value?.type !== 'ternary_expression') continue;
      const local = assigned?.get(name)?.get(scope);
      if (local) {
        if (local.writes.at(-1)?.id === node.id) reboundMember(name, scope, local, node, value);
      } else if (
        value.type === 'object' &&
        propertyBody(scope) !== executionScope &&
        mutableBindings.get(name)?.get(scope)?.fresh?.text === 'let'
      )
        activatedReplacement(scope, executionScope, name, node, value);
    }
  }

  function activatedReplacement(
    owner: LexicalScope,
    writer: LexicalScope,
    name: string,
    write: SyntaxNode,
    value: SyntaxNode,
  ) {
    literalWrites ??= indexBindingWrites(bindingWrites);
    const changes = literalWrites.get(owner)?.get(name);
    if (changes?.size !== 1 || changes.get(writer)?.length !== 1) return;
    const call = literalActivation(writer, propertyBody(owner), write);
    const statement = call?.parent;
    const block = statement?.parent;
    if (statement?.type !== 'expression_statement' || block?.type !== 'statement_block') return;
    // Empty blocks need no scope. Check the first enclosing scope that
    // actually owns a binding, including a shadow in an outer block.
    for (let at: SyntaxNode | null = block; at; at = at.parent) {
      const kind = nodeScopeKind(at);
      const read = kind && scopes.get(scopeKey(rangeOf(at), kind));
      if (!read) continue;
      if (bindingOwner(read, name, escaped) === owner)
        publishReboundFields(owner, name, statement, [value]);
      return;
    }
  }

  function reboundMember(
    name: string,
    scope: LexicalScope,
    local: PendingLocal,
    write: SyntaxNode,
    value: SyntaxNode,
  ) {
    if (local.initializer?.type !== 'object' && local.initializer?.type !== 'call_expression')
      return;
    const branch = expressionBranch(write);
    const statement = branch?.statement ?? write.parent;
    if (!statement || statement.parent?.id !== local.declaration.parent?.parent?.id) return;
    const objects = reboundObjects(scope, local, write, value, branch);
    if (objects)
      publishReboundFields(scope, name, statement, objects, branch ? undefined : local.declaration);
  }

  function reboundRead(statement: SyntaxNode, declaration?: SyntaxNode) {
    const next = nextStatement(statement);
    if (declaration && next?.type === 'expression_statement') {
      const write = next.firstNamedChild;
      const dest = write?.childForFieldName('left');
      const other = dest?.childForFieldName('object');
      if (
        write?.type === 'assignment_expression' &&
        dest?.type === 'member_expression' &&
        other?.type === 'identifier' &&
        write.childForFieldName('right')?.type === 'identifier' &&
        priorSpreadSource(statement, declaration, canonicalTypeScriptName(other.text))
      )
        return conditionalMemberUse(nextStatement(next));
    }
    return conditionalMemberUse(next);
  }

  function publishReboundFields(
    scope: LexicalScope,
    name: string,
    statement: SyntaxNode,
    objects: readonly (SyntaxNode | null)[],
    declaration?: SyntaxNode,
  ) {
    const use = reboundRead(statement, declaration);
    const slot = use && literalMemberSlot(use.target, undefined, name);
    if (!slot || !use || use.name === name) return;
    const ranges: Range[] = [];
    for (const object of objects) {
      if (object?.type !== 'object') return;
      const fields = literalBindings(object);
      if (
        !fields ||
        !passiveFields(fields) ||
        [...fields.values()].some((f) => f.type === 'method_definition' && !literalCallable(f))
      )
        return;
      const field = literalCallable(fields.get(slot.key));
      if (field?.type !== 'identifier') return;
      ranges.push(rangeOf(field));
    }
    const at = rangeOf(statement);
    const target = slot.receiver;
    const straight = syntheticCapture('@reference.property-owner-straight', target, 'standalone');
    clearAssignedProperty(target, slot.property, slot.key, at, straight);
    unknownMemberWrite(scope, name + '.' + slot.key, at);
    supplyMemberAlternatives(use, slot, ranges);
  }

  // The other arm can contain a short-circuit assignment. Only a
  // proven fresh receiver makes its truthiness known at the test.
  function otherReboundValue(local: PendingLocal, write: SyntaxNode, statement: SyntaxNode) {
    const right = write.childForFieldName('right');
    if (write.type === 'assignment_expression') return right;
    const operator = logicalWrite(write)?.operator;
    if (
      !operator ||
      local.initializer?.type !== 'object' ||
      priorSpreadSource(statement, local.declaration)?.id !== local.declaration.parent?.id
    )
      return null;
    return operator === '&&=' ? right : local.initializer;
  }

  function reboundObjects(
    scope: LexicalScope,
    local: PendingLocal,
    write: SyntaxNode,
    value: SyntaxNode,
    branch: ReturnType<typeof expressionBranch>,
  ) {
    if (!branch) {
      if (value.type !== 'ternary_expression') return [value];
      if (!stableParameterGuard(scope, value.childForFieldName('condition'))) return;
      return [value.childForFieldName('consequence'), value.childForFieldName('alternative')];
    }
    const guard = stableParameterGuard(scope, branch.statement.childForFieldName('condition'));
    if (!guard || singleBranch(branch.branch)?.id !== write.parent?.id) return;
    const earlier = local.writes.at(-2);
    if (branch.opposite) {
      if (!earlier || singleBranch(branch.opposite)?.firstNamedChild?.id !== earlier.id) return;
      return [otherReboundValue(local, earlier, branch.statement), value];
    }
    const before = priorSpreadSource(branch.statement, local.declaration);
    if (!before) return;
    if (before.id === local.declaration.parent?.id) return [local.initializer, value];
    if (!earlier || before.type !== 'if_statement' || before.childForFieldName('alternative'))
      return;
    const other = stableParameterGuard(scope, before.childForFieldName('condition'));
    if (
      !other ||
      other.name === guard.name ||
      previousWriteStatement(before)?.id !== local.declaration.parent?.id ||
      before.childForFieldName('consequence')?.firstNamedChild?.id !== earlier.id
    )
      return;
    const prior = otherReboundValue(local, earlier, before);
    return prior === local.initializer ? [prior, value] : [local.initializer, prior, value];
  }

  function priorSpreadSource(statement: SyntaxNode, declaration: SyntaxNode, receiver?: string) {
    // Other initializers in the declaration run before the spread or test.
    const binding = declaration.parent;
    const id = declaration.childForFieldName('name');
    if (
      !binding ||
      !id ||
      !inertDeclaration(binding, canonicalTypeScriptName(id.text), undefined, declaration)
    )
      return;
    const prior = priorMemberBinding(statement);
    if (!prior || prior.statement.id === binding.id)
      return receiver ? undefined : previousWriteStatement(statement);
    const spread = prior.value.type === 'identifier' ? priorMemberBinding(prior.statement) : prior;
    if (spread?.value.type !== 'object' || spread.value.namedChildCount !== 1) return;
    if (receiver && receiver !== prior.name && receiver !== spread.name) return;
    const field = spread.value.firstNamedChild;
    if (field?.type !== 'spread_element' || field.firstNamedChild?.text !== id.text) return;
    if (prior !== spread && prior.value.text !== spread.name) return;
    return previousWriteStatement(spread.statement);
  }

  function prepareMemberWrites() {
    recordReboundMembers();
    if (pendingWrites)
      for (const [owner, members] of pendingWrites) invalidatePendingWrites(owner, members);
    // Calls, copies and explicit writes were gathered in separate passes.
    // The destination search expects the same source order as a single pass.
    if (mergedWrites)
      for (const writes of mergedWrites)
        writes.sort((a, b) => a.startLine - b.startLine || a.startCol - b.startCol);
  }

  function mergeAssignedFields() {
    if (!assignedFields?.size) return;
    if (!callableAliases) callableAliases = { copies: new Map(), registrations: assignedFields };
    else for (const [key, value] of assignedFields) callableAliases.registrations.set(key, value);
  }

  function returnedGetterSource(
    result: SyntaxNode,
    scope: LexicalScope,
    root: SyntaxNode,
    statement: SyntaxNode,
    key: string,
  ) {
    if (result.type === 'this') return { target: root };
    if (result.type === 'object') return { target: result };
    if (result.type !== 'identifier') return;
    const target = stableBinding(result, scope)?.value;
    if (target?.type !== 'object') return;
    const initial = literalDeclaration(target);
    if (!initial) return;
    if (nextStatement(initial)?.id === statement.id) return { target };
    const write = accessorWrites?.get(key)?.get(rangeKey(rangeOf(target)));
    const prior = write && nextGetterWrite(initial, write, scope);
    if (prior && nextStatement(prior)?.id === statement.id) return { target, write };
  }

  function chainedGetterCall(
    factory: SyntaxNode,
    call: SyntaxNode,
    scope: LexicalScope,
    key: string,
  ) {
    if (
      !receiverFacts ||
      hasDirectEval ||
      factory.childForFieldName('arguments')?.namedChildCount !== 0
    )
      return;
    const member = factory.childForFieldName('function');
    const receiver = member?.childForFieldName('object');
    if (member?.type !== 'member_expression' || receiver?.type !== 'identifier') return;
    const root = stableBinding(receiver, scope)?.value;
    if (root?.type !== 'object') return;
    const statement = literalDeclaration(root);
    if (!statement || !followsCallSite(statement, call)) return;
    const name = writtenKey(member, scope);
    const setup = name && getterFactory(root, name);
    if (!setup || (setup.member && writtenKey(setup.member, scope) !== key)) return;
    const source = returnedGetterSource(setup.result, scope, root, statement, key);
    if (!source) return;
    const pair = getterPair(source.target, (node) => accessorKey(node, scope) === key);
    if (!pair) return;
    // The method is invoked on the original object. The callback belongs
    // to the subsequent read, never to the getter declaration itself.
    receiverFacts.nestedLiterals ??= {};
    receiverFacts.nestedLiterals[rangeKey(rangeOf(factory))] = rangeOf(root);
    receiverFacts.changedLiteralCalls ??= {};
    receiverFacts.changedLiteralCalls[rangeKey(rangeOf(call))] = null;
    if ((setup.member || source.write) && (!pair.setter || !emptySetter(pair.setter))) return;
    const value = getterExpression(pair.getter);
    if (value) getterReturn(pair.getter, value, scope, call, key, true);
  }

  function blockAccessorCall(
    callee: SyntaxNode | undefined,
    call: SyntaxNode,
    scope: LexicalScope,
  ) {
    if (
      !receiverFacts ||
      (callee?.type !== 'member_expression' && callee?.type !== 'subscript_expression')
    )
      return;
    const key = writtenKey(callee, scope);
    if (!key) return;
    const receivers = accessorWrites?.get(key);
    const receiver = unwrapWriteTarget(callee.childForFieldName('object'));
    if (receiver?.type === 'call_expression') return chainedGetterCall(receiver, call, scope, key);
    if (receiver?.type !== 'identifier') return;
    const binding = stableBinding(receiver, scope);
    const owner = accessorOwner(binding, key, accessorKeys);
    if (!owner || !binding) return;
    // An alias of an accessor cannot borrow a same-named callback from an
    // unrelated object, even if the getter result is unknown.
    receiverFacts.changedLiteralCalls ??= {};
    const write = receivers?.get(owner);
    const repeated = !write && receivers?.has(owner);
    receiverFacts.changedLiteralCalls[rangeKey(rangeOf(call))] = repeated
      ? null
      : (adjacentGetterCall(call, scope, binding, key, write) ?? null);
  }

  function resolveCall({ node, scope }: LocatedNode) {
    const fn = node.childForFieldName('function');
    if (importedNamespaces) captureNamespaceResult(node, scope, fn, importedNamespaces);
    const callee = propertyValueNode(fn ?? undefined);
    if (overwritten?.size) recordChangedReceiver(callee, node, scope);
    if (receiverCopies) recordCopyEscape(node, scope, callee);
    captureImmediateMember(callee, scope, node);
    assignObject(node, scope, callee);
    const body = replaced && scope.node?.type === 'class_static_block' && scope.parent;
    const replacedMember =
      body && replaced?.get(body)?.has(staticWriteKey(callee ?? null, scope, body) ?? '');
    if (
      captureCommonJsMembers(callee, scope) ||
      replacedMember ||
      callee?.type === 'subscript_expression' ||
      callsDeclaredFunction(callee, scope)
    ) {
      indexedCalls ??= new Map();
      indexedCalls.set(rangeKey(rangeOf(node)), computedMethod(callee, node, scope));
    }
    aliases?.use(node, scope, fn, escaped);
    const declarator = declarationByValue.get(node.id)?.node ?? wrappedCalls?.get(node.id);
    const globalName = declarator && registrationGlobal(fn);
    if (globalName) {
      if (!bindingOwner(scope, globalName, escaped)) recordRegistration(node, declarator);
    }
    const loader = fn?.type === 'identifier' ? fn.text : undefined;
    const requireCall =
      loader === 'require' ||
      (loader?.includes('\\') && canonicalTypeScriptName(loader) === 'require');
    if (
      requireCall ||
      fn?.type === 'import' ||
      (fn?.type === 'meta_property' && deferredImportCall(node))
    )
      resolveLoader(node, scope, loader ?? 'import');
  }
  if (argumentConstants) {
    for (const { scope, name, node } of bindingWrites) {
      const owners = argumentConstants.get(name);
      const entry = owners?.get(scope);
      if (!entry) continue;
      // A let initialized with a primitive keeps its widened type across like writes.
      if (
        entry.widened &&
        node.type === 'assignment_expression' &&
        node.childForFieldName('left')?.type === 'identifier' &&
        primitiveInitializerType(node.childForFieldName('right')) === entry.widened
      )
        continue;
      if (entry.mutableBoolean && !entry.copied) {
        entry.writes ??= [];
        entry.writes.push(node);
      } else entry.invalid = true;
    }
  }
  // Preserve the same qualified callee as a declaration initializer. Only
  // a write accepted by assignmentWindows can acquire a result binding.
  function recordNamespaceWrite(
    write: SyntaxNode,
    callee: SyntaxNode,
    scope: LexicalScope,
    names: ReadonlySet<string>,
  ) {
    if (!assigned?.size) return;
    const name = write.childForFieldName('left');
    if (name?.type !== 'identifier' || !assigned.has(canonicalTypeScriptName(name.text))) return;
    const object = callee.childForFieldName('object');
    if (!object) return;
    const receiver =
      object.type === 'identifier'
        ? canonicalTypeScriptName(object.text)
        : qualifiedHeritageName(object);
    if (!receiver) return;
    const root = object.type === 'identifier' ? receiver : receiver.split('.', 1)[0];
    if (!names.has(root) || bindingOwner(scope, root, escaped) !== module) return;
    const anchor = nodeToCapture('@type-binding.alias', write);
    localAssignmentEvidence.namespaceCalls ??= new Map();
    localAssignmentEvidence.namespaceCalls.set(rangeKey(anchor.range), {
      '@type-binding.alias': anchor,
      '@type-binding.name': nodeToCapture('@type-binding.name', name),
      '@type-binding.type': nodeToCapture('@type-binding.type', callee),
      '@type-binding.untyped': syntheticCapture('@type-binding.untyped', callee, ''),
    });
  }

  function captureNamespaceResult(
    node: SyntaxNode,
    scope: LexicalScope,
    fn: SyntaxNode | null,
    names: ReadonlySet<string>,
  ) {
    const facts = options.returnedCallables;
    if (
      !facts ||
      (fn?.type !== 'member_expression' &&
        !(fn?.type === 'subscript_expression' && fn.childForFieldName('index')?.type === 'string'))
    )
      return;
    const parent = node.parent;
    if (
      parent?.type === 'assignment_expression' &&
      node.childForFieldName('arguments')?.type === 'arguments'
    )
      return recordNamespaceWrite(parent, fn, scope, names);
    const receiver = fn.childForFieldName('object');
    if (receiver?.type !== 'identifier') return;
    const name = canonicalTypeScriptName(receiver.text);
    if (!names.has(name) || node.childForFieldName('arguments')?.type !== 'arguments') return;
    const use = factoryResultUse(node);
    if (!use || bindingOwner(scope, name, escaped) !== module) return;
    facts.calls ??= {};
    facts.calls[rangeKey(rangeOf(node))] = use;
  }

  function recordConstructor({ node, scope, receiverOnly }: IndexedConstructor) {
    // Keep a changed receiver's callable assignments. A separate use of
    // the same value as a constructor still needs its class identity.
    if (receiverOnly && overwritten?.get(scope)?.has(receiverOnly)) return;
    const alias = node.type === 'variable_declarator';
    const callee = unwrapLiteral(node.childForFieldName(alias ? 'value' : 'constructor'));
    const selected = computedMethod(callee, node, scope);
    if (!selected?.path || !callee) return;
    const { path } = selected;
    const key = rangeKey(rangeOf(node));
    if (alias && indexedCalls?.has(key)) return;
    indexedCalls ??= new Map();
    indexedCalls.set(key, selected);
    if (!alias && node.parent?.type === 'parenthesized_expression')
      indexedCalls.set(rangeKey(rangeOf(outerParenthesizedExpression(node))), selected);
    if (!alias || !receiverFacts) return;
    const name = node.childForFieldName('name');
    if (!name) return;
    receiverFacts.valueAliases ??= {};
    receiverFacts.valueAliases[key] = path;
    out.push({
      '@type-binding.member-alias': nodeToCapture('@type-binding.member-alias', node),
      '@type-binding.name': nodeToCapture('@type-binding.name', name),
      '@type-binding.type': syntheticCapture('@type-binding.type', callee, path),
    });
  }
  if (computedConstructors)
    for (const candidate of computedConstructors) recordConstructor(candidate);
  for (const call of calls) {
    if (call.node.type !== 'call_expression') continue;
    if (trackGeneratorValues && !hasDirectEval) recordGeneratorValue(call);
    if (argumentConstants || hasTemplates) recordLiteralArgument(call);
    resolveCall(call);
  }

  // The compiler erases ambient declarations. A local require implementation
  // or a write still blocks a loader call emitted under CommonJS or Preserve.
  function shadowedAssignmentLoader() {
    if (ambientLoaderWritten || writtenModuleBindings?.has('require')) return true;
    const owner = bindingOwner(module, 'require', escaped);
    if (!owner) return false;
    let erased = false;
    for (const claim of owner.claims) {
      if (canonicalTypeScriptName(claim.name) !== 'require') continue;
      const at = root.descendantForPosition({
        row: claim.range.startLine - 1,
        column: claim.range.startCol,
      });
      if (claim.purpose !== 'type' && !at.closest(['ambient_declaration'])) return true;
      erased = true;
    }
    return !erased;
  }

  function resolveEqualsImports() {
    if (!equalsImports.length) return;
    const shadowed = shadowedAssignmentLoader();
    for (const { node, scope } of equalsImports) {
      const clause = node.namedChildren.find((child) => child.type === 'import_require_clause');
      const name = clause?.namedChildren.find((child) => child.type === 'identifier');
      const source = clause?.childForFieldName('source');
      const typeOnly = node.children.some((child) => child.type === 'type');
      if (scope.kind !== 'Module' || !name || source?.type !== 'string') continue;
      const specifier = literalModuleSpecifier(source);
      if (specifier === undefined) continue;
      const start = out.length;
      emit(node, source, specifier, 'namespace', scope, name, undefined, undefined, typeOnly);
      publishExportedAssignment(out, node);
      const aliases = namespaceForwards?.get(canonicalTypeScriptName(name.text));
      if (aliases) out.push(...forwardedAssignmentMatches(aliases, specifier, typeOnly));
      if (shadowed && !typeOnly) markNodeLoader(out, start, node);
    }
  }
  resolveEqualsImports();

  function resolveTimerImports() {
    if (!timerImports) return;
    // A CommonJS import can appear below a function containing the call.
    // Resolve only after both static and verified require imports have been collected.
    for (const { node, scope } of calls) {
      const declaration = declarationByValue.get(node.id)?.node;
      if (!declaration) continue;
      const fn = node.childForFieldName('function');
      const member = fn?.type === 'member_expression';
      const local = member ? fn.childForFieldName('object') : fn;
      if (local?.type !== 'identifier') continue;
      const localName = canonicalTypeScriptName(local.text);
      const records = timerImports.get(localName);
      if (!records) continue;
      if (
        member &&
        !nodeTimerFunctions.has(
          canonicalTypeScriptName(fn.childForFieldName('property')?.text ?? ''),
        )
      )
        continue;
      const owner = bindingOwner(scope, localName, escaped);
      if (
        records.some(
          (record) =>
            record.scope === owner &&
            record.namespace === member &&
            (record.availableAt === undefined || node.startIndex >= record.availableAt),
        )
      ) {
        recordRegistration(node, declaration);
      }
    }
  }
  resolveTimerImports();
  // Writes invalidate an imported handle's module proof, including a var loader
  // that shares a name with a function declaration. Ordinary locals retain their
  // type and callable-value inference; an assignment does not erase that evidence.
  // Compare identifier values, but keep the declaration's spelling on its
  // blocked claim so forwarding can reject the original local handle.
  function importSpellings(scope: LexicalScope) {
    const locals = new Map<string, string>();
    for (const claim of scope.claims) {
      if (claim.kind === 'import' && claim.purpose !== 'type')
        locals.set(canonicalTypeScriptName(claim.name), claim.name);
    }
    return locals;
  }
  function invalidateWrittenImports() {
    const importNames = new Map<LexicalScope, Map<string, string>>();
    for (const { node, scope, name } of bindingWrites) {
      let locals = importNames.get(scope);
      if (!locals) {
        locals = importSpellings(scope);
        importNames.set(scope, locals);
      }
      const imported = locals.get(name);
      if (!imported) continue;
      const loopBody =
        node.type === 'for_in_statement'
          ? node.childForFieldName('body')?.startPosition
          : undefined;
      scope.claims.push({
        name: imported,
        range: rangeOf(node),
        kind: 'blocked',
        purpose: 'value',
        availableFrom: loopBody
          ? { startLine: loopBody.row + 1, startCol: loopBody.column }
          : atEnd(node),
      });
    }
  }

  function invalidateConditionalImports() {
    for (const { node, scope } of declarations) {
      if (!conditionalVar(node, scope)) continue;
      const end = atEnd(node);
      const names = new Set(boundNames(node.childForFieldName('name')).map((name) => name.text));
      for (let i = 0; i < scope.claims.length; i++) {
        const claim = scope.claims[i];
        if (
          claim.kind === 'import' &&
          names.has(claim.name) &&
          claim.availableFrom?.startLine === end.startLine &&
          claim.availableFrom.startCol === end.startCol
        ) {
          scope.claims[i] = { ...claim, kind: 'blocked' };
        }
      }
    }
  }

  // Forwarding exports require a stable handle as well as a genuine loader.
  // Keep the original import facts for calls before a write; remove forwarding
  // proof only for each written handle, preserving unchanged destructured siblings.
  function blockUnstableForwarding() {
    for (const { node, scope } of declarations) {
      const value = node.childForFieldName('value');
      const blockedNames = value && validRequireCalls.get(value.id);
      if (!blockedNames) continue;
      const names = new Set(boundNames(node.childForFieldName('name')).map((name) => name.text));
      for (const claim of scope.claims) {
        if (claim.kind === 'blocked' && names.has(claim.name)) blockedNames.add(claim.name);
      }
    }
  }
  invalidateWrittenImports();
  invalidateConditionalImports();
  blockUnstableForwarding();
  let promiseShadows: Map<number, Set<string>> | undefined;
  function finalizeClaims(scope: LexicalScope) {
    // `var x;` creates ownership but performs no store. A same-scope parameter,
    // function, or initialized declaration already owns that binding's value.
    const valueNames = new Set(
      scope.claims
        .filter(
          (claim) =>
            !uninitializedVarClaims.has(claim) &&
            claim.kind !== 'blocked' &&
            claim.purpose !== 'type',
        )
        .map((claim) => claim.name),
    );
    const claims = scope.claims.filter(
      (claim) => !uninitializedVarClaims.has(claim) || !valueNames.has(claim.name),
    );
    const merged = namespaceNames?.get(scope);
    if (merged) mergeNamespaceClaims(claims, merged);
    for (const claim of claims) {
      if (claim.purpose === 'value' || !scope.node) continue;
      const name = canonicalTypeScriptName(claim.name);
      if (name !== 'Promise' && name !== 'PromiseLike') continue;
      promiseShadows ??= new Map();
      const names = promiseShadows.get(scope.node.id) ?? new Set<string>();
      names.add(name);
      promiseShadows.set(scope.node.id, names);
    }
    return claims;
  }
  function staticKey(key: SyntaxNode | null) {
    return key?.type === 'property_identifier' || key?.type === 'private_property_identifier'
      ? canonicalTypeScriptName(key.text)
      : methodPropertyName(key, filePath);
  }
  function blockStaticMember(body: LexicalScope, key: string | null, write?: Range) {
    if (!receiverFacts) return;
    receiverFacts.staticMemberBlockers ??= [];
    receiverFacts.staticMemberBlockers.push({
      scope: makeScopeId({ filePath, range: body.anchor.range, kind: 'Class' }),
      key,
      write,
    });
  }
  function recordStaticMember(node: SyntaxNode, scope: LexicalScope) {
    const field = node.type === 'computed_property_name';
    const body = field ? scope : scope.parent;
    if (!receiverFacts || body?.kind !== 'Class') return;
    const key = field ? node : node.childForFieldName('name');
    const getter = !field && hasMethodModifier(node, 'get');
    if (key?.type !== 'computed_property_name' && !getter) return;
    const name = staticKey(key) ?? declaredSymbolKey(key);
    if (name === undefined || getter) blockStaticMember(body, name ?? null);
  }
  // Use the same write and overload checks on the wrapper and its argument.
  function recordReturnedName(
    scope: LexicalScope,
    value: SyntaxNode,
    key: string,
    facts: ReturnedCallables,
  ) {
    const name = canonicalTypeScriptName(value.text);
    const owner = bindingOwner(scope, name, escaped);
    if (!owner || (owner === scope && isParameter(scope, name, parameterNames))) return;
    if (changedFactories?.get(owner)?.has(name)) {
      literalWrites ??= indexBindingWrites(bindingWrites);
      if (literalWrites.get(owner)?.has(name)) return;
    }
    if (owner === module && !hasPrivateModuleScope()) return;
    facts.returnedNames ??= {};
    facts.returnedNames[key] = { name, at: rangeOf(value) };
  }

  function recordForwardedFunction(scope: LexicalScope) {
    const facts = options.returnedCallables;
    if (scope.kind !== 'Function' || !facts || hasDirectEval || facts.dynamicScopes) return;
    if (!forwarded && !trackWrappers && (!mayExport || scope.parent !== module)) return;
    const fn = scope.node;
    if (!fn || !scope.parent) return;
    const declaration = fn.type === 'function_declaration' ? fn : constFunctionBinding(fn);
    const name = declaration?.childForFieldName('name');
    if (name?.type !== 'identifier') return;
    const spelling = canonicalTypeScriptName(name.text);
    const key = rangeKey(scope.anchor.range);
    const signatures = signatureKeys?.get(key);
    if (!stableFactory(scope.parent, spelling, signatures)) return;
    if (argumentNames?.has(spelling)) {
      stableArguments ??= {};
      stableArguments[key] = true;
    }
    const value = wrapperResult(fn);
    if (!value) return;
    if (value.type === 'identifier') recordReturnedName(scope, value, key, facts);
    const slot = forwardedParameter(fn, value);
    if (slot === undefined) return;
    moduleIdentity ||= scope.parent === module && slot === 0;
    forwardedParameters ??= {};
    forwardedParameters[key] = slot;
    if (signatures) for (const signature of signatures) forwardedParameters[signature] = slot;
  }

  // JSDoc templates and syntax type parameters introduce no constructor values.
  function hasTypeOnlyParameters(node?: SyntaxNode) {
    if (!node) return false;
    return (
      (hasTypeParameters && !!node.childForFieldName('type_parameters')) ||
      !!options.documentedTemplates?.get(node.id)?.parameters
    );
  }

  // A synchronous immediate call can read its parent's bindings in
  // source order. Arguments and captured writes have their own ordering.
  function deferredActivation(scope: LexicalScope) {
    if (scope.kind !== 'Function' || scope.node?.type === 'class_static_block') return false;
    const args = synchronousInvocation(scope.node)?.childForFieldName('arguments');
    if (args?.namedChildCount !== 0) return true;
    if (!callableWrites) return false;
    let remaining = MAX_TESTS_PER_RECEIVER;
    for (let owner: LexicalScope | undefined = scope; owner; owner = owner.parent) {
      if (--remaining < 0 || callableWrites.has(owner)) return true;
    }
    return false;
  }

  function finishScope(scope: LexicalScope) {
    if (
      conditionValues &&
      scope.parent &&
      (scope.node?.type === 'function_declaration' ||
        scope.node?.type === 'generator_function_declaration')
    )
      recordConditionValue(scope.parent, scope.node, scope.node);
    recordForwardedFunction(scope);
    const claims = finalizeClaims(scope);
    const selfName =
      scope.node?.type === 'class' ? scope.node.childForFieldName('name')?.text : undefined;
    const staticInitializer = scope.node && staticInitializers?.has(scope.node.id);
    const staticMethod =
      hasStatics &&
      STATIC_METHOD_FORMS.has(scope.node?.type) &&
      hasMethodModifier(scope.node, 'static');
    if (staticMethod) recordStaticMember(scope.node, scope);
    out[scope.matchIndex] = {
      ...out[scope.matchIndex],
      ...(staticInitializer && {
        '@receiver-owner.this': { ...scope.anchor, name: '@receiver-owner.this', text: '' },
      }),
      ...(scope.node?.type === 'method_definition' && scope.parent?.kind === 'Object'
        ? { '@receiver-owner.super': { ...scope.anchor, name: '@receiver-owner.super', text: '' } }
        : {}),
      '@scope.name-claims': {
        ...scope.anchor,
        name: '@scope.name-claims',
        text: JSON.stringify(claims),
      },
      '@scope.lookup-policy': {
        ...scope.anchor,
        name: '@scope.lookup-policy',
        text: JSON.stringify({
          // An assignment can update a binding, but cannot declare a local.
          nameClaimsComplete: true,
          allowImplicitReceiver: false,
          callableWrites: callableWrites?.get(scope),
          callableReceiverAliases: receiverAliases?.get(scope),
          callableMemberInvocation: memberInvocations?.get(scope),
          ...(hasTypeOnlyParameters(scope.node) && { typeParametersAreTypeOnly: true }),
          ...(deferredActivation(scope) && { deferParentActivation: true }),
          ...(staticInitializer || scope.node?.type === 'class_static_block' || staticMethod
            ? { ownsClassStaticReceiver: true }
            : {}),
          ...(scope.kind === 'Class' && {
            skipFromChildren: true,
            visibleNamesFromChildren: selfName ? [selfName] : undefined,
          }),
        }),
      },
    };
  }
  function wrapperTarget(node: SyntaxNode, scope: LexicalScope) {
    if (node.type === 'identifier') return stableValue(node, scope);
    const method = wrappers?.get(node.id);
    if (!method) return;
    if (method.type !== 'identifier' && method.type !== 'shorthand_property_identifier')
      return method;
    const target = stableValue(method, scope);
    if (!target || signatureKeys?.has(rangeKey(rangeOf(target)))) return;
    // A typed local copy can replace the implementation's public signature.
    const declaration =
      target.type === 'function_declaration' ? target : constFunctionBinding(target);
    const name = declaration?.childForFieldName('name');
    if (name && canonicalTypeScriptName(name.text) === canonicalTypeScriptName(method.text))
      return target;
  }
  // A method or input annotation can narrow the callable reaching the consumer.
  function preservedArity(target: SyntaxNode) {
    if (target.childForFieldName('return_type') || hasDeclaredType?.(target)) return;
    const parameters = target.childForFieldName('parameters');
    if (!parameters) return 1;
    const generics = target.childForFieldName('type_parameters');
    const names =
      generics &&
      new Set(generics.namedChildren.map((param) => param.childForFieldName('name')?.text));
    let count = 0;
    for (const parameter of parameters.namedChildren) {
      if (parameter.isExtra) continue;
      const type = parameter.childForFieldName('type')?.firstNamedChild;
      if (type && !names?.has(type.text)) return;
      count++;
    }
    return count;
  }
  function recordMemberResult(
    call: SyntaxNode,
    name: SyntaxNode | undefined,
    slot: number | ScopeId,
  ) {
    const facts =
      typeof slot === 'number' ? stableArguments && forwarded : options.returnedCallables;
    if (!facts) return;
    const site = rangeKey(rangeOf(call));
    // A direct default expression has a call site, but no saved local.
    if (name) {
      facts.calls ??= {};
      facts.calls[site] = rangeKey(rangeOf(name));
    }
    if (typeof slot === 'string') {
      facts.memberFactories ??= {};
      facts.memberFactories[site] = slot;
      return;
    }
    forwardedMembers ??= {};
    forwardedMembers[site] = slot;
  }
  // Only the forwarded input owns the binding. Sibling callback bodies
  // still need their own caller, including when the wrapper invokes them.
  let detached: Map<string, SyntaxNode> | undefined;
  function separateCallbacks(
    name: SyntaxNode | undefined,
    args: SyntaxNode[],
    selected?: SyntaxNode,
  ) {
    if (!name) return;
    let split = false;
    for (const arg of args) {
      if (arg === selected || !callbackArgument(arg)) continue;
      split = true;
      detached ??= new Map();
      detached.set(rangeKey(rangeOf(arg)), arg);
    }
    if (split && (!selected || !callbackArgument(selected))) {
      registrationHandles ??= new Map();
      registrationHandles.set(name.parent.startIndex, rangeKey(rangeOf(name)));
    }
  }
  function wrapperInput(fn: SyntaxNode) {
    const result = wrapperResult(fn);
    if (!result) return;
    if (result.type === 'generator_function' || callbackArgument(result)) return result;
    return forwardedParameter(fn, result);
  }
  function recordClosure(
    call: SyntaxNode,
    name: SyntaxNode | undefined,
    args: SyntaxNode[],
    target: SyntaxNode,
    closure: SyntaxNode,
  ) {
    // Generators suspend the body. A parameter initializer can replace an input
    // before the first call. Neither proves the arguments execute together.
    if (
      closure.type === 'generator_function' ||
      closure
        .childForFieldName('parameters')
        ?.namedChildren.some((p) => p.type === 'assignment_pattern' || p.childForFieldName('value'))
    )
      separateCallbacks(name, args);
    // A literal field and its implementation have distinct declarations.
    // Use the exact implementation only if the indexed return belongs to it.
    if (
      !name ||
      !returned ||
      call.type !== 'call_expression' ||
      target.childForFieldName('return_type') ||
      hasDeclaredType?.(target)
    )
      return;
    const range = rangeOf(target);
    if (returned[rangeKey(rangeOf(closure))] === rangeKey(range))
      recordMemberResult(call, name, makeScopeId({ filePath, range, kind: 'Function' }));
  }
  function selectForwardedCallbacks() {
    if (!wrapperInputs || !conditionValues) return;
    // Check a wrapper body once, including when its result is unknown.
    const slots = new Map<SyntaxNode, ReturnType<typeof wrapperInput>>();
    const arities = wrappers && new Map<number, number | undefined>();
    function inputFor(target: SyntaxNode) {
      if (!slots.has(target)) {
        slots.set(target, wrapperInput(target));
        arities?.set(target.id, preservedArity(target));
      }
      return slots.get(target);
    }
    for (const { node, scope, name, args } of wrapperInputs) {
      const target = wrapperTarget(node, scope);
      if (!target) continue;
      const slot = inputFor(target);
      if (typeof slot === 'object') {
        recordClosure(node, name, args, target, slot);
        continue;
      }
      if (slot === undefined || !args[slot]) continue;
      if (node.type === 'call_expression' && arities?.get(target.id) !== args.length) continue;
      separateCallbacks(name, args, args[slot]);
      if (node.type === 'call_expression' && args[slot].type === 'identifier')
        recordMemberResult(node, name, slot);
    }
  }
  function finalizeWrappers() {
    selectForwardedCallbacks();
    const facts = options.returnedCallables;
    if (
      facts &&
      (moduleIdentity ||
        (forwarded && (forwardedParameters || forwardedMembers) && stableArguments))
    )
      facts.identityReturns = {
        parameters: forwardedParameters ?? {},
        targets: stableArguments ?? {},
        members: forwardedMembers,
      };
    if (registrationHandles || detached)
      omitRegistrationFunctions(root, registrationHandles, out, cachedTree, detached);
  }
  prepareMemberWrites();
  for (const scope of scopes.values()) finishScope(scope);
  // The getter can name a hoisted function, including in either branch.
  // Wait until finishScope has registered all of those declarations.
  if (accessorKeys) {
    for (const { node, scope } of calls) {
      if (node.type !== 'call_expression') continue;
      blockAccessorCall(
        propertyValueNode(node.childForFieldName('function') ?? undefined),
        node,
        scope,
      );
    }
  }
  // A conditional key may preserve a truthy function. Only now have all
  // hoisted declarations been recorded for the logical assignment test.
  indexAlternatives?.forEach(recordIndexChoice);
  // Hoisted declarations and writes are now known for the operands and adjacent tests.
  comparisons?.forEach(compareInitializer);
  optionalStores?.forEach(optionalMemberStore);
  guardedLoops?.forEach(({ scope, writes }) => {
    if (writes.guard && stableParameterGuard(scope, writes.guard))
      publishMemberStores(writes, true);
  });
  if (assigned?.size) bindAssignedResults(assigned, out, localAssignmentEvidence);
  // A hoisted function can run before its declaration. Only a complete
  // set of local reads puts a lower bound on when its body can execute.
  function unreadLocalDeclaration(scope: LexicalScope, owner: LexicalScope) {
    const parent = scope.parent;
    if (hasDirectEval || !parent || !scope.node) return false;
    // A non-simple parameter list gives the body its own lexical scope.
    if (parent !== owner && parent.node?.id !== owner.node?.childForFieldName('body')?.id)
      return false;
    const declaration =
      scope.node.type === 'function_declaration' ? scope.node : constFunctionBinding(scope.node);
    const id = declaration?.childForFieldName('name');
    const name = id && canonicalTypeScriptName(id.text);
    return !!name && setterReads.has(name) && bindingOwner(parent, name, escaped) === parent;
  }
  // Discarding an iterator never runs the generator. A stored iterator,
  // an escape or an unknown call can still execute its body.
  function activeSetterReads(fn: SyntaxNode | undefined, use: FunctionUse) {
    if (!fn || !generatorFunction(fn)) return use.reads;
    return use.reads.filter((read) => closureActivation(fn, read) !== null);
  }
  function literalReads(scope: LexicalScope, owner: LexicalScope) {
    if (!trackClosureReads || !scope.parent || functionOwner(scope.parent) !== owner) return;
    const known = firstReads?.get(scope);
    if (known) return known;
    const use = closureUses(scope);
    let at = !use && unreadLocalDeclaration(scope, owner) ? Infinity : 0;
    const reads = use && !use.escaped ? activeSetterReads(scope.node, use) : undefined;
    if (reads) {
      at = Infinity;
      for (const read of reads) at = Math.min(at, read.startIndex);
    }
    const extra = use?.otherBodies;
    const inputs =
      use && extra && use.reads.length + extra.length <= 8 ? use.reads.concat(extra) : reads;
    const result = { at, reads, inputs };
    firstReads ??= new Map();
    firstReads.set(scope, result);
    return result;
  }

  // A direct store with identifier operands cannot suspend before the
  // assignment. Generator bodies still need a verified first next().
  function synchronousMemberStore(access: SyntaxNode) {
    if (
      access.type !== 'assignment_expression' ||
      access.childForFieldName('right')?.type !== 'identifier'
    )
      return false;
    const member = access.childForFieldName('left');
    return (
      member?.type === 'member_expression' &&
      member.childForFieldName('object')?.type === 'identifier'
    );
  }

  function storedCallback(value: SyntaxNode, scope: LexicalScope) {
    if (!replacements || hasDirectEval) return;
    const binding = stableBinding(value, scope);
    if (binding?.owner !== scope || !binding.read || binding.readScope !== scope) return;
    if (!replacements.get(binding.name)?.has(scope)) return;
    // Follow aliases at the point of each read. A deferred write has no
    // known activation here, so callbackValue will decline to select it.
    literalWrites ??= indexBindingWrites(bindingWrites);
    return callbackSource(scope, binding.name, binding.read);
  }

  // A multi-statement helper can prepare a callback in a local variable.
  // Replay the store only when the value at the read also names the same
  // binding outside the helper. Otherwise the old field is no longer known.
  function preparedStore(access: SyntaxNode, scope: LexicalScope, owner: LexicalScope) {
    if (!synchronousMemberStore(access)) return false;
    const right = access.childForFieldName('right');
    const value = right && storedCallback(right, scope);
    if (!value) return false;
    const name = canonicalTypeScriptName(value.text);
    const binding = bindingOwner(scope, name, escaped);
    return !!binding && binding === bindingOwner(owner, name, escaped);
  }

  function immediateLiteralCall(
    fn: SyntaxNode,
    scope: LexicalScope,
    owner: LexicalScope,
    access: SyntaxNode,
    read: SyntaxNode,
  ) {
    if (
      (generatorFunction(fn) || fn.firstChild?.type === 'async') &&
      !synchronousMemberStore(access)
    )
      return;
    // Replay a single immediate operation. A counted store also has a
    // known execution order, but only when its enclosing helper is called.
    if (access.type === 'call_expression') access = invocationSite(access);
    const body = fn.childForFieldName('body');
    const counted = access.parent && countedStores?.get(access.parent.id);
    const soleStore = counted?.taken && counted.owner === body?.id && body?.namedChildCount === 1;
    if (
      !soleStore &&
      body?.id !== access.id &&
      (!body ||
        access.parent?.parent?.id !== body.id ||
        (body.namedChildCount !== 1 && !preparedStore(access, scope, owner)))
    )
      return;
    const call = closureActivation(fn, read);
    // The verified call can retain grouping parentheses around the invocation.
    if (!call || call.type === 'await_expression' || !definitelyInvoked(call, owner)) return;
    if (soleStore) return call;
    if (access.type === 'variable_declarator') return invocationStatement(access) && call;
    return singleClosureCall(fn, access, call, owner) ?? undefined;
  }

  function literalActivation(
    scope: LexicalScope,
    owner: LexicalScope,
    access: SyntaxNode,
    repeated?: SyntaxNode[],
  ) {
    const reads = literalReads(scope, owner)?.reads;
    if (!scope.node || !reads?.length || (reads.length !== 1 && !repeated)) return;
    const first = immediateLiteralCall(scope.node, scope, owner, access, reads[0]);
    if (!first || !repeated) return first;
    for (let i = 1; i < reads.length; i++) {
      const call = immediateLiteralCall(scope.node, scope, owner, access, reads[i]);
      if (!call) return;
      repeated.push(call);
    }
    return first;
  }

  // Only decide after reads from all scopes have been seen. An unread
  // callback cannot mutate the outer literal. Keep its ordinary RHS use.
  function omitInactiveSetters() {
    if (!setters || hasDirectEval || options.returnedCallables?.dynamicScopes) return;
    let skipped: Set<number> | undefined;
    for (const { owner, name, direct, write } of setters) {
      if (bindingOwner(owner, name, escaped) !== owner) continue;
      // Alias analysis of an invoked function cannot establish which
      // field of an escaped container its consumer might have used.
      if (soleFunctionUse(owner, name) || !synchronousMemberStore(write)) {
        if (direct && !canInvokeSetter(owner, name, direct)) omitRegistration(write);
        continue;
      }
      omitRegistration(write);
      const receiver = write.childForFieldName('left')?.childForFieldName('object');
      if (!receiver) continue;
      skipped ??= new Set();
      skipped.add(receiver.id);
    }
    if (!skipped) return;
    aliasWrites = aliasWrites?.filter(({ read }) => !read || !skipped.has(read.id));
    literalUses = literalUses?.filter(({ node }) => !skipped.has(node.id));
  }
  omitInactiveSetters();
  const literalReceivers: LiteralReceivers<LexicalScope> = {
    filePath,
    changedMethods: importedChanges,
    omitRegistration,
    stableParameterGuard,
    storedCallback,
    argumentSource(scope, right, selected) {
      if (selected && selected.id !== right.id) registerSelectedMember(right, right, selected);
      const read = selected ?? right;
      return {
        inScope: makeScopeId({ filePath, range: scope.anchor.range, kind: scope.kind }),
        name: canonicalTypeScriptName(read.text),
        atRange: rangeOf(read),
      };
    },
    uses: literalUses,
    returned: options.returnedCallables,
    bodyOf: functionOwner,
    builtinAssign: intactAssign,
    firstLiteralRead: (scope, owner) => literalReads(scope, owner)?.at ?? 0,
    argumentReads: (scope, owner) => literalReads(scope, owner)?.inputs,
    literalActivation,
    stableBinding,
    writtenKey,
    indexedCalls,
    originalLiteral,
    indexedWriteKey,
    names: literals,
    wrappers,
    defaultWrapper,
  };
  let callableAliases =
    hasBind || literals || (valueAliases && aliasWrites)
      ? localCallableAliases(
          declarations,
          (scope, name) => bindingOwner(scope, name, escaped),
          aliasWrites,
          !prototypeWrite,
          receiverFacts,
          literalReceivers,
          hasDeclaredType,
        )
      : undefined;
  mergeAssignedFields();
  finalizeWrappers();
  markDynamicReceiverUses(declarations, writes, calls, out, escaped, parameterNames, {
    erased,
    changedMethods: literalReceivers.changedMethods,
    receiverCopies,
    receiverCopy: narrowReceiverCopy,
  });
  function canInvokeSetter(owner: LexicalScope, name: string, fn: SyntaxNode) {
    const use = closureReads(owner, name, 0);
    if (!use) return false;
    return use.escaped || activeSetterReads(fn, use).length > 0;
  }
  if (uncertainCopies) {
    callableAliases ??= { copies: new Map(), registrations: new Map() };
    for (const key of uncertainCopies) callableAliases.copies.set(key, null);
  }
  return {
    validRequireCalls,
    writtenModuleBindings,
    wrapperWrites,
    parameterRedeclarations,
    opaqueParameterWrites,
    varRedeclarations,
    promiseShadows,
    selectCallable: conditionValues?.size || selectedMemberValues ? conditionFacts : undefined,
    callableAliases,
    indexedCalls,
    commonJsCalls: options.returnedCallables?.commonJsCalls,
  };
}

/** A computed key runs outside the initializer. Reuse an arrow or object's
 * existing scope, preserving declaration ownership and avoiding equal ranges.
 * Nested classes and ordinary functions introduce their own receivers. */
function fieldReceiverScope(text: string, hasStatics: boolean, out: CaptureMatch[]) {
  if (!hasStatics && !text.includes('class')) return;
  const earlier = text.includes('this') ? new Set<number>() : undefined;
  return (field: SyntaxNode) => {
    const isStatic = hasStatics && isStaticField(field);
    const raw = field.childForFieldName('value');
    const value = isStatic ? unwrapWriteTarget(raw) : raw;
    if (!value) return;
    const binding = !isStatic && earlier && instanceFieldReceiver(field, value, earlier);
    if (isStatic) {
      if (value.type === 'arrow_function' || value.type === 'object') return value.id;
      if (nodeScopeKind(value)) return;
    } else if (value.type !== 'call_expression') return;
    out.push({
      '@scope.block': syntheticCapture('@scope.block', value, ''),
      '@receiver-owner.this': syntheticCapture('@receiver-owner.this', value, ''),
      '@scope.lookup-policy': syntheticCapture(
        '@scope.lookup-policy',
        value,
        isStatic
          ? '{"ownsClassStaticReceiver":true,"allowImplicitReceiver":false}'
          : '{"allowImplicitReceiver":false,"deferParentActivation":true}',
      ),
    });
    if (binding) out.push(binding);
  };
}
