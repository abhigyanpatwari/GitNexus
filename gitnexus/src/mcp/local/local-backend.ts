/**
 * Local Backend (Multi-Repo)
 *
 * Provides tool implementations using local .gitnexus/ indexes.
 * Supports multiple indexed repositories via a global registry.
 * LadybugDB connections are opened lazily per repo on first query.
 */

import {
  resolveDetectChangesScope,
  type DetectChangesSelection,
} from '../../core/detect-changes-scope.js';
import { resolveGraphPath, storeRootOfCheckoutSlot } from '../../storage/shared-store.js';
import { BRANCHES_DIR, branchSlug } from '../../storage/branch-index.js';
import { mapPool } from '../../storage/map-pool.js';
import { DiscoveryMetadataCache } from '../../storage/storage-resolver.js';
import { MODULE_MEMBERSHIP_REASON } from '../../core/graph/edge-reasons.js';
import { relationshipIntegrityForCaller } from '../../core/graph/relationship-integrity.js';
import fs from 'fs/promises';
import path from 'path';
import { createHash } from 'crypto';
import {
  scoreImpactRisk,
  GLOBAL_NAME_FALLBACK_REASON,
  unusedAxesForImpactWalk,
  getLanguageFromFilename,
  blockedRenameResult,
  RenameFailure,
  type ImpactRiskResult,
  type GraphNode,
  type NodeLabel,
} from 'gitnexus-shared';
import {
  initLbug,
  executeQuery,
  executeParameterized,
  ensureVectorExtension,
  closeLbug,
  isLbugReady,
  statDbIdentity,
  dbIdentityChanged,
  getLbugDbIdentity,
  pinRepo,
} from '../../core/lbug/pool-adapter.js';
import {
  parseQueryRepositories,
  mergeRepositoryQueries,
  type RepositoryQueryResult,
} from './multi-repo-query.js';
import { changedRouteConsumers, type ChangedRouteConsumer } from './changed-route-consumers.js';
import { queryClassBeanMetadata } from './bean-metadata.js';
import { GUARD_TAINT_LIMITATION } from '../taint-limitations.js';
import { querySpringAopMetadata } from './aop-metadata.js';
import {
  SYMBOL_IDENTITY_RECOVERY_SUGGESTION,
  SymbolIdentityError,
  assertSymbolIdentity,
  assertSymbolFilePath,
  queryRowValue,
  assertIdentityFields,
  assertQueryIdentity,
  rethrowSymbolIdentityError,
} from './query-result-integrity.js';
import { queryConvexDispatchMetadata } from './convex-metadata.js';
import { isValidQueryParams } from '../../core/lbug/query-params.js';
import { toDisplayLine } from './line-display.js';
import { shapeQueryProcessAttaches } from './query-process-attaches.js';
import { getNodeLabel, VALID_NODE_TABLES } from '../../core/lbug/rel-pair-routing.js';
import { LBUG_ID_PROBE_BATCH_SIZE, LBUG_QUERY_BATCH_SIZE } from '../../core/lbug/query-batch.js';
import type { BM25SearchResult } from '../../core/search/bm25-index.js';
import {
  COMPACT_CANDIDATE_LIMIT,
  compactQueryIdentifiers,
  type CompactQueryHit,
  type CompactQueryPreview,
} from '../../core/search/compact-query.js';
import { chunk, mapConcurrent } from '../../lib/utils.js';
import {
  pathInside,
  pathSuffixOf,
  repoRelativeHint,
  type FileHintMatch,
} from './path-predicate.js';
import { processDetectionCoverageStatus } from '../../core/ingestion/process-detection-budget.js';
import type {
  CallCompatibilityProvider,
  CallCompatibilityTarget,
} from '../../core/ingestion/call-compatibility.js';
import { toOneBasedLine } from '../../core/ingestion/utils/line-base.js';
import { isIndexedDocumentationPath } from '../../core/ingestion/utils/documentation-path.js';
import { isTestFilePath } from '../../core/ingestion/utils/test-file-path.js';
import {
  isShebangCandidate,
  readFileHead,
  SHEBANG_HEAD_BYTES,
} from '../../core/ingestion/utils/shebang.js';
import { isWalCorruptionError, WAL_RECOVERY_SUGGESTION } from '../../core/lbug/lbug-config.js';
// Embedding imports are lazy (dynamic import) to avoid loading onnxruntime-node
// at MCP server startup — crashes on unsupported Node ABI versions (#89)
// git utilities available if needed
// import { isGitRepo, getCurrentCommit, getGitRoot } from '../../storage/git.js';
import {
  parseDiffWithPreImage,
  coalesceHunksByPath,
  hunksOverlapRange,
  findGitRootByDotGit,
  getCanonicalRepoRoot,
  getGitRoot,
  listUntrackedPaths,
} from '../../storage/git.js';
import { realpathSync } from 'fs';
import { parseGrepQuery, GREP_MAX_LIMIT, GREP_TIME_BUDGET_MS } from '../../server/grep-params.js';
import { runGrepScanInWorker } from '../../server/grep-scan.js';
import {
  listRegisteredRepos,
  canonicalizePath,
  getStoragePaths,
  loadMeta,
  RegistryAmbiguousTargetError,
  type RegistryEntry,
  type DiscoveredRegistryEntry,
  type BranchSummary,
} from '../../storage/repo-manager.js';
import {
  GroupService,
  type GroupToolPort,
  type GroupSymbolResolution,
  type GroupPdgFlowResult,
  type GroupPdgFlowHop,
} from '../../core/group/service.js';
import { resolveAtGroupMemberRepoPath } from '../../core/group/resolve-at-member.js';
import { collectBestChunks } from '../../core/embeddings/types.js';
import { reapEmbeddingSidecarSafely } from '../../core/embeddings/embedding-sidecar-reap.js';
import {
  DEFAULT_MCP_VECTOR_MAX_DISTANCE,
  getVectorMaxDistance,
} from '../../core/embeddings/config.js';
import {
  rankExactEmbeddingRows,
  type ExactEmbeddingRow,
} from '../../core/embeddings/exact-search.js';
// These are two bare string constants, but `schema.ts` builds its DDL from
// `LINKABLE_LABELS` / `CALL_TARGET_TYPES` and so pulls five ingestion modules
// into the runtime closure (~70ms on a cold MCP start). Re-homing them in
// `gitnexus-shared` does NOT fix that on its own: `pool-adapter.js` below
// reaches `schema.ts` anyway via pool-adapter -> lbug-adapter -> csv-generator,
// all value imports. Cutting `csv-generator` (analyze-only code the MCP server
// never runs) out of the adapter chain is the change that would make it real.
// `embeddingDimsMismatch` rides along on this same import on purpose: it was
// homed in `schema.ts` (not run-analyze.ts) so the QUERY side could reuse the
// analyze side's comparator without pulling in the analyze pipeline, and this
// module already takes a value import from `schema.ts`, so it costs nothing.
import {
  EMBEDDING_TABLE_NAME,
  EMBEDDING_INDEX_NAME,
  embeddingDimsMismatch,
} from '../../core/lbug/schema.js';
import { getExactScanLimit } from '../../core/platform/capabilities.js';
import {
  metadataMatchesGraph,
  selectVectorGeneration,
  deferredFailure,
} from '../../storage/vector-generation.js';
import { classifyIndexedImages, loadIndexedFileHashes } from '../../storage/indexed-image.js';
import {
  checkEmptyLegacyEmbeddings,
  classifySemanticSearchError,
  isBenignMissingTableError,
  isMissingLegacyEmbeddingTable,
  SEMANTIC_METADATA_WARNING,
  type SemanticSearchDiagnostics,
} from '../../core/search/search-errors.js';
import { PhaseTimer } from '../../core/search/phase-timer.js';
import { ftsDegradedWarning, ftsQueryFailedWarning } from '../../core/search/fts-indexes.js';
import { getFtsDisabledReason, type FtsDisabledReason } from '../../core/search/fts-policy.js';
import {
  cjkSegmentationModeMismatch,
  containsSegmentableCjkRun,
  getSearchFTSCjkSegmentation,
  isSupportedCjkSegmentationMode,
  MAX_CJK_SEGMENTATION_QUERY_LENGTH,
} from '../../core/search/cjk-segmentation.js';
import {
  checkoutIsDirectory,
  contentRetentionFromMeta,
  isFullSourceAvailable,
} from '../../core/content-retention.js';
import { checkStalenessAsync, checkCwdMatch } from '../../core/git-staleness.js';
import { MCP_REFRESH_TOOL, resolveMcpRefreshLimits } from '../refresh-policy.js';
import {
  stalenessPayload,
  type IndexedRef,
  type StalenessInfo,
  type StalenessPayload,
} from '../../core/staleness-status.js';
import { logger } from '../../core/logger.js';
import {
  isLocalEmbeddingRuntimeBlockerMessage,
  isLocalEmbeddingSidecarAbortMessage,
  isMissingLocalEmbeddingStackMessage,
} from '../../core/embeddings/runtime-support.js';
import {
  LIST_REPOS_DEFAULT_LIMIT,
  LIST_REPOS_MAX_LIMIT,
  EXPLAIN_DEFAULT_LIMIT,
  EXPLAIN_MAX_LIMIT,
  PDG_QUERY_DEFAULT_LIMIT,
  PDG_QUERY_MAX_LIMIT,
  QUERY_DEFAULT_LIMIT,
  QUERY_DEFAULT_MAX_SYMBOLS,
  QUERY_MAX_LIMIT,
  QUERY_MAX_MAX_SYMBOLS,
  QUERY_CONTENT_MAX_CHARS,
  CONTEXT_CHAIN_MAX_DEPTH,
  CHECKOUT_SOURCE_TOOLS,
  READ_FILE_DEFAULT_MAX_LINES,
  IMPACT_MAX_DEPTH,
} from '../tools.js';
import { renameSymbol } from './rename/rename-plan.js';
import { foldNumericToolArgumentAliases } from '../tool-arguments.js';
import { findImportCycles, IMPORT_CYCLE_LIMIT } from '../../core/graph/import-cycles.js';
import { decodeTaintPath } from '../../core/ingestion/taint/path-codec.js';
import { decodeReachingDefReason } from '../../core/ingestion/cfg/reaching-def-reason-codec.js';
import { compareCodeUnits } from '../../lib/utils.js';
import {
  lookupExternalCallCount,
  lookupUnresolvedCallCount,
} from '../../core/ingestion/scope-resolution/unresolved-receivers.js';
import type { UnresolvedReceiverSummary } from '../../core/ingestion/scope-resolution/unresolved-receivers.js';
import {
  probeCompetingBindingBoundaries,
  type CompetingBindingBoundary,
} from '../../core/ingestion/scope-resolution/competing-binding-drops.js';
import {
  probeOverloadBoundaries,
  type OverloadBoundary,
} from '../../core/ingestion/scope-resolution/unresolved-overloads.js';
import type { UndecidedSatisfactionSummary } from '../../core/ingestion/scope-resolution/undecided-satisfaction.js';
import { scopeExtractionFailureTotal } from '../../core/ingestion/scope-resolution/scope-extraction-failures.js';
import { lookupCount } from '../../core/ingestion/scope-resolution/summary-maps.js';
import { VALUE_REF_EDGE_REASON } from '../../core/ingestion/scope-resolution/value-ref-edges.js';
import {
  fnLineOf,
  isPdgDegradedLayerStatus,
  makePdgImpactErrorResult,
  makePdgLayerDegradedResult,
  pdgLayerStatus,
  pdgStampForMode,
  resolvePdgBlockAnchor,
  runImpactPDG,
  validateImpactDirection,
  validateImpactMode,
  pdgBridgeEvidenceForImpact,
  betterBridgeEvidence,
  composeUnifiedPdgImpactResult,
  splitCalleeIds,
  type ImpactMode,
  type PdgImpactResult,
  type PdgImpactErrorResult,
  type PdgImpactTarget,
  type PdgBridgeOptions,
  type PdgBridgeEvidenceInfo,
  type PdgLayerStatus,
} from './pdg-impact.js';

const loadQueryProviders = () => import('../../core/ingestion/languages/query-providers.js');

/**
 * Candidate `type`s that label enrichment newly populates (#2687). Before that,
 * these surfaced as `''`, which several resolution gates read as "kind unknown".
 * Anything keyed on the empty string must name these explicitly.
 */
const VALUE_CANDIDATE_TYPES: ReadonlySet<string> = new Set(['Const', 'Variable', 'Static']);

/**
 * Row cap on the name-resolution window in `resolveSymbolCandidates`. Named
 * because the SQL `LIMIT` and the "is this window the complete match set?"
 * guard must agree — a short page (`rows.length < CANDIDATE_WINDOW`) is the
 * only truncation signal available when the COUNT leg fails.
 */
const CANDIDATE_WINDOW = 20;

/**
 * Most relationship rows `_runImpactBFS` reads per depth level (#3696). Real
 * hub walks stay in the tens of thousands.
 */
export const IMPACT_FRONTIER_ROW_CAP = 100_000;

/** The binder error from an index whose CodeRelation table predates `staticGated`. */
export function isMissingStaticGatedError(error: unknown): boolean {
  return error instanceof Error && /Cannot find property staticGated for r\b/i.test(error.message);
}

/** The impact frontier query with `staticGated` read as NULL, for older indexes. */
export function withoutStaticGatedColumn(query: string): string {
  return query.replace('r.staticGated AS staticGated', 'NULL AS staticGated');
}

/**
 * Concurrent BFS walks when `query()` attaches per-process `chain`. Each walk
 * is already node-capped inside `_computeContextChain`; this bounds how many
 * of those walks run at once so a page of processes (and each group member
 * hitting this path) cannot open a full page of concurrent graph queries.
 */
const QUERY_CHAIN_BFS_CONCURRENCY = 4;

/**
 * `content` is an index capability rather than a promise that every symbol has
 * text. Retention `none` intentionally omits it, while `symbol` retains only
 * symbol spans. Keep this response additive and emit it only when requested so
 * callers relying on the legacy response shape remain compatible.
 */
const requestedContentAvailability = (
  requested: boolean,
  meta: Awaited<ReturnType<typeof loadMeta>>,
) => {
  if (!requested) return undefined;
  const profile = contentRetentionFromMeta(meta);
  return {
    requested: true as const,
    profile,
    available: profile !== 'none',
    scope: profile,
    ...(profile === 'none'
      ? { reason: 'Source-derived content is not retained by this index.' }
      : {}),
  };
};

/**
 * The pieces every ambiguous-resolution payload shares, derived once.
 *
 * `outcome.total` is the resolver's real match count, NOT `candidates.length` —
 * the window caps at {@link CANDIDATE_WINDOW}, so reporting the array length
 * claimed 20 matches when 92 existed (and `rename` inherits `context`'s payload
 * verbatim). `totalIsLowerBound` must travel with that count everywhere it is
 * reported (#2787 review F3), INCLUDING the prose, because the message is what
 * an agent actually reads: without it a failed COUNT reads as an exact 20. And
 * truncation is measured against `total`, never against the window — the old
 * form said "6 of 20" when 92 matched.
 *
 * Six call sites rebuilt all of that by hand with slightly different spellings.
 * Deriving it in one place is what stops the invariants drifting apart again,
 * the same reason `truncationFields` exists in `core/group/cross-impact.ts`.
 *
 * @param shownCount how many candidates the payload actually carries — the full
 *   window for `context`/`trace`, the `AMBIGUOUS_MAX_CANDIDATES` slice for
 *   `impact`.
 * @param withTotal picks the suffix form: `(showing 6 of 92)` for the `impact`
 *   paths that slice, `(showing 20)` for the paths that return the whole window.
 */
function ambiguityReport(
  outcome: { total: number; totalIsLowerBound?: boolean },
  shownCount: number,
  withTotal = false,
): {
  /** `'at least '` when `total` is only a lower bound, else `''`. */
  atLeast: string;
  /** ` (showing N[ of M])` when the shown list is short of `total`, else `''`. */
  showing: string;
  /** The response fields the payload spreads verbatim. */
  fields: {
    totalCandidates: number;
    totalIsLowerBound?: true;
    candidatesTruncated?: true;
  };
} {
  const truncated = outcome.total > shownCount;
  return {
    atLeast: outcome.totalIsLowerBound ? 'at least ' : '',
    showing: truncated
      ? withTotal
        ? ` (showing ${shownCount} of ${outcome.total})`
        : ` (showing ${shownCount})`
      : '',
    fields: {
      totalCandidates: outcome.total,
      ...(outcome.totalIsLowerBound ? { totalIsLowerBound: true as const } : {}),
      ...(truncated ? { candidatesTruncated: true as const } : {}),
    },
  };
}

/** Recognize indexed source files and existing import suffixes; a bare dotted
 *  symbol (`UserController.create`) remains a symbol target. */
async function looksLikeFilePath(target: string): Promise<boolean> {
  if (/[\\/]/.test(target) || getLanguageFromFilename(target) !== null) return true;
  // Keep analyze-only language modules out of the MCP startup closure (#2802).
  const { EXTENSIONS } = await import('../../core/ingestion/languages/import-candidates.js');
  const lower = target.toLowerCase();
  return EXTENSIONS.some((ext) => ext.startsWith('.') && !ext.includes('/') && lower.endsWith(ext));
}

/**
 * Resolve a string tool param from its canonical name or legacy alias (#2175).
 * Returns the first NON-BLANK string of [canonical, legacy] — the canonical (new)
 * name is preferred when it carries a real value, otherwise the legacy value is used.
 * A blank/whitespace new value therefore does NOT clobber a valid legacy value (e.g. a
 * gradually-migrating client that always emits the new key, blank when unset). A
 * non-string value (the MCP envelope is not schema-validated, so clients can send any
 * JSON type) and an all-blank input resolve to `undefined`, so the caller returns a
 * friendly required-param error instead of throwing `TypeError` on `.trim()`.
 */
function resolveAliasString(canonical: unknown, legacy: unknown): string | undefined {
  for (const value of [canonical, legacy]) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

/**
 * A `*_uid` param as a lookup key: trimmed, or `undefined` when it is blank or
 * not a string (#3354). Strict adapters send `" "`/`""` for an omitted optional
 * string, and the MCP envelope is not type-validated.
 */
function nonBlankUid(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

/**
 * The kind of a symbol as the tools show it. `resolveSymbolCandidates` leaves it empty for
 * labels that `enrichCandidateLabels` does not query, such as Struct or Macro. The node ID
 * starts with the label, so it fills the gap without a change to the resolution itself.
 */
function shownKind({ id, type }: { id: string; type: string }): string {
  if (type) return type;
  const label = getNodeLabel(id);
  return VALID_NODE_TABLES.has(label) ? label : '';
}

function assertSymbolRowIdentity(row: unknown): void {
  assertQueryIdentity(row, 'id', 0, [
    ['name', 1],
    ['type', 2],
    ['filePath', 3],
  ]);
}

/** A symbol row's name, from its named or positional column. */
function symbolRowName(row: { name?: unknown; 1?: unknown }): string {
  const name = row.name ?? row[1];
  return typeof name === 'string' ? name : '';
}

/** Rows per `context` window. Each query asks for one more, to see if it was cut. */
const CONTEXT_REF_LIMIT = 30;

/** Symbols per direction in one `chain` layer. Queried like CONTEXT_REF_LIMIT. */
const CHAIN_LAYER_LIMIT = 50;

function assertContextRefs(rows: unknown[]): void {
  for (const row of rows) {
    assertQueryIdentity(row, 'uid', 1, [
      ['name', 2],
      ['filePath', 3],
      ['kind', 4],
    ]);
    assertSymbolIdentity(queryRowValue(row, 'relType', 0));
  }
}

const RESPONSE_IDENTITY_FIELDS = new Set([
  'id',
  'uid',
  'name',
  'filePath',
  'label',
  'kind',
  'type',
  'relationType',
  'processType',
  'url',
  'method',
  'sourceId',
  'targetId',
  'symbolId',
  'symbolName',
  'symbolFilePath',
  'adviceId',
  'adviceName',
  'adviceFilePath',
  'advisedId',
  'advisedName',
  'advisedFilePath',
  'evidenceId',
]);

/** Cover nested additive identity fields while leaving source/metadata text alone. */
function assertResponseIdentities(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) assertResponseIdentities(item);
  } else if (value !== null && typeof value === 'object') {
    const row = value as Record<string, unknown>;
    assertSymbolFilePath(row.id ?? row.uid, row.filePath);
    for (const [key, field] of Object.entries(value)) {
      if (key === 'seedBlocks' || key === 'reachableBlocks' || key === 'intraReachableBlocks') {
        if (!Array.isArray(field)) throw new SymbolIdentityError();
        for (const id of field) assertSymbolIdentity(id);
        continue;
      }
      if (RESPONSE_IDENTITY_FIELDS.has(key)) assertIdentityFields(field);
      if (key !== 'content' && key !== 'methodMetadata' && key !== 'bean') {
        assertResponseIdentities(field);
      }
    }
  }
}

interface StringAliasDefinition {
  canonical: string;
  aliases: readonly string[];
}

const TOOL_STRING_ALIASES: Readonly<Record<string, readonly StringAliasDefinition[]>> = {
  impact: [{ canonical: 'target', aliases: ['name', 'symbol'] }],
  context: [{ canonical: 'file_path', aliases: ['file'] }],
  trace: [{ canonical: 'from_file', aliases: ['file'] }],
};

function normalizeToolParams(
  method: string,
  params: unknown,
): { params: Record<string, unknown> } | { error: string } {
  const input = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};
  const definitions = TOOL_STRING_ALIASES[method];
  const normalized = { ...input };
  for (const { canonical, aliases } of definitions ?? []) {
    const keys = [canonical, ...aliases];
    const supplied: Array<{ key: string; value: string }> = [];
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
      const value = input[key];
      // Internal CLI callers materialize omitted optional flags as undefined.
      if (value === undefined) continue;
      // Strict OpenAI/Anthropic adapters also materialize omitted optional
      // string aliases as "". Treat those exactly like undefined. Required
      // canonical values are still rejected by the method-specific check
      // below, and non-string aliases remain invalid.
      if (typeof value === 'string' && !value.trim()) continue;
      if (typeof value !== 'string') {
        return { error: `MCP parameter ${method}.${key} must be a non-empty string.` };
      }
      supplied.push({ key, value: value.trim() });
    }
    const distinctValues = new Set(supplied.map(({ value }) => value));
    if (distinctValues.size > 1) {
      return {
        error: `Conflicting MCP parameters for ${method}.${canonical}: ${supplied
          .map(({ key }) => key)
          .join(', ')} must agree.`,
      };
    }

    for (const key of keys) delete normalized[key];
    if (supplied.length > 0) normalized[canonical] = supplied[0].value;
  }

  const folded = foldNumericToolArgumentAliases(method, normalized);
  if ('error' in folded) return folded;

  if (
    method === 'impact' &&
    typeof folded.params.target !== 'string' &&
    (typeof folded.params.target_uid !== 'string' || !folded.params.target_uid.trim())
  ) {
    return { error: 'MCP impact requires target, name, symbol, or target_uid.' };
  }
  return { params: folded.params };
}

/** Shared predicate; re-exported so MCP importers keep the old public name. */
export { isTestFilePath };

/** Valid LadybugDB node labels for safe Cypher query construction */
export const VALID_NODE_LABELS = new Set([
  'File',
  'Folder',
  'Function',
  'Class',
  'Protocol',
  'Category',
  'Interface',
  'Method',
  'CodeElement',
  'Community',
  'Process',
  'Struct',
  'Enum',
  'Macro',
  'Typedef',
  'Union',
  'Namespace',
  'Trait',
  'Impl',
  'TypeAlias',
  'Const',
  'Static',
  'Property',
  'Record',
  'Delegate',
  'Annotation',
  'Constructor',
  'Template',
  'Module',
  'Route',
  'Tool',
  'Destination',
]);

/** Valid relation types for impact analysis filtering */
export const VALID_RELATION_TYPES = new Set([
  'CALLS',
  'IMPORTS',
  'EXTENDS',
  'IMPLEMENTS',
  'HAS_METHOD',
  'HAS_PROPERTY',
  'METHOD_OVERRIDES',
  'OVERRIDES', // Legacy alias — dual-read for pre-rename indexes
  'METHOD_IMPLEMENTS',
  'ACCESSES',
  // Emitted by emit-references.ts / scope-resolution/graph-bridge/edges.ts and
  // already part of the default impact relTypes + context() incoming queries.
  // It was missing from this allowlist, so `impact({relationTypes:['USES']})`
  // silently filtered to [] and fell back to the full default traversal
  // (#2129/#1858 review F5). No IMPACT_RELATION_CONFIDENCE floor → 0.5 fallback,
  // matching the FETCHES / WRAPS / HANDLES_ROUTE precedent below.
  'USES',
  'HANDLES_ROUTE',
  'FETCHES',
  'HANDLES_TOOL',
  'ENTRY_POINT_OF',
  'WRAPS',
  // Emitted by the `di` pipeline phase (#2200 — DI collection injection,
  // consumer Class → implementer Class). Valid here for explicit
  // `relationTypes` filters, but deliberately NOT in the default impact()
  // relTypes nor the context() incoming/outgoing lists — traversal is opt-in,
  // like WRAPS/FETCHES. Also deliberately NO IMPACT_RELATION_CONFIDENCE entry
  // (WRAPS/FETCHES precedent): the 0.5 unknown-type floor applies there,
  // and the edges carry their own confidence (0.8) in the graph.
  'INJECTS',
  // Conditional and metadata-declaration evidence is opt-in for impact
  // traversal, like INJECTS: explicit filters can follow activation
  // constraints and declarations without changing the default callgraph
  // surface.
  'CONDITIONAL_ON',
  'DECLARES',
  // Spring proxy/advice evidence (#2416). Opt-in for traversal so existing
  // impact defaults do not silently widen; target enrichment still surfaces
  // advised/proxied state on ordinary impact calls.
  'ADVISED_BY',
  // Async messaging edges. Valid for an explicit `relationTypes` filter —
  // "who else publishes to the topic this handler reads?" — but deliberately
  // NOT in the default impact relTypes, on the HANDLES_ROUTE precedent: a
  // shared broker destination is a high-degree hub, and admitting it by
  // default would pull every unrelated producer of a busy topic into an
  // ordinary blast radius. No IMPACT_RELATION_CONFIDENCE entry either, so the
  // 0.5 unknown-type floor applies (WRAPS/FETCHES/INJECTS precedent).
  'PUBLISHES_TO',
  'CONSUMES_FROM',
]);

/** Relations an impact walk follows when the caller names none. */
const IMPACT_RELATION_TYPES = [
  'CALLS',
  'IMPORTS',
  'EXTENDS',
  'IMPLEMENTS',
  'USES',
  'METHOD_OVERRIDES',
  'OVERRIDES',
  'METHOD_IMPLEMENTS',
] as const;
/** The same defaults for an impact walk that starts from a UID, which leaves `USES` out. */
const UID_IMPACT_RELATION_TYPES = IMPACT_RELATION_TYPES.filter((type) => type !== 'USES');

/**
 * The relation types an impact walk follows. A list from the caller keeps only
 * the supported names and may end up empty: an unsupported filter selects
 * nothing rather than everything. No list, or an empty one, selects the
 * defaults. The legacy `OVERRIDES` name also selects `METHOD_OVERRIDES`.
 */
function selectRelationTypes(
  requested: readonly string[] | undefined,
  defaults: readonly string[],
): { relationTypes: string[]; hasExplicitRelationTypes: boolean } {
  const mapped = requested?.flatMap((type) =>
    type === 'OVERRIDES' ? ['OVERRIDES', 'METHOD_OVERRIDES'] : [type],
  );
  if (mapped === undefined || mapped.length === 0) {
    return { relationTypes: [...defaults], hasExplicitRelationTypes: false };
  }
  return {
    relationTypes: mapped.filter((type) => VALID_RELATION_TYPES.has(type)),
    hasExplicitRelationTypes: true,
  };
}

/**
 * Relation types the #1858 epistemic-boundary probe keys on. Kept as
 * module-level `readonly` arrays (not Sets) because computeEpistemicBoundary
 * binds them as Cypher query params (`r.type IN $heritage` / `IN $types`).
 * The heritage set is exactly the IMPACT_RELATION_CONFIDENCE 0.85 tier —
 * "statically verifiable, but the concrete binding past it is not".
 */
export const EPISTEMIC_HERITAGE_RELATION_TYPES: readonly string[] = [
  'IMPLEMENTS',
  'METHOD_IMPLEMENTS',
  'EXTENDS',
];
export const EPISTEMIC_CONSUMER_RELATION_TYPES: readonly string[] = ['CALLS', 'USES', 'ACCESSES'];

/**
 * Per-relation-type confidence floor for impact analysis.
 *
 * When the graph stores a relation with a confidence value, that stored
 * value is used as-is (it reflects resolution-tier accuracy from analysis
 * time).  This map provides the floor for each edge type when no stored
 * confidence is available, and is also used for display / tooltip hints.
 *
 * Rationale:
 *   CALLS / IMPORTS  – direct, strongly-typed references → 0.9
 *   EXTENDS          – class hierarchy, statically verifiable → 0.85
 *   IMPLEMENTS       – interface contract, statically verifiable → 0.85
 *   METHOD_OVERRIDES  – method override, statically verifiable → 0.85
 *   METHOD_IMPLEMENTS – interface method implementation, statically verifiable → 0.85
 *   HAS_METHOD       – structural containment → 0.95
 *   HAS_PROPERTY     – structural containment → 0.95
 *   ACCESSES         – field read/write, may be indirect → 0.8
 *   CONTAINS         – folder/file containment → 0.95
 *   (unknown type)   – conservative fallback → 0.5
 */
export const IMPACT_RELATION_CONFIDENCE: Readonly<Record<string, number>> = {
  CALLS: 0.9,
  IMPORTS: 0.9,
  EXTENDS: 0.85,
  IMPLEMENTS: 0.85,
  METHOD_OVERRIDES: 0.85,
  METHOD_IMPLEMENTS: 0.85,
  HAS_METHOD: 0.95,
  HAS_PROPERTY: 0.95,
  ACCESSES: 0.8,
  CONTAINS: 0.95,
};

/**
 * Return the confidence floor for a given relation type.
 * Falls back to 0.5 for unknown types so they are not silently elevated.
 */
const confidenceForRelType = (relType: string | undefined): number =>
  IMPACT_RELATION_CONFIDENCE[relType ?? ''] ?? 0.5;

/**
 * One row of `_runImpactBFS`'s per-depth frontier query, normalized to the seven
 * columns the traversal consumes. The driver hands rows back keyed by name on
 * some paths and positionally on others, so each column keeps the exact
 * named-then-positional fallback the BFS has always used — but reads it once,
 * here, so everything below the normalization sees a single shape.
 */
interface ImpactFrontierEdge {
  /** Reached node id — `caller.id` upstream, `callee.id` downstream. */
  id: string;
  name: unknown;
  type: unknown;
  filePath: string;
  /** `r.type`. Never null: the query filters on `r.type IN $relTypes`. */
  relType: string;
  /** `r.confidence`. May be null; those edges fall back to the per-type floor. */
  confidence: unknown;
  /** `n.id` — the frontier node this edge was reached FROM. */
  sourceId: string;
  /** Indexer evidence, when available. Synthetic type matches are credited separately. */
  reason?: string;
  /** Edge sits in a branch proven dead at index time (`GraphRelationship.staticGated`). */
  staticGated?: boolean;
}

/**
 * Sort rank for the `confidence DESC` leg of {@link compareImpactEdgeStrength}.
 * A null/non-numeric confidence ranks LAST (weakest), so a stored measurement
 * always outranks a missing one. That is the same "keep the strongest evidence"
 * intent the ordering exists for — and stating it here is the point: what an
 * engine does with NULLs inside a DESC sort key is its choice, not ours.
 */
const impactEdgeConfidenceRank = (confidence: unknown): number =>
  typeof confidence === 'number' && Number.isFinite(confidence)
    ? confidence
    : Number.NEGATIVE_INFINITY;

/**
 * `relType ASC, confidence DESC, sourceId ASC` — decides which of several edges
 * reaching the SAME node stamps its `relationType`/`confidence` onto that node's
 * `impacted` entry. Total over those three columns, so the winner is a genuine
 * argmax rather than "whichever row the engine happened to emit first".
 */
function compareImpactEdgeStrength(a: ImpactFrontierEdge, b: ImpactFrontierEdge): number {
  const byType = compareCodeUnits(a.relType, b.relType);
  if (byType !== 0) return byType;
  const aConfidence = impactEdgeConfidenceRank(a.confidence);
  const bConfidence = impactEdgeConfidenceRank(b.confidence);
  if (aConfidence !== bConfidence) return aConfidence > bConfidence ? -1 : 1;
  return compareCodeUnits(a.sourceId, b.sourceId);
}

/**
 * The whole former DB key: `id ASC` then {@link compareImpactEdgeStrength}.
 * Orders the winning edges appended to `impacted` (distinct nodes, so `id` alone
 * decides) and — on the `mode:'pdg'` bridge path only — the edge rows themselves.
 */
function compareImpactFrontierEdges(a: ImpactFrontierEdge, b: ImpactFrontierEdge): number {
  return compareCodeUnits(a.id, b.id) || compareImpactEdgeStrength(a, b);
}

/**
 * Structured logging for *swallowed* query failures — replaces empty catch
 * blocks. The level reflects telemetry severity, NOT a promise about the
 * caller: most callers catch the failure and degrade to a genuinely safe
 * fallback (a usable result, usually with a caller-visible `partial`/`ftsUsed`
 * flag), so these are not operation-level errors and must not log at `error`:
 *
 *  - A benign missing optional table/label/column — a repo analyzed without
 *    processes/communities, or a pre-v3 PDG index lacking the `calleeIds`
 *    column — is a normal configuration, not a failure. Logged at `debug`
 *    (suppressed at the default `info` level; surfaced only when troubleshooting).
 *  - Any other swallowed failure is an unexpected-but-handled degradation:
 *    logged at `warn` so it stays observable without raising a false `error`
 *    alarm that would drown genuine, operation-aborting failures.
 *
 * `error` is intentionally NOT used here — it is reserved for failures that
 * actually abort an operation, which log directly rather than through this
 * best-effort-degradation helper.
 *
 * Contract for callers (#2283 review): only route a failure here when the
 * caller ALSO surfaces the degradation in its result (a `partial` flag,
 * `failed_files`, `traversalComplete:false`, …). A mutating or safety-critical
 * path that would otherwise report success/clean (e.g. `rename` apply, the
 * `detect_changes` safety gate) MUST set that result-level signal — `warn`
 * alone is not a substitute for an honest result.
 */
/**
 * `assertSymbolIdentity` as a predicate, for scans that degrade on a corrupt
 * identity instead of failing the whole call. Same rule, one definition.
 */
function hasSymbolIdentity(id: unknown): id is string {
  try {
    assertSymbolIdentity(id);
    return true;
  } catch {
    return false;
  }
}

function logQueryError(context: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  if (isBenignMissingTableError(err)) {
    logger.debug({ context, err: msg }, 'GitNexus query skipped (missing optional data)');
    return;
  }
  logger.warn({ context, err: msg }, 'GitNexus query failed (degraded)');
}

const isReadOnlyDbError = (err: unknown): boolean => {
  // Walk the `cause` chain (bounded) so a wrapped read-only error (e.g. the
  // pool adapter's `{ cause }` wrapper) is still detected here — this is the
  // copy the MCP cypher handler uses to surface its curated read-only message
  // (#2068 follow-up). Mirrors lbug-adapter's isReadOnlyDbError.
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur != null; depth++) {
    const msg = cur instanceof Error ? cur.message : String(cur);
    if (/read-only database/i.test(msg)) return true;
    cur = cur instanceof Error ? (cur as { cause?: unknown }).cause : undefined;
  }
  return false;
};

/**
 * Per-query latency telemetry for production aggregation (#553).
 *
 * Logged at `debug` level — timing is observability/telemetry, not an
 * error. Operators wanting per-query timing set `GITNEXUS_LOG_LEVEL=debug`
 * (or equivalent). Emitting at `error` level (the original migration
 * artifact) caused alerting rules to fire on every successful query and
 * inflated stderr noise for every MCP/CLI invocation.
 *
 * Emitted via the project logger which routes to stderr — never stdout —
 * because the MCP stdio transport uses stdout exclusively for JSON-RPC
 * responses (#324) and the CLI e2e test `tool output goes to stdout via
 * fd 1` asserts stdout parses cleanly as JSON.
 */
function logQueryTiming(query: string, phases: Record<string, number>): void {
  const totalMs = phases.wall ?? Object.values(phases).reduce((a, b) => a + b, 0);
  const truncated = query.length > 80 ? `${query.slice(0, 80)}…` : query;
  logger.debug({ query: truncated, totalMs, phases }, 'GitNexus query timing');
}

export interface CodebaseContext {
  projectName: string;
  stats: {
    fileCount: number;
    functionCount: number;
    communityCount: number;
    processCount: number;
  };
}

/** Collapse dropped-site boundary notes into an epistemic verdict: any note at
 *  all means the count is a lower bound, none means it is exact (#2744). */
/**
 * Why a count is a lower bound, as a machine-readable split.
 *
 * `epistemic` is a single enum and `boundaries` is prose, so a consumer that is
 * not a human — a coding agent gating its own edits on this result — can tell
 * THAT the answer is short but not WHY, and cannot branch on the difference.
 * The two causes are independent and have opposite remedies:
 *
 * - `receiverTyping` — the analyzer dropped call sites because it could not
 *   establish the receiver's type. A resolver defect. Fixable, and shrinking:
 *   this is the population the structural-receiver work targets.
 * - `dispatchBoundary` — the symbol sits behind an interface with real
 *   consumers or multiple implementations, so callers binding through a DI
 *   container or dynamic dispatch are genuinely untraceable statically. NOT a
 *   defect; a compiler would refuse here too.
 *
 * Collapsing them told the reader "impact may be higher" for both, which made
 * the fixable cause indistinguishable from the irreducible one — and made
 * "the hedge should stop appearing" an unfalsifiable goal, because there was no
 * way to see which producer was still firing.
 *
 * Every field counts MISSING THINGS, never notes. The unit is stated per field
 * because the two producers can only measure at different granularities (see
 * `dispatchBoundary`), and a consumer comparing the numbers has to know which
 * it is holding. Counting notes here is the specific mistake to avoid: there is
 * one note per symbol name / per boundary node, so a note count reports the
 * number of SENTENCES, which has no relation to how much is missing.
 */
export interface EpistemicCauses {
  /** Files whose scope-extraction output is absent from this index. */
  readonly scopeExtractionFiles: number;
  /**
   * Call SITES dropped at index time because the receiver's type could not be
   * established. Unit: call sites, taken from the index's
   * `unresolvedReceiverMembers` summary — the same number the prose note quotes.
   */
  readonly receiverTyping: number;
  /**
   * Call SITES dropped at index time because the invoked name's bindings
   * compete (e.g. an import with a `try/except ImportError` fallback) and the
   * provider declined to pick one. Unit: call sites, taken from the index's
   * `competingBindingDrops` summary — the same number the prose note quotes.
   */
  readonly competingBindings: number;
  /**
   * Unique call sites whose overload or implementation targets were unresolved.
   * Counted once across all queried candidates. A partial/unverified receipt
   * can report zero with a boundary note; zero alone does not prove completeness.
   */
  readonly overloadResolution?: number;
  /**
   * Symbols on or beyond a dispatch boundary that the traversal could not
   * attribute statically: implementations plus interface-level consumers.
   *
   * Unit: SYMBOLS, not call sites — deliberately, because a call-site count is
   * not derivable on this side. The graph does not retain per-site multiplicity
   * for these edges: consumers are counted with `COUNT(DISTINCT other.id)`, and
   * languages that set `collapseMemberCallsByCallerTarget` emit one CALLS edge
   * per (caller, target) pair no matter how many syntactic sites exist. A
   * symbol reachable through two flagged boundary nodes is counted once per
   * node, so this is itself a lower bound.
   *
   * Framework runtime-proxy metadata can prove that impact is incomplete but
   * cannot provide this magnitude, so it contributes a boundary note while
   * leaving this count unchanged.
   *
   * It is still directly comparable in magnitude with `receiverTyping` — both
   * answer "how much is missing" — which `boundaries.length` was not.
   */
  readonly dispatchBoundary: number;
  /**
   * Call sites whose receiver was rooted OUTSIDE the indexed program —
   * `System.out.println`, `fetch(...)`, `os.environ.*`. Reported, but NOT a
   * reason the count is short: there is no in-graph node an edge could have
   * reached, so the analysis is complete for the program as given.
   *
   * Surfaced so "no uncertainty" is distinguishable from "we judged 76 calls to
   * be outside the program". A compiler resolves these against the JDK / BCL /
   * lib.d.ts; lacking those, this number IS the boundary.
   *
   * Unit: call sites — same unit and same source as `receiverTyping`.
   */
  readonly externalBoundary: number;
  /**
   * Interface-satisfaction checks the ANALYZER could not complete, on a
   * boundary this query crossed (#2873). Unit: unjudged (interface, candidate
   * type) pairs.
   *
   * Distinct from every slot above, which count facts the analyzer decided and
   * then could not attribute. This one counts questions it never answered — a
   * type in a required signature had no identity to compare, so no IMPLEMENTS
   * edge was minted and no dispatch boundary exists for the walk to notice. It
   * is the one cause that makes a result short WITHOUT leaving a trace in the
   * graph, which is why it has to be read from the index metadata instead.
   *
   * Zero on any index written before the field existed; that reads the same as
   * "nothing was undecided", and a re-index is what tells the two apart.
   */
  readonly undecidedSatisfaction: number;
  /**
   * Symbols that name this callable in VALUE position rather than calling it
   * (#3399) — a registration table (`bridge.accessor(Element.getNamespaceUri,
   * …)`), a callback argument, a function pointer stored in a field.
   *
   * Unit: SYMBOLS — distinct referrers, the same unit and the same reason as
   * `dispatchBoundary`: the reference edge is per-site but the walk's question
   * is "who else might reach this", and a referrer that names the callable
   * twice is still one place the value escapes from.
   *
   * Kept separate from `dispatchBoundary` even though both describe dispatch
   * the walk cannot follow. That slot counts implementations and
   * interface-level consumers found by the heritage probe; these are neither,
   * and folding them in would tell a consumer branching on the numbers that an
   * interface boundary exists where there is none. The distinction is also the
   * actionable one: a dispatch boundary is irreducible, whereas a callable
   * value CAN often be followed once the language models the store/load that
   * carries it.
   *
   * The reference itself IS modelled — that is what makes it countable. What is
   * missing is the invocation through the value: it happens later, through a
   * struct field, a registry lookup, or comptime reflection, and no CALLS edge
   * connects the eventual call site back to this symbol.
   *
   * Zero when the property-dispatch pass DID synthesize that invocation
   * (`x.<key>()` through a registered object-literal key): the walk followed
   * the registration, so nothing was missed and the result stays `exact`.
   *
   * Also zero — WITH a boundary note — when the probe itself could not run.
   * The note is the signal there; the count is not, which is why a reader must
   * branch on `epistemic` first and read the causes as explanation.
   */
  readonly callableValueReferences: number;
}

type EpistemicBoundary = {
  graph_integrity?: ReturnType<typeof relationshipIntegrityForCaller>;
  epistemic: 'exact' | 'lower-bound';
  boundaries?: string[];
  causes?: EpistemicCauses;
  unresolved?: string;
  anchorLanguages?: readonly string[];
};

function mergeOverloadBoundary(
  existing: EpistemicBoundary,
  overloads: OverloadBoundary,
): EpistemicBoundary {
  if (overloads.notes.length === 0) return existing;
  return {
    ...existing,
    epistemic: 'lower-bound',
    boundaries: [...(existing.boundaries ?? []), ...overloads.notes],
    causes: {
      scopeExtractionFiles: 0,
      receiverTyping: 0,
      competingBindings: 0,
      dispatchBoundary: 0,
      externalBoundary: 0,
      undecidedSatisfaction: 0,
      callableValueReferences: 0,
      ...existing.causes,
      overloadResolution: overloads.sites,
    },
  };
}

/** Fold competing-binding drops found along an impact walk into its result. */
function mergeCompetingBindingBoundary(
  existing: EpistemicBoundary,
  drops: CompetingBindingBoundary,
): EpistemicBoundary {
  if (drops.notes.length === 0) return existing;
  const causes: EpistemicCauses = {
    scopeExtractionFiles: 0,
    receiverTyping: 0,
    competingBindings: 0,
    dispatchBoundary: 0,
    externalBoundary: 0,
    undecidedSatisfaction: 0,
    callableValueReferences: 0,
    ...existing.causes,
  };
  return {
    ...existing,
    epistemic: 'lower-bound',
    boundaries: [...(existing.boundaries ?? []), ...drops.notes],
    causes: { ...causes, competingBindings: causes.competingBindings + drops.competing },
  };
}

function epistemicFrom(dropped: {
  notes: readonly string[];
  sites: number;
  competing: number;
  external: number;
  undecided: number;
  dispatch: number;
  scopeExtraction: number;
  callableValueReferences: number;
}): {
  epistemic: 'exact' | 'lower-bound';
  boundaries?: string[];
  causes?: EpistemicCauses;
} {
  // An index whose only drops were external still reports `exact` — nothing was
  // lost — but carries the boundary count so "complete" is distinguishable from
  // "we judged N calls to leave the program".
  return dropped.notes.length === 0
    ? dropped.external > 0
      ? {
          epistemic: 'exact',
          causes: {
            scopeExtractionFiles: dropped.scopeExtraction,
            receiverTyping: 0,
            competingBindings: 0,
            dispatchBoundary: dropped.dispatch,
            externalBoundary: dropped.external,
            undecidedSatisfaction: 0,
            callableValueReferences: dropped.callableValueReferences,
          },
        }
      : { epistemic: 'exact' }
    : {
        epistemic: 'lower-bound',
        boundaries: [...dropped.notes],
        // SITES, not notes. There is one note per symbol name but it reports N
        // dropped sites, so counting notes would have published `1` next to
        // prose saying `2 call sites` — a consumer branching on the number
        // would read a different magnitude than the human reading the text.
        causes: {
          scopeExtractionFiles: dropped.scopeExtraction,
          receiverTyping: dropped.sites,
          competingBindings: dropped.competing,
          dispatchBoundary: dropped.dispatch,
          externalBoundary: dropped.external,
          undecidedSatisfaction: dropped.undecided,
          callableValueReferences: dropped.callableValueReferences,
        },
      };
}

function scopeExtractionBoundaries(
  summary: unknown,
  receipt: unknown,
): { notes: string[]; files: number } {
  const unknown = {
    notes: [
      'Scope-extraction completeness was not recorded for this index, so actual impact may be higher.',
    ],
    files: 0,
  };
  if (receipt !== 1) return unknown;
  const total = scopeExtractionFailureTotal(summary);
  if (total === undefined) return unknown;
  if (total === 0) return { notes: [], files: 0 };
  return {
    notes: [
      `Scope extraction failed for ${total} ${total === 1 ? 'file' : 'files'} while this index was built. ` +
        `Scope-resolution edges from ${total === 1 ? 'that file are' : 'those files are'} absent, so actual impact may be higher.`,
    ],
    files: total,
  };
}

/**
 * Boundary notes for call sites the analyzer dropped because it could not type
 * their receiver, when the queried symbol's name is among them (#2744).
 *
 * An absent name is uncertain when the in-program summary was truncated. Its
 * omitted-name count cannot establish a dropped-call count for that name.
 * Uncapped summaries and indexes predating the summary add no boundary.
 */
function unresolvedReceiverBoundaries(
  summary: UnresolvedReceiverSummary | undefined,
  symName: string,
): { notes: string[]; sites: number; external: number } {
  if (symName.length === 0) return { notes: [], sites: 0, external: 0 };
  const sites = lookupUnresolvedCallCount(summary, symName);
  const external = lookupExternalCallCount(summary, symName) ?? 0;
  if (sites === undefined) {
    const omittedNames = summary?.omittedNames ?? 0;
    return {
      notes:
        Number.isSafeInteger(omittedNames) && omittedNames > 0
          ? [
              `The unresolved-receiver member summary was truncated, so the dropped-call count ` +
                `for \`${symName}\` cannot be determined. Actual impact may be higher.`,
            ]
          : [],
      sites: 0,
      external,
    };
  }
  return {
    notes: [
      `${sites} call ${sites === 1 ? 'site' : 'sites'} invoking \`${symName}\` ${
        sites === 1 ? 'was' : 'were'
      } dropped at index time because the receiver's type could not be ` +
        `established (e.g. an unresolved constructor, factory or chained ` +
        `expression). Those callers are absent from this result — actual ` +
        `impact may be higher.`,
    ],
    sites,
    external,
  };
}

/**
 * Boundary notes for interface-satisfaction checks the analyzer could not
 * COMPLETE, when the queried symbol is on either side of one (#2873).
 *
 * Matched against both maps because a query arrives from either direction: on
 * the interface itself, or on a candidate implementation — the reported case,
 * and the one no graph probe can find, because the edge that would lead there
 * is precisely what went missing. See `undecided-satisfaction.ts`.
 */
function undecidedSatisfactionBoundaries(
  summary: UndecidedSatisfactionSummary,
  names: readonly string[],
): { notes: string[]; undecided: number } {
  const notes: string[] = [];
  let undecided = 0;
  for (const name of names) {
    const asInterface = lookupCount(summary.counts, name) ?? 0;
    if (asInterface > 0) {
      undecided += asInterface;
      notes.push(
        `\`${name}\` is an interface whose implementors could not be fully determined at ` +
          `index time: ${asInterface} candidate ${asInterface === 1 ? 'type was' : 'types were'} ` +
          `left unjudged because a type in a required signature could not be resolved. ` +
          `Implementations are missing from this result — actual impact may be higher.`,
      );
    }
    const asCandidate = lookupCount(summary.candidateCounts, name) ?? 0;
    if (asCandidate > 0) {
      undecided += asCandidate;
      const one = asCandidate === 1;
      notes.push(
        `\`${name}\` was a candidate implementation for ${asCandidate} ` +
          `${one ? 'interface' : 'interfaces'} the analyzer could not decide, so no ` +
          `IMPLEMENTS edge was recorded and callers dispatching through ` +
          `${one ? 'that interface' : 'those interfaces'} are absent from this result — ` +
          `actual impact may be higher.`,
      );
    }
  }
  return { notes, undecided };
}

/**
 * Boundary evidence for callables named in VALUE position (#3399).
 *
 * `bridge.accessor(Element.getNamespaceUri, null, .{})`, `{ onClick: handler }`,
 * `qsort(xs, n, sz, compareItems)` — each REGISTERS a function somewhere
 * instead of calling it. The registration is modelled (`value-ref` → a USES
 * edge, Kythe `ref` / Joern `METHOD_REF`); the invocation through the stored
 * value is not, because it happens later through a struct field, a registry
 * lookup or comptime reflection.
 *
 * That gap is precisely the first half of `tools.ts`'s definition of
 * `lower-bound` — the walk provably missed callers — and it was previously
 * reported as `exact`. (The second half, a probe that could not run, is what
 * the failure branch below publishes; the contract states both because this
 * function can produce either.) A
 * public DOM accessor bound into a JS bridge table came back LOW/exact with two
 * internal callers, which is worse than no answer: `lower-bound` invites the
 * reader to look further, `exact` tells them not to bother.
 *
 * Counted as DISTINCT REFERRERS rather than sites: the question the count
 * serves is "how many places does this value escape from", and a table that
 * registers the same callable twice is still one table.
 *
 * NOT every value reference is a gap. Where the property-dispatch pass
 * synthesized the invocation side, the walk followed it and the answer stays
 * `exact` — see the second probe below.
 *
 * Three failure modes, three different answers, none of them silence:
 *   - the query cannot run       → hedge, count 0 (a probe that did not answer
 *                                  is not evidence of completeness);
 *   - the query returns nothing  → no hedge (a real, measured zero);
 *   - the reference was followed → no hedge (nothing was missed).
 *
 * The probe reads the edge's `reason`, which is why writer and reader share
 * {@link VALUE_REF_EDGE_REASON}. Language-neutral by construction — every
 * provider that emits a `value-ref` capture participates, and one that emits
 * none simply gets no rows.
 */
async function callableValueReferenceBoundaries(
  lbugPath: string,
  symId: string,
): Promise<{ notes: string[]; referrers: number }> {
  // `COUNT(DISTINCT …)`, not a capped row list. A `LIMIT n` here would make the
  // published cause silently understate a target with more than n
  // registrations — and this number is documented as "how many symbols", so a
  // reader comparing its magnitude against `receiverTyping` would be comparing
  // a truth to a ceiling. Aggregating in the database keeps the work bounded
  // without capping the answer; scalar `sym.id` equality plus an implicit
  // group-by is the shape `countByType` below already relies on.
  //
  // `null`, not `[]`, on failure: see below — an empty result set and an
  // unanswerable query must not be the same value.
  const rows = await executeParameterized(
    lbugPath,
    `MATCH (other)-[r:CodeRelation]->(sym)
     WHERE sym.id = $symId AND r.type = 'USES' AND r.reason = $reason
     RETURN COUNT(DISTINCT other.id) AS cnt`,
    { symId, reason: VALUE_REF_EDGE_REASON },
  ).catch(() => null);

  // A probe that could not run must never read as certainty — the same rule the
  // `loadMeta` read above states, and the whole reason this function exists.
  // Returning zero here would publish `exact` on the strength of a query that
  // never answered.
  if (rows === null) {
    return {
      referrers: 0,
      notes: [
        'The callable-value-reference probe could not be run against this index, so whether ' +
          'this symbol is registered somewhere as a value is unknown. Treat the caller list as ' +
          'incomplete until it can be re-checked.',
      ],
    };
  }
  const referrers = rows.length > 0 ? Number((rows[0] as any).cnt ?? (rows[0] as any)[0] ?? 0) : 0;
  if (!Number.isFinite(referrers) || referrers <= 0) return { notes: [], referrers: 0 };

  // A property-dispatch CALLS edge proves the walk followed a registration.
  // The exclusion is symbol-wide because the graph does not link a synthesized
  // call to its individual registration. This relies on each provider capturing
  // all of a symbol's value references with property keys, or all without.
  // value-ref-dispatchability.test.ts guards that invariant. Mixed registrations
  // would require per-edge evidence or a conservative lower bound.
  const dispatched = await executeParameterized(
    lbugPath,
    `MATCH (other)-[r:CodeRelation]->(sym)
     WHERE sym.id = $symId AND r.type = 'CALLS' AND r.reason = 'property-dispatch'
     RETURN COUNT(r) AS cnt`,
    { symId },
  ).catch(() => null);
  // Failure here is NOT a reason to skip the hedge: we already know a value
  // reference exists, and being unable to prove it was followed leaves the
  // conservative answer standing.
  const dispatchedCount =
    dispatched === null || dispatched.length === 0
      ? 0
      : Number((dispatched[0] as any).cnt ?? (dispatched[0] as any)[0] ?? 0);
  if (Number.isFinite(dispatchedCount) && dispatchedCount > 0) {
    return { notes: [], referrers: 0 };
  }

  const one = referrers === 1;
  return {
    referrers,
    notes: [
      `${referrers} ${one ? 'symbol references' : 'symbols reference'} this callable as a VALUE ` +
        `rather than calling it (a registration table, a callback argument, a stored function ` +
        `pointer). The reference is recorded, but the call made THROUGH that value is not: it is ` +
        `dispatched later from wherever the value is stored. Callers reached that way are absent ` +
        `from this result — actual impact may be higher.`,
    ],
  };
}

export function reindexCheckoutKey(value: string): string {
  const canonical = canonicalizePath(value);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

type ReindexSortRow = { entry: DiscoveredRegistryEntry; key: Buffer };

function groupReindexPathBytes(rows: ReindexSortRow[], offset: number) {
  const buckets = new Map<number, ReindexSortRow[]>();
  for (const row of rows) {
    const digit = row.key[offset] ?? -1;
    const bucket = buckets.get(digit);
    if (bucket) bucket.push(row);
    else buckets.set(digit, [row]);
  }
  return buckets;
}

// Big-endian UTF-16 bytes preserve JavaScript's path order, including surrogate
// pairs, without repeatedly comparing whole paths to assign registry IDs.
function orderReindexRegistrations(entries: DiscoveredRegistryEntry[]): DiscoveredRegistryEntry[] {
  const keyed = entries.map<ReindexSortRow>((entry) => ({
    entry,
    key: Buffer.from(path.resolve(entry.path), 'utf16le').swap16(),
  }));
  const ordered: DiscoveredRegistryEntry[] = [];
  const stack = [{ rows: keyed, byte: 0 }];
  while (stack.length) {
    const { rows, byte } = stack.pop()!;
    if (rows.length < 2 || byte < 0) {
      for (const row of rows) ordered.push(row.entry);
      continue;
    }
    const buckets = groupReindexPathBytes(rows, byte);
    // At most 256 byte values and one end marker. Pop the smallest first.
    for (const digit of [...buckets.keys()].sort((a, b) => b - a)) {
      stack.push({ rows: buckets.get(digit)!, byte: digit < 0 ? -1 : byte + 1 });
    }
  }
  return ordered;
}

/** Per-call extras the MCP server hands to {@link LocalBackend.callTool}. */
export interface McpToolCallContext {
  /** The validated, request-scoped list used by the eval server to select this checkout. */
  reindexTargets?: ReadonlyArray<Pick<RepoListing, 'name' | 'path'>>;
  /** `refresh_index` progress, as the analyze worker reports it (percent 0-100). */
  onProgress?: (percent: number, message: string) => void;
}

/** An error's message as one sentence, so further sentences can follow it. */
function asSentence(err: unknown): string {
  const message = (err instanceof Error ? err.message : String(err)).trim();
  return /[.!?]$/u.test(message) ? message : `${message}.`;
}

interface VectorSearchDiagnostics extends SemanticSearchDiagnostics {
  reason?: string;
  embeddingDims?: number;
  semanticFailed?: boolean;
}

interface RepoHandle {
  id: string; // unique key = repo name (basename)
  name: string;
  repoPath: string;
  storagePath: string;
  lbugPath: string;
  indexedAt: string;
  lastCommit: string;
  remoteUrl?: string;
  stats?: RegistryEntry['stats'];
  /**
   * Branch this handle's index describes (#2106/#3291). The flat/workspace
   * slot keeps the primary checkout name; `applyBranchScope` overwrites it
   * with the pin when serving a `branches[]` sub-index.
   */
  branch?: string;
  /** Pinned `--branch` sub-indexes available for this repo, distinct from the flat workspace slot (#2106/#2354). */
  branches?: BranchSummary[];
  /** Per-tool snapshot; never shared with the registry's cached handle. */
  poolIdentity?: Awaited<ReturnType<typeof statDbIdentity>>;
  generationUnknown?: boolean;
}

export function needsBranchRefresh(
  handle: RepoHandle,
  branch: string,
  flatBranch?: string,
): boolean {
  if (flatBranch === branch) return false;
  // A readable, different label contradicts the cached owner. With no
  // readable label, legacy flat slots still use the cached branch.
  if (handle.branch === branch) return Boolean(flatBranch);
  return !handle.branches?.some((summary) => summary.branch === branch);
}

/** Resolve symlinks for path comparison; falls back to path.resolve on error.
 * Uses `realpathSync.native` (not the pure-JS `realpathSync`) so that Windows
 * 8.3 short names (e.g. RUNNER~1 → runneradmin) are expanded to long form,
 * matching the output of `git rev-parse --show-toplevel`. */
function tryRealpath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** The resolver's `file_path` filter for each kind of hint (path-predicate.ts). */
const FILE_HINT_PREDICATE: Record<FileHintMatch, string> = {
  exact: 'n.filePath = $filePath',
  suffix: '(n.filePath = $filePath OR n.filePath ENDS WITH $fileSuffix)',
  part: 'n.filePath CONTAINS $filePath',
};

/** The linked worktree the process runs in, per registered repository (resolveWorktreeCwd). */
const worktreeRoots = new Map<string, string>();

function worktreeRootOf(repoPath: string): string {
  let root = worktreeRoots.get(repoPath);
  if (root === undefined) {
    // Runs git; process.cwd() does not change, so once per repository.
    root = resolveWorktreeCwd(repoPath, process.cwd());
    worktreeRoots.set(repoPath, root);
  }
  return root;
}

/**
 * An absolute path's place in the repository: relative to the deepest of the
 * registered path, the real path behind it and the linked worktree the process
 * runs in, which can be nested in the checkout. The path's own real path is read only when none holds
 * the path as written, and never for a network or device path (`\\host\…`,
 * `//host/…`): resolving one would open a connection to that host.
 * Exported so tests can pass the worktree root.
 */
export function pathInsideRepo(
  repoPath: string,
  absolutePath: string,
  worktreeRoot: string = worktreeRootOf(repoPath),
): string | undefined {
  const realRepo = tryRealpath(repoPath);
  const roots = [repoPath, realRepo, worktreeRoot];
  // A nested worktree may have been discovered through either spelling of
  // the checkout. Try its equivalent root without opening the supplied path.
  if (realRepo !== repoPath && worktreeRoot !== repoPath) {
    const physical = pathInside(realRepo, worktreeRoot);
    const alias = pathInside(repoPath, worktreeRoot);
    if (physical) roots.push(path.join(repoPath, physical));
    if (alias) roots.push(path.join(realRepo, alias));
  }
  const deepest = (target: string) => {
    let best: string | undefined;
    for (const root of roots) {
      const inside = pathInside(root, target);
      if (inside !== undefined && (best === undefined || inside.length < best.length)) {
        best = inside;
      }
    }
    return best;
  };
  const asWritten = deepest(absolutePath);
  // A foreign absolute path must never be opened relative to the server cwd.
  if (asWritten !== undefined || !path.isAbsolute(absolutePath) || /^[\\/]{2}/.test(absolutePath))
    return asWritten;
  return deepest(tryRealpath(absolutePath));
}

/**
 * Resolve the git diff cwd for detect_changes, auto-detecting linked worktrees.
 *
 * When `launchCwd` is a linked worktree of the same canonical repository as
 * `repoPath` (i.e. `getGitRoot(launchCwd)` differs from `repoPath` but both
 * share the same `getCanonicalRepoRoot`), returns the worktree's git root so
 * that `git diff` sees the correct working directory and index.
 *
 * Returns `repoPath` unchanged in all other cases (non-worktree, git
 * unavailable, unrelated repo).
 *
 * Extracted as a module-level export so tests can pass any `launchCwd` instead
 * of relying on `process.cwd()`, which is fixed to the server launch directory
 * and cannot be changed mid-process.
 */
export function resolveWorktreeCwd(repoPath: string, launchCwd: string): string {
  try {
    // Verify repoPath is a git root before comparing against its canonical
    // root. If getGitRoot returns a different path, repoPath is an arbitrary
    // subdirectory — skip both the linked-worktree guard and auto-detection
    // and fall through to the repoPath fallback.
    const repoGitRoot = getGitRoot(repoPath);
    const repoCanonical =
      repoGitRoot && tryRealpath(repoGitRoot) === tryRealpath(repoPath)
        ? getCanonicalRepoRoot(repoPath)
        : null;

    // Early exit: if repoPath is a linked worktree (differs from its canonical
    // main-checkout root), return it unchanged. Do NOT override it with the
    // server's launch directory — that would silently replace the explicitly-
    // resolved worktree index with the main checkout.
    //
    // getCanonicalRepoRoot returns the main-checkout path for both the checkout
    // and all linked worktrees:
    //   repoPath === canonical → main checkout (auto-detect may fire below)
    //   repoPath !== canonical → linked worktree (return as-is)
    if (repoCanonical && tryRealpath(repoPath) !== tryRealpath(repoCanonical)) {
      return repoPath;
    }

    const launchGitRoot = getGitRoot(launchCwd);
    if (launchGitRoot) {
      // Normalise via realpathSync before comparing so macOS /var → /private/var
      // symlinks (and Windows 8.3 short names) don't create false mismatches.
      const realLaunch = tryRealpath(launchGitRoot);
      const realRepo = tryRealpath(repoPath);
      if (realLaunch !== realRepo) {
        const launchCanonical = getCanonicalRepoRoot(launchCwd);
        // Use tryRealpath on both canonical values for cross-platform safety.
        if (
          launchCanonical &&
          repoCanonical &&
          tryRealpath(launchCanonical) === tryRealpath(repoCanonical)
        ) {
          return launchGitRoot;
        }
      }
    }
  } catch {
    // Best-effort; fall through to repoPath.
  }
  return repoPath;
}

/**
 * Changed symbols listed in one `detect_changes` result.
 *
 * The cap applies to the `changed_symbols` ARRAY only: `summary.changed_count`
 * still reports every symbol the run observed, and a capped result says so in
 * `truncated`. It bounds that one array, not the whole payload —
 * `affected_processes` and each entry's `changed_steps` are driven by the full
 * symbol set, not by this cap, so a repo-wide diff can still return a large
 * result.
 */
const DETECT_CHANGES_MAX_LISTED_SYMBOLS = 1000;

/**
 * Hard cap on `omitted_untracked_sources` returned by `detect_changes` in MCP
 * and CLI payloads (mirrors the CLI's 10-path preview). When exceeded, the full
 * total is still reported in `omitted_untracked_sources_count` so clients can
 * render `… (+N)` without sending multi-kilobyte path arrays.
 */
const DETECT_CHANGES_MAX_OMITTED_UNTRACKED = 10;

interface UntrackedProbeResult {
  sources?: string[];
  total?: number;
  failed: boolean;
}

/**
 * Shared untracked-source probe for `detect_changes` (`scope === 'all'`).
 * Filters to indexed source files, sorts deterministically, and caps the
 * listed array while preserving the full count. Fails closed (`failed: true`)
 * when git status could not run.
 */
async function probeUntrackedSources(
  diffCwd: string,
  isIndexedSourceFile?: (filePath: string) => boolean,
): Promise<UntrackedProbeResult> {
  const untracked = listUntrackedPaths(diffCwd);
  if (untracked === null) return { failed: true };
  if (untracked.length === 0) return { failed: false };
  const filterSource = isIndexedSourceFile ?? (await loadQueryProviders()).isIndexedSourceFile;
  const scripts = await untrackedScripts(
    diffCwd,
    untracked.filter((file) => !filterSource(file) && isShebangCandidate(file)),
  );
  const matched = [...untracked.filter(filterSource), ...scripts].sort(compareCodeUnits);
  if (matched.length === 0) return { failed: false };
  return {
    failed: false,
    sources: matched.slice(0, DETECT_CHANGES_MAX_OMITTED_UNTRACKED),
    total: matched.length,
  };
}

/** The extensionless `files` that are source by content, or that cannot be read to tell. */
async function untrackedScripts(cwd: string, files: readonly string[]): Promise<string[]> {
  if (files.length === 0) return [];
  const { getLanguageForFileContent } = await import('../../core/ingestion/languages/index.js');
  // `listUntrackedPaths` names files from the repository root.
  const root = getGitRoot(cwd) ?? cwd;
  const heads = await mapConcurrent(
    files,
    (file) => readFileHead(path.join(root, file)).catch(() => null),
    { concurrency: 16 },
  );
  return files.filter((file, i) => {
    const head = heads[i];
    return typeof head !== 'string' || getLanguageForFileContent(file, head) !== null;
  });
}

/** One row of the `detect_changes` hunk→symbol query (see `detectChanges`). */
interface ChangedSymbolRow {
  diffPath: string;
  id: string;
  name: string;
  type: string;
  filePath: string;
  startLine: number;
  endLine: number;
}

/**
 * One row of the `detect_changes` symbol→process query (see `detectChanges`).
 *
 * Keyed by the query's `AS` aliases, like `ChangedSymbolRow` above and the wiki
 * row types (`core/wiki/graph-queries.ts`): the pool adapter returns
 * `getAll()`'s `Record<string, LbugValue>`, so a row has alias keys and never
 * the positional ones an older adapter offered.
 */
interface ProcessRow {
  nodeId: string;
  pid: string;
  label: string;
  processType: string;
  stepCount: number;
  step: number;
}

interface ProcessSummary {
  id: string;
  label: string;
  heuristicLabel: string;
  processType: string;
  stepCount: number;
}

export function buildDetectChangesDiffArgs(scope: string, baseRef?: string): string[] | null {
  const selection = resolveDetectChangesScope(scope, baseRef);
  return 'error' in selection ? null : detectChangesDiffArgs(selection);
}

/**
 * What scopes `all` and `staged` compare with: `HEAD`, or the empty tree while
 * the current branch has no commit, so every tracked file counts as added.
 * A broken `HEAD` stays `HEAD`, and the diff reports Git's error.
 */
function detectChangesBase(
  cwd: string,
  execFileSync: typeof import('node:child_process').execFileSync,
): string {
  try {
    // Fails on a detached HEAD, and when Git cannot read the branch ref.
    const branch = execFileSync('git', ['symbolic-ref', '--quiet', 'HEAD'], {
      cwd,
      encoding: 'utf-8',
      maxBuffer: 1024 * 1024,
      timeout: 15_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!branch.startsWith('refs/heads/')) return 'HEAD';
    try {
      // Looks up this exact ref. `rev-parse HEAD` would fall back to a tag named HEAD.
      execFileSync('git', ['show-ref', '--verify', '--quiet', branch], {
        cwd,
        encoding: 'utf-8',
        maxBuffer: 1024 * 1024,
        timeout: 15_000,
        windowsHide: true,
        stdio: 'ignore',
      });
      return 'HEAD';
    } catch (error) {
      // 1 means the branch does not exist yet; anything else is a broken ref.
      if ((error as { status?: number | null }).status !== 1) return 'HEAD';
    }
    // Ask Git for the id: it differs between SHA-1 and SHA-256 repositories.
    return execFileSync('git', ['hash-object', '-t', 'tree', '--stdin'], {
      cwd,
      encoding: 'utf-8',
      maxBuffer: 1024 * 1024,
      timeout: 15_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'HEAD';
  }
}

function detectChangesDiffArgs(selection: DetectChangesSelection, base = 'HEAD'): string[] {
  // The prefix flags pin the `a/` + `b/` forms `parseDiffHunks` matches on.
  // Without them git honours the user's config: `diff.noprefix` emits
  // `+++ file` and `diff.mnemonicPrefix` emits `+++ w/file`, either of which
  // parses to ZERO files — the user's git config silently turning the
  // pre-commit gate into "No changes detected." (#2915). Use the src/dst pair,
  // not `--default-prefix`, which needs git >= 2.42. `--no-ext-diff` stops a
  // configured external diff driver from replacing the unified output we parse.
  const args = [
    // Before the subcommand: default core.quotePath C-quotes non-ASCII so
    // `diff --git` / `+++` tokens no longer match the unquoted `a/` `b/` forms
    // the parser also accepts. The parser still decodes quoted tokens; this
    // pin keeps production git from emitting them.
    '-c',
    'core.quotePath=false',
    'diff',
    '--ignore-cr-at-eol',
    '--no-ext-diff',
    // color.ui=always prefixes `+++ b/` with ANSI, so parseDiffHunks sees zero
    // files and the CLI used to print a clean "No changes detected." (#3131).
    '--color=never',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--inter-hunk-context=0',
  ];
  switch (selection.scope) {
    case 'staged':
      // Git compares with HEAD by itself; name the base only when it is another one.
      return [...args, '--staged', '-U0', ...(base === 'HEAD' ? [] : [base, '--'])];
    case 'all':
      return [...args, '-U0', base, '--'];
    case 'compare':
      return [...args, '-U0', '--end-of-options', selection.baseRef, '--'];
    case 'unstaged':
      // Preserve the exact staged blob for line mapping even if the index moves.
      return [...args, '--full-index', '-U0'];
  }
}

/**
 * The two sides of a detect_changes diff as Git object prefixes (`HEAD`, `:0`
 * for the index, a commit), where `undefined` is the working tree. Compare
 * ranges are resolved by Git itself, so `A..B`, `A...B` and `C^!` all match
 * the diff it produced.
 */
function detectChangesImages(
  selection: DetectChangesSelection,
  base: string,
  cwd: string,
  execFileSync: typeof import('node:child_process').execFileSync,
): { before?: string; after?: string } {
  switch (selection.scope) {
    case 'unstaged':
      return { before: ':0', after: undefined };
    case 'staged':
      return { before: base, after: ':0' };
    case 'all':
      return { before: base, after: undefined };
    case 'compare': {
      // `base_ref` never starts with `-` (resolveDetectChangesScope).
      const revs = execFileSync('git', ['rev-parse', selection.baseRef], {
        cwd,
        encoding: 'utf-8',
        maxBuffer: 1024 * 1024,
        timeout: 15_000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .split('\n')
        .filter(Boolean);
      const negative = revs.find((rev) => rev.startsWith('^'));
      const positive = revs.find((rev) => !rev.startsWith('^'));
      return negative ? { before: negative.slice(1), after: positive } : { before: positive };
    }
  }
}

/** `<sha> <type> <size>` of a present object; undefined for `<name> missing` and the like. */
function batchHeader(line: string): { blob: boolean; size: number } | undefined {
  const header = /^[0-9a-f]{40,64} (\S+) (\d+)$/.exec(line);
  return header ? { blob: header[1] === 'blob', size: Number(header[2]) } : undefined;
}

/** One `git cat-file --batch` reply body; keeps only the first SHEBANG_HEAD_BYTES of a blob. */
class BatchBody {
  /** The body is followed by a newline that is not part of the content. */
  left: number;
  private readonly parts: Buffer[] = [];
  private kept = 0;
  private readonly limit: number;

  constructor(
    private readonly blob: boolean,
    size: number,
  ) {
    this.left = size + 1;
    this.limit = Math.min(size, SHEBANG_HEAD_BYTES);
  }

  /** Consumes this body's bytes from the start of `data` and returns the rest. */
  consume(data: Buffer): Buffer {
    const take = Math.min(this.left, data.length);
    if (this.blob && this.kept < this.limit) {
      const part = data.subarray(0, Math.min(take, this.limit - this.kept));
      this.parts.push(part);
      this.kept += part.length;
    }
    this.left -= take;
    return data.subarray(take);
  }

  head(): string | undefined {
    return this.blob ? Buffer.concat(this.parts).toString('utf8') : undefined;
  }
}

/**
 * The first SHEBANG_HEAD_BYTES of each Git blob (`HEAD:path`, `:0:path`), read
 * through one `git cat-file --batch`. `undefined` means Git reported no file
 * there (an added or deleted side, a submodule); `null` means there was no
 * answer (Git failed or was cut off), so the side is unknown.
 */
async function readGitBlobHeads(
  cwd: string,
  objects: readonly string[],
): Promise<(string | null | undefined)[]> {
  const heads: (string | null | undefined)[] = objects.map(() => null);
  // The batch protocol is line-based; a name with a newline cannot be asked for.
  const asked = objects.flatMap((object, i) => (object.includes('\n') ? [] : [i]));
  if (asked.length === 0) return heads;
  const { spawn } = await import('node:child_process');
  return new Promise((resolve) => {
    const git = spawn('git', ['cat-file', '--batch'], {
      cwd,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 60_000,
    });
    let pending: Buffer = Buffer.alloc(0);
    let next = 0; // position in `asked` of the reply being read
    let body: BatchBody | undefined;
    git.stdout.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (next < asked.length) {
        if (!body) {
          const end = pending.indexOf(0x0a);
          if (end < 0) return;
          const header = batchHeader(pending.subarray(0, end).toString());
          pending = pending.subarray(end + 1);
          if (!header) {
            heads[asked[next++]] = undefined;
            continue;
          }
          body = new BatchBody(header.blob, header.size);
        }
        pending = body.consume(pending);
        if (body.left > 0) return;
        heads[asked[next++]] = body.head();
        body = undefined;
      }
    });
    git.on('error', () => resolve(heads));
    git.on('close', () => resolve(heads));
    git.stdin.on('error', () => {});
    git.stdin.end(asked.map((i) => objects[i]).join('\n') + '\n');
  });
}

/**
 * Length of the path-derived suffix appended to a colliding repo id.
 * Exported so tests can pin the suffix shape without re-deriving the
 * literal; see `assignRepoId()` and the hashed-id resolution tier (#1658).
 *
 * Note: base64url is an *encoding*, not a hash — it preserves byte order, so
 * two paths that share a long common prefix (sibling clones under one parent)
 * collapse to the same sliced suffix. `assignRepoId()` keeps the legacy
 * base64url suffix only for the first colliding duplicate (id compatibility)
 * and falls back to a content hash of the resolved path on a real collision
 * (#2054).
 */
export const REPO_ID_HASH_LENGTH = 6;

interface TraceParams {
  from?: string;
  from_uid?: string;
  from_file?: string;
  to?: string;
  to_uid?: string;
  to_file?: string;
  maxDepth?: number;
  includeTests?: boolean;
}

interface ImpactParams {
  target: string;
  target_uid?: string;
  file_path?: string;
  kind?: string;
  direction: 'upstream' | 'downstream';
  /**
   * Blast-radius engine (KTD1/KTD5). Absent / `undefined` / `'callgraph'` →
   * the unchanged inter-procedural symbol→symbol BFS. `'pdg'` → the opt-in,
   * intra-procedural Program Dependence Graph traversal (`_runImpactPDG`).
   * Validated in `_impactImpl`; any other value is a hard `{ error }`.
   */
  mode?: ImpactMode;
  /**
   * Statement anchor for `mode:'pdg'` (1-based source line). When provided, the
   * PDG traversal seeds the dependence slice on the BasicBlock(s) at THIS line
   * within the target symbol — answering "what statements depend on the code at
   * line N?" — instead of the whole-symbol seed (which is empty for a function,
   * since its intra-procedural reach stays inside its own blocks). Only
   * meaningful with `mode:'pdg'`; rejected for `mode:'callgraph'`.
   */
  line?: number;
  maxDepth?: number;
  crossDepth?: number;
  relationTypes?: string[];
  includeTests?: boolean;
  minConfidence?: number;
  limit?: number;
  offset?: number;
  summaryOnly?: boolean;
}

/** One route in an `api_impact` result. `executionFlows` are process names. */
interface ApiImpactRoute {
  route: string;
  method: string | null;
  handler: string;
  runtimeEvidence: {
    confirmed: boolean;
    source?: string;
    status?: string;
  };
  responseShape: { success: string[]; error: string[] };
  middleware: string[];
  middlewareDetection?: 'partial';
  middlewareNote?: string;
  consumers: Array<{ name: string; file: string; accesses: string[]; attributionNote?: string }>;
  /**
   * Callers of the function that sends the request, one level up (#3644).
   * Present only when a FETCHES edge names that function; an index built before
   * the attribution has none. Direct consumer files and the handler file are
   * left out, so an entry is a file the direct count does not already cover.
   */
  indirectConsumers?: ApiImpactIndirectConsumer[];
  mismatches?: Array<{
    consumer: string;
    field: string;
    reason: string;
    confidence: 'high' | 'low';
  }>;
  executionFlows: string[];
  impactSummary: {
    directConsumers: number;
    affectedFlows: number;
    riskLevel: 'LOW' | 'MEDIUM' | 'HIGH';
    warning?: string;
    epistemic?: 'lower-bound';
    unverifiedConsumers?: number;
    boundaries?: string[];
    /** Distinct files among `indirectConsumers`; not part of `riskLevel`. */
    indirectConsumers?: number;
  };
}

interface ApiImpactIndirectConsumer {
  name: string;
  file: string;
  /** Name of the requesting function this caller reaches the route through. */
  via: string;
}

/** A CALLS edge into one of the requesting functions a FETCHES reason names. */
interface RequestFunctionCaller {
  viaId: string;
  viaName: string;
  name: string;
  filePath: string;
}

/**
 * The one-level callers of a route's requesting functions that the direct
 * consumer list does not already cover. `undefined` when no consumer edge of
 * the route names a requesting function, so the field stays absent instead of
 * claiming an empty result the index could not have produced.
 */
function indirectConsumersOf(
  route: {
    filePath: string;
    consumers: Array<{ filePath: string; viaSymbolIds?: string[] }>;
  },
  callersByVia: ReadonlyMap<string, RequestFunctionCaller[]>,
): ApiImpactIndirectConsumer[] | undefined {
  const directFiles = new Set(route.consumers.map((c) => c.filePath));
  const seen = new Set<string>();
  const out: ApiImpactIndirectConsumer[] = [];
  let attributed = false;
  for (const consumer of route.consumers) {
    for (const viaId of consumer.viaSymbolIds ?? []) {
      attributed = true;
      for (const caller of callersByVia.get(viaId) ?? []) {
        if (caller.filePath === route.filePath || directFiles.has(caller.filePath)) continue;
        const key = `${caller.filePath}\u0000${caller.name}\u0000${caller.viaName}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ name: caller.name, file: caller.filePath, via: caller.viaName });
      }
    }
  }
  if (!attributed) return undefined;
  return out.sort(
    (a, b) =>
      compareCodeUnits(a.file, b.file) ||
      compareCodeUnits(a.name, b.name) ||
      compareCodeUnits(a.via, b.via),
  );
}

interface RouteRuntimeEvidence {
  runtimeConfirmed: boolean;
  runtimeSource: string | null;
  runtimeStatus: string | null;
}

const routeRuntimeEvidence = (route: RouteRuntimeEvidence) => ({
  confirmed: route.runtimeConfirmed,
  ...(route.runtimeSource === null ? {} : { source: route.runtimeSource }),
  ...(route.runtimeStatus === null ? {} : { status: route.runtimeStatus }),
});

/** An index built before a Route column existed lacks it; the query retries without. */
const isMissingRouteOptionalPropertyError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);
  return (
    ['runtimeConfirmed', 'runtimeSource', 'runtimeStatus', 'unverifiedConsumers'].some((property) =>
      message.includes(property),
    ) &&
    (/cannot find property/i.test(message) ||
      /property .* does not exist/i.test(message) ||
      /property .* not found/i.test(message))
  );
};

/**
 * `api_impact` is polymorphic by match count: a single matched route returns the
 * route object directly; two or more return the wrapped `{ routes, total }`
 * form; any guard failure returns `{ error }`.
 */
type ApiImpactResult =
  | ApiImpactRoute
  | { routes: ApiImpactRoute[]; total: number }
  | { error: string };

/**
 * One repository entry as returned by {@link LocalBackend.listRepos} and in each
 * `list_repos` page. Named so the `listRepos`/`listReposPage` return types read
 * clearly instead of an opaque `Awaited<ReturnType<…>>` expression.
 */
export interface RepoListing {
  name: string;
  path: string;
  indexedAt: string;
  lastCommit: string;
  remoteUrl?: string;
  stats?: any;
  staleness?: StalenessPayload;
  siblings?: Array<{ name: string; path: string; lastCommit: string }>;
  /** Primary/flat branch name, when known (#2106). */
  branch?: string;
  /** Pinned `--branch` sub-indexes available for this repo, distinct from the flat workspace slot (#2106/#2354). */
  branches?: Array<Omit<BranchSummary, 'stats'>>;
  storagePath?: string;
  contentRetention?: 'full' | 'symbol' | 'none';
  sourceAvailable?: boolean;
}

type DiscoveryHandle = RepoHandle & Pick<RepoListing, 'contentRetention'>;

/** Continuation metadata for the paginated `list_repos` MCP tool (#2119). */
export interface ListReposPagination {
  /** Total repositories across all pages. */
  total: number;
  /** Effective page size used (equals the requested limit; out-of-range is rejected, not clamped). */
  limit: number;
  /** Offset this page started at. */
  offset: number;
  /** Number of repositories actually returned in this page. */
  returned: number;
  /** True when more repositories remain past this page. */
  hasMore: boolean;
  /** Offset to request next; present only when `hasMore` is true. */
  nextOffset?: number;
}

/**
 * Validate and normalise `list_repos` pagination arguments.
 *
 * @internal Exported for unit testing; not part of the public API surface.
 *
 * There is NO MCP-SDK-level enforcement of a tool's advertised `inputSchema`
 * (the SDK validates only the JSON-RPC envelope), and `callTool` is reachable
 * directly, so the backend is the real validation boundary. Malformed values —
 * non-number, `NaN`, non-integer, `limit < 1`, `limit > maxLimit`, or
 * `offset < 0` — are REJECTED with a clear error. `limit` is bounded but NOT
 * silently clamped: an over-max value throws (symmetric with the other bounds)
 * so a client never receives a smaller page than it asked for without knowing.
 * An omitted value (only `undefined`) falls back to the default.
 */
export function parseListReposPagination(
  params: { limit?: unknown; offset?: unknown } | null | undefined,
  opts: { defaultLimit: number; maxLimit: number },
): { limit: number; offset: number } {
  const requireInt = (value: unknown, field: string, min: number, max?: number): number => {
    const valid =
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= min &&
      (max === undefined || value <= max);
    if (!valid) {
      const bound = max === undefined ? `>= ${min}` : `between ${min} and ${max}`;
      throw new Error(
        `list_repos: "${field}" must be an integer ${bound} (received ${JSON.stringify(value)})`,
      );
    }
    return value;
  };

  let limit = opts.defaultLimit;
  if (params?.limit !== undefined) {
    limit = requireInt(params.limit, 'limit', 1, opts.maxLimit);
  }

  let offset = 0;
  if (params?.offset !== undefined) {
    offset = requireInt(params.offset, 'offset', 0);
  }

  return { limit, offset };
}

/**
 * query() page bounds. Schema min/max is advisory — callTool does not enforce
 * inputSchema — so the backend rejects out-of-range values the same way
 * parseListReposPagination / pdg_query do (reject, not clamp).
 */
function describeBoundValue(raw: unknown): string {
  try {
    return JSON.stringify(raw) ?? String(raw);
  } catch {
    return typeof raw === 'bigint' ? `${raw}n` : Object.prototype.toString.call(raw);
  }
}

function parseQueryPageBound(
  value: unknown,
  field: 'limit' | 'max_symbols',
  fallback: number,
  max: number,
): { ok: true; value: number } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: fallback };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    return {
      ok: false,
      error: `Invalid "${field}": expected an integer in [1, ${max}], got ${describeBoundValue(value)}.`,
    };
  }
  return { ok: true, value };
}

function parseChainDepth(
  value: unknown,
): { ok: true; value: number } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: 0 };
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > CONTEXT_CHAIN_MAX_DEPTH
  ) {
    return {
      ok: false,
      error: `Invalid "chain_depth": expected an integer in [0, ${CONTEXT_CHAIN_MAX_DEPTH}], got ${describeBoundValue(value)}.`,
    };
  }
  return { ok: true, value };
}

function routeEnrichmentKey(method: string | undefined, url: string): string {
  return method ? `${method}:${url}` : url;
}

/**
 * #2655: a tool result can carry a `staleness` field only if it is a plain
 * object that isn't an error envelope and doesn't already carry one. Raw-array
 * results (non-tabular `cypher` rows) are excluded because the CLI's `--limit`
 * and other consumers branch on `Array.isArray`, so wrapping them would break
 * that contract. Shared by `attachToolStaleness` and the dispatch site, which
 * uses it to skip the freshness `git` spawn for results that can't carry it.
 */
function canCarryStaleness(result: unknown): result is Record<string, unknown> {
  return (
    result !== null &&
    typeof result === 'object' &&
    !Array.isArray(result) &&
    !('error' in result) &&
    !('staleness' in result)
  );
}

/**
 * #2655: attach a non-blocking `staleness` signal to a tool result. Only ever
 * ADDS a field to a carryable object result (see {@link canCarryStaleness}) —
 * it never changes an existing result's shape.
 *
 * #3291: `ref` names the index the answer came from. Supplying it switches the
 * payload to the ref-carrying form, which reports every status — including
 * `current` and `unknown` — because that one added key is the only place a tool
 * result can say WHICH index answered. Absence used to be the freshness signal
 * here; it could not distinguish a current index of the default branch from a
 * current index of some feature branch, since `current` is a statement about a
 * ref rather than about the repository.
 *
 * With no `ref` the pre-#3291 behaviour is unchanged: absent for `current`,
 * `diverged` attached as a positive finding that the index is not at HEAD, and
 * `unknown` withheld as noise (#3256). A missing `info` still attaches nothing
 * either way, which is what keeps a failed freshness probe non-fatal.
 */
export function attachToolStaleness(
  result: unknown,
  info: StalenessInfo | undefined,
  ref?: IndexedRef,
): unknown {
  const staleness = stalenessPayload(info, ref ? { ref } : {});
  if (!staleness || !canCarryStaleness(result)) {
    return result;
  }
  return { ...result, staleness };
}

/** Optional metadata must not prevent a healthy native index from answering. */
async function loadOptionalMeta(storagePath: string) {
  try {
    return await loadMeta(storagePath);
  } catch {
    return null;
  }
}

/** tri-review Residual-2: see `LocalBackend.lastObservedPoolState`'s doc comment. */
interface PoolObservedState {
  indexedAt?: string;
  dbIdentity: Awaited<ReturnType<typeof statDbIdentity>>;
  ftsStatus?: string;
  ref?: IndexedRef;
  generationUnknown?: boolean;
  awaitingMetadata?: boolean;
  diskIndexedAt?: string;
  metadata?: Awaited<ReturnType<typeof loadMeta>>;
}

export class BranchNotIndexedError extends Error {}

/** The line fields of one symbol position in a `trace` result. */
interface TraceLines {
  startLine?: number | null;
  endLine?: number | null;
}

/** Where a `trace` result carries symbol positions. */
interface TraceLineFields {
  from?: TraceLines;
  to?: TraceLines;
  hops?: TraceLines[];
  furthest?: TraceLines | null;
  candidates?: TraceLines[];
}

function withDisplayLines(position: TraceLines): TraceLines {
  const shown: TraceLines = { ...position };
  if (typeof shown.startLine === 'number') shown.startLine = toDisplayLine(shown.startLine);
  if (typeof shown.endLine === 'number') shown.endLine = toDisplayLine(shown.endLine);
  return shown;
}

/**
 * `trace` reads symbol lines from the graph, where they are 0-based. Present
 * them 1-based like `context`, `query` and `impact` (#2377): both endpoints,
 * every hop, the furthest symbol of a no_path and the candidates of an
 * ambiguous endpoint.
 */
function traceWithDisplayLines(result: TraceLineFields): TraceLineFields {
  const shown: TraceLineFields = { ...result };
  if (shown.from) shown.from = withDisplayLines(shown.from);
  if (shown.to) shown.to = withDisplayLines(shown.to);
  if (shown.furthest) shown.furthest = withDisplayLines(shown.furthest);
  if (shown.hops) shown.hops = shown.hops.map((hop) => withDisplayLines(hop));
  if (shown.candidates) {
    shown.candidates = shown.candidates.map((candidate) => withDisplayLines(candidate));
  }
  return shown;
}

/**
 * The text of one Markdown table cell. A literal `|` ends a cell, so one
 * inside a column name or a value (a union type or `||` in a symbol's
 * `content`) is written `\|`. Backslashes right before it are doubled: left
 * alone, the last one would escape ours and the pipe would end the cell again.
 */
function escapeTablePipes(text: string): string {
  if (!text.includes('|')) return text;
  let escaped = '';
  let backslashes = 0;
  for (const char of text) {
    escaped += char === '|' ? '\\'.repeat(backslashes) + String.raw`\|` : char;
    backslashes = char === '\\' ? backslashes + 1 : 0;
  }
  return escaped;
}

export class LocalBackend {
  // A selected handle belongs to one request. Reuse its metadata across
  // freshness, retention and completeness checks without retaining it forever.
  private readonly toolMetadata = new WeakMap<
    RepoHandle,
    Promise<Awaited<ReturnType<typeof loadMeta>>>
  >();

  private readToolMetadata(repo: RepoHandle): Promise<Awaited<ReturnType<typeof loadMeta>>> {
    let pending = this.toolMetadata.get(repo);
    if (!pending) {
      pending = loadOptionalMeta(path.dirname(repo.lbugPath)).then((meta) => {
        if (!meta) return null;
        if (
          (meta.graphPath !== undefined || meta.graphGeneration) &&
          !metadataMatchesGraph(path.dirname(repo.lbugPath), meta, repo.lbugPath)
        ) {
          // A newer immutable path was published after this request resolved
          // its handle. Keep the old reader's metadata, never mix generations.
          const previous = this.lastObservedPoolState.get(repo.lbugPath);
          if (previous?.metadata) return previous.metadata;
          repo.generationUnknown = true;
          return null;
        }
        // Readers never use ingestion manifests. Do not keep their per-file
        // hashes/cache keys or pending embedding IDs in an opened snapshot.
        return {
          ...meta,
          fileHashes: undefined,
          cacheKeys: undefined,
          embeddingCheckpoint: meta.embeddingCheckpoint
            ? { ...meta.embeddingCheckpoint, pendingNodeIds: undefined, recovery: undefined }
            : undefined,
        };
      });
      this.toolMetadata.set(repo, pending);
    }
    return pending;
  }

  private static readonly TOOL_STALENESS_TTL_MS = 5000;
  private repos: Map<string, RepoHandle> = new Map();
  private readonly discoveryMetadata = new DiscoveryMetadataCache();
  private registryRefreshSequence = 0;
  private publishedRegistryRefresh = 0;
  private contextCache: Map<string, CodebaseContext> = new Map();
  private initializedRepos: Set<string> = new Set();
  private reinitPromises: Map<string, Promise<void>> = new Map();
  // #2655: commit-behind freshness for the hot read tools. Stores the IN-FLIGHT
  // promise (not just a timestamp) so N concurrent tool calls arriving before
  // the first `git rev-list` resolves share one subprocess instead of each
  // spawning their own; the resolved value is reused for TOOL_STALENESS_TTL_MS.
  // Keyed by lbugPath — NOT repoPath — because flat
  // and branch handles for one repo share a repoPath but carry different
  // lastCommit values, so a repoPath key would serve one handle's freshness for
  // the other. Shared graphs can serve several checkouts, so the generation
  // also identifies the repoPath whose HEAD is measured.
  private toolStalenessCache: Map<
    string,
    { at: number; generation: string; value: Promise<StalenessInfo> }
  > = new Map();
  // tri-review Residual-2: consolidates what were three parallel per-poolKey
  // Maps (lastObservedIndexedAt / lastObservedDbIdentity / lastObservedFtsStatus)
  // touched in lockstep at every call site below — one Map, one delete, one
  // shape. Keyed by lbugPath (not stored on the repo handle) because branch
  // handles are produced fresh by applyBranchScope on every resolveRepo call,
  // so mutating the handle would not persist across calls and the staleness
  // check would reinit forever (#2106).
  //   - `indexedAt`: last meta.indexedAt observed for an open pool.
  //   - `dbIdentity`: file identity of the lbug the pool last opened (#2614 F1)
  //     — an atomic swap or in-place incremental changes the inode; reiniting
  //     on that covers the window where meta.indexedAt hasn't caught up (and
  //     the incremental case), so a rebuilt index is never served stale even
  //     when the stamp looks current.
  //   - `ftsStatus`: last meta.capabilities.fts.status observed (#2767).
  //     `--repair-fts` intentionally never restamps `indexedAt` (it doesn't
  //     regenerate the graph), so this is the dedicated signal a warm session
  //     uses to notice a repair — independent of the file-identity heuristic,
  //     which the repair path also triggers but only incidentally.
  private lastObservedPoolState: Map<string, PoolObservedState> = new Map();
  /** Merge-patch one poolKey's observed state, preserving fields not passed. */
  private setObservedState(poolKey: string, patch: Partial<PoolObservedState>): void {
    const current = this.lastObservedPoolState.get(poolKey) ?? { dbIdentity: null };
    this.lastObservedPoolState.set(poolKey, { ...current, ...patch });
  }
  private groupToolSvc: GroupService | null = null;
  /**
   * One-shot stderr warnings for sibling-clone drift, keyed by
   * `${repoId}|${cwdGitRoot}`. Without this guard every tool call
   * from inside a sibling clone would print the same warning,
   * making MCP stderr unreadable.
   */
  private warnedSiblingDrift: Set<string> = new Set();

  /**
   * One-shot stderr guards for distinct VECTOR load and index-query failures.
   * Keeping them separate preserves both diagnostics across semanticSearch calls
   * without repeating either on hot paths.
   */
  private warnedVectorLoadFailed = false;
  private warnedVectorQueryFailed = false;

  /**
   * One-shot warning when a pruned or Node-unloadable optional embedding stack
   * (#2370/#2372) forces semantic search to fall back to BM25 — so the
   * degradation is visible once instead of silent.
   */
  private warnedMissingEmbeddingStack = false;
  private warnedSemanticSearchError = false;
  private warnedSemanticMetadataError = false;
  private warnedNoEmbeddingVectors = false;

  /**
   * Cross-repo group tools (CLI). Shares logic with MCP `group_*` handlers.
   */
  getGroupService(): GroupService {
    if (!this.groupToolSvc) {
      const port: GroupToolPort = {
        resolveRepo: (p) => this.resolveRepo(p),
        impact: (r, p) => this.impact(r as RepoHandle, p),
        query: (r, p) => this.query(r as RepoHandle, p),
        impactByUid: (id, uid, d, o) => this.impactByUid(id, uid, d, o),
        context: (r, p) => this.context(r as RepoHandle, p),
        trace: (r, p) => this.traceForGroup(r as RepoHandle, p),
        resolveSymbol: (r, q) => this.resolveSymbolForGroup(r as RepoHandle, q),
        pdgFlows: (r, anchor, opts) => this.pdgFlowsForGroup(r as RepoHandle, anchor, opts),
      };
      this.groupToolSvc = new GroupService(port);
    }
    return this.groupToolSvc;
  }

  /**
   * Adapt local `trace` to the group port. The assembled group/cross-repo trace
   * presents 1-based endpoints (via resolveSymbolForGroup), and `trace` presents
   * its hop lines 1-based too, so one response never mixes the two bases
   * (#2380). The hops must not be converted a second time here.
   */
  private async traceForGroup(repo: RepoHandle, params: TraceParams): Promise<unknown> {
    return this.trace(repo, params);
  }

  /**
   * Adapt the shared symbol resolver to the GroupToolPort contract. Used by the
   * cross-repo trace path to locate which member repo an endpoint lives in and
   * recover its node id (== bridge `Contract.symbolUid`).
   */
  private async resolveSymbolForGroup(
    repo: RepoHandle,
    query: { name?: string; uid?: string; file_path?: string },
  ): Promise<GroupSymbolResolution> {
    await this.ensureInitialized(repo);
    const outcome = await this.resolveSymbolCandidates(
      repo,
      { uid: query.uid, name: query.name },
      { file_path: query.file_path },
    );
    if (outcome.kind === 'ok') {
      const s = outcome.symbol;
      return {
        kind: 'ok',
        symbol: {
          id: s.id,
          name: s.name,
          type: s.type,
          filePath: s.filePath,
          startLine: toDisplayLine(s.startLine),
          endLine: toDisplayLine(s.endLine),
        },
      };
    }
    if (outcome.kind === 'ambiguous') {
      return {
        kind: 'ambiguous',
        candidates: outcome.candidates.map((c) => ({
          id: c.id,
          name: c.name,
          type: c.type,
          filePath: c.filePath,
          startLine: toDisplayLine(c.startLine),
        })),
      };
    }
    return { kind: 'not_found' };
  }

  /**
   * Intra-procedural REACHING_DEF data-flow for a single anchor symbol, adapted
   * to the GroupToolPort contract. Reuses the same anchor + `flows` query as the
   * `pdg_query` tool. `available:false` (not an error) when the repo has no PDG
   * `flows` layer, so the cross-repo trace degrades to call-level hops.
   */
  private async pdgFlowsForGroup(
    repo: RepoHandle,
    anchor: { name?: string; uid?: string; file_path?: string },
    opts: { limit?: number },
  ): Promise<GroupPdgFlowResult> {
    try {
      await this.ensureInitialized(repo);
      return await this._pdgFlowsForGroupImpl(repo, anchor, opts);
    } catch {
      // Enrichment is auxiliary — never let a PDG query failure fail the trace.
      return { available: false, hops: [] };
    }
  }

  /**
   * Intra-procedural REACHING_DEF data-flow within the anchor symbol's block
   * span. Reuses the same anchored, bind-param-only `flows` query as
   * `pdg_query` (no rel-property index ⇒ the BasicBlock id-prefix + line-span
   * anchor IS the bound). The anchor is resolved by UID when available (the
   * boundary symbol is known precisely), avoiding the name-ambiguity the
   * by-name `resolveBlockAnchor` path can hit. Data flow never crosses the repo
   * boundary — this only describes how values move toward the boundary call
   * inside one function.
   */
  private async _pdgFlowsForGroupImpl(
    repo: RepoHandle,
    anchor: { name?: string; uid?: string; file_path?: string },
    opts: { limit?: number },
  ): Promise<GroupPdgFlowResult> {
    const rawLimit = opts.limit ?? PDG_QUERY_DEFAULT_LIMIT;
    const limit =
      Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= PDG_QUERY_MAX_LIMIT
        ? rawLimit
        : PDG_QUERY_DEFAULT_LIMIT;

    // Meta probe: layer present iff the flows cap is stamped. `false` is a
    // definitive absence (degrade to call-level); `undefined` is unreadable
    // meta (fall through and infer presence from rows found).
    const pdgStamped = await pdgStampForMode(repo.lbugPath, 'flows', () =>
      this.readToolMetadata(repo),
    );
    if (pdgStamped === false) return { available: false, hops: [] };

    // Resolve the anchor symbol (UID is precise; fall back to name/file).
    const resolved = await this.resolveSymbolCandidates(
      repo,
      { uid: anchor.uid, name: anchor.name },
      { file_path: anchor.file_path },
    );
    if (resolved.kind !== 'ok') {
      // Layer may exist but we couldn't anchor — report availability from the
      // stamp so the caller's note reflects the layer, not the miss.
      return { available: pdgStamped === true, hops: [] };
    }
    const sym = resolved.symbol;

    // Same span-anchored clause as resolveBlockAnchor's symbol branch: the
    // BasicBlock startLine is 1-based vs the 0-based symbol span, so shift both
    // bounds +1. `idPrefix`/`symStart`/`symEnd` are bind params; the edge type
    // is a hardcoded literal — no user string is ever interpolated.
    const hasSpan =
      typeof sym.startLine === 'number' &&
      typeof sym.endLine === 'number' &&
      sym.endLine >= sym.startLine;
    const idPrefix = `BasicBlock:${sym.filePath}:`;
    const anchorClause = hasSpan
      ? 'a.id STARTS WITH $idPrefix AND a.startLine >= $symStart AND a.startLine <= $symEnd'
      : 'a.id STARTS WITH $idPrefix';
    const queryParams: Record<string, unknown> = hasSpan
      ? { idPrefix, symStart: toOneBasedLine(sym.startLine), symEnd: toOneBasedLine(sym.endLine) }
      : { idPrefix };

    const rows = await executeParameterized(
      repo.lbugPath,
      `MATCH (a:BasicBlock)-[r:CodeRelation]->(b:BasicBlock)
       WHERE r.type = 'REACHING_DEF' AND ${anchorClause}
       RETURN a.startLine AS defLine, b.startLine AS useLine, b.text AS useText, r.reason AS reason
       ORDER BY useLine, defLine, reason, a.id, b.id
       LIMIT ${limit + 1}`,
      queryParams,
    );

    const truncated = rows.length > limit;
    const capped = truncated ? rows.slice(0, limit) : rows;
    const hops: GroupPdgFlowHop[] = capped.map((r: Record<string, unknown>) => ({
      // Number()/String() coerce the LadybugDB object/tuple cell; a bare
      // `as number` cast on a nullish cell would surface NaN downstream.
      line: Number(r.useLine ?? r[1] ?? 0),
      text: String(r.useText ?? r[2] ?? '').trim(),
      variable: decodeReachingDefReason(String(r.reason ?? r[3] ?? '')).name || undefined,
    }));

    const available = pdgStamped === true || hops.length > 0;
    return {
      available,
      ...(hops[0]?.variable ? { variable: hops[0].variable } : {}),
      hops,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  /** Close all pooled LadybugDB connections (CLI one-shot; optional for long-lived MCP). */
  async dispose(): Promise<void> {
    await closeLbug();
  }

  // ─── Initialization ──────────────────────────────────────────────

  /**
   * Initialize from the global registry.
   * Returns true if at least one repo is available.
   */
  async init(): Promise<boolean> {
    await this.refreshRepos();
    return this.repos.size > 0;
  }

  /**
   * Re-read the global registry and update the in-memory repo map.
   * New repos are added, existing repos are updated, removed repos are pruned.
   * Return this request's snapshot even if a later refresh has already published.
   */
  private async refreshRepos(
    discovery?: DiscoveryMetadataCache,
    reindexOrder = false,
  ): Promise<Map<string, DiscoveryHandle>> {
    const sequence = ++this.registryRefreshSequence;
    const entries: DiscoveredRegistryEntry[] = discovery
      ? await listRegisteredRepos({ validate: true, discovery })
      : await listRegisteredRepos({ validate: true });
    // Transient inspection failures establish neither a graph replacement nor
    // source availability. A clone's name-derived id can move on refresh.
    const priorByCheckout =
      discovery && entries.some((entry) => !entry.discovery)
        ? new Map(Array.from(this.repos.values(), (handle) => [handle.repoPath, handle]))
        : undefined;

    // Build the next map from scratch and swap it in atomically. Mutating the
    // live map in place let stale entries influence fresh id assignment: a
    // bare-name id, once handed to the first registry entry, stuck to it across
    // refreshes and reorders, and colliding path suffixes silently overwrote
    // each other so sibling clones disappeared from `list_repos` (#2054).
    const nextRepos = new Map<string, DiscoveryHandle>();
    const nextContext = new Map<string, CodebaseContext>();
    const assigned = new Map<string, string>(); // id -> resolved repo path

    // Assign ids over a path-sorted view so a registered clone always gets the
    // same id regardless of the registry's on-disk order: the bare name and
    // each path-derived suffix become a pure function of the resolved-path set,
    // not of iteration order, so a memorized id can't drift to a different
    // clone after a registry reorder (#2067 follow-up).
    const ordered = reindexOrder
      ? orderReindexRegistrations(entries)
      : [...entries].sort((a, b) => {
          const ra = path.resolve(a.path);
          const rb = path.resolve(b.path);
          return ra < rb ? -1 : ra > rb ? 1 : 0;
        });

    for (const entry of ordered) {
      // path.resolve (not canonicalizePath) matches the pre-#2054 collision
      // check and keeps refreshRepos free of mockable deps on the hot init
      // path. registerRepo writes path.resolve'd paths (not realpath), and
      // resolveRepoFromCache canonicalizes both sides when matching by path, so
      // keying id assignment on path.resolve here is consistent and correct.
      const resolved = path.resolve(entry.path);
      const id = this.assignRepoId(entry.name, entry.path, resolved, assigned);

      const storagePath = entry.storagePath;
      const prior = priorByCheckout?.get(entry.path);
      const inspectedGraph = discovery && entry.discovery?.graphPath;
      const lbugPath =
        inspectedGraph ??
        (prior?.storagePath === storagePath ? prior.lbugPath : resolveGraphPath(storagePath));

      const handle: DiscoveryHandle = {
        id,
        name: entry.name,
        repoPath: entry.path,
        storagePath,
        lbugPath,
        indexedAt: entry.indexedAt,
        lastCommit: entry.lastCommit,
        remoteUrl: entry.remoteUrl,
        stats: entry.stats,
        branch: entry.branch,
        branches: entry.branches,
        ...(discovery && { contentRetention: entry.discovery?.contentRetention ?? 'none' }),
      };

      nextRepos.set(id, handle);

      // Build lightweight context (no LadybugDB needed)
      const s = entry.stats || {};
      nextContext.set(id, {
        projectName: entry.name,
        stats: {
          fileCount: s.files || 0,
          functionCount: s.nodes || 0,
          communityCount: s.communities || 0,
          processCount: s.processes || 0,
        },
      });
    }

    // A slow, earlier validation may finish after another request published a
    // newer snapshot. It may still render its own page, but cannot evict a
    // pool or restore a handle from the superseded registry.
    if (sequence < this.publishedRegistryRefresh) return nextRepos;

    // Prune per-clone pool state for databases that are no longer registered.
    // The LadybugDB pool and the init/staleness/reinit maps are keyed by the
    // immutable lbugPath (see ensureInitialized), so a repo id that merely
    // moves to a different clone needs NO eviction — distinct clones have
    // distinct lbugPaths and can never share a pool entry, which is what closes
    // the resolve→query wrong-clone window for good (#2067). Only a path that
    // dropped out of the registry must release its pooled connection + state.
    const liveLbugPaths = new Set([...nextRepos.values()].map((h) => h.lbugPath));
    // Branch pools live in the pin's own slot, including private generations.
    // Only an opened slot needs its current graph pointer resolved for eviction.
    if (this.initializedRepos.size > 0) {
      const openSlots = new Set(Array.from(this.initializedRepos, (key) => path.dirname(key)));
      for (const entry of entries) {
        for (const b of entry.branches ?? []) {
          const slot = path.join(entry.storagePath, BRANCHES_DIR, branchSlug(b.branch));
          if (openSlots.has(slot)) liveLbugPaths.add(resolveGraphPath(slot));
        }
      }
    }
    // initializedRepos is the authoritative set of OPENED pool keys (flat AND
    // branch); union it with the previously-known flat handles so an orphaned
    // branch pool (e.g. after `clean --branch` removes its summary) is closed
    // and forgotten too, not just flat handles.
    const knownKeys = new Set<string>([
      ...[...this.repos.values()].map((h) => h.lbugPath),
      ...this.initializedRepos,
    ]);
    for (const key of knownKeys) {
      if (liveLbugPaths.has(key)) continue;
      this.initializedRepos.delete(key);
      this.toolStalenessCache.delete(key);
      this.lastObservedPoolState.delete(key);
      this.reinitPromises.delete(key);
      closeLbug(key).catch(() => {});
    }

    this.repos = nextRepos;
    this.contextCache = nextContext;
    this.publishedRegistryRefresh = sequence;
    return nextRepos;
  }

  /**
   * Assign a collision-free in-memory id for a registered repo.
   *
   * - Unique name → the bare lowercased name.
   * - Duplicate name → a path-derived suffix. The *first* colliding clone keeps
   *   the legacy `base64url(path)` suffix so ids generated before #2054 still
   *   resolve (the #1658 hashed-id tier). base64url is an encoding, not a hash:
   *   it preserves byte order, so sibling clones under one parent (e.g.
   *   `.../REPO_2` and `.../REPO_3`) yield identical leading characters and thus
   *   the same sliced suffix. Any further collision therefore falls back to a
   *   content hash of the *resolved* path (order-insensitive), extended
   *   deterministically until unique.
   *
   * `assigned` maps every id handed out in this refresh to its resolved path,
   * so a candidate is "free" when it is unused or already owned by this exact
   * path. This method records its own assignment into `assigned` before
   * returning, so the map-update is the function's invariant, not a caller
   * obligation. A returned id never overwrites a different path's handle (#2054).
   */
  private assignRepoId(
    name: string,
    repoPath: string,
    resolved: string,
    assigned: Map<string, string>,
  ): string {
    const base = name.toLowerCase();
    const free = (id: string): boolean => {
      const owner = assigned.get(id);
      return owner === undefined || owner === resolved;
    };
    // Record the assignment so subsequent entries in the same refresh see this
    // id as taken (the function owns its own invariant).
    const claim = (id: string): string => {
      assigned.set(id, resolved);
      return id;
    };

    if (free(base)) return claim(base);

    // Legacy suffix from the *raw* path — kept byte-for-byte so the first
    // colliding duplicate keeps the id it had before #2054 (#1658 tier).
    const legacy = `${base}-${Buffer.from(repoPath)
      .toString('base64url')
      .slice(0, REPO_ID_HASH_LENGTH)
      .toLowerCase()}`;
    if (free(legacy)) return claim(legacy);

    // Real collision — hash the resolved path. Lowercase hex survives the
    // `paramLower` lookup in resolveRepoFromCache.
    const digest = createHash('sha256').update(resolved).digest('hex');
    for (let len = REPO_ID_HASH_LENGTH; len <= digest.length; len++) {
      const candidate = `${base}-${digest.slice(0, len)}`;
      if (free(candidate)) return claim(candidate);
    }

    // Two distinct resolved paths sharing a full SHA-256 digest is a hash
    // break, not a runtime condition — fail loudly rather than silently
    // overwrite a different repo's handle (#2054 invariant).
    throw new Error(
      `GitNexus internal: unable to assign a unique repo id for "${name}" at ${repoPath}`,
    );
  }

  // ─── Repo Resolution ─────────────────────────────────────────────

  /**
   * Resolve which repo to use.
   * - If repoParam is given, match by name or path
   * - If only 1 repo, use it
   * - If 0 or multiple without param, throw with helpful message
   *
   * Re-reads the registry before an omitted implicit target or after an
   * explicit miss, so long-running servers see newly indexed repositories.
   */
  async resolveRepo(repoParam?: string, branch?: string): Promise<RepoHandle> {
    return this.selectToolRepository(repoParam, branch);
  }

  /**
   * Internal resolver variant for CLI/MCP tool routing and discovery.
   * - If repoParam is given, match by name or path
   * - If only 1 repo, use it
   * - If multiple repos exist and repoParam is omitted, callers may opt in to
   *   the registered repo containing process.cwd()
   * - If 0 repos exist, or cwd cannot disambiguate multiple repos, throw
   *
   * Omitted-repo resolution re-reads the registry before accepting any
   * implicit target, including a cached singleton. A caller that just obtained
   * a fresh registry snapshot may disable that refresh explicitly.
   */
  async selectToolRepository(
    repoParam?: string,
    branch?: string,
    options: {
      allowCwdDefault?: boolean;
      refreshRegistry?: boolean;
      reindexTargets?: McpToolCallContext['reindexTargets'];
    } = {},
  ): Promise<RepoHandle> {
    const allowCwdDefault = options.allowCwdDefault === true;
    const mayRefresh = options.refreshRegistry !== false;
    let refreshed = false;

    // A cached singleton is also an implicit choice: another process may have
    // registered a second repo since init, which must not let a repo-less
    // mutating call bypass the multi-repo ambiguity guard.
    if (!repoParam && mayRefresh) {
      await this.refreshRepos();
      refreshed = true;
    }

    const lookup = options.reindexTargets
      ? this.reindexLookups.get(options.reindexTargets)
      : undefined;
    let result: RepoHandle | null;
    try {
      const fromReindex =
        repoParam && lookup?.snapshot === this.repos ? lookup.resolve(repoParam) : undefined;
      result = fromReindex ?? this.resolveRepoFromCache(repoParam, allowCwdDefault);
    } catch (err) {
      if (!(err instanceof RegistryAmbiguousTargetError)) throw err;
      if (!mayRefresh || refreshed) throw err;
      // Stale in-memory duplicate siblings can linger after unregister; refresh
      // once before re-throwing so a resolved registry can disambiguate (#1658).
      await this.refreshRepos();
      refreshed = true;
      result = this.resolveRepoFromCache(repoParam, allowCwdDefault);
    }

    // Explicit misses retain the existing one-refresh retry. Omitted targets
    // already refreshed above unless a same-snapshot caller opted out.
    if (!result && mayRefresh && !refreshed) {
      await this.refreshRepos();
      refreshed = true;
      result = this.resolveRepoFromCache(repoParam, allowCwdDefault);
    }

    if (result) {
      // Issue: silent graph drift across sibling clones.
      // If the caller's cwd lives in a *different* on-disk clone of
      // the same repo (matched by `remoteUrl`), warn once per
      // (repo, cwd) pair on stderr. We do not fail or refuse to
      // serve — the index is still the best answer we have — but
      // the operator/agent has to know the answer may be stale.
      this.maybeWarnSiblingDrift(
        result,
        lookup?.snapshot === this.repos ? lookup.cwdMatches : undefined,
      ).catch(() => {
        /* best-effort; never throw from resolveRepo */
      });
      const repo = { ...(await this.applyBranchScope(this.followSharedGraph(result), branch)) };
      // Checkout-only tools also need current metadata, without opening a native DB.
      const meta = await this.readToolMetadata(repo);
      if (meta) {
        repo.indexedAt = meta.indexedAt ?? repo.indexedAt;
        repo.lastCommit = meta.lastCommit ?? repo.lastCommit;
        repo.branch = meta.branch ?? repo.branch;
        // Shared graph metadata is branch-neutral. The checkout slot retains
        // its branch while the immutable graph path moves between commits.
        if (
          !meta.branch &&
          path.dirname(repo.lbugPath) !== repo.storagePath &&
          repo.lbugPath === resolveGraphPath(repo.storagePath)
        ) {
          repo.branch = (await loadOptionalMeta(repo.storagePath))?.branch ?? repo.branch;
        }
      }
      return repo;
    }

    // Still no match — throw with helpful message
    if (this.repos.size === 0) {
      throw new Error('No indexed repositories. Run: gitnexus analyze');
    }

    // Build a disambiguated "Available: …" list (#829). When two handles
    // share a name, annotate each colliding label with its path so the
    // caller can actually pick the right one. Single-name entries render
    // identically to pre-#829 output.
    const nameCounts = new Map<string, number>();
    for (const h of this.repos.values()) {
      const key = h.name.toLowerCase();
      nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
    }
    const labels = [...this.repos.values()].map((h) =>
      (nameCounts.get(h.name.toLowerCase()) ?? 0) > 1 ? `${h.name} (${h.repoPath})` : h.name,
    );

    if (repoParam) {
      throw new Error(`Repository "${repoParam}" not found. Available: ${labels.join(', ')}`);
    }
    throw new Error(
      `Multiple repositories indexed. Specify which one with the "repo" parameter. Available: ${labels.join(', ')}`,
    );
  }

  /**
   * Re-point a resolved repo handle at a specific branch index (#2106).
   *
   * - No `branch` (default) → the flat workspace handle, unchanged (backward
   *   compatible: every existing caller passes no branch).
   * - `branch` equal to the flat slot's **on-disk** recorded branch → the
   *   flat handle. The disk meta is read before any cached state is trusted
   *   (#2364 review F1): the flat slot follows the checked-out working tree
   *   (#2354), so a plain analyze after a branch switch restamps the meta
   *   without any repo-resolution miss that would refresh a long-lived
   *   server's cached handle — the cached label can otherwise serve another
   *   branch's content under the old name (the pool staleness reinit
   *   hot-swaps content without updating `handle.branch`).
   * - `branch` matching an indexed pinned branch → a handle whose
   *   `lbugPath` points at `branches/<slug>/lbug`; the connection pool keys by
   *   `lbugPath`, so this is the only change needed to scope every tool. The
   *   sub-index lbug must actually exist on disk — `adoptFlatBranchLabel`
   *   deletes the whole dir when the flat slot takes ownership, and a stale
   *   cached summary must not route to the deleted path.
   * - Cached `handle.branch` is trusted only when there is no readable flat
   *   meta to contradict it (legacy shapes, #2106 R4).
   * - Any miss → a clear error (never a silently-empty result against the
   *   wrong DB), after exactly one `refreshRepos()` so newly-pinned branches
   *   and restamped labels the cached handle predates resolve on the next
   *   call.
   */
  /**
   * A shared-store checkout (#3352) moves between immutable commit graphs and
   * its private graph as it is re-analyzed, while the cached handle keeps the
   * graph it resolved first. Re-resolve the flat graph (one stat when the slot
   * metadata is unchanged) and update the cached handle when it moved, so the
   * pool opens the graph the checkout reads now.
   */
  private followSharedGraph(handle: RepoHandle): RepoHandle {
    const current = resolveGraphPath(handle.storagePath);
    if (current === handle.lbugPath) return handle;
    const moved = { ...handle, lbugPath: current };
    if (this.repos.get(handle.id) === handle) this.repos.set(handle.id, moved);
    return moved;
  }

  private async applyBranchScope(handle: RepoHandle, branch?: string): Promise<RepoHandle> {
    if (!branch) return handle;
    // At most one cache refresh per resolution: enough for the NEXT call to
    // see fresh handles, without paying two registry re-scans when several
    // stale arms fire in one degraded resolution.
    let refreshed = false;
    const refreshOnce = async (): Promise<void> => {
      if (refreshed) return;
      refreshed = true;
      await this.refreshRepos().catch(() => {});
    };
    // One small JSON read per scoped call; mid-run meta writes preserve the
    // old label until the end-of-run atomic stamp (run-analyze dirty stamps
    // spread the existing meta), so this read never runs ahead of the DB.
    // The flat slot's own metadata, not the graph's directory: a shared-store
    // checkout's graph sits in a commit directory whose metadata carries no
    // branch label (#3352).
    let flatMeta = await loadMeta(handle.storagePath);
    if (needsBranchRefresh(handle, branch, flatMeta?.branch)) {
      // A running server may have cached this repo before another process
      // published its first pin. Use the fresh summary on this request.
      await refreshOnce();
      const current = this.repos.get(handle.id);
      if (current?.repoPath === handle.repoPath && current.storagePath === handle.storagePath) {
        handle = current;
        // Publication can restamp the flat slot while the registry refresh is in flight.
        flatMeta = await loadMeta(handle.storagePath);
      }
    }

    if (flatMeta?.branch === branch) {
      // The disk meta decides routing, so it also supplies the metadata —
      // the cached handle's label/commit/stats can predate the restamp.
      return {
        ...handle,
        lbugPath: resolveGraphPath(handle.storagePath, flatMeta),
        branch: flatMeta.branch,
        indexedAt: flatMeta.indexedAt ?? handle.indexedAt,
        lastCommit: flatMeta.lastCommit ?? handle.lastCommit,
        stats: flatMeta.stats ?? handle.stats,
      };
    }

    // A registry entry claiming `branch` both as the flat label AND as a
    // pinned summary is an adopt-degraded state (rm kept the summary while
    // the label restamped) — never serve the possibly stale-vintage pin for
    // a label the flat slot claims; fall through to the honest error.
    const summary =
      handle.branch !== branch ? handle.branches?.find((b) => b.branch === branch) : undefined;
    if (summary) {
      const { lbugPath } = getStoragePaths(handle.repoPath, branch, handle.storagePath);
      // The lbug is the artifact the pool opens, so its presence is the
      // serviceability truth — a half-deleted dir can outlive its meta.json
      // while the lbug is gone, and vice versa (#2364 review F1 arm ii).
      // Only provably-absent errno counts as missing: a transient EACCES/EIO
      // on a healthy pinned sub-index must serve the handle (the pool open
      // surfaces the real error) rather than a false "not indexed".
      const probeCode = await fs.access(lbugPath).then(
        () => null,
        (e: unknown) => (e as NodeJS.ErrnoException)?.code ?? 'UNKNOWN',
      );
      const subIndexMissing = probeCode === 'ENOENT' || probeCode === 'ENOTDIR';
      if (!subIndexMissing) {
        return {
          ...handle,
          lbugPath,
          indexedAt: summary.indexedAt,
          lastCommit: summary.lastCommit,
          stats: summary.stats,
          // The handle now represents the pin, not the flat slot (#3291).
          branch: summary.branch,
        };
      }
      // Stale summary (sub-index adopted/deleted): refresh so later calls see
      // fresh handles, then fall through — the flat meta above is the truth.
      await refreshOnce();
    }

    if (handle.branch === branch && !flatMeta?.branch) return handle;

    // Every miss refreshes once before erroring: newly-pinned branches and
    // restamped labels the cached handle predates become resolvable on the
    // caller's next attempt (the cache otherwise only refreshes on repo-
    // resolution misses and list_repos).
    await refreshOnce();

    // The flat slot's label comes from the authoritative meta when readable —
    // never echo a cached label the meta just contradicted (a "not indexed:
    // main / indexed: main" self-contradiction). Cached summaries may still
    // lag; they are a hint, not a promise.
    const flatLabel = flatMeta?.branch ?? handle.branch;
    const indexed = [flatLabel, ...(handle.branches?.map((b) => b.branch) ?? [])].filter(
      (b) => Boolean(b) && b !== branch,
    );
    const available = indexed.length > 0 ? indexed.join(', ') : '(workspace only)';
    // Post-#2354 a bare `analyze --branch <X>` refuses to run unless X is
    // checked out, so the guidance must lead with the checkout (#2364 F6).
    throw new BranchNotIndexedError(
      `Branch "${branch}" is not indexed for "${handle.name}". ` +
        `Indexed branches: ${available}. The workspace index follows the ` +
        `checked-out branch — check out "${branch}" and re-run: gitnexus analyze ` +
        `(add --branch ${branch} while it is checked out to pin a separate sub-index).`,
    );
  }

  /**
   * Try to resolve a repo from the in-memory cache. Returns null on miss.
   * Throws {@link RegistryAmbiguousTargetError} when `repoParam` matches
   * multiple handles by name and cwd cannot disambiguate (#1658).
   */
  private resolveRepoFromCache(repoParam?: string, allowCwdDefault = false): RepoHandle | null {
    if (this.repos.size === 0) return null;

    if (repoParam) {
      const paramLower = repoParam.toLowerCase();
      const looksLikePath =
        path.isAbsolute(repoParam) || repoParam.includes(path.sep) || repoParam.includes('/');

      const resolvePathMatch = (): RepoHandle | undefined => {
        const canonicalTarget = canonicalizePath(repoParam);
        return [...this.repos.values()].find((handle) => {
          const stored = canonicalizePath(handle.repoPath);
          return process.platform === 'win32'
            ? stored.toLowerCase() === canonicalTarget.toLowerCase()
            : stored === canonicalTarget;
        });
      };

      // Path-like params first (absolute or contains separators) — aligns with
      // resolveRegistryEntry (#829). Bare aliases such as ".tmp-repro-mini" must
      // not be resolved via path.resolve(cwd) before duplicate-name handling.
      if (looksLikePath) {
        const pathMatch = resolvePathMatch();
        if (pathMatch) return pathMatch;
      }

      // Exact name before id — the first duplicate sibling keeps id === name
      // (e.g. id "shared"), so a name lookup must not be captured by the id tier.
      const nameMatches = [...this.repos.values()].filter(
        (handle) => handle.name.toLowerCase() === paramLower,
      );
      if (nameMatches.length === 1) return nameMatches[0];
      if (nameMatches.length > 1) {
        // Explicit duplicate aliases retain the legacy fail-closed contract:
        // only an exact cwd Git-root match may disambiguate them. Deepest path
        // containment is reserved for an omitted read-only repo (#3073).
        const cwdPick = this.pickRepoHandleForCwd(nameMatches);
        if (cwdPick) return cwdPick;
        throw new RegistryAmbiguousTargetError(
          repoParam,
          nameMatches.map((h) => this.handleToRegistryEntry(h)),
        );
      }

      // Stable hashed id (e.g. "shared-abc123") from repoId() collision suffix
      if (this.repos.has(paramLower)) return this.repos.get(paramLower)!;

      // Bare name resolved as a cwd-relative path (e.g. "myrepo" against process.cwd()),
      // after name/id tiers. Path-like strings with separators were handled at the top.
      if (!looksLikePath) {
        const pathMatch = resolvePathMatch();
        if (pathMatch) return pathMatch;
      }

      // Partial name — only when unambiguous
      const partialMatches = [...this.repos.values()].filter((handle) =>
        handle.name.toLowerCase().includes(paramLower),
      );
      if (partialMatches.length === 1) return partialMatches[0];

      return null;
    }

    if (this.repos.size === 1) {
      return this.repos.values().next().value!;
    }

    if (allowCwdDefault) {
      const cwdPick = this.pickRepoHandleForCwd([...this.repos.values()], true);
      if (cwdPick) return cwdPick;
    }

    return null; // Multiple repos, no param — ambiguous
  }

  /**
   * Match process.cwd() against indexed repositories.
   *
   * Explicit duplicate aliases use exact Git-root matching only. Omitted
   * read-only calls opt into deepest containing-path selection. In that mode a
   * candidate must not sit above cwd's Git root, so an unindexed nested checkout
   * cannot fall through to an indexed ancestor. The `.git` ancestor fallback
   * preserves that boundary when the git executable is unavailable.
   */
  private pickRepoHandleForCwd(
    candidates: RepoHandle[],
    allowContaining = false,
  ): RepoHandle | null {
    const cwd = process.cwd();
    const normalize = (value: string): string => {
      const canonical = canonicalizePath(value);
      return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    };
    const isSameOrDescendant = (parent: string, child: string): boolean =>
      child === parent ||
      child.startsWith(parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`);
    const canonicalCwd = normalize(cwd);
    const cwdRoot = getGitRoot(cwd) ?? findGitRootByDotGit(cwd);
    const canonicalRoot = cwdRoot ? normalize(cwdRoot) : null;
    if (allowContaining) {
      const containing = candidates
        .map((handle) => ({ handle, repoPath: normalize(handle.repoPath) }))
        .filter(({ repoPath }) => isSameOrDescendant(repoPath, canonicalCwd))
        .filter(({ repoPath }) => !canonicalRoot || isSameOrDescendant(canonicalRoot, repoPath))
        .sort((a, b) => b.repoPath.length - a.repoPath.length);
      if (containing.length > 0) return containing[0].handle;
    }

    if (!canonicalRoot) return null;
    const cwdMatches = candidates.filter((handle) => {
      return normalize(handle.repoPath) === canonicalRoot;
    });
    return cwdMatches.length === 1 ? cwdMatches[0] : null;
  }

  private handleToRegistryEntry(handle: RepoHandle): RegistryEntry {
    return {
      name: handle.name,
      path: handle.repoPath,
      storagePath: handle.storagePath,
      indexedAt: handle.indexedAt,
      lastCommit: handle.lastCommit,
      stats: handle.stats,
      remoteUrl: handle.remoteUrl,
    };
  }

  // ─── Lazy LadybugDB Init ────────────────────────────────────────────

  /**
   * Ensure the LadybugDB pool is open for the *resolved* repo.
   *
   * Takes the `RepoHandle` the caller resolved — NOT a bare id — and keys the
   * pool (and the init/staleness/reinit maps) by the immutable `lbugPath`. Two
   * things matter for multi-clone correctness: (1) the handle is the one the
   * caller resolved, so a concurrent `refreshRepos` can't substitute a different
   * clone; (2) the pool key is the database path, so distinct clones never share
   * a pool entry even when their name-derived id transiently collides (#2067).
   */
  private async ensureInitialized(repo: RepoHandle): Promise<void> {
    const poolKey = repo.lbugPath;
    const bindSnapshot = (): void => {
      const state = this.lastObservedPoolState.get(poolKey);
      if (
        repo.poolIdentity !== undefined &&
        dbIdentityChanged(repo.poolIdentity, state?.dbIdentity ?? null)
      ) {
        repo.generationUnknown = true;
        return;
      }
      if (state?.ref) {
        repo.lastCommit = state.ref.lastCommit;
        repo.indexedAt = state.ref.indexedAt;
        // Shared commit graphs have no branch label; preserve this caller's
        // checkout branch instead of caching another checkout's fallback.
        repo.branch = state.ref.branch ?? repo.branch;
      }
      repo.poolIdentity = state?.dbIdentity;
      repo.generationUnknown ||= state?.generationUnknown;
      this.toolMetadata.set(repo, Promise.resolve(state?.metadata ?? null));
    };
    const pending = this.reinitPromises.get(poolKey);
    if (pending) {
      await pending;
      bindSnapshot();
      return;
    }

    // Check metadata and file identity before serving a tool; only git freshness
    // retains its five-second cache. A publication must not pair new data with an old ref.
    const refresh = (async () => {
      const warm = this.initializedRepos.has(poolKey) && isLbugReady(poolKey);
      const previous = this.lastObservedPoolState.get(poolKey);
      const meta = await this.readToolMetadata(repo);
      const diskIdentity = await statDbIdentity(poolKey);
      if (meta?.indexedAt && meta.indexedAt !== previous?.diskIndexedAt) {
        // Even a deferred reader needs its old ref compared to the new HEAD.
        // Invalidate once per publication; concurrent checks still deduplicate.
        this.toolStalenessCache.delete(poolKey);
      }
      const stampChanged =
        !!meta?.indexedAt && meta.indexedAt !== (previous?.indexedAt ?? repo.indexedAt);
      const identityChanged = dbIdentityChanged(previous?.dbIdentity ?? null, diskIdentity);
      const ftsStatus = meta?.capabilities?.fts?.status;
      if (!warm || stampChanged || identityChanged || previous?.ftsStatus !== ftsStatus) {
        await initLbug(poolKey, poolKey);
        this.initializedRepos.add(poolKey);
      }
      const openedIdentity = getLbugDbIdentity(poolKey);
      // The path can change after stat and before initLbug opens it. Track
      // replacement against the reader we actually opened, not that snapshot.
      // Same-inode auxiliary changes (FTS repair) do not replace the graph;
      // in-place graph writes advertise incrementalInProgress below.
      const graphReplaced =
        !!previous?.dbIdentity &&
        !!openedIdentity &&
        previous.dbIdentity.ino !== openedIdentity.ino;
      const publicationPending =
        !!previous &&
        !stampChanged &&
        (previous.awaitingMetadata === true ||
          (graphReplaced && previous.ref !== undefined && !previous.generationUnknown));
      const deferred =
        !!openedIdentity && (!diskIdentity || dbIdentityChanged(openedIdentity, diskIdentity));
      if (deferred) {
        // initLbug keeps a busy reader on the old inode. Never attach the new
        // metadata to it, including when another backend opened that reader.
        if (previous && !dbIdentityChanged(previous.dbIdentity, openedIdentity)) {
          this.setObservedState(poolKey, { diskIndexedAt: meta?.indexedAt });
          return;
        }
        // A mismatched reader can be older than the disk or have opened a
        // replacement after our first stat. Only the latter must wait for a
        // stamp newer than the metadata we just observed, even if that stamp
        // already differed from the previous reader's. Old pinned readers
        // can recover against the existing disk metadata after they reopen.
        const currentIdentity = await statDbIdentity(poolKey);
        const openedAfterStat =
          !currentIdentity || !dbIdentityChanged(openedIdentity, currentIdentity);
        this.setObservedState(poolKey, {
          indexedAt: meta?.indexedAt ?? previous?.indexedAt ?? repo.indexedAt,
          dbIdentity: openedIdentity,
          ref: { lastCommit: '', indexedAt: '' },
          generationUnknown: true,
          awaitingMetadata: publicationPending || openedAfterStat,
          diskIndexedAt: meta?.indexedAt,
          metadata: null,
        });
        return;
      }
      const ref: IndexedRef = {
        lastCommit: meta?.lastCommit ?? previous?.ref?.lastCommit ?? repo.lastCommit,
        indexedAt: meta?.indexedAt ?? previous?.ref?.indexedAt ?? repo.indexedAt,
        branch: meta?.branch,
      };
      const generationUnknown = deferred || publicationPending || !!meta?.incrementalInProgress;
      this.setObservedState(poolKey, {
        indexedAt: meta?.indexedAt ?? previous?.indexedAt ?? repo.indexedAt,
        dbIdentity: openedIdentity,
        ftsStatus,
        ref: generationUnknown ? { lastCommit: '', indexedAt: '' } : ref,
        generationUnknown,
        awaitingMetadata: publicationPending,
        diskIndexedAt: meta?.indexedAt,
        metadata: generationUnknown ? null : meta,
      });
    })();
    this.reinitPromises.set(poolKey, refresh);
    try {
      await refresh;
      bindSnapshot();
    } finally {
      this.reinitPromises.delete(poolKey);
    }
  }

  // ─── Public Getters ──────────────────────────────────────────────

  /**
   * Get context for a specific repo (or the single repo if only one).
   */
  getContext(repoId?: string): CodebaseContext | null {
    if (repoId && this.contextCache.has(repoId)) {
      return this.contextCache.get(repoId)!;
    }
    if (this.repos.size === 1) {
      return this.contextCache.values().next().value ?? null;
    }
    return null;
  }

  /**
   * Full repository listing for resources and startup messages. Preserve its
   * path order while the paginated tool sorts by name and path.
   */
  async listRepos(visible?: (repoPath: string) => boolean): Promise<RepoListing[]> {
    return (await this.discoverRepos(visible)).repositories;
  }

  // Only arrays issued by this backend can identify a registry snapshot.
  private readonly reindexLookups = new WeakMap<
    NonNullable<McpToolCallContext['reindexTargets']>,
    {
      snapshot: Map<string, DiscoveryHandle>;
      resolve: (checkout: string) => RepoHandle | undefined;
      cwdMatches: Map<string, ReturnType<typeof checkCwdMatch>>;
    }
  >();

  /** Refresh routing before selecting a checkout, without formatting display-only sibling lists. */
  async listReindexTargets(): Promise<Array<Pick<RepoListing, 'name' | 'path'>>> {
    const snapshot = await this.refreshRepos(this.discoveryMetadata, true);
    const targets = Array.from(snapshot.values(), ({ name, repoPath }) => ({
      name,
      path: repoPath,
    }));
    let byPath: Map<string, RepoHandle> | undefined;
    this.reindexLookups.set(targets, {
      snapshot,
      cwdMatches: new Map(),
      resolve: (checkout) => {
        if (!path.isAbsolute(checkout)) return undefined;
        if (!byPath) {
          byPath = new Map();
          for (const handle of snapshot.values()) {
            const key = reindexCheckoutKey(handle.repoPath);
            if (!byPath.has(key)) byPath.set(key, handle);
          }
        }
        return byPath.get(reindexCheckoutKey(checkout));
      },
    });
    return targets;
  }

  private async discoverRepos(
    visible?: (repoPath: string) => boolean,
    page?: { limit: number; offset: number },
  ): Promise<{ repositories: RepoListing[]; total: number }> {
    const snapshot = await this.refreshRepos(this.discoveryMetadata);
    const handles = [...snapshot.values()];
    const allowed = visible ? handles.filter((h) => visible(h.repoPath)) : handles;

    // Keep every visible clone available for sibling references, including
    // those on other pages. Preserve the current path order within each group.
    const byRemote = new Map<string, DiscoveryHandle[]>();
    for (const h of allowed) {
      if (!h.remoteUrl) continue;
      const group = byRemote.get(h.remoteUrl);
      if (group) group.push(h);
      else byRemote.set(h.remoteUrl, [h]);
    }

    let selected = allowed;
    if (page) {
      allowed.sort(
        (a, b) =>
          compareCodeUnits(a.name.toLowerCase(), b.name.toLowerCase()) ||
          compareCodeUnits(a.repoPath, b.repoPath),
      );
      selected = allowed.slice(page.offset, page.offset + page.limit);
    }

    const repositories = await mapPool<DiscoveryHandle, RepoListing>(
      selected,
      async (h) => {
        const contentRetention = h.contentRetention ?? 'none';
        const siblings = h.remoteUrl
          ? byRemote.get(h.remoteUrl)?.filter((s) => path.relative(s.repoPath, h.repoPath) !== '')
          : undefined;
        const checkoutIsDir =
          contentRetention === 'full' ? await checkoutIsDirectory(h.repoPath) : false;
        return {
          name: h.name,
          path: h.repoPath,
          indexedAt: h.indexedAt,
          lastCommit: h.lastCommit,
          remoteUrl: h.remoteUrl,
          stats: h.stats,
          staleness: { status: 'unknown' },
          siblings: siblings?.length
            ? siblings.map((s) => ({ name: s.name, path: s.repoPath, lastCommit: s.lastCommit }))
            : undefined,
          branch: h.branch,
          branches: h.branches?.length
            ? h.branches.map(({ branch, indexedAt, lastCommit }) => ({
                branch,
                indexedAt,
                lastCommit,
              }))
            : undefined,
          storagePath: h.storagePath,
          contentRetention,
          sourceAvailable: isFullSourceAvailable(contentRetention, checkoutIsDir),
        };
      },
      8,
    );
    return { repositories, total: allowed.length };
  }

  /**
   * Read validated registry cardinality for schema introspection without
   * refreshing routing or formatting a repository listing.
   */
  async countRepos(): Promise<number> {
    const entries = await listRegisteredRepos({ validate: true });
    return entries.length;
  }

  /**
   * In-memory validated registry size after the last `refreshRepos` / init /
   * `selectToolRepository` refresh. `countRepos()` does not populate this map.
   * Schema introspection uses this after a refreshed cwd probe so cardinality
   * and the probe share one snapshot — without putting `refreshRepos()` (and
   * its kuzu cleanup) on the 0–1 `countRepos` path.
   */
  cachedRepoCount(): number {
    return this.repos.size;
  }

  /**
   * Paginated view over {@link listRepos} for the `list_repos` MCP tool (#2119).
   *
   * `listRepos()` itself still returns the FULL array — its resource and CLI
   * consumers (`gitnexus://repos`, `gitnexus://setup`, startup logs) need every
   * entry, so pagination lives ONLY here, on the tool surface, to keep the
   * response under MCP/LLM token-truncation limits.
   *
   * Determinism: a single registry snapshot is taken per call, then sorted by
   * lower-cased name with the repository path as a tie-breaker. Sibling clones
   * share a name but never a path (#2054), so `(name, path)` is a total order —
   * paging never skips or duplicates an entry while the registry is unchanged.
   * Codepoint comparison (not `localeCompare`) keeps page boundaries stable
   * across machines/locales, matching the existing `refreshRepos` ordering.
   */
  async listReposPage(
    params?: { limit?: unknown; offset?: unknown } | null,
    visible?: (repoPath: string) => boolean,
  ): Promise<{
    repositories: RepoListing[];
    pagination: ListReposPagination;
  }> {
    const { limit, offset } = parseListReposPagination(params, {
      defaultLimit: LIST_REPOS_DEFAULT_LIMIT,
      maxLimit: LIST_REPOS_MAX_LIMIT,
    });

    const { repositories, total } = await this.discoverRepos(visible, { limit, offset });
    const returned = repositories.length;
    const hasMore = offset + returned < total;

    return {
      repositories,
      pagination: {
        total,
        limit,
        offset,
        returned,
        hasMore,
        ...(hasMore && { nextOffset: offset + returned }),
      },
    };
  }

  /**
   * Best-effort sibling-clone drift warning.
   *
   * When the resolved index has a `remoteUrl` recorded and the caller's
   * `process.cwd()` is inside a *different* clone of the same repo, emit
   * one stderr line per (repo, cwd) pair so the operator knows the
   * graph may be stale relative to what's actually on disk under their
   * cwd. Silent on path matches and on repos without a remote URL.
   *
   * Limitation: in MCP stdio server mode `process.cwd()` is the
   * server's CWD at start time, *not* the agent client's CWD. The
   * warning therefore only fires when the MCP server itself was
   * launched from inside a sibling clone (typical for `npx gitnexus
   * serve` from a polecat workspace). Surfacing the client's CWD
   * would require a per-tool-call `cwd` parameter — out of scope for
   * the current MCP contract.
   *
   * Pure side-effect (stderr); never affects the returned handle.
   * After the first computation for a given (repo, cwd) pair the
   * result is cached so subsequent `resolveRepo()` calls don't
   * re-shell-out to git.
   */
  private async maybeWarnSiblingDrift(
    handle: RepoHandle,
    cwdMatches?: Map<string, ReturnType<typeof checkCwdMatch>>,
  ): Promise<void> {
    if (!handle.remoteUrl) return;
    let cwd: string;
    try {
      cwd = process.cwd();
    } catch {
      return;
    }
    // Early-exit cache: keyed on (repo, cwd) BEFORE any git shellout.
    // After the first call for a given cwd, this short-circuits the
    // up-to-four `execSync`/`execFileSync` calls inside `checkCwdMatch`
    // — important for MCP-server mode where `process.cwd()` is constant
    // and `resolveRepo` runs on every tool call.
    const cacheKey = `${handle.id}|${cwd}`;
    if (this.warnedSiblingDrift.has(cacheKey)) return;

    let pending = cwdMatches?.get(cwd);
    if (!pending) {
      pending = checkCwdMatch(cwd);
      cwdMatches?.set(cwd, pending);
    }
    const match = await pending;
    if (
      match.match !== 'sibling-by-remote' ||
      !match.entry ||
      !match.cwdGitRoot ||
      match.entry.path !== handle.repoPath ||
      !match.hint
    ) {
      // Cache "nothing to warn about" outcomes too — `checkCwdMatch`
      // is deterministic for a fixed (registry, cwd) pair, so re-running
      // it yields nothing new.
      this.warnedSiblingDrift.add(cacheKey);
      return;
    }

    this.warnedSiblingDrift.add(cacheKey);
    logger.error(`GitNexus: ${match.hint}`);
  }

  // ─── Tool Dispatch ───────────────────────────────────────────────

  /**
   * #2655: attach a commits-behind freshness signal to a hot-read-tool result,
   * skipping the `git` spawn entirely for results that can't carry it (error
   * envelopes, arrays, non-objects — see {@link canCarryStaleness}) so an
   * error-returning call pays nothing.
   *
   * #3291: the ref comes straight off the already-resolved handle, so naming
   * the index ref costs no extra I/O. Graph results also read ingestion
   * metadata below; the `stalenessForTool` TTL cache is untouched. `branch` is passed through as-is
   * and is legitimately absent for a detached HEAD or a legacy index; the
   * always-present `lastCommit` is what identifies the index in that case.
   */
  private async withToolStaleness(
    repo: RepoHandle,
    result: unknown,
    graphResult = false,
  ): Promise<unknown> {
    if (!canCarryStaleness(result)) return result;
    // Install the TTL entry before metadata I/O can yield to another call.
    const stalenessPromise = repo.generationUnknown
      ? Promise.resolve(undefined)
      : this.stalenessForTool(repo).catch(() => undefined);
    // This envelope covers query/cypher too; context/impact also carry it for
    // direct backend callers. Read failure or a mixed generation is unknown.
    let integrityMeta: Awaited<ReturnType<typeof loadMeta>> | undefined;
    let metadataUnreadable = false;
    try {
      if (graphResult) {
        integrityMeta = (await this.readToolMetadata(repo)) ?? undefined;
        metadataUnreadable = integrityMeta === undefined;
      }
    } catch {
      metadataUnreadable = true;
    }
    // Defensive: `checkStalenessAsync` self-catches today, but a rejection here
    // must never fail the tool — degrade to no-staleness. Paired with the
    // evict-on-reject in `stalenessForTool`, a transient failure also can't
    // poison the TTL cache entry (#2655 review F1). A rejection leaves `info`
    // undefined, and the builder returns nothing for that even with a ref, so
    // the degraded path still attaches no field.
    // Multiple reads may straddle an idle pool rollover. Do not certify mixed
    // generations as current. A busy reader that stayed on its inode is known.
    const changedDuringTool =
      repo.poolIdentity !== undefined &&
      dbIdentityChanged(repo.poolIdentity, getLbugDbIdentity(repo.lbugPath));
    if (repo.generationUnknown || changedDuringTool) {
      return attachToolStaleness(
        graphResult
          ? {
              ...result,
              graph_integrity: relationshipIntegrityForCaller(undefined, 'generation-changed'),
            }
          : result,
        { status: 'unknown', isStale: false, commitsBehind: 0 },
        {
          lastCommit: '',
          indexedAt: '',
        },
      );
    }
    const staleness = await stalenessPromise;
    return attachToolStaleness(
      graphResult
        ? {
            ...result,
            graph_integrity: relationshipIntegrityForCaller(
              integrityMeta?.relationshipIntegrity,
              metadataUnreadable ? 'metadata-unreadable' : undefined,
            ),
          }
        : result,
      staleness,
      {
        branch: repo.branch,
        lastCommit: repo.lastCommit,
        indexedAt: repo.indexedAt,
      },
    );
  }

  /**
   * #2655: commits-behind freshness for the hot read tools, deduped per index.
   * Returns a shared in-flight promise so concurrent tool calls spawn at most
   * one `git rev-list` per index per TTL window; the resolved value is cached
   * for TOOL_STALENESS_TTL_MS. Keyed by lbugPath so flat and branch handles
   * (same repoPath, different lastCommit) don't share an entry. Non-blocking by
   * construction: `checkStalenessAsync` keeps `isStale: false` on every git
   * failure and reports what it could still establish in `status` (`diverged`,
   * `unknown`, or `current` when HEAD alone matches the index), so a git error
   * never fails the tool — at most it attaches a `diverged` staleness field.
   */
  private stalenessForTool(repo: RepoHandle): Promise<StalenessInfo> {
    const now = Date.now();
    const generation = JSON.stringify([
      repo.repoPath,
      repo.lastCommit,
      repo.indexedAt,
      repo.branch,
      repo.poolIdentity,
    ]);
    const cached = this.toolStalenessCache.get(repo.lbugPath);
    if (cached?.generation === generation && now - cached.at < LocalBackend.TOOL_STALENESS_TTL_MS) {
      return cached.value;
    }
    // Evict the entry if the check rejects so a transient failure isn't served
    // (as a permanently-rejecting promise) for the rest of the TTL window; the
    // next call then re-runs. A resolving promise is never evicted, so happy-path
    // dedup is untouched (#2655 review F1). `Promise.resolve` wraps the call so a
    // non-thenable return can't throw at this boundary — a no-op for the real
    // async `checkStalenessAsync`, robust defense-in-depth otherwise.
    const entry: { at: number; generation: string; value: Promise<StalenessInfo> } = {
      at: now,
      generation,
      // Only evict if THIS entry is still current — a later call may have
      // installed a fresh (resolving) entry for the same key before a slow
      // rejection lands, and that newer entry must not be dropped.
      value: Promise.resolve(checkStalenessAsync(repo.repoPath, repo.lastCommit)).catch((err) => {
        if (this.toolStalenessCache.get(repo.lbugPath) === entry) {
          this.toolStalenessCache.delete(repo.lbugPath);
        }
        throw err;
      }),
    };
    this.toolStalenessCache.set(repo.lbugPath, entry);
    return entry.value;
  }

  async callTool(method: string, params: any, context: McpToolCallContext = {}): Promise<any> {
    if (Array.isArray(params?.repo) && method !== 'query' && method !== 'search') {
      return { error: 'Repository arrays are supported only by query (and legacy search).' };
    }
    if (method === 'list_repos') {
      // Paginated tool surface (#2119). `listRepos()` is unchanged for internal
      // callers; the tool wraps it in { repositories, pagination } and forwards
      // the limit/offset args that this dispatch previously discarded.
      return this.listReposPage(params);
    }

    if (method.startsWith('group_')) {
      return this.handleGroupTool(method, params || {});
    }

    const normalized = normalizeToolParams(method, params);
    if ('error' in normalized) return { error: normalized.error };
    const p = normalized.params;

    if (Array.isArray(p.repo)) return this.queryRepositories(p);

    // #2175: Claude Code drops a tool-call argument named exactly "query", so the
    // query/cypher tools advertise "search_query"/"statement" while still accepting the
    // legacy "query" key for backward compat. The alias is resolved with `?? ` (new name
    // wins) at every consumer site rather than by mutating params here, so precedence is
    // uniform and there is no hidden mutation: query()/cypher() read it directly, the
    // legacy "search" alias routes through query(), and the cross-repo group-forward
    // resolves it self-contained in callToolAtGroupRepo. This is permanent compatibility
    // — third-party MCP clients may legitimately send "query", so the alias is not slated
    // for removal even if Claude Code's argument handling later changes.
    if (
      (method === 'impact' || method === 'query' || method === 'context' || method === 'trace') &&
      typeof p.repo === 'string' &&
      p.repo.startsWith('@')
    ) {
      return this.callToolAtGroupRepo(method, p);
    }

    // These tools read the checkout, not a pinned index. `branch` would still
    // rewrite lbugPath/lastCommit and withToolStaleness would label checkout
    // bytes with that pin. Reject before selectToolRepository applies it.
    if (CHECKOUT_SOURCE_TOOLS.has(method) && p.branch !== undefined && p.branch !== '') {
      return {
        error: `${method} follows the checked-out working tree and does not accept "branch". Omit it.`,
      };
    }

    // Resolve repo from optional param (re-reads registry on miss). An optional
    // `branch` param scopes the resolved handle to that branch's index (#2106).
    // `rename` follows the read-tool omission rule (cwd-derived default) only for
    // a call that cannot write: dry_run omitted or literally true. dry_run:false -
    // and any malformed value, which the planner then rejects - keeps the stricter
    // mutating rule: an explicit repo, one indexed repo, or an MCP default.
    const repo = await this.selectToolRepository(
      p.repo as string | undefined,
      p.branch as string | undefined,
      {
        reindexTargets: method === MCP_REFRESH_TOOL ? context.reindexTargets : undefined,
        allowCwdDefault:
          method === MCP_REFRESH_TOOL
            ? false
            : method !== 'rename' || p.dry_run === undefined || p.dry_run === true,
      },
    );

    switch (method) {
      case 'query':
        return this.withToolStaleness(repo, await this.query(repo, p), true);
      case 'cypher': {
        const raw = await this.cypher(repo, p);
        return this.withToolStaleness(repo, this.formatCypherAsMarkdown(raw), true);
      }
      case 'context':
        return this.withToolStaleness(repo, await this.context(repo, p), true);
      case 'explain':
        return this.explain(repo, p);
      case 'pdg_query':
        return this.pdgQuery(repo, p);
      case 'impact':
        return this.withToolStaleness(
          repo,
          await this.impact(repo, p as unknown as ImpactParams),
          true,
        );
      case 'detect_changes':
        return this.detectChanges(repo, p);
      case 'check':
        return this.check(repo, p);
      case 'rename':
        return this.rename(repo, p as unknown as Parameters<LocalBackend['rename']>[1]);
      // Legacy aliases for backwards compatibility
      case 'search':
        return this.query(repo, p);
      case 'explore':
        return this.context(repo, {
          name: typeof p.name === 'string' ? p.name : undefined,
          ...p,
        });
      case 'overview':
        return this.overview(repo, p);
      case 'route_map':
        return this.routeMap(repo, p);
      case 'shape_check':
        return this.shapeCheck(repo, p);
      case 'tool_map':
        return this.toolMap(repo, p);
      case 'api_impact':
        return this.apiImpact(repo, p);
      case 'trace':
        return this.trace(repo, p);
      case 'read_file':
        return this.withToolStaleness(repo, await this.readFile(repo, p));
      case 'grep':
        return this.withToolStaleness(repo, await this.grep(repo, p));
      case MCP_REFRESH_TOOL:
        // The long-running worker needs only the progress callback, not the selection snapshot.
        return this.refreshIndex(repo, p, { onProgress: context.onProgress });
      default:
        throw new Error(`Unknown tool: ${method}`);
    }
  }

  /** Indexes with a `refresh_index` run in flight, keyed by storage slot (#3524). */
  private readonly refreshesInFlight = new Set<string>();

  /**
   * `refresh_index` (#3524): rebuild one registered index through the same
   * forked worker and options auto-sync uses, so nothing in the repository is
   * written and the analysis runs outside this process. The worker takes the
   * index lock and publishes the way `analyze` does (atomic swap on POSIX; see
   * run-analyze). The server only dispatches here when the local operator
   * enabled the tool; see refresh-policy.ts.
   */
  private async refreshIndex(
    repo: RepoHandle,
    params: Record<string, unknown>,
    context: McpToolCallContext,
  ): Promise<unknown> {
    if (params.dry_run !== undefined && typeof params.dry_run !== 'boolean') {
      return { error: 'Parameter "dry_run" must be a boolean.' };
    }
    const { maxFiles, timeoutMs } = resolveMcpRefreshLimits();
    const [{ runAutoSyncAnalysis }, { embeddingsFromGitnexusRc }, { countScanCandidates }] =
      await Promise.all([
        import('../../core/auto-sync/analysis-worker-launch.js'),
        import('../../core/gitnexus-rc-embeddings.js'),
        import('../../core/ingestion/filesystem-walker.js'),
      ]);
    let rcEmbeddings: Awaited<ReturnType<typeof embeddingsFromGitnexusRc>>;
    // The working tree, not the last index, decides the rebuild's size: a stale
    // index is exactly the one that may have fallen far behind it. Counting
    // stops one past the limit, so a huge tree costs no more than a small one.
    let treeFiles: number | undefined;
    try {
      rcEmbeddings = await embeddingsFromGitnexusRc(repo.repoPath);
      if (maxFiles > 0) treeFiles = await countScanCandidates(repo.repoPath, maxFiles);
    } catch (err) {
      return { error: `Cannot refresh ${repo.name}: ${asSentence(err)}` };
    }
    const previous = await this.refreshSnapshot(repo);
    const lastIndexedFiles = repo.stats?.files ?? null;
    const refusal =
      treeFiles !== undefined && treeFiles > maxFiles
        ? `${repo.name} has more than ${maxFiles} files in its working tree${
            lastIndexedFiles === null ? '' : ` (${lastIndexedFiles} at its last index)`
          }, over this server's refresh limit of ${maxFiles} (GITNEXUS_MCP_REFRESH_MAX_FILES). Run \`gitnexus analyze\` in the repository instead.`
        : undefined;
    const running = this.refreshesInFlight.has(repo.storagePath);

    if (params.dry_run === true) {
      return {
        status: 'dry_run',
        repo: repo.name,
        ...previous,
        // Exact up to the limit; past it, only "more than maxFiles" is known.
        estimatedFiles: treeFiles === undefined || refusal ? null : treeFiles,
        lastIndexedFiles,
        maxFiles,
        // `.gitnexusrc` can ask for embeddings, which the file limit does not bound.
        embeddings: rcEmbeddings.embeddings === true,
        wouldRefresh: refusal === undefined && !running,
        ...(refusal ? { refusal } : {}),
        ...(running ? { inProgress: true } : {}),
      };
    }
    if (running) {
      return { error: `A refresh of ${repo.name} is already running; wait for it to finish.` };
    }
    if (refusal) return { error: refusal };

    // No abort signal is passed: the worker never interrupts an analysis it has
    // started (analyze-worker.ts), so a cancelled call would only free this slot
    // while the rebuild runs on. Holding it keeps "already running" and
    // `inProgress` true until the worker is done.
    this.refreshesInFlight.add(repo.storagePath);
    const startedAt = Date.now();
    let analysis: Awaited<ReturnType<typeof runAutoSyncAnalysis>>;
    let workerExited: Promise<void> | undefined;
    try {
      analysis = await runAutoSyncAnalysis(
        repo.repoPath,
        {
          skipAgentsMd: true,
          skipSkills: true,
          preserveExistingPdg: true,
          atomicIncremental: true,
          ...rcEmbeddings,
        },
        timeoutMs,
        undefined,
        undefined,
        undefined,
        context.onProgress,
      );
    } catch (err) {
      const failure = err as {
        abandonedWorker?: boolean;
        workerExited?: Promise<void>;
      } | null;
      // The request can time out before its worker releases the index lock.
      if (failure?.abandonedWorker) workerExited = failure.workerExited;
      const leftRunning =
        failure?.abandonedWorker === true
          ? ' Its worker keeps running until the analysis finishes; another refresh is refused until it exits.'
          : '';
      return {
        error: `Refresh of ${repo.name} failed: ${asSentence(err)}${leftRunning} Run \`gitnexus analyze\` in the repository for the full log.`,
      };
    } finally {
      const releaseSlot = () => this.refreshesInFlight.delete(repo.storagePath);
      if (workerExited) void workerExited.then(releaseSlot);
      else releaseSlot();
    }

    await this.refreshRepos();
    // Same verdict as `gitnexus analyze` and `serve`: most edges are missing,
    // so this is a failure, not a refresh.
    if (analysis.graphWriteCollapsed) {
      const { expected, persisted } = analysis.graphWriteCollapsed;
      return {
        error: `${repo.name} was indexed INCOMPLETELY: only ${persisted} of ${expected} expected relationships are readable, so queries will answer with missing edges. Run \`gitnexus analyze --force\` in the repository; if it recurs, check disk space and run \`gitnexus doctor\`.`,
      };
    }
    const refreshed = this.resolveRepoFromCache(repo.repoPath) ?? repo;
    return {
      status: 'refreshed',
      repo: refreshed.name,
      previous,
      ...(await this.refreshSnapshot(refreshed)),
      stats: refreshed.stats ?? {},
      durationMs: Date.now() - startedAt,
    };
  }

  private async refreshSnapshot(repo: RepoHandle) {
    const info = await checkStalenessAsync(repo.repoPath, repo.lastCommit).catch(() => undefined);
    return {
      indexedAt: repo.indexedAt,
      lastCommit: repo.lastCommit,
      // `stalenessPayload` omits `current`; this result always states it, and a
      // check that could not run is `unknown`, never `current`.
      staleness:
        info === undefined
          ? { status: 'unknown' }
          : (stalenessPayload(info, { includeUnknown: true }) ?? { status: 'current' }),
    };
  }

  // ─── Tool Implementations ────────────────────────────────────────

  /** Check repository graph invariants that are suitable for CI gating. */
  private async check(repo: RepoHandle, params?: { cycles?: boolean }): Promise<any> {
    if (params?.cycles === false) {
      return { error: 'No checks selected. Set "cycles" to true.' };
    }
    await this.ensureInitialized(repo);
    const rowLimit = 100_001;
    const { readInitializationImports } = await import('../../core/lbug/initialization-imports.js');
    const rows = await readInitializationImports(repo.lbugPath, rowLimit);
    if (rows.length === rowLimit) {
      return {
        error: `Import graph exceeds the ${rowLimit - 1} edge safety limit.`,
        truncated: true,
      };
    }
    // The cycle cap is passed EXPLICITLY rather than taken as the enumerator's
    // default, because its reason lives here and not there. The enumerator's
    // work budget is a property of the algorithm — output sensitivity, retained
    // heap — but this bound exists because the full enumeration of this
    // repository is a 21.8 MB JSON response for a tool whose result an agent
    // reads. That is a transport constraint, and it belongs beside `rowLimit`,
    // which bounds the same response from the other end. Raise one and look at
    // the other: `rowLimit` decides how large a graph is admitted at all, and
    // the enumerator's work budget is documented against that same 100k-edge
    // figure.
    const report = findImportCycles(
      rows.map((row: any) => ({
        source: String(row.source ?? row[0] ?? ''),
        target: String(row.target ?? row[1] ?? ''),
      })),
      IMPORT_CYCLE_LIMIT,
    );
    // `enumeration` names what `cycles` IS, so the degraded answer is separable
    // from the complete one by a machine rather than by reading prose. The
    // fail-closed rule is unchanged in substance: a partial list of elementary
    // cycles is never returned, because it cannot be told apart from a complete
    // one. What IS returned when a bound is hit is a different kind of list —
    // one representative per cyclic component — with `cycleCount: null` so no
    // caller can read a count off a truncated result.
    if (report.enumeration === 'none') {
      // Nothing survived: not even the component decomposition finished, so
      // there is genuinely nothing to report and the whole result is an error.
      // Only the WORK bound can land here: the cycle bound is tripped inside
      // the circuit search, which runs only once a decomposition has finished —
      // and a finished decomposition yields representatives rather than `none`.
      return {
        error: `Import cycle enumeration exceeded its ${report.limit} step safety limit.`,
        truncated: true,
      };
    }
    const cycles = report.cycles.map((files) => ({ files }));
    if (report.enumeration === 'component-representatives') {
      return {
        // Cycles were genuinely found — this is not a clean repository, and a
        // CI gate reading `status` must fail on it.
        status: 'cycles_found',
        enumeration: 'component-representatives',
        truncated: true,
        // Explicitly not a number: the number of elementary cycles is unknown,
        // and `cycles.length` here is a count of COMPONENTS, not of cycles.
        cycleCount: null,
        componentCount: report.componentCount,
        cycles,
      };
    }
    return {
      status: report.cycles.length === 0 ? 'clean' : 'cycles_found',
      enumeration: 'complete',
      cycleCount: report.cycles.length,
      componentCount: report.componentCount,
      cycles,
    };
  }

  /** Resolve the whole selection before opening a database, then lease only active members. */
  private async queryRepositories(params: Record<string, unknown>) {
    let specifiers: string[];
    try {
      specifiers = parseQueryRepositories(params.repo);
    } catch (error) {
      return { error: (error as Error).message };
    }
    const rawQuery = resolveAliasString(params.search_query, params.query);
    if (!rawQuery?.trim()) {
      return { error: 'search_query (or legacy query) parameter is required and cannot be empty.' };
    }
    const limit = parseQueryPageBound(params.limit, 'limit', QUERY_DEFAULT_LIMIT, QUERY_MAX_LIMIT);
    if (limit.ok === false) return { error: limit.error };
    const maxSymbols = parseQueryPageBound(
      params.max_symbols,
      'max_symbols',
      QUERY_DEFAULT_MAX_SYMBOLS,
      QUERY_MAX_MAX_SYMBOLS,
    );
    if (maxSymbols.ok === false) return { error: maxSymbols.error };
    const chainDepth = parseChainDepth(params.chain_depth);
    if (chainDepth.ok === false) return { error: chainDepth.error };

    const selected = new Map<string, RepoHandle>();
    for (const specifier of specifiers) {
      const repo = await this.selectToolRepository(specifier, params.branch as string | undefined);
      const repoPath = canonicalizePath(repo.repoPath);
      const key = process.platform === 'win32' ? repoPath.toLowerCase() : repoPath;
      // Shared databases can serve distinct checkouts; deduplicate checkout identity only.
      if (!selected.has(key)) selected.set(key, { ...repo, repoPath });
    }
    const repos = [...selected.values()];
    const results = await mapConcurrent(
      repos,
      async (repo): Promise<RepositoryQueryResult> => {
        const release = pinRepo(repo.lbugPath);
        try {
          const result = (await this.withToolStaleness(
            repo,
            await this.query(repo, params),
          )) as RepositoryQueryResult['result'];
          return { repo: repo.repoPath, name: repo.name, result };
        } catch (error) {
          return {
            repo: repo.repoPath,
            name: repo.name,
            result:
              error instanceof SymbolIdentityError
                ? { error: error.message, recoverySuggestion: SYMBOL_IDENTITY_RECOVERY_SUGGESTION }
                : {
                    error:
                      'Repository search failed; retry this repository individually for details.',
                  },
          };
        } finally {
          release();
        }
      },
      { concurrency: 4 },
    );
    // mapConcurrent retains a slot for a rejected callback; never misreport one as empty success.
    return mergeRepositoryQueries(
      results.map(
        (result, i) =>
          result ?? {
            repo: repos[i].repoPath,
            name: repos[i].name,
            result: { error: 'Repository search did not complete.' },
          },
      ),
      {
        limit: limit.value,
        maxSymbols: maxSymbols.value,
        includeContent: params.include_content === true,
      },
    );
  }

  /**
   * Query tool — process-grouped search.
   *
   * 1. Hybrid search (BM25 + semantic) to find matching symbols
   * 2. Trace each match to its process(es) via STEP_IN_PROCESS
   * 3. Group by process, rank by aggregate relevance + internal cluster cohesion
   * 4. Return: { processes, process_symbols, definitions }
   */
  private async query(
    repo: RepoHandle,
    params: {
      query?: string;
      search_query?: string;
      task_context?: string;
      goal?: string;
      limit?: number;
      max_symbols?: number;
      include_content?: boolean;
      chain_depth?: number;
    },
    compact = false,
  ): Promise<any> {
    const release = pinRepo(repo.lbugPath);
    try {
      const result = await this._queryImpl(repo, params, compact);
      if (!result.error) assertResponseIdentities(result);
      return result;
    } catch (err) {
      if (err instanceof SymbolIdentityError) {
        return { error: err.message, recoverySuggestion: SYMBOL_IDENTITY_RECOVERY_SUGGESTION };
      }
      throw err;
    } finally {
      release();
    }
  }

  /** Direct CLI entry point. Resolve the checkout and branch once for all search lanes. */
  async queryCompact(params: {
    search_query: string;
    task_context?: string;
    goal?: string;
    repo?: string;
    branch?: string;
  }): Promise<{ root: string; result: CompactQueryPreview }> {
    const repo = await this.selectToolRepository(params.repo, params.branch, {
      allowCwdDefault: true,
    });
    const result = await this.withToolStaleness(repo, await this.query(repo, params, true), true);
    return {
      root: repo.repoPath,
      result: {
        ...(result as CompactQueryPreview),
        ...(params.branch && { indexedBranch: params.branch }),
      },
    };
  }

  private async _queryImpl(
    repo: RepoHandle,
    params: {
      query?: string;
      search_query?: string;
      task_context?: string;
      goal?: string;
      limit?: number;
      max_symbols?: number;
      include_content?: boolean;
      chain_depth?: number;
    },
    compact = false,
  ): Promise<any> {
    // #2175: each consumer resolves the search_query/query alias itself (there is no
    // chokepoint mutation in callTool). This also serves the GroupService port, which
    // reaches query() carrying only the legacy `query` key.
    const rawQuery = resolveAliasString(params.search_query, params.query);
    if (!rawQuery?.trim()) {
      return { error: 'search_query (or legacy query) parameter is required and cannot be empty.' };
    }

    const parsedLimit = parseQueryPageBound(
      params.limit,
      'limit',
      QUERY_DEFAULT_LIMIT,
      QUERY_MAX_LIMIT,
    );
    if (parsedLimit.ok === false) return { error: parsedLimit.error };
    const parsedMaxSymbols = parseQueryPageBound(
      params.max_symbols,
      'max_symbols',
      QUERY_DEFAULT_MAX_SYMBOLS,
      QUERY_MAX_MAX_SYMBOLS,
    );
    if (parsedMaxSymbols.ok === false) return { error: parsedMaxSymbols.error };
    const parsedChainDepth = parseChainDepth(params.chain_depth);
    if (parsedChainDepth.ok === false) return { error: parsedChainDepth.error };
    const processLimit = parsedLimit.value;
    const maxSymbolsPerProcess = parsedMaxSymbols.value;
    const requestedChainDepth = parsedChainDepth.value;

    await this.ensureInitialized(repo);
    const requestedContent = params.include_content ?? false;
    // Do not trust a lingering graph property when the metadata contract says
    // source-derived text is unavailable. A full rebuild normally removes the
    // column values; this guard keeps a partially migrated/corrupt index from
    // disclosing text merely because a caller asked for it. `query` already
    // reads this metadata for CJK and embedding-dimension drift diagnostics,
    // so keep that legacy read unconditional.
    const meta = await this.readToolMetadata(repo);
    const includeContent = requestedContent && contentRetentionFromMeta(meta) !== 'none';
    const contentAvailability = requestedContentAvailability(requestedContent, meta);
    const searchQuery = rawQuery.trim();

    // Per-phase timing instrumentation (#553). Records wall time for each
    // observable sub-step of the search pipeline so production latency can
    // be aggregated offline for Pareto analysis and bottleneck detection.
    // Overhead is <0.1 ms per phase; the timer is passive and never alters
    // query behaviour.
    const timer = new PhaseTimer();
    const wallStart = performance.now();

    // Step 1: Run hybrid search to get matching symbols. BM25 and vector
    // search run concurrently via Promise.all — use `timer.time()` for
    // each so both get independent wall-time records without fighting
    // over a single `current` phase slot.
    const searchLimit = processLimit * maxSymbolsPerProcess; // fetch enough raw results
    const ftsDisabledReason = getFtsDisabledReason(meta?.capabilities?.fts);
    const vectorDegraded: VectorSearchDiagnostics = {};
    const [bm25Outcome, semanticOutcome] = await Promise.allSettled([
      timer.time(
        'bm25',
        this.bm25Search(repo, searchQuery, searchLimit, ftsDisabledReason, compact),
      ),
      timer.time('vector', this.semanticSearch(repo, searchQuery, searchLimit, vectorDegraded)),
    ]);
    // A rejected lane must not let the other lane outlive query(). In particular,
    // semantic search may still be importing the embedder and can start its
    // sidecar after a one-shot CLI has already run disconnect() in `finally`.
    // Settle both lanes first, then preserve Promise.all's left-to-right error
    // precedence for callers.
    if (bm25Outcome.status === 'rejected') throw bm25Outcome.reason;
    if (semanticOutcome.status === 'rejected') throw semanticOutcome.reason;
    const bm25SearchResult = bm25Outcome.value;
    const semanticResults = semanticOutcome.value;

    // Guard against undefined results (#1489) — when FTS is entirely
    // unavailable the search helper may return an unexpected shape.
    const bm25Results = bm25SearchResult?.results ?? [];
    const ftsUsed = bm25SearchResult?.ftsUsed ?? false;
    // #2767: log every non-benign per-table FTS query error server-side,
    // regardless of whether OTHER tables succeeded — previously a real error
    // on N-1 of N tables while one succeeded left zero diagnostic trail.
    const ftsQueryErrors = bm25SearchResult?.nonBenignErrors;
    const ftsMissingIndexes = bm25SearchResult?.missingIndexes;
    if (ftsQueryErrors) {
      // tri-review NEW-5: these strings are already classified non-benign by
      // classifyFtsQueryError — do NOT route them through logQueryError,
      // whose isBenignMissingTableError check could disagree and silently
      // demote an already-flagged real error to debug, undercutting the
      // severity signal this classification exists to preserve.
      for (const err of ftsQueryErrors) {
        logger.warn({ context: 'query:fts-search', err }, 'GitNexus query failed (degraded)');
      }
    }

    // Merge via reciprocal rank fusion
    timer.start('merge');
    const scoreMap = new Map<string, { score: number; data: any }>();

    for (let i = 0; i < bm25Results.length; i++) {
      const result = bm25Results[i];
      if (result.nodeId !== undefined && result.nodeId !== null) {
        assertSymbolIdentity(result.nodeId);
      }
      assertIdentityFields(result.name, result.type, result.filePath);
      const key = result.nodeId || result.filePath;
      const rrfScore = 1 / (60 + i);
      const existing = scoreMap.get(key);
      if (existing) {
        existing.score += rrfScore;
      } else {
        scoreMap.set(key, { score: rrfScore, data: result });
      }
    }

    const safeSemanticResults = semanticResults ?? [];
    for (let i = 0; i < safeSemanticResults.length; i++) {
      const result = safeSemanticResults[i];
      assertSymbolIdentity(result.nodeId);
      assertIdentityFields(result.name, result.type, result.filePath);
      const key = result.nodeId || result.filePath;
      const rrfScore = 1 / (60 + i);
      const existing = scoreMap.get(key);
      if (existing) {
        existing.score += rrfScore;
      } else {
        scoreMap.set(key, { score: rrfScore, data: result });
      }
    }

    // Tiebreak on the key (#2787). `rrfScore` is `1 / (60 + i)` off the ARRAY
    // POSITION of each hit, so equal scores are routine, and `Array.sort` is
    // stable — ties would otherwise be resolved by Map insertion order, which
    // is DB row order. The expansion queries feeding `bm25Results` are ordered
    // now, so this is belt-and-braces; it also stops a future unordered query
    // upstream from silently reintroducing the drift at the `slice` boundary.
    const merged = Array.from(scoreMap.entries())
      .sort((a, b) => b[1].score - a[1].score || compareCodeUnits(a[0], b[0]))
      .slice(0, searchLimit);
    timer.stop(); // merge

    // Step 2: For each match with a nodeId, trace to process(es)
    timer.start('symbol_lookup');
    const processMap = new Map<
      string,
      {
        id: string;
        label: string;
        heuristicLabel: string;
        processType: string;
        stepCount: number;
        entryPointId: string;
        totalScore: number;
        cohesionBoost: number;
        symbols: any[];
      }
    >();
    const definitions: any[] = []; // standalone symbols not in any process

    const nodeIds = merged.map(([, m]) => m.data?.nodeId).filter((id): id is string => !!id);

    const processRowsByNode = new Map<string, any[]>();
    const cohesionByNode = new Map<string, { cohesion: number; module?: string }>();
    // Set when a batched enrichment query throws a REAL failure (timeout, lock,
    // native fault) — NOT the benign "no Process/Community table" case, which is
    // a normal config (a repo analyzed without processes/communities) and must
    // not raise a `partial` flag callers would learn to ignore. See
    // isBenignMissingTableError + the response build below.
    let enrichmentDegraded = false;

    // Chunked so a large result set never builds an unbounded `IN` parameter.
    // The default batch is processLimit*maxSymbolsPerProcess (≤ one chunk); the
    // chunking is for robustness.
    for (const ids of chunk(nodeIds, LBUG_QUERY_BATCH_SIZE)) {
      // Processes each symbol participates in. `n.id AS nodeId` is prepended as
      // column 0 so rows from many symbols can be re-associated to their symbol.
      // also fetch `p.entryPointId` so we can (a) mark the entry
      // symbol with `is_entry_point: true` in `process_symbols` and (b) look up
      // the route attached to this process (if any) via ENTRY_POINT_OF.
      try {
        const rows = await executeParameterized(
          repo.lbugPath,
          `
          MATCH (n)-[r:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p:Process)
          WHERE n.id IN $nodeIds
          RETURN n.id AS nodeId, p.id AS pid, p.label AS label, p.heuristicLabel AS heuristicLabel, p.processType AS processType, p.stepCount AS stepCount, r.step AS step, p.entryPointId AS entryPointId
          ORDER BY nodeId, pid, step
        `,
          { nodeIds: ids },
        );
        for (const row of rows) {
          assertQueryIdentity(row, 'nodeId', 0, [
            ['label', 2],
            ['heuristicLabel', 3],
            ['processType', 4],
            ['entryPointId', 7],
          ]);
          assertSymbolIdentity(queryRowValue(row, 'pid', 1));
          const nid = row.nodeId ?? row[0];
          let list = processRowsByNode.get(nid);
          if (!list) processRowsByNode.set(nid, (list = []));
          list.push(row);
        }
      } catch (e) {
        rethrowSymbolIdentityError(e);
        logQueryError('query:process-lookup', e);
        if (!isBenignMissingTableError(e)) enrichmentDegraded = true;
      }

      // Cluster membership + cohesion. Keep the FIRST community row per node to
      // mirror the prior per-symbol `LIMIT 1` (each symbol keeps ITS community,
      // not one community for the whole batch).
      //
      // "First" only means something once the rows are ordered (#2787): a node
      // can hold several MEMBER_OF edges, and the winner set `cohesion`, which
      // feeds cohesionBoost -> priority -> the processes `slice` below. ORDER BY
      // c.id makes the pick the lowest community id, every run.
      try {
        const rows = await executeParameterized(
          repo.lbugPath,
          `
          MATCH (n)-[:CodeRelation {type: 'MEMBER_OF'}]->(c:Community)
          WHERE n.id IN $nodeIds
          RETURN n.id AS nodeId, c.cohesion AS cohesion, c.heuristicLabel AS module
          ORDER BY nodeId, c.id
        `,
          { nodeIds: ids },
        );
        for (const row of rows) {
          assertQueryIdentity(row, 'nodeId', 0, [['module', 2]]);
          const nid = row.nodeId ?? row[0];
          if (!cohesionByNode.has(nid)) {
            cohesionByNode.set(nid, {
              cohesion: (row.cohesion ?? row[1]) || 0,
              module: row.module ?? row[2],
            });
          }
        }
      } catch (e) {
        rethrowSymbolIdentityError(e);
        logQueryError('query:cluster-info', e);
        if (!isBenignMissingTableError(e)) enrichmentDegraded = true;
      }
    }

    // Aggregation is unchanged from the per-symbol version — it now reads the
    // pre-fetched maps instead of issuing a query per symbol. Iterating `merged`
    // in the same (sorted) order preserves processMap insertion order, the
    // definitions order, and the item.score association exactly.
    for (const [_, item] of merged) {
      const sym = item.data;
      if (!sym.nodeId) {
        // File-level results go to definitions
        definitions.push({
          name: sym.name,
          type: sym.type || 'File',
          filePath: sym.filePath,
        });
        continue;
      }

      const processRows = processRowsByNode.get(sym.nodeId) ?? [];
      const coh = cohesionByNode.get(sym.nodeId);
      const cohesion = coh?.cohesion ?? 0;
      const module = coh?.module;

      const symbolEntry = {
        id: sym.nodeId,
        name: sym.name,
        type: sym.type,
        filePath: sym.filePath,
        startLine: toDisplayLine(sym.startLine),
        endLine: toDisplayLine(sym.endLine),
        ...(module ? { module } : {}),
      };

      if (processRows.length === 0) {
        // Symbol not in any process — goes to definitions
        definitions.push(symbolEntry);
      } else {
        // Add to each process it belongs to
        for (const row of processRows) {
          // Positional fallbacks shift +1 because `n.id AS nodeId` is column 0.
          const pid = row.pid ?? row[1];
          const label = row.label ?? row[2];
          const hLabel = row.heuristicLabel ?? row[3];
          const pType = row.processType ?? row[4];
          const stepCount = row.stepCount ?? row[5];
          const step = row.step ?? row[6];
          // entryPointId is the new column from STEP_IN_PROCESS.
          // Falls back to '' when the Process node predates the property or
          // the column is null (older index).
          const entryPointId = row.entryPointId ?? row[7] ?? '';

          if (!processMap.has(pid)) {
            processMap.set(pid, {
              id: pid,
              label,
              heuristicLabel: hLabel,
              processType: pType,
              stepCount,
              entryPointId,
              totalScore: 0,
              cohesionBoost: 0,
              symbols: [],
            });
          }

          const proc = processMap.get(pid)!;
          proc.totalScore += item.score;
          proc.cohesionBoost = Math.max(proc.cohesionBoost, cohesion);
          proc.symbols.push({
            ...symbolEntry,
            process_id: pid,
            step_index: step,
          });
        }
      }
    }

    const routeDefinitions = definitions.filter(
      (def) => def.type === 'Route' && typeof def.id === 'string' && def.id.length > 0,
    );
    if (routeDefinitions.length > 0) {
      const handlersByRoute = new Map<
        string,
        Array<{
          handlerId: string;
          handlerName?: string;
          handlerFilePath?: string;
          url?: string;
          method?: string;
        }>
      >();
      // The route's own `handlerSymbolId` names its handler. HANDLES_ROUTE also
      // links the handler's File to every route (linkRouteOwner), so the edge
      // list alone cannot tell a File from the Method a controller route runs.
      const ownHandlerByRoute = new Map<string, string>();
      try {
        for (const ids of chunk(
          routeDefinitions.map((def) => def.id as string),
          LBUG_ID_PROBE_BATCH_SIZE,
        )) {
          const rows = await executeParameterized(
            repo.lbugPath,
            `
            MATCH (handler)-[r:CodeRelation {type: 'HANDLES_ROUTE'}]->(route:Route)
            WHERE route.id IN $routeIds
            RETURN route.id AS routeId, handler.id AS handlerId, handler.name AS handlerName,
                   handler.filePath AS handlerFilePath, route.name AS url, route.method AS method,
                   route.handlerSymbolId AS ownHandlerId
            ORDER BY routeId, handlerId
          `,
            { routeIds: ids },
          );
          for (const row of rows) {
            assertQueryIdentity(row, 'routeId', 0, [
              ['handlerName', 2],
              ['handlerFilePath', 3],
              ['url', 4],
              ['method', 5],
              ['ownHandlerId', 6],
            ]);
            assertSymbolIdentity(queryRowValue(row, 'handlerId', 1));
            const routeId = String(row.routeId ?? row[0] ?? '');
            const handlerId = String(row.handlerId ?? row[1] ?? '');
            if (!routeId || !handlerId) continue;
            const ownHandlerId = row.ownHandlerId ?? row[6];
            if (ownHandlerId) ownHandlerByRoute.set(routeId, String(ownHandlerId));
            const list = handlersByRoute.get(routeId) ?? [];
            list.push({
              handlerId,
              handlerName: row.handlerName ?? row[2] ?? undefined,
              handlerFilePath: row.handlerFilePath ?? row[3] ?? undefined,
              url: row.url ?? row[4] ?? undefined,
              method: row.method ?? row[5] ?? undefined,
            });
            handlersByRoute.set(routeId, list);
          }
        }
      } catch (e) {
        rethrowSymbolIdentityError(e);
        logQueryError('query:route-definition-bridge', e);
        if (!isBenignMissingTableError(e)) enrichmentDegraded = true;
      }
      for (const def of routeDefinitions) {
        const url = typeof def.name === 'string' && def.name.length > 0 ? def.name : undefined;
        if (url) {
          def.follow_up = { tool: 'route_map', route: url };
        }
        const handlers = handlersByRoute.get(def.id);
        const ownHandlerId = ownHandlerByRoute.get(def.id);
        const preferred =
          handlers?.find((h) => h.handlerId === ownHandlerId) ??
          handlers?.find((h) => h.handlerId.startsWith('Function:')) ??
          handlers?.find((h) => !h.handlerId.startsWith('File:')) ??
          handlers?.[0];
        if (preferred) {
          def.handlerSymbolId = preferred.handlerId;
          if (preferred.handlerName) def.handlerName = preferred.handlerName;
          if (preferred.handlerFilePath) def.handlerFilePath = preferred.handlerFilePath;
        }
        const routes: Array<{ url: string; method?: string }> = [];
        const seenRoutes = new Set<string>();
        for (const handler of handlers ?? []) {
          const routeUrl = handler.url || url;
          if (!routeUrl) continue;
          const methodStr = handler.method ? String(handler.method) : undefined;
          const key = routeEnrichmentKey(methodStr, routeUrl);
          if (seenRoutes.has(key)) continue;
          seenRoutes.add(key);
          routes.push(methodStr ? { url: routeUrl, method: methodStr } : { url: routeUrl });
        }
        if (routes.length === 0 && url) {
          routes.push({ url });
        }
        if (routes.length > 0) def.routes = routes;
      }
    }

    timer.stop(); // symbol_lookup

    // Rank first — route enrichment is unused in the sort and only the
    // returned page needs it.
    timer.start('ranking');
    const rankedProcesses = Array.from(processMap.values())
      .map((p) => ({
        ...p,
        routes: undefined as Array<{ url: string; method?: string }> | undefined,
        priority: p.totalScore + p.cohesionBoost * 0.1,
      }))
      .sort((a, b) => b.priority - a.priority || compareCodeUnits(a.id, b.id))
      .slice(0, processLimit);
    timer.stop(); // ranking

    // Route lookup for the ranked page only. Current indexes emit:
    //   (1) Route -[ENTRY_POINT_OF]-> Process   (processes.ts)
    //   (2) Route -[ENTRY_POINT_OF]-> <entryFn> (legacy indexes)
    //   (3) handler -[HANDLES_ROUTE]-> Route    (routes.ts)
    // Shape (2) is leftover — call-processor does not emit
    // Route-[ENTRY_POINT_OF]->Function. HANDLES_ROUTE is what lets an entry
    // symbol resolve when no Process edge exists.
    const routesByProcessId = new Map<string, Array<{ url: string; method?: string }>>();
    if (rankedProcesses.length > 0) {
      const pidByEntryPoint = new Map<string, string>();
      for (const p of rankedProcesses) {
        if (p.entryPointId) pidByEntryPoint.set(p.entryPointId, p.id);
      }
      try {
        const pidList = rankedProcesses.map((p) => p.id);
        for (const pidChunk of chunk(pidList, LBUG_ID_PROBE_BATCH_SIZE)) {
          const entryIds = pidChunk
            .map((pid) => processMap.get(pid)?.entryPointId)
            .filter((id): id is string => !!id && id.length > 0);
          const routeRows = await executeParameterized(
            repo.lbugPath,
            entryIds.length === 0
              ? `
            MATCH (route:Route)-[r:CodeRelation {type: 'ENTRY_POINT_OF'}]->(p:Process)
            WHERE p.id IN $pids
            RETURN p.id AS pid, route.name AS url, route.method AS method
          `
              : `
            MATCH (route:Route)-[r:CodeRelation {type: 'ENTRY_POINT_OF'}]->(p:Process)
            WHERE p.id IN $pids
            RETURN p.id AS pid, route.name AS url, route.method AS method
            UNION ALL
            MATCH (route:Route)-[r:CodeRelation {type: 'ENTRY_POINT_OF'}]->(entryFn)
            WHERE entryFn.id IN $entryIds
            RETURN entryFn.id AS pid, route.name AS url, route.method AS method
            UNION ALL
            MATCH (handler)-[r:CodeRelation {type: 'HANDLES_ROUTE'}]->(route:Route)
            WHERE handler.id IN $entryIds
            RETURN handler.id AS pid, route.name AS url, route.method AS method
          `,
            {
              pids: pidChunk,
              entryIds,
            },
          );
          for (const row of routeRows) {
            assertQueryIdentity(row, 'pid', 0, [
              ['url', 1],
              ['method', 2],
            ]);
            const targetPid = row.pid ?? row[0];
            const url = row.url ?? row[1];
            const method = row.method ?? row[2];
            const owningPid = processMap.has(targetPid)
              ? targetPid
              : pidByEntryPoint.get(targetPid);
            if (!owningPid || !url) continue;
            const methodStr = method ? String(method) : undefined;
            const dedupKey = routeEnrichmentKey(methodStr, url);
            const list = routesByProcessId.get(owningPid) ?? [];
            if (!list.some((r) => routeEnrichmentKey(r.method, r.url) === dedupKey)) {
              list.push(methodStr ? { url, method: methodStr } : { url });
              routesByProcessId.set(owningPid, list);
            }
          }
        }
      } catch (e) {
        rethrowSymbolIdentityError(e);
        logQueryError('query:route-lookup', e);
        if (!isBenignMissingTableError(e)) enrichmentDegraded = true;
      }
      for (const p of rankedProcesses) {
        p.routes = routesByProcessId.get(p.id);
      }
    }

    // Optional BFS chain enrichment (mirrors context({chain_depth})). Attached
    // per ranked process, keyed on the process's entry-point symbol so the
    // chain starts where the flow starts. Bounded: one BFS per process (at
    // most processLimit), each internally capped by _computeContextChain (50
    // nodes per direction per depth layer), and at most
    // QUERY_CHAIN_BFS_CONCURRENCY walks in flight. This is the per-query BFS
    // cap; GroupService.groupQuery also caps member-query fan-out so a group
    // of N members cannot run 4×N concurrent BFS walks.
    // Ordinary BFS failures may drop a chain; corrupt identities must fail
    // the query even though mapConcurrent normally swallows worker errors.
    const chainByProcessId = new Map<string, any[]>();
    if (requestedChainDepth > 0 && rankedProcesses.length > 0) {
      timer.start('chain_enrichment');
      let integrityError: SymbolIdentityError | undefined;
      await mapConcurrent(
        rankedProcesses,
        async (p) => {
          if (!p.entryPointId) return;
          try {
            const chain = await this._computeContextChain(
              repo,
              p.entryPointId,
              requestedChainDepth,
            );
            assertResponseIdentities(chain);
            chainByProcessId.set(p.id, chain);
          } catch (e) {
            rethrowSymbolIdentityError(e);
            logQueryError('query:chain-bfs', e);
            if (!isBenignMissingTableError(e)) enrichmentDegraded = true;
          }
        },
        {
          concurrency: QUERY_CHAIN_BFS_CONCURRENCY,
          onError: (error) => {
            if (error instanceof SymbolIdentityError) integrityError = error;
          },
        },
      );
      if (integrityError) throw integrityError;
      timer.stop(); // chain_enrichment
    }

    // Step 4: Build response
    timer.start('formatting');
    const { processes, process_symbols } = shapeQueryProcessAttaches(rankedProcesses, {
      maxSymbolsPerProcess,
      chainByProcessId,
    });
    const returnedDefinitions = definitions.slice(0, 20);
    timer.stop(); // formatting

    if (includeContent) {
      timer.start('content');
      const targets = new Map<
        string,
        { id: string; content?: string; content_truncated?: boolean }
      >();
      for (const symbol of [...process_symbols, ...returnedDefinitions]) {
        if (symbol.id && !targets.has(symbol.id)) targets.set(symbol.id, symbol);
      }
      const previewChars = Math.floor(QUERY_CONTENT_MAX_CHARS / Math.max(1, targets.size));
      for (const ids of chunk([...targets.keys()], LBUG_QUERY_BATCH_SIZE)) {
        try {
          const rows = await executeParameterized(
            repo.lbugPath,
            `MATCH (n) WHERE n.id IN $nodeIds
             RETURN n.id AS nodeId, substring(n.content, 1, $previewChars) AS content,
                    size(n.content) > $previewChars AS contentTruncated`,
            { nodeIds: ids, previewChars },
          );
          for (const row of rows) {
            assertQueryIdentity(row, 'nodeId', 0);
            const target = targets.get(row.nodeId ?? row[0]);
            if (!target) continue;
            const content = row.content ?? row[1];
            if (content) target.content = content;
            if (row.contentTruncated ?? row[2]) target.content_truncated = true;
          }
        } catch (e) {
          rethrowSymbolIdentityError(e);
          logQueryError('query:content-fetch', e);
          if (!isBenignMissingTableError(e)) enrichmentDegraded = true;
        }
      }
      timer.stop();
    }

    // Unhealthy keyword results must not reorder the stock fallback. An index
    // deliberately built without FTS can still answer exact identifier queries.
    const ftsPartial = ftsUsed && (!!ftsQueryErrors || !!ftsMissingIndexes?.length);
    const unavailable = compact && !ftsUsed && !ftsDisabledReason;
    const partial =
      enrichmentDegraded ||
      ftsPartial ||
      unavailable ||
      vectorDegraded.semanticFailed ||
      vectorDegraded.metadataErrorCategory;
    // With FTS disabled and no semantic hits there is no fallback order to preserve.
    // The graph can still supply a pointer while the response remains partial.
    const exactFallback = ftsDisabledReason !== undefined && merged.length === 0;
    const expand = compact && (!partial || exactFallback);
    const { exactSymbols, exactLookupFailed } = expand
      ? await timer.time('compact_identifiers', this.compactExactSymbols(repo, searchQuery))
      : { exactSymbols: [], exactLookupFailed: false };

    // End-to-end wall time — deliberately a separate mark so callers can
    // compare sum(phases) vs wall to see how much Promise.all concurrency
    // saved. Must come before summary() so it's included.
    timer.mark('wall', performance.now() - wallStart);
    const timing = timer.summary();
    logQueryTiming(searchQuery, timing);

    // Compose a single `warning` from all degraded conditions (FTS-missing
    // and/or a real enrichment failure) so neither overwrites the other, and
    // flag `partial` when enrichment was lost. Both are omitted on the clean
    // path, leaving the success-path response shape byte-identical.
    const warnings: string[] = [];
    if (!ftsUsed) {
      // #2767: attach what THIS session resolved (repo/branch/indexed-at) so a
      // CLI/MCP mismatch is visible in the warning itself rather than requiring
      // a separate debugging round-trip. tri-review NEW-3: `indexedAt` reads
      // from `lastObservedPoolState` (kept current by ensureInitialized's
      // staleness check, including a same-call reinit) rather than the `repo`
      // handle resolved before that check ran — a warm backend that just
      // reopened against a newer on-disk index must not warn with stale
      // metadata. No extra I/O: the map is already maintained per-request.
      const warningContext = {
        repoName: repo.name,
        branch: repo.branch,
        indexedAt: this.lastObservedPoolState.get(repo.lbugPath)?.indexedAt ?? repo.indexedAt,
      };
      // Real errors (timeout, connection reset) need their own diagnosis.
      // When some indexes are also missing, preserve both causes and append
      // their repair guidance below even though no FTS query succeeded.
      warnings.push(
        ftsQueryErrors
          ? ftsQueryFailedWarning(
              { ...warningContext, lastErrorRedacted: ftsQueryErrors[0] },
              !!ftsMissingIndexes?.length,
            )
          : ftsDegradedWarning(warningContext, ftsDisabledReason),
      );
    } else if (ftsQueryErrors) {
      // #2767: at least one FTS table succeeded (ftsUsed=true) but another
      // hit a real, non-benign error — results may be silently missing
      // matches from that table with no signal, the same "partial success"
      // shape the enrichmentDegraded branch below already surfaces. Mirror
      // that convention instead of only logging server-side.
      warnings.push(
        `FTS keyword search partially failed — ${ftsQueryErrors.length} of the configured indexes hit a query error and were skipped; results may be missing matches from those node types (see server logs).`,
      );
    }
    if (ftsMissingIndexes?.length && (ftsUsed || ftsQueryErrors)) {
      warnings.push(
        `FTS keyword search is incomplete: missing configured indexes (${ftsMissingIndexes.join(', ')}). ` +
          'Results may be missing matches from those node types. Run `gitnexus analyze --repair-fts`.',
      );
    }
    // #2331: a CJK query against a server process resolving
    // GITNEXUS_FTS_CJK_SEGMENTATION to 'none' silently misses sub-phrase
    // matches with no other signal — this is the only place an agent driving
    // GitNexus through the query tool can learn the capability exists.
    try {
      const cjkMode = getSearchFTSCjkSegmentation();
      if (containsSegmentableCjkRun(searchQuery) && cjkMode !== 'bigram') {
        warnings.push(
          'Query contains CJK characters — sub-phrase matches require GITNEXUS_FTS_CJK_SEGMENTATION=bigram set for both `analyze` and this server process, then `gitnexus analyze --force`.',
        );
      } else if (
        cjkMode === 'bigram' &&
        searchQuery.length > MAX_CJK_SEGMENTATION_QUERY_LENGTH &&
        containsSegmentableCjkRun(searchQuery)
      ) {
        // #2339: bigram mode is enabled, but the query exceeds the length
        // cap that guards segmentCjkSpans's per-character allocation cost —
        // applyCjkSegmentationIfEnabled silently skips segmentation above
        // this length, so an over-cap CJK query returns zero results for
        // text that IS indexed and present verbatim, with no other signal.
        warnings.push(
          `Query exceeds the ${MAX_CJK_SEGMENTATION_QUERY_LENGTH}-character CJK segmentation cap — ` +
            'sub-phrase matches are skipped for this query even though GITNEXUS_FTS_CJK_SEGMENTATION=bigram is enabled. Shorten the query to search within the cap.',
        );
      }
    } catch (err) {
      rethrowSymbolIdentityError(err);
      // Best-effort diagnostic only — never fail the query over it.
      logQueryError('query:cjk-warning', err);
    }
    // #2339: the checks above only compare the QUERY's own content against
    // the live process's mode — they can't detect "server mode is 'bigram'
    // but the on-disk index was actually built under 'none'/legacy" (env var
    // changed without a full --force re-analyze, or a plain/--repair-fts
    // analyze ran instead). That mismatch affects every CJK query against
    // this repo, not just one whose own text happens to contain CJK, so it's
    // a separate, unconditional check — not folded into the branches above.
    //
    // Hoisted out of the try below so the vector-width check after it reads the
    // same meta instead of paying a second read per query, and so an invalid
    // GITNEXUS_FTS_CJK_SEGMENTATION (the only thing that actually throws in
    // there) cannot take an unrelated diagnostic down with it. Needs no guard
    // of its own: loadMeta() returns null on any read/parse failure.
    try {
      // meta.json is on-disk state inside the analyzed repo, read via a
      // schema-less JSON.parse — not trusted input. Validate before
      // interpolating it into agent-visible tool output (#2339): an
      // unrecognized value is itself evidence of a corrupt/foreign index,
      // reported generically rather than echoed verbatim.
      const persistedMode = meta?.cjkSegmentation;
      if (meta && persistedMode !== undefined && !isSupportedCjkSegmentationMode(persistedMode)) {
        warnings.push(
          "This repo's index metadata has an unrecognized CJK segmentation mode stamp — the index " +
            'may be corrupt or from an incompatible GitNexus version. Run `gitnexus analyze --force` to rebuild it.',
        );
      } else if (
        meta &&
        cjkSegmentationModeMismatch(meta.cjkSegmentation, getSearchFTSCjkSegmentation())
      ) {
        warnings.push(
          `Index was built with CJK segmentation mode '${meta.cjkSegmentation ?? 'none'}', but this ` +
            `server is resolving '${getSearchFTSCjkSegmentation()}' — sub-phrase CJK search results ` +
            'may be incomplete. Set GITNEXUS_FTS_CJK_SEGMENTATION to the same value for both the ' +
            '`analyze` process and this server, then run `gitnexus analyze --force` to rebuild under ' +
            "the agreed mode (do not assume the live server's mode is the one to keep — re-analyzing " +
            'under the wrong mode can strip an already-working bigram-segmented index back to `none`).',
        );
      }
    } catch (err) {
      rethrowSymbolIdentityError(err);
      // loadMeta() itself never throws (it returns null on any read/parse
      // failure) — the actual throw source here is getSearchFTSCjkSegmentation()
      // on an invalid env value, same root cause as the catch above. This is
      // a separate, independently-guarded diagnostic though, so it gets its
      // own log context rather than sharing 'query:cjk-warning'.
      logQueryError('query:cjk-mode-drift', err);
    }
    // #2798: the query-side half of the vector-column width guard. `analyze`
    // compares `RepoMeta.embeddingDims` against its own live width and forces a
    // full rebuild; a SERVING process cannot rebuild anything, so it says so
    // instead. `CodeEmbedding.embedding` is `FLOAT[N]` fixed at build time, and
    // when this process embeds at a different N the vector CALL fails its CAST
    // and the exact-scan fallback scores a query vector against stored vectors
    // of another length — wrong or empty semantic hits whose only trace was a
    // once-per-process server log the agent driving this tool never sees.
    //
    // Warn, never refuse: BM25 results are still good, and the hybrid answer
    // minus its semantic lane beats no answer at all. Same shape as the CJK
    // drift check above — composed into `warnings`, recomputed per query rather
    // than latched, and carrying the fix rather than just the symptom.
    const queryEmbeddingDims = vectorDegraded.embeddingDims;
    if (
      queryEmbeddingDims !== undefined &&
      meta &&
      embeddingDimsMismatch(meta.embeddingDims, queryEmbeddingDims)
    ) {
      // Only NAME a recorded width that could be one — meta.json is untrusted,
      // schema-less on-disk state, so a value that is not a positive integer is
      // reported generically rather than echoed into agent-visible output (the
      // reason the CJK stamp above is validated, and what run-analyze does with
      // the same field).
      const recordedDims: unknown = meta.embeddingDims;
      const built =
        typeof recordedDims === 'number' && Number.isInteger(recordedDims) && recordedDims > 0
          ? `FLOAT[${recordedDims}]`
          : 'an unrecognized width';
      warnings.push(
        `Index's vector column was built at ${built}, but this server embeds queries at ` +
          `FLOAT[${queryEmbeddingDims}] — semantic search results may be wrong or missing (the ` +
          'width is fixed when the index is built, and no incremental run revisits it). Re-run ' +
          '`gitnexus analyze --force` with the embedding configuration this server uses, or pin ' +
          'both sides to one width with GITNEXUS_EMBEDDING_DIMS (or `analyze --embedding-dims`). ' +
          'Keyword results are unaffected.',
      );
    }
    if (vectorDegraded.semanticFailed) {
      warnings.push(
        ftsUsed
          ? 'Semantic search failed; results are keyword-only. Graph and keyword search remain available.'
          : 'Semantic search failed; graph search remains available.',
      );
    } else if (vectorDegraded.metadataErrorCategory) {
      warnings.push(SEMANTIC_METADATA_WARNING);
      if (!this.warnedSemanticMetadataError) {
        this.warnedSemanticMetadataError = true;
        logger.warn(
          { category: vectorDegraded.metadataErrorCategory },
          'GitNexus [query:vector]: semantic search metadata lookup failed',
        );
      }
    } else if (vectorDegraded.reason) {
      warnings.push(vectorDegraded.reason);
    }
    if (enrichmentDegraded) {
      warnings.push(
        'Symbol enrichment partially failed — some process/cohesion/content data may be missing from these results (see server logs).',
      );
    }
    if (exactLookupFailed) {
      warnings.push(
        'Compact query identifier lookup failed — exact symbol matches may be missing.',
      );
    }
    const useCandidates = expand && (!exactLookupFailed || exactSymbols.length > 0);
    return {
      processes,
      process_symbols,
      definitions: returnedDefinitions,
      timing,
      ...(useCandidates && {
        compactCandidates: {
          filePaths: bm25SearchResult?.filePaths ?? [],
          mergedFilePaths: bm25SearchResult?.mergedFilePaths ?? [],
          symbols: merged
            .map(([, { data }]) => data)
            .filter(
              (hit) => hit.nodeId && hit.filePath && hit.type !== 'File' && hit.startLine != null,
            )
            // Allow all three hydrated matches from each of the first 50 files.
            .slice(0, 3 * COMPACT_CANDIDATE_LIMIT)
            .map((hit) => ({
              id: hit.nodeId,
              name: hit.name,
              filePath: hit.filePath,
              type: hit.type,
              startLine: hit.startLine,
            })),
          exactSymbols,
        },
      }),
      ...(contentAvailability ? { contentAvailability } : {}),
      ...(warnings.length > 0 && { warning: warnings.join(' ') }),
      ...((partial || exactLookupFailed) && { partial: true }),
    };
  }

  private async compactExactSymbols(
    repo: RepoHandle,
    query: string,
  ): Promise<{ exactSymbols: CompactQueryHit[]; exactLookupFailed?: boolean }> {
    const names = compactQueryIdentifiers(query);
    if (names.length === 0) return { exactSymbols: [] };
    const match = `MATCH (n)
      WHERE n.name IN $names AND n.filePath <> '' AND n.startLine IS NOT NULL
        AND (n.isDetail IS NULL OR n.isDetail = false)
        AND NOT n.id STARTS WITH 'BasicBlock:'`;
    const lookup = async (terms: string[], projection: string) => {
      const rows = await executeParameterized(repo.lbugPath, `${match} ${projection}`, {
        names: terms,
      });
      return rows.map((row) => {
        assertSymbolRowIdentity(row);
        assertSymbolFilePath(row.id ?? row[0], row.filePath ?? row[3]);
        return {
          id: row.id ?? row[0],
          name: row.name ?? row[1],
          type: row.type ?? row[2],
          filePath: row.filePath ?? row[3],
          startLine: row.startLine ?? row[4],
        };
      });
    };

    let exactSymbols: CompactQueryHit[] = [];
    try {
      exactSymbols = await lookup(
        names,
        `RETURN n.id AS id, n.name AS name, labels(n) AS type,
                n.filePath AS filePath, n.startLine AS startLine
         ORDER BY name, filePath, startLine, id LIMIT ${COMPACT_CANDIDATE_LIMIT}`,
      );
      if (exactSymbols.length < COMPACT_CANDIDATE_LIMIT) return { exactSymbols };

      // A common name can fill the page. Recover one row per missing name in a
      // single grouped read, reserving the first hit of every name already seen.
      const first = new Map<string, CompactQueryHit>();
      const repeats: CompactQueryHit[] = [];
      for (const hit of exactSymbols) {
        if (first.has(hit.name)) repeats.push(hit);
        else first.set(hit.name, hit);
      }
      const missing = names.filter((name) => !first.has(name));
      if (!missing.length) return { exactSymbols };
      const recovered = await lookup(
        missing,
        `WITH n.name AS sym, min(n.id) AS firstId
         MATCH (m) WHERE m.id = firstId
         RETURN m.id AS id, m.name AS name, labels(m) AS type,
                m.filePath AS filePath, m.startLine AS startLine
         ORDER BY name LIMIT ${COMPACT_CANDIDATE_LIMIT}`,
      );
      if (recovered.length) {
        const ranked = [...first.values(), ...recovered, ...repeats];
        exactSymbols = ranked.slice(0, COMPACT_CANDIDATE_LIMIT);
      }
      return { exactSymbols };
    } catch (error) {
      rethrowSymbolIdentityError(error);
      logQueryError('query:compact-identifiers', error);
      return { exactSymbols, exactLookupFailed: true };
    }
  }

  /**
   * BM25 keyword search helper - uses LadybugDB FTS for always-fresh results
   */
  private async bm25Search(
    repo: RepoHandle,
    query: string,
    limit: number,
    disabledReason?: FtsDisabledReason,
    compact = false,
  ): Promise<{
    results: any[];
    ftsUsed: boolean;
    filePaths?: string[];
    mergedFilePaths?: string[];
    nonBenignErrors?: string[];
    missingIndexes?: string[];
  }> {
    if (disabledReason) return { results: [], ftsUsed: false };
    let searchFTSFromLbug;
    try {
      ({ searchFTSFromLbug } = await import('../../core/search/bm25-index.js'));
    } catch (err: any) {
      rethrowSymbolIdentityError(err);
      // Module import can fail in sandboxed MCP contexts (#1489)
      logger.warn(
        { err: err?.message },
        'GitNexus: bm25-index.js import failed — falling back to semantic-only',
      );
      return { results: [], ftsUsed: false };
    }
    let ftsResponse;
    try {
      ftsResponse = compact
        ? await searchFTSFromLbug(query, limit, repo.lbugPath, undefined, COMPACT_CANDIDATE_LIMIT)
        : await searchFTSFromLbug(query, limit, repo.lbugPath);
    } catch (err: any) {
      rethrowSymbolIdentityError(err);
      // Swallowed, gracefully-degraded failure: the search falls back to
      // semantic-only (a valid result), and the most common cause is simply an
      // un-indexed FTS extension — a normal configuration, not an operation
      // error. Logged at warn (matching the sibling import-failure fallback
      // above), never error, so it does not raise a false alarm.
      logger.warn(
        { err: err.message },
        'GitNexus: BM25/FTS search failed (FTS indexes may not exist) — falling back to semantic-only',
      );
      return { results: [], ftsUsed: false };
    }

    // Guard against unexpected response shape (#1489) — ftsResponse.results
    // could be undefined when the FTS extension is unavailable in the MCP process.
    const bm25Results: BM25SearchResult[] = ftsResponse?.results ?? [];
    const ftsUsed = ftsResponse?.ftsAvailable ?? false;
    const nonBenignErrors = ftsResponse?.nonBenignErrors;
    const missingIndexes = ftsResponse?.missingIndexes;

    const results: any[] = [];

    // FTS supplies at most three exact symbol IDs per file. Fetch a bounded
    // batch of files together instead of scanning the graph once per file.
    // Keep the database's ORDER BY for each file, including null line values.
    // `labels(n)`, not `labels(n)[0]`: LadybugDB returns the label as a scalar
    // string, so `[0]` is always '' and no keyword hit would carry its type (#4442).
    const symbolColumns =
      'n.id AS id, n.name AS name, labels(n) AS type, n.filePath AS filePath, n.startLine AS startLine, n.endLine AS endLine';
    const hydratedSymbols = new Map<BM25SearchResult, any[]>();
    for (const hit of bm25Results) {
      assertIdentityFields(hit.filePath);
      for (const nodeId of hit.nodeIds ?? []) assertSymbolIdentity(nodeId);
    }
    for (const hits of chunk(
      bm25Results.filter((hit) => hit.nodeIds?.length),
      LBUG_QUERY_BATCH_SIZE,
    )) {
      const hitsByNodeId = new Map<string, Set<BM25SearchResult>>();
      for (const hit of hits) {
        for (const nodeId of hit.nodeIds!) {
          if (!hitsByNodeId.has(nodeId)) hitsByNodeId.set(nodeId, new Set());
          hitsByNodeId.get(nodeId)!.add(hit);
        }
      }
      try {
        const symbols = await executeParameterized(
          repo.lbugPath,
          `
              MATCH (n)
              WHERE n.id IN $nodeIds
              RETURN ${symbolColumns}
              ORDER BY startLine, id
            `,
          { nodeIds: [...hitsByNodeId.keys()] },
        );
        for (const sym of symbols) assertSymbolRowIdentity(sym);
        for (const hit of hits) hydratedSymbols.set(hit, []);
        for (const sym of symbols) {
          for (const hit of hitsByNodeId.get(sym.id ?? sym[0]) ?? []) {
            hydratedSymbols.get(hit)!.push(sym);
          }
        }
      } catch (err) {
        rethrowSymbolIdentityError(err);
        // A batch failure must not downgrade otherwise-readable files. Retry
        // those files individually through the existing fallback below.
      }
    }

    for (const bm25Result of bm25Results) {
      const fullPath = bm25Result.filePath;
      assertIdentityFields(fullPath);
      for (const nodeId of bm25Result.nodeIds ?? []) assertSymbolIdentity(nodeId);
      try {
        // Prefer direct nodeId lookup (exact FTS-matched nodes) over filePath fallback.
        // Without this, LIMIT 3 on filePath returns arbitrary symbols rather than
        // the nodes that actually scored highest in the BM25 index.
        const nodeIds = bm25Result.nodeIds?.length ? bm25Result.nodeIds : null;
        const symbols =
          hydratedSymbols.get(bm25Result) ??
          (nodeIds
            ? await executeParameterized(
                repo.lbugPath,
                `
              MATCH (n)
              WHERE n.id IN $nodeIds
              RETURN ${symbolColumns}
              ORDER BY startLine, id
            `,
                { nodeIds },
              )
            : await executeParameterized(
                repo.lbugPath,
                // Same BasicBlock exclusion as detect_changes (#2082 U7): on a
                // --pdg index a function-heavy file has far more BasicBlock rows
                // than symbols, so an unfiltered LIMIT 3 would surface nameless
                // substrate rows and displace the real symbols.
                `
              MATCH (n)
              WHERE n.filePath = $filePath
                AND NOT n.id STARTS WITH 'BasicBlock:'
              RETURN ${symbolColumns}
              ORDER BY startLine, id
              LIMIT 3
            `,
                { filePath: fullPath },
              ));

        if (symbols.length > 0) {
          for (const sym of symbols) {
            assertSymbolRowIdentity(sym);
            results.push({
              nodeId: sym.id || sym[0],
              name: sym.name || sym[1],
              type: sym.type || sym[2],
              filePath: sym.filePath || sym[3],
              // Raw 0-based here — `bm25Search` is only called from `query()`,
              // whose aggregation loop applies `toDisplayLine` once (see below).
              // Converting here too would double-shift BM25-matched lines (#2380).
              startLine: sym.startLine ?? sym[4],
              endLine: sym.endLine ?? sym[5],
              bm25Score: bm25Result.score,
            });
          }
        } else {
          const fileName = fullPath.split('/').pop() || fullPath;
          results.push({
            name: fileName,
            type: 'File',
            filePath: bm25Result.filePath,
            bm25Score: bm25Result.score,
          });
        }
      } catch (err) {
        rethrowSymbolIdentityError(err);
        const fileName = fullPath.split('/').pop() || fullPath;
        results.push({
          name: fileName,
          type: 'File',
          filePath: bm25Result.filePath,
          bm25Score: bm25Result.score,
        });
      }
    }

    return {
      results,
      ftsUsed,
      ...(ftsResponse?.filePaths && { filePaths: ftsResponse.filePaths }),
      // BM25 already merges by path. Keep its ranking before three symbols per
      // file can consume the compact symbol budget.
      ...(compact && {
        mergedFilePaths: bm25Results.slice(0, COMPACT_CANDIDATE_LIMIT).map((hit) => hit.filePath),
      }),
      ...(nonBenignErrors && { nonBenignErrors }),
      ...(missingIndexes && { missingIndexes }),
    };
  }

  /**
   * Keyword-only indexes are the default. Do not put this on `query.warning`
   * (that field is reserved for FTS/stack degradation). Log once per backend.
   */
  private logKeywordOnlyEmbeddings(): void {
    if (this.warnedNoEmbeddingVectors) return;
    this.warnedNoEmbeddingVectors = true;
    logger.warn(
      'GitNexus [query:vector]: This index has no embedding vectors — results are keyword-only. Enable embeddings in `.gitnexusrc` (auto-sync honors that file) or run `gitnexus analyze --embeddings`.',
    );
  }

  /**
   * Semantic vector search helper
   */
  private async semanticSearch(
    repo: RepoHandle,
    query: string,
    limit: number,
    degraded?: VectorSearchDiagnostics,
  ): Promise<any[]> {
    try {
      if (repo.generationUnknown) {
        if (degraded)
          degraded.reason =
            'Semantic search is unavailable because the graph generation is unverified. Run gitnexus analyze; graph and keyword search remain available.';
        return [];
      }
      let metadata = await this.readToolMetadata(repo);
      let metadataDirectory = path.dirname(repo.lbugPath);
      const storeRoot = repo.storagePath ? storeRootOfCheckoutSlot(repo.storagePath) : null;
      if (
        storeRoot &&
        path.relative(path.join(storeRoot, 'commits'), path.dirname(metadataDirectory)) === ''
      ) {
        // The immutable graph can be shared while vector receipts belong to
        // this checkout. Only use its receipt if it still names this graph.
        const checkoutMeta = await loadOptionalMeta(repo.storagePath);
        if (!checkoutMeta || !metadataMatchesGraph(repo.storagePath, checkoutMeta, repo.lbugPath)) {
          if (degraded)
            degraded.reason =
              'Semantic search is unavailable because the checkout vector receipt is unverified. Graph and keyword search remain available.';
          return [];
        }
        metadata = checkoutMeta;
        metadataDirectory = repo.storagePath;
      }
      if (repo.generationUnknown) {
        if (degraded)
          degraded.reason =
            'Semantic search is unavailable because the graph generation is unverified. Run gitnexus analyze; graph and keyword search remain available.';
        return [];
      }
      const selection = selectVectorGeneration(
        metadataDirectory,
        metadata,
        repo.lbugPath,
        getExactScanLimit(),
      );
      if (selection.kind === 'unavailable') {
        if (degraded && selection.reason === 'embedding-pending') {
          const failure = await deferredFailure(metadataDirectory, metadata);
          if (failure) {
            degraded.reason = `${failure} Graph and keyword search remain available.`;
          } else if (metadata?.embeddingDeferred) {
            degraded.reason =
              'Embeddings are pending for this graph. Graph and keyword search remain available.';
          } else {
            degraded.reason =
              'Semantic search is unavailable while embeddings are pending. Run gitnexus analyze to resume; graph and keyword search remain available.';
          }
        } else if (degraded && selection.reason !== 'embeddings-unavailable')
          degraded.reason = `Semantic search is unavailable (${selection.reason}). Run gitnexus analyze; graph and keyword search remain available.`;
        return [];
      }
      let bestChunks = new Map<
        string,
        { distance: number; chunkIndex: number; startLine: number; endLine: number }
      >();
      if (selection.kind === 'ready') {
        const { searchVectorGeneration } =
          await import('../../core/embeddings/vector-generation-search.js');
        const chunks = await searchVectorGeneration(
          { metadataDirectory, metadata, graphPath: repo.lbugPath },
          async () => {
            const { embedQuery, getEmbeddingDims } = await import('../core/embedder.js');
            const queryVec = await embedQuery(query);
            if (degraded) degraded.embeddingDims = getEmbeddingDims();
            return queryVec;
          },
          limit,
          getVectorMaxDistance(DEFAULT_MCP_VECTOR_MAX_DISTANCE),
        );
        bestChunks = new Map((chunks ?? []).map(({ nodeId, ...chunk }) => [nodeId, chunk]));
      } else {
        // Check if embedding table exists before loading the model (avoids heavy model init when embeddings are off)
        let tableCheck: Awaited<ReturnType<typeof executeQuery>>;
        try {
          // determinism: probe — COUNT(*) without grouping returns a single row.
          tableCheck = await executeQuery(
            repo.lbugPath,
            `MATCH (e:${EMBEDDING_TABLE_NAME}) RETURN COUNT(*) AS cnt LIMIT 1`,
          );
        } catch (err) {
          rethrowSymbolIdentityError(err);
          if (!isMissingLegacyEmbeddingTable(err)) throw err;
          tableCheck = [];
        }
        const count = tableCheck[0]?.cnt ?? tableCheck[0]?.[0];
        if (count == null || count === 0 || count === 0n) {
          checkEmptyLegacyEmbeddings(metadata?.stats?.embeddings);
          this.logKeywordOnlyEmbeddings();
          return [];
        }
        // Only now are there legacy vectors to refuse: a never-embedded index
        // keeps the keyword-only notice above. Still before any model load.
        const { resolveEmbeddingIdentity } =
          await import('../../core/embeddings/embedding-identity.js');
        const { legacyVectorsServable } =
          await import('../../core/embeddings/embedding-job-identity.js');
        if (!legacyVectorsServable(resolveEmbeddingIdentity())) {
          if (degraded)
            degraded.reason =
              'Semantic search is unavailable because local embedding validation changed. Run gitnexus analyze --embeddings to rebuild; existing vectors are retained.';
          return [];
        }

        const { embedQuery, getEmbeddingDims } = await import('../core/embedder.js');
        const queryVec = await embedQuery(query);
        const dims = getEmbeddingDims();
        // #2798: the width this query vector really was produced at — the same
        // value the CAST below binds against the index's `FLOAT[N]` column, and
        // therefore the only honest comparand for query()'s drift warning.
        if (degraded) degraded.embeddingDims = dims;
        const queryVecStr = `[${queryVec.join(',')}]`;
        const maxDistance = getVectorMaxDistance(DEFAULT_MCP_VECTOR_MAX_DISTANCE);
        let vectorReady = false;
        try {
          vectorReady = await ensureVectorExtension(repo.lbugPath);
        } catch (err) {
          rethrowSymbolIdentityError(err);
          if (!this.warnedVectorLoadFailed) {
            this.warnedVectorLoadFailed = true;
            logger.warn(
              { err },
              'GitNexus [query:vector]: vector extension load failed; using exact scan fallback',
            );
          }
        }

        // Try the vector lane only after its lazy load succeeds. An unavailable
        // extension is already reported by ExtensionManager; an index/query
        // failure below gets its own once-per-backend diagnostic before the exact
        // scan fallback.
        let vectorLaneRan = false;
        if (vectorReady) {
          try {
            bestChunks = await collectBestChunks(limit, async (fetchLimit) => {
              const vectorQuery = `
            CALL QUERY_VECTOR_INDEX('${EMBEDDING_TABLE_NAME}', '${EMBEDDING_INDEX_NAME}',
              CAST(${queryVecStr} AS FLOAT[${dims}]), ${fetchLimit})
            YIELD node AS emb, distance
            WITH emb, distance
            WHERE distance < ${maxDistance}
            RETURN emb.nodeId AS nodeId, emb.chunkIndex AS chunkIndex,
                   emb.startLine AS startLine, emb.endLine AS endLine, distance
            ORDER BY distance
          `;

              const embResults = await executeQuery(repo.lbugPath, vectorQuery);
              for (const row of embResults) assertQueryIdentity(row, 'nodeId', 0);
              return embResults.map((row) => ({
                nodeId: row.nodeId ?? row[0],
                chunkIndex: row.chunkIndex ?? row[1] ?? 0,
                startLine: row.startLine ?? row[2] ?? 0,
                endLine: row.endLine ?? row[3] ?? 0,
                distance: row.distance ?? row[4],
              }));
            });
            vectorLaneRan = true;
          } catch (err) {
            rethrowSymbolIdentityError(err);
            bestChunks = new Map();
            if (!this.warnedVectorQueryFailed) {
              // Rare diagnostic: surface why semantic search fell back to the
              // exact scan. Emitted once per `LocalBackend` instance lifetime to
              // avoid noisy stderr on hot semantic-search paths (DoD §2.8).
              this.warnedVectorQueryFailed = true;
              logger.warn(
                { err },
                'GitNexus [query:vector]: vector index query failed; using exact scan fallback',
              );
            }
          }
        }

        if (bestChunks.size === 0) {
          const embeddingCount = Number(tableCheck[0].cnt ?? tableCheck[0][0] ?? 0);
          const exactLimit = getExactScanLimit();
          if (embeddingCount > exactLimit) {
            // #3014: an empty vector answer is a real "no matches". When the
            // vector lane could not run, the empty result only means the exact
            // scan was skipped, so say so instead of looking like no matches.
            if (degraded && !vectorLaneRan) {
              degraded.reason =
                `Semantic search is unavailable (the vector index could not be used, and ${embeddingCount} ` +
                `embeddings exceed the exact-scan limit of ${exactLimit}). Raise ` +
                'GITNEXUS_SEMANTIC_EXACT_SCAN_LIMIT to allow the slower exact scan.';
            }
            return [];
          }

          const rows = await executeQuery(
            repo.lbugPath,
            `
          MATCH (e:${EMBEDDING_TABLE_NAME})
          RETURN e.nodeId AS nodeId, e.chunkIndex AS chunkIndex,
                 e.startLine AS startLine, e.endLine AS endLine, e.embedding AS embedding
        `,
          );
          for (const row of rows) assertQueryIdentity(row, 'nodeId', 0);
          const exactRows: ExactEmbeddingRow[] = rows.map((row) => ({
            nodeId: row.nodeId ?? row[0],
            chunkIndex: row.chunkIndex ?? row[1] ?? 0,
            startLine: row.startLine ?? row[2] ?? 0,
            endLine: row.endLine ?? row[3] ?? 0,
            embedding: row.embedding ?? row[4] ?? [],
          }));
          bestChunks = new Map(
            rankExactEmbeddingRows(exactRows, queryVec, limit, maxDistance).map((row) => [
              row.nodeId,
              {
                distance: row.distance,
                chunkIndex: row.chunkIndex,
                startLine: row.startLine,
                endLine: row.endLine,
              },
            ]),
          );
        }
      }
      if (bestChunks.size === 0) return [];

      const results: any[] = [];

      // Named `bestChunk`, not `chunk`: the module-level `chunk` helper is in
      // scope here, and a shadowing local silently turns any later `chunk.x`
      // into a property read on the function.
      for (const [nodeId, bestChunk] of Array.from(bestChunks.entries()).slice(0, limit)) {
        assertSymbolIdentity(nodeId);
        const labelEndIdx = nodeId.indexOf(':');
        const label = labelEndIdx > 0 ? nodeId.substring(0, labelEndIdx) : 'Unknown';

        // Validate label against known node types to prevent Cypher injection
        if (!VALID_NODE_LABELS.has(label)) continue;

        try {
          const nodeQuery =
            label === 'File'
              ? `MATCH (n:File {id: $nodeId}) RETURN n.name AS name, n.filePath AS filePath`
              : `MATCH (n:\`${label}\` {id: $nodeId}) RETURN n.name AS name, n.filePath AS filePath`;

          const nodeRows = await executeParameterized(repo.lbugPath, nodeQuery, { nodeId });
          if (nodeRows.length > 0) {
            const nodeRow = nodeRows[0];
            assertIdentityFields(
              queryRowValue(nodeRow, 'name', 0),
              queryRowValue(nodeRow, 'filePath', 1),
            );
            results.push({
              nodeId,
              name: nodeRow.name ?? nodeRow[0] ?? '',
              type: label,
              filePath: nodeRow.filePath ?? nodeRow[1] ?? '',
              distance: bestChunk.distance,
              startLine: bestChunk.startLine,
              endLine: bestChunk.endLine,
            });
          }
        } catch (err) {
          rethrowSymbolIdentityError(err);
          if (degraded) degraded.metadataErrorCategory ??= classifySemanticSearchError(err);
        }
      }

      return results;
    } catch (err) {
      rethrowSymbolIdentityError(err);
      // Embeddings disabled is the common, silent case. Missing/unloadable
      // local stacks (#2370/#2372) surface their actionable message; any other
      // unexpected vector failure (#4807) also reports degraded keyword-only
      // mode and logs once per LocalBackend instance so silent vector failures
      // cannot masquerade as healthy empty matches.
      const message = err instanceof Error ? err.message : '';
      const isDegradedVectorError =
        isMissingLocalEmbeddingStackMessage(message) ||
        isLocalEmbeddingRuntimeBlockerMessage(message) ||
        isLocalEmbeddingSidecarAbortMessage(message);
      if (isDegradedVectorError) {
        if (degraded) degraded.reason = message;
        if (!this.warnedMissingEmbeddingStack) {
          this.warnedMissingEmbeddingStack = true;
          logger.warn(`GitNexus [query:vector]: ${message}`);
        }
      } else {
        if (degraded) {
          degraded.reason = 'Semantic search failed.';
          degraded.semanticFailed = true;
        }
        if (!this.warnedSemanticSearchError) {
          this.warnedSemanticSearchError = true;
          // Log only a safe error category (never the raw Error, message, or
          // `.cause`) so private mirror URLs (e.g. HF_ENDPOINT with query
          // strings) or HTTP response bodies cannot leak into logs.
          logger.warn(
            { category: classifySemanticSearchError(err) },
            'GitNexus [query:vector]: semantic search failed',
          );
        }
      }
      return [];
    }
  }

  async executeCypher(
    repoName: string,
    query: string,
    params: Record<string, unknown> = {},
  ): Promise<any> {
    const repo = await this.resolveRepo(repoName);
    return this.cypher(repo, { query, params });
  }

  private async cypher(
    repo: RepoHandle,
    // #2175: "statement" is the advertised param; "query" is the legacy alias,
    // still accepted (and the field the internal executeCypher() passes). New wins.
    request: { query?: string; statement?: string; params?: Record<string, unknown> },
  ): Promise<any> {
    await this.ensureInitialized(repo);

    if (!isLbugReady(repo.lbugPath)) {
      return { error: 'LadybugDB not ready. Index may be corrupted.' };
    }
    if (request.params !== undefined && !isValidQueryParams(request.params)) {
      return {
        error: '"params" must be a plain object with scalar values (string/number/boolean/null).',
      };
    }

    const cypherText = resolveAliasString(request.statement, request.query) ?? '';
    if (!cypherText.trim()) {
      // Mirror query()'s friendly required-param error instead of letting an empty
      // string fall through to a raw LadybugDB prepare error (#2175 review).
      return { error: 'statement (or legacy query) parameter is required and cannot be empty.' };
    }

    try {
      const result = await executeParameterized(repo.lbugPath, cypherText, request.params ?? {});
      return result;
    } catch (err: any) {
      const msg = err.message || 'Query failed';
      if (isReadOnlyDbError(err)) {
        return {
          error:
            'Write operations (CREATE, DELETE, SET, MERGE, REMOVE, DROP, ALTER, COPY, DETACH) are not allowed. The knowledge graph is read-only.',
        };
      }
      if (isWalCorruptionError(err)) {
        return {
          error: msg,
          recoverySuggestion: WAL_RECOVERY_SUGGESTION,
        };
      }
      return { error: msg };
    }
  }

  /**
   * Format raw Cypher result rows as a markdown table for LLM readability.
   * Falls back to raw result if rows aren't tabular objects.
   */
  private formatCypherAsMarkdown(result: any): any {
    if (!Array.isArray(result)) return result;
    if (result.length === 0) return { markdown: '', row_count: 0 };

    const firstRow = result[0];
    if (typeof firstRow !== 'object' || firstRow === null) return result;

    const keys = Object.keys(firstRow);
    if (keys.length === 0) return result;

    const header = '| ' + keys.map((key) => escapeTablePipes(key)).join(' | ') + ' |';
    const separator = '| ' + keys.map(() => '---').join(' | ') + ' |';
    const dataRows = result.map(
      (row: any) =>
        '| ' +
        keys
          .map((k) => {
            const v = row[k];
            if (v === null || v === undefined) return '';
            if (typeof v === 'object') return JSON.stringify(v);
            // Collapse newlines so a multi-line cell value (e.g. a symbol's
            // `content`) stays on one physical line. Otherwise the rendered row
            // spans multiple lines, which corrupts the table and breaks the
            // CLI's `--limit` line-based slicing (#2310 review).
            return String(v).replace(/\r?\n/g, ' ');
          })
          .map((text = '') => escapeTablePipes(text))
          .join(' | ') +
        ' |',
    );

    return {
      markdown: [header, separator, ...dataRows].join('\n'),
      row_count: result.length,
    };
  }

  /**
   * Count eligible modules before paging, then return only that page from LadybugDB.
   * Both scans use the same label fallback. The largest community represents its
   * module, with the lowest ID breaking ties regardless of row order.
   */
  private async aggregateClusters(repo: RepoHandle, limit: number) {
    const label = `CASE WHEN c.heuristicLabel <> '' THEN c.heuristicLabel
                        WHEN c.label <> '' THEN c.label ELSE 'Unknown' END`;
    const rows = await executeQuery(
      repo.lbugPath,
      `
      MATCH (c:Community)
      WITH ${label} AS moduleName, sum(c.symbolCount) AS symbols
      WHERE symbols >= 5
      WITH count(*) AS total
      MATCH (c:Community)
      WITH total, ${label} AS name, c.id AS cid, coalesce(c.symbolCount, 0) AS n,
           coalesce(c.cohesion, 0.0) AS cohesion
      WITH total, name, sum(n) AS symbolCount, sum(n * cohesion) AS weighted,
           count(*) AS subCommunities,
           list_reduce(collect({id: cid, size: n}), (a, b) ->
             CASE WHEN a.size > b.size OR (a.size = b.size AND a.id < b.id)
                  THEN a ELSE b END).id AS representative
      WHERE symbolCount >= 5
      RETURN representative AS id, name, symbolCount, weighted, subCommunities, total
      ORDER BY symbolCount DESC, id
      LIMIT ${Math.max(1, Math.trunc(limit))}
    `,
    );
    // A zero-length page still needs one row carrying the full count.
    return {
      clusters: rows.slice(0, limit).map((row) => {
        const name = row.name ?? row[1];
        const symbolCount = Number(row.symbolCount ?? row[2]);
        return {
          id: row.id ?? row[0],
          label: name,
          heuristicLabel: name,
          symbolCount,
          cohesion: Number(row.weighted ?? row[3]) / symbolCount,
          subCommunities: Number(row.subCommunities ?? row[4]),
        };
      }),
      total: Number(queryRowValue(rows[0], 'total', 5) ?? 0),
    };
  }

  private async overview(
    repo: RepoHandle,
    params: { showClusters?: boolean; showProcesses?: boolean; limit?: number },
  ): Promise<any> {
    await this.ensureInitialized(repo);

    const limit = params.limit || 20;
    const result: any = {
      repo: repo.name,
      repoPath: repo.repoPath,
      stats: repo.stats,
      indexedAt: repo.indexedAt,
      lastCommit: repo.lastCommit,
    };

    if (params.showClusters !== false) {
      try {
        result.clusters = (await this.aggregateClusters(repo, limit)).clusters;
      } catch {
        result.clusters = [];
      }
    }

    if (params.showProcesses !== false) {
      try {
        const processes = await executeQuery(
          repo.lbugPath,
          `
          MATCH (p:Process)
          RETURN p.id AS id, p.label AS label, p.heuristicLabel AS heuristicLabel, p.processType AS processType, p.stepCount AS stepCount
          ORDER BY p.stepCount DESC, p.id
          LIMIT ${limit}
        `,
        );
        result.processes = processes.map((p: any) => ({
          id: p.id || p[0],
          label: p.label || p[1],
          heuristicLabel: p.heuristicLabel || p[2],
          processType: p.processType || p[3],
          stepCount: p.stepCount || p[4],
        }));
      } catch {
        result.processes = [];
      }
    }

    return result;
  }

  /**
   * Patch the `type` field on candidates whose `labels(n)[0]` projection
   * came back empty — a known LadybugDB behaviour for several node types.
   *
   * Uses one scoped UNION query across the priority labels rather than
   * per-candidate round-trips, so cost is a single DB call regardless of how
   * many candidates need enrichment. No-op when every candidate already has a
   * non-empty type.
   *
   * The value labels (`Const` / `Variable` / `Static`) are included because a
   * value candidate otherwise surfaces with `kind: ""` — which reads as
   * "unknown kind" and, worse, makes the `kind` disambiguation hint unable to
   * filter it out (#2687).
   *
   * Ordinary query failures are swallowed: label enrichment is an optimisation for
   * downstream scoring and #480 Class/Interface BFS seeding; if it fails
   * the symbol still resolves, just without the kind-priority bonus.
   * Corrupt identities propagate to the context/impact error envelope.
   */
  private async enrichCandidateLabels(
    repo: RepoHandle,
    candidates: Array<{ id: string; type: string }>,
  ): Promise<void> {
    const ids = candidates.filter((c) => c.type === '' && c.id).map((c) => c.id);
    if (ids.length === 0) return;
    try {
      const rows = await executeParameterized(
        repo.lbugPath,
        `
        MATCH (n:\`Class\`) WHERE n.id IN $ids RETURN n.id AS id, 'Class' AS label
        UNION ALL
        MATCH (n:\`Interface\`) WHERE n.id IN $ids RETURN n.id AS id, 'Interface' AS label
        UNION ALL
        MATCH (n:\`Function\`) WHERE n.id IN $ids RETURN n.id AS id, 'Function' AS label
        UNION ALL
        MATCH (n:\`Method\`) WHERE n.id IN $ids RETURN n.id AS id, 'Method' AS label
        UNION ALL
        MATCH (n:\`Constructor\`) WHERE n.id IN $ids RETURN n.id AS id, 'Constructor' AS label
        UNION ALL
        MATCH (n:\`CodeElement\`) WHERE n.id IN $ids RETURN n.id AS id, 'CodeElement' AS label
        UNION ALL
        MATCH (n:\`Const\`) WHERE n.id IN $ids RETURN n.id AS id, 'Const' AS label
        UNION ALL
        MATCH (n:\`Variable\`) WHERE n.id IN $ids RETURN n.id AS id, 'Variable' AS label
        UNION ALL
        MATCH (n:\`Static\`) WHERE n.id IN $ids RETURN n.id AS id, 'Static' AS label
        `,
        { ids },
      );
      const labelById = new Map<string, string>();
      for (const r of rows as any[]) {
        assertQueryIdentity(r, 'id', 0, [['label', 1]]);
        const id = (r.id ?? r[0]) as string;
        const label = (r.label ?? r[1]) as string;
        if (id && label && !labelById.has(id)) labelById.set(id, label);
      }
      for (const c of candidates) {
        if (c.type === '' && labelById.has(c.id)) c.type = labelById.get(c.id) as string;
      }
    } catch (error) {
      rethrowSymbolIdentityError(error);
      /* best-effort — downstream resolvers still work without the label */
    }
  }

  /**
   * Score a symbol candidate for disambiguation ranking.
   *
   * Deterministic, no DB round-trip:
   *   - base 0.50
   *   - +0.40 when file_path hint matches (substring, case-insensitive)
   *   - +0.20 when kind hint exactly matches the candidate's kind
   *   - when no kind hint, a small priority bonus (Class > Interface >
   *     Function > Method > Constructor) to preserve the intuition that
   *     class-level names are usually what the user wanted.
   *
   * Capped at 1.0. Intentionally simple and inspectable — a future v2 can
   * plug in BM25/embedding signals here without changing the surrounding
   * resolver shape.
   */
  private scoreCandidate(
    c: { kind: string; filePath: string },
    hints: { file_path?: string; kind?: string },
  ): number {
    let s = 0.5;
    if (hints.file_path && c.filePath && typeof c.filePath === 'string') {
      if (c.filePath.toLowerCase().includes(hints.file_path.toLowerCase())) {
        s += 0.4;
      }
    }
    if (hints.kind && c.kind === hints.kind) {
      s += 0.2;
    }
    if (!hints.kind) {
      const priority: Record<string, number> = {
        Class: 5,
        Interface: 4,
        Function: 3,
        Method: 2,
        Constructor: 1,
      };
      s += (priority[c.kind] ?? 0) * 0.02;
    }
    return Math.min(1.0, s);
  }

  /**
   * Shared symbol resolver used by `context` and `impact`.
   *
   * Returns one of:
   *   - `{ kind: 'ok', symbol, resolvedLabel }` — single confident match
   *     (either direct UID, only one candidate after filtering, Class/
   *     Constructor collapse, or a top-scoring candidate with a clear gap
   *     to the runner-up).
   *   - `{ kind: 'ambiguous', candidates }` — multiple viable matches,
   *     sorted by score desc. Each candidate carries a relevance score.
   *   - `{ kind: 'not_found' }` — no matches at all.
   *
   * Preserves the #480 Class/Constructor preference: when the only
   * ambiguity is between a Class and its own Constructor (same name,
   * same filePath), the Class wins silently.
   */
  private async resolveSymbolCandidates(
    repo: RepoHandle,
    query: { uid?: string; name?: string; ownerName?: string; include_content?: boolean },
    hints: { file_path?: string; kind?: string },
  ): Promise<
    | {
        kind: 'ok';
        symbol: {
          id: string;
          name: string;
          type: string;
          filePath: string;
          startLine: number;
          endLine: number;
          content?: string;
        };
        resolvedLabel: string;
      }
    | {
        kind: 'ambiguous';
        candidates: Array<{
          id: string;
          name: string;
          type: string;
          filePath: string;
          startLine: number;
          endLine: number;
          score: number;
        }>;
        /**
         * TRUE number of symbols matching the name, which is NOT
         * `candidates.length` — the window below is capped at CANDIDATE_WINDOW.
         * Callers must report this, never the array length, or the cap
         * masquerades as the match count ("Found 20 symbols" when 92 exist).
         */
        total: number;
        /**
         * Set when the COUNT leg failed, so `total` fell back to the window
         * length and is a LOWER BOUND, not the exact count. Callers must pass
         * it through next to `totalCandidates`: without it a failed COUNT is
         * indistinguishable from a genuine 20-match result (#2787 review F3).
         */
        totalIsLowerBound?: boolean;
      }
    | { kind: 'not_found' }
  > {
    const { name, ownerName, include_content } = query;
    // A blank or non-string uid is omitted, not a lookup key — fall through to
    // the name instead of `not_found`, matching normalizeToolParams' impact
    // target_uid check.
    const uid = nonBlankUid(query.uid);
    const selectClause = `n.id AS id, n.name AS name, labels(n)[0] AS type, n.filePath AS filePath, n.startLine AS startLine, n.endLine AS endLine${include_content ? ', n.content AS content' : ''}`;

    // Direct UID — zero-ambiguity path.
    if (uid) {
      // determinism: probe — PK-anchored singleton. $uid is a node primary key, so at most one row can match and
      // the LIMIT never chooses between rows.
      const rows = await executeParameterized(
        repo.lbugPath,
        `MATCH (n {id: $uid}) RETURN ${selectClause} LIMIT 1`,
        { uid },
      );
      if (rows.length === 0) return { kind: 'not_found' };
      assertSymbolRowIdentity(rows[0]);
      const r = rows[0] as any;
      const symbol = {
        id: (r.id ?? r[0]) as string,
        name: (r.name ?? r[1]) as string,
        type: (r.type ?? r[2] ?? '') as string,
        filePath: (r.filePath ?? r[3]) as string,
        startLine: (r.startLine ?? r[4]) as number,
        endLine: (r.endLine ?? r[5]) as number,
        ...(include_content ? { content: (r.content ?? r[6]) as string | undefined } : {}),
      };
      assertSymbolIdentity(symbol.id, uid);
      // Same LadybugDB label-enrichment as the name-based path: a UID
      // pointing at a Class must still surface `type: 'Class'` so impact's
      // Class/Interface BFS seed fires. No-op when type is already set.
      await this.enrichCandidateLabels(repo, [symbol]);
      return { kind: 'ok', symbol, resolvedLabel: symbol.type };
    }

    if (!name) return { kind: 'not_found' };

    // An agent's absolute or `./` path is made repo-relative first and keeps its
    // anchor; any other hint is matched as a part of the path (path-predicate.ts).
    const fileHint = hints.file_path
      ? repoRelativeHint(hints.file_path, (absolutePath) =>
          pathInsideRepo(repo.repoPath, absolutePath),
        )
      : undefined;
    const isQualified = !ownerName && (name.includes('/') || name.includes(':'));
    let whereClause: string;
    const queryParams: Record<string, any> = { symName: name };
    if (ownerName) queryParams.ownerName = ownerName;
    if (fileHint) {
      whereClause = `WHERE n.name = $symName AND ${FILE_HINT_PREDICATE[fileHint.match]}`;
      queryParams.filePath = fileHint.path;
      if (fileHint.match === 'suffix') queryParams.fileSuffix = pathSuffixOf(fileHint.path);
    } else if (isQualified) {
      // Parenthesised because the kind filter below is appended with AND, which
      // binds tighter than OR.
      // #3074: a repo-relative file path (e.g. "supabase/functions/_shared/crypto.ts")
      // is the most natural way to name a File and is exactly what `target.filePath`
      // reports, but the old clause only matched `n.id` (= "File:<path>") or basename
      // `n.name`, so the same path the graph stores never resolved. Also match the
      // repo-relative `n.filePath` exactly and via an anchored suffix (segment-boundary
      // "ENDS WITH $suffix" where suffix is "/"+path) so "a.ts" does not spuriously
      // match "mylib/a.ts" — same anchoring used in detect_changes (#2915).
      const suffix = pathSuffixOf(name);
      // File-path terms must be scoped to File nodes — n.filePath is shared by
      // every symbol in the file, so an unlabeled predicate would turn
      // "src/actions.ts" into every symbol in that file (bot review #3084 P1).
      // LadybugDB does not allow label tests in WHERE (n:File), so scope via
      // id prefix — File nodes are `File:<path>`.
      whereClause = `WHERE (n.id = $symName OR n.name = $symName OR (n.id STARTS WITH $filePrefix AND (n.filePath = $symName OR n.filePath ENDS WITH $suffix)))`;
      queryParams.suffix = suffix;
      queryParams.filePrefix = 'File:';
    } else {
      whereClause = `WHERE n.name = $symName`;
    }

    // A `kind` hint FILTERS, it does not merely score (#2787 review F5). Node
    // ids are `Label:filePath:qualifiedName`, so the ORDER BY below is a
    // label-major sort: `Class` < `Const` < `Constructor` < `Function` <
    // `Interface` < `Method`. A caller asking for kind:'Method' on a name with
    // many Function/Const homonyms could therefore have every Method sorted out
    // of the window (`run` has 7 Methods in this repo's index; 2 survive the
    // ordered page), and scoreCandidate's +0.20 kind bonus can only rank rows
    // that came back — it can never recover one the LIMIT dropped. The tool
    // schema already calls this a "Kind filter". Same label-prefix invariant
    // the ORDER BY depends on, so it costs nothing extra.
    const kindClause = hints.kind ? `${whereClause} AND n.id STARTS WITH $kindPrefix` : whereClause;
    const kindParams: Record<string, any> = hints.kind
      ? { ...queryParams, kindPrefix: `${hints.kind}:` }
      : queryParams;

    // LIMIT CANDIDATE_WINDOW (20; was 10) — scoring is the point now, so give
    // the ranker headroom instead of arbitrary truncation.
    //
    // ORDER BY n.id is load-bearing, not cosmetic (#2787). A bare `LIMIT`
    // hands back an ARBITRARY subset when more nodes share the name than the
    // cap (`constructor` = 92 in this repo's own index, `get` = 34), and
    // LadybugDB picks a different subset from one process to the next — so
    // `impact`/`context` resolved a different symbol on every invocation and
    // the HIGH/CRITICAL warning the agent workflow depends on fired at random.
    // `n.id` is the PRIMARY KEY on every node table: non-null, unique, and a
    // total order, which is what pins WHICH rows come back.
    //
    // `labels(n)[0]` is not an alternative ordering key: it comes back empty for
    // Class nodes (see enrichCandidateLabels below), so ordering on the
    // projected type would sort the HIGHEST-priority kind into the empty bucket.
    //
    // The COUNT reports the TRUE total, which a LIMIT-capped page's row count
    // cannot stand in for — the same rule `_explainImpl` and `_pdgQueryImpl`
    // already follow (#2084 review P2-4). Without it every "Found N symbols
    // matching 'x'" message and the `totalCandidates` field report the cap, so
    // 92 collisions read as 20 — and now that the window is ordered, that
    // undercount is stable, which makes it look authoritative rather than flaky.
    //
    // It runs AFTER the window rather than alongside it because a SHORT page
    // proves the LIMIT never bound, which makes `COUNT(*)` identically
    // `rows.length`. The COUNT is unlabeled and `n.name` is unindexed, so it is
    // a full scan of every node table — skipping it halves the cost of the
    // hottest step in `context`/`impact`/`trace`/`rename`/`pdg_query` (`trace`
    // resolves twice). Trade-off: the full-window (>= CANDIDATE_WINDOW
    // homonyms) minority path is now sequential instead of concurrent.
    const fetchWindow = async (where: string, params: Record<string, any>) => {
      // Keep the CLI fallback on the normal candidate path. Duplicate edges
      // must not fill the page or inflate the count of owner/callable pairs.
      const match = ownerName
        ? `MATCH (owner)-[r:CodeRelation]->(n) ${where}
           AND r.type = 'HAS_METHOD' AND owner.name = $ownerName
           AND labels(n) IN ['Method', 'Function', 'Constructor']
           WITH DISTINCT owner.id AS ownerId, n`
        : `MATCH (n) ${where}`;
      const ownerColumn = ownerName ? ', ownerId' : '';
      const rows = await executeParameterized(
        repo.lbugPath,
        `${match} RETURN ${selectClause}${ownerColumn} ORDER BY n.id${ownerColumn} LIMIT ${CANDIDATE_WINDOW}`,
        params,
      );
      if (rows.length < CANDIDATE_WINDOW) return { rows, countedTotal: rows.length };
      const countRows = await executeParameterized(
        repo.lbugPath,
        `${match} RETURN COUNT(*) AS total`,
        params,
      ).catch((e) => {
        // Never swallowed (#2787 review F3): a failed COUNT falls through to
        // the window-length floor below, and without a signal the response
        // ships `totalCandidates: 20` with no `candidatesTruncated` — byte
        // identical to a genuine 20-match result. `totalIsLowerBound` is the
        // caller-visible degradation this log is contracted to accompany.
        logQueryError('resolve:candidate-count', e);
        return [] as any[];
      });
      return {
        rows,
        countedTotal: Number(
          (countRows[0] as any)?.total ?? (countRows[0] as any)?.[0] ?? Number.NaN,
        ),
      };
    };

    let { rows, countedTotal } = await fetchWindow(kindClause, kindParams);
    if (rows.length === 0 && hints.kind) {
      // `kind` is a free-form string on the tool schema, so a hint that matches
      // no label prefix (wrong case, or a kind this repo has no nodes for) must
      // not turn a real name into `not_found`. Fall back to the unfiltered
      // window and let scoreCandidate treat the hint as a ranking term, exactly
      // as it did before the filter existed.
      ({ rows, countedTotal } = await fetchWindow(whereClause, queryParams));
    }

    if (rows.length === 0) return { kind: 'not_found' };

    // Reject every raw candidate before narrowing/scoring can hide a corrupt row.
    for (const row of rows) {
      assertSymbolRowIdentity(row);
      if (ownerName) assertSymbolIdentity(queryRowValue(row, 'ownerId', include_content ? 7 : 6));
    }
    // Normalise row shape across object / tuple returns from LadybugDB.
    let normalized = rows.map((r: any) => ({
      id: (r.id ?? r[0]) as string,
      name: (r.name ?? r[1]) as string,
      type: (r.type ?? r[2] ?? '') as string,
      filePath: (r.filePath ?? r[3]) as string,
      startLine: (r.startLine ?? r[4]) as number,
      endLine: (r.endLine ?? r[5]) as number,
      ...(include_content ? { content: (r.content ?? r[6]) as string | undefined } : {}),
    }));
    // An exact File path wins over anchored suffix candidates. Without this,
    // `lib/a.ts` and `src/lib/a.ts` both score as File candidates and turn an
    // otherwise unambiguous exact target into `ambiguous` (#3084 review P2).
    if (isQualified) {
      const exactFiles = normalized.filter(
        (candidate) => candidate.id.startsWith('File:') && candidate.filePath === name,
      );
      if (exactFiles.length > 0) normalized = exactFiles;
    }

    // The COUNT can never legitimately be below the page it accompanies, so a
    // value under `normalized.length` means the count leg failed or returned an
    // unreadable shape. Keep the window size as the floor — reporting zero would
    // be worse — but mark the number a LOWER BOUND so no consumer treats it as
    // the exact match count this PR otherwise promises (#2787 review F3).
    const totalIsExact = Number.isFinite(countedTotal) && countedTotal >= normalized.length;
    const totalMatches = totalIsExact ? countedTotal : normalized.length;

    // Enrich labels for any candidates where `labels(n)[0]` came back empty.
    // LadybugDB returns an empty string for that projection on certain node
    // types (notably Class), which left downstream consumers (impact's
    // Class/Interface BFS seed, the kind-priority scoring bonus) unable to
    // distinguish a Class target from "unknown kind". One scoped UNION
    // across the priority labels patches the type in-place without
    // per-candidate round-trips.
    await this.enrichCandidateLabels(repo, normalized);

    // Preserve #480 Class/Constructor collapse: if we have exactly one
    // Class (or Interface) candidate and one Constructor sharing name +
    // filePath, fold into the Class. This used to require a follow-up
    // label query because LadybugDB sometimes returns an empty labels()[0]
    // for Class nodes — enrichment above handles the empty-type case, but
    // the `type === 'Constructor'` gate still correctly triggers when a
    // Class and its Constructor share the name.
    if (!ownerName && !hints.kind && normalized.length > 1) {
      // A value candidate (`Const`/`Variable`/`Static`) used to reach here with
      // `type === ''`, which is what kept this gate true for a `class Foo` +
      // `const Foo` pair and let the collapse resolve it to the Class. Label
      // enrichment now fills those in (#2687), so they must be named explicitly
      // or the collapse silently stops firing and confident resolutions become
      // `ambiguous` across every resolver-backed tool.
      const ambiguousType = normalized.some(
        (s) => s.type === '' || s.type === 'Constructor' || VALUE_CANDIDATE_TYPES.has(s.type),
      );
      // Collapsing is a CONFIDENT resolution — it returns `kind: 'ok'` and the
      // caller never sees the scorer or the ambiguity report — so it may only
      // fire when the label match is genuinely unique (#2787 review F4).
      // Ordering the probe made the wrong pick repeatable; it did not make it
      // right. Two same-named classes in two files is routine, and this is the
      // only confident path a bare name can take (scoreCandidate tops out at
      // 0.60 without a file_path hint, the confident gate below needs >= 0.95),
      // so an arbitrary winner here is `context`/`impact` silently analysing the
      // wrong file. A window that was itself truncated is disqualifying for the
      // same reason: a candidate outside the page could carry the label too.
      const windowIsComplete =
        normalized.length < CANDIDATE_WINDOW || (totalIsExact && totalMatches <= normalized.length);
      if (ambiguousType && windowIsComplete) {
        const candidateIds = normalized.map((s) => s.id).filter(Boolean);
        for (const label of ['Class', 'Interface']) {
          // LIMIT 2, not 1: the second row is the uniqueness check. One row back
          // means exactly one candidate carries the label and the collapse is
          // safe; two means fall through to normal ambiguity scoring.
          const labelRows = await executeParameterized(
            repo.lbugPath,
            `MATCH (n:\`${label}\`) WHERE n.id IN $candidateIds RETURN n.id AS id ORDER BY n.id LIMIT 2`,
            { candidateIds },
          ).catch(() => []);
          if (labelRows.length === 1) {
            const preferredId = (labelRows[0] as any).id ?? (labelRows[0] as any)[0];
            const preferred = normalized.find((s) => s.id === preferredId);
            if (preferred) {
              return {
                kind: 'ok',
                symbol: preferred,
                resolvedLabel: label,
              };
            }
          }
        }
      }
    }

    if (normalized.length === 1) {
      return {
        kind: 'ok',
        symbol: normalized[0],
        resolvedLabel: '',
      };
    }

    // Score, sort desc, stable tiebreak on shorter filePath then lex uid.
    const scored = normalized.map((s) => ({
      ...s,
      score: this.scoreCandidate(
        { kind: s.type, filePath: s.filePath || '' },
        { ...hints, file_path: fileHint?.path },
      ),
    }));
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const fpA = (a.filePath || '').length;
      const fpB = (b.filePath || '').length;
      if (fpA !== fpB) return fpA - fpB;
      return compareCodeUnits(String(a.id), String(b.id));
    });

    // Confident single-result: top score ≥ 0.95 AND beats runner-up by a
    // clear margin. This lets a very strong file_path/kind hint resolve
    // cleanly instead of forcing the caller through a disambiguation
    // round-trip.
    //
    // The gap threshold uses `> 0.09` rather than `>= 0.10` on purpose:
    // IEEE754 addition of the scoring terms (0.50 + 0.40 + 0.20 - 0.90
    // yields 0.09999999999999998, not exactly 0.10) would otherwise break
    // the comparison for legitimate "top is 1.00, runner is 0.90" cases.
    // The intent is a clearly-dominant winner; 0.09 is a large enough
    // margin to mean that unambiguously.
    //
    // The `scored.length >= 2` guard is defensive. The `normalized.length === 1`
    // early return above already handles the single-candidate path, so in
    // practice `scored` always has at least two elements by the time we get
    // here — keeping the guard means changes to the upstream early-return
    // logic cannot accidentally index out of bounds at `scored[1]`.
    if (
      !ownerName &&
      scored.length >= 2 &&
      scored[0].score >= 0.95 &&
      scored[0].score - scored[1].score > 0.09
    ) {
      return { kind: 'ok', symbol: scored[0], resolvedLabel: scored[0].type };
    }

    return {
      kind: 'ambiguous',
      candidates: scored,
      total: totalMatches,
      ...(totalIsExact ? {} : { totalIsLowerBound: true }),
    };
  }

  /**
   * Context tool — 360-degree symbol view with categorized refs.
   * Disambiguation (ranked) when multiple symbols share a name.
   * UID-based direct lookup. No cluster in output.
   */
  private async context(
    repo: RepoHandle,
    params: {
      name?: string;
      uid?: string;
      file_path?: string;
      kind?: string;
      include_content?: boolean;
      chain_depth?: number;
    },
  ): Promise<any> {
    try {
      const result = await this._contextImpl(repo, params);
      if (!result.error) assertResponseIdentities(result);
      return result;
    } catch (err: any) {
      const msg = (err instanceof Error ? err.message : String(err)) || 'Context query failed';
      if (err instanceof SymbolIdentityError) {
        return { error: msg, recoverySuggestion: SYMBOL_IDENTITY_RECOVERY_SUGGESTION };
      }
      if (isWalCorruptionError(err)) {
        return {
          error: msg,
          recoverySuggestion: WAL_RECOVERY_SUGGESTION,
        };
      }
      throw err;
    }
  }

  private async _contextImpl(
    repo: RepoHandle,
    params: {
      allow_qualified_method?: boolean;
      name?: string;
      uid?: string;
      file_path?: string;
      kind?: string;
      include_content?: boolean;
      chain_depth?: number;
    },
  ): Promise<any> {
    await this.ensureInitialized(repo);

    const { name, uid, file_path, kind, include_content } = params;
    const { chain_depth } = params;
    const requestedContent = include_content ?? false;
    // Content retention matters only to the opt-in content response. Avoid a
    // metadata dependency for the long-standing default context operation.
    const meta = requestedContent ? await this.readToolMetadata(repo) : null;
    const contentAvailability = requestedContentAvailability(requestedContent, meta);
    const includeContent = requestedContent && contentRetentionFromMeta(meta) !== 'none';

    if (!name && !uid) {
      return { error: 'Either "name" or "uid" parameter is required.' };
    }

    let outcome = await this.resolveSymbolCandidates(
      repo,
      { uid, name, include_content: includeContent },
      { file_path, kind },
    );

    // A failed query throws. Only a successful lookup with zero literal matches
    // can opt into the second lookup, in the same selected branch and file.
    if (outcome.kind === 'not_found' && params.allow_qualified_method && name && !uid && !kind) {
      const parts = name.split('.');
      if (parts.length === 2 && parts[0] && parts[1]) {
        outcome = await this.resolveSymbolCandidates(
          repo,
          { ownerName: parts[0], name: parts[1], include_content: includeContent },
          { file_path },
        );
      }
    }

    if (outcome.kind === 'not_found') {
      return {
        error: `Symbol '${name || uid}' not found`,
        ...(contentAvailability ? { contentAvailability } : {}),
      };
    }

    if (outcome.kind === 'ambiguous') {
      const { atLeast, showing, fields } = ambiguityReport(outcome, outcome.candidates.length);
      const selectors = params.allow_qualified_method
        ? '--uid or --file'
        : 'uid, file_path, or kind';
      return {
        status: 'ambiguous',
        ...(contentAvailability ? { contentAvailability } : {}),
        message: `Found ${atLeast}${outcome.total} symbols matching '${name}'${showing}. Use ${selectors} to disambiguate.`,
        ...fields,
        candidates: outcome.candidates.map((c) => ({
          uid: c.id,
          name: c.name,
          kind: shownKind(c),
          filePath: c.filePath,
          line: toDisplayLine(c.startLine),
          score: Number(c.score.toFixed(2)),
        })),
      };
    }

    // Step 3: Build full context
    const sym = outcome.symbol;
    const resolvedLabel = outcome.resolvedLabel;
    const symId = sym.id;
    // A known label lets LadybugDB anchor the traversal on one primary-key
    // index instead of scanning every node table. Labels can be absent on
    // legacy indexes, so retain the unlabeled query in that case.
    const referenceLabel = resolvedLabel || sym.type;
    const referenceAnchor = VALID_NODE_LABELS.has(referenceLabel)
      ? `(n:\`${referenceLabel}\` {id: $symId})`
      : '(n {id: $symId})';

    const truncatedSections = new Set<string>();
    const cutWindow = (rows: unknown[], section: string): void => {
      if (rows.splice(CONTEXT_REF_LIMIT).length > 0) truncatedSections.add(section);
    };

    // Categorized incoming refs.
    // Collapse repeated call sites in each query before LIMIT: the response
    // lists symbol references, and duplicates must not crowd out other symbols.
    // Keep relType in the projection so CALLS and ACCESSES remain distinct.
    //
    // ORDER BY uid, relType — the CATEGORY column must NOT lead (#2787 review
    // F1). With `relType` first the 30-row window fills in alphabetical
    // category order, so any category whose alphabetical predecessors already
    // total 30 is dropped in 100% of runs: a symbol with {ACCESSES:3, CALLS:35,
    // USES:1, HAS_METHOD:1} came back as {ACCESSES:3, CALLS:27} — HAS_METHOD
    // (which names the owning class) and USES simply gone. `truncated_sections`
    // says that the list was cut, but not which categories are missing. Leading
    // with `uid` (a node primary key) is still a total order and still
    // deterministic, but it spreads the window across categories the way the
    // unordered scan incidentally did.
    const [incomingRows, incomingAdvisedRows] = await Promise.all([
      executeParameterized(
        repo.lbugPath,
        `
      MATCH (caller)-[r:CodeRelation]->${referenceAnchor}
      WHERE r.type IN ['CALLS', 'IMPORTS', 'EXTENDS', 'IMPLEMENTS', 'MEMBER_OF', 'USES', 'DECLARES', 'HAS_METHOD', 'HAS_PROPERTY', 'METHOD_OVERRIDES', 'OVERRIDES', 'METHOD_IMPLEMENTS', 'ACCESSES']
        AND (r.type <> 'MEMBER_OF' OR labels(n) <> 'Community')
      RETURN DISTINCT r.type AS relType, caller.id AS uid, caller.name AS name, caller.filePath AS filePath, labels(caller) AS kind
      ORDER BY uid, relType
      LIMIT ${CONTEXT_REF_LIMIT + 1}
    `,
        { symId },
      ),
      // Keep high-fan-in advice edges out of the legacy 30-row context window.
      // A broad pointcut can advise hundreds of methods; sharing that LIMIT
      // would make CALLS/HAS_METHOD/etc. disappear nondeterministically.
      // Splitting the window bounded that; ORDER BY finishes the job (#2787) —
      // an unordered LIMIT still let the surviving 30 change per process, and
      // these rows reach the response in query order via categorize().
      executeParameterized(
        repo.lbugPath,
        `
      MATCH (caller)-[r:CodeRelation {type: 'ADVISED_BY'}]->${referenceAnchor}
      RETURN DISTINCT r.type AS relType, caller.id AS uid, caller.name AS name, caller.filePath AS filePath, labels(caller) AS kind
      ORDER BY uid
      LIMIT ${CONTEXT_REF_LIMIT + 1}
    `,
        { symId },
      ),
    ]);
    assertContextRefs(incomingRows);
    assertContextRefs(incomingAdvisedRows);
    cutWindow(incomingRows, 'incoming');
    cutWindow(incomingAdvisedRows, 'incoming');
    incomingRows.push(...incomingAdvisedRows);
    let typedPropertyRows: any[] = [];

    // Fix #480: Class/Interface nodes have no direct CALLS/IMPORTS edges —
    // those point to Constructor and File nodes respectively. Fetch those
    // extra incoming refs and merge them in so context() shows real callers.
    //
    // Enrichment is best effort. If it fails, keep the narrower probe's label
    // for both rename validation and the interface boundary check (#1858).
    let symKind = referenceLabel;
    if (!symKind) {
      try {
        // determinism: probe — each branch matches one primary key, and the ID includes its label.
        const typeCheck = await executeParameterized(
          repo.lbugPath,
          `
          MATCH (n:Class) WHERE n.id = $symId RETURN 'Class' AS label LIMIT 1
          UNION ALL
          MATCH (n:Interface) WHERE n.id = $symId RETURN 'Interface' AS label LIMIT 1
        `,
          { symId },
        );
        const label = queryRowValue(typeCheck[0], 'label', 0);
        if (label === 'Class' || label === 'Interface') symKind = label;
      } catch {
        /* optional class and interface expansion */
      }
    }

    if (symKind === 'Class' || symKind === 'Interface') {
      try {
        // Run incoming-ref queries in parallel — they are independent.
        const [ctorIncoming, fileIncoming, typedPropertyIncoming, typedProperties] =
          await Promise.all([
            executeParameterized(
              repo.lbugPath,
              `
            MATCH ${referenceAnchor}-[hm:CodeRelation]->(ctor:Constructor)
            WHERE hm.type = 'HAS_METHOD'
            MATCH (caller)-[r:CodeRelation]->(ctor)
            WHERE r.type IN ['CALLS', 'IMPORTS', 'EXTENDS', 'IMPLEMENTS', 'USES', 'ACCESSES']
            RETURN DISTINCT r.type AS relType, caller.id AS uid, caller.name AS name, caller.filePath AS filePath, labels(caller) AS kind
            ORDER BY uid, relType
            LIMIT ${CONTEXT_REF_LIMIT + 1}
          `,
              { symId },
            ),
            executeParameterized(
              repo.lbugPath,
              `
            MATCH (f:File)-[rel:CodeRelation]->${referenceAnchor}
            WHERE rel.type = 'DEFINES'
            MATCH (caller)-[r:CodeRelation]->(f)
            WHERE r.type IN ['CALLS', 'IMPORTS']
            RETURN DISTINCT r.type AS relType, caller.id AS uid, caller.name AS name, caller.filePath AS filePath, labels(caller) AS kind
            ORDER BY uid, relType
            LIMIT ${CONTEXT_REF_LIMIT + 1}
          `,
              { symId },
            ),
            executeParameterized(
              repo.lbugPath,
              `
            MATCH (p:Property)
            WHERE p.declaredType = $name
               OR p.declaredType STARTS WITH $genericPrefix
               OR p.declaredType CONTAINS $genericArg
            MATCH (caller)-[r:CodeRelation]->(p)
            WHERE r.type IN ['CALLS', 'IMPORTS', 'EXTENDS', 'IMPLEMENTS', 'USES', 'ACCESSES']
            RETURN DISTINCT r.type AS relType, caller.id AS uid, caller.name AS name, caller.filePath AS filePath, labels(caller) AS kind
            ORDER BY uid, relType
            LIMIT ${CONTEXT_REF_LIMIT + 1}
          `,
              {
                name: sym.name,
                genericPrefix: `${sym.name}<`,
                genericArg: `<${sym.name}>`,
              },
            ),
            executeParameterized(
              repo.lbugPath,
              `
            MATCH (p:\`Property\`)
            WHERE p.declaredType = $name
               OR p.declaredType STARTS WITH $genericPrefix
               OR p.declaredType CONTAINS $genericArg
            RETURN p.id AS uid, p.name AS name, p.filePath AS filePath, labels(p) AS kind,
                   p.declaredType AS declaredType
            ORDER BY uid
            LIMIT ${CONTEXT_REF_LIMIT + 1}
          `,
              {
                name: sym.name,
                genericPrefix: `${sym.name}<`,
                genericArg: `<${sym.name}>`,
              },
            ),
          ]);
        assertContextRefs(ctorIncoming);
        assertContextRefs(fileIncoming);
        assertContextRefs(typedPropertyIncoming);
        cutWindow(ctorIncoming, 'incoming');
        cutWindow(fileIncoming, 'incoming');
        cutWindow(typedPropertyIncoming, 'incoming');
        for (const row of typedProperties) {
          assertQueryIdentity(row, 'uid', 0, [
            ['name', 1],
            ['filePath', 2],
            ['kind', 3],
          ]);
          assertSymbolFilePath(queryRowValue(row, 'uid', 0), queryRowValue(row, 'filePath', 2));
        }
        cutWindow(typedProperties, 'typed_properties');
        typedPropertyRows = typedProperties;

        // Deduplicate by (relType, uid) — a caller can have multiple relation
        // types to the same target (e.g. both IMPORTS and CALLS), and each
        // must be preserved so every category appears in the output.
        const seenKeys = new Set(
          incomingRows.map((r: any) => `${r.relType || r[0]}:${r.uid || r[1]}`),
        );
        for (const r of [...ctorIncoming, ...fileIncoming, ...typedPropertyIncoming]) {
          const key = `${r.relType || r[0]}:${r.uid || r[1]}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            incomingRows.push(r);
          }
        }
      } catch (e) {
        rethrowSymbolIdentityError(e);
        logQueryError('context:class-incoming-expansion', e);
      }
    }

    // Categorized outgoing refs. uid-major for the same reason as the incoming
    // window above — a category-major key starves whole buckets (#2787 F1).
    const [outgoingRows, outgoingAdvisedRows] = await Promise.all([
      executeParameterized(
        repo.lbugPath,
        `
      MATCH ${referenceAnchor}-[r:CodeRelation]->(target)
      WHERE r.type IN ['CALLS', 'IMPORTS', 'EXTENDS', 'IMPLEMENTS', 'MEMBER_OF', 'USES', 'DECLARES', 'HAS_METHOD', 'HAS_PROPERTY', 'METHOD_OVERRIDES', 'OVERRIDES', 'METHOD_IMPLEMENTS', 'ACCESSES']
        AND (r.type <> 'MEMBER_OF' OR labels(target) <> 'Community')
      RETURN DISTINCT r.type AS relType, target.id AS uid, target.name AS name, target.filePath AS filePath, labels(target) AS kind
      ORDER BY uid, relType
      LIMIT ${CONTEXT_REF_LIMIT + 1}
    `,
        { symId },
      ),
      executeParameterized(
        repo.lbugPath,
        `
      MATCH ${referenceAnchor}-[r:CodeRelation {type: 'ADVISED_BY'}]->(target)
      RETURN DISTINCT r.type AS relType, target.id AS uid, target.name AS name, target.filePath AS filePath, labels(target) AS kind
      ORDER BY uid
      LIMIT ${CONTEXT_REF_LIMIT + 1}
    `,
        { symId },
      ),
    ]);
    assertContextRefs(outgoingRows);
    assertContextRefs(outgoingAdvisedRows);
    cutWindow(outgoingRows, 'outgoing');
    cutWindow(outgoingAdvisedRows, 'outgoing');
    outgoingRows.push(...outgoingAdvisedRows);

    // Process participation.
    //
    // MIN(r.step) enforces one row per process (#2787). It is behaviour
    // preserving on today's data — a full scan of this repo's index puts the
    // maximum STEP_IN_PROCESS edge count for any (symbol, process) pair at 1 —
    // but nothing in the schema caps it there, and `processes` is the only
    // uncapped number in this response, so a symbol that ever picks up a second
    // step edge would silently report an edge count instead of a process count.
    // Aggregating makes the one-row-per-process invariant explicit rather than
    // inherited from the data, and matches _runImpactBFS's twin query.
    let processRows: any[] = [];
    try {
      processRows = await executeParameterized(
        repo.lbugPath,
        `
        MATCH (n {id: $symId})-[r:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p:Process)
        RETURN p.id AS pid, p.heuristicLabel AS label, MIN(r.step) AS step, p.stepCount AS stepCount, p.entryPointId AS entryPointId
        ORDER BY pid
      `,
        { symId },
      );
      for (const row of processRows) {
        assertQueryIdentity(row, 'pid', 0, [
          ['label', 1],
          ['entryPointId', 4],
        ]);
      }
    } catch (e) {
      rethrowSymbolIdentityError(e);
      logQueryError('context:process-participation', e);
    }

    // Route lookup — HTTP endpoints this symbol handles, plus entry-point
    // status. Makes context() self-sufficient: an agent learns the symbol's
    // route + entry-point status in the same call it already runs before every
    // edit (AGENTS.md mandates context() pre-edit).
    // A symbol is the process entry point when entryPointId matches symId.
    // Process-linked routes come from Route-[ENTRY_POINT_OF]->Process
    // (processes.ts). Handler routes come from (handler)-[HANDLES_ROUTE]->Route
    // (routes.ts). A middle-step symbol does not own a process's route.
    // call-processor does not emit Route-[ENTRY_POINT_OF]->Function.
    const entryPids = processRows
      .filter((r: any) => (r.entryPointId ?? r[4]) === symId)
      .map((r: any) => r.pid || r[0]);
    const isEntryPoint = entryPids.length > 0;
    const routes: Array<{ url: string; method?: string }> = [];
    try {
      const routeRows = await executeParameterized(
        repo.lbugPath,
        `
        MATCH (route:Route)-[r:CodeRelation {type: 'ENTRY_POINT_OF'}]->(target)
        WHERE target.id = $symId OR target.id IN $entryPids
        RETURN route.name AS url, route.method AS method
        UNION
        MATCH (handler)-[r:CodeRelation {type: 'HANDLES_ROUTE'}]->(route:Route)
        WHERE handler.id = $symId
        RETURN route.name AS url, route.method AS method
      `,
        { symId, entryPids: entryPids.length > 0 ? entryPids : ['__none__'] },
      );
      // Dedup on method+url: Route identity includes the HTTP method, and a
      // symbol can legitimately sit behind both variants of the same URL
      // (GET/POST pair). URL-only dedup would drop the second endpoint.
      const seenRoutes = new Set<string>();
      for (const r of routeRows) {
        assertIdentityFields(queryRowValue(r, 'url', 0), queryRowValue(r, 'method', 1));
        const url = r.url ?? r[0];
        const method = r.method ?? r[1];
        const dedupKey = routeEnrichmentKey(method ? String(method) : undefined, url);
        if (url && !seenRoutes.has(dedupKey)) {
          seenRoutes.add(dedupKey);
          routes.push(method ? { url, method } : { url });
        }
      }
    } catch (e) {
      rethrowSymbolIdentityError(e);
      // Ordinary query failures leave this best-effort enrichment unavailable.
      logQueryError('context:route-lookup', e);
    }

    // Helper to categorize refs
    const categorize = (rows: any[]) => {
      const cats: Record<string, any[]> = {};
      for (const row of rows) {
        const relType = (row.relType || row[0] || '').toLowerCase();
        const entry = {
          uid: row.uid || row[1],
          name: row.name || row[2],
          filePath: row.filePath || row[3],
          kind: row.kind || row[4],
        };
        if (!cats[relType]) cats[relType] = [];
        cats[relType].push(entry);
      }
      return cats;
    };

    // Method/Function/Constructor enrichment: fetch method-specific properties
    const isMethodLike =
      symKind === 'Method' || symKind === 'Function' || symKind === 'Constructor';

    // Run the boundary check alongside the metadata reads.
    const epistemicPromise = this.computeEpistemicBoundary(
      repo,
      symId,
      symKind,
      (sym.name || sym[1]) as string,
    );
    const beanMetadataPromise = queryClassBeanMetadata(repo.lbugPath, symId, symKind);
    const aopMetadataPromise = querySpringAopMetadata(repo.lbugPath, symId, symKind);
    void aopMetadataPromise.catch(() => undefined);

    let methodMetadata: Record<string, unknown> | undefined;
    if (isMethodLike) {
      try {
        // determinism: probe — PK-anchored singleton. $symId is a node primary key, so at most one row of method
        // metadata can match.
        const metaRows = await executeParameterized(
          repo.lbugPath,
          `
          MATCH (n {id: $symId})
          RETURN n.visibility AS visibility, n.isStatic AS isStatic, n.isAbstract AS isAbstract,
                 n.isFinal AS isFinal, n.isVirtual AS isVirtual, n.isOverride AS isOverride,
                 n.isAsync AS isAsync, n.isPartial AS isPartial, n.returnType AS returnType,
                 n.parameterCount AS parameterCount, n.isVariadic AS isVariadic,
                 n.requiredParameterCount AS requiredParameterCount,
                 n.parameterTypes AS parameterTypes, n.annotations AS annotations
          LIMIT 1
        `,
          { symId },
        );
        if (metaRows.length > 0) {
          const row = metaRows[0];
          const meta: Record<string, unknown> = {};
          // Only include defined properties to distinguish "not applicable" from "not enriched"
          for (const key of Object.keys(row)) {
            const val = row[key];
            if (val !== null && val !== undefined) meta[key] = val;
          }
          if (Object.keys(meta).length > 0) methodMetadata = meta;
        }
      } catch {
        /* method metadata unavailable — omit silently */
      }
    }

    // #1858 — same epistemic boundary signal as impact(): when this symbol sits
    // behind an interface / indirection boundary, callers binding via DI or
    // dynamic dispatch are not reflected in `incoming`, so the view is a lower
    // bound. Additive; never suppresses a field. Resolved from the probe started
    // above (concurrent with methodMetadata).
    const [epistemic, beanMetadata, aopMetadata] = await Promise.all([
      epistemicPromise,
      beanMetadataPromise,
      aopMetadataPromise,
    ]);

    let chain: any[] | undefined;
    const parsedDepth = parseChainDepth(chain_depth);
    if (parsedDepth.ok === false) return { error: parsedDepth.error };
    const requestedDepth = parsedDepth.value;
    if (requestedDepth > 0) {
      try {
        chain = await this._computeContextChain(repo, symId, requestedDepth);
        if (chain.some((layer) => layer.truncated)) truncatedSections.add('chain');
      } catch (e) {
        rethrowSymbolIdentityError(e);
        logQueryError('context:chain-bfs', e);
      }
    }

    return {
      status: 'found',
      ...(contentAvailability ? { contentAvailability } : {}),
      symbol: {
        uid: sym.id || sym[0],
        name: sym.name || sym[1],
        kind: symKind || shownKind(sym),
        filePath: sym.filePath || sym[3],
        startLine: toDisplayLine(sym.startLine ?? sym[4]),
        endLine: toDisplayLine(sym.endLine ?? sym[5]),
        ...(includeContent && (sym.content || sym[6]) ? { content: sym.content || sym[6] } : {}),
        ...(methodMetadata ? { methodMetadata } : {}),
        ...(beanMetadata ? { bean: beanMetadata } : {}),
        ...(aopMetadata ? { aop: aopMetadata } : {}),
      },
      ...epistemic,
      ...(truncatedSections.size > 0
        ? { truncated: true, truncated_sections: [...truncatedSections] }
        : {}),
      incoming: categorize(incomingRows),
      outgoing: categorize(outgoingRows),
      ...(chain ? { chain } : {}),
      ...(typedPropertyRows.length > 0
        ? {
            typed_properties: typedPropertyRows.map((r: any) => ({
              uid: r.uid || r[0],
              name: r.name || r[1],
              filePath: r.filePath || r[2],
              kind: r.kind || r[3],
              declaredType: r.declaredType || r[4],
            })),
          }
        : {}),
      ...(isEntryPoint ? { is_entry_point: true } : {}),
      ...(routes.length > 0 ? { routes } : {}),
      processes: processRows.map((r: any) => ({
        id: r.pid || r[0],
        name: r.label || r[1],
        step_index: r.step ?? r[2],
        step_count: r.stepCount ?? r[3],
      })),
    };
  }

  /**
   * BFS chain expansion for `context({chain_depth: N})`.
   *
   * Walks CALLS edges up to `maxDepth` hops from the seed symbol, in BOTH
   * directions (upstream callers AND downstream callees), and returns the
   * layered result so an agent can see the full procedure→workflow→sub-workflow
   * chain in a single call instead of chaining context() invocations.
   *
   * Output shape (one entry per depth, 1..maxDepth — layers starts empty and
   * the loop begins at depth 1, so the seed itself is NOT emitted as its own
   * entry):
   *   [
   *     { depth: 1, upstream: [...callers], downstream: [...callees] },
   *     { depth: 2, upstream: [...], downstream: [...] },
   *     ...
   *   ]
   *
   * Test-file nodes are deprioritized (pushed to the end of each list) so real
   * callers/callees surface first. Cycles are broken via a per-direction `visited`
   * set (a node visited at depth N in one direction is not re-emitted at
   * depth N+1 in that same direction even if it has another path back into
   * the frontier). Upstream and downstream do not share visited, so a
   * reciprocal CALLS pair (A→B and B→A) still appears on both sides of
   * layer 1. Hard cap of 50 nodes per direction per depth layer keeps the
   * response bounded. A cut layer has `truncated: true`, and the layers after it
   * continue only from the nodes it lists.
   */
  private async _computeContextChain(
    repo: RepoHandle,
    seedId: string,
    maxDepth: number,
  ): Promise<
    Array<{
      depth: number;
      upstream?: any[];
      downstream?: any[];
      truncated?: true;
    }>
  > {
    // LadybugDB has no regex operator — use CONTAINS clauses. Parameterized
    // by the returned-node alias: the upstream query returns `caller`, the
    // downstream query returns `target`, and test-file demotion must rank
    // the returned node — not the frontier node the edge was reached from.
    //
    // `labels(node)`, not `labels(node)[0]`: LadybugDB returns the label as
    // a scalar string, and subscripting a string is 1-based over characters,
    // so `[0]` is always '' (see graph-queries.ts and detect_changes).
    const testOrderExpr = (alias: string) => `
      CASE
        WHEN ${alias}.filePath IS NULL THEN 0
        WHEN ${alias}.filePath CONTAINS '.test.' THEN 1
        WHEN ${alias}.filePath CONTAINS '.spec.' THEN 1
        WHEN ${alias}.filePath CONTAINS '__tests__/' THEN 1
        WHEN ${alias}.filePath CONTAINS '/test/' THEN 1
        WHEN ${alias}.filePath CONTAINS '/tests/' THEN 1
        ELSE 0
      END
    `;

    const layers: Array<{
      depth: number;
      upstream?: any[];
      downstream?: any[];
      truncated?: true;
    }> = [];
    const visitedUpstream = new Set<string>([seedId]);
    const visitedDownstream = new Set<string>([seedId]);
    let upstreamFrontier = [seedId];
    let downstreamFrontier = [seedId];

    const walk = async (
      frontier: string[],
      cypher: string,
      logLabel: string,
      visited: Set<string>,
    ): Promise<{ nodes?: any[]; nextFrontier: string[]; truncated?: boolean }> => {
      if (frontier.length === 0) return { nextFrontier: [] };
      try {
        const rows = await executeParameterized(repo.lbugPath, cypher, {
          frontier,
          visited: Array.from(visited),
        });
        if (rows.length === 0) return { nextFrontier: [] };
        for (const row of rows) {
          assertQueryIdentity(row, 'uid', 0, [
            ['name', 1],
            ['filePath', 2],
            ['kind', 3],
          ]);
        }
        const truncated = rows.splice(CHAIN_LAYER_LIMIT).length > 0;
        // MATCH is one row per CALLS edge. Cypher `WITH DISTINCT` applies
        // the LIMIT to unique neighbors; this second pass still collapses
        // twins if a driver/engine ever returns duplicate rows.
        const seen = new Set<string>();
        const fresh = rows.filter((r: any) => {
          const uid = r.uid;
          if (!uid || visited.has(uid) || seen.has(uid)) return false;
          seen.add(uid);
          return true;
        });
        const nodes = fresh.map((r: any) => ({
          uid: r.uid,
          name: r.name,
          filePath: r.filePath,
          kind: r.kind,
        }));
        for (const r of fresh) visited.add(r.uid);
        return { nodes, nextFrontier: fresh.map((r: any) => r.uid), truncated };
      } catch (e) {
        rethrowSymbolIdentityError(e);
        logQueryError(logLabel, e);
        return { nextFrontier: [] };
      }
    };

    for (let depth = 1; depth <= maxDepth; depth++) {
      const layer: (typeof layers)[number] = { depth };

      const upstream = await walk(
        upstreamFrontier,
        `
            MATCH (caller)-[r:CodeRelation]->(n)
            WHERE r.type = 'CALLS' AND n.id IN $frontier
              AND NOT caller.id IN $visited
            WITH DISTINCT caller
            RETURN caller.id AS uid, caller.name AS name,
                   caller.filePath AS filePath, labels(caller) AS kind,
                   ${testOrderExpr('caller')} AS isTest
            ORDER BY isTest ASC, caller.filePath ASC, caller.name ASC, uid
            LIMIT ${CHAIN_LAYER_LIMIT + 1}
          `,
        'context:chain-bfs:upstream',
        visitedUpstream,
      );
      if (upstream.nodes !== undefined) layer.upstream = upstream.nodes;
      upstreamFrontier = upstream.nextFrontier;

      const downstream = await walk(
        downstreamFrontier,
        `
            MATCH (n)-[r:CodeRelation]->(target)
            WHERE r.type = 'CALLS' AND n.id IN $frontier
              AND NOT target.id IN $visited
            WITH DISTINCT target
            RETURN target.id AS uid, target.name AS name,
                   target.filePath AS filePath, labels(target) AS kind,
                   ${testOrderExpr('target')} AS isTest
            ORDER BY isTest ASC, target.filePath ASC, target.name ASC, uid
            LIMIT ${CHAIN_LAYER_LIMIT + 1}
          `,
        'context:chain-bfs:downstream',
        visitedDownstream,
      );
      if (downstream.nodes !== undefined) layer.downstream = downstream.nodes;
      downstreamFrontier = downstream.nextFrontier;

      if (!layer.upstream && !layer.downstream) break;
      if (upstream.truncated || downstream.truncated) layer.truncated = true;
      layers.push(layer);
      if (upstreamFrontier.length === 0 && downstreamFrontier.length === 0) break;
    }

    return layers;
  }

  /**
   * Resolve a `target` (file path OR symbol/function name) into a BasicBlock
   * SOURCE-block anchor, shared by `explain` (TAINTED) and `pdg_query`
   * (CDG/REACHING_DEF) — both reconstruct the symbol↔block join the same way
   * (there is no Function→BasicBlock edge). #2188 review: extracted from two
   * near-identical copies that had DRIFTED — `_explainImpl` used a 0-based,
   * un-widened span window that dropped a function's final-line block and could
   * leak a neighbor's line-above block; this single resolver applies the correct
   * `[symStart+1, symEnd+1]` window (1-based BasicBlock startLine vs 0-based
   * symbol span) to BOTH callers.
   *
   * Returns a BARE `anchorClause` (no leading `AND`) so each caller composes its
   * own `WHERE`; `early` carries the not-found/ambiguous payload (caller returns
   * it verbatim). `target` / symbol names flow only through `queryParams` bind
   * params — never interpolated into Cypher.
   */
  private async resolveBlockAnchor(
    repo: RepoHandle,
    target: string,
    toolName: 'explain' | 'pdg_query' | 'impact',
  ): Promise<{
    anchorClause: string;
    queryParams: Record<string, unknown>;
    anchor: { file: string; symbol?: string; startLine?: number; endLine?: number };
    symbolId?: string;
    exactFile?: boolean;
    early?: Record<string, unknown>;
  }> {
    const folderError = { error: `'${target}' is a folder. Pass a file path or a symbol.` };
    // `File:` hides a name that is recognized as a whole, such as `Rakefile`.
    const isFileUid = target.startsWith('File:');
    const fileLike = isFileUid || (await looksLikeFilePath(target));
    if (fileLike) {
      const { path: file, match } = repoRelativeHint(target.replace(/^File:/, ''), (absolutePath) =>
        pathInsideRepo(repo.repoPath, absolutePath),
      );
      // An absolute path and a file UID name one file; any other path may also be
      // the end of a longer one.
      const exactFile = match === 'exact' || isFileUid;
      const pathClause = (node: string) =>
        exactFile
          ? `${node}.filePath = $targetPath`
          : `${node}.filePath = $targetPath OR ${node}.filePath ENDS WITH $targetSuffix`;
      const pathParams = {
        targetPath: file,
        ...(exactFile ? {} : { targetSuffix: pathSuffixOf(file) }),
      };
      // A symbol UID holds a path too, and a mistyped path matches no block. Either
      // would read as "no findings", so anchor only on a file the index knows. A
      // folder has a path of its own, so it counts only when no file matches.
      const known = await executeParameterized(
        repo.lbugPath,
        `MATCH (n) WHERE ${pathClause('n')} RETURN n.id AS id ORDER BY CASE WHEN n.id STARTS WITH 'Folder:' THEN 1 ELSE 0 END, n.id LIMIT 1`,
        pathParams,
      );
      if (known.length > 0) {
        if (String(queryRowValue(known[0], 'id', 0)).startsWith('Folder:')) {
          return { anchorClause: '', queryParams: {}, anchor: { file }, early: folderError };
        }
        return {
          // Not the block ID: `BasicBlock:run.ts:` also starts the blocks of `run.ts:backup.ts`.
          anchorClause: `(${pathClause('a')})`,
          queryParams: pathParams,
          anchor: { file },
          exactFile,
        };
      }
    }
    const outcome = await this.resolveSymbolCandidates(repo, { name: target }, {});
    if (outcome.kind === 'not_found') {
      return {
        anchorClause: '',
        queryParams: {},
        anchor: { file: '' },
        early: { error: `${fileLike ? 'File or symbol' : 'Symbol'} '${target}' not found` },
      };
    }
    if (outcome.kind === 'ambiguous') {
      const { atLeast, showing, fields } = ambiguityReport(outcome, outcome.candidates.length);
      return {
        anchorClause: '',
        queryParams: {},
        anchor: { file: '' },
        early: {
          status: 'ambiguous',
          message: `Found ${atLeast}${outcome.total} symbols matching '${target}'${showing}. Re-call ${toolName} with the uid of a candidate or the file path.`,
          ...fields,
          candidates: outcome.candidates.map((c) => ({
            uid: c.id,
            name: c.name,
            kind: shownKind(c),
            filePath: c.filePath,
            line: toDisplayLine(c.startLine),
            score: Number(c.score.toFixed(2)),
          })),
        },
      };
    }
    const sym = outcome.symbol;
    if (sym.id.startsWith('Folder:')) {
      return {
        anchorClause: '',
        queryParams: {},
        anchor: { file: sym.filePath },
        early: folderError,
      };
    }
    const resolved = await resolvePdgBlockAnchor(repo.lbugPath, sym, executeParameterized);
    if ('error' in resolved) {
      return { anchorClause: '', queryParams: {}, anchor: { file: sym.filePath }, early: resolved };
    }
    return {
      anchorClause: resolved.anchorClause,
      queryParams: resolved.queryParams,
      anchor: {
        file: sym.filePath,
        symbol: sym.name,
        startLine: toDisplayLine(sym.startLine),
        endLine: toDisplayLine(sym.endLine),
      },
      symbolId: sym.id,
    };
  }

  /**
   * Explain tool (#2083 M3 U6) — persisted taint-finding explanation.
   * WAL-aware wrapper mirroring `context`.
   */
  private async explain(
    repo: RepoHandle,
    params: { target?: string; limit?: number },
  ): Promise<any> {
    try {
      return await this._explainImpl(repo, params);
    } catch (err: any) {
      const msg = (err instanceof Error ? err.message : String(err)) || 'Explain query failed';
      if (isWalCorruptionError(err)) {
        return {
          error: msg,
          recoverySuggestion: WAL_RECOVERY_SUGGESTION,
        };
      }
      throw err;
    }
  }

  /**
   * Taint findings are persisted as `TAINTED` rows in CodeRelation whose
   * endpoints are BOTH BasicBlock nodes — the label anchor restricts every
   * query here to the BasicBlock→BasicBlock partition of the rel table
   * (which holds only the sparse, per-function-capped pdg layers), never a
   * global symbol-space scan (the S1 verdict; LadybugDB has no rel-property
   * index, so the label anchor IS the bound).
   *
   * Anchoring granularity:
   * - file target → BasicBlock id prefix (`BasicBlock:<filePath>:` — the
   *   shared `basicBlockId` template) with an exact-or-suffix path match so
   *   `vuln.ts` finds `src/vuln.ts`.
   * - symbol target → resolved via `resolveSymbolCandidates` (the context()
   *   path: ambiguous ⇒ ranked candidates, unknown ⇒ not-found), then the
   *   file id-prefix PLUS source-block startLine within the symbol's
   *   [startLine, endLine] span. Findings are intra-procedural, so filtering
   *   the SOURCE endpoint is sufficient — both endpoints share the function.
   *   Symbols without a line span degrade to the file-level filter.
   *
   * The per-finding `sinkKind` and hop path decode from the persisted
   * `reason` via the SHARED `taint/path-codec.ts` (the U4 write path encodes
   * with the same module — `;<kind>` header + ordered `variable:line` hops).
   */
  private async _explainImpl(
    repo: RepoHandle,
    params: { target?: string; limit?: number },
  ): Promise<any> {
    await this.ensureInitialized(repo);

    const rawLimit = params.limit ?? EXPLAIN_DEFAULT_LIMIT;
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > EXPLAIN_MAX_LIMIT) {
      return {
        error: `Invalid "limit": expected an integer in [1, ${EXPLAIN_MAX_LIMIT}], got ${JSON.stringify(params.limit)}.`,
      };
    }
    const limit = rawLimit;

    const NO_TAINT_NOTE =
      'no taint layer — run gitnexus analyze --pdg to record taint findings for this repo';

    // Cheap meta probe: the TAINT layer exists iff the pdg stamp carries a
    // `taintModelVersion` (the field M3 added). An M1/M2-era `--pdg` index has
    // `meta.pdg` defined but no taintModelVersion — BasicBlock/REACHING_DEF
    // exist, zero TAINTED rows do — so it must surface the no-taint-layer hint,
    // not the generic "analyzed, nothing found" note. An unreadable meta (e.g.
    // a seeded test DB) falls through to the row-existence probe below.
    let pdgStamped: boolean | undefined;
    try {
      const meta = await this.readToolMetadata(repo);
      if (meta) pdgStamped = meta.pdg?.taintModelVersion !== undefined;
    } catch {
      /* meta unreadable — decide from the DB below */
    }
    if (pdgStamped === false) {
      return { findings: [], totalFindings: 0, note: NO_TAINT_NOTE };
    }

    // Resolve the optional anchor into a WHERE clause on the SOURCE block.
    const target = typeof params.target === 'string' ? params.target.trim() : '';
    let anchorClause = '';
    let queryParams: Record<string, unknown> = {};
    let anchor: { file: string; symbol?: string; startLine?: number; endLine?: number } | undefined;
    let anchorSymbolId: string | undefined;
    let anchorExactFile: boolean | undefined;

    // Bounded by construction: the BasicBlock→BasicBlock partition holds only
    // the sparse pdg layers, TAINTED rows are per-function-capped at analyze
    // time, and the page is LIMIT-bounded (the limit is a validated integer —
    // interpolated because LadybugDB does not parameterize LIMIT).
    const runAnchoredQuery = async (): Promise<{ rows: unknown[]; totalFindings: number }> => {
      const matchClause = `
      MATCH (a:BasicBlock)-[r:CodeRelation]->(b:BasicBlock)
      WHERE r.type = 'TAINTED'${anchorClause ? ` AND ${anchorClause}` : ''}`;
      const [qRows, countRows] = await Promise.all([
        executeParameterized(
          repo.lbugPath,
          `${matchClause}
      RETURN a.id AS sourceBlockId, a.filePath AS file, a.startLine AS sourceStart,
             b.startLine AS sinkStart, r.reason AS reason, b.id AS sinkBlockId
      ORDER BY sourceBlockId, sinkBlockId, reason
      LIMIT ${limit}`,
          queryParams,
        ),
        executeParameterized(
          repo.lbugPath,
          `${matchClause}
      RETURN COUNT(*) AS total`,
          queryParams,
        ),
      ]);
      return {
        rows: qRows,
        totalFindings: Number((countRows[0] as any)?.total ?? (countRows[0] as any)?.[0] ?? 0),
      };
    };

    if (target) {
      // Shared symbol↔block anchor resolver (#2188): file id-prefix OR symbol
      // span, with the corrected [symStart+1, symEnd+1] window. A bare/dotted
      // symbol name resolves as a symbol rather than silently file-anchoring.
      const resolved = await this.resolveBlockAnchor(repo, target, 'explain');
      if (resolved.early) return resolved.early;
      anchorClause = resolved.anchorClause;
      queryParams = resolved.queryParams;
      anchor = resolved.anchor;
      anchorSymbolId = resolved.symbolId;
      anchorExactFile = resolved.exactFile;
    }

    const { rows, totalFindings } = await runAnchoredQuery();

    // M4 (#2084 U7): cross-function findings ride TAINT_PATH edges (Function/
    // Method → Function/Method), separate from the intra-procedural TAINTED
    // BasicBlock rows above. Enumerate them too so `explain` is the discovery
    // surface for interprocedural flows (TAINT_PATH stays out of
    // VALID_RELATION_TYPES + the web schema, like TAINTED). File-anchored:
    // filter on the source function's file; symbol-anchored: either endpoint
    // is the symbol; anchorless: all (bounded by LIMIT). Computed
    // BEFORE the no-taint early returns — a repo with ONLY cross-function
    // findings (no intra-procedural TAINTED rows) must not look empty.
    const runInterprocQuery = async (): Promise<{ findings: any[]; total: number }> => {
      const where: string[] = [`r.type = 'TAINT_PATH'`];
      const p: Record<string, unknown> = {};
      if (anchorSymbolId) {
        where.push('(a.id = $ipSym OR b.id = $ipSym)');
        p.ipSym = anchorSymbolId;
      } else if (anchor?.file) {
        // Match EITHER endpoint's file — a cross-function flow anchored on the
        // SINK's file (b) is as relevant as one anchored on the source's (a).
        p.ipFile = anchor.file;
        if (anchorExactFile) {
          where.push('(a.filePath = $ipFile OR b.filePath = $ipFile)');
        } else {
          where.push(
            '(a.filePath = $ipFile OR a.filePath ENDS WITH $ipSuffix OR ' +
              'b.filePath = $ipFile OR b.filePath ENDS WITH $ipSuffix)',
          );
          p.ipSuffix = `/${anchor.file}`;
        }
      }
      const matchClause = `MATCH (a)-[r:CodeRelation]->(b)\n      WHERE ${where.join(' AND ')}`;
      // Page query + a separate COUNT (#2084 review P2-4): the page is
      // LIMIT-capped, so its row count cannot stand in for the true total —
      // run a COUNT with the same WHERE (no LIMIT) like the intra layer does.
      const [ipRows, ipCountRows] = await Promise.all([
        executeParameterized(
          repo.lbugPath,
          `${matchClause}
      RETURN a.filePath AS file, a.name AS sourceFn, a.startLine AS sourceLine,
             b.name AS sinkFn, b.startLine AS sinkLine, r.reason AS reason
      ORDER BY sourceFn, sinkFn, reason, a.id, b.id
      LIMIT ${limit}`,
          p,
        ),
        executeParameterized(repo.lbugPath, `${matchClause}\n      RETURN COUNT(*) AS total`, p),
      ]);
      const total = Number((ipCountRows[0] as any)?.total ?? (ipCountRows[0] as any)?.[0] ?? 0);
      const findings = ipRows.map((r: any) => {
        const decoded = decodeTaintPath(r.reason ?? r[5]);
        // Cross-function lines are the endpoints' and hops' 0-based symbol
        // `startLine` (the Function node property, and what interproc-emit
        // encodes into the path codec), unlike the intra-procedural rows
        // above, whose PDG statement lines are already 1-based. Convert at
        // the response boundary like `context`/`query`/`impact` (#2377), so
        // both layers of one response agree with the editor (#3491).
        const hops = decoded.ok
          ? decoded.hops.map((h) => ({ function: h.variable, line: toDisplayLine(h.line) }))
          : [];
        return {
          interprocedural: true,
          file: String(r.file ?? r[0] ?? ''),
          sinkKind: decoded.ok ? (decoded.kind ?? 'unknown') : 'unknown',
          source: {
            function: String(r.sourceFn ?? r[1] ?? ''),
            line: toDisplayLine(r.sourceLine ?? r[2]),
          },
          sink: {
            function: String(r.sinkFn ?? r[3] ?? ''),
            line: toDisplayLine(r.sinkLine ?? r[4]),
          },
          hops,
          ...(decoded.ok && decoded.truncated ? { pathIncomplete: true } : {}),
        };
      });
      return { findings, total };
    };
    const { findings: interprocFindings, total: interprocTotal } = await runInterprocQuery();

    if (
      totalFindings === 0 &&
      interprocFindings.length === 0 &&
      pdgStamped === undefined &&
      !target
    ) {
      // Meta was unreadable and the repo-wide enumerate (both layers) found
      // nothing — the counts above WERE the existence probe; surface the hint.
      return { findings: [], totalFindings: 0, note: NO_TAINT_NOTE };
    }
    if (
      totalFindings === 0 &&
      interprocFindings.length === 0 &&
      pdgStamped === undefined &&
      target
    ) {
      // Anchored miss with unreadable meta: one extra bounded probe decides
      // "no findings for this anchor" vs "no taint layer at all". Probe BOTH
      // intra (TAINTED) and inter (TAINT_PATH) existence.
      // determinism: probe — layer existence. Only probe.length is read; r.reason never leaves this block.
      const probe = await executeParameterized(
        repo.lbugPath,
        `MATCH (a:BasicBlock)-[r:CodeRelation]->(b:BasicBlock) WHERE r.type = 'TAINTED' RETURN r.reason AS reason LIMIT 1`,
        {},
      );
      // determinism: probe — layer existence. Only ipProbe.length is read; r.reason is discarded.
      const ipProbe =
        probe.length === 0
          ? await executeParameterized(
              repo.lbugPath,
              `MATCH (a)-[r:CodeRelation]->(b) WHERE r.type = 'TAINT_PATH' RETURN r.reason AS reason LIMIT 1`,
              {},
            )
          : [];
      if (probe.length === 0 && ipProbe.length === 0) {
        return { findings: [], totalFindings: 0, note: NO_TAINT_NOTE };
      }
    }

    const findings = rows.map((r: any) => {
      const sourceBlockId = String(r.sourceBlockId ?? r[0] ?? '');
      const file = String(r.file ?? r[1] ?? '');
      const sourceStart = (r.sourceStart ?? r[2]) as number | undefined;
      const sinkStart = (r.sinkStart ?? r[3]) as number | undefined;
      const reason = r.reason ?? r[4];
      // basicBlockId = `BasicBlock:<filePath>:<fnLine>:<fnCol>:<blockIdx>` —
      // split from the RIGHT (the filePath may itself contain ':').
      const idParts = sourceBlockId.split(':');
      const fnLine = Number(idParts[idParts.length - 3]);
      const decoded = decodeTaintPath(reason);
      if (!decoded.ok) {
        // Unreadable reason (foreign/corrupt row): surface the finding's
        // existence with its block anchors, never throw.
        return {
          file,
          ...(Number.isInteger(fnLine) ? { functionLine: fnLine } : {}),
          sinkKind: 'unknown',
          source: { line: sourceStart },
          sink: { line: sinkStart },
          hops: [],
          pathIncomplete: true,
        };
      }
      const hops = decoded.hops.map((h) => ({
        variable: h.variable,
        line: h.line,
        ...(h.viaCall ? { viaCall: true } : {}),
      }));
      const first = hops[0];
      const last = hops[hops.length - 1];
      return {
        file,
        ...(Number.isInteger(fnLine) ? { functionLine: fnLine } : {}),
        sinkKind: decoded.kind ?? 'unknown',
        source: first ? { variable: first.variable, line: first.line } : { line: sourceStart },
        sink: { line: last?.line ?? sinkStart },
        hops,
        ...(decoded.truncated ? { pathIncomplete: true } : {}),
      };
    });

    // Combine both layers and re-apply the page LIMIT to the union — each
    // layer was queried with its own LIMIT, so the union can hold up to 2×;
    // cap it so `findings.length` honours the caller's `limit`. `truncated`
    // reflects EITHER layer overflowing OR the union being trimmed here, and
    // `totalFindings` counts both layers' matched rows (the intra COUNT plus
    // the interproc rows returned — interproc has no separate COUNT, so a
    // capped interproc layer is reflected via `truncated`, never undercounted
    // into a false "complete" signal). Review: code-review #2/#4 (explain
    // accounting + sink-file anchoring) — both layers now accounted.
    const combined = [...findings, ...interprocFindings];
    const pageFindings = combined.length > limit ? combined.slice(0, limit) : combined;
    // Truncated iff EITHER layer overflowed its own LIMIT (strict `>` — exactly
    // `limit` rows is not truncated), OR the combined union was trimmed to the
    // page (#2084 review P2-4). `totalFindings` uses the interproc COUNT, not
    // the capped slice length, so it never undercounts.
    const truncated =
      totalFindings > findings.length ||
      interprocTotal > interprocFindings.length ||
      combined.length > pageFindings.length;

    return {
      ...(anchor ? { anchor } : {}),
      findings: pageFindings,
      totalFindings: totalFindings + interprocTotal,
      ...(truncated ? { truncated: true } : {}),
      note:
        'Intra-procedural (TAINTED, statement hops) AND cross-function (TAINT_PATH, function hops, `interprocedural: true`) flows are modeled, including sources read inside inline callbacks and returned handlers. Captured closure-variable, property/field, and implicit flows are NOT modeled; absence of a finding is not proof of safety. ' +
        GUARD_TAINT_LIMITATION +
        ' Cross-function findings are context-insensitive and may over-attribute among same-named callees. All line numbers are 1-based; for cross-function findings, `source.line`, `sink.line` and `hops[].line` are the declaration lines of the functions, not statement lines. SANITIZES (kill) edges are queryable via cypher.',
    };
  }

  private async pdgQuery(
    repo: RepoHandle,
    params: { mode?: string; target?: string; variable?: string; limit?: number },
  ): Promise<any> {
    try {
      return await this._pdgQueryImpl(repo, params);
    } catch (err: any) {
      const msg = (err instanceof Error ? err.message : String(err)) || 'pdg_query failed';
      if (isWalCorruptionError(err)) {
        return { error: msg, recoverySuggestion: WAL_RECOVERY_SUGGESTION };
      }
      throw err;
    }
  }

  /**
   * Query the persisted PDG (#2086 M6) — the control/data-dependence analog of
   * `explain`. `controls` reads CDG ("under what condition does X run?", branch
   * sense 'T'|'F' in `reason`); `flows` reads REACHING_DEF (def→use, variable
   * name in `reason`). Intra-procedural, basic-block granular.
   *
   * Bounded by construction: the BasicBlock→BasicBlock partition holds only the
   * sparse, per-function-capped pdg layers, the query is anchored to one file/
   * symbol, and the page is LIMIT-bounded (validated integer, interpolated
   * because LadybugDB does not parameterize LIMIT). LadybugDB has no rel-
   * property index, so the anchor IS the bound — there is no anchorless mode.
   *
   * Symbol↔block join: there is no Function→BasicBlock edge; the SOURCE block
   * (`a` — controller for CDG, def for REACHING_DEF) is filtered by the
   * BasicBlock id-prefix (`basicBlockId` template) plus its `startLine` within
   * the symbol's span. BasicBlock `startLine` is 1-based while symbol-node
   * `startLine`/`endLine` are 0-based, so BOTH bounds are shifted +1
   * (`[symStart+1, symEnd+1]`) onto the block basis: the upper +1 keeps a
   * guard/def/use on the function's final line, and the lower +1 excludes an
   * adjacent function's block on the line directly above (#2188 review). Both
   * endpoints share the function (intra-procedural), so filtering the source
   * endpoint suffices.
   */
  private async _pdgQueryImpl(
    repo: RepoHandle,
    params: { mode?: string; target?: string; variable?: string; limit?: number } = {},
  ): Promise<any> {
    await this.ensureInitialized(repo);

    // Mode validation — the JSON-schema enum is advisory for MCP clients, so
    // the backend enforces it (an unhandled mode would otherwise fall through).
    const mode = params.mode;
    if (mode !== 'controls' && mode !== 'flows') {
      return {
        error: `Invalid "mode": expected "controls" or "flows", got ${JSON.stringify(params.mode)}.`,
      };
    }

    const rawLimit = params.limit ?? PDG_QUERY_DEFAULT_LIMIT;
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > PDG_QUERY_MAX_LIMIT) {
      return {
        error: `Invalid "limit": expected an integer in [1, ${PDG_QUERY_MAX_LIMIT}], got ${JSON.stringify(params.limit)}.`,
      };
    }
    const limit = rawLimit;

    // PDG queries are always anchored (no rel-property index ⇒ an unanchored
    // basic-block path scan is unbounded). `target` is required.
    const target = typeof params.target === 'string' ? params.target.trim() : '';
    if (!target) {
      return {
        error:
          'pdg_query requires a "target" (a file path or symbol/function name) — PDG queries are always anchored.',
      };
    }

    const edgeType = mode === 'controls' ? 'CDG' : 'REACHING_DEF';
    // Definitive: the meta stamp says this layer was never recorded.
    const NO_PDG_NOTE = `no PDG layer — run gitnexus analyze --pdg to record ${edgeType} edges for this repo`;
    // Inconclusive: meta is unreadable AND a global probe found zero rows of this
    // edge type — but a genuinely edge-free layer (all-linear functions) looks
    // identical to a missing one, so don't assert absence (#2188 review).
    const PDG_LAYER_UNKNOWN_NOTE = `no ${edgeType} edges found for this target; PDG layer status unknown — was this repo indexed with gitnexus analyze --pdg?`;

    // Cheap meta probe: the layer exists iff the pdg stamp carries the
    // mode-relevant cap (maxCdgEdgesPerFunction for CDG, maxReachingDef…
    // for REACHING_DEF). Absent ⇒ the no-layer hint without a DB scan.
    // `pdgStampForMode` is the shared meta read (the both-caps `pdgLayerStatus`
    // helper consumes the same underlying read for impact); here we project it
    // down to this one mode's cap, preserving the tri-state `boolean | undefined`
    // contract byte-for-byte: `false` ⇒ definitive no-layer (short-circuit
    // below), `true` ⇒ proceed, `undefined` ⇒ meta unreadable, defer to the
    // post-anchored-query probe (Feasibility Issue 4).
    const pdgStamped = await pdgStampForMode(repo.lbugPath, mode, () =>
      this.readToolMetadata(repo),
    );
    if (pdgStamped === false) {
      return { mode, results: [], total: 0, note: NO_PDG_NOTE };
    }

    // Resolve the anchor on the SOURCE block via the shared resolver also used
    // by explain (#2188): file id-prefix OR symbol span on the corrected
    // [symStart+1, symEnd+1] window. `target` is required, so the early cases
    // (not-found/ambiguous) return here and `anchor`/`anchorClause` are always
    // set below (anchor stays non-optional — no `| undefined` — #2188 CodeQL).
    const resolved = await this.resolveBlockAnchor(repo, target, 'pdg_query');
    if (resolved.early) return resolved.early;
    const { anchorClause, anchor } = resolved;
    const queryParams = resolved.queryParams;

    // Optional variable filter (flows mode) — REACHING_DEF stores the variable
    // name in `reason`. FU-B-2 prefixes the name with a `<name>|1:<def>:<use>`
    // annotation (name FIRST), so match BOTH a legacy bare-name reason (`=`) AND
    // an annotated one (`STARTS WITH <name>|`). Source identifiers never contain
    // `|`, so the `<name>|` prefix is exact (it cannot collide with a longer name
    // — `ab|…` is not a prefix of `abc|…`).
    let reasonClause = '';
    if (mode === 'flows' && typeof params.variable === 'string' && params.variable.trim()) {
      reasonClause = ' AND (r.reason = $variable OR r.reason STARTS WITH $variablePrefix)';
      const variable = params.variable.trim();
      queryParams.variable = variable;
      queryParams.variablePrefix = `${variable}|`;
    }

    // edgeType is a hardcoded per-mode literal (never user input); `target` /
    // `variable` flow only through bind params (no Cypher interpolation).
    const matchClause = `
      MATCH (a:BasicBlock)-[r:CodeRelation]->(b:BasicBlock)
      WHERE r.type = '${edgeType}' AND ${anchorClause}${reasonClause}`;
    const [rows, countRows] = await Promise.all([
      executeParameterized(
        repo.lbugPath,
        `${matchClause}
      RETURN a.id AS srcId, a.startLine AS srcLine, b.startLine AS dstLine, b.text AS dstText, r.reason AS reason
      ORDER BY srcId, dstLine, reason, b.id
      LIMIT ${limit}`,
        queryParams,
      ),
      executeParameterized(
        repo.lbugPath,
        `${matchClause}\n      RETURN COUNT(*) AS total`,
        queryParams,
      ),
    ]);
    const total = Number((countRows[0] as any)?.total ?? (countRows[0] as any)?.[0] ?? 0);

    // Unreadable meta + anchored miss: one bounded probe distinguishes "no rows
    // for this anchor" from "no rows of this edge type at all". With meta
    // unreadable we cannot tell a missing layer from an edge-free one, so the
    // note is the inconclusive "status unknown" form, not the definitive
    // NO_PDG_NOTE (which is reserved for the meta-stamped absence above).
    if (total === 0 && pdgStamped === undefined) {
      // determinism: probe — layer existence for one edge type. Only probe.length === 0 is read; r.reason is discarded.
      const probe = await executeParameterized(
        repo.lbugPath,
        `MATCH (:BasicBlock)-[r:CodeRelation]->(:BasicBlock) WHERE r.type = '${edgeType}' RETURN r.reason AS reason LIMIT 1`,
        {},
      );
      if (probe.length === 0) return { mode, results: [], total: 0, note: PDG_LAYER_UNKNOWN_NOTE };
    }

    // basicBlockId = `BasicBlock:<filePath>:<fnLine>:<fnCol>:<blockIdx>` — split
    // from the RIGHT (filePath may contain ':'). Shared module-scope `fnLineOf`.
    const results =
      mode === 'controls'
        ? rows.map((r: any) => {
            const fnLine = fnLineOf(String(r.srcId ?? r[0] ?? ''));
            const dstText = String(r.dstText ?? r[3] ?? '');
            // A CDG edge into an early-exit block is a guard clause (subsumes
            // #559): the controller predicate gates the dependent via `label`.
            const isGuardExit = /^\s*(return|throw|continue|break)\b/.test(dstText);
            return {
              ...(Number.isInteger(fnLine) ? { functionLine: fnLine } : {}),
              controller: { line: (r.srcLine ?? r[1]) as number | undefined },
              dependent: { line: (r.dstLine ?? r[2]) as number | undefined, text: dstText },
              label: String(r.reason ?? r[4] ?? ''),
              ...(isGuardExit ? { guard: true } : {}),
            };
          })
        : rows.map((r: any) => {
            const fnLine = fnLineOf(String(r.srcId ?? r[0] ?? ''));
            // FU-B-2: REACHING_DEF `reason` is `<name>` (legacy) or
            // `<name>|1:<defLine>:<useLine>` — decode to surface the bare
            // variable name, not the encoded annotation.
            const variable = decodeReachingDefReason(r.reason ?? r[4] ?? '').name;
            return {
              ...(Number.isInteger(fnLine) ? { functionLine: fnLine } : {}),
              variable,
              def: { line: (r.srcLine ?? r[1]) as number | undefined },
              use: {
                line: (r.dstLine ?? r[2]) as number | undefined,
                text: String(r.dstText ?? r[3] ?? ''),
              },
            };
          });

    return {
      mode,
      anchor,
      results,
      total,
      ...(total > results.length ? { truncated: true } : {}),
    };
  }

  /**
   * Detect changes — git-diff based impact analysis.
   * Maps changed lines to indexed symbols, then finds affected processes.
   */
  private async detectChanges(
    repo: RepoHandle,
    params: {
      scope?: string;
      base_ref?: string;
      worktree?: string;
    },
  ): Promise<any> {
    const selection = resolveDetectChangesScope(params.scope, params.base_ref);
    if ('error' in selection) return selection;
    // Pool initialization hides metadata during an in-place write. Keep the
    // marker so we can explain why coverage is unavailable, but read the
    // coverage itself only from the snapshot bound to the opened graph.
    const analysisInProgress = Boolean((await this.readToolMetadata(repo))?.incrementalInProgress);
    await this.ensureInitialized(repo);

    // The first open can race a rebuild at the same path. The bound metadata
    // may have been cached at repo selection, before the new graph appeared.
    // Compare it with a fresh read and use that same read for the file hashes.
    const processMeta = await this.readToolMetadata(repo);
    const published = await loadOptionalMeta(path.dirname(repo.lbugPath));
    const sameGraph =
      !repo.generationUnknown &&
      published !== null &&
      processMeta?.graphPath === published.graphPath &&
      processMeta?.processGraphGeneration?.id === published.processGraphGeneration?.id &&
      processMeta?.graphGeneration?.id === published.graphGeneration?.id;
    const coverageStatus = processDetectionCoverageStatus({
      processDetection: processMeta?.processDetection,
      processGraphGeneration: sameGraph ? processMeta?.processGraphGeneration : undefined,
      graphGeneration: processMeta?.graphGeneration,
      analysisInProgress: analysisInProgress || Boolean(published?.incrementalInProgress),
    });
    const process_coverage =
      coverageStatus.status === 'unknown'
        ? { status: coverageStatus.status, reason: coverageStatus.reason }
        : {
            status: coverageStatus.status,
            generation: coverageStatus.generation,
            truncation: coverageStatus.truncation,
            effective_limits: coverageStatus.effectiveLimits,
          };

    const { execFileSync } = await import('child_process');
    let diffOutput: string;
    let diffCwd: string;
    let base = 'HEAD';
    try {
      // Resolve the cwd for git diff.
      //
      // In a linked worktree (e.g. /repo/wt-feature/), the user's staged and
      // unstaged changes live in that worktree's separate working directory and
      // index. Running `git diff` from the canonical repo root sees a different
      // working tree and returns empty output.
      //
      // Resolution order (see resolveWorktreeCwd for details):
      //   1. params.worktree — explicit override, validated against the
      //      registered repo's canonical root.
      //   2. Auto-detect — if the server's launch cwd (process.cwd()) is a
      //      linked worktree of the same canonical repo, use its git root.
      //   3. repo.repoPath — fallback (original behaviour, handled inside
      //      resolveWorktreeCwd when no worktree is detected).
      //
      // Start with the auto-detected value; override with the validated
      // explicit param when provided. This avoids a dead initial assignment.
      diffCwd = resolveWorktreeCwd(repo.repoPath, process.cwd());
      if (params.worktree) {
        if (!path.isAbsolute(params.worktree)) {
          return {
            error: `worktree must be an absolute path, got: "${params.worktree}"`,
          };
        }
        const providedResolved = path.resolve(params.worktree);
        const repoCanonical = getCanonicalRepoRoot(repo.repoPath);
        if (!repoCanonical) {
          return {
            error: `Could not determine canonical root for repo "${repo.repoPath}". Is git available?`,
          };
        }
        const worktreeCanonical = getCanonicalRepoRoot(providedResolved);
        if (!worktreeCanonical || tryRealpath(worktreeCanonical) !== tryRealpath(repoCanonical)) {
          return {
            error: `worktree "${params.worktree}" is not a worktree of repo "${repo.repoPath}". Ensure the path is inside the same git repository.`,
          };
        }
        diffCwd = providedResolved;
      }

      if (selection.scope === 'all' || selection.scope === 'staged') {
        base = detectChangesBase(diffCwd, execFileSync);
      }
      // Ignore CR-only EOL differences without involving a shell.
      const diffArgs = detectChangesDiffArgs(selection, base);

      // maxBuffer raised from Node's 1MB default to 256MB to avoid ENOBUFS on
      // repos with large unstaged/untracked diffs (e.g. unignored build folders).
      // See issue: spawnSync git ENOBUFS in detect_changes(scope="unstaged").
      diffOutput = execFileSync('git', diffArgs, {
        cwd: diffCwd,
        encoding: 'utf-8',
        maxBuffer: 256 * 1024 * 1024,
        timeout: 120_000,
        windowsHide: true,
        // Keep Git warnings out of CLI/MCP stderr; failures retain stderr in err.message.
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err: any) {
      return { error: `Git diff failed: ${err.message}`, process_coverage };
    }

    const { files: fileDiffs, unparsedGitHeaders, preImages } = parseDiffWithPreImage(diffOutput);

    if (fileDiffs.length === 0) {
      // Git printed a diff but none of it parsed: no `diff --git` / `+++`
      // file header was recognised. That is a PARSE failure, not a clean tree,
      // and the clean branch below would report it to the pre-commit gate as
      // `risk_level:'none'`, no `partial`, exit 0 — a false all-clear (#2915).
      const parseFailed = diffOutput.trim().length > 0;
      // Scope `all` is `git diff HEAD`: tracked staged+unstaged only. An
      // untracked source never appears in that diff, so a clean result used to
      // read as "nothing to review" while new code sat outside the gate (#4177).
      // Keep the Git semantics; name the omission when the tracked tree is clean.
      // Do not set `partial` for a successful probe that found untracked sources
      // — those paths cannot land in a commit until staged. A failed probe
      // (`null`) is different: `listUntrackedPaths` forbids treating that as an
      // empty set, so fail closed rather than printing a bare all-clear.
      const untracked: UntrackedProbeResult =
        !parseFailed && selection.scope === 'all'
          ? await probeUntrackedSources(diffCwd)
          : { failed: false };
      let emptyDiffMessage = 'No changes detected.';
      if (parseFailed) {
        emptyDiffMessage = 'Could not parse the git diff output — no file headers recognised.';
      } else if (untracked.failed) {
        emptyDiffMessage =
          'No tracked changes vs HEAD. Could not list untracked sources (git status failed).';
      } else if (untracked.sources?.length) {
        emptyDiffMessage = 'No tracked changes vs HEAD.';
      }
      return {
        summary: {
          changed_count: 0,
          affected_count: 0,
          risk_level: parseFailed || untracked.failed ? 'unknown' : 'none',
          message: emptyDiffMessage,
        },
        changed_symbols: [],
        affected_processes: [],
        process_coverage,
        ...(untracked.sources?.length && {
          omitted_untracked_sources: untracked.sources,
          omitted_untracked_sources_count: untracked.total,
        }),
        ...((parseFailed || untracked.failed) && { partial: true }),
      };
    }

    // Map diff hunks to indexed symbols via range overlap.
    //
    // Overlap is tested in JS against coalesced ranges rather than as one OR'd
    // condition pair per hunk in the WHERE clause (why: `coalesceHunks`), so
    // query cost no longer scales with hunk count. Files are batched because the
    // match is an unlabeled `MATCH (n)` — a scan of every node table — and a
    // wide diff used to pay one such scan per changed file.
    // Keyed by node id: one node can match two changed paths that share a
    // trailing segment (`README.md` and `pkg/README.md`), once per match.
    // Insertion order is preserved, so every output below is ordered as the
    // rows arrived.
    const changedSymbols = new Map<string, any>();
    // Set if a swallowed graph query fails below — surfaces `partial:true` so a
    // degraded run cannot report a false-clean `risk_level:'low'` (#2283).
    // An unparsed `diff --git` is the same class: later hunks must not make
    // the gate look complete.
    let queryDegraded = unparsedGitHeaders > 0;

    // Map each file with the side of the diff the index holds (#4136). After
    // analyze-then-edit that is the OLD side: the post-image ranges would land
    // every hunk below an inserted or removed line on the wrong symbol.
    const fileHashes = sameGraph
      ? await loadIndexedFileHashes(repo.lbugPath, published)
      : undefined;
    const indexedImages = fileHashes
      ? await classifyIndexedImages(diffCwd, selection.scope, fileHashes, fileDiffs, preImages)
      : undefined;
    // An index that holds neither side (analyzed at a third revision) fits no
    // ranges: either side's lines would name a wrong, real symbol. Leave such a
    // file out of range mapping and withhold the verdict; other files still map.
    const unmatched = new Set(indexedImages?.neither);
    if (unmatched.size > 0) queryDegraded = true;
    const rangeDiffs = fileDiffs
      .filter((fileDiff) => !unmatched.has(fileDiff))
      .map((fileDiff) => {
        const hunks = indexedImages?.preImage.get(fileDiff);
        return hunks ? { ...fileDiff, hunks } : fileDiff;
      });

    // Hunks arrive grouped per path and already in the graph's 0-based line
    // space, so every comparison below is base-neutral (#2377).
    const hunksByPath = coalesceHunksByPath(rangeDiffs);
    // The graph may still use the pre-rename path, while the caller check
    // needs the destination in the selected post-image.
    const { getQueryProviderForFile, isIndexedSourceFile } = await loadQueryProviders();
    const untracked: UntrackedProbeResult =
      selection.scope === 'all'
        ? await probeUntrackedSources(diffCwd, isIndexedSourceFile)
        : { failed: false };
    const checkersByPath = new Map<string, CallCompatibilityProvider>();
    const renamedSourcePaths = new Map<string, string>();
    for (const file of fileDiffs) {
      const { filePath } = file;
      const stagedSource = indexedImages?.stagedRenameSources.get(filePath);
      const oldFilePath = stagedSource ?? file.oldFilePath;
      const provider = getQueryProviderForFile(filePath);
      if (provider?.callCompatibility) checkersByPath.set(filePath, provider.callCompatibility);
      const hunks = hunksByPath.get(filePath);
      if (hunks && oldFilePath) {
        // Only the original path has a verified graph image. A suffix match
        // on the staged destination could pick up an unrelated sibling.
        if (stagedSource) hunksByPath.delete(filePath);
        if (!provider || provider !== getQueryProviderForFile(oldFilePath)) continue;
        renamedSourcePaths.set(oldFilePath, filePath);
        if (!hunksByPath.has(oldFilePath)) hunksByPath.set(oldFilePath, hunks);
      }
    }

    // One row per changed file: the anchored forms of its path, and the [lo, hi]
    // span of its whole touched region (coalesced ranges are sorted and
    // disjoint, so the span is free).
    const bounds = Array.from(hunksByPath, ([filePath, hunks]) => ({
      path: filePath,
      suffix: pathSuffixOf(filePath),
      lo: hunks[0].startLine,
      hi: hunks[hunks.length - 1].endLine,
    }));

    // Exclude BasicBlock rows by id prefix: on a --pdg index every edited
    // function otherwise contributes N nameless BasicBlock pseudo-"symbols"
    // (they carry filePath/start/end but no name), inflating changed_count
    // and risk level with rows no consumer can act on (#2082 U7). Blocks
    // are implementation substrate, not symbols — the owning Function row
    // already represents the change. The id prefix (`BasicBlock:<file>:…`,
    // cfg/emit.ts basicBlockId) beats a label predicate (`labels(n)[0]` is
    // known to come back empty for several node types — see
    // enrichCandidateLabels) AND beats `n.name IS NOT NULL` (which would
    // also drop legitimate symbols whose name loaded as NULL, e.g.
    // quoted-empty CSV fields for anonymous constructs).
    // The path match is anchored on the separator (see path-predicate.ts): a
    // bare ENDS WITH is a plain string suffix, so 'lib/a.ts' also matched an
    // indexed 'src/mylib/a.ts'. The [lo, hi] span lets the engine drop symbols
    // outside the file's touched region instead of shipping every row in the
    // file across the native boundary — two comparisons per FILE, not per hunk,
    // so #2915 cannot come back, and `hunksOverlapRange` below still rejects
    // the gaps between hunks.
    //
    // The FIRST predicate is deliberately REDUNDANT — every row it admits the
    // correlated `b` match on the next line admits too — and it must stay.
    // `UNWIND` + an unlabeled `MATCH (n)` compiles to a cross product whose
    // build side is a scan of the whole node table, and any predicate naming
    // `b` becomes a STRUCT_EXTRACT filter ABOVE that cross product, where it
    // can reduce neither the scan nor the set materialised into it (+242 MB for
    // one batch at 1M nodes, +922 MB for the four in flight, paid even for a
    // one-file diff — enough to fail with `Buffer manager exception` on a
    // 268 MB pool). Stated batch-wide and `b`-free it plans as the first filter
    // under the scan instead: measured 10x less memory, identical rows. Both
    // that figure and the "~20% faster" this comment used to also claim come
    // from the 1M-node synthetic index where the blowup shows; the speed half
    // does not survive at real sizes — on this repo's 25k-node index the same
    // change measured 93ms against 85-92ms, inside the noise. Memory is the
    // reason to keep it. Safe because it is a provable superset of the
    // correlated form —
    // `n.filePath = b.path` implies `n.filePath IN $paths`, and
    // `n.filePath ENDS WITH b.suffix` implies some `$suffixes` entry matches —
    // so it cannot drop a row the correlated filter keeps.
    //
    // `labels(n)`, not `labels(n)[0]`: it returns the label as a scalar STRING,
    // and subscripting a string is 1-based over its characters, so `[0]` was
    // always "" and `changed_symbols[].type` never carried a type at all.
    const declarationRowLimit = 16384;
    const symbolQuery = (includeDeclarations: boolean) => `
        UNWIND $bounds AS b
        MATCH (n) WHERE (n.filePath IN $paths OR ANY(s IN $suffixes WHERE n.filePath ENDS WITH s))
          AND (n.filePath = b.path OR n.filePath ENDS WITH b.suffix)
          AND NOT n.id STARTS WITH 'BasicBlock:'
          AND n.startLine IS NOT NULL AND n.endLine IS NOT NULL
          AND (${includeDeclarations ? 'b.path IN $declarationPaths OR ' : ''}(n.startLine <= b.hi AND n.endLine >= b.lo))
        RETURN b.path AS diffPath, n.id AS id, n.name AS name, labels(n) AS type,
               n.filePath AS filePath, n.startLine AS startLine, n.endLine AS endLine
        ${includeDeclarations ? `ORDER BY b.path, (n.filePath = b.path) DESC, n.id LIMIT ${declarationRowLimit + 1}` : ''}
      `;

    // Batches run concurrently: each `executeParameterized` holds one connection
    // checked out of the per-repo pool for the duration of its query, which is
    // the safety rule documented on `mapConcurrent` itself (`lib/utils.ts`; why
    // the list needs a ceiling at all is in core/lbug/query-batch.ts) — not the
    // single-query sequential rule the arm64 macOS module loop below follows.
    let declarationScanIncomplete = false;
    const batchResults = await mapConcurrent(
      chunk(bounds, LBUG_QUERY_BATCH_SIZE),
      async (batch) => {
        // Hunk coordinates belong to the post-image. A declaration can move beyond
        // its indexed span, so the provider compares declarations across both images.
        const declarationPaths = batch
          .map(({ path }) => path)
          .filter((p) => checkersByPath.has(renamedSourcePaths.get(p) ?? p));
        const rows = await executeParameterized(
          repo.lbugPath,
          symbolQuery(declarationPaths.length > 0),
          {
            bounds: batch,
            ...(declarationPaths.length && { declarationPaths }),
            // Both halves of the redundant conjunct, derived from the batch in
            // hand so the prefilter sees exactly the files this query asks about.
            paths: batch.map((bound) => bound.path),
            suffixes: batch.map((bound) => bound.suffix),
          },
        );
        if (declarationPaths.length && rows.length > declarationRowLimit) {
          queryDegraded = true;
          declarationScanIncomplete = true;
          return rows.slice(0, declarationRowLimit);
        }
        return rows;
      },
      { onError: (error) => logQueryError('detect-changes:file-symbols', error) },
    );
    // A batch whose query failed comes back `undefined`: those symbols are
    // missing and the result would otherwise look like a clean no-op
    // (`changed_count:0`, `risk_level:'low'`). detect_changes is the pre-commit
    // safety gate, so flag the result `partial` rather than let a swallowed
    // failure masquerade as "nothing changed" (#2283).
    if (batchResults.includes(undefined)) queryDegraded = true;

    // Every batch's rows in ONE deterministic order. The query has no ORDER BY,
    // so row order was the engine's (5 distinct orders across 8 runs on one
    // connection) — and both the 1000-symbol cut below and the process lookup
    // read that order, so the same diff produced different output run to run.
    // Same class as #2787, which this PR also fixes in graph-queries.ts. Sorted
    // here rather than in Cypher because the rows are already materialised;
    // (filePath, startLine, id) is a total key, `id` being unique per node.
    // Compared as the row type declares them (the engine returns STRING and
    // INT64 columns as JS strings and numbers), not re-coerced per comparison:
    // `String()`/`Number()` inside a comparator run O(n log n) times, measured
    // 31-38% of the sort (500k rows 786ms vs 571ms). Every other read of these
    // rows below trusts the same declaration.
    const symbolRows = batchResults.flatMap((rows) => (rows ?? []) as ChangedSymbolRow[]);
    symbolRows.sort(
      (a, b) =>
        compareCodeUnits(a.filePath, b.filePath) ||
        a.startLine - b.startLine ||
        compareCodeUnits(a.id, b.id),
    );

    // Prefer the exact path. A detect_changes path is ALWAYS repo-root-relative
    // (it comes from a `+++ b/` header), so `n.filePath = b.path` is the correct
    // match and the anchored suffix arm only papers over an index whose root
    // differs from the git root — where NOTHING matches exactly. Left as an
    // unconditional OR it also admits whole-segment siblings: editing the root
    // `README.md` reported symbols from `pkg/README.md` and `eval/README.md`.
    // So it degrades to a fallback: a path that produced an exact row keeps only
    // its exact rows, a path that produced none still widens. Decided on the
    // rows already fetched, so the scan above is still paid exactly once.
    //
    // Built in one pass: the `filter().map()` this replaces allocated two
    // throwaway arrays the size of the row set (40k rows 11.4ms → 4.5ms, 200k
    // rows 71.3ms → 26.6ms).
    const exactlyMatchedPaths = new Set<string>();
    const mappedPaths = new Set<string>();
    // A row whose id is not a usable identity cannot be named in any downstream
    // graph lookup: passing '' to the process query joins it to every corrupt
    // STEP_IN_PROCESS endpoint whose id is also empty, turning one edit into a
    // repo-wide critical-risk fan-out (#3931). Treat it like a failed graph
    // read: omit the row and withhold a ranked verdict.
    //
    // Decided HERE and not in the query, on purpose. A predicate in Cypher
    // drops the row before anything can count it, so a file with one valid
    // symbol beside a corrupt one came back ranked `low` with no `partial` —
    // the gate silently lost the edited symbol.
    //
    // The row still records its exact-path match first: a corrupt row for
    // an exact path is proof the index knows that file, so it must keep the
    // suffix fallback closed (below) even for an unusable identity. It does
    // not reach `mappedPaths`, so a file with no usable row stays unmapped.
    const unusableRows = new Set<ChangedSymbolRow>();
    for (const row of symbolRows) {
      if (row.filePath === row.diffPath) exactlyMatchedPaths.add(row.diffPath);
      if (!hasSymbolIdentity(row.id)) unusableRows.add(row);
    }
    if (unusableRows.size > 0) {
      queryDegraded = true;
      // Logged once per run, with the rebuild hint the other tools raise for
      // the same condition; this scan degrades instead of failing.
      logQueryError('detect-changes:symbol-identity', new SymbolIdentityError());
    }

    const targetsByChecker = new Map<CallCompatibilityProvider, CallCompatibilityTarget[]>();
    for (const checker of checkersByPath.values()) targetsByChecker.set(checker, []);
    const indexedTargets = new Map<string, CallCompatibilityTarget>();
    for (const sym of symbolRows) {
      if (unusableRows.has(sym)) continue;
      const diffPath = sym.diffPath;
      if (sym.filePath !== sym.diffPath && exactlyMatchedPaths.has(diffPath)) continue;
      // A suffix fallback is a hint, not proof that this is the changed file.
      const renamedTo = renamedSourcePaths.get(diffPath);
      if (renamedTo && exactlyMatchedPaths.has(renamedTo)) continue;
      const filePath = renamedTo ?? sym.filePath;
      const checker = checkersByPath.get(filePath);
      if (checker && !indexedTargets.has(sym.id)) {
        const target = { id: sym.id, name: sym.name, type: sym.type, filePath };
        if (checker.acceptsTarget(target)) {
          targetsByChecker.get(checker)!.push(target);
          indexedTargets.set(sym.id, target);
        }
      }
      if (!hunksOverlapRange(hunksByPath.get(diffPath) ?? [], sym.startLine, sym.endLine)) continue;
      if (sym.filePath === diffPath) mappedPaths.add(renamedTo ?? diffPath);
      if (changedSymbols.has(sym.id)) continue;
      changedSymbols.set(sym.id, {
        id: sym.id,
        name: sym.name,
        type: sym.type,
        filePath: sym.filePath,
        change_type: 'touched',
      });
    }

    let keywordCheck:
      | import('../../core/analysis/call-compatibility.js').CallCompatibilityReport
      | undefined;
    if (targetsByChecker.size) {
      try {
        const unavailable = await this.fullSourceUnavailable(repo);
        const { checkCallCompatibility } =
          await import('../../core/analysis/call-compatibility.js');
        keywordCheck = await checkCallCompatibility(
          repo.lbugPath,
          {
            directory: diffCwd,
            scope: selection.scope,
            base: selection.scope === 'compare' ? selection.baseRef : base,
            files: fileDiffs,
          },
          targetsByChecker,
          logQueryError,
          unavailable?.reason,
        );
        if (declarationScanIncomplete || batchResults.includes(undefined)) {
          keywordCheck.complete = false;
          keywordCheck.skipped.push({ reason: 'incomplete-declaration-scan' });
        }
      } catch (error) {
        logQueryError('detect-changes:call-compatibility', error);
        keywordCheck = {
          findings: [],
          complete: false,
          skipped: [{ reason: 'signature-check-failed' }],
        };
      }
    }
    const brokenCalls = keywordCheck?.findings ?? [];
    // A declaration comparison identifies the edited symbol even when the diff
    // and the index use different lines. Include it in process lookup and counts.
    for (const call of brokenCalls) {
      const target = indexedTargets.get(call.target);
      if (target && !changedSymbols.has(target.id)) {
        mappedPaths.add(target.filePath);
        changedSymbols.set(target.id, { ...target, change_type: 'touched' });
      }
    }

    // Extensionless scripts are source by content, not path (#2707), so an
    // unmapped edit to one must not be reported clean. Either side of the diff
    // may be the script: a deletion has only its old image, a rename may drop
    // the shebang path, and a staged diff's new image is the index.
    const isContentCandidate = (file: string | undefined) =>
      file !== undefined && !isIndexedSourceFile(file) && isShebangCandidate(file);
    const contentCandidates = fileDiffs.filter(
      ({ filePath, oldFilePath }) =>
        !mappedPaths.has(filePath) &&
        (isContentCandidate(filePath) || isContentCandidate(oldFilePath)),
    );
    const contentSourcePaths = new Set<string>();
    if (contentCandidates.length > 0) {
      const { getLanguageForFileContent } = await import('../../core/ingestion/languages/index.js');
      let images: { before?: string; after?: string };
      let root: string;
      try {
        images = detectChangesImages(selection, base, diffCwd, execFileSync);
        root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
          cwd: diffCwd,
          encoding: 'utf-8',
          maxBuffer: 1024 * 1024,
          timeout: 15_000,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
      } catch {
        // Without the diff's images nothing can be proven clean.
        images = {};
        root = '';
      }
      const isScript = (file: string, head: string | null | undefined) =>
        typeof head === 'string' && getLanguageForFileContent(file, head) !== null;
      if (!root) {
        for (const { filePath } of contentCandidates) contentSourcePaths.add(filePath);
      } else {
        // Classify the new side first; only files it does not claim need the old side.
        // A null side (unreadable, or Git gave no answer) cannot prove a file is not source.
        const after =
          images.after !== undefined
            ? await readGitBlobHeads(
                diffCwd,
                contentCandidates.map(({ filePath }) => `${images.after}:${filePath}`),
              )
            : await mapConcurrent(
                contentCandidates,
                ({ filePath }) => readFileHead(path.join(root, filePath)).catch(() => null),
                { concurrency: 16 },
              );
        const undecided = contentCandidates.filter(({ filePath }, i) => {
          if (after[i] === null || isScript(filePath, after[i])) {
            contentSourcePaths.add(filePath);
            return false;
          }
          return images.before !== undefined;
        });
        const before = await readGitBlobHeads(
          diffCwd,
          undecided.map(
            ({ filePath, oldFilePath }) => `${images.before}:${oldFilePath ?? filePath}`,
          ),
        );
        undecided.forEach(({ filePath, oldFilePath }, i) => {
          if (before[i] === null || isScript(oldFilePath ?? filePath, before[i])) {
            contentSourcePaths.add(filePath);
          }
        });
      }
    }
    // An empty successful query cannot prove a source diff is safe: its rows
    // may be missing, outside indexed spans, or not yet indexed. Keep ordinary
    // docs/config diffs measurable, but withhold a ranked source-risk verdict.
    const unmappedFiles = [
      ...new Set(
        fileDiffs
          .filter(
            ({ filePath, oldFilePath }) =>
              !mappedPaths.has(filePath) &&
              (isIndexedSourceFile(filePath) ||
                contentSourcePaths.has(filePath) ||
                (oldFilePath !== undefined && isIndexedSourceFile(oldFilePath))),
          )
          .map(({ filePath }) => filePath),
      ),
    ];
    if (unmappedFiles.length > 0) queryDegraded = true;

    // Keep docs-only reviews useful. In mixed diffs report their volume once;
    // section headings should not displace changed code or inflate its count.
    let documentationSections = 0;
    const docsOnly = fileDiffs.every(
      ({ filePath, oldFilePath }) =>
        isIndexedDocumentationPath(filePath) &&
        (!oldFilePath || isIndexedDocumentationPath(oldFilePath)),
    );
    if (!docsOnly) {
      for (const [id, symbol] of changedSymbols) {
        if (symbol.type === 'Section' && isIndexedDocumentationPath(symbol.filePath)) {
          changedSymbols.delete(id);
          documentationSections++;
        }
      }
    }

    // Find affected processes -- batched queries instead of N+1
    const affectedProcesses = new Map<string, any>();
    if (changedSymbols.size > 0) {
      const processQuery = `
          MATCH (n)-[r:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p:Process)
          WHERE n.id IN $ids
          RETURN n.id AS nodeId, p.id AS pid, p.heuristicLabel AS label,
                 p.processType AS processType, p.stepCount AS stepCount, r.step AS step
        `;
      // Chunked, like every other caller-sized id list: this one is bound (not
      // spliced), but a bound list is still materialised per query — a repo-wide
      // diff measured 1,238 MB at 100k ids and 4,002 MB at 500k (#2915). The
      // merge below is a Map upsert keyed by process id, so a process reached
      // from two chunks simply accumulates its steps.
      // `LBUG_ID_PROBE_BATCH_SIZE`, not the hunk query's size: this is a pure
      // `id IN $ids` probe with no scan to amortise, so it wants a batch an
      // order of magnitude larger — 20k ids measured 617ms at 100 against 266ms
      // at 1,000. The contrast is documented on both constants.
      const processBatches = await mapConcurrent(
        chunk(Array.from(changedSymbols.keys()), LBUG_ID_PROBE_BATCH_SIZE),
        (ids) => executeParameterized(repo.lbugPath, processQuery, { ids }),
        { onError: (error) => logQueryError('detect-changes:process-lookup', error) },
      );
      // Same reasoning as the symbol query above: a failed chunk drops processes
      // from the result, so it is `partial` — not the clean "nothing to worry
      // about" it would otherwise look like.
      if (processBatches.includes(undefined)) queryDegraded = true;
      // Read by alias only. The rows are `getAll()` records (`pool-adapter.ts`),
      // so the `proc.label || proc[2]` positional fallbacks this loop used to
      // carry could never fire — and where a column IS legitimately falsy they
      // turned it into `undefined`: an empty heuristicLabel or a step numbered
      // 0 lost its own value. Same reason `graph-queries.ts` moved these
      // defaults from `||` to `??`; here there is nothing left to default to.
      for (const procs of processBatches) {
        for (const proc of (procs ?? []) as ProcessRow[]) {
          const pid = proc.pid;
          if (!affectedProcesses.has(pid)) {
            affectedProcesses.set(pid, {
              id: pid,
              name: proc.label,
              process_type: proc.processType,
              step_count: proc.stepCount,
              changed_steps: [],
            });
          }
          affectedProcesses.get(pid)!.changed_steps.push({
            symbol: changedSymbols.get(proc.nodeId)?.name ?? proc.nodeId,
            step: proc.step,
          });
        }
      }
    }

    let routeConsumers: ChangedRouteConsumer[] = [];
    let consumersTruncated = false;
    try {
      const ids = [...changedSymbols.values()]
        .filter((symbol) => ['Function', 'Method', 'Constructor'].includes(symbol.type))
        .map((symbol) => symbol.id);
      const result = await changedRouteConsumers(
        repo.lbugPath,
        ids,
        (batch) => this.fetchRequestFunctionCallers(repo.lbugPath, batch),
        DETECT_CHANGES_MAX_LISTED_SYMBOLS,
      );
      routeConsumers = result.consumers;
      consumersTruncated = result.truncated;
    } catch (error) {
      queryDegraded = true;
      logQueryError('detect-changes:route-consumers', error);
    }
    const processCount = affectedProcesses.size;
    const processRisk =
      processCount > 15
        ? 'critical'
        : processCount > 5
          ? 'high'
          : processCount > 0
            ? 'medium'
            : 'low';
    let risk = processRisk;
    if (brokenCalls.length) {
      // An observed incompatible call proves at least high risk even when
      // a new caller was discovered in an as-yet unindexed file.
      if (processRisk !== 'critical') risk = 'high';
    } else if (
      queryDegraded ||
      untracked.failed ||
      (keywordCheck?.complete === false && processCount <= 5)
    ) {
      risk = 'unknown';
    }

    // A repo-wide diff can touch thousands of symbols, and the whole array goes
    // into one MCP payload (the CLI slices with --limit; an MCP client has no
    // such control). Cap the LISTING, never the counts: `changed_count` stays
    // the total this run observed (a lower bound when `partial`), so the risk
    // level, the CLI's "... and N more" line and any client comparing the two
    // still see that number rather than 1000. `truncated` is the key
    // `explain`/`pdg_query`/`trace` already use for a capped window. The map was
    // filled in sorted order, so WHICH 1000 are listed is stable across runs.
    const listedSymbols = Array.from(changedSymbols.values()).slice(
      0,
      DETECT_CHANGES_MAX_LISTED_SYMBOLS,
    );

    return {
      summary: {
        changed_count: changedSymbols.size,
        affected_count: processCount,
        // Distinct paths, not `fileDiffs.length`: one path can appear twice in
        // the PARSED diff and must not count twice. Not from a rename — real git
        // reports rename+edit as a single `+++ b/` header (checked against
        // rename+edit, typechange and conflicted trees). The shape that does it
        // is a file whose own content contains a line starting `++ b/`: under
        // `-U0` that added line renders as `+++ b/…`, and `parseDiffHunks`
        // (`git.ts`, matching on `'+++ b/'`) opens a second entry for the same
        // path. A repo that tracks `.patch` fixtures hits this.
        changed_files: new Set(fileDiffs.map((fileDiff) => fileDiff.filePath)).size,
        risk_level: risk,
        ...(docsOnly && { documentation_basis: 'indexed_headings' }),
        ...(documentationSections > 0 && { documentation_sections: documentationSections }),
        ...(brokenCalls.length > 0 && { incompatible_call_count: brokenCalls.length }),
        ...(keywordCheck && { incompatible_calls_checked: keywordCheck.complete }),
      },
      changed_symbols: listedSymbols,
      ...(keywordCheck?.skipped.length && {
        incompatible_call_skips: keywordCheck.skipped.slice(0, DETECT_CHANGES_MAX_LISTED_SYMBOLS),
      }),
      ...(brokenCalls.length > 0 && {
        incompatible_calls: brokenCalls.slice(0, DETECT_CHANGES_MAX_LISTED_SYMBOLS),
      }),
      affected_processes: Array.from(affectedProcesses.values()),
      process_coverage,
      ...(routeConsumers.length && { affected_route_consumers: routeConsumers }),
      ...(unmappedFiles.length > 0 && { unmapped_files: unmappedFiles }),
      ...(untracked.sources?.length && {
        omitted_untracked_sources: untracked.sources,
        omitted_untracked_sources_count: untracked.total,
      }),
      ...(untracked.failed && { untracked_probe_failed: true }),
      // Failed queries or unmapped source files leave counts/risk incomplete;
      // the safety gate must not treat that as a clean result (#2283).
      ...((queryDegraded || keywordCheck?.complete === false || untracked.failed) && {
        partial: true,
      }),
      ...((listedSymbols.length < changedSymbols.size ||
        consumersTruncated ||
        brokenCalls.length > DETECT_CHANGES_MAX_LISTED_SYMBOLS ||
        (keywordCheck?.skipped.length ?? 0) > DETECT_CHANGES_MAX_LISTED_SYMBOLS) && {
        truncated: true,
      }),
    };
  }

  /** Resolve graph identity and indexed scope through GitNexus's semantic layer. */
  private async rename(
    repo: RepoHandle,
    params: {
      symbol_name?: string;
      symbol_uid?: string;
      new_name: string;
      file_path?: string;
      dry_run?: boolean;
      plan_token?: string;
    },
  ): Promise<any> {
    await this.ensureInitialized(repo);
    if (params.dry_run === false && (typeof params.plan_token !== 'string' || !params.plan_token)) {
      return blockedRenameResult(
        {
          uid: params.symbol_uid,
          name: params.symbol_name ?? '',
          filePath: params.file_path ?? '',
          startLine: 0,
        },
        params.new_name,
        new RenameFailure(
          'plan_required',
          'Apply requires plan_token from a successful rename preview. Preview and review the exact edits first.',
        ),
      );
    }
    if (!params.symbol_name && !params.symbol_uid) {
      return { error: 'Either symbol_name or symbol_uid is required.' };
    }
    const lookupResult = await this.context(repo, {
      name: params.symbol_name,
      uid: params.symbol_uid,
      file_path: params.file_path,
    });
    if (lookupResult.status === 'ambiguous' || lookupResult.error) return lookupResult;
    const unavailable = await this.fullSourceUnavailable(repo);
    if (unavailable) return unavailable;
    // Read the indexed file and declaration inventory, without context()'s
    // ranked/truncated incoming edges. Current sources rebuild semantic scopes;
    // a graph edge alone never authorizes a textual replacement.
    // BasicBlock (the --pdg statement substrate) also carries filePath but is
    // never a rename declaration: it would load one row per CFG block into every
    // fresh scope-resolution graph. Excluded by exact label rather than allow-listing
    // the consumed labels, so a definition label added later still reaches the
    // planner. labels(n) is the node's single label as a string on LadybugDB
    // (labels(n)[0] is unreliable); it also tolerates an index with no BasicBlock table.
    // An extensionless File also carries the start of its indexed text, which
    // classifies it if it cannot be read at rename time (#2707), with the time
    // analyze began reading file contents: NaN, and so refused, if unrecorded.
    const contentReadAfter = Date.parse(
      (await this.readToolMetadata(repo))?.fileContentReadAfter ?? '',
    );
    const rows = await executeQuery(
      repo.lbugPath,
      `MATCH (n) WHERE n.filePath IS NOT NULL AND n.filePath <> ''
         AND labels(n) <> 'BasicBlock'
       RETURN n.id AS id, n.name AS name, n.filePath AS filePath,
              n.startLine AS startLine, n.endLine AS endLine,
              n.isExported AS isExported,
              CASE WHEN n.id STARTS WITH 'File:' AND NOT n.name CONTAINS '.'
                THEN substring(n.content, 1, ${SHEBANG_HEAD_BYTES}) END AS indexedHead`,
    );
    const graphNodes: GraphNode[] = rows.map((row: any) => ({
      id: row.id,
      // Node IDs carry the actual label; labels(n)[0] is unreliable on LadybugDB.
      label: row.id.split(':')[0] as NodeLabel,
      properties: {
        name: row.name,
        filePath: row.filePath,
        startLine: row.startLine ?? undefined,
        endLine: row.endLine ?? undefined,
        // The indexed export verdict, read by providers whose refinement lives outside the
        // indexed sources (R rename's second privacy check). Absent on tables without the column.
        ...(typeof row.isExported === 'boolean' ? { isExported: row.isExported } : {}),
        ...(typeof row.indexedHead === 'string'
          ? { indexedHead: row.indexedHead, indexedAtMs: contentReadAfter }
          : {}),
      },
    }));
    const referenceRows = await executeParameterized(
      repo.lbugPath,
      `MATCH (source)-[r:CodeRelation]->(target {id: $uid})
       WHERE r.type IN ['CALLS', 'USES', 'ACCESSES', 'EXTENDS', 'IMPLEMENTS']
       RETURN DISTINCT source.filePath AS filePath`,
      { uid: lookupResult.symbol.uid },
    );
    return renameSymbol(
      repo.repoPath,
      lookupResult.symbol,
      params,
      graphNodes,
      referenceRows
        .map((row: any) => row.filePath)
        .filter((file: unknown): file is string => typeof file === 'string' && file.length > 0),
    );
  }

  private async trace(repo: RepoHandle, params: TraceParams): Promise<any> {
    try {
      return traceWithDisplayLines(await this._traceImpl(repo, params));
    } catch (err: any) {
      return {
        status: 'error',
        error: (err instanceof Error ? err.message : String(err)) || 'Trace analysis failed',
        from: { name: params.from },
        to: { name: params.to },
        suggestion:
          'The graph query failed — try gitnexus context <symbol> to see connections, ' +
          'or check if an interface bridges them.',
        ...(isWalCorruptionError(err) ? { recoverySuggestion: WAL_RECOVERY_SUGGESTION } : {}),
      };
    }
  }

  private async _traceImpl(repo: RepoHandle, params: TraceParams): Promise<any> {
    await this.ensureInitialized(repo);

    // resolveSymbolCandidates feeds `from`/`to` into string operations
    // (e.g. name.includes), so a non-string param would surface a low-level
    // "x.includes is not a function". Reject it with a clear message instead.
    const isStringOrAbsent = (v: unknown): boolean => v === undefined || typeof v === 'string';
    if (
      !isStringOrAbsent(params.from) ||
      !isStringOrAbsent(params.to) ||
      !isStringOrAbsent(params.from_uid) ||
      !isStringOrAbsent(params.to_uid)
    ) {
      return {
        status: 'error',
        error: "'from', 'to', and their *_uid variants must be strings.",
        suggestion: 'Pass symbol names or UIDs as strings, e.g. trace from="A" to="B".',
      };
    }

    // A single-repo trace needs a target. Omitting `to` is the destination-trace
    // shorthand, but that only exists for a cross-repo @group trace — reject a
    // to-less single-repo call with an actionable error rather than the opaque
    // "Target symbol 'undefined' not found".
    const hasTo =
      (typeof params.to === 'string' && params.to.trim() !== '') ||
      (typeof params.to_uid === 'string' && params.to_uid.trim() !== '');
    if (!hasTo) {
      return {
        status: 'error',
        error: 'trace requires `to` (or `to_uid`) for a single-repo trace.',
        suggestion:
          'Pass a target symbol, or use repo:"@<group>" and omit `to` to trace `from` to its HTTP destination.',
      };
    }

    const fromOutcome = await this.resolveSymbolCandidates(
      repo,
      { uid: params.from_uid, name: params.from },
      { file_path: params.from_file },
    );

    if (fromOutcome.kind === 'not_found') {
      return {
        status: 'not_found',
        error: `Source symbol '${nonBlankUid(params.from_uid) ?? params.from}' not found.`,
        suggestion: 'Check the symbol name or use --from-uid for zero-ambiguity.',
      };
    }
    if (fromOutcome.kind === 'ambiguous') {
      const { atLeast, showing, fields } = ambiguityReport(
        fromOutcome,
        fromOutcome.candidates.length,
      );
      return {
        status: 'ambiguous',
        role: 'from',
        message: `Found ${atLeast}${fromOutcome.total} symbols matching '${params.from}'${showing}. Disambiguate with --from-uid.`,
        ...fields,
        candidates: fromOutcome.candidates.map((c) => ({ ...c, type: shownKind(c) })),
      };
    }

    const toOutcome = await this.resolveSymbolCandidates(
      repo,
      { uid: params.to_uid, name: params.to },
      { file_path: params.to_file },
    );

    if (toOutcome.kind === 'not_found') {
      return {
        status: 'not_found',
        error: `Target symbol '${nonBlankUid(params.to_uid) ?? params.to}' not found.`,
        suggestion: 'Check the symbol name or use --to-uid for zero-ambiguity.',
      };
    }
    if (toOutcome.kind === 'ambiguous') {
      const { atLeast, showing, fields } = ambiguityReport(toOutcome, toOutcome.candidates.length);
      return {
        status: 'ambiguous',
        role: 'to',
        message: `Found ${atLeast}${toOutcome.total} symbols matching '${params.to}'${showing}. Disambiguate with --to-uid.`,
        ...fields,
        candidates: toOutcome.candidates.map((c) => ({ ...c, type: shownKind(c) })),
      };
    }

    const fromSym = fromOutcome.symbol;
    const toSym = toOutcome.symbol;

    if (fromSym.id === toSym.id) {
      return {
        status: 'ok',
        from: { name: fromSym.name, filePath: fromSym.filePath, startLine: fromSym.startLine },
        to: { name: toSym.name, filePath: toSym.filePath, startLine: toSym.startLine },
        hopCount: 0,
        hops: [{ name: fromSym.name, filePath: fromSym.filePath, startLine: fromSym.startLine }],
        edges: [],
      };
    }

    // Sanitize maxDepth at the real boundary: the MCP inputSchema's
    // minimum/maximum is advisory only (callTool is reachable directly), so a
    // caller can pass 0, a negative, NaN, or a non-integer. `??` does NOT
    // recover 0/NaN, and Math.min has no lower bound — left unguarded, any of
    // those makes the BFS loop run zero iterations and return a false no_path.
    const DEFAULT_TRACE_DEPTH = 10;
    const MAX_TRACE_DEPTH = 30;
    const requestedDepth =
      Number.isInteger(params.maxDepth) && (params.maxDepth as number) > 0
        ? (params.maxDepth as number)
        : DEFAULT_TRACE_DEPTH;
    const maxDepth = Math.min(requestedDepth, MAX_TRACE_DEPTH);
    const includeTests = params.includeTests ?? false;
    // Traversal vocabulary: CALLS for actual calls, HAS_METHOD so a class-rooted
    // trace can descend into its methods. Not "calls only" — per-hop edge type is
    // surfaced in edges[] so containment hops stay distinguishable.
    const TRAVERSAL_EDGE_TYPES = ['CALLS', 'HAS_METHOD'];

    // Bound the traversal so a high-fanout hub (a logger/util reached by many
    // symbols) can't materialize an unbounded frontier. Per-level rows are
    // capped and the total visited set is capped; either cap sets `truncated`
    // so a resulting no_path is never reported as if the graph was exhausted.
    const PER_NODE_FANOUT_CAP = 200;
    const ABS_ROW_CAP = 5000;
    const MAX_VISITED = 50000;
    let truncated = false;

    const visited = new Set<string>([fromSym.id]);
    let frontier = [fromSym.id];
    const parent = new Map<
      string,
      {
        from: string;
        name: string;
        filePath: string;
        startLine: number;
        edgeType: string;
        confidence: number;
      }
    >();

    let found = false;
    // The last node discovered at the deepest reached level — surfaced as
    // `furthest` in the no_path response to hint where the chain breaks.
    let lastReached: {
      name: string;
      filePath: string;
      startLine: number;
    } | null = null;
    let reachedDepth = 0;

    for (let depth = 1; depth <= maxDepth && frontier.length > 0 && !found; depth++) {
      const nextFrontier: string[] = [];
      // LadybugDB/Kuzu does not support a parameterized LIMIT, so the cap is
      // interpolated (it is a derived integer, not user input).
      //
      // The ORDER BY below is required for two separate reasons (#2787). When a
      // level overflows `rowCap`, an unordered LIMIT decided WHICH neighbours
      // survived per process — so the same trace(from, to) could return a path
      // on one run and `no_path` on the next. And even with no truncation, the
      // `parent` map below is first-writer-wins, so among several equal-length
      // shortest paths the reported hops/edges (and `lastReached`) followed raw
      // row order.
      const rowCap = Math.min(frontier.length * PER_NODE_FANOUT_CAP, ABS_ROW_CAP);

      const rows = await executeParameterized(
        repo.lbugPath,
        `MATCH (n)-[r:CodeRelation]->(m)
         WHERE n.id IN $frontierIds AND r.type IN $edgeTypes
         RETURN n.id AS sourceId, m.id AS id, m.name AS name, labels(m) AS type,
                m.filePath AS filePath, m.startLine AS startLine,
                r.type AS edgeType, r.confidence AS confidence
         ORDER BY sourceId, id, edgeType
         LIMIT ${rowCap}`,
        { frontierIds: frontier, edgeTypes: TRAVERSAL_EDGE_TYPES },
      );

      // A clipped level may have dropped a node that lies on the only shortest
      // path, so any subsequent no_path is not authoritative.
      if (rows.length >= rowCap) truncated = true;

      for (const row of rows) {
        // Decode once. The `?? row[N]` fallback handles LadybugDB tuple-mode
        // returns; the positional indices mirror the RETURN column order above.
        const nodeId = (row.id ?? row[1]) as string;
        const sourceId = (row.sourceId ?? row[0]) as string;
        const name = (row.name ?? row[2]) as string;
        const filePath = (row.filePath ?? row[4]) as string;
        const startLine = (row.startLine ?? row[5]) as number;
        const edgeType = (row.edgeType ?? row[6]) as string;
        const storedConfidence = row.confidence ?? row[7];
        const confidence =
          typeof storedConfidence === 'number' && storedConfidence > 0
            ? storedConfidence
            : confidenceForRelType(edgeType);

        // Match the explicitly-requested target before the test-file filter.
        // resolveSymbolCandidates does not exclude test-file symbols, so a
        // target (or a required hop) that lives in a test file would otherwise
        // be dropped by the includeTests guard below and produce a false
        // no_path even when a direct edge exists.
        if (nodeId === toSym.id) {
          parent.set(nodeId, { from: sourceId, name, filePath, startLine, edgeType, confidence });
          found = true;
          break;
        }

        // Skip non-target nodes that live in test files unless includeTests.
        if (!includeTests && isTestFilePath(filePath)) continue;

        if (!visited.has(nodeId)) {
          visited.add(nodeId);
          parent.set(nodeId, { from: sourceId, name, filePath, startLine, edgeType, confidence });
          nextFrontier.push(nodeId);
          lastReached = { name, filePath, startLine };
          reachedDepth = depth;
        }
      }

      frontier = nextFrontier;
      if (visited.size >= MAX_VISITED) {
        truncated = true;
        break;
      }
    }

    if (found) {
      const path: Array<{ name: string; filePath: string; startLine: number }> = [];
      const edges: Array<{ relType: string; confidence: number }> = [];
      let current = toSym.id;

      while (current !== fromSym.id) {
        const info = parent.get(current)!;
        path.unshift({ name: info.name, filePath: info.filePath, startLine: info.startLine });
        edges.unshift({ relType: info.edgeType, confidence: info.confidence });
        current = info.from;
      }
      path.unshift({
        name: fromSym.name,
        filePath: fromSym.filePath,
        startLine: fromSym.startLine,
      });

      return {
        status: 'ok',
        from: { name: fromSym.name, filePath: fromSym.filePath, startLine: fromSym.startLine },
        to: { name: toSym.name, filePath: toSym.filePath, startLine: toSym.startLine },
        hopCount: edges.length,
        hops: path,
        edges,
      };
    }

    const depthLimited = frontier.length > 0 && reachedDepth === maxDepth;
    let suggestion: string;
    if (truncated) {
      suggestion =
        'Search was truncated at a traversal cap before exhausting the graph — a path ' +
        'may still exist. Narrow the search (a lower --depth, or trace from a more ' +
        'specific symbol), or use gitnexus context <symbol> to inspect connections.';
    } else if (depthLimited) {
      suggestion =
        `No path found within the depth limit of ${maxDepth}. Longer paths were not searched. ` +
        'Use gitnexus context on the furthest symbol to inspect its connections.';
    } else {
      suggestion =
        'No directed path found. The call chain likely breaks at dynamic dispatch, ' +
        'reflection, or an external API boundary. Try gitnexus context <symbol> to see ' +
        "both symbols' connections, or check if an interface/abstraction bridges them.";
    }

    return {
      status: 'no_path',
      from: { name: fromSym.name, filePath: fromSym.filePath, startLine: fromSym.startLine },
      to: { name: toSym.name, filePath: toSym.filePath, startLine: toSym.startLine },
      furthest: lastReached ? { ...lastReached, depth: reachedDepth } : null,
      ...(truncated || depthLimited ? { truncated: true } : {}),
      suggestion,
    };
  }

  private async impact(repo: RepoHandle, params: ImpactParams): Promise<any> {
    try {
      const result = await this._impactImpl(repo, params);
      if (!result.error) assertResponseIdentities(result);
      return result;
    } catch (err: any) {
      // Return structured error instead of crashing (#321)
      const message =
        (err instanceof Error ? err.message : String(err)) || 'Impact analysis failed';
      const recoverySuggestion =
        err instanceof SymbolIdentityError
          ? SYMBOL_IDENTITY_RECOVERY_SUGGESTION
          : isWalCorruptionError(err)
            ? WAL_RECOVERY_SUGGESTION
            : undefined;
      const suggestion =
        err instanceof SymbolIdentityError
          ? SYMBOL_IDENTITY_RECOVERY_SUGGESTION
          : 'The graph query failed — try gitnexus context <symbol> as a fallback';
      if (params.mode === 'pdg') {
        // Symbol resolution never reached the catch with a resolved symbol (the
        // throw can originate before/within resolution), so the envelope carries
        // the partial-but-typed target — typed as PdgImpactTarget so the partial
        // is type-checked, not an inline literal in a Promise<any> hole.
        const target: PdgImpactTarget = { name: params.target };
        const pdgErr: PdgImpactErrorResult = makePdgImpactErrorResult({
          mode: 'pdg',
          error: message,
          target,
          direction: params.direction,
          suggestion,
          recoverySuggestion,
          undetermined: true,
        });
        return pdgErr;
      }
      return {
        error: message,
        target: { name: params.target },
        direction: params.direction,
        impactedCount: null,
        risk: 'UNKNOWN',
        suggestion,
        ...(recoverySuggestion ? { recoverySuggestion } : {}),
      };
    }
  }

  private async _impactImpl(repo: RepoHandle, params: ImpactParams): Promise<any> {
    await this.ensureInitialized(repo);

    const { target } = params;

    // ── Dispatch order (KTD5) ──────────────────────────────────────────
    // (1) Validate `mode`. Absent/'callgraph' → unchanged path; 'pdg' → the
    // intra-procedural PDG engine; anything else → hard error.
    // This MUST come before resolveSymbolCandidates so the ambiguous branch can
    // fork on the validated mode and never run the callgraph fan-out under pdg.
    const modeResult = validateImpactMode(params.mode);
    if ('error' in modeResult) {
      return {
        error: modeResult.error,
        target: { name: target },
        direction: params.direction,
        impactedCount: 0,
        risk: 'UNKNOWN',
      };
    }
    const mode = modeResult.mode;
    // A typo'd direction must not quietly run a partial walk (see
    // validateImpactDirection): fail before any traversal, like mode.
    const directionResult = validateImpactDirection(params.direction);
    if ('error' in directionResult) {
      return {
        error: directionResult.error,
        target: { name: target },
        direction: params.direction,
        impactedCount: 0,
        risk: 'UNKNOWN',
      };
    }
    const direction = directionResult.direction;

    // #2279: some MCP client/agent adapters serialize an *omitted* optional
    // numeric field as `0` rather than dropping it, so callgraph calls arrive
    // carrying a spurious `line: 0`. `line` is meaningless on the callgraph path
    // (the symbol→symbol BFS has no statement notion), so treat a literal `0`
    // there as omitted and let the normal traversal run. The coercion is
    // deliberately narrow — only the literal `0`, only when mode !== 'pdg':
    // a genuine positive `line` on callgraph still errors (real mode mistake),
    // negative/fractional values still error, and pdg mode is untouched (the
    // normalization is an identity there, so `line: 0` is still rejected below —
    // there is no 1-based source line `0` to anchor on).
    const effectiveLine = mode !== 'pdg' && params.line === 0 ? undefined : params.line;

    // `line` is a PDG-only statement anchor. Reject it on the callgraph path
    // rather than silently ignore (the symbol→symbol BFS has no statement notion).
    if (effectiveLine !== undefined && mode !== 'pdg') {
      return {
        error: `Parameter 'line' is only supported with mode:'pdg' (it anchors the dependence slice on a statement). Remove it or set mode:'pdg'.`,
        target: { name: params.target },
        direction: params.direction,
        impactedCount: 0,
        risk: 'UNKNOWN',
      };
    }
    // A provided `line` must be a positive integer.
    if (
      effectiveLine !== undefined &&
      (!Number.isInteger(effectiveLine) || (effectiveLine as number) < 1)
    ) {
      // Line param fails validation before target resolution → partial-but-typed
      // target on the pdg path (typed PdgImpactTarget, not an inline literal).
      const badLineTarget: PdgImpactTarget = { name: params.target };
      return mode === 'pdg'
        ? makePdgImpactErrorResult({
            mode: 'pdg',
            error: `Parameter 'line' must be a positive integer (1-based source line), got ${JSON.stringify(params.line)}.`,
            target: badLineTarget,
            direction: params.direction,
          })
        : {
            error: `Parameter 'line' must be a positive integer (1-based source line), got ${JSON.stringify(params.line)}.`,
            target: { name: params.target },
            direction: params.direction,
            impactedCount: 0,
            risk: 'UNKNOWN',
          };
    }

    if (mode === 'pdg') {
      // PDG mode is now unified inside a single repo: it combines the local
      // CDG/RD statement slice with the same inter-symbol reach used for the
      // option-driven comparison path. Cross-repo fan-out remains a callgraph
      // feature, so crossDepth is still a loud error rather than a silent ignore.
      const incompatible: string[] = [];
      if (params.crossDepth !== undefined) incompatible.push('crossDepth');
      if (incompatible.length > 0) {
        // crossDepth is rejected before target resolution → partial-but-typed
        // target (typed PdgImpactTarget).
        const crossDepthTarget: PdgImpactTarget = { name: target };
        const pdgErr: PdgImpactErrorResult = makePdgImpactErrorResult({
          mode: 'pdg',
          error:
            `Parameter(s) ${incompatible.join(', ')} are not supported with mode:'pdg' ` +
            `(single-repo PDG impact). Remove them or use mode:'callgraph' for cross-repo fan-out.`,
          target: crossDepthTarget,
          direction,
          undetermined: true,
        });
        return pdgErr;
      }
    }

    const maxDepth = params.maxDepth || 3;
    const { relationTypes, hasExplicitRelationTypes } = selectRelationTypes(
      params.relationTypes,
      IMPACT_RELATION_TYPES,
    );
    const includeTests = params.includeTests ?? false;
    const minConfidence = params.minConfidence ?? 0;

    // Resolve target via the shared symbol resolver. When the caller passes
    // target_uid we skip the name lookup entirely (zero-ambiguity). Otherwise
    // we rank candidates (#470) and either proceed with a confident single
    // match, or return a structured ambiguous response instead of silently
    // picking the wrong symbol.
    //
    // The resolver preserves the #480 Class/Constructor preference heuristic:
    // when a Class and its Constructor share name + filePath, the Class is
    // selected silently.
    const outcome = await this.resolveSymbolCandidates(
      repo,
      { uid: params.target_uid, name: target },
      { file_path: params.file_path, kind: params.kind },
    );

    if (outcome.kind === 'not_found') {
      const missing = nonBlankUid(params.target_uid) ?? target;
      // not_found = no resolved symbol, so the envelope keeps the partial-but-
      // typed target (typed PdgImpactTarget — there is no id/type/filePath yet).
      const notFoundTarget: PdgImpactTarget = { name: target };
      return mode === 'pdg'
        ? makePdgImpactErrorResult({
            mode: 'pdg',
            error: `Target '${missing}' not found`,
            target: notFoundTarget,
            direction,
            undetermined: true,
          })
        : {
            error: `Target '${missing}' not found`,
            target: { name: target },
            direction,
            // #3074 follow-up: do not ship a normal-shaped 0/UNKNOWN blast radius
            // alongside the error — it reads as a real "nothing depends on this"
            // answer. Null marks UNDETERMINED (same as the ambiguous path) so a
            // consumer testing `impactedCount === 0` cannot misread a miss as safe.
            impactedCount: null,
            risk: 'UNKNOWN',
          };
    }

    if (outcome.kind === 'ambiguous') {
      // Shared truncation cap for the ambiguous candidate list — both the pdg
      // branch (shows candidates) and the callgraph branch (probes candidates)
      // bound to this many.
      const AMBIGUOUS_MAX_CANDIDATES = 6;
      // KTD5 ambiguous trap — under mode:'pdg' we MUST NOT fall into the
      // callgraph fan-out below: it runs `_runImpactBFS` per candidate, which
      // would silently execute the call-graph engine under a `pdg` call (the
      // exact silent fallback KTD5 forbids). For U1 the pdg ambiguous path
      // returns the candidate list WITHOUT any callgraph probe; the full pdg
      // ambiguous handling (per-candidate PDG summaries / ranking) lands in U4.
      if (mode === 'pdg') {
        const shown = outcome.candidates.slice(0, AMBIGUOUS_MAX_CANDIDATES);
        const { atLeast, showing, fields } = ambiguityReport(outcome, shown.length, true);
        return {
          status: 'ambiguous',
          mode,
          message:
            `Found ${atLeast}${outcome.total} symbols matching '${target}'` +
            showing +
            `. Disambiguate with target_uid (or file_path/kind) for a single ` +
            `authoritative PDG result.`,
          target: { name: target },
          direction,
          ...fields,
          // No single resolved symbol → the blast radius is UNDETERMINED, not
          // zero. `null` (not 0) because no callgraph fan-out runs on this path,
          // so there is not even a `maxImpactedCount` to correct a numeric zero
          // against — it would be indistinguishable from a genuine "nothing
          // depends on this" (#2687).
          impactedCount: null,
          risk: 'UNKNOWN',
          candidates: shown.map((c) => ({
            uid: c.id,
            name: c.name,
            kind: shownKind(c),
            filePath: c.filePath,
            line: toDisplayLine(c.startLine),
            score: Number(c.score.toFixed(2)),
          })),
        };
      }

      // #2129 — a bare name that collides with several symbols must NOT report a
      // bare `impactedCount: 0`. The real blast radius lives under whichever
      // candidate the caller meant; a flat zero here is precisely the silent
      // under-report the "run impact before editing" workflow exists to prevent
      // (the dropped caller calls a *different* same-name node, so it never shows
      // up against the one the resolver happened to pick). Run a bounded,
      // summary-only BFS per candidate so each one's true count + risk is
      // visible, and surface the maximum at the top level so the headline can
      // never read as "safe to refactor". Candidates arrive sorted by score.
      const probed = outcome.candidates.slice(0, AMBIGUOUS_MAX_CANDIDATES);
      // `partialProbe` is intentionally a SECOND incompleteness flag, distinct
      // from the traversal-interrupted `partial` flag used elsewhere: it means
      // one or more per-candidate probes threw, so maxRisk / maxImpactedCount
      // are lower bounds over the probes that succeeded (a failed candidate must
      // not be masked by a benign sibling success).
      let probeFailed = false;
      const candidateSummaries = await Promise.all(
        probed.map(async (c) => {
          const cType = c.type || '';
          const cRelTypes =
            (cType === 'Class' || cType === 'Interface') &&
            !hasExplicitRelationTypes &&
            !relationTypes.includes('ACCESSES')
              ? [...relationTypes, 'ACCESSES']
              : relationTypes;
          // #1858/#2129 review F8 — name the shape the probe summary is read
          // through (`_runImpactBFS` returns `Promise<any>`, so this is the
          // narrowing cast) so a future rename of those fields fails tsc instead
          // of silently zeroing candidate counts.
          let summary: {
            impactedCount: number;
            risk: string;
            riskSharedAxes?: string;
            riskScale?: ImpactRiskResult['riskScale'];
            riskNote?: string;
            summary?: { direct: number };
          } | null = null;
          // Tracks THIS candidate's probe. The outer `probeFailed` is a
          // fan-out-wide flag, and `UNKNOWN` now has two causes — a probe that
          // threw, and a walk that resolved and found no callers — so the two
          // must not be told apart by the enum alone.
          let candidateProbeFailed = false;
          try {
            summary = await this._runImpactBFS(
              repo,
              { id: c.id, name: c.name, filePath: c.filePath },
              cType,
              direction,
              {
                maxDepth,
                relationTypes: cRelTypes,
                includeTests,
                minConfidence,
                summaryOnly: true,
                skipEpistemic: true,
                skipEnrichment: true,
                hasExplicitRelationTypes,
              },
            );
          } catch (e) {
            probeFailed = true;
            candidateProbeFailed = true;
            rethrowSymbolIdentityError(e);
            logQueryError('impact:ambiguous-candidate', e);
          }
          return {
            uid: c.id,
            name: c.name,
            kind: shownKind(c),
            filePath: c.filePath,
            line: toDisplayLine(c.startLine),
            score: Number(c.score.toFixed(2)),
            impactedCount: summary?.impactedCount ?? 0,
            risk: summary?.risk ?? 'UNKNOWN',
            ...(summary?.riskSharedAxes !== undefined
              ? { riskSharedAxes: summary.riskSharedAxes }
              : {}),
            ...(summary?.riskScale !== undefined ? { riskScale: summary.riskScale } : {}),
            direct: summary?.summary?.direct ?? 0,
            ...(summary?.riskNote !== undefined ? { riskNote: summary.riskNote } : {}),
            // Carry the explanation with the verdict. The single-symbol path
            // pairs a zero-caller `UNKNOWN` with a `riskNote` telling the reader
            // to confirm with a text search; this shape dropped it, so the same
            // enum arrived here bare — losing the entire point of the change on
            // the path where a name is ambiguous.

            // `UNKNOWN` used to mean exactly one thing on this path: the probe
            // threw. The zero-caller branch gives it a second meaning, so an
            // all-UNKNOWN fan-out is no longer distinguishable from a broken one
            // without this flag.
            ...(candidateProbeFailed ? { probeFailed: true } : {}),
          };
        }),
      );

      // Rank by blast radius so the most-impactful interpretation is first, and
      // hoist the maximum count/risk to the top level so the response cannot be
      // misread as "no impact".
      candidateSummaries.sort((a, b) => b.impactedCount - a.impactedCount);
      const maxImpactedCount = candidateSummaries.reduce((m, c) => Math.max(m, c.impactedCount), 0);
      const RISK_ORDER = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
      // If NO candidate produced a real risk, the worst risk is genuinely
      // unknown, not LOW. Reporting LOW here would re-introduce the false-safe
      // signal. Only fall to the LOW seed when at least one candidate produced
      // a real risk.
      //
      // Note the two ways this set can be all-UNKNOWN, which is why candidates
      // now carry `probeFailed`: every probe THREW (pool exhaustion under the
      // fan-out — nothing was measured), or every walk RESOLVED and found no
      // callers (measured, and the honest answer). Both are correctly UNKNOWN
      // here; the flag is what lets a reader tell a broken fan-out from a
      // genuinely caller-less one.
      const anyKnownRisk = candidateSummaries.some((c) => RISK_ORDER.includes(c.risk));
      // The highest risk among candidates that actually RESOLVED. Kept as its
      // own value rather than being folded into `maxRisk`, so narrowing the
      // aggregate below does not throw away what was measured.
      const knownMaxRisk = anyKnownRisk
        ? candidateSummaries.reduce(
            (worst, c) => (RISK_ORDER.indexOf(c.risk) > RISK_ORDER.indexOf(worst) ? c.risk : worst),
            'LOW',
          )
        : 'UNKNOWN';
      // UNKNOWN DOMINATES A MIXED SET, and that is the correction.
      //
      // The reasoning above covers the ALL-UNKNOWN case and stops there. The
      // MIXED case fell through it: `RISK_ORDER` has no `UNKNOWN` entry, so
      // `indexOf` returns -1 and an UNKNOWN candidate can never win the reduce.
      // One caller-less candidate (UNKNOWN) beside one single-caller candidate
      // (LOW) therefore reported `maxRisk: 'LOW'` — a confident floor over a
      // set containing an interpretation nobody measured, which is the exact
      // false-safe the all-UNKNOWN branch was written to prevent, one case over.
      //
      // `maxRisk` answers "how bad could this be?", and an unresolved candidate
      // could be CRITICAL. So any UNKNOWN in the set makes the aggregate
      // UNKNOWN, and `knownMaxRisk` carries the measured part alongside — the
      // reader gets "at least LOW among what resolved, and one interpretation
      // could not be walked at all", which is strictly more than either value
      // alone.
      const anyUnknownRisk = candidateSummaries.some((c) => !RISK_ORDER.includes(c.risk));
      const maxRisk = anyUnknownRisk ? 'UNKNOWN' : knownMaxRisk;
      // `candidateSummaries` is `Promise.all` over `probed`, so the two lengths
      // are the same; `probed` is the one the message and the flag agree on.
      const { atLeast, showing, fields } = ambiguityReport(outcome, probed.length, true);

      return {
        status: 'ambiguous',
        message:
          `Found ${atLeast}${outcome.total} symbols matching '${target}'` +
          showing +
          `. Blast radius differs per candidate (max ${maxImpactedCount} impacted at risk ${maxRisk}` +
          (anyUnknownRisk && anyKnownRisk
            ? `; ${knownMaxRisk} among the candidates that resolved, and at least one could not be walked`
            : '') +
          `). ` +
          `Disambiguate with target_uid (or file_path/kind) for a single authoritative result.`,
        target: { name: target },
        direction,
        // `totalCandidates` is the resolver's COUNT, not `candidates.length`:
        // that array is truncated to AMBIGUOUS_MAX_CANDIDATES and the resolver
        // window itself caps at CANDIDATE_WINDOW, so consumers (CLI formatter)
        // need the COUNT to report "N of M" honestly (#2129 review F11; the CLI
        // previously read the truncated array length, then the capped window
        // length — both undercounts).
        ...fields,
        // `impactedCount` is `null` — UNDETERMINED, not zero — and `risk` stays
        // UNKNOWN, because there is no single resolved symbol. #2129 hoisted
        // `maxImpactedCount` / `maxRisk` here so a real caller could not hide
        // behind the ambiguous zero, but the zero itself remained
        // byte-identical to a genuine "nothing depends on this": a consumer
        // testing `impactedCount === 0` still read a confident all-clear
        // without ever looking at `candidates[]`. `null` cannot be mistaken for
        // a measured zero, while `|| 0` consumers are unchanged (#2687).
        impactedCount: null,
        risk: 'UNKNOWN',
        maxImpactedCount,
        maxRisk,
        // Present only when the two differ, i.e. when something resolved AND
        // something did not. Absent on a fully-resolved set (where it would
        // duplicate `maxRisk`) and on a fully-unknown one (where there is no
        // measured part to report).
        ...(anyUnknownRisk && anyKnownRisk ? { knownMaxRisk } : {}),
        ...(probeFailed ? { partialProbe: true } : {}),
        candidates: candidateSummaries,
      };
    }

    const sym = {
      id: outcome.symbol.id,
      name: outcome.symbol.name,
      filePath: outcome.symbol.filePath,
      // Carry the resolved span so the PDG seed anchors on THIS symbol directly,
      // without re-resolving its (possibly ambiguous) name (FIX 1).
      startLine: outcome.symbol.startLine,
      endLine: outcome.symbol.endLine,
    };
    const symType = outcome.resolvedLabel || outcome.symbol.type || '';
    // The ID fallback describes the selected target without changing BFS seeding.
    const pdgTargetType = symType || shownKind(outcome.symbol);

    // (2) PDG-layer presence probe (U2, KTD7) — the four-state degradation
    // contract after target resolution, before traversal. A repo never analyzed
    // with `--pdg` (no-layer), one with only a partial layer (sub-layer-missing
    // — impact needs BOTH CDG and REACHING_DEF), or one whose meta is unreadable
    // (unknown) each returns a distinct guidance note here rather than a
    // confusing empty blast radius. Resolve first so target-known degraded
    // responses keep the same id/type/filePath envelope as successful PDG
    // responses; only `ready` falls through to traversal.
    // Hoisted so the (4) traversal branch can read `layer.hasCallSummary` (FU-C):
    // the same single meta-stamp probe serves both the degradation gate and the
    // ascent-availability note — no second probe.
    let layer: PdgLayerStatus | undefined;
    if (mode === 'pdg') {
      layer = await pdgLayerStatus({
        lbugPath: repo.lbugPath,
        loadMetaFn: () => this.readToolMetadata(repo),
        executeParameterized,
      });
      if (isPdgDegradedLayerStatus(layer)) {
        // Degradation occurs AFTER target resolution → thread the FULL typed
        // envelope ({ id, name, type, filePath }) so degraded responses keep the
        // same target shape as a successful PDG result (typed PdgImpactTarget).
        const degradedTarget: PdgImpactTarget = {
          id: sym.id,
          name: sym.name,
          type: pdgTargetType || 'Function',
          filePath: sym.filePath,
        };
        return makePdgLayerDegradedResult({
          mode,
          layer,
          target: degradedTarget,
          direction,
        });
      }
    }

    const effectiveRelationTypes =
      (symType === 'Class' || symType === 'Interface') &&
      !hasExplicitRelationTypes &&
      !relationTypes.includes('ACCESSES')
        ? [...relationTypes, 'ACCESSES']
        : relationTypes;

    // (4) single → route the resolved symbol to the engine selected by `mode`.
    if (mode === 'pdg') {
      const pdgResult = await this._runImpactPDG({
        repo,
        sym,
        symType: pdgTargetType,
        direction,
        maxDepth,
        // Use the normalized line, not raw params.line, so the gate and the
        // engine share one source of truth (#2283). Identity in pdg mode today
        // — effectiveLine === params.line when mode === 'pdg' — but this stays
        // correct if the normalization ever stops being an identity here.
        line: effectiveLine,
        limit: Number.isFinite(params.limit) ? params.limit : 100,
        // KTD2 extraction-seam discipline: hand the engine its DB dependency
        // explicitly rather than `this.`-binding it. LocalBackend owns repo
        // lifecycle; `pdg-impact.ts` owns traversal/projection.
        executeParameterized,
        // FU-C: thread the CALL_SUMMARY layer presence read above (meta stamp) so
        // the engine notes "no return-value ascent (re-index)" on a pre-FU-C (v3)
        // index. `layer.hasCallSummary` is set on every meta-readable state.
        callSummaryAvailable: layer?.hasCallSummary === true,
      });

      // Statement-precise inter-procedural reach: a first-hop callee is "proven"
      // iff it is invoked in a block of the criterion's dependence slice. The
      // slice = the seed block(s) (the changed line itself) UNION the dependent
      // reachable blocks — both carry the leaf callee names they call
      // (`BasicBlock.callees`). The seed block is included because a callee
      // invoked directly on the changed line is the most-directly-impacted one,
      // yet `reachableBlocks` excludes the seed by the seed-minus-reachable
      // convention. Upstream seeds carry no discriminating slice, so the bridge
      // falls back to preserving callgraph reach.
      // `_runImpactPDG` returns the PdgImpactResult union; only the success/empty
      // slice results carry intraReachableBlocks/seedBlocks (degraded and error
      // results do not). Narrow via the same discriminant the composer uses, then
      // read the typed string[] slices — no `as any`.
      const sliceResult = 'error' in pdgResult || 'pdgLayer' in pdgResult ? null : pdgResult;
      // FIX 6: key the "first-hop proven" set on the INTRA-procedural slice only
      // (seed ∪ intra-reachable), NOT `reachableBlocks` — which the U1 descent now
      // EXPANDS with inter-procedurally-reached callee blocks. Using the expanded
      // superset would mark transitively-reached (2+ hop) callgraph targets as
      // first-hop "proven", silently shifting the established statementPrecision
      // semantics. The interproc-reached blocks are routed into the statement
      // slice / block→symbol projection inside `_runImpactPDG` only.
      const intraReachableBlocks: string[] = sliceResult?.intraReachableBlocks ?? [];
      const seedBlocks: string[] = sliceResult?.seedBlocks ?? [];
      const sliceBlocks = [...seedBlocks, ...intraReachableBlocks];
      const sliceCalleeNames =
        direction === 'downstream' && sliceBlocks.length > 0
          ? await this.calleesOfBlocks(repo, sliceBlocks)
          : new Set<string>();
      // Resolved-id slice set (sound primary key, KTD3): unioned from the SAME
      // seed ∪ reachable block set as the names — so a callee invoked only on the
      // seeded line is still provable by id. Absent on a pre-v3 index (no
      // `calleeIds` column) → empty → the bridge falls back to the leaf-name match.
      const sliceCalleeIds =
        direction === 'downstream' && sliceBlocks.length > 0
          ? await this.calleeIdsOfBlocks(repo, sliceBlocks)
          : new Set<string>();
      // Build the bridge when EITHER the name fallback or the id key has signal —
      // an id-only index (names empty but ids present) must still seed the bridge.
      const pdgBridge: PdgBridgeOptions | undefined =
        sliceCalleeNames.size > 0 || sliceCalleeIds.size > 0
          ? { sliceCalleeNames, sliceCalleeIds }
          : undefined;

      try {
        const interproceduralResult = await this._runImpactBFS(repo, sym, symType, direction, {
          maxDepth,
          relationTypes: effectiveRelationTypes,
          includeTests,
          minConfidence,
          limit: Number.isFinite(params.limit) ? params.limit : 100,
          offset: Number.isFinite(params.offset) ? params.offset : 0,
          pdgBridge,
          hasExplicitRelationTypes,
        });
        return composeUnifiedPdgImpactResult(pdgResult, interproceduralResult);
      } catch (e) {
        rethrowSymbolIdentityError(e);
        logQueryError('impact:pdg-interprocedural-reach', e);
        return composeUnifiedPdgImpactResult(pdgResult, null, e);
      }
    }

    return this._runImpactBFS(repo, sym, symType, direction, {
      maxDepth,
      relationTypes: effectiveRelationTypes,
      includeTests,
      minConfidence,
      limit: Number.isFinite(params.limit) ? params.limit : 100,
      offset: Number.isFinite(params.offset) ? params.offset : 0,
      summaryOnly: params.summaryOnly,
      hasExplicitRelationTypes,
    });
  }

  /**
   * Union of the leaf callee names invoked across a set of dependence-slice
   * blocks (`BasicBlock.callees`, space-joined at emit). Drives statement-precise
   * inter-procedural evidence: a first-hop callee reached from the criterion is
   * "proven" (callgraph-bridge) iff its name is in this set, else unproven-bridge.
   * Empty when the slice blocks call nothing or carry no harvested callees
   * (non-TS/JS or synthetic ENTRY/EXIT blocks) — the bridge then preserves
   * callgraph reach. A query failure is logged and degrades to empty (no proof),
   * never throws (the inter-procedural reach is still returned).
   */
  private async calleesOfBlocks(repo: RepoHandle, blockIds: string[]): Promise<Set<string>> {
    const names = new Set<string>();
    if (blockIds.length === 0) return names;
    try {
      const rows = await executeParameterized(
        repo.lbugPath,
        `MATCH (b:BasicBlock) WHERE b.id IN $ids RETURN b.callees AS callees`,
        { ids: blockIds },
      );
      for (const r of rows as any[]) {
        assertIdentityFields(r.callees ?? r[0]);
        const raw = String(r.callees ?? r[0] ?? '');
        for (const n of raw.split(' ')) if (n) names.add(n);
      }
    } catch (e) {
      rethrowSymbolIdentityError(e);
      logQueryError('impact:pdg-slice-callees', e);
    }
    return names;
  }

  /**
   * Union of the RESOLVED callee symbol ids invoked across a set of
   * dependence-slice blocks (`BasicBlock.calleeIds`, space-joined at emit —
   * sibling of `callees`). This is the SOUND key the bridge prefers: a first-hop
   * callee is proven statement-precise iff its resolved id is in this set, which
   * eliminates the same-leaf-name collision (false-positive) and import-alias
   * (false-negative) the name set cannot distinguish. Empty when the slice blocks
   * carry no captured ids (pre-v3 index without the `calleeIds` column, or
   * non-overloading/synthetic blocks) — the bridge then falls back to the
   * leaf-name match per U5. A query failure is logged and degrades to empty (no
   * proof), never throws (the inter-procedural reach is still returned). Mirrors
   * `calleesOfBlocks` exactly — same shape, same swallow-on-error contract.
   */
  private async calleeIdsOfBlocks(repo: RepoHandle, blockIds: string[]): Promise<Set<string>> {
    const ids = new Set<string>();
    if (blockIds.length === 0) return ids;
    try {
      const rows = await executeParameterized(
        repo.lbugPath,
        `MATCH (b:BasicBlock) WHERE b.id IN $ids RETURN b.calleeIds AS calleeIds`,
        { ids: blockIds },
      );
      for (const r of rows) {
        // Shared split-and-drop-sentinel logic (`splitCalleeIds`) so this bridge
        // key and the inter-procedural descent cannot diverge. The sentinel marks
        // a capped block (handled by the names-sentinel check in the bridge) and
        // is not a resolved symbol id, so it never enters the `has(realId)` set.
        for (const id of splitCalleeIds(r.calleeIds ?? r[0])) ids.add(id);
      }
    } catch (e) {
      rethrowSymbolIdentityError(e);
      logQueryError('impact:pdg-slice-callee-ids', e);
    }
    return ids;
  }

  /**
   * Delegates the PDG impact engine to `pdg-impact.ts`.
   *
   * The private method remains as the LocalBackend dispatch seam so existing
   * tests can keep asserting that `mode:'pdg'` routes through the PDG
   * statement engine before LocalBackend attaches interprocedural symbol reach.
   * The traversal/projection/result assembly lives in the extracted helper
   * module.
   */
  private async _runImpactPDG(deps: {
    repo: RepoHandle;
    sym: { id: string; name: string; filePath: string; startLine?: number; endLine?: number };
    symType: string;
    direction: 'upstream' | 'downstream';
    maxDepth: number;
    limit: number;
    line?: number;
    executeParameterized: typeof executeParameterized;
    callSummaryAvailable?: boolean;
  }): Promise<PdgImpactResult> {
    return runImpactPDG(deps);
  }

  /**
   * #1858 — epistemic lower-bound detection.
   *
   * impact()/context() traverse only edges materialized in the graph. When the
   * queried symbol sits on an interface / abstract boundary, callers that bind
   * to the interface via DI, a container, or dynamic dispatch — rather than
   * naming the concrete symbol — are not traced. The reported count is then a
   * lower bound, not an exact figure. Instead of returning a confident count
   * that silently omits those callers, annotate the result with
   * `epistemic: 'lower-bound'` plus a human-readable boundary note. A fully
   * resolved leaf with no indirection stays `epistemic: 'exact'`.
   *
   * Aligns with the numeric confidence model rather than the long-deleted
   * TIER_CONFIDENCE enum: the heritage/indirection edges this keys on
   * (IMPLEMENTS / METHOD_IMPLEMENTS / EXTENDS) carry the 0.85
   * `IMPACT_RELATION_CONFIDENCE` floor — "statically verifiable, but the
   * concrete binding past it is not".
   *
   * Known omissions survive a failed heritage probe. Symbol-identity errors
   * still propagate rather than returning a misleading completeness claim.
   */
  private async computeEpistemicBoundary(
    repo: RepoHandle,
    symId: string,
    symType: string,
    symName: string,
    direction?: 'upstream' | 'downstream',
    includeTraversalProbes = true,
  ): Promise<EpistemicBoundary> {
    const HERITAGE_TYPES = EPISTEMIC_HERITAGE_RELATION_TYPES;
    const CONSUMER_TYPES = EPISTEMIC_CONSUMER_RELATION_TYPES;
    // #2744 — call sites dropped for want of a receiver type. Checked BEFORE
    // the heritage probe below and reported even when that probe finds nothing:
    // the two are independent reasons a count can be short, and this one is the
    // reason #2708 was filed. A dropped site's callee is unknown, so the index
    // records the member NAME invoked at the drop; a match on the queried
    // symbol's name means at least one call to something of that name was lost.
    // Share one metadata read between both probes; fileHashes can make this
    // file large, so each probe should not read it separately.
    // `try`, not `.catch`: `loadMeta` can throw synchronously (a stubbed module
    // in tests, a mid-read unmount), and a probe failing must never read as
    // certainty — the whole point of this function.
    let meta: Awaited<ReturnType<typeof loadMeta>> | undefined;
    try {
      meta = await this.readToolMetadata(repo);
    } catch {
      meta = undefined;
    }
    const receiverDrops = unresolvedReceiverBoundaries(meta?.unresolvedReceiverMembers, symName);
    // Free calls a competing-binding barrier dropped. Upstream only, like the
    // value-reference probe below: a lost CALLER of this name says nothing
    // about what this symbol itself reaches. Impact defers this probe, like the
    // overload probe below, until it knows every node whose callers it
    // expanded: a drop at an intermediate caller shortens the walk too.
    // `context()` lists test callers as well, so it reads every drop.
    const competingDrops: CompetingBindingBoundary =
      direction === 'downstream' || !includeTraversalProbes
        ? { notes: [], competing: 0 }
        : probeCompetingBindingBoundaries(meta?.competingBindingDrops, [symName]);
    // Declined property references affect incoming completeness in BOTH tools.
    // The stable id covers older DBs whose label probe returns an empty string;
    // a same-named callable must not inherit a property's warning.
    const crossLanguageProperty =
      direction !== 'downstream' && (symType === 'Property' || symId.startsWith('Property:'))
        ? meta?.crossLanguageProperties?.find((entry) => entry.name === symName)
        : undefined;
    const crossLanguageAnchor =
      crossLanguageProperty === undefined
        ? {}
        : {
            unresolved:
              `property reads of this name were NOT linked: every definition of it is ` +
              `${crossLanguageProperty.languages.join('/')}, and name inference does not cross languages. ` +
              `An empty or short incoming list here is not evidence the field is unused — ` +
              `confirm with a text search, or give it an anchor in the reading language.`,
            anchorLanguages: crossLanguageProperty.languages,
          };
    // Context has both incoming and outgoing references. Impact defers this
    // probe until its expanded frontier is known, avoiding root double-counts.
    const overloadDrops = includeTraversalProbes
      ? probeOverloadBoundaries(meta?.unresolvedOverloads, new Set([symId]), direction ?? 'both')
      : { notes: [], sites: 0 };
    const scopeExtractionDrops = scopeExtractionBoundaries(
      meta?.scopeExtractionFailures,
      meta?.scopeExtractionReceipt,
    );
    // #2873 — satisfaction checks the analyzer never completed. Read on the
    // same footing as the receiver drops, and BEFORE the heritage probe for the
    // same reason: this cause leaves no edge for that probe to find, so a
    // graph-only answer is exactly the confident zero being fixed.
    //
    // Gated on the record existing: without it the answer cannot change, and
    // the owning-type hop below would be a graph round-trip per method query in
    // every index that has no such record — which is every non-Go one, since Go
    // is the only language with a structural-satisfaction hook.
    const convexDispatchPromise =
      direction === 'downstream'
        ? Promise.resolve(undefined)
        : queryConvexDispatchMetadata(repo.lbugPath, symId, symName, symType);
    // #3399 — callables named in value position. Upstream only: the question
    // "who can reach this symbol" is the one a registration makes unanswerable.
    // A downstream walk asks what THIS symbol reaches, which a reference INTO
    // it does not affect.
    //
    // Issued alongside the heritage probe rather than after it, and read into
    // `droppedBoundaries` below, so it hedges even when that probe finds
    // nothing AND when it throws — a value reference is an independent reason
    // a count is short, exactly as the receiver drops above are.
    const valueRefPromise =
      direction === 'downstream'
        ? Promise.resolve({ notes: [] as string[], referrers: 0 })
        : callableValueReferenceBoundaries(repo.lbugPath, symId);
    const interfaceRowsPromise = executeParameterized(
      repo.lbugPath,
      `MATCH (x)-[r:CodeRelation]->(iface)
       WHERE x.id = $symId AND r.type IN $heritage
       RETURN DISTINCT iface.id AS id, iface.name AS name, labels(iface) AS label
       ORDER BY id
       LIMIT 25`,
      { symId, heritage: HERITAGE_TYPES },
    ).catch((error) => {
      rethrowSymbolIdentityError(error);
      return [];
    });
    const undecidedSummary = meta?.undecidedInterfaceSatisfaction;
    const undecidedDrops =
      undecidedSummary === undefined
        ? { notes: [], undecided: 0 }
        : undecidedSatisfactionBoundaries(undecidedSummary, [
            symName,
            ...(symType === 'Method' || symType === 'Function'
              ? await this.owningTypeNames(repo, symId)
              : []),
          ]);
    const convexDispatch = await convexDispatchPromise;
    const valueRefDrops = await valueRefPromise;
    const droppedBoundaries = {
      ...receiverDrops,
      notes: [
        ...receiverDrops.notes,
        ...competingDrops.notes,
        ...scopeExtractionDrops.notes,
        ...undecidedDrops.notes,
        ...valueRefDrops.notes,
        ...(crossLanguageAnchor.unresolved ? [crossLanguageAnchor.unresolved] : []),
        ...(convexDispatch === undefined ? [] : [convexDispatch.boundary]),
      ],
      competing: competingDrops.competing,
      undecided: undecidedDrops.undecided,
      // Endpoint/probe evidence proves incompleteness but does not expose a
      // count of omitted symbols. Keep the magnitude at zero rather than
      // inventing one from the presence of a note.
      dispatch: 0,
      scopeExtraction: scopeExtractionDrops.files,
      callableValueReferences: valueRefDrops.referrers,
    };
    const baseEpistemic = {
      ...epistemicFrom(droppedBoundaries),
      ...crossLanguageAnchor,
      graph_integrity: relationshipIntegrityForCaller(meta?.relationshipIntegrity),
    };
    try {
      // Discover the interface / abstract supertypes on the target's boundary.
      // If the target is itself an interface, it is its own boundary node.
      const boundary = new Map<string, { name: string; label: string }>();
      if (symType === 'Interface') {
        boundary.set(symId, { name: symName || '', label: 'Interface' });
      }
      const ifaceRows = await interfaceRowsPromise;
      for (const r of ifaceRows) {
        assertQueryIdentity(r, 'id', 0, [
          ['name', 1],
          ['label', 2],
        ]);
        const id = (r.id ?? r[0]) as string;
        if (id && !boundary.has(id)) {
          boundary.set(id, {
            name: (r.name ?? r[1] ?? '') as string,
            label: (r.label ?? r[2] ?? 'Interface') as string,
          });
        }
      }
      if (boundary.size === 0) {
        return mergeOverloadBoundary(baseEpistemic, overloadDrops);
      }

      const ifaceIds = Array.from(boundary.keys());
      // Count per interface id with scalar equality. A parameterized
      // `iface.id IN $ids` combined with `COUNT(DISTINCT ...)` + implicit
      // group-by returns no rows under the LadybugDB cypher subset, so query
      // each boundary node individually (boundary is small — capped at 25).
      const countByType = async (types: readonly string[]): Promise<Map<string, number>> => {
        const m = new Map<string, number>();
        await Promise.all(
          ifaceIds.map(async (ifaceId) => {
            const rows = await executeParameterized(
              repo.lbugPath,
              `MATCH (other)-[r:CodeRelation]->(iface)
               WHERE iface.id = $ifaceId AND r.type IN $types
               RETURN COUNT(DISTINCT other.id) AS cnt`,
              { ifaceId, types },
            ).catch((error) => {
              rethrowSymbolIdentityError(error);
              return [];
            });
            const cnt =
              rows.length > 0 ? Number((rows[0] as any).cnt ?? (rows[0] as any)[0] ?? 0) : 0;
            m.set(ifaceId, cnt);
          }),
        );
        return m;
      };
      const [implCounts, consumerCounts] = await Promise.all([
        countByType(HERITAGE_TYPES),
        countByType(CONSUMER_TYPES),
      ]);

      const boundaries: string[] = [];
      // Magnitude, not note count: see `EpistemicCauses.dispatchBoundary`. One
      // note can describe an interface with 40 implementations and hundreds of
      // interface-level consumers, so publishing `boundaries.length` would put
      // `1` next to a `receiverTyping` of `12` and tell a consumer branching on
      // the numbers that receiver typing dominates — the opposite of the truth.
      let dispatchBoundarySymbols = 0;
      for (const [id, info] of boundary) {
        const impls = implCounts.get(id) ?? 0;
        const consumers = consumerCounts.get(id) ?? 0;
        // Flag only a genuine indirection risk: an interface that is actually
        // consumed (callers bind to it) or that has multiple implementations
        // (runtime dispatch is ambiguous). A concrete type implementing an
        // interface nothing references is fully traced → stays exact.
        if (consumers >= 1 || impls >= 2) {
          dispatchBoundarySymbols += impls + consumers;
          const label = (info.label || 'Interface').toLowerCase();
          const name = info.name || '(unnamed)';
          const article = /^[aeiou]/.test(label) ? 'an' : 'a';
          const parts: string[] = [];
          if (impls >= 1)
            parts.push(`${impls} ${impls === 1 ? 'implementation' : 'implementations'}`);
          if (consumers >= 1)
            parts.push(
              `${consumers} interface-level ${consumers === 1 ? 'consumer' : 'consumers'}`,
            );
          boundaries.push(
            `${name} is ${article} ${label} with ${parts.join(' and ')}; callers that bind via the ${label} ` +
              `(e.g. a DI container or dynamic dispatch) are not traced to the concrete symbol — ` +
              `actual impact may be higher.`,
          );
        }
      }
      if (boundaries.length === 0) {
        return mergeOverloadBoundary(baseEpistemic, overloadDrops);
      }
      return mergeOverloadBoundary(
        {
          ...baseEpistemic,
          epistemic: 'lower-bound',
          boundaries: [...droppedBoundaries.notes, ...boundaries],
          causes: {
            scopeExtractionFiles: droppedBoundaries.scopeExtraction,
            receiverTyping: droppedBoundaries.sites,
            competingBindings: droppedBoundaries.competing,
            dispatchBoundary: droppedBoundaries.dispatch + dispatchBoundarySymbols,
            externalBoundary: droppedBoundaries.external,
            undecidedSatisfaction: droppedBoundaries.undecided,
            callableValueReferences: droppedBoundaries.callableValueReferences,
          },
        },
        overloadDrops,
      );
    } catch (error) {
      rethrowSymbolIdentityError(error);
      // Never let the heritage probe's failure suppress a drop we already know
      // about — the whole point is that silence must not read as certainty.
      return mergeOverloadBoundary(baseEpistemic, overloadDrops);
    }
  }

  /** Declaring types of a method, for matching against a candidate-keyed
   *  record. One hop, asked only for methods, and only when a record exists to
   *  match against. */
  private async owningTypeNames(repo: RepoHandle, symId: string): Promise<string[]> {
    const rows = await executeParameterized(
      repo.lbugPath,
      `MATCH (owner)-[r:CodeRelation]->(m)
         WHERE m.id = $symId AND r.type = 'HAS_METHOD'
         RETURN DISTINCT owner.name AS name
         ORDER BY name
         LIMIT 8`,
      { symId },
    ).catch(() => []);
    return rows
      .map((r: any) => (r.name ?? r[0] ?? '') as string)
      .filter((n: string) => n.length > 0);
  }

  /**
   * Shared BFS traversal for impact analysis (name-resolved or UID-resolved symbol).
   */
  private async _runImpactBFS(
    repo: RepoHandle,
    sym: any,
    symType: string,
    direction: 'upstream' | 'downstream',
    opts: {
      maxDepth: number;
      relationTypes: string[];
      includeTests: boolean;
      minConfidence: number;
      limit?: number;
      offset?: number;
      summaryOnly?: boolean;
      // Enrichment/annotation suppression flags (#1858/#2129 review F6). Each
      // suppresses a distinct sub-phase; they compose, and the real call sites are:
      //   - full impact()/context(): none set.
      //   - group cross-repo fan-out (impactByUid): skipPerSymbolEnrichment +
      //     skipEpistemic — the fan-out consumes only byDepth.
      //   - ambiguous #2129 per-candidate probe: skipEpistemic + skipEnrichment —
      //     needs only count + a count-based risk.
      // skipPerSymbolEnrichment: drop the post-pagination per-symbol
      //   STEP_IN_PROCESS pass (keeps byDepth).
      // skipEpistemic: skip the #1858 interface/indirection boundary probe.
      // skipEnrichment: skip the process/module aggregation passes entirely;
      //   risk then derives from directCount/total only. NOTE: this also makes
      //   skipPerSymbolEnrichment a no-op (affectedProcesses stays empty), which
      //   is why the ambiguous probe sets only the two flags above.
      skipPerSymbolEnrichment?: boolean;
      skipEpistemic?: boolean;
      skipEnrichment?: boolean;
      pdgBridge?: PdgBridgeOptions;
      /** Preserve an explicit caller filter; implicit structural seeds must not widen it. */
      hasExplicitRelationTypes?: boolean;
    },
  ): Promise<any> {
    const { relationTypes, includeTests, minConfidence } = opts;
    // Every impact path lands here: callTool, impactByUid (group) and PDG's interprocedural
    // walk. The inputSchema's 1..32 is advisory, and a negative or fractional depth would run
    // zero hops and report no dependents, so apply the domain PDG impact and trace already use.
    const maxDepth =
      Number.isInteger(opts.maxDepth) && opts.maxDepth >= 1
        ? Math.min(opts.maxDepth, IMPACT_MAX_DEPTH)
        : 3;
    const skipPerSymbolEnrichment = opts.skipPerSymbolEnrichment ?? false;
    const skipEnrichment = opts.skipEnrichment ?? false;
    const hasExplicitLimit = typeof opts.limit === 'number' && Number.isFinite(opts.limit);
    const paginationLimit = hasExplicitLimit
      ? Math.max(1, Math.min(Math.trunc(opts.limit!), 10000))
      : Infinity;
    const rawOffset =
      typeof opts.offset === 'number' && Number.isFinite(opts.offset) ? opts.offset : 0;
    const paginationOffset = Math.max(0, Math.trunc(rawOffset));
    const summaryOnly = opts.summaryOnly ?? false;
    // Bind the BFS frontier query's filters as parameters (#1907 review F5):
    // node ids and relation types as bound lists, the confidence floor as a
    // bound number — no string interpolation reaches the query text. Preserve
    // the original "no confidence clause when minConfidence <= 0" behavior: an
    // unconditional `>= 0` would wrongly exclude NULL-confidence edges that the
    // unfiltered query includes.
    const safeMinConfidence = Number.isFinite(minConfidence) ? minConfidence : 0;
    const confidenceFilter = safeMinConfidence > 0 ? ' AND r.confidence >= $minConfidence' : '';

    const symId = sym.id || sym[0];
    // #3354: a walk with no anchor id cannot say anything about THIS symbol,
    // yet it still ships a normal-looking `exact` result with the target's
    // name echoed back. Throw so every caller's catch reports UNKNOWN instead.
    if (!symId) {
      throw new Error(
        `Impact target '${sym.name || sym[1] || '?'}' resolved without a node id; refusing to report a blast radius`,
      );
    }
    assertSymbolRowIdentity(sym);

    // #1858 — kick off the epistemic boundary probe concurrently with the BFS.
    // It depends only on symId/symType/symName (all known now) and touches no
    // shared state, so its extra round-trip overlaps the traversal instead of
    // adding to the serial path. `skipEpistemic` (ambiguous #2129 candidate
    // probes, group fan-out) resolves to no field, preserving prior behavior.
    // #1858/#2129 review F8 — the skip case adds no field, so `epistemic` is
    // optional here (the union's `{}` subtype). computeEpistemicBoundary's own
    // return keeps `epistemic` REQUIRED — only this promise widens to the skip
    // subtype.
    // `causes` is part of the annotation, not just of the runtime value: the
    // spread below is what publishes these fields, and a narrower annotation
    // erases `causes` at the type level while still shipping it at runtime —
    // so every consumer would be reading a field the compiler says is absent.
    const epistemicPromise: Promise<Partial<EpistemicBoundary>> = opts.skipEpistemic
      ? Promise.resolve({})
      : this.computeEpistemicBoundary(
          repo,
          symId,
          symType,
          (sym.name || sym[1]) as string,
          direction,
          false,
        );
    const checkOverloads = !opts.skipEpistemic && relationTypes.includes('CALLS');
    // Dropped callers matter only to an upstream walk, and only through CALLS.
    const checkCompetingBindings = checkOverloads && direction === 'upstream';
    // readToolMetadata is request-cached: this shares the existing probe's
    // metadata read and needs no graph queries for individual frontier nodes.
    const traversalMetadataPromise = checkOverloads
      ? Promise.resolve()
          .then(() => this.readToolMetadata(repo))
          .catch(() => undefined)
      : Promise.resolve(undefined);
    const expandedOverloadIds = new Set<string>();
    const beanMetadataPromise =
      opts.skipEpistemic || summaryOnly
        ? Promise.resolve(undefined)
        : queryClassBeanMetadata(repo.lbugPath, symId, symType);
    const aopMetadataPromise =
      opts.skipEpistemic || summaryOnly
        ? Promise.resolve(undefined)
        : querySpringAopMetadata(repo.lbugPath, symId, symType);
    void aopMetadataPromise.catch(() => undefined);
    const impacted: any[] = [];
    const visited = new Set<string>([symId]);
    // The display edge is chosen separately. Keep the first depth with evidence
    // stronger than a generic module import so direct and total risk stay distinct.
    const symbolEvidenceDepth = new Map<string, number>();
    const importTarget = direction === 'upstream' && symType !== 'File' ? symId : undefined;
    const pdgBridgeEvidenceById = new Map<string, PdgBridgeEvidenceInfo>();
    let frontier = [symId];
    // Structural seeds (constructors, the owning file, typed properties) join
    // the frontier without entering `impacted`; keep their names so the
    // competing-binding probe can match drops at them too.
    const seedNames = new Map<string, string>();
    const typeImportEdges: ImpactFrontierEdge[] = [];
    let typeImportsIncomplete = false;
    const objectCallableFrontier: string[] = [];
    let traversalComplete = true;
    let traversalCappedAtDepth: number | undefined;
    let staticGatedAvailable = true;
    // Fetch one sentinel row beyond the cap so generated object bindings
    // degrade visibly instead of allocating an unbounded seed frontier.
    const OBJECT_CALLABLE_MEMBER_CAP = 5000;

    // #480: Some graphs target the Constructor with CALLS and the owning
    // File with IMPORTS. Seed both so the traversal can reach those edges.
    // The owning File serves only as a seed and is excluded from dependants.
    //
    // #3602: On upstream walks, skip the file seed when its provider confirms
    // a type is private to that file. Otherwise use the provider's attributed
    // importers when available, or all file importers when visibility is uncertain.
    // Downstream walks still need the file's dependencies for private types.
    if (symType === 'Class' || symType === 'Interface') {
      try {
        // Run both seed queries in parallel — they are independent.
        // The label is literal: only these two tables reach this branch, and
        // not every node table carries `isExported` (Protocol/Category do
        // not), so an untyped `n.isExported` is not a safe projection.
        const typeLabel = symType === 'Class' ? 'Class' : 'Interface';
        const [ctorRows, fileRows] = await Promise.all([
          executeParameterized(
            repo.lbugPath,
            `
            MATCH (n)-[hm:CodeRelation]->(c:Constructor)
            WHERE n.id = $symId AND hm.type = 'HAS_METHOD'
            RETURN c.id AS id, c.name AS name, labels(c) AS type, c.filePath AS filePath
          `,
            { symId },
          ),
          // Restrict to DEFINES edges only — other File->Class edge types (if
          // any) should not be treated as the owning file relationship.
          executeParameterized(
            repo.lbugPath,
            `
            MATCH (f:File)-[rel:CodeRelation]->(n:${typeLabel})
            WHERE n.id = $symId AND rel.type = 'DEFINES'
            RETURN f.id AS id, f.name AS name, labels(f) AS type, f.filePath AS filePath, n.isExported AS isExported,
                   CASE WHEN n.isExported = false THEN f.content ELSE NULL END AS content
          `,
            { symId },
          ),
        ]);

        for (const r of ctorRows) {
          assertSymbolRowIdentity(r);
          const rid = r.id || r[0];
          if (rid && !visited.has(rid)) {
            visited.add(rid);
            frontier.push(rid);
            seedNames.set(String(rid), symbolRowName(r));
          }
        }
        const queryProviders =
          direction === 'upstream' && fileRows.length > 0 ? await loadQueryProviders() : undefined;
        for (const r of fileRows) {
          assertSymbolRowIdentity(r);
          const exported = r.isExported ?? r[4];
          const ownerPath = String(r.filePath ?? r[3]);
          if (queryProviders) {
            const provider = queryProviders.getQueryProviderForFile(ownerPath);
            const filePrivate = provider?.notExportedIsFilePrivate;
            if (
              exported === false &&
              (filePrivate === true ||
                (typeof filePrivate === 'function' &&
                  (await filePrivate(ownerPath, String(r.content ?? r[5] ?? '')))))
            )
              continue;
            const attribution = provider?.typeImportAttribution;
            if (attribution?.supportsFile(ownerPath)) {
              if (relationTypes.includes('IMPORTS')) {
                const { findTypeImporters } = await import('../../core/analysis/type-importers.js');
                const { matches, complete } = await findTypeImporters(
                  repo,
                  attribution,
                  r.id ?? r[0],
                  ownerPath,
                  sym.name ?? sym[1],
                  includeTests,
                  safeMinConfidence,
                );
                for (const row of matches) {
                  symbolEvidenceDepth.set(row.id, 1);
                  typeImportEdges.push({
                    id: row.id,
                    name: row.name,
                    filePath: row.filePath,
                    type: 'File',
                    sourceId: symId,
                    relType: 'IMPORTS',
                    confidence: row.confidence,
                  });
                }
                if (!complete) {
                  typeImportsIncomplete = true;
                  traversalComplete = false;
                }
              }
              continue;
            }
          }
          const rid = r.id || r[0];
          if (rid && !visited.has(rid)) {
            visited.add(rid);
            frontier.push(rid);
            seedNames.set(String(rid), symbolRowName(r));
          }
        }

        const typedPropertyRows = await executeParameterized(
          repo.lbugPath,
          `
          MATCH (p:\`Property\`)
          WHERE p.declaredType = $name
             OR p.declaredType STARTS WITH $genericPrefix
             OR p.declaredType CONTAINS $genericArg
          RETURN p.id AS id, p.name AS name, labels(p) AS type, p.filePath AS filePath
        `,
          {
            name: sym.name,
            genericPrefix: `${sym.name}<`,
            genericArg: `<${sym.name}>`,
          },
        );

        for (const r of typedPropertyRows) {
          assertSymbolRowIdentity(r);
          const rid = r.id || r[0];
          if (rid && !visited.has(rid)) {
            visited.add(rid);
            frontier.push(rid);
            seedNames.set(String(rid), symbolRowName(r));
          }
        }
      } catch (e) {
        rethrowSymbolIdentityError(e);
        logQueryError('impact:class-node-expansion', e);
        traversalComplete = false;
      }
    }

    // Function-valued properties on exported object bindings are represented
    // as Const/Variable -[:HAS_METHOD]-> Function. HAS_METHOD is intentionally
    // absent from the default usage traversal, but downstream impact on the
    // binding still needs to enter its own callable member before following
    // CALLS.
    if (
      direction === 'downstream' &&
      (symType === 'Const' || symType === 'Variable') &&
      relationTypes.includes('CALLS') &&
      !relationTypes.includes('HAS_METHOD') &&
      !opts.hasExplicitRelationTypes
    ) {
      try {
        const memberRows = await executeParameterized(
          repo.lbugPath,
          `
          MATCH (n)-[hm:CodeRelation]->(member:Function)
          WHERE n.id = $symId AND hm.type = 'HAS_METHOD'
          RETURN DISTINCT member.id AS id, member.name AS name,
                 'Function' AS type, member.filePath AS filePath
          ORDER BY id
          LIMIT ${OBJECT_CALLABLE_MEMBER_CAP + 1}
          UNION ALL
          MATCH (n)-[hm:CodeRelation]->(member:Method)
          WHERE n.id = $symId AND hm.type = 'HAS_METHOD'
          RETURN DISTINCT member.id AS id, member.name AS name,
                 'Method' AS type, member.filePath AS filePath
          ORDER BY id
          LIMIT ${OBJECT_CALLABLE_MEMBER_CAP + 1}
        `,
          { symId },
        );
        for (const row of memberRows) {
          assertSymbolRowIdentity(row);
        }
        memberRows.sort((a, b) => compareCodeUnits(String(a.id ?? a[0]), String(b.id ?? b[0])));
        if (memberRows.length > OBJECT_CALLABLE_MEMBER_CAP) traversalComplete = false;
        for (const row of memberRows.slice(0, OBJECT_CALLABLE_MEMBER_CAP)) {
          const memberId = row.id || row[0];
          if (memberId && !visited.has(memberId)) {
            visited.add(memberId);
            symbolEvidenceDepth.set(memberId, 1);
            objectCallableFrontier.push(memberId);
            impacted.push({
              depth: 1,
              id: memberId,
              name: row.name || row[1],
              type: row.type || row[2],
              filePath: row.filePath || row[3] || '',
              relationType: 'HAS_METHOD',
              confidence: 1,
            });
          }
        }
      } catch (e) {
        rethrowSymbolIdentityError(e);
        logQueryError('impact:object-callable-expansion', e);
        traversalComplete = false;
      }
    }

    let omittedNameOnlyCalls = 0;
    for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
      const nextFrontier: string[] = [];
      if (checkOverloads) {
        for (const id of frontier) expandedOverloadIds.add(id);
      }

      // Batch frontier nodes into a single Cypher query per depth level.
      // ids/types/confidence are bound parameters (see above) — no interpolation.
      //
      // Deliberately NO `ORDER BY` (#2787). Every other ordered query in this
      // file pairs its key with a small `LIMIT`, so the engine answers it from a
      // bounded top-k heap and the ordering is nearly free. This one had no such
      // escape: the engine had to materialize and fully sort EVERY neighbour edge
      // of the whole frontier — tens of thousands of rows at depth 2 for a hub
      // symbol — on a four-key comparator led by a long
      // `Label:filePath:qualifiedName` string, dragging the wide `name`/
      // `filePath` columns through the sort, once per depth level, on the tool
      // that runs before every symbol edit.
      //
      // The ordering only ever served three POSITIONAL consumers of `impacted`:
      // the relationType/confidence stamped on a node reached by more than one
      // edge (the first row won); the process/module enrichment, which covers
      // only `impacted.slice(0, MAX_CHUNKS * CHUNK_SIZE)` and feeds the risk
      // thresholds; and byDepth pagination, which slices without re-sorting. All
      // three need strictly less than a total sort of edges, so the ordering now
      // lives in JS below, where the guarantee is STRONGER as well as cheaper:
      // an engine's collation and sort stability are not ours to specify or
      // version-pin, whereas `compareCodeUnits` is exactly UTF-16 code-unit
      // order and `impactEdgeConfidenceRank` pins where a NULL confidence lands.
      // Reproduced there, at O(E) plus a sort of NODES rather than of edges:
      //   * per reached id, an argmax under `relType ASC, confidence DESC,
      //     sourceId ASC` — what "first row wins" meant once the key led with
      //     `id` — via `compareImpactEdgeStrength`, and
      //   * `impacted` appended id-ascending over the distinct newly-visited
      //     nodes, via `compareImpactFrontierEdges`.
      //
      // `confidence DESC` is part of the key, not decoration (#2787 review F2):
      // (id, relType) is NOT unique — 2181 of ~10020 groups on this repo's index
      // carry more than one distinct confidence, and 0.7 vs 0.85 straddles the
      // `< 0.8 = fuzzy` boundary the tool description publishes. Taking the
      // strongest edge makes the stamped pair fully determined by the key AND
      // retains the strongest evidence, the safer default for a blast-radius
      // tool. `sourceId` closes the order for edges that tie on both.
      //
      // `LIMIT` bounds one level's rows (#3696); the sentinel row past the cap
      // marks the level as cut. A cut level is an arbitrary subset, so the
      // walk stops there and reports partial.
      const query =
        direction === 'upstream'
          ? // determinism: probe — safety ceiling, not a page; rows vary only past the cap, which marks the walk partial.
            `MATCH (caller)-[r:CodeRelation]->(n) WHERE n.id IN $frontierIds AND r.type IN $relTypes${confidenceFilter} RETURN n.id AS sourceId, caller.id AS id, caller.name AS name, labels(caller) AS type, caller.filePath AS filePath, r.type AS relType, r.confidence AS confidence, r.staticGated AS staticGated, r.reason AS reason LIMIT ${IMPACT_FRONTIER_ROW_CAP + 1}`
          : // determinism: probe — safety ceiling, not a page; rows vary only past the cap, which marks the walk partial.
            `MATCH (n)-[r:CodeRelation]->(callee) WHERE n.id IN $frontierIds AND r.type IN $relTypes${confidenceFilter} RETURN n.id AS sourceId, callee.id AS id, callee.name AS name, labels(callee) AS type, callee.filePath AS filePath, r.type AS relType, r.confidence AS confidence, r.staticGated AS staticGated, r.reason AS reason LIMIT ${IMPACT_FRONTIER_ROW_CAP + 1}`;

      try {
        const queryParams = {
          frontierIds: frontier,
          relTypes: relationTypes,
          ...(safeMinConfidence > 0 ? { minConfidence: safeMinConfidence } : {}),
        };
        let fetched: any[];
        try {
          fetched = await executeParameterized(
            repo.lbugPath,
            staticGatedAvailable ? query : withoutStaticGatedColumn(query),
            queryParams,
          );
        } catch (e) {
          // An index built before edges carried `staticGated` has no such
          // property, so the binder rejects every level and the walk would
          // report no dependants at all. A missing column only means "not
          // proven dead"; retry without it.
          if (!staticGatedAvailable || !isMissingStaticGatedError(e)) throw e;
          staticGatedAvailable = false;
          fetched = await executeParameterized(
            repo.lbugPath,
            withoutStaticGatedColumn(query),
            queryParams,
          );
        }
        const levelCapped = fetched.length > IMPACT_FRONTIER_ROW_CAP;
        const related = levelCapped ? fetched.slice(0, IMPACT_FRONTIER_ROW_CAP) : fetched;
        if (levelCapped) {
          traversalComplete = false;
          traversalCappedAtDepth = depth;
        }
        // Validate before filtering/deduplication; a discarded corrupt edge is
        // still evidence that this result's counts cannot be trusted.
        for (const row of related) {
          assertQueryIdentity(row, 'id', 1, [
            ['sourceId', 0],
            ['name', 2],
            ['type', 3],
            ['filePath', 4],
          ]);
          assertSymbolIdentity(queryRowValue(row, 'relType', 5));
        }

        const edges: ImpactFrontierEdge[] = [];
        for (const rel of related) {
          if (
            (rel.relType ?? rel[5]) === 'CALLS' &&
            (rel.reason ?? rel[8]) === GLOBAL_NAME_FALLBACK_REASON
          ) {
            if (includeTests || !isTestFilePath(rel.filePath ?? rel[4] ?? ''))
              omittedNameOnlyCalls++;
            continue;
          }
          edges.push({
            id: rel.id || rel[1],
            name: rel.name || rel[2],
            type: rel.type || rel[3],
            filePath: rel.filePath || rel[4] || '',
            relType: rel.relType || rel[5],
            confidence: rel.confidence ?? rel[6],
            sourceId: String(rel.sourceId ?? rel[0] ?? ''),
            reason: rel.reason ?? rel[8],
            // Set only by languages that compute static gating (Zig); null/undefined
            // from older indexes or other languages reads as live.
            ...((rel.staticGated ?? rel[7]) === true ? { staticGated: true } : {}),
          });
        }

        if (depth === 1) edges.push(...typeImportEdges);

        // The pdg bridge is the ONE consumer here that accumulates sequentially
        // rather than per-node: at depth ≥ 2 an edge inherits
        // `pdgBridgeEvidenceById.get(sourceId)` — a LIVE read of the very map
        // this same pass writes under `id` — so an edge from one frontier node
        // to another can upgrade that parent mid-pass, and every later edge out
        // of the upgraded parent then inherits the stronger verdict. Row order
        // is therefore observable on that path alone, and dropping the DB key
        // without replacing it would have changed `mode:'pdg'` output. Give it
        // the same key in JS instead. Bounded to that path on purpose: only
        // `mode:'pdg'` (downstream, line-anchored) ever sets `pdgBridge`, so the
        // hot `impact()`/`context()` traversal pays no sort at all.
        if (opts.pdgBridge) edges.sort(compareImpactFrontierEdges);

        // Argmax edge per newly-reached node, under the key the DB used to
        // carry. Rebuilt per depth level, exactly like `nextFrontier`.
        const bestEdgeByNode = new Map<string, ImpactFrontierEdge>();

        for (const edge of edges) {
          if (!includeTests && isTestFilePath(edge.filePath)) continue;
          // An explicit import of the target itself is a dependency. The declaring
          // file seed and the synthetic module-membership hub do not identify a use.
          const namedImport =
            edge.sourceId === importTarget &&
            edge.reason &&
            edge.reason !== MODULE_MEMBERSHIP_REASON;
          if ((edge.relType !== 'IMPORTS' || namedImport) && !symbolEvidenceDepth.has(edge.id)) {
            symbolEvidenceDepth.set(edge.id, depth);
          }

          // Bridge evidence is computed for EVERY edge (not just the first to
          // reach a node) and the strongest verdict across all parents is kept
          // (`callgraph-bridge` wins). This makes a diamond-reachable node's
          // proven/unproven label order-independent of which parent the BFS
          // visits first; the final label is stamped onto the impacted items
          // after the depth loop.
          if (opts.pdgBridge) {
            const ev = pdgBridgeEvidenceForImpact({
              bridge: opts.pdgBridge,
              depth,
              calleeName: edge.name,
              // Sound primary key (KTD3): the reached callee's RESOLVED id — the
              // same `edge.id` (`rel.id`) the BFS keys its visited/frontier sets on,
              // which equals the CALLS targetId captured into `BasicBlock.calleeIds`.
              // The bridge proves by id ∈ `sliceCalleeIds` first, falling back to
              // `calleeName` only when ids are absent or the block is capped.
              calleeId: edge.id,
              inherited: pdgBridgeEvidenceById.get(edge.sourceId),
            });
            pdgBridgeEvidenceById.set(
              String(edge.id),
              betterBridgeEvidence(pdgBridgeEvidenceById.get(String(edge.id)), ev),
            );
          }

          // Nodes seeded or reached at an EARLIER depth contribute no new
          // `impacted` entry. `visited` no longer grows inside this pass — it
          // used to double as the "first row wins" argmax, a job
          // `bestEdgeByNode` now does explicitly — so the guard reads the same
          // set for every edge of the level, which is what it always meant.
          if (visited.has(edge.id)) continue;

          const incumbent = bestEdgeByNode.get(edge.id);
          if (incumbent === undefined || compareImpactEdgeStrength(edge, incumbent) < 0) {
            bestEdgeByNode.set(edge.id, edge);
          }
        }

        for (const edge of [...bestEdgeByNode.values()].sort(compareImpactFrontierEdges)) {
          visited.add(edge.id);
          nextFrontier.push(edge.id);
          const storedConfidence = edge.confidence;
          const relationType = edge.relType;
          // Prefer the stored confidence from the graph (set at analysis time);
          // fall back to the per-type floor for edges without a stored value.
          const effectiveConfidence =
            typeof storedConfidence === 'number' && storedConfidence > 0
              ? storedConfidence
              : confidenceForRelType(relationType);
          // pdgEvidence is stamped after the depth loop from the finalized,
          // order-independent pdgBridgeEvidenceById map.
          impacted.push({
            depth,
            id: edge.id,
            name: edge.name,
            type: edge.type,
            filePath: edge.filePath,
            relationType,
            confidence: effectiveConfidence,
            // Surfaced, never acted on: traversal and ranking ignore the flag
            // (see GraphRelationship.staticGated). Absent = live or unmodelled.
            ...(edge.staticGated === true ? { staticGated: true } : {}),
          });
        }
      } catch (e) {
        rethrowSymbolIdentityError(e);
        logQueryError('impact:depth-traversal', e);
        // Break out of depth loop on query failure but return partial results
        // collected so far, rather than silently swallowing the error (#321)
        traversalComplete = false;
        break;
      }

      if (traversalCappedAtDepth !== undefined) break;

      frontier =
        depth === 1 && objectCallableFrontier.length > 0
          ? [...new Set([...nextFrontier, ...objectCallableFrontier])]
          : nextFrontier;
    }
    const incompleteWalk = !traversalComplete || omittedNameOnlyCalls > 0;

    // Stamp the finalized, order-independent bridge evidence (strongest across
    // all parents) onto each impacted item. Deferred from the BFS loop so a
    // diamond-reachable node reflects a proven parent regardless of visit order.
    if (opts.pdgBridge) {
      for (const item of impacted as Array<Record<string, unknown>>) {
        const ev = pdgBridgeEvidenceById.get(String(item.id));
        if (ev) {
          item.pdgEvidence = ev.evidence;
          item.pdgBridgeBasis = ev.basis;
        }
      }
    }

    const grouped: Record<number, any[]> = {};
    for (const item of impacted) {
      if (!grouped[item.depth]) grouped[item.depth] = [];
      grouped[item.depth].push(item);
    }

    // ── Enrichment: affected processes, modules, risk ──────────────
    const directCount = (grouped[1] || []).length;

    // #3602: exclude generic file imports from each risk axis. A later use
    // counts towards total reach without promoting an importer to a direct use.
    const importsOnlyCount = impacted.reduce(
      (count: number, item: { id: string }) => count + Number(!symbolEvidenceDepth.has(item.id)),
      0,
    );
    const importsOnlyDirectCount = (grouped[1] || []).reduce(
      (count: number, item: { id: string }) =>
        count + Number(symbolEvidenceDepth.get(item.id) !== 1),
      0,
    );
    const isFileTarget = symType === 'File' || String(symId).startsWith('File:');
    // Traverse and report every reached group. Only groups with symbol evidence can
    // raise downstream risk. An all-import walk needs no extra work from the DB.
    const riskGroups =
      direction === 'downstream' && !isFileTarget && importsOnlyCount > 0
        ? { processes: new Set<string>(), modules: new Set<string>() }
        : undefined;
    const mixedMembership = riskGroups !== undefined && importsOnlyCount < impacted.length;
    const membershipParams = (ids: string[]) => {
      if (!mixedMembership) return { ids };
      const riskIds = ids.filter((id) => symbolEvidenceDepth.has(id));
      return riskIds.length ? { ids, riskIds } : { ids };
    };
    let affectedProcesses: any[] = [];
    let affectedModules: any[] = [];
    // Per-symbol process membership: maps impacted symbol id -> list of processes
    // it participates in. Populated by a second chunked Cypher pass below when
    // any process is affected at all. Surfaced as `processes: [...]` on each
    // byDepth item so consumers can tell which caller belongs to which cron/
    // webhook/route without a follow-up query.
    const perSymbolProcesses = new Map<
      string,
      Array<{ id: string; label: string; processType: string; step: number }>
    >();

    // Chunking bounds for batched DB round-trips. Declared at function scope so
    // both the in-block enrichment passes and the post-pagination per-symbol
    // process enrichment can reference them.
    const CHUNK_SIZE = 100;
    // Max number of chunks to process to avoid unbounded DB round-trips.
    // Configurable via env IMPACT_MAX_CHUNKS, default 10 => max items = 1000
    //
    // Validated, because an unparseable value INVERTS the cap: `NaN` makes the
    // `chunksProcessed >= MAX_CHUNKS` guard false forever, so every chunk runs
    // (`IMPACT_MAX_CHUNKS=all` = unbounded round-trips) and `MAX_CHUNKS *
    // CHUNK_SIZE` below goes NaN, silencing the truncation signal too. 0 is a
    // legitimate value (enrich nothing); only a non-integer or negative one
    // falls back to the default.
    //
    // `Number`, not `Number.parseInt`: parseInt takes the numeric PREFIX, so it
    // reads '1.5' as 1 and '10junk' as 10 — both then satisfy `Number.isInteger`
    // and silently apply a cap nobody configured, which is the opposite of the
    // fallback promised above. The empty check is load-bearing too, because
    // `Number('')` is 0 and 0 is a legitimate value here, so an UNSET variable
    // would otherwise mean "enrich nothing" rather than "use the default".
    const rawMaxChunks = process.env.IMPACT_MAX_CHUNKS?.trim();
    const parsedMaxChunks = rawMaxChunks ? Number(rawMaxChunks) : Number.NaN;
    const MAX_CHUNKS =
      Number.isInteger(parsedMaxChunks) && parsedMaxChunks >= 0 ? parsedMaxChunks : 10;
    let processQueryFailed = false;
    let moduleQueryFailed = false;
    let enrichmentDegraded = false;
    let moduleClassificationFailed = false;

    // `skipEnrichment` (ambiguous #2129 per-candidate probes) bypasses the
    // process/module aggregation passes entirely — those probes need only the
    // count + a count-based risk, so paying the bounded-but-real enrichment cost
    // ~6× per ambiguous call is wasted. risk then derives from directCount /
    // total only (processCount/moduleCount stay 0), an acceptable approximation
    // for a disambiguation aid.
    if (impacted.length > 0 && !skipEnrichment) {
      // ── Process enrichment: batched chunking (bounded by MAX_CHUNKS) ─
      // Uses merged Cypher query (WITH + OPTIONAL MATCH) to fetch
      // process + entry point info in 1 round-trip per chunk. Converted to
      // parameterized queries to avoid manual string escaping and long query strings.
      const entryPointMap = new Map<
        string,
        {
          name: string;
          type: string;
          filePath: string;
          affected_process_count: number;
          total_hits: number;
          earliest_broken_step: number;
        }
      >();

      // Map process id -> entryPointId to allow fixing missing minStep values later
      const processToEntryPoint = new Map<string, string>();
      // Collect process ids where MIN(r.step) returned null so we can retry in batch
      const processesMissingMinStep = new Set<string>();

      let chunksProcessed = 0;
      for (const batch of chunk(impacted, CHUNK_SIZE)) {
        if (chunksProcessed >= MAX_CHUNKS) break;
        chunksProcessed++;
        const ids = batch.map((item) => String(item.id ?? ''));
        const params = membershipParams(ids);

        try {
          // Use parameterized list to avoid building long query strings
          const rows = await executeParameterized(
            repo.lbugPath,
            `
            MATCH (s)-[r:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p:Process)
            WHERE s.id IN $ids
            WITH p, COUNT(DISTINCT s.id) AS hits, MIN(r.step) AS minStep
                 ${params.riskIds ? ', MAX(CASE WHEN s.id IN $riskIds THEN 1 ELSE 0 END) AS riskHit' : ''}
            OPTIONAL MATCH (ep {id: p.entryPointId})
            RETURN p.id AS pId, p.heuristicLabel AS name, p.processType AS processType,
                   p.entryPointId AS entryPointId, hits, minStep, p.stepCount AS stepCount,
                   ep.name AS epName, labels(ep) AS epType, ep.filePath AS epFilePath
                   ${params.riskIds ? ', riskHit' : ''}
            ORDER BY pId
          `,
            params,
          ).catch((err) => {
            rethrowSymbolIdentityError(err);
            processQueryFailed = true;
            enrichmentDegraded = true;
            logQueryError('impact:process-chunk', err);
            return [];
          });

          for (const row of rows) {
            assertQueryIdentity(row, 'pId', 0, [
              ['name', 1],
              ['processType', 2],
              ['entryPointId', 3],
              ['epName', 7],
              ['epType', 8],
              ['epFilePath', 9],
            ]);
            const pId = row.pId ?? row[0];
            const epId = row.entryPointId ?? row[3] ?? row.pId ?? row[0];
            if (mixedMembership && (row.riskHit ?? row[10])) riskGroups.processes.add(epId);
            // Track mapping from process -> entryPoint so we can backfill missing minStep
            if (pId) processToEntryPoint.set(String(pId), String(epId));

            // Normalize epName: prefer epName, fall back to other columns, and
            // ensure we don't keep an empty string (labels(...) can return "").
            const epNameRaw = row.epName ?? row[7] ?? row.name ?? row[1] ?? 'unknown';
            const epName =
              typeof epNameRaw === 'string' && epNameRaw.trim().length > 0
                ? epNameRaw.trim()
                : 'unknown';

            // Normalize epType: labels(ep)[0] can return an empty string in
            // some DBs (LadybugDB). Using nullish coalescing (??) preserves
            // empty strings, which results in empty `type` values being
            // propagated. Treat empty-string labels as missing and fall back
            // to the next candidate or a sensible default.
            const epTypeRaw = row.epType ?? row[8] ?? '';
            const epType =
              typeof epTypeRaw === 'string' && epTypeRaw.trim().length > 0
                ? epTypeRaw.trim()
                : 'Function';

            const epFilePath = row.epFilePath ?? row[9] ?? '';
            const hits = row.hits ?? row[4] ?? 0;
            const minStep = row.minStep ?? row[5];
            // If the DB returned null for minStep, note the process id so we
            // can run a follow-up query using a different aggregation strategy.
            if (minStep === null || minStep === undefined) {
              if (pId) processesMissingMinStep.add(String(pId));
            }
            if (!entryPointMap.has(epId)) {
              entryPointMap.set(epId, {
                name: epName,
                type: epType,
                filePath: epFilePath,
                affected_process_count: 0,
                total_hits: 0,
                earliest_broken_step: Infinity,
              });
            }
            const ep = entryPointMap.get(epId)!;
            ep.affected_process_count += 1;
            ep.total_hits += hits;
            ep.earliest_broken_step = Math.min(ep.earliest_broken_step, minStep ?? Infinity);
          }
        } catch (e) {
          rethrowSymbolIdentityError(e);
          processQueryFailed = true;
          enrichmentDegraded = true;
          logQueryError('impact:process-chunk', e);
        }
      }

      // If some processes returned null minStep, try a batched follow-up query
      // using the full impacted id set. This handles older indexes or DBs
      // where MIN(r.step) can come back null even when step properties exist.
      if (processesMissingMinStep.size > 0) {
        try {
          const pIds = Array.from(processesMissingMinStep);
          const allImpactedIds = impacted.map((it) => String(it.id ?? ''));
          const missingRows = await executeParameterized(
            repo.lbugPath,
            `
            MATCH (s)-[r:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p:Process)
            WHERE p.id IN $pIds AND s.id IN $ids
            RETURN p.id AS pid, MIN(r.step) AS minStep
          `,
            { pIds, ids: allImpactedIds },
          ).catch((err) => {
            rethrowSymbolIdentityError(err);
            enrichmentDegraded = true;
            logQueryError('impact:process-chunk-backfill', err);
            return [];
          });

          for (const mr of missingRows) {
            assertQueryIdentity(mr, 'pid', 0, []);
            const pid = mr.pid ?? mr[0];
            const minStep = mr.minStep ?? mr[1];
            const epId = processToEntryPoint.get(String(pid));
            if (!epId) continue;
            const ep = entryPointMap.get(epId);
            if (!ep) continue;
            if (typeof minStep === 'number') {
              ep.earliest_broken_step = Math.min(ep.earliest_broken_step, minStep);
            }
          }
        } catch (e) {
          rethrowSymbolIdentityError(e);
          enrichmentDegraded = true;
          logQueryError('impact:process-chunk-backfill', e);
        }
      }

      // The walk can finish even when the enrichment budget covers only part of it.
      if (chunksProcessed * CHUNK_SIZE < impacted.length) enrichmentDegraded = true;

      // (total_hits, filePath, name) is NOT unique across distinct entry points —
      // two of them collide on all three in this repo alone (`step`, same file,
      // gitnexus-web/src/hooks/useSigma.ts) and equal `total_hits` is the norm —
      // so ties fell through to `Map` insertion order, i.e. raw row order (#2787
      // review F6). Sort the ENTRIES so the entry-point id (the map key) can close
      // the order, then project: the id stays out of the response payload.
      affectedProcesses = Array.from(entryPointMap.entries())
        .sort(
          ([aId, a], [bId, b]) =>
            b.total_hits - a.total_hits ||
            compareCodeUnits(a.filePath, b.filePath) ||
            compareCodeUnits(a.name, b.name) ||
            compareCodeUnits(aId, bId),
        )
        .map(([, ep]) => ({
          ...ep,
          earliest_broken_step:
            ep.earliest_broken_step === Infinity ? null : ep.earliest_broken_step,
        }));

      // Per-symbol process membership is populated post-pagination (see below)
      // so it covers exactly the symbols returned in byDepth, not a pre-capped
      // flat slice that could miss depth-2+ symbols when depth-1 is large.

      // ── Module enrichment: use same cap as process enrichment and parameterized queries
      const maxItems = Math.min(impacted.length, MAX_CHUNKS * CHUNK_SIZE);
      const cappedImpacted = impacted.slice(0, maxItems);
      const allIdsArr = cappedImpacted.map((i: any) => String(i.id ?? ''));
      const d1Items = (grouped[1] || []).slice(0, maxItems);
      const d1IdsArr = d1Items.map((i: any) => String(i.id ?? ''));

      // Chunked module enrichment: run the MEMBER_OF queries in chunks
      // to avoid large single queries or concurrent Kuzu calls that can
      // crash (SIGSEGV) on arm64 macOS; behavior preserves existing maxItems cap and returns equivalent aggregated results.
      const moduleHitsMap = new Map<string, number>();
      const directModuleSet = new Set<string>();

      // Rank the scoring population separately so a popular import-only community
      // cannot crowd out a real one. Both selections share the original round trip
      // and the 20-group cap, above every downstream risk threshold.
      const riskModuleQuery = mixedMembership
        ? `UNION ALL
           MATCH (s)-[:CodeRelation {type: 'MEMBER_OF'}]->(c:Community)
           WHERE s.id IN $riskIds
           RETURN DISTINCT c.heuristicLabel AS name, 0 AS hits, true AS forRisk
           ORDER BY name
           LIMIT 20`
        : '';
      // Helper to run a single module chunk and accumulate hits by name
      const runModuleChunk = async (idsChunk: string[]) => {
        if (!idsChunk || idsChunk.length === 0) return;
        const params = membershipParams(idsChunk);
        try {
          const rows = await executeParameterized(
            repo.lbugPath,
            `
            MATCH (s)-[:CodeRelation {type: 'MEMBER_OF'}]->(c:Community)
            WHERE s.id IN $ids
            RETURN c.heuristicLabel AS name, COUNT(DISTINCT s.id) AS hits
                   ${params.riskIds ? ', false AS forRisk' : ''}
            ORDER BY hits DESC, name
            LIMIT 20
            ${params.riskIds ? riskModuleQuery : ''}
          `,
            params,
          ).catch((err) => {
            rethrowSymbolIdentityError(err);
            moduleQueryFailed = true;
            enrichmentDegraded = true;
            logQueryError('impact:module-chunk', err);
            return [];
          });

          for (const r of rows) {
            assertIdentityFields(queryRowValue(r, 'name', 0));
            const name = r.name ?? r[0] ?? null;
            const hits = (r.hits ?? r[1]) || 0;
            if (!name) continue;
            if (mixedMembership && (r.forRisk ?? r[2])) riskGroups.modules.add(name);
            else moduleHitsMap.set(name, (moduleHitsMap.get(name) || 0) + hits);
          }
        } catch (e) {
          rethrowSymbolIdentityError(e);
          moduleQueryFailed = true;
          enrichmentDegraded = true;
          logQueryError('impact:module-chunk', e);
        }
      };

      // Run THIS query's chunks sequentially (safe on arm64 macOS). The rule is
      // specific to the #496 crash above, not a file-wide law: concurrent
      // queries are fine where each holds its own pooled connection (see the
      // batched detect_changes queries and ~15 other `Promise.all` call sites
      // here), so scope the claim rather than let it be read as one.
      for (const chunkIds of chunk(allIdsArr, CHUNK_SIZE)) {
        await runModuleChunk(chunkIds);
      }

      // Run direct module query similarly (distinct heuristic labels for depth-1 items)
      const runDirectModuleChunk = async (idsChunk: string[]) => {
        if (!idsChunk || idsChunk.length === 0) return;
        try {
          const rows = await executeParameterized(
            repo.lbugPath,
            `
            MATCH (s)-[:CodeRelation {type: 'MEMBER_OF'}]->(c:Community)
            WHERE s.id IN $ids
            RETURN DISTINCT c.heuristicLabel AS name
          `,
            { ids: idsChunk },
          ).catch((err) => {
            rethrowSymbolIdentityError(err);
            enrichmentDegraded = true;
            moduleClassificationFailed = true;
            logQueryError('impact:direct-module-chunk', err);
            return [];
          });
          for (const r of rows) {
            assertIdentityFields(queryRowValue(r, 'name', 0));
            const name = r.name ?? r[0] ?? null;
            if (name) directModuleSet.add(name);
          }
        } catch (e) {
          rethrowSymbolIdentityError(e);
          enrichmentDegraded = true;
          moduleClassificationFailed = true;
          logQueryError('impact:direct-module-chunk', e);
        }
      };

      // When the whole mixed walk is at depth one, every reported module is direct.
      // The aggregation has already answered that question for every displayed group.
      if (mixedMembership && directCount === impacted.length && !moduleQueryFailed) {
        for (const name of moduleHitsMap.keys()) directModuleSet.add(name);
      } else {
        for (const chunkIds of chunk(d1IdsArr, CHUNK_SIZE)) {
          await runDirectModuleChunk(chunkIds);
        }
      }

      // Build final moduleRows array from aggregated hits map, sorted & limited
      const moduleRows = Array.from(moduleHitsMap.entries())
        .map(([name, hits]) => ({ name, hits }))
        .sort((a, b) => b.hits - a.hits || compareCodeUnits(String(a.name), String(b.name)))
        .slice(0, 20);

      const directModuleRows = Array.from(directModuleSet).map((name) => ({ name }));

      // Build affectedModules in the same shape as original implementation
      const directModuleNameSet = new Set(directModuleRows.map((r: any) => r.name || r[0]));
      affectedModules = moduleRows.map((r: any) => {
        const name = r.name ?? r[0];
        const hits = r.hits ?? r[1] ?? 0;
        return {
          name,
          hits,
          impact: moduleClassificationFailed
            ? 'classification-unavailable'
            : directModuleNameSet.has(name)
              ? 'direct'
              : 'indirect',
        };
      });
    }

    // ── Route enrichment (#3402) ──────────────────────────────────────────
    // HTTP endpoints served by the target or any impacted symbol, read from
    // (handler)-[HANDLES_ROUTE]->Route. Reported, not traversed: HANDLES_ROUTE
    // stays out of the walk's relTypes. The Process path cannot stand in for
    // this — a handler only heads a Process when its call chain is 3+ steps and
    // it ranks in the repo-wide entry-point cap, so most handlers of a large
    // router would never surface.
    const routesById = new Map<string, Array<{ url: string; method?: string }>>();
    const affectedRoutes: Array<{ url: string; method?: string }> = [];
    if (!skipEnrichment) {
      const routeIds = [
        String(symId),
        ...impacted.map((item) => String(item.id ?? '')).filter(Boolean),
      ].slice(0, MAX_CHUNKS * CHUNK_SIZE);
      const seenRoutes = new Set<string>();
      for (const chunkIds of chunk(routeIds, CHUNK_SIZE)) {
        const rows = await executeParameterized(
          repo.lbugPath,
          `
          MATCH (h)-[:CodeRelation {type: 'HANDLES_ROUTE'}]->(route:Route)
          WHERE h.id IN $ids
          RETURN h.id AS hid, route.name AS url, route.method AS method
          ORDER BY url, method
        `,
          { ids: chunkIds },
        ).catch((err) => {
          rethrowSymbolIdentityError(err);
          enrichmentDegraded = true;
          logQueryError('impact:route-chunk', err);
          return [];
        });
        for (const row of rows) {
          assertSymbolIdentity(queryRowValue(row, 'hid', 0));
          assertIdentityFields(queryRowValue(row, 'url', 1), queryRowValue(row, 'method', 2));
          const hid = String(row.hid ?? row[0] ?? '');
          const url = row.url ?? row[1];
          if (!hid || typeof url !== 'string') continue;
          const method = row.method ?? row[2];
          const route = typeof method === 'string' && method ? { url, method } : { url };
          const list = routesById.get(hid);
          if (list) list.push(route);
          else routesById.set(hid, [route]);
          const key = `${route.method ?? ''} ${url}`;
          if (!seenRoutes.has(key)) {
            seenRoutes.add(key);
            affectedRoutes.push(route);
          }
        }
      }
    }

    // Risk scoring
    const processCount = affectedProcesses.length;
    const moduleCount = affectedModules.length;
    const unusedAxes = unusedAxesForImpactWalk({
      isFileTarget,
      skipEnrichment,
      maxChunks: MAX_CHUNKS,
      processQueryFailed,
      moduleQueryFailed,
      impactedCount: impacted.length,
      enrichmentTruncated:
        !skipEnrichment && MAX_CHUNKS > 0 && impacted.length > MAX_CHUNKS * CHUNK_SIZE,
    });
    // #3602: exclude IMPORTS-only nodes from risk tier for symbol targets.
    // File targets legitimately answer "who imports this file?" via IMPORTS edges.
    const tierImportsOnlyCount = isFileTarget ? 0 : importsOnlyCount;
    const tierImportsOnlyDirectCount = isFileTarget ? 0 : importsOnlyDirectCount;
    const { risk, riskSharedAxes, riskScale } = scoreImpactRisk({
      direction,
      directCount: directCount - tierImportsOnlyDirectCount,
      processCount: riskGroups?.processes.size ?? processCount,
      moduleCount: riskGroups?.modules.size ?? moduleCount,
      impactedCount: impacted.length - tierImportsOnlyCount,
      incompleteWalk,
      unusedAxes,
    });
    const traversalCapped = traversalCappedAtDepth !== undefined;

    // Build per-depth counts (always included, even in summaryOnly mode)
    const byDepthCounts: Record<number, number> = {};
    for (const [depth, items] of Object.entries(grouped)) {
      byDepthCounts[Number(depth)] = items.length;
    }

    // #1858 — await the epistemic boundary probe kicked off alongside the BFS
    // above. Additive: leaves impactedCount and every existing field untouched.
    const [targetEpistemic, beanMetadata, aopMetadata, traversalMetadata] = await Promise.all([
      epistemicPromise,
      beanMetadataPromise,
      aopMetadataPromise,
      traversalMetadataPromise,
    ]);
    // Every node whose callers this walk asked for: the target, then each
    // node it expanded. A barrier that dropped a call to any of them hid
    // callers this result would otherwise contain.
    const expandedNames = new Set<string>();
    if (checkCompetingBindings) {
      const nameById = new Map<string, string>([
        ...seedNames,
        [symId, String(sym.name || sym[1] || '')],
      ]);
      for (const item of impacted) {
        const id = String(item.id);
        if (!nameById.has(id)) nameById.set(id, String(item.name ?? ''));
      }
      for (const id of expandedOverloadIds) {
        const name = nameById.get(id);
        if (name) expandedNames.add(name);
      }
    }
    const withCompetingBindings =
      checkCompetingBindings && targetEpistemic.epistemic !== undefined
        ? mergeCompetingBindingBoundary(
            { ...targetEpistemic, epistemic: targetEpistemic.epistemic },
            probeCompetingBindingBoundaries(
              traversalMetadata?.competingBindingDrops,
              expandedNames,
              {
                traversalComplete,
                includeTests,
              },
            ),
          )
        : targetEpistemic;
    const epistemic =
      checkOverloads && withCompetingBindings.epistemic !== undefined
        ? mergeOverloadBoundary(
            { ...withCompetingBindings, epistemic: withCompetingBindings.epistemic },
            probeOverloadBoundaries(
              traversalMetadata?.unresolvedOverloads,
              expandedOverloadIds,
              direction,
              (site) => direction !== 'upstream' || includeTests || !isTestFilePath(site.filePath),
              traversalComplete,
            ),
          )
        : withCompetingBindings;

    function unresolvedRiskNote(): string {
      if (typeImportsIncomplete)
        return 'Some module imports could not be attributed to the target type from indexed source within the inspection limits. The observed callers are a lower bound.';
      if (traversalCapped)
        return (
          `Risk is unresolved because depth ${traversalCappedAtDepth} returned more than ` +
          `${IMPACT_FRONTIER_ROW_CAP} relationships and the walk stopped there. Observed ` +
          'counts are lower bounds; narrow the walk (relationTypes, maxDepth, minConfidence) ' +
          'before treating the change as safe.'
        );
      if (incompleteWalk)
        return 'Impact traversal was incomplete. The observed caller count is a lower bound. Retry impact before treating the change as safe.';
      if (processQueryFailed || moduleQueryFailed)
        return (
          'Risk is unresolved because process/module enrichment failed. Observed counts ' +
          'are lower bounds; retry impact before treating the change as safe.'
        );
      if (unusedAxes.some((axis) => axis.reason === 'enrichment-truncated'))
        return (
          'Risk is unresolved because process/module enrichment was truncated. Observed ' +
          'counts are lower bounds; retry with a higher IMPACT_MAX_CHUNKS before ' +
          'treating the change as safe.'
        );
      return (
        'No callers resolved. Absence of edges is not evidence the symbol is unused: ' +
        'a caller reaching it through a reference class this index does not record — ' +
        'plain-object property access, a bare-identifier read of a module-scope const — ' +
        'produces no edge to find. Confirm with a text search before treating the ' +
        'change as safe.'
      );
    }

    let riskNote: string | undefined;
    if (omittedNameOnlyCalls > 0) {
      riskNote = 'Calls resolved by name alone were omitted. The observed impact is a lower bound.';
    } else if (risk === 'UNKNOWN') {
      riskNote = unresolvedRiskNote();
    } else if (tierImportsOnlyCount > 0 || tierImportsOnlyDirectCount > 0) {
      riskNote =
        `Risk scoring excludes generic file-level imports (IMPORTS) for ${tierImportsOnlyDirectCount} of ${directCount} ` +
        `direct nodes and ${tierImportsOnlyCount} of ${impacted.length} nodes across all depths. ` +
        'Imports attributed to the target symbol count toward risk.';
    }

    const base = {
      target: {
        id: symId,
        name: sym.name || sym[1],
        type: symType || shownKind({ id: symId, type: '' }),
        filePath: sym.filePath || sym[2],
        ...(beanMetadata ? { bean: beanMetadata } : {}),
        ...(aopMetadata ? { aop: aopMetadata } : {}),
      },
      direction,
      impactedCount: impacted.length,
      risk,
      riskSharedAxes,
      riskScale,
      ...(riskNote && { riskNote }),
      ...epistemic,
      ...((typeImportsIncomplete || omittedNameOnlyCalls > 0) &&
        !opts.skipEpistemic && {
          epistemic: 'lower-bound',
          boundaries: [
            ...(epistemic.boundaries ?? []),
            ...(typeImportsIncomplete
              ? ['Indexed module imports could not all be attributed to the target type.']
              : []),
            ...(omittedNameOnlyCalls ? ['Calls resolved by name alone were omitted.'] : []),
          ],
        }),
      ...(omittedNameOnlyCalls > 0 && { omittedNameOnlyCalls }),
      ...((incompleteWalk || enrichmentDegraded) && { partial: true }),
      summary: {
        direct: directCount,
        processes_affected: processCount,
        modules_affected: moduleCount,
        ...(importsOnlyCount > 0 ? { imports_only: importsOnlyCount } : {}),
      },
      byDepthCounts,
      affected_processes: affectedProcesses,
      affected_modules: affectedModules,
      affected_routes: affectedRoutes,
    };

    if (summaryOnly) {
      return base;
    }

    // Apply limit/offset pagination per depth level.
    const paginatedGrouped: Record<number, any[]> = {};
    let anyTruncated = false;
    for (const [depth, items] of Object.entries(grouped)) {
      const total = items.length;
      const sliced = items.slice(paginationOffset, paginationOffset + paginationLimit);
      paginatedGrouped[Number(depth)] = sliced;
      if (paginationOffset > 0 || paginationOffset + paginationLimit < total) {
        anyTruncated = true;
      }
    }

    // ── Per-symbol process membership enrichment (post-pagination) ───────
    // Runs after paginatedGrouped is built so we enrich only the IDs that
    // actually appear in the response. This eliminates the false-empty
    // processes:[] case where a depth-2+ symbol's flat position in `impacted`
    // exceeded MAX_CHUNKS*CHUNK_SIZE even though it is returned by byDepth.
    // Also uses DISTINCT + MIN(r.step) per (symbol, process) pair to avoid
    // duplicate entries when a symbol has multiple STEP_IN_PROCESS edges.
    // Skipped entirely when `skipPerSymbolEnrichment` is set (group cross-repo
    // fan-out, which consumes byDepth but not byDepth[].processes); the
    // attach-loop below still stamps an empty processes:[] for shape stability.
    let perSymbolEnrichmentCapped = false;
    if (affectedProcesses.length > 0 && !skipPerSymbolEnrichment) {
      // Collect unique IDs from the paginated result in one pass.
      const pageIds = new Set<string>();
      for (const items of Object.values(paginatedGrouped)) {
        for (const it of items) {
          const id = String(it.id ?? '');
          if (id) pageIds.add(id);
        }
      }
      // Bound the enrichment to the same ceiling as the aggregation pass
      // (MAX_CHUNKS * CHUNK_SIZE) so a large paginated page cannot trigger
      // unbounded DB round-trips (DoD 2.6). When capped, mark the result
      // partial so callers know some returned symbols may carry an empty
      // processes:[] that is a cap artifact, not a true absence.
      const maxPageIds = MAX_CHUNKS * CHUNK_SIZE;
      let pageIdArr = Array.from(pageIds);
      if (pageIdArr.length > maxPageIds) {
        pageIdArr = pageIdArr.slice(0, maxPageIds);
        perSymbolEnrichmentCapped = true;
      }
      for (const chunkIds of chunk(pageIdArr, CHUNK_SIZE)) {
        try {
          const rows = await executeParameterized(
            repo.lbugPath,
            `
            MATCH (s)-[r:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p:Process)
            WHERE s.id IN $ids
            RETURN s.id AS sid, p.id AS pid, p.heuristicLabel AS pName,
                   p.processType AS pType, MIN(r.step) AS step
          `,
            { ids: chunkIds },
          ).catch((err) => {
            rethrowSymbolIdentityError(err);
            return [];
          });
          for (const row of rows) {
            assertQueryIdentity(row, 'sid', 0, []);
            assertQueryIdentity(row, 'pid', 1, [
              ['pName', 2],
              ['pType', 3],
            ]);
            const sid = row.sid ?? row[0];
            if (!sid) continue;
            const procEntry = {
              id: String(row.pid ?? row[1] ?? ''),
              label: String(row.pName ?? row[2] ?? ''),
              processType: String(row.pType ?? row[3] ?? ''),
              step: Number(row.step ?? row[4] ?? -1),
            };
            const list = perSymbolProcesses.get(String(sid));
            if (list) list.push(procEntry);
            else perSymbolProcesses.set(String(sid), [procEntry]);
          }
        } catch (e) {
          rethrowSymbolIdentityError(e);
          logQueryError('impact:per-symbol-process-chunk', e);
        }
      }
    }

    // The engine returns these rows in any order, and the same call answered with
    // the processes of a symbol swapped. Sort here, as the BFS does (#2787).
    for (const list of perSymbolProcesses.values()) {
      list.sort((x, y) => compareCodeUnits(x.id, y.id));
    }

    // Attach processes field to each paginated item.
    for (const items of Object.values(paginatedGrouped)) {
      for (const it of items) {
        it.processes = perSymbolProcesses.get(String(it.id)) ?? [];
        const routes = routesById.get(String(it.id));
        if (routes) it.routes = routes;
      }
    }

    return {
      ...base,
      // Surface partial if the per-symbol enrichment was capped, even when the
      // BFS traversal itself completed — some returned symbols may carry an
      // empty processes:[] that is a cap artifact rather than a true absence.
      ...(perSymbolEnrichmentCapped && { partial: true }),
      ...(anyTruncated && {
        pagination: {
          ...(Number.isFinite(paginationLimit) && { limit: paginationLimit }),
          offset: paginationOffset,
          truncated: true,
        },
      }),
      byDepth: paginatedGrouped,
    };
  }

  /**
   * UID-based impact for cross-repo fan-out. Same result shape as `impact`.
   * Returns null if the repo is unknown, the UID is missing, or analysis fails.
   */
  async impactByUid(
    repoId: string,
    uid: string,
    direction: string,
    opts: {
      maxDepth: number;
      relationTypes: string[];
      minConfidence: number;
      includeTests: boolean;
      signal?: AbortSignal;
    },
  ): Promise<any | null> {
    // Honor an already-aborted signal at the entry boundary as a fast
    // path. Cooperative cancellation inside _runImpactBFS is out of
    // scope — the caller's Promise.race against the same signal
    // resolves the await regardless of how long this body runs.
    if (opts.signal?.aborted) return null;
    let repo: RepoHandle | undefined;
    try {
      await this.refreshRepos();
      // Fetch the resolved handle BEFORE init and pass it through, so a
      // concurrent refresh can't remap the id to a different clone (#2067).
      repo = this.repos.get(repoId);
      if (repo) await this.ensureInitialized(repo);
    } catch {
      return null;
    }
    if (!repo) return null; // unknown repo → null (preserves contract)

    const dir: 'upstream' | 'downstream' = direction === 'downstream' ? 'downstream' : 'upstream';

    let rows: any[];
    try {
      // determinism: probe — PK-anchored singleton. $uid is a node primary key, so at most one row can match.
      rows = await executeParameterized(
        repo.lbugPath, // pool keyed by the resolved clone's path, not the id
        `MATCH (n) WHERE n.id = $uid
         RETURN n.id AS id, n.name AS name, n.filePath AS filePath, labels(n) AS type
         LIMIT 1`,
        { uid },
      );
    } catch {
      return null;
    }
    if (!rows?.length) return null;

    const sym = rows[0];
    const labelRaw = sym.type ?? sym[3];
    const symType =
      typeof labelRaw === 'string' && labelRaw.trim().length > 0 ? labelRaw.trim() : '';

    const { relationTypes } = selectRelationTypes(opts.relationTypes, UID_IMPACT_RELATION_TYPES);

    try {
      assertSymbolIdentity(sym.id ?? sym[0], uid);
      // skipPerSymbolEnrichment suppresses ONLY the per-symbol STEP_IN_PROCESS
      // enrichment pass while preserving byDepth. Group-mode cross-repo fan-out
      // may fan across many repos; the per-symbol pass adds up to MAX_CHUNKS
      // extra round-trips per repo, which is unacceptable at group scale. But
      // cross-impact fan-out DOES consume byDepth (cross-impact.ts reads
      // fan.byDepth to populate group by_depth), so summaryOnly would wrongly
      // drop it. Group callers do not consume byDepth[].processes, so skipping
      // only that enrichment is the correct, targeted suppression.
      return await this._runImpactBFS(repo, sym, symType, dir, {
        maxDepth: opts.maxDepth,
        relationTypes,
        includeTests: opts.includeTests,
        minConfidence: opts.minConfidence,
        skipPerSymbolEnrichment: true,
        // Group cross-repo fan-out consumes only byDepth (cross-impact.ts), not
        // the #1858 epistemic/boundaries fields — computing them per neighbor is
        // dead work on the highest-volume path, so suppress them here too.
        skipEpistemic: true,
        hasExplicitRelationTypes: opts.relationTypes.length > 0,
      });
    } catch {
      return null;
    }
  }

  private handleGroupTool(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'group_list':
        return this.groupList(params);
      case 'group_sync':
        return this.groupSync(params);
      default:
        throw new Error(
          `Unknown group tool: ${method}. Removed tools: use repo "@<groupName>" on impact, query, or context (optional "/<memberPath>"), or MCP resources.`,
        );
    }
  }

  /**
   * Dispatch impact/query/context when `repo` is `@groupName` or `@groupName/memberPath`
   * (group mode — not the global indexed-repo `repo` parameter).
   */
  private async callToolAtGroupRepo(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    await this.refreshRepos();

    if (
      params.service !== undefined &&
      params.service !== null &&
      String(params.service).trim() === ''
    ) {
      return { error: 'service must not be an empty string' };
    }

    const raw = String(params.repo).slice(1);
    const slash = raw.indexOf('/');
    const groupName = (slash === -1 ? raw : raw.slice(0, slash)).trim();
    const memberRest = slash === -1 ? undefined : raw.slice(slash + 1).trim() || undefined;

    const resolved = await resolveAtGroupMemberRepoPath(groupName, memberRest);
    if (resolved.ok === false) return { error: resolved.error };

    const svc = this.getGroupService();
    if (method === 'trace') {
      // Cross-repo trace resolves `from`/`to` across ALL members (it does not
      // anchor on a single member like impact/query/context), so the member
      // path in `@group/path` is advisory here — `resolved` above still
      // validates that the group exists. groupTrace owns cross-member
      // resolution and the single-boundary bridge crossing.
      const traceArgs: Record<string, unknown> = { name: groupName };
      if (params.from !== undefined) traceArgs.from = params.from;
      if (params.to !== undefined) traceArgs.to = params.to;
      if (params.from_uid !== undefined) traceArgs.from_uid = params.from_uid;
      if (params.to_uid !== undefined) traceArgs.to_uid = params.to_uid;
      if (params.from_file !== undefined) traceArgs.from_file = params.from_file;
      if (params.to_file !== undefined) traceArgs.to_file = params.to_file;
      if (params.maxDepth !== undefined) traceArgs.maxDepth = params.maxDepth;
      if (params.crossDepth !== undefined) traceArgs.crossDepth = params.crossDepth;
      if (params.includeTests !== undefined) traceArgs.includeTests = params.includeTests;
      if (params.pdg !== undefined) traceArgs.pdg = params.pdg;
      if (params.limit !== undefined) traceArgs.limit = params.limit;
      return svc.groupTrace(traceArgs);
    }
    if (method === 'impact') {
      // KTD5/KTD12 — validate `mode` at the group-forward boundary too (the
      // JSON-schema enum is advisory). An invalid mode errors; `mode:'pdg'` is
      // rejected for @group targets because PDG impact is single-repo and
      // intra-procedural — there is no cross-repo dependence graph to walk.
      // Rejecting here (before groupImpact) is the KTD12 @group hard error.
      const groupModeResult = validateImpactMode(params.mode);
      if ('error' in groupModeResult) return { error: groupModeResult.error };
      if (groupModeResult.mode === 'pdg') {
        // @group reject: no single-repo symbol is ever resolved on the group path,
        // so the envelope carries the partial-but-typed target (PdgImpactTarget).
        // Routed through the typed builder so this exit is a PdgImpactResult union
        // member, never a bare { error } object.
        const groupRejectTarget: PdgImpactTarget = { name: String(params.target ?? '') };
        const pdgErr: PdgImpactErrorResult = makePdgImpactErrorResult({
          mode: 'pdg',
          error:
            "mode:'pdg' is not supported for @group targets — PDG impact is " +
            'single-repo and intra-procedural. Run pdg impact against an ' +
            'individual indexed repository instead.',
          target: groupRejectTarget,
          direction: (params.direction === 'downstream' ? 'downstream' : 'upstream') as
            | 'upstream'
            | 'downstream',
        });
        return pdgErr;
      }
      const impactArgs: Record<string, unknown> = {
        name: groupName,
        repo: resolved.repoPath,
        target: params.target,
        direction: params.direction,
      };
      // Forward the target-selector params like the trace branch above.
      // @group impact used to drop target_uid/file_path/kind here, so a name
      // shared by same-named Api/Impl/Controller layers resolved ambiguously
      // in the member repo and the documented "re-call with target_uid"
      // disambiguation loop (impact tool schema) never worked in group mode.
      if (typeof params.target_uid === 'string') impactArgs.target_uid = params.target_uid;
      if (typeof params.file_path === 'string') impactArgs.file_path = params.file_path;
      if (typeof params.kind === 'string') impactArgs.kind = params.kind;
      if (params.maxDepth !== undefined) impactArgs.maxDepth = params.maxDepth;
      if (params.crossDepth !== undefined) impactArgs.crossDepth = params.crossDepth;
      if (params.relationTypes !== undefined) impactArgs.relationTypes = params.relationTypes;
      if (params.includeTests !== undefined) impactArgs.includeTests = params.includeTests;
      if (params.minConfidence !== undefined) impactArgs.minConfidence = params.minConfidence;
      if (params.service !== undefined && params.service !== null)
        impactArgs.service = params.service;
      if (typeof params.subgroup === 'string') impactArgs.subgroup = params.subgroup;
      if (params.timeoutMs !== undefined) impactArgs.timeoutMs = params.timeoutMs;
      if (params.timeout !== undefined) impactArgs.timeout = params.timeout;
      // limit/offset/summaryOnly are not forwarded to group-mode impact:
      // runGroupImpact uses GROUP_LOCAL_PHASE_LIMIT internally for UID
      // collection and does not re-paginate the local result yet.
      return svc.groupImpact(impactArgs);
    }
    if (method === 'query') {
      const queryArgs: Record<string, unknown> = {
        name: groupName,
        // #2175: resolve the search_query alias here (new name wins, same rule as the
        // local query() handler) so the group path is self-contained and does not depend
        // on params being normalized upstream. groupQuery() reads `query`.
        query: resolveAliasString(params.search_query, params.query),
      };
      if (typeof params.task_context === 'string') queryArgs.task_context = params.task_context;
      if (typeof params.goal === 'string') queryArgs.goal = params.goal;
      if (typeof params.limit === 'number') queryArgs.limit = params.limit;
      if (typeof params.max_symbols === 'number') queryArgs.max_symbols = params.max_symbols;
      if (params.include_content !== undefined) queryArgs.include_content = params.include_content;
      if (params.chain_depth !== undefined) queryArgs.chain_depth = params.chain_depth;
      if (params.service !== undefined && params.service !== null)
        queryArgs.service = params.service;
      if (memberRest !== undefined) {
        queryArgs.subgroup = memberRest;
        queryArgs.subgroupExact = true;
      }
      return svc.groupQuery(queryArgs);
    }
    if (method === 'context') {
      const targetSym =
        typeof params.target === 'string' && params.target.trim() !== ''
          ? params.target.trim()
          : typeof params.name === 'string' && params.name.trim() !== ''
            ? params.name.trim()
            : undefined;
      const contextArgs: Record<string, unknown> = {
        name: groupName,
        target: targetSym,
      };
      if (typeof params.uid === 'string') contextArgs.uid = params.uid;
      if (typeof params.file_path === 'string') contextArgs.file_path = params.file_path;
      if (typeof params.kind === 'string') contextArgs.kind = params.kind;
      if (params.include_content !== undefined)
        contextArgs.include_content = params.include_content;
      if (params.chain_depth !== undefined) contextArgs.chain_depth = params.chain_depth;
      if (params.service !== undefined && params.service !== null)
        contextArgs.service = params.service;
      if (memberRest !== undefined) {
        contextArgs.subgroup = memberRest;
        contextArgs.subgroupExact = true;
      }
      return svc.groupContext(contextArgs);
    }
    throw new Error(`Internal: unsupported group-repo tool ${method}`);
  }

  private async groupList(params: Record<string, unknown>): Promise<unknown> {
    return this.getGroupService().groupList(params);
  }

  private async groupSync(params: Record<string, unknown>): Promise<unknown> {
    return this.getGroupService().groupSync(params);
  }

  /**
   * MCP resource body for `gitnexus://group/{name}/contracts` (Issue #794).
   */
  async readGroupContractsResource(
    groupName: string,
    filter: { type?: string; repo?: string; unmatchedOnly?: boolean },
  ): Promise<string> {
    try {
      const params: Record<string, unknown> = { name: groupName };
      if (filter.type !== undefined) params.type = filter.type;
      if (filter.repo !== undefined) params.repo = filter.repo;
      if (filter.unmatchedOnly === true) params.unmatchedOnly = true;
      const raw = await this.getGroupService().groupContracts(params);
      return LocalBackend.formatGroupResourcePayload(raw);
    } catch (e) {
      return `error: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  /**
   * MCP resource body for `gitnexus://group/{name}/status` (Issue #794).
   */
  async readGroupStatusResource(groupName: string): Promise<string> {
    try {
      const raw = await this.getGroupService().groupStatus({ name: groupName });
      return LocalBackend.formatGroupResourcePayload(raw);
    } catch (e) {
      return `error: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  private static formatGroupResourcePayload(raw: unknown): string {
    if (raw && typeof raw === 'object' && 'error' in raw) {
      const err = (raw as { error?: unknown }).error;
      if (typeof err === 'string' && err.length > 0) {
        return `error: ${err}`;
      }
    }
    return JSON.stringify(raw, null, 2);
  }

  /**
   * Fetch Route nodes with their consumers in a single query.
   * Shared by routeMap and shapeCheck to avoid N+1 query patterns.
   */
  private async fetchRoutesWithConsumers(
    repoId: string,
    routeFilter: string,
    params: Record<string, string>,
  ): Promise<
    Array<{
      id: string;
      name: string;
      method: string | null;
      filePath: string;
      responseKeys: string[] | null;
      errorKeys: string[] | null;
      middleware: string[] | null;
      runtimeConfirmed: boolean;
      runtimeSource: string | null;
      runtimeStatus: string | null;
      unverifiedConsumers: number;
      consumers: Array<{
        name: string;
        filePath: string;
        accessedKeys?: string[];
        fetchCount?: number;
        viaSymbolIds?: string[];
      }>;
    }>
  > {
    const routeQuery = (optionalColumns: string) => `
      MATCH (n:Route)
      WHERE n.id STARTS WITH 'Route:' ${routeFilter}
      OPTIONAL MATCH (consumer)-[r:CodeRelation]->(n)
      WHERE r.type = 'FETCHES'
      RETURN n.id AS routeId, n.name AS routeName, n.filePath AS handlerFile,
             n.responseKeys AS responseKeys, n.errorKeys AS errorKeys, n.middleware AS middleware,
             consumer.name AS consumerName, consumer.filePath AS consumerFile,
             r.reason AS fetchReason, n.method AS method${optionalColumns}
    `;
    const runtimeColumns =
      ', n.runtimeConfirmed AS runtimeConfirmed, n.runtimeSource AS runtimeSource, n.runtimeStatus AS runtimeStatus';
    // Newest columns first: an older index lacks `unverifiedConsumers`, an
    // older one still the runtime evidence.
    const queries = [
      `${runtimeColumns}, n.unverifiedConsumers AS unverifiedConsumers`,
      runtimeColumns,
      '',
    ].map(routeQuery);
    let rows;
    for (const [attempt, query] of queries.entries()) {
      try {
        rows = await executeParameterized(repoId, query, params);
        break;
      } catch (error) {
        if (attempt === queries.length - 1 || !isMissingRouteOptionalPropertyError(error)) {
          throw error;
        }
      }
    }

    // Strip wrapping quotes from DB array elements — CSV COPY stores ['key'] which
    // LadybugDB may return as "'key'" rather than "key"
    const stripQuotes = (keys: string[] | null): string[] | null =>
      keys ? keys.map((k) => k.replace(/^['"]|['"]$/g, '')) : null;

    const routeMap = new Map<
      string,
      {
        id: string;
        name: string;
        method: string | null;
        filePath: string;
        responseKeys: string[] | null;
        errorKeys: string[] | null;
        middleware: string[] | null;
        runtimeConfirmed: boolean;
        runtimeSource: string | null;
        runtimeStatus: string | null;
        unverifiedConsumers: number;
        consumers: Array<{
          name: string;
          filePath: string;
          accessedKeys?: string[];
          fetchCount?: number;
          viaSymbolIds?: string[];
        }>;
      }
    >();
    for (const row of rows) {
      const id = row.routeId ?? row[0];
      const name = row.routeName ?? row[1];
      const filePath = row.handlerFile ?? row[2];
      const responseKeys = stripQuotes(row.responseKeys ?? row[3] ?? null);
      const errorKeys = stripQuotes(row.errorKeys ?? row[4] ?? null);
      const middleware = stripQuotes(row.middleware ?? row[5] ?? null);
      const consumerName = row.consumerName ?? row[6];
      const consumerFile = row.consumerFile ?? row[7];
      const fetchReason: string | null = row.fetchReason ?? row[8] ?? null;
      // Verb is the literal '*' for method-agnostic routes (Django function
      // views) and absent (null) for method-less routes (filesystem, Laravel
      // resource). Appended last in RETURN so positional fallbacks for the
      // consumer/reason columns above stay stable.
      const method: string | null = row.method ?? row[9] ?? null;
      const runtimeConfirmed = (row.runtimeConfirmed ?? row[10]) === true;
      const runtimeSource: string | null = row.runtimeSource ?? row[11] ?? null;
      const runtimeStatus: string | null = row.runtimeStatus ?? row[12] ?? null;
      const unverifiedConsumers = Number(row.unverifiedConsumers ?? row[13] ?? 0);

      if (!routeMap.has(id)) {
        routeMap.set(id, {
          id,
          name,
          method,
          filePath,
          responseKeys,
          errorKeys,
          middleware,
          runtimeConfirmed,
          runtimeSource,
          runtimeStatus,
          unverifiedConsumers,
          consumers: [],
        });
      }
      if (consumerName && consumerFile) {
        // Parse accessed keys from reason field:
        // "fetch-url-match|keys:data,pagination|fetches:3|via:Function:src/api.ts:getGrants"
        let accessedKeys: string[] | undefined;
        let fetchCount: number | undefined;
        let viaSymbolIds: string[] | undefined;
        if (fetchReason) {
          const keysMatch = fetchReason.match(/\|keys:([^|]+)/);
          if (keysMatch) {
            accessedKeys = keysMatch[1].split(',').filter((k) => k.length > 0);
          }
          const fetchesMatch = fetchReason.match(/\|fetches:(\d+)/);
          if (fetchesMatch) {
            fetchCount = parseInt(fetchesMatch[1], 10);
          }
          // One field per requesting function (#3644); an id may hold any
          // character but the separator.
          const via = [...fetchReason.matchAll(/\|via:([^|]+)/g)].map((m) => m[1]);
          if (via.length > 0) viaSymbolIds = via;
        }
        routeMap.get(id)!.consumers.push({
          name: consumerName,
          filePath: consumerFile,
          ...(accessedKeys ? { accessedKeys } : {}),
          ...(fetchCount && fetchCount > 1 ? { fetchCount } : {}),
          ...(viaSymbolIds ? { viaSymbolIds } : {}),
        });
      }
    }

    return [...routeMap.values()];
  }

  /**
   * Batch-fetch execution flows linked to a set of Route or Tool nodes.
   * Single query instead of N+1.
   */
  private async fetchLinkedFlowsBatch(
    repoId: string,
    nodeIds: string[],
  ): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    if (nodeIds.length === 0) return result;
    try {
      // Use list_contains to filter at DB level instead of fetching all and filtering in memory
      const rows = await executeParameterized(
        repoId,
        `
        MATCH (source)-[r:CodeRelation]->(proc:Process)
        WHERE r.type = 'ENTRY_POINT_OF'
          AND list_contains($nodeIds, source.id)
        RETURN source.id AS sourceId, proc.label AS name
      `,
        { nodeIds },
      );
      for (const row of rows) {
        const sourceId = row.sourceId ?? row[0];
        const name = row.name ?? row[1];
        if (!name) continue;
        let list = result.get(sourceId);
        if (!list) {
          list = [];
          result.set(sourceId, list);
        }
        list.push(name);
      }
    } catch {
      /* no ENTRY_POINT_OF edges yet */
    }
    return result;
  }

  /**
   * Callers of the requesting functions a route's FETCHES reasons name, one
   * CALLS hop up, keyed by the requesting function's id (#3644). One query for
   * every route in the report. `undefined` when the query fails, so the caller
   * leaves the field out rather than reporting an empty list it did not verify.
   */
  private async fetchRequestFunctionCallers(
    repoId: string,
    viaIds: string[],
  ): Promise<Map<string, RequestFunctionCaller[]> | undefined> {
    const result = new Map<string, RequestFunctionCaller[]>();
    if (viaIds.length === 0) return result;
    try {
      const rows = await executeParameterized(
        repoId,
        `
        MATCH (caller)-[r:CodeRelation]->(via)
        WHERE r.type = 'CALLS' AND list_contains($viaIds, via.id)
          AND (r.reason IS NULL OR r.reason <> $fallback)
        RETURN DISTINCT via.id AS viaId, via.name AS viaName,
               caller.name AS callerName, caller.filePath AS callerFile
      `,
        { viaIds, fallback: GLOBAL_NAME_FALLBACK_REASON },
      );
      for (const row of rows) {
        const viaId = row.viaId ?? row[0];
        const viaName = row.viaName ?? row[1];
        const name = row.callerName ?? row[2];
        const filePath = row.callerFile ?? row[3];
        if (!viaId || !viaName || !name || !filePath) continue;
        let list = result.get(viaId);
        if (!list) {
          list = [];
          result.set(viaId, list);
        }
        list.push({ viaId, viaName, name, filePath });
      }
    } catch (e) {
      logQueryError('api_impact:indirect-consumers', e);
      return undefined;
    }
    return result;
  }

  /**
   * Same predicate as HTTP `getSourceAvailability`: full retention plus a live
   * checkout. Meta is the graph directory so a published shared-store commit
   * still carries `contentRetention`. Wording matches HTTP 410.
   */
  private async fullSourceUnavailable(repo: RepoHandle): Promise<{
    error: string;
    code: 'source-unavailable';
    reason: 'content-retention' | 'checkout-missing';
  } | null> {
    const meta = await this.readToolMetadata(repo);
    const retention = contentRetentionFromMeta(meta);
    const checkoutIsDir = retention === 'full' ? await checkoutIsDirectory(repo.repoPath) : false;
    if (isFullSourceAvailable(retention, checkoutIsDir)) return null;
    const reason = retention !== 'full' ? 'content-retention' : 'checkout-missing';
    const because = reason === 'content-retention' ? 'content retention' : 'source checkout';
    return {
      error: `Full source is unavailable because the ${because} is unavailable.`,
      code: 'source-unavailable',
      reason,
    };
  }

  /**
   * MCP read_file — repo-contained checkout read with an optional 0-indexed
   * line slice. The realpath re-check matches GET /api/file. The lexical
   * barrier stays inline for CodeQL and is narrowed to the `..` segment, so
   * a file named `..config` is not a traversal. ENOENT is file-not-found
   * only after the checkout directory is known to exist.
   */
  private async readFile(
    repo: RepoHandle,
    params: { path?: unknown; startLine?: unknown; endLine?: unknown; maxLines?: unknown },
  ): Promise<any> {
    const rawPath = params?.path;
    if (typeof rawPath !== 'string' || rawPath === '') {
      return { error: 'Missing required argument "path" (repo-relative file path).' };
    }
    const unavailable = await this.fullSourceUnavailable(repo);
    if (unavailable) return unavailable;
    const toInteger = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : undefined;
    const startLine = toInteger(params?.startLine);
    const endLine = toInteger(params?.endLine);
    if (endLine !== undefined && startLine === undefined) {
      return { error: '"endLine" requires "startLine".' };
    }
    const repoRoot = path.resolve(repo.repoPath);
    const fullPath = path.resolve(repoRoot, rawPath);
    const fullRel = path.relative(repoRoot, fullPath);
    // `startsWith('..')` is the CodeQL path-injection sanitizer. Narrow it to
    // the `..` segment so a repo file named `..config` is not a traversal.
    if (
      path.isAbsolute(fullRel) ||
      (fullRel.startsWith('..') && (fullRel === '..' || fullRel.startsWith(`..${path.sep}`)))
    ) {
      return { error: 'Path traversal denied.' };
    }
    let realRoot: string;
    let realFull: string;
    try {
      [realRoot, realFull] = await Promise.all([fs.realpath(repoRoot), fs.realpath(fullPath)]);
    } catch (err: any) {
      if (err?.code === 'ENOENT') return { error: `File not found: ${rawPath}` };
      throw err;
    }
    const realRel = path.relative(realRoot, realFull);
    if (realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
      return { error: 'Path traversal denied.' };
    }
    const raw = await fs.readFile(realFull, 'utf-8');
    const lines = raw.split('\n');
    if (startLine !== undefined) {
      if (endLine !== undefined && endLine < 0) {
        return { error: '"endLine" must be an integer >= 0.' };
      }
      const start = Math.max(0, startLine);
      const end = endLine !== undefined ? Math.min(lines.length, endLine + 1) : lines.length;
      return {
        path: fullRel,
        content: lines.slice(start, end).join('\n'),
        startLine: start,
        endLine: end - 1,
        totalLines: lines.length,
      };
    }
    const requestedMaxLines = toInteger(params?.maxLines);
    if (requestedMaxLines !== undefined && requestedMaxLines < 0) {
      return { error: '"maxLines" must be an integer >= 0 (0 = no cap).' };
    }
    const maxLines = requestedMaxLines ?? READ_FILE_DEFAULT_MAX_LINES;
    if (maxLines > 0 && lines.length > maxLines) {
      return {
        path: fullRel,
        content: lines.slice(0, maxLines).join('\n'),
        startLine: 0,
        endLine: maxLines - 1,
        totalLines: lines.length,
        truncated: true,
        suggestion: 'Re-issue with startLine/endLine for the window you need.',
      };
    }
    return { path: fullRel, content: raw, totalLines: lines.length };
  }

  /**
   * MCP grep — HTTP GET /api/grep twin. The file list is indexed File nodes
   * that still have content; bytes come from the live checkout (same worker).
   * Fails like HTTP 410 when full source is unavailable instead of returning
   * an empty hit list.
   */
  private async grep(
    repo: RepoHandle,
    params: {
      pattern?: unknown;
      fileFilter?: unknown;
      limit?: unknown;
      caseSensitive?: unknown;
      literal?: unknown;
    },
  ): Promise<any> {
    const unavailable = await this.fullSourceUnavailable(repo);
    if (unavailable) return unavailable;
    await this.ensureInitialized(repo);
    let parsed;
    try {
      parsed = parseGrepQuery({
        pattern: params?.pattern,
        fileFilter: params?.fileFilter,
        limit: params?.limit,
        caseSensitive: params?.caseSensitive,
        literal: params?.literal,
      });
    } catch (err: any) {
      return { error: err?.message || 'Invalid grep query.' };
    }
    const fileRows: Array<{ filePath?: string }> = await executeQuery(
      repo.lbugPath,
      `MATCH (n:File) WHERE n.content IS NOT NULL RETURN n.filePath AS filePath`,
    );
    const filePaths: string[] = [];
    for (const row of fileRows) {
      const filePath: string = row.filePath || '';
      if (parsed.fileFilter && !filePath.toLowerCase().includes(parsed.fileFilter)) continue;
      filePaths.push(filePath);
    }
    // The shared scanner only checks a lexical prefix, then readFile follows
    // symlinks. Drop paths whose realpath leaves the checkout, same as read_file.
    const repoRoot = path.resolve(repo.repoPath);
    const realRoot = await fs.realpath(repoRoot);
    const containedPaths: string[] = [];
    for (const filePath of filePaths) {
      const fullPath = path.resolve(repoRoot, filePath);
      const fullRel = path.relative(repoRoot, fullPath);
      if (
        path.isAbsolute(fullRel) ||
        (fullRel.startsWith('..') && (fullRel === '..' || fullRel.startsWith(`..${path.sep}`)))
      ) {
        continue;
      }
      let realFull: string;
      try {
        realFull = await fs.realpath(fullPath);
      } catch {
        continue;
      }
      const realRel = path.relative(realRoot, realFull);
      if (realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
        continue;
      }
      containedPaths.push(filePath);
    }
    const { results, timedOut } = await runGrepScanInWorker({
      repoRoot,
      filePaths: containedPaths,
      pattern: parsed.regex.source,
      flags: parsed.regex.flags,
      // One hit more than asked for tells a cut list from a complete one.
      limit: parsed.limit + 1,
      deadlineMs: Date.now() + GREP_TIME_BUDGET_MS,
    });
    if (results.length <= parsed.limit && !timedOut) return { results };

    const page = results.slice(0, parsed.limit);
    const truncated = results.length > parsed.limit;
    if (timedOut) {
      return {
        results: page,
        ...(truncated ? { truncated: true } : {}),
        timedOut: true,
        suggestion:
          'Wall-clock budget expired — re-issue narrower (fileFilter or a tighter pattern).',
      };
    }
    return {
      results: page,
      truncated: true,
      suggestion:
        parsed.limit < GREP_MAX_LIMIT
          ? `More lines match — re-issue with a higher limit (max ${GREP_MAX_LIMIT}) or narrower (fileFilter or a tighter pattern).`
          : 'More lines match — re-issue narrower (fileFilter or a tighter pattern).',
    };
  }

  private async routeMap(repo: RepoHandle, params: { route?: string }): Promise<any> {
    await this.ensureInitialized(repo);

    const routeFilter = params.route ? `AND n.name CONTAINS $route` : '';
    const queryParams = params.route ? { route: params.route } : {};
    const routes = await this.fetchRoutesWithConsumers(repo.lbugPath, routeFilter, queryParams);

    if (routes.length === 0) {
      return {
        routes: [],
        total: 0,
        message: params.route
          ? `No routes matching "${params.route}"`
          : 'No routes found in this project.',
      };
    }

    const flowMap = await this.fetchLinkedFlowsBatch(
      repo.lbugPath,
      routes.map((r) => r.id),
    );

    return {
      routes: routes.map((r) => ({
        route: r.name,
        method: r.method,
        handler: r.filePath,
        runtimeEvidence: routeRuntimeEvidence(r),
        middleware: r.middleware || [],
        consumers: r.consumers,
        flows: flowMap.get(r.id) || [],
      })),
      total: routes.length,
    };
  }

  private async shapeCheck(repo: RepoHandle, params: { route?: string }): Promise<any> {
    await this.ensureInitialized(repo);

    const routeFilter = params.route ? `AND n.name CONTAINS $route` : '';
    const queryParams = params.route ? { route: params.route } : {};
    const allRoutes = await this.fetchRoutesWithConsumers(repo.lbugPath, routeFilter, queryParams);

    const results = allRoutes
      .filter(
        (r) =>
          ((r.responseKeys && r.responseKeys.length > 0) ||
            (r.errorKeys && r.errorKeys.length > 0)) &&
          r.consumers.length > 0,
      )
      .map((r) => {
        // Keys already normalized by fetchRoutesWithConsumers (quotes stripped)
        const responseKeys = r.responseKeys ?? [];
        const errorKeys = r.errorKeys ?? [];
        // Combined set: consumer accessing either success or error keys is valid
        const allKnownKeys = new Set([...responseKeys, ...errorKeys]);

        // Check each consumer's accessed keys against the route's response shape
        const responseKeySet = new Set(responseKeys);
        const consumers = r.consumers.map((c) => {
          if (!c.accessedKeys || c.accessedKeys.length === 0) {
            return { name: c.name, filePath: c.filePath };
          }
          const mismatched = c.accessedKeys.filter((k) => !allKnownKeys.has(k));
          // Keys in allKnownKeys but not in responseKeys — error-path access (e.g., .error from errorKeys)
          const errorPathKeys = c.accessedKeys.filter(
            (k) => allKnownKeys.has(k) && !responseKeySet.has(k),
          );
          const isMultiFetch = (c.fetchCount ?? 1) > 1;
          return {
            name: c.name,
            filePath: c.filePath,
            accessedKeys: c.accessedKeys,
            ...(mismatched.length > 0
              ? {
                  mismatched,
                  mismatchConfidence: isMultiFetch ? ('low' as const) : ('high' as const),
                }
              : {}),
            ...(errorPathKeys.length > 0 ? { errorPathKeys } : {}),
            ...(isMultiFetch
              ? {
                  attributionNote: `This file fetches ${c.fetchCount} routes — accessed keys may belong to a different route.`,
                }
              : {}),
          };
        });

        const hasMismatches = consumers.some(
          (c) => 'mismatched' in c && (c as any).mismatched.length > 0,
        );

        return {
          route: r.name,
          method: r.method,
          handler: r.filePath,
          runtimeEvidence: routeRuntimeEvidence(r),
          ...(responseKeys.length > 0 ? { responseKeys } : {}),
          ...(errorKeys.length > 0 ? { errorKeys } : {}),
          consumers,
          ...(hasMismatches ? { status: 'MISMATCH' as const } : {}),
        };
      });

    const mismatchCount = results.filter((r) => r.status === 'MISMATCH').length;

    return {
      routes: results,
      total: results.length,
      routesWithShapes: results.length,
      ...(mismatchCount > 0 ? { mismatches: mismatchCount } : {}),
      message:
        results.length === 0
          ? 'No routes with both response shapes and consumers found.'
          : mismatchCount > 0
            ? `Found ${results.length} route(s) with response shape data. ${mismatchCount} route(s) have consumer/shape mismatches.`
            : `Found ${results.length} route(s) with response shape data and consumers.`,
    };
  }

  private async toolMap(repo: RepoHandle, params: { tool?: string }): Promise<any> {
    await this.ensureInitialized(repo);

    const toolFilter = params.tool ? `AND n.name CONTAINS $tool` : '';
    const queryParams = params.tool ? { tool: params.tool } : {};

    const rows = await executeParameterized(
      repo.lbugPath,
      `
      MATCH (n:Tool)
      WHERE n.id STARTS WITH 'Tool:' ${toolFilter}
      RETURN n.id AS id, n.name AS name, n.filePath AS filePath, n.description AS description
    `,
      queryParams,
    );

    if (rows.length === 0) {
      return {
        tools: [],
        total: 0,
        message: params.tool ? `No tools matching "${params.tool}"` : 'No tool definitions found.',
      };
    }

    const toolIds = rows.map((r: any) => r.id ?? r[0]);
    const flowMap = await this.fetchLinkedFlowsBatch(repo.lbugPath, toolIds);

    return {
      tools: rows.map((r: any) => {
        const id = r.id ?? r[0];
        return {
          name: r.name ?? r[1],
          filePath: r.filePath ?? r[2],
          description: (r.description ?? r[3] ?? '').slice(0, 200),
          flows: flowMap.get(id) || [],
        };
      }),
      total: rows.length,
    };
  }

  private async apiImpact(
    repo: RepoHandle,
    params: { route?: string; file?: string; method?: unknown },
  ): Promise<ApiImpactResult> {
    await this.ensureInitialized(repo);

    if (!params.route && !params.file) {
      return { error: 'Either "route" or "file" parameter is required.' };
    }

    // If file is provided but route is not, look up the route by file path
    let routeFilter = '';
    const queryParams: Record<string, string> = {};

    if (params.route) {
      routeFilter = `AND n.name CONTAINS $route`;
      queryParams.route = params.route;
    } else if (params.file) {
      routeFilter = `AND n.filePath CONTAINS $file`;
      queryParams.file = params.file;
    }

    // After #2302 the same URL/handler can expose one Route node per HTTP verb.
    // An optional `method` narrows to that one verb so the response collapses to
    // the singular shape. A method-agnostic route (method `'*'`, e.g. a Django
    // function view) matches any selector; verbless routes (null method) never do.
    // `method` arrives unvalidated from the MCP envelope (the JSON schema is
    // advisory), so reject a non-string verb with a structured error instead of
    // throwing on `.toUpperCase()`; empty/whitespace collapses to no selector.
    const rawMethod = params.method;
    if (rawMethod !== undefined && typeof rawMethod !== 'string') {
      return { error: '"method" must be a string (e.g. "GET", "POST").' };
    }
    const wantedMethod =
      typeof rawMethod === 'string' ? rawMethod.trim().toUpperCase() || undefined : undefined;
    const matched = await this.fetchRoutesWithConsumers(repo.lbugPath, routeFilter, queryParams);
    const routes = matched.filter(
      (r) => !wantedMethod || r.method === '*' || r.method?.toUpperCase() === wantedMethod,
    );

    if (routes.length === 0) {
      const target = params.route || params.file;
      // Only append the verb when the URL/file matched routes but none used it;
      // a non-existent URL/file gets the plain "no routes found" message.
      const verb = wantedMethod && matched.length > 0 ? ` with method "${wantedMethod}"` : '';
      return { error: `No routes found matching "${target}"${verb}.` };
    }

    const flowMap = await this.fetchLinkedFlowsBatch(
      repo.lbugPath,
      routes.map((r) => r.id),
    );

    // The FETCHES edge names the function that holds each request site; its
    // callers, one level up, are consumers the file-level edge cannot see
    // (#3644). Nothing to look up on an index built before that attribution.
    const viaIds = new Set<string>();
    for (const r of routes) {
      for (const c of r.consumers) for (const id of c.viaSymbolIds ?? []) viaIds.add(id);
    }
    const callersByVia = await this.fetchRequestFunctionCallers(repo.lbugPath, [...viaIds]);

    // Count verbs per handler from the FULL match (before the method filter) so a
    // method-scoped query still flags a multi-verb handler's partial middleware.
    const routeCountByHandler = new Map<string, number>();
    for (const r of matched) {
      if (r.filePath) {
        routeCountByHandler.set(r.filePath, (routeCountByHandler.get(r.filePath) ?? 0) + 1);
      }
    }

    const results: ApiImpactRoute[] = routes.map((r) => {
      // Keys already normalized by fetchRoutesWithConsumers (quotes stripped)
      const responseKeys = r.responseKeys ?? [];
      const errorKeys = r.errorKeys ?? [];
      const allKnownKeys = new Set([...responseKeys, ...errorKeys]);

      // Build consumer list with mismatch detection
      const consumers = r.consumers.map((c) => ({
        name: c.name,
        file: c.filePath,
        accesses: c.accessedKeys ?? [],
        ...(c.fetchCount && c.fetchCount > 1
          ? {
              attributionNote: `This file fetches ${c.fetchCount} routes — accessed keys may belong to a different route.`,
            }
          : {}),
      }));

      // Detect mismatches: consumer accesses keys not in response shape
      const mismatches: Array<{
        consumer: string;
        field: string;
        reason: string;
        confidence: 'high' | 'low';
      }> = [];
      if (allKnownKeys.size > 0) {
        for (const c of r.consumers) {
          if (!c.accessedKeys) continue;
          const isMultiFetch = (c.fetchCount ?? 1) > 1;
          for (const key of c.accessedKeys) {
            if (!allKnownKeys.has(key)) {
              mismatches.push({
                consumer: c.filePath,
                field: key,
                reason: 'accessed but not in response shape',
                confidence: isMultiFetch ? 'low' : 'high',
              });
            }
          }
        }
      }

      const flows = flowMap.get(r.id) || [];
      const consumerCount = r.consumers.length;
      const indirectConsumers =
        callersByVia === undefined ? undefined : indirectConsumersOf(r, callersByVia);
      const indirectFileCount = new Set(indirectConsumers?.map((c) => c.file)).size;

      // Risk level heuristic
      let riskLevel: 'LOW' | 'MEDIUM' | 'HIGH';
      if (consumerCount >= 10) {
        riskLevel = 'HIGH';
      } else if (consumerCount >= 4) {
        riskLevel = 'MEDIUM';
      } else {
        riskLevel = 'LOW';
      }
      // Bump up one level if mismatches exist
      if (mismatches.length > 0) {
        if (riskLevel === 'LOW') riskLevel = 'MEDIUM';
        else if (riskLevel === 'MEDIUM') riskLevel = 'HIGH';
      }

      const warning =
        consumerCount > 0
          ? `Changing response shape will affect ${consumerCount} component${consumerCount === 1 ? '' : 's'}`
          : undefined;

      // Flag when middleware was detected but handler exports multiple HTTP methods
      // (middleware chain may only reflect one export)
      const middlewareArr = r.middleware || [];
      const handlerRouteCount = r.filePath ? (routeCountByHandler.get(r.filePath) ?? 1) : 1;
      const middlewarePartial = middlewareArr.length > 0 && handlerRouteCount > 1;

      return {
        route: r.name,
        method: r.method,
        handler: r.filePath,
        runtimeEvidence: routeRuntimeEvidence(r),
        responseShape: {
          success: responseKeys,
          error: errorKeys,
        },
        middleware: middlewareArr,
        ...(middlewarePartial
          ? {
              middlewareDetection: 'partial' as const,
              middlewareNote:
                'Middleware captured from the first route export only — other route exports in this handler may use different middleware chains.',
            }
          : {}),
        consumers,
        ...(indirectConsumers ? { indirectConsumers } : {}),
        ...(mismatches.length > 0 ? { mismatches } : {}),
        executionFlows: flows,
        impactSummary: {
          directConsumers: consumerCount,
          ...(indirectConsumers ? { indirectConsumers: indirectFileCount } : {}),
          affectedFlows: flows.length,
          riskLevel,
          ...(warning ? { warning } : {}),
          // No `exact` verdict: URLs the analyzer could not resolve are unseen.
          ...(r.unverifiedConsumers > 0
            ? {
                epistemic: 'lower-bound' as const,
                unverifiedConsumers: r.unverifiedConsumers,
                boundaries: [
                  `${r.unverifiedConsumers} more file${r.unverifiedConsumers === 1 ? '' : 's'} pass this route's URL to a function not proven to send HTTP requests; directConsumers is a lower bound.`,
                ],
              }
            : {}),
        },
      };
    });

    // If a single route was targeted, return it directly (not wrapped in array)
    if (results.length === 1) {
      return results[0];
    }

    return { routes: results, total: results.length };
  }

  // ─── Direct Graph Queries (for resources.ts) ────────────────────

  /**
   * Query clusters (communities) directly from graph.
   * Used by getClustersResource — avoids legacy overview() dispatch.
   */
  async queryClusters(repoName?: string, limit = 100) {
    const repo = await this.resolveRepo(repoName);
    await this.ensureInitialized(repo);

    return this.aggregateClusters(repo, limit);
  }

  /**
   * Query processes directly from graph.
   * Used by getProcessesResource — avoids legacy overview() dispatch.
   */
  async queryProcesses(
    repoName?: string,
    limit = 50,
  ): Promise<{ processes: ProcessSummary[]; total: number }> {
    const repo = await this.resolveRepo(repoName);
    await this.ensureInitialized(repo);

    // The count is a column on each row, so even a zero-length page needs one row.
    const processes = await executeQuery(
      repo.lbugPath,
      `
      MATCH (p:Process)
      WITH count(p) AS total
      MATCH (p:Process)
      RETURN p.id AS id, p.label AS label, p.heuristicLabel AS heuristicLabel, p.processType AS processType, p.stepCount AS stepCount, total
      ORDER BY p.stepCount DESC, p.id
      LIMIT ${Math.max(1, limit)}
    `,
    );
    return {
      processes: processes.slice(0, limit).map((p) => ({
        id: p.id ?? p[0],
        label: p.label ?? p[1],
        heuristicLabel: p.heuristicLabel ?? p[2],
        processType: p.processType ?? p[3],
        stepCount: p.stepCount ?? p[4],
      })),
      total: Number(queryRowValue(processes[0], 'total', 5) ?? 0),
    };
  }

  /**
   * Query cluster detail (members) directly from graph.
   * Used by getClusterDetailResource.
   */
  async queryClusterDetail(name: string, repoName?: string): Promise<any> {
    const repo = await this.resolveRepo(repoName);
    await this.ensureInitialized(repo);

    const clusters = await executeParameterized(
      repo.lbugPath,
      `
      MATCH (c:Community)
      WHERE c.label = $clusterName OR c.heuristicLabel = $clusterName
      RETURN c.id AS id, c.label AS label, c.heuristicLabel AS heuristicLabel, c.cohesion AS cohesion, c.symbolCount AS symbolCount
    `,
      { clusterName: name },
    );
    if (clusters.length === 0) return { error: `Cluster '${name}' not found` };

    const rawClusters = clusters.map((c: any) => ({
      id: c.id || c[0],
      label: c.label || c[1],
      heuristicLabel: c.heuristicLabel || c[2],
      cohesion: c.cohesion || c[3],
      symbolCount: c.symbolCount || c[4],
    }));

    let totalSymbols = 0,
      weightedCohesion = 0;
    for (const c of rawClusters) {
      const s = c.symbolCount || 0;
      totalSymbols += s;
      weightedCohesion += (c.cohesion || 0) * s;
    }

    const members = await executeParameterized(
      repo.lbugPath,
      `
      MATCH (n)-[:CodeRelation {type: 'MEMBER_OF'}]->(c:Community)
      WHERE c.label = $clusterName OR c.heuristicLabel = $clusterName
      RETURN DISTINCT n.name AS name, labels(n) AS type, n.filePath AS filePath
      ORDER BY filePath, name, type
      LIMIT 30
    `,
      { clusterName: name },
    );

    return {
      cluster: {
        id: rawClusters[0].id,
        label: rawClusters[0].heuristicLabel || rawClusters[0].label,
        heuristicLabel: rawClusters[0].heuristicLabel || rawClusters[0].label,
        cohesion: totalSymbols > 0 ? weightedCohesion / totalSymbols : 0,
        symbolCount: totalSymbols,
        subCommunities: rawClusters.length,
      },
      members: members.map((m: any) => ({
        name: m.name || m[0],
        type: m.type || m[1],
        filePath: m.filePath || m[2],
      })),
    };
  }

  /**
   * Query process detail (steps) directly from graph.
   * Used by getProcessDetailResource. Several processes can share a name: the first
   * one is returned, and `sameName` lists the others, which can be read by their ID.
   */
  async queryProcessDetail(name: string, repoName?: string): Promise<any> {
    const repo = await this.resolveRepo(repoName);
    await this.ensureInitialized(repo);

    const processes = await executeParameterized(
      repo.lbugPath,
      `
      MATCH (p:Process)
      WHERE p.id = $processName OR p.label = $processName OR p.heuristicLabel = $processName
      RETURN p.id AS id, p.label AS label, p.heuristicLabel AS heuristicLabel, p.processType AS processType, p.stepCount AS stepCount, p.entryPointId AS entryPointId
      ORDER BY id
    `,
      { processName: name },
    );
    if (processes.length === 0) return { error: `Process '${name}' not found` };

    const [proc, ...others] = processes;
    const procId = proc.id || proc[0];
    const steps = await executeParameterized(
      repo.lbugPath,
      `
      MATCH (n)-[r:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p {id: $procId})
      RETURN n.name AS name, labels(n) AS type, n.filePath AS filePath, r.step AS step
      ORDER BY r.step
    `,
      { procId },
    );

    return {
      process: {
        id: procId,
        label: proc.label || proc[1],
        heuristicLabel: proc.heuristicLabel || proc[2],
        processType: proc.processType || proc[3],
        stepCount: proc.stepCount || proc[4],
      },
      steps: steps.map((s: any) => ({
        step: s.step || s[3],
        name: s.name || s[0],
        type: s.type || s[1],
        filePath: s.filePath || s[2],
      })),
      sameName: others.map((p) => ({
        id: p.id ?? p[0],
        stepCount: p.stepCount ?? p[4],
        entryPointId: p.entryPointId ?? p[5] ?? null,
      })),
    };
  }

  async disconnect(): Promise<void> {
    try {
      await closeLbug(); // close all connections
    } finally {
      // Reap even when Ladybug close rejects. Do not run ONNX dispose in this
      // process (native dispose can SIGSEGV). The reap helper does not load ONNX.
      await reapEmbeddingSidecarSafely();
      this.repos.clear();
      this.contextCache.clear();
      this.initializedRepos.clear();
    }
  }
}
