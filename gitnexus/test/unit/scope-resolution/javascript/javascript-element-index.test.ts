/**
 * JavaScript indexed elements (JAVASCRIPT-01), in-process so the capture code
 * that otherwise runs in parse workers counts toward coverage.
 *
 * `elementTypeOf` answers only the index route, and only for an array spelling.
 * A subscript proves it selects one element only through a numeric-literal key;
 * every other subscript still mints its chain, marked untypeable (`|~`), so the
 * call stays a recorded unresolved receiver instead of vanishing.
 */
import { describe, it, expect } from 'vitest';
import { emitJsScopeCaptures } from '../../../../src/core/ingestion/languages/javascript/captures.js';
import { SCOPE_RESOLVERS } from '../../../../src/core/ingestion/scope-resolution/pipeline/registry.js';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';

const elementTypeOf = SCOPE_RESOLVERS.get(SupportedLanguages.JavaScript)?.elementTypeOf;

describe('JavaScript elementTypeOf', () => {
  it.each([
    ['User[]', 'User'],
    ['Array<User>', 'User'],
    ['ReadonlyArray<User>', 'User'],
    ['Array< User >', 'User'],
    ['User[][]', 'User[]'],
    ['[]', undefined],
    ['Map<string, User>', undefined],
    ['Promise<User>', undefined],
    ['User', undefined],
  ])('index route on %s reads %s', (type, element) => {
    expect(elementTypeOf?.(type, { kind: 'index' })).toBe(element);
  });

  it('declines the non-index routes', () => {
    expect(elementTypeOf?.('User[]', { kind: 'await' })).toBeUndefined();
    expect(elementTypeOf?.('User[]', { kind: 'accessor', name: 'length' })).toBeUndefined();
  });
});

describe('JavaScript subscript receiver chains', () => {
  const chainOf = (statement: string): string | undefined =>
    emitJsScopeCaptures(`function f(repos, k) {\n  ${statement}\n}\n`, 'chain.js').find(
      (capture) => capture['@reference.name']?.text === 'save',
    )?.['@reference.receiver-chain']?.text;

  it.each([
    ['repos[0].save();', '2|repos|i'],
    ['repos[0x1].save();', '2|repos|i'],
    ["repos['extra'].save();", '2|repos|i|~'],
    ['repos[k].save();', '2|repos|i|~'],
    ['repos[k + 1].save();', '2|repos|i|~'],
  ])('%s mints %s', (statement, chain) => {
    expect(chainOf(statement)).toBe(chain);
  });
});
