/**
 * Unit tests: removeCommand deletion order (PR #2363 review fix, F14)
 *
 * The documented contract (remove.ts header): delete FIRST, then unregister.
 * A partial failure leaves the registry entry in place so the user can
 * retry (and `listRegisteredRepos({ validate: true })` self-heals a
 * rm-succeeded/unregister-failed orphan) — the registry must never be
 * unregistered while index files may still remain on disk.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsSync from 'node:fs';
import path from 'node:path';

const mockRm = vi.fn();
const mockReadRegistry = vi.fn();
const mockResolveRegistryEntry = vi.fn();
const mockRequireDeletableStoragePath = vi.fn();
const mockUnregisterRepo = vi.fn();

vi.mock('fs/promises', () => ({
  default: {
    readFile: async () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  },
}));

vi.mock('../../src/storage/repo-manager.js', () => ({
  readRegistry: mockReadRegistry,
  resolveRegistryEntry: mockResolveRegistryEntry,
  unregisterRepo: mockUnregisterRepo,
  RegistryNotFoundError: class RegistryNotFoundError extends Error {},
  RegistryAmbiguousTargetError: class RegistryAmbiguousTargetError extends Error {},
}));

vi.mock('../../src/storage/storage-resolver.js', () => ({
  requireDeletableStoragePath: mockRequireDeletableStoragePath,
  StorageDeletionError: class StorageDeletionError extends Error {},
}));

describe('removeCommand', () => {
  const repoPath = path.resolve('/repo');
  const entry = {
    name: 'repo',
    path: repoPath,
    storagePath: path.join(repoPath, '.gitnexus'),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;

    mockReadRegistry.mockResolvedValue([entry]);
    mockResolveRegistryEntry.mockReturnValue(entry);
    mockRequireDeletableStoragePath.mockResolvedValue(entry.storagePath);
    vi.spyOn(fsSync, 'rmSync').mockImplementation(mockRm);
    mockUnregisterRepo.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('removes the whole .gitnexus/ directory recursively, then unregisters', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const { removeCommand } = await import('../../src/cli/remove.js');
    await removeCommand('repo', { force: true });

    expect(mockRm).toHaveBeenCalledWith(entry.storagePath, { recursive: true, force: true });
    expect(mockUnregisterRepo).toHaveBeenCalledWith(entry.path);
    // rm strictly precedes unregister (retryable partial-failure contract).
    expect(mockRm.mock.invocationCallOrder[0]).toBeLessThan(
      mockUnregisterRepo.mock.invocationCallOrder[0],
    );
    // No pre-unlink of individual metadata files — rmSync removes both
    // gitnexus.json and the legacy meta.json mirror with the directory.
    expect(mockRm).toHaveBeenCalledTimes(1);
  });

  it('does NOT unregister when deletion fails (entry stays for retry)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as unknown as typeof process.exit);
    const err = new Error('EBUSY: resource busy') as NodeJS.ErrnoException;
    err.code = 'EBUSY';
    mockRm.mockImplementationOnce(() => {
      throw err;
    });

    const { removeCommand } = await import('../../src/cli/remove.js');
    await removeCommand('repo', { force: true });

    expect(mockUnregisterRepo).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});
