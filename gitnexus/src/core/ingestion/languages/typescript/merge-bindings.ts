/**
 * TypeScript declaration-merging + LEGB precedence for the `mergeBindings`
 * hook.
 *
 * TypeScript has a unique wrinkle that Python / C# don't: **declaration
 * merging**. The same name can legally coexist in several "declaration
 * spaces" simultaneously:
 *
 *   - **value** space — `class X`, `function X`, `const X`, `var X`,
 *     `let X`, `enum X`, `namespace X` (adds runtime object)
 *   - **type**  space — `interface X`, `type X`, `class X`, `enum X`
 *   - **namespace** space — `namespace X`, `class X` (static-accessed
 *     members are reachable via dotted name)
 *
 * Classes and enums are unique in that each declaration occupies both
 * the value AND type spaces. This lets:
 *
 *     class Foo {}
 *     interface Foo { bar: number; }   // merges additional type members
 *     namespace Foo { export const X = 1; } // adds static-like value
 *
 * all coexist for the same name.
 *
 * ## Algorithm
 *
 * For each declaration space independently:
 *   1. Tier bindings by origin (lower wins):
 *        0 — `local`
 *        1 — `import` / `namespace` / `reexport`
 *        2 — `wildcard` (`export * from …`)
 *   2. Keep only bindings at the best (lowest) tier in that space.
 *
 * Then union survivors across spaces and dedupe by `DefId`.
 *
 * ## Shadowing examples
 *
 *   - `class Foo {}` + `function Foo() {}` in same scope → COMPILE ERROR
 *     in TS source, but if both reach us with distinct DefIds we keep
 *     both (value space has two locals at tier 0 — de-dup by nodeId
 *     preserves both). No worse than C#-style merge.
 *   - `class Foo {}` (local, value+type) + `import type { Foo } from './a'`
 *     (tier-1, type-only) → local wins in both type AND value spaces;
 *     the import is not kept.
 *   - `interface Foo {}` (local, type-only) + `import { Foo } from './a'`
 *     (tier-1, value+type) → local wins in type space; import wins in
 *     value space (local doesn't occupy it). Both kept.
 *   - `namespace Foo {}` (local, namespace+value) + `class Foo {}` (local,
 *     value+type) → both at tier 0 in their respective spaces, kept.
 *
 * An import can publish a value and a separate type through one declaration
 * path. Keep each target in its own namespace before applying precedence.
 */

import type { BindingRef, NodeLabel, SymbolDefinition } from 'gitnexus-shared';
import type { NamespaceMember } from '../../scope-resolution/scope/published-namespace-member.js';

/** Declaration spaces a TypeScript binding can occupy. */
type Space = 'value' | 'type' | 'namespace';

const TIER_LOCAL = 0;
const TIER_IMPORT = 1;
const TIER_WILDCARD = 2;
const TIER_UNKNOWN = 3;

function tierOf(b: BindingRef): number {
  switch (b.origin) {
    case 'local':
      return TIER_LOCAL;
    case 'reexport':
    case 'import':
    case 'namespace':
      return TIER_IMPORT;
    case 'wildcard':
      return TIER_WILDCARD;
    default:
      return TIER_UNKNOWN;
  }
}

/**
 * Map a `SymbolDefinition.type` (`NodeLabel`) to the set of TypeScript
 * declaration spaces the binding occupies.
 *
 * Unknown / unused labels default to `['value']` — the permissive choice,
 * matching legacy behavior where everything lives in a single flat bucket.
 */
function spacesOf(type: NodeLabel): readonly Space[] {
  switch (type) {
    // value-only
    case 'Function':
    case 'Method':
    case 'Variable':
    case 'Const':
    case 'Static':
    case 'Property':
    case 'Constructor':
    case 'Macro':
      return ['value'];

    // type-only
    case 'Interface':
    case 'Type':
    case 'TypeAlias':
    case 'Typedef':
    case 'Trait':
    case 'Annotation':
    case 'Decorator':
      return ['type'];

    // dual: value AND type
    case 'Class':
    case 'Enum':
    case 'Struct':
    case 'Record':
    case 'Union':
      return ['value', 'type'];

    // namespace AND value (namespaces introduce a runtime object AND a
    // named scope for static-style access)
    case 'Namespace':
    case 'Module':
      return ['namespace', 'value'];

    // catch-all — treat as value to match legacy permissive behavior
    default:
      return ['value'];
  }
}

// Keep the erased declaration attached to its published value across
// aliases and barrels. Two distinct export sources cannot form a pair.
const exportedTypes = new WeakMap<SymbolDefinition, SymbolDefinition>();
export function rememberExportedType(value: SymbolDefinition, type: SymbolDefinition): void {
  if (
    value.qualifiedName &&
    value.qualifiedName === type.qualifiedName &&
    value.filePath === type.filePath &&
    !spacesOf(value.type).includes('type')
  )
    exportedTypes.set(value, type);
}

export function exportedTypeCompanion(value: SymbolDefinition | undefined) {
  return value && exportedTypes.get(value);
}

function importTypeCompanions(bindings: readonly BindingRef[]): readonly BindingRef[] {
  let expanded: BindingRef[] | undefined;
  for (let i = 0; i < bindings.length; i++) {
    const binding = bindings[i];
    const via = binding.via;
    const type = via && exportedTypes.get(binding.def);
    if (!via || !type || via.bindingNamespaces || (via.kind !== 'named' && via.kind !== 'alias')) {
      expanded?.push(binding);
      continue;
    }
    expanded ??= bindings.slice(0, i);
    if (!via.typeOnly) expanded.push({ ...binding, via: { ...via, bindingNamespaces: ['value'] } });
    expanded.push({
      ...binding,
      def: type,
      via: { ...via, targetDefId: type.nodeId, typeOnly: true, bindingNamespaces: ['type'] },
    });
  }
  return expanded ?? bindings;
}

// Namespace type lookup ignores declarations that exist only as values.
// Published parts of one interface or enum in a file share a graph node.
// Keep the compiler's first declaration and reject competing type owners.
export function selectNamespaceType(members: Iterable<NamespaceMember>): NamespaceMember | null {
  let owner: NamespaceMember | null = null;
  for (const member of members) {
    const { def } = member;
    if (!spacesOf(def.type).includes('type')) continue;
    if (!owner) {
      owner = member;
      continue;
    }
    const prior = owner.def;
    if (
      (def.type !== 'Interface' && def.type !== 'Enum') ||
      def.type !== prior.type ||
      def.filePath !== prior.filePath ||
      member.local !== owner.local ||
      !def.qualifiedName ||
      def.qualifiedName !== prior.qualifiedName ||
      !def.declarationRange ||
      !prior.declarationRange
    )
      return null;
    const a = def.declarationRange;
    const b = prior.declarationRange;
    if (a.startLine < b.startLine || (a.startLine === b.startLine && a.startCol < b.startCol))
      owner = member;
  }
  return owner;
}

function keepBestTier(bindings: readonly BindingRef[], selected: Set<BindingRef>) {
  if (bindings.length === 1) {
    selected.add(bindings[0]);
    return;
  }
  let bestTier = Number.POSITIVE_INFINITY;
  for (const binding of bindings) bestTier = Math.min(bestTier, tierOf(binding));
  for (const binding of bindings) if (tierOf(binding) === bestTier) selected.add(binding);
}

export function typescriptMergeBindings(bindings: readonly BindingRef[]): readonly BindingRef[] {
  const candidates = importTypeCompanions(bindings);
  if (candidates.length < 2) return candidates;

  // Partition bindings by space. A single binding occupying two spaces
  // (e.g. a class) is duplicated into both partitions; the final dedupe
  // by nodeId collapses it back.
  const perSpace = new Map<Space, BindingRef[]>();
  for (const b of candidates) {
    const spaces = spacesOf(b.def.type);
    for (const s of spaces) {
      const list = perSpace.get(s);
      if (list === undefined) perSpace.set(s, [b]);
      else list.push(b);
    }
  }

  // Within each space, keep only the best-tier bindings.
  const survivorsSet = new Set<BindingRef>();
  for (const list of perSpace.values()) keepBestTier(list, survivorsSet);

  if (survivorsSet.size === 1) return [...survivorsSet];

  // Dedupe by def.nodeId. If the same binding survived in multiple
  // spaces (e.g. a class in both value + type) we keep a single entry.
  const seen = new Map<string, BindingRef>();
  for (const b of survivorsSet) seen.set(b.def.nodeId, b);
  return [...seen.values()];
}
