import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';
import { rankFiles, stockPointers, type Candidates } from '../../src/cli/expanded-files.js';
import { expandedQuery, supplement } from '../../src/cli/expanded-query.js';
import type { LocalBackend } from '../../src/mcp/local/local-backend.js';

const { fts, read, release, meta } = vi.hoisted(() => ({
  fts: vi.fn(),
  read: vi.fn(),
  release: vi.fn(),
  meta: vi.fn(),
}));
vi.mock('../../src/core/lbug/pool-adapter.js', () => ({
  executeParameterized: read,
  pinRepo: () => release,
}));
vi.mock('../../src/core/search/bm25-index.js', () => ({ searchFTSFromLbug: fts }));
vi.mock('../../src/storage/repo-manager.js', () => ({ loadMeta: meta }));

const empty: Candidates = { stock: [], lexical: [], symbols: [], exact: [] };
const hit = { filePath: 'src/a', name: 'openSession', startLine: 0 };
const other = { filePath: 'src/b', name: 'reopenSessions', startLine: 1 };

describe('expanded file pointers', () => {
  it('uses the exact declaration regardless of its position among lookup results', () => {
    const stock = [{ ...hit, startLine: 12 }];
    const sibling = { ...hit, filePath: other.filePath, startLine: 8 };
    for (const exact of [
      [hit, sibling],
      [sibling, hit],
    ]) {
      const files = rankFiles('openSession', { ...empty, stock, exact }, 5);
      expect(files[0]).toEqual({ ...hit, startLine: 1 });
    }
  });
  it('keeps the stock location when no single declaration identifies the symbol', () => {
    const stock = [{ ...hit, startLine: 12 }];
    const unrelated = { ...other, filePath: hit.filePath };
    for (const exact of [[unrelated], [hit, { ...hit, startLine: 24 }]]) {
      expect(rankFiles('openSession', { ...empty, stock, exact }, 5)).toEqual([
        { ...hit, startLine: 13 },
      ]);
    }
  });
  it('retains a name without a line until a located symbol is available', () => {
    const pointer = { filePath: hit.filePath, name: hit.name };
    const stock = stockPointers({ definitions: [pointer] });
    expect(rankFiles('openSession', { ...empty, stock }, 5, false)).toStrictEqual([pointer]);
    expect(rankFiles('openSession', { ...empty, stock, exact: [hit] }, 5)).toEqual([
      { ...hit, startLine: 1 },
    ]);
  });
  it('converts display lines once and promotes compounds over substrings', () => {
    const stock = stockPointers({
      process_symbols: [other],
      definitions: [{ ...hit, startLine: 1 }, { filePath: '' }],
    });
    expect(stock[1]).toEqual(hit);
    const ranked = rankFiles(
      'open session',
      { ...empty, stock, symbols: [hit], exact: [{ ...hit, filePath: 'src/c' }] },
      5,
    );
    expect(ranked.map((r) => r.filePath)).toEqual(['src/a', 'src/c', 'src/b']);
    expect(ranked[0].startLine).toBe(1);
    expect(rankFiles('open_session', { ...empty, stock }, 1, false)[0]).toEqual(other);
  });
  it.each([
    ['tests', 'tests/session'],
    ['docs', 'docs/session'],
    ['tests', 'testing/session.ts'],
    ['docs', 'session.md'],
  ])('respects explicit %s requests for %s', (category, filePath) => {
    const lexical = [{ filePath }, { filePath: 'src/session.ts' }];
    expect(rankFiles('session', { ...empty, lexical }, 1)).toEqual([lexical[1]]);
    expect(rankFiles(category + ' session', { ...empty, lexical }, 1)).toEqual([lexical[0]]);
  });
  it('selects the best pointer without counting repeated symbols as file votes', () => {
    const stock = [...Array(50).fill(other), { ...hit, filePath: other.filePath }, hit];
    // Two independent sources should beat many hits from a single source.
    const lexical = [{ filePath: hit.filePath }];
    expect(rankFiles('open_session', { ...empty, stock, lexical }, 5)).toEqual([
      { ...hit, startLine: 1 },
      { ...hit, filePath: other.filePath, startLine: 1 },
    ]);
  });
});

describe('expanded query scope', () => {
  const db = path.join('root', 'branches', 'feature', 'lbug');
  const selectToolRepository = vi.fn();
  const callTool = vi.fn();
  const backend = { selectToolRepository, callTool } as unknown as LocalBackend;
  const original = { definitions: [other], warning: 'existing', staleness: { status: 'behind' } };
  beforeEach(() => {
    vi.resetAllMocks();
    selectToolRepository.mockResolvedValue({ repoPath: 'root', lbugPath: db, storagePath: 'flat' });
    callTool.mockResolvedValue(original);
    meta.mockResolvedValue({});
    fts.mockResolvedValue({ ftsAvailable: true, results: [] });
    read.mockResolvedValue([hit]);
  });
  it('binds all reads to the selected branch with constant caps even for one result', async () => {
    const query = 'openSession b c d e f g h i j';
    fts.mockResolvedValue({
      ftsAvailable: true,
      results: Array(55).fill({ filePath: 'src/a', nodeIds: ['a', 'b', 'c', 'd'] }),
    });
    const result = await expandedQuery(backend, query, { branch: 'feature', limit: '1' });
    expect(selectToolRepository).toHaveBeenCalledWith(undefined, 'feature', {
      allowCwdDefault: true,
    });
    expect(callTool).toHaveBeenCalledWith(
      'query',
      expect.objectContaining({ repo: 'root', branch: 'feature' }),
    );
    expect(callTool.mock.calls[0][1]).not.toHaveProperty('limit');
    expect(meta).toHaveBeenCalledWith(path.dirname(db));
    expect(fts).toHaveBeenCalledWith(query, 50, db, undefined);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[0][2].ids).toHaveLength(150);
    expect(read.mock.calls[1][2].names).toHaveLength(8);
    for (const [selected, statement] of read.mock.calls) {
      expect(selected).toBe(db);
      expect(statement).not.toContain('openSession');
    }
    expect(result).toMatchObject({ warning: 'existing', files: [{ ...hit, startLine: 1 }] });
    expect(release).toHaveBeenCalledOnce();
  });
  it.each([
    { ftsAvailable: false, results: [] },
    { ftsAvailable: true, missingIndexes: ['x'], results: [hit] },
    { ftsAvailable: true, nonBenignErrors: ['x'], results: [hit] },
  ])('preserves uncertainty on %o', async (response) => {
    fts.mockResolvedValue(response);
    const result = await expandedQuery(backend, 'foo', {});
    expect(result).toMatchObject({
      files: [other],
      warning: expect.stringContaining('existing'),
      partial: true,
      staleness: original.staleness,
    });
    expect(read).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });
  it('keeps stock results on failed supplemental lookups and skips already partial responses', async () => {
    read.mockRejectedValue(new Error('db unavailable'));
    expect(await expandedQuery(backend, 'x', {})).toMatchObject({ partial: true, files: [other] });
    callTool.mockResolvedValue({ ...original, partial: true });
    expect(await expandedQuery(backend, 'x', {})).toMatchObject({ partial: true, files: [other] });
    expect(fts).toHaveBeenCalledOnce();
  });
  it('hydrates real symbol votes in search order, independent of database row order', async () => {
    fts.mockResolvedValue({
      ftsAvailable: true,
      results: [
        { filePath: hit.filePath, nodeIds: ['z'] },
        { filePath: other.filePath, nodeIds: ['a'] },
      ],
    });
    read.mockResolvedValueOnce([
      { id: 'a', ...other },
      { id: 'z', ...hit },
    ]);
    const result = await supplement({ lbugPath: db }, 'session');
    expect(result?.symbols.map((row) => row.filePath)).toEqual([hit.filePath, other.filePath]);
  });
  it('avoids empty IN lists and preserves backend failures', async () => {
    expect(await expandedQuery(backend, '123', {})).toMatchObject({ files: [other] });
    expect(read).not.toHaveBeenCalled();
    callTool.mockResolvedValue({ error: 'unavailable' });
    expect(await expandedQuery(backend, 'x', {})).toEqual({ error: 'unavailable' });
    selectToolRepository.mockRejectedValue(new Error('no repo'));
    expect(await expandedQuery(backend, 'x', {})).toEqual({ error: 'no repo' });
  });
  it.each([
    { content: true },
    { compact: true },
    { repo: '@group' },
    { limit: '0' },
    { limit: '21' },
    { limit: 'abc' },
  ])('rejects incompatible options %o', async (options) => {
    expect(await expandedQuery(backend, 'x', options)).toHaveProperty('error');
    expect(callTool).not.toHaveBeenCalled();
  });
});
