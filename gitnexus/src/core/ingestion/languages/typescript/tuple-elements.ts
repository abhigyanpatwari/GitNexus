import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { withoutTypeComments } from '../../utils/type-parameters.js';
import { isNamedType, stripNullableUnion } from './interpret.js';
import { canonicalTypeSpelling, JS_IDENT_PART } from './identifiers.js';
import { writtenVoidParameter } from './argument-evidence.js';

const readonlyPrefix = /^readonly(?:\s+|(?=\[))/u;

/** Only a separate modifier or an applied ReadonlyArray identifies a readonly sequence.
 * A class named readonlyEntry still forms an ordinary mutable array. */
export function isReadonlySequence(spelling: string) {
  if (!spelling.startsWith('readonly') && !spelling.startsWith('ReadonlyArray')) return false;
  const type = withoutTypeComments(spelling);
  return readonlyPrefix.test(type) || /^ReadonlyArray\s*</u.test(type);
}

const tupleLabel = new RegExp(String.raw`^${JS_IDENT_PART}\s*(\?\s*)?:\s*`, 'u');

/** A tuple rest has positional slots. An array of tuples repeats one value. */
export function isWrittenTuple(spelling?: string | null): boolean {
  const tuple = spelling && withoutTypeComments(spelling).replace(readonlyPrefix, '');
  return (
    !!tuple?.startsWith('[') && tuple.endsWith(']') && (tuple === '[]' || !tuple.endsWith('[]'))
  );
}

/** The shared argument splitter handles nested types, comments and quoted commas. */
export function tupleElements(spelling: string, keepSuffix = false): readonly string[] | undefined {
  if (!spelling.startsWith('[') && !spelling.startsWith('readonly')) return;
  const tuple = withoutTypeComments(spelling).replace(readonlyPrefix, '');
  if (!tuple.startsWith('[')) return;
  if (/^\[\s*\]$/u.test(tuple)) return [];
  if (tuple.endsWith('[]')) return;
  const slots = typeApplicationArguments(tuple);
  if (!slots) return;
  const spread = slots.findIndex((slot) => slot.startsWith('...'));
  // Keep a marker when only the prefix is stable. Losing the spread
  // would make consumers mistake the prefix length for a fixed arity.
  if (!keepSuffix && spread !== -1 && spread !== slots.length - 1)
    slots.splice(spread, slots.length, '...');
  return slots.map((slot) => {
    const value = canonicalTypeSpelling(slot);
    if (value.startsWith('...')) return '...' + value.slice(3).trimStart().replace(tupleLabel, '');
    const label = tupleLabel.exec(value);
    if (!label) return value;
    return value.slice(label[0].length) + (label[1] ? '?' : '');
  });
}

export function writtenArrayElement(spelling: string): string | undefined {
  if (!spelling.endsWith('[]')) return;
  let item = withoutTypeComments(spelling).slice(0, -2).replace(readonlyPrefix, '').trim();
  // A grouped readonly modifier belongs to the nested array. Unwrap only
  // the current dimension, checking the remaining leaf before accepting it.
  let leaf = item;
  for (;;) {
    let end = leaf.length;
    while (leaf.endsWith('[]', end)) end -= 2;
    if (end !== leaf.length) leaf = leaf.slice(0, end).trimEnd();
    if (!leaf.startsWith('(') || !leaf.endsWith(')')) break;
    const nested = leaf.slice(1, -1).trim();
    if (leaf === item) item = nested;
    leaf = nested.replace(readonlyPrefix, '');
  }
  if (isNamedType(leaf) || tupleElements(leaf)) return item;
}

// A numeric parameter and an unmodified copy can select any slot. A mutable
// literal has type number, but its position still rules out an invalid read.
type WidenedIndex = `number@${string}`;
export type TupleIndex = number | 'number' | WidenedIndex;
export function widenedIndex(value: string | number | undefined): value is WidenedIndex {
  return typeof value === 'string' && value.startsWith('number@');
}

export const NUMBER_PARAMETER = 'parameter:number';
export const GUARDED_NUMBER_PARAMETER = 'optional:number';

export function isNumberParameter(value: string | undefined) {
  return (
    value === NUMBER_PARAMETER ||
    value === GUARDED_NUMBER_PARAMETER ||
    widenedIndex(value) ||
    value?.startsWith('optional:number@') === true
  );
}

function presentTupleType(value: string, guarded: boolean) {
  const present = value.endsWith('?') ? value.slice(0, -1) : value;
  const type = stripNullableUnion(present);
  // A saved '?' signifies undefined. An undefined-only check cannot remove null.
  if (!guarded && (type === 'null' || (type !== present && /\bnull\b/u.test(present)))) return;
  return type;
}

function outsideTuple(slots: readonly string[], key: string | number | undefined) {
  if (typeof key === 'string' && key.startsWith('optional:')) key = key.slice('optional:'.length);
  if (!widenedIndex(key) || key === 'number@*') return false;
  const position = Number(key.slice('number@'.length));
  if (!Number.isSafeInteger(position) || position < 0) return true;
  return position >= slots.length && !slots.at(-1)?.startsWith('...');
}

// A number can select any position. Optional and absent elements
// require a guarded read, even if every present slot has the same owner.
export function numericTupleElement(
  slots: readonly string[],
  guarded = false,
  key?: string | number,
) {
  if (outsideTuple(slots, key)) return;
  let common: string | undefined;
  let optional = false;
  for (const slot of slots) {
    const value = slot.startsWith('...') ? writtenArrayElement(slot.slice(3)) : slot;
    const type = value && presentTupleType(value, guarded);
    if (!type) return;
    if (type === 'undefined' || type === 'null') {
      optional = true;
      continue;
    }
    optional ||= type !== value;
    if (common && common !== type) return;
    common = type;
  }
  if (!tupleLeaf(common)) return;
  return optional ? common + '?' : common;
}

/** A leaf needs a single named owner. A nested tuple can feed another position. */
export function tupleElement(
  slots: readonly string[],
  index: number,
  rest = false,
  resolveAlias?: (name: string) => readonly string[] | string | undefined,
  acceptsRepeat?: () => boolean,
): string | undefined {
  // A tuple spread contributes positions, unlike an array spread which repeats one type.
  let seen: Set<readonly string[]> | undefined;
  let last = slots.at(-1);
  while (index >= slots.length - 1 && last?.startsWith('...')) {
    index -= slots.length - 1;
    const spread = last.slice(3);
    if (!spread) return;
    const nested = writtenArrayElement(spread) ?? tupleElements(spread) ?? resolveAlias?.(spread);
    if (typeof nested === 'string') {
      if (acceptsRepeat?.() === false) return;
      return rest ? spread : nested;
    }
    if (!nested || seen?.has(nested)) return;
    seen ??= new Set();
    seen.add(nested);
    slots = nested;
    last = slots.at(-1);
  }
  if (rest) return '[' + slots.slice(index).join(', ') + ']';
  return tupleLeaf(slots[index]);
}

function tupleLeaf(slot: string | undefined) {
  if (!slot) return;
  const element = slot.endsWith('?') ? slot.slice(0, -1) : slot;
  // A required slot can contain undefined. Its read needs the same
  // presence check as an optional slot, without changing tuple arity.
  if (element.includes('|')) {
    const present = presentTupleType(element, false);
    if (present && present !== element && isNamedType(present)) return present + '?';
  }
  if (isNamedType(element) || tupleElements(element) || writtenArrayElement(element)) return slot;
}

/** Keep the path until the source binding and imports are available. */
export const TUPLE_BINDING_PREFIX = '__ts_tuple_:';

export function tupleBinding(
  source: string,
  path: readonly TupleIndex[],
  rest: boolean | 'index',
  defaulted: string | undefined,
): string {
  const fallback = defaulted === undefined ? '' : '=' + defaulted;
  if (rest === 'index') return TUPLE_BINDING_PREFIX + '@' + path.join(',') + ':' + source;
  return TUPLE_BINDING_PREFIX + (rest ? '*' : '') + path.join(',') + fallback + ':' + source;
}

/** Whether a written rest can be empty without resolving its name in scope. */
export function writtenRestAllowsEmpty(rest: string): boolean | undefined {
  if (writtenArrayElement(rest)) return true;
  const slots = tupleElements(rest, true);
  if (!slots) return;
  let unknown = false;
  for (const slot of slots) {
    if (slot.endsWith('?') || writtenVoidParameter(slot)) continue;
    if (!slot.startsWith('...')) return false;
    if (!writtenArrayElement(slot.slice(3))) unknown = true;
  }
  return unknown ? undefined : true;
}
