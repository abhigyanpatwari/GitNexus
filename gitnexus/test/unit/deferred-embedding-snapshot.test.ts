import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { reclaimAnalysisArtifacts } from '../../src/storage/analysis-artifact-cleanup.js';
import {
  captureDeferredSources,
  deferredSnapshotPath,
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
