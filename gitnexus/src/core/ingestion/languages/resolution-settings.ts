import { compareCodeUnits } from '../../../lib/utils.js';

/** Map keys have no lookup precedence. Keep the order of each value intact. */
export function sortedEntries<T>(entries: ReadonlyMap<string, T>): [string, T][] {
  return [...entries].sort(([left], [right]) => compareCodeUnits(left, right));
}

/** Serialize exact lookups independently of filesystem traversal order.
 * Leave each value intact, including arrays in search precedence order. */
export function* keyedSettings(kind: string, entries?: ReadonlyMap<string, unknown>) {
  if (!entries) return;
  for (const [key, value] of sortedEntries(entries)) yield [kind, key, value];
}
