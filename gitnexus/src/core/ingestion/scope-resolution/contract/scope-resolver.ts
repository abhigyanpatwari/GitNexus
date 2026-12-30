/**
 * `ScopeResolver` — the per-language contract consumed by the generic
 * scope-resolution orchestrator (`runScopeResolution`).
 *
 * ## Migration cookbook (next language)
 *
 * To add a language to the registry-primary path:
 *
 *   1. Implement `ScopeResolver` in
 *      `gitnexus/src/core/ingestion/languages/<lang>/scope-resolver.ts`.
 *      Nine required fields (language, languageProvider,
 *      importEdgeReason, resolveImportTarget, mergeBindings,
 *      arityCompatibility, buildMro, populateOwners, isSuperReceiver)
 *      plus optional toggles / hooks:
 *        - propagatesReturnTypesAcrossImports (default true)
 *        - fieldFallbackOnMethodLookup (default true — turn OFF for
 *          statically-typed languages; the heuristic over-connects)
 *        - elementTypeOf — container element type, by subscript or accessor
 *        - unionMembersOf — arms of a union type, for a member every arm shares
 *        - collapseMemberCallsByCallerTarget — one edge per caller/target
 *        - populateNamespaceSiblings — cross-file implicit visibility
 *        - populateImportNamespaces — a whole-namespace import published once
 *          per namespace instead of once per importer and name
 *        - hoistTypeBindingsToModule — enable ONLY when method return
 *          types are stored on the enclosing Module scope; most
 *          languages attach them to the class scope and leave this off
 *        - hoistedTypeBindingsRequireOwner — with the above, accept a
 *          hoisted binding only from a member of the receiver's own class
 *   2. Export a thin entry point:
 *      `runYourLangScopeResolution(input) = runScopeResolution(input, yourScopeResolver)`.
 *   3. Register the provider in
 *      `gitnexus/src/core/ingestion/scope-resolution/pipeline/registry.ts`
 *      (the `SCOPE_RESOLVERS` map). That registration is all it takes — the
 *      `scopeResolutionPhase` runs every registered resolver.
 *   4. Verify the resolver integration test at
 *      `gitnexus/test/integration/resolvers/<lang>.test.ts` passes (it runs
 *      in the standard test suite). Scope-resolution is the only resolution
 *      path — the legacy call-resolution DAG was removed in RING4-1 #942.
 *
 * No new pipeline phase, no orchestrator copy-paste, no workflow
 * change. The generic `scopeResolutionPhase` auto-discovers everything via
 * the `SCOPE_RESOLVERS` map.
 *
 * ## ScopeResolver vs LanguageProvider
 *
 * The codebase has two provider contracts. Their lifecycles differ:
 *
 *   - `LanguageProvider` (`language-provider.ts`) is the
 *     **parsing-side** contract — how to emit captures, classify
 *     scopes, interpret imports / typeBindings. ~40 fields covering
 *     both legacy and new pipelines. Consumed by `ScopeExtractor`,
 *     once per file at extract time.
 *   - `ScopeResolver` (this file) is the **emit-side** contract — how
 *     the resolution pipeline dispatches references to graph edges.
 *     8 fields total. Consumed by `runScopeResolution`, once per
 *     workspace at resolve time.
 *
 * They share three concept names (`arityCompatibility`, `mergeBindings`,
 * `resolveImportTarget`) because the emit pipeline reuses a few
 * finalize hooks. Per-language wiring passes the SAME function
 * reference through both interfaces — no second copy of the logic.
 * Rationale for not collapsing: lifecycle separation, and merging
 * would create a god-interface complicating future migrations.
 *
 * ## Reference implementation
 *
 * `gitnexus/src/core/ingestion/languages/python/scope-resolver.ts` —
 * `pythonScopeResolver` is the canonical example. Read that file when
 * migrating a new language; this interface lists the fields that
 * implementation populates.
 *
 * ## Contract Invariants the orchestrator depends on
 *
 * These are non-obvious behaviors that the orchestrator and the
 * existing Python + C# resolvers depend on. Future implementers will
 * break them silently if not documented.
 *
 *   - **I1 — Phase 4 emission order is load-bearing.** `emitReceiverBoundCalls`
 *     runs FIRST (populates `handledSites`), then `emitFreeCallFallback`,
 *     then `emitReferencesViaLookup` (consumes `handledSites` as a skip
 *     set), then `emitImportEdges`. Reordering breaks same-name collision
 *     resolution: the shared lookup can mis-resolve `app_metrics.get_metrics()`
 *     to a same-named local function, and only the precise per-receiver
 *     pass running first prevents the wrong edge.
 *
 *   - **I2 — `handledSites` semantics.** A site is added to
 *     `handledSites` after successful emission or a definitive suppression
 *     that must prevent receiver-blind fallback. Ordinary unresolved misses
 *     remain unhandled so the shared resolver can try them. Additionally,
 *     the free-call fallback marks the site after it decides the site,
 *     including when it emits no edge — dedup-collapse, a visibility
 *     veto (`fallback-refused`), or a selected callable that is deleted
 *     / invisible. The later generic pass must not recreate an edge
 *     that pass just refused. `preEmitInheritanceEdges` also pre-marks
 *     every `inherits` site so the generic bridge cannot remap class
 *     heritage into method-owned EXTENDS edges via
 *     `resolveCallerGraphId`.
 *
 *   - **I3 — `propagateImportedReturnTypes` mutation timing + ordering.**
 *     The pass mutates `Scope.typeBindings` (a plain `new Map(...)` from
 *     `draftToScope`, NOT frozen). It MUST run AFTER `finalizeScopeModel`
 *     (so `indexes.bindings` is populated) and BEFORE
 *     `resolveReferenceSites` (so resolution sees the propagated types).
 *     The pass also re-runs `followChainPostFinalize` on every scope's
 *     typeBindings because scope-extractor's pass-4 already ran and
 *     missed any chain whose terminal lives in a foreign file.
 *     Within the pass, files are walked in `indexes.sccs` reverse-
 *     topological order (leaves first) so multi-hop alias chains
 *     (e.g. `models.User → service.user → app.user`) collapse to the
 *     terminal class in a single pass — every importer sees its
 *     source's already-chain-followed typeBindings. Cyclic SCCs reach
 *     a partial fixpoint within a single pass without iterating to
 *     convergence; `ts-circular` only asserts pipeline-no-throw.
 *
 *   - **I4 — `emitReceiverBoundCalls` case order.** Cases are evaluated
 *     in this order; the FIRST that emits an edge wins:
 *       1. super branch (`provider.isSuperReceiver(receiverName)`)
 *       2. Case 0 compound (`receiverName` has `.` or `(`)
 *       3. Case 0.5 implicit-`this` chain walk — GATED: fires only for
 *          languages that set `resolveThisViaEnclosingClass === true`;
 *          it intercepts every bare-`this` call/read/write site ahead of
 *          Case 4 and does NOT emit the interface-dispatch fan-out that
 *          Cases 0, 3b and 4 all perform (Case 0 gained it in #2829 and
 *          Case 3b in #2832, leaving 0.5 the only INSTANCE-receiver case
 *          that folds or walks to a receiver type without fanning out.
 *          Read that narrowly: Case 2 also walks an MRO and its binding
 *          admits `Interface`, but its receiver IS the type name, so the
 *          site is static dispatch and a fan-out would be wrong; Cases 3
 *          and 5 resolve by direct lookup rather than a fold or MRO walk,
 *          and no language is known to reach Case 3 with an Interface —
 *          every one that could strips the namespace qualifier first,
 *          sending it to Case 4), so enabling the toggle
 *          for a language changes that language's `this` dispatch
 *          semantics (see the toggle's doc below)
 *       4. Case 1 namespace-receiver
 *       5. Case 2 class-name receiver
 *       6. Case 3 dotted typeBinding for namespace prefix
 *       7. Case 3b chain-typebinding (compound resolver + interface-dispatch
 *          fan-out on an Interface fold, #2832)
 *       8. Case 4 simple typeBinding (MRO walk + findOwnedMember, then an
 *          opt-in concrete-subtype fan-out when the normal member is missing)
 *     Reordering or merging cases changes resolution semantics. The
 *     numbering is part of the contract — keep the comments.
 *
 *   - **I5 — Pre-seeding `seen` from `referenceIndex` is forbidden.**
 *     Earlier versions of the receiver-bound pass pre-populated `seen`
 *     to avoid double-emit. After Phase 4 was reordered, pre-seeding
 *     became actively harmful: it suppresses correct emissions for
 *     sites the shared resolver happened to resolve to a wrong target.
 *     The orchestrator MUST NOT pre-seed.
 *
 *   - **I6 — `Scope.typeBindings` is mutable post-finalize.** `draftToScope`
 *     (in `scope-extractor.ts`) builds `typeBindings` as a plain
 *     `new Map(...)` — not frozen, intentionally. Passes below rely on
 *     this. Do NOT freeze `typeBindings` in any downstream refactor.
 *
 *   - **I7 — `ScopeResolver` and `LanguageProvider` are distinct contracts.**
 *     Python and C# pass the SAME function reference through both
 *     interfaces where they share a hook name — no second copy of the
 *     logic. Rationale for not collapsing them: lifecycles differ
 *     (parsing-side runs once per file at extract time, emit-side runs
 *     once per workspace at resolve time), and merging would create a
 *     god-interface that complicates future migrations.
 *
 *   - **I8 — Binding-channel lifecycle.** Post-finalize binding lookup
 *     fans across several channels (`lookupBindingsAt` /
 *     `findReceiverTypeBinding` consult them in precedence order):
 *     `indexes.bindings` (frozen finalize output), `Scope.bindings`
 *     (lexical local, first-tier shadowing), `indexes.bindingAugmentations`
 *     (per-scope append-only), `indexes.workspaceFqnBindings` +
 *     `indexes.workspaceTypeBindings` (scope-independent / global, consulted
 *     unconditionally), and `indexes.namespaceFqnBindings` +
 *     `indexes.namespaceTypeBindings` (per-namespace, consulted only for the
 *     namespaces in `indexes.accessibleNamespacesByScope` for the caller's
 *     owning scope). All but `indexes.bindings` are mutable post-finalize and
 *     populated by hooks; only `indexes.bindings` is frozen.
 *
 *     `indexes.bindings` is the **finalize-output channel**. After
 *     `finalizeScopeModel` returns, its inner `BindingRef[]` arrays
 *     are deep-frozen by `materializeBindings` and MUST NOT be
 *     mutated by any post-finalize hook. Treat `indexes.bindings` as
 *     immutable from the moment `finalizeScopeModel` returns.
 *
 *     `indexes.bindingAugmentations` is the **post-finalize
 *     append-only channel**. Hooks like `populateNamespaceSiblings`
 *     append cross-file bindings synthesized after finalize (C#
 *     same-namespace visibility, `using static` member exposure)
 *     into this channel, NOT into `indexes.bindings`. Inner arrays
 *     here are NEVER frozen — hooks `push()` directly. Any consumer
 *     that reads post-finalize workspace bindings MUST query both
 *     index channels via `lookupBindingsAt`
 *     (`scope-resolution/scope/walkers.ts`); the helper returns
 *     finalized refs first, appends unique augmentation refs after,
 *     and dedupes by `def.nodeId` so finalized metadata wins on
 *     duplicate defs. Per-`Scope.bindings` local declarations are the
 *     lexical extraction channel and remain a separate first-tier
 *     lookup for local shadowing.
 *
 *     `Scope.typeBindings` remains mutable post-finalize per I6 (it
 *     is intentionally not frozen at any point).
 *
 *     The `ReadonlyMap<...>` types on `ScopeResolutionIndexes` are
 *     compile-time read-guidance for consumers; structural mutation
 *     of `bindingAugmentations` is performed via a deliberate
 *     `as Map<...>` cast inside the hook implementations and is the
 *     ONLY sanctioned channel for post-finalize binding fanout.
 *
 *     The dev-mode runtime validator
 *     (`validateBindingsImmutability` in
 *     `scope-resolution/validate-bindings-immutability.ts`) surfaces
 *     any drift — i.e. a hook writing to `indexes.bindings` instead
 *     of `bindingAugmentations`, or producing a non-frozen finalized
 *     bucket — via `onWarn` when explicitly enabled by
 *     `NODE_ENV === 'development' || VALIDATE_SEMANTIC_MODEL === '1'`
 *     (`VALIDATE_SEMANTIC_MODEL=0` is an explicit off switch).
 *
 *   - **I9 — `SemanticModel` is the single authoritative symbol store.**
 *     Every symbol-indexed lookup (key = `nodeId | simpleName |
 *     qualifiedName | filePath`) resolves through
 *     `SemanticModel.{symbols,types,methods,fields}`. Scope-resolution
 *     passes MUST NOT maintain parallel owner-keyed or name-keyed
 *     symbol indexes — `WorkspaceResolutionIndex` is reserved for
 *     `Scope`-valued lookups that `SemanticModel` structurally cannot
 *     carry.
 *
 *     The `runScopeResolution` orchestrator guarantees this invariant
 *     in two steps:
 *       1. The legacy `parse` phase populates `SemanticModel` via
 *          `symbolTable.add(...)`. For languages whose extractor
 *          resolves `enclosingClassId` at parse time, class-body defs
 *          are correctly owner-keyed there.
 *       2. The `reconcileOwnership` pass runs after
 *          `provider.populateOwners(parsed)` and registers any def in
 *          `parsed.localDefs[i]` with a corrected `ownerId` that the
 *          legacy pass missed (primarily Python class-body methods).
 *          Idempotent — duplicates are skipped by `nodeId`.
 *
 *     Contract for consumers: `model` is `MutableSemanticModel` only
 *     during those two write phases. Downstream passes receive a
 *     narrowed `SemanticModel` (read-only) handle. This is enforced by
 *     `runScopeResolution`'s type-level narrowing at the phase
 *     boundary.
 *
 *     The dev-mode runtime validator (`validateOwnershipParity`)
 *     surfaces any drift between `parsed.localDefs` ownership and the
 *     registries via `onWarn` when
 *     `NODE_ENV !== 'production' && VALIDATE_SEMANTIC_MODEL !== '0'`.
 *
 *     This invariant is a **transitional shim**: the architectural
 *     end state is for every language's parse-time extractor to emit
 *     the correct `ownerId` directly, removing the need for
 *     reconciliation. Tracked as a follow-up; see ARCHITECTURE.md §
 *     "Semantic-model source of truth".
 *
 * ## Semantic-model source of truth
 *
 * `ParsedFile` (from `gitnexus-shared/src/scope-resolution/parsed-file.ts`)
 * is the single semantic model consumed by the scope-resolution pipeline.
 * Scope-resolution passes MUST NOT build a
 * parallel parse representation; if a pass needs AST-level facts that
 * `ParsedFile` doesn't expose, it should reuse the orchestrator's
 * `treeCache` (see `RunScopeResolutionInput.treeCache`) rather than
 * re-invoke `parser.parse(...)` on its own.
 *
 * ## Same-graph guarantee
 *
 * All language resolvers emit edges through `runScopeResolution` using the
 * shared graph contract:
 *   - Node identity: same `generateId(...)` helper, same qualified-name
 *     keyspace, same File/Folder/Method/Class node labels.
 *   - Edge vocabulary: `'import-resolved' | 'global' | 'local-call' |
 *     'same-file' | 'interface-dispatch' | 'interface-dispatch-self' |
 *     'read' | 'write' | 'global-name-fallback'` (see
 *     `passes/receiver-bound-calls.ts` / `passes/free-call-fallback.ts`
 *     for the scope-resolution emitters; `interface-dispatch-self` is the
 *     over-approx self-loop form of interface-dispatch — #2836).
 *   - Overload disambiguation: resolvers use
 *     `generateId('Method', ...)` suffixed with `parameterTypes` when a
 *     method has overloads — see `graph-bridge/ids.ts`.
 *
 * Resolver fixture coverage lives in `ci-tests.yml` (the separate
 * `ci-scope-parity.yml` gate was removed in RING4-1 #942).
 *
 * Plan that introduced most of these invariants:
 * `docs/plans/2026-04-20-001-refactor-emit-pipeline-generalization-plan.md`.
 */

import type { DecorationStripper } from '../scope/walkers.js';
import type {
  SourceBindingRecorder,
  SourceBindingResolution,
} from '../source-binding-resolution.js';
import type {
  NameLookupOptions,
  BindingRef,
  CallResultAssignmentSite,
  Callsite,
  ConstraintContext,
  GroupedImportKind,
  MixedChainStep,
  ImportEdge,
  ParsedFile,
  ParsedImport,
  ReferenceSite,
  ScopeId,
  SourcePosition,
  SupportedLanguages,
  SymbolDefinition,
  ImportItem,
  NameClaimResult,
  TypeRef,
} from 'gitnexus-shared';
import type { KnowledgeGraph } from '../../../graph/types.js';
import type { GraphNodeLookup } from '../graph-bridge/node-lookup.js';
import { LanguageProvider } from '../../language-provider.js';
import { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { ConversionRankFn } from '../passes/overload-narrowing.js';
import type { HeritageTypeArgumentSink } from '../utils/generic-instantiation.js';
import type {
  ResolutionOutcomeRecorder,
  TypeReferenceSuppressionReason,
} from '../resolution-outcome.js';
import type { WorkspaceResolutionIndex } from '../workspace-index.js';

/** A LinearizeStrategy receives the full ancestor map so C3-style
 *  algorithms (which need to merge each parent's MRO) can implement
 *  themselves. Python's depth-first first-seen only consumes
 *  `directParents` and `parentsByDefId`. */
export type LinearizeStrategy = (
  classDefId: string,
  directParents: readonly string[],
  parentsByDefId: ReadonlyMap<string, readonly string[]>,
) => string[];

/** Result of `ScopeResolver.arityCompatibility` — mirrors `RegistryProviders.arityCompatibility`. */
export type ArityVerdict = 'compatible' | 'unknown' | 'incompatible';

/** Resolve one free type operand at its source offset. Undefined leaves the
 * declaration's own name intact. Null rejects an unprovable substitution. */
export type HeritageOperandResolver = (name: string, offset: number) => string | null | undefined;

export interface UnionReceiverContext {
  readonly declaredAtScope: ScopeId;
  readonly position: TypeRef['lookupPosition'];
  readonly classOfArm: (name: string) => SymbolDefinition | undefined;
  readonly scopes: ScopeResolutionIndexes;
  readonly parsedFiles: readonly ParsedFile[];
  readonly incompleteBases?: ReadonlySet<string>;
  readonly callerFile: string;
  readonly site: ReferenceSite;
}

export interface UnionReceiver {
  readonly arms: readonly SymbolDefinition[];
  readonly acceptsMember: (member: SymbolDefinition) => boolean;
}

/** Authoritative binding or refusal for a provider-owned type-reference site. */
export type TypeReferenceBinding =
  | { readonly definition: SymbolDefinition }
  | {
      readonly reason: TypeReferenceSuppressionReason;
      readonly detail: string;
      readonly candidateIds?: readonly string[];
    };

export type ReceiverMemberResolution =
  | {
      readonly kind: 'resolved';
      readonly definition: SymbolDefinition;
      /** When reading a member produces a different callable, check the
       * dispatch side on the member and emit the call to the callable. */
      readonly dispatchMember?: SymbolDefinition;
      /** A selected member's result may be declared outside its receiver's scope. */
      readonly resultType?: { readonly spelling: string; readonly scope: ScopeId };
    }
  | {
      readonly kind: 'ambiguous' | 'unknown' | 'inapplicable';
      readonly candidateIds: readonly string[];
      /** A local declaration typed by argument inference before a later
       * applicability check failed. This does not select a callee. */
      readonly inferredArgument?: { readonly name: string; readonly type: TypeRef };
      /** False when candidate enumeration itself could not be completed. */
      readonly candidateSetComplete?: boolean;
      readonly detail?: string;
    };

/** The executable target can be known even when no source signature was selected. */
export type UnqualifiedCallResolution =
  | ReceiverMemberResolution
  | {
      readonly kind: 'implementation';
      readonly definition: SymbolDefinition;
      readonly candidateIds: readonly string[];
      /** A declaration whose return type every viable signature shares. */
      readonly commonReturnSource?: SymbolDefinition;
    };

export interface ConstructorCallSite {
  readonly site: ReferenceSite;
  readonly scopes: ScopeResolutionIndexes;
  readonly constructorsOf: (owner: SymbolDefinition) => readonly SymbolDefinition[];
}

/** A bound type may be split across declarations or constructed in several compilations. */
export type QualifiedConstructorResult =
  | readonly (readonly SymbolDefinition[])[]
  | {
      readonly resolution: ReceiverMemberResolution;
      readonly additionalTargets?: readonly SymbolDefinition[];
    };

export interface ImportResolutionContext {
  readonly parsedFiles: readonly ParsedFile[];
  readonly parsedImport?: ParsedImport;
}

/** What `resolveImportTarget` resolves against: the workspace's files, their
 *  paths, and the opaque value `loadResolutionConfig` returned. */
export interface ImportResolutionWorkspace {
  readonly parsedFiles: readonly ParsedFile[];
  readonly allFilePaths: ReadonlySet<string>;
  readonly resolutionConfig: unknown;
}

/** Re-exported for ScopeResolver consumers — same shape as
 *  `RegistryProviders.constraintCompatibility`'s third parameter. */
export type { ConstraintContext } from 'gitnexus-shared';

/** How a container's element was reached in the source. `await` is the
 *  value an awaitable wrapper yields — name-free, like `index`; it carries
 *  `name?: undefined` so a provider that reads `via.name` after ruling out
 *  `index` keeps type-checking. A provider answers `undefined` for any route
 *  it does not recognize, which is an answer ("not that kind of container"),
 *  so a language without an await route keeps the fold's identity behaviour. */
export type ElementAccessRoute =
  | {
      readonly kind: 'index';
      /** Record a proven invalid operand so later name lookups skip this reference. */
      readonly rejectOperand?: () => undefined;
      /** The indexed value cannot bind the selected project member. Suppress its fallback lookup. */
      readonly markMemberlessElement?: () => void;
      /** Member selected directly on this indexed value, when validating the final subscript. */
      readonly selectedMember?: string;
      /** Per-step output for a subscript whose result is known by identity.
       * Its spelling alone can select a different class at the container. */
      readonly elementResult?: {
        binding?: { readonly definition: SymbolDefinition; readonly scope: ScopeId };
      };
      /** An independent walk already checked the operand using established
       * container types. A candidate from a heuristic cannot reject it again. */
      readonly operandChecked?: boolean;
      /** Provider-classified literal or the lexical operand's declared type. */
      readonly operand?: { readonly kind: 'literal' | 'type'; readonly value: string };
      /** A provider can inspect a name whose declaration supplied no written type. */
      readonly untypedBinding?: () =>
        | {
            readonly name: string;
            readonly route: Extract<ElementAccessRoute, { kind: 'index' }>;
          }
        | undefined;
      /** Imports and type parameters are resolved where the respective type was written. */
      readonly declarationContext?: {
        readonly scope: ScopeId;
        readonly position?: SourcePosition;
        readonly indexes: ScopeResolutionIndexes;
        readonly operandBinding?: TypeRef;
        /** The subscript can use a different lexical environment from the container. */
        readonly useSite: { readonly inScope: ScopeId; readonly atRange?: SourcePosition };
      };
      /** Can a visible declaration override a built-in name used by this rule? */
      readonly hasDeclaration?: (
        name: string,
        matches?: (claim: NameClaimResult) => boolean,
      ) => boolean;
    }
  | { readonly kind: 'await'; readonly name?: undefined }
  | { readonly kind: 'accessor'; readonly name: string };

/** One structurally-detected implementor plus the receiver form in which it
 *  satisfies the interface (see `detectInterfaceImplementations`). */
export interface StructuralImplementor {
  readonly structDefId: string;
  readonly receiverForm: 'value' | 'pointer';
}

/**
 * One interface whose satisfaction check could not be COMPLETED for at least
 * one candidate type — not one that was checked and came out negative.
 *
 * The distinction is the whole point (#2873): a detector that reports only
 * positives makes "nobody implements this" and "we could not tell whether
 * anybody implements this" byte-identical, and the second one silently becomes
 * a confident zero in `impact`. Consumers must not turn these into edges; they
 * exist so a query can say it is answering with a lower bound.
 */
export interface UndecidedSatisfaction {
  readonly interfaceDefId: string;
  readonly interfaceName: string;
  readonly filePath: string;
  /** How many candidate types went unjudged for this interface. */
  readonly undecidedCandidates: number;
  /**
   * The candidate types themselves, by name.
   *
   * Both sides are recorded because a query arrives from either one. Asking
   * `impact` about the IMPLEMENTATION — the case #2873 reports — never touches
   * the interface node at all: the walk starts at a method whose owner has no
   * heritage edge precisely because the check was undecided, so an
   * interface-keyed record alone would leave that query unhedged.
   */
  readonly candidateNames: readonly string[];
}

/** What `detectInterfaceImplementations` answers: the positives, plus the
 *  questions it could not answer. */
export interface StructuralImplementationResult {
  readonly implementations: Map<string, readonly StructuralImplementor[]>;
  /** Concrete methods matched to contract declarations by the provider after
   * substituting the arguments of an observed generic interface. */
  readonly methodImplementations?: ReadonlyMap<SymbolDefinition, ReadonlySet<SymbolDefinition>>;
  readonly undecided: readonly UndecidedSatisfaction[];
}

export interface ScopeResolver {
  /** Identity for telemetry + per-language flag check. */
  readonly language: SupportedLanguages;

  /** Parsing-side hook bag consumed by `extractParsedFile`. The
   *  same `LanguageProvider` reference flows through both interfaces
   *  to keep parsing and emit semantics in sync. */
  readonly languageProvider: LanguageProvider;

  /** Reason text on emitted IMPORTS edges. Mirrors the legacy DAG's
   *  per-language convention so consumers asserting on reason keep
   *  working. */
  readonly importEdgeReason: string;

  /** Name the files that supply what a source file takes through its on-demand
   * imports: a wildcard, or a module or package import that makes every file
   * of the module visible without binding a name per file. Only languages
   * whose on-demand imports do not execute their targets may opt in. The
   * finalizer's imports remain intact for lookup; this narrows persisted
   * File→File edges only.
   *
   * The answer governs EVERY import edge of the file whose kind is listed in
   * `onDemandImportEdgeKinds`, whatever statement produced it: an edge whose
   * target is absent from the returned set is not persisted, so an empty set
   * drops them all. A provider that cannot decide one such import must put
   * that import's targets in the set, and so must it for a target whose own
   * evidence is missing or incomplete (facts that met a form they do not
   * model, or failed to gather). Return undefined when the source file's
   * capture or binding evidence is incomplete; every edge of the file is then
   * kept.
   * `parsedFileOf` returns the parsed file of a target in the same pass, so
   * a provider can read facts the target recorded about itself
   * (`graph-bridge/on-demand-targets.ts` lists the candidates, one shared
   * list per group, so a provider can index each list once; a statement
   * split around files that bind its name yields several lists).
   *
   * Facts must survive ParsedFile hydration. The hook receives no source text,
   * must never reparse a cached file, and must not read `scopes` of any parsed
   * file: the emit phase may already have released them to disk. */
  readonly onDemandImportTargets?: (
    parsed: ParsedFile,
    indexes: ScopeResolutionIndexes,
    parsedFileOf: (filePath: string) => ParsedFile | undefined,
    /** The files the resolved references (CALLS, ACCESSES, EXTENDS,
     *  IMPLEMENTS) of a file land in: a provider that selects by its own
     *  facts can keep these too, so a reference resolution proves is never
     *  left without its import edge. */
    resolvedFilesOf?: (filePath: string) => ReadonlySet<string>,
  ) => ReadonlySet<string> | undefined;

  /** Finalized import-edge kinds whose persisted File→File edges
   * `onDemandImportTargets` governs. Default `['wildcard-expanded']`. A
   * language whose ordinary import makes every declaration of a multi-file
   * module or package visible, without binding names per file, lists the kind
   * its edges carry. Edges of any other kind are always persisted. */
  readonly onDemandImportEdgeKinds?: readonly ImportEdge['kind'][];

  /** Store a wildcard import that `resolveImportTarget` answers with a list
   * of files as ONE group over that list, instead of one import edge per
   * file. Only when finalize creates no per-name bindings for the wildcard
   * (`expandsWildcardTo` returns no names). Later resolution can still find
   * names in the reachable files; readers ask about that reachability through
   * `ImportVisibility` (`reaches`, `membership`, `forEachTarget`).
   *
   * Return the same array for every importer of the same package, so the
   * package is stored once. Finalize falls back to one edge per file for any
   * statement where its own results could differ; see
   * `FinalizeHooks.groupsWildcardTargets`. It cannot see the provider's other
   * hooks: none of them may read wildcard targets from `edgesAt`, which no
   * longer lists a grouped import. Compare both forms through the pipeline
   * before opting in. Default: one edge per file. */
  readonly groupsWildcardImportTargets?: boolean;

  /** `ParsedImport` kinds whose statements finalize may store as groups (only
   * `namespace` besides `wildcard`), under the rules of
   * `FinalizeHooks.groupsWildcardTargets`.
   * A file through which a `namespace` statement binds a definition (one
   * named after the import) keeps its own per-file edge; the runs of files
   * between such files are stored as groups. A group is left out of
   * `ImportVisibility.edgesAt`; readers that select imports by name or kind
   * read `statementsAt`, which lists each group as one statement edge, and
   * `importEdgeFiles` / `groupTargets` for its files. A provider hook that
   * reads namespace targets from `edgesAt` must move to those first. Return
   * the same array for every importer of the same module, so the module is
   * stored once; an importer inside the module it imports may get its own
   * list (the module's files without itself), which is stored apart.
   *
   * Comparing the two forms through the pipeline
   * (`GITNEXUS_DISABLE_IMPORT_GROUPS=1`) is not enough before opting in: a
   * reader's answer can differ without changing the graph (a claim's status,
   * for example). Run the reader-parity harness
   * (`tools/compiler-conformance/swift/test/resolution/import-reader-parity.test.ts`) and the rename
   * parity test (`test/unit/rename-swift-module-import.test.ts`) over the
   * provider's shapes. Default: none. */
  readonly groupsImportTargetKinds?: readonly GroupedImportKind[];

  // ─── Pipeline hooks ────────────────────────────────────────────────────────

  /**
   * Resolve an import statement's `targetRaw` (e.g. `models.user`,
   * `./helpers`) into an absolute repo-relative file path, or `null`
   * for unresolvable / external modules.
   *
   * Called once per `ParsedImport` during `finalizeScopeModel`. The
   * Python implementation wraps `resolvePythonImportTarget`.
   *
   * `allFilePaths` is the workspace's file set — needed by per-language
   * resolvers that must distinguish "this module exists in the repo"
   * from "this module is external" (Python's fallback resolver, for
   * example).
   *
   * `resolutionConfig` is the opaque value returned by
   * `loadResolutionConfig` (loaded once per workspace pass by the
   * orchestrator). TypeScript uses this to thread `tsconfig.json` path
   * aliases through to the standard resolver. Languages that don't
   * need any extra config ignore the parameter.
   *
   * `context.parsedFiles` is the complete, read-only language workspace. It is
   * optional so resolvers that only need paths retain their existing shape.
   * `context.parsedImport` is the exact import being finalized. PHP uses both
   * when a PSR-4 import names a function instead of a file.
   */
  resolveImportTarget(
    targetRaw: string,
    fromFile: string,
    allFilePaths: ReadonlySet<string>,
    resolutionConfig?: unknown,
    context?: ImportResolutionContext,
  ): string | readonly string[] | null;

  /** Resolve names declared by the imported module after its files are known.
   * Shared by route handlers and ordinary scope bindings. May return the input
   * unchanged; changed bindings must be copies so extraction output and
   * parse-cache entries remain unchanged. */
  readonly resolveImportBinding?: (
    parsedImport: ParsedImport,
    resolveTargetFiles: () => readonly string[],
    sourceTextFor: (filePath: string) => string | undefined,
  ) => ParsedImport;

  /**
   * Optionally reclassify an import as a namespace handle after target
   * resolution proves the imported name is itself a module. Returning false
   * retains ordinary named-binding behavior.
   */
  readonly isNamespaceImport?: (
    parsedImport: ParsedImport,
    targetFile: string,
    fromFile: string,
  ) => boolean;

  /**
   * Enumerate names visible through a wildcard import after the target
   * module scope has been linked. Languages that do not support
   * wildcard-style imports leave this undefined.
   */
  readonly expandsWildcardTo?: (
    targetModuleScope: ScopeId,
    parsedFiles: readonly ParsedFile[],
  ) => readonly string[];

  /** Exact local module bindings, excluding definitions owned by nested scopes. */
  readonly moduleExports?: (file: ParsedFile) => ReadonlyMap<string, SymbolDefinition>;
  /** Use moduleExports as the authoritative namespace surface as well. */
  readonly namespaceExportsFromModuleExports?: boolean;
  /** Names whose failed bare-receiver lookup must produce an explicit outcome. */
  readonly reportedUnboundReceiverNames?: ReadonlySet<string>;

  /** Report a bare receiver call when lookup reached no binder or source target. */
  readonly reportUnboundReceiverCalls?: boolean;

  /** Filter local and transitive export names for wildcard imports. Opting in
   * applies the filter both to re-export closures and imported bindings. */
  readonly filterWildcardNames?: (
    targetModuleScope: ScopeId,
    availableNames: readonly string[],
    parsedFiles: readonly ParsedFile[],
    reexports?: { has(name: string): boolean },
  ) => readonly string[];

  /**
   * Optional one-shot loader for cross-file import-resolution config
   * (e.g. tsconfig path aliases for TypeScript, go.mod paths for Go,
   * composer.json autoload for PHP). The orchestrator calls this once
   * per workspace pass with the repo root and threads the result into
   * every subsequent `resolveImportTarget` call as the
   * `resolutionConfig` parameter.
   *
   * Languages that don't need any per-workspace config leave this
   * undefined; the orchestrator threads `undefined` to
   * `resolveImportTarget` in that case. Returning `null` is also
   * supported and equivalent to "no config available".
   *
   * May be sync or async — the orchestrator awaits the result. The
   * shape is opaque to the orchestrator (`unknown`); the per-language
   * `resolveImportTarget` casts it to the language's expected shape.
   */
  loadResolutionConfig?(repoPath: string): Promise<unknown> | unknown;

  /**
   * Fresh configuration for a rename preview or capability validation. Providers
   * with workspace caches bypass them here; shared rename never interprets the
   * value or discovers language-specific configuration files itself.
   */
  refreshResolutionConfig?(
    repoPath: string,
    filePaths: readonly string[],
  ): Promise<unknown> | unknown;

  /**
   * Capture metadata from the scan's complete, nonignored candidate paths,
   * before unreadable/large source files are filtered out. Called once for a
   * language present in the scan. The compact result is shared by every
   * resolution pass instead of calling loadResolutionConfig again.
   * Capture failures must throw; consumers must not mutate the result.
   * This is a stable-workspace input boundary, not an atomic filesystem snapshot.
   */
  captureResolutionConfig?(
    repoPath: string,
    filePaths: readonly string[],
  ): Promise<unknown> | unknown;

  /** Optional file-local discriminator for captures that depend on captured
   * project metadata. The same tag reaches the worker and keys its cached facts. */
  fileParseContext?(
    filePath: string,
    source: string,
    resolutionConfig: unknown,
  ): string | undefined;

  /**
   * Per-scope binding-merge precedence. The shared finalize pass
   * collects bindings from multiple sources (local declarations,
   * imports, namespace, wildcard, reexport) and asks the language
   * how to order them.
   *
   * Python uses LEGB: local > import / namespace / reexport > wildcard.
   */
  mergeBindings(
    existing: readonly BindingRef[],
    incoming: readonly BindingRef[],
    scopeId: ScopeId,
  ): BindingRef[];
  /** `mergeBindings` can merge one complete ordered bucket instead of every
   * growing prefix, with identical precedence, deduplication and ordering. */
  readonly mergeBindingsAreAssociative?: boolean;

  /**
   * Per-language arity compatibility between a callsite and a
   * candidate def. The shared `MethodRegistry.lookup` consults this
   * to penalize incompatible candidates without disqualifying them
   * outright. Note arg order — `(callsite, def)` matches the
   * `RegistryProviders` contract; some legacy provider impls use
   * `(def, callsite)` and need an adapter at the wiring site.
   */
  arityCompatibility(callsite: Callsite, def: SymbolDefinition): ArityVerdict;

  /**
   * Add provider-specific callable value targets beyond the shared
   * Function/Method/Constructor set. This is intentionally a predicate hook:
   * shared flow analysis never branches on a language name or syntax kind.
   */
  readonly isCallableValueTarget?: (def: SymbolDefinition) => boolean;

  /** Restrict targets of an indirect call when its written signature rules
   * out a candidate. Return nothing when the site supplies no such evidence. */
  readonly callableValueFilter?: (
    site: ReferenceSite,
    filePath: string,
    scopes: ScopeResolutionIndexes,
  ) => ((definition: SymbolDefinition) => boolean) | undefined;

  /**
   * Restrict this provider's scope-resolution graph mutations to callable-value
   * CALLS edges. Providers with an existing structural edge pipeline can use
   * the shared scope model and callable solver without duplicating their
   * established CALLS, IMPORTS, heritage, or property-dispatch edges.
   *
   * Default: `all`.
   */
  readonly scopeResolutionEdgeMode?: 'all' | 'callable-flow-only';

  /**
   * Per-language constraint compatibility between a callsite and a
   * candidate `def` that carries `templateConstraints` metadata.
   * Mirrors `arityCompatibility` semantics: the three-valued verdict
   * MUST treat `'unknown'` as keep-candidate (monotonicity — adding
   * a predicate can only narrow correctly, never produce a wrong
   * edge). Consulted by `narrowOverloadCandidates` after the arity
   * and parameter-type filters.
   *
   * Optional. Languages without constrained-overload semantics
   * (SFINAE, `requires` clauses, trait bounds, conditional types)
   * leave this undefined and the constraint filter is a pass-through.
   *
   * C++ is the first consumer; see `languages/cpp/constraint-filter.ts`
   * for the Tier-A predicate registry and Kleene 3-valued evaluator.
   */
  readonly constraintCompatibility?: (
    callsite: ReferenceSite,
    def: SymbolDefinition,
    ctx: ConstraintContext,
  ) => ArityVerdict;

  /** Break a tie only after ordinary and argument-dependent lookup have
   * combined their candidates and conversion ranking has completed.
   * Return a member of this set, or undefined to preserve ambiguity. */
  readonly selectMostConstrained?: (
    candidates: readonly SymbolDefinition[],
    ctx: ConstraintContext,
  ) => SymbolDefinition | undefined;

  /**
   * Optional per-language specialization selector for parameterized class
   * lookups (`resolveClassBindingForName`). Receives candidate definitions of
   * the base type along with the raw use-site type arguments (whitespace
   * preserved) and returns the matching specialization(s), or `'ambiguous'`
   * when matching specializations cannot be ordered uniquely. Ambiguity
   * stops lookup. An empty selection permits a primary declaration fallback.
   *
   * Absent by default, preserving exact token-for-token `templateArguments`
   * matching.
   */
  readonly matchTemplateSpecializations?: (
    candidates: readonly SymbolDefinition[],
    wantedArgs: readonly string[],
    context: {
      readonly scopeId: ScopeId;
      readonly scopes: ScopeResolutionIndexes;
    },
  ) => readonly SymbolDefinition[] | 'ambiguous';

  // ─── Per-language strategies ───────────────────────────────────────────────

  /**
   * Compute the method-dispatch order for every Class def in the
   * workspace. Python passes `c3LinearizeStrategy` (CPython's MRO).
   * Single-inheritance languages pass `defaultLinearize`. Languages
   * without inheritance return an empty map.
   */
  buildMro(
    graph: KnowledgeGraph,
    parsedFiles: readonly ParsedFile[],
    nodeLookup: GraphNodeLookup,
  ): Map<string /* DefId */, string[] /* ancestor DefIds */>;

  /**
   * Optional parallel MRO that EXCLUDES mixin-like augmentation (e.g., PHP
   * traits). Returns the inheritance-only ancestor chain — the same kind
   * of map as `buildMro` but built only from inheritance edges (EXTENDS).
   *
   * Used by the shared super-branch dispatch in `receiver-bound-calls`
   * so that `parent::method()` walks the inheritance chain only, not the
   * trait-augmented one. PHP semantics: `parent::` explicitly bypasses
   * traits, even when a composed trait shadows a same-named parent method.
   *
   * Languages without mixin-like semantics leave this undefined — callers
   * fall back to `buildMro`/`mroFor`, which for those languages is already
   * the inheritance chain.
   */
  readonly buildExtendsOnlyMro?: (
    graph: KnowledgeGraph,
    parsedFiles: readonly ParsedFile[],
    nodeLookup: GraphNodeLookup,
  ) => Map<string /* DefId */, string[] /* ancestor DefIds */>;

  /**
   * Optional pre-MRO hook to emit heritage edges (IMPLEMENTS) that the
   * generic `preEmitInheritanceEdges` pass cannot produce. Runs AFTER
   * `preEmitInheritanceEdges` (which emits EXTENDS from `@reference.inherits`
   * sites) and BEFORE `buildMro` (which reads the graph for EXTENDS +
   * IMPLEMENTS). Languages whose heritage declarations are syntactic method
   * calls rather than grammar-level heritage clauses (e.g., Ruby
   * `include`/`extend`/`prepend`) use this hook to emit IMPLEMENTS edges
   * from parsed import or reference data.
   *
   * Receives the graph (writable), parsedFiles, nodeLookup, and the finalized
   * `ScopeResolutionIndexes` — the same scope/import/def model
   * `preEmitInheritanceEdges` resolves against, and already a first-class part
   * of this contract (the structure/binding hooks below take it too), so the
   * trailing `scopes` parameter is not a new type dependency here. It is
   * appended and optional so implementations that don't need scope-aware
   * resolution keep their narrower signature.
   *
   * `scopes` has exactly ONE consumer: the Rust resolver — see
   * `emitRustTraitImplEdges` in languages/rust/scope-resolver.ts — which
   * resolves `impl T for S` trait/struct names through the scope chain +
   * import-aware disambiguation (refusing ambiguous matches) instead of a
   * global last-write-wins simple-name index (#1951). Other implementations
   * (e.g. Ruby `include`/`extend`/`prepend`) ignore it and keep the 3-arg
   * shape. Must be idempotent (the orchestrator may call it more than once
   * during re-resolution).
   *
   * `recordTypeArguments` is the same sink `preEmitInheritanceEdges` writes to:
   * the generic INSTANTIATION a heritage clause was written with, so
   * interface-dispatch fan-out can refuse an implementor of an incompatible one
   * (#2912). An implementation that emits an edge for a generic base
   * (`impl Validator<String> for V`, `class V implements Validator<String>`)
   * should call it with the same (source, target) graph ids it just used;
   * anything not recorded reads as "unknown" and keeps the pre-#2912 fan-out.
   * Ignoring it entirely is correct for a language whose heritage carries no
   * type arguments (Ruby `include`).
   *
   * Default: undefined (no extra heritage edges needed).
   */
  readonly emitHeritageEdges?: (
    graph: KnowledgeGraph,
    parsedFiles: readonly ParsedFile[],
    nodeLookup: GraphNodeLookup,
    scopes?: ScopeResolutionIndexes,
    recordTypeArguments?: HeritageTypeArgumentSink,
  ) => void;

  /**
   * Optional hook to emit IMPORTS edges that no syntactic import
   * statement produces. Some languages grant files implicit visibility
   * of one another within a compilation unit (e.g. every file in a
   * build target sees its siblings' top-level declarations without an
   * explicit import). The generic import pipeline only emits File→File
   * IMPORTS edges from finalized `ImportEdge`s, so a language with this
   * implicit-visibility rule has no edge to emit through that path.
   *
   * Runs immediately after `emitHeritageEdges` (so it shares the same
   * pre-MRO surface: writable graph, parsedFiles, nodeLookup). Must be
   * idempotent — the orchestrator may invoke it more than once during
   * re-resolution. Implementations dedup their own emissions.
   *
   * `resolutionConfig` is the opaque per-workspace value returned by
   * `loadResolutionConfig` (same channel threaded into `resolveImportTarget`).
   * Swift uses it to group same-module files by the SPM target subtree;
   * languages that don't need per-workspace config ignore the trailing
   * parameter (it is optional so existing impls keep compiling).
   *
   * Default: undefined (cross-file visibility requires an explicit
   * import; the finalized-ImportEdge pipeline covers it).
   */
  readonly emitImplicitImportEdges?: (
    graph: KnowledgeGraph,
    parsedFiles: readonly ParsedFile[],
    nodeLookup: GraphNodeLookup,
    resolutionConfig?: unknown,
  ) => void;

  /**
   * Restore capture-time per-file side-channel state that `emitScopeCaptures`
   * produces as a side effect into module-level maps, NOT onto the returned
   * `ParsedFile`. Such state never crosses the worker boundary: in worker-mode
   * parses `emitScopeCaptures` runs inside the worker, so its module-level
   * marks are populated in the WORKER process. The main thread then reuses the
   * serialized `ParsedFile` (see `RunScopeResolutionInput.preExtractedParsedFiles`)
   * and skips `extractParsedFile`, so those marks would otherwise be missing in
   * the main process where resolution consumes them.
   *
   * This hook reads the worker-serialized snapshot from
   * `parsed.captureSideChannel` (produced by the matching
   * `LanguageProvider.collectCaptureSideChannel` hook in the worker) and writes
   * it back into the module maps. It does NO tree-sitter parse and needs no
   * source `content` — that is the whole point of #1983 (the prior re-parse
   * replay re-introduced the main-thread tree-sitter OOM on huge `.h`/`.cpp`
   * repos and was replaced by this data-only restore).
   *
   * C++ is the only language with this pattern today: `emitCppScopeCaptures`
   * records ADL call-site arg shapes, inline-/anonymous-namespace ranges,
   * dependent-base names, and file-local linkage into module maps that
   * `populateOwners` and the ADL / two-phase-lookup passes read on the main
   * thread. Without this restore, all of that is empty on the worker path and
   * advanced C++ resolution (ADL / SFINAE-adjacent / inline-namespace) silently
   * produces zero edges.
   *
   * Called by `runScopeResolution` ONLY for pre-extracted files (the worker
   * already populated the marks in-process for freshly extracted files, so the
   * fresh-extract leg never calls this). Runs BEFORE `populateOwners(parsed)`
   * so the resolved-range Sets it repopulates are visible to that hook.
   *
   * Languages whose `emitScopeCaptures` is pure (the contract default — see
   * `scope-extractor.ts`) leave this undefined; the restore is a no-op for them.
   *
   * @param parsed   The pre-extracted ParsedFile being reused. Its
   *                 `captureSideChannel` carries the worker-computed data.
   */
  readonly applyCaptureSideChannel?: (parsed: ParsedFile) => void;

  /**
   * Mutate `parsed.localDefs[i].ownerId` to point at the structural
   * owner. Python's rule: methods (Function defs whose parent scope
   * is Class) AND class-body fields (defs in Class scopes) are owned
   * by the enclosing class. Other languages may have richer rules
   * (e.g., Java inner-class qualification).
   */
  populateOwners(parsed: ParsedFile): void;

  /**
   * Optional workspace-wide ownership reconciliation for languages whose
   * member owner can be declared in a different file from the owner type.
   * Runs after every file has had `populateOwners(parsed)` applied, but
   * still before `reconcileOwnership`, so stamped ownerIds are copied into
   * the semantic model registries.
   */
  readonly populateWorkspaceOwners?: (
    parsedFiles: readonly ParsedFile[],
    ctx: {
      readonly fileContents: ReadonlyMap<string, string>;
      readonly resolutionConfig?: unknown;
    },
  ) => void;

  /**
   * Optional workspace-wide enrichment of extracted reference sites and their
   * lexical name claims. Providers replace affected ParsedFile/scope records
   * rather than mutating extraction snapshots or finalized indexes. Runs
   * after all files have been extracted and before reference finalization.
   * Use this when a per-file capture needs conservative facts from an
   * imported sibling (for example a compile-time branch constant).
   */
  readonly populateWorkspaceReferences?: (
    parsedFiles: ParsedFile[],
    ctx: {
      readonly fileContents: ReadonlyMap<string, string>;
      readonly treeCache?: { get(filePath: string): unknown };
      readonly resolutionConfig?: unknown;
    },
  ) => void;

  /** Select callable operands once their imported declarations are known.
   * Replacements belong to this resolution run. Leave cached captures intact. */
  readonly refineCallableFlow?: (
    file: ParsedFile,
    scopes: ScopeResolutionIndexes,
  ) => ParsedFile['callableFlowSites'];

  /** Refine ambiguous expressions once their imported declarations are known.
   * Return replacements for the current resolution run; extraction snapshots stay reusable. */
  readonly refineImportedReferences?: (
    files: readonly ParsedFile[],
    scopes: ScopeResolutionIndexes,
    fileContents: ReadonlyMap<string, string>,
  ) => ReadonlyMap<ReferenceSite, ReferenceSite>;

  /** Resolve references whose existence depends on a declaration selected by
   * finalized imports and namespace bindings. Return replacement site lists
   * only for affected files, preserving the cached extraction snapshots. */
  readonly resolveDependentReferences?: (
    files: readonly ParsedFile[],
    indexes: ScopeResolutionIndexes,
    workspaceIndex: WorkspaceResolutionIndex,
    allFilePaths: ReadonlySet<string>,
  ) => ReadonlyMap<string, readonly ReferenceSite[]>;

  /** Bind selected type references after workspace scopes and imports are finalized.
   * Other sites continue through the ordinary type registry. */
  readonly bindTypeReferences?: (
    files: readonly ParsedFile[],
    scopes: ScopeResolutionIndexes,
    resolutionConfig: unknown,
  ) => ReadonlyMap<ReferenceSite, TypeReferenceBinding>;

  /**
   * Recognize a `super(...)`-style receiver text. Python returns
   * `/^super\s*\(/.test(t)`. Java returns `t === 'super'`. C++ may
   * also need `this` capture. Languages without inheritance return
   * constant `false`.
   *
   * For languages where the answer depends on caller context (e.g.
   * C++, where `Base::method()` is a super call ONLY when `Base` is
   * actually a base of the caller's enclosing class, and namespace-
   * qualified calls like `Singleton::getInstance()` must NOT be
   * misclassified), implement the optional `isSuperReceiverInContext`
   * variant below. The receiver-bound-calls pass prefers the context-
   * aware variant when both are defined.
   */
  isSuperReceiver(receiverText: string): boolean;

  /**
   * Optional context-aware variant of `isSuperReceiver`. When defined,
   * the receiver-bound-calls pass prefers this hook over the simple
   * `isSuperReceiver(text)` form. Languages where super classification
   * is purely text-driven (Python, Java, PHP) omit this hook and the
   * simple form is used unchanged.
   *
   * C++ uses this to distinguish `Base::method()` (super call when
   * `Base` is in the caller's MRO) from `Singleton::getInstance()`
   * (ordinary namespace-qualified call). Without this, the regex
   * heuristic `/^[A-Z]\w*::/` misclassifies any uppercase-qualified
   * call as a super-receiver call and routes it through the wrong
   * resolution branch.
   *
   * Returns `true` ONLY when:
   *   - the receiver text parses as `<Name>::<...>` (or another super-
   *     form the language recognizes), AND
   *   - `<Name>` resolves (via scope chain) to a class-like def, AND
   *   - that class is in the MRO of the caller's enclosing class.
   *
   * Returns `false` for namespace-qualified calls, unresolved names,
   * class-qualified calls where the class is NOT in the caller's MRO,
   * and any text the simple `isSuperReceiver` hook also rejects.
   */
  readonly isSuperReceiverInContext?: (
    receiverText: string,
    callerScope: ScopeId,
    scopes: ScopeResolutionIndexes,
  ) => boolean;

  // ─── Optional toggles ──────────────────────────────────────────────────────

  /**
   * Source-text retention policy for scope-context discovery and
   * post-extraction hooks that receive a `fileContents` context (`populateWorkspaceOwners`,
   * `populateNamespaceSiblings`, `populateRangeBindings`, and
   * `emitPostResolutionEdges`).
   *
   * The default, `all-files`, preserves the existing contract: source text is
   * loaded for every file before any of those hooks run. A resolver may choose
   * `uncached-files` only when all of its hooks derive cached-file facts from
   * `ParsedFile` / capture side-channels and tolerate an empty content string
   * for pre-extracted files. This keeps the durable ParsedFile path at
   * O(uncached source) memory without putting language checks in the shared
   * pipeline.
   */
  readonly postExtractSourceTextPolicy?: 'all-files' | 'uncached-files';

  /** Additional cached files whose captures depend on workspace metadata.
   * Runs before source loading; keep this predicate free of file I/O.
   *
   * `preExtracted` is the reused `ParsedFile` the pass already holds for
   * `filePath`, so a resolver can decide from a capture-time fact it recorded
   * there (for example on `captureSideChannel`) instead of from the path
   * alone. It is undefined when the caller cannot supply the record; answer
   * that case conservatively. */
  readonly requiresPostExtractSourceText?: (
    filePath: string,
    resolutionConfig: unknown,
    preExtracted: ParsedFile | undefined,
  ) => boolean;

  /**
   * Whether the orchestrator should run `propagateImportedReturnTypes`
   * after finalize. Default `true`. TypeScript with explicit type
   * exports may want a different propagation strategy and opt out.
   */
  readonly propagatesReturnTypesAcrossImports?: boolean;

  /** Follow a simple `receiver.method()` initializer through the receiver's
   * declared class and unique method, preserving the producer's return scope. */
  readonly followsInstanceCallResultTypes?: boolean;

  /**
   * Whether the compound-receiver resolver should fall back to
   * walking field types when method lookup on the receiver's class
   * fails (the "Phase-9C unified fixpoint" heuristic). Default
   * `true`. Strictly-typed languages should set `false` because the
   * heuristic can produce edges that wouldn't survive a real type
   * check.
   */
  readonly fieldFallbackOnMethodLookup?: boolean;

  /** Emit property-access edges for a unique field name when receiver typing
   * is incomplete. Defaults to fieldFallbackOnMethodLookup when unspecified. */
  readonly uniqueNamePropertyFallback?: boolean;

  /**
   * Whether the unique-name property fallback skips enum members — `Property`
   * nodes owned only by an `Enum`. Default `false`. A language whose enum
   * members are reached only through the enum itself (`Mode.Off`, which the
   * precise passes resolve) sets `true`: an untyped `x.Off` is then no
   * evidence of the member, and as a candidate the member would also make a
   * same-named object key elsewhere ambiguous and drop that key's edge (#4216).
   */
  readonly excludeEnumMembersFromNameFallback?: boolean;

  /**
   * Element type of a container, reached either by a subscript (`repos[0]`) or
   * by a property-style collection view (`dict.Values`). Returns the element
   * type's simple name, or `undefined` when the container does not unwrap by
   * that route — in which case the caller resumes its normal walk.
   *
   * ONE hook for both routes, deliberately. They were previously two
   * (`unwrapCollectionAccessor` for the property route, `unwrapCollectionElement`
   * for the subscript route), which meant a language implementing one silently
   * got nothing for the other: C# parsed `Dictionary<K,V>` for `.Values` but
   * returned nothing for `list[0]`, and TypeScript did the reverse. Two entries
   * answering one question, each accreting an implementation per language.
   *
   * `via` carries the route so a provider can distinguish them where it matters
   * (a `Dictionary` yields its VALUE type by subscript but either type by
   * accessor name); a provider that does not care can ignore it.
   *
   * Consulted ONLY where the source actually performed the access. It is NOT a
   * general type-name normalizer: unwrapping a container at a bare class lookup
   * would let `repos.find(x)` fold to `Repo.find`, because a container's member
   * set is not its element's. For the same reason it is deliberately separate
   * from `stripTypePreservingDecoration`: a pointer or a nullable leaves the
   * member set unchanged and is safe to strip at the lookup; a container is not.
   *
   * ## The `index` route is REQUIRED, and `undefined` means "not a container"
   *
   * A language that leaves the `index` route unanswered gets NO index folding —
   * the structural fold declines the step rather than passing the position
   * through. That is not a default worth softening. `undefined` used to mean
   * "fall back to identity", on the theory that a capture layer which already
   * reduced the container (Go's `normalizeGoTypeName`, C#/TypeScript's
   * `stripGeneric`) leaves nothing to unwrap. The theory holds for a container;
   * it is false for an ordinary class the source happened to subscript, and
   * `rawName` cannot tell those apart — `repos: User[]` and `grid: Grid` both
   * arrive as a bare resolvable class name. Identity there typed `grid[0].run()`
   * as `Grid.run` and `t[0].Render()` as `Table.Render`: a wrong owner, which
   * this pipeline ranks strictly below a missing edge.
   *
   * The hook is therefore handed `TypeRef.declaredSpelling` — the annotation AS
   * WRITTEN, retained by the scope extractor precisely because capture-time
   * normalization destroys it — falling back to `rawName` only when nothing was
   * normalized away. So a provider sees `User[]`, `List[User]`, `[]*User` or
   * `Dictionary<string, User>`, never the post-reduction `User`, and answering
   * `undefined` for a spelling it does not recognize as a container is an
   * ANSWER, not an absence.
   *
   * Implementations may return a still-DECORATED element name (Go's `[]*User`
   * yields `*User`): the index step looks the element up through
   * `stripTypePreservingDecoration`, so the pointer resolves.
   *
   * A spelling names a type, and the program may declare a type of that name
   * itself (#4461). See {@link indexedTypeName}: when it does, the index step
   * never reaches this hook.
   */
  readonly elementTypeOf?: (containerType: string, via: ElementAccessRoute) => string | undefined;
  /** Element spellings for validating a chain when the provider does not publish
   * indexed receiver owners. Only a proven operand rejection affects resolution. */
  readonly indexValidationElementType?: ScopeResolver['elementTypeOf'];

  /**
   * The type a container spelling applies, by the name a program could declare
   * (`Array<User>` → `Array`), so the index step can check whether the program
   * declares that type itself before reading an element off the spelling
   * (#4461). Return `undefined` for a spelling no declaration can take over:
   * built-in sugar (`[User]`) or a name qualified by the standard module.
   *
   * When the name binds in scope to a type the program declares, the step reads
   * the element from that type's subscript (see {@link subscriptMemberName}) and
   * declines when it cannot, instead of trusting `elementTypeOf`: the spelling
   * `Array<User>` says nothing about what a user-declared `Array` returns. A
   * scope binding counts. The workspace-wide unique-name lookup counts only for
   * a type this file can see by `isGlobalNameFallbackPlausible`, because a type
   * the file cannot see does not shadow the standard one. The step declines
   * when a qualified name binds nothing (it may name a module the resolver
   * could not follow), and when the program declares a visible type of that
   * name the lookup could not pick. Absent ⇒ every index step reads the
   * spelling, exactly as before.
   */
  readonly indexedTypeName?: (containerType: string) => string | undefined;

  /**
   * The member name under which this language's captures record a type's
   * subscript declarations, for {@link indexedTypeName}. Only subscripts that
   * one plain operand can select belong under it, and the recorded return type
   * is the element. A declaration whose return type the captures left out (for
   * example a generic parameter) makes the step decline. Absent ⇒ an index on a
   * program-declared type always declines.
   */
  readonly subscriptMemberName?: string;

  /**
   * Prove the concrete class alternatives of a union as written at its declaration.
   * The provider checks constructor identity and call shape. The receiver pass
   * then requires every arm's known method-order prefix to select one declaration.
   */
  readonly unionMembersOf?: (
    spelling: string,
    context: UnionReceiverContext,
  ) => UnionReceiver | undefined;

  /**
   * The type of an element reached from a call's result: a call-result
   * assignment whose `element` names a route this provider emitted (an
   * iteration variable over a returned container, say). Called only with the
   * exactly selected callee and its declared return type, so the answer can
   * depend on what that return type meant where it was written. `undefined`,
   * or no hook, leaves the name unbound; such sites are skipped when no exact
   * callee selection exists. The assignment identifies the exact source use
   * for routes that need evidence captured at the caller.
   */
  readonly callResultElementType?: (
    callee: SymbolDefinition,
    returned: TypeRef,
    route: string,
    scopes: ScopeResolutionIndexes,
    assignment?: CallResultAssignmentSite,
  ) => TypeRef | undefined;

  /**
   * Whether an extracted call-result assignment takes part in this run. A
   * provider may extract a site that stands only where its own validation
   * (`populateNamespaceSiblings`, `populateRangeBindings`) removed another
   * binding it extracted for the same name. Consulted once per site after
   * those hooks and before any call-result binding is cleared or applied; a
   * site it refuses neither clears that binding nor holds back a receiver
   * read through it. No hook: every site takes part.
   */
  readonly callResultAssignmentApplies?: (
    assignment: CallResultAssignmentSite,
    scopes: ScopeResolutionIndexes,
  ) => boolean;

  /**
   * Collapse member-call CALLS edges by `(caller, target)` rather
   * than per-site. Default `false` — scope-resolution's contract
   * invariant is per-site dedup.
   *
   * Enable this when the language's graph convention is one edge per
   * caller/target pair regardless of how many syntactic sites exist,
   * e.g. to match a legacy graph's edge count so downstream
   * consumers don't see a migration-induced inflation.
   */
  readonly collapseMemberCallsByCallerTarget?: boolean;

  /**
   * Allow free-call emission to fall back to a unique workspace-wide
   * callable match when lexical/import bindings miss. Kept opt-in
   * because this mirrors legacy resolver behavior for some languages
   * but is too loose as a default for strict module systems.
   */
  readonly allowGlobalFreeCallFallback?: boolean;

  /** Opt in to binding imports at their extracted lexical scope, rather than
   * publishing every file's imports at module scope. */
  readonly importsBindAtLexicalScope?: boolean;

  /** Whether class-owned definitions also populate the legacy module lookup
   * bucket. Disable when bare names must follow lexical bindings exclusively.
   * Defaults to true; synthetic declarations remain available for dispatch. */
  readonly ownedMembersBindAtModuleScope?: boolean;

  /**
   * Two `wildcard` re-exports that both DECLARE a name make it AMBIGUOUS in
   * this language — ECMAScript `export *` semantics, where the module simply
   * does not export the name and any binding is a guess. Opt-in: for a
   * language whose wildcard import is `#include`, `require` or a package
   * fan-out, the same name in two files is an overload set or a redeclaration,
   * and refusing it would delete real edges (C++ arity-narrowed overloads
   * across two headers). With unfiltered wildcards, finalize builds the module's
   * public export surface and uses it for namespace chains and named imports.
   * Also refuses a name two wildcards in one binding scope supply as different
   * declarations (Rust glob imports). Forwarded to
   * `FinalizeHooks.wildcardCollisionIsAmbiguous`.
   */
  readonly exclusiveWildcardReexports?: boolean;

  /** Namespaces occupied by a declaration at the importing site. */
  readonly wildcardCollisionNamespaces?: (
    def: SymbolDefinition,
    importingFile: string,
    workspace: ImportResolutionWorkspace,
    importingScope?: ScopeId,
    source?: ParsedImport,
  ) => readonly string[];
  /** Stable identity of an equivalent restriction across publication paths. */
  readonly importRestrictionKey?: (
    restriction: string,
    file: string,
    workspace: ImportResolutionWorkspace,
  ) => string | undefined;
  /** Evaluate a boundary introduced by an import along a re-export chain. */
  readonly importRestrictionAdmits?: (
    restriction: string,
    declaringFile: string,
    importingFile: string,
    workspace: ImportResolutionWorkspace,
    importingScope?: ScopeId,
    source?: ParsedImport,
  ) => boolean;
  /** Declarations contributed by the module itself under this name. */
  readonly moduleItemsNamed?: (
    targetModuleScope: ScopeId,
    name: string,
    parsedFiles: readonly ParsedFile[],
  ) => readonly SymbolDefinition[];
  /** An exact selection for a named import into a nested module. */
  readonly namedItems?: (
    parsedImport: ParsedImport,
    targetFile: string,
    importingFile: string,
    workspace: ImportResolutionWorkspace,
  ) => readonly (SymbolDefinition | ImportItem)[] | undefined;
  /** The named surface of a wildcard's target scope. */
  readonly wildcardItems?: (
    parsedImport: ParsedImport,
    targetFile: string,
    importingFile: string,
    parsedFiles: readonly ParsedFile[],
    workspace: ImportResolutionWorkspace,
  ) => ReadonlyMap<string, readonly (SymbolDefinition | ImportItem)[]> | undefined;

  /**
   * A named import or named re-export can only bind to a MODULE-LEVEL
   * declaration of the target file — ECMAScript semantics, where
   * `import { x }` never reaches a class member. Opt-in: languages that bind
   * module-level members by bare name (static members, module functions)
   * leave it off. Forwarded to `FinalizeHooks.namedImportsBindTopLevelOnly`.
   */
  readonly namedImportsBindTopLevelOnly?: boolean;

  /**
   * Export names `export * from M` never carries into the re-exporting
   * module, although `M` publishes them through `moduleExports` — ECMAScript's
   * `default`. Forwarded to `FinalizeHooks.wildcardReexportExcludedNames`.
   */
  readonly wildcardReexportExcludedNames?: ReadonlySet<string>;

  /** Return a host name proven by the annotation and its lexical bindings.
   * Null blocks generic dispatch for ambiguous receivers. Program-wide
   * declarations and receiver-specific assignments still apply. */
  readonly declaredReceiverType?: (
    binding: TypeRef,
    steps: readonly MixedChainStep[] | undefined,
    indexes: ScopeResolutionIndexes,
    externalNames: ReadonlySet<string>,
    site: ReferenceSite,
  ) => string | null | undefined;

  /**
   * Check whether another file can replace a host receiver in the caller's
   * program. Built once per pass, after the optional scope seal. Property
   * dispatch checks lexical bindings first. Without this hook any top-level
   * declaration keeps the receiver eligible for dispatch.
   */
  readonly createGlobalReceiverLookup?: (
    files: readonly ParsedFile[],
    indexes: ScopeResolutionIndexes,
    resolutionConfig: unknown,
  ) => (caller: ParsedFile, name: string) => boolean;

  /**
   * Veto for a single `allowGlobalFreeCallFallback` guess.
   *
   * The fallback picks a callable because its SIMPLE NAME is unique in the
   * workspace — it consults no import and no scope chain. For most languages a
   * large share of those guesses are not merely unlikely but IMPOSSIBLE: Go
   * cannot call an unexported identifier from another package, ESM cannot see a
   * name it did not import, Rust cannot reach an item with no `use` path. This
   * hook is where a language states those rules, so the shared pass can drop
   * the edge instead of publishing a guess that the language forbids.
   *
   * Return `false` to REFUSE (no edge, recorded as `fallback-refused`). Return
   * `true`, or leave the hook undefined, to emit the labeled
   * `global-name-fallback` edge. **Only answer `false` when the call is
   * impossible, not when it is merely unproven** — a wrongly-refused candidate
   * is a lost real edge, whereas a wrongly-allowed one is at least labeled and
   * excluded from flows.
   *
   * Deliberately NOT folded into `isCallableVisibleFromCaller`: that hook also
   * gates precise dispatch paths (implicit-this, member calls), so a rule
   * written for the name-guess tier would silently suppress resolved edges too.
   *
   * `parsedFileOf` reaches the CANDIDATE's parse result — a language whose rule
   * depends on declaration-side facts not carried by `SymbolDefinition` (for
   * example Rust's `pub` form) needs it. `isExported` is the tri-state export
   * marker when the language supplies one; this hook still needs the parse for
   * visibility facts that marker does not represent. It returns `undefined`
   * for a path outside this pass's file set; treat that as "cannot decide"
   * and allow.
   */
  readonly isGlobalNameFallbackPlausible?: (ctx: {
    readonly scopes?: ScopeResolutionIndexes;
    readonly callerParsed: ParsedFile;
    readonly candidate: SymbolDefinition;
    /** Opaque workspace metadata from this provider's loadResolutionConfig. */
    readonly resolutionConfig?: unknown;
    readonly parsedFileOf: (filePath: string) => ParsedFile | undefined;
    /**
     * Raw source of any parsed file, for languages whose visibility rule needs
     * a declaration the parse does not carry (Go's package clause: a test file's
     * `package foo_test` is a different package from its directory's `foo`).
     * Absent when the pipeline has no contents at hand; hooks must then answer
     * from paths alone and, when undecidable, allow.
     */
    readonly sourceTextOf?: (filePath: string) => string | undefined;
    /**
     * The call site, so a language can tell a BARE name from a PATH-QUALIFIED
     * one. Both reach this tier — a qualified call whose qualifier the resolver
     * could not follow falls through to the bare-name search with only its tail
     * name — but they are not the same claim. Rust's `User::new(...)` named its
     * type in source, so refusing it for lacking a `use` of the module would
     * delete an edge the source spells out.
     */
    readonly site: {
      readonly name: string;
      readonly rawQualifiedName?: string;
      /** Lexical call-site scope; absent only for legacy/synthetic hook callers. */
      readonly inScope?: ScopeId;
    };
  }) => boolean;

  /**
   * In this language every `Method` belongs to a class instance, so a
   * FREE (receiver-less) call may resolve to a `Method` only when the
   * caller's enclosing class chain — the class itself plus its MRO —
   * contains the method's owner (#2550). Suppresses the finalize-bucket
   * leak where an unqualified call matched any same-file method by bare
   * name (`materializeBindings` flattens every declaration onto module
   * scope). Java opts in; C# is the intended next adopter.
   *
   * NOT implemented via `LanguageProvider.builtInNames`: that mechanism
   * has unrelated consumers (`parse-worker`'s call-site extraction gate
   * suppresses member calls too; `type-env`'s return-type lookup) which
   * assume a flagged name is never a real repository declaration —
   * false for common method names like `run`/`get`/`compare` (verified
   * regression).
   */
  readonly freeCallsRequireInstanceOwnership?: boolean;

  /** Apply the resolver's language-specific arity verdict to cross-file functions
   * before selecting the target of a free call. */
  readonly checkCrossFileFunctionArity?: boolean;

  /** Whether an unqualified call inside a type may dispatch to an inherited
   * instance method. Languages such as Swift allow implicit-self lookup,
   * while Python/JavaScript/PHP require an explicit receiver. */
  readonly implicitThisWalksMro?: boolean;

  /**
   * When true, a constructor-form call `Type(...)` links to the Class def
   * itself rather than its explicit Constructor def. Default
   * (undefined/false) targets the explicit Constructor when one exists,
   * else falls back to the Class. Languages whose call graph models
   * `Type(...)` as a reference to the type (not its initializer) — e.g.
   * Swift — opt in.
   */
  readonly constructorCallTargetsClass?: boolean;

  /** A bare constructor's selected type may come from a file-wide import or local binding.
   * Return false only when the declaration is provably invisible at this site. */
  readonly isBareConstructorCandidatePlausible?: (ctx: {
    readonly callerParsed: ParsedFile;
    readonly candidate: SymbolDefinition;
    readonly workspaceParsedFiles: readonly ParsedFile[];
    readonly site: ReferenceSite;
    readonly resolutionConfig?: unknown;
  }) => boolean;

  /**
   * Resolve a written constructor path in the caller's lexical scope and compilation.
   * A call written with a bare name passes that name.
   * Return one declaration list per selected type. A type split across files forms one
   * list. Each compilation of a file can select a different type that the call constructs.
   * Return an empty list for an unresolved path or undefined to defer to ordinary lookup.
   * A provider that decides the call itself returns `{ resolution, additionalTargets? }`.
   * That decision is final and uses the ordinary call outcome recorder.
   */
  readonly resolveQualifiedConstructor?: (ctx: {
    readonly callerParsed: ParsedFile;
    readonly callerScope?: ScopeId;
    readonly workspaceParsedFiles: readonly ParsedFile[];
    readonly rawQualifiedName: string;
    readonly call?: ConstructorCallSite;
    readonly resolutionConfig?: unknown;
  }) => QualifiedConstructorResult | undefined;

  /**
   * When true, the CALLS edge emitted for a constructor-form site
   * (`callForm === 'constructor'`) carries ` (constructor)` appended to its
   * `reason` — `local-call (constructor)`, `import-resolved (constructor)`,
   * `scope-resolution: call (constructor)` — so a consumer can tell
   * "constructs an instance of" apart from "invokes" on the edge alone.
   *
   * Opt-in because the unsuffixed strings are a pinned contract: the legacy
   * DAG vocabulary (`'import-resolved' | 'local-call' | …`, see the
   * same-graph guarantee above) is asserted verbatim by consumers and by the
   * per-language resolver suites, constructor sites included. A language
   * that links a construction site to the TYPE node itself — a struct
   * literal `T{…}` in Zig, where nothing but the marker distinguishes the
   * edge from an invocation in the schema (PR #1432 review) — opts in; the
   * default leaves every existing edge byte-identical.
   *
   * The marker rides in `reason` because relationships carry no arbitrary
   * properties (adding one moves SCHEMA_FINGERPRINT — the IMPLEMENTS
   * `-pointer` precedent in `pipeline/run.ts`). Applies to the free-call
   * fallback, the reference bridge and the receiver-bound paths — a
   * namespace-qualified literal (`mod.T{…}`, Case 1), a type nested in the
   * receiver's class (`A.Item{}`, Case 2) and a dotted type binding (Case 3)
   * all go through `constructionSiteReason` — so an opted-in provider sees
   * one vocabulary whichever path resolved the site.
   */
  readonly markConstructionSites?: boolean;

  /**
   * When true, a namespace's exported member may also be a name the target
   * module IMPORTED and publishes as its own — the hub-module shape, a file
   * made only of re-exports (`pub const Terminal = @import("Terminal.zig");`,
   * `pub const Thing = @import("thing.zig").Thing;`). Such a file owns no
   * local binding, so the default local-only export lookup
   * (`findExportedDef`) finds nothing for `terminal.Terminal.init()`,
   * `t: stdx.Thing`, `var p = stdx.PRNG.from_seed()` or `var a:
   * stdx.BoundedArrayType(u8, 4)`, and the receiver-bound namespace paths
   * (Case 1, Case 3, the compound resolver's namespace branch) fall through.
   * With the flag those paths use `findExportedDefIncludingImportedNames`,
   * which reads the finalized channel where the published names live.
   *
   * Off by default: in most languages a module's imports are not its exports
   * (TypeScript `import { X }` publishes nothing), and the finalized edge does
   * not record whether the import was written `pub`. Zig opts in — a hub
   * member a consumer can name through the hub is public by construction.
   */
  readonly namespaceExportsIncludeImportedNames?: boolean;

  /**
   * Whether `member`, a declaration reached through a namespace-qualified
   * reference (`ns.member`, `ns.Type`, `x: ns.Type`) written OUTSIDE the
   * namespace that declares it, is nameable from there.
   *
   * The namespace lookups (`findExportedDef` and the receiver-bound / qualified
   * type paths built on it) read the target module's local bindings and treat
   * every one as a public member; they carry no notion of a module-private
   * declaration. A language whose visibility is decidable from the declaration
   * alone states that rule here, so `ns.hidden` yields no binding instead of a
   * confident `import-resolved` edge to a declaration the language forbids
   * reaching. Returning `false` makes the namespace lookups behave as if the
   * name were not declared.
   *
   * Consulted by: the namespace-member lookup (`findExportedDef`) behind the
   * receiver-bound member / chain / typed-receiver paths and the compound
   * receiver's construction branch, and the namespace-import branch of
   * `findClassBindingInScope` (qualified type references, qualified constructor
   * calls). NOT consulted by the name-guess tiers (that is
   * `isGlobalNameFallbackPlausible`), by member selectors on a value, or by the
   * `value-ref` registration lookup.
   *
   * A bare name bound through an import or a same-namespace sibling is the
   * finalized-binding channel's business (it already decides what an import
   * publishes), and this hook is deliberately not applied there: a sibling
   * file's private declaration IS visible without qualification.
   *
   * **Only answer `false` when the reference is impossible, not when it is
   * merely unproven** — a wrongly-refused member is a lost real edge. Must be
   * pure. Undefined (the default) keeps every namespace member visible, which
   * is the behaviour of every language that does not implement it.
   */
  readonly isNamespaceMemberVisible?: (ctx: { readonly member: SymbolDefinition }) => boolean;

  /** Which owned member kind can also name a type when qualified by this declaration. */
  readonly qualifiedTypeMemberKind?: (
    owner: SymbolDefinition,
  ) => SymbolDefinition['type'] | undefined;

  /** Optional compatibility rule for bare class-name receivers. Runs before
   * namespace precedence selection, so an incompatible declaration cannot
   * hide a compatible declaration in an enclosing namespace. Value receivers
   * and declared-type lookups keep their existing rules. */
  readonly isBareClassReceiverCandidate?: (ctx: {
    readonly candidate: SymbolDefinition;
    readonly spelling: string;
    readonly inScope: ScopeId;
    readonly scopes: ScopeResolutionIndexes;
  }) => boolean;

  /**
   * When true, a qualified receiver is walked SEGMENT BY SEGMENT from its
   * verified namespace root instead of being split once at the last dot:
   * `hub.sub.Thing{}` (a namespace republished by a hub — `pub const sub =
   * @import("sub.zig");`), `mod.Outer.Inner{}` (a type nested in a type),
   * `opmod.Op.lookup` (an enum variant reached through the module), and the
   * typed forms `x: mod.Outer.Inner`. Each hop is either a class-like member
   * of the current module(s) / the current class, or a namespace import
   * edge the current module's scope binds under that name; a hop that is
   * ambiguous — two files behind one handle disagree, or a name is both a
   * type and a republished module — resolves nothing rather than picking a
   * first match. Providers with an exclusive public export surface also walk
   * published namespaces. Other providers keep their one-hop lookups unless
   * they enable this flag, as Zig does for its nested module handles.
   */
  readonly resolveNamespaceChains?: boolean;

  /**
   * When true, a receiver's declared type written as a QUALIFIED name
   * (`rp::C x`, `void f(a::Config c)`, a factory returning `rp::C`) that binds
   * nothing through the scope chain is resolved through the same precise route
   * a qualified inheritance base and a qualified type reference take
   * (`resolveQualifiedInheritanceBase`): the qualifier must match the
   * candidate's namespace, and a tie resolves nothing.
   *
   * The shared receiver lookups read a qualifier only as a `.` namespace-import
   * handle, so a language whose qualifier is a namespace PATH with no import
   * handle behind it typed none of these receivers. File includes
   * binds no handle and its index keys `rp::C` under `C`. The alternative —
   * reducing the spelling to its tail at capture — binds the nearest
   * same-named class, which is the class the qualifier was written to exclude.
   *
   * Per-language rather than universal because PHP also keeps qualified
   * (`\`-separated) declared types and resolves them through its own import
   * channel; it was not measured under this route. Off ⇒ every receiver
   * lookup is unchanged. It runs only after every existing lookup missed, and
   * after the template-argument match, so it can add an edge but never
   * retarget one.
   */
  readonly resolveQualifiedTypeSpellings?: boolean;

  /**
   * How this language spells a construction expression, so the compound
   * receiver resolver can type an INLINE constructor receiver — the
   * `Service(db).do_work()` shape, where the receiver is the constructed
   * value itself rather than a binding that holds it (#2708).
   *
   * The rule is the same in every language ("constructing a class yields
   * an instance of that class"); only the surface syntax differs, so the
   * syntax is declared here and the rule lives once in
   * `resolveCompoundReceiverClass`:
   *
   *   - `bare: true`      — `Service(db).m()`     (Python)
   *   - `keyword: 'new'`  — `new Service(db).m()` (JS/TS, C#)
   *   - `selector: 'new'` — `Service.new.m()`     (Ruby)
   *
   * Java is deliberately NOT wired even though it spells construction with
   * `new`: its capture layer already rewrites an `object_creation_expression`
   * receiver to the constructed type's simple name (#2564), so the raw
   * `new Svc()` text never reaches this resolver and the declaration would be
   * unreachable. Measured both ways — Java resolves the shape identically with
   * and without it.
   *
   * Opting in is per-language ON PURPOSE rather than universal, for two
   * reasons. Correctness: `bare` would mistype `stat(&st).field` in C,
   * where a struct and a function may share a name and the free call is
   * NOT a construction. Evidence: PHP, Swift and Dart already
   * resolve this shape through their own capture-side paths (verified
   * per language — the receiver typing here changed nothing for them),
   * so they stay unwired rather than carrying a redundant declaration.
   *
   * `keyword` and `selector` only affect receiver TYPING. `bare` also links
   * the call itself: a free call whose name binds exactly one class, and no
   * callable, emits a CALLS edge to that class (#3950). Which node a
   * construction call links to is a separate question, owned by
   * `constructorCallTargetsClass`. Path-syntax constructors (Rust
   * `Foo::new(x)`) are not covered — they are not member calls and never
   * reach this resolver.
   */
  readonly constructionSyntax?: {
    /** A free call naming a class constructs it: `Service(db)`. */
    readonly bare?: boolean;
    /** Prefix keyword form: `new Service(db)`. */
    readonly keyword?: string;
    /** Member-selector form on the class itself: `Service.new(db)`.
     *  Applies only when the receiver names the CLASS — `factory.new` is an
     *  ordinary call to a member named `new` on an instance and keeps normal
     *  member resolution. KNOWN LIMITATION: a class that OVERRIDES the
     *  selector at class level (Ruby `def self.new` returning some other
     *  type) is still read as construction, because the scope model records
     *  no staticness for a member, so `def new` and `def self.new` are
     *  indistinguishable here. Modelling that needs per-member staticness
     *  from the language provider first. */
    readonly selector?: string;
  };

  /**
   * Optional: does a CALL written as a receiver apply a type constructor —
   * yield a TYPE — rather than invoke a function? `callee` is the call's
   * function expression as written (`Stack`, `util.List`).
   *
   * A language that spells a generic type as a call (`Stack(u8).init()`
   * calls `init` on the type `Stack(u8)`) has no return-type binding for the
   * callee — it returns `type` — and no construction syntax, so the inline
   * receiver typed nothing even though the bound form (`var t =
   * Stack(u8).init()`, whose binding drops the type arguments) resolved. When
   * this answers true, the compound resolver types the receiver as the class
   * the callee names through a lexical or import binding, including a
   * namespace-qualified callee. A unique workspace name is insufficient. The
   * callee's return-type binding is consulted first and still wins.
   *
   * A predicate rather than a flag so the language decides WHICH calls are
   * type applications, for example by its naming convention for types.
   *
   * Only affects receiver TYPING.
   * Default: undefined (no call is a type application).
   */
  readonly isTypeApplicationCall?: (callee: string) => boolean;

  /**
   * Optional per-slot conversion-rank function for overload resolution.
   * When provided, `narrowOverloadCandidates` uses ranked scoring as a
   * fallback when the exact-type filter produces no match. The function
   * returns a numeric cost (0 = exact, 1 = promotion, 2 = standard
   * conversion, Infinity = incompatible) for converting an argument
   * type to a parameter type.
   *
   * The conversion-rank table is language-specific (issue #1578 pitfall:
   * keep it out of shared overload-narrowing). C++ provides
   * `cppConversionRank`; other languages define their own if needed.
   */
  readonly conversionRankFn?: ConversionRankFn;

  /**
   * Optional per-language argument-type prefixes for conversion-only
   * argument sentinels. When ranking cannot find any viable candidate
   * for a multi-overload set containing one of these sentinels, shared
   * narrowing suppresses the ambiguous set instead of falling back to
   * arity-only candidates. Languages without such sentinels leave this
   * undefined.
   */
  readonly conversionOnlyArgTypePrefixes?: readonly string[];

  /**
   * Optional predicate to identify definitions with file-local linkage
   * (e.g. C `static` functions). When provided, `pickUniqueGlobalCallable`
   * excludes defs where `isFileLocalDef(def) === true` and the def lives
   * in a different file from the caller. This prevents the global free-call
   * fallback from creating CALLS edges to file-local symbols that are
   * logically invisible from the caller's translation unit.
   *
   * Languages without file-local linkage semantics leave this undefined.
   */
  readonly isFileLocalDef?: (def: SymbolDefinition) => boolean;

  /**
   * Optional precise linkage predicate used when callable-value flow joins a
   * declaration graph node (for example a C/C++ prototype in a caller file)
   * to its out-of-file definition. Unlike `isFileLocalDef`, this hook MUST
   * answer only language-level internal/file-local linkage. It must not fold
   * in broader unqualified-name visibility rules such as namespace or member
   * lookup: an explicit declaration already establishes caller visibility.
   *
   * C and C++ provide this hook for `static` free functions. Languages whose
   * declaration/definition identity is already represented by imports or one
   * graph node leave it undefined, disabling cross-file prototype joining.
   */
  readonly hasFileLocalCallableLinkage?: (def: SymbolDefinition) => boolean;

  /**
   * Optional predicate to identify members for which dispatch through
   * an instance receiver is **invalid at the language level** — i.e.
   * calling `instance.member()` would be a compile error or a
   * type-system violation, even if a member of that name exists on
   * the receiver's class. When provided, the receiver-bound calls
   * pass filters out such members at every instance-receiver dispatch
   * case (Case 0 compound receiver, Case 3b chain-typebinding, Case 4
   * simple typeBinding, Case 5 value-receiver bridge) so the resolver
   * does not emit a misleading `CALLS` edge for a call site the
   * language itself would reject.
   *
   * **Reserved for the "instance receiver is invalid" semantic only.**
   * Hooks for languages where static / class-level members are still
   * legally callable through an instance (Python `@staticmethod`,
   * JavaScript `static` methods accessed via the prototype chain in
   * some lookup paths) should return `false` for those members — the
   * filter would silently suppress legitimate edges otherwise. The
   * canonical fit today is Kotlin companion-object methods, where
   * `instance.companionMethod()` is a compile error.
   *
   * Case 2 (class-name receiver) is intentionally unaffected: a call
   * through the class name (`Foo.staticMethod()`) is a legitimate
   * dispatch.
   *
   * Case 0.5 (implicit `this` receiver) currently fires only for
   * languages with `resolveThisViaEnclosingClass === true` (C++ at
   * time of writing), none of which expose static-only semantics. A
   * future language that enables BOTH `resolveThisViaEnclosingClass`
   * AND `isStaticOnly` must wire the filter into Case 0.5's chain
   * walk too — see the inline note in `receiver-bound-calls.ts`.
   *
   * Languages without static-only semantics leave this undefined and
   * the legacy unfiltered behavior applies (every owned member of the
   * receiver class is a dispatch candidate).
   */
  readonly isStaticOnly?: (def: SymbolDefinition) => boolean;

  /**
   * Optional canonicalizer for a written GENERIC TYPE ARGUMENT, so two
   * spellings of one type compare equal during interface-dispatch
   * instantiation matching (#2912).
   *
   * The case it exists for is a language with predefined ALIASES: C# `string`
   * and `String` are the same type, so `IValidator<string>` must still fan out
   * to `class V : IValidator<String>`. Without the hook the two spellings look
   * like two instantiations and the implementor is pruned — a missing edge,
   * which is the failure direction #2912 is most concerned to avoid.
   *
   * Called ONLY on the two sides of one argument comparison, never on a name
   * used for lookup, so it may map to whatever canonical form the language
   * prefers (`string` → `String`, or the reverse) as long as it is consistent.
   * Languages whose types have one spelling each leave it undefined and the
   * comparison stays exact.
   */
  readonly normalizeTypeArgument?: (name: string) => string;

  /**
   * Optional predicate to gate free-call fallback emission by caller-side
   * visibility. When provided, `pickUniqueGlobalCallable` rejects candidates
   * the caller cannot legally reach — e.g., a PHP function in a different
   * namespace with no `use function` import, which PHP runtime would treat
   * as `Call to undefined function`. Returning `false` blocks the candidate;
   * returning `true` allows it; undefined-default keeps current behavior
   * (no visibility filtering, equivalent to "all candidates visible").
   *
   * The hook receives the caller's `ParsedFile` (so it can consult
   * `parsedImports`, `moduleScope`, etc.) and the candidate `SymbolDefinition`.
   * The predicate must be pure: same inputs → same answer.
   *
   * Languages without namespace-scoped function resolution leave this undefined.
   */
  readonly isCallableVisibleFromCaller?: (ctx: {
    readonly callerParsed: ParsedFile;
    readonly candidate: SymbolDefinition;
    /** Arity of the actual call, when known. A visibility veto must not
     *  infer applicability from a name match alone. */
    readonly callArity?: number;
    /** Caller's enclosing scope id. Languages that gate visibility on
     *  caller scope (e.g. C++ two-phase template lookup) consult it;
     *  others ignore. Optional so existing implementations stay valid. */
    readonly callerScope?: ScopeId;
    /** ScopeResolutionIndexes for scope-tree walks. Optional for the
     *  same reason as `callerScope`. */
    readonly scopes?: ScopeResolutionIndexes;
  }) => boolean;

  /**
   * Optional argument-dependent-lookup (ADL / Koenig lookup) hook for
   * languages with C++-style associated-namespace candidate addition.
   *
   * Runs in the free-call fallback alongside ordinary unqualified lookup.
   * The fallback merges ordinary candidates with ADL candidates and applies
   * overload narrowing over the union.
   *
   * The hook inspects the call site's argument types, computes the
   * associated namespace set, and returns either:
   *   - an array of candidate `SymbolDefinition`s to add to the
   *     ordinary-lookup candidate pool.
   *   - `undefined` when ADL contributes no candidates.
   *
   * Languages without C++-style ADL leave this undefined. The
   * cross-language contract is "additive tier" — defining the hook never
   * removes candidates the prior tier would have produced.
   */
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

  /**
   * Ordinary lexical lookup paired with `resolveAdlCandidates`. The provider
   * preserves shared name-claim selection, then normalizes its declarations
   * and reports whether the selected tier blocks argument-dependent lookup.
   * Both hooks must be supplied to enable that additional candidate tier.
   */
  readonly resolveOrdinaryCallables?: (
    startScope: ScopeId,
    name: string,
    scopes: ScopeResolutionIndexes,
    options?: NameLookupOptions,
  ) => {
    readonly callables: readonly SymbolDefinition[];
    readonly nonCallableFound: boolean;
    readonly blockScopeDeclFound: boolean;
  };

  /**
   * After merging ordinary and argument-dependent lookup, let the provider
   * combine declarations it can prove refer to one callable. Preserve
   * overloads and ambiguous definitions for the normal narrowing pass.
   */
  readonly collapseCallableRedeclarations?: (
    defs: readonly SymbolDefinition[],
    scopes: ScopeResolutionIndexes,
  ) => readonly SymbolDefinition[];

  /**
   * Optional resolver for a module-qualified FREE call — a call written with
   * an explicit path but no value receiver (Rust `tools::dispatch(...)`, where
   * `tools` names a module, not a variable or a type).
   *
   * These sites are captured as free calls (`callForm === 'free'`) with the
   * written path preserved in `site.rawQualifiedName`. Without this hook the
   * qualifier is inert and the scope-chain walk resolves the bare tail name —
   * which silently binds to a same-named definition in the CALLER's own file
   * when one exists, producing a self-loop and dropping the real cross-module
   * edge (#2730: `fn dispatch` in `sched.rs` calling `tools::dispatch`
   * resolved to itself, so `impact` reported the central dispatcher as
   * risk LOW with 0 affected processes).
   *
   * `emitFreeCallFallback` invokes this BEFORE the implicit-`this` and
   * scope-chain lookups, so an explicit path outranks a lexical shadow.
   * Returning `undefined` (unqualified call, unknown module, or no such
   * member in the named module) falls through to the unchanged chain — the
   * hook is strictly additive and never removes an edge the prior tiers
   * would have produced.
   *
   * By default a lexical NAME CLAIM (`lexicalNames`: a parameter or a local of
   * the same name) still blocks the call before this hook runs. A provider
   * opts into the stronger ordering with `qualifiedFreeCallOutranksNameClaim`.
   *
   * Languages whose qualified calls carry a value/type receiver (`x.foo()`,
   * `Type::foo()`) are served by the receiver-bound-calls pass and leave
   * this undefined.
   */
  readonly resolveQualifiedFreeCall?: (
    site: {
      readonly name: string;
      readonly rawQualifiedName?: string;
      /** Needed to locate the calling MODULE, not just the calling file — a
       *  relative anchor (`super::`) is resolved against the module the call
       *  sits in, which may be an inline `mod` block inside that file. */
      readonly inScope: ScopeId;
    },
    callerParsed: ParsedFile,
    scopes: ScopeResolutionIndexes,
    workspaceIndex: WorkspaceResolutionIndex,
    allFilePaths: ReadonlySet<string>,
  ) => SymbolDefinition | undefined;

  /**
   * Opt-in for providers whose `resolveQualifiedFreeCall` reads a path that
   * cannot be a local binding (a module-qualified path such as `pkg::fn`). When `true`,
   * `emitFreeCallFallback` runs the hook BEFORE the lexical name-claim block,
   * and a defined result for a site with `rawQualifiedName` bypasses that
   * block: the written path names the module, so a local binding of the bare
   * tail (a parameter, a `let`, a loop variable) cannot be what it means.
   * Absent or `false`, the hook runs after the block exactly as before, so a
   * provider that does not set this sees no change in its graph.
   */
  readonly qualifiedFreeCallOutranksNameClaim?: boolean;

  /**
   * Optional resolver for a qualified CALLEE TEXT whose path syntax only the
   * language can read — Rust `rp::make` in `let x = rp::make(); x.m()` and in
   * the inline receiver `rp::make().m()`, where `rp` names a module rather than
   * a value or a type (#3498); Kotlin `com.acme.mod.make` in
   * `val x = com.acme.mod.make()`, where the head names a package that no import
   * binds.
   *
   * The shared walkers never split this text. They hand it over verbatim, with
   * the scope the call sits in, and only after their own lookups found nothing:
   *   - `followChainPostFinalize`, for an undotted typeBinding rawName no scope
   *     binds, and for a dotted one no namespace import types (so the
   *     provider's call-return binding must keep the whole callee path);
   *   - the compound-receiver call branch, for an undotted callee no scope
   *     binds, and for a dotted callee (`a.b.f()`) whose object part resolves to
   *     no class and is no namespace import;
   *   - the receiver-bound drop recorder, so a receiver bound to an in-program
   *     callable with no return annotation records a `receiver-unresolved` drop
   *     instead of passing as an exact miss.
   *
   * Return the callable the path names, or `undefined` when the text is not a
   * qualified path in this language, names nothing in the workspace, or is
   * ambiguous. The shared side reads that callable's `return-annotation` type
   * fact by definition identity, so a callable without one types nothing.
   * Refusal must be cheap: the hook is asked about every name these sites fail
   * to resolve.
   *
   * Return-type chain following may also ask about dotted text before a
   * compound receiver walk. Providers must refuse a path whose head is visible
   * as a value or type; call/member resolution owns those paths.
   *
   * Languages whose qualified callees are dotted member expressions covered by
   * namespace imports (`ns.make()`) leave this undefined.
   */
  readonly resolveQualifiedCallee?: (
    calleeText: string,
    inScope: ScopeId,
    scopes: ScopeResolutionIndexes,
    workspaceIndex: WorkspaceResolutionIndex,
    allFilePaths: ReadonlySet<string>,
    /** Written arguments when resolving an inline call; absent for stored type facts. */
    argumentsText?: string,
    /** Where the call is read, when the site knows it, so a name bound over
     *  only part of a scope (`Scope.typeBindingTakeovers`) is placed against
     *  the call. Absent ⇒ the provider cannot place the call. */
    lookupPosition?: TypeRef['lookupPosition'],
  ) => SymbolDefinition | undefined;

  /**
   * Optional resolver for qualified-receiver member calls where the
   * receiver is a namespace (not a class) and ordinary scope-chain /
   * import resolution doesn't find the member. C++ uses this for
   * `outer::foo()` style calls and to walk through inline-namespace
   * children transitively (`outer::v1::foo` reachable as `outer::foo`).
   *
   * Languages whose qualified-name semantics are already covered by the
   * receiver-bound-calls Case-1 namespace-targets path (e.g., Python's
   * `import X; X.foo()`) leave this undefined.
   *
   * Receiver-bound-calls invokes this hook AFTER Case 1 (namespace
   * imports) and AFTER Case 2 (class-name receiver) fail to resolve.
   * Returns the target def, `'ambiguous'` when multiple inline-namespace
   * children declare the same name (suppresses edge emission), or
   * `undefined` to fall through to the remaining cases.
   */
  readonly resolveQualifiedReceiverMember?: (
    receiverName: string,
    memberName: string,
    callerScope: ScopeId,
    scopes: ScopeResolutionIndexes,
    parsedFiles: readonly ParsedFile[],
    callsite?: Callsite,
  ) => SymbolDefinition | 'ambiguous' | undefined;

  /**
   * Split a qualified CALLEE as written (`rp::make`, `a::b::make`) into the
   * receiver/member pair this language's qualified call captures produce for
   * the same spelling, or `undefined` when the callee is not qualified.
   *
   * A factory call types a receiver in two shapes — bound
   * (`auto x = rp::make(); x.m()`, whose binding records the callee text) and
   * inline (`rp::make().m()`) — and both reach the compound receiver resolver
   * as callee TEXT, while the call itself was resolved from its captured
   * receiver and member. This hook maps the text back onto that pair so the
   * resolver can ask `resolveQualifiedReceiverMember` for the callee's
   * definition and read the return type that definition declares (by
   * definition identity, never by name). Splitting is the language's job: the
   * separator and which segment counts as the receiver are grammar facts; a
   * provider may capture `a::b::make` as `b` / `make`. The caller scope and
   * indexes let it reject dependent or shadowed qualifiers before splitting.
   * The optional position keeps later local declarations from hiding the
   * factory expression; bound receivers pass their producer lookup position.
   *
   * Consulted only for a free-call head whose name binds no callable, and only
   * when `resolveQualifiedReceiverMember` is implemented too. It is asked
   * without call-site arity, so an `'ambiguous'` answer types nothing.
   */
  readonly splitQualifiedCallee?: (
    callee: string,
    callerScope?: ScopeId,
    scopes?: ScopeResolutionIndexes,
    position?: TypeRef['lookupPosition'],
  ) => { readonly receiver: string; readonly member: string } | undefined;

  /**
   * Every receiver spelling under which a namespace import's target is
   * reachable, and the file each spelling names (#2826). Returning
   * `undefined` keeps the shared default: the local binding name alone,
   * mapped to the edge's own target file.
   *
   * Python needs this because one `import a.b.c` statement binds THREE
   * spellings at once — `a`, `a.b` and `a.b.c` — each naming a DIFFERENT
   * file (`a/__init__.py`, `a/b/__init__.py`, `a/b/c.py`), while
   * `ImportEdge` carries only the leaf. The default keyed `a` (its
   * `localName`) to the LEAF, so `a.helper()` resolved into `a/b/c.py`
   * whenever that module happened to export `helper` — a wrong edge — and
   * `a.b.mid()` resolved to nothing at all.
   *
   * Shared code cannot derive this. Swift's `import Foo.Bar` produces an
   * edge shape identical to Python's (`localName: 'Foo'`,
   * `targetExportedName: 'Foo.Bar'`), yet there the FIRST segment is the
   * resolved target and `Foo.Bar` names a nested TYPE; keying it would hand
   * `resolveConstructionExpressionClass` an authoritative namespace — that
   * branch deliberately does not fall through on a miss — and break
   * `Foo.Bar(x)` construction that resolves correctly today. And the
   * `__init__.py` convention that turns a dotted prefix into a file is
   * Python's alone.
   *
   * `moduleFileExists` reports whether a path is a module the workspace
   * actually parsed, so a provider can propose a prefix file and have it
   * dropped when absent (a PEP-420 namespace package has no `__init__.py`)
   * rather than minting a key to a file that is not there.
   */
  readonly namespaceReceiverPaths?: (
    edge: {
      readonly localName: string;
      readonly importPath: string;
      readonly targetFile: string;
      readonly explicitAlias?: boolean;
    },
    moduleFileExists: (filePath: string) => boolean,
  ) => readonly (readonly [spelling: string, targetFile: string])[] | undefined;

  /** Stable identity of the namespace object bound by an import. Equal identities
   * allow distinct receiver paths to remain visible across lexical scopes.
   * Supplying this hook also suppresses same-scope import names with conflicting
   * or unprovably equal identities; a lone namespace with undefined identity
   * remains eligible. Without the hook, same-scope multi-target behavior stays. */
  readonly namespaceBindingIdentity?: (edge: {
    readonly localName: string;
    readonly importPath: string;
    readonly targetFile: string;
    readonly explicitAlias?: boolean;
  }) => string | undefined;

  /** Enclosing class bodies are not lexical environments for namespace lookup.
   * The reference's own class scope remains visible for class-body expressions. */
  readonly namespaceSkipsEnclosingClasses?: boolean;

  /** Prove namespace-valued receiver expressions using provider capture facts.
   * Created once per receiver pass so providers can index local facts and memoize
   * callable results. Targets feed the ordinary namespace-member path; declined
   * call results retain their origin for final unresolved-call accounting. */
  readonly createReceiverNamespaceResolver?: (
    scopes: ScopeResolutionIndexes,
    index: WorkspaceResolutionIndex,
  ) => (
    site: ReferenceSite,
    parsed: ParsedFile,
  ) =>
    | {
        readonly targetFiles?: readonly string[];
        readonly callResultOrigin: {
          readonly name: string;
          readonly inScope: ScopeId;
          /** False when this call is only one possible assignment origin. */
          readonly isDefinite?: boolean;
        };
      }
    | undefined;

  /** Resolve a member directly from a typed receiver. A dispatch result
   * distinguishes a proven runtime implementation from the declared member.
   * An anonymous contract may have no workspace declaration to publish.
   * Decline to retain ordinary owner and namespace lookup. */
  readonly resolveDeclaredReceiverMember?: (
    receiver: TypeRef,
    memberName: string,
    site: ReferenceSite,
    scopes: ScopeResolutionIndexes,
    model: SemanticModel,
  ) =>
    | ReceiverMemberResolution
    | {
        readonly kind: 'dispatch';
        readonly declaration?: SymbolDefinition;
        readonly implementation: SymbolDefinition;
      }
    | undefined;

  /** Select an owner when a declared receiver describes several possible types.
   * Return null when the provider recognizes the type but cannot select a declaration. */
  readonly selectReceiverTypeOwner?: (
    receiver: TypeRef,
    site: ReferenceSite,
    scopes: ScopeResolutionIndexes,
    model: SemanticModel,
    isStaticOnly: (member: SymbolDefinition) => boolean,
  ) => SymbolDefinition | null | undefined;

  /**
   * Optional language-specific member-lattice lookup. Runs for a resolved
   * simple receiver type before the generic flattened-MRO walk. Languages
   * with lookup-set semantics that cannot be represented by one linear MRO
   * may resolve a member, report ambiguity (which suppresses fallback), or
   * return undefined to retain the shared behavior.
   */
  readonly resolveReceiverMember?: (
    ownerDef: SymbolDefinition,
    memberName: string,
    callsite: ReferenceSite,
    scopes: ScopeResolutionIndexes,
    model: SemanticModel,
    /** When the receiver side is known, exclude members on the opposite side. */
    excludeMember?: (member: SymbolDefinition) => boolean,
  ) => ReceiverMemberResolution | undefined;

  /** A source member added to a receiver type whose declaration lives outside the workspace. */
  readonly resolveExternalReceiverMember?: (
    site: ReferenceSite,
    scopes: ScopeResolutionIndexes,
  ) => SymbolDefinition | undefined;

  /** A selected declaration may fail to identify an invocable target at this
   * site. A provider can prove the arguments inapplicable or report an unknown
   * callable identity. Omission retains the selection. */
  readonly invocationRejection?: (
    definition: SymbolDefinition,
    site: ReferenceSite,
    callerFilePath: string,
    scopes: ScopeResolutionIndexes,
  ) => 'inapplicable' | 'unknown' | undefined;

  /** Identify the binary declaration of a call with no workspace receiver
   * target. Its signature is diagnostic evidence; it has no source graph node. */
  readonly externalCallTarget?: (
    filePath: string,
    name: string,
    range: ReferenceSite['atRange'],
    scopes: ScopeResolutionIndexes,
    model: SemanticModel,
  ) => string | undefined;

  /** Opt this member lookup into compound, super and chained call receivers.
   * Existing providers retain their historical simple-receiver paths. */
  readonly receiverMemberLookupCoversAllCalls?: boolean;

  /** Supply the receiver of a member chain when declaration-site type
   * substitutions determine its owner. Decline for ordinary chain folding.
   * The shared pass still owns member selection and edge publication. */
  readonly resolveReceiverChainOwner?: (
    site: ReferenceSite,
    scopes: ScopeResolutionIndexes,
  ) => { readonly def: SymbolDefinition; readonly declaredSpelling: string } | undefined;
  /** A rejected override cannot produce a value for a following member access. */
  readonly isMethodReturnUnavailable?: (
    method: SymbolDefinition,
    scopes: ScopeResolutionIndexes,
    model: SemanticModel,
  ) => boolean;

  /** Source identity of a call whose result is this site's immediate receiver.
   * Captured from the AST, never inferred by comparing expression strings.
   * Enables typing from the selected compile-time declaration; an unresolved
   * producer must not fall back to a name-based return-type guess. When present,
   * `projectIndexedResult` determines the receiver spelling and addressability
   * from the selected result. An undefined projection declines resolution.
   * Otherwise the shared pass applies `elementTypeOf` once per trailing
   * index step in the receiver chain (`make()[0].m()`). */
  readonly receiverCallSite?: (
    callsite: ReferenceSite,
    scopes: ScopeResolutionIndexes,
  ) =>
    | {
        readonly name: string;
        readonly range: ReferenceSite['atRange'];
        /** A provider with exact subscript evidence can project a selected result
         * even when the call has no base receiver for the shared chain codec. */
        readonly projectIndexedResult?: (
          result: TypeRef,
        ) => { spelling: string; addressable: boolean } | undefined;
      }
    | undefined;

  /** Select a signature from a single namespace publication using the
   * consumer's argument evidence. Undefined retains the published target. */
  readonly resolveNamespaceCall?: (
    published: SymbolDefinition,
    callsite: ReferenceSite,
    scopes: ScopeResolutionIndexes,
  ) => ReceiverMemberResolution | undefined;

  /** Resolve an unqualified call before implicit-receiver owner pruning.
   * Undefined declines handling; every returned result is authoritative and
   * must not resume first-match or global-name fallback. */
  readonly resolveUnqualifiedCall?: (
    callsite: ReferenceSite,
    scopes: ScopeResolutionIndexes,
    model: SemanticModel,
  ) => UnqualifiedCallResolution | undefined;

  /** Check construction once the written type has been resolved. An empty list permits a provider to check an implicit constructor.
   * A rejection is authoritative. Undefined keeps the shared arity-based lookup. */
  readonly resolveConstructorCall?: (
    owner: SymbolDefinition,
    constructors: readonly SymbolDefinition[],
    site: ReferenceSite,
    scopes: ScopeResolutionIndexes,
    model: SemanticModel,
  ) => ReceiverMemberResolution | undefined;

  /** Interface members in this language have no runtime implementation of their own. */
  readonly interfaceMembersAreTypeOnly?: boolean;

  /** Find an implementation of an already selected compile-time signature.
   * This is override matching, not overload applicability at a runtime subtype.
   * Undefined means no matching implementation; unknown retains a boundary. */
  readonly resolveSelectedMethodImplementation?: (
    selected: SymbolDefinition,
    owner: SymbolDefinition,
    scopes: ScopeResolutionIndexes,
    model: SemanticModel,
  ) => ReceiverMemberResolution | undefined;

  /** Suppress all receiver dispatch when a captured type cannot prove its
   * runtime binding. Runs before compound and simple receiver lookup; the
   * caller records a receiver-unresolved outcome. */
  readonly suppressReceiverLookup?: (
    typeRef: TypeRef,
    context: {
      readonly site: ReferenceSite;
      readonly parsed: ParsedFile;
      readonly scopes: ScopeResolutionIndexes;
      readonly index: WorkspaceResolutionIndex;
    },
  ) => boolean;

  /**
   * True when a WRITE site is the language's module-export DECLARATION written
   * through a qualified receiver — CommonJS `module.exports.name = …` — rather
   * than a write to a member of some value.
   *
   * Instrumentation only. Consulted after the receiver-bound cases have all
   * failed to type the receiver, to keep the declaration out of the
   * `receiver-unresolved` drops: the receiver is the module's own export
   * object, not a value whose type was lost. It neither emits an edge nor marks
   * the site handled, so whatever the later passes do with the site is
   * unchanged. Omit to record every such site as a drop.
   */
  readonly isModuleExportAssignment?: (
    site: ReferenceSite,
    scopes: ScopeResolutionIndexes,
    parsed: ParsedFile,
  ) => boolean;

  /**
   * Enable the receiver-bound Case 0.5 fallback for explicit `this`
   * receivers (`this->m()` / `this.m()`) that resolves against the
   * enclosing class + MRO even when no explicit `this` typeBinding is
   * present in scope.
   *
   * Keep disabled for languages where the existing type-binding path
   * (Case 4) already handles `this` correctly and overload ambiguity
   * suppression must remain unchanged.
   */
  readonly resolveThisViaEnclosingClass?: boolean;

  /**
   * Opt a receiver type fact into subtype dispatch when Case 4 resolves the
   * receiver's declared class but finds no same-named member on that class or
   * its ancestors. The shared pass walks the concrete subtype closure and
   * emits up to the shared fan-out cap of unique, arity-compatible
   * implementations it can prove.
   *
   * This is deliberately a predicate rather than a language check in shared
   * ingestion. Dynamic languages can enable only type facts whose runtime
   * class may legally supply a member absent from the declared owner (Python's
   * synthesized instance-receiver binding, for example). A declined receiver
   * retains the existing owner/MRO behavior byte-for-byte.
   *
   * `callerIsStatic` is the existing graph-node fact for the callable that
   * contains the site. `receiverBindingIsStatic` is the corresponding fact
   * for the callable where the receiver TypeRef was declared. The latter is
   * load-bearing for closures that inherit an outer receiver binding. Either
   * is undefined when its callable cannot be resolved; providers using these
   * facts to distinguish dispatch kinds should fail closed. `memberName` and
   * `callArity` are the already-captured site facts; providers may return
   * `'suppress'` when those facts prove the language cannot safely infer a
   * subtype target but receiver-blind fallback would be wrong.
   *
   * When enabled, a no-target or overload-ambiguous result is a definitive
   * receiver-bound miss: the pass records a suppression and marks the site
   * handled so receiver-blind name fallback cannot mint a false exact edge.
   */
  readonly resolveMissingReceiverMembersFromSubtypes?: (
    typeRef: TypeRef,
    context: {
      readonly callerIsStatic: boolean | undefined;
      readonly receiverBindingIsStatic: boolean | undefined;
      readonly memberName: string;
      readonly callArity: number | undefined;
    },
  ) => boolean | 'suppress';

  /**
   * Optional language-specific compatibility check for each candidate found by
   * `resolveMissingReceiverMembersFromSubtypes`. It runs in addition to ordinary
   * arity filtering. `unknown` suppresses the whole inferred site rather than
   * publishing a partial subtype fan-out as complete.
   *
   * Python uses this with private capture-side-channel facts to prove that an
   * ordinary positional call fits a target's positional parameter capacity,
   * without adding argument-kind fields to the public `ReferenceSite` schema.
   */
  readonly missingReceiverSubtypeCandidateCompatibility?: (
    callsite: ReferenceSite,
    candidate: SymbolDefinition,
    context: { readonly callerFilePath: string },
  ) => ArityVerdict;

  /**
   * Optional hook for a language whose import statement makes a whole
   * namespace visible. Instead of one binding per importer and name, the
   * provider publishes each namespace ONCE in `namespaceFqnBindings` and lists
   * the namespaces an importing scope sees in `accessibleNamespacesByScope`
   * (with `namespaceLookupTiersByScope` for precedence), so the stored size
   * does not grow with importers times names.
   *
   * Runs immediately after finalize, before the first pass that reads a
   * binding (inheritance resolution), so every later lookup sees the imported
   * names. `populateNamespaceSiblings` runs too late for that: heritage edges
   * and the MRO already exist when it is called. Finalized `indexes.bindings`
   * stays immutable.
   */
  readonly populateImportNamespaces?: (
    parsedFiles: readonly ParsedFile[],
    indexes: ScopeResolutionIndexes,
  ) => void;

  /**
   * Optional post-finalize hook to complete provider-owned namespace and type
   * facts that need finalized lexical ownership. Runs after
   * `buildWorkspaceResolutionIndex` and before
   * `propagateImportedReturnTypes`.
   *
   * Use this for languages where a compiler-implicit visibility rule
   * makes names visible across files without a syntactic import —
   * for example a shared-namespace convention where types declared
   * in the same namespace see each other without a `using` / `import`
   * statement. The hook may also refine existing scope type bindings before
   * return propagation, such as distinguishing a qualified constructor from a
   * namespace factory. Add visible bindings through bindingAugmentations;
   * finalized indexes.bindings remains immutable.
   */
  readonly populateNamespaceSiblings?: (
    parsedFiles: readonly ParsedFile[],
    indexes: ScopeResolutionIndexes,
    ctx: {
      readonly fileContents: ReadonlyMap<string, string>;
      /** Pre-parsed tree-sitter trees keyed by file path. Same cache
       *  the orchestrator hands to `extractParsedFile`; passing it
       *  through here lets per-language hooks read the AST without
       *  triggering a second parse. Cache miss = the hook re-parses
       *  itself; the cache is opt-in for hooks that need AST-level
       *  facts beyond what `ParsedFile` exposes. */
      readonly treeCache?: { get(filePath: string): unknown };
      /** Opaque per-workspace value from `loadResolutionConfig` (same
       *  channel threaded into `resolveImportTarget`). Swift uses it to
       *  group same-module siblings by the SPM target subtree; languages
       *  that don't need per-workspace config ignore it. Optional so
       *  existing impls keep compiling. */
      readonly resolutionConfig?: unknown;
    },
  ) => void;

  /** Global token pattern for a provider-validated type expression. A match
   * spans a complete name, including qualifiers, so only free formals bind.
   * Decline when the argument or expression lacks stable declaration identity. */
  readonly qualifiedHeritageTypePattern?: (
    type: string,
    bindings: ReadonlyMap<string, string | null>,
    shadowed?: ReadonlySet<string>,
  ) => RegExp | undefined;

  /** This composite requires the provider’s canonical spelling for heritage comparison. */
  readonly needsHeritageTypeNormalization?: (type: string) => boolean;

  /** A composite method signature needs the names bound in its own declaration. */
  readonly needsScopedOverrideType?: (type: string) => boolean;
  /** Provider-recognized type operand sites when a composite also declares identifiers. */
  readonly heritageTypeOperands?: (
    type: string,
    bindings: ReadonlyMap<string, string | null>,
    shadowed?: ReadonlySet<string>,
  ) => Iterable<RegExpExecArray> | undefined;

  /** Specialize an outer nullable formal according to its declaration's constraints. */
  readonly specializeNullableHeritageFormal?: (
    owner: SymbolDefinition,
    formal: string,
    actual: string,
  ) => string | null;
  /** Canonical comparison spelling, or null when a declaration cannot establish its type identity. */
  readonly normalizeNullableHeritageSignature?: (
    type: string,
    declaration?: {
      scope: ScopeId;
      indexes: ScopeResolutionIndexes;
      /** Only for captured operands in a default that refers to earlier formals. */
      specializeDefault?: HeritageOperandResolver;
    },
  ) => string | null;

  /**
   * Optional fallback for an UNQUALIFIED inheritance base that the shared
   * chain (`resolveInheritanceBaseInScope`) could not bind. Consulted only by
   * the inheritance pre-pass, which runs before `populateNamespaceSiblings`:
   * a base visible solely through that implicit rule (`class C extends B`,
   * `B` declared in another file of the same namespace) otherwise reaches only
   * the workspace-unique simple-name fallback, which any other namespace
   * declaring a `B` defeats — no inheritance edge, so an empty MRO.
   *
   * The pre-pass skips the hook when the chain bound a base, when the base is
   * written qualified, or when the site holds an explicit name claim (an
   * import that shadows the implicit rule), so it can add an edge but never
   * retarget one. Answer with `resolveSameNamespaceInheritanceBase`
   * (`scope/walkers.ts`) given the provider's namespace fact, or `undefined`
   * to decline.
   */
  readonly resolveImplicitInheritanceBase?: (
    baseName: string,
    derivingClass: SymbolDefinition,
    scopes: ScopeResolutionIndexes,
    /** Written base evidence, including generic arity. Providers that require
     * this evidence must decline when a direct caller omits it. */
    site?: ReferenceSite,
  ) => SymbolDefinition | undefined;

  /**
   * Whether the compound-receiver resolver should walk up from a
   * class scope to ancestor (Module) scopes when looking up a
   * method's return-type typeBinding. Default `false`.
   *
   * Set `true` only when the provider stores method return-type
   * bindings on the enclosing Module scope rather than on the class
   * scope. Without this walk-up, chain resolution fails for methods
   * whose return types were hoisted to module scope.
   *
   * Providers that attach return-type bindings directly to the class
   * scope leave this undefined — enabling the walk-up for them would
   * add an unnecessary branch and risk picking up unrelated module-
   * level bindings.
   *
   * The hoisted bindings are keyed by bare member name, so on its own the
   * walk-up accepts whatever binding of that name it meets first — see
   * `hoistedTypeBindingsRequireOwner` for the guard.
   */
  readonly hoistTypeBindingsToModule?: boolean;

  /**
   * With `hoistTypeBindingsToModule`, accept a hoisted binding only when a
   * member of the asked-about class declared it. Default `false`.
   *
   * The Module scope holds one hoisted binding per member NAME, so with
   * `class A { getUser(): User }` and `class B { getUser(): Admin }` in one
   * file only B's survives, and the plain walk-up types `a.getUser()` as
   * `Admin`. It does the same with an imported top-level function of that
   * name, or for a class that has no such member at all. With this toggle,
   * authoritative owner-scoped method lookup first selects a unique member
   * and reads its exact declared return fact. When that fact is absent, a
   * hoisted binding counts only if its `bindingRange` encloses that member's
   * declaration. A known ambiguous or untyped member stops ancestor fallback.
   *
   * Where the provider emits exact declaration return facts, those facts recover
   * overwritten bindings for both A and B. A provider without them conservatively
   * declines the overwritten owner.
   * Multiple declarations sharing one graph ID remain ambiguous. Intermediate
   * hops decline inherited overloads without a proven zero-argument signature.
   * Exact-callee assignment replay can retain matching complete captured
   * parameter metadata, including variadic signatures. Reading a method
   * reference does not invoke its return type. Languages that rely on the plain
   * walk-up leave this off; its behaviour is unchanged.
   */
  readonly hoistedTypeBindingsRequireOwner?: boolean;

  /**
   * Strip ONE layer of type-preserving decoration off a declared type name,
   * or return `undefined` when there is nothing left to strip.
   *
   * Exists because a declared type is stored as written. Go's
   * `synthesizeGoReceiverBinding` keeps `typeNode.text`, so a pointer-receiver
   * method binds its receiver to the literal `*Host` — which matches no class
   * binding, so receiver-chain resolution declines at the base and every
   * `h.field.method()` in the dominant Go idiom loses its `CALLS` edge (#2766).
   * The stored binding is deliberately left decorated (`method-owners.ts`
   * consumes `*T` vs `T` to model Go's value and pointer method sets), so the
   * normalization belongs at LOOKUP, never as a rewrite of the binding.
   *
   * TYPE-PRESERVING ONLY. Pointer, reference, `const`, nullable, borrow,
   * deref-transparent smart pointer and sigil all leave the member set
   * unchanged. A CONTAINER — array, slice, map, `Option` — does not: stripping
   * one here would type `repos: Repo[]` as `Repo` and let `repos.find(x)` fold
   * to `Repo.find`, a confident wrong edge the ambiguity gate cannot catch
   * because `Repo` binds uniquely. Containers are unwrapped only by an index
   * step that consumed a subscript.
   *
   * Consulted ONLY after every undecorated lookup has failed, and only by
   * receiver-chain base and step resolution — the shared class lookup keeps
   * exact-name behaviour for its other ~two dozen callers, several of which are
   * shaped `findClassBindingInScope(...) ?? otherResolver(...)` and would have
   * their fallback suppressed by a global widening.
   *
   * Leave undefined for languages whose declared types carry no type-preserving
   * decoration. Measured: only Go needs it for a receiver base; Rust, C#, Swift,
   * TypeScript and C++ need it for field types.
   */
  readonly stripTypePreservingDecoration?: DecorationStripper;

  /**
   * The QUALIFIED spelling of a declared type whose qualifier capture-time
   * normalization dropped from `rawName` — `models.User` for a binding written
   * `*models.User` and stored as `User` — or `undefined` when the written type
   * names no namespace, or `rawName` still carries it.
   *
   * Exists because a bare `rawName` cannot tell two namespaces' same-named
   * types apart. Its lookup has no qualifier to follow, so a type imported
   * through a namespace binds only by the workspace-wide unique-name fallback,
   * which answers only while the name is unique: once a second package declares
   * a `User`, every receiver typed `models.User` loses its edges, and a package
   * declaring its own `User` binds `models.User` to THAT one through the scope
   * chain. The written spelling (`TypeRef.declaredSpelling`) still has the
   * qualifier; this hook reduces it the way `rawName` was reduced, minus the cut.
   *
   * Receiver typing tries the returned spelling FIRST, through exact workspace
   * qualified bindings or the namespace branch of `findClassBindingInScope` —
   * namespace candidates only come from the files the
   * qualifier's import resolves to, filtered by `isNamespaceMemberVisible` —
   * with the unique-name fallback switched off for that attempt, so a hit is a
   * namespace decision and never a name guess. A miss (an unresolved import,
   * no such type, two of them) is final: the bare `rawName` must not bind a type
   * from another package. Bare lookup remains available when this hook returns
   * no qualified spelling.
   *
   * A string names a file-level import and lookup starts at the enclosing module.
   * This lets a parameter such as `vault *vault.Vault` share the import's name.
   * A provider that binds imports lexically can return the scope that owns the
   * visible namespace along with its spelling.
   *
   * The binding itself is deliberately NOT rewritten to keep the qualifier:
   * `rawName` has many readers, and the compound resolver reads a dotted one as
   * a `value.member` alias path. Only receiver typing needs the distinction.
   *
   * Return a module-visible class spelling (no decoration or type arguments).
   * Providers may also expand a namespace alias using the binding's declaration
   * scope and the supplied indexes. Leave undefined when no expansion is needed.
   * Return null to refuse the written qualified lookup and its fallback.
   */
  readonly qualifiedTypeLookupSpelling?: (
    typeRef: TypeRef,
    scopes?: ScopeResolutionIndexes,
  ) => string | { readonly spelling: string; readonly scope: ScopeId } | null | undefined;

  /**
   * Whether the compound-receiver resolver should strip C-style cast
   * expressions from receiver-position text before resolving it —
   * `((Target)((Object)expr)).method()` peels to receiver `expr` with
   * cast type `Target`, and the outermost captured cast type wins as
   * the receiver's class. Default `false`.
   *
   * Java opts in: decompiler output is dense with cast-wrapped
   * receivers, and Java's `(Type) expr` cast syntax makes the paren
   * group textually classifiable. Keep disabled elsewhere:
   * `(...)`-prefixed receiver text is ambiguous across languages
   * (grouping, tuples, IIFEs, C-style declarations), so treating it
   * as a cast would fabricate receiver types — non-opting languages
   * must see receiver text completely untouched.
   *
   * Classifier grammar (exact): a peeled paren group whose content is
   * a simple identifier (`/^[a-zA-Z_]\w*$/`) is captured as the cast
   * type; content matching `Ident(.Ident)*(<...>)?([])*` — dotted,
   * generic, and/or array shapes — is recognized as a cast whose
   * target type cannot be looked up, and the resolver resolves
   * NOTHING for that receiver (never the pre-cast expression's own
   * declared type). Any other paren-group content is not a cast and
   * the text falls through to the normal resolver.
   *
   * A second opting language must extend the classifier grammar or
   * convert this toggle into a per-language classifier hook (the
   * `elementTypeOf` pattern) — do not flip this flag for
   * another language as-is.
   *
   * Known non-goal: the compound-receiver options built from this
   * toggle also feed Case 3b (chain-typeBinding rawNames — declared
   * types / member paths, never cast RHS for Java) and Case 4's
   * compound fallback (`receiverName`, paren-free because Case 0
   * intercepts receivers containing `(` or `.` first), so the
   * stripper is structurally inert on those inputs.
   */
  readonly stripReceiverCastExpressions?: boolean;

  /**
   * Optional: with `stripReceiverCastExpressions`, the cast is a static type assertion
   * (TypeScript `x as T`): the target is looked up in the type namespace, a receiver
   * known to be constructed as `A` stays `A`, and a target that names no class
   * resolves nothing, rather than the operand's own declared type. So does a field or
   * call-chain operand whose own class differs from the target. A recognized but
   * unsupported outer cast target stays unresolved regardless. Default `false`.
   */
  readonly castsAreTypeAssertions?: boolean;

  /**
   * Optional: detect structural (duck-typing) interface implementations.
   * Languages like Go use structural typing — a struct satisfies an
   * interface if its method set is a superset, without an explicit
   * `implements` keyword. Runs after finalize, before resolution passes.
   * Returns: Map<interface_DefId, StructuralImplementor[]>, where each entry
   * names the implementing type AND the form in which it implements.
   *
   * `receiverForm` is not a confidence signal — it is the language's own
   * distinction. In Go the method set of `T` and of `*T` differ (a
   * pointer-receiver method belongs only to `*T`), so `receiverForm: 'pointer'`
   * means the VALUE type does not implement the interface and only `*T` does.
   * `'value'` means both do. Consumers that only want blast radius can ignore
   * it; consumers reasoning about assignability must not.
   *
   * Default: undefined (no structural interface detection).
   */
  readonly detectInterfaceImplementations?: (
    parsedFiles: readonly ParsedFile[],
    indexes: ScopeResolutionIndexes,
    model: SemanticModel,
  ) => StructuralImplementationResult;

  /**
   * Optional: mirror typeBindings from namespace-import target modules
   * into the importer's module scope. Languages like Go use namespace
   * imports (`import "pkg"`) and need the target package's exported
   * typeBindings visible in the importer's scope chain for cross-package
   * return-type resolution (e.g. `x := pkg.NewUser(); x.Save()` needs
   * `NewUser → User` mirrored from the target package). Runs after
   * `populateNamespaceSiblings` and before `propagateImportedReturnTypes`
   * so the SCC-ordered pass sees the mirrored bindings.
   *
   * `resolutionConfig` is the opaque per-workspace value returned by
   * `loadResolutionConfig` (same channel threaded into `resolveImportTarget`).
   * Swift uses it to group same-module sibling files by the SPM target
   * subtree; languages that don't need per-workspace config ignore the
   * trailing parameter (it is optional so existing impls keep compiling).
   *
   * Default: undefined (no namespace typeBinding mirroring).
   */
  readonly mirrorNamespaceTypeBindings?: (
    parsedFiles: readonly ParsedFile[],
    indexes: ScopeResolutionIndexes,
    workspaceIndex: import('../../scope-resolution/workspace-index.js').WorkspaceResolutionIndex,
    resolutionConfig?: unknown,
  ) => void;

  /**
   * Optional: bind for-range loop variables to their element/value types.
   * Languages like Go need to resolve `for _, v := range m` where `m` is
   * `map[K]V` — the variable `v` should bind to `V`. Runs after finalize,
   * before resolution passes. Mutates scope typeBindings via the Map cast
   * convention (see Invariant I8).
   * Default: undefined (no range variable binding).
   */
  readonly populateRangeBindings?: (
    parsedFiles: readonly ParsedFile[],
    indexes: ScopeResolutionIndexes,
    ctx: {
      /** Read-only member lookup for a range expression whose type depends on overload selection. */
      readonly model?: SemanticModel;
      readonly fileContents: ReadonlyMap<string, string>;
      readonly treeCache?: { get(filePath: string): unknown };
    },
  ) => void;

  /**
   * Optional hook to expand the set of file paths handed to the scope-
   * resolution run for this language.
   *
   * Called first for the language's primary files, then for each batch of
   * newly discovered paths until all reachable files have been expanded:
   *   - `primaryFilePaths`      — the paths to expand in this batch.
   *   - `preExtractedByPath`    — stored ParsedFiles for this batch.
   *   - `entryFileContents`     — batch source selected by the resolver's
   *                               `postExtractSourceTextPolicy`.
   *   - `allScannedPaths`       — complete set of paths in the repository.
   *   - `resolutionConfig`      — language-specific config (tsconfig paths, …).
   *
   * Return the paths to include. The orchestrator retains previously
   * discovered paths and loads each new path's inputs before the next call.
   *
   * Vue uses this hook to collect the transitive TS/JS import closure of
   * every `.vue` file so that cross-file imports (`import { fn } from './api'`)
   * resolve correctly within a single Vue scope-resolution pass.
   *
   * This hook keeps language-specific scope-context policy inside the language
   * module, preventing shared pipeline code (`phase.ts`) from naming individual
   * languages.
   *
   * Default: undefined (use only `primaryFilePaths`).
   */
  readonly collectScopeContextPaths?: (options: {
    readonly primaryFilePaths: readonly string[];
    readonly preExtractedByPath: ReadonlyMap<string, import('gitnexus-shared').ParsedFile>;
    readonly entryFileContents: ReadonlyMap<string, string>;
    readonly allScannedPaths: ReadonlySet<string>;
    readonly resolutionConfig: unknown;
  }) => Set<string>;

  /**
   * Read facts from additional scanned files without adding their declarations
   * to this resolver's scope. Cached inputs take precedence, in store order.
   * Keep the latest facts for each path. Uncached source is read in batches.
   */
  readonly inspectProjectFiles?: (options: {
    readonly primaryFilePaths: readonly string[];
    readonly preExtractedByPath: ReadonlyMap<string, ParsedFile>;
    readonly allScannedPaths: ReadonlySet<string>;
    readonly resolutionConfig: unknown;
  }) =>
    | {
        readonly paths: readonly string[];
        visit(filePath: string, parsed?: ParsedFile, source?: string): void;
      }
    | undefined;

  /**
   * Optional post-resolution hook for emitting language-specific graph edges
   * that cannot be derived from scope captures or import resolution alone.
   *
   * Runs AFTER all standard edge-emission passes (receiver-bound CALLS,
   * free-call fallback, references-via-lookup, and import edges). Receives
   * the fully-resolved graph, all ParsedFiles, the node lookup, the finalized
   * scope indexes, and the raw file-content map.
   *
   * Vue uses this hook to emit:
   *   - `CALLS` (`vue-template-component`) for PascalCase component elements
   *   - `BINDS_EVENT_HANDLER` for `@event="handler"` on component elements
   *   - `EMITS_EVENT` for `emit('eventName', …)` calls in script blocks
   *   - `ACCESSES` (`vue-template-attribute`) for `:prop="var"` bindings
   *
   * Unlike `emitImplicitImportEdges` and `emitHeritageEdges` (which run
   * before MRO construction), this hook runs last, after the full graph is
   * populated, so it can safely query node existence and resolved import
   * targets via `indexes.imports`.
   *
   * Default: undefined (no supplementary edges needed).
   */
  readonly emitPostResolutionEdges?: (
    graph: KnowledgeGraph,
    parsedFiles: readonly ParsedFile[],
    nodeLookup: GraphNodeLookup,
    indexes: ScopeResolutionIndexes,
    ctx: {
      readonly fileContents: ReadonlyMap<string, string>;
      readonly resolutionConfig?: unknown;
      /** Record source calls recognized by the provider but absent from ordinary lookup. */
      readonly recordResolutionOutcome?: ResolutionOutcomeRecorder;
      /** Observe the source declaration at the provider's actual decision,
       * before runtime target expansion or graph edge deduplication. */
      readonly recordSourceBinding?: SourceBindingRecorder;
      /** Final declaration selection for the source sites this provider requested. */
      readonly sourceBindings?: ReadonlyMap<ReferenceSite, SourceBindingResolution>;
    },
  ) => void;

  /** Select exact references whose binding is needed even when graph edges are streamed. */
  readonly postResolutionBindingSites?: (files: readonly ParsedFile[]) => Iterable<ReferenceSite>;

  /** Bind property calls to supplied values before generic registrations.
   * A private registration still records its value read. */
  readonly resolveBoundPropertyCalls?: (
    files: readonly ParsedFile[],
    indexes: ScopeResolutionIndexes,
    sourceBindings?: ReadonlyMap<ReferenceSite, SourceBindingResolution>,
  ) =>
    | {
        readonly calls: ReadonlyMap<ReferenceSite, ReadonlyMap<string, SymbolDefinition>>;
        readonly privateRegistrations: ReadonlyMap<ReferenceSite, { name: string }>;
        /** Reuse candidates already selected by the registration pass. */
        readonly register: (
          filePath: string,
          site: ReferenceSite,
          candidates: readonly Pick<BindingRef, 'def'>[],
        ) => void;
      }
    | undefined;

  /**
   * Optional post-resolution pass: emit CALLS edges for member-call sites
   * whose receiver cannot be typed by the scope chain (no `TypeRef`).
   * Dynamically-typed languages with untyped/`mixed`/`Any` parameters use
   * this hook to recover the call edge via workspace-wide method-name
   * lookup, mirroring what their legacy resolvers did.
   *
   * Runs AFTER `emitReceiverBoundCalls` and BEFORE `emitFreeCallFallback`.
   * Implementations MUST:
   *   - Skip sites already in `handledSites` (Invariant I2).
   *   - Add resolved site keys to `handledSites` before returning.
   *   - Stay narrow: a unique workspace-wide match is the safe baseline.
   *     Multi-candidate fallbacks should narrow by arity / argument types
   *     before emitting to keep false-positive rate bounded.
   *
   * Returns the number of edges emitted (for telemetry).
   *
   * Default: undefined (no unresolved-receiver fallback).
   */
  readonly emitUnresolvedReceiverEdges?: (
    graph: KnowledgeGraph,
    scopes: ScopeResolutionIndexes,
    parsedFiles: readonly ParsedFile[],
    nodeLookup: GraphNodeLookup,
    handledSites: Set<string>,
    model: SemanticModel,
  ) => number;
}
