import { outerReference, singleReturnExpression } from './default-factory.js';
import { MAX_CHAIN_DEPTH } from '../../utils/call-analysis.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';
import {
  partitionPoint,
  rangesEqual,
  rangesOverlap,
  soleBindingDefinition,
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
import { propertyValueNode } from './property-assignment-loop.js';
import { callableKinds } from './unbound-callables.js';
import type { ReceiverFacts } from './awaited.js';
import type { ReturnedCallables } from './returned-callables.js';
import type { declarationScope } from './module-kind.js';
import { argumentLiteral, literalValue } from './argument-evidence.js';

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
  if (node.type === 'instantiation_expression') {
    const value = node.firstNamedChild;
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

function propertyName(node: SyntaxNode | null) {
  if (!node) return;
  if (node.type === 'property_identifier' || node.type === 'shorthand_property_identifier')
    return canonicalTypeScriptName(node.text);
  return methodPropertyName(node);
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

/** Match the two pair patterns in both scope queries. Quoted and computed
 * keys, and assertions outside parentheses, still need a separate read. */
export function immediateLiteralMember(callee: SyntaxNode | undefined) {
  const field = immediateLiteralField(callee);
  if (!field) return;
  const value = literalCallable(field);
  if (value?.type !== 'identifier' && value?.type !== 'shorthand_property_identifier') return;
  const input = field.childForFieldName('value')?.type;
  const captured =
    field.id === value.id ||
    (field.childForFieldName('key')?.type === 'property_identifier' &&
      (input === 'identifier' || input === 'parenthesized_expression'));
  return { value, captured };
}

function literalKey(field: SyntaxNode) {
  return propertyName(
    field.type === 'shorthand_property_identifier'
      ? field
      : (field.childForFieldName('key') ?? field.childForFieldName('name')),
  );
}

export function literalBindings(object: SyntaxNode) {
  const fields = new Map<string, SyntaxNode>();
  for (const field of object.namedChildren) {
    if (field.isExtra) continue;
    const key = literalKey(field);
    if (!key || key === '__proto__' || fields.has(key)) return;
    fields.set(key, field);
  }
  return fields;
}

function literalCallable(field: SyntaxNode | undefined) {
  if (field?.type === 'shorthand_property_identifier') return field;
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
  visitLiteralFields(object, (name, field, active) => {
    const value = literalCallable(field);
    if (!value || name === '__proto__') return;
    const source = sourceRangeKey(syntheticCapture('@reference.value-ref', value, '').range);
    facts.callbackArguments ??= {};
    facts.callbackArguments[key] ??= [];
    facts.callbackArguments[key].push({ index: active ? index : undefined, name, source, owner });
  });
}

function visitLiteralFields(
  object: SyntaxNode,
  visit: (name: string, field: SyntaxNode, active: boolean) => void,
  seen = new Map<string, SyntaxNode>(),
  opaque = false,
) {
  function remember(name: string, field: SyntaxNode) {
    const latest = !seen.has(name);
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
    const literal = field.type === 'spread_element' && field.firstNamedChild;
    const copied = literal && literal.type === 'object' && literalBindings(literal);
    if (!copied) opaque = true;
    else for (const [property, member] of copied) remember(property, member);
  }
  return opaque;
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
) {
  if (!fields) return;
  const capture = syntheticCapture(
    '@reference.property-owner',
    owner,
    canonicalTypeScriptName(owner.text),
  );
  for (const field of fields.values()) registerField(field, capture, records);
}

function registerField(
  field: SyntaxNode,
  capture: Capture | null,
  records: Map<string, Capture | null>,
) {
  const value = literalCallable(field);
  if (value?.type === 'identifier' || value?.type === 'shorthand_property_identifier')
    records.set(sourceRangeKey(nodeToCapture('@reference.value-ref', value).range), capture);
}

/** Keep the actual receiver and skip comment nodes before inspecting sources. */
export function namedObjectAssignment(list: SyntaxNode | null) {
  if (list?.type !== 'arguments') return;
  const callee = list.parent?.childForFieldName('function');
  const member = callee?.childForFieldName('property');
  if (
    !callee ||
    !member ||
    canonicalTypeScriptName(member.text) !== 'assign' ||
    qualifiedHeritageName(callee) !== 'Object.assign'
  )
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
    opaque = source?.type !== 'object' || visitLiteralFields(source, remember, seen, opaque);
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
  /** Literal source of a possible Object.assign into this receiver. */
  installed?: SyntaxNode;
  /** Only a new, local receiver with known fields can keep a private binding. */
  replacement?: Map<string, SyntaxNode>;
  write?: SyntaxNode;
};

type Change = {
  read?: SyntaxNode;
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
  read?: SyntaxNode;
  data?: Map<string, SyntaxNode>;
  initializers: Set<number>;
  blockedAt: number;
  exposedAt?: number;
  installed?: SyntaxNode;
  nested?: boolean;
  writes?: AliasWrite<Scope>[];
};

type PropertyChange = Pick<Change, 'at' | 'write'> & { name?: string };

function exposeCopy<Scope>(copy: LiteralCopy<Scope>, event: AliasWrite<Scope>, local: boolean) {
  copy.blockedAt = Math.min(copy.blockedAt, local ? event.at : 0);
  copy.installed = copy.exposedAt === undefined && local ? event.installed : undefined;
  copy.read = copy.exposedAt === undefined && local ? event.read : undefined;
  copy.exposedAt = copy.blockedAt;
}

/** Group property edits by the literal they affect. Initializing another
 * private const does not expose the value to an unknown writer. */
function groupPropertyWrites<Scope>(
  events: readonly AliasWrite<Scope>[],
  lookup: (scope: Scope, name: string) => Scope | undefined,
  objects: Map<string, Map<Scope, SyntaxNode>>,
  copies: Map<number, LiteralCopy<Scope>>,
  returned?: ReturnedCallables,
) {
  for (const event of events) {
    const bindings = objects.get(event.name);
    const owner = bindings && lookup(event.scope, event.name);
    const literal = owner && bindings?.get(owner);
    const copy = literal && copies.get(literal.id);
    if (!copy || copy.initializers.has(event.at)) continue;
    if (!event.write) {
      exposeCopy(copy, event, event.scope === owner);
      continue;
    }
    if (event.scope !== owner) copy.nested = true;
    copy.writes ??= [];
    copy.writes.push(event);
  }
  for (const copy of copies.values()) {
    copy.writes?.sort((a, b) => a.at - b.at);
    if (returned && copy.read && !copy.writes) passedLiteral(returned, copy.read, copy.literal);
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

function firstAliasWrites<Scope>(
  writes: readonly AliasWrite<Scope>[],
  lookup: (scope: Scope, name: string) => Scope | undefined,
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
      at: owner === scope ? Math.min(previous?.at ?? at, at) : 0,
      reassigned: !!assignment || !!previous?.reassigned,
      written: !!write || !!previous?.written,
      installed: sole?.installed,
      read: firstLiteralRead(event, previous, owner),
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
    initial.startIndex >= value.startIndex ||
    change.at <= value.startIndex
  )
    return;
  const source = canonicalTypeScriptName(initial.text);
  const owner = lookup(scope, source);
  if (owner && !changed.get(owner)?.has(source)) return initial;
}

function callableSource(value: SyntaxNode, allowBind: boolean) {
  const bound = value.type === 'call_expression';
  const source = bound && allowBind ? boundValue(value) : value;
  if (!source) return;
  if (bound && source.type === 'identifier')
    return { receiver: canonicalTypeScriptName(source.text), source, bound };
  if (source.type !== 'member_expression' && source.type !== 'subscript_expression') return;
  const owner = source.childForFieldName('object');
  const property = source.childForFieldName('property') ?? source.childForFieldName('index');
  const key = propertyName(property);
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

function assignedCallable(write: SyntaxNode, alias: SyntaxNode, receiver: string, key?: string) {
  if (!directAssignment(write, alias)) return;
  let left = propertyValueNode(write.childForFieldName('left') ?? undefined);
  let right = propertyValueNode(write.childForFieldName('right') ?? undefined);
  if (!key)
    return left?.type === 'identifier' &&
      canonicalTypeScriptName(left.text) === receiver &&
      right?.type === 'identifier'
      ? right
      : undefined;
  if (left?.type === 'object_pattern' && right?.type === 'object') {
    const pair = left.firstNamedChild;
    if (left.namedChildCount !== 1 || right.namedChildCount !== 1 || pair?.type !== 'pair_pattern')
      return;
    const sourceKey = propertyName(pair.childForFieldName('key'));
    if (!sourceKey) return;
    left = propertyValueNode(pair.childForFieldName('value') ?? undefined);
    right = literalCallable(literalBindings(right)?.get(sourceKey));
  }
  const destination = left && callableSource(left, false);
  if (destination?.receiver !== receiver || destination.key !== key) return;
  if (right?.type === 'identifier' || right?.type === 'shorthand_property_identifier') return right;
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
  if (member?.type !== 'member_expression') return;
  const site = member.parent;
  if (site?.type === 'call_expression' && site.childForFieldName('function')?.id === member.id)
    return site;
  if (
    (site?.type === 'jsx_opening_element' || site?.type === 'jsx_self_closing_element') &&
    site.childForFieldName('name')?.id === member.id
  )
    return site;
}

export interface LiteralReceivers<Scope> {
  readonly returned?: ReturnedCallables;
  readonly uses?: readonly LiteralUse<Scope>[];
  readonly bodyOf: (scope: Scope) => Scope;
  readonly indexedCalls?: IndexedCalls;
  readonly names?: ReadonlySet<string>;
  /** Candidate invocations. A stable private receiver supplies the method. */
  readonly wrappers?: Map<number, SyntaxNode | undefined>;
  readonly defaultWrapper?: { node: SyntaxNode; scope: Scope };
  changedMethods?: Map<string, Map<Scope, Set<string>>>;
}

export type LiteralUse<Scope> =
  | { node: SyntaxNode; scope: Scope }
  | { receiver: number; node: SyntaxNode; method?: SyntaxNode }
  | { declaration: Scope; node: SyntaxNode; method: SyntaxNode };

type LiteralReplacement = { method: SyntaxNode; value: SyntaxNode; statement?: SyntaxNode };
type MutationWindow = { first: number; afterWrite: number; replacement?: LiteralReplacement };
type MethodMutation = MutationWindow & {
  root: number;
  keys: Set<string | undefined>;
  delegate?: string;
  getter?: boolean;
  external?: boolean;
  // A second receiver effect or an untracked use can replace even the writer.
  unknownAt?: number;
};

function literalMemberName(member: SyntaxNode) {
  return propertyName(member.childForFieldName('property') ?? member.childForFieldName('index'));
}

function invokesMember(member: SyntaxNode) {
  const target = outerParenthesizedExpression(member);
  const call = target.parent;
  return call?.type === 'call_expression' && call.childForFieldName('function')?.id === target.id;
}

// A single, synchronous assignment can identify a replacement. Any other
// effect still invalidates copies of the previous member.
function literalReplacement(method: SyntaxNode, write: SyntaxNode): LiteralReplacement | undefined {
  if (write.type !== 'assignment_expression') return;
  const first = method.firstChild?.type;
  if (method.type === 'method_definition' ? first !== 'property_identifier' : first !== 'function')
    return;
  const params = method.childForFieldName('parameters');
  if (
    params?.namedChildCount !== 0 &&
    !(
      params?.namedChildCount === 1 &&
      params.firstNamedChild?.childForFieldName('pattern')?.type === 'this'
    )
  )
    return;
  const body = method.childForFieldName('body');
  if (
    body?.namedChildCount !== 1 ||
    write.parent?.type !== 'expression_statement' ||
    write.parent.parent?.id !== body.id
  )
    return;
  const value = write.childForFieldName('right');
  if (value?.type === 'identifier') return { method, value };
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

function writtenMethod(node: SyntaxNode, method?: SyntaxNode) {
  if (node.type !== 'this' || !method) return;
  const member = node.parent;
  if (member?.childForFieldName('object')?.id !== node.id) return;
  const assignment = member.parent;
  const write =
    (assignment?.type === 'assignment_expression' ||
      assignment?.type === 'augmented_assignment_expression') &&
    assignment.childForFieldName('left')?.id === member.id;
  if (!write && !invokesMember(member)) return;
  const field = method.type === 'function_expression' ? method.parent : method;
  const label = field?.childForFieldName('name') ?? field?.childForFieldName('key');
  const name =
    label?.type === 'identifier' && method.type === 'function_declaration'
      ? canonicalTypeScriptName(label.text)
      : propertyName(label ?? null);
  const key = literalMemberName(member);
  if (name)
    return {
      name,
      key,
      write,
      getter: method.firstChild?.type === 'get',
      replacement: write && assignment && key ? literalReplacement(method, assignment) : undefined,
    };
}

function recordInvocation(
  methods: ReadonlyMap<string, MethodMutation>,
  root: number,
  node: SyntaxNode,
  local: boolean,
  explicitWrite?: SyntaxNode,
) {
  const member = node.parent;
  if (!member || member.childForFieldName('object')?.id !== node.id) return;
  const invoked = invokesMember(member);
  const name = literalMemberName(member);
  let span = methods.get(root + ':' + (name ?? ''));
  if (!invoked && !span?.getter) return;
  // A known receiver call can invoke another mutator. Bound the work by
  // using the literal's possible keys instead of walking the call chain.
  if (span?.delegate !== undefined && methods.has(root + ':' + span.delegate))
    span = methods.get(root + ':');
  if (!span) return name;
  const at = local ? node.startIndex : 0;
  if (span.replacement) {
    const call = outerParenthesizedExpression(member).parent;
    const statement = call?.parent;
    if (
      !local ||
      explicitWrite ||
      span.first !== Infinity ||
      statement?.type !== 'expression_statement' ||
      call?.childForFieldName('arguments')?.namedChildCount !== 0
    )
      span.replacement = undefined;
    else span.replacement.statement = statement;
  }
  span.first = Math.min(span.first, at);
  if (!local || (explicitWrite && at >= explicitWrite.endIndex))
    span.afterWrite = Math.min(span.afterWrite, at);
  return invoked ? name : undefined;
}

/** Fold each method once, irrespective of its call count. A closure or
 * a computed write can invalidate a copy without identifying its new target. */
function appliedWrites(methods: ReadonlyMap<string, MethodMutation>) {
  const changes = new Map<number, Map<string | undefined, MutationWindow>>();
  for (const { root, first, afterWrite, keys, replacement } of methods.values()) {
    if (first === Infinity) continue;
    const times = changes.get(root) ?? new Map<string | undefined, MutationWindow>();
    for (const key of keys) {
      const prior = times.get(key);
      const span = prior ?? { first, afterWrite, replacement };
      if (prior) span.replacement = undefined;
      span.first = Math.min(span.first, first);
      span.afterWrite = Math.min(span.afterWrite, afterWrite);
      times.set(key, span);
    }
    changes.set(root, times);
  }
  return (root: SyntaxNode, key: string, afterWrite: boolean, before: number) => {
    const times = changes.get(root.id);
    if (!times) return false;
    const reaches = (span?: MutationWindow) => {
      const at = afterWrite ? span?.afterWrite : span?.first;
      return at !== undefined && at < Infinity && at <= before;
    };
    const effect = times.get(key);
    if (reaches(times.get(undefined))) return true;
    if (!reaches(effect)) return false;
    const replacement = effect?.replacement;
    if (
      !replacement ||
      before === Infinity ||
      before > (methods.get(root.id + ':')?.unknownAt ?? Infinity)
    )
      return true;
    return installedLiteralValue(root, before, replacement) ? replacement : true;
  };
}

function unannotatedLiteral(
  root: SyntaxNode,
  hasDeclaredType?: (declaration: SyntaxNode) => boolean,
) {
  const declaration = root.parent;
  if (
    declaration?.type === 'variable_declarator' &&
    declaration.parent &&
    !declaration.childForFieldName('type') &&
    !hasDeclaredType?.(declaration.parent)
  )
    return declaration;
}

/** Resolve object methods and data fields only after checking all uses of
 * the root. A later write or escape can invalidate an earlier closure. */
function captureNestedLiterals<Scope>(
  uses: readonly LiteralUse<Scope>[],
  bodyOf: (scope: Scope) => Scope,
  lookup: (scope: Scope, name: string) => Scope | undefined,
  objects: Map<string, Map<Scope, SyntaxNode>>,
  fields: Map<number, ReturnType<typeof literalBindings>>,
  facts: ReceiverFacts,
  changed: Map<Scope, Map<string, Change>>,
  hasDeclaredType?: (declaration: SyntaxNode) => boolean,
  indexedCalls?: IndexedCalls,
  copied?: Map<number, LiteralCopy<Scope>>,
) {
  const unsafe = new Set<number>();
  type NamedWriter = NonNullable<ReturnType<typeof writtenMethod>>;
  let writers: Map<string, Map<Scope, NamedWriter | undefined>> | undefined;
  let linked: Set<number> | undefined;
  let mutations: Map<string, MethodMutation> | undefined;
  type Invocation = { root: SyntaxNode; call: SyntaxNode; key: string; local: boolean };
  const pending: Array<
    | Invocation
    | { root: SyntaxNode; key: string; target: string; call?: SyntaxNode; shorthand?: SyntaxNode }
    | { root: SyntaxNode; call: SyntaxNode; inner: SyntaxNode }
  > = [];
  let shorthand: Map<number, SyntaxNode> | undefined;
  let invoked: Set<number> | undefined;
  function recordDataProperty(
    root: SyntaxNode,
    owner: Scope,
    key: string,
    inner: SyntaxNode,
    call?: SyntaxNode,
  ) {
    const declaration = unannotatedLiteral(root, hasDeclaredType);
    if (!declaration || (call && declaration.parent?.parent?.type !== 'statement_block')) return;
    const identifier = declaration.childForFieldName('name');
    const value =
      inner.type === 'member_expression'
        ? qualifiedHeritageName(inner)
        : capturedValue(inner, owner, lookup, changed, false);
    if (identifier?.type !== 'identifier' || !value) return;
    const range = nodeToCapture('@reference.value-ref', identifier).range;
    pending.push({
      root,
      call,
      shorthand: inner.type === 'shorthand_property_identifier' ? inner : undefined,
      key: literalValueKey(range, key),
      target: typeof value === 'string' ? value : canonicalTypeScriptName(value.text),
    });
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
      // A data property can mutate sibling values via its receiver.
      invoked ??= new Set();
      invoked.add(root.id);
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
        pending.push({ root, call, inner: root });
    } else if (value?.type === 'method_definition') {
      pending.push({ root, call, inner: root });
    } else unsafe.add(root.id);
  }

  function inspectField(node: SyntaxNode, root: SyntaxNode, owner: Scope) {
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
      propertyName(field.childForFieldName('property') ?? field.childForFieldName('index')) ??
      ((method?.type === 'new_expression' || method?.type === 'variable_declarator') &&
        indexedCalls?.get(
          sourceRangeKey(nodeToCapture('@reference.call.constructor', method).range),
        )?.name);
    if (!key) {
      unsafe.add(root.id);
      return;
    }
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
    inspectNestedMethod(root, inner, method, call);
  }

  function inspectNestedMethod(
    root: SyntaxNode,
    inner: SyntaxNode,
    method: SyntaxNode,
    call: SyntaxNode,
  ) {
    if (unsafe.has(inner.id)) return;
    if (!fields.has(inner.id)) fields.set(inner.id, literalBindings(inner));
    const member = propertyName(method.childForFieldName('property'));
    if (member && literalCallable(fields.get(inner.id)?.get(member))?.type === 'method_definition')
      pending.push({ root, call, inner });
  }

  function recordLiteralCall(call: SyntaxNode, inner: SyntaxNode) {
    const site = syntheticCapture('@reference.call.member', call, '').range;
    facts.nestedLiterals ??= {};
    facts.nestedLiterals[sourceRangeKey(site)] = syntheticCapture('@scope.object', inner, '').range;
  }

  function linkWriters(root: SyntaxNode, owner: Scope, copy?: LiteralCopy<Scope>) {
    if (!writers || linked?.has(root.id)) return;
    const entries = fields.get(root.id);
    if (!entries) return;
    linked ??= new Set();
    linked.add(root.id);
    const connect = (field: SyntaxNode, key: string) => {
      const source = literalCallable(field);
      if (source?.type !== 'identifier' && source?.type !== 'shorthand_property_identifier') return;
      const name = canonicalTypeScriptName(source.text);
      const group = writers?.get(name);
      if (!group) return;
      const scope = lookup(copy?.owner ?? owner, name);
      const writer = scope && group.get(scope);
      if (!writer || changed.get(scope)?.get(name)?.reassigned) return;
      noteReceiver(root.id, writer, key);
      // An earlier receiver use can publish this object through another method.
      const effects = mutations?.get(root.id + ':');
      if (effects && unsafe.has(root.id)) effects.unknownAt = 0;
    };
    entries.forEach(connect);
    copy?.data?.forEach(connect);
  }

  function inspectReceiver(
    node: SyntaxNode,
    root: SyntaxNode,
    key: string | undefined,
    local: boolean,
  ) {
    const effects = mutations?.get(root.id + ':');
    if (!effects) return;
    if (key && mutations?.get(root.id + ':' + key)?.external) return;
    const method =
      key && literalCallable(fields.get(root.id)?.get(key))?.type === 'method_definition';
    // An opaque invocation (including valueOf) can expose this receiver.
    if (!method)
      effects.unknownAt = Math.min(effects.unknownAt ?? Infinity, local ? node.startIndex : 0);
    if (!key || !node.parent || (!method && !effects.keys.has(key) && !effects.keys.has(undefined)))
      return;
    const call = outerParenthesizedExpression(node.parent).parent;
    if (call) pending.push({ root, call, key, local });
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
    if (field?.type === 'method_definition') return useSource ? installed : root;
    if (field?.type === 'identifier' || field?.type === 'shorthand_property_identifier')
      return field;
  }

  // A write to another data property does not replace this method.
  // Only the first call through a private name has a proven receiver.
  function firstPrivateMethod(
    root: SyntaxNode,
    copy: LiteralCopy<Scope> | undefined,
    member: SyntaxNode,
    call: SyntaxNode,
  ) {
    if (!copy?.writes || copy.nested || copy.blockedAt !== member.startIndex) return;
    const key = literalMemberName(member);
    if (!key || root.endIndex > call.startIndex) return;
    const first = copy.writes[0];
    if (first.at < call.startIndex) {
      const left = first.write?.childForFieldName('left');
      const edit = left && callableSource(left, false);
      if (
        copy.writes.length !== 1 ||
        !edit?.key ||
        edit.key === key ||
        edit.receiver !== first.name
      )
        return;
    }
    const field = assignmentFields(root)?.get(key);
    if (field?.type === 'method_definition') recordLiteralCall(call, root);
  }

  function exposedCall(
    node: SyntaxNode,
    root: SyntaxNode,
    scope: Scope,
    owner: Scope,
    edit?: Change,
    copy?: LiteralCopy<Scope>,
  ) {
    const direct = edit?.escapeCount ? edit.at : undefined;
    const at = copy ? copy.exposedAt : direct;
    if (at === undefined && !copy?.writes) return;
    const member = node.parent;
    if (member?.childForFieldName('object')?.id !== node.id || !invokesMember(member)) return;
    const decl = unannotatedLiteral(root, hasDeclaredType);
    const call = outerParenthesizedExpression(member).parent;
    if (!call || decl?.parent?.parent?.type !== 'statement_block') return;
    const source = copy ? copy.installed : edit?.installed;
    const local = scope === owner && (!copy || copy.owner === owner);
    if (at === undefined) return firstPrivateMethod(root, local ? copy : undefined, member, call);
    if (!source && local && at > node.startIndex) return;
    const proved = source && local && !lookup(owner, 'Object');
    const target = proved ? installedData(root, source, member, call, copy) : null;
    publishExposedCall(call, target);
  }

  function publishExposedCall(call: SyntaxNode, target: SyntaxNode | null | undefined) {
    if (target?.type === 'object') return recordLiteralCall(call, target);
    facts.changedLiteralCalls ??= {};
    const site = syntheticCapture('@reference.call.member', call, '').range;
    facts.changedLiteralCalls[sourceRangeKey(site)] = target
      ? {
          name: canonicalTypeScriptName(target.text),
          at: nodeToCapture('@reference.name', target).range,
        }
      : null;
  }

  function inspectUse(node: SyntaxNode, scope: Scope) {
    const name = canonicalTypeScriptName(node.text);
    const owner = lookup(scope, name);
    if (!owner) return;
    const root = objects.get(name)?.get(owner);
    if (!root) return;
    node = outerParenthesizedExpression(node);
    const copy = copied?.get(root.id);
    if (copy && node.parent && invokesMember(node.parent)) {
      const field = fields.get(root.id)?.get(literalMemberName(node.parent) ?? '');
      if (field?.type !== 'method_definition' || unsafe.has(root.id))
        copy.blockedAt = Math.min(copy.blockedAt, scope === owner ? node.startIndex : 0);
    }
    if (writers) linkWriters(root, owner, copy);
    const edit = changed.get(owner)?.get(name);
    const key =
      mutations &&
      recordInvocation(mutations, root.id, node, scope === owner, copy ? undefined : edit?.write);
    if (!fields.get(root.id)) return exposedCall(node, root, scope, owner, edit, copy);
    if (mutations)
      inspectReceiver(node, root, key, scope === owner || bodyOf(scope) === bodyOf(owner));
    if (!unsafe.has(root.id)) inspectField(node, root, owner);
  }

  function noteReceiver(root: number, effect: NamedWriter | undefined, installed?: string) {
    if (!effect) return;
    mutations ??= new Map();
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
      if (effect.getter) mutation.getter = true;
      if (effect.write) {
        // One named function may be installed on different local receivers.
        const value = name && !mutation.keys.size && effect.replacement;
        mutation.replacement = value ? { ...value } : undefined;
        mutation.keys.add(effect.key);
      } else if (name) {
        const key = effect.key ?? '';
        mutation.delegate = mutation.delegate === undefined || mutation.delegate === key ? key : '';
      }
      mutations.set(id, mutation);
    }
  }

  function recordNamedWriter(use: Extract<LiteralUse<Scope>, { declaration: Scope }>) {
    const write = writtenMethod(use.node, use.method);
    if (!write?.write) return;
    writers ??= new Map();
    const group = writers.get(write.name) ?? new Map<Scope, NamedWriter | undefined>();
    // Multiple writes still invalidate the old value. They provide no
    // single declaration with which to replace it.
    group.set(
      use.declaration,
      group.has(use.declaration) ? { ...write, key: undefined, replacement: undefined } : write,
    );
    writers.set(write.name, group);
  }

  // A closure declared before the literal can invoke its methods later.
  for (const use of uses) {
    if ('declaration' in use) recordNamedWriter(use);
    if (!('receiver' in use)) continue;
    noteReceiver(use.receiver, writtenMethod(use.node, use.method));
    const effects = mutations?.get(use.receiver + ':');
    if (effects && unsafe.has(use.receiver)) effects.unknownAt = 0;
    unsafe.add(use.receiver);
  }
  for (const use of uses) {
    if ('scope' in use) inspectUse(use.node, use.scope);
  }
  const replaced = mutations && appliedWrites(mutations);
  function publishInvocation({ root, call, key, local }: Invocation) {
    const effects = mutations?.get(root.id + ':');
    const stable =
      local &&
      (effects?.unknownAt ?? Infinity) >= call.startIndex &&
      call.startIndex >= root.endIndex;
    if (!effects?.keys.has(key) && !effects?.keys.has(undefined)) {
      if (stable) recordLiteralCall(call, root);
      return;
    }
    const effect = replaced?.(root, key, false, local ? call.startIndex : Infinity);
    if (!effect) return;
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

  function publish(entry: (typeof pending)[number]) {
    if ('local' in entry) return publishInvocation(entry);
    if (unsafe.has(entry.root.id)) return;
    const direct = 'target' in entry && entry.call;
    if (!direct && invoked?.has(entry.root.id)) return;
    if ('target' in entry) {
      facts.literalValues ??= {};
      facts.literalValues[entry.key] = entry.target;
      if (direct && entry.shorthand) {
        shorthand ??= new Map();
        shorthand.set(entry.shorthand.id, entry.shorthand);
      }
    }
    const { call } = entry;
    const inner = 'inner' in entry ? entry.inner : entry.root;
    if (call && !unsafe.has(inner.id)) recordLiteralCall(call, inner);
  }
  for (const entry of pending) publish(entry);
  return { replaced, shorthand };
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
  const changed = firstAliasWrites(writes ?? [], lookup);
  let copied: Map<number, LiteralCopy<Scope>> | undefined;
  const unsafeBind = new Map<Scope, Set<string>>();
  let unsafeMemberBind: Set<number> | undefined;
  const registrations = new Map<string, Capture | null>();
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

  function recordObject(
    node: SyntaxNode,
    scope: Scope,
    name: SyntaxNode,
    value: SyntaxNode,
    mutable: boolean,
    change: Change | undefined,
  ) {
    if (!mutable) rememberObject(canonicalTypeScriptName(name.text), scope, value);
    if (
      !mutable &&
      change?.read &&
      literals?.returned &&
      node.parent?.parent?.type !== 'export_statement'
    )
      passedLiteral(literals.returned, change.read, value);
    if (
      (change?.escaped && !change.installed) ||
      (!mutable && change?.reassigned) ||
      node.parent?.parent?.type === 'export_statement'
    )
      return;
    const entries = literalBindings(value);
    // A property write invalidates a literal's saved values, but the same
    // private receiver still owns its initial registrations.
    if (!mutable && !change) fields.set(value.id, entries);
    localRegistrations(name, entries, registrations);
    if (change?.replacements)
      for (const replacement of change.replacements)
        localRegistrations(name, replacement, registrations);
  }

  // A write through either name can replace the method. Keep assignments to
  // that receiver eligible without accepting unrelated field registrations.
  function guardMethods(scope: Scope, copy: string, entries: Map<string, SyntaxNode>) {
    const keys = new Set<string>();
    for (const [name, member] of entries) {
      const value = literalCallable(member);
      if (value && (value.type === 'method_definition' || callableKinds.has(value.type)))
        keys.add(name);
    }
    if (!keys.size || !literals) return;
    literals.changedMethods ??= new Map();
    const owners = literals.changedMethods.get(copy) ?? new Map();
    owners.set(scope, keys);
    literals.changedMethods.set(copy, owners);
  }

  function registerCopy(
    literal: SyntaxNode,
    copies: readonly SyntaxNode[],
    entries: Map<string, SyntaxNode>,
  ) {
    const owner = literal.parent?.childForFieldName('name');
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

  // Each const initializer consumes one escape of its source. Only join
  // the names after every escape in the group has a private destination.
  let pending: Map<number, { remaining: number; names: SyntaxNode[] }> | undefined;
  function joinCopies(literal: SyntaxNode, name: SyntaxNode, source: Change, copy?: Change) {
    pending ??= new Map();
    let group = pending.get(literal.id);
    if (!group) {
      group = { remaining: source.escapeCount, names: [] };
      pending.set(literal.id, group);
    }
    group.names.push(name);
    group.remaining += (copy?.installed ? 0 : (copy?.escapeCount ?? 0)) - 1;
    if (group.remaining !== 0) return;
    const methods = literalBindings(literal);
    if (methods) registerCopy(literal, group.names, methods);
  }

  function recordLiteralCopy(scope: Scope, name: SyntaxNode, value: SyntaxNode, edit?: Change) {
    const copy = canonicalTypeScriptName(name.text);
    if (!literals?.names?.has(copy)) return;
    const source = canonicalTypeScriptName(value.text);
    const owner = lookup(scope, source);
    if (owner === undefined) return;
    const change = changed.get(owner)?.get(source);
    if (!change?.escapeCount || change.reassigned) return;
    const literal = objects.get(source)?.get(owner);
    if (!literal || literal.endIndex > value.startIndex) return;
    if (
      !unannotatedLiteral(literal, hasDeclaredType) ||
      !unannotatedLiteral(value, hasDeclaredType)
    )
      return;
    // A published alias retains the literal's method declarations. Its
    // property values can be replaced by code outside the module.
    const published = name.parent?.parent?.parent?.type === 'export_statement';
    if (published && (edit || change.written || change.soleEscape !== value.startIndex)) return;
    copied ??= new Map();
    let history = copied.get(literal.id);
    if (!history) {
      history = { owner, literal, initializers: new Set(), blockedAt: Infinity };
      copied.set(literal.id, history);
    }
    history.initializers.add(value.startIndex);
    rememberObject(copy, scope, literal);
    if (edit?.escaped || pending?.has(literal.id) || change.escapeCount > 1) {
      return joinCopies(literal, name, change, edit);
    }
    if (change.soleEscape !== value.startIndex) return;
    // Sharing a method declaration does not prove an escaped data value.
    const methods = literalBindings(literal);
    if (!methods) return;
    if (published) history.blockedAt = 0;
    else registerCopy(literal, [name], methods);
    if (edit || change.written) return guardMethods(scope, copy, methods);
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
    fields.set(id, methods);
  }

  function recordWrapper(value: SyntaxNode, scope: Scope, node = value) {
    const method = value.childForFieldName('function');
    const member = method && callableSource(method, false);
    if (member)
      aliases.push({ node, scope, name: member.source, alias: member, wrapper: value.id });
  }

  function recordAlias(
    node: SyntaxNode,
    scope: Scope,
    name: SyntaxNode,
    value: SyntaxNode,
    change: Change | undefined,
  ) {
    if (value.type === 'identifier') recordLiteralCopy(scope, name, value, change);
    const alias = callableSource(value, allowBind);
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

  function collectDeclaration(node: SyntaxNode, scope: Scope) {
    const name = node.childForFieldName('name');
    if (name?.type !== 'identifier') return;
    const kind = node.parent?.firstChild?.type;
    const change = changed.get(scope)?.get(canonicalTypeScriptName(name.text));
    if (kind !== 'const' && kind !== 'let') return;
    let value = propertyValueNode(node.childForFieldName('value') ?? undefined);
    if (!value) return;
    if (kind === 'const') value = immediateObjectResult(value) ?? value;
    if (value.type === 'object') recordObject(node, scope, name, value, kind === 'let', change);
    if (kind === 'let' && change?.reassigned) {
      if (valueAliases)
        delete valueAliases[sourceRangeKey(nodeToCapture('@type-binding.alias', node).range)];
      if (value.type === 'identifier') change.initial = value;
      return;
    }
    checkValueAlias(node, scope);
    if (kind === 'const' && value.type !== 'object') recordAlias(node, scope, name, value, change);
  }
  for (const { node, scope } of declarations) collectDeclaration(node, scope);
  if (copied && writes) groupPropertyWrites(writes, lookup, objects, copied, literals?.returned);
  const direct = literals?.defaultWrapper;
  if (direct) recordWrapper(direct.node, direct.scope);
  const nested =
    receiverFacts && literals?.uses && objects.size
      ? captureNestedLiterals(
          literals.uses,
          literals.bodyOf,
          lookup,
          objects,
          fields,
          receiverFacts,
          changed,
          hasDeclaredType,
          literals.indexedCalls,
          copied,
        )
      : undefined;
  if (!aliases.length && !registrations.size) return;
  const copies = new Map<string, CaptureMatch | null>();
  function copyTarget(
    { node, name, alias }: Alias,
    literal: SyntaxNode | undefined,
    origin: Scope,
    write?: SyntaxNode,
    writer?: string,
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
      target = literalCallable(selected);
      if (target && write) target = assignedCallable(write, node, writer ?? receiver, key);
      if (target?.type === 'method_definition' || (target && callableKinds.has(target.type)))
        qualified = key;
    } else if (!literal && bound && !key?.includes('.')) {
      target = source;
      qualified = key;
    }
    if (target && !qualified) target = capturedValue(target, origin, lookup, changed, bound);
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
  function copyChange(
    copy: LiteralCopy<Scope>,
    { node, scope }: Alias,
    owner: Scope,
  ): PropertyChange | undefined {
    const at = node.startIndex;
    if (copy.blockedAt <= at || (scope !== owner && copy.blockedAt < Infinity)) return { at: 0 };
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
    return copy ? copyChange(copy, entry, copy.owner) : original;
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
    if (!invoked)
      return change?.write && copyTarget(entry, literal, scope, change.write, change.name);
    if (invoked === true) return;
    // A call blocks ordinary copies, but a proven mutator still has to
    // compete with writes through every private name for this receiver.
    const copy = copied?.get(literal.id);
    if (copy?.nested || (copy?.exposedAt ?? Infinity) <= node.startIndex) return;
    const origin = copy?.owner ?? scope;
    if (!copy?.writes) return copyReplacement(entry, origin, invoked);
    if (copy.writes.length !== 1 || !invoked.statement) return;
    const { at, write, name: writer } = copy.writes[0];
    if (at >= node.startIndex) return copyReplacement(entry, origin, invoked);
    if (!write || !assignedCallable(write, node, writer, alias.key)) return;
    return at >= invoked.statement.endIndex
      ? copyTarget(entry, literal, scope, write, writer)
      : copyReplacement(entry, origin, invoked);
  }

  function copyReplacement(
    { node, name, scope, alias }: Alias,
    origin: Scope,
    invoked: LiteralReplacement,
  ) {
    // The writer reads this binding at invocation time.
    const key = canonicalTypeScriptName(invoked.value.text);
    const owner = lookup(scope, key);
    if (!owner || key === 'arguments' || lookup(origin, key) !== owner) return;
    if (invoked.method.type === 'function_declaration') {
      const id = invoked.method.childForFieldName('name');
      const declaration = id && lookup(scope, canonicalTypeScriptName(id.text));
      if (!declaration || lookup(declaration, key) !== owner) return;
    }
    const edit = changed.get(owner)?.get(key);
    if (edit?.reassigned || (alias.bound && edit)) return;
    return aliasCopy(node, name, invoked.value);
  }

  function copiedCallable(entry: Alias, origin: Scope, literal: SyntaxNode | undefined) {
    const { node, scope, alias } = entry;
    const initial = changed.get(origin)?.get(alias.receiver);
    if (!literal && initial?.reassigned) return savedReceiver(entry, origin, initial);
    const change = extractionChange(entry, literal, initial);
    const modified = change && (origin !== scope || change.at <= node.startIndex);
    const invoked =
      literal &&
      alias.key &&
      nested?.replaced?.(
        literal,
        alias.key,
        !!(modified && change.write),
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
  if (nested?.shorthand) return { copies, registrations, shorthand: nested.shorthand };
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
  function registeredProperty(match: CaptureMatch) {
    const declaration = match['@declaration.name'];
    const origin = declaration && registrations?.get(sourceRangeKey(declaration.range));
    if (origin?.name === '@declaration.property-owner-origin')
      return { ...match, '@declaration.property-owner-origin': origin };
    const value = match['@reference.value-ref'];
    if (!value || !match['@reference.property-key']) return match;
    const owner = registrations?.get(sourceRangeKey(value.range));
    if (owner === null) {
      // The value is referenced in a private setter, but cannot reach a reader.
      const name = match['@reference.name'];
      return name ? { '@reference.value-ref': value, '@reference.name': name } : undefined;
    }
    if (!owner || match['@reference.property-owner']) return match;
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
    copies.delete(id);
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
