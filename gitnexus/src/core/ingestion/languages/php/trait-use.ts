import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';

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

const traitUsersByMro = new WeakMap<object, Map<string, readonly string[]>>();

/**
 * Every class or trait that composes `traitId`, directly or through another
 * trait, among those the index knows; empty when the builder's table is unknown.
 */
export function phpTraitUsers(mro: object, traitId: string): readonly string[] {
  const direct = directTraitUseByMro.get(mro);
  if (!direct) return [];
  const cached = traitUsersByMro.get(mro)?.get(traitId);
  if (cached) return cached;
  const users = [...direct.keys()].filter((id) => phpComposedTraits(mro, id)?.includes(traitId));
  const byTrait = traitUsersByMro.get(mro) ?? new Map<string, readonly string[]>();
  byTrait.set(traitId, users);
  traitUsersByMro.set(mro, byTrait);
  return users;
}

/**
 * The class `new self` constructs in a method declared by `declaringId` when the
 * call goes through `receiverId`. A class method names its own class. A trait
 * method is copied into each class that uses it, and `self` there is that
 * class: the first one on the receiver's `extends` chain that composes the trait
 * (a subclass that does not use the trait again gets its parent's copy).
 * `undefined` when no such class is known, as for a receiver typed as the trait.
 */
export function phpDeclaringSelf(
  declaringId: string,
  receiverId: string,
  indexes: ScopeResolutionIndexes,
): string | undefined {
  if (indexes.defs.get(declaringId)?.type !== 'Trait') return declaringId;
  const dispatch = indexes.methodDispatch;
  const chain = [receiverId, ...(dispatch.extendsOnlyMroFor?.(receiverId) ?? [])];
  return chain.find((id) => phpComposedTraits(dispatch.mroByOwnerDefId, id)?.includes(declaringId));
}
