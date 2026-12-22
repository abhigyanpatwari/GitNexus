import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { prepareSnapshotReuse } from '../../src/core/embeddings/deferred-vector-reuse.js';
import type { RepoMeta } from '../../src/storage/repo-meta.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

const baseMeta = (slot: string): RepoMeta => ({
  repoPath: slot,
  indexedAt: '',
  lastCommit: '',
  graphGeneration: { version: 1, id: 'a'.repeat(32), coveredContent: 'b'.repeat(64) },
});

describe('prepareSnapshotReuse', () => {
  it('returns no reuse when there is no job, no legacy source, and no previous snapshot', async () => {
    const slot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-reuse-'));
    const snapshot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-reuse-snap-'));
    dirs.push(slot, snapshot);
    const result = await prepareSnapshotReuse(slot, snapshot, baseMeta(slot));
    expect(result).toEqual({ legacyVectorSource: undefined });
  });

  it('returns no reuse when an older job has mismatched identity and no spaceKey', async () => {
    const slot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-reuse-'));
    const snapshot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-reuse-snap-'));
    dirs.push(slot, snapshot);
    const result = await prepareSnapshotReuse(slot, snapshot, {
      ...baseMeta(slot),
      embeddingJob: {
        version: 1,
        identity: 'c'.repeat(64),
        graphGeneration: 'd'.repeat(32),
        artifactIdentity: 'e'.repeat(64),
      },
    });
    expect(result).toEqual({ legacyVectorSource: undefined });
  });

  it('throws when job receipt exists but vector store has not been created yet', async () => {
    const slot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-reuse-'));
    const snapshot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-reuse-snap-'));
    dirs.push(slot, snapshot);
    const identity = 'c'.repeat(64);
    const graphGeneration = 'a'.repeat(32);
    const jobDir = path.join(slot, 'embeddings', identity);
    await fs.mkdir(jobDir, { recursive: true });
    await fs.writeFile(path.join(jobDir, 'job.json'), '{}');
    await expect(
      prepareSnapshotReuse(slot, snapshot, {
        ...baseMeta(slot),
        graphGeneration: { version: 1, id: graphGeneration, coveredContent: 'b'.repeat(64) },
        embeddingJob: {
          version: 1,
          identity,
          graphGeneration,
          artifactIdentity: identity,
        },
      }),
    ).rejects.toThrow();
  });

  it('returns no reuse when vector store and job receipt are both missing', async () => {
    const slot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-reuse-'));
    const snapshot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-reuse-snap-'));
    dirs.push(slot, snapshot);
    const identity = 'c'.repeat(64);
    const graphGeneration = 'a'.repeat(32);
    const result = await prepareSnapshotReuse(slot, snapshot, {
      ...baseMeta(slot),
      graphGeneration: { version: 1, id: graphGeneration, coveredContent: 'b'.repeat(64) },
      embeddingJob: {
        version: 1,
        identity,
        graphGeneration,
        artifactIdentity: identity,
      },
    });
    expect(result).toEqual({ legacyVectorSource: undefined });
  });

  it('copies a committed vector artifact into the snapshot for reuse', async () => {
    const slot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-reuse-'));
    const snapshot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-reuse-snap-'));
    dirs.push(slot, snapshot);
    const identity = 'c'.repeat(64);
    const graphGeneration = 'a'.repeat(32);
    const vectorDir = path.join(slot, 'embeddings', identity);
    await fs.mkdir(vectorDir, { recursive: true });
    await fs.writeFile(path.join(vectorDir, 'vectors'), 'vector-data');
    await fs.writeFile(path.join(vectorDir, 'vectors.wal'), 'wal-data');

    const result = await prepareSnapshotReuse(slot, snapshot, {
      ...baseMeta(slot),
      graphGeneration: { version: 1, id: graphGeneration, coveredContent: 'b'.repeat(64) },
      embeddingJob: {
        version: 1,
        identity,
        graphGeneration,
        artifactIdentity: identity,
      },
    });

    expect(result).toEqual({
      legacyVectorSource: undefined,
      snapshotReuse: { artifactIdentity: identity, jobIdentity: identity },
    });
    const copied = path.join(snapshot, 'reuse', 'embeddings', identity, 'vectors');
    expect(await fs.readFile(copied, 'utf8')).toBe('vector-data');
    expect(await fs.readFile(copied + '.wal', 'utf8')).toBe('wal-data');
    await expect(fs.access(copied + '.shadow')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects an invalid spaceKey before copying reuse artifacts', async () => {
    const slot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-reuse-'));
    const snapshot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-reuse-snap-'));
    dirs.push(slot, snapshot);
    const identity = 'c'.repeat(64);
    const graphGeneration = 'a'.repeat(32);
    await expect(
      prepareSnapshotReuse(slot, snapshot, {
        ...baseMeta(slot),
        graphGeneration: { version: 1, id: graphGeneration, coveredContent: 'b'.repeat(64) },
        embeddingJob: {
          version: 1,
          identity,
          graphGeneration,
          artifactIdentity: identity,
          spaceKey: 'not-a-digest',
        } as any,
      }),
    ).rejects.toThrow('Invalid embedding space identity');
  });

  it('rejects when space record key does not match job spaceKey', async () => {
    const slot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-reuse-'));
    const snapshot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-reuse-snap-'));
    dirs.push(slot, snapshot);
    const identity = 'c'.repeat(64);
    const graphGeneration = 'a'.repeat(32);
    const spaceKey = 'd'.repeat(64);
    const spacesDir = path.join(slot, 'embeddings', 'spaces', spaceKey);
    await fs.mkdir(spacesDir, { recursive: true });
    const { writeEmbeddingJobRecord } = await import('../../src/storage/embedding-job.js');
    await writeEmbeddingJobRecord(spacesDir, 'space.json', {
      version: 1,
      spaceKey,
      space: {
        vectorIdentity: '1'.repeat(64),
        inputIdentity: '2'.repeat(64),
        dimensions: 768,
        schema: 'vec-v1',
      },
      owner: {
        jobIdentity: identity,
        graphGeneration,
        manifestDigest: 'f'.repeat(64),
        artifactIdentity: identity,
        sourceIdentity: '1'.repeat(64),
      },
    });
    await expect(
      prepareSnapshotReuse(slot, snapshot, {
        ...baseMeta(slot),
        graphGeneration: { version: 1, id: graphGeneration, coveredContent: 'b'.repeat(64) },
        embeddingJob: {
          version: 1,
          identity,
          graphGeneration,
          artifactIdentity: identity,
          spaceKey,
        } as any,
      }),
    ).rejects.toThrow('Embedding space mismatch');
  });

  it('salvage ignores previous snapshot when artifact copy/verification fails', async () => {
    const slot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-reuse-'));
    const currentGen = 'a'.repeat(32);
    const prevGen = 'b'.repeat(32);
    const snapshot = path.join(slot, `embedding-snapshot.${currentGen}`);
    const prevSnapshot = path.join(slot, `embedding-snapshot.${prevGen}`);
    dirs.push(slot);
    const vectorIdentity = 'c'.repeat(64);
    const jobIdentity = 'd'.repeat(64);

    // previous snapshot with committed artifact and compatible meta, but missing space record
    // so verifyArtifactSpace fails and salvage must fall back gracefully.
    const prevVectorDir = path.join(prevSnapshot, 'embeddings', jobIdentity, 'vectors');
    await fs.mkdir(prevVectorDir, { recursive: true });
    await fs.writeFile(path.join(prevVectorDir, 'lbug'), 'vec');
    await fs.writeFile(
      path.join(prevSnapshot, 'meta.json'),
      JSON.stringify({
        repoPath: slot,
        indexedAt: '',
        lastCommit: '',
        graphGeneration: { version: 1, id: prevGen, coveredContent: 'e'.repeat(64) },
        deferredVectorIdentity: vectorIdentity,
        embeddingJob: {
          version: 1,
          identity: jobIdentity,
          graphGeneration: prevGen,
          artifactIdentity: jobIdentity,
          spaceKey: 'f'.repeat(64),
        },
      }),
    );
    const { writeEmbeddingJobRecord } = await import('../../src/storage/embedding-job.js');
    await writeEmbeddingJobRecord(prevSnapshot, 'snapshot.json', {
      version: 1,
      generation: prevGen,
      stagingId: 'test',
    });

    await fs.mkdir(snapshot, { recursive: true });

    const result = await prepareSnapshotReuse(slot, snapshot, {
      ...baseMeta(slot),
      graphGeneration: { version: 1, id: currentGen, coveredContent: '1'.repeat(64) },
      deferredVectorIdentity: vectorIdentity,
      embeddingJob: undefined,
    } as any);

    // salvage should not block; it falls back when verification/copy fails
    expect(result.snapshotReuse).toBeUndefined();
  });

  it('verifies space and copies artifact when spaceKey is valid (happy path)', async () => {
    const { embeddingArtifactSpaceKey } = await import('../../src/storage/embedding-artifact.js');
    const { writeEmbeddingJobRecord } = await import('../../src/storage/embedding-job.js');
    const { createHash } = await import('node:crypto');

    const slot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-reuse-'));
    const snapshot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-reuse-snap-'));
    dirs.push(slot, snapshot);
    const identity = 'c'.repeat(64);
    const graphGeneration = 'a'.repeat(32);
    const sourceIdentity = '1'.repeat(64);

    // build a minimal valid manifest
    const line = JSON.stringify({
      unit: 0,
      nodes: [{ id: 'n1', contentBytes: 1, metadataBytes: 1 }],
    });
    const digest = createHash('sha256')
      .update(line + '\n')
      .digest('hex');
    const manifestReceipt = {
      version: 1,
      sourceIdentity,
      digest,
      bytes: Buffer.byteLength(line + '\n'),
      totalNodes: 1,
      totalUnits: 1,
      maximumUnitBytes: Buffer.byteLength(line),
    };

    const space = {
      vectorIdentity: '2'.repeat(64),
      inputIdentity: '3'.repeat(64),
      dimensions: 768,
      schema: 'vec-v1',
    };
    const spaceKey = embeddingArtifactSpaceKey(space as any);

    // space record
    const spacesDir = path.join(slot, 'embeddings', 'spaces', spaceKey);
    await fs.mkdir(spacesDir, { recursive: true });
    await writeEmbeddingJobRecord(spacesDir, 'space.json', {
      version: 1,
      spaceKey,
      space,
      owner: {
        jobIdentity: identity,
        graphGeneration,
        manifestDigest: digest,
        artifactIdentity: identity,
        sourceIdentity,
        phase: 'pending',
        revalidateInputs: false,
      },
    });

    // manifest for owner.jobIdentity
    const jobDir = path.join(slot, 'embeddings', identity);
    await fs.mkdir(jobDir, { recursive: true });
    await writeEmbeddingJobRecord(jobDir, 'manifest.json', manifestReceipt);
    await fs.writeFile(path.join(jobDir, 'manifest.jsonl'), line + '\n');

    // committed artifact (vectors is a regular file, per assertOwnedVectorGeneration)
    await fs.writeFile(path.join(jobDir, 'vectors'), 'vector-data');

    const result = await prepareSnapshotReuse(slot, snapshot, {
      ...baseMeta(slot),
      graphGeneration: { version: 1, id: graphGeneration, coveredContent: 'b'.repeat(64) },
      embeddingJob: {
        version: 1,
        identity,
        graphGeneration,
        artifactIdentity: identity,
        spaceKey,
      } as any,
    });

    expect(result.snapshotReuse?.artifactIdentity).toBe(identity);
    const copied = await fs.readFile(
      path.join(snapshot, 'reuse', 'embeddings', identity, 'vectors'),
      'utf8',
    );
    expect(copied).toBe('vector-data');
  });
});
