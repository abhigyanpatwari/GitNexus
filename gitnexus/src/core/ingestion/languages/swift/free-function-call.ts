import {
  makeScopeId,
  type ReferenceSite,
  type Scope,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ReceiverMemberResolution } from '../../scope-resolution/contract/scope-resolver.js';
import { narrowOverloadCandidates } from '../../scope-resolution/passes/overload-narrowing.js';
import { findReceiverTypeBinding, lookupBindingsAt } from '../../scope-resolution/scope/walkers.js';
import { selectSwiftOverloadByResult, swiftCallLabels } from './argument-types.js';
import { swiftArgumentNames, swiftLabelsMatch, swiftSpecializedTypes } from './overload-labels.js';
import { swiftCallableAccess } from './callable-visibility.js';

function swiftFreeFunctionCandidates(
  caller: Scope,
  name: string,
  indexes: ScopeResolutionIndexes,
): readonly SymbolDefinition[] | undefined {
  let scope = caller;
  while (scope.kind !== 'Module') {
    // Preserve implicit-self lookup and lexical value/parameter shadowing.
    if (scope.kind === 'Class') return undefined;
    const local = scope.bindings.get(name);
    if (local !== undefined) return local.map(({ def }) => def);
    if (scope.lexicalNames?.has(name) || scope.typeBindings.has(name)) return undefined;
    const parent = scope.parent === null ? undefined : indexes.scopeTree.getScope(scope.parent);
    if (parent === undefined) return undefined;
    scope = parent;
  }
  if (
    scope.bindings.get(name)?.some(({ def }) => def.type !== 'Function' && def.type !== 'Method')
  ) {
    return undefined;
  }
  // The finalized file bucket also contains nested locals. Only declarations
  // whose function scope is directly under Module belong in the module tier.
  return lookupBindingsAt(scope.id, name, indexes)
    .map(({ def }) => def)
    .filter((def) => {
      const range = def.declarationRange;
      if (range === undefined) return false;
      const declaration = indexes.scopeTree.getScope(
        makeScopeId({ filePath: def.filePath, range, kind: 'Function' }),
      );
      return (
        declaration?.parent !== null &&
        declaration?.parent !== undefined &&
        indexes.scopeTree.getScope(declaration.parent)?.kind === 'Module'
      );
    });
}

// Only break a tie when every candidate and argument has a complete written
// signature. Missing facts (including old parse caches) preserve ambiguity.
function exactSpecialization(
  candidates: readonly SymbolDefinition[],
  site: ReferenceSite,
  caller: Scope,
  indexes: ScopeResolutionIndexes,
): SymbolDefinition | undefined {
  const names = swiftArgumentNames(indexes, caller.filePath, site.atRange);
  if (!names) return undefined;
  const args = names.map((name) => {
    const binding = findReceiverTypeBinding(site.inScope, name, indexes, {
      purpose: 'value',
      position: site.atRange,
    });
    if (binding?.source !== 'parameter-annotation' && binding?.source !== 'annotation')
      return undefined;
    return binding.declaredSpelling ?? binding.rawName;
  });
  if (!args.every(Boolean)) return undefined;
  let match: SymbolDefinition | undefined;
  for (const candidate of candidates) {
    const types = swiftSpecializedTypes(indexes, candidate);
    if (types?.length !== args.length) return undefined;
    if (!types.every((type, i) => type === args[i])) continue;
    if (match) return undefined;
    match = candidate;
  }
  return match;
}

/** Narrow free functions at the selected lexical tier, before receiver-blind fallback. */
export function resolveSwiftFreeFunctionCall(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
): ReceiverMemberResolution | undefined {
  const caller = indexes.scopeTree.getScope(site.inScope);
  if (caller === undefined) return undefined;
  const labels = swiftCallLabels(indexes, caller.filePath, site);
  if (labels === undefined) return undefined;
  const candidates = swiftFreeFunctionCandidates(caller, site.name, indexes);
  if (
    candidates === undefined ||
    candidates.length === 0 ||
    candidates.some(
      (def) =>
        def.ownerId !== undefined ||
        (def.type !== 'Function' && def.type !== 'Method') ||
        (def.qualifiedName !== undefined && def.qualifiedName !== site.name),
    )
  )
    return undefined;
  const matching = candidates.filter(
    (def) =>
      swiftCallableAccess(caller.filePath, def, indexes) !== false &&
      swiftLabelsMatch(indexes, def, labels),
  );
  const narrowed = narrowOverloadCandidates(matching, site.arity, site.argumentTypes, {
    argumentTypeClasses: site.argumentTypeClasses,
  });
  if (narrowed.length === 0)
    return { kind: 'inapplicable', candidateIds: candidates.map((def) => def.nodeId) };
  if (narrowed.length > 1) {
    const definition =
      selectSwiftOverloadByResult(narrowed, site, indexes) ??
      exactSpecialization(narrowed, site, caller, indexes);
    if (definition) return { kind: 'resolved', definition };
    return { kind: 'ambiguous', candidateIds: narrowed.map((def) => def.nodeId) };
  }
  return { kind: 'resolved', definition: narrowed[0] };
}
