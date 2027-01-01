import { describe, expect, it } from 'vitest';
import { createGraphRAGTools, type GraphRAGBackend } from '../../src/core/llm/tools';

const runOverview = async (clusters: number, processes: number) => {
  const answer = (query: string, count: number) =>
    /COUNT\(\w+\) AS total/.test(query)
      ? [{ total: count }]
      : Array.from({ length: Math.min(count, Number(/LIMIT (\d+)/.exec(query)?.[1])) }, (_, i) => ({
          label: `item${i}`,
        }));
  const backend: GraphRAGBackend = {
    executeQuery: async (query) => {
      if (query.includes('CodeRelation')) return [];
      return answer(query, query.includes(':Community') ? clusters : processes);
    },
    search: async () => ({ results: [] }),
    grep: async () => ({ results: [], timedOut: false }),
    readFile: async () => '',
  };
  const overview = createGraphRAGTools(backend).find((tool) => tool.name === 'overview');
  return String(await overview!.invoke({}));
};

describe('Graph-RAG overview tool', () => {
  it('reports the real totals when the lists are cut', async () => {
    const output = await runOverview(5212, 879);

    expect(output).toContain('CLUSTERS (5212 total, showing the 200 largest):');
    expect(output).toContain('PROCESSES (879 total, showing the 200 longest):');
    expect(output.match(/^\| item/gm)).toHaveLength(400);
  });

  it.each([0, 3, 200])('reports only the total when all %i rows are listed', async (count) => {
    const output = await runOverview(count, count);

    expect(output).toContain(`CLUSTERS (${count} total):`);
    expect(output).toContain(`PROCESSES (${count} total):`);
  });
});
