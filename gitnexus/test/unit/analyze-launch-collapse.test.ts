/**
 * `createLaunchAnalysisWorker`'s collapsed-index guard — ORDERING, not just status.
 *
 * `backend.init()` is the PUBLISH step (it is `LocalBackend.refreshRepos()`,
 * which swaps the freshly-registered repo into the in-memory map every MCP tool
 * and HTTP route resolves through). The guard added in #2899 read
 * `graphWriteCollapsed` only AFTER that call had already resolved, so a
 * known-incomplete database was live and queryable before the job was ever
 * marked `failed` — the job status was a label on a published index rather than
 * a gate. These tests pin the order, because the order is the defect.
 *
 * `analyze-launch.ts` had ZERO test coverage before this file, which is why a
 * field-name drift against `analyze-worker-ipc.ts`'s wire shape would have made
 * the branch permanently dead and silently restored the pre-guard behaviour.
 * The worker messages below are therefore built by calling the PRODUCTION
 * projection `projectAnalyzeResultForIpc` rather than hand-rolling a literal, so
 * a rename of `graphWriteCollapsed` breaks these tests instead of disabling the
 * branch they cover.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { EventEmitter } from 'node:events';
import * as hostResources from '../../src/core/analysis-host-resources.js';
import { resolveAnalysisResourceBudget } from '../../src/core/analysis-resource-budget.js';

// `vi.mock` factories are hoisted above every top-level `const`, and this file
// imports the module under test statically — so anything a factory closes over
// must be hoisted with it.
const H = vi.hoisted(() => {
  const STORAGE_PATH = '/tmp/gitnexus-test-storage';
  return {
    forkMock: vi.fn(),
    STORAGE_PATH,
    REPO_PATH: '/tmp/gitnexus-test-repo',
    // When false, the finalization gate sees no fresh index (timeout / lock-hold tests).
    settleOk: true,
    requireStoragePath: vi.fn(async () => STORAGE_PATH),
  };
});
const { forkMock, REPO_PATH } = H;

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return { ...actual, fork: H.forkMock };
});

// The launcher's finalization gate (`waitForSettledIndex`) probes the
// ownership-validated storage path. Pin the filesystem so the gate settles on
// its FIRST poll — the gate itself is not under test here and its 200ms poll
// would otherwise put a real timer between the worker message and the assertions.
vi.mock('../../src/core/analysis-host-resources.js', async () => {
  const { resolveAnalysisResourceBudget } =
    await import('../../src/core/analysis-resource-budget.js');
  return {
    analysisMayEmbed: async () => false,
    analysisMayExportLegacyVectors: async () => false,
    analysisSupervisorReservation: () => 192 * 1024 ** 2,
    resolveHostAnalysisResources: () =>
      resolveAnalysisResourceBudget({
        effectiveMemoryBytes: 4096 * 1024 ** 2,
        availableCpus: 2,
        modelMemoryMb: 0,
      }),
  };
});

vi.mock('../../src/storage/storage-resolver.js', () => ({
  ANALYZE_STORAGE_REQUIREMENTS: { allowedStates: ['missing', 'empty', 'owned'] },
  ANALYZE_FORCE_STORAGE_REQUIREMENTS: {
    allowedStates: ['missing', 'empty', 'owned', 'unowned', 'foreign'],
  },
  requireStoragePath: H.requireStoragePath,
}));

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    statSync: () => {
      if (!H.settleOk) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      // Both index files were (re)written far in the future relative to jobStartMs.
      return { mtimeMs: Number.MAX_SAFE_INTEGER };
    },
    // No WAL/shadow/checkpoint sidecar remains when the gate is allowed to settle.
    existsSync: () => false,
  };
});

import { createLaunchAnalysisWorker } from '../../src/server/analyze-launch.js';
import { JobManager } from '../../src/server/analyze-job.js';
import { projectAnalyzeResultForIpc } from '../../src/server/analyze-worker-ipc.js';
import { sharedStoreLayout } from '../../src/storage/shared-store.js';
import type { AnalyzeResult } from '../../src/core/run-analyze.js';
import type { CompleteMessage } from '../../src/core/analyze-worker-protocol.js';

const REPO_NAME = 'collapse-fixture';

/**
 * Build the exact `complete` message the worker puts on the wire, by running the
 * production projection. The `graphWriteCollapsed` key is therefore whatever
 * `analyze-worker-ipc.ts` actually sends — not a literal this test invented.
 */
const completeMessage = (graphWriteCollapsed?: { expected: number; persisted: number }) => {
  const result = {
    repoName: REPO_NAME,
    repoPath: REPO_PATH,
    storagePath: H.STORAGE_PATH,
    stats: { files: 10, nodes: 100, edges: 500 },
    ...(graphWriteCollapsed ? { graphWriteCollapsed } : {}),
  } satisfies Partial<AnalyzeResult> as AnalyzeResult;
  return { type: 'complete', result: projectAnalyzeResultForIpc(result) } satisfies CompleteMessage;
};

interface FakeChild extends EventEmitter {
  stderr: EventEmitter;
  send: Mock<(msg: unknown) => boolean>;
  kill: Mock<(signal?: NodeJS.Signals) => boolean>;
  pid?: number;
}

const makeChild = (): FakeChild => {
  const child = new EventEmitter() as FakeChild;
  child.stderr = new EventEmitter();
  child.send = vi.fn();
  child.kill = vi.fn();
  return child;
};

describe('createLaunchAnalysisWorker — collapsed index is never published', () => {
  let jobManager: JobManager;
  let child: FakeChild;
  let calls: string[];
  let backendInit: Mock<() => Promise<unknown>>;
  let closeDbHandle: Mock<() => Promise<void>>;

  /** Drive one analyze to its terminal state and return the observed call order. */
  const runWorker = async (msg: CompleteMessage) => {
    const launch = createLaunchAnalysisWorker({
      jobManager,
      backend: { init: backendInit },
      acquireRepoLock: () => null,
      releaseRepoLock: () => {
        calls.push('releaseRepoLock');
      },
      closeDbHandle,
    });

    const job = jobManager.createJob({ repoPath: REPO_PATH });
    await launch(job, REPO_PATH, {});
    child.emit('message', msg);
    expect(jobManager.getJob(job.id)?.status).toBe('analyzing');
    expect(backendInit).not.toHaveBeenCalled();
    child.emit('exit', 0);

    await vi.waitFor(() => expect(calls).toContain('updateJob:terminal'));
    return jobManager.getJob(job.id);
  };

  beforeEach(() => {
    calls = [];
    H.settleOk = true;
    H.requireStoragePath.mockClear();
    jobManager = new JobManager();
    child = makeChild();
    forkMock.mockImplementation(() => child);

    backendInit = vi.fn(async () => {
      calls.push('backend.init');
      return true;
    });
    closeDbHandle = vi.fn(async () => {
      calls.push('closeDbHandle');
    });

    const realUpdate = jobManager.updateJob.bind(jobManager);
    vi.spyOn(jobManager, 'updateJob').mockImplementation((id, update) => {
      calls.push(`updateJob:${update.status ?? 'progress'}`);
      realUpdate(id, update);
      // Recorded after the real call so the marker only lands once the status is
      // committed — `updateJob` drops any update to an already-terminal job.
      calls.push(
        ...['complete', 'failed']
          .filter((s) => s === update.status)
          .map(() => 'updateJob:terminal'),
      );
    });
  });

  it('requests staged incremental publication to keep the served graph available', async () => {
    await runWorker(completeMessage());
    expect(closeDbHandle).toHaveBeenCalledWith(
      expect.objectContaining({ path: REPO_PATH, storagePath: H.STORAGE_PATH }),
    );
    expect(child.send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'start',
        options: expect.objectContaining({ graphPublication: 'auto', atomicIncremental: true }),
      }),
    );
  });

  it('fails before reporting complete when the published graph probe rejects', async () => {
    closeDbHandle.mockRejectedValueOnce(new Error('replacement probe failed'));
    const job = await runWorker(completeMessage());
    expect(job?.status).toBe('failed');
    expect(backendInit).not.toHaveBeenCalled();
    expect(calls).not.toContain('updateJob:complete');
    expect(calls.filter((call) => call === 'releaseRepoLock')).toHaveLength(1);
  });

  const rejectPublicationAt = async (storagePath: string) => {
    // Only the slot registered by this worker can trigger a native probe.
    const refresh = vi.fn(async (publication?: { storagePath: string }) => {
      if (publication?.storagePath === storagePath) await closeDbHandle();
    });
    const releaseRepoLock = vi.fn();
    const launch = createLaunchAnalysisWorker({
      jobManager,
      backend: { init: backendInit },
      acquireRepoLock: () => null,
      releaseRepoLock,
      closeDbHandle: refresh,
    });
    const writer = child;
    writer.pid = 12345;
    const embedding = makeChild();
    const retry = makeChild();
    forkMock.mockReturnValueOnce(writer).mockReturnValueOnce(embedding).mockReturnValueOnce(retry);
    const first = jobManager.createJob({ repoPath: REPO_PATH });
    const terminal: string[] = [];
    const unsubscribe = jobManager.onProgress(first.id, ({ phase }) => {
      if (phase === 'complete' || phase === 'failed') terminal.push(phase);
    });
    await launch(first, REPO_PATH, { embeddings: true });
    writer.emit('message', {
      type: 'graph-prepared',
      handoff: {
        version: 1,
        publicationId: 'a'.repeat(32),
        repoPath: REPO_PATH,
        storagePath,
        metadataDirectory: storagePath,
        repoName: REPO_NAME,
        commit: 'b'.repeat(40),
      },
      result: { ...completeMessage().result, storagePath },
    });
    writer.emit('exit', 0);
    closeDbHandle.mockRejectedValueOnce(new Error('replacement probe failed'));
    embedding.emit('message', { type: 'graph-ready' });
    await vi.waitFor(() => expect(embedding.send).toHaveBeenCalledWith({ type: 'cancel' }));
    expect(refresh).toHaveBeenCalledWith(expect.objectContaining({ path: REPO_PATH, storagePath }));
    expect(embedding.send).not.toHaveBeenCalledWith({ type: 'graph-visible' });
    expect(backendInit).not.toHaveBeenCalled();
    expect(releaseRepoLock).not.toHaveBeenCalled();
    embedding.emit('exit', 0);
    expect(first.status).toBe('failed');
    expect(first.error).toMatch(/failed to reload the published graph/i);
    expect(releaseRepoLock).toHaveBeenCalledOnce();
    expect(releaseRepoLock).toHaveBeenCalledWith(H.STORAGE_PATH);

    const next = jobManager.createJob({ repoPath: REPO_PATH });
    await launch(next, REPO_PATH, {});
    embedding.emit('message', completeMessage());
    embedding.emit('message', { type: 'error', message: 'late' });
    expect(terminal).toEqual(['failed']);
    unsubscribe();
    expect(first.status).toBe('failed');
    expect(next.status).toBe('analyzing');
    expect(releaseRepoLock).toHaveBeenCalledOnce();
    retry.emit('message', completeMessage());
    retry.emit('exit', 0);
    await vi.waitFor(() => expect(next.status).toBe('complete'));
    expect(backendInit).toHaveBeenCalledOnce();
    expect(releaseRepoLock).toHaveBeenCalledTimes(2);
  };

  it('withholds graph-visible on a failed published graph probe and isolates the next job', () =>
    rejectPublicationAt(H.STORAGE_PATH));

  it('withholds graph-visible on a failed published graph probe in the first shared slot', () =>
    rejectPublicationAt(sharedStoreLayout('sample', REPO_PATH).checkoutSlot));

  it('probes a newly registered shared slot even without a graph preparation message', async () => {
    const storagePath = sharedStoreLayout('sample', REPO_PATH).checkoutSlot;
    const releaseRepoLock = vi.fn();
    const launch = createLaunchAnalysisWorker({
      jobManager,
      backend: { init: backendInit },
      acquireRepoLock: () => null,
      releaseRepoLock,
      closeDbHandle,
    });
    const job = jobManager.createJob({ repoPath: REPO_PATH });
    await launch(job, REPO_PATH, { embeddings: true });
    H.requireStoragePath.mockResolvedValueOnce(storagePath);
    closeDbHandle.mockRejectedValueOnce(new Error('replacement probe failed'));
    child.emit('message', { type: 'graph-ready' });
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledWith({ type: 'cancel' }));
    expect(closeDbHandle).toHaveBeenCalledWith(
      expect.objectContaining({ path: REPO_PATH, storagePath }),
    );
    expect(child.send).not.toHaveBeenCalledWith({ type: 'graph-visible' });
    child.emit('exit', 0);
    expect(job.status).toBe('failed');
    expect(releaseRepoLock).toHaveBeenCalledWith(H.STORAGE_PATH);
  });

  it('still treats eviction without a published graph probe as best effort', async () => {
    closeDbHandle.mockRejectedValueOnce(new Error('eviction failed'));
    const complete = completeMessage();
    const job = await runWorker({
      ...complete,
      result: { ...complete.result, alreadyUpToDate: true },
    });
    expect(job?.status).toBe('complete');
    expect(backendInit).toHaveBeenCalledOnce();
  });

  it('forwards the Spring Actuator snapshot path to the worker', async () => {
    const launch = createLaunchAnalysisWorker({
      jobManager,
      backend: { init: backendInit },
      acquireRepoLock: () => null,
      releaseRepoLock: () => {},
      closeDbHandle,
    });
    const job = jobManager.createJob({ repoPath: REPO_PATH });

    await launch(job, REPO_PATH, { springActuatorPath: 'runtime/actuator' });

    expect(child.send).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          springActuatorPath: 'runtime/actuator',
        }),
      }),
    );
  });

  it.each([undefined, '4096'])(
    'launches the admitted server heap with override %s',
    async (override) => {
      vi.stubEnv('GITNEXUS_SERVER_ANALYZE_HEAP_MB', override);
      const admission = vi
        .spyOn(hostResources, 'resolveHostAnalysisResources')
        .mockImplementation((options) =>
          resolveAnalysisResourceBudget({
            effectiveMemoryBytes: 32 * 1024 ** 3,
            availableCpus: 8,
            mainHeapMb: options.mainHeapMb,
            modelMemoryMb: 0,
          }),
        );
      try {
        expect((await runWorker(completeMessage()))?.status).toBe('complete');
        expect(admission).toHaveBeenCalledWith(
          expect.objectContaining({
            mainHeapMb: override === undefined ? undefined : Number(override) + 48,
          }),
        );
        expect(forkMock).toHaveBeenCalledWith(
          expect.any(String),
          [],
          expect.objectContaining({
            execArgv: expect.arrayContaining([
              `--max-old-space-size=${admission.mock.results[0].value.mainHeapMb - 48}`,
            ]),
          }),
        );
      } finally {
        admission.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );

  it('publishes the graph before acknowledging paid work and waits for both exits', async () => {
    child.pid = 12345;
    const writer = child;
    const embedding = makeChild();
    forkMock.mockReturnValueOnce(writer).mockReturnValueOnce(embedding);
    let visible!: () => void;
    backendInit.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          visible = resolve;
        }),
    );
    const releaseRepoLock = vi.fn();
    const launch = createLaunchAnalysisWorker({
      jobManager,
      backend: { init: backendInit },
      acquireRepoLock: () => null,
      releaseRepoLock,
      closeDbHandle,
    });
    const job = jobManager.createJob({ repoPath: REPO_PATH });
    await launch(job, REPO_PATH, { embeddings: true });
    const handoff = {
      version: 1,
      publicationId: 'a'.repeat(32),
      repoPath: REPO_PATH,
      storagePath: H.STORAGE_PATH,
      metadataDirectory: H.STORAGE_PATH,
      repoName: REPO_NAME,
      commit: 'b'.repeat(40),
    };
    writer.emit('message', { type: 'graph-prepared', handoff, result: completeMessage().result });
    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(backendInit).not.toHaveBeenCalled();
    writer.emit('exit', 0);
    expect(forkMock).toHaveBeenCalledTimes(2);
    expect(embedding.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'continue', writerPid: writer.pid }),
    );
    embedding.emit('message', { type: 'graph-ready' });
    await vi.waitFor(() => expect(backendInit).toHaveBeenCalledOnce());
    expect(embedding.send).not.toHaveBeenCalledWith({ type: 'graph-visible' });
    expect(releaseRepoLock).not.toHaveBeenCalled();
    visible();
    await vi.waitFor(() => expect(embedding.send).toHaveBeenCalledWith({ type: 'graph-visible' }));
    expect(jobManager.getJob(job.id)?.status).toBe('analyzing');
    embedding.emit('message', completeMessage());
    expect(releaseRepoLock).not.toHaveBeenCalled();
    expect(jobManager.getJob(job.id)?.status).toBe('analyzing');
    embedding.emit('exit', 0);
    await vi.waitFor(() => expect(jobManager.getJob(job.id)?.status).toBe('complete'));
    expect(releaseRepoLock).toHaveBeenCalledOnce();
  });

  describe('route configuration', () => {
    const launchWith = async () => {
      const launch = createLaunchAnalysisWorker({
        jobManager,
        backend: { init: backendInit },
        acquireRepoLock: () => null,
        releaseRepoLock: () => {
          calls.push('releaseRepoLock');
        },
        closeDbHandle,
      });
      const job = jobManager.createJob({ repoPath: REPO_PATH });
      await launch(job, REPO_PATH, {});
      return jobManager.getJob(job.id);
    };
    let rcDir: string;

    beforeEach(async () => {
      const fsp = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      const os = await vi.importActual<typeof import('node:os')>('node:os');
      rcDir = await fsp.mkdtemp(`${os.tmpdir()}/gitnexus-launch-rc-`);
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      const fsp = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      await fsp.rm(rcDir, { recursive: true, force: true });
    });

    it('forwards the GITNEXUS_RC aliases and wrappers the CLI would use', async () => {
      const fsp = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      const rc = `${rcDir}/service.json`;
      await fsp.writeFile(
        rc,
        JSON.stringify({
          goRouterAliases: [
            { importPath: 'example.com/infra/pkg', type: 'Engine', framework: 'gin' },
          ],
          goHandlerWrappers: ['common.Wrapper'],
        }),
      );
      vi.stubEnv('GITNEXUS_RC', rc);

      await launchWith();

      expect(child.send).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({
            routeHookConfig: {
              routeFrameworkAliases: [
                { importPath: 'example.com/infra/pkg', type: 'Engine', framework: 'gin' },
              ],
              routeHandlerWrappers: ['common.Wrapper'],
            },
          }),
        }),
      );
    });

    it('fails the job without forking a worker when the explicit config is invalid', async () => {
      vi.stubEnv('GITNEXUS_RC', `${rcDir}/missing.json`);

      const job = await launchWith();

      expect(forkMock).not.toHaveBeenCalled();
      expect(job?.status).toBe('failed');
      expect(job?.error).toMatch(/Could not read GITNEXUS_RC file/);
      expect(calls).toContain('releaseRepoLock');
    });

    it('preserves cancellation during storage resolution when config is invalid', async () => {
      vi.stubEnv('GITNEXUS_RC', `${rcDir}/missing.json`);
      const acquireRepoLock = vi.fn(() => null);
      const launch = createLaunchAnalysisWorker({
        jobManager,
        backend: { init: backendInit },
        acquireRepoLock,
        releaseRepoLock: () => calls.push('releaseRepoLock'),
        closeDbHandle,
      });
      const queued = jobManager.createJob({ repoPath: REPO_PATH });
      H.requireStoragePath.mockImplementationOnce(async () => {
        jobManager.cancelJob(queued.id, 'Cancelled during storage resolution');
        return H.STORAGE_PATH;
      });

      await launch(queued, REPO_PATH, {});
      const job = jobManager.getJob(queued.id);

      expect(job?.error).toBe('Cancelled during storage resolution');
      expect(jobManager.hasPendingCancel(queued.id)).toBe(false);
      expect(forkMock).not.toHaveBeenCalled();
      expect(acquireRepoLock).not.toHaveBeenCalled();
      expect(calls).not.toContain('releaseRepoLock');
    });
  });

  it('uses the force storage set only when launch options request force', async () => {
    const launch = createLaunchAnalysisWorker({
      jobManager,
      backend: { init: backendInit },
      acquireRepoLock: () => null,
      releaseRepoLock: () => {},
      closeDbHandle,
    });

    const ordinary = jobManager.createJob({ repoPath: REPO_PATH });
    await launch(ordinary, REPO_PATH, {});
    expect(H.requireStoragePath).toHaveBeenLastCalledWith(REPO_PATH, {
      allowedStates: ['missing', 'empty', 'owned'],
    });

    const forced = jobManager.createJob({ repoPath: REPO_PATH });
    await launch(forced, REPO_PATH, { force: true });
    expect(H.requireStoragePath).toHaveBeenLastCalledWith(REPO_PATH, {
      allowedStates: ['missing', 'empty', 'owned', 'unowned', 'foreign'],
    });
  });

  it('forwards the index-branch selector to the worker', async () => {
    const launch = createLaunchAnalysisWorker({
      jobManager,
      backend: { init: backendInit },
      acquireRepoLock: () => null,
      releaseRepoLock: () => {},
      closeDbHandle,
    });
    const job = jobManager.createJob({ repoPath: REPO_PATH });

    await launch(job, REPO_PATH, { branch: 'development' });

    // `StartMessage.options` is typed as `AnalyzeOptions`, so this key IS
    // `AnalyzeOptions.branch` — the field `resolveWriteTarget` reads to choose
    // the run's storage slot. (It does not always mean a `branches/<slug>/`
    // sub-slot: `resolveBranchPlacement` keeps the flat slot when that slot has
    // no owner, or when its owner is already this label.) A rename breaks this
    // test.
    expect(child.send).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({ branch: 'development' }),
      }),
    );
  });

  it('omits branch entirely when the caller did not select one', async () => {
    const launch = createLaunchAnalysisWorker({
      jobManager,
      backend: { init: backendInit },
      acquireRepoLock: () => null,
      releaseRepoLock: () => {},
      closeDbHandle,
    });
    const job = jobManager.createJob({ repoPath: REPO_PATH });

    await launch(job, REPO_PATH, {});

    // Not merely undefined: absent. `AnalyzeOptions.branch === undefined` is the
    // documented signal for "target the flat workspace slot", so sending the key
    // with an undefined value must not become the way that default is expressed.
    const sent = child.send.mock.calls.at(0)?.[0] as { options: Record<string, unknown> };
    expect(Object.hasOwn(sent.options, 'branch')).toBe(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    jobManager.dispose();
    vi.restoreAllMocks();
    forkMock.mockReset();
    H.settleOk = true;
  });

  it('does not publish the index — backend.init() is never called for a collapsed run', async () => {
    await runWorker(completeMessage({ expected: 500, persisted: 3 }));

    // The defect: init() resolved FIRST, so the incomplete graph was live and
    // queryable by every MCP/API consumer before the job was marked failed.
    expect(backendInit).not.toHaveBeenCalled();
    expect(calls).not.toContain('backend.init');
    // The cached handle is still evicted — the worker rewrote the DB files on
    // disk, so a pre-rewrite handle is stale whatever the outcome was. Eviction
    // is not publication.
    expect(closeDbHandle).toHaveBeenCalledTimes(1);
    expect(calls.indexOf('closeDbHandle')).toBeLessThan(calls.indexOf('updateJob:failed'));
    // Lock is held through the collapse decision and dropped afterwards, once.
    expect(calls.indexOf('updateJob:failed')).toBeLessThan(calls.indexOf('releaseRepoLock'));
  });

  it('marks the collapsed run failed and still reports repoName', async () => {
    const job = await runWorker(completeMessage({ expected: 500, persisted: 3 }));

    expect(job?.status).toBe('failed');
    // The success path sets repoName; api.ts's repo-resolution wait matches jobs
    // on it first. Dropping it here cost one of three match keys for no reason.
    expect(job?.repoName).toBe(REPO_NAME);
    expect(job?.error).toContain('INCOMPLETELY');
    expect(job?.error).toContain('3 of 500');
    // The failure is explicit about the index being unreachable, not merely stale.
    expect(job?.error).toContain('NOT published');
  });

  it('publishes and completes a healthy run, in that order', async () => {
    const job = await runWorker(completeMessage());

    expect(job?.status).toBe('complete');
    expect(job?.repoName).toBe(REPO_NAME);
    expect(backendInit).toHaveBeenCalledTimes(1);
    // Publish strictly BEFORE the terminal complete, so the repo really is
    // queryable when the client receives the SSE complete event.
    expect(calls).toEqual([
      'updateJob:analyzing',
      'closeDbHandle',
      'backend.init',
      'updateJob:complete',
      'updateJob:terminal',
      'releaseRepoLock',
    ]);
  });

  it('reads the collapse flag under the name analyze-worker-ipc.ts actually sends', async () => {
    const wire = completeMessage({ expected: 500, persisted: 3 });

    // Guards against a silent rename: the branch under test keys off this exact
    // field, and the message was produced by the production projection.
    expect(Object.keys(wire.result)).toContain('graphWriteCollapsed');
    expect(wire.result.graphWriteCollapsed).toEqual({ expected: 500, persisted: 3 });

    // A projection that stopped carrying the field must not read as healthy.
    const healthy = completeMessage();
    expect(healthy.result.graphWriteCollapsed).toBeUndefined();
    const job = await runWorker(healthy);
    expect(job?.status).toBe('complete');
  });

  it('fails and does not publish when index finalization never becomes visible', async () => {
    vi.useFakeTimers();
    H.settleOk = false;
    const releaseRepoLock = vi.fn(() => {
      calls.push('releaseRepoLock');
    });
    const launch = createLaunchAnalysisWorker({
      jobManager,
      backend: { init: backendInit },
      acquireRepoLock: () => null,
      releaseRepoLock,
      closeDbHandle,
    });
    const job = jobManager.createJob({ repoPath: REPO_PATH });
    await launch(job, REPO_PATH, {});
    child.emit('message', completeMessage());

    expect(releaseRepoLock).not.toHaveBeenCalled();
    expect(backendInit).not.toHaveBeenCalled();
    expect(jobManager.getJob(job.id)?.status).toBe('analyzing');

    // Must match FINALIZE_SETTLE_TIMEOUT_MS + one poll in analyze-launch.ts.
    child.emit('exit', 0);
    await vi.advanceTimersByTimeAsync(61_000);

    const done = jobManager.getJob(job.id);
    expect(done?.status).toBe('failed');
    expect(done?.error).toMatch(/finalization not visible after timeout/i);
    expect(backendInit).not.toHaveBeenCalled();
    expect(closeDbHandle).not.toHaveBeenCalled();
    expect(releaseRepoLock).toHaveBeenCalledTimes(1);
  });

  it('holds the write lock until settle resolves, then releases once after publish', async () => {
    vi.useFakeTimers();
    H.settleOk = false;
    const releaseRepoLock = vi.fn(() => {
      calls.push('releaseRepoLock');
    });
    const launch = createLaunchAnalysisWorker({
      jobManager,
      backend: { init: backendInit },
      acquireRepoLock: () => null,
      releaseRepoLock,
      closeDbHandle,
    });
    const job = jobManager.createJob({ repoPath: REPO_PATH });
    await launch(job, REPO_PATH, {});
    child.emit('message', completeMessage());

    // First poll failed; the gate is sleeping. Lock must still be held.
    expect(releaseRepoLock).not.toHaveBeenCalled();
    expect(backendInit).not.toHaveBeenCalled();
    expect(jobManager.getJob(job.id)?.status).toBe('analyzing');

    H.settleOk = true;
    child.emit('exit', 0);
    await vi.advanceTimersByTimeAsync(200);

    expect(jobManager.getJob(job.id)?.status).toBe('complete');
    expect(backendInit).toHaveBeenCalledTimes(1);
    expect(releaseRepoLock).toHaveBeenCalledTimes(1);
    expect(calls.indexOf('backend.init')).toBeLessThan(calls.indexOf('releaseRepoLock'));
  });
});

describe('createLaunchAnalysisWorker — pending cancel', () => {
  let jobManager: JobManager;
  let child: FakeChild;
  let backendInit: Mock<() => Promise<unknown>>;
  let closeDbHandle: Mock<() => Promise<void>>;

  const launchOne = async () => {
    const launch = createLaunchAnalysisWorker({
      jobManager,
      backend: { init: backendInit },
      acquireRepoLock: () => null,
      releaseRepoLock: () => {},
      closeDbHandle,
    });
    const job = jobManager.createJob({ repoPath: REPO_PATH });
    await launch(job, REPO_PATH, {});
    return job;
  };

  beforeEach(() => {
    H.settleOk = true;
    jobManager = new JobManager();
    child = makeChild();
    forkMock.mockImplementation(() => child);
    backendInit = vi.fn(async () => true);
    closeDbHandle = vi.fn(async () => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    jobManager.dispose();
    vi.restoreAllMocks();
    forkMock.mockReset();
    H.settleOk = true;
  });

  it('keeps the caller cancel reason when the worker reports a generic cancel error', async () => {
    const job = await launchOne();
    expect(jobManager.cancelJob(job.id, 'Analysis timed out (30 minute limit)')).toBe(true);
    child.emit('message', {
      type: 'error',
      message: 'Analysis cancelled (parent requested cancellation)',
    });
    const done = jobManager.getJob(job.id);
    expect(done?.status).toBe('failed');
    expect(done?.error).toBe('Analysis timed out (30 minute limit)');
  });

  it('does not publish after complete IPC if cancel is already pending', async () => {
    const job = await launchOne();
    expect(jobManager.cancelJob(job.id, 'Cancelled by user')).toBe(true);
    child.emit('message', completeMessage());
    await vi.waitFor(() => expect(jobManager.getJob(job.id)?.status).toBe('failed'));
    expect(backendInit).not.toHaveBeenCalled();
    expect(jobManager.getJob(job.id)?.error).toBe('Cancelled by user');
  });

  it('does not publish if cancel arrives while settle is in flight', async () => {
    vi.useFakeTimers();
    H.settleOk = false;
    const job = await launchOne();
    child.emit('message', completeMessage());
    child.emit('exit', 0);
    expect(jobManager.getJob(job.id)?.status).toBe('analyzing');
    expect(jobManager.cancelJob(job.id, 'Cancelled by user')).toBe(true);
    H.settleOk = true;
    await vi.advanceTimersByTimeAsync(200);
    expect(backendInit).not.toHaveBeenCalled();
    expect(jobManager.getJob(job.id)?.status).toBe('failed');
    expect(jobManager.getJob(job.id)?.error).toBe('Cancelled by user');
  });

  it('releases the analyze slot when the worker emits error without exit', async () => {
    const job = await launchOne();
    child.emit('error', new Error('spawn ENOENT'));
    expect(jobManager.getJob(job.id)?.status).toBe('failed');
    expect(jobManager.createJob({ repoPath: '/tmp/other' }).status).toBe('queued');
  });

  it('holds the repo lock until exit after complete IPC when cancel is already pending', async () => {
    const releaseRepoLock = vi.fn();
    const launch = createLaunchAnalysisWorker({
      jobManager,
      backend: { init: backendInit },
      acquireRepoLock: () => null,
      releaseRepoLock,
      closeDbHandle,
    });
    const job = jobManager.createJob({ repoPath: REPO_PATH });
    await launch(job, REPO_PATH, {});

    expect(jobManager.cancelJob(job.id, 'Cancelled by user')).toBe(true);
    child.emit('message', completeMessage());

    expect(jobManager.getJob(job.id)?.status).toBe('failed');
    expect(jobManager.getJob(job.id)?.error).toBe('Cancelled by user');
    expect(backendInit).not.toHaveBeenCalled();
    expect(releaseRepoLock).not.toHaveBeenCalled();
    expect(() => jobManager.createJob({ repoPath: '/tmp/other' })).toThrow(/already in progress/);

    child.emit('exit', 0);

    expect(releaseRepoLock).toHaveBeenCalledTimes(1);
    expect(jobManager.createJob({ repoPath: '/tmp/other' }).status).toBe('queued');
  });

  it('holds the repo lock until exit after cancel error IPC', async () => {
    const releaseRepoLock = vi.fn();
    const launch = createLaunchAnalysisWorker({
      jobManager,
      backend: { init: backendInit },
      acquireRepoLock: () => null,
      releaseRepoLock,
      closeDbHandle,
    });
    const job = jobManager.createJob({ repoPath: REPO_PATH });
    await launch(job, REPO_PATH, {});

    expect(jobManager.cancelJob(job.id, 'Cancelled by user')).toBe(true);
    child.emit('message', {
      type: 'error',
      message: 'Analysis cancelled (parent requested cancellation)',
    });

    expect(jobManager.getJob(job.id)?.status).toBe('failed');
    expect(jobManager.getJob(job.id)?.error).toBe('Cancelled by user');
    expect(releaseRepoLock).not.toHaveBeenCalled();
    expect(() => jobManager.createJob({ repoPath: '/tmp/other' })).toThrow(/already in progress/);

    child.emit('exit', 0);

    expect(releaseRepoLock).toHaveBeenCalledTimes(1);
    expect(jobManager.createJob({ repoPath: '/tmp/other' }).status).toBe('queued');
  });

  it('does not release the analyze slot on post-spawn child error until exit', async () => {
    const job = await launchOne();
    child.pid = 123;
    child.emit('error', new Error('write EPIPE'));

    expect(jobManager.getJob(job.id)?.status).toBe('failed');
    expect(jobManager.getJob(job.id)?.error).toMatch(/write EPIPE/);
    expect(() => jobManager.createJob({ repoPath: '/tmp/other' })).toThrow(/already in progress/);

    child.emit('exit', 1);

    expect(jobManager.createJob({ repoPath: '/tmp/other' }).status).toBe('queued');
  });
});
