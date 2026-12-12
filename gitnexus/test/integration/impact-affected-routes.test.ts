/**
 * `impact` upstream from a service method names the HTTP route its handler
 * serves (#3402), against a real LadybugDB.
 *
 * In the graph checked by `tools/compiler-conformance/go/product/gin-route-pipeline.ts`,
 * the handler CALLS the service and has a HANDLES_ROUTE edge to its Route.
 * Before #3402 the walk stopped at the handler
 * and the route never appeared; the unit test mocks the database, so this is
 * the only place the enrichment query runs against the real engine.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { changedRouteConsumers } from '../../src/mcp/local/changed-route-consumers.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { listRegisteredRepos } from '../../src/storage/repo-manager.js';
import { withTestLbugDB } from '../helpers/test-indexed-db.js';

vi.mock('../../src/storage/repo-manager.js', () => ({
  listRegisteredRepos: vi.fn().mockResolvedValue([]),
  cleanupOldKuzuFiles: vi.fn().mockResolvedValue({ found: false, needsReindex: false }),
  findSiblingClones: vi.fn().mockResolvedValue([]),
}));

const HANDLER = 'Method:router/match_handler.go:MatchHandler.UnfinalizeRoundHandle#1';
const SERVICE = 'Method:service/match.go:Service.UnfinalizeRound#2';
const ROUTE = 'Route:POST /api/v1/admin/seasons/:seasonId/rounds/:roundId/unfinalize';

const SEED = [
  "CREATE (:File {id:'File:client.js', name:'client.js', filePath:'client.js'})",
  "CREATE (:Function {id:'Function:client.js:request', name:'request', filePath:'client.js'})",
  "CREATE (:Function {id:'Function:page.js:load', name:'load', filePath:'page.js'})",
  "CREATE (:Function {id:'Function:other.js:guess', name:'guess', filePath:'other.js'})",
  "MATCH (p:Function {name:'load'}), (r:Function {name:'request'}) CREATE (p)-[:CodeRelation {type:'CALLS', confidence:1.0, step:0}]->(r)",
  "MATCH (p:Function {name:'guess'}), (r:Function {name:'request'}) CREATE (p)-[:CodeRelation {type:'CALLS', reason:'global-name-fallback', confidence:0.3, step:0}]->(r)",
  `CREATE (m:Method {id:'${SERVICE}', name:'UnfinalizeRound', filePath:'service/match.go', startLine:4, endLine:6, isExported:true, content:'', description:''})`,
  `CREATE (m:Method {id:'${HANDLER}', name:'UnfinalizeRoundHandle', filePath:'router/match_handler.go', startLine:4, endLine:7, isExported:true, content:'', description:''})`,
  `CREATE (r:Route {id:'${ROUTE}', name:'/api/v1/admin/seasons/:seasonId/rounds/:roundId/unfinalize', filePath:'router/router.go', method:'POST', handlerSymbolId:'${HANDLER}'})`,
  `MATCH (a:Method {id:'${HANDLER}'}), (b:Method {id:'${SERVICE}'}) CREATE (a)-[:CodeRelation {type:'CALLS', confidence:0.9, step:0}]->(b)`,
  `MATCH (h:Method {id:'${HANDLER}'}) CREATE (h)-[:CodeRelation {type:'CALLS', confidence:1.0, step:0}]->(h)`,
  `MATCH (a:Method {id:'${HANDLER}'}), (r:Route {id:'${ROUTE}'}) CREATE (a)-[:CodeRelation {type:'HANDLES_ROUTE', confidence:1.0, reason:'gin-route', step:0}]->(r)`,
  `MATCH (f:File {id:'File:client.js'}), (r:Route {id:'${ROUTE}'}) CREATE (f)-[:CodeRelation {type:'FETCHES', confidence:1.0, reason:'fetch-url-match|via:Function:client.js:request', step:0}]->(r)`,
];

withTestLbugDB(
  'impact-affected-routes',
  (handle) => {
    let backend: LocalBackend;
    beforeAll(() => {
      backend = (handle as unknown as { _backend: LocalBackend })._backend;
    });

    it('excludes name-only guesses from indirect HTTP callers and keeps untagged edges', async () => {
      const result = await backend.callTool('api_impact', {
        route: '/api/v1/admin/seasons/:seasonId/rounds/:roundId/unfinalize',
        method: 'POST',
      });
      expect(result.indirectConsumers).toEqual([{ name: 'load', file: 'page.js', via: 'request' }]);
    });

    it('reports a recursive handler once alongside its changed callee', async () => {
      const { consumers: result, truncated } = await changedRouteConsumers(
        handle.repoId,
        [SERVICE, HANDLER],
        async (ids) => {
          expect(ids).toEqual(['Function:client.js:request']);
          return new Map([[ids[0], [{ filePath: 'page.js' }]]]);
        },
        10,
      );
      expect(truncated).toBe(false);
      expect(result.map((r) => r.changedSymbol).sort()).toEqual([HANDLER, SERVICE].sort());
      for (const row of result)
        expect(row).toMatchObject({
          handler: HANDLER,
          file: 'client.js',
          method: 'POST',
          callers: ['page.js'],
        });
    });

    it('reports a capped listing of HTTP consumers and callers', async () => {
      const result = await changedRouteConsumers(
        handle.repoId,
        [SERVICE, HANDLER],
        async (ids) => new Map([[ids[0], [{ filePath: 'a.js' }, { filePath: 'Z.js' }]]]),
        1,
      );
      expect(result.truncated).toBe(true);
      expect(result.consumers).toHaveLength(1);
      // Code-unit order keeps the same caller regardless of the host locale.
      expect(result.consumers[0].callers).toEqual(['Z.js']);
    });

    describe('impact: affected_routes', () => {
      it('reaches the route through the handler that calls the service', async () => {
        const result = await backend.callTool('impact', {
          target: 'UnfinalizeRound',
          direction: 'upstream',
        });
        const handlerItem = Object.values(result.byDepth as Record<string, Array<{ id: string }>>)
          .flat()
          .find((item) => item.id === HANDLER);

        expect({
          partial: result.partial,
          affected_routes: result.affected_routes,
          handlerRoutes: (handlerItem as { routes?: unknown } | undefined)?.routes,
        }).toEqual({
          partial: undefined,
          affected_routes: [
            {
              url: '/api/v1/admin/seasons/:seasonId/rounds/:roundId/unfinalize',
              method: 'POST',
            },
          ],
          handlerRoutes: [
            {
              url: '/api/v1/admin/seasons/:seasonId/rounds/:roundId/unfinalize',
              method: 'POST',
            },
          ],
        });
      });
    });
  },
  {
    seed: SEED,
    poolAdapter: true,
    afterSetup: async (handle) => {
      vi.mocked(listRegisteredRepos).mockResolvedValue([
        {
          name: 'test-repo',
          path: '/test/repo',
          storagePath: handle.tmpHandle.dbPath,
          indexedAt: new Date().toISOString(),
          lastCommit: 'abc123',
          stats: { files: 5, nodes: 3, communities: 0, processes: 0 },
        },
      ]);
      const backend = new LocalBackend();
      await backend.init();
      (handle as unknown as { _backend: LocalBackend })._backend = backend;
    },
  },
);
