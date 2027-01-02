/**
 * Repo metadata primitives — the bottom layer of `storage/`.
 *
 * Holds the on-disk shape of a GitNexus index's metadata file
 * (`.gitnexus/gitnexus.json`, plus its legacy `meta.json` mirror) and the
 * read-side helpers that locate and parse it. Nothing here writes. Path
 * lookup may consult configured or registered storage via `resolveStoragePath`;
 * registry mutation stays in `repo-manager.ts`.
 *
 * Why it is its own module: `repo-manager.ts` owns the registry and the write
 * side, and `branch-index.ts` (#2106) owns the multi-branch slug/placement
 * logic — but `resolveBranchPlacement` has to READ the flat slot's metadata to
 * decide who owns it. That made `branch-index` import values back out of
 * `repo-manager`, which imports values out of `branch-index`: a genuine
 * two-way runtime cycle that was only ESM-safe because neither side touched the
 * other at module-evaluation time. Rather than keep relying on that timing,
 * the shared read primitives moved DOWN here, where both layers can import them
 * and neither imports the other back.
 *
 * Import filenames and schema versions directly from `storage-constants.ts`.
 *
 * Imports `node:fs`/`node:path` and a few type-only summary shapes. Keep it that way: a
 * value import here would land in every consumer of `storage/`.
 */

import fs from 'fs/promises';
import path from 'path';
import type { UnresolvedReceiverSummary } from '../core/ingestion/scope-resolution/unresolved-receivers.js';
import type { CompetingBindingDropSummary } from '../core/ingestion/scope-resolution/competing-binding-drops.js';
import type { UnresolvedOverloadSummary } from '../core/ingestion/scope-resolution/unresolved-overloads.js';
import type { NameFallbackSummary } from '../core/ingestion/scope-resolution/name-fallback-summary.js';
import type { UndecidedSatisfactionSummary } from '../core/ingestion/scope-resolution/undecided-satisfaction.js';
import type { ProcessDetectionCoverage } from '../core/ingestion/process-detection-budget.js';
import { resolveStoragePath } from './storage-resolver.js';
import type { ScopeExtractionFailureSummary } from '../core/ingestion/scope-resolution/scope-extraction-failures.js';
import type { StoredRebuildReason } from '../core/rebuild-reasons.js';
import { INDEX_METADATA_FILE, LEGACY_METADATA_FILE } from './storage-constants.js';

/** How much source text an index is allowed to persist. */
export type ContentRetention = 'full' | 'symbol' | 'none';
export type FtsProfile = 'full' | 'symbol-no-file-content' | 'name-only';

/** Exact staged generation whose completed embedding groups can survive a retry. */
export interface EmbeddingRecoveryReference {
  /** A run-minted basename within this metadata file's index slot. */
  stagingFile: string;
  schemaFingerprint: string;
  /** Active-window and inherited incomplete groups: never reusable until completed. */
  unsafeNodeIds: string[];
}

/**
 * Versioned receipt for the analyzer process that produced an index.
 *
 * Paths identify the resolved runtime and invoked GitNexus entry artifact on
 * this machine. The entry artifact is diagnostic (CLI and server-worker entry
 * files differ); semantic freshness compares the runtime/build/dependency
 * fields. SHA-256 digests make the receipt independently reproducible:
 * `invokedArtifact.digest` covers the entry file, `build.digest` covers the
 * complete source or distribution tree, and `dependencyRuntime.digest` covers
 * the applicable lockfile, resolved runtime package metadata, and every
 * content-addressed package payload (including JS/JSON/native/Wasm inputs)
 * using the canonicalizations defined in `core/analyzer-identity.ts`.
 */
export interface AnalyzerRunnerIdentity {
  schemaVersion: 4;
  runtime: {
    executablePath: string;
    version: string;
    platform: string;
    architecture: string;
    modulesAbi: string;
    libc: string;
  };
  cliVersion: string;
  invokedArtifact: {
    path: string;
    digest: string;
  };
  build: {
    kind: 'source' | 'distribution';
    rootPath: string;
    canonicalization: 'gitnexus-analyzer-build-v2';
    digest: string;
  };
  dependencyRuntime: {
    manifestPath: string;
    lockfilePath: string | null;
    canonicalization: 'gitnexus-analyzer-dependency-runtime-v4';
    packageCount: number;
    artifactCount: number;
    digest: string;
  };
}

/**
 * Hand-mirrored `FtsSkipReason` from core/search/fts-policy.ts so storage
 * takes no core import. Change both declarations together.
 */
export type PersistedFtsSkipReason =
  | 'extension-unavailable'
  | 'build-failed'
  | 'disabled-by-flag'
  | 'disabled-by-env'
  | 'native-abort'
  | 'tuple-missing';

export interface RepoMeta {
  /** Physical compaction baseline; each repository/branch advances independently. */
  graphCompaction?: import('../core/incremental/compaction-policy.js').GraphCompactionState;
  relationshipIntegrity?: import('../core/graph/relationship-integrity.js').RelationshipIntegrityReceipt;
  repoPath: string;
  /** Complete index directory selected for this successful analysis. */
  storagePath?: string;
  /**
   * The graph this slot reads: an owned private generation basename, or an
   * absolute shared commit graph under the same store (#3352). Resolved and
   * validated by `resolveGraphPath`. Absent means legacy `<storagePath>/lbug`.
   */
  graphPath?: string;
  /** A verified logical generation, published independently of optional vectors.
   * Private incremental writes invalidate this receipt before mutating its file. */
  graphGeneration?: {
    version: 1;
    id: string;
    /** Digest of covered content, including uncommitted source changes. */
    coveredContent: string;
  };
  /** Published atomically with a graph awaiting separately scheduled vectors. */
  embeddingDeferred?: true;
  embeddingSkipped?: { reason: 'node-limit'; nodeCount: number; nodeLimit: number };
  /** Expected vector space while a deferred generation awaits publication. */
  deferredVectorIdentity?: string;
  /** Private worker only: compatible completed groups from an interrupted online store. */
  snapshotReuse?: { artifactIdentity: string } & ({ spaceKey: string } | { jobIdentity: string });
  /** Checkout-owned durable work. Progress lives in its bounded journal. */
  embeddingJob?: {
    version: 1;
    identity: string;
    graphGeneration: string;
    /** Mutable artifact ownership is separate from this graph-bound job. */
    artifactIdentity?: string;
    spaceKey?: string;
  };
  /** Direct receipt for a retained legacy source; missing historical fields
   * remain unknown. The source is immutable and separate from graphPath. */
  legacyVectorSource?: string;
  /** Published only after complete coverage, native durability and index validation. */
  vectorGeneration?: {
    version: 1;
    identity: string;
    /** Absent in older separate stores, whose artifact identity equaled the job. */
    artifactIdentity?: string;
    graphGeneration: string;
    /** Explicit permission to serve this completed historical artifact against
     * a newer graph. graphGeneration remains its original coverage receipt. */
    preservedForGraph?: string;
    vectorIdentity: string;
    inputIdentity: string;
    dimensions: number;
    nodes: number;
    chunks: number;
    /** Deterministic input failures exhausted three attempts in this job. */
    excludedNodes?: number;
    exclusionReason?: 'input-rejected';
    indexKind: 'hnsw' | 'exact';
  };
  lastCommit: string;
  indexedAt: string;
  /**
   * Every File content in the graph was read after this time (#2707). Set when
   * a run begins; an incremental run keeps the previous value, since its
   * unchanged files were read by an earlier run.
   */
  fileContentReadAfter?: string;
  /** Missing on legacy metadata means the upstream-compatible `full` profile. */
  contentRetention?: ContentRetention;
  contentRetentionSchemaVersion?: number;
  ftsProfile?: FtsProfile;
  /**
   * Runtime enrichment mode plus redacted scan exclusions. Payload data and
   * absolute/external paths are deliberately excluded from metadata.
   */
  springActuator?: {
    enabled: boolean;
    /**
     * Normalized repo-relative inputs that must remain excluded from all future
     * source scans. The list is empty when every configured input was external.
     */
    repoRelativeInputs: string[];
  };
  /**
   * Whether the index was built with AsyncAPI document reading enabled.
   *
   * Only the FLAG is recorded, unlike `springActuator` above, because the two
   * options need different things from this field. Actuator inputs are retained
   * so future scans keep excluding them; documents are deliberately NOT
   * excluded from scanning — a committed one wants its real `File` node — so
   * there is nothing to retain, and recording the configured path would put an
   * operator's absolute directory layout into index metadata for no consumer.
   *
   * The flag alone is what the disable transition needs: without it, dropping
   * the option leaves document-derived destinations in an index with nothing
   * able to notice they should go.
   */
  asyncApiSpec?: {
    enabled: boolean;
  };
  /**
   * Analyzer/runtime receipt for the successful run represented by this
   * metadata. Optional so indexes written by older GitNexus releases remain
   * readable; a missing value means provenance is unknown, never that it
   * matches the currently invoked analyzer.
   */
  runnerIdentity?: AnalyzerRunnerIdentity;
  /** Parser artifacts and extraction options that produced the successful graph.
   * Missing provenance never authorizes reuse. FTS-only repair preserves it.
   */
  parseCacheIdentity?: {
    base: string;
    pdg?: { identity: string; maxFunctionLines: number };
  };
  /**
   * Canonical `origin` remote URL captured at index time. Used to
   * fingerprint the same logical repo across multiple on-disk clones
   * (worktrees, agent workspaces, "clean clone for indexing"). When
   * absent (no remote configured, git unavailable, etc.) the repo is
   * treated as path-only and sibling-clone detection is skipped.
   */
  remoteUrl?: string;
  stats?: {
    files?: number;
    nodes?: number;
    edges?: number;
    communities?: number;
    processes?: number;
    embeddings?: number;
  };
  /**
   * Capability stamps for what THIS analyze run actually produced (mirrors
   * the meta literal in run-analyze.ts — typed here so the stamp site is
   * compile-checked; tri-review 4669518496 P1/U3: `vectorSearch.status`
   * must never claim 'vector-index' unless the run verified or recreated
   * the HNSW index). `fts.status` gained its first programmatic reader in
   * #2767: `LocalBackend.ensureInitialized()` compares it against the
   * warm connection pool's last-observed value as the dedicated signal
   * that `--repair-fts` changed FTS availability (`doctor` still prints
   * platform-derived capabilities separately; `graph`/`vectorSearch` remain
   * forensic-only). The status unions mirror `CapabilityStatus` /
   * `SemanticSearchMode` in core/platform/capabilities.ts; inlined so storage/
   * takes no core/ import for a pair of string unions, at the cost of keeping
   * the two in sync by hand.
   */
  capabilities?: {
    graph: { provider: string; status: 'available' | 'degraded' | 'unavailable' };
    fts: {
      provider: string;
      status: 'available' | 'degraded' | 'unavailable';
      /**
       * Why THIS run ended up without search indexes, when `status` is
       * `'unavailable'` (#2841). Mirrors `AnalysisResult.ftsSkipReason` in
       * core/run-analyze.ts — the same discriminator that surface already
       * reports to the CLI, persisted rather than re-derived because the two
       * causes need distinct diagnostics and recovery handling:
       *
       *  - `extension-unavailable` — the FTS extension could not load. Healable
       *    from outside the repo (install it), then rebuild with --repair-fts.
       *  - `build-failed` — the extension loaded fine and the index BUILD
       *    failed (e.g. one un-tokenizable pre-existing row, #2544/#2546).
       *    Deterministic: the same probe would "heal" it into a full
       *    re-analysis that degrades identically and restamps, forever. Only
       *    `--repair-fts` or a content change addresses it.
       *  - `disabled-by-flag` / `disabled-by-env` — deliberate opt-out.
       *    A later analyze without the opt-out rebuilds FTS at the same commit.
       *  - `native-abort` — inferred on the next run from an FTS-phase dirty
       *    flag after the previous process died in the native FTS build.
       *  - `tuple-missing` — no packaged artifact for this platform tuple.
       *    The tuple itself is not persisted (closed enum; live messages name it).
       *
       * Collapsing both into `status: 'unavailable'` is exactly what made that
       * loop reachable. ABSENT on indexes written before #2841 and on the
       * `--repair-fts` stamp (which writes `status: 'available'`); `undefined`
       * therefore reads as "cause unknown" and keeps the pre-#2841 behaviour.
       * No schema version: meta reads are unchecked casts. An older binary
       * still sees the raw JSON string for an unknown member; it does not
       * drop the field to `undefined` at parse time.
       */
      skipReason?: PersistedFtsSkipReason;
      /**
       * Write plan of the analyze that aborted, persisted with
       * `skipReason: 'native-abort'` so readers can refuse a leftover live
       * WAL after recovery clears `incrementalInProgress`. Staging persist
       * also writes `native-abort` and must keep its live WAL. Absent on
       * older indexes and on non-abort skips.
       */
      writePlan?: 'in-place' | 'staging';
    };
    vectorSearch: {
      provider: string;
      status: 'vector-index' | 'exact-scan' | 'unavailable';
      exactScanLimit: number;
      reason?: string;
      /** Native availability and coverage of the current selection differ. */
      coverage?: 'current' | 'preserved' | 'unknown';
      sourceGraphGeneration?: string;
    };
  };
  /**
   * Digest of the graph DDL this index's tables were actually created from
   * (`SCHEMA_FINGERPRINT`, core/lbug/schema.ts). On mismatch, runFullAnalysis
   * warns and forces a full rebuild, which wipes and recreates the database so
   * the tables are built from the current DDL (#2798).
   *
   * This REPLACED `schemaVersion`, a hand-incremented integer that had to
   * predict the same fact and could not: it collided with `main` eight times,
   * twice exactly, and an exact clash passed the `===` gate silently. The
   * digest is derived, so it cannot collide by accident at this scale (48
   * bits; see SCHEMA_FINGERPRINT) — two builds agree exactly when their DDL
   * agrees.
   *
   * ABSENT ≡ mismatch, deliberately. That is the backward-compatibility path:
   * every index built by an older GitNexus carries no fingerprint, gets the
   * warning, and is rebuilt once against the current schema. Grandfathering
   * absence would instead stamp a fresh fingerprint onto a database whose DDL
   * was never verified.
   *
   * Stamped only for git repos — non-git repos never take the incremental path.
   * Declared as a plain string rather than importing the constant: that would
   * be a RUNTIME value import of core/lbug/schema.ts, pulling the whole DDL and
   * its `gitnexus-shared` module graph into every storage/ consumer.
   */
  schemaFingerprint?: string;
  /**
   * Exact versions of independently-gated analysis capabilities produced by
   * the successful run. Unlike schemaFingerprint, these may apply only to repos
   * containing relevant source files.
   */
  analysisFeatures?: Record<string, number>;
  /**
   * Canonical registered-prefix list used to resolve vendor Spring mapping
   * annotations. A changed value invalidates persisted JVM Route evidence.
   */
  springVendorPrefixes?: string;
  /**
   * Canonical declared route aliases + handler wrappers (`goRouterAliases`,
   * `goHandlerWrappers`). A changed value invalidates persisted Route evidence.
   */
  routeHookConfig?: string;
  /**
   * The resolved GITNEXUS_FTS_CJK_SEGMENTATION mode ('none' | 'bigram') the
   * existing index's content/description columns were last written under
   * (#2331/#2339). On mismatch with the live process's resolved mode,
   * runFullAnalysis forces a full rebuild so indexed text and query-time
   * segmentation never diverge. Always stamped (never omitted), unlike
   * `pdg` below — the default 'none' is itself a meaningful value to
   * compare, not an absence.
   */
  cjkSegmentation?: string;
  /**
   * The `FLOAT[N]` width this index's `CodeEmbedding` vector column was
   * actually created at — `EMBEDDING_DIMS` (core/lbug/schema.ts), resolved from
   * `GITNEXUS_EMBEDDING_DIMS` at module load (#2798). On mismatch with the live
   * process's width, runFullAnalysis forces a full rebuild, which wipes the
   * database and recreates the table at the new width; an incremental run never
   * revisits a column's type, so nothing else can.
   *
   * Sits beside `schemaFingerprint` rather than inside it on purpose: the
   * fingerprint is a digest of CODE, and this width comes from the
   * ENVIRONMENT, so folding it in would make the same build disagree with
   * itself across two runs and thrash rebuilds.
   *
   * ABSENT means an index written before this field existed — NOT a mismatch,
   * unlike `schemaFingerprint` above. Absence says nothing about the width
   * (that run used whatever its env resolved, almost always the 384 default,
   * and the table it wrote agreed with it), and every such index also predates
   * `schemaFingerprint`, so the guard above already rebuilds it once and this
   * stamp lands then. See `embeddingDimsMismatch` for the full argument.
   *
   * Always stamped, like `cjkSegmentation` and unlike `schemaFingerprint`: the
   * column is created for every index, git or not, so there is no case where
   * omitting it is correct — which keeps absence meaning exactly one thing.
   * A plain number rather than an import of the constant, for the same reason
   * `schemaFingerprint` is a plain string: storage/ takes no runtime import of
   * core/lbug/schema.ts.
   */
  embeddingDims?: number;
  /** Effective per-key property-dispatch budget for the published graph (#3924).
   * null or absent means unlimited; a changed value forces graph reconciliation.
   */
  propertyDispatchBudget?: number | null;
  /**
   * Embedding identity digests stamped by an analyze whose embeddings were
   * produced by the inline pipeline (which has no publication step, so no
   * `vectorGeneration` receipt exists for its rows). The digests are the
   * `embeddingVectorIdentity` / `embeddingInputIdentity` recipes — the same
   * values a published run records inside `vectorGeneration` — and they are
   * the provenance the cross-branch embedding cache (#3631) checks before
   * copying this slot's rows into a sibling branch's index: a sibling is
   * reusable only when BOTH digests match the consuming run.
   *
   * ABSENT means the slot's embeddings were not produced (or not recorded)
   * by such a run — absence is not evidence of incompatibility, it is no
   * evidence at all, so the sibling cache skips the slot. Stamped only when
   * the inline pipeline actually ran; cleared by `--drop-embeddings`.
   * Plain strings, like `schemaFingerprint`: storage/ takes no runtime
   * import of the identity helpers in core/embeddings/.
   */
  embeddingIdentity?: {
    vectorIdentity: string;
    inputIdentity: string;
  };
  /**
   * Member names whose call sites were DROPPED because the receiver's type
   * could not be established (#2744, the second half of #2708). Read by
   * `impact()` / `context()` to report a result as `epistemic: 'lower-bound'`
   * instead of `'exact'` when the queried symbol's name appears here.
   *
   * Keyed by member name, not by target symbol, on purpose: a dropped site's
   * callee is unknown by definition, so the drop cannot be attributed to any
   * target. Absent when a run dropped nothing, which is the common case and
   * keeps `epistemic` exact for cleanly-resolving repos.
   *
   * The persisted shape IS `UnresolvedReceiverSummary` — referenced, not
   * re-declared. The writer stores the whole summary, so a structural mirror
   * here silently drops any field added on the producing side (a reader then
   * sees `undefined` for keys that are present on disk). Type-only import, so
   * this adds no runtime dependency from storage/ on core/.
   */
  unresolvedReceiverMembers?: UnresolvedReceiverSummary;
  /**
   * Names whose free calls were DROPPED because the name's bindings compete
   * (e.g. an import with a `try/except ImportError` fallback) and the provider
   * declined to pick one. The missing edge is intended; this record is what
   * lets `impact()` / `context()` report `epistemic: 'lower-bound'` instead of
   * an exact zero when the queried symbol's name — or, for an upstream
   * `impact()` walk, the name of any node whose callers it expanded — appears
   * here.
   *
   * Keyed by name for the same reason as `unresolvedReceiverMembers`, and kept
   * separate from it because the cause, and so the note, differs. It also
   * counts the drops outside test files on their own, which `impact()` reads
   * unless `includeTests` is set. Every run writes it: a complete empty
   * summary certifies that nothing was dropped, while absence (an older
   * index), invalid metadata, or `complete: false` reads as unverified.
   * Type-only import, as above.
   */
  competingBindingDrops?: CompetingBindingDropSummary;
  /**
   * Final unresolved overload/implementation call sites, attributed by public
   * candidate, caller and declaring-owner identity. A complete empty summary
   * certifies measured-clean coverage; absence or invalid metadata is unverified.
   */
  unresolvedOverloads?: UnresolvedOverloadSummary;
  /**
   * Files omitted from scope-resolution because their provider capture or
   * extraction step threw. The rest of each file may still be present in the
   * graph, so this is an index-completeness signal rather than a parse failure.
   * Absent means the successful run recorded no such omission; older indexes
   * also read as absent until re-analyzed.
   */
  scopeExtractionFailures?: ScopeExtractionFailureSummary;
  /**
   * Completeness receipt for scope extraction in the successful run represented
   * by this metadata. A missing or different value means completeness is
   * unknown (legacy, malformed, or unreadable metadata), not that zero files
   * were omitted.
   */
  scopeExtractionReceipt?: 1;
  /**
   * Interfaces whose structural-satisfaction check this run could not COMPLETE
   * (#2873) — not interfaces found to have no implementors.
   *
   * Read by `impact()` to report `epistemic: 'lower-bound'` instead of
   * `'exact'` when a walk crosses one of these interfaces. Without it, an
   * interface whose implementors were never decided is byte-identical to one
   * that genuinely has none: both are zero IMPLEMENTS edges, and only the
   * second is an answer.
   *
   * Absent when a run decided everything it looked at, which is the common case
   * and keeps `epistemic` exact for cleanly-resolving repos. Absence is NOT the
   * same as a zeroed record — an index written before this field existed also
   * reads as absent, and both correctly mean "no hedge available from here".
   */
  undecidedInterfaceSatisfaction?: UndecidedSatisfactionSummary;
  /**
   * Census of name-guessed call sites before edge coalescing, the impossible
   * candidates the run refused, and the ambiguous
   * `export *` names it declined to publish. Absent on indexes built before the
   * census existed. The legacy key does not imply final edge counts: a precise
   * site may prove a dependency shared with a guessed site.
   * See `scope-resolution/name-fallback-summary.ts`.
   */
  nameFallbackEdges?: NameFallbackSummary;
  /**
   * SHA-256 of every file's content at the time of the last successful
   * indexing run. The next run computes current hashes and diffs against
   * this map to determine which files' DB rows must be replaced.
   * Map keys are repo-relative paths.
   */
  fileHashes?: Record<string, string>;
  /** Provider parse tags used by the last published graph, independent of source hashes. */
  fileParseContexts?: Record<string, string>;
  /** Effective resolver settings outside the source scan, hashed by language.
   * Older indexes recheck affected consumers on the first observed config. */
  resolutionInputDigests?: Record<string, string>;
  /** Providers that ran, including those without settings. Absent on older indexes. */
  resolutionInputProviders?: readonly string[];
  /**
   * Digest of the graph rows the index holds for each file, recorded only for
   * repositories with an incremental resolution group. A group member whose
   * new rows match its digest is not rewritten when a sibling changes. An
   * entry is refreshed only when that file's rows are written; a missing entry
   * means "unknown" and forces a rewrite.
   */
  fileRowDigests?: Record<string, string>;
  /**
   * Coverage policy used when `fileHashes` was recorded. `status` replays it
   * so analyze-time `--max-file-size` / `GITNEXUS_MAX_FILE_SIZE` cannot make
   * a later default-cap walk drop a file the index actually covers.
   * `dirtyPaths` are covered files that were dirty vs HEAD at that moment —
   * status must re-hash those even after Git becomes clean (indexed-dirty then
   * restore). Absent on indexes written before this field.
   */
  indexCoverage?: {
    maxFileSizeBytes: number;
    /**
     * Dot directories indexed via `GITNEXUS_INCLUDE_DOT_DIRS`. Absent means
     * none: the index predates the option or was built without it.
     */
    includeDotDirs?: string[];
    dirtyPaths?: string[];
    /** Digest of the input scan's non-managed paths, before hashing or parsing. */
    scannedPathDigest?: string;
  };
  /**
   * Set when a run finished but the persisted edge count came back far short
   * of what the pipeline produced — the B2 "refresh reports SUCCESS while the
   * index is unusable" failure (observed as edges collapsing 23009 -> 2170,
   * and as a missing `CodeRelation` table, which reads here as a persisted
   * count of zero).
   *
   * Recorded rather than thrown because the metadata IS written and the DB
   * does hold rows; what is false is the claim that the index is complete.
   * `getIndexIncompleteReasons` turns this into `graph-write-collapsed` so
   * `status` and the MCP resources report the index as incomplete instead of
   * fresh. Absent on a healthy run.
   */
  /**
   * Fields whose property reads could not be linked because every definition of
   * the name lives in ANOTHER language (R3-1).
   *
   * Persisted because the graph cannot answer this at query time: the unlinked
   * reads mint no edge and no node, so the only record that they existed is the
   * analyze pass that declined them. Without it, `context()` on such a field
   * shows an empty incoming list that is byte-identical to a genuinely unread
   * field — and the two demand opposite actions.
   *
   * Capped at analyze time; a long tail is not more actionable than a short one.
   */
  crossLanguageProperties?: readonly { name: string; languages: string[] }[];
  graphWriteCollapsed?: {
    /** Relationships the pipeline produced in memory. */
    expected: number;
    /** Relationships readable from the DB after the write. */
    persisted: number;
  };
  /**
   * Crash-recovery dirty flag — a generic marker written to the metadata
   * file (gitnexus.json + its meta.json mirror) BEFORE any destructive DB
   * mutation by BOTH writeback branches (incremental since its introduction;
   * full rebuilds over an existing meta since #2099 F1); cleared on success
   * by overwriting the metadata file. If a run crashes between, the next
   * run sees the flag and forces a full rebuild — the cheapest path back
   * to a known-good index.
   */
  incrementalInProgress?: {
    /** Unique ownership fence for a prepared in-place graph publication. */
    attemptId?: string;
    /** When the run started (epoch ms). */
    startedAt: number;
    /** Last dirty-flag refresh (epoch ms). */
    updatedAt?: number;
    /** Number of files in the writable set, for diagnostic logs.
     *  `0` on the full-rebuild path (no incremental write set exists). */
    toWriteCount: number;
    /**
     * Last completed writeback phase before the process stopped.
     * `'fts'` is the graph-boundary / FTS-build marker: recovery may act
     * more narrowly than a bare dirty flag, and `--repair-fts` must not
     * treat it as a half-written graph.
     */
    phase?: string;
    /** Settled write plan at the FTS boundary (in-place vs unpublished staging). */
    writePlan?: 'in-place' | 'staging';
    /** Identity of the prior graph during POSIX writeback or shared promotion.
     * Readers can verify a predecessor, recovery can carry its receipt forward,
     * and cleanup uses it to retain required files. The slot remains dirty. */
    stagedSwap?: { version: 1; id: string; inputs: string };
    /** Whether the converged graph-boundary CHECKPOINT succeeded. */
    checkpointSucceeded?: boolean;
    /** Directly changed/added files before importer expansion. */
    directWriteCount?: number;
    /** Extra files pulled into the writable set by importer BFS. */
    importerExpansion?: number;
    /** Files in the effective write set after graph-boundary expansion. */
    effectiveWriteCount?: number;
    /** Files whose persisted rows were scheduled for deletion. */
    deleteCount?: number;
    /** Added-file shadow seeds included in importer BFS. */
    shadowSeedCount?: number;
    /** Importer-BFS chunks dropped by failed IMPORTS queries (#2410 +
     *  tri-review 4669518496 P2-5). Stamped only when > 0: a dropped chunk
     *  means the importer expansion silently shrank, so a crash's
     *  diagnostics must show whether the write set was already
     *  under-expanded when the run died. */
    droppedImporterChunks?: number;
    /**
     * Why this run rebuilds (#3137), so an interrupted rebuild can name its
     * causes on the next run. Untrusted on read: parse it with
     * `readStoredRebuildReasons`, since the file is schema-less JSON.
     */
    reasons?: StoredRebuildReason[];
  };
  /**
   * Durable embedding-resume marker, written in two distinct situations that
   * `kind` tells apart — see below. A matching runtime resumes from persisted
   * hashes and regenerates the pending nodes.
   *
   * Cleared by a clean run. NOT cleared by a run that completed while dropping
   * nodes to endpoint failures (#2790): retaining it is what makes those nodes
   * come back, because a plain `analyze` derives `shouldGenerateEmbeddings:
   * false` once any embeddings exist, so nothing would ever call the pipeline
   * again.
   */
  embeddingCheckpoint?: {
    at: string;
    nodesProcessed: number;
    totalNodes: number;
    chunksProcessed: number;
    model: string;
    dimensions: number;
    /** `local` or a secret-free SHA-256 fingerprint of the HTTP endpoint identity. */
    provider: string;
    /** Local runtime validation provenance; absent on pre-validation indexes. */
    runtimeVersion?: string;
    /**
     * Which situation wrote this marker. Absent ≡ `'interrupted'`, so markers
     * written by older versions keep the stricter behavior.
     *
     * - `'interrupted'` — written BEFORE a bounded write window. Its
     *   `pendingNodeIds` may be half-persisted if the process died mid-window,
     *   so resume must delete and regenerate them even when a persisted row
     *   carries the current content hash, and an identity mismatch must fail
     *   closed: resuming under a foreign model would mix vector spaces.
     * - `'partial'` — written AFTER a run that completed but dropped nodes to
     *   endpoint failures. The pipeline already deleted every row of those
     *   nodes, so they provably hold ZERO rows. Nothing is at risk from a
     *   different embedding identity, so an identity mismatch may drop the
     *   pending set with a warning instead of aborting the run.
     * - `'unverified-count'` — written after a run whose embedding count could
     *   not be measured. `pendingNodeIds` is EMPTY: nothing was dropped and
     *   nothing needs re-embedding. It exists only to defeat the same-commit
     *   fast return so the next run re-derives a count, because clearing it
     *   while `stats.embeddings` still reads a stale zero is what arms a later
     *   `--force` to wipe live embeddings.
     */
    kind?: 'interrupted' | 'partial' | 'unverified-count';
    /**
     * Consecutive resume attempts that have failed to clear `pendingNodeIds`
     * (`'partial'` only). Bounds the retry so a node the endpoint rejects
     * deterministically — an oversized chunk, content it refuses — cannot keep
     * a repo permanently incomplete. See EMBEDDING_RESUME_MAX_ATTEMPTS.
     */
    attempts?: number;
    /**
     * Nodes to regenerate on resume. For `'interrupted'` these may hold a
     * subset of their chunks; for `'partial'` they hold none.
     */
    pendingNodeIds?: string[];
    /**
     * Interrupted atomic builds only. This does not publish the staged graph
     * or advance live embedding statistics; it identifies a recovery source.
     */
    recovery?: EmbeddingRecoveryReference;
  };
  /**
   * Name of the git branch this index represents (#2106). Absent for the
   * default/legacy single-branch case so the flat metadata file stays
   * byte-identical to pre-multi-branch output. When present in the FLAT
   * metadata file, it records which branch "owns" the flat slot (the first
   * branch indexed); per-branch indexes under `branches/<slug>/` always carry
   * their own `branch`.
   */
  branch?: string;
  /**
   * The parse-cache chunk keys this branch's index needs (#2106 R6). The
   * parse-cache and durable parsedfile store live ONCE at the repo root and are
   * shared across branches; recording each branch's live chunk keys lets the
   * prune step union them so re-analyzing one branch doesn't evict another
   * branch's still-live shards. Additive/optional; absent in legacy metas.
   */
  cacheKeys?: string[];
  /**
   * The effective `--pdg` configuration this index's DB rows were built
   * under (#2099 F1). Presence ≡ the BasicBlock/CFG layer exists in the DB;
   * ABSENT ≡ pdg-off — which covers every legacy meta, since `--pdg`
   * shipped opt-in. Caps are recorded RESOLVED (defaults applied) so an
   * explicit-default run compares equal to a default run. run-analyze
   * compares this against the requested options and forces a full
   * writeback on any mismatch — the incremental path only persists
   * changed-file nodes and would otherwise silently drop (or strand) the
   * CFG layer on a mode flip. Additive/optional: it is metadata, not DDL, so
   * it does not move `schemaFingerprint` and costs no rebuild for anyone whose
   * pdg mode is unchanged. NOTE the removal mechanism is load-bearing:
   * the end-of-run meta is a fresh object literal, NOT a spread of the
   * prior meta, so omitting this field on a pdg-off run is what clears
   * the stamp after an on→off flip.
   */
  pdg?: {
    /** Worker-side per-function source-line cap, resolved (0 = unlimited). */
    maxFunctionLines: number;
    /** Emit-side per-function CFG edge cap, resolved (0 = unlimited). */
    maxEdgesPerFunction: number;
    /**
     * Emit-side per-function REACHING_DEF edge cap, resolved (0 = unlimited;
     * #2082 M2). ABSENT on an M1-era stamp — which is exactly what makes
     * `pdgModeMismatch` trip on the first M2 run over an M1 index and force
     * the full writeback that populates REACHING_DEF rows. Optional in the
     * type for that reason; resolved (always present) on every M2+ write.
     */
    maxReachingDefEdgesPerFunction?: number;
    /**
     * Emit-side per-function CDG (control-dependence) edge cap, resolved
     * (0 = unlimited; #2085 M5). ABSENT on any pre-M5 stamp — that absence is
     * what trips `pdgModeMismatch` on the first CDG-aware run and forces the
     * full writeback that materialises CDG edges. Optional for that upgrade
     * reason; resolved (always present) on every M5+ write.
     */
    maxCdgEdgesPerFunction?: number;
    /**
     * Per-function taint findings cap, resolved (0 = unlimited; #2083 M3).
     * ABSENT on an M1/M2-era stamp — like `maxReachingDefEdgesPerFunction`,
     * that absence is what trips `pdgModeMismatch` on the first M3 run and
     * forces the full writeback that populates TAINTED/SANITIZES rows.
     */
    maxTaintFindingsPerFunction?: number;
    /** Per-finding taint hop cap, resolved (0 = unlimited; #2083 M3 KTD6 —
     *  bounds the persisted hop-encoded `reason`). Optional for the same
     *  M2-era-stamp upgrade reason as the findings cap. */
    maxTaintHops?: number;
    /**
     * Per-run cross-function caps, resolved (0 = unlimited; #2084 M4 review
     * P1-3). ABSENT on an M3-era stamp — that absence trips `pdgModeMismatch`
     * on the first run that adds them and forces the full writeback that
     * re-materialises TAINT_PATH within bounds. Optional for that upgrade
     * reason; resolved (always present) on every post-fix write.
     */
    maxInterprocFindings?: number;
    maxInterprocHops?: number;
    maxInterprocEdges?: number;
    /**
     * Digest of the built-in taint model the persisted findings were
     * produced under (#2083 M3 KTD7/R7). Any model-content change ships a
     * new digest → mismatch → full writeback repopulates taint edges
     * without `--force`. Optional: absent on pre-M3 stamps.
     */
    taintModelVersion?: string;
    /**
     * Identity of the reaching-definitions solver the persisted REACHING_DEF
     * rows were produced under (#2201 review R3). The SSA-sparse rewrite computes
     * FULL facts for deep-loop functions the old dense worklist truncated to
     * empty (the blocks×64 ceiling no longer fires) — but an existing `--pdg`
     * index built under the old solver carries those truncated rows. ABSENT on
     * any pre-#2201 stamp, so that absence trips `pdgModeMismatch` on the first
     * upgraded run and forces the full writeback that recomputes the now-fuller
     * REACHING_DEF coverage without `--force`. Bump the tag on any future change
     * that alters which facts the solver emits. Optional for that upgrade reason;
     * resolved (always present) on every post-#2201 write.
     */
    reachingDefSolver?: string;
    /**
     * Whether this `--pdg` index recorded the FU-C `CALL_SUMMARY` return-value
     * ascent layer (per-callee param→return summary edges). `true` on every
     * FU-C+ (v4) write. ABSENT on any pre-FU-C (v3) `--pdg` stamp — that absence
     * is what tells `impact`'s PDG mode the index predates CALL_SUMMARY, so it
     * surfaces a "no return-value ascent (re-index for CALL_SUMMARY)" note while
     * STILL serving the intra slice. CALL_SUMMARY is deliberately NOT a required
     * sub-layer for `pdgLayerStatus` to report `'ready'`: a v3 index stays fully
     * usable for the intra-procedural statement slice; only the ascent upgrade is
     * unavailable. Optional for that back-compat reason.
     */
    hasCallSummary?: boolean;
  };
  /**
   * Process-detection budget and coverage certification are recorded together.
   * The coverage receipt is valid only for `processGraphGeneration`; staged
   * graph publication also requires it to match `graphGeneration.id`.
   */
  processDetection?: {
    maxProcesses: number | null;
    maxProcessBranching: number;
    maxProcessTraceDepth: number;
    maxEntryPointCandidates: number;
    coverage?: ProcessDetectionCoverage;
    /** Live Community/Process rows are not certified under this stamp (#3322). */
    uncertified?: true;
  };
  processGraphGeneration?: { version: 1; id: string };
}

/**
 * Resolve the configured storage path for a repository.
 * This can be its repository-local `.gitnexus` directory, an external slot,
 * or a previously registered storage path.
 */
export const getStoragePath = (repoPath: string): string => {
  return resolveStoragePath(repoPath);
};

/**
 * True for errors that prove a path is absent (ENOENT/ENOTDIR) — as opposed
 * to transient/permission failures (EIO/EACCES/EBUSY…) where the file may
 * well still exist. Exported for consumers that need the same "provably
 * missing vs not provably absent" distinction (e.g. collectBranchCacheKeys).
 */
export function isMissingFilesystemError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Best-effort read of one specific metadata filename — no fallback, null on
 * any failure (absent, unreadable, or unparseable).
 */
export const tryReadMetaFile = async (dir: string, filename: string): Promise<RepoMeta | null> => {
  try {
    const raw = await fs.readFile(path.join(dir, filename), 'utf-8');
    return JSON.parse(raw) as RepoMeta;
  } catch {
    return null;
  }
};

/**
 * Load metadata from the legacy `meta.json` mirror in the given directory.
 * Returns null when the file is absent, unreadable, or unparseable — a
 * corrupt legacy file is treated the same as a missing one (safe rebuild).
 */
const loadMetaLegacy = async (metaDir: string): Promise<RepoMeta | null> =>
  tryReadMetaFile(metaDir, LEGACY_METADATA_FILE);

/**
 * Load metadata from a directory containing the metadata file (gitnexus.json).
 * For primary/flat: metaDir = <repo>/.gitnexus
 * For feature branches: metaDir = <repo>/.gitnexus/branches/<slug>
 *
 * Falls back to the legacy `meta.json` mirror ONLY when `gitnexus.json` is
 * provably absent (ENOENT/ENOTDIR). Any other failure — a parse error, EACCES,
 * EIO — returns null instead of silently resurrecting possibly-stale legacy
 * content: a corrupt primary file must trigger the same safe full-rebuild path
 * a missing index would (the fail-safe `saveMeta`'s docstring relies on), not
 * an incremental run over a stale legacy baseline.
 */
export const loadMeta = async (metaDir: string): Promise<RepoMeta | null> => {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(metaDir, INDEX_METADATA_FILE), 'utf-8');
  } catch (err) {
    // Provably absent → the legacy mirror is the source of truth (pre-rename
    // repo, or a mirror-only state). Anything else → fail safe with null.
    return isMissingFilesystemError(err) ? loadMetaLegacy(metaDir) : null;
  }
  try {
    return JSON.parse(raw) as RepoMeta;
  } catch {
    // Corrupt primary file — do NOT mask it with legacy content.
    return null;
  }
};
