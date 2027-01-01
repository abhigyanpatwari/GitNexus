/**
 * `withLbugDb` reads must follow an index another process rewrote (#4874).
 *
 * The native open is faked, so these pin WHEN the connection is replaced; the
 * integration case in `lbug-readonly-init.test.ts` covers a real database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { acquireAnalysisSlotLock } from '../../src/storage/analysis-slot-lock.js';
import { writeFileAtomic } from '../../src/storage/fs-atomic.js';
import { IndexLockTimeoutError } from '../../src/storage/index-lock.js';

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
  const database = () => read(async () => adapter.getDatabase());
  const noop = async () => {};
  const writeMeta = (meta: object) =>
    fs.writeFile(path.join(root, 'gitnexus.json'), JSON.stringify(meta));
  const publishIn = async (directory: string, id: string) => {
    const file = path.join(directory, 'lbug.generation.' + id);
    await fs.writeFile(file, id);
    // saveMeta atomically replaces the pointer even for equal-length IDs.
    await writeFileAtomic(
      path.join(directory, 'gitnexus.json'),
      JSON.stringify({ graphPath: path.basename(file), graphGeneration: { version: 1, id } }),
    );
    return file;
  };
  const publishGeneration = async (id: string) => {
    dbPath = await publishIn(root, id);
  };
  // Reader selection needs a verifiable swap. Some filesystems timestamp the
  // renamed inodes separately. In that case reproduce the CLI's final flush
  // of the replacement, leaving the retained graph completely untouched.
  const installLinkedStage = async (
    staged: string,
    live: string,
    previous = staged + '.previous',
  ) => {
    await fs.rename(staged, live);
    const installed = await fs.stat(live, { bigint: true });
    const retained = await fs.stat(previous, { bigint: true });
    if (installed.ctimeNs === retained.ctimeNs) return;
    const content = await fs.readFile(live);
    await vi.waitFor(async () => {
      await fs.writeFile(live, content);
      const flushed = await fs.stat(live, { bigint: true });
      expect(flushed.ctimeNs).toBe(flushed.mtimeNs);
      expect(flushed.mtimeNs).toBeGreaterThan(installed.mtimeNs);
      expect(flushed.mtimeNs).toBeGreaterThan(retained.ctimeNs);
    });
  };

  const acquireWriter = () => acquireAnalysisSlotLock(root, { sweep: false, timeoutMs: 10 });
  const open = async () => ({
    db: { close: vi.fn(async () => {}) },
    conn: {
      query: vi.fn(async () => ({ getAll: async () => [], close: () => {} })),
      close: vi.fn(async () => {}),
    },
  });

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-read-fresh-'));
    dbPath = path.join(root, 'lbug');
    await fs.writeFile(dbPath, 'first');
    native.open.mockReset().mockImplementation(open);
    adapter = await import('../../src/core/lbug/lbug-adapter.js');
  });
  afterEach(async () => {
    await adapter.closeLbug();
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each(['empty', 'partial', 'replaced', 'unknown owner', 'unlink failure', 'close failure'])(
    'cleans up only its own failed init lock payload (%s)',
    async (mode) => {
      const lock = adapter._initLockPathForTest(dbPath);
      const other = JSON.stringify({ pid: process.pid, ts: Date.now(), owner: 'other' });
      const noSpace = Object.assign(new Error('full disk'), { code: 'ENOSPC' });
      const openFile = fs.open;
      const unlink = vi.spyOn(fs, 'unlink');
      const handles: Awaited<ReturnType<typeof fs.open>>[] = [];
      const create = vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
        expect(args[0]).toBe(lock);
        const handle = await openFile(...args);
        handles.push(handle);
        const write = handle.writeFile.bind(handle);
        const close = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementation(async () => {
          await close();
          if (mode === 'close failure') throw new Error('close failed');
        });
        vi.spyOn(handle, 'writeFile').mockImplementationOnce(async () => {
          if (mode !== 'empty') await write('{"pid":');
          if (mode === 'replaced') {
            await fs.rename(lock, lock + '.retired');
            await fs.writeFile(lock, other, { flag: 'wx' });
          }
          if (mode === 'unknown owner')
            vi.spyOn(handle, 'stat').mockRejectedValueOnce(new Error('no identity'));
          if (mode === 'unlink failure') unlink.mockRejectedValueOnce(new Error('busy'));
          throw noSpace;
        });
        return handle;
      });
      try {
        await expect(adapter.acquireInitLock(dbPath)).rejects.toBe(noSpace);
        expect(handles[0]?.close).toHaveBeenCalledOnce();
        expect(handles[0]?.fd).toBe(-1);
        if (mode === 'replaced' || mode === 'unknown owner' || mode === 'unlink failure') {
          expect(await fs.readFile(lock, 'utf8')).toBe(mode === 'replaced' ? other : '{"pid":');
        } else {
          await expect(fs.stat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
          const release = await adapter.acquireInitLock(dbPath);
          await release();
          await expect(fs.stat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
        }
        expect(await fs.readFile(dbPath, 'utf8')).toBe('first');
      } finally {
        create.mockRestore();
        unlink.mockRestore();
        for (const handle of handles) if (handle.fd !== -1) await handle.close().catch(() => {});
      }
    },
  );

  it.each(['released', 'expired'])(
    'preserves a new init lock when the old owner releases again (%s)',
    async (mode) => {
      const lock = adapter._initLockPathForTest(dbPath);
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        const first = await adapter.acquireInitLock(dbPath);
        if (mode === 'released') await first();
        else clock.mockReturnValue(now + 60_000);
        const second = await adapter.acquireInitLock(dbPath);
        const current = await fs.readFile(lock, 'utf8');
        await first();
        expect(await fs.readFile(lock, 'utf8')).toBe(current);
        await second();
        await expect(fs.stat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each(['owned', 'unreadable', 'busy'])(
    'preserves a close error after writing the init lock (%s)',
    async (mode) => {
      const lock = adapter._initLockPathForTest(dbPath);
      const failure = Object.assign(new Error('close failed'), { code: 'EIO' });
      const openFile = fs.open;
      const readFile = vi.spyOn(fs, 'readFile');
      const unlink = vi.spyOn(fs, 'unlink');
      const create = vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
        const handle = await openFile(...args);
        const close = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
          await close();
          if (mode === 'unreadable') readFile.mockRejectedValueOnce(new Error('read failed'));
          if (mode === 'busy') unlink.mockRejectedValueOnce(new Error('busy'));
          throw failure;
        });
        return handle;
      });
      try {
        await expect(adapter.acquireInitLock(dbPath)).rejects.toBe(failure);
        if (mode === 'unreadable')
          expect(readFile).toHaveBeenCalledWith(expect.objectContaining({ fd: -1 }), 'utf8');
        if (mode === 'busy') expect(unlink).toHaveBeenCalledWith(lock);
        if (mode === 'owned') {
          await expect(fs.stat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
          const retry = await adapter.acquireInitLock(dbPath);
          await retry();
          await expect(fs.stat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
        } else {
          expect(JSON.parse(await fs.readFile(lock, 'utf8'))).toMatchObject({ pid: process.pid });
        }
      } finally {
        create.mockRestore();
        readFile.mockRestore();
        unlink.mockRestore();
      }
    },
  );

  it('keeps a replacement lock with the same PID and timestamp on release', async () => {
    const lock = adapter._initLockPathForTest(dbPath);
    const release = await adapter.acquireInitLock(dbPath);
    const record = await fs.readFile(lock, 'utf8');
    await fs.rename(lock, lock + '.retired');
    await fs.writeFile(lock, record, { flag: 'wx' });

    await release();
    expect(await fs.readFile(lock, 'utf8')).toBe(record);
  });

  it('leaves an expired init lock for the next acquirer to reclaim', async () => {
    const lock = adapter._initLockPathForTest(dbPath);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const release = await adapter.acquireInitLock(dbPath);
      const original = await fs.readFile(lock, 'utf8');
      clock.mockReturnValue(now + 30_000);
      await release();
      expect(await fs.readFile(lock, 'utf8')).toBe(original);
      const next = await adapter.acquireInitLock(dbPath);
      expect(await fs.readFile(lock, 'utf8')).not.toBe(original);
      await next();
      await expect(fs.stat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps the next init lock if the lease expires while checking a failed close', async () => {
    const lock = adapter._initLockPathForTest(dbPath);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const failure = Object.assign(new Error('close failed'), { code: 'EIO' });
    const openFile = fs.open;
    const readFile = fs.readFile;
    const create = vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
      const handle = await openFile(...args);
      const close = handle.close.bind(handle);
      vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
        await close();
        throw failure;
      });
      return handle;
    });
    let releaseNext: (() => Promise<void>) | undefined;
    const inspect = vi.spyOn(fs, 'readFile').mockImplementationOnce(async (...args) => {
      const bytes = await readFile(...args);
      clock.mockReturnValue(now + 60_000);
      releaseNext = await adapter.acquireInitLock(dbPath);
      return bytes;
    });
    try {
      await expect(adapter.acquireInitLock(dbPath)).rejects.toBe(failure);
      expect(releaseNext).toBeTypeOf('function');
      expect(JSON.parse(await fs.readFile(lock, 'utf8'))).toEqual({
        pid: process.pid,
        ts: now + 60_000,
      });
      await releaseNext?.();
      await expect(fs.stat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      inspect.mockRestore();
      create.mockRestore();
      clock.mockRestore();
    }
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

  it.each([
    ['open', 'same path'],
    ['probe', 'same path'],
    ['open', 'new generation'],
    ['probe', 'new generation'],
    ['open', 'notified same path'],
    ['probe', 'notified same path'],
    ['open', 'notified new generation'],
    ['probe', 'notified new generation'],
  ])(
    'reports a failed %s of a completed replacement (%s), then retries the refresh',
    async (stage, publication) => {
      const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
      const visit = () =>
        adapter.withLbugDb(
          dbPath,
          async () => adapter.getDatabase(),
          { readOnly: true, skipFts: true },
          owner,
        );
      const generation = publication.endsWith('new generation');
      if (generation) await publishGeneration('a'.repeat(32));
      else await writeMeta({ indexedAt: new Date(1).toISOString() });
      const original = await visit();
      const first = await native.open.mock.results[0].value;
      if (generation) await publishGeneration('b'.repeat(32));
      else {
        await fs.writeFile(dbPath, 'second graph');
        await writeMeta({ indexedAt: new Date(2).toISOString() });
      }
      if (publication.startsWith('notified')) await adapter.closeReaderAfterAnalysis();
      const faulty = await open();
      if (stage === 'open') native.open.mockRejectedValueOnce(new Error('open failed'));
      else {
        faulty.conn.query.mockRejectedValueOnce(new Error('probe failed'));
        native.open.mockResolvedValueOnce(faulty);
      }
      await expect(visit()).rejects.toThrow(stage + ' failed');
      expect(first.conn.close).not.toHaveBeenCalled();
      expect(first.db.close).not.toHaveBeenCalled();
      if (stage === 'probe') {
        expect(faulty.conn.close).toHaveBeenCalledTimes(1);
        expect(faulty.db.close).toHaveBeenCalledTimes(1);
      }
      const refreshed = await visit();
      expect(refreshed).not.toBe(original);
      expect(await visit()).toBe(refreshed);
      expect(first.conn.close).toHaveBeenCalledTimes(1);
      expect(first.db.close).toHaveBeenCalledTimes(1);
      expect(native.open).toHaveBeenCalledTimes(3);
    },
  );

  it('does not assign the identity of a later publication to an unidentified reader', async () => {
    const identities = await import('../../src/core/lbug/db-identity.js');
    const stat = vi
      .spyOn(identities, 'statDbIdentity')
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    try {
      const original = await database();
      expect(stat).toHaveBeenCalledTimes(2);
      await fs.writeFile(dbPath + '.new', 'published between requests');
      await fs.rename(dbPath + '.new', dbPath);
      const replacement = await database();
      expect(replacement).not.toBe(original);
      expect(await database()).toBe(replacement);
      expect(native.open).toHaveBeenCalledTimes(2);
    } finally {
      stat.mockRestore();
    }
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

  it.each(['first open', 'reopen'])(
    'excludes a new in-place writer through the native %s, then releases the slot before queries',
    async (phase) => {
      if (phase === 'reopen') await read(noop);
      await writeMeta({});
      await fs.writeFile(dbPath, 'published graph');
      let snapshot: string | undefined;
      native.open.mockImplementationOnce(async () => {
        // Start another analyze exactly between the clean metadata check and
        // the point at which LadybugDB reads the file.
        try {
          const writer = await acquireWriter();
          try {
            await writeMeta({ incrementalInProgress: { startedAt: 2, toWriteCount: 1 } });
            await fs.writeFile(dbPath, 'partially written graph');
          } finally {
            writer.release();
          }
        } catch (error) {
          if (!(error instanceof IndexLockTimeoutError)) throw error;
        }
        snapshot = await fs.readFile(dbPath, 'utf8');
        return open();
      });
      await read(async () => {
        const writer = await acquireWriter();
        writer.release();
      });
      expect(snapshot).toBe('published graph');
    },
  );

  it('retains the prior reader when a second writer wins the slot before setting its marker', async () => {
    await read(noop);
    const first = await native.open.mock.results[0].value;
    await fs.writeFile(dbPath, 'second graph');
    await writeMeta({});
    const writer = await acquireWriter();
    try {
      await read(noop);
      await writeMeta({ incrementalInProgress: { startedAt: 2, toWriteCount: 1 } });
      await fs.writeFile(dbPath, 'partial third graph');
      await read(noop);
      expect(first.conn.close).not.toHaveBeenCalled();
      expect(native.open).toHaveBeenCalledTimes(1);
      await fs.writeFile(dbPath, 'third graph');
      await writeMeta({});
    } finally {
      writer.release();
    }
    await read(noop);
    await read(noop);
    expect(first.conn.close).toHaveBeenCalledTimes(1);
    expect(native.open).toHaveBeenCalledTimes(2);
  });

  it('refuses an interrupted in-place write without a previous reader', async () => {
    await writeMeta({ incrementalInProgress: { startedAt: 1, toWriteCount: 1 } });
    const operation = vi.fn(noop);
    await expect(read(operation)).rejects.toThrow(/in progress|interrupted/i);
    expect(native.open).not.toHaveBeenCalled();
    expect(operation).not.toHaveBeenCalled();
    await writeMeta({});
    await read(operation);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('keeps the last verified reader if a later in-place writer is interrupted before its first write', async () => {
    const original = await database();
    await fs.writeFile(dbPath, 'second graph');
    await writeMeta({});
    const writer = await acquireWriter();
    try {
      await writeMeta({ incrementalInProgress: { startedAt: 3, writePlan: 'in-place' } });
    } finally {
      writer.release();
    }
    // Without an independent snapshot, the live file could already be partly
    // overwritten. A free slot does not certify its contents.
    expect(await database()).toBe(original);
    expect(native.open).toHaveBeenCalledTimes(1);
    await fs.writeFile(dbPath, 'recovered graph');
    await writeMeta({});
    expect(await database()).not.toBe(original);
    expect(native.open).toHaveBeenCalledTimes(2);
  });

  it
    .skipIf(process.platform === 'win32')
    .each([
      'warm',
      'cold',
      'same stamp with different bytes',
      'unrecognized proof',
      'live fingerprint only',
      'different graph',
      'sidecar',
      'active writer',
      'changed during open',
    ])('checks the pre-write proof before opening an unseen publication (%s)', async (mode) => {
    const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
    const options = { readOnly: true, skipFts: true };
    const receipt = (version: number) => ({
      repoPath: owner.path,
      storagePath: root,
      indexedAt: new Date(version).toISOString(),
    });
    await writeMeta(receipt(1));
    const first =
      mode === 'warm'
        ? await adapter.withLbugDb(dbPath, async () => adapter.getDatabase(), options, owner)
        : undefined;
    await writeFileAtomic(dbPath, 'completed graph');
    await writeMeta(receipt(2));
    const id = randomUUID();
    const { capturePrivateGraph, copyPrivateGraph } =
      await import('../../src/core/lbug/db-identity.js');
    const previous = dbPath + '.staging.' + id + '.previous';
    const mutable = [
      'same stamp with different bytes',
      'live fingerprint only',
      'active writer',
    ].includes(mode);
    let inputs: string;
    if (mutable) {
      // Even a matching stamp and digest of the live path cannot authorize
      // a mutable file. Simulate an indistinguishable stat after a write too.
      const digest = createHash('sha256')
        .update(await fs.readFile(dbPath))
        .digest('hex');
      if (mode === 'same stamp with different bytes') await fs.writeFile(dbPath, 'partially built');
      inputs = 'sha256:' + (await capturePrivateGraph(dbPath)) + ':' + digest;
    } else inputs = 'retained:' + (await copyPrivateGraph(dbPath, previous));
    if (mode === 'unrecognized proof') inputs = 'before:' + inputs;
    await writeMeta({
      ...receipt(2),
      incrementalInProgress: {
        startedAt: 3,
        phase: 'pre-write',
        toWriteCount: 1,
        writePlan: mutable ? undefined : 'in-place',
        stagedSwap: { version: 1, id, inputs },
      },
    });
    if (mode === 'different graph') await writeFileAtomic(previous, 'completed graph');
    if (mode === 'sidecar') await fs.writeFile(previous + '.wal', 'pending');
    if (mode === 'changed during open')
      native.open.mockImplementationOnce(async () => {
        await writeFileAtomic(previous, 'partially built');
        return open();
      });
    const writer = mode === 'active writer' ? await acquireWriter() : undefined;
    try {
      const operation = vi.fn(async () => adapter.getDatabase());
      const result = adapter.withLbugDb(dbPath, operation, options, owner);
      if (mode === 'warm' || mode === 'cold') {
        const published = await result;
        expect(published).not.toBe(first);
        expect(operation).toHaveBeenCalledTimes(1);
        expect(native.open.mock.calls.at(-1)?.[1]).toBe(previous);
        expect(native.open.mock.calls.at(-1)?.[2]?.readOnly).toBe(true);
      } else {
        await expect(result).rejects.toThrow(/interrupted|incomplete|changed/);
        expect(operation).not.toHaveBeenCalled();
        expect(native.open).toHaveBeenCalledTimes(mode === 'changed during open' ? 1 : 0);
      }
    } finally {
      writer?.release();
    }
  });

  it.each([
    'warm',
    'cold',
    'live bytes changed',
    'phase advanced',
    'phase changed during verification',
    'receipt revoked during verification',
    'Windows full rebuild',
    'Windows displaced reader',
    'Windows missing during open',
    'Windows warm missing during open',
    'Windows missing before completion',
    'Windows warm missing before completion',
    'legacy marker while waiting',
    'missing',
    'sidecar',
    'wrong inode',
  ])(
    'opens only the last complete graph while an in-place writer owns the slot (%s)',
    async (mode) => {
      const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
      const receipt = {
        repoPath: owner.path,
        storagePath: root,
        indexedAt: new Date(2).toISOString(),
      };
      const operation = vi.fn(async () => adapter.getDatabase());
      const query = () =>
        adapter.withLbugDb(dbPath, operation, { readOnly: true, skipFts: true }, owner);
      await writeMeta({ ...receipt, indexedAt: new Date(1).toISOString() });
      const first = mode === 'warm' || mode.startsWith('Windows warm ') ? await query() : undefined;
      operation.mockClear();
      await writeFileAtomic(dbPath, 'completed graph');
      await writeMeta(receipt);
      const id = randomUUID();
      const retained = dbPath + '.staging.' + id + '.previous';
      const identities = await import('../../src/core/lbug/db-identity.js');
      const inputs = 'retained:' + (await identities.copyPrivateGraph(dbPath, retained));
      const windows = mode.startsWith('Windows ');
      const other = path.join(root, 'other');
      const visitOther = () =>
        adapter.withLbugDb(other, async () => adapter.getDatabase(), {
          readOnly: true,
          skipFts: true,
        });
      if (mode === 'Windows displaced reader') await fs.writeFile(other, 'unrelated');
      const displaced = mode === 'Windows displaced reader' ? await visitOther() : undefined;
      const dirty = (phase: string) =>
        writeFileAtomic(
          path.join(root, 'gitnexus.json'),
          JSON.stringify({
            ...receipt,
            incrementalInProgress: {
              phase,
              startedAt: 3,
              toWriteCount: windows ? 0 : 1,
              writePlan: 'in-place',
              stagedSwap: { version: 1, id, inputs },
              ...(phase === 'graph-reconciliation' && { checkpointSucceeded: false }),
            },
          }),
        );
      let writer: Awaited<ReturnType<typeof acquireWriter>> | undefined;
      const platform = process.platform;
      const stat = identities.statDbIdentity;
      const probe = vi.spyOn(identities, 'statDbIdentity');
      const locks = await import('../../src/storage/analysis-slot-lock.js');
      const acquire = locks.acquireAnalysisSlotLock;
      const waiting = mode === 'legacy marker while waiting';
      const finishing = mode.endsWith('missing before completion');
      const gate = waiting || finishing ? vi.spyOn(locks, 'acquireAnalysisSlotLock') : undefined;
      try {
        if (windows)
          Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        // Both participants must use the same platform-specific socket name.
        writer = await acquireWriter();
        if (gate && waiting) {
          const held = writer;
          await fs.rename(path.join(root, 'gitnexus.json'), path.join(root, 'meta.json'));
          gate.mockImplementationOnce(async (directory, options) => {
            await dirty('pre-write');
            held.release();
            writer = undefined;
            return acquire(directory, options);
          });
        } else if (mode.endsWith('missing during open')) {
          native.open.mockImplementationOnce(async () => {
            await dirty('full-rebuild');
            await fs.unlink(dbPath);
            throw Object.assign(new Error('live graph disappeared'), { code: 'ENOENT' });
          });
        } else await dirty(windows ? 'full-rebuild' : 'pre-write');
        if (finishing) {
          await fs.unlink(dbPath);
          expect(await adapter.retainedSwapForRecovery(dbPath, owner.path)).toEqual({
            version: 1,
            id,
            inputs,
          });
          native.open.mockClear();
          probe.mockImplementation(async (file) => {
            const identity = await stat(file);
            if (file === dbPath && gate?.mock.calls.length === 1 && !identity) {
              await writeFileAtomic(dbPath, 'next publication');
              await writeMeta({ ...receipt, indexedAt: new Date(4).toISOString() });
              await fs.unlink(retained);
            }
            return identity;
          });
          const complete = await open();
          native.open.mockResolvedValueOnce(complete);
          expect(await query()).toBe(complete.db);
          expect(operation).toHaveBeenCalledTimes(1);
          expect(gate).toHaveBeenCalledTimes(2);
          expect(native.open.mock.calls.map(([, file]) => file)).toEqual([dbPath]);
          return;
        }
        if (mode === 'Windows displaced reader') await fs.unlink(dbPath);
        if (mode === 'missing') await fs.unlink(retained);
        if (mode === 'sidecar') await fs.writeFile(retained + '.wal', 'unverified');
        if (mode === 'wrong inode') await writeFileAtomic(retained, 'completed graph');
        if (['missing', 'sidecar', 'wrong inode'].includes(mode)) {
          await expect(query()).rejects.toThrow(/interrupted|incomplete/);
          expect(operation).not.toHaveBeenCalled();
          expect(native.open).not.toHaveBeenCalled();
          return;
        }
        let samples = 0;
        let updates = 0;
        if (mode.endsWith('during verification'))
          probe.mockImplementation(async (file) => {
            if (file === path.join(root, 'gitnexus.json') && samples && --samples === 0) {
              if (mode.startsWith('receipt revoked'))
                await writeFileAtomic(
                  file,
                  JSON.stringify({
                    ...receipt,
                    incrementalInProgress: { phase: 'pre-write', startedAt: 4, toWriteCount: 1 },
                  }),
                );
              else await dirty(++updates === 1 ? 'graph-reconciliation' : 'fts');
            }
            return stat(file);
          });
        const active = await open();
        // Windows denies retirement while the native handle is in use.
        const retire = async () => {
          if (!active.db.close.mock.calls.length)
            throw Object.assign(new Error('active reader'), { code: 'EBUSY' });
          await fs.unlink(retained);
        };
        if (windows)
          operation.mockImplementationOnce(async () => {
            expect(active.conn.close).not.toHaveBeenCalled();
            await expect(retire()).rejects.toMatchObject({ code: 'EBUSY' });
            return adapter.getDatabase();
          });
        native.open.mockImplementation(async () => {
          samples = 2;
          if (mode === 'Windows full rebuild') await fs.unlink(dbPath);
          if (mode === 'live bytes changed' || mode === 'phase advanced') {
            await fs.writeFile(dbPath, 'partially rewritten live graph');
            await fs.writeFile(dbPath + '.wal', 'uncommitted');
          }
          if (mode === 'phase advanced') await dirty('graph-reconciliation');
          return active;
        });
        if (mode.startsWith('receipt revoked')) {
          await expect(query()).rejects.toThrow();
          expect(operation).not.toHaveBeenCalled();
          return;
        }
        expect(await query()).not.toBe(first);
        if (mode.endsWith('missing during open'))
          expect(native.open.mock.calls.slice(-2).map(([, file]) => file)).toEqual([
            dbPath,
            retained,
          ]);
        if (gate) expect(gate).toHaveBeenCalledTimes(1);
        if (mode.startsWith('phase changed')) {
          expect(updates).toBe(1);
          expect(native.open).toHaveBeenCalledTimes(1);
        }
        expect(operation).toHaveBeenCalledTimes(1);
        expect(native.open).toHaveBeenLastCalledWith(
          expect.anything(),
          retained,
          expect.objectContaining({ readOnly: true }),
        );
        expect(await fs.readFile(retained, 'utf8')).toBe('completed graph');
        if (windows) {
          await writeFileAtomic(dbPath, 'next publication');
          await writeMeta({ ...receipt, indexedAt: new Date(4).toISOString() });
          await retire();
          expect(active.conn.close).toHaveBeenCalledTimes(1);
          expect(active.db.close).toHaveBeenCalledTimes(1);
          if (displaced) expect(adapter.getDatabase()).toBe(displaced);
        }
      } finally {
        gate?.mockRestore();
        probe.mockRestore();
        native.open.mockReset();
        writer?.release();
        if (windows)
          Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      }
    },
  );

  it('does not adopt a collapsed graph after the writer clears its dirty marker', async () => {
    const original = await database();
    await fs.writeFile(dbPath, 'incomplete graph');
    await writeMeta({ graphWriteCollapsed: { expected: 120, persisted: 1 } });
    expect(await database()).toBe(original);
    expect(native.open).toHaveBeenCalledTimes(1);
    await fs.writeFile(dbPath, 'repaired graph');
    await writeMeta({});
    expect(await database()).not.toBe(original);
    expect(native.open).toHaveBeenCalledTimes(2);
  });

  it('closes the Windows spare and subsequent writer after a temporary retained read', async () => {
    const { copyPrivateGraph } = await import('../../src/core/lbug/db-identity.js');
    const other = path.join(root, 'other');
    const writable = path.join(root, 'writable', 'lbug');
    const visit = (directory: string) =>
      adapter.withLbugDb(
        path.join(directory, 'lbug'),
        async () => adapter.getDatabase(),
        { readOnly: true, skipFts: true },
        { name: path.basename(directory), path: directory, storagePath: directory },
      );
    const receipt = (directory: string) => ({
      repoPath: directory,
      storagePath: directory,
      indexedAt: new Date(1).toISOString(),
    });
    await fs.mkdir(other);
    await fs.writeFile(path.join(other, 'lbug'), 'other');
    await fs.writeFile(path.join(other, 'gitnexus.json'), JSON.stringify(receipt(other)));
    await writeMeta(receipt(root));
    const platform = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      const spare = await visit(other);
      const active = await visit(root);
      const id = randomUUID();
      const retained = dbPath + '.staging.' + id + '.previous';
      const inputs = 'retained:' + (await copyPrivateGraph(dbPath, retained));
      await writeMeta({
        ...receipt(root),
        incrementalInProgress: {
          phase: 'pre-write',
          startedAt: 2,
          toWriteCount: 1,
          writePlan: 'in-place',
          stagedSwap: { version: 1, id, inputs },
        },
      });
      expect(await visit(root)).not.toBe(active);
      expect(native.open.mock.calls.at(-1)?.[1]).toBe(retained);
      await adapter.withLbugDb(writable, noop, { skipFts: true });
      const writer = await native.open.mock.results.at(-1)?.value;
      expect(native.open.mock.calls.at(-1)?.[1]).toBe(writable);
      const reopened = await visit(other);
      await adapter.closeLbug();
      expect(writer.conn.query).toHaveBeenCalledWith('CHECKPOINT');
      expect(reopened).not.toBe(spare);
      expect(native.open).toHaveBeenCalledTimes(5);
      for (const result of native.open.mock.results) {
        const handle = await result.value;
        expect(handle.conn.close).toHaveBeenCalledTimes(1);
        expect(handle.db.close).toHaveBeenCalledTimes(1);
      }
    } finally {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    }
  });

  it('does not reopen a dirty graph to apply a changed FTS setting', async () => {
    const original = await database();
    await writeMeta({ incrementalInProgress: { startedAt: 1, toWriteCount: 1 } });
    await fs.writeFile(dbPath, 'half written');
    const withFts = () =>
      adapter.withLbugDb(dbPath, async () => adapter.getDatabase(), { readOnly: true });
    expect(await withFts()).toBe(original);
    expect(native.open).toHaveBeenCalledTimes(1);
    await writeMeta({});
    expect(await withFts()).not.toBe(original);
    expect(native.open).toHaveBeenCalledTimes(2);
  });

  it.each(['incrementalInProgress', 'graphWriteCollapsed'])(
    'will not use the current repository to serve another marked %s',
    async (marker) => {
      const original = await database();
      const other = path.join(root, 'other');
      await fs.mkdir(other);
      await fs.writeFile(path.join(other, 'lbug'), 'incomplete graph');
      await fs.writeFile(path.join(other, 'gitnexus.json'), JSON.stringify({ [marker]: {} }));
      const operation = vi.fn(async () => adapter.getDatabase());
      const otherDb = () =>
        adapter.withLbugDb(path.join(other, 'lbug'), operation, { readOnly: true, skipFts: true });
      await expect(otherDb()).rejects.toThrow(/in progress|incomplete|interrupted/i);
      expect(operation).not.toHaveBeenCalled();
      expect(await database()).toBe(original);
      expect(native.open).toHaveBeenCalledTimes(1);
      await fs.writeFile(path.join(other, 'gitnexus.json'), '{}');
      expect(await otherDb()).not.toBe(original);
      expect(operation).toHaveBeenCalledTimes(1);
      expect(native.open).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['success', 'error', 'busy'])(
    'retains a dirty repository’s last reader across a temporary read ending in %s',
    async (outcome) => {
      const original = await database();
      const first = await native.open.mock.results[0].value;
      await writeMeta({ incrementalInProgress: { startedAt: 1, toWriteCount: 1 } });
      await fs.writeFile(dbPath, 'unfinished index');
      const other = path.join(root, 'other');
      await fs.mkdir(other);
      const otherPath = path.join(other, 'lbug');
      await fs.writeFile(otherPath, 'healthy index');
      let visits = 0;
      const visit = adapter.withLbugDb(
        otherPath,
        async () => {
          visits++;
          expect(adapter.getDatabase()).not.toBe(original);
          const writer = await acquireWriter();
          writer.release();
          if (outcome === 'error') throw new Error('query failed');
          if (outcome === 'busy' && visits === 1) throw new Error('Could not set lock on file');
          return 'other graph';
        },
        { readOnly: true, skipFts: true },
      );
      if (outcome === 'error') await expect(visit).rejects.toThrow('query failed');
      else await expect(visit).resolves.toBe('other graph');
      expect(visits).toBe(outcome === 'busy' ? 2 : 1);
      expect(await database()).toBe(original);
      expect(first.conn.close).not.toHaveBeenCalled();
      expect(native.open).toHaveBeenCalledTimes(2);
      const temporary = await native.open.mock.results[1].value;
      expect(temporary.conn.close).not.toHaveBeenCalled();
      expect(temporary.db.close).not.toHaveBeenCalled();
      await fs.writeFile(dbPath, 'repaired index');
      await writeMeta({});
      expect(await database()).not.toBe(original);
      expect(first.conn.close).toHaveBeenCalledTimes(1);
      await adapter.closeLbug();
      for (const result of native.open.mock.results) {
        const handle = await result.value;
        expect(handle.conn.close).toHaveBeenCalledTimes(1);
        expect(handle.db.close).toHaveBeenCalledTimes(1);
      }
    },
  );

  it('keeps an unidentified reader through a dirty write and reopens once it finishes', async () => {
    await fs.rm(dbPath);
    await read(noop);
    await writeMeta({ incrementalInProgress: { startedAt: 1, toWriteCount: 1 } });
    await fs.writeFile(dbPath, 'second graph');
    await read(noop);
    expect(native.open).toHaveBeenCalledTimes(1);
    await writeMeta({});
    await read(noop);
    await read(noop);
    expect(native.open).toHaveBeenCalledTimes(2);
  });

  it('keeps serving a complete graph when the metadata is unreadable', async () => {
    await read(noop);
    await fs.writeFile(dbPath, 'second graph');
    await fs.writeFile(path.join(root, 'gitnexus.json'), '{');
    await read(noop);
    expect(native.open).toHaveBeenCalledTimes(1);
    await writeMeta({});
    await read(noop);
    expect(native.open).toHaveBeenCalledTimes(2);
  });

  it.each(['file', 'marker'])(
    'discards an unlocked read if the %s changes during open on a read-only mount',
    async (change) => {
      // Model the file backend's lock-free handle on a read-only bind mount.
      const handle = await acquireWriter();
      handle.release();
      const locks = await import('../../src/storage/index-lock.js');
      const acquire = vi.spyOn(locks, 'acquireIndexLock').mockResolvedValueOnce({
        ...handle,
        lockFree: true,
      });
      try {
        native.open.mockImplementationOnce(async () => {
          if (change === 'file') await fs.writeFile(dbPath, 'replacement graph');
          else await writeMeta({ incrementalInProgress: { startedAt: 2, toWriteCount: 1 } });
          return open();
        });
        const operation = vi.fn(noop);
        await expect(read(operation)).rejects.toThrow(/index changed/i);
        expect(operation).not.toHaveBeenCalled();
        const discarded = await native.open.mock.results[0].value;
        expect(discarded.conn.close).toHaveBeenCalledTimes(1);
        expect(discarded.db.close).toHaveBeenCalledTimes(1);
        await writeMeta({});
        await read(operation);
        expect(operation).toHaveBeenCalledTimes(1);
      } finally {
        acquire.mockRestore();
      }
    },
  );

  it.each(['failed stat', 'missing file', 'missing parent'])(
    'refuses to expose a cold unlocked reader with no initial identity (%s)',
    async (reason) => {
      const handle = await acquireWriter();
      handle.release();
      const locks = await import('../../src/storage/index-lock.js');
      const acquire = vi.spyOn(locks, 'acquireIndexLock').mockResolvedValueOnce({
        ...handle,
        lockFree: true,
      });
      const identities = await import('../../src/core/lbug/db-identity.js');
      const stat = vi.spyOn(identities, 'statDbIdentity');
      try {
        if (reason === 'failed stat') stat.mockResolvedValueOnce(null);
        if (reason === 'missing file') await fs.rm(dbPath);
        if (reason === 'missing parent') dbPath = path.join(root, 'absent', 'lbug');
        native.open.mockImplementationOnce(async () => {
          // An entire write can finish during the open, leaving clean metadata
          // and a new file unrelated to the handle the native code captured.
          await fs.mkdir(path.dirname(dbPath), { recursive: true });
          await fs.writeFile(dbPath, 'complete later publication');
          return open();
        });
        const operation = vi.fn(noop);
        await expect(read(operation)).rejects.toThrow(/identity|index changed/i);
        expect(operation).not.toHaveBeenCalled();
        expect(adapter.getDatabase()).toBeNull();
      } finally {
        stat.mockRestore();
        acquire.mockRestore();
      }
    },
  );

  it('rejects an intermediate graph even when the two unlocked identity samples match', async () => {
    const handle = await acquireWriter();
    handle.release();
    const locks = await import('../../src/storage/index-lock.js');
    const acquire = vi.spyOn(locks, 'acquireIndexLock').mockResolvedValueOnce({
      ...handle,
      lockFree: true,
    });
    const identities = await import('../../src/core/lbug/db-identity.js');
    const original = identities.statDbIdentity;
    const stat = vi.spyOn(identities, 'statDbIdentity');
    // Write and publish on either side of the identity samples. Both samples
    // would match the intermediate file if they were inside the metadata checks.
    stat.mockImplementationOnce(async (file) => {
      await writeMeta({ incrementalInProgress: { startedAt: 1, toWriteCount: 1 } });
      await fs.writeFile(dbPath, 'intermediate');
      return original(file);
    });
    stat.mockImplementationOnce(async (file) => {
      const captured = await original(file);
      await fs.writeFile(dbPath, 'complete graph');
      await writeMeta({});
      return captured;
    });
    try {
      const operation = vi.fn(noop);
      await expect(read(operation)).rejects.toThrow(/incomplete|index changed/i);
      expect(operation).not.toHaveBeenCalled();
      expect(adapter.getDatabase()).toBeNull();
    } finally {
      stat.mockRestore();
      acquire.mockRestore();
    }
  });

  it('retries a busy query without discarding the last reader of an interrupted graph', async () => {
    const original = await database();
    await writeMeta({ incrementalInProgress: { startedAt: 1, toWriteCount: 1 } });
    await fs.writeFile(dbPath, 'unfinished index');
    let visits = 0;
    await read(async () => {
      expect(adapter.getDatabase()).toBe(original);
      visits++;
      if (visits === 1) throw new Error('Could not set lock on file');
    });
    expect(visits).toBe(2);
    expect(await database()).toBe(original);
    expect(native.open).toHaveBeenCalledTimes(1);
  });

  it('preserves the temporary reader if its writer interrupts after the old repository recovers', async () => {
    const original = await database();
    const dirty = { incrementalInProgress: { startedAt: 1, toWriteCount: 1 } };
    await writeMeta(dirty);
    await fs.writeFile(dbPath, 'unfinished index');
    const other = path.join(root, 'other');
    await fs.mkdir(other);
    const otherPath = path.join(other, 'lbug');
    await fs.writeFile(otherPath, 'healthy index');
    const readOther = <T>(operation: () => Promise<T>) =>
      adapter.withLbugDb(otherPath, operation, { readOnly: true, skipFts: true });
    const temporary = await readOther(async () => {
      await fs.writeFile(dbPath, 'recovered index');
      await writeMeta({});
      const writer = await acquireAnalysisSlotLock(other, { sweep: false, timeoutMs: 10 });
      try {
        await fs.writeFile(path.join(other, 'gitnexus.json'), JSON.stringify(dirty));
      } finally {
        writer.release();
      }
      return adapter.getDatabase();
    });
    expect(temporary).not.toBe(original);
    expect(await readOther(async () => adapter.getDatabase())).toBe(temporary);
    expect(native.open).toHaveBeenCalledTimes(2);
    expect(await database()).not.toBe(original);
    expect(await readOther(async () => adapter.getDatabase())).toBe(temporary);
  });

  it('releases the slot when the native open fails', async () => {
    native.open.mockRejectedValueOnce(new Error('open failed'));
    await expect(read(noop)).rejects.toThrow('open failed');
    const writer = await acquireWriter();
    writer.release();
  });

  it('retains the previous reader when a writer starts during an unlocked replacement', async () => {
    const original = await database();
    await fs.writeFile(dbPath, 'second graph');
    const handle = await acquireWriter();
    handle.release();
    const locks = await import('../../src/storage/index-lock.js');
    const acquire = vi.spyOn(locks, 'acquireIndexLock').mockResolvedValueOnce({
      ...handle,
      lockFree: true,
    });
    try {
      native.open.mockImplementationOnce(async () => {
        await writeMeta({ incrementalInProgress: { startedAt: 3, toWriteCount: 1 } });
        return open();
      });
      expect(await database()).toBe(original);
      const discarded = await native.open.mock.results[1].value;
      expect(discarded.conn.close).toHaveBeenCalledTimes(1);
      expect(discarded.db.close).toHaveBeenCalledTimes(1);
      expect(await database()).toBe(original);
      await writeMeta({});
      expect(await database()).not.toBe(original);
      expect(native.open).toHaveBeenCalledTimes(3);
    } finally {
      acquire.mockRestore();
    }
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
    const open = native.open.getMockImplementation();
    if (!open) throw new Error('Missing native open fixture');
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
    await read(noop);
    expect(native.open).toHaveBeenCalledTimes(4);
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

  it('reuses a registered legacy-only reader and follows a repaired receipt', async () => {
    const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
    const visit = () =>
      adapter.withLbugDb(
        dbPath,
        async () => adapter.getDatabase(),
        { readOnly: true, skipFts: true },
        owner,
      );
    const legacy = path.join(root, 'meta.json');
    const receipt = (time: number) => JSON.stringify({ indexedAt: new Date(time).toISOString() });
    await fs.writeFile(legacy, receipt(1));
    const first = await visit();
    expect(await visit()).toBe(first);
    expect(native.open).toHaveBeenCalledTimes(1);
    await fs.writeFile(legacy, '{');
    await fs.writeFile(dbPath, 'pending replacement');
    expect(await visit()).toBe(first);
    await fs.writeFile(legacy, receipt(2));
    const second = await visit();
    expect(second).not.toBe(first);
    expect(await visit()).toBe(second);
    expect(native.open).toHaveBeenCalledTimes(2);
    await fs.writeFile(legacy, '{');
    await fs.writeFile(dbPath, 'new primary publication');
    await writeMeta({ indexedAt: new Date(3).toISOString() });
    const third = await visit();
    expect(third).not.toBe(second);
    await fs.writeFile(legacy, receipt(4));
    await fs.unlink(path.join(root, 'gitnexus.json'));
    await fs.writeFile(dbPath, 'interrupted after primary disappeared');
    expect(await visit()).toBe(third);
    expect(native.open).toHaveBeenCalledTimes(3);
  });

  it('retains a registered reader if a writer starts during a lock-free refresh', async () => {
    const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
    const visit = () =>
      adapter.withLbugDb(
        dbPath,
        async () => adapter.getDatabase(),
        { readOnly: true, skipFts: true },
        owner,
      );
    await writeMeta({ indexedAt: new Date(1).toISOString() });
    const first = await visit();
    const handle = await acquireWriter();
    handle.release();
    const locks = await import('../../src/storage/analysis-slot-lock.js');
    const acquire = vi.spyOn(locks, 'acquireAnalysisSlotLock').mockResolvedValue({
      ...handle,
      lockFree: true,
      release() {},
    });
    try {
      await fs.writeFile(dbPath, 'published replacement');
      await writeMeta({ indexedAt: new Date(2).toISOString() });
      native.open.mockImplementationOnce(async () => {
        await writeMeta({ incrementalInProgress: { startedAt: 3, toWriteCount: 1 } });
        await fs.writeFile(dbPath, 'unfinished write');
        return open();
      });
      expect(await visit()).toBe(first);
      expect(await visit()).toBe(first);
      expect(native.open).toHaveBeenCalledTimes(2);
      const rejected = await native.open.mock.results[1].value;
      expect(rejected.conn.close).toHaveBeenCalledTimes(1);
      await fs.writeFile(dbPath, 'completed write');
      await writeMeta({ indexedAt: new Date(4).toISOString() });
      expect(await visit()).not.toBe(first);
    } finally {
      acquire.mockRestore();
    }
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

  it.each(['shared', 'branch'])(
    'follows registered %s publications without taking a writable admission gate',
    async (kind) => {
      const handle = await acquireWriter();
      handle.release();
      const locks = await import('../../src/storage/index-lock.js');
      const acquire = vi.spyOn(locks, 'acquireIndexLock').mockResolvedValue({
        ...handle,
        lockFree: true,
        release() {},
      });
      vi.stubEnv('GITNEXUS_HOME', root);
      try {
        const store = path.join(root, 'stores', 'sample');
        const slot =
          kind === 'shared'
            ? path.join(store, 'checkouts', 'worktree')
            : path.join(root, 'branches', 'feature-a1b2c3d4');
        const owner = { name: 'project', path: root, storagePath: slot };
        const visit = (file: string) =>
          adapter.withLbugDb(
            file,
            async () => adapter.getDatabase(),
            { readOnly: true, skipFts: true },
            owner,
          );
        const publish = async (stamp: number, collapsed = false) => {
          const file =
            kind === 'shared'
              ? path.join(store, 'commits', 'abcdef' + stamp + '-12345678', 'lbug')
              : path.join(slot, 'lbug');
          await fs.mkdir(path.dirname(file), { recursive: true });
          await writeFileAtomic(file, 'version ' + stamp);
          await writeFileAtomic(
            path.join(slot, 'gitnexus.json'),
            JSON.stringify({
              indexedAt: new Date(stamp).toISOString(),
              graphPath: kind === 'shared' ? file : undefined,
              graphWriteCollapsed: collapsed ? { expected: 12, persisted: 1 } : undefined,
            }),
          );
          return file;
        };
        await fs.mkdir(slot, { recursive: true });
        const original = await visit(await publish(1));
        expect(await visit(await publish(2, true))).toBe(original);
        expect(native.open).toHaveBeenCalledTimes(1);
        const complete = await publish(3);
        const current = await visit(complete);
        expect(current).not.toBe(original);
        expect(await visit(complete)).toBe(current);
        expect(native.open).toHaveBeenCalledTimes(2);
        expect(acquire.mock.calls.map(([directory]) => directory)).toEqual([slot, slot, slot]);
      } finally {
        acquire.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );

  it('can retry a failed standalone reopen after releasing the writer lock', async () => {
    const original = await database();
    const first = await native.open.mock.results[0].value;
    await fs.writeFile(dbPath, 'rewritten standalone graph');
    native.open.mockRejectedValueOnce(new Error('standalone open failed'));
    const operation = vi.fn(noop);
    await expect(read(operation)).rejects.toThrow('standalone open failed');
    expect(operation).not.toHaveBeenCalled();
    expect(first.conn.close).not.toHaveBeenCalled();
    (await acquireWriter()).release();
    expect(await database()).not.toBe(original);
    expect(first.conn.close).toHaveBeenCalledTimes(1);
    expect(native.open).toHaveBeenCalledTimes(3);
    (await acquireWriter()).release();
  });

  it('reports a failed standalone reopen on a read-only mount and retries', async () => {
    const original = await database();
    const handle = await acquireWriter();
    handle.release();
    const locks = await import('../../src/storage/analysis-slot-lock.js');
    const acquire = vi.spyOn(locks, 'acquireAnalysisSlotLock').mockResolvedValue({
      ...handle,
      lockFree: true,
      release() {},
    });
    try {
      await fs.writeFile(dbPath, 'rewritten standalone graph');
      native.open.mockRejectedValueOnce(new Error('standalone open failed'));
      const operation = vi.fn(noop);
      await expect(read(operation)).rejects.toThrow('standalone open failed');
      expect(operation).not.toHaveBeenCalled();
      expect(await database()).not.toBe(original);
      expect(native.open).toHaveBeenCalledTimes(3);
    } finally {
      acquire.mockRestore();
    }
  });

  it('keeps the verified connection when acquiring the writer lock fails', async () => {
    const first = await database();
    await fs.writeFile(dbPath, 'rewritten while locking is unavailable');
    const locks = await import('../../src/storage/analysis-slot-lock.js');
    const acquire = vi
      .spyOn(locks, 'acquireAnalysisSlotLock')
      .mockRejectedValueOnce(new Error('unavailable'));
    try {
      expect(await database()).toBe(first);
      expect(native.open).toHaveBeenCalledTimes(1);
      expect(await database()).not.toBe(first);
    } finally {
      acquire.mockRestore();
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
      native.open.mockImplementationOnce(async () => {
        if (when === 'during the open') await fs.writeFile(dbPath, 'first');
        return open();
      });
      const original = await database();
      if (when === 'after the open') {
        await fs.writeFile(dbPath, 'first');
        expect(await database()).not.toBe(original);
      }
      const initialOpens = when === 'after the open' ? 2 : 1;
      await read(noop);
      expect(native.open).toHaveBeenCalledTimes(initialOpens);

      await fs.writeFile(dbPath, 'second index');
      await read(noop);
      expect(native.open).toHaveBeenCalledTimes(initialOpens + 1);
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

  it('does not serve a direct initLbug handle captured during an interrupted write', async () => {
    native.open.mockImplementationOnce(async () => {
      await writeMeta({ incrementalInProgress: { startedAt: 1, writePlan: 'in-place' } });
      await fs.writeFile(dbPath, 'intermediate graph');
      return open();
    });
    const direct = await adapter.initLbug(dbPath, { readOnly: true, skipFts: true });
    expect(adapter.getDatabase()).toBe(direct.db);
    const operation = vi.fn(noop);
    await expect(read(operation)).rejects.toThrow(/incomplete|interrupted/i);
    expect(operation).not.toHaveBeenCalled();
    await fs.writeFile(dbPath, 'recovered graph');
    await writeMeta({});
    expect(await database()).not.toBe(direct.db);
  });

  it('notices an equal-size in-place publication with a restored modification time', async () => {
    const time = new Date('2026-01-01T00:00:00Z');
    await fs.utimes(dbPath, time, time);
    await writeMeta({ graphGeneration: { version: 1, id: 'a'.repeat(32) } });
    const original = await database();
    const before = await fs.stat(dbPath);
    await fs.writeFile(dbPath, 'other');
    await fs.utimes(dbPath, time, time);
    const metadata = path.join(root, 'gitnexus.json');
    await fs.writeFile(
      metadata + '.tmp',
      JSON.stringify({ graphGeneration: { version: 1, id: 'b'.repeat(32) } }),
    );
    await fs.rename(metadata + '.tmp', metadata);
    const after = await fs.stat(dbPath);
    expect([after.ino, after.size, after.mtimeMs]).toEqual([
      before.ino,
      before.size,
      before.mtimeMs,
    ]);
    const replacement = await database();
    expect(replacement).not.toBe(original);
    expect(await database()).toBe(replacement);
    expect(native.open).toHaveBeenCalledTimes(2);
  });

  it('discards a contended replacement if its next writer starts in-place mutation', async () => {
    const original = await database();
    await fs.writeFile(dbPath + '.staged', 'completed second graph');
    await fs.rename(dbPath + '.staged', dbPath);
    const writer = await acquireWriter();
    try {
      native.open.mockImplementationOnce(async () => {
        await writeMeta({ incrementalInProgress: { startedAt: 2, writePlan: 'in-place' } });
        await fs.writeFile(dbPath, 'unfinished third graph');
        return open();
      });
      expect(await database()).toBe(original);
      expect(native.open).toHaveBeenCalledTimes(2);
      const discarded = await native.open.mock.results[1].value;
      expect(discarded.conn.close).toHaveBeenCalledTimes(1);
      expect(discarded.db.close).toHaveBeenCalledTimes(1);
    } finally {
      writer.release();
      native.open.mockReset();
    }
  });

  it('never replays a replacement WAL while another writer owns the slot', async () => {
    const original = await database();
    await fs.writeFile(dbPath + '.staged', 'completed second graph');
    await fs.rename(dbPath + '.staged', dbPath);
    const writer = await acquireWriter();
    try {
      const locked = await open();
      locked.conn.query.mockRejectedValueOnce(
        new Error(
          "Runtime exception: Couldn't replay shadow pages under read-only mode. Please re-open the database with read-write mode to replay shadow pages.",
        ),
      );
      native.open.mockResolvedValueOnce(locked);
      expect(await database()).toBe(original);
      expect(native.open).toHaveBeenCalledTimes(2);
      expect(locked.conn.close).toHaveBeenCalledTimes(1);
      expect(locked.db.close).toHaveBeenCalledTimes(1);
    } finally {
      writer.release();
      native.open.mockReset();
    }
  });

  it.each(['shutdown', 'recovery', 'third repository', 'cancel third', 'writer'])(
    'keeps two interrupted readers separate and releases them on %s',
    async (end) => {
      const dirty = { incrementalInProgress: { startedAt: 1, writePlan: 'in-place' } };
      const original = await database();
      await writeMeta(dirty);
      const other = path.join(root, 'other');
      await fs.mkdir(other);
      const otherPath = path.join(other, 'lbug');
      const otherMeta = path.join(other, 'gitnexus.json');
      await fs.writeFile(otherPath, 'healthy index');
      const readOther = () =>
        adapter.withLbugDb(otherPath, async () => adapter.getDatabase(), {
          readOnly: true,
          skipFts: true,
        });
      const second = await adapter.withLbugDb(
        otherPath,
        async () => {
          await fs.writeFile(otherMeta, JSON.stringify(dirty));
          return adapter.getDatabase();
        },
        { readOnly: true, skipFts: true },
      );
      expect(second).not.toBe(original);
      expect(await readOther()).toBe(second);
      expect(await database()).toBe(original);
      expect(await readOther()).toBe(second);
      expect(native.open).toHaveBeenCalledTimes(2);
      const firstHandle = await native.open.mock.results[0].value;
      const secondHandle = await native.open.mock.results[1].value;
      expect(firstHandle.conn.close).not.toHaveBeenCalled();
      expect(secondHandle.conn.close).not.toHaveBeenCalled();
      if (end === 'recovery') {
        await fs.writeFile(dbPath, 'recovered index');
        await writeMeta({});
        expect(await database()).not.toBe(original);
        expect(await readOther()).toBe(second);
      }
      if (end === 'third repository' || end === 'cancel third') {
        const third = path.join(root, 'third', 'lbug');
        await fs.mkdir(path.dirname(third));
        await fs.writeFile(third, 'third');
        native.open.mockImplementationOnce(async () => {
          expect(firstHandle.conn.close).not.toHaveBeenCalled();
          expect(secondHandle.conn.close).not.toHaveBeenCalled();
          return open();
        });
        const visit = adapter.withLbugDb(
          third,
          async () => {
            expect(firstHandle.conn.close).not.toHaveBeenCalled();
            expect(firstHandle.db.close).not.toHaveBeenCalled();
            expect(secondHandle.conn.close).not.toHaveBeenCalled();
            if (end === 'cancel third') throw new DOMException('Cancelled', 'AbortError');
          },
          { readOnly: true, skipFts: true },
        );
        if (end === 'cancel third')
          await expect(visit).rejects.toMatchObject({ name: 'AbortError' });
        else await visit;
        expect(await database()).toBe(original);
        expect(await readOther()).toBe(second);
        expect(native.open).toHaveBeenCalledTimes(3);
        const transient = await native.open.mock.results[2].value;
        expect(transient.conn.close).toHaveBeenCalledTimes(1);
        expect(transient.db.close).toHaveBeenCalledTimes(1);
      }
      if (end === 'writer') await adapter.withLbugDb(dbPath, noop, { skipFts: true });
      await adapter.closeLbug();
      for (const result of native.open.mock.results) {
        const handle = await result.value;
        expect(handle.conn.close).toHaveBeenCalledTimes(1);
        expect(handle.db.close).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each(['cold', 'new generation', 'same inode'])(
    'reads a clean %s publication while a staged writer holds the slot',
    async (kind) => {
      await writeMeta({ graphGeneration: { version: 1, id: 'a'.repeat(32) } });
      const original = kind === 'cold' ? undefined : await database();
      if (kind === 'new generation') dbPath = path.join(root, 'lbug.generation.' + 'b'.repeat(32));
      await fs.writeFile(dbPath, 'current graph');
      const metadata = path.join(root, 'gitnexus.json');
      await fs.writeFile(
        metadata + '.new',
        JSON.stringify({
          graphPath: path.basename(dbPath),
          graphGeneration: { version: 1, id: 'b'.repeat(32) },
        }),
      );
      await fs.rename(metadata + '.new', metadata);
      const writer = await acquireWriter();
      try {
        const current = await database();
        expect(current).toBeTruthy();
        expect(current).not.toBe(original);
        expect(await database()).toBe(current);
        expect(native.open).toHaveBeenCalledTimes(original ? 2 : 1);
      } finally {
        writer.release();
      }
    },
  );

  it.each(['open', 'probe'])(
    'preserves both interrupted readers when one recovery %s fails',
    async (failure) => {
      const original = await database();
      const dirty = { incrementalInProgress: { startedAt: 1, writePlan: 'in-place' } };
      await writeMeta(dirty);
      const other = path.join(root, 'other');
      await fs.mkdir(other);
      const file = path.join(other, 'lbug');
      const meta = path.join(other, 'gitnexus.json');
      await fs.writeFile(file, 'second graph');
      const readOther = () =>
        adapter.withLbugDb(file, async () => adapter.getDatabase(), {
          readOnly: true,
          skipFts: true,
        });
      const second = await adapter.withLbugDb(
        file,
        async () => {
          await fs.writeFile(meta, JSON.stringify(dirty));
          return adapter.getDatabase();
        },
        { readOnly: true, skipFts: true },
      );
      await fs.writeFile(file, 'new second graph');
      await fs.writeFile(meta, '{}');
      if (failure === 'open') native.open.mockRejectedValueOnce(new Error('reopen failed'));
      else {
        const failed = await open();
        failed.conn.query.mockRejectedValueOnce(new Error('probe failed'));
        native.open.mockResolvedValueOnce(failed);
      }
      await expect(readOther()).rejects.toThrow(/failed/);
      await fs.writeFile(meta, JSON.stringify(dirty));
      expect(await readOther()).toBe(second);
      expect(await database()).toBe(original);
      await fs.writeFile(meta, '{}');
      expect(await readOther()).not.toBe(second);
      let visits = 0;
      await adapter.withLbugDb(
        file,
        async () => {
          visits++;
          if (visits === 1) throw new Error('Could not set lock on file');
        },
        { readOnly: true, skipFts: true },
      );
      expect(visits).toBe(2);
      expect(await database()).toBe(original);
    },
  );

  it.each(['open', 'probe'])(
    'never attempts writable recovery on a cold unlocked %s failure',
    async (failure) => {
      const directory = path.join(root, 'not-yet-present');
      dbPath = path.join(directory, 'lbug');
      let writer: Awaited<ReturnType<typeof acquireWriter>> | undefined;
      native.open.mockImplementationOnce(async () => {
        await fs.mkdir(directory);
        await fs.writeFile(dbPath, 'intermediate graph');
        writer = await acquireAnalysisSlotLock(directory, { sweep: false, timeoutMs: 100 });
        if (failure === 'open')
          throw new Error('Cannot open database in read-only mode while checkpoint is in progress');
        const handle = await open();
        handle.conn.query.mockRejectedValueOnce(
          new Error(
            "Runtime exception: Couldn't replay shadow pages under read-only mode. Please re-open the database with read-write mode to replay shadow pages.",
          ),
        );
        return handle;
      });
      try {
        const operation = vi.fn(noop);
        await expect(read(operation)).rejects.toThrow();
        expect(operation).not.toHaveBeenCalled();
        expect(native.open).toHaveBeenCalledTimes(1);
        expect(native.open).toHaveBeenCalledWith(
          expect.anything(),
          dbPath,
          expect.objectContaining({ readOnly: true }),
        );
      } finally {
        writer?.release();
      }
    },
  );

  it.each(['interrupts', 'stays healthy', 'is displaced'])(
    'retains an interrupted reader when the next repository %s after its first request',
    async (transition) => {
      const first = await database();
      const dirty = { incrementalInProgress: { startedAt: 1, writePlan: 'in-place' } };
      await writeMeta(dirty);
      const other = path.join(root, 'other');
      const file = path.join(other, 'lbug');
      await fs.mkdir(other);
      await fs.writeFile(file, 'second index');
      const visit = (target: string) =>
        adapter.withLbugDb(target, async () => adapter.getDatabase(), {
          readOnly: true,
          skipFts: true,
        });
      const second = await visit(file);
      expect(second).not.toBe(first);
      if (transition === 'interrupts') {
        await fs.writeFile(path.join(other, 'gitnexus.json'), JSON.stringify(dirty));
        await fs.writeFile(file, 'partial second index');
      }
      if (transition === 'is displaced') {
        const third = path.join(root, 'third', 'lbug');
        await fs.mkdir(path.dirname(third));
        await fs.writeFile(third, 'third index');
        const handle = await native.open.mock.results[1].value;
        native.open.mockImplementationOnce(async () => {
          expect(handle.conn.close).not.toHaveBeenCalled();
          expect(handle.db.close).not.toHaveBeenCalled();
          return open();
        });
        await adapter.withLbugDb(
          third,
          async () => {
            expect(handle.conn.close).toHaveBeenCalledTimes(1);
            expect(handle.db.close).toHaveBeenCalledTimes(1);
            expect(adapter.getDatabase()).not.toBe(first);
          },
          { readOnly: true, skipFts: true },
        );
      } else {
        expect(await visit(file)).toBe(second);
        expect(native.open).toHaveBeenCalledTimes(2);
      }
      expect(await database()).toBe(first);
      await adapter.closeLbug();
      for (const result of native.open.mock.results) {
        const handle = await result.value;
        expect(handle.conn.close).toHaveBeenCalledTimes(1);
        expect(handle.db.close).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each(['missing', 'disappears'])(
    'fails closed if a committed generation is unavailable (%s)',
    async (failure) => {
      await publishGeneration('a'.repeat(32));
      const original = await database();
      const first = await native.open.mock.results[0].value;
      await publishGeneration('b'.repeat(32));
      if (failure === 'missing') await fs.unlink(dbPath);
      else
        native.open.mockImplementationOnce(async () => {
          await fs.unlink(dbPath);
          throw new Error('committed generation disappeared');
        });
      const operation = vi.fn(noop);
      await expect(read(operation)).rejects.toThrow(/generation|unavailable/i);
      expect(operation).not.toHaveBeenCalled();
      expect(first.conn.close).not.toHaveBeenCalled();
      expect(first.db.close).not.toHaveBeenCalled();
      await publishGeneration('b'.repeat(32));
      expect(await database()).not.toBe(original);
      expect(first.conn.close).toHaveBeenCalledTimes(1);
      expect(first.db.close).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['standalone', 'unpublished', 'unrelated source'])(
    'never substitutes a different database after a failed %s open in the same directory',
    async (kind) => {
      if (kind === 'unrelated source') {
        dbPath = path.join(root, 'standalone');
        await fs.writeFile(dbPath, 'standalone');
      }
      await database();
      if (kind === 'unrelated source') await publishGeneration('b'.repeat(32));
      else {
        dbPath = path.join(
          root,
          kind === 'standalone' ? 'sibling' : 'lbug.generation.' + 'a'.repeat(32),
        );
        await fs.writeFile(dbPath, 'sibling');
      }
      native.open.mockRejectedValueOnce(new Error('open failed'));
      const operation = vi.fn(noop);
      await expect(read(operation)).rejects.toThrow('open failed');
      expect(operation).not.toHaveBeenCalled();
    },
  );

  it.each(['rewrite', 'unlink'])(
    'rechecks a private generation when the next writer starts during its probe (%s)',
    async (mutation) => {
      await publishGeneration('a'.repeat(32));
      const original = await database();
      await publishGeneration('b'.repeat(32));
      const writer = await acquireWriter();
      try {
        native.open.mockImplementationOnce(async () => {
          await writeMeta({
            graphPath: path.basename(dbPath),
            incrementalInProgress: { startedAt: 2, writePlan: 'in-place' },
          });
          if (mutation === 'unlink') await fs.unlink(dbPath);
          else await fs.writeFile(dbPath, 'unfinished next graph');
          return open();
        });
        expect(await database()).toBe(original);
        expect(native.open).toHaveBeenCalledTimes(2);
        const rejected = await native.open.mock.results[1].value;
        expect(rejected.conn.close).toHaveBeenCalledTimes(1);
        expect(rejected.db.close).toHaveBeenCalledTimes(1);
      } finally {
        writer.release();
      }
      expect(await database()).toBe(original);
      await publishGeneration('c'.repeat(32));
      expect(await database()).not.toBe(original);
      expect(native.open).toHaveBeenCalledTimes(3);
      const next = await acquireWriter();
      next.release();
    },
  );

  it.each([
    ['new generation', 'available'],
    ['new generation', 'missing'],
    ['cold', 'available'],
    ['cold', 'missing'],
    ['same path', 'available'],
    ['same path', 'missing'],
  ])(
    'rechecks a %s request under the slot lock when the next generation is %s',
    async (mode, state) => {
      await publishGeneration('a'.repeat(32));
      const original = mode === 'cold' ? undefined : await database();
      if (mode === 'new generation') await publishGeneration('b'.repeat(32));
      else {
        await writeMeta({
          graphPath: path.basename(dbPath),
          incrementalInProgress: { startedAt: 1, writePlan: 'in-place' },
        });
        await fs.writeFile(dbPath, 'readable but incomplete index');
      }
      const second = dbPath;
      const locks = await import('../../src/storage/index-lock.js');
      const acquire = locks.acquireIndexLock;
      const shim = vi
        .spyOn(locks, 'acquireIndexLock')
        .mockImplementationOnce(async (directory, options) => {
          const writer = await acquire(directory, { sweep: false, timeoutMs: 50 });
          try {
            await publishGeneration('c'.repeat(32));
            if (state === 'missing') await fs.unlink(dbPath);
          } finally {
            writer.release();
          }
          return acquire(directory, options);
        });
      try {
        const operation = vi.fn(async () => adapter.getDatabase());
        if (state === 'missing') {
          await expect(read(operation)).rejects.toThrow(/generation|unavailable/i);
          expect(operation).not.toHaveBeenCalled();
          await publishGeneration('c'.repeat(32));
        }
        const latest = await read(operation);
        expect(await fs.readFile(second, 'utf8')).toBe(
          mode === 'new generation' ? 'b'.repeat(32) : 'readable but incomplete index',
        );
        expect(latest).not.toBe(original);
        expect(await database()).toBe(latest);
        expect(native.open).toHaveBeenCalledTimes(original ? 2 : 1);
        expect(native.open).toHaveBeenLastCalledWith(
          expect.anything(),
          dbPath,
          expect.objectContaining({ readOnly: true }),
        );
        expect(operation).toHaveBeenCalledTimes(1);
      } finally {
        shim.mockRestore();
      }
    },
  );

  it('retains an old repository that starts updating during the destination open', async () => {
    const first = await database();
    const next = path.join(root, 'other', 'lbug');
    await fs.mkdir(path.dirname(next));
    await fs.writeFile(next, 'healthy second');
    native.open.mockImplementationOnce(async () => {
      const writer = await acquireWriter();
      try {
        await writeMeta({ incrementalInProgress: { startedAt: 1, writePlan: 'in-place' } });
        await fs.writeFile(dbPath, 'half written first');
      } finally {
        writer.release();
      }
      return open();
    });
    const other = () =>
      adapter.withLbugDb(next, async () => adapter.getDatabase(), {
        readOnly: true,
        skipFts: true,
      });
    const second = await other();
    expect(second).not.toBe(first);
    expect(await database()).toBe(first);
    expect(await other()).toBe(second);
    expect(native.open).toHaveBeenCalledTimes(2);
  });

  it.each(['open', 'probe'])(
    'rolls back a third repository %s failure without losing either interrupted reader',
    async (failure) => {
      const first = await database();
      const dirty = { incrementalInProgress: { startedAt: 1, writePlan: 'in-place' } };
      await writeMeta(dirty);
      const other = path.join(root, 'other', 'lbug');
      const third = path.join(root, 'third', 'lbug');
      for (const file of [other, third]) {
        await fs.mkdir(path.dirname(file));
        await fs.writeFile(file, 'healthy index');
      }
      const visit = (target: string) =>
        adapter.withLbugDb(target, async () => adapter.getDatabase(), {
          readOnly: true,
          skipFts: true,
        });
      const second = await visit(other);
      await fs.writeFile(path.join(root, 'other', 'gitnexus.json'), JSON.stringify(dirty));
      if (failure === 'open') native.open.mockRejectedValueOnce(new Error('third failed'));
      else {
        const failed = await open();
        failed.conn.query.mockRejectedValueOnce(new Error('third failed'));
        native.open.mockResolvedValueOnce(failed);
      }
      await expect(visit(third)).rejects.toThrow('third failed');
      expect(await visit(other)).toBe(second);
      expect(await database()).toBe(first);
      expect(native.open).toHaveBeenCalledTimes(3);
    },
  );

  it('releases the destination slot before evicting a clean reader under its own slot', async () => {
    await database();
    const first = await native.open.mock.results[0].value;
    const next = path.join(root, 'next', 'lbug');
    await fs.mkdir(path.dirname(next));
    await fs.writeFile(next, 'next');
    let blocked: unknown;
    let destinationFree = false;
    first.conn.close.mockImplementationOnce(async () => {
      const target = await acquireAnalysisSlotLock(path.dirname(next), {
        sweep: false,
        timeoutMs: 20,
      });
      target.release();
      destinationFree = true;
      try {
        const writer = await acquireWriter();
        writer.release();
      } catch (error) {
        blocked = error;
      }
    });
    await adapter.withLbugDb(
      next,
      async () => {
        expect(destinationFree).toBe(true);
        expect(blocked).toBeInstanceOf(IndexLockTimeoutError);
        const writer = await acquireWriter();
        writer.release();
      },
      { readOnly: true, skipFts: true },
    );
    expect(first.conn.close).toHaveBeenCalledTimes(1);
  });

  it('bounds native handles through repeated interruptions, query cancellation, and a writable switch', async () => {
    const dirty = { incrementalInProgress: { startedAt: 1, writePlan: 'in-place' } };
    let live = 0;
    let peak = 0;
    native.open.mockImplementation(async () => {
      const handle = await open();
      peak = Math.max(peak, ++live);
      handle.db.close.mockImplementation(async () => {
        live--;
      });
      return handle;
    });
    for (let i = 0; i < 5; i++) {
      const directory = path.join(root, 'repo-' + i);
      await fs.mkdir(directory);
      const file = path.join(directory, 'lbug');
      await fs.writeFile(file, 'healthy');
      const run = adapter.withLbugDb(
        file,
        async () => {
          // Two interrupted graphs can be protected while a third query runs.
          expect(live).toBe(Math.min(i + 1, 3));
          await fs.writeFile(path.join(directory, 'gitnexus.json'), JSON.stringify(dirty));
          if (i === 2) throw new DOMException('Cancelled', 'AbortError');
        },
        { readOnly: true, skipFts: true },
      );
      if (i === 2) await expect(run).rejects.toMatchObject({ name: 'AbortError' });
      else await run;
      expect(live).toBe(Math.min(i + 1, 2));
    }
    expect(peak).toBe(3);
    // Eviction leaves the oldest dirty repository unavailable until recovery.
    const operation = vi.fn(async () => adapter.getDatabase());
    await expect(
      adapter.withLbugDb(path.join(root, 'repo-0', 'lbug'), operation, {
        readOnly: true,
        skipFts: true,
      }),
    ).rejects.toThrow(/interrupted/);
    expect(operation).not.toHaveBeenCalled();
    expect(live).toBe(2);
    await adapter.withLbugDb(
      dbPath,
      async () => {
        expect(live).toBe(1);
      },
      { skipFts: true },
    );
    expect(native.open.mock.calls.at(-1)?.[2]?.readOnly).not.toBe(true);
    await adapter.closeLbug();
    expect(live).toBe(0);
    for (const result of native.open.mock.results) {
      const handle = await result.value;
      expect(handle.conn.close).toHaveBeenCalledTimes(1);
      expect(handle.db.close).toHaveBeenCalledTimes(1);
    }
  });

  it.each(['standalone', 'registered', 'removed', 'no primary', 'foreign'])(
    'checks a path superseded before the first unlocked sample (%s)',
    async (mode) => {
      await publishGeneration('a'.repeat(32));
      const requested = dbPath;
      const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
      await fs.writeFile(dbPath, 'unpublished mutation');
      const slot = await acquireWriter();
      slot.release();
      const locks = await import('../../src/storage/index-lock.js');
      const identities = await import('../../src/core/lbug/db-identity.js');
      const original = identities.statDbIdentity;
      const stat = vi.spyOn(identities, 'statDbIdentity');
      const acquire = vi.spyOn(locks, 'acquireIndexLock').mockImplementationOnce(async () => {
        stat.mockImplementationOnce(async (file) => {
          await publishGeneration('b'.repeat(32));
          if (mode === 'removed') await fs.unlink(requested);
          if (mode === 'no primary') {
            await fs.writeFile(
              path.join(root, 'meta.json'),
              JSON.stringify({
                graphPath: path.basename(requested),
                indexedAt: new Date().toISOString(),
              }),
            );
            await fs.unlink(path.join(root, 'gitnexus.json'));
          }
          if (mode === 'foreign')
            await writeMeta({
              graphPath: path.basename(dbPath),
              indexedAt: new Date().toISOString(),
              repoPath: path.join(root, 'sibling'),
            });
          return original(file);
        });
        return { ...slot, lockFree: true };
      });
      try {
        const operation = vi.fn(noop);
        if (mode === 'standalone') {
          await expect(read(operation)).rejects.toThrow(/incomplete|changed|generation/i);
          expect(operation).not.toHaveBeenCalled();
          expect(adapter.getDatabase()).toBeNull();
          await read(operation);
        } else {
          const result = adapter.withLbugDb(
            requested,
            operation,
            { readOnly: true, skipFts: true },
            owner,
          );
          if (mode === 'no primary' || mode === 'foreign') {
            await expect(result).rejects.toThrow();
            expect(operation).not.toHaveBeenCalled();
            expect(native.open).not.toHaveBeenCalled();
            return;
          }
          await result;
        }
        expect(operation).toHaveBeenCalledTimes(1);
        expect(native.open).toHaveBeenCalledTimes(1);
        expect(native.open).toHaveBeenLastCalledWith(
          expect.anything(),
          dbPath,
          expect.objectContaining({ readOnly: true }),
        );
      } finally {
        stat.mockRestore();
        acquire.mockRestore();
      }
    },
  );

  it('retains the verified reader when an in-place rebuild removes its private file', async () => {
    await publishGeneration('a'.repeat(32));
    const original = await database();
    await writeMeta({
      graphPath: path.basename(dbPath),
      incrementalInProgress: { startedAt: 1, writePlan: 'in-place' },
    });
    await fs.unlink(dbPath);
    expect(await database()).toBe(original);
    expect(native.open).toHaveBeenCalledTimes(1);
    await publishGeneration('b'.repeat(32));
    expect(await database()).not.toBe(original);
  });

  it('retains the verified reader when a failed refresh is followed by a busy query', async () => {
    await writeMeta({ indexedAt: new Date(1).toISOString() });
    const original = await database();
    await fs.writeFile(dbPath, 'new publication');
    await writeMeta({ indexedAt: new Date(2).toISOString() });
    native.open.mockRejectedValueOnce(new Error('reopen failed'));
    const operation = vi
      .fn(async () => adapter.getDatabase())
      .mockRejectedValueOnce(new Error('Could not set lock on file'));
    await expect(read(operation)).rejects.toThrow('reopen failed');
    expect(operation).not.toHaveBeenCalled();
    await writeMeta({ incrementalInProgress: { startedAt: 3 } });
    expect(await read(operation)).toBe(original);
    expect(operation).toHaveBeenCalledTimes(2);
    await writeMeta({ indexedAt: new Date(2).toISOString() });
    expect(await database()).not.toBe(original);
  });

  it('keeps only the latest reader when a delayed request skips a publication', async () => {
    await publishGeneration('a'.repeat(32));
    const original = await database();
    await publishGeneration('b'.repeat(32));
    const pending = dbPath;
    await publishGeneration('c'.repeat(32));
    const current = await adapter.withLbugDb(pending, async () => adapter.getDatabase(), {
      readOnly: true,
      skipFts: true,
    });
    expect(current).not.toBe(original);
    expect(native.open).toHaveBeenLastCalledWith(
      expect.anything(),
      dbPath,
      expect.objectContaining({ readOnly: true }),
    );
    await writeMeta({
      graphPath: path.basename(dbPath),
      incrementalInProgress: { startedAt: 1, writePlan: 'in-place' },
    });
    for (let i = 0; i < 3; i++) expect(await database()).toBe(current);
    expect(native.open).toHaveBeenCalledTimes(2);
    const first = await native.open.mock.results[0].value;
    expect(first.conn.close).toHaveBeenCalledTimes(1);
    expect(first.db.close).toHaveBeenCalledTimes(1);
  });

  it('keeps an interrupted reader while two other slots publish clean successors', async () => {
    const original = await database();
    await writeMeta({ incrementalInProgress: { startedAt: 1, writePlan: 'in-place' } });
    const other = path.join(root, 'other');
    const third = path.join(root, 'third');
    await fs.mkdir(other);
    await fs.mkdir(third);
    const options = { readOnly: true, skipFts: true };
    await adapter.withLbugDb(await publishIn(other, 'a'.repeat(32)), noop, options);
    await publishIn(other, 'b'.repeat(32));
    await adapter.withLbugDb(
      await publishIn(third, 'a'.repeat(32)),
      async () => publishIn(third, 'b'.repeat(32)),
      options,
    );
    expect(await database()).toBe(original);
    expect(native.open).toHaveBeenCalledTimes(3);
  });

  it('rechecks an interrupted slot that recovers during a third repository read', async () => {
    const dirty = { incrementalInProgress: { startedAt: 1, writePlan: 'in-place' } };
    const first = await database();
    await writeMeta(dirty);
    const other = path.join(root, 'other');
    const third = path.join(root, 'third');
    await fs.mkdir(other);
    await fs.mkdir(third);
    const options = { readOnly: true, skipFts: true };
    const second = await publishIn(other, 'a'.repeat(32));
    const current = await publishIn(third, 'b'.repeat(32));
    const interrupt = (file: string) =>
      writeFileAtomic(
        path.join(path.dirname(file), 'gitnexus.json'),
        JSON.stringify({ ...dirty, graphPath: path.basename(file) }),
      );
    await adapter.withLbugDb(second, noop, options);
    await interrupt(second);
    const latest = await adapter.withLbugDb(
      current,
      async () => {
        await publishIn(other, 'c'.repeat(32));
        await interrupt(current);
        return adapter.getDatabase();
      },
      options,
    );
    expect(await database()).toBe(first);
    expect(await adapter.withLbugDb(current, async () => adapter.getDatabase(), options)).toBe(
      latest,
    );
    expect(native.open).toHaveBeenCalledTimes(3);
    const recovered = await native.open.mock.results[1].value;
    expect(recovered.conn.close).toHaveBeenCalledTimes(1);
    expect(recovered.db.close).toHaveBeenCalledTimes(1);
  });

  it.each(['captured', 'resolved'])(
    'retains a private reader through unreadable metadata (%s path)',
    async (mode) => {
      await publishGeneration('a'.repeat(32));
      const known = await database();
      await writeFileAtomic(path.join(root, 'gitnexus.json'), '{');
      if (mode === 'resolved') {
        const { resolveGraphPath } = await import('../../src/storage/shared-store.js');
        dbPath = resolveGraphPath(root);
      }
      expect(await database()).toBe(known);
      expect(native.open).toHaveBeenCalledTimes(1);
      await publishGeneration('b'.repeat(32));
      expect(await database()).not.toBe(known);
    },
  );

  it('preserves interrupted readers through unrelated and failed analysis evictions', async () => {
    const known = await database();
    await writeMeta({ incrementalInProgress: { startedAt: 1, writePlan: 'in-place' } });
    const other = path.join(root, 'other', 'lbug');
    await fs.mkdir(path.dirname(other));
    await fs.writeFile(other, 'healthy');
    await adapter.withLbugDb(other, noop, { readOnly: true, skipFts: true });
    await adapter.closeReaderAfterAnalysis();
    const retired = await native.open.mock.results[1].value;
    expect(retired.conn.close).toHaveBeenCalledTimes(1);
    expect(retired.db.close).toHaveBeenCalledTimes(1);
    expect(await database()).toBe(known);
    await adapter.closeReaderAfterAnalysis();
    expect(await database()).toBe(known);
    expect(native.open).toHaveBeenCalledTimes(2);
  });

  it.each([{ incrementalInProgress: { startedAt: 1 } }, { graphWriteCollapsed: true }])(
    'keeps a standalone sibling independent of graph markers (%j)',
    async (marker) => {
      await writeMeta(marker);
      dbPath = path.join(root, 'sibling');
      await fs.writeFile(dbPath, 'independent database');
      await database();
      expect(native.open).toHaveBeenCalledTimes(1);
    },
  );

  it('releases only the borrowed clean reader when its staged writer takes the slot', async () => {
    const options = { readOnly: true, skipFts: true };
    const dirty = { incrementalInProgress: { startedAt: 1, writePlan: 'in-place' } };
    const first = await database();
    await writeMeta(dirty);
    const other = path.join(root, 'other');
    const third = path.join(root, 'third');
    await fs.mkdir(other);
    await fs.mkdir(third);
    const second = await publishIn(other, 'a'.repeat(32));
    const current = await publishIn(third, 'b'.repeat(32));
    const visit = () => adapter.withLbugDb(second, async () => adapter.getDatabase(), options);
    const previous = await visit();
    await writeFileAtomic(
      path.join(other, 'gitnexus.json'),
      JSON.stringify({ ...dirty, graphPath: path.basename(second) }),
    );
    let writer: Awaited<ReturnType<typeof acquireWriter>> | undefined;
    try {
      await adapter.withLbugDb(
        current,
        async () => {
          writer = await acquireAnalysisSlotLock(third, { sweep: false, timeoutMs: 100 });
        },
        options,
      );
    } finally {
      writer?.release();
    }
    expect(await database()).toBe(first);
    expect(await visit()).toBe(previous);
    expect(native.open).toHaveBeenCalledTimes(3);
    const borrowed = await native.open.mock.results[2].value;
    expect(borrowed.conn.close).toHaveBeenCalledTimes(1);
    expect(borrowed.db.close).toHaveBeenCalledTimes(1);
  });

  it('preserves a held Windows generation through coordinated publication', async () => {
    const { prepareAnalysisPublication, publishPreparedAnalysis } =
      await import('../../src/core/analysis-publication.js');
    const { saveMeta } = await import('../../src/storage/repo-manager.js');
    const { resolveGraphPath } = await import('../../src/storage/shared-store.js');
    const id = 'a'.repeat(32);
    const old = await publishIn(root, id);
    await fs.unlink(dbPath);
    const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
    const metadata = {
      repoPath: owner.path,
      storagePath: root,
      indexedAt: new Date(2).toISOString(),
      lastCommit: 'abcdef0',
      runnerIdentity: {
        schemaVersion: 4,
      } as import('../../src/storage/repo-meta.js').RepoMeta['runnerIdentity'],
    };
    await saveMeta(root, {
      ...metadata,
      graphPath: path.basename(old),
      graphGeneration: { version: 1, id, coveredContent: 'a'.repeat(64) },
    });
    const visit = () =>
      adapter.withLbugDb(
        old,
        async () => adapter.getDatabase(),
        { readOnly: true, skipFts: true },
        owner,
      );
    const held = await fs.open(old, 'r');
    const platform = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      const reader = await visit();
      const stage = old + '.staging.' + randomUUID();
      await fs.writeFile(stage, 'replacement');
      const prepared = await prepareAnalysisPublication(root, stage, metadata, 'b'.repeat(64));
      expect(await visit()).toBe(reader);
      await publishPreparedAnalysis(root, {
        verify: async (file) => {
          expect(await fs.readFile(file, 'utf8')).toBe('replacement');
        },
        saveMetadata: (meta) => saveMeta(root, meta),
      });
      expect(resolveGraphPath(root)).toBe(path.join(root, prepared.graphFile));
      expect(await held.readFile('utf8')).toBe(id);
      expect(await fs.readFile(old, 'utf8')).toBe(id);
      expect((await native.open.mock.results[0].value).db.close).not.toHaveBeenCalled();
      expect(await visit()).not.toBe(reader);
      expect(native.open.mock.calls.at(-1)?.[1]).toBe(path.join(root, prepared.graphFile));
    } finally {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      await held.close();
    }
  });

  it.each(['full-rebuild', 'fts', 'changed'])(
    'tracks the Windows immutable shared graph during a no-copy rebuild (%s)',
    async (phase) => {
      vi.stubEnv('GITNEXUS_HOME', root);
      const platform = process.platform;
      try {
        const store = path.join(root, 'stores', 'sample');
        const slot = path.join(store, 'checkouts', 'main');
        const shared = path.join(store, 'commits', 'abcdef0-12345678', 'lbug');
        await fs.mkdir(slot, { recursive: true });
        await fs.mkdir(path.dirname(shared), { recursive: true });
        await fs.writeFile(shared, 'prior publication');
        const { capturePrivateGraph } = await import('../../src/core/lbug/db-identity.js');
        const owner = { name: 'main', path: path.join(root, 'checkout'), storagePath: slot };
        const swap = { version: 1, id: randomUUID(), inputs: await capturePrivateGraph(shared) };
        await writeFileAtomic(
          path.join(slot, 'gitnexus.json'),
          JSON.stringify({
            repoPath: owner.path,
            storagePath: slot,
            indexedAt: new Date(1).toISOString(),
            graphPath: shared,
            incrementalInProgress: {
              startedAt: 2,
              phase: phase === 'fts' ? 'fts' : 'full-rebuild',
              toWriteCount: 0,
              writePlan: 'in-place',
              stagedSwap: swap,
              ...(phase === 'fts' && { checkpointSucceeded: true }),
            },
          }),
        );
        const local = path.join(slot, 'lbug');
        if (phase === 'fts') await fs.writeFile(local, 'unpublished replacement');
        if (phase === 'changed') await writeFileAtomic(shared, 'unverified');
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        const pending = await adapter.retainedSwapForRecovery(local, owner.path);
        expect(pending).toEqual(phase === 'changed' ? undefined : swap);
        const query = vi.fn(noop);
        const result = adapter.withLbugDb(local, query, { readOnly: true, skipFts: true }, owner);
        if (phase === 'changed') {
          await expect(result).rejects.toThrow();
          expect(query).not.toHaveBeenCalled();
          expect(native.open).not.toHaveBeenCalled();
        } else {
          await result;
          expect(native.open.mock.calls.map(([, file]) => file)).toEqual([shared]);
          expect(query).toHaveBeenCalledTimes(1);
        }
      } finally {
        Object.defineProperty(process, 'platform', { value: platform, configurable: true });
        vi.unstubAllEnvs();
      }
    },
  );

  it.each(['cold', 'warm'])(
    'revalidates the same commit across a Windows immutable phase change (%s)',
    async (mode) => {
      vi.stubEnv('GITNEXUS_HOME', root);
      const platform = process.platform;
      const { capturePrivateGraph } = await import('../../src/core/lbug/db-identity.js');
      const store = path.join(root, 'stores', 'sample');
      const slot = path.join(store, 'checkouts', 'main');
      const shared = path.join(store, 'commits', 'abcdef0-12345678', 'lbug');
      const local = path.join(slot, 'lbug');
      const owner = { name: 'main', path: path.join(root, 'checkout'), storagePath: slot };
      const operation = vi.fn(async () => adapter.getDatabase());
      const visit = () =>
        adapter.withLbugDb(local, operation, { readOnly: true, skipFts: true }, owner);
      const record = (version: number, fields: object = {}) =>
        writeFileAtomic(
          path.join(slot, 'gitnexus.json'),
          JSON.stringify({
            repoPath: owner.path,
            storagePath: slot,
            indexedAt: new Date(version).toISOString(),
            ...fields,
          }),
        );
      let writer: Awaited<ReturnType<typeof acquireWriter>> | undefined;
      try {
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        await fs.mkdir(slot, { recursive: true });
        await fs.mkdir(path.dirname(shared), { recursive: true });
        if (mode === 'warm') {
          await fs.writeFile(local, 'A');
          await record(1);
          await visit();
          operation.mockClear();
          native.open.mockClear();
        }
        await fs.writeFile(shared, 'B');
        const swap = { version: 1, id: randomUUID(), inputs: await capturePrivateGraph(shared) };
        const mark = (phase: 'full-rebuild' | 'fts') =>
          record(2, {
            graphPath: shared,
            incrementalInProgress: {
              startedAt: 3,
              phase,
              toWriteCount: 0,
              writePlan: 'in-place',
              stagedSwap: swap,
              ...(phase === 'fts' && { checkpointSucceeded: true }),
            },
          });
        writer = await acquireAnalysisSlotLock(slot, { sweep: false, timeoutMs: 100 });
        await mark('full-rebuild');
        const immutable = await open();
        const completed = await open();
        native.open.mockImplementation(async (_, file) => {
          if (file === local) return completed;
          if (native.open.mock.calls.length === 1) {
            await fs.writeFile(local, 'C');
            await mark('fts');
          } else await record(3);
          return immutable;
        });
        expect(await visit()).toBe(immutable.db);
        expect(operation).toHaveBeenCalledTimes(1);
        expect(native.open.mock.calls.map(([, file]) => file)).toEqual([shared]);
        await record(3);
        expect(await visit()).toBe(completed.db);
        expect(operation).toHaveBeenCalledTimes(2);
        expect(native.open.mock.calls.map(([, file]) => file)).toEqual([shared, local]);
      } finally {
        writer?.release();
        Object.defineProperty(process, 'platform', { value: platform, configurable: true });
        vi.unstubAllEnvs();
      }
    },
  );

  it.each(['cold', 'warm'])(
    'follows two retired predecessors before sampling their identities (%s)',
    async (mode) => {
      vi.stubEnv('GITNEXUS_HOME', root);
      const store = path.join(root, 'stores', 'sample');
      const slot = path.join(store, 'checkouts', 'main');
      const local = path.join(slot, 'lbug');
      const shared = path.join(store, 'commits', 'abcdef0-12345678', 'lbug');
      const owner = { name: 'main', path: path.join(root, 'checkout'), storagePath: slot };
      const identities = await import('../../src/core/lbug/db-identity.js');
      const { saveMeta } = await import('../../src/storage/repo-manager.js');
      const receipt = (time: number) => ({
        repoPath: owner.path,
        storagePath: slot,
        lastCommit: 'abcdef0',
        indexedAt: new Date(time).toISOString(),
      });
      const start = async (time: number) => {
        const id = randomUUID();
        const retained = local + '.staging.' + id + '.previous';
        const inputs = 'retained:' + (await identities.copyPrivateGraph(local, retained));
        await saveMeta(slot, {
          ...receipt(time),
          incrementalInProgress: {
            startedAt: time + 1,
            writePlan: 'in-place',
            phase: 'pre-write',
            toWriteCount: 1,
            stagedSwap: { version: 1, id, inputs },
          },
        });
        await fs.writeFile(local, 'partial');
        return retained;
      };
      const query = vi.fn(async () => adapter.getDatabase());
      const visit = () =>
        adapter.withLbugDb(local, query, { readOnly: true, skipFts: true }, owner);
      const acquire = () => acquireAnalysisSlotLock(slot, { sweep: false, timeoutMs: 100 });
      const stat = identities.statDbIdentity;
      const sample = vi.spyOn(identities, 'statDbIdentity');
      let writer: Awaited<ReturnType<typeof acquire>> | undefined;
      try {
        await fs.mkdir(slot, { recursive: true });
        await fs.mkdir(path.dirname(shared), { recursive: true });
        if (mode === 'warm') {
          await fs.writeFile(local, 'old');
          await saveMeta(slot, receipt(1));
          await visit();
          query.mockClear();
          native.open.mockClear();
        }
        await writeFileAtomic(local, 'A');
        await saveMeta(slot, receipt(2));
        writer = await acquire();
        const first = await start(2);
        let second: string | undefined;
        sample.mockImplementation(async (file) => {
          // Each predecessor passed verification. The writer finishes and
          // reclaims it just before the reader can sample its identity.
          if (file === first) {
            await fs.writeFile(local, 'B');
            await saveMeta(slot, receipt(4));
            await fs.unlink(first);
            writer?.release();
            writer = await acquire();
            second = await start(4);
          } else if (file === second) {
            await fs.writeFile(local, 'C');
            await saveMeta(slot, receipt(6));
            await fs.unlink(file);
            await fs.copyFile(local, shared);
            await saveMeta(slot, { ...receipt(6), graphPath: shared });
            await fs.unlink(local);
          }
          return stat(file);
        });
        const latest = await open();
        native.open.mockResolvedValueOnce(latest);
        expect(await visit()).toBe(latest.db);
        expect(query).toHaveBeenCalledOnce();
        expect(native.open.mock.calls.map(([, file]) => file)).toEqual([shared]);
        expect(await fs.readFile(shared, 'utf8')).toBe('C');
        expect((await fs.readdir(slot)).filter((file) => file.endsWith('.previous'))).toEqual([]);
      } finally {
        sample.mockRestore();
        native.open.mockReset();
        writer?.release();
        vi.unstubAllEnvs();
      }
    },
  );

  it.each(['cold', 'warm', 'cold selection', 'warm selection'])(
    'follows a shared commit through a private copy and its retained graph (%s)',
    async (mode) => {
      vi.stubEnv('GITNEXUS_HOME', root);
      try {
        const { ensurePrivateSharedGraph } = await import('../../src/core/shared-store-analyze.js');
        const { copyPrivateGraph } = await import('../../src/core/lbug/db-identity.js');
        const { saveMeta } = await import('../../src/storage/repo-manager.js');
        const store = path.join(root, 'stores', 'sample');
        const slot = path.join(store, 'checkouts', 'main');
        const local = path.join(slot, 'lbug');
        const shared = path.join(store, 'commits', 'abcdef0-12345678', 'lbug');
        const owner = { name: 'main', path: path.join(root, 'checkout'), storagePath: slot };
        const meta = {
          repoPath: owner.path,
          storagePath: slot,
          lastCommit: 'abcdef0',
          indexedAt: new Date(2).toISOString(),
        };
        const query = vi.fn(async () => adapter.getDatabase());
        const visit = () =>
          adapter.withLbugDb(local, query, { readOnly: true, skipFts: true }, owner);
        await fs.mkdir(slot, { recursive: true });
        await fs.mkdir(path.dirname(shared), { recursive: true });
        if (mode.startsWith('warm')) {
          await fs.writeFile(local, 'A');
          await saveMeta(slot, { ...meta, indexedAt: new Date(1).toISOString() });
          await visit();
          query.mockClear();
          native.open.mockClear();
          await fs.unlink(local);
        }
        await fs.writeFile(shared, 'B');
        await saveMeta(slot, { ...meta, graphPath: shared });
        const writer = await acquireAnalysisSlotLock(slot, { sweep: false, timeoutMs: 100 });
        const id = randomUUID();
        const retained = local + '.staging.' + id + '.previous';
        const identities = await import('../../src/core/lbug/db-identity.js');
        const stat = identities.statDbIdentity;
        const sample = mode.endsWith('selection')
          ? vi.spyOn(identities, 'statDbIdentity')
          : undefined;
        try {
          const detach = async () => {
            expect(await ensurePrivateSharedGraph(slot, () => {})).toBe(true);
          };
          const start = async () => {
            const inputs = 'retained:' + (await copyPrivateGraph(local, retained));
            await saveMeta(slot, {
              ...meta,
              incrementalInProgress: {
                startedAt: 3,
                phase: 'pre-write',
                writePlan: 'in-place',
                toWriteCount: 1,
                stagedSwap: { version: 1, id, inputs },
              },
            });
            await fs.writeFile(local, 'partial C');
          };
          if (sample) {
            // The whole detachment can finish between the shared identity
            // sample and the first receipt read. Complete C during B's probe.
            sample.mockImplementation(async (file) => {
              const identity = await stat(file);
              if (file === path.join(slot, 'gitnexus.json')) {
                sample.mockRestore();
                await detach();
                await start();
              }
              return identity;
            });
            native.open.mockImplementationOnce(async () => {
              await fs.writeFile(local, 'C');
              await saveMeta(slot, { ...meta, indexedAt: new Date(4).toISOString() });
              return open();
            });
          } else {
            native.open.mockImplementationOnce(async () => {
              await detach();
              return open();
            });
            native.open.mockImplementationOnce(async () => {
              await start();
              return open();
            });
          }
          const complete = await open();
          native.open.mockResolvedValueOnce(complete);
          expect(await visit()).toBe(complete.db);
          expect(query).toHaveBeenCalledTimes(1);
          expect(native.open.mock.calls.map(([, file]) => file)).toEqual(
            sample ? [retained, local] : [shared, local, retained],
          );
          if (sample) expect(await fs.readFile(local, 'utf8')).toBe('C');
          expect(await fs.readFile(retained, 'utf8')).toBe('B');
          expect(await fs.readFile(shared, 'utf8')).toBe('B');
        } finally {
          sample?.mockRestore();
          native.open.mockReset();
          writer.release();
        }
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  const promotionScenarios = [
    'cold',
    'warm',
    'marker',
    'immutable',
    'immutable marker',
    'cold selection',
    'warm selection',
    'immutable selection marker',
  ];
  it.each(promotionScenarios)(
    'moves a private publication to its shared commit during selection (%s)',
    async (mode) => {
      vi.stubEnv('GITNEXUS_HOME', root);
      try {
        const store = path.join(root, 'stores', 'sample');
        const slot = path.join(store, 'checkouts', 'main');
        const shared = path.join(store, 'commits', 'abcdef0-12345678', 'lbug');
        await fs.mkdir(slot, { recursive: true });
        await fs.mkdir(path.dirname(shared), { recursive: true });
        const owner = { name: 'main', path: path.join(root, 'checkout'), storagePath: slot };
        const local = path.join(slot, 'lbug');
        const record = (version: number, extra = {}) =>
          writeFileAtomic(
            path.join(slot, 'gitnexus.json'),
            JSON.stringify({
              repoPath: owner.path,
              storagePath: slot,
              indexedAt: new Date(version).toISOString(),
              ...extra,
            }),
          );
        const publish = async (content: string, version: number) => {
          await writeFileAtomic(local, content);
          await record(version);
        };
        const mark = async (
          graphPath: string,
          version: number,
          phase: 'full-rebuild' | 'shared-publication',
        ) => {
          const { capturePrivateGraph } = await import('../../src/core/lbug/db-identity.js');
          await record(version, {
            graphPath,
            incrementalInProgress: {
              startedAt: version + 1,
              phase,
              writePlan: 'staging',
              toWriteCount: 0,
              stagedSwap: {
                version: 1,
                id: randomUUID(),
                inputs: await capturePrivateGraph(graphPath),
              },
            },
          });
        };
        const query = vi.fn(async () => adapter.getDatabase());
        const visit = () =>
          adapter.withLbugDb(local, query, { readOnly: true, skipFts: true }, owner);
        if (mode.startsWith('warm')) {
          await publish('A', 1);
          await visit();
          query.mockClear();
          native.open.mockClear();
        }
        const marker = mode.endsWith('marker');
        const predecessor = mode.startsWith('immutable')
          ? path.join(store, 'commits', 'abcdef1-12345678', 'lbug')
          : local;
        if (predecessor === local) await publish('B', 2);
        else {
          await fs.mkdir(path.dirname(predecessor), { recursive: true });
          await fs.writeFile(predecessor, 'B');
          await mark(predecessor, 2, 'full-rebuild');
        }
        const promote = async () => {
          await fs.copyFile(local, shared);
          if (marker) await mark(shared, 3, 'shared-publication');
          else await record(3, { graphPath: shared });
          await fs.unlink(local);
        };
        const locks = await import('../../src/storage/index-lock.js');
        const identities = await import('../../src/core/lbug/db-identity.js');
        const stat = identities.statDbIdentity;
        const writer = await acquireAnalysisSlotLock(slot, { sweep: false, timeoutMs: 100 });
        const selection = mode.includes('selection');
        const gate = selection ? vi.spyOn(locks, 'acquireIndexLock') : undefined;
        const sample = selection ? vi.spyOn(identities, 'statDbIdentity') : undefined;
        try {
          native.open.mockImplementationOnce(async () => {
            await publish('C', 3);
            return open();
          });
          if (sample) {
            // On the retry, promote after sampling private C but before
            // validating its receipt. C must never reach the native open.
            sample.mockImplementation(async (file) => {
              const identity = await stat(file);
              if (gate?.mock.calls.length === 2 && file === path.join(slot, 'gitnexus.json')) {
                sample.mockRestore();
                await promote();
              }
              return identity;
            });
          } else
            native.open.mockImplementationOnce(async () => {
              await promote();
              return open();
            });
          if (marker)
            native.open.mockImplementationOnce(async () => {
              await record(3, { graphPath: shared });
              return open();
            });
          const complete = await open();
          native.open.mockResolvedValueOnce(complete);
          expect(await visit()).toBe(complete.db);
          expect(query).toHaveBeenCalledTimes(1);
          expect(native.open.mock.calls.map(([, file]) => file)).toEqual([
            predecessor,
            ...(selection ? [] : [local]),
            ...(marker ? [shared] : []),
            shared,
          ]);
        } finally {
          sample?.mockRestore();
          gate?.mockRestore();
          native.open.mockReset();
          writer.release();
        }
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('retains the latest shared graph for its checkout during a private interruption', async () => {
    vi.stubEnv('GITNEXUS_HOME', root);
    try {
      const store = path.join(root, 'stores', 'sample');
      const slot = path.join(store, 'checkouts', 'worktree');
      const sibling = path.join(store, 'checkouts', 'sibling');
      const shared = path.join(store, 'commits', 'abcdef0-12345678', 'lbug');
      await fs.mkdir(slot, { recursive: true });
      await fs.mkdir(sibling);
      await fs.mkdir(path.dirname(shared), { recursive: true });
      await fs.writeFile(shared, 'immutable commit');
      const owner = { name: 'project', path: root, storagePath: slot };
      const options = { readOnly: true, skipFts: true };
      const visit = (file: string, checkout = owner) =>
        adapter.withLbugDb(file, async () => adapter.getDatabase(), options, checkout);
      const original = await visit(await publishIn(slot, 'a'.repeat(32)));
      const pointer = JSON.stringify({ graphPath: shared });
      await writeFileAtomic(path.join(slot, 'gitnexus.json'), pointer);
      const published = await visit(shared);
      expect(published).not.toBe(original);
      expect(await visit(shared)).toBe(published);

      const local = path.join(slot, 'lbug');
      await fs.writeFile(local, 'partial');
      await writeFileAtomic(
        path.join(slot, 'gitnexus.json'),
        JSON.stringify({ incrementalInProgress: { startedAt: 1 } }),
      );
      expect(await visit(local)).toBe(published);
      await adapter.closeReaderAfterAnalysis();
      await writeFileAtomic(path.join(sibling, 'gitnexus.json'), pointer);
      const other = await visit(shared, {
        name: 'sibling',
        path: path.join(root, 'sibling'),
        storagePath: sibling,
      });
      expect(other).not.toBe(published);
      expect(await visit(local)).toBe(published);
      for (const checkout of [
        { ...owner, name: 'different' },
        { ...owner, path: path.join(root, 'different') },
      ]) {
        await expect(visit(local, checkout)).rejects.toThrow(/interrupted/);
      }
      expect(await visit(await publishIn(slot, 'b'.repeat(32)))).not.toBe(published);
      expect(native.open).toHaveBeenCalledTimes(4);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['active', 'spare'])(
    'preserves the %s reader when checkout removal is rejected',
    async (slot) => {
      vi.stubEnv('GITNEXUS_HOME', root);
      vi.stubEnv('GITNEXUS_INDEX_LOCK_TIMEOUT_MS', '240');
      const storagePath = path.join(root, 'stores', 'sample', 'checkouts', 'first');
      const owner = { name: 'first', path: path.join(root, 'checkout'), storagePath };
      await fs.mkdir(storagePath, { recursive: true });
      const file = path.join(storagePath, 'lbug');
      await fs.writeFile(file, 'first');
      const options = { readOnly: true, skipFts: true };
      const visit = () =>
        adapter.withLbugDb(file, async () => adapter.getDatabase(), options, owner);
      const verified = await visit();
      await writeFileAtomic(
        path.join(storagePath, 'gitnexus.json'),
        JSON.stringify({ incrementalInProgress: { startedAt: 1, toWriteCount: 0 } }),
      );
      const other = slot === 'spare' ? await database() : undefined;
      const { acquireIndexLock } = await import('../../src/storage/index-lock.js');
      const { removeCheckoutStorage } = await import('../../src/storage/shared-store-lifecycle.js');
      const lock = await acquireIndexLock(storagePath, { sweep: false });
      try {
        const removing = removeCheckoutStorage(
          storagePath,
          async () => {
            throw new Error('unexpected acquisition');
          },
          owner.path,
          (remove) => adapter.withRepositoryRemoval(owner, remove),
        ).catch((error: unknown) => error);
        // A contended slot must not queue unrelated reads behind its timeout.
        if (other) expect(await Promise.race([removing, database()])).toBe(other);
        expect(await removing).toMatchObject({ name: 'IndexLockTimeoutError' });
        expect(await visit()).toBe(verified);
        expect(native.open).toHaveBeenCalledTimes(slot === 'spare' ? 2 : 1);
      } finally {
        lock.release();
        vi.unstubAllEnvs();
      }
    },
  );

  it.each(['active', 'spare'])(
    'closes an ownerless %s branch before checkout removal',
    async (slot) => {
      const owner = { name: 'first', path: path.join(root, 'checkout'), storagePath: root };
      const branch = path.join(root, 'branches', 'feature-a1b2c3d4');
      const file = path.join(branch, 'lbug');
      await fs.mkdir(branch, { recursive: true });
      await fs.writeFile(file, 'branch');
      await adapter.withLbugDb(file, noop, { readOnly: true, skipFts: true });
      const prior = await native.open.mock.results[0].value;
      await writeFileAtomic(
        path.join(branch, 'gitnexus.json'),
        JSON.stringify({ incrementalInProgress: { startedAt: 1 } }),
      );
      if (slot === 'spare') await read(noop);
      await adapter.withRepositoryRemoval(owner, async () => {
        expect(prior.conn.close).toHaveBeenCalledTimes(1);
        expect(prior.db.close).toHaveBeenCalledTimes(1);
      });
    },
  );

  it.each(['active', 'spare', 'unopened'])(
    'removing an %s checkout preserves another interrupted reader',
    async (kind) => {
      const owner = { name: 'first', path: root, storagePath: root };
      const other = {
        name: 'other',
        path: path.join(root, 'peer'),
        storagePath: path.join(root, 'other'),
      };
      await fs.mkdir(other.storagePath);
      await fs.writeFile(path.join(other.storagePath, 'lbug'), 'other');
      const visit = (target: typeof owner) =>
        adapter.withLbugDb(
          path.join(target.storagePath, 'lbug'),
          async () => adapter.getDatabase(),
          { readOnly: true, skipFts: true },
          target,
        );
      if (kind === 'spare') await visit(other);
      const verified = await visit(owner);
      await writeMeta({ incrementalInProgress: { startedAt: 1, toWriteCount: 0 } });
      if (kind === 'active') await visit(other);
      await adapter.withRepositoryRemoval(other, async () => {
        await fs.rm(other.storagePath, { recursive: true });
      });
      expect(await visit(owner)).toBe(verified);
      expect(await adapter.withRetainedReader(other.name, async () => true, noop)).toBe(false);
      expect(native.open).toHaveBeenCalledTimes(kind === 'unopened' ? 1 : 2);
    },
  );

  it('excludes a writer during a queued flat deletion behind another graph stream', async () => {
    const { removeCheckoutStorage } = await import('../../src/storage/shared-store-lifecycle.js');
    const storagePath = path.join(root, 'other', '.gitnexus');
    const owner = { name: 'other', path: path.dirname(storagePath), storagePath };
    await fs.mkdir(storagePath, { recursive: true });
    const graph = path.join(storagePath, 'lbug');
    await fs.writeFile(graph, 'published');
    const unregister = vi.fn(noop);
    let queued!: () => void;
    const waiting = new Promise<void>((resolve) => {
      queued = resolve;
    });
    let removal: Promise<void> | undefined;
    const contender = await read(async () => {
      removal = removeCheckoutStorage(storagePath, unregister, owner.path, (remove) => {
        queued();
        return adapter.withRepositoryRemoval(owner, remove);
      });
      await Promise.race([waiting, removal]);
      expect(await fs.readFile(graph, 'utf8')).toBe('published');
      return acquireAnalysisSlotLock(storagePath, { sweep: false, timeoutMs: 10 }).catch(
        (error: unknown) => {
          if (error instanceof IndexLockTimeoutError) return error;
          throw error;
        },
      );
    });
    try {
      await removal;
      expect(contender).toBeInstanceOf(IndexLockTimeoutError);
      expect(unregister).toHaveBeenCalledOnce();
      await expect(fs.stat(storagePath)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      if (!(contender instanceof IndexLockTimeoutError)) contender.release();
    }
  });

  it('waits for a detached reader to return before removing its checkout', async () => {
    const owner = { name: 'first', path: root, storagePath: root };
    const options = { readOnly: true, skipFts: true };
    await adapter.withLbugDb(dbPath, noop, options, owner);
    const first = await native.open.mock.results[0].value;
    const other = path.join(root, 'other');
    await fs.mkdir(other);
    const file = path.join(other, 'lbug');
    await fs.writeFile(file, 'second');
    let started!: () => void;
    let release!: () => void;
    const opening = new Promise<void>((resolve) => {
      started = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    native.open.mockImplementationOnce(async () => {
      started();
      await resume;
      return open();
    });
    const request = adapter.withLbugDb(file, noop, options, {
      name: 'other',
      path: other,
      storagePath: other,
    });
    await opening;
    const remove = vi.fn(async () => {
      expect(first.conn.close).toHaveBeenCalledTimes(1);
      await fs.rm(dbPath);
    });
    const removal = adapter.withRepositoryRemoval(owner, remove);
    await Promise.resolve();
    expect(remove).not.toHaveBeenCalled();
    release();
    await Promise.all([request, removal]);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(await adapter.withRetainedReader(owner.name, async () => true, noop)).toBe(false);
    expect(first.conn.close).toHaveBeenCalledTimes(1);
  });

  it('authorizes retained reads only for the exact verified checkout and never opens a file', async () => {
    const owner = { name: 'registered', path: path.join(root, 'project'), storagePath: root };
    const authorize = vi.fn(async () => true);
    const read = vi.fn(noop);
    const retained = (requested: string) => adapter.withRetainedReader(requested, authorize, read);
    expect(await retained(owner.name)).toBe(false);
    await adapter.withLbugDb(dbPath, noop, { readOnly: true, skipFts: true }, owner);
    await writeMeta({ incrementalInProgress: { startedAt: 1 } });
    await fs.rm(dbPath);
    for (const other of ['sibling', './registered', path.join(root, 'sibling', 'project')]) {
      expect(await retained(other)).toBe(false);
    }
    expect(authorize).not.toHaveBeenCalled();
    authorize.mockResolvedValueOnce(false);
    expect(await retained(owner.name)).toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(await retained(owner.path)).toBe(true);
    expect(authorize).toHaveBeenLastCalledWith(owner);
    expect(read).toHaveBeenCalledTimes(1);
    await adapter.closeLbug();
    expect(await retained(owner.name)).toBe(false);
    expect(native.open).toHaveBeenCalledTimes(1);
  });

  it.each(['unseen', 'already open', 'first publication'])(
    'keeps the worker publication when the next writer interrupts (%s)',
    async (mode) => {
      const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
      const options = { readOnly: true, skipFts: true };
      const visit = () =>
        adapter.withLbugDb(dbPath, async () => adapter.getDatabase(), options, owner);
      const original = mode === 'first publication' ? null : await visit();
      await publishGeneration('a'.repeat(32));
      const opened = mode === 'already open' ? await visit() : undefined;
      await adapter.closeReaderAfterAnalysis(async () => ({ owner, skipFts: true }));
      const current = adapter.getDatabase();
      expect(current).not.toBeNull();
      expect(current).not.toBe(original);
      if (opened) expect(current).toBe(opened);
      // A later failure notification has no successful publication to offer.
      await adapter.closeReaderAfterAnalysis();
      await writeMeta({
        graphPath: path.basename(dbPath),
        incrementalInProgress: { startedAt: 1 },
      });
      expect(await visit()).toBe(current);
      expect(native.open).toHaveBeenCalledTimes(mode === 'first publication' ? 1 : 2);
    },
  );

  it('revalidates the worker publication only after a running query finishes', async () => {
    const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
    const options = { readOnly: true, skipFts: true };
    const lookup = vi.fn(async () => ({ owner, skipFts: true as const }));
    let release = noop;
    let ready = noop;
    const held = new Promise<void>((resolve) => {
      release = async () => resolve();
    });
    const started = new Promise<void>((resolve) => {
      ready = async () => resolve();
    });
    const running = adapter.withLbugDb(
      dbPath,
      async () => {
        const active = adapter.getDatabase();
        await ready();
        await held;
        expect(adapter.getDatabase()).toBe(active);
        return active;
      },
      options,
      owner,
    );
    await Promise.race([started, running]);
    await publishGeneration('a'.repeat(32));
    const notice = adapter.closeReaderAfterAnalysis(lookup);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(lookup).not.toHaveBeenCalled();
    await release();
    const [old] = await Promise.all([running, notice]);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(adapter.getDatabase()).not.toBe(old);
  });

  it('releases a cold Windows flat worker probe before the next in-place rebuild', async () => {
    const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
    const meta = { repoPath: owner.path, storagePath: root, indexedAt: new Date(1).toISOString() };
    const { copyPrivateGraph } = await import('../../src/core/lbug/db-identity.js');
    const platform = process.platform;
    const rm = fs.rm;
    const remove = vi.spyOn(fs, 'rm');
    try {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      await writeMeta(meta);
      await adapter.closeReaderAfterAnalysis(async () => ({ owner, skipFts: true }));
      expect(native.open).toHaveBeenCalledTimes(1);
      const probe = await native.open.mock.results[0].value;
      const id = randomUUID();
      const retained = dbPath + '.staging.' + id + '.previous';
      const inputs = 'retained:' + (await copyPrivateGraph(dbPath, retained));
      await writeMeta({
        ...meta,
        incrementalInProgress: {
          startedAt: 2,
          phase: 'full-rebuild',
          writePlan: 'in-place',
          toWriteCount: 0,
          stagedSwap: { version: 1, id, inputs },
        },
      });
      remove.mockImplementation(async (file, options) => {
        if (file === dbPath && !probe.db.close.mock.calls.length)
          throw Object.assign(new Error('worker probe still open'), { code: 'EBUSY' });
        await rm(file, options);
      });
      await adapter.wipeLbugDbFiles(dbPath);
      expect(probe.conn.close).toHaveBeenCalledOnce();
      expect(probe.db.close).toHaveBeenCalledOnce();
      await adapter.withLbugDb(dbPath, noop, { readOnly: true, skipFts: true }, owner);
      expect(native.open.mock.calls.at(-1)?.[1]).toBe(retained);
      await fs.writeFile(dbPath, 'next');
      await writeMeta({ ...meta, indexedAt: new Date(3).toISOString() });
      await adapter.closeReaderAfterAnalysis(async () => ({ owner, skipFts: true }));
      expect(native.open.mock.calls.at(-1)?.[1]).toBe(dbPath);
      expect((await native.open.mock.results.at(-1)?.value).db.close).toHaveBeenCalledOnce();
    } finally {
      remove.mockRestore();
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    }
  });

  it('never attempts a writable recovery on a cold worker notification', async () => {
    const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
    native.open.mockRejectedValueOnce(
      new Error('Cannot open database in read-only mode while checkpoint is in progress'),
    );
    await expect(
      adapter.closeReaderAfterAnalysis(async () => ({ owner, skipFts: true })),
    ).rejects.toThrow(/checkpoint/);
    expect(native.open).toHaveBeenCalledTimes(1);
    expect(native.open).toHaveBeenCalledWith(
      expect.anything(),
      dbPath,
      expect.objectContaining({ readOnly: true }),
    );
  });

  it.each(['unchanged', 'published'])(
    'preserves an interrupted reader while two staged writers hold clean slots (%s)',
    async (mode) => {
      const first = await database();
      await writeMeta({ incrementalInProgress: { startedAt: 1 } });
      const second = path.join(root, 'second');
      const third = path.join(root, 'third');
      await fs.mkdir(second);
      await fs.mkdir(third);
      const options = { readOnly: true, skipFts: true };
      await adapter.withLbugDb(await publishIn(second, 'a'.repeat(32)), noop, options);
      const current = await publishIn(third, 'b'.repeat(32));
      const writer = await acquireAnalysisSlotLock(second, { sweep: false, timeoutMs: 100 });
      let other: Awaited<ReturnType<typeof acquireWriter>> | undefined;
      try {
        await adapter.withLbugDb(
          current,
          async () => {
            other = await acquireAnalysisSlotLock(third, { sweep: false, timeoutMs: 100 });
            if (mode === 'published') await publishIn(second, 'c'.repeat(32));
            await publishIn(third, 'd'.repeat(32));
          },
          options,
        );
      } finally {
        other?.release();
        writer.release();
      }
      expect(await database()).toBe(first);
      expect(native.open).toHaveBeenCalledTimes(3);
    },
  );

  it.each(['request', 'notification'])(
    'retains a verified checkout across an unrelated healthy %s before interruption',
    async (mode) => {
      const owner = { name: 'first', path: path.join(root, 'first'), storagePath: root };
      const options = { readOnly: true, skipFts: true };
      const visit = () =>
        adapter.withLbugDb(dbPath, async () => adapter.getDatabase(), options, owner);
      const original = await visit();
      const slot = path.join(root, 'second');
      const other = { name: 'second', path: path.join(root, 'checkout'), storagePath: slot };
      await fs.mkdir(slot);
      const second = await publishIn(slot, 'a'.repeat(32));
      if (mode === 'request') await adapter.withLbugDb(second, noop, options, other);
      else await adapter.closeReaderAfterAnalysis(async () => ({ owner: other, skipFts: true }));
      const current = adapter.getDatabase();
      expect(current).not.toBe(original);
      await writeMeta({ incrementalInProgress: { startedAt: 1 } });
      expect(await visit()).toBe(original);
      expect(
        await adapter.withLbugDb(second, async () => adapter.getDatabase(), options, other),
      ).toBe(current);
      expect(native.open).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['idle', 'staging'])(
    'distinguishes a generation change from a metadata-only rewrite with equal file stats (%s)',
    async (mode) => {
      const identities = await import('../../src/core/lbug/db-identity.js');
      const stat = identities.statDbIdentity;
      const metadata = path.join(root, 'gitnexus.json');
      const generation = (id: string) => ({ version: 1, id: id.repeat(32) });
      await writeMeta({ graphGeneration: generation('a') });
      const first = await database();
      const file = await stat(dbPath);
      const receipt = await stat(metadata);
      const writer = mode === 'staging' ? await acquireWriter() : undefined;
      try {
        await writeFileAtomic(
          metadata,
          JSON.stringify({ graphGeneration: generation('a'), stats: {} }),
        );
        expect(await database()).toBe(first);
        expect(native.open).toHaveBeenCalledTimes(1);

        const pinned = vi
          .spyOn(identities, 'statDbIdentity')
          .mockImplementation(async (name) =>
            name === dbPath ? file : name === metadata ? receipt : stat(name),
          );
        try {
          await fs.writeFile(dbPath, 'other');
          await writeFileAtomic(metadata, JSON.stringify({ graphGeneration: generation('b') }));
          const current = await database();
          expect(current).not.toBe(first);
          expect(await database()).toBe(current);
          expect(native.open).toHaveBeenCalledTimes(2);
        } finally {
          pinned.mockRestore();
        }
      } finally {
        writer?.release();
      }
    },
  );

  it.each(['published', 'unchanged', 'invalid', 'dirty'])(
    'checks a reused receipt inode while a staged writer holds the slot (%s)',
    async (mode) => {
      const identities = await import('../../src/core/lbug/db-identity.js');
      const stat = identities.statDbIdentity;
      const metadata = path.join(root, 'gitnexus.json');
      const pinned = vi.spyOn(identities, 'statDbIdentity').mockImplementation(async (file) => {
        const sample = await stat(file);
        return sample && file === metadata ? { ...sample, ino: 47 } : sample;
      });
      try {
        const generation = { version: 1, id: 'a'.repeat(32) };
        await writeMeta({ graphGeneration: generation });
        const original = await database();
        await fs.writeFile(dbPath, 'next graph');
        await writeFileAtomic(
          metadata,
          JSON.stringify({
            graphPath: 'lbug',
            graphGeneration:
              mode === 'unchanged'
                ? generation
                : { version: 1, id: mode === 'invalid' ? '?' : 'b'.repeat(32) },
            ...(mode === 'dirty' ? { incrementalInProgress: { startedAt: 1 } } : {}),
          }),
        );
        const writer = await acquireWriter();
        try {
          const current = await database();
          if (mode === 'published') expect(current).not.toBe(original);
          else expect(current).toBe(original);
          expect(await database()).toBe(current);
          expect(native.open).toHaveBeenCalledTimes(mode === 'published' ? 2 : 1);
        } finally {
          writer.release();
        }
      } finally {
        pinned.mockRestore();
      }
    },
  );

  it.each([false, true])(
    'retries a failed legacy open only on a first primary publication at the same path (%s)',
    async (published) => {
      const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
      await fs.writeFile(
        path.join(root, 'meta.json'),
        JSON.stringify({ indexedAt: new Date(1).toISOString() }),
      );
      const writer = await acquireWriter();
      const operation = vi.fn(() => fs.readFile(dbPath, 'utf8'));
      try {
        native.open.mockImplementationOnce(async () => {
          if (published) {
            await writeFileAtomic(dbPath, 'new graph');
            await writeMeta({ indexedAt: new Date(2).toISOString() });
          }
          throw Object.assign(new Error('legacy open failed'), { code: 'ENOENT' });
        });
        const read = adapter.withLbugDb(
          dbPath,
          operation,
          { readOnly: true, skipFts: true },
          owner,
        );
        if (published) await expect(read).resolves.toBe('new graph');
        else await expect(read).rejects.toThrow('legacy open failed');
        expect(operation).toHaveBeenCalledTimes(published ? 1 : 0);
        expect(native.open).toHaveBeenCalledTimes(published ? 2 : 1);
      } finally {
        writer.release();
      }
    },
  );

  it('follows legacy reconciliation and a retained marker during one cold open', async () => {
    const { reconcileMetaDir, saveMeta, loadMeta } =
      await import('../../src/storage/repo-manager.js');
    const { copyPrivateGraph } = await import('../../src/core/lbug/db-identity.js');
    const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
    const prior = { repoPath: owner.path, storagePath: root, indexedAt: new Date(1).toISOString() };
    await fs.writeFile(path.join(root, 'meta.json'), JSON.stringify(prior));
    const id = randomUUID();
    const retained = dbPath + '.staging.' + id + '.previous';
    const operation = vi.fn(() => fs.readFile(native.open.mock.calls.at(-1)?.[1], 'utf8'));
    const writer = await acquireWriter();
    try {
      native.open.mockImplementationOnce(async () => {
        expect(await reconcileMetaDir(root)).toBe(true);
        return open();
      });
      native.open.mockImplementationOnce(async () => {
        const meta = await loadMeta(root);
        if (!meta) throw new Error('Missing reconciled metadata');
        const inputs = 'retained:' + (await copyPrivateGraph(dbPath, retained));
        await saveMeta(root, {
          ...meta,
          incrementalInProgress: {
            startedAt: 2,
            phase: 'pre-write',
            writePlan: 'in-place',
            toWriteCount: 1,
            stagedSwap: { version: 1, id, inputs },
          },
        });
        await fs.writeFile(dbPath, 'partial');
        return open();
      });
      expect(
        await adapter.withLbugDb(dbPath, operation, { readOnly: true, skipFts: true }, owner),
      ).toBe('first');
      expect(operation).toHaveBeenCalledOnce();
      expect(native.open.mock.calls.map(([, file]) => file)).toEqual([dbPath, dbPath, retained]);
    } finally {
      writer.release();
    }
  });

  it.each(['published', 'legacy to primary', 'dirty', 'changed twice', 'operation error'])(
    'rechecks a registered cold publication before running its query (%s)',
    async (mode) => {
      if (mode === 'legacy to primary')
        await fs.writeFile(
          path.join(root, 'meta.json'),
          JSON.stringify({ indexedAt: new Date(1).toISOString() }),
        );
      else await publishGeneration('a'.repeat(32));
      const captured = dbPath;
      const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
      const writer = await acquireWriter();
      const operation = vi.fn(async () => adapter.getDatabase());
      try {
        native.open.mockImplementationOnce(async () => {
          const candidate = await open();
          await publishGeneration('b'.repeat(32));
          if (mode === 'dirty')
            await writeMeta({
              graphPath: path.basename(dbPath),
              incrementalInProgress: { startedAt: 1 },
            });
          return candidate;
        });
        if (mode === 'changed twice')
          native.open.mockImplementationOnce(async () => {
            const candidate = await open();
            await publishGeneration('c'.repeat(32));
            return candidate;
          });
        if (mode === 'operation error')
          operation.mockRejectedValueOnce(
            new Error('The index changed while opening it. Retry after analysis completes.'),
          );
        const result = adapter.withLbugDb(
          captured,
          operation,
          { readOnly: true, skipFts: true },
          owner,
        );
        const opens = mode === 'dirty' ? 1 : mode === 'changed twice' ? 3 : 2;
        if (mode === 'published' || mode === 'legacy to primary' || mode === 'changed twice') {
          const current = await result;
          expect(current).toBe((await native.open.mock.results[opens - 1].value).db);
          expect(native.open).toHaveBeenLastCalledWith(
            expect.anything(),
            dbPath,
            expect.objectContaining({ readOnly: true }),
          );
        } else await expect(result).rejects.toThrow();
        const completed = mode !== 'dirty';
        expect(operation).toHaveBeenCalledTimes(completed ? 1 : 0);
        expect(native.open).toHaveBeenCalledTimes(opens);
        const rejected = await native.open.mock.results[0].value;
        expect(rejected.conn.close).toHaveBeenCalledTimes(1);
        expect(rejected.db.close).toHaveBeenCalledTimes(1);
        if (!completed) expect(adapter.getDatabase()).toBeNull();
      } finally {
        writer.release();
      }
    },
  );
  it.each([
    ['interrupted', false],
    ['clean', false],
    ['interrupted', true],
    ['clean', true],
  ] as const)(
    'keeps the registered reader through a busy retry delay (%s, spare %s)',
    async (mode, spare) => {
      const other = path.join(root, 'other');
      const readOther = () =>
        adapter.withLbugDb(
          path.join(other, 'lbug'),
          async () => adapter.getDatabase(),
          { readOnly: true, skipFts: true },
          { name: 'other', path: path.join(root, 'sibling'), storagePath: other },
        );
      if (spare) {
        await fs.mkdir(other);
        await fs.writeFile(path.join(other, 'lbug'), 'other checkout');
      }
      const retained = spare ? await readOther() : undefined;
      const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
      const visit = <T>(operation: () => Promise<T>) =>
        adapter.withLbugDb(dbPath, operation, { readOnly: true, skipFts: true }, owner);
      const original = await visit(async () => adapter.getDatabase());
      const operation = vi
        .fn(async () => adapter.getDatabase())
        .mockRejectedValueOnce(new Error('Could not set lock on file'));
      const delay = vi.spyOn(globalThis, 'setTimeout');
      try {
        const pending = visit(operation);
        await vi.waitFor(() => expect(delay).toHaveBeenCalledWith(expect.any(Function), 500));
        if (mode === 'interrupted') {
          const writer = await acquireWriter();
          try {
            await writeMeta({ incrementalInProgress: { startedAt: 1, writePlan: 'in-place' } });
            await fs.writeFile(dbPath, 'partial');
          } finally {
            writer.release();
          }
        }
        const current = await pending;
        expect(operation).toHaveBeenCalledTimes(2);
        if (mode === 'interrupted') expect(current).toBe(original);
        else expect(current).not.toBe(original);
        if (spare) expect(await readOther()).toBe(retained);
        expect(native.open).toHaveBeenCalledTimes((mode === 'interrupted' ? 1 : 2) + Number(spare));
      } finally {
        delay.mockRestore();
      }
    },
  );

  it('does not bind a private file to a newer shared commit receipt', async () => {
    vi.stubEnv('GITNEXUS_HOME', root);
    try {
      const store = path.join(root, 'stores', 'sample');
      const slot = path.join(store, 'checkouts', 'worktree');
      const shared = path.join(store, 'commits', 'abcdef0-12345678', 'lbug');
      await fs.mkdir(slot, { recursive: true });
      await fs.mkdir(path.dirname(shared), { recursive: true });
      dbPath = path.join(slot, 'lbug');
      await fs.writeFile(dbPath, 'private');
      const original = await database();
      await fs.writeFile(dbPath, 'discarded private update');
      await fs.writeFile(shared, 'immutable commit');
      await writeFileAtomic(
        path.join(slot, 'gitnexus.json'),
        JSON.stringify({ graphPath: shared }),
      );
      const operation = vi.fn(noop);
      await expect(read(operation)).rejects.toThrow(/different slot/i);
      expect(operation).not.toHaveBeenCalled();
      expect(native.open).toHaveBeenCalledTimes(1);
      const { resolveGraphPath } = await import('../../src/storage/shared-store.js');
      dbPath = resolveGraphPath(slot);
      expect(dbPath).toBe(shared);
      const current = await database();
      expect(current).not.toBe(original);
      expect(await database()).toBe(current);
      expect(native.open).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['checkout', 'registration', 'storage', 'foreign checkout', 'foreign storage'])(
    'preserves the storage validator ownership decision when paths differ (%s)',
    async (mode) => {
      const checkout = path.join(root, 'repo');
      const storagePath = path.join(checkout, '.gitnexus');
      const sibling = path.join(root, 'another', 'repo');
      await fs.mkdir(storagePath, { recursive: true });
      await fs.mkdir(path.join(sibling, '.gitnexus'), { recursive: true });
      const alias = path.join(root, 'alias');
      await fs.symlink(checkout, alias, process.platform === 'win32' ? 'junction' : 'dir');
      const file = path.join(storagePath, 'lbug');
      await fs.writeFile(file, 'verified');
      const owner = {
        name: 'project',
        path: mode === 'registration' ? alias : checkout,
        storagePath,
      };
      const receipt = path.join(storagePath, 'gitnexus.json');
      const meta = {
        repoPath: mode === 'foreign checkout' ? sibling : mode === 'checkout' ? alias : checkout,
        storagePath:
          mode === 'foreign storage'
            ? path.join(sibling, '.gitnexus')
            : mode === 'storage'
              ? path.join(alias, '.gitnexus')
              : storagePath,
        indexedAt: new Date().toISOString(),
      };
      await writeFileAtomic(receipt, JSON.stringify(meta));
      const { inspectRegisteredStorage } = await import('../../src/storage/storage-resolver.js');
      const inspection = await inspectRegisteredStorage(owner);
      const allowed = !mode.startsWith('foreign');
      expect(inspection.state).toBe(allowed ? 'owned' : 'foreign');
      const operation = vi.fn(noop);
      const read = adapter.withLbugDb(file, operation, { readOnly: true, skipFts: true }, owner);
      if (allowed) await read;
      else await expect(read).rejects.toThrow();
      expect(operation).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(native.open).toHaveBeenCalledTimes(allowed ? 1 : 0);
      if (process.platform === 'win32') return;

      // The same ownership decision applies during an interrupted swap,
      // even for a cold reader using a directory alias.
      await adapter.closeLbug();
      const id = randomUUID();
      const staged = file + '.staging.' + id;
      await fs.writeFile(staged, 'unpublished');
      await fs.link(file, staged + '.previous');
      const { captureSwapInputs } = await import('../../src/core/lbug/db-identity.js');
      const inputs = await captureSwapInputs(staged, file, true);
      await writeFileAtomic(
        receipt,
        JSON.stringify({
          ...meta,
          incrementalInProgress: {
            startedAt: Date.now(),
            phase: 'full-rebuild',
            toWriteCount: 0,
            writePlan: 'staging',
            stagedSwap: { version: 1, id, inputs },
          },
        }),
      );
      await installLinkedStage(staged, file);
      const retry = adapter.withLbugDb(file, operation, { readOnly: true, skipFts: true }, owner);
      if (allowed) {
        await retry;
        expect(native.open.mock.calls[1][1]).toBe(staged + '.previous');
      } else await expect(retry).rejects.toThrow();
      expect(operation).toHaveBeenCalledTimes(allowed ? 2 : 0);
    },
  );

  it.each(['published', 'interrupted', 'superseded twice'])(
    'rechecks a superseded warm publication before the sole query (%s)',
    async (mode) => {
      const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
      const options = { readOnly: true, skipFts: true };
      const operation = vi.fn(async () => adapter.getDatabase());
      await publishGeneration('a'.repeat(32));
      const held = await adapter.withLbugDb(dbPath, operation, options, owner);
      operation.mockClear();
      await publishGeneration('b'.repeat(32));
      const writer = await acquireWriter();
      try {
        native.open.mockImplementationOnce(async () => {
          const candidate = await open();
          await publishGeneration('c'.repeat(32));
          if (mode === 'interrupted')
            await writeMeta({
              graphPath: path.basename(dbPath),
              incrementalInProgress: { startedAt: 1 },
            });
          return candidate;
        });
        if (mode === 'superseded twice')
          native.open.mockImplementationOnce(async () => {
            const candidate = await open();
            await publishGeneration('d'.repeat(32));
            return candidate;
          });
        const result = await adapter.withLbugDb(dbPath, operation, options, owner);
        expect(operation).toHaveBeenCalledTimes(1);
        expect(native.open).toHaveBeenCalledTimes(
          mode === 'interrupted' ? 2 : mode === 'superseded twice' ? 4 : 3,
        );
        if (mode !== 'interrupted') {
          expect(result).not.toBe(held);
          expect(result).toBe((await native.open.mock.results.at(-1)?.value).db);
          expect(native.open.mock.calls.at(-1)?.[1]).toBe(dbPath);
        } else expect(result).toBe(held);
      } finally {
        writer.release();
      }
    },
  );

  it.each(['warm', 'cold'])('bounds a repeatedly superseded reader (%s)', async (mode) => {
    const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
    const operation = vi.fn(async () => adapter.getDatabase());
    const visit = () =>
      adapter.withLbugDb(dbPath, operation, { readOnly: true, skipFts: true }, owner);
    await publishGeneration('a'.repeat(32));
    const held = mode === 'warm' ? await visit() : null;
    operation.mockClear();
    native.open.mockClear();
    await publishGeneration('b'.repeat(32));
    const writer = await acquireWriter();
    try {
      for (const id of 'cdef012') {
        native.open.mockImplementationOnce(async () => {
          const candidate = await open();
          await publishGeneration(id.repeat(32));
          return candidate;
        });
      }
      if (held) expect(await visit()).toBe(held);
      else await expect(visit()).rejects.toThrow();
      expect(native.open).toHaveBeenCalledTimes(7);
      expect(operation).toHaveBeenCalledTimes(held ? 1 : 0);
      expect(adapter.getDatabase()).toBe(held);
      for (const result of native.open.mock.results) {
        const rejected = await result.value;
        expect(rejected.conn.close).toHaveBeenCalledOnce();
        expect(rejected.db.close).toHaveBeenCalledOnce();
      }
    } finally {
      writer.release();
    }
    expect(await visit()).not.toBe(held);
    expect(native.open.mock.calls.at(-1)?.[1]).toBe(dbPath);
  });

  it.each(['reused', 'unreported', 'unchanged date', 'unreported with generation'])(
    'checks the completed receipt even when metadata inode numbers are %s',
    async (mode) => {
      const identities = await import('../../src/core/lbug/db-identity.js');
      const stat = identities.statDbIdentity;
      const metadata = path.join(root, 'gitnexus.json');
      const pinned = vi.spyOn(identities, 'statDbIdentity').mockImplementation(async (file) => {
        const sample = await stat(file);
        return sample && file === metadata
          ? { ...sample, ino: mode.startsWith('unreported') ? 0 : 47 }
          : sample;
      });
      const receipt = (version: number) =>
        mode.endsWith('generation')
          ? { graphGeneration: { version: 1, id: String(version).repeat(32) } }
          : { indexedAt: new Date(mode === 'unchanged date' ? 1 : version).toISOString() };
      try {
        await writeMeta(receipt(1));
        const original = await database();
        await fs.writeFile(dbPath, 'next graph');
        await writeFileAtomic(metadata, JSON.stringify({ ...receipt(2), stats: {} }));
        const writer = await acquireWriter();
        try {
          const current = await database();
          if (mode === 'unchanged date') expect(current).toBe(original);
          else expect(current).not.toBe(original);
          expect(await database()).toBe(current);
          expect(native.open).toHaveBeenCalledTimes(mode === 'unchanged date' ? 1 : 2);
        } finally {
          writer.release();
        }
      } finally {
        pinned.mockRestore();
      }
    },
  );

  it
    .skipIf(process.platform === 'win32')
    .each([
      'active',
      'interrupted',
      'rollback',
      'consumed',
      'missing source with link',
      'missing source with copy',
      'later write',
      'sidecar',
      'in-place',
      'invalid id',
      'swept during open',
    ])('requires an intact staged swap before and after a registered open (%s)', async (mode) => {
    const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
    const id = randomUUID();
    const staged = dbPath + '.staging.' + id;
    await fs.writeFile(staged, 'new graph');
    const { captureSwapInputs, copyPrivateGraph } =
      await import('../../src/core/lbug/db-identity.js');
    const previous = staged + '.previous';
    const linked = mode === 'missing source with link';
    const copied = mode === 'missing source with copy';
    if (linked) await fs.link(dbPath, previous);
    const inputs = copied
      ? 'retained:' + (await copyPrivateGraph(dbPath, previous))
      : await captureSwapInputs(staged, dbPath, linked);
    expect(inputs).toBeDefined();
    const prior = { repoPath: owner.path, storagePath: root, indexedAt: new Date(1).toISOString() };
    const options = { readOnly: true, skipFts: true };
    if (mode === 'rollback') {
      await writeMeta(prior);
      await adapter.withLbugDb(dbPath, noop, options, owner);
    }
    await writeMeta({
      ...prior,
      incrementalInProgress: {
        phase: 'pre-write',
        startedAt: 2,
        toWriteCount: 1,
        writePlan: mode === 'in-place' ? 'in-place' : 'staging',
        stagedSwap: { version: 1, id: mode === 'invalid id' ? '../outside' : id, inputs },
      },
    });
    if (mode === 'consumed') {
      await fs.rename(staged, dbPath);
      await fs.writeFile(staged, 'new graph');
    }
    if (linked || copied) await fs.unlink(staged);
    if (mode === 'later write') await fs.writeFile(dbPath, 'incomplete');
    if (mode === 'sidecar') await fs.writeFile(dbPath + '.wal', 'uncommitted');
    if (mode === 'swept during open')
      native.open.mockImplementationOnce(async () => {
        const candidate = await open();
        await fs.unlink(staged);
        return candidate;
      });
    const writer = mode === 'active' || mode === 'rollback' ? await acquireWriter() : undefined;
    try {
      const operation = vi.fn(noop);
      const result = adapter.withLbugDb(dbPath, operation, options, owner);
      const valid = mode === 'active' || mode === 'interrupted' || mode === 'rollback' || copied;
      if (valid) await result;
      else await expect(result).rejects.toThrow();
      if (copied) expect(native.open.mock.calls[0]?.[1]).toBe(previous);
      if (mode === 'rollback') {
        await writeFileAtomic(path.join(root, 'gitnexus.json'), JSON.stringify(prior));
        await adapter.withLbugDb(dbPath, noop, options, owner);
      }
      expect(operation).toHaveBeenCalledTimes(valid ? 1 : 0);
      expect(native.open).toHaveBeenCalledTimes(valid || mode === 'swept during open' ? 1 : 0);
    } finally {
      writer?.release();
    }
  });

  it
    .skipIf(process.platform === 'win32')
    .each(
      (
        ['swap', 'recovery', 'private', 'retry', 'promotion', 'immutable', 'commit'] as const
      ).flatMap((handoff) =>
        [
          'warm',
          'cold',
          'missing',
          'replaced',
          'replaced during probe',
          'sidecar',
          'wrong owner',
          'extra link',
          ...(handoff === 'swap' || handoff === 'recovery'
            ? ['cold reclaim', 'warm reclaim', 'premature reclaim']
            : []),
        ].map((mode) => ({ handoff, mode })),
      ),
    )('verifies the last complete graph during $handoff ($mode)', async ({ handoff, mode }) => {
    vi.stubEnv('GITNEXUS_HOME', root);
    const replacement =
      handoff === 'swap' || handoff === 'private' || handoff === 'recovery' || handoff === 'retry';
    const immutable = handoff === 'immutable' || handoff === 'commit';
    const store = path.join(root, 'stores', 'sample');
    const slot =
      handoff === 'swap' || handoff === 'recovery' ? root : path.join(store, 'checkouts', 'main');
    const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: slot };
    const primary = path.join(slot, 'gitnexus.json');
    const live = path.join(slot, 'lbug');
    const options = { readOnly: true, skipFts: true };
    const { resolveGraphPath } = await import('../../src/storage/shared-store.js');
    const visit = () =>
      adapter.withLbugDb(resolveGraphPath(slot), async () => adapter.getDatabase(), options, owner);
    const receipt = (version: number) => ({
      repoPath: owner.path,
      storagePath: slot,
      indexedAt: new Date(version).toISOString(),
    });
    const id = randomUUID();
    const source = handoff === 'retry' ? randomUUID() : id;
    const staged = live + '.staging.' + source;
    const retained = replacement
      ? live + '.staging.' + id + '.previous'
      : immutable
        ? path.join(store, 'commits', 'abcdef0-12345678', 'lbug')
        : live;
    const { capturePrivateGraph, captureSwapInputs } =
      await import('../../src/core/lbug/db-identity.js');
    try {
      await fs.mkdir(slot, { recursive: true });
      await fs.writeFile(live, 'A');
      await writeFileAtomic(primary, JSON.stringify(receipt(1)));
      const first = mode === 'warm' || mode === 'warm reclaim' ? await visit() : undefined;
      await fs.writeFile(staged, 'B');
      await fs.mkdir(path.dirname(retained), { recursive: true });
      await fs.rename(staged, immutable ? retained : live);
      if (replacement) {
        await fs.writeFile(staged, 'C');
        await fs.link(live, retained);
      }
      let inputs = replacement
        ? await captureSwapInputs(staged, live, true, undefined, retained)
        : await capturePrivateGraph(retained);
      expect(inputs).toBeDefined();
      if (handoff === 'retry') inputs = inputs?.replace('linked:', 'linked:' + source + ':');
      if (handoff === 'recovery') {
        await fs.rename(staged, live);
        inputs = 'retained:' + (await capturePrivateGraph(retained));
        await fs.writeFile(path.join(slot, 'retry'), 'D');
        await fs.rename(path.join(slot, 'retry'), live);
      }
      await writeFileAtomic(
        primary,
        JSON.stringify({
          ...receipt(2),
          graphPath: immutable ? retained : undefined,
          repoPath: mode === 'wrong owner' ? path.join(root, 'other') : owner.path,
          incrementalInProgress: {
            phase:
              handoff === 'promotion' || handoff === 'commit'
                ? 'shared-publication'
                : 'full-rebuild',
            startedAt: 3,
            toWriteCount: 0,
            writePlan: handoff === 'promotion' ? undefined : 'staging',
            stagedSwap: { version: 1, id, inputs },
          },
        }),
      );
      if (replacement && handoff !== 'recovery') await installLinkedStage(staged, live, retained);
      if (mode.endsWith('reclaim')) {
        const writer = await acquireWriter();
        const operation = vi.fn(async () =>
          fs.readFile(native.open.mock.calls.at(-1)?.[1], 'utf8'),
        );
        try {
          native.open.mockImplementationOnce(async () => {
            if (mode !== 'premature reclaim')
              await writeFileAtomic(primary, JSON.stringify(receipt(3)));
            await fs.unlink(retained);
            throw Object.assign(new Error('Removed predecessor'), { code: 'ENOENT' });
          });
          const result = adapter.withLbugDb(live, operation, options, owner);
          if (mode === 'premature reclaim') {
            await expect(result).rejects.toThrow();
            expect(operation).not.toHaveBeenCalled();
          } else {
            await expect(result).resolves.toBe(handoff === 'recovery' ? 'D' : 'C');
            expect(operation).toHaveBeenCalledTimes(1);
            expect(native.open.mock.calls.at(-1)?.[1]).toBe(live);
          }
          expect(native.open.mock.calls[first ? 1 : 0]?.[1]).toBe(retained);
        } finally {
          writer.release();
        }
        return;
      }
      const replace = async () => {
        await fs.writeFile(path.join(slot, 'other'), 'Z');
        await fs.rename(path.join(slot, 'other'), retained);
      };
      if (mode === 'missing') await fs.unlink(retained);
      if (mode === 'extra link') await fs.link(retained, path.join(slot, 'extra'));
      if (mode === 'sidecar') await fs.writeFile(retained + '.wal', 'pending');
      if (mode === 'replaced') await replace();
      if (mode === 'replaced during probe')
        native.open.mockImplementationOnce(async () => {
          const candidate = await open();
          candidate.conn.query.mockImplementationOnce(async () => {
            await replace();
            return { getAll: async () => [], close() {} };
          });
          return candidate;
        });
      if (mode !== 'cold' && mode !== 'warm') {
        const operation = vi.fn(noop);
        await expect(adapter.withLbugDb(live, operation, options, owner)).rejects.toThrow();
        expect(operation).not.toHaveBeenCalled();
        expect(native.open).toHaveBeenCalledTimes(mode === 'replaced during probe' ? 1 : 0);
        return;
      }
      const second = await visit();
      expect(second).not.toBe(first);
      expect(native.open.mock.calls.at(-1)?.[1]).toBe(retained);
      expect(native.open.mock.calls.at(-1)?.[2]?.readOnly).toBe(true);
      expect(await visit()).toBe(second);
      expect(native.open).toHaveBeenCalledTimes(first ? 2 : 1);
      await fs.unlink(retained);
      expect(await visit()).toBe(second);
      if (!replacement) await fs.writeFile(live, 'C');
      await writeFileAtomic(primary, JSON.stringify(receipt(3)));
      expect(await visit()).not.toBe(second);
      expect(native.open.mock.calls.at(-1)?.[1]).toBe(live);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it
    .skipIf(process.platform === 'win32')
    .each([
      'warm',
      'cold',
      'warm before marker',
      'cold before marker',
      'warm before each phase',
      'cold before consecutive writers',
      'warm before receipt read',
      'cold before receipt read',
      'warm before receipt read interrupted',
      'cold before receipt read interrupted',
      'cold before receipt read consecutive writers',
      'warm before receipt read and commit during capture',
      'cold before receipt read and commit during capture',
      'warm before receipt read and commit during retention',
      'cold before receipt read and commit during retention',
      'cold before receipt read and commit during capture consecutive writers',
    ])(
    'selects one completed graph when a single swap advances twice during open (%s)',
    async (mode) => {
      const identities = await import('../../src/core/lbug/db-identity.js');
      const { captureSwapInputs, statDbIdentity } = identities;
      const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
      const receipt = { repoPath: owner.path, storagePath: root };
      const readGraph = vi.fn(async () => adapter.getDatabase());
      const query = () =>
        adapter.withLbugDb(dbPath, readGraph, { readOnly: true, skipFts: true }, owner);
      await writeMeta({ ...receipt, indexedAt: new Date(1).toISOString() });
      const first = mode.startsWith('warm') ? await query() : undefined;
      readGraph.mockClear();
      await writeFileAtomic(dbPath, 'published B');
      const id = randomUUID();
      const staged = dbPath + '.staging.' + id;
      const previous = staged + '.previous';
      await fs.writeFile(staged, 'replacement C');
      await fs.link(dbPath, previous);
      const inputs = await captureSwapInputs(staged, dbPath, true);
      expect(inputs).toBeDefined();
      const published = { ...receipt, indexedAt: new Date(2).toISOString() };
      const mark = () =>
        writeFileAtomic(
          path.join(root, 'gitnexus.json'),
          JSON.stringify({
            ...published,
            incrementalInProgress: {
              phase: 'full-rebuild',
              startedAt: 3,
              toWriteCount: 0,
              writePlan: 'staging',
              stagedSwap: { version: 1, id, inputs },
            },
          }),
        );
      const consecutive = mode.endsWith('consecutive writers');
      const interrupted = mode.endsWith('interrupted');
      const duringSelection = mode.includes('receipt read');
      const consume = mode.includes('commit during capture');
      const retire = mode.includes('commit during retention');
      const allPhases = mode.endsWith('each phase') || (consecutive && !duringSelection);
      if (mode.includes('before')) await writeMeta(published);
      else await mark();
      const locks = await import('../../src/storage/analysis-slot-lock.js');
      const writer = await acquireWriter();
      const gate = duringSelection ? vi.spyOn(locks, 'acquireAnalysisSlotLock') : undefined;
      const sample = duringSelection ? vi.spyOn(identities, 'statDbIdentity') : undefined;
      const capture = consume || retire ? vi.spyOn(identities, 'captureSwapInputs') : undefined;
      const complete = await open();
      const latest = consecutive ? await open() : undefined;
      try {
        if (allPhases)
          native.open.mockImplementationOnce(async () => {
            const candidate = await open();
            await mark();
            return candidate;
          });
        const commit = async () => {
          await writeFileAtomic(
            path.join(root, 'gitnexus.json'),
            JSON.stringify({ ...receipt, indexedAt: new Date(4).toISOString() }),
          );
          await fs.unlink(previous);
        };
        if (capture)
          capture.mockImplementation(async (...args) => {
            // The stage or the retained file can disappear as its receipt is
            // being checked, before a native handle is even opened.
            if (gate?.mock.calls.length === (consume ? 2 : 3)) {
              capture.mockRestore();
              if (consume) await fs.rename(staged, dbPath);
              await commit();
            }
            return captureSwapInputs(...args);
          });
        const advance = () => {
          if (!consume)
            native.open.mockImplementationOnce(async () => {
              const candidate = await open();
              if (mode.endsWith('before marker')) await mark();
              await installLinkedStage(staged, dbPath);
              return candidate;
            });
          if (!capture)
            native.open.mockImplementationOnce(async () => {
              if (interrupted) return complete;
              const candidate = await open();
              await commit();
              return candidate;
            });
          native.open.mockImplementationOnce(async () => {
            if (consecutive) {
              await writeFileAtomic(dbPath, 'later publication');
              await writeFileAtomic(
                path.join(root, 'gitnexus.json'),
                JSON.stringify({
                  ...receipt,
                  indexedAt: new Date(5).toISOString(),
                }),
              );
            }
            return complete;
          });
          if (latest) native.open.mockResolvedValueOnce(latest);
        };
        if (sample) {
          // Install the receipt after sampling clean metadata, just before
          // validation. Rename on the next selection's native probe.
          let marked = false;
          sample.mockImplementation(async (file) => {
            const identity = await statDbIdentity(file);
            if (file === path.join(root, 'gitnexus.json')) {
              if (!marked && gate?.mock.calls.length === 1) {
                await mark();
                marked = true;
              } else if (gate?.mock.calls.length === 2) {
                sample.mockRestore();
                advance();
              }
            }
            return identity;
          });
        } else advance();
        if (latest) {
          expect(await query()).toBe(latest.db);
          expect(await fs.readFile(dbPath, 'utf8')).toBe('later publication');
          expect(native.open.mock.calls.at(-1)?.[1]).toBe(dbPath);
          expect(complete.conn.close).toHaveBeenCalledOnce();
          expect(complete.db.close).toHaveBeenCalledOnce();
          expect(native.open).toHaveBeenCalledTimes(consume ? 2 : duringSelection ? 4 : 5);
          if (gate) expect(gate).toHaveBeenCalledTimes(consume ? 4 : 5);
          expect(readGraph).toHaveBeenCalledOnce();
          return;
        }
        const selected = await query();
        expect(selected).not.toBe(first);
        expect(selected).toBe(complete.db);
        expect(native.open.mock.calls.slice(first ? 1 : 0).map(([, file]) => file)).toEqual([
          ...(allPhases ? [dbPath] : []),
          ...(consume ? [] : [dbPath]),
          ...(capture ? [] : [previous]),
          ...(interrupted ? [] : [dbPath]),
        ]);
        if (gate) expect(gate).toHaveBeenCalledTimes(interrupted || consume ? 3 : 4);
        if (interrupted) expect(await fs.readFile(previous, 'utf8')).toBe('published B');
        expect(readGraph).toHaveBeenCalledTimes(1);
      } finally {
        capture?.mockRestore();
        sample?.mockRestore();
        gate?.mockRestore();
        writer.release();
        native.open.mockReset();
      }
    },
  );

  it.skipIf(process.platform === 'win32').each(['pending', 'completed'])(
    'opens the right graph when rename consumes the stage during a cold read (%s)',
    async (mode) => {
      const identities = await import('../../src/core/lbug/db-identity.js');
      const capture = identities.captureSwapInputs;
      const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
      const id = randomUUID();
      const staged = dbPath + '.staging.' + id;
      const previous = staged + '.previous';
      await fs.writeFile(staged, 'replacement graph');
      await fs.link(dbPath, previous);
      const inputs = await capture(staged, dbPath, true);
      expect(inputs).toBeDefined();
      await writeMeta({
        repoPath: owner.path,
        storagePath: root,
        indexedAt: new Date(1).toISOString(),
        incrementalInProgress: {
          phase: 'full-rebuild',
          startedAt: 2,
          toWriteCount: 0,
          writePlan: 'staging',
          stagedSwap: { version: 1, id, inputs },
        },
      });
      const writer = await acquireWriter();
      const before = vi
        .spyOn(identities, 'captureSwapInputs')
        .mockImplementationOnce(async (...args) => {
          await installLinkedStage(staged, dbPath);
          if (mode === 'completed') {
            await writeFileAtomic(
              path.join(root, 'gitnexus.json'),
              JSON.stringify({ indexedAt: new Date(3).toISOString() }),
            );
            await fs.unlink(previous);
          }
          return capture(...args);
        });
      const readFile = vi.fn(async () => fs.readFile(native.open.mock.calls.at(-1)?.[1], 'utf8'));
      try {
        const value = await adapter.withLbugDb(
          dbPath,
          readFile,
          { readOnly: true, skipFts: true },
          owner,
        );
        expect(value).toBe(mode === 'pending' ? 'first' : 'replacement graph');
        expect(await fs.readFile(dbPath, 'utf8')).toBe('replacement graph');
        expect(readFile).toHaveBeenCalledTimes(1);
        expect(native.open.mock.calls.at(-1)?.[1]).toBe(mode === 'pending' ? previous : dbPath);
      } finally {
        before.mockRestore();
        writer.release();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects a file replaced between checking the graph and retaining its link',
    async () => {
      const { captureSwapInputs } = await import('../../src/core/lbug/db-identity.js');
      const staged = dbPath + '.staging.' + randomUUID();
      await fs.writeFile(staged, 'replacement');
      const checked = await captureSwapInputs(staged, dbPath);
      expect(checked).toBeDefined();
      await fs.writeFile(dbPath + '.other', 'other');
      await fs.rename(dbPath + '.other', dbPath);
      await fs.link(dbPath, staged + '.previous');
      expect(await captureSwapInputs(staged, dbPath, true, checked)).toBeUndefined();
    },
  );

  it
    .skipIf(process.platform === 'win32')
    .each([
      'exit flush',
      'recovery exit flush',
      'replaced stage',
      'resized stage',
      'aliased stage',
      'changed predecessor',
    ])('checks both inputs after a rejected rename and rollback (%s)', async (mode) => {
    const { captureSwapInputs } = await import('../../src/core/lbug/db-identity.js');
    const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
    const id = randomUUID();
    const source = mode === 'recovery exit flush' ? randomUUID() : id;
    const staged = dbPath + '.staging.' + source;
    const previous = dbPath + '.staging.' + id + '.previous';
    await fs.writeFile(staged, 'next');
    await fs.link(dbPath, previous);
    const prior = await fs.stat(dbPath, { bigint: true });
    if (source !== id)
      await vi.waitFor(async () => {
        await fs.writeFile(staged, 'next');
        expect((await fs.stat(staged, { bigint: true })).mtimeNs).toBeGreaterThan(prior.ctimeNs);
      });
    let inputs = await captureSwapInputs(staged, dbPath, true, undefined, previous);
    if (!inputs) throw new Error('Missing link receipt');
    if (source !== id) inputs = inputs.replace('linked:', 'linked:' + source + ':');
    await writeMeta({
      repoPath: owner.path,
      storagePath: root,
      indexedAt: new Date(1).toISOString(),
      incrementalInProgress: {
        phase: 'full-rebuild',
        startedAt: 2,
        toWriteCount: 0,
        writePlan: 'staging',
        stagedSwap: { version: 1, id, inputs },
      },
    });
    const stage = await fs.stat(staged, { bigint: true });
    await vi.waitFor(async () => {
      await fs.writeFile(staged, 'exit');
      const current = await fs.stat(staged, { bigint: true });
      expect(current.mtimeNs).toBeGreaterThan(prior.ctimeNs);
      expect(current.mtimeNs).toBeGreaterThan(stage.mtimeNs);
    });
    if (mode === 'replaced stage') await writeFileAtomic(staged, 'exit');
    if (mode === 'resized stage') await fs.appendFile(staged, '!');
    if (mode === 'aliased stage') await fs.link(staged, staged + '.other');
    if (mode === 'changed predecessor') await fs.writeFile(dbPath, 'other');
    const get = vi.fn(async () => fs.readFile(native.open.mock.calls.at(-1)?.[1], 'utf8'));
    const read = adapter.withLbugDb(dbPath, get, { readOnly: true, skipFts: true }, owner);
    if (mode.endsWith('exit flush')) {
      await expect(read).resolves.toBe('first');
      expect(native.open.mock.calls.at(-1)?.[1]).toBe(dbPath);
    } else {
      await expect(read).rejects.toThrow();
      expect(native.open).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a retained graph rewritten after the swap with restored size and mtime',
    async () => {
      const { captureSwapInputs, captureRetainedSwap } =
        await import('../../src/core/lbug/db-identity.js');
      const staged = dbPath + '.staging.' + randomUUID();
      const retained = staged + '.previous';
      await fs.utimes(dbPath, 12, 12);
      await fs.link(dbPath, retained);
      await fs.writeFile(staged, 'replacement');
      const inputs = await captureSwapInputs(staged, dbPath, true);
      if (!inputs) throw new Error('Missing link receipt');
      await fs.rename(staged, dbPath);
      const installed = await fs.stat(dbPath, { bigint: true });
      await vi.waitFor(async () => {
        await fs.writeFile(retained, 'other');
        await fs.utimes(retained, 12, 12);
        expect((await fs.stat(retained, { bigint: true })).ctimeNs).not.toBe(installed.ctimeNs);
      });
      expect(await captureRetainedSwap(staged, dbPath, inputs)).toBeUndefined();
    },
  );

  it.skipIf(process.platform === 'win32')(
    'does not treat a later metadata change on the replacement as a CLI flush',
    async () => {
      const { captureSwapInputs, captureRetainedSwap } =
        await import('../../src/core/lbug/db-identity.js');
      const staged = dbPath + '.staging.' + randomUUID();
      await fs.link(dbPath, staged + '.previous');
      await fs.writeFile(staged, 'next');
      await fs.utimes(staged, 12, 12);
      const inputs = await captureSwapInputs(staged, dbPath, true);
      if (!inputs) throw new Error('Missing link receipt');
      await fs.rename(staged, dbPath);
      const retained = await fs.stat(staged + '.previous', { bigint: true });
      await vi.waitFor(async () => {
        await fs.utimes(dbPath, 12, 12);
        expect((await fs.stat(dbPath, { bigint: true })).ctimeNs).toBeGreaterThan(retained.ctimeNs);
      });
      expect(await captureRetainedSwap(staged, dbPath, inputs)).toBeUndefined();
    },
  );

  it.skipIf(process.platform === 'win32')(
    'keeps the old graph readable when the CLI flushes its replacement again on exit',
    async () => {
      const { captureSwapInputs, captureRetainedSwap } =
        await import('../../src/core/lbug/db-identity.js');
      const staged = dbPath + '.staging.' + randomUUID();
      await fs.link(dbPath, staged + '.previous');
      await fs.writeFile(staged, 'next');
      const inputs = await captureSwapInputs(staged, dbPath, true);
      if (!inputs) throw new Error('Missing link receipt');
      await fs.rename(staged, dbPath);
      const retained = await fs.stat(staged + '.previous', { bigint: true });
      await vi.waitFor(async () => {
        await fs.writeFile(dbPath, 'exit');
        expect((await fs.stat(dbPath, { bigint: true })).mtimeNs).toBeGreaterThan(retained.ctimeNs);
      });
      expect(await captureRetainedSwap(staged, dbPath, inputs)).toBeDefined();
    },
  );

  it.each(['read', 'worker', 'writer held', 'metadata only'])(
    'checks a dated legacy receipt when both file identities repeat (%s)',
    async (mode) => {
      const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
      const options = { readOnly: true, skipFts: true };
      const visit = () =>
        adapter.withLbugDb(dbPath, async () => adapter.getDatabase(), options, owner);
      const receipt = (version: number) => ({ indexedAt: new Date(version).toISOString() });
      const primary = path.join(root, 'gitnexus.json');
      await writeMeta(receipt(1));
      const first = await visit();
      const identities = await import('../../src/core/lbug/db-identity.js');
      const stat = identities.statDbIdentity;
      const file = await stat(dbPath);
      const metadata = await stat(primary);
      const changed = mode !== 'metadata only';
      if (changed) await fs.writeFile(dbPath, 'other');
      await writeFileAtomic(primary, JSON.stringify({ ...receipt(changed ? 2 : 1), stats: {} }));
      const pin = vi
        .spyOn(identities, 'statDbIdentity')
        .mockImplementation(async (candidate) =>
          candidate === dbPath ? file : candidate === primary ? metadata : stat(candidate),
        );
      const writer = mode === 'writer held' ? await acquireWriter() : undefined;
      try {
        if (mode === 'worker')
          await adapter.closeReaderAfterAnalysis(async () => ({ owner, skipFts: true }));
        const current = mode === 'worker' ? adapter.getDatabase() : await visit();
        if (changed) expect(current).not.toBe(first);
        else expect(current).toBe(first);
        expect(await visit()).toBe(current);
        expect(native.open).toHaveBeenCalledTimes(changed ? 2 : 1);
      } finally {
        writer?.release();
        pin.mockRestore();
      }
    },
  );

  it.each(['warm', 'cold', 'still missing', 'interrupted', 'failed retry'])(
    'rechecks a retired generation when its native open fails (%s)',
    async (mode) => {
      const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
      const options = { readOnly: true, skipFts: true };
      const get = async () => adapter.getDatabase();
      const first = await publishIn(root, 'a'.repeat(32));
      const held =
        mode === 'cold' ? undefined : await adapter.withLbugDb(first, get, options, owner);
      const second = await publishIn(root, 'b'.repeat(32));
      const writer = await acquireWriter();
      try {
        let latest: string | undefined;
        native.open.mockImplementationOnce(async () => {
          if (mode !== 'still missing') {
            latest = await publishIn(root, 'c'.repeat(32));
            if (mode === 'interrupted')
              await writeMeta({
                graphPath: path.basename(latest),
                incrementalInProgress: { startedAt: 3 },
              });
          }
          await fs.unlink(second);
          throw Object.assign(new Error('No such file or directory'), { code: 'ENOENT' });
        });
        if (mode === 'failed retry') native.open.mockRejectedValueOnce(new Error('second failed'));
        const operation = vi.fn(get);
        const result = adapter.withLbugDb(second, operation, options, owner);
        if (mode === 'still missing') {
          await expect(result).rejects.toThrow();
          expect(operation).not.toHaveBeenCalled();
          return;
        }
        if (mode === 'failed retry') {
          await expect(result).rejects.toThrow('second failed');
          expect(operation).not.toHaveBeenCalled();
          expect(await adapter.withLbugDb(second, operation, options, owner)).not.toBe(held);
          expect(operation).toHaveBeenCalledTimes(1);
          return;
        }
        const current = await result;
        expect(operation).toHaveBeenCalledTimes(1);
        if (mode === 'interrupted') expect(current).toBe(held);
        else {
          expect(current).not.toBe(held);
          expect(native.open.mock.calls.at(-1)?.[1]).toBe(latest);
        }
        expect(native.open).toHaveBeenCalledTimes(
          mode === 'cold' || mode === 'interrupted' ? 2 : 3,
        );
      } finally {
        writer.release();
      }
    },
  );

  it.each(['new file', 'same file'])(
    'binds metadata to the retained native reader after a failed refresh (%s)',
    async (mode) => {
      const owner = { name: 'project', path: path.join(root, 'checkout'), storagePath: root };
      const { loadMeta } = await import('../../src/storage/repo-meta.js');
      const matches = (file: string) =>
        adapter.withLbugDb(
          file,
          async () => adapter.readerMatchesPublication(file, await loadMeta(root)),
          { readOnly: true, skipFts: true },
          owner,
        );
      const first = await publishIn(root, 'a'.repeat(32));
      expect(await matches(first)).toBe(true);
      const second = mode === 'new file' ? await publishIn(root, 'b'.repeat(32)) : first;
      if (second === first)
        await writeMeta({
          graphPath: path.basename(first),
          graphGeneration: { version: 1, id: 'b'.repeat(32) },
        });
      native.open.mockRejectedValueOnce(new Error('transient read-only open failure'));
      await expect(matches(second)).rejects.toThrow('transient read-only open failure');
      expect(adapter.readerMatchesPublication(second, await loadMeta(root))).toBe(false);
      expect(await matches(second)).toBe(true);
      expect(native.open).toHaveBeenCalledTimes(3);
    },
  );

  it('lets a running read finish before it reopens', async () => {
    const order: string[] = [];
    let finish = () => {};
    let started = () => {};
    const running = new Promise<void>((resolve) => (started = resolve));
    const slow = read(async () => {
      started();
      await new Promise<void>((resolve) => (finish = resolve));
      order.push('read finished');
    });
    await running;
    const first = await native.open.mock.results[0].value;
    first.conn.close.mockImplementationOnce(async () => {
      order.push('closed');
    });
    await fs.writeFile(dbPath, 'second index');
    const next = read(async () => {
      order.push('next read');
    });
    expect(first.conn.close).not.toHaveBeenCalled();

    finish();
    await Promise.all([slow, next]);
    expect(order).toEqual(['read finished', 'closed', 'next read']);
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
