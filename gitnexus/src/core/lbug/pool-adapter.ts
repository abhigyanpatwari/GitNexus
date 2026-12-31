/**
 * LadybugDB connection pool (core). Used by MCP, sync, search, wiki, etc.
 *
 * LadybugDB Adapter (Connection Pool)
 *
 * Manages a pool of LadybugDB databases keyed by repoId, each with
 * multiple Connection objects for safe concurrent query execution.
 *
 * LadybugDB Connections are NOT thread-safe — a single Connection
 * segfaults if concurrent .query() calls hit it simultaneously.
 * This adapter provides a checkout/return connection pool so each
 * concurrent query gets its own Connection from the same Database.
 *
 * @see https://docs.ladybugdb.com/concurrency — multiple Connections
 * from the same Database is the officially supported concurrency pattern.
 */

import fs from 'fs/promises';
import lbug from '@ladybugdb/core';
import { isReadOnlyDbError, loadFTSExtension, loadVectorExtension } from './lbug-adapter.js';
import { closeQueryResults } from './query-result-utils.js';
import { warnIfQueryTextUnbounded } from './query-batch.js';
import { queryMemoryGuard } from './query-memory-guard.js';
import {
  createLbugDatabase,
  isWalCorruptionError,
  keepPoolErrorAsIs,
  pooledOpenErrorText,
  thrownMessage,
  readBufferPoolExhaustionRemedy,
  withReadBufferPoolRemedy,
  withReservedPoolError,
  withWritableRecoveryPoolContext,
  isPoolErrorSettled,
  sleep,
  throwIfStorageVersionMismatch,
  toNativeSafePath,
  WAL_RECOVERY_SUGGESTION,
} from './lbug-config.js';
import {
  assertReadOnlyFtsCrashSafe,
  FtsReaderUnrepairableError,
  guardWalQuarantine,
  isMissingFsError,
  isMissingShadowSidecarError,
  isReadOnlyCheckpointInProgressError,
  isReadOnlyShadowReplayError,
  preflightLbugSidecars,
  quarantineWalForMissingShadow,
  renameFailureMessage,
  statIfExists,
} from './sidecar-recovery.js';
import { getActiveStdoutWrite, realStderrWrite } from '../../lib/stdio-capture.js';

/** Per-repo pool: one Database, many Connections */
interface PoolEntry {
  db: lbug.Database;
  /** Available connections ready for checkout */
  available: lbug.Connection[];
  /** Number of connections currently checked out */
  checkedOut: number;
  /** Queued waiters for when all connections are busy. Each carries `resolve`
   *  (hand off a freed connection) and `reject` (fail fast when the pool is
   *  closed before a connection frees, instead of hanging until the waiter
   *  timeout — #2068 follow-up). */
  waiters: Array<{
    resolve: (conn: lbug.Connection) => void;
    reject: (err: Error) => void;
  }>;
  lastUsed: number;
  dbPath: string;
  /** Immutable vector hard links share one native pool, independently of the
   * path each checkout retains. Graph and injected handles remain path-keyed. */
  dbCacheKey?: string;
  /** Filesystem identity of the on-disk DB at open time. When `analyze`
   *  rebuilds or mutates the index, this diverges from the current file and
   *  initLbug re-opens the pool onto the new file instead of serving the
   *  stale open inode. Null for injected/external databases (initLbugWithDb),
   *  which are never invalidated this way. */
  dbIdentity: DbIdentity | null;
  /** Set to true when the pool entry is closed — checkin will close orphaned connections */
  closed: boolean;
  artifactOptions?: VectorPoolOptions;
}

/** Separate vector files never inherit the graph's default native pool. */
export interface VectorPoolOptions {
  kind: 'vector';
  bufferPoolBytes: number;
  threads: number;
  /** For adaptive readers only. The requested size applies on a fresh open;
   * a live handle keeps its original reservation until its last link closes. */
  aggregateBudgetBytes?: number;
}

/** Filesystem identity used to detect an index rebuilt/mutated under a live
 *  read pool. `ino` catches a full-rebuild unlink+recreate or an atomic-rename
 *  swap; `mtimeMs`+`size` catch an in-place incremental writeback. */
interface DbIdentity {
  ino: number;
  mtimeMs: number;
  size: number;
}

export async function statDbIdentity(dbPath: string): Promise<DbIdentity | null> {
  try {
    const s = await fs.stat(dbPath);
    return { ino: s.ino, mtimeMs: s.mtimeMs, size: s.size };
  } catch {
    return null;
  }
}

/** True only when both identities are known AND differ. A stat failure
 *  (ENOENT during the brief unlink window of a full rebuild) yields false, so
 *  the reader keeps serving its still-valid open inode until the NEW file
 *  appears with a different identity — avoiding a churn into a failed reopen
 *  mid-rebuild. */
export function dbIdentityChanged(prev: DbIdentity | null, next: DbIdentity | null): boolean {
  if (!prev || !next) return false;
  return prev.ino !== next.ino || prev.mtimeMs !== next.mtimeMs || prev.size !== next.size;
}

const pool = new Map<string, PoolEntry>();

/** Identity of the native database currently serving this pool, not the path's latest file. */
export function getLbugDbIdentity(repoId: string): DbIdentity | null {
  const identity = pool.get(repoId)?.dbIdentity;
  return identity ? { ...identity } : null;
}

/**
 * Listeners notified when a pool entry is torn down (LRU eviction, idle
 * timeout, explicit close). Used by upper layers (e.g. the BM25 search
 * module) to invalidate per-repo caches that must not outlive the pool
 * entry that produced them.
 *
 * Listeners run synchronously inside `closeOne` after the pool entry has
 * been removed; throwing listeners are isolated so one bad listener does
 * not prevent others from firing or break teardown.
 */
type PoolCloseListener = (repoId: string) => void;
const poolCloseListeners = new Set<PoolCloseListener>();

/**
 * Subscribe to pool-close events. Returns a disposer that removes the
 * listener (handy for tests).
 */
export function addPoolCloseListener(listener: PoolCloseListener): () => void {
  poolCloseListeners.add(listener);
  return () => {
    poolCloseListeners.delete(listener);
  };
}

/**
 * Shared Database cache keyed by graph path or immutable vector file identity.
 * Sibling hard links must not multiply a sealed artifact's native reservation.
 */
interface SharedDB {
  db: lbug.Database;
  /** A vector entry left at zero between locked operations failed to close.
   * Its reservation remains charged, but the handle cannot be reused. */
  refCount: number;
  ftsLoaded: boolean;
  /** VECTOR loaded on this Database. Extension load scope is per-Database
   *  (probe-verified on @ladybugdb/core 0.18.x): loading on any one
   *  connection enables QUERY_VECTOR_INDEX on every connection of the same
   *  Database. Without this load the pool's vector lane raised a Catalog
   *  exception on every semantic query and silently fell back to the exact
   *  scan (#2623 follow-up). Optional with `?? false` semantics so the
   *  construction sites stay minimal. */
  vectorLoaded?: boolean;
  /** In-flight/completed lazy VECTOR probe for this Database lifecycle.
   *  Retaining a false result prevents every semantic request from retrying
   *  the same unavailable extension; teardown clears it before a reopen. */
  vectorLoadPromise?: Promise<boolean>;
  /** File identity at open — used to detect reuse of a shared read-only handle
   *  whose on-disk index was rebuilt/swapped since it opened (only reachable
   *  when a second pool consumer shares this dbPath; #2614 F2). */
  dbIdentity?: DbIdentity | null;
  /** When true, closeOne skips db.close() — the Database is owned externally. */
  external?: boolean;
  artifactOptions?: VectorPoolOptions;
}
const dbCache = new Map<string, SharedDB>();

/** Max repos in the pool (LRU eviction) */
const MAX_POOL_SIZE = 5;
/** Idle timeout before closing a repo's connections */
const IDLE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
/** Max connections per repo (caps concurrent queries per repo) */
const MAX_CONNS_PER_REPO = 8;

/**
 * Repos exempt from AUTOMATIC eviction (LRU + idle timeout) until explicitly
 * unpinned. Used by bounded multi-repo operations like `group sync`, which
 * initializes one pool per repo and then resolves cross-repo manifest/workspace
 * links against ALL of those pools after the init loop. Without pinning, a
 * group larger than MAX_POOL_SIZE would LRU-evict the earliest repos before
 * resolution runs, leaving the deferred executor closures pointing at dead pool
 * entries (issue #2189).
 *
 * Pins are REFERENCE-COUNTED: the map holds one counter per leased repo. This
 * lets overlapping holders (two windows of one sync, or two concurrent
 * `group sync` calls sharing a repo) coexist safely — the repo stays exempt
 * until the LAST holder releases. A boolean Set could not represent "two
 * holders," so the first release would wrongly clear a pin another holder still
 * needs (PR #2191 review, Finding 1).
 *
 * Pins block only automatic eviction (LRU + idle). Explicit teardown
 * (closeOne / closeLbug) always closes the entry and force-clears its count —
 * teardown is authoritative. A present key always means count ≥ 1. While every
 * pooled repo is pinned, evictLRU finds no eligible victim and the pool may
 * transiently exceed MAX_POOL_SIZE — the same soft-cap behavior that already
 * occurs when every entry is checked out.
 */
const pinnedRepos = new Map<string, { count: number }>();

// Behavior-neutral RSS tracing for the FTS evict→reload memory repro
// (gitnexus/scripts/bench/fts-evict-reload-rss.mjs). Two invariants keep it safe
// in the pool init/close hot path: it writes ONLY to stderr (stdout is the MCP
// JSON-RPC channel), and the GITNEXUS_POOL_RSS_TRACE gate makes it a no-op — one
// env-var compare per call, nothing else — unless a harness explicitly enables it.
function traceRss(event: 'init' | 'close', repoId: string): void {
  if (process.env.GITNEXUS_POOL_RSS_TRACE !== '1') return;
  const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  process.stderr.write(
    `[pool-rss] ${event} repo=${repoId} pool=${pool.size} dbCache=${dbCache.size} rssMB=${rssMb}\n`,
  );
}

let idleTimer: ReturnType<typeof setInterval> | null = null;

let stdoutSilenceCount = 0;
/** True while pre-warming connections — prevents watchdog from prematurely restoring stdout */
let preWarmActive = false;

/**
 * Start the idle cleanup timer (runs every 60s)
 */
function ensureIdleTimer(): void {
  if (idleTimer) return;
  idleTimer = setInterval(() => {
    const now = Date.now();
    for (const [repoId, entry] of pool) {
      if (pinnedRepos.has(repoId)) continue;
      if (now - entry.lastUsed > IDLE_TIMEOUT_MS && entry.checkedOut === 0) {
        // Routed through the same mutex as initLbug (not awaited here — this
        // sweep is periodic best-effort cleanup with nothing waiting on it).
        // closeOne now removes the pool entry before its awaited db.close(),
        // so an unsynchronized idle close racing a concurrent initLbug for
        // the same repoId would let that init treat the repo as absent and
        // open a fresh native handle on the same file while the idle close's
        // checkpoint is still in flight — reopening the exact race this pool
        // rework exists to close, just via the idle path instead of LRU
        // eviction (review finding on PR #3187). withPoolLock serializes it
        // against every initLbug call the same way evictLRU already is.
        //
        // This callback can now sit queued behind an in-progress initLbug
        // before its turn comes, and that init's existing-entry path (or a
        // concurrent touchRepo()) can refresh lastUsed in the meantime — so
        // the repo may no longer be idle by the time this actually runs.
        // Re-check inside the lock, right before closing, instead of trusting
        // the snapshot taken above (second review finding on PR #3187).
        // Also re-check pinnedRepos: the outer loop's check above is the
        // same kind of stale snapshot — pinRepo() can run while this
        // callback is queued behind an in-progress initLbug, and closing a
        // repo the caller just pinned would drop that lease entirely
        // (review finding on PR #3189).
        withPoolLock(async () => {
          const current = pool.get(repoId);
          if (
            current &&
            !pinnedRepos.has(repoId) &&
            Date.now() - current.lastUsed > IDLE_TIMEOUT_MS &&
            current.checkedOut === 0
          ) {
            await closeOne(repoId);
          }
        });
      }
    }
  }, 60_000);
  if (idleTimer && typeof idleTimer === 'object' && 'unref' in idleTimer) {
    (idleTimer as NodeJS.Timeout).unref();
  }
}

/**
 * Touch a repo to reset its idle timeout.
 * Call this during long-running operations to prevent the connection from being closed.
 */
export const touchRepo = (repoId: string): void => {
  const entry = pool.get(repoId);
  if (entry) {
    entry.lastUsed = Date.now();
  }
};

/**
 * Acquire one eviction-exemption lease on a repo (LRU + idle timeout) by
 * incrementing its reference count. The repoId must match the key passed to
 * initLbug (e.g. group sync leases by handle.id — the same id it inits with).
 * Leasing a repoId before it enters the pool is allowed and protects the entry
 * once it is created, but the lease does NOT survive a teardown: closeOne
 * force-clears the count, so a later re-init of the same repoId starts
 * unpinned. Each pinRepo MUST be balanced by exactly one release (the repo
 * stays exempt until the last lease is released). See the pinnedRepos docstring
 * for the full contract.
 *
 * Returns a `release` disposer (mirroring addPoolCloseListener) that releases
 * THIS lease exactly once — calling it twice is a no-op, so it can never
 * over-decrement a sibling holder's count. Prefer the disposer
 * (`const release = pinRepo(id); try { … } finally { release(); }`) so the
 * pin/release pair is leak-proof; unpinRepo remains available for callers that
 * pair explicitly.
 */
export const pinRepo = (repoId: string): (() => void) => {
  const pins = pinnedRepos.get(repoId) ?? { count: 0 };
  pins.count += 1;
  pinnedRepos.set(repoId, pins);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    // Teardown discards this counter. A reopened repo has its own leases.
    if (pinnedRepos.get(repoId) === pins) unpinRepo(repoId);
  };
};

/**
 * Release one eviction-exemption lease on a repo. The repo becomes eligible for
 * automatic eviction again only once its count reaches 0 (the key is deleted).
 * Idempotent at the floor: releasing a repo with no active lease is a no-op (no
 * negative counts). Does NOT close the repo's pool.
 */
export const unpinRepo = (repoId: string): void => {
  const pins = pinnedRepos.get(repoId);
  if (!pins) return;
  pins.count -= 1;
  if (pins.count === 0) pinnedRepos.delete(repoId);
};

/**
 * Maximum number of repos a bounded multi-repo operation (e.g. group sync's
 * windowed manifest resolution) should hold resident at once. Equals
 * MAX_POOL_SIZE today, but exposed under an intent-named accessor so callers
 * size their working set against "max repos a bounded op should hold" rather
 * than coupling to the LRU eviction-cap constant, which may be tuned
 * independently.
 */
export const getMaxResidentRepos = (): number => MAX_POOL_SIZE;

/**
 * Evict the least-recently-used repo if pool is at capacity.
 * Pinned repos are never chosen as the eviction victim — when every eligible
 * entry is pinned, no eviction occurs and the pool transiently exceeds
 * MAX_POOL_SIZE (see the pinnedRepos docstring).
 */
async function evictLRU(kind?: 'vector', incomingKey?: string): Promise<void> {
  // A vector artifact must not halve the existing graph-cache capacity.
  let residents = 0;
  for (const entry of pool.values()) if (entry.artifactOptions?.kind === kind) residents++;
  if (residents < MAX_POOL_SIZE) return;
  // Keep the last reference to a handle we are about to share. Other idle
  // paths to the same inode are still eligible for connection cleanup.
  const keepKey = incomingKey && dbCache.get(incomingKey)?.refCount === 1 ? incomingKey : undefined;
  await evictOldest(kind, keepKey);
}

async function evictOldest(kind?: 'vector', keepKey?: string): Promise<boolean> {
  let oldestId: string | null = null;
  let oldestTime = Infinity;
  for (const [id, entry] of pool) {
    if (entry.artifactOptions?.kind !== kind) continue;
    if (keepKey !== undefined && entry.dbCacheKey === keepKey) continue;
    if (pinnedRepos.has(id)) continue;
    if (entry.checkedOut === 0 && entry.lastUsed < oldestTime) {
      oldestTime = entry.lastUsed;
      oldestId = id;
    }
  }
  if (oldestId === null) return false;
  // Await the checkpoint before opening another database.
  await closeOne(oldestId);
  return true;
}

/** Called under the open lock, only for a new native vector database. A
 * path eviction can leave another hard link resident, so count actual
 * reservations again after each close. Never evict a pinned or busy reader. */
async function admitVectorReader(bytes: number, budget: number): Promise<void> {
  if (!Number.isSafeInteger(budget) || budget < bytes)
    throw new Error('Invalid vector reader aggregate budget');
  for (;;) {
    let readers = 0;
    let reserved = 0;
    for (const { artifactOptions } of dbCache.values()) {
      if (!artifactOptions) continue;
      readers++;
      reserved += artifactOptions.bufferPoolBytes;
    }
    if (readers < MAX_POOL_SIZE && reserved + bytes <= budget) return;
    if (!(await evictOldest('vector')))
      throw new Error('Vector buffer pool budget exhausted by active readers or pending closes');
  }
}

/** Called under the pool lock on last release or prewarm rollback. */
async function closeOwnedDatabase(cacheKey: string, shared: SharedDB): Promise<void> {
  try {
    await shared.db.close();
  } catch {
    if (shared.artifactOptions) return;
    // Graph databases retain their existing best-effort close behavior.
  }
  dbCache.delete(cacheKey);
}

/** Retry each uncertain release once per new vector open, never in the eviction loop. */
async function retryVectorCloses(): Promise<void> {
  for (const [key, shared] of dbCache) {
    if (shared.artifactOptions && shared.refCount === 0) await closeOwnedDatabase(key, shared);
  }
}

/**
 * Remove a repo from the pool, close its connections, and release its
 * shared Database ref.  Only closes the Database when no other repoIds
 * reference it (refCount === 0).
 */
async function closeOne(repoId: string): Promise<void> {
  const entry = pool.get(repoId);
  if (!entry) return;

  entry.closed = true;

  // Reject any callers still queued for a connection: the pool is going away
  // (re-init / teardown / LRU eviction), so they must fail fast with an
  // actionable error instead of hanging until WAITER_TIMEOUT_MS and then
  // surfacing a misleading "pool exhausted" (#2068 follow-up). Draining the
  // queue also guarantees checkin() below finds no waiter expecting a
  // connection, so a connection returned after close is simply closed.
  if (entry.waiters.length > 0) {
    const closedErr = new Error(
      `LadybugDB connection pool closed for repo "${repoId}" (re-init/teardown); retry the query.`,
    );
    for (const waiter of entry.waiters) waiter.reject(closedErr);
    entry.waiters.length = 0;
  }

  // Close available connections — fire-and-forget with .catch() to prevent
  // unhandled rejections.  Native close() returns Promise<void> but can crash
  // the N-API destructor on macOS/Windows; deferring to process exit lets
  // dangerouslyIgnoreUnhandledErrors absorb the crash.
  for (const conn of entry.available) {
    conn.close().catch(() => {});
  }
  entry.available.length = 0;

  // Checked-out connections can't be closed here — they're in-flight.
  // The checkin() function detects entry.closed and closes them on return.

  // Remove the entry — and clear its pin, and notify listeners — BEFORE the
  // possible await below. `available` is already empty and `closed` is
  // already set, so nothing further to lose; but `shared.db.close()` can
  // suspend, and until this repoId is actually gone from `pool`,
  // `isLbugReady(repoId)` (a bare `pool.has`) still reports true. A
  // concurrent same-repo `initLbug`/query during that window would see a
  // "ready" pool entry with no available connections and no in-flight
  // open — a zombie that `checkout` can only fail on with a misleading
  // "pool integrity error" instead of just reopening. Deleting first makes
  // that window disappear: any concurrent caller instead sees "not
  // initialized" and takes the normal fresh-open path.
  pool.delete(repoId);
  pinnedRepos.delete(repoId);
  for (const listener of poolCloseListeners) {
    try {
      listener(repoId);
    } catch {
      // Isolate listener failures — teardown must complete.
    }
  }

  // Only close the Database when no other repoIds reference it.
  // External databases (injected via initLbugWithDb) are never closed here —
  // the core adapter owns them and handles their lifecycle.
  const cacheKey = entry.dbCacheKey ?? entry.dbPath;
  const shared = dbCache.get(cacheKey);
  if (shared) {
    shared.refCount--;
    if (shared.refCount === 0) {
      if (shared.external) {
        // External databases are owned by the core adapter — don't close
        // or remove from cache.  Keep the entry so future initLbug() calls
        // for the same dbPath reuse it instead of hitting a file lock.
        shared.refCount = 0;
        shared.ftsLoaded = false;
        shared.vectorLoaded = false;
        shared.vectorLoadPromise = undefined;
      } else {
        // Awaited (unlike the per-connection closes above): this is the shared
        // Database handle whose close() drives the checkpoint that the caller's
        // subsequent reopen (evictLRU / the "idle & changed" path below) must not
        // race. See the awaited call site in evictLRU for the full rationale.
        await closeOwnedDatabase(cacheKey, shared);
      }
    }
  }

  // Close yields on native db.close() above. A pinRepo during that await
  // would otherwise survive teardown and apply to the next init, contradicting
  // the documented lease contract (pins do not outlive closeOne).
  pinnedRepos.delete(repoId);

  traceRss('close', repoId);
}

/**
 * Create a new Connection from a repo's Database.
 * Silences stdout to prevent native module output from corrupting MCP stdio.
 */
let activeQueryCount = 0;

/**
 * Silence stdout by replacing process.stdout.write with a no-op.
 * Uses a reference counter so nested silence/restore pairs are safe.
 * Exported so other modules (e.g. embedder) use the same mechanism instead
 * of independently patching stdout, which causes restore-order conflicts.
 */
export function silenceStdout(): void {
  if (stdoutSilenceCount++ === 0) {
    // eslint-disable-next-line no-restricted-syntax -- silencing infrastructure; replacement is a no-op
    process.stdout.write = (() => true) as any;
  }
}

export function restoreStdout(): void {
  if (--stdoutSilenceCount <= 0) {
    stdoutSilenceCount = 0;
    // eslint-disable-next-line no-restricted-syntax -- restoring the active stdout-write handler is the silencing API contract
    process.stdout.write = getActiveStdoutWrite();
  }
}

// Safety watchdog: restore stdout if it gets stuck silenced (e.g. native crash
// inside createConnection before restoreStdout runs).
// Exempts active queries and pre-warm — these legitimately hold silence for
// longer than 1 second (queries can take up to QUERY_TIMEOUT_MS = 30s).
setInterval(() => {
  if (stdoutSilenceCount > 0 && !preWarmActive && activeQueryCount === 0) {
    stdoutSilenceCount = 0;
    // eslint-disable-next-line no-restricted-syntax -- watchdog recovery for stuck silencing
    process.stdout.write = getActiveStdoutWrite();
  }
}, 1000).unref();

function createConnection(db: lbug.Database): lbug.Connection {
  silenceStdout();
  try {
    const conn = new lbug.Connection(db);
    // Bound a single query at the engine level so a pathological query cannot
    // hang a pooled connection past the JS-side Promise.race guard (which frees
    // the waiter but not the native call). Matches QUERY_TIMEOUT_MS. Guarded so
    // test doubles that don't model the engine method don't break connection
    // creation.
    if (typeof conn.setQueryTimeout === 'function') {
      conn.setQueryTimeout(QUERY_TIMEOUT_MS);
    }
    return conn;
  } finally {
    restoreStdout();
  }
}

/** Query timeout in milliseconds */
const QUERY_TIMEOUT_MS = 30_000;
/** Waiter queue timeout in milliseconds */
const WAITER_TIMEOUT_MS = 15_000;

// Read-only open retry while `gitnexus analyze` writes. Catalogued as entry 4
// of the lbug-config retry-budget registry.
const LOCK_RETRY_ATTEMPTS = 3;
const LOCK_RETRY_DELAY_MS = 2000;
// determinism: probe — existence only. `probeDatabaseForShadowReplay` calls
// `getAll()` purely to force the shadow replay and then discards the result;
// the function returns void, so no row ever reaches a caller.
const SHADOW_REPLAY_PROBE_QUERY = 'MATCH (n) RETURN n LIMIT 1';

const poolSidecarLogger = {
  warn: (message: string): void => {
    realStderrWrite(`${message}\n`);
  },
  debug: (_message: string): void => {},
  info: (message: string): void => {
    realStderrWrite(`${message}\n`);
  },
};

type TryQuarantineResult = { kind: 'quarantined'; path: string } | { kind: 'peer-handled' };

/**
 * Pool-local quarantine guard that tolerates the concurrent-peer race the
 * direct adapter does NOT face (the direct adapter holds `acquireInitLock`,
 * a cross-process file lock, around its quarantine calls — so any ENOENT
 * there is a real bug, not a benign race).
 *
 * On ENOENT from `fs.rename`, re-inspects via `statIfExists` to confirm the
 * WAL really is gone. If gone, returns `{ kind: 'peer-handled' }`. If the
 * WAL is somehow still present after the ENOENT (filesystem race we don't
 * fully model), re-throws as a classified error rather than silently
 * returning success — preserves the lock-invariant principle at the pool
 * sites too.
 *
 * On any non-ENOENT failure, classifies through `renameFailureMessage`:
 * EACCES/EPERM/EBUSY → permission-specific message; everything else
 * (including the LadybugDB missing-shadow error if it ever propagates here)
 * → `shadowSidecarRecoveryMessage`.
 *
 * See plan: docs/plans/2026-05-21-001-fix-pr-1747-quarantine-enoent-and-large-wal-plan.md (U2)
 */
async function tryQuarantineForMissingShadow(
  dbPath: string,
  opts: { reason: string; err: unknown },
): Promise<TryQuarantineResult> {
  // Refuse (throw) before renaming a live WAL when the shadow is present on
  // disk or the orphan WAL is too large — parity with the serve path's
  // refuseLargeWalQuarantine (issue #2382 review, Finding B). Kept OUTSIDE the
  // try so the actionable recovery message propagates to the MCP caller rather
  // than being re-wrapped as a rename failure.
  // Never pass crash evidence: the pool is a reader/MCP surface and must
  // keep today's large-WAL refusal (R9). Analyze parks via the dirty-recovery
  // family before it opens.
  await guardWalQuarantine(dbPath, opts.reason, opts.err, poolSidecarLogger);
  try {
    const quarantinePath = await quarantineWalForMissingShadow(dbPath, {
      logger: poolSidecarLogger,
      level: 'warn',
      reason: opts.reason,
    });
    return { kind: 'quarantined', path: quarantinePath };
  } catch (err) {
    if (isMissingFsError(err)) {
      const walStat = await statIfExists(`${dbPath}.wal`);
      if (walStat === null) {
        return { kind: 'peer-handled' };
      }
      // Defensive: ENOENT during rename but WAL still present afterwards.
      // Don't silently swallow — surface a classified error. ENOENT falls
      // through to shadowSidecarRecoveryMessage in renameFailureMessage.
      throw new Error(renameFailureMessage(dbPath, err));
    }
    // Classify the rename failure itself — EACCES/EPERM/EBUSY get the
    // permission-specific message; everything else falls through.
    throw new Error(renameFailureMessage(dbPath, err));
  }
}

async function probeDatabaseForShadowReplay(db: lbug.Database): Promise<void> {
  const conn = createConnection(db);
  try {
    const queryResult = await conn.query(SHADOW_REPLAY_PROBE_QUERY);
    const result = Array.isArray(queryResult) ? queryResult[0] : queryResult;
    await result.getAll();
    result.close?.();
  } finally {
    await conn.close().catch(() => {});
  }
}

async function replayShadowPagesWithWritableOpen(dbPath: string): Promise<void> {
  let db: lbug.Database | undefined;
  // Mirrors the direct adapter's `probeSucceeded` guard: once the probe has
  // replayed, a MISSING-SHADOW error can only come from the CHECKPOINT itself
  // — quarantining the WAL then would park a live sidecar on a db whose main
  // file just changed underneath it. Fail closed instead (review finding:
  // policy drift vs the serve path).
  let replaySucceeded = false;
  try {
    db = createLbugDatabase(lbug, toNativeSafePath(dbPath), { throwOnWalReplayFailure: false });
    await db.init();
    await probeDatabaseForShadowReplay(db);
    replaySucceeded = true;
    // Load-bearing durability step (engine 0.19.1 matrix, homelab repro
    // 2026-09-19): the probe replays the WAL in MEMORY only. Without an
    // explicit CHECKPOINT the engine drops those pages at close and the
    // follow-up read-only open silently serves the pre-checkpoint state.
    const conn = createConnection(db);
    try {
      const checkpointResult = await conn.query('CHECKPOINT');
      const result = Array.isArray(checkpointResult) ? checkpointResult[0] : checkpointResult;
      await result.getAll();
      // Shared best-effort closer (awaits + swallows) — never roll this loop.
      await closeQueryResults(result);
    } finally {
      await conn.close().catch(() => {});
    }
  } catch (err) {
    if (isMissingShadowSidecarError(err) && !replaySucceeded) {
      await tryQuarantineForMissingShadow(dbPath, {
        reason: 'pool writable replay recovery',
        err,
      });
      return;
    }
    throw withWritableRecoveryPoolContext(err);
  } finally {
    if (db) await db.close().catch(() => {});
  }
}

async function openReadOnlyDatabase(
  dbPath: string,
  safeDbPath: string = toNativeSafePath(dbPath),
): Promise<lbug.Database> {
  let db: lbug.Database | undefined;
  silenceStdout();
  try {
    await assertReadOnlyFtsCrashSafe(dbPath);
    await preflightLbugSidecars(dbPath, {
      mode: 'read-only',
      logger: poolSidecarLogger,
      allowQuarantine: true,
    });
    db = createLbugDatabase(lbug, safeDbPath, {
      readOnly: true,
      throwOnWalReplayFailure: false,
    });
    // init() is inside the try: an interrupted checkpoint (pod killed
    // mid-CHECKPOINT leaves `lbug.wal` + `lbug.shadow`) can make the read-only
    // OPEN itself refuse — "Cannot open database in read-only mode while
    // checkpoint is in progress" — before any probe runs (homelab repro
    // 2026-09-19). Both refusal classes recover identically below: one
    // writable open replays the WAL/completes the checkpoint.
    try {
      await db.init();
      await probeDatabaseForShadowReplay(db);
    } catch (err) {
      if (isMissingShadowSidecarError(err)) {
        await db.close().catch(() => {});
        db = undefined;
        await tryQuarantineForMissingShadow(dbPath, {
          reason: 'pool read-only recovery',
          err,
        });
        await preflightLbugSidecars(dbPath, {
          mode: 'read-only',
          logger: poolSidecarLogger,
          allowQuarantine: true,
        });
        db = createLbugDatabase(lbug, safeDbPath, {
          readOnly: true,
          throwOnWalReplayFailure: false,
        });
        await db.init();
        await probeDatabaseForShadowReplay(db);
        return db;
      }
      if (!isReadOnlyShadowReplayError(err) && !isReadOnlyCheckpointInProgressError(err)) {
        throw err;
      }
      await db.close().catch(() => {});
      db = undefined;
      await replayShadowPagesWithWritableOpen(dbPath);
      db = createLbugDatabase(lbug, safeDbPath, {
        readOnly: true,
        throwOnWalReplayFailure: false,
      });
      await db.init();
      await probeDatabaseForShadowReplay(db);
    }
    return db;
  } catch (err) {
    if (db) await db.close().catch(() => {});
    throw err;
  } finally {
    restoreStdout();
  }
}

/**
 * Quarantine the .wal file and retry opening the database.
 * Used when the initial open fails with a WAL corruption error.
 */
async function tryQuarantineAndReopen(dbPath: string, repoId: string): Promise<lbug.Database> {
  const walPath = dbPath + '.wal';
  const quarantineName = `${walPath}.corrupt.${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    await fs.rename(walPath, quarantineName);
  } catch {
    throw new Error(
      `LadybugDB WAL corruption detected for ${repoId}. ` +
        `Run \`gitnexus analyze\` to rebuild the index. (quarantine failed)`,
    );
  }
  realStderrWrite(
    `GitNexus: LadybugDB WAL quarantined for ${repoId}; graph may be stale. ` +
      `Run \`gitnexus analyze\` to rebuild the index.\n`,
  );
  return await openReadOnlyDatabase(dbPath);
}

// Serializes pool mutations (evict / close / native open / register) across
// concurrent callers. Awaiting closeOne/evictLRU closes the race within a
// single call; this mutex makes those mutations mutually exclusive across
// repos so two inits cannot race each other's checkpoint.
let poolLock: Promise<unknown> = Promise.resolve();
function withPoolLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = poolLock.then(fn, fn);
  poolLock = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

type InitLbugAttempt =
  | { status: 'done'; reopened: boolean }
  | { status: 'retry'; error: Error; effectiveDbPath?: string };

const NON_ASCII_PATH_RE = /[^\x00-\x7F]/;
const WINDOWS_CODE_PAGE_ERROR_RE =
  /no mapping for the unicode character|ERROR_NO_UNICODE_TRANSLATION|target multi-byte code page/i;
const LOCK_CONTENTION_RE =
  /could not set lock|could not acquire lock|only one write transaction at a time|database is locked|lock timeout|file is locked|resource busy|being used by another process|another process has locked a portion of the file|lock is held|lock contention|lock conflict|database is busy|already in use by|deadlock detected/i;
const LOCK_CONTENTION_GLOBAL_RE = new RegExp(LOCK_CONTENTION_RE.source, 'gi');
const QUOTED_SEGMENT_RE = /"(?:[A-Za-z]:[\\/]|\\\\|\/)[^"]*"|'(?:[A-Za-z]:[\\/]|\\\\|\/)[^']*'/g;
// The bounded scheme keeps the scan linear: an unbounded one restarts at every
// letter of a long word. A longer scheme still loses its URL from a later start.
const URL_RE = /[a-z][a-z0-9+.-]{0,31}:\/\/[^\s"')]+/gi;
// `)/` starts path text because `)` before a separator is not a prose boundary.
const PATH_START_RE = /(?:[A-Za-z]:[\\/]|\\\\|(?<=^|[\s"'():])\/(?!\/))/;
// A parenthesis touching a path separator belongs to a path segment, `\(x)\`.
const PROSE_BOUNDARY_RE = /(?:\r?\n|[:.;)]\s|(?<![\\/])\(|\)(?![\\/]))/g;

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

const isPathSep = (ch: string | undefined): boolean => ch === '/' || ch === '\\';

const stripDbPathVariants = (
  message: string,
  dbPath: string | undefined,
  platform: NodeJS.Platform,
): string => {
  let stripped = message;
  if (dbPath) {
    const variants = Array.from(
      new Set([dbPath, dbPath.replaceAll('\\', '/'), dbPath.replaceAll('\\', '\\\\')]),
    )
      .filter((v) => v.length > 0)
      .sort((a, b) => b.length - a.length);
    const flags = platform === 'win32' ? 'gi' : 'g';
    for (const variant of variants) {
      stripped = stripped.replace(new RegExp(escapeRegExp(variant), flags), ' ');
    }
  }
  return stripped.replace(QUOTED_SEGMENT_RE, ' ').replace(URL_RE, ' ');
};

const lastProseBoundaryEnd = (text: string, limit: number): number => {
  const prefix = text.slice(0, limit);
  PROSE_BOUNDARY_RE.lastIndex = 0;
  let lastEnd = 0;
  let match = PROSE_BOUNDARY_RE.exec(prefix);
  while (match !== null) {
    lastEnd = match.index + match[0].length;
    match = PROSE_BOUNDARY_RE.exec(prefix);
  }
  return lastEnd;
};

const nextProseBoundaryStart = (text: string, from: number): number => {
  PROSE_BOUNDARY_RE.lastIndex = from;
  const match = PROSE_BOUNDARY_RE.exec(text);
  return match ? match.index : text.length;
};

const isMatchInsidePath = (text: string, start: number, end: number): boolean => {
  if (isPathSep(text[start - 1]) && isPathSep(text[end])) {
    return true;
  }
  const boundaryStart = lastProseBoundaryEnd(text, start);
  const beforeMatch = text.slice(boundaryStart, start);
  if (!PATH_START_RE.test(beforeMatch)) {
    return false;
  }
  const boundaryEnd = nextProseBoundaryStart(text, end);
  const afterMatch = text.slice(end, boundaryEnd);
  return afterMatch.includes('/') || afterMatch.includes('\\');
};

export const isLbugLockContentionError = (
  err: Error | undefined,
  dbPath?: string,
  platform: NodeJS.Platform = process.platform,
): boolean => {
  if (!err) return false;
  const candidate = stripDbPathVariants(err.message || '', dbPath, platform);
  LOCK_CONTENTION_GLOBAL_RE.lastIndex = 0;
  let match = LOCK_CONTENTION_GLOBAL_RE.exec(candidate);
  while (match !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (!isMatchInsidePath(candidate, start, end)) {
      return true;
    }
    match = LOCK_CONTENTION_GLOBAL_RE.exec(candidate);
  }
  return false;
};

export function ladybugUnavailableError(
  repoId: string,
  err: Error | undefined,
  dbPath?: string,
  platform: NodeJS.Platform = process.platform,
  originalError: unknown = err,
  message = err ? thrownMessage(err) : '',
): Error {
  // A pool too small to open this index is not a rebuild in progress.
  // (Opens with an explicit reservation rethrow raw before reaching here.)
  const remedy = readBufferPoolExhaustionRemedy(message);
  if (remedy) {
    if (err && isPoolErrorSettled(err)) return err;
    return keepPoolErrorAsIs(
      new Error(`LadybugDB could not open ${repoId}: ${message} ${remedy}`, {
        cause: originalError,
      }),
    );
  }
  const innerMessage = err?.message || 'unknown error';
  if (isLbugLockContentionError(err, dbPath, platform)) {
    return new Error(
      `LadybugDB unavailable for ${repoId}. Another process may be rebuilding the index. ` +
        `Retry later. (${innerMessage})`,
    );
  }
  if (
    platform === 'win32' &&
    dbPath !== undefined &&
    NON_ASCII_PATH_RE.test(dbPath) &&
    WINDOWS_CODE_PAGE_ERROR_RE.test(innerMessage)
  ) {
    return new Error(
      `LadybugDB unavailable for ${repoId}: ${innerMessage}. ` +
        'This may be caused by a non-ASCII path under the Windows ANSI code page; ' +
        'move the repo to an ASCII path or use an ASCII junction.',
    );
  }
  return new Error(`LadybugDB unavailable for ${repoId}: ${innerMessage}`);
}

/**
 * Initialize (or reuse) a Database + connection pool for a specific repo.
 * Retries on lock errors (e.g., when `gitnexus analyze` is running).
 *
 * Concurrent calls (for the same repoId or different ones) serialize on
 * poolLock below for evict / close / native open / register, so a second
 * caller for a repo already being initialized waits its turn and then hits
 * the "existing" fast path — no separate per-repoId dedup needed. Lock-retry
 * *sleeps* run outside the mutex so one analyze-locked repo does not block
 * every other pool init for LOCK_RETRY_DELAY_MS * attempt.
 *
 * Returns `true` when this call (re)opened a fresh handle onto the current
 * on-disk file, `false` when it reused/served the existing handle (unchanged,
 * or changed-but-a-query-is-in-flight). Callers that gate their own freshness
 * bookkeeping on "did the pool actually roll over" (LocalBackend) use the
 * return value; callers that only need the pool ready can ignore it.
 */
export const initLbug = (
  repoId: string,
  dbPath: string,
  artifactOptions?: VectorPoolOptions,
): Promise<boolean> => openPool(repoId, dbPath, artifactOptions, (reopened) => reopened);

/** Lease the actual opened reader, including after replacement of an old inode.
 * The lease must be in place before the next queued admission can evict it. */
export function acquireVectorReader(
  dbPath: string,
  options: VectorPoolOptions,
): Promise<() => void> {
  return openPool(dbPath, dbPath, options, () => pinRepo(dbPath));
}

async function openPool<T>(
  repoId: string,
  dbPath: string,
  artifactOptions: VectorPoolOptions | undefined,
  onReady: (reopened: boolean) => T,
): Promise<T> {
  if (
    artifactOptions &&
    (artifactOptions.kind !== 'vector' ||
      !Number.isSafeInteger(artifactOptions.bufferPoolBytes) ||
      artifactOptions.bufferPoolBytes < 8 * 1024 * 1024 ||
      !Number.isSafeInteger(artifactOptions.threads) ||
      artifactOptions.threads < 1)
  )
    throw new Error('Invalid vector reader resource reservation');
  const reservation = artifactOptions ? Object.freeze({ ...artifactOptions }) : undefined;
  let lastError: Error | undefined;
  let lastEffectiveDbPath: string | undefined;
  for (let attempt = 1; attempt <= LOCK_RETRY_ATTEMPTS; attempt++) {
    const result = await withPoolLock(async () => {
      const opened = await initLbugInner(repoId, dbPath, reservation);
      if (opened.status === 'retry') return opened;
      return { status: 'done' as const, value: onReady(opened.reopened) };
    });
    if (result.status === 'done') return result.value;
    lastError = result.error;
    lastEffectiveDbPath = result.effectiveDbPath;
    if (attempt === LOCK_RETRY_ATTEMPTS) break;
    await sleep(LOCK_RETRY_DELAY_MS * attempt);
  }
  throw ladybugUnavailableError(repoId, lastError, lastEffectiveDbPath ?? dbPath);
}

const initLbugInner = async (
  repoId: string,
  dbPath: string,
  artifactOptions?: VectorPoolOptions,
): Promise<InitLbugAttempt> => {
  const existing = pool.get(repoId);
  if (existing) {
    existing.lastUsed = Date.now();
    // Detect an index that `analyze` rebuilt or mutated under this live read
    // pool. Without this, the pool keeps serving the old (POSIX:
    // unlinked-but-open) inode until LRU/idle eviction — a stale-read window
    // of up to IDLE_TIMEOUT_MS after analyze finishes.
    const current = await statDbIdentity(dbPath);
    if (
      existing.dbPath === dbPath &&
      !sameArtifactOptions(existing.artifactOptions, artifactOptions)
    )
      throw new Error('An open database has a different resource reservation');
    if (existing.dbPath === dbPath && !dbIdentityChanged(existing.dbIdentity, current)) {
      return { status: 'done', reopened: false }; // unchanged → reuse
    }
    // A lease covers the embedding step. A native operation can outlive its
    // lease after a timeout. Neither can safely serve a different generation.
    if (existing.artifactOptions && (pinnedRepos.has(repoId) || existing.checkedOut > 0))
      throw new Error('LadybugDB vector reader is still serving a previous generation');
    // A query is in flight on this entry; closing its connection (and the
    // shared Database at refCount 0) mid-use is a native use-after-free. Serve
    // the current handle for this dispatch — the next initLbug that finds the
    // entry idle (checkedOut === 0) reopens, since the identity stays divergent
    // until then. Under sustained overlapping queries `checkedOut` may never
    // reach 0 and `lastUsed` keeps the idle timer from evicting, so this window
    // is bounded by the load, not IDLE_TIMEOUT_MS — the data stays consistent
    // (a complete older snapshot), just not the newest. Callers that route
    // freshness THROUGH initLbug (rather than calling closeLbug directly) get
    // this guard for free; that is why LocalBackend delegates here (#2614).
    if (existing.checkedOut > 0) return { status: 'done', reopened: false };
    // For graph paths, closing only this consumer leaves the shared handle alive
    // and doInitLbug would attach eight new connections to that same old
    // generation. Keep this pool intact until the other consumers release it;
    // its opened identity stays divergent so the next init can retry then.
    const shared = dbCache.get(existing.dbCacheKey ?? existing.dbPath);
    if (
      !artifactOptions &&
      existing.dbPath === dbPath &&
      shared &&
      shared.db === existing.db &&
      shared.refCount > 1
    ) {
      return { status: 'done', reopened: false };
    }
    // Awaited: see the rationale on the evictLRU call site in doInitLbug below.
    await closeOne(repoId); // idle & changed → evict, then fall through to reopen the new file
  }

  return doInitLbug(repoId, dbPath, artifactOptions);
};

function sameArtifactOptions(a?: VectorPoolOptions, b?: VectorPoolOptions): boolean {
  // Both same-path opens and new links run this check under withPoolLock.
  // Only adaptive callers may reuse a different size. Explicit reservations
  // and execution thread counts must still match exactly.
  const adaptive = a?.aggregateBudgetBytes !== undefined && b?.aggregateBudgetBytes !== undefined;
  return (
    a?.kind === b?.kind &&
    a?.threads === b?.threads &&
    (adaptive || a?.bufferPoolBytes === b?.bufferPoolBytes)
  );
}

/** Validate every retained path before sharing a native handle. No content
 * hash or copy: sealed files can be pinned by hard links without extra pools.
 * An unavailable inode identity falls back to the existing path isolation. */
async function vectorDatabaseKey(dbPath: string): Promise<string> {
  const stat = await fs.lstat(dbPath, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink())
    throw new Error('Vector artifact must be a regular file');
  for (const suffix of ['.wal', '.shadow']) {
    try {
      const sidecar = await fs.lstat(dbPath + suffix);
      if (sidecar.size || !sidecar.isFile() || sidecar.isSymbolicLink())
        throw new Error('Published vector artifact has unfinished native writes');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  // NUL cannot occur in a filesystem path, so these keys cannot collide with
  // the graph cache. ctime changes when another hard link is added; mtime does not.
  return typeof stat.ino === 'bigint' &&
    stat.ino > 0n &&
    typeof stat.dev === 'bigint' &&
    stat.dev > 0n
    ? `vector\0${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`
    : `vector\0path\0${dbPath}`;
}

/** Called after vectorDatabaseKey validates the immutable file and sidecars.
 * Readers never quarantine, replay, or repair their writer's sidecars. */
async function openVectorReadOnlyDatabase(
  dbPath: string,
  options: VectorPoolOptions,
): Promise<lbug.Database> {
  silenceStdout();
  let db: lbug.Database | undefined;
  try {
    db = createLbugDatabase(lbug, toNativeSafePath(dbPath), {
      readOnly: true,
      bufferPoolBytes: options.bufferPoolBytes,
    });
    await db.init();
    return db;
  } catch (error) {
    // No native reader was initialized. Ladybug's close() can rethrow the
    // rejected init promise forever, so it cannot serve as a release receipt.
    if (db) await db.close().catch(() => {});
    throw error;
  } finally {
    restoreStdout();
  }
}

/**
 * Internal init — creates DB, pre-warms connections, loads FTS, then registers pool.
 * Pool entry is registered LAST so concurrent executeQuery calls see either
 * "not initialized" (and throw) or a fully ready pool — never a half-built one.
 */
async function doInitLbug(
  repoId: string,
  dbPath: string,
  artifactOptions?: VectorPoolOptions,
): Promise<InitLbugAttempt> {
  // Check if database exists
  try {
    await fs.stat(dbPath);
  } catch {
    throw new Error(`LadybugDB not found at ${dbPath}. Run: gitnexus analyze`);
  }

  // Validate the incoming vector path before eviction so a hard link can
  // share the last resident reference even after a RAM limit reduction.
  const vectorKey = artifactOptions ? await vectorDatabaseKey(dbPath) : undefined;
  const cacheKey = vectorKey ?? dbPath;
  if (artifactOptions) {
    await retryVectorCloses();
    if (dbCache.get(cacheKey)?.refCount === 0)
      throw new Error('Vector buffer pool release is still pending');
  }

  // Awaited: without this, the connection opened just below could race the
  // checkpoint from the LRU victim's still-in-flight close (see evictLRU /
  // closeOne). The caller holds withPoolLock for this attempt, so this await
  // only covers this call's own evict-then-reopen — not other callers.
  // Lock-retry re-enters this function after sleeping *outside* the mutex.
  // evictLRU is a no-op unless the pool is full again (another repo may have
  // taken the slot we freed on a prior attempt). Skipping it on retry would
  // let a 6th native open race a still-resident victim's checkpoint.
  await evictLRU(artifactOptions?.kind, vectorKey);

  // Immutable vector aliases share the reservation even when their checkout
  // paths differ. Graph databases retain their existing path-based lifecycle.
  let shared = dbCache.get(cacheKey);
  if (shared && !sameArtifactOptions(shared.artifactOptions, artifactOptions))
    throw new Error('A shared database has a different resource reservation');
  if (shared && !shared.external && shared.dbIdentity) {
    // #2614 F2: a cached read-only Database is keyed by dbPath and shared across
    // pool consumers. If the on-disk index was rebuilt/swapped (new inode) while
    // ANOTHER consumer still holds this handle (refCount kept it alive), reusing
    // it serves a superseded index. Unreachable via the MCP backend (one
    // consumer per lbugPath ⇒ refCount hits 0 ⇒ closeOne reopens fresh); a
    // complete fix needs per-inode handles rather than a dbPath-keyed cache.
    // Surface it so the corner is observable instead of silently stale.
    const current = await statDbIdentity(dbPath);
    if (dbIdentityChanged(shared.dbIdentity, current)) {
      realStderrWrite(
        `GitNexus: reusing a shared read-only handle for ${dbPath} whose on-disk ` +
          `index was rebuilt while another consumer holds it — results may be stale ` +
          `until that consumer releases it.\n`,
      );
    }
  }
  if (!shared) {
    if (artifactOptions?.aggregateBudgetBytes !== undefined) {
      await admitVectorReader(
        artifactOptions.bufferPoolBytes,
        artifactOptions.aggregateBudgetBytes,
      );
    }
    // Open in read-only mode — MCP server never writes to the database.
    // This allows multiple MCP server instances to read concurrently, and
    // avoids lock conflicts when `gitnexus analyze` is writing. This attempt
    // is one native open; lock-retry backoff lives in initLbug.
    const effectiveDbPath = toNativeSafePath(dbPath);
    try {
      const db = artifactOptions
        ? await openVectorReadOnlyDatabase(dbPath, artifactOptions)
        : await openReadOnlyDatabase(dbPath, effectiveDbPath);
      shared = {
        db,
        refCount: 0,
        ftsLoaded: false,
        dbIdentity: await statDbIdentity(dbPath),
        artifactOptions,
      };
      dbCache.set(cacheKey, shared);
    } catch (err: unknown) {
      // Marked like reserved-lane query errors: the env knob does not resize
      // the reservation, so an outer read-only wrapper must not blame it.
      if (artifactOptions) {
        const reservedError =
          err instanceof Error ? err : new Error(thrownMessage(err), { cause: err });
        throw keepPoolErrorAsIs(reservedError);
      }
      const { engine, diagnostic, nativeError } = pooledOpenErrorText(err);
      const lastError = nativeError ?? new Error(engine, { cause: err });

      // Not retryable: the on-disk file's storage version doesn't change
      // on its own. Fail immediately with an actionable message.
      throwIfStorageVersionMismatch(lastError);
      if (err instanceof FtsReaderUnrepairableError) {
        throw err;
      }

      if (isWalCorruptionError(lastError)) {
        try {
          const db = await tryQuarantineAndReopen(dbPath, repoId);
          shared = {
            db,
            refCount: 0,
            ftsLoaded: false,
            dbIdentity: await statDbIdentity(dbPath),
          };
          dbCache.set(cacheKey, shared);
        } catch (retryErr) {
          throw new Error(
            `LadybugDB WAL corruption detected for ${repoId}. ${WAL_RECOVERY_SUGGESTION} ` +
              `(${retryErr instanceof Error ? retryErr.message : String(retryErr)})`,
          );
        }
      }

      if (!shared) {
        if (
          lastError.message.startsWith('LadybugDB checkpoint sidecar is missing') ||
          lastError.message.startsWith('LadybugDB checkpoint sidecar is present but unreachable') ||
          lastError.message.startsWith('GitNexus could not move the LadybugDB WAL sidecar') ||
          isMissingShadowSidecarError(lastError)
        ) {
          throw lastError;
        }
        if (isLbugLockContentionError(lastError, effectiveDbPath)) {
          return { status: 'retry', error: lastError, effectiveDbPath };
        }
        throw ladybugUnavailableError(
          repoId,
          lastError,
          effectiveDbPath,
          process.platform,
          err,
          diagnostic,
        );
      }
    }
  }

  shared.refCount++;
  const db = shared.db;

  // Pre-create the full pool upfront so createConnection() (which silences
  // stdout) is never called lazily during active query execution.
  // Mark preWarmActive so the watchdog timer doesn't interfere.
  preWarmActive = true;
  const available: lbug.Connection[] = [];
  try {
    for (let i = 0; i < MAX_CONNS_PER_REPO; i++) {
      const connection = createConnection(db);
      available.push(connection);
      if (artifactOptions) await connection.setMaxNumThreadForExec(artifactOptions.threads);
    }
  } catch (error) {
    await Promise.allSettled(available.map((connection) => connection.close()));
    shared.refCount--;
    if (shared.refCount === 0) {
      if (shared.external) dbCache.delete(cacheKey);
      else await closeOwnedDatabase(cacheKey, shared);
    }
    throw error;
  } finally {
    preWarmActive = false;
  }

  // Load FTS extension once per shared Database.
  // Done BEFORE pool registration so no concurrent checkout can grab
  // the connection while the async FTS load is in progress.
  // policy: 'load-only' — the read pool must never trigger a network
  // install; analyze owns extension installation. If LOAD fails, search
  // features degrade gracefully and the user-facing query path proceeds.
  if (!artifactOptions && !shared.ftsLoaded) {
    shared.ftsLoaded = await loadFTSExtension(available[0], { policy: 'load-only' });
  }
  // Register pool entry only after all connections are pre-warmed and FTS is
  // loaded.  Concurrent executeQuery calls see either "not initialized"
  // (and throw cleanly) or a fully ready pool — never a half-built one.
  // Keep the opened SharedDB identity: another consumer may still hold an
  // older native handle after the file at dbPath has been replaced.
  const dbIdentity = shared.dbIdentity ?? null;
  pool.set(repoId, {
    db,
    available,
    checkedOut: 0,
    waiters: [],
    lastUsed: Date.now(),
    dbPath,
    dbCacheKey: cacheKey,
    dbIdentity,
    closed: false,
    artifactOptions: shared.artifactOptions,
  });
  ensureIdleTimer();
  traceRss('init', repoId);
  return { status: 'done', reopened: true };
}

/**
 * Initialize a pool entry from a pre-existing Database object.
 *
 * Used in tests to avoid the writable→close→read-only cycle that crashes
 * on macOS due to N-API destructor segfaults.  The pool adapter reuses
 * the core adapter's writable Database instead of opening a new read-only one.
 *
 * The Database is registered in the shared dbCache so closeOne() decrements
 * the refCount correctly.  If the Database is already cached (e.g. another
 * repoId already injected it), the existing entry is reused.
 */
export async function initLbugWithDb(
  repoId: string,
  existingDb: lbug.Database,
  dbPath: string,
): Promise<void> {
  return withPoolLock(() => initLbugWithDbInner(repoId, existingDb, dbPath));
}

async function initLbugWithDbInner(
  repoId: string,
  existingDb: lbug.Database,
  dbPath: string,
): Promise<void> {
  const existing = pool.get(repoId);
  if (existing) {
    existing.lastUsed = Date.now();
    return;
  }

  // Register in dbCache with external: true so other initLbug() calls
  // for the same dbPath reuse this Database instead of trying to open
  // a new one (which would fail with a file lock error).
  // closeOne() respects the external flag and skips db.close().
  let shared = dbCache.get(dbPath);
  if (!shared) {
    shared = { db: existingDb, refCount: 0, ftsLoaded: false, external: true };
    dbCache.set(dbPath, shared);
  }
  shared.refCount++;

  const available: lbug.Connection[] = [];
  preWarmActive = true;
  try {
    for (let i = 0; i < MAX_CONNS_PER_REPO; i++) {
      available.push(createConnection(existingDb));
    }
  } finally {
    preWarmActive = false;
  }

  // Load FTS extension if not already loaded on this Database.
  // policy: 'load-only' — same contract as initLbug above; the read pool
  // must not block on a network install during query execution.
  if (!shared.ftsLoaded) {
    shared.ftsLoaded = await loadFTSExtension(available[0], { policy: 'load-only' });
  }
  pool.set(repoId, {
    db: existingDb,
    available,
    checkedOut: 0,
    waiters: [],
    lastUsed: Date.now(),
    dbPath,
    // Injected/external DB (tests) — not tracked for rebuild invalidation.
    dbIdentity: null,
    closed: false,
  });
  ensureIdleTimer();
  traceRss('init', repoId);
}

/**
 * Lazily load VECTOR for a semantic query.
 *
 * Exact graph reads never call this function, so opening their read pool does
 * not probe or warn about an optional extension they do not use. The promise
 * lives on SharedDB because extension scope is per Database, and also joins
 * concurrent first semantic requests onto one LOAD attempt.
 */
export async function ensureVectorExtension(repoId: string): Promise<boolean> {
  const entry = pool.get(repoId);
  if (!entry) {
    throw new Error(`LadybugDB not initialized for repo "${repoId}". Call initLbug first.`);
  }

  const shared = dbCache.get(entry.dbCacheKey ?? entry.dbPath);
  if (!shared) {
    throw new Error(`LadybugDB shared handle is unavailable for repo "${repoId}".`);
  }
  if (shared.vectorLoaded) return true;
  if (shared.vectorLoadPromise) return shared.vectorLoadPromise;

  const loadAttempt = (async () => {
    const conn = await checkout(entry);
    try {
      const loaded = await loadVectorExtension(conn, { policy: 'load-only' });
      shared.vectorLoaded = loaded;
      return loaded;
    } finally {
      checkin(entry, conn);
    }
  })();
  const cachedAttempt = loadAttempt.catch((err) => {
    // A transient checkout/load failure must not poison this Database for the
    // rest of its lifetime. Keep resolved false cached, but let a later
    // semantic request retry a rejected attempt.
    if (shared.vectorLoadPromise === cachedAttempt) {
      shared.vectorLoadPromise = undefined;
    }
    throw err;
  });
  shared.vectorLoadPromise = cachedAttempt;

  return shared.vectorLoadPromise;
}

/**
 * Detect an actual VECTOR procedure call without treating source text stored in
 * Cypher literals or comments as executable syntax.
 */
function callsVectorIndex(cypher: string): boolean {
  if (!/QUERY_VECTOR_INDEX/i.test(cypher)) return false;

  let code = '';
  let state: 'code' | 'single' | 'double' | 'backtick' | 'line-comment' | 'block-comment' = 'code';
  let backtickIdentifier = '';

  for (let i = 0; i < cypher.length; i++) {
    const ch = cypher[i];
    const next = cypher[i + 1];

    if (state === 'code') {
      if (ch === "'" || ch === '"' || ch === '`') {
        state = ch === "'" ? 'single' : ch === '"' ? 'double' : 'backtick';
        if (state === 'backtick') backtickIdentifier = '';
        code += ' ';
      } else if (ch === '/' && next === '/') {
        state = 'line-comment';
        code += '  ';
        i++;
      } else if (ch === '/' && next === '*') {
        state = 'block-comment';
        code += '  ';
        i++;
      } else {
        code += ch;
      }
      continue;
    }

    if (state === 'line-comment') {
      if (ch === '\n' || ch === '\r') {
        state = 'code';
        code += ch;
      } else {
        code += ' ';
      }
      continue;
    }

    if (state === 'block-comment') {
      if (ch === '*' && next === '/') {
        state = 'code';
        code += '  ';
        i++;
      } else {
        code += ch === '\n' || ch === '\r' ? ch : ' ';
      }
      continue;
    }

    if (state === 'backtick') {
      if (ch === '`' && next === '`') {
        backtickIdentifier += '`';
        code += '  ';
        i++;
      } else if (ch === '`') {
        state = 'code';
        code +=
          backtickIdentifier.toUpperCase() === 'QUERY_VECTOR_INDEX' ? 'QUERY_VECTOR_INDEX' : ' ';
      } else if (ch === '\\' && next !== undefined) {
        backtickIdentifier += next;
        code += '  ';
        i++;
      } else {
        backtickIdentifier += ch;
        code += ch === '\n' || ch === '\r' ? ch : ' ';
      }
      continue;
    }

    if (ch === '\\') {
      code += ' ';
      if (next !== undefined) {
        code += next === '\n' || next === '\r' ? next : ' ';
        i++;
      }
      continue;
    }

    const closesLiteral = (state === 'single' && ch === "'") || (state === 'double' && ch === '"');
    if (closesLiteral) state = 'code';
    code += ch === '\n' || ch === '\r' ? ch : ' ';
  }

  return /\bCALL\s+QUERY_VECTOR_INDEX\s*\(/i.test(code);
}

/**
 * Checkout a connection from the pool.
 * Returns an available connection, or creates a new one if under the cap.
 * If all connections are busy and at cap, queues the caller until one is returned.
 */
function checkout(entry: PoolEntry): Promise<lbug.Connection> {
  // Fast path: grab an available connection
  if (entry.available.length > 0) {
    entry.checkedOut++;
    return Promise.resolve(entry.available.pop()!);
  }

  // Pool was pre-warmed to MAX_CONNS_PER_REPO during init.  If we're here
  // with fewer total connections, something leaked — surface the bug rather
  // than silently creating a connection (which would silence stdout mid-query).
  const totalConns = entry.available.length + entry.checkedOut;
  if (totalConns < MAX_CONNS_PER_REPO) {
    throw new Error(
      `Connection pool integrity error: expected ${MAX_CONNS_PER_REPO} ` +
        `connections but found ${totalConns} (${entry.available.length} available, ` +
        `${entry.checkedOut} checked out)`,
    );
  }

  // At capacity — queue the caller with a timeout.
  return new Promise<lbug.Connection>((resolve, reject) => {
    const waiter = {
      resolve: (conn: lbug.Connection) => {
        clearTimeout(timer);
        resolve(conn);
      },
      reject: (err: Error) => {
        clearTimeout(timer);
        reject(err);
      },
    };
    const timer = setTimeout(() => {
      const idx = entry.waiters.indexOf(waiter);
      if (idx !== -1) entry.waiters.splice(idx, 1);
      waiter.reject(
        new Error(
          `Connection pool exhausted: timed out after ${WAITER_TIMEOUT_MS}ms waiting for a free connection`,
        ),
      );
    }, WAITER_TIMEOUT_MS);
    entry.waiters.push(waiter);
  });
}

/**
 * Return a connection to the pool after use.
 * If the pool entry was closed while the connection was checked out (e.g.
 * LRU eviction), close the orphaned connection instead of returning it.
 * If there are queued waiters, hand the connection directly to the next one
 * instead of putting it back in the available array (avoids race conditions).
 */
function checkin(entry: PoolEntry, conn: lbug.Connection): void {
  if (entry.closed) {
    // Pool entry was deleted during checkout — close the orphaned connection
    conn.close().catch(() => {});
    return;
  }
  if (entry.waiters.length > 0) {
    // Hand directly to the next waiter — no intermediate available state
    const waiter = entry.waiters.shift()!;
    waiter.resolve(conn);
  } else {
    entry.checkedOut--;
    entry.available.push(conn);
  }
}

/**
 * Execute a query on a specific repo's connection pool.
 * Automatically checks out a connection, runs the query, and returns it.
 */
/** Race a promise against a timeout */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Guarded by `executeParameterized` below — this is a pure delegation, and
// warning here too would double-report the same query text (#2915).
export const executeQuery = async (repoId: string, cypher: string): Promise<any[]> => {
  return await executeParameterized(repoId, cypher, {});
};

/**
 * Execute a parameterized query on a specific repo's connection pool.
 * Uses prepare/execute pattern to prevent Cypher injection.
 */
export const executeParameterized = async (
  repoId: string,
  cypher: string,
  params: Record<string, any>,
): Promise<any[]> => {
  // A `.length` compare on text we already hold — runs before the pool lookup so
  // a query built by splicing a caller-sized list names itself even when the
  // repo is not initialized. Never throws (#2915).
  warnIfQueryTextUnbounded(cypher, `pool executeParameterized (repo "${repoId}")`, (message) =>
    poolSidecarLogger.warn(message),
  );

  let entry = pool.get(repoId);
  if (!entry) {
    throw new Error(`LadybugDB not initialized for repo "${repoId}". Call initLbug first.`);
  }

  // Exact reads must not pay for VECTOR, but an explicit raw vector procedure
  // call is a semantic read. Preflight before taking the query connection:
  // ensureVectorExtension performs its own checkout, so holding one here could
  // make a saturated pool wait for a connection that every caller is holding.
  // A load rejection must not replace the query's own diagnostic.
  if (callsVectorIndex(cypher)) {
    await ensureVectorExtension(repoId).catch(() => false);

    // The preflight suspends, so close/re-init may replace the pool entry.
    // Re-read it before checkout to avoid querying through a stale handle.
    entry = pool.get(repoId);
    if (!entry) {
      throw new Error(
        `LadybugDB connection pool closed for repo "${repoId}" (re-init/teardown); retry the query.`,
      );
    }
  }

  const conn = await checkout(entry);
  entry.lastUsed = Date.now();
  silenceStdout();
  activeQueryCount++;
  const guardToken = queryMemoryGuard.begin(cypher);
  let rowCount: number | undefined;
  let queryResult: lbug.QueryResult | lbug.QueryResult[] | undefined;
  const deadline = performance.now() + QUERY_TIMEOUT_MS;
  const checkDeadline = () => {
    if (performance.now() >= deadline) {
      throw new Error(`Query timed out after ${QUERY_TIMEOUT_MS}ms`);
    }
  };
  const nativeQuery = (async () => {
    try {
      const stmt = await conn.prepare(cypher);
      checkDeadline();
      if (!stmt.isSuccess()) {
        const errMsg = await stmt.getErrorMessage();
        throw new Error(`Prepare failed: ${errMsg}`);
      }
      queryResult = await conn.execute(stmt, params);
      checkDeadline();
      const result = Array.isArray(queryResult) ? queryResult[0] : queryResult;
      const rows = await result.getAll();
      rowCount = rows.length;
      return rows;
    } catch (err) {
      if (isReadOnlyDbError(err)) {
        // Preserve the native error as `cause` so the original frame/message is
        // not lost behind the friendly read-only message (#2068 follow-up).
        throw new Error('Write operations are not allowed. The pool adapter is read-only.', {
          cause: err,
        });
      }
      // An explicit reservation (the vector lane) is not resized by the env
      // knob the remedy names. Mark its errors so an outer read-only withLbugDb
      // leaves them alone too.
      throw entry.artifactOptions ? withReservedPoolError(err) : withReadBufferPoolRemedy(err);
    } finally {
      // Close the native QueryResult cursor(s) before returning the connection —
      // getAll() drains rows but does not release the native cursor, so without
      // this the cursor leaks for the connection's lifetime (#2068 follow-up).
      // Best-effort via the shared helper; never masks the query result or a real
      // error.
      if (queryResult) await closeQueryResults(queryResult);
      queryMemoryGuard.end(guardToken, rowCount);
      activeQueryCount--;
      restoreStdout();
      checkin(entry, conn);
    }
  })();
  // A JS timeout cannot cancel native work. Keep its guard, cursor and checked-out
  // connection until that work settles, including results delivered after timeout.
  return withTimeout(nativeQuery, QUERY_TIMEOUT_MS, 'Query');
};

/**
 * Close one or all repo pools.
 * If repoId is provided, close only that repo's connections.
 * If omitted, close all repos.
 */
export const closeLbug = async (repoId?: string): Promise<void> => {
  if (repoId) {
    // Locked: closeOne now deletes the pool entry before its awaited
    // db.close() finishes, so an unlocked call here could race a concurrent
    // initLbug(repoId, ...) — that init could acquire the lock right after
    // the delete, see no cached entry, and start opening a fresh connection
    // while this close's checkpoint is still in flight, reopening the exact
    // race withPoolLock exists to close (review finding on PR #3189).
    // Awaited: closeOne is now async (see evictLRU's rationale); callers of
    // closeLbug rely on pool.delete() having already run — e.g. isLbugReady()
    // returning false — by the time this promise resolves.
    await withPoolLock(() => closeOne(repoId));
    return;
  }

  // Locked for the same reason as the per-repoId branch above, plus: without
  // this, an initLbug that runs while this loop is mid-await (closeOne
  // yields during the native close) can register a fresh pool entry after
  // `pool.keys()` was already snapshotted, so a caller expecting closeLbug()
  // to mean "pool is now empty" would find that new entry still resident
  // (review finding on PR #3187).
  await withPoolLock(async () => {
    await retryVectorCloses();
    for (const id of [...pool.keys()]) {
      await closeOne(id);
    }
  });

  if (idleTimer) {
    clearInterval(idleTimer);
    idleTimer = null;
  }
};

/**
 * Check if a specific repo's pool is active
 */
export const isLbugReady = (repoId: string): boolean => pool.has(repoId);
