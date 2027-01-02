import { beforeEach, expect, it, vi } from 'vitest';
import { applyCompactPromotions } from '../../src/core/search/compact-query.js';
import { SymbolIdentityError } from '../../src/core/lbug/query-result-integrity.js';
import { executeParameterized } from '../../src/core/lbug/pool-adapter.js';
import { collectCompactPromotions } from '../../src/mcp/local/compact-query-ranking.js';

vi.mock('../../src/core/lbug/pool-adapter.js', () => ({ executeParameterized: vi.fn() }));
const execute = vi.mocked(executeParameterized);

const lexical = Array.from({ length: 100 }, (_, i) => ({
  type: 'Class',
  filePath: `model-${i}.ts`,
  nodeId: `Class:model-${i}.ts:Model`,
}));
const repoId = '/selected/repo/branches/feature/lbug';

beforeEach(() => execute.mockReset());

it('bounds the class and file inputs, and sends every probe to the selected graph', async () => {
  execute
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([
      { rootId: 'File:model-8.ts', rootPath: 'model-8.ts', entryId: 'fn', entryPath: 'model-8.ts' },
    ])
    .mockResolvedValueOnce([]);
  expect(await collectCompactPromotions(repoId, 'training batch model', lexical)).toBeUndefined();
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
  expect(await collectCompactPromotions(repoId, 'batch model', lexical)).toBeUndefined();

  execute.mockResolvedValueOnce([]).mockResolvedValueOnce(
    Array.from({ length: 65 }, () => ({
      rootId: 'File:model-8.ts',
      rootPath: 'model-8.ts',
      entryId: 'fn',
      entryPath: 'model-8.ts',
    })),
  );
  expect(await collectCompactPromotions(repoId, 'training batch model', lexical)).toBeUndefined();
  expect(execute).toHaveBeenCalledTimes(3);
});

it('propagates invalid import identities', async () => {
  execute
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([
      { rootId: 'File:model-0.ts', rootPath: 'model-0.ts', entryId: 'fn', entryPath: 'model-0.ts' },
    ])
    .mockResolvedValueOnce([{ id: '', filePath: 'model-1.ts', name: 'trainBatchModel' }]);
  await expect(collectCompactPromotions(repoId, 'training batch model', lexical)).rejects.toThrow(
    SymbolIdentityError,
  );
});

it('keeps protected hits and each already-selected pointer, even beyond the display window', () => {
  const direct = lexical
    .slice(0, 8)
    .map((hit, i) => ({ filePath: hit.filePath, startLine: 10 + i }));
  const evidence = {
    base: direct[7].filePath,
    imports: ['absent.ts', direct[6].filePath, direct[5].filePath],
  };
  expect(applyCompactPromotions(direct, evidence, 0)).toEqual(
    [0, 1, 2, 7, 6, 3, 4, 5].map((index) => direct[index]),
  );
  expect(applyCompactPromotions(direct, evidence, 4)).toEqual(
    [0, 1, 2, 3, 7, 4, 5, 6].map((index) => direct[index]),
  );
  expect(applyCompactPromotions(direct, evidence, 5)).toBe(direct);
});
