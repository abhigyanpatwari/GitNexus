/** Process names are built from two function names, so several processes can share one. */
import { load } from 'js-yaml';
import { afterAll, expect, it, vi } from 'vitest';
import { closeLbug } from '../../src/core/lbug/pool-adapter.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { readResource } from '../../src/mcp/resources.js';
import { listRegisteredRepos } from '../../src/storage/repo-manager.js';
import { withTestLbugDB } from '../helpers/test-indexed-db.js';

vi.mock('../../src/storage/repo-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/storage/repo-manager.js')>()),
  listRegisteredRepos: vi.fn().mockResolvedValue([]),
  cleanupOldKuzuFiles: vi.fn().mockResolvedValue({ found: false, needsReindex: false }),
  findSiblingClones: vi.fn().mockResolvedValue([]),
}));

const flow = (id: string, name: string, file: string): string[] => [
  `CREATE (:Function {id: 'Function:${file}:run', name: 'run', filePath: '${file}', startLine: 1, endLine: 2, isExported: true, content: '', description: ''})`,
  `CREATE (:Process {id: '${id}', label: '${name}', heuristicLabel: '${name}', processType: 'intra_community', stepCount: 1, entryPointId: 'Function:${file}:run'})`,
  `MATCH (f:Function {id: 'Function:${file}:run'}), (p:Process {id: '${id}'}) CREATE (f)-[:CodeRelation {type: 'STEP_IN_PROCESS', confidence: 1.0, reason: '', step: 1}]->(p)`,
];

const MANY = Array.from({ length: 25 }, (_, i) => `proc_many_${i + 10}`);

withTestLbugDB(
  'mcp-process-same-name',
  (handle) => {
    afterAll(() => closeLbug(handle.dbPath));

    const read = async (name: string): Promise<string> => {
      vi.mocked(listRegisteredRepos).mockResolvedValue([
        {
          name: 'test-repo',
          path: '/test/repo',
          storagePath: handle.tmpHandle.dbPath,
          indexedAt: new Date().toISOString(),
          lastCommit: 'abc123',
        },
      ]);
      const backend = new LocalBackend();
      await backend.init();
      return readResource(`gitnexus://repo/test-repo/process/${encodeURIComponent(name)}`, backend);
    };

    it('names the other processes with the same name', async () => {
      const detail = await read('Run → Save');

      expect(load(detail)).toMatchObject({
        id: 'proc_a',
        trace: { 1: 'run (src/a: copy.ts)' },
        same_name_count: 1,
        same_name: [{ id: 'proc_b', steps: 1, starts_at: 'Function:b.ts:run' }],
      });
    });

    it('keeps a legacy alternative readable by ID when its entry point is null', async () => {
      expect(load(await read('Legacy → Trace'))).toMatchObject({
        id: 'proc_legacy_1',
        same_name: [{ id: 'proc_legacy_2', starts_at: null }],
      });
      expect(load(await read('proc_legacy_2'))).toMatchObject({
        id: 'proc_legacy_2',
        trace: { 1: 'run (legacy2.ts)' },
      });
    });

    it('reads one of them by its ID', async () => {
      const detail = await read('proc_b');

      expect(detail).toContain('name: "Run → Save"');
      expect(load(detail)).toMatchObject({ id: 'proc_b', trace: { 1: 'run (b.ts)' } });
      expect(detail).not.toContain('copy.ts');
    });

    it('lists every process with a name that many share', async () => {
      const detail = load(await read('Run → Many')) as { id: string; same_name: { id: string }[] };

      expect([detail.id, ...detail.same_name.map(({ id }) => id)]).toEqual(MANY);
    });

    it('adds no note to a unique name', async () => {
      const detail = await read('Run → Load');

      expect(load(detail)).toMatchObject({ trace: { 1: 'run (c.ts)' } });
      expect(detail).not.toContain('same_name');
    });
  },
  {
    seed: [
      ...flow('proc_a', 'Run → Save', 'src/a: copy.ts'),
      ...flow('proc_b', 'Run → Save', 'b.ts'),
      ...flow('proc_c', 'Run → Load', 'c.ts'),
      ...flow('proc_legacy_1', 'Legacy → Trace', 'legacy1.ts'),
      ...flow('proc_legacy_2', 'Legacy → Trace', 'legacy2.ts'),
      "MATCH (p:Process {id: 'proc_legacy_2'}) SET p.entryPointId = NULL",
      ...MANY.flatMap((id) => flow(id, 'Run → Many', `${id}.ts`)),
    ],
    poolAdapter: true,
  },
);
