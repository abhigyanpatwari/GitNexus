import { describe, expect, it, vi } from 'vitest';
import { createGraphRAGTools, type GraphRAGBackend } from '../../src/core/llm/tools';

const noOpBackend: GraphRAGBackend = {
  executeQuery: async () => [],
  search: async () => ({ results: [] }),
  grep: async () => ({ results: [], timedOut: false }),
  readFile: async () => '',
};

function grepTool(backend: GraphRAGBackend) {
  return createGraphRAGTools(backend).find((candidate) => candidate.name === 'grep')!;
}

describe('grep tool timeout contract', () => {
  it('says the scan was incomplete when the server sets timedOut with no hits', async () => {
    const grep = vi.fn(async () => ({ results: [], timedOut: true }));
    const output = await grepTool({ ...noOpBackend, grep }).invoke({ pattern: 'signOrder' });
    expect(output).toContain('No matches for "signOrder"');
    expect(output).toContain('results may be incomplete');
  });

  it('still warns when a timed-out scan returned some hits below the limit', async () => {
    const grep = vi.fn(async () => ({
      results: [{ filePath: 'a.ts', line: 1, text: 'signOrder()' }],
      timedOut: true,
    }));
    const output = await grepTool({ ...noOpBackend, grep }).invoke({
      pattern: 'signOrder',
      maxResults: 100,
    });
    expect(output).toContain('Found 1 matches');
    expect(output).toContain('results may be incomplete');
    expect(output).not.toContain('Showing first');
  });
});

describe('grep tool result limit', () => {
  // Same limits as parseGrepQuery on the server: 50 by default, 1 to 200.
  const serverGrep = vi.fn(async (_pattern: string, limit?: number) => ({
    results: Array.from(
      { length: Math.max(1, Math.min(200, Math.trunc(limit || 50))) },
      (_, i) => ({
        filePath: 'a.ts',
        line: i + 1,
        text: 'signOrder()',
      }),
    ),
    timedOut: false,
  }));

  it.each([
    [500, 200],
    [201, 200],
    [200, 200],
    [20, 20],
    [2.7, 2],
    [0, 1],
    [-5, 1],
    [undefined, 100],
    [null, 100],
  ])('says that the list was cut for maxResults %s', async (maxResults, shown) => {
    const output = await grepTool({ ...noOpBackend, grep: serverGrep }).invoke({
      pattern: 'signOrder',
      maxResults,
    });

    expect(output).toContain(`Found ${shown} matches:`);
    expect(output).toContain(`(Showing first ${shown} results)`);
  });
});
