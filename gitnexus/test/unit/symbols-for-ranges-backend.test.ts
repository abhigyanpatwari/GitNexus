/**
 * `LocalBackend.symbolsForRanges` (#1901) with the query layer mocked: the two
 * outcomes a real engine cannot easily produce on demand, a failed graph read
 * and an output over the symbol cap.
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

type Result = { symbols: unknown[]; truncation: unknown; partial?: boolean };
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
});
