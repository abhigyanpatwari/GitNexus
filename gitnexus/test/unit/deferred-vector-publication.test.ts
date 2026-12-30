import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  requireGraphGeneration,
  syncDeferredVectors,
} from '../../src/core/embeddings/deferred-vector-publication.js';
import type { RepoMeta } from '../../src/storage/repo-meta.js';
import { saveMeta } from '../../src/storage/repo-manager.js';
import { activeDeferredReaders } from '../../src/storage/deferred-vector-readers.js';
import { embeddingVectorIdentity } from '../../src/core/embeddings/embedding-job-identity.js';
import { searchVectorGeneration } from '../../src/core/embeddings/vector-generation-search.js';
import { classifySemanticSearchError } from '../../src/core/search/search-errors.js';

it('reports a missing current vector file but stays quiet once the publication is retired', async () => {
  const slot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-missing-vectors-'));
  try {
    const model = { provider: 'http:test', model: 'test', dimensions: 2 };
    const generation = 'a'.repeat(32);
    const artifact = 'b'.repeat(64);
    const metadata: RepoMeta = {
      repoPath: slot,
      indexedAt: 'now',
      lastCommit: 'abc',
      graphGeneration: { version: 1, id: generation, coveredContent: 'c'.repeat(64) },
      vectorGeneration: {
        version: 1,
        identity: 'd'.repeat(64),
        artifactIdentity: artifact,
        graphGeneration: generation,
        vectorIdentity: embeddingVectorIdentity(model),
        inputIdentity: 'e'.repeat(64),
        dimensions: model.dimensions,
        nodes: 1,
        chunks: 1,
        indexKind: 'exact',
      },
    };
    await fs.mkdir(path.join(slot, 'embeddings', artifact), { recursive: true });
    await saveMeta(slot, metadata);
    const embed = vi.fn();
    const search = () =>
      searchVectorGeneration(
        { metadataDirectory: slot, metadata, graphPath: path.join(slot, 'lbug') },
        embed,
        5,
        1,
        async () => model,
      );

    const failure = await search().catch((error: unknown) => error);
    expect(classifySemanticSearchError(failure)).toBe('publication-unverified');
    expect(String(failure)).not.toContain(slot);
    expect(await activeDeferredReaders(slot)).toEqual([]);

    await saveMeta(slot, { ...metadata, vectorGeneration: undefined });
    await expect(search()).resolves.toEqual([]);
    expect(embed).not.toHaveBeenCalled();
    expect(await activeDeferredReaders(slot)).toEqual([]);
  } finally {
    await fs.rm(slot, { recursive: true, force: true });
  }
});

describe('requireGraphGeneration', () => {
  it('passes when generation matches', () => {
    expect(() => requireGraphGeneration('a'.repeat(32), 'a'.repeat(32))).not.toThrow();
  });

  it('throws when generation mismatches', () => {
    expect(() => requireGraphGeneration('a'.repeat(32), 'b'.repeat(32))).toThrow(
      /superseded by b{32}/,
    );
  });

  it('throws when actual generation is missing', () => {
    expect(() => requireGraphGeneration('a'.repeat(32), undefined)).toThrow(
      /superseded by unpublished graph/,
    );
  });
});

describe('syncDeferredVectors', () => {
  const fakeLock = () => ({ release: vi.fn(), lockFree: false }) as any;

  it('throws when graph generation is missing', async () => {
    await expect(
      syncDeferredVectors(
        '/tmp/slot',
        { repoPath: '/tmp/slot', indexedAt: '', lastCommit: '' } as RepoMeta,
        '/tmp/slot/lbug',
        fakeLock(),
        async () => ({}) as any,
      ),
    ).rejects.toThrow('Deferred embeddings require a published graph');
  });

  it('throws when checkpoint references staged embeddings', async () => {
    await expect(
      syncDeferredVectors(
        '/tmp/slot',
        {
          repoPath: '/tmp/slot',
          indexedAt: '',
          lastCommit: '',
          graphGeneration: { version: 1, id: 'a'.repeat(32), coveredContent: 'b'.repeat(64) },
          embeddingCheckpoint: { recovery: {} },
        } as any,
        '/tmp/slot/lbug',
        fakeLock(),
        async () => ({}) as any,
      ),
    ).rejects.toThrow('The checkpoint references staged embeddings; run gitnexus analyze first.');
  });

  it('throws when deferred vector identity mismatches current embedding identity', async () => {
    await expect(
      syncDeferredVectors(
        '/tmp/slot',
        {
          repoPath: '/tmp/slot',
          indexedAt: '',
          lastCommit: '',
          graphGeneration: { version: 1, id: 'a'.repeat(32), coveredContent: 'b'.repeat(64) },
          deferredVectorIdentity: '0'.repeat(64),
        } as any,
        '/tmp/slot/lbug',
        fakeLock(),
        async () => ({}) as any,
      ),
    ).rejects.toThrow('Deferred embedding model identity mismatch');
  });

  it('fails when the deferred snapshot lock is already held', async () => {
    const { resolveEmbeddingIdentity } =
      await import('../../src/core/embeddings/embedding-identity.js');
    const { embeddingVectorIdentity } =
      await import('../../src/core/embeddings/embedding-job-identity.js');
    const { acquireIndexLock } = await import('../../src/storage/index-lock.js');
    const { deferredSnapshotPath } =
      await import('../../src/storage/deferred-embedding-snapshot.js');

    const slot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-pub-'));
    const generation = 'a'.repeat(32);
    const identity = embeddingVectorIdentity(resolveEmbeddingIdentity());
    const snapshot = deferredSnapshotPath(slot, generation);
    await fs.mkdir(snapshot, { recursive: true });
    const held = await acquireIndexLock(snapshot, { sweep: false });
    try {
      await expect(
        syncDeferredVectors(
          slot,
          {
            repoPath: slot,
            indexedAt: '',
            lastCommit: '',
            graphGeneration: { version: 1, id: generation, coveredContent: 'b'.repeat(64) },
            deferredVectorIdentity: identity,
          } as any,
          path.join(slot, 'lbug'),
          fakeLock(),
          async () => ({}) as any,
        ),
      ).rejects.toThrow(/lock/i);
    } finally {
      held.release();
      await fs.rm(slot, { recursive: true, force: true });
    }
  });
});

describe('deferred-vector-publication helpers', () => {
  it('deferredIdentity returns identity when no checkpoint/deferred identity', async () => {
    const { deferredIdentity } =
      await import('../../src/core/embeddings/deferred-vector-publication.js');
    const { embeddingVectorIdentity } =
      await import('../../src/core/embeddings/embedding-job-identity.js');
    const { resolveEmbeddingIdentity } =
      await import('../../src/core/embeddings/embedding-identity.js');
    const id = deferredIdentity({ repoPath: '/tmp', indexedAt: '', lastCommit: '' } as any);
    expect(id).toBe(embeddingVectorIdentity(resolveEmbeddingIdentity()));
  });

  it('deferredIdentity throws on checkpoint with recovery', async () => {
    const { deferredIdentity } =
      await import('../../src/core/embeddings/deferred-vector-publication.js');
    expect(() =>
      deferredIdentity({
        repoPath: '/tmp',
        indexedAt: '',
        lastCommit: '',
        embeddingCheckpoint: { recovery: {} },
      } as any),
    ).toThrow('checkpoint references staged embeddings');
  });

  it('deferredIdentity throws on deferredVectorIdentity mismatch', async () => {
    const { deferredIdentity } =
      await import('../../src/core/embeddings/deferred-vector-publication.js');
    expect(() =>
      deferredIdentity({
        repoPath: '/tmp',
        indexedAt: '',
        lastCommit: '',
        deferredVectorIdentity: '0'.repeat(64),
      } as any),
    ).toThrow('Deferred embedding model identity mismatch');
  });

  it('recordAttempt writes attempt receipt', async () => {
    const { recordAttempt } =
      await import('../../src/core/embeddings/deferred-vector-publication.js');
    const { readEmbeddingJobRecord } = await import('../../src/storage/embedding-job.js');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-pub-'));
    try {
      await recordAttempt(
        {
          slot: dir,
          snapshot: dir,
          generation: 'a'.repeat(32),
          identity: 'b'.repeat(64),
          meta: { repoPath: dir, indexedAt: '', lastCommit: '' } as any,
        },
        'running',
      );
      const rec = await readEmbeddingJobRecord(dir, 'attempt.json');
      expect(rec).toMatchObject({
        version: 1,
        graphGeneration: 'a'.repeat(32),
        vectorIdentity: 'b'.repeat(64),
        state: 'running',
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('recordAttempt writes failed attempt receipt', async () => {
    const { recordAttempt } =
      await import('../../src/core/embeddings/deferred-vector-publication.js');
    const { readEmbeddingJobRecord } = await import('../../src/storage/embedding-job.js');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-pub-'));
    try {
      await recordAttempt(
        {
          slot: dir,
          snapshot: dir,
          generation: 'a'.repeat(32),
          identity: 'b'.repeat(64),
          meta: { repoPath: dir, indexedAt: '', lastCommit: '' } as any,
        },
        'failed',
      );
      const rec = await readEmbeddingJobRecord(dir, 'attempt.json');
      expect(rec).toMatchObject({ state: 'failed' });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('publishDeferredVectors rejects mismatched completed result', async () => {
    const { publishDeferredVectors } =
      await import('../../src/core/embeddings/deferred-vector-publication.js');
    const attempt = {
      slot: '/s',
      snapshot: '/s',
      generation: 'a'.repeat(32),
      identity: 'b'.repeat(64),
      meta: {
        repoPath: '/s',
        indexedAt: '',
        lastCommit: '',
        embeddingJob: { identity: 'j' },
      } as any,
    };
    await expect(
      publishDeferredVectors(attempt as any, { embeddingDeferred: true } as any, {} as any),
    ).rejects.toThrow('Deferred vector publication no longer matches the graph or model identity');
  });

  it('publishDeferredVectors returns current when already published with same vector identity', async () => {
    const { publishDeferredVectors } =
      await import('../../src/core/embeddings/deferred-vector-publication.js');
    const identity = 'b'.repeat(64);
    const generation = 'a'.repeat(32);
    const job = { identity: 'j' };
    const vector = {
      graphGeneration: generation,
      vectorIdentity: identity,
      identity: 'v1',
      dimensions: 768,
      chunks: 1,
    };
    const attempt = {
      slot: '/s',
      snapshot: '/s',
      generation,
      identity,
      meta: { embeddingJob: job } as any,
    };
    const current = {
      embeddingDeferred: false,
      vectorGeneration: { identity: 'v1' },
      embeddingJob: job,
    } as any;
    const completed = {
      capabilities: { vectorSearch: { status: 'ok' } },
      vectorGeneration: vector,
      embeddingJob: job,
    } as any;
    const result = await publishDeferredVectors(attempt as any, current, completed);
    expect(result).toBe(current);
  });

  it('publishDeferredVectors rejects when publication was replaced', async () => {
    const { publishDeferredVectors } =
      await import('../../src/core/embeddings/deferred-vector-publication.js');
    const identity = 'b'.repeat(64);
    const generation = 'a'.repeat(32);
    const job = { identity: 'j' };
    const vector = {
      graphGeneration: generation,
      vectorIdentity: identity,
      identity: 'v2',
      dimensions: 768,
      chunks: 1,
    };
    const attempt = {
      slot: '/s',
      snapshot: '/s',
      generation,
      identity,
      meta: { embeddingJob: job } as any,
    };
    const current = {
      embeddingDeferred: false,
      vectorGeneration: { identity: 'v1' },
      embeddingJob: job,
    } as any;
    const completed = {
      capabilities: { vectorSearch: { status: 'ok' } },
      vectorGeneration: vector,
    } as any;
    await expect(publishDeferredVectors(attempt as any, current, completed)).rejects.toThrow(
      'Deferred vector publication has been replaced',
    );
  });

  it('providerBatchGuard passes when slot generation matches and throws on mismatch', async () => {
    const { providerBatchGuard } =
      await import('../../src/core/embeddings/deferred-vector-publication.js');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-guard-'));
    try {
      const generation = 'a'.repeat(32);
      await fs.writeFile(
        path.join(dir, 'meta.json'),
        JSON.stringify({
          repoPath: dir,
          indexedAt: '',
          lastCommit: '',
          graphGeneration: { version: 1, id: generation, coveredContent: 'b'.repeat(64) },
        }),
      );
      const guard = providerBatchGuard({
        slot: dir,
        snapshot: dir,
        generation,
        identity: 'c'.repeat(64),
        meta: { repoPath: dir, indexedAt: '', lastCommit: '' } as any,
      });
      await expect(guard()).resolves.toBeUndefined();

      // mismatch
      await fs.writeFile(
        path.join(dir, 'meta.json'),
        JSON.stringify({
          repoPath: dir,
          indexedAt: '',
          lastCommit: '',
          graphGeneration: { version: 1, id: 'd'.repeat(32), coveredContent: 'b'.repeat(64) },
        }),
      );
      // new guard (fresh cache)
      const guard2 = providerBatchGuard({
        slot: dir,
        snapshot: dir,
        generation,
        identity: 'c'.repeat(64),
        meta: { repoPath: dir, indexedAt: '', lastCommit: '' } as any,
      });
      await expect(guard2()).rejects.toThrow(/superseded/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('providerBatchGuard throws when embeddings skipped', async () => {
    const { providerBatchGuard } =
      await import('../../src/core/embeddings/deferred-vector-publication.js');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-guard-'));
    try {
      const generation = 'a'.repeat(32);
      await fs.writeFile(
        path.join(dir, 'meta.json'),
        JSON.stringify({
          repoPath: dir,
          indexedAt: '',
          lastCommit: '',
          graphGeneration: { version: 1, id: generation, coveredContent: 'b'.repeat(64) },
          embeddingSkipped: { reason: 'x' },
        }),
      );
      const guard = providerBatchGuard({
        slot: dir,
        snapshot: dir,
        generation,
        identity: 'c'.repeat(64),
        meta: { repoPath: dir, indexedAt: '', lastCommit: '' } as any,
      });
      await expect(guard()).rejects.toThrow('Embeddings skipped for this graph');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('publicationTarget throws when graph is incomplete/prepared missing', async () => {
    const { publicationTarget } =
      await import('../../src/core/embeddings/deferred-vector-publication.js');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-pubtarget-'));
    try {
      const generation = 'a'.repeat(32);
      await fs.writeFile(
        path.join(dir, 'meta.json'),
        JSON.stringify({
          repoPath: dir,
          indexedAt: '',
          lastCommit: '',
          graphGeneration: { version: 1, id: generation, coveredContent: 'b'.repeat(64) },
          incrementalInProgress: true,
        }),
      );
      await expect(
        publicationTarget({
          slot: dir,
          snapshot: dir,
          generation,
          identity: 'c'.repeat(64),
          meta: { repoPath: dir, indexedAt: '', lastCommit: '' } as any,
        }),
      ).rejects.toThrow('Cannot publish vectors to an incomplete graph');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('publicationTarget returns current meta when publishable', async () => {
    const { publicationTarget } =
      await import('../../src/core/embeddings/deferred-vector-publication.js');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-pubtarget-'));
    try {
      const generation = 'a'.repeat(32);
      const meta = {
        repoPath: dir,
        indexedAt: '',
        lastCommit: '',
        graphGeneration: { version: 1, id: generation, coveredContent: 'b'.repeat(64) },
      };
      await fs.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta));
      const current = await publicationTarget({
        slot: dir,
        snapshot: dir,
        generation,
        identity: 'c'.repeat(64),
        meta: meta as any,
      });
      expect(current.graphGeneration?.id).toBe(generation);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('recordFailureIfOwned records failed attempt when owned and deferred', async () => {
    const { recordFailureIfOwned } =
      await import('../../src/core/embeddings/deferred-vector-publication.js');
    const { readEmbeddingJobRecord } = await import('../../src/storage/embedding-job.js');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-failown-'));
    try {
      const generation = 'a'.repeat(32);
      const identity = 'b'.repeat(64);
      const job = { identity: 'j1' };
      const meta = {
        repoPath: dir,
        indexedAt: '',
        lastCommit: '',
        graphGeneration: { version: 1, id: generation, coveredContent: 'c'.repeat(64) },
        embeddingDeferred: true,
        deferredVectorIdentity: identity,
        embeddingJob: job,
      };
      await fs.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta));
      await recordFailureIfOwned({
        slot: dir,
        snapshot: dir,
        generation,
        identity,
        meta: meta as any,
      });
      const rec = await readEmbeddingJobRecord(dir, 'attempt.json');
      expect(rec).toMatchObject({ state: 'failed', graphGeneration: generation });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('recordFailureIfOwned no-ops when signal aborted or not owned', async () => {
    const { recordFailureIfOwned } =
      await import('../../src/core/embeddings/deferred-vector-publication.js');
    const { readEmbeddingJobRecord } = await import('../../src/storage/embedding-job.js');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-failown-'));
    try {
      const generation = 'a'.repeat(32);
      const identity = 'b'.repeat(64);
      const meta = {
        repoPath: dir,
        indexedAt: '',
        lastCommit: '',
        graphGeneration: { version: 1, id: generation, coveredContent: 'c'.repeat(64) },
        embeddingDeferred: true,
        deferredVectorIdentity: identity,
        embeddingJob: { identity: 'j1' },
      };
      await fs.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta));
      const ac = new AbortController();
      ac.abort();
      await recordFailureIfOwned(
        {
          slot: dir,
          snapshot: dir,
          generation,
          identity,
          meta: meta as any,
        },
        ac.signal,
      );
      const rec = await readEmbeddingJobRecord(dir, 'attempt.json').catch((e: any) =>
        e?.code === 'ENOENT' ? null : Promise.reject(e),
      );
      expect(rec).toBeNull();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('publishDeferredVectors rejects when deferred identity mismatches current meta', async () => {
    const { publishDeferredVectors } =
      await import('../../src/core/embeddings/deferred-vector-publication.js');
    const identity = 'b'.repeat(64);
    const generation = 'a'.repeat(32);
    const job = { identity: 'j' };
    const vector = {
      graphGeneration: generation,
      vectorIdentity: identity,
      identity: 'v2',
      dimensions: 768,
      chunks: 1,
    };
    const attempt = {
      slot: '/s',
      snapshot: '/s',
      generation,
      identity,
      meta: { embeddingJob: job } as any,
    };
    const current = {
      embeddingDeferred: true,
      deferredVectorIdentity: 'f'.repeat(64),
      embeddingJob: job,
    } as any;
    const completed = {
      capabilities: { vectorSearch: { status: 'ok' } },
      vectorGeneration: vector,
      embeddingJob: job,
    } as any;
    await expect(publishDeferredVectors(attempt as any, current, completed)).rejects.toThrow(
      'Deferred vector publication no longer matches the graph or model identity',
    );
  });

  it('publishDeferredVectors publishes when current is deferred and artifact exists', async () => {
    const { publishDeferredVectors } =
      await import('../../src/core/embeddings/deferred-vector-publication.js');
    const { saveMeta, loadMeta } = await import('../../src/storage/repo-manager.js');

    const slot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-pubok-slot-'));
    const snapshot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-pubok-snap-'));
    try {
      const generation = 'a'.repeat(32);
      const identity = 'b'.repeat(64);
      const artifact = 'c'.repeat(64);
      const job = { identity: 'j1' };
      // create owned vector artifact in snapshot
      const artDir = path.join(snapshot, 'embeddings', artifact);
      await fs.mkdir(artDir, { recursive: true });
      await fs.writeFile(path.join(artDir, 'vectors'), 'vector-db');

      const current: any = {
        repoPath: slot,
        indexedAt: '',
        lastCommit: '',
        graphGeneration: { version: 1, id: generation, coveredContent: 'd'.repeat(64) },
        embeddingDeferred: true,
        deferredVectorIdentity: identity,
        embeddingJob: job,
        capabilities: { vectorSearch: { status: 'skipped' } },
        stats: { nodes: 1 },
      };
      await saveMeta(slot, current);

      const vector = {
        graphGeneration: generation,
        vectorIdentity: identity,
        artifactIdentity: artifact,
        identity: artifact,
        inputIdentity: 'e'.repeat(64),
        dimensions: 768,
        chunks: 5,
        nodes: 2,
        indexKind: 'hnsw',
        schema: 'vec-v1',
      };
      const completed: any = {
        capabilities: { vectorSearch: { status: 'ok', indexKind: 'hnsw' } },
        vectorGeneration: vector,
        embeddingJob: job,
      };
      const attempt: any = { slot, snapshot, generation, identity, meta: current };

      const published = await publishDeferredVectors(attempt, current, completed);
      expect(published.embeddingDeferred).toBeUndefined();
      expect(published.deferredVectorIdentity).toBeUndefined();
      expect(published.embeddingJob).toBeUndefined();
      expect(published.vectorGeneration?.identity).toBe(artifact);
      expect(published.stats?.embeddings).toBe(5);

      const onDisk = await loadMeta(slot);
      expect(onDisk?.vectorGeneration?.identity).toBe(artifact);
      expect(onDisk?.embeddingDeferred).toBeUndefined();
    } finally {
      await fs.rm(slot, { recursive: true, force: true });
      await fs.rm(snapshot, { recursive: true, force: true });
    }
  });

  it('syncDeferredVectors computes and publishes when deferred identity is pre-set', async () => {
    const { syncDeferredVectors } =
      await import('../../src/core/embeddings/deferred-vector-publication.js');
    const { embeddingVectorIdentity } =
      await import('../../src/core/embeddings/embedding-job-identity.js');
    const { resolveEmbeddingIdentity } =
      await import('../../src/core/embeddings/embedding-identity.js');
    const { saveMeta, loadMeta } = await import('../../src/storage/repo-manager.js');

    const slot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-syncpub-'));
    const generation = 'a'.repeat(32);
    const identity = embeddingVectorIdentity(resolveEmbeddingIdentity());
    const artifact = 'c'.repeat(64);
    const graphPath = path.join(slot, 'lbug');
    await fs.writeFile(graphPath, 'graph');
    const snapshot = path.join(slot, `embedding-snapshot.${generation}`);
    await fs.mkdir(snapshot, { recursive: true });
    // pre-seed artifact in snapshot so publish can retain it
    const artDir = path.join(snapshot, 'embeddings', artifact);
    await fs.mkdir(artDir, { recursive: true });
    await fs.writeFile(path.join(artDir, 'vectors'), 'vector-db');

    const meta: any = {
      repoPath: slot,
      indexedAt: '',
      lastCommit: '',
      graphGeneration: { version: 1, id: generation, coveredContent: 'b'.repeat(64) },
      deferredVectorIdentity: identity,
      embeddingDeferred: true,
      embeddingJob: { identity: 'job1' },
    };
    await saveMeta(slot, meta);

    const completed: any = {
      ...meta,
      embeddingDeferred: false,
      deferredVectorIdentity: identity,
      embeddingJob: { identity: 'job1' },
      capabilities: { vectorSearch: { status: 'ok', indexKind: 'hnsw' } },
      vectorGeneration: {
        graphGeneration: generation,
        vectorIdentity: identity,
        artifactIdentity: artifact,
        identity: artifact,
        inputIdentity: 'e'.repeat(64),
        dimensions: 768,
        chunks: 3,
        nodes: 2,
        indexKind: 'hnsw',
        schema: 'vec-v1',
      },
    };

    const fakeLock = { release: vi.fn(), lockFree: false } as any;
    const result = await syncDeferredVectors(
      slot,
      meta,
      graphPath,
      fakeLock,
      async () => completed,
      { slotLock: 'retain' },
    );

    expect(result.embeddingDeferred).toBeUndefined();
    expect(result.vectorGeneration?.identity).toBe(artifact);
    expect(result.stats?.embeddings).toBe(3);
    const onDisk = await loadMeta(slot);
    expect(onDisk?.vectorGeneration?.identity).toBe(artifact);
    await fs.rm(slot, { recursive: true, force: true });
  });
});
