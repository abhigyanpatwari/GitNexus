/**
 * Find the first nonmatching item from the previous lookup. Exponential
 * bracketing keeps a random lookup logarithmic. Source-ordered lookups on
 * the same postings advance in total linear work across the file.
 */
export function partitionPoint<T>(
  group: { readonly cursors: Map<readonly unknown[], number> },
  items: readonly T[],
  before: (item: T) => boolean,
): number {
  const cursor = group.cursors.get(items) ?? 0;
  let low: number;
  let high: number;
  if (cursor > 0 && !before(items[cursor - 1])) {
    low = 0;
    high = cursor - 1;
  } else {
    low = cursor;
    let step = 1;
    high = cursor;
    while (high < items.length && before(items[high])) {
      low = high + 1;
      high = Math.min(items.length, cursor + step);
      step *= 2;
    }
  }
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (before(items[middle])) low = middle + 1;
    else high = middle;
  }
  group.cursors.set(items, low);
  return low;
}
