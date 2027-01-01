/**
 * Filesystem-only staged embedding provenance. Keep this independent of native
 * and model imports: every index-lock caller needs the retention decision.
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import path from 'node:path';
import type { EmbeddingRecoveryReference } from './repo-meta.js';
import { INDEX_METADATA_FILE, LEGACY_METADATA_FILE } from './storage-constants.js';

const STAGING_FILENAME =
  /^lbug\.staging\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A retry can replace a stalled stage while keeping the original
 * predecessor link. Only a complete staging UUID can redirect the source. */
export function resolveSwapSource(id: string, inputs: string) {
  const retry = /^linked:([^:]+):/.exec(inputs);
  if (!retry) return { id, inputs };
  if (!STAGING_FILENAME.test('lbug.staging.' + retry[1])) return;
  return { id: retry[1], inputs: 'linked:' + inputs.slice(retry[0].length) };
}

export const FAMILY_SUFFIXES = [
  '',
  '.wal',
  '.shadow',
  '.wal.checkpoint',
  '.lock',
  '.checkpoint.intent.lock',
  '.checkpoint.apply.lock',
] as const;

export interface ResolvedEmbeddingRecovery extends EmbeddingRecoveryReference {
  dbPath: string;
  /** Exact basenames, never a prefix match that can preserve another generation. */
  familyFiles: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonemptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;
const isNodeIds = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isNonemptyString);
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * Resolve only an explicit interrupted-generation receipt in this canonical
 * slot. This validates provenance, not native contents or current identity;
 * those checks must pass separately before any rows can be reused.
 */
export const resolveEmbeddingRecovery = (
  lockDir: string,
  checkpoint: unknown,
): ResolvedEmbeddingRecovery | undefined => {
  if (!isRecord(checkpoint) || !isRecord(checkpoint.recovery)) return undefined;
  if (checkpoint.kind !== undefined && checkpoint.kind !== 'interrupted') return undefined;
  if (
    !isNonemptyString(checkpoint.at) ||
    !Number.isFinite(Date.parse(checkpoint.at)) ||
    !isCount(checkpoint.nodesProcessed) ||
    !isCount(checkpoint.totalNodes) ||
    checkpoint.nodesProcessed > checkpoint.totalNodes ||
    !isCount(checkpoint.chunksProcessed) ||
    !isNonemptyString(checkpoint.model) ||
    !isCount(checkpoint.dimensions) ||
    checkpoint.dimensions === 0 ||
    !isNonemptyString(checkpoint.provider) ||
    (checkpoint.pendingNodeIds !== undefined && !isNodeIds(checkpoint.pendingNodeIds))
  ) {
    return undefined;
  }
  const recovery = checkpoint.recovery;
  if (
    !isNonemptyString(recovery.stagingFile) ||
    !STAGING_FILENAME.test(recovery.stagingFile) ||
    !isNonemptyString(recovery.schemaFingerprint) ||
    !isNodeIds(recovery.unsafeNodeIds)
  ) {
    return undefined;
  }
  const unsafeNodeIds = new Set(recovery.unsafeNodeIds);
  if (
    isNodeIds(checkpoint.pendingNodeIds) &&
    checkpoint.pendingNodeIds.some((nodeId) => !unsafeNodeIds.has(nodeId))
  ) {
    return undefined;
  }

  try {
    const canonicalDir = realpathSync(lockDir);
    if (!lstatSync(canonicalDir).isDirectory()) return undefined;
    const familyFiles = FAMILY_SUFFIXES.map((suffix) => recovery.stagingFile + suffix);
    for (const [index, filename] of familyFiles.entries()) {
      try {
        // lstat refuses both live and dangling symlinks, without following one
        // to a database outside the slot. The base file must exist.
        if (!lstatSync(path.join(canonicalDir, filename)).isFile()) return undefined;
      } catch (error) {
        if (index > 0 && (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        return undefined;
      }
    }
    return {
      dbPath: path.join(canonicalDir, recovery.stagingFile),
      stagingFile: recovery.stagingFile,
      schemaFingerprint: recovery.schemaFingerprint,
      unsafeNodeIds: [...unsafeNodeIds],
      familyFiles,
    };
  } catch {
    return undefined;
  }
};

/** Synchronous mirror of loadMeta's primary-first, absent-only fallback rule.
 * A null result means that cleanup could not establish what to retain. */
const readRecoveryMetadata = (
  lockDir: string,
  retained?: Set<string>,
): ResolvedEmbeddingRecovery | undefined | null => {
  let metadataPath = path.join(lockDir, INDEX_METADATA_FILE);
  let descriptor: number | undefined;
  const noFollow = constants.O_NOFOLLOW ?? 0;
  const flags = constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0);
  try {
    try {
      descriptor = openSync(metadataPath, flags);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      // Windows cannot open with O_NOFOLLOW: an open of a dangling symlink
      // reports ENOENT, but that existing primary entry must prevent fallback.
      try {
        lstatSync(metadataPath);
        return null;
      } catch (statError) {
        const statCode = (statError as NodeJS.ErrnoException).code;
        if (statCode !== 'ENOENT' && statCode !== 'ENOTDIR') return null;
      }
      metadataPath = path.join(lockDir, LEGACY_METADATA_FILE);
      try {
        descriptor = openSync(metadataPath, flags);
      } catch (legacyError) {
        return (legacyError as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
      }
    }
    const opened = fstatSync(descriptor, { bigint: true });
    const entry = lstatSync(metadataPath, { bigint: true });
    // Check the opened file itself and match the current non-symlink entry.
    // This also refuses replacement on platforms without O_NOFOLLOW.
    if (
      !opened.isFile() ||
      !entry.isFile() ||
      (noFollow === 0 && opened.ino === 0n) ||
      opened.dev !== entry.dev ||
      opened.ino !== entry.ino
    ) {
      return null;
    }
    const meta: unknown = JSON.parse(readFileSync(descriptor, 'utf8'));
    if (!isRecord(meta)) return null;
    // One primary receipt can also pin the previous graph until a successful
    // publication. Keeping its files does not authorize opening the graph.
    const dirty = meta.incrementalInProgress;
    if (
      retained &&
      metadataPath === path.join(lockDir, INDEX_METADATA_FILE) &&
      isRecord(dirty) &&
      isRecord(dirty.stagedSwap)
    ) {
      const swap = dirty.stagedSwap;
      if (
        swap.version === 1 &&
        isNonemptyString(swap.id) &&
        STAGING_FILENAME.test('lbug.staging.' + swap.id) &&
        isNonemptyString(swap.inputs)
      ) {
        const staging = 'lbug.staging.' + swap.id;
        if (
          (dirty.writePlan === 'staging' && /^(linked|retained):/.test(swap.inputs)) ||
          (dirty.writePlan === 'in-place' && swap.inputs.startsWith('retained:'))
        ) {
          const source = resolveSwapSource(swap.id, swap.inputs);
          // Before rename the receipt needs both inputs. A later sweep
          // reclaims the entire family once the publication is complete.
          for (const suffix of FAMILY_SUFFIXES) {
            retained.add(staging + '.previous' + suffix);
            if (source?.inputs.startsWith('linked:'))
              retained.add('lbug.staging.' + source.id + suffix);
          }
        }
      }
    }
    // storagePath describes the flat/cache root, including in branch-slot
    // metadata. The current locked directory is the generation boundary.
    return resolveEmbeddingRecovery(lockDir, meta.embeddingCheckpoint);
  } catch {
    return null;
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        /* best-effort */
      }
    }
  }
};

export const readEmbeddingRecovery = (lockDir: string, retained?: Set<string>) =>
  readRecoveryMetadata(lockDir, retained) ?? undefined;

/** A failed read cannot make a valid staging family an orphan. Defer those
 * files to the next successful sweep without authorizing them for use. */
export const readStagingRetention = (lockDir: string) => {
  const retained = new Set<string>();
  const recovery = readRecoveryMetadata(lockDir, retained);
  if (recovery === null)
    return (name: string) => STAGING_FILENAME.test(name.split('.', 3).join('.'));
  for (const name of recovery?.familyFiles ?? []) retained.add(name);
  return (name: string) => retained.has(name);
};
