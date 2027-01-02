import type { Capture } from 'gitnexus-shared';
import {
  outerParenthesizedExpression,
  syntheticCapture,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import { canonicalTypeScriptName, methodPropertyName, unwrapLiteral } from './identifiers.js';
import { terminatesBranch } from './write-paths.js';

// A for-in variable receives a property name, never a collection element.
export const forOfQuery = `
(for_in_statement
  left: (identifier) @type-binding.name
  operator: "of"
  right: [
    (identifier) @type-binding.type
    (call_expression function: [(identifier) (member_expression) (subscript_expression)] @type-binding.type)
    (member_expression) @type-binding.type
  ]) @type-binding.alias
`;

/** Only await before the opening parenthesis selects the async iterator.
 * In for (await using item of items), await qualifies the resource. */
export function forAwait(loop: SyntaxNode): boolean {
  for (const token of loop.children) {
    if (token.type === '(') break;
    if (token.type === 'await') return true;
  }
  return false;
}

/** Store the weakest read that proves this constructor. The iterator object
 * itself never has the type of a yielded or returned value. */
export function generatorResultKey(scope: string, asynchronous: boolean, slot: GeneratorRead) {
  return (asynchronous ? 'async ' : '') + slot + ' ' + scope;
}

function iteratorProperty(member: SyntaxNode) {
  const key = member.childForFieldName('property');
  return key?.type === 'property_identifier'
    ? canonicalTypeScriptName(key.text)
    : methodPropertyName(member.childForFieldName('index'));
}

/** Only a yield statement can establish a direct output. A delegated
 * operand requires an independent check of its iterator elements. */
export function directYieldValue(statement: SyntaxNode, delegated = false) {
  if (statement.type !== 'expression_statement') return;
  const value = unwrapLiteral(statement.namedChildren.find((n) => !n.isExtra) ?? null);
  if (
    value?.type !== 'yield_expression' ||
    value.children.some((c) => c.type === '*') !== delegated
  )
    return;
  return unwrapLiteral(value.namedChildren.find((n) => !n.isExtra) ?? null);
}

export function emptyInvocation(node: SyntaxNode | null) {
  if (node?.type !== 'call_expression' || node.childForFieldName('type_arguments')) return;
  const args = node.childForFieldName('arguments');
  if (args?.type === 'arguments' && !args.namedChildCount)
    return node.childForFieldName('function');
}

/** A fresh iterator has not escaped or advanced. A later next() could
 * instead produce the return value or invoke a replacement method. */
export function freshIteratorStep(node: SyntaxNode | null) {
  node = unwrapLiteral(node);
  const awaited = node?.type === 'await_expression';
  const call = awaited ? unwrapLiteral(node.firstNamedChild) : node;
  if (!call) return;
  const next = emptyInvocation(call);
  if (!next || iteratorProperty(next) !== 'next') return;
  const producer = unwrapLiteral(next.childForFieldName('object'));
  if (producer?.type === 'identifier' || producer?.type === 'call_expression')
    return { producer, awaited, call };
}

export function iterationAdvance(member: SyntaxNode | undefined) {
  return (
    member &&
    iteratorProperty(member) === 'next' &&
    emptyInvocation(member.parent)?.id === member.id
  );
}

export function iterationResultRead(member: SyntaxNode | undefined) {
  // A bare truthiness guard on the saved step cannot write or expose it.
  if (member?.type === 'parenthesized_expression' && member.parent?.type === 'if_statement')
    return true;
  if (member?.type !== 'member_expression' && member?.type !== 'subscript_expression') return false;
  const property = iteratorProperty(member);
  if (property !== 'value' && property !== 'done') return false;
  const use = member.parent;
  if (use?.type === 'member_expression' || use?.type === 'subscript_expression')
    return use.parent?.childForFieldName('function')?.id === use.id;
  let condition = outerParenthesizedExpression(member);
  if (condition.parent?.type === 'binary_expression')
    condition = outerParenthesizedExpression(condition.parent);
  while (condition.parent?.childForFieldName('operator')?.type === '!')
    condition = outerParenthesizedExpression(condition.parent);
  return (
    condition.parent?.type === 'if_statement' &&
    condition.parent.childForFieldName('condition')?.id === condition.id
  );
}

function iteratorBranch(statement: SyntaxNode) {
  const branch = statement.parent?.type === 'statement_block' ? statement.parent : statement;
  const parent = branch.parent;
  if (parent?.type === 'if_statement' && parent.childForFieldName('consequence')?.id === branch.id)
    return { guard: parent, positive: true };
  if (parent?.type === 'else_clause' && parent.parent?.type === 'if_statement')
    return { guard: parent.parent, positive: false };
  let guard = statement.previousNamedSibling;
  while (guard?.isExtra || guard?.type === 'empty_statement') guard = guard.previousNamedSibling;
  if (
    guard?.type === 'if_statement' &&
    !guard.childForFieldName('alternative') &&
    terminatesBranch(guard.childForFieldName('consequence'))
  )
    return { guard, positive: false };
}

export type GeneratorRead = 'yield' | 'return' | 'present' | 'defined' | 'non-null' | 'unchecked';

function comparedStep(
  key: string | undefined,
  literal: string | undefined,
  equal: boolean,
  strict: boolean,
): GeneratorRead | null | undefined {
  if (key === 'done') {
    if (literal === 'true') return equal ? 'return' : 'yield';
    // The yield discriminant is optional. Excluding false still admits undefined.
    if (
      equal &&
      (literal === 'false' || literal === 'undefined' || (!strict && literal === 'null'))
    )
      return 'yield';
  }
  if (key !== 'value' || (literal !== 'null' && literal !== 'undefined')) return;
  // A proven empty arm short-circuits even an optional member call.
  if (equal) return null;
  if (!strict) return 'present';
  return literal === 'null' ? 'non-null' : 'defined';
}

function stepComparison(test: SyntaxNode, positive: boolean) {
  const op = test.childForFieldName('operator')?.type;
  if (op !== '===' && op !== '!==' && op !== '==' && op !== '!=') return;
  const left = unwrapLiteral(test.childForFieldName('left'));
  const right = unwrapLiteral(test.childForFieldName('right'));
  if (!left || !right) return;
  const direct = left.type === 'member_expression' || left.type === 'subscript_expression';
  const member = direct ? left : right;
  const value = (direct ? right : left).type;
  const equal = (op === '===' || op === '==') === positive;
  const kind = comparedStep(iteratorProperty(member), value, equal, op.length === 3);
  if (kind !== undefined) return { member, kind, requiresUndefined: value === 'undefined' };
}

function stepCondition(test: SyntaxNode | null, positive: boolean) {
  while (test?.childForFieldName('operator')?.type === '!') {
    positive = !positive;
    test = unwrapLiteral(test.childForFieldName('argument'));
  }
  if (!test) return;
  if (test.type === 'binary_expression') return stepComparison(test, positive);
  const property = iteratorProperty(test);
  if (property === 'value')
    return { member: test, kind: positive ? ('present' as const) : null, requiresUndefined: false };
  if (property !== 'done') return;
  const kind: GeneratorRead = positive ? 'return' : 'yield';
  return { member: test, kind, requiresUndefined: false };
}

function stepGuard(statement: SyntaxNode, receiver: SyntaxNode) {
  const branch = iteratorBranch(statement);
  if (!branch) return;
  const test = stepCondition(
    unwrapLiteral(branch.guard.childForFieldName('condition')),
    branch.positive,
  );
  if (!test || test.member.childForFieldName('object')?.text !== receiver.text) return;
  return {
    kind: test.kind,
    start: branch.guard.startIndex,
    requiresUndefined: test.requiresUndefined,
  };
}

export function iteratorValueReceiver(call: SyntaxNode) {
  const target = call.childForFieldName('function');
  if (target?.type !== 'member_expression' && target?.type !== 'subscript_expression') return;
  const member = target.childForFieldName('object');
  if (!member || iteratorProperty(member) !== 'value') return;
  const receiver = member.childForFieldName('object');
  if (!receiver) return;
  const guarded =
    receiver.type === 'identifier' && call.parent ? stepGuard(call.parent, receiver) : undefined;
  if (guarded?.kind === null) return;
  let kind: GeneratorRead = guarded?.kind ?? 'unchecked';
  if (kind !== 'yield' && kind !== 'return' && target.childForFieldName('optional_chain'))
    kind = 'present';
  return {
    receiver,
    kind,
    start: guarded?.start ?? call.startIndex,
    requiresUndefined: guarded?.requiresUndefined,
  };
}

export const ITERATOR_ALIAS_PREFIX = '__ITERATOR__:';
export const ITERABLE_FIELD_PREFIX = '__ITERABLE_FIELD__:';
export const iterableContainer =
  /^(Map|ReadonlyMap|Set|ReadonlySet|Array|ReadonlyArray|Iterable|IterableIterator|Generator|AsyncIterable|AsyncIterableIterator|AsyncGenerator)\s*</u;

/** A predicate overload can change the declared element owner. Accept only
 * ordinary boolean return annotations, constants and identity/truthiness
 * callbacks. In particular an inferred instanceof predicate is not identity. */
function tsFilterKeepsItem(call: SyntaxNode): boolean {
  if (call.childForFieldName('type_arguments')) return false;
  const callback = call.childForFieldName('arguments')?.firstNamedChild;
  if (callback?.type !== 'arrow_function' && callback?.type !== 'function_expression') return false;
  const result = callback.childForFieldName('return_type');
  if (result) return result.lastNamedChild?.text === 'boolean';
  const body = callback.childForFieldName('body');
  if (body?.type === 'true' || body?.type === 'false') return true;
  const first =
    callback.childForFieldName('parameter') ??
    callback.childForFieldName('parameters')?.firstNamedChild;
  const name = first?.type === 'required_parameter' ? first.childForFieldName('pattern') : first;
  if (name?.type !== 'identifier') return false;
  const negated =
    body?.childForFieldName('operator')?.type === '!' && body.childForFieldName('argument');
  const test =
    negated && negated.childForFieldName('operator')?.type === '!'
      ? negated.childForFieldName('argument')
      : body;
  return test?.type === 'identifier' && test.text === name.text;
}

function tsIteratorMember(object: SyntaxNode | null): string | undefined {
  if (object?.type === 'identifier') return object.text;
  if (object?.type !== 'member_expression') return;
  const owner = object.childForFieldName('object');
  const field = object.childForFieldName('property');
  if (
    (owner?.type === 'this' || owner?.type === 'identifier') &&
    field?.type === 'property_identifier'
  )
    return owner.text + '.' + field.text;
}

/** Separate the operation from the owner. Neither separator can occur in an identifier. */
function tsIteratorMethod(call: SyntaxNode): string | undefined {
  const callee = call.childForFieldName('function');
  if (callee?.type !== 'member_expression' && callee?.type !== 'subscript_expression') return;
  const property = iteratorProperty(callee);
  if (
    property !== 'keys' &&
    property !== 'values' &&
    property !== 'entries' &&
    property !== 'filter'
  )
    return;
  const object = tsIteratorMember(callee.childForFieldName('object'));
  if (!object) return;
  if (property === 'filter' && !tsFilterKeepsItem(call)) return 'filter?:' + object;
  return property + ':' + object;
}

export function tsIterationSource(loop: SyntaxNode): string | undefined {
  const right = loop.childForFieldName('right');
  if (right?.type !== 'call_expression') return tsIteratorMember(right);
  const callee = right.childForFieldName('function');
  if (callee?.type === 'identifier') return 'call:' + callee.text;
  const operation = tsIteratorMethod(right);
  if (operation) return operation;
  // The exact selected method supplies the type for user-defined iterators.
  const method = tsIteratorMember(callee);
  if (method) return 'call:' + method;
}

/** A local class may implement its own keys, entries or values method.
 * Its selected declaration can supply the item when the receiver isn't a built-in. */
export function captureIterationCall(
  grouped: Record<string, Capture>,
  loop: SyntaxNode,
  item: string,
): void {
  const call = loop.childForFieldName('right');
  if (call?.type !== 'call_expression' || !loop.childForFieldName('kind')) return;
  const lhs = grouped['@type-binding.name'];
  grouped['@call-result-assignment.lhs'] = { ...lhs, name: '@call-result-assignment.lhs' };
  grouped['@call-result-assignment.call'] = syntheticCapture(
    '@call-result-assignment.call',
    call,
    '',
  );
  grouped['@call-result-assignment.element'] = syntheticCapture(
    '@call-result-assignment.element',
    call,
    item,
  );
}

export function captureIteration(grouped: Record<string, Capture>, loop: SyntaxNode | undefined) {
  if (loop?.type === 'variable_declarator') {
    const text = grouped['@type-binding.type']?.text;
    if (!text?.includes('.') && !text?.includes('[')) return;
    const call = loop.childForFieldName('value');
    if (
      call?.type !== 'call_expression' ||
      loop.parent?.childForFieldName('kind')?.type !== 'const'
    )
      return;
    const source = tsIteratorMethod(call);
    if (source)
      grouped['@type.iterator'] = syntheticCapture(
        '@type.iterator',
        call,
        ITERATOR_ALIAS_PREFIX + canonicalTypeScriptName(source),
      );
    return;
  }
  if (loop?.type !== 'for_in_statement') return;
  const source = tsIterationSource(loop);
  if (!source) return;
  const prefix = forAwait(loop) ? '__ASYNC_ITEM__:' : '__ITEM__:';
  const item = prefix + canonicalTypeScriptName(source);
  // Leave a direct field (including a getter) to member resolution. A call
  // needs its selected method's return type when no built-in operation applies.
  if (loop.childForFieldName('right')?.type === 'member_expression') {
    grouped['@type.iterator'] = syntheticCapture('@type.iterator', loop, item);
    return;
  }
  grouped['@type.iteration'] = syntheticCapture('@type.iteration', loop, item);
  captureIterationCall(grouped, loop, item);
}
