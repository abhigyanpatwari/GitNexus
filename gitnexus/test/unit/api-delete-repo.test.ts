/**
 * DELETE /api/repo on local and shared-store checkout slots (#3374).
 *
 * The handler must remove the slot the way `gitnexus remove` does: the
 * checkout's `store.json` pointer and the registry entry go under the slot's
 * index lock. When an analyze holds that lock the handler answers 409 and
 * leaves the entry registered, instead of swallowing the failure and
 * reporting `{deleted}`.
 *
 * Boots createServer like analyze-delete-api.test.ts (mocked listen, no
 * LadybugDB/MCP); the registry and storage are real, under a temp
 * GITNEXUS_HOME.
 */
import express from 'express';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as gitClone from '../../src/core/git-clone.js';
import type { JobManager } from '../../src/server/analyze-job.js';
import { acquireIndexLock, IndexLockTimeoutError } from '../../src/storage/index-lock.js';
import { requireDeletableStoragePath } from '../../src/storage/storage-resolver.js';
import {
  readRegistry,
  registerRepo,
  unregisterRepo,
  type RegistryEntry,
} from '../../src/storage/repo-manager.js';
import { SHARED_STORE_POINTER } from '../../src/storage/shared-store.js';
import {
  removeCheckoutStorage,
  writeSharedStorePointer,
} from '../../src/storage/shared-store-lifecycle.js';
import { createTempDir } from '../helpers/test-db.js';

const captured = vi.hoisted(() => ({
  managers: [] as JobManager[],
  retire: vi.fn((_owner: unknown, remove: () => Promise<void>) => remove()),
}));

// Deletability policy is covered by storage-resolver tests; here the slot is
// taken as deletable so the handler's own removal path is what runs.
vi.mock('../../src/storage/storage-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/storage/storage-resolver.js')>()),
  requireDeletableStoragePath: vi.fn(async (entry: { storagePath: string }) => entry.storagePath),
}));
vi.mock('../../src/core/lbug/lbug-adapter.js', () => ({
  withRepositoryRemoval: captured.retire,
  withLbugDb: vi.fn(),
  executeQuery: vi.fn(async () => []),
  executePrepared: vi.fn(async () => []),
  executeWithReusedStatement: vi.fn(async () => []),
  streamQuery: vi.fn(async () => 0),
  flushWAL: vi.fn(),
  closeLbug: vi.fn(),
  isReadOnlyDbError: vi.fn(() => false),
}));
vi.mock('../../src/core/search/bm25-index.js', () => ({ searchFTSFromLbug: vi.fn() }));
vi.mock('../../src/mcp/local/local-backend.js', () => ({
  LocalBackend: class {
    async init() {
      return true;
    }
  },
}));
vi.mock('../../src/server/mcp-http.js', () => ({
  installServeMcpAuth: vi.fn(),
  mountMCPEndpoints: vi.fn(async () => vi.fn()),
}));
vi.mock('../../src/server/upload-sweep.js', () => ({ sweepStaleUploads: vi.fn(async () => {}) }));
vi.mock('../../src/server/update-controller.js', () => ({
  createServeUpdateController: vi.fn(() => ({ stop: vi.fn() })),
  bindServeUpdateControllerLifecycle: vi.fn(),
  buildServerInfo: vi.fn(),
}));
vi.mock('../../src/server/grep-scan.js', () => ({
  runGrepScanInWorker: vi.fn(async () => ({ results: [], timedOut: false })),
}));
vi.mock('../../src/server/sse-progress.js', () => ({ mountSSEProgress: vi.fn() }));
vi.mock('../../src/server/analyze-job.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/analyze-job.js')>();
  return {
    ...actual,
    JobManager: class extends actual.JobManager {
      constructor() {
        super();
        captured.managers.push(this);
      }
    },
  };
});

import { createServer } from '../../src/server/api.js';

interface HandlerResponse {
  statusCode: number;
  body: unknown;
  status(code: number): HandlerResponse;
  json(body: unknown): HandlerResponse;
}

interface RouteLayer {
  route?: {
    path: string;
    methods?: Record<string, boolean>;
    stack: Array<{ handle: (req: unknown, res: HandlerResponse) => Promise<void> }>;
  };
}

let app: express.Express;
const events = ['SIGINT', 'SIGTERM', 'uncaughtException', 'unhandledRejection'] as const;
const originalListeners = new Map(events.map((event) => [event, process.listeners(event)]));
const saved = {
  home: process.env.GITNEXUS_HOME,
  backend: process.env.GITNEXUS_INDEX_LOCK_BACKEND,
  lockTimeout: process.env.GITNEXUS_INDEX_LOCK_TIMEOUT_MS,
};

const restoreEnv = (name: string, value: string | undefined): void => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

beforeAll(async () => {
  const listen = vi.spyOn(express.application, 'listen').mockImplementation(function (
    this: express.Express,
    ...args: unknown[]
  ) {
    app = this;
    queueMicrotask(args.at(-1) as () => void);
    return new EventEmitter() as ReturnType<express.Express['listen']>;
  });
  try {
    await createServer(0);
  } finally {
    listen.mockRestore();
  }
});

afterAll(() => {
  for (const manager of captured.managers) manager.dispose();
  for (const event of events) {
    for (const listener of process.listeners(event)) {
      if (!originalListeners.get(event)?.includes(listener)) {
        process.removeListener(event, listener);
      }
    }
  }
});

const invokeDeleteRepo = async (repo: string): Promise<HandlerResponse> => {
  const layer = (app.router.stack as unknown as RouteLayer[]).find(
    (item) => item.route?.path === '/api/repo' && item.route.methods?.delete,
  );
  const handler = layer?.route?.stack.at(-1)?.handle;
  expect(handler, 'DELETE /api/repo').toBeDefined();
  const res: HandlerResponse = {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  await handler?.({ query: { repo }, body: {} }, res);
  return res;
};

describe('DELETE /api/repo (#3374)', () => {
  let home: Awaited<ReturnType<typeof createTempDir>>;
  let checkout: string;
  let slot: string;

  beforeEach(async () => {
    captured.retire.mockClear();
    home = await createTempDir('gitnexus-test-delete-repo-');
    const root = await fs.realpath(home.dbPath);
    process.env.GITNEXUS_HOME = path.join(root, 'home');
    // A held lock must fail fast, not wait out the 10-minute default.
    process.env.GITNEXUS_INDEX_LOCK_TIMEOUT_MS = '200';
    checkout = path.join(root, 'checkout');
    const key = 'store-key';
    slot = path.join(process.env.GITNEXUS_HOME, 'stores', key, 'checkouts', 'slot-a');
    await fs.mkdir(checkout, { recursive: true });
    await fs.mkdir(slot, { recursive: true });
    await fs.writeFile(path.join(slot, 'gitnexus.json'), '{}\n');
    await writeSharedStorePointer(checkout, { key, checkoutSlot: slot });
    const entry: RegistryEntry = {
      name: 'checkout',
      path: checkout,
      storagePath: slot,
      indexedAt: '2026-01-01T00:00:00.000Z',
      lastCommit: 'abc123',
    };
    await fs.writeFile(
      path.join(process.env.GITNEXUS_HOME, 'registry.json'),
      `${JSON.stringify([entry], null, 2)}\n`,
    );
  });

  afterEach(async () => {
    restoreEnv('GITNEXUS_HOME', saved.home);
    restoreEnv('GITNEXUS_INDEX_LOCK_BACKEND', saved.backend);
    restoreEnv('GITNEXUS_INDEX_LOCK_TIMEOUT_MS', saved.lockTimeout);
    await home.cleanup();
  });

  const registerFlat = async (missing = false) => {
    const local = path.join(path.dirname(checkout), 'local');
    const storagePath = path.join(local, '.gitnexus');
    await fs.mkdir(local);
    if (!missing) {
      await fs.mkdir(storagePath);
      await fs.writeFile(path.join(storagePath, 'lbug'), 'complete');
    }
    const entry: RegistryEntry = {
      name: 'local',
      path: local,
      storagePath,
      indexedAt: '2026-01-01T00:00:00.000Z',
      lastCommit: 'abc123',
    };
    await fs.writeFile(
      path.join(path.dirname(checkout), 'home', 'registry.json'),
      JSON.stringify([entry]),
    );
    return storagePath;
  };

  it('recovers an interrupted file-lock write before flat removal', async () => {
    process.env.GITNEXUS_INDEX_LOCK_BACKEND = 'file';
    const directory = await registerFlat();
    await fs.writeFile(path.join(directory, 'analyze.lock'), '{"pid":');
    expect((await invokeDeleteRepo('local')).statusCode).toBe(200);
    expect(existsSync(directory)).toBe(false);
    expect(await readRegistry()).toEqual([]);
  });

  it('refuses a busy flat index before retiring readers and allows a retry', async () => {
    const directory = await registerFlat();
    const writer = await acquireIndexLock(directory, { sweep: false });
    const stage = path.join(directory, 'lbug.staging.6f096256-8302-44e0-8df2-162c4f65d5c0');
    try {
      await fs.writeFile(stage, 'building');
      expect((await invokeDeleteRepo('local')).statusCode).toBe(409);
      expect(captured.retire).not.toHaveBeenCalled();
      expect(await fs.readFile(path.join(directory, 'lbug'), 'utf8')).toBe('complete');
      expect(await fs.readFile(stage, 'utf8')).toBe('building');
      expect(await readRegistry()).toMatchObject([{ storagePath: directory }]);
    } finally {
      writer.release();
    }
    expect((await invokeDeleteRepo('local')).statusCode).toBe(200);
    expect(captured.retire).toHaveBeenCalledOnce();
    expect(existsSync(directory)).toBe(false);
    expect(await readRegistry()).toEqual([]);
  });

  it.each(['reader retirement', 'file removal'])(
    'releases a flat slot and keeps its registration when %s fails',
    async (failure) => {
      const directory = await registerFlat();
      const stage = path.join(directory, 'lbug.staging.6f096256-8302-44e0-8df2-162c4f65d5c0');
      await fs.writeFile(stage, 'staged');
      captured.retire.mockImplementationOnce(async (_, remove) => {
        if (failure === 'reader retirement') throw new Error('reader busy');
        const rm = vi.spyOn(fs, 'rm').mockRejectedValueOnce(new Error('file busy'));
        try {
          await remove();
        } finally {
          rm.mockRestore();
        }
      });
      expect((await invokeDeleteRepo('local')).statusCode).toBe(500);
      expect(await fs.readFile(path.join(directory, 'lbug'), 'utf8')).toBe('complete');
      expect(await fs.readFile(stage, 'utf8')).toBe('staged');
      expect(await readRegistry()).toMatchObject([{ storagePath: directory }]);
      expect((await invokeDeleteRepo('local')).statusCode).toBe(200);
      expect(existsSync(directory)).toBe(false);
    },
  );

  it('unregisters missing flat storage without creating it to acquire a lock', async () => {
    const directory = await registerFlat(true);
    captured.retire.mockImplementationOnce(async (_, remove) => {
      expect(existsSync(directory)).toBe(false);
      await remove();
    });
    expect((await invokeDeleteRepo('local')).statusCode).toBe(200);
    expect(existsSync(directory)).toBe(false);
    expect(await readRegistry()).toEqual([]);
  });

  it.each(['present', 'missing'])(
    'removes a flat storage link without leaving a lock at its %s target',
    async (state) => {
      const directory = await registerFlat(true);
      const target = path.join(path.dirname(checkout), 'target');
      if (state === 'present') {
        await fs.mkdir(target);
        await fs.writeFile(path.join(target, 'lbug'), 'target');
      }
      await fs.symlink(target, directory, process.platform === 'win32' ? 'junction' : 'dir');
      expect((await invokeDeleteRepo('local')).statusCode).toBe(200);
      await expect(fs.lstat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
      if (state === 'present') expect(await fs.readdir(target)).toEqual(['lbug']);
      else expect(existsSync(target)).toBe(false);
    },
  );

  it('leaves flat storage created while reader retirement is queued intact', async () => {
    const directory = await registerFlat(true);
    captured.retire.mockImplementationOnce(async (_, remove) => {
      await fs.mkdir(directory);
      await fs.writeFile(path.join(directory, 'lbug'), 'new graph');
      await remove();
    });
    expect((await invokeDeleteRepo('local')).statusCode).toBe(500);
    expect(await fs.readFile(path.join(directory, 'lbug'), 'utf8')).toBe('new graph');
    expect(await readRegistry()).toMatchObject([{ storagePath: directory }]);
  });

  const publishFlat = async (storagePath: string, whileLocked?: () => Promise<void>) => {
    const repoPath = path.join(path.dirname(checkout), 'local');
    await fs.mkdir(storagePath);
    const writer = await acquireIndexLock(storagePath, { sweep: false, timeoutMs: 10 });
    try {
      const meta = {
        repoPath,
        storagePath,
        lastCommit: 'new',
        indexedAt: '2026-01-02T00:00:00.000Z',
      };
      await fs.writeFile(path.join(storagePath, 'lbug'), 'new graph');
      await fs.writeFile(path.join(storagePath, 'gitnexus.json'), JSON.stringify(meta));
      await registerRepo(repoPath, meta, { storagePath, name: 'local' });
      await whileLocked?.();
    } finally {
      writer.release();
    }
  };

  // A socket reservation survives unlinking an existing directory. File
  // reservations disappear with it, and a missing slot has no reservation.
  it.each(['missing', 'relocated', 'present'])(
    'keeps a new flat registration published after removing %s storage',
    async (state) => {
      if (state === 'present') process.env.GITNEXUS_INDEX_LOCK_BACKEND = 'file';
      const directory = await registerFlat(state === 'missing');
      const replacement =
        state === 'relocated' ? path.join(path.dirname(checkout), 'external') : directory;
      captured.retire.mockImplementationOnce(async (_, remove) => {
        const realRm = fs.rm;
        const rm = vi.spyOn(fs, 'rm').mockImplementationOnce(async (...args) => {
          await realRm(...args);
          await publishFlat(replacement);
        });
        try {
          await remove();
        } finally {
          rm.mockRestore();
        }
      });
      const response = await invokeDeleteRepo('local');
      expect(await fs.readFile(path.join(replacement, 'lbug'), 'utf8')).toBe('new graph');
      expect(await readRegistry()).toMatchObject([{ storagePath: replacement, lastCommit: 'new' }]);
      expect(response.statusCode).toBe(500);
    },
  );

  it.each(['link', 'directory'])(
    'refuses to remove a flat %s replaced while retiring readers',
    async (state) => {
      if (state === 'directory') process.env.GITNEXUS_INDEX_LOCK_BACKEND = 'file';
      const directory = await registerFlat(state === 'link');
      const target = path.join(path.dirname(checkout), 'target');
      if (state === 'link') {
        await fs.mkdir(target);
        await fs.writeFile(path.join(target, 'lbug'), 'old graph');
        await fs.symlink(target, directory, process.platform === 'win32' ? 'junction' : 'dir');
      }
      captured.retire.mockImplementationOnce(async (_, remove) => {
        const repoPath = path.dirname(directory);
        // Model replacement outside GitNexus. A cooperating CLI now takes
        // the same lock, which is covered separately below.
        await fs.rm(directory, { recursive: true, force: true });
        await unregisterRepo(repoPath);
        await publishFlat(directory, remove);
      });
      const response = await invokeDeleteRepo('local');
      expect(await fs.readFile(path.join(directory, 'lbug'), 'utf8')).toBe('new graph');
      expect(await readRegistry()).toMatchObject([{ storagePath: directory, lastCommit: 'new' }]);
      expect(response.statusCode).toBe(500);
      if (state === 'link') expect(await fs.readdir(target)).toEqual(['lbug']);
    },
  );

  it('blocks concurrent CLI removal even after the final flat identity check', async () => {
    const directory = await registerFlat();
    const unregister = vi.fn(async () => {});
    captured.retire.mockImplementationOnce(async (_, remove) => {
      const realRm = fs.rm;
      const rm = vi.spyOn(fs, 'rm').mockImplementationOnce(async (...args) => {
        await expect(
          removeCheckoutStorage(directory, unregister, path.dirname(directory)),
        ).rejects.toBeInstanceOf(IndexLockTimeoutError);
        expect(unregister).not.toHaveBeenCalled();
        expect(await fs.readFile(path.join(directory, 'lbug'), 'utf8')).toBe('complete');
        await realRm(...args);
      });
      try {
        await remove();
        expect(rm).toHaveBeenCalledOnce();
      } finally {
        rm.mockRestore();
      }
    });
    expect((await invokeDeleteRepo('local')).statusCode).toBe(200);
    expect(unregister).not.toHaveBeenCalled();
    expect(existsSync(directory)).toBe(false);
    expect(await readRegistry()).toEqual([]);
  });

  it('keeps the replacement published between CLI file removal and unregistration', async () => {
    process.env.GITNEXUS_INDEX_LOCK_BACKEND = 'file';
    const directory = await registerFlat();
    const { removeCommand } = await import('../../src/cli/remove.js');
    const realRm = fs.rm;
    const rm = vi.spyOn(fs, 'rm').mockImplementationOnce(async (...args) => {
      await realRm(...args);
      await publishFlat(directory);
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('CLI exit');
    });
    try {
      await expect(removeCommand('local', { force: true })).rejects.toThrow('CLI exit');
      expect(exit).toHaveBeenCalledWith(1);
      expect(await readRegistry()).toMatchObject([{ storagePath: directory, lastCommit: 'new' }]);
      expect(await fs.readFile(path.join(directory, 'lbug'), 'utf8')).toBe('new graph');
    } finally {
      rm.mockRestore();
      exit.mockRestore();
    }
  });

  it.each(['present', 'no index', 'dangling link', 'gone'])(
    'retires only the registered managed flat checkout (%s)',
    async (state) => {
      const directory = await registerFlat(state !== 'present');
      const clone = path.dirname(directory);
      if (state === 'dangling link') {
        await fs.symlink(
          path.join(path.dirname(clone), 'missing'),
          directory,
          process.platform === 'win32' ? 'junction' : 'dir',
        );
      }
      if (state === 'gone') await fs.rmdir(clone);
      else await fs.writeFile(path.join(clone, 'source.txt'), 'original');
      const lookup = vi.spyOn(gitClone, 'getCloneDir').mockReturnValue(clone);
      try {
        expect((await invokeDeleteRepo('local')).statusCode).toBe(200);
        expect(existsSync(clone)).toBe(false);
        expect(await readRegistry()).toEqual([]);
        expect(existsSync(checkout)).toBe(true);
        expect(
          (await fs.readdir(path.dirname(clone))).filter((name) =>
            name.startsWith('.gitnexus-remove-'),
          ),
        ).toEqual([]);
      } finally {
        lookup.mockRestore();
      }
    },
  );

  it('reserves a missing managed flat slot before retiring its readers', async () => {
    const directory = await registerFlat(true);
    const clone = path.dirname(directory);
    const lookup = vi.spyOn(gitClone, 'getCloneDir').mockReturnValue(clone);
    let blocked = false;
    captured.retire.mockImplementationOnce(async (_, remove) => {
      try {
        const writer = await acquireIndexLock(directory, { sweep: false, timeoutMs: 1 });
        writer.release();
      } catch (error) {
        if (!(error instanceof IndexLockTimeoutError)) throw error;
        blocked = true;
      }
      await remove();
    });
    try {
      const response = await invokeDeleteRepo('local');
      expect(blocked).toBe(true);
      expect(response.statusCode).toBe(200);
      expect(existsSync(clone)).toBe(false);
      expect(await readRegistry()).toEqual([]);
    } finally {
      lookup.mockRestore();
    }
  });

  it('leaves a busy managed flat checkout registered and recoverable on retry', async () => {
    const directory = await registerFlat();
    const clone = path.dirname(directory);
    const source = path.join(clone, 'source.txt');
    await fs.writeFile(source, 'original');
    const lookup = vi.spyOn(gitClone, 'getCloneDir').mockReturnValue(clone);
    try {
      const writer = await acquireIndexLock(directory, { sweep: false });
      try {
        expect((await invokeDeleteRepo('local')).statusCode).toBe(409);
        expect(captured.retire).not.toHaveBeenCalled();
      } finally {
        writer.release();
      }
      const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('clone in use'));
      try {
        expect((await invokeDeleteRepo('local')).statusCode).toBe(500);
        expect(rename).toHaveBeenCalledWith(clone, expect.any(String));
        expect(await fs.readFile(source, 'utf8')).toBe('original');
        expect(await fs.readFile(path.join(directory, 'lbug'), 'utf8')).toBe('complete');
        expect(await readRegistry()).toMatchObject([{ storagePath: directory }]);
      } finally {
        rename.mockRestore();
      }
      expect((await invokeDeleteRepo('local')).statusCode).toBe(200);
      expect(existsSync(clone)).toBe(false);
      expect(await readRegistry()).toEqual([]);
    } finally {
      lookup.mockRestore();
    }
  });

  it('preserves a new flat publication during managed checkout cleanup', async () => {
    process.env.GITNEXUS_INDEX_LOCK_BACKEND = 'file';
    const directory = await registerFlat();
    const clone = path.dirname(directory);
    const lookup = vi.spyOn(gitClone, 'getCloneDir').mockReturnValue(clone);
    await fs.writeFile(path.join(clone, 'source.txt'), 'original');
    const realRm = fs.rm;
    let published = false;
    const rm = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (typeof file === 'string' && existsSync(path.join(file, 'source.txt'))) {
        await fs.mkdir(clone, { recursive: true });
        await publishFlat(directory);
        published = true;
      }
      return realRm(file, options);
    });
    try {
      const response = await invokeDeleteRepo('local');
      expect(published).toBe(true);
      expect(await fs.readFile(path.join(directory, 'lbug'), 'utf8')).toBe('new graph');
      expect(await readRegistry()).toMatchObject([{ storagePath: directory, lastCommit: 'new' }]);
      expect(response.statusCode).toBe(500);
    } finally {
      rm.mockRestore();
      lookup.mockRestore();
    }
  });

  const afterCheckoutReservation = (update: () => Promise<void>) => {
    const mkdir = fs.mkdir;
    return vi.spyOn(fs, 'mkdir').mockImplementation(async (...args) => {
      const result = await mkdir(...args);
      const directory = args[0];
      if (
        typeof directory === 'string' &&
        path.basename(directory).startsWith('.gitnexus-remove-')
      ) {
        await update();
      }
      return result;
    });
  };

  it('preserves a managed flat checkout when its registration moves before rename', async () => {
    const directory = await registerFlat();
    const clone = path.dirname(directory);
    const replacement = path.join(path.dirname(clone), 'other-slot');
    const source = path.join(clone, 'source.txt');
    await fs.writeFile(source, 'in use');
    const lookup = vi.spyOn(gitClone, 'getCloneDir').mockReturnValue(clone);
    let changed = false;
    const staging = afterCheckoutReservation(async () => {
      await unregisterRepo(clone);
      await publishFlat(replacement);
      changed = true;
    });
    try {
      expect((await invokeDeleteRepo('local')).statusCode).toBe(500);
      expect(changed).toBe(true);
      expect(await fs.readFile(source, 'utf8')).toBe('in use');
      expect(await fs.readFile(path.join(replacement, 'lbug'), 'utf8')).toBe('new graph');
      expect(await readRegistry()).toMatchObject([{ storagePath: replacement }]);
    } finally {
      staging.mockRestore();
      lookup.mockRestore();
    }
  });

  it('finishes an interrupted managed flat retirement on retry without reopening a partial graph', async () => {
    const directory = await registerFlat();
    const clone = path.dirname(directory);
    const lookup = vi.spyOn(gitClone, 'getCloneDir').mockReturnValue(clone);
    const realRm = fs.rm;
    let failed = false;
    const rm = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (typeof file === 'string' && file.includes('.gitnexus-remove-') && !failed) {
        failed = true;
        await fs.writeFile(path.join(file, '.gitnexus', 'lbug'), 'partial');
        throw new Error('temporary failure');
      }
      return realRm(file, options);
    });
    try {
      expect((await invokeDeleteRepo('local')).statusCode).toBe(500);
      expect(failed).toBe(true);
      expect(existsSync(path.join(directory, 'lbug'))).toBe(false);
      expect(await readRegistry()).toMatchObject([{ storagePath: directory }]);
      expect((await invokeDeleteRepo('local')).statusCode).toBe(200);
      expect(await readRegistry()).toEqual([]);
      expect(existsSync(clone)).toBe(false);
      expect(
        (await fs.readdir(path.dirname(clone))).filter((name) =>
          name.startsWith('.gitnexus-remove-'),
        ),
      ).toEqual([]);
    } finally {
      rm.mockRestore();
      lookup.mockRestore();
    }
  });

  it.each(['external', 'shared'])(
    'keeps a new flat publication during managed %s checkout cleanup',
    async (kind) => {
      process.env.GITNEXUS_INDEX_LOCK_BACKEND = 'file';
      const clone = kind === 'shared' ? checkout : path.dirname(await registerFlat(true));
      const name = kind === 'shared' ? 'checkout' : 'local';
      const directory = path.join(clone, '.gitnexus');
      if (kind === 'external') {
        await unregisterRepo(clone);
        await publishFlat(path.join(path.dirname(clone), 'external'));
      }
      await fs.writeFile(path.join(clone, 'source.txt'), 'old');
      const lookup = vi.spyOn(gitClone, 'getCloneDir').mockReturnValue(clone);
      const realRm = fs.rm;
      let published = false;
      const rm = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
        if (!published && typeof file === 'string' && existsSync(path.join(file, 'source.txt'))) {
          await fs.mkdir(directory, { recursive: true });
          await fs.writeFile(path.join(clone, 'source.txt'), 'new');
          await fs.writeFile(path.join(directory, 'lbug'), 'new graph');
          await unregisterRepo(clone);
          const meta = {
            repoPath: clone,
            storagePath: directory,
            indexedAt: '2026-01-04T00:00:00.000Z',
            lastCommit: 'next',
          };
          await registerRepo(clone, meta, { name, storagePath: directory });
          published = true;
        }
        return realRm(file, options);
      });
      try {
        const response = await invokeDeleteRepo(name);
        expect(published).toBe(true);
        expect(await fs.readFile(path.join(clone, 'source.txt'), 'utf8')).toBe('new');
        expect(await fs.readFile(path.join(directory, 'lbug'), 'utf8')).toBe('new graph');
        expect(await readRegistry()).toMatchObject([
          { storagePath: directory, lastCommit: 'next' },
        ]);
        expect(response.statusCode).toBe(500);
      } finally {
        rm.mockRestore();
        lookup.mockRestore();
      }
    },
  );

  it.each(['external', 'shared'])(
    'keeps the managed %s registration until the local writer releases its lock',
    async (kind) => {
      const clone = kind === 'shared' ? checkout : path.dirname(await registerFlat(true));
      const name = kind === 'shared' ? 'checkout' : 'local';
      const directory = path.join(clone, '.gitnexus');
      const registered = kind === 'shared' ? slot : path.join(path.dirname(clone), 'external');
      if (kind === 'external') {
        await unregisterRepo(clone);
        await publishFlat(registered);
      }
      await fs.mkdir(directory, { recursive: true });
      const source = path.join(clone, 'source.txt');
      await fs.writeFile(source, 'locked');
      const lookup = vi.spyOn(gitClone, 'getCloneDir').mockReturnValue(clone);
      try {
        const writer = await acquireIndexLock(directory, { sweep: false });
        try {
          expect((await invokeDeleteRepo(name)).statusCode).toBe(409);
          expect(await fs.readFile(source, 'utf8')).toBe('locked');
          expect(await readRegistry()).toMatchObject([{ storagePath: registered }]);
          expect(existsSync(registered)).toBe(true);
        } finally {
          writer.release();
        }
        expect((await invokeDeleteRepo(name)).statusCode).toBe(200);
        expect(existsSync(clone)).toBe(false);
        expect(existsSync(registered)).toBe(false);
        expect(await readRegistry()).toEqual([]);
      } finally {
        lookup.mockRestore();
      }
    },
  );

  const externalCheckout = async () => {
    const directory = await registerFlat(true);
    const clone = path.dirname(directory);
    await unregisterRepo(clone);
    const external = path.join(path.dirname(clone), 'external');
    await publishFlat(external);
    const source = path.join(clone, 'source.txt');
    await fs.writeFile(source, 'original');
    const lookup = vi.spyOn(gitClone, 'getCloneDir').mockReturnValue(clone);
    return { directory, clone, external, source, lookup };
  };

  it.each(['directory', 'link'])(
    'removes the registered %s reached through a linked checkout subdirectory',
    async (kind) => {
      const clone = path.dirname(await registerFlat(true));
      await unregisterRepo(clone);
      const parent = path.join(path.dirname(clone), 'indexes');
      const cache = path.join(clone, 'cache');
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      await fs.mkdir(parent);
      await fs.symlink(parent, cache, linkType);
      const registered = path.join(cache, 'index');
      await publishFlat(registered);
      const destination = path.join(parent, 'target');
      if (kind === 'link') {
        await fs.rename(registered, destination);
        await fs.symlink(destination, registered, linkType);
      }
      const real = await vi.importActual<typeof import('../../src/storage/storage-resolver.js')>(
        '../../src/storage/storage-resolver.js',
      );
      const lookup = vi.spyOn(gitClone, 'getCloneDir').mockReturnValue(clone);
      const validate = vi.mocked(requireDeletableStoragePath);
      try {
        validate.mockImplementation(real.requireDeletableStoragePath);
        expect((await invokeDeleteRepo('local')).statusCode).toBe(200);
        expect(await fs.readdir(parent)).toEqual(kind === 'link' ? ['target'] : []);
        if (kind === 'link')
          expect(await fs.readFile(path.join(destination, 'lbug'), 'utf8')).toBe('new graph');
        expect(existsSync(clone)).toBe(false);
        expect(await readRegistry()).toEqual([]);
      } finally {
        lookup.mockRestore();
        validate.mockReset();
      }
    },
  );

  it('restores and retries a moved clone registered through a symlink', async () => {
    const { clone, external, source, lookup } = await externalCheckout();
    const alias = clone + '-alias';
    const realRm = fs.rm;
    const rm = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (file === external) throw new Error('external storage in use');
      return realRm(file, options);
    });
    try {
      await fs.symlink(clone, alias, process.platform === 'win32' ? 'junction' : 'dir');
      const [entry] = await readRegistry();
      await fs.writeFile(
        path.join(path.dirname(clone), 'home', 'registry.json'),
        JSON.stringify([{ ...entry, path: alias }]),
      );
      expect((await invokeDeleteRepo('local')).statusCode).toBe(500);
      expect(await fs.readFile(source, 'utf8')).toBe('original');
      expect(await readRegistry()).toMatchObject([{ path: alias, storagePath: external }]);
      rm.mockRestore();
      expect((await invokeDeleteRepo('local')).statusCode).toBe(200);
      expect(existsSync(clone)).toBe(false);
      expect(existsSync(external)).toBe(false);
      expect(await readRegistry()).toEqual([]);
    } finally {
      rm.mockRestore();
      lookup.mockRestore();
    }
  });

  it.each(['retry', 'new file', 'new index', 'unmarked'])(
    'only finishes a pending checkout after removing its external index (%s)',
    async (mode) => {
      const { clone, external, lookup } = await externalCheckout();
      const real = await vi.importActual<typeof import('../../src/storage/storage-resolver.js')>(
        '../../src/storage/storage-resolver.js',
      );
      const validate = vi.mocked(requireDeletableStoragePath);
      const realRm = fs.rm;
      const rm = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
        if (
          typeof file === 'string' &&
          file.endsWith(path.sep + 'checkout') &&
          file.includes('.gitnexus-remove-')
        )
          throw new Error('temporary cleanup failure');
        return realRm(file, options);
      });
      try {
        validate.mockImplementation(real.requireDeletableStoragePath);
        if (mode === 'unmarked') {
          await realRm(external, { recursive: true });
        } else {
          expect((await invokeDeleteRepo('local')).statusCode).toBe(500);
        }
        rm.mockRestore();
        expect(existsSync(external)).toBe(false);
        expect(await readRegistry()).toMatchObject([{ storagePath: external }]);
        if (mode === 'new file') await fs.writeFile(path.join(clone, 'other.txt'), 'new');
        if (mode === 'new index') {
          const local = path.join(clone, '.gitnexus');
          const read = fs.readdir;
          const listing = vi.spyOn(fs, 'readdir').mockImplementation(async (...args) => {
            const entries = await read(...args);
            if (args[0] === clone) {
              // Publish once, between inspecting the placeholder and moving it.
              listing.mockRestore();
              await fs.mkdir(local);
              await fs.writeFile(path.join(local, 'lbug'), 'new index');
            }
            return entries;
          });
          try {
            expect((await invokeDeleteRepo('local')).statusCode).toBe(500);
            expect(await fs.readFile(path.join(local, 'lbug'), 'utf8')).toBe('new index');
            expect(await readRegistry()).toMatchObject([{ storagePath: external }]);
          } finally {
            listing.mockRestore();
          }
          return;
        }
        const result = await invokeDeleteRepo('local');
        if (mode !== 'retry') {
          expect(result.statusCode).toBe(400);
          expect(existsSync(clone)).toBe(true);
          return;
        }
        expect(result.statusCode).toBe(200);
        expect(existsSync(clone)).toBe(false);
        expect(existsSync(external)).toBe(false);
        expect(await readRegistry()).toEqual([]);
      } finally {
        rm.mockRestore();
        lookup.mockRestore();
        validate.mockReset();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'restores the checkout without needing a spare directory handle',
    async () => {
      const { clone, external, lookup } = await externalCheckout();
      const realOpen = fs.open;
      const realRm = fs.rm;
      let restoring = false;
      const rm = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
        if (file !== external) return realRm(file, options);
        restoring = true;
        throw new Error('busy');
      });
      const open = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
        if (restoring && args[0] === clone) {
          throw Object.assign(new Error('file handles exhausted'), { code: 'EMFILE' });
        }
        return realOpen(...args);
      });
      try {
        expect((await invokeDeleteRepo('local')).statusCode).toBe(500);
        expect(restoring).toBe(true);
        expect(await fs.readFile(path.join(clone, 'source.txt'), 'utf8')).toBe('original');
        expect(await fs.readFile(path.join(external, 'lbug'), 'utf8')).toBe('new graph');
      } finally {
        open.mockRestore();
        rm.mockRestore();
        lookup.mockRestore();
      }
    },
  );

  it('preserves external storage replaced during managed checkout retirement', async () => {
    process.env.GITNEXUS_INDEX_LOCK_BACKEND = 'file';
    const { clone, external, lookup } = await externalCheckout();
    const realRm = fs.rm;
    let published = false;
    const rm = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (!published && typeof file === 'string' && existsSync(path.join(file, 'source.txt'))) {
        published = true;
        if (existsSync(external)) await fs.rename(external, external + '-old');
        await fs.mkdir(clone, { recursive: true });
        await unregisterRepo(clone);
        await publishFlat(external);
        await fs.writeFile(path.join(external, 'lbug'), 'replacement');
      }
      return realRm(file, options);
    });
    try {
      const response = await invokeDeleteRepo('local');
      expect(published).toBe(true);
      expect(await fs.readFile(path.join(external, 'lbug'), 'utf8')).toBe('replacement');
      expect(await readRegistry()).toMatchObject([{ storagePath: external }]);
      expect(response.statusCode).toBe(500);
    } finally {
      rm.mockRestore();
      lookup.mockRestore();
    }
  });

  it('can retire the same directory when creation time follows change time', async () => {
    const { clone, external, lookup } = await externalCheckout();
    const realLstat = fs.lstat;
    let inspectedAfterMove = false;
    const lstat = vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
      const entry = await realLstat(...args);
      const file = args[0];
      if (typeof file === 'string' && 'birthtimeNs' in entry) {
        const retired =
          path.basename(file) === 'checkout' &&
          path.basename(path.dirname(file)).startsWith('.gitnexus-remove-');
        if (file === clone || retired) {
          // On a filesystem without birth time, a rename advances both fields.
          const stamp = retired ? 2n : 1n;
          Object.defineProperties(entry, {
            ctimeNs: { value: stamp },
            birthtimeNs: { value: stamp },
          });
          if (retired) inspectedAfterMove = true;
        }
      }
      return entry;
    });
    try {
      const result = await invokeDeleteRepo('local');
      expect(inspectedAfterMove).toBe(true);
      expect(result.statusCode).toBe(200);
      expect(existsSync(clone)).toBe(false);
      expect(existsSync(external)).toBe(false);
      expect(await readRegistry()).toEqual([]);
    } finally {
      lstat.mockRestore();
      lookup.mockRestore();
    }
  });

  it.each([false, true])(
    'clears only the empty restore reservation after a failed rename (replacement %s)',
    async (replacement) => {
      const { clone, external, lookup } = await externalCheckout();
      const realRm = fs.rm;
      const realRename = fs.rename;
      let retained: string | undefined;
      let successor: bigint | undefined;
      const rm = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
        if (file === external) throw Object.assign(new Error('busy'), { code: 'EPERM' });
        return realRm(file, options);
      });
      const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (to === clone) {
          retained = String(from);
          if (replacement) {
            if (existsSync(clone)) await realRename(clone, clone + '-reservation');
            await fs.mkdir(clone);
            successor = (await fs.lstat(clone, { bigint: true })).ino;
          }
          throw Object.assign(new Error('restore interrupted'), { code: 'EIO' });
        }
        return realRename(from, to);
      });
      try {
        expect((await invokeDeleteRepo('local')).statusCode).toBe(500);
        expect(retained).toBeDefined();
        if (!retained) throw new Error('Missing retained checkout');
        expect(await fs.readFile(path.join(retained, 'source.txt'), 'utf8')).toBe('original');
        expect(existsSync(clone)).toBe(replacement);
        if (replacement) {
          expect((await fs.lstat(clone, { bigint: true })).ino).toBe(successor);
          expect(await fs.readdir(clone)).toEqual([]);
        }
        expect(await fs.readFile(path.join(external, 'lbug'), 'utf8')).toBe('new graph');
        expect(await readRegistry()).toMatchObject([{ storagePath: external }]);
      } finally {
        rename.mockRestore();
        rm.mockRestore();
        lookup.mockRestore();
      }
    },
  );

  it('keeps a successor if restoration failed before another delete sampled the checkout', async () => {
    const { clone, directory, external, lookup } = await externalCheckout();
    const realRm = fs.rm;
    const realLstat = fs.lstat;
    let started = false;
    let firstStatus: number | undefined;
    let retained: string | undefined;
    const writer = path.join(clone, 'writer.txt');
    const rm = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (file === external && !retained) {
        const parent = path.dirname(clone);
        const staging = (await fs.readdir(parent)).find((name) =>
          name.startsWith('.gitnexus-remove-'),
        );
        if (!staging) throw new Error('Expected a staged checkout');
        retained = path.join(parent, staging, 'checkout', 'source.txt');
        await fs.mkdir(clone);
        await fs.writeFile(writer, 'replacement');
        throw Object.assign(new Error('busy'), { code: 'EPERM' });
      }
      return realRm(file, options);
    });
    const lstat = vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
      if (args[0] === clone && !started) {
        started = true;
        firstStatus = (await invokeDeleteRepo('local')).statusCode;
      }
      return realLstat(...args);
    });
    try {
      const pending = await invokeDeleteRepo('local');
      expect(firstStatus).toBe(500);
      expect(retained).toBeDefined();
      if (!retained) throw new Error('Missing retained checkout');
      expect(pending.statusCode).toBe(500);
      expect((await invokeDeleteRepo('local')).statusCode).toBe(500);
      expect(await fs.readFile(retained, 'utf8')).toBe('original');
      expect(await fs.readFile(writer, 'utf8')).toBe('replacement');
      expect(existsSync(directory)).toBe(false);
      expect(await fs.readFile(path.join(external, 'lbug'), 'utf8')).toBe('new graph');
      expect(await readRegistry()).toMatchObject([{ storagePath: external }]);
    } finally {
      lstat.mockRestore();
      rm.mockRestore();
      lookup.mockRestore();
    }
  });

  it('leaves a dangling link in a successor intact when reserving a missing local slot', async () => {
    const { clone, directory, external, lookup } = await externalCheckout();
    const realMkdir = fs.mkdir;
    const previous = clone + '-previous';
    const target = external + '-missing';
    let installed: string | undefined;
    const mkdir = vi.spyOn(fs, 'mkdir').mockImplementation(async (...args) => {
      if (args[0] === directory && !installed) {
        await fs.rename(clone, previous);
        await realMkdir(clone);
        await fs.symlink(target, directory, process.platform === 'win32' ? 'junction' : 'dir');
        installed = await fs.readlink(directory);
      }
      return realMkdir(...args);
    });
    try {
      expect((await invokeDeleteRepo('local')).statusCode).toBe(500);
      expect(installed).toBeDefined();
      expect((await fs.lstat(directory)).isSymbolicLink()).toBe(true);
      expect(await fs.readlink(directory)).toBe(installed);
      expect(existsSync(target)).toBe(false);
      expect(await fs.readFile(path.join(previous, 'source.txt'), 'utf8')).toBe('original');
      expect(await fs.readFile(path.join(external, 'lbug'), 'utf8')).toBe('new graph');
      expect(await readRegistry()).toMatchObject([{ storagePath: external }]);
    } finally {
      mkdir.mockRestore();
      lookup.mockRestore();
    }
  });

  it.each(['reservation', 'rename'])(
    'preserves a newly locked index when a dangling slot changes during %s',
    async (step) => {
      const { directory, lookup, clone, external, source } = await externalCheckout();
      let writer: Awaited<ReturnType<typeof acquireIndexLock>> | undefined;
      const takeSlot = async () => {
        await fs.unlink(directory);
        await fs.mkdir(directory);
        writer = await acquireIndexLock(directory, { sweep: false, timeoutMs: 1 });
        await fs.writeFile(path.join(directory, 'lbug'), 'active writer');
      };
      const rename = fs.rename;
      const transfer =
        step === 'reservation'
          ? afterCheckoutReservation(takeSlot)
          : vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
              if (from === clone && path.basename(String(to)) === 'checkout') await takeSlot();
              return rename(from, to);
            });
      try {
        await fs.symlink(
          external + '-missing',
          directory,
          process.platform === 'win32' ? 'junction' : 'dir',
        );
        const result = await invokeDeleteRepo('local');
        expect(writer).toBeDefined();
        expect(result.statusCode).toBe(500);
        expect(await fs.readFile(path.join(directory, 'lbug'), 'utf8')).toBe('active writer');
        expect(await fs.readFile(source, 'utf8')).toBe('original');
        expect(await fs.readFile(path.join(external, 'lbug'), 'utf8')).toBe('new graph');
        expect(await readRegistry()).toMatchObject([{ storagePath: external }]);
      } finally {
        transfer.mockRestore();
        writer?.release();
        lookup.mockRestore();
      }
    },
  );

  it('retries an interrupted empty checkout staging directory', async () => {
    const { clone, external, lookup } = await externalCheckout();
    let interrupted = false;
    const staging = afterCheckoutReservation(async () => {
      interrupted = true;
      throw new Error('interrupted immediately after staging');
    });
    try {
      expect((await invokeDeleteRepo('local')).statusCode).toBe(500);
      expect(interrupted).toBe(true);
      staging.mockRestore();
      expect((await invokeDeleteRepo('local')).statusCode).toBe(200);
      expect(existsSync(clone)).toBe(false);
      expect(existsSync(external)).toBe(false);
      expect(await readRegistry()).toEqual([]);
    } finally {
      staging.mockRestore();
      lookup.mockRestore();
    }
  });

  it('restores the original dangling index link after an external removal failure', async () => {
    const { directory, source, external, lookup } = await externalCheckout();
    const realRm = fs.rm;
    const rm = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (file === external) throw Object.assign(new Error('busy'), { code: 'EPERM' });
      return realRm(file, options);
    });
    try {
      await fs.symlink(
        external + '-missing',
        directory,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const original = await fs.readlink(directory);
      expect((await invokeDeleteRepo('local')).statusCode).toBe(500);
      expect((await fs.lstat(directory)).isSymbolicLink()).toBe(true);
      expect(await fs.readlink(directory)).toBe(original);
      expect(await fs.readFile(source, 'utf8')).toBe('original');
      expect(await fs.readFile(path.join(external, 'lbug'), 'utf8')).toBe('new graph');
      expect(await readRegistry()).toMatchObject([{ storagePath: external }]);
      rm.mockRestore();
      expect((await invokeDeleteRepo('local')).statusCode).toBe(200);
      expect(existsSync(path.dirname(directory))).toBe(false);
      expect(existsSync(external)).toBe(false);
    } finally {
      rm.mockRestore();
      lookup.mockRestore();
    }
  });

  it('rejects a pending delete before reserving a replacement checkout after failed restoration', async () => {
    const { directory, clone, external, lookup } = await externalCheckout();
    const writer = path.join(clone, 'writer.txt');
    const realRm = fs.rm;
    let replaced = false;
    const rm = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (file === external && !replaced) {
        await fs.mkdir(clone);
        await fs.writeFile(writer, 'replacement');
        replaced = true;
        throw Object.assign(new Error('busy'), { code: 'EPERM' });
      }
      return realRm(file, options);
    });
    let firstStatus: number | undefined;
    vi.mocked(requireDeletableStoragePath).mockImplementationOnce(async () => {
      firstStatus = (await invokeDeleteRepo('local')).statusCode;
      return external;
    });
    try {
      const pending = await invokeDeleteRepo('local');
      expect(replaced).toBe(true);
      expect(firstStatus).toBe(500);
      expect(pending.statusCode).toBe(500);
      expect(await fs.readFile(writer, 'utf8')).toBe('replacement');
      expect(existsSync(directory)).toBe(false);
      expect(await fs.readFile(path.join(external, 'lbug'), 'utf8')).toBe('new graph');
      expect(await readRegistry()).toMatchObject([{ storagePath: external }]);
    } finally {
      rm.mockRestore();
      lookup.mockRestore();
    }
  });

  it('preserves a new empty checkout created just before the restore claim', async () => {
    const { clone, external, lookup } = await externalCheckout();
    const realRm = fs.rm;
    let restoring = false;
    let replacement: bigint | undefined;
    const rm = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (file === external) {
        restoring = true;
        throw Object.assign(new Error('busy'), { code: 'EPERM' });
      }
      return realRm(file, options);
    });
    const realMkdir = fs.mkdir;
    const realRename = fs.rename;
    const installReplacement = async () => {
      await expect(fs.lstat(clone)).rejects.toMatchObject({ code: 'ENOENT' });
      await realMkdir(clone);
      replacement = (await fs.lstat(clone, { bigint: true })).ino;
    };
    // Windows claims the name at rename. POSIX reserves it with mkdir.
    const claim =
      process.platform === 'win32'
        ? vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
            if (restoring && to === clone) await installReplacement();
            return realRename(from, to);
          })
        : vi.spyOn(fs, 'mkdir').mockImplementation(async (...args) => {
            if (restoring && args[0] === clone) await installReplacement();
            return realMkdir(...args);
          });
    try {
      expect((await invokeDeleteRepo('local')).statusCode).toBe(500);
      expect(replacement).toBeDefined();
      expect((await fs.lstat(clone, { bigint: true })).ino).toBe(replacement);
      expect(await fs.readdir(clone)).toEqual([]);
      expect(await fs.readFile(path.join(external, 'lbug'), 'utf8')).toBe('new graph');
      expect(await readRegistry()).toMatchObject([{ storagePath: external }]);
    } finally {
      claim.mockRestore();
      rm.mockRestore();
      lookup.mockRestore();
    }
  });

  it('checks the directory actually moved before deleting any files', async () => {
    const { clone, source, external, lookup } = await externalCheckout();
    const realRename = fs.rename;
    const writer = path.join(clone, 'writer.txt');
    const previous = clone + '-previous';
    let swapped = false;
    const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (from === clone && !swapped) {
        await realRename(clone, previous);
        await fs.mkdir(clone);
        await fs.writeFile(writer, 'replacement');
        swapped = true;
      }
      return realRename(from, to);
    });
    try {
      const response = await invokeDeleteRepo('local');
      expect(swapped).toBe(true);
      expect(response.statusCode).toBe(500);
      expect(await fs.readFile(writer, 'utf8')).toBe('replacement');
      expect(await fs.readFile(path.join(previous, path.basename(source)), 'utf8')).toBe(
        'original',
      );
      expect(await fs.readFile(path.join(external, 'lbug'), 'utf8')).toBe('new graph');
      expect(await readRegistry()).toMatchObject([{ storagePath: external }]);
    } finally {
      rename.mockRestore();
      lookup.mockRestore();
    }
  });

  it('keeps managed sources when external storage removal fails and permits retry', async () => {
    const { source, clone, external, lookup } = await externalCheckout();
    const realRm = fs.rm;
    const rm = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (file === external) throw Object.assign(new Error('busy'), { code: 'EPERM' });
      return realRm(file, options);
    });
    try {
      expect((await invokeDeleteRepo('local')).statusCode).toBe(500);
      expect(await fs.readFile(source, 'utf8')).toBe('original');
      expect(await fs.readFile(path.join(external, 'lbug'), 'utf8')).toBe('new graph');
      expect(await readRegistry()).toMatchObject([{ storagePath: external }]);
      rm.mockRestore();
      expect((await invokeDeleteRepo('local')).statusCode).toBe(200);
      expect(existsSync(clone)).toBe(false);
      expect(existsSync(external)).toBe(false);
    } finally {
      rm.mockRestore();
      lookup.mockRestore();
    }
  });

  it('reserves a managed external index only once when the local slot links to it', async () => {
    const { directory, clone, external, lookup } = await externalCheckout();
    try {
      await fs.symlink(external, directory, process.platform === 'win32' ? 'junction' : 'dir');
      expect((await invokeDeleteRepo('local')).statusCode).toBe(200);
      expect(existsSync(clone)).toBe(false);
      expect(existsSync(external)).toBe(false);
      expect(await readRegistry()).toEqual([]);
    } finally {
      lookup.mockRestore();
    }
  });

  it('leaves a successor checkout alone before reserving its missing local slot', async () => {
    const { directory, clone, external, source, lookup } = await externalCheckout();
    const replacement = external + '-next';
    const target = external + '-missing';
    vi.mocked(requireDeletableStoragePath).mockImplementationOnce(async () => {
      await unregisterRepo(clone);
      await publishFlat(replacement);
      await fs.symlink(target, directory, process.platform === 'win32' ? 'junction' : 'dir');
      return external;
    });
    try {
      expect((await invokeDeleteRepo('local')).statusCode).toBe(500);
      expect((await fs.lstat(directory)).isSymbolicLink()).toBe(true);
      expect(await fs.readFile(source, 'utf8')).toBe('original');
      expect(await readRegistry()).toMatchObject([{ storagePath: replacement }]);
      expect(await fs.readFile(path.join(replacement, 'lbug'), 'utf8')).toBe('new graph');
    } finally {
      lookup.mockRestore();
    }
  });

  it('leaves a managed checkout whose registration name changed before retirement', async () => {
    const directory = await registerFlat();
    const clone = path.dirname(directory);
    const lookup = vi.spyOn(gitClone, 'getCloneDir').mockReturnValue(clone);
    const staging = afterCheckoutReservation(async () => {
      const entries = await readRegistry();
      const registry = path.join(path.dirname(clone), 'home', 'registry.json');
      await fs.writeFile(
        registry,
        JSON.stringify(entries.map((entry) => ({ ...entry, name: 'renamed' }))),
      );
    });
    try {
      expect((await invokeDeleteRepo('local')).statusCode).toBe(500);
      expect(await fs.readFile(path.join(directory, 'lbug'), 'utf8')).toBe('complete');
      expect(await readRegistry()).toMatchObject([{ name: 'renamed', storagePath: directory }]);
    } finally {
      staging.mockRestore();
      lookup.mockRestore();
    }
  });

  it('preserves the external index when moving the managed checkout fails', async () => {
    const { clone, source, external, lookup } = await externalCheckout();
    const realRename = fs.rename;
    const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (from === clone) throw Object.assign(new Error('busy'), { code: 'EPERM' });
      return realRename(from, to);
    });
    try {
      expect((await invokeDeleteRepo('local')).statusCode).toBe(500);
      expect(await fs.readFile(path.join(external, 'lbug'), 'utf8')).toBe('new graph');
      expect(await fs.readFile(source, 'utf8')).toBe('original');
      expect(await readRegistry()).toMatchObject([{ storagePath: external }]);
      rename.mockRestore();
      expect((await invokeDeleteRepo('local')).statusCode).toBe(200);
      expect(existsSync(clone)).toBe(false);
      expect(existsSync(external)).toBe(false);
    } finally {
      rename.mockRestore();
      lookup.mockRestore();
    }
  });

  it('moves the checkout before an external writer can acquire its aliased file lock', async () => {
    process.env.GITNEXUS_INDEX_LOCK_BACKEND = 'file';
    const { directory, clone, external, lookup } = await externalCheckout();
    let writer: Awaited<ReturnType<typeof acquireIndexLock>> | undefined;
    const realRm = fs.rm;
    const rm = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      await realRm(file, options);
      if (file !== external || writer) return;
      await fs.mkdir(external);
      writer = await acquireIndexLock(external, { sweep: false, timeoutMs: 1 });
      await fs.mkdir(clone, { recursive: true });
      await fs.writeFile(path.join(clone, 'writer.txt'), 'in progress');
    });
    try {
      await fs.symlink(external, directory, process.platform === 'win32' ? 'junction' : 'dir');
      const response = await invokeDeleteRepo('local');
      expect(writer).toBeDefined();
      expect(await fs.readFile(path.join(clone, 'writer.txt'), 'utf8')).toBe('in progress');
      expect(response.statusCode).toBe(500);
      expect(await readRegistry()).toMatchObject([{ storagePath: external }]);
    } finally {
      writer?.release();
      rm.mockRestore();
      lookup.mockRestore();
    }
  });

  it('rechecks external ownership after another checkout has taken the slot', async () => {
    const real = await vi.importActual<typeof import('../../src/storage/storage-resolver.js')>(
      '../../src/storage/storage-resolver.js',
    );
    const clone = path.dirname(await registerFlat(true));
    const external = path.join(path.dirname(clone), 'external');
    await unregisterRepo(clone);
    await publishFlat(external);
    const original = { path: clone, storagePath: external };
    expect(await real.requireDeletableStoragePath(original)).toBe(external);
    await unregisterRepo(clone);
    const other = path.join(path.dirname(clone), 'second-owner');
    await fs.mkdir(other);
    const meta = {
      repoPath: other,
      storagePath: external,
      lastCommit: 'other',
      indexedAt: '2026-01-04T00:00:00.000Z',
    };
    await fs.writeFile(path.join(external, 'gitnexus.json'), JSON.stringify(meta));
    await registerRepo(other, meta, { name: 'other', storagePath: external });
    const unregister = vi.fn(async () => {});
    vi.mocked(requireDeletableStoragePath).mockImplementationOnce(real.requireDeletableStoragePath);
    try {
      await expect(removeCheckoutStorage(external, unregister, clone)).rejects.toThrow();
      expect(unregister).not.toHaveBeenCalled();
      expect(await fs.readFile(path.join(external, 'lbug'), 'utf8')).toBe('new graph');
      expect(await readRegistry()).toMatchObject([{ path: other, storagePath: external }]);
    } finally {
      vi.mocked(requireDeletableStoragePath).mockReset();
    }
  });

  it('keeps a new registration when the checkout moves from a shared slot', async () => {
    const replacement = path.join(path.dirname(checkout), 'external');
    vi.mocked(requireDeletableStoragePath).mockImplementationOnce(async () => {
      await fs.mkdir(replacement);
      await fs.writeFile(path.join(replacement, 'lbug'), 'new graph');
      await unregisterRepo(checkout);
      await registerRepo(
        checkout,
        {
          repoPath: checkout,
          storagePath: replacement,
          lastCommit: 'new',
          indexedAt: '2026-01-02T00:00:00.000Z',
        },
        { storagePath: replacement, name: 'checkout' },
      );
      return slot;
    });
    expect((await invokeDeleteRepo('checkout')).statusCode).toBe(500);
    expect(await readRegistry()).toMatchObject([{ storagePath: replacement, lastCommit: 'new' }]);
    expect(await fs.readFile(path.join(replacement, 'lbug'), 'utf8')).toBe('new graph');
    expect(existsSync(slot)).toBe(true);
    expect(captured.retire).not.toHaveBeenCalled();
  });

  it('reports orphan recovery if removing the pointer fails after unregistering', async () => {
    const pointer = path.join(checkout, '.gitnexus', SHARED_STORE_POINTER);
    const realRm = fs.rm;
    const blocked = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (file === pointer) throw new Error('pointer is busy');
      return realRm(file, options);
    });
    try {
      const response = await invokeDeleteRepo('checkout');
      expect(response.statusCode).toBe(500);
      expect(response.body).toMatchObject({
        error: expect.stringContaining('gitnexus clean --gc --force'),
      });
      expect(response.body).toMatchObject({ error: expect.stringContaining('pointer is busy') });
      expect(await readRegistry()).toEqual([]);
      expect(existsSync(pointer)).toBe(true);
      expect(existsSync(slot)).toBe(true);
    } finally {
      blocked.mockRestore();
    }
  });

  it('removes the pointer, the slot and the registry entry', async () => {
    const res = await invokeDeleteRepo('checkout');

    expect(res.statusCode).toBe(200);
    expect(captured.retire).toHaveBeenCalledTimes(1);
    expect(res.body).toEqual({ deleted: 'checkout' });
    expect(existsSync(path.join(checkout, '.gitnexus', SHARED_STORE_POINTER))).toBe(false);
    expect(existsSync(slot)).toBe(false);
    expect(await readRegistry()).toEqual([]);
  });

  it('answers 409 and keeps the entry while an analyze holds the slot lock', async () => {
    const lock = await acquireIndexLock(slot);
    try {
      const res = await invokeDeleteRepo('checkout');

      expect(res.statusCode).toBe(409);
      expect(captured.retire).not.toHaveBeenCalled();
      expect(res.body).not.toHaveProperty('deleted');
      expect((await readRegistry()).map((e) => e.path)).toEqual([checkout]);
      expect(existsSync(path.join(checkout, '.gitnexus', SHARED_STORE_POINTER))).toBe(true);
      expect(existsSync(slot)).toBe(true);
    } finally {
      lock.release();
    }
  });
});
