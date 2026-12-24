import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { contentRetentionFromMeta } from '../core/content-retention.js';
import {
  embeddingJobDirectory,
  openEmbeddingJobFile,
  writeEmbeddingJobRecord,
  readEmbeddingJobRecord,
  syncEmbeddingJobDirectory,
} from './embedding-job.js';
import {
  acquireIndexLock,
  IndexLockTimeoutError,
  requireExclusiveIndexLock,
  type IndexLockHandle,
} from './index-lock.js';
import { logger } from '../core/logger.js';
import { acquireFileLock } from './file-lock.js';
import { acquireBranchAdmissionLock } from './analysis-slot-lock.js';
import { branchRetirementLock, activeDeferredReaders } from './deferred-vector-readers.js';
import { readEmbeddingJobProgress } from './embedding-job-progress.js';
import { mapPool } from './map-pool.js';
import { loadMeta, type RepoMeta } from './repo-meta.js';

const PREFIX = 'embedding-snapshot.';
const TMP_PREFIX = '.tmp-embedding-snapshot.';
const GENERATION = /^[a-f0-9]{32}$/;
const CAPTURE_CONCURRENCY = 8;

export function deferredSnapshotPath(slot: string, generation: string): string {
  if (!GENERATION.test(generation)) throw new Error('Invalid deferred graph generation');
  return path.join(slot, PREFIX + generation);
}

/** The embedding worker can receive either the online slot or its existing snapshot. */
export function deferredSnapshotSourcePath(directory: string, generation: string): string {
  const root = path.resolve(directory);
  const snapshot = deferredSnapshotPath(path.dirname(root), generation);
  if (path.relative(root, snapshot) === '') return path.join(root, 'source');
  return path.join(deferredSnapshotPath(root, generation), 'source');
}

async function copyVerifiedSource(
  original: string,
  target: string,
  fingerprint: string,
  relative: string,
) {
  const { handle } = await openEmbeddingJobFile(original);
  try {
    const output = await fs.open(target, 'wx', 0o600);
    try {
      const hash = createHash('sha256');
      for await (const bytes of handle.createReadStream({ autoClose: false })) {
        hash.update(bytes);
        await output.writeFile(bytes);
      }
      if (hash.digest('hex') !== fingerprint)
        throw new Error(`Indexed source changed before snapshot: ${relative}`);
      await output.sync();
    } finally {
      await output.close();
    }
  } finally {
    await handle.close();
  }
}

async function indexedSourcePath(repo: string, relative: string) {
  if (
    path.isAbsolute(relative) ||
    relative.includes('\\') ||
    relative.split('/').some((part) => !part || part === '.' || part === '..')
  )
    throw new Error('Invalid indexed source path');
  const original = await fs.realpath(path.join(repo, relative));
  const inside = path.relative(repo, original);
  if (inside === '..' || inside.startsWith('..' + path.sep) || path.isAbsolute(inside))
    throw new Error('Indexed source is outside the repository');
  return original;
}

async function stageSnapshotSources(
  staging: string,
  meta: RepoMeta,
  sourceFiles?: ReadonlySet<string>,
  sourceRoot?: string,
) {
  const source = path.join(staging, 'source');
  await fs.mkdir(source);
  const directories = new Set([source]);
  if (contentRetentionFromMeta(meta) !== 'full') {
    await syncEmbeddingJobDirectory(source);
    return;
  }
  const repo = await fs.realpath(sourceRoot ?? meta.repoPath);
  const stageSource = async (relative: string) => {
    const fingerprint =
      meta.fileHashes && Object.hasOwn(meta.fileHashes, relative)
        ? meta.fileHashes[relative]
        : undefined;
    if (typeof fingerprint !== 'string' || !fingerprint)
      throw new Error(`Missing indexed fingerprint: ${relative}`);
    const original = await indexedSourcePath(repo, relative);
    const target = path.join(source, relative);
    let parent = path.dirname(target);
    if (!directories.has(parent)) {
      await fs.mkdir(parent, { recursive: true });
      while (!directories.has(parent)) {
        directories.add(parent);
        parent = path.dirname(parent);
      }
    }
    await copyVerifiedSource(original, target, fingerprint, relative);
  };
  // Every copy is flushed while the writer lock is held, so overlap the waits.
  // Let started copies settle before failing: the caller then removes the
  // staging directory, and a running copy could recreate part of it.
  const failures: unknown[] = [];
  await mapPool(
    [...(sourceFiles ?? Object.keys(meta.fileHashes ?? {}))],
    async (relative) => {
      if (failures.length) return;
      await stageSource(relative).catch((error: unknown) => failures.push(error));
    },
    CAPTURE_CONCURRENCY,
  );
  if (failures.length) throw failures[0];
  await mapPool([...directories], syncEmbeddingJobDirectory, CAPTURE_CONCURRENCY);
}

async function assertSnapshotOwner(snapshot: string, generation: string) {
  const owner = (await readEmbeddingJobRecord(snapshot, 'snapshot.json')) as {
    version: number;
    generation: string;
  };
  // The staging UUID identifies a temporary capture, not the published directory.
  if (owner.version !== 1 || owner.generation !== generation)
    throw new Error('Deferred snapshot owner mismatch');
}

async function hasCapturedSources(snapshot: string, generation: string) {
  try {
    await embeddingJobDirectory(snapshot);
    await assertSnapshotOwner(snapshot, generation);
    await embeddingJobDirectory(path.join(snapshot, 'source'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** The graph writer still owns the checkout. A later worker may start after a
 * branch switch, and Git alone cannot reconstruct indexed uncommitted files. */
export async function captureDeferredSources(
  slot: string,
  generation: string,
  meta: RepoMeta,
  sourceFiles?: ReadonlySet<string>,
  sourceRoot?: string,
) {
  const snapshot = deferredSnapshotPath(slot, generation);
  if (await hasCapturedSources(snapshot, generation)) return;
  const stagingId = randomUUID();
  // Keep staging outside the embedding-snapshot.* scan so GC/drop cannot
  // reclaim a live capture by matching its temporary directory name.
  const staging = path.join(slot, TMP_PREFIX + stagingId);
  await fs.mkdir(staging, { mode: 0o700 });
  try {
    await writeEmbeddingJobRecord(staging, 'snapshot.json', { version: 1, generation, stagingId });
    await stageSnapshotSources(staging, meta, sourceFiles, sourceRoot);
    await syncEmbeddingJobDirectory(staging);
    try {
      await fs.rename(staging, snapshot);
    } catch (error) {
      // Another capture may have published the same generation first.
      if (await hasCapturedSources(snapshot, generation)) return;
      throw error;
    }
    await syncEmbeddingJobDirectory(slot);
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

// In-place analysis can mutate even a generation-named DB. A reflink (or
// independent copy) freezes its bytes. A hard link would share later writes.
export async function copySnapshotFile(source: string, target: string) {
  if (!(await fs.lstat(source)).isFile())
    throw new Error('Expected a regular embedding snapshot input');
  const temporary = path.join(path.dirname(target), '.copy-' + randomUUID());
  try {
    await fs.copyFile(source, temporary, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
    const file = await fs.open(temporary, 'r+');
    try {
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.rename(temporary, target);
    await syncEmbeddingJobDirectory(path.dirname(target));
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function* deferredSnapshots(slot: string, requireAll = false) {
  for (const entry of await fs.readdir(slot, { withFileTypes: true })) {
    if (!entry.name.startsWith(PREFIX)) continue;
    const id = entry.name.slice(PREFIX.length);
    if (!entry.isDirectory() || !GENERATION.test(id)) {
      if (requireAll) throw new Error('Unverified deferred snapshot directory; artifacts retained');
      continue;
    }
    yield { id, snapshot: deferredSnapshotPath(slot, id) };
  }
}

// GC must never wait for a worker that is itself waiting to publish to the slot.
async function trySnapshotLock(snapshot: string, requireAll = false) {
  await embeddingJobDirectory(snapshot);
  try {
    const lock = await acquireIndexLock(snapshot, { sweep: false, timeoutMs: 1 });
    requireExclusiveIndexLock(lock, 'Cannot verify snapshot ownership for cleanup');
    return lock;
  } catch (error) {
    if (!(error instanceof IndexLockTimeoutError)) throw error;
    if (requireAll)
      throw new Error('Deferred embedding worker is still active; retry dropping embeddings later');
    return undefined;
  }
}

export async function hasActiveDeferredWorker(slot: string): Promise<boolean> {
  for await (const { snapshot } of deferredSnapshots(slot)) {
    const lock = await trySnapshotLock(snapshot);
    if (!lock) return true;
    lock.release();
  }
  return false;
}

const STALE_TMP_CAPTURE_MS = 6 * 60 * 60 * 1000;

async function isStaleCaptureTmp(full: string): Promise<boolean> {
  try {
    const stat = await fs.stat(full);
    return Date.now() - stat.mtimeMs >= STALE_TMP_CAPTURE_MS;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Remove staging directories left by a killed capture. Their names carry only
 * a random ID, so age is the sole evidence that no capture still owns them. */
export async function cleanupOrphanTmpSnapshots(slot: string): Promise<void> {
  for (const entry of await fs.readdir(slot, { withFileTypes: true })) {
    if (!entry.name.startsWith(TMP_PREFIX) || !entry.isDirectory()) continue;
    const full = path.join(slot, entry.name);
    if (await isStaleCaptureTmp(full)) await fs.rm(full, { recursive: true, force: true });
  }
}

/** Rename before deleting, so a snapshot is either whole or gone. On Windows a
 * busy file fails the rename and the pending work stays resumable. Files that
 * cannot be deleted afterwards keep a staging name for the orphan cleanup. */
async function removeDeferredSnapshotDir(snapshot: string): Promise<void> {
  const removed = path.join(path.dirname(snapshot), TMP_PREFIX + randomUUID());
  await fs.rename(snapshot, removed);
  try {
    await fs.rm(removed, { recursive: true, force: true });
  } catch (error) {
    logger.warn(
      { err: error },
      'Could not delete a removed embedding snapshot; cleanup will retry',
    );
  }
}

async function verifySnapshotOwner(snapshot: string, id: string, requireAll: boolean) {
  try {
    await assertSnapshotOwner(snapshot, id);
    return true;
  } catch (error) {
    if (requireAll)
      throw new Error('Cannot verify deferred snapshot owner; artifacts retained', {
        cause: error,
      });
    logger.warn({ err: error, snapshot }, 'Retaining a deferred snapshot without a verified owner');
    return false;
  }
}

/** Only space-backed jobs can prove compatibility across graph generations. */
async function reusableWork(
  snapshot: string,
  id: string,
  vectorIdentity: string,
): Promise<{ reusableJob?: RepoMeta['embeddingJob']; paidNodes: number }> {
  const previous = await loadMeta(snapshot);
  const job = previous?.embeddingJob;
  if (
    !job?.spaceKey ||
    job.graphGeneration !== id ||
    previous?.graphGeneration?.id !== id ||
    previous.deferredVectorIdentity !== vectorIdentity
  )
    return { paidNodes: 0 };
  const progress = await readEmbeddingJobProgress(snapshot, previous);
  return {
    reusableJob: job,
    paidNodes: (progress?.completedNodes ?? 0) + (progress?.reusedNodes ?? 0),
  };
}

/** Yields superseded snapshots, most completed paid work first. A consumer holds
 * every worker lease until it finishes, and an explicit drop must first acquire
 * and verify the entire set. The consumer still validates artifact ownership,
 * the manifest and exact inputs. */
export async function* previousDeferredSnapshots(
  slot: string,
  keep: string | undefined,
  vectorIdentity?: string,
  requireAll = false,
) {
  const locks: IndexLockHandle[] = [];
  const found: ({ snapshot: string } & Awaited<ReturnType<typeof reusableWork>>)[] = [];
  try {
    for await (const { id, snapshot } of deferredSnapshots(slot, requireAll)) {
      if (id === keep) continue;
      const lock = await trySnapshotLock(snapshot, requireAll);
      if (!lock) continue;
      locks.push(lock);
      if (!(await verifySnapshotOwner(snapshot, id, requireAll))) continue;
      const work =
        keep && vectorIdentity && !requireAll
          ? await reusableWork(snapshot, id, vectorIdentity)
          : { paidNodes: 0 };
      found.push({ snapshot, ...work });
    }
    found.sort((a, b) => b.paidNodes - a.paidNodes);
    for (const { snapshot, reusableJob } of found) yield { snapshot, reusableJob };
  } finally {
    for (const lock of locks) lock.release();
  }
}

export async function validateDeferredSnapshots(
  slot: string,
  keep: string | undefined,
  requireAll = false,
  vectorIdentity?: string,
) {
  for await (const _entry of previousDeferredSnapshots(slot, keep, vectorIdentity, requireAll)) {
    // Validation only: previousDeferredSnapshots performs the ownership and
    // lock checks. Deletion is deferred by the caller.
  }
}

export async function reclaimDeferredSnapshots(
  slot: string,
  keep: string | undefined,
  requireAll = false,
  vectorIdentity?: string,
) {
  // A new worker salvages one artifact. Each snapshot also holds a full graph
  // copy, so keeping more than the most complete one grows with every rebuild.
  let kept = false;
  for await (const { snapshot, reusableJob } of previousDeferredSnapshots(
    slot,
    keep,
    vectorIdentity,
    requireAll,
  )) {
    if (reusableJob && !kept) kept = true;
    else await removeDeferredSnapshotDir(snapshot);
  }
}

/** Before removing an entire branch slot, exclude new worker admissions and
 * check existing snapshot users, whose computation outlives the slot lock. */
export async function removeIdleBranchDirectory(
  directory: string,
  validated?: { realSlot: string; dev: number | bigint; ino: number | bigint },
): Promise<void> {
  let expected = validated;
  try {
    const stat = await fs.lstat(directory);
    if (expected && (!stat.isDirectory() || stat.dev !== expected.dev || stat.ino !== expected.ino))
      throw new Error(`Branch index directory changed during cleanup: ${directory}`);
    if (!stat.isDirectory()) {
      await fs.rm(directory, { force: true });
      return;
    }
    expected ??= { realSlot: await fs.realpath(directory), dev: stat.dev, ino: stat.ino };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  // The file-backed workload lock is inside the directory being removed.
  // Keep writer admission closed independently until rm and both releases
  // finish, so a new writer cannot recreate the slot mid-retirement.
  const gate = await acquireBranchAdmissionLock(directory, { timeoutMs: 1 });
  try {
    // Another cleanup may have removed/recreated this slot while we waited.
    // Do not let acquiring its file-backed workload lock resurrect it.
    try {
      const current = await fs.lstat(directory);
      if (!current.isDirectory() || current.dev !== expected.dev || current.ino !== expected.ino)
        throw new Error(`Branch index directory changed during cleanup: ${directory}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const lock = await acquireIndexLock(directory, { sweep: false, timeoutMs: 1 });
    try {
      requireExclusiveIndexLock(lock, 'Cannot verify ownership before branch cleanup');
      const finishRetirement = await acquireFileLock(branchRetirementLock(directory));
      try {
        if (
          (await hasActiveDeferredWorker(directory)) ||
          (await activeDeferredReaders(directory)).length
        )
          throw new Error('Deferred embedding snapshot is in use; retry branch cleanup later');
        // The locks protect cooperating workers. Recheck the validated path and
        // directory identity after the last reader scan and before removal.
        const realSlot = await fs.realpath(directory);
        const current = await fs.lstat(directory);
        if (
          path.relative(expected.realSlot, realSlot) !== '' ||
          !current.isDirectory() ||
          current.dev !== expected.dev ||
          current.ino !== expected.ino
        )
          throw new Error(`Branch index directory changed during cleanup: ${directory}`);
        await fs.rm(directory, { recursive: true, force: true });
      } finally {
        await finishRetirement();
      }
    } finally {
      lock.release();
    }
  } finally {
    gate.release();
  }
}
