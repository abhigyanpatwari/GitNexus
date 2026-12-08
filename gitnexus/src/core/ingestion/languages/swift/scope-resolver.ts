/**
 * Swift `ScopeResolver` registered in `SCOPE_RESOLVERS` and consumed by
 * the generic `runScopeResolution` orchestrator (RFC #909 Ring 3,
 * issue #937 — the final per-language migration).
 *
 * Closest reference: C# (`csharpScopeResolver`) — both are OOP with
 * classes, structs, interfaces/protocols, and explicit instance
 * receivers. MRO follows Kotlin's shape (single superclass + multiple
 * protocol conformance).
 *
 * ## Swift specifics
 *
 *   - **Extensions** add members to an existing type. `emitSwiftScopeCaptures`
 *     re-keys an `extension Foo { … }` to a `class_declaration`-style def
 *     named `Foo`, so its members land on `Foo`'s scope and the shared
 *     `populateClassOwnedMembers` stamps them with `Foo`'s ownerId — the
 *     same mechanism C# uses for `partial class`. Cross-file extensions
 *     that mint no type def are reconciled by `populateWorkspaceOwners`.
 *   - **Labeled arguments** use the shared arity/type rules. Bare extension
 *     calls and free-function calls outside type bodies also use external labels.
 *   - **Same-module visibility**: every file in a module sees its
 *     siblings' top-level defs without an `import`. A module is a SwiftPM
 *     target (root or nested package) or an Xcode native target, found by
 *     `loadSwiftWorkspaceConfig` and matched by `swiftModuleKeysOf`. Files in
 *     neither form one `__default__` module. Each module has one shared
 *     table in the namespace channel (`populateSwiftTargetSiblings`).
 *   - **`super`** is the superclass receiver (`super.method()`); plain
 *     `self` is the instance receiver. Both synthesized in
 *     `receiver-binding.ts`.
 *
 * ## Known limitations (conscious migration trade-offs; parity gate flags
 * anything that matters in the corpus)
 *
 *   1. **Protocol associated types / generic constraints** (`extension
 *      Array where Element: Equatable`) are not narrowed — the `Self`
 *      type of a protocol method resolves to the protocol, not the
 *      conforming type.
 *   2. **Cross-module `import` resolution** uses a Package.swift
 *      declaration map when one is present, otherwise the directory-segment
 *      index minus well-known SDK module names (#2964). With workspace
 *      modules, `import X` resolves to the modules named X. Same-module
 *      visibility (the common case) is module membership, not imports.
 *   3. **Operator / subscript overloads** dispatch by name only.
 *   4. **`@_exported import`** is `ParsedImport` `kind: 'reexport'` and
 *      in-repo modules are closed transitively at resolve time. `public
 *      import` is not a re-export.
 */

import type { ParsedFile, ReferenceSite, SymbolDefinition } from 'gitnexus-shared';
import { makeScopeId, SupportedLanguages } from 'gitnexus-shared';
import { loadSwiftWorkspaceConfig } from './workspace-config.js';
import { buildMro, defaultLinearize } from '../../scope-resolution/passes/mro.js';
import {
  isClassLike,
  lookupBindingsAt,
  populateClassOwnedMembers,
} from '../../scope-resolution/scope/walkers.js';
import { resolveDefGraphId } from '../../scope-resolution/graph-bridge/ids.js';
import type { GraphNodeLookup } from '../../scope-resolution/graph-bridge/node-lookup.js';
import type { KnowledgeGraph } from '../../../graph/types.js';
import type {
  ReceiverMemberResolution,
  ScopeResolver,
} from '../../scope-resolution/contract/scope-resolver.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import { narrowOverloadCandidates } from '../../scope-resolution/passes/overload-narrowing.js';
import {
  canonicalizeWorkspaceBindings,
  canonicalModuleExports,
} from '../../scope-resolution/scope/canonicalize-bindings.js';
import { canonicalName } from './identifiers.js';
import { swiftProvider } from '../swift.js';
import {
  swiftArityCompatibility,
  swiftMergeBindings,
  interpretSwiftImport,
  resolveSwiftImportTarget,
  populateSwiftTargetSiblings,
  emitSwiftImplicitImportEdges,
  mirrorSwiftSiblingTypeBindings,
  type SwiftResolveContext,
} from './index.js';
import { stripSwiftTypePreservingDecoration, swiftElementType } from './interpret.js';
import { groupSwiftFilesByModule } from './target-grouping.js';
import { lineStartsOf, swiftCanAccessFile, swiftExtensionOwner } from './target-siblings.js';
import { swiftIsGlobalNameFallbackPlausible } from './name-fallback-visibility.js';
import { swiftIsCallableVisibleFromCaller } from './callable-visibility.js';
import { resolveSwiftFreeFunctionCall } from './free-function-call.js';
import {
  indexSwiftOverloadLabels,
  swiftArgumentLabels,
  swiftLabelsMatch,
  swiftMemberAccessOf,
} from './overload-labels.js';
import { SWIFT_ON_DEMAND_IMPORT_KINDS, swiftOnDemandImportTargets } from './on-demand-imports.js';

const ZERO_RANGE = { startLine: 0, startCol: 0, endLine: 0, endCol: 0 } as const;

const swiftScopeResolver: ScopeResolver = {
  moduleExports: (parsed) => canonicalModuleExports(parsed, canonicalName),
  populateWorkspaceReferences: (parsedFiles) =>
    canonicalizeWorkspaceBindings(parsedFiles, canonicalName),
  language: SupportedLanguages.Swift,
  languageProvider: swiftProvider,
  elementTypeOf: swiftElementType,
  importEdgeReason: 'swift-scope: import',

  // `import X` binds no name per file: it makes every file of module X
  // visible. Persist the edge only to the files of X that declare something
  // the importer reaches, and to every file whose declarations the facts do
  // not fully model (`on-demand-imports.ts`); resolution still sees the
  // whole module.
  onDemandImportTargets: swiftOnDemandImportTargets,
  onDemandImportEdgeKinds: SWIFT_ON_DEMAND_IMPORT_KINDS,
  // ...and store such an import as groups over the module's shared file list
  // (`resolveSwiftImportTarget` answers every importer outside the module with
  // the same array; an importer inside the module gets its own list without
  // itself); only a file that declares a definition named after the module
  // keeps a finalized edge of its own.
  groupsImportTargetKinds: ['namespace'],

  // Load the workspace's Swift modules (root and nested SwiftPM targets,
  // Xcode targets) once per workspace pass. Threaded through the
  // orchestrator as `resolutionConfig` to the same-module hooks
  // (`emitImplicitImportEdges`, `populateNamespaceSiblings`,
  // `mirrorNamespaceTypeBindings`), `import` resolution, and the
  // global-name-fallback veto.
  loadResolutionConfig: (repoPath: string) => loadSwiftWorkspaceConfig(repoPath),

  resolveImportTarget: (targetRaw, fromFile, allFilePaths, resolutionConfig, context) => {
    const ws: SwiftResolveContext = {
      fromFile,
      allFilePaths,
      resolutionConfig,
      parsedFiles: context?.parsedFiles,
    };
    return resolveSwiftImportTarget(
      context?.parsedImport ??
        interpretSwiftImport({
          '@import.source': { name: '@import.source', text: targetRaw, range: ZERO_RANGE },
        }) ?? { kind: 'namespace', localName: targetRaw, importedName: targetRaw, targetRaw },
      ws,
    );
  },

  // Swift shadowing: local declarations hide imports.
  mergeBindings: (existing, incoming) => [...swiftMergeBindings([...existing, ...incoming])],

  // Adapter: swiftArityCompatibility uses (def, callsite); contract is (callsite, def).
  arityCompatibility: (callsite, def) => swiftArityCompatibility(def, callsite),

  buildMro: (graph, parsedFiles, nodeLookup) => buildSwiftMro(graph, parsedFiles, nodeLookup),
  implicitThisWalksMro: true,
  stripTypePreservingDecoration: stripSwiftTypePreservingDecoration,

  // Methods/properties/init are owned by their enclosing class/struct/
  // extension(→extended type)/protocol. Extension members hoist for free
  // because captures.ts re-keys the extension to a Class def named after
  // the extended type.
  populateOwners: (parsed: ParsedFile) => populateClassOwnedMembers(parsed),

  // An extension has its own Class scope but deliberately does not mint a
  // second type def. Its members therefore leave the per-file owner walk with
  // a qualified name (`ExtendedType.member`) but no ownerId. Reconcile those
  // members after all files are available so extensions declared in sibling
  // files work as well as extensions beside the original type.
  populateWorkspaceOwners(parsedFiles, { fileContents, resolutionConfig }) {
    // A shared file may extend a type compiled only into a later target.
    // Visit every membership and keep the first matching owner.
    const filesByTarget = groupSwiftFilesByModule(
      parsedFiles,
      (parsed) => parsed.filePath,
      resolutionConfig,
      { allMemberships: true },
    );
    for (const files of filesByTarget.values()) {
      stampSwiftExtensionOwnersInTarget(files, fileContents);
    }
  },
  resolveUnqualifiedCall: (site, indexes, model) =>
    resolveSwiftExtensionCall(site, indexes, model) ?? resolveSwiftFreeFunctionCall(site, indexes),

  // `super.method()` dispatches through the superclass chain.
  isSuperReceiver: (text) => text.trim() === 'super',

  // Whole-module same-target visibility without `import`.
  populateNamespaceSiblings(parsedFiles, indexes, context) {
    populateSwiftTargetSiblings(parsedFiles, indexes, context);
    indexSwiftOverloadLabels(parsedFiles, indexes);
  },

  // Same-target File→File IMPORTS edges (no syntactic `import`). The
  // generic finalized-ImportEdge pipeline has nothing to emit here, so
  // these whole-module-visibility edges are emitted directly.
  emitImplicitImportEdges: emitSwiftImplicitImportEdges,

  // Mirror sibling files' return-type typeBindings into each file's
  // module scope so cross-file chains (`let u = siblingFn(); u.m()`)
  // resolve. Whole-module visibility has no import edge for
  // `propagateImportedReturnTypes` to follow, so this directory-sibling
  // mirror feeds it (mirrors Go's namespace-typeBinding mirror).
  mirrorNamespaceTypeBindings: mirrorSwiftSiblingTypeBindings,

  // Swift is statically typed — type info is reliable; the field-fallback
  // heuristic over-connects, so keep it off. Return-type propagation on.
  fieldFallbackOnMethodLookup: false,
  propagatesReturnTypesAcrossImports: true,

  // `swiftBindingScopeFor` hoists every method's return-type binding out of
  // its class body onto the Module scope (as C# does), so the receiver fold
  // must walk up there to type `svc.getUser().save()`. Those bindings are
  // keyed by bare name, so the walk only accepts one a member of the
  // receiver's own class declared: a same-named method of another class in
  // the file, or an imported top-level function, must not answer.
  hoistTypeBindingsToModule: true,
  hoistedTypeBindingsRequireOwner: true,

  // Unqualified methods need a reachable owner; retain the full lexical
  // candidate set so the shared resolver also narrows free overloads by arity.
  freeCallsRequireInstanceOwnership: true,

  // Swift has no `new` keyword: `UserService()` is a bare call that
  // resolves to the type's Constructor/Class. With whole-module sibling
  // visibility, the callee is reachable workspace-wide, so allow the
  // global free-call fallback (as Python/Go/Ruby/COBOL do for the same
  // no-`new` constructor + cross-file free-call shape).
  allowGlobalFreeCallFallback: true,
  isGlobalNameFallbackPlausible: swiftIsGlobalNameFallbackPlausible,
  isCallableVisibleFromCaller: swiftIsCallableVisibleFromCaller,

  // Swift's call graph models `Type(...)` as a reference to the type
  // itself, not its `init` — both the legacy DAG and this test suite link
  // `Foo()` to the Class node even when an explicit `init` exists.
  constructorCallTargetsClass: true,
};

export { swiftScopeResolver };

/**
 * Swift MRO — `defaultLinearize` (EXTENDS-only superclass chain) extended
 * with protocol ancestors discovered via `IMPLEMENTS` edges. Protocols
 * with default method implementations (via protocol extensions) are
 * inherited by conforming types without an explicit `override`; the
 * generic EXTENDS-only MRO would miss them because the conformer has no
 * EXTENDS link to the protocol.
 *
 * Mirrors `buildKotlinMro`: append protocols after the superclass chain
 * (Swift requires an explicit implementation on ambiguity, so first-seen
 * ordering approximates method lookup). Transitive protocol inheritance
 * (`protocol A: B`) is closed via BFS.
 */
function buildSwiftMro(
  graph: KnowledgeGraph,
  parsedFiles: readonly ParsedFile[],
  nodeLookup: GraphNodeLookup,
): Map<string, string[]> {
  const mro = buildMro(graph, parsedFiles, nodeLookup, defaultLinearize);

  const defIdByGraphId = new Map<string, string>();
  for (const parsed of parsedFiles) {
    for (const def of parsed.localDefs) {
      if (!isClassLike(def.type)) continue;
      const graphId = resolveDefGraphId(parsed.filePath, def, nodeLookup);
      if (graphId !== undefined) defIdByGraphId.set(graphId, def.nodeId);
    }
  }

  const directImpls = new Map<string, string[]>();
  for (const rel of graph.iterRelationshipsByType('IMPLEMENTS')) {
    const source = defIdByGraphId.get(rel.sourceId);
    const target = defIdByGraphId.get(rel.targetId);
    if (source === undefined || target === undefined) continue;
    let list = directImpls.get(source);
    if (list === undefined) {
      list = [];
      directImpls.set(source, list);
    }
    if (!list.includes(target)) list.push(target);
  }

  for (const [classDefId, extendsMro] of mro) {
    const ancestorChain = [classDefId, ...extendsMro];
    const seeds: string[] = [];
    for (const ancestorId of ancestorChain) {
      for (const ifaceId of directImpls.get(ancestorId) ?? []) seeds.push(ifaceId);
    }
    if (seeds.length === 0) continue;
    const protocols = closeProtocols(seeds, directImpls);
    mro.set(classDefId, [...extendsMro, ...protocols.filter((i) => !extendsMro.includes(i))]);
  }

  // Types that only conform to protocols (no superclass) still need an MRO.
  for (const [classDefId, ifaces] of directImpls) {
    if (mro.has(classDefId)) continue;
    mro.set(classDefId, closeProtocols([...ifaces], directImpls));
  }

  return mro;
}

function stampSwiftExtensionOwnersInTarget(
  parsedFiles: readonly ParsedFile[],
  fileContents: ReadonlyMap<string, string>,
): void {
  const ownersByName = new Map<string, SymbolDefinition[]>();
  for (const parsed of parsedFiles) {
    for (const def of parsed.localDefs) {
      if (!isClassLike(def.type) || def.qualifiedName === undefined) continue;
      const bucket = ownersByName.get(def.qualifiedName);
      if (bucket === undefined) ownersByName.set(def.qualifiedName, [def]);
      else bucket.push(def);
    }
  }

  // Extension members are Function-owned defs whose parent Class minted no
  // type def. Nested locals are Function-owned defs whose parent is another
  // Function — leave those ownerless so they cannot enter implicit-self CALLS.
  for (const parsed of parsedFiles) {
    const byId = new Map(parsed.scopes.map((scope) => [scope.id, scope]));
    const source = fileContents.get(parsed.filePath);
    const writtenOwners = new Map<string, string | undefined>();
    let lineStarts: number[] | undefined;
    for (const scope of parsed.scopes) {
      if (scope.kind !== 'Function') continue;
      const parent = scope.parent === null ? undefined : byId.get(scope.parent);
      if (parent?.kind !== 'Class') continue;
      // A type-decl Class owns the type that opened it (same start line).
      // Nested types inside an `extension` are also class-like and live on
      // that Class scope — they are not the extended type, so they must
      // not suppress stamping `func added` onto `Foo`.
      if (parent.ownedDefs.some((d) => isClassLike(d.type) && defDeclaresThisClassScope(parent, d)))
        continue;
      if (source !== undefined && !writtenOwners.has(parent.id)) {
        lineStarts ??= lineStartsOf(source);
        writtenOwners.set(parent.id, swiftExtensionOwner(source, parent, lineStarts));
      }
      for (const def of scope.ownedDefs) {
        if (def.ownerId !== undefined || def.qualifiedName === undefined) continue;
        const dot = def.qualifiedName.lastIndexOf('.');
        if (dot <= 0) continue;
        const owner = uniqueOwnerForExtensionPrefix(
          ownersByName,
          def.qualifiedName.slice(0, dot),
          writtenOwners.get(parent.id),
        );
        if (owner !== undefined) {
          (def as { ownerId?: string }).ownerId = owner.nodeId;
        }
      }
    }
  }
}

function defDeclaresThisClassScope(
  parent: { readonly range: { readonly startLine: number } },
  def: SymbolDefinition,
): boolean {
  const line = /#(\d+):/.exec(def.nodeId);
  if (line === null) return true;
  return Number(line[1]) === parent.range.startLine;
}

function resolveSwiftExtensionCall(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
): ReceiverMemberResolution | undefined {
  const { scopeTree } = indexes;
  let scope = scopeTree.getScope(site.inScope);
  while (scope !== undefined && scope.kind !== 'Class') {
    // A local function or value can shadow the implicit receiver's member.
    if (
      scope.bindings.has(site.name) ||
      scope.typeBindings.has(site.name) ||
      scope.lexicalNames?.has(site.name)
    )
      return undefined;
    const parent = scopeTree.getParent(scope.id);
    if (scope.kind === 'Function' && parent?.kind === 'Class') {
      // Type declarations already have an implicit owner in the shared
      // resolver. An extension supplies it through its enclosing method.
      if (
        parent.ownedDefs.some(
          (def) => isClassLike(def.type) && defDeclaresThisClassScope(parent, def),
        )
      )
        return undefined;
      const member = scope.ownedDefs.find(
        (def) => def.type === 'Method' || def.type === 'Constructor',
      );
      if (member?.ownerId === undefined) return undefined;

      // A type method and an instance method can share a base name and arity.
      // The Swift capture pass binds `self` only in instance method bodies.
      const instanceCaller = scope.typeBindings.get('self')?.source === 'self';
      const labels = swiftArgumentLabels(indexes, scope.filePath, site.atRange);
      const matchingReceiver: SymbolDefinition[] = [];
      const rejectedLabels: string[] = [];
      const rejectedVisibility: string[] = [];
      for (const candidate of model.methods.lookupAllByOwner(member.ownerId, site.name)) {
        if (candidate.filePath !== scope.filePath) {
          const access = swiftMemberAccessOf(indexes, candidate);
          const visibility =
            access === 'package'
              ? 'package'
              : access === 'public' || access === 'open'
                ? 'imported'
                : 'module';
          if (
            access === undefined ||
            access === 'private' ||
            access === 'fileprivate' ||
            !swiftCanAccessFile(scope.filePath, candidate.filePath, indexes, visibility)
          ) {
            rejectedVisibility.push(candidate.nodeId);
            continue;
          }
        }
        const range = candidate.declarationRange;
        if (range === undefined) return undefined;
        const targetScope = scopeTree.getScope(
          makeScopeId({ filePath: candidate.filePath, range, kind: 'Function' }),
        );
        if (targetScope === undefined) return undefined;
        const instanceTarget = targetScope.typeBindings.get('self')?.source === 'self';
        if (instanceCaller !== instanceTarget) continue;
        if (labels !== undefined && !swiftLabelsMatch(indexes, candidate, labels)) {
          rejectedLabels.push(candidate.nodeId);
          continue;
        }
        matchingReceiver.push(candidate);
      }
      const rejected = [...rejectedLabels, ...rejectedVisibility];
      if (matchingReceiver.length === 0 && rejected.length > 0) {
        // The ordinary namespace lookup can see these same members. Only
        // defer to it when a file-level function could answer the call.
        const moduleScope = indexes.moduleScopes.byFilePath.get(scope.filePath);
        if (
          moduleScope === undefined ||
          !lookupBindingsAt(moduleScope, site.name, indexes).some(
            ({ def }) =>
              (def.type === 'Function' || def.type === 'Method') &&
              def.ownerId === undefined &&
              (def.qualifiedName === undefined || def.qualifiedName === site.name),
          )
        ) {
          return rejectedVisibility.length > 0
            ? {
                kind: 'unknown',
                candidateIds: rejected,
                detail: 'Swift member visibility is inaccessible or could not be established',
              }
            : { kind: 'inapplicable', candidateIds: rejected };
        }
      }
      const candidates = narrowOverloadCandidates(
        matchingReceiver,
        site.arity,
        site.argumentTypes,
        { argumentTypeClasses: site.argumentTypeClasses },
      );
      if (candidates.length > 1) {
        return { kind: 'ambiguous', candidateIds: candidates.map((def) => def.nodeId) };
      }
      const definition = candidates[0];
      return definition === undefined ? undefined : { kind: 'resolved', definition };
    }
    scope = parent;
  }
  return undefined;
}

function uniqueOwnerForExtensionPrefix(
  ownersByName: ReadonlyMap<string, readonly SymbolDefinition[]>,
  prefix: string,
  writtenOwner: string | undefined,
): SymbolDefinition | undefined {
  // Member defs keep the short owner spelling for graph-id lookup. The
  // extension header distinguishes `Handler` from `Container.Handler`.
  const exactOwner =
    writtenOwner !== undefined && (writtenOwner === prefix || writtenOwner.endsWith('.' + prefix))
      ? writtenOwner
      : undefined;
  const seen = new Set<string>();
  const matches: SymbolDefinition[] = [];
  const consider = (defs: readonly SymbolDefinition[] | undefined): void => {
    if (defs === undefined) return;
    for (const def of defs) {
      if (seen.has(def.nodeId)) continue;
      seen.add(def.nodeId);
      matches.push(def);
    }
  };
  consider(ownersByName.get(exactOwner ?? prefix));
  if (exactOwner === undefined && !prefix.includes('.')) {
    for (const [qn, defs] of ownersByName) {
      if (qn !== prefix && qn.endsWith('.' + prefix)) consider(defs);
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

function closeProtocols(
  seeds: readonly string[],
  directImpls: ReadonlyMap<string, readonly string[]>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const queue: string[] = [...seeds];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    out.push(cur);
    for (const next of directImpls.get(cur) ?? []) {
      if (!seen.has(next)) queue.push(next);
    }
  }
  return out;
}
