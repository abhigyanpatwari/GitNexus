/**
 * #4461: the index step first checks whether the program declares the type a
 * spelling names. Names qualified by the standard library cannot be redeclared.
 */
import { describe, it, expect } from 'vitest';
import { SCOPE_RESOLVERS } from '../../../src/core/ingestion/scope-resolution/pipeline/registry.js';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';
import { kotlinIndexedTypeName } from '../../../src/core/ingestion/languages/kotlin/interpret.js';

describe('Kotlin indexedTypeName', () => {
  const resolver = SCOPE_RESOLVERS.get(SupportedLanguages.Kotlin);

  it.each([
    ['List<User>', 'List'],
    ['List<User>?', 'List'],
    ['List', 'List'],
    ['MutableList<User>', 'MutableList'],
    ['Array<User>', 'Array'],
    ['Map<String, User>', 'Map'],
    ['Grid<List<User>>', 'Grid'],
    ['pkg.List<User>', 'pkg.List'],
    ['Outer<pkg.Arg>.Inner<User>', 'Outer.Inner'],
    ['pkg.Outer<Map<lib.Key, List<lib.Value>>>.Inner', 'pkg.Outer.Inner'],
    ['`Outer.Part`<pkg.Arg>.`Inner.Part`<User>?', 'Outer.Part.Inner.Part'],
    ['pkg.Box<lib.Arg>.Nested<other.Input>.List<Item>', 'pkg.Box.Nested.List'],
    ['kotlin.collections.List<User>', undefined],
    ['kotlin.collections.List<User>?', undefined],
    ['kotlin.List<User>', undefined],
    ['kotlin.Array<User>', undefined],
    ['(User) -> Address', undefined],
    ['`List`<User>', 'List'],
    ['pkg.`List`<User>', 'pkg.List'],
    // A standalone user type may be named `kotlin`. Escaping a package
    // segment does not change which package qualifies a nested type.
    ['`kotlin`<User>', 'kotlin'],
    ['`kotlin`.collections.List<User>', undefined],
    ['`kotlin`.Array<User>', undefined],
    ['Map.Entry<String, User>', 'Map.Entry'],
  ])('%s names %s', (type, name) => {
    expect(kotlinIndexedTypeName(type)).toBe(name);
    expect(resolver?.indexedTypeName?.(type)).toBe(name);
  });

  it('records index operators under `get`', () => {
    expect(resolver?.subscriptMemberName).toBe('get');
  });
});
