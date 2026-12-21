import fs from 'node:fs/promises';
import { copySnapshotFile } from '../../storage/deferred-embedding-snapshot.js';
import path from 'node:path';
import type { RepoMeta } from '../../storage/repo-meta.js';
import {
  createEmbeddingJobDirectories,
  embeddingJobDirectory,
  readEmbeddingJobRecord,
  syncEmbeddingJobDirectory,
} from '../../storage/embedding-job.js';
import {
  embeddingArtifactSpaceKey,
  readEmbeddingArtifactSpace,
  type EmbeddingArtifactRecord,
} from '../../storage/embedding-artifact.js';
import {
  readLegacyEmbeddingSource,
  recordLegacyEmbeddingSource,
} from '../../storage/legacy-embedding-source.js';
import { assertOwnedVectorGeneration } from '../../storage/vector-generation.js';
import { loadEmbeddingWorkManifest } from './embedding-work-manifest.js';

/** The live lock pins the original files during admission. Private copies
 * retain checkpointed groups without sharing mutable native state with B. */
async function copyArtifactReuse(
  sourceRoot: string,
  snapshot: string,
  job: NonNullable<RepoMeta['embeddingJob']>,
): Promise<Pick<RepoMeta, 'snapshotReuse'>> {
  const artifact = job.artifactIdentity ?? job.identity;
  if (job.spaceKey) {
    if (!/^[a-f0-9]{64}$/.test(job.spaceKey)) throw new Error('Invalid embedding space identity');
    const spaces = await embeddingJobDirectory(
      path.join(await embeddingJobDirectory(path.join(sourceRoot, 'embeddings')), 'spaces'),
    );
    const record = (await readEmbeddingJobRecord(
      path.join(spaces, job.spaceKey),
      'space.json',
    )) as EmbeddingArtifactRecord;
    if (embeddingArtifactSpaceKey(record.space) !== job.spaceKey)
      throw new Error('Embedding space mismatch');
    const owned = await readEmbeddingArtifactSpace(sourceRoot, record.space, async (owner) => {
      const manifest = await loadEmbeddingWorkManifest(
        path.join(sourceRoot, 'embeddings', owner.jobIdentity),
        owner.sourceIdentity,
      );
      if (manifest.digest !== owner.manifestDigest) throw new Error('Embedding manifest changed');
    });
    if (
      !owned ||
      owned.owner.jobIdentity !== job.identity ||
      owned.owner.artifactIdentity !== (job.artifactIdentity ?? job.identity)
    )
      throw new Error('Pending embedding artifact owner mismatch');
  } else if (artifact !== job.identity || !/^[a-f0-9]{64}$/.test(job.identity)) {
    return {};
  }
  let source: string;
  try {
    source = await assertOwnedVectorGeneration(sourceRoot, artifact);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return {};
  }
  const target = await createEmbeddingJobDirectories(snapshot, ['reuse', 'embeddings', artifact]);
  for (const suffix of ['', '.wal', '.shadow']) {
    const file = path.join(target, 'vectors' + suffix);
    try {
      await copySnapshotFile(source + suffix, file);
    } catch (error) {
      if (!suffix || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await fs.rm(file, { force: true });
    }
  }
  await syncEmbeddingJobDirectory(target);
  return {
    snapshotReuse: job.spaceKey
      ? { artifactIdentity: artifact, spaceKey: job.spaceKey }
      : { artifactIdentity: artifact, jobIdentity: job.identity },
  };
}

async function salvagePreviousSnapshotReuse(
  slot: string,
  snapshot: string,
  meta: RepoMeta,
): Promise<Pick<RepoMeta, 'snapshotReuse'>> {
  const currentGeneration = meta.graphGeneration?.id;
  const identity = meta.deferredVectorIdentity;
  if (!currentGeneration || !identity) return {};
  let entries: import('node:fs').Dirent[] = [];
  try {
    entries = await fs.readdir(slot, { withFileTypes: true });
  } catch {
    return {};
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('embedding-snapshot.')) continue;
    const generation = entry.name.slice('embedding-snapshot.'.length);
    if (generation === currentGeneration) continue;
    const candidate = path.join(slot, entry.name);
    try {
      const { loadMeta } = await import('../../storage/repo-manager.js');
      const { acquireIndexLock, requireExclusiveIndexLock } =
        await import('../../storage/index-lock.js');
      const lock = await acquireIndexLock(candidate, { sweep: false, timeoutMs: 1 });
      try {
        requireExclusiveIndexLock(lock, 'Cannot lock deferred snapshot for salvage');
        const previous = await loadMeta(candidate);
        if (!previous?.embeddingJob) continue;
        if (previous.deferredVectorIdentity && previous.deferredVectorIdentity !== identity)
          continue;
        const reused = await copyArtifactReuse(candidate, snapshot, previous.embeddingJob);
        if (reused.snapshotReuse) return reused;
      } finally {
        lock.release();
      }
    } catch {
      // Best-effort salvage; busy, incompatible or unreadable snapshots are ignored.
    }
  }
  return {};
}

export async function prepareSnapshotReuse(
  slot: string,
  snapshot: string,
  meta: RepoMeta,
): Promise<Pick<RepoMeta, 'legacyVectorSource' | 'snapshotReuse'>> {
  let legacyVectorSource: string | undefined;
  if (meta.legacyVectorSource) {
    const legacy = await readLegacyEmbeddingSource(slot, meta.legacyVectorSource);
    await copySnapshotFile(legacy.path, path.join(snapshot, legacy.sourceFile));
    legacyVectorSource = await recordLegacyEmbeddingSource(snapshot, legacy, legacy.excludedIds());
  }
  const job = meta.embeddingJob;
  if (!job)
    return { legacyVectorSource, ...(await salvagePreviousSnapshotReuse(slot, snapshot, meta)) };
  const artifact = job.artifactIdentity ?? job.identity;
  if (job.spaceKey) {
    if (!/^[a-f0-9]{64}$/.test(job.spaceKey)) throw new Error('Invalid embedding space identity');
    const spaces = await embeddingJobDirectory(
      path.join(await embeddingJobDirectory(path.join(slot, 'embeddings')), 'spaces'),
    );
    const record = (await readEmbeddingJobRecord(
      path.join(spaces, job.spaceKey),
      'space.json',
    )) as EmbeddingArtifactRecord;
    if (embeddingArtifactSpaceKey(record.space) !== job.spaceKey)
      throw new Error('Embedding space mismatch');
    const owned = await readEmbeddingArtifactSpace(slot, record.space, async (owner) => {
      const manifest = await loadEmbeddingWorkManifest(
        path.join(slot, 'embeddings', owner.jobIdentity),
        owner.sourceIdentity,
      );
      if (manifest.digest !== owner.manifestDigest) throw new Error('Embedding manifest changed');
    });
    if (
      !owned ||
      owned.owner.jobIdentity !== job.identity ||
      owned.owner.artifactIdentity !== (job.artifactIdentity ?? job.identity)
    )
      throw new Error('Pending embedding artifact owner mismatch');
  } else if (artifact !== job.identity || job.graphGeneration !== meta.graphGeneration?.id) {
    // Older receipts only prove reuse for the identical full job digest.
    return { legacyVectorSource };
  }
  let source: string;
  try {
    source = await assertOwnedVectorGeneration(slot, artifact);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // Admission records the job before creating its first native store.
    try {
      await fs.access(path.join(slot, 'embeddings', job.identity, 'job.json'));
    } catch (missing) {
      if ((missing as NodeJS.ErrnoException).code === 'ENOENT') return { legacyVectorSource };
      throw missing;
    }
    throw error;
  }
  const target = await createEmbeddingJobDirectories(snapshot, ['reuse', 'embeddings', artifact]);
  for (const suffix of ['', '.wal', '.shadow']) {
    const file = path.join(target, 'vectors' + suffix);
    try {
      await copySnapshotFile(source + suffix, file);
    } catch (error) {
      if (!suffix || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await fs.rm(file, { force: true });
    }
  }
  await syncEmbeddingJobDirectory(target);
  return {
    legacyVectorSource,
    snapshotReuse: job.spaceKey
      ? { artifactIdentity: artifact, spaceKey: job.spaceKey }
      : { artifactIdentity: artifact, jobIdentity: job.identity },
  };
}
