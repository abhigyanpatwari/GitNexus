import type { KnowledgeGraph } from '../core/graph/types.js';
import type { RelationshipIntegrityReceipt } from '../core/graph/relationship-integrity.js';
import { CommunityDetectionResult } from '../core/ingestion/community-processor.js';
import { ProcessDetectionResult } from '../core/ingestion/process-processor.js';
import type { ResolutionOutcome } from '../core/ingestion/scope-resolution/resolution-outcome.js';
import type { UndecidedSatisfaction } from '../core/ingestion/scope-resolution/contract/scope-resolver.js';
import type { PdgEmitManifest } from '../core/lbug/pdg-emit-sink.js';
import type { GraphEmitManifest } from '../core/lbug/graph-emit-sink.js';

/** Per-extension breakdown of unsupported files */
export interface UnsupportedExtension {
  extension: string;
  count: number;
}

/** Per-language breakdown of files whose parser is unavailable */
export interface UnavailableLanguage {
  language: string;
  count: number;
}

/** Processing coverage by file admission, not by extracted symbol count */
export interface ParserCoverage {
  /** Total source files in repo (before language filtering) */
  totalFiles: number;
  /** Files admitted by a worker parser or standalone format processor */
  supportedFiles: number;
  /** Files with no applicable worker parser or standalone processor */
  unsupportedFiles: number;
  /** Per-extension breakdown of unsupported files, sorted by count desc */
  unsupportedByExtension: UnsupportedExtension[];
  /** Files with a recognized language whose native parser is unavailable */
  unavailableParserFiles: number;
  /** Per-language breakdown of unavailable-parser skips, sorted by count desc */
  unavailableByLanguage: UnavailableLanguage[];
}

// CLI-specific: in-memory result with graph + detection results
export interface PipelineResult {
  relationshipIntegrity?: RelationshipIntegrityReceipt;
  /** Sparse provider tags for source rows that depend on project configuration. */
  fileParseContexts?: ReadonlyMap<string, string>;
  graph: KnowledgeGraph;
  /** Absolute path to the repo root — used for lazy file reads during LadybugDB loading */
  repoPath: string;
  /** Total files scanned (for stats) */
  totalFileCount: number;
  /** Source bytes from the filesystem scan, before COPY expands file and symbol text. */
  scannedFileBytes?: number;
  communityResult?: CommunityDetectionResult;
  processResult?: ProcessDetectionResult;
  /**
   * Runs the community/process phases that `skipDerivedGraphPhases` held back
   * (#3016), against the same graph and phase outputs the pipeline already
   * produced, and populates `communityResult`/`processResult` on this object.
   *
   * Present ONLY when those phases were skipped for that reason, so a caller
   * that optimistically skipped them can still get a byte-identical derived
   * layer on the paths that turn out to need one (full rebuild, escalated
   * write, or an incremental run with deleted files). Absent means the phases
   * either already ran or were disabled for an unrelated reason.
   */
  runDeferredDerivedPhases?: () => Promise<void>;
  /**
   * Additive diagnostics for registry-primary resolution decisions that
   * deliberately suppress edge emission. Empty means no diagnostic was
   * produced; graph edge semantics are unchanged.
   */
  resolutionOutcomes: readonly ResolutionOutcome[];
  /**
   * Caller node id → simple names of every callee it has a CALLS edge to, read
   * through the streaming sink when one was active (the raw graph holds no
   * streamed edge). Denominator for the name-fallback census
   * (`countCallsByLanguage`), so a guess count can be read as a share of the
   * call graph. Absent only when scope resolution did not run.
   */
  resolvedCalleeNamesByCaller?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Interfaces whose structural-satisfaction check could not be completed
   * (#2873). Empty for languages with no structural detection.
   *
   * ABSENT means scope resolution never ran, which is not the same claim as an
   * empty array — that one says the analyzer looked and decided everything.
   * The writer needs the difference: it carries a prior record forward across a
   * run that could not measure, and CLEARS it on a run that measured clean.
   */
  undecidedSatisfaction?: readonly UndecidedSatisfaction[];
  /**
   * True if a worker pool was actually constructed for this run. The worker
   * pool is the sole parse path (sequential parsing was removed). False means
   * no pool was needed: either there were no parseable files, or every file
   * was a parse-cache hit and the cached worker output was replayed without
   * spawning workers (a warm all-cache-hit run, #2038). Primarily a test
   * affordance so regression suites can prove the pool engaged.
   */
  usedWorkerPool: boolean;
  /** Files actually dispatched to parser workers after parse-cache lookup. */
  reparsedFileCount: number;
  /** Files restored from per-file parse-cache entries without parser-worker dispatch. */
  parseCacheHitFileCount?: number;
  /** Files omitted from scope-resolution while the rest of analysis continued. */
  scopeExtractionFailures: readonly string[];
  /** Files scope resolution could not inspect because their parser was unavailable. */
  unavailableScopeLanguageFiles: number;
  /**
   * Streamed PDG-emit COPY manifest (#2202). Present only when streaming/chunked
   * PDG emit was active (full rebuild + `--pdg` + enabled): the BasicBlock node
   * CSV + per-pair PDG-edge CSVs flushed to disk during the emit loop, for
   * `loadGraphToLbug` to COPY alongside the structural CSVs. Absent ⇒ the PDG
   * layer (if any) is resident in `graph` and persists via the whole-graph emit.
   */
  pdgEmitManifest?: PdgEmitManifest;
  /**
   * Streamed structural-emit COPY manifest (#2680). Present only when
   * `streamGraphEmit` was active (full rebuild + enabled): the per-pair CSVs of
   * relationships that never entered the in-memory graph, for `loadGraphToLbug`
   * to COPY ALONGSIDE the whole-graph CSVs (their pair keys overlap, so they are
   * additional COPY jobs, not map entries).
   */
  graphEmitManifest?: GraphEmitManifest;
  /**
   * Property-inference facts from scope resolution (R3-1). Present so a caller
   * — a test, the CLI, or a future MCP surface — can tell WHY a field has no
   * ACCESSES rows: genuinely unread, ambiguous between candidates, or anchored
   * only in a language the per-language inference may not cross. Those are
   * three different situations with three different remedies, and without this
   * they produce byte-identical empty results.
   */
  propertyInference?: {
    readonly ambiguous: number;
    readonly ambiguousNames: readonly string[];
    readonly crossLanguage: number;
    readonly crossLanguageNames: readonly { readonly name: string; readonly languages: string[] }[];
  };
  /** Parser coverage stats — which files were parsed vs skipped */
  parserCoverage?: ParserCoverage;
}
