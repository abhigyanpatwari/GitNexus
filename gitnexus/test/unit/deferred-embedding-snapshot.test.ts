import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { reclaimAnalysisArtifacts } from '../../src/storage/analysis-artifact-cleanup.js';
import {
  captureDeferredSources,
  cleanupOrphanTmpSnapshots,
  copySnapshotFile,
  deferredSnapshotPath,
  deferredSnapshotSourcePath,
  hasActiveDeferredWorker,
  reclaimDeferredSnapshots,
} from '../../src/storage/deferred-embedding-snapshot.js';
import {
  readEmbeddingJobRecord,
  writeEmbeddingJobRecord,
} from '../../src/storage/embedding-job.js';
import type { RepoMeta } from '../../src/storage/repo-meta.js';

const generation = 'a'.repeat(32);
let slot: string;
let snapshot: string;
let meta: RepoMeta;

beforeEach(async () => {
  slot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'gn-snapshot-')));
  snapshot = deferredSnapshotPath(slot, generation);
  meta = {
    repoPath: slot,
    lastCommit: 'abc',
    indexedAt: new Date().toISOString(),
    graphGeneration: { version: 1, id: generation, coveredContent: 'content' },
    embeddingDeferred: true,
    deferredVectorIdentity: 'c'.repeat(64),
  };
  await captureDeferredSources(slot, generation, meta);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(slot, { recursive: true, force: true });
});

it.each([false, true])(
  'reclaims a published snapshot independently of its staging ID (drop=%s)',
  async (drop) => {
    const owner = await readEmbeddingJobRecord(snapshot, 'snapshot.json');
    expect(owner).toMatchObject({
      version: 1,
      generation,
      stagingId: expect.not.stringMatching(generation),
    });
    await reclaimDeferredSnapshots(slot, undefined, drop);
    await expect(fs.stat(snapshot)).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

it('keeps mismatched receipts during GC and preflights every snapshot before an explicit drop', async () => {
  const other = 'b'.repeat(32);
  await captureDeferredSources(slot, other, meta);
  const invalid = deferredSnapshotPath(slot, other);
  await writeEmbeddingJobRecord(invalid, 'snapshot.json', {
    version: 1,
    generation,
    stagingId: other,
  });
  await reclaimDeferredSnapshots(slot, generation);
  await expect(fs.stat(invalid)).resolves.toBeDefined();
  await expect(reclaimDeferredSnapshots(slot, undefined, true)).rejects.toThrow(
    /verify deferred snapshot owner/,
  );
  expect(await hasActiveDeferredWorker(slot)).toBe(false);
  await expect(fs.stat(path.join(snapshot, 'source'))).resolves.toBeDefined();
});

it.each([false, true])(
  'keeps a busy snapshot whole and releases its lease (drop=%s)',
  async (drop) => {
    const before = (await fs.readdir(snapshot)).sort();
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('busy payload'));
    await expect(reclaimDeferredSnapshots(slot, undefined, drop)).rejects.toThrow('busy payload');
    expect(await hasActiveDeferredWorker(slot)).toBe(false);
    expect((await fs.readdir(snapshot)).sort()).toEqual(before);
    expect(before).toEqual(expect.arrayContaining(['snapshot.json', 'source']));
    await reclaimDeferredSnapshots(slot, undefined, drop);
    await expect(fs.stat(snapshot)).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

it('leaves files it cannot delete to the orphan cleanup', async () => {
  vi.spyOn(fs, 'rm').mockRejectedValueOnce(new Error('busy payload'));
  await reclaimDeferredSnapshots(slot, undefined, true);
  await expect(fs.stat(snapshot)).rejects.toMatchObject({ code: 'ENOENT' });
  const [leftover, ...others] = await fs.readdir(slot);
  expect(leftover).toMatch(/^\.tmp-embedding-snapshot\./);
  expect(others).toEqual([]);

  const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
  await fs.utimes(path.join(slot, leftover), old, old);
  await cleanupOrphanTmpSnapshots(slot);
  expect(await fs.readdir(slot)).toEqual([]);
});

it('keeps the pending snapshot when another job has no ownership receipt', async () => {
  const job = path.join(slot, 'embeddings', 'd'.repeat(64));
  await fs.mkdir(job, { recursive: true });
  await fs.writeFile(path.join(job, 'vectors'), 'unverified');
  await expect(reclaimAnalysisArtifacts(slot, meta, undefined, undefined, true)).rejects.toThrow(
    /no ownership receipt/,
  );
  await expect(fs.stat(path.join(snapshot, 'source'))).resolves.toBeDefined();
  expect(await readEmbeddingJobRecord(snapshot, 'snapshot.json')).toMatchObject({ generation });
  await writeEmbeddingJobRecord(job, 'job.json', { version: 1, identity: path.basename(job) });
  await reclaimAnalysisArtifacts(slot, meta, undefined, undefined, true);
  await expect(fs.stat(snapshot)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('removes only staging directories old enough to have lost their capture', async () => {
  const staging = (name: string) => path.join(slot, '.tmp-embedding-snapshot.' + name);
  const live = staging(randomUUID());
  const killed = staging(randomUUID());
  await fs.mkdir(live);
  await fs.mkdir(path.join(killed, 'source'), { recursive: true });
  const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
  await fs.utimes(killed, old, old);
  await fs.writeFile(staging('file'), 'x');
  await fs.utimes(staging('file'), old, old);

  await cleanupOrphanTmpSnapshots(slot);

  await expect(fs.stat(killed)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.stat(live)).resolves.toBeDefined();
  await expect(fs.stat(staging('file'))).resolves.toBeDefined();
  await expect(fs.stat(snapshot)).resolves.toBeDefined();
});

it('leaves no staging directory behind when one of many source copies fails', async () => {
  const repo = path.join(slot, 'repo');
  const sources = Array.from({ length: 60 }, (_, i) => `dir${i}/nested/file.ts`);
  for (const source of sources) {
    await fs.mkdir(path.dirname(path.join(repo, source)), { recursive: true });
    await fs.writeFile(path.join(repo, source), source);
  }
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
  const fileHashes = Object.fromEntries(sources.map((source) => [source, sha256(source)]));
  const next = 'b'.repeat(32);
  const indexed: RepoMeta = { ...meta, repoPath: repo, contentRetention: 'full', fileHashes };
  await fs.writeFile(path.join(repo, sources[3]), 'edited after indexing');

  await expect(captureDeferredSources(slot, next, indexed)).rejects.toThrow(
    `Indexed source changed before snapshot: ${sources[3]}`,
  );
  expect((await fs.readdir(slot)).filter((name) => name.startsWith('.tmp-'))).toEqual([]);

  await fs.writeFile(path.join(repo, sources[3]), sources[3]);
  await captureDeferredSources(slot, next, indexed);
  const captured = path.join(deferredSnapshotPath(slot, next), 'source');
  expect(
    await Promise.all(sources.map((source) => fs.readFile(path.join(captured, source), 'utf8'))),
  ).toEqual(sources);
});

it('deferredSnapshotPath rejects invalid generation', () => {
  expect(() => deferredSnapshotPath('/tmp', 'not-hex')).toThrow(
    'Invalid deferred graph generation',
  );
});

it('deferredSnapshotSourcePath resolves slot and snapshot source paths', () => {
  const slotDir = '/tmp/slot';
  const gen = 'a'.repeat(32);
  expect(deferredSnapshotSourcePath(slotDir, gen)).toBe(
    path.join(slotDir, `embedding-snapshot.${gen}`, 'source'),
  );
  const snap = deferredSnapshotPath(slotDir, gen);
  expect(deferredSnapshotSourcePath(snap, gen)).toBe(path.join(snap, 'source'));
});

it('copySnapshotFile copies a regular file', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-copy-'));
  const src = path.join(dir, 'src.txt');
  const dst = path.join(dir, 'dst.txt');
  await fs.writeFile(src, 'hello');
  await copySnapshotFile(src, dst);
  expect(await fs.readFile(dst, 'utf8')).toBe('hello');
  await fs.rm(dir, { recursive: true, force: true });
});

it('captureDeferredSources copies verified sources and is idempotent', async () => {
  const { createHash } = await import('node:crypto');
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-caprepo-'));
  const slotDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-capslot-'));
  try {
    await fs.mkdir(path.join(repo, 'src'), { recursive: true });
    const content = 'export const x = 1;\n';
    await fs.writeFile(path.join(repo, 'src/index.ts'), content);
    const fingerprint = createHash('sha256').update(content).digest('hex');
    const meta: any = {
      repoPath: repo,
      indexedAt: '',
      lastCommit: '',
      contentRetention: 'full',
      fileHashes: { 'src/index.ts': fingerprint },
    };
    const gen = 'c'.repeat(32);
    await captureDeferredSources(slotDir, gen, meta);
    const snap = deferredSnapshotPath(slotDir, gen);
    const copied = await fs.readFile(path.join(snap, 'source', 'src/index.ts'), 'utf8');
    expect(copied).toBe(content);

    // idempotent when snapshot already captured
    await captureDeferredSources(slotDir, gen, meta);
    expect(await fs.readFile(path.join(snap, 'source', 'src/index.ts'), 'utf8')).toBe(content);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
    await fs.rm(slotDir, { recursive: true, force: true });
  }
});

it('captureDeferredSources skips source copy when content retention is not full', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-caprepo-'));
  const slotDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-capslot-'));
  try {
    const meta: any = {
      repoPath: repo,
      indexedAt: '',
      lastCommit: '',
      contentRetention: 'metadata',
    };
    const gen = 'd'.repeat(32);
    await captureDeferredSources(slotDir, gen, meta);
    const snap = deferredSnapshotPath(slotDir, gen);
    // source dir exists but no files copied
    const entries = await fs.readdir(path.join(snap, 'source'));
    expect(entries).toEqual([]);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
    await fs.rm(slotDir, { recursive: true, force: true });
  }
});

it('removeIdleBranchDirectory returns silently when directory missing', async () => {
  const { removeIdleBranchDirectory } =
    await import('../../src/storage/deferred-embedding-snapshot.js');
  await expect(
    removeIdleBranchDirectory(path.join(os.tmpdir(), 'gn-nope-' + Math.random())),
  ).resolves.toBeUndefined();
});

it('removeIdleBranchDirectory removes an idle branch directory', async () => {
  const { removeIdleBranchDirectory } =
    await import('../../src/storage/deferred-embedding-snapshot.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-branchdir-'));
  await fs.writeFile(path.join(dir, 'meta.json'), '{}');
  await removeIdleBranchDirectory(dir);
  await expect(fs.stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
});
