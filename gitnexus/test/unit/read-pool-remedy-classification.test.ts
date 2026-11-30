/**
 * The reader buffer-pool remedy is appended to engine errors on the read path.
 * Several callers classify errors by message text, so the remedy must not
 * change the class of the error it wraps: a pool-exhausted read is not a
 * forbidden write, a busy lock, a missing table, a WAL or version problem.
 * Runs the real pool adapter, direct adapter (withLbugDb), LocalBackend and
 * classifiers. Faked: the native Database and Connection, the database open
 * helpers (createLbugDatabase, openLbugConnection), the FTS and vector
 * extension loaders, the repository registry and the git staleness checks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { createDb, prepare, execute, repoMocks } = vi.hoisted(() => ({
  createDb: vi.fn(),
  prepare: vi.fn(),
  execute: vi.fn(),
  repoMocks: { listRegisteredRepos: vi.fn() },
}));

vi.mock('@ladybugdb/core', () => ({
  default: {
    Database: vi.fn(),
    Connection: vi.fn(function (this: any) {
      this.init = vi.fn().mockResolvedValue(undefined);
      this.query = vi.fn().mockResolvedValue({ getAll: async () => [], close: vi.fn() });
      this.setMaxNumThreadForExec = vi.fn().mockResolvedValue(undefined);
      this.prepare = prepare;
      this.execute = execute;
      this.close = vi.fn().mockResolvedValue(undefined);
    }),
  },
}));

vi.mock('../../src/core/lbug/lbug-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/lbug/lbug-config.js')>()),
  createLbugDatabase: createDb,
  // The direct adapter (withLbugDb) opens through this helper.
  openLbugConnection: async () => ({
    db: { init: async () => undefined, close: async () => undefined },
    conn: {
      init: async () => undefined,
      query: async () => ({ getAll: async () => [], close: () => undefined }),
      prepare,
      execute,
      close: async () => undefined,
    },
  }),
}));

vi.mock('../../src/core/lbug/lbug-adapter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/lbug/lbug-adapter.js')>()),
  loadFTSExtension: vi.fn().mockResolvedValue(false),
  loadVectorExtension: vi.fn().mockResolvedValue(false),
}));

vi.mock('../../src/storage/repo-manager.js', () => ({
  listRegisteredRepos: repoMocks.listRegisteredRepos,
  cleanupOldKuzuFiles: vi.fn().mockResolvedValue({ found: false, needsReindex: false }),
  findSiblingClones: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../src/core/git-staleness.js', () => ({
  checkStaleness: vi.fn().mockReturnValue({ isStale: false, commitsBehind: 0 }),
  checkCwdMatch: vi.fn().mockResolvedValue({ match: 'none' }),
}));

import {
  bufferPoolExhaustionRemedy,
  classifyDeleteAllError,
  isDbBusyError,
  isLbugCheckpointBusyError,
  isLbugCheckpointIoError,
  isLbugPageSizeFrameError,
  isOpenRetryExhausted,
  isStorageVersionMismatchError,
  isWalCorruptionError,
  maxDbSizeReachedRemedy,
  pastEofReadRemedy,
  keepPoolErrorAsIs,
  getEffectiveBufferPoolSize,
  withReadBufferPoolRemedy,
  withWritableRecoveryPoolContext,
} from '../../src/core/lbug/lbug-config.js';
import {
  closeLbug as closeDirectLbug,
  isBenignDropFtsIndexError,
  isReadOnlyDbError,
  withLbugDb,
} from '../../src/core/lbug/lbug-adapter.js';
import { _captureLogger } from '../../src/core/logger.js';
import {
  isMissingShadowSidecarError,
  isReadOnlyCheckpointInProgressError,
  isReadOnlyRecoveryFailure,
  isReadOnlyShadowReplayError,
} from '../../src/core/lbug/sidecar-recovery.js';
import { closeLbug, executeParameterized, initLbug } from '../../src/core/lbug/pool-adapter.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';

const ENGINE_TEXT =
  'Buffer manager exception: Unable to allocate memory! The buffer pool is full and no memory could be freed!';

const goodDb = () => ({
  init: vi.fn().mockResolvedValue(undefined),
  close: vi.fn().mockResolvedValue(undefined),
});

/** Every message classifier a read-path error can meet, except the intended one. */
const otherClasses = (err: Error): Record<string, unknown> => ({
  readOnlyWrite: isReadOnlyDbError(err),
  busy: isDbBusyError(err),
  checkpointBusy: isLbugCheckpointBusyError(err),
  openRetryExhausted: isOpenRetryExhausted(err),
  walCorruption: isWalCorruptionError(err),
  storageVersion: isStorageVersionMismatchError(err),
  checkpointIo: isLbugCheckpointIoError(err),
  pageSizeFrame: isLbugPageSizeFrameError(err),
  missingTable: classifyDeleteAllError(err) !== 'rethrow',
  benignDropFts: isBenignDropFtsIndexError(err.message),
  missingShadow: isMissingShadowSidecarError(err),
  shadowReplay: isReadOnlyShadowReplayError(err),
  checkpointInProgress: isReadOnlyCheckpointInProgressError(err),
  recoveryFailure: isReadOnlyRecoveryFailure(err),
  maxDbSize: maxDbSizeReachedRemedy(err.message, 'in-place') !== undefined,
  pastEof: pastEofReadRemedy(err.message, 'in-place') !== undefined,
  timeout: /timed out/i.test(err.message),
  notFound: /not found|does not exist|no table named/i.test(err.message),
});

const noOtherClass = Object.fromEntries(
  Object.keys(otherClasses(new Error('x'))).map((key) => [key, false]),
);

describe('busy diagnostics from native wrappers', () => {
  it('keeps ordinary callback objects out of the database retry path', () => {
    expect(isDbBusyError({ message: 'Could not set lock' })).toBe(false);
    expect(isDbBusyError({ message: 'disk full' })).toBe(false);
    expect(isDbBusyError(Object.assign(Object.create(null), { message: 'busy' }))).toBe(false);
  });

  it('honors custom coercion before a conflicting structured message', () => {
    const wrapper = {
      message: 'filesystem busy',
      toString: () => 'could not set lock',
      [Symbol.toPrimitive]: (hint: string) => (hint === 'string' ? 'disk full' : 'busy'),
    };
    expect(isDbBusyError(wrapper)).toBe(false);
    expect(isDbBusyError({ ...wrapper, [Symbol.toPrimitive]: undefined })).toBe(true);
    expect(isDbBusyError({ message: 'busy', toString: () => 'disk full' })).toBe(false);
    expect(isDbBusyError({ toString: () => ({}), valueOf: () => 'busy' })).toBe(true);
    expect(isDbBusyError({ [Symbol.toPrimitive]: 7, toString: () => 'busy' })).toBe(false);
  });
});

describe('reader buffer-pool remedy keeps the error class', () => {
  let tmpDir: string;
  let dbPath: string;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-read-pool-remedy-'));
    fs.mkdirSync(path.join(tmpDir, '.gitnexus'));
    dbPath = path.join(tmpDir, '.gitnexus', 'lbug');
    fs.writeFileSync(dbPath, '');
    createDb.mockImplementation(() => goodDb());
    prepare.mockResolvedValue({ isSuccess: () => true });
    execute.mockResolvedValue({ getAll: async () => [], close: vi.fn() });
    repoMocks.listRegisteredRepos.mockResolvedValue([
      {
        name: 'pool-repo',
        path: tmpDir,
        storagePath: path.join(tmpDir, '.gitnexus'),
        indexedAt: '2026-01-01T00:00:00Z',
        lastCommit: 'abc1234',
      },
    ]);
  });

  afterEach(async () => {
    await closeLbug().catch(() => {});
    await closeDirectLbug().catch(() => {});
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const openError = async (): Promise<Error> => {
    createDb.mockImplementation(() => {
      throw new Error(ENGINE_TEXT);
    });
    return initLbug('open-failure', dbPath).then(
      () => new Error('expected the open to fail'),
      (e: Error) => e,
    );
  };

  const queryError = async (): Promise<Error> => {
    await initLbug('query-failure', dbPath);
    execute.mockRejectedValueOnce(new Error(ENGINE_TEXT));
    return executeParameterized('query-failure', 'RETURN 1', {}).then(
      () => new Error('expected the query to fail'),
      (e: Error) => e,
    );
  };

  it.each([
    ['open', openError],
    ['query', queryError],
  ])('the %s-path wrapper matches no other classifier', async (_label, produce) => {
    const err = await produce();
    expect(err.message).toContain(ENGINE_TEXT);
    expect(err.message).toContain('GITNEXUS_LBUG_BUFFER_POOL_SIZE');
    expect((err as Error & { cause?: Error }).cause?.message).toBe(ENGINE_TEXT);
    expect(otherClasses(err)).toEqual(noOtherClass);
    // The intended class still matches.
    expect(bufferPoolExhaustionRemedy(err.message)).toBeDefined();
  });

  it('reports reader-open exhaustion with the original plain-object cause', async () => {
    const native = { message: ENGINE_TEXT };
    createDb.mockImplementation(() => {
      throw native;
    });

    const err = await initLbug('structured-open', dbPath).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('LadybugDB could not open structured-open');
    expect(err.message).toContain(ENGINE_TEXT);
    expect(err.message).toContain('GITNEXUS_LBUG_BUFFER_POOL_SIZE');
    expect(err.cause).toBe(native);
    expect(otherClasses(err)).toEqual(noOtherClass);
  });

  it.each([123, { toString: () => 'database file with a different version' }])(
    'uses the normal pool diagnostic when an Error message is malformed (%s)',
    async (message) => {
      const native = new Error();
      Object.defineProperty(native, 'message', { value: message });
      createDb.mockImplementationOnce(() => {
        throw native;
      });

      await expect(initLbug('malformed-open', dbPath)).rejects.toThrow(
        /LadybugDB unavailable for malformed-open/,
      );
      expect(createDb).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves a settled reader-open error with a string message', async () => {
    const native = keepPoolErrorAsIs(new Error(ENGINE_TEXT));
    createDb.mockImplementationOnce(() => {
      throw native;
    });

    await expect(initLbug('settled-open', dbPath)).rejects.toBe(native);
    expect(createDb).toHaveBeenCalledTimes(1);
  });

  it.each(['Could not set lock', 'corrupted wal', 'database file with a different version'])(
    'does not use a plain object message to classify an open failure: %s',
    async (message) => {
      createDb.mockImplementationOnce(() => {
        throw { message };
      });

      const err = await initLbug('structured-open', dbPath).catch((error) => error);
      expect(createDb).toHaveBeenCalledTimes(1);
      expect(err.message).toContain('LadybugDB unavailable for structured-open');
      expect(otherClasses(err)).toEqual(noOtherClass);
    },
  );

  it('does not retry a pooled open when native string conversion is invalid', async () => {
    const native = { [Symbol.toPrimitive]: 7, toString: () => 'Could not set lock' };
    createDb.mockImplementationOnce(() => {
      throw native;
    });

    await expect(initLbug('structured-open', dbPath)).rejects.toThrow('LadybugDB unavailable');
    expect(createDb).toHaveBeenCalledTimes(1);
  });

  it('reports a pooled open failure when the native Error has a non-string message', async () => {
    const toString = vi.fn(() => 'Could not set lock');
    const native = Object.assign(new Error('native'), { message: { toString } });
    createDb.mockImplementationOnce(() => {
      throw native;
    });

    await expect(initLbug('structured-open', dbPath)).rejects.toThrow('LadybugDB unavailable');
    expect(createDb).toHaveBeenCalledTimes(1);
    expect(toString).not.toHaveBeenCalled();
  });

  it('retries a pooled open when ordinary string conversion supplies a lock message', async () => {
    const native = { toString: () => ({}), valueOf: () => 'Could not set lock' };
    createDb.mockImplementationOnce(() => {
      throw native;
    });

    await expect(initLbug('structured-open', dbPath)).resolves.toBe(true);
    expect(createDb).toHaveBeenCalledTimes(2);
  });

  it('recognizes a pooled open error without a prototype', async () => {
    const native = Object.assign(Object.create(null), { message: ENGINE_TEXT });
    createDb.mockImplementation(() => {
      throw native;
    });
    const err = await initLbug('null-prototype', dbPath).catch((e) => e);
    expect(err.message).toContain(ENGINE_TEXT);
    expect(err.cause).toBe(native);
  });

  it('formats a pooled open error only once', async () => {
    const format = vi
      .fn()
      .mockReturnValueOnce(ENGINE_TEXT)
      .mockImplementation(() => {
        throw new Error('formatted twice');
      });
    const native = { toString: format };
    createDb.mockImplementation(() => {
      throw native;
    });
    const err = await initLbug('format-once', dbPath).catch((e) => e);
    expect(err.message).toContain(ENGINE_TEXT);
    expect(err.cause).toBe(native);
    expect(format).toHaveBeenCalledTimes(1);
  });

  it('the remedy text alone matches no classifier, including the intended one', () => {
    const wrapped = withReadBufferPoolRemedy(new Error(ENGINE_TEXT)) as Error;
    const remedyOnly = new Error(wrapped.message.slice(ENGINE_TEXT.length));
    expect(otherClasses(remedyOnly)).toEqual(noOtherClass);
    expect(bufferPoolExhaustionRemedy(remedyOnly.message)).toBeUndefined();
  });

  it.each([
    ['query', () => prepare.mockRejectedValueOnce(new Error(ENGINE_TEXT))],
    [
      'open',
      () =>
        createDb.mockImplementation(() => {
          throw new Error(ENGINE_TEXT);
        }),
    ],
  ])(
    'MCP cypher reports a full pool at %s with the remedy, not as a forbidden write',
    async (_label, fail) => {
      const backend = new LocalBackend();
      await backend.init();
      fail();

      const outcome = await backend
        .callTool('cypher', { repo: 'pool-repo', query: 'MATCH (n) RETURN n LIMIT 1' })
        .then(
          (result: { error?: string }) => result.error ?? JSON.stringify(result),
          (err: Error) => err.message,
        );

      expect(outcome).toContain(ENGINE_TEXT);
      expect(outcome).toContain('GITNEXUS_LBUG_BUFFER_POOL_SIZE');
      expect(outcome).not.toContain('Write operations');
      expect(outcome).not.toContain('Retry later');
    },
  );

  it('passes a non-exhaustion query error through as the same object', async () => {
    await initLbug('pass-through', dbPath);
    const native = new Error('Binder exception: Table Nope does not exist.');
    execute.mockRejectedValueOnce(native);
    await expect(executeParameterized('pass-through', 'RETURN 1', {})).rejects.toBe(native);
  });

  it.each([
    ['Error', new Error(ENGINE_TEXT)],
    ['plain object', { message: ENGINE_TEXT }],
    ['unrelated string', 'Parameter missing'],
  ])('passes through a vector-lane failure unchanged (%s)', async (_label, native) => {
    await initLbug('vector-lane', dbPath, {
      kind: 'vector',
      bufferPoolBytes: 64 * 1024 * 1024,
      threads: 1,
    });
    execute.mockRejectedValueOnce(native);
    await expect(executeParameterized('vector-lane', 'RETURN 1', {})).rejects.toBe(native);
  });
  describe('preserve operation retry behavior', () => {
    it('does not replay a writable callback after an unformattable failure', async () => {
      const native = { [Symbol.toPrimitive]: 7, toString: () => 'busy' };
      const operation = vi.fn().mockRejectedValueOnce(native).mockResolvedValueOnce('replayed');
      await expect(withLbugDb(dbPath, operation)).rejects.toBe(native);
      expect(operation).toHaveBeenCalledTimes(1);
    });
    it.each([undefined, 7, 'busy'])(
      'preserves the original error when a non-string message has a toLowerCase method (%s)',
      async (value) => {
        const toLowerCase = vi.fn(() => value);
        const native = Object.assign(new Error('native'), { message: { toLowerCase } });
        const operation = vi.fn().mockRejectedValueOnce(native).mockResolvedValueOnce('replayed');
        const result = await withLbugDb(dbPath, operation).catch((error: unknown) => error);
        expect(result).toBe(native);
        expect(operation).toHaveBeenCalledTimes(1);
        expect(toLowerCase).not.toHaveBeenCalled();
      },
    );

    it('does not derive a writable retry from a structured Error message formatter', async () => {
      const toString = vi.fn(() => 'busy');
      const native = Object.assign(new Error('native'), { message: { toString } });
      const operation = vi.fn().mockRejectedValueOnce(native).mockResolvedValueOnce('replayed');
      const result = await withLbugDb(dbPath, operation).catch((error: unknown) => error);
      expect(result).toBe(native);
      expect(operation).toHaveBeenCalledTimes(1);
      expect(toString).not.toHaveBeenCalled();
    });

    it('recognizes a boxed string message from a native error', () => {
      const native = Object.assign(new Error(), { message: Object('already in use') });
      expect(isDbBusyError(native)).toBe(true);
    });

    it('retries a real lock diagnostic supplied by the ordinary string fallback', async () => {
      const native = { toString: () => ({}), valueOf: () => 'could not set lock' };
      const operation = vi.fn().mockRejectedValueOnce(native).mockResolvedValueOnce('recovered');
      await expect(withLbugDb(dbPath, operation)).resolves.toBe('recovered');
      expect(operation).toHaveBeenCalledTimes(2);
    });
  });

  describe('withLbugDb (serve REST reads)', () => {
    const fail = (err: unknown) => async () => {
      throw err;
    };

    it.each([
      ['Error', new Error(ENGINE_TEXT)],
      ['plain object', { message: ENGINE_TEXT }],
      ['string', ENGINE_TEXT],
      ['object with custom stringification', { toString: () => ENGINE_TEXT }],
    ])(
      'adds the remedy and keeps the cause for a read-only failure (%s)',
      async (_label, native) => {
        const err = await withLbugDb(dbPath, fail(native), { readOnly: true }).catch((e) => e);
        expect(err.message).toContain(ENGINE_TEXT);
        expect(err.message).toContain('GITNEXUS_LBUG_BUFFER_POOL_SIZE');
        expect(err.cause).toBe(native);
        expect(otherClasses(err)).toEqual(noOtherClass);
      },
    );

    it('leaves a writable failure as the same object', async () => {
      const native = new Error(ENGINE_TEXT);
      await expect(withLbugDb(dbPath, fail(native))).rejects.toBe(native);
    });

    it('invokes the custom error formatter it selected with its original receiver', async () => {
      let formatterSelected = false;
      const native = {
        diagnostic: ENGINE_TEXT,
        get toString() {
          if (formatterSelected) return Object.prototype.toString;
          formatterSelected = true;
          return function (this: { diagnostic: string }) {
            formatterSelected = false;
            return this.diagnostic;
          };
        },
      };
      const err = await withLbugDb(dbPath, fail(native), { readOnly: true }).catch((e) => e);
      expect(err.message).toContain(ENGINE_TEXT);
      expect(err.message).toContain('GITNEXUS_LBUG_BUFFER_POOL_SIZE');
      expect(err.cause).toBe(native);
      expect(formatterSelected).toBe(false);
    });

    it('leaves a reserved-lane failure from inside a read-only operation as the same object', async () => {
      await initLbug('vector-in-rest', dbPath, {
        kind: 'vector',
        bufferPoolBytes: 64 * 1024 * 1024,
        threads: 1,
      });
      const native = new Error(ENGINE_TEXT);
      execute.mockRejectedValueOnce(native);
      await expect(
        withLbugDb(dbPath, () => executeParameterized('vector-in-rest', 'RETURN 1', {}), {
          readOnly: true,
        }),
      ).rejects.toBe(native);
    });

    it('keeps a reserved-lane exhaustion string free of the reader remedy', async () => {
      await initLbug('vector-string-in-rest', dbPath, {
        kind: 'vector',
        bufferPoolBytes: 64 * 1024 * 1024,
        threads: 1,
      });
      execute.mockRejectedValueOnce(ENGINE_TEXT);
      const err = await withLbugDb(
        dbPath,
        () => executeParameterized('vector-string-in-rest', 'RETURN 1', {}),
        { readOnly: true },
      ).catch((e) => e);

      expect(err).toBeInstanceOf(Error);
      expect(err.message).toBe(ENGINE_TEXT);
      expect(err.cause).toBe(ENGINE_TEXT);
    });

    it('leaves a reserved-lane open failure from inside a read-only operation as the same object', async () => {
      const native = new Error(ENGINE_TEXT);
      createDb.mockImplementation(() => {
        throw native;
      });
      await expect(
        withLbugDb(
          dbPath,
          () =>
            initLbug('vector-open-in-rest', dbPath, {
              kind: 'vector',
              bufferPoolBytes: 64 * 1024 * 1024,
              threads: 1,
            }),
          { readOnly: true },
        ),
      ).rejects.toBe(native);
    });

    it('names the remedy once when a pool open failure passes through a read-only operation', async () => {
      createDb.mockImplementation(() => {
        throw new Error(ENGINE_TEXT);
      });
      const err = await withLbugDb(dbPath, () => initLbug('nested-open', dbPath), {
        readOnly: true,
      }).catch((e) => e);
      expect(err.message).toContain('LadybugDB could not open nested-open');
      expect(err.message.split('GITNEXUS_LBUG_BUFFER_POOL_SIZE')).toHaveLength(2);
    });
  });

  it('leaves the original failure in place when its custom formatter throws', () => {
    const native = {
      code: 'EIO',
      toString() {
        throw new Error('formatter failed');
      },
    };
    expect(withReadBufferPoolRemedy(native)).toBe(native);
    expect(withWritableRecoveryPoolContext(native)).toBe(native);
  });

  it('keeps the original read-only callback error when its diagnostic conversion fails', async () => {
    const native = {
      code: 'EIO',
      toString() {
        throw new Error('formatter failed');
      },
    };
    await expect(
      withLbugDb(
        dbPath,
        async () => {
          throw native;
        },
        { readOnly: true },
      ),
    ).rejects.toBe(native);
  });

  it('retains the reservation on a callable error with a diagnostic message', async () => {
    const native = Object.assign(() => undefined, { message: ENGINE_TEXT });
    await initLbug('vector-callable', dbPath, {
      kind: 'vector',
      bufferPoolBytes: 64 * 1024 * 1024,
      threads: 1,
    });
    execute.mockRejectedValueOnce(native);
    await expect(
      withLbugDb(dbPath, () => executeParameterized('vector-callable', 'RETURN 1', {}), {
        readOnly: true,
      }),
    ).rejects.toBe(native);
  });

  it('wraps once: a wrapped or marked error comes back unchanged', () => {
    const wrapped = withReadBufferPoolRemedy(new Error(ENGINE_TEXT));
    expect(withReadBufferPoolRemedy(wrapped)).toBe(wrapped);
    const marked = keepPoolErrorAsIs(new Error(ENGINE_TEXT));
    expect(withReadBufferPoolRemedy(marked)).toBe(marked);
  });

  it('does not repeat the invalid GITNEXUS_LBUG_BUFFER_POOL_SIZE warning for each wrapped error', () => {
    vi.stubEnv('GITNEXUS_LBUG_BUFFER_POOL_SIZE', 'abc');
    const cap = _captureLogger();
    try {
      const invalidPoolWarnings = () =>
        cap
          .records()
          .filter(
            (record) =>
              typeof record.msg === 'string' &&
              record.msg.includes('Ignoring invalid GITNEXUS_LBUG_BUFFER_POOL_SIZE'),
          );
      getEffectiveBufferPoolSize('read');
      expect(invalidPoolWarnings()).toHaveLength(1);

      for (const operation of ['prepare', 'execute']) {
        const cause = new Error(`${operation}: ${ENGINE_TEXT}`);
        expect(withReadBufferPoolRemedy(cause)).toMatchObject({
          cause,
          message: expect.stringContaining('GITNEXUS_LBUG_BUFFER_POOL_SIZE'),
        });
      }
      expect(invalidPoolWarnings()).toHaveLength(1);
    } finally {
      cap.restore();
    }
  });
});

describe('pool diagnostics read the message of any thrown value', () => {
  const wrappers = [
    ['writer diagnostic', withWritableRecoveryPoolContext, 'writer buffer pool filled'],
    ['reader remedy', withReadBufferPoolRemedy, 'GITNEXUS_LBUG_BUFFER_POOL_SIZE'],
  ] as const;

  it.each(wrappers)(
    'the %s reads a plain object with a message and keeps it as cause',
    (_label, wrap, marker) => {
      const thrown = { message: ENGINE_TEXT };
      const err = wrap(thrown) as Error & { cause?: unknown };
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toContain(ENGINE_TEXT);
      expect(err.message).toContain(marker);
      expect(err.cause).toBe(thrown);
    },
  );

  it.each(wrappers)(
    'the %s passes a plain object without a message through unchanged',
    (_label, wrap) => {
      const thrown = { code: 'ELBUG' };
      expect(wrap(thrown)).toBe(thrown);
    },
  );

  it.each(wrappers)(
    'the %s passes a thrown number, null, undefined or symbol through unchanged',
    (_label, wrap) => {
      const symbol = Symbol('thrown');
      for (const thrown of [42, null, undefined, symbol]) expect(wrap(thrown)).toBe(thrown);
    },
  );

  it.each(wrappers)('the %s still reads Error and string values', (_label, wrap, marker) => {
    const fromError = wrap(new Error(ENGINE_TEXT)) as Error;
    const fromString = wrap(ENGINE_TEXT) as Error;
    expect(fromError.message).toContain(marker);
    expect(fromString.message).toContain(marker);
    expect(wrap('Binder exception: nothing to do with the pool')).toBe(
      'Binder exception: nothing to do with the pool',
    );
  });
});
