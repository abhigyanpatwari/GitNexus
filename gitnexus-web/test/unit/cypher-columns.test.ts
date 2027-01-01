import { describe, expect, it } from 'vitest';
import { createGraphRAGTools } from '../../src/core/llm/tools';

const cypher = async (...rows: Record<string, unknown>[]): Promise<string> => {
  const tool = createGraphRAGTools({
    executeQuery: async () => rows,
    search: async () => ({ results: [] }),
    grep: async () => ({ results: [], timedOut: false }),
    readFile: async () => '',
  }).find((candidate) => candidate.name === 'cypher');
  if (!tool) throw new Error('Cypher tool is missing');
  return tool.invoke({ cypher: 'MATCH (n) RETURN n.id' });
};

const path = 'src/core/group/extractors/http-patterns/spring-consumer-scan.ts';
const id = `Function:${path}:resolveExchangeAnnotation`;

describe('cypher tool columns', () => {
  it('shows an ID and a path in full, also under another name', async () => {
    const output = await cypher({ 'n.id': id, 'n.filePath': path, caller: id, text: id });

    expect(output).toContain(`| ${id} | ${path} | ${id} | ${id} |`);
  });

  it.each(['n.id', 'n.filePath', 'p.entryPointId', 'path', 'caller'])(
    'shows a value with spaces in full in the column %s',
    async (column) => {
      const value = `src/my documents/${path}`;

      expect(await cypher({ [column]: value, symbol: `File:${value}` })).toContain(
        `| ${value} | File:${value} |`,
      );
    },
  );

  it('still cuts other text after 60 characters', async () => {
    const content = `export function resolve() { return 1; } ${'// more '.repeat(20)}`;

    expect(await cypher({ 'n.content': content })).toContain(`| ${content.slice(0, 57)}... |`);
  });

  it('still cuts source code without spaces after 60 characters', async () => {
    const content = 'function(a){return a/2};'.repeat(1_000);

    expect(await cypher({ 'n.content': content })).toContain(`| ${content.slice(0, 57)}... |`);
  });

  it('limits the whole answer when a query renames the source code', async () => {
    const rows = Array.from({ length: 50 }, () => ({
      a: 'x '.repeat(5_000),
      b: 'y '.repeat(5_000),
    }));
    const output = await cypher(...rows);

    expect(output.length).toBeLessThan(41_000);
    expect(output).toMatch(/_\(\d+ more rows\)_$/);
  });

  it('keeps special characters in a single reusable JSON string', async () => {
    const value = 'Function:' + ('|'.repeat(180) + '/').repeat(15) + 'a\\b.ts:save';
    const output = await cypher({ 'n.id': value });
    const cell = output.split('\n')[4].slice(2, -2);
    expect(cell).not.toContain('|');
    expect(JSON.parse(cell)).toBe(value);
  });

  it('counts the header, separators and omission notice in the answer', async () => {
    const output = await cypher(...Array(50).fill({ path: 'x'.repeat(796) }));
    expect(output).toContain('_(1 more row)_');
    expect(output.length).toBeLessThanOrEqual(40_000);
  });

  it('asks for shorter aliases if the header alone exceeds the budget', async () => {
    const output = await cypher({ ['x'.repeat(40_000)]: 1 });
    expect(output).toContain('shorter aliases');
    expect(output.length).toBeLessThanOrEqual(40_000);
  });
});
