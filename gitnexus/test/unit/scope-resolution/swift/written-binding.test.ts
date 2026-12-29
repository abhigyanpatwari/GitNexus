import { assert, describe, expect, it } from 'vitest';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';
import { isLanguageAvailable } from '../../../../src/core/tree-sitter/parser-loader.js';
import { getProvider } from '../../../../src/core/ingestion/languages/index.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { decodeReceiverChain } from '../../../../src/core/ingestion/utils/receiver-chain-codec.js';
import {
  qualifySwiftArrayBindings,
  swiftArrayDeclarations,
} from '../../../../src/core/ingestion/languages/swift/array-identity.js';
import {
  normalizeSwiftTypeName,
  swiftElementType,
  swiftIndexedTypeName,
} from '../../../../src/core/ingestion/languages/swift/interpret.js';
import {
  getSwiftParser,
  getSwiftScopeQuery,
} from '../../../../src/core/ingestion/languages/swift/query.js';
import { swiftOptionalIndexAllowed } from '../../../../src/core/ingestion/languages/swift/optional-index.js';
import { mentionsSwiftTypeParameter } from '../../../../src/core/ingestion/languages/swift/array-spelling.js';
import { swiftInitializerType } from '../../../../src/core/ingestion/languages/swift/binding-initializer.js';

function initializer(source: string, declaration: string): string | undefined {
  const root = getSwiftParser().parse(source).rootNode;
  const variable = root
    .descendantsOfType('property_declaration')
    .find((node) => node.childForFieldName('name')?.text === declaration);
  expect(variable).toBeDefined();
  return swiftInitializerType(variable!.childForFieldName('value'))?.text;
}

it('keeps a combining mark inside a generic parameter name', () => {
  const name = 'e\u0301';
  expect(mentionsSwiftTypeParameter(`[${name}.Element]`, new Set([name]))).toBe(true);
  expect(mentionsSwiftTypeParameter(`[${name}]`, new Set(['e']))).toBe(false);
});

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
      'func f(Maker: () -> Other) { let value = [Maker()] }',
      'func f() { func Maker() -> Other { Other() }; let value = [Maker()] }',
      'struct C { var Maker: () -> Other; func f() { let value = [Maker()] } }',
      'struct C { func Maker(_ x: Int = 1) -> Other { Other() }; func f() { let value = [Maker()] } }',
      'struct C { func Maker() -> Other { Other() }; func Maker() -> Next { Next() }; func f() { let value = [Maker()] } }',
      'func f() { let value = [Maker(), Other()] }',
      'func f() { let value = [Maker(1)] }',
    ])('requires a consistent, unshadowed constructor for a literal in %s', (source) => {
      expect(initializer(source, 'value')).toBeUndefined();
    });

    it('reads the nested element passed to a forEach closure on an array literal', () => {
      expect(initializer('func f() { [[Item()]].forEach { xs in let value = xs } }', 'value')).toBe(
        '[Item]',
      );
    });

    it('only considers a leading dot for repeated element recovery', () => {
      const root = getSwiftParser().parse(
        'func f() { handler!(); handler?(); handler(); _ = !check(); _ = -number(); xs[0]!!.save() }',
      ).rootNode;
      expect(root.hasError).toBe(false);
      const repeated = getSwiftScopeQuery()
        .matches(root)
        .flatMap((m) =>
          m.captures.filter((c) => c.name === 'reference.repeated-element').map((c) => c.node.text),
        );
      expect(repeated).toEqual(['.save()']);
    });

    it.each([
      ['Array<Item>??', 'Array'],
      ['(Grid<Item>)', 'Grid'],
      ['((Grid<Item>))?', 'Grid'],
      ['(Module.Grid<(Int, String)>)', 'Module.Grid'],
      ['(Grid<Item>, Grid<Other>)', undefined],
      ['(Grid<Item>) -> (Grid<Other>)', undefined],
      ['((Swift.Array<Item>))', undefined],
      ['((Array<Item>))', 'Array'],
      ['Optional<Optional<Array<Item>>>', 'Array'],
      ['Swift.Optional<Swift.Optional<Array<Item>>>', 'Array'],
      ['Coll.Array<Item>??', 'Coll.Array'],
      ['Swift.Array<Item>??', undefined],
      ['[Item]??', undefined],
    ] as const)('identifies the indexed declaration inside %s', (spelling, expected) => {
      expect(swiftIndexedTypeName(spelling)).toBe(expected);
    });

    it.each([
      'func f(make: () -> [Other]) { make()[0].save() }',
      'func f() { func make() -> [Other] { [] }; make()[0].save() }',
      'func make(_ x: Int = 0) -> [Other] { [] }; func f() { make()[0].save() }',
      'struct Host { func make() -> [Other] { [] }; func f() { make()[0].save() } }',
      'func f() { make(1)[0].save() }',
    ])('does not assume a file function result for %s', (body) => {
      const source = `func make() -> Swift.Array<Item> { [] }\n${body}`;
      const file = extractParsedFile(getProvider(SupportedLanguages.Swift), source, 'main.swift');
      const save = file.referenceSites.find((site) => site.name === 'save');
      assert.isDefined(save);
      expect(save.receiverChain).toBeUndefined();
    });

    it('records each one-index overload at its own line and access level', () => {
      const root = getSwiftParser().parse(`public extension Array {
  private subscript(_ i: Int) -> Int { 0 }
  subscript(_ i: Int, by step: Int) -> Int { 0 }
  internal subscript(_ i: Int, by step: Int /* step */ = 1) -> Int { 0 }
  subscript(label i: Int) -> Int { 0 }
  subscript(i: Int, extra: Int...) -> Int { 0 }
}`).rootNode;
      expect(root.hasError).toBe(false);
      expect(swiftArrayDeclarations(root).map(({ access, line }) => [access, line])).toEqual([
        ['private', 2],
        ['internal', 4],
        ['public', 6],
      ]);
    });

    it.each([
      ['[Int]?', 'items?[0]', true],
      ['[Int]!', 'items[0]', true],
      ['[Int]!', 'items?[0]', true],
      ['[Int]!', 'items![0]', true],
      ['[Int]!', '(items!)![0]', false],
      ['[Int?]!', 'items[0]', false],
      ['Array<Int>?', 'items![0]', true],
      ['Optional<[Int]>', 'items?[0]', true],
      ['Swift.Optional<Array<Int>>', 'items?[0]', true],
      ['[Int]?', 'items[0]', false],
      ['[Int]??', 'items?[0]', false],
      ['[Int]??', 'items![0]', false],
      ['[Int]??', '(items!)![0]', true],
      ['[Int]???', '(items!)![0]', false],
      ['[Int]?', '(items!)![0]', false],
      ['Optional<Optional<[Int]>>', 'items?[0]', false],
      ['[() -> Item?]', 'items[0]', true],
      ['[(Int) async throws -> Item?]', 'items[0]', true],
      ['[() -> () -> Item?]', 'items[0]', true],
      ['[(() -> Item?)?]', 'items[0]', false],
      ['[Optional<() -> Item?>]', 'items[0]', false],
      ['[() -> Item?]?', 'items[0]', false],
      ['[() -> Item?]?', 'items?[0]', true],
      ['[Int: Other]', 'items[0]', false],
      ['[Int: Other]?', 'items?[0]', false],
      ['[[Int: Other]]', 'items[0]', true],
      ['[(id: Int, name: String)]', 'items[0]', true],
    ] as const)('checks the optional container %s at %s', (type, access, allowed) => {
      const source = `func read(_ items: ${type}) { _ = ${access} }`;
      const root = getSwiftParser().parse(source).rootNode;
      const [subscript] = root.descendantsOfType('call_expression');
      expect(subscript?.text).toBe(access);
      expect(swiftOptionalIndexAllowed(subscript)).toBe(allowed);
    });

    it.each([
      ['[Item]??', 'xs!![0].marker()', true],
      ['[Item]??', 'xs??[0].marker()', true],
      ['[Item]??', 'xs??[0].marker() ?? "empty"', true],
      ['[Item]??', 'xs ?? [0].marker() ?? nil', false],
      ['Array<Item>??', 'xs!?[0].marker()', true],
      ['Optional<Optional<[Item]>>', 'xs!![0].marker()', true],
      ['[Item]??', 'xs ?? [0].marker()', false],
      ['[Item]??', 'xs!![0...1].marker()', false],
      ['[Item]??', 'xs!![0,1].marker()', false],
      ['[Item]??', 'xs!![offset].marker()', false],
      ['[Item]???', 'xs!![0].marker()', false],
      ['[Item]?', 'xs!![0].marker()', false],
      ['[Item?]??', 'xs!![0].marker()', false],
      ['[Item??]', 'xs[0]!!.marker()', true],
      ['[Item??]', 'xs[0]??.marker() ?? "empty"', true],
      ['[Item??]', 'xs[0]!?.marker()', true],
    ] as const)('recovers only a complete index on %s in %s', (type, access, valid) => {
      const source = `func f(label xs: ${type}) { ${access} }`;
      const file = extractParsedFile(getProvider(SupportedLanguages.Swift), source, 'main.swift');
      const marker = file?.referenceSites.find((site) => site.name === 'marker');
      expect(marker).toBeDefined();
      const chain = decodeReceiverChain(marker?.receiverChain);
      if (valid) {
        expect(chain).toMatchObject({
          baseReceiverName: 'xs',
          steps: [{ kind: 'index' }],
          truncated: false,
        });
      } else {
        expect(chain).toBeUndefined();
      }
    });

    it.each([
      ['let items: [Int: Other] = [:]', 'items[0]', false],
      ['let dict: [Int: Other] = [:]', 'dict[0]', false],
      ['let dict: Optional<[Int: Other]> = nil', 'dict?[0]', false],
      ['', 'self.lookup[0]', false],
      ['let items: [Other] = []', 'items[0]', true],
      ['let items: ([Other]) = []', 'items[0]', true],
      ['let items: ([Other], Int) = ([], 1)', 'items[0]', false],
      ['let local: ([Other])? = nil', 'local[0]', false],
      ['let local: ([Other]?) = nil', 'local[0]', false],
      ['let local: [Other]? = nil', 'local[0]', false],
      ['let local: [Other]? = nil', '(local)[0]', false],
      ['let local: [Other]? = nil', 'local?[0]', true],
      ['let local: [Other]? = nil', 'local![0]', true],
      ['', 'self.rows[0]', false],
      ['', 'rows[0]', false],
      ['', 'self.rows?[0]', true],
      ['', 'self.rows![0]', true],
      ['let rows: [Guest] = []', 'rows[0]', true],
      ['let rows: [Guest] = []', 'self.rows[0]', false],
      ['', 'other.rows[0]', true],
    ] as const)('checks the visible array for %s before %s', (declaration, access, allowed) => {
      const source = `struct Host {
        var rows: [Guest]?
        var lookup: [Int: Other]
        func read(_ items: [Guest], other: Other) {
          ${declaration}
          _ = ${access}
        }
      }`;
      const root = getSwiftParser().parse(source).rootNode;
      expect(root.hasError).toBe(false);
      const [subscript] = root.descendantsOfType('call_expression');
      expect(subscript.text).toBe(access);
      expect(swiftOptionalIndexAllowed(subscript)).toBe(allowed);
    });

    it('retains the inner Array after one index on a variadic array parameter', () => {
      const file = extractParsedFile(
        getProvider(SupportedLanguages.Swift),
        'func f(_ xs: Array<Item>...) { xs[0].marker() }',
        'main.swift',
      );
      const binding = file?.scopes
        .map((scope) => scope.typeBindings.get('xs'))
        .find((ref) => ref !== undefined);
      const parameter = binding?.declaredSpelling ?? binding?.rawName;
      expect(parameter).toBe('[Array<Item>]');
      const first = swiftElementType(parameter!, { kind: 'index' });
      expect(first).toBe('Array<Item>');
      expect(swiftElementType(first!, { kind: 'index' })).toBe('Item');
    });

    it('withholds array facts after a parse error even when names were recovered', () => {
      const source = 'struct Item {}\nfunc read() { _ = 1 + }\nstruct Valid {}';
      const file = 'Client/Incomplete.swift';
      expect(getSwiftParser().parse(source).rootNode.hasError).toBe(true);
      const provider = getProvider(SupportedLanguages.Swift);
      extractParsedFile(provider, source, file);
      const facts = provider.collectCaptureSideChannel?.(file);
      expect(facts).toHaveProperty('nameFacts.declares');
      expect(facts).not.toHaveProperty('nameFacts.unknown');
      expect(facts).not.toHaveProperty('arrayDeclarations');
    });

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

    it.each(['!', '?'])('marks one unwrap %s of two required layers incomplete', (suffix) => {
      const source = 'func f(_ xs: [Item??]) { xs[0]' + suffix + '.marker() }';
      const file = extractParsedFile(getProvider(SupportedLanguages.Swift), source, 'main.swift');
      const marker = file?.referenceSites.find((site) => site.name === 'marker');
      expect(decodeReceiverChain(marker?.receiverChain)?.truncated).toBe(true);
    });

    it.each([
      ['[Item??]', 'xs[0] ?? .marker()'],
      ['[Item??]', 'xs[0] ??.marker()'],
      ['[Item??]', 'xs[0]?? .marker()'],
      ['[Item??]', 'xs[0]!!!.marker()'],
      ['[Item?]', 'xs[0]!!.marker()'],
      ['[Item??]', 'xs[0...1]!!.marker()'],
      ['[Item??]', 'xs[0...]!!.marker()'],
      ['[Item??]', 'xs[...1]!!.marker()'],
      ['[Item??]', 'xs[0, 1]!!.marker()'],
      ['[Item?]', 'xs[i]!!.marker()'],
      ['[Item??]', 'xs[key: 0]!!.marker()'],
      ['[Item??]', 'xs(0)!!.marker()'],
      ['[Item??]?', 'xs[0]!!.marker()'],
      ['[Int: Item?]', 'xs[0]!!.marker()'],
    ])('declines a spurious optional step for %s at %s', (type, access) => {
      const source = `func f(_ xs: ${type}) { _ = ${access} }`;
      const file = extractParsedFile(getProvider(SupportedLanguages.Swift), source, 'main.swift');
      expect(
        file?.referenceSites.filter((site) => site.name === 'marker' && site.receiverChain),
      ).toEqual([]);
    });

    it.each([
      ['#if true', 'Array'],
      ['#if false\n#else', 'Array'],
      ['#if false\n#elseif true', 'Array'],
      ['#if false', 'Array<Item>'],
      ['#if FEATURE\n#elseif true', '?'],
      ['#if FEATURE\n#else', '?'],
      ['#if true\n#if FEATURE', '?'],
      ['#if FEATURE\n#if true', '?'],
    ])('qualifies Array under %s', (directives, expected) => {
      const file = 'Client/Use.swift';
      const ends = directives.includes('\n#if ') ? '#endif\n#endif' : '#endif';
      const source = `${directives}\nstruct Array<T> {}\n${ends}\nstruct Item {}\nfunc run(_ xs: Array<Item>) { _ = xs }`;
      const provider = getProvider(SupportedLanguages.Swift);
      const parsed = extractParsedFile(provider, source, file);
      assert.isDefined(parsed);
      const files = [{ ...parsed, captureSideChannel: provider.collectCaptureSideChannel?.(file) }];
      qualifySwiftArrayBindings(
        files,
        { targets: new Map([['Client', 'Client']]) },
        new Map([[file, source]]),
      );
      const binding = files[0].scopes
        .map((scope) => scope.typeBindings.get('xs'))
        .find((ref) => ref !== undefined);
      expect(binding?.declaredSpelling).toBe(expected);
    });

    it('distinguishes the standard library array result from a local Array', () => {
      const source = 'struct Array<T> {}\nstruct Item {}\nfunc make() -> Swift.Array<Item> { [] }';
      const file = extractParsedFile(getProvider(SupportedLanguages.Swift), source, 'main.swift');
      assert.isDefined(file);
      const result = file.scopes
        .map((scope) => scope.typeBindings.get('make'))
        .find((binding) => binding?.source === 'return-annotation');
      expect(result?.declaredSpelling ?? result?.rawName).toBe('Swift.Array<Item>');
    });

    it('follows a captured factory call to its declared result', () => {
      const source = `struct Item {}
struct Guest {}
func makeGuest() -> Guest { Guest() }
func factory(_ xs: [Item]) {
  let pick = { [xs = makeGuest()] in xs }
  _ = pick()
}`;
      const parsed = extractParsedFile(getProvider(SupportedLanguages.Swift), source, 'main.swift');
      assert.isDefined(parsed);
      const bindings = parsed.scopes.flatMap((scope) => scope.typeBindings.get('xs') ?? []);
      expect(bindings).toHaveLength(2);
      expect(bindings).toContainEqual(
        expect.objectContaining({ rawName: '[Item]', source: 'parameter-annotation' }),
      );
      expect(bindings).toContainEqual(
        expect.objectContaining({ rawName: 'Guest', source: 'return-annotation' }),
      );
    });

    it.each([
      ['() -> Item?', 'first', '(() -> Item?)?'],
      ['(Int) async throws -> Item?', 'last', '((Int) async throws -> Item?)?'],
      ['() -> () -> Item', 'last', '(() -> () -> Item)?'],
      ['(() -> Item)?', 'first', '(() -> Item)??'],
      ['[() -> Item]', 'last', '[() -> Item]?'],
    ])('adds an outer optional for %s at .%s', (element, property, expected) => {
      const source = `func f(_ xs: [${element}]) { let result = xs.${property} }`;
      expect(initializer(source, 'result')).toBe(expected);
    });

    it('unwraps the function value separately from the optional it returns', () => {
      const source =
        'func f(_ xs: [() -> Item?]) { if let callback = xs.first { let copy = callback } }';
      expect(initializer(source, 'copy')).toBe('(() -> Item?)');
    });

    it.each([
      ['extension Array { private', 'Array<Item>'],
      ['extension Array { fileprivate', '?'],
      ['private extension Array {', '?'],
    ])('restricts same-file access for %s subscript', (header, outside) => {
      const file = 'Client/Array.swift';
      const source = `struct Item {}
struct Guest {}
${header} subscript(_ i: UInt8) -> Guest { Guest() }
  func inside(_ a: Array<Item>) -> Guest { a[UInt8(0)] }
}
extension Array { func sibling(_ b: Array<Item>) -> Guest { b[UInt8(0)] } }
func free(_ c: Array<Item>) -> Item { c[0] }
struct Other { func unrelated(_ d: Array<Item>) -> Item { d[0] } }`;
      const provider = getProvider(SupportedLanguages.Swift);
      const parsed = extractParsedFile(provider, source, file);
      assert.isDefined(parsed);
      const files = [{ ...parsed, captureSideChannel: provider.collectCaptureSideChannel?.(file) }];
      qualifySwiftArrayBindings(
        files,
        { targets: new Map([['Client', 'Client']]) },
        new Map([[file, source]]),
      );
      for (const [name, expected] of [
        ['a', '?'],
        ['b', '?'],
        ['c', outside],
        ['d', outside],
      ]) {
        const binding = files[0].scopes
          .map((scope) => scope.typeBindings.get(name))
          .find((ref) => ref !== undefined);
        expect(binding?.declaredSpelling, name).toBe(expected);
      }
    });

    it('keeps both layers of a conditional cast to an optional array', () => {
      expect(initializer('func probe(_ value: Any) { let cast = value as? [Int]? }', 'cast')).toBe(
        '[Int]??',
      );
    });

    it.each([
      ['', 'String?'],
      ['let other: [[Bool]] = []', 'Bool?'],
      ['let other = makeGroups()', undefined],
    ])('types a loop from the visible collection after %s', (declaration, expected) => {
      const source = `func probe(_ xs: [[Int]], _ other: [[String]]) {
        ${declaration}
        for xs in other { let first = xs.first }
      }`;
      expect(initializer(source, 'first')).toBe(expected);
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
