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
import { interpretSwiftTypeBinding } from '../../../src/core/ingestion/languages/swift/interpret.js';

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

describe('interpretSwiftTypeBinding', () => {
  const cap = (name: string, text: string) => ({
    name,
    text,
    range: { startLine: 1, startCol: 0, endLine: 1, endCol: text.length },
  });

  it.each([
    ['[User]', '[User]'],
    ['[User]?', '[User]'],
    ['[User]!', '[User]'],
    ['[[User]]', '[[User]]'],
    ['[Models.User]', '[Models.User]'],
    ['Array<User>', 'Array<User>'],
    ['Optional<[User]>', '[User]'],
    ['Optional<User>', 'User'],
    ['Foundation.URL', 'URL'],
    ['User?', 'User'],
  ])('preserves array sugar on parameter binding %s -> %s', (written, expected) => {
    const parsed = interpretSwiftTypeBinding({
      '@type-binding.name': cap('@type-binding.name', 'l'),
      '@type-binding.type': cap('@type-binding.type', written),
      '@type-binding.parameter': cap('@type-binding.parameter', 'l'),
    });
    expect(parsed).toEqual({
      boundName: 'l',
      rawTypeName: expected,
      source: 'parameter-annotation',
    });
  });

  it('unwraps shadowed parameter array sugar until #4483 displacement lands', () => {
    const parsed = interpretSwiftTypeBinding({
      '@type-binding.name': cap('@type-binding.name', 'l'),
      '@type-binding.type': cap('@type-binding.type', '[User]'),
      '@type-binding.parameter': cap('@type-binding.parameter', 'l'),
      '@type-binding.shadowed': cap('@type-binding.shadowed', 'l'),
    });
    expect(parsed).toEqual({
      boundName: 'l',
      rawTypeName: 'User',
      source: 'parameter-annotation',
    });
  });
});
