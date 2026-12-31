import path from 'node:path';
import { stat } from 'node:fs/promises';
import { isMissingFilesystemError, loadMeta, type RepoMeta } from '../../storage/repo-meta.js';
import { INDEX_METADATA_FILE } from '../../storage/storage-constants.js';
import { saveMeta } from '../../storage/repo-manager.js';
import { acquireAnalysisSlotLock } from '../../storage/analysis-slot-lock.js';
import {
  acquireIndexLock,
  requireExclusiveIndexLock,
  type IndexLockHandle,
} from '../../storage/index-lock.js';
import { embeddingJobDirectory, writeEmbeddingJobRecord } from '../../storage/embedding-job.js';
import { logger } from '../logger.js';
import {
  captureDeferredSources,
  copySnapshotFile,
  deferredSnapshotPath,
  deferredSnapshotSourcePath,
} from '../../storage/deferred-embedding-snapshot.js';
import { reclaimAnalysisArtifacts } from '../../storage/analysis-artifact-cleanup.js';
import { assertLbugPublicationReady } from '../lbug/publication.js';
import { retainSharedVectorArtifact } from '../../storage/shared-vector-artifact.js';
import { readPreparedAnalysis, syncPublishedMetadata } from '../analysis-publication.js';
import { embeddingVectorIdentity } from './embedding-job-identity.js';
import { isDeepStrictEqual } from 'node:util';
import { prepareSnapshotReuse } from './deferred-vector-reuse.js';
import { resolveEmbeddingIdentity } from './embedding-identity.js';
import {
  decideEmbeddingResume,
  embeddingIdentityDiffers,
  type EmbeddingRunIdentity,
} from '../embedding-checkpoint.js';

export function requireGraphGeneration(expected: string, actual: string | undefined): void {
  if (actual !== expected)
    throw new Error(`Embedding graph ${expected} superseded by ${actual ?? 'unpublished graph'}`);
}

interface DeferredAttempt {
  slot: string;
  snapshot: string;
  generation: string;
  identity: string;
  meta: RepoMeta;
}

export function deferredIdentity(meta: RepoMeta) {
  const runIdentity = resolveEmbeddingIdentity();
  if (meta.embeddingCheckpoint) {
    const checkpoint = meta.embeddingCheckpoint;
    if (Object.hasOwn(checkpoint, 'recovery'))
      throw new Error('The checkpoint references staged embeddings; run gitnexus analyze first.');
    const decision = decideEmbeddingResume(checkpoint, runIdentity as EmbeddingRunIdentity);
    if (decision.action === 'abort') throw new Error(decision.error);
    if (embeddingIdentityDiffers(checkpoint, runIdentity))
      throw new Error(
        'Deferred embedding checkpoint has a different provider, model, width or runtime validation.',
      );
  }
  const identity = embeddingVectorIdentity(runIdentity);
  if (meta.deferredVectorIdentity && identity !== meta.deferredVectorIdentity)
    throw new Error('Deferred embedding model identity mismatch');
  return identity;
}

export async function preparePrivateGraph(attempt: DeferredAttempt, graphPath: string) {
  const { slot, snapshot, generation, meta } = attempt;
  let privateMeta = await loadMeta(snapshot);
  if (!privateMeta) {
    await assertLbugPublicationReady(graphPath);
    await copySnapshotFile(graphPath, path.join(snapshot, 'lbug'));
    if (meta.vectorGeneration)
      await retainSharedVectorArtifact(slot, snapshot, meta.vectorGeneration);
    privateMeta = {
      ...meta,
      repoPath: deferredSnapshotSourcePath(snapshot, generation),
      storagePath: snapshot,
      graphPath: 'lbug',
      embeddingJob: undefined,
      embeddingCheckpoint: undefined,
      embeddingDeferred: undefined,
      ...(await prepareSnapshotReuse(slot, snapshot, meta)),
    };
    await saveMeta(snapshot, privateMeta);
    await syncPublishedMetadata(snapshot, privateMeta);
  }
  requireGraphGeneration(generation, privateMeta.graphGeneration?.id);
}

export function providerBatchGuard({ slot, generation, meta }: DeferredAttempt) {
  // Metadata is atomically replaced. Avoid parsing the full file-hash map
  // for every paid batch while the published generation has not changed.
  const checked = new Map<string, string>();
  const checkSlot = async (directory: string, branchOwner?: string) => {
    let signature: string | undefined;
    try {
      const s = await stat(path.join(directory, INDEX_METADATA_FILE), { bigint: true });
      signature = `${s.ino}:${s.ctimeNs}`;
      if (checked.get(directory) === signature) return;
    } catch (error) {
      if (!isMissingFilesystemError(error)) throw error;
    }
    const latest = await loadMeta(directory);
    if (!branchOwner || latest?.branch === branchOwner) {
      requireGraphGeneration(generation, latest?.graphGeneration?.id);
      if (latest?.embeddingSkipped) throw new Error('Embeddings skipped for this graph');
    }
    if (signature) checked.set(directory, signature);
  };
  return async () => {
    await checkSlot(slot);
    if (meta.branch && path.basename(path.dirname(slot)) === 'branches')
      await checkSlot(path.dirname(path.dirname(slot)), meta.branch);
  };
}

export async function publicationTarget({ slot, meta, generation }: DeferredAttempt) {
  const current = await loadMeta(slot);
  if (meta.branch && path.basename(path.dirname(slot)) === 'branches') {
    const flat = await loadMeta(path.dirname(path.dirname(slot)));
    if (flat?.branch === meta.branch) requireGraphGeneration(generation, flat.graphGeneration?.id);
  }
  const prepared = await readPreparedAnalysis(slot);
  requireGraphGeneration(generation, prepared?.id ?? current?.graphGeneration?.id);
  if (!current || current.incrementalInProgress || current.graphWriteCollapsed || prepared)
    throw new Error('Cannot publish vectors to an incomplete graph');
  return current;
}

export function recordAttempt(
  { snapshot, generation, identity }: DeferredAttempt,
  state: 'running' | 'failed',
) {
  return writeEmbeddingJobRecord(snapshot, 'attempt.json', {
    version: 1,
    graphGeneration: generation,
    vectorIdentity: identity,
    state,
  });
}

export async function recordFailureIfOwned(attempt: DeferredAttempt, signal?: AbortSignal) {
  // Even a publication lock timeout leaves us holding the private lease. Never
  // modify the online slot here or attribute a failure to a replacement job.
  const current = await publicationTarget(attempt).catch(() => undefined);
  if (
    signal?.aborted ||
    !current?.embeddingDeferred ||
    current.embeddingSkipped ||
    current.deferredVectorIdentity !== attempt.identity ||
    !isDeepStrictEqual(current.embeddingJob, attempt.meta.embeddingJob)
  )
    return;
  try {
    await recordAttempt(attempt, 'failed');
  } catch {
    logger.warn('Could not persist deferred embedding attempt status');
  }
}

export async function publishDeferredVectors(
  attempt: DeferredAttempt,
  current: RepoMeta,
  completed: RepoMeta,
) {
  const { slot, snapshot, generation, identity, meta } = attempt;
  const vector = completed?.vectorGeneration;
  if (
    !completed?.capabilities ||
    vector?.graphGeneration !== generation ||
    vector?.vectorIdentity !== identity ||
    !isDeepStrictEqual(current.embeddingJob, meta.embeddingJob)
  )
    throw new Error('Deferred vector publication no longer matches the graph or model identity');
  if (!current.embeddingDeferred) {
    if (current.vectorGeneration?.identity === vector.identity) return current;
    throw new Error('Deferred vector publication has been replaced');
  }
  if (current.deferredVectorIdentity !== identity)
    throw new Error('Deferred vector publication no longer matches the graph or model identity');
  // The private phase has closed and verified the sealed native database.
  // Retain it durably before changing the online metadata pointer.
  await retainSharedVectorArtifact(snapshot, slot, vector);
  const published: RepoMeta = {
    ...current,
    vectorGeneration: vector,
    embeddingDims: vector.dimensions,
    legacyVectorSource:
      completed.legacyVectorSource ??
      (current.legacyVectorSource !== meta.legacyVectorSource
        ? current.legacyVectorSource
        : undefined),
    embeddingDeferred: undefined,
    deferredVectorIdentity: undefined,
    embeddingJob: undefined,
    embeddingCheckpoint: undefined,
    capabilities: {
      ...completed.capabilities,
      ...current.capabilities,
      vectorSearch: completed.capabilities.vectorSearch,
    },
    stats: { ...current.stats, embeddings: vector.chunks },
  };
  await saveMeta(slot, published);
  await syncPublishedMetadata(slot, published);
  return published;
}

/** The caller holds the online slot on admission. The snapshot has its own
 * journal/graph/source and lock, so retries resume even after process death. */
export async function syncDeferredVectors(
  slot: string,
  meta: RepoMeta,
  graphPath: string,
  online: IndexLockHandle,
  compute: (
    directory: string,
    graph: string,
    beforeProviderBatch: () => Promise<void>,
  ) => Promise<RepoMeta>,
  options: {
    signal?: AbortSignal;
    /** A synchronous analyze still owns registry and parse-cache finalization. */
    slotLock?: 'release' | 'retain';
    sourceRoot?: string;
  } = {},
): Promise<RepoMeta> {
  const { signal, slotLock = 'release', sourceRoot } = options;
  const generation = meta.graphGeneration?.id;
  if (!generation) throw new Error('Deferred embeddings require a published graph');
  const identity = deferredIdentity(meta);
  const snapshot = deferredSnapshotPath(slot, generation);
  if (!meta.deferredVectorIdentity) {
    // Upgrade a pending graph published before snapshots existed. A mismatch
    // must fail closed when the old checkout's exact bytes are unavailable.
    await captureDeferredSources(slot, generation, meta, undefined, sourceRoot);
    meta = { ...meta, deferredVectorIdentity: identity };
    await saveMeta(slot, meta);
    await syncPublishedMetadata(slot, meta);
  }
  await embeddingJobDirectory(snapshot);
  // Never wait behind a duplicate worker while holding the online writer lock.
  const lease = await acquireIndexLock(snapshot, { timeoutMs: 1, sweep: false });
  try {
    requireExclusiveIndexLock(lease, 'Cannot lock deferred embedding snapshot');
    const attempt = { slot, snapshot, meta, generation, identity };
    await preparePrivateGraph(attempt, graphPath);
    signal?.throwIfAborted();
    // Only an admitted worker can reset the previous failure.
    await recordAttempt(attempt, 'running');
    if (slotLock === 'release') online.release();
    let publication: IndexLockHandle | undefined;
    try {
      // A superseded generation takes precedence even over a falsy rejection.
      let outcome: { completed: RepoMeta } | { failure: unknown };
      try {
        outcome = {
          completed: await compute(
            snapshot,
            path.join(snapshot, 'lbug'),
            providerBatchGuard(attempt),
          ),
        };
      } catch (error) {
        outcome = { failure: error };
      }
      publication =
        slotLock === 'retain' ? online : await acquireAnalysisSlotLock(slot, { sweep: false });
      requireExclusiveIndexLock(publication, 'Cannot lock target for vector publication');
      const current = await publicationTarget(attempt);
      if ('failure' in outcome) throw outcome.failure;
      return await publishDeferredVectors(attempt, current, outcome.completed);
    } catch (error) {
      await recordFailureIfOwned(attempt, signal);
      throw error;
    } finally {
      lease.release();
      try {
        if (publication && !publication.lockFree) {
          const current = await loadMeta(slot);
          if (current) await reclaimAnalysisArtifacts(slot, current);
        }
      } finally {
        if (slotLock === 'release') publication?.release();
      }
    }
  } finally {
    lease.release();
  }
}
