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
 *   - **Labeled arguments** narrow receiver overloads, bare extension calls
 *     and free functions before applying shared arity and type rules.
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
 *   3. **Indexed receivers** narrow visible instance subscripts by operand,
 *      arity and override family. Contextual requirements can leave the
 *      result unresolved. Operator dispatch uses the written name.
 *   4. **`@_exported import`** is `ParsedImport` `kind: 'reexport'` and
 *      in-repo modules are closed transitively at resolve time. `public
 *      import` is not a re-export.
 */

import type { ParsedFile, ReferenceSite, Scope, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import { makeScopeId, SupportedLanguages } from 'gitnexus-shared';
import { bindSwiftWrapperReferences } from './wrapper-bindings.js';
import { loadSwiftWorkspaceConfig } from './workspace-config.js';
import { swiftPackageRoots } from './declared-access.js';
import {
  swiftNominalAccess,
  swiftTypeVisibility,
  swiftWrittenOwner,
  type SwiftWrittenOwner,
  type TypePlacement,
} from './extension-owner-visibility.js';
import {
  prepareSwiftArrayExtensionMethods,
  swiftExternalArrayMember,
} from './array-extension-members.js';
import { prepareSwiftNestedTypeOrigins, swiftQualifiedTypeOrigin } from './nested-type-origins.js';
import { swiftExtensionOwnerReader } from './target-siblings.js';
import { buildMro, defaultLinearize } from '../../scope-resolution/passes/mro.js';
import {
  isClassLike,
  lookupBindingsAt,
  lookupNameClaim,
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
import {
  stripSwiftTypePreservingDecoration,
  swiftElementType,
  swiftIndexedTypeName,
} from './interpret.js';
import { SWIFT_SUBSCRIPT_MEMBER } from './captures.js';
import {
  prepareSwiftSubscriptChecks,
  resolveSwiftSubscriptMember,
} from './subscript-eligibility.js';
import { groupSwiftFilesByModule } from './target-grouping.js';
import { swiftIsGlobalNameFallbackPlausible } from './name-fallback-visibility.js';
import { qualifySwiftArrayBindings, prepareSwiftArrayOrigins } from './array-identity.js';
import { swiftCallableAccess, swiftIsCallableVisibleFromCaller } from './callable-visibility.js';
import { resolveSwiftFreeFunctionCall } from './free-function-call.js';
import {
  indexSwiftOverloadTypeFacts,
  selectSwiftOverloadByResult,
  selectSwiftOverloadByWrittenTypes,
  swiftCallLabels,
  swiftPrivateMemberVisible,
} from './argument-types.js';
import {
  indexSwiftOverloadLabels,
  swiftLabelsMatch,
  swiftParameterLabels,
} from './overload-labels.js';
import { SWIFT_ON_DEMAND_IMPORT_KINDS, swiftOnDemandImportTargets } from './on-demand-imports.js';

const ZERO_RANGE = { startLine: 0, startCol: 0, endLine: 0, endCol: 0 } as const;

// A provisional constructor may bind to an uppercase function once imports
// and same-target declarations are visible. Preserve cached reference sites.
const refineSwiftCallForms: NonNullable<ScopeResolver['resolveDependentReferences']> = (
  files,
  indexes,
) => {
  const changed = new Map<string, ReferenceSite[]>();
  for (const { filePath, referenceSites } of files) {
    let sites: ReferenceSite[] | undefined;
    for (const [i, site] of referenceSites.entries()) {
      if (site.kind !== 'call' || site.callForm !== 'constructor' || site.rawQualifiedName)
        continue;
      const { bindings } = lookupNameClaim(site.inScope, site.name, indexes, {
        position: site.atRange,
        purpose: 'value',
        callee: true,
      });
      if (
        !bindings.length ||
        !bindings.every(({ def }) => def.type === 'Method' || def.type === 'Function')
      )
        continue;
      sites ??= [...referenceSites];
      sites[i] = { ...site, callForm: 'free' };
    }
    if (sites) changed.set(filePath, sites);
  }
  return changed;
};

const swiftScopeResolver: ScopeResolver = {
  moduleExports: (parsed) => canonicalModuleExports(parsed, canonicalName),
  populateWorkspaceReferences: (parsedFiles, ctx) => {
    canonicalizeWorkspaceBindings(parsedFiles, canonicalName);
    qualifySwiftArrayBindings(parsedFiles, ctx.resolutionConfig, ctx.fileContents);
  },
  language: SupportedLanguages.Swift,
  bindTypeReferences: bindSwiftWrapperReferences,
  languageProvider: swiftProvider,
  elementTypeOf: swiftElementType,
  // An index on a type the program declares (its own `Array<T>`) reads that
  // type's `subscript`, never the spelling's type arguments (#4461).
  indexedTypeName: swiftIndexedTypeName,
  qualifiedTypeLookupSpelling: swiftQualifiedTypeOrigin,
  subscriptMemberName: SWIFT_SUBSCRIPT_MEMBER,
  // A bare type name can denote a different type in the extension's file.
  // Explicit self has the same owner as the enclosing extension method.
  selectReceiverTypeOwner: (receiver, site, { scopeTree, defs }) => {
    if (receiver.source !== 'self' || site.explicitReceiver?.name !== 'self') return;
    const method = scopeTree.getScope(receiver.declaredAtScope);
    if (method?.kind !== 'Function') return;
    const parent = scopeTree.getParent(method.id);
    if (parent?.kind !== 'Class' || !isExtensionClassScope(parent)) return;
    const owner = method.ownedDefs.find(
      (def) => def.type === 'Method' || def.type === 'Constructor',
    )?.ownerId;
    return owner === undefined ? undefined : defs.get(owner);
  },
  // Index sites represent a single unlabeled operand. swiftElementIndexOperand
  // truncates labeled chains before dispatch, and operandParameters excludes
  // declarations that require a label. An uncertain index must stay unresolved.
  resolveReceiverMember: (...args) =>
    resolveSwiftSubscriptMember(...args) ?? resolveSwiftLabeledMember(...args),
  resolveExternalReceiverMember: swiftExternalArrayMember,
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
  populateWorkspaceOwners: populateSwiftExtensionOwners,
  resolveDependentReferences: refineSwiftCallForms,
  resolveUnqualifiedCall: (site, indexes, model) =>
    resolveSwiftExtensionCall(site, indexes, model) ?? resolveSwiftFreeFunctionCall(site, indexes),

  // `super.method()` dispatches through the superclass chain.
  isSuperReceiver: (text) => text.trim() === 'super',

  // Whole-module same-target visibility without `import`.
  populateNamespaceSiblings: (parsedFiles, indexes, ctx) => {
    populateSwiftTargetSiblings(parsedFiles, indexes, ctx);
    prepareSwiftArrayOrigins(parsedFiles, indexes);
    prepareSwiftNestedTypeOrigins(
      parsedFiles,
      indexes,
      ctx.fileContents,
      typePlacements(parsedFiles, ctx.fileContents),
      ctx.resolutionConfig,
    );
    prepareSwiftArrayExtensionMethods(parsedFiles, indexes, ctx);
    prepareSwiftSubscriptChecks(parsedFiles, indexes, ctx);
    indexSwiftOverloadLabels(parsedFiles, indexes);
    indexSwiftOverloadTypeFacts(parsedFiles, indexes, ctx.fileContents);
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

function populateSwiftExtensionOwners(
  parsedFiles: readonly ParsedFile[],
  ctx?: { readonly fileContents: ReadonlyMap<string, string>; readonly resolutionConfig?: unknown },
): void {
  // Every membership: a shared file may extend a type compiled only into a
  // later target. Stamping never overwrites an owner, so the first match wins.
  const filesByTarget = groupSwiftFilesByModule(
    parsedFiles,
    (parsed) => parsed.filePath,
    ctx?.resolutionConfig,
    { allMemberships: true },
  );
  const writtenOwner = swiftWrittenOwner(
    ctx?.fileContents,
    ctx?.resolutionConfig,
    typePlacements(parsedFiles, ctx?.fileContents),
  );
  const { visibleNominalAccess } = swiftNominalAccess(
    parsedFiles,
    swiftPackageRoots(ctx?.fileContents.keys() ?? []),
    ctx?.resolutionConfig,
  );
  for (const files of filesByTarget.values()) {
    stampSwiftExtensionOwnersInTarget(files, { writtenOwner, visibleNominalAccess });
  }
  // A module-qualified owner can be distinguished from a nested type only
  // after imports are known. Retry still-ownerless members against the
  // types visible from the extension's file, including imported subscripts
  // that overload the type's own subscript (#4461).
  const typeDefs = parsedFiles.flatMap((parsed) =>
    parsed.localDefs.filter((def) => isClassLike(def.type) && def.qualifiedName !== undefined),
  );
  if (typeDefs.length === 0) return;
  const canSee = swiftTypeVisibility(parsedFiles, ctx?.resolutionConfig, { exactImports: true });
  stampSwiftExtensionOwnersInTarget(parsedFiles, {
    visibleOwners: (parsed) =>
      groupByQualifiedName(
        typeDefs.filter(
          (def) => canSee(parsed, def) && visibleNominalAccess(def, parsed) !== false,
        ),
      ),
    writtenOwner,
  });
}

type OwnersByName = ReadonlyMap<string, readonly SymbolDefinition[]>;

interface StampOptions {
  /** The owner table for one file; default one table for all `parsedFiles`. */
  readonly visibleOwners?: (parsed: ParsedFile) => OwnersByName;
  /** A sibling's private type must not preempt a visible imported owner. */
  readonly visibleNominalAccess?: ReturnType<typeof swiftNominalAccess>['visibleNominalAccess'];
  /** Narrows a member's owner by the extension's written name. */
  readonly writtenOwner?: SwiftWrittenOwner;
}

function stampSwiftExtensionOwnersInTarget(
  parsedFiles: readonly ParsedFile[],
  options: StampOptions = {},
): void {
  const { visibleOwners, writtenOwner } = options;
  const ownersByName =
    visibleOwners === undefined ? classLikeDefsByQualifiedName(parsedFiles) : null;
  for (const parsed of parsedFiles) {
    const byId = new Map(parsed.scopes.map((scope) => [scope.id, scope]));
    let owners: OwnersByName | null = ownersByName;
    for (const scope of parsed.scopes) {
      const members = extensionMembersOf(scope, byId).filter((def) => def.ownerId === undefined);
      if (members.length === 0) continue;
      owners ??= visibleOwners?.(parsed) ?? new Map();
      const extension =
        scope.kind === 'Function' && scope.parent !== null ? byId.get(scope.parent) : scope;
      const visibleTypes = visibleOwners && owners;
      const accepts = writtenOwnerFilter(writtenOwner, parsed, extension, visibleTypes);
      const visibleOwner = (candidate: SymbolDefinition) =>
        options.visibleNominalAccess?.(candidate, parsed) !== false &&
        accepts?.(candidate) !== false;
      for (const def of members) stampExtensionOwner(def, owners, visibleOwner);
    }
  }
}

/**
 * Methods live on child Function scopes and subscripts on the Class itself.
 * The extension header supplies the written owner for both.
 */
function writtenOwnerFilter(
  writtenOwner: SwiftWrittenOwner | undefined,
  parsed: ParsedFile,
  scope: Scope | undefined,
  visibleTypes: OwnersByName | undefined,
): ((candidate: SymbolDefinition) => boolean) | undefined {
  if (writtenOwner === undefined || scope?.kind !== 'Class') return undefined;
  const written = writtenOwner.of(parsed, scope);
  if (written === undefined) return undefined;
  return (candidate) => writtenOwner.names(candidate, written, visibleTypes);
}

/**
 * Where each type def is declared, read from the scope tree: under an
 * `extension` at any depth, nested in a type, or at the top level. A type
 * under an extension has a qualified name without the extended type's path
 * (`Inner.Deep` for `extension Foo { struct Inner { struct Deep {} } }`).
 */
function typePlacements(
  parsedFiles: readonly ParsedFile[],
  contents?: ReadonlyMap<string, string>,
): (def: SymbolDefinition) => TypePlacement {
  const placements = new Map<string, TypePlacement>();
  for (const parsed of parsedFiles) {
    const source = contents?.get(parsed.filePath);
    const extensionOwner = source === undefined ? undefined : swiftExtensionOwnerReader(source);
    recordTypePlacements(parsed, placements, extensionOwner);
  }
  return (def) => placements.get(def.nodeId) ?? 'top-level';
}

function recordTypePlacements(
  parsed: ParsedFile,
  placements: Map<string, TypePlacement>,
  extensionOwner?: (scope: Scope) => string | undefined,
): void {
  const byId = new Map(parsed.scopes.map((scope) => [scope.id, scope]));
  for (const scope of parsed.scopes) {
    for (const def of scope.ownedDefs) {
      if (!isClassLike(def.type)) continue;
      // A type's own Class scope is not an enclosing one.
      const opensScope = scope.kind === 'Class' && defDeclaresThisClassScope(scope, def);
      placements.set(
        def.nodeId,
        placementFrom(opensScope ? scope.parent : scope.id, byId, extensionOwner),
      );
    }
  }
}

function placementFrom(
  start: ScopeId | null,
  byId: ReadonlyMap<ScopeId, Scope>,
  extensionOwner?: (scope: Scope) => string | undefined,
): TypePlacement {
  let placement: TypePlacement = 'top-level';
  for (let scope = start === null ? undefined : byId.get(start); scope !== undefined; ) {
    if (scope.kind === 'Class') {
      if (isExtensionClassScope(scope)) return { extension: extensionOwner?.(scope) };
      placement = 'nested';
    }
    scope = scope.parent === null ? undefined : byId.get(scope.parent);
  }
  return placement;
}

function classLikeDefsByQualifiedName(
  parsedFiles: readonly ParsedFile[],
): Map<string, SymbolDefinition[]> {
  return groupByQualifiedName(
    parsedFiles.flatMap((parsed) => parsed.localDefs.filter((def) => isClassLike(def.type))),
  );
}

function groupByQualifiedName(defs: readonly SymbolDefinition[]): Map<string, SymbolDefinition[]> {
  const ownersByName = new Map<string, SymbolDefinition[]>();
  for (const def of defs) {
    if (def.qualifiedName === undefined) continue;
    const name = def.qualifiedName.split('.').map(canonicalName).join('.');
    const bucket = ownersByName.get(name);
    if (bucket === undefined) ownersByName.set(name, [def]);
    else bucket.push(def);
  }
  return ownersByName;
}

/**
 * Give an ownerless extension member the unique type its qualified-name prefix
 * names, among the candidates `accepts` keeps.
 */
function stampExtensionOwner(
  def: SymbolDefinition,
  ownersByName: OwnersByName,
  accepts?: (candidate: SymbolDefinition) => boolean,
): void {
  if (def.ownerId !== undefined || def.qualifiedName === undefined) return;
  const dot = def.qualifiedName.lastIndexOf('.');
  if (dot <= 0) return;
  const owner = uniqueOwnerForExtensionPrefix(
    ownersByName,
    def.qualifiedName.slice(0, dot).split('.').map(canonicalName).join('.'),
    accepts,
  );
  if (owner !== undefined) {
    (def as { ownerId?: string }).ownerId = owner.nodeId;
  }
}

/**
 * The defs `scope` adds to an extended type. Extension methods are
 * Function-owned defs whose parent Class minted no type def. Nested locals are
 * Function-owned defs whose parent is another Function; they stay ownerless so
 * they cannot enter implicit-self CALLS. An extension subscript (#4461) is not a
 * function scope: its def sits on the extension's Class scope itself, and it
 * must reach the extended type so an index on that type sees every subscript
 * overload, not only those in the type body.
 */
function extensionMembersOf(
  scope: Scope,
  byId: ReadonlyMap<ScopeId, Scope>,
): readonly SymbolDefinition[] {
  if (scope.kind === 'Class') {
    if (!isExtensionClassScope(scope)) return [];
    return scope.ownedDefs.filter(
      (def) =>
        def.type === 'Method' && def.qualifiedName?.endsWith(`.${SWIFT_SUBSCRIPT_MEMBER}`) === true,
    );
  }
  if (scope.kind !== 'Function') return [];
  const parent = scope.parent === null ? undefined : byId.get(scope.parent);
  return parent?.kind === 'Class' && isExtensionClassScope(parent) ? scope.ownedDefs : [];
}

/**
 * A type-decl Class owns the type that opened it (the same start line and column). Nested
 * types inside an `extension` are also class-like and live on that Class
 * scope; they are not the extended type, so they must not suppress stamping
 * `func added` onto `Foo`.
 */
function isExtensionClassScope(scope: Scope): boolean {
  return !scope.ownedDefs.some((d) => isClassLike(d.type) && defDeclaresThisClassScope(scope, d));
}

function defDeclaresThisClassScope(parent: Pick<Scope, 'range'>, def: SymbolDefinition): boolean {
  const pos = def.declarationRange;
  if (pos)
    return pos.startLine === parent.range.startLine && pos.startCol === parent.range.startCol;
  const at = /#(\d+):(\d+):/.exec(def.nodeId);
  return (
    !at || (Number(at[1]) === parent.range.startLine && Number(at[2]) === parent.range.startCol)
  );
}

/** The shared walk retains precedence for calls without label evidence. */
const resolveSwiftLabeledMember: NonNullable<ScopeResolver['resolveReceiverMember']> = (
  owner,
  name,
  site,
  indexes,
  model,
  exclude,
) => {
  if (site.kind !== 'call' || site.callForm === 'index') return;
  const caller = indexes.scopeTree.getScope(site.inScope);
  if (!caller) return;
  const labels = swiftCallLabels(indexes, caller.filePath, site);
  if (!labels) return;
  const hierarchy = new Set([owner.nodeId, ...indexes.methodDispatch.mroFor(owner.nodeId)]);
  const levels: SymbolDefinition[][] = [];
  const inaccessible: SymbolDefinition[] = [];
  const rejected: string[] = [];
  let declared: readonly SymbolDefinition[] = [];
  for (const id of hierarchy) {
    const local = model.methods.lookupAllByOwner(id, name);
    if (!local.length) continue;
    const methods = local.filter((def) => !exclude?.(def));
    const matches = methods.filter(
      (def) =>
        swiftLabelsMatch(indexes, def, labels) &&
        swiftPrivateMemberVisible(caller, def, indexes) &&
        swiftCallableAccess(caller.filePath, def, indexes) !== false,
    );
    if (matches.length) {
      levels.push(matches);
      declared = local;
    } else {
      inaccessible.push(...local);
    }
    rejected.push(...methods.map((def) => def.nodeId));
  }
  // Even one matching method on the receiver can compete with an inherited
  // overload. Written type evidence is complete only for a single owner.
  const result = resolveAcrossSwiftLevels(site, indexes, levels, true, (candidates) =>
    selectSwiftOverloadByWrittenTypes(
      owner,
      { candidates, declared, inaccessible },
      site,
      caller,
      labels,
      indexes,
    ),
  );
  if (result) return result;
  if (rejected.length) return { kind: 'inapplicable', candidateIds: rejected };
};

/**
 * The method whose implicit `self` an unqualified call can name, and whether
 * that method sits in an extension or in the type declaration itself.
 */
function enclosingSwiftExtensionMethod(
  site: ReferenceSite,
  { scopeTree }: ScopeResolutionIndexes,
): { readonly scope: Scope; readonly inExtension: boolean } | undefined {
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
      return { scope, inExtension: isExtensionClassScope(parent) };
    }
    scope = parent;
  }
  return undefined;
}

function swiftExtensionCandidates(
  site: ReferenceSite,
  scope: Scope,
  indexes: ScopeResolutionIndexes,
  methods: readonly SymbolDefinition[],
) {
  // A type method and an instance method can share a base name and arity.
  // The Swift capture pass binds `self` only in instance method bodies.
  const instanceCaller = scope.typeBindings.get('self')?.source === 'self';
  const labels = swiftCallLabels(indexes, scope.filePath, site);
  const matchingReceiver: SymbolDefinition[] = [];
  const rejectedLabels: string[] = [];
  const rejectedVisibility: string[] = [];
  for (const candidate of methods) {
    if (
      !swiftPrivateMemberVisible(scope, candidate, indexes) ||
      !swiftCallableAccess(scope.filePath, candidate, indexes)
    ) {
      rejectedVisibility.push(candidate.nodeId);
      continue;
    }
    const range = candidate.declarationRange;
    if (range === undefined) return undefined;
    const targetScope = indexes.scopeTree.getScope(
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
  return { matchingReceiver, rejectedLabels, rejectedVisibility };
}

function hasSwiftModuleFunction(
  filePath: string,
  name: string,
  indexes: ScopeResolutionIndexes,
): boolean {
  const moduleScope = indexes.moduleScopes.byFilePath.get(filePath);
  if (moduleScope === undefined) return false;
  return lookupBindingsAt(moduleScope, name, indexes).some(
    ({ def }) =>
      (def.type === 'Function' || def.type === 'Method') &&
      def.ownerId === undefined &&
      (def.qualifiedName === undefined || def.qualifiedName === name),
  );
}

/**
 * Resolve an unqualified call against the enclosing type's implicit `self`.
 *
 * Swift overload resolution sees a subclass's members and the members it
 * inherits together, so a same-named method with other labels on the nearer
 * type does not hide the inherited one (#3426): `step(base: 1)` in `Child`
 * reaches `Base.step(base:)` even when `Child` declares `step(child:)`. The
 * walk visits the owner first, then its MRO, and keeps the applicable
 * candidates of every level as one overload set (see
 * `resolveAcrossSwiftLevels`).
 *
 * An extension method has no other implicit owner, so this hook answers for
 * it. A type declaration's members are already reached by the shared
 * implicit-this walk, which matches on arity only; this hook takes over there
 * only when labels or access ruled out a candidate that walk could pick, or
 * when an inherited overload competes with the nearer ones, or when
 * otherwise identical overloads differ by result type.
 */
function resolveSwiftExtensionCall(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
): ReceiverMemberResolution | undefined {
  const enclosing = enclosingSwiftExtensionMethod(site, indexes);
  if (enclosing === undefined) return undefined;
  const { scope, inExtension } = enclosing;
  const member = scope.ownedDefs.find((def) => def.type === 'Method' || def.type === 'Constructor');
  if (member?.ownerId === undefined) return undefined;
  const visible = swiftExtensionLevels(site, scope, indexes, model, member.ownerId);
  if (!visible) return undefined;
  const { levels, rejectedLabels, rejectedVisibility } = visible;
  if (levels.length > 0) {
    return resolveAcrossSwiftLevels(
      site,
      indexes,
      levels,
      inExtension || rejectedLabels.length > 0 || rejectedVisibility.length > 0,
    );
  }
  const rejected = [...rejectedLabels, ...rejectedVisibility];
  if (rejected.length === 0) return undefined;
  // Defer to ordinary namespace lookup only when a file-level function
  // could answer the call.
  if (hasSwiftModuleFunction(scope.filePath, site.name, indexes)) return undefined;
  return rejectedVisibility.length > 0
    ? {
        kind: 'unknown',
        candidateIds: rejected,
        detail: 'Swift member visibility is inaccessible or could not be established',
      }
    : { kind: 'inapplicable', candidateIds: rejected };
}

function swiftExtensionLevels(
  site: ReferenceSite,
  scope: Scope,
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
  owner: string,
) {
  const rejectedLabels: string[] = [];
  const rejectedVisibility: string[] = [];
  const levels: SymbolDefinition[][] = [];
  const owners = new Set([owner, ...indexes.methodDispatch.mroFor(owner)]);
  for (const ownerId of owners) {
    const methods = model.methods.lookupAllByOwner(ownerId, site.name);
    if (methods.length === 0) continue;
    const matches = swiftExtensionCandidates(site, scope, indexes, methods);
    // A level that cannot be classified ends the walk; nearer levels still answer.
    if (matches === undefined) {
      if (levels.length > 0) break;
      return undefined;
    }
    if (levels.length === 0) {
      rejectedLabels.push(...matches.rejectedLabels);
      rejectedVisibility.push(...matches.rejectedVisibility);
    }
    if (matches.matchingReceiver.length > 0) levels.push(matches.matchingReceiver);
  }
  return { levels, rejectedLabels, rejectedVisibility };
}

/**
 * Narrow the applicable candidates of every level, nearest type first, as
 * one overload set, the way Swift does. An inherited method with the same
 * argument labels and parameter types as a nearer one is overridden by it and
 * leaves the set, so `pick(1)` stays on the override. An inherited overload
 * with another signature competes: `choose("x")` with `Child.choose(_: Any)` and
 * `Base.choose(_: String)` is ambiguous while the call's argument types are
 * unknown, instead of resolving to the nearer `Any` overload.
 *
 * When no inherited candidate competes, the nearest level answers only if
 * `answersNearest`. Only a single matching level can use the written-type
 * selector, which requires all candidates to belong to one owner.
 */
function resolveAcrossSwiftLevels(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  levels: readonly (readonly SymbolDefinition[])[],
  answersNearest: boolean,
  selectOnOneLevel?: (candidates: readonly SymbolDefinition[]) => SymbolDefinition | undefined,
): ReceiverMemberResolution | undefined {
  const nearest = levels[0] ?? [];
  if (!answersNearest && levels.length === 1 && nearest.length < 2) return;
  const { overloadSet, resultOnlyTie } = swiftLevelOverloads(indexes, levels);
  if (overloadSet.length === nearest.length && !answersNearest && !resultOnlyTie) return;
  const candidates = narrowOverloadCandidates(overloadSet, site.arity, site.argumentTypes, {
    argumentTypeClasses: site.argumentTypeClasses,
  });
  if (candidates.length > 1) {
    const selected =
      levels.length === 1
        ? (selectSwiftOverloadByResult(candidates, site, indexes, resultOnlyTie) ??
          selectOnOneLevel?.(candidates))
        : undefined;
    if (selected) return { kind: 'resolved', definition: selected };
    return { kind: 'ambiguous', candidateIds: candidates.map((def) => def.nodeId) };
  }
  const definition = candidates[0];
  return definition === undefined ? undefined : { kind: 'resolved', definition };
}

/** Keep all overloads at the nearest level. A result-only pair can occur
 * anywhere in it, regardless of the order in which files were registered. */
function swiftLevelOverloads(
  indexes: ScopeResolutionIndexes,
  levels: readonly (readonly SymbolDefinition[])[],
) {
  const nearest = levels[0] ?? [];
  const overloadSet = [...nearest];
  const results = new Map<string, string | undefined>();
  let resultOnlyTie = false;
  for (const def of nearest) {
    const key = swiftParameterKey(indexes, def);
    if (key === undefined) continue;
    if (results.has(key) && results.get(key) !== def.returnType) resultOnlyTie = true;
    results.set(key, def.returnType);
  }
  for (const level of levels.slice(1)) {
    for (const def of level) {
      // Without a complete signature, only the very same definition can match.
      const key = swiftParameterKey(indexes, def) ?? def.nodeId;
      if (results.has(key)) continue;
      results.set(key, def.returnType);
      overloadSet.push(def);
    }
  }
  return { overloadSet, resultOnlyTie };
}

/**
 * An inherited method is overridden only when its external argument labels
 * and every parameter type are known and equal: `step(child: Int)` does not
 * override `step(base: Int)`. A method without parameters has neither
 * `parameterTypes` nor recorded labels, so two of them match. An unknown type
 * is an empty slot (see `computeSwiftArityMetadata`), and missing labels on a
 * method with parameters are unknown too; neither proves an override, so such
 * an inherited overload keeps competing.
 */
function swiftParameterKey(
  indexes: ScopeResolutionIndexes,
  def: SymbolDefinition,
): string | undefined {
  const types = def.parameterTypes ?? [];
  if (types.length === 0) return '()';
  if (types.includes('')) return;
  const labels = swiftParameterLabels(indexes, def);
  return labels && JSON.stringify([types, labels]);
}

function uniqueOwnerForExtensionPrefix(
  ownersByName: OwnersByName,
  prefix: string,
  accepts?: (candidate: SymbolDefinition) => boolean,
): SymbolDefinition | undefined {
  const seen = new Set<string>();
  const matches: SymbolDefinition[] = [];
  const consider = (defs: readonly SymbolDefinition[] | undefined): void => {
    if (defs === undefined) return;
    for (const def of defs) {
      if (seen.has(def.nodeId) || accepts?.(def) === false) continue;
      seen.add(def.nodeId);
      matches.push(def);
    }
  };
  consider(ownersByName.get(prefix));
  if (!prefix.includes('.')) {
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
