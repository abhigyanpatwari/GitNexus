import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { prepare, execute, readOnly, loadVector } = vi.hoisted(() => ({
  prepare: vi.fn(),
  execute: vi.fn(),
  readOnly: vi.fn(() => false),
  loadVector: vi.fn(async () => false),
}));

vi.mock('@ladybugdb/core', () => ({
  default: {
    Connection: vi.fn(function (this: any) {
      this.prepare = prepare;
      this.execute = execute;
      this.close = vi.fn().mockResolvedValue(undefined);
    }),
  },
}));
vi.mock('../../src/core/lbug/lbug-adapter.js', () => ({
  isReadOnlyDbError: readOnly,
  loadFTSExtension: async () => false,
  loadVectorExtension: loadVector,
}));
vi.mock('../../src/core/lbug/query-memory-guard.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/lbug/query-memory-guard.js')>()),
  queryMemoryGuard: { begin: () => ({}), end: () => {} },
}));

import {
  closeLbug,
  ensureVectorExtension,
  executeParameterized,
  initLbugWithDb,
} from '../../src/core/lbug/pool-adapter.js';
import {
  engineExceptionFault,
  engineMissingParameter,
} from '../../src/core/lbug/engine-exception.js';
import { SymbolIdentityError } from '../../src/core/lbug/query-result-integrity.js';
import {
  createFaultScope,
  engineFaultOf,
  faultOf,
  queryStageOf,
  reportCaughtFault,
} from '../../src/core/fault-class.js';

const REPO = 'fault-class-pool';
const query = () => executeParameterized(REPO, 'RETURN 1 AS n', {}).catch((e) => e);

describe('read pool fault marks', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    readOnly.mockReturnValue(false);
    loadVector.mockResolvedValue(false);
    prepare.mockResolvedValue({ isSuccess: () => true });
    execute.mockResolvedValue({ getAll: async () => [{ n: 1 }], close: vi.fn() });
    await initLbugWithDb(REPO, {} as any, '/tmp/fault-class-pool-db');
  });

  afterEach(async () => {
    await closeLbug();
    vi.useRealTimers();
  });

  it('marks an uninitialized pool as a server fault without a query stage', async () => {
    const error = await executeParameterized('missing-repo', 'RETURN 1', {}).catch((e) => e);
    expect(error.message).toBe(
      'LadybugDB not initialized for repo "missing-repo". Call initLbug first.',
    );
    expect(faultOf(error)).toBe('server');
    expect(queryStageOf(error)).toBeUndefined();
    expect(Object.keys(error)).toEqual([]);
  });

  it('marks a native prepare failure with the prepare stage', async () => {
    prepare.mockResolvedValueOnce({
      isSuccess: () => false,
      getErrorMessage: async () => 'Parser exception: bad',
    });
    const error = await query();
    expect(error.message).toBe('Prepare failed: Parser exception: bad');
    expect(faultOf(error)).toBe('server');
    expect(queryStageOf(error)).toBe('prepare');
  });

  it('rethrows the same native execute error with the execute stage', async () => {
    const native = new Error('IO exception: synthetic');
    execute.mockRejectedValueOnce(native);
    const error = await query();
    expect(error).toBe(native);
    expect(error.message).toBe('IO exception: synthetic');
    expect(faultOf(error)).toBe('server');
    expect(queryStageOf(error)).toBe('execute');
  });

  it('keeps the read-only wrapper text and stages it as execute', async () => {
    const native = new Error('Cannot execute write operations in a read-only database!');
    readOnly.mockReturnValueOnce(true);
    execute.mockRejectedValueOnce(native);
    const error = await query();
    expect(error.message).toBe('Write operations are not allowed. The pool adapter is read-only.');
    expect(error.cause).toBe(native);
    expect(queryStageOf(error)).toBe('execute');
  });

  it('stages the adapter timeout as execute', async () => {
    vi.useFakeTimers();
    let release!: (value: unknown) => void;
    execute.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    const pending = query();
    await vi.advanceTimersByTimeAsync(30_001);
    release({ getAll: async () => [], close: vi.fn() });
    const error = await pending;
    expect(error.message).toBe('Query timed out after 30000ms');
    expect(faultOf(error)).toBe('server');
    expect(queryStageOf(error)).toBe('execute');
  });

  it('stages a timeout during prepare as prepare', async () => {
    vi.useFakeTimers();
    let release!: (value: unknown) => void;
    prepare.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    const pending = query();
    await vi.advanceTimersByTimeAsync(30_001);
    release({ isSuccess: () => true });
    const error = await pending;
    expect(error.message).toBe('Query timed out after 30000ms');
    expect(faultOf(error)).toBe('server');
    expect(queryStageOf(error)).toBe('prepare');
  });

  const vectorQuery = () =>
    executeParameterized(
      REPO,
      "CALL QUERY_VECTOR_INDEX('CodeEmbedding', 'code_embedding_idx', [0.1], 3) RETURN *",
      {},
    ).catch((e) => e);

  it('stages a vector query failure when VECTOR is loaded on its Database', async () => {
    loadVector.mockResolvedValue(true);
    execute.mockRejectedValueOnce(new Error('Runtime exception: synthetic'));
    const error = await vectorQuery();
    expect(error.message).toBe('Runtime exception: synthetic');
    expect(queryStageOf(error)).toBe('execute');
  });

  it('does not stage a vector query whose pool was re-initialized after the VECTOR preflight', async () => {
    // The preflight loads VECTOR on the original Database, then a re-init
    // replaces the pool with one on a Database that never loaded it.
    loadVector.mockImplementationOnce(async () => {
      await closeLbug(REPO);
      await initLbugWithDb(REPO, {} as never, '/tmp/fault-class-pool-db-reopened');
      return true;
    });
    execute.mockRejectedValueOnce(
      new Error('Catalog exception: QUERY_VECTOR_INDEX does not exist'),
    );
    const error = await vectorQuery();
    expect(error.message).toBe('Catalog exception: QUERY_VECTOR_INDEX does not exist');
    expect(queryStageOf(error)).toBeUndefined();
    expect(faultOf(error)).toBe('server');
  });

  it("stages a vector query whose connection's Database loaded VECTOR after a failed preflight", async () => {
    // The preflight fails on a Database that never loaded VECTOR while a re-init
    // replaces the pool with one on a Database that does load it.
    await closeLbug(REPO);
    await initLbugWithDb(REPO, {} as never, '/tmp/fault-class-pool-db-no-vector');
    loadVector.mockImplementationOnce(async () => {
      await closeLbug(REPO);
      await initLbugWithDb(REPO, {} as never, '/tmp/fault-class-pool-db-vector');
      loadVector.mockResolvedValueOnce(true);
      expect(await ensureVectorExtension(REPO)).toBe(true);
      throw new Error('synthetic VECTOR load failure');
    });
    prepare.mockResolvedValueOnce({
      isSuccess: () => false,
      getErrorMessage: async () => 'Parser exception: Invalid input <CALL QUERY_VECTOR_INDEX(>',
    });
    const error = await vectorQuery();
    expect(loadVector).toHaveBeenCalledTimes(2);
    expect(queryStageOf(error)).toBe('prepare');
    const scope = createFaultScope();
    scope.run(() => reportCaughtFault(error, { clientQuery: true }));
    expect(scope.fault()).toBe('client');
  });

  it('marks vector extension failures as server faults', async () => {
    const error = await ensureVectorExtension('missing-repo').catch((e) => e);
    expect(error.message).toBe(
      'LadybugDB not initialized for repo "missing-repo". Call initLbug first.',
    );
    expect(faultOf(error)).toBe('server');
  });

  it('marks an invalid symbol identity as a server fault', () => {
    const error = new SymbolIdentityError();
    expect(error.name).toBe('SymbolIdentityError');
    expect(faultOf(error)).toBe('server');
  });
});

describe('engine exception categories', () => {
  it.each([
    ['Parser', 'client'],
    ['Binder', 'client'],
    ['Catalog', 'client'],
    ['Conversion', 'client'],
    ['Runtime', 'client'],
    ['Overflow', 'client'],
    ['IO', 'server'],
    ['Buffer manager', 'server'],
    ['Storage', 'server'],
    ['Connection', 'server'],
    ['Copy', 'server'],
  ] as const)('a %s exception is a %s fault', (category, fault) => {
    expect(engineExceptionFault(`${category} exception: synthetic`)).toBe(fault);
  });

  // A Runtime exception that wraps another known category takes the wrapped one.
  it.each([
    [
      'Runtime exception: IO exception: Error renaming file /x/lbug.wal to /x/lbug.wal.checkpoint. ErrorMessage: Permission denied',
      'server',
    ],
    ['Runtime exception: Binder exception: x', 'client'],
    ['Runtime exception: Divide by zero.', 'client'],
    ['Runtime exception: Unknown exception: x', 'client'],
    ['IO exception: Binder exception: x', 'server'],
    ['Copy exception: Error in file a.csv on line 3: Conversion exception: x', 'server'],
  ] as const)('%j is a %s fault', (message, fault) => {
    expect(engineExceptionFault(message)).toBe(fault);
  });

  // A Runtime exception about the database's own state is the server's.
  it.each([
    'Runtime exception: Trying to read a database file with a different version. Database file version: 43, Current build storage version: 42',
    'Runtime exception: Corrupted wal file. Read out invalid WAL record type.',
    "Runtime exception: FTS index 'Method.method_fts' is inconsistent: 3 rows are missing.",
  ])('%j is a server fault', (message) => {
    expect(engineExceptionFault(message)).toBe('server');
  });

  it.each([
    'Unknown exception: synthetic',
    'parser exception: lower-case category',
    'Error: Parser exception: not at the start',
    'Parser exception without the separator',
    'Query timed out after 30000ms',
    '',
    'Connection Exception: We do not support prepare multiple statements.',
    'Parameter nmae not found.',
  ])('%j names no known category', (message) => {
    expect(engineExceptionFault(message)).toBe('unrecognized');
  });

  it.each([
    ['Parameter nmae not found.', ['nmae'], true],
    ['Prepare failed: Parameter nmae not found.', ['nmae'], true],
    ['Parameter `my param` not found.', ['`my param`'], true],
    ['Parameter other not found.', ['nmae'], false],
    ['Parameter nmae not found. Extra.', ['nmae'], false],
    ['Error: Parameter nmae not found.', ['nmae'], false],
    ['Parameter nmae not found', ['nmae'], false],
    ['Parameter nmae not found.', [], false],
  ] as const)('%j is the missing-parameter report for %j: %s', (message, names, expected) => {
    expect(engineMissingParameter(message, names)).toBe(expected);
  });

  it('a missing-parameter report must be a string', () => {
    expect(engineMissingParameter(undefined, ['nmae'])).toBe(false);
  });

  it('a message that is not a string names no known category', () => {
    expect(engineExceptionFault(undefined)).toBe('unrecognized');
    expect(engineExceptionFault(42)).toBe('unrecognized');
  });
});

describe('engine classes on read pool errors', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    readOnly.mockReturnValue(false);
    loadVector.mockResolvedValue(false);
    prepare.mockResolvedValue({ isSuccess: () => true });
    execute.mockResolvedValue({ getAll: async () => [{ n: 1 }], close: vi.fn() });
    await initLbugWithDb(REPO, {} as never, '/tmp/fault-class-pool-db');
  });

  afterEach(async () => {
    await closeLbug();
    vi.useRealTimers();
  });

  it.each([
    ['execute', () => execute.mockRejectedValueOnce(new Error('IO exception: disk')), 'server'],
    ['prepare', () => prepare.mockRejectedValueOnce(new Error('Binder exception: x')), 'client'],
    [
      'getAll',
      () =>
        execute.mockResolvedValueOnce({
          getAll: () => Promise.reject(new Error('Storage exception: page')),
          close: vi.fn(),
        }),
      'server',
    ],
  ] as const)('a native %s rejection carries its engine class', async (_call, fail, fault) => {
    fail();
    const error = await query();
    expect(engineFaultOf(error)).toBe(fault);
  });

  // The pool replaces buffer-pool exhaustion with a new error naming the remedy.
  it("a full buffer pool under the caller's cypher stays a server fault once the pool wraps it", async () => {
    const native = new Error(
      'Buffer manager exception: Unable to allocate memory! The buffer pool is full and no memory could be freed!',
    );
    execute.mockRejectedValueOnce(native);
    const error = await query();
    expect(error).not.toBe(native);
    expect(error.cause).toBe(native);
    expect(error.message).toContain('The reader buffer pool');
    expect(queryStageOf(error)).toBe('execute');
    expect(engineFaultOf(error)).toBe('server');
    const scope = createFaultScope();
    scope.run(() => reportCaughtFault(error, { clientQuery: true }));
    expect(scope.fault()).toBe('server');
  });

  it('an engine error without a recognized category is a server fault', async () => {
    execute.mockRejectedValueOnce(new Error('Parameter nmae not found.'));
    expect(engineFaultOf(await query())).toBe('server');
  });

  it.each([
    [
      'isSuccess',
      {
        isSuccess: () => {
          throw new Error('native isSuccess failed');
        },
      },
    ],
    [
      'getErrorMessage',
      {
        isSuccess: () => false,
        getErrorMessage: () => {
          throw new Error('native getErrorMessage failed');
        },
      },
    ],
  ] as const)('a throwing native %s is a server fault', async (method, statement) => {
    prepare.mockResolvedValueOnce(statement);
    const error = await query();
    expect(error.message).toBe(`native ${method} failed`);
    expect(engineFaultOf(error)).toBe('server');
    expect(queryStageOf(error)).toBe('prepare');
  });

  it('a failed prepare that reports the database state is a server fault under cypher', async () => {
    prepare.mockResolvedValueOnce({
      isSuccess: () => false,
      getErrorMessage: async () =>
        "Runtime exception: FTS index 'Method.method_fts' is inconsistent: 3 rows are missing.",
    });
    const error = await query();
    const scope = createFaultScope();
    scope.run(() => reportCaughtFault(error, { clientQuery: true }));
    expect(scope.fault()).toBe('server');
  });

  it('a failed prepare carries the class of the engine message it wraps', async () => {
    prepare.mockResolvedValueOnce({
      isSuccess: () => false,
      getErrorMessage: async () => 'Catalog exception: no such table',
    });
    const error = await query();
    expect(error.message).toBe('Prepare failed: Catalog exception: no such table');
    expect(engineFaultOf(error)).toBe('client');
  });

  it('errors the adapter raises carry no engine class', async () => {
    readOnly.mockReturnValueOnce(true);
    execute.mockRejectedValueOnce(
      new Error('Connection exception: Cannot execute write operations in a read-only database!'),
    );
    const readOnlyError = await query();
    expect(readOnlyError.message).toBe(
      'Write operations are not allowed. The pool adapter is read-only.',
    );
    expect(engineFaultOf(readOnlyError)).toBeUndefined();
    expect(engineFaultOf(readOnlyError.cause)).toBe('server');

    vi.useFakeTimers();
    let release!: (value: unknown) => void;
    execute.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    const pending = query();
    await vi.advanceTimersByTimeAsync(30_001);
    release({ getAll: async () => [], close: vi.fn() });
    const timeout = await pending;
    expect(timeout.message).toBe('Query timed out after 30000ms');
    expect(engineFaultOf(timeout)).toBeUndefined();
  });

  const classOf = (error: unknown, clientQuery: boolean) => {
    const scope = createFaultScope();
    scope.run(() => reportCaughtFault(error, clientQuery ? { clientQuery } : undefined));
    return scope.fault();
  };

  it("a JS error while running the caller's statement is not the caller's", async () => {
    execute.mockResolvedValueOnce({ getAll: async () => undefined, close: vi.fn() });
    const error = await query();
    expect(error).toBeInstanceOf(TypeError);
    expect(queryStageOf(error)).toBe('execute');
    expect(classOf(error, true)).toBe('server');
  });

  // The pool's own refusals of a statement: the caller's only under its own query.
  it('the read-only refusal and both timeouts are client only under clientQuery', async () => {
    readOnly.mockReturnValueOnce(true);
    execute.mockRejectedValueOnce(
      new Error('Connection exception: Cannot execute write operations in a read-only database!'),
    );
    const readOnlyError = await query();

    let release!: (value: unknown) => void;
    prepare.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    const pendingDeadline = query();
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
    const now = vi.spyOn(performance, 'now').mockReturnValue(Number.MAX_SAFE_INTEGER);
    release({ isSuccess: () => true });
    const deadlineError = await pendingDeadline;
    now.mockRestore();
    expect(deadlineError.message).toBe('Query timed out after 30000ms');
    expect(queryStageOf(deadlineError)).toBe('prepare');

    vi.useFakeTimers();
    execute.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    const pendingRace = query();
    await vi.advanceTimersByTimeAsync(30_001);
    release({ getAll: async () => [], close: vi.fn() });
    const raceError = await pendingRace;
    expect(raceError.message).toBe('Query timed out after 30000ms');

    for (const error of [readOnlyError, deadlineError, raceError]) {
      expect([classOf(error, true), classOf(error, false)]).toEqual(['client', 'server']);
    }
  });
});
