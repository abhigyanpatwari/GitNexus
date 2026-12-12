import type { ParsedFile, SymbolDefinition } from 'gitnexus-shared';
import { SupportedLanguages } from 'gitnexus-shared';
import { buildMro, defaultLinearize } from '../../scope-resolution/passes/mro.js';
import {
  findAllCallableBindingsInScope,
  populateClassOwnedMembers,
} from '../../scope-resolution/scope/walkers.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { cProvider } from '../c-cpp.js';
import { cArityCompatibility, cMergeBindings } from './index.js';
import { cIncludeLookupFromConfig, resolveCImportTarget } from './import-target.js';
import {
  C_HEADER_EXTENSIONS,
  cFamilyImportFiles,
  loadCFamilyResolutionConfig,
} from './resolution-config.js';
import { expandCWildcardNames, isStaticName, clearStaticNames } from './static-linkage.js';
import { applyCStaticLinkageSideChannel } from './capture-side-channel.js';
import { perFileSet } from '../../utils/per-file-set.js';

/**
 * Per-pass memo of the augmented `#include`-resolution file set
 * (`allFilePaths` ∪ header `.h` paths), keyed on the two stable source sets.
 *
 * `resolveImportTarget` is called once per C `#include`; the old code rebuilt
 * a fresh ~F-entry `Set` on EVERY call (O(R × (F+H)) inserts + GC churn) and,
 * worse, defeated `resolveCImportTarget`'s own per-set suffix-index memo by
 * handing it a new set identity each time. Both `allFilePaths` (built once in
 * scope-resolution `run.ts`) and the header set (`loadResolutionConfig`
 * result) are stable per pass, so the union is built once and reused.
 * Reclaimed with the pass (no cross-pass staleness).
 *
 * Two inputs, so two levels of `perFileSet` composed rather than a second
 * primitive: the outer memo's value is the inner memo, and a function is an
 * object, which is all `T extends object` asks for.
 *
 * The MEMO stays private to this file even though the C++ resolver's twin is
 * byte-identical. The augmented set's IDENTITY is load-bearing downstream —
 * C++ delegates to `resolveCImportTarget`, whose `suffixIndex` memo is keyed on
 * exactly this set — so one memo shared across the two languages would hand
 * each the other's index. Sharing a builder must not share its memo.
 */
const augmentedFilePathsFor = perFileSet((allFilePaths: ReadonlySet<string>) =>
  perFileSet((headerPaths: ReadonlySet<string>): ReadonlySet<string> => {
    const set = new Set(allFilePaths);
    for (const h of headerPaths) set.add(h);
    return set;
  }),
);

/**
 * C `ScopeResolver` registered in `SCOPE_RESOLVERS` and consumed by
 * the generic `runScopeResolution` orchestrator (RFC #909 Ring 3).
 *
 * C is a structurally simple language for scope resolution:
 * - No classes (structs are value types, no method dispatch)
 * - No inheritance (no MRO needed beyond the shared first-wins default)
 * - No overloading (arity check is simple: variadic detection only)
 * - `#include` is wildcard import (all symbols from header are visible)
 * - `static` functions are file-local (not exported)
 */
export const cScopeResolver: ScopeResolver = {
  language: SupportedLanguages.C,
  languageProvider: cProvider,
  importEdgeReason: 'c-scope: include',

  loadResolutionConfig: (repoPath: string) => {
    // Clear stale static-linkage data from any previous invocation to
    // prevent cross-repo contamination in server-mode scenarios.
    clearStaticNames();
    return loadCFamilyResolutionConfig(repoPath, C_HEADER_EXTENSIONS);
  },

  // Worker-boundary restore (see `ScopeResolver.applyCaptureSideChannel`).
  // `emitCScopeCaptures` records per-file `static`-linkage names
  // (`markStaticName` → `staticNames`) as a SIDE EFFECT — that state is NOT
  // serialized onto the returned ParsedFile's scopes/defs. On the worker path
  // those marks are populated in the worker process and lost across the
  // MessageChannel / disk store; the main thread reuses the serialized
  // ParsedFile and skips `extractParsedFile`, so `isStaticName` (read by
  // `isFileLocalDef` and `expandCWildcardNames`) sees an empty map and C
  // `static` functions leak into cross-file global free-call resolution
  // (false CALLS edges) and `#include` wildcard imports. The worker stashed a
  // plain-data snapshot on `parsed.captureSideChannel` via
  // `cProvider.collectCaptureSideChannel`; this restores it into the module
  // map WITHOUT any tree-sitter re-parse (the #1983 fix). The
  // freshly-extracted leg never calls this — its marks were just populated in
  // this process. Runs BEFORE `populateOwners`.
  applyCaptureSideChannel: applyCStaticLinkageSideChannel,

  resolveImportTarget: (targetRaw, fromFile, allFilePaths, resolutionConfig, context) => {
    // Augment allFilePaths with .h files discovered via loadResolutionConfig
    // since the phase only passes .c files to the C resolver but #include
    // targets .h files classified as C++ in language detection. A raw header
    // Set (the import-target bench) is the same shape with empty search paths.
    // The augmented set is the memo key — pass it through, never copy it.
    const { files, config } = cFamilyImportFiles(
      allFilePaths,
      resolutionConfig,
      augmentedFilePathsFor(allFilePaths),
    );
    const parsed = context?.parsedImport;
    const isSystem = parsed?.kind === 'wildcard' && parsed.isSystem === true;
    return resolveCImportTarget(
      targetRaw,
      fromFile,
      files,
      cIncludeLookupFromConfig(config, isSystem),
    );
  },

  expandsWildcardTo: (targetModuleScope, parsedFiles) =>
    expandCWildcardNames(targetModuleScope, parsedFiles),

  mergeBindings: (existing, incoming, scopeId) => cMergeBindings(existing, incoming, scopeId),

  arityCompatibility: (callsite, def) => cArityCompatibility(def, callsite),

  // There is no overload set to narrow in C. A visible prototype still
  // constrains a direct call, while an old-style declaration leaves it open.
  resolveUnqualifiedCall(site, scopes) {
    if (site.arity === undefined) return;
    const candidates = findAllCallableBindingsInScope(site.inScope, site.name, scopes, {
      position: site.atRange,
      purpose: 'value',
      callee: true,
    });
    // The binding list also includes definitions later in this file.
    // An old-style declaration leaves arity open only until a prototype
    // becomes visible. It cannot relax an earlier prototype.
    const file = scopes.scopeTree.getScope(site.inScope)?.filePath;
    const call = site.atRange;
    const conflict = candidates.some((def) => {
      const name = def.nameRange;
      if (
        name &&
        def.filePath === file &&
        (name.startLine > call.startLine ||
          (name.startLine === call.startLine && name.startCol > call.startCol))
      )
        return false;
      return cArityCompatibility(def, site) === 'incompatible';
    });
    if (!conflict) return;
    return {
      kind: 'inapplicable',
      detail: 'c-prototype-arity',
      candidateIds: candidates.map((def) => def.nodeId),
    };
  },

  buildMro: (graph, parsedFiles, nodeLookup) =>
    buildMro(graph, parsedFiles, nodeLookup, defaultLinearize),

  populateOwners: (parsed: ParsedFile) => populateClassOwnedMembers(parsed),

  isSuperReceiver: () => false,

  // C is statically typed — disable field fallback heuristic
  fieldFallbackOnMethodLookup: false,
  // C has no method return types to propagate
  propagatesReturnTypesAcrossImports: false,
  // C #include brings in all symbols — enable global free call fallback
  allowGlobalFreeCallFallback: true,
  // C `static` functions have file-local (translation-unit) linkage —
  // exclude them from global free-call fallback cross-file resolution.
  isFileLocalDef: (def: SymbolDefinition) => {
    const simple = def.qualifiedName?.split('.').pop() ?? def.qualifiedName ?? '';
    return isStaticName(def.filePath, simple);
  },
  // Precise linkage-only variant used to associate a visible prototype with
  // its implementation during callable-value actual-to-formal propagation.
  hasFileLocalCallableLinkage: (def: SymbolDefinition) => {
    const simple = def.qualifiedName?.split('.').pop() ?? def.qualifiedName ?? '';
    return isStaticName(def.filePath, simple);
  },
};
