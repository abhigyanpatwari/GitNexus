/**
 * `LocalBackend.symbolsForRanges` (#1901) with the query layer mocked: the two
 * outcomes a real engine cannot easily produce on demand, a failed graph read
 * and an output over the symbol cap. A failed batch marks only its own files'
 * ranges `lookup-failed` (not `file-not-indexed` / `no-symbol-in-range`); files in
 * the other batches still resolve.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_OUTPUT_SYMBOLS } from '../../src/mcp/local/symbols-for-ranges.js';

const { executeParameterized } = vi.hoisted(() => ({ executeParameterized: vi.fn() }));

vi.mock('../../src/core/lbug/pool-adapter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/lbug/pool-adapter.js')>()),
  executeParameterized,
}));

import { LocalBackend } from '../../src/mcp/local/local-backend.js';

const handle = { name: 'r', lbugPath: '/nonexistent/lbug', lastCommit: 'abc1234' };

/** Answers the File query with `files`, the symbol query with `symbols`. */
const answer = (files: () => unknown, symbols: () => unknown) =>
  executeParameterized.mockImplementation(async (_path: string, query?: string) => {
    if (query?.includes('MATCH (f:File)')) return files();
    if (query?.includes('UNWIND $bounds')) return symbols();
    return [];
  });

type Result = {
  symbols: unknown[];
  unmatchedRanges: { index: number; reason: string }[];
  truncation: unknown;
  partial?: boolean;
};
/** The private surface this file drives directly. */
type Internals = {
  ensureInitialized(): Promise<void>;
  symbolsForRanges(repo: typeof handle, params: object): Promise<Result>;
};

async function run(ranges: unknown[]): Promise<Result> {
  const backend = new LocalBackend() as unknown as Internals;
  vi.spyOn(backend, 'ensureInitialized').mockResolvedValue(undefined);
  return backend.symbolsForRanges(handle, { side: 'new', ranges: { ranges } });
}

describe('LocalBackend.symbolsForRanges', () => {
  beforeEach(() => executeParameterized.mockReset());

  it('flags the result partial when the File read fails, instead of reporting a clean miss', async () => {
    answer(
      () => Promise.reject(new Error('Buffer manager exception')),
      () => [],
    );
    const result = await run([{ filePath: 'a.ts', startLine: 1, endLine: 1 }]);
    expect(result.partial).toBe(true);
    expect(result.symbols).toEqual([]);
  });

  it('flags the result partial when the symbol read fails', async () => {
    answer(
      () => [{ filePath: 'a.ts' }],
      () => Promise.reject(new Error('Buffer manager exception')),
    );
    const result = await run([{ filePath: 'a.ts', startLine: 1, endLine: 1 }]);
    expect(result.partial).toBe(true);
  });

  it('cuts the symbol list at the cap and reports it in truncation', async () => {
    const total = MAX_OUTPUT_SYMBOLS + 5;
    answer(
      () => [{ filePath: 'a.ts' }],
      () =>
        Array.from({ length: total }, (_, i) => ({
          id: `Function:a.ts:f${i}`,
          name: `f${i}`,
          type: 'Function',
          filePath: 'a.ts',
          startLine: i,
          endLine: i,
        })),
    );
    const result = await run([{ filePath: 'a.ts', startLine: 1, endLine: total }]);
    expect(result.symbols).toHaveLength(MAX_OUTPUT_SYMBOLS);
    expect(result.truncation).toEqual({ symbols: { returned: MAX_OUTPUT_SYMBOLS, total } });
    expect(result.partial).toBeUndefined();
  });

  // 101 distinct files: the first 100 form one batch, the last file a second one.
  const FILE_COUNT = 101;
  const files = Array.from({ length: FILE_COUNT }, (_, i) => `f${i}.ts`);
  const ranges = files.map((filePath) => ({ filePath, startLine: 1, endLine: 1 }));
  const symbolIn = (filePath: string) => ({
    id: `Function:${filePath}:f`,
    name: 'f',
    type: 'Function',
    filePath,
    startLine: 0,
    endLine: 0,
  });
  /** Answers the File and symbol queries per batch; `fail` picks the batches that throw. */
  const answerBatches = (opts: { failFiles?: string; failSymbols?: string }) =>
    executeParameterized.mockImplementation(
      async (_path: string, query?: string, params?: { paths: string[] }) => {
        const paths = params?.paths ?? [];
        if (query?.includes('MATCH (f:File)')) {
          if (opts.failFiles !== undefined && paths.includes(opts.failFiles)) {
            throw new Error('Buffer manager exception');
          }
          return paths.map((filePath) => ({ filePath }));
        }
        if (query?.includes('UNWIND $bounds')) {
          if (opts.failSymbols !== undefined && paths.includes(opts.failSymbols)) {
            throw new Error('Buffer manager exception');
          }
          return paths.map(symbolIn);
        }
        return [];
      },
    );

  it('reports lookup-failed for the files of a failed File batch and resolves the rest', async () => {
    answerBatches({ failFiles: 'f0.ts' });
    const result = await run(ranges);
    expect(result.partial).toBe(true);
    expect(result.unmatchedRanges).toHaveLength(100);
    expect(result.unmatchedRanges.every((u) => u.reason === 'lookup-failed')).toBe(true);
    expect(result.unmatchedRanges.map((u) => u.index)).toEqual(
      Array.from({ length: 100 }, (_, i) => i),
    );
    expect(result.symbols).toHaveLength(1);
  });

  it('reports lookup-failed, not no-symbol-in-range, for the files of a failed symbol batch', async () => {
    answerBatches({ failSymbols: 'f0.ts' });
    const result = await run(ranges);
    expect(result.partial).toBe(true);
    expect(result.unmatchedRanges).toHaveLength(100);
    expect(result.unmatchedRanges.every((u) => u.reason === 'lookup-failed')).toBe(true);
    expect(result.unmatchedRanges.map((u) => u.index)).toEqual(
      Array.from({ length: 100 }, (_, i) => i),
    );
    expect(result.symbols).toHaveLength(1);
  });

  it('never resolves a failed-batch path to a suffix match from another batch, and keeps parser reasons', async () => {
    // `a.ts` is in the failed first batch; the second batch (`z.ts`) also returns `x/a.ts`.
    const wanted = ['a.ts', ...files.slice(1, 100), 'z.ts'];
    executeParameterized.mockImplementation(
      async (_path: string, query?: string, params?: { paths: string[] }) => {
        const paths = params?.paths ?? [];
        if (query?.includes('MATCH (f:File)')) {
          if (paths.includes('a.ts')) throw new Error('Buffer manager exception');
          return [{ filePath: 'x/a.ts' }, { filePath: 'z.ts' }];
        }
        if (query?.includes('UNWIND $bounds')) return paths.map(symbolIn);
        return [];
      },
    );
    const result = await run([
      ...wanted.map((filePath) => ({ filePath, startLine: 1, endLine: 1 })),
      { filePath: 'z.ts', startLine: 0, endLine: 1 },
      { filePath: 'z.ts', side: 'old', startLine: 1, endLine: 1 },
    ]);
    const reasonAt = (index: number) =>
      result.unmatchedRanges.find((u) => u.index === index)?.reason;
    expect(result.partial).toBe(true);
    expect(reasonAt(0)).toBe('lookup-failed');
    expect(reasonAt(101)).toBe('invalid-range');
    expect(reasonAt(102)).toBe('other-side');
    expect(result.unmatchedRanges.filter((u) => u.reason === 'lookup-failed')).toHaveLength(100);
    expect(result.symbols).toMatchObject([{ id: 'Function:z.ts:f' }]);
  });
});
