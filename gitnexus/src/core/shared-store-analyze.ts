/**
 * Analyze-side operations for the shared sibling store (#3352).
 *
 * A shared checkout slot is in one of two states:
 *   - pointer: metadata records `graphPath` (a commit graph in the store);
 *              the slot has no graph of its own.
 *   - private: the slot owns `<slot>/lbug`; no `graphPath`.
 *
 * Analyze always writes the private path. `ensurePrivateSharedGraph` turns a
 * pointer into a private copy just before the first graph open/write, so a
 * clean checkout that hits the up-to-date fast path copies nothing.
 * `publishSharedGraph` runs after a successful analyze: a clean checkout at
 * HEAD moves its private graph into `commits/` (or drops it when that commit
 * graph already exists) and becomes a pointer again. Commit graphs are never
 * written after publish.
 */

import { createHash, randomUUID } from 'crypto';
import { graphCompactionReason } from './incremental/compaction-policy.js';
import { capturePrivateGraph, copyPrivateGraph } from './lbug/db-identity.js';
import { processDetectionCoverageStatus } from './ingestion/process-detection-budget.js';
import { existsSync, constants as fsConstants } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { writeFileAtomic } from '../storage/fs-atomic.js';
import { acquireIndexLock } from '../storage/index-lock.js';
import {
  commitDistanceToHead,
  getRemoteUrl,
  hasGitDir,
  isWorkingTreePristine,
} from '../storage/git.js';
import {
  canonicalizePath,
  findRegistryEntryByRepoPath,
  readRegistry,
  registerRepo,
  registryPathEquals,
  resolveRegistryEntry,
  saveMeta,
  type RegistryEntry,
} from '../storage/repo-manager.js';
import { isMissingFilesystemError, loadMeta, type RepoMeta } from '../storage/repo-meta.js';
import { retainSharedVectorArtifact } from '../storage/shared-vector-artifact.js';
import { selectVectorGeneration } from '../storage/vector-generation.js';
import {
  cloneStoreKey,
  commitGraphDir,
  resolveGraphPath,
  resolveGraphWritePath,
  resolveSharedStore,
  sharedStoreLayout,
  storeRootOfCheckoutSlot,
  type SharedStoreLayout,
} from '../storage/shared-store.js';
import {
  acquireSharedMemberRetirement,
  GRAPH_CLONE_MARKER,
  type GraphCloneKind,
  reclaimAfterSlotRemoval,
  reclaimSharedStoreLocked,
  removeSharedStorePointer,
  withStoreLock,
  writeSharedStorePointer,
} from '../storage/shared-store-lifecycle.js';
import { GITNEXUS_DIR, INDEX_METADATA_FILE, LBUG_DIRECTORY } from '../storage/storage-constants.js';
import { wipeLbugDbFiles } from './lbug/lbug-adapter.js';
import { inspectLbugSidecars } from './lbug/sidecar-recovery.js';
import { getExactScanLimit } from './platform/capabilities.js';

type Log = (msg: string) => void;

/**
 * Fields that differ between checkouts or runs of the same content and
 * settings. Everything else in the metadata — schema fingerprint, analysis
 * features, capabilities, retention, runner identity, PDG and process
 * settings — must match for two checkouts to share a graph. A denylist fails
 * safe: an unexpected per-run field only prevents sharing, never mixes graphs.
 */
const FEATURE_KEY_EXCLUDED = new Set<string>([
  'repoPath',
  'storagePath',
  'graphPath',
  'lastCommit',
  'indexedAt',
  'branch',
  'remoteUrl',
  'fileHashes',
  'cacheKeys',
  'incrementalInProgress',
  'graphCompaction',
  'embeddingCheckpoint',
  'stats',
]);

/** Fields that describe one checkout; stripped from a published commit graph's metadata. */
const CHECKOUT_FIELDS = ['repoPath', 'storagePath', 'graphPath', 'branch', 'incrementalInProgress'];

const stableStringify = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
};

/** Hash of every graph-affecting metadata field (see FEATURE_KEY_EXCLUDED). */
export const featureKeyOf = (meta: RepoMeta): string => {
  const kept: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (!FEATURE_KEY_EXCLUDED.has(k)) kept[k] = v;
  }
  // Each analysis assigns a fresh ID, including a compaction of the same graph.
  // Only normalize matching, certified IDs. Keep the limits and counters in the key.
  const coverage = meta.processDetection?.coverage;
  if (coverage && processDetectionCoverageStatus(meta).status !== 'unknown') {
    kept.processGraphGeneration = { ...meta.processGraphGeneration, id: undefined };
    kept.processDetection = {
      ...meta.processDetection,
      coverage: { ...coverage, generation: undefined },
    };
  }
  if (hasSeparateGraphGeneration(meta)) {
    // Logical IDs and separate vector work do not change the graph's facts.
    // Keep all unknown generation/capability fields in the denylist hash.
    const generation: Record<string, unknown> = { ...meta.graphGeneration };
    delete generation.id;
    kept.graphGeneration = generation;
    for (const key of ['embeddingJob', 'vectorGeneration', 'legacyVectorSource', 'embeddingDims'])
      delete kept[key];
    if (meta.capabilities) {
      const capabilities: Record<string, unknown> = { ...meta.capabilities };
      delete capabilities.vectorSearch;
      kept.capabilities = capabilities;
    }
  } else {
    // Legacy embeddings still live inside the graph database.
    kept.hasEmbeddings = (meta.stats?.embeddings ?? 0) > 0;
  }
  return createHash('sha256').update(stableStringify(kept)).digest('hex').slice(0, 16);
};

function hasSeparateGraphGeneration(meta: RepoMeta): boolean {
  const generation = meta.graphGeneration;
  return (
    generation?.version === 1 &&
    /^[a-f0-9]{32}$/.test(generation.id) &&
    /^[a-f0-9]{64}$/.test(generation.coveredContent)
  );
}

/** Share completed immutable files only. The original slot keeps its mutable
 * job and receipts; siblings never inherit ownership of that paid work. */
async function retainSharedMetadata(
  source: string,
  destination: string,
  meta: RepoMeta,
  allowCopy = false,
): Promise<RepoMeta> {
  if (
    !meta.graphGeneration &&
    !meta.embeddingJob &&
    !meta.embeddingCheckpoint &&
    !meta.vectorGeneration &&
    !meta.legacyVectorSource
  )
    return { ...meta };
  if (!hasSeparateGraphGeneration(meta))
    throw new Error('Cannot share an unverified logical graph generation');
  const exported = { ...meta };
  delete exported.embeddingJob;
  delete exported.embeddingCheckpoint;
  delete exported.legacyVectorSource;
  const selected = selectVectorGeneration(
    source,
    exported,
    resolveGraphPath(source),
    Number.MAX_SAFE_INTEGER,
  );
  const vector = meta.vectorGeneration;
  const active = meta.embeddingJob?.artifactIdentity ?? meta.embeddingJob?.identity;
  const completed =
    vector &&
    active !== (vector.artifactIdentity ?? vector.identity) &&
    (selected.kind === 'ready' ||
      (selected.kind === 'unavailable' && selected.reason === 'embeddings-empty'));
  if (completed) {
    await retainSharedVectorArtifact(source, destination, vector, allowCopy);
  } else {
    delete exported.vectorGeneration;
    delete exported.embeddingDims;
  }
  exported.stats = { ...meta.stats, embeddings: completed ? vector.chunks : 0 };
  if (meta.capabilities) {
    const exactScanLimit = meta.capabilities.vectorSearch?.exactScanLimit ?? getExactScanLimit();
    const readable =
      completed &&
      vector.chunks > 0 &&
      (vector.indexKind === 'hnsw' || vector.chunks <= exactScanLimit);
    exported.capabilities = {
      ...meta.capabilities,
      vectorSearch: {
        provider: completed && vector.indexKind === 'hnsw' ? 'ladybugdb-vector' : 'exact-scan',
        status: readable
          ? vector.indexKind === 'hnsw'
            ? 'vector-index'
            : 'exact-scan'
          : 'unavailable',
        exactScanLimit,
        coverage: completed
          ? vector.graphGeneration === meta.graphGeneration?.id
            ? 'current'
            : 'preserved'
          : 'unknown',
        ...(!readable
          ? {
              reason:
                completed && vector.chunks ? 'vector-index-pending' : 'embeddings-unavailable',
            }
          : {}),
        ...(completed ? { sourceGraphGeneration: vector.graphGeneration } : {}),
      },
    };
  }
  return exported;
}

/** Commit metadata intentionally omits checkout-only required RepoMeta fields. */
function commitMetadata(meta: RepoMeta): RepoMeta {
  const result: Record<string, unknown> = { ...meta };
  for (const field of CHECKOUT_FIELDS) delete result[field];
  return result as unknown as RepoMeta;
}

const exists = (p: string): Promise<boolean> =>
  fs.access(p).then(
    () => true,
    () => false,
  );

/**
 * Copy a graph file to `dest` via a unique `lbug.new.<id>` temp (swept by the
 * slot lock if this process dies mid-copy), cloning copy-on-write where the
 * filesystem supports it (APFS, btrfs, XFS with reflink). A clone shares every
 * unchanged page with the source, so a private graph costs only what the
 * checkout's edits rewrite; elsewhere it is a full copy. Which one happened is
 * recorded next to `dest` for `status`. On failure the temp is removed and
 * the error thrown.
 */
const cloneGraphFile = async (source: string, dest: string): Promise<void> => {
  const tmp = `${dest}.new.${randomUUID()}`;
  try {
    let kind: GraphCloneKind = 'copy-on-write';
    try {
      await fs.copyFile(source, tmp, fsConstants.COPYFILE_FICLONE_FORCE);
    } catch {
      kind = 'copy';
      await fs.copyFile(source, tmp);
    }
    await fs.rename(tmp, dest);
    await fs.writeFile(path.join(path.dirname(dest), GRAPH_CLONE_MARKER), kind);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
};

interface CommitGraph {
  dir: string;
  commit: string;
  meta: RepoMeta;
}

const listCommitGraphs = async (layout: SharedStoreLayout): Promise<CommitGraph[]> => {
  let names: string[];
  try {
    names = await fs.readdir(layout.commitsDir);
  } catch {
    return [];
  }
  const graphs: CommitGraph[] = [];
  for (const name of names) {
    const match = /^([0-9a-f]{7,64})-([0-9a-f]{8,64})$/.exec(name);
    if (!match) continue;
    const dir = path.join(layout.commitsDir, name);
    const meta = await loadMeta(dir);
    if (!meta || !(await exists(path.join(dir, LBUG_DIRECTORY)))) continue;
    graphs.push({ dir, commit: match[1], meta });
  }
  return graphs;
};

/**
 * Pick the commit graph to seed a new checkout slot from: the one at HEAD,
 * else the ancestor with the fewest commits to HEAD. Ties go to the most
 * recently indexed graph.
 * ponytail: one `git` call pair per commit graph; fine for tens of graphs,
 * batch through `git rev-list` if stores grow to hundreds.
 */
const pickSeed = (
  repoPath: string,
  graphs: CommitGraph[],
): { graph: CommitGraph; distance: number } | null => {
  let best: { graph: CommitGraph; distance: number } | null = null;
  for (const graph of graphs) {
    const distance = commitDistanceToHead(repoPath, graph.commit);
    if (distance === null) continue;
    const better =
      !best ||
      distance < best.distance ||
      (distance === best.distance && graph.meta.indexedAt > best.graph.meta.indexedAt);
    if (better) best = { graph, distance };
  }
  return best;
};

/**
 * Copy a repository-local index (`<checkout>/.gitnexus`) into an empty slot
 * as its private graph. Used before the store has any commit graph: the main
 * checkout was indexed before its first worktree existed, or a worktree still
 * has its pre-store index. The source is left untouched (R12). Returns false
 * when the source is missing, not an ancestor of HEAD, busy, or not
 * consolidated.
 */
const seedFromLocalIndex = async (
  slot: string,
  repoPath: string,
  source: string,
  log: Log,
): Promise<boolean> => {
  let sourceGraph = resolveGraphPath(source);
  const usable = (m: RepoMeta | null): m is RepoMeta =>
    !!m &&
    !m.incrementalInProgress &&
    !!m.lastCommit &&
    commitDistanceToHead(repoPath, m.lastCommit) !== null;
  if (!usable(await loadMeta(source)) || !(await exists(sourceGraph))) return false;
  let lock;
  try {
    lock = await acquireIndexLock(source, { timeoutMs: 2_000 });
  } catch {
    return false; // another analyze is writing it; seed from scratch instead
  }
  let meta: RepoMeta;
  try {
    if (lock.lockFree) return false;
    // Re-read under the lock: an analyze that finished while this waited
    // rewrote both, and the copied graph must match the saved metadata.
    const locked = await loadMeta(source);
    if (!usable(locked)) return false;
    sourceGraph = resolveGraphPath(source);
    if ((await inspectLbugSidecars(sourceGraph)).kind !== 'clean') return false;
    if (
      (locked.embeddingJob ||
        locked.embeddingCheckpoint ||
        locked.embeddingDeferred ||
        locked.legacyVectorSource) &&
      registryPathEquals(canonicalizePath(locked.repoPath), canonicalizePath(repoPath))
    )
      throw new Error(
        "Finish or explicitly drop this checkout's pending or legacy embedding work in its original storage before shared-store adoption",
      );
    // Legacy checkpoints can mark partial vectors or reference a separate recovery
    // graph. Neither can be certified by copying only the current graph to a sibling.
    // Deferred embeddings are still owed to this checkout, so they block seeding too.
    // A node-limit skip (`embeddingSkipped`) owes nothing and does not.
    if (locked.embeddingCheckpoint || locked.embeddingDeferred) return false;
    await fs.mkdir(slot, { recursive: true });
    meta = await retainSharedMetadata(source, slot, locked, true);
    try {
      await cloneGraphFile(sourceGraph, path.join(slot, LBUG_DIRECTORY));
    } catch (err) {
      log(`Shared store: could not copy ${sourceGraph} (${(err as Error).message}).`);
      return false;
    }
  } finally {
    lock.release();
  }
  // A local index may hold uncommitted edits from when it was built. Clearing
  // lastCommit forces the next run through the file-hash diff, which rewrites
  // any file whose content differs, instead of trusting the up-to-date path.
  const seeded: RepoMeta = { ...meta, repoPath, storagePath: slot, lastCommit: '' };
  delete seeded.graphPath;
  await saveMeta(slot, seeded);
  log(`Shared store: seeded from the local index at ${source}.`);
  return true;
};

/**
 * Seed a slot that has no metadata so the run that follows is up to date or
 * incremental instead of a full build. Preference order:
 *   1. a pointer to the store's commit graph nearest to HEAD;
 *   2. a copy of this checkout's own repository-local index;
 *   3. a copy of the main checkout's repository-local index.
 * Caller holds the slot's index lock.
 */
export const seedSharedSlot = async (
  layout: SharedStoreLayout,
  repoPath: string,
  log: Log,
  canReuseGraph: (meta: RepoMeta) => boolean = () => true,
): Promise<void> => {
  if (await loadMeta(layout.checkoutSlot)) return;
  const picked = pickSeed(repoPath, await listCommitGraphs(layout));
  const seed = picked?.graph;
  // A commit graph matches its commit exactly, so a checkout showing exactly
  // that commit is up to date. Any other checkout gets an empty lastCommit,
  // like seedFromLocalIndex, so its next run hash-diffs.
  // Keep incompatible graphs as rebuild/embedding seeds, retaining their old
  // provenance, but never authorize current adoption from another parser.
  const upToDate =
    seed !== undefined &&
    picked?.distance === 0 &&
    isWorkingTreePristine(repoPath) &&
    canReuseGraph(seed.meta);
  // Record the pointer under the publish lock, where reclaim counts
  // references, so the graph cannot be deleted between the pick and the save.
  const pointed =
    seed &&
    (await withStoreLock(layout, 'publish', async () => {
      const graph = path.join(seed.dir, LBUG_DIRECTORY);
      if (!(await exists(graph))) return false;
      // Vector publication can advance this snapshot after pickSeed. Re-read
      // while the publish lock also prevents its source from being collected.
      const current = await loadMeta(seed.dir);
      if (!current) return false;
      await fs.mkdir(layout.checkoutSlot, { recursive: true });
      const retained = await retainSharedMetadata(seed.dir, layout.checkoutSlot, current);
      const meta: RepoMeta = {
        ...retained,
        repoPath,
        storagePath: layout.checkoutSlot,
        graphPath: graph,
        lastCommit: upToDate && canReuseGraph(current) ? current.lastCommit : '',
      };
      delete meta.incrementalInProgress;
      await saveMeta(layout.checkoutSlot, meta);
      return true;
    }));
  if (seed && pointed) {
    log(`Shared store: seeded from commit graph ${seed.commit.slice(0, 12)}.`);
    return;
  }
  const locals = [repoPath, layout.canonicalCheckout]
    .filter((p): p is string => p !== null)
    .map((p) => path.join(p, GITNEXUS_DIR));
  for (const source of new Set(locals)) {
    if (await seedFromLocalIndex(layout.checkoutSlot, repoPath, source, log)) return;
  }
};

/**
 * Prepare a private graph. A rebuild can retain the previous commit pointer
 * while it stages a replacement, including on an interrupted rebuild's retry.
 * Returns false when the pointed-at shared graph cannot be copied
 * (garbage-collected or unreadable): the slot's file hashes then describe a
 * graph that is not there, and the caller must do a full build. Caller holds
 * the slot's index lock.
 */
export const ensurePrivateSharedGraph = async (
  slot: string,
  log: Log,
  opts: { copy?: boolean; retainPointer?: boolean } = {},
): Promise<boolean> => {
  const own = resolveGraphWritePath(slot);
  const pointed = resolveGraphPath(slot);
  if (pointed === own) {
    // A stopped generation handoff can leave a second name in the store.
    // Detach before any writable open, even for an in-place update.
    if (
      path.basename(own) !== LBUG_DIRECTORY &&
      (await exists(own)) &&
      (await fs.lstat(own)).nlink > 1
    )
      await cloneGraphFile(own, own);
    return true;
  }
  const meta = await loadMeta(slot);
  if (!meta) return true;
  if (opts.copy === false) {
    await fs.rm(path.join(slot, GRAPH_CLONE_MARKER), { force: true });
  } else {
    // The pointer is authoritative. Windows can leave a discarded private
    // file behind if a reader blocked retirement when this commit was adopted.
    // Install the selected graph atomically before dropping the pointer.
    const started = Date.now();
    try {
      await cloneGraphFile(pointed, own);
    } catch (err) {
      const reason = (err as NodeJS.ErrnoException).code ?? (err as Error).message;
      log(`Shared store: shared graph unavailable (${reason}); doing a full build.`);
      return false;
    }
    log(`Shared store: copied the shared graph for local changes in ${Date.now() - started}ms.`);
  }
  if (opts.retainPointer) return true;
  delete meta.graphPath;
  await saveMeta(slot, meta);
  return true;
};

/**
 * Every directory in the store whose metadata may record parse-cache keys:
 * each checkout slot (its branch slots are read by the caller's per-root
 * fold) and each commit graph. `complete` is false when a store directory
 * exists but could not be listed: the caller must then keep every cached
 * chunk instead of pruning to a partial key set. A missing directory just
 * has no members, so the listing stays complete.
 */
export const listStoreMetaRoots = async (
  layout: SharedStoreLayout,
): Promise<{ roots: string[]; complete: boolean }> => {
  const roots: string[] = [];
  let complete = true;
  for (const dir of [layout.checkoutsDir, layout.commitsDir]) {
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch (err) {
      if (!isMissingFilesystemError(err)) complete = false;
      continue;
    }
    for (const name of names) {
      if (!name.startsWith('.')) roots.push(path.join(dir, name));
    }
  }
  return { roots, complete };
};

// The checkout pointer and the commit metadata cannot be installed in
// one rename. Keep a receipt in the unpublished directory to identify
// the exact link we may retire after a restart. Link changes affect ctime.
const LINKED_RECEIPT = /^\.linked-(lbug\.generation\.[a-f0-9]{32})-[a-f0-9]{64}$/;

async function linkedCommitReceipt(graph: string, own: string, metadata: string) {
  const stat = await fs.lstat(graph, { bigint: true });
  if (!stat.isFile() || !stat.ino) return;
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        own,
        String(stat.dev),
        String(stat.ino),
        String(stat.size),
        String(stat.mtimeNs),
      ]),
    )
    .update(metadata)
    .digest('hex');
  return '.linked-' + path.basename(own) + '-' + digest;
}

// Preserve the inode of a named generation on POSIX. On Windows a
// reader could prevent detaching the private name, so install a copy.
async function prepareLinkedGraph(own: string, stagedGraph: string, commitMeta: RepoMeta) {
  if (
    process.platform === 'win32' ||
    path.basename(own) === LBUG_DIRECTORY ||
    !(await capturePrivateGraph(own))
  )
    return;
  try {
    await fs.link(own, stagedGraph);
  } catch {
    return;
  }
  const metadata = JSON.stringify(commitMeta);
  const receipt = await linkedCommitReceipt(stagedGraph, own, metadata);
  if (!receipt) throw new Error('Cannot identify the linked graph.');
  await fs.writeFile(path.join(path.dirname(stagedGraph), receipt), '', { flag: 'wx' });
  return { receipt, metadata };
}

async function finishLinkedCommit(target: string, own: string, receipt: string, metadata: string) {
  const graph = path.join(target, LBUG_DIRECTORY);
  if ((await linkedCommitReceipt(graph, own, metadata)) !== receipt) return false;
  const shared = await fs.lstat(graph, { bigint: true });
  const local = await fs.lstat(own, { bigint: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  });
  if (local) {
    if (
      !local.isFile() ||
      local.dev !== shared.dev ||
      local.ino !== shared.ino ||
      shared.nlink !== 2n ||
      (await inspectLbugSidecars(own)).kind !== 'clean'
    )
      return false;
    await fs.unlink(own);
  }
  if (
    !(await capturePrivateGraph(graph)) ||
    (await linkedCommitReceipt(graph, own, metadata)) !== receipt
  )
    return false;
  await writeFileAtomic(path.join(target, INDEX_METADATA_FILE), metadata);
  await fs.unlink(path.join(target, receipt));
  return true;
}

async function recoverCommitGraph(slot: string, target: string, meta: RepoMeta) {
  const graph = path.join(target, LBUG_DIRECTORY);
  if (meta.graphPath !== graph || !(await fs.lstat(target)).isDirectory()) return false;
  const files = await fs.readdir(target);
  if (files.includes(INDEX_METADATA_FILE) || (await inspectLbugSidecars(graph)).kind !== 'clean')
    return false;
  const receipts = files.filter((name) => LINKED_RECEIPT.test(name));
  if (receipts.length !== 1) return false;
  const [receipt] = receipts;
  const generation = LINKED_RECEIPT.exec(receipt)?.[1];
  if (!generation || !(await fs.lstat(path.join(target, receipt))).isFile()) return false;
  const metadata = commitMetadata(await retainSharedMetadata(slot, target, meta));
  return finishLinkedCommit(target, path.join(slot, generation), receipt, JSON.stringify(metadata));
}

/**
 * After a successful analyze of the flat slot: publish or reuse the commit
 * graph when the checkout is clean at HEAD, and make sure the registry points
 * at the slot. Caller holds the slot's index lock.
 */
export const publishSharedGraph = async (
  layout: SharedStoreLayout,
  repoPath: string,
  currentCommit: string,
  log: Log,
  registryOptions: { name?: string; allowDuplicateName?: boolean } = {},
): Promise<void> => {
  const slot = layout.checkoutSlot;
  const meta = await loadMeta(slot);
  if (!meta) return;
  const own = resolveGraphWritePath(slot);

  // A graph built while files were dirty must not become shared until analyze
  // has reconciled those paths with disk and cleared them from the coverage receipt.
  const builtClean = (meta.indexCoverage?.dirtyPaths ?? []).length === 0;
  const shareable =
    currentCommit !== '' &&
    meta.lastCommit === currentCommit &&
    // Unverifiable workers can still build a useful private graph, but its
    // facts must never be replaced by (or published as) a shared generation.
    // FTS-only repair preserves the graph's existing parser provenance.
    meta.parseCacheIdentity !== undefined &&
    !meta.incrementalInProgress &&
    !meta.graphWriteCollapsed &&
    builtClean &&
    // Embeddings still owed stay with this checkout, which finishes them; a
    // commit graph never changes, so a shared copy would stay short for good.
    // A node-limit skip (`embeddingSkipped`) owes nothing, so it does not block sharing.
    !meta.embeddingCheckpoint &&
    !meta.embeddingDeferred &&
    // A migration receipt owns historical vectors in this private slot. Do
    // not replace its graph or strip that evidence before migration finishes.
    !Object.hasOwn(meta, 'legacyVectorSource') &&
    // A sparse or partial checkout builds a graph missing the files it hides.
    // Every sparse mode marks those entries skip-worktree, which this rejects
    // (git-utils.test.ts covers no-cone, cone and sparse-index checkouts).
    isWorkingTreePristine(repoPath);
  // Every pointer change and the reclaim that follows run under one publish
  // lock, so a concurrent reclaim never sees a half-recorded reference.
  await withStoreLock(layout, 'publish', async () => {
    let keptStaging = false;
    if (shareable) {
      const target = commitGraphDir(layout, currentCommit, featureKeyOf(meta));
      const targetGraph = path.join(target, LBUG_DIRECTORY);
      let published = await exists(targetGraph);
      // Windows has no POSIX identity receipt. Keep the private graph
      // until the checkout points at the installed or reused commit.
      const retireAfterSave = process.platform === 'win32';
      let linkedGeneration: { receipt: string; metadata: string } | undefined;
      // Retirement can temporarily remove the checkout's only visible file.
      // Keep the verified reader eligible until the new pointer is durable.
      let movingPrivateGraph = false;
      const markSharedHandoff = async () => {
        if (resolveGraphPath(slot, meta) !== own) return true;
        const inputs = await capturePrivateGraph(targetGraph);
        if (!inputs) {
          log('Keeping the private graph because the shared commit graph could not be verified.');
          return false;
        }
        await saveMeta(slot, {
          ...meta,
          graphPath: targetGraph,
          incrementalInProgress: {
            startedAt: Date.now(),
            phase: 'shared-publication',
            toWriteCount: 0,
            writePlan: 'staging',
            stagedSwap: { version: 1, id: randomUUID(), inputs },
          },
        });
        movingPrivateGraph = true;
        return true;
      };
      // A commit graph published before embedding checkpoints were kept
      // private may hold fewer embeddings than this checkout's own graph.
      // Keep the better private graph; the commit graph stays as it is, since
      // other checkouts may read it.
      const targetMeta = published ? await loadMeta(target) : null;
      // Keep a healthy private graph through dirty edits and exact reverts.
      // Re-adopting a due immutable graph would force another full COPY.
      const compactedOwnIsBetter =
        published &&
        meta.graphPath !== targetGraph &&
        (await exists(own)) &&
        graphCompactionReason(
          meta.graphCompaction,
          await fs.stat(own).then(
            (stat) => stat.size,
            () => undefined,
          ),
        ) === undefined &&
        graphCompactionReason(
          targetMeta?.graphCompaction,
          await fs.stat(targetGraph).then(
            (stat) => stat.size,
            () => undefined,
          ),
        ) !== undefined;
      const ownIsBetter =
        published &&
        (!targetMeta ||
          compactedOwnIsBetter ||
          (!hasSeparateGraphGeneration(meta) &&
            (!!targetMeta.embeddingCheckpoint ||
              (targetMeta.stats?.embeddings ?? 0) < (meta.stats?.embeddings ?? 0)))) &&
        (await exists(own));
      if (published && !targetMeta) {
        // A named generation is not available for adoption before its
        // private name has been retired and commit metadata installed.
        published = await recoverCommitGraph(slot, target, meta);
        if (!published) log('Shared store: ignoring an incomplete commit graph.');
      } else if (ownIsBetter) {
        published = false;
        log(
          `Shared store: commit graph ${currentCommit.slice(0, 12)} ${compactedOwnIsBetter ? 'needs compaction' : 'is less complete'}; keeping the private graph.`,
        );
      } else if (published) {
        try {
          if (hasSeparateGraphGeneration(meta) && meta.vectorGeneration && !meta.embeddingJob) {
            const retained = await retainSharedMetadata(slot, target, meta);
            retained.graphCompaction = targetMeta?.graphCompaction;
            if (retained.vectorGeneration) await saveMeta(target, commitMetadata(retained));
          }
          // A failed final save must leave the already published commit
          // discoverable after discarding this checkout's private duplicate.
          if (!retireAfterSave) {
            published = await markSharedHandoff();
            if (published) await wipeLbugDbFiles(own);
          }
          // The receipt describes the selected physical file, not the discarded
          // private build. Otherwise reusing a shared graph resets its deadline.
          if (published) meta.graphCompaction = targetMeta?.graphCompaction;
        } catch (err) {
          // The analysis already succeeded. Keep the private graph and
          // retry adoption on the next run.
          published = false;
          log(
            `Shared store: could not finalize the shared graph (${(err as Error).message}); keeping the existing graph.`,
          );
        }
      } else if ((await exists(own)) && (await inspectLbugSidecars(own)).kind === 'clean') {
        await fs.mkdir(layout.commitsDir, { recursive: true });
        const staging = path.join(layout.commitsDir, `.publish-${randomUUID()}`);
        await fs.mkdir(staging);
        try {
          // Never accumulate copies after interrupted publications. The
          // ordinary reclaim below sweeps abandoned staging directories.
          if (
            (await fs.readdir(layout.commitsDir)).some(
              (name) => name.startsWith('.publish-') && name !== path.basename(staging),
            )
          )
            throw new Error('Previous shared publication awaits cleanup.');
          const commitMeta = commitMetadata(await retainSharedMetadata(slot, staging, meta));
          const stagedGraph = path.join(staging, LBUG_DIRECTORY);
          linkedGeneration = await prepareLinkedGraph(own, stagedGraph, commitMeta);
          if (!linkedGeneration) {
            await copyPrivateGraph(own, stagedGraph);
            await fs.writeFile(path.join(staging, INDEX_METADATA_FILE), JSON.stringify(commitMeta));
          }
          await fs.rename(staging, target);
          published = true;
          log(`Shared store: published commit graph ${currentCommit.slice(0, 12)}.`);
        } catch (err) {
          // The private graph remains in its original slot.
          const staged = path.join(staging, LBUG_DIRECTORY);
          if ((await exists(own)) || !(await exists(staged))) {
            await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
            log(
              `Shared store: could not publish (${(err as Error).message}); keeping a private graph.`,
            );
          } else {
            // The staging dir now holds this checkout's only graph. Keep it,
            // and skip this run's reclaim (which deletes unreferenced staging),
            // so it can be moved back by hand; the next analyze of this
            // checkout finds no graph and rebuilds.
            keptStaging = true;
            log(
              `Shared store: could not publish (${(err as Error).message}) or restore the graph; ` +
                `it is at ${staged}.`,
            );
          }
        }
        if (published && !retireAfterSave && !linkedGeneration) {
          published = await markSharedHandoff();
          if (published) await wipeLbugDbFiles(own);
        }
      }
      if (published) {
        meta.graphPath = targetGraph;
        await saveMeta(slot, meta);
        if (linkedGeneration) {
          if (
            !(await finishLinkedCommit(
              target,
              own,
              linkedGeneration.receipt,
              linkedGeneration.metadata,
            ))
          )
            throw new Error('Cannot verify the linked graph during publication.');
        } else if (retireAfterSave) {
          // Windows readers may still hold the duplicate. The commit is
          // already current and a later publication can retry cleanup.
          await wipeLbugDbFiles(own).catch((error) =>
            log(
              `Shared store: could not remove the private duplicate (${(error as Error).message}).`,
            ),
          );
        }
      } else if (movingPrivateGraph && !keptStaging && (await exists(own))) {
        // A blocked move or successful rollback left the private graph intact.
        await saveMeta(slot, meta);
      }
    } else if (
      meta.graphPath !== undefined &&
      path.isAbsolute(meta.graphPath) &&
      (await exists(own))
    ) {
      delete meta.graphPath;
      await saveMeta(slot, meta);
    }
    // Reclaim would delete the kept staging dir as unreferenced.
    if (keptStaging) return;
    // Best effort: an unreadable store must not fail a finished analysis.
    try {
      const reclaimed = await reclaimSharedStoreLocked(layout.root);
      if (reclaimed.removed.length > 0) {
        log(`Shared store: removed ${reclaimed.removed.length} commit graph(s) no checkout uses.`);
      }
    } catch (err) {
      log(`Shared store: skipped cleanup (${(err as Error).message}).`);
    }
  });

  // The up-to-date fast path skips registration; a seeded or adopted checkout
  // must still end up registered at its slot. Branch summaries recorded for a
  // previous storage location point at sub-indexes the slot does not hold.
  const previous = findRegistryEntryByRepoPath(await readRegistry(), repoPath);
  const moved =
    previous !== undefined &&
    !registryPathEquals(canonicalizePath(previous.storagePath), canonicalizePath(slot));
  await registerRepo(repoPath, meta, {
    ...registryOptions,
    storagePath: slot,
    dropBranches: moved,
  });
  await writeSharedStorePointer(repoPath, layout);
};

/** The store a checkout's registry entry already points into, if any. */
const registeredStore = (
  entries: readonly RegistryEntry[],
  repoPath: string,
): SharedStoreLayout | undefined => {
  const own = findRegistryEntryByRepoPath(entries, repoPath);
  const root = own ? storeRootOfCheckoutSlot(own.storagePath) : null;
  return root ? sharedStoreLayout(path.basename(root), repoPath) : undefined;
};

/**
 * Store for a clone with no store of its own: the store a registered sibling
 * clone (same normalized `origin` URL, checkout still present) already uses,
 * or, when siblings exist but none shares yet, a new store keyed on the
 * canonical path that sorts first among this clone and its siblings. Every
 * sibling computes that same founder key, so clones founding the store
 * concurrently still land in one store (#3374); the key is only a name, so the
 * store keeps working if the founder's checkout is later deleted. Graphs are
 * keyed by commit and feature key, so clones only ever share a graph built
 * from the same commit with the same settings. A lone clone keeps its
 * repository-local index.
 */
const siblingCloneStore = (
  entries: readonly RegistryEntry[],
  repoPath: string,
): SharedStoreLayout | undefined => {
  const remote = getRemoteUrl(repoPath);
  if (!remote) return undefined;
  const self = canonicalizePath(repoPath);
  const siblings = entries.filter(
    (e) =>
      e.remoteUrl === remote &&
      !registryPathEquals(canonicalizePath(e.path), self) &&
      existsSync(e.path),
  );
  if (siblings.length === 0) return undefined;
  const keys = siblings
    .map((e) => storeRootOfCheckoutSlot(e.storagePath))
    .filter((root): root is string => root !== null)
    .map((root) => path.basename(root))
    .sort();
  if (keys[0]) return sharedStoreLayout(keys[0], repoPath);
  // Order the way the registry compares paths: case-folded on Windows, whose
  // slot names hash the folded form too.
  const fold = (p: string): string => (registryPathEquals('A', 'a') ? p.toLowerCase() : p);
  const founder = [self, ...siblings.map((e) => canonicalizePath(e.path))].reduce((a, b) =>
    fold(b) < fold(a) ? b : a,
  );
  return sharedStoreLayout(cloneStoreKey(founder), repoPath);
};

/**
 * Store for a checkout that is not a linked worktree: the store named by
 * `--share-with`, the one its registry entry already points into, or a
 * sibling clone's store (#3352). `--share-with` requires the normalized remote
 * URL to match the member it names (R3); `analyze --no-share` records an
 * opt-out that stops automatic joining. Only tree roots participate, as in
 * `resolveSharedStore`: `getRemoteUrl` answers from any subdirectory, so
 * without this gate `analyze --skip-git <clone>/pkg` would join (#3374).
 */
export const resolveOptedInStore = async (
  repoPath: string,
  shareWith: string | undefined,
): Promise<SharedStoreLayout | undefined> => {
  if (!hasGitDir(repoPath)) {
    if (!shareWith) return undefined;
    throw new Error(
      `--share-with: "${repoPath}" is not the root of a git checkout. ` +
        'Only a clone root can share an index store.',
    );
  }
  const entries = await readRegistry();
  if (shareWith) {
    let target;
    try {
      target = resolveRegistryEntry(entries, shareWith);
    } catch {
      throw new Error(`--share-with: "${shareWith}" is not a registered repository.`);
    }
    const root = storeRootOfCheckoutSlot(target.storagePath);
    if (!root) {
      throw new Error(
        `--share-with: "${shareWith}" does not use a shared index store. ` +
          'Name a linked worktree of the repository (analyze it first).',
      );
    }
    const remote = getRemoteUrl(repoPath);
    if (!remote || remote !== target.remoteUrl) {
      throw new Error(
        `--share-with: remote URL mismatch — this checkout is "${remote ?? '(no origin remote)'}", ` +
          `"${target.name}" is "${target.remoteUrl ?? '(no origin remote)'}". ` +
          'Only clones of the same repository can share an index store.',
      );
    }
    return sharedStoreLayout(path.basename(root), repoPath);
  }
  const registered = registeredStore(entries, repoPath);
  if (registered) return registered;
  if (findRegistryEntryByRepoPath(entries, repoPath)?.shareOptOut) return undefined;
  return siblingCloneStore(entries, repoPath);
};

/**
 * The store slot a checkout is registered at, for `--no-share`. Linked
 * worktrees always share (turn sharing off with GITNEXUS_SHARED_STORE=off),
 * so only a clone can leave.
 */
export const optedInSlotToLeave = async (repoPath: string): Promise<string | undefined> => {
  if (resolveSharedStore(repoPath)) {
    throw new Error(
      '--no-share: linked worktrees always use the shared index store. ' +
        'Set GITNEXUS_SHARED_STORE=off to index every checkout into its own .gitnexus.',
    );
  }
  return registeredStore(await readRegistry(), repoPath)?.checkoutSlot;
};

/**
 * After a successful `--no-share` run: re-register the checkout at its new
 * storage and delete its old store slot. Lock the whole member while checking
 * snapshot leases, which outlive the online locks during provider requests.
 */
export const leaveSharedStore = async (
  repoPath: string,
  previousSlot: string,
  newStoragePath: string,
  log: Log,
): Promise<void> => {
  const storeRoot = storeRootOfCheckoutSlot(previousSlot);
  if (!storeRoot) throw new Error(`Cannot verify shared store for ${previousSlot}.`);
  const retirement = await acquireSharedMemberRetirement(storeRoot, previousSlot);
  try {
    const { hasActiveDeferredWorker } = await import('../storage/deferred-embedding-snapshot.js');
    const { activeDeferredReaders } = await import('../storage/deferred-vector-readers.js');
    for (const directory of retirement.directories) {
      if (await hasActiveDeferredWorker(directory)) {
        throw new Error(
          'Deferred embedding worker is still active for this slot; retry --no-share after it finishes.',
        );
      }
      if ((await activeDeferredReaders(directory)).length) {
        throw new Error(
          'Deferred vector readers are still active for this slot. Retry --no-share after they finish.',
        );
      }
    }
    await registerLeftStore(repoPath, newStoragePath);
    await removeSharedStorePointer(repoPath);
    await fs.rm(previousSlot, { recursive: true, force: true });
    await reclaimAfterSlotRemoval(previousSlot);
  } finally {
    retirement.releaseSlots();
    await retirement.releaseGates();
  }
  log(`Shared store: left ${previousSlot}.`);
};

/**
 * After a run that indexed outside a store: if the registry still names a
 * store slot for this checkout, re-register it at `storagePath`. No-op when
 * the entry is already elsewhere or the new location has no finished index.
 */
export const registerLeftStore = async (repoPath: string, storagePath: string): Promise<void> => {
  const entry = findRegistryEntryByRepoPath(await readRegistry(), repoPath);
  if (!entry || !storeRootOfCheckoutSlot(entry.storagePath)) return;
  const meta = await loadMeta(storagePath);
  if (!meta?.lastCommit) return;
  await registerRepo(repoPath, meta, { storagePath });
  await removeSharedStorePointer(repoPath);
};
