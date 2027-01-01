import { describe, expect, it } from 'vitest';
import { fitRows, MAX_RESULT_LENGTH, shortenValue } from '../../src/core/llm/cypher-result';

describe('shortenValue', () => {
  it.each(['content', 'n.content', 'collect(n.content)', 'description', 'text'])(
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
  ])('keeps a long value of the field %s', (field, value) => {
    expect(shortenValue(field, value, 60)).toBe(value);
  });

  it('cuts a huge value of any field', () => {
    expect(shortenValue('code', 'x'.repeat(5_000), 60)).toBe(`${'x'.repeat(997)}...`);
  });
});

describe('fitRows', () => {
  const row = 'x'.repeat(MAX_RESULT_LENGTH / 4);

  it('keeps the rows that fit', () => {
    expect(fitRows([])).toEqual([]);
    expect(fitRows([row, row, row, row])).toHaveLength(4);
    expect(fitRows([row, row, row, row, 'y'])).toHaveLength(4);
  });

  it('cuts a first row that is too long on its own', () => {
    const [only, ...others] = fitRows([row.repeat(5), 'y']);

    expect(only).toHaveLength(MAX_RESULT_LENGTH);
    expect(others).toEqual([]);
  });
});
