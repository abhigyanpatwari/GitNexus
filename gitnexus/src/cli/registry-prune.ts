/**
 * Registry Prune-Branches Implementation (#3332)
 *
 * Performs locked global-registry branch pruning for external tooling (git
 * hooks, cleanup scripts, CI) without exposing the internal registry-lock
 * protocol.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { logger } from '../core/logger.js';
import { branchSlotGatePath } from '../storage/analysis-slot-lock.js';
import { BRANCHES_DIR, branchSlug } from '../storage/branch-index.js';
import { getCurrentCheckout, getGitRoot, listLocalHeads } from '../storage/git.js';
import { acquireIndexLock } from '../storage/index-lock.js';
import {
  canonicalizePath,
  findRegistryEntryByRepoPath,
  loadRepo,
  readRegistryStrictIfPresent,
  registryPathEquals,
  type RegistryEntry,
} from '../storage/repo-manager.js';
import { isMissingFilesystemError, loadMeta } from '../storage/repo-meta.js';
import {
  isDeleteCandidate,
  listStaleBranchSlots,
  removeBranchSlot,
  staleListingBlock,
} from '../storage/stale-branch-slots.js';
import { requireDeletableStoragePath, StorageDeletionError } from '../storage/storage-resolver.js';

export interface PruneBranchesOptions {
  repo?: string;
  dryRun?: boolean;
  json?: boolean;
}

export interface PruneBranchesFailure {
  branch: string;
  error: string;
}

export interface PruneBranchesResult {
  repoPath: string;
  registered: boolean;
  dryRun: boolean;
  pruned: string[];
  skippedLive: string[];
  skippedDetached?: string[];
  skippedBusy?: string[];
  failed: PruneBranchesFailure[];
  probeFailed: string[];
  incomplete?: boolean;
  error?: string;
}

const acquireSlotLockForPrune = async (
  slotDir: string,
): Promise<Awaited<ReturnType<typeof acquireIndexLock>> | null> => {
  try {
    const lock = await acquireIndexLock(slotDir, { timeoutMs: 1, sweep: false });
    if (lock.lockFree) {
      lock.release();
      return null;
    }
    return lock;
  } catch {
    return null;
  }
};

function emitResult(result: PruneBranchesResult, asJson: boolean): void {
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const busyCount = result.skippedBusy?.length ?? 0;
  const detachedCount = result.skippedDetached?.length ?? 0;

  if (
    !result.registered &&
    !result.error &&
    result.pruned.length === 0 &&
    result.skippedLive.length === 0 &&
    detachedCount === 0 &&
    busyCount === 0 &&
    result.failed.length === 0 &&
    result.probeFailed.length === 0
  ) {
    console.log(`No GitNexus index found for ${result.repoPath}; nothing to prune.`);
    return;
  }

  if (
    !result.error &&
    result.pruned.length === 0 &&
    result.skippedLive.length === 0 &&
    detachedCount === 0 &&
    busyCount === 0 &&
    result.failed.length === 0 &&
    result.probeFailed.length === 0
  ) {
    console.log('No stale branch indexes found.');
    return;
  }

  if (result.dryRun) {
    if (result.pruned.length > 0) {
      console.log(
        `Dry run: would prune ${result.pruned.length} branch index(es): ${result.pruned.join(', ')}`,
      );
    }
    if (result.skippedDetached && result.skippedDetached.length > 0) {
      console.log(
        `Dry run: would skip ${result.skippedDetached.length} persisted detached branch label(s): ${result.skippedDetached.join(', ')}`,
      );
    }
    if (result.probeFailed.length > 0) {
      console.log(
        `Could not inspect ${result.probeFailed.length} branch slot(s): ${result.probeFailed.join(', ')}`,
      );
    }
    if (result.error) {
      logger.error(result.error);
    }
    return;
  }

  if (result.pruned.length > 0) {
    console.log(
      `Pruned ${result.pruned.length} stale branch index(es): ${result.pruned.join(', ')}`,
    );
  }
  if (result.skippedLive.length > 0) {
    console.log(
      `Skipped ${result.skippedLive.length} live branch(es): ${result.skippedLive.join(', ')}`,
    );
  }
  if (result.skippedDetached && result.skippedDetached.length > 0) {
    console.log(
      `Skipped ${result.skippedDetached.length} persisted detached branch label(s): ${result.skippedDetached.join(', ')}`,
    );
  }
  if (result.skippedBusy && result.skippedBusy.length > 0) {
    console.log(
      `Skipped ${result.skippedBusy.length} busy branch slot(s): ${result.skippedBusy.join(', ')}`,
    );
  }
  if (result.probeFailed.length > 0) {
    console.log(
      `Could not inspect ${result.probeFailed.length} branch slot(s): ${result.probeFailed.join(', ')}`,
    );
  }
  for (const item of result.failed) {
    logger.error({ branch: item.branch, error: item.error }, `Failed to prune ${item.branch}:`);
  }
  if (result.error) {
    logger.error(result.error);
  }
}

export const pruneBranchesCommand = async (
  options?: PruneBranchesOptions,
): Promise<PruneBranchesResult> => {
  const targetDir = path.resolve(options?.repo ?? '.');
  const dryRun = Boolean(options?.dryRun);
  const asJson = Boolean(options?.json);

  // Fail closed when registry.json exists but is corrupt or unreadable so it
  // is never treated as an empty successful prune.
  let strictEntries: RegistryEntry[] | undefined;
  try {
    strictEntries = await readRegistryStrictIfPresent();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const result: PruneBranchesResult = {
      repoPath: targetDir,
      registered: false,
      dryRun,
      pruned: [],
      skippedLive: [],
      failed: [],
      probeFailed: [],
      incomplete: true,
      error: message,
    };
    emitResult(result, asJson);
    process.exitCode = 1;
    return result;
  }

  const checkoutRoot = getGitRoot(targetDir, { scrubLocalEnv: true }) ?? targetDir;
  const entry = findRegistryEntryByRepoPath(strictEntries ?? [], checkoutRoot);
  const repo = await loadRepo(checkoutRoot);

  const ownerTarget = entry
    ? { path: entry.path, storagePath: entry.storagePath }
    : repo
      ? { path: repo.repoPath, storagePath: repo.storagePath }
      : null;

  if (!ownerTarget) {
    const result: PruneBranchesResult = {
      repoPath: checkoutRoot,
      registered: false,
      dryRun,
      pruned: [],
      skippedLive: [],
      failed: [],
      probeFailed: [],
    };
    emitResult(result, asJson);
    return result;
  }

  // Validate checkout and registered storage identity before any deletion.
  if (entry && repo) {
    const sameRepo = registryPathEquals(
      canonicalizePath(entry.path),
      canonicalizePath(repo.repoPath),
    );
    const sameStorage = registryPathEquals(
      canonicalizePath(entry.storagePath),
      canonicalizePath(repo.storagePath),
    );
    if (!sameRepo || !sameStorage) {
      const result: PruneBranchesResult = {
        repoPath: checkoutRoot,
        registered: true,
        dryRun,
        pruned: [],
        skippedLive: [],
        failed: [],
        probeFailed: [],
        incomplete: true,
        error: `Storage identity mismatch between checkout (${repo.storagePath}) and registry (${entry.storagePath}).`,
      };
      emitResult(result, asJson);
      process.exitCode = 1;
      return result;
    }
  }

  const resolvedRepoPath = repo?.repoPath ?? ownerTarget.path;
  const rawStoragePath = repo?.storagePath ?? ownerTarget.storagePath;
  const registered = Boolean(entry);

  let storagePath: string;
  try {
    storagePath = await requireDeletableStoragePath({
      path: resolvedRepoPath,
      storagePath: rawStoragePath,
    });
  } catch (err) {
    const message =
      err instanceof StorageDeletionError
        ? err.message
        : err instanceof Error
          ? err.message
          : String(err);
    const result: PruneBranchesResult = {
      repoPath: resolvedRepoPath,
      registered,
      dryRun,
      pruned: [],
      skippedLive: [],
      failed: [],
      probeFailed: [],
      incomplete: true,
      error: message,
    };
    emitResult(result, asJson);
    process.exitCode = 1;
    return result;
  }

  const storageMeta = await loadMeta(storagePath);
  if (
    storageMeta?.repoPath &&
    !registryPathEquals(canonicalizePath(storageMeta.repoPath), canonicalizePath(resolvedRepoPath))
  ) {
    const result: PruneBranchesResult = {
      repoPath: resolvedRepoPath,
      registered,
      dryRun,
      pruned: [],
      skippedLive: [],
      failed: [],
      probeFailed: [],
      incomplete: true,
      error: `Storage metadata repoPath (${storageMeta.repoPath}) does not match checkout (${resolvedRepoPath}).`,
    };
    emitResult(result, asJson);
    process.exitCode = 1;
    return result;
  }

  const slots = await listStaleBranchSlots({
    repoPath: resolvedRepoPath,
    storagePath,
    branches: entry?.branches,
    includeSize: false,
  });

  const listingBlock = staleListingBlock(slots);
  if (listingBlock === 'heads-unavailable' || listingBlock === 'listing-failed') {
    const result: PruneBranchesResult = {
      repoPath: resolvedRepoPath,
      registered,
      dryRun,
      pruned: [],
      skippedLive: [],
      failed: [],
      probeFailed: [],
      incomplete: true,
      error: listingBlock,
    };
    emitResult(result, asJson);
    process.exitCode = 1;
    return result;
  }

  const candidates = slots.filter(isDeleteCandidate);
  const probeFailed = slots
    .filter((slot) => slot.reason === 'probe-failed')
    .map((slot) => slot.branch);

  const pruned: string[] = [];
  const skippedLive: string[] = [];
  const skippedDetached: string[] = [];
  const skippedBusy: string[] = [];
  const failed: PruneBranchesFailure[] = [];
  let incomplete = false;
  let error: string | undefined;

  const isDetachedSlot = (
    targetEntry: RegistryEntry | undefined,
    branch: string,
    slotMeta: Awaited<ReturnType<typeof loadMeta>>,
    checkout: { commit: string; branch: string | null },
  ): boolean => {
    const entryBranch = targetEntry?.branches?.find((b) => b.branch === branch);
    if (entryBranch?.detached === true || slotMeta?.detached === true) return true;
    // Conservative fallback for pre-upgrade slots that predate the `detached` flag:
    // if HEAD is detached and the slot's recorded commit matches the detached HEAD commit,
    // preserve the label instead of treating it as a deleted branch ref.
    if (
      entryBranch?.detached === undefined &&
      slotMeta?.detached === undefined &&
      checkout.branch === null &&
      checkout.commit !== '' &&
      (slotMeta?.lastCommit === checkout.commit || entryBranch?.lastCommit === checkout.commit)
    ) {
      return true;
    }
    return false;
  };

  if (dryRun) {
    const checkout = getCurrentCheckout(resolvedRepoPath, { scrubLocalEnv: true });
    for (const slot of candidates) {
      const slotMeta = slot.dir !== null ? await loadMeta(slot.dir) : null;
      if (isDetachedSlot(entry, slot.branch, slotMeta, checkout)) {
        skippedDetached.push(slot.branch);
        continue;
      }
      pruned.push(slot.branch);
    }
  } else {
    for (const slot of candidates) {
      const gatePath = branchSlotGatePath(storagePath, branchSlug(slot.branch));
      const branchGate = await acquireSlotLockForPrune(gatePath);
      if (branchGate === null) {
        skippedBusy.push(slot.branch);
        continue;
      }
      try {
        // Revalidate branch existence and storage identity inside the persistent gate.
        const heads = listLocalHeads(resolvedRepoPath, { scrubLocalEnv: true });
        if (heads === null) {
          incomplete = true;
          error = 'heads-unavailable';
          break;
        }
        if (heads.includes(slot.branch)) {
          skippedLive.push(slot.branch);
          continue;
        }

        let freshEntries: RegistryEntry[] | null;
        try {
          freshEntries = await readRegistryStrictIfPresent();
        } catch (err) {
          incomplete = true;
          error = err instanceof Error ? err.message : String(err);
          break;
        }
        const freshEntry = findRegistryEntryByRepoPath(freshEntries ?? [], resolvedRepoPath);
        const freshRepo = await loadRepo(resolvedRepoPath);
        if (
          (freshEntry &&
            !registryPathEquals(
              canonicalizePath(freshEntry.storagePath),
              canonicalizePath(storagePath),
            )) ||
          (freshRepo &&
            !registryPathEquals(
              canonicalizePath(freshRepo.storagePath),
              canonicalizePath(storagePath),
            ))
        ) {
          incomplete = true;
          error = `Storage identity changed for ${resolvedRepoPath} during prune.`;
          break;
        }

        const expectedSlotDir =
          slot.dir ?? path.join(storagePath, BRANCHES_DIR, branchSlug(slot.branch));
        let dirExists = false;
        try {
          await fs.lstat(expectedSlotDir);
          dirExists = true;
        } catch (err) {
          if (!isMissingFilesystemError(err)) {
            failed.push({
              branch: slot.branch,
              error: err instanceof Error ? err.message : String(err),
            });
            continue;
          }
        }

        const slotMeta = dirExists ? await loadMeta(expectedSlotDir) : null;
        if (
          slotMeta?.repoPath &&
          !registryPathEquals(
            canonicalizePath(slotMeta.repoPath),
            canonicalizePath(resolvedRepoPath),
          )
        ) {
          incomplete = true;
          error = `Slot metadata repoPath (${slotMeta.repoPath}) does not match checkout (${resolvedRepoPath}).`;
          break;
        }
        const checkout = getCurrentCheckout(resolvedRepoPath, { scrubLocalEnv: true });
        if (isDetachedSlot(freshEntry, slot.branch, slotMeta, checkout)) {
          skippedDetached.push(slot.branch);
          continue;
        }

        let slotLock: Awaited<ReturnType<typeof acquireIndexLock>> | null = null;
        if (dirExists) {
          slotLock = await acquireSlotLockForPrune(expectedSlotDir);
          if (slotLock === null) {
            skippedBusy.push(slot.branch);
            continue;
          }
        }
        let removed: Awaited<ReturnType<typeof removeBranchSlot>>;
        try {
          removed = await removeBranchSlot({
            repoPath: resolvedRepoPath,
            storagePath,
            branch: slot.branch,
            dir: dirExists ? expectedSlotDir : null,
            strictRegistry: true,
            expectedStoragePath: storagePath,
          });
        } finally {
          slotLock?.release();
        }
        if (!removed.ok) {
          failed.push({
            branch: slot.branch,
            error: removed.error?.message ?? 'Unknown error removing branch slot',
          });
          continue;
        }
        pruned.push(slot.branch);
      } finally {
        branchGate.release();
      }
    }
  }

  const result: PruneBranchesResult = {
    repoPath: resolvedRepoPath,
    registered,
    dryRun,
    pruned,
    skippedLive,
    ...(skippedDetached.length > 0 ? { skippedDetached } : {}),
    ...(skippedBusy.length > 0 ? { skippedBusy } : {}),
    failed,
    probeFailed,
    ...(incomplete ? { incomplete: true } : {}),
    ...(error !== undefined ? { error } : {}),
  };

  emitResult(result, asJson);

  if (failed.length > 0 || incomplete || probeFailed.length > 0 || skippedBusy.length > 0) {
    process.exitCode = 1;
  }

  return result;
};
