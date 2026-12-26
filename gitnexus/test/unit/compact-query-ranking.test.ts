import { beforeEach, expect, it, vi } from 'vitest';
import { executeParameterized } from '../../src/core/lbug/pool-adapter.js';
import { rankCompactQueryFiles } from '../../src/mcp/local/compact-query-ranking.js';

vi.mock('../../src/core/lbug/pool-adapter.js', () => ({ executeParameterized: vi.fn() }));
const execute = vi.mocked(executeParameterized);

const lexical = Array.from({ length: 100 }, (_, i) => ({
  type: 'Class',
  filePath: `model-${i}.ts`,
  nodeId: `Class:model-${i}.ts:Model`,
}));
const repoId = '/selected/repo/branches/feature/lbug';
const direct = lexical.slice(0, 5);

beforeEach(() => execute.mockReset());

it('bounds the class and file inputs, and sends every probe to the selected graph', async () => {
  execute
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([
      { rootId: 'File:model-8.ts', rootPath: 'model-8.ts', entryId: 'fn', entryPath: 'model-8.ts' },
    ])
    .mockResolvedValueOnce([]);
  expect(
    await rankCompactQueryFiles(repoId, 'training batch model', 5, direct, lexical),
  ).toBeUndefined();
  expect(execute).toHaveBeenCalledTimes(3);
  const [heritage, roots, imports] = execute.mock.calls;
  for (const [graph, statement, params] of [heritage, roots, imports]) {
    expect(graph).toBe(repoId);
    expect(statement).toContain('LIMIT $rowLimit');
    expect(params.rowLimit).toBe(65);
  }
  expect(heritage[2].ids).toEqual(lexical.slice(0, 60).map((hit) => hit.nodeId));
  expect(roots[2].fileIds).toHaveLength(60);
  expect(imports[2].fileIds).toEqual(roots[2].fileIds);
  expect(imports[2].rootId).toBe('File:model-8.ts');
});

it('abstains when graph evidence fills its probe limit', async () => {
  execute.mockResolvedValueOnce(
    Array.from({ length: 65 }, (_, i) => ({
      derivedPath: `model-${i}.ts`,
      baseId: lexical[9].nodeId,
    })),
  );
  expect(await rankCompactQueryFiles(repoId, 'batch model', 5, direct, lexical)).toBeUndefined();

  execute.mockResolvedValueOnce([]).mockResolvedValueOnce(
    Array.from({ length: 65 }, () => ({
      rootId: 'File:model-8.ts',
      rootPath: 'model-8.ts',
      entryId: 'fn',
      entryPath: 'model-8.ts',
    })),
  );
  expect(
    await rankCompactQueryFiles(repoId, 'training batch model', 5, direct, lexical),
  ).toBeUndefined();
  expect(execute).toHaveBeenCalledTimes(3);
});

it('skips graph work when the file limit fits within the direct prefix', async () => {
  expect(
    await rankCompactQueryFiles(repoId, 'training batch model', 3, direct, lexical),
  ).toBeUndefined();
  expect(execute).not.toHaveBeenCalled();
});
