/**
 * The Go slice-element and C++ reference-suffix scans replace two regexes that
 * backtracked quadratically. The expected values below were produced by those
 * former regexes (`^\[([^\]]*)\]\s*(.+)$` and a trailing `\s*&+$` replace), so
 * the scans must keep accepting the same strings with the same captures, and
 * must stay linear on adversarial input.
 */
import { describe, it, expect } from 'vitest';
import { matchGoSliceElement } from '../../src/core/ingestion/languages/go/scope-resolver.js';
import { stripCppReferences } from '../../src/core/ingestion/languages/cpp/index-operand.js';

type SliceMatch = { bracket: string; element: string } | undefined;

const GO_CASES: ReadonlyArray<readonly [string, SliceMatch]> = [
  ['[]User', { bracket: '', element: 'User' }],
  ['[]*User', { bracket: '', element: '*User' }],
  ['[3]int', { bracket: '3', element: 'int' }],
  ['[...]string', { bracket: '...', element: 'string' }],
  ['[ 3 ] int', { bracket: ' 3 ', element: 'int' }],
  ['[]  User', { bracket: '', element: 'User' }],
  ['[][]User', { bracket: '', element: '[]User' }],
  ['[]map[string]User', { bracket: '', element: 'map[string]User' }],
  ['[N]pkg.T', { bracket: 'N', element: 'pkg.T' }],
  ['[a]b]c', { bracket: 'a', element: 'b]c' }],
  ['[]   ', { bracket: '', element: ' ' }],
  ['[] ', { bracket: '', element: ' ' }],
  ['[]\nT', { bracket: '', element: 'T' }],
  ['[] \nT', { bracket: '', element: 'T' }],
  ['[] T', { bracket: '', element: 'T' }],
  ['[]', undefined],
  ['[]\n', undefined],
  ['[]T\nU', undefined],
  ['[] T\n', undefined],
  ['[] ', undefined],
  ['[]x y', undefined],
  ['[', undefined],
  ['[abc', undefined],
  [']x', undefined],
  ['User', undefined],
  ['', undefined],
  ['map[string]User', undefined],
];

const CPP_CASES: ReadonlyArray<readonly [string, string]> = [
  ['int', 'int'],
  ['int&', 'int'],
  ['int &', 'int'],
  ['int  &&', 'int'],
  ['int \t&', 'int'],
  ['const std::string &', 'const std::string'],
  ['int & &', 'int &'],
  ['a & b &', 'a & b'],
  ['int&\n', 'int&\n'],
  ['a&b', 'a&b'],
  ['&', ''],
  [' &', ''],
  ['&&&', ''],
  ['', ''],
  [' ', ' '],
  ['x &', 'x'],
];

const BUDGET_MS = 500;
const timed = (run: () => void) => {
  const start = performance.now();
  run();
  return performance.now() - start;
};

describe('matchGoSliceElement', () => {
  it.each(GO_CASES)('classifies %j like the former regex', (input, expected) => {
    expect(matchGoSliceElement(input)).toEqual(expected);
  });

  it('stays linear on whitespace and bracket runs that almost match', () => {
    const adversarial = [
      '[]' + ' '.repeat(50_000) + '\n',
      '[]' + ' '.repeat(50_000),
      '[' + 'a'.repeat(50_000),
      '[' + ']'.repeat(50_000),
    ];
    for (const input of adversarial) {
      expect(timed(() => matchGoSliceElement(input))).toBeLessThan(BUDGET_MS);
    }
  });
});

describe('stripCppReferences', () => {
  it.each(CPP_CASES)('strips %j like the former regex', (input, expected) => {
    expect(stripCppReferences(input)).toBe(expected);
  });

  it('stays linear on whitespace and ampersand runs that almost match', () => {
    const adversarial = [
      ' '.repeat(50_000) + 'x',
      '&'.repeat(50_000) + 'x',
      ' &'.repeat(25_000) + 'x',
    ];
    for (const input of adversarial) {
      expect(timed(() => stripCppReferences(input))).toBeLessThan(BUDGET_MS);
    }
  });
});
