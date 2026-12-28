import type { Capture } from 'gitnexus-shared';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { canonicalTypeScriptName, methodPropertyName } from './identifiers.js';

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

/** The yielded value belongs to iteration, never to the direct call result. */
export function generatorResultKey(scope: string, asynchronous: boolean) {
  return (asynchronous ? 'async yield ' : 'yield ') + scope;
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
  const key = callee.childForFieldName('property');
  const property =
    key?.type === 'property_identifier'
      ? canonicalTypeScriptName(key.text)
      : methodPropertyName(callee.childForFieldName('index'));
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
