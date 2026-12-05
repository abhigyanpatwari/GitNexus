/**
 * Swift's `elementTypeOf` answers only the index route, and only for an array
 * spelling: a subscript on `[User]`, `Array<User>` or `Swift.Array<User>` (each
 * also optional: `?` / `!`) reads `User`. A dictionary is keyed and every other
 * generic (`Set`, `ContiguousArray`, ...) is not an array, so they decline, as
 * does every other route — the receiver fold then records the call as an
 * unresolved receiver instead of typing it.
 */
import { describe, it, expect } from 'vitest';
import { SCOPE_RESOLVERS } from '../../../src/core/ingestion/scope-resolution/pipeline/registry.js';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';

const elementTypeOf = SCOPE_RESOLVERS.get(SupportedLanguages.Swift)?.elementTypeOf;

describe('Swift elementTypeOf', () => {
  it.each([
    ['[User]', 'User'],
    ['[User]?', 'User'],
    ['[User]!', 'User'],
    ['[[User]]', '[User]'],
    ['[String: User]', undefined],
    ['[Int: User]', undefined],
    ['Array<User>', 'User'],
    ['Array<User>?', 'User'],
    ['Swift.Array<User>', 'User'],
    ['Array<[User]>', '[User]'],
    ['Dictionary<Int, User>', undefined],
    ['Set<User>', undefined],
    ['ContiguousArray<User>', undefined],
    ['User', undefined],
  ])('index route on %s reads %s', (type, element) => {
    expect(elementTypeOf?.(type, { kind: 'index' })).toBe(element);
  });

  it('declines the non-index routes', () => {
    expect(elementTypeOf?.('[User]', { kind: 'await' })).toBeUndefined();
    expect(elementTypeOf?.('[User]', { kind: 'accessor', name: 'first' })).toBeUndefined();
  });
});
