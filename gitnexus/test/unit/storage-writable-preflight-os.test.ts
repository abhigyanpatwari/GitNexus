import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  InvalidStoragePathError,
  probeStoragePathWritable,
  StorageNotWritableError,
} from '../../src/storage/storage-resolver.js';

const tempDirs: string[] = [];

const makeTempDir = async (prefix: string): Promise<string> => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

const makeDanglingLink = async (skip: (note?: string) => void): Promise<string> => {
  const repo = await makeTempDir('gx-dangling-link-');
  try {
    await fs.symlink(path.join(repo, 'missing-target'), path.join(repo, 'link'), 'dir');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'UNKNOWN'].includes(code ?? '')) {
      skip('Directory symlink creation is not permitted on this Windows environment');
    }
    throw err;
  }
  return repo;
};

describe('probeStoragePathWritable (dangling symlink)', () => {
  it('rejects a dangling symlink at the configured storage path', async ({ skip }) => {
    const repo = await makeDanglingLink(skip);

    await expect(probeStoragePathWritable(path.join(repo, 'link'))).rejects.toBeInstanceOf(
      InvalidStoragePathError,
    );
  });

  it('rejects a dangling symlink in a parent component of the storage path', async ({ skip }) => {
    const repo = await makeDanglingLink(skip);

    await expect(
      probeStoragePathWritable(path.join(repo, 'link', 'nested', '.gitnexus')),
    ).rejects.toBeInstanceOf(InvalidStoragePathError);
  });

  it('accepts a missing storage path below a symlink whose target exists', async ({ skip }) => {
    const repo = await makeDanglingLink(skip);
    await fs.mkdir(path.join(repo, 'missing-target'));

    await expect(
      probeStoragePathWritable(path.join(repo, 'link', 'nested', '.gitnexus')),
    ).resolves.toBeUndefined();
  });
});

const isPosixNonRoot = process.platform !== 'win32' && process.getuid?.() !== 0;

describe.runIf(isPosixNonRoot)('probeStoragePathWritable (POSIX chmod)', () => {
  it('rejects chmod 0o555 existing directory and missing child without creating .gitnexus', async () => {
    const repo = await makeTempDir('gx-posix-ro-');
    const storagePath = path.join(repo, '.gitnexus');
    await fs.chmod(repo, 0o555);
    try {
      await expect(probeStoragePathWritable(storagePath)).rejects.toThrow(StorageNotWritableError);
      await expect(fs.stat(storagePath)).rejects.toThrow();
    } finally {
      await fs.chmod(repo, 0o755);
    }
  });

  it('wraps EACCES from stat on untraversable parent (chmod 0o000) as StorageNotWritableError', async () => {
    const repo = await makeTempDir('gx-posix-notrav-');
    const storagePath = path.join(repo, '.gitnexus');
    await fs.chmod(repo, 0o000);
    try {
      const err = await probeStoragePathWritable(storagePath).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StorageNotWritableError);
      expect((err as StorageNotWritableError).osCode).toBe('EACCES');
    } finally {
      await fs.chmod(repo, 0o755);
    }
  });

  it('rejects chmod 0o300 directory (writable but unreadable) with StorageNotWritableError', async () => {
    const repo = await makeTempDir('gx-posix-0300-');
    const storagePath = path.join(repo, '.gitnexus');
    await fs.mkdir(storagePath, { recursive: true });
    await fs.chmod(storagePath, 0o300);
    try {
      const err = await probeStoragePathWritable(storagePath).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StorageNotWritableError);
      expect((err as StorageNotWritableError).osCode).toBe('EACCES');
      expect((err as Error).message).toMatch(/not writable or not readable/i);
    } finally {
      await fs.chmod(storagePath, 0o755);
    }
  });
});

describe.runIf(process.platform === 'win32')('probeStoragePathWritable (Windows icacls)', () => {
  const icaclsExe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe');
  it('rejects icacls-denied existing directory and missing child without creating .gitnexus', async () => {
    const username = os.userInfo().username;
    // Deny only file and subdirectory creation. Keep the directory readable.
    const denyCreation = `${username}:(WD,AD)`;
    const denied = { code: expect.stringMatching(/^(EACCES|EPERM)$/) };
    const repo = await makeTempDir('gx-win-ro-');
    const storagePath = path.join(repo, '.gitnexus');
    execFileSync(icaclsExe, [repo, '/deny', denyCreation], {
      windowsHide: true,
      stdio: 'ignore',
    });
    try {
      await expect(fs.mkdir(path.join(repo, 'child'))).rejects.toMatchObject(denied);
      const err = await probeStoragePathWritable(storagePath).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StorageNotWritableError);
      expect((err as Error).message).toMatch(/EPERM|EACCES/);
      await expect(fs.stat(storagePath)).rejects.toThrow();
    } finally {
      execFileSync(icaclsExe, [repo, '/remove:d', username], {
        windowsHide: true,
        stdio: 'ignore',
      });
    }

    await fs.mkdir(storagePath);
    execFileSync(icaclsExe, [storagePath, '/deny', denyCreation], {
      windowsHide: true,
      stdio: 'ignore',
    });
    try {
      await expect(fs.writeFile(path.join(storagePath, 'file'), '')).rejects.toMatchObject(denied);
      const err = await probeStoragePathWritable(storagePath).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StorageNotWritableError);
      expect((err as Error).message).toContain(storagePath);
    } finally {
      execFileSync(icaclsExe, [storagePath, '/remove:d', username], {
        windowsHide: true,
        stdio: 'ignore',
      });
    }
  });
});
