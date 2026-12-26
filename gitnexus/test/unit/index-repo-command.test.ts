import { beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';

const { StorageRequirementError } = vi.hoisted(() => {
  class StorageRequirementError extends Error {
    constructor(
      public inspection: {
        repoPath: string;
        storagePath: string;
        state: string;
        hasCodeIndexDB: boolean;
      },
      public requirements: { allowedStates: readonly string[]; requireCodeIndexDB?: boolean },
    ) {
      super('storage requirement failed');
      this.name = 'StorageRequirementError';
    }
  }
  return { StorageRequirementError };
});

const mockAccess = vi.fn();
const mockGetStoragePaths = vi.fn();
const mockLoadMeta = vi.fn();
const mockSaveMeta = vi.fn();
const mockRegisterRepo = vi.fn();
const mockEnsureGitNexusIgnored = vi.fn();
const mockGetGitRoot = vi.fn();
const mockIsGitRepo = vi.fn();
const mockRequireStoragePath = vi.fn();
const mockGetIndexStorageRequirements = vi.fn((force: boolean) => ({
  allowedStates: force ? ['owned', 'unowned', 'foreign'] : ['owned'],
  requireCodeIndexDB: true,
}));

vi.mock('fs/promises', () => ({
  default: {
    access: mockAccess,
  },
}));

vi.mock('../../src/storage/repo-manager.js', () => ({
  getStoragePaths: mockGetStoragePaths,
  INDEX_METADATA_FILE: 'gitnexus.json',
  loadMeta: mockLoadMeta,
  saveMeta: mockSaveMeta,
  registerRepo: mockRegisterRepo,
  ensureGitNexusIgnored: mockEnsureGitNexusIgnored,
}));

vi.mock('../../src/storage/git.js', () => ({
  getGitRoot: mockGetGitRoot,
  isGitRepo: mockIsGitRepo,
  // `index-repo.ts` calls `getRemoteUrl` to backfill `remoteUrl` on
  // older `.gitnexus/meta.json` files. The unit tests don't care
  // about the remote URL, so a static `undefined` keeps behaviour
  // identical to the pre-feature path.
  getRemoteUrl: vi.fn().mockReturnValue(undefined),
}));

vi.mock('../../src/storage/storage-resolver.js', () => ({
  getIndexStorageRequirements: mockGetIndexStorageRequirements,
  requireStoragePath: mockRequireStoragePath,
  StorageRequirementError,
}));

describe('indexCommand', () => {
  const resolvedRepo = path.resolve('/repo');
  const resolvedOutside = path.resolve('/outside/path');
  const indexRequirements = { allowedStates: ['owned'] as const, requireCodeIndexDB: true };
  const storageFailure = (
    state: 'empty' | 'owned' | 'unowned',
    hasCodeIndexDB: boolean,
  ): InstanceType<typeof StorageRequirementError> =>
    new StorageRequirementError(
      {
        repoPath: resolvedRepo,
        storagePath: `${resolvedRepo}/.gitnexus`,
        state,
        hasCodeIndexDB,
      },
      indexRequirements,
    );

  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    process.exitCode = undefined;

    mockRequireStoragePath.mockReset();
    mockRequireStoragePath.mockResolvedValue(`${resolvedRepo}/.gitnexus`);

    mockGetStoragePaths.mockImplementation((repoPath: string) => ({
      storagePath: `${repoPath}/.gitnexus`,
      lbugPath: `${repoPath}/.gitnexus/lbug`,
      metaPath: `${repoPath}/.gitnexus/gitnexus.json`,
    }));
    mockLoadMeta.mockResolvedValue({
      repoPath: resolvedRepo,
      lastCommit: 'abc123',
      indexedAt: '2026-03-20T00:00:00.000Z',
      stats: { nodes: 10, edges: 20 },
    });
    mockSaveMeta.mockResolvedValue(undefined);
    mockAccess.mockResolvedValue(undefined);
    mockEnsureGitNexusIgnored.mockResolvedValue(undefined);
    mockGetGitRoot.mockReturnValue(resolvedRepo);
    mockIsGitRepo.mockReturnValue(true);
  });

  it('fails when target path is not a git repository', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    mockIsGitRepo.mockReturnValue(false);

    const { indexCommand } = await import('../../src/cli/index-repo.js');
    await indexCommand(['/outside/path']);

    expect(mockRegisterRepo).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(`  Not a git repository: ${resolvedOutside}`);
  });

  it('fails when no metadata or LadybugDB index exists', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    mockRequireStoragePath.mockRejectedValueOnce(storageFailure('empty', false));

    const { indexCommand } = await import('../../src/cli/index-repo.js');
    await indexCommand(['/repo']);

    expect(mockRegisterRepo).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(
      `  Expected gitnexus.json, .gitnexus/meta.json, or LadybugDB at: ${resolvedRepo}/.gitnexus`,
    );
  });

  it('fails when lbug database does not exist', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    mockRequireStoragePath.mockRejectedValueOnce(storageFailure('owned', false));

    const { indexCommand } = await import('../../src/cli/index-repo.js');
    await indexCommand(['/repo']);

    expect(mockRegisterRepo).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(logSpy).toHaveBeenCalledWith('  Index exists but contains no LadybugDB database.');
  });

  it('fails when meta.json is missing and --force is not set', async () => {
    mockLoadMeta.mockResolvedValue(null);
    mockRequireStoragePath.mockRejectedValueOnce(storageFailure('unowned', true));

    const { indexCommand } = await import('../../src/cli/index-repo.js');
    await indexCommand(['/repo']);

    expect(mockRegisterRepo).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('registers with minimal metadata when meta is missing and --force is set', async () => {
    mockLoadMeta.mockResolvedValue(null);

    const { indexCommand } = await import('../../src/cli/index-repo.js');
    await indexCommand(['/repo'], { force: true });

    expect(mockRegisterRepo).toHaveBeenCalledTimes(1);
    expect(mockSaveMeta).toHaveBeenCalledWith(
      `${resolvedRepo}/.gitnexus`,
      expect.objectContaining({ repoPath: resolvedRepo, lastCommit: '' }),
    );
    expect(mockRegisterRepo).toHaveBeenCalledWith(
      resolvedRepo,
      expect.objectContaining({
        repoPath: resolvedRepo,
        lastCommit: '',
      }),
      { storagePath: `${resolvedRepo}/.gitnexus`, recoverBranches: true },
    );
    expect(process.exitCode).toBeUndefined();
  });

  it('rewrites foreign local gitnexus.json ownership on --force adopt', async () => {
    const foreignRepo = path.resolve('/other-repo');
    const adoptedStoragePath = path.join(resolvedRepo, '.gitnexus');
    mockLoadMeta.mockResolvedValue({
      repoPath: foreignRepo,
      storagePath: `${foreignRepo}/.gitnexus`,
      lastCommit: 'abc123',
      indexedAt: '2026-03-20T00:00:00.000Z',
      stats: { nodes: 10, edges: 20 },
    });

    const { indexCommand } = await import('../../src/cli/index-repo.js');
    await indexCommand(['/repo'], { force: true });

    expect(mockSaveMeta).toHaveBeenCalledWith(
      `${resolvedRepo}/.gitnexus`,
      expect.objectContaining({
        repoPath: resolvedRepo,
        storagePath: adoptedStoragePath,
        lastCommit: 'abc123',
      }),
    );
    expect(mockRegisterRepo).toHaveBeenCalledWith(
      resolvedRepo,
      expect.objectContaining({
        repoPath: resolvedRepo,
        storagePath: adoptedStoragePath,
      }),
      { storagePath: `${resolvedRepo}/.gitnexus`, recoverBranches: true },
    );
    expect(process.exitCode).toBeUndefined();
  });

  it('registers with --force when LadybugDB exists but metadata is missing', async () => {
    mockLoadMeta.mockResolvedValue(null);
    mockAccess.mockImplementation(async (targetPath: string) => {
      if (targetPath === `${resolvedRepo}/.gitnexus/lbug`) return undefined;
      if (targetPath.includes('/.gitnexus/')) throw new Error(`missing ${targetPath}`);
      return undefined;
    });

    const { indexCommand } = await import('../../src/cli/index-repo.js');
    await indexCommand(['/repo'], { force: true });

    expect(mockRegisterRepo).toHaveBeenCalledTimes(1);
    expect(mockSaveMeta).toHaveBeenCalledWith(
      `${resolvedRepo}/.gitnexus`,
      expect.objectContaining({ repoPath: resolvedRepo, lastCommit: '' }),
    );
    expect(mockRegisterRepo).toHaveBeenCalledWith(
      resolvedRepo,
      expect.objectContaining({
        repoPath: resolvedRepo,
        lastCommit: '',
      }),
      { storagePath: `${resolvedRepo}/.gitnexus`, recoverBranches: true },
    );
    expect(process.exitCode).toBeUndefined();
  });

  it('fails without --force when LadybugDB exists but metadata is missing', async () => {
    mockLoadMeta.mockResolvedValue(null);
    mockRequireStoragePath.mockRejectedValueOnce(storageFailure('unowned', true));

    const { indexCommand } = await import('../../src/cli/index-repo.js');
    await indexCommand(['/repo']);

    expect(mockRegisterRepo).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('fails without --force when metadata is missing after storage validation', async () => {
    const storagePath = path.resolve('/external/index');
    mockRequireStoragePath.mockResolvedValueOnce(storagePath);
    mockLoadMeta.mockResolvedValueOnce(null);

    const { indexCommand } = await import('../../src/cli/index-repo.js');
    await indexCommand(['/repo']);

    expect(mockLoadMeta).toHaveBeenCalledWith(storagePath);
    expect(mockSaveMeta).not.toHaveBeenCalled();
    expect(mockRegisterRepo).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('registers successfully with existing metadata', async () => {
    const { indexCommand } = await import('../../src/cli/index-repo.js');
    await indexCommand(['/repo']);

    expect(mockRegisterRepo).toHaveBeenCalledTimes(1);
    expect(mockRegisterRepo).toHaveBeenCalledWith(
      resolvedRepo,
      expect.objectContaining({ repoPath: resolvedRepo }),
      { storagePath: `${resolvedRepo}/.gitnexus`, recoverBranches: true },
    );
    expect(mockEnsureGitNexusIgnored).toHaveBeenCalledTimes(1);
    expect(mockEnsureGitNexusIgnored).toHaveBeenCalledWith(
      resolvedRepo,
      `${resolvedRepo}/.gitnexus`,
    );
    expect(process.exitCode).toBeUndefined();
  });

  it('registers non-git path when --allow-non-git is set', async () => {
    mockIsGitRepo.mockReturnValue(false);

    const { indexCommand } = await import('../../src/cli/index-repo.js');
    await indexCommand(['/outside/path'], { allowNonGit: true });

    expect(mockRegisterRepo).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
  });

  it('fails when called with no path and cwd is not inside a git repo', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    mockGetGitRoot.mockReturnValue(null);

    const { indexCommand } = await import('../../src/cli/index-repo.js');
    await indexCommand(); // no args

    expect(mockRegisterRepo).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(logSpy).toHaveBeenCalledWith('  Not inside a git repository, try to run git init\n');
  });

  it('registers from cwd when no path is provided', async () => {
    // getGitRoot already mocked to return resolvedRepo in beforeEach
    const { indexCommand } = await import('../../src/cli/index-repo.js');
    await indexCommand(); // no args

    expect(mockRegisterRepo).toHaveBeenCalledWith(
      resolvedRepo,
      expect.objectContaining({ repoPath: resolvedRepo }),
      { storagePath: `${resolvedRepo}/.gitnexus`, recoverBranches: true },
    );
    expect(mockEnsureGitNexusIgnored).toHaveBeenCalledWith(
      resolvedRepo,
      `${resolvedRepo}/.gitnexus`,
    );
    expect(process.exitCode).toBeUndefined();
  });

  it('fails when multiple path parts do not resolve to a single existing path', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const ambiguousPath = path.resolve('/repo /other');

    mockAccess.mockImplementation(async (targetPath: string) => {
      if (targetPath === ambiguousPath) {
        throw new Error('missing combined path');
      }
      return undefined;
    });

    const { indexCommand } = await import('../../src/cli/index-repo.js');
    await indexCommand(['/repo', '/other']);

    expect(mockRegisterRepo).not.toHaveBeenCalled();
    expect(mockEnsureGitNexusIgnored).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(logSpy).toHaveBeenCalledWith('  The `index` command accepts a single path only.');
  });

  it('prints node and edge stats after registration', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { indexCommand } = await import('../../src/cli/index-repo.js');
    await indexCommand(['/repo']);

    expect(logSpy).toHaveBeenCalledWith('  Repository registered: repo');
    expect(logSpy).toHaveBeenCalledWith('  10 nodes | 20 edges');
  });
});
