/**
 * Emit CALLS edges for free-call reference sites whose target is
 * imported (or otherwise visible only via post-finalize scope.bindings).
 *
 * The shared `MethodRegistry.lookup` only consults `scope.bindings`
 * (pre-finalize / local-only) for free calls. Cross-file imports land
 * in `indexes.bindings` (post-finalize). Without this fallback, every
 * `from x import f; f()` resolves to "unresolved".
 *
 * **Free-call dedup contract (Contract Invariant I2):** free calls
 * collapse to one CALLS edge per (caller, target) pair regardless of
 * how many call sites the caller contains. Mirrors the legacy DAG's
 * dedup semantics (what the `default-params` / `variadic` / `overload`
 * fixtures expect). Member calls keep position-based dedup elsewhere.
 *
 * Generic; promoted from `languages/python/scope-resolver.ts` per the scope-resolution
 * generalization plan.
 */

import { declaredNamespaceValue } from '../scope/published-namespace-member.js';
import type {
  DefId,
  NameClaimResult,
  ParameterTypeClass,
  ParsedFile,
  Reference,
  ReferenceSite,
  ScopeId,
  SymbolDefinition,
} from 'gitnexus-shared';
import { EdgeConfidence } from 'gitnexus-shared';
import type { KnowledgeGraph } from '../../../graph/types.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { WorkspaceResolutionIndex } from '../workspace-index.js';
import type { GraphNodeLookup } from '../graph-bridge/node-lookup.js';
import type { ScopeResolver, UnqualifiedCallResolution } from '../contract/scope-resolver.js';
import {
  callSuppressionIdentities,
  providerCallOutcome,
  selectedCallKey,
  type CallOutcomeContext,
} from './provider-call-outcome.js';
import type {
  ResolutionOutcomeRecorder,
  ResolutionSuppressionReason,
} from '../resolution-outcome.js';
import { GLOBAL_NAME_FALLBACK_REASON } from '../../../graph/edge-reasons.js';
import { resolveCallerGraphId, resolveDefGraphId } from '../graph-bridge/ids.js';
import type { CalleeIdSink } from '../graph-bridge/callee-id-sink.js';
import {
  sourceBindingForDefinition,
  type SourceBindingRecorder,
} from '../source-binding-resolution.js';
import {
  lookupNameClaim,
  hasExplicitNameClaim,
  findAllCallableBindingCandidatesInScope,
  findAllCallableBindingsInScope,
  findClassBindingInScope,
  findEnclosingClassDef,
  isClassFileImportGrounded,
  resolveInheritanceBaseInScope,
  type CallableBindingCandidate,
} from '../scope/walkers.js';
import {
  isOverloadAmbiguousAfterNormalization,
  narrowOverloadCandidates,
  type ConversionRankFn,
  type OverloadNarrowingHookCtx,
} from './overload-narrowing.js';

/** Undefined keeps the selected function. Null means the provider ruled it out
 * and no unique enclosing function applies. A replacement keeps its source claim. */
export function applicableFunctionFallback(
  selected: SymbolDefinition | undefined,
  site: ReferenceSite,
  parsed: ParsedFile,
  claim: NameClaimResult,
  scopes: ScopeResolutionIndexes,
  arity: OverloadNarrowingHookCtx['providerArity'],
) {
  if (!selected || arity?.(selected) !== 'incompatible') return;
  if (selected.filePath !== parsed.filePath) return null;
  const narrow = (bindings: NameClaimResult['bindings']) => {
    const byId = new Map(bindings.map(({ def }) => [def.nodeId, def]));
    const candidates = narrowOverloadCandidates(
      [...byId.values()],
      site.arity,
      site.argumentTypes,
      {
        providerArity: arity,
      },
    );
    if (candidates.length === 0) return;
    return candidates.length === 1 ? { candidates, claim } : null;
  };
  const lookup = { position: site.atRange, purpose: 'value' as const, callee: true };
  const visited = new Set<ScopeId>();
  while (claim.scope?.parent && claim.scope.id !== parsed.moduleScope) {
    if (visited.has(claim.scope.id)) return null;
    visited.add(claim.scope.id);
    claim = lookupNameClaim(claim.scope.parent, site.name, scopes, lookup);
    if (claim.status !== 'resolved' || !claim.scope) return null;
    // The finalized module bucket also contains nested declarations.
    const lexical = new Set(claim.scope.bindings.get(site.name)?.map(({ def }) => def.nodeId));
    const bindings = claim.bindings.filter(
      (ref) => ref.origin !== 'local' || lexical.has(ref.def.nodeId),
    );
    if (bindings.some(({ def }) => def.type !== 'Function')) return null;
    const match = narrow(bindings);
    if (match !== undefined) return match;
  }
  if (claim.scope?.id !== parsed.moduleScope) return null;
  const siblings = scopes.bindingAugmentations.get(parsed.moduleScope)?.get(site.name) ?? [];
  return (
    narrow(
      siblings.filter(({ origin, def }) => origin === 'namespace' && def.type === 'Function'),
    ) ?? null
  );
}

export function emitFreeCallFallback(
  graph: KnowledgeGraph,
  scopes: ScopeResolutionIndexes,
  parsedFiles: readonly ParsedFile[],
  nodeLookup: GraphNodeLookup,
  _referenceIndex: {
    readonly bySourceScope: ReadonlyMap<ScopeId, readonly Reference[]>;
  },
  handledSites: Set<string>,
  model: SemanticModel,
  workspaceIndex: WorkspaceResolutionIndex,
  options: {
    readonly allowGlobalFallback?: boolean;
    readonly crossFileFunctionArity?: ScopeResolver['arityCompatibility'];
    /** Language whose pass this is, carried onto the fallback outcome records
     *  so the analyze summary can report guesses/refusals PER LANGUAGE. A
     *  repo-wide total hides which language's rules are the loose ones. */
    readonly language?: string;
    /** Per-language veto on a name guess — see
     *  `ScopeResolver.isGlobalNameFallbackPlausible`. */
    readonly isGlobalNameFallbackPlausible?: ScopeResolver['isGlobalNameFallbackPlausible'];
    readonly isBareConstructorCandidatePlausible?: ScopeResolver['isBareConstructorCandidatePlausible'];
    readonly resolveQualifiedConstructor?: ScopeResolver['resolveQualifiedConstructor'];
    readonly resolutionConfig?: unknown;
    /** Raw source lookup handed to `isGlobalNameFallbackPlausible` (optional). */
    readonly sourceTextOf?: (filePath: string) => string | undefined;
    /** When true, `Type(...)` constructor calls link to the Class def
     *  itself rather than its explicit Constructor. Swift opts in. */
    readonly constructorCallTargetsClass?: boolean;
    /** When true, a constructor-form site's edge gets ` (constructor)`
     *  appended to its reason. See `ScopeResolver.markConstructionSites`. */
    readonly markConstructionSites?: boolean;
    /** When true, a free call whose name binds exactly one class constructs
     *  it (`Plain(1)`) and links like a constructor-form site. From
     *  `ScopeResolver.constructionSyntax.bare`. */
    readonly bareCallConstructs?: boolean;
    readonly isFileLocalDef?: (def: SymbolDefinition) => boolean;
    readonly isCallableVisibleFromCaller?: ScopeResolver['isCallableVisibleFromCaller'];
    /** Whether a type named through a written qualifier (`ns.Type{}`) is
     *  nameable from outside its namespace — `ScopeResolver.isNamespaceMemberVisible`. */
    readonly isNamespaceMemberVisible?: ScopeResolver['isNamespaceMemberVisible'];
    readonly resolveOrdinaryCallables?: ScopeResolver['resolveOrdinaryCallables'];
    readonly resolveAdlCandidates?: (
      site: {
        readonly name: string;
        readonly arity?: number;
        readonly argumentTypes?: readonly string[];
        readonly atRange: {
          readonly startLine: number;
          readonly startCol: number;
        };
      },
      callerParsed: ParsedFile,
      scopes: ScopeResolutionIndexes,
      parsedFiles: readonly ParsedFile[],
    ) => readonly SymbolDefinition[] | undefined;
    /** Module-qualified free-call resolver (#2730) — see
     *  `ScopeResolver.resolveQualifiedFreeCall`. */
    readonly resolveQualifiedFreeCall?: ScopeResolver['resolveQualifiedFreeCall'];
    /** Mirrors `ScopeResolver.qualifiedFreeCallOutranksNameClaim`. */
    readonly qualifiedFreeCallOutranksNameClaim?: boolean;
    readonly resolveUnqualifiedCall?: ScopeResolver['resolveUnqualifiedCall'];
    readonly resolveConstructorCall?: ScopeResolver['resolveConstructorCall'];
    readonly selectedCalls?: Map<string, SymbolDefinition | null>;
    readonly onSelectedCall?: (key: string, definition: SymbolDefinition | null) => void;
    readonly conversionRankFn?: ConversionRankFn;
    readonly conversionOnlyArgTypePrefixes?: readonly string[];
    /** Optional per-language constraint hook threaded into
     *  `narrowOverloadCandidates`. Drops candidates whose template
     *  constraints (e.g. C++ `enable_if_t`, C++20 `requires`) provably
     *  fail at the call site. Three-valued; `'unknown'` keeps the
     *  candidate (monotonicity). */
    readonly constraintCompatibility?: ScopeResolver['constraintCompatibility'];
    /** Platform/language built-in names (e.g. `fetch`, `setTimeout`) that
     *  are never real repository declarations. Gates the finalize-bucket
     *  guard below (#2545) -- see `hasGenuineLexicalBinding`. */
    readonly isBuiltInName?: (name: string) => boolean;
    /** Instance-ownership gate (#2550): a free call may resolve to a
     *  `Method` only when the caller's enclosing class chain (self + MRO)
     *  contains the method's owner. See
     *  `ScopeResolver.freeCallsRequireInstanceOwnership`. */
    readonly freeCallsRequireInstanceOwnership?: boolean;
    readonly implicitThisWalksMro?: boolean;
    readonly recordResolutionOutcome?: ResolutionOutcomeRecorder;
    readonly recordSourceBinding?: SourceBindingRecorder;
    /** Call sites owned by a later precise pass (for example callable-value-flow). */
    readonly skipSites?: ReadonlySet<string>;
    /** Resolved-callee-id capture sink (#2227 U2). Threaded in under `--pdg`
     *  OR for callable-flow's direct-target index (#2437, position-filtered);
     *  `undefined` ⇒ zero overhead, byte-identity (R4). Captured at the CALLS
     *  emit below BEFORE the collapsed `seen` dedup (KTD6) so same-target
     *  multi-line calls are still recorded per site. */
    readonly calleeIdSink?: CalleeIdSink;
  } = {},
): number {
  let emitted = 0;
  const seen = new Set<string>();
  const outcomeContext: CallOutcomeContext = {
    graph,
    scopes,
    nodeLookup,
    model,
  };
  const recordSuppressed = (input: Parameters<typeof recordSuppressedOutcome>[1]): void =>
    recordSuppressedOutcome(options.recordResolutionOutcome, {
      ...input,
      identityContext: outcomeContext,
    });

  // Build an O(1) simple-name -> callable defs index over scopes.defs once
  // per pass so pickUniqueGlobalCallable doesn't re-scan defs.byId.values()
  // per call site. Same name + callable-kind filter that the previous scan
  // applied (see pickUniqueGlobalCallable JSDoc). Cost: O(|defs|) once.
  const globalCallablesBySimpleName = buildGlobalCallableIndex(scopes);
  // Sibling index for constructor-form class fallback. Built once here so
  // pickUniqueGlobalClass is O(1)-per-site rather than re-scanning
  // defs.byId.values() at every constructor call. Same simple-name keying
  // and class-like kind filter the previous per-site scan applied.
  const globalClassesBySimpleName = buildGlobalClassIndex(scopes);
  // `ScopeResolver.isNamespaceMemberVisible` bound once; undefined for every
  // language that does not implement it, which leaves the class lookups as-is.
  const memberVisibleToQualifier = options.isNamespaceMemberVisible;
  const namespaceMemberVisible =
    memberVisibleToQualifier === undefined
      ? undefined
      : (member: SymbolDefinition): boolean => memberVisibleToQualifier({ member });
  // Workspace file-path set for `resolveQualifiedFreeCall` (a module path maps
  // to a file by language convention). Built lazily and once: languages without
  // the hook never pay for it.
  let allFilePathsMemo: ReadonlySet<string> | undefined;
  const allFilePaths = (): ReadonlySet<string> =>
    (allFilePathsMemo ??= new Set(parsedFiles.map((p) => p.filePath)));
  // Candidate-side parse lookup for `isGlobalNameFallbackPlausible`. Built
  // lazily and once, on the same terms as `allFilePaths` above: a language
  // without the hook never pays for the index.
  let parsedByPathMemo: ReadonlyMap<string, ParsedFile> | undefined;
  const parsedFileByPath = (): ((filePath: string) => ParsedFile | undefined) => {
    parsedByPathMemo ??= new Map(parsedFiles.map((p) => [p.filePath, p]));
    return (filePath) => parsedByPathMemo!.get(filePath);
  };
  function refusesGlobalName(
    parsed: ParsedFile,
    site: ReferenceSite,
    candidate: SymbolDefinition,
  ): boolean {
    // A named import cannot bind a declaration proven private to another module.
    const importsPrivateDeclaration =
      candidate.filePath !== parsed.filePath &&
      candidate.isExported === false &&
      parsed.parsedImports.some(
        (imported) =>
          (imported.kind === 'named' || imported.kind === 'alias') &&
          imported.localName === site.name,
      );
    return (
      scopes.nameFallbackFiles?.has(parsed.filePath) === false ||
      scopes.nameFallbackFiles?.has(candidate.filePath) === false ||
      importsPrivateDeclaration ||
      refusedWildcardCandidate(scopes, site, candidate.nodeId) ||
      // Re-exports publish names without binding them in the barrel.
      scopes.moduleExports?.isReexported(parsed.filePath, site.name) ||
      options.isGlobalNameFallbackPlausible?.({
        scopes,
        callerParsed: parsed,
        candidate,
        resolutionConfig: options.resolutionConfig,
        parsedFileOf: parsedFileByPath(),
        sourceTextOf: options.sourceTextOf,
        site: { name: site.name, rawQualifiedName: site.rawQualifiedName, inScope: site.inScope },
      }) === false
    );
  }
  // Per-pass memo of pickUniqueGlobalCallable's post-filter candidate list,
  // keyed (simpleName, callerFilePath). Only created when no per-caller
  // visibility filter applies (the list is then a pure function of name+file —
  // see pickUniqueGlobalCallable). Lets repeated free calls of the same name
  // from one file reuse the same-name-bucket scan instead of re-walking it.
  const scopeDefsCache =
    options.isCallableVisibleFromCaller === undefined
      ? new Map<string, readonly SymbolDefinition[]>()
      : undefined;
  const enclosingInstanceOwnerByScope =
    options.freeCallsRequireInstanceOwnership === true
      ? new Map<ScopeId, SymbolDefinition | null>()
      : undefined;
  const reachableInstanceOwnersByOwner =
    options.freeCallsRequireInstanceOwnership === true
      ? new Map<string, ReadonlySet<string>>()
      : undefined;
  const instanceOwnerKey = (ownerId: string): string => {
    const owner = scopes.defs.get(ownerId as DefId);
    const qualifiedName = owner?.qualifiedName;
    if (qualifiedName === undefined || qualifiedName === '') return ownerId;
    const namespacePrefix = owner.namespacePrefix ?? '';
    return `${namespacePrefix.length}:${namespacePrefix}:${qualifiedName}`;
  };
  const isReachableInstanceOwner = (scopeId: ScopeId, ownerId: string): boolean => {
    let enclosing = enclosingInstanceOwnerByScope?.get(scopeId);
    if (enclosing === undefined) {
      enclosing = findEnclosingClassDef(scopeId, scopes) ?? null;
      enclosingInstanceOwnerByScope?.set(scopeId, enclosing);
    }
    if (enclosing === null) return false;

    let owners = reachableInstanceOwnersByOwner?.get(enclosing.nodeId);
    if (owners === undefined) {
      const mutableOwners = new Set<string>([instanceOwnerKey(enclosing.nodeId)]);
      for (const inheritedOwnerId of scopes.methodDispatch.mroFor(enclosing.nodeId)) {
        mutableOwners.add(instanceOwnerKey(inheritedOwnerId));
      }
      owners = mutableOwners;
      reachableInstanceOwnersByOwner?.set(enclosing.nodeId, owners);
    }
    return owners.has(instanceOwnerKey(ownerId));
  };

  for (const parsed of parsedFiles) {
    type PendingRel = {
      rel: Parameters<KnowledgeGraph['addRelationship']>[0];
      gatedAll: boolean;
      /**
       * The confidence/reason a PRECISELY resolved site (a real binding, not a
       * unique-name guess) proved for this edge; `undefined` while every site
       * collapsed into it so far was a guess. Decided at flush, not by the
       * first site the walk met.
       */
      precise: { confidence: number; reason: string } | undefined;
    };
    const pending = new Map<string, PendingRel>();
    const bindingCandidatesByScope =
      options.freeCallsRequireInstanceOwnership === true
        ? new Map<ScopeId, Map<string, readonly CallableBindingCandidate[]>>()
        : undefined;
    for (const site of parsed.referenceSites) {
      if (site.kind !== 'call') continue;
      if (site.explicitReceiver !== undefined) continue;
      if (options.skipSites?.has(siteKey(parsed.filePath, site)) === true) continue;
      options.recordSourceBinding?.(site, {
        status: 'unresolved',
        targetDefIds: [],
        basis: 'free-call',
      });
      const lookupOptions = {
        position: site.atRange,
        purpose: 'value' as const,
        callee: true,
      };
      let nameClaim = lookupNameClaim(site.inScope, site.name, scopes, lookupOptions);
      const strictClaim = hasExplicitNameClaim(nameClaim, site.name);
      const qualifier =
        site.callForm === 'constructor' ? site.rawQualifiedName?.split(/[.:]/, 1)[0] : undefined;
      let qualifierClaim: NameClaimResult | undefined;
      if (qualifier && qualifier !== site.rawQualifiedName) {
        qualifierClaim =
          qualifier === site.name
            ? nameClaim
            : lookupNameClaim(site.inScope, qualifier, scopes, lookupOptions);
      }
      // The first Widget in Widget.Widget is a namespace. Resolve its member
      // from that import even when the simple-name lookup also found the namespace.
      const namespaceConstructor =
        qualifierClaim?.status === 'resolved' &&
        qualifierClaim.imports.some((edge) => edge.kind === 'namespace') &&
        (qualifierClaim.scope?.kind !== 'Module' || qualifier === site.name);
      const blocksCall =
        strictClaim &&
        !namespaceConstructor &&
        (nameClaim.status === 'blocked' ||
          (nameClaim.status === 'resolved' &&
            !nameClaim.bindings.some(
              (b) =>
                b.def.type === 'Function' ||
                b.def.type === 'Method' ||
                b.def.type === 'Constructor' ||
                b.def.type === 'Class' ||
                b.def.type === 'Struct' ||
                b.def.type === 'Record',
            )));
      // Opt-in (`qualifiedFreeCallOutranksNameClaim`): a module-qualified free call
      // (`mod::fn()`) names its module explicitly, so the path is evidence the lexical name
      // claim is not. The hook then runs before the block, and a defined hit bypasses it.
      // Without the opt-in the hook runs later, exactly where it always has.
      const qualifiedFnDef =
        options.qualifiedFreeCallOutranksNameClaim === true &&
        options.resolveQualifiedFreeCall !== undefined &&
        site.rawQualifiedName !== undefined
          ? options.resolveQualifiedFreeCall(site, parsed, scopes, workspaceIndex, allFilePaths())
          : undefined;
      const constructorTypes =
        site.callForm === 'constructor' && site.rawQualifiedName !== undefined
          ? options.resolveQualifiedConstructor?.({
              callerParsed: parsed,
              callerScope: site.inScope,
              workspaceParsedFiles: parsedFiles,
              rawQualifiedName: site.rawQualifiedName,
              resolutionConfig: options.resolutionConfig,
            })
          : undefined;
      // The first selected type drives the usual construction path below; the others, bound by
      // other compilations of the same file, each get their own edge.
      const constructorOwners = constructorTypes?.[0];
      if (constructorTypes?.length === 0) {
        options.recordSourceBinding?.(site, {
          status: 'blocked',
          targetDefIds: [],
          basis: 'qualified-constructor',
        });
        handledSites.add(siteKey(parsed.filePath, site));
        continue;
      }
      if (blocksCall && qualifiedFnDef === undefined && constructorOwners === undefined) {
        options.recordSourceBinding?.(site, {
          status: 'blocked',
          targetDefIds: [],
          basis: 'lexical-name-claim',
        });
        if (options.resolveAdlCandidates !== undefined) {
          recordSuppressed({
            recordSourceBinding: options.recordSourceBinding,
            site,
            phase: 'free-call-fallback',
            filePath: parsed.filePath,
            name: site.name,
            range: site.atRange,
            reason: 'adl-ordinary-lookup-blocked',
            candidates: [],
          });
          handledSites.add(siteKey(parsed.filePath, site));
        }
        // Competing bindings withhold the edge on purpose, but the site still
        // called something real. Record it so `impact` reports a lower bound
        // instead of a confident zero. Directive and class-scope blocks carry
        // no `competing` marker and stay unrecorded. An aliased import binds
        // the local spelling to another source name, so the drop is recorded
        // under every such name too; the summary counts the site once.
        const competingClaims = nameClaim.claims.filter((claim) => claim.competing === true);
        if (competingClaims.length > 0) {
          const names = new Set([site.name]);
          for (const claim of competingClaims)
            for (const target of claim.competingTargets ?? []) names.add(target);
          for (const name of names)
            options.recordResolutionOutcome?.({
              kind: 'suppressed',
              reason: 'competing-binding-barrier',
              candidateIds: [],
              phase: 'free-call-fallback',
              filePath: parsed.filePath,
              name,
              range: site.atRange,
              siteKind: 'call',
            });
        }
        continue;
      }

      // Constructor form (`new User(...)`): resolve the class, then
      // emit CALLS to its explicit Constructor def (when present) or
      // to the Class node itself (implicit constructor). Legacy emits
      // the same two targets; see test expectations.
      let fnDef: SymbolDefinition | undefined;
      let fnDefFromProvider = false;
      let writtenDefinition: SymbolDefinition | undefined;
      let sourceCandidates: readonly SymbolDefinition[] | undefined;
      // Guess flag starts here so the constructor unique-class pick can mark
      // the same class of guess as `pickUniqueGlobalCallable` below. The
      // veto/label path keys off this flag; declaring it after that pick left
      // constructor-form unique-name hits labeled `import-resolved` at 0.85.
      let fnDefFromGlobalNameFallback = false;
      // Language visibility vetoes the constructed TYPE (Class/Struct), not a
      // Constructor child — Go refuses any `qualifiedName` containing `.`.
      let globalFallbackVetoTarget: SymbolDefinition | undefined;
      let invisibleConstructor = false;
      let resolution: UnqualifiedCallResolution | undefined;
      if (site.callForm === 'constructor') {
        // `ns.Type{}` names its type through a namespace import: a type the
        // language will not let that qualifier reach is not found, rather than
        // rediscovered below by its simple name (`namespaceMemberVisible`).
        const classLookupOptions = {
          ...lookupOptions,
          ...(namespaceMemberVisible !== undefined ? { namespaceMemberVisible } : {}),
        };
        // Lexical / written-qualifier first. A bare unique type with no
        // import/#include evidence is a guess (JS `new UniqueWidget()`,
        // Go unexported `uniqueWidget{}`). A unique type whose file is
        // imported, whose import resolved to this def, or whose name
        // was imported is precise — C++ `#include "user.h"` and Rust
        // `use`/`pub use` often mint no lexical class binding. An
        // imported sibling file of a different name is not evidence.
        // A local namespace import shadows a module import with the same name.
        const separator = site.rawQualifiedName?.lastIndexOf('.') ?? -1;
        const publications =
          separator > 0 && site.rawQualifiedName
            ? declaredNamespaceValue(
                site.rawQualifiedName.slice(0, separator),
                site.name,
                site.inScope,
                scopes,
                site.atRange,
              )
            : undefined;
        const declared =
          publications?.size === 1 ? publications.values().next().value?.def : undefined;
        if (
          constructorOwners === undefined &&
          publications !== undefined &&
          declared?.type !== 'Class'
        ) {
          options.recordSourceBinding?.(site, {
            status: publications && publications.size > 1 ? 'ambiguous' : 'blocked',
            targetDefIds: publications && publications.size > 1 ? [...publications.keys()] : [],
            basis: 'namespace-member',
          });
          handledSites.add(siteKey(parsed.filePath, site));
          continue;
        }
        let classDef =
          constructorOwners?.[0] ??
          declared ??
          (namespaceConstructor && site.rawQualifiedName
            ? findClassBindingInScope(
                site.inScope,
                site.rawQualifiedName,
                scopes,
                undefined,
                classLookupOptions,
              )
            : resolveInheritanceBaseInScope(
                site.inScope,
                site.name,
                scopes,
                site.rawQualifiedName,
                undefined,
                {
                  ...classLookupOptions,
                  uniqueQualifiedNameFallback: site.rawQualifiedName !== undefined,
                },
              ));
        if (classDef === undefined && !namespaceConstructor) {
          classDef =
            findClassBindingInScope(site.inScope, site.name, scopes, undefined, {
              ...classLookupOptions,
              uniqueQualifiedNameFallback: true,
            }) ??
            (options.allowGlobalFallback === true && !strictClaim
              ? pickUniqueGlobalClass(site.name, globalClassesBySimpleName)
              : undefined);
          if (
            classDef !== undefined &&
            classDef.type !== 'Interface' &&
            site.rawQualifiedName === undefined &&
            (scopes.nameFallbackFiles?.has(parsed.filePath) === false ||
              scopes.nameFallbackFiles?.has(classDef.filePath) === false ||
              !isClassFileImportGrounded(site.inScope, classDef, scopes, site.name))
          ) {
            fnDefFromGlobalNameFallback = true;
            globalFallbackVetoTarget = classDef;
          }
        }
        if (classDef !== undefined && classDef.type !== 'Interface') {
          invisibleConstructor =
            site.rawQualifiedName === undefined &&
            options.isBareConstructorCandidatePlausible?.({
              callerParsed: parsed,
              candidate: classDef,
              workspaceParsedFiles: parsedFiles,
              site,
              resolutionConfig: options.resolutionConfig,
            }) === false;
          writtenDefinition = classDef;
          // Most languages link `Type(...)` to the explicit Constructor def
          // when one exists (else the Class). Languages that model the call
          // as a reference to the type itself opt into
          // `constructorCallTargetsClass` and always link to the Class.
          if (options.constructorCallTargetsClass) {
            fnDef = classDef;
          } else {
            const constructors =
              constructorOwners && constructorOwners.length > 1
                ? constructorOwners.flatMap((owner) =>
                    explicitConstructors(owner, workspaceIndex, scopes),
                  )
                : explicitConstructors(classDef, workspaceIndex, scopes);
            if (constructors.length > 0)
              resolution = options.resolveConstructorCall?.(
                classDef,
                constructors,
                site,
                scopes,
                model,
              );
            if (!resolution) fnDef = pickConstructorOrClass(classDef, constructors, site.arity);
          }
        }
      } else if (site.rawQualifiedName === undefined) {
        resolution = options.resolveUnqualifiedCall?.(site, scopes, model);
      }
      if (resolution?.kind === 'resolved' || resolution?.kind === 'implementation') {
        fnDef = resolution.definition;
        fnDefFromProvider = true;
      } else if (resolution !== undefined) {
        const key = selectedCallKey(parsed.filePath, site.atRange);
        options.selectedCalls?.set(key, null);
        options.onSelectedCall?.(key, null);
        options.recordSourceBinding?.(site, {
          status:
            resolution.kind === 'ambiguous'
              ? 'ambiguous'
              : resolution.kind === 'inapplicable'
                ? 'blocked'
                : 'unresolved',
          targetDefIds: resolution.candidateIds,
          basis:
            resolution.kind === 'ambiguous'
              ? 'member-lookup-ambiguous'
              : `overload-${resolution.kind}`,
        });
        options.recordResolutionOutcome?.(
          providerCallOutcome(
            resolution,
            site,
            parsed.filePath,
            'free-call-fallback',
            outcomeContext,
          ),
        );
        handledSites.add(siteKey(parsed.filePath, site));
        continue;
      }
      // Module-qualified free call (`mod::fn()`): the source named the module
      // explicitly, so that path outranks every lexical tier below — otherwise
      // the scope-chain walk binds the bare tail to a same-named definition in
      // the caller's own file and emits a self-loop instead of the real
      // cross-module edge (#2730). Only fires when the language populated
      // `rawQualifiedName` AND provides the hook; `undefined` falls through to
      // the unchanged chain, so this tier is strictly additive. With the
      // `qualifiedFreeCallOutranksNameClaim` opt-in the hook was resolved above, before the
      // name-claim block, so that a hit also outranks a lexical name claim.
      if (fnDef === undefined) {
        if (options.qualifiedFreeCallOutranksNameClaim === true) {
          fnDef = qualifiedFnDef;
        } else if (
          options.resolveQualifiedFreeCall !== undefined &&
          site.rawQualifiedName !== undefined
        ) {
          fnDef = options.resolveQualifiedFreeCall(
            site,
            parsed,
            scopes,
            workspaceIndex,
            allFilePaths(),
          );
        }
      }
      // Implicit-this overload narrowing: an unqualified call inside
      // a method body might be calling a sibling overload on the
      // enclosing class. When the workspace has multiple methods of
      // the same name in a single class, choose the best match by
      // arity + argument types.
      let fnDefFromImplicitThis = false;
      if (fnDef === undefined && !strictClaim) {
        fnDef = pickImplicitThisOverload(site, scopes, workspaceIndex, model, {
          conversionRankFn: options.conversionRankFn,
          conversionOnlyArgTypePrefixes: options.conversionOnlyArgTypePrefixes,
          constraintCompatibility: options.constraintCompatibility,
          implicitThisWalksMro: options.implicitThisWalksMro,
        });
        fnDefFromImplicitThis = fnDef !== undefined;
      }
      // Scope-chain callable lookup. First-match preserves scope-chain
      // precedence (local shadows import). When a conversion-rank function
      // is available AND the binding scope contains multiple overloads,
      // refine with `narrowOverloadCandidates` to pick the best overload
      // by argument types (#1578). The first-match result is kept as a
      // fallback when narrowing is indeterminate.
      if (fnDef === undefined) {
        if (
          options.resolveAdlCandidates === undefined ||
          options.resolveOrdinaryCallables === undefined
        ) {
          // Non-ADL path: first-match preserves scope-chain precedence
          // (local shadows import). When a conversion-rank function is
          // available AND the binding scope contains multiple overloads,
          // refine with narrowOverloadCandidates (#1578).
          let bindingCandidates: readonly CallableBindingCandidate[] | undefined;
          if (bindingCandidatesByScope !== undefined) {
            let byName = bindingCandidatesByScope.get(site.inScope);
            if (byName === undefined) {
              byName = new Map();
              bindingCandidatesByScope.set(site.inScope, byName);
            }
            const cacheName = `${site.name}:${site.atRange.startLine}:${site.atRange.startCol}`;
            bindingCandidates = byName.get(cacheName);
            if (bindingCandidates === undefined) {
              bindingCandidates = findAllCallableBindingCandidatesInScope(
                site.inScope,
                site.name,
                scopes,
                lookupOptions,
              );
              byName.set(cacheName, bindingCandidates);
            }
          }
          let eligibleBindingCandidates: readonly CallableBindingCandidate[] | undefined;
          if (bindingCandidates === undefined) {
            sourceCandidates = findAllCallableBindingsInScope(
              site.inScope,
              site.name,
              scopes,
              lookupOptions,
            );
          } else {
            eligibleBindingCandidates = bindingCandidates.filter((candidate) => {
              const def = candidate.def;
              if (
                def.type !== 'Method' ||
                def.ownerId === undefined ||
                def.filePath !== parsed.filePath
              ) {
                return true;
              }
              const ownerReachable = isReachableInstanceOwner(site.inScope, def.ownerId);
              const staticallyImported = candidate.bindings.some(
                (binding) => binding.visibility === 'static-member-import',
              );
              return ownerReachable || staticallyImported;
            });
            sourceCandidates = eligibleBindingCandidates.map((candidate) => candidate.def);
            if (sourceCandidates.length === 0 && bindingCandidates.length > 0) {
              recordSuppressed({
                recordSourceBinding: options.recordSourceBinding,
                site,
                phase: 'free-call-fallback',
                filePath: parsed.filePath,
                name: site.name,
                range: site.atRange,
                reason: 'free-call-instance-ownership',
                candidates: bindingCandidates.map((candidate) => candidate.def),
              });
            }
          }
          const arityCompatibility = options.crossFileFunctionArity;
          // Local declarations retain lexical precedence when their arguments
          // can bind. Labels and outside lambdas can rule out a fixed-arity candidate.
          const functionArity =
            arityCompatibility &&
            ((definition: SymbolDefinition) =>
              definition.type === 'Function' &&
              (definition.filePath !== parsed.filePath ||
                definition.variadicParameter !== undefined ||
                site.hasTrailingLambda === true ||
                (site.namedArguments !== undefined && definition.parameterNames !== undefined))
                ? arityCompatibility(site, definition)
                : undefined);
          fnDef = sourceCandidates[0];
          if (
            fnDef !== undefined &&
            options.isBuiltInName?.(site.name) === true &&
            fnDef.filePath === parsed.filePath &&
            eligibleBindingCandidates?.some((candidate) =>
              candidate.bindings.some((binding) => binding.visibility === 'static-member-import'),
            ) !== true &&
            !hasGenuineLexicalBinding(site.inScope, site.name, scopes)
          ) {
            // A platform/language built-in (e.g. `fetch`, `setTimeout`)
            // with no binding reachable via the TRUE lexical scope chain
            // (Scope.bindings only) -- the match came solely from
            // finalize's per-file "local + imports + wildcards" bucket,
            // which flattens every declaration in the file onto the
            // module scope regardless of true nesting depth
            // (gitnexus-shared's `materializeBindings`). That flattening
            // is correct for its purpose (cross-file import targets) but
            // over-matches same-file built-in-shadowing declarations that
            // were never really module-scope-visible -- e.g. a Cloudflare
            // Worker's `export default { fetch(req) {} }` handler (#2545).
            // Leave the call unresolved rather than emit a false edge.
            //
            // `fnDef.filePath === parsed.filePath` is the load-bearing
            // guard against a real regression: `materializeBindings`'s
            // flat bucket is per-file, so the leak this guard targets is
            // ALWAYS same-file. A cross-file match at this point can only
            // come from a genuine import/namespace/workspace-FQN channel
            // (the separate, gated `pickUniqueGlobalCallable` global
            // fallback runs later and isn't what populated `fnDef` here)
            // -- e.g. `import { fetch } from './fetch-polyfill'` must
            // keep resolving. Without this check, that import silently
            // stopped resolving (verified via a scratch probe fixture).
            fnDef = undefined;
          }
          if (
            fnDef !== undefined &&
            (options.conversionRankFn !== undefined || bindingCandidates !== undefined)
          ) {
            const allCallables = sourceCandidates;
            if (allCallables.length > 1) {
              const narrowed = narrowOverloadCandidates(
                allCallables,
                site.arity,
                site.argumentTypes,
                {
                  providerArity: functionArity,
                  argumentTypeClasses: site.argumentTypeClasses,
                  conversionRankFn: options.conversionRankFn,
                  conversionOnlyArgTypePrefixes: options.conversionOnlyArgTypePrefixes,
                  constraintCompatibility: options.constraintCompatibility,
                },
              );
              if (narrowed.length === 1) {
                fnDef = narrowed[0];
                sourceCandidates = narrowed;
              } else if (narrowed.length > 1) {
                // Multiple survivors after conversion-rank scoring.
                // Suppress when all candidates share the same file (true
                // overloads) — mirrors ADL merged-candidate path behavior.
                // Cross-file candidates are shadowing; keep first-match.
                const sameFile = narrowed.every((d) => d.filePath === narrowed[0]!.filePath);
                // Once the first lexical choice is inapplicable it cannot
                // break a tie between the surviving sibling declarations.
                if (sameFile || functionArity?.(fnDef) === 'incompatible') {
                  recordSuppressed({
                    recordSourceBinding: options.recordSourceBinding,
                    site,
                    phase: 'free-call-fallback',
                    filePath: parsed.filePath,
                    name: site.name,
                    range: site.atRange,
                    reason: suppressionReasonForOverload(narrowed, site.arity, {
                      conversionRankFn: options.conversionRankFn,
                      argumentTypes: site.argumentTypes,
                    }),
                    candidates: narrowed,
                  });
                  handledSites.add(siteKey(parsed.filePath, site));
                  continue;
                }
              }
              // narrowed.length === 0: keep the first-match fnDef —
              // preserves local-shadows-import.
              if (narrowed.length === 0) sourceCandidates = [];
            }
          }
          const alternative = applicableFunctionFallback(
            fnDef,
            site,
            parsed,
            nameClaim,
            scopes,
            functionArity,
          );
          if (fnDef && alternative === null) {
            options.recordSourceBinding?.(site, {
              status: 'unresolved',
              targetDefIds: [fnDef.nodeId],
              basis: 'free-call-incompatible',
            });
            handledSites.add(siteKey(parsed.filePath, site));
            continue;
          }
          nameClaim = alternative?.claim ?? nameClaim;
          fnDef = alternative?.candidates[0] ?? fnDef;
          sourceCandidates = alternative?.candidates ?? sourceCandidates;
        } else {
          // The provider owns declaration normalization and lexical barriers
          // for its argument-dependent candidate tier.
          const {
            callables: ordinary,
            nonCallableFound,
            blockScopeDeclFound,
          } = options.resolveOrdinaryCallables(site.inScope, site.name, scopes, lookupOptions);
          const adlSuppressed = nonCallableFound || blockScopeDeclFound;
          const adl = adlSuppressed
            ? undefined
            : options.resolveAdlCandidates(
                {
                  name: site.name,
                  arity: site.arity,
                  argumentTypes: site.argumentTypes,
                  atRange: {
                    startLine: site.atRange.startLine,
                    startCol: site.atRange.startCol,
                  },
                },
                parsed,
                scopes,
                parsedFiles,
              );

          const key = siteKey(parsed.filePath, site);
          if (adlSuppressed && ordinary.length === 0) {
            recordSuppressed({
              recordSourceBinding: options.recordSourceBinding,
              site,
              phase: 'free-call-fallback',
              filePath: parsed.filePath,
              name: site.name,
              range: site.atRange,
              reason: 'adl-ordinary-lookup-blocked',
              candidates: ordinary,
            });
            handledSites.add(key);
            continue;
          }
          if (adl === undefined || adl.length === 0) {
            // No ADL contribution. Default behavior: `ordinary[0]` —
            // scope-chain walk preserves local-shadows-import precedence.
            //
            // Narrowing kicks in when either disambiguation signal is
            // present: any candidate carries `templateConstraints`
            // (SFINAE / `requires`-clause guarded templates, #1579), OR
            // a conversion-rank function is provided (#1606 / #1578).
            // Both hooks are threaded into `narrowOverloadCandidates`
            // via the unified `OverloadNarrowingHookCtx`.
            const hasConstraints = ordinary.some((d) => d.templateConstraints !== undefined);
            const canNarrow = hasConstraints || options.conversionRankFn !== undefined;
            if (ordinary.length === 0 || !canNarrow) {
              fnDef = ordinary[0];
              sourceCandidates = ordinary;
            } else {
              const narrowed = narrowOverloadCandidates(ordinary, site.arity, site.argumentTypes, {
                argumentTypeClasses: site.argumentTypeClasses,
                conversionRankFn: options.conversionRankFn,
                incompatibleConversionsAreFinal: blockScopeDeclFound,
                conversionOnlyArgTypePrefixes: options.conversionOnlyArgTypePrefixes,
                constraintCompatibility: options.constraintCompatibility,
              });
              if (narrowed.length === 1) {
                fnDef = narrowed[0];
                sourceCandidates = narrowed;
              } else if (narrowed.length === 0) {
                handledSites.add(key);
                continue;
              } else {
                // These candidates share the selected lexical tier. Different
                // files do not establish precedence between imported overloads.
                recordSuppressed({
                  recordSourceBinding: options.recordSourceBinding,
                  site,
                  phase: 'free-call-fallback',
                  filePath: parsed.filePath,
                  name: site.name,
                  range: site.atRange,
                  reason: suppressionReasonForOverload(narrowed, site.arity, {
                    conversionRankFn: options.conversionRankFn,
                    argumentTypes: site.argumentTypes,
                  }),
                  candidates: narrowed,
                });
                handledSites.add(key);
                continue;
              }
            }
          } else {
            const merged: SymbolDefinition[] = [];
            const seenMerge = new Set<string>();
            const push = (defs: readonly SymbolDefinition[]): void => {
              for (const d of defs) {
                if (seenMerge.has(d.nodeId)) continue;
                seenMerge.add(d.nodeId);
                merged.push(d);
              }
            };
            push(ordinary);
            push(adl);

            const narrowed = narrowOverloadCandidates(merged, site.arity, site.argumentTypes, {
              argumentTypeClasses: site.argumentTypeClasses,
              conversionRankFn: options.conversionRankFn,
              conversionOnlyArgTypePrefixes: options.conversionOnlyArgTypePrefixes,
              constraintCompatibility: options.constraintCompatibility,
            });
            if (narrowed.length === 1) {
              fnDef = narrowed[0];
              sourceCandidates = narrowed;
            } else if (narrowed.length === 0) {
              handledSites.add(key);
              continue;
            } else if (narrowed.length > 1) {
              recordSuppressed({
                recordSourceBinding: options.recordSourceBinding,
                site,
                phase: 'free-call-fallback',
                filePath: parsed.filePath,
                name: site.name,
                range: site.atRange,
                reason: suppressionReasonForOverload(narrowed, site.arity, {
                  conversionRankFn: options.conversionRankFn,
                  argumentTypes: site.argumentTypes,
                }),
                candidates: narrowed,
              });
              if (isOverloadAmbiguousAfterNormalization(narrowed, site.arity)) {
                handledSites.add(key);
                continue;
              }
              // Multiple survivors remain after conversion-rank scoring;
              // suppress instead of picking arbitrarily.
              handledSites.add(key);
              continue;
            }
          }
        }
      }
      // Bare-call construction (`Plain(1)`): no callable answers the name, and
      // every binding of it is one class, so the call constructs it. A value
      // sharing the name (`Plain = 1` from another star import) leaves it open.
      if (fnDef === undefined && options.bareCallConstructs === true) {
        const [cls, ...others] = classBindingsOf(nameClaim.bindings);
        if (
          cls !== undefined &&
          others.length === 0 &&
          nameClaim.bindings.every((binding) => binding.def.nodeId === cls.nodeId)
        ) {
          writtenDefinition = cls;
          // Drop the callable lookup's empty list, which would otherwise record
          // the site as an incompatible free call.
          sourceCandidates = undefined;
          fnDef =
            options.constructorCallTargetsClass === true
              ? writtenDefinition
              : pickConstructorOrClass(
                  writtenDefinition,
                  explicitConstructors(writtenDefinition, workspaceIndex, scopes),
                  site.arity,
                );
        }
      }
      // Name-guess tier: pickUniqueGlobalCallable consults no import context —
      // it resolves to any globally-unique callable. Same-package calls are
      // usually caught by nearest-scope lookup before reaching here, so what
      // lands in this tier is disproportionately cross-module, and a
      // cross-module name match is a guess.
      //
      // Two things make that honest rather than a lie. The language's
      // `isGlobalNameFallbackPlausible` hook refuses candidates its own
      // visibility rules forbid (below), and every edge that survives is
      // emitted with `GLOBAL_NAME_FALLBACK_REASON` at 0.5 rather than
      // masquerading as `import-resolved` at 0.85 (see the emit site).
      if (fnDef === undefined && options.allowGlobalFallback === true && !strictClaim) {
        fnDef = pickUniqueGlobalCallable(
          site.name,
          model,
          globalCallablesBySimpleName,
          parsed.filePath,
          options.isFileLocalDef,
          site.arity,
          options.isCallableVisibleFromCaller !== undefined
            ? (candidate) =>
                options.isCallableVisibleFromCaller!({
                  callerParsed: parsed,
                  candidate,
                  callArity: site.arity,
                  callerScope: site.inScope,
                  scopes,
                })
            : undefined,
          site.argumentTypes,
          site.argumentTypeClasses,
          options.conversionRankFn,
          scopeDefsCache,
          options.conversionOnlyArgTypePrefixes,
          scopes.nameFallbackFiles,
        );
        fnDefFromGlobalNameFallback = fnDef !== undefined;
        if (fnDef !== undefined) globalFallbackVetoTarget = fnDef;
      }
      if (
        fnDef !== undefined &&
        (invisibleConstructor ||
          (fnDefFromGlobalNameFallback &&
            refusesGlobalName(parsed, site, globalFallbackVetoTarget ?? fnDef)))
      ) {
        // A proven refusal also prevents a later reference pass from substituting a looser guess.
        options.recordResolutionOutcome?.({
          kind: 'fallback-refused',
          candidateId: fnDef.nodeId,
          language: options.language,
          phase: 'free-call-fallback',
          filePath: parsed.filePath,
          name: site.name,
          range: site.atRange,
        });
        handledSites.add(siteKey(parsed.filePath, site));
        continue;
      }
      if (fnDef === undefined) {
        // A class called with ordinary call syntax still names its type, even
        // when no constructor method exists for a runtime CALLS edge.
        if (options.recordSourceBinding !== undefined) {
          const classes = classBindingsOf(nameClaim.bindings);
          if (classes.length === 1)
            options.recordSourceBinding(
              site,
              sourceBindingForDefinition(
                classes[0]!,
                'construction',
                nameClaim.bindings,
                nameClaim.scope?.id,
              ),
            );
          else if (classes.length > 1)
            options.recordSourceBinding(site, {
              status: 'ambiguous',
              targetDefIds: classes.map((candidate) => candidate.nodeId),
              basis: 'construction',
            });
        }
        continue;
      }
      if (fnDef.isDeleted === true) {
        recordSuppressed({
          recordSourceBinding: options.recordSourceBinding,
          site,
          phase: 'free-call-fallback',
          filePath: parsed.filePath,
          name: site.name,
          range: site.atRange,
          reason: 'selected-callable-deleted',
          candidates: [fnDef],
        });
        handledSites.add(siteKey(parsed.filePath, site));
        continue;
      }
      if (
        (fnDefFromImplicitThis || fnDef.type === 'Method' || fnDef.type === 'Constructor') &&
        options.isCallableVisibleFromCaller !== undefined &&
        !options.isCallableVisibleFromCaller({
          callerParsed: parsed,
          candidate: fnDef,
          callArity: site.arity,
          callerScope: site.inScope,
          scopes,
        })
      ) {
        options.recordSourceBinding?.(site, {
          status: 'blocked',
          targetDefIds: [fnDef.nodeId],
          basis: 'callable-visibility',
        });
        handledSites.add(siteKey(parsed.filePath, site));
        continue;
      }
      // Observe the source declaration BEFORE constructor retargeting, caller
      // mapping and edge collapse can discard or change its identity.
      if (resolution?.kind === 'implementation') {
        options.recordSourceBinding?.(site, {
          status: 'unresolved',
          targetDefIds: resolution.candidateIds,
          basis: 'overload-unknown',
        });
      } else if (options.recordSourceBinding !== undefined) {
        const sourceDef = writtenDefinition ?? fnDef;
        const candidateIds = [
          ...new Set(sourceCandidates?.map((candidate) => candidate.nodeId) ?? [sourceDef.nodeId]),
        ];
        options.recordSourceBinding(
          site,
          fnDefFromGlobalNameFallback
            ? {
                status: 'unresolved',
                targetDefIds: [sourceDef.nodeId],
                basis: 'global-name-fallback',
              }
            : candidateIds.length === 0
              ? {
                  status: 'unresolved',
                  targetDefIds: [sourceDef.nodeId],
                  basis: 'free-call-incompatible',
                }
              : candidateIds.length > 1
                ? {
                    ...sourceBindingForDefinition(
                      sourceDef,
                      'free-call-candidates',
                      nameClaim.bindings,
                      nameClaim.scope?.id,
                    ),
                    status: 'ambiguous',
                    targetDefIds: candidateIds,
                    basis: 'free-call-candidates',
                    ...(sourceCandidates !== undefined &&
                    candidateIds.every((id) =>
                      nameClaim.bindings.some((binding) => binding.def.nodeId === id),
                    )
                      ? { candidatesComplete: true as const }
                      : {}),
                  }
                : sourceBindingForDefinition(
                    sourceDef,
                    writtenDefinition === undefined ? 'free-call' : 'construction',
                    nameClaim.bindings,
                    nameClaim.scope?.id,
                  ),
        );
      }
      const callerGraphId = resolveCallerGraphId(
        site.callerScope ?? site.inScope,
        scopes,
        nodeLookup,
        site.atRange,
      );
      if (options.selectedCalls || options.onSelectedCall) {
        const returnSource =
          resolution?.kind === 'implementation' ? (resolution.commonReturnSource ?? null) : fnDef;
        const callKey = selectedCallKey(parsed.filePath, site.atRange);
        options.selectedCalls?.set(callKey, returnSource);
        options.onSelectedCall?.(callKey, returnSource);
      }
      if (fnDefFromProvider) {
        handledSites.add(siteKey(parsed.filePath, site));
        options.recordResolutionOutcome?.(
          providerCallOutcome(
            { kind: 'resolved', definition: fnDef },
            site,
            parsed.filePath,
            'free-call-fallback',
            outcomeContext,
          ),
        );
      }
      const extraTargets = (constructorTypes?.slice(1) ?? []).flatMap((group) => {
        const picked = constructionTargetOf(group, options, site, scopes, model, workspaceIndex);
        return picked === undefined ? [] : [picked];
      });
      for (const target of new Set([fnDef, ...extraTargets])) {
        const tgtGraphId = resolveDefGraphId(target.filePath, target, nodeLookup);
        if (tgtGraphId === undefined || callerGraphId === undefined) continue;
        // Always mark the site as handled — even when the dedup-collapse
        // means we don't add a new edge — so `emit-references` skips its
        // potentially-wrong fallback for the same site.
        handledSites.add(siteKey(parsed.filePath, site));
        // Resolved-callee-id capture (#2227 U2/KTD6/R8): record this CALLS site's
        // resolved target BEFORE the collapsed `seen` dedup. The free-call dedup
        // key drops the line (one edge per caller→target), so capturing after
        // `seen.has` would lose every same-target call past the first — capture
        // here, per site, keyed on `site.atRange` (byte-equal to U1's
        // SiteRecord.at: 1-based line / 0-based col).
        options.calleeIdSink?.add(
          parsed.filePath,
          site.atRange.startLine,
          site.atRange.startCol,
          tgtGraphId,
        );
        if (fnDefFromGlobalNameFallback) {
          options.recordResolutionOutcome?.({
            kind: 'fallback-guessed',
            targetId: target.nodeId,
            language: options.language,
            phase: 'free-call-fallback',
            filePath: parsed.filePath,
            name: site.name,
            range: site.atRange,
          });
        }
        const relId = `rel:CALLS:${callerGraphId}->${tgtGraphId}`;
        // One edge per (caller, callee): `staticGated` is the AND over every site
        // that collapses into it, so a callee reached from one live site and one
        // dead site stays live whichever site the walk meets first. Emission is
        // deferred to the end of this file's sites for that reason.
        const preciseHere = fnDefFromGlobalNameFallback
          ? undefined
          : {
              confidence: EdgeConfidence.resolvedFreeCall,
              // Match legacy DAG's reason convention so consumers that
              // assert `reason === 'import-resolved'` keep working. The
              // construction-site marker is opt-in for the same reason.
              reason: constructionSiteReason(
                target.filePath !== parsed.filePath ? 'import-resolved' : 'local-call',
                site,
                options.markConstructionSites,
              ),
            };
        const pendingRel = pending.get(relId);
        if (pendingRel !== undefined) {
          if (site.staticGated !== true) pendingRel.gatedAll = false;
          // The edge's label is decided at flush time from EVERY site that
          // collapsed into it, not from whichever the walk met first. One site
          // resolved through a real binding PROVES the dependency; a guessed
          // site for the same pair is then redundant evidence, not a taint.
          if (pendingRel.precise === undefined) pendingRel.precise = preciseHere;
          continue;
        }
        if (seen.has(relId)) continue;
        seen.add(relId);
        pending.set(relId, {
          gatedAll: site.staticGated === true,
          precise: preciseHere,
          rel: {
            id: relId,
            sourceId: callerGraphId,
            targetId: tgtGraphId,
            type: 'CALLS',
            // Guess values as placeholders; decided at flush from `precise`.
            confidence: EdgeConfidence.globalNameFallback,
            reason: GLOBAL_NAME_FALLBACK_REASON,
          },
        });
        emitted++;
      }
    }
    for (const { rel, gatedAll, precise } of pending.values()) {
      // A name guess is not an import resolution and must not be spelled like
      // one. It used to be emitted at 0.85 / `'import-resolved'`, which made
      // it indistinguishable from an edge a real import produced — so every
      // consumer that wanted to discount guesses had no field to do it with.
      // 0.5 is the deliberate "coin flip" value, and the reason is what the
      // process/community walks and the MCP tools actually key on, because
      // 0.5 sits exactly ON their thresholds (see graph/edge-reasons.ts).
      // An edge is a guess only when EVERY site that collapsed into it was one;
      // a single precisely resolved site proves it, whatever order the walk
      // met the sites in. Independent of `gatedAll`.
      const labeled =
        precise !== undefined
          ? { ...rel, confidence: precise.confidence, reason: precise.reason }
          : rel;
      graph.addRelationship(gatedAll ? { ...labeled, staticGated: true } : labeled);
    }
  }
  return emitted;
}

/** `reason` of a free-call edge: the legacy string, plus ` (constructor)` for
 *  a construction site when the provider opted in
 *  (`ScopeResolver.markConstructionSites`). */
export function constructionSiteReason(
  base: string,
  site: Pick<ReferenceSite, 'callForm'>,
  markConstructionSites: boolean | undefined,
): string {
  return markConstructionSites === true && site.callForm === 'constructor'
    ? `${base} (constructor)`
    : base;
}

/** The distinct class-like definitions among a name claim's bindings. */
function classBindingsOf(bindings: NameClaimResult['bindings']): SymbolDefinition[] {
  return [
    ...new Map(
      bindings
        .filter(
          (binding) =>
            binding.def.type === 'Class' ||
            binding.def.type === 'Struct' ||
            binding.def.type === 'Record',
        )
        .map((binding) => [binding.def.nodeId, binding.def]),
    ).values(),
  ];
}

function siteKey(
  filePath: string,
  site: {
    readonly atRange: { readonly startLine: number; readonly startCol: number };
  },
): string {
  return `${filePath}:${site.atRange.startLine}:${site.atRange.startCol}`;
}

function suppressionReasonForOverload(
  candidates: readonly SymbolDefinition[],
  arity: number | undefined,
  ctx: {
    readonly conversionRankFn?: ConversionRankFn;
    readonly argumentTypes?: readonly string[];
  },
): ResolutionSuppressionReason {
  if (isOverloadAmbiguousAfterNormalization(candidates, arity)) {
    return 'overload-ambiguous-normalization';
  }
  if (
    ctx.conversionRankFn !== undefined &&
    ctx.argumentTypes !== undefined &&
    ctx.argumentTypes.length > 0
  ) {
    return 'conversion-rank-tied';
  }
  return 'overload-ambiguous';
}

function recordSuppressedOutcome(
  record: ResolutionOutcomeRecorder | undefined,
  input: {
    readonly phase: string;
    readonly filePath: string;
    readonly name: string;
    readonly range: {
      readonly startLine: number;
      readonly startCol: number;
      readonly endLine: number;
      readonly endCol: number;
    };
    readonly reason: ResolutionSuppressionReason;
    readonly candidates: readonly SymbolDefinition[];
    readonly site?: ReferenceSite;
    readonly recordSourceBinding?: SourceBindingRecorder;
    readonly identityContext?: CallOutcomeContext;
  },
): void {
  if (input.site !== undefined)
    input.recordSourceBinding?.(input.site, {
      status: input.candidates.length > 1 ? 'ambiguous' : 'blocked',
      targetDefIds: input.candidates.map((candidate) => candidate.nodeId),
      basis: input.reason,
    });
  record?.({
    kind: 'suppressed',
    phase: input.phase,
    filePath: input.filePath,
    name: input.name,
    range: input.range,
    reason: input.reason,
    candidateIds: input.candidates.map((d) => d.nodeId),
    ...(input.site !== undefined && input.identityContext !== undefined
      ? callSuppressionIdentities(
          input.candidates.map((d) => d.nodeId),
          input.site,
          input.identityContext,
          true,
          input.candidates,
        )
      : { siteKind: input.site?.kind }),
  });
}

/**
 * Build a `simpleName -> callable defs` index from `scopes.defs` once per
 * pass. Mirrors the filter the old per-site scan applied: Function /
 * Method / Constructor, keyed by the last `.`-segment of `qualifiedName`
 * (falling back to the qualifiedName itself when undotted). Used by
 * `pickUniqueGlobalCallable` so every free-call fallback site is O(1)
 * instead of O(|defs|).
 *
 * Exported for unit testing — language-agnostic logic, exercised via synthetic
 * stubs in `pick-unique-global-callable.test.ts`.
 */
export function buildGlobalCallableIndex(
  scopes: ScopeResolutionIndexes,
): ReadonlyMap<string, readonly SymbolDefinition[]> {
  return indexFallbackDefsBySimpleName(
    scopes,
    (type) => type === 'Function' || type === 'Method' || type === 'Constructor',
  );
}

/**
 * Shared body of the two global name indexes: one pass over
 * `scopes.defs.byId` in insertion order, restricted to the pass's
 * name-fallback files and keyed by the last `.`-segment of `qualifiedName`.
 */
function indexFallbackDefsBySimpleName(
  scopes: ScopeResolutionIndexes,
  acceptsType: (type: SymbolDefinition['type']) => boolean,
): ReadonlyMap<string, readonly SymbolDefinition[]> {
  const out = new Map<string, SymbolDefinition[]>();
  for (const def of scopes.defs.byId.values()) {
    if (!acceptsType(def.type)) continue;
    if (scopes.nameFallbackFiles?.has(def.filePath) === false) continue;
    const qualified = def.qualifiedName;
    if (qualified === undefined || qualified.length === 0) continue;
    const dot = qualified.lastIndexOf('.');
    const simple = dot === -1 ? qualified : qualified.slice(dot + 1);
    const bucket = out.get(simple);
    if (bucket) bucket.push(def);
    else out.set(simple, [def]);
  }
  return out;
}

/**
 * Build a `simpleName -> class-like defs` index from `scopes.defs` once per
 * pass — the structural sibling of `buildGlobalCallableIndex`, consumed by
 * `pickUniqueGlobalClass` so constructor-form fallback is O(1)-per-site
 * instead of O(|defs|).
 *
 * **Kind filter (KTD5 — KEEP `'Interface'`):** the set is
 * `Class | Struct | Interface`, matching the idiomatic class-like set used
 * elsewhere in the scope-resolution bridge (`graph-bridge/ids.ts`,
 * `node-lookup.ts`). This is a behavior-PRESERVING perf refactor for all 8
 * `allowGlobalFreeCallFallback` languages — the previous per-site scan used
 * exactly this filter. Excluding Swift `protocol` (`Interface`) defs because
 * protocols aren't instantiable is a *separate* Swift-semantics question with
 * its own test; dropping `Interface` here would be a deliberate
 * behavior-changing edit, not part of U5.
 *
 * Bucket insertion order follows `defs.byId.values()` iteration order, so the
 * downstream "keep first" / ambiguity ordering in `pickUniqueGlobalClass` is
 * byte-identical to the old linear scan (equivalence verified).
 *
 * Exported for unit testing — language-agnostic logic, exercised via synthetic
 * stubs in `pick-unique-global-class.test.ts`.
 */
export function buildGlobalClassIndex(
  scopes: ScopeResolutionIndexes,
): ReadonlyMap<string, readonly SymbolDefinition[]> {
  return indexFallbackDefsBySimpleName(
    scopes,
    (type) => type === 'Class' || type === 'Struct' || type === 'Interface',
  );
}

/**
 * Resolve a free (unqualified, receiver-less) call to a globally-unique
 * callable def by simple name. See the in-body comments for the narrowing
 * order. Exported for unit testing — the `scopeDefsCache` equivalence is
 * exercised via synthetic stubs in `pick-unique-global-callable.test.ts`.
 */
export function pickUniqueGlobalCallable(
  name: string,
  model: SemanticModel,
  globalCallablesBySimpleName: ReadonlyMap<string, readonly SymbolDefinition[]>,
  callerFilePath: string,
  isFileLocalDef?: (def: SymbolDefinition) => boolean,
  callArity?: number,
  isCallerVisible?: (candidate: SymbolDefinition) => boolean,
  callArgTypes?: readonly string[],
  callArgTypeClasses?: readonly ParameterTypeClass[],
  conversionRankFn?: ConversionRankFn,
  scopeDefsCache?: Map<string, readonly SymbolDefinition[]>,
  conversionOnlyArgTypePrefixes?: readonly string[],
  /** Restrict the model-side fallback to the same files as the prebuilt scope index. */
  nameFallbackFiles?: ReadonlySet<string>,
): SymbolDefinition | undefined {
  // The scope-index candidate list is a pure function of (name, callerFilePath):
  // the same-name bucket is fixed for the pass, the file-local filter depends
  // only on the candidate + callerFilePath, and the logical-key dedup is
  // deterministic. When no per-caller visibility filter applies, memoize it so
  // repeated free calls of the same name from one file — the kernel's hot
  // pattern (e.g. `kmalloc` across hundreds of `drivers/` sites, where the
  // same-name bucket has thousands of defs) — reuse the bucket scan instead of
  // re-walking it per site. The cached array is only ever READ by the arity /
  // overload narrowers below (both `.filter()`-based — they never mutate it),
  // so one shared instance across call sites is safe. The cache is bypassed
  // when a visibility filter is present (`isCallerVisible !== undefined`),
  // because the list would then depend on the caller's scope, not just its file.
  const cacheKey =
    scopeDefsCache !== undefined && isCallerVisible === undefined
      ? `${name}\0${callerFilePath}`
      : undefined;
  let scopeDefs: readonly SymbolDefinition[] | undefined =
    cacheKey !== undefined ? scopeDefsCache!.get(cacheKey) : undefined;
  if (scopeDefs === undefined) {
    const built: SymbolDefinition[] = [];
    const scopeSeen = new Set<string>();
    for (const def of globalCallablesBySimpleName.get(name) ?? []) {
      // Skip file-local defs (e.g. C `static` functions) that live in a
      // different file from the caller — they are logically invisible.
      if (isFileLocalDef !== undefined && def.filePath !== callerFilePath && isFileLocalDef(def)) {
        continue;
      }
      // Caller-side visibility filter (e.g., PHP namespace + use-function
      // import gating). When defined, blocks candidates the caller cannot
      // legally reach. Languages without namespace-scoped function resolution
      // leave this undefined → no filtering.
      if (isCallerVisible !== undefined && !isCallerVisible(def)) {
        continue;
      }
      const key = logicalCallableKey(def);
      if (scopeSeen.has(key)) continue;
      scopeSeen.add(key);
      built.push(def);
    }
    scopeDefs = built;
    if (cacheKey !== undefined) scopeDefsCache!.set(cacheKey, built);
  }
  if (scopeDefs.length === 1) return scopeDefs[0];

  // When multiple scope-index candidates exist, attempt arity narrowing
  // before falling back to the semantic-model lookup. This handles
  // registry-primary languages where the model is not populated for the
  // migrated language's files (call-processor skips them).
  if (scopeDefs.length > 1 && callArity !== undefined) {
    const arityMatch = narrowByArity(scopeDefs, callArity);
    if (arityMatch !== undefined) return arityMatch;
  }
  // When arity narrowing left >1 candidate, try overload narrowing with
  // argument types + conversion ranking (#1578). This picks the unique
  // best-rank candidate when exact-type or conversion-rank scoring can
  // disambiguate (e.g., `f(int)` vs `f(double)` called with `f(2.5)`).
  if (scopeDefs.length > 1) {
    const narrowed = narrowOverloadCandidates(scopeDefs, callArity, callArgTypes, {
      argumentTypeClasses: callArgTypeClasses,
      conversionRankFn,
      conversionOnlyArgTypePrefixes,
    });
    if (narrowed.length === 1) return narrowed[0];
  }

  const defs: SymbolDefinition[] = [];
  const seen = new Set<string>();
  const push = (pool: readonly SymbolDefinition[]): void => {
    for (const def of pool) {
      if (nameFallbackFiles?.has(def.filePath) === false) continue;
      // Apply the same file-local linkage filter as Phase 1 —
      // cross-file static defs must never leak through the
      // SemanticModel fallback path.
      if (isFileLocalDef !== undefined && def.filePath !== callerFilePath && isFileLocalDef(def)) {
        continue;
      }
      // Same caller-visibility filter applied to the model-side pool.
      if (isCallerVisible !== undefined && !isCallerVisible(def)) {
        continue;
      }
      const key = logicalCallableKey(def);
      if (seen.has(key)) continue;
      seen.add(key);
      defs.push(def);
    }
  };

  push(model.symbols.lookupCallableByName(name));
  push(model.methods.lookupMethodByName(name));

  if (defs.length === 1) return defs[0];

  // When multiple candidates exist and the call site has a known arity,
  // narrow by parameter count.
  if (defs.length > 1 && callArity !== undefined) {
    const arityMatch = narrowByArity(defs, callArity);
    if (arityMatch !== undefined) return arityMatch;
  }
  // Same argument-type + conversion-rank narrowing for the model pool.
  if (defs.length > 1) {
    const narrowed = narrowOverloadCandidates(defs, callArity, callArgTypes, {
      argumentTypeClasses: callArgTypeClasses,
      conversionRankFn,
      conversionOnlyArgTypePrefixes,
    });
    if (narrowed.length === 1) return narrowed[0];
  }

  return undefined;
}

/**
 * Narrow a list of callable candidates by call-site arity.
 * A def is compatible when `requiredParameterCount <= arity <= parameterCount`.
 * Defs with `parameterCount === undefined` (variadic/unknown) are always kept.
 * Returns the single compatible def, or `undefined` when zero or multiple match.
 */
function narrowByArity(
  defs: readonly SymbolDefinition[],
  callArity: number,
): SymbolDefinition | undefined {
  const compatible = defs.filter((d) => {
    const total = d.parameterCount;
    if (total === undefined) return true; // unknown arity — keep
    const required = d.requiredParameterCount ?? total;
    return required <= callArity && callArity <= total;
  });
  return compatible.length === 1 ? compatible[0] : undefined;
}

function logicalCallableKey(def: SymbolDefinition): string {
  return [
    def.filePath,
    def.qualifiedName ?? '',
    def.type,
    def.parameterCount ?? '',
    def.parameterTypes?.join(',') ?? '',
  ].join('\0');
}

/** The constructor, or the type itself, that a construction of `group` selects, if any. */
function constructionTargetOf(
  group: readonly SymbolDefinition[],
  options: Parameters<typeof emitFreeCallFallback>[8],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
  workspaceIndex: WorkspaceResolutionIndex,
): SymbolDefinition | undefined {
  const [classDef] = group;
  if (classDef === undefined) return undefined;
  if (options.constructorCallTargetsClass) return classDef;
  const constructors = group.flatMap((owner) =>
    explicitConstructors(owner, workspaceIndex, scopes),
  );
  const resolution =
    constructors.length > 0
      ? options.resolveConstructorCall?.(classDef, constructors, site, scopes, model)
      : undefined;
  if (resolution === undefined) return pickConstructorOrClass(classDef, constructors, site.arity);
  return resolution.kind === 'resolved' ? resolution.definition : undefined;
}

function explicitConstructors(
  classDef: SymbolDefinition,
  workspaceIndex: WorkspaceResolutionIndex,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition[] {
  const classScope = workspaceIndex.classScopeByDefId.get(classDef.nodeId);
  if (classScope === undefined) return [];
  const ctors: SymbolDefinition[] = [];
  for (const def of classScope.ownedDefs) {
    if (def.type === 'Constructor') ctors.push(def);
  }
  for (const childId of scopes.scopeTree.getChildren(classScope.id)) {
    const childScope = scopes.scopeTree.getScope(childId);
    if (childScope === undefined || childScope.kind === 'Class') continue;
    for (const def of childScope.ownedDefs) {
      if (def.type === 'Constructor') ctors.push(def);
    }
  }
  return ctors;
}

function pickConstructorOrClass(
  classDef: SymbolDefinition,
  ctors: readonly SymbolDefinition[],
  callArity?: number,
): SymbolDefinition {
  if (ctors.length === 0) return classDef;
  if (callArity !== undefined) {
    const narrowed = narrowByArity(ctors, callArity);
    if (narrowed !== undefined) return narrowed;
  }
  return ctors[0]!;
}

/** Whether a wildcard binding of this name to `id` was refused in the call's scope or an enclosing one. */
function refusedWildcardCandidate(
  scopes: ScopeResolutionIndexes,
  site: { readonly name: string; readonly inScope: string; readonly rawQualifiedName?: string },
  id: string,
): boolean {
  const refusals = scopes.stats.refusedWildcardBindings;
  if (!refusals || site.rawQualifiedName !== undefined) return false;
  let scope = scopes.scopeTree.getScope(site.inScope);
  while (scope) {
    if (refusals.get(scope.id)?.get(site.name)?.has(id)) return true;
    if (scope.parent === null) break;
    scope = scopes.scopeTree.getScope(scope.parent);
  }
  return false;
}

/** Find a unique workspace-wide class-like def by simple name, for a
 *  constructor-form call `Type(...)` whose type lives outside the call
 *  site's lexical bindings (a sibling/imported file). Returns the def
 *  only when all matches share ONE qualified name — i.e. they are
 *  fragments of a single logical type (partial classes / extensions
 *  that re-key onto the same type), which resolve to the same graph
 *  node. Genuinely distinct types with the same simple name are
 *  ambiguous and leave the call unresolved rather than guessing. Gated
 *  by the caller on `allowGlobalFallback`, mirroring
 *  `pickUniqueGlobalCallable`.
 *
 *  Consumes the once-built `buildGlobalClassIndex` (`simpleName ->
 *  class-like defs`) so each call site is O(1) rather than O(|defs|).
 *  The index's `Class | Struct | Interface` kind filter is intentionally
 *  KEPT (KTD5) — see `buildGlobalClassIndex` for why dropping `Interface`
 *  would be a separate, behavior-changing Swift-semantics edit.
 *
 *  Exported for unit testing — language-agnostic logic, exercised via
 *  synthetic stubs in `pick-unique-global-class.test.ts`. The production
 *  call site is the constructor-form fallback in `emitFreeCallFallback`. */
export function pickUniqueGlobalClass(
  name: string,
  index: ReadonlyMap<string, readonly SymbolDefinition[]>,
): SymbolDefinition | undefined {
  let found: SymbolDefinition | undefined;
  for (const def of index.get(name) ?? []) {
    // Same qualified name = same logical type (extension / partial-class
    // fragment); keep the first and don't treat it as ambiguous.
    if (found !== undefined && found.qualifiedName !== def.qualifiedName) return undefined;
    if (found === undefined) found = def;
  }
  return found;
}

/** Walk up from the call-site scope to the enclosing class scope,
 *  pick a method member by name with overload narrowing on arity +
 *  argument types. Returns undefined if there's no enclosing class,
 *  no matching method, OR narrowing leaves multiple compatible
 *  candidates — except when those survivors are a protocol/interface
 *  requirement plus exactly one extension witness, in which case the
 *  witness (the default body) is returned. An inherited class, struct,
 *  or enum member still wins over a protocol-extension default.
 *  Picking `candidates[0]` would emit a high-confidence CALLS edge
 *  whose target depends on registration order rather than a
 *  defensible resolution. Mirrors `pickUniqueGlobalCallable`'s
 *  uniqueness check in the same file (Codex PR #1497 review, finding 2).
 *
 *  Exported for unit testing — language-agnostic logic, exercised
 *  via synthetic stubs in `pick-implicit-this-overload.test.ts`. The
 *  production call site is `applyFreeCallFallback` immediately above. */
export function pickImplicitThisOverload(
  site: {
    readonly inScope: ScopeId;
    readonly name: string;
    readonly arity?: number;
    readonly argumentTypes?: readonly string[];
    readonly argumentTypeClasses?: readonly import('gitnexus-shared').ParameterTypeClass[];
  },
  scopes: ScopeResolutionIndexes,
  workspaceIndex: WorkspaceResolutionIndex,
  model: SemanticModel,
  hookCtx?: {
    readonly conversionRankFn?: ConversionRankFn;
    readonly conversionOnlyArgTypePrefixes?: readonly string[];
    readonly constraintCompatibility?: ScopeResolver['constraintCompatibility'];
    readonly implicitThisWalksMro?: boolean;
  },
): SymbolDefinition | undefined {
  // Find the enclosing Class scope by walking parents.
  let curId: ScopeId | null = site.inScope;
  let classScopeId: ScopeId | undefined;
  while (curId !== null) {
    const sc = scopes.scopeTree.getScope(curId);
    if (sc === undefined) break;
    if (sc.kind === 'Class') {
      classScopeId = sc.id;
      break;
    }
    curId = sc.parent;
  }
  if (classScopeId === undefined) return undefined;

  // O(1) reverse-lookup via inverse map on WorkspaceResolutionIndex.
  const classDefId = workspaceIndex.classScopeIdToDefId.get(classScopeId);
  if (classDefId === undefined) return undefined;

  // Bare calls in an instance method use the same implicit receiver as
  // `self.member()`. Prefer declarations on the enclosing type; when the
  // language opts into MRO implicit-this, walk inherited owners
  // nearest-first and arity-narrow per owner. Compatible-but-ambiguous
  // on a nearer ancestor fail-closes — do not fall through to a farther
  // override. Falling through to the global name lookup makes inherited
  // defaults depend on file order.
  const own = model.methods.lookupAllByOwner(classDefId, site.name);
  const ownPicked = pickUniqueImplicitThisCandidate(own, site, hookCtx, workspaceIndex);
  if (ownPicked !== undefined) return ownPicked;
  if (own.length > 0) {
    const ownCompatible = narrowOverloadCandidates(own, site.arity, site.argumentTypes, {
      argumentTypeClasses: site.argumentTypeClasses,
      conversionRankFn: hookCtx?.conversionRankFn,
      conversionOnlyArgTypePrefixes: hookCtx?.conversionOnlyArgTypePrefixes,
      constraintCompatibility: hookCtx?.constraintCompatibility,
    });
    if (ownCompatible.length > 0) return undefined;
  }
  if (hookCtx?.implicitThisWalksMro !== true) return undefined;

  for (const ownerId of scopes.methodDispatch?.mroFor(classDefId) ?? []) {
    const inherited = model.methods.lookupAllByOwner(ownerId, site.name);
    const inheritedPicked = pickUniqueImplicitThisCandidate(
      inherited,
      site,
      hookCtx,
      workspaceIndex,
    );
    if (inheritedPicked !== undefined) return inheritedPicked;
    if (inherited.length > 0) {
      const inheritedCompatible = narrowOverloadCandidates(
        inherited,
        site.arity,
        site.argumentTypes,
        {
          argumentTypeClasses: site.argumentTypeClasses,
          conversionRankFn: hookCtx?.conversionRankFn,
          conversionOnlyArgTypePrefixes: hookCtx?.conversionOnlyArgTypePrefixes,
          constraintCompatibility: hookCtx?.constraintCompatibility,
        },
      );
      if (inheritedCompatible.length > 0) return undefined;
    }
  }
  return undefined;
}

function pickUniqueImplicitThisCandidate(
  overloads: readonly SymbolDefinition[],
  site: {
    readonly arity?: number;
    readonly argumentTypes?: readonly string[];
    readonly argumentTypeClasses?: readonly import('gitnexus-shared').ParameterTypeClass[];
  },
  hookCtx:
    | {
        readonly conversionRankFn?: ConversionRankFn;
        readonly conversionOnlyArgTypePrefixes?: readonly string[];
        readonly constraintCompatibility?: ScopeResolver['constraintCompatibility'];
      }
    | undefined,
  workspaceIndex: WorkspaceResolutionIndex,
): SymbolDefinition | undefined {
  if (overloads.length === 0) return undefined;
  const candidates = narrowOverloadCandidates(overloads, site.arity, site.argumentTypes, {
    argumentTypeClasses: site.argumentTypeClasses,
    conversionRankFn: hookCtx?.conversionRankFn,
    conversionOnlyArgTypePrefixes: hookCtx?.conversionOnlyArgTypePrefixes,
    constraintCompatibility: hookCtx?.constraintCompatibility,
  });
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];
  const witnesses = preferExtensionWitnesses(candidates, workspaceIndex);
  return witnesses.length === 1 ? witnesses[0] : undefined;
}

function preferExtensionWitnesses(
  candidates: readonly SymbolDefinition[],
  workspaceIndex: WorkspaceResolutionIndex,
): readonly SymbolDefinition[] {
  const onOwnerType: SymbolDefinition[] = [];
  const extensionWitnesses: SymbolDefinition[] = [];
  for (const def of candidates) {
    const ownerId = def.ownerId;
    if (ownerId === undefined) {
      extensionWitnesses.push(def);
      continue;
    }
    const ownerScope = workspaceIndex.classScopeByDefId?.get(ownerId);
    const livesOnOwner =
      ownerScope?.ownedDefs.some((owned) => owned.nodeId === def.nodeId) === true;
    if (livesOnOwner) onOwnerType.push(def);
    else extensionWitnesses.push(def);
  }
  if (extensionWitnesses.length === 0 || onOwnerType.length === 0) return candidates;
  const concrete = onOwnerType.filter((def) => !isProtocolLikeOwner(def.ownerId, workspaceIndex));
  if (concrete.length > 0) return concrete;
  return extensionWitnesses;
}

function isProtocolLikeOwner(
  ownerId: string | undefined,
  workspaceIndex: WorkspaceResolutionIndex,
): boolean {
  if (ownerId === undefined) return false;
  const ownerScope = workspaceIndex.classScopeByDefId?.get(ownerId);
  if (ownerScope === undefined) return false;
  return ownerScope.ownedDefs.some(
    (owned) =>
      owned.nodeId === ownerId && (owned.type === 'Protocol' || owned.type === 'Interface'),
  );
}

/**
 * True when `name` is bound somewhere along the TRUE lexical scope
 * chain from `startScope` -- i.e. via `Scope.bindings` (the raw,
 * nesting-aware per-scope map built during extraction), NOT via
 * finalize's `indexes.bindings` module-scope bucket (which flattens
 * every declaration in the file onto the module scope regardless of
 * true nesting -- see `hasGenuineLexicalBinding`'s caller for why that
 * distinction matters, #2545).
 */
function hasGenuineLexicalBinding(
  startScope: ScopeId,
  name: string,
  scopes: ScopeResolutionIndexes,
): boolean {
  let currentId: ScopeId | null = startScope;
  const visited = new Set<ScopeId>();
  while (currentId !== null) {
    if (visited.has(currentId)) return false;
    visited.add(currentId);
    const scope = scopes.scopeTree.getScope(currentId);
    if (scope === undefined) return false;
    // `Object` scopes (object/record literal bodies) are a hoist
    // boundary only -- never a genuine lexical binding, not even to
    // their own nested children (#2551, mirrors scope/walkers.ts).
    if (scope.kind !== 'Object' && scope.bindings.get(name) !== undefined) return true;
    currentId = scope.parent;
  }
  return false;
}
