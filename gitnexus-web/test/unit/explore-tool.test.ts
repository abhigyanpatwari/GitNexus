import { describe, expect, it } from 'vitest';
import { createGraphRAGTools, type GraphRAGBackend } from '../../src/core/llm/tools';

const functionIn = (filePath: string) => ({
  id: `Function:${filePath}:save`,
  name: 'save',
  filePath,
  nodeType: 'Function',
  rank: 2,
});

const explore = async (target: string, rows: Record<string, unknown>[]) => {
  const queries: string[] = [];
  const backend: GraphRAGBackend = {
    executeQuery: async (query) => {
      queries.push(query);
      if (!query.includes('n.filePath = ')) return [];
      return rows.slice(0, Number(/LIMIT (\d+)/.exec(query)?.[1]));
    },
    search: async () => ({ results: [] }),
    grep: async () => ({ results: [], timedOut: false }),
    readFile: async () => '',
  };
  const tool = createGraphRAGTools(backend).find((candidate) => candidate.name === 'explore');
  return { output: String(await tool!.invoke({ target, type: 'symbol' })), queries };
};

describe('Graph-RAG explore tool', () => {
  it('names the other symbols when several match', async () => {
    const rows = ['admin/a.ts', 'jobs/a.ts', 'shop/a.ts'].map(functionIn);

    const { output } = await explore('save', rows);

    expect(output).toContain('ID: Function:admin/a.ts:save\n');
    expect(output).toContain('2 other matches for "save"');
    expect(output).toContain('- Function save: Function:jobs/a.ts:save\n');
    expect(output).toContain('- Function save: Function:shop/a.ts:save\n');
  });

  it('says when more symbols match than it lists', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => functionIn(`src/f${i}.ts`));

    const { output } = await explore('save', rows);

    expect(output).toContain('At least 11 other matches for "save"');
    expect(output.match(/^- Function save: /gm)).toHaveLength(10);
  });

  it.each([
    ['one symbol', 'save', functionIn('src/a.ts')],
    ['an id', 'Function:src/a.ts:save', { ...functionIn('src/a.ts'), rank: 0 }],
    [
      'a file path',
      'src/a.ts',
      { id: 'File:src/a.ts', name: 'a.ts', filePath: 'src/a.ts', nodeType: 'File', rank: 1 },
    ],
  ])('does not list other matches for %s', async (label, target, first) => {
    const rest = label === 'one symbol' ? [] : [functionIn('src/b.ts')];

    const { output } = await explore(target, [first, ...rest]);

    expect(output).toContain(`ID: ${first.id}\n`);
    expect(output).not.toContain('other match');
  });

  it.each(['Macro', 'Union'])(
    'quotes the label %s, a Cypher keyword, for a suggested id',
    async (label) => {
      const other = { ...functionIn('src/b.ts'), id: `${label}:src/b.ts:save`, nodeType: label };
      const { output } = await explore('save', [functionIn('src/a.ts'), other]);
      const suggested = new RegExp(`^- ${label} save: (.+)$`, 'm').exec(output)![1];

      const { queries } = await explore(suggested, [{ ...other, rank: 0 }]);

      const details = queries.filter((query) => query.includes(`{id: '${suggested}'}`));
      expect(details).toHaveLength(3);
      for (const query of details) expect(query).toContain(`(n:\`${label}\` {id:`);
    },
  );

  it('ranks an exact id and the file itself before other matches', async () => {
    const { queries } = await explore("src/it's.ts", []);

    const query = queries.find((candidate) => candidate.includes('n.filePath = '));
    expect(query).toContain("WHEN n.id = 'src/it\\'s.ts' THEN 0");
    expect(query).toContain("WHEN n.id = 'File:src/it\\'s.ts' THEN 1");
    expect(query).toContain('ELSE 2 END AS rank');
    expect(query).toContain('ORDER BY rank, id');
  });
});
