import { describe, expect, it } from 'vitest';
import { createGraphRAGTools } from '../../src/core/llm/tools';

const cypher = async (rows: Record<string, unknown>[]): Promise<string> => {
  const tool = createGraphRAGTools({
    executeQuery: async () => rows,
    search: async () => ({ results: [] }),
    grep: async () => ({ results: [], timedOut: false }),
    readFile: async () => '',
  }).find((candidate) => candidate.name === 'cypher');
  if (!tool) throw new Error('Cypher tool is missing');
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

    expect(output).toContain('"content":"' + 'x'.repeat(197) + '..."');
    expect(output.length).toBeLessThan(1_500);
  });

  it('shortens source code that is collected into a list', async () => {
    const output = await cypher([{ 'collect(f.content)': [file.content, file.content] }]);

    const shortened = file.content.slice(0, 197) + '...';
    expect(output).toContain('| ' + JSON.stringify([shortened, shortened]) + ' |');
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

  it('keeps complete entries and counts omitted values in a large collection', async () => {
    const ids = Array.from({ length: 500 }, (_, i) => 'File:' + String(i).padStart(85, '0'));
    const output = await cypher([{ ids }]);
    const displayed = JSON.parse(output.split('\n')[4].slice(2, -2)) as string[];
    const note = displayed.pop();
    expect(displayed.length).toBeGreaterThan(400);
    expect(displayed).toEqual(ids.slice(0, displayed.length));
    expect(note).toBe('... (' + (ids.length - displayed.length) + ' more)');
    expect(output.length).toBeLessThanOrEqual(40_000);
  });

  it('spends unused space on the large cell and preserves neighbouring paths', async () => {
    const filePath = ('a'.repeat(200) + '/').repeat(20) + 'b'.repeat(73) + '.ts';
    const output = await cypher([
      {
        filePath,
        b: 1,
        c: 2,
        d: 3,
        e: 4,
        f: 5,
        g: 6,
        h: 7,
        i: 8,
        items: Array(20).fill('z'.repeat(3000)),
      },
    ]);
    expect(output).toContain('| ' + filePath + ' | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | [');
    expect(output.length).toBeLessThanOrEqual(40_000);
  });

  it('stops reading rows once no more fit', async () => {
    const rows = Array.from({ length: 50 }, () => ({ paths: Array(20).fill('z'.repeat(3000)) }));
    Object.defineProperty(rows[2], 'paths', {
      get: () => {
        throw new Error('unused row');
      },
    });
    expect(await cypher(rows)).toContain('_(49 more rows)_');
  });

  it('keeps the next row when a large node shrinks to a placeholder beside its ID', async () => {
    const node = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => ['field' + i, 'x'.repeat(5000)]),
    );
    const next = { id: 'File:b.ts', node: { name: 'b.ts' } };
    const output = await cypher([{ id: file.id, node }, next]);
    expect(output).toContain(
      `| ${file.id} | "..." |\n| ${next.id} | ${JSON.stringify(next.node)} |`,
    );
    expect(output).not.toContain('more row');
    expect(output.length).toBeLessThanOrEqual(40_000);
  });

  it('keeps pipes and line breaks inside a node on one row', async () => {
    const node = { id: 'File:src/a|b', content: 'left | right\nnext' };
    const output = await cypher([{ node }]);
    const cell = output.split('\n')[4].slice(2, -2);
    expect(cell).not.toContain('|');
    expect(JSON.parse(cell)).toEqual(node);
  });

  it('reserves space for an escaped ID before shortening a neighbouring list', async () => {
    const id = 'File:' + ('|'.repeat(180) + '/').repeat(20) + 'a.ts';
    const items = Array(20).fill('x'.repeat(3000));
    const output = await cypher([{ id, items }]);
    const cells = output.split('\n')[4].slice(2, -2).split(' | ');
    expect(JSON.parse(cells[0])).toEqual(id);
    expect(JSON.parse(cells[1]).at(-1)).toMatch(/more\)$/);
    expect(output.length).toBeLessThanOrEqual(40_000);
  });

  it('does not treat every entry in a mixed list as source code', async () => {
    const output = await cypher([{ '[n.filePath, n.content]': [longPath, file.content] }]);
    const list = JSON.parse(output.split('\n')[4].slice(2, -2));
    expect(list[0]).toEqual(longPath);
    expect(list[1].length).toBeLessThanOrEqual(5000);
  });
});
