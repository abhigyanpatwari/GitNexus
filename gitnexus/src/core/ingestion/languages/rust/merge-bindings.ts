import type { BindingRef } from 'gitnexus-shared';

const TIER: Record<BindingRef['origin'], number> = {
  local: 0,
  namespace: 1,
  import: 2,
  reexport: 3,
  wildcard: 4,
};

/**
 * An inline module's item the shared surface lifts into its file's module
 * scope. It is not in scope there: one private to its module (`self::m`) is
 * never visible, and any binding of the name the module really has (its own
 * item, an import, a glob such as `use m::*`) shadows the rest.
 */
const lifted = (binding: BindingRef): boolean =>
  binding.origin === 'local' && (binding.def.namespacePrefix ?? '') !== '';

export function rustMergeBindings(
  existing: readonly BindingRef[],
  incoming: readonly BindingRef[],
  _scopeId: string,
): BindingRef[] {
  const all = [...existing, ...incoming];
  const shadowed = all.some((binding) => !lifted(binding));
  const seen = new Set<string>();
  return all
    .filter((binding) => !(shadowed && lifted(binding)))
    .sort(
      (a, b) =>
        (TIER[a.origin] ?? 99) - (TIER[b.origin] ?? 99) || a.def.nodeId.localeCompare(b.def.nodeId),
    )
    .filter((binding) => {
      if (seen.has(binding.def.nodeId)) return false;
      if (binding.origin === 'local' && binding.def.restrictedVisibility?.startsWith('self::')) {
        return false;
      }
      seen.add(binding.def.nodeId);
      return true;
    });
}
