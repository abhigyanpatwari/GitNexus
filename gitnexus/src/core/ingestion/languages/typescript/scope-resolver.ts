/**
 * TypeScript `ScopeResolver` registered in `SCOPE_RESOLVERS` and
 * consumed by the generic `runScopeResolution` orchestrator
 * (RFC #909 Ring 3).
 *
 * Third migration after Python and C#. Follows the same minimal
 * wiring-only pattern — per-hook logic lives in the sibling modules
 * (`arity.ts`, `merge-bindings.ts`, `import-target.ts`, etc.).
 *
 * See ./index.ts for the per-module rationale and the full list of
 * known limitations. The canonical capture vocabulary is pinned in
 * ./query.ts (TYPESCRIPT_SCOPE_QUERY constant).
 */

import { indexPublishedNamespaceRoots } from '../../scope-resolution/scope/published-namespace-member.js';
import type { NodeLabel, ParsedFile, ScopeId } from 'gitnexus-shared';
import { EdgeConfidence, SupportedLanguages } from 'gitnexus-shared';
import {
  bindGlobalDeclarations,
  createGlobalReceiverLookup,
  projectNameFallback,
  rememberDeclarationProjects,
} from './global-declarations.js';
import { generateId } from '../../../../lib/utils.js';
import { buildMro } from '../../scope-resolution/passes/mro.js';
import { depthFirstAncestors } from '../../model/resolve.js';
import { populateClassOwnedMembers } from '../../scope-resolution/scope/walkers.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import {
  indexTsCallArguments,
  resolveTsMemberArguments,
  tsCallResultAssignmentApplies,
  tsReceiverCallSite,
} from './call-arguments.js';
import { resolveTsFunctionOverload } from './function-overloads.js';
import { representativeUnionOwner } from './union-receiver.js';
import { resolveLiteralReceiverMember } from './receiver-binding.js';
import { suppressDestructuredReceiver } from './destructured-receiver.js';
import { populateTsRangeBindings } from './range-bindings.js';
import { canonicalizeEcmaWorkspaceBindings } from './canonicalize-bindings.js';
import { tsQualifiedTypeLookupSpelling } from './interpret.js';
import { simpleKey } from '../../scope-resolution/graph-bridge/node-lookup.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { typescriptProvider, javascriptProvider } from '../typescript.js';
import {
  ECMASCRIPT_WILDCARD_REEXPORT_EXCLUDED_NAMES,
  bindModuleFormatExports,
  typescriptModuleExports,
} from './module-exports.js';
import { isCommonJsExportAssignment } from './cjs-export-receiver.js';
import { loadTsconfigIndex, type TsconfigIndex } from './tsconfig.js';
import {
  loadNodeWorkspacePackages,
  type NodeWorkspacePackages,
  type WorkspacePackageOptions,
} from './workspace-packages.js';
import { tsElementType, validateTsIndexElement } from './index-operand.js';
import { resolveIndexedInvocation } from './indexed-invocations.js';
import { indexTsSignatures } from './index-signatures.js';
import { typescriptArityCompatibility, typescriptMergeBindings, resolveTsTarget } from './index.js';
import {
  getNuxtAutoImportEntry,
  hasNuxtAutoImports,
  loadNuxtAutoImports,
  type NuxtAutoImportConfig,
} from './nuxt-auto-imports.js';
import { collectJsFamilyScopeContextPaths } from '../js-family-scope-context.js';

/** Shape the orchestrator threads in via `RunScopeResolutionInput.resolutionConfig`. */
interface TypescriptResolutionConfig {
  /** Every tsconfig in the repo, `extends` resolved (#2953). */
  readonly tsconfigs: TsconfigIndex | null;
  /** Every in-repo `package.json`, for workspace-package resolution (#2953). */
  readonly nodeWorkspacePackages: NodeWorkspacePackages | null;
  /** Nuxt/Nitro auto-import map. Null for non-Nuxt projects. */
  readonly nuxtAutoImports: NuxtAutoImportConfig | null;
}

const TYPESCRIPT_TYPE_ONLY_BINDING_TYPES = new Set<NodeLabel>([
  'Interface',
  'Type',
  'TypeAlias',
  'Typedef',
  'Trait',
  'Annotation',
  'Decorator',
]);

/**
 * Build the `resolveImportTarget` adapter.
 *
 * No per-file-set memo any more: the suffix index it existed to amortize is
 * gone with #2953. Real resolution derives nothing from the file list — every
 * candidate comes from a config the repo declares, and checking one is a
 * `Set.has` — so there is nothing left to cache per pass.
 */
function makeTsResolveImportTarget(): ScopeResolver['resolveImportTarget'] {
  return (targetRaw, fromFile, allFilePaths, resolutionConfig) => {
    const cfg = resolutionConfig as TypescriptResolutionConfig | undefined;
    return resolveTsTarget(targetRaw, {
      fromFile,
      allFilePaths,
      tsconfigs: cfg?.tsconfigs ?? null,
      nodeWorkspacePackages: cfg?.nodeWorkspacePackages ?? null,
    });
  };
}

async function loadResolutionConfig(repoPath: string, options?: WorkspacePackageOptions) {
  return {
    tsconfigs: await loadTsconfigIndex(repoPath),
    nodeWorkspacePackages: await loadNodeWorkspacePackages(repoPath, options),
    nuxtAutoImports: await loadNuxtAutoImports(repoPath),
  };
}

const typescriptScopeResolver: ScopeResolver = {
  // Scope hooks, including Nuxt auto-imports, consume the extracted facts.
  postExtractSourceTextPolicy: 'uncached-files',
  resolveUnqualifiedCall: resolveTsFunctionOverload,
  populateWorkspaceReferences(files, context) {
    canonicalizeEcmaWorkspaceBindings(files);
    const config = context.resolutionConfig as TypescriptResolutionConfig | undefined;
    bindModuleFormatExports(
      files,
      config?.tsconfigs ?? null,
      config?.nodeWorkspacePackages ?? null,
    );
    rememberDeclarationProjects(files, config);
  },
  populateImportNamespaces(files, indexes) {
    bindGlobalDeclarations(files, indexes);
    indexPublishedNamespaceRoots(files, indexes);
    indexTsCallArguments(files, indexes);
    indexTsSignatures(files, indexes);
  },
  isGlobalNameFallbackPlausible: projectNameFallback,
  createGlobalReceiverLookup,
  selectReceiverTypeOwner: representativeUnionOwner,
  resolveDeclaredReceiverMember: resolveLiteralReceiverMember,
  interfaceMembersAreTypeOnly: true,
  suppressReceiverLookup: suppressDestructuredReceiver,
  resolveReceiverMember: (...args) =>
    resolveIndexedInvocation(...args) ?? resolveTsMemberArguments?.(...args),
  receiverMemberLookupCoversAllCalls: true,
  receiverCallSite: tsReceiverCallSite,
  callResultAssignmentApplies: tsCallResultAssignmentApplies,
  populateRangeBindings: populateTsRangeBindings,
  // One hook, both routes. TypeScript exposes collection views as METHOD calls
  // (`.values()`), which the call-expression branch already handles, so the
  // accessor route yields nothing here — but it is now the same hook rather
  // than a second one left undefined.
  elementTypeOf: tsElementType,
  indexValidationElementType: validateTsIndexElement,
  qualifiedTypeLookupSpelling: tsQualifiedTypeLookupSpelling,
  qualifiedTypeMemberKind: (owner) => (owner.type === 'Enum' ? 'Property' : undefined),

  // Construction is keyword-prefixed: `new Service(db).doWork()` (#2708).
  constructionSyntax: { keyword: 'new' },
  language: SupportedLanguages.TypeScript,
  languageProvider: typescriptProvider,
  importEdgeReason: 'typescript-scope: import',
  importsBindAtLexicalScope: true,
  ownedMembersBindAtModuleScope: false,

  resolveImportTarget: makeTsResolveImportTarget(),
  moduleExports: typescriptModuleExports,

  /**
   * Expand the scope-resolution file universe with JavaScript files
   * imported from TypeScript files (and transitively from those), so
   * TS → JS imports resolve to IMPORTS/CALLS edges instead of staying
   * unresolved (#4252). Mixed TS/JS codebases (`allowJs`, gradual
   * migrations, TS apps consuming untyped JS utilities) import across
   * the boundary constantly, but the phase partitions files by
   * language, so without this hook the TS pass never sees the `.js`
   * target. Mirrors Vue's `.vue` → TS/JS closure.
   */
  collectScopeContextPaths: (options) =>
    collectJsFamilyScopeContextPaths({
      resolveImportTarget: typescriptScopeResolver.resolveImportTarget,
      provider: typescriptProvider,
      siblingProvider: javascriptProvider,
      siblingLanguage: SupportedLanguages.JavaScript,
      ...options,
    }),

  // Threaded into `resolveImportTarget` so tsconfig path aliases
  // (`@/services/user`, `~/x`, ...) resolve through the same standard
  // resolver branch the legacy DAG uses. One I/O round-trip per
  // workspace pass; the orchestrator awaits this once.
  // `nuxtAutoImports` is null for non-Nuxt projects (no .nuxt/imports.d.ts),
  // so this adds zero overhead to ordinary TypeScript repos.
  loadResolutionConfig,
  captureResolutionConfig: (repoPath, scanFiles) => loadResolutionConfig(repoPath, { scanFiles }),
  refreshResolutionConfig: (repoPath, filePaths) =>
    loadResolutionConfig(repoPath, { fresh: true, filePaths }),

  // TypeScript declaration merging + LEGB: local > import > wildcard,
  // separated by declaration space (value / type / namespace). The
  // per-scope id is unused (shadowing is computed from origin + def.type),
  // so we don't need to synthesize a Scope here.
  mergeBindings: (existing, incoming) => [...typescriptMergeBindings([...existing, ...incoming])],

  // Adapter: typescriptArityCompatibility uses (def, callsite); the
  // ScopeResolver contract is (callsite, def).
  arityCompatibility: (callsite, def) => typescriptArityCompatibility(def, callsite),

  buildMro: (graph, parsedFiles, nodeLookup) =>
    buildMro(graph, parsedFiles, nodeLookup, depthFirstAncestors),

  populateOwners: (parsed: ParsedFile) => populateClassOwnedMembers(parsed),

  // TypeScript uses `super` for super-class dispatch as a plain
  // identifier or as `super()` in constructors. Match both — `super`
  // on its own (`super.foo`, `super[x]`) and `super(...)` (constructor
  // chain). This also correctly rejects identifiers that merely
  // contain the substring `super` (e.g. `superman`).
  isSuperReceiver: (text) => /^super(\s*\(|\s*\.|\s*\[|\s*$)/.test(text.trim()),

  isModuleExportAssignment: isCommonJsExportAssignment,

  // TypeScript is statically typed — field-fallback heuristic off
  // (the type-binding layer produces precise owner types). Return-
  // type propagation across imports on (matches the legacy DAG's
  // behavior: explicit return-type annotations flow across `export`
  // boundaries and resolve chained member calls).
  fieldFallbackOnMethodLookup: false,
  // `(x as Svc).run()` reaches the resolver as `(Svc) x`; peel it to the cast type.
  // A TypeScript cast is a type assertion, so the resolver treats it as one.
  stripReceiverCastExpressions: true,
  castsAreTypeAssertions: true,
  // Untyped reads still contribute inference diagnostics. An enum member is
  // reached through its enum and cannot explain an unrelated property name.
  excludeEnumMembersFromNameFallback: true,
  propagatesReturnTypesAcrossImports: true,

  // ECMAScript: `export * from './a'; export * from './b'` with a name declared
  // in both exports NEITHER — the finalize pass refuses the binding instead of
  // taking the first-listed source (see `exclusiveWildcardReexports`).
  exclusiveWildcardReexports: true,
  // `import { x }` never reaches a class member: named imports and named
  // re-exports bind to module-level declarations only (a class method sharing
  // a name with a top-level value must not win the callable preference).
  namedImportsBindTopLevelOnly: true,
  // `moduleExports` publishes the default export as `default`; `export *` must not forward it.
  wildcardReexportExcludedNames: ECMASCRIPT_WILDCARD_REEXPORT_EXCLUDED_NAMES,

  // TypeScript uses `.values()` / `.keys()` method-call syntax for collection
  // views -- no property-style accessors like C#'s `Dictionary<K,V>.Values` --
  // so `elementTypeOf` answers only the `index` route and lets the regular
  // member-call branch handle the rest.
  //
  // `collapseMemberCallsByCallerTarget` left undefined (= false) --
  // TypeScript legacy DAG emits one edge per call site, so
  // per-site dedup is the parity target.
  //
  // `populateNamespaceSiblings` left undefined -- TypeScript requires
  // an explicit `import` / namespace augmentation for cross-file
  // visibility; there's no implicit same-namespace sibling rule
  // like C#'s.
  //
  // `hoistTypeBindingsToModule` -- `tsBindingScopeFor` DOES hoist
  // method return-type bindings to the enclosing Module scope
  // (mirrors C#), so enable the walk-up that lets the compound-
  // receiver resolver find them.
  hoistTypeBindingsToModule: true,

  /**
   * Emit CALLS edges for Nuxt/Nitro auto-imported symbols that are used
   * without an explicit import statement.
   *
   * Nuxt makes composables and server utils available project-wide via its
   * auto-import system. Because no `import` statement exists, the standard
   * scope-resolution passes cannot create call-graph edges for these symbols.
   * This hook recovers those edges after all normal resolution has run.
   *
   * For each TypeScript file the hook:
   *   1. Builds the set of files already explicitly imported (to avoid
   *      creating duplicate edges for symbols imported conventionally).
   *   2. Iterates parsed free-call reference sites and checks each against the
   *      auto-import map selected for the caller's Nuxt/Nitro scope.
   *   3. For each hit that is not shadowed by a local binding or explicit
   *      import, emits a CALLS edge from the file's File node to the target
   *      function node, and an IMPORTS edge from the caller file to the source
   *      file (once per pair).
   *
   * Confidence is 0.75 (below the 0.9 used for fully resolved edges) to
   * signal that these edges are heuristic rather than type-checked.
   */
  emitPostResolutionEdges(graph, parsedFiles, nodeLookup, indexes, ctx) {
    const cfg = ctx.resolutionConfig as TypescriptResolutionConfig | undefined;
    const autoImports = cfg?.nuxtAutoImports;
    if (!autoImports || !hasNuxtAutoImports(autoImports)) return;

    // Pre-build a file -> explicit imported local names index so importing one
    // symbol from a source does not suppress other auto-imported symbols from it.
    const explicitImportNamesByFile = new Map<string, Set<string>>();
    for (const scopeId of indexes.imports.scopes()) {
      const edges = indexes.imports.edgesAt(scopeId) ?? [];
      const scope = indexes.scopeTree.getScope(scopeId);
      if (!scope?.filePath) continue;
      let names = explicitImportNamesByFile.get(scope.filePath);
      if (!names) {
        names = new Set<string>();
        explicitImportNamesByFile.set(scope.filePath, names);
      }
      for (const edge of edges) {
        // Record the local name whether or not the import resolved to a file.
        // An explicit import of a name — even from an unresolved external
        // package (`import { useAuto } from '@vueuse/core'`) — is authoritative
        // shadowing intent and must suppress the auto-import for that name.
        if (edge.localName) names.add(edge.localName);
      }
    }

    for (const parsedFile of parsedFiles) {
      const { filePath } = parsedFile;
      if (!filePath.endsWith('.ts') && !filePath.endsWith('.tsx')) continue;

      const fileId = generateId('File', filePath);
      const explicitImports = explicitImportNamesByFile.get(filePath) ?? new Set<string>();
      // Track (sourceFile) pairs already handled for this caller to avoid
      // emitting duplicate IMPORTS edges and duplicate CALLS edges per symbol.
      const emittedImports = new Set<string>();
      const emittedCalls = new Set<string>();

      for (const site of parsedFile.referenceSites) {
        if (site.kind !== 'call' || site.callForm !== 'free') continue;

        const localName = site.name;
        const entry = getNuxtAutoImportEntry(autoImports, localName, filePath);
        if (!entry) continue;

        const { exportName, sourceFile } = entry;

        // Skip when the file already binds this name explicitly, when the file
        // IS the source, or when a lexical same-file binding shadows it.
        if (
          explicitImports.has(localName) ||
          sourceFile === filePath ||
          hasLocalBindingInScopeChain(site.inScope, localName, filePath, indexes)
        ) {
          continue;
        }

        // Emit one IMPORTS edge per (caller, sourceFile) pair.
        if (!emittedImports.has(sourceFile)) {
          emittedImports.add(sourceFile);
          const targetFileId = generateId('File', sourceFile);
          if (graph.getNode(targetFileId)) {
            graph.addRelationship({
              id: generateId('IMPORTS', `${fileId}->nuxt-auto-import->${targetFileId}`),
              sourceId: fileId,
              targetId: targetFileId,
              type: 'IMPORTS',
              confidence: EdgeConfidence.frameworkAutoImport,
              reason: 'nuxt-auto-import-file',
            });
          }
        }

        // Emit one CALLS edge per (caller, symbol) pair.
        const callKey = `${sourceFile}::${localName}`;
        if (emittedCalls.has(callKey)) continue;
        emittedCalls.add(callKey);

        // Look up the graph node by export name first, fall back to local name.
        // The fallback handles `default as X` where the function is named X.
        const targetNodeId =
          nodeLookup.get(simpleKey(sourceFile, exportName)) ??
          (exportName !== localName ? nodeLookup.get(simpleKey(sourceFile, localName)) : undefined);

        if (!targetNodeId || !graph.getNode(targetNodeId)) continue;

        graph.addRelationship({
          id: generateId('CALLS', `${fileId}:nuxt-auto-import:${localName}->${targetNodeId}`),
          sourceId: fileId,
          targetId: targetNodeId,
          type: 'CALLS',
          confidence: EdgeConfidence.frameworkAutoImport,
          reason: 'nuxt-auto-import',
        });
      }
    }
  },
};

function occupiesTypeScriptValueSpace(type: NodeLabel): boolean {
  return !TYPESCRIPT_TYPE_ONLY_BINDING_TYPES.has(type);
}

function hasLocalBindingInScopeChain(
  scopeId: ScopeId,
  name: string,
  filePath: string,
  indexes: ScopeResolutionIndexes,
): boolean {
  const visited = new Set<ScopeId>();
  let cursor: ScopeId | null | undefined = scopeId;

  while (cursor !== null && cursor !== undefined && !visited.has(cursor)) {
    visited.add(cursor);
    const scope = indexes.scopeTree.getScope(cursor);
    if (!scope) return false;
    if (scope.nameClaims?.some((claim) => claim.name === name && claim.purpose !== 'type'))
      return true;

    const localBindings = scope.bindings.get(name);
    if (
      localBindings?.some(
        (binding) =>
          binding.origin === 'local' &&
          binding.def.filePath === filePath &&
          occupiesTypeScriptValueSpace(binding.def.type),
      )
    ) {
      return true;
    }

    // Type-annotated function parameters — and other value-space type facts
    // such as `self` and variable annotations — live in `scope.typeBindings`,
    // not `scope.bindings`. A parameter named like a composable genuinely
    // shadows the auto-import, and typeBindings never holds a pure type that
    // belongs to callable space, so a same-file presence check here cannot
    // over-suppress a legitimate auto-import.
    //
    if (scope.filePath === filePath && scope.typeBindings.has(name)) {
      return true;
    }

    cursor = scope.parent;
  }

  return false;
}

export { typescriptScopeResolver };
