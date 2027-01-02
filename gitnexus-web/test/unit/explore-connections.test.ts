import { describe, expect, it } from 'vitest';
import { createGraphRAGTools, type GraphRAGBackend } from '../../src/core/llm/tools';

const edges = (count: number, name: string) =>
  Array.from({ length: count }, (_, i) => ({
    id: `Function:${name}${i}.ts:${name}${i}`,
    name: `${name}${i}`,
    type: 'CALLS',
    confidence: 0.85,
  }));

const connectionsOf = async (outgoing: unknown[], incoming: unknown[]) => {
  const queries: string[] = [];
  const backend: GraphRAGBackend = {
    executeQuery: async (query) => {
      queries.push(query);
      if (query.includes('n.filePath = ')) {
        return [
          { id: 'Function:hub.ts:hub', name: 'hub', filePath: 'hub.ts', nodeType: 'Function' },
        ];
      }
      return query.includes('AS outgoing') ? [{ outgoing, incoming }] : [];
    },
    search: async () => ({ results: [] }),
    grep: async () => ({ results: [], timedOut: false }),
    readFile: async () => '',
  };
  const tool = createGraphRAGTools(backend).find((candidate) => candidate.name === 'explore');
  const output = String(await tool!.invoke({ target: 'hub', type: 'symbol' }));
  return { connections: output.split('CONNECTIONS:\n')[1], queries };
};

describe('Graph-RAG explore connections', () => {
  it('says how many connections are not listed', async () => {
    const unnamed = { id: 'comm_1', name: null, type: 'MEMBER_OF', confidence: 1 };

    const { connections } = await connectionsOf(
      [null, ...edges(6, 'callee'), unnamed],
      [null, ...edges(9, 'user')],
    );

    expect(connections.match(/-> callee\d/g)).toHaveLength(5);
    expect(connections.match(/- user\d/g)).toHaveLength(5);
    expect(connections).toContain('callee4, and 1 more outgoing, ');
    expect(connections).toMatch(/user4, and 4 more incoming$/);
  });

  it('adds nothing when all connections are listed', async () => {
    const { connections } = await connectionsOf(edges(5, 'callee'), edges(5, 'user'));

    expect(connections).toContain('callee4');
    expect(connections).toContain('user4');
    expect(connections).not.toContain('more');
  });

  it('adds the ID when only a hidden caller shares the name', async () => {
    const save = (file: string) => ({
      id: `Function:${file}:save`,
      name: 'save',
      type: 'CALLS',
      confidence: 0.85,
    });
    // The second one is not listed, but the first is still ambiguous.
    const incoming = [save('admin.ts'), ...edges(4, 'user'), save('shop.ts')];

    const { connections } = await connectionsOf([], incoming);

    expect(connections).toBe(
      '<-[CALLS 85%]- save (Function:admin.ts:save), ' +
        [0, 1, 2, 3].map((i) => `<-[CALLS 85%]- user${i}, `).join('') +
        'and 1 more incoming',
    );
  });

  it.each([
    ['a caller and a callee', 'save', 'save'],
    ['a caller and the explored symbol', 'run', 'hub'],
  ])('adds the ID when %s share a name', async (_label, callee, caller) => {
    const at = (file: string, name: string) => ({
      id: `Function:${file}:${name}`,
      name,
      type: 'CALLS',
      confidence: 0.85,
    });

    const { connections } = await connectionsOf([at('a.ts', callee)], [at('b.ts', caller)]);

    const shownCallee = callee === 'save' ? 'save (Function:a.ts:save)' : 'run';
    expect(connections).toBe(
      `-[CALLS 85%]-> ${shownCallee}, <-[CALLS 85%]- ${caller} (Function:b.ts:${caller})`,
    );
  });

  it('shows a recursive call without an ID', async () => {
    const self = { id: 'Function:hub.ts:hub', name: 'hub', type: 'CALLS', confidence: 0.85 };

    const { connections } = await connectionsOf([self], [self]);

    expect(connections).toBe('-[CALLS 85%]-> hub, <-[CALLS 85%]- hub');
  });

  it('collects distinct connections by ID and name in both directions', async () => {
    const { queries } = await connectionsOf([], []);

    const query = queries.find((candidate) => candidate.includes('AS outgoing'));
    expect(query).toContain('collect(DISTINCT {id: dst.id, name: dst.name');
    expect(query).toContain('collect(DISTINCT {id: src.id, name: src.name');
  });
});
