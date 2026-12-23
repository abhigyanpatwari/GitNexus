import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { reclaimAnalysisArtifacts } from '../../src/storage/analysis-artifact-cleanup.js';
import {
  captureDeferredSources,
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

it('releases the snapshot lease and preserves the receipt if ordinary removal fails', async () => {
  vi.spyOn(fs, 'rm').mockRejectedValueOnce(new Error('busy payload'));
  await expect(reclaimDeferredSnapshots(slot, undefined)).rejects.toThrow('busy payload');
  expect(await hasActiveDeferredWorker(slot)).toBe(false);
  expect(await readEmbeddingJobRecord(snapshot, 'snapshot.json')).toMatchObject({ generation });
  await reclaimDeferredSnapshots(slot, undefined);
  await expect(fs.stat(snapshot)).rejects.toMatchObject({ code: 'ENOENT' });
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

it('cleans up orphan .tmp-embedding-snapshot directories', async () => {
  const slot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'gn-orphan-')));
  const generation = 'a'.repeat(32);

  // Create an orphan .tmp-embedding-snapshot directory (simulate crash before rename)
  const stagingId = 'b'.repeat(32); // different generation so it won't match
  const orphanTmpDir = path.join(slot, '.tmp-embedding-snapshot.' + stagingId);
  await fs.mkdir(orphanTmpDir, { recursive: true });
  await fs.writeFile(path.join(orphanTmpDir, 'somefile.txt'), 'orphan content');

  // Create a real published snapshot with a different generation
  const realSnapshot = deferredSnapshotPath(slot, generation);
  await fs.mkdir(realSnapshot, { recursive: true });
  await fs.writeFile(path.join(realSnapshot, 'source'), 'real source');

  // Now test cleanupOrphanTmpSnapshots
  await import('../../src/storage/deferred-embedding-snapshot.js');
  const { cleanupOrphanTmpSnapshots } =
    await import('../../src/storage/deferred-embedding-snapshot.js');

  await cleanupOrphanTmpSnapshots(slot);

  // The orphan .tmp- directory should be removed
  const remains = await fs
    .access(orphanTmpDir)
    .then(() => true)
    .catch(() => false);
  expect(remains).toBe(false);

  // The real published snapshot should still exist
  const realExists = await fs
    .access(realSnapshot)
    .then(() => true)
    .catch(() => false);
  expect(realExists).toBe(true);

  await fs.rm(slot, { recursive: true, force: true });
});

it('cleanupOrphanTmpSnapshots keeps live capture tmp and removes orphaned generation tmp', async () => {
  const slot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'gn-orphan-')));

  // Non-generation staging name (live capture UUID) => must be kept
  const uuidTmp = path.join(slot, '.tmp-embedding-snapshot.not-a-generation');
  await fs.mkdir(uuidTmp, { recursive: true });

  // Stale non-generation staging dir (crashed capture) => should be removed
  const staleUuidTmp = path.join(slot, '.tmp-embedding-snapshot.stale-capture');
  await fs.mkdir(staleUuidTmp, { recursive: true });
  const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
  await fs.utimes(staleUuidTmp, old, old);

  // Valid generation tmp where published snapshot exists => should be kept
  const inFlightGeneration = 'd'.repeat(32);
  const inFlightTmp = path.join(slot, '.tmp-embedding-snapshot.' + inFlightGeneration);
  await fs.mkdir(inFlightTmp, { recursive: true });
  const published = deferredSnapshotPath(slot, inFlightGeneration);
  await fs.mkdir(published, { recursive: true });

  // Valid generation tmp with no published snapshot => orphaned, remove it
  const orphanGeneration = 'e'.repeat(32);
  const orphanTmp = path.join(slot, '.tmp-embedding-snapshot.' + orphanGeneration);
  await fs.mkdir(orphanTmp, { recursive: true });

  // A file (not dir) with tmp prefix => should be ignored
  await fs.writeFile(path.join(slot, '.tmp-embedding-snapshot.file'), 'x');

  const { cleanupOrphanTmpSnapshots } =
    await import('../../src/storage/deferred-embedding-snapshot.js');
  await cleanupOrphanTmpSnapshots(slot);

  await expect(fs.access(uuidTmp)).resolves.toBeUndefined();
  await expect(fs.access(staleUuidTmp)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.access(inFlightTmp)).resolves.toBeUndefined();
  await expect(fs.access(published)).resolves.toBeUndefined();
  await expect(fs.access(orphanTmp)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.access(path.join(slot, '.tmp-embedding-snapshot.file'))).resolves.toBeUndefined();

  await fs.rm(slot, { recursive: true, force: true });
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
