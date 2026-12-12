/**
 * `symbols_for_ranges` (#1901) against a REAL engine: the two graph reads and
 * the contract a caller sees. The matching rules are pinned without an engine
 * in `test/unit/symbols-for-ranges.test.ts`; this suite checks what LadybugDB
 * does with the queries — path resolution through `File` nodes, the 0-based
 * bound, BasicBlock exclusion and an empty-id row the engine really returns.
 */
import { it, expect, beforeAll, vi } from 'vitest';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { listRegisteredRepos } from '../../src/storage/repo-manager.js';
import { withTestLbugDB } from '../helpers/test-indexed-db.js';
import { createTempDirPool } from '../helpers/temp-dir-pool.js';

vi.mock('../../src/storage/repo-manager.js', () => ({
  listRegisteredRepos: vi.fn().mockResolvedValue([]),
  cleanupOldKuzuFiles: vi.fn().mockResolvedValue({ found: false, needsReindex: false }),
  findSiblingClones: vi.fn().mockResolvedValue([]),
}));

const tempDirs = createTempDirPool('gnx-s4r-');
const INDEXED_COMMIT = 'abc1234def5678';

/** Lines are 0-based, as the pipeline stores them. */
const SEED = [
  `CREATE (f:File {id: 'File:src/lib/a.ts', name: 'a.ts', filePath: 'src/lib/a.ts', content: ''})`,
  `CREATE (f:File {id: 'File:x/b.ts', name: 'b.ts', filePath: 'x/b.ts', content: ''})`,
  `CREATE (f:File {id: 'File:y/b.ts', name: 'b.ts', filePath: 'y/b.ts', content: ''})`,
  `CREATE (f:File {id: 'File:empty.ts', name: 'empty.ts', filePath: 'empty.ts', content: ''})`,
  // Source lines 1-30 and 3-10.
  `CREATE (c:Class {id: 'Class:src/lib/a.ts:C', name: 'C', filePath: 'src/lib/a.ts', startLine: 0, endLine: 29, isExported: true})`,
  `CREATE (m:Method {id: 'Method:src/lib/a.ts:C.run', name: 'run', filePath: 'src/lib/a.ts', startLine: 2, endLine: 9, isExported: false})`,
  `CREATE (bb:BasicBlock {id: 'BasicBlock:src/lib/a.ts:3:0', filePath: 'src/lib/a.ts', startLine: 3, endLine: 4})`,
  // Only y/b.ts has a symbol, so an ambiguous 'b.ts' must not resolve to it.
  `CREATE (fn:Function {id: 'Function:y/b.ts:only', name: 'only', filePath: 'y/b.ts', startLine: 0, endLine: 5, isExported: true})`,
];

type Result = {
  error?: string;
  schemaVersion: number;
  indexedCommit: string;
  side: string;
  symbols: {
    id: string;
    type: string;
    filePath: string;
    startLine: number;
    endLine: number;
    matchedRanges: { index: number; overlapLines: number }[];
    parents: { id: string }[];
  }[];
  unmatchedRanges: { index: number; reason: string; candidates?: string[] }[];
  warnings: { code: string }[];
  truncation: unknown;
  partial?: boolean;
};

async function registerBackend(storagePath: string): Promise<LocalBackend> {
  vi.mocked(listRegisteredRepos).mockResolvedValue([
    {
      name: 's4r-repo',
      path: tempDirs.dir(),
      storagePath,
      indexedAt: new Date().toISOString(),
      lastCommit: INDEXED_COMMIT,
      stats: { files: 4, nodes: SEED.length, edges: 0, communities: 0, processes: 0 },
    },
  ]);
  const backend = new LocalBackend();
  await backend.init();
  return backend;
}

withTestLbugDB(
  'symbols-for-ranges',
  (handle) => {
    let result: Result;

    beforeAll(async () => {
      const backend = (handle as typeof handle & { _backend: LocalBackend })._backend;
      result = (await backend.callTool('symbols_for_ranges', {
        side: 'new',
        ranges: {
          expectedCommit: 'abc1234',
          ranges: [
            // 0: suffix-resolved, inside run() -> run, parent C.
            { filePath: 'lib/a.ts', startLine: 4, endLine: 5 },
            // 1: run()'s last line, 1-based.
            { filePath: 'src/lib/a.ts', side: 'new', startLine: 10, endLine: 10 },
            // 2: C's own line, outside run().
            { filePath: 'src/lib/a.ts', startLine: 20, endLine: 20 },
            // 3: past the end of every symbol.
            { filePath: 'src/lib/a.ts', startLine: 31, endLine: 40 },
            // 4: two indexed files end with '/b.ts'.
            { filePath: 'b.ts', startLine: 1, endLine: 1 },
            // 5: not indexed at all.
            { filePath: 'missing.ts', startLine: 1, endLine: 1 },
            // 6: indexed file with no symbols.
            { filePath: 'empty.ts', startLine: 1, endLine: 1 },
            // 7: the other side.
            { filePath: 'src/lib/a.ts', side: 'old', startLine: 4, endLine: 5 },
            // 8: malformed.
            { filePath: 'src/lib/a.ts', startLine: 0, endLine: 1 },
          ],
        },
      })) as Result;
    });

    it('returns the contract envelope', () => {
      expect(result.error).toBeUndefined();
      expect(result.schemaVersion).toBe(1);
      expect(result.indexedCommit).toBe(INDEXED_COMMIT);
      expect(result.side).toBe('new');
      expect(result.warnings).toEqual([]);
      expect(result.truncation).toBeNull();
      expect(result.partial).toBeUndefined();
    });

    it('maps ranges to symbols with their label as a string type and 1-based spans, never a BasicBlock', () => {
      expect(
        result.symbols.map((s) => ({
          id: s.id,
          type: s.type,
          filePath: s.filePath,
          lines: [s.startLine, s.endLine],
          ranges: s.matchedRanges.map((m) => [m.index, m.overlapLines]),
          parents: s.parents.map((p) => p.id),
        })),
      ).toEqual([
        {
          id: 'Class:src/lib/a.ts:C',
          type: 'Class',
          filePath: 'src/lib/a.ts',
          lines: [1, 30],
          ranges: [[2, 1]],
          parents: [],
        },
        {
          id: 'Method:src/lib/a.ts:C.run',
          type: 'Method',
          filePath: 'src/lib/a.ts',
          lines: [3, 10],
          ranges: [
            [0, 2],
            [1, 1],
          ],
          parents: ['Class:src/lib/a.ts:C'],
        },
      ]);
    });

    it('gives every other range a reason', () => {
      expect(result.unmatchedRanges.map((u) => [u.index, u.reason, u.candidates])).toEqual([
        [3, 'no-symbol-in-range', undefined],
        [4, 'ambiguous-path', ['x/b.ts', 'y/b.ts']],
        [5, 'file-not-indexed', undefined],
        [6, 'no-symbol-in-range', undefined],
        [7, 'other-side', undefined],
        [8, 'invalid-range', undefined],
      ]);
    });

    it('warns when the index was built from a different commit', async () => {
      const backend = (handle as typeof handle & { _backend: LocalBackend })._backend;
      const mismatch = (await backend.callTool('symbols_for_ranges', {
        side: 'new',
        ranges: { expectedCommit: 'fffffff', ranges: [] },
      })) as Result;
      expect(mismatch.warnings).toEqual([
        expect.objectContaining({ code: 'index-commit-mismatch', expectedCommit: 'fffffff' }),
      ]);
      expect(mismatch.partial).toBeUndefined();
    });

    it('returns an error, not an empty mapping, for a request without a side', async () => {
      const backend = (handle as typeof handle & { _backend: LocalBackend })._backend;
      const bad = (await backend.callTool('symbols_for_ranges', {
        ranges: { ranges: [] },
      })) as Result;
      expect(bad.error).toMatch(/side/);
    });
  },
  {
    seed: SEED,
    poolAdapter: true,
    afterSetup: async (handle) => {
      (handle as typeof handle & { _backend: LocalBackend })._backend = await registerBackend(
        handle.tmpHandle.dbPath,
      );
    },
  },
);

withTestLbugDB(
  'symbols-for-ranges-corrupt-identity',
  (handle) => {
    it('skips an empty-id row with a warning and flags the result partial', async () => {
      const backend = (handle as typeof handle & { _backend: LocalBackend })._backend;
      const result = (await backend.callTool('symbols_for_ranges', {
        side: 'new',
        ranges: { ranges: [{ filePath: 'a.ts', startLine: 1, endLine: 2 }] },
      })) as Result;
      expect(result.symbols.map((s) => s.id)).toEqual(['Function:a.ts:a']);
      expect(result.warnings).toEqual([
        expect.objectContaining({ code: 'unusable-symbol-id', count: 1 }),
      ]);
      expect(result.partial).toBe(true);
    });
  },
  {
    seed: [
      `CREATE (f:File {id: 'File:a.ts', name: 'a.ts', filePath: 'a.ts', content: ''})`,
      `CREATE (fn:Function {id: 'Function:a.ts:a', name: 'a', filePath: 'a.ts', startLine: 0, endLine: 1, isExported: true})`,
      `CREATE (m:Method {id: '', name: 'ghost', filePath: 'a.ts', startLine: 0, endLine: 1, isExported: true})`,
    ],
    poolAdapter: true,
    afterSetup: async (handle) => {
      (handle as typeof handle & { _backend: LocalBackend })._backend = await registerBackend(
        handle.tmpHandle.dbPath,
      );
    },
  },
);
