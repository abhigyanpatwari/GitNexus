import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  INDEX_BUNDLE_FORMAT,
  INDEX_BUNDLE_GRAPH,
  INDEX_BUNDLE_MANIFEST,
  INDEX_BUNDLE_META,
  buildManifest,
  exportIndexBundle,
  importIndexBundle,
  sanitizeRepoMetaForExport,
  sha256File,
  validateManifestShape,
} from '../../src/core/index-transfer.js';
import {
  NODE_SCHEMA_QUERIES,
  REL_SCHEMA_QUERIES,
  SCHEMA_FINGERPRINT,
} from '../../src/core/lbug/schema.js';
import { createLbugDatabase } from '../../src/core/lbug/lbug-config.js';
import { CONTENT_RETENTION_SCHEMA_VERSION, type RepoMeta } from '../../src/storage/repo-meta.js';
import { loadMeta, saveMeta } from '../../src/storage/repo-manager.js';
import { resolveGraphPath } from '../../src/storage/shared-store.js';
import { LBUG_DIRECTORY } from '../../src/storage/storage-constants.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    .toString()
    .trim();

async function initRepo(root: string, remote: string): Promise<{ commit: string; repo: string }> {
  const repo = path.join(root, 'repo');
  await fs.mkdir(repo, { recursive: true });
  git(repo, 'init');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'remote', 'add', 'origin', remote);
  await fs.writeFile(path.join(repo, 'README.md'), 'hello\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-m', 'init');
  return { repo, commit: git(repo, 'rev-parse', 'HEAD') };
}

function sampleMeta(repoPath: string, storagePath: string, commit: string): RepoMeta {
  return {
    repoPath,
    storagePath,
    graphPath: '/abs/shared/commits/deadbeef-key/lbug',
    lastCommit: commit,
    indexedAt: '2026-01-01T00:00:00.000Z',
    remoteUrl: 'https://example.com/org/repo',
    schemaFingerprint: SCHEMA_FINGERPRINT,
    contentRetention: 'full',
    contentRetentionSchemaVersion: CONTENT_RETENTION_SCHEMA_VERSION,
    ftsProfile: 'full',
    runnerIdentity: {
      schemaVersion: 4,
      runtime: {
        executablePath: '/usr/bin/node',
        version: '22',
        platform: 'linux',
        architecture: 'x64',
        modulesAbi: '127',
        libc: 'glibc',
      },
      cliVersion: '1.6.12',
      invokedArtifact: { path: '/tmp/cli.js', digest: 'a'.repeat(64) },
      build: {
        kind: 'source',
        rootPath: '/tmp',
        canonicalization: 'gitnexus-analyzer-build-v2',
        digest: 'b'.repeat(64),
      },
      dependencyRuntime: {
        manifestPath: '/tmp/package.json',
        lockfilePath: null,
        canonicalization: 'gitnexus-analyzer-dependency-runtime-v4',
        packageCount: 1,
        artifactCount: 1,
        digest: 'c'.repeat(64),
      },
    },
    vectorGeneration: {
      version: 1,
      identity: 'vec',
      graphGeneration: 'g',
      vectorIdentity: 'v',
      inputIdentity: 'i',
      dimensions: 384,
      nodes: 1,
      chunks: 1,
      indexKind: 'hnsw',
    },
    embeddingDims: 384,
    fileHashes: { 'README.md': 'd'.repeat(64) },
    // Clean coverage receipt: export refuses dirty or legacy indexes without it.
    indexCoverage: { maxFileSizeBytes: 1024 * 1024, dirtyPaths: [] },
    stats: { files: 1, nodes: 2, edges: 1, embeddings: 9 },
    capabilities: {
      graph: { provider: 'ladybug', status: 'available' },
      fts: { provider: 'ladybug-fts', status: 'available' },
      vectorSearch: { provider: 'hnsw', status: 'vector-index', exactScanLimit: 0 },
    },
  };
}

describe('sanitizeRepoMetaForExport', () => {
  it('strips absolute paths and vector fields while keeping incremental receipts', () => {
    const sanitized = sanitizeRepoMetaForExport(
      sampleMeta('/tmp/repo', '/tmp/repo/.gitnexus', 'a'.repeat(40)),
    );
    expect(sanitized.repoPath).toBeUndefined();
    expect(sanitized.storagePath).toBeUndefined();
    expect(sanitized.graphPath).toBeUndefined();
    expect(sanitized.runnerIdentity).toBeUndefined();
    expect(sanitized.vectorGeneration).toBeUndefined();
    expect(sanitized.embeddingDims).toBeUndefined();
    expect(sanitized.fileHashes?.['README.md']).toBe('d'.repeat(64));
    expect(sanitized.stats?.embeddings).toBeUndefined();
    expect(sanitized.stats?.nodes).toBe(2);
    expect(sanitized.capabilities?.vectorSearch.status).toBe('unavailable');
    expect(sanitized.schemaFingerprint).toBe(SCHEMA_FINGERPRINT);
  });
});

describe('validateManifestShape', () => {
  it('accepts a well-formed format-1 manifest', () => {
    const manifest = buildManifest({
      commit: 'a'.repeat(40),
      branch: 'main',
      remoteUrl: 'https://example.com/org/repo',
      graphSha256: 'b'.repeat(64),
      contentRetentionSchemaVersion: CONTENT_RETENTION_SCHEMA_VERSION,
    });
    expect(validateManifestShape(manifest).format).toBe(INDEX_BUNDLE_FORMAT);
    expect(manifest.contentRetentionSchemaVersion).toBe(CONTENT_RETENTION_SCHEMA_VERSION);
  });

  it('accepts an uppercase sha256 digest and compares it in lowercase', () => {
    const manifest = buildManifest({
      commit: 'a'.repeat(40),
      remoteUrl: 'https://example.com/org/repo',
      graphSha256: 'B'.repeat(64),
      contentRetentionSchemaVersion: CONTENT_RETENTION_SCHEMA_VERSION,
    });
    expect(validateManifestShape(manifest).graphSha256).toBe('b'.repeat(64));
  });

  it('rejects a short commit before looking at the digest', () => {
    expect(() => validateManifestShape({ format: 99 })).toThrow(/Unsupported bundle format/);
    expect(() =>
      validateManifestShape({
        format: 1,
        commit: 'short',
        schemaFingerprint: 'x',
        graphSha256: 'y',
        contentRetentionSchemaVersion: 1,
        cliVersion: '1',
      }),
    ).toThrow(/40-char/);
  });

  it('rejects a malformed graph digest when the commit is well-formed', () => {
    expect(() =>
      validateManifestShape({
        format: 1,
        commit: 'a'.repeat(40),
        schemaFingerprint: 'x',
        graphSha256: 'y',
        contentRetentionSchemaVersion: 1,
        cliVersion: '1',
      }),
    ).toThrow(/sha256 hex digest/);
  });
});

describe('exportIndexBundle / importIndexBundle', () => {
  let root: string;
  const previousHome = process.env.GITNEXUS_HOME;
  const previousStorage = process.env.GITNEXUS_STORAGE_PATH;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-index-transfer-'));
    process.env.GITNEXUS_HOME = path.join(root, 'home');
    delete process.env.GITNEXUS_STORAGE_PATH;
  });

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.GITNEXUS_HOME;
    else process.env.GITNEXUS_HOME = previousHome;
    if (previousStorage === undefined) delete process.env.GITNEXUS_STORAGE_PATH;
    else process.env.GITNEXUS_STORAGE_PATH = previousStorage;
    await fs.rm(root, { recursive: true, force: true });
  });

  it('exports a pristine index and imports it into a sibling checkout', async () => {
    const remote = 'https://example.com/org/portable-index';
    const source = await initRepo(path.join(root, 'source'), remote);
    const target = await initRepo(path.join(root, 'target'), remote);
    // Match commits: fetch source commit into target via bundle of objects
    const bundle = path.join(root, 'objects.bundle');
    git(source.repo, 'bundle', 'create', bundle, 'HEAD');
    git(target.repo, 'fetch', bundle, 'HEAD:refs/heads/imported');
    git(target.repo, 'checkout', 'imported');

    const storagePath = path.join(source.repo, '.gitnexus');
    await fs.mkdir(storagePath, { recursive: true });
    const graphPath = path.join(storagePath, LBUG_DIRECTORY);
    await fs.writeFile(graphPath, 'closed-graph-bytes');
    const meta = sampleMeta(source.repo, storagePath, source.commit);
    meta.remoteUrl = remote.replace(/\.git$/, '');
    // getRemoteUrl normalizes; sample uses same host form without .git
    await saveMeta(storagePath, meta);

    const outDir = path.join(root, 'bundle');
    const verify = vi.fn(async () => undefined);
    const manifest = await exportIndexBundle(source.repo, outDir, { verifyGraph: verify });
    expect(manifest.commit).toBe(source.commit);
    expect(await fs.readFile(path.join(outDir, INDEX_BUNDLE_GRAPH), 'utf8')).toBe(
      'closed-graph-bytes',
    );
    const exportedMeta = JSON.parse(
      await fs.readFile(path.join(outDir, INDEX_BUNDLE_META), 'utf8'),
    ) as RepoMeta;
    expect(exportedMeta.repoPath).toBeUndefined();
    expect(exportedMeta.vectorGeneration).toBeUndefined();
    expect(verify).toHaveBeenCalled();

    const targetStorage = path.join(target.repo, '.gitnexus');
    await fs.mkdir(targetStorage, { recursive: true });
    const oldGraph = path.join(targetStorage, LBUG_DIRECTORY);
    await fs.writeFile(oldGraph, 'OLD-INDEX');
    await saveMeta(targetStorage, {
      ...sampleMeta(target.repo, targetStorage, target.commit),
      lastCommit: git(target.repo, 'rev-parse', 'HEAD'),
      remoteUrl: meta.remoteUrl,
    });

    const imported = await importIndexBundle(target.repo, outDir, { verifyGraph: verify });
    expect(imported.commit).toBe(source.commit);
    // The verifier opened the staged copy under the slot lock, not the bundle file.
    expect(verify).toHaveBeenLastCalledWith(
      expect.stringMatching(/^.*[\\/]lbug\.generation\.[a-f0-9]{32}\.staging\.[a-f0-9-]{36}$/),
      expect.anything(),
    );
    const after = JSON.parse(
      await fs.readFile(path.join(targetStorage, 'gitnexus.json'), 'utf8'),
    ) as RepoMeta;
    const liveGraph = path.join(targetStorage, await publishedGraphFile(targetStorage));
    expect(await fs.readFile(liveGraph, 'utf8')).toBe('closed-graph-bytes');
    const liveStat = await fs.stat(liveGraph);
    const bundleStat = await fs.stat(path.join(outDir, INDEX_BUNDLE_GRAPH));
    if (liveStat.ino !== 0 && bundleStat.ino !== 0) {
      expect(liveStat.ino).not.toBe(bundleStat.ino);
    }
    await fs.writeFile(liveGraph, 'mutated-live-graph');
    expect(await fs.readFile(path.join(outDir, INDEX_BUNDLE_GRAPH), 'utf8')).toBe(
      'closed-graph-bytes',
    );
    expect(after.repoPath).toBe(path.resolve(target.repo));
    expect(after.storagePath).toBe(path.resolve(targetStorage));
    expect(after.lastCommit).toBe(source.commit);
    expect(after.contentRetentionSchemaVersion).toBe(CONTENT_RETENTION_SCHEMA_VERSION);
    // Older binaries open `lbug`, so that name is retired; its inode stays readable.
    await expect(fs.lstat(oldGraph)).rejects.toMatchObject({ code: 'ENOENT' });
    const retained = (await generationFiles(targetStorage)).filter((f) => f !== after.graphPath);
    expect(retained).toHaveLength(1);
    expect(await fs.readFile(path.join(targetStorage, retained[0]), 'utf8')).toBe('OLD-INDEX');
  });

  it('refuses export when the working tree is dirty', async () => {
    const source = await initRepo(path.join(root, 'dirty'), 'https://example.com/org/dirty');
    const storagePath = path.join(source.repo, '.gitnexus');
    await fs.mkdir(storagePath, { recursive: true });
    await fs.writeFile(path.join(storagePath, LBUG_DIRECTORY), 'graph');
    await saveMeta(storagePath, sampleMeta(source.repo, storagePath, source.commit));
    await fs.writeFile(path.join(source.repo, 'README.md'), 'dirty\n');
    await expect(
      exportIndexBundle(source.repo, path.join(root, 'out'), {
        verifyGraph: async () => undefined,
      }),
    ).rejects.toThrow(/pristine/i);
  });

  it('refuses export when the index was built from a dirty snapshot', async () => {
    const source = await initRepo(
      path.join(root, 'indexed-dirty'),
      'https://example.com/org/indexed-dirty',
    );
    const storagePath = path.join(source.repo, '.gitnexus');
    await fs.mkdir(storagePath, { recursive: true });
    await fs.writeFile(path.join(storagePath, LBUG_DIRECTORY), 'graph');
    const meta = sampleMeta(source.repo, storagePath, source.commit);
    meta.indexCoverage = { maxFileSizeBytes: 1024 * 1024, dirtyPaths: ['README.md'] };
    await saveMeta(storagePath, meta);
    await expect(
      exportIndexBundle(source.repo, path.join(root, 'out-indexed-dirty'), {
        verifyGraph: async () => undefined,
      }),
    ).rejects.toThrow(/dirty working tree/i);
  });

  it('refuses export when indexCoverage has no dirtyPaths receipt', async () => {
    const source = await initRepo(
      path.join(root, 'no-coverage'),
      'https://example.com/org/no-coverage',
    );
    const storagePath = path.join(source.repo, '.gitnexus');
    await fs.mkdir(storagePath, { recursive: true });
    await fs.writeFile(path.join(storagePath, LBUG_DIRECTORY), 'graph');
    const meta = sampleMeta(source.repo, storagePath, source.commit);
    delete meta.indexCoverage;
    await saveMeta(storagePath, meta);
    await expect(
      exportIndexBundle(source.repo, path.join(root, 'out-no-coverage'), {
        verifyGraph: async () => undefined,
      }),
    ).rejects.toThrow(/indexCoverage receipt/i);
  });

  it('leaves the live graph byte-identical when rename fails', async () => {
    const remote = 'https://example.com/org/rename-fail';
    const source = await initRepo(path.join(root, 'src2'), remote);
    const target = await initRepo(path.join(root, 'dst2'), remote);
    const bundlePath = path.join(root, 'objects2.bundle');
    git(source.repo, 'bundle', 'create', bundlePath, 'HEAD');
    git(target.repo, 'fetch', bundlePath, 'HEAD:refs/heads/imported');
    git(target.repo, 'checkout', 'imported');

    const storagePath = path.join(source.repo, '.gitnexus');
    await fs.mkdir(storagePath, { recursive: true });
    await fs.writeFile(path.join(storagePath, LBUG_DIRECTORY), 'NEW-GRAPH');
    const meta = sampleMeta(source.repo, storagePath, source.commit);
    meta.remoteUrl = getNormalizedRemote(remote);
    await saveMeta(storagePath, meta);
    const outDir = path.join(root, 'bundle2');
    await exportIndexBundle(source.repo, outDir, { verifyGraph: async () => undefined });

    const targetStorage = path.join(target.repo, '.gitnexus');
    await fs.mkdir(targetStorage, { recursive: true });
    const live = path.join(targetStorage, LBUG_DIRECTORY);
    await fs.writeFile(live, 'KEEP-ME');
    await saveMeta(targetStorage, {
      ...sampleMeta(target.repo, targetStorage, git(target.repo, 'rev-parse', 'HEAD')),
      remoteUrl: meta.remoteUrl,
    });
    const before = await slotSnapshot(targetStorage);

    await expect(
      importIndexBundle(target.repo, outDir, {
        verifyGraph: async () => undefined,
        rename: async () => {
          throw new Error('simulated rename failure');
        },
      }),
    ).rejects.toThrow(/Import failed before publication: simulated rename failure/);
    expect(await fs.readFile(live, 'utf8')).toBe('KEEP-ME');
    expect(await slotSnapshot(targetStorage)).toEqual(before);
  });

  it('rejects a tampered graph digest before touching the live index', async () => {
    const remote = 'https://example.com/org/tamper';
    const source = await initRepo(path.join(root, 'src3'), remote);
    const target = await initRepo(path.join(root, 'dst3'), remote);
    const bundlePath = path.join(root, 'objects3.bundle');
    git(source.repo, 'bundle', 'create', bundlePath, 'HEAD');
    git(target.repo, 'fetch', bundlePath, 'HEAD:refs/heads/imported');
    git(target.repo, 'checkout', 'imported');

    const storagePath = path.join(source.repo, '.gitnexus');
    await fs.mkdir(storagePath, { recursive: true });
    await fs.writeFile(path.join(storagePath, LBUG_DIRECTORY), 'GRAPH');
    const meta = sampleMeta(source.repo, storagePath, source.commit);
    meta.remoteUrl = getNormalizedRemote(remote);
    await saveMeta(storagePath, meta);
    const outDir = path.join(root, 'bundle3');
    await exportIndexBundle(source.repo, outDir, { verifyGraph: async () => undefined });
    await fs.writeFile(path.join(outDir, INDEX_BUNDLE_GRAPH), 'TAMPERED');

    const targetStorage = path.join(target.repo, '.gitnexus');
    await fs.mkdir(targetStorage, { recursive: true });
    const live = path.join(targetStorage, LBUG_DIRECTORY);
    await fs.writeFile(live, 'OLD');
    await saveMeta(targetStorage, {
      ...sampleMeta(target.repo, targetStorage, git(target.repo, 'rev-parse', 'HEAD')),
      remoteUrl: meta.remoteUrl,
    });

    await expect(
      importIndexBundle(target.repo, outDir, {
        verifyGraph: async () => undefined,
      }),
    ).rejects.toThrow(/sha256/);
    expect(await fs.readFile(live, 'utf8')).toBe('OLD');
  });

  it('refuses export when neither meta nor checkout has a remoteUrl', async () => {
    const repo = path.join(root, 'no-remote');
    await fs.mkdir(repo, { recursive: true });
    git(repo, 'init');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'commit.gpgsign', 'false');
    await fs.writeFile(path.join(repo, 'README.md'), 'hello\n');
    git(repo, 'add', 'README.md');
    git(repo, 'commit', '-m', 'init');
    const commit = git(repo, 'rev-parse', 'HEAD');
    const storagePath = path.join(repo, '.gitnexus');
    await fs.mkdir(storagePath, { recursive: true });
    await fs.writeFile(path.join(storagePath, LBUG_DIRECTORY), 'graph');
    const meta = sampleMeta(repo, storagePath, commit);
    delete meta.remoteUrl;
    await saveMeta(storagePath, meta);
    await expect(
      exportIndexBundle(repo, path.join(root, 'out-no-remote'), {
        verifyGraph: async () => undefined,
      }),
    ).rejects.toThrow(/remoteUrl/i);
  });

  it('rejects import when bundle meta retention version disagrees with the manifest', async () => {
    const remote = 'https://example.com/org/retention-drift';
    const source = await initRepo(path.join(root, 'src-retention'), remote);
    const target = await initRepo(path.join(root, 'dst-retention'), remote);
    const bundlePath = path.join(root, 'objects-retention.bundle');
    git(source.repo, 'bundle', 'create', bundlePath, 'HEAD');
    git(target.repo, 'fetch', bundlePath, 'HEAD:refs/heads/imported');
    git(target.repo, 'checkout', 'imported');

    const storagePath = path.join(source.repo, '.gitnexus');
    await fs.mkdir(storagePath, { recursive: true });
    await fs.writeFile(path.join(storagePath, LBUG_DIRECTORY), 'GRAPH');
    const meta = sampleMeta(source.repo, storagePath, source.commit);
    meta.remoteUrl = getNormalizedRemote(remote);
    await saveMeta(storagePath, meta);
    const outDir = path.join(root, 'bundle-retention');
    await exportIndexBundle(source.repo, outDir, { verifyGraph: async () => undefined });

    const portableMeta = JSON.parse(
      await fs.readFile(path.join(outDir, INDEX_BUNDLE_META), 'utf8'),
    ) as RepoMeta;
    portableMeta.contentRetentionSchemaVersion = CONTENT_RETENTION_SCHEMA_VERSION + 1;
    await fs.writeFile(path.join(outDir, INDEX_BUNDLE_META), `${JSON.stringify(portableMeta)}\n`);

    const targetStorage = path.join(target.repo, '.gitnexus');
    await fs.mkdir(targetStorage, { recursive: true });
    const live = path.join(targetStorage, LBUG_DIRECTORY);
    await fs.writeFile(live, 'OLD');
    await saveMeta(targetStorage, {
      ...sampleMeta(target.repo, targetStorage, git(target.repo, 'rev-parse', 'HEAD')),
      remoteUrl: meta.remoteUrl,
    });

    await expect(
      importIndexBundle(target.repo, outDir, {
        verifyGraph: async () => undefined,
      }),
    ).rejects.toThrow(/contentRetentionSchemaVersion/);
    expect(await fs.readFile(live, 'utf8')).toBe('OLD');
  });

  it('rejects import when bundle meta.lastCommit disagrees with the manifest', async () => {
    const remote = 'https://example.com/org/commit-drift';
    const source = await initRepo(path.join(root, 'src4'), remote);
    const target = await initRepo(path.join(root, 'dst4'), remote);
    const bundlePath = path.join(root, 'objects4.bundle');
    git(source.repo, 'bundle', 'create', bundlePath, 'HEAD');
    git(target.repo, 'fetch', bundlePath, 'HEAD:refs/heads/imported');
    git(target.repo, 'checkout', 'imported');

    const storagePath = path.join(source.repo, '.gitnexus');
    await fs.mkdir(storagePath, { recursive: true });
    await fs.writeFile(path.join(storagePath, LBUG_DIRECTORY), 'GRAPH');
    const meta = sampleMeta(source.repo, storagePath, source.commit);
    meta.remoteUrl = getNormalizedRemote(remote);
    await saveMeta(storagePath, meta);
    const outDir = path.join(root, 'bundle4');
    await exportIndexBundle(source.repo, outDir, { verifyGraph: async () => undefined });

    const portableMeta = JSON.parse(
      await fs.readFile(path.join(outDir, INDEX_BUNDLE_META), 'utf8'),
    ) as RepoMeta;
    portableMeta.lastCommit = 'f'.repeat(40);
    await fs.writeFile(path.join(outDir, INDEX_BUNDLE_META), `${JSON.stringify(portableMeta)}\n`);

    await expect(
      importIndexBundle(target.repo, outDir, {
        verifyGraph: async () => undefined,
      }),
    ).rejects.toThrow(/lastCommit/);
  });

  it('restores the previous graph and metadata when import fails after promotion', async () => {
    const remote = 'https://example.com/org/rollback';
    const source = await initRepo(path.join(root, 'src5'), remote);
    const target = await initRepo(path.join(root, 'dst5'), remote);
    const bundlePath = path.join(root, 'objects5.bundle');
    git(source.repo, 'bundle', 'create', bundlePath, 'HEAD');
    git(target.repo, 'fetch', bundlePath, 'HEAD:refs/heads/imported');

    const storagePath = path.join(source.repo, '.gitnexus');
    await fs.mkdir(storagePath, { recursive: true });
    await fs.writeFile(path.join(storagePath, LBUG_DIRECTORY), 'NEW-GRAPH');
    const meta = sampleMeta(source.repo, storagePath, source.commit);
    meta.remoteUrl = getNormalizedRemote(remote);
    await saveMeta(storagePath, meta);
    const outDir = path.join(root, 'bundle5');
    await exportIndexBundle(source.repo, outDir, { verifyGraph: async () => undefined });

    await fs.writeFile(path.join(target.repo, 'TARGET.md'), 'target\n');
    git(target.repo, 'add', 'TARGET.md');
    git(target.repo, 'commit', '-m', 'target');
    const targetStorage = path.join(target.repo, '.gitnexus');
    await fs.mkdir(targetStorage, { recursive: true });
    const live = path.join(targetStorage, LBUG_DIRECTORY);
    await fs.writeFile(live, 'KEEP-ME');
    const priorCommit = git(target.repo, 'rev-parse', 'HEAD');
    await saveMeta(targetStorage, {
      ...sampleMeta(target.repo, targetStorage, priorCommit),
      remoteUrl: meta.remoteUrl,
    });
    const before = await slotSnapshot(targetStorage);
    const liveInode = (await fs.stat(live)).ino;

    const blockedHome = path.join(root, 'home-file');
    await fs.writeFile(blockedHome, 'not-a-directory');
    process.env.GITNEXUS_HOME = blockedHome;

    await expect(
      importIndexBundle(target.repo, outDir, {
        verifyGraph: async () => undefined,
      }),
    ).rejects.toThrow(/ENOTDIR|registry/);
    expect(await fs.readFile(live, 'utf8')).toBe('KEEP-ME');
    expect((await fs.stat(live)).ino).toBe(liveInode);
    expect(await slotSnapshot(targetStorage)).toEqual(before);
    const restored = JSON.parse(
      await fs.readFile(path.join(targetStorage, 'gitnexus.json'), 'utf8'),
    ) as RepoMeta;
    expect(restored.lastCommit).toBe(priorCommit);
    expect(await fs.readFile(path.join(outDir, INDEX_BUNDLE_GRAPH), 'utf8')).toBe('NEW-GRAPH');
  });

  async function preparedImport(
    name: string,
    targetMeta: (meta: RepoMeta) => RepoMeta = (meta) => meta,
  ) {
    const remote = `https://example.com/org/${name}`;
    const source = await initRepo(path.join(root, `src-${name}`), remote);
    const target = await initRepo(path.join(root, `dst-${name}`), remote);
    const objects = path.join(root, `objects-${name}.bundle`);
    git(source.repo, 'bundle', 'create', objects, 'HEAD');
    git(target.repo, 'fetch', objects, 'HEAD:refs/heads/imported');
    // Same tree, message, and author collide within one second. Give the target
    // its own commit so a metadata switch that leaves lastCommit unchanged fails.
    await fs.writeFile(path.join(target.repo, 'TARGET.md'), 'target\n');
    git(target.repo, 'add', 'TARGET.md');
    git(target.repo, 'commit', '-m', 'target');

    const sourceStorage = path.join(source.repo, '.gitnexus');
    await fs.mkdir(sourceStorage, { recursive: true });
    await fs.writeFile(path.join(sourceStorage, LBUG_DIRECTORY), 'NEW-GRAPH');
    const meta = sampleMeta(source.repo, sourceStorage, source.commit);
    meta.remoteUrl = getNormalizedRemote(remote);
    await saveMeta(sourceStorage, meta);
    const outDir = path.join(root, `bundle-${name}`);
    await exportIndexBundle(source.repo, outDir, { verifyGraph: async () => undefined });

    const targetStorage = path.join(target.repo, '.gitnexus');
    await fs.mkdir(targetStorage, { recursive: true });
    const priorCommit = git(target.repo, 'rev-parse', 'HEAD');
    await saveMeta(
      targetStorage,
      targetMeta({
        ...sampleMeta(target.repo, targetStorage, priorCommit),
        remoteUrl: meta.remoteUrl,
      }),
    );
    return { target, outDir, targetStorage, priorCommit, importedCommit: source.commit };
  }

  it('rejects a bundle graph rewritten after the pre-lock digest check', async () => {
    const { target, outDir, targetStorage } = await preparedImport('rewritten');
    await fs.writeFile(path.join(targetStorage, LBUG_DIRECTORY), 'OLD');
    const before = await slotSnapshot(targetStorage);
    const bundleGraph = path.join(outDir, INDEX_BUNDLE_GRAPH);
    const copyFile = fs.copyFile.bind(fs);
    const spy = vi.spyOn(fs, 'copyFile').mockImplementation(async (src, dest, mode) => {
      if (src === bundleGraph) await fs.writeFile(bundleGraph, 'REWRITTEN-AFTER-CHECK');
      return copyFile(src, dest, mode);
    });
    try {
      await expect(
        importIndexBundle(target.repo, outDir, { verifyGraph: async () => undefined }),
      ).rejects.toThrow(/Staged graph sha256 does not match/);
    } finally {
      spy.mockRestore();
    }
    expect(await slotSnapshot(targetStorage)).toEqual(before);
  });

  it('never pairs recovery files of the previous graph with the imported graph', async () => {
    const { target, outDir, targetStorage } = await preparedImport('sidecars');
    await fs.writeFile(path.join(targetStorage, LBUG_DIRECTORY), 'OLD');
    await fs.writeFile(path.join(targetStorage, `${LBUG_DIRECTORY}.wal`), 'STALE-WAL');
    await fs.writeFile(path.join(targetStorage, `${LBUG_DIRECTORY}.shadow`), 'STALE-SHADOW');

    await importIndexBundle(target.repo, outDir, { verifyGraph: async () => undefined });

    const published = await publishedGraphFile(targetStorage);
    expect(await fs.readFile(path.join(targetStorage, published), 'utf8')).toBe('NEW-GRAPH');
    const entries = await fs.readdir(targetStorage);
    expect(entries).not.toContain(`${published}.wal`);
    expect(entries).not.toContain(`${published}.shadow`);
    expect(entries).not.toContain(`${LBUG_DIRECTORY}.wal`);
    expect(entries).not.toContain(`${LBUG_DIRECTORY}.shadow`);
  });

  it('rejects a bundle graph that still has recovery files', async () => {
    const { target, outDir, targetStorage } = await preparedImport('bundle-sidecar');
    await fs.writeFile(path.join(targetStorage, LBUG_DIRECTORY), 'OLD');
    await fs.writeFile(path.join(outDir, `${INDEX_BUNDLE_GRAPH}.wal`), 'UNCONSOLIDATED');
    const before = await slotSnapshot(targetStorage);

    await expect(
      importIndexBundle(target.repo, outDir, { verifyGraph: async () => undefined }),
    ).rejects.toThrow(/residual recovery files/);
    expect(await slotSnapshot(targetStorage)).toEqual(before);
  });

  it('keeps the previous index active until the metadata switch', async () => {
    const { target, outDir, targetStorage, priorCommit, importedCommit } =
      await preparedImport('switch');
    await fs.writeFile(path.join(targetStorage, LBUG_DIRECTORY), 'OLD');
    const seen: Array<{ commit?: string; graph: string }> = [];
    const observe = async () => {
      const current = await loadMeta(targetStorage);
      seen.push({
        commit: current?.lastCommit,
        graph: await fs.readFile(resolveGraphPath(targetStorage, current ?? undefined), 'utf8'),
      });
    };

    await importIndexBundle(target.repo, outDir, {
      verifyGraph: observe,
      rename: async (from, to) => {
        await observe();
        await fs.rename(from, to);
        await observe();
      },
    });

    expect(seen).toEqual(Array.from({ length: 3 }, () => ({ commit: priorCommit, graph: 'OLD' })));
    const after = await loadMeta(targetStorage);
    expect(after?.lastCommit).toBe(importedCommit);
    expect(await fs.readFile(resolveGraphPath(targetStorage, after ?? undefined), 'utf8')).toBe(
      'NEW-GRAPH',
    );
  });

  it('publishes beside the previous generation without rewriting it', async () => {
    const previous = `${LBUG_DIRECTORY}.generation.${'a'.repeat(32)}`;
    const { target, outDir, targetStorage } = await preparedImport('generation', (meta) => ({
      ...meta,
      graphPath: previous,
    }));
    await fs.writeFile(path.join(targetStorage, previous), 'OLD-GENERATION');

    await importIndexBundle(target.repo, outDir, { verifyGraph: async () => undefined });

    const published = await publishedGraphFile(targetStorage);
    expect(published).not.toBe(previous);
    expect(await fs.readFile(path.join(targetStorage, published), 'utf8')).toBe('NEW-GRAPH');
    // Open readers keep the previous generation; the next analysis reclaims it.
    expect(await fs.readFile(path.join(targetStorage, previous), 'utf8')).toBe('OLD-GENERATION');
    expect(await fs.readdir(targetStorage)).not.toContain(LBUG_DIRECTORY);
  });

  it('leaves the slot unchanged when a reader holds the legacy graph', async () => {
    const { target, outDir, targetStorage } = await preparedImport('busy-legacy');
    const live = path.join(targetStorage, LBUG_DIRECTORY);
    await fs.writeFile(live, 'KEEP-ME');
    const before = await slotSnapshot(targetStorage);
    const unlink = fs.unlink.bind(fs);
    const spy = vi.spyOn(fs, 'unlink').mockImplementation(async (file) => {
      if (file === live) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return unlink(file);
    });
    try {
      await expect(
        importIndexBundle(target.repo, outDir, { verifyGraph: async () => undefined }),
      ).rejects.toThrow(/Cannot retire the legacy graph/);
    } finally {
      spy.mockRestore();
    }
    expect(await slotSnapshot(targetStorage)).toEqual(before);
  });

  it('refuses import while a graph publication is pending', async () => {
    const { target, outDir, targetStorage } = await preparedImport('pending');
    await fs.writeFile(path.join(targetStorage, LBUG_DIRECTORY), 'OLD');
    await fs.writeFile(path.join(targetStorage, 'analysis-publication.json'), '{}');
    const before = await slotSnapshot(targetStorage);

    await expect(
      importIndexBundle(target.repo, outDir, { verifyGraph: async () => undefined }),
    ).rejects.toThrow(/publication is pending/);
    expect(await slotSnapshot(targetStorage)).toEqual(before);
  });

  it('imports a bundle whose manifest digest is uppercase hex', async () => {
    const { target, outDir, targetStorage, importedCommit } = await preparedImport('upper-digest');
    const manifestPath = path.join(outDir, INDEX_BUNDLE_MANIFEST);
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as { graphSha256: string };
    manifest.graphSha256 = manifest.graphSha256.toUpperCase();
    await fs.writeFile(manifestPath, `${JSON.stringify(manifest)}\n`);

    const imported = await importIndexBundle(target.repo, outDir, {
      verifyGraph: async () => undefined,
    });
    expect(imported.commit).toBe(importedCommit);
    expect((await loadMeta(targetStorage))?.lastCommit).toBe(importedCommit);
  });

  it('rejects a LadybugDB graph that has no GitNexus tables and keeps the previous index', async () => {
    const remote = 'https://example.com/org/unrelated-graph';
    const source = await initRepo(path.join(root, 'src-unrelated'), remote);
    const target = await initRepo(path.join(root, 'dst-unrelated'), remote);
    const objects = path.join(root, 'objects-unrelated.bundle');
    git(source.repo, 'bundle', 'create', objects, 'HEAD');
    git(target.repo, 'fetch', objects, 'HEAD:refs/heads/imported');
    git(target.repo, 'checkout', 'imported');

    const sourceStorage = path.join(source.repo, '.gitnexus');
    await fs.mkdir(sourceStorage, { recursive: true });
    await writeClosedGraph(path.join(sourceStorage, LBUG_DIRECTORY), [
      'CREATE NODE TABLE Unrelated (id STRING, PRIMARY KEY(id))',
    ]);
    const sourceMeta = sampleMeta(source.repo, sourceStorage, source.commit);
    sourceMeta.remoteUrl = remote;
    sourceMeta.capabilities = {
      graph: { provider: 'ladybug', status: 'available' },
      fts: { provider: 'ladybug-fts', status: 'unavailable' },
      vectorSearch: { provider: 'hnsw', status: 'vector-index', exactScanLimit: 0 },
    };
    await saveMeta(sourceStorage, sourceMeta);

    await expect(
      exportIndexBundle(source.repo, path.join(root, 'bundle-unrelated')),
    ).rejects.toThrow(/missing GitNexus tables/);

    const handmade = path.join(root, 'handmade-unrelated');
    await fs.mkdir(handmade, { recursive: true });
    await fs.copyFile(
      path.join(sourceStorage, LBUG_DIRECTORY),
      path.join(handmade, INDEX_BUNDLE_GRAPH),
    );
    const portable = sanitizeRepoMetaForExport(sourceMeta);
    await fs.writeFile(path.join(handmade, INDEX_BUNDLE_META), `${JSON.stringify(portable)}\n`);
    await fs.writeFile(
      path.join(handmade, INDEX_BUNDLE_MANIFEST),
      `${JSON.stringify(
        buildManifest({
          commit: source.commit,
          remoteUrl: remote,
          graphSha256: await sha256File(path.join(handmade, INDEX_BUNDLE_GRAPH)),
          contentRetentionSchemaVersion: CONTENT_RETENTION_SCHEMA_VERSION,
        }),
      )}\n`,
    );

    const targetStorage = path.join(target.repo, '.gitnexus');
    await fs.mkdir(targetStorage, { recursive: true });
    const live = path.join(targetStorage, LBUG_DIRECTORY);
    await fs.writeFile(live, 'KEEP-ME');
    await saveMeta(targetStorage, {
      ...sampleMeta(target.repo, targetStorage, git(target.repo, 'rev-parse', 'HEAD')),
      remoteUrl: remote,
    });
    const before = await slotSnapshot(targetStorage);

    await expect(importIndexBundle(target.repo, handmade)).rejects.toThrow(
      /missing GitNexus tables/,
    );
    expect(await fs.readFile(live, 'utf8')).toBe('KEEP-ME');
    expect(await slotSnapshot(targetStorage)).toEqual(before);
  });

  it('accepts a closed graph that contains the GitNexus tables', async () => {
    const remote = 'https://example.com/org/schema-ok';
    const source = await initRepo(path.join(root, 'src-schema'), remote);
    const target = await initRepo(path.join(root, 'dst-schema'), remote);
    const objects = path.join(root, 'objects-schema.bundle');
    git(source.repo, 'bundle', 'create', objects, 'HEAD');
    git(target.repo, 'fetch', objects, 'HEAD:refs/heads/imported');
    git(target.repo, 'checkout', 'imported');

    const sourceStorage = path.join(source.repo, '.gitnexus');
    await fs.mkdir(sourceStorage, { recursive: true });
    await writeClosedGraph(path.join(sourceStorage, LBUG_DIRECTORY), [
      ...NODE_SCHEMA_QUERIES,
      ...REL_SCHEMA_QUERIES,
    ]);
    const sourceMeta = sampleMeta(source.repo, sourceStorage, source.commit);
    sourceMeta.remoteUrl = remote;
    sourceMeta.capabilities = {
      graph: { provider: 'ladybug', status: 'available' },
      fts: { provider: 'ladybug-fts', status: 'unavailable' },
      vectorSearch: { provider: 'hnsw', status: 'vector-index', exactScanLimit: 0 },
    };
    await saveMeta(sourceStorage, sourceMeta);

    const outDir = path.join(root, 'bundle-schema');
    await exportIndexBundle(source.repo, outDir);

    const targetStorage = path.join(target.repo, '.gitnexus');
    await fs.mkdir(targetStorage, { recursive: true });
    await fs.writeFile(path.join(targetStorage, LBUG_DIRECTORY), 'OLD');
    await saveMeta(targetStorage, {
      ...sampleMeta(target.repo, targetStorage, git(target.repo, 'rev-parse', 'HEAD')),
      remoteUrl: remote,
    });

    await importIndexBundle(target.repo, outDir);
    const published = await publishedGraphFile(targetStorage);
    expect((await fs.stat(path.join(targetStorage, published))).size).toBeGreaterThan(0);
    expect((await loadMeta(targetStorage))?.lastCommit).toBe(source.commit);
  });
});

const GENERATION_FILE = /^lbug\.generation\.[a-f0-9]{32}$/;

async function publishedGraphFile(dir: string): Promise<string> {
  const graphPath = (await loadMeta(dir))?.graphPath ?? '';
  expect(graphPath).toMatch(GENERATION_FILE);
  return graphPath;
}

async function generationFiles(dir: string): Promise<string[]> {
  return (await fs.readdir(dir)).filter((name) => name.startsWith('lbug.generation.')).sort();
}

/** Graph-family and metadata bytes, ignoring lock artifacts. */
async function slotSnapshot(dir: string): Promise<Record<string, string>> {
  const snapshot: Record<string, string> = {};
  for (const name of (await fs.readdir(dir)).sort()) {
    if (!name.startsWith(LBUG_DIRECTORY) && name !== 'gitnexus.json' && name !== 'meta.json') {
      continue;
    }
    snapshot[name] = await fs.readFile(path.join(dir, name), 'utf8');
  }
  return snapshot;
}

async function writeClosedGraph(dbPath: string, statements: readonly string[]): Promise<void> {
  const lbug = (await import('@ladybugdb/core')).default;
  const db = createLbugDatabase(lbug, dbPath);
  const conn = new lbug.Connection(db);
  try {
    for (const statement of statements) await conn.query(statement);
    await conn.query('CHECKPOINT');
  } finally {
    await conn.close();
    await db.close();
  }
}

function getNormalizedRemote(url: string): string {
  // Mirror getRemoteUrl's trailing .git / slash strip for https remotes.
  return url.replace(/\/$/, '').replace(/\.git$/, '');
}
