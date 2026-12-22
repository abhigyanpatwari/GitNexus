/**
 * Portable index export/import (#3068).
 *
 * First slice: build in an isolated pristine checkout, then promote a closed
 * graph into a canonical slot without mutating the live index until rename.
 * Embeddings, parse caches, shared-store publish, and `analyze --output` stay
 * out of this cut.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, promises as fsp, statSync } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { execFileSync } from 'node:child_process';
import { packageVersion } from './package-version.js';
import { SCHEMA_FINGERPRINT, schemaFingerprintMismatch } from './lbug/schema.js';
import { CONTENT_RETENTION_SCHEMA_VERSION, type RepoMeta } from '../storage/repo-meta.js';
import {
  loadMeta,
  saveMeta,
  registerRepo,
  ensureGitNexusIgnored,
} from '../storage/repo-manager.js';
import { resolveStoragePath } from '../storage/storage-resolver.js';
import { resolveGraphPath } from '../storage/shared-store.js';
import {
  INDEX_METADATA_FILE,
  LBUG_DIRECTORY,
  LEGACY_METADATA_FILE,
} from '../storage/storage-constants.js';
import { retryRename, writeFileAtomic } from '../storage/fs-atomic.js';
import { acquireAnalysisSlotLock } from '../storage/analysis-slot-lock.js';
import { requireExclusiveIndexLock, type IndexLockHandle } from '../storage/index-lock.js';
import {
  getCurrentBranch,
  getCurrentCommit,
  getRemoteUrl,
  isWorkingTreePristine,
} from '../storage/git.js';

export const INDEX_BUNDLE_FORMAT = 1 as const;
export const INDEX_BUNDLE_MANIFEST = 'manifest.json';
export const INDEX_BUNDLE_META = 'meta.json';
export const INDEX_BUNDLE_GRAPH = 'lbug';

export interface IndexBundleManifest {
  format: typeof INDEX_BUNDLE_FORMAT;
  commit: string;
  branch?: string;
  remoteUrl?: string;
  schemaFingerprint: string;
  cliVersion: string;
  contentRetentionSchemaVersion: number;
  graphSha256: string;
}

export class IndexTransferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IndexTransferError';
  }
}

export type GraphVerifier = (graphPath: string, meta: RepoMeta) => Promise<void>;

const VECTOR_META_KEYS = [
  'vectorGeneration',
  'embeddingJob',
  'legacyVectorSource',
  'embeddingCheckpoint',
  'embeddingDims',
] as const;

const ABSOLUTE_META_KEYS = ['repoPath', 'storagePath', 'graphPath', 'runnerIdentity'] as const;

const SETTLE_DELAYS_MS = [25, 50, 100] as const;

async function acquireGraphInitLock(dbPath: string): Promise<() => Promise<void>> {
  const { acquireInitLock } = await import('./lbug/lbug-adapter.js');
  return acquireInitLock(dbPath);
}

function resolveGitExecutable(): string {
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(
            process.env.ProgramFiles ?? String.raw`C:\Program Files`,
            'Git',
            'cmd',
            'git.exe',
          ),
          path.join(
            process.env['ProgramFiles(x86)'] ?? String.raw`C:\Program Files (x86)`,
            'Git',
            'cmd',
            'git.exe',
          ),
          path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Git', 'cmd', 'git.exe'),
        ]
      : [
          '/usr/bin/git',
          '/bin/git',
          '/run/current-system/sw/bin/git',
          '/opt/homebrew/bin/git',
          '/usr/local/bin/git',
        ];
  const found = candidates.find(
    (file) => path.isAbsolute(file) && statSync(file, { throwIfNoEntry: false })?.isFile(),
  );
  if (!found) {
    throw new IndexTransferError('Git executable not found at a fixed absolute path');
  }
  return found;
}

async function residualSidecars(dbPath: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await fsp.readdir(path.dirname(dbPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const prefix = `${path.basename(dbPath)}.`;
  return entries.filter((name) => {
    if (!name.startsWith(prefix)) return false;
    const suffix = name.slice(prefix.length);
    if (suffix === 'wal.dirty-recovery' || suffix === 'shadow.dirty-recovery') return false;
    return /^(wal|shadow|checkpoint)(?:\.|$)/.test(suffix);
  });
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Same residual-sidecar gate as `assertLbugPublicationReady`, without loading LadybugDB. */
async function assertClosedGraphFile(dbPath: string): Promise<void> {
  const immediate = await residualSidecars(dbPath);
  if (immediate.length === 0) return;
  const residual = await residualSidecarsAfterSettle(dbPath);
  if (residual.length > 0) {
    throw new IndexTransferError(
      `Cannot publish index at ${dbPath}: residual recovery files require consolidation: ${residual.join(', ')}.`,
    );
  }
}

async function residualSidecarsAfterSettle(dbPath: string): Promise<string[]> {
  const [first, second, third] = SETTLE_DELAYS_MS;
  await sleep(first);
  const afterFirst = await residualSidecars(dbPath);
  if (afterFirst.length === 0) return afterFirst;
  await sleep(second);
  const afterSecond = await residualSidecars(dbPath);
  if (afterSecond.length === 0) return afterSecond;
  await sleep(third);
  return residualSidecars(dbPath);
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath), hash);
  return hash.digest('hex');
}

export function sanitizeRepoMetaForExport(meta: RepoMeta): RepoMeta {
  const copy = structuredClone(meta) as RepoMeta;
  for (const key of ABSOLUTE_META_KEYS) delete copy[key];
  for (const key of VECTOR_META_KEYS) delete copy[key];
  delete copy.graphGeneration;
  if (copy.stats) {
    const { embeddings: _embeddings, ...rest } = copy.stats;
    copy.stats = rest;
  }
  if (copy.capabilities?.vectorSearch) {
    copy.capabilities = {
      ...copy.capabilities,
      vectorSearch: { provider: 'none', status: 'unavailable', exactScanLimit: 0 },
    };
  }
  return copy;
}

export function buildManifest(input: {
  commit: string;
  branch?: string | null;
  remoteUrl?: string;
  graphSha256: string;
  contentRetentionSchemaVersion: number;
}): IndexBundleManifest {
  return {
    format: INDEX_BUNDLE_FORMAT,
    commit: input.commit,
    ...(input.branch ? { branch: input.branch } : {}),
    ...(input.remoteUrl ? { remoteUrl: input.remoteUrl } : {}),
    schemaFingerprint: SCHEMA_FINGERPRINT,
    cliVersion: packageVersion(),
    contentRetentionSchemaVersion: input.contentRetentionSchemaVersion,
    graphSha256: input.graphSha256,
  };
}

function commitExistsLocally(repoPath: string, commit: string): boolean {
  if (!/^[0-9a-f]{40}$/i.test(commit)) return false;
  try {
    execFileSync(
      resolveGitExecutable(),
      ['rev-parse', '--verify', '--end-of-options', `${commit}^{commit}`],
      {
        cwd: repoPath,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      },
    );
    return true;
  } catch {
    return false;
  }
}

export async function verifyImportedGraph(graphPath: string, meta: RepoMeta): Promise<void> {
  await assertClosedGraphFile(graphPath);
  // Dynamic imports keep unit tests that inject verifyGraph free of the native binding.
  const [{ default: lbug }, { openLbugConnection, closeLbugConnection }, { ExtensionManager }] =
    await Promise.all([
      import('@ladybugdb/core'),
      import('./lbug/lbug-config.js'),
      import('./lbug/extension-loader.js'),
    ]);
  const handle = await openLbugConnection(lbug, graphPath, {
    readOnly: true,
    bufferPoolBytes: 64 * 1024 * 1024,
    threads: 1,
  });
  const query = async (sql: string): Promise<Record<string, unknown>[]> => {
    const result = await handle.conn.query(sql);
    const cursors = Array.isArray(result) ? result : [result];
    try {
      if (cursors.length !== 1) throw new Error('Unexpected import verification result');
      return await cursors[0].getAll();
    } finally {
      for (const cursor of cursors) cursor.close();
    }
  };
  try {
    await query('RETURN 1 AS ok');
    if (meta.capabilities?.fts.status === 'available') {
      const loaded = await new ExtensionManager().ensure(
        query,
        'fts',
        'import-index verification',
        {
          policy: 'load-only',
        },
      );
      if (!loaded) {
        throw new IndexTransferError(
          'Import rejected: FTS extension could not be loaded for the bundle graph',
        );
      }
    }
  } finally {
    await closeLbugConnection(handle, { strict: true, databasePath: graphPath });
  }
}

async function requireRegularFile(filePath: string, missingMessage: string): Promise<void> {
  try {
    const st = await fsp.lstat(filePath);
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new IndexTransferError(`Not a regular file: ${filePath}`);
    }
  } catch (error) {
    if (error instanceof IndexTransferError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new IndexTransferError(missingMessage);
    }
    throw error;
  }
}

async function withExclusiveSlotLock<T>(
  storagePath: string,
  run: (lock: IndexLockHandle) => Promise<T>,
): Promise<T> {
  const lock = await acquireAnalysisSlotLock(storagePath);
  try {
    requireExclusiveIndexLock(
      lock,
      `Cannot acquire an exclusive index lock at ${storagePath}; refusing unprotected transfer`,
    );
    return await run(lock);
  } finally {
    lock.release();
  }
}

/**
 * A portable bundle claims to represent a committed tree. A pristine checkout
 * whose HEAD equals `meta.lastCommit` is not enough: analyze records that
 * commit even when the graph was built from a dirty snapshot. Require the
 * coverage receipt that shared publication already uses (`dirtyPaths: []`).
 */
function assertCleanIndexedSnapshot(meta: RepoMeta): void {
  const dirtyPaths = meta.indexCoverage?.dirtyPaths;
  if (!Array.isArray(dirtyPaths)) {
    throw new IndexTransferError(
      'Refusing to export without a clean indexCoverage receipt; re-analyze on a pristine checkout first',
    );
  }
  if (dirtyPaths.length > 0) {
    throw new IndexTransferError(
      'Refusing to export an index built from a dirty working tree; re-analyze on a pristine checkout first',
    );
  }
}

function assertExportableCheckout(repoPath: string, meta: RepoMeta): string {
  if (meta.incrementalInProgress || meta.graphWriteCollapsed) {
    throw new IndexTransferError(
      'Refusing to export an incomplete index (write still in progress)',
    );
  }
  if (!isWorkingTreePristine(repoPath)) {
    throw new IndexTransferError(
      'Working tree is not pristine; export only from a clean detached or committed checkout',
    );
  }
  const head = getCurrentCommit(repoPath);
  if (!head || head !== meta.lastCommit) {
    throw new IndexTransferError(
      `HEAD (${head || 'unknown'}) does not match indexed commit ${meta.lastCommit}`,
    );
  }
  assertCleanIndexedSnapshot(meta);
  if (schemaFingerprintMismatch(meta.schemaFingerprint)) {
    throw new IndexTransferError(
      'Index schemaFingerprint does not match this CLI; re-analyze before exporting',
    );
  }
  const remoteUrl = meta.remoteUrl ?? getRemoteUrl(repoPath);
  if (!remoteUrl) {
    throw new IndexTransferError(
      'Refusing to export without a repository remoteUrl; configure origin before exporting',
    );
  }
  return remoteUrl;
}

export async function exportIndexBundle(
  repoPath: string,
  outputDir: string,
  options: { verifyGraph?: GraphVerifier } = {},
): Promise<IndexBundleManifest> {
  const verify = options.verifyGraph ?? verifyImportedGraph;
  const storagePath = resolveStoragePath(repoPath);
  const preliminary = await loadMeta(storagePath);
  if (!preliminary) {
    throw new IndexTransferError(`No GitNexus index metadata found under ${storagePath}`);
  }
  // Fast fail before taking the lock; re-validated under the lock below.
  assertExportableCheckout(repoPath, preliminary);

  return withExclusiveSlotLock(storagePath, async () => {
    const meta = await loadMeta(storagePath);
    if (!meta) {
      throw new IndexTransferError(`No GitNexus index metadata found under ${storagePath}`);
    }
    const remoteUrl = assertExportableCheckout(repoPath, meta);
    const graphPath = resolveGraphPath(storagePath, meta);
    await requireRegularFile(graphPath, `Graph file missing at ${graphPath}`);
    await assertClosedGraphFile(graphPath);
    await verify(graphPath, meta);

    const graphSha256 = await sha256File(graphPath);
    const retentionVersion = meta.contentRetentionSchemaVersion ?? CONTENT_RETENTION_SCHEMA_VERSION;
    const sanitized = sanitizeRepoMetaForExport(meta);
    sanitized.lastCommit = meta.lastCommit;
    sanitized.remoteUrl = remoteUrl;
    sanitized.schemaFingerprint = SCHEMA_FINGERPRINT;
    sanitized.contentRetentionSchemaVersion = retentionVersion;

    const manifest = buildManifest({
      commit: meta.lastCommit,
      branch: getCurrentBranch(repoPath),
      remoteUrl,
      graphSha256,
      contentRetentionSchemaVersion: retentionVersion,
    });

    await fsp.mkdir(outputDir, { recursive: true });
    const destGraph = path.join(outputDir, INDEX_BUNDLE_GRAPH);
    await fsp.copyFile(graphPath, destGraph);
    const copiedSha = await sha256File(destGraph);
    if (copiedSha !== graphSha256) {
      throw new IndexTransferError('Exported graph digest changed during copy; refusing bundle');
    }
    await writeFileAtomic(
      path.join(outputDir, INDEX_BUNDLE_META),
      `${JSON.stringify(sanitized, null, 2)}\n`,
    );
    await writeFileAtomic(
      path.join(outputDir, INDEX_BUNDLE_MANIFEST),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    return manifest;
  });
}

async function readJsonFile<T>(filePath: string): Promise<T> {
  const raw = await fsp.readFile(filePath, 'utf8');
  return JSON.parse(raw) as T;
}

export function validateManifestShape(value: unknown): IndexBundleManifest {
  if (!value || typeof value !== 'object') {
    throw new IndexTransferError('manifest.json is missing or not an object');
  }
  const manifest = value as Partial<IndexBundleManifest>;
  if (manifest.format !== INDEX_BUNDLE_FORMAT) {
    throw new IndexTransferError(`Unsupported bundle format: ${String(manifest.format)}`);
  }
  if (typeof manifest.commit !== 'string' || !/^[0-9a-f]{40}$/i.test(manifest.commit)) {
    throw new IndexTransferError('manifest.commit must be a 40-char commit SHA');
  }
  if (typeof manifest.schemaFingerprint !== 'string' || !manifest.schemaFingerprint) {
    throw new IndexTransferError('manifest.schemaFingerprint is required');
  }
  if (typeof manifest.graphSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(manifest.graphSha256)) {
    throw new IndexTransferError('manifest.graphSha256 must be a sha256 hex digest');
  }
  if (
    typeof manifest.contentRetentionSchemaVersion !== 'number' ||
    !Number.isInteger(manifest.contentRetentionSchemaVersion)
  ) {
    throw new IndexTransferError('manifest.contentRetentionSchemaVersion is required');
  }
  if (typeof manifest.cliVersion !== 'string' || !manifest.cliVersion) {
    throw new IndexTransferError('manifest.cliVersion is required');
  }
  return manifest as IndexBundleManifest;
}

async function loadBundle(bundleDir: string): Promise<{
  manifest: IndexBundleManifest;
  portableMeta: RepoMeta;
  graphSrc: string;
}> {
  const manifestPath = path.join(bundleDir, INDEX_BUNDLE_MANIFEST);
  const metaPath = path.join(bundleDir, INDEX_BUNDLE_META);
  const graphSrc = path.join(bundleDir, INDEX_BUNDLE_GRAPH);
  try {
    const manifest = validateManifestShape(await readJsonFile(manifestPath));
    const portableMeta = await readJsonFile<RepoMeta>(metaPath);
    return { manifest, portableMeta, graphSrc };
  } catch (error) {
    if (error instanceof IndexTransferError) throw error;
    throw new IndexTransferError(
      `Cannot read index bundle under ${bundleDir}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function assertBundleIdentity(
  repoPath: string,
  manifest: IndexBundleManifest,
  portableMeta: RepoMeta,
  localRemote: string | undefined,
): void {
  if (schemaFingerprintMismatch(manifest.schemaFingerprint)) {
    throw new IndexTransferError(
      'Bundle schemaFingerprint does not match this CLI; rebuild the export with a compatible version',
    );
  }
  if (manifest.contentRetentionSchemaVersion !== CONTENT_RETENTION_SCHEMA_VERSION) {
    throw new IndexTransferError(
      `Bundle contentRetentionSchemaVersion ${manifest.contentRetentionSchemaVersion} is incompatible (need ${CONTENT_RETENTION_SCHEMA_VERSION})`,
    );
  }
  if (portableMeta.contentRetentionSchemaVersion !== manifest.contentRetentionSchemaVersion) {
    throw new IndexTransferError(
      `Bundle meta.contentRetentionSchemaVersion (${String(portableMeta.contentRetentionSchemaVersion)}) does not match manifest.contentRetentionSchemaVersion (${manifest.contentRetentionSchemaVersion})`,
    );
  }
  if (portableMeta.lastCommit !== manifest.commit) {
    throw new IndexTransferError(
      `Bundle meta.lastCommit (${portableMeta.lastCommit}) does not match manifest.commit (${manifest.commit})`,
    );
  }
  if (!manifest.remoteUrl) {
    throw new IndexTransferError('Bundle manifest.remoteUrl is required for identity binding');
  }
  if (!localRemote) {
    throw new IndexTransferError(
      'Canonical checkout has no origin remote; cannot verify bundle remoteUrl',
    );
  }
  if (localRemote !== manifest.remoteUrl) {
    throw new IndexTransferError(
      `Bundle remoteUrl (${manifest.remoteUrl}) does not match checkout origin (${localRemote})`,
    );
  }
  if (!commitExistsLocally(repoPath, manifest.commit)) {
    throw new IndexTransferError(
      `Bundle commit ${manifest.commit} is not present in the canonical checkout`,
    );
  }
}

async function graphDigestOrNull(filePath: string): Promise<string | null> {
  try {
    return await sha256File(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fsp.lstat(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function promoteGraph(args: {
  graphSrc: string;
  priorDigest: string | null;
  liveGraph: string;
  targetGraph: string;
  rename: typeof retryRename;
  takeInitLock: (dbPath: string) => Promise<() => Promise<void>>;
}): Promise<void> {
  const staging = `${args.targetGraph}.staging.${randomUUID()}`;
  try {
    // Copy so the live graph never shares an inode with the portable bundle.
    await fsp.copyFile(args.graphSrc, staging);
    await assertClosedGraphFile(staging);
    const releaseInit = await args.takeInitLock(args.targetGraph);
    try {
      await args.rename(staging, args.targetGraph);
    } finally {
      await releaseInit();
    }
  } catch (error) {
    await fsp.unlink(staging).catch(() => {});
    if (args.priorDigest !== null) {
      const after = await graphDigestOrNull(args.liveGraph);
      if (after && after !== args.priorDigest) {
        throw new IndexTransferError(
          `Import failed and the live graph changed unexpectedly: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (error instanceof IndexTransferError) throw error;
    throw new IndexTransferError(
      `Import failed before promotion: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function restoreImportedSlot(args: {
  storagePath: string;
  targetGraph: string;
  backupGraph: string | null;
  priorMeta: RepoMeta | null;
}): Promise<void> {
  if (args.backupGraph) {
    await fsp.copyFile(args.backupGraph, args.targetGraph);
  } else {
    await fsp.unlink(args.targetGraph).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  if (args.priorMeta) {
    await saveMeta(args.storagePath, args.priorMeta);
    return;
  }
  await fsp.unlink(path.join(args.storagePath, INDEX_METADATA_FILE)).catch(() => {});
  await fsp.unlink(path.join(args.storagePath, LEGACY_METADATA_FILE)).catch(() => {});
}

export async function importIndexBundle(
  repoPath: string,
  bundleDir: string,
  options: {
    verifyGraph?: GraphVerifier;
    rename?: typeof retryRename;
    acquireInitLock?: (dbPath: string) => Promise<() => Promise<void>>;
  } = {},
): Promise<{ commit: string; storagePath: string }> {
  const verify = options.verifyGraph ?? verifyImportedGraph;
  const rename = options.rename ?? retryRename;
  const takeInitLock = options.acquireInitLock ?? acquireGraphInitLock;

  const { manifest, portableMeta, graphSrc } = await loadBundle(bundleDir);
  await requireRegularFile(graphSrc, `Bundle graph missing at ${graphSrc}`);

  const localRemote = getRemoteUrl(repoPath);
  assertBundleIdentity(repoPath, manifest, portableMeta, localRemote);

  const digest = await sha256File(graphSrc);
  if (digest !== manifest.graphSha256) {
    throw new IndexTransferError('Bundle graph sha256 does not match manifest.graphSha256');
  }
  await verify(graphSrc, portableMeta);

  const storagePath = resolveStoragePath(repoPath);
  await fsp.mkdir(storagePath, { recursive: true });

  return withExclusiveSlotLock(storagePath, async () => {
    const priorMeta = await loadMeta(storagePath);
    const liveGraph = resolveGraphPath(storagePath, priorMeta ?? undefined);
    const targetGraph = path.join(storagePath, LBUG_DIRECTORY);
    const priorDigest = await graphDigestOrNull(liveGraph);
    const backupGraph = (await fileExists(targetGraph))
      ? `${targetGraph}.rollback.${randomUUID()}`
      : null;
    if (backupGraph) await fsp.copyFile(targetGraph, backupGraph);

    let promoted = false;
    try {
      await promoteGraph({
        graphSrc,
        priorDigest,
        liveGraph,
        targetGraph,
        rename,
        takeInitLock,
      });
      promoted = true;

      const nextMeta: RepoMeta = {
        ...sanitizeRepoMetaForExport(portableMeta),
        repoPath: path.resolve(repoPath),
        storagePath: path.resolve(storagePath),
        lastCommit: manifest.commit,
        remoteUrl: localRemote ?? portableMeta.remoteUrl,
        schemaFingerprint: SCHEMA_FINGERPRINT,
        contentRetentionSchemaVersion: manifest.contentRetentionSchemaVersion,
        indexedAt: portableMeta.indexedAt || new Date().toISOString(),
      };
      delete nextMeta.graphPath;
      delete nextMeta.graphGeneration;

      await saveMeta(storagePath, nextMeta);
      await ensureGitNexusIgnored(repoPath);
      await registerRepo(repoPath, nextMeta, { storagePath });
      return { commit: manifest.commit, storagePath };
    } catch (error) {
      if (promoted) {
        try {
          await restoreImportedSlot({
            storagePath,
            targetGraph,
            backupGraph,
            priorMeta,
          });
        } catch (restoreError) {
          throw new IndexTransferError(
            `Import failed and the previous index could not be restored: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`,
          );
        }
      }
      throw error;
    } finally {
      if (backupGraph) await fsp.unlink(backupGraph).catch(() => {});
    }
  });
}
