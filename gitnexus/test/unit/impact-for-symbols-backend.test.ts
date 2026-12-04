/**
 * `LocalBackend.impactForSymbols` (#1901) with the query layer mocked. Covers
 * the envelope with probe names and unknown ids, membership queried for known
 * ids only, a missing Process table (`processes-not-indexed`, not partial), a
 * non-Process "does not exist" error, a missing Process column and a failed membership read or id probe
 * (`partial`), the `index-commit-mismatch` and `index-dirty-working-tree`
 * provenance warnings (including a matching HEAD with dirty inputs), the output
 * cap with its `truncation` total, and an input error that never touches the graph.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_OUTPUT_PROCESSES } from '../../src/mcp/local/impact-for-symbols.js';

const { executeParameterized } = vi.hoisted(() => ({ executeParameterized: vi.fn() }));

vi.mock('../../src/core/lbug/pool-adapter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/lbug/pool-adapter.js')>()),
  executeParameterized,
}));

import { LocalBackend } from '../../src/mcp/local/local-backend.js';

const handle = { name: 'r', lbugPath: '/nonexistent/lbug', lastCommit: 'abc1234def5678' };

/** Answers the id probe with `probe`, the membership query with `membership`. */
const answer = (probe: (ids: string[]) => unknown, membership: (ids: string[]) => unknown) =>
  executeParameterized.mockImplementation(
    async (_path: string, query?: string, params?: { ids: string[] }) => {
      if (query?.includes('RETURN n.id AS id, n.name AS name')) return probe(params!.ids);
      if (query?.includes('STEP_IN_PROCESS')) return membership(params!.ids);
      return [];
    },
  );

type Result = {
  schemaVersion: number;
  repo: string;
  indexedCommit: string | null;
  indexedWorkingTree: string;
  mode: string;
  processes: {
    id: string;
    name: string;
    processType: string;
    stepCount: number;
    changedSteps: { symbolId: string; symbolName: string; step: number }[];
  }[];
  unknownSymbolIds: string[];
  warnings: {
    code: string;
    expectedCommit?: string;
    indexedCommit?: string | null;
    dirtyFileCount?: number;
  }[];
  truncation: unknown;
  partial?: boolean;
  error?: { code: string };
};
type Internals = {
  ensureInitialized(): Promise<void>;
  readToolMetadata(
    repo: typeof handle,
  ): Promise<{ indexCoverage?: { dirtyPaths?: string[] } } | null>;
  impactForSymbols(repo: typeof handle, params: object): Promise<Result>;
};

async function run(params: object, dirtyPaths?: string[]): Promise<Result> {
  const backend = new LocalBackend() as unknown as Internals;
  vi.spyOn(backend, 'ensureInitialized').mockResolvedValue(undefined);
  if (dirtyPaths !== undefined) {
    vi.spyOn(backend, 'readToolMetadata').mockResolvedValue({
      indexCoverage: { dirtyPaths },
    });
  }
  return backend.impactForSymbols(handle, params);
}

const member = (pid: string, nodeId: string, step: number) => ({
  nodeId,
  pid,
  label: `Flow ${pid}`,
  processType: 'intra_community',
  stepCount: 3,
  step,
});

describe('LocalBackend.impactForSymbols', () => {
  beforeEach(() => executeParameterized.mockReset());

  it('returns the envelope with names from the probe and unknown ids listed apart', async () => {
    answer(
      (ids) => ids.filter((id) => id !== 'ghost').map((id) => ({ id, name: `name-${id}` })),
      () => [member('p1', 'a', 2)],
    );
    const result = await run({ symbolIds: ['a', 'ghost'] });
    expect(result).toEqual({
      schemaVersion: 1,
      repo: 'r',
      indexedCommit: 'abc1234def5678',
      indexedWorkingTree: 'unknown',
      mode: 'direct',
      processes: [
        {
          id: 'p1',
          name: 'Flow p1',
          processType: 'intra_community',
          stepCount: 3,
          changedSteps: [{ symbolId: 'a', symbolName: 'name-a', step: 2 }],
        },
      ],
      unknownSymbolIds: ['ghost'],
      warnings: [],
      truncation: null,
    });
  });

  it('queries membership only for ids the index knows', async () => {
    const seen: string[][] = [];
    answer(
      (ids) => ids.filter((id) => id === 'a').map((id) => ({ id, name: id })),
      (ids) => {
        seen.push(ids);
        return [];
      },
    );
    await run({ symbolIds: ['a', 'ghost'] });
    expect(seen).toEqual([['a']]);
  });

  it('returns no processes and a warning, not partial, when the Process table is missing', async () => {
    answer(
      (ids) => ids.map((id) => ({ id, name: id })),
      () => Promise.reject(new Error('Binder exception: Table Process does not exist.')),
    );
    const result = await run({ symbolIds: ['a'] });
    expect(result.processes).toEqual([]);
    expect(result.warnings.map((w) => w.code)).toEqual(['processes-not-indexed']);
    expect(result.partial).toBeUndefined();
  });

  it('flags partial on a failed membership read, without the not-indexed warning', async () => {
    answer(
      (ids) => ids.map((id) => ({ id, name: id })),
      () => Promise.reject(new Error('Buffer manager exception')),
    );
    const result = await run({ symbolIds: ['a'] });
    expect(result.partial).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  it('flags partial, not not-indexed, for a "does not exist" error on another table', async () => {
    answer(
      (ids) => ids.map((id) => ({ id, name: id })),
      () => Promise.reject(new Error('Binder exception: Table CodeRelation does not exist.')),
    );
    const result = await run({ symbolIds: ['a'] });
    expect(result.partial).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  it('flags partial for a missing property on Process, not the not-indexed warning', async () => {
    answer(
      (ids) => ids.map((id) => ({ id, name: id })),
      () => Promise.reject(new Error('Binder exception: Cannot find property stepCount for p.')),
    );
    const missing = await run({ symbolIds: ['a'] });
    expect(missing.partial).toBe(true);
    expect(missing.warnings).toEqual([]);
    answer(
      (ids) => ids.map((id) => ({ id, name: id })),
      () => Promise.reject(new Error('Binder exception: Column stepCount of Process not found.')),
    );
    const column = await run({ symbolIds: ['a'] });
    expect(column.partial).toBe(true);
    expect(column.warnings).toEqual([]);
  });

  it('flags partial on a failed probe and does not call its ids unknown', async () => {
    answer(
      () => Promise.reject(new Error('Buffer manager exception')),
      () => [],
    );
    const result = await run({ symbolIds: ['a'] });
    expect(result.partial).toBe(true);
    expect(result.unknownSymbolIds).toEqual([]);
  });

  it('warns when expectedCommit does not match the index, and accepts an abbreviation', async () => {
    answer(
      (ids) => ids.map((id) => ({ id, name: id })),
      () => [],
    );
    const mismatch = await run({ symbolIds: ['a'], expectedCommit: 'fffffff' });
    expect(mismatch.warnings).toEqual([
      expect.objectContaining({
        code: 'index-commit-mismatch',
        expectedCommit: 'fffffff',
        indexedCommit: 'abc1234def5678',
      }),
    ]);
    const ok = await run({ symbolIds: ['a'], expectedCommit: 'abc1234' });
    expect(ok.warnings).toEqual([]);
  });

  it('discloses dirty working-tree provenance even when expectedCommit matches HEAD', async () => {
    answer(
      (ids) => ids.map((id) => ({ id, name: id })),
      () => [],
    );
    const dirty = await run({ symbolIds: ['a'], expectedCommit: 'abc1234' }, ['src/a.ts']);
    expect(dirty.indexedWorkingTree).toBe('dirty');
    expect(dirty.warnings).toEqual([
      expect.objectContaining({
        code: 'index-dirty-working-tree',
        indexedCommit: 'abc1234def5678',
        dirtyFileCount: 1,
      }),
    ]);

    const clean = await run({ symbolIds: ['a'], expectedCommit: 'abc1234' }, []);
    expect(clean.indexedWorkingTree).toBe('clean');
    expect(clean.warnings).toEqual([]);
  });

  it('cuts the process list at the cap and reports the total in truncation', async () => {
    const total = MAX_OUTPUT_PROCESSES + 3;
    answer(
      (ids) => ids.map((id) => ({ id, name: id })),
      () =>
        Array.from({ length: total }, (_, i) => member(`p${String(i).padStart(5, '0')}`, 'a', 1)),
    );
    const result = await run({ symbolIds: ['a'] });
    expect(result.processes).toHaveLength(MAX_OUTPUT_PROCESSES);
    expect(result.truncation).toEqual({
      processes: { returned: MAX_OUTPUT_PROCESSES, total },
    });
    expect(result.partial).toBeUndefined();
  });

  it('returns an input error without touching the graph', async () => {
    const result = await run({ symbolIds: [] });
    expect(result.error?.code).toBe('empty-symbol-ids');
    expect(executeParameterized).not.toHaveBeenCalled();
  });
});
