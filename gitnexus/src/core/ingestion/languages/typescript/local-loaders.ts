/** Lexical names and statically named loaders shared by TS, JS, and Vue scripts. */
import {
  getLanguageFromFilename,
  makeScopeId,
  partitionPoint,
  SupportedLanguages,
  type Capture,
  type CaptureMatch,
  type NameClaim,
  type Range,
  type ScopeId,
  type ScopeKind,
  type TypeRef,
} from 'gitnexus-shared';
import { parseJsConstOperands } from './js-const-operands.js';
import {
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
  booleanAssignments,
  branchEffect,
  containsNode,
  crossesLoopWrite,
  expressionBranch,
  firstWriteIndex,
  independentTest,
  latestWrite,
  logicalChain,
  logicalWrite,
  loopPaths,
  nestedPaths,
  priorArgument,
  reachesUse,
  receiverAssignmentKind,
  terminatesBranch,
  unwrapWriteTarget,
} from './write-paths.js';
import {
  canonicalTypeScriptName,
  canonicalTypeSpelling,
  isValueIdentifier,
  constAssertionOperand,
  isArrayElementIndex,
  literalMethodName,
  methodPropertyName,
  unwrapLiteral,
  numericType,
  primitiveInitializerType,
  signedNumericLiteral,
  SIMPLE_IDENT_RE,
  qualifiedHeritageName,
  staticGetterKey,
} from './identifiers.js';
import { symbolKeyOf } from './index-values.js';
import {
  addImportClaim,
  dynamicImportAllowsCode,
  literalModuleSpecifier,
  forwardedAssignmentMatches,
  forwardedImportMatches,
  publishExportedAssignment,
} from './import-decomposer.js';
import type { GenericResults, Input as GenericInput } from './generic-results.js';
import {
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
import { isDefinitePropertyBody, propertyValueNode } from './property-assignment-loop.js';
import { hasMethodModifier, isClassField, isStaticField } from './callable-fields.js';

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

/** Binding patterns, not arbitrary descendants: object keys and default RHSs do not bind. */
export function boundNames(node: SyntaxNode | null): SyntaxNode[] {
  return assignmentTargets(node);
}

function assignmentTargets(
  node: SyntaxNode | null,
  kind: 'binding' | 'write' = 'binding',
  members?: SyntaxNode[],
): SyntaxNode[] {
  const names: SyntaxNode[] = [];
  const pending = [node];
  while (pending.length) {
    const next = pending.pop();
    const current = kind === 'write' && next ? unwrapWriteTarget(next) : next;
    if (!current) continue;
    switch (current.type) {
      case 'member_expression':
      case 'subscript_expression':
        members?.push(current);
        break;
      case 'identifier':
      case 'undefined': // Both grammars use this node for a parameter named undefined.
      case 'type_identifier':
      case 'shorthand_property_identifier_pattern':
        names.push(current);
        break;
      case 'required_parameter':
      case 'optional_parameter':
        pending.push(current.childForFieldName('pattern'));
        break;
      case 'pair_pattern':
        pending.push(current.childForFieldName('value'));
        break;
      case 'assignment_pattern':
      case 'object_assignment_pattern':
        pending.push(current.childForFieldName('left'));
        break;
      case 'rest_pattern':
        pending.push(current.namedChildren.find((child) => !child.isExtra) ?? null);
        break;
      case 'object_pattern':
      case 'array_pattern':
      case 'formal_parameters': {
        const children = current.namedChildren;
        for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
        break;
      }
    }
  }
  return names;
}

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
  return (
    node.type === 'class_static_block' ||
    node.type === 'catch_clause' ||
    node.type === 'switch_body' ||
    (node.type === 'for_in_statement' &&
      ['let', 'const', 'using', 'await'].includes(node.childForFieldName('kind')?.text ?? '')) ||
    (node.type === 'for_statement' &&
      node.childForFieldName('initializer')?.type === 'lexical_declaration')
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
  return alias && { ...alias, name, lookupScope: scope };
}

type GuardVisitor = (
  name: string,
  anchor: SyntaxNode,
  guard: Guard,
  origin?: ReturnType<typeof guardAlias>,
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
  if (op === 'in' && negate && right.type === 'identifier') {
    const key = methodPropertyName(left);
    if (key !== undefined)
      emit(canonicalTypeScriptName(right.text), left, { test: { kind: 'presence', key }, negate });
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
      readUnionGuard(value, alias.scope, filePath, negate, undefined, (name, anchor, guard) =>
        emit(name, anchor, guard, alias),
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
): { type: SyntaxNode; scope: LexicalScope; constructor: boolean } | null | undefined {
  const source = receiverWrite(use, writes, guard);
  if (source === null) return null;
  if (!source) return;
  const region = 'arms' in guard ? guard : undefined;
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
  if (rhs?.type !== 'identifier') return;
  return assignedIdentifierType(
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
  return null;
}

function assignedIdentifierType(
  rhs: SyntaxNode,
  lookup: LexicalScope,
  kind: 'iteration' | 'assignment',
  writesByOwner: ReturnType<typeof indexBindingWrites>,
  escapedNames: ReadonlyMap<LexicalScope, ReadonlySet<string>>,
  isDeclaredArm: (type: SyntaxNode, at: LexicalScope) => boolean,
  aliases?: GuardAliases,
) {
  const name = canonicalTypeScriptName(rhs.text);
  const owner = bindingOwner(lookup, name, escapedNames);
  if (!owner || writesByOwner.get(owner)?.has(name)) return undefined;
  let type = bindingAnnotation(owner, name);
  const value = !type && kind === 'assignment' ? aliases?.get(owner)?.get(name)?.node : undefined;
  if (value?.type === 'new_expression') return assignedConstruction(value, owner, isDeclaredArm);
  if (kind === 'iteration') {
    if (type?.type !== 'array_type') return undefined;
    type = type.firstNamedChild ?? undefined;
  }
  if (type?.type === 'type_identifier' && isDeclaredArm(type, owner))
    return { type, scope: owner, constructor: false };
  return undefined;
}

type GuardDeclarations = {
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
  fact: NonNullable<ReturnType<typeof assignedReceiverType>>,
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
      lookupPosition: rangeOf(fact.type),
      source: 'assignment-inferred',
    };
    if (snapshot && tested && input.guarded) {
      const test: Guard['test'] = { kind: 'instanceof', type: input.guarded };
      if (tested !== true) test.whenPresent = tested;
      recordGuardedUse(snapshot, node, test);
    }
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
      '@type.lookup-scope': syntheticCapture('@type.lookup-scope', receiver, lookupScope),
    },
  );
}

function guardAnnotation(annotation: SyntaxNode | undefined, unions: Map<number, boolean>) {
  if (annotation?.type !== 'union_type') return annotation?.type === 'type_identifier';
  let supported = unions.get(annotation.id);
  if (supported === undefined) {
    supported = !!namedUnion(annotation, false, 'skip');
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
  unions: Map<number, boolean>,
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
  return name.includes('.') || guardAnnotation(bindingAnnotation(owner, name), unions);
}

/** Imported aliases need the excluded constructor through link time.
 * Keep the use-site shadowing and write cutoff shared with other guards. */
function excludedConstructor(
  guard: InstanceofGuard,
  filePath: string,
  checks: GuardChecks,
  owner: LexicalScope,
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
        lookupPosition: rangeOf(type),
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

// A terminating branch cannot change the selected field on the continuing
// path. The next write to either the receiver or the field still cuts it off.
function guardedWriteBranch(
  guard: InstanceofGuard,
  cutoff: number,
  direct: readonly SyntaxNode[],
  fields?: readonly SyntaxNode[],
) {
  const from = guard.branchStart ?? guard.type.endIndex;
  const root = direct[firstWriteIndex(direct, from)];
  const field = fields?.[firstWriteIndex(fields, from)];
  const write = !root || (field && field.startIndex < root.startIndex) ? field : root;
  const path = write && expressionBranch(write);
  // A write in the condition or a loop can invalidate even an earlier use.
  if (path?.statement.startIndex !== cutoff) return;
  let end = receiverCutoff(guard, direct, fields, path.branch.endIndex);
  const { opposite } = path;
  if (opposite && end <= cutoff)
    end = receiverCutoff({ ...guard, consequence: opposite }, direct, fields, opposite.startIndex);
  const effect = branchEffect(path);
  const terminal = effect === 'prior' && !terminatesBranch(opposite ?? null);
  const directField = write === field && !guard.alternative && !guard.deferred;
  const cleared = directField && effect === 'conditional' ? clearedPropertyValue(write) : undefined;
  return { ...path, write, terminal, end, cleared, definite: directField && effect === 'written' };
}

function retainsGuard(use: SyntaxNode, path: NonNullable<ReturnType<typeof guardedWriteBranch>>) {
  if (use.startIndex < path.write.startIndex) return true;
  if (use.startIndex >= path.end) return false;
  if (path.opposite && containsNode(path.opposite, use)) return true;
  return path.terminal && use.startIndex >= path.statement.endIndex;
}

// Clearing a property on only one arm can leave the tested instance as
// the only possible target of an optional call. The declaration and the
// caller's strict-null mode decide that after all modules are linked.
function guardedAfterClear(
  { node, receiver, snapshot }: InstanceofGuard['uses'][number],
  path: NonNullable<ReturnType<typeof guardedWriteBranch>>,
) {
  if (
    !snapshot ||
    receiver.type !== 'member_expression' ||
    node.startIndex < path.statement.endIndex ||
    node.startIndex >= path.end
  )
    return;
  if (path.definite && path.write.parent) {
    recordClearedField(path.write.parent, receiver, node, snapshot);
    return;
  }
  if (path.cleared && node.childForFieldName('optional_chain')) return path.cleared;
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
  if (!owner || !guardApplicability(guard, owner, writesByOwner, checks.unions, escapedNames))
    return;
  let { deferred } = guard;
  let remaining: string | undefined;
  if (!deferred && guard.alternative) {
    remaining = remainingGuardTypes(guard, owner, escapedNames, checks);
    deferred = excludedConstructor(guard, filePath, checks, owner);
    if (!deferred && !remaining) return;
  }
  const functionScope = functionOwner(scope);
  const bindingWrites = writesByOwner.get(owner)?.get(root);
  const propertyWrites = dot < 0 ? undefined : writesByOwner.get(owner)?.get(name);
  if (guard.aliased && (bindingWrites || propertyWrites)) return;
  const directWrites = bindingWrites?.get(functionScope) ?? [];
  const fields = propertyWrites?.get(functionScope);
  const cutoff = receiverCutoff(guard, directWrites, fields);
  const branch =
    dot >= 0 &&
    cutoff < guard.consequence.endIndex &&
    guardedWriteBranch(guard, cutoff, directWrites, fields);
  const guarded = {
    type,
    scope: guard.alternative ? owner : scope,
    constructor: !guard.alternative,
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
    if (use.node.startIndex < cutoff || (branch && retainsGuard(use.node, branch)))
      return applyGuard(use);
    const present = branch && guardedAfterClear(use, branch);
    if (present) return emitNarrowedUse(filePath, out, use, guarded, remaining, present);
    applyWrite(use);
  }
  function applyWrite(use: InstanceofGuard['uses'][number]) {
    // The underlying parameter or constructor region owns assignments.
    // Several deferred predicates can apply to a single source expression.
    if (guard.primitive && use.argument) use.argument.beforeWrite = guard.primitive;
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
  if (execution === fn) return direct ?? [];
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

function inertDeclaration(statement: SyntaxNode, source: string): boolean {
  const kind = statement.childForFieldName('kind')?.type;
  if (kind !== 'let' && kind !== 'const') return false;
  return statement.namedChildren.every((item) => {
    if (item.isExtra) return true;
    const name = item.childForFieldName('name');
    if (name?.type !== 'identifier' || canonicalTypeScriptName(name.text) === source) return false;
    const value = item.childForFieldName('value');
    return !value || ['string', 'number', 'true', 'false', 'null'].includes(value.type);
  });
}

/** Stop at the first executable statement. A missing proof is distinct from
 * reaching the block's start, where the enclosing if may guard this write. */
function priorSourceTest(statement: SyntaxNode, source: string) {
  let remaining = MAX_TESTS_PER_RECEIVER;
  for (let prior = statement.previousNamedSibling; prior; prior = prior.previousNamedSibling) {
    if (--remaining < 0) return;
    if (prior.isExtra) continue;
    if (prior.type !== 'lexical_declaration') return prior;
    remaining -= prior.namedChildCount;
    if (remaining < 0) return;
    if (!inertDeclaration(prior, source)) return prior;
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
        rawName: canonicalTypeScriptName(fact.type.text),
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
  const arms = namedUnion(annotation, false, argument ? undefined : 'skip');
  let argumentType: string[] | undefined;
  if (!arms && argument) {
    argumentType =
      annotation.type === 'type_identifier'
        ? [canonicalTypeScriptName(annotation.text)]
        : namedUnion(annotation, true);
  }
  const receiverArms = arms ?? (argumentType && namedUnion(annotation, false, 'skip'));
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

/** A const can copy a required primitive field of an inline parameter.
 * Resolve the object at the initializer, even if the comparison occurs under a shadow. */
function scalarPropertyCopy(alias: GuardAlias | undefined, use: SyntaxNode) {
  if (!alias || alias.key || alias.node.endIndex > use.startIndex) return;
  const member = alias.node;
  if (member.type !== 'member_expression') return;
  const path = genericArgumentName(member);
  if (!path) return;
  const [root, key] = path.split('.');
  const owner = bindingOwner(alias.scope, root);
  if (!owner || owner !== functionOwner(alias.scope)) return;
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
    return scalarAnnotation(property.childForFieldName('type')?.lastNamedChild);
  }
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

function nextStatement(node: SyntaxNode) {
  let next = node.nextNamedSibling;
  while (next?.isExtra) next = next.nextNamedSibling;
  return next;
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
          (name, type, guard, origin) => {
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
      registerGuardAlias(aliases, scope, pattern, receiver);
    if (pattern?.type === 'identifier' && receiver?.type === 'identifier')
      recordSnapshot(node, scope, receiver, pattern);
  }
  function recordSnapshot(
    node: SyntaxNode,
    scope: LexicalScope,
    receiver: SyntaxNode,
    pattern: SyntaxNode,
  ) {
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
    if (!facts || !receiver || !byName.size || !guardedCall(node)) return;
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
        { parameters, classes },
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
    if (out[index]['@declaration.var-owner'] && scope.node?.type === 'class_static_block') {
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
  }: {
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
    return !!key && owners.get(owner)?.has(key);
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
  if (!sources.size && !erased && !changedMethods) return;
  const affected = new Set<string>();
  for (const { node, scope } of calls)
    if (needsOwner(node, scope)) affected.add(rangeKey(rangeOf(node)));
  if (!affected.size) return;
  for (let i = 0; i < out.length; i++) {
    const match = out[i];
    const call = match['@reference.call.member'];
    const receiver = match['@reference.receiver'];
    if (call && receiver && affected.has(rangeKey(call.range)))
      out[i] = {
        ...match,
        '@reference.property-owner': { ...receiver, name: '@reference.property-owner', text: '' },
      };
  }
}

function plainResultOwner(node: SyntaxNode | null | undefined) {
  return (
    node?.type === 'class_declaration' &&
    !node.namedChildren.some(
      (child) => child.type === 'class_heritage' || child.type === 'decorator',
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
  const value = unwrapLiteral(body.firstNamedChild.firstNamedChild);
  if (value?.type !== 'yield_expression' || !value.children.some((c) => c.type === '*')) return;
  const id = emptyInvocation(value.firstNamedChild);
  if (id?.type === 'identifier') return canonicalTypeScriptName(id.text);
}

function yieldedConstructor(statement: SyntaxNode) {
  const value = unwrapLiteral(statement.namedChildren.find((n) => !n.isExtra) ?? null);
  if (statement.type === 'return_statement') return methodConstruction(value ?? undefined);
  if (
    statement.type !== 'expression_statement' ||
    value?.type !== 'yield_expression' ||
    value.children.some((c) => c.type === '*')
  )
    return;
  const created = unwrapLiteral(value.namedChildren.find((node) => !node.isExtra) ?? null);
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

function methodConstructor(method: SyntaxNode) {
  const direct = singleReturnExpression(method);
  if (direct) return methodConstruction(direct);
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
 * Inherited contracts, decorators and wrappers need additional evidence. */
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
    !plainResultOwner(method.parent?.parent) ||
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
  const hasStatics = root.hasError || text.includes('static');
  const hasTypeParameters = root.hasError || text.includes('<');
  let aliasWrites: AliasWrite<LexicalScope>[] | undefined;
  let literalUses: LiteralUse<LexicalScope>[] | undefined;
  let literals: Set<string> | undefined;
  let prototypeWrite = false;
  let nestedWrites: Set<number> | undefined;
  let hasPropertyWrites = false;
  let constructed: Map<LexicalScope, Map<string, number>> | undefined;
  let callableWrites: Map<LexicalScope, Record<string, Range[]>> | undefined;
  let uncertainCopies: string[] | undefined;
  const setterReads = new Map<string, Set<LexicalScope> | undefined>();
  let setters: Map<string, Map<LexicalScope, SyntaxNode>> | undefined;

  // Include calls before a hoisted declaration and reads from earlier closures.
  // Only assigned functions can supply a wrapper result through a variable.
  let hasAssignedFunctions = false;
  function indexLocalFunction(capture: CaptureMatch) {
    const body = capture['@declaration.function']?.range;
    const key = capture['@declaration.name'];
    if (!body || !key) return;
    const { endLine, endCol } = key.range;
    if (endLine < body.startLine || (endLine === body.startLine && endCol <= body.startCol))
      hasAssignedFunctions = true;
    else if (capture['@declaration.is-exported']?.text === 'true') return;
    setterReads.set(canonicalTypeScriptName(key.text), undefined);
  }
  function recordSetterRead(scope: LexicalScope, node: SyntaxNode, name: string) {
    const parent = parentById.get(node.id);
    if (
      (parent?.type === 'variable_declarator' || parent?.type === 'function_declaration') &&
      parent.childForFieldName('name')?.id === node.id
    )
      return;
    const reads = setterReads.get(name);
    if (reads) reads.add(scope);
    else setterReads.set(name, new Set([scope]));
  }
  function recordSetter(scope: LexicalScope, write: SyntaxNode) {
    const fn = scope.node;
    const owner = scope.parent;
    if (!fn || (owner?.kind !== 'Function' && owner?.kind !== 'Block')) return;
    const writer =
      fn.type === 'function_declaration' && owner.kind === 'Function'
        ? fn
        : constFunctionBinding(fn);
    const key = writer?.childForFieldName('name');
    if (key?.type !== 'identifier' || write.type !== 'assignment_expression') return;
    // A writer with its own calls still needs local property dispatch.
    const body = fn.childForFieldName('body');
    if (
      body?.id !== write.id &&
      (body?.namedChildCount !== 1 || write.parent?.parent?.id !== body.id)
    )
      return;
    const name = canonicalTypeScriptName(key.text);
    const value = write.childForFieldName('right');
    if (!value || !setterReads.has(name)) return;
    setters ??= new Map();
    const owners = setters.get(name) ?? new Map<LexicalScope, SyntaxNode>();
    owners.set(owner, value);
    setters.set(name, owners);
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

  const recordAliasWrite = (
    target: SyntaxNode | null | undefined,
    scope: LexicalScope,
    at: number,
    write?: SyntaxNode,
  ) => {
    if (!target || (!hasBind && !literals)) return;
    if (target.type === 'member_expression' || target.type === 'subscript_expression') {
      if (
        target.childForFieldName('property')?.text === 'prototype' &&
        target.childForFieldName('object')?.text === 'Function'
      )
        prototypeWrite = true;
      target = target.childForFieldName('object');
    }
    if (target?.type !== 'identifier' && target?.type !== 'shorthand_property_identifier') return;
    const name = canonicalTypeScriptName(target.text);
    if (hasBind || literals?.has(name)) {
      aliasWrites ??= [];
      aliasWrites.push({
        name,
        scope,
        at,
        write,
        installed: write ? undefined : installSource(target),
        read: target,
      });
      if (write && scope.kind === 'Object' && scope.node) {
        nestedWrites ??= new Set();
        nestedWrites.add(scope.node.id);
      }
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
  let methodWrites: (LocatedNode & { receiver: SyntaxNode; member?: SyntaxNode })[] | undefined;
  function rememberMethodWrite(
    node: SyntaxNode,
    scope: LexicalScope,
    receiver: SyntaxNode | null | undefined,
    member?: SyntaxNode,
  ) {
    if (!computedCalls || receiver?.type !== 'identifier') return;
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
  function uncertainMemberSource(owner: LexicalScope, name: string, node: SyntaxNode) {
    const body = propertyBody(owner).node;
    const id = body?.type === 'program' ? body.id : body?.childForFieldName('body')?.id;
    if (!directAssignment(node, id)) return true;
    // An inline function has its own source range. Its synthetic qualified
    // name points at the overwritten member and would seed a stale copy.
    const value = unwrapWriteTarget(node.childForFieldName('right'));
    return value && FUNCTION_TYPES.has(value.type) && isParameter(owner, name, parameterNames);
  }

  // A saved method observes its value at the read, before later assignments.
  function recordQualifiedWrite(
    node: SyntaxNode,
    scope: LexicalScope,
    raw: SyntaxNode,
    resolved?: string,
  ) {
    if (node.parent?.type !== 'expression_statement') return;
    const target = raw.type === 'parenthesized_expression' ? unwrapWriteTarget(raw) : raw;
    if (!target) return;
    const member = target.type === 'member_expression' || target.type === 'subscript_expression';
    if (!constructed && !member) return;
    const receiver = unwrapWriteTarget(target.childForFieldName('object') ?? target);
    if (receiver?.type !== 'identifier') return;
    const name = canonicalTypeScriptName(receiver.text);
    const local = constructed?.get(scope)?.get(name) === node.parent.parent?.id;
    const owner = member ? (copiedParameter(scope, receiver) ?? scope) : scope;
    let key = name;
    if (member) {
      const property = target.childForFieldName('property') ?? target.childForFieldName('index');
      const method = resolved ?? staticKey(property);
      if (!property || !method || method.includes('.')) return;
      key += '.' + method;
      if (!local && uncertainMemberSource(owner, name, node)) uncertainCopy(property);
    } else if (!local || !newExprConstructorName(node.childForFieldName('right'))) return;
    const updates = callableUpdates(owner);
    updates[key] ??= [];
    updates[key].push(rangeOf(node));
  }
  function recordMemberWrites(node: SyntaxNode, scope: LexicalScope) {
    if (narrowing && guardedMembers)
      narrowing.writes.push({ node, scope, names: memberWrites.slice() });
    for (const member of memberWrites) {
      const receiver = unwrapWriteTarget(member.childForFieldName('object'));
      rememberMethodWrite(node, scope, receiver, member);
      if (hasBind || literals) recordAliasWrite(receiver, scope, node.startIndex, node);
    }
    memberWrites.length = 0;
  }
  let pendingKeys: (LocatedNode & { write: { key: string | null } })[] | undefined;
  function recordIndexedWrite(target: SyntaxNode | null, scope: LexicalScope, wrapped = false) {
    if (!receiverFacts || !target) return;
    const index = target.childForFieldName('index');
    const key = staticKey(index ?? target.childForFieldName('property'));
    if (!wrapped && key !== undefined) return;
    const receiver = unwrapWriteTarget(target.childForFieldName('object'));
    if (receiver?.type !== 'identifier') return;
    const write = {
      scope: makeScopeId({ filePath, range: scope.anchor.range, kind: scope.kind }),
      key: key ?? null,
      write: rangeOf(target),
      receiver: canonicalTypeScriptName(receiver.text),
    };
    receiverFacts.staticMemberBlockers ??= [];
    receiverFacts.staticMemberBlockers.push(write);
    // Resolve const keys after all lexical declarations and writes are known.
    if (index?.type === 'identifier') {
      pendingKeys ??= [];
      pendingKeys.push({ node: target, scope, write });
    }
  }
  function recordDeletion(node: SyntaxNode, scope: LexicalScope) {
    if (node.childForFieldName('operator')?.type !== 'delete') return;
    const member = node.childForFieldName('argument');
    recordIndexedWrite(unwrapWriteTarget(member), scope, true);
    // Only an immediate property access changes the declared flow type.
    if (narrowing && guardedMembers && member?.type === 'member_expression')
      narrowing.writes.push({ node, scope, names: [member] });
  }
  function resolveIndexedWrites() {
    if (!pendingKeys || !conditionValues?.size) return;
    for (const { node, scope, write } of pendingKeys) {
      write.key = writtenKey(node, scope) ?? null;
      const index = node.childForFieldName('index');
      const assignment = node.parent;
      if (!index || !write.key || assignment?.type !== 'assignment_expression') continue;
      tested ??= new Map();
      tested.set(index.id, scope);
      recordQualifiedWrite(assignment, scope, node, write.key);
    }
  }
  const recordWrite = (node: SyntaxNode, scope: LexicalScope, target: SyntaxNode | null) => {
    if (target?.type === 'subscript_expression') recordIndexedWrite(target, scope);
    if (target?.type === 'parenthesized_expression')
      recordIndexedWrite(unwrapWriteTarget(target), scope, true);
    if (target && node.type === 'assignment_expression') recordQualifiedWrite(node, scope, target);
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
      computedCalls || hasBind || literals || (narrowing && guardedMembers)
        ? memberWrites
        : undefined,
    );
    if (memberWrites.length) recordMemberWrites(node, scope);
    if (!write) return;
    writes.push(write);
    narrowing?.writes.push(write);
  };
  const uninitializedVarClaims = new Set<NameClaim>();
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
  function indexResultCandidate(i: number) {
    const match = out[i];
    if (trackWrappers && match['@declaration.function'] && match['@declaration.graph-position']) {
      const key = rangeKey(match['@declaration.graph-position'].range);
      const signature = rangeKey(match['@declaration.function'].range);
      signatureKeys ??= new Map();
      const prior = signatureKeys.get(key);
      if (prior) prior.push(signature);
      else signatureKeys.set(key, [signature]);
    }
    const method = match['@declaration.method']?.declaration;
    if (method?.untypedReturnKind === 'unknown' && !method.returnType) untypedMethods.push(i);
    if (
      factories &&
      match['@declaration.function'] &&
      !match['@declaration.return-type'] &&
      !match['@declaration.overload-signature']
    )
      factories.push(i);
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
    if (allocation === 'const' || allocation === 'let') {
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
  let computedConstructors: LocatedNode[] | undefined;
  const indexedAliases =
    receiverFacts && text.includes('[') && text.includes('new') ? new Set<string>() : undefined;
  function indexComputedUse(match: CaptureMatch) {
    if (match['@computed.constructor']) computedConstructors ??= [];
    if (
      indexedAliases &&
      match['@reference.call.constructor'] &&
      !match['@reference.qualified-name']
    ) {
      const name = match['@reference.name']?.text;
      if (name) indexedAliases.add(canonicalTypeScriptName(name));
    }
    computedCalls ||= !!match['@computed.key'] || !!computedConstructors || !!indexedAliases?.size;
  }
  function indexInitialCaptures() {
    const scopeTags = Object.entries(SCOPE_TAGS);
    for (let i = 0; i < out.length; i++) {
      indexComputedUse(out[i]);
      indexResultCandidate(i);
      indexLocalFunction(out[i]);
      if (out[i]['@reference.property-owner'] && out[i]['@reference.value-ref'])
        hasPropertyWrites = true;
      indexObjectBinding(i);
      if (out[i]['@type.declared-this']) {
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
  const trackSetters = hasPropertyWrites && setterReads.size > 0;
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
    if (hasStatics && isClassField(node) && isStaticField(node)) {
      const initializer = staticFieldReceiver(node, out);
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
      literalUses.push({ receiver: literal.node.id, node, method: owner.node });
    } else if (
      literals &&
      literal &&
      owner.node?.type === 'function_declaration' &&
      node.parent?.type === 'member_expression'
    ) {
      literalUses ??= [];
      literalUses.push({ declaration: literal, node, method: owner.node });
    }
  }

  function recordLiteralUse(node: SyntaxNode, current: LexicalScope) {
    if (node.type === 'this' || node.type === 'super') return recordReceiverUse(node, current);
    if (!isValueIdentifier(node) && node.type !== 'shorthand_property_identifier') return;
    const name = canonicalTypeScriptName(node.text);
    const uses = iterationSources?.get(name);
    if (uses) recordIterationUse(uses, node, current);
    if (trackSetters && setterReads.has(name)) recordSetterRead(current, node, name);
    if (!literals?.has(name)) return;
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
    if (
      hasPropertyWrites &&
      !isVar &&
      name?.type === 'identifier' &&
      node.childForFieldName('value')?.type === 'new_expression' &&
      anchor.parent
    ) {
      constructed ??= new Map();
      const locals = constructed.get(owner) ?? new Map<string, number>();
      locals.set(canonicalTypeScriptName(name.text), anchor.parent.id);
      constructed.set(owner, locals);
    }
    captureScriptScope?.(node, valueAliases);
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
    const kind = node.childForFieldName('kind')?.text;
    const pattern = node.childForFieldName('left');
    const owner = kind === 'var' ? functionOwner(current, parameterBodies) : current;
    if (kind === 'var') add(owner, pattern ?? node, undeclaredByVar(owner, boundNames(pattern)));
    else if (kind) add(owner, pattern ?? node, boundNames(pattern));
    if (kind === undefined || kind === 'var') recordWrite(node, owner, pattern);
  }

  function recordNode(node: SyntaxNode, current: LexicalScope, parent: LexicalScope) {
    if (FUNCTION_TYPES.has(node.type)) return registerFunction(node, current, parent);
    switch (node.type) {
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
      case 'computed_property_name': {
        const field = node.parent;
        if (field?.type === 'pair_pattern') return recordParameterExpression(node, current);
        if (field && isClassField(field) && isStaticField(field)) recordStaticMember(node, current);
        return;
      }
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
        computedConstructors?.push({ node, scope: current });
        return;
      case 'call_expression':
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
      if ((hasBind || computedCalls) && node.type === 'call_expression')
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
  function rememberImportedValue(kind: string, name: string, match: CaptureMatch) {
    if (namespaceForwards && kind === 'namespace' && !match['@import.data'])
      out.push(...forwardedImportMatches([match], namespaceForwards));
    if (match['@import.type-only']) return;
    if (options.returnedCallables && kind === 'namespace') {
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
    const fn = body.node;
    return (
      (fn?.type === 'arrow_function' || fn?.type === 'function_expression') &&
      body.parent &&
      propertyBody(body.parent) === owner &&
      immediateInvocation(fn) &&
      !fn.children.some((part) => part.type === 'async')
    );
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
    uncertainCopies ??= [];
    uncertainCopies.push(rangeKey(rangeOf(target)));
  }

  function callableUpdates(scope: LexicalScope): Record<string, Range[]> {
    callableWrites ??= new Map();
    const names = callableWrites.get(scope) ?? Object.create(null);
    callableWrites.set(scope, names);
    return names;
  }

  function variableBranch(node: SyntaxNode) {
    if (node.type !== 'variable_declarator') return;
    const statement = node.parent;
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
    const branch = variableBranch(node);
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
    if (!owner) return;
    const write = { node, scope: owner, name: canonical, executionScope: propertyBody(scope) };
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
      const receiver = out[i]['@type.declared-this'];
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
      node.hasError ||
      node.childForFieldName('return_type') ||
      node.childForFieldName('type_parameters') ||
      hasDeclaredType?.(node)
    )
      return;
    if (generatorFunction(node)) {
      const producer = generators?.get(owner)?.get(canonicalTypeScriptName(name.text));
      const result = producer?.scope === scope ? producer.result : singleYieldConstructor(node);
      return result ?? delegatedConstructor(scope, node);
    }
    if (node.children.some((child) => child.type === 'async')) return;
    const body = node.childForFieldName('body');
    return methodConstruction(
      body && body.type !== 'statement_block' ? body : singleReturnExpression(node),
    );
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

  function resolveMethodResults() {
    if (!localClasses.size && !importedConstructors?.size) return;
    const constructors = new Map<SyntaxNode, ReturnType<typeof localResultClass>>();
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
      if (!constructors.has(target)) constructors.set(target, localResultClass(target, typed));
      if (!validConstruction(target, constructors.get(target), result.created, scope)) return;
      recordConstructorResult(out, filePath, scope.node, name, owner, getter, slot);
      recordFactory(scope, owner, name);
      return origin;
    }
    const infer = (i: number, tag: '@declaration.method' | '@declaration.function') => {
      const method = out[i][tag];
      const scope = scopes.get(scopeKey(method.range, 'Function'));
      if (!scope?.node) return;
      const result: FactoryResult | undefined =
        tag === '@declaration.method'
          ? methodBodyResult(scope.node)
          : freeFactoryResult(scope.node, scope);
      if (!result) return;
      const getter = tag === '@declaration.method' && hasMethodModifier(scope.node, 'get');
      if (getter) {
        const home = scope.parent?.node;
        const key = home?.childForFieldName('name');
        if (!key || localResult(scope, canonicalTypeScriptName(key.text))?.target.id !== home?.id)
          return;
      }
      const origin = publish(scope, result, getter, result.slot);
      if (result.terminal) publish(scope, result.terminal, false, 'return');
      if (origin === undefined || getter || result.slot) return;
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
  resolveMethodResults();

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
    type Updates = { writes: SyntaxNode[]; deferred?: boolean; deferredWrite?: SyntaxNode };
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

  function replacementValue(node: SyntaxNode, write: SyntaxNode, name: string, declared: boolean) {
    if (write.startIndex < node.endIndex || !directAssignment(write, directWriteBody(node))) return;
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
      if (replacementValue(node, write, name, false)) ranges.push(rangeOf(write));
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
    const owners = replacements.get(name);
    const changes = owners?.get(scope);
    if (!owners || !changes) return;
    // Later var declarations must not reset earlier writes or rescan them.
    owners.delete(scope);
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
  const conditionValues =
    (tested ?? wrapperInputs ?? pendingKeys ?? computedCalls) &&
    !hasDirectEval &&
    !options.returnedCallables?.dynamicScopes
      ? new Map<LexicalScope, Map<string, SyntaxNode>>()
      : undefined;
  function recordConditionValue(owner: LexicalScope, node: SyntaxNode, value: SyntaxNode) {
    const name = node.childForFieldName('name');
    if (name?.type !== 'identifier') return;
    const key = canonicalTypeScriptName(name.text);
    const signatures =
      wrapperInputs && node.type === 'function_declaration'
        ? signatureKeys?.get(rangeKey(rangeOf(node)))
        : undefined;
    if (!stableFactory(owner, key, signatures)) return;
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
      const value = conditionValues.get(owner)?.get(name);
      if (
        !value ||
        value.type === 'function_declaration' ||
        value.type === 'generator_function_declaration'
      ) {
        // A script-level function can also be replaced through the global object.
        if (value && owner === module && !hasPrivateModuleScope()) return;
        return { owner, name, value };
      }
      if (value.endIndex > node.startIndex) return;
      if (value.type !== 'identifier') return { owner, name, value };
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
    const scope = tested?.get(node.id);
    if (scope && node.type === 'identifier' && node.parent?.type === 'subscript_expression')
      return stableValue(node, scope) ?? node;
    return scope
      ? selectedOperand(node, undefined, (name) => testValue(name, scope))
      : selectedOperand(node);
  }
  function indexConstructorAlias(entry: LocatedNode, value: SyntaxNode) {
    if (!indexedAliases?.size || unwrapLiteral(value)?.type !== 'subscript_expression') return;
    const { node } = entry;
    const name = node.childForFieldName('name');
    if (
      name?.type !== 'identifier' ||
      !indexedAliases.has(canonicalTypeScriptName(name.text)) ||
      node.parent?.firstChild?.type !== 'const' ||
      node.childForFieldName('type') ||
      hasDeclaredType?.(node.parent)
    )
      return;
    computedConstructors ??= [];
    computedConstructors.push(entry);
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
  function indexInitializers() {
    for (const entry of declarations) {
      const value = entry.node.childForFieldName('value');
      if (!value) {
        recordReplacedFunction(entry);
        continue;
      }
      if (conditionValues && entry.node.parent?.childForFieldName('kind')?.type === 'const')
        recordConditionValue(entry.scope, entry.node, propertyValueNode(value) ?? value);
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
  }
  indexInitializers();
  resolveIndexedWrites();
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
        at.childForFieldName('function')?.type === 'import' ? 'import' : 'require',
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
    if (key?.type !== 'identifier') return staticKey(key);
    const value = stableValue(key, scope);
    if (!typed || value?.type !== 'member_expression') return staticKey(value ?? null);
    // A copy can widen even if the original alias names a unique symbol.
    // Require the annotation on the binding at this subscript.
    const name = canonicalTypeScriptName(key.text);
    const owner = bindingOwner(scope, name, escaped);
    const declaration = owner && conditionValues?.get(owner)?.get(name)?.parent;
    if (declaration?.type === 'variable_declarator') return symbolKeyOf(declaration, value);
  }
  // A dynamic property write can replace any method on the receiver.
  // Only order direct assignments in the caller's own execution scope.
  function indexMethodWrites() {
    if (!conditionValues?.size || !methodWrites) return;
    const overwritten = new Map<LexicalScope, Map<string, number>>();
    for (const { node, scope, receiver, member } of methodWrites) {
      const binding = stableBinding(receiver, scope);
      if (!binding) continue;
      const { owner, name } = binding;
      const entries = overwritten.get(owner) ?? new Map<string, number>();
      const key = member && writtenKey(member, scope);
      const path = key === undefined ? name : name + '.' + key;
      const body = propertyBody(owner).node;
      const id = body?.type === 'program' ? body.id : body?.childForFieldName('body')?.id;
      const at = directAssignment(node, id) ? node.endIndex : 0;
      entries.set(path, Math.min(at, entries.get(path) ?? Infinity));
      overwritten.set(owner, entries);
    }
    return overwritten;
  }
  const overwritten = indexMethodWrites();
  function computedMethod(callee: SyntaxNode | undefined, call: SyntaxNode, scope: LexicalScope) {
    if (!conditionValues || callee?.type !== 'subscript_expression') return;
    const receiver = callee.childForFieldName('object');
    if (
      receiver?.type !== 'identifier' ||
      (call.type !== 'variable_declarator' &&
        unwrapLiteral(callee.childForFieldName('index'))?.type !== 'identifier')
    )
      return;
    const name = writtenKey(callee, scope);
    if (name === undefined) return;
    const binding = stableBinding(receiver, scope);
    if (!binding) return;
    const { owner, name: object } = binding;
    if (changedFactories?.get(owner)?.has(object)) return;
    const writes = overwritten?.get(owner);
    if (writes) {
      const at = Math.min(
        writes.get(object) ?? Infinity,
        writes.get(object + '.' + name) ?? Infinity,
      );
      if (at <= call.startIndex || (at < Infinity && propertyBody(owner) !== propertyBody(scope)))
        return;
    }
    if (call.type === 'call_expression') return { name, call };
    // Reusing a copied receiver's original name is safe only while it
    // still denotes the binding from which the copy was made.
    if (!SIMPLE_IDENT_RE.test(name) || bindingOwner(scope, object, escaped) !== owner) return;
    return { name, call, path: object + '.' + name };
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
    if (!captured)
      out.push({
        '@reference.name': syntheticCapture('@reference.name', value, name),
        '@reference.value-ref': nodeToCapture('@reference.value-ref', value),
      });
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

  let assignedFields: Map<string, Capture | null> | undefined;
  let mergedWrites: Set<Range[]> | undefined;
  let parameterResets: { cursors: Map<readonly unknown[], number>; seen: Set<string> } | undefined;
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
  function assignObject(node: SyntaxNode, scope: LexicalScope, callee: SyntaxNode | undefined) {
    if (!mayAssign || callee?.type !== 'member_expression') return;
    const assignment = namedObjectAssignment(node.childForFieldName('arguments'));
    if (!assignment) return;
    const { target, args } = assignment;
    const shadowed = bindingOwner(scope, 'Object', escaped);
    assignedFields ??= new Map();
    const keys = assignedLiteralRegistrations(args, shadowed ? undefined : target, assignedFields);
    if (shadowed || !keys.size || node.parent?.type !== 'expression_statement') return;
    if (!isDefinitePropertyBody(node.parent.parent, definiteBodies)) return;
    const name = canonicalTypeScriptName(target.text);
    const owner = bindingOwner(scope, name, escaped);
    if (!owner || !isParameter(owner, name, parameterNames) || propertyBody(scope) !== owner)
      return;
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

  function mergeAssignedFields() {
    // Explicit member writes were gathered before the pass over calls.
    if (mergedWrites)
      for (const writes of mergedWrites)
        writes.sort((a, b) => a.endLine - b.endLine || a.endCol - b.endCol);
    if (!assignedFields?.size) return;
    if (!callableAliases) callableAliases = { copies: new Map(), registrations: assignedFields };
    else for (const [key, value] of assignedFields) callableAliases.registrations.set(key, value);
  }

  function resolveCall({ node, scope }: LocatedNode) {
    const fn = node.childForFieldName('function');
    if (importedNamespaces) captureNamespaceResult(node, scope, fn, importedNamespaces);
    const callee = propertyValueNode(fn ?? undefined);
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
    if (requireCall || fn?.type === 'import') resolveLoader(node, scope, loader ?? 'import');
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

  function recordConstructor({ node, scope }: LocatedNode) {
    const alias = node.type === 'variable_declarator';
    const callee = unwrapLiteral(node.childForFieldName(alias ? 'value' : 'constructor'));
    const selected = computedMethod(callee, node, scope);
    if (!selected?.path || !callee) return;
    const { path } = selected;
    const key = rangeKey(rangeOf(node));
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
    const name = staticKey(key);
    if (!name || getter) blockStaticMember(body, name ?? null);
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
          callableWrites: callableWrites?.get(scope),
          ...(hasTypeOnlyParameters(scope.node) && { typeParametersAreTypeOnly: true }),
          ...(scope.kind === 'Function' && scope.node?.type !== 'class_static_block'
            ? { deferParentActivation: true }
            : {}),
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
  for (const scope of scopes.values()) finishScope(scope);
  if (assigned?.size) bindAssignedResults(assigned, out, localAssignmentEvidence);
  const literalReceivers: LiteralReceivers<LexicalScope> = {
    uses: literalUses,
    returned: options.returnedCallables,
    bodyOf: functionOwner,
    indexedCalls,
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
  });
  if (setters && !hasDirectEval) {
    for (const [name, owners] of setters) {
      for (const reader of setterReads.get(name) ?? []) {
        const owner = bindingOwner(reader, name, escaped);
        if (owner) owners.delete(owner);
      }
      for (const value of owners.values()) {
        callableAliases ??= { copies: new Map(), registrations: new Map() };
        callableAliases.registrations.set(rangeKey(rangeOf(value)), null);
      }
    }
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
    selectCallable: conditionValues?.size ? conditionFacts : undefined,
    callableAliases,
    indexedCalls,
    commonJsCalls: options.returnedCallables?.commonJsCalls,
  };
}

/** A computed key runs outside the initializer. Reuse an arrow or object's
 * existing scope, preserving declaration ownership and avoiding equal ranges.
 * Nested classes and ordinary functions introduce their own receivers. */
function staticFieldReceiver(field: SyntaxNode, out: CaptureMatch[]): number | undefined {
  const value = unwrapWriteTarget(field.childForFieldName('value'));
  if (!value) return;
  if (value.type === 'arrow_function' || value.type === 'object') return value.id;
  if (nodeScopeKind(value)) return;
  out.push({
    '@scope.block': syntheticCapture('@scope.block', value, ''),
    '@receiver-owner.this': syntheticCapture('@receiver-owner.this', value, ''),
    '@scope.lookup-policy': syntheticCapture(
      '@scope.lookup-policy',
      value,
      '{"ownsClassStaticReceiver":true}',
    ),
  });
}
