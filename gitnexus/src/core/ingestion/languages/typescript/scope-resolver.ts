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
  bindNamespaceAliases,
  indexLocalNamespaceFamily,
  createGlobalReceiverLookup,
  projectNameFallback,
  rememberDeclarationProjects,
  shareAmbientNamespaces,
} from './global-declarations.js';
import {
  isQualifiedClassReceiverCandidate,
  resolveTsQualifiedConstructor,
  constructedBinding,
} from './class-values.js';
import { generateId } from '../../../../lib/utils.js';
import { buildMro } from '../../scope-resolution/passes/mro.js';
import { depthFirstAncestors } from '../../model/resolve.js';
import { populateClassOwnedMembers } from '../../scope-resolution/scope/walkers.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import {
  bindClassReceiverAliases,
  indexClassReceivers,
  memberCallReceivers,
  nestedLiteralTargets,
  indexTsCallArguments,
  registerTsMethodContracts,
  registerClassConstructors,
  normalizeTsHeritageArgument,
  rejectsFunctionCall,
  filterTsCallableValues,
  refineMemberFallbacks,
  resolveTsConstructorCall,
  resolveDocumentedClassMember,
  resolveTsInlineMethod,
  resolveTsMemberArguments,
  tsCallResultAssignmentApplies,
  tsReceiverCallSite,
} from './call-arguments.js';
import { resolveTsFunctionOverload, resolveTsNamespaceCall } from './function-overloads.js';
import {
  bindGenericAssignments,
  hasGenericAssignment,
  narrowedCallResult,
  assignedUnionOwner,
  qualifiedAssignedMember,
  appliedClassParameter,
  primitiveMethodArgument,
  selfResult,
  narrowedReceiverOwner,
  refineGenericResults,
  tsIndexedResult,
} from './generic-results.js';
import { representativeUnionOwner, resolveIndexedInvocation } from './member-dispatch.js';
import {
  bindImportTypeReferences,
  indexTypeProjections,
  appliedImportReceiver,
  inaccessibleField,
  projectedChainOwner,
  validateProjectedElement,
  constrainedReceiverOwner,
} from './type-projections.js';
import { rejectInstanceFieldInvocation, resolveLiteralReceiverMember } from './receiver-binding.js';
import { suppressDestructuredReceiver } from './destructured-receiver.js';
import {
  populateTsRangeBindings,
  tsDeclaredReceiverType,
  tsGuardedLiteralMember,
  tsIterationAssignment,
  resolveIterationResult,
} from './range-bindings.js';
import { canonicalizeEcmaWorkspaceBindings } from './canonicalize-bindings.js';
import { bindFunctionExpressionNames } from './unbound-callables.js';
import { tsQualifiedTypeLookupSpelling, tsReceiverName } from './interpret.js';
import { simpleKey } from '../../scope-resolution/graph-bridge/node-lookup.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { typescriptProvider, javascriptProvider } from '../typescript.js';
import {
  ECMASCRIPT_WILDCARD_REEXPORT_EXCLUDED_NAMES,
  bindModuleFormatExports,
  typescriptModuleExports,
} from './module-exports.js';
import {
  createCommonJsReceiverNamespaceResolver,
  isCommonJsExportAssignment,
  resolveCommonJsMember,
} from './cjs-export-receiver.js';
import { loadJsResolutionConfig } from './resolution-config-files.js';
import type { TsconfigIndex } from './tsconfig.js';
import type { NodeWorkspacePackages, WorkspacePackageOptions } from './workspace-packages.js';
import { tsElementType } from './index-operand.js';
import {
  isAwaitedAssignment,
  tsAwaitedResult,
  suppressAwaitedReceiver,
  thenableResults,
} from './awaited.js';
import {
  blockDynamicCalls,
  resolveBoundPropertyCalls,
  emitReturnedCalls,
  returnedCallBindingSites,
} from './returned-callables.js';
import { indexTsSignatures } from './index-signatures.js';
import { typescriptArityCompatibility, typescriptMergeBindings } from './index.js';
import { selectNamespaceType } from './merge-bindings.js';
import { makeTsResolveImportTarget } from './import-target.js';
import {
  getNuxtAutoImportEntry,
  hasNuxtAutoImports,
  loadNuxtAutoImports,
  type NuxtAutoImportConfig,
} from './nuxt-auto-imports.js';
import { collectJsFamilyScopeContextPaths } from '../js-family-scope-context.js';
import { scriptProjectWorklist } from './module-resolution.js';
import { inspectScriptRoots } from './program-imports.js';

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

async function loadResolutionConfig(repoPath: string, options?: WorkspacePackageOptions) {
  return {
    ...(await loadJsResolutionConfig(repoPath, options)),
    nuxtAutoImports: await loadNuxtAutoImports(repoPath),
  };
}

const typescriptScopeResolver: ScopeResolver = {
  resolveDependentReferences: blockDynamicCalls,
  bindTypeReferences: bindImportTypeReferences,
  postResolutionBindingSites: returnedCallBindingSites,
  resolveBoundPropertyCalls,
  // Scope hooks, including Nuxt auto-imports, consume the extracted facts.
  postExtractSourceTextPolicy: 'uncached-files',
  resolveUnqualifiedCall: resolveTsFunctionOverload,
  resolveNamespaceCall: resolveTsNamespaceCall,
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
    bindFunctionExpressionNames(files, indexes);
    bindGlobalDeclarations(files, indexes);
    bindGenericAssignments(indexes);
    indexPublishedNamespaceRoots(files, indexes, indexLocalNamespaceFamily, selectNamespaceType);
    bindNamespaceAliases(files, indexes);
    bindClassReceiverAliases(files, indexes);
    indexTsSignatures(files, indexes);
    indexTypeProjections(files, indexes);
  },
  // Inherited fluent calls need the receiver's MRO before return propagation.
  populateNamespaceSiblings: indexTsCallArguments,
  normalizeNullableHeritageSignature: normalizeTsHeritageArgument,
  refineImportedReferences: refineGenericResults,
  refineCallableFlow: refineMemberFallbacks,
  isGlobalNameFallbackPlausible: projectNameFallback,
  resolveConstructorCall: resolveTsConstructorCall,
  isBareClassReceiverCandidate: isQualifiedClassReceiverCandidate,
  resolveQualifiedConstructor: resolveTsQualifiedConstructor,
  declaredReceiverType: tsDeclaredReceiverType,
  createGlobalReceiverLookup,
  selectReceiverTypeOwner(...args) {
    if (args[0].source === 'constructor-inferred') {
      const type = args[0];
      const owner = constructedBinding(
        type.declaredAtScope,
        type.rawName,
        type.lookupPosition,
        args[2],
      );
      if (owner !== undefined) return owner;
    }
    const delivered = thenableResults.get(args[1]);
    if (delivered) return delivered.def;
    const assigned = assignedUnionOwner(...args);
    if (assigned !== undefined) return assigned;
    const narrowed = representativeUnionOwner(...args);
    if (narrowed !== undefined) return narrowed;
    const [receiver, site, indexes] = args;
    const guarded = narrowedReceiverOwner(receiver, site, indexes);
    if (
      guarded !== undefined ||
      receiver.lookupPurpose === 'value' ||
      receiver.source === 'constructor-inferred'
    )
      return guarded;
    return constrainedReceiverOwner(
      receiver.declaredSpelling ?? receiver.rawName,
      receiver.declaredAtScope,
      indexes,
      site.name,
    );
  },
  resolveReceiverChainOwner: (site, scopes) =>
    nestedLiteralTargets.get(site)?.owner ??
    thenableResults.get(site) ??
    memberCallReceivers.get(site) ??
    narrowedCallResult(site, scopes) ??
    projectedChainOwner(site, scopes),
  resolveDeclaredReceiverMember: (...args) =>
    resolveTsInlineMethod(...args) ??
    resolveDocumentedClassMember(...args) ??
    resolveLiteralReceiverMember?.(...args) ??
    tsGuardedLiteralMember(...args) ??
    qualifiedAssignedMember(...args),
  interfaceMembersAreTypeOnly: true,
  suppressReceiverLookup: (binding, context) =>
    suppressDestructuredReceiver(binding, context) ||
    suppressAwaitedReceiver(binding, context) ||
    // An unresolved import cannot supply a return type from a local namesake.
    (!!context.site.receiverChain && appliedImportReceiver(binding, context.scopes) === null) ||
    inaccessibleField(binding, context.site, context.scopes),
  resolveReceiverMember: (...args) =>
    nestedLiteralTargets.get(args[2])?.member ??
    resolveIndexedInvocation(...args) ??
    resolveTsMemberArguments?.(...args),
  receiverMemberLookupCoversAllCalls: true,
  receiverCallSite: tsReceiverCallSite,
  callResultAssignmentApplies: (site, indexes) =>
    tsIterationAssignment(site, indexes) ||
    (!hasGenericAssignment(site, indexes) &&
      (isAwaitedAssignment(site, indexes) || tsCallResultAssignmentApplies(site, indexes))),
  callResultElementType: (...args) =>
    tsAwaitedResult(...args) ?? resolveIterationResult(...args) ?? tsIndexedResult(...args),
  populateRangeBindings(files, indexes, context) {
    shareAmbientNamespaces(indexes, context?.model);
    populateTsRangeBindings(files, indexes);
    // Both MROs and saved element types must be available to distinguish a factory from its namesake.
    indexClassReceivers(files, indexes, selfResult, appliedClassParameter, primitiveMethodArgument);
  },
  // One hook, both routes. TypeScript exposes collection views as METHOD calls
  // (`.values()`), which the call-expression branch already handles, so the
  // accessor route yields nothing here — but it is now the same hook rather
  // than a second one left undefined.
  elementTypeOf: tsElementType,
  indexValidationElementType: validateProjectedElement,
  qualifiedTypeLookupSpelling: tsQualifiedTypeLookupSpelling,
  stripTypePreservingDecoration: tsReceiverName,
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
  inspectProjectFiles: (options) => inspectScriptRoots(options, javascriptProvider),
  collectScopeContextPaths: (options) =>
    collectJsFamilyScopeContextPaths({
      project: scriptProjectWorklist(options, true),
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

  // In super.make().run(), only make is a base lookup. The receiver
  // of run is the result of make.
  isSuperReceiver: (text) => text.trim() === 'super',
  callableValueFilter: filterTsCallableValues,
  invocationRejection: (def, site, file, indexes) =>
    (site.callForm === 'free' || site.callForm === 'member') &&
    rejectsFunctionCall(def, site, indexes, file)
      ? 'inapplicable'
      : rejectInstanceFieldInvocation?.(def, site, file, indexes),

  createReceiverNamespaceResolver: createCommonJsReceiverNamespaceResolver,
  resolveExternalReceiverMember: resolveCommonJsMember,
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

  // `elementTypeOf` handles indexed access and awaited wrappers. Collection
  // views such as `.values()` and `.keys()` use ordinary method calls.
  //
  // `collapseMemberCallsByCallerTarget` left undefined (= false) --
  // TypeScript legacy DAG emits one edge per call site, so
  // per-site dedup is the parity target.
  //
  // `hoistTypeBindingsToModule` -- `tsBindingScopeFor` DOES hoist
  // method return-type bindings to the enclosing Module scope
  // (mirrors C#), so enable the walk-up that lets the compound-
  // receiver resolver find them.
  hoistTypeBindingsToModule: true,
  hoistedTypeBindingsRequireOwner: true,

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
    registerTsMethodContracts(graph, parsedFiles, nodeLookup, indexes);
    registerClassConstructors(graph, parsedFiles, nodeLookup);
    emitReturnedCalls(graph, parsedFiles, nodeLookup, indexes, ctx);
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
