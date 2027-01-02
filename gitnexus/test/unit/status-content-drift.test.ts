/**
 * Unit Tests: `status` freshness verdict from per-file drift (#3077)
 *
 * The reported defect was a verdict nobody could clear: any modified or
 * untracked file in the working tree — including files the index never reads —
 * made `status` print "stale (re-run gitnexus analyze)", and running `analyze`
 * left it unchanged. These tests pin the new decision order: the per-file
 * comparison decides when it can run, and the repo-wide dirty flag survives
 * only as the fallback for metadata written before `fileHashes` existed.
 */
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BRANCHES_DIR, branchSlug } from '../../src/storage/branch-index.js';

const { runnerIdentity } = vi.hoisted(() => ({
  runnerIdentity: {
    schemaVersion: 4 as const,
    runtime: {
      executablePath: '/usr/bin/node',
      version: 'v22.0.0',
      platform: 'linux',
      architecture: 'x64',
      modulesAbi: '127',
      libc: 'glibc:2.39',
    },
    cliVersion: '1.6.10',
    invokedArtifact: { path: '/opt/gitnexus/dist/cli/index.js', digest: 'sha256:entry' },
    build: {
      kind: 'distribution' as const,
      rootPath: '/opt/gitnexus/dist',
      canonicalization: 'gitnexus-analyzer-build-v2' as const,
      digest: 'sha256:build',
    },
    dependencyRuntime: {
      manifestPath: '/opt/gitnexus/package.json',
      lockfilePath: '/opt/package-lock.json',
      canonicalization: 'gitnexus-analyzer-dependency-runtime-v4' as const,
      packageCount: 42,
      artifactCount: 12,
      digest: 'sha256:dependencies',
    },
  },
}));

vi.mock('../../src/storage/repo-manager.js', async (importOriginal) => ({
  resolveRegistryEntry: (await importOriginal<typeof import('../../src/storage/repo-manager.js')>())
    .resolveRegistryEntry,
  readRegistryStrict: vi.fn().mockResolvedValue([
    {
      name: 'example',
      path: '/registered',
      storagePath: '/registered/.gitnexus',
      indexedAt: '2026-08-28T12:00:00.000Z',
      lastCommit: 'headsha0',
    },
  ]),
  listRegisteredRepos: vi.fn(),
  getStoragePaths: vi.fn((repoPath: string) => ({
    storagePath: `${repoPath}/.gitnexus`,
    lbugPath: `${repoPath}/.gitnexus/lbug`,
    metaPath: `${repoPath}/.gitnexus/meta.json`,
  })),
  loadMeta: vi.fn(),
  hasKuzuIndex: vi.fn().mockResolvedValue(false),
}));

vi.mock('../../src/core/analyzer-identity.js', () => ({
  resolveAnalyzerRunnerIdentity: vi.fn(() => runnerIdentity),
  analyzerRunnerIdentitiesEqual: vi.fn((indexed: unknown, current: unknown) => indexed === current),
}));

vi.mock('../../src/storage/git.js', async (importOriginal) => ({
  sanitizeRepoName: (await importOriginal<typeof import('../../src/storage/git.js')>())
    .sanitizeRepoName,
  isGitRepo: vi.fn().mockReturnValue(true),
  getCurrentCommit: vi.fn().mockReturnValue('headsha0'),
  getCurrentBranch: vi.fn().mockReturnValue('main'),
  getGitRoot: vi.fn().mockReturnValue('/repo'),
  isWorkingTreeDirty: vi.fn().mockReturnValue(false),
  listWorkingTreeDirtyPaths: vi.fn().mockReturnValue([]),
}));

vi.mock('../../src/core/index-content-drift.js', () => ({
  detectIndexContentDrift: vi.fn(),
}));

vi.mock('../../src/storage/storage-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/storage/storage-resolver.js')>()),
  requireStoragePath: vi.fn().mockResolvedValue('/repo/.gitnexus'),
  requireRegisteredStoragePath: vi.fn().mockResolvedValue('/registered/.gitnexus'),
  STATUS_STORAGE_REQUIREMENTS: { allowedStates: ['owned'], requireCodeIndexDB: true },
}));

import { statusCommand } from '../../src/cli/status.js';
import { setCliLanguage } from '../../src/cli/i18n/index.js';
import { getStoragePaths, loadMeta } from '../../src/storage/repo-manager.js';
import { getCurrentCommit, isWorkingTreeDirty } from '../../src/storage/git.js';
import { detectIndexContentDrift } from '../../src/core/index-content-drift.js';
import {
  requireRegisteredStoragePath,
  requireStoragePath,
  StorageRequirementError,
} from '../../src/storage/storage-resolver.js';

let logSpy: ReturnType<typeof vi.spyOn>;
const output = () => logSpy.mock.calls.map((c) => c.join(' ')).join('\n');

const repoWithCoverage = {
  repoPath: '/repo',
  storagePath: '/repo/.gitnexus',
  lbugPath: '/repo/.gitnexus/lbug',
  metaPath: '/repo/.gitnexus/meta.json',
  meta: {
    repoPath: '/repo',
    lastCommit: 'headsha0',
    indexedAt: '2026-08-28T12:00:00.000Z',
    branch: 'main',
    runnerIdentity,
    fileHashes: { 'a.js': 'sha-a' },
    scopeExtractionReceipt: 1 as const,
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  (loadMeta as any).mockResolvedValue(repoWithCoverage.meta);
  (getCurrentCommit as any).mockReturnValue('headsha0');
  (isWorkingTreeDirty as any).mockReturnValue(false);
});

afterEach(() => {
  setCliLanguage(null);
  logSpy.mockRestore();
});

describe('status of an index that belongs to another path', () => {
  const error = new StorageRequirementError(
    {
      repoPath: '/repo',
      storagePath: '/repo/.gitnexus',
      state: 'foreign',
      hasCodeIndexDB: true,
      reason: 'Run `gitnexus analyze --force`.',
    },
    { allowedStates: ['owned'] },
  );
  let previousExitCode: typeof process.exitCode;
  beforeEach(() => {
    previousExitCode = process.exitCode;
    vi.mocked(requireStoragePath).mockRejectedValueOnce(error);
    vi.mocked(requireRegisteredStoragePath).mockRejectedValueOnce(error);
  });
  afterEach(() => {
    process.exitCode = previousExitCode;
    vi.mocked(requireStoragePath).mockReset().mockResolvedValue('/repo/.gitnexus');
    vi.mocked(requireRegisteredStoragePath).mockReset().mockResolvedValue('/registered/.gitnexus');
  });

  it.each([
    ['the checkout', {}],
    ['a registered repository', { repo: 'example' }],
  ])('reports the reason for %s and fails', async (_, options) => {
    const { statusCliCommand } = await import('../../src/cli/compact-status.js');
    await statusCliCommand(options);
    expect(output()).toBe(`Repository: /repo\nIndex storage: /repo/.gitnexus\n${error.message}`);
    expect(process.exitCode).toBe(1);

    vi.mocked(requireStoragePath).mockReset().mockRejectedValueOnce(error);
    vi.mocked(requireRegisteredStoragePath).mockReset().mockRejectedValueOnce(error);
    logSpy.mockClear();
    await statusCliCommand({ ...options, json: true });
    expect(JSON.parse(output())).toEqual({
      schemaVersion: 1,
      repository: '/repo',
      storagePath: '/repo/.gitnexus',
      error: 'unusable-storage',
      storageState: 'foreign',
      message: error.message,
    });
  });
});

describe('compact status', () => {
  it('selects a registered index without requiring a checkout', async () => {
    const { statusCliCommand } = await import('../../src/cli/compact-status.js');
    const { getGitRoot } = await import('../../src/storage/git.js');
    vi.mocked(getCurrentCommit).mockReturnValue('');
    await statusCliCommand({ compact: true, repo: 'example' });
    expect(loadMeta).toHaveBeenCalledWith('/registered/.gitnexus');
    expect(getGitRoot).not.toHaveBeenCalled();
    expect(JSON.parse(output())).toMatchObject({
      repository: '/registered',
      commitStatus: 'unknown',
      fts: 'unknown',
      vectorSearch: 'unknown',
    });
  });

  it.each(['missing', ''])(
    'rejects the unknown target "%s" without reading another index',
    async (repo) => {
      const { statusCliCommand } = await import('../../src/cli/compact-status.js');
      const previous = process.exitCode;
      try {
        await statusCliCommand({ compact: true, repo });
        expect(JSON.parse(output()).error).toContain(`No registered repo matches "${repo}"`);
        expect(loadMeta).not.toHaveBeenCalled();
        expect(process.exitCode).toBe(1);
      } finally {
        process.exitCode = previous;
      }
    },
  );

  it('prefers a pinned branch over a stale workspace index', async () => {
    const { statusCliCommand } = await import('../../src/cli/compact-status.js');
    const storage = await vi.importActual<typeof import('../../src/storage/repo-manager.js')>(
      '../../src/storage/repo-manager.js',
    );
    vi.mocked(getStoragePaths).mockImplementationOnce(storage.getStoragePaths);
    const workspace = repoWithCoverage.storagePath;
    const pinned = path.join(workspace, BRANCHES_DIR, branchSlug('main'));
    vi.mocked(loadMeta).mockImplementation(async (directory) =>
      directory === pinned
        ? repoWithCoverage.meta
        : { ...repoWithCoverage.meta, branch: 'other', lastCommit: 'older' },
    );
    await statusCliCommand({ compact: true });
    expect(vi.mocked(loadMeta).mock.calls).toEqual([[workspace], [pinned]]);
    expect(JSON.parse(output())).toMatchObject({
      indexedCommit: 'headsha0',
      commitStatus: 'matches-HEAD',
    });
  });

  it.each(['missing', 'empty', 'owned'] as const)(
    'suggests indexing when %s storage has no usable graph',
    async (state) => {
      const { statusCliCommand } = await import('../../src/cli/compact-status.js');
      const { requireStoragePath, StorageRequirementError, STATUS_STORAGE_REQUIREMENTS } =
        await import('../../src/storage/storage-resolver.js');
      vi.mocked(requireStoragePath).mockRejectedValueOnce(
        new StorageRequirementError(
          { repoPath: '/repo', storagePath: '/repo/.gitnexus', state, hasCodeIndexDB: false },
          STATUS_STORAGE_REQUIREMENTS,
        ),
      );
      const previous = process.exitCode;
      try {
        await statusCliCommand({ compact: true });
        expect(JSON.parse(output())).toMatchObject({
          error: 'not-indexed',
          hint: expect.stringContaining('gitnexus analyze'),
        });
        expect(loadMeta).not.toHaveBeenCalled();
        expect(process.exitCode).toBe(1);
      } finally {
        process.exitCode = previous;
      }
    },
  );

  it.each(['not-indexed', 'registry unavailable'])(
    'reports %s and a recovery command',
    async (error) => {
      const { statusCliCommand } = await import('../../src/cli/compact-status.js');
      const { readRegistryStrict } = await import('../../src/storage/repo-manager.js');
      if (error === 'not-indexed') vi.mocked(loadMeta).mockResolvedValueOnce(null);
      else vi.mocked(readRegistryStrict).mockRejectedValueOnce(new Error(error));
      const previous = process.exitCode;
      try {
        await statusCliCommand({ compact: true, repo: 'example' });
        expect(JSON.parse(output())).toMatchObject({
          error,
          hint: expect.stringContaining(
            error === 'not-indexed' ? 'gitnexus analyze' : '--repo example',
          ),
        });
        expect(process.exitCode).toBe(1);
      } finally {
        process.exitCode = previous;
      }
    },
  );

  it.each([
    ['headsha0', 'matches-HEAD'],
    ['', 'unknown'],
  ])('reports commit freshness for HEAD %j', async (head, expected) => {
    const { statusCliCommand } = await import('../../src/cli/compact-status.js');
    vi.mocked(getCurrentCommit).mockReturnValue(head);
    await statusCliCommand({ compact: true });
    expect(JSON.parse(output())).toMatchObject({
      commitStatus: expected,
      workingTree: 'not-checked',
    });
  });

  it('reports stale commits and unavailable search independently of runner identity', async () => {
    const { statusCliCommand } = await import('../../src/cli/compact-status.js');
    vi.mocked(getCurrentCommit).mockReturnValue('different');
    vi.mocked(loadMeta).mockResolvedValue({
      ...repoWithCoverage.meta,
      capabilities: {
        graph: { provider: 'ladybugdb', status: 'available' },
        fts: { provider: 'fts', status: 'unavailable' },
        vectorSearch: { provider: 'exact-scan', status: 'unavailable', exactScanLimit: 0 },
      },
    });
    await statusCliCommand({ compact: true });
    expect(JSON.parse(output())).toMatchObject({
      commitStatus: 'stale',
      runner: 'current',
      fts: 'unavailable',
      vectorSearch: 'unavailable',
    });
  });

  it('keeps --json provenance and content drift checks when both flags are passed', async () => {
    const { statusCliCommand } = await import('../../src/cli/compact-status.js');
    vi.mocked(detectIndexContentDrift).mockResolvedValue({ kind: 'current', coveredFileCount: 1 });
    await statusCliCommand({ json: true, compact: true });
    expect(detectIndexContentDrift).toHaveBeenCalledOnce();
    expect(JSON.parse(output())).toMatchObject({
      schemaVersion: 1,
      index: { runnerIdentity, graphStatus: 'up-to-date' },
    });
  });

  it('gives a registered index example and fails outside a checkout', async () => {
    const { statusCliCommand } = await import('../../src/cli/compact-status.js');
    const { getGitRoot } = await import('../../src/storage/git.js');
    const previous = process.exitCode;
    try {
      vi.mocked(getGitRoot).mockReturnValueOnce(null);
      await statusCliCommand({ compact: true });
      expect(JSON.parse(output()).hint).toContain('--repo example');
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previous;
    }
  });
});

describe('status freshness from per-file drift (#3077)', () => {
  it('checks graph content despite pending embeddings and preserves the aggregate incomplete verdict', async () => {
    vi.mocked(loadMeta).mockResolvedValue({
      ...repoWithCoverage.meta,
      graphGeneration: { version: 1, id: 'b'.repeat(32), coveredContent: 'c'.repeat(64) },
      embeddingJob: { version: 1, identity: 'a'.repeat(64), graphGeneration: 'b'.repeat(32) },
    });
    vi.mocked(detectIndexContentDrift).mockResolvedValue({ kind: 'current', coveredFileCount: 1 });
    await statusCommand({ json: true });
    expect(detectIndexContentDrift).toHaveBeenCalled();
    expect(JSON.parse(output())).toMatchObject({
      status: 'stale',
      index: {
        graphStatus: 'up-to-date',
        graphIncompleteReasons: [],
        incompleteReasons: ['embedding-job-pending'],
        embeddingProgress: { phase: 'unverified' },
      },
    });
  });

  it('does not certify a drifted graph while embeddings are pending', async () => {
    vi.mocked(loadMeta).mockResolvedValue({
      ...repoWithCoverage.meta,
      embeddingJob: { version: 1, identity: 'a'.repeat(64), graphGeneration: 'b'.repeat(32) },
    });
    vi.mocked(detectIndexContentDrift).mockResolvedValue({
      kind: 'drifted',
      changed: ['a.js'],
      added: [],
      deleted: [],
    });
    await statusCommand({ json: true });
    expect(JSON.parse(output())).toMatchObject({
      status: 'stale',
      index: { graphStatus: 'stale' },
      contentDrift: { status: 'drifted' },
    });
  });
  it('is up-to-date when every covered file matches, despite a dirty working tree', async () => {
    // The reported case: one modified file outside the index's coverage. The
    // old repo-wide check called this stale and `analyze` could not clear it.
    (isWorkingTreeDirty as any).mockReturnValue(true);
    (detectIndexContentDrift as any).mockResolvedValue({ kind: 'current', coveredFileCount: 210 });

    await statusCommand({ json: true });

    expect(JSON.parse(output())).toMatchObject({
      status: 'up-to-date',
      contentDrift: { status: 'current', coveredFiles: 210 },
    });
  });

  it('reports covered-file drift as stale and names the files', async () => {
    (detectIndexContentDrift as any).mockResolvedValue({
      kind: 'drifted',
      changed: ['src/app.ts'],
      added: [],
      deleted: [],
    });

    await statusCommand();

    const out = output();
    expect(out).not.toContain('up-to-date');
    expect(out).toContain('1 changed, 0 added, 0 deleted');
    expect(out).toContain('changed: src/app.ts');
  });

  it('escapes control characters in drifted path names', async () => {
    (detectIndexContentDrift as any).mockResolvedValue({
      kind: 'drifted',
      changed: ['src/\u001b[31mevil.ts'],
      added: [],
      deleted: [],
    });

    await statusCommand();

    const out = output();
    expect(out).toContain(JSON.stringify('src/\u001b[31mevil.ts'));
    expect(out).not.toContain('\u001b[31m');
  });

  it('localizes overflow category labels in zh-CN', async () => {
    setCliLanguage('zh-CN');
    const changed = Array.from({ length: 12 }, (_, i) => `src/file-${i}.ts`);
    (detectIndexContentDrift as any).mockResolvedValue({
      kind: 'drifted',
      changed,
      added: [],
      deleted: [],
    });

    await statusCommand();

    const out = output();
    expect(out).toContain('已修改: src/file-0.ts');
    expect(out).toContain('另有 2 个 已修改');
    expect(out).not.toMatch(/\bchanged\b/);
  });

  it('names a failed coverage scan in human output instead of falling back', async () => {
    (detectIndexContentDrift as any).mockResolvedValue({
      kind: 'unmeasurable',
      reason: 'scan-failed',
    });

    await statusCommand();

    const out = output();
    expect(out).toContain('coverage scan failed');
    expect(out).toContain('stale');
    expect(out).not.toContain('fell back to the working-tree check');
  });

  it('exposes drift counts and a capped sample in --json', async () => {
    const changed = Array.from({ length: 25 }, (_, i) => `src/file-${i}.ts`);
    (detectIndexContentDrift as any).mockResolvedValue({
      kind: 'drifted',
      changed,
      added: [],
      deleted: [],
    });

    await statusCommand({ json: true });

    const parsed = JSON.parse(output());
    expect(parsed.status).toBe('stale');
    expect(parsed.contentDrift.counts).toEqual({ changed: 25, added: 0, deleted: 0 });
    expect(parsed.contentDrift.changed).toHaveLength(10);
    expect(parsed.contentDrift.truncated).toEqual({
      changed: true,
      added: false,
      deleted: false,
    });
  });

  it('falls back to the working-tree check when coverage cannot be compared', async () => {
    (detectIndexContentDrift as any).mockResolvedValue({
      kind: 'unmeasurable',
      reason: 'no-file-hashes',
    });
    (isWorkingTreeDirty as any).mockReturnValue(true);

    await statusCommand({ json: true });

    expect(JSON.parse(output())).toMatchObject({
      status: 'stale',
      contentDrift: { status: 'unmeasurable', reason: 'no-file-hashes' },
    });
  });

  it('is stale when coverage cannot be compared because the scan failed', async () => {
    (detectIndexContentDrift as any).mockResolvedValue({
      kind: 'unmeasurable',
      reason: 'scan-failed',
    });

    await statusCommand({ json: true });

    expect(JSON.parse(output())).toMatchObject({
      status: 'stale',
      contentDrift: { status: 'unmeasurable', reason: 'scan-failed' },
    });
  });

  it('is up-to-date on a clean tree when hashes are missing (legacy metadata)', async () => {
    (detectIndexContentDrift as any).mockResolvedValue({
      kind: 'unmeasurable',
      reason: 'no-file-hashes',
    });

    await statusCommand({ json: true });

    expect(JSON.parse(output())).toMatchObject({
      status: 'up-to-date',
      contentDrift: { status: 'unmeasurable', reason: 'no-file-hashes' },
    });
  });

  it('skips the scan when the index is already stale on metadata alone', async () => {
    // A moved HEAD is decided without paying for a repository-wide hash pass.
    (getCurrentCommit as any).mockReturnValue('othersha');

    await statusCommand({ json: true });

    expect(detectIndexContentDrift).not.toHaveBeenCalled();
    expect(JSON.parse(output())).toMatchObject({
      status: 'stale',
      contentDrift: { status: 'not-checked' },
    });
  });

  it('replays persisted indexCoverage into the drift check', async () => {
    const coverage = { maxFileSizeBytes: 1024 * 1024, dirtyPaths: ['a.js'] };
    (loadMeta as any).mockResolvedValue({ ...repoWithCoverage.meta, indexCoverage: coverage });
    (detectIndexContentDrift as any).mockResolvedValue({ kind: 'current', coveredFileCount: 1 });

    await statusCommand({ json: true });

    expect(detectIndexContentDrift).toHaveBeenCalledWith('/repo', { 'a.js': 'sha-a' }, coverage);
  });
});
