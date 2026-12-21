/** Host inputs for the pure phase-admission policy. No native/model imports. */
import os from 'node:os';
import path from 'node:path';
import { effectiveRamBytes } from './ingestion/utils/effective-ram.js';
import { granuleRatio } from './lbug/lbug-config.js';
import { workerHeapCapEnforceable } from './ingestion/workers/worker-heap-limit.js';
import {
  resolveAnalysisResourceBudget,
  UNBOUNDED_GRAPH_POOL_MESSAGE,
  type AnalysisResourceBudget,
  type AnalysisResourceRequest,
} from './analysis-resource-budget.js';

const MIB = 1024 * 1024;

function positiveEnvironment(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (name === 'GITNEXUS_LBUG_BUFFER_POOL_SIZE' && value === 0)
    throw new Error(UNBOUNDED_GRAPH_POOL_MESSAGE);
  if (!Number.isSafeInteger(value) || value < 1)
    throw new Error(`${name} must be a positive safe integer for bounded analysis`);
  return value;
}

export interface HostAnalysisResourceOptions {
  totalMb?: number;
  mainHeapMb?: number;
  mainHeapLimitMb?: number;
  workers?: number;
  includeParsing?: boolean;
  /** Whether this invocation needs embedding/model capacity. */
  includeEmbeddings: boolean;
  /** Admit only the legacy native vector-export pool for graph-only runs. */
  includeVectorExport?: boolean;
  /** Deferred runs admit only the native export pools when needed. */
  deferEmbeddings?: boolean;
  supervisorBytes?: number;
  /** Share one host envelope among concurrent auto-sync analyses. */
  concurrency?: number;
  /** Whether parser workers get their own heap cap; defaults to what this
   * process's V8 flags allow (`workerHeapCapEnforceable`). */
  workerHeapCapEnforced?: boolean;
}

export function resolveHostAnalysisResources(
  options: HostAnalysisResourceOptions,
): AnalysisResourceBudget {
  const concurrency = options.concurrency ?? 1;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw new Error('Analysis concurrency must be a positive safe integer');
  const http = Boolean(process.env.GITNEXUS_EMBEDDING_URL && process.env.GITNEXUS_EMBEDDING_MODEL);
  const effectiveMemoryBytes = Math.floor(effectiveRamBytes() / concurrency);
  const includeEmbeddings = options.includeEmbeddings && !options.deferEmbeddings;
  const request: AnalysisResourceRequest = {
    effectiveMemoryBytes,
    availableCpus: Math.max(1, Math.floor(os.availableParallelism() / concurrency)),
    totalMb: options.totalMb,
    mainHeapMb: options.mainHeapMb,
    mainHeapLimitMb: options.mainHeapLimitMb,
    workers: options.workers ?? positiveEnvironment('GITNEXUS_WORKER_POOL_SIZE'),
    workerHeapMb: positiveEnvironment('GITNEXUS_WORKER_HEAP_MB'),
    embeddingThreads:
      options.includeEmbeddings && !options.deferEmbeddings
        ? positiveEnvironment('GITNEXUS_EMBEDDING_THREADS')
        : undefined,
    preferredWorkers: 16,
    includeParsing: options.includeParsing,
    includeEmbeddings,
    includeVectorExport:
      options.includeVectorExport === true ||
      (options.includeEmbeddings && options.deferEmbeddings === true),
    workerHeapCapEnforced: options.workerHeapCapEnforced ?? workerHeapCapEnforceable(),
    graphPoolBytes: positiveEnvironment('GITNEXUS_LBUG_BUFFER_POOL_SIZE'),
    graphPoolGranuleRatio: granuleRatio(),
    modelMemoryMb: includeEmbeddings && !http ? 2048 : 0,
    supervisorBytes: options.supervisorBytes,
  };
  return resolveAnalysisResourceBudget(request);
}

/** Charge the retained frontend once, including a floor for its IPC/runtime. */
export function analysisSupervisorReservation(): number {
  return Math.max(192 * MIB, Math.ceil(process.memoryUsage().rss / MIB) * MIB);
}

/** Cheap vector-capacity preflight. Core still revalidates the exact slot under its lock. */
export async function analysisMayEmbed(
  repoPath: string,
  options: {
    deferEmbeddings?: boolean;
    embeddings?: boolean;
    force?: boolean;
    dropEmbeddings?: boolean;
    branch?: string;
  },
): Promise<boolean> {
  if (options.embeddings && !options.deferEmbeddings) return true;
  if (options.dropEmbeddings) return false;
  const { getStoragePaths, loadMeta } = await import('../storage/repo-manager.js');
  const { resolveBranchPlacement } = await import('../storage/branch-index.js');
  const placement = await resolveBranchPlacement(repoPath, options.branch ?? null);
  const directory = path.dirname(getStoragePaths(repoPath, placement.branch).metaPath);
  const meta = await loadMeta(directory);
  // A forced or compacting legacy rebuild can rescue in-graph vectors even
  // if the recorded count is missing or zero. Admit their export pool before
  // opening the graph; only a fresh or separate-generation graph can skip it.
  if (options.deferEmbeddings) return Boolean(meta && !meta.graphGeneration);
  return Boolean(
    meta?.embeddingJob ||
    meta?.embeddingCheckpoint ||
    (options.force && (meta?.stats?.embeddings ?? 0) > 0),
  );
}

/** Legacy schemas must export in-graph vectors before publication, even when
 * this run does not generate embeddings. Reserve only the native export pool. */
export async function analysisMayExportLegacyVectors(
  repoPath: string,
  options: { dropEmbeddings?: boolean; branch?: string; watch?: boolean } = {},
): Promise<boolean> {
  if (options.dropEmbeddings) return false;
  const { getStoragePaths, loadMeta } = await import('../storage/repo-manager.js');
  const { resolveBranchPlacement } = await import('../storage/branch-index.js');
  const placement = await resolveBranchPlacement(repoPath, options.branch ?? null);
  const directory = path.dirname(getStoragePaths(repoPath, placement.branch).metaPath);
  const meta = await loadMeta(directory);
  // A fresh watch writes an in-place graph on its first pass. Leave room for
  // its export pool now because a later config reload cannot shrink the heap.
  if (!meta) return options.watch === true;
  // A forced rebuild or compaction can rescue rows even when the recorded count is zero.
  return !meta.graphGeneration && !meta.legacyVectorSource;
}
