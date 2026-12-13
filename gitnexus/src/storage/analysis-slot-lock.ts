import path from 'node:path';
import {
  acquireIndexLock,
  canonicalizeDir,
  requireExclusiveIndexLock,
  type AcquireOptions,
  type IndexLockHandle,
} from './index-lock.js';
import { storeRootOfCheckoutSlot } from './shared-store.js';
import { getGlobalDir } from './global-dir.js';
import { BRANCH_ADMISSION_DIR } from './storage-constants.js';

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

/** Member-wide reader retirement must survive recursive member/store removal. */
export function sharedMemberRetirementLock(storeRoot: string, member: string): string {
  return path.join(sharedMemberGatePath(storeRoot, member), '.retire-readers');
}

/** The branch admission gate must survive deletion of the slot and its
 * branches/ parent. Shared-store gates also outlive member/store collection;
 * local gates are anchored to the actual storage so home/path aliases agree. */
export function branchAdmissionGatePath(directory: string): string {
  const slot = path.resolve(directory);
  const member = path.dirname(path.dirname(slot));
  const storeRoot = storeRootOfCheckoutSlot(member);
  const parent = storeRoot ? sharedMemberGatePath(storeRoot, member) : canonicalizeDir(member);
  return path.join(parent, BRANCH_ADMISSION_DIR, path.basename(slot));
}

export async function acquireBranchAdmissionLock(
  directory: string,
  options: AcquireOptions = {},
): Promise<IndexLockHandle> {
  const gatePath = branchAdmissionGatePath(directory);
  const gate = await acquireIndexLock(gatePath, {
    ...options,
    sweep: false,
  });
  try {
    requireExclusiveIndexLock(gate, `Cannot acquire the branch admission gate at ${gatePath}.`);
    return gate;
  } catch (error) {
    gate.release();
    throw error;
  }
}

async function acquireBranchSlotLock(
  directory: string,
  options: AcquireOptions,
): Promise<IndexLockHandle> {
  const gate = await acquireBranchAdmissionLock(directory, options);
  try {
    return await acquireIndexLock(directory, options);
  } finally {
    gate.release();
  }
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
  const member = path.basename(branches) === 'branches' ? path.dirname(branches) : slot;
  const storeRoot = storeRootOfCheckoutSlot(member);
  if (!storeRoot) {
    return slot === member
      ? acquireIndexLock(directory, options)
      : acquireBranchSlotLock(directory, options);
  }
  const gatePath = sharedMemberGatePath(storeRoot, member);
  const gate = await acquireIndexLock(gatePath, { ...options, sweep: false });
  try {
    requireExclusiveIndexLock(gate, `Cannot acquire the shared member gate at ${gatePath}.`);
    if (slot === member) return await acquireIndexLock(directory, options);
    const memberLock = await acquireIndexLock(member, { ...options, sweep: false });
    try {
      requireExclusiveIndexLock(memberLock, `Cannot acquire the shared member lock at ${member}.`);
      return await acquireBranchSlotLock(directory, options);
    } finally {
      memberLock.release();
    }
  } finally {
    gate.release();
  }
}
