/** The cluster and process resources show a few entries. Their totals must cover the whole index. */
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

const SEED = [
  // 109 large clusters, one at the five-symbol threshold and "Auth" in 600 parts
  `UNWIND range(2, 110) AS i CREATE (:Community {id: 'big_' + CAST(i AS STRING), label: 'Big' + CAST(i AS STRING), heuristicLabel: 'Big' + CAST(i AS STRING), cohesion: 0.5, symbolCount: 10})`,
  `UNWIND range(1, 600) AS i CREATE (:Community {id: 'auth_' + CAST(i AS STRING), label: 'Auth', heuristicLabel: 'Auth', cohesion: 0.5, symbolCount: 2})`,
  `CREATE (:Community {id: 'small', label: 'Edge', heuristicLabel: '', symbolCount: 2})`,
  `CREATE (:Community {id: 'winner', label: 'Edge', cohesion: 0.5, symbolCount: 3})`,
  `CREATE (:Community {id: 'orphan', label: 'Hidden', symbolCount: 4})`,
  `UNWIND range(1, 70) AS i CREATE (:Process {id: 'proc_' + CAST(i AS STRING), label: 'Flow' + CAST(i AS STRING), heuristicLabel: 'Flow' + CAST(i AS STRING), processType: 'intra_community', stepCount: 3})`,
  `UNWIND range(1, 40) AS i CREATE (:Function {id: 'Function:a.ts:f' + CAST(i AS STRING), name: 'f' + CAST(i AS STRING), filePath: 'a.ts', startLine: i, endLine: i, isExported: true, content: '', description: ''})`,
  `MATCH (f:Function), (c:Community {id: 'auth_1'}) CREATE (f)-[:CodeRelation {type: 'MEMBER_OF', confidence: 1.0, reason: '', step: 0}]->(c)`,
];

withTestLbugDB(
  'mcp-resource-totals',
  (handle) => {
    afterAll(() => closeLbug(handle.dbPath));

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

    it('groups before paging and keeps a deterministic representative and weighted cohesion', async () => {
      const backend = await openBackend();
      const first = await backend.queryClusters('test-repo', 1);
      expect(first).toEqual({
        total: 111,
        clusters: [
          {
            id: 'auth_1',
            label: 'Auth',
            heuristicLabel: 'Auth',
            symbolCount: 1200,
            cohesion: 0.5,
            subCommunities: 600,
          },
        ],
      });
      const all = await backend.queryClusters('test-repo', 111);
      expect(all.clusters.at(-1)).toEqual({
        id: 'winner',
        label: 'Edge',
        heuristicLabel: 'Edge',
        symbolCount: 5,
        cohesion: 0.3,
        subCommunities: 2,
      });
      expect(await backend.queryClusters('test-repo', 0)).toEqual({ clusters: [], total: 111 });
      const overview = await backend.callTool('overview', {
        repo: 'test-repo',
        showProcesses: false,
        limit: 1,
      });
      expect(overview.clusters).toEqual(first.clusters);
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
