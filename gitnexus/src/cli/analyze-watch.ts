/** Local incremental watch (`gitnexus analyze --watch`). Remote auto-sync lives in `auto-sync.ts`. */
import { isUtf8 } from 'node:buffer';
import path from 'node:path';
import fs from 'node:fs/promises';
import { getHeapStatistics } from 'node:v8';
import { watchFile, unwatchFile } from 'node:fs';
import { loadWatch, type FSWatcher } from './watch-backend.js';
import { createWatchIgnorePredicate } from '../config/ignore-service.js';
import {
  analyzeFailureMayHaveMutatedLiveIndex,
  runFullAnalysis,
  type AnalyzeOptions as CoreAnalyzeOptions,
  type AnalyzeResult,
} from '../core/run-analyze.js';
import { isIndexLockGuardTimeout } from '../storage/index-lock.js';
import { getGitRoot, hasGitDir, readHeadIdentity } from '../storage/git.js';
import type { AnalyzerRunnerIdentity } from '../storage/repo-manager.js';
import { ANALYZE_STORAGE_REQUIREMENTS, requireStoragePath } from '../storage/storage-resolver.js';
import { GITNEXUS_DIR } from '../storage/storage-constants.js';
import {
  GITNEXUS_RC_ENV,
  loadAnalyzeConfigStrict,
  mergeAnalyzeOptions,
  validateBranchName,
} from './analyze-config.js';
import { logger } from '../core/logger.js';
import type { AnalyzeOptions } from './analyze-options.js';
import { ensureHeap, manualHeapAdmission, usesManualAnalysisHeap } from './analyze.js';
import { cliError, cliInfo, cliWarn } from './cli-message.js';
import { parseIntegerOption } from './int-option.js';
import {
  analysisMayEmbed,
  analysisMayExportLegacyVectors,
  analysisSupervisorReservation,
  resolveHostAnalysisResources,
} from '../core/analysis-host-resources.js';
import {
  formatInvalidProcessDetectionOverride,
  parseProcessDetectionBudgetStrings,
} from '../core/ingestion/process-detection-budget.js';
import {
  WATCH_FULL_REFRESH_PATH,
  WatchRefreshQueue,
  type WatchRefreshError,
} from './watch-queue.js';

const DEFAULT_DEBOUNCE_MS = 300;
const HEAD_POLL_MS = 2_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const MAX_FILE_SIZE_KB = 32 * 1024;
const TRANSIENT_WATCH_ERROR_CODES = new Set(['EACCES', 'ENOENT', 'ENOTDIR', 'EPERM']);

export type WatchCliOptions = AnalyzeOptions;

function posixWatchPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\/+/, '');
}

export function isRelevantWatchPath(filePath: string): boolean {
  const normalized = posixWatchPath(filePath);
  return (
    normalized.length > 0 &&
    normalized !== '.' &&
    !normalized.startsWith('../') &&
    !path.posix.isAbsolute(normalized) &&
    !path.win32.isAbsolute(filePath)
  );
}

function isGitIgnorePath(filePath: string): boolean {
  return path.posix.basename(posixWatchPath(filePath)) === '.gitignore';
}

function isIgnoreControlPath(filePath: string, noGitignore: boolean): boolean {
  return (
    posixWatchPath(filePath) === '.gitnexusignore' || (!noGitignore && isGitIgnorePath(filePath))
  );
}

/**
 * Queue entry for a change to the `GITNEXUS_RC` file. It lives outside the
 * repository, so it has no repo-relative path; the leading NUL keeps it apart
 * from every real path.
 */
export const EXTERNAL_CONFIG_WATCH_PATH = '\u0000GITNEXUS_RC';

function isConfigControlPath(filePath: string): boolean {
  return filePath === EXTERNAL_CONFIG_WATCH_PATH || posixWatchPath(filePath) === '.gitnexusrc';
}

function isAnalyzerOwnedWatchPath(filePath: string): boolean {
  const normalized = posixWatchPath(filePath).replace(/\/+$/, '');
  return normalized === GITNEXUS_DIR || normalized.startsWith(`${GITNEXUS_DIR}/`);
}

function repoRelativeWatchPath(repoPath: string, candidate: string): string | null {
  const relative = path.relative(repoPath, candidate).replace(/\\/g, '/');
  if (!relative || relative.startsWith('../') || path.isAbsolute(relative)) return null;
  return relative;
}

export interface WatchEnvironmentBaseline {
  readonly maxFileSize: string | undefined;
  readonly workerTimeout: string | undefined;
  readonly verbose: string | undefined;
}

function setEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function positiveInteger(
  value: string | undefined,
  flag: string,
  maximum?: number,
): number | undefined {
  if (value === undefined) return undefined;
  const parsed = parseIntegerOption(value, flag, { minimum: 1 });
  if (maximum !== undefined && parsed > maximum) {
    throw new Error(`${flag} must not exceed ${maximum}`);
  }
  return parsed;
}

function validateWatchCliOptions(cli: WatchCliOptions): void {
  const unsupported = [
    ['--force', cli.force],
    ['--no-parse-cache', cli.parseCache === false],
    ['--repair-fts', cli.repairFts],
    ['--embeddings', cli.embeddings],
    ['--source-worktree', cli.sourceWorktree],
    ['--defer-embeddings', cli.deferEmbeddings],
    ['--drop-embeddings', cli.dropEmbeddings],
    ['--skills', cli.skills],
    ['--default-branch', cli.defaultBranch],
    ['--skip-agents-md', cli.skipAgentsMd],
    ['--instruction-file', cli.instructionFile],
    ['--skip-skills', cli.skipSkills],
    ['--no-stats', cli.stats === false],
    ['--self-commit', cli.selfCommit],
    ['--index-only', cli.indexOnly],
    ['--skip-git', cli.skipGit],
    ['--spring-actuator', cli.springActuator],
    // Rejected under --watch for the same reason as --spring-actuator: the
    // watcher reacts to source changes, and nothing watches an out-of-band
    // document directory. Honouring the flag here would read the documents once
    // and then quietly serve a stale answer for the rest of the session.
    ['--asyncapi-spec', cli.asyncapiSpec],
    ['walCheckpointThreshold', cli.walCheckpointThreshold],
    ['embeddingThreads', cli.embeddingThreads],
    ['embeddingBatchSize', cli.embeddingBatchSize],
    ['embeddingSubBatchSize', cli.embeddingSubBatchSize],
    ['embeddingDevice', cli.embeddingDevice],
    ['embeddingBaseUrl', cli.embeddingBaseUrl],
    ['embeddingModel', cli.embeddingModel],
    ['--embedding-auth-token', cli.embeddingAuthToken],
    ['--embedding-dims', cli.embeddingDims],
  ].filter(([, value]) => value !== undefined && value !== false);
  if (unsupported.length > 0) {
    throw new Error(
      `analyze --watch does not support ${unsupported.map(([name]) => name).join(', ')}`,
    );
  }
}

export async function resolveWatchOptions(
  repoPath: string,
  cli: WatchCliOptions,
  baseline: WatchEnvironmentBaseline,
  reportIgnoredConfig: (names: readonly string[]) => void = () => {},
): Promise<CoreAnalyzeOptions> {
  validateWatchCliOptions(cli);
  const config = (await loadAnalyzeConfigStrict(repoPath)) ?? {};
  const merged = mergeAnalyzeOptions(cli, config);
  reportIgnoredConfig(
    [
      ['embeddings', config.embeddings],
      ['dropEmbeddings', config.dropEmbeddings],
      ['defaultBranch', config.defaultBranch],
      ['skipAgentsMd', config.skipAgentsMd !== undefined],
      ['instructionFile', config.instructionFile !== undefined],
      ['skipSkills', config.skipSkills !== undefined],
      ['stats', config.stats !== undefined],
      ['springActuator', config.springActuator],
      ['walCheckpointThreshold', config.walCheckpointThreshold],
      ['embeddingThreads', config.embeddingThreads],
      ['embeddingBatchSize', config.embeddingBatchSize],
      ['embeddingSubBatchSize', config.embeddingSubBatchSize],
      ['embeddingDevice', config.embeddingDevice],
      ['embeddingBaseUrl', config.embeddingBaseUrl],
      ['embeddingModel', config.embeddingModel],
    ]
      .filter(([, value]) => value !== undefined && value !== false)
      .map(([name]) => String(name)),
  );
  const branch =
    merged.branch === undefined ? undefined : validateBranchName(merged.branch, '--branch');
  // Same refusal as a one-shot analyze: a blank name must not reach the registry.
  if (merged.name?.trim() === '') {
    throw new Error('--name must not be empty.');
  }
  const workerPoolSize = positiveInteger(merged.workers, '--workers');
  const workerTimeoutSeconds = positiveInteger(merged.workerTimeout, 'workerTimeout');
  const maxFileSize = positiveInteger(merged.maxFileSize, 'maxFileSize', MAX_FILE_SIZE_KB);
  const processDetection = parseProcessDetectionBudgetStrings(
    {
      maxProcesses: merged.maxProcesses,
      maxProcessBranching: merged.maxProcessBranching,
      maxProcessTraceDepth: merged.maxProcessTraceDepth,
      maxEntryPointCandidates: merged.maxEntryPointCandidates,
    },
    (flag, raw) => {
      cliWarn(formatInvalidProcessDetectionOverride(flag, raw));
    },
  );
  const resources = resolveHostAnalysisResources({
    totalMb: positiveInteger(merged.resourceBudget, '--resource-budget'),
    mainHeapMb:
      positiveInteger(cli.memoryBudget, '--memory-budget') ??
      positiveInteger(process.env.GITNEXUS_ANALYSIS_MAIN_HEAP_MB, 'admitted main heap') ??
      Math.ceil(getHeapStatistics().heap_size_limit / 1024 ** 2),
    workers: workerPoolSize,
    includeEmbeddings: await analysisMayEmbed(repoPath, { branch }),
    includeVectorExport: await analysisMayExportLegacyVectors(repoPath, { branch, watch: true }),
    supervisorBytes:
      process.env.GITNEXUS_ANALYSIS_SUPERVISOR_BYTES === undefined
        ? analysisSupervisorReservation()
        : Number(process.env.GITNEXUS_ANALYSIS_SUPERVISOR_BYTES),
  });

  setEnvironment(
    'GITNEXUS_MAX_FILE_SIZE',
    maxFileSize === undefined ? baseline.maxFileSize : String(maxFileSize),
  );
  if (workerTimeoutSeconds !== undefined) {
    process.env.GITNEXUS_WORKER_SUB_BATCH_TIMEOUT_MS = String(workerTimeoutSeconds * 1000);
  } else {
    setEnvironment('GITNEXUS_WORKER_SUB_BATCH_TIMEOUT_MS', baseline.workerTimeout);
  }
  setEnvironment('GITNEXUS_VERBOSE', merged.verbose ? '1' : baseline.verbose);

  return {
    resources,
    graphPublication: 'auto',
    pdg: merged.pdg,
    skipFts: merged.skipFts,
    branch,
    registryName: merged.name,
    allowDuplicateName: merged.allowDuplicateName,
    workerPoolSize,
    maxProcesses: processDetection.maxProcesses,
    maxProcessBranching: processDetection.maxProcessBranching,
    maxProcessTraceDepth: processDetection.maxProcessTraceDepth,
    maxEntryPointCandidates: processDetection.maxEntryPointCandidates,
    fetchWrappers: merged.fetchWrappers,
    routeHookConfig: {
      routeFrameworkAliases: merged.routeFrameworkAliases,
      routeHandlerWrappers: merged.routeHandlerWrappers,
    },
    skipAgentsMd: true,
    skipSkills: true,
    noStats: true,
    // Windows normally updates in place. Let core protect a named generation
    // when an independent serve process is attached to this exact slot.
    atomicIncremental: process.platform === 'win32' ? undefined : true,
  };
}

function refreshSummary(
  result: AnalyzeResult,
  observedPaths: readonly string[],
  durationMs: number,
  lastSuccessfulRefreshAt: string,
): string {
  const measured = result.incrementalStats;
  const changed = measured?.changedFiles ?? (result.alreadyUpToDate ? 0 : observedPaths.length);
  const reparsed =
    measured?.reparsedFiles ??
    (typeof result.pipelineResult?.reparsedFileCount === 'number'
      ? result.pipelineResult.reparsedFileCount
      : 0);
  const dependents = measured?.affectedDependents ?? 0;
  const mode = measured?.writeMode ?? (result.alreadyUpToDate ? 'no-op' : 'full');
  return (
    `Refresh complete: ${changed} changed, ${reparsed} re-parsed, ` +
    `${dependents} affected dependent(s), ${durationMs}ms, ${mode}; ` +
    `last success ${lastSuccessfulRefreshAt}`
  );
}

async function waitUntilReady(watcher: FSWatcher): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const ready = () => {
      watcher.off('error', failed);
      resolve();
    };
    const failed = (error: unknown) => {
      watcher.off('ready', ready);
      reject(error);
    };
    watcher.once('ready', ready);
    watcher.once('error', failed);
  });
}

export interface WatchFileLoop {
  readonly waitForIdle: () => Promise<void>;
  readonly close: () => Promise<void>;
}

class WatchControlReloadError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'WatchControlReloadError';
  }
}

export function shouldStopAfterWatchRefreshFailure(
  error: unknown,
  paths: readonly string[],
): boolean {
  if (isIndexLockGuardTimeout(error)) {
    return true;
  }
  return (
    paths.length > 0 &&
    !(error instanceof WatchControlReloadError) &&
    analyzeFailureMayHaveMutatedLiveIndex(error)
  );
}

/** Start the real filesystem watcher with bounded, serialized refreshes. */
export async function startWatchFileLoop(
  repoPath: string,
  debounceMs: number,
  refresh: (paths: readonly string[]) => Promise<void>,
  onError: WatchRefreshError,
  onWatcherError: (error: unknown) => void = (error) => onError(error, []),
  /** Absolute `GITNEXUS_RC` path; its edits, replacements and removal reload config. */
  externalConfigPath?: string,
  {
    noGitignore = Boolean(process.env.GITNEXUS_NO_GITIGNORE),
    startSignal,
  }: {
    /** Use the same Git ignore policy for filtering paths and reloading controls. */
    noGitignore?: boolean;
    /** Cancels the start: the first refresh does not run. The caller still closes the loop. */
    startSignal?: AbortSignal;
  } = {},
): Promise<WatchFileLoop> {
  const watch = await loadWatch();
  const isIgnoreControl = (filePath: string) => isIgnoreControlPath(filePath, noGitignore);
  let ignorePath = await createWatchIgnorePredicate(repoPath, { noGitignore });
  let ignoreControlValid = true;
  let rearmPending = false;
  let closed = false;
  const queue = new WatchRefreshQueue(
    async (paths) => {
      if (
        paths.some(isIgnoreControl) ||
        paths.some(ignorePath.declarationCoverageChanged) ||
        !ignoreControlValid
      ) {
        const retryingInvalidControls = !ignoreControlValid;
        try {
          ignorePath = await createWatchIgnorePredicate(repoPath, { noGitignore });
          ignoreControlValid = true;
          rearmPending = true;
        } catch (error) {
          ignoreControlValid = false;
          throw new WatchControlReloadError(
            retryingInvalidControls
              ? new Error(
                  'Ignore controls remain invalid; fix them before indexing more changes.',
                  {
                    cause: error,
                  },
                )
              : error,
          );
        }
      }
      // Re-arm before refreshing, never after: the refresh reads the whole
      // repository, so a write that lands while the replacement watcher is
      // arming is still picked up by this refresh, and a write that lands
      // afterwards is reported by the armed watcher.
      if (rearmPending) await rearmWatcher();
      await refresh(paths);
    },
    onError,
    debounceMs,
    {
      maxWaitMs: Math.max(2_000, debounceMs * 10),
      maxPendingPaths: 1_000,
      holdEventsUntilInitialRefresh: true,
      isPriorityPath: (filePath) => isIgnoreControl(filePath) || isConfigControlPath(filePath),
    },
  );

  const createWatcher = (): FSWatcher => {
    const presenceOnly = new Set<string>();
    const created: FSWatcher = watch(repoPath, {
      ignoreInitial: true,
      atomic: true,
      followSymlinks: false,
      awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 20 },
      ignored: (candidate, stats) => {
        const relative = repoRelativeWatchPath(repoPath, candidate);
        if (relative !== null && isAnalyzerOwnedWatchPath(relative)) return true;
        if (relative !== null && isGitIgnorePath(relative)) return noGitignore;
        if (relative !== null && (isIgnoreControl(relative) || isConfigControlPath(relative))) {
          return false;
        }
        // Chokidar may ask before lstat. A directory-only rule or negation
        // must not prematurely prune the other interpretation of the path.
        const ignored = stats
          ? ignorePath(candidate, stats.isDirectory())
          : ignorePath(candidate, false) && ignorePath(candidate, true);
        if (
          ignored &&
          relative &&
          ignorePath.watchesDeclarationPresence(relative, stats?.isDirectory())
        ) {
          presenceOnly.add(relative);
          return false;
        }
        return ignored;
      },
    });
    // Events from an instance being retired are kept: they overlap with the
    // replacement's coverage and the queue coalesces the duplicates.
    created.on('all', (event, changedPath) => {
      if (event !== 'add' && event !== 'change' && event !== 'unlink') return;
      const relative = repoRelativeWatchPath(repoPath, changedPath);
      if (relative && isRelevantWatchPath(relative) && !isAnalyzerOwnedWatchPath(relative)) {
        // Only creation and removal of an ignored competitor can change coverage.
        if (event === 'change' && presenceOnly.has(relative)) {
          // An atomic save can replace an ignored link with a regular source.
          if (ignorePath(changedPath, false)) return;
          presenceOnly.delete(relative);
        }
        queue.enqueue(relative);
      }
    });
    created.on('error', (error) => {
      // Replacement failures before the swap are reported through `waitUntilReady`.
      if (created !== watcher) return;
      // Chokidar can surface a transient EPERM on Windows while an ignored
      // analyzer-owned path is replaced. Re-arm the watcher and force one
      // bounded catch-up refresh so a missed event cannot leave the graph
      // stale. Other watcher errors may mean coverage was lost and stay fatal.
      if (TRANSIENT_WATCH_ERROR_CODES.has((error as NodeJS.ErrnoException).code ?? '')) {
        rearmPending = true;
        queue.enqueue(WATCH_FULL_REFRESH_PATH);
        return;
      }
      onWatcherError(error);
    });
    return created;
  };

  let watcher: FSWatcher = createWatcher();

  // Poll this one explicit path: stat follows symlinks, and continues observing
  // the path after atomic saves, target deletion/restoration or link retargeting.
  // Watching only the link's directory misses writes in the target directory.
  const configPath =
    externalConfigPath === undefined ? undefined : path.resolve(externalConfigPath);
  const configChanged = () => {
    logger.debug({ file: configPath }, 'watch: GITNEXUS_RC changed; reloading config');
    queue.enqueue(EXTERNAL_CONFIG_WATCH_PATH);
  };

  // A commit or a new branch changes no source file, but the index records the
  // commit and branch it was built from and is out of date until both are updated.
  // Ask Git instead of watching its files: which of them change depends on the ref
  // format, linked worktrees, packed refs and whether the log is on.
  let head: string | null | undefined;
  let headTimer: NodeJS.Timeout | undefined;
  const headAbort = new AbortController();
  const headSignal = startSignal
    ? AbortSignal.any([startSignal, headAbort.signal])
    : headAbort.signal;
  const pollHead = async (): Promise<void> => {
    const current = await readHeadIdentity(repoPath, headSignal);
    if (closed) return;
    // The first poll only sets the value to compare with. If it fails, the next
    // one that works starts a refresh, because a commit may have been missed.
    if (head === undefined) head = current;
    else if (current !== null && current !== head) {
      head = current;
      queue.enqueue(WATCH_FULL_REFRESH_PATH);
    }
    headTimer = setTimeout(() => void pollHead(), HEAD_POLL_MS);
  };
  const closeAll = async () => {
    closed = true;
    if (configPath) unwatchFile(configPath, configChanged);
    // Cancel Git too, or a slow command would keep the process alive.
    clearTimeout(headTimer);
    headAbort.abort();
    // Stop the queue first: waiting for anything else would leave time for a retry.
    await Promise.all([queue.close(), watcher.close()]);
  };

  // Chokidar emits `ready` once per instance and `add()` returns before the
  // rescan it starts has finished, with no signal for that completion. A file
  // an ignore-rule reload has just unignored is therefore still unregistered
  // when `add()` returns, and because `ignoreInitial` suppresses the `add` the
  // rescan would emit, an immediate rewrite of that file is dropped for good
  // (reproduced on chokidar 4 and 5). So re-arm by arming a replacement
  // watcher and awaiting its `ready` instead. The outgoing instance keeps
  // reporting until the replacement is armed, so the swap has no blind window,
  // and a replacement that fails to arm leaves the working instance in place.
  const rearmWatcher = async (): Promise<void> => {
    rearmPending = false;
    if (closed) return;
    const replacement = createWatcher();
    try {
      await waitUntilReady(replacement);
    } catch (error) {
      rearmPending = true;
      try {
        await replacement.close();
      } catch {
        // The instance never became live; the arm error is the one to report.
      }
      throw new WatchControlReloadError(
        new Error('Unable to re-arm the filesystem watcher', { cause: error }),
      );
    }
    const retired = watcher;
    watcher = replacement;
    await retired.close();
    // `close()` can land between arming the replacement and the swap above.
    if (closed) await replacement.close();
  };

  try {
    if (configPath) watchFile(configPath, { interval: 100 }, configChanged);
    const firstPoll = pollHead();
    await waitUntilReady(watcher);
    // Before the first refresh, or a commit during it would go unnoticed.
    await firstPoll;
    if (!startSignal?.aborted) await queue.runInitial();
  } catch (error) {
    await closeAll();
    throw error;
  }

  return {
    waitForIdle: () => queue.waitForIdle(),
    close: closeAll,
  };
}

async function resolveWatchRepositoryPath(requested: string): Promise<string> {
  if (process.platform === 'win32') return fs.realpath(requested);

  // The watcher does not follow symlinks. Decoding a non-UTF-8 target with
  // replacement characters can select a different checkout with its own .git.
  const original = await fs.stat(requested, { bigint: true });
  const bytes = await fs.realpath(requested, { encoding: 'buffer' });
  if (!isUtf8(bytes)) {
    throw new Error(`Cannot access path (resolved watch path is not valid UTF-8): ${requested}`);
  }
  const resolved = bytes.toString();
  const target = await fs.stat(resolved, { bigint: true });
  if (original.dev !== target.dev || original.ino !== target.ino) {
    throw new Error(`Directory changed while resolving path: ${requested}`);
  }
  return resolved;
}

export async function watchCommandWithRunnerIdentity(
  runnerIdentityAtBootstrap: AnalyzerRunnerIdentity,
  inputPath?: string,
  cliOptions: WatchCliOptions = {},
): Promise<void> {
  const priorMainHeap = process.env.GITNEXUS_ANALYSIS_MAIN_HEAP_MB;
  const priorSupervisor = process.env.GITNEXUS_ANALYSIS_SUPERVISOR_BYTES;
  const cancellation = new AbortController();
  let stopWatching: (() => void) | undefined;
  const cancel = () => {
    cancellation.abort();
    stopWatching?.();
  };
  const onControlMessage = (message: unknown) => {
    if ((message as { type?: unknown } | null)?.type === 'cancel') cancel();
  };
  process.on('message', onControlMessage);
  process.once('disconnect', cancel);
  try {
    if (process.send) {
      if (!process.connected) cancel();
      else
        process.send({ type: 'analysis-watch-ready' }, (error) => {
          if (error) cancel();
        });
    }
    const requestedRepoPath = inputPath ? path.resolve(inputPath) : getGitRoot(process.cwd());
    if (requestedRepoPath === null || !hasGitDir(requestedRepoPath)) {
      cliError('  gitnexus analyze --watch requires a Git repository.');
      process.exitCode = 1;
      return;
    }
    let repoPath: string;
    try {
      repoPath = await resolveWatchRepositoryPath(requestedRepoPath);
      validateWatchCliOptions(cliOptions);
      const manualHeap = usesManualAnalysisHeap(cliOptions.memoryBudget);
      const manual = manualHeap ? manualHeapAdmission() : {};
      const admission = resolveHostAnalysisResources({
        totalMb: positiveInteger(cliOptions.resourceBudget, '--resource-budget'),
        mainHeapMb: manualHeap
          ? manual.mainHeapMb
          : (positiveInteger(cliOptions.memoryBudget, '--memory-budget') ??
            positiveInteger(process.env.GITNEXUS_ANALYSIS_MAIN_HEAP_MB, 'admitted main heap')),
        mainHeapLimitMb: manual.mainHeapLimitMb,
        workers: positiveInteger(cliOptions.workers, '--workers'),
        includeEmbeddings: await analysisMayEmbed(repoPath, { branch: cliOptions.branch }),
        includeVectorExport: await analysisMayExportLegacyVectors(repoPath, {
          branch: cliOptions.branch,
          watch: true,
        }),
        supervisorBytes:
          process.env.GITNEXUS_ANALYSIS_SUPERVISOR_BYTES === undefined
            ? analysisSupervisorReservation()
            : Number(process.env.GITNEXUS_ANALYSIS_SUPERVISOR_BYTES),
      });
      if (cancellation.signal.aborted) return;
      process.env.GITNEXUS_ANALYSIS_MAIN_HEAP_MB = String(admission.mainHeapMb);
      process.env.GITNEXUS_ANALYSIS_SUPERVISOR_BYTES = String(admission.supervisorBytes);
      if (
        !manualHeap &&
        (await ensureHeap({
          cleanForwardedTermination: true,
          memoryBudget: cliOptions.memoryBudget,
          admittedHeapMb: admission.mainHeapMb,
        }))
      )
        return;
      await requireStoragePath(repoPath, ANALYZE_STORAGE_REQUIREMENTS);
    } catch (error) {
      cliError(`  ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
      return;
    }
    const baselineEnvironment: WatchEnvironmentBaseline = {
      maxFileSize: process.env.GITNEXUS_MAX_FILE_SIZE,
      workerTimeout: process.env.GITNEXUS_WORKER_SUB_BATCH_TIMEOUT_MS,
      verbose: process.env.GITNEXUS_VERBOSE,
    };
    try {
      let ignoredConfigSignature: string | undefined;
      const reportIgnoredConfig = (names: readonly string[]) => {
        const signature = [...names].sort().join(',');
        if (signature === ignoredConfigSignature) return;
        ignoredConfigSignature = signature;
        if (names.length > 0) {
          cliWarn(`Watch mode ignores unsupported .gitnexusrc settings: ${names.join(', ')}.`);
        }
      };
      let debounceMs: number;
      let analyzeOptions: CoreAnalyzeOptions;
      try {
        debounceMs =
          positiveInteger(
            cliOptions.debounce ?? String(DEFAULT_DEBOUNCE_MS),
            '--debounce',
            MAX_TIMER_DELAY_MS,
          ) ?? DEFAULT_DEBOUNCE_MS;
        analyzeOptions = await resolveWatchOptions(
          repoPath,
          cliOptions,
          baselineEnvironment,
          reportIgnoredConfig,
        );
      } catch (error) {
        cliError(`  ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
        return;
      }

      if (cancellation.signal.aborted) return;
      const stopped = new Promise<void>((resolve) => {
        stopWatching = resolve;
      });
      const stop = cancel;
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        let loop: WatchFileLoop;
        let fatalRefreshError: unknown;
        let configControlValid = true;
        let lastSuccessfulRefreshAt: string | undefined;
        try {
          loop = await startWatchFileLoop(
            repoPath,
            debounceMs,
            async (paths) => {
              if (paths.length === 0 || paths.some(isConfigControlPath) || !configControlValid) {
                const retryingInvalidConfig = !configControlValid;
                try {
                  analyzeOptions = await resolveWatchOptions(
                    repoPath,
                    cliOptions,
                    baselineEnvironment,
                    reportIgnoredConfig,
                  );
                  configControlValid = true;
                } catch (error) {
                  configControlValid = false;
                  throw new WatchControlReloadError(
                    retryingInvalidConfig
                      ? new Error(
                          'Configuration remains invalid; fix it before indexing more changes.',
                          {
                            cause: error,
                          },
                        )
                      : error,
                  );
                }
              }
              const startedAt = Date.now();
              const result = await runFullAnalysis(
                repoPath,
                analyzeOptions,
                {
                  onProgress: () => {},
                  onLog:
                    process.env.GITNEXUS_VERBOSE === '1'
                      ? (message) => cliInfo(`  ${message}`)
                      : undefined,
                },
                runnerIdentityAtBootstrap,
              );
              lastSuccessfulRefreshAt = new Date().toISOString();
              if (paths.length === 0) {
                cliInfo(
                  result.alreadyUpToDate
                    ? `Watching ${repoPath}; index is up to date.`
                    : `Watching ${repoPath}; initial index ready in ${Date.now() - startedAt}ms.`,
                );
              } else {
                cliInfo(
                  refreshSummary(result, paths, Date.now() - startedAt, lastSuccessfulRefreshAt),
                );
              }
            },
            (error, paths) => {
              const detail = paths.length > 0 ? ` (${paths.length} queued path(s))` : '';
              if (shouldStopAfterWatchRefreshFailure(error, paths)) {
                fatalRefreshError = error;
                const guardTimeout = isIndexLockGuardTimeout(error);
                cliError(
                  `Refresh failed${detail}: ${error instanceof Error ? error.message : String(error)}. ` +
                    (guardTimeout
                      ? 'Watch mode is stopping because the acquisition guard needs quiesced recovery; see RUNBOOK.md.'
                      : 'Watch mode is stopping because the live index may have been updated in place.'),
                  guardTimeout
                    ? { recoveryHint: 'index-lock-guard-recovery', guardPath: error.guardPath }
                    : undefined,
                );
                stopWatching();
                return;
              }
              const lastSuccess = lastSuccessfulRefreshAt ?? 'none yet';
              cliWarn(
                `Refresh failed${detail}: ${error instanceof Error ? error.message : String(error)}. ` +
                  `Retry scheduled; last success ${lastSuccess}.`,
              );
            },
            (error) => {
              fatalRefreshError = error;
              cliError(
                `Watcher failed: ${error instanceof Error ? error.message : String(error)}. ` +
                  'Watch mode is stopping.',
              );
              stopWatching();
            },
            process.env[GITNEXUS_RC_ENV]?.trim() || undefined,
            { startSignal: cancellation.signal },
          );
        } catch (error) {
          cliError(
            `  Unable to start watcher: ${error instanceof Error ? error.message : String(error)}`,
          );
          process.exitCode = 1;
          return;
        }

        await stopped;
        await loop.close();
        if (fatalRefreshError !== undefined) process.exitCode = 1;
      } finally {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
      }
    } finally {
      setEnvironment('GITNEXUS_MAX_FILE_SIZE', baselineEnvironment.maxFileSize);
      setEnvironment('GITNEXUS_WORKER_SUB_BATCH_TIMEOUT_MS', baselineEnvironment.workerTimeout);
      setEnvironment('GITNEXUS_VERBOSE', baselineEnvironment.verbose);
    }
  } finally {
    setEnvironment('GITNEXUS_ANALYSIS_MAIN_HEAP_MB', priorMainHeap);
    setEnvironment('GITNEXUS_ANALYSIS_SUPERVISOR_BYTES', priorSupervisor);
    process.removeListener('message', onControlMessage);
    process.removeListener('disconnect', cancel);
  }
}
