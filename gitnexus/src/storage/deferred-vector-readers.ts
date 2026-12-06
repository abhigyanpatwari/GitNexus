import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { embeddingJobDirectory } from './embedding-job.js';
import { acquireFileLock, FileLockBusyError } from './file-lock.js';
import { loadMeta, isMissingFilesystemError } from './repo-meta.js';
import type { RepoMeta } from './repo-meta.js';

const READERS = 'embedding-readers';
const PIN = /^(shared|lbug\.generation\.[a-f0-9]{32})-([a-f0-9]{64})-[a-f0-9-]{36}$/;

/** Announce before re-reading the current pointer. GC only retires old
 * generations after changing that pointer, so a late admission observes the
 * new graph, while a successfully admitted reader is visible to its sweep. */
export async function pinDeferredVector(
  slot: string,
  meta: RepoMeta,
  open: () => Promise<void>,
): Promise<(() => Promise<void>) | undefined> {
  const artifact = meta.vectorGeneration?.artifactIdentity ?? meta.vectorGeneration?.identity;
  const graph = /^lbug\.generation\.[a-f0-9]{32}$/.test(meta.graphPath ?? '')
    ? meta.graphPath
    : 'shared';
  const name = `${graph}-${artifact}-${randomUUID()}`;
  if (!PIN.test(name)) throw new Error('Invalid deferred vector read reference');
  const dir = path.join(slot, READERS);
  let release;
  try {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await embeddingJobDirectory(dir);
    release = await acquireFileLock(path.join(dir, name));
  } catch (error) {
    // Read-only consumers still pin the open native database. A race retiring
    // its pathname before open is handled by rechecking the graph on ENOENT.
    if (!['EROFS', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? ''))
      throw error;
    // The native pool pin holds this inode even if another process later unlinks it.
    // Admit the read only after the database is open, including on read-only mounts.
    await open();
    return async () => {};
  }
  const live = await loadMeta(slot);
  if (
    live?.graphGeneration?.id === meta.graphGeneration?.id &&
    live?.vectorGeneration?.identity === meta.vectorGeneration?.identity &&
    live?.vectorGeneration?.artifactIdentity === meta.vectorGeneration?.artifactIdentity &&
    !live?.embeddingDeferred &&
    !live?.incrementalInProgress
  ) {
    try {
      await open();
      return release;
    } catch (error) {
      await release();
      throw error;
    }
  }
  await release();
  return undefined;
}

export async function activeDeferredReaders(
  slot: string,
): Promise<{ graph: string; artifact: string }[]> {
  let dir;
  try {
    dir = await embeddingJobDirectory(path.join(slot, READERS));
  } catch (error) {
    if (isMissingFilesystemError(error)) return [];
    throw error;
  }
  const readers = [];
  for (const name of await fs.readdir(dir)) {
    const match = PIN.exec(name);
    if (!match) continue;
    try {
      const release = await acquireFileLock(path.join(dir, name));
      await release();
    } catch (error) {
      if (!(error instanceof FileLockBusyError)) throw error;
      readers.push({ graph: match[1], artifact: match[2] });
    }
  }
  return readers;
}
