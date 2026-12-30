import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  fts: vi.fn(),
  vector: vi.fn(),
  threads: vi.fn(),
  connections: [] as Array<{ close: ReturnType<typeof vi.fn> }>,
}));
vi.mock('@ladybugdb/core', () => ({
  default: {
    Connection: class {
      close = vi.fn(async () => {});
      setMaxNumThreadForExec = mocks.threads;
      constructor() {
        mocks.connections.push(this);
      }
      async query() {
        return { getAll: async () => [], close: async () => {} };
      }
    },
  },
}));
vi.mock('../../src/core/lbug/lbug-adapter.js', () => ({
  isReadOnlyDbError: () => false,
  loadFTSExtension: mocks.fts,
  loadVectorExtension: mocks.vector,
}));
vi.mock('../../src/core/lbug/lbug-config.js', async (original) => ({
  ...(await original<typeof import('../../src/core/lbug/lbug-config.js')>()),
  createLbugDatabase: mocks.create,
}));
import {
  acquireVectorReader,
  closeLbug,
  initLbug,
  isLbugReady,
  getMaxResidentRepos,
  pinRepo,
  ensureVectorExtension,
} from '../../src/core/lbug/pool-adapter.js';

let directory: string;
const options = { kind: 'vector' as const, bufferPoolBytes: 64 * 1024 * 1024, threads: 2 };
async function file(name: string) {
  const target = path.join(directory, name);
  await fs.writeFile(target, 'fixture');
  return target;
}
beforeEach(async () => {
  vi.clearAllMocks();
  mocks.connections.length = 0;
  mocks.create.mockImplementation(() => ({
    init: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  }));
  mocks.fts.mockResolvedValue(true);
  mocks.vector.mockResolvedValue(false);
  mocks.threads.mockResolvedValue(undefined);
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-vector-pool-'));
});
afterEach(async () => {
  await closeLbug();
  await fs.rm(directory, { recursive: true, force: true });
});

describe('vector pool isolation', () => {
  it('shares one native reservation across hard links until the last reader closes', async () => {
    const first = await file('first');
    const second = path.join(directory, 'second');
    await fs.link(first, second);
    await initLbug('first', first, options);
    await initLbug('second', second, options);
    expect(mocks.create).toHaveBeenCalledOnce();
    await ensureVectorExtension('first');
    await ensureVectorExtension('second');
    expect(mocks.vector).toHaveBeenCalledOnce();
    const database = mocks.create.mock.results[0].value;
    await closeLbug('first');
    expect(database.close).not.toHaveBeenCalled();
    expect(isLbugReady('second')).toBe(true);
    await closeLbug('second');
    expect(database.close).toHaveBeenCalledOnce();
    await initLbug('second', second, options);
    expect(mocks.create).toHaveBeenCalledTimes(2);
  });

  it('keeps independent files separate even when their bytes match', async () => {
    await initLbug('first', await file('first'), options);
    await initLbug('second', await file('second'), options);
    expect(mocks.create).toHaveBeenCalledTimes(2);
  });

  it('reopens a replaced vector path without closing a sibling on the previous inode', async () => {
    const first = await file('first');
    const second = path.join(directory, 'second');
    await fs.link(first, second);
    await initLbug('first', first, options);
    await initLbug('second', second, options);
    const original = mocks.create.mock.results[0].value;
    await fs.rename(await file('replacement'), second);
    expect(await initLbug('second', second, options)).toBe(true);
    expect(mocks.create).toHaveBeenCalledTimes(2);
    expect(original.close).not.toHaveBeenCalled();
    await closeLbug('first');
    expect(original.close).toHaveBeenCalledOnce();
    expect(isLbugReady('second')).toBe(true);
  });

  it('rejects a different reservation through another link to the same vectors', async () => {
    const first = await file('first');
    const second = path.join(directory, 'second');
    await fs.link(first, second);
    await initLbug('first', first, options);
    await expect(
      initLbug('second', second, { ...options, bufferPoolBytes: options.bufferPoolBytes * 2 }),
    ).rejects.toThrow('different resource reservation');
    expect(mocks.create).toHaveBeenCalledOnce();
  });

  it('retains a shared native handle when another reader fails to initialize', async () => {
    const first = await file('first');
    const second = path.join(directory, 'second');
    await fs.link(first, second);
    await initLbug('first', first, options);
    const database = mocks.create.mock.results[0].value;
    mocks.threads.mockRejectedValueOnce(new Error('thread configuration failed'));
    await expect(initLbug('second', second, options)).rejects.toThrow(
      'thread configuration failed',
    );
    expect(database.close).not.toHaveBeenCalled();
    expect(isLbugReady('first')).toBe(true);
    await initLbug('second', second, options);
    expect(mocks.create).toHaveBeenCalledOnce();
  });

  it('validates a new link before reusing an already open native handle', async () => {
    const first = await file('first');
    const second = path.join(directory, 'second');
    await fs.link(first, second);
    await initLbug('first', first, options);
    await fs.writeFile(second + '.wal', 'unfinished');
    await expect(initLbug('second', second, options)).rejects.toThrow('unfinished native writes');
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(isLbugReady('first')).toBe(true);
    expect(await fs.readFile(second + '.wal', 'utf8')).toBe('unfinished');
  });

  it('retains the graph-cache capacity while bounding vector residents independently', async () => {
    for (let i = 0; i < 5; i++) await initLbug(`graph-${i}`, await file(`graph-${i}`));
    for (let i = 0; i < 6; i++) await initLbug(`vector-${i}`, await file(`vector-${i}`), options);
    for (let i = 0; i < 5; i++) expect(isLbugReady(`graph-${i}`)).toBe(true);
    expect(isLbugReady('vector-0')).toBe(false);
    for (let i = 1; i < 6; i++) expect(isLbugReady(`vector-${i}`)).toBe(true);
    expect(mocks.fts).toHaveBeenCalledTimes(5);
    expect(mocks.threads).toHaveBeenCalledTimes(6 * 8);
    expect(mocks.create).toHaveBeenLastCalledWith(
      expect.anything(),
      path.join(directory, 'vector-5'),
      { readOnly: true, bufferPoolBytes: options.bufferPoolBytes },
    );
  });
  it('retains the actual reservation when its caller mutates an options object', async () => {
    const target = await file('vectors');
    const reservation = { ...options };
    await initLbug('vectors', target, reservation);
    reservation.bufferPoolBytes *= 2;
    await expect(initLbug('vectors', target, reservation)).rejects.toThrow(
      'different resource reservation',
    );
    expect(mocks.create).toHaveBeenCalledOnce();
  });
  it('closes an incompletely initialized native handle and permits a clean retry', async () => {
    const target = await file('vectors');
    mocks.threads.mockRejectedValueOnce(new Error('thread configuration failed'));
    await expect(initLbug('vectors', target, options)).rejects.toThrow(
      'thread configuration failed',
    );
    expect(mocks.create.mock.results[0].value.close).toHaveBeenCalledOnce();
    expect(mocks.connections[0].close).toHaveBeenCalledOnce();
    await initLbug('vectors', target, options);
    expect(mocks.create).toHaveBeenCalledTimes(2);
  });
  it('refuses uncheckpointed vector files without quarantining their sidecars', async () => {
    const target = await file('vectors');
    await fs.writeFile(target + '.wal', 'pending writes');
    await expect(initLbug('vectors', target, options)).rejects.toThrow('unfinished native writes');
    expect(mocks.create).not.toHaveBeenCalled();
    expect(await fs.readFile(target + '.wal', 'utf8')).toBe('pending writes');
  });
});

describe('adaptive vector reader reservations (#4807)', () => {
  const mib = 1024 * 1024;
  const small = { ...options, bufferPoolBytes: 102 * mib, aggregateBudgetBytes: 512 * mib };
  const large = { ...options, bufferPoolBytes: 204 * mib, aggregateBudgetBytes: 1024 * mib };
  const single = { ...options, aggregateBudgetBytes: options.bufferPoolBytes };

  it('leases the reopened reader before a competing open can evict it', async () => {
    const first = await file('first');
    const next = await file('next');
    await initLbug(first, first, single);
    await fs.rename(await file('replacement'), first);

    const opening = acquireVectorReader(first, single);
    const competing = initLbug(next, next, single);
    const release = await opening;
    try {
      await expect(competing).rejects.toThrow('Vector buffer pool');
      expect(mocks.create).toHaveBeenCalledTimes(2);
      expect(mocks.create.mock.results[0].value.close).toHaveBeenCalledOnce();
      expect(isLbugReady(first)).toBe(true);
    } finally {
      release();
    }
    await initLbug(next, next, single);
    expect(isLbugReady(first)).toBe(false);
  });

  it('defers a second replacement while an embedding still holds the reader', async () => {
    const first = await file('first');
    const release = await acquireVectorReader(first, single);
    try {
      await fs.rename(await file('replacement'), first);
      await expect(acquireVectorReader(first, single)).rejects.toThrow('previous generation');
      expect(mocks.create.mock.results[0].value.close).not.toHaveBeenCalled();
      expect(isLbugReady(first)).toBe(true);
    } finally {
      release();
    }
    await expect(initLbug(first, first, single)).resolves.toBe(true);
    expect(mocks.create.mock.results[0].value.close).toHaveBeenCalledOnce();
  });

  it('refuses a replaced reader until an outstanding native operation returns', async () => {
    const first = await file('first');
    await initLbug(first, first, single);
    let finish!: (loaded: boolean) => void;
    mocks.vector.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
    );
    const pending = ensureVectorExtension(first);
    try {
      await fs.rename(await file('replacement'), first);
      await expect(acquireVectorReader(first, single)).rejects.toThrow('previous generation');
      expect(mocks.create.mock.results[0].value.close).not.toHaveBeenCalled();
    } finally {
      finish(true);
      await pending;
    }
    const release = await acquireVectorReader(first, single);
    release();
    expect(mocks.create.mock.results[0].value.close).toHaveBeenCalledOnce();
  });

  it('charges a failed close until it succeeds and never reuses the closing handle', async () => {
    const first = await file('first');
    const alias = path.join(directory, 'alias');
    await fs.link(first, alias);
    const next = await file('next');
    await initLbug(first, first, single);
    const db = mocks.create.mock.results[0].value;
    db.close
      .mockRejectedValueOnce(new Error('first failure'))
      .mockRejectedValueOnce(new Error('retry failed'));
    await expect(initLbug(next, next, single)).rejects.toThrow('Vector buffer pool');
    expect(isLbugReady(first)).toBe(false);
    await expect(initLbug(alias, alias, large)).rejects.toThrow('Vector buffer pool');
    expect(isLbugReady(alias)).toBe(false);
    expect(mocks.create).toHaveBeenCalledOnce();
    await initLbug(next, next, single);
    expect(db.close).toHaveBeenCalledTimes(3);
    expect(mocks.create).toHaveBeenCalledTimes(2);
  });

  it('still counts a failed LRU close against the reader limit before budget admission', async () => {
    const limit = getMaxResidentRepos();
    const first = await file('first');
    const next = await file('next');
    const ample = { ...options, aggregateBudgetBytes: (limit + 1) * options.bufferPoolBytes };
    await initLbug(first, first, ample);
    const db = mocks.create.mock.results[0].value;
    db.close.mockRejectedValueOnce(new Error('close failed'));
    const releases = [];
    try {
      for (let i = 1; i < limit; i++) {
        releases.push(await acquireVectorReader(await file(String(i)), ample));
      }
      await expect(initLbug(next, next, ample)).rejects.toThrow('Vector buffer pool');
      expect(db.close).toHaveBeenCalledOnce();
      expect(mocks.create).toHaveBeenCalledTimes(limit);
      await initLbug(next, next, ample);
      expect(db.close).toHaveBeenCalledTimes(2);
      expect(isLbugReady(next)).toBe(true);
    } finally {
      for (const release of releases) release();
    }
  });

  it('keeps the reservation if prewarm rollback cannot close the database', async () => {
    const first = await file('first');
    const next = await file('next');
    const close = vi
      .fn(async () => {})
      .mockRejectedValueOnce(new Error('close failed'))
      .mockRejectedValueOnce(new Error('retry failed'));
    mocks.create.mockReturnValueOnce({ init: vi.fn(async () => {}), close });
    mocks.threads.mockRejectedValueOnce(new Error('prewarm failed'));
    await expect(initLbug(first, first, single)).rejects.toThrow('prewarm failed');
    await expect(initLbug(next, next, single)).rejects.toThrow('Vector buffer pool');
    expect(mocks.create).toHaveBeenCalledOnce();
    await initLbug(next, next, single);
    expect(close).toHaveBeenCalledTimes(3);
    expect(isLbugReady(next)).toBe(true);
  });

  it('serializes size changes with the first open and retains the reservation until the last link closes', async () => {
    const first = await file('first');
    const alias = path.join(directory, 'alias');
    await fs.link(first, alias);
    let signalStart: () => void;
    const started = new Promise<void>((resolve) => {
      signalStart = resolve;
    });
    let finish: () => void;
    const opening = new Promise<void>((resolve) => {
      finish = resolve;
    });
    mocks.create.mockImplementationOnce(() => ({
      init: async () => {
        signalStart();
        await opening;
      },
      close: vi.fn(async () => {}),
    }));
    const pending = initLbug(first, first, small);
    await started;
    const samePath = initLbug(first, first, large);
    const otherPath = initLbug(alias, alias, large);
    finish();
    await expect(Promise.all([pending, samePath, otherPath])).resolves.toEqual([true, false, true]);
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.create.mock.calls[0][2].bufferPoolBytes).toBe(small.bufferPoolBytes);

    await closeLbug(first);
    await expect(initLbug(alias, alias, large)).resolves.toBe(false);
    // The alias must advertise the actual reservation even for strict callers.
    await expect(
      initLbug(alias, alias, { ...options, bufferPoolBytes: large.bufferPoolBytes }),
    ).rejects.toThrow('different resource reservation');
    await expect(initLbug(alias, alias, { ...large, threads: 3 })).rejects.toThrow(
      'different resource reservation',
    );
    await closeLbug(alias);
    await initLbug(first, first, large);
    expect(mocks.create.mock.calls[1][2].bufferPoolBytes).toBe(large.bufferPoolBytes);
  });

  it('does not charge a failed open or retain its requested size', async () => {
    const target = await file('vectors');
    const failure = new Error('native open failed');
    mocks.create.mockImplementationOnce(() => ({
      init: async () => {
        throw failure;
      },
      // Ladybug waits on the same rejected initialization promise in close().
      close: vi.fn().mockRejectedValue(failure),
    }));
    await expect(initLbug(target, target, large)).rejects.toThrow('native open failed');
    await initLbug(target, target, { ...small, aggregateBudgetBytes: small.bufferPoolBytes });
    expect(mocks.create.mock.calls[1][2].bufferPoolBytes).toBe(small.bufferPoolBytes);
  });

  it('counts distinct pinned databases, allows hard links and graph queries, and recovers on release', async () => {
    const limit = getMaxResidentRepos();
    const readers = await Promise.all(Array.from({ length: limit }, (_, i) => file(String(i))));
    const alias = path.join(directory, 'alias');
    await fs.link(readers[0], alias);
    const next = await file('next');
    const releases = [...readers, alias, next].map(pinRepo);
    try {
      await Promise.all(readers.map((reader) => initLbug(reader, reader, small)));
      // The only idle path is the one we need to share. Even after a budget
      // cut, opening this link requires no additional native reservation.
      releases[0]();
      await initLbug(alias, alias, { ...small, aggregateBudgetBytes: small.bufferPoolBytes });
      await expect(initLbug(next, next, small)).rejects.toThrow('Vector buffer pool');
      expect(mocks.create).toHaveBeenCalledTimes(limit);
      await initLbug('graph', await file('graph'));
      releases[1]();
      await initLbug(next, next, small);
      expect(isLbugReady(readers[1])).toBe(false);
      for (const live of [alias, next, 'graph']) expect(isLbugReady(live)).toBe(true);
    } finally {
      for (const release of releases) release();
    }
  });

  it('charges actual bytes after a limit reduction and evicts idle readers even below the LRU target', async () => {
    const first = await file('first');
    const second = await file('second');
    const budget = { ...small, aggregateBudgetBytes: large.bufferPoolBytes };
    const release = pinRepo(first);
    try {
      await initLbug(first, first, large);
      await expect(initLbug(first, first, budget)).resolves.toBe(false);
      await expect(initLbug(second, second, budget)).rejects.toThrow('Vector buffer pool');
      expect(mocks.create).toHaveBeenCalledOnce();
    } finally {
      release();
    }
    await initLbug(second, second, budget);
    expect(isLbugReady(first)).toBe(false);
  });
});
