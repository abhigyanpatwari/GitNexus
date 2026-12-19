import fs from 'node:fs/promises';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  acquireIndexLock,
  IndexLockTimeoutError,
  type LockRecord,
} from '../../src/storage/index-lock.js';
import {
  getGroupSyncLockDir,
  GroupSyncLockError,
  withGroupSyncLock,
} from '../../src/core/group/group-lock.js';
import { faultOf } from '../../src/core/fault-class.js';
import { stubProcStartTime } from '../helpers/proc-start-time.js';

const { realAcquireIndexLock } = vi.hoisted(() => ({
  realAcquireIndexLock: { current: undefined as unknown as typeof acquireIndexLock },
}));
vi.mock('../../src/storage/index-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/storage/index-lock.js')>();
  realAcquireIndexLock.current = actual.acquireIndexLock;
  return { ...actual, acquireIndexLock: vi.fn() };
});
vi.mock('../../src/core/logger.js', () => ({ logger: { info: vi.fn() } }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});
const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');

// Longer than this host's name, so never equal to it.
const FOREIGN_HOST = `${os.hostname()}-foreign`;

const holder: LockRecord = {
  v: 1,
  pid: 1234,
  hostname: 'host',
  startTime: null,
  token: 'token',
  invocationId: 'invocation',
  acquiredAt: '',
};

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

describe('group sync lock timeouts', () => {
  const syncWithLockError = async (cause: IndexLockTimeoutError) => {
    vi.mocked(acquireIndexLock).mockRejectedValueOnce(cause);
    const error = await withGroupSyncLock(path.resolve('fault-group'), async () => 'ran').catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(GroupSyncLockError);
    expect(error).toMatchObject({ reason: 'timeout' });
    return error;
  };

  it('another sync holding the lock is a client fault', async () => {
    const error = await syncWithLockError(
      new IndexLockTimeoutError(holder, 10, true, undefined, true),
    );
    expect(faultOf(error)).toBe('client');
  });

  it('a named holder not proven alive is a server fault', async () => {
    const error = await syncWithLockError(new IndexLockTimeoutError(holder, 10, true));
    expect(faultOf(error)).toBe('server');
  });

  it('a stuck acquisition guard is a server fault', async () => {
    const error = await syncWithLockError(
      new IndexLockTimeoutError(holder, 10, false, '/locks/analyze.lock.guard'),
    );
    expect(faultOf(error)).toBe('server');
  });

  it('a lock with no live holder (malformed or vanishing) is a server fault', async () => {
    const error = await syncWithLockError(new IndexLockTimeoutError(holder, 10, false));
    expect(faultOf(error)).toBe('server');
  });

  it('a live holder the backend cannot name (socket) is a client fault', async () => {
    const error = await syncWithLockError(
      new IndexLockTimeoutError(holder, 10, false, undefined, true),
    );
    expect(faultOf(error)).toBe('client');
  });
});

describe('group sync lock timeouts on the file lock', () => {
  let restorePlatform: (() => void) | undefined;
  afterEach(() => {
    restorePlatform?.();
    restorePlatform = undefined;
  });
  const startTimes = (startTime: string | null, state?: string) => {
    restorePlatform = stubProcStartTime(
      vi.mocked(readFileSync),
      actualFs.readFileSync,
      startTime,
      state,
    );
  };

  /**
   * Time out a real file-lock acquisition against a record seeded in the group's
   * lock dir. `onWait` runs once the first inspection has seen the holder.
   */
  const syncAgainstRecord = async (
    record: Partial<LockRecord>,
    onWait?: (lockPath: string) => void,
  ) => {
    const groupDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-group-lock-fault-'));
    try {
      const lockDir = getGroupSyncLockDir(groupDir);
      await fs.mkdir(lockDir, { recursive: true });
      await fs.writeFile(
        path.join(lockDir, 'analyze.lock'),
        JSON.stringify({ ...holder, hostname: os.hostname(), ...record }),
      );
      vi.stubEnv('GITNEXUS_INDEX_LOCK_BACKEND', 'file');
      const lockPath = path.join(lockDir, 'analyze.lock');
      vi.mocked(acquireIndexLock).mockImplementationOnce((dir, opts) =>
        realAcquireIndexLock.current(dir, {
          ...opts,
          timeoutMs: 200,
          pollMs: 20,
          // Called synchronously, before the next inspection is scheduled.
          onWaitStart: (seen) => {
            opts?.onWaitStart?.(seen);
            onWait?.(lockPath);
          },
        }),
      );
      const error = await withGroupSyncLock(groupDir, async () => 'ran').catch(
        (err: unknown) => err,
      );
      expect(error).toMatchObject({ reason: 'timeout' });
      return error;
    } finally {
      await fs.rm(groupDir, { recursive: true, force: true });
    }
  };

  it('a record from this host whose live pid has the recorded start time is a client fault', async () => {
    startTimes('4242');
    const error = await syncAgainstRecord({ pid: process.pid, startTime: '4242' });
    expect(faultOf(error)).toBe('client');
  });

  // A live pid alone may be a reused one, held by an orphaned lock until it is removed.
  it.each([
    ['whose start time cannot be read here', null, '4242'],
    ['that recorded no start time', '4242', null],
  ] as const)('a record from this host %s is a server fault', async (_label, current, recorded) => {
    startTimes(current);
    const error = await syncAgainstRecord({ pid: process.pid, startTime: recorded });
    expect((error as Error).message).toContain(`Held by pid ${process.pid}`);
    expect(faultOf(error)).toBe('server');
  });

  // Its pid and start time would prove a live holder here; only the host rules it out.
  it('a record from another host, whose liveness is unknowable, is a server fault', async () => {
    startTimes('4242');
    const error = await syncAgainstRecord({
      pid: process.pid,
      startTime: '4242',
      hostname: FOREIGN_HOST,
    });
    expect((error as Error).message).toContain(`Held by pid ${process.pid} on ${FOREIGN_HOST}`);
    expect(faultOf(error)).toBe('server');
  });

  // The wait then times out on a guard nobody releases, so no guarded inspection
  // runs again; the timeout reads the lock file once more, and the record it
  // holds then decides whether a live process kept the lock.
  const orphanGuard = (lockPath: string) => writeFileSync(`${lockPath}.guard`, 'orphan');

  // A zombie or dead process still answers kill(pid, 0) and keeps its start time.
  it.each(['Z', 'X', 'x'])(
    'a record from this host whose process is in state %s is a server fault',
    async (state) => {
      startTimes('4242', state);
      const error = await syncAgainstRecord({ pid: process.pid, startTime: '4242' });
      expect((error as Error).message).toContain(`Held by pid ${process.pid}`);
      expect(faultOf(error)).toBe('server');
    },
  );

  it('a live holder that still holds the lock when the guard wait times out is a client fault', async () => {
    startTimes('4242');
    const error = await syncAgainstRecord({ pid: process.pid, startTime: '4242' }, orphanGuard);
    expect(faultOf(error)).toBe('client');
  });

  // The lock changes hands after the last inspection. The message names the
  // holder the wait saw; the class follows the one that holds the lock now.
  it.each([
    ['another holder proven alive', 'client', {}],
    ['a holder from another host', 'server', { hostname: FOREIGN_HOST }],
  ] as const)(
    'a lock taken over by %s before the guard wait timed out names the earlier holder and gives a %s fault',
    async (_label, expected, next) => {
      startTimes('4242');
      const error = await syncAgainstRecord({ pid: process.pid, startTime: '4242' }, (lockPath) => {
        writeFileSync(
          lockPath,
          JSON.stringify({
            ...holder,
            hostname: os.hostname(),
            pid: process.ppid,
            startTime: '4242',
            token: 'next-token',
            invocationId: 'next-invocation',
            ...next,
          }),
        );
        orphanGuard(lockPath);
      });
      const earlierHolder = process.pid;
      expect((error as Error).message).toContain(`Held by pid ${earlierHolder}`);
      expect(faultOf(error)).toBe(expected);
    },
  );

  it('a live holder that released the lock before the guard wait timed out is a server fault', async () => {
    startTimes('4242');
    const error = await syncAgainstRecord({ pid: process.pid, startTime: '4242' }, (lockPath) => {
      rmSync(lockPath);
      orphanGuard(lockPath);
    });
    expect((error as Error).message).toContain('Held by pid');
    expect(faultOf(error)).toBe('server');
  });
});
