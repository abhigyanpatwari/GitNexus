import fs from 'node:fs/promises';
import {
  copySnapshotFile,
  previousDeferredSnapshots,
} from '../../storage/deferred-embedding-snapshot.js';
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

type PendingJob = NonNullable<RepoMeta['embeddingJob']>;

async function verifyArtifactSpace(sourceRoot: string, job: PendingJob) {
  if (!job.spaceKey) return;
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
    owned?.owner.jobIdentity !== job.identity ||
    owned.owner.graphGeneration !== job.graphGeneration ||
    owned.owner.artifactIdentity !== (job.artifactIdentity ?? job.identity)
  )
    throw new Error('Pending embedding artifact owner mismatch');
}

/** Hold the source lease until the independent copy, including any WAL, is durable. */
async function copyArtifactReuse(
  sourceRoot: string,
  snapshot: string,
  job: PendingJob,
): Promise<Pick<RepoMeta, 'snapshotReuse'>> {
  await verifyArtifactSpace(sourceRoot, job);
  const artifact = job.artifactIdentity ?? job.identity;
  let source: string;
  try {
    source = await assertOwnedVectorGeneration(sourceRoot, artifact);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // Admission records the job before creating its first native store.
    try {
      await fs.access(path.join(sourceRoot, 'embeddings', job.identity, 'job.json'));
    } catch (error_) {
      if ((error_ as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error_;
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
  const generation = meta.graphGeneration?.id;
  if (!generation || !meta.deferredVectorIdentity) return {};
  const candidates = previousDeferredSnapshots(slot, generation, meta.deferredVectorIdentity);
  for await (const candidate of candidates) {
    if (!candidate.reusableJob) continue;
    try {
      const reused = await copyArtifactReuse(candidate.snapshot, snapshot, candidate.reusableJob);
      if (reused.snapshotReuse) return reused;
    } catch {
      // A superseded worker may have stopped before committing its first store.
      // Never use an unverified artifact or block the new job on its contents.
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
  // Older receipts only prove reuse for the identical full job digest.
  if (
    !job.spaceKey &&
    ((job.artifactIdentity ?? job.identity) !== job.identity ||
      job.graphGeneration !== meta.graphGeneration?.id)
  )
    return { legacyVectorSource };
  return { legacyVectorSource, ...(await copyArtifactReuse(slot, snapshot, job)) };
}
