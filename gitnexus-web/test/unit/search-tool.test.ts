import { describe, expect, it } from 'vitest';
import { createGraphRAGTools, type GraphRAGBackend } from '../../src/core/llm/tools';

describe('Graph-RAG search tool', () => {
  it('shows 1-based line ranges for 0-based search results', async () => {
    const result = { score: 0.5, label: 'Function', sources: ['semantic'] };
    const backend: GraphRAGBackend = {
      executeQuery: async () => [],
      search: async () => ({
        results: [
          { ...result, name: 'first', filePath: 'src/a.ts', startLine: 0, endLine: 2 },
          { ...result, name: 'later', filePath: 'src/b.ts', startLine: 9 },
          { ...result, name: 'c.ts', filePath: 'src/c.ts' },
        ],
      }),
      grep: async () => ({ results: [], timedOut: false }),
      readFile: async () => '',
    };
    const search = createGraphRAGTools(backend).find((candidate) => candidate.name === 'search')!;

    const output = await search.invoke({ query: 'anything', groupByProcess: false });

    expect(output).toContain('src/a.ts (lines 1-3)');
    expect(output).toContain('src/b.ts (lines 10-10)');
    expect(output).not.toContain('src/c.ts (lines');
  });
});
