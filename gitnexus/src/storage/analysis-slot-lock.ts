import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  acquireIndexLock,
  canonicalizeLockDir,
  requireExclusiveIndexLock,
  type AcquireOptions,
  type IndexLockHandle,
} from './index-lock.js';
import { storeRootOfCheckoutSlot } from './shared-store.js';
import { getGlobalDir } from './global-dir.js';

/** File-backed admission locks must outlive deletion of both member and store.
 * Keep their empty parent directories: deleting a held gate lets a second
 * process acquire a different lock at the same pathname. */
export function sharedMemberGatePath(storeRoot: string, member: string): string {
  // Store keys are unique within GITNEXUS_HOME. Keep the names as path
  // components so filesystem aliases and Windows casing share the same gate.
  return path.join(
    getGlobalDir(),
    'locks',
    'shared-members',
    path.basename(storeRoot),
    path.basename(member),
  );
}

/** Persistent per-branch-slot gate that outlives slot directory removal. */
export function branchSlotGatePath(storagePath: string, slug: string): string {
  const canonical = canonicalizeLockDir(storagePath);
  const normalized = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
  const storeKey = createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  return path.join(getGlobalDir(), 'locks', 'branch-slots', storeKey, slug);
}

/** Admit flat and branch writers under the member gate used by shared-store GC.
 * Once admitted, their index locks protect files without serializing siblings.
 * GC holds the persistent gate through member, graph, and store deletion. */
export async function acquireAnalysisSlotLock(
  directory: string,
  options: AcquireOptions = {},
): Promise<IndexLockHandle> {
  const slot = path.resolve(directory);
  const branches = path.dirname(slot);
  const isBranchSlot = path.basename(branches) === 'branches';
  const member = isBranchSlot ? path.dirname(branches) : slot;
  const storeRoot = storeRootOfCheckoutSlot(member);

  const branchGate = isBranchSlot
    ? await acquireIndexLock(branchSlotGatePath(member, path.basename(slot)), {
        ...options,
        sweep: false,
      })
    : null;
  if (branchGate) {
    try {
      requireExclusiveIndexLock(branchGate, `Cannot acquire the branch slot gate for ${slot}.`);
    } catch (err) {
      branchGate.release();
      throw err;
    }
  }

  const wrapWithBranchGate = (inner: IndexLockHandle): IndexLockHandle => {
    if (!branchGate) return inner;
    return {
      record: inner.record,
      ...(inner.lockFree ? { lockFree: inner.lockFree } : {}),
      release: () => {
        try {
          inner.release();
        } finally {
          branchGate.release();
        }
      },
    };
  };

  try {
    if (!storeRoot) return wrapWithBranchGate(await acquireIndexLock(directory, options));
    const gatePath = sharedMemberGatePath(storeRoot, member);
    const gate = await acquireIndexLock(gatePath, { ...options, sweep: false });
    try {
      requireExclusiveIndexLock(gate, `Cannot acquire the shared member gate at ${gatePath}.`);
      if (slot === member) return wrapWithBranchGate(await acquireIndexLock(directory, options));
      const memberLock = await acquireIndexLock(member, { ...options, sweep: false });
      try {
        requireExclusiveIndexLock(
          memberLock,
          `Cannot acquire the shared member lock at ${member}.`,
        );
        return wrapWithBranchGate(await acquireIndexLock(directory, options));
      } finally {
        memberLock.release();
      }
    } finally {
      gate.release();
    }
  } catch (err) {
    branchGate?.release();
    throw err;
  }
}
