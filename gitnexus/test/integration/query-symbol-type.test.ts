/**
 * `query` must report each hit's node label as `type`, read from a real
 * LadybugDB index. The keyword lane hydrates FTS hits with a Cypher projection;
 * LadybugDB returns `labels(n)` as a scalar STRING, so the old `labels(n)[0]`
 * projection was always '' and every BM25 hit lost its type. The Route
 * definition bridge keys on `type === 'Route'`, so it never ran either. The unit
 * tests of that bridge stub `bm25Search` and could not see it.
 */
import { describe, it, expect, vi } from 'vitest';
import { withTestLbugDB, type IndexedDBHandle } from '../helpers/test-indexed-db.js';
import { FTS_INDEXES } from '../../src/core/search/fts-schema.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { listRegisteredRepos } from '../../src/storage/repo-manager.js';

vi.mock('../../src/storage/repo-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/storage/repo-manager.js')>();
  return {
    ...actual,
    listRegisteredRepos: vi.fn().mockResolvedValue([]),
  };
});

const HANDLER_ID = 'Function:src/server.ts:postInvoice';
const ROUTE_ID = 'Route:POST /api/invoices';
const LEDGER_ID = 'Class:src/ledger.ts:LedgerBook';
const CONTROLLER_FILE = 'src/invoices.controller.ts';
const METHOD_ID = `Method:${CONTROLLER_FILE}:InvoicesController.list`;
const METHOD_ROUTE_ID = 'Route:GET /invoices';

// The pipeline links a route to its handler's File as well as to the handler
// (linkRouteOwner), and records the handler itself on the Route node.
const routeOwners = (routeId: string, fileId: string, handlerLabel: string, handlerId: string) => [
  `MATCH (f:File), (r:Route) WHERE f.id = '${fileId}' AND r.id = '${routeId}'
   CREATE (f)-[:CodeRelation {type: 'HANDLES_ROUTE', confidence: 1.0, reason: 'express', step: 0}]->(r)`,
  `MATCH (h:${handlerLabel}), (r:Route) WHERE h.id = '${handlerId}' AND r.id = '${routeId}'
   CREATE (h)-[:CodeRelation {type: 'HANDLES_ROUTE', confidence: 1.0, reason: 'express', step: 0}]->(r)`,
];

const SEED = [
  `CREATE (:Function {id: '${HANDLER_ID}', name: 'postInvoice', filePath: 'src/server.ts', startLine: 3, endLine: 8, isExported: true, content: 'function postInvoice() {}', description: ''})`,
  `CREATE (:Class {id: '${LEDGER_ID}', name: 'LedgerBook', filePath: 'src/ledger.ts', startLine: 0, endLine: 20, isExported: true, content: 'class LedgerBook {}', description: ''})`,
  `CREATE (:File {id: 'File:src/server.ts', name: 'server.ts', filePath: 'src/server.ts', content: ''})`,
  `CREATE (:File {id: 'File:${CONTROLLER_FILE}', name: 'invoices.controller.ts', filePath: '${CONTROLLER_FILE}', content: ''})`,
  `CREATE (:Method {id: '${METHOD_ID}', name: 'list', filePath: '${CONTROLLER_FILE}', startLine: 4, endLine: 6, isExported: false, content: 'list() {}', description: ''})`,
  `CREATE (:Route {id: '${ROUTE_ID}', name: '/api/invoices', filePath: 'src/server.ts', method: 'POST', handlerSymbolId: '${HANDLER_ID}'})`,
  `CREATE (:Route {id: '${METHOD_ROUTE_ID}', name: '/invoices', filePath: '${CONTROLLER_FILE}', method: 'GET', handlerSymbolId: '${METHOD_ID}'})`,
  `CREATE (:Process {id: 'proc:post-invoice', label: 'PostInvoice', heuristicLabel: 'Post invoice', processType: 'intra_community', stepCount: 1, communities: [], entryPointId: '${HANDLER_ID}', terminalId: '${HANDLER_ID}'})`,
  ...routeOwners(ROUTE_ID, 'File:src/server.ts', 'Function', HANDLER_ID),
  ...routeOwners(METHOD_ROUTE_ID, `File:${CONTROLLER_FILE}`, 'Method', METHOD_ID),
  `MATCH (h:Function), (p:Process) WHERE h.id = '${HANDLER_ID}' AND p.id = 'proc:post-invoice'
   CREATE (h)-[:CodeRelation {type: 'STEP_IN_PROCESS', confidence: 1.0, reason: '', step: 1}]->(p)`,
];

type Hit = Record<string, unknown> & { id: string };
type QueryResult = { error?: unknown; definitions?: Hit[]; process_symbols?: Hit[] };

withTestLbugDB(
  'query-symbol-type',
  (handle) => {
    describe('query hits carry their node label (BM25 lane)', () => {
      const query = (text: string): Promise<QueryResult> =>
        (handle as IndexedDBHandle & { _backend: LocalBackend })._backend.callTool('query', {
          query: text,
        });

      it('types process symbols and definitions', async () => {
        const result = await query('postInvoice LedgerBook');

        expect(result.error).toBeUndefined();
        expect(result.process_symbols?.find((s) => s.id === HANDLER_ID)).toMatchObject({
          type: 'Function',
        });
        expect(result.definitions?.find((s) => s.id === LEDGER_ID)).toMatchObject({
          type: 'Class',
        });
      });

      it('links a Route hit to its handler, not to the handler file', async () => {
        const result = await query('invoices');

        expect(result.error).toBeUndefined();
        expect(result.definitions?.find((s) => s.id === ROUTE_ID)).toMatchObject({
          type: 'Route',
          handlerSymbolId: HANDLER_ID,
          handlerName: 'postInvoice',
          routes: [{ url: '/api/invoices', method: 'POST' }],
          follow_up: { tool: 'route_map', route: '/api/invoices' },
        });
        expect(result.definitions?.find((s) => s.id === METHOD_ROUTE_ID)).toMatchObject({
          type: 'Route',
          handlerSymbolId: METHOD_ID,
          handlerName: 'list',
          handlerFilePath: CONTROLLER_FILE,
        });
      });
    });
  },
  {
    seed: SEED,
    ftsIndexes: FTS_INDEXES.map((i) => ({
      table: i.table,
      indexName: i.indexName,
      columns: [...i.properties],
    })),
    poolAdapter: true,
    afterSetup: async (handle) => {
      vi.mocked(listRegisteredRepos).mockResolvedValue([
        {
          name: 'test-repo',
          path: '/test/repo',
          storagePath: handle.tmpHandle.dbPath,
          indexedAt: new Date().toISOString(),
          lastCommit: 'abc123',
          stats: { files: 3, nodes: 8, communities: 0, processes: 1 },
        },
      ]);
      const backend = new LocalBackend();
      await backend.init();
      (handle as IndexedDBHandle & { _backend?: LocalBackend })._backend = backend;
    },
  },
);
