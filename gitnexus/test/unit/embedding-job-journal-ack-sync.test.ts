/**
 * `acknowledge` syncs the job directory only when it removed a failed-unit
 * record (#3870). Record writes sync the directory themselves, so the counts
 * below are the journal's own extra syncs.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { syncEmbeddingJobDirectory } = vi.hoisted(() => ({
  syncEmbeddingJobDirectory: vi.fn(),
}));

vi.mock('../../src/storage/embedding-job.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/storage/embedding-job.js')>();
  syncEmbeddingJobDirectory.mockImplementation(original.syncEmbeddingJobDirectory);
  return { ...original, syncEmbeddingJobDirectory };
});

import {
  EmbeddingJobJournal,
  type EmbeddingUnitIntent,
} from '../../src/storage/embedding-job-journal.js';
import type { EmbeddingManifestReceipt } from '../../src/core/embeddings/embedding-work-manifest.js';

const identity = 'a'.repeat(64);
const manifest: EmbeddingManifestReceipt = {
  version: 1,
  digest: 'b'.repeat(64),
  sourceIdentity: 'c'.repeat(64),
  bytes: 30,
  totalNodes: 6,
  totalUnits: 3,
  maximumUnitBytes: 100,
};
const unit = (n: number, origin: 'manifest' | 'failed' = 'manifest'): EmbeddingUnitIntent => ({
  start: { unit: n, offset: n * 10 },
  next: { unit: n + 1, offset: (n + 1) * 10 },
  nodes: 2,
  origin,
});
const record = 'failed-0000000000000000.json';
const directories: string[] = [];

async function job() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-embedding-ack-'));
  directories.push(directory);
  return EmbeddingJobJournal.create(directory, identity, manifest);
}
const exists = (file: string) =>
  fs.access(file).then(
    () => true,
    () => false,
  );

afterEach(async () => {
  for (const directory of directories.splice(0))
    await fs.rm(directory, { force: true, recursive: true });
});

describe('acknowledge directory sync', () => {
  it('skips the directory sync for a manifest unit with no failed record', async () => {
    const journal = await job();
    await journal.begin(unit(0));
    syncEmbeddingJobDirectory.mockClear();
    await journal.acknowledge({ reusedNodes: 0, chunks: 2 });
    expect(syncEmbeddingJobDirectory).not.toHaveBeenCalled();
    expect(journal.snapshot()).toMatchObject({ completedUnits: 1, cursor: unit(0).next });
  });

  it('removes a retried unit record and syncs the directory once', async () => {
    let journal = await job();
    await journal.begin(unit(0));
    await journal.fail('provider');
    journal = await EmbeddingJobJournal.recover(journal.directory, identity, manifest);
    await journal.begin(unit(0, 'failed'));
    syncEmbeddingJobDirectory.mockClear();
    await journal.acknowledge({ reusedNodes: 0, chunks: 2 });
    expect(syncEmbeddingJobDirectory).toHaveBeenCalledTimes(1);
    expect(await exists(path.join(journal.directory, record))).toBe(false);
  });

  it('removes and syncs a record left by a crash inside fail() beside the active manifest unit', async () => {
    // fail() wrote the record but died before job.json moved the unit out of
    // `active`, so the intent still has origin `manifest`.
    const crashed = await job();
    await crashed.begin(unit(0));
    const state = await fs.readFile(path.join(crashed.directory, 'job.json'));
    await crashed.fail('provider');
    await fs.writeFile(path.join(crashed.directory, 'job.json'), state);
    const journal = await EmbeddingJobJournal.recover(crashed.directory, identity, manifest);
    expect(journal.snapshot().active).toMatchObject({ origin: 'manifest' });
    expect(await exists(path.join(journal.directory, record))).toBe(true);
    syncEmbeddingJobDirectory.mockClear();
    await journal.acknowledge({ reusedNodes: 0, chunks: 2 });
    expect(syncEmbeddingJobDirectory).toHaveBeenCalledTimes(1);
    expect(await exists(path.join(journal.directory, record))).toBe(false);
  });

  it('still fails the acknowledgement when the record cannot be removed', async () => {
    const journal = await job();
    await journal.begin(unit(0));
    // A directory in the record's place makes unlink fail with something other than ENOENT.
    await fs.mkdir(path.join(journal.directory, record));
    await expect(journal.acknowledge({ reusedNodes: 0, chunks: 2 })).rejects.toThrow();
    expect(journal.snapshot().active).toEqual(unit(0));
  });
});
