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
import { loadMeta, type RepoMeta } from './repo-meta.js';

const PREFIX = 'embedding-snapshot.';
const TMP_PREFIX = '.tmp-embedding-snapshot.';
const GENERATION = /^[a-f0-9]{32}$/;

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
) {
  const source = path.join(staging, 'source');
  await fs.mkdir(source);
  const directories = new Set([source]);
  if (contentRetentionFromMeta(meta) !== 'full') {
    await syncEmbeddingJobDirectory(source);
    return;
  }
  const repo = await fs.realpath(meta.repoPath);
  for (const relative of sourceFiles ?? Object.keys(meta.fileHashes ?? {})) {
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
  }
  for (const directory of directories) await syncEmbeddingJobDirectory(directory);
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
) {
  const snapshot = deferredSnapshotPath(slot, generation);
  if (await hasCapturedSources(snapshot, generation)) return;
  const stagingId = randomUUID();
  // Keep staging outside the embedding-snapshot.* scan so GC/drop cannot
  // reclaim a live capture by matching its temporary directory name.
  const staging = path.join(slot, '.tmp-embedding-snapshot.' + stagingId);
  await fs.mkdir(staging, { mode: 0o700 });
  try {
    await writeEmbeddingJobRecord(staging, 'snapshot.json', { version: 1, generation, stagingId });
    await stageSnapshotSources(staging, meta, sourceFiles);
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

/** Remove orphan .tmp-embedding-snapshot.* directories that have no
 * corresponding published snapshot. Safe to call during analyze/maintenance. */
export async function cleanupOrphanTmpSnapshots(slot: string): Promise<void> {
  const entries = await fs.readdir(slot, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.name.startsWith(TMP_PREFIX)) continue;
    if (!entry.isDirectory()) continue;
    const stagingId = entry.name.slice(TMP_PREFIX.length);
    // Check if a published snapshot with this generation exists.
    const generationMatch = GENERATION.test(stagingId);
    if (!generationMatch) {
      // Live captures use random non-generation staging IDs (UUIDs with dashes).
      // Leave recent ones alone; reclaim clearly stale crash leftovers.
      const full = path.join(slot, entry.name);
      try {
        const stat = await fs.stat(full);
        if (Date.now() - stat.mtimeMs < 6 * 60 * 60 * 1000) continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      await fs.rm(full, { recursive: true, force: true });
      continue;
    }
    // Generation-shaped tmp dir: only remove when no published snapshot exists.
    const published = deferredSnapshotPath(slot, stagingId);
    try {
      await fs.access(published);
      continue;
    } catch {
      // No published snapshot; this .tmp- directory is orphaned.
    }
    await fs.rm(path.join(slot, entry.name), { recursive: true, force: true });
  }
}

async function removeDeferredSnapshotDir(snapshot: string): Promise<void> {
  await fs.rm(path.join(snapshot, 'source'), { recursive: true, force: true });
  let entries: string[] = [];
  try {
    entries = await fs.readdir(snapshot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (entry === 'snapshot.json') continue;
    await fs.rm(path.join(snapshot, entry), { recursive: true, force: true });
  }
  await fs.rm(path.join(snapshot, 'snapshot.json'), { force: true });
  await fs.rm(snapshot, { recursive: true, force: true });
}

/** A consumer holds the worker lease until it finishes processing the entry.
 * Explicit drops must first acquire and verify the entire set. */
async function* lockedSnapshots(slot: string, keep: string | undefined, requireAll: boolean) {
  const verified: { id: string; snapshot: string; lock: IndexLockHandle }[] = [];
  try {
    for await (const entry of deferredSnapshots(slot, requireAll)) {
      if (entry.id === keep) continue;
      const lock = await trySnapshotLock(entry.snapshot, requireAll);
      if (!lock) continue;
      if (requireAll) verified.push({ ...entry, lock });
      try {
        const owned = await verifySnapshotOwner(entry.snapshot, entry.id, requireAll);
        if (owned && !requireAll) yield entry;
      } finally {
        if (!requireAll) lock.release();
      }
    }
    for (const { id, snapshot } of verified) yield { id, snapshot };
  } finally {
    for (const { lock } of verified) lock.release();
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

/** Only space-backed jobs can prove compatibility across graph generations.
 * The consumer still validates artifact ownership, the manifest and exact inputs. */
export async function* previousDeferredSnapshots(
  slot: string,
  keep: string | undefined,
  vectorIdentity?: string,
  requireAll = false,
) {
  for await (const { id, snapshot } of lockedSnapshots(slot, keep, requireAll)) {
    const previous = keep && vectorIdentity && !requireAll ? await loadMeta(snapshot) : null;
    const job = previous?.embeddingJob;
    const compatible =
      job?.spaceKey &&
      job.graphGeneration === id &&
      previous?.graphGeneration?.id === id &&
      previous.deferredVectorIdentity === vectorIdentity;
    yield { snapshot, reusableJob: compatible ? job : undefined };
  }
}

export async function validateDeferredSnapshots(
  slot: string,
  keep: string | undefined,
  requireAll = false,
  vectorIdentity?: string,
) {
  for await (const _entry of previousDeferredSnapshots(slot, keep, vectorIdentity, requireAll)) {
    // Validation only: previousDeferredSnapshots/lockedSnapshots perform
    // ownership and lock checks. Deletion is deferred by the caller.
  }
}

export async function reclaimDeferredSnapshots(
  slot: string,
  keep: string | undefined,
  requireAll = false,
  vectorIdentity?: string,
) {
  for await (const { snapshot, reusableJob } of previousDeferredSnapshots(
    slot,
    keep,
    vectorIdentity,
    requireAll,
  )) {
    if (!reusableJob) await removeDeferredSnapshotDir(snapshot);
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
