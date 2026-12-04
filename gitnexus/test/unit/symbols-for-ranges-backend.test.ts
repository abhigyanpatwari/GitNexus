/**
 * `LocalBackend.symbolsForRanges` (#1901) with the query layer mocked: the two
 * outcomes a real engine cannot easily produce on demand, a failed graph read
 * and an output over the symbol cap. A failed batch marks only its own files'
 * ranges `lookup-failed` (not `file-not-indexed` / `no-symbol-in-range`); files in
 * the other batches still resolve. Also: a failed-batch path never resolves to a
 * suffix match from another batch, a file's bounds split across a failed and a
 * successful symbol batch make every range of that file `lookup-failed`, one
 * bound per cluster of ranges (no gap reads, an enclosing symbol returned once,
 * unusable ids counted once), the per-file bound cap leaves the matched
 * symbols and unmatched ranges identical to the uncapped ones, and the
 * `LIMIT MAX_SYMBOL_QUERY_ROWS + 1` guard isolates overflowing batches per file
 * so only a truly oversized file fails closed (`lookup-failed` + `partial` +
 * `symbol-query-row-limit` warning), dirty working-tree provenance is disclosed
 * even when `expectedCommit` matches, and overlapping inputs cap total
 * `matchedRanges` associations with explicit `truncation.matchedRanges`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_OUTPUT_MATCHED_RANGES,
  MAX_OUTPUT_SYMBOLS,
  MAX_SYMBOL_QUERY_ROWS,
} from '../../src/mcp/local/symbols-for-ranges.js';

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
  indexedWorkingTree?: string;
  symbols: unknown[];
  unmatchedRanges: { index: number; reason: string }[];
  warnings?: { code: string; [key: string]: unknown }[];
  truncation: unknown;
  partial?: boolean;
};
/** The private surface this file drives directly. */
type Internals = {
  ensureInitialized(): Promise<void>;
  readToolMetadata(
    repo: typeof handle,
  ): Promise<{ indexCoverage?: { dirtyPaths?: string[] } } | null>;
  symbolsForRanges(repo: typeof handle, params: object): Promise<Result>;
};

async function run(
  ranges: unknown[],
  opts?: { expectedCommit?: string; dirtyPaths?: string[] },
): Promise<Result> {
  const backend = new LocalBackend() as unknown as Internals;
  vi.spyOn(backend, 'ensureInitialized').mockResolvedValue(undefined);
  if (opts?.dirtyPaths !== undefined) {
    vi.spyOn(backend, 'readToolMetadata').mockResolvedValue({
      indexCoverage: { dirtyPaths: opts.dirtyPaths },
    });
  }
  return backend.symbolsForRanges(handle, {
    side: 'new',
    ranges: { ranges, ...(opts?.expectedCommit && { expectedCommit: opts.expectedCommit }) },
  });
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
    const first = 6_000;
    const second = MAX_OUTPUT_SYMBOLS + 5 - first;
    const total = first + second;
    const byFile = new Map([
      [
        'a.ts',
        Array.from({ length: first }, (_, i) => ({
          id: `Function:a.ts:f${i}`,
          name: `f${i}`,
          type: 'Function',
          filePath: 'a.ts',
          startLine: i,
          endLine: i,
        })),
      ],
      [
        'b.ts',
        Array.from({ length: second }, (_, i) => ({
          id: `Function:b.ts:f${i}`,
          name: `f${i}`,
          type: 'Function',
          filePath: 'b.ts',
          startLine: i,
          endLine: i,
        })),
      ],
    ]);
    executeParameterized.mockImplementation(
      async (_path: string, query?: string, params?: { paths: string[] }) => {
        if (query?.includes('MATCH (f:File)')) return [{ filePath: 'a.ts' }, { filePath: 'b.ts' }];
        if (query?.includes('UNWIND $bounds')) {
          return params!.paths
            .flatMap((p) => byFile.get(p) ?? [])
            .slice(0, MAX_SYMBOL_QUERY_ROWS + 1);
        }
        return [];
      },
    );
    const result = await run([
      { filePath: 'a.ts', startLine: 1, endLine: first },
      { filePath: 'b.ts', startLine: 1, endLine: second },
    ]);
    expect(result.symbols).toHaveLength(MAX_OUTPUT_SYMBOLS);
    expect(result.truncation).toEqual({ symbols: { returned: MAX_OUTPUT_SYMBOLS, total } });
    expect(result.partial).toBeUndefined();
  });

  it('caps symbol queries with an unordered LIMIT and isolates an overflowing file from siblings', async () => {
    const queries: string[] = [];
    const bigRows = Array.from({ length: MAX_SYMBOL_QUERY_ROWS + 1 }, (_, i) => ({
      id: `Function:big.ts:f${i}`,
      name: `f${i}`,
      type: 'Function',
      filePath: 'big.ts',
      startLine: i,
      endLine: i,
    }));
    const okRow = {
      id: 'Function:ok.ts:f0',
      name: 'f0',
      type: 'Function',
      filePath: 'ok.ts',
      startLine: 0,
      endLine: 0,
    };
    executeParameterized.mockImplementation(
      async (_path: string, query?: string, params?: { paths: string[] }) => {
        if (query?.includes('MATCH (f:File)')) {
          return [{ filePath: 'big.ts' }, { filePath: 'ok.ts' }];
        }
        if (query?.includes('UNWIND $bounds')) {
          queries.push(query);
          const rows = params!.paths.flatMap((p) => (p === 'big.ts' ? bigRows : [okRow]));
          return rows.slice(0, MAX_SYMBOL_QUERY_ROWS + 1);
        }
        return [];
      },
    );
    const result = await run([
      { filePath: 'big.ts', startLine: 1, endLine: MAX_SYMBOL_QUERY_ROWS + 1 },
      { filePath: 'ok.ts', startLine: 1, endLine: 1 },
    ]);
    expect(queries.length).toBeGreaterThan(0);
    for (const q of queries) {
      expect(q).toContain(`LIMIT ${MAX_SYMBOL_QUERY_ROWS + 1}`);
      expect(q).not.toContain('ORDER BY');
    }
    expect(result.partial).toBe(true);
    expect(result.symbols.map((s) => (s as { id: string }).id)).toEqual(['Function:ok.ts:f0']);
    expect(result.unmatchedRanges).toEqual([
      expect.objectContaining({ index: 0, filePath: 'big.ts', reason: 'lookup-failed' }),
    ]);
    expect(
      (result as unknown as { warnings: { code: string; limit?: number; fileCount?: number }[] })
        .warnings,
    ).toEqual([
      expect.objectContaining({
        code: 'symbol-query-row-limit',
        limit: MAX_SYMBOL_QUERY_ROWS,
        fileCount: 1,
      }),
    ]);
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
    // Symbol batches follow path order, so `f99.ts` (index 99) sorts last and lands in the second batch.
    expect(result.unmatchedRanges.map((u) => u.index)).toEqual(
      Array.from({ length: FILE_COUNT }, (_, i) => i).filter((i) => i !== 99),
    );
    expect(result.symbols).toHaveLength(1);
  });

  it('never resolves a failed-batch path to a suffix match from another batch, and keeps parser reasons', async () => {
    // `a.ts` is in the failed first batch. `x/a.ts` is requested too, so it lands in the
    // second (successful) batch with `z.ts`, whose File query can legitimately return the
    // indexed `x/a.ts`: it matches the batch's own `x/a.ts` path. The failed batch's `a.ts`
    // is a `/`-suffix of that indexed path, and must still not resolve to it.
    const wanted = ['a.ts', ...files.slice(1, 100), 'x/a.ts', 'z.ts'];
    const indexed = ['x/a.ts', 'z.ts', ...files.slice(1, 100)];
    executeParameterized.mockImplementation(
      async (_path: string, query?: string, params?: { paths: string[] }) => {
        const paths = params?.paths ?? [];
        if (query?.includes('MATCH (f:File)')) {
          if (paths.includes('a.ts')) throw new Error('Buffer manager exception');
          return indexed
            .filter((p) => paths.some((q) => p === q || p.endsWith(`/${q}`)))
            .map((filePath) => ({ filePath }));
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
    expect(reasonAt(102)).toBe('invalid-range');
    expect(reasonAt(103)).toBe('other-side');
    expect(result.unmatchedRanges.filter((u) => u.reason === 'lookup-failed')).toHaveLength(100);
    expect(reasonAt(100)).toBeUndefined();
    // The failed batch's files (`a.ts`, `f1`..`f99`) yield nothing; only the second batch resolves.
    expect(result.symbols.map((sym) => (sym as { id: string }).id).sort()).toEqual([
      'Function:x/a.ts:f',
      'Function:z.ts:f',
    ]);
  });

  it('reports every range of a file lookup-failed when one of its bound batches fails', async () => {
    // 99 files sort before `zz.ts`, so its first cluster fills bound 100 of batch one and
    // its second cluster opens batch two, which fails.
    const many = Array.from({ length: 99 }, (_, i) => `a${String(i).padStart(3, '0')}.ts`);
    executeParameterized.mockImplementation(
      async (
        _path: string,
        query?: string,
        params?: { paths: string[]; bounds?: { path: string }[] },
      ) => {
        if (query?.includes('MATCH (f:File)'))
          return params!.paths.map((filePath) => ({ filePath }));
        if (query?.includes('UNWIND $bounds')) {
          if (params!.bounds!.length === 1) throw new Error('Buffer manager exception');
          return params!.bounds!.map((b) => symbolIn(b.path));
        }
        return [];
      },
    );
    const result = await run([
      ...many.map((filePath) => ({ filePath, startLine: 1, endLine: 1 })),
      { filePath: 'zz.ts', startLine: 1, endLine: 1 },
      { filePath: 'zz.ts', startLine: 500, endLine: 500 },
    ]);
    expect(result.partial).toBe(true);
    expect(result.unmatchedRanges.map((u) => [u.index, u.reason])).toEqual([
      [99, 'lookup-failed'],
      [100, 'lookup-failed'],
    ]);
    expect(result.symbols).toHaveLength(99);
    expect(result.symbols.some((x) => (x as { id: string }).id.includes('zz.ts'))).toBe(false);
  });

  it('gives the same output as the uncapped read when a file has more clusters than the cap', async () => {
    const fns = Array.from({ length: 70 }, (_, i) => ({
      id: `Function:a.ts:f${i}`,
      name: `f${i}`,
      type: 'Function',
      filePath: 'a.ts',
      startLine: 100 * i,
      endLine: 100 * i,
    }));
    // Lives in the gap between ranges 0 and 1, which the cap closes (all gaps tie, lowest lo first).
    const inGap = { ...fns[0], id: 'Function:a.ts:gap', startLine: 50, endLine: 50 };
    const all = [...fns, inGap];
    const seen: { lo: number; hi: number }[] = [];
    executeParameterized.mockImplementation(
      async (_path: string, query?: string, params?: { bounds: typeof seen }) => {
        if (query?.includes('MATCH (f:File)')) return [{ filePath: 'a.ts' }];
        if (query?.includes('UNWIND $bounds')) {
          seen.push(...params!.bounds);
          return params!.bounds.flatMap((b) =>
            all.filter((r) => r.startLine <= b.hi && r.endLine >= b.lo),
          );
        }
        return [];
      },
    );
    const result = await run(
      fns.map((f) => ({ filePath: 'a.ts', startLine: f.startLine + 1, endLine: f.startLine + 1 })),
    );
    expect(seen).toHaveLength(64);
    expect(seen.some((b) => b.lo <= 50 && 50 <= b.hi)).toBe(true);
    expect(result.unmatchedRanges).toEqual([]);
    expect(result.symbols.map((x) => (x as { id: string }).id)).toEqual(fns.map((f) => f.id));
  });

  it('reads one bound per cluster, skips the gap, and returns an enclosing symbol once', async () => {
    const sym = (id: string | null, startLine: number, endLine: number) => ({
      id,
      name: 'n',
      type: 'Function',
      filePath: 'a.ts',
      startLine,
      endLine,
    });
    const all = [
      sym('Class:a.ts:C', 0, 9999),
      sym('Function:a.ts:top', 2, 3),
      sym('Function:a.ts:gap', 4000, 4001),
      sym('Function:a.ts:far', 9004, 9005),
      sym(null, 0, 9999),
    ];
    const seenBounds: { path: string; lo: number; hi: number }[] = [];
    executeParameterized.mockImplementation(
      async (_path: string, query?: string, params?: { bounds: typeof seenBounds }) => {
        if (query?.includes('MATCH (f:File)')) return [{ filePath: 'a.ts' }];
        if (query?.includes('UNWIND $bounds')) {
          seenBounds.push(...params!.bounds);
          return params!.bounds.flatMap((b) =>
            all.filter((r) => r.startLine <= b.hi && r.endLine >= b.lo),
          );
        }
        return [];
      },
    );
    const result = await run([
      { filePath: 'a.ts', startLine: 1, endLine: 10 },
      { filePath: 'a.ts', startLine: 9000, endLine: 9010 },
    ]);
    expect(seenBounds).toEqual([
      { path: 'a.ts', lo: 0, hi: 9 },
      { path: 'a.ts', lo: 8999, hi: 9009 },
    ]);
    const symbols = result.symbols as {
      id: string;
      matchedRanges: { index: number }[];
    }[];
    expect(symbols.map((x) => x.id).sort()).toEqual([
      'Class:a.ts:C',
      'Function:a.ts:far',
      'Function:a.ts:top',
    ]);
    expect(symbols.find((x) => x.id === 'Class:a.ts:C')!.matchedRanges).toHaveLength(2);
    // The unusable row enclosing both clusters is counted once, not once per cluster.
    expect((result as unknown as { warnings: { count: number }[] }).warnings).toMatchObject([
      { code: 'unusable-symbol-id', count: 1 },
    ]);
  });

  it('discloses dirty working-tree provenance even when expectedCommit matches', async () => {
    answer(
      () => [{ filePath: 'a.ts' }],
      () => [symbolIn('a.ts')],
    );
    const dirty = await run([{ filePath: 'a.ts', startLine: 1, endLine: 1 }], {
      expectedCommit: 'abc1234',
      dirtyPaths: ['a.ts'],
    });
    expect(dirty.indexedWorkingTree).toBe('dirty');
    expect(dirty.warnings).toEqual([
      expect.objectContaining({
        code: 'index-dirty-working-tree',
        indexedCommit: 'abc1234',
        dirtyFileCount: 1,
      }),
    ]);

    const clean = await run([{ filePath: 'a.ts', startLine: 1, endLine: 1 }], {
      expectedCommit: 'abc1234',
      dirtyPaths: [],
    });
    expect(clean.indexedWorkingTree).toBe('clean');
    expect(clean.warnings).toEqual([]);
  });

  it('caps total matchedRanges associations on overlapping inputs and reports truncation', async () => {
    // 100 symbols x 600 overlapping ranges = 60,000 associations (> MAX_OUTPUT_MATCHED_RANGES = 50,000)
    // while symbol count (100) stays well under MAX_OUTPUT_SYMBOLS.
    const syms = Array.from({ length: 100 }, (_, i) => ({
      id: `Function:a.ts:f${i}`,
      name: `f${i}`,
      type: 'Function',
      filePath: 'a.ts',
      startLine: i * 2,
      endLine: i * 2,
    }));
    answer(
      () => [{ filePath: 'a.ts' }],
      () => syms,
    );
    const overlapping = Array.from({ length: 600 }, () => ({
      filePath: 'a.ts',
      startLine: 1,
      endLine: 200,
    }));
    const result = await run(overlapping);
    const totalKept = (result.symbols as { matchedRanges: unknown[] }[]).reduce(
      (sum, s) => sum + s.matchedRanges.length,
      0,
    );
    expect(totalKept).toBe(MAX_OUTPUT_MATCHED_RANGES);
    expect(result.truncation).toEqual({
      matchedRanges: { returned: MAX_OUTPUT_MATCHED_RANGES, total: 60_000 },
    });
    expect(result.partial).toBeUndefined();
  });
});
