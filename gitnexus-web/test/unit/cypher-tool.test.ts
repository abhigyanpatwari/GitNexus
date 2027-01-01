import { describe, expect, it } from 'vitest';
import { createGraphRAGTools } from '../../src/core/llm/tools';

const cypher = async (rows: Record<string, unknown>[]): Promise<string> => {
  const tool = createGraphRAGTools({
    executeQuery: async () => rows,
    search: async () => ({ results: [] }),
    grep: async () => ({ results: [], timedOut: false }),
    readFile: async () => '',
  }).find((candidate) => candidate.name === 'cypher')!;
  return tool.invoke({ cypher: 'MATCH (f:File) RETURN f' });
};

const longPath = `src/${'nested/'.repeat(20)}service.ts`;
const file = { id: `File:${longPath}`, filePath: longPath, content: 'x'.repeat(100_000) };

describe('cypher tool result size', () => {
  it('shortens the source code of a returned node and keeps its ID and path', async () => {
    const output = await cypher([{ f: file }]);

    expect(output).toContain(`"id":"${file.id}"`);
    expect(output).toContain(`"filePath":"${longPath}"`);
    expect(output).toContain(`"content":"${'x'.repeat(197)}..."`);
    expect(output.length).toBeLessThan(1_000);
  });

  it('shortens the text of nodes in a list', async () => {
    const output = await cypher([{ files: [file, file], texts: [file.content] }]);

    expect(output.split(`"id":"${file.id}"`)).toHaveLength(3);
    expect(output.length).toBeLessThan(2_000);
  });

  it('leaves values that are not long as they are', async () => {
    const node = {
      name: 'save',
      content: 'y'.repeat(200),
      startLine: 0,
      exported: false,
      doc: null,
    };

    expect(await cypher([{ n: node }])).toContain(`| ${JSON.stringify(node)} |`);
  });
});
