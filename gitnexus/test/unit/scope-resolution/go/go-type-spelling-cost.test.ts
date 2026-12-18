import { expect, it, vi } from 'vitest';
import { canonicalGoTypeSpelling } from '../../../../src/core/ingestion/languages/go/interpret.js';

it('formats nested type arguments in a signature with a linear number of character reads', () => {
  const depth = 128;
  const type = 'func(x ' + 'Box ['.repeat(depth) + 'int' + ']'.repeat(depth) + ')';
  const read = vi.spyOn(String.prototype, 'charAt');
  let spelling: string;
  let reads: number;
  try {
    spelling = canonicalGoTypeSpelling(type);
    reads = read.mock.calls.length;
  } finally {
    read.mockRestore();
  }
  expect(spelling).toBe(type.replaceAll('Box [', 'Box['));
  expect(reads).toBeLessThan(type.length * 12);
});
