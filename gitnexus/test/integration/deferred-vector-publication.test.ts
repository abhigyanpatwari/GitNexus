import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { execFile, execFileSync, fork } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { acquireAnalysisSlotLock } from '../../src/storage/analysis-slot-lock.js';
import { syncDeferredVectors } from '../../src/core/embeddings/deferred-vector-publication.js';
import { runAnalysisEmbeddingPhase } from '../../src/core/analysis-embedding-phase.js';
import { resolveAnalysisResourceBudget } from '../../src/core/analysis-resource-budget.js';
import { searchVectorGeneration } from '../../src/core/embeddings/vector-generation-search.js';
import { closeLbug } from '../../src/core/lbug/pool-adapter.js';
import { reclaimAnalysisArtifacts } from '../../src/storage/analysis-artifact-cleanup.js';
import { saveMeta, loadMeta, getStoragePaths } from '../../src/storage/repo-manager.js';
import {
  readEmbeddingJobRecord,
  writeEmbeddingJobRecord,
} from '../../src/storage/embedding-job.js';
import { deferredSnapshotPath } from '../../src/storage/deferred-embedding-snapshot.js';
import { embeddingsSyncCommand } from '../../src/cli/embeddings-sync.js';

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

async function publishedGraph(slot: string) {
  const meta = await loadMeta(slot);
  if (!meta?.graphPath || !meta.graphGeneration)
    throw new Error('Expected a published private graph');
  return { ...meta, graphPath: meta.graphPath, graphGeneration: meta.graphGeneration };
}

async function fixture(
  run: (context: {
    repo: string;
    slot: string;
    url: string;
    cli: ReturnType<typeof command>;
    analyze: (...args: string[]) => Promise<unknown>;
    sync: (options?: Parameters<typeof embeddingsSyncCommand>[1]) => Promise<void>;
    reachedProvider: Promise<void>;
    release: () => void;
    inputs: string[];
    failAfter: (accepted: number) => void;
  }) => Promise<void>,
  {
    firstResponseStatus = 200,
    pauseAfter = 0,
    providerEnv = {},
  }: { firstResponseStatus?: number; pauseAfter?: number; providerEnv?: NodeJS.ProcessEnv } = {},
) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'gn-vector-race-')));
  const repo = path.join(root, 'repo');
  const slot = path.join(repo, '.gitnexus');
  await fs.mkdir(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  const reachedProvider = barrier();
  const releaseA = barrier();
  const inputs: string[] = [];
  let first = true;
  let failureLimit = Infinity;
  const provider = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { input } = JSON.parse(body) as { input: string[] };
    if (inputs.length >= failureLimit) {
      res.writeHead(503).end('outage');
      return;
    }
    inputs.push(...input);
    if (first && inputs.length > pauseAfter) {
      first = false;
      reachedProvider.resolve();
      await releaseA.promise;
      if (firstResponseStatus !== 200) {
        res.writeHead(firstResponseStatus).end();
        return;
      }
    }
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0, 0, 0] })) }),
    );
  });
  await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
  const addr = provider.address();
  if (!addr || typeof addr === 'string') throw new Error('Missing provider port');
  const url = `http://127.0.0.1:${addr.port}/v1`;
  const home = path.join(root, 'home');
  const cli = command(repo, home, url, providerEnv);
  // Run the same command in this process, so its publication path is measured.
  const sync = async (options?: Parameters<typeof embeddingsSyncCommand>[1]) => {
    for (const [name, value] of Object.entries(commandEnv(home, url, providerEnv)))
      vi.stubEnv(name, value);
    try {
      await embeddingsSyncCommand(repo, options);
    } finally {
      vi.unstubAllEnvs();
    }
  };
  const analyze = (...args: string[]) =>
    cli(
      'analyze',
      repo,
      '--index-only',
      '--workers',
      '1',
      '--resource-budget',
      '4096',
      '--skip-fts',
      '--defer-embeddings',
      '--force',
      ...args,
    );

  try {
    git('init', '-q', '-b', 'main');
    await fs.writeFile(
      path.join(repo, 'account.ts'),
      'export class AmberAccount { balance() { return 1; } }\n',
    );
    git('add', 'account.ts');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'A');
    await run({
      repo,
      slot,
      url,
      cli,
      analyze,
      sync,
      reachedProvider: reachedProvider.promise,
      release: releaseA.resolve,
      failAfter: (n) => {
        failureLimit = n;
      },
      inputs,
    });
  } finally {
    releaseA.resolve();
    await new Promise<void>((done) => provider.close(() => done()));
    await fs.rm(root, { recursive: true, force: true });
  }
}

function commandEnv(home: string, url: string, providerEnv: NodeJS.ProcessEnv) {
  return {
    GITNEXUS_HOME: home,
    GITNEXUS_MEMORY: '',
    GITNEXUS_SHARED_STORE: 'off',
    GITNEXUS_INDEX_LOCK_TIMEOUT_MS: '5000',
    GITNEXUS_EMBEDDING_URL: url,
    GITNEXUS_EMBEDDING_MODEL: 'race',
    GITNEXUS_EMBEDDING_DIMS: '4',
    GITNEXUS_EMBEDDING_MAX_ATTEMPTS: '1',
    GITNEXUS_EMBEDDING_SUB_BATCH_SIZE: '8',
    ...providerEnv,
  };
}

function command(
  repo: string,
  home: string,
  url: string,
  providerEnv: NodeJS.ProcessEnv,
  entry = '../../dist/cli/index.js',
) {
  return (...args: string[]) =>
    promisify(execFile)(
      process.execPath,
      ['--max-old-space-size=512', fileURLToPath(new URL(entry, import.meta.url)), ...args],
      {
        cwd: repo,
        timeout: 45000,
        env: {
          ...process.env,
          ...commandEnv(home, url, providerEnv),
        },
      },
    );
}

it('preserves falsy compute rejections while the deferred graph remains published', async () => {
  await fixture(async ({ slot, url, analyze }) => {
    await analyze();
    const pending = await publishedGraph(slot);
    vi.stubEnv('GITNEXUS_EMBEDDING_URL', url);
    vi.stubEnv('GITNEXUS_EMBEDDING_MODEL', 'race');
    vi.stubEnv('GITNEXUS_EMBEDDING_DIMS', '4');
    try {
      for (const reason of [undefined, null, 0, false, '']) {
        const lock = await acquireAnalysisSlotLock(slot, { sweep: false });
        try {
          await expect(
            syncDeferredVectors(
              slot,
              pending,
              path.join(slot, pending.graphPath),
              lock,
              async (snapshot) => {
                expect(await readEmbeddingJobRecord(snapshot, 'attempt.json')).toMatchObject({
                  state: 'running',
                });
                throw reason;
              },
            ),
          ).rejects.toBe(reason);
          expect((await publishedGraph(slot)).graphGeneration).toEqual(pending.graphGeneration);
          expect((await publishedGraph(slot)).embeddingDeferred).toBe(true);
          expect(
            await readEmbeddingJobRecord(
              deferredSnapshotPath(slot, pending.graphGeneration.id),
              'attempt.json',
            ),
          ).toMatchObject({ state: 'failed' });
        } finally {
          lock.release();
        }
      }
      // An intentional cancellation is not a failed provider attempt.
      const controller = new AbortController();
      const lock = await acquireAnalysisSlotLock(slot, { sweep: false });
      try {
        const cancelled = new Error('cancelled');
        await expect(
          syncDeferredVectors(
            slot,
            pending,
            path.join(slot, pending.graphPath),
            lock,
            async () => {
              controller.abort();
              throw cancelled;
            },
            { signal: controller.signal },
          ),
        ).rejects.toBe(cancelled);
        expect(
          await readEmbeddingJobRecord(
            deferredSnapshotPath(slot, pending.graphGeneration.id),
            'attempt.json',
          ),
        ).toMatchObject({ state: 'running' });
        expect((await publishedGraph(slot)).embeddingDeferred).toBe(true);
      } finally {
        lock.release();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
}, 100000);

it('shares the deferred lease and paid journal with analyze --embeddings 0', async () => {
  await fixture(
    async ({ repo, slot, cli, analyze, reachedProvider, release, inputs, failAfter }) => {
      const content = Array.from(
        { length: 130 },
        (_, i) => `export function amount${i}() { return ${i}; }`,
      ).join('\n');
      await fs.writeFile(path.join(repo, 'account.ts'), content);
      execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'amounts'],
        { cwd: repo },
      );
      await analyze();
      const graph = await publishedGraph(slot);
      const resume = () =>
        cli(
          'analyze',
          repo,
          '--index-only',
          '--skip-fts',
          '--workers',
          '1',
          '--resource-budget',
          '4096',
          '--embeddings',
          '0',
        );
      failAfter(64);
      const worker = cli('embeddings', 'sync', repo, '--generation', graph.graphGeneration.id).then(
        () => 'unexpected success',
        (error) => String(error),
      );
      try {
        await Promise.race([
          reachedProvider,
          worker.then((message) => {
            throw new Error(message);
          }),
        ]);
        await expect(resume()).rejects.toThrow(/lock|already running/i);
      } finally {
        release();
        await worker;
      }
      expect(inputs).toHaveLength(64);
      failAfter(Infinity);
      await resume();
      expect((await publishedGraph(slot)).vectorGeneration?.graphGeneration).toBe(
        graph.graphGeneration.id,
      );
      expect(inputs).toHaveLength(130);
      expect(new Set(inputs).size).toBe(130);
    },
    { providerEnv: { GITNEXUS_EMBEDDING_CONCURRENCY: '1' } },
  );
}, 100000);

it('records a failed publication lock attempt and retries sealed vectors without a new request', async () => {
  await fixture(
    async ({ repo, slot, cli, analyze, reachedProvider, release, inputs }) => {
      await analyze();
      const graph = await publishedGraph(slot);
      const sync = () => cli('embeddings', 'sync', repo, '--generation', graph.graphGeneration.id);
      const worker = sync().then(
        () => 'unexpected success',
        (error) => String(error),
      );
      await Promise.race([
        reachedProvider,
        worker.then((message) => {
          throw new Error(message);
        }),
      ]);
      const lock = await acquireAnalysisSlotLock(slot, { sweep: false });
      try {
        release();
        expect(await worker).toMatch(/lock|already running/i);
        const snapshot = deferredSnapshotPath(slot, graph.graphGeneration.id);
        expect((await loadMeta(snapshot))?.vectorGeneration?.graphGeneration).toBe(
          graph.graphGeneration.id,
        );
        expect(await readEmbeddingJobRecord(snapshot, 'attempt.json')).toMatchObject({
          state: 'failed',
        });
      } finally {
        lock.release();
      }
      const status = JSON.parse((await cli('status', '--repo', repo, '--json')).stdout);
      expect(status.index.embeddingProgress.phase).toBe('failed');
      const paid = inputs.length;
      await sync();
      expect(inputs).toHaveLength(paid);
      expect((await publishedGraph(slot)).vectorGeneration?.graphGeneration).toBe(
        graph.graphGeneration.id,
      );
    },
    { providerEnv: { GITNEXUS_INDEX_LOCK_TIMEOUT_MS: '250' } },
  );
}, 100000);

it.each(['pending', 'ready'])(
  'supersedes A while B is %s in the same slot',
  async (state) => {
    await fixture(async ({ repo, slot, cli, analyze, reachedProvider, release, inputs }) => {
      await analyze();
      const a = await publishedGraph(slot);
      const generation = a.graphGeneration.id;
      const snapshot = path.join(slot, 'embedding-snapshot.' + generation);
      await fs.writeFile(
        path.join(repo, 'account.ts'),
        'export class GreenAccount { refund() { return 2; } }\n',
      );
      const worker = cli('embeddings', 'sync', repo, '--generation', generation).then(
        () => 'unexpected success',
        (e) => String(e),
      );
      try {
        await Promise.race([
          reachedProvider,
          worker.then((message) => {
            throw new Error(message);
          }),
        ]);
        expect(inputs.join(' ')).toContain('AmberAccount');
        expect(inputs.join(' ')).not.toContain('GreenAccount');
        // Rebuild even at the same Git SHA. Only the published graph id distinguishes A and B.
        await analyze();
        if (state === 'ready') await cli('embeddings', 'sync', repo);
        const b = await publishedGraph(slot);
        expect(b?.lastCommit).toBe(a?.lastCommit);
        expect(b?.graphGeneration?.id).not.toBe(a?.graphGeneration?.id);
        expect(b?.embeddingDeferred === true).toBe(state === 'pending');
        if (state === 'ready')
          expect(b?.vectorGeneration?.graphGeneration).toBe(b?.graphGeneration?.id);
        // Graph publication has swept the slot while A is still reading its private files.
        expect(await fs.readFile(path.join(snapshot, 'source', 'account.ts'), 'utf8')).toContain(
          'AmberAccount',
        );
        expect((await fs.stat(path.join(snapshot, 'lbug'))).size).toBeGreaterThan(0);
        release();
        const result = await worker;
        expect(result).toMatch(/superseded/i);
        expect(result).toContain(a.graphGeneration.id);
        expect(result).toContain(b.graphGeneration.id);
        expect(await loadMeta(slot)).toEqual(b);
        if (state === 'pending') {
          // A completed its first group while B was being published. Keep the
          // source until B can check for matching inputs under its own lease.
          expect((await loadMeta(snapshot))?.embeddingJob?.graphGeneration).toBe(generation);
          await cli('embeddings', 'sync', repo);
          expect(inputs.join(' ')).toContain('GreenAccount');
        }
        await expect(fs.stat(snapshot)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        release();
        await worker;
      }
    });
  },
  100000,
);

it.each(['failed', 'superseded'])(
  'reuses paid groups after a %s deferred worker across a graph rebuild',
  async (state) => {
    await fixture(
      async ({ repo, slot, cli, sync, analyze, failAfter, reachedProvider, release, inputs }) => {
        const functions = Array.from(
          { length: 130 },
          (_, i) => `export function amount${i}() { return ${i}; }`,
        );
        await fs.writeFile(path.join(repo, 'account.ts'), functions.join('\n'));
        await analyze();
        const first = await publishedGraph(slot);
        const previous = deferredSnapshotPath(slot, first.graphGeneration.id);
        if (state === 'failed') {
          release();
          failAfter(64);
          await expect(cli('embeddings', 'sync', repo)).rejects.toThrow();
          expect(inputs).toHaveLength(64);
          failAfter(Infinity);
          await fs.writeFile(
            path.join(repo, 'extra.ts'),
            'export function extra() { return 130; }',
          );
          await analyze();
        } else {
          const worker = cli('embeddings', 'sync', repo).then(
            () => 'unexpected success',
            (error) => String(error),
          );
          try {
            await Promise.race([
              reachedProvider,
              worker.then((message) => {
                throw new Error(message);
              }),
            ]);
            await analyze();
          } finally {
            release();
          }
          expect(await worker).toMatch(/superseded/i);
        }
        const pending = await publishedGraph(slot);
        expect(pending.graphGeneration.id).not.toBe(first.graphGeneration.id);
        expect((await loadMeta(previous))?.embeddingJob?.graphGeneration).toBe(
          first.graphGeneration.id,
        );
        const sent = inputs.length;
        const paid = new Set(inputs.slice(0, 64));
        await sync();
        expect(inputs.slice(sent).filter((input) => paid.has(input))).toEqual([]);
        const total = state === 'failed' ? 131 : 130;
        expect(new Set(inputs).size).toBe(total);
        expect((await publishedGraph(slot)).stats?.embeddings).toBe(total);
        await expect(fs.stat(previous)).rejects.toMatchObject({ code: 'ENOENT' });
      },
      { pauseAfter: 64 },
    );
  },
  100000,
);

it.each(['cli', 'http'] as const)(
  'resumes deferred paid work across CLI and HTTP after a %s failure',
  async (first) => {
    await fixture(
      async ({ repo, slot, url, cli, analyze, reachedProvider, release, inputs, failAfter }) => {
        const content = Array.from(
          { length: 130 },
          (_, i) => `export function amount${i}() { return ${i}; }`,
        ).join('\n');
        await fs.writeFile(path.join(repo, 'account.ts'), content);
        await analyze();
        const graph = await publishedGraph(slot);
        const generation = graph.graphGeneration.id;
        const status = JSON.parse((await cli('status', '--repo', 'repo', '--json')).stdout);
        expect(status.index).toMatchObject({
          graphIncompleteReasons: [],
          embeddingProgress: { phase: 'deferred' },
          capabilities: { vectorSearch: { reason: 'embedding-pending' } },
        });
        const child = fork(
          fileURLToPath(new URL('../helpers/analysis-http-server.mjs', import.meta.url)),
          [],
          {
            execArgv: ['--max-old-space-size=512'],
            env: {
              ...process.env,
              GITNEXUS_HOME: path.join(path.dirname(repo), 'home'),
              GITNEXUS_SHARED_STORE: 'off',
              GITNEXUS_EMBEDDING_URL: url,
              GITNEXUS_EMBEDDING_MODEL: 'race',
              GITNEXUS_EMBEDDING_DIMS: '4',
              GITNEXUS_EMBEDDING_MAX_ATTEMPTS: '1',
              GITNEXUS_EMBEDDING_SUB_BATCH_SIZE: '8',
              GITNEXUS_LBUG_BUFFER_POOL_SIZE: '268435456',
            },
            stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
          },
        );
        const exited = new Promise<number | null>((resolve) => child.once('close', resolve));
        try {
          const port = await Promise.race([
            new Promise<number>((resolve) =>
              child.once('message', (m) => resolve((m as { port: number }).port)),
            ),
            exited.then((code) => {
              throw new Error(`server exited ${code}`);
            }),
          ]);
          const httpSync = async () => {
            const response = await fetch(`http://127.0.0.1:${port}/api/embed?repo=repo`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            });
            const result = await response.json();
            expect(response.status, JSON.stringify(result)).toBe(202);
            if (
              !result ||
              typeof result !== 'object' ||
              !('jobId' in result) ||
              typeof result.jobId !== 'string'
            )
              throw new Error('Missing HTTP embedding job ID');
            const deadline = Date.now() + 30000;
            for (;;) {
              const poll = await fetch(`http://127.0.0.1:${port}/api/embed/${result.jobId}`);
              const job = await poll.json();
              if (!job || typeof job !== 'object' || !('status' in job))
                throw new Error('Missing HTTP embedding job status');
              if (job.status === 'complete' || job.status === 'failed') return job;
              if (Date.now() > deadline) throw new Error('Embedding HTTP job did not finish');
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          };
          const searchStatus = async () => {
            const response = await fetch(`http://127.0.0.1:${port}/api/search?repo=repo`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ query: 'amount', mode: 'semantic', enrich: false }),
            });
            expect(response.ok).toBe(true);
            return response.json();
          };
          failAfter(64);
          if (first === 'cli') {
            const worker = cli('embeddings', 'sync', repo, '--generation', generation);
            const failed = worker.then(
              () => false,
              () => true,
            );
            try {
              await Promise.race([
                reachedProvider,
                failed.then(() => {
                  throw new Error('CLI worker ended before its paused provider batch');
                }),
              ]);
              // The online slot lock has been released, but this generation's
              // private worker lease must refuse a duplicate HTTP worker.
              expect(await httpSync()).toMatchObject({
                status: 'failed',
                error: expect.stringMatching(/lock|another|busy/i),
              });
              expect(await searchStatus()).toMatchObject({ vectorStatus: 'pending' });
            } finally {
              release();
              expect(await failed).toBe(true);
            }
          } else {
            release();
            expect(await httpSync()).toMatchObject({ status: 'failed' });
          }
          expect(inputs).toHaveLength(64);
          expect((await loadMeta(slot))?.embeddingDeferred).toBe(true);
          expect((await loadMeta(slot))?.embeddingJob).toBeUndefined();
          expect(
            await readEmbeddingJobRecord(deferredSnapshotPath(slot, generation), 'attempt.json'),
          ).toMatchObject({
            version: 1,
            graphGeneration: generation,
            vectorIdentity: graph.deferredVectorIdentity,
            state: 'failed',
          });
          expect(await searchStatus()).toMatchObject({
            vectorStatus: 'failed',
            vectorError: expect.stringContaining('gitnexus embeddings sync'),
          });
          expect(
            JSON.parse((await cli('status', '--repo', 'repo', '--json')).stdout).index,
          ).toMatchObject({
            graphIncompleteReasons: [],
            embeddingProgress: { phase: 'failed' },
          });
          failAfter(Infinity);
          if (first === 'cli') expect(await httpSync()).toMatchObject({ status: 'complete' });
          else await cli('embeddings', 'sync', repo, '--generation', generation);
          expect(inputs).toHaveLength(130);
          expect(new Set(inputs).size).toBe(130);
          const ready = await publishedGraph(slot);
          expect(ready.graphGeneration.id).toBe(generation);
          expect(ready.embeddingDeferred).toBeUndefined();
          expect(ready.vectorGeneration?.graphGeneration).toBe(generation);
        } finally {
          release();
          if (child.connected) child.send('shutdown');
          await exited;
        }
      },
    );
  },
  100000,
);

it('allows a model switch after a deferred generation is ready', async () => {
  await fixture(async ({ repo, slot, url, cli, analyze, release }) => {
    release();
    await analyze();
    const graph = (await publishedGraph(slot)).graphGeneration.id;
    const newModel = command(repo, path.join(path.dirname(repo), 'home'), url, {
      GITNEXUS_EMBEDDING_MODEL: 'replacement',
    });
    await expect(newModel('embeddings', 'sync', repo)).rejects.toThrow(/model identity mismatch/i);
    await cli('embeddings', 'sync', repo);
    const before = await publishedGraph(slot);
    expect(before.deferredVectorIdentity).toBeUndefined();
    // Previous releases retained the completed model stamp. This must upgrade in place.
    await saveMeta(slot, {
      ...before,
      deferredVectorIdentity: before.vectorGeneration?.vectorIdentity,
    });
    await newModel('embeddings', 'sync', repo);
    const after = await publishedGraph(slot);
    expect(after.graphGeneration.id).toBe(graph);
    expect(after.deferredVectorIdentity).toBeUndefined();
    expect(before.vectorGeneration?.vectorIdentity).toBeTruthy();
    expect(after.vectorGeneration?.vectorIdentity).toBeTruthy();
    expect(after.vectorGeneration?.vectorIdentity).not.toBe(
      before.vectorGeneration?.vectorIdentity,
    );
  });
}, 100000);

it('retries a killed sealed worker and serves its vectors to a reader across GC', async () => {
  await fixture(async ({ repo, slot, url, cli, analyze, release, inputs }) => {
    await analyze();
    const a = await publishedGraph(slot);
    const generation = a.graphGeneration.id;
    const sync = () =>
      cli('embeddings', 'sync', repo, '--branch', 'main', '--generation', generation);
    const first = fork(
      fileURLToPath(new URL('../helpers/deferred-embedding-worker.mjs', import.meta.url)),
      [slot],
      {
        execArgv: ['--max-old-space-size=512'],
        env: {
          ...process.env,
          GITNEXUS_EMBEDDING_URL: url,
          GITNEXUS_EMBEDDING_MODEL: 'race',
          GITNEXUS_EMBEDDING_DIMS: '4',
          GITNEXUS_HOME: path.join(path.dirname(repo), 'home'),
          GITNEXUS_SHARED_STORE: 'off',
        },
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      },
    );
    let diagnostics = '';
    first.stderr?.on('data', (chunk) => {
      diagnostics = (diagnostics + chunk).slice(-4096);
    });
    const stopped = new Promise<NodeJS.Signals | null>((done, reject) => {
      first.once('error', reject);
      first.once('exit', (_code, signal) => done(signal));
    });
    const sealed = new Promise<void>((done) =>
      first.once('message', (message) => {
        if (message === 'sealed') done();
      }),
    );
    try {
      release();
      await Promise.race([
        sealed,
        stopped.then(() => {
          throw new Error(diagnostics || 'Worker exited before sealing');
        }),
      ]);
      expect(await loadMeta(slot)).toEqual(a);
      first.kill('SIGKILL');
      expect(await stopped).toBe('SIGKILL');
    } finally {
      first.kill();
      await stopped;
    }
    const paid = inputs.length;
    await sync();
    await sync();
    expect(inputs).toHaveLength(paid);
    const ready = await publishedGraph(slot);
    const old = ready.vectorGeneration;
    if (!old) throw new Error('Expected published vectors');
    const oldFile = path.join(slot, 'embeddings', old.artifactIdentity ?? old.identity, 'vectors');
    const entered = barrier();
    const finish = barrier();
    const reader = searchVectorGeneration(
      {
        metadataDirectory: slot,
        metadata: ready,
        graphPath: path.join(slot, ready.graphPath),
      },
      async () => {
        entered.resolve();
        await finish.promise;
        return [1, 0, 0, 0];
      },
      8,
      1,
      async () => ({
        provider: 'http:' + createHash('sha256').update(url).digest('hex'),
        model: 'race',
        dimensions: 4,
      }),
    );
    try {
      await Promise.race([
        entered.promise,
        reader.then(() => {
          throw new Error('Expected a live native vector reader');
        }),
      ]);
      await fs.writeFile(
        path.join(repo, 'account.ts'),
        'export class PurpleRefund { cancel() { return 3; } }\n',
      );
      await analyze();
      await cli('embeddings', 'sync', repo);
      const b = await publishedGraph(slot);
      await reclaimAnalysisArtifacts(slot, b);
      expect((await fs.stat(oldFile)).size).toBeGreaterThan(0);
      finish.resolve();
      expect((await reader)?.map((row) => row.nodeId).join(' ')).toContain('AmberAccount');
      await closeLbug();
      await reclaimAnalysisArtifacts(slot, b);
      await expect(fs.stat(oldFile)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      finish.resolve();
      await reader.finally(() => closeLbug());
    }
  });
}, 100000);

it('rejects a changed target model at publication and can retry the sealed generation', async () => {
  await fixture(async ({ repo, slot, cli, analyze, reachedProvider, release, inputs }) => {
    await analyze();
    const a = await publishedGraph(slot);
    const syncing = cli('embeddings', 'sync', repo).then(
      () => 'unexpected success',
      (error) => String(error),
    );
    try {
      await Promise.race([
        reachedProvider,
        syncing.then((message) => {
          throw new Error(message);
        }),
      ]);
      const lock = await acquireAnalysisSlotLock(slot, { sweep: false });
      try {
        await saveMeta(slot, { ...a, deferredVectorIdentity: '0'.repeat(64) });
      } finally {
        lock.release();
      }
      release();
      expect(await syncing).toMatch(/model identity/i);
      expect((await loadMeta(slot))?.embeddingDeferred).toBe(true);
      expect((await loadMeta(slot))?.vectorGeneration).toBeUndefined();
      const requests = inputs.length;
      await saveMeta(slot, a);
      await cli('embeddings', 'sync', repo);
      expect(inputs).toHaveLength(requests);
      expect((await loadMeta(slot))?.vectorGeneration?.graphGeneration).toBe(a.graphGeneration?.id);
    } finally {
      release();
      await syncing;
    }
  });
}, 100000);

it.each(['space', 'job'])(
  'adopts completed groups from an interrupted pre-snapshot job with a %s receipt',
  async (receipt) => {
    await fixture(async ({ repo, slot, cli, sync, analyze, failAfter, release, inputs }) => {
      const content = Array.from(
        { length: 130 },
        (_, i) => `export function amount${i}() { return ${i}; }`,
      ).join('\n');
      await fs.writeFile(path.join(repo, 'account.ts'), content);
      await analyze();
      const graph = await publishedGraph(slot);
      const generation = graph.graphGeneration.id;
      // Recreate the on-disk pre-upgrade state through the ordinary journalled writer.
      await saveMeta(slot, {
        ...graph,
        embeddingDeferred: undefined,
        deferredVectorIdentity: undefined,
      });
      await fs.rm(path.join(slot, 'embedding-snapshot.' + generation), { recursive: true });
      release();
      failAfter(64);
      await expect(cli('embeddings', 'sync', repo)).rejects.toThrow();
      expect(inputs).toHaveLength(64);
      const interrupted = await publishedGraph(slot);
      expect(interrupted.embeddingJob?.graphGeneration).toBe(generation);
      const job = interrupted.embeddingJob;
      if (!job) throw new Error('Expected an interrupted job');
      await saveMeta(slot, {
        ...interrupted,
        embeddingDeferred: true,
        embeddingJob:
          receipt === 'job'
            ? { version: 1, identity: job.identity, graphGeneration: generation }
            : job,
      });
      failAfter(Infinity);
      await sync({ generation });
      expect(inputs).toHaveLength(130);
      expect(new Set(inputs).size).toBe(130);
      expect((await loadMeta(slot))?.vectorGeneration?.graphGeneration).toBe(generation);
    });
  },
  100000,
);

it.each(['pending', 'ready'])(
  'checks the slot again after sealing A when B is %s',
  async (state) => {
    await fixture(async ({ repo, slot, url, cli, analyze, release }) => {
      await analyze();
      const a = await publishedGraph(slot);
      const sealed = barrier();
      const publish = barrier();
      const lock = await acquireAnalysisSlotLock(slot, { sweep: false });
      release();
      vi.stubEnv('GITNEXUS_EMBEDDING_URL', url);
      vi.stubEnv('GITNEXUS_EMBEDDING_MODEL', 'race');
      vi.stubEnv('GITNEXUS_EMBEDDING_DIMS', '4');
      const worker = syncDeferredVectors(
        slot,
        a,
        path.join(slot, a.graphPath),
        lock,
        async (directory, graphPath) => {
          const ready = await runAnalysisEmbeddingPhase({
            metadataDirectory: directory,
            graphPath,
            expectedGeneration: a.graphGeneration.id,
            callbacks: { onProgress() {} },
            resources: resolveAnalysisResourceBudget({
              effectiveMemoryBytes: 4096 * 1024 ** 2,
              totalMb: 2048,
              availableCpus: 2,
              modelMemoryMb: 0,
              includeParsing: false,
            }),
          });
          sealed.resolve();
          await publish.promise;
          return ready;
        },
      ).then(
        () => 'unexpected success',
        (error) => String(error),
      );
      try {
        await Promise.race([
          sealed.promise,
          worker.then((message) => {
            throw new Error(message);
          }),
        ]);
        expect((await loadMeta(slot))?.vectorGeneration).toBeUndefined();
        await analyze();
        if (state === 'ready') await cli('embeddings', 'sync', repo);
        const b = await publishedGraph(slot);
        expect(b.graphGeneration?.id).not.toBe(a.graphGeneration?.id);
        expect(b.embeddingDeferred === true).toBe(state === 'pending');
        if (state === 'ready')
          expect(b.vectorGeneration?.graphGeneration).toBe(b.graphGeneration.id);
        publish.resolve();
        expect(await worker).toContain(
          `${a.graphGeneration.id} superseded by ${b.graphGeneration.id}`,
        );
        expect(await loadMeta(slot)).toEqual(b);
      } finally {
        publish.resolve();
        await worker;
        lock.release();
        vi.unstubAllEnvs();
      }
    });
  },
  100000,
);

it('pins the branch slot while its worktree is on another branch', async () => {
  await fixture(async ({ repo, slot, cli, analyze, reachedProvider, release, inputs }) => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
    await analyze('--branch', 'main');
    const flat = await loadMeta(slot);
    const branch = 'feature/rms';
    git('switch', '-qc', branch);
    await fs.writeFile(
      path.join(repo, 'account.ts'),
      'export class BranchReceipt { issue() { return 42; } }\n',
    );
    git('add', 'account.ts');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'branch receipt');
    await analyze('--branch', branch);
    const branchSlot = path.dirname(getStoragePaths(repo, branch).metaPath);
    const current = await publishedGraph(branchSlot);
    git('switch', '-q', 'main');
    const worker = cli(
      'embeddings',
      'sync',
      repo,
      '--branch',
      branch,
      '--generation',
      current.graphGeneration.id,
    );
    try {
      await Promise.race([
        reachedProvider,
        worker.then(() => {
          throw new Error('Expected paused branch worker');
        }),
      ]);
      expect(inputs.join(' ')).toContain('BranchReceipt');
      await cli('clean', '--branch', branch, '--force');
      expect(await loadMeta(branchSlot)).toEqual(current);
      release();
      await worker;
      expect((await loadMeta(branchSlot))?.vectorGeneration?.graphGeneration).toBe(
        current.graphGeneration.id,
      );
      expect(await loadMeta(slot)).toEqual(flat);
      await cli('clean', '--branch', branch, '--force');
      await expect(fs.stat(branchSlot)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      release();
      await worker;
    }
  });
}, 100000);

it.each([
  { status: 200, helper: false },
  { status: 503, helper: false },
  { status: 200, helper: true },
])(
  'stops a superseded graph before any subsequent HTTP attempt after $status (helper=$helper)',
  async ({ status, helper }) => {
    const providerEnv = {
      GITNEXUS_EMBEDDING_CONCURRENCY: '1',
      GITNEXUS_EMBEDDING_MAX_ATTEMPTS: '2',
    };
    await fixture(
      async ({ repo, slot, url, cli, analyze, reachedProvider, release, inputs }) => {
        await fs.writeFile(
          path.join(repo, 'account.ts'),
          Array.from({ length: 40 }, (_, i) => `export function amber${i}() { return ${i}; }`).join(
            '\n',
          ),
        );
        await analyze();
        const a = await publishedGraph(slot);
        const running = helper
          ? command(
              repo,
              path.join(path.dirname(repo), 'home'),
              url,
              providerEnv,
              '../helpers/deferred-embedding-worker.mjs',
            )(slot)
          : cli('embeddings', 'sync', repo, '--generation', a.graphGeneration.id);
        const worker = running.then(
          () => 'unexpected success',
          (error) => String(error),
        );
        try {
          await Promise.race([
            reachedProvider,
            worker.then((message) => {
              throw new Error(message);
            }),
          ]);
          const admitted = inputs.length;
          expect(admitted).toBeGreaterThan(0);
          expect(admitted).toBeLessThan(40);
          await fs.writeFile(
            path.join(repo, 'account.ts'),
            'export class GreenInvoice { pay() { return 2; } }',
          );
          await analyze();
          const b = await publishedGraph(slot);
          release();
          expect(await worker).toContain(
            `${a.graphGeneration.id} superseded by ${b.graphGeneration.id}`,
          );
          expect(await loadMeta(slot)).toEqual(b);
          // Every HTTP attempt, including a retry of the first 503, checks
          // the generation before fetch. A superseded worker cannot submit
          // another request, not even a retry of the same batch.
          expect(inputs).toHaveLength(admitted);
          await cli('embeddings', 'sync', repo, '--generation', b.graphGeneration.id);
          expect((await loadMeta(slot))?.vectorGeneration?.graphGeneration).toBe(
            b.graphGeneration.id,
          );
        } finally {
          release();
          await worker;
        }
      },
      {
        firstResponseStatus: status,
        providerEnv,
      },
    );
  },
  100000,
);

it('serves an over-limit graph with an explicit skipped pure-vector result', async () => {
  await fixture(async ({ repo, slot, url, cli, release, inputs }) => {
    release();
    await fs.writeFile(path.join(repo, '.gitnexusrc'), JSON.stringify({ embeddings: 1 }));
    execFileSync('git', ['add', '.gitnexusrc'], { cwd: repo });
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'node limit'],
      { cwd: repo },
    );
    await cli(
      'analyze',
      repo,
      '--index-only',
      '--workers',
      '1',
      '--resource-budget',
      '4096',
      '--defer-embeddings',
      '--force',
    );
    const graph = await publishedGraph(slot);
    expect(graph.stats?.nodes).toBeGreaterThan(1);
    const child = fork(
      fileURLToPath(new URL('../helpers/analysis-http-server.mjs', import.meta.url)),
      [],
      {
        execArgv: ['--max-old-space-size=512'],
        env: {
          ...process.env,
          GITNEXUS_HOME: path.join(path.dirname(repo), 'home'),
          GITNEXUS_SHARED_STORE: 'off',
          GITNEXUS_EMBEDDING_URL: url,
          GITNEXUS_LBUG_BUFFER_POOL_SIZE: '268435456',
        },
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      },
    );
    const exited = new Promise<number | null>((resolve) => child.once('close', resolve));
    try {
      const port = await Promise.race([
        new Promise<number>((resolve) =>
          child.once('message', (m) => resolve((m as { port: number }).port)),
        ),
        exited.then((code) => {
          throw new Error(`server exited ${code}`);
        }),
      ]);
      const post = async (route: string, body: unknown) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/${route}?repo=repo`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(response.ok).toBe(true);
        return response.json();
      };
      expect(
        JSON.stringify(await post('query', { cypher: 'MATCH (n:Class) RETURN n.name' })),
      ).toContain('AmberAccount');
      expect(
        await post('search', { query: 'balance', mode: 'semantic', enrich: false }),
      ).toMatchObject({
        results: [],
        vectorStatus: 'skipped',
        vectorSkip: { reason: 'node-limit', nodeLimit: 1, nodeCount: graph.stats?.nodes },
      });
      const model = 'f'.repeat(64);
      const pending = {
        ...graph,
        embeddingSkipped: undefined,
        embeddingDeferred: true as const,
        deferredVectorIdentity: model,
      };
      await saveMeta(slot, pending);
      const snapshot = deferredSnapshotPath(slot, graph.graphGeneration.id);
      await fs.mkdir(snapshot);
      try {
        for (const [generation, identity] of [
          ['0'.repeat(32), model],
          [graph.graphGeneration.id, '0'.repeat(64)],
          [graph.graphGeneration.id, model],
        ]) {
          await writeEmbeddingJobRecord(snapshot, 'attempt.json', {
            version: 1,
            graphGeneration: generation,
            vectorIdentity: identity,
            state: 'failed',
          });
          const expected =
            generation === graph.graphGeneration.id && identity === model ? 'failed' : 'pending';
          for (const mode of ['semantic', 'hybrid']) {
            const answer = await post('search', { query: 'AmberAccount', mode, enrich: false });
            expect(answer).toMatchObject({ vectorStatus: expected });
            if (expected === 'failed')
              expect(answer).toMatchObject({
                vectorError: expect.stringContaining('gitnexus embeddings sync'),
              });
            if (mode === 'semantic') expect(answer).toMatchObject({ results: [] });
            else expect(JSON.stringify(answer)).toContain('AmberAccount');
          }
        }
      } finally {
        await saveMeta(slot, graph);
        await fs.rm(snapshot, { recursive: true, force: true });
      }
      expect(inputs).toHaveLength(0);
    } finally {
      if (child.connected) child.send('shutdown');
      await exited;
    }
    const reanalyze = (...args: string[]) =>
      cli(
        'analyze',
        repo,
        '--index-only',
        '--workers',
        '1',
        '--verbose',
        '--resource-budget',
        '4096',
        ...args,
      );
    const repeat = await reanalyze('--defer-embeddings');
    expect((await publishedGraph(slot)).graphGeneration, repeat.stdout + repeat.stderr).toEqual(
      graph.graphGeneration,
    );
    await reanalyze('--defer-embeddings', '--embeddings', '0');
    await cli('embeddings', 'sync', repo);
    const ready = await publishedGraph(slot);
    expect(ready.vectorGeneration?.graphGeneration).toBe(ready.graphGeneration.id);
    expect(inputs.length).toBeGreaterThan(0);
    const paid = inputs.length;
    await reanalyze('--defer-embeddings');
    const limitedAgain = await publishedGraph(slot);
    expect(limitedAgain.embeddingSkipped?.nodeLimit).toBe(1);
    expect(limitedAgain.graphGeneration.id).not.toBe(ready.graphGeneration.id);
    expect(inputs).toHaveLength(paid);
  });
}, 100000);

it('recovers an enrolled legacy over-limit generation without rebuilding the graph', async () => {
  await fixture(
    async ({ repo, slot, cli, analyze, inputs, release, failAfter }) => {
      release();
      await fs.writeFile(
        path.join(repo, 'account.ts'),
        Array.from({ length: 130 }, (_, i) => `export function book${i}() { return ${i}; }`).join(
          '\n',
        ),
      );
      execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'multi-batch graph'],
        { cwd: repo },
      );
      await analyze();
      const pending = await publishedGraph(slot);
      const args = [
        'embeddings',
        'sync',
        repo,
        '--generation',
        pending.graphGeneration.id,
        '--node-limit',
        '1',
      ];
      await saveMeta(slot, { ...pending, embeddingDeferred: undefined });
      await expect(cli(...args)).rejects.toThrow(/requires a deferred graph/i);
      expect(inputs).toHaveLength(0);
      await saveMeta(slot, pending);
      const db = path.join(slot, pending.graphPath);
      await fs.rename(db, db + '.unavailable');
      try {
        await expect(cli(...args)).rejects.toThrow(/missing|unavailable|gone/i);
        expect(await loadMeta(slot)).toEqual(pending);
      } finally {
        await fs.rename(db + '.unavailable', db);
      }
      failAfter(64);
      await expect(cli('embeddings', 'sync', repo)).rejects.toThrow();
      expect(inputs).toHaveLength(64);
      failAfter(Infinity);
      await cli(...args);
      const skipped = await publishedGraph(slot);
      expect(skipped.graphGeneration).toEqual(pending.graphGeneration);
      expect(skipped).toMatchObject({
        embeddingSkipped: { reason: 'node-limit', nodeLimit: 1, nodeCount: pending.stats?.nodes },
      });
      expect(skipped.embeddingDeferred).toBeUndefined();
      await cli(...args);
      expect(await loadMeta(slot)).toEqual(skipped);
      expect(inputs).toHaveLength(64);
      const updateLimit = (limit: string) =>
        cli(
          'analyze',
          repo,
          '--index-only',
          '--skip-fts',
          '--workers',
          '1',
          '--resource-budget',
          '4096',
          '--defer-embeddings',
          '--embeddings',
          limit,
        );
      await updateLimit('10');
      const stillSkipped = await publishedGraph(slot);
      expect(stillSkipped.graphGeneration).toEqual(pending.graphGeneration);
      expect(stillSkipped.embeddingSkipped?.nodeLimit).toBe(10);
      expect(inputs).toHaveLength(64);
      await updateLimit('0');
      expect((await publishedGraph(slot)).graphGeneration).toEqual(pending.graphGeneration);
      await cli('embeddings', 'sync', repo, '--generation', pending.graphGeneration.id);
      expect((await publishedGraph(slot)).vectorGeneration?.graphGeneration).toBe(
        pending.graphGeneration.id,
      );
      expect(inputs).toHaveLength(130);
      expect(new Set(inputs).size).toBe(130);
    },
    { providerEnv: { GITNEXUS_EMBEDDING_CONCURRENCY: '1' } },
  );
}, 100000);

it('reserves the default slot for a first detached branch and embeds its captured source', async () => {
  await fixture(async ({ repo, slot, cli, analyze, release, inputs }) => {
    const source = path.join(path.dirname(repo), 'source');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
    git('worktree', 'add', '--detach', source, 'HEAD');
    await fs.writeFile(
      path.join(source, 'account.ts'),
      'export class DetachedAccount { balance() { return 42; } }\n',
    );
    git('-C', source, 'add', 'account.ts');
    git(
      '-C',
      source,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-qm',
      'branch source',
    );
    await fs.mkdir(slot, { recursive: true });
    for (const suffix of ['', '.wal', '.lock'])
      await fs.writeFile(path.join(slot, 'kuzu' + suffix), 'legacy fixture');

    await analyze('--branch', 'feature', '--source-worktree', source);
    expect(await loadMeta(slot)).toMatchObject({ branch: 'main', lastCommit: '' });
    const branches = await fs.readdir(path.join(slot, 'branches'));
    expect(branches).toHaveLength(1);
    const branch = path.join(slot, 'branches', branches[0]);
    const pending = await publishedGraph(branch);
    expect(pending.branch).toBe('feature');
    for (const suffix of ['', '.wal', '.lock'])
      await expect(fs.stat(path.join(slot, 'kuzu' + suffix))).rejects.toMatchObject({
        code: 'ENOENT',
      });

    git('worktree', 'remove', '--force', source);
    release();
    await cli(
      'embeddings',
      'sync',
      repo,
      '--branch',
      'feature',
      '--generation',
      pending.graphGeneration.id,
    );
    expect((await publishedGraph(branch)).vectorGeneration?.graphGeneration).toBe(
      pending.graphGeneration.id,
    );
    expect(inputs.join(' ')).toContain('DetachedAccount');
  });
}, 100000);

it.each(['primary', 'branch'])(
  'keeps the local index usable on the first shared-store transition (%s)',
  async (target) => {
    await fixture(
      async ({ repo, slot, cli, analyze, inputs, release }) => {
        release();
        const primary = () =>
          cli(
            'analyze',
            repo,
            '--index-only',
            '--skip-fts',
            '--workers',
            '1',
            '--resource-budget',
            '4096',
            '--default-branch',
            'main',
            '--embeddings',
            '0',
          );
        await primary();
        const original = await publishedGraph(slot);
        expect(original.branch).toBe('main');
        const paid = inputs.length;
        expect(paid).toBeGreaterThan(0);
        const source = path.join(path.dirname(repo), 'source');
        execFileSync('git', ['worktree', 'add', '--detach', source, 'HEAD'], { cwd: repo });
        const status = async () =>
          JSON.parse((await cli('status', '--repo', repo, '--json')).stdout);
        if (target === 'primary') {
          await primary();
          const shared = (await status()).storagePath;
          expect(shared.split(path.sep)).toContain('stores');
          expect((await publishedGraph(shared)).stats?.embeddings).toBe(paid);
          expect(inputs).toHaveLength(paid);
          return;
        }
        await fs.writeFile(
          path.join(source, 'account.ts'),
          'export class FeatureAccount { balance() { return 9; } }\n',
        );
        await analyze('--branch', 'feature', '--source-worktree', source);
        expect((await status()).storagePath).toBe(slot);
        expect((await publishedGraph(slot)).graphGeneration).toEqual(original.graphGeneration);
        const query = ['cypher', 'MATCH (c:Class) RETURN c.name', '--repo', repo];
        expect((await cli(...query, '--branch', 'feature')).stdout).toContain('FeatureAccount');
        expect((await cli(...query)).stdout).toContain('AmberAccount');
        await cli('embeddings', 'sync', repo, '--branch', 'feature');
        await primary();
        expect((await cli(...query, '--branch', 'feature')).stdout).toContain('FeatureAccount');
      },
      { providerEnv: { GITNEXUS_SHARED_STORE: 'auto' } },
    );
  },
  100000,
);

it('shares a clean primary graph immediately after deferred embeddings finish', async () => {
  await fixture(
    async ({ repo, cli, sync, analyze, release }) => {
      execFileSync(
        'git',
        ['worktree', 'add', '--detach', path.join(path.dirname(repo), 'sibling'), 'HEAD'],
        { cwd: repo },
      );
      await analyze();
      const status = JSON.parse((await cli('status', '--repo', repo, '--json')).stdout);
      const slot = status.storagePath;
      const pending = await publishedGraph(slot);
      expect(pending.embeddingDeferred).toBe(true);
      expect(path.isAbsolute(pending.graphPath)).toBe(false);

      release();
      await sync({ generation: pending.graphGeneration.id });
      const ready = await publishedGraph(slot);
      expect(ready.graphGeneration.id).toBe(pending.graphGeneration.id);
      expect(ready.embeddingDeferred).toBeUndefined();
      expect(path.isAbsolute(ready.graphPath)).toBe(true);
      expect(ready.graphPath.split(path.sep)).toContain('commits');
      const shared = await loadMeta(path.dirname(ready.graphPath));
      expect(shared?.vectorGeneration?.identity).toBe(ready.vectorGeneration?.identity);
      expect(shared?.stats?.embeddings).toBeGreaterThan(0);
    },
    { providerEnv: { GITNEXUS_SHARED_STORE: 'auto' } },
  );
}, 100000);

it.each(['off', 'shared'])(
  'publishes a newer linked worktree graph while the older branch vector worker waits (%s)',
  async (mode) => {
    await fixture(
      async ({ repo, cli, analyze, reachedProvider, release, inputs }) => {
        const git = (...args: string[]) =>
          execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
        if (mode === 'shared')
          git(
            'worktree',
            'add',
            '--detach',
            path.join(path.dirname(repo), 'user-checkout'),
            'HEAD',
          );
        await analyze();
        const source = path.join(path.dirname(repo), 'source');
        git('worktree', 'add', '--detach', source, 'HEAD');
        const publish = () => analyze('--branch', 'rms', '--source-worktree', source);
        await publish();
        const status = JSON.parse((await cli('status', '--repo', repo, '--json')).stdout);
        if (mode === 'shared') expect(status.storagePath.split(path.sep)).toContain('stores');
        const dirs = await fs.readdir(path.join(status.storagePath, 'branches'));
        expect(dirs).toHaveLength(1);
        const slot = path.join(status.storagePath, 'branches', dirs[0]);
        const a = await publishedGraph(slot);
        const worker = cli(
          'embeddings',
          'sync',
          repo,
          '--branch',
          'rms',
          '--generation',
          a.graphGeneration.id,
        ).then(
          () => 'unexpected success',
          (e) => String(e),
        );
        try {
          await Promise.race([
            reachedProvider,
            worker.then((message) => {
              throw new Error(message);
            }),
          ]);
          await fs.writeFile(
            path.join(source, 'account.ts'),
            'export class GreenAccount { refund() { return 2; } }\n',
          );
          git('-C', source, 'add', '.');
          git('-C', source, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'B');
          const commit = git('-C', source, 'rev-parse', 'HEAD');
          await publish();
          git('worktree', 'remove', '--force', source);
          const b = await publishedGraph(slot);
          const query = ['cypher', 'MATCH (c:Class) RETURN c.name', '--repo', repo];
          expect((await cli(...query, '--branch', 'rms')).stdout).toContain('GreenAccount');
          expect((await cli(...query)).stdout).not.toContain('GreenAccount');
          expect(b.lastCommit).toBe(commit);
          expect(b.repoPath).toBe(repo);
          expect(b.embeddingDeferred).toBe(true);
          expect(git('branch', '--show-current')).toBe('main');
          await cli(
            'embeddings',
            'sync',
            repo,
            '--branch',
            'rms',
            '--generation',
            b.graphGeneration.id,
          );
          const ready = await publishedGraph(slot);
          expect(ready.vectorGeneration?.graphGeneration).toBe(b.graphGeneration.id);
          expect(inputs.join(' ')).toContain('GreenAccount');
          release();
          expect(await worker).toMatch(/superseded/i);
          expect(await publishedGraph(slot)).toEqual(ready);
        } finally {
          release();
          await worker;
        }
      },
      { providerEnv: { GITNEXUS_SHARED_STORE: mode === 'shared' ? 'auto' : 'off' } },
    );
  },
  120000,
);
