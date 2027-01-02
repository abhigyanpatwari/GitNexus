import express from 'express';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { _captureLogger } from '../../src/core/logger.js';
import type { LaunchDeps } from '../../src/server/analyze-launch.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const heap = vi.hoisted(() => ({ bytes: 1024 ** 3 }));

vi.mock('../../src/core/ingestion/utils/effective-ram.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/ingestion/utils/effective-ram.js')>()),
  effectiveRamBytes: () => 8 * 1024 ** 3,
}));
vi.mock('node:v8', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:v8')>();
  return {
    ...actual,
    getHeapStatistics: () => ({ ...actual.getHeapStatistics(), heap_size_limit: heap.bytes }),
  };
});

const mocks = vi.hoisted(() => ({
  loadMeta: vi.fn(),
  saveMeta: vi.fn(),
  listRegisteredRepos: vi.fn(),
  resolveRepo: vi.fn(),
  acquireIndexLock: vi.fn(),
  releaseIndexLock: vi.fn(),
  ensurePrivateSharedGraph: vi.fn(),
  runEmbeddingPipeline: vi.fn(),
  semanticSearch: vi.fn(
    async (
      ..._args: Parameters<
        typeof import('../../src/core/embeddings/embedding-pipeline.js').semanticSearch
      >
    ) => [{ nodeId: 'Function:a.ts:alpha', name: 'alpha', distance: 0 }],
  ),
  embedQuery: vi.fn(async () => [1, 0, 0, 0]),
  isEmbedderReady: vi.fn(() => false),
  runAnalysisEmbeddingPhase: vi.fn(),
  withLbugDb: vi.fn(),
  closeReaderAfterAnalysis: vi.fn(),
  closeDbHandle: undefined as LaunchDeps['closeDbHandle'] | undefined,
  readerMatchesPublication: vi.fn(() => true),
  withRetainedReader: vi.fn(),
  search: vi.fn(),
  updateJob: vi.fn(),
  disconnect: vi.fn(async () => {}),
  serverClose: vi.fn(),
  activeJob: undefined as
    | { id: string; repoName: string; status: string; progress: { graphPhase?: 'ready' } }
    | undefined,
}));

vi.mock('../../src/storage/repo-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/storage/repo-manager.js')>()),
  loadMeta: mocks.loadMeta,
  saveMeta: mocks.saveMeta,
  listRegisteredRepos: mocks.listRegisteredRepos,
}));
vi.mock('../../src/storage/index-lock.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/storage/index-lock.js')>()),
  acquireIndexLock: mocks.acquireIndexLock,
}));
vi.mock('../../src/core/shared-store-analyze.js', () => ({
  ensurePrivateSharedGraph: mocks.ensurePrivateSharedGraph,
}));
vi.mock('../../src/core/embeddings/embedding-pipeline.js', () => ({
  runEmbeddingPipeline: mocks.runEmbeddingPipeline,
  semanticSearch: mocks.semanticSearch,
}));
vi.mock('../../src/core/embeddings/embedder.js', () => ({
  isEmbedderReady: mocks.isEmbedderReady,
}));
vi.mock('../../src/mcp/core/embedder.js', () => ({ embedQuery: mocks.embedQuery }));
vi.mock('../../src/core/analysis-embedding-phase.js', () => ({
  runAnalysisEmbeddingPhase: mocks.runAnalysisEmbeddingPhase,
}));
vi.mock('../../src/storage/storage-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/storage/storage-resolver.js')>()),
  requireRegisteredStoragePath: vi.fn(async (entry: { storagePath: string }) => entry.storagePath),
}));
vi.mock('../../src/core/lbug/lbug-adapter.js', () => ({
  withLbugDb: mocks.withLbugDb,
  closeReaderAfterAnalysis: mocks.closeReaderAfterAnalysis,
  retainedSwapForRecovery: async (file: string, repo: string) => {
    const actual = await vi.importActual<typeof import('../../src/core/lbug/lbug-adapter.js')>(
      '../../src/core/lbug/lbug-adapter.js',
    );
    return actual.retainedSwapForRecovery(file, repo);
  },
  readerMatchesPublication: mocks.readerMatchesPublication,
  withRetainedReader: mocks.withRetainedReader,
  executeQuery: vi.fn(async () => []),
  executePrepared: vi.fn(async () => [{ value: 1 }]),
  executeWithReusedStatement: vi.fn(async () => []),
  fetchExistingEmbeddingHashes: vi.fn(async () => new Map()),
  streamQuery: vi.fn(async () => 0),
  flushWAL: vi.fn(),
  closeLbug: vi.fn(),
  isReadOnlyDbError: vi.fn(() => false),
}));
vi.mock('../../src/server/analyze-launch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/analyze-launch.js')>();
  return {
    ...actual,
    createLaunchAnalysisWorker: (deps: LaunchDeps) => {
      mocks.closeDbHandle = deps.closeDbHandle;
      return actual.createLaunchAnalysisWorker(deps);
    },
  };
});
vi.mock('../../src/core/search/bm25-index.js', () => ({ searchFTSFromLbug: mocks.search }));
vi.mock('../../src/mcp/local/local-backend.js', () => ({
  LocalBackend: class {
    async init() {
      return true;
    }
    disconnect = mocks.disconnect;
    resolveRepo = mocks.resolveRepo;
  },
}));
vi.mock('../../src/server/mcp-http.js', () => ({
  installServeMcpAuth: vi.fn(),
  mountMCPEndpoints: vi.fn(async () => vi.fn()),
}));
vi.mock('../../src/server/upload-sweep.js', () => ({ sweepStaleUploads: vi.fn(async () => {}) }));
vi.mock('../../src/server/update-controller.js', () => ({
  createServeUpdateController: vi.fn(() => ({ stop: vi.fn() })),
  bindServeUpdateControllerLifecycle: vi.fn(),
  buildServerInfo: vi.fn(),
}));
vi.mock('../../src/server/grep-scan.js', () => ({
  runGrepScanInWorker: vi.fn(async () => ({ results: [], timedOut: false })),
}));
vi.mock('../../src/server/sse-progress.js', () => ({ mountSSEProgress: vi.fn() }));
vi.mock('../../src/server/analyze-job.js', () => ({
  isTerminalJobStatus: (status: string) => status === 'complete' || status === 'failed',
  JobManager: class {
    controllers: AbortController[] = [];
    createJob() {
      return { id: 'embed-job', status: 'queued' };
    }
    updateJob = mocks.updateJob;
    registerAbortController(_id: string, controller: AbortController) {
      this.controllers.push(controller);
    }
    dispose() {
      for (const controller of this.controllers) controller.abort();
    }
    async waitForChildren() {}
    getJob() {
      return mocks.activeJob ?? { status: 'analyzing' };
    }
    listJobs() {
      return mocks.activeJob ? [mocks.activeJob] : [];
    }
  },
}));

import { createServer } from '../../src/server/api.js';
import { executePrepared } from '../../src/core/lbug/lbug-adapter.js';
import { FTS_DISABLED_MESSAGE } from '../../src/core/search/fts-policy.js';
import { extensionManager, resetExtensionState } from '../../src/core/lbug/extension-loader.js';

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fts-mode-fixture-'));
const entry = {
  name: 'fts-mode-fixture',
  path: fixtureRoot,
  storagePath: path.join(fixtureRoot, '.gitnexus'),
};
fs.mkdirSync(entry.storagePath, { recursive: true });
let app: express.Express;
const events = ['SIGINT', 'SIGTERM', 'uncaughtException', 'unhandledRejection'] as const;
const originalListeners = new Map(events.map((event) => [event, process.listeners(event)]));

beforeAll(async () => {
  // Capture the real registered handlers without binding a socket or starting MCP/native work.
  const listen = vi.spyOn(express.application, 'listen').mockImplementation(function (
    this: express.Express,
    ...args: any[]
  ) {
    app = this;
    queueMicrotask(args.at(-1));
    return Object.assign(new EventEmitter(), { close: mocks.serverClose }) as any;
  });
  try {
    await createServer(0);
  } finally {
    listen.mockRestore();
  }
});

afterAll(() => {
  for (const event of events) {
    for (const listener of process.listeners(event)) {
      if (!originalListeners.get(event)!.includes(listener))
        process.removeListener(event, listener);
    }
  }
  vi.unstubAllEnvs();
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  heap.bytes = 1024 ** 3;
  mocks.isEmbedderReady.mockReturnValue(false);
  mocks.activeJob = undefined;
  mocks.acquireIndexLock.mockResolvedValue({
    release: mocks.releaseIndexLock,
    record: {
      v: 1,
      pid: process.pid,
      hostname: 'test-host',
      startTime: null,
      token: 'test-lock',
      invocationId: 'test-run',
      acquiredAt: '',
    },
  });
  mocks.ensurePrivateSharedGraph.mockResolvedValue(true);
  mocks.runAnalysisEmbeddingPhase.mockResolvedValue({ stats: { embeddings: 2 } });
  mocks.listRegisteredRepos.mockResolvedValue([entry]);
  mocks.withLbugDb.mockImplementation(async (_path, callback) => callback());
  mocks.search.mockImplementation(async (_query, _limit, _exec, reason) => ({
    results: [],
    ftsAvailable: !reason,
  }));
});

it('propagates a failed published reader probe to the job launcher', async () => {
  const failure = new Error('replacement probe failed');
  mocks.loadMeta.mockResolvedValueOnce({ capabilities: {} });
  mocks.closeReaderAfterAnalysis.mockImplementationOnce(async (resolvePublication) => {
    expect(await resolvePublication()).toMatchObject({ owner: entry });
    throw failure;
  });
  const probe = mocks.closeDbHandle;
  if (!probe) throw new Error('Missing publication callback');
  await expect(probe(entry)).rejects.toBe(failure);
});

it('returns 503 before a timed-out branch search can select the only registered repo', async () => {
  vi.useFakeTimers();
  try {
    mocks.activeJob = { id: 'pending', repoName: 'building', status: 'analyzing', progress: {} };
    mocks.resolveRepo.mockResolvedValue({
      storagePath: entry.storagePath,
      lbugPath: path.join(entry.storagePath, 'lbug'),
    });
    const pending = invoke('/api/search', { repo: 'building', branch: 'feature' }, {}, 503);
    const [{ body }] = await Promise.all([pending, vi.advanceTimersByTimeAsync(300_000)]);
    expect(body.error).toContain('Repository analysis for "building"');
    expect(mocks.resolveRepo).not.toHaveBeenCalled();
    expect(mocks.withLbugDb).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['analyzing', 'failed'])(
  'releases a waiting graph query after publication while embedding is %s',
  async (status) => {
    vi.useFakeTimers();
    mocks.activeJob = {
      id: 'analysis-job',
      repoName: entry.name,
      status: 'analyzing',
      progress: {},
    };
    mocks.listRegisteredRepos.mockResolvedValueOnce([]).mockResolvedValue([entry]);
    mocks.loadMeta.mockResolvedValue({ capabilities: { fts: { status: 'available' } } });
    const pending = invoke('/api/search', { repo: entry.name });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.search).not.toHaveBeenCalled();
      mocks.activeJob.progress.graphPhase = 'ready';
      mocks.activeJob.status = status;
      await vi.advanceTimersByTimeAsync(1000);
      expect(mocks.search).toHaveBeenCalledOnce();
      await pending;
      expect(mocks.updateJob).not.toHaveBeenCalled();
    } finally {
      mocks.activeJob.status = 'complete';
      await vi.advanceTimersByTimeAsync(1000);
      await pending.catch(() => {});
      vi.useRealTimers();
    }
  },
);

describe('POST /api/embed staged recovery preflight', () => {
  it('hands the indexed storage slot to the shared phase and reports source failures', async () => {
    const fileHashes = { 'sample.ts': 'a'.repeat(64) };
    mocks.loadMeta.mockResolvedValue({
      repoPath: entry.path,
      fileHashes,
      contentRetention: 'full',
      stats: { embeddings: 3 },
    });
    const log = _captureLogger();
    try {
      mocks.runAnalysisEmbeddingPhase.mockRejectedValueOnce(
        new Error('source fingerprint mismatch', {
          cause: new Error('private provider response excerpt'),
        }),
      );
      await invoke('/api/embed');
      await vi.waitFor(() => expect(mocks.releaseIndexLock).toHaveBeenCalledTimes(1));
      // The shared phase reads source identity from this slot's published metadata.
      // embedding-job-controller.test.ts exercises that read with the real controller.
      expect(mocks.runAnalysisEmbeddingPhase).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          metadataDirectory: entry.storagePath,
          graphPath: path.join(entry.storagePath, 'lbug'),
          nodeLimit: 0,
          resources: expect.objectContaining({ automatic: true, mainHeapMb: 1024 }),
          signal: expect.any(AbortSignal),
        }),
      );
      expect(mocks.runEmbeddingPipeline).not.toHaveBeenCalled();
      expect(entry.path).not.toBe(entry.storagePath);
      expect(mocks.updateJob).toHaveBeenCalledWith(
        'embed-job',
        expect.objectContaining({ status: 'failed', error: 'source fingerprint mismatch' }),
      );
      expect(mocks.saveMeta).not.toHaveBeenCalled();
      expect(log.records()).toContainEqual(
        expect.objectContaining({
          reason: 'source fingerprint mismatch',
          repo: entry.name,
          msg: 'Embedding generation failed',
        }),
      );
      expect(log.text()).not.toContain('private provider response excerpt');
    } finally {
      log.restore();
    }
  });

  it.each([2096, 65536])(
    'rejects a %i MiB running heap before locking or starting embedding work',
    async (heapMb) => {
      vi.stubEnv('GITNEXUS_EMBEDDING_URL', undefined);
      vi.stubEnv('GITNEXUS_EMBEDDING_MODEL', undefined);
      mocks.loadMeta.mockResolvedValue({ repoPath: entry.path });
      heap.bytes = heapMb * 1024 ** 2;
      const response = await invoke('/api/embed', {}, {}, 500);
      expect(response.body.error).toContain('cannot admit');
      expect(mocks.acquireIndexLock).not.toHaveBeenCalled();
      expect(mocks.ensurePrivateSharedGraph).not.toHaveBeenCalled();
      expect(mocks.runAnalysisEmbeddingPhase).not.toHaveBeenCalled();
      expect(mocks.updateJob).not.toHaveBeenCalled();

      heap.bytes = 1024 ** 3;
      await invoke('/api/embed');
      await vi.waitFor(() => expect(mocks.releaseIndexLock).toHaveBeenCalledOnce());
      expect(mocks.runAnalysisEmbeddingPhase).toHaveBeenCalledOnce();
    },
  );

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(entry.storagePath, { recursive: true, force: true });
    fs.mkdirSync(entry.storagePath, { recursive: true });
  });

  async function useRealIndexLock() {
    vi.stubEnv('GITNEXUS_INDEX_LOCK_BACKEND', 'file');
    const actual = await vi.importActual<typeof import('../../src/storage/index-lock.js')>(
      '../../src/storage/index-lock.js',
    );
    mocks.acquireIndexLock.mockImplementation(
      async (...args: Parameters<typeof actual.acquireIndexLock>) => {
        const lock = await actual.acquireIndexLock(...args);
        return {
          ...lock,
          release: () => {
            lock.release();
            mocks.releaseIndexLock();
          },
        };
      },
    );
  }

  it.each([
    {
      name: 'valid staged receipt',
      recovery: {
        stagingFile: 'lbug.staging.12345678-1234-4123-8123-123456789abc',
        schemaFingerprint: 'test-schema',
        unsafeNodeIds: ['n2', 'inherited-window-node'],
      },
    },
    { name: 'null receipt', recovery: null },
    { name: 'malformed receipt', recovery: { stagingFile: 'invalid' } },
    { name: 'false receipt', recovery: false },
  ])('preserves a $name and releases the job locks', async ({ recovery }) => {
    await useRealIndexLock();
    const lockPath = path.join(entry.storagePath, 'analyze.lock');
    const lbugPath = path.join(entry.storagePath, 'lbug');
    const metaPath = path.join(entry.storagePath, 'gitnexus.json');
    const sourcePath = path.join(
      entry.storagePath,
      'lbug.staging.12345678-1234-4123-8123-123456789abc',
    );
    fs.writeFileSync(lbugPath, 'published graph');
    fs.writeFileSync(sourcePath, 'completed paid vectors');
    fs.writeFileSync(`${sourcePath}.wal`, 'unfinished window');
    const metadataBytes = JSON.stringify({
      repoPath: entry.path,
      lastCommit: 'abc123',
      indexedAt: '2026-01-01T00:00:00.000Z',
      stats: { embeddings: 7 },
      embeddingCheckpoint: {
        at: '2026-01-01T00:00:00.000Z',
        nodesProcessed: 1,
        totalNodes: 2,
        chunksProcessed: 1,
        model: 'test-model',
        dimensions: 768,
        provider: 'local',
        kind: 'interrupted',
        pendingNodeIds: ['n2'],
        recovery,
      },
    });
    fs.writeFileSync(metaPath, metadataBytes);
    mocks.loadMeta.mockImplementation(async () => {
      expect(fs.existsSync(lockPath)).toBe(true);
      return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    });
    mocks.withLbugDb.mockResolvedValue(undefined);

    await invoke('/api/embed');
    await vi.waitFor(() => expect(mocks.releaseIndexLock).toHaveBeenCalledTimes(1));

    expect(mocks.updateJob).toHaveBeenCalledWith(
      'embed-job',
      expect.objectContaining({
        status: 'failed',
        error: expect.stringMatching(
          /staged embeddings.*Run `gitnexus analyze` to recover them first/,
        ),
      }),
    );
    expect(mocks.acquireIndexLock).toHaveBeenCalledWith(entry.storagePath, { sweep: false });
    expect(mocks.loadMeta.mock.invocationCallOrder[0]).toBeGreaterThan(
      mocks.acquireIndexLock.mock.invocationCallOrder[0]!,
    );
    expect(mocks.ensurePrivateSharedGraph).not.toHaveBeenCalled();
    expect(mocks.withLbugDb).not.toHaveBeenCalled();
    expect(mocks.runEmbeddingPipeline).not.toHaveBeenCalled();
    expect(mocks.saveMeta).not.toHaveBeenCalled();
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.readFileSync(metaPath, 'utf8')).toBe(metadataBytes);
    expect(fs.readFileSync(lbugPath, 'utf8')).toBe('published graph');
    expect(fs.readFileSync(sourcePath, 'utf8')).toBe('completed paid vectors');
    expect(fs.readFileSync(`${sourcePath}.wal`, 'utf8')).toBe('unfinished window');

    // A second accepted job proves the in-memory repo lock was also released.
    await invoke('/api/embed');
    await vi.waitFor(() => expect(mocks.releaseIndexLock).toHaveBeenCalledTimes(2));
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('sweeps orphaned staging files before a writable job without a recovery receipt', async () => {
    await useRealIndexLock();
    const metaPath = path.join(entry.storagePath, 'gitnexus.json');
    fs.writeFileSync(metaPath, JSON.stringify({ repoPath: entry.path }));
    const sourcePath = path.join(
      entry.storagePath,
      'lbug.staging.12345678-1234-4123-8123-123456789abc',
    );
    fs.writeFileSync(sourcePath, 'orphaned database');
    fs.writeFileSync(`${sourcePath}.wal`, 'orphaned WAL');
    mocks.loadMeta.mockImplementation(async () => JSON.parse(fs.readFileSync(metaPath, 'utf8')));
    mocks.ensurePrivateSharedGraph.mockImplementation(async () => {
      expect(fs.existsSync(path.join(entry.storagePath, 'analyze.lock'))).toBe(true);
      expect(fs.existsSync(sourcePath)).toBe(false);
      expect(fs.existsSync(`${sourcePath}.wal`)).toBe(false);
      return true;
    });
    mocks.withLbugDb.mockResolvedValue(undefined);

    await invoke('/api/embed');
    await vi.waitFor(() => expect(mocks.releaseIndexLock).toHaveBeenCalledTimes(1));

    expect(mocks.updateJob).toHaveBeenCalledWith(
      'embed-job',
      expect.objectContaining({ status: 'complete' }),
    );
    expect(mocks.ensurePrivateSharedGraph).toHaveBeenCalledTimes(1);
    expect(mocks.runAnalysisEmbeddingPhase).toHaveBeenCalledTimes(1);
    expect(mocks.withLbugDb).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(entry.storagePath, 'analyze.lock'))).toBe(false);
  });
});

async function invoke(
  route: string,
  query: Record<string, unknown> = {},
  body: Record<string, unknown> = {},
  expectedStatus = route === '/api/embed' ? 202 : 200,
) {
  const layer = app.router.stack.find((item: any) => item.route?.path === route);
  expect(layer, route).toBeDefined();
  const handler = layer.route.stack.at(-1).handle;
  const req = Object.assign(new EventEmitter(), {
    query,
    body: { cypher: 'RETURN 1 AS value', query: 'handler', mode: 'bm25', enrich: false, ...body },
  });
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    body: undefined as any,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.headersSent = true;
      this.body = body;
      return this;
    },
    set() {
      return this;
    },
    setHeader() {
      return this;
    },
    flushHeaders() {
      this.headersSent = true;
    },
    write() {
      return true;
    },
    end() {
      this.writableEnded = true;
      this.emit('finish');
    },
  });
  await handler(req as unknown as express.Request, res as unknown as express.Response, vi.fn());
  expect(res.statusCode, JSON.stringify(res.body)).toBe(expectedStatus);
  return res;
}

it.each(['query', 'graph', 'stream'])(
  'uses only a verified same-checkout reader when a discovered primary vanishes (%s)',
  async (route) => {
    const storage = await import('../../src/storage/storage-resolver.js');
    const real = await vi.importActual<typeof storage>('../../src/storage/storage-resolver.js');
    const storagePath = fs.mkdtempSync(path.join(fixtureRoot, 'primary-'));
    const owner = { ...entry, storagePath };
    const metadata = {
      repoPath: owner.path + path.sep,
      storagePath: storagePath + path.sep,
      incrementalInProgress: { startedAt: 1, toWriteCount: 0 },
    };
    fs.writeFileSync(path.join(storagePath, 'gitnexus.json'), JSON.stringify(metadata));
    mocks.loadMeta.mockResolvedValue(metadata);
    mocks.listRegisteredRepos.mockResolvedValue([owner]);
    mocks.withRetainedReader.mockImplementation(async (name, authorize, read) => {
      if (name !== owner.name || !(await authorize(owner))) return false;
      await read();
      return true;
    });
    const request = (status: number, repo = owner.name) => {
      // Discovery may still find a published branch while primary validation fails.
      vi.mocked(storage.requireRegisteredStoragePath).mockImplementationOnce(
        real.requireRegisteredStoragePath,
      );
      return invoke(
        route === 'query' ? '/api/query' : '/api/graph',
        { repo, stream: String(route === 'stream') },
        {},
        status,
      );
    };
    await request(200);
    const res = await request(200, owner.name.toUpperCase());
    if (route === 'stream') expect(res.writableEnded).toBe(true);
    else if (route === 'query') expect(res.body.result).toEqual([{ value: 1 }]);
    else expect(res.body.nodes).toEqual([]);
    mocks.listRegisteredRepos.mockResolvedValueOnce([owner]).mockResolvedValue([]);
    expect((await request(503)).body.code).toBe('index-unavailable');
    expect(mocks.withLbugDb).not.toHaveBeenCalled();
  },
);

it.each(['query', 'graph', 'stream'])(
  'revalidates the same checkout when a handoff completes during reader selection (%s)',
  async (route) => {
    const storage = await import('../../src/storage/storage-resolver.js');
    const real = await vi.importActual<typeof storage>('../../src/storage/storage-resolver.js');
    const storagePath = fs.mkdtempSync(path.join(fixtureRoot, 'published-'));
    const owner = { ...entry, storagePath };
    const meta = { repoPath: owner.path, storagePath };
    fs.writeFileSync(path.join(storagePath, 'gitnexus.json'), JSON.stringify(meta));
    mocks.loadMeta.mockResolvedValue(meta);
    mocks.listRegisteredRepos.mockResolvedValue([owner]);
    vi.mocked(storage.requireRegisteredStoragePath)
      .mockImplementationOnce(real.requireRegisteredStoragePath)
      .mockImplementationOnce(real.requireRegisteredStoragePath);
    mocks.withRetainedReader.mockImplementationOnce(async () => {
      fs.writeFileSync(path.join(storagePath, 'lbug'), 'completed');
      return false;
    });
    await invoke(route === 'query' ? '/api/query' : '/api/graph', {
      repo: owner.name,
      stream: String(route === 'stream'),
    });
    expect(mocks.withRetainedReader).toHaveBeenCalledTimes(1);
    expect(mocks.withLbugDb).toHaveBeenCalledTimes(1);
    expect(mocks.withLbugDb.mock.calls[0][3]).toEqual(owner);
  },
);

it.each(['query', 'graph', 'stream', 'visible branch', 'wrong copy', 'ambiguous'])(
  'requires an owned certified copy during missing primary discovery (%s)',
  async (mode) => {
    const { copyPrivateGraph } = await import('../../src/core/lbug/db-identity.js');
    const storage = await import('../../src/storage/storage-resolver.js');
    const real = await vi.importActual<typeof storage>('../../src/storage/storage-resolver.js');
    const storagePath = fs.mkdtempSync(path.join(fixtureRoot, 'cold-'));
    const owner = { ...entry, storagePath };
    const live = path.join(storagePath, 'lbug');
    const id = randomUUID();
    const previous = live + '.staging.' + id + '.previous';
    fs.writeFileSync(live, 'complete');
    const inputs = 'retained:' + (await copyPrivateGraph(live, previous));
    fs.unlinkSync(live);
    if (mode === 'wrong copy') fs.writeFileSync(previous, 'uncertified graph');
    const meta = {
      repoPath: owner.path,
      storagePath,
      indexedAt: new Date(1).toISOString(),
      capabilities: { fts: cases[0].fts },
      incrementalInProgress: {
        startedAt: 2,
        toWriteCount: 0,
        phase: 'full-rebuild',
        writePlan: 'in-place',
        stagedSwap: { version: 1, id, inputs },
      },
    };
    fs.writeFileSync(path.join(storagePath, 'gitnexus.json'), JSON.stringify(meta));
    mocks.loadMeta.mockResolvedValue(meta);
    mocks.withRetainedReader.mockResolvedValue(false);
    const visible = mode === 'visible branch';
    if (visible)
      vi.mocked(storage.requireRegisteredStoragePath).mockImplementation(
        real.requireRegisteredStoragePath,
      );
    mocks.listRegisteredRepos.mockImplementation(async ({ validate }) =>
      validate && !visible ? [] : mode === 'ambiguous' ? [owner, entry] : [owner],
    );
    const invalid = mode === 'wrong copy' || mode === 'ambiguous';
    const platform = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      const response = await invoke(
        mode === 'graph' || mode === 'stream' ? '/api/graph' : '/api/query',
        { repo: owner.name, stream: String(mode === 'stream') },
        {},
        invalid ? 404 : 200,
      );
      if (invalid) {
        expect(mocks.withLbugDb).not.toHaveBeenCalled();
        return;
      }
      expect(mocks.withLbugDb).toHaveBeenCalledExactlyOnceWith(
        live,
        expect.any(Function),
        { readOnly: true, skipFts: true },
        owner,
      );
      if (mode === 'stream') expect(response.writableEnded).toBe(true);
      else if (mode === 'graph') expect(response.body.nodes).toEqual([]);
      else expect(response.body.result).toEqual([{ value: 1 }]);
    } finally {
      if (visible) vi.mocked(storage.requireRegisteredStoragePath).mockReset();
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    }
  },
);

const cases = [
  {
    name: 'flag-disabled',
    fts: { provider: 'ladybugdb-fts', status: 'unavailable', skipReason: 'disabled-by-flag' },
    skip: true,
  },
  {
    name: 'env-disabled',
    fts: { provider: 'ladybugdb-fts', status: 'unavailable', skipReason: 'disabled-by-env' },
    skip: true,
  },
  { name: 'normal', fts: { provider: 'ladybugdb-fts', status: 'available' }, skip: false },
  { name: 'legacy', fts: undefined, skip: false },
  {
    name: 'degraded',
    fts: { provider: 'ladybugdb-fts', status: 'degraded', skipReason: 'build-failed' },
    skip: false,
  },
  {
    name: 'native-abort',
    fts: { provider: 'ladybugdb-fts', status: 'unavailable', skipReason: 'native-abort' },
    skip: false,
  },
  {
    name: 'tuple-missing',
    fts: { provider: 'ladybugdb-fts', status: 'unavailable', skipReason: 'tuple-missing' },
    skip: false,
  },
] as const;

describe('serve uses one metadata-derived FTS mode on every DB-open path', () => {
  it.each(cases)(
    'keeps mixed read requests consistent for $name indexes',
    async ({ fts, skip }) => {
      // The server process environment must not override persisted per-index intent.
      vi.stubEnv('GITNEXUS_SKIP_FTS', skip ? undefined : '1');
      mocks.loadMeta.mockResolvedValue({ capabilities: { fts } });
      const sequence = [
        ['/api/search', {}],
        ['/api/query', {}],
        ['/api/graph', {}],
        ['/api/search', {}],
        ['/api/graph', { stream: 'true' }],
        ['/api/grep', { pattern: 'handler' }],
        ['/api/query', {}],
        ['/api/search', {}],
      ] as const;
      for (const [route, query] of sequence) {
        const response = await invoke(route, query);
        if (route === '/api/search') {
          expect(response.body.warning).toBe(skip ? FTS_DISABLED_MESSAGE : undefined);
        }
      }
      expect(mocks.withLbugDb).toHaveBeenCalledTimes(sequence.length);
      // Grep also loads metadata for getSourceAvailability before the FTS session.
      expect(mocks.loadMeta).toHaveBeenCalledTimes(sequence.length + 1);
      for (const [dbPath, , options] of mocks.withLbugDb.mock.calls) {
        expect(dbPath).toBe(path.join(entry.storagePath, 'lbug'));
        expect(options).toEqual({ readOnly: true, ...(skip ? { skipFts: true } : {}) });
      }
    },
  );

  it('reads mode changes between requests instead of caching stale metadata', async () => {
    for (const mode of [cases[0], cases[2], cases[1]]) {
      mocks.loadMeta.mockResolvedValue({ capabilities: { fts: mode.fts } });
      await invoke('/api/query');
      expect(mocks.withLbugDb.mock.lastCall?.[2]).toEqual({
        readOnly: true,
        ...(mode.skip ? { skipFts: true } : {}),
      });
    }
  });

  it.each(cases)(
    'keeps the $name graph out of the legacy writable DB path during embed',
    async ({ fts }) => {
      mocks.loadMeta.mockResolvedValue({ capabilities: { fts } });
      // This test stops at the DB boundary; it must not generate vectors or write an index.
      mocks.withLbugDb.mockResolvedValue(undefined);
      await invoke('/api/embed');
      await vi.waitFor(() =>
        expect(mocks.updateJob).toHaveBeenCalledWith(
          'embed-job',
          expect.objectContaining({ status: 'complete' }),
        ),
      );
      expect(mocks.runAnalysisEmbeddingPhase).toHaveBeenCalledWith(
        expect.objectContaining({
          metadataDirectory: entry.storagePath,
          graphPath: path.join(entry.storagePath, 'lbug'),
        }),
      );
      expect(mocks.withLbugDb).not.toHaveBeenCalled();
      expect(mocks.saveMeta).not.toHaveBeenCalled();
    },
  );
});

describe('POST /api/embed published-phase outcomes', () => {
  it('keeps graph readiness nonterminal until the shared phase completes', async () => {
    mocks.loadMeta.mockResolvedValue({ repoPath: entry.path });
    let finish!: () => void;
    mocks.runAnalysisEmbeddingPhase.mockImplementation(async ({ callbacks }) => {
      callbacks.onProgress('graph-ready', 90, 'Graph available', { graphPhase: 'ready' });
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { stats: { embeddings: 2 } };
    });
    await invoke('/api/embed');
    await vi.waitFor(() => expect(mocks.runAnalysisEmbeddingPhase).toHaveBeenCalledOnce());
    expect(mocks.updateJob).toHaveBeenCalledWith(
      'embed-job',
      expect.objectContaining({
        progress: expect.objectContaining({ graphPhase: 'ready', phase: 'graph-ready' }),
      }),
    );
    expect(mocks.updateJob).not.toHaveBeenCalledWith(
      'embed-job',
      expect.objectContaining({ status: 'complete' }),
    );
    expect(mocks.releaseIndexLock).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(mocks.releaseIndexLock).toHaveBeenCalledOnce());
    expect(mocks.updateJob).toHaveBeenCalledWith(
      'embed-job',
      expect.objectContaining({ status: 'complete' }),
    );
    expect(mocks.saveMeta).not.toHaveBeenCalled();
  });

  it('surfaces incomplete vectors without clearing durable work or reporting complete', async () => {
    mocks.loadMeta.mockResolvedValue({
      repoPath: entry.path,
      stats: { embeddings: 1 },
      embeddingJob: { identity: 'retained' },
    });
    mocks.runAnalysisEmbeddingPhase.mockImplementation(async ({ callbacks }) => {
      callbacks.onProgress('embeddings', 98, 'Incomplete', {
        graphPhase: 'ready',
        embeddingProgress: { phase: 'failed', completedNodes: 1, pendingNodes: 2 },
      });
      throw new Error('Provider unavailable; resume durable progress');
    });
    await invoke('/api/embed');
    await vi.waitFor(() => expect(mocks.releaseIndexLock).toHaveBeenCalledOnce());
    expect(mocks.updateJob).toHaveBeenCalledWith(
      'embed-job',
      expect.objectContaining({
        status: 'failed',
        error: expect.stringContaining('resume durable progress'),
      }),
    );
    expect(mocks.updateJob).not.toHaveBeenCalledWith(
      'embed-job',
      expect.objectContaining({ status: 'complete' }),
    );
    expect(mocks.saveMeta).not.toHaveBeenCalled();
    expect(mocks.withLbugDb).not.toHaveBeenCalled();
  });
});

describe('/api/search search-lane degradation', () => {
  beforeEach(() => {
    mocks.loadMeta.mockResolvedValue({});
    mocks.isEmbedderReady.mockReturnValue(true);
  });

  it.each(['semantic', 'hybrid'])(
    'does not hydrate vectors with a retained graph from another generation (%s)',
    async (mode) => {
      mocks.readerMatchesPublication.mockReturnValueOnce(false);
      mocks.search.mockResolvedValue({
        results: [{ filePath: 'keyword.ts', score: 2, rank: 1 }],
        ftsAvailable: true,
      });
      const { body } = await invoke('/api/search', {}, { mode });
      expect(body.warning).toMatch(/semantic search unavailable/i);
      expect(body.results).toHaveLength(mode === 'hybrid' ? 1 : 0);
      expect(mocks.isEmbedderReady).not.toHaveBeenCalled();
      expect(mocks.semanticSearch).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    'preserves semantic results and reports missing FTS (enrich: %s)',
    async (enrich) => {
      mocks.search.mockResolvedValue({ results: [], ftsAvailable: false });
      const { body } = await invoke('/api/search', {}, { mode: 'hybrid', enrich });
      expect(body.results).toEqual([
        expect.objectContaining({ name: 'alpha', sources: ['semantic'] }),
      ]);
      expect(body.warning).toMatch(/keyword search degraded/i);
    },
  );

  it.each([true, false])(
    'keeps keyword hits and reports a failed semantic search (enrich: %s)',
    async (enrich) => {
      const log = _captureLogger();
      try {
        mocks.search.mockResolvedValue({
          results: [{ filePath: 'keyword.ts', score: 2, rank: 1 }],
          ftsAvailable: true,
        });
        mocks.semanticSearch.mockRejectedValueOnce(
          new Error('VECTOR extension unavailable at private-path', {
            cause: new Error('private-cause'),
          }),
        );
        const { body } = await invoke('/api/search', {}, { mode: 'hybrid', enrich });
        expect(body.results).toContainEqual(
          expect.objectContaining({ filePath: 'keyword.ts', sources: ['bm25'] }),
        );
        expect(body.warning).toMatch(/semantic search failed/i);
        expect(log.records()).toContainEqual(
          expect.objectContaining({
            category: 'vector-extension-unavailable',
            msg: 'HTTP search semantic lane failed',
          }),
        );
        expect(JSON.stringify(body) + log.text()).not.toMatch(/private-path|private-cause/);

        mocks.semanticSearch.mockResolvedValueOnce([]);
        const healthy = await invoke('/api/search', {}, { mode: 'hybrid', enrich });
        expect(healthy.body.warning).toBeUndefined();
      } finally {
        log.restore();
      }
    },
  );

  it('reports both failed search lanes without promising keyword results', async () => {
    mocks.search.mockRejectedValueOnce(new Error('connection reset'));
    mocks.semanticSearch.mockRejectedValueOnce(new Error('vector lookup failed'));
    const { body } = await invoke('/api/search', {}, { mode: 'hybrid' });
    expect(body.results).toEqual([]);
    expect(body.warning).toMatch(/keyword search failed/i);
    expect(body.warning).toMatch(/semantic search failed/i);
    expect(body.warning).not.toContain('keyword-only');
  });

  it.each(['semantic', 'hybrid'])(
    'returns surviving %s matches with a warning when semantic metadata fails',
    async (mode) => {
      mocks.search.mockResolvedValue({
        results: [{ filePath: 'keyword.ts', score: 2, rank: 1 }],
        ftsAvailable: true,
      });
      mocks.semanticSearch.mockImplementationOnce(async (...args) => {
        if (args[6]) args[6].metadataErrorCategory = 'timeout';
        return [{ nodeId: 'Function:a.ts:alpha', name: 'alpha', distance: 0 }];
      });
      const log = _captureLogger();
      try {
        const { body } = await invoke('/api/search', {}, { mode, enrich: false });
        expect(body.results).toContainEqual(expect.objectContaining({ name: 'alpha' }));
        if (mode === 'hybrid') {
          expect(body.results).toContainEqual(expect.objectContaining({ filePath: 'keyword.ts' }));
        }
        expect(body.warning).toMatch(/semantic search.*metadata/i);
        expect(log.records()).toContainEqual(expect.objectContaining({ category: 'timeout' }));
        const healthy = await invoke('/api/search', {}, { mode, enrich: false });
        expect(healthy.body.warning).toBeUndefined();
      } finally {
        log.restore();
      }
    },
  );

  it('reports query failure without exposing the error string or misleading repair advice', async () => {
    const log = _captureLogger();
    try {
      mocks.search.mockRejectedValue(
        new Error("connection failed at '/tmp/private space/repo'", {
          cause: new Error('nested diagnostic not for logs'),
        }),
      );
      const { body } = await invoke('/api/search', {}, { mode: 'hybrid' });
      expect(body.results).toHaveLength(1);
      expect(body.warning).toMatch(/keyword search failed/i);
      expect(body.warning).not.toMatch(/connection failed|private space|repair-fts/);
      expect(log.records()).toContainEqual(
        expect.objectContaining({
          errors: ["connection failed at '<path>'"],
          msg: 'HTTP search keyword lane reported FTS query errors',
        }),
      );
      expect(log.text()).not.toMatch(/private space|nested diagnostic/);
    } finally {
      log.restore();
    }
  });

  it('reports non-benign FTS errors returned as metadata', async () => {
    mocks.search.mockResolvedValue({
      results: [],
      ftsAvailable: false,
      nonBenignErrors: ['connection reset'],
    });
    const { body } = await invoke('/api/search', {}, { mode: 'hybrid' });
    expect(body.results).toHaveLength(1);
    expect(body.warning).toMatch(/keyword search failed/i);
  });

  it.each(['hybrid', 'bm25'])('reports partial FTS failure in %s mode', async (mode) => {
    mocks.search.mockResolvedValue({
      results: [{ filePath: 'keyword.ts', score: 2, rank: 1 }],
      ftsAvailable: true,
      nonBenignErrors: ['connection reset'],
    });
    const { body } = await invoke('/api/search', {}, { mode });
    expect(body.results).toContainEqual(expect.objectContaining({ filePath: 'keyword.ts' }));
    expect(body.warning).toMatch(/keyword search partially failed/i);
    expect(body.warning).not.toContain('connection reset');
  });

  it.each([
    { mode: 'hybrid', embedderReady: true, enrich: false, queryErrors: [] },
    { mode: 'hybrid', embedderReady: false, enrich: true, queryErrors: [] },
    { mode: 'bm25', embedderReady: false, enrich: false, queryErrors: ['connection reset'] },
  ])(
    'reports missing indexes and keeps available results in $mode (embedder $embedderReady)',
    async ({ mode, embedderReady, enrich, queryErrors }) => {
      mocks.isEmbedderReady.mockReturnValue(embedderReady);
      mocks.search.mockResolvedValue({
        results: [{ filePath: 'keyword.ts', score: 2, rank: 1 }],
        ftsAvailable: true,
        missingIndexes: ['Function.function_fts'],
        nonBenignErrors: queryErrors,
      });
      const { body } = await invoke('/api/search', {}, { mode, enrich });
      expect(body.results).toContainEqual(expect.objectContaining({ filePath: 'keyword.ts' }));
      expect(body.warning).toContain('Function.function_fts');
      expect(body.warning).toContain('gitnexus analyze --repair-fts');
      if (queryErrors.length) {
        expect(body.warning).toMatch(/keyword search partially failed/i);
        expect(body.warning).not.toContain(queryErrors[0]);
      }
    },
  );

  it('distinguishes an unready embedder from a healthy empty semantic query', async () => {
    mocks.isEmbedderReady.mockReturnValue(false);
    const unavailable = await invoke('/api/search', {}, { mode: 'semantic' });
    expect(unavailable.body).toEqual({
      results: [],
      warning: expect.stringMatching(/embedder is not ready/i),
    });
    expect(mocks.semanticSearch).not.toHaveBeenCalled();

    mocks.isEmbedderReady.mockReturnValue(true);
    mocks.semanticSearch.mockResolvedValueOnce([]);
    const healthy = await invoke('/api/search', {}, { mode: 'semantic' });
    expect(healthy.body).toEqual({ results: [] });
  });

  it.each([true, false])(
    'identifies keyword-only matches when hybrid search skips the embedder (enrich: %s)',
    async (enrich) => {
      mocks.isEmbedderReady.mockReturnValue(false);
      const match = { filePath: 'keyword.ts', score: 2, rank: 1 };
      mocks.search.mockResolvedValue({ results: [match], ftsAvailable: true });

      const { body } = await invoke('/api/search', {}, { mode: 'hybrid', enrich });
      expect(body.results).toEqual([expect.objectContaining({ ...match, sources: ['bm25'] })]);
      expect(body.warning).toMatch(/embedder is not ready/i);
      expect(mocks.semanticSearch).not.toHaveBeenCalled();

      const keyword = await invoke('/api/search', {}, { mode: 'bm25', enrich });
      expect(keyword.body.results).toEqual(body.results);
      expect(keyword.body).not.toHaveProperty('warning');
    },
  );

  it('reports both unavailable search lanes on an empty hybrid response', async () => {
    mocks.isEmbedderReady.mockReturnValue(false);
    mocks.search.mockResolvedValue({ results: [], ftsAvailable: false });

    const { body } = await invoke('/api/search', {}, { mode: 'hybrid' });
    expect(body.results).toEqual([]);
    expect(body.warning).toMatch(/embedder is not ready/i);
    expect(body.warning).toMatch(/keyword search degraded/i);
  });

  it('does not warn on healthy hybrid search when keyword search has no matches', async () => {
    const { body } = await invoke('/api/search', {}, { mode: 'hybrid' });
    expect(body.results).toHaveLength(1);
    expect(body).not.toHaveProperty('warning');
  });
});

describe('/api/search enrichment of keyword hits', () => {
  const answer = async (query: string, { nids: [nid] }: Record<string, any>) => {
    if (query.includes('collect(')) {
      return [{ nid, outgoing: [], incoming: [{ name: 'main', type: 'CALLS', confidence: 1 }] }];
    }
    if (query.includes('Community')) return [{ nid, label: 'Auth' }];
    if (query.includes('Process'))
      return [{ nid, id: 'proc_1', label: 'Login', step: 2, stepCount: 3 }];
    if (!query.includes('startLine')) return [{ nid, name: 'login' }];
    if (/n:`(File|Route)`/.test(query)) throw new Error('Cannot find property startLine for n.');
    return [{ nid, name: 'login', startLine: 4, endLine: 9 }];
  };
  const search = async (nodeIds: string[] | undefined, body: object = {}) => {
    mocks.loadMeta.mockResolvedValue({});
    mocks.search.mockResolvedValue({
      results: [{ filePath: 'auth.rs', score: 2, rank: 1, nodeIds }],
      ftsAvailable: true,
    });
    vi.mocked(executePrepared).mockClear().mockImplementation(answer);
    const response = await invoke('/api/search', {}, { mode: 'hybrid', enrich: true, ...body });
    return response.body.results.find((hit: any) => hit.filePath === 'auth.rs');
  };
  const queries = () => vi.mocked(executePrepared).mock.calls.map(([query]) => query);

  afterEach(() => {
    vi.mocked(executePrepared).mockImplementation(async () => [{ value: 1 }]);
  });

  it.each([false, true])(
    'describes the best match of the file (embedder ready: %s)',
    async (embedderReady) => {
      mocks.isEmbedderReady.mockReturnValue(embedderReady);

      const hit = await search(['Function:auth.rs:login', 'File:auth.rs']);

      expect(hit).toMatchObject({
        nodeId: 'Function:auth.rs:login',
        label: 'Function',
        name: 'login',
        startLine: 4,
        endLine: 9,
        sources: ['bm25'],
        cluster: 'Auth',
        connections: { outgoing: [], incoming: [{ name: 'main' }] },
        processes: [{ id: 'proc_1', label: 'Login', step: 2, stepCount: 3 }],
      });
    },
  );

  it('quotes a label that is a Cypher keyword', async () => {
    await search(['Macro:auth.rs:login']);

    expect(queries()).toHaveLength(4);
    for (const query of queries()) expect(query).toContain('(n:`Macro`)');
  });

  it.each([
    ['File', 'File:auth.rs'],
    ['Route', 'Route:POST /login'],
  ])('names a %s, which has no line numbers', async (label, nodeId) => {
    const hit = await search([nodeId, 'Function:auth.rs:login']);

    expect(hit).toMatchObject({ nodeId, label, name: 'login', cluster: 'Auth' });
    expect(hit).not.toHaveProperty('startLine');
  });

  it.each([
    ['there is no match id', undefined, {}],
    ['enrichment is off', ['Function:auth.rs:login'], { enrich: false }],
  ])('adds nothing when %s', async (_name, nodeIds, body) => {
    const hit = await search(nodeIds, body);

    expect(hit).not.toHaveProperty('nodeId');
    expect(hit).not.toHaveProperty('cluster');
    expect(queries()).toEqual([]);
  });
});

describe('GET /api/search FTS warning redaction', () => {
  afterEach(() => {
    resetExtensionState();
  });

  it('redacts a space-containing vendor path from the HTTP response body', async () => {
    const spaced = '/tmp/fts vendor/lbug-fts/prebuilds/linux-x64/libfts.lbug_extension';
    await extensionManager.ensure(
      vi
        .fn()
        .mockRejectedValue(new Error(`Failed to load library '${spaced}': invalid ELF header`)),
      'fts',
      'FTS',
      { policy: 'load-only', vendorRoot: '/tmp/empty-vendor-root' },
    );
    mocks.loadMeta.mockResolvedValue({
      capabilities: { fts: { provider: 'ladybugdb-fts', status: 'available' } },
    });
    mocks.search.mockResolvedValue({ results: [], ftsAvailable: false });
    const response = await invoke('/api/search');
    expect(String(response.body.warning)).toContain('invalid ELF header');
    expect(String(response.body.warning)).not.toMatch(/fts vendor|\/tmp\/|C:\\Users\\/);
  });
});

describe('GET /api/repos catalog validation', () => {
  it('lists registered repos with validate: true', async () => {
    mocks.loadMeta.mockResolvedValue({});
    await invoke('/api/repos');
    expect(mocks.listRegisteredRepos).toHaveBeenCalledWith({ validate: true });
    expect(mocks.listRegisteredRepos).toHaveBeenCalledTimes(1);
  });
});

const publishedVectors = {
  graphGeneration: { version: 1, id: 'a'.repeat(32), coveredContent: 'b'.repeat(64) },
  vectorGeneration: {
    version: 1,
    identity: 'c'.repeat(64),
    graphGeneration: 'a'.repeat(32),
    vectorIdentity: 'd'.repeat(64),
    inputIdentity: 'e'.repeat(64),
    dimensions: 4,
    nodes: 1,
    chunks: 1,
    indexKind: 'exact',
  },
};

it.each([
  ['graph-generation-unverified', { incrementalInProgress: true }],
  ['embeddings-unavailable', { vectorGeneration: undefined }],
  ['embedding-pending', { embeddingDeferred: true }],
  [
    'embedding-node-limit',
    { embeddingSkipped: { reason: 'node-limit', nodeCount: 2, nodeLimit: 1 } },
  ],
  [
    'vector-generation-mismatch',
    { vectorGeneration: { ...publishedVectors.vectorGeneration, graphGeneration: 'f'.repeat(32) } },
  ],
  [
    'vector-index-pending',
    { vectorGeneration: { ...publishedVectors.vectorGeneration, chunks: Number.MAX_SAFE_INTEGER } },
  ],
  [
    'embeddings-empty',
    { vectorGeneration: { ...publishedVectors.vectorGeneration, nodes: 0, chunks: 0 } },
  ],
] as const)(
  'skips semantic search and reports %s only for modes that use vectors',
  async (reason, changes) => {
    mocks.loadMeta.mockResolvedValue({ ...publishedVectors, ...changes });
    mocks.isEmbedderReady.mockReturnValue(true);
    mocks.search.mockResolvedValue({ results: [{ filePath: 'keyword.ts' }], ftsAvailable: true });

    const semantic = await invoke('/api/search', {}, { mode: 'semantic' });
    expect(semantic.body.results).toEqual([]);
    expect(semantic.body.warning).toContain(reason);
    expect(mocks.search).not.toHaveBeenCalled();

    const hybrid = await invoke('/api/search', {}, { mode: 'hybrid' });
    expect(hybrid.body.results).toEqual([{ filePath: 'keyword.ts', rank: 1, sources: ['bm25'] }]);
    expect(hybrid.body.warning).toContain(reason);
    const keyword = await invoke('/api/search', {}, { mode: 'bm25' });
    expect(keyword.body).toEqual({ results: hybrid.body.results });
    expect(mocks.isEmbedderReady).not.toHaveBeenCalled();
    expect(mocks.semanticSearch).not.toHaveBeenCalled();
    expect(mocks.embedQuery).not.toHaveBeenCalled();
  },
);

it.each(
  ['semantic', 'hybrid'].flatMap((mode) =>
    ['published', 'legacy', 'missing'].map((metadataKind) => ({ mode, metadataKind })),
  ),
)(
  'passes $metadataKind metadata through the vector gate in $mode mode',
  async ({ mode, metadataKind }) => {
    mocks.isEmbedderReady.mockReturnValue(true);
    const metadata = { published: publishedVectors, legacy: {}, missing: null }[metadataKind];
    mocks.loadMeta.mockResolvedValue(metadata);
    await invoke('/api/search', {}, { mode });
    expect(mocks.semanticSearch).toHaveBeenCalledOnce();
    const args = mocks.semanticSearch.mock.calls[0] as unknown[];
    expect(args[4]).toEqual({
      metadataDirectory: entry.storagePath,
      metadata,
      graphPath: path.join(entry.storagePath, 'lbug'),
    });
    expect(args[5]).toBeTypeOf('function');
    // Only the verified vector reader invokes this lazy callback.
    expect(mocks.embedQuery).not.toHaveBeenCalled();
  },
);

it.each(
  ['semantic', 'hybrid'].flatMap((mode) =>
    ['matching', 'moved', 'missing'].map((receipt) => ({ mode, receipt })),
  ),
)(
  'uses the checkout receipt for an already-resolved shared graph ($mode, $receipt)',
  async ({ mode, receipt }) => {
    const home = path.join(fixtureRoot, 'shared-home');
    const store = path.join(home, 'stores', 'test-store');
    const storagePath = path.join(store, 'checkouts', 'test-slot');
    const graphPath = path.join(store, 'commits', 'test-commit', 'lbug');
    const sharedEntry = { ...entry, storagePath };
    const checkoutMeta =
      receipt === 'missing'
        ? null
        : {
            graphPath: receipt === 'matching' ? graphPath : 'lbug',
            ...publishedVectors,
          };
    vi.stubEnv('GITNEXUS_HOME', home);
    try {
      mocks.listRegisteredRepos.mockResolvedValue([sharedEntry]);
      // The branch resolver already captured the immutable graph. A subsequent
      // registry-slot graph lookup need not resolve to that same path.
      mocks.resolveRepo.mockResolvedValue({ storagePath, lbugPath: graphPath });
      mocks.loadMeta.mockImplementation(async (dir) => (dir === storagePath ? checkoutMeta : null));
      mocks.isEmbedderReady.mockReturnValue(true);
      const response = await invoke('/api/search', { branch: 'main' }, { mode });
      expect(mocks.withLbugDb).toHaveBeenCalledWith(
        graphPath,
        expect.any(Function),
        expect.anything(),
      );
      expect(mocks.loadMeta).not.toHaveBeenCalledWith(path.dirname(graphPath));
      if (receipt === 'matching') {
        expect(mocks.semanticSearch).toHaveBeenCalledOnce();
        expect((mocks.semanticSearch.mock.calls[0] as unknown[])[4]).toEqual({
          metadataDirectory: storagePath,
          metadata: checkoutMeta,
          graphPath,
        });
      } else {
        expect(mocks.semanticSearch).not.toHaveBeenCalled();
        expect(response.body.results).toEqual([]);
        expect(response.body.warning).toMatch(/checkout vector receipt is unverified/i);
        expect(mocks.search).toHaveBeenCalledTimes(mode === 'hybrid' ? 1 : 0);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it('keeps pinned branch vector receipts in their own branch slot', async () => {
  const metadataDirectory = path.join(entry.storagePath, 'branches', 'feature');
  const graphPath = path.join(metadataDirectory, 'lbug');
  mocks.resolveRepo.mockResolvedValue({ storagePath: entry.storagePath, lbugPath: graphPath });
  const metadata = {};
  mocks.loadMeta.mockResolvedValue(metadata);
  mocks.isEmbedderReady.mockReturnValue(true);
  await invoke('/api/search', { repo: entry.name, branch: 'feature' }, { mode: 'semantic' });
  expect(mocks.listRegisteredRepos).toHaveBeenCalledWith({ validate: false });
  expect(mocks.resolveRepo).toHaveBeenCalledWith(entry.path, 'feature');
  expect(mocks.loadMeta).not.toHaveBeenCalledWith(entry.storagePath);
  expect(mocks.semanticSearch).toHaveBeenCalledOnce();
  expect((mocks.semanticSearch.mock.calls[0] as unknown[])[4]).toEqual({
    metadataDirectory,
    metadata,
    graphPath,
  });
});

it.each(['semantic', 'hybrid'])(
  'degrades %s search when published vectors have no usable embedder',
  async (mode) => {
    mocks.loadMeta.mockResolvedValue(publishedVectors);
    const response = await invoke('/api/search', {}, { mode });
    expect(response.body.results).toEqual([]);
    expect(response.body.warning).toMatch(/embedder is not ready/i);
    expect(mocks.semanticSearch).not.toHaveBeenCalled();
    expect(mocks.embedQuery).not.toHaveBeenCalled();
    expect(mocks.search).toHaveBeenCalledTimes(mode === 'hybrid' ? 1 : 0);
  },
);

it('waits for embedding native cleanup before closing the backend or exiting on shutdown', async () => {
  mocks.loadMeta.mockResolvedValue({ repoPath: entry.path });
  let finish!: () => void;
  let signal!: AbortSignal;
  mocks.runAnalysisEmbeddingPhase.mockImplementation(async (options) => {
    signal = options.signal;
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    signal.throwIfAborted();
  });
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  await invoke('/api/embed');
  await vi.waitFor(() => expect(mocks.runAnalysisEmbeddingPhase).toHaveBeenCalledOnce());
  const shutdown = process
    .listeners('SIGTERM')
    .find((listener) => !originalListeners.get('SIGTERM')!.includes(listener));
  expect(shutdown).toBeDefined();
  const stopped = (shutdown as unknown as () => Promise<void>)();
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(signal.aborted).toBe(true);
    expect(mocks.serverClose).toHaveBeenCalledOnce();
    expect(mocks.releaseIndexLock).not.toHaveBeenCalled();
    expect(mocks.disconnect).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  } finally {
    finish();
    await stopped;
    await vi.waitFor(() => expect(mocks.releaseIndexLock).toHaveBeenCalledOnce());
    exit.mockRestore();
  }
  expect(mocks.disconnect).toHaveBeenCalledOnce();
});
