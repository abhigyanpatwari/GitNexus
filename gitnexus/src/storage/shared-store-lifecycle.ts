/**
 * Store-wide locking and reference-counted cleanup for the shared sibling
 * store (#3352).
 *
 * A commit graph is live while any member checkout slot's metadata records
 * it as `graphPath`. `reclaimSharedStore` deletes every commit graph with no
 * reference, and the whole store once no member and no commit graph remain.
 * It runs under the store's publish lock, so a concurrent analyze that is
 * publishing or pointing at a graph is never raced.
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { acquireIndexLock, requireExclusiveIndexLock, type IndexLockHandle } from './index-lock.js';
import {
  acquireBranchAdmissionLock,
  sharedMemberGatePath,
  sharedMemberRetirementLock,
} from './analysis-slot-lock.js';
import { acquireFileLock } from './file-lock.js';
import {
  canonicalizePath,
  findRegistryEntryByRepoPath,
  readRegistryStrictIfPresent,
  registryPathEquals,
  withRegisteredCheckout,
  type RegistryEntry,
} from './repo-manager.js';
import { requireDeletableStoragePath } from './storage-resolver.js';
import { isMissingFilesystemError, loadMeta, type RepoMeta } from './repo-meta.js';
import {
  SHARED_STORE_POINTER,
  storeRootOfCheckoutSlot,
  type SharedStoreLayout,
} from './shared-store.js';
import { GITNEXUS_DIR, INDEX_METADATA_FILE, LEGACY_METADATA_FILE } from './storage-constants.js';

type StoreRoot = Pick<SharedStoreLayout, 'root'>;

/**
 * Serialize one kind of store-wide write (`publish`, `cache`) across
 * checkouts. Each checkout's own slot is already covered by its index lock.
 */
export const withStoreLock = async <T>(
  layout: StoreRoot,
  name: 'publish' | 'cache',
  fn: () => Promise<T>,
): Promise<T> => {
  const lockDir = path.join(layout.root, 'locks', name);
  await fs.mkdir(lockDir, { recursive: true });
  const lock = await acquireIndexLock(lockDir);
  try {
    requireExclusiveIndexLock(lock, `Cannot acquire the shared-store ${name} lock at ${lockDir}.`);
    return await fn();
  } finally {
    lock.release();
  }
};

export interface ReclaimResult {
  /** Commit graph directories deleted. */
  removed: string[];
  /** Unreferenced commit graphs that could not be deleted (for example, open on Windows). */
  kept: string[];
  /** Member slots dropped by garbage collection. */
  droppedMembers: string[];
  /** Orphaned member slots garbage collection could not delete; still counted as members. */
  keptMembers: string[];
  /** The store root was deleted because nothing remained. */
  storeRemoved: boolean;
}

const listDir = (dir: string): Promise<string[]> => fs.readdir(dir).catch(() => [] as string[]);

/**
 * Listing for reclaim decisions: only a missing directory is empty. Any other
 * read error aborts, because treating an unreadable `checkouts/` as "no
 * members" would delete every commit graph as unreferenced.
 */
const listDirStrict = (dir: string): Promise<string[]> =>
  fs.readdir(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return [] as string[];
    throw err;
  });

/**
 * Slot metadata for reclaim decisions, read like `loadMeta` (the legacy
 * mirror only when `gitnexus.json` is absent). Only absent metadata means "no
 * reference"; an unreadable or unparseable file aborts, because `loadMeta`'s
 * null there would delete the commit graph the slot still points at.
 */
const loadMetaStrict = async (slot: string): Promise<RepoMeta | null> => {
  for (const file of [INDEX_METADATA_FILE, LEGACY_METADATA_FILE]) {
    const metaPath = path.join(slot, file);
    let raw: string;
    try {
      raw = await fs.readFile(metaPath, 'utf-8');
    } catch (err) {
      if (isMissingFilesystemError(err)) continue;
      throw new Error(`Cannot read ${metaPath}: ${(err as Error).message}`, { cause: err });
    }
    try {
      return JSON.parse(raw) as RepoMeta;
    } catch (err) {
      throw new Error(`Cannot parse ${metaPath}: ${(err as Error).message}`, { cause: err });
    }
  }
  return null;
};

/** Each branch owns its own publication and vector work under the member's
 * ordinary slot lock. Never follow a symlink while deciding what to collect. */
async function memberMetadataDirectories(slot: string): Promise<string[]> {
  const directories = [slot];
  const branches = path.join(slot, 'branches');
  try {
    const stat = await fs.lstat(branches);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error('Cannot collect a shared member with an unverified branches directory');
    for (const entry of await fs.readdir(branches, { withFileTypes: true })) {
      if (entry.isSymbolicLink())
        throw new Error('Cannot collect a shared member with a symlinked branch');
      if (entry.isDirectory() && !entry.name.startsWith('.'))
        directories.push(path.join(branches, entry.name));
    }
  } catch (error) {
    if (!isMissingFilesystemError(error)) throw error;
  }
  return directories;
}

/** Exclude writers and new readers while GC or --no-share inspects a member.
 * The external gates must outlive the file locks removed with the slot. */
export async function acquireSharedMemberRetirement(
  storeRoot: string,
  slot: string,
  timeoutMs?: number,
) {
  const options = { timeoutMs, sweep: false };
  const gate = await acquireIndexLock(sharedMemberGatePath(storeRoot, slot), options);
  const locks: IndexLockHandle[] = [];
  const releaseSlots = () => {
    for (const lock of locks.reverse()) lock.release();
  };
  try {
    requireExclusiveIndexLock(gate, `Cannot acquire the shared member gate at ${slot}.`);
    // Check each directory under its admission gate before a file-backed
    // lock can recreate it. Never sweep a prepared graph during inspection.
    if (!(await fs.lstat(slot)).isDirectory())
      throw new Error(`Cannot verify shared member directory at ${slot}.`);
    const member = await acquireIndexLock(slot, options);
    locks.push(member);
    requireExclusiveIndexLock(member, `Cannot acquire the index lock at ${slot}.`);
    const directories = await memberMetadataDirectories(slot);
    for (const branch of directories.slice(1)) {
      locks.push(await acquireBranchAdmissionLock(branch, { timeoutMs: 1 }));
      if (!(await fs.lstat(branch)).isDirectory())
        throw new Error(`Cannot verify branch directory at ${branch}.`);
      const lock = await acquireIndexLock(branch, { timeoutMs: 1, sweep: false });
      locks.push(lock);
      requireExclusiveIndexLock(lock, `Cannot acquire the index lock at ${branch}.`);
    }
    const releaseReaders = await acquireFileLock(sharedMemberRetirementLock(storeRoot, slot));
    const releaseGates = async () => {
      try {
        await releaseReaders();
      } finally {
        gate.release();
      }
    };
    return { directories, releaseSlots, releaseGates };
  } catch (error) {
    releaseSlots();
    gate.release();
    throw error;
  }
}

async function directoryHasRetainedAnalysis(directory: string): Promise<boolean> {
  try {
    await fs.lstat(path.join(directory, 'analysis-publication.json'));
    return true;
  } catch (error) {
    if (!isMissingFilesystemError(error)) throw error;
  }
  const { hasActiveDeferredWorker } = await import('./deferred-embedding-snapshot.js');
  if (await hasActiveDeferredWorker(directory)) return true;
  const { activeDeferredReaders } = await import('./deferred-vector-readers.js');
  if ((await activeDeferredReaders(directory)).length) return true;
  const metadata = await loadMetaStrict(directory);
  if (
    metadata &&
    (metadata.embeddingDeferred ||
      Object.hasOwn(metadata, 'embeddingJob') ||
      Object.hasOwn(metadata, 'embeddingCheckpoint') ||
      Object.hasOwn(metadata, 'legacyVectorSource'))
  )
    return true;
  return false;
}

/** The writer releases its lock before an exit-only supervisor reacquires it.
 * Its durable intent still owns the files throughout that gap and a restart.
 * A malformed receipt is retained evidence, never permission to delete it.
 * Undefined means the member has already disappeared during inspection. */
async function hasRetainedAnalysis(slot: string): Promise<boolean | undefined> {
  for (const directory of await memberMetadataDirectories(slot)) {
    try {
      if (await directoryHasRetainedAnalysis(directory)) return true;
    } catch (error) {
      // Another cleanup may remove an enumerated directory before inspection.
      // Missing evidence within a still-present slot must still abort collection.
      if (!isMissingFilesystemError(error)) throw error;
      const disappeared = await fs.lstat(directory).then(
        () => false,
        (err: NodeJS.ErrnoException) => err.code === 'ENOENT',
      );
      if (!disappeared) throw error;
      // Do not enqueue a removed member: acquiring its lock could recreate it.
      if (directory === slot) return undefined;
    }
  }
  // Reader and metadata probes can return empty results when the member
  // disappears mid-scan rather than throwing. Distinguish that from an
  // existing member without retained work before enqueueing it for GC.
  return fs.lstat(slot).then(
    () => false,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    },
  );
}

/**
 * Member slots that no registry entry uses any more: the checkout directory is
 * gone, or its entry moved elsewhere (`--no-share`, sharing turned off). The
 * registry is the membership record for opted-in clones and for a main
 * checkout whose last worktree was removed, so identity alone cannot decide.
 * A slot with no attributable `repoPath` is never collected. An unreadable
 * registry aborts; without a registry file only slots whose checkout is gone
 * are collected.
 */
const orphanMembers = async (slots: string[]): Promise<Set<string>> => {
  const entries = await readRegistryStrictIfPresent();
  const orphans = new Set<string>();
  for (const slot of slots) {
    const meta = await loadMeta(slot);
    if (!meta?.repoPath) continue;
    if (!existsSync(meta.repoPath)) {
      if ((await hasRetainedAnalysis(slot)) === false) orphans.add(slot);
      continue;
    }
    if (!entries) continue;
    const entry = findRegistryEntryByRepoPath(entries, meta.repoPath);
    if (
      !entry ||
      !registryPathEquals(canonicalizePath(entry.storagePath), canonicalizePath(slot))
    ) {
      if ((await hasRetainedAnalysis(slot)) === false) orphans.add(slot);
    }
  }
  return orphans;
};

/**
 * Reclaim with the store's publish lock already held. Analyze calls this right
 * after publishing so graphs a checkout stopped using are deleted at once
 * (KTD7), and slot pointers written under the same lock are always counted.
 */
export const reclaimSharedStoreLocked = async (
  storeRootInput: string,
  opts: { gc?: boolean; dryRun?: boolean } = {},
): Promise<ReclaimResult> => {
  // Absolute, so commit dirs compare equal to the resolved graphPath parents
  // even when GITNEXUS_HOME is relative.
  const storeRoot = path.resolve(storeRootInput);
  const result: ReclaimResult = {
    removed: [],
    kept: [],
    droppedMembers: [],
    keptMembers: [],
    storeRemoved: false,
  };
  const checkoutsDir = path.join(storeRoot, 'checkouts');
  const commitsDir = path.join(storeRoot, 'commits');
  const referenced = new Set<string>();
  const heldGates: (() => Promise<void>)[] = [];
  try {
    let slots = (await listDirStrict(checkoutsDir)).map((name) => path.join(checkoutsDir, name));
    if (opts.gc) {
      const orphans = await orphanMembers(slots);
      for (const slot of [...orphans]) {
        // An analyze holds its slot's index lock until it has registered the
        // checkout, so a slot that is seeded but not yet registered is busy,
        // not orphaned. Judge (and, unless previewing, delete) only a slot
        // whose lock is free, so the preview matches what --force would do.
        const retirement = await acquireSharedMemberRetirement(storeRoot, slot, 1).catch(
          () => undefined,
        );
        if (!retirement) {
          orphans.delete(slot);
          continue;
        }
        let deleting = false;
        try {
          // Recheck durable work under ownership before deleting anything.
          if (!(await orphanMembers([slot])).has(slot)) {
            orphans.delete(slot);
            continue;
          }
          if (!opts.dryRun) {
            try {
              deleting = true;
              await fs.rm(slot, { recursive: true, force: true });
            } catch {
              // Like an undeletable graph below: keep it for the next collection
              // rather than abort every store after this one. It stays a member,
              // so whatever graph it still names is kept too.
              orphans.delete(slot);
              result.keptMembers.push(slot);
              continue;
            }
          }
          result.droppedMembers.push(slot);
        } finally {
          retirement.releaseSlots();
          // An attempted removal can leave a partially deleted member. Only
          // those attempts need exclusion through graph and store deletion.
          if (deleting) heldGates.push(retirement.releaseGates);
          else await retirement.releaseGates();
        }
      }
      slots = slots.filter((slot) => !orphans.has(slot));
    }
    for (const slot of slots) {
      for (const directory of await memberMetadataDirectories(slot)) {
        const graphPath = (await loadMetaStrict(directory))?.graphPath;
        if (graphPath) referenced.add(path.dirname(path.resolve(directory, graphPath)));
      }
    }

    for (const name of await listDirStrict(commitsDir)) {
      const dir = path.join(commitsDir, name);
      if (referenced.has(dir)) continue;
      if (opts.dryRun) {
        if (!name.startsWith('.')) result.removed.push(dir);
        continue;
      }
      try {
        await fs.rm(dir, { recursive: true, force: true });
        if (!name.startsWith('.')) result.removed.push(dir);
      } catch {
        // Windows refuses to delete a file another process has open (an MCP
        // reader). Keep it for the next reclaim instead of failing the caller.
        if (!name.startsWith('.')) result.kept.push(dir);
      }
    }

    const isEmpty = async (): Promise<boolean> =>
      (await listDirStrict(checkoutsDir)).length + (await listDirStrict(commitsDir)).length === 0;
    if (!opts.dryRun && (await isEmpty())) {
      // Also hold the cache lock (publish -> cache, the only nesting order) so
      // a member saving caches cannot lose them, then re-check: a new member's
      // slot may have appeared while waiting. The lock directories live inside
      // the store; removing them while held is safe on POSIX and is retried on
      // the next reclaim elsewhere.
      await withStoreLock({ root: storeRoot }, 'cache', async () => {
        if (!(await isEmpty())) return;
        await fs
          .rm(storeRoot, { recursive: true, force: true })
          .then(() => {
            result.storeRemoved = true;
          })
          .catch(() => {});
      });
    }
    return result;
  } finally {
    await Promise.all(heldGates.map((release) => release()));
  }
};

/**
 * Delete unreferenced commit graphs, stale publish staging, and — with `gc` —
 * member slots no registry entry uses. Removes the store itself when nothing
 * remains.
 */
export const reclaimSharedStore = async (
  storeRoot: string,
  opts: { gc?: boolean; dryRun?: boolean } = {},
): Promise<ReclaimResult> => {
  if (!existsSync(storeRoot)) {
    return { removed: [], kept: [], droppedMembers: [], keptMembers: [], storeRemoved: false };
  }
  return withStoreLock({ root: storeRoot }, 'publish', () =>
    reclaimSharedStoreLocked(storeRoot, opts),
  );
};

/**
 * After a storage slot was deleted: reclaim its store when it was a shared
 * checkout slot. No-op for any other storage path. Never throws — the slot
 * deletion already succeeded and reclaim is retried by the next clean.
 */
export const reclaimAfterSlotRemoval = async (
  storagePath: string,
): Promise<ReclaimResult | null> => {
  const storeRoot = storeRootOfCheckoutSlot(storagePath);
  if (!storeRoot) return null;
  try {
    return await reclaimSharedStore(storeRoot);
  } catch {
    return null;
  }
};

/** Records in a checkout slot how its private graph was copied from a shared one. */
export const GRAPH_CLONE_MARKER = 'graph-clone';
export type GraphCloneKind = 'copy-on-write' | 'copy';

/** How the slot's private graph was copied, or null when it was built, not copied. */
export const readGraphCloneKind = async (storagePath: string): Promise<GraphCloneKind | null> => {
  const text = await fs
    .readFile(path.join(storagePath, GRAPH_CLONE_MARKER), 'utf-8')
    .catch(() => null);
  return text === 'copy-on-write' || text === 'copy' ? text : null;
};

/** Whether a checkout slot reads a shared commit graph or its own private graph. */
export const describeSharedGraph = (
  graphPath: string,
  storagePath: string,
): 'shared' | 'private' =>
  path.dirname(path.resolve(graphPath)) === path.resolve(storagePath) ? 'private' : 'shared';

/** Files a shared checkout keeps in `<checkout>/.gitnexus`; everything else there is legacy. */
const POINTER_DIR_KEEP = new Set([SHARED_STORE_POINTER, '.gitignore', 'run.cjs']);

/**
 * Whether `<checkout>/.gitnexus` is absent, a real directory inside the
 * checkout, or anything else. A symlink (or junction) there could point
 * anywhere — `.gitnexus -> ..` would expose the checkout's parent — so
 * nothing is written, listed, or deleted through it.
 */
const probePointerDir = async (
  checkoutPath: string,
): Promise<{ status: 'missing' } | { status: 'contained'; dir: string } | { status: 'unsafe' }> => {
  const dir = path.join(checkoutPath, GITNEXUS_DIR);
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(dir);
  } catch (err) {
    return isMissingFilesystemError(err) ? { status: 'missing' } : { status: 'unsafe' };
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return { status: 'unsafe' };
  try {
    const real = await fs.realpath(dir);
    const expected = path.join(await fs.realpath(checkoutPath), GITNEXUS_DIR);
    return path.relative(real, expected) === ''
      ? { status: 'contained', dir }
      : { status: 'unsafe' };
  } catch {
    return { status: 'unsafe' };
  }
};

/**
 * Point `<checkout>/.gitnexus` at the checkout's store slot (#3352 R16). The
 * directory's other contents — a pre-adoption index — are left untouched.
 */
export const writeSharedStorePointer = async (
  checkoutPath: string,
  layout: Pick<SharedStoreLayout, 'key' | 'checkoutSlot'>,
): Promise<void> => {
  if ((await probePointerDir(checkoutPath)).status === 'missing') {
    await fs.mkdir(path.join(checkoutPath, GITNEXUS_DIR), { recursive: true });
  }
  const probe = await probePointerDir(checkoutPath);
  if (probe.status !== 'contained') return;
  const { dir } = probe;
  await fs.writeFile(
    path.join(dir, SHARED_STORE_POINTER),
    `${JSON.stringify({ version: 1, storeKey: layout.key, checkoutSlot: layout.checkoutSlot }, null, 2)}\n`,
  );
  await fs.writeFile(path.join(dir, '.gitignore'), '*\n', { flag: 'wx' }).catch(() => {});
};

/**
 * Remove the pointer file. The directory stays if it holds anything else, or
 * if it cannot be listed (its contents are then unknown).
 */
export const removeSharedStorePointer = async (checkoutPath: string): Promise<void> => {
  const probe = await probePointerDir(checkoutPath);
  if (probe.status !== 'contained') return;
  const { dir } = probe;
  await fs.rm(path.join(dir, SHARED_STORE_POINTER), { force: true });
  const rest = await fs
    .readdir(dir)
    .catch((err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? [] : null));
  if (rest?.every((name) => POINTER_DIR_KEEP.has(name))) {
    await fs.rm(dir, { recursive: true, force: true });
  }
};

const sizeOf = async (target: string): Promise<number> => {
  const stat = await fs.lstat(target).catch(() => null);
  if (!stat) return 0;
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const name of await listDir(target)) total += await sizeOf(path.join(target, name));
  return total;
};

export interface LegacyLocalIndex {
  dir: string;
  entries: string[];
  bytes: number;
}

/**
 * A pre-adoption index left in `<checkout>/.gitnexus` after the checkout moved
 * into a shared store (#3352 R13). Null when the checkout is not shared or
 * the directory holds only the pointer.
 */
export const findLegacyLocalIndex = async (
  checkoutPath: string,
  storagePath: string,
): Promise<LegacyLocalIndex | null> => {
  if (!storeRootOfCheckoutSlot(storagePath)) return null;
  const probe = await probePointerDir(checkoutPath);
  if (probe.status !== 'contained') return null;
  const { dir } = probe;
  const entries = (await listDir(dir)).filter((name) => !POINTER_DIR_KEEP.has(name));
  if (entries.length === 0) return null;
  let bytes = 0;
  for (const name of entries) bytes += await sizeOf(path.join(dir, name));
  return { dir, entries, bytes };
};

/** Delete a legacy local index, keeping the pointer. Returns what was removed. */
export const removeLegacyLocalIndex = async (
  checkoutPath: string,
  storagePath: string,
): Promise<LegacyLocalIndex | null> => {
  const legacy = await findLegacyLocalIndex(checkoutPath, storagePath);
  if (!legacy) return null;
  // Sizing walked the whole index; re-check the directory was not swapped meanwhile.
  if ((await probePointerDir(checkoutPath)).status !== 'contained') return null;
  for (const name of legacy.entries) {
    await fs.rm(path.join(legacy.dir, name), { recursive: true, force: true });
  }
  return legacy;
};

type ManagedCheckout = {
  entry: RegistryEntry;
  readonly externalRemoved?: boolean;
  present: boolean;
  directory: string;
  verify: () => Promise<void>;
  retire: (
    verifySlot: (location: string) => Promise<void>,
    removeExternal?: () => Promise<void>,
  ) => Promise<void>;
};

type RemovalSlot = {
  target?: string;
  verify: (location?: string) => Promise<void>;
};

const resolveSlot = (storagePath: string) =>
  fs.realpath(storagePath).catch((error: unknown) => {
    if (!isMissingFilesystemError(error)) throw error;
    return undefined;
  });

// A managed checkout can lack a local index. Reserve its slot before
// waiting for readers. Never create a checkout or change a successor's link.
const reserveMissingSlot = (storagePath: string, owner: ManagedCheckout) =>
  withRegisteredCheckout(owner.entry, owner.directory, async () => {
    await owner.verify();
    try {
      await fs.mkdir(storagePath);
    } catch (error) {
      if (isMissingFilesystemError(error)) return undefined;
      if (
        (error as NodeJS.ErrnoException).code !== 'EEXIST' ||
        !(await fs.lstat(storagePath)).isSymbolicLink() ||
        (await resolveSlot(storagePath))
      )
        throw error;
      // Leave a dangling link with its checkout, including on rollback.
      // There is no target to lock. The missing-slot verifier rejects a
      // target that appears while waiting for readers to finish.
      await owner.verify();
      return undefined;
    }
    return fs.realpath(storagePath);
  });

// Lock the resolved directory but remove only the registered name. A
// checkout alias may already be covered by the outer storage reservation.
const withRemovalSlot = async (
  storagePath: string,
  shared: boolean,
  owner: ManagedCheckout | undefined,
  use: (slot: RemovalSlot) => Promise<void>,
  held?: RemovalSlot,
): Promise<void> => {
  let target = shared ? storagePath : await resolveSlot(storagePath);
  if (!target && owner) target = await reserveMissingSlot(storagePath, owner);
  if (!target) {
    // A file lock would create the missing slot.
    return use({
      verify: async (location = storagePath) => {
        if (await resolveSlot(location))
          throw new Error('Index storage appeared during removal. Retry the delete.');
      },
    });
  }
  const lockPath = target;
  if (held?.target && registryPathEquals(held.target, lockPath)) {
    return use({
      target: lockPath,
      verify: async (location = storagePath) => {
        if ((await resolveSlot(location)) !== lockPath)
          throw new Error('Index storage changed during removal. Retry the delete.');
        await held.verify();
      },
    });
  }
  const lock = await acquireIndexLock(
    lockPath,
    // A partial file must survive the one-second recovery grace. A live
    // writer (including socket contention) still gets an immediate conflict.
    shared ? undefined : { sweep: false, failIfHeld: true, timeoutMs: 2000, pollMs: 50 },
  );
  try {
    requireExclusiveIndexLock(lock, `Cannot acquire the index lock at ${storagePath}.`);
    if (shared) return await use({ target: lockPath, verify: async () => {} });
    // Pin the original directory to prevent immediate inode reuse on POSIX.
    // Windows holds a pipe reservation for the resolved name.
    const pin = process.platform === 'win32' ? undefined : await fs.open(lockPath, 'r');
    try {
      const original = await (pin?.stat({ bigint: true }) ?? fs.stat(lockPath, { bigint: true }));
      await use({
        target: lockPath,
        verify: async (location = storagePath) => {
          const current = await fs.stat(location, { bigint: true });
          if (
            current.dev !== original.dev ||
            current.ino !== original.ino ||
            (!pin && current.birthtimeNs !== original.birthtimeNs) ||
            (await fs.realpath(location)) !== lockPath
          )
            throw new Error('Index storage changed during removal. Retry the delete.');
        },
      });
    } finally {
      await pin?.close();
    }
  } finally {
    lock.release();
  }
};

// Resolve only the parent before the move. A linked ancestor can leave a
// registered index outside the retired checkout, but a link at the final
// component must itself be removed without following it to its target.
const externalStorageName = async (storagePath: string, managed?: ManagedCheckout) => {
  if (!managed?.present || managed.externalRemoved) return storagePath;
  const parent = await fs.realpath(path.dirname(storagePath));
  const relative = path.relative(await fs.realpath(managed.directory), parent);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    return path.join(parent, path.basename(storagePath));
  return undefined;
};

/**
 * A locked file can stop recursive rm before its other unlinks have finished.
 * Move the identifying file within the slot so a late unlink cannot target
 * the name we restore for a retry. Never move files through a directory link.
 */
const removeIndexDirectory = async (storagePath: string, verify: () => Promise<void>) => {
  if (!(await fs.lstat(storagePath)).isDirectory()) {
    await verify();
    return fs.rm(storagePath, { force: true });
  }
  const read = async (name: string) => {
    const file = path.join(storagePath, name);
    try {
      return { file, content: await fs.readFile(file) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  };
  // The legacy file identifies an index only when there is no current one.
  const metadata = (await read(INDEX_METADATA_FILE)) ?? (await read(LEGACY_METADATA_FILE));
  await verify();
  if (!metadata) return fs.rm(storagePath, { recursive: true, force: true });

  const pending = path.join(storagePath, `.gitnexus-delete-${randomUUID()}`);
  await fs.rename(metadata.file, pending);
  try {
    await verify();
    await fs.rm(storagePath, { recursive: true, force: true });
  } catch (err) {
    try {
      await verify();
      // Reuse the original file if it survived. Both recovery paths leave
      // any newer metadata intact.
      await fs.link(pending, metadata.file).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code === 'EEXIST') return;
        await verify();
        await fs.writeFile(metadata.file, metadata.content, { flag: 'wx' });
      });
      await fs.rm(pending, { force: true });
    } catch {
      // A replacement slot is off limits. Report the original deletion error.
    }
    throw err;
  }
};

/**
 * Delete a checkout's index storage and run `unregister`. For a shared-store
 * checkout slot this happens under the slot's index lock, which an analyze
 * holds until it has registered the checkout and written its pointer, so it
 * cannot re-register a removed slot, write into it, or have its new pointer
 * deleted. There `unregister` and removing `checkoutPath`'s pointer run
 * first and the slot directory goes last: the file lock backend keeps its
 * lock file inside that directory, so nothing may depend on the lock after
 * it is deleted. Other storage is deleted, then unregistered, as before.
 * Both CLI and server removal reserve the slot before deleting files. The
 * server can then wait for its native readers without losing the file lock
 * to a concurrent CLI cleanup.
 * When the server owns a checkout that contains a flat index, it can retire
 * that directory under the same lock instead of deleting the path twice.
 * A writer conflict must leave both the registration and its readers intact.
 */
export const removeCheckoutStorage = async (
  storagePath: string,
  unregister: () => Promise<void> = async () => {},
  checkoutPath?: string,
  removeWithReadersClosed: (remove: () => Promise<void>) => Promise<void> = (remove) => remove(),
  managed?: ManagedCheckout,
): Promise<void> => {
  await managed?.verify();
  const shared = !!storeRootOfCheckoutSlot(storagePath);
  const localPath = managed && path.join(managed.directory, GITNEXUS_DIR);
  // Compare the path we delete, not its realpath. A link in the checkout
  // can point at an externally registered directory that we must remove.
  const local = !!localPath && registryPathEquals(localPath, path.resolve(storagePath));
  await withRemovalSlot(storagePath, shared, local ? managed : undefined, async (registered) => {
    if (managed?.externalRemoved && registered.target)
      throw new Error('External storage reappeared during checkout cleanup.');
    let unregistered = false;
    const unregisterShared = async () => {
      await unregister();
      unregistered = true;
      if (!managed && checkoutPath) await removeSharedStorePointer(checkoutPath);
    };
    const external = shared || local ? undefined : await externalStorageName(storagePath, managed);
    const removeFlatStorage = async () => {
      if (!external) return;
      const verify = () => registered.verify(external);
      if (managed) await withRegisteredCheckout(managed.entry, managed.directory, verify);
      else await verify();
      if (managed?.externalRemoved) return;
      if (registered.target) await removeIndexDirectory(external, verify);
      else await fs.rm(external, { recursive: false, force: true });
    };
    const removeFiles = async (checkout: RemovalSlot) => {
      await managed?.verify();
      await removeWithReadersClosed(async () => {
        // The slot may already have changed hands before we acquired its lock.
        if (
          !shared &&
          checkoutPath &&
          registered.target &&
          path.relative(path.join(checkoutPath, GITNEXUS_DIR), storagePath) !== ''
        ) {
          await requireDeletableStoragePath({ path: checkoutPath, storagePath });
        }
        if (managed) {
          await checkout.verify();
          if (checkout !== registered) await registered.verify();
        }
        if (managed?.present) {
          // Check again under the registration lock. A dangling local link has
          // no lockable target. If a writer filled the slot during the move,
          // restore the checkout before deleting anything.
          await managed.retire(
            async (location) => {
              if (location === managed.directory) return checkout.verify();
              if (!checkout.target && (await resolveSlot(path.join(location, GITNEXUS_DIR))))
                throw new Error('Index storage appeared during removal. Retry the delete.');
            },
            external ? removeFlatStorage : undefined,
          );
        } else await removeFlatStorage();
        if (!shared) return unregister();
        if (managed) await unregisterShared();
        await fs.rm(storagePath, { recursive: true, force: true });
      });
    };
    try {
      if (shared && !managed) await unregisterShared();
      // The retry owns only a placeholder. Never create or adopt a local index
      // there. Its contents are checked both before and after the move.
      if (managed && localPath && !local && !managed.externalRemoved) {
        await withRemovalSlot(localPath, false, managed, removeFiles, registered);
      } else {
        await removeFiles(registered);
      }
    } catch (err) {
      if (!unregistered) throw err;
      // The checkout is already unregistered, so a plain `clean` can no longer
      // find this slot. It is now an orphan member, which `clean --gc` removes.
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `The checkout was unregistered, but its index storage at ${storagePath} could not be deleted (${reason}). ` +
          'Run `gitnexus clean --gc --force` to remove it.',
        { cause: err },
      );
    }
  });
};
