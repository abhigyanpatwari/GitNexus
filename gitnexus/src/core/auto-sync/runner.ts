import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { loadGroupConfig } from '../group/config-parser.js';
import { getDefaultGitnexusDir, getGroupDir } from '../group/storage.js';
import { syncGroup } from '../group/sync.js';
import {
  getStoragePaths,
  loadMeta,
  registerRepo,
  resolveBranchPlacement,
  type RepoMeta,
} from '../../storage/repo-manager.js';
import { embeddingsFromGitnexusRc } from '../gitnexus-rc-embeddings.js';
import { getAutoSyncRepoIdentity } from './config.js';
import { extractRepoNameFromRemoteUrl } from './repo.js';
import { cloneOrPull, runGit } from '../git-clone.js';
import { resolveConfiguredCloneRoot } from './path-security.js';
import {
  buildStateKey,
  loadAutoSyncState,
  saveAutoSyncState,
  shouldAnalyzeCommit,
  writeProjectCommitInfo,
  type AutoSyncAnalyzeStatus,
  type AutoSyncCommitStateEntry,
  type ProjectCommitInfoEntry,
} from './state.js';
import type { AutoSyncConfig, AutoSyncProjectConfig } from './config.js';
import {
  AutoSyncAnalysisError,
  runAutoSyncAnalysis,
  type AutoSyncAnalysisRunner,
} from './analysis-worker-launch.js';

export interface AutoSyncLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface AutoSyncRunDeps {
  cloneOrPull: typeof cloneOrPull;
  getCurrentBranch: (repoPath: string, timeoutMs: number) => Promise<string | undefined>;
  getCurrentCommit: (repoPath: string, timeoutMs: number) => Promise<string>;
  getExistingPdgMode: (repoPath: string, branch: string, graphExists: boolean) => Promise<boolean>;
  hasGraph: (repoPath: string, branch: string) => Promise<boolean>;
  runAnalysis: AutoSyncAnalysisRunner;
  registerRepo: typeof registerRepo;
  resolveBranchPlacement: typeof resolveBranchPlacement;
  loadState: typeof loadAutoSyncState;
  saveState: typeof saveAutoSyncState;
  writeCommitInfo: typeof writeProjectCommitInfo;
  addRepoToGroup: typeof addRepoToGroup;
  syncGroupByName: typeof syncGroupByName;
  resolveCloneRoot: typeof resolveConfiguredCloneRoot;
  getAvailableMemoryGB: () => number;
}

export interface AutoSyncRunResult {
  synced: number;
  analyzed: number;
  skippedAnalysis: number;
  failed: number;
  /** True when a timed-out analyze worker was left running and may still hold the index lock. */
  abandonedAnalysisWorker?: boolean;
}

const _require = createRequire(import.meta.url);
const yaml = _require('js-yaml') as typeof import('js-yaml');

const DEFAULT_LOGGER: AutoSyncLogger = {
  info: (message) => process.stderr.write(`${message}\n`),
  warn: (message) => process.stderr.write(`${message}\n`),
  error: (message) => process.stderr.write(`${message}\n`),
};

const DEFAULT_DEPS: AutoSyncRunDeps = {
  cloneOrPull,
  getCurrentBranch: async (repoPath, timeoutMs) => {
    const branch = (await runGit(['branch', '--show-current'], repoPath, { timeoutMs })).trim();
    return branch || undefined;
  },
  getCurrentCommit: async (repoPath, timeoutMs) =>
    (await runGit(['rev-parse', 'HEAD'], repoPath, { timeoutMs })).trim(),
  getExistingPdgMode: async (repoPath, branch, graphExists) => {
    const placement = await resolveBranchPlacement(repoPath, branch);
    const paths = getStoragePaths(repoPath, placement.branch);
    const meta = await loadMeta(path.dirname(paths.metaPath));
    if (meta) return meta.pdg !== undefined;
    if (!graphExists) return false;
    throw new Error(
      `Cannot determine whether the existing index at ${paths.lbugPath} contains PDG data because its metadata is missing or unreadable.`,
    );
  },
  hasGraph: async (repoPath, branch) => {
    const placement = await resolveBranchPlacement(repoPath, branch);
    const { lbugPath } = getStoragePaths(repoPath, placement.branch);
    try {
      if (!(await fs.stat(lbugPath)).isFile()) {
        throw new Error(`Expected a regular graph file at ${lbugPath}.`);
      }
      return true;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      throw error;
    }
  },
  runAnalysis: runAutoSyncAnalysis,
  registerRepo,
  resolveBranchPlacement,
  loadState: loadAutoSyncState,
  saveState: saveAutoSyncState,
  writeCommitInfo: writeProjectCommitInfo,
  addRepoToGroup,
  syncGroupByName,
  resolveCloneRoot: resolveConfiguredCloneRoot,
  getAvailableMemoryGB: () => Math.floor(process.availableMemory?.() ?? 0) / 1024 / 1024 / 1024,
};

export async function runAutoSyncOnce(
  config: AutoSyncConfig,
  options: {
    deps?: Partial<AutoSyncRunDeps>;
    logger?: AutoSyncLogger;
    now?: () => Date;
    signal?: AbortSignal;
    onAnalysisCancellationRequested?: () => void;
  } = {},
): Promise<AutoSyncRunResult> {
  const deps = { ...DEFAULT_DEPS, ...options.deps };
  const logger = options.logger ?? DEFAULT_LOGGER;
  const now = options.now ?? (() => new Date());
  throwIfAborted(options.signal);
  const state = await deps.loadState();
  throwIfAborted(options.signal);
  const groupsToSync = new Set<string>();
  const groupStateKeys = new Map<string, string[]>();
  const result: AutoSyncRunResult = { synced: 0, analyzed: 0, skippedAnalysis: 0, failed: 0 };
  let abandonedAnalysisWorker = false;
  const commitInfoEntries: ProjectCommitInfoEntry[] = [];
  const actualConcurrency = resolveActualConcurrency(
    config.maxConcurrency,
    deps.getAvailableMemoryGB(),
  );
  logger.info(
    `[auto-sync] Starting sync loop with max_concurrency=${actualConcurrency} analyze_failure_threshold=${config.analyzeFailureThreshold}.`,
  );

  const workItems = await buildWorkItems(config, deps);
  // What will actually run at once. One repo means one worker, so the common
  // single-project case still hands that worker the whole machine budget.
  const analysisParallelism = Math.max(1, Math.min(actualConcurrency, workItems.length));
  const repoResults = await mapWithConcurrency(
    workItems,
    actualConcurrency,
    options.signal,
    async (item) => {
      const lastSyncTime = now().toISOString();
      try {
        throwIfAborted(options.signal);
        if (!item.cloneRoot || !item.repoName || !item.targetDir) {
          throw new Error(item.error ?? 'Invalid auto-sync work item');
        }
        const repoName = item.repoName;
        const targetDir = item.targetDir;
        const syncResult = await syncFirstAvailableBranch({
          item,
          repoName,
          targetDir,
          timeoutMs: config.repoGitTimeoutMs,
          allowedHosts: config.allowedHosts,
          deps,
          logger,
        });
        throwIfAborted(options.signal);
        if (syncResult.ok === false) {
          logger.error(
            `[auto-sync] Repository sync failed for ${item.remoteUrl}; no configured branch could be pulled: ${syncResult.message}`,
          );
          return {
            kind: 'failed' as const,
            project: item.project,
            remoteUrl: item.remoteUrl,
            targetDir,
            branch: item.project.branches[0],
            status: syncResult.status,
            analyzeConsecutiveFailures: 0,
            lastSyncTime,
          };
        }

        const currentBranch = syncResult.branch;

        const currentCommit = await deps.getCurrentCommit(targetDir, config.repoGitTimeoutMs);
        const stateKey = buildStateKey(targetDir, currentBranch);
        const previous = state[stateKey];
        // A PDG override or changed commit must never bypass an invalid graph path.
        const graphExists = await deps.hasGraph(targetDir, currentBranch);
        let existingPdg: boolean | undefined;
        try {
          existingPdg = await deps.getExistingPdgMode(targetDir, currentBranch, graphExists);
        } catch (error: unknown) {
          if (item.project.pdg === undefined) {
            throw new Error(
              `${error instanceof Error ? error.message : String(error)} ` +
                'Refusing to analyze so the live graph is preserved.',
            );
          }
          logger.warn(
            `[auto-sync] Existing PDG mode could not be determined for ${targetDir}; ` +
              `applying explicit pdg=${item.project.pdg}.`,
          );
        }
        const requestedPdg = item.project.pdg ?? existingPdg!;
        const pdgModeChanged = existingPdg === undefined || requestedPdg !== existingPdg;
        let analyzeStatus: AutoSyncAnalyzeStatus = 'skipped';
        let analyzedCommitId = previous?.analyzedCommitId;
        let analyzeConsecutiveFailures = previous?.analyzeConsecutiveFailures ?? 0;
        let lastAnalyzeError = previous?.lastAnalyzeError;
        const groupSyncPending = previous?.groupSyncPending === true;
        let stats: RepoMeta['stats'] | undefined;

        const previousRequestedPdg = previous?.requestedPdg ?? existingPdg;
        if (
          previous &&
          (previous.codeCommitId !== currentCommit || previousRequestedPdg !== requestedPdg)
        ) {
          analyzeConsecutiveFailures = 0;
          lastAnalyzeError = undefined;
        }

        if (item.project.pdg === undefined && existingPdg) {
          logger.info(
            `[auto-sync] Preserving existing PDG mode for ${targetDir}; project configuration does not set pdg.`,
          );
        } else if (item.project.pdg === false && existingPdg) {
          logger.warn(
            `[auto-sync] PDG is explicitly disabled for ${targetDir}; the next successful rebuild will remove existing PDG data.`,
          );
        }

        if (analyzeConsecutiveFailures >= config.analyzeFailureThreshold) {
          analyzeStatus = 'threshold_skipped';
          logger.error(
            `[auto-sync] Skip analysis for ${targetDir}; analyze consecutive failures ${analyzeConsecutiveFailures}/${config.analyzeFailureThreshold} reached threshold. Fix the repository or clear auto-sync state before retrying.`,
          );
        } else if (
          pdgModeChanged ||
          shouldAnalyzeCommit({
            currentCommit,
            previousAnalyzedCommit: previous?.analyzedCommitId,
            previousStatus: previous?.lastAnalyzeStatus,
          }) ||
          // The state can outlive the graph (`gitnexus clean`, a deleted clone).
          !graphExists
        ) {
          try {
            const rcEmbeddings = await embeddingsFromGitnexusRc(targetDir);
            const analysis = await deps.runAnalysis(
              targetDir,
              {
                branch: currentBranch,
                skipAgentsMd: true,
                skipSkills: true,
                ...(item.project.pdg === undefined
                  ? { preserveExistingPdg: true }
                  : { pdg: requestedPdg }),
                atomicIncremental: true,
                ...rcEmbeddings,
              },
              config.analyzeTimeoutMs,
              options.signal,
              options.onAnalysisCancellationRequested,
              analysisParallelism,
            );
            throwIfAborted(options.signal);
            stats = analysis.stats;
            analyzeStatus = 'success';
            analyzedCommitId = currentCommit;
            analyzeConsecutiveFailures = 0;
            lastAnalyzeError = undefined;
          } catch (err: unknown) {
            if (options.signal?.aborted) throw err;
            analyzeStatus = 'failed';
            lastAnalyzeError = shortErrorMessage(err);
            // The persisted summary stays short, but the log is the only place the
            // failure diagnosis appended to the message (#3530) reaches an operator.
            // That diagnosis is the message tail, so an oversized message keeps its tail.
            const loggedError = loggedErrorMessage(err);
            if (isAbandonedAnalyzeWorkerError(err)) abandonedAnalysisWorker = true;
            if (isRetryableAnalyzeContention(err)) {
              logger.error(
                `[auto-sync] Analysis failed for ${targetDir}; retryable leftover-worker or index-lock wait (not counted toward threshold): ${loggedError}`,
              );
            } else {
              analyzeConsecutiveFailures += 1;
              logger.error(
                `[auto-sync] Analysis failed for ${targetDir}; consecutive failures ${analyzeConsecutiveFailures}/${config.analyzeFailureThreshold}: ${loggedError}`,
              );
            }
          }
        } else {
          logger.info(`[auto-sync] Skip analysis for ${targetDir}; commit and PDG mode unchanged.`);
        }
        throwIfAborted(options.signal);

        return {
          kind: 'synced' as const,
          project: item.project,
          repoName,
          remoteUrl: item.remoteUrl,
          targetDir,
          branch: currentBranch,
          currentCommit,
          analyzedCommitId,
          analyzeStatus,
          analyzeConsecutiveFailures,
          lastAnalyzeError,
          requestedPdg,
          groupSyncPending,
          stats,
          stateKey,
          lastSyncTime,
        };
      } catch (err: unknown) {
        if (options.signal?.aborted) throw err;
        logger.error(
          `[auto-sync] Repository sync failed for ${item.remoteUrl}: ${(err as Error).message}`,
        );
        return {
          kind: 'failed' as const,
          project: item.project,
          remoteUrl: item.remoteUrl,
          targetDir: item.targetDir ?? '',
          status: 'sync_failed' as const,
          lastSyncTime,
        };
      }
    },
  );

  for (const repoResult of repoResults) {
    if (repoResult.kind === 'failed') {
      result.failed += 1;
      commitInfoEntries.push({
        remoteUrl: repoResult.remoteUrl,
        localPath: repoResult.targetDir,
        branch: repoResult.branch,
        status: repoResult.status,
        lastSyncTime: repoResult.lastSyncTime,
      });
      continue;
    }

    result.synced += 1;
    let analyzeStatus = repoResult.analyzeStatus;
    let analyzeConsecutiveFailures = repoResult.analyzeConsecutiveFailures;
    let lastAnalyzeError = repoResult.lastAnalyzeError;
    let analyzedCommitId = repoResult.analyzedCommitId;
    if (analyzeStatus === 'success') {
      const meta: RepoMeta = {
        repoPath: repoResult.targetDir,
        lastCommit: repoResult.currentCommit,
        indexedAt: repoResult.lastSyncTime,
        stats: repoResult.stats!,
        branch: repoResult.branch,
        remoteUrl: repoResult.remoteUrl,
      };
      try {
        // Reproduce the placement the analyze worker already made. Registering
        // without a branch always takes the primary/flat arm, which relabels a
        // pinned branch entry with whatever this tick happened to sync — visible
        // on the documented branch-fallback path.
        const placement = await deps.resolveBranchPlacement(
          repoResult.targetDir,
          repoResult.branch,
        );
        await deps.registerRepo(repoResult.targetDir, meta, {
          name: getAutoSyncRepoIdentity(repoResult.remoteUrl, config.allowedHosts),
          // Omitted rather than passed as undefined, so a primary index is
          // registered with the same option shape it had before this branch.
          ...(placement.branch ? { branch: placement.branch } : {}),
        });
        result.analyzed += 1;
      } catch (err: unknown) {
        analyzeStatus = 'failed';
        analyzedCommitId = undefined;
        analyzeConsecutiveFailures += 1;
        lastAnalyzeError = `Repository registration failed: ${shortErrorMessage(err)}`;
        result.failed += 1;
        logger.error(`[auto-sync] ${lastAnalyzeError}`);
      }
    } else if (analyzeStatus === 'failed') {
      result.failed += 1;
    } else {
      result.skippedAnalysis += 1;
    }

    const stateEntry: AutoSyncCommitStateEntry = {
      codeCommitId: repoResult.currentCommit,
      analyzedCommitId,
      lastAnalyzeStatus: analyzeStatus,
      requestedPdg: repoResult.requestedPdg,
      analyzeConsecutiveFailures,
      lastAnalyzeError,
      groupSyncPending: repoResult.groupSyncPending,
      lastSyncTime: repoResult.lastSyncTime,
    };
    state[repoResult.stateKey] = stateEntry;

    commitInfoEntries.push({
      remoteUrl: repoResult.remoteUrl,
      localPath: repoResult.targetDir,
      branch: repoResult.branch,
      codeCommitId: repoResult.currentCommit,
      analyzedCommitId,
      status: analyzeStatus,
      analyzeConsecutiveFailures,
      analyzeFailureThreshold: config.analyzeFailureThreshold,
      lastAnalyzeError,
      lastSyncTime: repoResult.lastSyncTime,
    });

    if (repoResult.project.groupName) {
      let groupMembershipOk = false;
      let membershipAdded = false;
      try {
        membershipAdded = await deps.addRepoToGroup(
          repoResult.project,
          getAutoSyncRepoIdentity(repoResult.remoteUrl, config.allowedHosts),
          getAutoSyncRepoIdentity(repoResult.remoteUrl, config.allowedHosts),
        );
        groupMembershipOk = true;
      } catch (err: unknown) {
        result.failed += 1;
        logger.error(
          `[auto-sync] Group update failed for ${repoResult.project.groupName}: ${(err as Error).message}`,
        );
      }
      if (
        groupMembershipOk &&
        (analyzeStatus === 'success' ||
          (membershipAdded && analyzeStatus === 'skipped') ||
          (analyzeStatus === 'skipped' && repoResult.groupSyncPending))
      ) {
        const groupName = repoResult.project.groupName;
        groupsToSync.add(groupName);
        const keys = groupStateKeys.get(groupName) ?? [];
        keys.push(repoResult.stateKey);
        groupStateKeys.set(groupName, keys);
      }
    }
  }

  await deps.saveState(state);
  await deps.writeCommitInfo(commitInfoEntries);
  let groupStateChanged = false;
  for (const groupName of groupsToSync) {
    try {
      await deps.syncGroupByName(groupName);
      for (const stateKey of groupStateKeys.get(groupName) ?? []) {
        if (state[stateKey].groupSyncPending) {
          state[stateKey].groupSyncPending = false;
          groupStateChanged = true;
        }
      }
    } catch (err: unknown) {
      result.failed += 1;
      for (const stateKey of groupStateKeys.get(groupName) ?? []) {
        if (!state[stateKey].groupSyncPending) {
          state[stateKey].groupSyncPending = true;
          groupStateChanged = true;
        }
      }
      logger.error(`[auto-sync] Group sync failed for ${groupName}: ${(err as Error).message}`);
    }
  }
  if (groupStateChanged) await deps.saveState(state);
  if (abandonedAnalysisWorker) result.abandonedAnalysisWorker = true;
  return result;
}

const ANALYZE_FAILURE_LOG_LIMIT = 2000;
const LOG_ELLIPSIS = ' … ';

function flattenErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/\s+/g, ' ');
}

function shortErrorMessage(err: unknown): string {
  return flattenErrorMessage(err).slice(0, 240);
}

// run-analyze appends the failure diagnosis (#3530) as a remedy line followed by
// lines carrying this prefix.
const FAILURE_EVIDENCE_LINE_PREFIX = 'Failure evidence — ';
// The native head an oversized message keeps at least: the persisted summary's length.
const MIN_LOGGED_NATIVE_HEAD = 240;

/**
 * Log variant: the failure diagnosis (#3530) is appended after the native error, so
 * an oversized message keeps its head AND its tail rather than the head alone. The
 * tail covers the whole diagnosis — remedy line included — whenever it fits beside
 * a {@link MIN_LOGGED_NATIVE_HEAD}-character head; the native head gets the rest.
 */
function loggedErrorMessage(err: unknown): string {
  const message = flattenErrorMessage(err);
  if (message.length <= ANALYZE_FAILURE_LOG_LIMIT) return message;
  const lines = (err instanceof Error ? err.message : String(err)).split('\n');
  const firstEvidence = lines.findIndex((line) => line.startsWith(FAILURE_EVIDENCE_LINE_PREFIX));
  const diagnosisLength =
    firstEvidence > 0
      ? lines
          .slice(firstEvidence - 1)
          .join(' ')
          .replace(/\s+/g, ' ').length
      : 0;
  const budget = ANALYZE_FAILURE_LOG_LIMIT - LOG_ELLIPSIS.length;
  const tail = Math.min(
    budget - MIN_LOGGED_NATIVE_HEAD,
    Math.max(Math.floor(budget / 2), diagnosisLength),
  );
  return `${message.slice(0, budget - tail)}${LOG_ELLIPSIS}${message.slice(-tail)}`;
}

const ABANDONED_WORKER_MARKER = 'it was left running so its native work is not interrupted';

function isAbandonedAnalyzeWorkerError(err: unknown): boolean {
  if (err instanceof AutoSyncAnalysisError && err.abandonedWorker) return true;
  return err instanceof Error && err.message.includes(ABANDONED_WORKER_MARKER);
}

function isRetryableAnalyzeContention(err: unknown): boolean {
  if (isAbandonedAnalyzeWorkerError(err)) return true;
  return (
    err instanceof AutoSyncAnalysisError &&
    err.code === 'index-lock-timeout' &&
    err.retryable === true
  );
}

export function getConfiguredRepoPath(
  project: Pick<AutoSyncProjectConfig, 'localPath'>,
  repoName: string,
  remoteUrl?: string,
  allowedHosts?: readonly string[],
): string {
  if (!remoteUrl) return path.resolve(project.localPath, repoName);
  const identity = getAutoSyncRepoIdentity(remoteUrl, allowedHosts);
  return path.resolve(project.localPath, ...identity.split('/').slice(0, -1), repoName);
}

export async function addRepoToGroup(
  project: Pick<AutoSyncProjectConfig, 'groupName'>,
  groupPath: string,
  registryName = groupPath,
): Promise<boolean> {
  if (!project.groupName) return false;
  const groupDir = getGroupDir(getDefaultGitnexusDir(), project.groupName);
  const config = await loadGroupConfig(groupDir);
  if (config.repos[groupPath] === registryName) return false;
  if (config.repos[groupPath] !== undefined) {
    throw new Error(`group path ${groupPath} is already mapped to ${config.repos[groupPath]}`);
  }
  config.repos[groupPath] = registryName;
  await writeGroupConfigAtomic(path.join(groupDir, 'group.yaml'), config);
  return true;
}

export { getAutoSyncRepoIdentity } from './config.js';

export async function syncGroupByName(groupName: string): Promise<void> {
  const groupDir = getGroupDir(getDefaultGitnexusDir(), groupName);
  const config = await loadGroupConfig(groupDir);
  await syncGroup(config, { groupDir });
}

async function writeGroupConfigAtomic(filePath: string, config: unknown): Promise<void> {
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  await fs.writeFile(tmpPath, yaml.dump(config), 'utf-8');
  await fs.rename(tmpPath, filePath);
}

export function resolveActualConcurrency(configured: number, availableMemoryGB: number): number {
  const memoryLimit = Math.max(1, Math.floor(availableMemoryGB / 2));
  return Math.max(1, Math.min(configured, memoryLimit));
}

async function buildWorkItems(
  config: AutoSyncConfig,
  deps: AutoSyncRunDeps,
): Promise<AutoSyncWorkItem[]> {
  const items: AutoSyncWorkItem[] = [];
  const targetOwners = new Map<string, string>();
  for (const project of config.projects) {
    let cloneRoot: AutoSyncWorkItem['cloneRoot'];
    try {
      cloneRoot = await deps.resolveCloneRoot(project.localPath);
    } catch (err: unknown) {
      for (const remoteUrl of project.remoteUrls) {
        items.push({ project, remoteUrl, error: shortErrorMessage(err) });
      }
      continue;
    }
    for (const remoteUrl of project.remoteUrls) {
      try {
        const repoName = extractRepoNameFromRemoteUrl(remoteUrl, config.allowedHosts);
        const targetDir = getConfiguredRepoPath(
          { localPath: cloneRoot.root },
          repoName,
          remoteUrl,
          config.allowedHosts,
        );
        const previous = targetOwners.get(targetDir);
        if (previous !== undefined) {
          throw new Error(
            `Duplicate auto-sync targetDir ${targetDir} for ${previous} and ${remoteUrl}`,
          );
        }
        targetOwners.set(targetDir, remoteUrl);
        items.push({ project, remoteUrl, cloneRoot, repoName, targetDir });
      } catch (err: unknown) {
        items.push({ project, remoteUrl, error: shortErrorMessage(err) });
      }
    }
  }
  return items;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  signal: AbortSignal | undefined,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      throwIfAborted(signal);
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await worker(items[currentIndex]);
      throwIfAborted(signal);
    }
  });
  // Settle every runner before surfacing a failure. Promise.all rejects on the
  // first error while siblings are still inside a clone or waiting on an
  // analyze fork, and the caller treats that rejection as "the run is over" —
  // it releases the watch mutex and exits, orphaning those children. Each
  // runner already refuses new work at the abort check above, so waiting here
  // costs nothing on the cancel path.
  const settlements = await Promise.allSettled(runners);
  const failure = settlements.find((s) => s.status === 'rejected');
  if (failure) throw (failure as PromiseRejectedResult).reason;
  return results;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error('Auto-sync run cancelled.');
}

interface AutoSyncWorkItem {
  project: AutoSyncProjectConfig;
  remoteUrl: string;
  cloneRoot?: Awaited<ReturnType<typeof resolveConfiguredCloneRoot>>;
  repoName?: string;
  targetDir?: string;
  error?: string;
}

async function syncFirstAvailableBranch(input: {
  item: AutoSyncWorkItem;
  repoName: string;
  targetDir: string;
  timeoutMs: number;
  allowedHosts?: readonly string[];
  deps: AutoSyncRunDeps;
  logger: AutoSyncLogger;
}): Promise<
  | { ok: true; branch: string }
  | { ok: false; status: 'branch_unavailable' | 'sync_timeout'; message: string }
> {
  const failures: string[] = [];
  let sawTimeout = false;
  for (const branch of input.item.project.branches) {
    try {
      await input.deps.cloneOrPull(input.item.remoteUrl, input.targetDir, undefined, {
        allowedCloneRoot: input.item.cloneRoot!.root,
        expectedRepoName: input.repoName,
        quarantineRoot: input.item.cloneRoot!.quarantineRoot,
        allowAutoSyncSsh: true,
        ...(input.allowedHosts && input.allowedHosts.length > 0
          ? { autoSyncAllowedHosts: input.allowedHosts }
          : {}),
        timeoutMs: input.timeoutMs,
        branch,
        overwriteLocalChanges: input.item.project.overwriteLocalChanges,
      });
      const currentBranch = await input.deps.getCurrentBranch(input.targetDir, input.timeoutMs);
      if (currentBranch === branch) return { ok: true, branch };
      failures.push(`${branch}: checked out ${currentBranch ?? '<detached>'}`);
      input.logger.warn(
        `[auto-sync] Branch ${branch} for ${input.item.remoteUrl} synced but current branch is ${currentBranch ?? '<detached>'}; trying next branch.`,
      );
    } catch (err: unknown) {
      const message = (err as Error).message;
      if (message.includes('timed out')) sawTimeout = true;
      failures.push(`${branch}: ${message}`);
      input.logger.warn(
        `[auto-sync] Branch ${branch} unavailable for ${input.item.remoteUrl}: ${message}`,
      );
    }
  }
  return {
    ok: false,
    status: sawTimeout ? 'sync_timeout' : 'branch_unavailable',
    message: failures.join('; '),
  };
}
