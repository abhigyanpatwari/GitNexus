import { compareCodeUnits } from '../../compare.mjs';

/** Compare in a stable order without changing the project's graph or manifest arrays. */
export function ordered(values, compare = compareCodeUnits) {
  const result = Array.from(values);
  result.sort(compare);
  return result;
}
