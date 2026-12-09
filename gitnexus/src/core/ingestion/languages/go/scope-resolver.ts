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
import { goMapValueType, goQualifiedTypeLookupSpelling } from './interpret.js';
import { goIsGlobalNameFallbackPlausible } from './name-fallback-visibility.js';
import { goIsNamespaceMemberVisible } from './namespace-member-visibility.js';
import { resolveGoImportBinding } from './import-binding.js';
import { captureGoWorkspaceConfig, loadGoWorkspaceConfig } from './workspace-config.js';
import { emitMethodOwnerEdges } from '../../scope-resolution/graph-bridge/ownership.js';

/** Slice `[]T` and array `[N]T` / `[...]T` → the element spelling. Hoisted —
 *  a literal inside the hook would mint a fresh RegExp per folded subscript. */
const GO_SLICE_ELEMENT_RE = /^\[[^\]]*\]\s*(.+)$/;

/** Skip Go whitespace and comments between tokens in a captured type spelling. */
function skipGoTypeTrivia(text: string, start: number): number | undefined {
  let i = start;
  while (i < text.length) {
    if (/\s/.test(text[i]!)) {
      i++;
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) return undefined;
      i = end + 2;
    } else if (text.startsWith('//', i)) {
      const end = text.indexOf('\n', i + 2);
      if (end < 0) return undefined;
      i = end + 1;
    } else {
      break;
    }
  }
  return i;
}

/** Resolve `*[N]T`, while leaving `*[]T` and incomplete spellings unresolved. */
function goPointerArrayElement(pointee: string): string | undefined {
  const start = skipGoTypeTrivia(pointee, 0);
  if (start === undefined || pointee[start] !== '[') return undefined;
  let depth = 1;
  let hasLength = false;
  for (let i = start + 1; i < pointee.length; i++) {
    const ch = pointee[i]!;
    if (/\s/.test(ch)) continue;
    if (ch === '/' && pointee[i + 1] === '*') {
      const end = pointee.indexOf('*/', i + 2);
      if (end < 0) return undefined;
      i = end + 1;
      continue;
    }
    if (ch === '/' && pointee[i + 1] === '/') {
      const end = pointee.indexOf('\n', i + 2);
      if (end < 0) return undefined;
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      hasLength = true;
      const quote = ch;
      i++;
      while (i < pointee.length && pointee[i] !== quote) {
        i += quote !== '`' && pointee[i] === '\\' ? 2 : 1;
      }
      if (i >= pointee.length) return undefined;
      continue;
    }
    if (ch === '[') depth++;
    if (ch === ']' && --depth === 0) {
      const element = skipGoTypeTrivia(pointee, i + 1);
      if (!hasLength || element === undefined) return undefined;
      if (pointee[element] === '*') {
        const pointed = skipGoTypeTrivia(pointee, element + 1);
        return pointed !== undefined && pointed < pointee.length
          ? `*${pointee.slice(pointed).trim()}`
          : undefined;
      }
      return pointee.slice(element).trim() || undefined;
    }
    hasLength = true;
  }
  return undefined;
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
    // Go permits indexing a pointer to an array, but not a pointer to a slice.
    if (t.startsWith('*')) {
      return goPointerArrayElement(t.slice(1).trim());
    }
    // `map[K]V` — a subscript yields V. Literally the same matcher
    // `normalizeGoTypeName` uses, so the two cannot disagree on what a map
    // spelling is.
    const mapValue = goMapValueType(t);
    if (mapValue !== undefined) return mapValue;
    // Slice `[]T` and array `[N]T` / `[...]T`.
    const sliceMatch = GO_SLICE_ELEMENT_RE.exec(t);
    if (sliceMatch !== null) return sliceMatch[1]!.trim();
    return undefined;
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
