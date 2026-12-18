import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { embeddingJobDirectory } from './embedding-job.js';
import { acquireFileLock, FileLockBusyError } from './file-lock.js';
import { loadMeta, isMissingFilesystemError } from './repo-meta.js';
import { sharedMemberRetirementLock } from './analysis-slot-lock.js';
import { storeRootOfCheckoutSlot } from './shared-store.js';
import type { RepoMeta } from './repo-meta.js';

const READERS = 'embedding-readers';
const PIN = /^(shared|lbug\.generation\.[a-f0-9]{32})-([a-f0-9]{64})-[a-f0-9-]{36}$/;

// The retirement lock lives outside the slot so readers can observe it until
// recursive removal completes. Only cleanup takes it on the normal path.
export function branchRetirementLock(slot: string): string {
  const id = createHash('sha256').update(path.basename(slot)).digest('hex');
  return path.join(path.dirname(slot), '.retire-' + id);
}

// Branch deletion also needs to exclude vector readers. Flat slots only drop
// their contents, so their lock can stay inside the writable slot directory.
export function vectorRetirementLock(slot: string): string {
  return path.basename(path.dirname(slot)) === 'branches'
    ? branchRetirementLock(slot)
    : path.join(slot, '.retire-vectors');
}

async function retirementLockIsHeld(lock: string): Promise<boolean> {
  try {
    await fs.lstat(lock);
  } catch (error) {
    if (isMissingFilesystemError(error)) return false;
    throw error;
  }
  // An interrupted cleanup can leave an owner file. Reuse normal stale-owner recovery.
  try {
    const release = await acquireFileLock(lock, { createParent: false });
    await release();
    return false;
  } catch (error) {
    if (error instanceof FileLockBusyError || isReadOnly(error)) return true;
    if (isMissingFilesystemError(error)) return false;
    throw error;
  }
}

async function branchIsRetiring(slot: string): Promise<boolean> {
  const directory = path.resolve(slot);
  const parent = path.dirname(directory);
  const member = path.basename(parent) === 'branches' ? path.dirname(parent) : directory;
  const storeRoot = storeRootOfCheckoutSlot(member);
  if (storeRoot && (await retirementLockIsHeld(sharedMemberRetirementLock(storeRoot, member))))
    return true;
  return retirementLockIsHeld(vectorRetirementLock(slot));
}

function isReadOnly(error: unknown): boolean {
  return ['EROFS', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '');
}

export async function vectorReadIsCurrent(slot: string, meta: RepoMeta): Promise<boolean> {
  const live = await loadMeta(slot);
  return Boolean(
    live?.vectorGeneration &&
    meta.vectorGeneration &&
    live.graphGeneration?.id === meta.graphGeneration?.id &&
    live.vectorGeneration.identity === meta.vectorGeneration.identity &&
    (live.vectorGeneration.artifactIdentity ?? live.vectorGeneration.identity) ===
      (meta.vectorGeneration.artifactIdentity ?? meta.vectorGeneration.identity) &&
    !live.embeddingDeferred &&
    !live.embeddingSkipped &&
    !live.incrementalInProgress &&
    !live.graphWriteCollapsed &&
    !(await branchIsRetiring(slot)),
  );
}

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
  if (await branchIsRetiring(slot)) return undefined;
  const dir = path.join(slot, READERS);
  let release: (() => Promise<void>) | undefined;
  try {
    try {
      // Create only the reader child, never its parent slot. If retirement
      // removed that parent after admission, mkdir fails with ENOENT rather
      // than resurrecting the member (even after the retirement gate releases).
      await fs.mkdir(dir, { mode: 0o700, recursive: false }).catch((error) => {
        if (error.code !== 'EEXIST') throw error;
      });
      await embeddingJobDirectory(dir);
      release = await acquireFileLock(path.join(dir, name), { createParent: false });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EROFS') {
        // A read-only filesystem cannot be mutated by cleanup either, so the
        // point-in-time checks below are sufficient without a writable pin.
      } else if (code === 'EACCES' || code === 'EPERM') {
        // Permission errors do not prove cleanup is impossible; without a pin
        // activeDeferredReaders() cannot see this reader.
        return undefined;
      } else {
        throw error;
      }
    }
    if (!(await vectorReadIsCurrent(slot, meta))) return undefined;
    await open();
    // Without a writable pin, validate the opened native handle against the
    // live pointer again. The caller holds the pool pin throughout the query.
    if (!release && !(await vectorReadIsCurrent(slot, meta))) return undefined;
    const held = release;
    release = undefined;
    return held ?? (async () => {});
  } catch (error) {
    if (isMissingFilesystemError(error) && !(await vectorReadIsCurrent(slot, meta)))
      return undefined;
    throw error;
  } finally {
    await release?.();
  }
}

export async function activeDeferredReaders(
  slot: string,
): Promise<{ graph: string; artifact: string }[]> {
  let dir: string;
  let names: string[];
  try {
    dir = await embeddingJobDirectory(path.join(slot, READERS));
    names = await fs.readdir(dir);
  } catch (error) {
    if (isMissingFilesystemError(error)) return [];
    throw error;
  }
  const readers = [];
  for (const name of names) {
    const match = PIN.exec(name);
    if (!match) continue;
    try {
      const release = await acquireFileLock(path.join(dir, name), { createParent: false });
      await release();
    } catch (error) {
      if (isMissingFilesystemError(error)) continue;
      if (!(error instanceof FileLockBusyError)) throw error;
      readers.push({ graph: match[1], artifact: match[2] });
    }
  }
  return readers;
}
