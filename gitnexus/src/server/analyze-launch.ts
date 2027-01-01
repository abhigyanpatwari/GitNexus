/**
 * Shared analyze-worker launcher.
 *
 * Forks the analyze worker for an already-resolved repo directory and owns the
 * lock + auto-retry + IPC machinery. Used by both the JSON `/api/analyze` route
 * and the multipart `/api/analyze/upload` route. Dependency-injected (like
 * createAnalyzeUploadHandler) so the seam is testable and api.ts stays smaller.
 *
 * NOTE: this module must live alongside analyze-worker.{ts,js} — the worker
 * path is resolved relative to `import.meta.url`.
 */

import { resolveGraphPath, storeRootOfCheckoutSlot } from '../storage/shared-store.js';
import path from 'path';
import { existsSync, statSync } from 'node:fs';
import { fork } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import { createRequire } from 'node:module';
import { INDEX_METADATA_FILE } from '../storage/storage-constants.js';
import {
  ANALYZE_FORCE_STORAGE_REQUIREMENTS,
  ANALYZE_STORAGE_REQUIREMENTS,
  requireStoragePath,
} from '../storage/storage-resolver.js';
import { BRANCHES_DIR, branchSlug } from '../storage/branch-index.js';
import { logger } from '../core/logger.js';
import {
  analysisMayEmbed,
  analysisMayExportLegacyVectors,
  analysisSupervisorReservation,
  resolveHostAnalysisResources,
} from '../core/analysis-host-resources.js';
import { projectPreparedAnalysisHandoff } from '../core/analysis-phase-supervisor.js';
import type {
  ContinueMessage,
  GraphPreparedMessage,
  WorkerMessage,
} from '../core/analyze-worker-protocol.js';
import { loadAnalyzeConfig } from '../cli/analyze-config.js';
import type { RouteHookConfig } from '../core/ingestion/language-provider.js';
import { isTerminalJobStatus, type JobManager } from './analyze-job.js';
import { projectAnalysisPhaseProgress } from '../core/analysis-progress.js';

const _require = createRequire(import.meta.url);

export interface LaunchDeps {
  jobManager: JobManager;
  backend: { init: () => Promise<unknown> };
  acquireRepoLock: (key: string) => string | null;
  releaseRepoLock: (key: string) => void;
  /**
   * Serialize reader changes with active requests. A successful publication
   * can be verified here before the next job starts.
   */
  closeDbHandle: (published?: {
    path: string;
    storagePath: string;
    branch?: string;
  }) => Promise<void>;
}

export interface LaunchOptions {
  force?: boolean;
  embeddings?: boolean;
  dropEmbeddings?: boolean;
  springActuatorPath?: string;
  asyncApiSpecPath?: string;
  registryName?: string;
  /**
   * Index-branch selector, forwarded to `AnalyzeOptions.branch`.
   *
   * Setting it does not by itself mean a `branches/<slug>/` sub-directory:
   * `resolveBranchPlacement` (storage/branch-index.ts) keeps the run on the flat
   * slot when that slot has no recorded owner, or when its owner already IS this
   * label. Only a label that differs from the flat slot's owner gets its own
   * sub-directory.
   *
   * The caller is responsible for having the branch checked out —
   * `resolveWriteTarget` in core refuses a label that disagrees with the working
   * tree, which is what keeps one branch's content out of another's slot (#2106).
   */
  branch?: string;
}

const MAX_WORKER_RETRIES = 2;

/**
 * The worker reports `complete` over IPC before its on-disk finalization
 * (LadybugDB checkpoint + native handle release + metadata write) is visible
 * at the ownership-validated storage path — observed up to ~6.5s behind the
 * IPC message. Opening the database inside that window is what the pre-IPC
 * ordering was meant to prevent and is actively dangerous: reads fail with
 * binder errors or return an empty graph, the open can quarantine the
 * in-flight WAL, and the native layer racing the rewrite has crashed the
 * whole server (SIGSEGV-class exit, no output) on slow CI runners.
 */
const FINALIZE_SETTLE_TIMEOUT_MS = 60_000;
const FINALIZE_SETTLE_POLL_MS = 200;

/**
 * Resolve the directory this run's index actually landed in.
 *
 * `requireStoragePath` / `registerRepo` record the FLAT storage slot, but a
 * pinned `--branch` run whose label differs from the flat slot's owner writes
 * `lbug`/`gitnexus.json` under `branches/<slug>/` instead. Probing the flat
 * path for such a run watches files it never rewrote, so the gate below would
 * spin to its timeout on a perfectly successful analysis (#3199 review).
 *
 * `isPrimaryBranch` is the worker's own report of `!placement.branch`, so this
 * follows the placement core actually chose rather than recomputing it here
 * (the flat slot's recorded owner can be adopted mid-run, which would make a
 * recomputation race the thing it is trying to observe).
 */
const settleDirFor = (
  registryStoragePath: string,
  branch: string | undefined,
  isPrimaryBranch: boolean | undefined,
): string =>
  branch && isPrimaryBranch === false
    ? path.join(registryStoragePath, BRANCHES_DIR, branchSlug(branch))
    : registryStoragePath;

/**
 * Resolve once the analyzed repo's index is settled at `storagePath`: the
 * LadybugDB file and metadata both exist AND were (re)written by THIS job
 * (mtime >= jobStartMs — bare existence is not enough, a re-analysis leaves
 * the previous index in place while it works), and no transient WAL/shadow/
 * checkpoint sidecars remain (the worker's native close has finished).
 *
 * `storagePath` is the ownership-validated path from `requireStoragePath`,
 * not the request's user-provided repo path (CodeQL js/path-injection).
 *
 * Never rejects. Returns `true` once the index is settled. Timing out logs
 * a warning and returns `false` — the caller must fail the job without
 * publishing. `shouldAbort` short-circuits the poll (no timeout warning)
 * so a pending cancel or already-terminal job does not hold the write lock
 * for the remaining 60s. The `alreadyUpToDate` fast path never rewrites
 * `lbug` (see `run-analyze.ts`) and is treated as settled without waiting
 * so it does not hold the analyze slot for 60s of polling.
 */
const waitForSettledIndex = async (
  storagePath: string,
  jobStartMs: number,
  branch?: string,
  isPrimaryBranch?: boolean,
  shouldAbort?: () => boolean,
): Promise<boolean> => {
  const settled = (probePath: string): boolean => {
    try {
      // Inline path.relative barriers at every filesystem sink. CodeQL tracks
      // `storagePath` from the HTTP analyze `path` through requireStoragePath
      // and does not treat that helper as a js/path-injection sanitizer.
      const storageRoot = path.resolve(storagePath);
      const probeRoot = path.resolve(probePath);
      const probeRel = path.relative(storageRoot, probeRoot);
      if (probeRel.startsWith('..') || path.isAbsolute(probeRel)) {
        return false;
      }

      const metaPath = path.resolve(probeRoot, INDEX_METADATA_FILE);
      const metaRel = path.relative(storageRoot, metaPath);
      if (metaRel.startsWith('..') || path.isAbsolute(metaRel)) {
        return false;
      }
      const metaStat = statSync(metaPath);
      if (metaStat.mtimeMs < jobStartMs) return false;

      // A shared-store checkout slot (#3352) may point at an immutable commit
      // graph, published consolidated and never rewritten, instead of owning a
      // graph file. Fresh metadata naming an existing commit graph is settled.
      const storeRoot = probeRoot === storageRoot ? storeRootOfCheckoutSlot(storageRoot) : null;
      if (storeRoot) {
        const graph = path.resolve(resolveGraphPath(storageRoot));
        const graphRel = path.relative(path.join(storeRoot, 'commits'), graph);
        if (!graphRel.startsWith('..') && !path.isAbsolute(graphRel) && graphRel !== '') {
          return existsSync(graph);
        }
      }

      const lbugPath = path.resolve(resolveGraphPath(probeRoot));
      const lbugRel = path.relative(storageRoot, lbugPath);
      if (lbugRel.startsWith('..') || path.isAbsolute(lbugRel)) {
        return false;
      }
      const lbugStat = statSync(lbugPath);
      if (lbugStat.mtimeMs < jobStartMs) return false;

      return ['.wal', '.shadow', '.wal.checkpoint'].every((suffix) => {
        const sidePath = path.resolve(`${lbugPath}${suffix}`);
        const sideRel = path.relative(storageRoot, sidePath);
        if (sideRel.startsWith('..') || path.isAbsolute(sideRel)) {
          return false;
        }
        return !existsSync(sidePath);
      });
    } catch {
      return false; // not written yet
    }
  };
  const deadline = Date.now() + FINALIZE_SETTLE_TIMEOUT_MS;
  for (;;) {
    if (shouldAbort?.()) return false;
    if (settled(settleDirFor(storagePath, branch, isPrimaryBranch))) return true;
    if (Date.now() > deadline) {
      logger.warn(
        { storagePath },
        'analyze finalization not visible after timeout; not publishing',
      );
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, FINALIZE_SETTLE_POLL_MS));
  }
};

/**
 * The route configuration a CLI `analyze` of `repoPath` would use: the
 * repository's `.gitnexusrc` overlaid by the `GITNEXUS_RC` file. Throws
 * `GitNexusRcError` on invalid explicit configuration.
 */
export function resolveLaunchRouteHookConfig(repoPath: string): RouteHookConfig {
  const config = loadAnalyzeConfig(repoPath);
  return {
    routeFrameworkAliases: config?.routeFrameworkAliases,
    routeHandlerWrappers: config?.routeHandlerWrappers,
  };
}

export function createLaunchAnalysisWorker(deps: LaunchDeps) {
  const { jobManager, backend, acquireRepoLock, releaseRepoLock, closeDbHandle } = deps;

  return async function launchAnalysisWorker(
    job: { id: string },
    targetPath: string,
    opts: LaunchOptions,
  ): Promise<void> {
    const launchAborted = (jobId: string): boolean => {
      const current = jobManager.getJob(jobId);
      return !current || isTerminalJobStatus(current.status) || jobManager.hasPendingCancel(jobId);
    };
    if (launchAborted(job.id)) return;
    // For waitForSettledIndex: files (re)written by this job have mtimes at or
    // after this instant. Taken before the fork so no worker write predates it.
    const jobStartMs = Date.now();
    const envHeapMb = Number(process.env.GITNEXUS_SERVER_ANALYZE_HEAP_MB);
    const includeEmbeddings = await analysisMayEmbed(targetPath, opts);
    const includeVectorExport = await analysisMayExportLegacyVectors(targetPath, {
      dropEmbeddings: opts.dropEmbeddings,
      branch: opts.branch,
    });
    if (launchAborted(job.id)) return;
    const resources = resolveHostAnalysisResources({
      mainHeapMb: Number.isInteger(envHeapMb) && envHeapMb > 0 ? envHeapMb + 48 : undefined,
      includeEmbeddings,
      includeVectorExport,
      supervisorBytes: analysisSupervisorReservation(),
    });
    const analyzeLockKey = await requireStoragePath(
      targetPath,
      opts.force ? ANALYZE_FORCE_STORAGE_REQUIREMENTS : ANALYZE_STORAGE_REQUIREMENTS,
    );
    // A first analysis may join a shared store. Probe the worker's published
    // slot at both handoffs while keeping the original launch lock.
    const publicationFor = (storagePath?: string) => ({
      path: targetPath,
      storagePath:
        storagePath && storeRootOfCheckoutSlot(storagePath) ? storagePath : analyzeLockKey,
      branch: opts.branch,
    });
    if (launchAborted(job.id)) return;
    // Acquire shared repo lock only after ownership validation. The same
    // resolved path is retained for finalization instead of being looked up
    // again through the registry after the worker exits.
    const lockErr = acquireRepoLock(analyzeLockKey);
    if (lockErr) {
      jobManager.updateJob(job.id, { status: 'failed', error: lockErr });
      return;
    }

    // One launch, one release. `releaseRepoLock` is Set.delete (idempotent),
    // and this flag also stops error / exit / child.error / complete-finally
    // from racing a second drop if a late terminal message lands mid-settle.
    let lockReleased = false;
    const releaseLockOnce = (): void => {
      if (lockReleased) return;
      lockReleased = true;
      releaseRepoLock(analyzeLockKey);
    };

    // Route aliases / handler wrappers come from `.gitnexusrc` and the
    // `GITNEXUS_RC` file the CLI reads. The worker bypasses that loader, so
    // resolve them here: an omitted value would read as "configuration
    // removed" and rebuild the index without the Routes they produce. An
    // invalid explicit configuration fails the job and keeps the old index.
    let routeHookConfig: RouteHookConfig;
    try {
      routeHookConfig = resolveLaunchRouteHookConfig(targetPath);
    } catch (error) {
      releaseLockOnce();
      const message = error instanceof Error ? error.message : String(error);
      logger.warn({ repoPath: targetPath, error: message }, 'analyze config rejected');
      jobManager.updateJob(job.id, { status: 'failed', error: message });
      return;
    }
    logger.debug(
      {
        repoPath: targetPath,
        aliases: routeHookConfig.routeFrameworkAliases?.length ?? 0,
        wrappers: routeHookConfig.routeHandlerWrappers?.length ?? 0,
      },
      'analyze launch: forwarding route configuration to the worker',
    );

    const analysisOptions = {
      ...opts,
      graphPublication: 'auto' as const,
      // Keep the served graph intact during incremental writes where supported.
      // Core honors GITNEXUS_ATOMIC_INCREMENTAL=0 and checks platform and sidecars.
      atomicIncremental: true,
      resources,
      routeHookConfig,
    };

    jobManager.updateJob(job.id, { repoPath: targetPath, status: 'analyzing' });

    // ── Worker fork with auto-retry ──────────────────────────────
    const callerPath = fileURLToPath(import.meta.url);
    const isDev = callerPath.endsWith('.ts');
    const workerFile = isDev ? 'analyze-worker.ts' : 'analyze-worker.js';
    const workerPath = path.join(path.dirname(callerPath), workerFile);
    const tsxHookArgs: string[] = isDev
      ? ['--import', pathToFileURL(_require.resolve('tsx/esm')).href]
      : [];

    const forkWorker = (continuation?: ContinueMessage) => {
      if (launchAborted(job.id)) {
        // Cancelled (or timed out) between lock acquisition and the fork, or
        // during a crash-retry delay. A pending-cancel job stays non-terminal
        // until the worker exits — do not fork a replacement. Nothing else
        // drops the lock here, so release or the repo stays "busy" until restart.
        releaseLockOnce();
        return;
      }

      const child = fork(workerPath, [], {
        execArgv: [
          ...tsxHookArgs,
          `--max-old-space-size=${resources.mainHeapMb - 48}`,
          '--max-semi-space-size=16',
        ],
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });

      // Capture stderr for crash diagnostics
      let stderrChunks = '';
      // A terminal IPC message (`complete`/`error`) means the worker finished
      // and is now winding down — it calls process.exit(0) ~500ms later. The
      // job is deliberately still non-terminal at that point because the
      // finalization gate is running, so without this flag the exit handler
      // below reads that clean exit as a crash and retries a SUCCESSFUL
      // analysis, three times, before failing it (#3199 review).
      let terminalIpcSeen = false;
      // Cancel `error` IPC arrives before the worker's `finally` checkpoint.
      // Hold the write lock until `exit` so embed cannot acquire under a
      // still-open native handle. Exit must release when this is set —
      // `terminalIpcSeen` is already true for that IPC, so a naive
      // "don't release on cancel error" would leak the lock.
      let holdLockUntilExit = false;
      let childExited = false;
      let graphVisible = false;
      let prepared: GraphPreparedMessage | undefined;
      let terminalMessage: Extract<WorkerMessage, { type: 'complete' | 'error' }> | undefined;
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrChunks += chunk.toString();
        if (stderrChunks.length > 4096) stderrChunks = stderrChunks.slice(-4096);
      });

      const handleMessage = (msg: WorkerMessage) => {
        // Ignore any message once the job is terminal — a late worker message (a
        // SIGTERM-driven `error` after `complete`, or vice versa) must not
        // re-release the repo lock or flip the reported status. Mirrors the `exit`
        // handler guard below; pairs with the worker's terminal-claim (#2264 P3).
        const current = jobManager.getJob(job.id);
        if (!current || isTerminalJobStatus(current.status)) return;

        if ((msg.type === 'complete' || msg.type === 'error') && !childExited) {
          terminalIpcSeen = true;
          terminalMessage ??= msg;
          if (jobManager.applyPendingCancel(job.id)) holdLockUntilExit = true;
          return;
        }
        if (msg.type === 'graph-prepared') {
          try {
            if (prepared || continuation) throw new Error('Repeated graph preparation');
            prepared = { ...msg, handoff: projectPreparedAnalysisHandoff(msg.handoff) };
          } catch (error) {
            terminalMessage = { type: 'error', message: (error as Error).message };
            terminalIpcSeen = true;
            child.send({ type: 'cancel' });
          }
          return;
        }
        if (msg.type === 'graph-ready') {
          // Core has closed the writer and verified publication. Refresh readers
          // while this job is still active, then admit the independent vector phase.
          // A seeded, up-to-date checkout can skip preparation entirely.
          // Its newly registered slot is visible now, while the launch lock
          // must still be released under the original key.
          const refreshPublished = async () => {
            const storagePath =
              continuation?.prepared.handoff.storagePath ??
              (await requireStoragePath(targetPath, ANALYZE_STORAGE_REQUIREMENTS));
            await closeDbHandle(publicationFor(storagePath));
          };
          void refreshPublished()
            .then(() => backend.init())
            .then(() => {
              if (childExited) return;
              if (launchAborted(job.id)) child.send({ type: 'cancel' });
              else {
                graphVisible = true;
                child.send({ type: 'graph-visible' });
              }
            })
            .catch((error) => {
              if (childExited) return;
              terminalMessage = {
                type: 'error',
                message: `Server failed to reload the published graph: ${(error as Error).message}`,
              };
              terminalIpcSeen = true;
              try {
                child.send({ type: 'cancel' });
              } catch {
                /* Wait for actual exit. */
              }
            });
          return;
        }

        if (msg.type === 'complete' || msg.type === 'error') terminalIpcSeen = true;

        if (msg.type === 'progress') {
          jobManager.updateJob(job.id, {
            status: 'analyzing',
            progress: {
              ...projectAnalysisPhaseProgress(current.progress),
              ...projectAnalysisPhaseProgress(msg),
              phase: msg.phase,
              percent: msg.percent,
              message: msg.message,
            },
          });
        } else if (msg.type === 'complete') {
          if (jobManager.applyPendingCancel(job.id)) {
            // Same as cancel `error` IPC: the worker still runs
            // `boundedCheckpointBeforeExit` after sending terminal IPC.
            holdLockUntilExit = true;
            return;
          }
          // Hold the write lock through settle AND the collapse/publish
          // decision. Release in `finally` so timeout / collapse / init
          // failure / complete each drop it exactly once. alreadyUpToDate
          // skips the mtime wait (resolved `true` immediately) so this
          // does not occupy the slot for 60s of polling — the lock still
          // drops only after that short path finishes.
          //
          // Before marking complete: (1) wait for the worker's on-disk
          // finalization to settle (see waitForSettledIndex), (2) give the
          // reader a chance to verify the new publication, (3)
          // decide the outcome, and only then (4) reinitialize the backend,
          // which is what PUBLISHES the index. This makes the ordering comment
          // below true in practice: the repo is actually queryable when the
          // client receives the SSE complete event, and an index this run knows
          // to be incomplete is never published at all.
          //
          // alreadyUpToDate never opens LadybugDB and never rewrites `lbug`
          // (run-analyze.ts early-return; CLI notes the same). The mtime gate
          // would spin the full 60s and hold the single global analyze slot.
          // ftsRepairedOnly DOES rewrite `lbug` (initLbug + createSearchFTSIndexes)
          // so it still waits.
          const publication = publicationFor(msg.result.storagePath);
          const settle =
            continuation || graphVisible || msg.result.alreadyUpToDate
              ? Promise.resolve(true)
              : waitForSettledIndex(
                  publication.storagePath,
                  jobStartMs,
                  opts.branch,
                  msg.result.isPrimaryBranch,
                  () => launchAborted(job.id),
                );
          settle
            .then(async (settled) => {
              if (launchAborted(job.id)) {
                jobManager.applyPendingCancel(job.id);
                if (!childExited) holdLockUntilExit = true;
                return false;
              }
              if (!settled) {
                // Finalization never became visible. Do not evict the cached
                // handle (a previously published index should keep being
                // served) and do not publish. On-disk files stay for a retry.
                jobManager.updateJob(job.id, {
                  status: 'failed',
                  repoName: msg.result.repoName,
                  error:
                    'Analysis finalization not visible after timeout. The index was not published; on-disk files were left for a retry.',
                });
                return false;
              }
              const refresh =
                !msg.result.graphWriteCollapsed &&
                !msg.result.alreadyUpToDate &&
                msg.result.isPrimaryBranch !== false;
              // Only eviction is best effort. A failed probe of the new
              // publication must reach the job's reload failure path.
              if (refresh) {
                await closeDbHandle(publication);
              } else {
                try {
                  await closeDbHandle();
                } catch {
                  // An unchanged or secondary graph needs no reload.
                }
              }
              return true;
            })
            .then((readyToPublish) => {
              if (!readyToPublish) return;
              if (launchAborted(job.id)) {
                jobManager.applyPendingCancel(job.id);
                if (!childExited) holdLockUntilExit = true;
                return;
              }
              // PARITY WITH THE CLI, which is what the IPC projection was added
              // for. `analyze-worker-ipc.ts` carries `graphWriteCollapsed`
              // "so a server-side caller sees the same degraded outcome the CLI
              // does" — but nothing here read it, so the comment described an
              // intention rather than the shipped behaviour and every collapsed
              // run reported `complete` to the UI and to every API consumer.
              //
              // `failed` rather than `complete`, because that is the CLI's
              // choice: it prints `Repository indexed INCOMPLETELY` and exits
              // non-zero. The index exists but most of its edges do not, and a
              // consumer that reads "complete" will query it and get confident
              // wrong answers — the precise failure this whole guard exists to
              // stop. The message names the remedy, and a re-run now forces a
              // full rebuild on its own (see the `graphWriteCollapsed` trigger
              // in run-analyze.ts).
              //
              // ── THE CHECK RUNS BEFORE `backend.init()`, AND THAT ORDER IS
              // THE GUARD ── `backend.init()` is the PUBLISH step: it is
              // `refreshRepos()`, which re-reads the registry and swaps the
              // freshly-registered repo into the in-memory map every MCP tool
              // and HTTP route resolves through. Running it first (as this
              // chain used to) made the collapsed database live and queryable
              // before the job was ever marked `failed`, so `status` was a
              // label on an already-published index rather than a gate — and
              // `backend-client.ts` routes the `failed` SSE event to
              // `onError()` without ever calling `onComplete`, so the UI showed
              // an error toast while every query answered from the incomplete
              // graph. Publication cannot be undone from here (nothing on the
              // backend un-registers a repo), so the only correct order is to
              // decide first and publish second.
              //
              // Reader retirement runs on both paths. The reader retains
              // its verified handle for a collapsed or unprobed replacement.
              // Only backend.init() adds the repository to the map.
              const collapse = msg.result.graphWriteCollapsed;
              if (collapse) {
                // NOT published. `repoName` is reported even so: the success
                // path sets it (`api.ts`'s repo-resolution wait matches jobs on
                // `repoName` first and falls back to `repoUrl`/`repoPath`
                // basenames), and a failure that drops it silently costs one of
                // those three match keys for no reason.
                jobManager.updateJob(job.id, {
                  status: 'failed',
                  repoName: msg.result.repoName,
                  error:
                    `Repository indexed INCOMPLETELY: only ${collapse.persisted} of ` +
                    `${collapse.expected} expected relationships are readable. The index was not ` +
                    `marked fresh and was NOT published to this server — a first-time analyze ` +
                    `stays unreachable until a run succeeds (a previously published index for ` +
                    `this repo keeps being served). Re-run the analysis — it will rebuild from ` +
                    `scratch.`,
                });
                return;
              }
              // Healthy run only: publish, then report complete. This keeps the
              // ordering comment above the chain true — the repo really is
              // queryable when the client receives the SSE complete event.
              return backend.init().then(() => {
                jobManager.updateJob(job.id, {
                  status: 'complete',
                  repoName: msg.result.repoName,
                });
              });
            })
            .catch((err) => {
              logger.error({ err }, 'Server reload failed after analysis');
              jobManager.updateJob(job.id, {
                status: 'failed',
                error: 'Server failed to reload after analysis. Try again.',
              });
            })
            .finally(() => {
              if (!holdLockUntilExit) releaseLockOnce();
            });
        } else if (msg.type === 'error') {
          // Cancel path: the worker sends this IPC first, then
          // `boundedCheckpointBeforeExit` in `finally`. Hold the lock until
          // `exit` so embed (same `acquireRepoLock`) cannot open mid-checkpoint.
          if (jobManager.hasPendingCancel(job.id)) {
            jobManager.applyPendingCancel(job.id);
            holdLockUntilExit = true;
          } else {
            releaseLockOnce();
            // A failed (force) analyze may still have rewritten DB files first.
            void closeDbHandle().catch(() => {});
            jobManager.updateJob(job.id, { status: 'failed', error: msg.message });
          }
        }
      };
      child.on('message', handleMessage);

      child.on('error', (err) => {
        // Fake test children have no `pid`. Treat that as pre-spawn so the
        // spawn-failure path still frees the slot without waiting for `exit`.
        // A numeric pid is a live child — Node also emits `error` for
        // post-spawn send/kill failures (e.g. write EPIPE); those still get
        // `exit`, which drops the lock when `!terminalIpcSeen || holdLockUntilExit`.
        const preSpawn = typeof child.pid !== 'number';
        if (!jobManager.applyPendingCancel(job.id)) {
          jobManager.updateJob(job.id, {
            status: 'failed',
            error: `Worker process error: ${err.message}`,
          });
        }
        if (!preSpawn) return;
        releaseLockOnce();
        // `fork`/`error` without `exit` (spawn failure) would otherwise keep
        // the child in JobManager and block every later createJob.
        jobManager.releaseChild(job.id);
      });

      child.on('exit', (code) => {
        childExited = true;
        if (terminalMessage) {
          handleMessage(
            code === 0
              ? terminalMessage
              : {
                  type: 'error',
                  message: `Analyze worker exited unsuccessfully (${code ?? 'signal'})`,
                },
          );
          if (launchAborted(job.id)) releaseLockOnce();
          return;
        }
        const j = jobManager.getJob(job.id);
        if (!j || isTerminalJobStatus(j.status) || jobManager.hasPendingCancel(job.id)) {
          // (a) complete/error IPC is in flight (`terminalIpcSeen`) — that
          //     chain owns the lock through settle/`backend.init()`/`finally`.
          //     Releasing here lets a second analyze acquire under a publish.
          // (b) cancel is pending or already failed BEFORE any terminal IPC —
          //     this exit is the only remaining place that can drop the lock.
          // (c) cancel `error` IPC set `holdLockUntilExit`: `terminalIpcSeen`
          //     is true, so without this extra clause the lock would leak
          //     until process restart.
          if (!terminalIpcSeen || holdLockUntilExit) releaseLockOnce();
          return;
        }

        // The worker already reported a terminal outcome; this exit is it
        // winding down, not dying. The job is still non-terminal only because
        // the finalization gate above has not resolved yet, and that gate owns
        // the outcome — retrying here would fork a second worker over a
        // finished, successful analysis.
        if (terminalIpcSeen) return;

        if (prepared && code === 0 && child.pid) {
          forkWorker({
            type: 'continue',
            repoPath: targetPath,
            options: analysisOptions,
            writerPid: child.pid,
            prepared,
          });
          return;
        }

        // Worker crashed — attempt retry if under the limit
        if (j.retryCount < MAX_WORKER_RETRIES) {
          j.retryCount++;
          const delay = 1000 * Math.pow(2, j.retryCount - 1); // 1s, 2s
          const lastErr = stderrChunks.trim().split('\n').pop() || '';
          logger.warn(
            `Analyze worker crashed (code ${code}), retry ${j.retryCount}/${MAX_WORKER_RETRIES} in ${delay}ms` +
              (lastErr ? `: ${lastErr}` : ''),
          );
          jobManager.updateJob(job.id, {
            status: 'analyzing',
            progress: {
              phase: 'retrying',
              percent: j.progress.percent,
              message: `Worker crashed, retrying (${j.retryCount}/${MAX_WORKER_RETRIES})...`,
            },
          });
          stderrChunks = '';
          setTimeout(() => forkWorker(), delay);
        } else {
          // Exhausted retries — permanent failure
          releaseLockOnce();
          jobManager.updateJob(job.id, {
            status: 'failed',
            error: `Worker crashed ${MAX_WORKER_RETRIES + 1} times (code ${code})${stderrChunks ? ': ' + stderrChunks.trim().split('\n').pop() : ''}`,
          });
        }
      });

      // Register child for cancellation + timeout tracking
      jobManager.registerChild(job.id, child);

      // Send start command to child
      child.send(
        continuation ?? {
          type: 'start',
          repoPath: targetPath,
          options: analysisOptions,
        },
      );
    };

    try {
      forkWorker();
    } catch (error) {
      releaseLockOnce();
      throw error;
    }
  };
}
