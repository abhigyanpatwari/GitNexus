/**
 * `impact_for_symbols` (#1901) against a REAL engine: the id probe and the
 * `STEP_IN_PROCESS` membership query, and the envelope a caller sees. Grouping
 * and ordering rules are pinned without an engine in
 * `test/unit/impact-for-symbols.test.ts`; field types asserted here match it.
 */
import { it, expect, vi } from 'vitest';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { listRegisteredRepos } from '../../src/storage/repo-manager.js';
import { withTestLbugDB } from '../helpers/test-indexed-db.js';
import { createTempDirPool } from '../helpers/temp-dir-pool.js';

vi.mock('../../src/storage/repo-manager.js', () => ({
  listRegisteredRepos: vi.fn().mockResolvedValue([]),
  cleanupOldKuzuFiles: vi.fn().mockResolvedValue({ found: false, needsReindex: false }),
  findSiblingClones: vi.fn().mockResolvedValue([]),
}));

const tempDirs = createTempDirPool('gnx-ifs-');
const INDEXED_COMMIT = 'abc1234def5678';

const step = (id: string, pid: string, n: number) =>
  `MATCH (n:Function {id: '${id}'}), (p:Process {id: '${pid}'}) CREATE (n)-[:CodeRelation {type: 'STEP_IN_PROCESS', confidence: 1.0, reason: 'trace-detection', step: ${n}}]->(p)`;

const SEED = [
  `CREATE (f:Function {id: 'Function:a.ts:a', name: 'a', filePath: 'a.ts', startLine: 0, endLine: 3, isExported: true})`,
  `CREATE (f:Function {id: 'Function:b.ts:b', name: 'b', filePath: 'b.ts', startLine: 0, endLine: 3, isExported: true})`,
  `CREATE (f:Function {id: 'Function:c.ts:c', name: 'c', filePath: 'c.ts', startLine: 0, endLine: 3, isExported: true})`,
  `CREATE (f:Function {id: 'Function:d.ts:d', name: 'd', filePath: 'd.ts', startLine: 0, endLine: 3, isExported: true})`,
  `CREATE (p:Process {id: 'proc-2', label: 'L2', heuristicLabel: 'Second Flow', processType: 'cross_community', stepCount: 2, communities: []})`,
  `CREATE (p:Process {id: 'proc-1', label: 'L1', heuristicLabel: 'First Flow', processType: 'intra_community', stepCount: 3, communities: []})`,
  `CREATE (p:Process {id: 'proc-3', label: 'Fallback L3', heuristicLabel: '', processType: 'intra_community', stepCount: 1, communities: []})`,
  step('Function:b.ts:b', 'proc-2', 2),
  step('Function:a.ts:a', 'proc-2', 1),
  step('Function:a.ts:a', 'proc-1', 3),
  step('Function:d.ts:d', 'proc-3', 1),
];

type Result = {
  error?: { code: string; message: string };
  schemaVersion: number;
  repo: string;
  indexedCommit: string | null;
  mode: string;
  processes: {
    id: string;
    name: string;
    processType: string;
    stepCount: number;
    changedSteps: { symbolId: string; symbolName: string; step: number }[];
  }[];
  unknownSymbolIds: string[];
  warnings: { code: string }[];
  truncation: unknown;
  partial?: boolean;
};

async function registerBackend(storagePath: string): Promise<LocalBackend> {
  vi.mocked(listRegisteredRepos).mockResolvedValue([
    {
      name: 'ifs-repo',
      path: tempDirs.dir(),
      storagePath,
      indexedAt: new Date().toISOString(),
      lastCommit: INDEXED_COMMIT,
      stats: { files: 3, nodes: 5, edges: 3, communities: 0, processes: 2 },
    },
  ]);
  const backend = new LocalBackend();
  await backend.init();
  return backend;
}

withTestLbugDB(
  'impact-for-symbols',
  (handle) => {
    const backend = () => (handle as typeof handle & { _backend: LocalBackend })._backend;

    it('lists processes in id order with typed fields, steps ordered, and unknown ids apart', async () => {
      const result = (await backend().callTool('impact_for_symbols', {
        symbolIds: [
          'Function:b.ts:b',
          'Function:a.ts:a',
          'Function:c.ts:c',
          'Function:a.ts:a',
          'nope',
        ],
        expectedCommit: 'abc1234',
      })) as Result;
      expect(result.error).toBeUndefined();
      expect(result.schemaVersion).toBe(1);
      expect(result.indexedCommit).toBe(INDEXED_COMMIT);
      expect(result.mode).toBe('direct');
      expect(result.warnings).toEqual([]);
      expect(result.truncation).toBeNull();
      expect(result.partial).toBeUndefined();
      // c is a known symbol with no process: not unknown, just absent from `processes`.
      expect(result.unknownSymbolIds).toEqual(['nope']);
      expect(result.processes).toEqual([
        {
          id: 'proc-1',
          name: 'First Flow',
          processType: 'intra_community',
          stepCount: 3,
          changedSteps: [{ symbolId: 'Function:a.ts:a', symbolName: 'a', step: 3 }],
        },
        {
          id: 'proc-2',
          name: 'Second Flow',
          processType: 'cross_community',
          stepCount: 2,
          changedSteps: [
            { symbolId: 'Function:a.ts:a', symbolName: 'a', step: 1 },
            { symbolId: 'Function:b.ts:b', symbolName: 'b', step: 2 },
          ],
        },
      ]);
      expect(typeof result.processes[0].stepCount).toBe('number');
      expect(typeof result.processes[0].changedSteps[0].step).toBe('number');
    });

    it('falls back to the process label when heuristicLabel is empty', async () => {
      const result = (await backend().callTool('impact_for_symbols', {
        symbolIds: ['Function:d.ts:d'],
      })) as Result;
      expect(result.error).toBeUndefined();
      expect(result.processes).toEqual([
        {
          id: 'proc-3',
          name: 'Fallback L3',
          processType: 'intra_community',
          stepCount: 1,
          changedSteps: [{ symbolId: 'Function:d.ts:d', symbolName: 'd', step: 1 }],
        },
      ]);
    });

    it('warns on a commit mismatch', async () => {
      const result = (await backend().callTool('impact_for_symbols', {
        symbolIds: ['Function:a.ts:a'],
        expectedCommit: 'fffffff',
      })) as Result;
      expect(result.warnings.map((w) => w.code)).toEqual(['index-commit-mismatch']);
    });

    it('rejects upstream mode and blank ids with an error code', async () => {
      const upstream = (await backend().callTool('impact_for_symbols', {
        symbolIds: ['a'],
        mode: 'upstream',
      })) as Result;
      expect(upstream.error?.code).toBe('unsupported-mode');
      const blank = (await backend().callTool('impact_for_symbols', {
        symbolIds: [''],
      })) as Result;
      expect(blank.error?.code).toBe('invalid-symbol-id');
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
