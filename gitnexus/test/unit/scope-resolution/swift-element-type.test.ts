/**
 * Swift's `elementTypeOf` answers only the index route, and only for array
 * sugar: a subscript on `[User]` (also `[User]?` / `[User]!`) reads `User`.
 * A dictionary is keyed and a generic spelling is not parsed, so both decline,
 * as does every other route — the receiver fold then records the call as an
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
    ['Array<User>', undefined],
    ['User', undefined],
  ])('index route on %s reads %s', (type, element) => {
    expect(elementTypeOf?.(type, { kind: 'index' })).toBe(element);
  });

  it('declines the non-index routes', () => {
    expect(elementTypeOf?.('[User]', { kind: 'await' })).toBeUndefined();
    expect(elementTypeOf?.('[User]', { kind: 'accessor', name: 'first' })).toBeUndefined();
  });
});

// #4461: the index step first checks whether the program declares the type a
// spelling names. Sugar and `Swift.`-qualified names cannot be redeclared.
describe('Swift indexedTypeName', () => {
  const resolver = SCOPE_RESOLVERS.get(SupportedLanguages.Swift);

  it.each([
    ['Array<User>', 'Array'],
    ['Array<User>?', 'Array'],
    ['Array<User>!', 'Array'],
    ['Array', 'Array'],
    ['Grid<[User]>', 'Grid'],
    ['Dictionary<String, User>', 'Dictionary'],
    ['Coll.Array<User>', 'Coll.Array'],
    ['Swift.Array<User>', undefined],
    ['Swift.Array<User>?', undefined],
    ['[User]', undefined],
    ['[User]?', undefined],
    ['[User]!', undefined],
    ['[String: User]', undefined],
    ['[String: User]?', undefined],
    ['(User, Int)', undefined],
    // Swift identifiers may use Unicode letters.
    ['Größe<User>', 'Größe'],
    ['Größe<User>?', 'Größe'],
    ['Größe<User>!', 'Größe'],
    ['Zähler', 'Zähler'],
    ['Café.Größe<User>', 'Café.Größe'],
    ['Coll.Größe<[Zähler]>', 'Coll.Größe'],
    ['_Größe<User>', '_Größe'],
    ['Swift.Größe<User>', undefined],
    ['[Größe]', undefined],
    ['[String: Größe]', undefined],
    ['Größe.', undefined],
    ['1Array<User>', undefined],
  ])('%s names %s', (type, name) => {
    expect(resolver?.indexedTypeName?.(type)).toBe(name);
  });

  it('records subscripts under `subscript`', () => {
    expect(resolver?.subscriptMemberName).toBe('subscript');
  });
});
