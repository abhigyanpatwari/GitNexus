import { describe, expect, it } from 'vitest';
import { missingCypherParameters } from '../../src/mcp/local/cypher-parameters.js';

describe('missingCypherParameters', () => {
  it.each([
    ['a misspelled name', 'MATCH (n) WHERE n.name = $nmae RETURN n', { name: 'x' }, ['nmae']],
    ['no params at all', 'MATCH (n) WHERE n.id = $id AND n.k = $k RETURN n', {}, ['id', 'k']],
    ['a name used twice', 'RETURN $a + $a', {}, ['a']],
    ['every name supplied', 'RETURN $a, $b_2', { a: 1, b_2: 2 }, []],
    ['no parameters', 'MATCH (n) RETURN n', {}, []],
  ] as const)('%s', (_label, statement, params, missing) => {
    expect(missingCypherParameters(statement, params)).toEqual(missing);
  });

  it.each([
    ['a single-quoted string', "RETURN '$notaparam' AS s"],
    ['a double-quoted string', 'RETURN "$notaparam" AS s'],
    ['an escaped quote inside a string', "RETURN 'it\\'s $notaparam' AS s"],
    ['a quoted name', 'RETURN 1 AS `$notaparam`'],
    ['a doubled backtick inside a quoted name', 'RETURN 1 AS `a``$notaparam`'],
    ['a line comment', 'RETURN 1 // $notaparam\n'],
    ['a block comment', 'RETURN /* $notaparam */ 1'],
  ])('a $ inside %s is not a reference', (_label, statement) => {
    expect(missingCypherParameters(statement, {})).toEqual([]);
  });

  // As in the engine, a line comment ends only at \n (or \r\n): a bare \r does
  // not end it, and the engine rejects such a statement as a Parser exception.
  it('reads a line comment up to the next line feed', () => {
    expect(missingCypherParameters('// c\r\nRETURN $a', {})).toEqual(['a']);
    expect(missingCypherParameters('// c\rRETURN $a', {})).toEqual([]);
  });

  it('finds a reference after a literal that contains a dollar sign', () => {
    expect(missingCypherParameters("RETURN '$s', $real", {})).toEqual(['real']);
  });

  it.each([
    ['an unterminated string', "RETURN '$a"],
    ['an unterminated block comment', 'RETURN 1 /* $a'],
  ])('reports nothing for a statement with %s', (_label, statement) => {
    expect(missingCypherParameters(statement, {})).toEqual([]);
  });

  // The engine takes a decimal integer as a name: `$1` is the parameter `1`.
  it.each([
    ['a numbered parameter', 'RETURN $1, $a', {}, ['1', 'a']],
    ['a numbered parameter supplied', 'RETURN $1, $a', { 1: 'x' }, ['a']],
    ['zero', 'RETURN $0', {}, ['0']],
    ['a lone dollar sign', 'RETURN $ + $a', {}, ['a']],
  ] as const)('a statement with %s', (_label, statement, params, missing) => {
    expect(missingCypherParameters(statement, params)).toEqual(missing);
  });

  // The engine keys a quoted parameter by its spelling with the backticks.
  it.each([
    ['no params', 'RETURN $`my param`', {}, ['`my param`']],
    ['the name without its backticks', 'RETURN $`my param`', { 'my param': 1 }, ['`my param`']],
    ['the spelling with its backticks', 'RETURN $`my param`', { '`my param`': 1 }, []],
    ['a doubled backtick in the spelling', 'RETURN $`a``b`', { '`a``b`': 1 }, []],
    ['a plain name after a quoted one', 'RETURN $`a b`, $c', {}, ['`a b`', 'c']],
  ] as const)('a quoted parameter with %s', (_label, statement, params, missing) => {
    expect(missingCypherParameters(statement, params)).toEqual(missing);
  });

  it('reports nothing for an unterminated quoted parameter', () => {
    expect(missingCypherParameters('RETURN $`a, $b', {})).toEqual([]);
  });

  // A plain name is a Cypher identifier, as the engine reads it.
  it.each([
    ['a Latin letter with an accent', 'RETURN $nomé', {}, ['nomé']],
    ['Greek letters', 'RETURN $\u03b1\u03b2', {}, ['\u03b1\u03b2']],
    ['a CJK letter outside the BMP', 'RETURN $\u{20000}', {}, ['\u{20000}']],
    ['a leading connector', 'RETURN $\u203fa', {}, ['\u203fa']],
    ['a combining mark after a letter', 'RETURN $e\u0301', {}, ['e\u0301']],
    ['a non-ASCII digit after a letter', 'RETURN $a\u0661', {}, ['a\u0661']],
    ['a currency sign after a letter', 'RETURN $a\u20ac, $a$b', {}, ['a\u20ac', 'a$b']],
    ['a supplied non-ASCII name', 'RETURN $nomé', { nomé: 1 }, []],
    ['a composed name for a decomposed one', 'RETURN $e\u0301', { '\u00e9': 1 }, ['e\u0301']],
  ] as const)('a plain name with %s', (_label, statement, params, missing) => {
    expect(missingCypherParameters(statement, params)).toEqual(missing);
  });

  it.each([
    ['a non-ASCII digit', 'RETURN $\u0661a'],
    ['a combining mark', 'RETURN $\u0301e'],
    ['a currency sign', 'RETURN $\u20aca'],
  ])('reports nothing for a name that starts with %s', (_label, statement) => {
    expect(missingCypherParameters(statement, {})).toEqual([]);
  });

  it('does not take inherited properties as supplied parameters', () => {
    expect(missingCypherParameters('RETURN $toString', {})).toEqual(['toString']);
  });
});
