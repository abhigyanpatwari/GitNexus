/**
 * Collect the transitive closure of traits reachable from the seed set.
 * BFS over `directTraitUse` until fixpoint. The `seen` set guards against
 * cycles (invalid PHP but defensively handled) and prevents duplicate
 * entries when multiple seeds converge on the same trait. Insertion order
 * is preserved — first-seen wins for MRO ordering.
 */
export function collectTransitiveTraits(
  seeds: readonly string[],
  directTraitUse: ReadonlyMap<string, readonly string[]>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const queue: string[] = [...seeds];
  while (queue.length > 0) {
    const t = queue.shift()!;
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    for (const next of directTraitUse.get(t) ?? []) {
      if (!seen.has(next)) queue.push(next);
    }
  }
  return out;
}

/**
 * The traits each class or trait names in its own `use` clauses, by the MRO the
 * builder returned: the MRO also lists the traits of every ancestor, so only this
 * tells a class that uses a trait from one that inherits a class using it.
 */
const directTraitUseByMro = new WeakMap<object, ReadonlyMap<string, readonly string[]>>();

export function rememberDirectTraitUse(
  mro: object,
  directTraitUse: ReadonlyMap<string, readonly string[]>,
): void {
  directTraitUseByMro.set(mro, directTraitUse);
}

/** The traits a class composes itself, directly or through other traits; undefined when unknown. */
export function phpComposedTraits(mro: object, classId: string): readonly string[] | undefined {
  const direct = directTraitUseByMro.get(mro);
  return direct && collectTransitiveTraits(direct.get(classId) ?? [], direct);
}
