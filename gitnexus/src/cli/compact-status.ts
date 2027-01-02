import path from 'node:path';
import {
  analyzerRunnerIdentitiesEqual,
  resolveAnalyzerRunnerIdentity,
} from '../core/analyzer-identity.js';
import { getIndexIncompleteReasons } from '../core/index-freshness.js';
import { getCurrentBranch, getCurrentCommit, getGitRoot } from '../storage/git.js';
import { readIndexCapabilities } from '../storage/index-capabilities.js';
import {
  getStoragePaths,
  loadMeta,
  readRegistryStrict,
  resolveRegistryEntry,
} from '../storage/repo-manager.js';
import {
  isUnusableIndexInspection,
  requireRegisteredStoragePath,
  requireStoragePath,
  STATUS_STORAGE_REQUIREMENTS,
  StorageRequirementError,
} from '../storage/storage-resolver.js';
import { statusCommand, type StatusOptions } from './status.js';
import { t } from './i18n/index.js';

/** Metadata only. Do not claim that a matching HEAD proves working-tree freshness. */
async function compactStatus(repo?: string) {
  const entry =
    repo !== undefined ? resolveRegistryEntry(await readRegistryStrict(), repo) : undefined;
  const root = entry?.path ?? getGitRoot(process.cwd());
  if (!root) return { error: 'not-git-repository', hint: t('status.compact.select') };
  let directory = entry
    ? await requireRegisteredStoragePath(entry, STATUS_STORAGE_REQUIREMENTS)
    : await requireStoragePath(root, STATUS_STORAGE_REQUIREMENTS);
  let meta = await loadMeta(directory);
  if (!meta) return { error: 'not-indexed', hint: t('common.runAnalyze') };

  // As in status, explicit registry targets use the registered index. Only a
  // checkout can prefer a pinned index for the currently checked-out branch.
  const branch = entry ? undefined : getCurrentBranch(root);
  if (branch && meta.branch && branch !== meta.branch) {
    const pinned = path.dirname(getStoragePaths(root, branch, directory).metaPath);
    const branchMeta = await loadMeta(pinned);
    if (branchMeta) {
      directory = pinned;
      meta = branchMeta;
    }
  }
  const head = getCurrentCommit(root);
  let commitStatus = 'unknown';
  if (head && meta.lastCommit) {
    commitStatus = head === meta.lastCommit ? 'matches-HEAD' : 'stale';
  }
  const capabilities = await readIndexCapabilities(directory, meta);
  const sameRunner = analyzerRunnerIdentitiesEqual(
    meta.runnerIdentity,
    resolveAnalyzerRunnerIdentity(import.meta.url),
  );
  return {
    repository: root,
    indexedCommit: meta.lastCommit || null,
    commitStatus,
    workingTree: 'not-checked',
    incompleteReasons: getIndexIncompleteReasons(meta),
    fts: capabilities?.fts?.status ?? 'unknown',
    vectorSearch: capabilities?.vectorSearch?.status ?? 'unknown',
    runner: sameRunner ? 'current' : 'stale-or-unknown',
    hint: t('status.compact.full'),
  };
}

/** Report an index that belongs to another path, such as the one of a moved repository. */
async function fullStatus(options: StatusOptions) {
  try {
    await statusCommand(options);
  } catch (error) {
    if (!(error instanceof StorageRequirementError)) throw error;
    const { inspection, message } = error;
    const payload = {
      schemaVersion: 1,
      repository: inspection.repoPath,
      storagePath: inspection.storagePath,
      error: 'unusable-storage',
      storageState: inspection.state,
      message,
    };
    if (options.json) console.log(JSON.stringify(payload));
    else {
      console.log(`Repository: ${inspection.repoPath}`);
      console.log(`Index storage: ${inspection.storagePath || '<unresolved>'}`);
      console.log(message);
    }
    process.exitCode = 1;
  }
}

export async function statusCliCommand(options: StatusOptions & { compact?: boolean } = {}) {
  if (!options.compact || options.json) return fullStatus(options);
  try {
    const result = await compactStatus(options.repo);
    if ('error' in result) process.exitCode = 1;
    console.log(JSON.stringify(result));
  } catch (error) {
    process.exitCode = 1;
    if (error instanceof StorageRequirementError && isUnusableIndexInspection(error.inspection)) {
      console.log(JSON.stringify({ error: 'not-indexed', hint: t('common.runAnalyze') }));
      return;
    }
    console.log(
      JSON.stringify({
        error: error instanceof Error ? error.message : String(error),
        hint: t('status.compact.select'),
      }),
    );
  }
}
