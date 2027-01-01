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

const longPath = `src/my documents/${'nested/'.repeat(40)}service.ts`;
const file = {
  id: `File:${longPath}`,
  filePath: longPath,
  ownerId: `Class:${longPath}:Service`,
  content: 'const x = 1; '.repeat(10_000),
};

describe('cypher tool result size', () => {
  it('shortens the source code of a returned node and keeps its IDs and path', async () => {
    const output = await cypher([{ f: file }]);

    expect(output).toContain(`"id":"${file.id}"`);
    expect(output).toContain(`"filePath":"${longPath}"`);
    expect(output).toContain(`"ownerId":"${file.ownerId}"`);
    expect(output).toContain(`"content":"${file.content.slice(0, 197)}..."`);
    expect(output.length).toBeLessThan(1_500);
  });

  it('shortens the text of nodes in a list', async () => {
    const output = await cypher([{ files: [file, file], texts: [file.content] }]);

    expect(output.split(`"id":"${file.id}"`)).toHaveLength(3);
    expect(output.length).toBeLessThan(8_000);
  });

  it('keeps IDs and paths in a list', async () => {
    const row = { ids: [file.id], paths: [longPath, longPath] };

    expect(await cypher([row])).toContain(
      `| ${JSON.stringify(row.ids)} | ${JSON.stringify(row.paths)} |`,
    );
  });

  it('also cuts source code without spaces', async () => {
    const output = await cypher([{ f: { ...file, content: 'x'.repeat(100_000) } }]);

    expect(output.length).toBeLessThan(1_500);
  });

  it('shortens source code that is collected into a list', async () => {
    const output = await cypher([{ 'collect(f.content)': [file.content, file.content] }]);

    expect(output.length).toBeLessThan(600);
  });

  it('leaves out rows when the answer gets too long and counts them', async () => {
    const list = Array.from({ length: 100 }, (_, i) => `src/file${i}.ts`);
    const rows = Array.from({ length: 60 }, () => ({ paths: list }));
    const output = await cypher(rows);
    const shown = output.split('| ["src/file0.ts"').length - 1;

    expect(output.length).toBeLessThan(41_000);
    expect(shown).toBeGreaterThan(1);
    expect(output).toContain('**60 results:**');
    expect(output).toContain(`_(${60 - shown} more rows)_`);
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
