import {
  callableKinds,
  directReturnValue,
  outerReference,
  returnAfterConst,
  singleReturnExpression,
} from './default-factory.js';
import { MAX_CHAIN_DEPTH } from '../../utils/call-analysis.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';
import { partitionPoint } from 'gitnexus-shared/scope-resolution/partition-point.js';
import { rangesEqual } from 'gitnexus-shared/scope-resolution/scope-tree.js';
import { soleBindingDefinition } from 'gitnexus-shared/scope-resolution/name-claims.js';
import {
  rangesOverlap,
  type BindingRef,
  type Capture,
  type CaptureMatch,
  type Range,
  type Scope,
  type ScopeId,
  type SourcePosition,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { publishedImportMember } from '../../scope-resolution/scope/published-namespace-member.js';
import {
  nodeToCapture,
  outerParenthesizedExpression,
  sourceRangeKey,
  syntheticCapture,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import {
  canonicalTypeScriptName,
  methodPropertyName,
  qualifiedHeritageName,
} from './identifiers.js';
import { lastOperand, propertyValueNode } from './property-assignment-loop.js';
import {
  conditionName,
  conditionalMemberStore,
  containsNode,
  expressionBranch,
  guardedWriterCall,
  inertDeclaration,
  initialSpreadFields,
  invocationSite,
  invocationStatement,
  matchesMemberStore,
  nextStatement,
  passiveFields,
  previousWriteStatement,
  priorMemberBinding,
  singleBranch,
  terminatesBranch,
} from './write-paths.js';
import type { ReceiverFacts } from './awaited.js';
import type { ReturnedCallables } from './returned-callables.js';
import type { declarationScope } from './module-kind.js';
import {
  argumentLiteral,
  arraySpread,
  literalValue,
  tsJsCallArguments,
} from './argument-evidence.js';
import { declaredSymbolKey } from './index-values.js';

// ECMA-262 §§13.13, 13.14. null denotes a nullish result, undefined means
// unknown. Even the identifier undefined may name a parameter.
export function literalCondition(node: SyntaxNode): boolean | null | undefined {
  if (callableKinds.has(node.type)) return true;
  switch (node.type) {
    case 'null':
      return null;
    case 'true':
    case 'class':
    case 'regex':
    case 'array':
    case 'object':
      return true;
    case 'false':
      return false;
    case 'unary_expression': {
      const op = node.childForFieldName('operator')?.type;
      if (op === 'void') return null;
      if (op === 'typeof') return true;
      break;
    }
    case 'number':
    case 'template_string':
    case 'string':
      break;
    default:
      return;
  }
  const spelling = argumentLiteral(node);
  const literal = spelling === null ? undefined : literalValue(spelling);
  if (literal !== undefined) return Boolean(literal);
}

type CallableConditions = (identifier: SyntaxNode) => boolean | null | undefined;
export type CallableSelector = (node: SyntaxNode) => SyntaxNode;
/** Presence suppresses a call to the receiver itself. A known key also
 * supplies the method name for a call chained directly on the result. */
export type IndexedCalls = Map<
  string,
  { name: string; call: SyntaxNode; path?: string } | undefined
>;

export function constructionText(
  operand: SyntaxNode,
  path: string,
  types = operand.childForFieldName('type_arguments'),
) {
  const args = operand.childForFieldName('arguments')?.text ?? '()';
  return 'new ' + path + (types?.text ?? '') + args;
}

export function choiceOperator(node: SyntaxNode) {
  if (node.type === 'ternary_expression') return '?';
  if (node.type !== 'binary_expression') return;
  const op = node.childForFieldName('operator')?.type;
  if (op === '&&' || op === '||' || op === '??') return op;
}

// Only the nullish test is known here. For example a comparison always
// produces a Boolean but either outcome may reach &&, || or ?:.
function neverNullish(
  value: SyntaxNode,
  op: string | undefined,
  depth: number,
  known?: CallableConditions,
): boolean {
  function present(field: string) {
    if (!depth) return false;
    const arm = value.childForFieldName(field);
    return !!arm && conditionValue(arm, depth - 1, true, known) != null;
  }
  switch (value.type) {
    case 'binary_expression':
      if (op === '??' || op === '||') return present('right');
      if (op === '&&') return present('left') && present('right');
      return op !== undefined;
    case 'ternary_expression':
      return present('consequence') && present('alternative');
    case 'unary_expression':
      return op !== undefined && op !== 'void';
    case 'update_expression':
    case 'template_string':
    case 'new_expression':
      return true;
    default:
      return false;
  }
}

function conditionAtom(value: SyntaxNode, known?: CallableConditions) {
  return value.type === 'identifier' ? known?.(value) : literalCondition(value);
}

// x || a is truthy when a is truthy, regardless of x. The dual holds
// for && with a falsy right operand. Neither rule answers a nullish test.
function shortCircuitTruth(value: SyntaxNode, op: string, known?: CallableConditions) {
  const right = propertyValueNode(value.childForFieldName('right') ?? undefined);
  const result = right && conditionAtom(right, known);
  if (result !== undefined && Boolean(result) === (op === '||')) return Boolean(result);
}

function conditionResult(
  value: SyntaxNode,
  op: string | undefined,
  nullish: boolean,
  known?: CallableConditions,
) {
  if (!nullish && (op === '||' || op === '&&')) return shortCircuitTruth(value, op, known);
  return conditionAtom(value, known);
}

function conditionValue(
  node: SyntaxNode,
  depth: number,
  nullish: boolean,
  known?: CallableConditions,
): boolean | null | undefined {
  let value = propertyValueNode(node);
  let negated = false;
  while (value) {
    const op = value.childForFieldName('operator')?.type;
    if (nullish && neverNullish(value, op, depth, known)) return false;
    if (op === '!') {
      negated = !negated;
      value = propertyValueNode(value.childForFieldName('argument') ?? undefined);
      continue;
    }
    const test = conditionResult(value, op, nullish, known);
    if (test !== undefined) return negated ? !test : test;
    if (!depth) return;
    // Bound lookahead through the condition. Chains on the chosen arm are iterative.
    const selected = selectedOperand(value, --depth, known);
    if (selected === value) return;
    value = selected;
  }
}

function selectedCallable(
  node: SyntaxNode,
  depth: number,
  known?: CallableConditions,
): SyntaxNode | null | undefined {
  const op = choiceOperator(node);
  if (!op) return;
  const condition = node.childForFieldName(op === '?' ? 'condition' : 'left');
  if (!condition) return;
  const test = conditionValue(condition, depth, op === '??', known);
  if (test === undefined) return;
  const truth = Boolean(test);
  if (op === '?') return node.childForFieldName(truth ? 'consequence' : 'alternative');
  const right = op === '??' ? test === null : (op === '&&') === truth;
  return right ? node.childForFieldName('right') : condition;
}

export function selectedOperand(
  node: SyntaxNode,
  depth = MAX_CHAIN_DEPTH,
  known?: CallableConditions,
): SyntaxNode {
  let value = node;
  for (
    let arm = selectedCallable(value, depth, known);
    arm;
    arm = selectedCallable(value, depth, known)
  )
    value = propertyValueNode(arm) ?? arm;
  return value;
}

export function tsJsCallableAlternatives(
  node: SyntaxNode,
  select: CallableSelector = selectedOperand,
) {
  if (node.type === 'parenthesized_expression') {
    const inner = propertyValueNode(node);
    return inner ? [inner] : [];
  }
  if (node.type === 'assignment_expression') {
    const value = node.childForFieldName('right');
    return value ? [value] : [];
  }
  if (node.type === 'sequence_expression' || node.type === 'instantiation_expression') {
    const value = node.type === 'sequence_expression' ? lastOperand(node) : node.firstNamedChild;
    return value ? [value] : [];
  }
  const selected = select(node);
  return selected !== node ? [selected] : undefined;
}

/** Follow immutable copies where each initializer was written. A caller's
 * shadowing declaration cannot change an earlier copy. */
export function immutableAliasTarget(
  scope: ScopeId,
  at: Range,
  scopes: ScopeResolutionIndexes,
  file: string,
  aliases: Record<string, string>,
  mayRead?: (scope: ScopeId, at: Range, claim: ReturnType<typeof lookupNameClaim>) => boolean,
) {
  for (let depth = 0; depth < 8; depth++) {
    const original = aliases[sourceRangeKey(at)];
    if (!original) return;
    if (original.includes('.')) return { qualified: original, scope, at };
    const claim = lookupNameClaim(scope, original, scopes, { purpose: 'value', position: at });
    if (claim.status === 'blocked' || (mayRead && !mayRead(scope, at, claim))) return;
    const next = claim.typeBinding?.bindingRange;
    // Imported bindings can carry a range in the exporting file. Comparing
    // that range to this file's aliases could match an unrelated declaration.
    if (
      !next ||
      claim.imports.length ||
      claim.scope?.filePath !== file ||
      !aliases[sourceRangeKey(next)]
    )
      return claim;
    scope = claim.scope.id;
    at = next;
  }
}

export function namespaceCallableSource(
  name: string,
  scope: ScopeId,
  position: SourcePosition,
  indexes: ScopeResolutionIndexes,
) {
  const [root, member, nested] = name.split('.');
  if (nested || !member) return;
  const claim = lookupNameClaim(scope, root, indexes, { position, purpose: 'value' });
  return publishedImportMember(claim, member, indexes, 'value') ?? undefined;
}

/** A const function expression may have both a Variable and a Function definition.
 * Only the same written name can join those captures. */
export function originalCallable(bindings: readonly BindingRef[]) {
  const direct = soleBindingDefinition(bindings);
  if (direct) return direct;
  const fn = soleBindingDefinition(bindings.filter(({ def }) => def.type === 'Function'));
  const name = fn?.nameRange;
  if (
    name &&
    bindings.every(
      ({ def }) =>
        def.filePath === fn.filePath && def.nameRange && rangesEqual(def.nameRange, name),
    )
  )
    return fn;
}

type VisitAlias = (file: string, at: Range) => boolean;

export function copiedCallableSource(
  scope: Scope,
  at: Range,
  facts: ReceiverFacts | undefined,
  indexes: ScopeResolutionIndexes,
  visit: VisitAlias,
) {
  const aliases = facts?.valueAliases;
  if (!aliases) return;
  const file = scope.filePath;
  const original = immutableAliasTarget(scope.id, at, indexes, file, aliases, (_, position) =>
    visit(file, position),
  );
  if (!original) return;
  if (!('qualified' in original)) return originalCallable(original.bindings);
  if (visit(file, original.at))
    return namespaceCallableSource(original.qualified, original.scope, original.at, indexes);
}

/** Imported alias ranges belong to the exporter. Verify the published
 * declaration before following a module-local copy at that position. */
function exportedCopy(
  def: SymbolDefinition,
  facts: ReturnType<typeof declarationScope>,
  indexes: ScopeResolutionIndexes,
  visit: VisitAlias,
) {
  if ((def.type !== 'Variable' && def.type !== 'Const') || !def.nameRange || !facts) return;
  const writes = facts.returnedCallables?.moduleWrites;
  if (writes === 'dynamic' || writes?.includes(def.qualifiedName)) return null;
  if (!facts.valueAliases) return;
  const id = indexes.moduleScopes.get(def.filePath);
  if (!id) return;
  const scope = indexes.scopeTree.getScope(id);
  const at = scope?.typeBindings.get(def.qualifiedName)?.bindingRange;
  if (!scope || !at || !rangesOverlap(at, def.nameRange)) return;
  const source = copiedCallableSource(scope, at, facts, indexes, visit);
  if (source?.filePath === def.filePath && writes?.includes(source.qualifiedName)) return null;
  return source;
}

/** Follow only a bounded chain of module-local immutable copies. */
export function exportedCallableSource(
  def: SymbolDefinition,
  files: ReadonlyMap<string, NonNullable<ReturnType<typeof declarationScope>>> | undefined,
  indexes: ScopeResolutionIndexes,
  visit: VisitAlias,
) {
  for (let depth = 0; depth < 8; depth++) {
    const next = exportedCopy(def, files?.get(def.filePath), indexes, visit);
    if (!next || next.type === 'Function') return next;
    def = next;
  }
}

function propertyName(node: SyntaxNode | null, filePath?: string) {
  if (!node) return;
  if (node.type === 'property_identifier' || node.type === 'shorthand_property_identifier')
    return canonicalTypeScriptName(node.text);
  return methodPropertyName(node, filePath) ?? declaredSymbolKey(node, true);
}

// Every field of a wide literal can share the same access. Check its
// getter once, including uses of the receiver captured by nested arrows.
const getterByAccess = new WeakMap<SyntaxNode['tree'], Map<number, boolean | Set<string>>>();

function selectsLiteralGetter(access: SyntaxNode, object: SyntaxNode, name: string) {
  let getters = getterByAccess.get(access.tree);
  if (!getters) {
    getters = new Map();
    getterByAccess.set(access.tree, getters);
  }
  const known = getters.get(access.id);
  if (known !== undefined) return known;
  const field = literalBindings(object)?.get(name);
  const body =
    field?.type === 'method_definition' && field.firstChild?.type === 'get'
      ? field.childForFieldName('body')
      : null;
  // A bare receiver can expose every field. A read of this.x cannot
  // expose a sibling this.y merely because both contain a callable.
  let exposed: boolean | Set<string> = false;
  for (const receiver of body?.descendantsOfType('this') ?? []) {
    const value = outerReference(receiver);
    const member = value.parent;
    if (member?.childForFieldName('object')?.id !== value.id) {
      exposed = true;
      break;
    }
    const key = propertyName(
      member.childForFieldName('property') ?? member.childForFieldName('index'),
    );
    if (!key) continue;
    if (!exposed) exposed = new Set();
    exposed.add(key);
  }
  getters.set(access.id, exposed);
  return exposed;
}

/** Qualified operations still require an unshadowed receiver at resolution. */
export function prototypeMutation(args: SyntaxNode | null) {
  if (args?.type !== 'arguments') return;
  const callee = args.parent?.childForFieldName('function');
  if (callee?.type !== 'member_expression') return;
  const object = callee.childForFieldName('object');
  if (object?.type !== 'identifier') return;
  const receiver = object.text;
  if (receiver !== 'Object' && receiver !== 'Reflect') return;
  const method = callee.childForFieldName('property')?.text;
  if (method) return { receiver, method };
}

/** A literal handed to a prototype mutation does not register callbacks
 * for unrelated receivers with the same property name. */
function prototypeSource(args: SyntaxNode | null) {
  const operation = prototypeMutation(args);
  if (
    !args ||
    operation?.receiver !== 'Object' ||
    (operation.method !== 'assign' && operation.method !== 'defineProperties')
  )
    return false;
  const first = args.firstNamedChild;
  const target = propertyValueNode(
    first?.isExtra ? args.namedChildren.find((c) => !c.isExtra) : (first ?? undefined),
  );
  return (
    target?.type === 'member_expression' &&
    target.childForFieldName('property')?.text === 'prototype'
  );
}

// A literal consumed by a property access does not register its keys on
// unrelated receivers. A shorter path or a getter can expose the receiver.
export function directlyConsumedPropertyAlias(key: SyntaxNode): boolean {
  const field = key.parent;
  const object = field?.type === 'pair' ? field.parent : field;
  if (object?.type !== 'object') return false;
  let value = outerReference(object);
  if (prototypeSource(value.parent)) return true;
  let path: { name: string; owner: SyntaxNode }[] | undefined;
  for (let pair = value.parent; pair?.type === 'pair'; pair = value.parent) {
    const name = propertyName(pair.childForFieldName('key'));
    if (
      !name ||
      name === '__proto__' ||
      pair.parent?.type !== 'object' ||
      path?.length === MAX_CHAIN_DEPTH - 1
    )
      return false;
    path ??= [];
    path.push({ name, owner: pair.parent });
    value = outerReference(pair.parent);
  }
  for (;;) {
    const access = value.parent;
    if (
      (access?.type !== 'member_expression' && access?.type !== 'subscript_expression') ||
      access.childForFieldName('object')?.id !== value.id
    )
      return false;
    const expected = path?.pop();
    const keyNode = access.childForFieldName('property') ?? access.childForFieldName('index');
    const name = propertyName(keyNode);
    if (!name) return true;
    if (expected?.name !== name) {
      const exposed = selectsLiteralGetter(access, expected?.owner ?? object, name);
      return (
        exposed !== true && (!exposed || !exposed.has(expected?.name ?? propertyName(key) ?? ''))
      );
    }
    value = outerReference(access);
  }
}

/** Only walk through literal data fields. A getter can return anything. */
function immediateLiteralField(callee: SyntaxNode | undefined, depth = 0): SyntaxNode | undefined {
  if (depth >= MAX_CHAIN_DEPTH) return;
  if (callee?.type !== 'member_expression' && callee?.type !== 'subscript_expression') return;
  let object = propertyValueNode(callee.childForFieldName('object') ?? undefined);
  if (object?.type !== 'object') {
    const parent = immediateLiteralField(object, depth + 1);
    object = propertyValueNode(parent?.childForFieldName('value') ?? undefined);
  }
  if (object?.type !== 'object') return;
  const key = propertyName(
    callee.childForFieldName('property') ?? callee.childForFieldName('index'),
  );
  return key ? literalBindings(object)?.get(key) : undefined;
}

/** A selected object literal and a getter returning its literal receiver
 * both produce a fresh object. Reading an existing binding does not. */
export function immediateObjectResult(value: SyntaxNode | undefined): SyntaxNode | undefined {
  const field = immediateLiteralField(value);
  if (field?.type === 'pair') {
    const selected = propertyValueNode(field.childForFieldName('value') ?? undefined);
    return selected?.type === 'object' ? selected : undefined;
  }
  if (
    field?.type === 'method_definition' &&
    field.firstChild?.type === 'get' &&
    field.parent?.type === 'object' &&
    propertyValueNode(singleReturnExpression(field))?.type === 'this'
  )
    return field.parent;
}

/** Both scope queries capture shorthand, bare and grouped values for
 * literal keys. An ungrouped assertion still needs its identifier read. */
export function immediateLiteralMember(callee: SyntaxNode | undefined) {
  const field = immediateLiteralField(callee);
  if (!field) return;
  const value = literalCallable(field);
  if (value?.type !== 'identifier' && value?.type !== 'shorthand_property_identifier') return;
  const input = field.childForFieldName('value')?.type;
  const captured =
    field.id === value.id || input === 'identifier' || input === 'parenthesized_expression';
  return { value, captured };
}

function literalKey(field: SyntaxNode, filePath?: string) {
  return propertyName(
    field.type === 'shorthand_property_identifier'
      ? field
      : (field.childForFieldName('key') ?? field.childForFieldName('name')),
    filePath,
  );
}

// A later data key replaces the same computed key. Both bare values are
// still reads, and neither initializer can install an accessor or method.
function replacesComputedData(previous: SyntaxNode, field: SyntaxNode) {
  return (
    previous.childForFieldName('key')?.type === 'computed_property_name' &&
    previous.childForFieldName('value')?.type === 'identifier' &&
    field.childForFieldName('key')?.type === 'property_identifier' &&
    field.childForFieldName('value')?.type === 'identifier'
  );
}

export function literalBindings(object: SyntaxNode, filePath?: string) {
  const fields = new Map<string, SyntaxNode>();
  for (const field of object.namedChildren) {
    if (field.isExtra) continue;
    const key = literalKey(field, filePath);
    if (!key || key === '__proto__') return;
    const previous = fields.get(key);
    if (previous && !replacesComputedData(previous, field)) return;
    fields.set(key, field);
  }
  return fields;
}

export function literalCallable(field: SyntaxNode | undefined) {
  if (field?.type === 'identifier' || field?.type === 'shorthand_property_identifier') return field;
  if (
    field?.type === 'method_definition' &&
    !field.children.some((c) => c.type === 'get' || c.type === 'set')
  )
    return field;
  const value = propertyValueNode(field?.childForFieldName('value') ?? undefined);
  return value && (value.type === 'identifier' || callableKinds.has(value.type))
    ? value
    : undefined;
}

/** Only fields surviving all spreads can supply callback implementations. */
export function captureObjectArgument(
  facts: ReturnedCallables,
  at: Range,
  index: number,
  object: SyntaxNode,
  owner?: string,
) {
  const key = sourceRangeKey(at);
  return visitLiteralFields(object, (name, field, active) => {
    const value = literalCallable(field);
    if (!value || name === '__proto__') return;
    const source = sourceRangeKey(syntheticCapture('@reference.value-ref', value, '').range);
    facts.callbackArguments ??= {};
    facts.callbackArguments[key] ??= [];
    facts.callbackArguments[key].push({ index: active ? index : undefined, name, source, owner });
  }).direct;
}

function visitLiteralFields(
  object: SyntaxNode,
  visit: (name: string, field: SyntaxNode, active: boolean) => void,
  seen = new Map<string, SyntaxNode>(),
  opaque = false,
) {
  // A callback can survive a spread even when the object has no
  // complete list of direct keys for a possible assignment.
  let direct = true;
  function remember(name: string, field: SyntaxNode) {
    const latest = !seen.has(name);
    if (!latest || name === '__proto__') direct = false;
    visit(name, field, !opaque && latest);
    if (latest) seen.set(name, field);
  }
  // The last write wins. A computed key or unknown spread may replace an
  // earlier field. An explicit key after it still supplies its own value.
  const fields = object.namedChildren;
  for (let i = fields.length - 1; i >= 0; i--) {
    const field = fields[i];
    if (field.isExtra) continue;
    const name = literalKey(field);
    if (name) {
      remember(name, field);
      continue;
    }
    direct = false;
    const literal = field.type === 'spread_element' ? field.firstNamedChild : undefined;
    const copied = literal?.type === 'object' && literalBindings(literal);
    if (!copied) opaque = true;
    else for (const [property, member] of copied) remember(property, member);
  }
  return { opaque, direct: direct ? seen : null };
}

/** A private literal reaches its first escape before any known writer. */
function passedLiteral(facts: ReturnedCallables, argument: SyntaxNode, object: SyntaxNode) {
  const args = argument.parent;
  const call = args?.parent;
  if (
    facts.moduleWrites === 'dynamic' ||
    facts.dynamicScopes ||
    args?.type !== 'arguments' ||
    args.namedChildCount !== 1 ||
    argument.startIndex <= object.endIndex ||
    call?.type !== 'call_expression' ||
    call.childForFieldName('function')?.type !== 'identifier'
  )
    return;
  const owner = object.parent?.childForFieldName('name');
  if (owner?.type !== 'identifier') return;
  captureObjectArgument(
    facts,
    syntheticCapture('@reference.call.free', call, '').range,
    0,
    object,
    canonicalTypeScriptName(owner.text),
  );
}

/** A private, unescaped object installs each value on one lexical owner.
 * Keep exported registries on the shared dispatch path. */
function localRegistrations(
  owner: SyntaxNode,
  fields: ReturnType<typeof literalBindings>,
  records: Map<string, Capture | null>,
  collectMethods = false,
) {
  if (!fields) return;
  const capture = syntheticCapture(
    '@reference.property-owner',
    owner,
    canonicalTypeScriptName(owner.text),
  );
  let methods: MemberWrites | undefined;
  for (const [key, field] of fields) {
    const method = registerField(field, capture, records);
    // An own method has an exact owner even when its body is opaque.
    // Do not attach a registration from another object by name alone.
    if (collectMethods && method) {
      methods ??= new Map();
      methods.set(key, 0);
    }
  }
  return methods;
}

function registerField(
  field: SyntaxNode,
  capture: Capture | null,
  records: Map<string, Capture | null>,
) {
  const value = literalCallable(field);
  if (value?.type === 'identifier' || value?.type === 'shorthand_property_identifier')
    records.set(sourceRangeKey(nodeToCapture('@reference.value-ref', value).range), capture);
  return value?.type === 'method_definition';
}

function isObjectAssign(callee: SyntaxNode | null | undefined) {
  const member = callee?.childForFieldName('property');
  return (
    callee &&
    member &&
    canonicalTypeScriptName(member.text) === 'assign' &&
    qualifiedHeritageName(callee) === 'Object.assign'
  );
}

/** Only the empty literal target has a fresh identity. The caller must
 * also check the lexical binding of Object before treating this as a copy. */
export function freshAssignArguments(call: SyntaxNode | null | undefined) {
  if (call?.type !== 'call_expression' || !isObjectAssign(call.childForFieldName('function')))
    return;
  const list = call.childForFieldName('arguments');
  const target = list?.firstNamedChild;
  if (target?.type === 'object' && !target.namedChildCount && list.namedChildCount > 1) return list;
}

/** Keep the actual receiver and skip comment nodes before inspecting sources. */
export function namedObjectAssignment(list: SyntaxNode | null) {
  if (list?.type !== 'arguments' || !isObjectAssign(list.parent?.childForFieldName('function')))
    return;
  const args = list.namedChildren.filter((c) => !c.isExtra);
  const target = propertyValueNode(args[0]);
  if (target?.type === 'identifier' && args.length > 1) return { target, args };
}

/** The latest source supplying a key wins. A later opaque source can
 * mask a callback without discarding its ordinary value reference. */
export function assignedLiteralRegistrations(
  args: readonly SyntaxNode[],
  owner: SyntaxNode | undefined,
  records: Map<string, Capture | null>,
) {
  const receiver = owner
    ? syntheticCapture('@reference.property-owner', owner, canonicalTypeScriptName(owner.text))
    : null;
  const seen = new Map<string, SyntaxNode>();
  function remember(name: string, field: SyntaxNode, active: boolean) {
    registerField(field, active && name !== '__proto__' ? receiver : null, records);
  }
  let opaque = false;
  for (let i = args.length - 1; i > 0; i--) {
    const source = propertyValueNode(args[i]);
    opaque = source?.type !== 'object' || visitLiteralFields(source, remember, seen, opaque).opaque;
  }
  return seen;
}

function boundValue(call: SyntaxNode) {
  const fn = call.childForFieldName('function');
  if (fn?.type !== 'member_expression' || fn.childForFieldName('property')?.text !== 'bind') return;
  const args = call.childForFieldName('arguments');
  // A partial application shifts callback argument positions.
  if (
    args?.type !== 'arguments' ||
    args.namedChildCount !== 1 ||
    args.firstNamedChild?.type === 'spread_element'
  )
    return;
  return propertyValueNode(fn.childForFieldName('object') ?? undefined);
}

function aliasCopy(
  node: SyntaxNode,
  name: SyntaxNode,
  source: SyntaxNode,
  receiver?: string,
  member?: string,
): CaptureMatch {
  if (member)
    return {
      '@callable-flow.seed': nodeToCapture('@callable-flow.seed', node),
      '@callable-flow.destination': nodeToCapture('@callable-flow.destination', name),
      '@callable-flow.target': syntheticCapture('@callable-flow.target', source, member),
      '@callable-flow.target-name': syntheticCapture('@callable-flow.target-name', source, member),
      '@callable-flow.target-qualified-name': syntheticCapture(
        '@callable-flow.target-qualified-name',
        source,
        receiver + '.' + member,
      ),
    };
  return {
    '@callable-flow.copy': nodeToCapture('@callable-flow.copy', node),
    '@callable-flow.destination': nodeToCapture('@callable-flow.destination', name),
    '@callable-flow.destination-kind': syntheticCapture(
      '@callable-flow.destination-kind',
      name,
      'binding',
    ),
    '@callable-flow.source': syntheticCapture(
      '@callable-flow.source',
      source,
      canonicalTypeScriptName(source.text),
    ),
    '@callable-flow.source-kind': syntheticCapture('@callable-flow.source-kind', source, 'binding'),
  };
}

export type AliasWrite<Scope> = {
  /** Read that may expose the literal outside its scope. */
  read?: SyntaxNode;
  name: string;
  scope: Scope;
  at: number;
  assignment?: true;
  /** A single closure invocation orders this write in the enclosing body. */
  activated?: true;
  /** Literal source of a possible Object.assign into this receiver. */
  installed?: SyntaxNode;
  /** Only a new, local receiver with known fields can keep a private binding. */
  replacement?: Map<string, SyntaxNode>;
  write?: SyntaxNode;
};

// Only one possible named write can retain an unwritten path. Multiple
// writes or an unknown key require the conservative replacement check.
type MemberWrite =
  | number
  | {
      at: number;
      from: number;
      until: number;
      inline: boolean;
      alternatives?: readonly [SyntaxNode, SyntaxNode];
    };
type MemberWrites = Map<string | undefined, MemberWrite>;

export function literalWriteOffset(write?: MemberWrite, position?: number) {
  if (typeof write !== 'object') return write ?? Infinity;
  if (position !== undefined && (position < write.from || position >= write.until)) return Infinity;
  return write.at;
}

type PassiveSnapshotCall<Scope> = (
  source: { owner: Scope },
  field: SyntaxNode,
  call: SyntaxNode,
) => boolean;

type Change = {
  read?: SyntaxNode;
  spreadReadsOnly?: boolean;
  memberWrites?: MemberWrites;
  choiceWrites?: MemberWrites;
  at: number;
  installed?: SyntaxNode;
  reassigned: boolean;
  escaped: boolean;
  written: boolean;
  soleEscape?: number;
  escapeCount: number;
  initialFields?: Map<string, SyntaxNode>;
  replacements?: Map<string, SyntaxNode>[];
  initial?: SyntaxNode;
  write?: SyntaxNode;
};

type LiteralCopy<Scope> = {
  owner: Scope;
  literal: SyntaxNode;
  retained?: RetainedLiteral<Scope>;
  read?: SyntaxNode;
  data?: Map<string, SyntaxNode>;
  initializers: Set<number>;
  spreadAlias?: true;
  blockedAt: number;
  exposedAt?: number;
  installed?: SyntaxNode;
  nested?: boolean;
  writes?: AliasWrite<Scope>[];
};

type PropertyChange = Pick<Change, 'at' | 'write'> & { name?: string; value?: SyntaxNode };

function exposeCopy<Scope>(copy: LiteralCopy<Scope>, event: AliasWrite<Scope>, local: boolean) {
  copy.blockedAt = Math.min(copy.blockedAt, local ? event.at : 0);
  copy.installed = copy.exposedAt === undefined && local ? event.installed : undefined;
  copy.read = copy.exposedAt === undefined && local ? event.read : undefined;
  copy.exposedAt = copy.blockedAt;
}

function activeLiteralCopy<Scope>(
  copy: LiteralCopy<Scope> | undefined,
  name: string,
  at: number | SyntaxNode,
) {
  const record = copy?.retained;
  if (record?.reset && record.source === name) {
    const position = typeof at === 'number' ? at : at.startIndex;
    if (position >= record.reset.literal.endIndex) return record.reset;
  }
  return copy;
}

function recordCopyEvent<Scope>(copy: LiteralCopy<Scope>, event: AliasWrite<Scope>) {
  const local = event.scope === copy.owner;
  if (!event.write) return exposeCopy(copy, event, local);
  if (!local && !event.activated) copy.nested = true;
  copy.writes ??= [];
  copy.writes.push(event);
}

/** Group property edits by the literal they affect. Initializing another
 * private const does not expose the value to an unknown writer. */
function groupPropertyWrites<Scope>(
  events: readonly AliasWrite<Scope>[],
  lookup: (scope: Scope, name: string) => Scope | undefined,
  objects: Map<string, Map<Scope, SyntaxNode>>,
  copies: Map<number, LiteralCopy<Scope>>,
  receivers?: LiteralReceivers<Scope>,
  snapshots?: ReadonlyMap<number, unknown>,
) {
  function initializesCopy(copy: LiteralCopy<Scope>, event: AliasWrite<Scope>) {
    return (
      copy.initializers.has(event.at) ||
      (copy.retained && event.assignment) ||
      (snapshots?.has(copy.literal.id) && objectSpreadRead(event, receivers?.builtinAssign))
    );
  }

  function activatedWrite(event: AliasWrite<Scope>, copy: LiteralCopy<Scope>) {
    const record = copy.retained;
    if ((!copy.data && !record?.reset?.retained?.transfers) || !event.write) return;
    const repeated: SyntaxNode[] | undefined = record ? undefined : [];
    const invocation = receivers?.literalActivation?.(
      receivers.bodyOf(event.scope),
      receivers.bodyOf(copy.owner),
      event.write,
      repeated,
    );
    if (!invocation || invocation.startIndex < (record?.alias ?? copy.literal).endIndex) return;
    // Order this single write at its call. The source can switch to the
    // replacement while the saved alias still addresses the first literal.
    const target = activeLiteralCopy(copy, event.name, invocation);
    recordCopyEvent(target ?? copy, { ...event, activated: true, at: invocation.endIndex });
    if (repeated)
      for (const call of repeated)
        recordCopyEvent(copy, { ...event, activated: true, at: call.endIndex });
    return true;
  }

  for (const event of events) {
    const bindings = objects.get(event.name);
    const owner = bindings && lookup(event.scope, event.name);
    const literal = owner && bindings?.get(owner);
    const copy = literal && copies.get(literal.id);
    if (!copy || initializesCopy(copy, event)) continue;
    // A source binding can move once. A nested writer can run on either
    // side of that store, while a private alias keeps the first receiver.
    const local = owner === event.scope;
    if (!local && owner === copy.owner && activatedWrite(event, copy)) continue;
    const target = local ? activeLiteralCopy(copy, event.name, event.at) : copy;
    recordCopyEvent(target ?? copy, event);
    if (!local && copy.retained?.source === event.name && copy.retained.reset)
      recordCopyEvent(copy.retained.reset, event);
  }
}

function onlyEscape(previous: Change | undefined, write: SyntaxNode | undefined, at: number) {
  if (write) return previous?.soleEscape;
  if (!previous?.escaped) return at;
}

function firstLiteralRead<Scope>(
  event: AliasWrite<Scope>,
  previous: Change | undefined,
  owner: Scope,
) {
  if (event.write) return;
  if (!previous) return event.read;
  // A nested scope can run at any point. Only the first ordered local
  // read can supply a value when this object escapes more than once.
  if (event.scope === owner && previous.at > 0 && previous.at < event.at) return previous.read;
}

// A spread copies data properties. Passing the object itself to a function,
// storing it in an array or returning it can instead expose its identity.
function objectSpreadRead<Scope>(
  event: AliasWrite<Scope>,
  builtinAssign?: (scope: Scope) => boolean,
  previous?: Change,
) {
  if (event.write) return previous?.spreadReadsOnly;
  if (previous?.spreadReadsOnly === false || !event.read) return false;
  const operand = outerParenthesizedExpression(event.read);
  let parent = operand.parent;
  if (parent?.type === 'arguments')
    return !!builtinAssign?.(event.scope) && !!freshAssignArguments(parent.parent);
  if (
    parent?.type === 'ternary_expression' &&
    parent.childForFieldName('condition')?.id !== operand.id
  )
    parent = outerParenthesizedExpression(parent).parent;
  return parent?.type === 'spread_element' && parent.parent?.type === 'object';
}

function firstAliasWrites<Scope>(
  writes: readonly AliasWrite<Scope>[],
  lookup: (scope: Scope, name: string) => Scope | undefined,
  builtinAssign?: (scope: Scope) => boolean,
) {
  const changed = new Map<Scope, Map<string, Change>>();
  for (const event of writes) {
    const { name, scope, at, assignment, write, replacement } = event;
    const owner = lookup(scope, name);
    if (!owner) continue;
    const first = changed.get(owner) ?? new Map<string, Change>();
    const previous = first.get(name);
    let replacements = previous?.replacements;
    if (replacement?.size) {
      replacements ??= [];
      replacements.push(replacement);
    }
    const sole = !previous && owner === scope ? event : undefined;
    // A closure may run before or after the writer, irrespective of source order.
    first.set(name, {
      memberWrites: memberWriteTimes(event, owner === scope, previous?.memberWrites),
      at: owner === scope ? Math.min(previous?.at ?? at, at) : 0,
      reassigned: !!assignment || !!previous?.reassigned,
      written: !!write || !!previous?.written,
      installed: sole?.installed,
      read: firstLiteralRead(event, previous, owner),
      spreadReadsOnly: objectSpreadRead(event, builtinAssign, previous),
      soleEscape: onlyEscape(previous, write, at),
      escapeCount: (previous?.escapeCount ?? 0) + (write ? 0 : 1),
      escaped: !write || (!!assignment && !replacement) || !!previous?.escaped,
      replacements,
      write: sole?.write,
    });
    changed.set(owner, first);
  }
  return changed;
}

/** A property retains its value when the local variable is reassigned.
 * Follow an initial identifier only before its first same-scope assignment. */
function capturedValue<Scope>(
  value: SyntaxNode,
  scope: Scope,
  lookup: (scope: Scope, name: string) => Scope | undefined,
  changed: Map<Scope, Map<string, Change>>,
  bound: boolean,
  read = value,
) {
  const name = canonicalTypeScriptName(value.text);
  const origin = lookup(scope, name);
  const change = origin && changed.get(origin)?.get(name);
  if (!change) return value;
  if (!change.reassigned) return bound ? undefined : value;
  const initial = change.initial;
  if (
    !initial ||
    origin !== scope ||
    initial.startIndex >= read.startIndex ||
    change.at <= read.startIndex
  )
    return;
  const source = canonicalTypeScriptName(initial.text);
  const owner = lookup(scope, source);
  if (owner && !changed.get(owner)?.has(source)) return initial;
}

type IndexedWriteKey = (key: SyntaxNode) => string | undefined;

function callableSource(value: SyntaxNode, allowBind: boolean, indexedKey?: IndexedWriteKey) {
  const bound = value.type === 'call_expression';
  const source = bound && allowBind ? boundValue(value) : value;
  if (!source) return;
  if (bound && source.type === 'identifier')
    return { receiver: canonicalTypeScriptName(source.text), source, bound };
  if (source.type !== 'member_expression' && source.type !== 'subscript_expression') return;
  const owner = source.childForFieldName('object');
  const property = source.childForFieldName('property') ?? source.childForFieldName('index');
  const key = propertyName(property) ?? (property && indexedKey?.(property));
  if (owner?.type !== 'identifier' || !property || !key) return;
  return { receiver: canonicalTypeScriptName(owner.text), source: property, bound, key };
}

/** Only one unconditional assignment in the extraction's own block can
 * replace a known value. A conditional or escaped write stays opaque. */
function directAssignment(write: SyntaxNode, alias: SyntaxNode) {
  const block = alias.parent?.parent;
  if (
    write.type !== 'assignment_expression' ||
    !block ||
    (block.type !== 'statement_block' && block.type !== 'program')
  )
    return false;
  let expression = write;
  while (expression.parent?.type === 'parenthesized_expression') expression = expression.parent;
  return (
    expression.parent?.type === 'expression_statement' && expression.parent.parent?.id === block.id
  );
}

function propertyBranchTaken(branch: NonNullable<ReturnType<typeof expressionBranch>>) {
  const test = propertyValueNode(branch.statement.childForFieldName('condition') ?? undefined);
  const outcome = test && literalCondition(test);
  return outcome === undefined ? undefined : Boolean(outcome) !== branch.alternate;
}

function guardedPropertyAssignment(
  write: SyntaxNode,
  alias: SyntaxNode,
  name: string,
  key: string,
  value: SyntaxNode,
) {
  const outer = outerParenthesizedExpression(write);
  const path = expressionBranch(outer);
  if (!path || path.statement.parent?.id !== alias.parent?.parent?.id) return false;
  return (
    propertyBranchTaken(path) ??
    (!!path.opposite &&
      singleBranch(path.branch)?.id === outer.parent?.id &&
      matchesMemberStore(
        singleBranch(path.opposite),
        name,
        key,
        canonicalTypeScriptName(value.text),
        propertyName,
      ))
  );
}

function assignmentPattern(node: SyntaxNode | null | undefined) {
  return node?.type === 'object_pattern' || node?.type === 'array_pattern';
}

// With no intervening statement, the initializer of the preceding const
// is still the source of a destructuring assignment. A later read could
// instead observe changes through another reference to the same object.
function adjacentPatternSource(value: SyntaxNode, write: SyntaxNode) {
  const statement = outerParenthesizedExpression(write).parent;
  if (statement?.type !== 'expression_statement') return;
  const previous = statement.previousNamedSibling;
  if (previous?.firstChild?.type !== 'const' || previous.namedChildCount !== 1) return;
  const binding = previous.firstNamedChild;
  const name = binding?.childForFieldName('name');
  if (name?.type !== 'identifier' || name.text !== value.text) return;
  return propertyValueNode(binding?.childForFieldName('value') ?? undefined);
}

function singlePatternStore(pattern: SyntaxNode, value: SyntaxNode) {
  if (pattern.namedChildCount !== 1 || value.namedChildCount !== 1) return;
  const field = pattern.firstNamedChild;
  if (pattern.type === 'array_pattern' && value.type === 'array') {
    // A leading hole changes the slot. Spreads and defaults do not
    // identify a single named callback.
    if (pattern.child(1)?.type === ',' || value.child(1)?.type === ',') return;
    return {
      left: propertyValueNode(field ?? undefined),
      right: propertyValueNode(value.firstNamedChild ?? undefined),
    };
  }
  if (field?.type !== 'pair_pattern' || value.type !== 'object') return;
  const key = propertyName(field.childForFieldName('key'));
  if (!key) return;
  return {
    left: propertyValueNode(field.childForFieldName('value') ?? undefined),
    right: literalCallable(literalBindings(value)?.get(key)),
  };
}

// Saved reads and retained receivers must agree on the property written
// by a single destructuring assignment such as ({ next: x.run } = { next: fn }).
function callableAssignment(write: SyntaxNode) {
  let left = propertyValueNode(write.childForFieldName('left') ?? undefined);
  let right = propertyValueNode(write.childForFieldName('right') ?? undefined);
  if (left && right && assignmentPattern(left)) {
    if (right.type === 'identifier') right = adjacentPatternSource(right, write);
    if (!right) return;
    const store = singlePatternStore(left, right);
    if (!store) return;
    ({ left, right } = store);
    if (left?.type !== 'member_expression' && left?.type !== 'subscript_expression') return;
  }
  if (left && (right?.type === 'identifier' || right?.type === 'shorthand_property_identifier'))
    return { left, right };
}

function assignedCallable(
  write: SyntaxNode,
  alias: SyntaxNode,
  receiver: string,
  key?: string,
  indexedKey?: IndexedWriteKey,
) {
  if (write.type !== 'assignment_expression') return;
  const assignment = callableAssignment(write);
  if (!assignment) return;
  const { left, right } = assignment;
  if (
    !directAssignment(write, alias) &&
    (!key || !guardedPropertyAssignment(write, alias, receiver, key, right))
  )
    return;
  if (!key)
    return left.type === 'identifier' && canonicalTypeScriptName(left.text) === receiver
      ? right
      : undefined;
  const destination = callableSource(left, false, indexedKey);
  if (destination?.receiver === receiver && destination.key === key) return right;
}

/** Use the binding's source range for a data property. A same-named
 * binding in a different lexical scope owns a different literal. */
export function literalValueKey(owner: Range, key: string) {
  return sourceRangeKey(owner) + '.' + key;
}

// Only reads of a data property leave the container private.
function literalDataRead(parent: SyntaxNode | null) {
  return (
    parent?.type === 'type_query' ||
    parent?.type === 'class_heritage' ||
    parent?.type === 'extends_clause' ||
    parent?.type === 'variable_declarator' ||
    parent?.type === 'new_expression' ||
    parent?.type === 'arguments' ||
    parent?.type === 'binary_expression'
  );
}

function literalInvocation(member: SyntaxNode | null | undefined) {
  if (member?.type !== 'member_expression' && member?.type !== 'subscript_expression') return;
  const target = outerParenthesizedExpression(member);
  const site = target.parent;
  if (site?.type === 'call_expression' && site.childForFieldName('function')?.id === target.id)
    return site;
  if (
    (site?.type === 'jsx_opening_element' || site?.type === 'jsx_self_closing_element') &&
    site.childForFieldName('name')?.id === member.id
  )
    return site;
}

export interface LiteralReceivers<Scope> {
  readonly builtinAssign?: (scope: Scope) => boolean;
  readonly storedCallback?: (value: SyntaxNode, scope: Scope) => SyntaxNode | undefined;
  /** Numeric keys in scripts depend on the file's strictness. */
  readonly filePath?: string;
  readonly returned?: ReturnedCallables;
  readonly uses?: readonly LiteralUse<Scope>[];
  readonly bodyOf: (scope: Scope) => Scope;
  readonly stableParameterGuard?: (
    scope: Scope,
    condition: SyntaxNode | null,
  ) => ReturnType<typeof conditionName>;
  readonly firstLiteralRead?: (scope: Scope, owner: Scope) => number;
  readonly argumentReads?: (scope: Scope, owner: Scope) => readonly SyntaxNode[] | undefined;
  readonly omitRegistration?: (write: SyntaxNode) => void;
  readonly argumentSource?: (
    scope: Scope,
    right: SyntaxNode,
    selected?: SyntaxNode,
  ) => { inScope: ScopeId; name: string; atRange: Range };
  readonly literalActivation?: (
    scope: Scope,
    owner: Scope,
    access: SyntaxNode,
    repeated?: SyntaxNode[],
  ) => SyntaxNode | undefined;
  readonly stableBinding?: (
    value: SyntaxNode,
    scope: Scope,
  ) => { owner: Scope; name: string; read?: SyntaxNode; value?: SyntaxNode } | undefined;
  readonly indexedCalls?: IndexedCalls;
  readonly writtenKey?: (member: SyntaxNode, scope: Scope) => string | undefined;
  readonly indexedWriteKey?: IndexedWriteKey;
  readonly originalLiteral?: (
    scope: Scope,
    name: string,
    at: SyntaxNode,
  ) => { initial: SyntaxNode; reset: SyntaxNode } | undefined;
  readonly names?: ReadonlySet<string>;
  /** Candidate invocations. A stable private receiver supplies the method. */
  readonly wrappers?: Map<number, SyntaxNode | undefined>;
  readonly defaultWrapper?: { node: SyntaxNode; scope: Scope };
  changedMethods?: Map<string, Map<Scope, MemberWrites>>;
}

export type LiteralUse<Scope> =
  | { node: SyntaxNode; scope: Scope }
  | { receiver: number; node: SyntaxNode; method?: SyntaxNode; atScope: Scope }
  | { declaration: Scope; node: SyntaxNode; method: SyntaxNode; atScope: Scope };

type CapturedWriter<Scope> = Extract<LiteralUse<Scope>, { receiver: number }> & {
  effect: NonNullable<ReturnType<typeof writtenMethod>>;
  key: string;
  name: string;
};

type LiteralReplacement = {
  method: SyntaxNode;
  value: SyntaxNode;
  statement?: SyntaxNode;
  writerKey?: string;
  preservesFields?: boolean;
};
type MutationWindow = { first: number; afterWrite: number; replacement?: LiteralReplacement };
type OrderedMutation = MutationWindow & {
  second?: number;
  latest?: LiteralReplacement;
  // Undefined for one writer, null when competing stores cannot be ordered.
  otherWriter?: LiteralReplacement | null;
};
type GuardedStore = { key: string; whenTruthy?: LiteralReplacement };
type MethodMutation = OrderedMutation & {
  root: number;
  keys: Set<string | undefined>;
  delegate?: string;
  getter?: boolean;
  deferred?: boolean;
  returned?: SyntaxNode;
  external?: boolean;
  // A second receiver effect or an untracked use can replace even the writer.
  unknownAt?: number;
  isolatedWriter?: true;
  guarded?: GuardedStore;
  preservesKeys?: boolean;
  restoredBy?: SyntaxNode;
  retargeted?: boolean;
  indirect?: boolean;
  additionalKeys?: Set<string>;
};

function memberWrite(write: SyntaxNode, at: number): MemberWrite {
  const path = expressionBranch(write);
  if (!path || path.opposite) return at;
  const test = propertyValueNode(path.statement.childForFieldName('condition') ?? undefined);
  if (!test || literalCondition(test) === true) return at;
  const value = propertyValueNode(write.childForFieldName('right') ?? undefined);
  return {
    at,
    from: write.endIndex,
    until: path.statement.endIndex,
    inline: value?.type === 'arrow_function' || value?.type === 'function_expression',
  };
}

function noteMemberWrite(
  times: MemberWrites,
  key: string | undefined,
  write: MemberWrite,
  local = true,
) {
  const prior = times.get(key);
  const at = local ? literalWriteOffset(write) : 0;
  if (typeof write === 'object' && prior === undefined)
    times.set(key, local ? write : { ...write, at });
  else times.set(key, Math.min(literalWriteOffset(prior), at));
}

function memberWriteTimes<Scope>(
  event: AliasWrite<Scope>,
  local: boolean,
  previous?: MemberWrites,
  writtenKey?: LiteralReceivers<Scope>['writtenKey'],
  record?: RetainedLiteral<Scope>,
) {
  if (!event.write || !event.read || event.assignment) return previous;
  if (event.activated && event.write.type === 'pair') {
    const times = previous ?? new Map<string | undefined, MemberWrite>();
    noteMemberWrite(times, literalKey(event.write), event.at, local);
    return times;
  }
  const member = outerParenthesizedExpression(event.read).parent;
  if (member?.type !== 'member_expression' && member?.type !== 'subscript_expression')
    return previous;
  if (member.parent?.childForFieldName('object')?.id === member.id) return previous;
  const key = literalMemberName(member) ?? writtenKey?.(member, event.scope);
  const times: MemberWrites = previous ?? new Map();
  const at = local ? event.write.endIndex : 0;
  // A later possible store ends this assignment's evidence. A future
  // definite store can still establish a new value on the same object.
  if (record && key === undefined) {
    record.unknownWrites ??= [];
    record.unknownWrites.push(event);
  }
  const prior = key && record?.mutations?.get(key)?.at(-1);
  if (prior) prior.invalidatedAt ??= at;
  noteMemberWrite(times, key, key === undefined ? at : memberWrite(event.write, at));
  return times;
}

function literalMemberName(member: SyntaxNode) {
  return propertyName(member.childForFieldName('property') ?? member.childForFieldName('index'));
}

// Module variables own graph methods. Their real writes, including a
// conditional assignment's extent, decide when that declaration is visible.
function moduleLiteralDeclaration(literal: SyntaxNode) {
  const declaration = literal.parent;
  if (declaration?.type !== 'variable_declarator') return;
  const parent = declaration.parent?.parent;
  if (parent?.type === 'program' || parent?.type === 'export_statement') return declaration;
}

function recordModuleWrites(literal: SyntaxNode, keys: MemberWrites, facts: ReceiverFacts) {
  const declaration = moduleLiteralDeclaration(literal);
  if (!declaration) return;
  const name = declaration.childForFieldName('name');
  if (!name) return;
  const binding = sourceRangeKey(nodeToCapture('@declaration.name', name).range);
  const replaced = (facts.replacedLiteralMembers ??= {});
  for (const key of keys.keys()) replaced[key === undefined ? binding : binding + '.' + key] = true;
}

function invokesMember(member: SyntaxNode) {
  const target = outerParenthesizedExpression(member);
  const call = target.parent;
  return call?.type === 'call_expression' && call.childForFieldName('function')?.id === target.id;
}

function simpleLiteralParameters(method: SyntaxNode) {
  const first = method.firstChild;
  if (method.type === 'method_definition') {
    if (first?.type !== 'property_identifier' && !propertyName(first)) return false;
  } else if (first?.type !== 'function') return false;
  const params = method.childForFieldName('parameters');
  return (
    params?.namedChildCount === 0 ||
    (params?.namedChildCount === 1 &&
      params.firstNamedChild?.childForFieldName('pattern')?.type === 'this')
  );
}

function singleLiteralStatement(method: SyntaxNode, expression: SyntaxNode, value?: SyntaxNode) {
  if (!simpleLiteralParameters(method)) return false;
  const body = method.childForFieldName('body');
  if (!body || expression.parent?.parent?.id !== body.id) return false;
  if (body.namedChildCount === 1) return true;
  // A local key can be declared immediately before a computed store.
  const first = body.firstNamedChild;
  return !!(
    value &&
    first &&
    body.namedChildCount === 2 &&
    inertDeclaration(first, canonicalTypeScriptName(value.text))
  );
}

// A single, synchronous assignment can identify a replacement. Any other
// effect still invalidates copies of the previous member.
export function literalReplacement(
  method: SyntaxNode,
  write: SyntaxNode,
  declaredKey = false,
): LiteralReplacement | undefined {
  if (write.type !== 'assignment_expression') return;
  const expression = outerParenthesizedExpression(write);
  if (expression.parent?.type !== 'expression_statement') return;
  const value = write.childForFieldName('right');
  if (
    value?.type === 'identifier' &&
    singleLiteralStatement(method, expression, declaredKey ? value : undefined)
  )
    return { method, value };
}

function installedLiteralValue(root: SyntaxNode, at: number, effect: LiteralReplacement) {
  const owner = root.parent?.parent?.parent;
  const statement = effect.statement;
  return (
    owner?.type === 'statement_block' &&
    statement?.parent?.id === owner.id &&
    statement.startIndex >= root.endIndex &&
    statement.endIndex <= at
  );
}

// The writer reads this binding when it runs. A name in the receiving
// scope is usable only if it denotes the same stable declaration.
function installedBinding<Scope>(
  invoked: LiteralReplacement,
  scope: Scope,
  origin: Scope,
  lookup: (scope: Scope, name: string) => Scope | undefined,
  changed: Map<Scope, Map<string, Change>>,
  bound = false,
) {
  const key = canonicalTypeScriptName(invoked.value.text);
  const owner = lookup(scope, key);
  if (!owner || key === 'arguments' || lookup(origin, key) !== owner) return;
  if (invoked.method.type === 'function_declaration') {
    const id = invoked.method.childForFieldName('name');
    const declaration = id && lookup(scope, canonicalTypeScriptName(id.text));
    if (!declaration || lookup(declaration, key) !== owner) return;
  }
  const edit = changed.get(owner)?.get(key);
  if (!edit?.reassigned && !(bound && edit)) return invoked.value;
}

function returnsClosure(body: SyntaxNode | null) {
  if (body?.namedChildCount !== 1) return false;
  const statement = body.firstNamedChild;
  if (statement?.type !== 'return_statement') return false;
  const type = statement.firstNamedChild?.type;
  return type === 'arrow_function' || type === 'function_expression';
}

function isolatedStore(
  method: SyntaxNode,
  assignment: SyntaxNode | null,
  key: string | undefined,
  direct?: LiteralReplacement,
) {
  if (!key) return direct?.method.id;
  if (
    direct ||
    assignment?.type !== 'assignment_expression' ||
    assignment.childForFieldName('right')?.type !== 'identifier' ||
    !simpleLiteralParameters(method)
  )
    return;
  const statement = outerParenthesizedExpression(assignment).parent;
  if (statement?.parent?.id === method.childForFieldName('body')?.id) return method.id;
}

export function localReceiverAlias(node: SyntaxNode) {
  if (node.type !== 'this') return;
  const value = outerParenthesizedExpression(node);
  const binding = value.parent;
  if (
    binding?.type !== 'variable_declarator' ||
    binding.childForFieldName('value')?.id !== value.id
  )
    return;
  const alias = binding.childForFieldName('name');
  if (alias?.type === 'identifier') return alias;
}

// A synchronous method may bind a receiver and a key or callback before
// its only store. Returning the same receiver introduces no further effects.
function receiverAliasStore(method: SyntaxNode, alias: SyntaxNode) {
  const declaration = alias.parent?.parent;
  const body = method.childForFieldName('body');
  if (!body || !declaration || !simpleLiteralParameters(method)) return;
  let statement = body.lastNamedChild;
  if (statement?.type === 'return_statement') {
    const result = statement.firstNamedChild;
    if (
      result?.type !== 'identifier' ||
      canonicalTypeScriptName(result.text) !== canonicalTypeScriptName(alias.text)
    )
      return;
    statement = statement.previousNamedSibling;
  }
  if (statement?.type !== 'expression_statement') return;
  const first = body.firstNamedChild;
  const prior = statement.previousNamedSibling;
  if (!first || !prior || (first.id !== prior.id && prior.previousNamedSibling?.id !== first.id))
    return;
  if (declaration.id !== first.id && declaration.id !== prior.id) return;
  const assignment = propertyValueNode(statement.firstNamedChild ?? undefined);
  if (
    assignment?.type !== 'assignment_expression' &&
    assignment?.type !== 'augmented_assignment_expression'
  )
    return;
  const member = propertyValueNode(assignment.childForFieldName('left') ?? undefined);
  const receiver = propertyValueNode(member?.childForFieldName('object') ?? undefined);
  const value = assignment.childForFieldName('right');
  if (!member || !value || receiver?.type !== 'identifier') return;
  return { receiver, member, value, assignment, first, prior };
}

// A self-copy or a short-circuited store keeps an existing data callback.
// Accessors, intervening writes and unproven initializers must still invalidate it.
function preservesTruthyMember(
  store: NonNullable<ReturnType<typeof receiverAliasStore>>,
  name: string,
  key: string,
) {
  const { assignment, value } = store;
  const operator = assignment.childForFieldName('operator')?.type;
  if (operator === '||=' || operator === '??=') return true;
  const source = callableSource(value, false);
  if (
    assignment.type === 'assignment_expression' &&
    source?.receiver === name &&
    source.key === key
  )
    return true;
}

function receiverWriteName(method: SyntaxNode) {
  const field = method.type === 'function_expression' ? method.parent : method;
  const label = field?.childForFieldName('name') ?? field?.childForFieldName('key');
  return label?.type === 'identifier' && method.type === 'function_declaration'
    ? canonicalTypeScriptName(label.text)
    : propertyName(label ?? null);
}

// A returned receiver can be stored or mutated by the caller.
function returnsReceiver(node: SyntaxNode, method: SyntaxNode) {
  if (node.type !== 'this') return;
  const parent = outerReference(node).parent;
  if (
    parent?.type === 'return_statement' &&
    parent.parent?.id === method.childForFieldName('body')?.id
  )
    return method;
}

function directReceiverStore(statement: SyntaxNode) {
  if (statement.type !== 'expression_statement') return;
  const assignment = statement.firstNamedChild;
  if (assignment?.type !== 'assignment_expression') return;
  const member = assignment.childForFieldName('left');
  const value = assignment.childForFieldName('right');
  if (!member || value?.type !== 'identifier') return;
  const receiver = member.childForFieldName('object');
  if (receiver?.type !== 'this') return;
  const key = literalMemberName(member);
  if (key) return { value, key, receiver };
}

function storedReceiver(prior: SyntaxNode | null, read: SyntaxNode, value: SyntaxNode) {
  if (!prior) return read.type === 'this';
  const alias = prior.firstNamedChild;
  const name = alias?.childForFieldName('name');
  if (
    prior.firstChild?.type !== 'const' ||
    prior.namedChildCount !== 1 ||
    alias?.childForFieldName('value')?.type !== 'this' ||
    name?.type !== 'identifier' ||
    read.type !== 'identifier'
  )
    return false;
  const receiver = canonicalTypeScriptName(name.text);
  return (
    receiver === canonicalTypeScriptName(read.text) &&
    (value.type !== 'identifier' || canonicalTypeScriptName(value.text) !== receiver)
  );
}

type IdentityMethod = {
  method: SyntaxNode;
  self: true;
  key?: never;
  write?: never;
  read?: never;
  from?: never;
};

// A method may install a sibling as another writer. Only a single store
// and an optional inert return can be replayed at the invocation site.
function methodStore(method: SyntaxNode): IdentityMethod | ReturnType<typeof methodAssignment> {
  if (!simpleLiteralParameters(method)) return;
  const body = method.childForFieldName('body');
  if (!body || body.namedChildCount > 3) return;
  let statement = body.lastNamedChild;
  const self = statement?.type === 'return_statement' && statement.firstNamedChild?.type === 'this';
  if (statement?.type === 'return_statement') {
    if (!self && statement.firstNamedChild?.type !== 'string') return;
    statement = statement.previousNamedSibling;
    if (self && !statement) return { method, self };
  }
  return methodAssignment(method, statement, self);
}

function methodAssignment(method: SyntaxNode, statement: SyntaxNode | null, self: boolean) {
  if (
    statement?.type !== 'expression_statement' ||
    statement.previousNamedSibling?.previousNamedSibling
  )
    return;
  const write = statement.firstNamedChild;
  if (write?.type !== 'assignment_expression') return;
  const member = write.childForFieldName('left');
  const read = member?.childForFieldName('object');
  const value = write.childForFieldName('right');
  if (!read || member.type !== 'member_expression' || !value) return;
  const key = literalMemberName(member);
  if (!key || !storedReceiver(statement.previousNamedSibling, read, value)) return;
  if (value.type === 'identifier') return { method, write, read, key, self };
  if (value.type !== 'member_expression' || value.childForFieldName('object')?.type !== 'this')
    return;
  const from = literalMemberName(value);
  if (from) return { method, write, read, key, from, self };
}

// Only the last store survives a straight-line sequence on one field.
// Bound the scan because the capture pass visits every receiver use.
function receiverStoreBeforeReturn(method: SyntaxNode) {
  const body = method.childForFieldName('body');
  if (!body || body.namedChildCount < 2 || body.namedChildCount > 9) return;
  const last = body.lastNamedChild;
  if (
    last?.type !== 'return_statement' ||
    last.firstNamedChild?.type !== 'this' ||
    !simpleLiteralParameters(method)
  )
    return;
  const prior = previousWriteStatement(last);
  const stored = prior && directReceiverStore(prior);
  if (!prior || !stored) return;
  for (let stmt = previousWriteStatement(prior); stmt; stmt = previousWriteStatement(stmt)) {
    if (directReceiverStore(stmt)?.key !== stored.key) return;
  }
  return { method, ...stored };
}

function writtenMethod<Scope>(
  { node, method, atScope }: Extract<LiteralUse<Scope>, { atScope: Scope }>,
  writtenKey?: LiteralReceivers<Scope>['writtenKey'],
  alias?: {
    receiver: SyntaxNode;
    replacement?: LiteralReplacement;
    guarded?: GuardedStore;
  } | null,
) {
  if (!method || (node.type !== 'this' && node.type !== 'identifier')) return;
  const name = receiverWriteName(method);
  if (!name) return;
  const returned = returnsReceiver(node, method);
  if (alias === null || returned)
    return {
      name,
      write: true,
      key: undefined,
      getter: method.firstChild?.type === 'get',
      deferred: !!returned,
      returned,
    };
  node = alias?.receiver ?? outerParenthesizedExpression(node);
  const member = node.parent;
  if (member?.childForFieldName('object')?.id !== node.id) return;
  const target = outerParenthesizedExpression(member);
  const assignment = target.parent;
  const write =
    (assignment?.type === 'assignment_expression' ||
      assignment?.type === 'augmented_assignment_expression') &&
    assignment.childForFieldName('left')?.id === target.id;
  if (!write && !invokesMember(member)) return;
  const literal = literalMemberName(member);
  const key = literal ?? (write ? writtenKey?.(member, atScope) : undefined);
  const stored = receiverStoreBeforeReturn(method);
  const direct =
    stored ??
    alias?.replacement ??
    (write ? literalReplacement(method, assignment, !literal && !!key) : undefined);
  return {
    name,
    key: alias?.guarded && !alias.guarded.whenTruthy ? undefined : key,
    guarded: alias?.guarded,
    write,
    getter: method.firstChild?.type === 'get',
    replacement: key ? direct : undefined,
    returned: stored?.method,
    isolatedStore: isolatedStore(method, assignment, key, direct),
    deferred:
      write &&
      !direct &&
      returnsClosure(method.childForFieldName('body')) &&
      simpleLiteralParameters(method),
  };
}

// An unproved call still identifies a possible assigned value. Only a
// definite zero-argument call can supply the assignment's position.
function recordReplacement(
  span: MethodMutation,
  member: SyntaxNode,
  at: number,
  definite: boolean,
  activation?: SyntaxNode,
) {
  const first = span.first;
  span.first = Math.min(first, at);
  if (!span.replacement) return;
  const call = outerParenthesizedExpression(member).parent;
  const store =
    definite &&
    (!span.guarded || first === Infinity) &&
    call?.childForFieldName('arguments')?.namedChildCount === 0
      ? invocationStatement(invocationSite(activation ?? call))
      : undefined;
  if (first !== Infinity) {
    const previous =
      span.second === undefined ? span.replacement.statement : span.latest?.statement;
    span.second = Math.min(span.second ?? Infinity, Math.max(at, first));
    // Hoisted closures are visited before direct calls. Compare their
    // activation statements, which can arrive in either order.
    const ordered =
      store &&
      previous &&
      previous.parent?.id === store.parent?.id &&
      (previous.endIndex <= at || store.endIndex <= previous.startIndex);
    span.latest = ordered
      ? { ...span.replacement, statement: previous.startIndex > at ? previous : store }
      : undefined;
  }
  if (at < first) span.replacement.statement = store;
}

// A call can return a deferred writer or the receiver itself. Neither
// can be used through the result of a discarded call.
function discardsResult(call: SyntaxNode, activation?: SyntaxNode) {
  const use = outerReference(call).parent;
  if (use?.type === 'expression_statement') return true;
  return (
    !!activation &&
    (use?.type === 'arrow_function' || use?.type === 'return_statement') &&
    outerReference(activation).parent?.type === 'expression_statement'
  );
}

function latestOtherWriter(
  prior: LiteralReplacement | null | undefined,
  current: LiteralReplacement,
) {
  return prior?.statement &&
    current.statement &&
    prior.statement.startIndex > current.statement.startIndex
    ? prior
    : current;
}

// A read between the first two stores can see only the first value.
// Afterwards use the last value only if all stores are definite siblings.
function combineMethods(
  prior: OrderedMutation | undefined,
  method: MethodMutation,
): OrderedMutation {
  if (!prior || prior === method) return method;
  const previous = prior.second === undefined ? prior.replacement : prior.latest;
  const current = method.second === undefined ? method.replacement : method.latest;
  const a = previous?.statement;
  const b = current?.statement;
  let latest: LiteralReplacement | undefined;
  let otherWriter: LiteralReplacement | null = null;
  if (a && b && a.parent?.id === b.parent?.id && a.id !== b.id) {
    // Keep the latest store from a different writer if this one was disabled.
    const later = a.startIndex < b.startIndex;
    latest = later ? current : previous;
    otherWriter = later ? previous : latestOtherWriter(prior.otherWriter, current);
  }
  return {
    otherWriter,
    first: Math.min(prior.first, method.first),
    afterWrite: Math.min(prior.afterWrite, method.afterWrite),
    replacement: prior.first < method.first ? prior.replacement : method.replacement,
    second: Math.min(
      prior.second ?? Infinity,
      method.second ?? Infinity,
      Math.max(prior.first, method.first),
    ),
    latest,
  };
}

function replacementAt(effect: OrderedMutation | undefined, before: number) {
  return effect?.second !== undefined && before >= effect.second
    ? effect.latest
    : effect?.replacement;
}

function writerChange(
  times: ReadonlyMap<string | undefined, OrderedMutation>,
  writer: LiteralReplacement,
) {
  if (!writer.writerKey || !writer.statement) return;
  const change = times.get(writer.writerKey);
  return change && change.first < writer.statement.startIndex ? change : undefined;
}

// A stable setter can repeatedly install the same non-writer. If a
// different setter could have run in between, the first store is insufficient.
function inertReplacement(
  root: SyntaxNode,
  times: ReadonlyMap<string | undefined, OrderedMutation>,
  change: OrderedMutation,
  before: number,
) {
  const value = change.replacement;
  if (!value?.preservesFields || !installedLiteralValue(root, before, value)) return;
  if (change.second === undefined || change.second >= before) return value;
  if (
    change.otherWriter === undefined &&
    change.latest &&
    value.writerKey &&
    !times.has(value.writerKey)
  )
    return value;
}

// A call can still target the replacement, but its original body cannot
// supply an assignment after another method has overwritten it.
function activeAssignment(
  root: SyntaxNode,
  times: ReadonlyMap<string | undefined, OrderedMutation>,
  effect: OrderedMutation,
  candidate: LiteralReplacement,
) {
  const { statement } = candidate;
  const change = writerChange(times, candidate);
  if (!change || !statement) return candidate;
  const installed = inertReplacement(root, times, change, statement.startIndex);
  if (!installed) return true;
  // If the installer was itself disabled, the original writer still ran.
  // A further dependency needs separate proof, so leave it unresolved.
  const prior = writerChange(times, installed);
  if (prior) {
    const earlier = inertReplacement(root, times, prior, change.first);
    return earlier && !writerChange(times, earlier) ? candidate : true;
  }
  return beforeDisabledWriter(root, times, effect, change.first, statement);
}

function beforeDisabledWriter(
  root: SyntaxNode,
  times: ReadonlyMap<string | undefined, OrderedMutation>,
  effect: OrderedMutation,
  disabledAt: number,
  statement: SyntaxNode,
) {
  const other = effect.otherWriter;
  if (
    other?.statement &&
    other.statement.startIndex > disabledAt &&
    other.statement.endIndex <= statement.startIndex
  )
    return writerChange(times, other) ? true : other;

  // With a single writer, every invocation after its replacement is inert.
  // The field still holds its initializer or the one earlier definite store.
  const sameWriter = other === undefined;
  if (effect.first === statement.startIndex || (sameWriter && disabledAt < effect.first))
    return false;
  if (
    (effect.second === statement.startIndex || (sameWriter && (effect.second ?? 0) > disabledAt)) &&
    effect.replacement &&
    !writerChange(times, effect.replacement) &&
    installedLiteralValue(root, disabledAt, effect.replacement)
  )
    return effect.replacement;
  return true;
}

/** Fold each method once, irrespective of its call count. A closure or
 * a computed write can invalidate a copy without identifying its new target. */
function appliedWrites(methods: ReadonlyMap<string, MethodMutation>) {
  const changes = new Map<number, Map<string | undefined, OrderedMutation>>();
  for (const method of methods.values()) {
    const { root, first, keys } = method;
    if (first === Infinity) continue;
    const times = changes.get(root) ?? new Map<string | undefined, OrderedMutation>();
    for (const key of keys) times.set(key, combineMethods(times.get(key), method));
    changes.set(root, times);
  }
  return (root: SyntaxNode, key: string, afterWrite: boolean, before: number, invoking = false) => {
    const times = changes.get(root.id);
    if (!times) return false;
    const reaches = (span?: MutationWindow) => {
      const at = afterWrite ? span?.afterWrite : span?.first;
      return at !== undefined && at < Infinity && (invoking ? at < before : at <= before);
    };
    const effect = times.get(key);
    if (reaches(times.get(undefined))) return true;
    if (!reaches(effect)) return false;
    // The receiver and method are read before this call executes its body.
    if (before === Infinity || before > (methods.get(root.id + ':')?.unknownAt ?? Infinity))
      return true;
    const replacement = replacementAt(effect, invoking ? before - 1 : before);
    return replacement && installedLiteralValue(root, before, replacement)
      ? activeAssignment(root, times, effect, replacement)
      : true;
  };
}

function unannotatedLiteral(
  root: SyntaxNode,
  hasDeclaredType?: (declaration: SyntaxNode) => boolean,
) {
  const declaration = outerParenthesizedExpression(root).parent;
  if (
    declaration?.type === 'variable_declarator' &&
    declaration.parent &&
    !declaration.childForFieldName('type') &&
    !hasDeclaredType?.(declaration.parent)
  )
    return declaration;
}

type ChoiceRoots = readonly (SyntaxNode | undefined)[];
type ChoiceSources<Scope> = Map<Scope, Map<string, ChoiceRoots>>;
type AssignedField = PropertyChange & { key: string; value: SyntaxNode; invalidatedAt?: number };
type RetainedLiteral<Scope> = {
  source?: string;
  alias: SyntaxNode;
  reset?: LiteralCopy<Scope>;
  transfers?: Map<string, SyntaxNode | null>;
  transferWrites?: Map<string, OrderedMutation> | null;
  earliestWrite?: number;
  mutations?: Map<string, AssignedField[]>;
  activatedKeys?: Set<string>;
  unknownWrites?: AliasWrite<Scope>[];
  patternWrite?: boolean;
  installed?: Map<string, OrderedMutation>;
  lastUnknownCall?: number;
  localWriterEffects?: boolean;
  positions?: { cursors: Map<readonly unknown[], number> };
  uncertain?: MemberWrites;
};

// Only a private, local write history gives an upper bound on all
// possible stores. A captured alias can be invoked out of source order.
function lastPossibleStore<Scope>(copy: LiteralCopy<Scope>, key: string | undefined) {
  const record = copy.retained;
  if (copy.nested || record?.source || record?.transfers || !record?.uncertain?.has(key))
    return Infinity;
  const edit = copy.writes?.at(-1);
  return edit?.activated ? edit.at : (edit?.write?.endIndex ?? Infinity);
}

// A saved callback and a later call can see different values of the same
// member. Histories are already ordered by the receiver's write pass.
function retainedField<Scope>(record: RetainedLiteral<Scope>, key: string, at: number) {
  const edits = record.mutations?.get(key);
  if (!edits) return;
  if (edits.length === 1) return edits[0].at <= at ? edits[0] : undefined;
  record.positions ??= { cursors: new Map() };
  return edits[partitionPoint(record.positions, edits, (edit) => edit.at <= at) - 1];
}

function firstPropertyWrite<Scope>(
  writes: MemberWrites,
  key?: string,
  record?: RetainedLiteral<Scope>,
  at = 0,
) {
  const unknown = literalWriteOffset(writes.get(undefined));
  const first = Math.min(literalWriteOffset(writes.get(key)), unknown);
  if (!first || first > at || !key || !record?.mutations) return first;
  const edit = retainedField(record, key, at);
  if (!edit || edit.at <= first || at >= (edit.invalidatedAt ?? Infinity)) return first;
  // An unknown key may overwrite any field. A later definite store wins
  // only until the next such write, even through another private alias.
  if (unknown <= at) {
    const writes = record.unknownWrites;
    if (!writes) return first;
    record.positions ??= { cursors: new Map() };
    const end = partitionPoint(record.positions, writes, (event) => event.at < at);
    if ((writes[end - 1]?.at ?? 0) >= edit.at) return first;
  }
  return Infinity;
}

// A fresh data literal can only be observed after evaluation reaches
// an operation that may run user code. A property initializer or a flag
// outside the lexical model can itself be a getter.
function passiveRecord<Scope>(
  scope: Scope,
  entries: ReadonlyMap<string, SyntaxNode>,
  lookup: (scope: Scope, name: string) => Scope | undefined,
  own?: SyntaxNode,
) {
  for (const entry of entries.values()) {
    if (own && entry.parent?.id !== own.id) return false;
    if (entry.type === 'pair' && entry.childForFieldName('key')?.type !== 'property_identifier')
      return false;
    const target = literalCallable(entry);
    if (!target || !lookup(scope, canonicalTypeScriptName(target.text))) return false;
  }
  return true;
}

type MethodResult = { root: SyntaxNode; method: SyntaxNode; callback: SyntaxNode | null };
type MethodChoices = [SyntaxNode, SyntaxNode];
type MethodSelection = SyntaxNode | MethodChoices | null;

/** Resolve object methods and data fields only after checking all uses of
 * the root. A later write or escape can invalidate an earlier closure. */
function captureNestedLiterals<Scope>(
  uses: readonly LiteralUse<Scope>[],
  {
    bodyOf,
    firstLiteralRead,
    stableParameterGuard,
    storedCallback,
    argumentReads,
    argumentSource,
    literalActivation,
    returned,
    indexedCalls,
    stableBinding,
    writtenKey,
  }: LiteralReceivers<Scope>,
  lookup: (scope: Scope, name: string) => Scope | undefined,
  {
    objects,
    fields,
    changed,
    copied,
    choices,
    transfers,
    captured,
    spreadOwners,
    spreadCopies,
    selectedMethods,
    copiedMethods,
    methodResults,
    snapshots,
  }: {
    objects: Map<string, Map<Scope, SyntaxNode>>;
    fields: Map<number, ReturnType<typeof literalBindings>>;
    changed: Map<Scope, Map<string, Change>>;
    choices?: ChoiceSources<Scope>;
    copied?: Map<number, LiteralCopy<Scope>>;
    transfers: boolean;
    captured?: Map<number, CapturedWriter<Scope>>;
    spreadOwners?: Map<string, SyntaxNode>;
    spreadCopies?: Map<number, number[]>;
    selectedMethods?: Map<number, SyntaxNode>;
    copiedMethods?: Map<number, MethodSelection>;
    methodResults?: Map<number, MethodResult>;
    snapshots?: {
      observe(node: SyntaxNode, scope: Scope): void;
      finish(passive: PassiveSnapshotCall<Scope>): void;
    };
  },
  facts: ReceiverFacts,
  hasDeclaredType?: (declaration: SyntaxNode) => boolean,
) {
  const unsafe = new Set<number>();
  // One local alias with no stores or escapes leaves its receiver untouched.
  let receiverUsers: Map<number, 'single' | 'alias' | 'multiple'> | undefined;
  type NamedWriter = NonNullable<ReturnType<typeof writtenMethod>>;
  let writers: Map<string, Map<Scope, NamedWriter | undefined>> | undefined;
  type Delegate = {
    owner: Scope;
    key: string;
    site: string;
    proof?: NonNullable<ReceiverFacts['nestedLiterals']>[string] | null;
  };
  let delegates: Map<string, Delegate | undefined> | undefined;
  let linked: Set<number> | undefined;
  let mutations: Map<string, MethodMutation> | undefined;
  let guardedWriters = false;
  type Invocation = {
    root: SyntaxNode;
    call: SyntaxNode;
    key: string;
    local: boolean;
    writer?: true;
    originalMethod?: true;
    capturedWriter?: boolean;
    afterWrite?: number;
  };
  type IndexedField = NonNullable<ReceiverFacts['nestedLiterals']>[string]['indexedField'];
  const pending: Array<
    | Invocation
    | { root: SyntaxNode; call: SyntaxNode; key: string; later: SyntaxNode }
    | {
        root: SyntaxNode;
        key: string;
        target: string;
        owner: Scope;
        call?: SyntaxNode;
        shorthand?: SyntaxNode;
        savedValue?: boolean | 'writer';
      }
    | {
        root: SyntaxNode;
        call: SyntaxNode;
        inner: SyntaxNode;
        indexedField?: IndexedField;
        owner?: Scope;
      }
  > = [];
  let shorthand: Map<number, SyntaxNode> | undefined;
  let invoked: Set<number> | undefined;
  function writerField(root: number, key: string) {
    const effects = mutations?.get(root + ':');
    if (!effects?.indirect) return false;
    return (
      effects.additionalKeys?.has(key) ||
      !effects.keys.has(key) ||
      mutations?.get(root + ':' + key)?.external
    );
  }

  // Module-level named fields and unchanged Object.assign sources already
  // have a registration on the original receiver. Publishing the property
  // too would introduce a second callee for the same read.
  function ownsDataCall(
    declaration: SyntaxNode,
    inner: SyntaxNode,
    owner: Scope,
    name: SyntaxNode,
  ) {
    if (declaration.parent?.parent?.type !== 'statement_block') {
      const field = inner.parent;
      return (
        field?.type === 'pair' && field.childForFieldName('key')?.type !== 'property_identifier'
      );
    }
    const edit = changed.get(owner)?.get(canonicalTypeScriptName(name.text));
    return !(edit?.spreadReadsOnly && !edit.written && edit.read?.parent?.type === 'arguments');
  }

  function recordDataProperty(
    root: SyntaxNode,
    owner: Scope,
    key: string,
    inner: SyntaxNode,
    call?: SyntaxNode,
  ) {
    const declaration = unannotatedLiteral(root, hasDeclaredType);
    if (!declaration) return;
    // A spread takes a value from a preceding initializer. It has no
    // field declaration at the destination to carry the original value.
    const inherited = inner.startIndex < root.startIndex;
    const identifier = declaration.childForFieldName('name');
    if (identifier?.type !== 'identifier') return;
    if (call && !inherited && !ownsDataCall(declaration, inner, owner, identifier)) return;
    const value =
      inner.type === 'member_expression'
        ? qualifiedHeritageName(inner)
        : (storedCallback?.(inner, owner) ?? capturedValue(inner, owner, lookup, changed, false));
    if (!value) return;
    const range = nodeToCapture('@reference.value-ref', identifier).range;
    const target = typeof value === 'string' ? value : canonicalTypeScriptName(value.text);
    if (delegates && call && !inherited && typeof value !== 'string')
      recordDelegate(root, owner, target, call);
    pending.push({
      root,
      owner,
      call,
      shorthand: inner.type === 'shorthand_property_identifier' ? inner : undefined,
      key: literalValueKey(range, key),
      target,
      // A spread read can leave the initializer without an owner-scoped
      // registration. Select the stored value at its own declaration.
      savedValue:
        inherited ||
        !fields.get(root.id) ||
        (typeof value !== 'string' && value.id !== inner.id) ||
        (call && mutations && writerField(root.id, key) ? 'writer' : false),
    });
  }

  function returnsConstant(owner: Scope, value: SyntaxNode) {
    const fn = value.type === 'method_definition' ? value : argumentBinding(value, owner)?.value;
    if (!fn || !simpleLiteralParameters(fn)) return false;
    if (fn.childForFieldName('body')?.namedChildCount === 0) return true;
    const result = singleReturnExpression(fn);
    return result?.type !== 'object' && passiveInitializer(owner, result);
  }

  // An unknown callback can replace a sibling method through its receiver.
  // Only skip that invalidation when every field has a known, inert body.
  let constantRecords: Map<number, Map<string, SyntaxNode> | null> | undefined;
  function constantRecord(root: SyntaxNode, owner: Scope) {
    if (
      unsafe.has(root.id) ||
      mutations?.has(root.id + ':') ||
      returned?.dynamicScopes ||
      returned?.moduleWrites === 'dynamic'
    )
      return null;
    constantRecords ??= new Map();
    const known = constantRecords.get(root.id);
    if (known !== undefined) return known;
    // This is a read-only check. Registering assignment effects here can
    // invalidate a local callback that shadows a writer of the same name.
    const entries = literalBindings(root);
    const constant =
      entries &&
      entries.size === root.namedChildCount &&
      Array.from(entries.values()).every((field) => {
        const fn = literalCallable(field);
        return !!fn && returnsConstant(owner, fn);
      })
        ? entries
        : null;
    constantRecords.set(root.id, constant);
    return constant;
  }

  function inspectDirectMethod(
    root: SyntaxNode,
    call: SyntaxNode,
    field: SyntaxNode | undefined,
    owner: Scope,
    key: string,
  ) {
    const raw = field?.childForFieldName('value');
    const value = literalCallable(field);
    if (value?.type === 'identifier' || value?.type === 'shorthand_property_identifier') {
      if (field?.parent?.id !== root.id || !constantRecord(root, owner)) {
        invoked ??= new Set();
        invoked.add(root.id);
      }
      return recordDataProperty(root, owner, key, value, call);
    }
    if (raw && callableKinds.has(raw.type)) {
      // A declared type can expose a different signature from the initializer.
      const declaration = unannotatedLiteral(root, hasDeclaredType);
      if (!declaration) return;
      // A block-local function is published under its enclosing callable.
      if (
        call.childForFieldName('type_arguments') ||
        declaration.parent?.parent?.type === 'statement_block'
      )
        pending.push({ root, call, inner: root, owner });
    } else if (value?.type === 'method_definition') {
      pending.push({ root, call, inner: spreadMethodOwner(root, key), owner });
    } else unsafe.add(root.id);
  }

  function indexedConstructorKey(method: SyntaxNode | null | undefined) {
    if (method?.type !== 'new_expression' && method?.type !== 'variable_declarator') return;
    return indexedCalls?.get(
      sourceRangeKey(nodeToCapture('@reference.call.constructor', method).range),
    )?.name;
  }

  // prepareUse has already rejected receivers used by their own methods.
  // An unknown no-argument call on an object consisting only of those
  // methods cannot install a new callback. Leave just that call unbound.
  let passiveMethods: Set<number> | undefined;
  function inspectUnresolvedField(root: SyntaxNode, call: SyntaxNode | undefined) {
    if (call?.childForFieldName('arguments')?.namedChildCount !== 0) {
      unsafe.add(root.id);
      return;
    }
    if (passiveMethods?.has(root.id)) return;
    const entries = fields.get(root.id);
    if (!entries || copied?.has(root.id) || returned?.dynamicScopes) {
      unsafe.add(root.id);
      return;
    }
    for (const field of entries.values()) {
      if (field.type !== 'method_definition' || !literalCallable(field)) {
        unsafe.add(root.id);
        return;
      }
    }
    passiveMethods ??= new Set();
    passiveMethods.add(root.id);
  }

  function inspectField(
    node: SyntaxNode,
    root: SyntaxNode,
    owner: Scope,
    base: string,
    scope: Scope,
  ) {
    const field = node.parent;
    const method = field && outerParenthesizedExpression(field).parent;
    if (method?.type === 'jsx_closing_element' || method?.parent?.type === 'jsx_closing_element')
      return;
    const direct = literalInvocation(field);
    const call = literalInvocation(method);
    if (
      node.startIndex < root.endIndex ||
      (field?.type !== 'member_expression' &&
        (field?.type !== 'subscript_expression' ||
          field.childForFieldName('object')?.id !== node.id)) ||
      (!direct && !call && !literalDataRead(method))
    ) {
      unsafe.add(root.id);
      return;
    }
    const key =
      literalMemberName(field) ?? writtenKey?.(field, scope) ?? indexedConstructorKey(method);
    if (!key) return inspectUnresolvedField(root, direct);
    const copy = copied?.get(root.id);
    const entry = fields.get(root.id)?.get(key) ?? copy?.data?.get(key);
    if (direct) return inspectDirectMethod(root, direct, entry, copy?.owner ?? owner, key);
    if (!call && literalCallable(entry)?.type === 'method_definition') return;
    const inner =
      entry?.type === 'shorthand_property_identifier' ? entry : entry?.childForFieldName('value');
    if (
      inner?.type === 'identifier' ||
      inner?.type === 'shorthand_property_identifier' ||
      (inner?.type === 'member_expression' && method?.type === 'new_expression')
    ) {
      recordDataProperty(root, copy?.owner ?? owner, key, inner);
      return;
    }
    if (inner?.type === 'number' || inner?.type === 'string') return;
    // An accessor or an escaped nested object can change any sibling property.
    if (!call || !method || inner?.type !== 'object') {
      unsafe.add(root.id);
      return;
    }
    inspectNestedMethod(
      root,
      inner,
      method,
      call,
      field.type === 'subscript_expression' ? { base, key } : undefined,
    );
  }

  function inspectNestedMethod(
    root: SyntaxNode,
    inner: SyntaxNode,
    method: SyntaxNode,
    call: SyntaxNode,
    indexedField?: IndexedField,
  ) {
    if (unsafe.has(inner.id)) return;
    if (!fields.has(inner.id)) fields.set(inner.id, literalBindings(inner));
    const member = literalMemberName(method);
    if (!member) unsafe.add(root.id);
    else if (literalCallable(fields.get(inner.id)?.get(member))?.type === 'method_definition')
      pending.push({ root, call, inner, indexedField });
  }

  function precedingDataStore(statement: SyntaxNode, root: SyntaxNode) {
    let branch: SyntaxNode | null | undefined = statement;
    if (statement.type === 'if_statement') {
      const guard = statement.childForFieldName('condition');
      const then = statement.childForFieldName('consequence');
      if (!then || statement.childForFieldName('alternative') || !conditionName(guard)) return;
      branch = singleBranch(then);
    }
    const copy = copied?.get(root.id);
    const writes = copy?.writes;
    if (!copy || branch?.type !== 'expression_statement') return;
    const store = argumentStore(branch.firstNamedChild, copy.owner);
    if (!store) return;
    if (
      writes?.length === 1 &&
      writes[0].write?.id === store.write.id &&
      literalCallable(assignmentFields(root)?.get(store.key))
    )
      return store;
  }

  function adjacentReturnSource(statement: SyntaxNode, root: SyntaxNode, declaration: SyntaxNode) {
    let prior = previousWriteStatement(statement);
    if (prior && precedingDataStore(prior, root)) prior = previousWriteStatement(prior);
    // A simple local alias cannot run code between the two statements.
    if (
      prior?.childForFieldName('kind')?.type === 'const' &&
      prior.namedChildCount === 1 &&
      prior.firstNamedChild?.childForFieldName('name')?.type === 'identifier' &&
      prior.firstNamedChild?.childForFieldName('value')?.type === 'identifier'
    )
      prior = previousWriteStatement(prior);

    return (
      prior?.id === root.parent?.parent?.id &&
      prior?.namedChildCount === 1 &&
      previousWriteStatement(prior)?.id === declaration.id &&
      declaration.namedChildCount === 1
    );
  }

  function localReturnValue(method: SyntaxNode) {
    const local = returnAfterConst(method.childForFieldName('body'));
    if (
      local?.returned.type === 'identifier' &&
      canonicalTypeScriptName(local.returned.text) === local.local
    )
      return propertyValueNode(local.initializer);
  }

  // A zero-argument replacement factory is installed immediately after
  // the receiver is created. Its original methods may also refer to the
  // result object, but allocating those methods cannot invoke them.
  function passiveInstallation(root: SyntaxNode) {
    const entries = assignmentFields(root);
    return !!entries && entries.size === root.namedChildCount && passiveFields(entries);
  }

  function returnedLiteralSource(
    method: SyntaxNode,
    root: SyntaxNode,
    next: SyntaxNode,
    owner?: Scope,
    source = directReturnValue(method) ?? localReturnValue(method),
    anchor = next,
  ) {
    if (source?.type === 'object') return source;
    if (source?.type === 'this' && method.type !== 'arrow_function') return root;
    if (source?.type !== 'identifier' || owner === undefined) return;
    const id = canonicalTypeScriptName(source.text);
    const target = objects.get(id)?.get(owner);
    const change = changed.get(owner)?.get(id);
    if (!target || !change || change.reassigned) return;
    // Only the immediately adjacent installation checks its own data writes.
    if (
      (change.written || change.soleEscape !== source.startIndex) &&
      (next.type !== 'assignment_expression' || !passiveInstallation(root))
    )
      return;
    const declaration = unannotatedLiteral(target, hasDeclaredType)?.parent;
    const receiver = unannotatedLiteral(root, hasDeclaredType);
    const block = receiver?.parent?.parent;
    if (declaration?.firstChild?.type !== 'const' || !block || declaration.parent?.id !== block.id)
      return;
    const statement = anchor.type === 'if_statement' ? anchor : callStatement(anchor);
    if (!statement) return;
    const site = statement.parent?.id === block.id ? statement : statement.parent;
    if (site && site.id !== statement.id && !freshBlockCall(receiver, anchor, owner)) return;
    if (site && adjacentReturnSource(site, root, declaration)) return target;
  }

  function followingMemberCall(call: SyntaxNode) {
    const value = outerReference(call);
    const access = value.parent;
    if (access?.childForFieldName('object')?.id !== value.id) return;
    const next = literalInvocation(access);
    const name = literalMemberName(access);
    if (next && name) return { next, name };
  }

  // A single const can name the result for the immediately following call.
  function savedMemberCall(call: SyntaxNode) {
    const declaration = outerReference(call).parent;
    if (declaration?.type !== 'variable_declarator') return;
    const statement = declaration.parent;
    const id = declaration.childForFieldName('name');
    if (
      statement?.firstChild?.type !== 'const' ||
      statement.namedChildCount !== 1 ||
      id?.type !== 'identifier' ||
      hasDeclaredType?.(declaration)
    )
      return;
    const use = nextStatement(statement);
    if (use?.type !== 'return_statement' && use?.type !== 'expression_statement') return;
    const next = propertyValueNode(use.firstNamedChild ?? undefined);
    if (next?.type !== 'call_expression') return;
    const access = propertyValueNode(next.childForFieldName('function') ?? undefined);
    const base = access?.childForFieldName('object');
    if (base?.type !== 'identifier' || base.text !== id.text || !access) return;
    const name = literalMemberName(access);
    if (name) return { next, name };
  }

  function validReturnedCallback(method: SyntaxNode, key: string, target: SyntaxNode) {
    for (const param of method.childForFieldName('parameters')?.namedChildren ?? []) {
      const name = argumentParameter(param);
      if (name && canonicalTypeScriptName(name.text) === key) return false;
    }
    if (method.firstChild?.type !== 'async') return true;
    // Await can assimilate a thenable and replace its value.
    const entries = assignmentFields(target);
    return (
      !!entries &&
      entries.size === target.namedChildCount &&
      passiveFields(entries) &&
      !entries.has('then') &&
      !entries.has('__proto__')
    );
  }

  // Fields of a new literal are evaluated when the factory runs.
  // Only order writes within the block that declares the receiver.
  function assignedCallbackAtCreation(
    field: SyntaxNode,
    owner: Scope,
    root: SyntaxNode,
    site: SyntaxNode,
  ) {
    const alias = unannotatedLiteral(root);
    const statement = callStatement(site);
    if (!alias || !statement || statement.parent?.id !== alias.parent?.parent?.id) return;
    return assignedWriter(field, owner, alias, site);
  }

  function returnedField(target: SyntaxNode, name: string, created: boolean) {
    const fields = assignmentFields(target);
    if (fields || !created || name === '__proto__') return fields?.get(name);
    // A fresh object may specify its own callback after a spread. An
    // opaque key or spread further to the right cancels that evidence.
    let own: SyntaxNode | undefined;
    visitLiteralFields(target, (key, field, active) => {
      if (active && key === name && field.parent?.id === target.id) own = field;
    });
    return own;
  }

  function returnedCallback(
    target: SyntaxNode,
    owner: Scope | undefined,
    name: string,
    creation?: { root: SyntaxNode; site: SyntaxNode; method: SyntaxNode },
  ) {
    if (owner === undefined) return;
    const field = literalCallable(returnedField(target, name, !!creation));
    if (field?.type !== 'identifier' && field?.type !== 'shorthand_property_identifier') return;
    const key = canonicalTypeScriptName(field.text);
    const method = creation?.method;
    if (method && !validReturnedCallback(method, key, target)) return;
    // The private function name shadows outer aliases and assignments.
    const self = method?.type === 'function_expression' && method.childForFieldName('name');
    if (self && canonicalTypeScriptName(self.text) === key) return field;
    if (creation && changed.get(owner)?.get(key)?.reassigned)
      return assignedCallbackAtCreation(field, owner, creation.root, creation.site);
    const binding = argumentBinding(field, owner);
    if (binding?.read && binding.read.id !== field.id)
      return lookup(owner, binding.name) === binding.owner ? binding.read : undefined;
    return capturedValue(field, owner, lookup, changed, false);
  }

  function returnedFactory(field: SyntaxNode | undefined, owner?: Scope) {
    const method =
      field?.firstChild?.type === 'get' ? directReturnValue(field) : literalCallable(field);
    if (method?.type !== 'identifier' && method?.type !== 'shorthand_property_identifier')
      return method;
    if (
      owner === undefined ||
      changed.get(owner)?.get(canonicalTypeScriptName(method.text))?.reassigned
    )
      return;
    const binding = argumentBinding(method, owner);
    if (binding?.owner === owner && binding.value?.type === 'function_declaration')
      return binding.value;
  }

  function literalFactoryCall(
    method: SyntaxNode,
    call: SyntaxNode,
    awaited: boolean,
    owner?: Scope,
  ) {
    const args = call.childForFieldName('arguments');
    const params = method.childForFieldName('parameters');
    if (
      !args ||
      !params ||
      (method.firstChild?.type === 'async') !== awaited ||
      method.type.startsWith('generator') ||
      method.children.some((child) => child.type === '*')
    )
      return false;
    if (!args.namedChildCount) return !params.namedChildCount || simpleLiteralParameters(method);
    // An explicit literal argument skips its default. A destructured or
    // missing parameter could evaluate user code before the return.
    if (owner === undefined || params.namedChildCount !== args.namedChildCount) return false;
    for (const [i, param] of params.namedChildren.entries()) {
      const id = argumentParameter(param);
      if (id?.type !== 'identifier' || !passiveInitializer(owner, args.namedChild(i))) return false;
    }
    return true;
  }

  function returnedReceiver(
    next: SyntaxNode,
    name: string,
    target: SyntaxNode,
    base: SyntaxNode,
    savedValue = false,
  ) {
    const at = sourceRangeKey(syntheticCapture('@reference.call.member', next, '').range);
    const result = syntheticCapture('@scope.object', spreadMethodOwner(target, name), '').range;
    facts.nestedLiterals ??= {};
    facts.nestedLiterals[at] = {
      ...result,
      ...(savedValue && { savedValue: true }),
      returnedReceiver: canonicalTypeScriptName(base.text),
    };
  }

  function immediateResult(root: SyntaxNode, next: SyntaxNode) {
    const declaration = unannotatedLiteral(root, hasDeclaredType);
    return !!declaration && freshDelegate(declaration, next);
  }

  // The helper's declaration may be after the call. Its invocation,
  // ordered in the receiver's own block, determines which write is live.
  function orderedResultCallback(copy: LiteralCopy<Scope>, key: string, next: SyntaxNode) {
    const record = copy.retained;
    const member = next.childForFieldName('function');
    if (
      !record ||
      !member ||
      copy.nested ||
      record.source ||
      copy.blockedAt <= next.startIndex ||
      record.lastUnknownCall !== undefined ||
      callStatement(next)?.parent?.id !== record.alias.parent?.parent?.id ||
      !orderedClosureKey(record, key, next.startIndex)
    )
      return;
    return activatedField(copy, copy.owner, member, next, key);
  }

  // Proving the first method is intact says nothing about the member
  // selected on its result. A different key may have been replaced.
  function retainedResult(
    root: SyntaxNode,
    name: string,
    call: SyntaxNode,
    next: SyntaxNode,
    factory: SyntaxNode,
    owner?: Scope,
  ) {
    const copy = copied?.get(root.id);
    if (copy?.retained?.activatedKeys?.has(name)) {
      const target = orderedResultCallback(copy, name, next);
      if (!target) return false;
      publishExposedCall(next, target, undefined, factory);
      return true;
    }
    const writes = copy?.writes;
    if (
      !copy ||
      !writes?.length ||
      unchangedMethod(root, writes, name, call) ||
      (writes[0].at >= next.endIndex &&
        !copy.nested &&
        copy.owner === owner &&
        immediateResult(root, next))
    ) {
      const initial = returnedCallback(root, owner, name);
      if (initial) publishExposedCall(next, initial, undefined, factory);
      return true;
    }
    return writtenResult(copy, writes, name, call, next);
  }

  function choicePredecessor(stmt: SyntaxNode, scope: Scope) {
    let prior = previousWriteStatement(stmt);
    for (let i = 0; i < 8 && prior?.type === 'lexical_declaration'; i++) {
      // A call, a getter or a destructuring default can throw on only
      // one path, so later choices cannot assume both paths survived.
      if (
        prior.namedChildCount > 8 ||
        !prior.namedChildren.every((part) => {
          if (part.childForFieldName('name')?.type !== 'identifier') return false;
          const value = part.childForFieldName('value');
          if (value?.type === 'object') return passiveInstallation(value);
          if (value?.type === 'identifier')
            return !!lookup(scope, canonicalTypeScriptName(value.text));
          return !value || passiveInitializer(scope, value);
        })
      )
        return prior;
      prior = previousWriteStatement(prior);
    }
    return prior;
  }

  function assignedChoice(statement: SyntaxNode, test: SyntaxNode | null, scope: Scope) {
    const write = statement.firstNamedChild;
    if (write?.type !== 'assignment_expression') return;
    const name = write.childForFieldName('left');
    const flag = conditionName(test);
    if (name?.type !== 'identifier' || flag?.name !== canonicalTypeScriptName(name.text)) return;
    const owner = lookup(scope, flag.name);
    if (!owner || bodyOf(owner) !== bodyOf(scope)) return;
    const value = write.childForFieldName('right');
    if (value?.type === 'true' || value?.type === 'false')
      return { selected: (value.type === 'true') !== flag.negated };
  }

  // Only fan out when both paths can reach the store. A preceding
  // exit, or a block controlled by this guard, can select one arm.
  function choicePath(write: SyntaxNode, scope: Scope, test: SyntaxNode | null) {
    const stmt = write.parent;
    const block = stmt?.parent;
    if (!stmt || block?.type !== 'statement_block') return;
    const prior = choicePredecessor(stmt, scope);
    if (prior?.type === 'expression_statement') return assignedChoice(prior, test, scope);
    const input = test?.type === 'identifier' ? stableBinding?.(test, scope)?.read : test;
    const guard = stableParameterGuard?.(scope, input ?? test);
    if (!guard) return;
    if (prior) {
      if (
        prior.type !== 'if_statement' ||
        prior.childForFieldName('alternative') ||
        !terminatesBranch(prior.childForFieldName('consequence'))
      )
        return;
      return branchChoice(prior, false, scope, guard);
    }
    const parent = block.parent;
    if (
      parent?.childForFieldName('body')?.id === block.id &&
      parent.childForFieldName('parameters')
    )
      return { both: true };
    const alternate = parent?.type === 'else_clause';
    const branch = alternate ? parent.parent : parent;
    if (branch?.type === 'if_statement') return branchChoice(branch, !alternate, scope, guard);
  }
  function branchChoice(
    branch: SyntaxNode,
    active: boolean,
    scope: Scope,
    guard: NonNullable<ReturnType<typeof conditionName>>,
  ) {
    const other = stableParameterGuard?.(scope, branch.childForFieldName('condition'));
    if (other?.name === guard.name)
      return { selected: active === (guard.negated === other.negated) };
  }

  function publishArgumentTargets(
    call: SyntaxNode,
    targets: NonNullable<ReceiverFacts['invokedArgumentTargets']>[string],
  ) {
    const at = sourceRangeKey(syntheticCapture('@reference.call.member', call, '').range);
    facts.changedLiteralCalls ??= {};
    facts.changedLiteralCalls[at] = null;
    facts.invokedArgumentTargets ??= {};
    facts.invokedArgumentTargets[at] = targets;
  }

  function returnedChoice(scope: Scope, write: SyntaxNode, value: SyntaxNode, next: SyntaxNode) {
    const selected = callArgumentValue(write, scope);
    if (selected) {
      const target = capturedValue(selected, scope, lookup, changed, false);
      if (!target) return false;
      publishExposedCall(next, target);
      return true;
    }
    const test = value.childForFieldName('condition');
    const path = choicePath(write, scope, test);
    if (!argumentSource || !path) return false;
    const arm = (field: string) => {
      const node = propertyValueNode(value.childForFieldName(field) ?? undefined);
      if (node?.type !== 'identifier') return;
      const binding = argumentBinding(node, scope);
      if (binding && lookup(scope, binding.name) === binding.owner)
        return argumentSource(scope, binding.read ?? node);
    };
    const yes = arm('consequence');
    const no = arm('alternative');
    if (!yes || !no) return false;
    const choices = 'selected' in path ? [path.selected ? yes : no] : [yes, no];
    publishArgumentTargets(next, choices);
    return true;
  }

  function writtenResult(
    copy: LiteralCopy<Scope>,
    writes: AliasWrite<Scope>[],
    name: string,
    call: SyntaxNode,
    next: SyntaxNode,
  ) {
    // An unordered closure write can hide the initializer even when
    // its replacement is local to the helper and has no public target.
    const uncertain = copy.retained?.uncertain;
    if (
      copy.nested &&
      uncertain &&
      firstPropertyWrite(uncertain, name, copy.retained, next.startIndex) <= next.startIndex
    )
      return false;
    const field = assignmentFields(copy.literal)?.get(name);
    const method = ownLiteralFunction(field, copy.literal);
    const { write, scope, name: alias } = writes[0];
    if (writes.length !== 1 || !write || scope !== copy.owner) return !method;
    const left = write.childForFieldName('left');
    const edit = left && callableSource(left, false);
    if (write.type !== 'assignment_expression' || edit?.key !== name || edit.receiver !== alias)
      return !method;
    const taken =
      precedingMemberStore(call, name, alias)?.id === write.id ||
      returnedStorePath(write, call, scope);
    if (taken === undefined) return !method;
    if (!taken && method) return true;
    const value = taken ? write.childForFieldName('right') : literalCallable(field);
    if (taken && value?.type === 'ternary_expression')
      return returnedChoice(scope, write, value, next);
    if (value?.type !== 'identifier' && value?.type !== 'shorthand_property_identifier')
      return false;
    const target = capturedValue(value, scope, lookup, changed, false);
    if (!target) return false;
    publishExposedCall(next, target);
    return true;
  }

  // Only adjacent tests of one local binding can correlate the store with
  // the path to this call. A second test may instead exit on the written path.
  function returnedStorePath(write: SyntaxNode, call: SyntaxNode, scope: Scope) {
    const path = expressionBranch(write);
    if (!path || path.opposite || singleBranch(path.branch)?.id !== write.parent?.id) return;
    const test = nextStatement(path.statement);
    if (test?.type !== 'if_statement' || test.childForFieldName('alternative')) return;
    const before = conditionName(path.statement.childForFieldName('condition'));
    if (!before) return;
    const after = conditionName(test.childForFieldName('condition'));
    if (before.name !== after?.name) return;
    const owner = lookup(scope, before.name);
    if (!owner || bodyOf(owner) !== bodyOf(scope)) return;
    const use = callStatement(call);
    const body = test.childForFieldName('consequence');
    if (!use || !body) return;
    const same = before.negated === after.negated;
    if (singleBranch(body)?.id === use.id) return same;
    if (terminatesBranch(body) && nextStatement(test)?.id === use.id) return !same;
  }

  // A second access can read the same private allocation or another
  // literal handed back by the first method.
  function returnedMemberCall(call: SyntaxNode) {
    const parent = outerReference(call).parent;
    const result = parent?.type === 'await_expression' ? parent : call;
    const direct = followingMemberCall(result);
    const use = direct ?? savedMemberCall(result);
    if (!use) return;
    const member = propertyValueNode(call.childForFieldName('function') ?? undefined);
    const receiver = member?.childForFieldName('object');
    if (!member || receiver?.type !== 'identifier') return;
    const key = literalMemberName(member);
    if (key)
      return {
        next: use.next,
        name: use.name,
        site: direct?.next ?? result,
        key,
        receiver,
        awaited: result !== call,
      };
  }

  function precedingMemberStore(site: SyntaxNode, key: string, receiver: string) {
    const statement = callStatement(site);
    if (statement) return assignmentToMember(previousWriteStatement(statement), key, receiver);
  }

  function assignmentToMember(
    previous: SyntaxNode | null | undefined,
    key: string,
    receiver: string,
  ) {
    const write = previous?.firstNamedChild;
    if (previous?.type !== 'expression_statement' || write?.type !== 'assignment_expression')
      return;
    const left = write.childForFieldName('left');
    const edit = left && callableSource(left, false);
    if (edit?.key === key && edit.receiver === receiver) return write;
  }

  function returnedObject(
    method: SyntaxNode,
    root: SyntaxNode,
    owner: Scope | undefined,
    use: NonNullable<ReturnType<typeof returnedMemberCall>>,
    call: SyntaxNode,
  ) {
    const { site, receiver } = use;
    const store = receiverStoreBeforeReturn(method);
    if (store && !assignmentFields(root)) return;
    const target = store ? root : returnedLiteralSource(method, root, site, owner);
    if (!target) return;
    const created = containsNode(method, target);
    if (!created && (use.awaited || call.childForFieldName('arguments')?.namedChildCount)) return;
    const base =
      target.id === root.id || created
        ? receiver
        : unannotatedLiteral(target)?.childForFieldName('name');
    if (base?.type !== 'identifier') return;
    return { target, base, created, store };
  }

  // A choice between objects can preserve a callback without identifying
  // a unique property declaration. Both reads must name the same binding.
  function commonReturnedCallback(
    method: SyntaxNode,
    root: SyntaxNode,
    owner: Scope,
    use: NonNullable<ReturnType<typeof returnedMemberCall>>,
  ) {
    const result = directReturnValue(method);
    if (result?.type !== 'ternary_expression' || use.awaited) return;
    const callback = conditionalArgument(result, owner, (arm) => {
      if (!arm) return;
      const target = returnedLiteralSource(method, root, use.site, owner, arm);
      if (!target || containsNode(method, target)) return;
      if (target.id !== root.id) return returnedCallback(target, owner, use.name);
      const statement = callStatement(use.site);
      const prior = statement && previousWriteStatement(statement);
      if (prior?.type !== 'expression_statement') return;
      const store = precedingDataStore(prior, root);
      if (store?.key === use.name) return store.value ?? undefined;
    });
    if (!callback || !returned) return;
    const site = sourceRangeKey(syntheticCapture('@reference.call.member', use.next, '').range);
    const source = sourceRangeKey(nodeToCapture('@reference.name', callback).range);
    returned.conditionalMembers ??= {};
    returned.conditionalMembers[site] = [{ name: use.name, source }];
  }

  function recordReturnedMember(call: SyntaxNode, root: SyntaxNode, owner?: Scope) {
    const use = returnedMemberCall(call);
    if (!use) return;
    const { next, name, site, key } = use;
    // The invoked writer may have replaced a different method in this
    // slot. Resolve the following call on its actual returned receiver.
    const selected = methodResults?.get(call.id);
    if (selected) {
      publishExposedCall(next, selected.callback, undefined, selected.method);
      returnedReceiver(next, name, selected.root, use.receiver, true);
      return;
    }
    const method = returnedFactory(
      (fields.get(root.id) ?? assignmentFields(root))?.get(key),
      owner,
    );
    if (!method || !literalFactoryCall(method, call, use.awaited, owner)) return;
    const result = returnedObject(method, root, owner, use, call);
    if (!result) {
      if (owner !== undefined && !call.childForFieldName('arguments')?.namedChildCount)
        commonReturnedCallback(method, root, owner, use);
      return;
    }
    const { target, base, created, store } = result;
    if (target.id !== root.id) {
      const callback = returnedCallback(
        target,
        owner,
        name,
        created ? { root, site, method } : undefined,
      );
      if (!callback) return;
      // Resolve a captured identifier at the factory, even if the call
      // is nested in a block with a different binding of the same name.
      publishExposedCall(next, callback, undefined, method);
    } else if (store?.key === name) {
      publishExposedCall(next, store.value, undefined, store.method);
    } else if (!retainedResult(root, name, site, next, method, owner)) return;
    returnedReceiver(next, name, target, base, created);
  }

  function recordLiteralCall(
    call: SyntaxNode,
    inner: SyntaxNode,
    indexedField?: IndexedField,
    savedValue: boolean | 'writer' | 'original' = false,
    field?: SyntaxNode,
    context?: { root: SyntaxNode; owner?: Scope },
  ) {
    if (field?.type === 'shorthand_property_identifier') {
      shorthand ??= new Map();
      shorthand.set(field.id, field);
    }
    const site = syntheticCapture('@reference.call.member', call, '').range;
    const range = syntheticCapture('@scope.object', inner, '').range;
    facts.nestedLiterals ??= {};
    const key = sourceRangeKey(site);
    if (savedValue === 'original' && facts.changedLiteralCalls?.[key] === null)
      delete facts.changedLiteralCalls[key];
    if (
      savedValue === true ||
      (savedValue === 'writer' && facts.changedLiteralCalls?.[key] !== undefined)
    )
      facts.nestedLiterals[key] = { ...range, savedValue: true };
    else facts.nestedLiterals[key] = indexedField ? { ...range, indexedField } : range;
    if (!indexedField && !savedValue)
      recordReturnedMember(call, context?.root ?? inner, context?.owner);
  }

  function assignedWriter(field: SyntaxNode, owner: Scope, alias: SyntaxNode, read = field) {
    const original = capturedValue(field, owner, lookup, changed, false, read);
    if (original) return original;
    const local = canonicalTypeScriptName(field.text);
    const edit = changed.get(owner)?.get(local);
    const write = edit?.write;
    if (
      !write ||
      !edit.reassigned ||
      write.endIndex > read.startIndex ||
      !directAssignment(write, alias)
    )
      return;
    const left = propertyValueNode(write.childForFieldName('left') ?? undefined);
    if (left?.type !== 'identifier' || canonicalTypeScriptName(left.text) !== local) return;
    const assigned = propertyValueNode(write.childForFieldName('right') ?? undefined);
    if (assigned?.type === 'identifier')
      return capturedValue(assigned, owner, lookup, changed, false);
  }

  // Resolve the value at the store, before any later changes to the local.
  // A copied function can execute with this bound to a different receiver.
  function sourceWriter(
    field: SyntaxNode,
    owner: Scope,
    record?: RetainedLiteral<Scope>,
    followAliases = !!writers,
  ) {
    if (!record || !followAliases) return capturedValue(field, owner, lookup, changed, false);
    const value = assignedWriter(field, owner, record.alias);
    if (!value || !stableBinding) return value;
    const binding = stableBinding(value, owner);
    if (!binding?.read)
      return binding?.value && callableKinds.has(binding.value.type) ? value : undefined;
    if (binding.read.id === value.id) return value;
    // An alias keeps the value at its own read, even if the source is
    // reassigned before the object is created. Reject shadowed bindings.
    if (binding.owner === lookup(owner, binding.name))
      return assignedWriter(binding.read, owner, record.alias);
  }

  function writerAt(field: SyntaxNode, owner: Scope, record?: RetainedLiteral<Scope>) {
    const value = field.type === 'identifier' ? field : literalCallable(field);
    if (value?.type !== 'identifier' && value?.type !== 'shorthand_property_identifier') return;
    const source = record ? sourceWriter(value, owner, record) : value;
    if (!source) return;
    const name = canonicalTypeScriptName(source.text);
    const group = writers?.get(name);
    if (!group) return;
    const scope = lookup(owner, name);
    if (scope && !changed.get(scope)?.get(name)?.reassigned) return group.get(scope);
  }

  function linkWriters(root: SyntaxNode, owner: Scope, copy?: LiteralCopy<Scope>) {
    if (!writers || linked?.has(root.id)) return;
    const entries = fields.get(root.id);
    if (!entries) return;
    linked ??= new Set();
    linked.add(root.id);
    const connect = (field: SyntaxNode, key: string) => {
      const writer = writerAt(field, copy?.owner ?? owner, copy?.retained);
      if (!writer) return;
      if (
        writer.replacement &&
        mutations?.get(root.id + ':' + key)?.replacement?.method.id === writer.replacement.method.id
      )
        return;
      noteReceiver(root.id, writer, key);
      // An earlier receiver use can publish this object through another method.
      const effects = mutations?.get(root.id + ':');
      if (effects && unsafe.has(root.id)) effects.unknownAt = 0;
    };
    entries.forEach(connect);
    copy?.data?.forEach(connect);
    copy?.retained?.transfers?.forEach((value, key) => {
      if (value) connect(value, key);
    });
    copy?.retained?.mutations?.forEach((edits, key) => {
      for (const edit of edits) connect(edit.value, key);
    });
  }

  function installedMethod(value: LiteralReplacement, owner: Scope) {
    const name = value.method.childForFieldName('name');
    if (!name || writerAt(name, owner)?.replacement?.method.id !== value.method.id) return;
    const declaration = lookup(owner, canonicalTypeScriptName(name.text));
    if (declaration) return writerAt(value.value, declaration);
  }

  function originalWriter(root: SyntaxNode, owner: Scope, key: string) {
    const field = fields.get(root.id)?.get(key) ?? copied?.get(root.id)?.data?.get(key);
    return field && writerAt(field, owner)?.replacement?.method.id;
  }

  // A named method may install another named writer. Its first invocation
  // uses the body installed at that point, including its written field.
  function updateWriter(
    root: SyntaxNode,
    owner: Scope,
    effects: MethodMutation,
    key: string,
    method: MethodMutation,
  ) {
    const field = method.keys.size === 1 && method.keys.values().next().value;
    const writer = field && mutations?.get(root.id + ':' + field);
    if (!writer || !writer.external || writer === method) return;
    const value = method.replacement;
    const target = value && installedMethod(value, owner);
    const different = !target?.key || !writer.keys.has(target.key);
    if (target?.key && !effects.keys.has(target.key)) {
      effects.additionalKeys ??= new Set();
      effects.additionalKeys.add(target.key);
    }
    const definite =
      value?.statement &&
      method.second === undefined &&
      installedLiteralValue(root, value.statement.endIndex, value);
    if (
      definite &&
      target?.replacement &&
      !effects.keys.has(key) &&
      !effects.keys.has(undefined) &&
      originalWriter(root, owner, field) === target.replacement.method.id
    )
      writer.restoredBy = value.statement;
    if (writer.first < method.first) {
      if (different) writer.retargeted = true;
      return;
    }
    if (
      target?.replacement &&
      target.key &&
      definite &&
      writer.first > method.first &&
      method.first <= (effects.unknownAt ?? Infinity)
    ) {
      writer.replacement = { ...target.replacement, statement: writer.replacement?.statement };
      writer.keys.clear();
      writer.keys.add(target.key);
      effects.keys.add(target.key);
      return;
    }
    writer.replacement = undefined;
    if (different) {
      writer.keys.add(target?.key);
      effects.keys.add(target?.key);
    }
  }

  function inspectWriter(
    node: SyntaxNode,
    root: SyntaxNode,
    key: string,
    local: boolean,
    owner: Scope | undefined,
    writer: MethodMutation,
    effects: MethodMutation,
  ) {
    if (owner === undefined) return;
    updateWriter(root, owner, effects, key, writer);
    if (!effects.keys.has(key) && !effects.keys.has(undefined)) return;
    const call = literalInvocation(node.parent);
    if (!call) return;
    effects.indirect = true;
    if (writer.retargeted && writer.first < call.startIndex) {
      effects.first = Math.min(effects.first, call.startIndex);
      effects.keys.add(undefined);
    }
    if (
      local &&
      writer.restoredBy &&
      call.parent?.previousNamedSibling?.id === writer.restoredBy.id
    )
      return;
    if (effects.first < call.startIndex) {
      effects.preservesKeys ??= localWriterEffects(
        copied?.get(root.id) ?? { literal: root, owner },
      );
      if (!effects.preservesKeys) effects.keys.add(undefined);
    }
    pending.push({ root, call, key, local, writer: true });
  }

  function limitReceiver(effects: MethodMutation | undefined, at: number) {
    if (effects) effects.unknownAt = Math.min(effects.unknownAt ?? Infinity, at);
  }

  // A method can install its own successor. Only the second invocation
  // can run that successor and change previously untouched sibling keys.
  function guardReplacedWriter(
    effects: MethodMutation,
    writer: MethodMutation | undefined,
    key?: string,
  ) {
    if (
      writer?.second === undefined ||
      !writer.keys.has(key) ||
      writer.replacement?.preservesFields
    )
      return;
    effects.first = Math.min(effects.first, writer.second);
    effects.keys.add(undefined);
  }

  function knownCapturedUse(
    node: SyntaxNode,
    root: SyntaxNode,
    key: string | undefined,
    writer: boolean,
  ) {
    if (!captured) return false;
    if (writer && captured.get(root.id)?.name === key) return true;
    return preservesCapturedCall(copied?.get(root.id), key, literalInvocation(node.parent));
  }

  function inspectReceiver(
    node: SyntaxNode,
    root: SyntaxNode,
    key: string | undefined,
    local: boolean,
    indexed?: string,
    owner?: Scope,
    capturedWriter?: boolean,
  ) {
    const effects = mutations?.get(root.id + ':');
    if (!effects) return;
    const writer = key ? mutations?.get(root.id + ':' + key) : undefined;
    if (key && writer?.external)
      return inspectWriter(node, root, key, local, owner, writer, effects);
    guardReplacedWriter(effects, writer, key);
    if (!key && savesDataField(node, root, copied?.get(root.id)?.retained, indexed)) return;
    const method =
      key && literalCallable(fields.get(root.id)?.get(key))?.type === 'method_definition';
    // An opaque invocation (including valueOf) can expose this receiver.
    if (!method && !knownCapturedUse(node, root, key, !!writer))
      limitReceiver(effects, local ? node.startIndex : 0);
    if (
      !key ||
      !node.parent ||
      (!method && !effects.indirect && !effects.keys.has(key) && !effects.keys.has(undefined))
    )
      return;
    const call = outerParenthesizedExpression(node.parent).parent;
    // A method that could be replaced is still the original method
    // until a call actually performs that replacement.
    if (call)
      pending.push({ root, call, key, local, originalMethod: method || undefined, capturedWriter });
  }

  // An Object.assign source and its destination must both be plain literals.
  // A private copy still denotes the original object before and after the call.
  let data: Map<number, ReturnType<typeof literalBindings>> | undefined;
  function assignmentFields(literal: SyntaxNode) {
    data ??= new Map();
    if (data.has(literal.id)) return data.get(literal.id);
    const entries = literalBindings(literal);
    data.set(literal.id, entries);
    if (!entries) return;
    // Copying an accessor can read or write a different property, even
    // when the queried key itself is a plain data property.
    for (const field of entries.values()) {
      const value = literalCallable(field);
      if (
        writers &&
        value &&
        (value.type === 'identifier' || value.type === 'shorthand_property_identifier') &&
        writers.has(canonicalTypeScriptName(value.text))
      )
        unsafe.add(literal.id);
      if (field.type === 'method_definition' && !value) {
        data.set(literal.id, undefined);
        return;
      }
    }
    return entries;
  }

  function latestField(
    initial: SyntaxNode | undefined,
    events: AliasWrite<Scope>[] | undefined,
    source: SyntaxNode,
    call: SyntaxNode,
    key: string,
  ) {
    if (!events) return initial;
    if (events.length !== 1) return;
    const { write, name } = events[0];
    if (!write || write.startIndex <= source.endIndex) return;
    if (write.startIndex > call.endIndex) return initial;
    if (write.endIndex <= call.startIndex) return assignedCallable(write, call, name, key);
  }

  function installedData(
    root: SyntaxNode,
    installed: SyntaxNode,
    member: SyntaxNode,
    call: SyntaxNode,
    copy?: LiteralCopy<Scope>,
  ) {
    const statement = installed.parent?.parent?.parent;
    if (
      statement?.type !== 'expression_statement' ||
      statement.parent?.id !== root.parent?.parent?.parent?.id
    )
      return null;
    const key = literalMemberName(member);
    if (!key || copy?.nested || root.endIndex > call.startIndex) return null;
    const before = assignmentFields(root);
    const after = assignmentFields(installed);
    if (!before || !after) return null;
    const previous = before.get(key);
    const useSource = statement.endIndex <= call.startIndex && after.has(key);
    if (unsafe.has(root.id) || unsafe.has(installed.id)) {
      // A method on either object may publish the receiver or change a
      // sibling. Only the call immediately after installation is certain.
      const next = call.parent;
      if (
        (next?.type !== 'expression_statement' && next?.type !== 'return_statement') ||
        next.previousNamedSibling?.id !== statement.id ||
        (!useSource && statement.previousNamedSibling?.id !== root.parent?.parent?.id)
      )
        return null;
    }
    const field = latestField(
      literalCallable(useSource ? after.get(key) : previous),
      copy?.writes,
      installed,
      call,
      key,
    );
    if (!field) return;
    if (field.type === 'identifier' || field.type === 'shorthand_property_identifier') return field;
    if (!useSource) return root;
    if (field.type === 'method_definition') return installed;
  }

  // A private method survives an explicit store to another data property.
  function unchangedMethod(
    root: SyntaxNode,
    writes: AliasWrite<Scope>[],
    key: string,
    call: SyntaxNode,
  ) {
    const first = writes[0];
    if (first.at < call.startIndex) {
      const left = first.write?.childForFieldName('left');
      const edit = left && callableSource(left, false);
      if (writes.length !== 1 || !edit?.key || edit.key === key || edit.receiver !== first.name)
        return;
    }
    return ownLiteralFunction(assignmentFields(root)?.get(key), root);
  }

  function ownLiteralFunction(field: SyntaxNode | undefined, root: SyntaxNode) {
    if (field?.parent?.id !== root.id) return;
    const method = literalCallable(field);
    if (method && (method.type === 'method_definition' || callableKinds.has(method.type)))
      return method;
  }

  function unorderedMemberCall(call: SyntaxNode) {
    // A lexical block also creates a nested scope. A path proof for
    // this exact call distinguishes it from a deferred writer.
    if (
      returned?.conditionalMembers &&
      !returned.dynamicScopes &&
      returned.moduleWrites !== 'dynamic'
    ) {
      const at = syntheticCapture('@reference.call.member', call, '').range;
      if (returned.conditionalMembers[sourceRangeKey(at)]) return;
    }
    return publishExposedCall(call, null);
  }

  function firstPrivateMethod(
    root: SyntaxNode,
    copy: LiteralCopy<Scope> | undefined,
    member: SyntaxNode,
    call: SyntaxNode,
    writes?: MemberWrites,
  ) {
    const key = literalMemberName(member);
    const effects = mutations?.get(root.id + ':');
    // An unordered closure can both replace a writer and affect its target.
    if (copy?.nested && writes?.get(key) === 0) {
      limitReceiver(effects, member.startIndex);
      return unorderedMemberCall(call);
    }
    if (!copy?.writes || root.endIndex > call.startIndex) return;
    const first = copy.blockedAt === member.startIndex;
    // A capture can lose the method's lexical identity without erasing a
    // write that was already ordered at the closure's invocation.
    const field =
      copy.blockedAt && key && !copy.nested && unchangedMethod(root, copy.writes, key, call);
    const writer = key && mutations?.get(root.id + ':' + key);
    // An ordinary call can change any property, whereas a proved setter
    // invalidates just its written key. Defer the latter until calls are ordered.
    if (effects && !(field && writer && writer.replacement?.method.id === field.id))
      effects.unknownAt ??= member.startIndex;
    if (!first && effects && key && (effects.keys.has(key) || effects.keys.has(undefined))) {
      pending.push({
        root,
        call,
        key,
        local: true,
        writer: true,
        originalMethod: field ? true : undefined,
      });
    } else if (field && (first || (effects && effects.unknownAt === undefined)))
      recordLiteralCall(call, root);
  }

  function callStatement(node: SyntaxNode) {
    const site = invocationSite(node);
    return site.parent?.type === 'return_statement' ? site.parent : invocationStatement(site);
  }

  // Saving a reference in an array or arrow does not run code on the
  // object. A following direct store still reaches the very next call.
  function retainedStore(root: SyntaxNode, call: SyntaxNode, edit: Change, key: string) {
    const written = edit.memberWrites?.get(key);
    if (edit.soleEscape === undefined || typeof written !== 'number') return false;
    const store = callStatement(call)?.previousNamedSibling;
    const write = store?.firstNamedChild;
    const holder = store?.previousNamedSibling;
    const binding = holder?.firstNamedChild;
    if (
      store?.type !== 'expression_statement' ||
      write?.type !== 'assignment_expression' ||
      write.endIndex !== written ||
      write.childForFieldName('right')?.type !== 'identifier' ||
      root.parent?.parent?.namedChildCount !== 1 ||
      holder?.namedChildCount !== 1 ||
      holder.previousNamedSibling?.id !== root.parent?.parent?.id ||
      binding?.childForFieldName('name')?.type !== 'identifier'
    )
      return false;
    const value = binding.childForFieldName('value');
    const read =
      value?.type === 'array' && value.namedChildCount === 1
        ? value.firstNamedChild
        : value?.type === 'arrow_function' && value.childForFieldName('body');
    return !!read && read.type === 'identifier' && read.startIndex === edit.soleEscape;
  }

  function preserveSpreadSource(
    root: SyntaxNode,
    member: SyntaxNode,
    call: SyntaxNode,
    owner: Scope,
    edit: Change | undefined,
  ) {
    if (!edit || edit.reassigned) return false;
    const key = literalMemberName(member);
    if (!key || (!edit.spreadReadsOnly && !retainedStore(root, call, edit, key))) return false;
    const entries = assignmentFields(root);
    if (!entries?.has(key) || unsafe.has(root.id)) return false;
    if (edit.written) {
      // An ordered registration on the original still owns this key.
      const written = literalWriteOffset(edit.memberWrites?.get(key), call.startIndex);
      return !!written && written <= call.startIndex && !edit.memberWrites?.has(undefined);
    }
    inspectDirectMethod(root, call, entries.get(key), owner, key);
    return true;
  }

  function exposedCall(
    node: SyntaxNode,
    root: SyntaxNode,
    scope: Scope,
    owner: Scope,
    edit?: Change,
    copy?: LiteralCopy<Scope>,
    initialCall?: boolean,
  ) {
    const direct = edit?.escapeCount ? edit.at : undefined;
    const at = copy ? copy.exposedAt : direct;
    if (at === undefined && !copy?.writes) return;
    const member = node.parent;
    const call = literalInvocation(member);
    if (
      call?.type !== 'call_expression' ||
      member?.childForFieldName('object')?.id !== node.id ||
      unannotatedLiteral(root, hasDeclaredType)?.parent?.parent?.type !== 'statement_block'
    )
      return;
    const source = (copy ?? edit)?.installed;
    const local = scope === owner && (!copy || copy.owner === owner);
    if (at === undefined)
      return firstPrivateMethod(root, local ? copy : undefined, member, call, edit?.memberWrites);
    if (!source && local && at > node.startIndex) return;
    if (local && !copy && preserveSpreadSource(root, member, call, owner, edit)) return;
    // A later invocation through an exposed object need not run the
    // original method, even when an installed callable can be named.
    limitReceiver(mutations?.get(root.id + ':'), at);
    // Preserve the call proved at allocation, while still limiting later reads.
    if (initialCall) return;
    const target =
      source &&
      local &&
      !lookup(owner, 'Object') &&
      installedData(root, source, member, call, copy);
    publishExposedCall(call, target || null);
  }

  function publishExposedCall(
    call: SyntaxNode,
    target: SyntaxNode | null | undefined,
    indexed?: string,
    method?: SyntaxNode,
  ) {
    if (target?.type === 'object') return recordLiteralCall(call, target);
    facts.changedLiteralCalls ??= {};
    const site = sourceRangeKey(syntheticCapture('@reference.call.member', call, '').range);
    // Restore a withheld key only when both the allocation and the
    // callback are known, even after the source binding changes.
    if (target && indexed && indexedCalls?.has(site))
      indexedCalls.set(site, { name: indexed, call });
    facts.changedLiteralCalls[site] = target
      ? {
          name: canonicalTypeScriptName(target.text),
          at: nodeToCapture('@reference.name', target).range,
          ...(method && { method: syntheticCapture('@scope.function', method, '').range }),
        }
      : null;
  }

  // A possible writer replacement keeps other methods intact only if
  // every version makes the same single-field store. Check the existing
  // method table once, when an ambiguous writer is actually called.
  function localWriterEffects(
    copy: Pick<LiteralCopy<Scope>, 'literal' | 'owner' | 'data'>,
    record?: RetainedLiteral<Scope>,
  ) {
    const root = copy.literal.id + ':';
    const entries = fields.get(copy.literal.id);
    const members = !record && !entries?.size ? (copy.data ?? entries) : entries;
    if (
      !members ||
      (copy.data && copy.data !== members) ||
      record?.mutations ||
      record?.uncertain ||
      !mutations ||
      mutations.get(root)?.keys.has(undefined)
    )
      return false;
    for (const name of members.keys()) {
      const setter = mutations.get(root + name);
      if (!setter?.keys.size) continue;
      const field = setter.keys.values().next().value;
      if (!field || !setter.replacement) return false;
      const prior = mutations.get(root + field);
      if (!prior?.replacement) continue;
      const target = installedBinding(setter.replacement, copy.owner, copy.owner, lookup, changed);
      const writer = target && writerAt(target, copy.owner, record);
      if (!writer?.replacement || !prior.keys.has(writer.key)) return false;
    }
    return true;
  }

  function preservesSiblings(copy: LiteralCopy<Scope>, key: string | undefined, before: number) {
    if (!key || !before) return false;
    const record = copy.retained;
    const root = copy.literal.id + ':';
    const method = mutations?.get(root + key);
    const field = method?.keys.values().next().value;
    if (!record || !method?.replacement || !field || mutations?.has(root + field)) return false;
    record.localWriterEffects ??= localWriterEffects(copy, record);
    return record.localWriterEffects;
  }

  // A computed method can be any writer on this receiver. Reuse the
  // set of fields they may write, and honor a later direct replacement.
  function possibleWriterCall(copy: LiteralCopy<Scope>, key: string | undefined, before: number) {
    const record = copy.retained;
    const at = record?.lastUnknownCall;
    if (!record || at === undefined || (before && before < at)) return false;
    const summary = mutations?.get(copy.literal.id + ':');
    if (!summary || (!summary.keys.has(key) && !summary.keys.has(undefined))) return false;
    if (!key || !before || !summary.first) return true;
    const store = retainedField(record, key, before);
    return !store || store.at <= at;
  }

  // A prior callback can leave the setter intact even if its exact target
  // is uncertain. Both the initializer and replacement must be harmless.
  function preservesCapturedCall(
    copy: LiteralCopy<Scope> | undefined,
    key: string | undefined,
    call?: SyntaxNode,
  ) {
    if (
      !call ||
      !key ||
      copy?.writes?.length !== 1 ||
      copy.blockedAt !== Infinity ||
      copy.retained?.uncertain?.has(undefined) ||
      copy.retained?.lastUnknownCall !== undefined
    )
      return false;
    const setter = captured?.get(copy.literal.id);
    if (setter?.key !== key || !setter.effect.replacement) return false;
    const field = literalCallable(fields.get(copy.literal.id)?.get(key));
    if (field?.type !== 'identifier' && field?.type !== 'shorthand_property_identifier')
      return false;
    const initial = sourceWriter(field, copy.owner, copy.retained, true);
    const replacement = installedBinding(
      setter.effect.replacement,
      copy.owner,
      copy.owner,
      lookup,
      changed,
    );
    return (
      !!initial &&
      !!replacement &&
      preservesPrivateFields(copy, initial, call) &&
      preservesPrivateFields(copy, replacement, call)
    );
  }

  // A later unconditional setter can supersede a guarded assignment.
  // Keep the call blocked unless the completed writer pass proves this.
  function checkLaterSetter(copy: LiteralCopy<Scope>, call: SyntaxNode, key?: string) {
    if (!key || !mutations?.get(copy.literal.id + ':')?.keys.has(key)) return false;
    const afterWrite = lastPossibleStore(copy, key);
    if (afterWrite >= call.startIndex || copy.blockedAt <= call.startIndex) return false;
    pending.push({ root: copy.literal, call, key, local: true, afterWrite });
    if (!preservesCapturedCall(copy, key, call)) blockAfterCall(copy, true, call);
    return true;
  }

  function guardedTargets(
    copy: LiteralCopy<Scope>,
    key: string,
    call: SyntaxNode,
    write: MemberWrite | undefined,
  ) {
    if (typeof write !== 'object' || !write.alternatives) return;
    const { retained, blockedAt } = copy;
    if (!retained || blockedAt <= call.startIndex || retained.uncertain?.has(undefined)) return;
    return publishAlternatives(key, call, write.alternatives);
  }

  function publishAlternatives(key: string, call: SyntaxNode, choices: readonly SyntaxNode[]) {
    if (!returned) return;
    const site = sourceRangeKey(nodeToCapture('@reference.call.member', call).range);
    returned.conditionalMembers ??= {};
    returned.conditionalMembers[site] = choices.map((fn) => ({
      name: key,
      source: sourceRangeKey(nodeToCapture('@scope.function', fn).range),
    }));
    return true;
  }

  function retainsGuardedCall(
    copy: LiteralCopy<Scope>,
    call: SyntaxNode,
    key: string | undefined,
    writes?: MemberWrites,
  ) {
    if (writes !== copy.retained?.uncertain) return false;
    if (key && guardedTargets(copy, key, call, writes?.get(key))) return true;
    return checkLaterSetter(copy, call, key);
  }

  function possibleReplacement(
    node: SyntaxNode,
    local: boolean,
    writes?: MemberWrites,
    copy?: LiteralCopy<Scope>,
    indexed?: string,
  ) {
    if (!writes && copy?.retained?.lastUnknownCall === undefined) return;
    const member = node.parent;
    if (member?.childForFieldName('object')?.id !== node.id) return;
    const call = literalInvocation(member);
    if (call?.type !== 'call_expression') return;
    const key = indexed ?? literalMemberName(member);
    const before = local ? call.startIndex : 0;
    const at = writes ? firstPropertyWrite(writes, key, copy?.retained, before) : Infinity;
    const changedAtUse = at !== Infinity && (!local || at <= before);
    if (!changedAtUse) {
      if (!copy || !possibleWriterCall(copy, key, before)) return;
      if (preservesSiblings(copy, key, before)) return call;
    } else if (local && copy && retainsGuardedCall(copy, call, key, writes)) return call;
    // The unknown callback can also overwrite another field via this.
    if (copy?.retained) copy.blockedAt = Math.min(copy.blockedAt, before);
    return call;
  }

  function inspectCopy(copy: LiteralCopy<Scope>, node: SyntaxNode, scope: Scope, owner: Scope) {
    const member = node.parent;
    if (!member || !invokesMember(member)) return;
    const id = copy.literal.id;
    const key = literalMemberName(member) ?? '';
    const field = fields.get(id)?.get(key);
    if (
      unsafe.has(id) ||
      (field?.type !== 'method_definition' && !passiveLiteralMethod(copy, key))
    ) {
      // A single assignment leaves no competing stores to order. An earlier
      // copy cannot observe a closure which has yet to be read.
      let at = scope === owner ? node.startIndex : 0;
      if (scope !== owner && copy.writes?.length === 1)
        at = firstLiteralRead?.(bodyOf(scope), bodyOf(owner)) ?? 0;
      copy.blockedAt = Math.min(copy.blockedAt, at);
    }
  }

  function replacementReceiver(assignment: SyntaxNode, statement: SyntaxNode) {
    const handler = assignment.childForFieldName('right');
    if (
      (handler?.type !== 'arrow_function' && handler?.type !== 'function_expression') ||
      handler.childForFieldName('name') ||
      handler.childForFieldName('parameters')?.namedChildCount !== 0
    )
      return;
    const body = handler.childForFieldName('body');
    const result = propertyValueNode(
      body?.type === 'statement_block' ? singleReturnExpression(handler) : (body ?? undefined),
    );
    if (result?.type === 'object') return result;
    if (result?.type !== 'identifier') return;
    const prior = priorMemberBinding(statement);
    if (prior?.name === canonicalTypeScriptName(result.text)) return prior.value;
  }

  // The original method's receiver cannot be the target of a store
  // through a replacement returning a different, freshly created object.
  function separateReceiver(
    span: MethodMutation,
    member: SyntaxNode,
    write: SyntaxNode,
    key: string,
  ) {
    const writes = copied?.get(span.root)?.writes;
    const edit = writes?.length === 1 ? writes[0].write : undefined;
    if (!edit) return false;
    const statement = write.parent && previousWriteStatement(write.parent);
    const method = literalMemberName(member);
    const target = edit.childForFieldName('left');
    if (
      !statement ||
      !target ||
      !method ||
      edit.parent?.id !== statement.id ||
      literalMemberName(target) !== method ||
      !directAssignment(edit, write)
    )
      return false;
    const result = replacementReceiver(edit, statement);
    if (result?.type !== 'object' || result.id === span.root) return false;
    const entries = literalBindings(result);
    return !!entries && passiveFields(entries) && !!literalCallable(entries.get(key));
  }

  // Reading an own data field does not expose the object. A direct store
  // through a returned receiver updates only that field.
  function observeReceiverResult(
    scope: Scope | undefined,
    span: MethodMutation,
    member: SyntaxNode,
    activation?: SyntaxNode,
  ) {
    const call = outerReference(member).parent;
    if (!call) return;
    if (discardsResult(call, activation)) return span.deferred || undefined;
    if (!span.returned) return;
    if (!span.deferred || span.first !== Infinity) {
      span.keys.add(undefined);
      span.replacement = undefined;
      return;
    }
    const method = span.returned;
    const value = outerReference(call);
    const access = value.parent;
    if (access?.childForFieldName('object')?.id !== value.id) return;
    const key = literalMemberName(access) ?? (scope !== undefined && writtenKey?.(access, scope));
    if (!key) return;
    const known = literalCallable(fields.get(span.root)?.get(key));
    const field = outerReference(access);
    const write = field.parent;
    if (known && literalDataRead(write)) return true;
    if (write?.type !== 'assignment_expression' || write.childForFieldName('left')?.id !== field.id)
      return;
    const right = write.childForFieldName('right');
    if (right?.type !== 'identifier') return;
    if (inactiveCall(write) || separateReceiver(span, member, write, key)) return true;
    if (!known) return;
    span.keys.clear();
    span.keys.add(key);
    if (!activation && simpleLiteralParameters(method) && singleReturnExpression(method))
      span.replacement = { method, value: right, writerKey: literalMemberName(member) };
    return write;
  }

  function recordInvocation(
    scope: Scope | undefined,
    root: number,
    node: SyntaxNode,
    {
      local,
      explicitWrite,
      possibleReceiver,
      indexed,
      activation,
      earliest = 0,
    }: {
      local: boolean;
      explicitWrite?: SyntaxNode;
      possibleReceiver?: boolean;
      indexed?: string;
      activation?: SyntaxNode;
      earliest?: number;
    },
  ) {
    const member = node.parent;
    if (!member || member.childForFieldName('object')?.id !== node.id) return;
    const invoked = invokesMember(member);
    const name = indexed ?? literalMemberName(member);
    const methods = mutations;
    if (!methods) return;
    let span = methods.get(root + ':' + (name ?? ''));
    if (!invoked && !span?.getter) return;
    // A known receiver call can invoke another mutator. Bound the work by
    // using the literal's possible keys instead of walking the call chain.
    if (span?.delegate !== undefined && methods.has(root + ':' + span.delegate))
      span = methods.get(root + ':');
    if (!span) return name;
    const result =
      (span.deferred || span.returned) && invoked
        ? observeReceiverResult(scope, span, member, activation)
        : undefined;
    if (result === true) return name;
    const at = activation?.startIndex ?? (local ? node.startIndex : earliest);
    recordReplacement(
      span,
      member,
      at,
      local && !possibleReceiver && !explicitWrite,
      activation ?? result,
    );
    if (!local || (explicitWrite && at >= explicitWrite.endIndex))
      span.afterWrite = Math.min(span.afterWrite, at);
    return invoked ? name : undefined;
  }

  // Calling an installed writer through a choice can invalidate either
  // source. Only a single definite receiver proves the replacement.
  function inspectChoice(name: string, owner: Scope, node: SyntaxNode, local: boolean) {
    if (!writers) return;
    const roots = choices?.get(owner)?.get(name);
    if (!roots) return;
    node = outerParenthesizedExpression(node);
    for (const root of roots) {
      if (!root) continue;
      linkWriters(root, owner);
      if (!mutations) continue;
      const key = recordInvocation(local ? owner : undefined, root.id, node, {
        local,
        possibleReceiver: roots.length > 1,
      });
      inspectReceiver(node, root, key, local);
    }
  }

  // A direct write to a removed data key does not expose the receiver.
  function removedFieldWrite(node: SyntaxNode, root: number, writes?: MemberWrites) {
    if (!writes) return false;
    const member = node.parent;
    if (!member) return false;
    const assignment = member.parent;
    if (
      assignment?.type !== 'assignment_expression' ||
      assignment.childForFieldName('left')?.id !== member.id
    )
      return false;
    const key = literalMemberName(member);
    return !!key && writes.has(key) && !fields.get(root)?.has(key);
  }

  function retainedValue(copy: LiteralCopy<Scope>, key: string, at: number) {
    const edit = copy.retained && retainedField(copy.retained, key, at);
    if (!edit && copy.retained?.transfers?.has(key)) return copy.retained.transfers.get(key);
    return edit?.value ?? literalCallable(fields.get(copy.literal.id)?.get(key));
  }

  function transferValue(
    copy: LiteralCopy<Scope>,
    record: RetainedLiteral<Scope>,
    key: string,
    at: number,
  ) {
    if (
      record.uncertain &&
      (record.earliestWrite ?? 0) <= at &&
      firstPropertyWrite(record.uncertain, key, record, at) <= at
    )
      return;
    const writes = record.transferWrites;
    if (writes === null) return;
    const prior = writes?.get(key);
    if (!prior) return retainedValue(copy, key, at);
    const effect = replacementAt(prior, at);
    if (!effect?.statement || !installedLiteralValue(copy.literal, at, effect)) return;
    const direct = retainedField(record, key, at);
    if (direct && direct.at > effect.statement.endIndex) return direct.value;
    return installedBinding(effect, copy.owner, copy.owner, lookup, changed);
  }

  // The right side of a rebinding still reads the previous receiver. The
  // object has its own scope, so verify the exact initializer and pair.
  function transferField(copy: LiteralCopy<Scope>, member: SyntaxNode, indexed?: string) {
    const record = copy.retained;
    const reset = record?.reset;
    const transfers = reset?.retained?.transfers;
    if (!record || !reset || !transfers) return;
    const at = member.startIndex;
    if (at <= reset.literal.startIndex || at >= reset.literal.endIndex || at >= copy.blockedAt)
      return;
    const value = outerParenthesizedExpression(member);
    const pair = value.parent;
    if (pair?.parent?.id !== reset.literal.id || pair.childForFieldName('value')?.id !== value.id)
      return;
    const name = literalKey(pair);
    const key = indexed ?? literalMemberName(member);
    if (!name || !key || !transfers.has(name)) return;
    const field = transferValue(copy, record, key, at);
    if (field) transfers.set(name, field);
  }

  function retainedKey(
    node: SyntaxNode,
    scope: Scope,
    record?: RetainedLiteral<Scope>,
    root?: number,
  ) {
    if (!record && !mutations) return;
    const member = node.parent;
    if (
      member?.type !== 'subscript_expression' ||
      member.childForFieldName('object')?.id !== node.id ||
      literalMemberName(member) !== undefined ||
      (!record && !mutations?.has(root + ':'))
    )
      return;
    return writtenKey?.(member, scope);
  }

  function retainedTargetVisible(
    target: SyntaxNode | null | undefined,
    owner: Scope,
    scope: Scope,
  ) {
    if (!target || scope === owner) return true;
    if (bodyOf(owner) !== bodyOf(scope)) return false;
    const name = canonicalTypeScriptName(target.text);
    return lookup(scope, name) === lookup(owner, name);
  }

  function blockAfterCall(copy: LiteralCopy<Scope>, local: boolean, call?: SyntaxNode) {
    copy.blockedAt = Math.min(copy.blockedAt, local && call ? call.endIndex : 0);
  }

  // Start with the latest direct store. Only a later invocation of the
  // original setter can replace it with the method's value.
  function capturedDataTarget(
    copy: LiteralCopy<Scope>,
    key: string,
    call: SyntaxNode,
    value?: SyntaxNode,
  ) {
    const entry = fields.get(copy.literal.id)?.get(key);
    const field = value ?? literalCallable(entry);
    if (field?.type !== 'identifier' && field?.type !== 'shorthand_property_identifier') return;
    const target = sourceWriter(field, copy.owner, copy.retained, true);
    if (target && entry?.parent?.id === copy.literal.id)
      recordLiteralCall(call, copy.literal, undefined, true, entry);
    return target ?? null;
  }

  // The registration table has no execution order for a captured store.
  // Use its activation before falling back to ordinary property dispatch.
  function activatedField(
    copy: LiteralCopy<Scope>,
    scope: Scope,
    member: SyntaxNode,
    call: SyntaxNode,
    indexed?: string,
  ) {
    const record = copy.retained;
    if (scope !== copy.owner || !record || record.source) return;
    const setter = captured?.get(copy.literal.id);
    if (!setter && !record.mutations) return;
    const key = indexed ?? literalMemberName(member);
    if (!key) return;
    const edit = retainedField(record, key, call.startIndex);
    if (key === setter?.key) {
      const target = capturedDataTarget(copy, key, call, edit?.value);
      if (target !== undefined) return target;
    }
    if (record.activatedKeys?.has(key)) {
      if (edit) return edit.value;
      const initial = literalCallable(fields.get(copy.literal.id)?.get(key));
      return (initial && sourceWriter(initial, copy.owner, record)) ?? null;
    }
    if (!edit?.write) return;
    // A definite local write can follow a closure through another private name.
    const origin = copy.writes?.[0]?.name;
    if (
      edit.at !== edit.write.endIndex ||
      (origin && changed.get(scope)?.get(origin)?.memberWrites?.get(key) === 0)
    )
      return edit.value;
  }

  // A field supplied by a spread is declared on an earlier allocation.
  // There is no property registration for it on the current receiver.
  function inheritedSpreadField(copy: LiteralCopy<Scope>, key?: string) {
    // An alias can write through a different name even when the spread
    // has an explicit initializer for this key.
    if (copy.spreadAlias) return true;
    const field = key && fields.get(copy.literal.id)?.get(key);
    return field && field.startIndex < copy.literal.startIndex;
  }

  function inspectRetained(
    node: SyntaxNode,
    copy: LiteralCopy<Scope>,
    scope: Scope,
    indexed?: string,
    invoked?: string | null,
  ) {
    const { owner, blockedAt } = copy;
    const member = node.parent;
    if (member?.childForFieldName('object')?.id !== node.id) return;
    const call = literalInvocation(member);
    if (call?.type !== 'call_expression') return transferField(copy, member, indexed);
    const selected = invoked ?? indexed ?? literalMemberName(member);
    if (invoked !== null) retainedEffects(copy, selected, node.startIndex);
    if (blockedAt < Infinity && (scope !== owner || call.startIndex >= blockedAt))
      return publishExposedCall(call, null);
    const activated = activatedField(copy, scope, member, call, invoked ?? indexed);
    if (activated !== undefined) return publishExposedCall(call, activated, indexed);
    // Pattern stores and spread properties have no standalone registration
    // on this receiver. Only the retained copy knows their stored values.
    if (
      !inheritedSpreadField(copy, selected) &&
      !copy.retained?.source &&
      !copy.retained?.patternWrite &&
      !mutations?.get(copy.literal.id + ':' + (invoked ?? ''))?.external
    )
      return;
    const key =
      selected ??
      indexedCalls?.get(sourceRangeKey(nodeToCapture('@reference.call.member', call).range))?.name;
    if (key) publishRetainedField(copy, key, scope, call, indexed);
  }

  function publishRetainedField(
    copy: LiteralCopy<Scope>,
    key: string,
    scope: Scope,
    call: SyntaxNode,
    indexed?: string,
  ) {
    const { owner } = copy;
    const field = retainedValue(copy, key, call.startIndex);
    // Methods keep the literal's own declaration and invocation evidence.
    if (field === undefined || field?.type === 'method_definition') return;
    const target = field && sourceWriter(field, owner, copy.retained);
    if (!target && writers) blockAfterCall(copy, scope === owner, call);
    if (!retainedTargetVisible(target, owner, scope)) return publishExposedCall(call, null);
    if (delegates && target && scope === owner)
      recordDelegate(copy.literal, owner, canonicalTypeScriptName(target.text), call);
    publishExposedCall(call, target, indexed);
  }

  // A copied field sees the last definite store to that key. Keep the
  // order of competing writers only while evaluating a replacement object.
  function transferWriter(
    record: RetainedLiteral<Scope>,
    effect: MethodMutation | undefined,
    at: number,
  ) {
    if (record.transferWrites === null) return;
    const key = effect?.keys.size === 1 && effect.keys.values().next().value;
    if (!effect || !key || effect.first > at) {
      record.transferWrites = null;
      return;
    }
    const writes = (record.transferWrites ??= new Map());
    writes.set(key, combineMethods(writes.get(key), effect));
  }

  // An untouched private method with no receiver stores cannot replace
  // a sibling. Explicit stores and escapes still take precedence.
  function passiveLiteralMethod(copy: LiteralCopy<Scope>, key: string) {
    if (
      unsafe.has(copy.literal.id) ||
      copy.writes ||
      copy.blockedAt !== Infinity ||
      returned?.dynamicScopes ||
      returned?.moduleWrites === 'dynamic'
    )
      return false;
    const field = fields.get(copy.literal.id)?.get(key) ?? copy.data?.get(key);
    if (field?.type === 'method_definition') return true;
    const target = literalCallable(field);
    if (target?.type !== 'identifier' && target?.type !== 'shorthand_property_identifier')
      return false;
    const binding = stableBinding?.(target, copy.owner);
    const method = binding?.value;
    if (
      !binding ||
      method?.type !== 'function_declaration' ||
      !simpleLiteralParameters(method) ||
      changed.get(binding.owner)?.get(binding.name)?.reassigned
    )
      return false;
    const receiver = receiverUsers?.get(method.id);
    return receiver === undefined || receiver === 'alias';
  }

  // A writer can itself replace a writer. Revisit an ordered replacement
  // when a later call changes which method is installed.
  function retainedEffects(
    copy: LiteralCopy<Scope>,
    key: string | undefined,
    at: number,
    certain = true,
  ) {
    const record = copy.retained;
    // A replaced writer is inactive. An unknown key can still mutate the receiver.
    if (!record) return;
    const root = copy.literal.id;
    if (!key && at < Infinity && mutations?.has(root + ':'))
      record.lastUnknownCall = Math.max(record.lastUnknownCall ?? 0, at);
    const effect = key ? mutations?.get(root + ':' + key) : undefined;
    if (record.reset?.retained?.transfers && at < record.reset.literal.endIndex) {
      if (!effect && key && passiveLiteralMethod(copy, key)) return;
      transferWriter(record, certain ? effect : undefined, at);
    }
    if (!effect || at === Infinity || (effect.first !== at && effect.second === undefined)) return;
    trackWriterInstallation(record, root, effect);
  }

  function trackWriterInstallation(
    record: RetainedLiteral<Scope>,
    root: number,
    effect: MethodMutation,
  ) {
    const target = effect.replacement?.value;
    const installs = target && writers?.has(canonicalTypeScriptName(target.text));
    for (const field of effect.keys) {
      if (field && (installs || mutations?.get(root + ':' + field)?.external)) {
        record.installed ??= new Map();
        record.installed.set(field, combineMethods(record.installed.get(field), effect));
      }
    }
  }

  // A named callback can replace a writer of the same data key. Reuse
  // the existing mutation slot only before any previous use of the key.
  function installedWriter(
    copy: LiteralCopy<Scope>,
    key: string,
    at: number,
    value: LiteralReplacement | undefined,
  ) {
    // storedWriter has already compared this setter with the last direct
    // assignment. Only an untracked write can still obscure the value.
    const record = copy.retained;
    if (
      !value?.statement ||
      at >= copy.blockedAt ||
      at > (mutations?.get(copy.literal.id + ':')?.unknownAt ?? Infinity) ||
      (record?.uncertain && firstPropertyWrite(record.uncertain, key, record, at) <= at) ||
      !installedLiteralValue(copy.literal, at, value)
    )
      return false;
    const target = installedBinding(value, copy.owner, copy.owner, lookup, changed);
    return !!target && activeRetainedWriter(copy, key, target, true);
  }

  // An optional installation is harmless when it writes back exactly the
  // original declaration, and no other store to the field is possible.
  function preservesCallback(copy: LiteralCopy<Scope>, key: string, value: LiteralReplacement) {
    const record = copy.retained;
    if (!record || record.mutations?.has(key)) return false;
    const replacement = installedBinding(value, copy.owner, copy.owner, lookup, changed);
    const field = retainedValue(copy, key, 0);
    const target = field && sourceWriter(field, copy.owner, record);
    return (
      !!replacement &&
      !!target &&
      canonicalTypeScriptName(replacement.text) === canonicalTypeScriptName(target.text)
    );
  }

  function storedWriter(copy: LiteralCopy<Scope>, key: string, call: SyntaxNode, local: boolean) {
    const record = copy.retained;
    const effect = record?.installed?.get(key);
    if (!record || !effect || (local && effect.first >= call.startIndex)) return;
    const value = replacementAt(effect, call.startIndex);
    const store = value?.statement;
    if (value && !store && preservesCallback(copy, key, value)) return;
    const direct = retainedField(record, key, call.startIndex);
    if (store && direct && direct.at > store.endIndex) return;
    pending.push({ root: copy.literal, key, call, local });
    if (local && installedWriter(copy, key, call.startIndex, value)) return true;
    // Keep the writer's own declaration. Its unknown effects cannot use
    // the method body that used to be installed on the receiver.
    blockAfterCall(copy, local, call);
    return false;
  }

  function preservesPrivateFields(
    copy: Pick<LiteralCopy<Scope>, 'owner' | 'retained'>,
    field: SyntaxNode,
    call?: SyntaxNode,
  ) {
    const binding = stableBinding?.(field, copy.owner);
    const callback = binding?.value;
    if (!callback || !simpleLiteralParameters(callback)) return false;
    const body = callback.childForFieldName('body');
    if (body?.namedChildCount === 0) return true;
    if (!body || copy.retained?.source || call?.type !== 'call_expression') return false;
    if (changed.get(binding.owner)?.get(binding.name)?.reassigned) return false;
    // An outer function with no access to this cannot reach this private
    // literal by name. Returning a closure alone does not execute its body.
    return (
      (call.parent?.type === 'expression_statement' && returnsClosure(body)) ||
      (callback.type === 'function_declaration' &&
        bodyOf(binding.owner) !== bodyOf(copy.owner) &&
        call.childForFieldName('arguments')?.namedChildCount === 0 &&
        !receiverUsers?.has(callback.id) &&
        !returned?.dynamicScopes &&
        returned?.moduleWrites !== 'dynamic')
    );
  }

  function independentReset(record?: RetainedLiteral<Scope>) {
    return record?.source && !record.transfers && !record.reset?.retained?.transfers;
  }

  function selectedWriter(copy: LiteralCopy<Scope>, node: SyntaxNode, key: string, local: boolean) {
    const field = retainedValue(copy, key, node.startIndex);
    const record = copy.retained;
    if (independentReset(record)) return !field || !!writerAt(field, copy.owner, record);
    if (field && activeRetainedWriter(copy, key, field)) return true;
    const call = literalInvocation(node.parent);
    if (field && preservesPrivateFields(copy, field, call)) return false;
    blockAfterCall(copy, local, call);
    return false;
  }

  // Only the value active at the call can perform a receiver write. A
  // direct store to plain data never invokes a previous writer.
  function activeWriter(
    node: SyntaxNode,
    copy: LiteralCopy<Scope>,
    local: boolean,
    indexed?: string,
  ) {
    const record = copy.retained;
    if (!record?.installed && !record?.mutations && !record?.uncertain) return true;
    const member = node.parent;
    const key = member && (indexed ?? literalMemberName(member));
    if (!key) return true;
    const call = record.installed && literalInvocation(member);
    if (call?.type === 'call_expression') {
      const stored = storedWriter(copy, key, call, local);
      if (stored !== undefined) return stored;
    }
    if (!record.mutations?.has(key) && !record.uncertain?.has(key)) return true;
    const write = member.parent;
    if (
      write?.type === 'assignment_expression' &&
      write.childForFieldName('left')?.id === member.id
    )
      return false;
    if (!invokesMember(member) || !mutations?.get(copy.literal.id + ':' + key)?.external)
      return true;
    return selectedWriter(copy, node, key, local);
  }

  type Deferred = {
    copy: LiteralCopy<Scope>;
    other?: LiteralCopy<Scope>;
    at: number;
    receiver: SyntaxNode;
    call: SyntaxNode;
    scope: Scope;
    activation?: SyntaxNode;
    repeated?: readonly SyntaxNode[];
  };
  let deferred: Map<number, Deferred> | undefined;
  let afterReset: Map<LiteralCopy<Scope>, Deferred[]> | undefined;
  // Each call through a captured alias must operate on the same allocation.
  function activationBeforeReset(
    body: Scope,
    enclosing: Scope,
    call: SyntaxNode,
    reset: SyntaxNode,
    allowRepeated: boolean,
  ) {
    const repeated: SyntaxNode[] | undefined = allowRepeated ? [] : undefined;
    const activation = literalActivation?.(body, enclosing, call, repeated);
    if (!activation) return;
    if (!repeated?.length) return { activation };
    if (
      activation.endIndex <= reset.startIndex &&
      repeated.every((item) => item.endIndex <= reset.startIndex)
    )
      return { activation, repeated };
  }

  function capturedRead(body: Scope, enclosing: Scope, next: LiteralCopy<Scope>) {
    if (body === enclosing) return;
    const at = firstLiteralRead?.(body, enclosing) ?? 0;
    // An uncalled closure cannot change an independent allocation.
    if (at !== Infinity || next.retained?.transfers) return at;
  }

  // Record captured calls in the existing writer pass. A later function
  // declaration can invalidate an earlier read in the new initializer.
  function deferredTransfer(node: SyntaxNode, scope: Scope) {
    const name = canonicalTypeScriptName(node.text);
    const bindings = objects.get(name);
    if (!bindings) return;
    const owner = lookup(scope, name);
    const root = owner && bindings.get(owner);
    const copy = root && copied?.get(root.id);
    const record = copy?.retained;
    const next = record?.reset;
    if (!owner || !copy || !record || !next?.retained) return;
    const body = bodyOf(scope);
    // The local alias can belong to the closure while its allocation
    // and the later rebinding both belong to the enclosing function.
    const enclosing = bodyOf(copy.owner);
    const at = capturedRead(body, enclosing, next);
    if (at === undefined) return;
    const receiver = outerParenthesizedExpression(node);
    const member = receiver.parent;
    if (member?.childForFieldName('object')?.id !== receiver.id) return;
    const call = literalInvocation(member);
    if (call?.type !== 'call_expression') return;
    const before = at < next.literal.endIndex;
    const source = owner === copy.owner && name === record.source;
    const schedule =
      !before || (owner === copy.owner && at >= record.alias.endIndex)
        ? activationBeforeReset(
            body,
            enclosing,
            call,
            next.literal,
            !source && before && !record.mutations,
          )
        : undefined;
    deferred ??= new Map();
    deferred.set(node.id, {
      copy: source && !before ? next : copy,
      other: source && before && !schedule ? next : undefined,
      at: schedule?.activation.startIndex ?? at,
      receiver,
      call,
      scope,
      activation: schedule?.activation,
      repeated: schedule?.repeated,
    });
  }

  function deferredTarget(
    copy: LiteralCopy<Scope>,
    key: string | undefined,
    activation?: SyntaxNode,
  ) {
    const { literal, owner, retained } = copy;
    const writes = mutations?.get(literal.id + ':')?.keys;
    if (
      !key ||
      !retained ||
      copy.blockedAt < Infinity ||
      (!activation && retained.mutations?.has(key)) ||
      retained.uncertain?.has(key) ||
      retained.uncertain?.has(undefined) ||
      (writes?.has(key) &&
        (retained.source ||
          !activation ||
          retained.installed?.has(key) ||
          possibleWriterCall(copy, key, activation.startIndex))) ||
      writes?.has(undefined)
    )
      return;
    const value = retainedValue(copy, key, activation?.startIndex ?? 0);
    if (value?.type === 'method_definition') return value;
    return value && sourceWriter(value, owner, retained);
  }

  function activeRetainedWriter(
    copy: LiteralCopy<Scope>,
    key: string,
    target: SyntaxNode,
    installed = false,
  ) {
    const span = mutations?.get(copy.literal.id + ':' + key);
    if (!span || (installed && !span.external)) return false;
    if (!installed && !copy.retained?.mutations?.has(key)) return true;
    // Linking several possible methods drops their replacement. A single
    // invocation can restore it only for the same, unique written key.
    const selected = writerAt(target, copy.owner, copy.retained);
    if (
      !selected ||
      span.first !== Infinity ||
      span.keys.size !== 1 ||
      !span.keys.has(selected.key)
    )
      return false;
    // The only receiver use in an outer writer is its store. Its value
    // may be opaque, but a known key cannot replace a sibling and even
    // an unknown key can be overwritten by a later direct assignment.
    if (selected.isolatedStore !== undefined) {
      const declaration = lookup(copy.owner, selected.name);
      return (
        !!declaration &&
        bodyOf(declaration) !== bodyOf(copy.owner) &&
        receiverUsers?.get(selected.isolatedStore) === 'single' &&
        !returned?.dynamicScopes &&
        returned?.moduleWrites !== 'dynamic'
      );
    }
    if (!selected.replacement || !selected.key) return false;
    span.replacement = { ...selected.replacement };
    return true;
  }

  function deferredMember(
    copy: LiteralCopy<Scope>,
    node: SyntaxNode,
    key: string | undefined,
    at: number,
    activation?: SyntaxNode,
  ) {
    const { literal, owner } = copy;
    if (writers) linkWriters(literal, owner, copy);
    const target = deferredTarget(copy, key, activation);
    // Without a transferred member only a writer can change this private
    // allocation. Reading an ordinary callback cannot invalidate the next call.
    if (key && independentReset(copy.retained) && !mutations?.has(literal.id + ':' + key))
      return target;
    // Unread local functions still have static references. Their method
    // bodies cannot replace a receiver field in the enclosing function.
    if (at === Infinity || (key && passiveLiteralMethod(copy, key))) return target;
    // The called method may itself have been replaced. Its original
    // implementation no longer proves what it writes to the receiver.
    if (!target || !key || !mutations || !activeRetainedWriter(copy, key, target))
      copy.blockedAt = Math.min(copy.blockedAt, at);
    else
      recordInvocation(undefined, literal.id, node, {
        local: !!activation,
        indexed: key,
        activation,
        earliest: at,
      });
    return target;
  }

  function installedBeforeUse(item: Deferred, key: string | undefined) {
    const { copy, call, scope, receiver, at } = item;
    if (
      !key ||
      !copy.writes ||
      copy.exposedAt !== undefined ||
      copy.blockedAt < at ||
      returned?.dynamicScopes ||
      returned?.moduleWrites === 'dynamic'
    )
      return;
    const reads = argumentReads?.(bodyOf(scope), bodyOf(copy.owner));
    if (reads?.length === 1) return repeatedArgument(copy, receiver, call, key, reads);
  }

  function retainedReceiverRead(
    copy: LiteralCopy<Scope>,
    call: SyntaxNode,
    field: SyntaxNode | null | undefined,
    deferred?: Deferred,
  ) {
    if (!receiverReads || !field || returned?.dynamicScopes || returned?.moduleWrites === 'dynamic')
      return;
    const { literal, owner } = copy;
    const declaration = unannotatedLiteral(literal, hasDeclaredType);
    const scheduled = !deferred || (deferred.activation && !deferred.other && !deferred.repeated);
    const fresh = !!(
      declaration &&
      scheduled &&
      freshDelegate(declaration, call, undefined, deferred?.activation, owner)
    );
    observeReceiverRead(literal, owner, field, fresh);
  }

  // A captured source may refer to either allocation. Keep a stable
  // method only when both resolutions identify the same declaration.
  function inspectDeferred(item: Deferred) {
    const { copy, other, at, receiver: node, call, scope, activation } = item;
    memberRead(node, copy.literal, copy.owner);
    const member = node.parent;
    if (!member) return;
    const indexed = retainedKey(node, scope, copy.retained);
    const key = indexed ?? literalMemberName(member);
    const target = deferredMember(copy, node, key, at, activation);
    retainedEffects(copy, key, at, !!activation);
    if (item.repeated)
      for (const activation of item.repeated) {
        deferredMember(copy, node, key, activation.startIndex, activation);
        retainedEffects(copy, key, activation.startIndex);
      }
    const peer = other && deferredMember(other, node, key, at);
    if (other) retainedEffects(other, key, at, false);
    retainedReceiverRead(copy, call, target, item);
    if (target?.type === 'method_definition' && !other)
      return recordLiteralCall(call, copy.literal);
    // An opaque method body can change the receiver only after the first
    // invocation has fetched that method. Keep its effects conservative.
    if (
      !target &&
      !other &&
      !item.repeated &&
      copy.retained?.source &&
      (installedBeforeUse(item, key) ||
        (activation && initialMethodCall(node, copy.literal, scope, copy.owner, activation)))
    )
      return;
    const name = target && canonicalTypeScriptName(target.text);
    if (
      !name ||
      lookup(scope, name) !== lookup(copy.owner, name) ||
      (other && (!peer || canonicalTypeScriptName(peer.text) !== name))
    )
      return publishExposedCall(call, null);
    return publishExposedCall(call, target, indexed);
  }

  // Extracting a proven data property does not invoke it on the receiver.
  function storesMemberRead(parent: SyntaxNode, value: SyntaxNode, reset?: SyntaxNode) {
    if (parent.type === 'assignment_expression')
      return parent.childForFieldName('right')?.id === value.id;
    if (parent.childForFieldName('value')?.id !== value.id) return false;
    if (parent.type === 'variable_declarator')
      return parent.childForFieldName('name')?.type === 'identifier';
    return !!reset && parent.type === 'pair' && parent.parent?.id === reset.id;
  }

  function savesDataField(
    node: SyntaxNode,
    literal: SyntaxNode,
    record?: RetainedLiteral<Scope>,
    indexed?: string,
  ) {
    const reset = record?.reset;
    const member = node.parent;
    if (!member || member.childForFieldName('object')?.id !== node.id) return false;
    const value = outerParenthesizedExpression(member);
    const alias = value.parent;
    if (!alias || !storesMemberRead(alias, value, reset?.literal)) return false;
    const key = indexed ?? literalMemberName(member);
    if (!key) return false;
    const entry = fields.get(literal.id)?.get(key);
    if (record?.transfers || reset?.retained?.transfers) return !!entry;
    const field = literalCallable(entry);
    return field?.type === 'identifier' || field?.type === 'shorthand_property_identifier';
  }

  function receiverCopy(initial: SyntaxNode, name: string, node: SyntaxNode) {
    const copy = activeLiteralCopy(copied?.get(initial.id), name, node);
    if (!copy?.retained?.source || !afterReset) return copy;
    const calls = afterReset.get(copy);
    if (calls) {
      afterReset.delete(copy);
      calls.forEach(inspectDeferred);
    }
    return copy;
  }

  function inactiveCall(call: SyntaxNode) {
    const branch = expressionBranch(call);
    return !!branch && propertyBranchTaken(branch) === false;
  }

  function checkInstalledMethod(root: SyntaxNode, owner: Scope, node: SyntaxNode, key: string) {
    const method = mutations?.get(root.id + ':' + key);
    if (!method?.replacement?.statement || method.external || method.keys.size !== 1) return;
    const target = method.keys.values().next().value;
    const value = method.replacement;
    if (target && mutations?.has(root.id + ':' + target)) {
      value.preservesFields ??=
        !!installedBinding(value, owner, owner, lookup, changed) &&
        preservesPrivateFields({ owner }, value.value, literalInvocation(node.parent));
    }
  }

  function keepsInitialCallback(node: SyntaxNode, root: SyntaxNode, owner: Scope, scope: Scope) {
    if (
      !guardedWriters ||
      scope !== owner ||
      returned?.dynamicScopes ||
      returned?.moduleWrites === 'dynamic'
    )
      return false;
    const member = node.parent;
    const call = literalInvocation(member);
    if (!member || !call) return false;
    const name = literalMemberName(member);
    const writer = name && mutations?.get(root.id + ':' + name);
    if (!writer?.guarded || writer.first !== Infinity) return false;
    const declaration = unannotatedLiteral(root, hasDeclaredType);
    const { key, whenTruthy } = writer.guarded;
    if (!declaration || !initialDataCallback(root.id, owner, key, declaration, call)) return false;
    if (!whenTruthy) return call;
    // A logical assignment writes only on the true branch. The next
    // invocation needs a new proof, even when it calls the same method.
    writer.replacement = { ...whenTruthy, writerKey: writer.external ? undefined : name };
    return false;
  }

  function initialDataCallback(
    root: number,
    owner: Scope,
    key: string,
    declaration: SyntaxNode,
    call: SyntaxNode,
  ) {
    const initial = literalCallable(fields.get(root)?.get(key));
    if (!initial) return false;
    const record = copied?.get(root)?.retained;
    const edit = record && retainedField(record, key, call.startIndex);
    if (!freshDelegate(declaration, call, edit?.write)) return false;
    const field = edit?.value ?? initial;
    if (field.type === 'method_definition' || callableKinds.has(field.type)) return true;
    const value = stableBinding?.(field, owner)?.value;
    return !!value && (value.type === 'function_declaration' || callableKinds.has(value.type));
  }

  function namedWriterCall(node: SyntaxNode, root: SyntaxNode, copy?: LiteralCopy<Scope>) {
    if (copy?.retained && captured?.get(root.id)?.method?.type !== 'function_declaration') return;
    if (mutations?.has(root.id + ':')) return literalInvocation(node.parent);
  }

  // The stores for a private receiver are already ordered. In common cases
  // there is just one and no position cache is needed.
  let writePositions: { cursors: Map<readonly unknown[], number> } | undefined;
  function priorWriterStore(writes: AliasWrite<Scope>[], at: number) {
    if (writes.length === 1) return writes[0];
    writePositions ??= { cursors: new Map() };
    return writes[partitionPoint(writePositions, writes, (event) => event.at < at) - 1];
  }

  // An assignment can remove a setter before the closure invoking it runs.
  // Only a known replacement can preserve the earlier sibling callback.
  function skipWriterCall(
    root: SyntaxNode,
    member: SyntaxNode | null,
    call: SyntaxNode,
    activation?: SyntaxNode,
    copy?: LiteralCopy<Scope>,
  ) {
    if (inactiveCall(call)) return true;
    if (!member || !copy?.writes) return false;
    const key = literalMemberName(member);
    const writer = key && mutations?.get(root.id + ':' + key);
    if (!writer) return false;
    const at = activation ?? call;
    const edit = priorWriterStore(copy.writes, at.startIndex);
    const write = edit?.write;
    if (!write || write.endIndex > at.startIndex) return false;
    const left = write.childForFieldName('left');
    if (!left || key !== (literalMemberName(left) ?? writtenKey?.(left, edit.scope))) return false;
    const handler = directAssignment(write, at) ? write.childForFieldName('right') : null;
    const selected = immediateWriterTarget(handler, edit.scope);
    const idle = selected
      ? preservesPrivateFields({ owner: edit.scope }, selected, call)
      : handler && idleReplacement(handler);
    // The next call can be certain even when its effects on other fields are unknown.
    const direct = selected && !activation && callStatement(call);
    const statement = outerParenthesizedExpression(write).parent;
    const immediate = statement && direct && nextStatement(statement)?.id === direct.id;
    publishExposedCall(call, idle || immediate ? selected : null);
    if (idle) return true;
    const active =
      handler &&
      !copy.retained &&
      edit.scope === copy.owner &&
      installedStore(handler, writer, edit.scope);
    if (active) {
      recordReplacement(active, member, at.startIndex, true, activation);
      return true;
    }
    limitReceiver(mutations.get(root.id + ':'), at.startIndex);
    return false;
  }

  function immediateWriterTarget(value: SyntaxNode | null, owner: Scope) {
    if (
      value?.type === 'identifier' &&
      capturedValue(value, owner, lookup, changed, false) === value
    )
      return value;
    return null;
  }

  // An assigned method has its own invocation order. Keep the initial
  // method intact for earlier calls, even if a later closure is seen first.
  function installedStore(handler: SyntaxNode, writer: MethodMutation, owner: Scope) {
    if (handler.type !== 'function_expression' || handler.childForFieldName('name')) return;
    if (
      !mutations ||
      !writer.replacement ||
      writer.guarded ||
      writer.external ||
      writer.keys.size !== 1
    )
      return;
    const id = 'function:' + handler.id;
    const existing = mutations.get(id);
    if (existing) return existing;
    const write = handler.childForFieldName('body')?.firstNamedChild?.firstNamedChild;
    const left = write?.childForFieldName('left');
    if (!write || left?.childForFieldName('object')?.type !== 'this') return;
    const key = literalMemberName(left);
    if (!key || !writer.keys.has(key)) return;
    const effect = literalReplacement(handler, write);
    if (!effect || !installedBinding(effect, owner, owner, lookup, changed)) return;
    effect.writerKey = writer.replacement.writerKey;
    const active = {
      root: writer.root,
      keys: writer.keys,
      first: Infinity,
      afterWrite: Infinity,
      replacement: effect,
    };
    mutations.set(id, active);
    return active;
  }

  function idleReplacement(value: SyntaxNode) {
    const body = value.childForFieldName('body');
    return (
      callableKinds.has(value.type) &&
      value.childForFieldName('parameters')?.namedChildCount === 0 &&
      body?.type === 'statement_block' &&
      body.namedChildCount === 0
    );
  }

  // A lexical block executes in its containing body. An escaping closure
  // can run earlier than the position of the call in its source.
  function earliestInvocation(node: SyntaxNode, scope: Scope, owner: Scope) {
    const body = bodyOf(scope);
    const enclosing = bodyOf(owner);
    return body === enclosing ? node.startIndex : firstLiteralRead?.(body, enclosing);
  }

  function inspectInvocation(
    node: SyntaxNode,
    root: SyntaxNode,
    scope: Scope,
    owner: Scope,
    indexed: string | undefined,
    copy?: LiteralCopy<Scope>,
    write?: SyntaxNode,
  ) {
    if (!mutations) return;
    const preserved = keepsInitialCallback(node, root, owner, scope);
    if (preserved) {
      recordLiteralCall(preserved, root);
      return null;
    }
    const named = namedWriterCall(node, root, copy);
    const nested = named && scope !== owner;
    const activation = nested
      ? literalActivation?.(bodyOf(scope), bodyOf(owner), named)
      : undefined;
    if (named && skipWriterCall(root, node.parent, named, activation, copy)) return null;
    const earliest = nested ? earliestInvocation(node, scope, owner) : 0;
    const key = recordInvocation(scope, root.id, node, {
      local: scope === owner || !!activation,
      explicitWrite: copy ? undefined : write,
      indexed,
      activation,
      earliest,
    });
    if (key && scope === owner && (!copy || (copy.retained && !copy.retained.source)))
      checkInstalledMethod(root, owner, node, key);
    if (fields.get(root.id)) {
      const writer = !copy && immutableWriter(root, key, scope, owner, activation, earliest, write);
      inspectReceiver(
        node,
        root,
        key,
        scope === owner || bodyOf(scope) === bodyOf(owner) || writer === 'local',
        indexed,
        copy?.retained ? undefined : (copy?.owner ?? owner),
        writer === 'captured',
      );
    }
    return key;
  }

  function immutableWriter(
    root: SyntaxNode,
    key: string | undefined,
    scope: Scope,
    owner: Scope,
    activation: SyntaxNode | undefined,
    earliest: number | undefined,
    write?: SyntaxNode,
  ) {
    if (!key || !mutations?.has(root.id + ':' + key)) return;
    const effects = mutations.get(root.id + ':');
    if (!effects || effects.keys.has(key) || effects.keys.has(undefined)) return;
    if (activation || earliest === Infinity) return 'local';
    // Arguments can prevent ordering the writer's effects without changing
    // which method runs. Reject opaque uses at publication, even later ones.
    if (
      write ||
      !earliest ||
      earliest < root.endIndex ||
      returned?.dynamicScopes ||
      returned?.moduleWrites === 'dynamic'
    )
      return;
    const reads = argumentReads?.(bodyOf(scope), bodyOf(owner));
    if (reads?.length === 1 && simpleInvocation(reads[0])) return 'captured';
  }

  function waitForWrites(item: Deferred) {
    afterReset ??= new Map();
    const calls = afterReset.get(item.copy);
    if (calls) calls.push(item);
    else afterReset.set(item.copy, [item]);
  }

  function conditionalKeys(target: SyntaxNode | undefined, scope: Scope) {
    let index = propertyValueNode(target?.childForFieldName('index') ?? undefined);
    if (index?.type === 'identifier') index = stableBinding?.(index, scope)?.value;
    if (index?.type !== 'ternary_expression') return;
    const yes = propertyName(index.childForFieldName('consequence'));
    const no = propertyName(index.childForFieldName('alternative'));
    if (yes !== undefined && no !== undefined) return { yes, no, index };
  }

  function excludesKey(event: AliasWrite<Scope>, key: string) {
    const target = propertyValueNode(event.write?.childForFieldName('left') ?? undefined);
    const keys = conditionalKeys(target, event.scope);
    return !!keys && keys.yes !== key && keys.no !== key;
  }

  // Either the callback or its sole setter may run. Record a possible store
  // while leaving the selected callee unresolved.
  function possibleSetter(
    copy: LiteralCopy<Scope>,
    setter: CapturedWriter<Scope>,
    node: SyntaxNode,
  ) {
    const member = node.parent;
    if (
      !mutations ||
      !member ||
      !literalInvocation(member) ||
      copy.writes?.length !== 1 ||
      copy.retained?.uncertain
    )
      return false;
    const keys = conditionalKeys(member, copy.owner);
    if (!keys || keys.yes === keys.no || mutations.has(copy.literal.id + ':' + setter.key))
      return false;
    const { yes, no, index } = keys;
    const test = propertyValueNode(index.childForFieldName('condition') ?? undefined);
    if (!test || literalCondition(test) !== undefined) return false;
    if ((yes === setter.name && no === setter.key) || (no === setter.name && yes === setter.key))
      return (
        recordInvocation(undefined, copy.literal.id, node, {
          local: true,
          possibleReceiver: true,
          indexed: setter.name,
        }) === setter.name
      );
    return false;
  }

  // A computed or pattern store can replace a data callback without invoking
  // literal methods. Reuse the ordered writes before trusting its initializer.
  function skipsComputedWrite(copy: LiteralCopy<Scope>, receiver: SyntaxNode, scope: Scope) {
    const pattern = copy.retained?.patternWrite;
    const writes = pattern ? copy.writes : copy.retained?.unknownWrites;
    const member = receiver.parent;
    if (!member || !literalInvocation(member)) return true;
    const key = literalMemberName(member) ?? writtenKey?.(member, scope);
    if (!writes) return !inheritedSpreadField(copy, key);
    if (writes.length !== 1 || scope !== copy.owner) return false;
    const [event] = writes;
    if (
      event.scope !== scope &&
      (firstLiteralRead?.(bodyOf(event.scope), bodyOf(scope)) ?? 0) > receiver.startIndex
    )
      return true;
    if (pattern) return !!event.write && inactiveCall(outerParenthesizedExpression(event.write));
    return !!key && excludesKey(event, key);
  }

  // Property registrations in different functions have no common source
  // order. Only select a stored callback when the call order proves it.
  function orderedClosureField(copy: LiteralCopy<Scope>, receiver: SyntaxNode, scope: Scope) {
    const record = copy.retained;
    if (scope !== copy.owner || !record?.activatedKeys) return false;
    const member = receiver.parent;
    if (!member || !literalInvocation(member)) return false;
    const key = literalMemberName(member) ?? writtenKey?.(member, scope);
    // Let possibleReplacement withhold a call when a saved field has
    // several possible values. Ordinary property dispatch sees only its seed.
    return !!key && record.activatedKeys.has(key);
  }

  function orderedClosureKey(record: RetainedLiteral<Scope>, key: string, at: number) {
    return (
      !!record.activatedKeys?.has(key) &&
      (!record.uncertain || firstPropertyWrite(record.uncertain, key, record, at) > at)
    );
  }

  // A captured receiver reads the method at the invocation of its
  // enclosing function, even when that function is declared later.
  function skipDirectCall(copy: LiteralCopy<Scope>, receiver: SyntaxNode, scope: Scope) {
    if (!mutations?.has(copy.literal.id + ':')) {
      if (orderedClosureField(copy, receiver, scope)) return false;
      return skipsComputedWrite(copy, receiver, scope);
    }
    if (scope === copy.owner) return false;
    const setter = captured?.get(copy.literal.id);
    if (
      setter?.method?.type === 'function_declaration' &&
      receiver.parent &&
      literalMemberName(receiver.parent) === setter.name
    )
      return false;
    const call = literalInvocation(receiver.parent);
    if (call?.type !== 'call_expression') return;
    const body = bodyOf(scope);
    const parent = bodyOf(copy.owner);
    if (body === parent) return;
    const activation = literalActivation?.(body, parent, call);
    if (!activation || activation.startIndex <= copy.literal.endIndex) return;
    waitForWrites({ copy, receiver, call, scope, activation, at: activation.startIndex });
    return true;
  }

  // One branch can call the setter while the other keeps the initializer.
  // Ordinary property dispatch already exposes both possible callbacks.
  function conditionalSetter(copy: LiteralCopy<Scope>, setter: CapturedWriter<Scope>) {
    if (copy.writes?.length !== 1 || copy.retained?.uncertain) return false;
    const span = mutations?.get(copy.literal.id + ':' + setter.name);
    if (!span || span.first === Infinity || span.second !== undefined) return false;
    const site = span.replacement?.statement?.firstNamedChild;
    if (!site)
      return (
        span.first > 0 &&
        (span.afterWrite === span.first || copy.retained?.lastUnknownCall === span.first)
      );
    const branch = expressionBranch(site);
    return !!branch && propertyBranchTaken(branch) === undefined;
  }

  function argumentBinding(value: SyntaxNode | null, owner: Scope) {
    if (value?.type !== 'identifier' && value?.type !== 'shorthand_property_identifier') return;
    const binding = stableBinding?.(value, owner);
    if (
      binding?.value &&
      (binding.value.type === 'function_declaration' || callableKinds.has(binding.value.type)) &&
      binding.name === canonicalTypeScriptName((binding.read ?? value).text) &&
      !changed.get(binding.owner)?.get(binding.name)?.reassigned
    )
      return binding;
  }

  function argumentParameter(param: SyntaxNode | null) {
    return param?.childForFieldName('pattern') ?? param?.childForFieldName('left') ?? param;
  }

  function parameterDefault(param: SyntaxNode | null) {
    return propertyValueNode(
      param?.childForFieldName('value') ?? param?.childForFieldName('right') ?? undefined,
    );
  }

  // A supplied callable excludes the default. If it might be undefined,
  // an initializer with side effects prevents a unique choice.
  function appliedArgument(
    input: SyntaxNode | null | undefined,
    param: SyntaxNode | null,
    owner: Scope,
  ) {
    const fallback = parameterDefault(param);
    const value = propertyValueNode(input ?? undefined);
    if (!value || (value.type === 'undefined' && !lookup(owner, 'undefined'))) return fallback;
    if (value.type === 'ternary_expression' && passiveInitializer(owner, fallback)) return value;
    if (fallback && fallback.type !== 'identifier') {
      const supplied =
        value.type === 'assignment_expression' ? value.childForFieldName('right') : value;
      if (!argumentBinding(supplied, owner)) return null;
    }
    return value;
  }

  // Assignment expressions pass the right-hand value to the parameter,
  // even when the computed destination cannot be selected.
  function callArgumentValue(write: SyntaxNode, scope?: Scope) {
    const input = propertyValueNode(write.childForFieldName('right') ?? undefined);
    if (input?.type === 'identifier') return input;
    if (scope !== undefined && input?.type === 'ternary_expression')
      return conditionalArgument(input, scope, (arm) =>
        arm?.type === 'identifier' ? arm : undefined,
      );
  }

  function argumentStore(write: SyntaxNode | null | undefined, scope?: Scope) {
    if (write?.type !== 'assignment_expression') return;
    const left = write.childForFieldName('left');
    const source =
      left &&
      callableSource(
        left,
        false,
        scope === undefined ? undefined : () => writtenKey?.(left, scope),
      );
    if (!source?.key) return;
    const value = callArgumentValue(write, scope);
    if (value !== undefined) return { write, key: source.key, receiver: source.receiver, value };
  }

  // Only an adjacent direct store can join the same proof. An intervening
  // statement could rebind the receiver or publish its previous value.
  function adjacentStore(statement: SyntaxNode | null | undefined, key?: string) {
    if (statement?.type !== 'expression_statement') return;
    const edit = argumentStore(statement.firstNamedChild);
    if (edit && (!key || edit.key === key)) return edit;
  }

  function simpleInvocation(read: SyntaxNode) {
    const invocation = read.parent;
    if (
      invocation?.type === 'call_expression' &&
      invocation.childForFieldName('function')?.id === read.id
    )
      return invocation;
  }

  // A synchronous return cannot read a store following its only invocation,
  // even if the argument or an intervening statement has unknown effects.
  function synchronousInvocation(
    call: SyntaxNode,
    invocation: SyntaxNode,
    declaration: SyntaxNode,
    node: SyntaxNode,
    key: string,
  ) {
    const statement = call.parent;
    const fn = statement?.type === 'return_statement' ? statement.parent?.parent : statement;
    if (fn?.type !== 'function_declaration' && fn?.type !== 'arrow_function') return false;
    if (
      fn.firstChild?.type === 'async' ||
      !invocation.childForFieldName('arguments')?.namedChildCount
    )
      return false;
    const invoked = callStatement(invocation);
    return (
      !!invoked &&
      invoked.parent?.id === declaration.parent?.parent?.id &&
      adjacentStore(invoked.nextNamedSibling, key)?.receiver === canonicalTypeScriptName(node.text)
    );
  }

  // A saved array can be resized. Its own declaration must be the last
  // evaluation before this call, with no opportunity to publish a copy.
  function savedTuple(call: SyntaxNode, inputs: readonly SyntaxNode[]) {
    const spread = inputs.find(
      (input) => input.type === 'spread_element' && input.firstNamedChild?.type === 'identifier',
    );
    const read = spread?.firstNamedChild;
    if (!read) return;
    const prior = priorDelegateStatement(callStatement(call), call);
    const kind = prior?.childForFieldName('kind')?.type;
    if ((kind !== 'const' && kind !== 'let') || prior?.namedChildCount !== 1) return;
    const decl = prior.firstNamedChild;
    const name = decl?.childForFieldName('name');
    const array = propertyValueNode(decl?.childForFieldName('value') ?? undefined);
    if (name?.type !== 'identifier' || array?.type !== 'array') return;
    const key = canonicalTypeScriptName(name.text);
    if (key !== canonicalTypeScriptName(read.text)) return;
    const leading =
      spread === inputs[0] &&
      !inputs.some((input, index) => index > 0 && input.type === 'spread_element');
    return { key, array, leading };
  }

  // A saved element executes before the call's own arguments. Retain its
  // store only if the array expands first and exactly once.
  function savedArgument(
    value: SyntaxNode,
    owner: Scope,
    saved: NonNullable<ReturnType<typeof savedTuple>>,
  ) {
    const input = parameterInput(value, owner);
    if (!input) return false;
    const edit = input.edit;
    return (
      !edit ||
      ((saved.leading || !containsNode(saved.array, value)) &&
        edit.receiver !== saved.key &&
        edit.write.childForFieldName('left')?.type === 'member_expression')
    );
  }

  // Only a tuple with every position present can supply individual values.
  // Reuse the provider's spread arity, including elisions.
  function suppliedInputs(spread: SyntaxNode, saved?: ReturnType<typeof savedTuple>) {
    const input = propertyValueNode(spread.firstNamedChild ?? undefined);
    const array =
      saved && input?.type === 'identifier' && canonicalTypeScriptName(input.text) === saved.key
        ? saved.array
        : input;
    if (array?.type !== 'array' || array.namedChildCount > 8) return;
    const proof = arraySpread(array, 'inline');
    if (!proof || typeof proof !== 'object' || !('tupleLength' in proof)) return;
    const values = array.namedChildren.filter((item) => !item.isExtra);
    if (values.length === proof.tupleLength) return values;
  }

  function arrayInputs(inputs: readonly SyntaxNode[], saved?: ReturnType<typeof savedTuple>) {
    const values: SyntaxNode[] = [];
    for (const input of inputs) {
      if (input.type !== 'spread_element') values.push(input);
      else {
        const items = suppliedInputs(input, saved);
        if (!items) return null;
        values.push(...items);
      }
      if (values.length > 8) return null;
    }
    return values;
  }

  function closureArguments(call: SyntaxNode, args: SyntaxNode, owner: Scope) {
    if (args.namedChildCount > 8) return { inputs: null };
    if (
      args.namedChildCount <= 1 &&
      args.firstNamedChild?.type !== 'spread_element' &&
      !args.firstNamedChild?.isExtra
    )
      return;
    const inputs = tsJsCallArguments(call);
    const spread = inputs.findIndex((input) => input.type === 'spread_element');
    if (spread < 0) return { inputs };
    const saved = savedTuple(call, inputs);
    const values = arrayInputs(inputs, saved);
    if (saved && values && !values.every((value) => savedArgument(value, owner, saved)))
      return { inputs: null, saved: saved.array, spread };
    return { inputs: values, saved: saved?.array, spread };
  }

  // Omitted arguments and unshadowed undefined activate the default. Any
  // explicit writer must supply a known callback or it could do both.
  function parameterInput(input: SyntaxNode, owner: Scope) {
    const value = propertyValueNode(input);
    if (!value) return;
    if (value.type === 'undefined' && !lookup(owner, 'undefined')) return { value: undefined };
    const edit = argumentStore(value, owner);
    if (edit && argumentBinding(edit.value, owner)) return { value: edit.value, edit };
    if (
      argumentBinding(value, owner) ||
      passiveInitializer(owner, value) ||
      callableKinds.has(value.type)
    )
      return { value };
  }

  // Evaluate all extra arguments before parameter defaults. Keep only the
  // last store to this field and the value supplied at each position.
  function additionalInputs(
    store: NonNullable<ReturnType<typeof soleCallArgument>>,
    owner: Scope,
    name: string,
    key: string,
    entries: ReadonlyMap<string, SyntaxNode>,
    receiver?: string,
  ) {
    const { inputs } = store;
    if (inputs === null) return null;
    if (!inputs) return;
    // The first default might read a sibling changed by an argument.
    const readsDefault =
      !store.supplied &&
      store.argument &&
      store.argument.type !== 'identifier' &&
      !argumentStore(store.argument);
    let last: ReturnType<typeof argumentStore>;
    for (let i = 1; i < inputs.length; i++) {
      const supplied = parameterInput(inputs[i], owner);
      if (!supplied) return null;
      inputs[i] = supplied.value;
      const { edit } = supplied;
      if (!edit) continue;
      if (readsDefault || !argumentDestination(edit, name, entries, receiver)) return null;
      if (edit.key === key) last = edit;
    }
    if (!last) return;
    return store.supplied ? { after: last } : { before: last };
  }

  // Arguments and simple parameter defaults are evaluated before the body.
  function soleCallArgument(call: SyntaxNode, invocation: SyntaxNode, owner: Scope, key: string) {
    const args = invocation.childForFieldName('arguments');
    if (args?.type !== 'arguments') return;
    const invoked = callStatement(invocation);
    const prior = adjacentStore(invoked?.previousNamedSibling);
    let activation = prior?.write ?? invocation;
    const statement = call.parent;
    const override =
      statement?.type === 'return_statement' && statement.parent?.namedChildCount === 2
        ? adjacentStore(statement.previousNamedSibling, key)
        : undefined;
    let fn = statement?.parent?.parent;
    if (statement?.type === 'arrow_function') {
      fn = statement;
      const binding = callStatement(fn);
      if (!binding || callStatement(activation)?.previousNamedSibling?.id !== binding.id) return;
      activation = fn;
    } else if (
      fn?.type !== 'function_declaration' ||
      (!override && singleReturnExpression(fn)?.id !== call.id)
    )
      return;
    const params = fn.childForFieldName('parameters');
    if (!params || params.namedChildCount > 8) return;
    const parameters =
      params.namedChildCount > 1 ? params.namedChildren.filter((item) => !item.isExtra) : undefined;
    const param = parameters?.[0] ?? params.firstNamedChild;
    const name = argumentParameter(param);
    if (name && name.type !== 'identifier') return;
    const expanded = closureArguments(invocation, args, owner);
    const inputs = expanded?.inputs;
    const argument = appliedArgument(
      inputs === undefined ? args.firstNamedChild : inputs?.[0],
      param,
      owner,
    );
    if (argument === null) return;
    // Defaults execute in parameter scope. Only a supplied argument uses
    // the caller's exact receiver alias.
    const supplied = argument && !containsNode(fn, argument);
    return {
      activation: expanded?.saved ?? activation,
      spread: expanded?.spread,
      argument,
      prior,
      override,
      supplied,
      name,
      fn,
      parameters,
      inputs,
    };
  }

  // Compare only the state that reaches the call. Distinct alternatives
  // are ambiguous here, even if a later write has just one possible value.
  function conditionalArgument(
    argument: SyntaxNode,
    owner: Scope,
    result: (arm?: SyntaxNode) => SyntaxNode | undefined,
  ) {
    const test = propertyValueNode(argument.childForFieldName('condition') ?? undefined);
    if (!test) return;
    const binding = test.type === 'identifier' ? stableBinding?.(test, owner) : undefined;
    if (!binding && !passiveInitializer(owner, test)) return;
    const known = literalCondition(binding?.value ?? test);
    const arm = (key: string) => {
      const input = propertyValueNode(argument.childForFieldName(key) ?? undefined);
      if (input) return result(passiveInitializer(owner, input) ? undefined : input);
    };
    if (known !== undefined) return arm(known ? 'consequence' : 'alternative');
    const yes = arm('consequence');
    const no = arm('alternative');
    if (!yes || !no) return;
    if (
      yes.id === no.id ||
      (yes.type === 'identifier' &&
        no.type === 'identifier' &&
        canonicalTypeScriptName(yes.text) === canonicalTypeScriptName(no.text))
    )
      return yes;
    return null;
  }

  // A store whose value is unknown invalidates the prior callback only
  // when it can write this key. A direct read of another data field can
  // still supply a named callback from the same unmodified literal.
  function argumentEffect(
    edit: SyntaxNode,
    name: string,
    key: string,
    entries: ReadonlyMap<string, SyntaxNode>,
    alias: string | undefined,
    prior: ReturnType<typeof adjacentStore>,
  ) {
    if (edit.type !== 'assignment_expression') return;
    const left = edit.childForFieldName('left');
    const object = left?.childForFieldName('object');
    if (object?.type !== 'identifier') return;
    const receiver = canonicalTypeScriptName(object.text);
    if (receiver !== name && receiver !== alias) return;
    const field = literalMemberName(left);
    if (!field) return null;
    if (field !== key) return;
    const right = propertyValueNode(edit.childForFieldName('right') ?? undefined);
    const source = right && callableSource(right, false);
    if (!source?.key || (source.receiver !== name && source.receiver !== alias)) return null;
    if (source.key === prior?.key) return prior.value;
    const target = literalCallable(entries.get(source.key));
    if (
      source.key === key ||
      target?.type === 'identifier' ||
      target?.type === 'shorthand_property_identifier'
    )
      return target;
    return null;
  }

  function argumentDestination(
    edit: NonNullable<ReturnType<typeof argumentStore>>,
    receiver: string,
    entries: ReadonlyMap<string, SyntaxNode>,
    alias?: string,
  ) {
    return entries.has(edit.key) && (edit.receiver === receiver || edit.receiver === alias);
  }

  // Comma operands execute left to right. A sibling store preserves the
  // previous value. An unknown effect makes the sequence opaque.
  function orderedArgument(
    value: SyntaxNode | undefined,
    prior: ReturnType<typeof adjacentStore>,
    entries: ReadonlyMap<string, SyntaxNode>,
    key: string,
    name: string,
    alias: string | undefined,
    scope: Scope,
  ) {
    const initial = prior?.key === key ? prior.value : literalCallable(entries.get(key));
    if (!value || value.type === 'identifier') return initial;
    if (value.type === 'sequence_expression' && value.namedChildCount > 8) return;
    const inputs = value.type === 'sequence_expression' ? value.namedChildren : [value];
    let result = initial;
    for (const input of inputs) {
      const operand = propertyValueNode(input);
      if (operand?.type === 'identifier') continue;
      const edit = argumentStore(operand, scope);
      if (!edit) return argumentEffect(value, name, key, entries, alias, prior);
      if (!argumentDestination(edit, name, entries, alias)) return;
      if (edit.key === key) result = edit.value;
    }
    return result;
  }

  function parameterReference(fn: SyntaxNode, value: SyntaxNode | null, name: string) {
    return value && containsNode(fn, value) && canonicalTypeScriptName(value.text) === name;
  }

  function overrideValue(
    value: SyntaxNode | null,
    store: NonNullable<ReturnType<typeof soleCallArgument>>,
    scope: Scope,
    input?: SyntaxNode,
  ) {
    if (
      !store.name ||
      !parameterReference(store.fn, value, canonicalTypeScriptName(store.name.text))
    )
      return value;
    const last = input?.type === 'sequence_expression' ? lastOperand(input) : input;
    if (last?.type === 'assignment_expression') return callArgumentValue(last, scope);
    if (last?.type === 'identifier') return last;
  }

  function argumentDefault(
    param: SyntaxNode,
    scope: Scope,
    receiver: string,
    entries: ReadonlyMap<string, SyntaxNode>,
    alias?: string,
    supplied?: SyntaxNode,
  ) {
    const name = argumentParameter(param);
    if (name?.type === 'rest_pattern') {
      const rest = name.firstNamedChild;
      return rest?.type === 'identifier' ? { name: canonicalTypeScriptName(rest.text) } : null;
    }
    if (name?.type !== 'identifier') return;
    const initial = supplied ?? parameterDefault(param);
    const edit = argumentStore(initial, scope);
    if (edit && !argumentDestination(edit, receiver, entries, alias)) return;
    if (
      !edit &&
      initial &&
      initial.type !== 'identifier' &&
      !callableKinds.has(initial.type) &&
      !passiveInitializer(scope, initial)
    )
      return null;
    return { name: canonicalTypeScriptName(name.text), edit, value: edit ? edit.value : initial };
  }

  // Walk back from the body to find the last active default store and
  // substitute earlier parameters without rebinding caller identifiers.
  function laterDefaults(
    store: NonNullable<ReturnType<typeof soleCallArgument>>,
    scope: Scope,
    name: string,
    key: string,
    entries: ReadonlyMap<string, SyntaxNode>,
    alias?: string,
  ) {
    if (!store.parameters) return store;
    let override = store.override;
    for (let i = store.parameters.length - 1; i > 0; i--) {
      const param = argumentDefault(
        store.parameters[i],
        scope,
        name,
        entries,
        alias,
        store.inputs?.[i],
      );
      if (param === null) return null;
      if (!param) return;
      const edit = param.edit;
      if (override && parameterReference(store.fn, override.value, param.name)) {
        if (param.value?.type !== 'identifier') return null;
        override = { ...override, value: param.value };
      }
      if (!override && edit?.key === key) override = edit;
    }
    return { override };
  }

  function capturedData(
    copy: LiteralCopy<Scope>,
    scope: Scope,
    node: SyntaxNode,
    key: string,
    store: NonNullable<ReturnType<typeof soleCallArgument>>,
    fresh: SyntaxNode | true,
  ) {
    const entries = assignmentFields(copy.literal);
    if (!entries?.has(key)) return;
    const { argument, supplied } = store;
    const name = canonicalTypeScriptName(node.text);
    const alias = fresh === true ? undefined : canonicalTypeScriptName(fresh.text);
    const source = fresh === true ? undefined : fresh.parent?.childForFieldName('value');
    const receiver = source && canonicalTypeScriptName(source.text) === name ? alias : undefined;
    const inScope = receiver && lookup(scope, receiver) === copy.owner ? receiver : undefined;
    if (
      (store.prior && !argumentDestination(store.prior, name, entries, receiver)) ||
      (store.override && !argumentDestination(store.override, name, entries, inScope))
    )
      return;
    const extra = additionalInputs(store, copy.owner, name, key, entries, receiver);
    if (extra === null) return null;
    const later = laterDefaults(store, scope, name, key, entries, inScope);
    if (later === null) return null;
    if (!later) return;
    const prior = extra?.before ?? store.prior;
    const override = later.override ?? extra?.after;
    const inputScope = supplied ? copy.owner : scope;
    const argumentResult = (value?: SyntaxNode) => {
      const result = orderedArgument(
        value,
        prior,
        entries,
        key,
        name,
        supplied ? receiver : undefined,
        inputScope,
      );
      if (result === undefined) return;
      const target = override ? overrideValue(override.value, store, inputScope, value) : result;
      if (
        target?.type === 'identifier' &&
        source &&
        alias === canonicalTypeScriptName(target.text) &&
        (!override || lookup(scope, alias) === copy.owner)
      )
        return source;
      return target;
    };
    if (argument?.type !== 'ternary_expression') return argumentResult(argument);
    return conditionalArgument(argument, copy.owner, argumentResult);
  }

  function capturedBinding(
    value: SyntaxNode,
    scope: Scope,
    owner: Scope,
    declaration: SyntaxNode,
    fn: SyntaxNode,
  ) {
    const binding = argumentBinding(value, owner);
    if (!binding) return;
    const target = binding.read ?? value;
    if (lookup(scope, binding.name) === binding.owner) return { target };
    // A callback supplied by the caller may be shadowed in the closure.
    if (containsNode(fn, value)) return;
    const method = declaration.parent?.parent?.parent;
    if (method?.type === 'function_declaration') return { target, method };
  }

  // An unresolved spread may supply or omit the parameter that changes
  // this receiver. Neither the original callback nor its replacement is
  // a definite target, even with intervening statements before the call.
  function spreadDefault(
    store: ReturnType<typeof soleCallArgument>,
    node: SyntaxNode,
    key: string,
  ) {
    if (store?.inputs !== null || store.spread === undefined || !store.parameters || store.override)
      return false;
    const name = canonicalTypeScriptName(node.text);
    for (let index = store.spread; index < store.parameters.length; index++) {
      const edit = argumentStore(parameterDefault(store.parameters[index]));
      if (edit?.key === key && edit.receiver === name) return true;
    }
    return false;
  }

  // A body store follows every argument and default. For a store before
  // the spread, each competitor must precede it, be inactive, or assign
  // that same declared callback.
  function spreadStore(
    event: AliasWrite<Scope>,
    initial: NonNullable<ReturnType<typeof argumentStore>>,
    target: SyntaxNode,
    store: NonNullable<ReturnType<typeof soleCallArgument>>,
    inputs: readonly SyntaxNode[],
    owner: Scope,
  ) {
    const edit = argumentStore(event.write);
    if (edit?.receiver !== initial.receiver) return false;
    if (store.override || edit.key !== initial.key) return true;
    if (
      edit.write.endIndex <= initial.write.startIndex &&
      inputs.some((input) => input.id === edit.write.id)
    )
      return true;
    const index = store.parameters?.findIndex(
      (param) => parameterDefault(param)?.id === edit.write.id,
    );
    if (index === undefined || index < 0) return false;
    if (index < (store.spread ?? 0) && parameterInput(inputs[index], owner)?.value) return true;
    return argumentBinding(edit.value, event.scope)?.value?.id === target.id;
  }

  function suppliedWrite(
    inputs: readonly SyntaxNode[],
    spread: number,
    name: string,
    key: string,
    scope: Scope,
  ) {
    for (let index = spread - 1; index >= 0; index--) {
      const edit = argumentStore(propertyValueNode(inputs[index]), scope);
      if (edit?.key === key && edit.receiver === name) return edit;
    }
  }

  function spreadTarget(
    copy: LiteralCopy<Scope>,
    node: SyntaxNode,
    key: string,
    store: ReturnType<typeof soleCallArgument>,
    invocation: SyntaxNode,
    scope: Scope,
  ) {
    if (
      store?.inputs !== null ||
      store.spread === undefined ||
      !copy.writes ||
      copy.writes.length > 8 ||
      mutations?.has(copy.literal.id + ':')
    )
      return;
    const inputs = tsJsCallArguments(invocation);
    const name = canonicalTypeScriptName(node.text);
    const selected = store.override ?? suppliedWrite(inputs, store.spread, name, key, copy.owner);
    if (selected?.receiver !== name) return;
    if (changed.get(copy.owner)?.get(name)?.reassigned) return null;
    const target = argumentBinding(selected.value, store.override ? scope : copy.owner)?.value;
    if (!target || !assignmentFields(copy.literal)?.has(key)) return null;
    let observed = false;
    for (const event of copy.writes) {
      if (event.write?.id === selected.write.id) observed = true;
      else if (!spreadStore(event, selected, target, store, inputs, copy.owner)) return null;
    }
    if (observed) return selected.value;
  }

  // Each direct invocation assigns the callback before the closure reads
  // it. One inner call can have several implementations, but none is
  // the displaced initializer unless a call explicitly reinstalls it.
  // A standalone assignment or an activated setter immediately before the
  // invocation is also ordered, provided the argument cannot undo it.
  function priorArgumentWrite(
    invocation: SyntaxNode,
    input: SyntaxNode | undefined,
    writes: readonly AliasWrite<Scope>[],
    param: SyntaxNode | null,
  ) {
    const initial = parameterDefault(param);
    if (initial && initial.type !== 'identifier') return;
    const statement = callStatement(invocation);
    if (!statement) return;
    const prior = priorMemberBinding(statement);
    if (
      input &&
      (input.type !== 'identifier' || canonicalTypeScriptName(input.text) !== prior?.name)
    )
      return;
    const prev = previousWriteStatement(statement);
    const expression =
      prior?.value ?? (prev?.type === 'expression_statement' && prev.firstNamedChild);
    if (!expression) return;
    return writes.find((event) =>
      event.activated ? event.at === expression.endIndex : event.write?.id === expression.id,
    );
  }

  function argumentDeclaration(
    read: SyntaxNode,
    writes: readonly AliasWrite<Scope>[],
    receiver: string,
    key: string,
    param: SyntaxNode | null,
  ) {
    const invocation = simpleInvocation(read);
    const args = invocation?.childForFieldName('arguments');
    if (!invocation || args?.type !== 'arguments' || args.namedChildCount > 8) return;
    const inputs = tsJsCallArguments(invocation);
    if (inputs.length > 1) return;
    const input = inputs.length ? propertyValueNode(inputs[0]) : undefined;
    const event =
      input?.type === 'assignment_expression'
        ? writes.find((entry) => entry.write?.id === input.id)
        : priorArgumentWrite(invocation, input, writes, param);
    if (!event) return;
    const store = argumentStore(event.write);
    if (!store?.value || store.key !== key || store.receiver !== receiver) return;
    const binding = argumentBinding(store.value, event.scope);
    return {
      event,
      implementation: binding?.value,
      read,
      scope: binding?.owner ?? event.scope,
      right: store.value,
      selected: binding?.read,
    };
  }

  // A later invocation can omit the assignment if the first call ran
  // unconditionally and every write belongs to one of these invocations.
  function preservesArgument(
    fn: SyntaxNode,
    reads: readonly SyntaxNode[],
    targets: readonly { read: SyntaxNode; event: AliasWrite<Scope> }[],
    writes: readonly AliasWrite<Scope>[],
  ) {
    if (targets[0]?.read.id !== reads[0].id) return false;
    const first = simpleInvocation(reads[0]);
    const stmt = first && initialInvocation(first, targets[1]?.read);
    const block = fn.parent;
    if (block?.type !== 'statement_block' || stmt?.parent?.id !== block.id) return false;
    // An optional later assignment proves no additional target. It cannot
    // restore the initializer at the earlier invocation either.
    for (const event of writes) {
      if (targets.some((target) => target.event === event)) continue;
      const path = event.write && expressionBranch(event.write);
      if (
        !path ||
        path.opposite ||
        path.statement.parent?.id !== block.id ||
        path.statement.startIndex < stmt.endIndex
      )
        return false;
    }
    const param = fn.childForFieldName('parameters')?.firstNamedChild;
    const initial = parameterDefault(param ?? null);
    if (initial && initial.type !== 'identifier') return false;
    return reads.every(
      (read) =>
        targets.some((target) => target.read.id === read.id) || laterClosureCall(read, stmt, block),
    );
  }

  function initialInvocation(first: SyntaxNode, second?: SyntaxNode) {
    const direct = invocationStatement(invocationSite(first));
    const path = second && expressionBranch(first);
    if (!path?.opposite || !second) return direct;
    const other = simpleInvocation(second);
    if (
      singleBranch(path.branch)?.id === direct?.id &&
      singleBranch(path.opposite)?.id === other?.parent?.id
    )
      return path.statement;
  }

  function laterClosureCall(read: SyntaxNode, first: SyntaxNode, block: SyntaxNode) {
    const invocation = simpleInvocation(read);
    if (!invocation || invocation.startIndex < first.endIndex) return false;
    const statement = callStatement(invocation);
    if (!statement) return false;
    const parent = statement.parent;
    return (
      parent?.id === block.id ||
      (parent?.type === 'statement_block' && parent.parent?.id === block.id)
    );
  }

  // A method between two calls may have replaced the callback. Wait for
  // the existing writer analysis to establish the exact assignment.
  function observeInheritedArgument(
    root: SyntaxNode,
    call: SyntaxNode,
    key: string,
    reads: readonly SyntaxNode[],
    targets: readonly { read: SyntaxNode }[],
  ) {
    if (!mutations?.has(root.id + ':') || reads.length !== targets.length + 1) return;
    const read = reads.find((input) => !targets.some((target) => target.read.id === input.id));
    const later = read && simpleInvocation(read);
    if (later?.childForFieldName('arguments')?.namedChildCount === 0)
      pending.push({ root, call, key, later });
  }

  // A direct call after the helper can reuse an installed callback if the
  // helper always ran and the callback could not itself mutate the receiver.
  let installedArguments: Map<number, SyntaxNode> | undefined;
  function rememberArgument(event: AliasWrite<Scope>, value: SyntaxNode | undefined) {
    const write = event.write;
    const args = write?.parent;
    const invocation = args?.parent;
    if (
      !write ||
      args?.type !== 'arguments' ||
      invocation?.type !== 'call_expression' ||
      invocation.childForFieldName('optional_chain') ||
      !value
    )
      return;
    const block = invocationStatement(invocationSite(invocation))?.parent;
    if (
      block?.type !== 'statement_block' ||
      value.childForFieldName('parameters')?.namedChildCount !== 0 ||
      !passiveInitializer(event.scope, singleReturnExpression(value))
    )
      return;
    installedArguments ??= new Map();
    installedArguments.set(write.id, block);
  }

  function singleHelperBody(call: SyntaxNode) {
    const statement = call.parent;
    const body = statement?.parent;
    const fn = body?.parent;
    if (
      fn?.type !== 'function_declaration' ||
      body?.namedChildCount !== 1 ||
      !(statement?.type === 'return_statement' || statement?.type === 'expression_statement')
    )
      return;
    const params = fn.childForFieldName('parameters');
    if (!params || params.namedChildCount > 1) return;
    const param = params.firstNamedChild;
    if (param && argumentParameter(param)?.type !== 'identifier') return;
    return { fn, param };
  }

  function repeatedArgument(
    copy: LiteralCopy<Scope>,
    node: SyntaxNode,
    call: SyntaxNode,
    key: string,
    reads: readonly SyntaxNode[],
  ) {
    if (reads.length === 1 && !copy.nested && !copy.retained?.source) return;
    const writes = copy.writes;
    if (
      !argumentSource ||
      !writes ||
      reads.length > 8 ||
      writes.length > 8 ||
      !literalCallable(
        fields.get(copy.literal.id)?.get(key) ??
          copy.data?.get(key) ??
          literalBindings(copy.literal)?.get(key),
      ) ||
      !unannotatedLiteral(copy.literal, hasDeclaredType)
    )
      return;
    const helper = singleHelperBody(call);
    if (!helper) return;
    const { fn, param } = helper;
    const targets = [];
    const receiver = canonicalTypeScriptName(node.text);
    for (const read of reads) {
      const target = argumentDeclaration(read, writes, receiver, key, param);
      if (target) targets.push(target);
    }
    if (targets.length !== reads.length) {
      if (!preservesArgument(fn, reads, targets, writes)) return;
      observeInheritedArgument(copy.literal, call, key, reads, targets);
    } else if (
      writes.length === targets.length &&
      !mutations?.has(copy.literal.id + ':') &&
      writes.every((event) => bodyOf(event.scope) === bodyOf(copy.owner))
    ) {
      for (const target of targets) rememberArgument(target.event, target.implementation);
    }
    publishArgumentTargets(
      call,
      targets.map(({ scope, right, selected }) => argumentSource(scope, right, selected)),
    );
    return true;
  }

  function capturedArgument(copy: LiteralCopy<Scope>, node: SyntaxNode, scope: Scope) {
    if (
      !copy.writes ||
      copy.exposedAt !== undefined ||
      copy.retained?.source ||
      returned?.dynamicScopes ||
      returned?.moduleWrites === 'dynamic'
    )
      return;
    const member = node.parent;
    const call = literalInvocation(member);
    const key = member && literalMemberName(member);
    if (!key || !call) return;
    const reads = argumentReads?.(bodyOf(scope), bodyOf(copy.owner));
    if (!reads?.length) return;
    const active = repeatedArgument(copy, node, call, key, reads);
    if (active || reads.length > 1) return active;
    const invocation = simpleInvocation(reads[0]);
    const root = copy.literal;
    const declaration = unannotatedLiteral(root, hasDeclaredType);
    if (!invocation || !declaration) return;
    const store = soleCallArgument(call, invocation, copy.owner, key);
    const fresh =
      store && freshDelegate(declaration, call, undefined, store.activation, copy.owner);
    const value =
      store && fresh
        ? capturedData(copy, scope, node, key, store, fresh)
        : spreadTarget(copy, node, key, store, invocation, scope);
    if (value && (value.type === 'method_definition' || callableKinds.has(value.type)))
      return recordLiteralCall(call, root);
    const binding =
      store && value ? capturedBinding(value, scope, copy.owner, declaration, store.fn) : undefined;
    if (
      !binding &&
      value !== null &&
      !spreadDefault(store, node, key) &&
      !synchronousInvocation(call, invocation, declaration, node, key)
    )
      return;
    publishExposedCall(call, binding?.target, undefined, binding?.method);
    return true;
  }

  function capturedStore(copy: LiteralCopy<Scope> | undefined, node: SyntaxNode, scope: Scope) {
    const setter = copy && captured?.get(copy.literal.id);
    if (!setter) return copy && scope !== copy.owner && capturedArgument(copy, node, scope);
    // The setter body contains only these stores and inert declarations.
    if (node.id === setter.node.id || scope === setter.atScope) return true;
    const member = node.parent;
    const key = member && literalMemberName(member);
    const named = setter.method?.type === 'function_declaration';
    if (named && key === setter.key && conditionalSetter(copy, setter)) return true;
    if (named && key === setter.name && literalInvocation(member)) return false;
    if (named && !key && scope === copy.owner && possibleSetter(copy, setter, node)) return false;
    // A detached method keeps its lexical receiver even when called later.
    if (
      copy.retained &&
      (!key || key === setter.name) &&
      (scope !== copy.owner || !literalInvocation(member))
    ) {
      copy.retained.uncertain ??= new Map();
      noteMemberWrite(
        copy.retained.uncertain,
        setter.key,
        node.startIndex,
        scope === copy.owner && !named,
      );
    }
    return false;
  }

  // An immediately installed closure can return its captured receiver.
  // Its body does not select the overwritten method on that receiver.
  function delegateStatement(
    declaration: SyntaxNode,
    call: SyntaxNode,
    prior: SyntaxNode | null | undefined,
  ) {
    const root = declaration.parent;
    if (
      root?.parent?.type !== 'statement_block' ||
      root.namedChildCount !== 1 ||
      call.childForFieldName('arguments')?.namedChildCount !== 0 ||
      call.childForFieldName('function')?.type !== 'member_expression' ||
      !prior
    )
      return;
    return prior;
  }

  // A data field can be set just before or after installing a method.
  // Only inspect the two adjacent assignments and require own data slots.
  // A standalone block has no entry effects before its first statement.
  function followsDeclaration(statement: SyntaxNode, declaration: SyntaxNode) {
    const prior = previousWriteStatement(statement);
    if (prior) return prior.id === declaration.id;
    const block = statement.parent;
    return (
      block?.type === 'statement_block' && previousWriteStatement(block)?.id === declaration.id
    );
  }

  // The alias and its single data write must be adjacent to the installation.
  // Neither the alias nor the value can be rebound in between.
  function installationStore(
    previous: SyntaxNode,
    last: SyntaxNode,
    declaration: SyntaxNode,
    final?: SyntaxNode,
  ) {
    const statement = final ? previous : last;
    const store = adjacentStore(statement);
    if (followsDeclaration(previous, declaration)) {
      if (store) return { first: previous, anchor: store.write, extra: store };
      const setup = statement.firstNamedChild;
      if (
        previous.parent?.id === declaration.parent?.id &&
        statement.type === 'expression_statement' &&
        setup?.type === 'call_expression'
      )
        return { first: previous, anchor: setup, setup };
      return;
    }
    if (!store) return;
    const prior = previousWriteStatement(previous);
    if (!prior || !followsDeclaration(prior, declaration)) return;
    // Only the data write may use a second name. The installed method
    // is still selected on the original object.
    const alias = priorMemberBinding(previous) ?? priorMemberBinding(last);
    if (
      alias?.name !== store.receiver ||
      alias.statement.childForFieldName('kind')?.type !== 'const' ||
      alias.value.type !== 'identifier'
    )
      return;
    const first = alias.statement.id === previous.id ? prior : previous;
    return {
      first,
      alias,
      anchor: store.write,
      extra: { ...store, receiver: canonicalTypeScriptName(alias.value.text) },
    };
  }

  function setupWriter(fn: SyntaxNode | undefined) {
    if (fn?.type !== 'function_declaration' || fn.firstChild?.type !== 'function') return;
    const params = fn.childForFieldName('parameters');
    const param = argumentParameter(params?.firstNamedChild ?? null);
    const body = fn.childForFieldName('body');
    if (
      params?.namedChildCount !== 1 ||
      param?.type !== 'identifier' ||
      body?.namedChildCount !== 1
    )
      return;
    const store = adjacentStore(body.firstNamedChild);
    if (
      store?.receiver === canonicalTypeScriptName(param.text) &&
      canonicalTypeScriptName(store.value.text) !== store.receiver
    )
      return store;
  }

  // Only a call on the returned object, or a single direct write to its
  // parameter, is transparent to the installed method.
  function setupEffect(call: SyntaxNode, receiver: SyntaxNode, owner: Scope) {
    const callee = call.childForFieldName('function');
    const args = call.childForFieldName('arguments');
    const name = receiver.parent?.childForFieldName('name');
    if (name?.type !== 'identifier' || !callee || args?.type !== 'arguments') return;
    const id = canonicalTypeScriptName(name.text);
    if (
      args.namedChildCount === 1 &&
      args.firstNamedChild?.type === 'identifier' &&
      canonicalTypeScriptName(args.firstNamedChild.text) === id
    ) {
      const method = argumentBinding(callee, owner)?.value;
      const store = setupWriter(method);
      if (store) return { method, extra: { ...store, receiver: id } };
      return;
    }
    const source = callableSource(callee, false);
    if (args.namedChildCount || source?.receiver !== id || !source.key) return;
    const method = ownLiteralFunction(assignmentFields(receiver)?.get(source.key), receiver);
    if (!method || !simpleLiteralParameters(method)) return;
    const store = receiverStoreBeforeReturn(method);
    if (!store && directReturnValue(method)?.type !== 'this') return;
    // Capturing the object in the new arrow may have marked its method
    // unknown. No call to that arrow precedes this direct method lookup.
    recordLiteralCall(call, receiver, undefined, 'original');
    return { method, extra: store && { ...store, receiver: id } };
  }

  function installationEdits(
    declaration: SyntaxNode,
    site: SyntaxNode,
    key: string,
    name: string,
    block?: SyntaxNode,
  ) {
    const last = delegateStatement(
      declaration,
      site,
      priorDelegateStatement(block ?? callStatement(site)),
    );
    const root = declaration.parent;
    if (!last || !root) return;
    if (last.type === 'if_statement') {
      const write = guardedInstallation(last, root, key, name);
      return write && { write, first: last };
    }
    if (last.type !== 'expression_statement') return;
    const final = assignmentToMember(last, key, name);
    if (followsDeclaration(last, root)) return final && { write: final, first: final };
    const previous = previousWriteStatement(last);
    if (!previous) return;
    const pair = installationStore(previous, last, root, final);
    if (pair) {
      const { extra } = pair;
      const write = final ?? assignmentToMember(pair.first, key, name);
      if (!write || (!final && extra?.receiver === name && extra.key === key)) return;
      return {
        write,
        first: final ? pair.anchor : write,
        extra,
        alias: pair.alias,
        setup: pair.setup,
      };
    }
    // An earlier arrow was never invoked and cannot change the receiver.
    if (!final || !followsDeclaration(previous, root)) return;
    const first = assignmentToMember(previous, key, name);
    if (first?.childForFieldName('right')?.type === 'arrow_function')
      return { write: final, first };
  }

  function installedCallback(
    root: SyntaxNode,
    receiver: SyntaxNode,
    owner: Scope,
    key: string,
    extra:
      | Pick<NonNullable<ReturnType<typeof adjacentStore>>, 'key' | 'value' | 'receiver'>
      | undefined,
  ) {
    if (extra) {
      const local = (object: SyntaxNode) => {
        const name = object.parent?.childForFieldName('name');
        return name?.type === 'identifier' && canonicalTypeScriptName(name.text) === extra.receiver;
      };
      const object = local(root) ? root : receiver;
      if (object === receiver && !local(receiver)) return;
      const field = assignmentFields(object)?.get(extra.key);
      if (extra.key === '__proto__' || field?.parent?.id !== object.id || !literalCallable(field))
        return;
      if (object.id === receiver.id && extra.key === key) return extra.value;
    }
    return returnedCallback(receiver, owner, key);
  }

  function guardedInstallation(
    statement: SyntaxNode,
    declaration: SyntaxNode,
    key: string,
    name: string,
  ) {
    if (
      previousWriteStatement(statement)?.id !== declaration.id ||
      statement.childForFieldName('alternative')
    )
      return;
    const arm = statement.childForFieldName('consequence');
    if (arm) return assignmentToMember(singleBranch(arm), key, name);
  }

  // On the path without the installation the original method must
  // return the very same allocation, without running another write.
  function sameUnchangedReceiver(
    statement: SyntaxNode,
    owner: Scope,
    method: SyntaxNode,
    source: SyntaxNode,
    root: SyntaxNode,
  ) {
    if (statement.type !== 'if_statement') return true;
    if (method.type !== 'method_definition' || !simpleLiteralParameters(method)) return false;
    const test = stableParameterGuard?.(owner, statement.childForFieldName('condition'));
    if (!test) return false;
    let result = directReturnValue(method);
    if (result?.type === 'ternary_expression') {
      const guard = stableParameterGuard?.(owner, result.childForFieldName('condition'));
      if (guard?.name !== test.name) return false;
      result = propertyValueNode(
        result.childForFieldName(guard.negated === test.negated ? 'alternative' : 'consequence') ??
          undefined,
      );
    }
    if (result?.type === 'this')
      return canonicalTypeScriptName(source.text) === canonicalTypeScriptName(root.text);
    return (
      result?.type === 'identifier' &&
      canonicalTypeScriptName(result.text) === canonicalTypeScriptName(source.text)
    );
  }

  function installedReceiver(
    owner: Scope,
    declaration: SyntaxNode,
    root: SyntaxNode,
    call: SyntaxNode,
    block?: SyntaxNode,
  ) {
    const use = returnedMemberCall(call);
    const name = declaration.childForFieldName('name');
    if (
      !use ||
      use.awaited ||
      call.childForFieldName('arguments')?.namedChildCount !== 0 ||
      !name ||
      use.key === use.name ||
      use.receiver.text !== name.text
    )
      return;
    const edits = installationEdits(
      declaration,
      use.site,
      use.key,
      canonicalTypeScriptName(name.text),
      block,
    );
    if (!edits) return;
    const { write, first, extra, alias } = edits;
    const initial = ownLiteralFunction(assignmentFields(root)?.get(use.key), root);
    const right = write.childForFieldName('right');
    if (
      right?.type !== 'arrow_function' ||
      right.firstChild?.type === 'async' ||
      right.childForFieldName('parameters')?.namedChildCount !== 0 ||
      !initial
    )
      return;
    const target = directReturnValue(right);
    if (target?.type !== 'identifier') return;
    const source = alias?.name === canonicalTypeScriptName(target.text) ? alias.value : target;
    const receiver =
      canonicalTypeScriptName(source.text) === canonicalTypeScriptName(name.text)
        ? root
        : returnedLiteralSource(right, root, write, owner, source, first);
    if (!receiver || !sameUnchangedReceiver(first, owner, initial, source, name)) return;
    const effect =
      edits.setup && receiver.id !== root.id
        ? setupEffect(edits.setup, receiver, owner)
        : undefined;
    if (edits.setup && !effect) return;
    const callback = installedCallback(root, receiver, owner, use.name, effect?.extra ?? extra);
    if (!callback) return;
    returnedReceiver(use.next, use.name, receiver, source);
    // Fields capture the allocation's scope. A store can instead read a
    // block-local name at the installation, before the final call.
    const origin = callback.id === extra?.value?.id ? right : initial;
    const method = callback.id === effect?.extra?.value.id ? effect.method : origin;
    publishExposedCall(use.next, callback, undefined, method);
  }

  // A later callback can replace any sibling, but a method read immediately
  // after allocation still denotes its original declaration.
  // A nested block can hide callback names without deferring the call.
  // Only cross an adjacent block and a single inert local declaration.
  function freshBlockCall(declaration: SyntaxNode, call: SyntaxNode, scope: Scope) {
    const statement = callStatement(call);
    const block = statement?.parent;
    const root = declaration.parent;
    if (!statement || block?.type !== 'statement_block' || root?.namedChildCount !== 1) return;
    if (!previousWriteStatement(statement)) return block;
    const prior = priorMemberBinding(statement);
    if (!prior || previousWriteStatement(prior.statement)) return;
    const passive =
      prior.value.type === 'identifier'
        ? !!lookup(scope, canonicalTypeScriptName(prior.value.text))
        : passiveInitializer(scope, prior.value);
    if (passive) return block;
    if (prior.value.type === 'object' && passiveInstallation(prior.value)) return block;
  }

  function freshMethodCall(
    declaration: SyntaxNode,
    root: SyntaxNode,
    call: SyntaxNode,
    scope: Scope,
    owner: Scope,
    activation?: SyntaxNode,
  ) {
    const site = followingMemberCall(call)?.next ?? call;
    if (scope !== owner && !activation) {
      if (bodyOf(scope) === bodyOf(owner)) {
        const block = freshBlockCall(declaration, site, scope);
        if (block && previousWriteStatement(block)?.id === declaration.parent?.id) return true;
        installedReceiver(owner, declaration, root, call, block);
        return false;
      }
      activation = literalActivation?.(bodyOf(scope), bodyOf(owner), call);
      if (!activation) return false;
    }
    if (freshDelegate(declaration, site, undefined, activation, owner)) return true;
    if (!activation) installedReceiver(owner, declaration, root, call);
    return false;
  }

  // Fetching a named callback also precedes any mutation in its body.
  function initialCallback(field: SyntaxNode, call: SyntaxNode, scope: Scope, owner: Scope) {
    const value = literalCallable(field);
    const binding = value && argumentBinding(value, owner);
    if (!binding || lookup(scope, binding.name) !== binding.owner) return;
    publishExposedCall(call, binding.read ?? value);
    return true;
  }

  function initialMethodCall(
    node: SyntaxNode,
    root: SyntaxNode,
    scope: Scope,
    owner: Scope,
    activation?: SyntaxNode,
  ) {
    if (returned?.dynamicScopes || returned?.moduleWrites === 'dynamic') return;
    const member = node.parent;
    const call = literalInvocation(member);
    if (!member || !call) return;
    const key = literalMemberName(member);
    const declaration = unannotatedLiteral(root, hasDeclaredType);
    if (!key || !declaration) return;
    const fresh = freshMethodCall(declaration, root, call, scope, owner, activation);
    if (receiverReads)
      observeReceiverRead(
        root,
        owner,
        fields.get(root.id)?.get(key) ?? copied?.get(root.id)?.data?.get(key),
        fresh,
      );
    if (!fresh) return;
    // A later escape does not change a method selected before any writer can run.
    const field = (fields.get(root.id) ?? literalBindings(root))?.get(key);
    if (!ownLiteralFunction(field, root)) {
      if (field?.parent?.id !== root.id) return;
      if (field.firstChild?.type === 'get') recordReturnedMember(call, root, owner);
      else if (activation) return initialCallback(field, call, scope, owner);
      return;
    }
    recordLiteralCall(call, root, undefined, false, undefined, { root, owner });
    return true;
  }

  // A direct write to a different property does not remove an own method.
  function directArgumentCall(
    writes: AliasWrite<Scope>[],
    scope: Scope,
    call: SyntaxNode,
    key: string,
  ) {
    if (!installedArguments) return;
    const event = priorWriterStore(writes, call.startIndex);
    const write = event?.write;
    const block = write && installedArguments.get(write.id);
    if (!block || write.endIndex >= call.startIndex || !containsNode(block, call)) return;
    const store = argumentStore(write);
    if (!store?.value || store.key !== key) return;
    const binding = argumentBinding(store.value, event.scope);
    if (!binding || lookup(scope, binding.name) !== binding.owner) return;
    publishExposedCall(call, binding.read ?? store.value);
    return true;
  }

  function assignedChoiceValue(write: SyntaxNode, scope: Scope, name: string, key: string) {
    const target = write.childForFieldName('left');
    const member = target && callableSource(target, false);
    if (member?.key !== key || member.receiver !== name) return;
    const value = write.childForFieldName('right');
    // Either side can belong to the observed receiver. Only cross an
    // adjacent store to an ordinary data field on the other object.
    const nested = write.parent?.type === 'assignment_expression';
    const peer = nested ? write.parent : value;
    if (peer?.type !== 'assignment_expression') return value;
    if (nested && peer.childForFieldName('right')?.id !== write.id) return;
    const left = peer.childForFieldName('left');
    const source = left && callableSource(left, false);
    if (!source?.key || lookup(scope, source.receiver) !== scope) return;
    const object = objects.get(source.receiver)?.get(scope);
    if (!object || !literalCallable(fields.get(object.id)?.get(source.key))) return;
    return nested ? value : peer.childForFieldName('right');
  }

  // Two writes controlled by the same stable flag are correlated. The
  // initial choice survives only when the second assignment is skipped.
  function correlatedStore(
    writes: AliasWrite<Scope>[],
    scope: Scope,
    call: SyntaxNode,
    key: string,
  ) {
    if (writes.length !== 2 || !argumentSource) return;
    const [first, second] = writes;
    const initial = first.write;
    const edit = second.write;
    if (
      initial?.type !== 'assignment_expression' ||
      edit?.type !== 'assignment_expression' ||
      first.scope !== scope ||
      bodyOf(second.scope) !== bodyOf(scope)
    )
      return;
    const path = expressionBranch(edit);
    const use = callStatement(call);
    const parent = initial.parent;
    const statement = parent?.type === 'assignment_expression' ? parent.parent : parent;
    if (
      !path ||
      path.opposite ||
      !use ||
      singleBranch(path.branch)?.id !== edit.parent?.id ||
      previousWriteStatement(use)?.id !== path.statement.id ||
      statement?.type !== 'expression_statement' ||
      previousWriteStatement(path.statement)?.id !== statement.id ||
      !assignmentToMember(edit.parent, key, second.name)
    )
      return;
    const choice = assignedChoiceValue(initial, scope, first.name, key);
    if (choice?.type !== 'ternary_expression') return;
    const guard = stableParameterGuard?.(scope, choice.childForFieldName('condition'));
    const surviving = guard && branchChoice(path.statement, false, scope, guard);
    if (!surviving) return;
    const prior = choice.childForFieldName(surviving.selected ? 'consequence' : 'alternative');
    const next = edit.childForFieldName('right');
    const original = argumentBinding(prior, scope)?.value;
    const replacement = argumentBinding(next, second.scope)?.value;
    if (!prior || !next || !original || !replacement) return;
    // An alias can own the only registration of the earlier callback.
    // Supply both proven declarations as well as filtering stale targets.
    publishAlternatives(key, call, [original, replacement]);
    publishArgumentTargets(call, [
      argumentSource(scope, prior),
      argumentSource(second.scope, next),
    ]);
    return true;
  }

  function constantWriteKey(event: AliasWrite<Scope>) {
    const write = event.write;
    if (write?.type !== 'assignment_expression') return;
    const left = write.childForFieldName('left');
    const rhs = write.childForFieldName('right');
    if (!left || rhs?.type !== 'identifier' || !returnsConstant(event.scope, rhs)) return;
    const receiver = left.childForFieldName('object');
    if (receiver?.type !== 'identifier' || canonicalTypeScriptName(receiver.text) !== event.name)
      return;
    return literalMemberName(left) ?? writtenKey?.(left, event.scope);
  }

  // Index the written keys once per private receiver, including its aliases.
  // A write through a setter, a dynamic key or a possible writer stops the proof.
  let writtenSlots: Map<LiteralCopy<Scope>, Set<string> | null> | undefined;
  function constantSlots(copy: LiteralCopy<Scope>, entries: Map<string, SyntaxNode>) {
    writtenSlots ??= new Map();
    if (writtenSlots.has(copy)) return writtenSlots.get(copy);
    const keys = new Set<string>();
    writtenSlots.set(copy, null);
    for (const event of copy.writes ?? []) {
      const other = constantWriteKey(event);
      if (!other || !entries.has(other)) return;
      keys.add(other);
    }
    writtenSlots.set(copy, keys);
    return keys;
  }

  function siblingCall(copy: LiteralCopy<Scope>, call: SyntaxNode, key: string) {
    const { literal, owner } = copy;
    if (call.type !== 'call_expression' || copy.retained?.source) return;
    const entries = constantRecord(literal, owner);
    if (!entries || constantSlots(copy, entries)?.has(key) !== false) return;
    const fn = literalCallable(entries.get(key));
    if (!fn) return;
    if (fn.type === 'method_definition') recordLiteralCall(call, literal);
    else publishExposedCall(call, fn);
  }

  function retainedMethod(copy: LiteralCopy<Scope>, node: SyntaxNode, scope: Scope) {
    const writes = copy.writes;
    if (
      !writes?.length ||
      copy.blockedAt <= node.startIndex ||
      copy.retained?.lastUnknownCall !== undefined ||
      returned?.dynamicScopes ||
      returned?.moduleWrites === 'dynamic'
    )
      return;
    const member = node.parent;
    const call = literalInvocation(member);
    if (!member || !call) return;
    const key = literalMemberName(member);
    if (key && bodyOf(scope) === bodyOf(copy.owner) && directArgumentCall(writes, scope, call, key))
      return;
    if (!key || copy.nested || scope !== copy.owner) return;
    if (correlatedStore(writes, scope, call, key)) return;
    if (receiverReads)
      retainedReceiverRead(
        copy,
        call,
        fields.get(copy.literal.id)?.get(key) ?? copy.data?.get(key),
      );
    if (!followingMemberCall(call) && !savedMemberCall(call)) return siblingCall(copy, call, key);
    if (unchangedMethod(copy.literal, writes, key, call))
      recordLiteralCall(call, copy.literal, undefined, false, undefined, {
        root: copy.literal,
        owner: scope,
      });
  }

  function orderedLiteralCall(node: SyntaxNode, root: SyntaxNode) {
    const transfer = copiedMethods?.get(node.id);
    const selected = transfer === undefined ? selectedMethods?.get(node.id) : transfer;
    if (selected === undefined) return;
    const copy = copied?.get(root.id);
    if (transfer === undefined && (!copy || node.startIndex >= copy.blockedAt)) return;
    const member = outerParenthesizedExpression(node).parent;
    const call = literalInvocation(member);
    const key = member && literalMemberName(member);
    if (!call || !key) return;
    if (Array.isArray(selected)) return publishAlternatives(key, call, selected);
    if (transfer !== undefined && selected?.type !== 'method_definition') {
      publishExposedCall(call, selected);
      return true;
    }
    if (!selected) return;
    if (selected.type !== 'method_definition' && copy) {
      // A data callback may have changed since the initializer. Check the
      // active body before allowing a later method or copy to use this state.
      const field = retainedValue(copy, key, node.startIndex);
      if (!field || !preservesPrivateFields(copy, field, call)) blockAfterCall(copy, true, call);
      return;
    }
    recordLiteralCall(call, selected.parent ?? root);
    const name = literalKey(selected);
    if (name !== key) {
      facts.changedLiteralCalls ??= {};
      facts.changedLiteralCalls[
        sourceRangeKey(nodeToCapture('@reference.call.member', call).range)
      ] = {
        name,
        at: nodeToCapture('@scope.function', selected).range,
        inline: true,
      };
    }
    return true;
  }

  function inspectUse(node: SyntaxNode, scope: Scope) {
    const name = canonicalTypeScriptName(node.text);
    const owner = lookup(scope, name);
    if (!owner) return;
    const initial = objects.get(name)?.get(owner);
    if (!initial) return inspectChoice(name, owner, node, scope === owner);
    const copy = receiverCopy(initial, name, node);
    const root = copy?.literal ?? initial;
    memberRead(node, root, owner);
    const update = copy?.retained;
    if (orderedLiteralCall(node, initial) || capturedStore(copy, node, scope)) return;
    node = outerParenthesizedExpression(node);
    if (copy && !update) inspectCopy(copy, node, scope, owner);
    linkWriters(root, owner, copy);
    if (copy && update && !update.source && skipDirectCall(copy, node, scope))
      return retainedMethod(copy, node, scope);
    const edit = changed.get(owner)?.get(name);
    const indexed = retainedKey(node, scope, update, root.id);
    const call = possibleReplacement(
      node,
      owner === scope,
      edit?.choiceWrites ?? update?.uncertain,
      copy,
      indexed,
    );
    if (call) return unorderedMemberCall(call);
    if (mutations && copy?.retained && !activeWriter(node, copy, scope === owner, indexed))
      return inspectRetained(node, copy, scope, indexed, null);
    const initialCall = initialMethodCall(node, root, scope, owner);
    const key = inspectInvocation(node, root, scope, owner, indexed, copy, edit?.write);
    if (!fields.get(root.id))
      return key !== null && exposedCall(node, root, scope, owner, edit, copy, initialCall);
    if (update) return inspectRetained(node, copy, scope, indexed, key);
    if (!unsafe.has(root.id) && !removedFieldWrite(node, root.id, edit?.memberWrites))
      inspectField(node, root, owner, name, scope);
  }

  function noteReceiver(root: number, effect: NamedWriter | undefined, installed?: string) {
    if (!effect) return;
    mutations ??= new Map();
    // External writers have their own installation and retargeting checks.
    const writerKey = installed ? undefined : effect.name;
    // An unresolved call key may select any mutating method of this literal.
    for (const name of [installed ?? effect.name, '']) {
      const id = root + ':' + name;
      const mutation: MethodMutation = mutations.get(id) ?? {
        root,
        keys: new Set<string | undefined>(),
        first: Infinity,
        afterWrite: Infinity,
      };
      mutation.external = !!(installed && name);
      mutation.getter ||= effect.getter;
      if (effect.write) {
        // One named function may be installed on different local receivers.
        const single = !name || mutation.keys.size ? undefined : effect;
        mutation.replacement = single?.replacement && {
          ...single.replacement,
          writerKey,
        };
        mutation.guarded = single?.guarded;
        guardedWriters ||= !!mutation.guarded;
        mutation.deferred = single?.deferred;
        mutation.returned = single?.returned;
        mutation.keys.add(effect.key);
      } else if (name) {
        const key = effect.key ?? '';
        mutation.delegate = mutation.delegate === undefined || mutation.delegate === key ? key : '';
      }
      mutations.set(id, mutation);
    }
  }

  function directReceiverCall(node: SyntaxNode, method: SyntaxNode) {
    const call = literalInvocation(node.parent);
    if (
      call &&
      call.childForFieldName('arguments')?.namedChildCount === 0 &&
      singleLiteralStatement(method, call)
    )
      return call;
  }

  function directDelegate(
    use: Extract<LiteralUse<Scope>, { declaration: Scope }>,
    name: string,
    key: string,
  ) {
    const call = directReceiverCall(use.node, use.method);
    if (!call) return;
    const site = sourceRangeKey(syntheticCapture('@reference.call.member', call, '').range);
    delegates ??= new Map();
    delegates.set(name, delegates.has(name) ? undefined : { owner: use.declaration, key, site });
  }

  function passiveInitializer(scope: Scope, value: SyntaxNode | null | undefined) {
    if (!value) return false;
    if (value.type !== 'object')
      return (
        value.type === 'number' ||
        value.type === 'string' ||
        value.type === 'true' ||
        value.type === 'false' ||
        value.type === 'null'
      );
    const entries = fields.get(value.id);
    // Only plain data fields of this initializer are safe. An overwritten
    // key or a spread can evaluate code absent from the final field map.
    return (
      !!entries &&
      entries.size === value.namedChildCount &&
      passiveRecord(scope, entries, lookup, value)
    );
  }

  // A hoisted function declaration can be on either side of the copy.
  function priorDelegateStatement(
    statement: SyntaxNode | null | undefined,
    activation?: SyntaxNode,
  ) {
    const previous = statement?.previousNamedSibling;
    return activation && previous?.type === 'function_declaration'
      ? previous.previousNamedSibling
      : previous;
  }

  // No intervening statement may run a writer. A single lexical copy
  // of the object keeps its identity across a later reassignment.
  // Retain its name to distinguish a receiver copy from a saved callback.
  function freshDelegate(
    declaration: SyntaxNode,
    call: SyntaxNode,
    fieldWrite?: SyntaxNode,
    activation?: SyntaxNode,
    scope?: Scope,
  ) {
    const prior = delegateStatement(
      declaration,
      call,
      priorDelegateStatement(callStatement(activation ?? call), activation),
    );
    const root = declaration.parent;
    if (!prior || !root) return false;
    if (fieldWrite)
      return (
        fieldWrite.type === 'assignment_expression' &&
        prior.type === 'expression_statement' &&
        prior.firstNamedChild?.id === fieldWrite.id &&
        prior.previousNamedSibling?.id === root.id
      );
    if (prior.id === root.id) return true;
    const alias = prior.firstNamedChild;
    const name = alias?.childForFieldName('name');
    if (
      priorDelegateStatement(prior, activation)?.id !== root.id ||
      prior.namedChildCount !== 1 ||
      name?.type !== 'identifier'
    )
      return false;
    const value = alias?.childForFieldName('value');
    const kind = prior.childForFieldName('kind')?.type;
    if (
      kind === 'const' &&
      value?.type === 'identifier' &&
      value.text === declaration.childForFieldName('name')?.text
    )
      return name;
    if (scope === undefined) return false;
    if (
      activation &&
      value?.type === 'identifier' &&
      argumentBinding(value, scope) &&
      (kind === 'const' ||
        (kind === 'let' &&
          !changed.get(scope)?.get(canonicalTypeScriptName(name.text))?.reassigned))
    )
      return name;
    return kind === 'const' && passiveInitializer(scope, value);
  }

  function recordDelegate(root: SyntaxNode, owner: Scope, name: string, call: SyntaxNode) {
    const use = delegates?.get(name);
    if (!use || lookup(owner, name) !== use.owner) return;
    // A second invocation leaves no single receiver for the function body.
    const first = use.proof === undefined;
    use.proof = null;
    if (!first) return;
    const declaration = unannotatedLiteral(root, hasDeclaredType);
    const receiver = declaration?.childForFieldName('name');
    if (!declaration || receiver?.type !== 'identifier') return;
    if (!freshDelegate(declaration, call)) return;
    const field = literalCallable(
      fields.get(root.id)?.get(use.key) ?? copied?.get(root.id)?.data?.get(use.key),
    );
    if (field?.type !== 'identifier' && field?.type !== 'shorthand_property_identifier') return;
    const value = capturedValue(field, owner, lookup, changed, false);
    if (!value) return;
    use.proof = {
      ...syntheticCapture('@scope.object', root, '').range,
      delegated: {
        receiver: canonicalTypeScriptName(receiver.text),
        name: canonicalTypeScriptName(value.text),
        at: nodeToCapture('@reference.name', value).range,
      },
    };
  }

  // Index the existing use list once, on demand. Even a call to a different
  // method could mutate a field before we copy it.
  let calledReceivers: Map<Scope, Set<string>> | undefined;
  function usedReceiver(owner: Scope, name: string) {
    if (!calledReceivers) {
      calledReceivers = new Map();
      for (const use of uses) {
        if (!('scope' in use)) continue;
        const value = outerParenthesizedExpression(use.node);
        const member = value.parent;
        if (
          !member ||
          member.childForFieldName('object')?.id !== value.id ||
          !literalInvocation(member)
        )
          continue;
        const key = canonicalTypeScriptName(use.node.text);
        const scope = lookup(use.scope, key);
        if (!scope) continue;
        const names = calledReceivers.get(scope) ?? new Set<string>();
        names.add(key);
        calledReceivers.set(scope, names);
      }
    }
    return calledReceivers.get(owner)?.has(name);
  }

  // A read from another private literal is stable only if the object never
  // escapes and its initializer denotes the same binding inside this method.
  function savedWriteValue(source: SyntaxNode, scope: Scope) {
    if (source.type === 'identifier') return source;
    const read = callableSource(source, false);
    if (!read?.key) return;
    const owner = lookup(scope, read.receiver);
    const object = owner && objects.get(read.receiver)?.get(owner);
    if (
      !object ||
      !owner ||
      changed.get(owner)?.has(read.receiver) ||
      usedReceiver(owner, read.receiver) ||
      object.endIndex > source.startIndex ||
      !unannotatedLiteral(object, hasDeclaredType)
    )
      return;
    const field = literalCallable(assignmentFields(object)?.get(read.key));
    if (field?.type !== 'identifier' && field?.type !== 'shorthand_property_identifier') return;
    const name = canonicalTypeScriptName(field.text);
    if (lookup(owner, name) === lookup(scope, name))
      return capturedValue(field, owner, lookup, changed, false);
  }

  // The only other bindings before the store may be inert keys or copies of
  // the receiver or the callback. Resolve the copy inside the writer, where
  // a same-named outer callback need not denote the same declaration.
  function aliasOperands(method: SyntaxNode, node: SyntaxNode, alias: SyntaxNode, scope: Scope) {
    const store = receiverAliasStore(method, alias);
    if (!store) return;
    const { first, prior, receiver, value } = store;
    const name = canonicalTypeScriptName(alias.text);
    if (
      canonicalTypeScriptName(receiver.text) !== name &&
      stableBinding?.(receiver, scope)?.value?.id !== node.id
    )
      return;
    const local =
      value.type === 'identifier' && lookup(scope, canonicalTypeScriptName(value.text)) === scope;
    const source = local ? stableBinding?.(value, scope)?.read : value;
    if (!source || (local && source.id === value.id)) return;
    const callback = source.type === 'identifier' ? canonicalTypeScriptName(source.text) : name;
    const safe = (statement: SyntaxNode) =>
      local
        ? inertDeclaration(statement, name, callback, alias.parent ?? undefined)
        : inertDeclaration(statement, callback, name, alias.parent ?? undefined);
    if (!safe(first) || (prior.id !== first.id && !safe(prior))) return;
    return { ...store, receiver: outerParenthesizedExpression(receiver), value: source };
  }

  function directAliasWrite(
    method: SyntaxNode,
    store: NonNullable<ReturnType<typeof aliasOperands>>,
    scope: Scope,
    name: string,
  ) {
    const { member, receiver, assignment } = store;
    const key = literalMemberName(member) ?? writtenKey?.(member, scope);
    if (key && preservesTruthyMember(store, name, key)) return { receiver, guarded: { key } };
    const value = savedWriteValue(store.value, scope);
    if (!value || canonicalTypeScriptName(value.text) === name) return;
    if (assignment.type === 'assignment_expression')
      return { receiver, replacement: { method, value } };
    if (key && assignment.childForFieldName('operator')?.type === '&&=')
      return { receiver, guarded: { key, whenTruthy: { method, value } } };
  }

  // Null marks a possible mutation without a single established replacement.
  function receiverStore({
    node,
    method,
    atScope,
  }: Extract<LiteralUse<Scope>, { atScope: Scope }>) {
    if (!method || node.type !== 'this') return;
    const local = localReceiverAlias(node);
    if (!local) {
      const parent = outerParenthesizedExpression(node).parent;
      if (
        parent?.type === 'arguments' ||
        parent?.type === 'pair' ||
        parent?.type === 'array' ||
        parent?.type === 'assignment_expression'
      )
        return null;
      return;
    }
    const store = aliasOperands(method, node, local, atScope);
    const name = canonicalTypeScriptName(local.text);
    const edit = store && directAliasWrite(method, store, atScope, name);
    if (edit) return edit;
    if (changed.get(atScope)?.has(name) || usedReceiver(atScope, name)) return null;
  }

  function recordNamedWriter(use: Extract<LiteralUse<Scope>, { declaration: Scope }>) {
    receiverUsers ??= new Map();
    const store = receiverStore(use);
    const usage = store === undefined && localReceiverAlias(use.node) ? 'alias' : 'single';
    const id = use.method.id;
    receiverUsers.set(id, receiverUsers.has(id) ? 'multiple' : usage);
    const write = writtenMethod(use, writtenKey, store);
    if (!write?.write) {
      if (write?.key && !returned?.dynamicScopes && returned?.moduleWrites !== 'dynamic')
        directDelegate(use, write.name, write.key);
      return;
    }
    writers ??= new Map();
    const group = writers.get(write.name) ?? new Map<Scope, NamedWriter | undefined>();
    // Multiple writes still invalidate the old value. They provide no
    // single declaration with which to replace it.
    group.set(
      use.declaration,
      group.has(use.declaration)
        ? {
            ...write,
            key: undefined,
            guarded: undefined,
            replacement: undefined,
            isolatedStore: undefined,
            deferred: false,
          }
        : write,
    );
    writers.set(write.name, group);
  }

  // A copied method keeps its declaration. Only forward receiver writes
  // when no later field replaced this particular method.
  function linkSpreadMethod(
    use: Extract<LiteralUse<Scope>, { receiver: number }>,
    edit: NamedWriter | undefined,
  ) {
    const copies = spreadCopies?.get(use.receiver);
    if (!copies || !edit || !use.method || captured?.get(use.receiver) === use) return;
    for (const id of copies)
      if (fields.get(id)?.get(edit.name)?.id === use.method.id) noteReceiver(id, edit);
  }

  // For a leading "const self = this; const fn = self.action", the
  // receiver is still the one supplied by the call. Track the declaration,
  // not the method spelling shared by unrelated objects.
  let receiverReads:
    | Map<
        number,
        {
          scope: Scope;
          read: number;
          key: string;
          receiver?: number | null;
          target?: SyntaxNode | null;
        }
      >
    | undefined;
  function receiverRead(node: SyntaxNode, method: SyntaxNode, scope: Scope) {
    const alias = localReceiverAlias(node);
    const declaration = alias?.parent?.parent;
    if (
      !alias ||
      declaration?.namedChildCount !== 1 ||
      declaration.childForFieldName('kind')?.type !== 'const' ||
      method.childForFieldName('body')?.firstNamedChild?.id !== declaration.id ||
      !simpleLiteralParameters(method)
    )
      return;
    const next = declaration.nextNamedSibling;
    const read = next?.firstNamedChild;
    const right = read?.childForFieldName('value');
    if (!read || !right || next?.namedChildCount !== 1) return;
    const source = callableSource(right, false);
    if (!source?.key || source.receiver !== canonicalTypeScriptName(alias.text)) return;
    receiverReads ??= new Map();
    receiverReads.set(method.id, { scope, read: read.id, key: source.key });
  }

  function methodRead(field: SyntaxNode | undefined, owner: Scope) {
    const value = literalCallable(field);
    const method =
      value?.type === 'method_definition' ? value : argumentBinding(value ?? null, owner)?.value;
    return method && receiverReads?.get(method.id);
  }

  // A member read can also pass the method to another receiver. Count
  // these reads before call resolution, including the paths that bail out.
  let unknownReceiverReads: Set<number> | undefined;
  function memberRead(node: SyntaxNode, root: SyntaxNode, owner: Scope) {
    if (!receiverReads) return;
    const value = outerParenthesizedExpression(node);
    const member = value.parent;
    if (member?.childForFieldName('object')?.id !== value.id) return;
    const key = literalMemberName(member);
    if (!key) {
      unknownReceiverReads ??= new Set();
      unknownReceiverReads.add(root.id);
      return;
    }
    const field = fields.get(root.id)?.get(key) ?? copied?.get(root.id)?.data?.get(key);
    const entry = methodRead(field, owner);
    if (!entry) return;
    entry.receiver = entry.receiver === undefined && literalInvocation(member) ? root.id : null;
  }

  function privateMethod(root: SyntaxNode, owner: Scope, field: SyntaxNode, scope: Scope) {
    const copy = copied?.get(root.id);
    const name = root.parent?.childForFieldName('name');
    const edit = name && changed.get(owner)?.get(canonicalTypeScriptName(name.text));
    if (copy?.exposedAt !== undefined || (!copy && edit?.escaped) || edit?.spreadReadsOnly)
      return false;
    if (field.type === 'method_definition') return true;
    const reads = argumentReads?.(bodyOf(scope), bodyOf(owner));
    if (!reads?.length) return false;
    const reset = copy?.retained?.reset?.literal;
    return reads.every((read) => {
      const entry = read.parent?.type === 'pair' ? read.parent : read;
      return entry.id === field.id || (reset && entry.parent?.id === reset.id);
    });
  }

  function observeReceiverRead(
    root: SyntaxNode,
    owner: Scope,
    field: SyntaxNode | undefined,
    fresh: boolean,
  ) {
    if (!receiverReads) return;
    const copy = methodRead(field, owner);
    if (!copy || !field) return;
    if (!fresh || copy.receiver !== root.id || !privateMethod(root, owner, field, copy.scope)) {
      copy.target = null;
      return;
    }
    const saved = literalCallable(
      fields.get(root.id)?.get(copy.key) ?? copied?.get(root.id)?.data?.get(copy.key),
    );
    const binding = saved && argumentBinding(saved, owner);
    if (!binding) copy.target = null;
    else copy.target = binding.read ?? saved;
  }

  function prepareUse(use: LiteralUse<Scope>, capturedEffect?: NamedWriter) {
    // The final store accounts for earlier stores to this field and
    // for returning this. Record it once for the whole receiver.
    if (!('scope' in use) && use.method && use.node.type === 'this') {
      receiverRead(use.node, use.method, use.atScope);
      const store = receiverStoreBeforeReturn(use.method);
      if (store && store.receiver.id !== use.node.id) return;
    }
    if ('declaration' in use) return recordNamedWriter(use);
    if ('scope' in use) {
      if (selectedMethods?.get(use.node.id)?.type !== 'method_definition')
        snapshots?.observe(use.node, use.scope);
      if (transfers) deferredTransfer(use.node, use.scope);
      return;
    }
    const store = receiverStore(use);
    if (store === undefined && localReceiverAlias(use.node)) return;
    const edit = capturedEffect ?? writtenMethod(use, writtenKey, store);
    noteReceiver(use.receiver, edit);
    if (spreadCopies) linkSpreadMethod(use, edit);
    trackReceiverUse(use, edit);
  }

  function trackReceiverUse(
    use: Extract<LiteralUse<Scope>, { receiver: number }>,
    edit: NamedWriter | undefined,
  ) {
    const effects = mutations?.get(use.receiver + ':');
    if (effects) {
      const simple =
        edit?.replacement ||
        (!edit?.write && edit?.key && use.method && directReceiverCall(use.node, use.method));
      if (unsafe.has(use.receiver)) {
        if (!simple || !effects.isolatedWriter) effects.unknownAt = 0;
      } else if (simple) effects.isolatedWriter = true;
    }
    unsafe.add(use.receiver);
  }
  // A closure declared before the literal can invoke its methods later.
  for (const use of uses) prepareUse(use);
  captured?.forEach((writer) => prepareUse(writer, writer.effect));
  snapshots?.finish(preservesPrivateFields);
  // A hoisted closure may have run before the new initializer. Link its
  // writer after all declarations are known and before copying any key.
  deferred?.forEach((item) => {
    if (item.copy.retained?.reset) return inspectDeferred(item);
    // The new object's callbacks can depend on a transferred member.
    // Resolve them at its first use, once its initializer is complete.
    waitForWrites(item);
  });
  for (const use of uses) {
    if ('scope' in use && !deferred?.has(use.node.id)) inspectUse(use.node, use.scope);
  }
  afterReset?.forEach((calls) => calls.forEach(inspectDeferred));
  const replaced = mutations && appliedWrites(mutations);
  function laterFieldStore(
    record: RetainedLiteral<Scope>,
    call: SyntaxNode,
    key: string,
    effect: LiteralReplacement | true,
  ) {
    const edit = retainedField(record, key, call.startIndex);
    if (effect !== true && effect.statement && edit && edit.at > effect.statement.endIndex)
      return true;
    return (
      !record.source &&
      edit?.write &&
      call.parent?.previousNamedSibling?.id === outerParenthesizedExpression(edit.write).parent?.id
    );
  }

  function laterPrivateStore(
    writes: AliasWrite<Scope>[],
    key: string,
    effect: LiteralReplacement,
    call: SyntaxNode,
  ) {
    if (!effect.statement) return;
    const edit = writes.at(-1);
    if (!edit || edit.at < effect.statement.endIndex || writes[0].at >= call.startIndex)
      return false;
    if (edit.at >= call.startIndex) return;
    const left = edit.write?.childForFieldName('left');
    const source = left && callableSource(left, false);
    if (!source?.key) return;
    if (source.key !== key) return writes.length === 1 ? false : undefined;
    if (edit.write && directAssignment(edit.write, call)) return true;
  }

  function spreadMethodOwner(root: SyntaxNode, key: string) {
    const field = spreadCopies && fields.get(root.id)?.get(key);
    if (
      field?.type === 'method_definition' &&
      field.startIndex < root.startIndex &&
      field.parent?.type === 'object'
    )
      return field.parent;
    return root;
  }

  function publishInvocation({
    root,
    call,
    key,
    local,
    writer,
    originalMethod,
    capturedWriter,
    afterWrite,
  }: Invocation) {
    const effects = mutations?.get(root.id + ':');
    const stable =
      local &&
      (effects?.unknownAt ?? Infinity) >= call.startIndex &&
      call.startIndex >= root.endIndex;
    if (!effects?.keys.has(key) && !effects?.keys.has(undefined)) {
      if (stable || (capturedWriter && originalMethod && effects?.unknownAt === undefined))
        recordLiteralCall(call, spreadMethodOwner(root, key), undefined, false, undefined, {
          root,
        });
      return;
    }
    // Fetching the method precedes any store in its own body.
    const effect = replaced?.(
      root,
      key,
      false,
      local ? call.startIndex : Infinity,
      writer || originalMethod,
    );
    if (!effect) {
      if (stable && originalMethod)
        recordLiteralCall(call, spreadMethodOwner(root, key), undefined, false, undefined, {
          root,
        });
      return;
    }
    if (
      afterWrite !== undefined &&
      (effect === true || !effect.statement || effect.statement.startIndex < afterWrite)
    )
      return;
    publishReplacement(root, call, key, local, effect);
  }

  function publishReplacement(
    root: SyntaxNode,
    call: SyntaxNode,
    key: string,
    local: boolean,
    effect: LiteralReplacement | true,
  ) {
    const copy = copied?.get(root.id);
    if (copy?.retained && copy.blockedAt <= call.startIndex) return publishExposedCall(call, null);
    if (local && copy?.retained && laterFieldStore(copy.retained, call, key, effect)) return;
    if (local && copy?.writes && !copy.retained && effect !== true) {
      const later = laterPrivateStore(copy.writes, key, effect, call);
      if (later === undefined) return publishExposedCall(call, null);
      if (later) return;
    }
    const at = syntheticCapture('@reference.call.member', call, '').range;
    facts.changedLiteralCalls ??= {};
    facts.changedLiteralCalls[sourceRangeKey(at)] =
      effect === true
        ? null
        : {
            name: canonicalTypeScriptName(effect.value.text),
            at: nodeToCapture('@reference.name', effect.value).range,
            method: syntheticCapture('@scope.function', effect.method, '').range,
          };
  }

  function publishFactoryField(call: SyntaxNode, root: SyntaxNode, origin?: SyntaxNode) {
    if (root.type !== 'call_expression' || origin?.parent?.type !== 'return_statement')
      return false;
    const method = origin.parent.parent?.parent;
    const name = root.parent?.childForFieldName('name');
    const member = call.childForFieldName('function');
    const key = member && literalMemberName(member);
    if (!key || method?.type !== 'method_definition' || name?.type !== 'identifier') return false;
    const target = literalCallable(fields.get(root.id)?.get(key));
    if (!target) return false;
    publishExposedCall(call, target, undefined, method);
    returnedReceiver(call, key, origin, name, true);
    return true;
  }

  function publish(entry: (typeof pending)[number]) {
    if ('local' in entry) return publishInvocation(entry);
    if ('later' in entry) {
      const { root, key, call, later } = entry;
      const change = replaced?.(root, key, false, later.startIndex);
      const stmt = callStatement(later);
      if (
        change &&
        change !== true &&
        stmt &&
        change.statement &&
        previousWriteStatement(stmt)?.id === change.statement.id
      )
        publishReplacement(root, call, key, false, change);
      return;
    }
    if (unsafe.has(entry.root.id)) return;
    const direct = 'target' in entry && entry.call;
    if (!direct && invoked?.has(entry.root.id)) return;
    if ('target' in entry) {
      facts.literalValues ??= {};
      facts.literalValues[entry.key] = entry.target;
      if (!direct) return;
      const origin = spreadOwners?.get(entry.key);
      if (publishFactoryField(direct, entry.root, origin)) return;
      return recordLiteralCall(
        direct,
        origin ?? entry.root,
        undefined,
        entry.savedValue,
        entry.shorthand,
        entry,
      );
    }
    if (!unsafe.has(entry.inner.id))
      recordLiteralCall(entry.call, entry.inner, entry.indexedField, false, undefined, entry);
  }
  for (const entry of pending) publish(entry);
  delegates?.forEach((use) => {
    if (!use?.proof) return;
    facts.nestedLiterals ??= {};
    facts.nestedLiterals[use.site] = use.proof;
  });
  return { replaced, shorthand, receiverReads, unknownReceiverReads };
}

/** Resolve each literal field where the object was constructed. An extraction
 * in a nested scope must not capture a same-named local there. */
export function localCallableAliases<Scope>(
  declarations: readonly { node: SyntaxNode; scope: Scope }[],
  lookup: (scope: Scope, name: string) => Scope | undefined,
  writes: readonly AliasWrite<Scope>[] | undefined,
  allowBind: boolean,
  receiverFacts?: ReceiverFacts,
  literals?: LiteralReceivers<Scope>,
  hasDeclaredType?: (declaration: SyntaxNode) => boolean,
) {
  const valueAliases = receiverFacts?.valueAliases;
  const objects = new Map<string, Map<Scope, SyntaxNode>>();
  const fields = new Map<number, ReturnType<typeof literalBindings>>();
  let localAssignResults: Map<number, Map<string, SyntaxNode>> | undefined;
  const events = orderedAssignWrites(writes ?? []);
  const changed = firstAliasWrites(events, lookup, literals?.builtinAssign);
  let copied: Map<number, LiteralCopy<Scope>> | undefined;
  let transfers = false;
  let choices: ChoiceSources<Scope> | undefined;
  const unsafeBind = new Map<Scope, Set<string>>();
  let unsafeMemberBind: Set<number> | undefined;
  let overriddenBind: Map<number, { at: number; callback?: number }> | undefined;
  const registrations = new Map<string, Capture | null>();
  let spreadOwners: Map<string, SyntaxNode> | undefined;
  let spreadCopies: Map<number, number[]> | undefined;
  type Alias = {
    node: SyntaxNode;
    scope: Scope;
    name: SyntaxNode;
    wrapper?: number;
    alias: NonNullable<ReturnType<typeof callableSource>>;
  };
  const aliases: Alias[] = [];

  function checkValueAlias(node: SyntaxNode, scope: Scope) {
    if (!valueAliases || !changed.size) return;
    // A const can copy a mutable class name. Later writes leave the saved
    // value intact, but an earlier or deferred write can replace the class.
    const key = sourceRangeKey(nodeToCapture('@type-binding.alias', node).range);
    const root = valueAliases[key]?.split('.', 1)[0];
    const owner = root && lookup(scope, root);
    const mutation = owner ? changed.get(owner)?.get(root) : undefined;
    if (mutation?.reassigned && (owner !== scope || mutation.at < node.startIndex))
      delete valueAliases[key];
  }

  function rememberObject(key: string, scope: Scope, value: SyntaxNode) {
    const bindings = objects.get(key) ?? new Map<Scope, SyntaxNode>();
    bindings.set(scope, value);
    objects.set(key, bindings);
  }

  // Adding a new key cannot invalidate a method of the literal. Its
  // registration still competes with generic candidates at the fan-out cap.
  function overwrittenMembers(
    keys: MemberWrites,
    entries: ReturnType<typeof literalBindings>,
    alias = false,
  ) {
    if (!alias && entries?.size === 0) return;
    let overwritten = keys;
    for (const [key, write] of keys) {
      if (key === undefined) continue;
      const field = entries?.get(key);
      if (typeof write === 'object' && !keepsDeclaration(field, write.inline))
        overwritten.set(key, write.at);
      if (field || alias || !entries) continue;
      if (overwritten === keys) overwritten = new Map(keys);
      overwritten.delete(key);
    }
    return overwritten;
  }

  function keepsDeclaration(field: SyntaxNode | undefined, inline: boolean) {
    // Selecting a Method would suppress a separate named replacement.
    // A Property can retain its owner and both private registrations.
    if (field?.type === 'method_definition') return inline && !!literalCallable(field);
    return (
      field?.type === 'shorthand_property_identifier' ||
      (field?.type === 'pair' &&
        field.childForFieldName('key')?.type === 'property_identifier' &&
        literalCallable(field)?.type === 'identifier')
    );
  }

  function namedDataField(field: SyntaxNode | undefined) {
    const target = literalCallable(field);
    return target?.type === 'identifier' || target?.type === 'shorthand_property_identifier';
  }

  function namedDataFields(
    fields: ReturnType<typeof literalBindings>,
    reset?: RetainedLiteral<Scope>,
    methods = !!reset,
  ) {
    // A missing key map or an accessor leaves the replacement opaque.
    // Other initializers still need their own expression or method evidence.
    if (!fields) return null;
    for (const [key, field] of fields) {
      if (namedDataField(field)) continue;
      if (field.type === 'method_definition') {
        if (!literalCallable(field)) return null;
        if (methods) continue;
      }
      const value = propertyValueNode(field.childForFieldName('value') ?? undefined);
      if (!reset || (value?.type !== 'member_expression' && value?.type !== 'subscript_expression'))
        return;
      reset.transfers ??= new Map();
      reset.transfers.set(key, null);
    }
    return fields;
  }

  function assignmentField(read: SyntaxNode, scope: Scope) {
    const args = read.parent;
    if (
      args?.type !== 'arguments' ||
      args.namedChildCount !== 2 ||
      args.firstNamedChild?.id !== read.id
    )
      return;
    const call = args.parent;
    if (
      call?.type !== 'call_expression' ||
      call.parent?.type !== 'expression_statement' ||
      call.parent.parent?.type !== 'statement_block'
    )
      return;
    const callee = call.childForFieldName('function');
    const alias = callee?.type === 'identifier' && literals?.stableBinding?.(callee, scope);
    if (
      !isObjectAssign(alias ? alias.value : callee) ||
      !literals?.builtinAssign?.(alias ? alias.owner : scope)
    )
      return;
    const source = args.lastNamedChild;
    const field = source?.firstNamedChild;
    if (
      source?.type !== 'object' ||
      source.namedChildCount !== 1 ||
      field?.type !== 'pair' ||
      field.childForFieldName('key')?.type !== 'property_identifier' ||
      !namedDataField(field)
    )
      return;
    return { call, field };
  }

  // A standalone Object.assign with a single named data field is an ordered
  // store, including through a stable local reference to the built-in. Keep
  // the usual escape for accessors, missing keys and conditional calls.
  function assignStore(
    event: AliasWrite<Scope>,
    targets: Map<number, ReturnType<typeof namedDataFields>>,
  ): AliasWrite<Scope> | undefined {
    if (event.write || !event.read || !literals?.stableBinding) return;
    const assignment = assignmentField(event.read, event.scope);
    if (!assignment) return;
    const { call, field } = assignment;
    const target = literals.stableBinding(event.read, event.scope);
    const root = target?.value;
    if (
      root?.type !== 'object' ||
      target.name !== event.name ||
      target.owner !== event.scope ||
      unannotatedLiteral(root, hasDeclaredType)?.parent?.parent?.id !== call.parent.parent?.id
    )
      return;
    if (!targets.has(root.id)) targets.set(root.id, namedDataFields(literalBindings(root)));
    if (!targets.get(root.id)?.has(literalKey(field))) return;
    return { ...event, write: field, activated: true, at: call.endIndex };
  }

  // A local Object can shadow the builtin. A freshly declared method whose
  // only operation returns a literal of outer names cannot expose its input.
  function unusedAssignInput(event: AliasWrite<Scope>) {
    const { read, scope } = event;
    const call = read?.parent?.parent;
    if (!read || !call || event.write || call.type !== 'call_expression') return false;
    const args = freshAssignArguments(call);
    if (args?.namedChildCount !== 2 || args.lastNamedChild?.id !== read.id) return false;
    const host = call.childForFieldName('function')?.childForFieldName('object');
    const object = host && literals?.stableBinding?.(host, scope)?.value;
    if (object?.type !== 'object' || object.namedChildCount !== 1) return false;
    const declaration = unannotatedLiteral(object, hasDeclaredType)?.parent;
    const assignment = unannotatedLiteral(call, hasDeclaredType)?.parent;
    if (
      declaration?.firstChild?.type !== 'const' ||
      declaration.namedChildCount !== 1 ||
      assignment?.firstChild?.type !== 'const' ||
      assignment.namedChildCount !== 1 ||
      nextStatement(declaration)?.id !== assignment.id
    )
      return false;
    const data = localAssignFields(object.firstNamedChild, scope);
    if (!data) return false;
    localAssignResults ??= new Map();
    localAssignResults.set(call.id, data);
    return true;
  }

  function localAssignFields(method: SyntaxNode | null, scope: Scope) {
    if (
      method?.type !== 'method_definition' ||
      method.firstChild?.type !== 'property_identifier' ||
      literalKey(method) !== 'assign'
    )
      return;
    const params = method.childForFieldName('parameters');
    if (!params || params.namedChildCount > 2) return;
    const locals = new Set(['arguments']);
    for (const param of params.namedChildren) {
      const name = param.childForFieldName('pattern') ?? param.childForFieldName('left') ?? param;
      if (name.type !== 'identifier') return;
      const fallback = param.childForFieldName('value') ?? param.childForFieldName('right');
      if (fallback && (fallback.type !== 'object' || fallback.namedChildCount)) return;
      locals.add(canonicalTypeScriptName(name.text));
    }
    const value = directReturnValue(method);
    if (value?.type !== 'object' || value.namedChildren.some((field) => field.type !== 'pair'))
      return;
    const data = namedDataFields(literalBindings(value));
    if (!data?.size || data.size !== value.namedChildCount) return;
    for (const field of data.values()) {
      if (
        field.childForFieldName('key')?.type !== 'property_identifier' ||
        literalKey(field) === '__proto__'
      )
        return;
      const source = literalCallable(field);
      if (
        !source ||
        locals.has(canonicalTypeScriptName(source.text)) ||
        literals?.stableBinding?.(source, scope)?.value?.type !== 'function_declaration'
      )
        return;
    }
    return data;
  }

  function orderedAssignWrites(input: readonly AliasWrite<Scope>[]) {
    if (!literals?.builtinAssign || !input.length) return input;
    let adjusted: AliasWrite<Scope>[] | undefined;
    const targets = new Map<number, ReturnType<typeof namedDataFields>>();
    for (let i = 0; i < input.length; i++) {
      if (unusedAssignInput(input[i])) {
        adjusted ??= input.slice(0, i);
        continue;
      }
      const store = assignStore(input[i], targets);
      if (store) adjusted ??= input.slice(0, i);
      adjusted?.push(store ?? input[i]);
    }
    return adjusted ?? input;
  }

  // A computed store or a write from a closure can change either
  // the source or a copied method outside the initializer's order.
  function stableSpreadMethods(entries: Map<string, SyntaxNode>, writes?: MemberWrites) {
    if (!writes) return false;
    for (const [key, write] of writes)
      if (!key || !write || entries.get(key)?.type === 'method_definition') return false;
    return true;
  }

  function privateRead(change: Change, source: SyntaxNode, occurrences: number, spread: boolean) {
    if (spread && change.spreadReadsOnly) return true;
    return occurrences === 1
      ? change.soleEscape === source.startIndex
      : change.escapeCount === occurrences;
  }

  function privateDataSource(
    scope: Scope,
    source: SyntaxNode | undefined,
    occurrences = 1,
    spread = false,
  ) {
    if (source?.type !== 'identifier') return;
    const key = canonicalTypeScriptName(source.text);
    const change = changed.get(scope)?.get(key);
    if (!change || change.reassigned) return;
    const root = objects.get(key)?.get(scope);
    if (!root || root.endIndex > source.startIndex) return;
    // A spread can be the last outstanding read of a private alias group.
    // Its writes are collected under the original allocation, whichever
    // name performed the store.
    const group = spread ? pending?.get(root.id) : undefined;
    const aliased = group?.remaining === occurrences;
    if (!aliased && !privateRead(change, source, occurrences, spread)) return;
    const declaration = unannotatedLiteral(root, hasDeclaredType);
    const original = declaration?.childForFieldName('name');
    if (
      !original ||
      canonicalTypeScriptName(original.text) !== key ||
      declaration?.parent?.parent?.type === 'export_statement'
    )
      return;
    const initial = fields.get(root.id) ?? literalBindings(root);
    const plain = namedDataFields(initial);
    const entries = plain ?? (spread && namedDataFields(initial, undefined, true));
    if (!entries || (aliased && !plain)) return;
    if (!plain && change.written && !stableSpreadMethods(entries, change.memberWrites)) return;
    return {
      hasMethods: !plain,
      original,
      root,
      aliases: aliased ? group.names : undefined,
      change: aliased ? { ...change, written: true } : change,
      entries,
      name: key,
      statement: declaration?.parent,
      at: source.startIndex,
    };
  }

  function firstSpreadChild(node: SyntaxNode) {
    let child = node.firstNamedChild;
    while (child?.isExtra) child = child.nextNamedSibling;
    return child ?? undefined;
  }

  function spreadFields(scope: Scope, copy: SyntaxNode, value: SyntaxNode) {
    let last = 0;
    const operands = new Map<string, { source: SyntaxNode; count: number }>();
    let own: Map<string, SyntaxNode> | undefined;
    for (const field of value.namedChildren) {
      if (field.isExtra) continue;
      if (field.type === 'spread_element') {
        const source = propertyValueNode(firstSpreadChild(field));
        if (source?.type !== 'identifier') return;
        const name = canonicalTypeScriptName(source.text);
        // Repeated sources count as distinct reads. Only the last occurrence
        // can supply a field, and the source must have no other escapes.
        const count = (operands.get(name)?.count ?? 0) + 1;
        operands.delete(name);
        operands.set(name, { source, count });
        last = field.endIndex;
        continue;
      }
      const key = literalKey(field);
      if (!key || key === '__proto__' || own?.has(key) || !namedDataField(field)) return;
      own ??= new Map();
      own.set(key, field);
    }
    const sources: PrivateSource[] = [];
    for (const { source, count } of operands.values()) {
      const data = privateDataSource(scope, source, count, true);
      if (!data) {
        guardedSpread(scope, copy, value, source, last, own);
        return;
      }
      sources.push(data);
    }
    return { sources, own };
  }

  // Only allocate a composite when a key survives from an earlier record.
  // Walk backwards so the most recent declaration of each key wins.
  function spreadOverlay(
    name: SyntaxNode,
    sources: PrivateSource[],
    final: Map<string, SyntaxNode>,
    own?: Map<string, SyntaxNode>,
  ) {
    let entries = final;
    for (let i = sources.length - 1; i >= 0; i--) {
      for (const [key, field] of sources[i].entries) {
        const pair = own?.get(key);
        // A later spread can replace an earlier explicit key. Keep the read
        // of its initializer, but discard the displaced registration.
        if (pair && pair.startIndex < sources[i].at) {
          registerField(pair, null, registrations);
          spreadOwners ??= new Map();
          const range = nodeToCapture('@reference.value-ref', name).range;
          spreadOwners.set(literalValueKey(range, key), sources[i].root);
          own?.delete(key);
        } else if (entries.has(key)) continue;
        if (entries === final) entries = new Map(final);
        entries.set(key, field);
      }
    }
    return entries;
  }

  // A write changes only the copy. Preserve the source map for other readers.
  function retainedSpreadFields(
    entries: Map<string, SyntaxNode>,
    writes?: MemberWrites,
    isolate = false,
  ) {
    if (!writes) return isolate ? new Map(entries) : entries;
    if (writes.has(undefined)) return;
    const kept = new Map<string, SyntaxNode>();
    for (const [key, field] of entries) if (!writes.has(key)) kept.set(key, field);
    return kept;
  }

  // Calls to copied methods can interleave with ordinary assignments.
  // Reuse the private receiver's ordered write history in that case.
  function copySpreadFields(
    scope: Scope,
    value: SyntaxNode,
    sources: PrivateSource[],
    entries: Map<string, SyntaxNode>,
    isolate: boolean,
    writes?: MemberWrites,
  ) {
    // Ordered writes to data fields require a block-local receiver.
    // At module scope keep unaffected fields using the write filter.
    if (
      writes &&
      (sources.some((source) => source.hasMethods) ||
        ((entries.size > 1 || copied?.has(value.id)) &&
          unannotatedLiteral(value, hasDeclaredType)?.parent?.parent?.type === 'statement_block'))
    ) {
      const output = new Map(entries);
      copyHistory(value, scope, value.startIndex).data = output;
      return output;
    }
    const output = retainedSpreadFields(entries, writes, isolate);
    fields.set(value.id, output);
    return output;
  }

  function adjacentSpread(source: PrivateSource, next: SyntaxNode | null | undefined) {
    const statement = source.statement;
    return (
      !source.change.written &&
      next?.namedChildCount === 1 &&
      statement?.namedChildCount === 1 &&
      statement.nextNamedSibling?.id === next.id
    );
  }

  // A nested function cannot run between consecutive private data
  // declarations and their spread. Defer the read if an intervening
  // initializer can execute code or any source has an explicit write.
  function pendingSpreadRead(
    scope: Scope,
    name: SyntaxNode,
    sources: PrivateSource[],
    own: Map<string, SyntaxNode> | undefined,
    output: Map<string, SyntaxNode> | undefined,
  ) {
    if (own || !output) return output;
    let next: SyntaxNode | null | undefined = name.parent?.parent;
    for (let i = sources.length - 1; i >= 0; i--) {
      const source = sources[i];
      if (!adjacentSpread(source, next) || (i > 0 && !passiveRecord(scope, source.entries, lookup)))
        return output;
      next = source.statement;
    }
  }

  // Share the origin only when a single source supplies the entire copy.
  function registerCoveredSpread(
    scope: Scope,
    name: SyntaxNode,
    value: SyntaxNode,
    writes?: MemberWrites,
    parts = spreadFields(scope, name, value),
  ) {
    const { sources = [], own } = parts ?? {};
    const last = sources.at(-1);
    if (!last) return;
    const entries = spreadOverlay(name, sources, own ?? last.entries, own);
    // Calls between declarations can change fields even without an explicit store.
    const adjacent =
      !writes &&
      entries === last.entries &&
      !last.hasMethods &&
      adjacentSpread(last, name.parent?.parent);
    const shared = adjacent && value.type === 'object';
    if (shared) registerCopy(last.root, [name], entries);
    else localRegistrations(name, own, registrations);
    const output = copySpreadFields(
      scope,
      value,
      sources,
      entries,
      entries === last.entries && !adjacent,
      writes,
    );
    if (!shared && entries !== own) {
      // An inherited value has no registration on this receiver. A missing
      // or mutable binding cannot fall back to an unrelated property.
      const inherited: MemberWrites = new Map();
      for (const key of entries.keys()) if (!own?.has(key)) inherited.set(key, 0);
      guardWrites(scope, canonicalTypeScriptName(name.text), inherited);
    }
    const pendingRead = pendingSpreadRead(scope, name, sources, own, output);
    for (const source of sources)
      registerSpreadSource(scope, value, source, pendingRead, shared && source === last);
  }

  // Resolve any intervening stores against the original receiver before
  // sharing the result with calls through the new allocation.
  function observeRetainedSpread(initial: SyntaxNode, value: SyntaxNode, read: SyntaxNode) {
    const data = namedDataFields(fields.get(initial.id));
    if (!data) return;
    const output = new Map(data);
    fields.set(value.id, output);
    rememberSnapshot(initial, { at: read.startIndex, output }, data);
  }

  // A following declaration copies the original fields before a rebinding
  // can change the source. The copy has its own receiver identity.
  function registerInitialSpread(
    scope: Scope,
    name: SyntaxNode,
    value: SyntaxNode,
    read: SyntaxNode,
  ) {
    const source = canonicalTypeScriptName(read.text);
    const change = changed.get(scope)?.get(source);
    const statement = name.parent?.parent;
    if (statement?.namedChildCount !== 1 || statement.parent?.type !== 'statement_block') return;
    if (!change?.reassigned) {
      // A stable alias keeps the original allocation after a rebinding.
      const original = change?.spreadReadsOnly && objects.get(source)?.get(scope);
      if (original && copied?.get(original.id)?.retained?.reset)
        observeRetainedSpread(original, value, read);
      return;
    }
    const retained = change.spreadReadsOnly && retainedLiteral(scope, source, value, change, read);
    if (retained) return observeRetainedSpread(retained, value, read);
    const previous = previousWriteStatement(statement);
    if (previous?.namedChildCount !== 1) return;
    const initial = previous.firstNamedChild?.childForFieldName('value');
    if (initial?.type !== 'object') return;
    const binding = unannotatedLiteral(initial, hasDeclaredType)?.childForFieldName('name');
    if (binding?.type !== 'identifier' || canonicalTypeScriptName(binding.text) !== source) return;
    const data = namedDataFields(fields.get(initial.id) ?? literalBindings(initial));
    if (data) fields.set(value.id, data);
  }

  // A spread reads data fields without publishing the original receiver.
  // Share immutable registrations only while both records are unchanged.
  function registerSpread(scope: Scope, name: SyntaxNode, value: SyntaxNode, edit?: Change) {
    const spread = firstSpreadChild(value);
    if (!spread || !unannotatedLiteral(value, hasDeclaredType)) return;
    if (edit && (!edit.memberWrites || edit.escaped)) return;
    if (value.namedChildCount !== 1)
      return registerCoveredSpread(scope, name, value, edit?.memberWrites);
    if (spread.type !== 'spread_element') return;
    const source = propertyValueNode(firstSpreadChild(spread));
    const data = privateDataSource(scope, source, 1, true);
    if (!data) {
      guardedSnapshot(scope, name, source);
      if (!edit && source?.type === 'identifier') registerInitialSpread(scope, name, value, source);
      return;
    }
    if (edit) edit.initialFields = spreadDataFields(data);
    if (edit || data.change.written || data.hasMethods)
      return registerCoveredSpread(scope, name, value, edit?.memberWrites, {
        sources: [data],
        own: undefined,
      });
    const { root, entries } = data;
    registerCopy(root, [name], entries);
    fields.set(root.id, entries);
    fields.set(
      value.id,
      adjacentSpread(data, name.parent?.parent) ? entries : spreadDataFields(data, { name, scope }),
    );
  }

  function rememberAssignedObject(scope: Scope, name: SyntaxNode, value: SyntaxNode) {
    rememberObject(canonicalTypeScriptName(name.text), scope, value);
    registrations.set(
      sourceRangeKey(nodeToCapture('@declaration.name', name).range),
      syntheticCapture('@declaration.fresh-object', value, 'const'),
    );
  }

  // A local method may return its own object without reading either argument.
  function assignedLocalResult(scope: Scope, name: SyntaxNode, value: SyntaxNode, change?: Change) {
    const result = localAssignResults?.get(value.id);
    if (!result || change?.escaped || change?.written || change?.reassigned) return false;
    rememberAssignedObject(scope, name, value);
    fields.set(value.id, result);
    const range = nodeToCapture('@reference.value-ref', name).range;
    spreadOwners ??= new Map();
    for (const [key, field] of result) {
      if (field.parent) spreadOwners.set(literalValueKey(range, key), field.parent);
    }
    return true;
  }

  // An assignment to {} reads each own data field at the call, in source
  // order. As with a spread, later writes must stay on the original object.
  function registerAssignedCopy(
    scope: Scope,
    name: SyntaxNode,
    value: SyntaxNode,
    change?: Change,
  ) {
    const args = freshAssignArguments(value);
    if (
      !args ||
      unannotatedLiteral(value, hasDeclaredType)?.parent?.parent?.type !== 'statement_block'
    )
      return;
    if (assignedLocalResult(scope, name, value, change)) return;
    if (!literals?.builtinAssign?.(scope) || (change?.escaped && !change.spreadReadsOnly))
      return guardWrites(scope, canonicalTypeScriptName(name.text), new Map([[undefined, 0]]));
    const sources: PrivateSource[] = [];
    for (const argument of args.namedChildren.slice(1)) {
      if (argument.isExtra) continue;
      const read = propertyValueNode(argument);
      const source = privateDataSource(scope, read, 1, true);
      if (!source)
        return guardWrites(scope, canonicalTypeScriptName(name.text), new Map([[undefined, 0]]));
      sources.push(source);
    }
    if (!sources.length) return;
    rememberAssignedObject(scope, name, value);
    registerCoveredSpread(scope, name, value, change?.memberWrites, { sources, own: undefined });
  }

  // Extraction can precede a write to the copy. Keep its initial fields
  // distinct from the source and resolve their values at the spread.
  function spreadDataFields(source: PrivateSource, copy?: Snapshot['copy']) {
    const output = new Map(source.entries);
    rememberSnapshot(source.root, { at: source.at, output, copy }, source.entries);
    return output;
  }

  // Object spreads and explicit fields read their sources while evaluating
  // the initializer. Resolve those reads once the write histories are ordered.
  type Snapshot = {
    at: number;
    output: Map<string, SyntaxNode>;
    from?: string;
    to?: string;
    copy?: { name: SyntaxNode; scope: Scope };
  };
  type SourceReads = {
    blockedAt: number;
    data: Map<string, SyntaxNode>;
    reads: Snapshot[];
    first?: { owner: Scope; field: SyntaxNode; call: SyntaxNode };
  };
  let snapshots: Map<number, SourceReads> | undefined;

  function rememberSnapshot(root: SyntaxNode, read: Snapshot, entries?: Map<string, SyntaxNode>) {
    snapshots ??= new Map();
    let group = snapshots.get(root.id);
    if (!group) {
      // A spread supplies fields already checked by privateDataSource.
      const data =
        entries ??
        namedDataFields(fields.get(root.id) ?? copied?.get(root.id)?.data, undefined, !!read.from);
      if (!data || !unannotatedLiteral(root, hasDeclaredType)) return;
      if (read.from && !namedDataField(data.get(read.from))) return;
      group = { blockedAt: Infinity, data, reads: [] };
      snapshots.set(root.id, group);
    }
    group.reads.push(read);
  }

  function registerMemberSnapshot(
    scope: Scope,
    name: SyntaxNode,
    value: SyntaxNode,
    entries: Map<string, SyntaxNode>,
  ) {
    for (const [to, field] of entries) {
      const read = propertyValueNode(field.childForFieldName('value') ?? undefined);
      const receiver = read?.childForFieldName('object');
      if (!read || receiver?.type !== 'identifier') continue;
      const source = canonicalTypeScriptName(receiver.text);
      const root = objects.get(source)?.get(scope);
      if (!root || root.endIndex > value.startIndex) continue;
      const key = literalMemberName(read) ?? literals?.writtenKey?.(read, scope);
      guardWrites(scope, canonicalTypeScriptName(name.text), new Map([[to, 0]]));
      const change = changed.get(scope)?.get(source);
      if (!key || change?.reassigned || (change?.escaped && !change.spreadReadsOnly)) continue;
      if (!unannotatedLiteral(value, hasDeclaredType)) continue;
      rememberSnapshot(root, { at: read.startIndex, output: entries, from: key, to });
    }
  }

  // A method call before the read can replace any sibling via this.
  function noteSnapshotCall(node: SyntaxNode, scope: Scope) {
    const member = outerParenthesizedExpression(node).parent;
    const call = literalInvocation(member);
    if (!call) return;
    const name = canonicalTypeScriptName(node.text);
    const owner = lookup(scope, name);
    const source = owner && objects.get(name)?.get(owner);
    const group = source && snapshots?.get(source.id);
    if (!group) return;
    // Receiver writes may be declared after the call. Check a single
    // local invocation once all named methods have been examined.
    if (!group.first && owner === scope && !copied?.has(source.id)) {
      const key = member && literalMemberName(member);
      const field = key && literalCallable(group.data.get(key));
      if (field) {
        group.first = { owner, field, call };
        return;
      }
    }
    group.blockedAt = Math.min(group.blockedAt, owner === scope ? node.startIndex : 0);
  }

  function snapshotFields(
    data: Map<string, SyntaxNode>,
    { at, output, from, to, copy }: Snapshot,
    blockedAt: number,
    record?: RetainedLiteral<Scope>,
  ) {
    if (copy && at >= blockedAt) {
      registrations.delete(sourceRangeKey(nodeToCapture('@declaration.name', copy.name).range));
      guardWrites(copy.scope, canonicalTypeScriptName(copy.name.text), new Map([[undefined, 0]]));
    }
    for (const key of from ? [from] : data.keys()) {
      const field = data.get(key);
      // A later spread, explicit pair or write on the copy takes precedence.
      if (!field || (!from && output.get(key)?.id !== field.id)) continue;
      const edit: PropertyChange | undefined = record && retainedChange(record, key, at);
      const stored = edit ? edit.value : field;
      if (stored && at < blockedAt) output.set(to ?? key, stored);
      else output.delete(to ?? key);
    }
  }

  function finishSnapshots(passive?: PassiveSnapshotCall<Scope>) {
    if (!snapshots) return;
    for (const [id, group] of snapshots) {
      const initial = group.first;
      if (initial && !passive?.(initial, initial.field, initial.call))
        group.blockedAt = Math.min(group.blockedAt, initial.call.startIndex);
      const copy = copied?.get(id);
      const data = group.data;
      const blockedAt =
        copy?.nested || (copy?.writes && !copy.retained)
          ? 0
          : Math.min(group.blockedAt, copy?.blockedAt ?? Infinity);
      for (const read of group.reads) snapshotFields(data, read, blockedAt, copy?.retained);
    }
  }

  function registerSnapshot(
    scope: Scope,
    name: SyntaxNode,
    value: SyntaxNode,
    entries?: Map<string, SyntaxNode>,
    change?: Change,
  ) {
    privateFields(value, scope, entries, change);
    if (!entries) return registerSpread(scope, name, value, change);
    if (!change && objects.size > 1) registerMemberSnapshot(scope, name, value, entries);
  }

  function registerSpreadSource(
    scope: Scope,
    value: SyntaxNode,
    source: PrivateSource,
    output: Map<string, SyntaxNode> | undefined,
    shared: boolean,
  ) {
    if (source.aliases) registerCopy(source.root, source.aliases, source.entries);
    if (source.hasMethods) {
      spreadCopies ??= new Map();
      const copies = spreadCopies.get(source.root.id);
      if (copies) copies.push(value.id);
      else {
        spreadCopies.set(source.root.id, [value.id]);
        guardMethods(scope, source.name, source.entries);
      }
    }
    if (!shared) localRegistrations(source.original, source.entries, registrations);
    if (!source.change.written) fields.set(source.root.id, source.entries);
    else if (output) {
      copyHistory(source.root, scope, source.at).data = source.entries;
      // A later call through an unknown copied field can mutate its receiver.
      copyHistory(value, scope, value.startIndex);
    }
    if (output && source.entries !== output)
      rememberSnapshot(source.root, { at: source.at, output }, source.entries);
  }

  // An opaque source can override any earlier key. Explicit data fields
  // after the final spread still belong to this receiver.
  function guardedSpread(
    scope: Scope,
    name: SyntaxNode,
    value: SyntaxNode,
    source: SyntaxNode,
    last: number,
    own?: Map<string, SyntaxNode>,
  ) {
    guardedSnapshot(scope, name, source);
    if (!own || changed.get(scope)?.has(canonicalTypeScriptName(name.text))) return;
    for (const [key, field] of own) if (field.startIndex < last) own.delete(key);
    localRegistrations(name, own, registrations);
    fields.set(value.id, own);
  }

  function localSpreadSource(scope: Scope, read?: SyntaxNode) {
    if (read?.type !== 'identifier') return false;
    const source = canonicalTypeScriptName(read.text);
    const owner = lookup(scope, source);
    if (owner === undefined) return false;
    if (objects.get(source)?.has(owner)) return true;
    // An alias of an opaque receiver inherits its all-keys guard. A spread
    // of that alias must not fall back to unrelated property registrations.
    const writes = literals?.changedMethods?.get(source)?.get(owner);
    return (
      writes?.get(undefined) === 0 ||
      (changed.get(owner)?.get(source)?.reassigned && writes?.has(undefined))
    );
  }

  function guardMethodResult(scope: Scope, name: SyntaxNode, value: SyntaxNode) {
    if (!objects.size || value.type !== 'call_expression') return;
    const member = propertyValueNode(value.childForFieldName('function') ?? undefined);
    guardedSnapshot(scope, name, member?.childForFieldName('object') ?? undefined);
  }

  function guardedSnapshot(scope: Scope, name: SyntaxNode, read?: SyntaxNode) {
    if (localSpreadSource(scope, read))
      guardWrites(scope, canonicalTypeScriptName(name.text), new Map([[undefined, 0]]));
  }

  function privateFields(
    root: SyntaxNode,
    scope: Scope,
    entries: ReturnType<typeof literalBindings>,
    change?: Change,
    edit?: Change,
  ) {
    if (!change) fields.set(root.id, entries);
    else if (entries?.size && (change.written || edit?.written))
      copyHistory(root, scope, root.startIndex).data = entries;
  }

  // An unproved member can overwrite an earlier registration or run as a
  // writer. Don't fall back to same-named registrations from another object.
  function guardComputedFields(
    scope: Scope,
    name: SyntaxNode,
    value: SyntaxNode,
    entries: ReturnType<typeof literalBindings> | null,
    exposed = false,
  ) {
    if (entries) return;
    let spread: SyntaxNode | undefined;
    const ambiguous = value.namedChildren.some((field) => {
      if (field.type === 'spread_element') {
        spread = value;
        return exposed && localSpreadSource(scope, propertyValueNode(firstSpreadChild(field)));
      }
      const key = field.childForFieldName('key') ?? field.childForFieldName('name');
      return (
        key?.type === 'computed_property_name' &&
        (!exposed || !propertyName(key, literals?.filePath))
      );
    });
    if (ambiguous)
      guardWrites(scope, canonicalTypeScriptName(name.text), new Map([[undefined, 0]]), value);
    return spread;
  }

  function stableLocalObject(value: SyntaxNode, kind: string, change: Change | undefined) {
    if (change?.reassigned) return false;
    // Passing an object can change its members without rebinding the local.
    // Keep the allocation so the same escape checks apply as for const.
    if (change?.escapeCount) change.initial = value;
    const block = unannotatedLiteral(value, hasDeclaredType)?.parent?.parent;
    if (block?.type !== 'statement_block') return false;
    // A hoisted var can be visible outside the block where it is initialized.
    const parent = block.parent;
    return (
      kind === 'let' ||
      parent?.type === 'arrow_function' ||
      !!parent?.childForFieldName('parameters')
    );
  }

  function recordObject(
    node: SyntaxNode,
    scope: Scope,
    name: SyntaxNode,
    value: SyntaxNode,
    kind: string,
    change: Change | undefined,
  ) {
    const mutable = kind !== 'const' && !stableLocalObject(value, kind, change);
    if (mutable && kind === 'var') return;
    if (!mutable) rememberObject(canonicalTypeScriptName(name.text), scope, value);
    if (
      !mutable &&
      change?.read &&
      literals?.returned &&
      node.parent?.parent?.type !== 'export_statement'
    )
      passedLiteral(literals.returned, change.read, value);
    const exposed =
      (change?.escaped && !change.installed) ||
      (!mutable && change?.reassigned) ||
      node.parent?.parent?.type === 'export_statement';
    const entries =
      !exposed || change?.memberWrites ? literalBindings(value, literals?.filePath) : undefined;
    if (change?.memberWrites)
      guardWrites(
        scope,
        canonicalTypeScriptName(name.text),
        overwrittenMembers(change.memberWrites, entries),
        value,
      );
    guardComputedFields(scope, name, value, entries, exposed);
    if (exposed) return;
    // A property write invalidates a literal's saved values, but the same
    // private receiver still owns its initial registrations.
    if (!mutable) registerSnapshot(scope, name, value, entries, change);
    const methods = localRegistrations(
      name,
      entries,
      registrations,
      !moduleLiteralDeclaration(value),
    );
    guardWrites(scope, canonicalTypeScriptName(name.text), methods);
    if (change?.replacements)
      for (const replacement of change.replacements)
        localRegistrations(name, replacement, registrations);
  }

  function guardWrites(
    scope: Scope,
    copy: string,
    keys?: MemberWrites,
    literal?: SyntaxNode,
    local = true,
  ) {
    if (!keys?.size || !literals) return;
    if (literal && receiverFacts) recordModuleWrites(literal, keys, receiverFacts);
    literals.changedMethods ??= new Map();
    const owners = literals.changedMethods.get(copy) ?? new Map<Scope, MemberWrites>();
    const previous = owners.get(scope);
    if (previous || !local) {
      // A later spread still needs the source's actual writes. Synthetic
      // method guards must not become assignments on the original receiver.
      const times: MemberWrites =
        previous && previous !== changed.get(scope)?.get(copy)?.memberWrites
          ? previous
          : new Map(previous);
      for (const [key, write] of keys) noteMemberWrite(times, key, write, local);
      owners.set(scope, times);
    } else owners.set(scope, keys);
    literals.changedMethods.set(copy, owners);
  }

  // A write through either name can replace the method. Keep assignments to
  // that receiver eligible without accepting unrelated field registrations.
  function guardMethods(
    scope: Scope,
    copy: string,
    entries: Map<string, SyntaxNode>,
    writes?: MemberWrites,
    source?: SyntaxNode,
  ) {
    if (source && moduleLiteralDeclaration(source)) return;
    const keys: MemberWrites = new Map();
    for (const [name, member] of entries) {
      const value = literalCallable(member);
      const write = writes?.get(name);
      if (value && (value.type === 'method_definition' || callableKinds.has(value.type)))
        keys.set(name, 0);
      else if (
        write !== undefined &&
        member.childForFieldName('key')?.type === 'computed_property_name'
      )
        keys.set(name, write);
    }
    guardWrites(scope, copy, keys);
  }

  function registerCopy(
    literal: SyntaxNode,
    copies: readonly SyntaxNode[],
    entries: Map<string, SyntaxNode>,
  ) {
    const owner = outerParenthesizedExpression(literal).parent?.childForFieldName('name');
    if (!owner || owner.parent?.parent?.parent?.type === 'export_statement') return;
    const history = copied?.get(literal.id);
    if (history)
      for (const member of entries.values())
        if (member.type === 'method_definition' && !literalCallable(member)) history.blockedAt = 0;
    const before = registrations.size;
    localRegistrations(owner, entries, registrations);
    if (before === registrations.size) return;
    const origin = syntheticCapture('@declaration.property-owner-origin', owner, '');
    registrations.set(sourceRangeKey(origin.range), origin);
    for (const copy of copies)
      registrations.set(sourceRangeKey(nodeToCapture('@declaration.name', copy).range), origin);
  }

  // Each stable initializer consumes one escape of its source. Only join
  // the names after every escape in the group has a private destination.
  let pending:
    | Map<
        number,
        {
          remaining: number;
          names: SyntaxNode[];
          data?: Map<string, SyntaxNode>;
          spreadWrites?: MemberWrites | false;
        }
      >
    | undefined;
  function joinCopies(
    scope: Scope,
    history: LiteralCopy<Scope>,
    name: SyntaxNode,
    source: Change,
    copy?: Change,
    spread?: SyntaxNode,
  ) {
    const { literal, owner } = history;
    pending ??= new Map();
    let group = pending.get(literal.id);
    if (!group) {
      group = { remaining: source.escapeCount, names: [] };
      pending.set(literal.id, group);
    }
    group.names.push(name);
    if (spread) {
      const declaration = name.parent?.parent;
      const stable =
        declaration?.firstChild?.type === 'const' &&
        declaration.parent?.type === 'statement_block' &&
        !copy?.installed &&
        !copy?.reassigned &&
        (scope === owner || (literals && literals.bodyOf(scope) === literals.bodyOf(owner)));
      group.spreadWrites = stable
        ? (group.spreadWrites ?? source.memberWrites ?? copy?.memberWrites)
        : false;
    }
    group.remaining += (copy?.installed ? 0 : (copy?.escapeCount ?? 0)) - 1;
    if (group.remaining !== 0) return;
    const methods = literalBindings(literal);
    if (!methods) {
      if (group.spreadWrites) registerAliasSpread(history, group.spreadWrites);
      return;
    }
    registerCopy(literal, group.names, methods);
    if (unannotatedLiteral(literal, hasDeclaredType)?.parent?.parent?.type === 'statement_block')
      group.data = namedDataFields(methods) ?? undefined;
  }

  // Null marks a group that still needs the rest of its aliases.
  function copyFields(literal: SyntaxNode, at: number, change: Change, edit?: Change) {
    if (edit?.escaped || pending?.has(literal.id) || change.escapeCount > 1) return null;
    if (change.soleEscape === at) return literalBindings(literal);
  }

  function copyHistory(literal: SyntaxNode, owner: Scope, at: number) {
    copied ??= new Map();
    let history = copied.get(literal.id);
    if (!history) {
      history = { owner, literal, initializers: new Set(), blockedAt: Infinity };
      copied.set(literal.id, history);
    }
    history.initializers.add(at);
    return history;
  }

  function retainedWriteKey(member: SyntaxNode, event: AliasWrite<Scope>) {
    if (!event.activated) {
      const source = callableSource(member, false, literals?.indexedWriteKey);
      if (source) return source.receiver === event.name ? source.key : undefined;
      if (
        member.childForFieldName('object')?.type !== 'parenthesized_expression' &&
        !assignmentPattern(event.write?.childForFieldName('left'))
      )
        return;
    }
    // A nested write cannot be published as an unconditional indexed
    // assignment. At its sole invocation the receiver is already known.
    const receiver = event.read && outerParenthesizedExpression(event.read);
    if (!receiver || member.childForFieldName('object')?.id !== receiver.id) return;
    return literalMemberName(member) ?? literals?.writtenKey?.(member, event.scope);
  }

  function retainedWrite(alias: SyntaxNode, event: AliasWrite<Scope>, owner: Scope) {
    const { write, name, activated } = event;
    // assignStore has checked both the key and the named callback.
    if (activated && write?.type === 'pair')
      return { key: literalKey(write), value: literalCallable(write), name, write, at: event.at };
    if (write?.type !== 'assignment_expression') return;
    if (!activated && write.startIndex < alias.endIndex) return;
    const assignment = callableAssignment(write);
    if (!assignment) return;
    const memberKey = retainedWriteKey(assignment.left, event);
    if (!memberKey) return;
    const value = literals?.storedCallback?.(assignment.right, event.scope) ?? assignment.right;
    if (
      !activated &&
      !directAssignment(write, alias) &&
      !guardedPropertyAssignment(write, alias, name, memberKey, value)
    )
      return;
    if (activated) {
      const key = canonicalTypeScriptName(value.text);
      const binding = lookup(owner, key);
      if (
        !binding ||
        key === 'arguments' ||
        lookup(event.scope, key) !== binding ||
        changed.get(binding)?.get(key)?.reassigned
      )
        return;
    }
    return { key: memberKey, value, name, write, at: activated ? event.at : write.endIndex };
  }

  function callbackId(id: number, key: string | undefined, scope: Scope, edit?: PropertyChange) {
    if (key === undefined) return;
    const value = edit ? edit.value : literalCallable(fields.get(id)?.get(key));
    if (!value || (value.type !== 'identifier' && value.type !== 'shorthand_property_identifier'))
      return;
    const fn = literals?.stableBinding?.(value, scope)?.value;
    if (fn && (fn.type === 'function_declaration' || callableKinds.has(fn.type))) return fn.id;
  }

  // Replacing a callback's own bind changes a later extraction through
  // every alias, without replacing the callable property itself.
  function recordMemberBind(
    copy: LiteralCopy<Scope>,
    event: AliasWrite<Scope>,
    record: RetainedLiteral<Scope>,
  ) {
    if (!allowBind) return;
    const read = event.read && outerParenthesizedExpression(event.read).parent;
    if (!read) return;
    const member = outerParenthesizedExpression(read);
    const assigned = member.parent;
    if (assigned?.childForFieldName('object')?.id !== member.id) return;
    const key = literalMemberName(assigned) ?? literals?.writtenKey?.(assigned, event.scope);
    if (key && key !== 'bind') return;
    const id = copy.literal.id;
    overriddenBind ??= new Map();
    const prior = overriddenBind.get(id);
    const at = event.scope === copy.owner ? event.at : 0;
    if (prior || !at || record.uncertain) {
      overriddenBind.set(id, { at: Math.min(prior?.at ?? Infinity, at) });
      return;
    }
    const field = literalMemberName(read) ?? literals?.writtenKey?.(read, event.scope);
    const edit = field === undefined ? undefined : record.mutations?.get(field)?.at(-1);
    overriddenBind.set(id, { at, callback: callbackId(id, field, copy.owner, edit) });
  }

  function addRetainedWrite(record: RetainedLiteral<Scope>, edit: AssignedField, activated?: true) {
    if (activated) {
      record.activatedKeys ??= new Set();
      record.activatedKeys.add(edit.key);
    }
    record.mutations ??= new Map();
    const edits = record.mutations.get(edit.key);
    if (edits) edits.push(edit);
    else record.mutations.set(edit.key, [edit]);
  }

  function orderedMemberWrite(
    copy: LiteralCopy<Scope>,
    alias: SyntaxNode,
    event: AliasWrite<Scope>,
  ) {
    if (!event.write || !literals || literals.bodyOf(copy.owner) !== literals.bodyOf(event.scope))
      return false;
    const path = expressionBranch(event.write);
    return !!path && path.statement.parent?.id === alias.parent?.parent?.id;
  }

  function fixedCallback(value: SyntaxNode | null | undefined, scope: Scope) {
    if (value?.type !== 'identifier' && value?.type !== 'shorthand_property_identifier') return;
    const binding = literals?.stableBinding?.(value, scope);
    const fn = binding?.value;
    if (!fn || changed.get(binding.owner)?.get(binding.name)?.reassigned) return;
    if (fn.type === 'function_declaration' || callableKinds.has(fn.type)) return fn;
  }

  function inertCallback(fn: SyntaxNode) {
    if (!simpleLiteralParameters(fn)) return false;
    if (fn.childForFieldName('body')?.namedChildCount === 0) return true;
    const result = singleReturnExpression(fn);
    return !!result && ['number', 'string', 'true', 'false', 'null'].includes(result.type);
  }

  function guardedTransfer(event: AliasWrite<Scope>, owner: Scope) {
    if (event.activated || !event.write) return;
    const path = conditionalMemberStore(event.write);
    if (
      path &&
      literals?.stableParameterGuard?.(owner, path.guard) &&
      literals.bodyOf(event.scope) === literals.bodyOf(owner)
    )
      return path;
  }

  function memberTransfer(event: AliasWrite<Scope>, owner: Scope, alias: SyntaxNode) {
    if (event.write?.type !== 'assignment_expression') return;
    const right = event.write.childForFieldName('right');
    const guarded = guardedTransfer(event, owner);
    // A plain field copy reads the source at the assignment. Only a
    // statement in the declaration's block is unconditional here.
    const local = !guarded && event.scope === owner;
    if (local && (event.write.startIndex < alias.endIndex || !directAssignment(event.write, alias)))
      return;
    // A saved callback reads its source once, at the declarator. The
    // assignment may run after a later mutation of that source object.
    const saved =
      (event.activated || guarded) && right?.type === 'identifier'
        ? literals?.stableBinding?.(right, event.scope)
        : undefined;
    const read = saved && saved.owner === owner ? saved.value : undefined;
    const value = read ?? right;
    const source = value && callableSource(value, false);
    const direct =
      right?.type === 'identifier' &&
      !event.activated &&
      (guarded?.loop || (event.scope !== owner && firstClosureRead(event, owner) === Infinity));
    if (!source?.key && !direct) return;
    const left = event.write.childForFieldName('left');
    if (!left || left.childForFieldName('object')?.id !== event.read?.id) return;
    const key = retainedWriteKey(left, event) ?? literals?.writtenKey?.(left, event.scope);
    if (key)
      return { key, source: source?.receiver, from: source?.key, read, guarded, right, local };
  }

  // Any call through another name for the same receiver can mutate it
  // through this. A nested call has no ordering in the enclosing block.
  let firstReceiverCalls: Map<number, number> | undefined;
  function firstReceiverCall(id: number) {
    if (firstReceiverCalls) return firstReceiverCalls.get(id) ?? Infinity;
    firstReceiverCalls = new Map();
    for (const use of literals?.uses ?? []) {
      if (!('scope' in use)) continue;
      const call = literalInvocation(outerParenthesizedExpression(use.node).parent);
      if (!call) continue;
      const name = canonicalTypeScriptName(use.node.text);
      const owner = lookup(use.scope, name);
      const root = owner && objects.get(name)?.get(owner);
      if (!root) continue;
      const at = owner === use.scope ? call.startIndex : 0;
      firstReceiverCalls.set(root.id, Math.min(firstReceiverCalls.get(root.id) ?? Infinity, at));
    }
    return firstReceiverCalls.get(id) ?? Infinity;
  }

  function savedMemberValue(
    owner: Scope,
    event: AliasWrite<Scope>,
    { source, from, read, guarded, right, local }: NonNullable<ReturnType<typeof memberTransfer>>,
    pending: ReadonlyMap<number, unknown>,
  ) {
    if (
      (!event.activated && !guarded && !local) ||
      !literals?.uses ||
      literals.returned?.dynamicScopes
    )
      return;
    if (!source || !from) {
      if (
        right &&
        fixedCallback(right, owner) &&
        lookup(event.scope, right.text) === lookup(owner, right.text)
      )
        return right;
      return;
    }
    if (lookup(read ? owner : event.scope, source) !== owner) return;
    const root = objects.get(source)?.get(owner);
    const at = read?.startIndex ?? event.at;
    if (!root || root.endIndex >= at || pending.has(root.id)) return;
    const copy = copied?.get(root.id);
    const field = fields.get(root.id)?.get(from);
    if (
      !namedDataField(field) ||
      copy?.nested ||
      copy?.retained?.source ||
      (copy?.blockedAt ?? Infinity) <= at ||
      firstReceiverCall(root.id) <= at ||
      unannotatedLiteral(root, hasDeclaredType)?.parent?.firstChild?.type !== 'const'
    )
      return;
    const edit: PropertyChange | undefined =
      copy?.retained && retainedChange(copy.retained, from, at);
    const value = edit ? edit.value : literalCallable(field);
    if (fixedCallback(value, owner)) return value;
  }

  function firstClosureRead(event: AliasWrite<Scope>, owner: Scope) {
    return literals?.firstLiteralRead?.(literals.bodyOf(event.scope), literals.bodyOf(owner)) ?? 0;
  }

  function saveTransferredField(
    copy: LiteralCopy<Scope>,
    record: RetainedLiteral<Scope>,
    event: AliasWrite<Scope>,
    pending: ReadonlyMap<number, unknown>,
  ) {
    const transfer = memberTransfer(event, copy.owner, record.alias);
    if (!transfer || !fields.get(copy.literal.id)?.has(transfer.key)) return false;
    const { key, guarded } = transfer;
    if (guarded && guarded.parent?.id !== record.alias.parent?.parent?.id) return false;
    const value = savedMemberValue(copy.owner, event, transfer, pending);
    if (!value && transfer.local) return false;
    if (value && !guarded) {
      addRetainedWrite(record, { key, value, at: event.at, write: event.write }, true);
      return true;
    }
    // A possible transfer invalidates the prior value only once the helper
    // can run. Keep earlier reads and later unconditional writes independent.
    record.activatedKeys ??= new Set();
    record.activatedKeys.add(key);
    record.uncertain ??= new Map();
    const at = event.activated || guarded ? event.at : firstClosureRead(event, copy.owner);
    const prior = record.mutations?.get(key)?.at(-1);
    const alternative = value && guarded && prior && fixedCallback(prior.value, copy.owner);
    const selected = alternative && fixedCallback(value, copy.owner);
    if (prior) prior.invalidatedAt ??= at;
    if (alternative && selected && inertCallback(alternative) && inertCallback(selected)) {
      noteMemberWrite(record.uncertain, key, {
        at,
        from: at,
        until: Infinity,
        inline: false,
        alternatives: [alternative, selected],
      });
    } else noteMemberWrite(record.uncertain, key, at);
    return true;
  }

  function recordUncertainWrite(
    copy: LiteralCopy<Scope>,
    event: AliasWrite<Scope>,
    record: RetainedLiteral<Scope>,
  ) {
    recordMemberBind(copy, event, record);
    const local = event.scope === copy.owner;
    // A write inside a local closure cannot affect the transfer before
    // the first possible read of that closure. Keep later calls guarded.
    if (record.reset?.retained?.transfers) {
      const at = local ? event.at : firstClosureRead(event, copy.owner);
      record.earliestWrite = Math.min(record.earliestWrite ?? Infinity, at);
    }
    // A branch can introduce a lexical scope without deferring its writes.
    // Preserve reads that precede the guard.
    record.uncertain = memberWriteTimes(
      event,
      local || orderedMemberWrite(copy, record.alias, event),
      record.uncertain,
      literals?.writtenKey,
      record,
    );
  }

  function copiesOwnField(copy: LiteralCopy<Scope>, event: AliasWrite<Scope>) {
    const { write, scope } = event;
    if (scope !== copy.owner || write?.type !== 'assignment_expression' || copy.retained?.reset)
      return false;
    const right = write.childForFieldName('right');
    const read = right && callableSource(right, false);
    if (!read?.key || objects.get(read.receiver)?.get(scope)?.id !== copy.literal.id) return false;
    const left = write.childForFieldName('left');
    return (
      !!left &&
      retainedWriteKey(left, event) === read.key &&
      namedDataField(fields.get(copy.literal.id)?.get(read.key))
    );
  }

  function updateRetainedWrites(
    copy: LiteralCopy<Scope>,
    record: RetainedLiteral<Scope>,
    pending?: ReadonlyMap<number, unknown>,
  ) {
    if (!copy.writes) return;
    const setter = captured?.get(copy.literal.id);
    for (const event of copy.writes) {
      if (event.read?.id === setter?.node.id) continue;
      if (record.activatedKeys && copiesOwnField(copy, event)) continue;
      if (pending && saveTransferredField(copy, record, event, pending)) continue;
      record.patternWrite ||= assignmentPattern(event.write?.childForFieldName('left'));
      const local = event.scope === copy.owner;
      const edit = (local || event.activated) && retainedWrite(record.alias, event, copy.owner);
      if (
        edit &&
        (fields.get(copy.literal.id)?.has(edit.key) ||
          (copy.spreadAlias && edit.key !== '__proto__'))
      ) {
        addRetainedWrite(record, edit, event.activated);
        continue;
      }
      recordUncertainWrite(copy, event, record);
    }
  }

  function storesBesideMethods(entries: Map<string, SyntaxNode>, writes: AliasWrite<Scope>[]) {
    if (namedDataFields(entries)) return true;
    for (const field of entries.values()) {
      if (namedDataField(field)) continue;
      if (field.type !== 'method_definition' || !literalCallable(field)) return false;
    }
    for (const event of writes) {
      const left = event.write?.childForFieldName('left');
      const key = left && retainedWriteKey(left, event);
      const target = key && entries.get(key);
      if (!target || !namedDataField(target)) return false;
    }
    return true;
  }

  let captured: Map<number, CapturedWriter<Scope>> | undefined;

  // A named setter can also be called directly. Order its store at a
  // member call only when this private field is the only use of the function.
  function installedLiteralWriter(
    copy: LiteralCopy<Scope>,
    scope: Scope,
    method: SyntaxNode,
    field: SyntaxNode | undefined,
    key: string,
  ) {
    if (method.type === 'method_definition')
      return method.parent?.id === copy.literal.id && field?.id === method.id;
    if (
      !literals ||
      method.type !== 'function_declaration' ||
      field?.type !== 'shorthand_property_identifier'
    )
      return false;
    if (
      copy.writes &&
      copy.writes.length > 1 &&
      copy.writes.some((event) => {
        const left = event.write?.childForFieldName('left');
        return !left || retainedWriteKey(left, event) !== key;
      })
    )
      return false;
    const binding = literals.stableBinding?.(field, copy.owner);
    const reads = literals.argumentReads?.(literals.bodyOf(scope), literals.bodyOf(copy.owner));
    return (
      binding?.value?.id === method.id &&
      binding.owner === copy.owner &&
      !changed.get(binding.owner)?.get(binding.name)?.reassigned &&
      reads?.length === 1 &&
      reads[0].id === field.id
    );
  }

  // Consecutive writes to a private data key leave only the last value.
  // Every statement must be an ordinary store. A call, branch or computed
  // lookup between stores could observe an earlier value.
  function storeValue(event: AliasWrite<Scope>, statement: SyntaxNode, name: string) {
    const { write, read } = event;
    if (
      write?.type !== 'assignment_expression' ||
      statement.type !== 'expression_statement' ||
      statement.firstNamedChild?.id !== write.id ||
      event.name !== name
    )
      return;
    const member = write.childForFieldName('left');
    if (!member || !read || member.childForFieldName('object')?.id !== read.id) return;
    if (member.type === 'member_expression' || member.childForFieldName('index')?.type === 'string')
      return write.childForFieldName('right');
  }

  function lastStore(
    writes: readonly AliasWrite<Scope>[],
    method: SyntaxNode,
    receiver: SyntaxNode,
  ) {
    if (
      !literals?.omitRegistration ||
      method.type !== 'function_declaration' ||
      !simpleLiteralParameters(method)
    )
      return;
    const name = canonicalTypeScriptName(receiver.text);
    let statement = method.childForFieldName('body')?.firstNamedChild;
    if (statement?.isExtra) statement = nextStatement(statement);
    let value: SyntaxNode | null | undefined;
    for (const event of writes) {
      if (!statement) return;
      value = storeValue(event, statement, name);
      if (value?.type !== 'identifier') return;
      statement = nextStatement(statement);
    }
    if (!statement && value) return { receiver, replacement: { method, value } };
  }

  function nestedSetter(copy: LiteralCopy<Scope>, writes: readonly AliasWrite<Scope>[]) {
    let setter: AliasWrite<Scope> | undefined;
    let multiple = false;
    for (const event of writes) {
      if (event.scope === copy.owner) continue;
      if (literals && literals.bodyOf(event.scope) === literals.bodyOf(copy.owner)) continue;
      if (event.activated) return;
      multiple ||= !!setter;
      setter = event;
    }
    if (!setter?.read) return;
    const method = setter.write?.parent?.parent?.parent;
    if (!method) return;
    const series = multiple ? lastStore(writes, method, setter.read) : undefined;
    if (multiple && !series) return;
    const use = { receiver: copy.literal.id, method, node: setter.read, atScope: setter.scope };
    return { setter, use, series };
  }

  // A method can refer to its private const by name. Its assignment runs
  // when the method is invoked, not at the location of its definition.
  function captureLiteralWriter(copy: LiteralCopy<Scope>, entries: Map<string, SyntaxNode>) {
    if (!copy.nested || !copy.writes) return;
    const nested = nestedSetter(copy, copy.writes);
    if (!nested) return;
    const { setter, use, series } = nested;
    const effect = writtenMethod(use, literals?.writtenKey, series);
    if (
      !effect?.replacement ||
      !effect.key ||
      !installedLiteralWriter(
        copy,
        use.atScope,
        use.method,
        entries.get(effect.name),
        effect.key,
      ) ||
      !literalCallable(entries.get(effect.key))
    )
      return;
    // The installed function and all writes now share one private data key.
    if (series) {
      for (const event of copy.writes)
        if (event !== setter && event.write) literals?.omitRegistration?.(event.write);
      copy.writes = [setter];
    }
    return { ...use, effect, key: effect.key, name: effect.name };
  }

  function retainWrittenData(copy: LiteralCopy<Scope>, data?: Map<string, SyntaxNode>) {
    if (copy.retained || !copy.writes || fields.has(copy.literal.id)) return;
    const entries = data ?? copy.data;
    copy.data = undefined;
    if (copy.blockedAt !== Infinity || !entries || (!entries.size && !copy.spreadAlias)) return;
    const alias = unannotatedLiteral(copy.literal, hasDeclaredType);
    const receiver = alias?.childForFieldName('name');
    if (receiver?.type !== 'identifier' || alias?.parent?.parent?.type !== 'statement_block')
      return;
    const setter = captureLiteralWriter(copy, entries);
    if ((!setter || copy.writes.length > 1) && !storesBesideMethods(entries, copy.writes)) return;
    if (setter) {
      captured ??= new Map();
      captured.set(copy.literal.id, setter);
      copy.nested = false;
    }
    fields.set(copy.literal.id, entries);
    copy.retained = { alias };
  }

  function finishCopies(copies: Map<number, LiteralCopy<Scope>>) {
    const delayed = new Map<number, { copy: LiteralCopy<Scope>; record: RetainedLiteral<Scope> }>();
    for (const copy of copies.values()) {
      // Only the completed group proves that every alias keeps this receiver
      // private. All of its names then see the same method installations.
      const data = pending?.get(copy.literal.id)?.data;
      if (data && !copy.retained && !copy.writes && copy.blockedAt === Infinity)
        fields.set(copy.literal.id, data);
      retainWrittenData(copy, data);
      copy.writes?.sort((a, b) => a.at - b.at);
      const record = copy.retained;
      if (record && copy.writes?.some((event) => memberTransfer(event, copy.owner, record.alias))) {
        delayed.set(copy.literal.id, { copy, record });
      } else if (copy.retained) updateRetainedWrites(copy, copy.retained);
      else if (literals?.returned && copy.read && !copy.writes)
        passedLiteral(literals.returned, copy.read, copy.literal);
    }
    // Read independent histories only after every source has been indexed.
    // Cyclic and chained transfers lack a complete source history here.
    for (const { copy, record } of delayed.values()) updateRetainedWrites(copy, record, delayed);
  }

  // Reassigning the source leaves its private copy on the old allocation.
  // Only an ordered local initializer can establish both identities.
  function retainedLiteral(
    scope: Scope,
    source: string,
    value: SyntaxNode,
    change: Change,
    read?: SyntaxNode,
  ) {
    const info = literals?.originalLiteral?.(scope, source, value);
    if (!info) return;
    const { initial, reset } = info;
    // A spread carries the original object's prior field stores. A direct
    // alias cannot observe a store through its own name before it exists.
    const alias = unannotatedLiteral(read ? initial : value, hasDeclaredType);
    const at = (read ?? value).startIndex;
    if (alias?.parent?.parent?.type !== 'statement_block') return;
    const existing = copied?.get(initial.id);
    if (existing?.retained) {
      existing.initializers.add(at);
      return initial;
    }
    const original = unannotatedLiteral(initial, hasDeclaredType)?.childForFieldName('name');
    if (!original) return;
    const entries = namedDataFields(literalBindings(initial), undefined, true);
    const fresh: RetainedLiteral<Scope> = { source, alias };
    const replacement = namedDataFields(change.replacements?.[0], fresh);
    if (!entries?.size || replacement === undefined) return;
    // A closure may retain the old allocation across this rebinding.
    transfers = true;
    localRegistrations(original, entries, registrations);
    if (replacement) localRegistrations(original, replacement, registrations);
    rememberObject(source, scope, initial);
    fields.set(initial.id, entries);
    fields.set(reset.id, replacement ?? new Map());
    const first = copyHistory(initial, scope, at);
    const second = copyHistory(reset, scope, at);
    // The copy keeps its original receiver even if the new value has a
    // getter or another field whose callback cannot be established.
    if (!replacement) second.blockedAt = 0;
    first.retained ??= { source, alias, reset: second };
    second.retained ??= fresh;
    return initial;
  }

  // Any write in a closed alias group requires the allocation's ordered
  // history. Read spread sources in the original declaration scope.
  function registerAliasSpread(history: LiteralCopy<Scope>, writes?: MemberWrites) {
    const { literal, owner } = history;
    const initial = unannotatedLiteral(literal, hasDeclaredType)?.childForFieldName('name');
    if (initial?.type !== 'identifier' || initial.parent?.parent?.firstChild?.type !== 'const')
      return;
    if (!writes) return registerSpread(owner, initial, literal);
    registerCoveredSpread(owner, initial, literal, writes);
    history.spreadAlias = true;
    history.data ??= initialSpreadFields(literal, literalBindings);
    // A spread copies values into ordinary properties, including the
    // result of an opaque getter. Later direct stores can still be ordered.
    if (literal.namedChildCount === 1 && literal.firstNamedChild?.type === 'spread_element')
      history.data ??= new Map();
  }

  function guardedAliasSpread(
    scope: Scope,
    name: SyntaxNode,
    history: LiteralCopy<Scope> | undefined,
    value: SyntaxNode,
    change: Change,
    exposed: boolean,
    alias?: Change,
  ) {
    if (!history) return;
    guardedSnapshot(scope, name, value);
    if (exposed || scope !== history.owner || change.soleEscape !== value.startIndex) return;
    if (
      alias &&
      (alias.reassigned ||
        alias.installed ||
        !alias.memberWrites ||
        name.parent?.parent?.parent?.type !== 'statement_block')
    )
      return;
    const writes = change.memberWrites ?? alias?.memberWrites;
    if (writes || !change.written) registerAliasSpread(history, writes);
  }

  function recordRetainedAlias(
    scope: Scope,
    name: SyntaxNode,
    copy: string,
    source: string,
    value: SyntaxNode,
    change: Change,
    edit?: Change,
  ) {
    const initial = !edit?.reassigned && retainedLiteral(scope, source, value, change);
    if (!initial) return guardedSnapshot(scope, name, value);
    rememberObject(copy, scope, initial);
    return true;
  }

  function recordLiteralCopy(
    scope: Scope,
    name: SyntaxNode,
    copy: string,
    value: SyntaxNode,
    edit?: Change,
  ) {
    const source = canonicalTypeScriptName(value.text);
    const owner = lookup(scope, source);
    if (owner === undefined) return;
    const change = changed.get(owner)?.get(source);
    if (!change?.escapeCount) return;
    if (change.reassigned)
      return recordRetainedAlias(scope, name, copy, source, value, change, edit);
    const literal = objects.get(source)?.get(owner) ?? change.initial;
    if (
      literal?.type !== 'object' ||
      literal.endIndex > value.startIndex ||
      !unannotatedLiteral(literal, hasDeclaredType) ||
      !unannotatedLiteral(value, hasDeclaredType)
    )
      return;
    // A published alias retains the literal's method declarations. Its
    // property values can be replaced by code outside the module.
    const published = name.parent?.parent?.parent?.type === 'export_statement';
    const methods = copyFields(literal, value.startIndex, change, edit);
    const spread = guardComputedFields(scope, name, literal, methods, methods === null);
    if (edit?.memberWrites)
      guardWrites(
        owner,
        source,
        overwrittenMembers(edit.memberWrites, methods ?? undefined, true),
        literal,
        owner === scope,
      );
    if (published && (edit || change.written || change.soleEscape !== value.startIndex)) return;
    if (literal === change.initial) rememberObject(source, owner, literal);
    const history = copyHistory(literal, owner, value.startIndex);
    rememberObject(copy, scope, literal);
    if (methods === null) return joinCopies(scope, history, name, change, edit, spread);
    // Sharing a method declaration does not prove an escaped data value.
    if (!methods)
      return guardedAliasSpread(scope, name, spread && history, value, change, published, edit);
    if (published) history.blockedAt = 0;
    else registerCopy(literal, [name], methods);
    if (edit || change.written) {
      privateFields(literal, owner, methods, change, edit);
      guardMethods(owner, source, methods, undefined, literal);
      return guardMethods(scope, copy, methods, change.memberWrites);
    }
    keepMethods(literal.id, methods, change, published ? undefined : history);
  }

  function keepMethods(
    id: number,
    methods: Map<string, SyntaxNode>,
    change: Change,
    history?: LiteralCopy<Scope>,
  ) {
    for (const [key, field] of methods) {
      if (field.type === 'method_definition') continue;
      // Earlier extractions still see the initializer before this escape.
      change.initialFields ??= new Map();
      change.initialFields.set(key, field);
      methods.delete(key);
    }
    // Follow data reads through a single private copy for indexed
    // construction. Resolve the value where the object was created.
    if (history && change.initialFields) history.data = change.initialFields;
    else if (!methods.size) return;
    // A second copy must not discard the saved allocation's data fields.
    if (!history?.retained) fields.set(id, methods);
  }

  function recordWrapper(value: SyntaxNode, scope: Scope, node = value) {
    const method = value.childForFieldName('function');
    const member = method && callableSource(method, false);
    if (member)
      aliases.push({ node, scope, name: member.source, alias: member, wrapper: value.id });
  }

  type PrivateSource = NonNullable<ReturnType<typeof privateDataSource>>;

  function sameCallbacks(scope: Scope, first: PrivateSource, second: PrivateSource) {
    if (first.change.written || second.change.written) return;
    const smaller = first.entries.size <= second.entries.size ? first : second;
    const larger = smaller === first ? second : first;
    for (const [key, entry] of smaller.entries) {
      const a = literalCallable(entry);
      const b = literalCallable(larger.entries.get(key));
      if (!a || !b || canonicalTypeScriptName(a.text) !== canonicalTypeScriptName(b.text)) return;
      if (
        capturedValue(a, scope, lookup, changed, false) !== a ||
        capturedValue(b, scope, lookup, changed, false) !== b
      )
        return;
    }
    return smaller;
  }

  function adjacentWrite(
    scope: Scope,
    statement: SyntaxNode | null,
    sources: readonly PrivateSource[],
    selected?: SyntaxNode,
  ) {
    if (statement?.type !== 'expression_statement') return;
    const write = statement.firstNamedChild;
    if (write?.type !== 'assignment_expression') return;
    const member = write.childForFieldName('left');
    const target = write.childForFieldName('right');
    const receiver = member?.childForFieldName('object');
    const property = member?.childForFieldName('property');
    if (
      receiver?.type !== 'identifier' ||
      property?.type !== 'property_identifier' ||
      target?.type !== 'identifier' ||
      !lookup(scope, canonicalTypeScriptName(target.text))
    )
      return;
    const key = canonicalTypeScriptName(property.text);
    if (selected?.id === write.id && sources.every((source) => source.entries.has(key)))
      return { key };
    const name = canonicalTypeScriptName(receiver.text);
    const root = sources.find((source) => source.name === name);
    if (!root?.entries.has(key)) return;
    registrations.set(
      sourceRangeKey(nodeToCapture('@reference.value-ref', target).range),
      syntheticCapture('@reference.property-owner-straight', receiver, 'consecutive'),
    );
    return { key, root };
  }

  function adjacentChoiceWrites(
    scope: Scope,
    value: SyntaxNode,
    first: PrivateSource,
    second: PrivateSource,
    selected?: SyntaxNode,
  ) {
    if (!first.change.written && !second.change.written) return;
    if (
      !passiveRecord(scope, first.entries, lookup) ||
      !passiveRecord(scope, second.entries, lookup)
    )
      return;
    const a = first.statement;
    const b = second.statement;
    if (a?.namedChildCount !== 1 || b?.namedChildCount !== 1) return;
    const [earlier, later] = a.startIndex < b.startIndex ? [a, b] : [b, a];
    if (earlier.id !== later.id && earlier.nextNamedSibling?.id !== later.id) return;
    let next = later.nextNamedSibling;
    const choice = outerParenthesizedExpression(value).parent?.parent;
    if (next && choice?.id === next.id) {
      const flag = value.childForFieldName('condition');
      if (
        choice.namedChildCount !== 1 ||
        flag?.type !== 'identifier' ||
        !lookup(scope, canonicalTypeScriptName(flag.text))
      )
        return;
      next = choice.nextNamedSibling;
    }
    const sources = [first, second];
    const write = adjacentWrite(scope, next, sources, selected);
    if (!write || !next) return;
    const following = adjacentWrite(scope, next.nextNamedSibling, sources);
    // A direct write immediately after the only write through the choice
    // establishes the value of that field on its named source.
    if (!write.root && following?.key === write.key) return following.root;
  }

  function registerChoiceArm(
    source: PrivateSource,
    possible?: MemberWrites,
    restored?: PrivateSource,
  ) {
    const { original, root, change, entries } = source;
    const writes = source === restored ? undefined : possible;
    localRegistrations(original, entries, registrations);
    // A possible replacement affects execution through the original name,
    // but the declaration reference and earlier calls still belong to it.
    if (writes) change.choiceWrites = writes;
    for (const field of entries.keys()) {
      if (
        writes?.has(field) ||
        writes?.has(undefined) ||
        change.memberWrites?.has(field) ||
        change.memberWrites?.has(undefined)
      )
        entries.delete(field);
    }
    fields.set(root.id, entries);
  }

  function trackChoice(scope: Scope, copy: string, first?: PrivateSource, second?: PrivateSource) {
    choices ??= new Map();
    const sources = choices.get(scope) ?? new Map<string, ChoiceRoots>();
    sources.set(copy, first === second ? [first?.root] : [first?.root, second?.root]);
    choices.set(scope, sources);
    guardWrites(scope, copy, new Map([[undefined, 0]]));
  }

  // The same large literal can be an arm of many separate choices.
  // These entries are read-only, unlike the live registrations in fields.
  let peerFields: Map<number, ReturnType<typeof literalBindings>> | undefined;
  function peerEntries(root: SyntaxNode) {
    peerFields ??= new Map();
    if (!peerFields.has(root.id)) peerFields.set(root.id, literalBindings(root));
    return peerFields.get(root.id);
  }

  // Keep the private source even if its peer is opaque. The peer can use
  // its own declaration evidence but cannot borrow a global registration.
  function guardPeer(scope: Scope, receiver: SyntaxNode, known: PrivateSource) {
    const name = canonicalTypeScriptName(receiver.text);
    const owner = lookup(scope, name);
    if (!owner) return;
    const root = objects.get(name)?.get(owner);
    const local = root && peerEntries(root);
    const keys: MemberWrites = new Map();
    for (const key of known.entries.keys()) {
      const target = literalCallable(local?.get(key));
      if (
        !target ||
        target.type === 'identifier' ||
        target.type === 'shorthand_property_identifier'
      )
        keys.set(key, 0);
    }
    guardWrites(owner, name, keys);
  }

  // A choice of two receivers cannot give one the other's implementation.
  // Direct writes bind to the selected name. Either source can be affected.
  function registerChoice(scope: Scope, name: SyntaxNode, value: SyntaxNode, edit?: Change) {
    const copy = canonicalTypeScriptName(name.text);
    if (
      edit?.escaped ||
      !literals?.names?.has(copy) ||
      !unannotatedLiteral(value, hasDeclaredType) ||
      name.parent?.parent?.parent?.type === 'export_statement'
    )
      return;
    const left = propertyValueNode(value.childForFieldName('consequence') ?? undefined);
    const right = propertyValueNode(value.childForFieldName('alternative') ?? undefined);
    if (left?.type !== 'identifier' || right?.type !== 'identifier') return;
    const repeated = canonicalTypeScriptName(left.text) === canonicalTypeScriptName(right.text);
    const first = privateDataSource(scope, left, repeated ? 2 : 1);
    const second = repeated ? first : privateDataSource(scope, right);
    const known = first ?? second;
    if (!known) return;
    const writes = edit?.memberWrites;
    trackChoice(scope, copy, first, second);
    if (!first || !second) {
      guardPeer(scope, first ? right : left, known);
      return registerChoiceArm(known, writes);
    }
    const restored = adjacentChoiceWrites(scope, value, first, second, edit?.write);
    if (!edit) {
      const shared = sameCallbacks(scope, first, second);
      if (shared) registerCopy(shared.root, [name], shared.entries);
    }
    registerChoiceArm(first, writes, restored);
    if (first !== second) registerChoiceArm(second, writes, restored);
  }

  function retainedIndex(value: SyntaxNode, scope: Scope) {
    if (!copied) return;
    const receiver = value.childForFieldName('object');
    if (receiver?.type !== 'identifier') return;
    const initial = objects.get(canonicalTypeScriptName(receiver.text))?.get(scope);
    if (initial && copied.get(initial.id)?.retained) return literals?.writtenKey?.(value, scope);
  }

  function recordAlias(
    node: SyntaxNode,
    scope: Scope,
    name: SyntaxNode,
    value: SyntaxNode,
    change: Change | undefined,
  ) {
    if (value.type === 'ternary_expression') registerChoice(scope, name, value, change);
    const alias = callableSource(
      value,
      allowBind,
      value.type === 'subscript_expression' ? () => retainedIndex(value, scope) : undefined,
    );
    if (alias) aliases.push({ node, scope, name, alias });
    else if (literals?.wrappers?.has(value.id)) recordWrapper(value, scope, node);
    // An extracted callable can have its own bind property installed.
    if (!change || alias?.bound) return;
    const receiver =
      value.type === 'identifier' ? canonicalTypeScriptName(value.text) : alias?.receiver;
    const owner = receiver && lookup(scope, receiver);
    if (receiver && owner) {
      const literal = objects.get(receiver)?.get(owner);
      if (literal) {
        // Mutating a private copy changes the receiver's properties, not
        // the bind method of a function extracted from one of them.
        if (!alias && objects.get(canonicalTypeScriptName(name.text))?.get(scope) === literal)
          return;
        unsafeMemberBind ??= new Set();
        unsafeMemberBind.add(literal.id);
        return;
      }
      const names = unsafeBind.get(owner) ?? new Set<string>();
      names.add(receiver);
      unsafeBind.set(owner, names);
    }
  }

  function replacedLet(node: SyntaxNode, value: SyntaxNode, change?: Change) {
    if (!change?.reassigned) return false;
    if (valueAliases)
      delete valueAliases[sourceRangeKey(nodeToCapture('@type-binding.alias', node).range)];
    if (value.type === 'identifier') change.initial = value;
    return true;
  }

  function collectDeclaration(node: SyntaxNode, scope: Scope) {
    const name = node.childForFieldName('name');
    if (name?.type !== 'identifier') return;
    const kind = node.parent?.firstChild?.type;
    if (kind !== 'const' && kind !== 'let' && kind !== 'var') return;
    let value = propertyValueNode(node.childForFieldName('value') ?? undefined);
    if (!value) return;
    const local = canonicalTypeScriptName(name.text);
    const change = changed.get(scope)?.get(local);
    if (kind === 'const') value = immediateObjectResult(value) ?? value;
    guardMethodResult(scope, name, value);
    // A rebound local can supply a different allocation on each path.
    // Withhold name-only dispatch on both the source and its copies.
    if (
      kind !== 'const' &&
      change?.reassigned &&
      change.escaped &&
      (value.type === 'object' || value.type === 'call_expression')
    )
      guardWrites(scope, local, new Map([[undefined, 0]]), value);
    if (value.type === 'object') recordObject(node, scope, name, value, kind, change);
    if (kind === 'var') return;
    if (kind === 'let' && replacedLet(node, value, change)) return;
    // A preceding private read can set the first change offset. A proven
    // later source store preserves the original value for each earlier alias.
    const retained =
      value.type === 'identifier' &&
      literals?.names?.has(local) &&
      recordLiteralCopy(scope, name, local, value, change);
    if (!retained) checkValueAlias(node, scope);
    if (kind === 'const' && value.type !== 'object') {
      registerAssignedCopy(scope, name, value, change);
      recordAlias(node, scope, name, value, change);
    }
  }
  type Store = NonNullable<ReturnType<typeof methodStore>>;
  let methodResults: Map<number, MethodResult> | undefined;
  let savedCallbacks: Map<number, SyntaxNode | null> | undefined;
  type MethodCalls = {
    root: SyntaxNode;
    name: string;
    owner: Scope;
    block: SyntaxNode;
    entries: Map<string, SyntaxNode>;
    methods: Map<string, Store>;
    selected: Map<number, SyntaxNode>;
    stores: AliasWrite<Scope>[];
    blockedAt: number;
  };

  // A passive method can replace a writer. On its own, returning the
  // receiver has no effect on the callback history of the returned object.
  function needsMethodReplay(store: Store) {
    return !!store.from || (store.self && !!store.key);
  }

  function methodStores(root: SyntaxNode, entries: Map<string, SyntaxNode>) {
    const methods = new Map<string, Store>();
    let ordered = false;
    for (const [key, field] of entries) {
      if (namedDataField(field)) continue;
      if (field.type !== 'method_definition' || field.parent?.id !== root.id) return;
      const store = methodStore(field);
      if (!store) return;
      if (!store.from && store.key && !namedDataField(entries.get(store.key))) return;
      ordered ||= needsMethodReplay(store);
      methods.set(key, store);
    }
    if (!methods.size || (!ordered && !snapshots?.has(root.id))) return;
    return methods;
  }

  function privateWriters(root: SyntaxNode, name: string, owner: Scope): MethodCalls | undefined {
    if (root.type !== 'object') return;
    const declaration = unannotatedLiteral(root, hasDeclaredType);
    const block = declaration?.parent?.parent;
    if (block?.type !== 'statement_block' || declaration.parent.firstChild?.type !== 'const')
      return;
    // A private alias can split methods from data fields in keepMethods.
    // Only the ordered copy pass below checks all uses of both names.
    const data = copied?.get(root.id)?.data;
    const methodsOnly = fields.get(root.id);
    const known = methodsOnly && data ? undefined : (methodsOnly ?? data);
    const entries = known ?? literalBindings(root);
    const methods = entries && methodStores(root, entries);
    if (!methods) return;
    const edit = changed.get(owner)?.get(name);
    const unsafe =
      !known ||
      edit?.reassigned ||
      (edit?.escaped && !edit.spreadReadsOnly) ||
      (edit?.written && !stableSpreadMethods(entries, edit.memberWrites));
    return {
      root,
      name,
      owner,
      block,
      entries,
      methods,
      selected: new Map(),
      stores: [],
      blockedAt: unsafe ? 0 : Infinity,
    };
  }

  function orderMethod(group: MethodCalls, receiver: SyntaxNode, call: SyntaxNode) {
    const member = outerParenthesizedExpression(receiver).parent;
    const key = member && literalMemberName(member);
    const field = key && group.entries.get(key);
    if (!field || call.startIndex < group.root.endIndex) return false;
    const store = group.methods.get(key);
    group.selected.set(receiver.id, store?.method ?? field);
    if (!store) return true;
    if (store.self && !discardsResult(call)) return false;
    if (
      call.childForFieldName('arguments')?.namedChildCount !== 0 ||
      invocationStatement(invocationSite(call))?.parent?.id !== group.block.id
    )
      return false;
    if (!store.key) return true;
    if (store.from) {
      const next = group.methods.get(store.from);
      if (!next || !group.methods.has(store.key)) return false;
      group.methods.set(store.key, next);
    } else {
      group.stores.push({
        name: group.name,
        scope: group.owner,
        read: store.read,
        write: store.write,
        activated: true,
        at: call.endIndex,
      });
    }
    return true;
  }

  // A conditional invocation or a call from a closure prevents later
  // copies from using an earlier store.
  function writerInvocation(
    use: Extract<LiteralUse<Scope>, { scope: Scope }>,
    writers: ReadonlySet<number>,
    groups: Map<number, MethodCalls | undefined>,
  ) {
    const name = canonicalTypeScriptName(use.node.text);
    const owner = lookup(use.scope, name);
    const root = owner && objects.get(name)?.get(owner);
    if (!root || !writers.has(root.id)) return;
    const call = literalInvocation(outerParenthesizedExpression(use.node).parent);
    if (!call) return;
    if (!groups.has(root.id)) groups.set(root.id, privateWriters(root, name, owner));
    const group = groups.get(root.id);
    if (!group) return;
    if (group.owner !== use.scope) group.blockedAt = 0;
    else if (group.blockedAt === Infinity && !orderMethod(group, use.node, call))
      group.blockedAt = call.startIndex;
  }

  function recordOrderedWrites(group?: MethodCalls) {
    if (!group?.stores.length || !group.blockedAt) return;
    const history = copyHistory(group.root, group.owner, group.root.startIndex);
    history.data = group.entries;
    fields.delete(group.root.id);
    history.writes ??= [];
    for (const store of group.stores) history.writes.push(store);
  }

  // An installed method is a value at the copy site. Its lexical declaration
  // survives the copy, but its store must run against the calling receiver.
  type ReceiverStep =
    | { at: number; declaration: SyntaxNode }
    | { at: number; name: string; event: AliasWrite<Scope>; activation?: SyntaxNode }
    | { at: number; name: string; receiver: SyntaxNode; call: SyntaxNode };

  // Replay only a direct, unescaped helper containing sibling assignments.
  // The copy reads each right-hand side at the call in statement order.
  function siblingActivation(event: AliasWrite<Scope>, owner: Scope) {
    const body = event.write?.parent?.parent;
    const fn = body?.parent;
    if (
      !literals ||
      !body ||
      body.namedChildCount > 8 ||
      fn?.type !== 'function_declaration' ||
      !simpleLiteralParameters(fn)
    )
      return;
    const scope = literals.bodyOf(event.scope);
    const parent = literals.bodyOf(owner);
    const reads = literals.argumentReads?.(scope, parent);
    if (reads?.length !== 1 || reads[0].startIndex !== literals.firstLiteralRead?.(scope, parent))
      return;
    const call = reads[0].parent;
    if (
      call?.type !== 'call_expression' ||
      call.childForFieldName('function')?.id !== reads[0].id ||
      call.childForFieldName('arguments')?.namedChildCount !== 0 ||
      literals.stableBinding?.(reads[0], owner)?.value?.id !== fn.id
    )
      return;
    const member = (node: SyntaxNode | null) =>
      node?.type === 'member_expression' && callableSource(node, false)?.receiver === event.name;
    for (const statement of body.namedChildren) {
      const store = statement.firstNamedChild;
      if (
        statement.type !== 'expression_statement' ||
        store?.type !== 'assignment_expression' ||
        !member(store.childForFieldName('left')) ||
        !member(store.childForFieldName('right'))
      )
        return;
    }
    return call;
  }

  function copiedMethodCalls(groups: Map<number, MethodCalls | undefined>) {
    if (!literals?.uses || literals.returned?.moduleWrites === 'dynamic') return;
    const steps = new Map<Scope, ReceiverStep[]>();
    for (const group of groups.values()) {
      if (!group || ![...group.methods.values()].some(needsMethodReplay)) continue;
      steps.set(group.owner, []);
    }
    if (!steps.size) return;
    const capturedNames = new Map<Scope, Set<string>>();
    function observe(scope: Scope, step: Exclude<ReceiverStep, { declaration: SyntaxNode }>) {
      const owner = lookup(scope, step.name);
      const body = owner && steps.get(owner);
      if (!body || !owner) return;
      if (owner === scope || literals?.bodyOf(owner) === literals?.bodyOf(scope))
        return body.push(step);
      if ('event' in step) {
        const activation = siblingActivation(step.event, owner);
        if (activation) return body.push({ ...step, at: activation.endIndex, activation });
      }
      // A closure can run before its declaration, or after any later store.
      const names = capturedNames.get(owner) ?? new Set();
      names.add(step.name);
      capturedNames.set(owner, names);
    }
    for (const { node, scope } of declarations)
      steps.get(scope)?.push({ at: node.startIndex, declaration: node });
    for (const event of events) observe(event.scope, { at: event.at, name: event.name, event });
    for (const use of literals.uses) {
      if (!('scope' in use)) continue;
      const call = literalInvocation(outerParenthesizedExpression(use.node).parent);
      if (!call) continue;
      const name = canonicalTypeScriptName(use.node.text);
      observe(use.scope, { at: call.startIndex, name, receiver: use.node, call });
    }
    const selected = new Map<number, MethodSelection>();
    for (const [scope, body] of steps) {
      body.sort((a, b) => a.at - b.at);
      replayMethodCopies(scope, body, groups, capturedNames.get(scope), selected);
    }
    return selected.size ? selected : undefined;
  }

  function replayMethodCopies(
    scope: Scope,
    steps: ReceiverStep[],
    groups: Map<number, MethodCalls | undefined>,
    capturedNames: Set<string> | undefined,
    selected: Map<number, MethodSelection>,
  ) {
    type Receiver = {
      root: SyntaxNode;
      declaration: SyntaxNode;
      values: Map<string, SyntaxNode | null>;
      possibleWrites?: Map<string, string>;
      choices?: Map<string, MethodChoices>;
      calls: Map<number, MethodSelection>;
      writer: boolean;
      invoked: boolean;
      transferred: boolean;
      opaque: boolean;
    };
    const receivers = new Map<string, Receiver>();
    const saved = new Map<string, SyntaxNode | null>();
    const initializers = new Set<number>();

    function receiverOf(node?: SyntaxNode | null) {
      return node?.type === 'identifier'
        ? receivers.get(canonicalTypeScriptName(node.text))
        : undefined;
    }

    function readField(member: SyntaxNode, target?: Receiver) {
      const source = receiverOf(member.childForFieldName('object'));
      const key = literalMemberName(member);
      if (!source?.writer || !key) return;
      const value = source.opaque ? null : source.values.get(key);
      const method = groups.get(source.root.id)?.entries.get(key)?.type === 'method_definition';
      const transferred =
        (source.transferred && source.invoked) || method || value?.type === 'method_definition';
      if (target && source !== target && transferred) {
        source.transferred = true;
        target.transferred = true;
        target.writer = true;
      }
      return value;
    }

    function initialize(target: Receiver, entries: Map<string, SyntaxNode>) {
      for (const [key, field] of entries) {
        const rhs = field.childForFieldName('value');
        let value =
          rhs?.type === 'member_expression' ? readField(rhs, target) : literalCallable(field);
        if (value === undefined) return false;
        if (value?.type === 'identifier' || value?.type === 'shorthand_property_identifier') {
          const snapshot = saved.get(canonicalTypeScriptName(value.text));
          if (snapshot !== undefined) {
            target.transferred = true;
            value = snapshot;
          }
        }
        target.values.set(key, value);
      }
      return true;
    }

    function copySource(value: SyntaxNode) {
      if (value.type === 'object' && value.namedChildCount === 1) {
        const field = value.firstNamedChild;
        if (field?.type === 'spread_element') return field.firstNamedChild;
      }
      const args = freshAssignArguments(value);
      if (args?.namedChildCount === 2 && literals?.builtinAssign?.(scope))
        return args.lastNamedChild;
    }

    function saveFieldRead(node: SyntaxNode, key: string, value: SyntaxNode) {
      const field = readField(value);
      if (field !== undefined) saved.set(key, field);
      const source = receiverOf(value.childForFieldName('object'));
      if (!source?.writer || !source.transferred || !source.invoked || source.opaque) return;
      // A known write with an uncertain result invalidates the initializer.
      // Keep that distinct from a read the replay did not cover.
      if (field !== null && (field?.type !== 'identifier' || !fixedCallback(field, scope))) return;
      savedCallbacks ??= new Map();
      savedCallbacks.set(node.id, field);
    }

    function copyWriter(target: Receiver, source: Receiver, read: SyntaxNode) {
      initializers.add(read.id);
      target.writer = true;
      target.opaque ||= source.opaque;
      target.values = new Map(source.values);
      if (source.choices) target.choices = new Map(source.choices);
      if (source.possibleWrites) target.possibleWrites = new Map(source.possibleWrites);
      target.transferred = true;
      source.transferred = true;
    }

    function declare(node: SyntaxNode) {
      const name = node.childForFieldName('name');
      const value = node.childForFieldName('value');
      if (
        name?.type !== 'identifier' ||
        !value ||
        node.parent?.firstChild?.type !== 'const' ||
        node.parent.parent?.type !== 'statement_block' ||
        !unannotatedLiteral(value, hasDeclaredType)
      )
        return;
      const key = canonicalTypeScriptName(name.text);
      if (value.type === 'member_expression') return saveFieldRead(node, key, value);
      const alias = receiverOf(value);
      if (alias) {
        initializers.add(value.id);
        alias.transferred ||= alias.writer;
        alias.opaque ||= !!capturedNames?.has(key);
        receivers.set(key, alias);
        return;
      }
      const read = copySource(value);
      const source = receiverOf(read);
      const receiver: Receiver = {
        root: value,
        declaration: node,
        values: new Map(),
        calls: new Map(),
        writer: !!groups.get(value.id),
        invoked: false,
        transferred: false,
        opaque: !!capturedNames?.has(key),
      };
      if (read && source?.writer) {
        copyWriter(receiver, source, read);
        if (value.type === 'call_expression') rememberAssignedObject(scope, name, value);
      } else {
        if (value.type !== 'object') return;
        const entries = literalBindings(value);
        if (!entries || !initialize(receiver, entries)) return;
      }
      receivers.set(key, receiver);
    }

    function commonStoreKey(a: SyntaxNode | null | undefined, b: SyntaxNode | null | undefined) {
      if (a?.type !== 'method_definition' || b?.type !== 'method_definition') return;
      const before = methodStore(a);
      const after = methodStore(b);
      if (before && !before.from && after?.key === before.key && !after.from) return before.key;
    }

    function writeReceiverField(
      receiver: Receiver,
      key: string,
      value: SyntaxNode | null | undefined,
      conditional = false,
    ) {
      const previous = receiver.values.get(key);
      receiver.choices?.delete(key);
      // Ordered resolution stops at a conditional installation. Keep the
      // replay when a definite write restores a known method in that slot.
      if (!conditional && previous === null && value?.type === 'method_definition')
        receiver.transferred = true;
      // When either method writes only the same data field, an ambiguous
      // invocation invalidates that field without losing the whole receiver.
      const effect = conditional && commonStoreKey(previous, value);
      if (effect && receiver.values.has(effect)) {
        receiver.possibleWrites ??= new Map();
        receiver.possibleWrites.set(key, effect);
      } else receiver.possibleWrites?.delete(key);
      receiver.values.set(key, conditional ? null : (value ?? null));
    }

    function update(receiver: Receiver, event: AliasWrite<Scope>, activation?: SyntaxNode) {
      if (event.read && initializers.has(event.read.id)) return;
      const { write } = event;
      const direct = activation
        ? invocationStatement(invocationSite(activation))?.parent?.id ===
          receiver.declaration.parent?.parent?.id
        : write && directAssignment(write, receiver.declaration);
      if (!write || !direct) {
        receiver.opaque = true;
        return;
      }
      if (activation && receiver.writer) receiver.transferred = true;
      const left = write.childForFieldName('left');
      const right = write.childForFieldName('right');
      const key = left && literalMemberName(left);
      if (
        !key ||
        key === '__proto__' ||
        !right ||
        left.childForFieldName('object')?.id !== event.read?.id
      ) {
        receiver.opaque = true;
        return;
      }
      const value = right.type === 'identifier' ? right : readField(right, receiver);
      writeReceiverField(receiver, key, value);
    }

    function followWriter(receiver: Receiver, call: SyntaxNode, store: Store) {
      const access = outerReference(call).parent;
      const next = literalInvocation(access);
      const key = access && literalMemberName(access);
      if (!next || !key || !receiver.values.has(key)) return false;
      const value =
        store.key === key ? store.write?.childForFieldName('right') : receiver.values.get(key);
      const callback = value && fixedCallback(value, scope) ? value : null;
      methodResults ??= new Map();
      methodResults.set(call.id, { root: receiver.root, method: store.method, callback });
      return true;
    }

    function replayChoice(
      receiver: Receiver,
      node: SyntaxNode,
      call: SyntaxNode,
      key: string,
      choices: MethodChoices,
    ) {
      const effect = receiver.possibleWrites?.get(key);
      if (!effect) {
        receiver.calls.set(node.id, choices);
        if (!choices.every(inertCallback)) receiver.opaque = true;
        return true;
      }
      const direct = invocationStatement(invocationSite(call));
      if (
        direct?.parent?.id !== receiver.declaration.parent?.parent?.id ||
        call.childForFieldName('arguments')?.namedChildCount !== 0
      )
        return;
      const [a, b] = choices.map((method) => {
        const store = methodStore(method);
        const input = store?.write?.childForFieldName('right');
        return fixedCallback(input, scope);
      });
      if (!a || !b) return;
      receiver.calls.set(node.id, choices);
      writeReceiverField(receiver, effect, null);
      receiver.choices?.set(effect, [a, b]);
      return true;
    }

    function invoke(receiver: Receiver, node: SyntaxNode, call: SyntaxNode) {
      const member = outerParenthesizedExpression(node).parent;
      const key = member && literalMemberName(member);
      if (receiver.opaque || !key) {
        receiver.calls.set(node.id, null);
        receiver.opaque = true;
        return;
      }
      const field = receiver.values.get(key);
      const method = field?.type === 'method_definition';
      const callback = fixedCallback(field, scope);
      receiver.calls.set(node.id, method || callback ? field : null);
      const choices = receiver.transferred && receiver.choices?.get(key);
      if (choices && replayChoice(receiver, node, call, key, choices)) return;
      const effect = receiver.possibleWrites?.get(key);
      if (effect) {
        receiver.transferred = true;
        writeReceiverField(receiver, effect, null);
        return;
      }
      if (callback && inertCallback(callback)) return;
      const store = method && methodStore(field);
      receiver.invoked ||= !!store;
      if (!store || (store.key && !receiver.values.has(store.key))) {
        receiver.opaque = true;
        return;
      }
      if (store.self && receiver.writer && returnedWriter(receiver, call, store)) return;
      replayStore(receiver, call, store, key);
    }

    function returnedWriter(receiver: Receiver, call: SyntaxNode, store: Store) {
      receiver.transferred = true;
      if (discardsResult(call)) return false;
      if (call.childForFieldName('arguments')?.namedChildCount === 0)
        followWriter(receiver, call, store);
      // The returned object can escape, or a second call can mutate it.
      receiver.opaque = true;
      return true;
    }

    function replayStore(receiver: Receiver, call: SyntaxNode, store: Store, key?: string) {
      if (!store.key) return;
      const block = receiver.declaration.parent?.parent;
      const simple = call.childForFieldName('arguments')?.namedChildCount === 0;
      const direct = simple && invocationStatement(invocationSite(call))?.parent?.id === block?.id;
      const next = store.from
        ? receiver.values.get(store.from)
        : store.write.childForFieldName('right');
      const path =
        !direct && simple && block && store.from && store.key !== key
          ? guardedWriterCall(call, block.id)
          : undefined;
      const active = path?.guard ? literalCondition(path.guard) : path?.taken;
      if (active === false) return;
      const previous = receiver.values.get(store.key);
      writeReceiverField(receiver, store.key, next, !direct && active !== true);
      if (
        previous &&
        next &&
        path?.guard &&
        receiver.possibleWrites?.has(store.key) &&
        literals?.stableParameterGuard?.(scope, path.guard)
      ) {
        receiver.choices ??= new Map();
        receiver.choices.set(store.key, [previous, next]);
      }
    }

    for (const step of steps) {
      if ('declaration' in step) {
        declare(step.declaration);
        continue;
      }
      const receiver = receivers.get(step.name);
      if (!receiver) continue;
      if ('event' in step) update(receiver, step.event, step.activation);
      else invoke(receiver, step.receiver, step.call);
    }
    for (const receiver of new Set(receivers.values())) {
      if (!receiver.transferred) continue;
      for (const [id, target] of receiver.calls) selected.set(id, target);
    }
  }

  function orderPrivateMethods() {
    if (!literals?.uses || literals.returned?.dynamicScopes) return;
    const writers = new Set<number>();
    for (const use of literals.uses) if ('receiver' in use && use.method) writers.add(use.receiver);
    if (!writers.size) return;
    const groups = new Map<number, MethodCalls | undefined>();
    for (const use of literals.uses) if ('scope' in use) writerInvocation(use, writers, groups);
    groups.forEach(recordOrderedWrites);
    return groups;
  }

  for (const { node, scope } of declarations) collectDeclaration(node, scope);
  const ordered = orderPrivateMethods();
  const copiedMethods = ordered && copiedMethodCalls(ordered);
  if (copied) {
    groupPropertyWrites(events, lookup, objects, copied, literals, snapshots);
    finishCopies(copied);
  }
  let selectedMethods: Map<number, SyntaxNode> | undefined;
  ordered?.forEach((group, id) => {
    const history = copied?.get(id);
    if (
      !group?.stores.length ||
      !group.blockedAt ||
      !history?.retained ||
      history.retained.uncertain
    )
      return;
    history.blockedAt = Math.min(history.blockedAt, group.blockedAt);
    selectedMethods ??= new Map();
    for (const [key, method] of group.selected) selectedMethods.set(key, method);
  });
  const direct = literals?.defaultWrapper;
  if (direct) recordWrapper(direct.node, direct.scope);
  const nested =
    receiverFacts && literals?.uses && objects.size
      ? captureNestedLiterals(
          literals.uses,
          literals,
          lookup,
          {
            objects,
            fields,
            changed,
            copied,
            choices,
            transfers,
            captured,
            spreadOwners,
            spreadCopies,
            selectedMethods,
            copiedMethods,
            methodResults,
            snapshots: snapshots && { observe: noteSnapshotCall, finish: finishSnapshots },
          },
          receiverFacts,
          hasDeclaredType,
        )
      : undefined;
  if (!nested && snapshots) finishSnapshots();
  if (!aliases.length && !registrations.size && !ordered?.size) return;
  const copies = new Map<string, CaptureMatch | null>();

  // A member-to-member copy reads the value at the assignment. A plain
  // transfer of the source slot would miss a later store through this.
  function copyMethodResult({ write, scope, name }: AliasWrite<Scope>) {
    if (write?.type !== 'assignment_expression' || write.parent?.type !== 'expression_statement')
      return;
    const left = write.childForFieldName('left');
    const right = write.childForFieldName('right');
    const key = left?.childForFieldName('property');
    const receiver = right?.childForFieldName('object');
    if (key?.type !== 'property_identifier' || receiver?.type !== 'identifier') return;
    const source = objects.get(canonicalTypeScriptName(receiver.text))?.get(scope);
    const group = source && ordered?.get(source.id);
    const history = source && copied?.get(source.id);
    const field = literalMemberName(right);
    if (!group || !field || !namedDataField(group.entries.get(field))) return;
    const id = sourceRangeKey(nodeToCapture('@callable-flow.destination', key).range);
    if (right.startIndex >= Math.min(group.blockedAt, history?.blockedAt ?? Infinity))
      return copies.set(id, null);
    const record = history?.retained;
    if (!record?.activatedKeys?.has(field) || record.uncertain) return;
    const edit = retainedField(record, field, right.startIndex);
    // A direct assignment already has a flow site on the original receiver.
    if (!edit || edit.write?.endIndex === edit.at) return;
    const value = edit.value;
    const target = canonicalTypeScriptName(key.text);
    copies.set(id, {
      ...aliasCopy(write, key, value),
      '@callable-flow.destination-kind': syntheticCapture(
        '@callable-flow.destination-kind',
        key,
        'bound-member',
      ),
      '@callable-flow.destination-qualified-name': syntheticCapture(
        '@callable-flow.destination-qualified-name',
        key,
        name + '.' + target,
      ),
    });
  }
  if (ordered?.size) events.forEach(copyMethodResult);

  function copyTarget(
    { node, name, alias }: Alias,
    literal: SyntaxNode | undefined,
    origin: Scope,
    change?: PropertyChange,
  ) {
    const { receiver, source, bound, key } = alias;
    let target: SyntaxNode | undefined;
    let qualified: string | undefined;
    if (literal && key) {
      if (!fields.has(literal.id)) fields.set(literal.id, literalBindings(literal));
      const selected =
        fields.get(literal.id)?.get(key) ??
        changed.get(origin)?.get(receiver)?.initialFields?.get(key) ??
        copied?.get(literal.id)?.data?.get(key);
      const transfers = copied?.get(literal.id)?.retained?.transfers;
      target = transfers?.get(key) ?? literalCallable(selected);
      if (change?.write && (target || transfers?.has(key)))
        target =
          change.value ??
          assignedCallable(
            change.write,
            node,
            change.name ?? receiver,
            key,
            literals?.indexedWriteKey,
          );
      if (target?.type === 'method_definition' || (target && callableKinds.has(target.type)))
        qualified = key;
    } else if (!literal && bound && !key?.includes('.')) {
      target = source;
      qualified = key;
    }
    if (target && !qualified)
      target =
        literals?.storedCallback?.(target, origin) ??
        capturedValue(target, origin, lookup, changed, bound);
    return target && aliasCopy(node, name, target, receiver, qualified);
  }
  // A bound callable keeps the function or receiver selected when the alias was made.
  // Use the original name only while its own binding is stable.
  function savedReceiver(entry: Alias, origin: Scope, change: Change) {
    const { node, scope, alias } = entry;
    if (scope !== origin || !alias.bound) return;
    const value =
      change.at > node.startIndex
        ? change.initial
        : change.write && assignedCallable(change.write, node, alias.receiver);
    if (!value || value.endIndex > node.startIndex) return;
    const name = canonicalTypeScriptName(value.text);
    const owner = lookup(scope, name);
    if (!owner || changed.get(owner)?.has(name) || unsafeBind.get(owner)?.has(name)) return;
    if (!alias.key) return aliasCopy(node, entry.name, value);
    return aliasCopy(node, entry.name, alias.source, name, alias.key);
  }

  function wrapperMethod(entry: Alias, literal: SyntaxNode | undefined, stable: boolean) {
    if (!stable || !literal || literal.endIndex > entry.node.startIndex || !entry.alias.key) return;
    const binding = unannotatedLiteral(literal, hasDeclaredType);
    if (!binding || binding.parent.parent?.type === 'export_statement') return;
    return literalCallable(fields.get(literal.id)?.get(entry.alias.key));
  }

  let positions: { cursors: Map<readonly unknown[], number> } | undefined;
  function retainedChange(record: RetainedLiteral<Scope>, key: string | undefined, at: number) {
    if (record.uncertain && firstPropertyWrite(record.uncertain, key, record, at) <= at)
      return { at: 0 };
    if (!key) return;
    const edit = retainedField(record, key, at);
    if (!edit && record.transfers?.get(key) === null) return { at: 0 };
    return edit;
  }

  // A direct store immediately before a single saved read leaves no
  // opportunity for later writes to change the extracted function.
  function nestedLiteralRead(copy: LiteralCopy<Scope>, node: SyntaxNode) {
    const writes = copy.writes;
    if (!writes?.length) return false;
    if (writes.length === 1) return true;
    const statement = writes[0].write?.parent;
    return (
      statement?.type === 'expression_statement' &&
      node.parent?.namedChildCount === 1 &&
      nextStatement(statement)?.id === node.parent.id
    );
  }

  function copyChange(
    copy: LiteralCopy<Scope>,
    { node, scope, alias }: Alias,
    owner: Scope,
  ): PropertyChange | undefined {
    const at = node.startIndex;
    if (copy.blockedAt <= at || (scope !== owner && copy.blockedAt < Infinity)) return { at: 0 };
    const record = copy.retained;
    if (record && scope === owner) return retainedChange(record, alias.key, at);
    // A nested block may use a shadowed RHS. Only its own straight-line
    // assignment can identify a callback there, never an enclosing binding.
    if (
      record &&
      (record.source ||
        !nestedLiteralRead(copy, node) ||
        literals?.bodyOf(scope) !== literals?.bodyOf(owner))
    )
      return { at: 0 };
    if (!copy.writes) return;
    positions ??= { cursors: new Map() };
    const end = partitionPoint(positions, copy.writes, (event) => event.at < at);
    const latest = copy.writes[end - 1];
    if (latest?.scope === scope) return latest;
    if (end || copy.nested || scope !== owner) return { at: 0 };
  }

  function extractionChange(
    entry: Alias,
    literal: SyntaxNode | undefined,
    original?: Change,
  ): PropertyChange | undefined {
    const copy =
      literal && entry.alias.key && entry.wrapper === undefined && copied?.get(literal.id);
    if (copy) return copyChange(copy, entry, copy.owner);
    // A key that survived the copy's write filter was never overwritten.
    const key = entry.alias.key;
    if (literal && key && fields.get(literal.id)?.has(key)) {
      if (original?.initialFields?.has(key)) return;
      // A data spread copies the value without sharing the receiver.
      // Invocations on the source still compete with this extraction.
      if (original?.spreadReadsOnly && !original.written && entry.wrapper === undefined) return;
    }
    return original;
  }

  function transferredCopy(
    entry: Alias,
    copy: LiteralCopy<Scope>,
    change: PropertyChange | undefined,
    invoked: LiteralReplacement,
  ) {
    if (!invoked.statement || copy.blockedAt <= entry.node.startIndex) return;
    if (
      change &&
      !change.value &&
      invoked.statement.startIndex < lastPossibleStore(copy, entry.alias.key)
    )
      return;
    return change && change.at >= invoked.statement.endIndex
      ? copyTarget(entry, copy.literal, entry.scope, change)
      : copyReplacement(entry, copy.owner, invoked);
  }

  function changedCopy(
    entry: Alias,
    literal: SyntaxNode | undefined,
    change: PropertyChange | undefined,
    invoked: boolean | LiteralReplacement | '' | undefined,
  ) {
    if (!literal) return;
    const { node, name, scope, alias } = entry;
    // A stale member copy must not pick up a later, unrelated write.
    copies.set(sourceRangeKey(nodeToCapture('@callable-flow.destination', name).range), null);
    if (!invoked) return change?.write && copyTarget(entry, literal, scope, change);
    if (invoked === true) return;
    // A call blocks ordinary copies, but a proven mutator still has to
    // compete with writes through every private name for this receiver.
    const copy = copied?.get(literal.id);
    if (copy?.nested || (copy?.exposedAt ?? Infinity) <= node.startIndex) return;
    const origin = copy?.owner ?? scope;
    if (copy?.retained && (copy.retained.transfers || (!copy.retained.source && copy.writes)))
      return transferredCopy(entry, copy, change, invoked);
    if (!copy?.writes) return copyReplacement(entry, origin, invoked);
    if (copy.writes.length !== 1 || !invoked.statement) return;
    const { at, write, name: writer } = copy.writes[0];
    if (at >= node.startIndex) return copyReplacement(entry, origin, invoked);
    if (!write || !assignedCallable(write, node, writer, alias.key, literals?.indexedWriteKey))
      return;
    return at >= invoked.statement.endIndex
      ? copyTarget(entry, literal, scope, copy.writes[0])
      : copyReplacement(entry, origin, invoked);
  }

  function copyReplacement(
    { node, name, scope, alias }: Alias,
    origin: Scope,
    invoked: LiteralReplacement,
  ) {
    const value = installedBinding(invoked, scope, origin, lookup, changed, alias.bound);
    if (value) return aliasCopy(node, name, value);
  }

  function overriddenAtRead(
    entry: Alias,
    origin: Scope,
    literal: SyntaxNode,
    change?: PropertyChange,
  ) {
    const override = overriddenBind?.get(literal.id);
    if (!override || (entry.scope === origin && entry.node.startIndex < override.at)) return false;
    const selected = callbackId(literal.id, entry.alias.key, origin, change);
    return (
      selected === undefined || override.callback === undefined || override.callback === selected
    );
  }

  function copiedCallable(entry: Alias, origin: Scope, literal: SyntaxNode | undefined) {
    const { node, scope, alias } = entry;
    const initial = changed.get(origin)?.get(alias.receiver);
    if (!literal && initial?.reassigned) return savedReceiver(entry, origin, initial);
    if (literal)
      literal =
        activeLiteralCopy(copied?.get(literal.id), alias.receiver, node)?.literal ?? literal;
    const change = extractionChange(entry, literal, initial);
    if (alias.bound && literal && overriddenAtRead(entry, origin, literal, change)) return;
    const modified = change && (origin !== scope || change.at <= node.startIndex);
    const invoked =
      literal &&
      alias.key &&
      nested?.replaced?.(
        literal,
        alias.key,
        // A retained field carries an exact store position. Compare it
        // to the writer's statement instead of discarding the invocation.
        !!(modified && change.write && !change.value),
        scope === origin ? node.startIndex : Infinity,
      );
    if (entry.wrapper !== undefined) {
      // Check which method ran without treating its result as a copy of itself.
      const stable = origin === scope && !invoked && !change;
      literals?.wrappers?.set(entry.wrapper, wrapperMethod(entry, literal, stable));
      return;
    }
    if (modified || invoked) return changedCopy(entry, literal, change, invoked);
    return copyTarget(entry, literal, origin);
  }

  function recordCopy(entry: Alias) {
    const { scope, alias } = entry;
    const { receiver, bound } = alias;
    const selected = savedCallbacks?.get(entry.node.id);
    if (selected !== undefined && !bound && entry.wrapper === undefined) {
      copies.set(
        sourceRangeKey(nodeToCapture('@callable-flow.destination', entry.name).range),
        selected && aliasCopy(entry.node, entry.name, selected),
      );
      return;
    }
    if (nested?.receiverReads) {
      const method = entry.node.parent?.parent?.parent;
      const saved = method && nested.receiverReads.get(method.id);
      if (
        saved?.target &&
        saved.receiver != null &&
        !nested.unknownReceiverReads?.has(saved.receiver) &&
        saved.read === entry.node.id &&
        saved.scope === scope
      ) {
        copies.set(
          sourceRangeKey(nodeToCapture('@callable-flow.destination', entry.name).range),
          aliasCopy(entry.node, entry.name, saved.target),
        );
        return;
      }
    }
    const record = objects.get(receiver);
    if (!record && !bound) return;
    const origin = lookup(scope, receiver);
    if (!origin || (bound && unsafeBind.get(origin)?.has(receiver))) return;
    const literal = record?.get(origin);
    if (bound && literal && unsafeMemberBind?.has(literal.id)) return;
    const fact = copiedCallable(entry, origin, literal);
    if (fact) copies.set(sourceRangeKey(fact['@callable-flow.destination'].range), fact);
  }
  for (const entry of aliases) recordCopy(entry);
  if (nested?.shorthand || receiverFacts?.literalValues)
    return {
      copies,
      registrations,
      shorthand: nested?.shorthand,
      literalValues: receiverFacts?.literalValues,
    };
  return copies.size || registrations.size ? { copies, registrations } : undefined;
}

export function escapesLiteral(
  node: SyntaxNode,
  parent: SyntaxNode | undefined,
  localNames: ReadonlySet<string>,
) {
  if (parent?.type === 'parenthesized_expression') {
    node = outerParenthesizedExpression(parent);
    parent = node.parent ?? undefined;
  }
  if (!parent) return false;
  switch (parent.type) {
    case 'unary_expression': {
      // These operators neither expose an object nor invoke its conversion hooks.
      const operator = parent.firstChild?.type;
      return operator !== 'void' && operator !== 'typeof' && operator !== '!';
    }
    case 'member_expression':
    case 'subscript_expression':
      return (
        parent.parent?.type === 'unary_expression' && parent.parent.firstChild?.type === 'delete'
      );
    case 'assignment_expression':
      return parent.childForFieldName('left')?.id !== node.id;
    case 'variable_declarator':
    case 'required_parameter':
    case 'optional_parameter':
      return parent.childForFieldName('value')?.id === node.id;
    case 'type_query':
    case 'formal_parameters':
      return false;
    case 'arguments': {
      // Only a saved method bound to its own outer receiver is an extraction.
      // Local receivers can be mutated before later copies in this scope.
      const call = parent.parent;
      const binding = call?.parent;
      if (
        call?.type !== 'call_expression' ||
        binding?.type !== 'variable_declarator' ||
        binding.parent?.firstChild?.type !== 'const' ||
        binding.childForFieldName('name')?.type !== 'identifier'
      )
        return true;
      const alias = callableSource(call, true);
      return (
        !alias?.key ||
        localNames.has(alias.receiver) ||
        alias.receiver !== canonicalTypeScriptName(node.text)
      );
    }
    default:
      return true;
  }
}

/** Replace an existing inferred copy in place, retaining deterministic order. */
export function applyCallableAliases(
  out: CaptureMatch[],
  aliases: ReturnType<typeof localCallableAliases>,
  indexedCalls?: IndexedCalls,
  groupedChoices?: ReadonlyMap<Capture, SyntaxNode>,
  select?: CallableSelector,
) {
  if (!aliases && !indexedCalls && !groupedChoices?.size) return;
  const { copies, registrations } = aliases ?? {};
  function memberAssignmentRead(match: CaptureMatch, value: Capture, selected: Capture) {
    // A ternary keeps its evaluation range. A local alias reads the
    // implementation at its initializer.
    const result: Record<string, Capture> = {
      ...match,
      '@reference.name': selected,
      '@reference.value-ref': match['@reference.name']
        ? { ...selected, name: '@reference.value-ref' }
        : { ...value, text: selected.text },
    };
    delete result['@reference.property-owner-clobber'];
    return result;
  }
  function registeredProperty(match: CaptureMatch) {
    // The result is the empty target after its fields have been installed.
    // An inferred alias to the callee would hide that receiver's own fields.
    const alias = match['@type-binding.alias'] && match['@type-binding.name'];
    if (
      alias &&
      registrations?.get(sourceRangeKey(alias.range))?.name === '@declaration.fresh-object'
    )
      return;
    const declaration = match['@declaration.name'];
    const origin = declaration && registrations?.get(sourceRangeKey(declaration.range));
    if (origin?.name === '@declaration.fresh-object') {
      const fresh: Record<string, Capture> = { ...match, '@declaration.fresh-object': origin };
      const variable = match['@declaration.variable'];
      if (variable) {
        fresh['@declaration.const'] = { ...variable, name: '@declaration.const' };
        delete fresh['@declaration.variable'];
      }
      return fresh;
    }
    if (origin?.name === '@declaration.property-owner-origin')
      return { ...match, '@declaration.property-owner-origin': origin };
    return registeredField(match);
  }

  function registeredField(match: CaptureMatch) {
    const value = match['@reference.value-ref'];
    if (!value || !match['@reference.property-key']) return match;
    const owner = registrations?.get(sourceRangeKey(value.range));
    if (owner === null) {
      // The value is referenced in a private setter, but cannot reach a reader.
      const name = match['@reference.name'];
      return name ? { '@reference.value-ref': value, '@reference.name': name } : undefined;
    }
    if (!owner) return match;
    if (owner.name === '@reference.name') return memberAssignmentRead(match, value, owner);
    if (
      owner.name === '@reference.property-owner-straight' &&
      match['@reference.property-owner-straight']
    )
      return { ...match, '@reference.property-owner-straight': owner };
    const previous = match['@reference.property-owner'];
    if (previous) {
      // A computed pair needs both a private receiver and proof that its value
      // survives writes, copies and calls through another member.
      if (
        previous.text ||
        !aliases?.literalValues?.[
          literalValueKey(owner.range, match['@reference.property-key'].text)
        ]
      )
        return match;
    }
    const straight = registrations?.get(sourceRangeKey(owner.range));
    const result: Record<string, Capture> = { ...match, '@reference.property-owner': owner };
    if (straight?.name === '@reference.property-owner-straight')
      result['@reference.property-owner-straight'] = straight;
    return result;
  }
  function indexedConstructor(capture: CaptureMatch, base: Capture) {
    const entry = indexedCalls?.get(sourceRangeKey(base.range));
    if (!entry?.path) return;
    const { path, name } = entry;
    const resolved = { ...capture };
    delete resolved['@computed.constructor'];
    if (resolved['@type-binding.type'])
      resolved['@type-binding.type'] = { ...resolved['@type-binding.type'], text: path };
    else {
      resolved['@reference.name'] = { ...resolved['@reference.name'], text: name };
      resolved['@reference.qualified-name'] = {
        ...resolved['@reference.qualified-name'],
        text: path,
      };
    }
    return resolved;
  }
  function indexedMember(capture: CaptureMatch) {
    const constructed = capture['@computed.constructor'];
    if (constructed) return indexedConstructor(capture, constructed);
    if (capture['@computed.key']) {
      const call = capture['@reference.call.member'];
      const name = call && indexedCalls?.get(sourceRangeKey(call.range))?.name;
      if (name === undefined) return;
      const resolved = { ...capture };
      delete resolved['@computed.key'];
      resolved['@reference.name'] = { ...resolved['@reference.name'], text: name };
      // A known key does not identify the receiver. Only an explicit owner
      // can justify dispatch through a property registered elsewhere.
      resolved['@reference.property-owner'] ??= {
        ...resolved['@reference.receiver'],
        name: '@reference.property-owner',
        text: '',
      };
      return resolved;
    }
    const receiver = capture['@reference.receiver'];
    if (!receiver?.text.includes('[') || capture['@reference.receiver-chain']) return capture;
    const method = indexedCalls?.get(sourceRangeKey(receiver.range));
    if (!method) return capture;
    if (method.path)
      return {
        ...capture,
        '@reference.receiver': { ...receiver, text: constructionText(method.call, method.path) },
      };
    const match = { ...capture };
    synthesizeReceiverChainCapture(match, method.call, () => method.name);
    return match;
  }
  function replacement(capture: CaptureMatch) {
    const choice = groupedChoices?.size
      ? groupedChoices.get(capture['@reference.name'])
      : undefined;
    if (choice) {
      const target = select?.(choice);
      if (target?.type !== 'identifier') return;
      return { ...capture, '@reference.name': nodeToCapture('@reference.name', target) };
    }
    // The selected property or immutable function already owns the call.
    // Keep argument flow, without treating the binding as an indirect call.
    const invocation = capture['@callable-flow.invoke'];
    if (invocation && indexedCalls?.has(sourceRangeKey(invocation.range))) return;
    if (!copies) return capture;
    const destination = capture['@callable-flow.destination'];
    if (!destination) return registeredProperty(capture);
    const id = sourceRangeKey(destination.range);
    const copy = copies.get(id);
    if (copy === undefined) return registeredProperty(capture);
    // Both alternatives of a conditional have the same destination range.
    // Emit a proven replacement once and keep excluding the remaining arms.
    if (copy) copies.set(id, null);
    return copy;
  }
  let kept = 0;
  for (const capture of out) {
    const candidate = replacement(capture);
    const match = candidate && indexedCalls ? indexedMember(candidate) : candidate;
    if (match) out[kept++] = match;
  }
  out.length = kept;
  // The scope query already declares the key of an explicit pair.
  if (aliases?.shorthand)
    for (const field of aliases.shorthand.values())
      out.push({
        '@declaration.property': nodeToCapture('@declaration.property', field),
        '@declaration.name': syntheticCapture(
          '@declaration.name',
          field,
          canonicalTypeScriptName(field.text),
        ),
      });
  if (!copies) return;
  for (const copy of copies.values()) if (copy) out.push(copy);
}
