/**
 * Shared writable-storage target resolution and preflight write-need evaluation.
 *
 * Used by both `cli/analyze.ts` (before heap respawn, globbing, and lock
 * acquisition) and `core/run-analyze.ts` (for its authoritative write-target
 * selection, pre-lock probe, and rebuild-gate decisions), so the two layers
 * never drift. Must remain lightweight: no native LadybugDB, tree-sitter, or
 * parser runtime imports.
 */

import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import {
  ANALYZE_FORCE_STORAGE_REQUIREMENTS,
  ANALYZE_STORAGE_REQUIREMENTS,
  defaultStoragePath,
  InvalidStoragePathError,
  probeStoragePathWritable,
  resolveStoragePath,
  StorageNotWritableError,
} from '../storage/storage-resolver.js';
import {
  getStoragePaths,
  loadMeta,
  type ContentRetention,
  type RepoMeta,
} from '../storage/repo-manager.js';
import {
  isSharedStoreDisabled,
  resolveGraphPath,
  resolveSharedStore,
  storeRootOfCheckoutSlot,
  type SharedStoreLayout,
} from '../storage/shared-store.js';
import { resolveBranchPlacement } from '../storage/branch-index.js';
import { resolveOptedInStore } from './shared-store-analyze.js';
import { getCurrentCommit } from '../storage/git.js';
import { EMBEDDING_DIMS, schemaFingerprintMismatch, embeddingDimsMismatch } from './lbug/schema.js';
import { contentRetentionFromEnvironment, contentRetentionMismatch } from './content-retention.js';
import {
  cjkSegmentationModeMismatch,
  getSearchFTSCjkSegmentation,
} from './search/cjk-segmentation.js';
import {
  processDetectionBudgetMismatch,
  processDetectionCoverageStatus,
  resolveProcessDetectionBudget,
} from './ingestion/process-detection-budget.js';
import { getIncludeDotDirs } from './ingestion/utils/include-dot-dirs.js';
import { routeHookConfigKey } from './ingestion/route-hook-config.js';
import type { RouteHookConfig } from './ingestion/language-provider.js';
import { springVendorPrefixesKey } from './ingestion/frameworks/spring/vendor-prefixes.js';
import { SPRING_ROUTE_BINDINGS_FEATURE } from './ingestion/frameworks/spring/analysis-features.js';
import {
  findAnalysisFeatureMismatches,
  resolveAnalysisFeatureVersions,
} from './analysis-features.js';
import { ANALYSIS_FEATURES, taintModelVersion } from './analysis-feature-registry.js';
import { DEFAULT_PDG_MAX_FUNCTION_LINES } from './ingestion/cfg/collect.js';
import {
  DEFAULT_MAX_CFG_EDGES_PER_FUNCTION,
  DEFAULT_PDG_MAX_REACHING_DEF_EDGES_PER_FUNCTION,
  DEFAULT_PDG_MAX_CDG_EDGES_PER_FUNCTION,
} from './ingestion/cfg/emit.js';
import {
  DEFAULT_PDG_MAX_TAINT_FINDINGS_PER_FUNCTION,
  DEFAULT_PDG_MAX_TAINT_HOPS,
} from './ingestion/taint/propagate.js';
import {
  DEFAULT_MAX_INTERPROC_HOPS,
  DEFAULT_PDG_MAX_INTERPROC_FINDINGS,
} from './ingestion/taint/interproc-solver.js';
import { DEFAULT_PDG_MAX_INTERPROC_EDGES } from './ingestion/taint/interproc-emit.js';

export interface PdgOptions {
  pdg?: boolean;
  pdgMaxFunctionLines?: number;
  pdgMaxEdgesPerFunction?: number;
  pdgMaxReachingDefEdgesPerFunction?: number;
  pdgMaxCdgEdgesPerFunction?: number;
  pdgMaxTaintFindingsPerFunction?: number;
  pdgMaxTaintHops?: number;
  pdgMaxInterprocFindings?: number;
  pdgMaxInterprocHops?: number;
  pdgMaxInterprocEdges?: number;
}

/**
 * Resolve the requested `--pdg` configuration to the shape recorded in
 * `RepoMeta.pdg`, or `undefined` for a pdg-off run.
 */
export const resolvePdgConfig = (options: PdgOptions): RepoMeta['pdg'] =>
  options.pdg === true
    ? {
        maxFunctionLines: options.pdgMaxFunctionLines ?? DEFAULT_PDG_MAX_FUNCTION_LINES,
        maxEdgesPerFunction: options.pdgMaxEdgesPerFunction ?? DEFAULT_MAX_CFG_EDGES_PER_FUNCTION,
        maxReachingDefEdgesPerFunction:
          options.pdgMaxReachingDefEdgesPerFunction ??
          DEFAULT_PDG_MAX_REACHING_DEF_EDGES_PER_FUNCTION,
        maxCdgEdgesPerFunction:
          options.pdgMaxCdgEdgesPerFunction ?? DEFAULT_PDG_MAX_CDG_EDGES_PER_FUNCTION,
        maxTaintFindingsPerFunction:
          options.pdgMaxTaintFindingsPerFunction ?? DEFAULT_PDG_MAX_TAINT_FINDINGS_PER_FUNCTION,
        maxTaintHops: options.pdgMaxTaintHops ?? DEFAULT_PDG_MAX_TAINT_HOPS,
        maxInterprocFindings: options.pdgMaxInterprocFindings ?? DEFAULT_PDG_MAX_INTERPROC_FINDINGS,
        maxInterprocHops: options.pdgMaxInterprocHops ?? DEFAULT_MAX_INTERPROC_HOPS,
        maxInterprocEdges: options.pdgMaxInterprocEdges ?? DEFAULT_PDG_MAX_INTERPROC_EDGES,
        taintModelVersion,
        reachingDefSolver: 'ssa-sparse-v1',
        hasCallSummary: true,
      }
    : undefined;

/**
 * Whether the requested `--pdg` configuration differs from the one the
 * existing index's DB rows were built under.
 */
export const pdgModeMismatch = (recorded: RepoMeta['pdg'], options: PdgOptions): boolean => {
  const requested = resolvePdgConfig(options);
  if (!requested && !recorded) return false;
  if (!requested || !recorded) return true;
  const reqRecord = requested as Record<string, unknown>;
  const recRecord = recorded as Record<string, unknown>;
  for (const key of new Set([...Object.keys(reqRecord), ...Object.keys(recRecord)])) {
    if (reqRecord[key] !== recRecord[key]) return true;
  }
  return false;
};

/**
 * The `pdg` a run uses against an existing index: `preserveExistingPdg`
 * without an explicit `pdg` (MCP refresh, auto-sync) keeps the recorded layer.
 */
export const pdgForExistingIndex = (
  options: { pdg?: boolean; preserveExistingPdg?: boolean },
  meta: Pick<RepoMeta, 'pdg'>,
): boolean | undefined =>
  options.preserveExistingPdg && options.pdg === undefined ? meta.pdg !== undefined : options.pdg;

/**
 * Adoption must not move the checkout away from its unfinished private work.
 * Only inspected during a local-to-shared transition; established shared slots
 * keep their existing fast path. Branch jobs belong to the same local root.
 */
export async function hasRetainedAnalysisWork(
  root: string,
  options: { sourceWorktree?: string; shareWith?: string } = {},
): Promise<boolean> {
  const pending = async (slot: string): Promise<boolean> => {
    try {
      await fs.lstat(path.join(slot, 'analysis-publication.json'));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const meta = await loadMeta(slot);
    if (!meta) return false;
    // Automatic sharing seeds only the primary graph. Keep a new source-worktree
    // pin beside that graph, and keep existing pins reachable on later refreshes.
    if (!options.shareWith && (options.sourceWorktree || slot !== root)) return true;
    return Boolean(
      meta.incrementalInProgress ||
      meta.embeddingJob ||
      meta.embeddingCheckpoint ||
      meta.embeddingDeferred ||
      (meta.embeddingSkipped && meta.deferredVectorIdentity),
    );
  };
  if (await pending(root)) return true;
  let branches;
  try {
    branches = await fs.opendir(path.join(root, 'branches'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  for await (const branch of branches) {
    if (branch.isDirectory() && (await pending(path.join(root, 'branches', branch.name))))
      return true;
  }
  return false;
}

export interface AnalyzeStorageSlotResolution {
  storagePath: string;
  explicitStorage: string | undefined;
  retainedStorage: string | undefined;
  sharedStore: SharedStoreLayout | undefined;
  storageRequirements:
    | typeof ANALYZE_STORAGE_REQUIREMENTS
    | typeof ANALYZE_FORCE_STORAGE_REQUIREMENTS;
}

/**
 * Shared storage-slot resolution used by both `cli/analyze.ts` and
 * `core/run-analyze.ts` (`resolveWriteTarget`), including retained local-work
 * adoption, `GITNEXUS_STORAGE_PATH`, and shared-store checkout slots.
 */
export async function resolveAnalyzeStorageSlot(
  repoPath: string,
  options: {
    force?: boolean;
    skills?: boolean;
    useParseCache?: boolean;
    noShare?: boolean;
    shareWith?: string;
    sourceWorktree?: string;
  },
): Promise<AnalyzeStorageSlotResolution> {
  const storageRequirements =
    options.force || options.skills || options.useParseCache === false
      ? ANALYZE_FORCE_STORAGE_REQUIREMENTS
      : ANALYZE_STORAGE_REQUIREMENTS;
  if (options.noShare && resolveSharedStore(repoPath)) {
    throw new Error(
      '--no-share: linked worktrees always use the shared index store. ' +
        'Set GITNEXUS_SHARED_STORE=off to index every checkout into its own .gitnexus.',
    );
  }
  const sharingOff = options.noShare || isSharedStoreDisabled();
  let sharedStore = sharingOff
    ? undefined
    : (resolveSharedStore(repoPath) ?? (await resolveOptedInStore(repoPath, options.shareWith)));
  const previousStorage = resolveStoragePath(repoPath);
  let retainedStorage: string | undefined;
  if (
    sharedStore &&
    path.resolve(previousStorage) !== path.resolve(sharedStore.checkoutSlot) &&
    !storeRootOfCheckoutSlot(previousStorage) &&
    (await hasRetainedAnalysisWork(previousStorage, options))
  ) {
    retainedStorage = previousStorage;
    sharedStore = undefined;
  }
  const leavingStore = !sharedStore && storeRootOfCheckoutSlot(previousStorage) !== null;
  const explicitStorage =
    retainedStorage ??
    sharedStore?.checkoutSlot ??
    (leavingStore ? defaultStoragePath(repoPath) : undefined);
  return {
    storagePath: explicitStorage ?? previousStorage,
    explicitStorage,
    retainedStorage,
    sharedStore,
    storageRequirements,
  };
}

/**
 * Resolve the storage directory and metadata directory for preflight checks
 * (matching `resolveWriteTarget` when `--branch` is specified).
 */
export async function resolveAnalyzePreflightDirs(
  repoPath: string,
  options: {
    force?: boolean;
    skills?: boolean;
    useParseCache?: boolean;
    noShare?: boolean;
    shareWith?: string;
    branch?: string;
    sourceWorktree?: string;
  },
): Promise<{ storagePath: string; metaDir: string; sharedStore: SharedStoreLayout | undefined }> {
  const resolved = await resolveAnalyzeStorageSlot(repoPath, options);
  // As in resolveWriteTarget: a label that owns the flat slot updates it in place.
  const placement = options.branch
    ? await resolveBranchPlacement(repoPath, options.branch, resolved.storagePath)
    : {};
  const metaDir = placement.branch
    ? path.dirname(getStoragePaths(repoPath, placement.branch, resolved.storagePath).metaPath)
    : resolved.storagePath;
  return {
    storagePath: resolved.storagePath,
    metaDir,
    sharedStore: resolved.sharedStore,
  };
}

/** Errors the CLI reports as a one-line storage refusal instead of a stack. */
export const isStorageWriteRefusal = (err: unknown): err is Error =>
  err instanceof StorageNotWritableError || err instanceof InvalidStoragePathError;

/**
 * The CLI's pre-lock check: resolve the slot `runFullAnalysis` will write and
 * probe it only when the run is known to write. A run that may not write is
 * left to the index lock, which on Linux and Windows needs no write access, so
 * a read-only up-to-date index still reaches the fast path there.
 */
export async function preflightAnalyzeStorage(
  repoPath: string,
  slot: Parameters<typeof resolveAnalyzePreflightDirs>[1] & {
    repoHasGit: boolean;
  },
  writeNeed: Pick<EvaluateAnalyzeWriteNeedInput, 'options' | 'processDetectionBudget'>,
): Promise<void> {
  const { storagePath, metaDir } = await resolveAnalyzePreflightDirs(repoPath, slot);
  const existingMeta = await loadMeta(metaDir).catch(() => null);
  const currentCommit = slot.repoHasGit ? getCurrentCommit(slot.sourceWorktree || repoPath) : '';
  const verdict = evaluateAnalyzeWriteNeed({
    ...writeNeed,
    currentCommit,
    existingMeta,
    storagePath,
  });
  if (verdict.needsWrite !== true) return;
  await probeStoragePathWritable(storagePath);
  if (metaDir !== storagePath) await probeStoragePathWritable(metaDir);
}

export interface ExpensiveAnalyzeGates {
  parserIdentityMismatch?: boolean;
  runnerIdentityMismatch?: boolean;
  ftsModeChanged?: boolean;
  storageCompactionNeeded?: boolean;
  workingTreeNeedsWrite?: boolean;
}

export interface EvaluateAnalyzeWriteNeedInput {
  existingMeta: Partial<RepoMeta> | null;
  currentCommit: string;
  storagePath: string;
  /** Graph path used for `shared-store-missing-graph` check. */
  graphPath?: string;
  options: PdgOptions & {
    preserveExistingPdg?: boolean;
    force?: boolean;
    skills?: boolean;
    repairFts?: boolean;
    useParseCache?: boolean;
    dropEmbeddings?: boolean;
    graphPublication?: string | boolean;
    routeHookConfig?: RouteHookConfig;
    springActuatorPath?: string;
    asyncApiSpecPath?: string;
  };
  contentRetention?: ContentRetention;
  cjkSegmentation?: string;
  processDetectionBudget?: ReturnType<typeof resolveProcessDetectionBudget>;
  embeddingDims?: number;
  includeDotDirs?: string[];
  springVendorPrefixes?: string;
  /**
   * Whether this run resumes the index's embedding checkpoint, as decided
   * under the lock. A published run hands only a resumed checkpoint to the
   * embedding phase. Leave `undefined` before that decision: a pending
   * checkpoint then counts as a write, since the run clears it or the
   * embedding phase records the resumed work.
   */
  resumesEmbeddingCheckpoint?: boolean;
  /**
   * Gates that require native DB, parser provenance, analyzer identity, or
   * git working-tree hashing. Omit (or leave fields `undefined`) on the CLI
   * preflight so unknown cases return `'unknown'` instead of probing early.
   * A gate known to be `true` still decides the write.
   */
  expensiveGates?: ExpensiveAnalyzeGates;
}

export type WriteNeedVerdict =
  | { needsWrite: true; reasons: string[]; priorIsFirstBuildClaim: boolean }
  | { needsWrite: 'unknown' }
  | { needsWrite: false };

/**
 * Shared pre-pipeline "needs a write" evaluator used by both `cli/analyze.ts`
 * and `core/run-analyze.ts`.
 *
 * Returns `{ needsWrite: true, reasons }` whenever any known rebuild or write
 * gate fires, cheap or expensive; `{ needsWrite: 'unknown' }` if none fires
 * and any expensive gate is omitted/`undefined`; or `{ needsWrite: false }`
 * when all gates are evaluated and satisfied.
 */
export function evaluateAnalyzeWriteNeed(input: EvaluateAnalyzeWriteNeedInput): WriteNeedVerdict {
  const { existingMeta } = input;
  const priorIsFirstBuildClaim =
    existingMeta?.lastCommit === '' &&
    existingMeta.schemaFingerprint === undefined &&
    existingMeta.runnerIdentity === undefined;
  const reasons = optionReasons(input);
  if (existingMeta) {
    reasons.push(...runStateReasons(existingMeta, input));
    // A first-build claim has no stamps yet; only a finished index can drift.
    const stamps = stampReasons(existingMeta, input);
    if (!priorIsFirstBuildClaim) reasons.push(...stamps);
    reasons.push(...environmentReasons(existingMeta, input));
  }
  if (reasons.length > 0) return { needsWrite: true, reasons, priorIsFirstBuildClaim };

  const expensive = expensiveGateReasons(input.expensiveGates);
  if (!expensive) return { needsWrite: 'unknown' };
  if (expensive.length > 0) {
    return { needsWrite: true, reasons: expensive, priorIsFirstBuildClaim };
  }
  return { needsWrite: false };
}

/** Requested modes that always write, and runs that cannot be compared. */
function optionReasons({ existingMeta, currentCommit, options }: EvaluateAnalyzeWriteNeedInput) {
  const reasons: string[] = [];
  if (!existingMeta) reasons.push('no-existing-meta');
  if (options.force) reasons.push('explicit-force');
  if (options.skills) reasons.push('skills');
  if (options.repairFts) reasons.push('repair-fts');
  if (options.useParseCache === false) reasons.push('no-parse-cache');
  if (options.dropEmbeddings) reasons.push('drop-embeddings');
  if (currentCommit === '') reasons.push('non-git');
  return reasons;
}

/** The indexed commit and unfinished embedding work. */
function runStateReasons(
  existingMeta: Partial<RepoMeta>,
  { currentCommit, options, resumesEmbeddingCheckpoint }: EvaluateAnalyzeWriteNeedInput,
): string[] {
  const reasons: string[] = [];
  if (existingMeta.lastCommit !== currentCommit) reasons.push('commit-mismatch');
  const checkpoint = existingMeta.embeddingCheckpoint;
  const handedOn =
    options.graphPublication && resumesEmbeddingCheckpoint === true && !checkpoint?.recovery;
  if (checkpoint && !handedOn) reasons.push('embedding-checkpoint');
  return reasons;
}

/** Settings stamped into a finished index that no longer match this run. */
function stampReasons(
  existingMeta: Partial<RepoMeta>,
  input: EvaluateAnalyzeWriteNeedInput,
): string[] {
  const { options } = input;
  const reasons: string[] = [];
  const pdg = pdgForExistingIndex(options, existingMeta);
  if (pdgModeMismatch(existingMeta.pdg, { ...options, pdg })) reasons.push('pdg-mode');
  const contentRetention = input.contentRetention ?? contentRetentionFromEnvironment();
  if (contentRetentionMismatch(existingMeta, contentRetention)) reasons.push('content-retention');
  if (schemaFingerprintMismatch(existingMeta.schemaFingerprint)) {
    reasons.push('schema-fingerprint');
  }
  if (existingMeta.graphWriteCollapsed) reasons.push('graph-write-collapse');

  const persistedFilePaths = Object.keys(existingMeta.fileHashes ?? {});
  const expectedFeatures = resolveAnalysisFeatureVersions(ANALYSIS_FEATURES, persistedFilePaths);
  if (findAnalysisFeatureMismatches(existingMeta.analysisFeatures, expectedFeatures).length > 0) {
    reasons.push('analysis-features');
  }
  return [...reasons, ...settingStampReasons(existingMeta, input)];
}

/** Stamped route, Spring, CJK and embedding settings that no longer match this run. */
function settingStampReasons(
  existingMeta: Partial<RepoMeta>,
  input: EvaluateAnalyzeWriteNeedInput,
): string[] {
  const { options } = input;
  const reasons: string[] = [];
  const persistedRouteHookConfig = existingMeta.routeHookConfig ?? routeHookConfigKey();
  if (persistedRouteHookConfig !== routeHookConfigKey(options.routeHookConfig)) {
    reasons.push('route-hook-config');
  }

  const currentSpringVendorPrefixes = input.springVendorPrefixes ?? springVendorPrefixesKey();
  if (
    existingMeta.analysisFeatures?.[SPRING_ROUTE_BINDINGS_FEATURE.id] ===
      SPRING_ROUTE_BINDINGS_FEATURE.version &&
    existingMeta.springVendorPrefixes !== currentSpringVendorPrefixes
  ) {
    reasons.push('spring-vendor-prefixes');
  }

  const cjkSegmentation = input.cjkSegmentation ?? getSearchFTSCjkSegmentation();
  if (cjkSegmentationModeMismatch(existingMeta.cjkSegmentation, cjkSegmentation)) {
    reasons.push('cjk-segmentation');
  }

  const dims = input.embeddingDims ?? EMBEDDING_DIMS;
  if (
    !(options.graphPublication && existingMeta.graphGeneration) &&
    embeddingDimsMismatch(existingMeta.embeddingDims, dims)
  ) {
    reasons.push('embedding-dims');
  }
  return reasons;
}

/** Enabled integrations, detection limits, coverage and a missing shared graph. */
function environmentReasons(
  existingMeta: Partial<RepoMeta>,
  input: EvaluateAnalyzeWriteNeedInput,
): string[] {
  const { options, storagePath } = input;
  const reasons: string[] = [];
  if (options.springActuatorPath !== undefined || existingMeta.springActuator?.enabled === true) {
    reasons.push('spring-actuator');
  }
  if (options.asyncApiSpecPath !== undefined || existingMeta.asyncApiSpec?.enabled === true) {
    reasons.push('asyncapi');
  }
  const processDetectionBudget =
    input.processDetectionBudget ?? resolveProcessDetectionBudget({}, process.env);
  const processCoverage = processDetectionCoverageStatus({
    processDetection: existingMeta.processDetection,
    processGraphGeneration: existingMeta.processGraphGeneration,
    graphGeneration: existingMeta.graphGeneration,
    analysisInProgress: Boolean(existingMeta.incrementalInProgress),
  });
  if (
    processCoverage.status === 'unknown' ||
    processDetectionBudgetMismatch(existingMeta.processDetection, processDetectionBudget)
  ) {
    reasons.push('process-detection');
  }
  const includeDotDirs = input.includeDotDirs ?? getIncludeDotDirs();
  if (
    JSON.stringify(existingMeta.indexCoverage?.includeDotDirs ?? []) !==
    JSON.stringify(includeDotDirs)
  ) {
    reasons.push('include-dot-dirs');
  }
  if (
    storeRootOfCheckoutSlot(storagePath) &&
    !existsSync(input.graphPath ?? resolveGraphPath(storagePath))
  ) {
    reasons.push('shared-store-missing-graph');
  }
  return reasons;
}

/**
 * Reasons from the costly gates known to fire, or `undefined` when none fires
 * while any of them is unknown.
 */
function expensiveGateReasons(expensive: ExpensiveAnalyzeGates | undefined): string[] | undefined {
  const reasons: string[] = [];
  if (expensive?.parserIdentityMismatch) reasons.push('parser-identity');
  if (expensive?.runnerIdentityMismatch) reasons.push('runner-identity');
  if (expensive?.ftsModeChanged) reasons.push('fts-mode-changed');
  if (expensive?.storageCompactionNeeded) reasons.push('storage-compaction');
  if (expensive?.workingTreeNeedsWrite) reasons.push('working-tree-dirty');
  if (reasons.length > 0) return reasons;
  if (
    expensive?.parserIdentityMismatch === undefined ||
    expensive.runnerIdentityMismatch === undefined ||
    expensive.ftsModeChanged === undefined ||
    expensive.storageCompactionNeeded === undefined ||
    expensive.workingTreeNeedsWrite === undefined
  ) {
    return undefined;
  }
  return reasons;
}
