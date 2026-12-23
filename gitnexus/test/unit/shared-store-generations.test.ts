import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensurePrivateSharedGraph,
  featureKeyOf,
  leaveSharedStore,
  publishSharedGraph,
  seedSharedSlot,
} from '../../src/core/shared-store-analyze.js';
import { loadMeta, saveMeta } from '../../src/storage/repo-manager.js';
import {
  describeSharedGraph,
  reclaimSharedStore,
  writeSharedStorePointer,
} from '../../src/storage/shared-store-lifecycle.js';
import {
  readSharedStorePointer,
  resolveGraphPath,
  resolveGraphWritePath,
  sharedStoreLayout,
} from '../../src/storage/shared-store.js';
import type { RepoMeta } from '../../src/storage/repo-meta.js';
import { acquireIndexLock } from '../../src/storage/index-lock.js';
import {
  acquireAnalysisSlotLock,
  acquireBranchAdmissionLock,
  sharedMemberGatePath,
  sharedMemberRetirementLock,
} from '../../src/storage/analysis-slot-lock.js';

import { reclaimAnalysisArtifacts } from '../../src/storage/analysis-artifact-cleanup.js';
import { writeEmbeddingJobRecord } from '../../src/storage/embedding-job.js';
import { pinDeferredVector } from '../../src/storage/deferred-vector-readers.js';
import {
  captureDeferredSources,
  deferredSnapshotPath,
  deferredSnapshotSourcePath,
  removeIdleBranchDirectory,
} from '../../src/storage/deferred-embedding-snapshot.js';

it('resolves captured sources from either the online slot or the snapshot itself', () => {
  const slot = path.resolve('store/checkouts/owner');
  const generation = 'a'.repeat(32);
  const snapshot = deferredSnapshotPath(slot, generation);
  const source = path.join(snapshot, 'source');
  expect(deferredSnapshotSourcePath(slot, generation)).toBe(source);
  expect(deferredSnapshotSourcePath(snapshot, generation)).toBe(source);
});

it('reports named slot-local generations as private and commit graphs as shared', () => {
  const slot = path.resolve('store/checkouts/owner');
  expect(describeSharedGraph(path.join(slot, 'lbug'), slot)).toBe('private');
  expect(describeSharedGraph(path.join(slot, `lbug.generation.${'a'.repeat(32)}`), slot)).toBe(
    'private',
  );
  expect(describeSharedGraph(path.resolve('store/commits/commit-feature/lbug'), slot)).toBe(
    'shared',
  );
  expect(describeSharedGraph(path.resolve('store/checkouts/owner-other/lbug'), slot)).toBe(
    'shared',
  );
});

describe('shared-store logical generations', () => {
  let root: string;
  let repo: string;
  let head: string;
  let slot: string;
  let layout: ReturnType<typeof sharedStoreLayout>;
  const generation = `lbug.generation.${'a'.repeat(32)}`;
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
  const metadata = (extra: Partial<RepoMeta> = {}): RepoMeta => ({
    repoPath: repo,
    storagePath: slot,
    lastCommit: head,
    indexedAt: '2026-11-04T00:00:00Z',
    parseCacheIdentity: { base: 'fixture-parser' },
    ...extra,
  });
  const modern = (extra: Partial<RepoMeta> = {}): RepoMeta =>
    metadata({
      graphGeneration: { version: 1, id: 'a'.repeat(32), coveredContent: 'c'.repeat(64) },
      ...extra,
    });
  const requireMeta = async (directory: string): Promise<RepoMeta> => {
    const meta = await loadMeta(directory);
    if (!meta) throw new Error(`Missing fixture metadata: ${directory}`);
    return meta;
  };
  const vector = (): NonNullable<RepoMeta['vectorGeneration']> => ({
    version: 1,
    identity: 'b'.repeat(64),
    graphGeneration: 'a'.repeat(32),
    vectorIdentity: 'd'.repeat(64),
    inputIdentity: 'e'.repeat(64),
    dimensions: 4,
    nodes: 1,
    chunks: 1,
    indexKind: 'exact',
  });
  const vectorFile = (directory: string) =>
    path.join(directory, 'embeddings', 'b'.repeat(64), 'vectors');
  const writeVector = async (directory: string) => {
    const file = vectorFile(directory);
    await fs.mkdir(path.dirname(file), { recursive: true });
    // These fixtures test filesystem ownership; native seals are tested in
    // embedding-vector-store.test.ts and the published-job controller suite.
    await fs.writeFile(file, 'sealed vector filesystem fixture');
    return file;
  };

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'gn-shared-generations-')));
    vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
    repo = path.join(root, 'repo');
    await fs.mkdir(repo);
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-qm', 'fixture');
    head = git('rev-parse', 'HEAD');
    layout = sharedStoreLayout('fixture-0123456789ab', repo);
    slot = layout.checkoutSlot;
    await fs.mkdir(slot, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('requires an own indexed fingerprint when capturing deferred sources', async () => {
    const relative = 'constructor';
    const content = 'source fixture';
    const id = 'a'.repeat(32);
    await fs.writeFile(path.join(repo, relative), content);
    const files = new Set([relative]);
    await expect(
      captureDeferredSources(slot, id, metadata({ fileHashes: {} }), files),
    ).rejects.toThrow(`Missing indexed fingerprint: ${relative}`);
    await expect(fs.stat(deferredSnapshotPath(slot, id))).rejects.toMatchObject({ code: 'ENOENT' });
    const fingerprint = createHash('sha256').update(content).digest('hex');
    await captureDeferredSources(
      slot,
      id,
      metadata({ fileHashes: { [relative]: fingerprint } }),
      files,
    );
    expect(
      await fs.readFile(path.join(deferredSnapshotSourcePath(slot, id), relative), 'utf8'),
    ).toBe(content);
  });

  it('shares modern graph facts independently of logical IDs and separate vector work', () => {
    const a = modern({ stats: { embeddings: 0 } });
    const b = modern({
      graphGeneration: { version: 1, coveredContent: 'c'.repeat(64), id: 'f'.repeat(32) },
      embeddingDims: 4,
      vectorGeneration: vector(),
      embeddingJob: { version: 1, identity: '1'.repeat(64), graphGeneration: 'f'.repeat(32) },
      legacyVectorSource: '2'.repeat(64),
      stats: { embeddings: 1 },
    });
    expect(featureKeyOf(a)).toBe(featureKeyOf(b));
    expect(
      featureKeyOf({
        ...b,
        graphGeneration: { version: 1, id: 'f'.repeat(32), coveredContent: '9'.repeat(64) },
      }),
    ).not.toBe(featureKeyOf(a));
    expect(featureKeyOf({ ...b, schemaFingerprint: 'different graph schema' })).not.toBe(
      featureKeyOf(a),
    );
    expect(featureKeyOf(metadata({ stats: { embeddings: 0 } }))).not.toBe(
      featureKeyOf(metadata({ stats: { embeddings: 1 } })),
    );
  });

  it('publishes a completed vector pin without copying its contents', async () => {
    await fs.writeFile(path.join(slot, generation), 'completed graph');
    const original = await writeVector(slot);
    await saveMeta(
      slot,
      modern({ graphPath: generation, vectorGeneration: vector(), stats: { embeddings: 1 } }),
    );
    const copy = vi.spyOn(fs, 'copyFile');
    await publishSharedGraph(layout, repo, head, () => {});
    const committed = path.dirname(resolveGraphPath(slot));
    expect((await loadMeta(committed))?.vectorGeneration).toEqual(vector());
    expect((await fs.stat(vectorFile(committed))).ino).toBe((await fs.stat(original)).ino);
    expect(copy).not.toHaveBeenCalled();
  });

  it('keeps a deferred generation in the slot that owns the outstanding work', async () => {
    const graph = path.join(slot, generation);
    await fs.writeFile(graph, 'pending graph');
    await saveMeta(slot, modern({ graphPath: generation, embeddingDeferred: true }));
    await publishSharedGraph(layout, repo, head, () => {});
    expect(resolveGraphPath(slot)).toBe(graph);
  });

  it('keeps the private graph while historical vectors still belong to its migration', async () => {
    const graph = path.join(slot, generation);
    await fs.writeFile(graph, 'graph with preserved legacy vectors');
    const meta = modern({
      graphPath: generation,
      legacyVectorSource: 'e'.repeat(64),
      embeddingDims: 4,
      stats: { embeddings: 3 },
    });
    await saveMeta(slot, meta);
    await publishSharedGraph(layout, repo, head, () => {});
    expect(resolveGraphPath(slot)).toBe(graph);
    expect(await loadMeta(slot)).toMatchObject(meta);
    expect(await fs.readFile(graph, 'utf8')).toBe('graph with preserved legacy vectors');
  });

  function readyVectors(): RepoMeta {
    return modern({
      graphPath: generation,
      deferredVectorIdentity: 'c'.repeat(64),
      vectorGeneration: {
        version: 1,
        identity: 'b'.repeat(64),
        graphGeneration: 'a'.repeat(32),
        vectorIdentity: 'c'.repeat(64),
        inputIdentity: 'd'.repeat(64),
        dimensions: 4,
        nodes: 1,
        chunks: 1,
        indexKind: 'exact',
      },
    });
  }

  it.each(['flat', 'branch'])(
    'excludes readers during an explicit vector drop (%s)',
    async (kind) => {
      const dir = kind === 'flat' ? slot : path.join(slot, 'branches', 'feature');
      const meta = readyVectors();
      const payload = await writeVector(dir);
      await writeEmbeddingJobRecord(path.dirname(payload), 'job.json', {
        version: 1,
        identity: path.basename(path.dirname(payload)),
      });
      await saveMeta(dir, meta);
      const drop = () => reclaimAnalysisArtifacts(dir, meta, undefined, undefined, true);
      const held = await pinDeferredVector(dir, meta, async () => {});
      expect(held).toBeDefined();
      try {
        await expect(drop()).rejects.toThrow(/readers are still active/);
        expect(await fs.readFile(payload, 'utf8')).toBe('sealed vector filesystem fixture');
      } finally {
        await held?.();
      }
      await fs.rmdir(path.join(dir, 'embedding-readers'));
      const open = vi.fn(async () => {});
      const remove = fs.rm.bind(fs);
      vi.spyOn(fs, 'rm').mockImplementation(async (file, opts) => {
        if (file === payload) {
          const reader = await pinDeferredVector(dir, meta, open);
          await reader?.();
        }
        return remove(file, opts);
      });
      await drop();
      expect(open).not.toHaveBeenCalled();
      await expect(fs.stat(payload)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it('preserves the deferred snapshot when an explicit drop refuses active readers', async () => {
    const ready = readyVectors();
    await saveMeta(slot, ready);
    const held = await pinDeferredVector(slot, ready, async () => {});
    expect(held).toBeDefined();
    try {
      const pending: RepoMeta = { ...ready, embeddingDeferred: true };
      await saveMeta(slot, pending);
      const id = pending.graphGeneration!.id;
      const snapshot = deferredSnapshotPath(slot, id);
      await fs.mkdir(snapshot);
      await writeEmbeddingJobRecord(snapshot, 'snapshot.json', {
        version: 1,
        generation: id,
        stagingId: id,
      });
      await expect(
        reclaimAnalysisArtifacts(slot, pending, undefined, undefined, true),
      ).rejects.toThrow(/readers are still active/);
      expect((await fs.stat(snapshot)).isDirectory()).toBe(true);
      expect((await loadMeta(slot))?.embeddingDeferred).toBe(true);
    } finally {
      await held?.();
    }
  });

  it('refuses explicit vector drop before deleting snapshots if a deferred worker is active', async () => {
    const pending: RepoMeta = { ...readyVectors(), embeddingDeferred: true };
    await saveMeta(slot, pending);
    const idleId = '0'.repeat(32);
    const activeId = pending.graphGeneration!.id;
    const idle = deferredSnapshotPath(slot, idleId);
    const active = deferredSnapshotPath(slot, activeId);
    for (const [id, snapshot] of [
      [idleId, idle],
      [activeId, active],
    ]) {
      await fs.mkdir(snapshot);
      await writeEmbeddingJobRecord(snapshot, 'snapshot.json', {
        version: 1,
        generation: id,
        stagingId: id,
      });
      await fs.writeFile(path.join(snapshot, 'paid-vectors-fixture'), 'retained work');
    }
    const lease = await acquireIndexLock(active, { sweep: false });
    try {
      await expect(
        reclaimAnalysisArtifacts(slot, pending, undefined, undefined, true),
      ).rejects.toThrow(/worker.*active|snapshot.*in use/i);
      for (const snapshot of [idle, active])
        expect(await fs.readFile(path.join(snapshot, 'paid-vectors-fixture'), 'utf8')).toBe(
          'retained work',
        );
    } finally {
      lease.release();
    }
    await reclaimAnalysisArtifacts(slot, pending, undefined, undefined, true);
    for (const snapshot of [idle, active])
      await expect(fs.stat(snapshot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not report a successful explicit drop for an unverified snapshot owner', async () => {
    const pending: RepoMeta = { ...readyVectors(), embeddingDeferred: true };
    await saveMeta(slot, pending);
    const snapshot = deferredSnapshotPath(slot, pending.graphGeneration!.id);
    await fs.mkdir(snapshot);
    await fs.writeFile(path.join(snapshot, 'snapshot.json'), 'invalid receipt');
    await expect(
      reclaimAnalysisArtifacts(slot, pending, undefined, undefined, true),
    ).rejects.toThrow();
    expect((await fs.stat(snapshot)).isDirectory()).toBe(true);
  });

  it('keeps a retired branch absent while probing a previously listed pin', async () => {
    const branch = path.join(slot, 'branches', 'retired');
    const dir = path.join(branch, 'embedding-readers');
    await fs.mkdir(dir, { recursive: true });
    const pin = `shared-${'b'.repeat(64)}-${'a'.repeat(36)}`;
    await fs.writeFile(path.join(dir, pin), '');
    const locks = await import('../../src/storage/file-lock.js');
    const acquire = locks.acquireFileLock;
    vi.spyOn(locks, 'acquireFileLock').mockImplementationOnce(async (file, options) => {
      expect(path.basename(file)).toBe(pin);
      await fs.rm(branch, { recursive: true });
      return acquire(file, options);
    });
    const { activeDeferredReaders } = await import('../../src/storage/deferred-vector-readers.js');
    await expect(activeDeferredReaders(branch)).resolves.toEqual([]);
    await expect(fs.stat(branch)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('retains the branch when final path validation disagrees after reader inspection', async () => {
    const branch = path.join(slot, 'branches', 'feature');
    await fs.mkdir(branch, { recursive: true });
    const readers = await import('../../src/storage/deferred-vector-readers.js');
    vi.spyOn(readers, 'activeDeferredReaders').mockImplementationOnce(async () => {
      vi.spyOn(fs, 'realpath').mockResolvedValueOnce(path.join(root, 'different-directory'));
      return [];
    });
    await expect(removeIdleBranchDirectory(branch)).rejects.toThrow(/directory changed/i);
    expect((await fs.stat(branch)).isDirectory()).toBe(true);
  });

  it('declines a new reader after branch cleanup finishes scanning pins', async () => {
    const branch = path.join(slot, 'branches', 'feature');
    await fs.mkdir(branch, { recursive: true });
    const meta = readyVectors();
    await saveMeta(branch, meta);
    const held = await pinDeferredVector(branch, meta, async () => {});
    expect(held).toBeDefined();
    try {
      await expect(removeIdleBranchDirectory(branch)).rejects.toThrow(/in use/i);
    } finally {
      await held?.();
    }
    const open = vi.fn(async () => {});
    const rm = fs.rm.bind(fs);
    const spy = vi.spyOn(fs, 'rm').mockImplementation(async (target, opts) => {
      if (target === branch) {
        const release = await pinDeferredVector(branch, meta, open);
        await release?.();
      }
      return rm(target, opts);
    });
    try {
      await removeIdleBranchDirectory(branch);
      expect(open).not.toHaveBeenCalled();
      await expect(fs.stat(branch)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      spy.mockRestore();
    }
  });

  it('does not recreate a branch that disappears before its cleanup obtains admission', async () => {
    vi.stubEnv('GITNEXUS_INDEX_LOCK_BACKEND', 'file');
    const branch = path.join(slot, 'branches', 'disappearing');
    await fs.mkdir(branch, { recursive: true });
    const admission = await import('../../src/storage/analysis-slot-lock.js');
    const acquire = admission.acquireBranchAdmissionLock;
    vi.spyOn(admission, 'acquireBranchAdmissionLock').mockImplementationOnce(async (...args) => {
      await fs.rm(branch, { recursive: true });
      return acquire(...args);
    });
    await removeIdleBranchDirectory(branch);
    await expect(fs.stat(branch)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps the branch while an existing writer owns its workload lock', async () => {
    vi.stubEnv('GITNEXUS_INDEX_LOCK_BACKEND', 'file');
    const branch = path.join(slot, 'branches', 'busy');
    const writer = await acquireAnalysisSlotLock(branch, { sweep: false });
    try {
      await expect(removeIdleBranchDirectory(branch)).rejects.toThrow(/timed out/i);
      expect((await fs.stat(branch)).isDirectory()).toBe(true);
    } finally {
      writer.release();
    }
    await removeIdleBranchDirectory(branch);
    await expect(fs.stat(branch)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['local', 'shared'])(
    'blocks a new %s branch writer after its previous slot has been removed',
    async (kind) => {
      vi.stubEnv('GITNEXUS_INDEX_LOCK_BACKEND', 'file');
      const member = kind === 'shared' ? slot : path.join(root, 'local-slot');
      const branch = path.join(member, 'branches', 'feature');
      await fs.mkdir(branch, { recursive: true });
      const remove = fs.rm.bind(fs);
      let admission: string | undefined;
      const spy = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
        await remove(target, options);
        if (String(target) !== branch) return;
        // The old file lock has been unlinked by the recursive rm, but cleanup
        // has not yet returned. A second process must not recreate the slot.
        const moduleUrl = new URL('../../src/storage/analysis-slot-lock.ts', import.meta.url).href;
        const { stdout } = await promisify(execFile)(process.execPath, [
          '--import',
          'tsx',
          '--input-type=module',
          '--eval',
          `import { acquireAnalysisSlotLock } from ${JSON.stringify(moduleUrl)};
           const lock = await acquireAnalysisSlotLock(${JSON.stringify(branch)}, { timeoutMs: 1, sweep: false }).catch(() => null);
           console.log(lock ? 'admitted' : 'blocked');
           lock?.release();`,
        ]);
        admission = stdout.trim();
      });
      try {
        await removeIdleBranchDirectory(branch);
        expect(admission).toBe('blocked');
        await expect(fs.stat(branch)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        spy.mockRestore();
      }
      const next = await acquireAnalysisSlotLock(branch, { timeoutMs: 1000, sweep: false });
      next.release();
    },
  );

  it('declines a previously selected vector after the live graph records a node-limit skip', async () => {
    const meta = readyVectors();
    await saveMeta(slot, {
      ...meta,
      embeddingSkipped: { reason: 'node-limit', nodeCount: 42, nodeLimit: 1 },
    });
    const open = vi.fn(async () => {});
    await expect(pinDeferredVector(slot, meta, open)).resolves.toBeUndefined();
    expect(open).not.toHaveBeenCalled();
  });

  it('declines a previously selected vector when the live graph write has collapsed', async () => {
    const meta = readyVectors();
    await saveMeta(slot, {
      ...meta,
      graphWriteCollapsed: { expected: 100, persisted: 1 },
    });
    const open = vi.fn(async () => {});
    await expect(pinDeferredVector(slot, meta, open)).resolves.toBeUndefined();
    expect(open).not.toHaveBeenCalled();
  });

  it('rechecks the artifact on a read-only mount when the graph stays the same', async () => {
    const meta = readyVectors();
    await saveMeta(slot, meta);
    const mkdir = fs.mkdir.bind(fs);
    const spy = vi.spyOn(fs, 'mkdir').mockImplementation(async (target, opts) => {
      if (target === path.join(slot, 'embedding-readers'))
        throw Object.assign(new Error('read only'), { code: 'EROFS' });
      return mkdir(target, opts);
    });
    const missing = Object.assign(new Error('retired vector file'), { code: 'ENOENT' });
    try {
      await expect(
        pinDeferredVector(slot, meta, async () => {
          throw missing;
        }),
      ).rejects.toBe(missing);
      const replaceArtifact = () =>
        saveMeta(slot, {
          ...meta,
          vectorGeneration: { ...meta.vectorGeneration!, artifactIdentity: 'e'.repeat(64) },
        });
      const stable = await pinDeferredVector(slot, meta, async () => {});
      expect(stable).toBeDefined();
      await stable?.();
      await expect(pinDeferredVector(slot, meta, replaceArtifact)).resolves.toBeUndefined();
      await saveMeta(slot, meta);
      await expect(
        pinDeferredVector(slot, meta, async () => {
          await replaceArtifact();
          throw missing;
        }),
      ).resolves.toBeUndefined();
      await saveMeta(slot, meta);
      await expect(
        pinDeferredVector(slot, meta, async () => {
          await saveMeta(slot, { ...meta, graphWriteCollapsed: { expected: 100, persisted: 1 } });
        }),
      ).resolves.toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('finishes the orphan scan when a listed branch disappears during inspection', async () => {
    await saveMeta(slot, metadata({ repoPath: path.join(root, 'removed-checkout') }));
    const branch = path.join(slot, 'branches', 'feature');
    await fs.mkdir(branch, { recursive: true });
    const workers = await import('../../src/storage/deferred-embedding-snapshot.js');
    const inspect = workers.hasActiveDeferredWorker;
    const spy = vi
      .spyOn(workers, 'hasActiveDeferredWorker')
      .mockImplementation(async (directory) => {
        if (directory === branch) await fs.rm(branch, { recursive: true });
        return inspect(directory);
      });
    try {
      expect((await reclaimSharedStore(layout.root, { gc: true })).droppedMembers).toEqual([slot]);
      expect(spy).toHaveBeenCalledWith(branch);
    } finally {
      spy.mockRestore();
    }
  });

  it.each(['before', 'after'])(
    'skips an orphan member that disappears %s the worker probe during the retained-work scan',
    async (timing) => {
      await saveMeta(slot, metadata({ repoPath: path.join(root, 'removed-checkout') }));
      const workers = await import('../../src/storage/deferred-embedding-snapshot.js');
      const inspect = workers.hasActiveDeferredWorker;
      const spy = vi
        .spyOn(workers, 'hasActiveDeferredWorker')
        .mockImplementation(async (directory) => {
          if (directory === slot && timing === 'before') await fs.rm(slot, { recursive: true });
          const active = await inspect(directory);
          if (directory === slot && timing === 'after') await fs.rm(slot, { recursive: true });
          return active;
        });
      const locks = await import('../../src/storage/index-lock.js');
      const lockSpy = vi.spyOn(locks, 'acquireIndexLock');
      try {
        const result = await reclaimSharedStore(layout.root, { gc: true });
        expect(result.droppedMembers).toEqual([]);
        expect(result.storeRemoved).toBe(true);
        expect(spy).toHaveBeenCalledWith(slot);
        expect(lockSpy).not.toHaveBeenCalledWith(slot, expect.anything());
        await expect(fs.stat(slot)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        lockSpy.mockRestore();
        spy.mockRestore();
      }
    },
  );

  it('does not recreate an orphan member that disappears before acquiring its gate', async () => {
    await saveMeta(slot, metadata({ repoPath: path.join(root, 'removed-checkout') }));
    const locks = await import('../../src/storage/index-lock.js');
    const acquire = locks.acquireIndexLock;
    const gate = sharedMemberGatePath(layout.root, slot);
    const spy = vi
      .spyOn(locks, 'acquireIndexLock')
      .mockImplementation(async (directory, options) => {
        if (directory === gate) await fs.rm(slot, { recursive: true });
        return acquire(directory, options);
      });
    try {
      const result = await reclaimSharedStore(layout.root, { gc: true });
      expect(result.droppedMembers).toEqual([]);
      expect(result.storeRemoved).toBe(true);
      expect(spy).toHaveBeenCalledWith(gate, expect.anything());
      expect(spy).not.toHaveBeenCalledWith(slot, expect.anything());
      await expect(fs.stat(slot)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      spy.mockRestore();
    }
  });

  it.each(['flat', 'branch'])(
    'aborts collection if retained-work evidence is missing inside a still-present %s',
    async (kind) => {
      await saveMeta(slot, metadata({ repoPath: path.join(root, 'removed-checkout') }));
      const target = kind === 'flat' ? slot : path.join(slot, 'branches', 'feature');
      await fs.mkdir(target, { recursive: true });
      const workers = await import('../../src/storage/deferred-embedding-snapshot.js');
      const inspect = workers.hasActiveDeferredWorker;
      const missing = Object.assign(new Error('missing snapshot entry'), { code: 'ENOENT' });
      const spy = vi
        .spyOn(workers, 'hasActiveDeferredWorker')
        .mockImplementation(async (directory) => {
          if (directory === target) throw missing;
          return inspect(directory);
        });
      try {
        await expect(reclaimSharedStore(layout.root, { gc: true })).rejects.toBe(missing);
        expect((await fs.stat(slot)).isDirectory()).toBe(true);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it.each(['flat', 'branch'])(
    'preserves a leased %s snapshot and the checkout pointer until --no-share can retry',
    async (kind) => {
      const directory = kind === 'flat' ? slot : path.join(slot, 'branches', 'feature');
      const snapshot = deferredSnapshotPath(directory, 'a'.repeat(32));
      await fs.mkdir(snapshot, { recursive: true });
      await fs.writeFile(path.join(snapshot, 'work'), 'in progress');
      await saveMeta(slot, metadata());
      await writeSharedStorePointer(repo, layout);
      const leave = () => leaveSharedStore(repo, slot, path.join(repo, '.gitnexus'), () => {});
      // A provider request retains the snapshot lease after releasing the online lock.
      const lease = await acquireIndexLock(snapshot, { sweep: false });
      try {
        await expect(leave()).rejects.toThrow(/worker is still active/);
        expect(await fs.readFile(path.join(snapshot, 'work'), 'utf8')).toBe('in progress');
        expect(readSharedStorePointer(repo)).toBe(slot);
      } finally {
        lease.release();
      }
      await leave();
      await expect(fs.stat(slot)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(readSharedStorePointer(repo)).toBeNull();
    },
  );

  it.each(['cleanup', 'writer'])('prevents --no-share racing a branch %s', async (kind) => {
    vi.stubEnv('GITNEXUS_INDEX_LOCK_BACKEND', 'file');
    const branch = path.join(slot, 'branches', 'feature');
    await fs.mkdir(branch, { recursive: true });
    const lock =
      kind === 'cleanup'
        ? await acquireBranchAdmissionLock(branch)
        : await acquireAnalysisSlotLock(branch, { sweep: false });
    try {
      await expect(
        leaveSharedStore(repo, slot, path.join(repo, '.gitnexus'), () => {}),
      ).rejects.toThrow(/timed out/i);
      expect((await fs.stat(branch)).isDirectory()).toBe(true);
    } finally {
      lock.release();
    }
  });

  it('refuses --no-share when a branch is a symlink', async () => {
    await fs.mkdir(path.join(slot, 'branches'));
    await fs.symlink(repo, path.join(slot, 'branches', 'feature'), 'junction');
    await expect(
      leaveSharedStore(repo, slot, path.join(repo, '.gitnexus'), () => {}),
    ).rejects.toThrow(/symlinked branch/);
    expect((await fs.stat(slot)).isDirectory()).toBe(true);
  });

  it('protects active branch readers and blocks new admissions during --no-share', async () => {
    vi.stubEnv('GITNEXUS_INDEX_LOCK_BACKEND', 'file');
    const branch = path.join(slot, 'branches', 'feature');
    const meta = readyVectors();
    await fs.mkdir(branch, { recursive: true });
    await saveMeta(branch, meta);
    const leave = () => leaveSharedStore(repo, slot, path.join(repo, '.gitnexus'), () => {});
    const release = await pinDeferredVector(branch, meta, async () => {});
    expect(release).toBeDefined();
    try {
      await expect(leave()).rejects.toThrow(/readers are still active/);
    } finally {
      await release?.();
    }
    const rm = fs.rm.bind(fs);
    const open = vi.fn(async () => {});
    let checked = false;
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (target === slot) {
        const reader = await pinDeferredVector(branch, meta, open);
        await reader?.();
      }
      await rm(target, options);
      if (target === slot) {
        checked = true;
        const writer = await acquireAnalysisSlotLock(branch, { timeoutMs: 1 }).catch(() => null);
        writer?.release();
        expect(writer).toBeNull();
      }
    });
    await leave();
    expect(checked).toBe(true);
    expect(open).not.toHaveBeenCalled();
  });

  it.each(['GC preview', 'failed removal'])(
    'reopens reader and writer admission before scanning graphs only for a preview (%s)',
    async (mode) => {
      const dryRun = mode === 'GC preview';
      const meta = { ...readyVectors(), repoPath: path.join(root, 'removed-checkout') };
      await saveMeta(slot, meta);
      const rm = fs.rm.bind(fs);
      vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
        if (target === slot) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return rm(target, options);
      });
      const readdir = fs.readdir.bind(fs);
      const open = vi.fn(async () => {});
      let writerAdmitted: boolean | undefined;
      vi.spyOn(fs, 'readdir').mockImplementation(async (directory, options) => {
        if (directory === layout.commitsDir) {
          const reader = await pinDeferredVector(slot, meta, open);
          await reader?.();
          const writer = await acquireAnalysisSlotLock(slot, { timeoutMs: 1, sweep: false }).catch(
            () => null,
          );
          writerAdmitted = Boolean(writer);
          writer?.release();
        }
        return readdir(directory, options);
      });
      const result = await reclaimSharedStore(layout.root, { gc: true, dryRun });
      expect(result.droppedMembers).toEqual(dryRun ? [slot] : []);
      expect(result.keptMembers).toEqual(dryRun ? [] : [slot]);
      expect(open).toHaveBeenCalledTimes(dryRun ? 1 : 0);
      expect(writerAdmitted).toBe(dryRun);
      expect((await fs.stat(slot)).isDirectory()).toBe(true);
      await expect(fs.stat(sharedMemberRetirementLock(layout.root, slot))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );

  it.each(['flat', 'branch'])(
    'keeps deferred reader admission closed during orphan member retirement (%s)',
    async (kind) => {
      const directory = kind === 'flat' ? slot : path.join(slot, 'branches', 'feature');
      await fs.mkdir(directory, { recursive: true });
      const meta = { ...readyVectors(), repoPath: path.join(root, 'removed-checkout') };
      await saveMeta(slot, kind === 'flat' ? meta : metadata({ repoPath: meta.repoPath }));
      if (kind === 'branch') await saveMeta(directory, meta);

      const open = vi.fn(async () => {});
      const release = await pinDeferredVector(directory, meta, open);
      expect(release).toBeDefined();
      try {
        expect((await reclaimSharedStore(layout.root, { gc: true })).droppedMembers).toEqual([]);
      } finally {
        await release?.();
      }
      open.mockClear();

      const rm = fs.rm.bind(fs);
      let checked = false;
      const retirement = sharedMemberRetirementLock(layout.root, slot);
      const spy = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
        if (target === slot) {
          checked = true;
          const reader = await pinDeferredVector(directory, meta, open);
          await reader?.();
        }
        await rm(target, options);
        if (target === slot || target === layout.root)
          expect((await fs.stat(retirement)).isFile()).toBe(true);
      });
      try {
        expect((await reclaimSharedStore(layout.root, { gc: true })).droppedMembers).toEqual([
          slot,
        ]);
        expect(checked).toBe(true);
        expect(open).not.toHaveBeenCalled();
        await expect(fs.stat(retirement)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        spy.mockRestore();
      }
    },
  );

  it('does not recreate a member retired after reader admission but before pin creation', async () => {
    const meta = { ...readyVectors(), repoPath: path.join(root, 'removed-checkout') };
    await saveMeta(slot, meta);
    const open = vi.fn(async () => {});
    const mkdir = fs.mkdir.bind(fs);
    const spy = vi.spyOn(fs, 'mkdir').mockImplementation(async (directory, options) => {
      if (directory === path.join(slot, 'embedding-readers')) {
        const collected = await reclaimSharedStore(layout.root, { gc: true });
        expect(collected.droppedMembers).toEqual([slot]);
        expect(collected.storeRemoved).toBe(true);
      }
      return mkdir(directory, options);
    });
    try {
      await expect(pinDeferredVector(slot, meta, open)).resolves.toBeUndefined();
      expect(open).not.toHaveBeenCalled();
      expect(spy).toHaveBeenCalledWith(path.join(slot, 'embedding-readers'), {
        mode: 0o700,
        recursive: false,
      });
      await expect(fs.stat(slot)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      spy.mockRestore();
    }
  });

  it('retires an orphan even when the member index lock has no filesystem directory', async () => {
    await saveMeta(slot, metadata({ repoPath: path.join(root, 'removed-checkout') }));
    const locks = await import('../../src/storage/index-lock.js');
    const acquire = locks.acquireIndexLock;
    const gate = sharedMemberGatePath(layout.root, slot);
    await expect(fs.stat(gate)).rejects.toMatchObject({ code: 'ENOENT' });
    const spy = vi
      .spyOn(locks, 'acquireIndexLock')
      .mockImplementation((directory, options) =>
        acquire(directory === gate ? path.join(root, 'socket-lock-fixture') : directory, options),
      );
    try {
      const result = await reclaimSharedStore(layout.root, { gc: true });
      expect(result.droppedMembers).toEqual([slot]);
      expect((await fs.stat(gate)).isDirectory()).toBe(true);
      await expect(fs.stat(sharedMemberRetirementLock(layout.root, slot))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('does not collect an orphan member while a branch writer owns its lock', async () => {
    await saveMeta(slot, metadata({ repoPath: path.join(root, 'removed-checkout') }));
    const branch = path.join(slot, 'branches', 'feature');
    await fs.mkdir(branch, { recursive: true });
    const lock = await acquireIndexLock(branch, { sweep: false });
    try {
      expect((await reclaimSharedStore(layout.root, { gc: true })).droppedMembers).toEqual([]);
      expect((await fs.stat(branch)).isDirectory()).toBe(true);
    } finally {
      lock.release();
    }
    expect((await reclaimSharedStore(layout.root, { gc: true })).droppedMembers).toEqual([slot]);
  });

  it('defers orphan GC while branch cleanup is about to acquire its workload lock', async () => {
    vi.stubEnv('GITNEXUS_INDEX_LOCK_BACKEND', 'file');
    await saveMeta(slot, metadata({ repoPath: path.join(root, 'removed-checkout') }));
    const branch = path.join(slot, 'branches', 'feature');
    await fs.mkdir(branch, { recursive: true });
    const locks = await import('../../src/storage/index-lock.js');
    const acquire = locks.acquireIndexLock;
    let droppedDuringCleanup: string[] | undefined;
    let ranGc = false;
    const spy = vi
      .spyOn(locks, 'acquireIndexLock')
      .mockImplementation(async (directory, options) => {
        if (directory === branch && !ranGc) {
          // The cleaner has revalidated the branch but has not yet opened its
          // file-backed workload lock. Run GC at exactly that boundary.
          ranGc = true;
          droppedDuringCleanup = (await reclaimSharedStore(layout.root, { gc: true }))
            .droppedMembers;
        }
        return acquire(directory, options);
      });
    try {
      await removeIdleBranchDirectory(branch);
      expect(droppedDuringCleanup).toEqual([]);
      await expect(fs.lstat(branch)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      spy.mockRestore();
    }
    const collected = await reclaimSharedStore(layout.root, { gc: true });
    expect(collected.droppedMembers).toEqual([slot]);
    expect(collected.storeRemoved).toBe(true);
  });

  it('admits new branch writers under the member gate, then releases it for sibling work', async () => {
    const gate = await acquireIndexLock(slot, { sweep: false });
    const branch = path.join(slot, 'branches', 'new-branch');
    try {
      await expect(
        acquireAnalysisSlotLock(branch, { timeoutMs: 1, sweep: false }),
      ).rejects.toThrow();
    } finally {
      gate.release();
    }
    const writer = await acquireAnalysisSlotLock(branch, { timeoutMs: 1000, sweep: false });
    try {
      const rootWriter = await acquireIndexLock(slot, { timeoutMs: 1000, sweep: false });
      rootWriter.release();
      await expect(acquireIndexLock(branch, { timeoutMs: 1, sweep: false })).rejects.toThrow();
    } finally {
      writer.release();
    }
  });

  it('uses the same file-backed admission gate through a storage-home alias', async () => {
    vi.stubEnv('GITNEXUS_INDEX_LOCK_BACKEND', 'file');
    const alias = path.join(root, 'home-alias');
    await fs.symlink(path.join(root, 'home'), alias, 'junction');
    const gate = await acquireIndexLock(sharedMemberGatePath(layout.root, slot), { sweep: false });
    try {
      vi.stubEnv('GITNEXUS_HOME', alias);
      const branch = path.join(
        alias,
        'stores',
        path.basename(layout.root),
        'checkouts',
        path.basename(slot),
        'branches',
        'aliased',
      );
      const writer = await acquireAnalysisSlotLock(branch, { timeoutMs: 1, sweep: false }).catch(
        () => null,
      );
      writer?.release();
      expect(writer).toBeNull();
    } finally {
      gate.release();
    }
  });

  it.each([
    { stage: 'member', kind: 'flat' },
    { stage: 'graph', kind: 'flat' },
    { stage: 'store', kind: 'flat' },
    { stage: 'member', kind: 'branch' },
    { stage: 'graph', kind: 'branch' },
    { stage: 'store', kind: 'branch' },
  ])('keeps $kind admission closed throughout orphan $stage deletion', async ({ stage, kind }) => {
    vi.stubEnv('GITNEXUS_INDEX_LOCK_BACKEND', 'file');
    await saveMeta(slot, metadata({ repoPath: path.join(root, 'removed-checkout') }));
    const commit = path.join(layout.commitsDir, 'unreferenced');
    await fs.mkdir(commit, { recursive: true });
    await fs.writeFile(path.join(commit, 'lbug'), 'old graph');
    const branch = kind === 'flat' ? slot : path.join(slot, 'branches', 'new-branch');
    const remove = fs.rm.bind(fs);
    let checked = false;
    let admission: string | undefined;
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      await remove(target, options);
      const deleting = stage === 'member' ? slot : stage === 'graph' ? commit : layout.root;
      if (String(target) !== deleting) return;
      checked = true;
      // A second process must consult the lock on disk, not this process's
      // in-memory lock queue, after GC has removed the old member directory.
      const moduleUrl = new URL('../../src/storage/analysis-slot-lock.ts', import.meta.url).href;
      const { stdout } = await promisify(execFile)(process.execPath, [
        '--import',
        'tsx',
        '--input-type=module',
        '--eval',
        `import { acquireAnalysisSlotLock } from ${JSON.stringify(moduleUrl)};
         const lock = await acquireAnalysisSlotLock(${JSON.stringify(branch)}, { timeoutMs: 1, sweep: false }).catch(() => null);
         console.log(lock ? 'admitted' : 'blocked');
         lock?.release();`,
      ]);
      admission = stdout.trim();
    });
    const result = await reclaimSharedStore(layout.root, { gc: true });
    expect(checked).toBe(true);
    expect(admission).toBe('blocked');
    expect(result.droppedMembers).toEqual([slot]);
    expect(result.storeRemoved).toBe(true);
    const writer = await acquireAnalysisSlotLock(branch, { timeoutMs: 1000, sweep: false });
    writer.release();
  });

  it.each(['e'.repeat(64), null])(
    'retains an orphan with historical vector evidence: %s',
    async (source) => {
      await saveMeta(
        slot,
        metadata({
          repoPath: path.join(root, 'removed-checkout'),
          legacyVectorSource: source as unknown as string,
        }),
      );
      expect((await reclaimSharedStore(layout.root, { gc: true })).droppedMembers).toEqual([]);
      expect(await loadMeta(slot)).toHaveProperty('legacyVectorSource', source);
    },
  );

  it('seeds independent completed vector pins that survive collection of their source', async () => {
    await fs.writeFile(path.join(slot, generation), 'completed graph');
    const original = await writeVector(slot);
    const inode = (await fs.stat(original)).ino;
    await saveMeta(
      slot,
      modern({ graphPath: generation, vectorGeneration: vector(), stats: { embeddings: 1 } }),
    );
    await publishSharedGraph(layout, repo, head, () => {});
    const sibling = path.join(root, 'sibling');
    git('worktree', 'add', '-q', '-b', 'sibling', sibling);
    const next = sharedStoreLayout(path.basename(layout.root), sibling);
    await seedSharedSlot(next, sibling, () => {});
    expect((await fs.stat(vectorFile(next.checkoutSlot))).ino).toBe(inode);
    const seeded = await requireMeta(next.checkoutSlot);
    expect(seeded?.vectorGeneration).toEqual(vector());
    await fs.writeFile(path.join(next.checkoutSlot, generation), 'equivalent private graph');
    await saveMeta(next.checkoutSlot, { ...seeded, graphPath: generation });
    await fs.rm(slot, { recursive: true, force: true });
    expect((await reclaimSharedStore(layout.root)).removed).toHaveLength(1);
    expect(await fs.readFile(vectorFile(next.checkoutSlot), 'utf8')).toBe(
      'sealed vector filesystem fixture',
    );
  });

  it('keeps pending job ownership in its checkout when publishing graph facts', async () => {
    const job = { version: 1 as const, identity: 'b'.repeat(64), graphGeneration: 'a'.repeat(32) };
    await fs.writeFile(path.join(slot, generation), 'ready graph');
    await saveMeta(slot, modern({ graphPath: generation, embeddingJob: job }));
    await publishSharedGraph(layout, repo, head, () => {});
    expect((await loadMeta(slot))?.embeddingJob).toEqual(job);
    const committed = await loadMeta(path.dirname(resolveGraphPath(slot)));
    expect(committed?.graphGeneration).toEqual(modern().graphGeneration);
    expect(committed?.embeddingJob).toBeUndefined();
    expect(committed?.legacyVectorSource).toBeUndefined();
  });

  it('adds completed vectors to an already published graph without replacing that graph', async () => {
    await fs.writeFile(path.join(slot, generation), 'ready graph');
    const receipt = { version: 1 as const, compactBytes: 11, incrementalWrites: 15 };
    await saveMeta(slot, modern({ graphPath: generation, graphCompaction: receipt }));
    await publishSharedGraph(layout, repo, head, () => {});
    const graph = resolveGraphPath(slot);
    const graphInode = (await fs.stat(graph)).ino;
    const original = await writeVector(slot);
    const before = await requireMeta(slot);
    await fs.writeFile(path.join(slot, generation), 'fresh private graph');
    await saveMeta(slot, {
      ...before,
      graphPath: generation,
      graphCompaction: { version: 1, compactBytes: 19, incrementalWrites: 0 },
      vectorGeneration: vector(),
      stats: { embeddings: 1 },
    });
    await publishSharedGraph(layout, repo, head, () => {});
    expect(resolveGraphPath(slot)).toBe(graph);
    expect((await fs.stat(graph)).ino).toBe(graphInode);
    expect((await loadMeta(path.dirname(graph)))?.vectorGeneration).toEqual(vector());
    expect((await loadMeta(path.dirname(graph)))?.graphCompaction).toEqual(receipt);
    expect((await loadMeta(slot))?.graphCompaction).toEqual(receipt);
    expect((await fs.stat(vectorFile(path.dirname(graph)))).ino).toBe(
      (await fs.stat(original)).ino,
    );
  });

  it('adopts a completed local generation with its vectors while retaining the source', async () => {
    const source = path.join(repo, '.gitnexus');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, generation), 'local generation');
    const original = await writeVector(source);
    await saveMeta(
      source,
      modern({
        storagePath: source,
        graphPath: generation,
        vectorGeneration: vector(),
        stats: { embeddings: 1 },
      }),
    );
    await seedSharedSlot(layout, repo, () => {});
    expect(await fs.readFile(resolveGraphPath(slot), 'utf8')).toBe('local generation');
    expect((await loadMeta(slot))?.vectorGeneration).toEqual(vector());
    expect((await fs.stat(vectorFile(slot))).ino).toBe((await fs.stat(original)).ino);
    expect(await fs.readFile(path.join(source, generation), 'utf8')).toBe('local generation');
  });

  it('retains historical coverage and the exact-scan limit in shared metadata', async () => {
    await fs.writeFile(path.join(slot, generation), 'ready graph');
    await writeVector(slot);
    const completed = {
      ...vector(),
      graphGeneration: 'f'.repeat(32),
      preservedForGraph: 'a'.repeat(32),
      chunks: 5,
    };
    const meta = modern({
      graphPath: generation,
      vectorGeneration: completed,
      capabilities: {
        graph: { provider: 'ladybugdb', status: 'available' },
        fts: { provider: 'ladybugdb', status: 'available' },
        vectorSearch: { provider: 'exact-scan', status: 'exact-scan', exactScanLimit: 2 },
      },
    });
    await saveMeta(slot, meta);
    await publishSharedGraph(layout, repo, head, () => {});
    const published = await requireMeta(path.dirname(resolveGraphPath(slot)));
    expect(published.vectorGeneration).toEqual(completed);
    expect(published.capabilities?.vectorSearch).toMatchObject({
      status: 'unavailable',
      reason: 'vector-index-pending',
      coverage: 'preserved',
      sourceGraphGeneration: 'f'.repeat(32),
      exactScanLimit: 2,
    });
    expect(featureKeyOf(published)).toBe(featureKeyOf(meta));
  });

  it('keeps a modern private graph when an existing shared graph has no metadata', async () => {
    const meta = modern({ graphPath: generation });
    const target = path.join(layout.commitsDir, `${head}-${featureKeyOf(meta)}`);
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, 'lbug'), 'unverified shared graph');
    await fs.writeFile(path.join(slot, generation), 'verified private graph');
    await saveMeta(slot, meta);
    await publishSharedGraph(layout, repo, head, () => {});
    expect(resolveGraphPath(slot)).toBe(path.join(slot, generation));
    expect(await fs.readFile(resolveGraphPath(slot), 'utf8')).toBe('verified private graph');
  });

  it('keeps a legacy checkpoint with its owner when seeding a sibling', async () => {
    const source = path.join(repo, '.gitnexus');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'lbug'), 'legacy graph');
    const checkpoint = {
      at: '2026-11-07T00:00:00Z',
      nodesProcessed: 1,
      totalNodes: 2,
      chunksProcessed: 1,
      model: 'fixture',
      dimensions: 4,
      provider: 'local',
    };
    await saveMeta(source, metadata({ storagePath: source, embeddingCheckpoint: checkpoint }));
    await expect(seedSharedSlot(layout, repo, () => {})).rejects.toThrow('embedding work');
    expect(await loadMeta(slot)).toBeNull();
    const sibling = path.join(root, 'sibling');
    git('worktree', 'add', '-q', '-b', 'sibling', sibling);
    const next = {
      ...sharedStoreLayout(path.basename(layout.root), sibling),
      canonicalCheckout: repo,
    };
    await seedSharedSlot(next, sibling, () => {});
    expect(await loadMeta(next.checkoutSlot)).toBeNull();
    await expect(fs.stat(path.join(next.checkoutSlot, 'lbug'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect((await requireMeta(source)).embeddingCheckpoint).toEqual(checkpoint);
    expect(await fs.readFile(path.join(source, 'lbug'), 'utf8')).toBe('legacy graph');
    const completed = await requireMeta(source);
    delete completed.embeddingCheckpoint;
    await saveMeta(source, completed);
    await seedSharedSlot(next, sibling, () => {});
    expect(await fs.readFile(resolveGraphPath(next.checkoutSlot), 'utf8')).toBe('legacy graph');
    expect((await requireMeta(next.checkoutSlot)).embeddingCheckpoint).toBeUndefined();
  });

  it.each(['embeddingJob', 'legacyVectorSource', 'embeddingDeferred'] as const)(
    "refuses to strand this checkout's %s during adoption",
    async (field) => {
      const source = path.join(repo, '.gitnexus');
      await fs.mkdir(source);
      await fs.writeFile(path.join(source, generation), 'local generation');
      const job = {
        version: 1 as const,
        identity: 'b'.repeat(64),
        graphGeneration: 'a'.repeat(32),
      };
      const retained =
        field === 'embeddingJob' ? job : field === 'embeddingDeferred' ? true : 'b'.repeat(64);
      await saveMeta(
        source,
        modern({ storagePath: source, graphPath: generation, [field]: retained }),
      );
      await expect(seedSharedSlot(layout, repo, () => {})).rejects.toThrow('embedding work');
      expect((await loadMeta(source))?.[field]).toEqual(retained);
      expect(await fs.readFile(path.join(source, generation), 'utf8')).toBe('local generation');
      expect(await loadMeta(slot)).toBeNull();
    },
  );

  it.each([true, false])(
    'keeps an owned generation in place without copying or dropping its pointer (copy=%s)',
    async (copy) => {
      const file = path.join(slot, generation);
      await fs.writeFile(file, 'private graph');
      await saveMeta(slot, metadata({ graphPath: generation }));
      const before = await fs.stat(file);
      const copyFile = vi.spyOn(fs, 'copyFile');
      const log = vi.fn();
      expect(await ensurePrivateSharedGraph(slot, log, { copy })).toBe(true);
      expect(resolveGraphPath(slot)).toBe(file);
      expect((await fs.stat(file)).ino).toBe(before.ino);
      await expect(fs.stat(path.join(slot, 'lbug'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(copyFile).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    },
  );

  it('routes only immutable shared graphs to a new private write target', async () => {
    const commitGraph = path.join(layout.commitsDir, `${head}-deadbeef`, 'lbug');
    await saveMeta(slot, metadata({ graphPath: commitGraph }));
    expect(resolveGraphWritePath(slot)).toBe(path.join(slot, 'lbug'));
    await fs.writeFile(path.join(slot, generation), 'private graph');
    await saveMeta(slot, metadata({ graphPath: generation }));
    expect(resolveGraphWritePath(slot)).toBe(path.join(slot, generation));
    const branch = path.join(slot, 'branches', 'feature');
    await fs.mkdir(branch, { recursive: true });
    await fs.writeFile(path.join(branch, generation), 'branch graph');
    await saveMeta(branch, metadata({ graphPath: generation }));
    expect(resolveGraphWritePath(branch)).toBe(path.join(branch, generation));
  });

  it('publishes a completed private generation by moving its file, preserving the inode', async () => {
    const file = path.join(slot, generation);
    await fs.writeFile(file, 'completed graph');
    const before = await fs.stat(file);
    await saveMeta(slot, metadata({ graphPath: generation }));
    await publishSharedGraph(layout, repo, head, () => {});
    const published = resolveGraphPath(slot);
    expect(path.dirname(path.dirname(published))).toBe(layout.commitsDir);
    expect((await fs.stat(published)).ino).toBe(before.ino);
    expect(await fs.readFile(published, 'utf8')).toBe('completed graph');
  });

  it('keeps an unshareable private generation pointer intact', async () => {
    await fs.writeFile(path.join(slot, generation), 'dirty graph');
    await fs.writeFile(path.join(slot, 'lbug'), 'obsolete canonical graph');
    await fs.writeFile(path.join(repo, 'untracked.ts'), 'export const changed = true;');
    await saveMeta(slot, metadata({ graphPath: generation }));
    await publishSharedGraph(layout, repo, head, () => {});
    expect((await loadMeta(slot))?.graphPath).toBe(generation);
    expect(resolveGraphPath(slot)).toBe(path.join(slot, generation));
  });

  it.each(['prepared', 'pending', 'branch-prepared', 'branch-pending'])(
    'retains an orphan slot with %s analysis work',
    async (kind) => {
      const missingRepo = path.join(root, 'removed-checkout');
      await saveMeta(slot, metadata({ repoPath: missingRepo }));
      const work = kind.startsWith('branch-') ? path.join(slot, 'branches', 'feature') : slot;
      await fs.mkdir(work, { recursive: true });
      if (kind.endsWith('prepared')) {
        // Even an unreadable/incomplete publication receipt is retained evidence.
        await fs.writeFile(path.join(work, 'analysis-publication.json'), '{}');
      } else {
        await saveMeta(
          work,
          metadata({
            repoPath: missingRepo,
            embeddingJob: {
              version: 1,
              identity: 'b'.repeat(64),
              graphGeneration: 'a'.repeat(32),
            },
          }),
        );
      }
      await fs.writeFile(path.join(work, 'paid-work'), 'retained');
      const result = await reclaimSharedStore(layout.root, { gc: true });
      expect(result.droppedMembers).toEqual([]);
      expect(await fs.readFile(path.join(work, 'paid-work'), 'utf8')).toBe('retained');
      await fs.rm(path.join(work, 'analysis-publication.json'), { force: true });
      await saveMeta(work, metadata({ repoPath: missingRepo }));
      expect((await reclaimSharedStore(layout.root, { gc: true })).droppedMembers).toEqual([slot]);
      await expect(fs.stat(slot)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it('counts retained branch references before collecting shared graphs', async () => {
    const graph = path.join(layout.commitsDir, `${head}-deadbeef`, 'lbug');
    await fs.mkdir(path.dirname(graph), { recursive: true });
    await fs.writeFile(graph, 'retained graph');
    await saveMeta(slot, metadata());
    const branch = path.join(slot, 'branches', 'feature');
    await fs.mkdir(branch, { recursive: true });
    await saveMeta(branch, metadata({ graphPath: graph }));
    expect((await reclaimSharedStore(layout.root)).removed).toEqual([]);
    expect(await fs.readFile(graph, 'utf8')).toBe('retained graph');
  });

  it('aborts collection when branch ownership cannot be inspected', async () => {
    await saveMeta(slot, metadata({ repoPath: path.join(root, 'removed-checkout') }));
    await fs.writeFile(path.join(slot, 'branches'), 'unverified branch state');
    await expect(reclaimSharedStore(layout.root, { gc: true })).rejects.toThrow(
      'unverified branches directory',
    );
    expect(await fs.readFile(path.join(slot, 'branches'), 'utf8')).toBe('unverified branch state');
  });
});
