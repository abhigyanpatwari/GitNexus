/** Serialize operations sharing a native parser or database lease; stop on the first error. */
export function forEachSequential<T>(
  items: readonly T[],
  visit: (item: T) => Promise<unknown>,
): Promise<void> {
  return items.reduce(
    (pending, item) =>
      pending.then(async () => {
        await visit(item);
      }),
    Promise.resolve(),
  );
}
