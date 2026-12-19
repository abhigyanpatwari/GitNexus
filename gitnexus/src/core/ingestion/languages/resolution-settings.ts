import { compareCodeUnits } from '../../../lib/utils.js';

/** Serialize exact lookups independently of filesystem traversal order.
 * Leave each value intact, including arrays in search precedence order. */
export function* keyedSettings(kind: string, entries?: ReadonlyMap<string, unknown>) {
  if (!entries) return;
  for (const key of [...entries.keys()].sort(compareCodeUnits)) {
    yield [kind, key, entries.get(key)];
  }
}
