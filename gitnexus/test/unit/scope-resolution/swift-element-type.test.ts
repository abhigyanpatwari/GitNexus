/**
 * Swift's `elementTypeOf` answers only the index route, and only for an array
 * spelling: a subscript on `[User]`, `Array<User>` or `Swift.Array<User>` (each
 * also optional: `?` / `!`) reads `User`. A dictionary is keyed and every other
 * generic (`Set`, `ContiguousArray`, ...) is not an array, so they decline, as
 * does every other route — the receiver fold then records the call as an
 * unresolved receiver instead of typing it.
 */
import { describe, it, expect } from 'vitest';
import { extractParsedFile } from '../../../src/core/ingestion/scope-extractor-bridge.js';
import { isLanguageAvailable } from '../../../src/core/tree-sitter/parser-loader.js';
import { SCOPE_RESOLVERS } from '../../../src/core/ingestion/scope-resolution/pipeline/registry.js';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';
import { interpretSwiftTypeBinding } from '../../../src/core/ingestion/languages/swift/interpret.js';
import { swiftArraySpelling } from '../../../src/core/ingestion/languages/swift/array-spelling.js';

const elementTypeOf = SCOPE_RESOLVERS.get(SupportedLanguages.Swift)?.elementTypeOf;

describe('Swift elementTypeOf', () => {
  it.each([
    ['[User]!', true, false],
    ['Array<User>!', true, false],
    ['[User]?', true, true],
    ['Optional<[User]>', true, true],
    ['[User]', false, false],
  ] as const)(
    'distinguishes optionality and explicit unwrapping of %s',
    (type, optional, requiresUnwrap) => {
      expect(swiftArraySpelling(type)).toMatchObject({ optional, requiresUnwrap });
    },
  );

  it.each([
    ['[User]', 'User'],
    ['[User]?', 'User'],
    ['[User]!', 'User'],
    ['[[User]]', '[User]'],
    ['[String: User]', undefined],
    ['[Int: User]', undefined],
    ['[String: [User]]', undefined],
    ['[[String: User]]', '[String: User]'],
    ['[ [String: User] ]', '[String: User]'],
    ['[[String: User]]?', '[String: User]'],
    ['[[String: [User]]]', '[String: [User]]'],
    ['[(name: String, user: User)]', '(name: String, user: User)'],
    ['[(User) -> Void]', '(User) -> Void'],
    ['[User] -> [User]', undefined],
    ['Array<User>', 'User'],
    ['Array<User>?', 'User'],
    ['Optional<Array<User>>', 'User'],
    ['Swift.Optional<Swift.Array<User>>', 'User'],
    ['Optional<[User]>', 'User'],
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

  it('keeps the collection layer on a lexical pattern bound to a collection', () => {
    const parsed = interpretSwiftTypeBinding({
      '@type-binding.name': cap('@type-binding.name', 'l'),
      '@type-binding.type': cap('@type-binding.type', '[User]'),
      '@type-binding.pattern': cap('@type-binding.pattern', 'l'),
    });
    expect(parsed?.rawTypeName).toBe('[User]');
  });

  it.each(['[User]', 'Array<User>', '[[User]]'])('keeps the declared return type %s', (type) => {
    const result = interpretSwiftTypeBinding({
      '@type-binding.name': cap('@type-binding.name', 'users'),
      '@type-binding.type': cap('@type-binding.type', type),
      '@type-binding.return': cap('@type-binding.return', 'users'),
    });
    expect(result).toMatchObject({ source: 'return-annotation', rawTypeName: type });
  });
});

describe.skipIf(!isLanguageAvailable(SupportedLanguages.Swift))('Swift array name lookup', () => {
  it.each([
    ['struct Item {}', 'Array<Item>'],
    ['struct Item {}\n#mk()', '?'],
    ['struct Item {}\nstruct Array<T> {}', 'Array'],
    ['struct Item {}\ntypealias Array<T> = [Int]', '?'],
    ['struct Item {}\n#if false\nstruct Array<T> {}\n#endif', 'Array<Item>'],
    [
      'struct Item {}\n#if false /* outer /* nested */ */\nstruct Array<T> {}\n#endif',
      'Array<Item>',
    ],
    ['struct Item {}\n#if false /* comment */ || true\nstruct Array<T> {}\n#endif', '?'],
    ['struct Item {}\n#if true /* active */\n#else\nstruct Array<T> {}\n#endif', 'Array<Item>'],
    // `#elseif false` never compiles, whatever an earlier condition says (swiftc 6.4).
    ['struct Item {}\n#if DEBUG\n#elseif false\nstruct Array<T> {}\n#endif', 'Array<Item>'],
    ['struct Item {}\n#if DEBUG\nstruct Array<T> {}\n#elseif false\n#endif', '?'],
    ['struct Item {}\nfunc other() { struct Array<T> {} }', 'Array<Item>'],
  ])('%s gives the parameter spelling %s', (declarations, expected) => {
    const source = declarations + '\nfunc use(_ xs: Array<Item>) { _ = xs }';
    const file = 'Example.swift';
    const resolver = SCOPE_RESOLVERS.get(SupportedLanguages.Swift)!;
    const provider = resolver.languageProvider;
    const parsed = extractParsedFile(provider, source, file, () => {});
    expect(parsed).toBeDefined();
    const files = [{ ...parsed!, captureSideChannel: provider.collectCaptureSideChannel?.(file) }];
    resolver.populateWorkspaceReferences!(files, { fileContents: new Map([[file, source]]) });
    const xs = files[0]!.scopes
      .flatMap((scope) => [...scope.typeBindings])
      .find(([name]) => name === 'xs');
    expect(xs?.[1].declaredSpelling).toBe(expected);
  });
});

describe.skipIf(!isLanguageAvailable(SupportedLanguages.Swift))(
  'Swift array package access',
  () => {
    it.each([
      { manifests: ['Package.swift'], expected: 'Array' },
      { manifests: ['Package.swift', 'Dependency/Package.swift'], expected: 'Array<Item>' },
      {
        manifests: ['Package.swift', 'Dependency/Package@swift-6.4.swift'],
        expected: 'Array<Item>',
      },
      {
        manifests: ['Package@swift-6.4.swift', 'Dependency/Package@swift-6.4.swift'],
        expected: 'Array<Item>',
      },
      { manifests: [], expected: '?' },
    ])('qualifies the imported Array with manifests $manifests (%#)', ({ manifests, expected }) => {
      const resolver = SCOPE_RESOLVERS.get(SupportedLanguages.Swift)!;
      const provider = resolver.languageProvider;
      const fileContents = new Map([
        ['Dependency/Sources/Coll/Models.swift', 'package struct Array<T> {}'],
        [
          'Sources/App/main.swift',
          'import Coll\nstruct Item {}\nfunc use(_ xs: Array<Item>) { _ = xs }',
        ],
      ]);
      const files = [...fileContents].map(([filePath, source]) => ({
        ...extractParsedFile(provider, source, filePath)!,
        captureSideChannel: provider.collectCaptureSideChannel?.(filePath),
      }));
      for (const manifest of manifests) fileContents.set(manifest, '// swift-tools-version: 5.9');
      const targets = new Map([
        ['Coll', 'Dependency/Sources/Coll'],
        ['App', 'Sources/App'],
      ]);
      resolver.populateWorkspaceReferences!(files, { fileContents, resolutionConfig: { targets } });
      const xs = files[1]!.scopes
        .flatMap((scope) => [...scope.typeBindings])
        .find(([name]) => name === 'xs');
      expect(xs?.[1].declaredSpelling).toBe(expected);
    });
  },
);
