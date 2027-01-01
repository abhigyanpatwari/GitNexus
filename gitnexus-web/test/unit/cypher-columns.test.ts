import { describe, expect, it } from 'vitest';
import { createGraphRAGTools } from '../../src/core/llm/tools';

const cypher = async (row: Record<string, unknown>): Promise<string> => {
  const tool = createGraphRAGTools({
    executeQuery: async () => [row],
    search: async () => ({ results: [] }),
    grep: async () => ({ results: [], timedOut: false }),
    readFile: async () => '',
  }).find((candidate) => candidate.name === 'cypher')!;
  return tool.invoke({ cypher: 'MATCH (n) RETURN n.id' });
};

const path = 'src/core/group/extractors/http-patterns/spring-consumer-scan.ts';
const id = `Function:${path}:resolveExchangeAnnotation`;

describe('cypher tool columns', () => {
  it('shows an ID and a path in full, also under another name', async () => {
    const output = await cypher({ 'n.id': id, 'n.filePath': path, caller: id });

    expect(output).toContain(`| ${id} | ${path} | ${id} |`);
  });

  it.each(['n.id', 'id', 'n.filePath', 'p.entryPointId'])(
    'shows a value with spaces in full in the column %s',
    async (column) => {
      const value = `File:src/my documents/${path}`;

      expect(await cypher({ [column]: value })).toContain(`| ${value} |`);
    },
  );

  it('still cuts other text after 60 characters', async () => {
    const content = `export function resolve() { return 1; } ${'// more '.repeat(20)}`;

    expect(await cypher({ 'n.content': content })).toContain(`| ${content.slice(0, 57)}... |`);
  });

  it('still limits a long value without spaces', async () => {
    const output = await cypher({ 'n.content': 'x'.repeat(100_000) });

    expect(output).toContain('x... |');
    expect(output.length).toBeLessThan(4_200);
  });
});
