/** The cluster and process resources show a few entries. Their totals must cover the whole index. */
import { load } from 'js-yaml';
import { expect, it, vi } from 'vitest';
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

const SEED = [
  // 110 large clusters, and "Auth" in 600 small parts
  `UNWIND range(1, 110) AS i CREATE (:Community {id: 'big_' + CAST(i AS STRING), label: 'Big' + CAST(i AS STRING), heuristicLabel: 'Big' + CAST(i AS STRING), cohesion: 0.5, symbolCount: 10})`,
  `UNWIND range(1, 600) AS i CREATE (:Community {id: 'auth_' + CAST(i AS STRING), label: 'Auth', heuristicLabel: 'Auth', cohesion: 0.5, symbolCount: 2})`,
  `UNWIND range(1, 70) AS i CREATE (:Process {id: 'proc_' + CAST(i AS STRING), label: 'Flow' + CAST(i AS STRING), heuristicLabel: 'Flow' + CAST(i AS STRING), processType: 'intra_community', stepCount: 3})`,
  `UNWIND range(1, 40) AS i CREATE (:Function {id: 'Function:a.ts:f' + CAST(i AS STRING), name: 'f' + CAST(i AS STRING), filePath: 'a.ts', startLine: i, endLine: i, isExported: true, content: '', description: ''})`,
  `MATCH (f:Function), (c:Community {id: 'auth_1'}) CREATE (f)-[:CodeRelation {type: 'MEMBER_OF', confidence: 1.0, reason: '', step: 0}]->(c)`,
];

withTestLbugDB(
  'mcp-resource-totals',
  (handle) => {
    const openBackend = async () => {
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
      return backend;
    };

    const read = async (resource: string): Promise<string> => {
      return readResource(`gitnexus://repo/test-repo/${resource}`, await openBackend());
    };

    it('counts every part of a cluster and every cluster', async () => {
      const clusters = await read('clusters');

      const preview = load(clusters) as { total: number; modules: unknown[] };
      expect(preview.total).toBe(111);
      expect(preview.modules).toHaveLength(20);
      expect(clusters).toContain('name: "Auth"\n    symbols: 1200\n');
      expect(clusters).toContain('# Showing top 20 of 111 modules.');
    });

    it('counts processes even when the requested page is empty', async () => {
      const backend = await openBackend();
      expect(await backend.queryProcesses('test-repo', 0)).toEqual({ processes: [], total: 70 });
    });

    it('counts every process', async () => {
      const processes = await read('processes');
      const preview = load(processes) as { total: number; processes: unknown[] };
      expect(preview.total).toBe(70);
      expect(preview.processes).toHaveLength(20);
      expect(processes).toContain('# Showing top 20 of 70 processes.');
    });

    it('compares the listed members with all symbols of the cluster', async () => {
      const detail = await read('cluster/Auth');

      expect(detail.match(/- name:/g)).toHaveLength(20);
      expect(detail).toContain('symbols: 1200\n');
      expect(detail).toContain('# Showing 20 of 1200 symbols.');
    });
  },
  { seed: SEED, poolAdapter: true },
);
