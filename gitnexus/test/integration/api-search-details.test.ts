import { afterEach, describe, expect, it, vi } from 'vitest';
import * as adapter from '../../src/core/lbug/lbug-adapter.js';
import { loadSearchHitDetails } from '../../src/server/api.js';
import { withTestLbugDB } from '../helpers/test-indexed-db.js';

const functions = Array.from({ length: 40 }, (_, i) => `Function:src/f${i}.ts:f${i}`);
const relate = (from: string, to: string, type: string, step = 0) => {
  const label = (id: string) =>
    id.startsWith('proc_') ? 'Process' : id.startsWith('comm_') ? 'Community' : id.split(':')[0];
  return `MATCH (a:\`${label(from)}\` {id: '${from}'}), (b:\`${label(to)}\` {id: '${to}'})
    CREATE (a)-[:CodeRelation {type: '${type}', confidence: 1.0, reason: '', step: ${step}}]->(b)`;
};

withTestLbugDB(
  'api-search-details',
  () => {
    describe('loadSearchHitDetails', () => {
      afterEach(() => {
        vi.restoreAllMocks();
      });

      it('gives every node of a page its own details', async () => {
        const details = await loadSearchHitDetails([...functions, 'File:src/f0.ts']);

        expect(details.size).toBe(41);
        for (const [i, id] of functions.entries()) {
          expect(details.get(id)?.symbol).toEqual({
            label: 'Function',
            name: `f${i}`,
            startLine: i,
            endLine: i + 1,
          });
        }
        expect(details.get(functions[1])).toMatchObject({
          connections: {
            outgoing: [{ name: 'f2', type: 'CALLS', confidence: 1 }],
            incoming: [{ name: 'f0', type: 'CALLS', confidence: 1 }],
          },
          cluster: 'Auth',
          processes: [
            { id: 'proc_a', label: 'Login', step: 2, stepCount: 3 },
            { id: 'proc_b', label: 'Logout', step: 2, stepCount: 3 },
          ],
        });
        expect(details.get(functions[39])).toEqual({
          symbol: { label: 'Function', name: 'f39', startLine: 39, endLine: 40 },
          connections: { outgoing: [], incoming: [] },
        });
        expect(details.get('File:src/f0.ts')?.symbol).toEqual({ label: 'File', name: 'f0.ts' });
      });

      it('finds the processes that a route starts', async () => {
        const details = await loadSearchHitDetails(['Route:GET /health']);

        expect(details.get('Route:GET /health')).toMatchObject({
          symbol: { label: 'Route', name: '/health' },
          processes: [{ id: 'proc_a', label: 'Login', stepCount: 3 }],
        });
      });

      it('reads a table whose name is a Cypher keyword', async () => {
        const details = await loadSearchHitDetails(['Macro:src/m.rs:log']);

        expect(details.get('Macro:src/m.rs:log')?.symbol.name).toBe('log');
      });

      it('skips repeated, empty and unknown ids', async () => {
        const details = await loadSearchHitDetails([functions[0], functions[0], '', 'Nope:x']);

        expect([...details.keys()]).toEqual([functions[0]]);
      });

      it('runs the same number of queries for 1 and for 40 nodes of a label', async () => {
        const query = vi.spyOn(adapter, 'executePrepared');
        await loadSearchHitDetails(functions.slice(0, 1));
        const single = query.mock.calls.length;
        expect(single).toBe(4);
        await loadSearchHitDetails(functions);

        expect(query.mock.calls).toHaveLength(2 * single);
      });
    });
  },
  {
    seed: [
      ...functions.map(
        (id, i) =>
          `CREATE (:Function {id: '${id}', name: 'f${i}', filePath: 'src/f${i}.ts', startLine: ${i}, endLine: ${i + 1}, isExported: false, content: '', description: ''})`,
      ),
      `CREATE (:File {id: 'File:src/f0.ts', name: 'f0.ts', filePath: 'src/f0.ts', content: ''})`,
      `CREATE (:Route {id: 'Route:GET /health', name: '/health', filePath: 'src/f0.ts'})`,
      `CREATE (:\`Macro\` {id: 'Macro:src/m.rs:log', name: 'log', filePath: 'src/m.rs', startLine: 1, endLine: 2, content: '', description: ''})`,
      `CREATE (:Community {id: 'comm_1', label: 'Auth', heuristicLabel: 'Auth', description: '', cohesion: 1.0, symbolCount: 2})`,
      `CREATE (:Process {id: 'proc_a', label: 'Login', heuristicLabel: 'Login', stepCount: 3, entryPointId: '', terminalId: ''})`,
      `CREATE (:Process {id: 'proc_b', label: 'Logout', heuristicLabel: 'Logout', stepCount: 3, entryPointId: '', terminalId: ''})`,
      relate(functions[0], functions[1], 'CALLS'),
      relate(functions[1], functions[2], 'CALLS'),
      relate(functions[1], 'comm_1', 'MEMBER_OF'),
      relate(functions[1], 'proc_b', 'STEP_IN_PROCESS', 2),
      relate(functions[1], 'proc_a', 'STEP_IN_PROCESS', 2),
      relate('Route:GET /health', 'proc_a', 'ENTRY_POINT_OF'),
    ],
  },
);
