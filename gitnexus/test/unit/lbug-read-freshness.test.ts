/**
 * `withLbugDb` reads must follow an index another process rewrote (#4874).
 *
 * The native open is faked, so these pin WHEN the connection is replaced; the
 * integration case in `lbug-readonly-init.test.ts` covers a real database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { acquireAnalysisSlotLock } from '../../src/storage/analysis-slot-lock.js';

const native = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('../../src/core/lbug/lbug-config.js', async (original) => ({
  ...(await original<typeof import('../../src/core/lbug/lbug-config.js')>()),
  openLbugConnection: native.open,
}));

describe('withLbugDb read freshness', () => {
  let root: string;
  let dbPath: string;
  let adapter: typeof import('../../src/core/lbug/lbug-adapter.js');

  const read = <T>(operation: () => Promise<T>) =>
    adapter.withLbugDb(dbPath, operation, { readOnly: true, skipFts: true });
  const noop = async () => {};
  const writeMeta = (meta: object) =>
    fs.writeFile(path.join(root, 'gitnexus.json'), JSON.stringify(meta));

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-read-fresh-'));
    dbPath = path.join(root, 'lbug');
    await fs.writeFile(dbPath, 'first');
    native.open.mockImplementation(async () => ({
      db: { close: vi.fn(async () => {}) },
      conn: {
        query: vi.fn(async () => ({ getAll: async () => [], close: () => {} })),
        close: vi.fn(async () => {}),
      },
    }));
    adapter = await import('../../src/core/lbug/lbug-adapter.js');
  });
  afterEach(async () => {
    await adapter.closeLbug();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('reuses the connection while the file is unchanged', async () => {
    await read(noop);
    await read(noop);
    expect(native.open).toHaveBeenCalledTimes(1);
  });

  it('closes the old connection and reopens once after the file is rewritten', async () => {
    await read(noop);
    const first = await native.open.mock.results[0].value;
    await fs.writeFile(dbPath, 'second index');
    await read(noop);
    await read(noop);
    expect(first.conn.close).toHaveBeenCalledTimes(1);
    expect(first.db.close).toHaveBeenCalledTimes(1);
    expect(native.open).toHaveBeenCalledTimes(2);
  });

  it('keeps the open connection until an in-place write is finished', async () => {
    await read(noop);
    await writeMeta({ incrementalInProgress: { startedAt: 1, toWriteCount: 0 } });
    await fs.writeFile(dbPath, 'half written');
    await read(noop);
    expect(native.open).toHaveBeenCalledTimes(1);

    await writeMeta({});
    await read(noop);
    expect(native.open).toHaveBeenCalledTimes(2);
  });

  it('keeps the open connection while a writer holds the index lock', async () => {
    await read(noop);
    // A writer takes the lock before it marks the metadata or touches the file.
    const writer = await acquireAnalysisSlotLock(root, { sweep: false });
    try {
      await fs.writeFile(dbPath, 'half written');
      await read(noop);
      expect(native.open).toHaveBeenCalledTimes(1);
    } finally {
      writer.release();
    }
    await read(noop);
    expect(native.open).toHaveBeenCalledTimes(2);
  });

  it('lets no writer start while it replaces the connection', async () => {
    const tryWrite = () => acquireAnalysisSlotLock(root, { sweep: false, timeoutMs: 1 });
    const startedDuringReopen: boolean[] = [];
    const startWriter = async () => {
      const writer = await tryWrite().catch(() => undefined);
      startedDuringReopen.push(writer !== undefined);
      writer?.release();
    };
    const open = native.open.getMockImplementation()!;
    await read(noop);
    const first = await native.open.mock.results[0].value;
    first.conn.close.mockImplementation(startWriter);
    native.open.mockImplementationOnce(async () => {
      await startWriter();
      return open();
    });
    await fs.writeFile(dbPath, 'second index');
    await read(noop);
    expect(native.open).toHaveBeenCalledTimes(2);
    expect(startedDuringReopen).toEqual([false, false]);

    // The lock is free again after the reopen, also after one that failed.
    (await tryWrite()).release();
    await fs.writeFile(dbPath, 'the third index');
    native.open.mockRejectedValueOnce(new Error('cannot open'));
    await expect(read(noop)).rejects.toThrow('cannot open');
    (await tryWrite()).release();
  });

  it.each(['gitnexus.json', 'meta.json'])(
    'keeps the open connection while %s cannot be read',
    async (name) => {
      await read(noop);
      await fs.writeFile(path.join(root, name), '{ "incrementalInProgress": {');
      await fs.writeFile(dbPath, 'half written');
      await read(noop);
      expect(native.open).toHaveBeenCalledTimes(1);

      await fs.writeFile(path.join(root, name), '{}');
      await read(noop);
      expect(native.open).toHaveBeenCalledTimes(2);
    },
  );

  it('keeps the open connection during a write when the search option changes', async () => {
    const readWithFts = () => adapter.withLbugDb(dbPath, noop, { readOnly: true });
    await readWithFts();
    const writer = await acquireAnalysisSlotLock(root, { sweep: false });
    try {
      await fs.writeFile(dbPath, 'half written');
      await read(noop);
      expect(native.open).toHaveBeenCalledTimes(1);
    } finally {
      writer.release();
    }
    await read(noop);
    expect(native.open).toHaveBeenCalledTimes(2);
  });

  it('follows a rewrite on a read-only mount, where no lock file can be made', async () => {
    vi.resetModules();
    vi.doMock('../../src/storage/analysis-slot-lock.js', () => ({
      acquireAnalysisSlotLock: async () => ({ lockFree: true, release: () => {} }),
    }));
    try {
      adapter = await import('../../src/core/lbug/lbug-adapter.js');
      await read(noop);
      await fs.writeFile(dbPath, 'second index');
      await read(noop);
      expect(native.open).toHaveBeenCalledTimes(2);
    } finally {
      vi.doUnmock('../../src/storage/analysis-slot-lock.js');
    }
  });

  it('keeps the open connection while the file is missing', async () => {
    await read(noop);
    await fs.rm(dbPath);
    await read(noop);
    expect(native.open).toHaveBeenCalledTimes(1);
  });

  it.each(['during the open', 'after the open'])(
    'follows later rewrites when the file first appears %s',
    async (when) => {
      await fs.rm(dbPath);
      const open = native.open.getMockImplementation()!;
      native.open.mockImplementationOnce(async () => {
        if (when === 'during the open') await fs.writeFile(dbPath, 'first');
        return open();
      });
      await read(noop);
      if (when === 'after the open') {
        await fs.writeFile(dbPath, 'first');
        await read(noop);
      }
      expect(native.open).toHaveBeenCalledTimes(1);

      await fs.writeFile(dbPath, 'second index');
      await read(noop);
      expect(native.open).toHaveBeenCalledTimes(2);
    },
  );

  it('replaces a connection `initLbug` opened, whose file may have changed since', async () => {
    await adapter.initLbug(dbPath, { readOnly: true, skipFts: true });
    const first = await native.open.mock.results[0].value;
    await fs.writeFile(dbPath, 'second index');
    await read(noop);
    await read(noop);
    expect(first.conn.close).toHaveBeenCalledTimes(1);
    expect(native.open).toHaveBeenCalledTimes(2);
  });

  it('replaces an `initLbug` connection after the in-place write it was read during', async () => {
    await adapter.initLbug(dbPath, { readOnly: true, skipFts: true });
    await writeMeta({ incrementalInProgress: { startedAt: 1, toWriteCount: 0 } });
    await fs.writeFile(dbPath, 'second index');
    await read(noop);
    expect(native.open).toHaveBeenCalledTimes(1);

    await writeMeta({});
    await read(noop);
    await read(noop);
    expect(native.open).toHaveBeenCalledTimes(2);
  });

  it('lets a running read finish before it reopens', async () => {
    let finish = () => {};
    let started = () => {};
    const running = new Promise<void>((resolve) => (started = resolve));
    const slow = read(() => {
      started();
      return new Promise<void>((resolve) => (finish = resolve));
    });
    await running;
    const first = await native.open.mock.results[0].value;
    await fs.writeFile(dbPath, 'second index');
    const next = read(noop);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(first.conn.close).not.toHaveBeenCalled();

    finish();
    await Promise.all([slow, next]);
    expect(first.conn.close).toHaveBeenCalledTimes(1);
    expect(native.open).toHaveBeenCalledTimes(2);
  });

  it('does not reopen a writable connection when its own file changes', async () => {
    const write = () => adapter.withLbugDb(dbPath, noop, { skipFts: true });
    await write();
    await fs.writeFile(dbPath, 'own checkpoint');
    await write();
    expect(native.open).toHaveBeenCalledTimes(1);
  });
});
