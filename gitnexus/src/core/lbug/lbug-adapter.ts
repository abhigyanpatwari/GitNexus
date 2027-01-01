import type { BigIntStats } from 'node:fs';
import fs from 'fs/promises';
import { createReadStream, createWriteStream, existsSync, constants as fsConstants } from 'fs';
import { createInterface } from 'readline';
import { once } from 'events';
import { finished } from 'stream/promises';
import { setImmediate as yieldQueryRows } from 'node:timers/promises';
import path from 'path';
import lbug from '@ladybugdb/core';
import { closeQueryResults } from './query-result-utils.js';
import { chunk } from '../../lib/utils.js';
import { LBUG_QUERY_BATCH_SIZE, warnIfQueryTextUnbounded } from './query-batch.js';
import { escapeCypherString } from 'gitnexus-shared';
import { GLOBAL_NAME_FALLBACK_REASON, MODULE_MEMBERSHIP_REASON } from '../graph/edge-reasons.js';
import { withConnLock } from './conn-lock.js';
import {
  type DbIdentity,
  capturePrivateGraph,
  captureRetainedSwap,
  captureSwapInputs,
  dbIdentityChanged,
  matchesPendingSwap,
  statDbIdentity,
} from './db-identity.js';
import { isWalDriverActive } from './wal-driver-state.js';
import { KnowledgeGraph } from '../graph/types.js';
import { acquireAnalysisSlotLock } from '../../storage/analysis-slot-lock.js';
import { resolveSwapSource } from '../../storage/embedding-recovery.js';
import { acquireIndexLock, IndexLockTimeoutError } from '../../storage/index-lock.js';
import {
  loadMeta,
  tryReadMetaFile,
  type ContentRetention,
  type RepoMeta,
} from '../../storage/repo-meta.js';
import { resolveGraphPath, storeRootOfCheckoutSlot } from '../../storage/shared-store.js';
import { inspectRegisteredStorage } from '../../storage/storage-resolver.js';
import {
  INDEX_METADATA_FILE,
  LEGACY_METADATA_FILE,
  LBUG_DIRECTORY,
} from '../../storage/storage-constants.js';
import { allowsFtsCrashWalPark, hasRecoveredInPlaceFtsAbort } from '../search/fts-crash-marker.js';
import {
  NODE_TABLES,
  REL_TABLE_NAME,
  SCHEMA_QUERIES,
  EMBEDDING_TABLE_NAME,
  CREATE_VECTOR_INDEX_QUERY,
  STALE_HASH_SENTINEL,
  NodeTableName,
} from './schema.js';
// Analyze-only, but reached from MCP startup via `pool-adapter.js`. #2802
// proposed lazy-importing it; rejected — `core/search/bm25-index.ts` statically
// imports `normalizeFtsText` from `csv-generator.js`, and `local-backend.ts`
// dynamically imports bm25-index on the FTS query path, so deferring here
// relocates the startup cost to first query rather than removing it. The
// measured figures live in #2802; they were environment-bound, this is not.
import { streamAllCSVsToDisk, type StreamedCSVResult } from './csv-generator.js';
import type { GraphEmitManifest } from './graph-emit-sink.js';
import { getNodeTableColumnNames } from './node-table-layout.js';
import type { PdgEmitManifest } from './pdg-emit-sink.js';
import { PDG_EDGE_TYPES } from './pdg-emit-sink.js';
import { getNodeLabel as deriveNodeLabel, type WriteStreamFactory } from './rel-pair-routing.js';
import { EMBEDDABLE_LABELS } from '../embeddings/types.js';
import {
  abortCachedEmbeddingsBuilder,
  createCachedEmbeddingsBuilder,
  emptyCachedEmbeddingsSnapshot,
  finalizeCachedEmbeddingsSnapshot,
  ingestCachedEmbeddingRow,
  type CachedEmbeddingsSnapshot,
  type LoadCachedEmbeddingsOptions,
} from '../embeddings/embedding-restore-spill.js';
import {
  extensionManager,
  getFtsCapability,
  resolveAnalyzeInstallPolicy,
  type ExtensionEnsureOptions,
} from './extension-loader.js';
// Remedy classification for LOAD failures (#2374/#2383). Pure + node:fs only, so
// this adds no cycle: `extension-loader.ts` already depends on it.
import { diagnoseExtensionLoad, extractExtensionPath } from './extension-load-error.js';
import { resolveFtsVersionPair } from './vendored-extension-path.js';
import {
  classifyDeleteAllError,
  closeLbugConnection,
  drainLbugResourceReleases,
  HANDLE_RELEASE_PROBE_ATTEMPTS,
  HANDLE_RELEASE_PROBE_DELAY_MS,
  isDbBusyError,
  isOpenRetryExhausted,
  isStorageVersionMismatchError,
  isWalCorruptionError,
  throwIfStorageVersionMismatch,
  bufferPoolExhaustionRemedy,
  withReadBufferPoolRemedy,
  withWritableRecoveryPoolContext,
  openLbugConnection,
  sleep,
  toNativeSafePath,
  resolveNativeSafeStorageDir,
  WAL_RECOVERY_SUGGESTION,
  waitForWindowsHandleRelease,
  type LbugConnectionHandle,
} from './lbug-config.js';
import {
  assertReadOnlyFtsCrashSafe,
  cleanQuarantinedMissingShadowWals,
  finalizeLbugSidecarsAfterClose,
  guardWalQuarantine,
  type WalCrashEvidence,
  isMissingShadowSidecarError,
  isReadOnlyCheckpointInProgressError,
  isReadOnlyRecoveryFailure,
  isReadOnlyShadowReplayError,
  lbugLockRemediation,
  preflightLbugSidecars,
  quarantineWalForMissingShadow,
  readOnlyRecoveryFailureMessage,
  renameFailureMessage,
  shadowSidecarRecoveryMessage,
  sidecarPreflightDisabled,
} from './sidecar-recovery.js';
import { isProcessAlive } from '../../utils/process-identity.js';

import { logger } from '../logger.js';
import {
  SPRING_AUTO_CONFIGURATION_REASONS,
  SPRING_AUTO_CONFIGURATION_SYNTHETIC_ID_PREFIX,
} from '../ingestion/frameworks/spring/auto-configuration.js';
import { SPRING_AOP_EVIDENCE_ID_PREFIX } from '../ingestion/frameworks/spring/aop.js';
// ---------------------------------------------------------------------------
// Relationship CSV splitting — extracted for testability (PR #818)
// ---------------------------------------------------------------------------
// WriteStreamFactory is imported above from rel-pair-routing.ts (its canonical
// home) for splitRelCsvByLabelPair's signature; no external code imports it from
// here, so it is not re-exported.

/** Result of splitting the relationship CSV into per-label-pair files. */
export interface RelCsvSplitResult {
  relHeader: string;
  relsByPairMeta: Map<string, { csvPath: string; rows: number }>;
  pairWriteStreams: Map<string, import('fs').WriteStream>;
  skippedRels: number;
  totalValidRels: number;
}

/**
 * Split a relationship CSV into per-label-pair files on disk.
 *
 * @internal RETAINED AS A DIFFERENTIAL ORACLE. As of #2203 U2, production emit
 * routes relationships to per-pair files directly during the single pass (see
 * RelPairRouter in `rel-pair-routing.ts`), so this function has NO production
 * callers — it is kept ONLY so the byte-identity test in
 * `test/integration/csv-pipeline.test.ts` ("direct per-pair emit matches the
 * split oracle") can diff the direct-emit output against this proven path. Do
 * NOT delete it as dead code without also removing that test and accepting the
 * loss of the byte-identity guard (and likewise `test/unit/rel-csv-split.test.ts`).
 *
 * Streams the CSV line-by-line, routing each relationship to a file named
 * `rel_{fromLabel}_{toLabel}.csv`. Handles backpressure correctly: only one
 * drain listener per stream at a time, and readline resumes only when ALL
 * backpressured streams have drained.
 *
 * @param csvPath       Path to the combined relationship CSV
 * @param csvDir        Directory to write per-pair CSV files
 * @param validTables   Set of valid node table names
 * @param getNodeLabel  Function to extract the label from a node ID
 * @param wsFactory     Optional WriteStream factory (defaults to fs.createWriteStream)
 */
export const splitRelCsvByLabelPair = async (
  csvPath: string,
  csvDir: string,
  validTables: Set<string>,
  getNodeLabel: (id: string) => string,
  wsFactory: WriteStreamFactory = (p) => createWriteStream(p, 'utf-8'),
): Promise<RelCsvSplitResult> => {
  let relHeader = '';
  const relsByPairMeta = new Map<string, { csvPath: string; rows: number }>();
  const pairWriteStreams = new Map<string, import('fs').WriteStream>();
  let skippedRels = 0;
  let totalValidRels = 0;

  const inputStream = createReadStream(csvPath, 'utf-8');
  const rl = createInterface({ input: inputStream, crlfDelay: Infinity });

  // If any pair WriteStream errors (disk full, EMFILE, etc.) or the input
  // stream fails, we need to abort the pending `once(ws, 'drain')` await.
  // An AbortController gives us one signal to cancel all pending waits
  // without a custom state machine.
  const abortOnError = new AbortController();
  let streamError: Error | null = null;
  const markStreamError = (err: Error): void => {
    streamError ??= err;
    abortOnError.abort(err);
  };

  try {
    // `for await (const line of rl)` replaces the old manual
    // on('line')/pause()/resume()/waitingForDrain state machine: readline's
    // async iterator naturally serializes line delivery with our awaits, so
    // at most one ws can be in backpressure at a time and we just await its
    // 'drain' event.
    let isFirst = true;
    for await (const line of rl) {
      if (streamError) throw streamError;
      if (isFirst) {
        relHeader = line;
        isFirst = false;
        continue;
      }
      if (!line.trim()) continue;
      const match = line.match(/"([^"]*)","([^"]*)"/);
      if (!match) {
        skippedRels++;
        continue;
      }
      const fromLabel = getNodeLabel(match[1]);
      const toLabel = getNodeLabel(match[2]);
      if (!validTables.has(fromLabel) || !validTables.has(toLabel)) {
        skippedRels++;
        continue;
      }

      const pairKey = `${fromLabel}|${toLabel}`;
      let ws = pairWriteStreams.get(pairKey);
      if (!ws) {
        const pairCsvPath = path.join(csvDir, `rel_${fromLabel}_${toLabel}.csv`);
        ws = wsFactory(pairCsvPath);
        ws.on('error', markStreamError);
        pairWriteStreams.set(pairKey, ws);
        relsByPairMeta.set(pairKey, { csvPath: pairCsvPath, rows: 0 });
        if (!ws.write(relHeader + '\n')) {
          await once(ws, 'drain', { signal: abortOnError.signal });
        }
      }

      if (!ws.write(line + '\n')) {
        await once(ws, 'drain', { signal: abortOnError.signal });
      }
      relsByPairMeta.get(pairKey)!.rows++;
      totalValidRels++;
    }
    if (streamError) throw streamError;
  } catch (err) {
    // Tear down everything so no fd is left dangling. If the abort was caused
    // by a stream error, rethrow that error (more actionable than AbortError).
    for (const ws of pairWriteStreams.values()) ws.destroy();
    inputStream.destroy();
    throw streamError ?? err;
  } finally {
    // Readline 'close' fires before the underlying fs.ReadStream releases its
    // fd — on Windows that race caused ENOTEMPTY on the parent dir.
    // stream/promises.finished is the stdlib "wait until this stream is fully
    // closed" primitive and handles both success and error paths.
    await finished(inputStream).catch(() => {});
  }

  return { relHeader, relsByPairMeta, pairWriteStreams, skippedRels, totalValidRels };
};

let db: lbug.Database | null = null;
let conn: lbug.Connection | null = null;

// Serialize every operation on the shared singleton `conn`. LadybugDB's
// Connection is single-writer and is NOT safe for concurrent query execution;
// the periodic WAL-checkpoint driver overlapping a long `--pdg` COPY on this
// connection corrupted native state (`double free or corruption`). Each
// singleton-`conn` helper below runs its full query + drain inside withConnLock.
// Invariant: a wrapped helper MUST NOT call another wrapped helper (re-entry
// self-deadlocks); all current holders are leaf-level. `streamQuery` is
// deliberately NOT wrapped — its per-row callback can re-enter the adapter and
// it only runs on the read path where the checkpoint driver is inactive.
// See conn-lock.ts for the full rationale.
//
// The gate that decides whether an op must take withConnLock: only operations on
// the shared singleton `conn` serialize. Per-file / temp connections (distinct
// native objects with no shared engine state) must NOT block on — or be blocked
// by — the singleton's lock. Reads the live `conn` binding at call time (it's
// reassigned only at open/close, never mid-load).
const isSharedSingletonConn = (c: lbug.Connection): boolean => c === conn;

let currentDbPath: string | null = null;
let currentDbReadOnly = false;
let ftsLoaded = false;
let vectorExtensionLoaded = false;
// In-process guard so a repeated createVectorIndex() within one connection
// lifetime skips the DB round-trip (mirrors ensuredFTSIndexes). Reset wherever
// vectorExtensionLoaded resets, so it can never stay true against a swapped or
// closed connection.
let vectorIndexEnsured = false;

/**
 * In-process cache of FTS indexes observed against the current singleton
 * connection. Avoids repeated `CALL CREATE_FTS_INDEX` calls, which can trip
 * native duplicate-index/WAL edge cases. Cleared on re-init and close.
 *
 * Key format: `${tableName}:${indexName}`.
 */
const ensuredFTSIndexes = new Set<string>();

const ftsIndexKey = (tableName: string, indexName: string): string => `${tableName}:${indexName}`;

/**
 * Check if an error indicates a missing column or table (schema-level problem)
 * rather than a transient/connection error. Used for legacy DB fallback logic.
 */
const isMissingColumnOrTableError = (msg: string): boolean =>
  msg.includes('does not exist') ||
  // Kuzu-specific: "(table|column|property) ... not found" — narrow enough to avoid
  // matching transient errors like "connection not found" or "key not found".
  /(table|column|property).*not found/i.test(msg);

/** Expose the current Database for pool adapter reuse in tests. */
export const getDatabase = (): lbug.Database | null => db;

// Global session lock for operations that touch module-level lbug globals.
// This guarantees no DB switch can happen while an operation is running.
let sessionLock: Promise<void> = Promise.resolve();

/** Number of times to retry on a BUSY / lock-held error before giving up. */
const DB_LOCK_RETRY_ATTEMPTS = 3;
/** Base back-off in ms between BUSY retries (multiplied by attempt number). */
const DB_LOCK_RETRY_DELAY_MS = 500;

/**
 * Return true when the error message indicates a write was attempted against
 * a read-only LadybugDB connection. The MCP query pool opens DBs read-only,
 * so any path that calls a `CREATE_*` procedure there will surface this.
 * Index creation is owned by `gitnexus analyze` and either already happened
 * or will happen on the next run.
 */
export const isReadOnlyDbError = (err: unknown): boolean => {
  // Walk the `cause` chain (bounded) so a wrapped read-only error — e.g. the
  // pool adapter's `new Error('…read-only.', { cause: nativeReadOnlyErr })` —
  // is still detected by callers that only see the wrapper (#2068 follow-up).
  // The same strict regex is re-applied at each level, so a non-read-only
  // chain stays false; the depth bound guards a cyclic `cause`.
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur != null; depth++) {
    const msg = cur instanceof Error ? cur.message : String(cur);
    if (/read-only database/i.test(msg)) return true;
    cur = cur instanceof Error ? (cur as { cause?: unknown }).cause : undefined;
  }
  return false;
};

const isMissingFileError = (err: unknown): boolean => {
  const errno = err as NodeJS.ErrnoException;
  return errno?.code === 'ENOENT';
};

const extractErrnoCode = (err: unknown): string | undefined => {
  const errno = err as NodeJS.ErrnoException;
  return errno?.code;
};

const MAX_LOGGED_ERROR_MESSAGE_LENGTH = 160;

const summarizeError = (err: unknown): string =>
  (err instanceof Error ? err.message : String(err)).slice(0, MAX_LOGGED_ERROR_MESSAGE_LENGTH);

// ---------------------------------------------------------------------------
// Cross-process init lock
//
// Prevents a TOCTOU race in orphan sidecar cleanup: between checking that
// the main DB file is missing and unlinking sidecars, another process could
// create a fresh DB. The lock file (`${dbPath}.init.lock`) is created with
// O_CREAT | O_EXCL (atomic create-or-fail) and contains the owning PID +
// timestamp so stale locks from crashed processes can be reclaimed.
// ---------------------------------------------------------------------------

/** Maximum age (ms) before an init lock is considered stale. */
const INIT_LOCK_STALE_MS = 30_000;
/** Maximum attempts to acquire the init lock before giving up. */
const INIT_LOCK_MAX_ATTEMPTS = 6;
/** Delay between lock-acquisition retries (ms). */
const INIT_LOCK_RETRY_DELAY_MS = 500;

const initLockPath = (dbPath: string): string => `${dbPath}.init.lock`;

/**
 * Try to break a stale lock whose owning process has exited.
 * Returns `true` if the stale lock was removed (caller should retry acquire).
 * Returns `false` if the lock is still valid (another live process owns it).
 */
const tryBreakStaleLock = async (lockPath: string): Promise<boolean> => {
  try {
    const content = await fs.readFile(lockPath, 'utf-8');
    const parsed = JSON.parse(content) as { pid?: number; ts?: number };

    // If the owning process is still alive AND the lock is not stale, don't break.
    if (typeof parsed.pid === 'number' && isProcessAlive(parsed.pid)) {
      // Even a live process's lock can be stale if it's been held too long
      // (e.g. the process is hung). Check the timestamp.
      if (typeof parsed.ts === 'number' && Date.now() - parsed.ts < INIT_LOCK_STALE_MS) {
        return false;
      }
    }

    // PID is gone or lock exceeded INIT_LOCK_STALE_MS — reclaim it.
    await fs.unlink(lockPath);
    logger.warn(
      `GitNexus: removed stale init lock (pid=${parsed.pid ?? '?'}, age=${typeof parsed.ts === 'number' ? `${Date.now() - parsed.ts}ms` : '?'})`,
    );
    return true;
  } catch (err) {
    // Lock file disappeared between our read and unlink, or is unreadable.
    // Either way, let the caller retry the acquire.
    if (isMissingFileError(err)) return true;
    // Permission error or corrupt content — log and let caller retry.
    const code = extractErrnoCode(err);
    logger.warn(
      `GitNexus: unable to inspect init lock (${code ?? 'UNKNOWN'}): ${summarizeError(err)}`,
    );
    return false;
  }
};

type InitHandle = Awaited<ReturnType<typeof fs.open>>;

// Check the identity of the file we created, even if a successor wrote
// exactly the same PID and timestamp. Never follow a replacement symlink.
const removeOwnedInitLock = async (lockPath: string, created: BigIntStats, ts?: number) => {
  const current = await fs.lstat(lockPath, { bigint: true });
  if (
    current.isFile() &&
    current.nlink === 1n &&
    created.ino > 0n &&
    created.dev > 0n &&
    current.ino === created.ino &&
    current.dev === created.dev &&
    (ts === undefined || Date.now() - ts < INIT_LOCK_STALE_MS)
  )
    await fs.unlink(lockPath);
};

const discardPartialLock = async (lockPath: string, handle: InitHandle) => {
  // A partial payload cannot be reclaimed by the stale-lock parser.
  // Keep the exclusive handle open while checking the directory entry.
  try {
    await removeOwnedInitLock(lockPath, await handle.stat({ bigint: true }));
  } catch {
    // Leave an uncertain or busy entry alone.
  } finally {
    await handle.close().catch(() => {});
  }
};

const writeInitLock = async (handle: InitHandle, lockPath: string, payload: string, ts: number) => {
  let created: BigIntStats;
  try {
    await handle.writeFile(payload);
    created = await handle.stat({ bigint: true });
  } catch (error) {
    await discardPartialLock(lockPath, handle);
    throw error;
  }
  try {
    await handle.close();
  } catch (error) {
    // The failed handle is unreliable. Read and stat the same descriptor,
    // then recheck the entry and lease after the last blocking operation.
    try {
      const check = await fs.open(
        lockPath,
        fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
      );
      try {
        const opened = await check.stat({ bigint: true });
        if (
          opened.isFile() &&
          opened.dev === created.dev &&
          opened.ino === created.ino &&
          (await fs.readFile(check, 'utf8')) === payload
        )
          await removeOwnedInitLock(lockPath, created, ts);
      } finally {
        await check.close();
      }
    } catch {
      // Preserve the original close error when cleanup is uncertain.
    }
    throw error;
  }

  const release = async () => {
    try {
      await removeOwnedInitLock(lockPath, created, ts);
    } catch (err) {
      if (!isMissingFileError(err)) {
        const code = extractErrnoCode(err);
        logger.warn(
          `GitNexus: failed to release init lock (${code ?? 'UNKNOWN'}): ${summarizeError(err)}`,
        );
      }
    }
  };
  // Once this owner releases, a new owner may even reuse the same PID
  // and timestamp. Share the first release across all subsequent calls.
  let released: Promise<void> | undefined;
  return () => (released ??= release());
};

/**
 * Acquire a cross-process init lock for `dbPath`.
 * Uses `O_CREAT | O_EXCL` for atomic create-or-fail semantics.
 *
 * Returns an idempotent release function. Cooperating writers use exclusive
 * creation and stale-lock recovery. Path checks and unlink are separate
 * operations and cannot protect against independent filesystem changes.
 *
 * Throws if the lock cannot be acquired after `INIT_LOCK_MAX_ATTEMPTS`.
 */
export const acquireInitLock = async (dbPath: string): Promise<() => Promise<void>> => {
  const lockPath = initLockPath(dbPath);
  const ts = Date.now();
  const payload = JSON.stringify({ pid: process.pid, ts });

  // Ensure the parent directory exists before creating the lock file.
  // On a fresh repo the `.gitnexus/` directory may not exist yet, and
  // fs.open with O_CREAT | O_EXCL would fail with ENOENT.
  await fs.mkdir(path.dirname(lockPath), { recursive: true });

  for (let attempt = 1; attempt <= INIT_LOCK_MAX_ATTEMPTS; attempt++) {
    let handle: InitHandle;
    try {
      handle = await fs.open(
        lockPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        throw err; // Unexpected error — propagate immediately
      }

      // Lock file exists — check if it's stale
      const broken = await tryBreakStaleLock(lockPath);
      if (broken && attempt < INIT_LOCK_MAX_ATTEMPTS) {
        continue; // Stale lock removed — retry immediately
      }

      if (attempt === INIT_LOCK_MAX_ATTEMPTS) {
        throw new Error(
          `GitNexus: unable to acquire init lock after ${INIT_LOCK_MAX_ATTEMPTS} attempts — ` +
            `another gitnexus process may be initializing the same database (${lockPath})`,
        );
      }

      // Live process holds the lock — wait and retry
      await new Promise((resolve) => setTimeout(resolve, INIT_LOCK_RETRY_DELAY_MS));
      continue;
    }
    return writeInitLock(handle, lockPath, payload, ts);
  }

  // Unreachable — loop always throws or returns
  throw new Error('GitNexus: init lock acquisition failed unexpectedly');
};

/** Exported for testing — returns the lock file path for a given dbPath. */
export const _initLockPathForTest = initLockPath;

const runWithSessionLock = async <T>(operation: () => Promise<T>): Promise<T> => {
  const previous = sessionLock;
  let release: (() => void) | null = null;
  sessionLock = new Promise<void>((resolve) => {
    release = resolve;
  });

  await previous;
  try {
    return await operation();
  } finally {
    release?.();
  }
};

const normalizeCopyPath = (filePath: string): string =>
  toNativeSafePath(filePath).replace(/\\/g, '/');

// Single-result convenience wrapper over the shared best-effort closer
// (drainQueryResult / readQueryRows close one cursor at a time).
const closeQueryResult = async (result: lbug.QueryResult): Promise<void> => {
  await closeQueryResults(result);
};

const drainQueryResult = async (
  queryResult: lbug.QueryResult | lbug.QueryResult[],
): Promise<void> => {
  const results = Array.isArray(queryResult) ? queryResult : [queryResult];
  let firstError: unknown;
  let hasError = false;
  for (const result of results) {
    try {
      await result.getAll();
    } catch (err) {
      if (!hasError) {
        firstError = err;
        hasError = true;
      }
    } finally {
      await closeQueryResult(result);
    }
  }
  if (hasError) throw firstError;
};

const readQueryRows = async (
  queryResult: lbug.QueryResult | lbug.QueryResult[],
): Promise<any[]> => {
  const results = Array.isArray(queryResult) ? queryResult : [queryResult];
  let rows: any[] = [];
  let firstError: unknown;
  let hasError = false;
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    try {
      const resultRows = await result.getAll();
      if (i === 0) rows = resultRows;
    } catch (err) {
      if (!hasError) {
        firstError = err;
        hasError = true;
      }
    } finally {
      await closeQueryResult(result);
    }
  }
  if (hasError) throw firstError;
  return rows;
};

// Deliberately NOT covered by `warnIfQueryTextUnbounded` (#2915): this is the
// write/DDL raw path, and `batchInsertNodesToLbug` inlines a node's `content`
// here, so any source file over the 64 KB text ceiling would trip the heuristic
// on a query that is entirely legitimate. The guard sits on the read entry
// points (`executePrepared`, `streamQuery`), which is where a caller-sized list
// gets spliced into query TEXT.
const queryAndDrain = async (targetConn: lbug.Connection, cypher: string): Promise<void> => {
  const run = async (): Promise<void> => {
    const queryResult = await targetConn.query(cypher);
    await drainQueryResult(queryResult);
  };
  // Serialize only when this runs on the shared singleton connection (the bulk
  // node/relationship COPY captures `writeConn = conn`); per-file / temp
  // connections skip the lock — see isSharedSingletonConn.
  return isSharedSingletonConn(targetConn) ? withConnLock(run) : run();
};

// determinism: probe — existence only. Every call site runs this through
// `queryAndDrain`, which drains and discards the rows; the ONLY observable is
// whether the read-only shadow replay throws, so no row identity is read.
const READ_ONLY_SHADOW_REPLAY_PROBE = 'MATCH (n) RETURN n LIMIT 1';

// The durability half of writable recovery: replayed pages only persist when
// an explicit CHECKPOINT applies them to the main file (see
// recoverReadOnlyViaWritableOpen).
const RECOVERY_CHECKPOINT_QUERY = 'CHECKPOINT';

/**
 * Serve-side entry to the shared WAL-quarantine safety gate. Refuses (throws)
 * when the `.shadow` is present on disk or the orphan WAL is too large to
 * safely discard; returns silently otherwise. The policy itself lives in
 * `guardWalQuarantine` (sidecar-recovery.ts) so serve and the MCP pool share
 * one source of truth (PR #1747 review D2; issue #2382 review, Finding B).
 */
const refuseLargeWalQuarantine = async (
  dbPath: string,
  mode: 'read-only' | 'writable',
  triggeringErr: unknown,
  crashEvidence?: WalCrashEvidence,
): Promise<void> => {
  // Latitude defaults to refusal. Only the analyze writer passes
  // `fts-inplace-checkpointed`; serve never does (R9).
  await guardWalQuarantine(dbPath, mode, triggeringErr, logger, crashEvidence);
};

const reopenReadOnlyAfterMissingShadow = async (
  dbPath: string,
  err: unknown,
  resources: Pick<LbugInitOptions, 'bufferPoolBytes' | 'threads'> = {},
): Promise<LbugConnectionHandle> => {
  await refuseLargeWalQuarantine(dbPath, 'read-only', err);
  try {
    await quarantineWalForMissingShadow(dbPath, {
      logger,
      level: 'warn',
      reason: 'read-only recovery',
    });
  } catch (renameErr) {
    throw new Error(renameFailureMessage(dbPath, renameErr));
  }

  const reopened = await openLbugConnection(lbug, dbPath, { ...resources, readOnly: true });
  try {
    await queryAndDrain(reopened.conn, READ_ONLY_SHADOW_REPLAY_PROBE);
    return reopened;
  } catch (retryErr) {
    await closeLbugConnection(reopened);
    if (isMissingShadowSidecarError(retryErr) || isReadOnlyShadowReplayError(retryErr)) {
      throw new Error(shadowSidecarRecoveryMessage(dbPath, retryErr));
    }
    throw retryErr;
  }
};

const writableFtsCrashWalEvidence = async (
  dbPath: string,
): Promise<WalCrashEvidence | undefined> => {
  try {
    const meta = await loadMeta(path.dirname(dbPath));
    if (
      meta &&
      (allowsFtsCrashWalPark(meta.incrementalInProgress) ||
        hasRecoveredInPlaceFtsAbort(meta.capabilities?.fts))
    ) {
      return { kind: 'fts-inplace-checkpointed' };
    }
  } catch {
    return undefined;
  }
  return undefined;
};

const reopenWritableAfterMissingShadow = async (
  dbPath: string,
  err: unknown,
  options: LbugInitOptions = {},
): Promise<LbugConnectionHandle> => {
  // Analyze writers may park a leftover in-place FTS abort WAL. Serve/embed
  // refuse first via assertReadOnlyFtsCrashSafe and must not pass this
  // evidence themselves (R9); read-only reopen never parks.
  await refuseLargeWalQuarantine(
    dbPath,
    'writable',
    err,
    await writableFtsCrashWalEvidence(dbPath),
  );
  try {
    await quarantineWalForMissingShadow(dbPath, {
      logger,
      level: 'warn',
      reason: 'writable recovery',
    });
  } catch (renameErr) {
    throw new Error(renameFailureMessage(dbPath, renameErr));
  }

  return options.bufferPoolBytes !== undefined || options.threads !== undefined
    ? await openLbugConnection(lbug, dbPath, {
        bufferPoolBytes: options.bufferPoolBytes,
        threads: options.threads,
      })
    : await openLbugConnection(lbug, dbPath);
};

const ensureReadOnlyConnectionUsable = async (
  dbPath: string,
  handle: LbugConnectionHandle,
  resources: Pick<LbugInitOptions, 'bufferPoolBytes' | 'threads'> = {},
  probeOnly = false,
): Promise<LbugConnectionHandle> => {
  let shadowReplayErr: unknown;
  try {
    await queryAndDrain(handle.conn, READ_ONLY_SHADOW_REPLAY_PROBE);
    return handle;
  } catch (err) {
    if (probeOnly) {
      await closeLbugConnection(handle);
      throw err;
    }
    if (isMissingShadowSidecarError(err)) {
      await closeLbugConnection(handle);
      return await reopenReadOnlyAfterMissingShadow(dbPath, err, resources);
    }
    if (!isReadOnlyShadowReplayError(err) && !isReadOnlyCheckpointInProgressError(err)) {
      await closeLbugConnection(handle);
      throw err;
    }
    shadowReplayErr = err;
  }

  await closeLbugConnection(handle);
  return await recoverReadOnlyViaWritableOpen(dbPath, shadowReplayErr, resources);
};

/**
 * Clear an interrupted-checkpoint / pending-shadow-replay state by opening the
 * database WRITABLE once — probe (forces the WAL replay) then an explicit
 * CHECKPOINT (persists it; see the comment at the call site) — and reopening
 * read-only. Recovery for every read-only refusal an interrupted checkpoint
 * produces — `isReadOnlyShadowReplayError` and
 * `isReadOnlyCheckpointInProgressError` — shared by the probe path
 * (`ensureReadOnlyConnectionUsable`) and the open path (`doInitLbug`'s
 * read-only branch, where the native open itself refuses before any probe can
 * run). Homelab repro 2026-09-19: a wiki pod killed mid-CHECKPOINT left the
 * checkpoint sidecars behind, and every read-only open thereafter failed until
 * a writable open (any `gitnexus analyze`) recovered it — this makes the read
 * path self-heal instead.
 */
const recoverReadOnlyViaWritableOpen = async (
  dbPath: string,
  triggeringErr: unknown,
  resources: Pick<LbugInitOptions, 'bufferPoolBytes' | 'threads'> = {},
): Promise<LbugConnectionHandle> => {
  let writable: LbugConnectionHandle;
  try {
    writable =
      resources.bufferPoolBytes !== undefined || resources.threads !== undefined
        ? await openLbugConnection(lbug, dbPath, resources)
        : await openLbugConnection(lbug, dbPath);
  } catch (openErr) {
    const code = extractErrnoCode(openErr);
    if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') {
      throw new Error(
        readOnlyRecoveryFailureMessage(dbPath, triggeringErr) +
          '\n  The workspace appears to be read-only — mount it read-write to perform WAL recovery,' +
          ' or re-run `gitnexus analyze` on a writable filesystem to rebuild the index.',
      );
    }
    throw withWritableRecoveryPoolContext(openErr);
  }
  let missingShadowError: unknown;
  let probeSucceeded = false;
  try {
    await queryAndDrain(writable.conn, READ_ONLY_SHADOW_REPLAY_PROBE);
    probeSucceeded = true;
    // Load-bearing durability step (engine 0.19.1 matrix, homelab repro
    // 2026-09-19): the probe replays the WAL in MEMORY only. Without an
    // explicit CHECKPOINT the engine drops those pages at close and the
    // follow-up read-only open silently serves the pre-checkpoint state.
    // CHECKPOINT applies the replay to the main file, consuming the
    // `lbug.wal.checkpoint` / `lbug.shadow` sidecars and clearing the
    // checkpoint locks the interrupted checkpoint left behind.
    await queryAndDrain(writable.conn, RECOVERY_CHECKPOINT_QUERY);
  } catch (err) {
    if (!probeSucceeded && isMissingShadowSidecarError(err)) {
      missingShadowError = err;
    } else {
      throw withWritableRecoveryPoolContext(err);
    }
  } finally {
    await closeLbugConnection(writable);
  }
  if (missingShadowError) {
    return await reopenReadOnlyAfterMissingShadow(dbPath, missingShadowError, resources);
  }

  const reopened = await openLbugConnection(lbug, dbPath, { ...resources, readOnly: true });
  try {
    await queryAndDrain(reopened.conn, READ_ONLY_SHADOW_REPLAY_PROBE);
    return reopened;
  } catch (err) {
    await closeLbugConnection(reopened);
    if (
      isMissingShadowSidecarError(err) ||
      isReadOnlyShadowReplayError(err) ||
      isReadOnlyCheckpointInProgressError(err)
    ) {
      throw new Error(readOnlyRecoveryFailureMessage(dbPath, err));
    }
    throw err;
  }
};

const resetOpenConnectionState = (): void => {
  currentDbPath = null;
  ftsLoaded = false;
  vectorExtensionLoaded = false;
  vectorIndexEnsured = false;
  ensuredFTSIndexes.clear();
};

const runSchemaCreationQueries = async (dbPath: string): Promise<unknown | null> => {
  for (const schemaQuery of SCHEMA_QUERIES) {
    try {
      await queryAndDrain(conn, schemaQuery);
    } catch (err) {
      if (isMissingShadowSidecarError(err)) {
        return err;
      }

      const msg = err instanceof Error ? err.message : String(err);
      // Suppression list:
      //   - "already exists": expected idempotent re-create on existing DBs
      //   - "could not set lock on file": LadybugDB v0.18.0 emits this on
      //     Windows when CREATE NODE TABLE runs against a path that was
      //     just opened (the WAL handle from a fresh Database briefly
      //     contests the table's first-write lock). The table is created
      //     anyway and any genuine cross-process lock contention surfaces
      //     on the next operation via withLbugDb's retry. Logging it here
      //     would just be noise in CI.
      //
      // WAL corruption: the first DDL write after DB open triggers WAL
      // replay — if the WAL file was left in a corrupt state by an
      // interrupted previous run, the native engine throws here. Rather
      // than logging a WARN and continuing in a broken state, close the
      // DB cleanly and surface an actionable error so the caller (serve,
      // MCP, analyze) can exit with a clear recovery message.
      if (isWalCorruptionError(err)) {
        await safeClose();
        resetOpenConnectionState();
        throw new Error(
          `LadybugDB WAL corruption detected at ${dbPath}. ${WAL_RECOVERY_SUGGESTION}\n` +
            `  Original error: ${msg.slice(0, 200)}`,
        );
      }
      if (isStorageVersionMismatchError(err)) {
        await safeClose();
        resetOpenConnectionState();
        throwIfStorageVersionMismatch(err);
      }
      if (!msg.includes('already exists') && !isDbBusyError(err) && !isReadOnlyDbError(err)) {
        logger.warn(`⚠️ Schema creation warning: ${msg.slice(0, 120)}`);
      }
    }
  }

  return null;
};

export interface LbugInitOptions {
  /** Open existing rows read-only; interrupted WAL recovery may reopen writable. */
  readOnly?: boolean;
  skipFts?: boolean;
  bufferPoolBytes?: number;
  threads?: number;
}

export const initLbug = async (dbPath: string, options: LbugInitOptions = {}) => {
  return runWithSessionLock(async () => {
    if (options.bufferPoolBytes !== undefined || options.threads !== undefined)
      await drainLbugResourceReleases();
    return ensureLbugInitialized(dbPath, options);
  });
};

interface ReadPublicationStamp {
  generation?: string;
  indexedAt?: string;
  stagedSwap?: string;
  retainedPath?: string;
  retainedSwap?: NonNullable<RepoMeta['incrementalInProgress']>['stagedSwap'];
}

interface ReadIdentity extends ReadPublicationStamp {
  file: DbIdentity;
  metadata: DbIdentity | null;
}

/** A present entry certifies the reader. A null value still requires a fresh
 * open before adopting a publication identity. Never trust a raw handle. */
const readIdentities = new WeakMap<lbug.Connection, ReadIdentity | null>();

/** Compare the vector receipt with the handle selected under withLbugDb's
 * session lock. A failed refresh may have retained an earlier generation
 * even when the requested filename stayed the same. */
export const readerMatchesPublication = (dbPath: string, meta: RepoMeta | null): boolean => {
  const selected = conn && readIdentities.get(conn);
  if (!currentDbReadOnly || currentDbPath !== dbPath || !selected) return false;
  if (selected.generation)
    return meta?.graphGeneration?.version === 1 && meta.graphGeneration.id === selected.generation;
  return !meta?.graphGeneration && selected.indexedAt === meta?.indexedAt;
};

// A busy registered reader needs a fresh open, but can still be the only
// verified fallback if a writer interrupts during the retry delay.
const busyReaders = new WeakSet<lbug.Connection>();

/** An immutable commit can be shared by several checkouts. Only the checkout
 * that verified a reader can reuse it during its next private publication. */
export interface ReaderOwner {
  readonly name: string;
  readonly path: string;
  readonly storagePath: string;
}

const readerOwners = new WeakMap<lbug.Connection, ReaderOwner>();

const statReadIdentity = async (
  dbPath: string,
  directory = path.dirname(dbPath),
): Promise<ReadIdentity | null> => {
  const file = await statDbIdentity(dbPath);
  if (!file) return null;
  // saveMeta replaces the primary receipt atomically, including when an
  // in-place update preserves the database's size and modification time.
  const metadata = await statDbIdentity(path.join(directory, INDEX_METADATA_FILE));
  return { file, metadata };
};

const sameReadIdentity = (before: ReadIdentity, after: ReadIdentity | null): boolean =>
  !!after &&
  !dbIdentityChanged(before.file, after.file) &&
  Boolean(before.metadata) === Boolean(after.metadata) &&
  !dbIdentityChanged(before.metadata, after.metadata);

/** Use the analyzer's slot without creating missing directories or sweeping
 * staging files. A staged writer can hold it while the published file is
 * still intact. A timeout permits only a separately verified read-only probe. */
const acquireReadSlot = async (directory: string, hasReader: boolean) => {
  if (!existsSync(directory)) return;
  try {
    // Shared and branch writers also take admission gates for GC. Readers
    // only need the same final slot lock and must not create those gates.
    const acquire =
      storeRootOfCheckoutSlot(directory) || path.basename(path.dirname(directory)) === 'branches'
        ? acquireIndexLock
        : acquireAnalysisSlotLock;
    return await acquire(directory, {
      sweep: false,
      timeoutMs: hasReader ? 1 : DB_LOCK_RETRY_DELAY_MS,
    });
  } catch (error) {
    if (error instanceof IndexLockTimeoutError) return;
    if (hasReader) return null;
    throw error;
  }
};

/** Reuse the storage resolver's owned filename and regular-file checks.
 * Standalone databases can share a directory without sharing a publication. */
const isSlotGraph = (dbPath: string) =>
  resolveGraphPath(path.dirname(dbPath), { graphPath: path.basename(dbPath) }) === dbPath;

const hasIncompleteWrite = (
  dbPath: string,
  directory: string,
  meta: RepoMeta | null,
  requireReceipt: boolean,
): boolean => {
  if (requireReceipt && !meta?.graphGeneration?.id && !meta?.indexedAt) return true;
  if (meta) {
    if (meta.incrementalInProgress || meta.graphWriteCollapsed) return true;
    // A clean receipt certifies its own file only. Another generation may
    // have been published before the first unlocked identity sample.
    return resolveGraphPath(directory, meta) !== dbPath;
  }
  // Standalone databases have no metadata. A present but unreadable marker
  // cannot prove that an interrupted write finished.
  return (
    existsSync(path.join(directory, INDEX_METADATA_FILE)) ||
    existsSync(path.join(directory, LEGACY_METADATA_FILE))
  );
};

type DirtyWrite = NonNullable<RepoMeta['incrementalInProgress']>;
type SwapReceipt = NonNullable<DirtyWrite['stagedSwap']>;

const validPendingSwap = (meta: RepoMeta, dirty: DirtyWrite, swap: SwapReceipt) =>
  !(
    // readPublication already validated any directory aliases against
    // the exact registration. Still require both ownership fields.
    (
      typeof meta.repoPath !== 'string' ||
      !meta.repoPath ||
      typeof meta.storagePath !== 'string' ||
      !meta.storagePath ||
      meta.graphWriteCollapsed !== undefined ||
      dirty.attemptId !== undefined ||
      (dirty.checkpointSucceeded !== undefined &&
        (dirty.writePlan !== 'in-place' ||
          typeof dirty.checkpointSucceeded !== 'boolean' ||
          (dirty.phase !== 'graph-reconciliation' && dirty.phase !== 'fts'))) ||
      !Number.isSafeInteger(dirty.startedAt) ||
      dirty.startedAt <= 0 ||
      !Number.isSafeInteger(dirty.toWriteCount) ||
      dirty.toWriteCount < 0 ||
      (dirty.writePlan !== 'in-place' && dirty.phase !== 'pre-write' && dirty.toWriteCount !== 0) ||
      swap.version !== 1 ||
      typeof swap.id !== 'string' ||
      swap.id.length !== 36 ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(swap.id) ||
      typeof swap.inputs !== 'string' ||
      swap.inputs.length > 256
    )
  );

const immutableSwap = (dirty: DirtyWrite, meta: RepoMeta, dbPath: string, directory: string) =>
  ((dirty.writePlan === 'staging' &&
    (dirty.phase === 'full-rebuild' || dirty.phase === 'shared-publication')) ||
    (process.platform === 'win32' &&
      dirty.writePlan === 'in-place' &&
      dirty.toWriteCount === 0 &&
      (dirty.phase === 'full-rebuild' || dirty.phase === 'fts'))) &&
  meta.graphPath === dbPath &&
  path.isAbsolute(dbPath) &&
  path.dirname(dbPath) !== directory;

const verifySharedPredecessor = async (
  dbPath: string,
  directory: string,
  meta: RepoMeta,
  dirty: DirtyWrite,
  swap: SwapReceipt,
  immutable: boolean,
): Promise<ReadPublicationStamp | undefined> => {
  const { assertLbugPublicationReady } = await import('./publication.js');
  if (
    !storeRootOfCheckoutSlot(directory) ||
    (!immutable &&
      (dirty.writePlan !== undefined ||
        path.dirname(dbPath) !== directory ||
        (meta.graphPath !== undefined && meta.graphPath !== path.basename(dbPath)))) ||
    dbPath !== resolveGraphPath(directory, meta)
  )
    return;
  await assertLbugPublicationReady(dbPath);
  if (swap.inputs === (await capturePrivateGraph(dbPath)))
    return {
      stagedSwap: swap.id + swap.inputs,
      retainedSwap: immutable ? swap : undefined,
    };
};

const permitsFlatSwap = (dirty: DirtyWrite, swap: SwapReceipt): boolean => {
  if (dirty.writePlan === 'in-place') {
    // Only the independent copy can survive an in-place writer. Neither a
    // link nor a fingerprint of the mutable filename is sufficient.
    if (
      !swap.inputs.startsWith('retained:') ||
      !dirty.phase ||
      (dirty.phase === 'full-rebuild' &&
        (process.platform !== 'win32' || dirty.toWriteCount !== 0)) ||
      ![
        'pre-write',
        'full-rebuild',
        'importer-bfs',
        'effective-write-set',
        'escalated-full-write',
        'load-graph',
        'graph-reconciliation',
        'fts',
      ].includes(dirty.phase)
    )
      return false;
  } else if (
    dirty.writePlan !== 'staging' ||
    (dirty.phase !== 'pre-write' &&
      dirty.phase !== 'full-rebuild' &&
      dirty.phase !== 'escalated-full-write')
  )
    return false;
  return true;
};

const verifyFlatPredecessor = async (
  dbPath: string,
  dirty: DirtyWrite,
  swap: SwapReceipt,
): Promise<ReadPublicationStamp | undefined> => {
  const { assertLbugPublicationReady } = await import('./publication.js');
  const source = resolveSwapSource(swap.id, swap.inputs);
  if (!source || (source.id !== swap.id && dirty.phase !== 'full-rebuild')) return;
  const staged = `${dbPath}.staging.${source.id}`;
  const linked = source.inputs.startsWith('linked:');
  const retainedPath = `${dbPath}.staging.${swap.id}.previous`;
  if (linked || swap.inputs.startsWith('retained:')) {
    await assertLbugPublicationReady(retainedPath);
    if (!linked) {
      // A recovery or a filesystem without hard links can pin an
      // isolated predecessor with an exact single-link identity.
      const stamp = await capturePrivateGraph(retainedPath);
      if (stamp && swap.inputs === 'retained:' + stamp)
        return { stagedSwap: swap.id + stamp, retainedPath, retainedSwap: swap };
      return;
    }
  }
  // Sample in publication order. If rename consumes the staging name
  // during the first sample, the predecessor is now at its retained path.
  const before = await captureSwapInputs(staged, dbPath, linked, undefined, retainedPath);
  if (before && matchesPendingSwap(source.inputs, before)) {
    await Promise.all([assertLbugPublicationReady(staged), assertLbugPublicationReady(dbPath)]);
    return { stagedSwap: swap.id + source.id + before, retainedSwap: linked ? swap : undefined };
  }
  if (!linked) return;
  const after = await captureRetainedSwap(staged, dbPath, source.inputs, retainedPath);
  if (!after) return;
  // A later recovery swap will replace the failed live inode again.
  // Bind the original, now isolated predecessor to its exact stamp.
  const retainedSwap = { ...swap, inputs: 'retained:' + after.split('/')[1] };
  return { stagedSwap: swap.id + after, retainedPath, retainedSwap };
};

/** Open only a verified predecessor, strictly read-only. Neither a dirty
 * in-place file nor the new, uncertified graph can qualify. */
const verifyPendingSwap = async (
  dbPath: string,
  directory: string,
  meta: RepoMeta,
): Promise<ReadPublicationStamp | undefined> => {
  const dirty = meta.incrementalInProgress;
  if (!dirty?.stagedSwap) return;
  const swap = dirty.stagedSwap;
  if (!validPendingSwap(meta, dirty, swap)) return;
  try {
    const immutable = immutableSwap(dirty, meta, dbPath, directory);
    // Windows cannot rely on renaming an open file. A pinned commit in
    // the store and a separate retained copy are both outside the writer.
    if (process.platform === 'win32' && !immutable && !swap.inputs.startsWith('retained:')) return;
    if (dirty.phase === 'shared-publication' || immutable) {
      return await verifySharedPredecessor(dbPath, directory, meta, dirty, swap, immutable);
    }
    if (
      dbPath !== path.join(directory, LBUG_DIRECTORY) ||
      meta.graphPath !== undefined ||
      meta.graphGeneration !== undefined ||
      !permitsFlatSwap(dirty, swap)
    )
      return;
    return await verifyFlatPredecessor(dbPath, dirty, swap);
  } catch {
    return;
  }
};

const validIndexDate = (meta: RepoMeta | null) =>
  typeof meta?.indexedAt === 'string' && Number.isFinite(Date.parse(meta.indexedAt))
    ? meta.indexedAt
    : undefined;

const validGenerationId = (receipt: RepoMeta['graphGeneration']) =>
  receipt?.version === 1 && typeof receipt.id === 'string' && /^[a-f0-9]{32}$/.test(receipt.id)
    ? receipt.id
    : undefined;

const readPublication = async (
  dbPath: string,
  directory = path.dirname(dbPath),
  requireReceipt = false,
  owner?: Pick<ReaderOwner, 'path' | 'storagePath'>,
  requirePrimary = false,
): Promise<ReadPublicationStamp & { incomplete: boolean }> => {
  if (!isSlotGraph(dbPath)) return { incomplete: false };
  // A disappearing primary cannot turn a registered publication into a
  // standalone DB or resurrect the previous compatibility mirror.
  const meta = requirePrimary
    ? await tryReadMetaFile(directory, INDEX_METADATA_FILE)
    : await loadMeta(directory);
  if (requirePrimary && !meta) return { incomplete: true };
  if (
    owner &&
    meta &&
    ((meta.repoPath !== undefined && meta.repoPath !== owner.path) ||
      (meta.storagePath !== undefined && meta.storagePath !== directory)) &&
    // The registry validator resolves directory aliases. Never infer that
    // different registrations can share a reader from that physical match.
    (await inspectRegisteredStorage(owner)).state !== 'owned'
  )
    return { incomplete: true };
  const indexedAt = validIndexDate(meta);
  const receipt = meta?.graphGeneration;
  const generation = validGenerationId(receipt);
  if (receipt !== undefined && !generation) return { incomplete: true };
  if (requirePrimary && owner && indexedAt && meta?.incrementalInProgress?.stagedSwap) {
    const verified = await verifyPendingSwap(dbPath, directory, meta);
    if (verified) return { incomplete: false, generation, indexedAt, ...verified };
    return { incomplete: true };
  }
  if (hasIncompleteWrite(dbPath, directory, meta, requireReceipt)) return { incomplete: true };
  return { incomplete: false, generation, indexedAt };
};

/** Carry forward only a predecessor that a registered reader could open.
 * This does not clear the interrupted write or authorize use by the analyzer. */
export const retainedSwapForRecovery = async (dbPath: string, repoPath: string) => {
  const storagePath = path.dirname(dbPath);
  const publication = await readPublication(
    resolveGraphPath(storagePath),
    storagePath,
    true,
    { path: repoPath, storagePath },
    true,
  );
  return publication.retainedSwap;
};

/** A completed generation can reuse every file stat. Conversely, an
 * unrelated metadata rewrite can replace the receipt for the same graph.
 * Legacy writers atomically replace their receipt. A distinct valid date
 * can identify it even when both observed file identities repeat. */
const hasNewReceipt = (before: ReadIdentity | null | undefined, after: ReadIdentity | null) => {
  if (!before || !after?.metadata) return false;
  if (before.generation && after.generation) return before.generation !== after.generation;
  if (after.metadata.ino && before.metadata?.ino !== after.metadata.ino) return true;
  return !!before.indexedAt && !!after.indexedAt && before.indexedAt !== after.indexedAt;
};

/** With no lock, bracket both metadata reads and the open with the identity
 * samples. Sampling inside the metadata reads can capture the same dirty
 * file twice while the writer publishes just before the final marker check. */
const stableUnlockedRead = async (
  dbPath: string,
  before: ReadIdentity,
  directory?: string,
  requireReceipt = false,
  owner?: ReaderOwner,
): Promise<boolean> => {
  // The writer can advance its dirty phase during the probe. Recheck its
  // primary receipt around the same isolated file, never the live writer.
  const file = before.retainedPath ?? dbPath;
  const expected = before.retainedPath ? await statReadIdentity(file, directory) : before;
  if (!expected || dbIdentityChanged(before.file, expected.file)) return false;
  const stillSelected = async () => {
    const publication = await readPublication(
      dbPath,
      directory,
      requireReceipt,
      owner,
      !!owner && !!before.metadata,
    );
    return (
      !publication.incomplete &&
      before.stagedSwap === publication.stagedSwap &&
      before.retainedPath === publication.retainedPath &&
      (!before.generation || before.generation === publication.generation) &&
      (!before.indexedAt || before.indexedAt === publication.indexedAt)
    );
  };
  if (!(await stillSelected())) return false;
  const after = await statReadIdentity(file, directory);
  if (sameReadIdentity(expected, after)) return true;
  // A phase update replaces the receipt. Both a retained file and a
  // verified commit outside the checkout stay isolated from the writer.
  // Revalidate the same swap ID and full file stamp against the new phase.
  return (
    (!!before.retainedPath ||
      (!!before.stagedSwap && !!owner && path.dirname(dbPath) !== owner.storagePath)) &&
    !!expected.metadata &&
    !!after?.metadata &&
    !dbIdentityChanged(expected.file, after.file) &&
    (await stillSelected())
  );
};

class PublicationChangedDuringOpen extends Error {}

// A legacy-only checkout has no primary inode to compare. The first
// primary receipt installed during its native open also warrants a retry.
const primaryInstalledWhileOpening = (before: ReadIdentity | null, owner?: ReaderOwner) =>
  !!owner &&
  !!before?.indexedAt &&
  !before.metadata &&
  existsSync(path.join(owner.storagePath, INDEX_METADATA_FILE));

const verifyUnlockedRead = async (
  dbPath: string,
  before: ReadIdentity | null,
  owner?: ReaderOwner,
): Promise<void> => {
  if (before && (await stableUnlockedRead(dbPath, before, owner?.storagePath, false, owner)))
    return;
  const message = 'The index changed while opening it. Retry after analysis completes.';
  if (before?.metadata || primaryInstalledWhileOpening(before, owner))
    throw new PublicationChangedDuringOpen(message);
  throw new Error(message);
};

interface ReadPublication {
  previous?: LbugConnectionHandle;
  verify?: () => Promise<void>;
  probeOnly?: boolean;
}

/** Match owned files in the same slot. A request can have captured an
 * already superseded path, and an unreadable receipt resolves to lbug.
 * openForReading checks the actual publication after requesting the lock. */
const sameReaderSlot = (previous: string, requested: string): boolean => {
  if (previous === requested) return true;
  const directory = path.dirname(requested);
  return (
    path.dirname(previous) === directory &&
    existsSync(path.join(directory, INDEX_METADATA_FILE)) &&
    isSlotGraph(previous) &&
    isSlotGraph(requested)
  );
};

const matchesReader = (
  reader: lbug.Connection | null,
  previous: string,
  requested: string,
  owner?: ReaderOwner,
) => {
  const prior = reader && readerOwners.get(reader);
  if (!owner) return !prior && sameReaderSlot(previous, requested);
  return (
    prior?.name === owner.name &&
    prior.path === owner.path &&
    prior.storagePath === owner.storagePath
  );
};

const slotPublication = (dbPath: string) => {
  const directory = path.dirname(dbPath);
  return existsSync(path.join(directory, INDEX_METADATA_FILE)) && isSlotGraph(dbPath)
    ? resolveGraphPath(directory)
    : undefined;
};

type ReadSlot = Awaited<ReturnType<typeof acquireReadSlot>>;

// A completed swap can retire .previous while the logical path is still
// lbug. Retry only selection, never the caller's operation.
const readerSelectionChanged = async (
  dbPath: string,
  identity: ReadIdentity | null,
  owner: ReaderOwner,
) => {
  if (primaryInstalledWhileOpening(identity, owner)) return true;
  if (!identity?.metadata) return false;
  if (resolveGraphPath(owner.storagePath) !== dbPath) return true;
  if (identity.retainedPath)
    return !(await stableUnlockedRead(dbPath, identity, owner.storagePath, true, owner));
  const publication = await readPublication(dbPath, owner.storagePath, true, owner, true);
  return !!publication.retainedPath;
};

const retainAfterFailedProbe = async (
  error: unknown,
  dbPath: string,
  identity: ReadIdentity | null,
  lock: ReadSlot,
  owner?: ReaderOwner,
) => {
  if (owner && error instanceof PublicationChangedDuringOpen) throw error;
  // A completed replacement supersedes the old graph. Keep the handle
  // available for an interruption, but report a failed clean open and
  // retry on the next request. Unlocked probes must recheck the receipt.
  if (
    identity &&
    !identity.stagedSwap &&
    (lock?.lockFree || identity.metadata) &&
    (await stableUnlockedRead(dbPath, identity, owner?.storagePath, !lock?.lockFree, owner))
  )
    throw error;
  // A dirty in-place writer can unlink its file during the probe. A
  // genuinely missing committed generation must still fail.
  if ((owner || currentDbPath !== dbPath) && !(await statDbIdentity(dbPath))) {
    const meta = await loadMeta(owner?.storagePath ?? path.dirname(dbPath));
    if (!meta?.incrementalInProgress) throw error;
  }
  logger.warn(
    `GitNexus: keeping the previous index after a failed refresh: ${summarizeError(error)}`,
  );
};

/** Open a separate reader so a failed refresh leaves the old snapshot usable.
 * Only an unreserved reader for the same slot can overlap its replacement.
 * Explicit analyzer allocations must be released before opening another DB. */
const refreshReader = async (
  dbPath: string,
  skipFts: boolean | undefined,
  reader: lbug.Connection | null,
  identity: ReadIdentity | null,
  lock: ReadSlot,
  owner?: ReaderOwner,
  probeOnly = false,
): Promise<void> => {
  // The same read-only guard applies to a stage left by a stopped writer,
  // even if the slot is now available.
  const unlocked = !lock || lock.lockFree === true || !!identity?.stagedSwap;
  const previous =
    reader && db && currentDbBufferPoolBytes === undefined && currentDbThreads === undefined
      ? { conn: reader, db }
      : undefined;
  try {
    await doInitLbug(
      identity?.retainedPath ?? dbPath,
      { readOnly: true, skipFts },
      {
        previous,
        probeOnly: unlocked || probeOnly,
        verify: unlocked ? () => verifyUnlockedRead(dbPath, identity, owner) : undefined,
      },
    );
  } catch (error) {
    if (
      owner &&
      unlocked &&
      (!previous || conn === previous.conn) &&
      (await readerSelectionChanged(dbPath, identity, owner))
    )
      throw new PublicationChangedDuringOpen();
    if (!unlocked || !previous || conn !== previous.conn) throw error;
    return retainAfterFailedProbe(error, dbPath, identity, lock, owner);
  }
  // Only a new handle can acquire an identity. A first stat can miss a file
  // that appears during the open under the lock. Retry it before releasing.
  const opened = identity ?? (unlocked ? null : await statReadIdentity(dbPath, owner?.storagePath));
  if (conn) {
    readIdentities.set(conn, opened);
    if (owner)
      readerOwners.set(conn, {
        name: owner.name,
        path: owner.path,
        storagePath: owner.storagePath,
      });
  }
};

// Allow the full sequence of a shared handoff, but bound work even if
// consecutive writers keep replacing the receipt during every native open.
const MAX_PUBLICATION_RETRIES = 6;

interface ReaderRequest {
  dbPath: string;
  directory: string;
  skipFts?: boolean;
  owner?: ReaderOwner;
  previous: lbug.Connection | null;
  recorded?: ReadIdentity | null;
  probeOnly: boolean;
}

// Keep the most recent sample even on an interrupted open. Retry detection
// compares exactly the two selections that failed, including retained files.
interface ReaderSelection {
  target: string;
  identity: ReadIdentity | null;
}
type RejectedSelection = ReaderSelection & { retries: number };
type Publication = Awaited<ReturnType<typeof readPublication>>;

const readerRequest = (
  dbPath: string,
  skipFts: boolean | undefined,
  owner: ReaderOwner | undefined,
  probeOnly: boolean,
): ReaderRequest => {
  const previous =
    conn &&
    readIdentities.has(conn) &&
    currentDbReadOnly &&
    currentDbPath &&
    matchesReader(conn, currentDbPath, dbPath, owner) &&
    !nativeCloseUnverified
      ? conn
      : null;
  const recorded = previous ? readIdentities.get(previous) : undefined;
  const directory = owner?.storagePath ?? path.dirname(dbPath);
  return { dbPath, directory, skipFts, owner, previous, recorded, probeOnly };
};

// A generation or registered legacy date can change even when both stat
// samples are identical. Undated legacy databases keep their fast path.
const canReuseReader = async (request: ReaderRequest) => {
  const { previous, recorded, dbPath, skipFts, directory, owner } = request;
  if (
    !previous ||
    !recorded ||
    busyReaders.has(previous) ||
    currentDbPath !== dbPath ||
    currentDbSkipFts !== (skipFts === true)
  )
    return false;
  const current = await statReadIdentity(dbPath, directory);
  if (!recorded.generation && !(owner && recorded.indexedAt))
    return sameReadIdentity(recorded, current);
  if (
    !current ||
    Boolean(current.metadata) !== Boolean(recorded.metadata) ||
    dbIdentityChanged(recorded.file, current.file)
  )
    return false;
  // A legacy-only registration can reuse the same dated receipt.
  // Never fall back to its mirror after seeing a primary receipt.
  const publication = await readPublication(dbPath, directory, false, owner, !!current.metadata);
  if (publication.incomplete || publication.retainedPath) return false;
  return recorded.generation
    ? publication.generation === recorded.generation
    : !publication.generation && publication.indexedAt === recorded.indexedAt;
};

const verifySelection = async (
  request: ReaderRequest,
  selection: ReaderSelection,
  publication: Publication,
  requirePrimary: boolean,
) => {
  const { directory, owner } = request;
  const { target } = selection;
  if (publication.retainedPath) {
    selection.identity = await statReadIdentity(publication.retainedPath, directory);
    if (!selection.identity?.metadata) throw new PublicationChangedDuringOpen();
  } else if (publication.stagedSwap) {
    const { identity } = selection;
    // A writer can install the marker between the first stat and the
    // receipt read. Discard a mixed sample before opening the graph.
    if (
      identity?.metadata &&
      !sameReadIdentity(identity, await statReadIdentity(target, directory))
    )
      throw new PublicationChangedDuringOpen();
  }
  const { identity } = selection;
  // Even a retry can be superseded before its native probe.
  if (
    owner &&
    (publication.incomplete || !identity?.metadata) &&
    (resolveGraphPath(directory) !== target ||
      (identity?.metadata
        ? !sameReadIdentity(identity, await statReadIdentity(target, directory))
        : requirePrimary && !!(await statReadIdentity(target, directory))?.metadata))
  ) {
    // The writer can retire both swap inputs while they are being
    // verified. A changed selection can then advance past the predecessor,
    // but the unverified receipt itself can never authorize an open.
    // A Windows rebuild may also have restored a missing live file.
    // Discard the empty sample and start over before opening anything.
    throw new PublicationChangedDuringOpen();
  }
};

const keepCurrentReader = (
  request: ReaderRequest,
  selection: ReaderSelection,
  publication: Publication,
  published: boolean,
  requirePrimary: boolean,
) => {
  const { previous, recorded, skipFts } = request;
  const { target, identity } = selection;
  if (published && !identity && path.basename(target) !== LBUG_DIRECTORY) {
    // An in-place rebuild can unlink the old file while its dirty marker
    // is set. A clean receipt naming a missing generation still fails.
    if (previous && publication.incomplete) return true;
    throw new Error('Published graph generation is unavailable. Retry after analysis.');
  }
  if (publication.incomplete || (requirePrimary && !identity?.metadata)) {
    if (!previous)
      throw new Error('Index update in progress, interrupted or incomplete. Retry after analysis.');
    return true;
  }
  if (previous && !identity) return true;
  if (
    previous &&
    recorded &&
    publication.retainedPath &&
    currentDbPath === publication.retainedPath &&
    currentDbSkipFts === (skipFts === true) &&
    !busyReaders.has(previous) &&
    recorded.stagedSwap === publication.stagedSwap &&
    sameReadIdentity(recorded, identity)
  )
    return true;
  return false;
};

const openSelectedReader = async (
  request: ReaderRequest,
  selection: ReaderSelection,
  lock: ReadSlot,
  hadPrimary: boolean,
  retrying: boolean,
) => {
  const { dbPath, directory, skipFts, previous, recorded, owner, probeOnly } = request;
  // The route resolves its filename before taking the slot. Even a cold
  // or same-filename request can be superseded while waiting for it.
  const published = owner ? resolveGraphPath(directory) : slotPublication(dbPath);
  const target = published ?? dbPath;
  selection.target = target;
  if (!owner && !sameReaderSlot(dbPath, target))
    throw new Error('Published graph moved to a different slot. Retry after analysis.');
  selection.identity = await statReadIdentity(target, directory);
  const original = selection.identity;
  // A legacy slot can receive its first primary while the lock is
  // pending. Once observed, never fall back to the compatibility mirror.
  const requirePrimary =
    hadPrimary || (!!owner && existsSync(path.join(directory, INDEX_METADATA_FILE)));
  // The next writer might already own the slot. A change to the same
  // inode could be an unfinished write, so require a distinct, atomically
  // published receipt. Both identities are checked again after probing.
  const requireReceipt =
    !!previous &&
    !lock &&
    (!recorded?.file.ino || !original?.file.ino || recorded.file.ino === original.file.ino);
  const publication = await readPublication(
    target,
    directory,
    requireReceipt || retrying,
    owner,
    requirePrimary,
  );
  await verifySelection(request, selection, publication, requirePrimary);
  if (keepCurrentReader(request, selection, publication, !!published, requirePrimary)) return;
  const { identity } = selection;
  if (identity) {
    identity.generation = publication.generation;
    identity.indexedAt = publication.indexedAt;
    identity.stagedSwap = publication.stagedSwap;
    identity.retainedPath = publication.retainedPath;
  }
  if (requireReceipt && !publication.retainedPath && !hasNewReceipt(recorded, identity)) return;
  await refreshReader(target, skipFts, previous, identity, lock, owner, probeOnly);
};

const repeatedSelection = (selection: ReaderSelection, rejected?: RejectedSelection) => {
  const { target, identity } = selection;
  // Metadata reconciliation, a writer marker and a new generation can
  // all arrive at the same logical path. Two missing samples can belong
  // to different retired predecessors. Only compare observed identities.
  return (
    rejected?.target === target &&
    rejected.identity &&
    identity &&
    sameReadIdentity(rejected.identity, identity) &&
    rejected.identity.generation === identity.generation &&
    rejected.identity.indexedAt === identity.indexedAt &&
    rejected.identity.stagedSwap === identity.stagedSwap &&
    rejected.identity.retainedPath === identity.retainedPath
  );
};

/**
 * Open `dbPath` for reading, replacing a connection whose file another process
 * has rewritten since (#4874). Call it under the session lock: no query is
 * running then, so closing the old connection is safe.
 *
 * `analyze` can write the live file in place and marks its metadata
 * `incrementalInProgress` until it is done. Until then the open connection keeps
 * serving the previous graph; a reopen would read a half-written one.
 *
 * A connection opened elsewhere by `initLbug`, or during a stat failure, has
 * no recorded identity. Its file may have changed since, so replace it once.
 */
const openForReading = async (
  dbPath: string,
  skipFts?: boolean,
  owner?: ReaderOwner,
  probeOnly = false,
  rejected?: RejectedSelection,
): Promise<void> => {
  const request = readerRequest(dbPath, skipFts, owner, probeOnly);
  const { previous, recorded, directory } = request;
  if (previous && recorded && (await canReuseReader(request))) return;

  // A second writer must not start between checking the marker and opening
  // the new file. Release the slot before running the query.
  const hadPrimary =
    !!rejected ||
    !!recorded?.metadata ||
    (!!owner &&
      (dbPath !== path.join(directory, LBUG_DIRECTORY) ||
        existsSync(path.join(directory, INDEX_METADATA_FILE))));
  const lock = await acquireReadSlot(directory, previous !== null);
  if (lock === null) return;
  const selection: ReaderSelection = { target: dbPath, identity: null };
  try {
    return await openSelectedReader(request, selection, lock, hadPrimary, !!rejected);
  } catch (error) {
    if (!owner || !(error instanceof PublicationChangedDuringOpen)) throw error;
    if (repeatedSelection(selection, rejected) || rejected?.retries === MAX_PUBLICATION_RETRIES) {
      if (previous) return;
      throw error;
    }
  } finally {
    lock?.release();
  }
  // The slot is released before reselection. No callback has run.
  await openForReading(dbPath, skipFts, owner, probeOnly, {
    ...selection,
    retries: (rejected?.retries ?? 0) + 1,
  });
};

/** Do not release a clean slot between the retention check and native close.
 * The destination slot has already been released when we try this one. */
const closeReaderIfIdle = async (
  dbPath: string,
  close: () => Promise<void>,
  displaced?: ReaderSnapshot,
): Promise<boolean> => {
  const reader = displaced?.conn ?? conn;
  const owner = reader && readerOwners.get(reader);
  const directory = owner?.storagePath ?? path.dirname(dbPath);
  let lock: Awaited<ReturnType<typeof acquireReadSlot>>;
  try {
    try {
      lock = await acquireReadSlot(directory, true);
      if (!lock || lock.lockFree) return false;
      const target = owner ? resolveGraphPath(directory) : (slotPublication(dbPath) ?? dbPath);
      if (
        (!owner && path.dirname(target) !== directory) ||
        (await readPublication(target, directory)).incomplete
      )
        return false;
      const identity = await statReadIdentity(target, directory);
      if (!identity) return false;
      // A notification or busy retry cannot certify a replacement. Keep
      // the fallback until it passes the normal open and probe. Only under
      // capacity pressure may a clean slot yield to an interrupted one.
      if (!displaced || !spareReader) {
        const prior = reader && readIdentities.get(reader);
        if (!prior || target !== dbPath || !sameReadIdentity(prior, identity)) return false;
      }
    } catch (error) {
      logger.warn(
        `GitNexus: retaining a reader after a failed index check: ${summarizeError(error)}`,
      );
      return false;
    }
    await close();
    return true;
  } finally {
    lock?.release();
  }
};

/** Save only verified readers without an analyzer reservation. The native
 * handles and all connection-local extension state must travel together. */
const readerSnapshot = () => {
  if (
    !conn ||
    !readIdentities.has(conn) ||
    !db ||
    !currentDbReadOnly ||
    !currentDbPath ||
    currentDbBufferPoolBytes !== undefined ||
    currentDbThreads !== undefined ||
    nativeCloseUnverified
  )
    return;
  return {
    db,
    conn,
    currentDbPath,
    currentDbSkipFts,
    ftsLoaded,
    vectorExtensionLoaded,
    vectorIndexEnsured,
    indexes: [...ensuredFTSIndexes],
  };
};

type ReaderSnapshot = NonNullable<ReturnType<typeof readerSnapshot>>;

const restoreReader = (saved: ReaderSnapshot) => {
  ({
    db,
    conn,
    currentDbPath,
    currentDbSkipFts,
    ftsLoaded,
    vectorExtensionLoaded,
    vectorIndexEnsured,
  } = saved);
  currentDbReadOnly = true;
  ensuredFTSIndexes.clear();
  for (const name of saved.indexes) ensuredFTSIndexes.add(name);
};

// Keep at most one verified reader alongside the active one. A third
// handle can live only for the duration of one serialized read.
let spareReader: ReaderSnapshot | undefined;

const releaseSpareReader = async () => {
  const saved = spareReader;
  spareReader = undefined;
  if (saved) await closeLbugConnection(saved);
};

const closeDisplacedReader = (reader: ReaderSnapshot, close = () => closeLbugConnection(reader)) =>
  closeReaderIfIdle(reader.currentDbPath, close, reader);

/** A staged writer can hold the slot after publishing a clean successor.
 * At capacity, recheck that publication before dropping a dirty reader.
 * This only releases an idle handle. It never opens the successor. */
const releaseBorrowedReader = async (reader: ReaderSnapshot) => {
  if (await closeDisplacedReader(reader)) return true;
  try {
    const directory = readerOwners.get(reader.conn)?.storagePath;
    const file = reader.currentDbPath;
    const target = directory ? resolveGraphPath(directory) : (slotPublication(file) ?? file);
    if (!directory && !sameReaderSlot(file, target)) return false;
    const current = await statReadIdentity(target, directory);
    const prior = readIdentities.get(reader.conn);
    const changed = target !== file || !prior || !sameReadIdentity(prior, current);
    if (!current || !(await stableUnlockedRead(target, current, directory, changed))) return false;
  } catch {
    return false;
  }
  await closeLbugConnection(reader);
  return true;
};

const swapReaders = () => {
  if (!spareReader) return;
  const saved = spareReader;
  spareReader = readerSnapshot();
  restoreReader(saved);
};

const detachReader = () => {
  db = null;
  conn = null;
  resetOpenConnectionState();
};

/** Storage has accepted the deletion. Wait for any detached reader and
 * prevent a reopen throughout removal, including private branch slots. */
export const withRepositoryRemoval = (owner: ReaderOwner, remove: () => Promise<void>) =>
  runWithSessionLock(async () => {
    const inCheckout = (file: string) => {
      const slot = path.dirname(file);
      return (
        slot === owner.storagePath ||
        path.dirname(slot) === path.join(owner.storagePath, 'branches')
      );
    };
    const belongsToCheckout = (reader: ReaderSnapshot) => {
      const registered = readerOwners.get(reader.conn);
      return registered
        ? registered.path === owner.path && registered.storagePath === owner.storagePath
        : inCheckout(reader.currentDbPath);
    };
    if (spareReader && belongsToCheckout(spareReader)) await releaseSpareReader();
    const active = readerSnapshot();
    if (active && belongsToCheckout(active)) {
      await closeLbugConnection(active);
      detachReader();
      swapReaders();
    } else if (!active && currentDbPath && inCheckout(currentDbPath)) {
      await closeLbug();
    }
    await remove();
  });

/** Wait for active queries before checking the registration and probing a
 * worker publication. Failures cannot revoke a checkout's last good reader.
 * Background probes must never attempt writable checkpoint recovery. */
export const closeReaderAfterAnalysis = (
  publication?: () => Promise<{ owner: ReaderOwner; skipFts?: boolean } | undefined>,
) =>
  runWithSessionLock(async () => {
    const active = readerSnapshot();
    if (publication) {
      if (conn && !active) return;
      const published = await publication();
      if (!published) return;
      const { owner, skipFts } = published;
      const release = await selectReader(resolveGraphPath(owner.storagePath), skipFts, owner, true);
      await release?.();
      return;
    }
    if (!active) return closeLbug();
    if (readerOwners.has(active.conn)) return;
    if (await closeReaderIfIdle(active.currentDbPath, () => closeLbugConnection(active))) {
      detachReader();
      swapReaders();
    }
  });

const selectReader = async (
  destination: string,
  skipFts?: boolean,
  owner?: ReaderOwner,
  probeOnly = false,
) => {
  // Bring the matching reader back through the same guarded refresh as any
  // other handle. A clean marker alone does not establish native usability.
  if (spareReader && matchesReader(spareReader.conn, spareReader.currentDbPath, destination, owner))
    swapReaders();
  const saved =
    currentDbPath && !matchesReader(conn, currentDbPath, destination, owner)
      ? readerSnapshot()
      : undefined;
  // An external writer can start while the destination is opening. Keep
  // both verified snapshots until the candidate has passed its probe.
  if (saved) detachReader();
  const coldProbe = probeOnly && !conn;
  try {
    await openForReading(destination, skipFts, owner, probeOnly);
  } catch (error) {
    if (saved) restoreReader(saved);
    throw error;
  }
  // Windows writers must be able to reclaim a predecessor and rebuild
  // the flat file. Release a borrowed copy after the stream, and a cold
  // flat worker probe after verification. Keep ordinary readers cached.
  if (
    process.platform === 'win32' &&
    conn &&
    (readIdentities.get(conn)?.retainedPath ||
      (coldProbe && owner && currentDbPath === path.join(owner.storagePath, LBUG_DIRECTORY)))
  ) {
    const temporary = readerSnapshot();
    if (temporary)
      return async () => {
        await closeLbugConnection(temporary);
        detachReader();
        if (saved) restoreReader(saved);
        else swapReaders();
      };
  }
  if (!saved) return;
  // A registered checkout may start its next update after this switch.
  // Keep its verified handle while there is room, evicting an older clean
  // checkout first. Standalone databases still close on a clean switch.
  const registered = readerOwners.has(saved.conn);
  if (!registered && (await closeDisplacedReader(saved))) return;
  if (!spareReader || (await closeDisplacedReader(spareReader, releaseSpareReader))) {
    spareReader = saved;
    return;
  }
  if (registered && (await closeDisplacedReader(saved))) return;
  // Neither older snapshot is replaceable. Borrow a third handle for the
  // callback only. If its writer also interrupts, retain the two most recent.
  return async () => {
    const temporary = readerSnapshot();
    if (!temporary || (await releaseBorrowedReader(temporary))) {
      restoreReader(saved);
      return;
    }
    // The displaced slot can recover while the callback runs. Recheck it
    // before falling back to the two most recent interrupted readers.
    if (await releaseBorrowedReader(saved)) return;
    await releaseSpareReader();
    spareReader = saved;
  };
};

/** A missing publication may hide a registered checkout from discovery.
 * Revalidate the exact prior registration under the session lock. This
 * path can run a read on an existing verified handle only, never open one. */
export const withRetainedReader = (
  requested: string | undefined,
  authorize: (owner: ReaderOwner) => Promise<boolean>,
  read: () => Promise<void>,
): Promise<boolean> =>
  runWithSessionLock(async () => {
    for (const candidate of [readerSnapshot(), spareReader]) {
      if (!candidate || !readIdentities.get(candidate.conn)) continue;
      const owner = readerOwners.get(candidate.conn);
      if (!owner || (requested && requested !== owner.name && requested !== owner.path)) continue;
      if (!(await authorize(owner))) continue;
      if (candidate === spareReader) swapReaders();
      await read();
      return true;
    }
    return false;
  });

/**
 * Execute multiple queries against one repo DB atomically.
 * While the callback runs, no other request can switch the active DB.
 * A read-only call follows completed publications and keeps its last
 * verified snapshot while an update is incomplete.
 *
 * Automatically retries up to DB_LOCK_RETRY_ATTEMPTS times when the
 * database is busy (e.g. `gitnexus analyze` holds the write lock).
 * Each retry waits DB_LOCK_RETRY_DELAY_MS * attempt milliseconds.
 */
export const withLbugDb = async <T>(
  dbPath: string,
  operation: () => Promise<T>,
  options: { readOnly?: boolean; skipFts?: boolean } = {},
  owner?: ReaderOwner,
): Promise<T> => {
  let lastError: unknown;
  const readOnly = options.readOnly === true;
  for (let attempt = 1; attempt <= DB_LOCK_RETRY_ATTEMPTS; attempt++) {
    try {
      return await runWithSessionLock(async () => {
        if (!readOnly) {
          await ensureLbugInitialized(dbPath, { skipFts: options.skipFts });
          return operation();
        }
        const release = await selectReader(dbPath, options.skipFts, owner);
        try {
          return await operation();
        } finally {
          await release?.();
        }
      });
    } catch (err) {
      lastError = err;
      // Skip outer retry when the inner open-retry already exhausted: the
      // ~1.5s open-time budget was just spent, repeating the full reset+
      // reopen cycle would only add 4-5s of tail latency without changing
      // the outcome (both layers consult the same isDbBusyError matcher).
      if (!isDbBusyError(err) || isOpenRetryExhausted(err) || attempt === DB_LOCK_RETRY_ATTEMPTS) {
        // Read-only opens here are hintless. Exhaustion in writable recovery
        // or a separately reserved vector pool comes back marked so the
        // reader-pool remedy is not attached.
        throw readOnly ? withReadBufferPoolRemedy(err) : err;
      }
      // Close stale connection inside the session lock to prevent race conditions
      // with concurrent operations that might acquire the lock between cleanup steps
      await runWithSessionLock(async () => {
        // Retry on the last verified reader when a fresh open cannot be
        // trusted. Never retire another operation's writer or repository.
        const reset = async () => {
          await safeClose();
          resetOpenConnectionState();
        };
        if (!readOnly) return reset();
        if (
          currentDbReadOnly &&
          currentDbPath &&
          matchesReader(conn, currentDbPath, dbPath, owner)
        ) {
          if (owner && conn && readIdentities.get(conn)) busyReaders.add(conn);
          else if (!spareReader && currentDbPath === dbPath) await closeReaderIfIdle(dbPath, reset);
        }
      });
      // Sleep outside the lock — no need to block others while waiting
      await new Promise((resolve) => setTimeout(resolve, DB_LOCK_RETRY_DELAY_MS * attempt));
    }
  }
  // This line is unreachable — the loop either returns or throws inside,
  // but TypeScript needs an explicit throw to satisfy the return type.
  throw lastError;
};

let currentDbSkipFts = false;
let currentDbBufferPoolBytes: number | undefined;
let currentDbThreads: number | undefined;
let nativeCloseUnverified = false;

const ensureLbugInitialized = async (
  dbPath: string,
  options: LbugInitOptions & { readOnly?: boolean } = {},
) => {
  const readOnly = options.readOnly === true;
  const skipFts = options.skipFts === true;
  if (
    options.bufferPoolBytes !== undefined &&
    (!Number.isSafeInteger(options.bufferPoolBytes) ||
      (options.bufferPoolBytes !== 0 && options.bufferPoolBytes < 8 * 1024 * 1024))
  )
    throw new Error(
      'Explicit LadybugDB buffer pool must be zero (native default) or at least 8 MiB',
    );
  if (
    options.threads !== undefined &&
    (!Number.isSafeInteger(options.threads) || options.threads < 1)
  )
    throw new Error('Explicit LadybugDB thread allocation must be a positive integer');
  if (
    conn &&
    !nativeCloseUnverified &&
    currentDbPath === dbPath &&
    currentDbReadOnly === readOnly &&
    currentDbSkipFts === skipFts &&
    currentDbBufferPoolBytes === options.bufferPoolBytes &&
    currentDbThreads === options.threads
  ) {
    return { db, conn };
  }
  await doInitLbug(dbPath, { ...options, readOnly, skipFts });
  return { db, conn };
};

/** Probe and load extensions on the candidate without changing singleton
 * state. The prior reader stays usable until publication is verified. */
const publishReadOnlyHandle = async (
  handle: LbugConnectionHandle,
  skipFts: boolean,
  publication?: ReadPublication,
) => {
  let loaded: boolean;
  try {
    loaded = !skipFts && (await loadFTSExtension(handle.conn, { policy: 'load-only' }));
    await publication?.verify?.();
  } catch (error) {
    await closeLbugConnection(handle);
    throw error;
  }
  if (publication?.previous) {
    // The replacement is already open. Retire just the old native objects,
    // without running post-close sidecar cleanup against the replacement.
    await closeLbugConnection(publication.previous);
    resetOpenConnectionState();
  }
  db = handle.db;
  conn = handle.conn;
  currentDbReadOnly = true;
  ftsLoaded = loaded;
};

const doInitLbug = async (
  dbPath: string,
  options: LbugInitOptions & { readOnly?: boolean } = {},
  publication?: ReadPublication,
) => {
  const readOnly = options.readOnly === true;
  const skipFts = options.skipFts === true;
  // Different database requested — close the old one first
  const resourceBound = options.bufferPoolBytes !== undefined || options.threads !== undefined;
  if (
    !publication?.previous &&
    (conn || db || nativeCloseUnverified || (resourceBound && currentDbPath))
  ) {
    await safeClose({ strict: resourceBound });
    currentDbPath = null;
    ftsLoaded = false;
    vectorExtensionLoaded = false;
    vectorIndexEnsured = false;
    ensuredFTSIndexes.clear();
  }

  // ---------------------------------------------------------------------------
  // Read-only fast path: skip all filesystem mutations (path cleanup, init
  // lock, orphan sidecar removal, mkdir) so the open succeeds on read-only
  // filesystems such as Docker `:ro` bind mounts. The init lock exists to
  // prevent a TOCTOU race during DB *creation* — read-only opens never
  // create databases and don't need the lock.
  // ---------------------------------------------------------------------------
  if (readOnly) {
    // Direct initLbug callers can own the analysis slot themselves. Do not
    // reacquire it or change their open policy. Certify a fallback for serve
    // only if this native open was bracketed by a stable clean publication.
    const direct = publication ? null : await statReadIdentity(dbPath);
    const clean = direct && !(await readPublication(dbPath)).incomplete;
    const resources = resourceBound
      ? { bufferPoolBytes: options.bufferPoolBytes, threads: options.threads }
      : {};
    await assertReadOnlyFtsCrashSafe(dbPath);
    await preflightLbugSidecars(dbPath, {
      mode: 'read-only',
      logger,
      allowQuarantine: false,
    });

    let usable: Awaited<ReturnType<typeof ensureReadOnlyConnectionUsable>>;
    try {
      const opened = await openLbugConnection(lbug, dbPath, {
        readOnly: true,
        ...resources,
      });
      // The storage-version check isn't necessarily enforced by the native
      // engine until the first real query runs (ensureReadOnlyConnectionUsable's
      // own probe query) — openLbugConnection alone can succeed on a
      // mismatched file. Wrap both.
      usable = await ensureReadOnlyConnectionUsable(
        dbPath,
        opened,
        resources,
        publication?.probeOnly,
      );
    } catch (err) {
      // An interrupted checkpoint can make the OPEN itself refuse read-only
      // ("Cannot open database in read-only mode while checkpoint is in
      // progress") before any probe runs. Clear it with one writable open,
      // then reopen read-only — the same self-heal the probe path applies.
      // Skip already-wrapped failures so we do not re-enter writable recovery.
      if (
        !publication?.probeOnly &&
        isReadOnlyCheckpointInProgressError(err) &&
        !isReadOnlyRecoveryFailure(err)
      ) {
        usable = await recoverReadOnlyViaWritableOpen(dbPath, err, resources);
      } else {
        // Not retryable: the on-disk file's storage version doesn't change on
        // its own, so withLbugDb's retry loop (which only handles
        // isDbBusyError) would just repeat the same native exception. Fail
        // immediately with an actionable message instead (review finding on
        // PR #3189 — this became reachable once the pinned engine version can
        // trail behind whatever version last wrote an index, e.g. after
        // downgrading the dependency). Mirrors the pool-adapter.ts check for
        // the same error, on the separate open path /api/graph and /api/query
        // actually use (withLbugDb, not the pool).
        throwIfStorageVersionMismatch(err);
        throw err;
      }
    }
    await publishReadOnlyHandle(usable, skipFts, publication);
    if (clean && (await stableUnlockedRead(dbPath, direct))) {
      readIdentities.set(usable.conn, null);
    }
  } else {
    // LadybugDB stores the database as a single file (not a directory).
    // If the path already exists, it must be a valid LadybugDB database file.
    // Remove stale empty directories or files from older versions.
    try {
      const stat = await fs.lstat(dbPath);
      if (stat.isSymbolicLink()) {
        // Never follow symlinks — just remove the link itself
        await fs.unlink(dbPath);
      } else if (stat.isDirectory()) {
        // Verify path is within expected storage directory before deleting
        const realPath = await fs.realpath(dbPath);
        const parentDir = path.dirname(dbPath);
        const realParent = await fs.realpath(parentDir);
        const safePrefix = realParent.endsWith(path.sep) ? realParent : realParent + path.sep;
        if (!realPath.startsWith(safePrefix) && realPath !== realParent) {
          throw new Error(
            `Refusing to delete ${dbPath}: resolved path ${realPath} is outside storage directory`,
          );
        }
        // Old-style directory database or empty leftover - remove it
        await fs.rm(dbPath, { recursive: true, force: true });
      }
      // If it's a file, assume it's an existing LadybugDB database - LadybugDB will open it
    } catch (err) {
      if (!isMissingFileError(err)) {
        throw err;
      }
      // Path doesn't exist, which is what LadybugDB wants for a new database
    }

    // -------------------------------------------------------------------------
    // Cross-process critical section: acquire init lock, clean orphan sidecars,
    // and open the database. The lock prevents a TOCTOU race where another
    // process could create a fresh DB between our access() check and the
    // unlink() of stale sidecars.
    // -------------------------------------------------------------------------
    const releaseInitLock = await acquireInitLock(dbPath);
    try {
      // Reclaim missing-shadow WAL quarantines from a PRIOR crash (#2637).
      // LadybugDB renames an unrecoverable WAL aside as
      // `${dbPath}.wal.missing-shadow.<ts>-<rand>` (quarantineWalForMissingShadow)
      // instead of deleting it. Once quarantined it is permanently detached from
      // the live store and never reopened, so reclaiming it is safe regardless of
      // whether the main DB file exists this run — unlike the orphan-sidecar
      // cleanup below, this must NOT be gated on "main DB missing": a quarantine
      // event and a healthy main DB are independent facts. Never let a reclaim
      // failure (e.g. a transient EBUSY from an antivirus scan) block DB startup.
      if (!sidecarPreflightDisabled()) {
        try {
          const reclaimed = await cleanQuarantinedMissingShadowWals(dbPath);
          for (const file of reclaimed) {
            logger.warn(
              `GitNexus: reclaimed quarantined WAL ${path.basename(file)} from a prior crash`,
            );
          }
        } catch (err) {
          logger.warn(
            `GitNexus: failed to reclaim missing-shadow WAL quarantines: ${summarizeError(err)}`,
          );
        }
      }

      // Crash-recovery cleanup: if the main DB file is missing, stale sidecars
      // from an interrupted run can block fresh opens indefinitely.
      try {
        await fs.access(dbPath);
      } catch (err) {
        if (isMissingFileError(err)) {
          // `.shadow` is documented by LadybugDB checkpointing and `.wal.checkpoint`
          // was observed in the #1618 crash loop that motivated this recovery path.
          const orphanSidecars = [`${dbPath}.shadow`, `${dbPath}.wal.checkpoint`];
          for (const sidecar of orphanSidecars) {
            try {
              await fs.unlink(sidecar);
              logger.warn(
                `GitNexus: removed orphan sidecar ${path.basename(sidecar)} (no main DB file present)`,
              );
            } catch (err) {
              if (isMissingFileError(err)) {
                continue;
              }
              const code = extractErrnoCode(err);
              logger.warn(
                `GitNexus: failed to remove orphan sidecar ${path.basename(sidecar)} (${code ?? 'UNKNOWN'}) while main DB file is missing; LadybugDB open may still fail: ${summarizeError(err)}`,
              );
            }
          }
        } else {
          const code = extractErrnoCode(err);
          logger.warn(
            `GitNexus: unable to verify main DB file before orphan sidecar cleanup (${code ?? 'UNKNOWN'}); skipping cleanup: ${summarizeError(err)}`,
          );
        }
      }

      // Ensure parent directory exists
      const parentDir = path.dirname(dbPath);
      await fs.mkdir(parentDir, { recursive: true });
      await preflightLbugSidecars(dbPath, {
        mode: 'write',
        logger,
        allowQuarantine: true,
      });

      try {
        const opened = resourceBound
          ? await openLbugConnection(lbug, dbPath, {
              bufferPoolBytes: options.bufferPoolBytes,
              threads: options.threads,
            })
          : await openLbugConnection(lbug, dbPath);
        db = opened.db;
        conn = opened.conn;
        currentDbReadOnly = false;
        // Record the live allocation before schema work, so an initialization
        // failure must also prove release before another native open.
        currentDbBufferPoolBytes = options.bufferPoolBytes;
        currentDbThreads = options.threads;
      } catch (err) {
        // Incremental analyze can hit a storage-version mismatch on construct
        // or (more often) on the first schema query below. Fail immediately
        // with the rebuild hint instead of warn-and-continue.
        throwIfStorageVersionMismatch(err);
        throw err;
      }
    } finally {
      await releaseInitLock();
    }
  }

  if (!readOnly) {
    const missingShadowError = await runSchemaCreationQueries(dbPath);
    if (missingShadowError) {
      await safeClose();
      resetOpenConnectionState();
      const reopened = await reopenWritableAfterMissingShadow(dbPath, missingShadowError, options);
      db = reopened.db;
      conn = reopened.conn;
      currentDbReadOnly = false;

      const retryMissingShadowError = await runSchemaCreationQueries(dbPath);
      if (retryMissingShadowError) {
        await safeClose();
        resetOpenConnectionState();
        throw new Error(shadowSidecarRecoveryMessage(dbPath, retryMissingShadowError));
      }
    }
  }

  // FTS powers baseline search, so initialize it with the core DB. Read-only
  // serve/MCP paths must never run DDL or trigger network INSTALL; analyze owns
  // schema/index creation and extension installation.
  //
  // `quiet` on the writable branch: on a cold machine this pre-load is EXPECTED
  // to miss (default policy is load-only, extension not yet on disk) and analyze
  // Phase 3 installs it moments later in the same run. Warning here reported a
  // degradation that never happened — the run went on to build every FTS index.
  // Phase 3 (and the read-only branch) still warn for real failures.
  if (!readOnly && !skipFts) {
    await loadFTSExtension(undefined, { quiet: true });
  }

  currentDbSkipFts = skipFts;
  currentDbBufferPoolBytes = options.bufferPoolBytes;
  currentDbThreads = options.threads;
  currentDbPath = dbPath;
  return { db, conn };
};

export type LbugProgressCallback = (message: string) => void;

const throwIfBufferPoolExhausted = (error: unknown, context?: string): void => {
  const message = error instanceof Error ? error.message : String(error);
  const remedy = bufferPoolExhaustionRemedy(message);
  if (remedy) throw new Error(`${context ?? message} ${remedy}`, { cause: error });
};

const FTS_INCONSISTENCY_SIGNATURE = /^Runtime exception: FTS index '[^']+' is inconsistent:/;

const throwIfFtsIndexInconsistent = (error: unknown, context?: string): void => {
  const message = error instanceof Error ? error.message : String(error);
  if (!FTS_INCONSISTENCY_SIGNATURE.test(message)) return;
  throw new Error(
    `${context ?? message} Run \`gitnexus analyze --force\` to rebuild the graph and FTS indexes. ` +
      'FTS-only repair cannot restore rows from an interrupted graph write.',
    { cause: error },
  );
};

// LadybugDB 0.22 can deadlock while bulk-building a string primary-key index
// for node COPY or the FTS term dictionary (LadybugDB/ladybug#1669). The caller
// owns the connection lock until the operation drains and the setting is restored.
const withSingleExecutionThread = async (
  c: lbug.Connection,
  operation: () => Promise<void>,
): Promise<void> => {
  const [setting] = await readQueryRows(await c.query("CALL CURRENT_SETTING('threads') RETURN *"));
  const previousThreads = Number(setting?.threads);
  if (!Number.isSafeInteger(previousThreads) || previousThreads < 1) {
    throw new Error('Cannot read the LadybugDB thread count before building a string index.');
  }
  c.setMaxNumThreadForExec(1);
  try {
    await operation();
  } finally {
    c.setMaxNumThreadForExec(previousThreads);
  }
};

/**
 * Run a COPY, retrying once with IGNORE_ERRORS=true (which skips row-level
 * errors) on a recoverable first failure. Buffer exhaustion and FTS inconsistency
 * are fatal, including retained retry warnings, and bypass the row-error callback. Log the
 * original failure and native COPY/warning receipts even when the retry succeeds.
 * Node COPY requires every row; a skipped-node receipt is a failure. Call sites
 * retain their own message limits and relationship fallback policy.
 */
const copyCsvWithRetry = async (
  targetConn: lbug.Connection,
  copyQuery: string,
  onError: (retryErr: unknown) => void,
  nodeImport?: { expectedRows: number },
): Promise<void> => {
  const expectedRows = nodeImport?.expectedRows;
  const runAttempt = (operation: () => Promise<void>) => {
    const run = nodeImport ? () => withSingleExecutionThread(targetConn, operation) : operation;
    return isSharedSingletonConn(targetConn) ? withConnLock(run) : run();
  };
  try {
    await runAttempt(async () => drainQueryResult(await targetConn.query(copyQuery)));
  } catch (firstError) {
    throwIfBufferPoolExhausted(firstError);
    // FTS consistency failures describe the index, not a malformed CSV row.
    // Skipping rows cannot repair it and can mask the native cause (#3958).
    throwIfFtsIndexInconsistent(firstError);
    logger.warn(
      { err: firstError, copyQuery },
      'First COPY failure; retrying with IGNORE_ERRORS=true',
    );
    try {
      const retryQuery = copyQuery.replace(
        'auto_detect=false)',
        'auto_detect=false, IGNORE_ERRORS=true)',
      );
      // Keep COPY and its connection-local warning receipt in one critical
      // section. Only project diagnostics, never skipped_line_or_record: that
      // column contains source text. Warnings are retained at a bounded native
      // limit, so their count is a lower bound, not the exact skipped total.
      const retry = async () => {
        await drainQueryResult(await targetConn.query('CALL CLEAR_WARNINGS()'));
        const result = await readQueryRows(await targetConn.query(retryQuery));
        const warnings = await readQueryRows(
          await targetConn.query('CALL SHOW_WARNINGS() RETURN message, file_path, line_number'),
        );
        // The native warning limit can be zero; warning rows alone cannot
        // prove that every CSV row landed. Node COPY exposes its copied count
        // in the result receipt even when warning retention is disabled.
        const countReceipt = result
          .map((row) => String(row.result ?? ''))
          .map((message) => /^(\d+) tuples have been copied/.exec(message))
          .find(Boolean);
        const copiedRows = countReceipt ? Number(countReceipt[1]) : undefined;
        logger.warn(
          {
            copyQuery,
            copyResult: result,
            expectedRows,
            copiedRows,
            skippedRows:
              expectedRows !== undefined && copiedRows !== undefined
                ? Math.max(0, expectedRows - copiedRows)
                : undefined,
            retainedWarnings: warnings.length,
            warningSamples: warnings.slice(0, 5),
          },
          'COPY retry completed; retained warnings describe skipped rows (a lower bound)',
        );
        // Inspect every retained warning, not just the diagnostic samples.
        // Exhaustion cannot be recovered by discarding rows or replaying a
        // partially committed relationship COPY through the fallback path.
        const resourceWarning = warnings.find((warning) =>
          bufferPoolExhaustionRemedy(String(warning.message ?? '')),
        );
        if (resourceWarning) throw new Error(String(resourceWarning.message));
        const ftsWarning = warnings.find((warning) =>
          FTS_INCONSISTENCY_SIGNATURE.test(String(warning.message)),
        );
        if (ftsWarning) throw new Error(String(ftsWarning.message));
        if (expectedRows !== undefined && (copiedRows !== expectedRows || warnings.length > 0)) {
          throw new Error(
            `COPY retry skipped rows or could not verify a complete node load ` +
              `(copied ${copiedRows ?? 'unknown'} of ${expectedRows}; ${warnings.length} retained warning(s))`,
          );
        }
      };
      await runAttempt(retry);
    } catch (retryErr) {
      const firstMessage = firstError instanceof Error ? firstError.message : String(firstError);
      const retryMessage = retryErr instanceof Error ? retryErr.message : String(retryErr);
      const message = `COPY retry failed: ${retryMessage}; first failure: ${firstMessage}`;
      throwIfBufferPoolExhausted(retryErr, message);
      throwIfFtsIndexInconsistent(retryErr, message);
      onError(
        new Error(message, {
          cause: retryErr,
        }),
      );
    }
  }
};

/**
 * A staging CSV named in the COPY manifest is gone by the time COPY runs.
 *
 * Only tables with `rows > 0` enter the manifest (see `csv-generator.ts`), so
 * the file WAS written during this run and something removed it since. Raw,
 * that surfaces as a LadybugDB "Binder exception: No file found that matches
 * the pattern …" and then an ENOENT on the next file — two engine-level
 * messages that name neither the cause nor a remedy, and which the field
 * reports show operators hitting on a forced rebuild with nothing to act on.
 */
export const missingStagingCsvError = (table: string, csvPath: string, rows: number): Error =>
  new Error(
    `Staging CSV for ${table} is missing: ${csvPath}. It was written with ` +
      `${rows.toLocaleString()} rows during this run, so it was removed mid-run — most often a ` +
      `second \`gitnexus analyze\` on the same repo (both use .gitnexus/csv), or an external ` +
      `cleanup of .gitnexus/. Ensure no other analyze is running, then re-run ` +
      `\`gitnexus analyze --force\`.`,
  );

/**
 * Bulk-COPY every node CSV sequentially on the single writable connection
 * (LadybugDB allows one write txn at a time). Extracted from loadGraphToLbug so
 * it can run either at the node-phase boundary — overlapping the relationship
 * emit pass (#2203) — or after emit in the serial escape-hatch path. Each COPY
 * keeps the IGNORE_ERRORS=true retry; a hard failure throws (no node rows ⇒ the
 * relationship COPY would dangle on missing endpoints).
 */
/**
 * Re-check a staging CSV a few times before declaring it gone.
 *
 * Review asked whether turning a silent degrade into a hard abort was
 * deliberate. It is — a fallback that recovers zero rows is exactly the
 * confident-empty failure this work is about, so failing loud is right. But the
 * transient the error message itself names, a second concurrent `analyze`
 * sharing `.gitnexus/csv`, is a RACE, and aborting a multi-minute rebuild on
 * one stat() is a harsh answer to a file that may reappear microseconds later.
 *
 * Bounded and short: three extra looks over ~150ms total. Long enough to ride
 * out a rename or a slow network filesystem, far too short to mask a file that
 * is genuinely gone.
 */
const stagingCsvExists = async (csvPath: string): Promise<boolean> => {
  const RETRY_DELAYS_MS = [25, 50, 75];
  if (existsSync(csvPath)) return true;
  for (const delay of RETRY_DELAYS_MS) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    if (existsSync(csvPath)) return true;
  }
  return false;
};

const copyNodeCSVs = async (
  targetConn: lbug.Connection,
  nodeFileEntries: [NodeTableName, { csvPath: string; rows: number }][],
  log: (message: string) => void,
  totalSteps: number,
): Promise<void> => {
  let stepsDone = 0;
  for (const [table, { csvPath, rows }] of nodeFileEntries) {
    stepsDone++;
    log(`Loading nodes ${stepsDone}/${totalSteps}: ${table} (${rows.toLocaleString()} rows)`);

    if (!(await stagingCsvExists(csvPath))) throw missingStagingCsvError(table, csvPath, rows);

    const copyQuery = getCopyQuery(table, normalizeCopyPath(csvPath));
    await copyCsvWithRetry(
      targetConn,
      copyQuery,
      (retryErr) => {
        const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
        throw new Error(`COPY failed for ${table}: ${retryMsg.slice(0, 200)}`);
      },
      { expectedRows: rows },
    );
  }
};

const mergeManifestRelationships = (
  csvResult: StreamedCSVResult,
  pdgEmitManifest?: PdgEmitManifest,
) => {
  // Merge the streamed PDG-emit per-pair rel CSVs (#2202) into the COPY plan —
  // collision-guarded. Done BEFORE node COPY so the serial escape hatch detects a
  // manifest/structural pair collision before committing any node rows (legacy
  // parity with the pre-overlap path), and the overlap path detects it as early
  // as csvResult is available. When a manifest is present, streaming was on and
  // the in-memory graph held zero BasicBlocks, so a structural collision means a
  // streaming-invariant violation — fail loudly rather than load corrupt data.
  if (pdgEmitManifest) {
    for (const [pairKey, meta] of pdgEmitManifest.relsByPair) {
      if (csvResult.relsByPair.has(pairKey)) {
        throw new Error(
          `Streaming PDG manifest collides with a structural relationship CSV for pair ` +
            `"${pairKey}" — a PDG edge leaked into the in-memory graph during a streamed emit.`,
        );
      }
      csvResult.relsByPair.set(pairKey, meta);
      csvResult.totalValidRels += meta.rows;
    }
  }
};

type RelationshipCopyJob = { pairKey: string; csvPath: string; rows: number };

const relationshipCopyJobs = (
  relsByPair: StreamedCSVResult['relsByPair'],
  graphEmitManifest?: GraphEmitManifest,
) => {
  // One COPY job per CSV FILE, not per label pair. The whole-graph emit writes
  // at most one file per pair, but the streamed structural manifest (#2680) can
  // contribute a second file for a pair the whole-graph emit also wrote — both
  // must load. `relsByPair` stays a one-file-per-pair Map so the PDG merge above
  // and every other consumer are untouched.
  const copyJobs: RelationshipCopyJob[] = [];
  for (const [pairKey, meta] of relsByPair) {
    copyJobs.push({ pairKey, csvPath: meta.csvPath, rows: meta.rows });
  }
  if (graphEmitManifest) {
    for (const [pairKey, meta] of graphEmitManifest.relsByPair) {
      copyJobs.push({ pairKey, csvPath: meta.csvPath, rows: meta.rows });
    }
  }
  return copyJobs;
};

const unlinkLoadCsv = async (csvPath: string) => {
  try {
    await fs.unlink(csvPath);
  } catch {
    // Cleanup is best effort after COPY. The directory sweep retries leftovers.
  }
};

const copyRelationshipCSVs = async (
  writeConn: lbug.Connection,
  copyJobs: RelationshipCopyJob[],
  log: LbugProgressCallback,
  warnings: string[],
) => {
  let pairIdx = 0;
  let failedPairEdges = 0;
  const failedPairCsvPaths = new Set<string>();

  for (const { pairKey, csvPath: pairCsvPath, rows } of copyJobs) {
    pairIdx++;
    const [fromLabel, toLabel] = pairKey.split('|');
    // Same guarantee as the node COPY: a pair file only reaches this loop
    // with rows on it, so an absent file means it vanished mid-run. This is
    // the `rel_Folder_File.csv` ENOENT the field reports end on.
    if (!(await stagingCsvExists(pairCsvPath))) {
      throw missingStagingCsvError(`${fromLabel} -> ${toLabel}`, pairCsvPath, rows);
    }
    const normalizedPath = normalizeCopyPath(pairCsvPath);
    // PARALLEL=false is load-bearing here too — see COPY_CSV_OPTS (#2203 / kuzudb/kuzu#5778).
    const copyQuery = `COPY ${REL_TABLE_NAME} FROM "${normalizedPath}" (from="${fromLabel}", to="${toLabel}", HEADER=true, ESCAPE='"', DELIM=',', QUOTE='"', PARALLEL=false, auto_detect=false)`;

    if (pairIdx % 5 === 0 || rows > 1000) {
      log(`Loading edges: ${pairIdx}/${copyJobs.length} files (${fromLabel} -> ${toLabel})`);
    }

    // Use the captured `writeConn` (not the module-level `conn`) for the rel
    // COPY, matching the node COPY above — one captured reference for the whole
    // bulk load (#2264 review P3). Same object during analyze (`conn` is only
    // reassigned at open/close under the session lock, never mid-load), so the
    // COPY takes the singleton connection lock.
    await copyCsvWithRetry(writeConn, copyQuery, (retryErr) => {
      const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
      warnings.push(`${fromLabel}->${toLabel} (${rows} edges): ${retryMsg.slice(0, 80)}`);
      failedPairEdges += rows;
      failedPairCsvPaths.add(pairCsvPath);
    });
    // Only delete if not in failedPairCsvPaths (needed for fallback)
    if (!failedPairCsvPaths.has(pairCsvPath)) {
      await unlinkLoadCsv(pairCsvPath);
    }
  }
  return { failedPairEdges, failedPairCsvPaths };
};

const retryFailedRelationships = async (
  failedPairCsvPaths: Set<string>,
  relHeader: string,
  validTables: Set<string>,
) => {
  // Read failed pair files and merge for fallback inserts
  const allLines: string[] = [relHeader];
  for (const failedPath of failedPairCsvPaths) {
    try {
      const content = await fs.readFile(failedPath, 'utf-8');
      const lines = content.split('\n');
      // Skip header line (first) and empty lines
      for (let i = 1; i < lines.length; i++) {
        if (lines[i].trim()) allLines.push(lines[i]);
      }
    } catch {
      // Keep the other failed pairs eligible for fallback.
    }
    await unlinkLoadCsv(failedPath);
  }
  if (allLines.length > 1) {
    await fallbackRelationshipInserts(allLines, validTables, deriveNodeLabel);
  }
};

const cleanupLoadCSVs = async (csvDir: string, nodeFiles: StreamedCSVResult['nodeFiles']) => {
  // Pair files are unlinked as each COPY finishes. Sweep the node files
  // and any pair files left behind before removing the staging directory.
  for (const { csvPath } of nodeFiles.values()) await unlinkLoadCsv(csvPath);
  try {
    for (const file of await fs.readdir(csvDir)) await unlinkLoadCsv(path.join(csvDir, file));
  } catch {
    // Another cleanup may already have removed the directory.
  }
  try {
    await fs.rmdir(csvDir);
  } catch {
    // Cleanup must not override the result of a completed load.
  }
};

/**
 * Persist a KnowledgeGraph: stream CSVs, then bulk-COPY nodes (overlapped with
 * relationship emit — see the body) and relationships.
 *
 * NOT TRANSACTIONAL (#2226). Each `COPY` commits independently and there is no
 * surrounding transaction, so a failure partway through — a node `COPY` that
 * throws at the FK barrier, a relationship `COPY` failure, or a `pdgEmitManifest`
 * collision raised after node rows have already committed in the overlap path —
 * leaves a partially-loaded DB. The caller surfaces the error; recovery is a
 * `--force` re-analyze (a full rebuild), not a partial retry. Callers must not
 * assume the DB is either fully loaded or untouched after a rejection.
 */
export const loadGraphToLbug = async (
  graph: KnowledgeGraph,
  repoPath: string,
  storagePath: string,
  onProgress?: LbugProgressCallback,
  /**
   * Streamed PDG-emit manifest (#2202). When present (streaming was on, full
   * rebuild), the BasicBlock node CSV + per-pair PDG-edge CSVs it points at
   * were already flushed to disk during the emit loop; they are merged into the
   * COPY plan below so they load alongside the structural CSVs. When streaming
   * was on the in-memory `graph` holds zero BasicBlocks, so `streamAllCSVsToDisk`
   * emits none — the manifest is the sole source and there is no double-COPY.
   */
  pdgEmitManifest?: PdgEmitManifest,
  /**
   * Streamed structural-emit manifest (#2680). Unlike {@link pdgEmitManifest},
   * these pair keys are NOT disjoint from the whole-graph emit's: a streamed
   * `CALLS` edge is `Function|Function`, exactly like the retained edges
   * `streamAllCSVsToDisk` just wrote. So these files are APPENDED as additional
   * COPY jobs for the same pair rather than merged into `relsByPair` (a Map,
   * which holds one CSV per pair and would silently drop one of them).
   */
  graphEmitManifest?: GraphEmitManifest,
  /** Content profile for CSV emission; default preserves the historical full index. */
  contentRetention: ContentRetention = 'full',
) => {
  if (!conn) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }

  const log = onProgress || (() => {});

  // ── #2203 persistence-path profiling ──────────────────────────────────
  // Mirrors the PROF_SCOPE_RESOLUTION pattern (scope-resolution/pipeline/
  // run.ts): zero-cost when off — process.hrtime.bigint() is only read under
  // PROF_LBUG_LOAD=1, and the summary is logged behind the same gate. Fills
  // the gap that the DB-persistence path is un-timed today (the analyze
  // "emit" number is the scope-resolution emit bucket, not this COPY path).
  const PROF = process.env.PROF_LBUG_LOAD === '1';
  // Escape hatch / differential oracle (#2203): force the legacy strictly-serial
  // load order (emit everything, THEN COPY nodes, THEN COPY rels) instead of the
  // default node-COPY ‖ rel-emit overlap. Lets an operator revert the behavior at
  // runtime, and lets a test load the same graph both ways and assert identical
  // persisted content.
  const SERIAL = process.env.GITNEXUS_SERIAL_LBUG_LOAD === '1';
  const mark = (): bigint => (PROF ? process.hrtime.bigint() : 0n);
  const span = (a: bigint, b: bigint): string => (Number(b - a) / 1e6).toFixed(1);
  const tStart = mark();

  const csvDir = resolveNativeSafeStorageDir(storagePath, 'csv');

  // The single writable connection (LadybugDB is single-writer). Captured as a
  // const so the node-COPY closure has a non-null reference — TS cannot narrow
  // the reassignable module-level `conn` across the callback boundary.
  const writeConn = conn;
  const validTables = new Set<string>(NODE_TABLES as readonly string[]);

  // Merge the streamed PDG-emit node CSVs (#2202) into a node-file map. Collision
  // guard: a BasicBlock in the in-memory graph during a streamed run is an
  // invariant violation (streamAllCSVsToDisk would also emit basicblock.csv), so
  // fail loudly rather than drop rows (#2202 review #3). Runs at the node-phase
  // boundary so the manifest BasicBlock table COPYs with the structural CSVs.
  const mergeManifestNodeFiles = (
    nodeFilesMap: Map<NodeTableName, { csvPath: string; rows: number }>,
  ): void => {
    if (!pdgEmitManifest) return;
    for (const [table, meta] of pdgEmitManifest.nodeFiles) {
      if (nodeFilesMap.has(table)) {
        throw new Error(
          `Streaming PDG manifest collides with a structural node CSV for "${table}" — ` +
            `the in-memory graph should hold zero ${table} nodes when streaming. ` +
            `A ${table} node leaked into the graph during a streamed emit.`,
        );
      }
      nodeFilesMap.set(table, meta);
    }
  };

  // Node COPY is the only DB write that can overlap relationship CSV emit: the
  // rel pass writes new rel_*.csv files and never touches `conn`, while node COPY
  // uses `conn` and never touches the rel files. We start node COPY at the
  // node-phase boundary and let the rel pass run concurrently — the only
  // single-writer-safe parallelism (#2203). The rel COPY still waits for node
  // COPY (FK precondition), so the DB load order is unchanged.
  let nodeCopyPromise: Promise<void> | undefined;
  let nodeCopyError: unknown;
  const beginNodeCopy = (
    nodeFilesMap: Map<NodeTableName, { csvPath: string; rows: number }>,
  ): void => {
    mergeManifestNodeFiles(nodeFilesMap);
    const entries = [...nodeFilesMap.entries()];
    // copyNodeCSVs logs node progress as step/total; it processes only node
    // tables (the rel COPY has its own "Loading edges" progress line), so the
    // denominator is the node-table count — not +1 reserving a rel step.
    // .catch captures the failure so an overlapped (mid-emit) rejection cannot
    // surface as an unhandled rejection; it is rethrown at the FK barrier below.
    nodeCopyPromise = copyNodeCSVs(writeConn, entries, log, entries.length).catch((e) => {
      nodeCopyError = e;
    });
  };

  const emitCSVs = async (): Promise<StreamedCSVResult> => {
    log('Streaming CSVs to disk...');
    try {
      return SERIAL
        ? await streamAllCSVsToDisk(graph, repoPath, csvDir, undefined, contentRetention)
        : await streamAllCSVsToDisk(graph, repoPath, csvDir, beginNodeCopy, contentRetention);
    } catch (emitErr) {
      // Relationship emit failed. In overlap mode a node COPY may be in flight —
      // settle it (the .catch above means this never rejects) before rethrowing so
      // it cannot leak as an unhandled rejection.
      if (nodeCopyPromise) await nodeCopyPromise;
      // If node COPY ALSO failed, emitErr wins the throw — log the swallowed node
      // error so a half-loaded DB isn't misattributed to the emit failure alone.
      if (nodeCopyError) {
        logger.warn(
          { err: nodeCopyError },
          '[lbug-load] node COPY also failed while relationship emit was failing',
        );
      }
      throw emitErr;
    }
  };
  const csvResult = await emitCSVs();
  const tCsv = mark();

  mergeManifestRelationships(csvResult, pdgEmitManifest);

  // Serial path: all CSVs are on disk and node COPY has not started — start it
  // here so the barrier below blocks on it exactly as the legacy path did.
  if (SERIAL) beginNodeCopy(csvResult.nodeFiles);

  // FK barrier: node rows must exist before the relationship COPY resolves their
  // endpoints. In overlap mode most of node COPY was hidden behind rel emit, so
  // this await is the *residual* node-COPY time (≈0 when fully overlapped).
  if (nodeCopyPromise) await nodeCopyPromise;
  if (nodeCopyError) {
    throw nodeCopyError instanceof Error ? nodeCopyError : new Error(String(nodeCopyError));
  }
  const tCopyNodes = mark();

  // Bulk COPY relationships. They were already routed to per-FROM→TO-label-pair
  // files during the emit pass (#2203 U2) — there is no monolithic relations.csv
  // to re-read/re-split here; we COPY each pair file directly.
  const { relsByPair, relHeader, skippedRels, totalValidRels } = csvResult;
  let tCopyRels = tCopyNodes;
  let tFallback = tCopyNodes;

  const copyJobs = relationshipCopyJobs(relsByPair, graphEmitManifest);
  const insertedRels = totalValidRels + (graphEmitManifest?.totalRows ?? 0);
  const warnings: string[] = [];
  if (insertedRels > 0) {
    log(`Loading edges: ${insertedRels.toLocaleString()} across ${copyJobs.length} CSV files`);

    const { failedPairEdges, failedPairCsvPaths } = await copyRelationshipCSVs(
      writeConn,
      copyJobs,
      log,
      warnings,
    );
    tCopyRels = mark();

    if (failedPairCsvPaths.size > 0) {
      log(`Inserting ${failedPairEdges} edges individually (missing schema pairs)`);
      await retryFailedRelationships(failedPairCsvPaths, relHeader, validTables);
    }
    tFallback = mark();
  }

  await cleanupLoadCSVs(csvDir, csvResult.nodeFiles);

  if (PROF) {
    const tEnd = mark();
    let totalNodeRows = 0;
    for (const [, { rows }] of csvResult.nodeFiles) totalNodeRows += rows;
    // `mode` records which load path ran. In overlap mode `csv-emit` is the wall
    // to streamAllCSVsToDisk's return (node COPY overlapped part of it) and
    // `copy-nodes` is the RESIDUAL node-COPY await after emit returned — it
    // trends to 0 as the overlap hides node COPY behind relationship emit. In
    // serial mode the buckets carry their legacy, disjoint meaning.
    logger.warn(
      `[lbug-load prof] mode=${SERIAL ? 'serial' : 'overlap'} csv-emit=${span(tStart, tCsv)}ms ` +
        `copy-nodes=${span(tCsv, tCopyNodes)}ms copy-rels=${span(tCopyNodes, tCopyRels)}ms ` +
        `fallback=${span(tCopyRels, tFallback)}ms total=${span(tStart, tEnd)}ms ` +
        `(${totalNodeRows} nodes, ${insertedRels} rels)`,
    );
  }

  return { success: true, insertedRels, skippedRels, warnings };
};

// LadybugDB default ESCAPE is '\' (backslash), but our CSV uses RFC 4180 escaping ("" for literal quotes).
// Source code content is full of backslashes which confuse the auto-detection.
// We MUST explicitly set ESCAPE='"' to use RFC 4180 escaping, and disable auto_detect to prevent
// LadybugDB from overriding our settings based on sample rows.
//
// PARALLEL=false IS LOAD-BEARING FOR CORRECTNESS — DO NOT FLIP IT (#2203).
// LadybugDB's parallel CSV reader (Kuzu-derived; default PARALLEL=true) splits the
// file into byte ranges parsed concurrently, and CANNOT determine line boundaries
// when a quoted field contains an embedded newline — it errors with "Quoted newlines
// are not supported in parallel CSV reader. Please specify PARALLEL=FALSE", or worse,
// mis-parses silently (upstream kuzudb/kuzu#5778, still open). Our `content`/`text`
// columns hold source code, so quoted multiline fields are guaranteed. PARALLEL=false
// is therefore required, not conservative. The multiline-quoted round-trip in
// test/integration/copy-parallel-invariant.test.ts fails loudly if this is ever flipped.
// Exported so that test asserts the invariant statically as well.
export const COPY_CSV_OPTS = `(HEADER=true, ESCAPE='"', DELIM=',', QUOTE='"', PARALLEL=false, auto_detect=false)`;

// Multi-language table names that were created with backticks in CODE_ELEMENT_BASE
// and must always be referenced with backticks in queries
const BACKTICK_TABLES = new Set([
  'Struct',
  'Enum',
  'Macro',
  'Typedef',
  'Union',
  'Namespace',
  'Trait',
  'Impl',
  'TypeAlias',
  'Const',
  'Static',
  'Property',
  'Record',
  'Delegate',
  'Annotation',
  'Constructor',
  'Template',
  'Module',
]);

const escapeTableName = (table: string): string => {
  return BACKTICK_TABLES.has(table) ? `\`${table}\`` : table;
};

/**
 * Format one JS value as a Cypher literal for the adapter's string-built
 * statements: NULL/undefined → `NULL`, numbers pass through unquoted,
 * everything else becomes a single-quoted string literal escaped via
 * {@link escapeCypherString} (backslashes first, then quotes).
 *
 * Replaces three per-function closures that used SQL-style `''` doubling —
 * LadybugDB REJECTS doubling, so every value containing a quote made the
 * whole statement a parser error, invisible wherever the call site swallowed
 * per-row failures (#2409 escaping sweep, completed for tri-review
 * 4669518496 P2-2). Those closures also rewrote literal `\n`/`\r` into
 * two-character escape sequences; raw LF/CR are legal inside LadybugDB
 * single-quoted literals (live-probed on @ladybugdb/core 0.18.0), so the
 * replaces are gone and content now round-trips byte-identical.
 */
const formatCypherValue = (v: unknown): string => {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return String(v);
  return `'${escapeCypherString(String(v))}'`;
};

const formatCypherStringArray = (value: unknown): string => {
  const items = Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
  return `[${items.map(formatCypherValue).join(', ')}]`;
};

/**
 * Fallback: insert relationships one-by-one if COPY fails.
 *
 * Exported for the quoted-id round-trip tests in
 * `test/integration/lbug-core-adapter.test.ts` (the `DELETE_FILES_CHUNK_SIZE`
 * exported-for-tests precedent); production callers stay in this module.
 * Bails silently when the adapter singleton is closed.
 *
 * KNOWN PRE-EXISTING NARROWING (distinct from the `''` escaping bug, NOT
 * fixed here): the row regex below matches CSV fields with `[^"]*`, so an id
 * containing a double quote (CSV-escaped as `""`) never matches and the edge
 * is skipped. Tracked as part of the quote-in-id divergence documented in
 * `rel-pair-routing.ts`.
 */
export const fallbackRelationshipInserts = async (
  validRelLines: string[],
  validTables: Set<string>,
  getNodeLabel: (id: string) => string,
) => {
  if (!conn) return;
  const escapeLabel = (label: string): string => {
    return BACKTICK_TABLES.has(label) ? `\`${label}\`` : label;
  };

  for (let i = 1; i < validRelLines.length; i++) {
    const line = validRelLines[i];
    try {
      // CSV layout: from,to,type,confidence,reason,step[,staticGated]
      // The trailing `staticGated` column (0/1) is optional so we remain
      // tolerant of legacy CSVs written before the column existed.
      const match = line.match(
        /"([^"]*)","([^"]*)","([^"]*)",([0-9.]+),"([^"]*)",([0-9-]+)(?:,([01]))?/,
      );
      if (!match) continue;
      const [, fromId, toId, relType, confidenceStr, reason, stepStr, gatedStr] = match;
      const fromLabel = getNodeLabel(fromId);
      const toLabel = getNodeLabel(toId);
      if (!validTables.has(fromLabel) || !validTables.has(toLabel)) continue;

      const confidence = parseFloat(confidenceStr) || 1.0;
      const step = parseInt(stepStr) || 0;
      const staticGated = gatedStr === '1';

      await queryAndDrain(
        conn,
        `
        MATCH (a:${escapeLabel(fromLabel)} {id: ${formatCypherValue(fromId)} }),
              (b:${escapeLabel(toLabel)} {id: ${formatCypherValue(toId)} })
        CREATE (a)-[:${REL_TABLE_NAME} {type: ${formatCypherValue(relType)}, confidence: ${confidence}, reason: ${formatCypherValue(reason)}, step: ${step}, staticGated: ${staticGated}}]->(b)
      `,
      );
    } catch (error) {
      throwIfBufferPoolExhausted(error);
      // Ordinary per-row failures remain skippable.
    }
  }
};

/** Tables with isExported column (TypeScript/JS-native types) */
const TABLES_WITH_EXPORTED = new Set<string>([
  'Function',
  'Class',
  'Interface',
  'Method',
  'CodeElement',
]);

export const getCopyQuery = (table: NodeTableName, filePath: string): string => {
  const t = escapeTableName(table);
  const layoutColumns = getNodeTableColumnNames(table);
  if (layoutColumns) {
    return `COPY ${t}(${layoutColumns.join(', ')}) FROM "${filePath}" ${COPY_CSV_OPTS}`;
  }
  if (table === 'File') {
    return `COPY ${t}(id, name, filePath, content) FROM "${filePath}" ${COPY_CSV_OPTS}`;
  }
  if (table === 'Folder') {
    return `COPY ${t}(id, name, filePath) FROM "${filePath}" ${COPY_CSV_OPTS}`;
  }
  if (table === 'Community') {
    return `COPY ${t}(id, label, heuristicLabel, keywords, description, enrichedBy, cohesion, symbolCount) FROM "${filePath}" ${COPY_CSV_OPTS}`;
  }
  if (table === 'Process') {
    return `COPY ${t}(id, label, heuristicLabel, processType, stepCount, communities, entryPointId, terminalId) FROM "${filePath}" ${COPY_CSV_OPTS}`;
  }
  if (table === 'Section') {
    return `COPY ${t}(id, name, filePath, startLine, endLine, level, content, description) FROM "${filePath}" ${COPY_CSV_OPTS}`;
  }
  if (table === 'Route') {
    return `COPY ${t}(id, name, filePath, responseKeys, errorKeys, middleware, method, handlerSymbolId, runtimeConfirmed, runtimeSource, runtimeStatus, unverifiedConsumers) FROM "${filePath}" ${COPY_CSV_OPTS}`;
  }
  if (table === 'Tool') {
    return `COPY ${t}(id, name, filePath, description) FROM "${filePath}" ${COPY_CSV_OPTS}`;
  }
  if (table === 'Destination') {
    return `COPY ${t}(id, name, filePath, startLine, endLine, address, broker, resolution, configKey, configDefault, description) FROM "${filePath}" ${COPY_CSV_OPTS}`;
  }
  if (table === 'BasicBlock') {
    // Taint/PDG substrate (issue #2080) — no name column. `callees` is the
    // statement-precise inter-procedural reach substrate (space-joined leaf names);
    // `calleeIds` is its SOUND parallel (space-joined resolved callee ids, #2227).
    return `COPY ${t}(id, filePath, startLine, endLine, text, callees, calleeIds, ownerId) FROM "${filePath}" ${COPY_CSV_OPTS}`;
  }
  if (table === 'Class') {
    return `COPY ${t}(id, name, filePath, startLine, endLine, isExported, content, description, frameworkAnnotations) FROM "${filePath}" ${COPY_CSV_OPTS}`;
  }
  if (table === 'Method') {
    return `COPY ${t}(id, name, filePath, startLine, endLine, isExported, content, description, parameterCount, returnType) FROM "${filePath}" ${COPY_CSV_OPTS}`;
  }
  if (table === 'Property') {
    return `COPY ${t}(id, name, filePath, startLine, endLine, content, description, declaredType, isDetail) FROM "${filePath}" ${COPY_CSV_OPTS}`;
  }
  // TypeScript/JS code element tables have isExported; multi-language tables do not
  if (TABLES_WITH_EXPORTED.has(table)) {
    return `COPY ${t}(id, name, filePath, startLine, endLine, isExported, content, description) FROM "${filePath}" ${COPY_CSV_OPTS}`;
  }
  // Multi-language tables (Struct, Impl, Trait, Macro, etc.)
  return `COPY ${t}(id, name, filePath, startLine, endLine, content, description) FROM "${filePath}" ${COPY_CSV_OPTS}`;
};

/**
 * Insert a single node to LadybugDB
 * @param label - Node type (File, Function, Class, etc.)
 * @param properties - Node properties
 * @param dbPath - Path to LadybugDB database (optional if already initialized)
 */
export const insertNodeToLbug = async (
  label: string,
  properties: Record<string, any>,
  dbPath?: string,
): Promise<boolean> => {
  // Use provided dbPath or fall back to module-level db
  const targetDbPath = dbPath || (db ? undefined : null);
  if (!targetDbPath && !db) {
    throw new Error('LadybugDB not initialized. Provide dbPath or call initLbug first.');
  }

  try {
    // Values go through the module-scope formatCypherValue — the old local
    // closure used `''` doubling, which LadybugDB rejects (#2409 escaping
    // sweep, tri-review 4669518496 P2-2).

    // Build INSERT query based on node type
    const t = escapeTableName(label);
    let query: string;

    if (label === 'File') {
      query = `CREATE (n:File {id: ${formatCypherValue(properties.id)}, name: ${formatCypherValue(properties.name)}, filePath: ${formatCypherValue(properties.filePath)}, content: ${formatCypherValue(properties.content || '')}})`;
    } else if (label === 'Folder') {
      query = `CREATE (n:Folder {id: ${formatCypherValue(properties.id)}, name: ${formatCypherValue(properties.name)}, filePath: ${formatCypherValue(properties.filePath)}})`;
    } else if (label === 'Section') {
      const descPart = properties.description
        ? `, description: ${formatCypherValue(properties.description)}`
        : '';
      query = `CREATE (n:Section {id: ${formatCypherValue(properties.id)}, name: ${formatCypherValue(properties.name)}, filePath: ${formatCypherValue(properties.filePath)}, startLine: ${properties.startLine || 0}, endLine: ${properties.endLine || 0}, level: ${properties.level || 1}, content: ${formatCypherValue(properties.content || '')}${descPart}})`;
    } else if (label === 'BasicBlock') {
      // Taint/PDG substrate (issue #2080) — no name column. `calleeIds` (#2227)
      // is the sound resolved-id parallel to the leaf-name `callees` set.
      query = `CREATE (n:BasicBlock {id: ${formatCypherValue(properties.id)}, filePath: ${formatCypherValue(properties.filePath)}, startLine: ${properties.startLine || 0}, endLine: ${properties.endLine || 0}, text: ${formatCypherValue(properties.text || '')}, callees: ${formatCypherValue(properties.callees || '')}, calleeIds: ${formatCypherValue(properties.calleeIds || '')}, ownerId: ${formatCypherValue(properties.ownerId || '')}})`;
    } else if (label === 'Class') {
      const descPart = properties.description
        ? `, description: ${formatCypherValue(properties.description)}`
        : '';
      query = `CREATE (n:Class {id: ${formatCypherValue(properties.id)}, name: ${formatCypherValue(properties.name)}, filePath: ${formatCypherValue(properties.filePath)}, startLine: ${properties.startLine || 0}, endLine: ${properties.endLine || 0}, isExported: ${!!properties.isExported}, content: ${formatCypherValue(properties.content || '')}${descPart}, frameworkAnnotations: ${formatCypherStringArray(properties.frameworkAnnotations)}})`;
    } else if (label === 'Function') {
      const descPart = properties.description
        ? `, description: ${formatCypherValue(properties.description)}`
        : '';
      query = `CREATE (n:Function {id: ${formatCypherValue(properties.id)}, name: ${formatCypherValue(properties.name)}, filePath: ${formatCypherValue(properties.filePath)}, startLine: ${properties.startLine || 0}, endLine: ${properties.endLine || 0}, isExported: ${!!properties.isExported}, content: ${formatCypherValue(properties.content || '')}${descPart}, convexEndpointFactory: ${formatCypherValue(properties.convexEndpointFactory ?? '')}})`;
    } else if (label === 'Const') {
      const descPart = properties.description
        ? `, description: ${formatCypherValue(properties.description)}`
        : '';
      query = `CREATE (n:Const {id: ${formatCypherValue(properties.id)}, name: ${formatCypherValue(properties.name)}, filePath: ${formatCypherValue(properties.filePath)}, startLine: ${properties.startLine || 0}, endLine: ${properties.endLine || 0}, content: ${formatCypherValue(properties.content || '')}${descPart}, convexEndpointFactory: ${formatCypherValue(properties.convexEndpointFactory ?? '')}})`;
    } else if (TABLES_WITH_EXPORTED.has(label)) {
      const descPart = properties.description
        ? `, description: ${formatCypherValue(properties.description)}`
        : '';
      query = `CREATE (n:${t} {id: ${formatCypherValue(properties.id)}, name: ${formatCypherValue(properties.name)}, filePath: ${formatCypherValue(properties.filePath)}, startLine: ${properties.startLine || 0}, endLine: ${properties.endLine || 0}, isExported: ${!!properties.isExported}, content: ${formatCypherValue(properties.content || '')}${descPart}})`;
    } else if (label === 'Property') {
      const descPart = properties.description
        ? `, description: ${formatCypherValue(properties.description)}`
        : '';
      query = `CREATE (n:${t} {id: ${formatCypherValue(properties.id)}, name: ${formatCypherValue(properties.name)}, filePath: ${formatCypherValue(properties.filePath)}, startLine: ${properties.startLine || 0}, endLine: ${properties.endLine || 0}, content: ${formatCypherValue(properties.content || '')}${descPart}, declaredType: ${formatCypherValue(properties.declaredType || '')}, isDetail: ${properties.isDetail === true}})`;
    } else {
      // Multi-language tables (Struct, Impl, Trait, Macro, etc.) — no isExported
      const descPart = properties.description
        ? `, description: ${formatCypherValue(properties.description)}`
        : '';
      query = `CREATE (n:${t} {id: ${formatCypherValue(properties.id)}, name: ${formatCypherValue(properties.name)}, filePath: ${formatCypherValue(properties.filePath)}, startLine: ${properties.startLine || 0}, endLine: ${properties.endLine || 0}, content: ${formatCypherValue(properties.content || '')}${descPart}})`;
    }

    // Use per-query connection if dbPath provided (avoids lock conflicts)
    if (targetDbPath) {
      const tempHandle = await openLbugConnection(lbug, targetDbPath);
      try {
        await queryAndDrain(tempHandle.conn, query);
        return true;
      } finally {
        await closeLbugConnection(tempHandle);
      }
    } else if (conn) {
      // Use existing persistent connection (when called from analyze)
      await queryAndDrain(conn, query);
      return true;
    }

    return false;
  } catch (e: any) {
    // Node may already exist or other error
    logger.error({ err: e.message }, `Failed to insert ${label} node:`);
    return false;
  }
};

/**
 * Batch insert multiple nodes to LadybugDB using a single connection
 * @param nodes - Array of {label, properties} to insert
 * @param dbPath - Path to LadybugDB database
 * @returns Object with success count and error count
 */
export const batchInsertNodesToLbug = async (
  nodes: Array<{ label: string; properties: Record<string, any> }>,
  dbPath: string,
): Promise<{ inserted: number; failed: number }> => {
  if (nodes.length === 0) return { inserted: 0, failed: 0 };

  // Values go through the module-scope formatCypherValue — the old local
  // closure used `''` doubling, which LadybugDB rejects; the per-node catch
  // below counted every quoted value as a silent `failed` (#2409 escaping
  // sweep, tri-review 4669518496 P2-2).

  // Open a single connection for all inserts
  const tempHandle = await openLbugConnection(lbug, dbPath);
  const tempConn = tempHandle.conn;

  let inserted = 0;
  let failed = 0;

  try {
    for (const { label, properties } of nodes) {
      try {
        let query: string;

        // Use MERGE instead of CREATE for upsert behavior (handles duplicates gracefully)
        const t = escapeTableName(label);
        if (label === 'File') {
          query = `MERGE (n:File {id: ${formatCypherValue(properties.id)}}) SET n.name = ${formatCypherValue(properties.name)}, n.filePath = ${formatCypherValue(properties.filePath)}, n.content = ${formatCypherValue(properties.content || '')}`;
        } else if (label === 'Folder') {
          query = `MERGE (n:Folder {id: ${formatCypherValue(properties.id)}}) SET n.name = ${formatCypherValue(properties.name)}, n.filePath = ${formatCypherValue(properties.filePath)}`;
        } else if (label === 'Section') {
          const descPart = properties.description
            ? `, n.description = ${formatCypherValue(properties.description)}`
            : '';
          query = `MERGE (n:Section {id: ${formatCypherValue(properties.id)}}) SET n.name = ${formatCypherValue(properties.name)}, n.filePath = ${formatCypherValue(properties.filePath)}, n.startLine = ${properties.startLine || 0}, n.endLine = ${properties.endLine || 0}, n.level = ${properties.level || 1}, n.content = ${formatCypherValue(properties.content || '')}${descPart}`;
        } else if (label === 'BasicBlock') {
          // Taint/PDG substrate (issue #2080) — no name column. `calleeIds`
          // (#2227) is the sound resolved-id parallel to the `callees` set.
          query = `MERGE (n:BasicBlock {id: ${formatCypherValue(properties.id)}}) SET n.filePath = ${formatCypherValue(properties.filePath)}, n.startLine = ${properties.startLine || 0}, n.endLine = ${properties.endLine || 0}, n.text = ${formatCypherValue(properties.text || '')}, n.callees = ${formatCypherValue(properties.callees || '')}, n.calleeIds = ${formatCypherValue(properties.calleeIds || '')}, n.ownerId = ${formatCypherValue(properties.ownerId || '')}`;
        } else if (label === 'Class') {
          const descPart = properties.description
            ? `, n.description = ${formatCypherValue(properties.description)}`
            : '';
          query = `MERGE (n:Class {id: ${formatCypherValue(properties.id)}}) SET n.name = ${formatCypherValue(properties.name)}, n.filePath = ${formatCypherValue(properties.filePath)}, n.startLine = ${properties.startLine || 0}, n.endLine = ${properties.endLine || 0}, n.isExported = ${!!properties.isExported}, n.content = ${formatCypherValue(properties.content || '')}${descPart}, n.frameworkAnnotations = ${formatCypherStringArray(properties.frameworkAnnotations)}`;
        } else if (label === 'Function') {
          const descPart = properties.description
            ? `, n.description = ${formatCypherValue(properties.description)}`
            : '';
          query = `MERGE (n:Function {id: ${formatCypherValue(properties.id)}}) SET n.name = ${formatCypherValue(properties.name)}, n.filePath = ${formatCypherValue(properties.filePath)}, n.startLine = ${properties.startLine || 0}, n.endLine = ${properties.endLine || 0}, n.isExported = ${!!properties.isExported}, n.content = ${formatCypherValue(properties.content || '')}${descPart}, n.convexEndpointFactory = ${formatCypherValue(properties.convexEndpointFactory ?? '')}`;
        } else if (label === 'Const') {
          const descPart = properties.description
            ? `, n.description = ${formatCypherValue(properties.description)}`
            : '';
          query = `MERGE (n:Const {id: ${formatCypherValue(properties.id)}}) SET n.name = ${formatCypherValue(properties.name)}, n.filePath = ${formatCypherValue(properties.filePath)}, n.startLine = ${properties.startLine || 0}, n.endLine = ${properties.endLine || 0}, n.content = ${formatCypherValue(properties.content || '')}${descPart}, n.convexEndpointFactory = ${formatCypherValue(properties.convexEndpointFactory ?? '')}`;
        } else if (TABLES_WITH_EXPORTED.has(label)) {
          const descPart = properties.description
            ? `, n.description = ${formatCypherValue(properties.description)}`
            : '';
          query = `MERGE (n:${t} {id: ${formatCypherValue(properties.id)}}) SET n.name = ${formatCypherValue(properties.name)}, n.filePath = ${formatCypherValue(properties.filePath)}, n.startLine = ${properties.startLine || 0}, n.endLine = ${properties.endLine || 0}, n.isExported = ${!!properties.isExported}, n.content = ${formatCypherValue(properties.content || '')}${descPart}`;
        } else if (label === 'Property') {
          const descPart = properties.description
            ? `, n.description = ${formatCypherValue(properties.description)}`
            : '';
          query = `MERGE (n:${t} {id: ${formatCypherValue(properties.id)}}) SET n.name = ${formatCypherValue(properties.name)}, n.filePath = ${formatCypherValue(properties.filePath)}, n.startLine = ${properties.startLine || 0}, n.endLine = ${properties.endLine || 0}, n.content = ${formatCypherValue(properties.content || '')}${descPart}, n.declaredType = ${formatCypherValue(properties.declaredType || '')}, n.isDetail = ${properties.isDetail === true}`;
        } else {
          const descPart = properties.description
            ? `, n.description = ${formatCypherValue(properties.description)}`
            : '';
          query = `MERGE (n:${t} {id: ${formatCypherValue(properties.id)}}) SET n.name = ${formatCypherValue(properties.name)}, n.filePath = ${formatCypherValue(properties.filePath)}, n.startLine = ${properties.startLine || 0}, n.endLine = ${properties.endLine || 0}, n.content = ${formatCypherValue(properties.content || '')}${descPart}`;
        }

        await queryAndDrain(tempConn, query);
        inserted++;
      } catch (e: any) {
        // Don't console.error here - it corrupts MCP JSON-RPC on stderr
        failed++;
      }
    }
  } finally {
    await closeLbugConnection(tempHandle);
  }

  return { inserted, failed };
};

// Guarded by `executePrepared` — a pure delegation, so warning here too would
// double-report the same query text (#2915).
export const executeQuery = async (cypher: string): Promise<any[]> => {
  return await executePrepared(cypher, {});
};

/**
 * Visit a single trusted, parameter-free query without retaining a JS row array.
 * The visitor must be synchronous and must not issue another connection query.
 * Keep the connection locked through yields and cursor close so a checkpoint
 * cannot interleave with reading. Use direct execution: repeated prepared reads
 * exhausted the native pool in the normal-GC identity scaling probe.
 */
export const forEachQueryRow = async (
  cypher: string,
  onRow: (row: any) => undefined,
): Promise<void> => {
  warnIfQueryTextUnbounded(cypher, 'forEachQueryRow', (message) => logger.warn(message));
  const c = conn;
  if (!c) throw new Error('LadybugDB not initialized. Call initLbug first.');

  await withConnLock(async () => {
    const queryResult = await c.query(cypher);
    const results = Array.isArray(queryResult) ? queryResult : [queryResult];
    let failed = false;
    let failure: unknown;
    try {
      if (results.length !== 1 || !results[0]) {
        throw new Error('forEachQueryRow requires exactly one query result');
      }
      const result = results[0];
      let rows = 0;
      while (result.hasNext()) {
        const row = result.getNextSync();
        if (row === null) throw new Error('Query cursor ended before its advertised next row');
        onRow(row);
        if (++rows % 1024 === 0) await yieldQueryRows();
      }
    } catch (error) {
      failed = true;
      failure = error;
    } finally {
      for (const result of results) {
        try {
          result?.close();
        } catch (error) {
          if (!failed) {
            failed = true;
            failure = error;
          }
        }
      }
    }
    if (failed) throw failure;
  });
};

export const streamQuery = async (
  cypher: string,
  onRow: (row: any) => void | Promise<void>,
): Promise<number> => {
  // The other raw `conn.query` read entry point (`executePrepared` covers the
  // prepared path, and `executeQuery` delegates to it). Never throws (#2915).
  warnIfQueryTextUnbounded(cypher, 'streamQuery', (message) => logger.warn(message));
  if (isWalDriverActive()) {
    // streamQuery reads rows on the singleton connection WITHOUT withConnLock; if
    // the WAL-checkpoint driver is live, those reads could race a CHECKPOINT — the
    // #2264 corruption window. Today the serve/read path never runs the driver
    // (analyze runs in a forked worker), so this fails loud only if a future
    // in-process analyze overlaps a stream. Run analysis in a worker, or stop the
    // driver before streaming. See conn-lock.ts.
    throw new Error(
      'streamQuery cannot run while the WAL-checkpoint driver is active (it would ' +
        'race a CHECKPOINT on the unlocked read connection — #2264).',
    );
  }
  if (!conn) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }

  const queryResult = await conn.query(cypher);
  const results = Array.isArray(queryResult) ? queryResult : [queryResult];
  const result = results[0];
  let rowCount = 0;
  let streamError: unknown;

  try {
    while (await result.hasNext()) {
      const row = await result.getNext();
      await onRow(row);
      rowCount++;
    }
    return rowCount;
  } catch (err) {
    streamError = err;
    throw err;
  } finally {
    try {
      await drainQueryResult(results);
    } catch (err) {
      if (streamError === undefined) throw err;
    }
  }
};

/**
 * Execute a single parameterized query (prepare/execute pattern).
 * Prevents Cypher injection by binding values as parameters.
 */
export const executePrepared = async (
  cypher: string,
  params: Record<string, any>,
): Promise<any[]> => {
  // A `.length` compare on text we already hold; never throws (#2915).
  warnIfQueryTextUnbounded(cypher, 'executePrepared', (message) => logger.warn(message));
  const c = conn;
  if (!c) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }
  return withConnLock(async () => {
    const stmt = await c.prepare(cypher);
    if (!stmt.isSuccess()) {
      const errMsg = await stmt.getErrorMessage();
      throw new Error(`Prepare failed: ${errMsg}`);
    }
    const queryResult = await c.execute(stmt, params);
    return await readQueryRows(queryResult);
  });
};

export const executeWithReusedStatement = async (
  cypher: string,
  paramsList: Array<Record<string, any>>,
): Promise<void> => {
  const c = conn;
  if (!c) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }
  if (paramsList.length === 0) return;

  const SUB_BATCH_SIZE = 4;
  for (const [subBatchIndex, subBatch] of chunk(paramsList, SUB_BATCH_SIZE).entries()) {
    const firstRow = subBatchIndex * SUB_BATCH_SIZE;
    // One critical section per sub-batch: the prepare + its executes run with
    // exclusive access to the connection (so the WAL checkpoint driver cannot
    // interleave a CHECKPOINT mid-batch), while the lock is released between
    // sub-batches to let the driver checkpoint during a long writeback.
    await withConnLock(async () => {
      const stmt = await c.prepare(cypher);
      if (!stmt.isSuccess()) {
        const errMsg = await stmt.getErrorMessage();
        throw new Error(`Prepare failed: ${errMsg}`);
      }
      try {
        for (const params of subBatch) {
          await drainQueryResult(await c.execute(stmt, params));
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const queryPreview = cypher.replace(/\s+/g, ' ').slice(0, 120);
        throw new Error(
          `Batch execution failed for rows ${firstRow + 1}-${firstRow + subBatch.length}: ${msg} (${queryPreview})`,
        );
      }
      // Note: LadybugDB PreparedStatement doesn't require explicit close()
    });
  }
};

/**
 * Node and edge totals for the open index.
 *
 * `edges` is `undefined` when the count could NOT BE TAKEN, and that is a
 * different fact from zero. It used to be initialised to 0 with the query in a
 * swallowing `catch`, so a WAL/lock contention throw during finalize — a
 * documented hazard on this exact call — returned a measured-looking 0. The
 * collapse check downstream then read a perfectly healthy index as a total
 * write collapse, which is precisely the confident-zero failure that check
 * exists to prevent.
 */
export const getLbugStats = async (): Promise<{
  nodes: number;
  edges: number | undefined;
  /**
   * Edges EXCLUDING the streamed PDG layers, or `undefined` when the count could
   * not be taken (same distinction `edges` makes — an unmeasurable count is not
   * a measured zero).
   *
   * The graph-write-collapse check compares what the pipeline produced against
   * what the database holds, and `edges` counts every `CodeRelation` row — PDG
   * writes into that same table. On a `--pdg` run the expected side is
   * structural-only, so comparing it against the total let PDG volume mask
   * structural loss outright: 1,000 structural edges expected, 4,000 PDG rows
   * persisted, every structural edge gone, and the ratio still clears. This is
   * the like-for-like counterpart.
   */
  structuralEdges: number | undefined;
  /**
   * Why `structuralEdges` is absent, when it is; `undefined` once the count was
   * taken. Recorded rather than swallowed because this query is NEWER and
   * NARROWER than `edges` — it filters on `r.type` with an `IN` predicate — and
   * the collapse check consults only it, so a throw here disables the guard and
   * (since the guard is now also the automatic-rebuild trigger) the repair it
   * drives. A caller that cannot see the difference between "measured" and
   * "could not measure" has no way to say so in its log or its metadata.
   */
  structuralEdgesError?: string;
}> => {
  const c = conn;
  if (!c) {
    return {
      nodes: 0,
      edges: undefined,
      structuralEdges: undefined,
      structuralEdgesError: 'no open connection',
    };
  }

  // Called during analyze finalize while the WAL-checkpoint driver is still
  // running; each count read takes the connection lock so it cannot execute
  // concurrently with a driver CHECKPOINT. Per-query locking lets the driver
  // checkpoint between table counts rather than waiting for the whole sweep.
  let totalNodes = 0;
  for (const tableName of NODE_TABLES) {
    try {
      totalNodes += await withConnLock(async () => {
        const queryResult = await c.query(
          `MATCH (n:${escapeTableName(tableName)}) RETURN count(n) AS cnt`,
        );
        const nodeRows = await readQueryRows(queryResult);
        return nodeRows.length > 0 ? Number(nodeRows[0]?.cnt ?? nodeRows[0]?.[0] ?? 0) : 0;
      });
    } catch {
      // ignore
    }
  }

  let totalEdges: number | undefined;
  try {
    totalEdges = await withConnLock(async () => {
      const queryResult = await c.query(
        `MATCH ()-[r:${REL_TABLE_NAME}]->() RETURN count(r) AS cnt`,
      );
      const edgeRows = await readQueryRows(queryResult);
      return edgeRows.length > 0 ? Number(edgeRows[0]?.cnt ?? edgeRows[0]?.[0] ?? 0) : 0;
    });
  } catch {
    // Leave `totalEdges` undefined: the count was not obtained. Reporting 0
    // here is what made a throwing query indistinguishable from an empty table.
  }

  // Structural-only count for the collapse check. `TAINT_PATH` is deliberately
  // NOT in `PDG_EDGE_TYPES` — it is a whole-program Function→Function edge that
  // lives in the in-memory graph and is persisted by the normal emit, so it IS
  // structural and must stay counted on both sides.
  let structuralEdges: number | undefined;
  let structuralEdgesError: string | undefined;
  try {
    const excluded = [...PDG_EDGE_TYPES].map((t) => `'${t}'`).join(', ');
    structuralEdges = await withConnLock(async () => {
      const queryResult = await c.query(
        `MATCH ()-[r:${REL_TABLE_NAME}]->() WHERE NOT r.type IN [${excluded}] RETURN count(r) AS cnt`,
      );
      const rows = await readQueryRows(queryResult);
      return rows.length > 0 ? Number(rows[0]?.cnt ?? rows[0]?.[0] ?? 0) : 0;
    });
  } catch (err) {
    // Same contract as `edges`: leave undefined rather than report a zero the
    // collapse check would read as a total wipeout. But NOT silent — the reason
    // travels back on the result and is logged by the caller, so "the guard
    // declined because it could not measure" is visible instead of looking
    // identical to "the guard ran and found nothing wrong".
    structuralEdgesError = err instanceof Error ? err.message : String(err);
    logger.warn(
      { err },
      'Structural relationship count failed; the graph-write-collapse check will have no ' +
        'structural measurement from this run.',
    );
  }

  return { nodes: totalNodes, edges: totalEdges, structuralEdges, structuralEdgesError };
};

/**
 * Load cached embeddings from LadybugDB before a rebuild.
 *
 * Streams `CodeEmbedding` rows with `hasNext`/`getNext` under `withConnLock`
 * (#2264, #3306). Vectors are spilled to a temp Float32 file once the table
 * exceeds the in-memory row limit so incremental analyze cannot OOM the V8
 * heap by materializing every `number[]` up front. Small tables still return
 * in-RAM `embeddings` for existing callers/tests.
 *
 * Detects old schema (no chunkIndex column) and returns empty cache to trigger rebuild.
 */
export const loadCachedEmbeddings = async (
  options?: LoadCachedEmbeddingsOptions,
): Promise<CachedEmbeddingsSnapshot> => {
  const c = conn;
  if (!c) {
    return emptyCachedEmbeddingsSnapshot();
  }

  // The whole read runs inside the connection lock (#2264 review P2). It's safe
  // today only by call-ordering (loadCachedEmbeddings runs before the WAL driver
  // starts), but the lock makes it robust to future reordering — a concurrent
  // CHECKPOINT on the singleton connection is the documented corruption trigger.
  // Leaf read: no nested withConnLock-wrapped helpers inside. Do NOT call
  // `streamQuery` here — that path is unlocked and would race a CHECKPOINT.
  return withConnLock(async () => {
    const builder = createCachedEmbeddingsBuilder(options);
    try {
      // Schema migration detection: query with new columns to verify schema version.
      // Old schema only had (nodeId, embedding); new schema adds (id, chunkIndex, startLine, endLine, contentHash).
      // If the query fails (column missing), we return empty cache to force a full rebuild.
      try {
        // determinism: probe — schema probe, not a sample. `readQueryRows` drains
        // the result and the rows are dropped on the floor; only whether the
        // new-schema columns parse decides the branch.
        const check = await c.query(
          `MATCH (e:${EMBEDDING_TABLE_NAME}) RETURN e.nodeId AS nodeId, e.chunkIndex AS chunkIndex LIMIT 1`,
        );
        await readQueryRows(check);
      } catch (err) {
        if (!isMissingColumnOrTableError(err instanceof Error ? err.message : String(err))) {
          throw err;
        }
        abortCachedEmbeddingsBuilder(builder);
        return emptyCachedEmbeddingsSnapshot();
      }

      let queryResult: lbug.QueryResult | lbug.QueryResult[] | undefined;
      let hasContentHash = true;
      try {
        try {
          queryResult = await c.query(
            `MATCH (e:${EMBEDDING_TABLE_NAME}) RETURN e.nodeId AS nodeId, e.chunkIndex AS chunkIndex, e.startLine AS startLine, e.endLine AS endLine, e.embedding AS embedding, e.contentHash AS contentHash`,
          );
        } catch (err: any) {
          // Fallback for legacy DBs without contentHash column
          const msg = err?.message ?? '';
          if (isMissingColumnOrTableError(msg)) {
            hasContentHash = false;
            queryResult = await c.query(
              `MATCH (e:${EMBEDDING_TABLE_NAME}) RETURN e.nodeId AS nodeId, e.chunkIndex AS chunkIndex, e.startLine AS startLine, e.endLine AS endLine, e.embedding AS embedding`,
            );
          } else {
            throw err;
          }
        }
        const results = Array.isArray(queryResult) ? queryResult : [queryResult];
        const result = results[0];
        while (await result.hasNext()) {
          const row = await result.getNext();
          ingestCachedEmbeddingRow(builder, row, hasContentHash);
        }
        return finalizeCachedEmbeddingsSnapshot(builder);
      } catch (err) {
        abortCachedEmbeddingsBuilder(builder);
        throw err;
      } finally {
        if (queryResult) await closeQueryResults(queryResult);
      }
    } catch (err) {
      abortCachedEmbeddingsBuilder(builder);
      throw err;
    }
  });
};

/**
 * Fetch existing embedding hashes from CodeEmbedding table for incremental embedding.
 * Returns a Map<nodeId, contentHash> suitable for passing to `runEmbeddingPipeline`.
 * Handles legacy DBs without the `contentHash` column (all rows treated as stale with empty hash).
 * Returns undefined if the CodeEmbedding table does not exist.
 *
 * @param execQuery - Cypher query executor (typically pool-adapter's `executeQuery`)
 */
export const fetchExistingEmbeddingHashes = async (
  execQuery: (cypher: string) => Promise<any[]>,
): Promise<Map<string, string> | undefined> => {
  try {
    const rows = await execQuery(
      `MATCH (e:${EMBEDDING_TABLE_NAME}) RETURN e.nodeId AS nodeId, e.chunkIndex AS chunkIndex, e.startLine AS startLine, e.endLine AS endLine, e.contentHash AS contentHash`,
    );
    if (!rows || rows.length === 0) return undefined;
    const map = new Map<string, string>();
    for (const r of rows) {
      const nodeId = r.nodeId ?? r[0];
      const chunkIndex = r.chunkIndex ?? r[1];
      const startLine = r.startLine ?? r[2];
      const endLine = r.endLine ?? r[3];
      const hash = r.contentHash ?? r[4] ?? STALE_HASH_SENTINEL;
      if (nodeId) {
        const hasChunkMetadata =
          chunkIndex !== undefined &&
          chunkIndex !== null &&
          startLine !== undefined &&
          startLine !== null &&
          endLine !== undefined &&
          endLine !== null;
        // Empty/null contentHash or missing chunk metadata means legacy row — treat as stale.
        map.set(nodeId, hasChunkMetadata && hash ? hash : STALE_HASH_SENTINEL);
      }
    }
    return map;
  } catch (err: any) {
    const msg = err?.message ?? '';
    if (isMissingColumnOrTableError(msg)) {
      // Legacy rows missing chunk-aware columns — treat every row as stale.
      try {
        const rows = await execQuery(`MATCH (e:${EMBEDDING_TABLE_NAME}) RETURN e.nodeId AS nodeId`);
        if (!rows || rows.length === 0) return undefined;
        const map = new Map<string, string>();
        for (const r of rows) {
          const nodeId = r.nodeId ?? r[0];
          if (nodeId) map.set(nodeId, STALE_HASH_SENTINEL);
        }
        logger.info(
          `[embed] ${map.size} nodes in legacy DB (missing chunk-aware columns) — all treated as stale`,
        );
        return map;
      } catch (fallbackErr: any) {
        const fallbackMsg = fallbackErr?.message ?? '';
        if (isMissingColumnOrTableError(fallbackMsg)) {
          logger.info(
            `[embed] CodeEmbedding table not yet present — full embedding run (${fallbackMsg})`,
          );
          return undefined;
        }
        throw fallbackErr;
      }
    }
    throw err;
  }
};

/**
 * Flush the WAL so all pending writes are visible to subsequent readers.
 *
 * Best-effort: swallows errors from older LadybugDB versions or schemaless
 * databases that do not support the CHECKPOINT command.  A no-op when there
 * is nothing pending, so safe (and cheap) to call unconditionally after any
 * write path.
 *
 * Use this instead of safeClose when the connection must stay open
 * (e.g. the /api/embed handler that keeps serving queries after flushing).
 *
 * @see safeClose — CHECKPOINT + connection/database close
 */
export const flushWAL = async (): Promise<void> => {
  const c = conn;
  // CHECKPOINT on a read-only connection can leave LadybugDB's checkpoint
  // marker set even though the write is rejected, poisoning the next reader.
  if (!c || currentDbReadOnly) return;
  try {
    await withConnLock(async () => {
      const checkpointResult = await c.query('CHECKPOINT');
      await drainQueryResult(checkpointResult);
    });
  } catch (err) {
    logger.debug(
      `GitNexus: LadybugDB CHECKPOINT skipped/failed during WAL flush: ${summarizeError(err)}`,
    );
  }
};

/**
 * Issue a manual `CHECKPOINT` against the current connection and surface
 * any engine error to the caller. Unlike {@link flushWAL}, this variant
 * does NOT swallow Ladybug rename/remove IO failures — the manual
 * checkpoint driver (`wal-checkpoint-driver.ts`) relies on the rejection
 * to drive its bounded retry loop. Returns `false` when no connection is
 * open (the caller treats this as a no-op success — there is no WAL to
 * flush). Returns `true` after a successful CHECKPOINT + drain.
 *
 * The split from `flushWAL` is deliberate: every other CHECKPOINT site
 * (server flush, safeClose) is best-effort and prefers a silent skip;
 * the manual driver, by contrast, must observe failures to decide
 * whether to retry.
 */
export const tryFlushWAL = async (): Promise<boolean> => {
  const c = conn;
  if (!c || currentDbReadOnly) return false;
  // Runs on the periodic WAL-checkpoint driver. The lock makes this CHECKPOINT
  // wait for any in-flight COPY / writeback on the singleton connection instead
  // of executing concurrently with it (the `analyze --pdg` heap-corruption bug).
  await withConnLock(async () => {
    const checkpointResult = await c.query('CHECKPOINT');
    await drainQueryResult(checkpointResult);
  });
  return true;
};

/**
 * Flush the WAL and close the connection and database handles.
 *
 * Consolidates the CHECKPOINT + close pattern into a single function so
 * callers never call conn.close() or db.close() directly (#1376).
 * An ESLint no-restricted-syntax rule enforces this — see eslint.config.mjs.
 *
 * @see flushWAL — CHECKPOINT-only (connection stays open)
 * @see closeLbug — safeClose + module state reset (full teardown)
 */
export const safeClose = async (options: { strict?: boolean } = {}): Promise<void> => {
  if (spareReader) await releaseSpareReader();
  const strict =
    options.strict === true ||
    nativeCloseUnverified ||
    currentDbBufferPoolBytes !== undefined ||
    currentDbThreads !== undefined;
  if (strict) nativeCloseUnverified = true;
  await flushWAL();
  // Capture before close — currentDbPath stays set so the Windows post-close
  // probe below knows which file to wait on.
  const closingDbPath = currentDbPath;
  if (conn) {
    try {
      // eslint-disable-next-line no-restricted-syntax -- sole authorised close site
      await conn.close();
    } catch (error) {
      if (strict) throw error;
      /* best-effort */
    }
    conn = null;
  }
  if (db) {
    try {
      // eslint-disable-next-line no-restricted-syntax -- sole authorised close site
      await db.close();
    } catch (error) {
      if (strict) throw error;
      /* best-effort */
    }
    db = null;
  }
  // Windows: libuv reports `db.close()` resolved before the kernel has
  // released the file handle. A subsequent `new Database(samePath)` in
  // the same process can race the release. The probe (lbug-config.ts)
  // forces any residual lock to surface as EBUSY/EPERM/EACCES so the
  // open-time retry absorbs the lag.
  if (process.platform === 'win32' && closingDbPath) {
    const released = await waitForWindowsHandleRelease(closingDbPath);
    if (!released) {
      if (strict) throw new Error('LadybugDB native resource reservation has not been released');
      // Probe exhausted with a lock code still in flight. The next
      // openLbugConnection will absorb whatever residual lag remains, but
      // a chronic warning helps operators spot AV interference (Windows
      // Defender holding the file far past the 250ms budget).
      logger.warn(
        { dbPath: closingDbPath },
        '⚠️ LadybugDB file handle still locked after close (Windows). If this repeats, check antivirus/Defender exclusions for the GitNexus storage directory.',
      );
    }
  }
  if (closingDbPath) {
    await finalizeLbugSidecarsAfterClose(closingDbPath, { logger });
  }
  nativeCloseUnverified = false;
};

/**
 * CHECKPOINT for durability, then DELIBERATELY skip the native connection/database
 * teardown. The name encodes the contract — there is no boolean flag to misuse:
 * call this ONLY from a path that guarantees a `process.exit` immediately after
 * (the CLI analyze success/SIGINT paths and the forked worker).
 *
 * LadybugDB's ClientContext/Connection destructor can double-free after large
 * --pdg writes (gdb: `double free or corruption` in ClientContext::~ClientContext
 * via NodeConnection::Close), aborting the process AFTER a fully-written,
 * checkpointed index. flushWAL already persisted the data; process exit reclaims
 * the native handles. We leave the handles referenced and module state intact so a
 * GC finalizer cannot run the same destructor before exit, and any post-analyze
 * read reuses the live connection. Mirrors the pool adapter's fire-and-forget
 * native teardown (pool-adapter.ts) and the ONNX native-cleanup philosophy.
 * Workaround for a LadybugDB engine bug (to be reported upstream).
 *
 * SAFETY: only valid when a process.exit is guaranteed to follow. Long-lived
 * callers (MCP server, tests) leave `skipNativeCloseOnExit` unset, so
 * runFullAnalysis closes for real via {@link closeLbug} — never this.
 */
export const closeLbugBeforeExit = async (): Promise<void> => {
  await flushWAL();
  // NOTE (#2264): unlike safeClose, this deliberately does NOT run
  // finalizeLbugSidecarsAfterClose. That step inspects/quarantines orphan WAL +
  // sidecar files and is designed to run AFTER the native close has released the
  // WAL handle; running it here — with the connection still open — would risk a
  // Windows file-lock on the in-use WAL for no benefit. The CHECKPOINT above
  // already made the index durable, and the next run's preflightLbugSidecars
  // reconciles any residual WAL on open. The deferred sidecar housekeeping is the
  // accepted trade-off of skipping the native close to dodge the destructor
  // double-free.
};

export const closeLbug = async (options: { strict?: boolean } = {}): Promise<void> => {
  await safeClose(options);
  currentDbPath = null;
  currentDbBufferPoolBytes = undefined;
  currentDbThreads = undefined;
  ftsLoaded = false;
  vectorExtensionLoaded = false;
  vectorIndexEnsured = false;
  ensuredFTSIndexes.clear();
};

/** A new analysis phase may reuse the prior phase's reservation only after its
 * native handles are gone. Wait for session work; never close an active query. */
export const drainAnalysisNativeResources = async (): Promise<void> => {
  await runWithSessionLock(async () => {
    if (conn || db || nativeCloseUnverified) await closeLbug({ strict: true });
    await drainLbugResourceReleases();
  });
};

/**
 * Thrown by {@link wipeLbugDbFiles} when a data-bearing member of the
 * LadybugDB file family is still present after the bounded
 * remove-and-verify retries (#2409, tri-review 4669518496 P2-4), and by
 * run-analyze's dirty-recovery block when the crashed run's sidecars can
 * neither be parked nor removed (this shipping review, FIX 1 — same lock
 * class, same remediation, and the CLI already renders this type).
 *
 * Classify by TYPE (`err instanceof LbugWipeError`) — the repo norm from
 * #2385 — never by message text. The MESSAGE is nonetheless fully
 * self-contained (headline + blocked paths + remediation) because
 * `gitnexus serve` forwards only `err.message` over worker IPC
 * (analyze-worker-core.ts), so the serve surface has nothing but this
 * string to show the user. The holder framing deliberately covers the
 * own-process case (FIX 2, finder A): the blocking handle is often a
 * lingering one from THIS process's just-closed DB or a transient AV scan
 * — not necessarily another process — so an immediate re-run often
 * succeeds.
 */
export class LbugWipeError extends Error {
  /** Paths still present (or unverifiable) after all retries. */
  readonly survivors: readonly string[];

  constructor(survivors: readonly string[], options?: { headline?: string }) {
    super(
      `${
        options?.headline ??
        `Failed to remove the LadybugDB index files — still present after ` +
          `${HANDLE_RELEASE_PROBE_ATTEMPTS} attempts:`
      }\n` +
        survivors.map((p) => `  - ${p}`).join('\n') +
        `\nThe blocking handle may be another process, a lingering handle from this ` +
        `process's just-closed database, or an antivirus scan — an immediate re-run ` +
        `often succeeds. If it persists, ${lbugLockRemediation('re-run the analyze')}.`,
    );
    this.name = 'LbugWipeError';
    this.survivors = survivors;
  }
}

/**
 * Remove the LadybugDB file family and VERIFY each member is really gone.
 *
 * Owns the canonical 4-file family list — `<lbugPath>`, `.wal`, `.shadow`,
 * `.lock` — so run-analyze's two wipe sites (full rebuild + the #2409
 * escalation valve) can never drift apart. `.shadow` is included because a
 * checkpoint-in-flight crash leaves a shadow sidecar, and a stale shadow next
 * to a freshly created DB file is replay poison on the next open (#2409).
 *
 * Verification contract (tri-review 4669518496 P2-4 — the old inline loops
 * swallowed rm failures and let `initLbug` reopen a still-populated DB the
 * run believed it wiped): after `fs.rm({ recursive, force })`, each path is
 * probed and counts as GONE only when the probe rejects with **ENOENT**. A
 * resolving probe, or a rejection in the EPERM/EBUSY/EACCES class (Windows
 * delete-pending / handle-release lag — see HANDLE_RELEASE_LOCK_CODES in
 * lbug-config.ts), or any other code means the path is not verifiably gone:
 * it is retried on the shared handle-release budget
 * (HANDLE_RELEASE_PROBE_ATTEMPTS × linear HANDLE_RELEASE_PROBE_DELAY_MS,
 * lbug-config.ts — the previous private mirror constants were
 * documentation-coupled copies) and then handled by CLASS (this shipping
 * review, FIX 2):
 *
 *   - DATA-BEARING members (`<lbugPath>`, `.wal`, `.shadow`) — a survivor
 *     means the reopen would resurrect rows this run believes wiped: throw
 *     a typed {@link LbugWipeError}.
 *   - `.lock` — contentless: `initLbug` recreates it, and a genuinely held
 *     lock surfaces as initLbug's own lock-busy classification (a better
 *     error than this one). A `.lock`-only survivor (an AV-held
 *     delete-pending handle outlasting the budget previously failed a
 *     perfectly sound rebuild) logs a warning and CONTINUES.
 *
 * Linux unlinked-but-open (name gone, holder keeps the old inode) probes
 * ENOENT and is accepted by design — both production wipe sites run after a
 * real `closeLbug()`.
 *
 * Deliberately OUT of this contract: `cleanupOldKuzuFiles`
 * (repo-manager.ts) sweeps the LEGACY kuzu-era file family during storage
 * migration — different family, best-effort by design; and
 * `sweepStaleSidecars` (lbug-config.ts) is a test-fixture-gated open-retry
 * fallback that must never delete production files. Neither wipes the live
 * DB the run is about to recreate, so neither needs (or may share) the
 * loud-failure contract here.
 */
export const wipeLbugDbFiles = async (lbugPath: string): Promise<void> => {
  const lockPath = `${lbugPath}.lock`;
  const family = [lbugPath, `${lbugPath}.wal`, `${lbugPath}.shadow`, lockPath];
  let survivors: string[] = [];

  for (let attempt = 1; attempt <= HANDLE_RELEASE_PROBE_ATTEMPTS; attempt++) {
    survivors = [];
    for (const f of family) {
      try {
        await fs.rm(f, { recursive: true, force: true });
      } catch {
        // `force: true` swallows ENOENT, so a rejection is a real failure —
        // but the ENOENT-probe below stays authoritative either way (another
        // process may have removed the path between the rm and the probe).
      }
      const gone = await fs.access(f).then(
        () => false, // still present
        (err: unknown) => (err as NodeJS.ErrnoException | null)?.code === 'ENOENT',
      );
      if (!gone) survivors.push(f);
    }
    if (survivors.length === 0) return;
    if (attempt < HANDLE_RELEASE_PROBE_ATTEMPTS) {
      await sleep(HANDLE_RELEASE_PROBE_DELAY_MS * attempt);
    }
  }

  // Class split (FIX 2): the contentless `.lock` never fails the wipe.
  const dataSurvivors = survivors.filter((f) => f !== lockPath);
  if (survivors.includes(lockPath)) {
    logger.warn(
      `GitNexus: ${lockPath} is still present after the wipe retries — continuing: the ` +
        'lock file is contentless and initLbug recreates it; a genuinely held lock will ' +
        "surface as the reopen's own lock-busy error.",
    );
  }
  if (dataSurvivors.length > 0) {
    throw new LbugWipeError(dataSurvivors);
  }
};

export const isLbugReady = (): boolean => conn !== null && db !== null;

/**
 * Multi-label alternation over exactly the labels that can own embedding
 * rows: EMBEDDABLE_LABELS plus File, which embedding-pipeline.ts embeds as
 * the zero-symbol fallback for text-only repositories (#2454). Reserved
 * keywords are backtick-escaped via {@link escapeTableName}. Probed on
 * @ladybugdb/core 0.18.0 (this shipping review, FIX 4): the full multi-label
 * alternation parses, executes, and deletes exactly the joined rows —
 * replacing the unlabeled `MATCH (n)` that scanned EVERY node table per
 * chunk (BasicBlock-dominated under `--pdg`) when only embeddable labels
 * can match an embedding row. Including File is free for code repositories:
 * they never hold File embedding rows, so the extra label joins nothing.
 */
const embeddableLabelMatch = (): string =>
  ['File', ...EMBEDDABLE_LABELS].map((l) => escapeTableName(l)).join('|');

// LADYBUGDB-CONTRACT: matches @ladybugdb/core ^0.18.0 native binder text,
// probe-recorded: `Binder exception: Table CodeEmbedding does not exist.`
// When bumping LadybugDB, re-validate — `git grep "LADYBUGDB-CONTRACT"`
// enumerates every version-coupled spot.
const isMissingEmbeddingTableError = (err: unknown): boolean => {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes(`Table ${EMBEDDING_TABLE_NAME} does not exist`);
};

/**
 * Delete all nodes (and their relationships) for a specific file from LadybugDB
 * @param filePath - The file path to delete nodes for
 * @param dbPath - Optional path to LadybugDB for per-query connection
 * @returns Object with counts of deleted nodes
 */
export const deleteNodesForFile = async (
  filePath: string,
  dbPath?: string,
): Promise<{ deletedNodes: number }> => {
  const usePerQuery = !!dbPath;

  // Set up connection (either use existing or create per-query)
  let tempHandle: LbugConnectionHandle | null = null;
  let tempConn: lbug.Connection | null = null;
  let targetConn: lbug.Connection | null = conn;

  if (usePerQuery) {
    tempHandle = await openLbugConnection(lbug, dbPath);
    tempConn = tempHandle.conn;
    targetConn = tempConn;
  } else if (!conn) {
    throw new Error('LadybugDB not initialized. Provide dbPath or call initLbug first.');
  }

  try {
    let deletedNodes = 0;
    const escapedPath = escapeCypherString(filePath);

    // Delete the file's embedding rows FIRST, while their owning nodes are
    // still present: node ids are label-first — generateId = `${label}:${name}`
    // (src/lib/utils.ts) with qualified names that embed the file path — so
    // the old `e.nodeId STARTS WITH '<filePath>'` shape never matched a row
    // (tri-review 4669518496 P2-1). Join through the nodes on exact id
    // equality instead, scoped to the embeddable labels (FIX 4 — see
    // embeddableLabelMatch); ordering is load-bearing — after the DETACH
    // DELETE loop below the join would match nothing.
    try {
      await queryAndDrain(
        targetConn!,
        `MATCH (n:${embeddableLabelMatch()}) WHERE n.filePath = '${escapedPath}' ` +
          `MATCH (e:${EMBEDDING_TABLE_NAME}) WHERE e.nodeId = n.id DELETE e`,
      );
    } catch (err) {
      // Deliberately legacy-permissive (pinned contract:
      // lbug-conn-serialization U5 and lbug-core-adapter expect this variant
      // to resolve `{deletedNodes: 0}` even on a bogus dbPath): the singular
      // variant swallows per-statement failures wholesale — its per-table
      // loop below does the same — so a partial rethrow here would be
      // incoherent with the rest of the function. The STRICT
      // rethrow-except-missing-table policy lives in deleteNodesForFiles,
      // the #2409 incremental writeback path (FIX 4). The one case worth a
      // diagnostic is the missing embedding table.
      if (isMissingEmbeddingTableError(err)) {
        logger.warn(
          { err },
          `deleteNodesForFile: ${EMBEDDING_TABLE_NAME} table does not exist — ` +
            'skipping embedding-row deletes for this DB.',
        );
      }
    }

    // Delete nodes from each table that has filePath
    // DETACH DELETE removes the node and all its relationships
    for (const tableName of NODE_TABLES) {
      // Skip tables that don't have filePath (Community, Process)
      if (tableName === 'Community' || tableName === 'Process') continue;

      try {
        // First count how many we'll delete. On the singleton connection this
        // count runs inside withConnLock (incremental --pdg writeback executes
        // while the WAL driver is live); per-query/temp connections skip the
        // lock, matching queryAndDrain's `targetConn === conn` gate — the sibling
        // DETACH DELETE below already routes through it. (#2264)
        const tn = escapeTableName(tableName);
        const countCypher = `MATCH (n:${tn}) WHERE n.filePath = '${escapedPath}' RETURN count(n) AS cnt`;
        const runCount = async () => readQueryRows(await targetConn!.query(countCypher));
        const rows = isSharedSingletonConn(targetConn!)
          ? await withConnLock(runCount)
          : await runCount();
        const count = Number(rows[0]?.cnt ?? rows[0]?.[0] ?? 0);

        if (count > 0) {
          // Delete nodes (and implicitly their relationships via DETACH)
          await queryAndDrain(
            targetConn!,
            `MATCH (n:${tn}) WHERE n.filePath = '${escapedPath}' DETACH DELETE n`,
          );
          deletedNodes += count;
        }
      } catch (e) {
        // Some tables may not support this query, skip
      }
    }

    return { deletedNodes };
  } finally {
    // Close per-query connection if used
    if (tempHandle) await closeLbugConnection(tempHandle);
  }
};

/**
 * Chunk size for {@link deleteNodesForFiles}. 200 paths keeps each
 * statement ~13KB (well inside parser limits) while a ~700-file write set
 * still collapses from ~13,000 statements to 128: 32 statements per chunk
 * (1 CodeEmbedding join-delete + 31 filePath-bearing node tables — the
 * 33-table NODE_TABLES roster minus Community/Process) × 4 chunks. The
 * original "~40" claim under-counted the per-chunk statement fan-out
 * (tri-review 4669518496 accuracy sweep).
 *
 * `Destination` is counted in that 31 because the table IS visited, but a
 * RESOLVED destination stores no `filePath` and so never matches the
 * predicate — deliberately, because it is shared across files. See the node
 * property block in `pipeline-phases/spring-destinations.ts` for why deleting
 * one here would cut edges belonging to files outside the write set. Because
 * this pass therefore cannot maintain the layer, {@link deleteAllDestinations}
 * clears it separately and `extractChangedSubgraph` re-includes it whole.
 */
export const DELETE_FILES_CHUNK_SIZE = 200;

/**
 * Batched variant of {@link deleteNodesForFile} for the incremental
 * writeback (#2409). One `DETACH DELETE … WHERE n.filePath IN […]` per
 * node table per chunk of paths, instead of a count + delete per table
 * per FILE. The per-file loop issued ~13,000 single-row write
 * transactions on a ~700-file write set — a WAL-append storm that made
 * the incremental path slower than a full rebuild and is the write
 * pattern behind the native mid-writeback deaths reported in #2409.
 *
 * NO general error swallowing: a zero-match chunk is a no-op success by
 * construction (every node table except Community/Process has a filePath
 * column), so anything thrown here is a real engine failure the caller
 * must see — silently skipping was exactly how #2409 hid its root cause.
 * The single tolerated exception (FIX 4) is the missing-embedding-table
 * binder error on the embedding join-delete: a DB created without
 * EMBEDDING_SCHEMA cannot own embedding rows, so skipping that one
 * statement is sound, while failing would brick every incremental run on
 * such a DB until `--force`. Statement count per chunk is unchanged by the
 * multi-label join: 1 embedding join-delete + 31 node-table deletes = 32
 * (the rejected per-label fallback shape would have been 19 + 31 = 50).
 * The 31 is the filePath-bearing half of the 33-table NODE_TABLES roster and
 * moves whenever a node table is added — it went up by one when `Destination`
 * joined, and the twin note on DELETE_FILES_CHUNK_SIZE has to move with it.
 * Singleton-connection only: the analyze writeback owns the write lock,
 * and `queryAndDrain` routes through `withConnLock` for it (the WAL
 * checkpoint driver is live during this).
 */
export const deleteNodesForFiles = async (
  filePaths: readonly string[],
  options: {
    onChunk?: (filesDone: number, filesTotal: number) => void;
    /** When set, only these node tables are DETACH DELETEd (#3016). */
    nodeTables?: readonly string[];
  } = {},
): Promise<void> => {
  if (!conn) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }
  const targetConn = conn;
  let warnedMissingEmbeddingTable = false;
  for (const [chunkIndex, batch] of chunk(filePaths, DELETE_FILES_CHUNK_SIZE).entries()) {
    const listLiteral = `[${batch.map((p) => `'${escapeCypherString(p)}'`).join(', ')}]`;
    // Embedding rows key on their OWNING NODE's id: generateId builds
    // label-first ids — `${label}:${name}` (src/lib/utils.ts) with qualified
    // names that embed the file path (e.g. `Function:src/f.ts:fn0:1`) — so
    // the previous bare-path `e.nodeId STARTS WITH '<filePath>'` OR-chain
    // could never match anything (tri-review 4669518496 P2-1: the embedding
    // delete was a no-op). Join through the nodes instead: one multi-label
    // MATCH over exactly the embeddable labels (FIX 4, probe-proven on
    // 0.18.0 — see embeddableLabelMatch; the old unlabeled `MATCH (n)`
    // scanned every node table per chunk, BasicBlock-dominated under
    // `--pdg`, when only embeddable labels can own rows), and
    // `e.nodeId = n.id` equality is exact — no `File:a.ts` / `File:a.tsx`
    // prefix collisions. ORDER IS LOAD-BEARING: this must run BEFORE the
    // DETACH DELETE loop below — once the nodes are gone the join matches
    // nothing (empirically verified against @ladybugdb/core 0.18.0).
    try {
      await queryAndDrain(
        targetConn,
        `MATCH (n:${embeddableLabelMatch()}) WHERE n.filePath IN ${listLiteral} ` +
          `MATCH (e:${EMBEDDING_TABLE_NAME}) WHERE e.nodeId = n.id DELETE e`,
      );
    } catch (err) {
      // Tolerate exactly the missing-embedding-table binder error: a
      // build-variant DB without EMBEDDING_SCHEMA would otherwise brick
      // every incremental run until `--force` (FIX 4). The no-swallow
      // policy stays for every real failure — anything else rethrows.
      if (!isMissingEmbeddingTableError(err)) throw err;
      if (!warnedMissingEmbeddingTable) {
        warnedMissingEmbeddingTable = true;
        logger.warn(
          { err },
          `deleteNodesForFiles: ${EMBEDDING_TABLE_NAME} table does not exist — ` +
            'skipping embedding-row deletes for this writeback.',
        );
      }
    }
    const tables = options.nodeTables ?? NODE_TABLES;
    for (const tableName of tables) {
      // Community/Process are graph-wide (no filePath); the orchestrator
      // drops them wholesale via deleteAllCommunitiesAndProcesses.
      if (tableName === 'Community' || tableName === 'Process') continue;
      const tn = escapeTableName(tableName);
      await queryAndDrain(
        targetConn,
        `MATCH (n:${tn}) WHERE n.filePath IN ${listLiteral} DETACH DELETE n`,
      );
    }
    options.onChunk?.(
      Math.min((chunkIndex + 1) * DELETE_FILES_CHUNK_SIZE, filePaths.length),
      filePaths.length,
    );
  }
};

/**
 * Which of `candidateTables` currently hold at least one row for `filePaths`.
 *
 * The incremental writeback uses this to decide which FTS-backed tables it is
 * about to DML (#3016). It has to be a question about the DB, not about the
 * freshly built graph: an edit that DELETES the last Rust trait in a file
 * leaves no Trait node in the new graph, but the old row is still in the index
 * and still has to be deleted — and its FTS index still has to come down first.
 */
export const nodeTablesWithRowsForFiles = async (
  filePaths: readonly string[],
  candidateTables: readonly string[],
): Promise<Set<string>> => {
  const c = conn;
  if (!c) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }
  const found = new Set<string>();
  return withConnLock(async () => {
    for (const batch of chunk(filePaths, DELETE_FILES_CHUNK_SIZE)) {
      const listLiteral = `[${batch.map((p) => formatCypherValue(p)).join(', ')}]`;
      for (const tableName of candidateTables) {
        // Graph-wide tables have no filePath column to filter on.
        if (tableName === 'Community' || tableName === 'Process') continue;
        if (found.has(tableName)) continue;
        // determinism: probe — asks only whether the table has any row for
        // these files, so which row comes back cannot change the answer.
        const queryResult = await c.query(
          `MATCH (n:${escapeTableName(tableName)}) WHERE n.filePath IN ${listLiteral} ` +
            `RETURN n.id LIMIT 1`,
        );
        try {
          const result = Array.isArray(queryResult) ? queryResult[0] : queryResult;
          if ((await result.getAll()).length > 0) found.add(tableName);
        } finally {
          await closeQueryResults(queryResult);
        }
      }
    }
    return found;
  });
};

/**
 * The graph-wide derived edges and the node table each one points at. Both are
 * produced by the derived phases (Leiden, flow extraction) rather than by
 * parsing, which is why an incremental run that skips those phases has to carry
 * them across the writeback itself.
 */
const DERIVED_REL_KINDS = [
  { type: 'MEMBER_OF', targetLabel: 'Community' },
  { type: 'STEP_IN_PROCESS', targetLabel: 'Process' },
  { type: 'ENTRY_POINT_OF', targetLabel: 'Process' },
] as const;

/**
 * One MEMBER_OF / STEP_IN_PROCESS edge, carrying everything needed to recreate
 * it byte-for-byte: both endpoint labels (so the re-MATCH is label-scoped
 * rather than a scan of every node) and every column of the relationship
 * table, `step` included — process traces order by it (`ORDER BY r.step`), so
 * an edge restored without it silently scrambles the flow it belongs to.
 */
export interface DerivedRelSnapshot {
  sourceId: string;
  sourceLabel: string;
  targetId: string;
  targetLabel: string;
  type: string;
  confidence: number;
  reason: string;
  step: number;
}

/**
 * Capture the MEMBER_OF / STEP_IN_PROCESS / ENTRY_POINT_OF edges owned by `filePaths`, before a
 * surgical incremental write DETACH DELETEs their file-side endpoints (#3016).
 *
 * Only meaningful on the write plan that keeps the persisted Community/Process
 * nodes: those nodes survive the delete, but the edges tying this run's changed
 * files to them do not, and the pipeline did not re-derive them.
 *
 * Both endpoints are matched by an EXPLICIT label — `sourceTables` on one side,
 * the edge type's fixed target table on the other — so the labels come from the
 * query rather than the rows. `labels(n)[0]` over an unlabelled match returns
 * an empty string on this engine, which silently produced a snapshot that
 * restored nothing.
 *
 * Read failures propagate. This runs against a warm index whose derived tables
 * the caller has already established exist, so a failure here is a real fault —
 * and swallowing it would drop the edges silently, which looks identical to a
 * repo that genuinely has no communities.
 */
export const snapshotDerivedRelsForFiles = async (
  filePaths: readonly string[],
  sourceTables: readonly string[],
): Promise<DerivedRelSnapshot[]> => {
  const c = conn;
  if (!c) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }
  const out: DerivedRelSnapshot[] = [];
  return withConnLock(async () => {
    for (const batch of chunk(filePaths, DELETE_FILES_CHUNK_SIZE)) {
      const listLiteral = `[${batch.map((p) => formatCypherValue(p)).join(', ')}]`;
      for (const sourceLabel of sourceTables) {
        if (sourceLabel === 'Community' || sourceLabel === 'Process') continue;
        for (const { type, targetLabel } of DERIVED_REL_KINDS) {
          const queryResult = await c.query(
            `MATCH (n:${escapeTableName(sourceLabel)})-[r:${REL_TABLE_NAME}]->` +
              `(m:${escapeTableName(targetLabel)}) ` +
              `WHERE n.filePath IN ${listLiteral} AND r.type = ${formatCypherValue(type)} ` +
              `RETURN n.id AS sourceId, m.id AS targetId, ` +
              `r.confidence AS confidence, r.reason AS reason, r.step AS step`,
          );
          try {
            const result = Array.isArray(queryResult) ? queryResult[0] : queryResult;
            for (const row of await result.getAll()) {
              const rec = row as Record<string, unknown>;
              if (typeof rec.sourceId !== 'string' || typeof rec.targetId !== 'string') continue;
              out.push({
                sourceId: rec.sourceId,
                sourceLabel,
                targetId: rec.targetId,
                targetLabel,
                type,
                confidence: typeof rec.confidence === 'number' ? rec.confidence : 1.0,
                reason: typeof rec.reason === 'string' ? rec.reason : '',
                step:
                  typeof rec.step === 'number'
                    ? rec.step
                    : typeof rec.step === 'bigint'
                      ? Number(rec.step)
                      : 0,
              });
            }
          } finally {
            await closeQueryResults(queryResult);
          }
        }
      }
    }
    return out;
  });
};

/**
 * Re-create the edges captured by `snapshotDerivedRelsForFiles`, after the
 * incremental subgraph load has put their file-side endpoints back.
 *
 * Endpoints are matched by label + id, mirroring `fallbackRelationshipInserts`:
 * an unlabelled `MATCH (a), (b)` is a cartesian product over the whole graph
 * and does not finish on a real index. An endpoint the load did not restore
 * simply matches nothing, so the edge is dropped rather than mis-attached.
 */
export const restoreDerivedRels = async (rels: readonly DerivedRelSnapshot[]): Promise<void> => {
  const c = conn;
  if (!c) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }
  if (rels.length === 0) return;
  const escapeLabel = (label: string): string =>
    BACKTICK_TABLES.has(label) ? `\`${label}\`` : label;
  // No outer `withConnLock`: `queryAndDrain` takes the lock per statement, and
  // wrapping the loop as well trips the re-entry guard in conn-lock.ts. Same
  // shape as `fallbackRelationshipInserts`, the other per-edge CREATE loop.
  for (const rel of rels) {
    if (!NODE_TABLES.includes(rel.sourceLabel as NodeTableName)) continue;
    if (!NODE_TABLES.includes(rel.targetLabel as NodeTableName)) continue;
    await queryAndDrain(
      c,
      `MATCH (a:${escapeLabel(rel.sourceLabel)} {id: ${formatCypherValue(rel.sourceId)}}), ` +
        `(b:${escapeLabel(rel.targetLabel)} {id: ${formatCypherValue(rel.targetId)}}) ` +
        `CREATE (a)-[:${REL_TABLE_NAME} {type: ${formatCypherValue(rel.type)}, ` +
        `confidence: ${rel.confidence}, reason: ${formatCypherValue(rel.reason)}, ` +
        `step: ${rel.step}}]->(b)`,
    );
  }
};

export const getEmbeddingTableName = (): string => EMBEDDING_TABLE_NAME;

/**
 * The two importer queries for a `b.filePath <predicate>` target set:
 *   1. direct importers — any IMPORTS edge into a target file;
 *   2. module co-members — files with a `MODULE_MEMBERSHIP_REASON` edge to a
 *      `Module` node that a target file also has one. Whole-module visibility
 *      means a declaration added to one member can change how any other member
 *      resolves, so co-members are importers of each other. The hub form keeps
 *      this linear in module size (#3355).
 */
const importerCyphers = (targetPredicate: string): string[] => [
  `
    MATCH (a)-[r:${REL_TABLE_NAME}]->(b)
    WHERE r.type = 'IMPORTS' AND b.filePath ${targetPredicate}
    RETURN DISTINCT a.filePath AS importer
  `,
  `
    MATCH (a:File)-[r1:${REL_TABLE_NAME}]->(m:Module)<-[r2:${REL_TABLE_NAME}]-(b:File)
    WHERE r1.type = 'IMPORTS' AND r1.reason = '${MODULE_MEMBERSHIP_REASON}'
      AND r2.type = 'IMPORTS' AND r2.reason = '${MODULE_MEMBERSHIP_REASON}'
      AND b.filePath ${targetPredicate} AND a.filePath <> b.filePath
    RETURN DISTINCT a.filePath AS importer
  `,
];

/**
 * Return the distinct repo-relative paths of files that import
 * `targetFilePath` according to the IMPORTS edges currently in the
 * DB. Used by the incremental writeback path to expand the
 * "files-to-rewrite" set so that files importing a changed file get
 * their edges (which may have been refined by cross-file resolution)
 * re-emitted, rather than left stale in the DB.
 *
 * The DB query reads the *previous* run's state — pre-pipeline, before
 * any nodes are deleted — so the returned importers are "files that
 * USED TO import the target". That's the right set to invalidate:
 * those are the files whose edges in the DB might no longer match
 * what cross-file resolution produces given the changed file's new
 * exports.
 */
export const queryImporters = async (targetFilePath: string): Promise<string[]> => {
  const c = conn;
  if (!c) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }
  const escaped = escapeCypherString(targetFilePath);
  const cyphers = importerCyphers(`= '${escaped}'`);
  // Runs inside the connection lock: queryImporters is called in the importer-BFS
  // loop during incremental --pdg writeback while the WAL driver is live, so an
  // unlocked conn.query here could race a concurrent CHECKPOINT on the singleton.
  return withConnLock(async () => {
    const out = new Set<string>();
    for (const cypher of cyphers) {
      let queryResult: lbug.QueryResult | lbug.QueryResult[] | undefined;
      try {
        queryResult = await c.query(cypher);
        const result = Array.isArray(queryResult) ? queryResult[0] : queryResult;
        const rows = await result.getAll();
        for (const row of rows) {
          const v = (row as { importer?: unknown }).importer;
          if (typeof v === 'string' && v.length > 0) out.add(v);
        }
      } catch {
        return [];
      } finally {
        if (queryResult) await closeQueryResults(queryResult);
      }
    }
    return [...out];
  });
};

/**
 * Batched variant of {@link queryImporters} for the incremental importer
 * BFS (#2409): distinct importers of ANY of the target paths, one query per
 * chunk per BFS depth instead of one query per frontier FILE (a ~700-file
 * frontier was ~700 sequential round-trips, each taking the connection lock
 * against the live WAL checkpoint driver — ~5.6s of the writeback measured).
 *
 * Same contract as the singular form: reads the pre-pipeline DB state and
 * swallows per-chunk query failures into a smaller result (correctness
 * degrades on that branch — under-expansion means possibly-stale edges —
 * but the DB stays writable and the writeback proceeds). Unlike the singular
 * form the degradation is not silent (tri-review 4669518496 P2-5): every
 * dropped chunk is logged and reported through `options.onChunkFailure`, so
 * the orchestrator can count it into the #2410 crash diagnostics
 * (`incrementalInProgress.droppedImporterChunks`).
 */
export const queryImportersBatch = async (
  targetFilePaths: readonly string[],
  options: {
    /**
     * Invoked once per chunk whose IMPORTS query failed and was dropped from
     * the expansion. Observability only — the degrade-don't-fail contract is
     * unchanged (the result just shrinks by the failed chunk's importers).
     */
    onChunkFailure?: (chunkIndex: number, chunkSize: number, err: unknown) => void;
  } = {},
): Promise<string[]> => {
  const c = conn;
  if (!c) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }
  const importers = new Set<string>();
  for (const [chunkIndex, batch] of chunk(targetFilePaths, DELETE_FILES_CHUNK_SIZE).entries()) {
    const listLiteral = `[${batch.map((p) => `'${escapeCypherString(p)}'`).join(', ')}]`;
    await withConnLock(async () => {
      let queryResult: lbug.QueryResult | lbug.QueryResult[] | undefined;
      try {
        // Collect into a chunk-local set so a failure on the second query
        // drops the whole chunk, as it did when there was one query.
        const found: string[] = [];
        for (const cypher of importerCyphers(`IN ${listLiteral}`)) {
          queryResult = await c.query(cypher);
          const result = Array.isArray(queryResult) ? queryResult[0] : queryResult;
          const rows = await result.getAll();
          for (const row of rows) {
            const v = (row as { importer?: unknown }).importer;
            if (typeof v === 'string' && v.length > 0) found.push(v);
          }
          await closeQueryResults(queryResult);
          queryResult = undefined;
        }
        for (const v of found) importers.add(v);
      } catch (err) {
        // Degrade-don't-fail, mirroring queryImporters — but LOUDLY
        // (tri-review 4669518496 P2-5): a dropped chunk means every importer
        // it would have surfaced keeps possibly-stale edges this run, and the
        // old bare `catch {}` left no trace of that anywhere. pino idiom:
        // `err` key — `error` serializes to `{}`.
        logger.warn(
          { err },
          `Incremental importer BFS: dropped chunk ${chunkIndex} (${batch.length} target path(s)) — ` +
            'importer expansion degrades for this run; affected importers may keep stale edges until the next full rebuild.',
        );
        options.onChunkFailure?.(chunkIndex, batch.length, err);
      } finally {
        if (queryResult) await closeQueryResults(queryResult);
      }
    });
  }
  // Cypher without ORDER BY is unordered — sort so downstream chunking and
  // logs are stable run-to-run (matches diffFileHashes' sorted outputs).
  return [...importers].sort();
};

/**
 * Drop every Community and Process node (and their MEMBER_OF /
 * STEP_IN_PROCESS edges via DETACH DELETE). Used at the start of an
 * incremental run so the communities and processes phases regenerate
 * them from scratch on the merged graph — required for the
 * "Leiden runs on the FULL graph" correctness invariant.
 */
export const deleteAllCommunitiesAndProcesses = async (): Promise<{
  nodesDeleted: number;
}> => {
  const c = conn;
  if (!c) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }
  // count + DETACH DELETE run inside the connection lock so they cannot execute
  // concurrently with the WAL-checkpoint driver's CHECKPOINT on the singleton
  // connection. This runs during incremental --pdg writeback while the driver is
  // live; mirrors the wrapped deleteAllInterprocTaintPaths / deleteAllCallSummaries.
  return withConnLock(async () => {
    let nodesDeleted = 0;
    for (const label of ['Community', 'Process']) {
      let countResult: lbug.QueryResult | lbug.QueryResult[] | undefined;
      try {
        countResult = await c.query(`MATCH (n:${label}) RETURN count(n) AS cnt`);
        const result = Array.isArray(countResult) ? countResult[0] : countResult;
        const rows = await result.getAll();
        const count = Number(rows[0]?.cnt ?? rows[0]?.[0] ?? 0);
        if (count > 0) {
          await closeQueryResults(await c.query(`MATCH (n:${label}) DETACH DELETE n`));
          nodesDeleted += count;
        }
      } catch {
        // Table may not exist yet on a freshly-initialized DB — fine.
      } finally {
        if (countResult) await closeQueryResults(countResult);
      }
    }
    return { nodesDeleted };
  });
};

/**
 * Shared mechanics for the delete-all-relationships-of-one-type family
 * ({@link deleteAllInterprocTaintPaths}, {@link deleteAllCallSummaries},
 * {@link deleteAllInjects}, {@link deleteSpringAutoConfigurationDeclarations}):
 * count the matching CodeRelation rows, then DELETE them (relationship-level —
 * these are edge types, not node labels, so endpoints are untouched).
 *
 * count + DELETE run as one critical section on the singleton connection so a
 * concurrent WAL-checkpoint cannot corrupt native state mid-delete (#pdg).
 *
 * @param relType       the CodeRelation `type` value to delete (e.g. 'INJECTS')
 * @param logTag        the `[tag]` prefix on the abort error message
 * @param duplicateNoun what the abort message says would be duplicated
 * @param exactReasons  optional reason allowlist for a shared relationship type
 */
const deleteAllRelationshipsOfType = async (
  relType: string,
  logTag: string,
  duplicateNoun: string,
  exactReasons?: readonly string[],
): Promise<{ edgesDeleted: number }> => {
  const reasonFilter =
    exactReasons === undefined || exactReasons.length === 0
      ? ''
      : ` AND (${exactReasons
          .map((reason) => `r.reason = '${escapeCypherString(reason)}'`)
          .join(' OR ')})`;
  return deleteRelationshipsWhere(
    `r.type = '${escapeCypherString(relType)}'${reasonFilter}`,
    relType,
    logTag,
    duplicateNoun,
  );
};

const deleteRelationshipsWhere = async (
  predicate: string,
  edgeDescription: string,
  logTag: string,
  duplicateNoun: string,
): Promise<{ edgesDeleted: number }> => {
  const c = conn;
  if (!c) throw new Error('LadybugDB not initialized. Call initLbug first.');
  return withConnLock(async () => {
    let edgesDeleted = 0;
    let countResult: lbug.QueryResult | lbug.QueryResult[] | undefined;
    try {
      countResult = await c.query(
        `MATCH ()-[r:CodeRelation]->() WHERE ${predicate} RETURN count(r) AS cnt`,
      );
      const result = Array.isArray(countResult) ? countResult[0] : countResult;
      const rows = await result.getAll();
      const count = Number(rows[0]?.cnt ?? rows[0]?.[0] ?? 0);
      if (count > 0) {
        await closeQueryResults(
          await c.query(`MATCH ()-[r:CodeRelation]->() WHERE ${predicate} DELETE r`),
        );
        edgesDeleted = count;
      }
    } catch (err) {
      // A missing table on a freshly-initialized DB is the benign, expected case
      // (the count query above is what throws) — stay silent. Any OTHER failure
      // (lock, disk, native error) would leave stale rows that the subsequent
      // re-extract then DUPLICATES (CodeRelation has no PK), so it must ABORT
      // the writeback (#2084 review P2-5): re-throw so the caller's crash-
      // recovery dirty flag forces a clean full rebuild on the next run, rather
      // than silently writing duplicate rows. The benign-vs-rethrow branch is
      // pure, extracted, and pinned by unit tests: `classifyDeleteAllError`
      // (lbug-config.ts, test/unit/lbug-delete-all-error.test.ts).
      const msg = err instanceof Error ? err.message : String(err);
      if (classifyDeleteAllError(err) === 'benign-missing-table') {
        if (countResult) await closeQueryResults(countResult);
        return { edgesDeleted };
      }
      if (countResult) await closeQueryResults(countResult);
      throw new Error(
        `[${logTag}] failed to clear existing ${edgeDescription} edges before incremental ` +
          `re-write (${msg}) — aborting to avoid ${duplicateNoun}; ` +
          `the next run will full-rebuild`,
      );
    }
    if (countResult) await closeQueryResults(countResult);
    return { edgesDeleted };
  });
};

/**
 * Drop every interprocedural `TAINT_PATH` relationship (#2084 M4 U6). Used at
 * the start of an incremental `--pdg` writeback so the `taintSummaries` phase
 * re-materialises them from scratch on the FULL recomputed graph.
 *
 * TAINT_PATH validity is a WHOLE-PROGRAM property (a flow A→C can be
 * invalidated by a change to an INTERMEDIATE function whose file is neither A
 * nor C). The endpoint-writability extract rule (`extractChangedSubgraph`)
 * cannot see that — an A→C edge between two unchanged files would be skipped
 * and a stale finding would survive. So, exactly like Community/Process, the
 * sound move is delete-all-then-rebuild: cheap because TAINT_PATH is sparse
 * (per-run capped), and the compute side already rebuilds every summary each
 * run. Relationship-level (TAINT_PATH is an edge type, not a node label), so a
 * plain DELETE on the typed CodeRelation rows — endpoints are untouched.
 */
export const deleteAllInterprocTaintPaths = async (): Promise<{ edgesDeleted: number }> =>
  deleteAllRelationshipsOfType(
    'TAINT_PATH',
    'taint-interproc',
    'duplicate cross-function findings',
  );

/**
 * Drop every `CALL_SUMMARY` relationship (PDG FU-C, U-C3). Used at the start of
 * an incremental `--pdg` writeback so the `callSummaries` phase re-materialises
 * them from scratch on the FULL recomputed graph.
 *
 * Mirrors {@link deleteAllInterprocTaintPaths}: CALL_SUMMARY is a self-loop edge
 * type (not a node label), so a plain DELETE on the typed CodeRelation rows
 * leaves endpoints untouched. `extractChangedSubgraph` re-includes ALL of them
 * from the fresh graph (`isGraphWideRelType`), so delete-all-then-rebuild keeps
 * an unchanged function's summary from being lost.
 */
export const deleteAllCallSummaries = async (): Promise<{ edgesDeleted: number }> =>
  deleteAllRelationshipsOfType('CALL_SUMMARY', 'call-summary', 'duplicate summaries');

/**
 * Drop every `INJECTS` relationship (DI collection injection, #2200). Used at
 * the start of an incremental writeback — UNCONDITIONALLY, unlike the
 * pdg-gated twins above, because the `di` phase runs on every persisting
 * analyze — so the phase re-materialises them from scratch on the FULL
 * recomputed graph.
 *
 * Mirrors {@link deleteAllInterprocTaintPaths}: INJECTS validity is a
 * whole-program property (a change to the interface, or a new/removed
 * implementer, on a THIRD file creates/invalidates edges between two
 * untouched files), so endpoint-writability extraction can't refresh them.
 * `extractChangedSubgraph` re-includes ALL of them from the fresh graph
 * (`isGraphWideRelType`), so delete-all-then-rebuild is the sound move.
 * Relationship-level (INJECTS is an edge type, not a node label), so a plain
 * DELETE on the typed CodeRelation rows — endpoints are untouched.
 */
export const deleteAllInjects = async (): Promise<{ edgesDeleted: number }> =>
  deleteAllRelationshipsOfType('INJECTS', 'di', 'duplicate INJECTS edges');

/**
 * Drop every Spring AOP `ADVISED_BY` relationship before incremental
 * writeback. Pointcut/annotation resolution is whole-program: adding a type in
 * a third file can shadow a wildcard annotation import or change a wildcard
 * execution match between two otherwise unchanged endpoint files.
 */
export const deleteAllAdvisedBy = async (): Promise<{ edgesDeleted: number }> =>
  deleteAllRelationshipsOfType('ADVISED_BY', 'spring-aop', 'duplicate ADVISED_BY edges');

/** Drop all synthetic Spring AOP evidence nodes before incremental writeback. */
export const deleteSpringAopEvidenceNodes = async (): Promise<{ nodesDeleted: number }> => {
  const c = conn;
  if (!c) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }
  return withConnLock(async () => {
    let countResult: lbug.QueryResult | lbug.QueryResult[] | undefined;
    const idPrefix = escapeCypherString(SPRING_AOP_EVIDENCE_ID_PREFIX);
    const predicate = `n.id STARTS WITH '${idPrefix}'`;
    try {
      countResult = await c.query(
        `MATCH (n:CodeElement) WHERE ${predicate} RETURN count(n) AS cnt`,
      );
      const result = Array.isArray(countResult) ? countResult[0] : countResult;
      const rows = await result.getAll();
      const count = Number(rows[0]?.cnt ?? rows[0]?.[0] ?? 0);
      if (count > 0) {
        await closeQueryResults(
          await c.query(`MATCH (n:CodeElement) WHERE ${predicate} DETACH DELETE n`),
        );
      }
      if (countResult) await closeQueryResults(countResult);
      return { nodesDeleted: count };
    } catch (err) {
      if (countResult) await closeQueryResults(countResult);
      if (classifyDeleteAllError(err) === 'benign-missing-table') {
        return { nodesDeleted: 0 };
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(
        '[spring-aop] failed to clear synthetic evidence before incremental re-write ' +
          `(${message}) — aborting to avoid stale advice metadata; the next run will full-rebuild`,
      );
    }
  });
};

/**
 * Drop EVERY `Destination` node before an incremental writeback, so the async
 * messaging overlay is rebuilt whole from the fresh graph.
 *
 * Delete-all rather than delete-by-file, because the file-keyed rule cannot
 * express this layer in either direction. A RESOLVED destination stores no
 * `filePath` — that is what stops `deleteNodesForFiles` cutting a node shared
 * by files outside the write set — which also means it is never deleted when it
 * SHOULD be, so a destination whose last referrer stopped naming it survived as
 * an edgeless orphan that still carried `address`, the cross-repository join
 * key, accumulating on every run. The mirror defect was worse: without a
 * matching graph-wide re-include, a newly added file publishing to a NEW topic
 * wrote neither the destination nor the publisher's edge, silently and with a
 * zero exit.
 *
 * The `springDestinations` phase runs on every persisting analyze and recomputes
 * the full set from the whole file list, so delete-then-re-include is complete.
 * `extractChangedSubgraph` treats `Destination` as graph-wide to supply the
 * other half; the two must be changed together. DETACH DELETE also takes the
 * `CONSUMES_FROM` / `PUBLISHES_TO` edges, which the re-include restores because
 * every one of them has the destination as an endpoint.
 */
export const deleteAllDestinations = async (): Promise<{ nodesDeleted: number }> => {
  const c = conn;
  if (!c) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }
  return withConnLock(async () => {
    let countResult: lbug.QueryResult | lbug.QueryResult[] | undefined;
    try {
      countResult = await c.query('MATCH (n:Destination) RETURN count(n) AS cnt');
      const result = Array.isArray(countResult) ? countResult[0] : countResult;
      const rows = await result.getAll();
      const count = Number(rows[0]?.cnt ?? rows[0]?.[0] ?? 0);
      if (count > 0) {
        await closeQueryResults(await c.query('MATCH (n:Destination) DETACH DELETE n'));
      }
      if (countResult) await closeQueryResults(countResult);
      return { nodesDeleted: count };
    } catch (err) {
      if (countResult) await closeQueryResults(countResult);
      if (classifyDeleteAllError(err) === 'benign-missing-table') {
        return { nodesDeleted: 0 };
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(
        '[spring-destinations] failed to clear the messaging overlay before incremental ' +
          `re-write (${message}) — aborting rather than leaving duplicate or orphaned ` +
          'destinations; the next run will full-rebuild',
      );
    }
  });
};

/**
 * Drop Spring-owned auto-configuration `DECLARES` relationships before
 * incremental writeback. `DECLARES` is generic, so exact reason filtering is
 * required: other metadata systems must retain their own declarations.
 */
export const deleteSpringAutoConfigurationDeclarations = async (): Promise<{
  edgesDeleted: number;
}> =>
  deleteAllRelationshipsOfType(
    'DECLARES',
    'spring-auto-configuration',
    'duplicate auto-configuration declarations',
    SPRING_AUTO_CONFIGURATION_REASONS,
  );

type RouteConsumerCount = { id: string; count: number };

async function updateRouteConsumerCountBatch(batch: readonly RouteConsumerCount[]): Promise<void> {
  const [updated] = await executePrepared(
    'UNWIND range(1, size($ids)) AS i WITH $ids[i] AS id, $counts[i] AS value ' +
      'MATCH (r:Route {id: id}) SET r.unverifiedConsumers = value RETURN count(r) AS n',
    { ids: batch.map((row) => row.id), counts: batch.map((row) => row.count) },
  );
  if (Number(updated?.n) !== batch.length) {
    throw new Error('A stored Route disappeared while updating its consumer count');
  }
}

/** A route count can change while all the other rows owned by its file stay current. */
export async function updateRouteConsumerCounts(
  changes: readonly RouteConsumerCount[],
): Promise<void> {
  let completed = Promise.resolve();
  for (const batch of chunk(changes, LBUG_QUERY_BATCH_SIZE)) {
    completed = completed.then(() => updateRouteConsumerCountBatch(batch));
  }
  await completed;
}

/** These edge sets are always recomputed together. Scan CodeRelation once. */
export const deleteGlobalResolutionEdges = () =>
  deleteRelationshipsWhere(
    `r.type IN ['INJECTS', 'ADVISED_BY', 'FETCHES'] OR (r.type = 'CALLS' AND r.reason = '${GLOBAL_NAME_FALLBACK_REASON}')`,
    'global resolution',
    'incremental',
    'duplicate resolution edges',
  );

/**
 * Drop synthetic source-unavailable auto-configuration Class nodes before
 * incremental writeback. The fresh full graph re-emits every still-needed
 * synthetic node; deleting first also removes placeholders that became stale
 * when a real source class appeared.
 */
export const deleteSpringAutoConfigurationSyntheticClasses = async (): Promise<{
  nodesDeleted: number;
}> => {
  const c = conn;
  if (!c) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }
  return withConnLock(async () => {
    let countResult: lbug.QueryResult | lbug.QueryResult[] | undefined;
    const idPrefix = escapeCypherString(SPRING_AUTO_CONFIGURATION_SYNTHETIC_ID_PREFIX);
    const predicate = `n.id STARTS WITH '${idPrefix}'`;
    try {
      countResult = await c.query(`MATCH (n:Class) WHERE ${predicate} RETURN count(n) AS cnt`);
      const result = Array.isArray(countResult) ? countResult[0] : countResult;
      const rows = await result.getAll();
      const count = Number(rows[0]?.cnt ?? rows[0]?.[0] ?? 0);
      if (count > 0) {
        await closeQueryResults(
          await c.query(`MATCH (n:Class) WHERE ${predicate} DETACH DELETE n`),
        );
      }
      if (countResult) await closeQueryResults(countResult);
      return { nodesDeleted: count };
    } catch (err) {
      if (countResult) await closeQueryResults(countResult);
      if (classifyDeleteAllError(err) === 'benign-missing-table') {
        return { nodesDeleted: 0 };
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(
        '[spring-auto-configuration] failed to clear synthetic Class nodes before ' +
          `incremental re-write (${message}) — aborting to avoid stale placeholders; ` +
          'the next run will full-rebuild',
      );
    }
  });
};

// ============================================================================
// Full-Text Search (FTS) Functions
// ============================================================================

/**
 * Load the FTS extension on the supplied connection (or the singleton
 * writable connection when none is given).
 *
 * Delegates to the shared `ExtensionManager` so install policy (auto /
 * load-only / never), out-of-process bounded INSTALL, and capability
 * caching are owned in one place. The module-level `ftsLoaded` flag is
 * kept purely as a per-call short-circuit on the singleton writable
 * connection so repeated callers (e.g. createFTSIndex) avoid an extra
 * `LOAD` round-trip per invocation. Pool adapter callers pass
 * `{ policy: 'load-only' }` so query paths never block on a network install.
 */
export const loadFTSExtension = async (
  targetConn?: lbug.Connection,
  opts: ExtensionEnsureOptions = {},
): Promise<boolean> => {
  const useModuleState = targetConn === undefined;
  if (useModuleState && ftsLoaded) return true;

  const c: lbug.Connection | null = targetConn ?? conn;
  if (!c) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }

  const loaded = await extensionManager.ensure((sql) => queryAndDrain(c, sql), 'fts', 'FTS', opts);
  if (loaded && useModuleState) ftsLoaded = true;
  return loaded;
};

/**
 * Load the VECTOR extension on the supplied connection (or the singleton
 * writable connection when none is given). Returns false when VECTOR is
 * unavailable so semantic search can fall back to exact scan.
 */
export const loadVectorExtension = async (
  targetConn?: lbug.Connection,
  opts: ExtensionEnsureOptions = {},
): Promise<boolean> => {
  const useModuleState = targetConn === undefined;
  if (useModuleState && vectorExtensionLoaded) return true;
  // No platform gate. Windows was hard-refused here for years on the strength
  // of an early-era report that in-process INSTALL VECTOR could SIGSEGV
  // (#1365) — but the extension server ships win_amd64 VECTOR artifacts for
  // every 0.18.x extension version (probed live: v0.18.0 and v0.18.1 both
  // serve a real PE32+ DLL; the pinned 0.18.2 core resolves its extension
  // directory to 0.18.1, strace-verified), and INSTALL now runs in a spawned
  // child process (installDuckDbExtensionOutOfProcess), so even a crashing
  // installer kills only the child and degrades to `false` here. LOAD of a
  // present extension file is an ordinary in-process load whose failures
  // surface as catchable errors, exactly like FTS.

  const c: lbug.Connection | null = targetConn ?? conn;
  if (!c) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }

  const loaded = await extensionManager.ensure(
    (sql) => queryAndDrain(c, sql),
    'VECTOR',
    'VECTOR',
    opts,
  );
  if (loaded && useModuleState) vectorExtensionLoaded = true;
  return loaded;
};
/**
 * Default stemmer for FTS indexes. Single source so the analyze path
 * (`getSearchFTSStemmer`) and `createFTSIndex` defaults can never silently
 * diverge.
 */
export const DEFAULT_FTS_STEMMER = 'porter';

/**
 * Create a full-text search index on a table
 * @param tableName - The node table name (e.g., 'File', 'CodeSymbol')
 * @param indexName - Name for the FTS index
 * @param properties - List of properties to index (e.g., ['name', 'code'])
 * @param stemmer - Stemming algorithm (default: 'porter')
 */
export const createFTSIndex = async (
  tableName: string,
  indexName: string,
  properties: string[],
  stemmer: string = DEFAULT_FTS_STEMMER,
): Promise<void> => {
  const c = conn;
  if (!c) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }

  const key = ftsIndexKey(tableName, indexName);
  if (ensuredFTSIndexes.has(key)) return;

  if (!(await loadFTSExtension())) {
    throw new Error(
      `FTS extension unavailable - cannot create FTS index ${tableName}.${indexName}. ` +
        'Run `gitnexus doctor` and ensure the LadybugDB FTS extension is installed and loadable on this machine.',
    );
  }

  const propList = properties.map((p) => `'${p}'`).join(', ');
  const query = `CALL CREATE_FTS_INDEX('${tableName}', '${indexName}', [${propList}], stemmer := '${stemmer}')`;

  try {
    await withConnLock(() =>
      withSingleExecutionThread(c, async () => drainQueryResult(await c.query(query))),
    );
    ensuredFTSIndexes.add(key);
  } catch (e: any) {
    if (e.message?.includes('already exists')) {
      ensuredFTSIndexes.add(key);
      return;
    }
    throw e;
  }
};

/**
 * Create the HNSW vector index on the CodeEmbedding table.
 *
 * MUST run via `conn.query()` (here through `queryAndDrain`), NOT through the
 * prepared `executeQuery`/`conn.prepare()` path: `CALL CREATE_VECTOR_INDEX(...)`
 * compiles to multiple statements, which LadybugDB cannot prepare — it fails
 * with "Connection Exception: We do not support prepare multiple statements."
 * Routing index creation through `executeQuery` (prepared) is exactly what
 * broke vector-index creation during `analyze` (#2114; the singleton
 * `executeQuery` was switched to the prepared path in #1655 while FTS index
 * creation kept using `conn.query()`, which is why FTS survived and VECTOR did
 * not). Mirrors `createFTSIndex` above.
 *
 * Returns `true` on success (or when the index already exists — idempotent so
 * incremental re-runs don't spuriously downgrade to exact scan), `false` when
 * the VECTOR extension is unavailable or the connection is read-only. Any other
 * failure propagates so the caller can log it.
 */
export const createVectorIndex = async (): Promise<boolean> => {
  if (!conn) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }
  // Already built on this connection — skip the round-trip (mirrors createFTSIndex).
  if (vectorIndexEnsured) return true;
  if (!(await loadVectorExtension())) {
    return false;
  }
  try {
    await queryAndDrain(conn, CREATE_VECTOR_INDEX_QUERY);
    vectorIndexEnsured = true;
    return true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // Idempotent: a prior analyze already built the HNSW index.
    if (msg.includes('already exists')) {
      vectorIndexEnsured = true;
      return true;
    }
    // Read-only DB (e.g. the MCP query pool): writable analyze owns creation.
    if (isReadOnlyDbError(e)) return false;
    throw e;
  }
};

/**
 * One row of `CALL SHOW_INDEXES()`.
 *
 * Kept EXPORTED although nothing outside this module names it (#2841 review
 * §5.H): it is the element type of {@link readIndexCatalogRows}' and
 * {@link IndexCatalogSnapshot}'s public signatures, and `declaration: true`
 * requires every type reachable from an exported signature to be exported too.
 *
 * LADYBUGDB-CONTRACT: on @ladybugdb/core 0.18.x rows arrive as NAMED records —
 * `table_name`, `index_name`, `index_type`, `property_names`,
 * `extension_loaded`, `index_definition` — and the readers below key on those
 * names plus the literal `'FTS'` / `'HASH'` index-type spellings. Probe-recorded
 * on 0.18.3: `rows[0][0] === undefined`, so the positional fallbacks (`row?.[0]`
 * &c.) the accessors below carry are DEAD on this version. They are deliberately
 * kept rather than deleted (#2841 review §5.H): they cost nothing, and removing
 * the hedge would turn a future return to the unnamed-tuple form older builds
 * used into a silently fail-OPEN read for the VECTOR gate,
 * `ftsIndexPresenceInCatalog` and the `dropSearchFTSIndexes` sweep — the #2841
 * failure class this file exists to close. (`ensureFtsRowDmlSafe` is the one
 * exception: it treats an unreadable type as "might be FTS" and gates, so it
 * fails CLOSED on the tuple form — see its §6.A note. Losing the fallback would
 * cost it precision, not safety.) When bumping LadybugDB, re-validate — `git
 * grep "LADYBUGDB-CONTRACT"` enumerates every version-coupled spot, and the
 * column/position coupling itself is reachable ONLY through the three accessors
 * below, so that enumeration is true by construction rather than by discipline.
 */
export type IndexCatalogRow = Record<string, unknown>;

/**
 * The three field reads every index-catalog consumer needs, each hedging the
 * named-record form against the positional one exactly once.
 *
 * They exist because the hedge used to be inlined at five call sites across two
 * modules (#2841 review), one of which — the `dropSearchFTSIndexes` sweep in
 * `core/search/fts-indexes.ts` — carried no LADYBUGDB-CONTRACT marker at all, so
 * the doc above claimed a grep that could not find it. Exported for that module;
 * everything version-coupled about the row shape now lives in this one block.
 */
export const indexRowTable = (row: IndexCatalogRow | undefined): unknown =>
  row?.table_name ?? row?.[0];
export const indexRowName = (row: IndexCatalogRow | undefined): unknown =>
  row?.index_name ?? row?.[1];
export const indexRowType = (row: IndexCatalogRow | undefined): unknown =>
  row?.index_type ?? row?.[2];

/**
 * Read the index catalog on the writable connection, or `undefined` when it
 * cannot be read.
 *
 * `SHOW_INDEXES` is readable WITHOUT any extension loaded and reports
 * `extension_loaded` per index, so the extension-gated-DML checks below settle
 * the common "this DB carries no such index" case with one local read and no
 * error-string sniffing. It runs through the unprepared `conn.query()` path
 * like every other `CALL` procedure here (#2114).
 *
 * `undefined` means "could not prove anything" and every caller must treat it
 * as fail-closed (assume an index may be present), never as "no indexes". All
 * three readers below honour that, `ftsIndexExistsInCatalog` included since
 * #2841 review H3. To hand ONE read to several gates, use
 * {@link readIndexCatalogSnapshot} — passing this `undefined` on cannot be
 * distinguished from passing nothing at all.
 */
export const readIndexCatalogRows = async (): Promise<IndexCatalogRow[] | undefined> => {
  const targetConn = conn;
  if (!targetConn) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }
  try {
    return (await withConnLock(async () =>
      readQueryRows(await targetConn.query('CALL SHOW_INDEXES() RETURN *')),
    )) as IndexCatalogRow[];
  } catch (err) {
    logger.warn(
      { err },
      'Could not read the LadybugDB index catalog (CALL SHOW_INDEXES()); ' +
        'extension-gated DML checks must assume an index may be present.',
    );
    return undefined;
  }
};

/**
 * The failed half of an {@link IndexCatalogSnapshot}: the caller DID read the
 * catalog and could not prove anything.
 *
 * It exists because `undefined` was overloaded (#2841 review §5.A). The gates
 * below took `indexRows?: IndexCatalogRow[]`, so "my read failed" and "I passed
 * you nothing" were the SAME value, and each gate's `?? (await
 * readIndexCatalogRows())` silently re-read the catalog — turning the one shared
 * read the call site documents into three round-trips and three identical
 * warnings on the failure path, with the two gates free to decide from DIFFERENT
 * snapshots. A distinct sentinel makes "read, unreadable" a value the parameter
 * can carry, so a supplied snapshot is never re-read.
 */
export const INDEX_CATALOG_UNREADABLE: unique symbol = Symbol('gitnexus:index-catalog-unreadable');

/**
 * One `CALL SHOW_INDEXES()` read in a form that survives being handed from one
 * gate to the next: the rows, or {@link INDEX_CATALOG_UNREADABLE} when the read
 * failed.
 */
export type IndexCatalogSnapshot = IndexCatalogRow[] | typeof INDEX_CATALOG_UNREADABLE;

/**
 * {@link readIndexCatalogRows} in snapshot form — what callers should read once
 * and pass to EVERY extension-gated-DML gate in a run, so the "one shared
 * `SHOW_INDEXES` read" invariant holds on the failure branch too (#2841 review
 * §5.A). The `IndexCatalogRow[] | undefined` spelling stays available for
 * callers that only want the rows.
 */
export const readIndexCatalogSnapshot = async (): Promise<IndexCatalogSnapshot> =>
  (await readIndexCatalogRows()) ?? INDEX_CATALOG_UNREADABLE;

/**
 * Resolve a gate's optional `indexRows` argument into the rows it must judge,
 * reading the catalog AT MOST ONCE and ONLY when the caller supplied nothing.
 *
 * The `??` is meaningful again (#2841 review §5.A): `undefined` in can now only
 * mean "no snapshot supplied", because a caller whose own read failed passes
 * {@link INDEX_CATALOG_UNREADABLE}, which is truthy and short-circuits it.
 * `undefined` OUT keeps its documented meaning — "could not prove anything",
 * which every caller of {@link readIndexCatalogRows} treats as fail-closed.
 *
 * Exported for the `dropSearchFTSIndexes` sweep in `core/search/fts-indexes.ts`,
 * which takes the same optional-snapshot parameter and must resolve it by the
 * same rules — including the "a supplied snapshot is never re-read" half.
 */
export const resolveGateRows = async (
  indexRows: IndexCatalogSnapshot | undefined,
): Promise<IndexCatalogRow[] | undefined> => {
  const snapshot = indexRows ?? (await readIndexCatalogSnapshot());
  return snapshot === INDEX_CATALOG_UNREADABLE ? undefined : snapshot;
};

/**
 * Make DML against {@link EMBEDDING_TABLE_NAME} legal on the writable
 * connection when it can be, and report whether it is.
 *
 * LadybugDB refuses EVERY mutation of a table carrying an HNSW index while
 * the VECTOR extension is not loaded on that connection: `DELETE` fails with
 * "Trying to delete from an index on table CodeEmbedding but its extension is
 * not loaded", `CREATE` with the matching "insert into an index" variant,
 * `DROP TABLE` is refused while the index references it, and `SET` — even on
 * a NON-indexed property — segfaults the process outright. Probed against
 * @ladybugdb/core 0.18.2 (the lockfile-pinned version) and 0.18.0 — every
 * result identical on both (#2623).
 *
 * Dropping the index is NOT an available recovery: `CALL DROP_VECTOR_INDEX`
 * is itself a VECTOR-extension function and resolves to "Catalog exception:
 * function DROP_VECTOR_INDEX is not defined" in exactly the state it would
 * need to rescue. Loading the extension is the only in-place repair, which is
 * why this returns a verdict instead of attempting a fixup.
 *
 * `true` = embedding-row DML is safe: either VECTOR is now loaded, or the
 * table carries no index to trip over. `false` = genuinely blocked (index
 * present, extension unloadable); the analyze orchestrator answers that by
 * escalating to the wipe-and-rebuild write plan instead of failing
 * mid-writeback.
 *
 * Cheap by construction: one {@link readIndexCatalogRows} read settles the
 * common "this repo never built an embedding index" case without touching the
 * extension machinery at all, so a VECTOR-less machine is not charged a bounded
 * INSTALL attempt on every incremental analyze. (That read's own mechanics and
 * fail-closed contract are documented there, not re-explained here — #2841
 * review §5.H.)
 *
 * @param indexRows An {@link IndexCatalogSnapshot} the caller already read, so
 * one `SHOW_INDEXES` read can settle every gate in a run. FRESHNESS CONTRACT:
 * the snapshot must have been taken on THIS connection with nothing in between
 * that creates or drops an index — the gate's verdict is only as current as the
 * rows it is handed. Pass {@link INDEX_CATALOG_UNREADABLE} (what
 * {@link readIndexCatalogSnapshot} returns) when your own read failed; that
 * fails closed here WITHOUT a second read. Omit the argument entirely to have
 * the gate read the catalog itself.
 */
export const ensureEmbeddingRowDmlSafe = async (
  indexRows?: IndexCatalogSnapshot,
): Promise<boolean> => {
  // Unconditional precondition (#2841 review §5.B). This check used to run on
  // every call; adding `indexRows` moved it inside `readIndexCatalogRows`, where
  // a caller-supplied snapshot skips it — so a closed DB could be answered
  // `true` where it previously threw. The verdict is only meaningful for the
  // live writable connection, so assert that before looking at the argument.
  if (!conn) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }
  // Catalog FIRST. The overwhelmingly common case on a repo that never enabled
  // embeddings is "no index at all", and that is provable with one local read
  // — no extension needed. Loading first would make every incremental analyze
  // on a VECTOR-less machine pay a bounded out-of-process INSTALL attempt (the
  // `auto` policy) plus an "extension unavailable" warning, for a repo that
  // can never hit this hazard.
  const rows = await resolveGateRows(indexRows);
  // Any non-HASH index on the embedding table gates DML. Keyed on index TYPE,
  // not name, so an index built under a different name still counts; the
  // implicit primary-key HASH index is engine-internal and never gates.
  const indexGatesDml =
    rows === undefined ||
    rows.some((row) => {
      if (indexRowTable(row) !== EMBEDDING_TABLE_NAME) return false;
      return indexRowType(row) !== 'HASH';
    });
  if (!indexGatesDml) return true;
  return await loadVectorExtension(undefined, { policy: resolveAnalyzeInstallPolicy() });
};

/**
 * The FTS twin of {@link ensureEmbeddingRowDmlSafe} (#2841).
 *
 * LadybugDB refuses DML against a table carrying an FTS index while the FTS
 * extension is not loaded on that connection, and it refuses it at BIND time —
 * probed against @ladybugdb/core 0.18.3, a DETACH DELETE matching ZERO rows
 * fails just as hard as one matching thousands ("Binder exception: Trying to
 * delete from an index on table File but its extension is not loaded"). Every
 * table in `FTS_INDEXES` is therefore immutable until the extension loads, and
 * there is no narrower escape: `CALL DROP_FTS_INDEX` is itself an
 * FTS-extension function ("Catalog exception: function DROP_FTS_INDEX is not
 * defined" in exactly the state that would need rescuing), and LadybugDB has
 * no SQL `DROP INDEX` at all (both spellings are Parser exceptions). Rebuilding
 * the DB file is the only way to clear the indexes without the extension.
 *
 * `true` = FTS-indexed-table DML is safe: either FTS is now loaded, or the DB
 * carries no FTS index to trip over. `false` = genuinely blocked; the analyze
 * orchestrator answers that by escalating to the wipe-and-rebuild write plan
 * instead of dying mid-writeback with an engine error that never says "FTS".
 *
 * Catalog-first for the same reason as the VECTOR twin: a repo whose index
 * never carried FTS must not pay a bounded INSTALL attempt on every
 * incremental analyze. Keyed on index TYPE, so an index left over from an
 * older `FTS_INDEXES` (different name/table set) still counts.
 *
 * @param indexRows Same contract as {@link ensureEmbeddingRowDmlSafe}'s: an
 * {@link IndexCatalogSnapshot} read on THIS connection with no index created or
 * dropped since, so both gates decide from the SAME snapshot and the catalog is
 * read once per run. {@link INDEX_CATALOG_UNREADABLE} fails closed here without
 * a second read; omitting the argument makes the gate read for itself.
 */
export const ensureFtsRowDmlSafe = async (
  indexRows?: IndexCatalogSnapshot,
  options: { skipFts?: boolean } = {},
): Promise<boolean> => {
  // Unconditional precondition, same regression as the VECTOR twin's (#2841
  // review §5.B): a caller-supplied snapshot must not let a closed DB be
  // answered `true`.
  if (!conn) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }
  const rows = await resolveGateRows(indexRows);
  // LADYBUGDB-CONTRACT: the `'FTS'` index_type spelling — see {@link IndexCatalogRow}.
  //
  // Polarity (#2841 review §6.A): a row whose type cannot be read gates DML.
  // A bare `=== 'FTS'` answers `undefined === 'FTS'` → false → *no gate*, i.e.
  // it falls OPEN in the one gate whose only job is preventing an unsafe write,
  // while the VECTOR twin above falls CLOSED for the same input. Deliberately
  // NOT expressed as the twin's `!== 'HASH'`: that predicate is safe there only
  // because it is scoped to `EMBEDDING_TABLE_NAME` first, whereas this gate is
  // table-agnostic, so `!== 'HASH'` would let the HNSW vector index gate FTS
  // DML and charge every embeddings-enabled repo an FTS load it does not need.
  const indexGatesDml =
    rows === undefined ||
    rows.some((row) => {
      const indexType = indexRowType(row);
      // Unreadable shape ⇒ "might be FTS" ⇒ gate. Only a positively-identified
      // non-FTS index is waved through.
      return indexType === undefined || indexType === 'FTS';
    });
  if (!indexGatesDml) return true;
  // Existing/unknown native indexes still gate writes. Rebuild into a fresh
  // database rather than loading FTS or issuing unsafe DML when opted out.
  if (options.skipFts) return false;
  return await loadFTSExtension(undefined, { policy: resolveAnalyzeInstallPolicy() });
};

export type FtsQueryFailureClass = 'missing-index' | 'missing-table' | 'other';

/**
 * Classify a `QUERY_FTS_INDEX` failure so a genuinely-missing index (normal —
 * this table's FTS index hasn't been built yet) is distinguished from a real
 * query-time error that would otherwise look identical (#2767), and from the
 * table itself being missing (schema drift / a corrupted or partial DB — a
 * much more serious condition than an unbuilt index).
 *
 * tri-review Residual-1: this used to be a second, independently-maintained
 * classifier living in `core/search/bm25-index.ts` (re-exported from there
 * for backward compatibility), duplicating this function's job for the
 * IDENTICAL `QUERY_FTS_INDEX` cypher call. `queryFTS` below now uses this
 * same classifier for its own catch instead of a bare, unanchored
 * `.includes('does not exist')` check that could not tell "index missing"
 * from "table missing" apart, and silently swallowed both alike.
 *
 * Three real message shapes were confirmed empirically against a live
 * `CALL QUERY_FTS_INDEX(...)`:
 * `"Prepare failed: Binder exception: Table <T> doesn't have an index with
 * name <name>."` — the table exists, only its FTS index is missing (normal,
 * benign — `missing-index`) — `"Prepare failed: Binder exception: Table <T>
 * does not exist."` — the TABLE ITSELF is missing (`missing-table`) — and a
 * `Catalog exception: function QUERY_FTS_INDEX is not defined...` when the
 * FTS extension isn't loaded at all (`other`; mirrors the confirmed
 * `DROP_FTS_INDEX` shape in {@link isBenignDropFtsIndexError}'s doc comment).
 *
 * Anchored to the exception class (after stripping the optional "Prepare
 * failed: " wrapper LadybugDB adds for statement-preparation failures),
 * mirroring `isBenignDropFtsIndexError`'s START-of-message anchor: a bare
 * substring search would misclassify a genuine, differently-classed error
 * (e.g. a `Runtime exception` from the FTS parser that echoes the user's
 * own search text back into its message) as benign whenever that echoed
 * text happened to contain "does not exist" — silently dropping a real
 * error, the exact #2767 failure mode this function exists to prevent.
 */
export const classifyFtsQueryError = (message: string): FtsQueryFailureClass => {
  const PREPARE_FAILED_PREFIX = 'Prepare failed: ';
  const body = message.startsWith(PREPARE_FAILED_PREFIX)
    ? message.slice(PREPARE_FAILED_PREFIX.length)
    : message;
  if (!body.startsWith('Binder exception:') && !body.startsWith('Catalog exception:')) {
    return 'other';
  }
  if (body.includes("doesn't have an index")) return 'missing-index';
  if (body.includes('does not exist')) return 'missing-table';
  return 'other';
};

/**
 * Build the `QUERY_FTS_INDEX` statement shared by BOTH FTS read paths —
 * `queryFTS` below and `queryFTSViaExecutor` in `core/search/bm25-index.ts`
 * (the MCP connection-pool path). The two ran byte-identical cypher from two
 * places, so every change had to be applied twice in lockstep — the `, node.id`
 * ORDER BY tiebreak for #2787 being the latest. Lives beside
 * {@link classifyFtsQueryError}, which was already shared for exactly this call.
 */
/**
 * DETAIL SYMBOLS DO NOT COMPETE IN TEXT SEARCH.
 *
 * `Property.isDetail` marks the keys of an anonymous literal returned from a
 * function (R3-4): real symbols, worth walking and worth an impact analysis,
 * but not concepts a text search should surface on their own. Their names are
 * ordinary words (`message`, `value`, `timestamp`) and there are many of them,
 * so without this they consume the FTS call's own LIMIT and push out the
 * CALLABLES named after the same concept — measured, `query('message')` went
 * from two processes to none on the mini-repo fixture.
 *
 * Filtered HERE rather than after the call, because that is the only place it
 * works: rows crowded out by the LIMIT never reach the caller, so no amount of
 * re-ranking downstream can recover them. (Tried, and it recovered nothing.)
 *
 * Property-only, since no other table has the column, and `IS NULL`-tolerant so
 * an index written before this column existed still answers.
 */
const FTS_DETAIL_FILTER = `
    WITH node, score
    WHERE node.isDetail IS NULL OR node.isDetail = false`;

export const buildFtsQueryCypher = (
  tableName: string,
  indexName: string,
  limit: number,
  conjunctive: boolean = false,
): string => `
    CALL QUERY_FTS_INDEX('${tableName}', '${indexName}', $query, conjunctive := ${conjunctive})${
      tableName === 'Property' ? FTS_DETAIL_FILTER : ''
    }
    RETURN node, score
    ORDER BY score DESC, node.id
    LIMIT ${limit}
  `;

/**
 * Query a full-text search index
 * @param tableName - The node table name
 * @param indexName - FTS index name
 * @param query - Search query string
 * @param limit - Maximum results
 * @param conjunctive - If true, all terms must match (AND); if false, any term matches (OR)
 * @param missingIndex - Preserve the empty-result default, or propagate missing indexes for diagnostics
 * @returns Array of { node properties, score }
 */
export const queryFTS = async (
  tableName: string,
  indexName: string,
  query: string,
  limit: number = 20,
  conjunctive: boolean = false,
  missingIndex: 'empty' | 'throw' = 'empty',
): Promise<
  Array<{ nodeId: string; name: string; filePath: string; score: number; [key: string]: any }>
> => {
  if (!conn) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }

  const cypher = buildFtsQueryCypher(tableName, indexName, limit, conjunctive);

  try {
    const rows = await executePrepared(cypher, { query });

    return rows.map((row: any) => {
      const node = row.node || row[0] || {};
      const score = row.score ?? row[1] ?? 0;
      return {
        nodeId: node.nodeId || node.id || '',
        name: node.name || '',
        filePath: node.filePath || '',
        score: typeof score === 'number' ? score : parseFloat(score) || 0,
        ...node,
      };
    });
  } catch (e: any) {
    // Return empty only for a genuinely-missing index — the ordinary,
    // expected case. A missing TABLE (schema drift) or any other real error
    // rethrows instead of being silently swallowed (tri-review Residual-1 /
    // NEW-6 — this used to be a bare `.includes('does not exist')` check
    // that could not tell the two apart).
    const message = e instanceof Error ? e.message : String(e);
    if (missingIndex === 'empty' && classifyFtsQueryError(message) === 'missing-index') {
      return [];
    }
    throw e;
  }
};

/**
 * True for the two benign "nothing to drop" `DROP_FTS_INDEX` failures —
 * both catalog/binder exceptions, LadybugDB's classes for "this name isn't
 * bound to anything right now" (probe-verified end-to-end through
 * `dropFTSIndex`'s real `conn.query()` path against @ladybugdb/core
 * 0.18.x): the named index was never created (`Binder exception: Table <T>
 * doesn't have an index with name <name>.`), or the FTS extension/function
 * isn't registered at all (`Catalog exception: function DROP_FTS_INDEX is
 * not defined...`). A real engine failure — e.g. the `Runtime exception:
 * FTS index '<name>' is inconsistent: ...` class from #2589 — is a
 * DIFFERENT exception class (an execution-time failure, not a catalog/bind
 * lookup miss), so this returns false for it. Anchored to the START of the
 * message (not a bare substring search): every probed LadybugDB error leads
 * with its exception class, and anchoring means a future message that merely
 * mentions "Binder exception" or "Catalog exception" further in the body
 * of an otherwise-genuine failure can't be misclassified as benign. Pure
 * string logic so it is unit-testable without a native LadybugDB connection.
 */
export const isBenignDropFtsIndexError = (message: string): boolean =>
  message.startsWith('Binder exception:') || message.startsWith('Catalog exception:');

/**
 * The half of {@link isBenignDropFtsIndexError}'s catalog case that means "the
 * FTS extension is not loaded", as opposed to "this index does not exist".
 * Benign only when there is genuinely nothing to drop — see `dropFTSIndex`.
 */
const DROP_FTS_INDEX_UNDEFINED_SIGNATURE = 'function DROP_FTS_INDEX is not defined';

/**
 * What the catalog can say about one index's liveness. Three-valued on purpose:
 * "the catalog proves it is there" and "the catalog could not be read" both
 * BLOCK (fail-closed), but they are not the same fact, and the caller reports
 * them differently (#2841 cleanup review).
 */
type FtsIndexPresence = 'present' | 'absent' | 'unverifiable';

/**
 * Whether `indexName` is currently present on `tableName` in the catalog.
 *
 * `unverifiable` ⇒ "an index may be present" (#2841 review H3), and the caller
 * must treat it exactly as it treats `present`. This used to answer a bare
 * `false` there — reporting an unprovable catalog as "index absent", the one
 * meaning {@link readIndexCatalogRows} explicitly forbids — which made
 * `dropFTSIndex` swallow the very error this guard exists to raise and handed
 * the caller a drop that never happened, reproducing the silent #2841 crash one
 * DML statement later. The asymmetric cost settles it: a false positive raises a
 * loud, FTS-naming, remedy-carrying error on a run that had already lost its
 * catalog; a false negative resumes a writeback that cannot succeed.
 */
const ftsIndexPresenceInCatalog = async (
  tableName: string,
  indexName: string,
): Promise<FtsIndexPresence> => {
  const rows = await readIndexCatalogRows();
  if (rows === undefined) return 'unverifiable';
  return rows.some((row) => indexRowTable(row) === tableName && indexRowName(row) === indexName)
    ? 'present'
    : 'absent';
};

/**
 * Drop an FTS index. Tolerates only {@link isBenignDropFtsIndexError} —
 * anything else rethrows instead of being silently masked, which previously
 * let a corrupted index persist across analyze runs undetected.
 *
 * One benign class is conditional (#2841): `Catalog exception: function
 * DROP_FTS_INDEX is not defined` says the FTS extension is not loaded, which
 * is "nothing to drop" only when the named index does not exist. When it DOES
 * exist, swallowing that error reports a drop that never happened, and the
 * next insert/delete against that table dies at bind time with an engine
 * message that never mentions FTS — the #2841 crash. So the liveness question
 * is settled with a catalog read on the ERROR path only (the healthy path
 * still costs nothing) and a live-but-undroppable index is raised loudly,
 * naming FTS and both remedies — the load-side one CLASSIFIED, never
 * hand-rolled (#2841 review §5.G).
 *
 * A catalog that cannot be read blocks identically (see
 * {@link ftsIndexPresenceInCatalog}) but is reported as an inability to verify,
 * not as an assertion that the index exists.
 */
export const dropFTSIndex = async (tableName: string, indexName: string): Promise<void> => {
  if (!conn) {
    throw new Error('LadybugDB not initialized. Call initLbug first.');
  }

  try {
    await queryAndDrain(conn, `CALL DROP_FTS_INDEX('${tableName}', '${indexName}')`);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!isBenignDropFtsIndexError(msg)) {
      throw e;
    }
    const presence = msg.includes(DROP_FTS_INDEX_UNDEFINED_SIGNATURE)
      ? await ftsIndexPresenceInCatalog(tableName, indexName)
      : 'absent';
    if (presence !== 'absent') {
      // Remedy via the shared classifier, UNCONDITIONALLY and never hand-rolled
      // (#2841 review §5.G). `extension-load-error.ts` exists because "set
      // GITNEXUS_LBUG_EXTENSION_INSTALL=auto" is the WRONG advice for the
      // missing-runtime-dependency class (Windows error 126 / OpenSSL, #2374) —
      // the file is already on disk and reinstalling is a no-op. This used to
      // honour the classifier for `missing_dependency` only and hand-write the
      // other three, which handed a corrupt / wrong-platform extension file the
      // very "allow one bounded install attempt" advice #2383 removed, and
      // discarded `missingFileRemedy` / `corruptFileRemedy` outright. Every one
      // of the four kinds already carries a class-correct remedy by
      // construction, so take it as-is.
      //
      // Prefer the diagnosis cached at mark-unavailable time (#2383 F3) so the
      // extension binary is not re-inspected, falling back to a fresh structural
      // diagnosis when nothing recorded one.
      const ftsCapability = getFtsCapability();
      const inspectPath = extractExtensionPath(ftsCapability?.reason);
      const { remedy } =
        ftsCapability?.diagnosis ??
        diagnoseExtensionLoad(
          ftsCapability?.reason,
          'FTS',
          inspectPath,
          resolveFtsVersionPair(inspectPath),
        );
      // Deliberately message-only: `remedy` is generated text (fixed system paths
      // at most), and LadybugDB's own path-bearing `reason` is NEVER interpolated
      // here — the #2374/#2375 redaction contract.
      //
      // `unverifiable` blocks exactly as hard as `present`, but must not be
      // WORDED as `present`: the one reachable path into it is a run whose
      // `ensureFtsRowDmlSafe` already answered "safe" because the catalog showed
      // no FTS index, after which this later read failed — so asserting the index
      // exists would contradict what the same run just proved (#2841 cleanup
      // review).
      const lead =
        presence === 'present'
          ? `FTS index '${indexName}' on table ${tableName} exists but the LadybugDB FTS ` +
            'extension is not loaded, so it cannot be dropped in this environment.'
          : `FTS index '${indexName}' on table ${tableName} could not be verified as absent — ` +
            'the LadybugDB index catalog could not be read — and the FTS extension is not ' +
            'loaded, so the index could not be dropped either.';
      throw new Error(
        `${lead} Every insert and delete against that table fails while the index is present. ` +
          `${remedy} Otherwise rebuild the index without FTS via \`gitnexus analyze --force\`.`,
      );
    }
  } finally {
    ensuredFTSIndexes.delete(ftsIndexKey(tableName, indexName));
  }
};
