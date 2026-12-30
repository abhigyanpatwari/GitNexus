import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';

const fsMocks = vi.hoisted(() => ({
  lstat: vi.fn(),
  stat: vi.fn(),
  open: vi.fn(),
  opendir: vi.fn(),
  unlink: vi.fn(),
  mkdtemp: vi.fn(),
  rm: vi.fn(),
  mkdir: vi.fn(),
}));

vi.mock('node:fs/promises', () => ({
  default: fsMocks,
  ...fsMocks,
}));

import {
  probeStoragePathWritable,
  StorageNotWritableError,
} from '../../src/storage/storage-resolver.js';

const enoent = () =>
  Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
const eperm = (msg = 'EPERM: operation not permitted') =>
  Object.assign(new Error(msg), { code: 'EPERM' });

describe('probeStoragePathWritable (mocked fs)', () => {
  beforeEach(() => {
    fsMocks.unlink.mockResolvedValue(undefined);
    fsMocks.rm.mockResolvedValue(undefined);
    fsMocks.opendir.mockResolvedValue({ close: vi.fn().mockResolvedValue(undefined) });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('proceeds when the target directory exists and is writable', async () => {
    const target = path.resolve('/repo/.gitnexus');
    const close = vi.fn(async () => undefined);
    fsMocks.stat.mockResolvedValueOnce({ isDirectory: () => true });
    fsMocks.open.mockResolvedValueOnce({ close });
    fsMocks.unlink.mockResolvedValueOnce(undefined);

    await expect(probeStoragePathWritable(target)).resolves.toBeUndefined();

    expect(fsMocks.open).toHaveBeenCalledTimes(1);
    const openCall = fsMocks.open.mock.calls[0];
    expect(openCall).toBeDefined();
    const [probePath, flags] = openCall ?? [];
    expect(path.dirname(String(probePath))).toBe(target);
    expect(path.basename(String(probePath))).toMatch(/^\./);
    expect(flags).toBe('wx');
    expect(close).toHaveBeenCalledTimes(1);
    expect(fsMocks.unlink).toHaveBeenCalledWith(probePath);
    expect(fsMocks.mkdir).not.toHaveBeenCalled();
  });

  it('throws an actionable StorageNotWritableError when an existing directory rejects writes', async () => {
    const target = path.resolve('/repo/.gitnexus');
    fsMocks.stat.mockResolvedValueOnce({ isDirectory: () => true });
    fsMocks.open.mockRejectedValueOnce(eperm());

    const err = await probeStoragePathWritable(target).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageNotWritableError);
    const msg = (err as Error).message;
    expect(msg).toContain(target);
    expect(msg).toContain('EPERM');
    expect(msg).toMatch(/GITNEXUS_STORAGE_(PATH|ROOT)/);
  });

  it('leaves an existing file alone when the exclusive probe create fails', async () => {
    const target = path.resolve('/repo/.gitnexus');
    const eexist = Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' });
    fsMocks.stat.mockResolvedValueOnce({ isDirectory: () => true });
    fsMocks.open.mockRejectedValueOnce(eexist);

    await expect(probeStoragePathWritable(target)).rejects.toBe(eexist);
    expect(fsMocks.unlink).not.toHaveBeenCalled();
  });

  it('probes the nearest existing ancestor with mkdtemp when target is missing and ancestor is writable', async () => {
    const ancestor = path.resolve('/repo');
    const target = path.join(ancestor, '.gitnexus', 'branches', 'main');
    const tempDir = path.join(ancestor, '.gitnexus-write-probe-123');
    fsMocks.stat
      .mockRejectedValueOnce(enoent())
      .mockRejectedValueOnce(enoent())
      .mockRejectedValueOnce(enoent())
      .mockResolvedValueOnce({ isDirectory: () => true });
    fsMocks.mkdtemp.mockResolvedValueOnce(tempDir);
    fsMocks.rm.mockResolvedValueOnce(undefined);

    await expect(probeStoragePathWritable(target)).resolves.toBeUndefined();

    expect(fsMocks.mkdtemp).toHaveBeenCalledTimes(1);
    const mkdtempCall = fsMocks.mkdtemp.mock.calls[0];
    expect(path.dirname(String(mkdtempCall?.[0]))).toBe(ancestor);
    expect(fsMocks.rm).toHaveBeenCalledWith(tempDir, { recursive: true, force: true });
    expect(fsMocks.mkdir).not.toHaveBeenCalled();
  });

  it('throws an actionable StorageNotWritableError when target is missing and ancestor is non-writable', async () => {
    const ancestor = path.resolve('/repo');
    const target = path.join(ancestor, '.gitnexus');
    const eacces = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    fsMocks.stat.mockRejectedValueOnce(enoent()).mockResolvedValueOnce({ isDirectory: () => true });
    fsMocks.mkdtemp.mockRejectedValueOnce(eacces);

    const err = await probeStoragePathWritable(target).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageNotWritableError);
    const msg = (err as Error).message;
    expect(msg).toContain(ancestor);
    expect(msg).toContain('EACCES');
    expect(msg).toMatch(/GITNEXUS_STORAGE_(PATH|ROOT)/);
    expect(fsMocks.mkdir).not.toHaveBeenCalled();
  });

  it('ignores probe cleanup errors after a successful write probe', async () => {
    const target = path.resolve('/repo/.gitnexus');
    const close = vi.fn(async () => undefined);
    fsMocks.stat.mockResolvedValueOnce({ isDirectory: () => true });
    fsMocks.open.mockResolvedValueOnce({ close });
    fsMocks.unlink.mockRejectedValueOnce(new Error('EBUSY'));

    await expect(probeStoragePathWritable(target)).resolves.toBeUndefined();
  });

  it('treats EROFS as StorageNotWritableError', async () => {
    const target = path.resolve('/repo/.gitnexus');
    const erofs = Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
    fsMocks.stat.mockResolvedValueOnce({ isDirectory: () => true });
    fsMocks.open.mockRejectedValueOnce(erofs);

    const err = await probeStoragePathWritable(target).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageNotWritableError);
    expect((err as StorageNotWritableError).osCode).toBe('EROFS');
  });

  it.each([
    ['ENOSPC', Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })],
    ['ENOENT', Object.assign(new Error('ENOENT: dir removed concurrently'), { code: 'ENOENT' })],
    ['EEXIST', Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' })],
    ['no-code EPERM text', new Error('EPERM in message only without errno code')],
  ])(
    'rethrows %s from open instead of wrapping as StorageNotWritableError',
    async (_label, rawErr) => {
      const target = path.resolve('/repo/.gitnexus');
      fsMocks.stat.mockResolvedValueOnce({ isDirectory: () => true });
      fsMocks.open.mockRejectedValueOnce(rawErr);

      const err = await probeStoragePathWritable(target).catch((e: unknown) => e);
      expect(err).toBe(rawErr);
      expect(err).not.toBeInstanceOf(StorageNotWritableError);
    },
  );

  it('rethrows ENOSPC from mkdtemp on missing target instead of wrapping as StorageNotWritableError', async () => {
    const ancestor = path.resolve('/repo');
    const target = path.join(ancestor, '.gitnexus');
    const enospc = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    fsMocks.stat.mockRejectedValueOnce(enoent()).mockResolvedValueOnce({ isDirectory: () => true });
    fsMocks.mkdtemp.mockRejectedValueOnce(enospc);

    const err = await probeStoragePathWritable(target).catch((e: unknown) => e);
    expect(err).toBe(enospc);
    expect(err).not.toBeInstanceOf(StorageNotWritableError);
  });

  it('throws StorageNotWritableError when fsp.stat rejects with EACCES on a target ancestor during walk', async () => {
    // Target is missing (ENOENT); when findNearestExistingDir walks up and
    // stat-s the ancestor, the ancestor dir is not traversable (EACCES).
    const ancestor = path.resolve('/restricted');
    const target = path.join(ancestor, '.gitnexus');
    const eacces = Object.assign(new Error('EACCES: permission denied, stat'), { code: 'EACCES' });
    // First stat call: target path itself → ENOENT (triggers ancestor walk)
    // Second stat call: ancestor → EACCES
    fsMocks.stat.mockRejectedValueOnce(enoent()).mockRejectedValueOnce(eacces);

    const err = await probeStoragePathWritable(target).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageNotWritableError);
    expect((err as Error).message).toContain(ancestor);
    expect((err as StorageNotWritableError).osCode).toBe('EACCES');
    expect((err as Error).message).toMatch(/GITNEXUS_STORAGE_(PATH|ROOT)/);
  });

  it('reports a permission failure from the dangling-symlink check as not writable', async () => {
    const target = path.resolve('/repo/.gitnexus');
    const eacces = Object.assign(new Error('EACCES: permission denied, lstat'), { code: 'EACCES' });
    fsMocks.stat.mockRejectedValueOnce(enoent());
    fsMocks.lstat.mockRejectedValueOnce(eacces);

    const err = await probeStoragePathWritable(target).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageNotWritableError);
    expect((err as StorageNotWritableError).osCode).toBe('EACCES');
    expect((err as Error).message).toContain(target);
  });

  it('rethrows an unexpected failure from the dangling-symlink check', async () => {
    const eio = Object.assign(new Error('EIO: i/o error, lstat'), { code: 'EIO' });
    fsMocks.stat.mockRejectedValueOnce(enoent());
    fsMocks.lstat.mockRejectedValueOnce(eio);

    await expect(probeStoragePathWritable(path.resolve('/repo/.gitnexus'))).rejects.toBe(eio);
  });

  it('treats a path that vanished before the dangling-symlink check as missing', async () => {
    const target = path.resolve('/repo/.gitnexus');
    fsMocks.stat.mockRejectedValueOnce(enoent()).mockResolvedValueOnce({ isDirectory: () => true });
    fsMocks.lstat.mockRejectedValueOnce(enoent());
    fsMocks.mkdtemp.mockResolvedValueOnce(path.join(path.dirname(target), '.gitnexus-probe-x'));

    await expect(probeStoragePathWritable(target)).resolves.toBeUndefined();
  });

  it('throws StorageNotWritableError when fsp.stat rejects with EPERM on a target ancestor during walk', async () => {
    const ancestor = path.resolve('/restricted');
    const target = path.join(ancestor, '.gitnexus');
    const epermErr = Object.assign(new Error('EPERM: operation not permitted, stat'), {
      code: 'EPERM',
    });
    fsMocks.stat.mockRejectedValueOnce(enoent()).mockRejectedValueOnce(epermErr);

    const err = await probeStoragePathWritable(target).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageNotWritableError);
    expect((err as Error).message).toContain(ancestor);
    expect((err as StorageNotWritableError).osCode).toBe('EPERM');
    expect((err as Error).message).toMatch(/GITNEXUS_STORAGE_(PATH|ROOT)/);
  });

  it('throws StorageNotWritableError when fsp.stat rejects with EACCES on the target path itself', async () => {
    const target = path.resolve('/restricted/.gitnexus');
    const eacces = Object.assign(new Error('EACCES: permission denied, stat'), { code: 'EACCES' });
    fsMocks.stat.mockRejectedValueOnce(eacces);

    const err = await probeStoragePathWritable(target).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageNotWritableError);
    expect((err as Error).message).toContain(target);
    expect((err as StorageNotWritableError).osCode).toBe('EACCES');
    expect((err as Error).message).toMatch(/GITNEXUS_STORAGE_(PATH|ROOT)/);
  });

  it('throws StorageNotWritableError when an existing directory is writable (open wx) but unreadable (opendir EACCES, e.g. chmod 0300)', async () => {
    const target = path.resolve('/repo/.gitnexus');
    const close = vi.fn(async () => undefined);
    const eacces = Object.assign(new Error('EACCES: permission denied, scandir'), {
      code: 'EACCES',
    });
    fsMocks.stat.mockResolvedValueOnce({ isDirectory: () => true });
    fsMocks.open.mockResolvedValueOnce({ close });
    fsMocks.opendir.mockRejectedValueOnce(eacces);

    const err = await probeStoragePathWritable(target).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageNotWritableError);
    expect((err as StorageNotWritableError).osCode).toBe('EACCES');
    expect((err as Error).message).toContain(target);
    expect((err as Error).message).toMatch(/not writable or not readable/i);
    // Points at the settings that move the index, not the global config home.
    expect((err as Error).message).toContain('GITNEXUS_STORAGE_PATH');
    expect((err as Error).message).toContain('GITNEXUS_STORAGE_ROOT');
    expect((err as Error).message).not.toContain('GITNEXUS_HOME');
  });

  it('rethrows non-permission stat errors (ENOSPC) raw from findNearestExistingDir during walk', async () => {
    // A disk error during the ancestor walk should propagate as-is — not
    // wrapped as StorageNotWritableError, since we don't know the dir is
    // actually non-writable.
    const ancestor = path.resolve('/full');
    const target = path.join(ancestor, '.gitnexus');
    const enospc = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    fsMocks.stat.mockRejectedValueOnce(enoent()).mockRejectedValueOnce(enospc);

    const err = await probeStoragePathWritable(target).catch((e: unknown) => e);
    expect(err).toBe(enospc);
    expect(err).not.toBeInstanceOf(StorageNotWritableError);
  });
});
