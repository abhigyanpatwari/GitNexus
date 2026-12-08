import type { ParsedFile } from 'gitnexus-shared';
import { SupportedLanguages } from 'gitnexus-shared';
import { buildMro, defaultLinearize } from '../../scope-resolution/passes/mro.js';
import { populateGoOwners, populateGoWorkspaceOwners } from './method-owners.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { goProvider } from '../go.js';
import {
  goArityCompatibility,
  goMergeBindings,
  populateGoPackageSiblings,
  resolveGoImportTarget,
  mirrorGoNamespaceTypeBindings,
} from './index.js';
import { detectGoInterfaceImplementations } from './interface-impls.js';
import { populateGoRangeBindings } from './range-binding.js';
import { expandGoWildcardNames } from './expand-wildcards.js';
import { permitsGoIndex } from './index-operand.js';
import { goMapValueType, goQualifiedTypeLookupSpelling } from './interpret.js';
import { goIsGlobalNameFallbackPlausible } from './name-fallback-visibility.js';
import { goIsNamespaceMemberVisible } from './namespace-member-visibility.js';
import { resolveGoImportBinding } from './import-binding.js';
import { captureGoWorkspaceConfig, loadGoWorkspaceConfig } from './workspace-config.js';
import { emitMethodOwnerEdges } from '../../scope-resolution/graph-bridge/ownership.js';

const LINE_TERMINATOR_RE = /[\n\r\u2028\u2029]/;

/**
 * Slice `[]T` and array `[N]T` / `[...]T` → the bracket text and the element
 * spelling. Scanned by hand: the equivalent `^\[([^\]]*)\]\s*(.+)$` regex
 * backtracks quadratically on long whitespace runs. Same strings, same
 * captures: the element is the text after the first `]` and its leading
 * whitespace, or — when only whitespace follows — the last whitespace char.
 */
export function matchGoSliceElement(
  type: string,
): { readonly bracket: string; readonly element: string } | undefined {
  if (!type.startsWith('[')) return undefined;
  const close = type.indexOf(']');
  if (close < 0) return undefined;
  const rest = type.slice(close + 1);
  const first = rest.search(/\S/);
  const element = first < 0 ? rest.slice(-1) : rest.slice(first);
  if (element === '' || LINE_TERMINATOR_RE.test(element)) return undefined;
  return { bracket: type.slice(1, close), element };
}

export const goScopeResolver: ScopeResolver = {
  language: SupportedLanguages.Go,
  languageProvider: goProvider,
  importEdgeReason: 'go-scope: import',

  // Every go.mod / go.work, not only the root's: modules nest, sit in
  // directories named unlike their paths, and a repo may have no root module.
  // Captured from the scan's path list during analyze; a rename refresh is
  // handed only source paths, so it rescans for the manifests instead.
  loadResolutionConfig: loadGoWorkspaceConfig,
  captureResolutionConfig: captureGoWorkspaceConfig,
  refreshResolutionConfig: (repoPath: string) => loadGoWorkspaceConfig(repoPath),

  resolveImportTarget: (targetRaw, fromFile, allFilePaths, resolutionConfig) =>
    resolveGoImportTarget(targetRaw, fromFile, allFilePaths, resolutionConfig),

  resolveImportBinding: resolveGoImportBinding,

  expandsWildcardTo: (targetModuleScope, parsedFiles) =>
    expandGoWildcardNames(targetModuleScope, parsedFiles),

  mergeBindings: (existing, incoming, scopeId) => goMergeBindings(existing, incoming, scopeId),

  arityCompatibility: (callsite, def) => goArityCompatibility(def, callsite),

  // Only `*` — a pointer leaves the method set reachable by selector unchanged,
  // so `*Host` and `Host` name the same class for receiver typing. `[]` and
  // `map[…]` are deliberately NOT stripped here: they are containers whose
  // member set differs from the element's, and unwrapping them belongs to the
  // index step that consumed a subscript. (Field bindings never reach this
  // anyway — `normalizeGoTypeName` already strips them at capture. The one
  // binding that arrives decorated is the receiver self-binding, kept raw on
  // purpose for `method-owners.ts`.)
  stripTypePreservingDecoration: (typeName) =>
    typeName.startsWith('*') ? typeName.slice(1).trim() : undefined,

  // `normalizeGoTypeName` drops the package qualifier from every binding but a
  // return type, so `models.User` and `api.User` both arrive as `User`. This
  // recovers `models.User` from the written spelling for receiver typing.
  qualifiedTypeLookupSpelling: goQualifiedTypeLookupSpelling,

  // The subscript counterpart of the stripper above, and the reason the two are
  // separate hooks: `*` is safe to strip at any class lookup, `[]` / `map[K]`
  // only where the source actually indexed. Answers the `index` route only —
  // Go has no property-style collection view.
  //
  // Reads the AS-WRITTEN spelling (`[]*User`), not the capture-normalized name:
  // `normalizeGoTypeName` already collapsed that to `User`, which is exactly the
  // ambiguity that made an unanswered index step fold onto the container. The
  // element is returned STILL DECORATED (`*User`) — the index step looks it up
  // through `stripTypePreservingDecoration` above, so the pointer resolves.
  elementTypeOf: (containerType, via) => {
    if (via.kind !== 'index') return undefined;
    const t = containerType.trim();
    if (t.startsWith('map[')) {
      return goMapValueType(t, (key) => permitsGoIndex(via, key), via.rejectOperand);
    }
    const slice = matchGoSliceElement(t);
    if (slice === undefined) return undefined;
    if (!permitsGoIndex(via, undefined, slice.bracket)) return via.rejectOperand?.();
    return slice.element.trim();
  },

  buildMro: (graph, parsedFiles, nodeLookup) =>
    buildMro(graph, parsedFiles, nodeLookup, defaultLinearize),

  populateOwners: (parsed: ParsedFile) => populateGoOwners(parsed),
  populateWorkspaceOwners: (parsedFiles, ctx) => populateGoWorkspaceOwners(parsedFiles, ctx),
  emitPostResolutionEdges: emitMethodOwnerEdges,

  isSuperReceiver: () => false,

  fieldFallbackOnMethodLookup: false,
  hoistTypeBindingsToModule: true,
  propagatesReturnTypesAcrossImports: true,
  allowGlobalFreeCallFallback: true,
  isGlobalNameFallbackPlausible: goIsGlobalNameFallbackPlausible,
  isNamespaceMemberVisible: goIsNamespaceMemberVisible,

  populateNamespaceSiblings: populateGoPackageSiblings,
  mirrorNamespaceTypeBindings: mirrorGoNamespaceTypeBindings,
  // Go has structural interfaces: implementations are inferred by signature,
  // then fed into generic MRO/interface-dispatch.
  detectInterfaceImplementations: detectGoInterfaceImplementations,
  populateRangeBindings: populateGoRangeBindings,
};
