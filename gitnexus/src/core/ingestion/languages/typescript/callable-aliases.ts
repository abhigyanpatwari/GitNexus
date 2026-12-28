import { outerReference, singleReturnExpression } from './default-factory.js';
import { MAX_CHAIN_DEPTH } from '../../utils/call-analysis.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';
import {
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
export type IndexedCalls = Map<string, { name: string; call: SyntaxNode } | undefined>;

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

// A literal consumed by a property access does not register its keys on
// unrelated receivers. A shorter path or a getter can expose the receiver.
export function directlyConsumedPropertyAlias(key: SyntaxNode): boolean {
  const field = key.parent;
  const object = field?.type === 'pair' ? field.parent : field;
  if (object?.type !== 'object') return false;
  let value = outerReference(object);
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

/** The scope query captures shorthand and a bare identifier paired
 * with a property identifier. Other keys and wrapped values need a read. */
export function immediateLiteralMember(callee: SyntaxNode | undefined) {
  const field = immediateLiteralField(callee);
  if (!field) return;
  const value = literalCallable(field);
  if (value?.type !== 'identifier' && value?.type !== 'shorthand_property_identifier') return;
  const captured =
    field.id === value.id ||
    (field.childForFieldName('key')?.type === 'property_identifier' &&
      field.childForFieldName('value')?.id === value.id);
  return { value, captured };
}

export function literalBindings(object: SyntaxNode) {
  const fields = new Map<string, SyntaxNode>();
  for (const field of object.namedChildren) {
    if (field.isExtra) continue;
    const shorthand = field.type === 'shorthand_property_identifier';
    const key = propertyName(
      shorthand ? field : (field.childForFieldName('key') ?? field.childForFieldName('name')),
    );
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
  for (const field of fields.values()) {
    const value = literalCallable(field);
    if (value?.type === 'identifier' || value?.type === 'shorthand_property_identifier')
      records.set(sourceRangeKey(nodeToCapture('@reference.value-ref', value).range), capture);
  }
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
  name: string;
  scope: Scope;
  at: number;
  assignment?: true;
  /** Only a new, local receiver with known fields can keep a private binding. */
  replacement?: Map<string, SyntaxNode>;
  write?: SyntaxNode;
};

type Change = {
  at: number;
  reassigned: boolean;
  escaped: boolean;
  written: boolean;
  soleEscape?: number;
  initialFields?: Map<string, SyntaxNode>;
  replacements?: Map<string, SyntaxNode>[];
  initial?: SyntaxNode;
  write?: SyntaxNode;
};

function onlyEscape(
  previous: Change | undefined,
  write: SyntaxNode | undefined,
  local: boolean,
  at: number,
) {
  if (write) return previous?.soleEscape;
  if (local && !previous?.escaped) return at;
}

function firstAliasWrites<Scope>(
  writes: readonly AliasWrite<Scope>[],
  lookup: (scope: Scope, name: string) => Scope | undefined,
) {
  const changed = new Map<Scope, Map<string, Change>>();
  for (const { name, scope, at, assignment, write, replacement } of writes) {
    const owner = lookup(scope, name);
    if (!owner) continue;
    const first = changed.get(owner) ?? new Map<string, Change>();
    const previous = first.get(name);
    let replacements = previous?.replacements;
    if (replacement?.size) {
      replacements ??= [];
      replacements.push(replacement);
    }
    // A closure may run before or after the writer, irrespective of source order.
    first.set(name, {
      at: owner === scope ? Math.min(previous?.at ?? at, at) : 0,
      reassigned: !!assignment || !!previous?.reassigned,
      written: !!write || !!previous?.written,
      soleEscape: onlyEscape(previous, write, owner === scope, at),
      escaped: !write || (!!assignment && !replacement) || !!previous?.escaped,
      replacements,
      write: !previous && owner === scope ? write : undefined,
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
  readonly uses?: readonly LiteralUse<Scope>[];
  readonly names?: ReadonlySet<string>;
  /** Candidate invocations. A stable private receiver supplies the method. */
  readonly wrappers?: Map<number, SyntaxNode | undefined>;
  readonly defaultWrapper?: { node: SyntaxNode; scope: Scope };
  changedMethods?: Map<string, Map<Scope, Set<string>>>;
}

export type LiteralUse<Scope> =
  | { node: SyntaxNode; scope: Scope }
  | { receiver: number; node: SyntaxNode; method?: SyntaxNode };

type MutationWindow = { first: number; afterWrite: number };
type MethodMutation = MutationWindow & {
  root: number;
  keys: Set<string | undefined>;
  delegate?: string;
};

function invokesMember(member: SyntaxNode) {
  const target = outerParenthesizedExpression(member);
  const call = target.parent;
  return call?.type === 'call_expression' && call.childForFieldName('function')?.id === target.id;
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
  const name =
    field && propertyName(field.childForFieldName('name') ?? field.childForFieldName('key'));
  const key = propertyName(
    member.childForFieldName('property') ?? member.childForFieldName('index'),
  );
  if (name) return { name, key, write };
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
  if (!invokesMember(member)) return;
  const name = propertyName(
    member.childForFieldName('property') ?? member.childForFieldName('index'),
  );
  let span = methods.get(root + ':' + (name ?? ''));
  // A known receiver call can invoke another mutator. Bound the work by
  // using the literal's possible keys instead of walking the call chain.
  if (span?.delegate !== undefined && methods.has(root + ':' + span.delegate))
    span = methods.get(root + ':');
  if (!span) return;
  const at = local ? node.startIndex : 0;
  span.first = Math.min(span.first, at);
  if (!local || (explicitWrite && at >= explicitWrite.endIndex))
    span.afterWrite = Math.min(span.afterWrite, at);
}

/** Fold each method once, irrespective of its call count. A closure or
 * a computed write can invalidate a copy without identifying its new target. */
function appliedWrites(methods: ReadonlyMap<string, MethodMutation>) {
  const changes = new Map<number, Map<string | undefined, MutationWindow>>();
  for (const { root, first, afterWrite, keys } of methods.values()) {
    if (first === Infinity) continue;
    const times = changes.get(root) ?? new Map<string | undefined, MutationWindow>();
    for (const key of keys) {
      const span = times.get(key) ?? { first, afterWrite };
      span.first = Math.min(span.first, first);
      span.afterWrite = Math.min(span.afterWrite, afterWrite);
      times.set(key, span);
    }
    changes.set(root, times);
  }
  return (root: number, key: string, afterWrite: boolean, before: number) => {
    const times = changes.get(root);
    if (!times) return false;
    const reaches = (span?: MutationWindow) => {
      const at = afterWrite ? span?.afterWrite : span?.first;
      return at !== undefined && at < Infinity && at <= before;
    };
    return reaches(times.get(key)) || reaches(times.get(undefined));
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
  lookup: (scope: Scope, name: string) => Scope | undefined,
  objects: Map<string, Map<Scope, SyntaxNode>>,
  fields: Map<number, ReturnType<typeof literalBindings>>,
  facts: ReceiverFacts,
  changed: Map<Scope, Map<string, Change>>,
  hasDeclaredType?: (declaration: SyntaxNode) => boolean,
) {
  const unsafe = new Set<number>();
  let mutations: Map<string, MethodMutation> | undefined;
  const pending: Array<
    | { root: SyntaxNode; key: string; target: string }
    | { root: SyntaxNode; call: SyntaxNode; inner: SyntaxNode }
  > = [];
  function recordDataProperty(root: SyntaxNode, owner: Scope, key: string, inner: SyntaxNode) {
    const declaration = unannotatedLiteral(root, hasDeclaredType);
    if (!declaration) return;
    const identifier = declaration.childForFieldName('name');
    const value =
      inner.type === 'member_expression'
        ? qualifiedHeritageName(inner)
        : capturedValue(inner, owner, lookup, changed, false);
    if (identifier?.type !== 'identifier' || !value) return;
    const range = nodeToCapture('@reference.value-ref', identifier).range;
    pending.push({
      root,
      key: literalValueKey(range, key),
      target: typeof value === 'string' ? value : canonicalTypeScriptName(value.text),
    });
  }

  function inspectDirectMethod(root: SyntaxNode, call: SyntaxNode, field: SyntaxNode | undefined) {
    const raw = field?.childForFieldName('value');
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
    } else if (literalCallable(field)?.type === 'method_definition') {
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
    const key = propertyName(
      field.childForFieldName('property') ?? field.childForFieldName('index'),
    );
    if (!key) {
      unsafe.add(root.id);
      return;
    }
    const entry = fields.get(root.id)?.get(key);
    if (direct) return inspectDirectMethod(root, direct, entry);
    if (!call && literalCallable(entry)?.type === 'method_definition') return;
    const inner =
      entry?.type === 'shorthand_property_identifier' ? entry : entry?.childForFieldName('value');
    if (
      inner?.type === 'identifier' ||
      inner?.type === 'shorthand_property_identifier' ||
      (inner?.type === 'member_expression' && method?.type === 'new_expression')
    ) {
      recordDataProperty(root, owner, key, inner);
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

  function inspectUse(node: SyntaxNode, scope: Scope) {
    const name = canonicalTypeScriptName(node.text);
    const owner = lookup(scope, name);
    if (!owner) return;
    const root = objects.get(name)?.get(owner);
    if (!root) return;
    if (mutations)
      recordInvocation(
        mutations,
        root.id,
        node,
        scope === owner,
        changed.get(owner)?.get(name)?.write,
      );
    if (!unsafe.has(root.id) && fields.get(root.id)) inspectField(node, root, owner);
  }

  function noteReceiver(root: number, node: SyntaxNode, method?: SyntaxNode) {
    const effect = writtenMethod(node, method);
    if (!effect) return;
    mutations ??= new Map();
    // An unresolved call key may select any mutating method of this literal.
    for (const name of [effect.name, '']) {
      const id = root + ':' + name;
      const mutation: MethodMutation = mutations.get(id) ?? {
        root,
        keys: new Set<string | undefined>(),
        first: Infinity,
        afterWrite: Infinity,
      };
      if (effect.write) mutation.keys.add(effect.key);
      else if (name) {
        const key = effect.key ?? '';
        mutation.delegate = mutation.delegate === undefined || mutation.delegate === key ? key : '';
      }
      mutations.set(id, mutation);
    }
  }

  // A closure declared before the literal can invoke its methods later.
  for (const use of uses) {
    if (!('receiver' in use)) continue;
    unsafe.add(use.receiver);
    noteReceiver(use.receiver, use.node, use.method);
  }
  for (const use of uses) {
    if (!('receiver' in use)) inspectUse(use.node, use.scope);
  }
  for (const entry of pending) {
    if (unsafe.has(entry.root.id)) continue;
    if ('target' in entry) {
      facts.literalValues ??= {};
      facts.literalValues[entry.key] = entry.target;
      continue;
    }
    const { call, inner } = entry;
    if (unsafe.has(inner.id)) continue;
    const site = syntheticCapture('@reference.call.member', call, '').range;
    facts.nestedLiterals ??= {};
    facts.nestedLiterals[sourceRangeKey(site)] = syntheticCapture('@scope.object', inner, '').range;
  }
  return mutations && appliedWrites(mutations);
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
  const unsafeBind = new Map<Scope, Set<string>>();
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
      change?.escaped ||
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

  // Accept the initializer as the only escape. Both names then share the
  // existing literal checks for dynamic fields, receiver writes and calls.
  function recordLiteralCopy(scope: Scope, name: SyntaxNode, value: SyntaxNode, edited: boolean) {
    const copy = canonicalTypeScriptName(name.text);
    if (!literals?.names?.has(copy)) return;
    const source = canonicalTypeScriptName(value.text);
    const change = changed.get(scope)?.get(source);
    if (change?.soleEscape !== value.startIndex) return;
    const literal = objects.get(source)?.get(scope);
    if (!literal || literal.endIndex > value.startIndex) return;
    if (
      !unannotatedLiteral(literal, hasDeclaredType) ||
      !unannotatedLiteral(value, hasDeclaredType)
    )
      return;
    // Sharing a method declaration does not prove an escaped data value.
    const methods = literalBindings(literal);
    if (!methods) return;
    if (edited || change.written) return guardMethods(scope, copy, methods);
    for (const [key, field] of methods) {
      if (field.type === 'method_definition') continue;
      // Earlier extractions still see the initializer before this escape.
      change.initialFields ??= new Map();
      change.initialFields.set(key, field);
      methods.delete(key);
    }
    if (!methods.size) return;
    rememberObject(copy, scope, literal);
    fields.set(literal.id, methods);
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
    if (!change?.escaped && value.type === 'identifier')
      recordLiteralCopy(scope, name, value, !!change);
    const alias = callableSource(value, allowBind);
    if (alias) aliases.push({ node, scope, name, alias });
    else if (literals?.wrappers?.has(value.id)) recordWrapper(value, scope, node);
    // An extracted callable can have its own bind property installed.
    if (!change || alias?.bound) return;
    const receiver =
      value.type === 'identifier' ? canonicalTypeScriptName(value.text) : alias?.receiver;
    const owner = receiver && lookup(scope, receiver);
    if (receiver && owner) {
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
  const direct = literals?.defaultWrapper;
  if (direct) recordWrapper(direct.node, direct.scope);
  const replaced =
    receiverFacts && literals?.uses && objects.size
      ? captureNestedLiterals(
          literals.uses,
          lookup,
          objects,
          fields,
          receiverFacts,
          changed,
          hasDeclaredType,
        )
      : undefined;
  if (!aliases.length && !registrations.size) return;
  const copies = new Map<string, CaptureMatch | null>();
  function copyTarget(
    { node, name, alias }: Alias,
    literal: SyntaxNode | undefined,
    origin: Scope,
    write?: SyntaxNode,
  ) {
    const { receiver, source, bound, key } = alias;
    let target: SyntaxNode | undefined;
    let qualified: string | undefined;
    if (literal && key) {
      if (!fields.has(literal.id)) fields.set(literal.id, literalBindings(literal));
      const selected =
        fields.get(literal.id)?.get(key) ??
        changed.get(origin)?.get(receiver)?.initialFields?.get(key);
      target = literalCallable(selected);
      if (target && write) target = assignedCallable(write, node, receiver, key);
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

  function copiedCallable(entry: Alias, origin: Scope, literal: SyntaxNode | undefined) {
    const { node, scope, name, alias } = entry;
    const change = changed.get(origin)?.get(alias.receiver);
    if (!literal && change?.reassigned) return savedReceiver(entry, origin, change);
    const modified = change && (origin !== scope || change.at <= node.startIndex);
    const invoked =
      literal &&
      alias.key &&
      replaced?.(
        literal.id,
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
    if (modified || invoked) {
      // A stale member copy must not pick up a later, unrelated write.
      if (!literal) return;
      copies.set(sourceRangeKey(nodeToCapture('@callable-flow.destination', name).range), null);
      if (invoked || origin !== scope || !change?.write) return;
    }
    return copyTarget(entry, literal, origin, modified ? change.write : undefined);
  }

  function recordCopy(entry: Alias) {
    const { scope, alias } = entry;
    const { receiver, bound } = alias;
    const record = objects.get(receiver);
    if (!record && !bound) return;
    const origin = lookup(scope, receiver);
    if (!origin || (bound && unsafeBind.get(origin)?.has(receiver))) return;
    const fact = copiedCallable(entry, origin, record?.get(origin));
    if (fact) copies.set(sourceRangeKey(fact['@callable-flow.destination'].range), fact);
  }
  for (const entry of aliases) recordCopy(entry);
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
    const value = match['@reference.value-ref'];
    if (!value || !match['@reference.property-key']) return match;
    const owner = registrations?.get(sourceRangeKey(value.range));
    if (owner === null) {
      // The value is referenced in a private setter, but cannot reach a reader.
      const name = match['@reference.name'];
      return name ? { '@reference.value-ref': value, '@reference.name': name } : undefined;
    }
    return owner && !match['@reference.property-owner']
      ? { ...match, '@reference.property-owner': owner }
      : match;
  }
  function indexedMember(capture: CaptureMatch) {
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
  if (!copies) return;
  for (const copy of copies.values()) if (copy) out.push(copy);
}
