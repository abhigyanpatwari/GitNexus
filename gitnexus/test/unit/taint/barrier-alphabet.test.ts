/**
 * #3913 — barrier alphabet expansion and sink-kind coverage.
 */
import { describe, expect, it } from 'vitest';
import {
  alphabetFromAnchoredPattern,
  alphabetSupportsSink,
  alphabetSubsetOf,
  barrierRegexFlagsOk,
  COMMAND_SAFE_ALPHABET,
  expandCharClassBody,
  sinkKindsForAlphabet,
  SQL_SAFE_ALPHABET,
} from '../../../src/core/ingestion/taint/barrier-alphabet.js';

describe('expandCharClassBody', () => {
  it('expands ranges and literals', () => {
    const expanded = expandCharClassBody('a-c0-1._');
    expect(expanded).toBeDefined();
    expect([...expanded!].sort((a, b) => a.localeCompare(b)).join('')).toBe(expanded);
    expect(new Set(expanded)).toEqual(new Set('.01_abc'));
    expect(expandCharClassBody('a-z0-9.-')).toContain('-');
    expect(expandCharClassBody('a-z0-9.-')).toContain('.');
  });

  it('keeps an interior literal hyphen after a range (JS 0-0-0)', () => {
    // JS parses [0-0-0] as range 0-0, literal '-', then 0 — not digits-only.
    expect(new Set(expandCharClassBody('0-0-0'))).toEqual(new Set(['0', '-']));
    expect(alphabetSupportsSink(expandCharClassBody('0-0-0')!, 'sql-injection')).toBe(false);
  });

  it('refuses negation and escapes', () => {
    expect(expandCharClassBody('^a-z')).toBeUndefined();
    expect(expandCharClassBody(String.raw`a\nz`)).toBeUndefined();
  });

  it('refuses oversized or non-BMP ranges', () => {
    expect(expandCharClassBody('\u0000-\u00FF')).toBeUndefined(); // 256 > cap
    expect(expandCharClassBody('A-\u0100')).toBeUndefined(); // span 192 > cap
    expect(expandCharClassBody(['A', '-', String.fromCodePoint(0x10000)].join(''))).toBeUndefined();
    expect(expandCharClassBody('A-Za-z')).toBeDefined();
  });
});

describe('alphabetFromAnchoredPattern', () => {
  it('accepts ^[class]+(?![\\s\\S]) / * / {n}', () => {
    expect(alphabetFromAnchoredPattern(String.raw`^[a-z0-9.-]+(?![\s\S])`)).toBe(
      expandCharClassBody('a-z0-9.-'),
    );
    expect(alphabetFromAnchoredPattern(String.raw`^[0-9]*(?![\s\S])`)).toBe(SQL_SAFE_ALPHABET);
    expect(alphabetFromAnchoredPattern(String.raw`^[A-Z]{1,8}(?![\s\S])`)).toBe(
      expandCharClassBody('A-Z'),
    );
  });

  it('refuses $, unanchored, alternation, and bare dots', () => {
    expect(alphabetFromAnchoredPattern('^[a-z0-9.-]+$')).toBeUndefined();
    expect(alphabetFromAnchoredPattern('[a-z]+')).toBeUndefined();
    expect(alphabetFromAnchoredPattern(String.raw`^[a-z]+|[0-9]+(?![\s\S])`)).toBeUndefined();
    expect(alphabetFromAnchoredPattern(String.raw`^.*(?![\s\S])`)).toBeUndefined();
  });
});

describe('alphabetSupportsSink', () => {
  it('command-injection accepts the hostname alphabet', () => {
    const host = expandCharClassBody('a-z0-9.-')!;
    expect(alphabetSubsetOf(host, COMMAND_SAFE_ALPHABET)).toBe(true);
    expect(sinkKindsForAlphabet(host)).toEqual(['command-injection']);
    expect(alphabetSupportsSink(host, 'command-injection')).toBe(true);
    expect(alphabetSupportsSink(host, 'sql-injection')).toBe(false);
    expect(alphabetSupportsSink(host, 'code-injection')).toBe(false);
  });

  it('shell metacharacters are not command-safe', () => {
    const shell = expandCharClassBody('a-z ;&|')!;
    expect(alphabetSupportsSink(shell, 'command-injection')).toBe(false);
  });

  it('digits-only barriers sql-injection and command-injection', () => {
    expect(sinkKindsForAlphabet(SQL_SAFE_ALPHABET)).toEqual(['command-injection', 'sql-injection']);
  });
});

describe('barrierRegexFlagsOk', () => {
  it('allows empty and i only', () => {
    expect(barrierRegexFlagsOk('')).toBe(true);
    expect(barrierRegexFlagsOk('i')).toBe(true);
    expect(barrierRegexFlagsOk('g')).toBe(false);
    expect(barrierRegexFlagsOk('im')).toBe(false);
  });
});
