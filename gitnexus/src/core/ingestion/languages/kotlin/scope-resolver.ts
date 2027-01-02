import { resolveKotlinClassifierFactory } from './classifier-factories.js';
import { kotlinWildcardCanSupply } from './standard-types.js';
import {
  kotlinIterableElement,
  kotlinNominalType,
  kotlinNullableTypePattern,
} from './nullable-heritage.js';
import {
  makeScopeId,
  SupportedLanguages,
  type ParsedFile,
  type TypeBindingTakeover,
  type ScopeId,
  type TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { kotlinContainerElementType, kotlinIterableBases } from './captures.js';
import { kotlinIndexedTypeName, normalizeKotlinType } from './interpret.js';
import type { KnowledgeGraph } from '../../../graph/types.js';
import { buildMro, defaultLinearize } from '../../scope-resolution/passes/mro.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import {
  canonicalizeWorkspaceBindings,
  canonicalModuleExports,
} from '../../scope-resolution/scope/canonicalize-bindings.js';
import { canonicalName } from './identifiers.js';
import { resolveDefGraphId } from '../../scope-resolution/graph-bridge/ids.js';
import type { GraphNodeLookup } from '../../scope-resolution/graph-bridge/node-lookup.js';
import { findClassBindingInScope, isClassLike } from '../../scope-resolution/scope/walkers.js';
import { kotlinElementType, kotlinIndexValidationElementType } from './index-operand.js';
import { kotlinProvider } from '../kotlin.js';
import {
  kotlinArityCompatibility,
  kotlinMergeBindings,
  populateKotlinOwners,
  resolveKotlinImportTarget,
  type KotlinResolveContext,
} from './index.js';
import { bindKotlinSmartCasts } from './casts.js';
import { bindKotlinLambdaReceivers, KOTLIN_UNKNOWN_THIS } from './lambda-receivers.js';
import { clearCompanionScopes } from './companion-scopes.js';
import { kotlinImportedOverloads } from './import-target.js';
import {
  applyKotlinCaptureSideChannel,
  clearKotlinClassAnnotationFacts,
  kotlinLoopReturns,
} from './capture-side-channel.js';
import { isKotlinStaticOnly } from './owners.js';
import {
  resolveKotlinQualifiedCallee,
  kotlinQualifiedTypeLookupSpelling,
} from './qualified-callee.js';
import { populateKotlinPackageSiblings, resolveKotlinSamePackageBase } from './package-siblings.js';
import { attachKotlinSpringBeanCandidateMetadata } from './spring-bean-metadata.js';
import { attachKotlinSpringAopMetadata } from './spring-aop.js';
import {
  clearKotlinPackageFacts,
  declarationPosition,
  getKotlinPackageFact,
} from './package-facts.js';
import { attachKotlinSpringDiMetadata } from './spring-di.js';
import { attachKotlinSpringConditionalMetadata } from './spring-conditionals.js';
import { attachKotlinSpringNonHttpHandlerMetadata } from './spring-non-http-handlers.js';
import { attachKotlinSpringConfigBindings } from './spring-config-bindings.js';
import { attachKotlinSpringDynamicLookup } from './spring-dynamic-lookup.js';
import { kotlinConversionRank } from './conversion-rank.js';
import {
  bindKotlinLoopArguments,
  resolveKotlinArgumentCalls,
  kotlinCompanionReceiver,
} from './argument-calls.js';
import {
  bindKotlinIterableArguments,
  resolveKotlinExtensionCall,
  resolveKotlinMember,
  resolveKotlinFreeCall,
  resolveKotlinExternalMember,
  resolveKotlinNestedReceiver,
} from './member-lookup.js';

// An unbound container name can also be the standard library's List or Map.
// Reject unrelated classes only when both packages are known. A missing file
// or a qualified use gives the name-only search too little evidence.
const kotlinTypeMayBeVisible: NonNullable<ScopeResolver['isGlobalNameFallbackPlausible']> = ({
  callerParsed,
  candidate,
  site,
  parsedFileOf,
}) => {
  if (
    !isClassLike(candidate.type) ||
    site.rawQualifiedName ||
    candidate.filePath === callerParsed.filePath
  )
    return true;
  if (!parsedFileOf(candidate.filePath)) return true;
  const from = getKotlinPackageFact(callerParsed.filePath);
  const target = getKotlinPackageFact(candidate.filePath);
  if (from?.status !== 'known' || target?.status !== 'known') return true;
  const pkg = target.packageName;
  if (
    pkg === from.packageName ||
    pkg === 'java.lang' ||
    pkg === 'kotlin' ||
    pkg.startsWith('kotlin.')
  )
    return true;
  const declared = candidate.qualifiedName ?? site.name;
  const path = pkg ? `${pkg}.${declared}` : declared;
  return (
    callerParsed.parsedImports?.some((entry) =>
      entry.kind === 'wildcard'
        ? entry.targetRaw === `${pkg}.*` && kotlinWildcardCanSupply(site.name)
        : (entry.kind === 'named' || entry.kind === 'alias') &&
          entry.localName === site.name &&
          entry.targetRaw === path,
    ) ?? false
  );
};

/**
 * Kotlin scope resolver for RFC #909 Ring 3.
 *
 * Kotlin resolves via the scope-resolution registry — production
 * resolution flows through the scope-resolution pipeline as the sole
 * call-resolution path.
 *
 * **Coverage:** 208/208 fixtures pass after the migration sub-issues
 * #1758–#1763, the
 * companion/instance dispatch fix #1756, and the lambda scopes
 * fix #1757. Covers core import, receiver, companion, default-param,
 * vararg, constructor, local assignment-chain, collection-iteration,
 * smart casts (`when (x) { is T -> … }` and `if (x is T)` — #1758),
 * cross-file iterable return propagation (#1759), single-level
 * method-chain fixpoint receiver types (#1760), parameter-type-narrowed
 * overload target-id selection (#1761), virtual dispatch via constructor
 * RHS (`val x: Animal = Dog()` — #1762), interface default-method
 * dispatch via implements-split MRO (#1763), companion-object vs
 * instance member dispatch (#1756) via the `isStaticOnly` hook
 * (including named companions and MRO-shadow / chain-typebinding /
 * value-receiver crossover cases), and lambda-body Block scopes
 * with scoped type-bindings for explicit parameters and implicit
 * `it` (#1757) via `synthesizeKotlinLambdaBindings` plus the
 * `(lambda_literal) @scope.block` query rule.
 *
 * **Legacy parity skip list:** `LEGACY_RESOLVER_PARITY_EXPECTED_FAILURES.kotlin`
 * in `test/integration/resolvers/helpers.ts` records scope-resolver-only
 * correctness wins that the legacy DAG cannot replicate. As of #1756 /
 * #1757 there are 8 entries covering: the bare companion-vs-instance
 * crossover, three MRO-shadow / standalone-chain cases, the chained-
 * forEach lambda-scope case, the named-companion crossover, and the
 * Case-0 / Case-3b / Case-5 companion crossovers under
 * `kotlin-companion-other-cases`. Each entry is documented inline with
 * its issue ref and rationale.
 */
export const kotlinScopeResolver: ScopeResolver = {
  qualifiedHeritageTypePattern: kotlinNullableTypePattern,
  specializeNullableHeritageFormal: (_owner, _formal, actual) => {
    const type = kotlinNominalType(actual);
    return type === null || type.endsWith('?') ? type : type + '?';
  },
  normalizeNullableHeritageSignature: (type) => kotlinNominalType(type) ?? type,
  moduleExports: (parsed) => canonicalModuleExports(parsed, canonicalName),
  namedItems: kotlinImportedOverloads,
  // Visible overloads coexist under one import name until call-site narrowing.
  // An empty namespace list excludes a file-private declaration from the import.
  wildcardCollisionNamespaces: (def, from) => {
    if (def.type !== 'Function') return ['default'];
    if (def.filePath !== from && def.isExported === false) return [];
    return [def.nodeId];
  },
  populateWorkspaceReferences: (parsedFiles) =>
    canonicalizeWorkspaceBindings(parsedFiles, canonicalName),
  language: SupportedLanguages.Kotlin,
  languageProvider: kotlinProvider,
  importEdgeReason: 'kotlin-scope: import',

  loadResolutionConfig: () => {
    // Drop the module-level `companionScopesByFile` table from any
    // prior workspace pass before this run populates it via
    // `emitKotlinScopeCaptures`. Mirrors the C resolver's
    // `clearStaticNames()` call in `loadResolutionConfig` — the
    // orchestrator awaits this hook exactly once per workspace pass
    // (see `pipeline/phase.ts`), making it the right lifecycle seam
    // for clearing per-language side-channel state. Returns
    // `undefined` because Kotlin has no external resolution config
    // to load.
    clearCompanionScopes();
    clearKotlinClassAnnotationFacts();
    clearKotlinPackageFacts();
    return undefined;
  },

  resolveImportTarget: (targetRaw, fromFile, allFilePaths, _resolutionConfig, context) => {
    const ws: KotlinResolveContext = {
      fromFile,
      allFilePaths,
      parsedFiles: context?.parsedFiles,
    };
    return resolveKotlinImportTarget(
      { kind: 'named', localName: '_', importedName: '_', targetRaw },
      ws,
    );
  },

  mergeBindings: (existing, incoming) => [...kotlinMergeBindings([...existing, ...incoming])],

  checkCrossFileFunctionArity: true,
  constructionSyntax: { bare: true },
  receiverMemberLookupCoversAllCalls: true,
  arityCompatibility: (callsite, def) => kotlinArityCompatibility(def, callsite),

  conversionRankFn: kotlinConversionRank,
  resolveDependentReferences: (files, scopes, _workspace, allFilePaths) =>
    resolveKotlinArgumentCalls(files, scopes, resolveKotlinExtensionCall, allFilePaths),
  resolveReceiverMember: resolveKotlinMember,
  resolveReceiverChainOwner: resolveKotlinNestedReceiver,
  receiverCallSite: kotlinCompanionReceiver,
  resolveExternalReceiverMember: resolveKotlinExternalMember,
  // Shared lookup would otherwise take `this` for the class around the lambda.
  suppressReceiverLookup: (type) => type.rawName === KOTLIN_UNKNOWN_THIS,
  resolveUnqualifiedCall: (site, scopes, model) =>
    resolveKotlinClassifierFactory(site, scopes) ?? resolveKotlinFreeCall(site, scopes, model),

  buildMro: (graph, parsedFiles, nodeLookup) => buildKotlinMro(graph, parsedFiles, nodeLookup),

  // Worker-boundary restore (see `ScopeResolver.applyCaptureSideChannel`).
  // `emitKotlinScopeCaptures` records per-file companion-object scope ids
  // (`markCompanionScope` → `companionScopesByFile`) as a SIDE EFFECT — that
  // state is NOT serialized onto the returned ParsedFile's scopes/defs. On the
  // worker path those marks are populated in the worker process and lost across
  // the MessageChannel / disk store; the main thread reuses the serialized
  // ParsedFile and skips `extractParsedFile`, so `isKotlinStaticOnly` and
  // `populateCompanionMembersOnEnclosingClass` (owners.ts) would see an empty
  // map and companion/static dispatch would emit zero CALLS edges. The worker
  // stashed a plain-data snapshot on `parsed.captureSideChannel` via
  // `kotlinProvider.collectCaptureSideChannel`; this restores it into the
  // module map WITHOUT any tree-sitter re-parse (the #1983 fix). The
  // freshly-extracted leg never calls this — its marks were just populated in
  // this process. Runs BEFORE `populateOwners` so the restored companion map is
  // visible to it.
  applyCaptureSideChannel: applyKotlinCaptureSideChannel,

  populateOwners: (parsed: ParsedFile) => populateKotlinOwners(parsed),

  isSuperReceiver: (text) => text.trim() === 'super',

  // Subscript route only — Kotlin's collection views (`.values`, `.keys`) are
  // properties on the stdlib types, resolved by the ordinary member walk rather
  // than by unwrapping a generic here.
  //
  // Uses the written arguments of `List<User>` or `Map<String, User>` to
  // select the element at the index site. `undefined` means "not
  // a container", so an `operator fun get` class does not fold `cache[k]` onto
  // `Cache` itself. An index on a type the program declares (its own
  // `List<T>`) reads that type's `get`, never the spelling's type arguments
  // (#4461).
  elementTypeOf: kotlinElementType,
  indexValidationElementType: kotlinIndexValidationElementType,
  indexedTypeName: kotlinIndexedTypeName,
  isGlobalNameFallbackPlausible: kotlinTypeMayBeVisible,
  subscriptMemberName: 'get',

  isStaticOnly: isKotlinStaticOnly,

  // `val x = com.acme.mod.make()` / `kqfmod.make().m()`: a package path names a
  // top-level function, read from the declared package facts (#3498 follow-up).
  resolveQualifiedCallee: resolveKotlinQualifiedCallee,
  qualifiedTypeLookupSpelling: kotlinQualifiedTypeLookupSpelling,

  fieldFallbackOnMethodLookup: false,
  propagatesReturnTypesAcrossImports: true,
  collapseMemberCallsByCallerTarget: false,
  hoistTypeBindingsToModule: true,
  freeCallsRequireInstanceOwnership: true,
  postExtractSourceTextPolicy: 'uncached-files',
  populateNamespaceSiblings: populateKotlinPackageSiblings,
  populateRangeBindings: populateKotlinRangeBindings,
  resolveImplicitInheritanceBase: resolveKotlinSamePackageBase,
  emitPostResolutionEdges: (graph, parsedFiles, nodeLookup, indexes) => {
    attachKotlinSpringBeanCandidateMetadata(graph, parsedFiles, nodeLookup, indexes);
    attachKotlinSpringAopMetadata(graph, parsedFiles, nodeLookup, indexes);
    attachKotlinSpringConditionalMetadata(graph, parsedFiles, nodeLookup, indexes);
    attachKotlinSpringDiMetadata(graph, parsedFiles, nodeLookup, indexes);
    attachKotlinSpringNonHttpHandlerMetadata(graph, parsedFiles, nodeLookup, indexes);
    attachKotlinSpringDynamicLookup(graph, parsedFiles, nodeLookup, indexes);
    attachKotlinSpringConfigBindings(graph, parsedFiles, nodeLookup, indexes);
  },
};

/**
 * Kotlin MRO builder — extends `defaultLinearize` (EXTENDS-only) with
 * interface ancestors discovered via `IMPLEMENTS` edges. Interface
 * default methods (`interface Validator { fun validate(): Boolean = true }`)
 * are inherited by implementing classes without an explicit override;
 * the generic MRO would not surface them because the implementor has
 * no `EXTENDS` link to the interface (#1763).
 *
 * Interfaces are appended after the EXTENDS chain (Kotlin resolves
 * conflicts by requiring an explicit override, so first-seen-in-MRO
 * ordering is a reasonable approximation for method lookup). Transitive
 * interface inheritance (`interface A : B`) is closed via BFS.
 */
function buildKotlinMro(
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

  // Direct IMPLEMENTS targets per class-like def.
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

  // For each class, append the transitive closure of interfaces reachable
  // through its own + ancestor classes' IMPLEMENTS edges. Walking
  // ancestors picks up interfaces inherited via the EXTENDS chain
  // (e.g. `class C : B; class B : A; interface A` — C inherits A's
  // interface methods through B).
  for (const [classDefId, extendsMro] of mro) {
    const ancestorChain = [classDefId, ...extendsMro];
    const seeds: string[] = [];
    for (const ancestorId of ancestorChain) {
      for (const ifaceId of directImpls.get(ancestorId) ?? []) {
        seeds.push(ifaceId);
      }
    }
    if (seeds.length === 0) continue;
    const interfaces = closeInterfaces(seeds, directImpls);
    mro.set(classDefId, [...extendsMro, ...interfaces.filter((i) => !extendsMro.includes(i))]);
  }

  // Classes with no EXTENDS still need an MRO entry when they implement
  // interfaces (e.g. `class User : Validator` — no `mro` entry from the
  // EXTENDS-only pass because no EXTENDS edges exist).
  for (const [classDefId, ifaces] of directImpls) {
    if (mro.has(classDefId)) continue;
    mro.set(classDefId, closeInterfaces([...ifaces], directImpls));
  }

  return mro;
}

function closeInterfaces(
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

function iterableElements(scopes: ScopeResolutionIndexes) {
  const elements = new Map<ScopeId, string>();
  for (const base of scopes.referenceSites) {
    if (base.kind !== 'inherits' || base.typeArguments?.length !== 1) continue;
    if (!kotlinIterableBases.has(base.name)) continue;
    if (
      findClassBindingInScope(base.inScope, base.name, scopes, undefined, {
        purpose: 'type',
        uniqueQualifiedNameFallback: false,
      })
    )
      continue;
    elements.set(base.inScope, base.typeArguments[0]);
  }
  return elements;
}

function loopElementResolver(scopes: ScopeResolutionIndexes) {
  let elements: ReadonlyMap<ScopeId, string> | undefined;
  return (ref: TypeRef): TypeRef | undefined => {
    const spelling = ref.declaredSpelling ?? ref.rawName;
    const ownerName = kotlinQualifiedTypeLookupSpelling(ref) ?? ref.rawName;
    const owner = findClassBindingInScope(ref.declaredAtScope, ownerName, scopes, undefined, {
      purpose: 'type',
      uniqueQualifiedNameFallback: false,
    });
    if (!owner) {
      const standard = kotlinContainerElementType(spelling, 'entries', null);
      if (!standard) return;
      return { ...ref, rawName: normalizeKotlinType(standard), declaredSpelling: standard };
    }
    if (!owner.declarationRange) return;
    const id = makeScopeId({
      filePath: owner.filePath,
      range: owner.declarationRange,
      kind: 'Class',
    });
    elements ??= iterableElements(scopes);
    const formal = elements.get(id);
    if (!formal) return;
    // Holder in Iterable<Holder<T>> belongs to the declaration. Only T
    // comes from the producer or parameter that supplied the arguments.
    const element = kotlinIterableElement(
      formal,
      owner.typeParameters ?? [],
      typeApplicationArguments(spelling),
    );
    if (!element) return;
    const fromArgument = element.substituted.has(element.formal.replace(/\?$/, ''));
    const result = {
      ...ref,
      declaredAtScope: fromArgument ? ref.declaredAtScope : id,
      rawName: normalizeKotlinType(element.spelling),
      declaredSpelling: element.spelling,
    };
    if (!fromArgument && element.substituted.size) {
      bindKotlinIterableArguments(result, element.formal, element.substituted, ref.declaredAtScope);
    }
    return result;
  };
}

function bindLoopElements(
  bindArguments: ReturnType<typeof bindKotlinLoopArguments>,
  file: ParsedFile,
  entries: readonly TypeBindingTakeover[],
  headers: ReadonlyMap<string, string | undefined>,
  elementOf: ReturnType<typeof loopElementResolver>,
) {
  let updated: TypeBindingTakeover[] | undefined;
  for (const [i, entry] of entries.entries()) {
    const position = declarationPosition(entry.declaration);
    if (!headers.has(position)) continue;
    const ref = entry.type;
    if (!ref) continue;
    // An unproven element must not inherit the collection's own methods.
    const container = headers.get(position);
    const type = elementOf(
      container
        ? { ...ref, rawName: normalizeKotlinType(container), declaredSpelling: container }
        : ref,
    );
    bindArguments(file.filePath, position, type);
    updated ??= entries.slice();
    updated[i] = { ...entry, type };
  }
  return updated;
}

// The producer's return annotation and local class imports are now linked.
// Change only the loop variable's block-local binding. The function and
// ordinary assignments still denote the collection.
function populateKotlinRangeBindings(
  files: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
  { model }: Parameters<NonNullable<ScopeResolver['populateRangeBindings']>>[2],
) {
  const elementOf = loopElementResolver(scopes);
  const bindArguments = bindKotlinLoopArguments(scopes);
  for (const file of files) {
    bindKotlinSmartCasts(file, scopes, model);
    const positions = kotlinLoopReturns.get(file.filePath);
    if (!positions) continue;
    const headers = new Map(
      positions.map((entry) => (typeof entry === 'string' ? ([entry, undefined] as const) : entry)),
    );
    for (const scope of file.scopes) {
      const bindings = scope.typeBindingTakeovers;
      if (!bindings) continue;
      for (const [name, entries] of bindings) {
        const updated = bindLoopElements(bindArguments, file, entries, headers, elementOf);
        // The range hook writes the type map. Keep the finalized array and
        // each declaration anchor intact for other readers of the old facts.
        if (updated) (bindings as Map<string, readonly TypeBindingTakeover[]>).set(name, updated);
      }
    }
  }
  // Loop variables and smart casts can be receivers, so these come last.
  for (const file of files) bindKotlinLambdaReceivers(file, scopes, model);
}
