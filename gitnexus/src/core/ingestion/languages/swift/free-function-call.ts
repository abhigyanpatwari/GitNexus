import { makeScopeId, type ReferenceSite, type SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ReceiverMemberResolution } from '../../scope-resolution/contract/scope-resolver.js';
import { narrowOverloadCandidates } from '../../scope-resolution/passes/overload-narrowing.js';
import { lookupBindingsAt } from '../../scope-resolution/scope/walkers.js';
import { swiftArgumentLabels, swiftLabelsMatch, swiftMemberAccessOf } from './overload-labels.js';
import { swiftCanAccessFile } from './target-siblings.js';

/** Narrow free functions at the selected lexical tier, before receiver-blind fallback. */
export function resolveSwiftFreeFunctionCall(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
): ReceiverMemberResolution | undefined {
  const caller = indexes.scopeTree.getScope(site.inScope);
  if (caller === undefined) return undefined;
  const labels = swiftArgumentLabels(indexes, caller.filePath, site.atRange);
  if (labels === undefined) return undefined;
  let scope = caller;
  let candidates: readonly SymbolDefinition[] | undefined;
  while (scope.kind !== 'Module') {
    // Preserve implicit-self lookup and lexical value/parameter shadowing.
    if (scope.kind === 'Class') return undefined;
    const local = scope.bindings.get(site.name);
    if (local !== undefined) {
      candidates = local.map(({ def }) => def);
      break;
    }
    if (scope.lexicalNames?.has(site.name) || scope.typeBindings.has(site.name)) return undefined;
    const parent = scope.parent === null ? undefined : indexes.scopeTree.getScope(scope.parent);
    if (parent === undefined) return undefined;
    scope = parent;
  }
  if (
    scope.kind === 'Module' &&
    scope.bindings
      .get(site.name)
      ?.some(({ def }) => def.type !== 'Function' && def.type !== 'Method')
  )
    return undefined;
  // The finalized file bucket also contains nested locals. Only declarations
  // whose function scope is directly under Module belong in the module tier.
  candidates ??= lookupBindingsAt(scope.id, site.name, indexes)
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
  if (
    candidates.length === 0 ||
    candidates.some(
      (def) =>
        def.ownerId !== undefined ||
        (def.type !== 'Function' && def.type !== 'Method') ||
        (def.qualifiedName !== undefined && def.qualifiedName !== site.name),
    )
  )
    return undefined;
  const matching = candidates.filter((def) => {
    if (def.filePath !== caller.filePath) {
      const access = swiftMemberAccessOf(indexes, def);
      const visibility =
        access === 'package'
          ? 'package'
          : access === 'public' || access === 'open'
            ? 'imported'
            : 'module';
      if (
        access === 'private' ||
        access === 'fileprivate' ||
        !swiftCanAccessFile(caller.filePath, def.filePath, indexes, visibility)
      )
        return false;
    }
    return swiftLabelsMatch(indexes, def, labels);
  });
  const narrowed = narrowOverloadCandidates(matching, site.arity, site.argumentTypes, {
    argumentTypeClasses: site.argumentTypeClasses,
  });
  if (narrowed.length === 0)
    return { kind: 'inapplicable', candidateIds: candidates.map((def) => def.nodeId) };
  if (narrowed.length > 1)
    return { kind: 'ambiguous', candidateIds: narrowed.map((def) => def.nodeId) };
  return { kind: 'resolved', definition: narrowed[0] };
}
