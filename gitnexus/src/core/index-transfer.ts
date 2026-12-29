/**
 * Portable index export/import (#3068).
 *
 * First slice: build in an isolated pristine checkout, then publish the closed
 * graph into another checkout's slot as a new private generation. The previous
 * index stays active until one metadata write switches to the verified copy.
 * Embeddings, parse caches, shared-store publish, and `analyze --output` stay
 * out of this cut.
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, createReadStream, promises as fsp, statSync } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { execFileSync } from 'node:child_process';
import { packageVersion } from './package-version.js';
import {
  NODE_TABLES,
  REL_TABLE_NAME,
  SCHEMA_FINGERPRINT,
  schemaFingerprintMismatch,
} from './lbug/schema.js';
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
import { syncEmbeddingJobDirectory } from '../storage/embedding-job.js';
import { syncPublishedMetadata } from './analysis-publication.js';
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

const PUBLICATION_RECEIPT = 'analysis-publication.json';
const METADATA_FILES = [INDEX_METADATA_FILE, LEGACY_METADATA_FILE] as const;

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
    // Opening the file is not enough: a digest and a claimed fingerprint can
    // still describe an unrelated LadybugDB. Require the tables this build queries.
    const tables = await query('CALL show_tables() RETURN name');
    const present = new Set(tables.map((row) => String(row.name)));
    const missing = [...NODE_TABLES, REL_TABLE_NAME].filter((name) => !present.has(name));
    if (missing.length > 0) {
      throw new IndexTransferError(`Graph is missing GitNexus tables: ${missing.join(', ')}`);
    }
    await query('MATCH (n:File) RETURN n.id LIMIT 1');
    await query(`MATCH ()-[r:${REL_TABLE_NAME}]->() RETURN r.type LIMIT 1`);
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
  // sha256File returns lowercase hex; accept the uppercase form the shape check allows.
  manifest.graphSha256 = manifest.graphSha256.toLowerCase();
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
      'This checkout has no origin remote; cannot verify bundle remoteUrl',
    );
  }
  if (localRemote !== manifest.remoteUrl) {
    throw new IndexTransferError(
      `Bundle remoteUrl (${manifest.remoteUrl}) does not match checkout origin (${localRemote})`,
    );
  }
  if (!commitExistsLocally(repoPath, manifest.commit)) {
    throw new IndexTransferError(
      `Bundle commit ${manifest.commit} is not present in this checkout`,
    );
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

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const st = await fsp.lstat(filePath);
    return st.isFile() && !st.isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function removeIfPresent(filePath: string): Promise<void> {
  try {
    await fsp.unlink(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function removeGraphFamily(graphPath: string): Promise<void> {
  for (const file of [graphPath, `${graphPath}.wal`, `${graphPath}.shadow`]) {
    await removeIfPresent(file);
  }
}

async function syncFile(filePath: string): Promise<void> {
  // Windows FlushFileBuffers requires a writable descriptor.
  const handle = await fsp.open(filePath, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function newGraphGeneration(): string {
  return `${LBUG_DIRECTORY}.generation.${randomUUID().replaceAll('-', '')}`;
}

type MetadataSnapshot = ReadonlyArray<readonly [file: string, text: string | null]>;

async function snapshotMetadata(storagePath: string): Promise<MetadataSnapshot> {
  const snapshot: Array<readonly [string, string | null]> = [];
  for (const name of METADATA_FILES) {
    const file = path.join(storagePath, name);
    try {
      snapshot.push([file, await fsp.readFile(file, 'utf8')]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      snapshot.push([file, null]);
    }
  }
  return snapshot;
}

/**
 * The bundle can change after the pre-lock digest check. Publish only bytes
 * that were copied, hashed, and opened under the slot lock, under a fresh name
 * that no recovery file from an earlier graph can share.
 */
async function stageVerifiedGraph(args: {
  graphSrc: string;
  storagePath: string;
  manifest: IndexBundleManifest;
  portableMeta: RepoMeta;
  verify: GraphVerifier;
  rename: typeof retryRename;
}): Promise<string> {
  const graphFile = newGraphGeneration();
  const published = path.join(args.storagePath, graphFile);
  const staging = `${published}.staging.${randomUUID()}`;
  try {
    // Copy so the live graph never shares an inode with the portable bundle.
    await fsp.copyFile(args.graphSrc, staging, fsConstants.COPYFILE_EXCL);
    await syncFile(staging);
    if ((await sha256File(staging)) !== args.manifest.graphSha256) {
      throw new IndexTransferError(
        'Staged graph sha256 does not match manifest.graphSha256; the bundle changed during import',
      );
    }
    await args.verify(staging, args.portableMeta);
    await args.rename(staging, published);
    await syncEmbeddingJobDirectory(args.storagePath);
    return graphFile;
  } catch (error) {
    await removeGraphFamily(staging).catch(() => {});
    await removeGraphFamily(published).catch(() => {});
    if (error instanceof IndexTransferError) throw error;
    throw new IndexTransferError(
      `Import failed before publication: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Older binaries ignore `graphPath` and open `lbug`. Retire that name before
 * the metadata switch, keeping its inode under a private generation for open
 * readers and rollback, as analysis publication does.
 */
async function retireLegacyGraph(
  storagePath: string,
  priorMeta: RepoMeta | null,
  retirement: { retained?: string },
): Promise<void> {
  const legacy = path.join(storagePath, LBUG_DIRECTORY);
  if (!(await isRegularFile(legacy))) return;
  const retainedFile = newGraphGeneration();
  const retained = path.join(storagePath, retainedFile);
  await fsp.link(legacy, retained);
  retirement.retained = retained;
  if (priorMeta && resolveGraphPath(storagePath, priorMeta) === legacy) {
    await saveMeta(storagePath, { ...priorMeta, graphPath: retainedFile });
  }
  try {
    await fsp.unlink(legacy);
  } catch (error) {
    if (['EBUSY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      throw new IndexTransferError(
        'Cannot retire the legacy graph while a reader holds it. Stop older MCP/serve processes and retry; the previous index stays active.',
      );
    }
    throw error;
  }
  await syncEmbeddingJobDirectory(storagePath);
}

async function restorePriorSlot(args: {
  storagePath: string;
  metadata: MetadataSnapshot;
  retained?: string;
  published: string;
}): Promise<void> {
  if (args.retained) {
    const legacy = path.join(args.storagePath, LBUG_DIRECTORY);
    if (!(await fileExists(legacy))) await fsp.link(args.retained, legacy);
  }
  for (const [file, text] of args.metadata) {
    if (text === null) await removeIfPresent(file);
    else await writeFileAtomic(file, text);
  }
  if (args.retained) await removeIfPresent(args.retained);
  await removeGraphFamily(args.published);
}

export async function importIndexBundle(
  repoPath: string,
  bundleDir: string,
  options: {
    verifyGraph?: GraphVerifier;
    rename?: typeof retryRename;
  } = {},
): Promise<{ commit: string; storagePath: string }> {
  const verify = options.verifyGraph ?? verifyImportedGraph;
  const rename = options.rename ?? retryRename;

  const { manifest, portableMeta, graphSrc } = await loadBundle(bundleDir);
  await requireRegularFile(graphSrc, `Bundle graph missing at ${graphSrc}`);

  const localRemote = getRemoteUrl(repoPath);
  assertBundleIdentity(repoPath, manifest, portableMeta, localRemote);

  // Fast fail before taking the lock; the staged copy is hashed and opened again under it.
  const digest = await sha256File(graphSrc);
  if (digest !== manifest.graphSha256) {
    throw new IndexTransferError('Bundle graph sha256 does not match manifest.graphSha256');
  }
  await assertClosedGraphFile(graphSrc);

  const storagePath = resolveStoragePath(repoPath);
  await fsp.mkdir(storagePath, { recursive: true });

  return withExclusiveSlotLock(storagePath, async () => {
    if (await fileExists(path.join(storagePath, PUBLICATION_RECEIPT))) {
      throw new IndexTransferError(
        'A graph publication is pending in this slot; run analyze to recover it before importing',
      );
    }
    const priorMeta = await loadMeta(storagePath);
    const metadata = await snapshotMetadata(storagePath);
    const graphFile = await stageVerifiedGraph({
      graphSrc,
      storagePath,
      manifest,
      portableMeta,
      verify,
      rename,
    });
    const published = path.join(storagePath, graphFile);

    const retirement: { retained?: string } = {};
    try {
      await retireLegacyGraph(storagePath, priorMeta, retirement);
      const nextMeta: RepoMeta = {
        ...sanitizeRepoMetaForExport(portableMeta),
        repoPath: path.resolve(repoPath),
        storagePath: path.resolve(storagePath),
        graphPath: graphFile,
        lastCommit: manifest.commit,
        remoteUrl: localRemote ?? portableMeta.remoteUrl,
        schemaFingerprint: SCHEMA_FINGERPRINT,
        contentRetentionSchemaVersion: manifest.contentRetentionSchemaVersion,
        indexedAt: portableMeta.indexedAt || new Date().toISOString(),
      };
      // Readers move from the previous graph to the verified copy in this one write.
      await saveMeta(storagePath, nextMeta);
      await syncPublishedMetadata(storagePath, nextMeta);
      await ensureGitNexusIgnored(repoPath);
      await registerRepo(repoPath, nextMeta, { storagePath });
      if (retirement.retained) {
        // Recovery files of the retired name; a busy one is left for a later cleanup.
        for (const suffix of ['.wal', '.shadow']) {
          await removeIfPresent(path.join(storagePath, `${LBUG_DIRECTORY}${suffix}`)).catch(
            () => {},
          );
        }
      }
      return { commit: manifest.commit, storagePath };
    } catch (error) {
      try {
        await restorePriorSlot({
          storagePath,
          metadata,
          retained: retirement.retained,
          published,
        });
      } catch (restoreError) {
        throw new IndexTransferError(
          `Import failed and the previous index could not be restored: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`,
        );
      }
      throw error;
    }
  });
}
