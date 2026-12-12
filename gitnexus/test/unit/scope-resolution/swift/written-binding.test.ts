import { describe, expect, it } from 'vitest';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';
import { isLanguageAvailable } from '../../../../src/core/tree-sitter/parser-loader.js';
import { getProvider } from '../../../../src/core/ingestion/languages/index.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { qualifySwiftArrayBindings } from '../../../../src/core/ingestion/languages/swift/array-identity.js';
import { normalizeSwiftTypeName } from '../../../../src/core/ingestion/languages/swift/interpret.js';
import { getSwiftParser } from '../../../../src/core/ingestion/languages/swift/query.js';
import { swiftInitializerType } from '../../../../src/core/ingestion/languages/swift/binding-initializer.js';

function initializer(source: string, declaration: string): string | undefined {
  const root = getSwiftParser().parse(source).rootNode;
  const variable = root
    .descendantsOfType('property_declaration')
    .find((node) => node.childForFieldName('name')?.text === declaration);
  expect(variable).toBeDefined();
  return swiftInitializerType(variable!.childForFieldName('value'))?.text;
}

it('preserves the qualification of a function result inside an array', () => {
  const options = { preserveArraySugar: true };
  expect(normalizeSwiftTypeName('[(Input) -> Models.Result]', options)).toBe(
    '[(Input) -> Models.Result]',
  );
  expect(normalizeSwiftTypeName('Models.Result', options)).toBe('Result');
});

describe.skipIf(!isLanguageAvailable(SupportedLanguages.Swift))(
  'Swift written initializer types',
  () => {
    it.each([
      ['', 'Other'],
      ['import Other\n', 'Other'],
      ['', 'Client'],
    ])(
      'scopes incomplete annotation facts to the imported or owning module (%s, %s)',
      (imports, module) => {
        const file = 'Client/Use.swift';
        const other = module + '/Incomplete.swift';
        const source = imports + 'struct Item {}\nfunc run(_ xs: Array<Item>) { _ = xs }';
        const provider = getProvider(SupportedLanguages.Swift);
        const client = extractParsedFile(provider, source, file)!;
        const clientFacts = provider.collectCaptureSideChannel?.(file);
        expect(clientFacts).toHaveProperty('arrayDeclarations');
        const incomplete = extractParsedFile(provider, 'struct Foreign {}', other)!;
        const files = [
          { ...client, captureSideChannel: clientFacts },
          { ...incomplete, captureSideChannel: undefined },
        ];
        const config = {
          targets: new Map([
            ['Client', 'Client'],
            ['Other', 'Other'],
          ]),
        };
        qualifySwiftArrayBindings(
          files,
          config,
          new Map([
            [file, source],
            [other, 'struct Foreign {}'],
          ]),
        );
        const binding = files[0].scopes
          .map((scope) => scope.typeBindings.get('xs'))
          .find((ref) => ref !== undefined);
        expect(binding?.declaredSpelling).toBe(
          imports || module === 'Client' ? '?' : 'Array<Item>',
        );
      },
    );

    it.each([
      ['struct Other {}', 'Guest'],
      ['struct Optional<T> {}', 'Optional'],
      ['typealias Optional<T> = Box<T>', 'Optional'],
    ])('distinguishes a standard optional from a sibling declaration %s', (sibling, expected) => {
      const provider = getProvider(SupportedLanguages.Swift);
      const sources = new Map([
        ['Client/Use.swift', 'func run(_ x: Guest?) { let item: Optional<Guest> = x; _ = item }'],
        ['Client/Types.swift', 'struct Guest {}\nstruct Box<T> {}\n' + sibling],
      ]);
      const files = [...sources].map(([file, source]) => ({
        ...extractParsedFile(provider, source, file)!,
        captureSideChannel: provider.collectCaptureSideChannel?.(file),
      }));
      qualifySwiftArrayBindings(files, { targets: new Map([['Client', 'Client']]) }, sources);
      const binding = files[0].scopes.map((scope) => scope.typeBindings.get('item')).find(Boolean);
      expect(binding?.rawName).toBe(expected);
    });

    it('keeps both layers of a conditional cast to an optional array', () => {
      expect(initializer('func probe(_ value: Any) { let cast = value as? [Int]? }', 'cast')).toBe(
        '[Int]??',
      );
    });

    it('uses the tuple component of the local declaration that shadows an array parameter', () => {
      expect(
        initializer(
          'func probe(_ xs: [Int], _ pair: ([String], Int)) { do { let (xs, _) = pair; let first = xs.first } }',
          'first',
        ),
      ).toBe('String?');
    });

    it('stops at a tuple local even when its initializer has no known type', () => {
      expect(
        initializer(
          'func probe(_ xs: [Int]) { do { let (xs, _) = makePair(); let first = xs.first } }',
          'first',
        ),
      ).toBeUndefined();
    });

    it('reads the unwrapped array through a shorthand optional binding', () => {
      expect(
        initializer('func probe(_ xs: [Int]?) { if let xs { let first = xs.first } }', 'first'),
      ).toBe('Int?');
    });
  },
);
