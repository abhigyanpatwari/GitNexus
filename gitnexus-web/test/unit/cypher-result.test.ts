import { describe, expect, it } from 'vitest';
import { fitRows, MAX_RESULT_LENGTH, shortenValue } from '../../src/core/llm/cypher-result';

describe('shortenValue', () => {
  it.each(['content', 'n.content', 'text.content', 'collect(n.content)', 'description', 'text'])(
    'cuts the text field %s at the given limit',
    (field) => {
      expect(shortenValue(field, '/'.repeat(100), 60)).toBe(`${'/'.repeat(57)}...`);
      expect(shortenValue(field, '/'.repeat(60), 60)).toBe('/'.repeat(60));
    },
  );

  it.each([
    ['n.id', `Function:src/${'nested/'.repeat(30)}service.ts:save`],
    ['path', `src/my documents/${'nested/'.repeat(30)}README`],
    ['caller', `src/${'nested/'.repeat(30)}user's-a=b.ts`],
    ['callee', `save${'AndNotify'.repeat(30)}`],
    ['contentHash', 'f'.repeat(128)],
    ['text.id', `Function:src/${'nested/'.repeat(30)}service.ts:save`],
    ['collect(content.filePath)', `src/${'nested/'.repeat(30)}service.ts`],
    ['n.filePath', `${'nested/'.repeat(583)}service.ts`],
  ])('keeps a long value of the field %s', (field, value) => {
    expect(shortenValue(field, value, 60)).toBe(value);
  });

  it('cuts a huge value of any field', () => {
    expect(shortenValue('code', 'x'.repeat(6_000), 60)).toBe(`${'x'.repeat(4_997)}...`);
  });
});

describe('fitRows', () => {
  const row = ['x'.repeat(MAX_RESULT_LENGTH / 4 - 4)];

  it('formats the cells as a table row', () => {
    expect(fitRows([['save', '', '3']])).toEqual(['| save |  | 3 |']);
  });

  it('keeps the rows that fit', () => {
    expect(fitRows([])).toEqual([]);
    const exact = [row, row, row, [row[0].slice(3)]];
    expect(fitRows(exact).join('\n')).toHaveLength(MAX_RESULT_LENGTH);
    expect(fitRows([...exact, ['y']])).toEqual(fitRows(exact));
    expect(fitRows([row, row, row, row])).toEqual(fitRows([row, row, row]));
  });

  it('cuts the long cells of a first row that does not fit and keeps every column', () => {
    const long = 'x'.repeat(MAX_RESULT_LENGTH);
    const [first] = fitRows([[long, 'save', long, '42'], ['y']]);

    expect(first).toMatch(/^\| x+\.\.\. \| save \| x+\.\.\. \| 42 \|$/);
    expect(first.length).toBeLessThanOrEqual(MAX_RESULT_LENGTH);
  });
});
