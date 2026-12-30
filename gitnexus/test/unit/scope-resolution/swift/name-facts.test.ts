import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ParsedFile } from 'gitnexus-shared';
import { emitSwiftScopeCaptures } from '../../../../src/core/ingestion/languages/swift/captures.js';
import {
  aliasesInText,
  collectSwiftCaptureSideChannel,
  readSwiftNameFacts,
  recordSwiftNameFacts,
  SWIFT_NAME_FACTS_VERSION,
  SWIFT_PLAIN_MACROS,
  SWIFT_TOP_LEVEL_DECLARATIONS,
  SWIFT_TOP_LEVEL_PLAIN,
  SWIFT_TOP_LEVEL_UNKNOWN,
  type SwiftNameFacts,
} from '../../../../src/core/ingestion/languages/swift/name-facts.js';
import { swiftOnDemandImportTargets } from '../../../../src/core/ingestion/languages/swift/on-demand-imports.js';
import type { ScopeResolutionIndexes } from '../../../../src/core/ingestion/model/scope-resolution-indexes.js';
import type { SyntaxNode } from '../../../../src/core/ingestion/utils/ast-helpers.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { getProvider } from '../../../../src/core/ingestion/languages/index.js';
import { getSwiftParser } from '../../../../src/core/ingestion/languages/swift/query.js';
import { assertCloneable } from '../../../../src/core/ingestion/workers/clone-safety.js';
import { isLanguageAvailable } from '../../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';
import { compareCodeUnits } from '../../../../src/lib/utils.js';

const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);

it.skipIf(!swiftAvailable)('keeps generic roots for a file with only a free function', () => {
  const path = 'Mod/Function.swift';
  emitSwiftScopeCaptures('func process<Root>(_ value: Root) {}', path);
  const payload = collectSwiftCaptureSideChannel(path);
  expect(payload?.indexTypeParameters?.map(([, names]) => names)).toEqual([['Root']]);
});

function factsOf(source: string, filePath = 'Mod/File.swift'): SwiftNameFacts {
  emitSwiftScopeCaptures(source, filePath);
  const payload = collectSwiftCaptureSideChannel(filePath);
  const facts = readSwiftNameFacts({ captureSideChannel: payload } as ParsedFile);
  if (facts === undefined) throw new Error('no facts');
  return facts;
}
function declares(source: string): NonNullable<SwiftNameFacts['declares']> {
  const declared = factsOf(source).declares;
  if (declared === undefined) throw new Error('declarations unknown');
  return declared;
}
const list = (names: ReadonlySet<string>) => [...names].sort(compareCodeUnits);

/** Does an importer writing `use` keep the one file `target` of the module it
 *  imports? Decided by the production selection. */
let reachCase = 0;
function reaches(use: string, target: string): boolean {
  const n = reachCase++;
  const parsedOf = (filePath: string, source: string) => {
    emitSwiftScopeCaptures(source, filePath);
    return {
      filePath,
      moduleScope: `scope:${filePath}`,
      captureSideChannel: collectSwiftCaptureSideChannel(filePath),
    } as unknown as ParsedFile;
  };
  const targetFile = `Mod/Target${n}.swift`;
  const targetParsed = parsedOf(targetFile, target);
  const importer = parsedOf(`App/U${n}.swift`, `import Mod\n\n${use}`);
  const indexes = {
    imports: {
      statementsAt: () => [{ kind: 'namespace', targetFile }],
      groupTargets: () => undefined,
    },
  } as unknown as ScopeResolutionIndexes;
  const kept = swiftOnDemandImportTargets(importer, indexes, (file) =>
    file === targetFile ? targetParsed : undefined,
  );
  return kept?.has(targetFile) ?? false;
}

/** A parsed file of `source` (none: a file without facts). */
const parsedOf = (filePath: string, source: string | undefined): ParsedFile => {
  if (source !== undefined) emitSwiftScopeCaptures(source, filePath);
  return {
    filePath,
    moduleScope: `scope:${filePath}`,
    captureSideChannel: source === undefined ? undefined : collectSwiftCaptureSideChannel(filePath),
  } as unknown as ParsedFile;
};
/** The indexes of an importer whose one `import Mod` has `targets` as files. */
const indexesFor = (targets: readonly string[]) =>
  ({
    imports: {
      statementsAt: () => targets.map((file) => ({ kind: 'namespace', targetFile: file })),
      groupTargets: () => undefined,
    },
  }) as unknown as ScopeResolutionIndexes;

describe.skipIf(!swiftAvailable)('Swift declared names, by how another file reaches them', () => {
  it.each([
    ['struct', 'public struct Model {}', 'Model'],
    ['class', 'public final class Model {}', 'Model'],
    ['enum', 'public enum Model {}', 'Model'],
    ['actor', 'public actor Model {}', 'Model'],
    ['protocol', 'public protocol Model {}', 'Model'],
    ['typealias', 'public typealias Model = String', 'Model'],
    [
      'macro',
      '@freestanding(expression) public macro model(_ v: Int) -> Int = #externalMacro(module: "M", type: "S")',
      'model',
    ],
    [
      'precedence group',
      'precedencegroup ModelPrecedence { associativity: left }',
      'ModelPrecedence',
    ],
    ['function', 'public func model() {}', 'model'],
    ['let', 'public let model = 1', 'model'],
    ['var list', 'var model = 1, other = 2', 'model'],
    ['tuple pattern', 'public let (first, model) = (1, 2)', 'model'],
  ])('lists a top-level %s by its name', (_kind, source, name) => {
    expect(list(declares(source).top)).toContain(name);
  });

  it('lists custom operators, declared or defined anywhere', () => {
    expect(
      list(
        declares(
          'infix operator <+>: AdditionPrecedence\n' +
            'public func <+>(a: Int, b: Int) -> Int { a }\n' +
            'struct V { static func <*>(a: V, b: V) -> V { a } }\n' +
            'extension Int { static prefix func !!(a: Int) -> Int { a } }\n',
        ).ops,
      ),
    ).toEqual(['!!', '<*>', '<+>']);
  });

  it('lists extension members, statics included, not the extended type', () => {
    const facts = declares(
      'extension String {\n' +
        '    public var shout: String { self }\n' +
        '    public static let empty = ""\n' +
        '    public func trimmed() -> String { self }\n' +
        '    public struct Box {}\n' +
        '}\n',
    );
    expect(list(facts.ext)).toEqual(['Box', 'empty', 'shout', 'trimmed']);
    expect(list(facts.top)).toEqual([]);
    expect(list(facts.extTypes)).toEqual([]);
  });

  it.each([
    ['a conformance', 'extension Model: Equatable {}'],
    ['a conformance with members', 'extension Model: Codable {\n    func f() {}\n}'],
    ['an initializer', 'extension Model {\n    init(x: Int) {}\n}'],
    ['a subscript', 'extension Model {\n    subscript(i: Int) -> Int { 0 }\n}'],
    [
      'a standard-operator overload',
      'extension Model {\n    static func == (a: Model, b: Model) -> Bool { true }\n}',
    ],
    ['nothing', 'extension Model {}'],
    ['a qualified extended type', 'extension Outer.Model {\n    init(x: Int) {}\n}'],
  ])('lists the extended type of an extension with %s', (_what, source) => {
    expect(list(declares(source).extTypes)).toEqual(['Model']);
  });

  it('lists statics and enum cases of type bodies, nested types included, not instance members', () => {
    const facts = declares(
      'public struct Theme {\n' +
        '    public var id = 0\n' +
        '    public func render() {}\n' +
        '    public static let dark = Theme()\n' +
        '    static func make() -> Theme { Theme() }\n' +
        '    public enum Kind { case none, large }\n' +
        '}\n' +
        'class Box { class func make2() {}; final class var count: Int { 0 } }\n',
    );
    expect(list(facts.statics)).toEqual(['count', 'dark', 'large', 'make', 'make2', 'none']);
    expect(list(facts.top)).toEqual(['Box', 'Theme']);
    expect(list(facts.ext)).toEqual([]);
  });

  it('declares nothing for a file without declarations', () => {
    const facts = declares('// Only a comment.\nimport Foundation\n');
    expect(Object.values(facts).every((names) => names.size === 0)).toBe(true);
  });
});

describe.skipIf(!swiftAvailable)('Swift used names', () => {
  const USES = `import Foundation
import DTO
import struct Shared.Token

@Wrapped var setting: Setting
let banner = "hello \\(Greeting.text)"

func render(_ model: Model, list: [Item], array: Array<Element>) -> Output {
    let shared = Registry.shared
    let nested: Outer.Inner? = nil
    apply(.primary)
    switch model.state {
    case .ready: return Output()
    default: return Output()
    }
}
struct V {
    @Environment(\\.theme) var theme
}
let v = 1 <+> 2
`;
  const uses = () => factsOf(USES).uses!;

  it('records every identifier outside imports', () => {
    for (const name of ['Model', 'Item', 'Array', 'Element', 'Wrapped', 'Setting', 'Greeting'])
      expect(uses().ids).toContain(name);
    for (const name of ['Foundation', 'DTO', 'Shared', 'Token'])
      expect(uses().ids).not.toContain(name);
  });

  it('records names in member position as identifiers: after a dot, in a key path, inside a qualified type', () => {
    for (const name of ['shared', 'state', 'text', 'theme', 'Inner', 'primary', 'ready'])
      expect(uses().ids).toContain(name);
  });

  it('records implicit members separately', () => {
    expect(list(uses().implicit)).toEqual(['primary', 'ready']);
  });

  it('records operator tokens', () => {
    expect(list(uses().ops)).toEqual(expect.arrayContaining(['<+>', '=']));
  });

  it('records no uses for a file without imports', () => {
    expect(factsOf('let x: Model = Model()\n').uses).toBeUndefined();
  });

  it('records uses for a file that imports only SDK modules', () => {
    expect(factsOf('import Foundation\n\nlet x: Model = Model()\n').uses?.ids).toContain('Model');
  });
});

describe.skipIf(!swiftAvailable)('Swift name facts payload', () => {
  it('answers only for the file captured last', () => {
    emitSwiftScopeCaptures('struct A {}\n', 'Mod/A.swift');
    expect(collectSwiftCaptureSideChannel('Mod/B.swift')).toBeUndefined();
    expect(collectSwiftCaptureSideChannel('Mod/A.swift')).toBeDefined();
  });

  it('survives a structured clone and a JSON round trip', () => {
    emitSwiftScopeCaptures('import DTO\n\nstruct A { let m: Model }\n', 'Mod/A.swift');
    const payload = assertCloneable(collectSwiftCaptureSideChannel('Mod/A.swift'));
    const roundTrip = JSON.parse(JSON.stringify(structuredClone(payload)));
    const facts = readSwiftNameFacts({ captureSideChannel: roundTrip } as ParsedFile);
    expect(facts?.declares?.top.has('A')).toBe(true);
    expect(facts?.uses?.ids.has('Model')).toBe(true);
  });

  it('trusts no facts of another kind or version', () => {
    for (const captureSideChannel of [
      undefined,
      null,
      'swift',
      { kind: 'java', nameFacts: { version: SWIFT_NAME_FACTS_VERSION, declares: {} } },
      { kind: 'swift', nameFacts: { version: SWIFT_NAME_FACTS_VERSION - 1, declares: {} } },
      { kind: 'swift', nameFacts: { version: 6, declares: {} } },
    ])
      expect(readSwiftNameFacts({ captureSideChannel } as ParsedFile)).toBeUndefined();
  });

  it('trusts no facts of the current version with a malformed shape', () => {
    const version = SWIFT_NAME_FACTS_VERSION;
    // The control is read: each case below is rejected for its shape.
    expect(
      readSwiftNameFacts({
        captureSideChannel: { kind: 'swift', nameFacts: { version, declares: {} } },
      } as ParsedFile),
    ).toBeDefined();
    for (const nameFacts of [
      { version },
      { version, declares: { top: [1] } },
      { version, declares: { stdOps: [[]] } },
      { version, declares: { retypeOps: [1] } },
      { version, declares: { types: 'A' } },
      { version, declares: {}, aliases: [{ name: 'A' }] },
      { version, declares: {}, aliases: [{ name: 1, of: [] }] },
      { version, declares: {}, aliases: [{ name: 'A', owner: 2, of: ['B'] }] },
      { version, declares: {}, uses: { ids: ['a'], implicit: [3] } },
      { version, declares: {}, uses: { implicit: [] } },
      { version, declares: {}, uses: { ids: [], untypedOps: [[]] } },
    ])
      expect(
        readSwiftNameFacts({ captureSideChannel: { kind: 'swift', nameFacts } } as ParsedFile),
        JSON.stringify(nameFacts),
      ).toBeUndefined();
  });
});

describe.skipIf(!swiftAvailable)('Swift import X selection and resolved references', () => {
  it('keeps a target the importer reaches only through a resolved reference', () => {
    const parsedOf = (filePath: string, source: string) => {
      emitSwiftScopeCaptures(source, filePath);
      return {
        filePath,
        moduleScope: `scope:${filePath}`,
        captureSideChannel: collectSwiftCaptureSideChannel(filePath),
      } as unknown as ParsedFile;
    };
    const target = parsedOf('Mod/Resolved.swift', 'struct T { func run() {} }');
    const importer = parsedOf('App/R.swift', 'import Mod\n\nlet quiet = 1');
    const indexes = {
      imports: {
        statementsAt: () => [{ kind: 'namespace', targetFile: 'Mod/Resolved.swift' }],
        groupTargets: () => undefined,
      },
    } as unknown as ScopeResolutionIndexes;
    const select = (resolved: ReadonlySet<string>) =>
      swiftOnDemandImportTargets(
        importer,
        indexes,
        () => target,
        () => resolved,
      );
    expect(select(new Set())?.has('Mod/Resolved.swift')).toBe(false);
    expect(select(new Set(['Mod/Resolved.swift']))?.has('Mod/Resolved.swift')).toBe(true);
  });
});

describe.skipIf(!swiftAvailable)('Swift import X selection, one target at a time', () => {
  it.each([
    ['a top-level name it spells', 'public struct Model {}', 'let m: Model? = nil', true],
    [
      'an extension member it calls',
      'extension String { var shout: String { self } }',
      'let s = "a".shout',
      true,
    ],
    [
      'an extension member it writes bare, through an implicit self',
      'extension UIViewController { func showAlert() {} }',
      'final class Home: UIViewController { func load() { showAlert() } }',
      true,
    ],
    [
      'an extension member it never writes',
      'extension String { var shout: String { self } }',
      'let quiet = 1',
      false,
    ],
    [
      'a static it writes as an implicit member',
      'struct T { static let dark = T() }',
      'paint(.dark)',
      true,
    ],
    [
      'a static it reaches only through the type',
      'struct T { static let dark = T() }',
      'let d = Other.dark',
      false,
    ],
    [
      // `x` is a value nothing types: the files declaring a member `id` stay.
      'an instance member applied to a value nothing types',
      'struct T { var id = 0 }',
      'let i = x.id',
      true,
    ],
    [
      'an instance member applied to a value of a type it spells elsewhere',
      'struct T { var id = 0 }',
      'func f(_ x: Other) -> Int { x.id }',
      false,
    ],
    [
      'a custom operator it uses',
      'public func <+>(a: Int, b: Int) -> Int { a }',
      'let v = 1 <+> 2',
      true,
    ],
    [
      'the type of a conformance it spells',
      'extension Model: Equatable {}',
      'let m: Model? = nil',
      true,
    ],
    [
      'a top-level standard-operator overload on a type it spells',
      'public func == (a: Tok, b: Tok) -> Bool { true }',
      'func f(_ a: Tok, _ b: Tok) -> Bool { a == b }',
      true,
    ],
    [
      'a top-level standard-operator overload on types it never reaches',
      'public func == (a: Tok, b: Tok) -> Bool { true }',
      'func f(_ a: Int) -> Bool { a == 1 }',
      false,
    ],
    [
      'a standard-operator overload on a type it spells, unused token',
      'public func == (a: Tok, b: Tok) -> Bool { true }',
      'let t: Tok? = nil',
      false,
    ],
    [
      'an extension overload on the type of a literal it writes',
      'extension String {\n    public static func + (a: String, b: Int) -> String { a }\n}',
      'let s = ("a" + 1).count',
      true,
    ],
    [
      'a type-body overload on its own type',
      'public struct Vec {\n    public static func + (a: Vec, b: Vec) -> Vec { a }\n}',
      'func f(_ a: Vec) -> Vec { a + a }',
      true,
    ],
    ['nothing at all', '// nothing\n', 'let m: Model? = nil', false],
  ])('%s: %s', (_what, target, use, expected) => {
    expect(reaches(use, target)).toBe(expected);
  });
});

/**
 * Every form the facts model, one row each, on the side it belongs to. A form
 * missing from the facts would drop the edge to a file the importer uses, and
 * for several of them (enum cases, implicit statics, operators) no other edge
 * records the dependency.
 */
describe.skipIf(!swiftAvailable)('Swift name facts: forms that reach a declaration', () => {
  const importer = (source: string) => factsOf(`import Mod\n\n${source}`, 'App/U.swift').uses!;

  it.each([
    ['if case', 'if case .alpha(let v) = e { _ = v }', 'alpha'],
    ['guard case', 'guard case .beta = e else { return }', 'beta'],
    ['while case', 'while case .gamma = e {}', 'gamma'],
    ['for case', 'for case .delta in xs {}', 'delta'],
    ['case let', 'switch e { case let .eps(v): _ = v; default: break }', 'eps'],
    [
      'case with an optional pattern',
      'switch e { case .zeta(let w)?: _ = w; default: break }',
      'zeta',
    ],
    ['switch case', 'switch e { case .eta: break; default: break }', 'eta'],
    ['an argument', 'paint(.theta)', 'theta'],
    ['a backticked implicit member', 'paint(.`default`)', 'default'],
    // Keyword-named members: the node after the `.` is not an identifier.
    ['`.true` (a boolean literal)', 'paint(.true)', 'true'],
    ['`.false`', 'paint(.false)', 'false'],
    ['`.nil`', 'paint(.nil)', 'nil'],
    ['`.if`', 'paint(.if)', 'if'],
    ['`.switch`', 'paint(.switch)', 'switch'],
    ['`.self`', 'paint(.self)', 'self'],
    ['`.super`', 'paint(.super)', 'super'],
    ['`.async`', 'paint(.async)', 'async'],
    ['`.repeat(1)` (a value pack expansion)', 'paint(.repeat(1))', 'repeat'],
  ])('records an implicit member written in %s', (_form, statement, name) => {
    const uses = importer(`func f(_ e: E, _ xs: [E]) {\n    ${statement}\n}`);
    expect(uses.implicit).toContain(name);
  });

  it.each([
    ['a backticked enum case', 'enum K { case `default`, none }', 'statics', 'default'],
    ['a backticked static', 'struct K { static let `default` = K() }', 'statics', 'default'],
    ['a backticked function', 'func `guard`() {}', 'top', 'guard'],
    ['a backticked extension member', 'extension K { func `self`() {} }', 'ext', 'self'],
  ])('lists %s without its backticks', (_form, source, category, name) => {
    const declared = declares(source) as unknown as Record<string, ReadonlySet<string>>;
    expect(list(declared[category]!)).toContain(name);
  });

  it('records a backticked identifier without its backticks', () => {
    expect(importer('let v = `guard`()').ids).toContain('guard');
  });

  it.each([
    ['public func == (a: Tok, b: Tok) -> Bool { true }', [['==', 'Tok']]],
    [
      'public struct Vec {\n    public static func + (a: Vec, b: Vec) -> Vec { a }\n    static func < (a: Vec, b: [Int]) -> Bool { true }\n}',
      [
        ['+', 'Vec'],
        ['<', 'Int', 'Vec'],
      ],
    ],
    [
      'extension String {\n    public static func + (a: String, b: Int?) -> String { a }\n}',
      [['+', 'Int', 'String']],
    ],
    ['private func == (a: Tok, b: Tok) -> Bool { true }', undefined],
    // An extension of a wrapper on `Self` is an operand of the wrapper, and
    // so is a wrapper over generic types only.
    [
      'extension Array {\n    public static func - (lhs: Self, rhs: Self) -> Self { lhs }\n}',
      [['-', 'Array']],
    ],
    [
      'extension Dictionary {\n    public static func + (lhs: Self, rhs: Self) -> Self { lhs }\n}',
      [['+', 'Dictionary']],
    ],
    ['public func - <T>(lhs: [T], rhs: [T]) -> [T] { lhs }', [['-', 'Array']]],
    // A wrapper constrained to a concrete element is an operand of that
    // element, on either side of `==`; its own parameters stay generic.
    [
      'extension Optional where Wrapped == Model3 {\n    public static func == (l: Self, r: Self) -> Bool { true }\n}',
      [['==', 'Model3']],
    ],
    [
      'extension Optional where Model3 == Wrapped {\n    public static func == (l: Self, r: Self) -> Bool { true }\n}',
      [['==', 'Model3']],
    ],
    [
      'extension Dictionary where Key == String, Value == [Item] {\n    public static func - (l: Self, r: Self) -> Self { l }\n}',
      [['-', 'Item', 'String']],
    ],
    [
      'extension Dictionary where Value == [Key] {\n    public static func + (l: Self, r: Self) -> Self { l }\n}',
      [['+', 'Dictionary']],
    ],
    [
      // Wrappers count by their arguments, generic parameters not at all, and
      // a key path by its concrete root and value types, or as a key path
      // when both are generic.
      'public func == <Root, V: Equatable>(lhs: KeyPath<Root, V>, rhs: V?) -> Bool { true }\npublic func < (lhs: KeyPath<Model, Int>, rhs: Int) -> Bool { true }\npublic func + (a: [K: Item], b: Set<Item>?) -> Bool { true }',
      [
        ['+', 'Item', 'K'],
        ['<', 'Int', 'Model'],
        ['==', 'KeyPath'],
      ],
    ],
    // A type named like a wrapper but qualified by another type is nominal:
    // it counts by its qualifier. `Swift.Array` is the wrapper.
    [
      'public enum Foo {}\npublic func + (l: Foo.Array, r: Foo.Array) -> Bool { true }',
      [['+', 'Foo']],
    ],
    ['public func + (l: Swift.Array<Model>, r: Swift.Array<Model>) -> Int { 0 }', [['+', 'Model']]],
    [
      'extension Foo.Array {\n    public static func - (l: Self, r: Int) -> Self { l }\n}',
      [['-', 'Foo', 'Int']],
    ],
    [
      'extension Swift.Array {\n    public static func - (l: Self, r: Self) -> Self { l }\n}',
      [['-', 'Array']],
    ],
  ])('lists the standard-operator overloads of `%s` with their operand types', (source, ops) => {
    emitSwiftScopeCaptures(source, 'Mod/Ops.swift');
    expect(collectSwiftCaptureSideChannel('Mod/Ops.swift')?.nameFacts.declares?.stdOps).toEqual(
      ops,
    );
  });

  it.each([
    ['public final class Derived: Base {}', [['Derived', 'Base']]],
    ['open class G: Mod.Base<Int>, P {}', [['G', 'Base', 'P']]],
    [
      'public struct Celsius: ExpressibleByIntegerLiteral {}',
      [['Celsius', 'ExpressibleByIntegerLiteral']],
    ],
    [
      'public protocol Temp: ExpressibleByIntegerLiteral {}',
      [['Temp', 'ExpressibleByIntegerLiteral']],
    ],
    ['extension Celsius: Equatable {}', [['Celsius', 'Equatable']]],
    // An enum's raw type is no supertype.
    ['public enum Size: Int, Codable { case small }', [['Size', 'Codable']]],
    ['public struct Plain {}', undefined],
    ['public struct Outer {\n    public class Mine: Base {}\n}', [['Mine', 'Base']]],
  ])('lists the inherited names of `%s`', (source, supers) => {
    emitSwiftScopeCaptures(source, 'Mod/Types.swift');
    expect(collectSwiftCaptureSideChannel('Mod/Types.swift')?.nameFacts.declares?.supers).toEqual(
      supers,
    );
  });

  it.each([
    ['public final class Derived: Base {}', [['Derived', 'Base']]],
    ['open class G: Mod.Base<Int>, P {}', [['G', 'Base']]],
    ['public struct Celsius: ExpressibleByIntegerLiteral {}', undefined],
    ['public struct Outer {\n    public class Mine: Base {}\n}', [['Mine', 'Base']]],
  ])('lists the base of the classes in `%s`', (source, bases) => {
    emitSwiftScopeCaptures(source, 'Mod/Types.swift');
    expect(collectSwiftCaptureSideChannel('Mod/Types.swift')?.nameFacts.declares?.bases).toEqual(
      bases,
    );
  });

  it.each([
    ['extension P {\n    public func req() {}\n}', ['P']],
    ['extension Array where Element == Int {\n    public var total: Int { 0 }\n}', ['Array']],
    ['private extension P {\n    func hidden() {}\n}', undefined],
  ])('lists the extended types of `%s`', (source, extended) => {
    emitSwiftScopeCaptures(source, 'Mod/Ext.swift');
    expect(collectSwiftCaptureSideChannel('Mod/Ext.swift')?.nameFacts.declares?.extended).toEqual(
      extended,
    );
  });

  it.each([
    ['public func setup(_ c: Cfg) {}', [['setup', 'Cfg']]],
    ['public func pick<T>(_ x: T, _ y: Mode) {}', [['pick', 'Mode']]],
    [
      'public struct Foo {\n    public init(cfg: Cfg) {}\n    public func run(_ m: Mode) {}\n}',
      [
        ['Foo', 'Cfg'],
        ['run', 'Mode'],
      ],
    ],
    ['extension Foo {\n    public init(other: Other) {}\n}', [['Foo', 'Other']]],
  ])('lists the parameter types of `%s`', (source, params) => {
    emitSwiftScopeCaptures(source, 'Mod/Params.swift');
    expect(collectSwiftCaptureSideChannel('Mod/Params.swift')?.nameFacts.declares?.params).toEqual(
      params,
    );
  });

  it.each([
    [
      'public struct Factory3 {\n    public init() {}\n    public func make() -> Worker { Worker() }\n    public var count = 0\n}',
      [['Factory3.count'], ['Factory3.init'], ['Factory3.make', 'Worker']],
    ],
    [
      'extension Bag {\n    public var size: Size { Size() }\n    public init(n: Int) {}\n}',
      [['Bag.init'], ['Bag.size', 'Size']],
    ],
  ])('lists the members of `%s` with their declared types', (source, members) => {
    emitSwiftScopeCaptures(source, 'Mod/Members.swift');
    expect(
      collectSwiftCaptureSideChannel('Mod/Members.swift')?.nameFacts.declares?.members,
    ).toEqual(members);
  });

  const declaresOf = (source: string) => {
    emitSwiftScopeCaptures(source, 'Mod/Macros.swift');
    return collectSwiftCaptureSideChannel('Mod/Macros.swift')?.nameFacts.declares;
  };
  it('lists what a macro may introduce, and the attributes applied at the top level', () => {
    const facts = declaresOf(
      '@attached(peer, names: prefixed(make), named(shared), overloaded, arbitrary)\npublic macro M() = #externalMacro(module: "P", type: "T")\n\n@M\npublic struct Thing {}\n@Wrap public var level = 1\n',
    );
    expect(facts?.macros).toEqual([
      ['M', 'arbitrary', 'named:shared', 'overloaded', 'prefixed:make'],
    ]);
    expect(facts?.applied).toEqual([
      ['M', 'Thing'],
      ['Wrap', 'level'],
    ]);
  });

  it.each([
    ['public func == <T: Shape>(lhs: T, rhs: T) -> Bool { true }', ['==']],
    ['public func + (lhs: some Shape, rhs: any Shape) -> Int { 0 }', ['+']],
    [
      'public protocol Shape {}\nextension Shape {\n    public static func < (l: Self, r: Self) -> Bool { true }\n}',
      ['<'],
    ],
    ['public protocol Shape {}\npublic func == (l: Shape, r: Shape) -> Bool { true }', ['==']],
    [
      'extension Equatable {\n    public static func ~= (l: Self, r: Self) -> Bool { true }\n}',
      ['~='],
    ],
    // A type the file does not declare may be a protocol of another file.
    ['extension Shape {\n    public static func < (l: Self, r: Self) -> Bool { true }\n}', ['<']],
    // A concrete operand, a wrapper of generic types, or a type's own `Self`
    // is no open operand.
    ['public func == <T: Shape>(lhs: T, rhs: Int) -> Bool { true }', []],
    ['public func == <T>(lhs: [T], rhs: [T]) -> Bool { true }', []],
    ['public struct V {\n    public static func + (l: Self, r: Self) -> Self { l }\n}', []],
    [
      'public struct V {}\nextension V {\n    public static func + (l: Self, r: Self) -> Self { l }\n}',
      [],
    ],
    [
      'public protocol Shape {}\nextension Shape {\n    public static func + (l: Self, r: Int) -> Self { l }\n}',
      [],
    ],
  ])('lists the overloads of `%s` that take any operand', (source, ops) => {
    expect(list(declares(source).anyOps)).toEqual(ops);
  });

  it.each([
    ['public struct Box {}\npublic func + (l: Int, r: Int) -> Box { Box() }', ['+']],
    ['public struct Vec {\n    public static func + (l: Vec, r: Vec) -> Vec { l }\n}', []],
    ['public struct Vec {\n    public static func - (l: Vec, r: Vec) -> Self? { nil }\n}', []],
    ['public func + <T>(l: [T], r: [T]) -> [T] { l }', []],
    ['public struct Vec {\n    public static func == (l: Vec, r: Vec) -> Bool { true }\n}', []],
    ['public struct Vec {\n    public static func += (l: inout Vec, r: Vec) {}\n}', []],
  ])('lists the overloads of `%s` that return another type', (source, ops) => {
    expect(list(declares(source).retypeOps)).toEqual(ops);
  });

  it('lists the types a file declares at the top level, not its functions or members', () => {
    expect(
      list(
        declares(
          [
            'public struct A {}',
            'public enum B {}',
            'public protocol C {}',
            'public typealias D = A',
            'public func E() {}',
            'extension A {\n    public func F() {}\n}',
          ].join('\n'),
        ).types,
      ),
    ).toEqual(['A', 'B', 'C', 'D']);
  });

  const untypedOps = (statement: string) => {
    const uses = importer(`func f(_ p: Vec2, _ ps: [Vec2]) {\n    ${statement}\n}`);
    return [...uses.untypedOps].map(([op, names]) => [op, ...list(names)]);
  };

  it.each([
    // The grammar reads this as `(Factory().make() + Factory).make()`.
    ['_ = Factory().make() + Factory().make()', [['+']]],
    ['_ = a.b == .loading', [['==']]],
    ['_ = -Factory().make()', [['-']]],
    ['_ = (try Factory().make()) * Factory().make()', [['*']]],
    // A name the file does not bind, or a function's result: typed when a
    // module declares the name with a type. A local without a type is not.
    ['_ = v + v', [['+', 'v']]],
    ['let v = Factory().make()\n    _ = v + v', [['+']]],
    ['_ = make() < make()', [['<', 'make']]],
    ['_ = xs[0] < make()', [['<', 'make', 'xs']]],
    ['_ = xs[0] < Factory().make()', [['<']]],
    ['total += item.amount', [['+=']]],
    ['total += amount', [['+=', 'amount', 'total']]],
    // A chain is regrouped by precedence: `==` binds tighter than `&&`, whose
    // operands are then `Bool`s.
    ['_ = a.x == b.y && p == p', [['==']]],
    [
      '_ = v * w + 2 == p',
      [
        ['*', 'v', 'w'],
        ['+', '(*)', 'v', 'w'],
        ['==', '(*)', '(+)', 'v', 'w'],
      ],
    ],
    // An initializer-like call of a name the file does not declare as a type
    // may be a function: typed only when a module declares a type by it.
    ['_ = Factory() + Factory()', [['+', 'Factory']]],
    ['_ = Vec2() + make()', [['+', 'Vec2', 'make']]],
    // A local bound without a type shadows a module's top-level name.
    ['let make = Factory().make()\n    _ = make + make', [['+']]],
    // One operand of a type the syntax does not tell is enough, whatever the
    // other operands are: an overload for its type can take any type there.
    ['_ = Factory().make() + 1', [['+']]],
    ['_ = p + Factory().make()', [['+']]],
    ['let x = Factory().make()\n    _ = x + make()', [['+']]],
    ['_ = p + make()', [['+', 'make']]],
    ['_ = a.x * 2 + b.y', [['*'], ['+']]],
    ['_ = x.count + 1 == p', [['+'], ['==']]],
    // Another operator's value: typed only when no overload of that
    // operator returns another type.
    ['_ = p + p + p', [['+', '(+)']]],
    ['_ = p + -p', [['+', '(-)']]],
    ['_ = (p + p) * p', [['*', '(+)']]],
  ])('records `%s` as an operator applied to operands of untold types', (statement, rows) => {
    expect(untypedOps(statement)).toEqual(rows);
  });

  it.each([
    '_ = p + 1',
    '_ = Int(1) + p',
    'struct Local {}\n    _ = Local() + Local()',
    '_ = ps[0] + p',
    'let w: Vec2 = Factory().make()\n    _ = w + w',
    '_ = (Factory().make() as Vec2) + p',
    '_ = p + .zero',
    '_ = \\Model.id == 1',
    '_ = p == p && 1 < 2 && ps[0] == p',
    'x = Factory().make()',
  ])('records no untyped application for `%s`', (statement) => {
    expect(untypedOps(statement)).toEqual([]);
  });

  it('reads a name as typed only in the scope of its typed binding', () => {
    const source = [
      'func f(_ x: Vec2) -> Vec2 { x + x }',
      'func g() {\n    let x = Factory().make()\n    _ = x + x\n}',
      'func h(_ y: Vec2) {\n    let y = Factory().make()\n    _ = y - y\n}',
      'func k(_ z: Vec2) {\n    _ = z * z\n}',
    ].join('\n');
    const uses = importer(source);
    // `x` in `g` is not `f`'s parameter; `y` in `h` shadows the parameter.
    expect([...uses.untypedOps].map(([op, names]) => [op, ...list(names)])).toEqual([['+'], ['-']]);
  });

  it.each([
    [
      'func f() -> Bool { Circle() == Circle() }',
      'public func == <T: Shape>(lhs: T, rhs: T) -> Bool { true }',
      true,
    ],
    [
      'func f() -> Bool { 1 < 2 }',
      'public func == <T: Shape>(lhs: T, rhs: T) -> Bool { true }',
      false,
    ],
    [
      'func f() { _ = Factory().make() + Factory().make() }',
      'public struct Vec2 {\n    public static func + (a: Vec2, b: Vec2) -> Vec2 { a }\n}',
      true,
    ],
    [
      'func f() { _ = Factory().make() - Factory().make() }',
      'public struct Vec2 {\n    public static func + (a: Vec2, b: Vec2) -> Vec2 { a }\n}',
      false,
    ],
    // A real literal can be a `Float16`.
    ['func f() { _ = 1.5 * 2.5 }', 'public func * (a: Float16, b: Float16) -> Float16 { a }', true],
  ])('an importer writing `%s` keeps `%s`: %s', (use, target, expected) => {
    expect(reaches(use, target)).toBe(expected);
  });

  it('lists the declared types of top-level functions and variables', () => {
    emitSwiftScopeCaptures(
      [
        'public func makeVec(a: Int) -> Vec { Vec() }',
        'public var current: Box<Item>? = nil',
        'public let made = Vec()',
        'public func nothing() {}',
      ].join('\n'),
      'Mod/Results.swift',
    );
    expect(
      collectSwiftCaptureSideChannel('Mod/Results.swift')?.nameFacts.declares?.results,
    ).toEqual([
      ['current', 'Box', 'Item', 'Optional'],
      ['made', 'Vec'],
      ['makeVec', 'Vec'],
    ]);
  });

  it.each([
    ['let s = "a" + "b"', ['String', 'Character']],
    ['let n = 1 + 2', ['Int', 'Double']],
    ['let d = 1.5 * 2.0', ['Double', 'Float16', 'Float32', 'Float64']],
    ['let b = true && false', ['Bool']],
    ['let o: Int? = nil', ['Optional']],
  ])('records the standard types the literals of `%s` can have', (statement, types) => {
    expect([...importer(`func f() {\n    ${statement}\n}`).literals]).toEqual(
      expect.arrayContaining(types),
    );
  });

  it('records no `~=` for an enum case declaration', () => {
    expect(
      importer('enum Local {\n    case one, two\n    indirect case three(Local)\n}').ops,
    ).not.toContain('~=');
  });

  it.each([
    ['a member of a closure parameter', 'func f() { visit { $0.run() } }', [['run', '$0']]],
    [
      'members of a typed parameter, inside an operator chain',
      'func f(_ t: T) -> Int { t.id + t.value }',
      [],
    ],
    ['a static chain on a type', 'let v = Type0.shared.data', []],
    ['a subscript of a call', 'func f() -> Int { make()[0] }', [['subscript', 'make']]],
  ])('records %s as an untyped member use, or not', (_shape, source, members) => {
    const rows = [...importer(source).untypedMembers].map(([member, names]) => [member, ...names]);
    expect(rows).toEqual(members);
  });

  it.each([
    ['a property of a typed parameter', 'func f(_ h: H) { h.runner.run() }', [['run', 'runner']]],
    [
      'a closure result and a subscript in the chain',
      'func f(_ h: H) { h.items.map { $0 }[0].run() }',
      [
        ['map', 'items'],
        ['run', 'items', 'map', 'subscript'],
        ['subscript', 'items', 'map'],
      ],
    ],
    ['a static chain on a type', 'let v = Type0.shared.data', [['data', 'shared']]],
    ['a call of a call', 'func f(_ h: H) { h.make()().run() }', [['run', '?', 'make']]],
    ['a member of the parameter itself', 'func f(_ h: H) { h.run() }', []],
  ])('records the members a chain passes through for %s', (_shape, source, rows) => {
    const chains = [...importer(source).chains].map(([member, links]) => [
      member,
      ...[...links].sort(compareCodeUnits),
    ]);
    expect(chains).toEqual(rows);
  });

  it.each([
    [
      'an argument of a call',
      'func f(_ s: inout S) { s.list.append(.init(x: 1)) }',
      ['call:append'],
    ],
    ['an argument of a function', 'func f() { setup(.init(x: 1)) }', ['call:setup']],
    ['a value assigned to a member', 'func f(_ h: H) { h.cfg = .init(x: 1) }', ['set:cfg']],
    [
      'a value assigned to a variable',
      'func f() { var c = Cfg(x: 0); c = .init(x: 1) }',
      ['set:c'],
    ],
    ['a value nothing tells', 'func f() { _ = .init(x: 1) }', ['set:_']],
    ['an operand', 'func f(_ c: Cfg) -> Bool { c == .init(x: 1) }', ['none']],
    ['a closure result', 'func f() { run { .init(x: 1) } }', ['none']],
    ['the member `.init` itself, not called', 'func f() { let g: (Int) -> Cfg = .init }', []],
    ['an annotated constant', 'func f() { let c: Cfg = .init(x: 1) }', []],
    ['an annotated array element', 'func f() { let c: [Cfg] = [.init(x: 1), .init(x: 2)] }', []],
    ['a declared result', 'func f() -> Cfg { .init(x: 1) }', []],
    [
      'a returned branch',
      'func f(_ b: Bool) -> Cfg {\n    if b { return .init(x: 1) }\n    return b ? .init(x: 2) : .init(x: 3)\n}',
      [],
    ],
    ['an annotated computed property', 'struct W { var c: Cfg { .init(x: 1) } }', []],
    ['a call of `Cfg.init`, which names its type', 'func f() { _ = Cfg.init(x: 1) }', []],
  ])('records the context of an implicit `.init(...)` as %s', (_shape, source, contexts) => {
    expect([...importer(source).inits]).toEqual(contexts);
  });

  it('records `~=` for a `case` pattern, which matches through it unwritten', () => {
    expect(
      importer(
        'func f(_ x: Int) {\n    switch x {\n    case 1: break\n    default: break\n    }\n}',
      ).ops,
    ).toContain('~=');
    expect(importer('func f(_ x: E) {\n    if case .one = x { print(x) }\n}').ops).toContain('~=');
  });

  it.each([
    ['prefix operator ++', '++'],
    ['postfix operator --', '--'],
    ['infix operator <+> : AdditionPrecedence', '<+>'],
    ['extension Int { static prefix func ++(x: inout Int) {} }', '++'],
    ['struct V { static postfix func --(x: inout V) {} }', '--'],
  ])('lists the operator of `%s`', (source, op) => {
    expect(list(declares(source).ops)).toContain(op);
  });

  it.each([
    ['x++', '++'],
    ['x--', '--'],
    ['let r = 1...2', '...'],
    ['let r = 1..<2', '..<'],
    ['let v = 1 <+> 2', '<+>'],
  ])('records the operator token of `%s`', (statement, op) => {
    expect(importer(`func f() {\n    ${statement}\n}`).ops).toContain(op);
  });

  it('records no uses for a file with a parse error (`consume x`), so it keeps every edge', () => {
    expect(
      factsOf('import Mod\n\nfunc f() {\n    let y = consume xval\n}', 'App/U.swift').uses,
    ).toBeUndefined();
  });

  it.each([
    ['public typealias Bar = Foo', [{ name: 'Bar', of: ['Foo'] }]],
    [
      'public typealias Handler = (Mod.Foo, [Kind]) -> Other<Item>?',
      [{ name: 'Handler', of: ['Array', 'Foo', 'Item', 'Kind', 'Mod', 'Optional', 'Other'] }],
    ],
    ['private typealias Hidden = Foo', []],
    [
      'public struct Svc {\n    public typealias Model = User\n    struct Deep {\n        typealias Row = Cell\n    }\n    private typealias Hidden = Foo\n}',
      [
        { name: 'Model', owner: 'Svc', of: ['User'] },
        { name: 'Row', owner: 'Svc', of: ['Cell'] },
      ],
    ],
    [
      'extension Outer {\n    public typealias Item = Payload\n    public struct Inner {\n        public typealias Row = Cell\n    }\n}',
      [
        { name: 'Item', owner: 'Outer', of: ['Payload'] },
        { name: 'Row', owner: 'Inner', of: ['Cell'] },
      ],
    ],
  ])('lists the aliases of `%s`, with the owner of one in a type body', (source, aliases) => {
    const facts = factsOf(source);
    expect(facts.declares).toBeDefined();
    expect([...facts.aliases].sort((a, b) => a.name.localeCompare(b.name))).toEqual(aliases);
  });

  it("reads the aliases of a parse error's text with a bounded number of reads per character", () => {
    // Count every character read: by index, and by the spans `indexOf`,
    // `lastIndexOf` and `slice` scan.
    const scan = (text: string) => {
      let reads = 0;
      const counted = new Proxy(new String(text), {
        get(target, key) {
          if (typeof key === 'string' && /^\d+$/.test(key)) {
            reads++;
            return text[Number(key)];
          }
          if (key === 'indexOf')
            return (needle: string, from = 0) => {
              const at = text.indexOf(needle, from);
              reads += (at < 0 ? text.length : at + needle.length) - from;
              return at;
            };
          if (key === 'lastIndexOf')
            return (needle: string, from = text.length) => {
              const at = text.lastIndexOf(needle, from);
              reads += from + needle.length - Math.max(at, 0);
              return at;
            };
          if (key === 'slice')
            return (start: number, end = text.length) => {
              reads += end - start;
              return text.slice(start, end);
            };
          if (key === 'length') return text.length;
          return Reflect.get(target, key);
        },
      }) as unknown as string;
      return { found: aliasesInText(counted), reads };
    };
    const lines = 'typealias A\n'.repeat(80_000);
    const { found, reads } = scan(lines);
    expect(found).toEqual([]);
    expect(reads).toBeLessThan(4 * lines.length);
    // A line's last keyword can still name an alias on the next line.
    expect(scan('typealias A typealias\nB = C\n').found).toEqual([{ name: 'B', right: 'C' }]);
    // A second alias after `;` on the same line, and a long such line.
    expect(scan('typealias A = B; typealias C = D\n').found).toEqual([
      { name: 'A', right: 'B' },
      { name: 'C', right: 'D' },
    ]);
    const line = 'typealias A = B; '.repeat(20_000) + '\n';
    const long = scan(line);
    expect(long.found).toHaveLength(20_000);
    expect(long.reads).toBeLessThan(4 * line.length);
    expect(scan('typealias A = B\ntypealias C =\n    D\n').found).toEqual([
      { name: 'A', right: 'B' },
      { name: 'C', right: '    D' },
    ]);
  });

  it('reads an alias right side that runs over several lines while a bracket is open', () => {
    expect(aliasesInText('typealias Handler = (\n    Payload\n) -> Void\nlet x = 1')).toEqual([
      { name: 'Handler', right: '(\n    Payload\n) -> Void' },
    ]);
    expect(aliasesInText('typealias Map = Dictionary<String, (Int) -> Bool>\nModel')).toEqual([
      { name: 'Map', right: 'Dictionary<String, (Int) -> Bool>' },
    ]);
  });

  it('lists every alias of a file whose declarations are unknown, also one inside a parse error', () => {
    const facts = factsOf(
      [
        'public typealias Handle = Resource',
        'struct Box {',
        '    typealias Row = Cell',
        '}',
        'struct Oops { func f( }',
        'typealias Lost = Gone<Thing>',
        '',
      ].join('\n'),
    );
    expect(facts.declares).toBeUndefined();
    expect([...facts.aliases].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'Handle', of: ['Resource'] },
      { name: 'Lost', of: ['Gone', 'Thing'] },
      { name: 'Row', of: ['Cell'] },
    ]);
  });

  it('lists a typealias declared in an extension as an extension member', () => {
    expect(list(declares('extension Foo {\n    public typealias Item = Int\n}').ext)).toEqual([
      'Item',
    ]);
  });

  it.each([['callAsFunction'], ['`callAsFunction`']])(
    'lists the extended type of an extension declaring %s',
    (name) => {
      const source = `public extension Foo {\n    func ${name}() -> Int { 1 }\n}`;
      expect(list(declares(source).extTypes)).toEqual(['Foo']);
      expect(reaches('func f() {\n    let t = Foo()\n    _ = t()\n}', source)).toBe(true);
    },
  );

  it('lists the argument labels of an extension subscript as members', () => {
    expect(
      list(
        declares('extension Collection {\n    subscript(safe i: Int, _ j: Int) -> Int { 0 }\n}')
          .ext,
      ),
    ).toEqual(['safe']);
  });

  it('does not list a standard-operator overload as an operator', () => {
    const facts = declares(
      'extension Model {\n    static func == (a: Model, b: Model) -> Bool { true }\n}',
    );
    expect(list(facts.ops)).toEqual([]);
    expect(list(facts.extTypes)).toEqual(['Model']);
  });

  it.each([
    ['extension [Int]: P {}', 'Array'],
    ['extension [String: Int] {\n    subscript(k: Int) -> Int { 0 }\n}', 'Dictionary'],
    ['extension Int? {\n    init(x: Int) { self = x }\n}', 'Optional'],
  ])('lists the standard type a sugar-spelled extension `%s` extends', (source, type) => {
    expect(list(declares(source).extTypes)).toEqual([type]);
  });

  it.each([
    ['let a: [Int] = []', 'Array'],
    ['let d: [String: Int] = [:]', 'Dictionary'],
    ['let o: Int? = nil', 'Optional'],
    ['let a = [1, 2]', 'Array'],
  ])('records `%s` as spelling %s', (statement, type) => {
    expect(importer(`func f() {\n    ${statement}\n}`).ids).toContain(type);
  });

  it.each([
    ['an enum case in `if case`', 'public enum E { case alpha }', 'if case .alpha = e {}'],
    [
      'an enum case in `case let`',
      'public enum E { case eps(Int) }',
      'switch e { case let .eps(v): _ = v; default: break }',
    ],
    ['an enum case in `for case`', 'public enum E { case delta }', 'for case .delta in xs {}'],
    [
      'a backticked case written as `.default`',
      'public enum E { case `default` }',
      'paint(.default)',
    ],
    ['a keyword-named case written as `.true`', 'public enum E { case `true` }', 'paint(.true)'],
    [
      'a keyword-named case written as `.repeat(1)`',
      'public enum E { case `repeat`(Int) }',
      'paint(.repeat(1))',
    ],
    [
      'a backticked static written as `.default`',
      'public struct T { public static let `default` = T() }',
      'paint(.default)',
    ],
    [
      'an extension member called bare inside a subclass',
      'extension UIViewController { func showAlert() {} }',
      'class Home: UIViewController { func f() { showAlert() } }',
    ],
    [
      'a protocol-extension member called bare in a conforming type',
      'extension P { func helper() {} }',
      'struct C: P { func f() { helper() } }',
    ],
    [
      'a type nested in an extension, used bare',
      'extension Foo { struct Bar {} }',
      'extension Foo { func f() { _ = Bar() } }',
    ],
    [
      'a `++` operator',
      'prefix operator ++\nextension Int { static prefix func ++(x: inout Int) {} }',
      'func f() { var x = 1; ++x }',
    ],
    [
      'a `--` operator defined in a type',
      'struct V { static postfix func --(x: inout V) {} }',
      'func f(_ v: inout V) { v-- }',
    ],
    [
      'an array extension subscript',
      'extension [Int] {\n    subscript(safe i: Int) -> Int? { nil }\n}',
      'func f(_ xs: [Int]) { _ = xs[safe: 0] }',
    ],
    [
      'a labelled subscript of a protocol extension, through a value',
      'extension Collection {\n    public subscript(safe i: Index) -> Element? { nil }\n}',
      'func f() { _ = items()[safe: 3] }',
    ],
    ['a dictionary conformance', 'extension [String: Int]: P {}', 'func f(_ d: [String: Int]) {}'],
    [
      'an optional extension',
      'extension Int? {\n    init(text: String) { self = nil }\n}',
      'func f(_ o: Int?) {}',
    ],
  ])('reaches %s', (_form, target, use) => {
    expect(reaches(`func g(_ e: E, _ xs: [E]) {}\n${use}`, target)).toBe(true);
  });
});

describe.skipIf(!swiftAvailable)('Swift name facts: forms they do not model are unknown', () => {
  const unknownReason = (source: string) => {
    emitSwiftScopeCaptures(source, 'Mod/File.swift');
    const payload = collectSwiftCaptureSideChannel('Mod/File.swift');
    return payload?.nameFacts.declares === null ? payload.nameFacts.unknown : undefined;
  };
  const unknown = (source: string) => factsOf(source).declares === undefined;

  it.each([
    ['a parse error at the top level', 'struct A {}\n)\nstruct C {}', 'parse-error'],
    ['a parse error in a type body', 'struct A {\n    )\n    static let x = 1\n}', 'parse-error'],
    [
      'a parse error in a nested type body',
      'struct A {\n    struct B {\n        )\n    }\n}',
      'parse-error',
    ],
    ['a parse error in an extension body', 'extension A {\n    )\n}', 'parse-error'],
    ['an unclosed type body', 'struct A {\n    static let x = 1\n', 'parse-error'],
    [
      'an unclosed protocol body that hides what follows',
      'public protocol P { func f()\npublic struct Next {}\nfunc helper() {}\n',
      'parse-error',
    ],
    [
      'a parse error in a declaration header',
      'public func f(a: Int {\n}\npublic struct After {}\n',
      'parse-error',
    ],
    [
      'an unterminated string that swallows the rest of the file',
      'func f() { let s = "abc }\npublic struct After {}\n',
      'unterminated-to-eof',
    ],
    [
      'an unterminated raw string',
      'public let a = 1\nlet r = #"abc\npublic struct After {}\n',
      'parse-error',
    ],
    [
      'an unterminated multi-line string',
      'public let a = 1\nlet m = """\nabc\npublic struct After {}\n',
      'unterminated-to-eof',
    ],
    [
      'an error holding a declaration',
      'func f() {\n    ?items.forEach { item in\n        let a = item.value(for: key, default: 0)\n        let b = [a, 1]\n    }\n}\n',
      'error-hides-declaration',
    ],
    ['a freestanding macro that may declare anything', '#mk()', 'unknown-node'],
    ['an extension of a type it cannot name', 'extension (Int, Int) {}', 'unnamed-extended-type'],
    // The grammar does not take a macro in a body: a parse error.
    [
      'a freestanding macro in an extension body',
      'extension Foo {\n    #declareThings\n}',
      'parse-error',
    ],
    ['a top-level initializer (only after a misparse)', 'init() {}', 'unknown-node'],
    // A diagnostic in a body is a grammar gap: it parses as an error.
    [
      'a `#warning` in a type body',
      'public struct A {\n    #warning("x")\n    static let a = 1\n}',
      'parse-error',
    ],
  ])('marks the declarations of %s unknown', (_form, source, reason) => {
    expect(unknownReason(source)).toBe(reason);
  });

  it.each([
    ['a string', 'public let tail = "hello"\n', ['f', 'tail']],
    ['a raw string', 'public let tail = #"a"b"#\n', ['f', 'tail']],
    ['a multi-line string', 'public let tail = """\n    text\n    """\n', ['f', 'tail']],
  ])(
    'keeps the declarations known when %s ends the file beside an unrelated parse error',
    (_form, last, names) => {
      // The error is inside a function body; the complete literal that ends
      // the file is not an unterminated one.
      expect(list(declares(`func f() {\n    let x = (\n}\n${last}`).top)).toEqual(names);
    },
  );

  it('keeps the declarations known after a parse error inside a function body', () => {
    // An error inside a function body hides no declaration another file can
    // name: the declarations around it are still read.
    expect(list(declares('func f() {\n    let x = (\n}\nstruct After {}\n').top)).toEqual([
      'After',
      'f',
    ]);
  });

  it('still records the uses of a file whose declarations are unknown', () => {
    const facts = factsOf('import Mod\n\n#mk(Model())\n');
    expect(facts.declares).toBeUndefined();
    expect(facts.uses?.ids).toContain('Model');
  });

  it('classifies every top-level node the grammar allows', () => {
    const nodeTypes = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, '../../../../vendor/tree-sitter-swift/src/node-types.json'),
        'utf8',
      ),
    ) as { type: string; children?: { types: { type: string }[] } }[];
    const sourceFile = nodeTypes.find((node) => node.type === 'source_file');
    const allowed = sourceFile?.children?.types.map((child) => child.type) ?? [];
    expect(allowed.length).toBeGreaterThan(0);
    const unclassified = allowed.filter(
      (type) =>
        !SWIFT_TOP_LEVEL_DECLARATIONS.has(type) &&
        !SWIFT_TOP_LEVEL_PLAIN.has(type) &&
        !SWIFT_TOP_LEVEL_UNKNOWN.has(type),
    );
    expect(unclassified).toEqual([]);
    // A freestanding macro is unknown unless named in SWIFT_PLAIN_MACROS.
    expect(SWIFT_TOP_LEVEL_UNKNOWN.has('macro_invocation')).toBe(true);
    expect([...SWIFT_PLAIN_MACROS].sort(compareCodeUnits)).toEqual(['Preview', '_sourceLocation']);
  });

  it.each([
    ['#Preview { V() }'],
    ['#Preview("named") { V() }'],
    ['#_sourceLocation(file: "a.swift", line: 1)'],
    ['#warning("later")'],
    ['#error("never")'],
  ])('keeps the declarations known beside `%s`', (macro) => {
    expect(list(declares(`${macro}\npublic struct A {}\n`).top)).toEqual(['A']);
  });

  it('keeps the declarations known beside comments and directives in every position', () => {
    const facts = declares(
      [
        '// MARK: - Types',
        '/// A model.',
        '/* block */',
        '#if DEBUG',
        'public struct A {',
        '    // a comment',
        '    /// a doc comment',
        '    /* a block */',
        '    // MARK: Statics',
        '    #if DEBUG',
        '    static let debug = 1',
        '    #endif',
        '}',
        '#endif',
        'extension String {',
        '    // a comment',
        '    /// a doc comment',
        '    /* a block */',
        '    #if os(iOS)',
        '    var shout: String { self }',
        '    #endif',
        '}',
        '',
      ].join('\n'),
    );
    expect(list(facts.top)).toEqual(['A']);
    expect(list(facts.statics)).toEqual(['debug']);
    expect(list(facts.ext)).toEqual(['shout']);
  });

  it('keeps the declarations of top-level statements known (main.swift)', () => {
    expect(unknown('import Foundation\nlet app = App()\napp.run()\nif ready { start() }\n')).toBe(
      false,
    );
  });

  it('marks the declarations unknown and records no uses when gathering throws', () => {
    const throwing = new Proxy({} as SyntaxNode, {
      get: () => {
        throw new Error('boom');
      },
    });
    recordSwiftNameFacts('Mod/Broken.swift', throwing);
    const facts = readSwiftNameFacts({
      captureSideChannel: collectSwiftCaptureSideChannel('Mod/Broken.swift'),
    } as ParsedFile);
    expect(facts).toBeDefined();
    expect(facts?.declares).toBeUndefined();
    expect(facts?.uses).toBeUndefined();
    // Its aliases could not be read either.
    expect(collectSwiftCaptureSideChannel('Mod/Broken.swift')?.nameFacts.unknown).toBe(
      'aliases-lost',
    );
  });

  it('leaves array declarations unknown when a parse error hides declarations', () => {
    const path = 'Mod/Truncated.swift';
    emitSwiftScopeCaptures('struct A {\n struct Array<T> {\n', path);
    const facts = collectSwiftCaptureSideChannel(path);
    expect(facts?.nameFacts.declares).toBeNull();
    expect(facts?.arrayDeclarations).toBeUndefined();
  });

  it('retains the declarations when an indexed-receiver syntax read fails', () => {
    const source = 'struct Item {}\n\nfunc use(_ xs: Array<Item>) { _ = xs }';
    const tree = getSwiftParser().parse(source).rootNode as unknown as SyntaxNode;
    const root = new Proxy(tree, {
      get(target, key) {
        if (key === 'descendantsOfType') throw new Error('incomplete syntax tree');
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const file = 'Mod/IndexFailure.swift';
    recordSwiftNameFacts(file, root);
    const payload = collectSwiftCaptureSideChannel(file);
    expect(payload?.arrayDeclarations).toBeUndefined();
    const facts = readSwiftNameFacts({ captureSideChannel: payload } as ParsedFile);
    expect(facts?.declares?.top.has('Item')).toBe(true);
    expect(facts?.declares?.top.has('use')).toBe(true);
  });

  it('discards subscript evidence when alias visibility cannot be read', () => {
    const file = 'Mod/Overloads.swift';
    const source = `struct Bad { func save() { print("Bad") } }
struct Good { func save() { print("Good") } }
struct Table {
    subscript(_ s: String) -> Bad { Bad() }
    subscript(_ i: Int, _ j: Int = 0) -> Good { Good() }
}
func observe(_ t: Table) { t[0].save() }
observe(Table())
`;
    emitSwiftScopeCaptures(source, file);
    const signatures = collectSwiftCaptureSideChannel(file)?.indexSignatures;
    expect(signatures).toHaveLength(2);
    const tree = getSwiftParser().parse(source).rootNode as unknown as SyntaxNode;
    const root = new Proxy(tree, {
      get(target, key) {
        if (key === 'descendantsOfType') {
          return (kinds: Parameters<SyntaxNode['descendantsOfType']>[0]) => {
            if (kinds === 'typealias_declaration') throw new Error('incomplete alias scan');
            return target.descendantsOfType(kinds);
          };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    recordSwiftNameFacts(file, root, signatures);
    const payload = collectSwiftCaptureSideChannel(file);
    expect(payload?.indexTypeAccess).toBeUndefined();
    expect(payload?.indexSignatures).toBeUndefined();
    const facts = readSwiftNameFacts({ captureSideChannel: payload } as ParsedFile);
    expect(facts?.declares?.top.has('Table')).toBe(true);
  });

  it('reads uses without parent or sibling lookups, whose cost grows with depth', () => {
    // Every node the walk reaches comes from its cursor; count the lookups a
    // depth-proportional read would make on them.
    let reads = 0;
    const bound = (target: object, value: unknown) =>
      typeof value === 'function' ? value.bind(target) : value;
    const node = (raw: SyntaxNode): SyntaxNode =>
      new Proxy(raw, {
        get(target, key) {
          if (key === 'parent' || key === 'nextSibling' || key === 'previousSibling') reads++;
          return bound(target, Reflect.get(target, key, target));
        },
      });
    const cursorOf = (raw: object): object =>
      new Proxy(raw, {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          return key === 'currentNode' ? node(value as SyntaxNode) : bound(target, value);
        },
      });
    const source =
      'import M\nlet x = ' +
      '('.repeat(200) +
      '[' +
      '.a, .true, .repeat(1), '.repeat(50) +
      ']' +
      ')'.repeat(200);
    const root = getSwiftParser().parse(source).rootNode as unknown as SyntaxNode;
    const counted = new Proxy(root, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        return key === 'walk' ? () => cursorOf(target.walk()) : bound(target, value);
      },
    });
    recordSwiftNameFacts('Mod/Deep.swift', counted);
    const facts = readSwiftNameFacts({
      captureSideChannel: collectSwiftCaptureSideChannel('Mod/Deep.swift'),
    } as ParsedFile);
    expect([...(facts?.uses?.implicit ?? [])].sort(compareCodeUnits)).toEqual([
      'a',
      'repeat',
      'true',
    ]);
    expect(reads).toBe(0);
  });

  it('gathers a 20,000-deep nest of types without overflowing the stack', () => {
    const depth = 20000;
    const source =
      'import M\n' + 'struct S {'.repeat(depth) + ' static let deep = 1 ' + '}'.repeat(depth);
    expect(list(declares(source).statics)).toEqual(['deep']);
    expect(factsOf(source).uses?.ids).toContain('deep');
    const warnings: string[] = [];
    const parsed = extractParsedFile(
      getProvider(SupportedLanguages.Swift),
      source,
      'Mod/Deep.swift',
      (message) => warnings.push(message),
    );
    expect(warnings).toEqual([]);
    expect(parsed).toBeDefined();
  });
});

describe.skipIf(!swiftAvailable)('Swift name facts: file-private declarations', () => {
  it('does not list private or fileprivate declarations, which no other file can name', () => {
    const facts = declares(
      'private enum Constants { static let a = 1 }\n' +
        'fileprivate func helper() {}\n' +
        'private(set) var counter = 0\n' +
        'public struct Model { private static let hidden = 1; static let shown = 2 }\n' +
        'private extension Foo { func pe() {} }\n' +
        'extension Foo { private func pm() {}; func shared() {} }\n',
    );
    expect(list(facts.top)).toEqual(['Model', 'counter']);
    expect(list(facts.statics)).toEqual(['shown']);
    expect(list(facts.ext)).toEqual(['shared']);
  });
});

describe.skipIf(!swiftAvailable)('swiftOnDemandImportTargets fails open', () => {
  it('keeps every edge of an importer without facts', () => {
    const importer = parsedOf('App/U.swift', undefined);
    expect(
      swiftOnDemandImportTargets(importer, indexesFor(['Mod/A.swift']), () => undefined),
    ).toBeUndefined();
  });

  it('keeps a target without facts, a target whose declarations are unknown and one whose gathering threw', () => {
    const files = new Map<string, ParsedFile>([
      ['Mod/Used.swift', parsedOf('Mod/Used.swift', 'public struct Used {}\n')],
      ['Mod/Unused.swift', parsedOf('Mod/Unused.swift', 'public struct Unused {}\n')],
      ['Mod/NoFacts.swift', parsedOf('Mod/NoFacts.swift', undefined)],
      [
        'Mod/Broken.swift',
        parsedOf('Mod/Broken.swift', 'struct A { func f( }\nstruct Hidden {}\n'),
      ],
    ]);
    recordSwiftNameFacts(
      'Mod/Threw.swift',
      new Proxy({} as SyntaxNode, {
        get: () => {
          throw new Error('boom');
        },
      }),
    );
    files.set('Mod/Threw.swift', {
      filePath: 'Mod/Threw.swift',
      captureSideChannel: collectSwiftCaptureSideChannel('Mod/Threw.swift'),
    } as unknown as ParsedFile);
    const importer = parsedOf('App/U.swift', 'import Mod\n\nlet u: Used? = nil\n');
    const kept = swiftOnDemandImportTargets(importer, indexesFor([...files.keys()]), (file) =>
      files.get(file),
    );
    // A file whose gathering threw lost its aliases, which may stand for any
    // file: the whole module is kept.
    expect([...(kept ?? [])].sort(compareCodeUnits)).toEqual([
      'Mod/Broken.swift',
      'Mod/NoFacts.swift',
      'Mod/Threw.swift',
      'Mod/Unused.swift',
      'Mod/Used.swift',
    ]);
  });

  it('follows a chain of aliases to the file declaring the aliased type, and ends on a cycle', () => {
    const files = new Map<string, ParsedFile>([
      ['Mod/Foo.swift', parsedOf('Mod/Foo.swift', 'public struct Foo {}\n')],
      ['Mod/Bar.swift', parsedOf('Mod/Bar.swift', 'public typealias Bar = Foo\n')],
      ['Mod/Baz.swift', parsedOf('Mod/Baz.swift', 'public typealias Baz = Bar\n')],
      ['Mod/Other.swift', parsedOf('Mod/Other.swift', 'public struct Other {}\n')],
      ['Mod/Ping.swift', parsedOf('Mod/Ping.swift', 'public typealias Ping = Pong\n')],
      ['Mod/Pong.swift', parsedOf('Mod/Pong.swift', 'public typealias Pong = Ping\n')],
    ]);
    const keptFor = (use: string) =>
      [
        ...(swiftOnDemandImportTargets(
          parsedOf('App/U.swift', `import Mod\n\n${use}\n`),
          indexesFor([...files.keys()]),
          (file) => files.get(file),
        ) ?? []),
      ].sort(compareCodeUnits);
    expect(keptFor('let b = Bar()')).toEqual(['Mod/Bar.swift', 'Mod/Foo.swift']);
    expect(keptFor('let b = Baz()')).toEqual(['Mod/Bar.swift', 'Mod/Baz.swift', 'Mod/Foo.swift']);
    expect(keptFor('let p: Ping? = nil')).toEqual(['Mod/Ping.swift', 'Mod/Pong.swift']);
  });

  it('follows an alias in a type body only for an importer that reaches the type', () => {
    const files = new Map<string, ParsedFile>([
      [
        'Mod/Svc.swift',
        parsedOf('Mod/Svc.swift', 'public struct Svc {\n    public typealias Model = User\n}\n'),
      ],
      ['Mod/User.swift', parsedOf('Mod/User.swift', 'public struct User {}\n')],
    ]);
    const keptFor = (use: string) =>
      [
        ...(swiftOnDemandImportTargets(
          parsedOf('App/U.swift', `import Mod\n\n${use}\n`),
          indexesFor([...files.keys()]),
          (file) => files.get(file),
        ) ?? []),
      ].sort(compareCodeUnits);
    expect(keptFor('let m: Svc.Model? = nil')).toEqual(['Mod/Svc.swift', 'Mod/User.swift']);
    // `Model` alone is another type's name: the owner is not reached.
    expect(keptFor('struct Model {}\nlet m: Model? = nil')).toEqual([]);
  });
});

/**
 * Values only the type checker types. Each module below compiles with swiftc
 * 6.4.3 (the `-dump-ast` of the importer binds the member to the module's
 * declaration), and resolution records no edge for it, so the persisted
 * import edge is the only record of the dependency.
 */
describe.skipIf(!swiftAvailable)('Swift import X: values only the type checker types', () => {
  /** The files of `files` an importer writing `use` keeps. */
  const keptOf = (files: Map<string, ParsedFile>, use: string): string[] => {
    const kept = swiftOnDemandImportTargets(
      parsedOf('App/U.swift', `import Mod\n\n${use}\n`),
      indexesFor([...files.keys()]),
      (file) => files.get(file),
    );
    return [...(kept ?? [])].sort(compareCodeUnits);
  };
  const keptFor = (module: Record<string, string>, use: string): string[] =>
    keptOf(
      new Map(Object.entries(module).map(([file, source]) => [file, parsedOf(file, source)])),
      use,
    );

  const CHAINS: Record<string, string> = {
    'Mod/Runner.swift':
      'public struct Runner {\n    public static let shared = Runner()\n    public func run() {}\n}\n',
    // Declares a `run` of its own: kept for a receiver nothing types.
    'Mod/Other.swift': 'public struct Other {\n    public func run() {}\n}\n',
    'Mod/Holder.swift':
      'public struct Holder {\n    public var runner = Runner.shared\n    public var runners = [Runner.shared]\n    public var typed: Runner = Runner.shared\n    public var list: [Runner] = []\n}\n',
    'Mod/Wrap.swift':
      'public struct Wrap<T> {\n    public var value: T\n    public func map<U>(_ f: (T) -> U) -> Wrap<U> { fatalError() }\n}\n',
    'Mod/WrapHolder.swift':
      'public struct WrapHolder {\n    public var wrap = Wrap(value: Runner.shared)\n}\n',
    // An enum whose case is a link of a chain, and a decoy declaring `label`.
    'Mod/Kind.swift':
      'public enum Kind {\n    case alpha\n    public struct Inner {\n        public static let label = 1\n    }\n    public var label: Int { 0 }\n}\n',
    'Mod/Decoy.swift': 'public struct Decoy {\n    public var label = 0\n}\n',
  };

  it.each([
    [
      'a property whose type is inferred',
      'func f(_ h: Holder) { h.runner.run() }',
      ['Mod/Holder.swift', 'Mod/Other.swift', 'Mod/Runner.swift'],
    ],
    [
      'a closure result and a subscript, through a property whose type is inferred',
      'func f(_ h: Holder) { h.runners.map { $0 }[0].run() }',
      // `Wrap.map` too: `map` is applied to the same untyped `runners`.
      ['Mod/Holder.swift', 'Mod/Other.swift', 'Mod/Runner.swift', 'Mod/Wrap.swift'],
    ],
    [
      'the generic results of a generic type',
      'func f(_ h: WrapHolder) { h.wrap.map { $0 }.value.run() }',
      ['Mod/Other.swift', 'Mod/Runner.swift', 'Mod/Wrap.swift', 'Mod/WrapHolder.swift'],
    ],
  ])('keeps the files declaring the member applied through %s', (_shape, use, kept) => {
    expect(keptFor(CHAINS, use)).toEqual(kept);
  });

  it.each([
    [
      'a property with a declared type',
      'func f(_ h: Holder) { h.typed.run() }',
      ['Mod/Holder.swift', 'Mod/Runner.swift'],
    ],
    [
      'an element of a standard collection',
      'func f(_ h: Holder) { h.list[0].run() }',
      ['Mod/Holder.swift', 'Mod/Runner.swift'],
    ],
    ['an enum case', 'let v = Kind.alpha.label', ['Mod/Kind.swift']],
    ['a nested type', 'let v = Kind.Inner.label', ['Mod/Kind.swift']],
  ])('follows the chain through %s, and keeps only the types reached', (_shape, use, kept) => {
    expect(keptFor(CHAINS, use)).toEqual(kept);
  });

  const OPERATORS: Record<string, string> = {
    'Mod/Id.swift': 'public func id<T>(_ x: T) -> T { x }\n',
    'Mod/V.swift': 'public struct V {}\n',
    'Mod/VPlus.swift': 'public func + (l: V, r: V) -> V { l }\n',
    'Mod/W.swift': 'public struct W {}\n',
    'Mod/WPlus.swift': 'public func + (l: W, r: W) -> W { l }\n',
    'Mod/VExt.swift': 'extension V {\n    public static func - (l: V, r: V) -> V { l }\n}\n',
    'Mod/Src.swift': 'public struct Src {\n    public var v = V()\n}\n',
    'Mod/Make.swift': 'public func makeV() -> V { V() }\n',
  };

  it.each([
    [
      'a generic function the importer reaches a value of an unspelled type through',
      'func f(_ s: Src) { _ = id(s.v) + id(s.v) }',
      ['Mod/Id.swift', 'Mod/Src.swift', 'Mod/VExt.swift', 'Mod/VPlus.swift', 'Mod/WPlus.swift'],
    ],
    [
      'a generic function, on an extension overload',
      'func f(_ s: Src) { _ = id(s.v) - id(s.v) }',
      ['Mod/Id.swift', 'Mod/Src.swift', 'Mod/VExt.swift'],
    ],
    [
      'a function with a declared result, which tells the overloads of its type only',
      'func f() { _ = makeV() + makeV() }',
      ['Mod/Make.swift', 'Mod/VExt.swift', 'Mod/VPlus.swift'],
    ],
  ])('keeps the overloads of an operator applied through %s', (_shape, use, kept) => {
    expect(keptFor(OPERATORS, use)).toEqual(kept);
  });

  it('records a result that is a generic parameter of its function as telling nothing', () => {
    const results = declares(
      'func id<T>(_ x: T) -> T { x }\nfunc make() -> V { V() }\nfunc wrap<T>(_ x: T) -> Box<T> { Box() }\n',
    ).results;
    expect([...results].map(([name, types]) => [name, ...list(types)])).toEqual([
      ['id', '?', 'T'],
      ['make', 'V'],
      ['wrap', '?', 'Box', 'T'],
    ]);
  });

  it('records the requirements of a protocol as its members', () => {
    const members = declares(
      'protocol P {\n    func make() -> W\n    var thing: W { get }\n    subscript(i: Int) -> W { get }\n}\n',
    ).members;
    expect([...members].map(([key, types]) => [key, ...list(types)])).toEqual([
      ['P.make', 'W'],
      ['P.subscript', 'W'],
      ['P.thing', 'W'],
    ]);
  });

  const PROTOCOLS: Record<string, string> = {
    'Mod/Widget.swift': 'public struct Widget {\n    public func render() {}\n}\n',
    'Mod/Provider.swift': 'public protocol Provider {\n    func make() -> Widget\n}\n',
    'Mod/Host.swift': 'public struct Host {\n    public var providers: [Provider] = []\n}\n',
    'Mod/Unused.swift': 'public struct Unused {}\n',
  };

  it('keeps the protocol that declares a requirement called through a value of it', () => {
    expect(
      keptFor(PROTOCOLS, 'func f(_ h: Host) { h.providers.map { $0 }[0].make().render() }'),
    ).toEqual(['Mod/Host.swift', 'Mod/Provider.swift', 'Mod/Widget.swift']);
  });

  const CONFIGS: Record<string, string> = {
    'Mod/Cfg.swift': 'public struct Cfg {\n    public init(x: Int) {}\n}\n',
    'Mod/Store.swift':
      'public struct Store {\n    public var list = [Cfg(x: 0)]\n    public var cfg: Cfg = Cfg(x: 0)\n}\n',
    'Mod/Setup.swift': 'public func setup(_ c: Cfg) {}\n',
    'Mod/Unused.swift': 'public struct Unused {}\n',
  };

  it.each([
    [
      'an argument of a standard function',
      'func f(_ s: inout Store) { s.list.append(.init(x: 1)) }',
    ],
    ['an operand', 'func f(_ c: Cfg) -> Bool { c == .init(x: 1) }'],
    ['a closure result', 'func f() { run { .init(x: 1) } }'],
  ])('keeps every file of the module for an implicit `.init(...)` as %s', (_shape, use) => {
    expect(keptFor(CONFIGS, use)).toEqual(Object.keys(CONFIGS).sort(compareCodeUnits));
  });

  it.each([
    [
      'an argument of a function a file declares',
      'func f() { setup(.init(x: 1)) }',
      ['Mod/Cfg.swift', 'Mod/Setup.swift'],
    ],
    [
      'a value assigned to a member declared with a type',
      'func f(_ s: inout Store) { s.cfg = .init(x: 1) }',
      ['Mod/Cfg.swift', 'Mod/Store.swift'],
    ],
    ['an annotated constant', 'func f() { let c: Cfg = .init(x: 1) }', ['Mod/Cfg.swift']],
    ['a declared result', 'func f() -> Cfg { .init(x: 1) }', ['Mod/Cfg.swift']],
  ])('keeps only the type an implicit `.init(...)` is told by, as %s', (_shape, use, kept) => {
    expect(keptFor(CONFIGS, use)).toEqual(kept);
  });

  /** A parsed file whose gathering throws on its root's children, and, with
   *  `lost`, on a walk of its tree too. */
  const failing = (filePath: string, source: string, lost: boolean): ParsedFile => {
    const root = getSwiftParser().parse(source).rootNode as unknown as SyntaxNode;
    recordSwiftNameFacts(
      filePath,
      new Proxy(root, {
        get(target, key) {
          if (key === 'children' || (lost && key === 'walk')) throw new Error('boom');
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    );
    return {
      filePath,
      moduleScope: `scope:${filePath}`,
      captureSideChannel: collectSwiftCaptureSideChannel(filePath),
    } as unknown as ParsedFile;
  };
  const ALIAS_SOURCE = 'public typealias Handle = Resource\n';

  it('reads the aliases of a file whose gathering failed, so a type reached through one is kept', () => {
    const alias = failing('Mod/Alias.swift', ALIAS_SOURCE, false);
    expect(collectSwiftCaptureSideChannel('Mod/Alias.swift')?.nameFacts.unknown).toBe('failure');
    expect(readSwiftNameFacts(alias)?.aliases).toEqual([{ name: 'Handle', of: ['Resource'] }]);
    const files = new Map<string, ParsedFile>([
      ['Mod/Alias.swift', alias],
      [
        'Mod/Resource.swift',
        parsedOf(
          'Mod/Resource.swift',
          'public struct Resource {\n    public static func make() {}\n}\n',
        ),
      ],
      ['Mod/Unrelated.swift', parsedOf('Mod/Unrelated.swift', 'public struct Unrelated {}\n')],
    ]);
    expect(keptOf(files, 'func f() { Handle.make() }')).toEqual([
      'Mod/Alias.swift',
      'Mod/Resource.swift',
    ]);
  });

  it('keeps every file of a module with a file whose aliases are lost, for every importer', () => {
    const files = new Map<string, ParsedFile>([
      ['Mod/Alias.swift', failing('Mod/Alias.swift', ALIAS_SOURCE, true)],
      ['Mod/Resource.swift', parsedOf('Mod/Resource.swift', 'public struct Resource {}\n')],
      ['Mod/Unrelated.swift', parsedOf('Mod/Unrelated.swift', 'public struct Unrelated {}\n')],
    ]);
    expect(readSwiftNameFacts(files.get('Mod/Alias.swift')!)?.aliasesLost).toBe(true);
    expect(keptOf(files, 'func f() { Handle.make() }')).toEqual(
      [...files.keys()].sort(compareCodeUnits),
    );
  });
});
