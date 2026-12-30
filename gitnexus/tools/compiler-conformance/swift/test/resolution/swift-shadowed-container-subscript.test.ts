/**
 * An index on a type the program declares reads that type's own subscript, not
 * the type arguments of the spelling (#4461).
 *
 * `Array<User>` names `Array`. When the module declares its own `Array` whose
 * subscript returns `Address`, `l[0].save()` runs `Address.save` (checked with
 * `swiftc`), so reading `User` off the spelling would record a call the program
 * never makes. The index step therefore looks the container's type name up
 * first: a type the program declares (and the file can see) answers with its
 * subscript's element type, or declines when that is unknown; a type the
 * program does not declare keeps the standard reading.
 *
 * A row lists every CALLS target of `member` from `source`, and every
 * `receiver-unresolved` call drop recorded for `member` in that function. A row
 * with no target and one drop is a call the resolver declines to type.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  getRelationships,
  getResolutionOutcomes,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
} from '../../../support/fixtures.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { NATIVE_INTEGER_WIDTH } from '../../../../../dist/core/ingestion/languages/swift/subscript-eligibility.js';
import { compareCodeUnits } from '../../../../../dist/lib/utils.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';

const PUBLIC_MODELS = `public class User { public init() {}; public func save() {} }
public class Address { public init() {}; public func save() {} }
`;

/** A module-declared Array whose only subscript takes Int8 and returns User. */
const INT8_ARRAY = `import Models

public class Array<T> {
    public subscript(i: Int8) -> User { User() }
}
`;

interface Row {
  /** Name of the function holding the indexed call. */
  readonly source: string;
  readonly targets: readonly string[];
  readonly drops: readonly string[];
  readonly why: string;
  /** Either the compiler-selected target or one unresolved call is sound. */
  readonly mayDecline?: boolean;
}

interface FixtureCase {
  readonly name: string;
  readonly files: Readonly<Record<string, string>>;
  readonly rows: readonly Row[];
}

const MODELS = `class User { func save() {} }
class Address { func save() {} }
class Cell { func save() {} }
`;

function compilerTarget(source: string, owner: string, line: number): Row {
  return {
    source,
    targets: [`Function:main.swift:${owner}.save#0`],
    drops: [`main.swift:${line}`],
    mayDecline: true,
    why: `swiftc selects ${owner}.save`,
  };
}

function requiredTarget(source: string, owner: string): Row {
  return {
    source,
    targets: [`Function:main.swift:${owner}.save#0`],
    drops: [],
    why: `swiftc resolves ${owner}.save`,
  };
}

function compilerRejects(source: string, line: number, why: string): Row {
  return { source, targets: [], drops: [`main.swift:${line}`], why };
}

function reviewFixture(fileName: string, rows: readonly Row[]): FixtureCase {
  const file = new URL(
    `../../../../../test/fixtures/swift-review-subscripts/${fileName}.swift`,
    import.meta.url,
  );
  return { name: fileName, files: { 'main.swift': fs.readFileSync(file, 'utf8') }, rows };
}

const CASES: readonly FixtureCase[] = [
  {
    name: 'a labeled index never borrows the result of an unlabeled overload',
    files: {
      'main.swift': `struct RowValue { func save() {} }
struct ColumnValue { func save() {} }
struct PlainValue { func save() {} }
struct Table {
  subscript(row i: Int) -> RowValue { RowValue() }
  subscript(column i: Int) -> ColumnValue { ColumnValue() }
  subscript(_ i: Int) -> PlainValue { PlainValue() }
}
func byRow(_ value: Table) { value[row: 1].save() }
func byColumn(_ value: Table) { value[column: 1].save() }
func plain(_ value: Table) { value[1].save() }`,
    },
    rows: [
      compilerTarget('byRow', 'RowValue', 9),
      compilerTarget('byColumn', 'ColumnValue', 10),
      requiredTarget('plain', 'PlainValue'),
    ],
  },
  {
    name: 'nested optional wrappers around a declared Array',
    files: {
      'main.swift': `struct Item { func save() {} }
struct Actual { func save() {} }
struct Array<X> { subscript(_ i: Int) -> Actual { Actual() } }
func twice(_ xs: Array<Item>??) { (xs!)![0].save() }
func named(_ xs: Optional<Optional<Array<Item>>>) { (xs!)![0].save() }
func qualified(_ xs: Swift.Optional<Swift.Optional<Array<Item>>>) { (xs!)![0].save() }
func implicitly(_ xs: [Item]!) { xs[0].save() }`,
    },
    rows: [
      requiredTarget('twice', 'Actual'),
      requiredTarget('named', 'Actual'),
      requiredTarget('qualified', 'Actual'),
      requiredTarget('implicitly', 'Item'),
    ],
  },
  {
    name: 'a package Array method across SwiftPM targets',
    files: {
      'Package.swift': `// swift-tools-version:5.9
import PackageDescription
let package = Package(name: "Sample", targets: [
    .target(name: "Lib"),
    .target(name: "App", dependencies: ["Lib"], exclude: ["Excluded.swift"])
])`,
      'Sources/Lib/Lib.swift': 'extension Array { package func save() {} }',
      'Sources/App/Use.swift': 'import Lib\nfunc inside(_ xs: [Int]) { xs.save() }',
      'Sources/App/Excluded.swift': 'import Lib\nfunc excluded(_ xs: [Int]) { xs.save() }',
      'Other.swift': 'import Lib\nfunc outside(_ xs: [Int]) { xs.save() }',
    },
    rows: [
      {
        source: 'inside',
        targets: ['Function:Sources/Lib/Lib.swift:Array.save#0'],
        drops: [],
        why: 'App imports Lib and both targets belong to the same package',
      },
      {
        source: 'excluded',
        targets: [],
        drops: [],
        why: 'SwiftPM explicitly excludes this file from App',
      },
      {
        source: 'outside',
        targets: [],
        drops: [],
        why: 'a file next to the manifest has no SwiftPM target',
      },
    ],
  },
  {
    name: 'separate ranges for each declared subscript',
    files: {
      'main.swift': `struct Product { func save() {} }
struct Row { subscript(_ i: Int8) -> Product { Product() } }
struct Grid { subscript(_ i: Int) -> Row { Row() } }
struct Factory { func next() -> Grid { Grid() } }
func direct(_ grid: Grid) { grid[1000][1].save() }
func produced(_ factory: Factory) { factory.next()[1000][1].save() }
func overflow(_ grid: Grid) { grid[1][1000].save() }
func producedOverflow(_ factory: Factory) { factory.next()[1][1000].save() }`,
    },
    rows: [
      {
        source: 'direct',
        targets: ['Function:main.swift:Product.save#0'],
        drops: [],
        why: '1000 is used for the Int subscript only',
      },
      {
        source: 'produced',
        targets: ['Function:main.swift:Product.save#0'],
        drops: [],
        why: 'a selected producer reads the subscript steps in source order',
      },
      {
        source: 'overflow',
        targets: [],
        drops: ['main.swift:7'],
        why: '1000 overflows the second subscript',
      },
      {
        source: 'producedOverflow',
        targets: [],
        drops: ['main.swift:8'],
        why: 'the second index on a producer must also fit Int8',
      },
    ],
  },
  {
    name: 'internal Array extension requires a testable import of its declaring module',
    files: {
      'Package.swift': swiftPackage({ Coll: [], Use: ['Coll'], Checks: ['Coll'] }),
      'Sources/Coll/Model.swift': 'extension Array { internal func save() {} }',
      'Sources/Use/Caller.swift': 'import Coll\nfunc ordinary(_ xs: [Int]) { xs.save() }',
      'Sources/Checks/Tests.swift':
        '@testable import Coll\nfunc testing(_ xs: [Int]) { xs.save() }',
    },
    rows: [
      {
        source: 'testing',
        targets: ['Function:Sources/Coll/Model.swift:Array.save#0'],
        drops: [],
        why: 'the declaring module is imported for testing',
      },
      {
        source: 'ordinary',
        targets: [],
        drops: [],
        why: 'an ordinary import does not expose internal extension methods',
      },
    ],
  },
  {
    name: 'Optional custom containers use the subscript only after unwrapping',
    files: {
      'main.swift':
        MODELS +
        `struct Grid { subscript(_ i: Int) -> Address { Address() } }
struct Table<T> { subscript(_ i: Int) -> Address { Address() } }
func chained(_ g: Optional<Grid>) { g?[0].save() }
func forced(_ g: Optional<Grid>) { g![0].save() }
func generic(_ g: Optional<Table<User>>) { g?[0].save() }
func explicit(_ g: Swift.Optional<Table<User>>) { g![0].save() }
func qualified(_ g: Swift.Optional<Grid>) { g?[0].save() }
func bare(_ g: Optional<Grid>) { g[0].save() }
func bareGeneric(_ g: Optional<Table<User>>) { g[0].save() }
func guarded(_ g: Optional<Table<User>>) { if let g = g { g[0].save() } }`,
    },
    rows: [
      requiredTarget('chained', 'Address'),
      requiredTarget('forced', 'Address'),
      requiredTarget('generic', 'Address'),
      requiredTarget('explicit', 'Address'),
      requiredTarget('qualified', 'Address'),
      compilerRejects('bare', 11, 'the receiver requires unwrapping'),
      compilerRejects('bareGeneric', 12, 'the receiver requires unwrapping'),
      requiredTarget('guarded', 'Address'),
    ],
  },
  {
    name: 'Optional shadowing changes which custom container owns the subscript',
    files: {
      'Wrapper.swift': 'struct Optional<T> { subscript(_ i: Int) -> Address { Address() } }',
      'main.swift':
        MODELS +
        `struct Grid { subscript(_ i: Int) -> User { User() } }
func nominal(_ g: Optional<Grid>) { g[0].save() }
func wrongChain(_ g: Optional<Grid>) { g?[0].save() }
func standard(_ g: Swift.Optional<Grid>) { g?[0].save() }
func intrinsic(_ g: Grid?) { g![0].save() }
func invalid(_ g: Grid?) { g[0].save() }`,
    },
    rows: [
      requiredTarget('nominal', 'Address'),
      compilerRejects('wrongChain', 6, 'the declared Optional is a struct'),
      requiredTarget('standard', 'User'),
      requiredTarget('intrinsic', 'User'),
      compilerRejects('invalid', 9, 'the receiver requires unwrapping'),
    ],
  },
  {
    name: 'direct subscript on a nominal Optional declared in a sibling file',
    files: {
      'Model.swift': 'struct Optional<T> { subscript(_ i: Int) -> Address { Address() } }',
      'main.swift':
        MODELS +
        `func custom(_ items: Optional<[User]>) { items[0].save() }
func invalidChain(_ items: Optional<[User]>) { items?[0].save() }
func invalidRange(_ items: Optional<[User]>) { items[0..<1].save() }
func intrinsic(_ items: [User]?) { items?[0].save() }`,
    },
    rows: [
      requiredTarget('custom', 'Address'),
      compilerRejects('invalidChain', 5, 'the nominal wrapper is not optional'),
      compilerRejects('invalidRange', 6, 'the subscript requires Int'),
      requiredTarget('intrinsic', 'User'),
    ],
  },
  {
    name: 'Array extension methods with explicit effects',
    files: {
      'main.swift': `extension Array { @discardableResult func save() async throws -> Int { count } }
func validEffects(_ a:[Int]) async throws { try await a.save() }
func missingEffects(_ a:[Int]) { a.save() }
func missingTry(_ a:[Int]) async { await a.save() }
func missingAwait(_ a:[Int]) throws { try a.save() }`,
    },
    rows: [
      requiredTarget('validEffects', 'Array'),
      // Array is known in all three calls. Missing effects disqualify the method.
      ...['missingEffects', 'missingTry', 'missingAwait'].map((source) => ({
        source,
        targets: [],
        drops: [],
        why: 'the call lacks a required effect',
      })),
    ],
  },
  {
    name: 'discardableResult on an ordinary Array extension',
    files: {
      'main.swift': `extension Array { @discardableResult func save() -> Int { count } }
func discarded(_ a:[Int]) { a.save() }`,
    },
    rows: [requiredTarget('discarded', 'Array')],
  },
  {
    name: 'parentheses preserve optional container and element requirements',
    files: {
      'main.swift': `struct Item {func save() {}}
func missingContainer(_ items: [Item]?) { ((items))[0].save() }
func validContainer(_ items: [Item]?) { (items)?[0].save() }
func missingElement(_ items: [Item?]) { (items)[0].save() }
func validElement(_ items: [Item?]) { (items)[0]?.save() }`,
    },
    rows: [
      compilerRejects('missingContainer', 2, 'the optional container requires an unwrap'),
      requiredTarget('validContainer', 'Item'),
      compilerRejects('missingElement', 4, 'the optional element requires an unwrap'),
      requiredTarget('validElement', 'Item'),
    ],
  },
  {
    name: 'a conditional call shadows its parameter only where the binding succeeds',
    files: {
      'main.swift': `struct Outside { func save() -> String { "outer" } }
struct Inside { func save() -> String { "inner" } }
func load(_ enabled: Bool) -> Inside? { enabled ? Inside() : nil }
func ifScope(_ item: Outside, _ enabled: Bool) -> String {
  if let item = load(enabled) { return item.save() }
  return item.save()
}
func guardScope(_ item: Outside, _ enabled: Bool) -> String {
  guard let item = load(enabled) else { return item.save() }
  return item.save()
}`,
    },
    rows: ['ifScope', 'guardScope'].map((source) => ({
      source,
      targets: ['Function:main.swift:Inside.save#0', 'Function:main.swift:Outside.save#0'],
      drops: [],
      why: 'the successful binding calls Inside.save and the failure path calls Outside.save',
    })),
  },
  {
    name: 'a positional operand cannot skip a preceding unlabeled default',
    files: {
      'main.swift': `struct First { func save() {} }
struct Second { func save() {} }
struct Grid {
    subscript(_ first: Int = 0, _ required: Int8) -> Second { Second() }
    subscript(_ only: Int8) -> First { First() }
}
func useGrid(_ grid: Grid) { grid[0].save() }`,
    },
    rows: [requiredTarget('useGrid', 'First')],
  },
  {
    name: 'the SDK import preserves the standard Array and a decomposed generic shadows a nominal',
    files: {
      'main.swift': `import Foundation
struct Item { func save() {} }
struct Cafe\u0301 { func save() {} }
func fromFoundation(_ values: Array<Item>) { values[0].save() }
func fromGeneric<Cafe\u0301>(_ values: Array<Cafe\u0301>) { values[0].save() }
`,
    },
    rows: [
      requiredTarget('fromFoundation', 'Item'),
      compilerRejects('fromGeneric', 5, 'an unconstrained generic has no save member'),
    ],
  },
  {
    name: 'subscript result local to another function',
    files: {
      'main.swift': `func helper() { struct Product { func save() {} } }
struct Table { subscript(_ i: Int) -> Product { fatalError() } }
func check(_ table: Table) { table[0].save() }`,
    },
    rows: [
      compilerRejects(
        'check',
        3,
        'swiftc cannot find the function-local Product at the subscript declaration',
      ),
    ],
  },
  {
    name: 'private nested result outside its declaring type in the same file',
    files: {
      'main.swift': `struct Vault { private struct Product { func save() {} } }
struct Table { fileprivate subscript(_ i: Int) -> Vault.Product { fatalError() } }
func exposed(_ table: Table) { table[0].save() }`,
    },
    rows: [compilerRejects('exposed', 3, 'swiftc rejects the private return type outside Vault')],
  },
  {
    name: 'fileprivate return types in their own declaring files',
    files: Object.fromEntries(
      ['A', 'B'].map((name) => [
        `${name}.swift`,
        `fileprivate struct Product { func save() -> String { "${name}" } }
fileprivate struct Table${name} { subscript(_ i: Int) -> Product { Product() } }
fileprivate func check${name}(_ table: Table${name}) -> String { table[0].save() }`,
      ]),
    ),
    rows: ['A', 'B'].map((name) => ({
      source: `check${name}`,
      targets: [`Function:${name}.swift:Product.save#0`],
      drops: [],
      why: 'the subscript names its own file’s Product; swiftc runs A and B respectively',
    })),
  },
  ...[['A.swift'], ['A.swift', 'B.swift']].map((declarations) => ({
    name: `fileprivate subscript result declared in ${declarations.join(' and ')}`,
    files: {
      ...Object.fromEntries(
        declarations.map((file) => [file, 'fileprivate struct Product { func save() {} }']),
      ),
      'Use.swift': `struct Table { subscript(_ i: Int) -> Product { fatalError() } }
func check(_ table: Table) { table[0].save() }`,
    },
    rows: [
      {
        source: 'check',
        targets: [],
        drops: ['Use.swift:2'],
        why: 'swiftc rejects the subscript return because its fileprivate type is inaccessible in Use.swift',
      },
    ],
  })),
  ...[
    {
      name: 'public root and nested type',
      header: 'import Coll',
      root: 'public',
      nested: 'public',
      visible: true,
    },
    {
      name: 'a generic parameter confined to an unrelated function',
      header: 'import Coll\nfunc unrelated<Shelf>(_ value: Shelf) {}',
      root: 'public',
      nested: 'public',
      visible: true,
    },
    {
      name: 'an enclosing generic parameter hiding the imported root',
      header:
        'import Coll\nprotocol Owner { associatedtype Table: Collection where Table.Index == Int, Table.Element == Wrong }',
      signature: 'check<Shelf: Owner>(_ value: Shelf.Table, _: Shelf)',
      root: 'public',
      nested: 'public',
      visible: false,
    },
    { name: 'missing module import', header: '', root: 'public', nested: 'public', visible: false },
    {
      name: 'internal enclosing type',
      header: 'import Coll',
      root: 'internal',
      nested: 'public',
      visible: false,
    },
    {
      name: 'internal nested type',
      header: 'import Coll',
      root: 'public',
      nested: 'internal',
      visible: false,
    },
  ].map(({ name, header, signature = 'check(_ value: Shelf.Table)', root, nested, visible }) => ({
    name: 'nested table imported from a separate target with ' + name,
    files: {
      'Package.swift': swiftPackage({ Coll: [], Use: ['Coll'] }),
      'Sources/Coll/Model.swift': `public struct Entry { public func save() {} }
public struct Wrong { public func save() {} }
public struct Table { public subscript(_ i: Int) -> Wrong { Wrong() } }
${root} struct Shelf {
    ${nested} struct Table { public subscript(_ i: Int) -> Entry { Entry() } }
}`,
      'Sources/Use/Caller.swift': `${header}
func ${signature} { value[0].save() }`,
    },
    rows: [
      {
        source: 'check',
        targets: visible ? ['Function:Sources/Coll/Model.swift:Entry.save#0'] : [],
        drops: visible ? [] : ['Sources/Use/Caller.swift:' + (header.split('\n').length + 1)],
        why: 'both names in Shelf.Table must be visible in the caller module',
      },
    ],
  })),
  {
    name: 'a package nested type declared in an extension is visible from its sibling target',
    files: {
      'Package.swift': swiftPackage({ Coll: [], Use: ['Coll'] }),
      'Sources/Coll/Model.swift': `public struct Good { public func save() {} }
package struct Shelf {}
extension Shelf {
  package struct Table { package subscript(_ i: Int) -> Good { Good() } }
}`,
      'Sources/Use/Caller.swift':
        'import Coll\nfunc check(_ value: Shelf.Table) { value[0].save() }',
    },
    rows: [
      {
        source: 'check',
        targets: ['Function:Sources/Coll/Model.swift:Good.save#0'],
        drops: [],
        why: 'the extension adds a package member to the package-visible Shelf',
      },
    ],
  },
  {
    name: 'a package-access nested table in a different target of its own package',
    files: {
      'Package.swift': swiftPackage({ Coll: [], Use: ['Coll'] }),
      'Sources/Coll/Model.swift': `public struct Good { public func save() {} }
public struct Bad { public func save() {} }
public struct Table { public subscript(_ i: Int) -> Bad { Bad() } }
public enum Shelf { package struct Table { package subscript(_ i: Int) -> Good { Good() } } }
`,
      'Sources/Use/Caller.swift': `import Coll
func check(_ value: Shelf.Table) { value[0].save() }
`,
    },
    rows: [
      {
        source: 'check',
        targets: ['Function:Sources/Coll/Model.swift:Good.save#0'],
        drops: [],
        why: 'the package nested table is visible and the top-level homonym is separate',
      },
    ],
  },
  {
    name: 'package subscript across targets',
    files: {
      'Package.swift': `// swift-tools-version: 5.9
import PackageDescription
let package = Package(name: "Fixture", targets: [.target(name: "Coll"), .target(name: "Use", dependencies: ["Coll"])])
`,
      'Sources/Coll/Model.swift': `public struct Good { public init() {}; public func save() -> String { "good" } }
public struct Bad { public init() {}; public func save() -> String { "bad" } }
public struct Table {
    public init() {}
    package subscript(_ i: Int) -> Good { Good() }
    public subscript(_ i: Int8) -> Bad { Bad() }
}
`,
      'Sources/Use/Caller.swift': `import Coll
func check(_ t: Table) -> String { t[0].save() }
`,
    },
    rows: [
      {
        source: 'check',
        targets: ['Function:Sources/Coll/Model.swift:Good.save#0'],
        drops: [],
        why: 'the package-visible Int overload wins in another target of the same Swift package',
      },
    ],
  },
  {
    name: 'package Array across targets',
    files: {
      'Package.swift': `// swift-tools-version: 5.9
import PackageDescription
let package = Package(name: "Sample", targets: [.target(name: "Models", dependencies: []), .target(name: "Coll", dependencies: ["Models"]), .executableTarget(name: "App", dependencies: ["Models", "Coll"])])
`,
      'Sources/App/main.swift': `import Models
import Coll
func observe(_ t: Array<Bad>) { t[0].save() }
observe(Array<Bad>())
`,
      'Sources/Coll/Coll.swift': `import Models
public struct Marker {}
package struct Array<T> {
    public init() {}
    package subscript(_ i: Int) -> Good { Good() }
}
`,
      'Sources/Models/Models.swift': `public struct Bad { public init() {}
    public func save() { print("Bad") } }
public struct Good { public init() {}
    public func save() { print("Good") } }
`,
    },
    rows: [
      {
        source: 'observe',
        targets: ['Function:Sources/Models/Models.swift:Good.save#0'],
        drops: [],
        why: 'the app and package Array share a SwiftPM manifest and its package Int subscript is accessible',
      },
    ],
  },
  {
    name: 'overload results in their declaring scopes',
    files: {
      'main.swift': `class Product { func save() -> String { "product" } }
class Base {
    subscript(_ i: Int) -> Product { Product() }
}
class Derived: Base {
    override subscript(_ i: Int) -> Product { Product() }
}
func overridden(_ b: Derived) -> String { b[0].save() }
struct Both {
    subscript(_ i: Int8) -> Product { Product() }
    subscript(_ i: Int) -> Product { Product() }
}
func sameResult(_ b: Both) -> String { b[0].save() }
class Root {
    struct Result { func save() -> String { "root" } }
    subscript(_ i: Int) -> Result { Result() }
}
class Leaf: Root {
    struct Result { func save() -> String { "leaf" } }
    subscript(_ i: Int8) -> Result { Result() }
}
func distinctResults(_ b: Leaf) -> String { b[0].save() }
`,
    },
    rows: [
      requiredTarget('overridden', 'Product'),
      requiredTarget('sameResult', 'Product'),
      requiredTarget('distinctResults', 'Root.Result'),
    ],
  },
  {
    name: 'equally preferred integer overloads',
    files: {
      'main.swift': `struct Product { func save() {} }
struct Ambiguous {
    subscript(_ i: Int8) -> Product { Product() }
    subscript(_ i: UInt8) -> Product { Product() }
}
func ambiguous(_ b: Ambiguous) { b[0].save() }
`,
    },
    rows: [compilerRejects('ambiguous', 6, 'Int8 and UInt8 are equally preferred at this literal')],
  },
  {
    name: 'proven subscript result and isolation',
    files: {
      'main.swift': `struct Good { func save() -> String { "good" } }
struct Product { func save() -> String { "wrong" } }
class Base {
    struct Product { func save() -> String { "nested" } }
    subscript(_ i: Int) -> Product { Product() }
}
func knownResult(_ b: Base) -> String { b[0].save() }
actor Box {
    nonisolated subscript(_ i: Int) -> Good { Good() }
}
func nonisolatedGetter(_ b: Box) -> String { b[0].save() }
`,
    },
    rows: [
      {
        source: 'knownResult',
        targets: ['Function:main.swift:Base.Product.save#0'],
        drops: [],
        why: 'the single return name is resolved inside Base',
      },
      {
        source: 'nonisolatedGetter',
        targets: ['Function:main.swift:Good.save#0'],
        drops: [],
        why: 'a nonisolated getter is callable outside its actor',
      },
    ],
  },
  {
    name: 'integer literal subscript selection',
    files: {
      'main.swift': `struct Bad { func save() -> String { "bad" } }
struct Good { func save() -> String { "good" } }
protocol Lookup {}
extension Lookup { subscript(_ i: Int) -> Good { Good() } }
class Parent {}
extension Parent: Lookup {}
class Derived: Parent { subscript(_ i: Int8) -> Bad { Bad() } }
func signedOperand(_ t: Derived) -> String { t[0].save() }

struct Single { subscript(_ i: Int8) -> Good { Good() } }
func fits(_ t: Single) -> String { t[127].save() }

func overflow(_ t: Single) { t[128].save() }
`,
    },
    rows: [
      compilerTarget('signedOperand', 'Good', 8),
      {
        source: 'fits',
        targets: ['Function:main.swift:Good.save#0'],
        drops: [],
        why: '127 fits the only Int8 subscript',
      },
      compilerRejects('overflow', 13, 'swiftc rejects 128 for the only Int8 subscript'),
    ],
  },
  {
    name: 'integer literal that overflows a narrower overload',
    files: {
      'main.swift': `struct Bad { func save() -> String { "bad" } }
struct Good { func save() -> String { "good" } }
struct Mixed { subscript(_ i: Int) -> Good { Good() }; subscript(_ i: Int8) -> Bad { Bad() } }
func wide(_ t: Mixed) -> String { t[200].save() }
func narrow(_ t: Mixed) -> String { t[100].save() }
struct Pair { subscript(_ i: Int8) -> Bad { Bad() }; subscript(_ i: UInt8) -> Good { Good() } }
func ambiguous(_ t: Pair) -> String { t[200].save() }
print(wide(Mixed()), narrow(Mixed()))
`,
    },
    rows: [
      {
        source: 'wide',
        targets: ['Function:main.swift:Good.save#0'],
        drops: [],
        why: 'swiftc prints good: 200 does not fit Int8, but the Int overload wins either way',
      },
      {
        source: 'narrow',
        targets: ['Function:main.swift:Good.save#0'],
        drops: [],
        why: 'swiftc prints good: the Int overload outranks Int8 for a literal',
      },
      compilerRejects('ambiguous', 7, 'swiftc: ambiguous use of subscript for Int8 and UInt8'),
    ],
  },
  {
    name: 'scoped imports, re-exports and access to a nominal Array',
    files: {
      'Package.swift': swiftPackage({
        Models: [],
        Coll: ['Models'],
        Hidden: ['Models'],
        Facade: ['Coll'],
        ScopedUse: ['Coll', 'Models'],
        HiddenUse: ['Hidden', 'Models'],
        FacadeUse: ['Facade', 'Models'],
      }),
      'Sources/Models/Models.swift': PUBLIC_MODELS,
      'Sources/Coll/Coll.swift': `import Models
public struct Marker {}
public struct Array<T> { public subscript(_ i: Int) -> Address { Address() } }
`,
      'Sources/Hidden/Hidden.swift': `import Models
internal struct Array<T> { public subscript(_ i: Int) -> Address { Address() } }
`,
      'Sources/Facade/Facade.swift': '@_exported import Coll',
      'Sources/ScopedUse/Use.swift': `import Models
import struct Coll.Marker
func scopedArray(_ t: Array<User>) { t[0].save() }
`,
      'Sources/HiddenUse/Use.swift': `import Models
import Hidden
func internalArray(_ t: Array<User>) { t[0].save() }
`,
      'Sources/FacadeUse/Use.swift': `import Models
import Facade
func reexportedArray(_ t: Array<User>) { t[0].save() }
`,
    },
    rows: [
      {
        source: 'scopedArray',
        targets: ['Function:Sources/Models/Models.swift:User.save#0'],
        drops: [],
        why: 'the scoped import names Marker alone',
      },
      {
        source: 'internalArray',
        targets: ['Function:Sources/Models/Models.swift:User.save#0'],
        drops: [],
        why: 'an internal declaration cannot shadow a type in another module',
      },
      {
        source: 'reexportedArray',
        targets: ['Function:Sources/Models/Models.swift:Address.save#0'],
        drops: [],
        why: 'the facade re-exports the collection with an Address subscript',
      },
    ],
  },
  ...[
    {
      name: 'fileprivate in a sibling',
      other: 'fileprivate struct Array<T> { subscript(_ i: Int) -> Address { Address() } }',
      before: '',
    },
    {
      name: 'inside an unrelated function',
      before:
        'func elsewhere() { struct Array<T> { subscript(_ i: Int) -> Address { Address() } } }',
    },
    {
      name: 'nested under an extension',
      before:
        'struct Holder {}\nextension Holder { struct Array<T> { subscript(_ i: Int) -> Address { Address() } } }',
    },
    {
      name: 'in an inactive conditional',
      before: '#if false\nstruct Array<T> { subscript(_ i: Int) -> Address { Address() } }\n#endif',
    },
  ].map(
    ({ name, before, other }): FixtureCase => ({
      name: `Array declared ${name}`,
      files: {
        'Models.swift': MODELS,
        ...(other === undefined ? {} : { 'Other.swift': other }),
        'Use.swift': `${before}\nfunc standardAfterHiddenType(_ t: Array<User>) { t[0].save() }`,
      },
      rows: [
        {
          source: 'standardAfterHiddenType',
          targets: ['Function:Models.swift:User.save#0'],
          drops: [],
          why: 'the caller sees the standard Array and User.save',
        },
      ],
    }),
  ),
  {
    name: 'compiler-accepted subscript selection',
    files: {
      'main.swift': `struct Bad { func save() -> String { "bad" } }
struct Good { func save() -> String { "good" } }
struct DefaultTable {
    subscript(_ s: String) -> Bad { Bad() }
    subscript(_ i: Int, _ j: Int = 0) -> Good { Good() }
}
func defaultArgument(_ t: DefaultTable) -> String { t[0].save() }

struct VariadicTable {
    subscript(_ s: String) -> Bad { Bad() }
    subscript(_ n: Int, _ others: Int...) -> Good { Good() }
}
func variadicArgument(_ t: VariadicTable) -> String { t[0].save() }

struct PrivateTable {
    private subscript(_ i: Int) -> Bad { Bad() }
    subscript(_ i: Int, _ j: Int = 0) -> Good { Good() }
}
func privateOverload(_ t: PrivateTable) -> String { t[0].save() }

class Base {
    struct Product { func save() -> String { "base" } }
    subscript(_ i: Int) -> Product { Product() }
}
class Derived: Base {
    struct Product { func save() -> String { "derived" } }
    subscript(_ s: String) -> Product { Product() }
}
func inheritedResult(_ t: Derived) -> String { t[0].save() }

struct Element { func save() -> String { "element" } }
struct Bag<T> {
    typealias Element = T
    let value: T
    subscript(_ i: Int) -> Element { value }
}
func aliasedResult(_ b: Bag<Good>) -> String { b[0].save() }

struct Bin { subscript(_ i: Int) -> Bad { Bad() } }
enum Other { struct Bin { subscript(_ i: Int) -> Good { Good() } } }
struct Store {
    let bin: Other.Bin = Other.Bin()
    func qualifiedProperty() -> String { bin[0].save() }
}

struct ViaAlias { subscript(_ i: Int8) -> Bad { Bad() } }
typealias Alias = ViaAlias
extension Alias { subscript(_ i: Int) -> Good { Good() } }
func aliasedExtension(_ t: ViaAlias) -> String { t[0].save() }

struct Escaped { subscript(_ i: Int8) -> Bad { Bad() } }
extension \`Escaped\` { subscript(_ i: Int) -> Good { Good() } }
func escapedExtension(_ t: Escaped) -> String { t[0].save() }

protocol Lookup {}
extension Lookup { subscript(_ i: Int) -> Good { Good() } }
struct Conforming { subscript(_ s: String) -> Bad { Bad() } }
extension Conforming: Lookup {}
func addedConformance(_ t: Conforming) -> String { t[0].save() }

class Parent {}
extension Parent: Lookup {}
class Child: Parent { subscript(_ s: String) -> Bad { Bad() } }
func inheritedConformance(_ t: Child) -> String { t[0].save() }

struct Conditional {
#if false
    subscript(_ i: Int) -> Bad { Bad() }
#endif
}
extension Conditional: Lookup {}
func conditionalOverload(_ t: Conditional) -> String { t[0].save() }

struct Single { subscript(_ i: Int) -> Good { Good() } }
func concrete(_ t: Single) -> String { t[0].save() }
`,
    },
    rows: [
      requiredTarget('defaultArgument', 'Good'),
      requiredTarget('variadicArgument', 'Good'),
      requiredTarget('privateOverload', 'Good'),
      requiredTarget('inheritedResult', 'Base.Product'),
      compilerTarget('aliasedResult', 'Good', 37),
      compilerTarget('qualifiedProperty', 'Good', 43),
      compilerTarget('aliasedExtension', 'Good', 49),
      compilerTarget('escapedExtension', 'Good', 53),
      compilerTarget('addedConformance', 'Good', 59),
      compilerTarget('inheritedConformance', 'Good', 64),
      compilerTarget('conditionalOverload', 'Good', 72),
      {
        source: 'concrete',
        targets: ['Function:main.swift:Good.save#0'],
        drops: [],
        why: 'a single applicable declaration returns Good',
      },
    ],
  },
  {
    name: 'compiler-rejected subscript selection',
    files: {
      'main.swift': `struct Bad { func save() -> String { "bad" } }
struct Good { func save() -> String { "good" } }
struct StringOnly { subscript(_ s: String) -> Bad { Bad() } }
func stringOnly(_ t: StringOnly) -> String { t[0].save() }

struct Constrained<T> { subscript(_ i: Int) -> Bad where T == Int { Bad() } }
func wrongConstraint(_ t: Constrained<Double>) -> String { t[0].save() }

actor Isolated { subscript(_ i: Int) -> Good { Good() } }
func isolated(_ t: Isolated) -> String { t[0].save() }

struct Asynchronous { subscript(_ i: Int) -> Good { get async { Good() } } }
func missingAwait(_ t: Asynchronous) -> String { t[0].save() }

struct Throwing { subscript(_ i: Int) -> Good { get throws { Good() } } }
func missingTry(_ t: Throwing) -> String { t[0].save() }

struct PrivateOnly { private subscript(_ i: Int) -> Bad { Bad() } }
func inaccessible(_ t: PrivateOnly) -> String { t[0].save() }

@MainActor struct MainIsolated { subscript(_ i: Int) -> Good { Good() } }
func mainIsolated(_ t: MainIsolated) -> String { t[0].save() }
`,
    },
    rows: [
      compilerRejects('stringOnly', 4, 'integer literal does not satisfy the String operand'),
      compilerRejects('wrongConstraint', 7, 'Double does not meet the Int constraint'),
      compilerRejects('isolated', 10, 'actor-isolated access requires isolation'),
      compilerRejects('missingAwait', 13, 'the getter is asynchronous'),
      compilerRejects('missingTry', 16, 'the getter throws'),
      compilerRejects('inaccessible', 19, 'the subscript is private'),
      compilerRejects('mainIsolated', 22, 'the owner is isolated to the main actor'),
    ],
  },
  {
    name: 'one module',
    files: {
      'Models.swift': MODELS,
      'Shadow.swift': `class Array<T> {
    subscript(i: Int) -> Address { Address() }
}

func dShadow(l: Array<User>) {
    l[0].save()
}

func dShadowOptional(l: Array<User>?) {
    l?[0].save()
}

func dSugar(l: [User]) {
    l[0].save()
}

func dQualifiedStandard(l: Swift.Array<User>) {
    l[0].save()
}

func dShadowRebound(l: Array<User>) {
    let l = [Cell()]
    l[0].save()
}

func dShadowForRebound(l: Array<User>) {
    for l in [[Cell()]] { l[0].save() }
}

func dShadowGuard(_ l: Array<User>?) {
    guard let l = l else { return }
    l[0].save()
}

func dShadowIfLetShorthand(_ l: Array<User>?) {
    if let l { l[0].save() }
}
`,
      'Indexers.swift': `class Table {
    subscript(i: Int) -> Cell { Cell() }
}

class SubTable: Table {}

class Grid<T> {
    subscript(i: Int) -> T { fatalError() }
}

class Multi {
    subscript(i: Int) -> Cell { Cell() }
    subscript(s: String) -> Address { Address() }
}

class Holder {}

extension Holder {
    subscript(i: Int) -> Cell { Cell() }
}

func dTable(t: Table) {
    t[0].save()
}

func dInherited(t: SubTable) {
    t[0].save()
}

func dGenericElement(g: Grid<User>) {
    g[0].save()
}

func dOverloaded(m: Multi) {
    m[0].save()
}

func dExtensionSubscript(h: Holder) {
    h[0].save()
}

class Derived: Table {
    subscript(s: String) -> Address { Address() }
}

func dInheritedOverload(d: Derived) {
    d[0].save()
}

class Mixed {
    subscript(s: String) -> Cell { Cell() }
}

extension Mixed {
    subscript(i: Int) -> Address { Address() }
}

func dExtensionOverload(m: Mixed) {
    m[0].save()
}

func dTableRebound(t: Table) {
    let t = [User()]
    t[0].save()
}

func dTableGuard(_ t: Table?) {
    guard let t = t else { return }
    t[0].save()
}
`,
    },
    rows: [
      {
        source: 'dShadow',
        targets: ['Function:Models.swift:Address.save#0'],
        drops: [],
        why: 'the reported case: the module-declared Array subscript returns Address',
      },
      {
        source: 'dShadowOptional',
        targets: ['Function:Models.swift:Address.save#0'],
        drops: [],
        why: 'an optional container reaches the same subscript through `?[`',
      },
      {
        source: 'dSugar',
        targets: ['Function:Models.swift:User.save#0'],
        drops: [],
        why: '`[User]` is the standard array whatever the module declares',
      },
      {
        source: 'dQualifiedStandard',
        targets: ['Function:Models.swift:User.save#0'],
        drops: [],
        why: '`Swift.Array` is never the module type: its written spelling is read for the standard element (swiftc runs User.save)',
      },
      {
        source: 'dShadowRebound',
        targets: ['Function:Models.swift:Cell.save#0'],
        drops: [],
        why: 'the local array literal contains a Cell and shadows the parameter',
      },
      {
        source: 'dShadowForRebound',
        targets: ['Function:Models.swift:Cell.save#0'],
        drops: [],
        why: 'each loop element is a standard array containing a Cell',
      },
      {
        source: 'dShadowGuard',
        targets: ['Function:Models.swift:Address.save#0'],
        drops: [],
        why: '`guard let l = l` unwraps the same value, so the module Array subscript still answers',
      },
      {
        source: 'dShadowIfLetShorthand',
        targets: ['Function:Models.swift:Address.save#0'],
        drops: [],
        why: 'the Swift 5.7 shorthand `if let l` unwraps the same value, so the module Array subscript still answers',
      },
      {
        source: 'dTableRebound',
        targets: ['Function:Models.swift:User.save#0'],
        drops: [],
        why: 'the local array of User shadows the Table parameter',
      },
      {
        source: 'dTableGuard',
        targets: ['Function:Models.swift:Cell.save#0'],
        drops: [],
        why: '`guard let t = t` unwraps the same Table, so its subscript still answers Cell',
      },
      {
        source: 'dTable',
        targets: ['Function:Models.swift:Cell.save#0'],
        drops: [],
        why: 'a non-generic class indexes to its subscript element',
      },
      {
        source: 'dInherited',
        targets: ['Function:Models.swift:Cell.save#0'],
        drops: [],
        why: 'an inherited subscript is found through the superclass',
      },
      {
        source: 'dGenericElement',
        targets: [],
        drops: ['Indexers.swift:31'],
        why: 'a subscript returning a type parameter is not read off the spelling',
      },
      {
        source: 'dOverloaded',
        targets: ['Function:Models.swift:Cell.save#0'],
        drops: [],
        why: 'the Int operand selects the compatible subscript; the String subscript cannot compete',
      },
      {
        source: 'dExtensionSubscript',
        targets: ['Function:Models.swift:Cell.save#0'],
        drops: [],
        why: 'the selected extension subscript returns Cell',
      },
      {
        source: 'dInheritedOverload',
        targets: ['Function:Models.swift:Cell.save#0'],
        drops: [],
        why: 'the Int operand selects the compatible subscript; the String subscript cannot compete',
      },
      {
        source: 'dExtensionOverload',
        targets: ['Function:Models.swift:Address.save#0'],
        drops: [],
        why: 'an integer literal selects the extension subscript returning Address',
      },
    ],
  },
  {
    name: 'SwiftPM targets',
    files: {
      'Package.swift': `// swift-tools-version:5.7
import PackageDescription

let package = Package(
    name: "Shadow",
    targets: [
        .target(name: "Models"),
        .target(name: "Coll", dependencies: ["Models"]),
        .target(name: "App", dependencies: ["Models", "Coll"]),
        .target(name: "Plain", dependencies: ["Models"]),
        .target(name: "Coll2", dependencies: ["Models"]),
        .target(name: "Both", dependencies: ["Models", "Coll", "Coll2"]),
    ]
)
`,
      'Sources/Models/Models.swift': `public class User { public init() {}; public func save() {} }
public class Address { public init() {}; public func save() {} }
`,
      'Sources/Coll/Array.swift': `import Models

public class Array<T> {
    public subscript(i: Int) -> Address { Address() }
}
`,
      'Sources/App/App.swift': `import Models
import Coll

func dImported(l: Array<User>) {
    l[0].save()
}

func dQualifiedModule(l: Coll.Array<User>) {
    l[0].save()
}
`,
      'Sources/Coll2/Array.swift': `import Models

public class Array<T> {
    public subscript(i: Int) -> User { User() }
}
`,
      'Sources/Both/Both.swift': `import Models
import Coll
import Coll2

func dTwoImported(l: Array<User>) {
    l[0].save()
}
`,
      'Sources/Plain/Plain.swift': `import Models

func dNotImported(l: Array<User>) {
    l[0].save()
}

func dNotImportedSugar(l: [User]) {
    l[0].save()
}
`,
    },
    rows: [
      {
        source: 'dImported',
        targets: ['Function:Sources/Models/Models.swift:Address.save#0'],
        drops: [],
        why: '`import Coll` makes Coll.Array the Array this file names',
      },
      {
        source: 'dQualifiedModule',
        targets: ['Function:Sources/Models/Models.swift:Address.save#0'],
        drops: [],
        why: '`Coll.Array<User>` names the Coll type, so its own subscript answers (swiftc runs Address.save)',
      },
      {
        source: 'dNotImported',
        targets: ['Function:Sources/Models/Models.swift:User.save#0'],
        drops: [],
        why: 'without `import Coll` the name is the standard Array, whose written `Array<User>` gives the element (swiftc runs User.save), never the unimported Coll subscript',
      },
      {
        source: 'dNotImportedSugar',
        targets: ['Function:Sources/Models/Models.swift:User.save#0'],
        drops: [],
        why: 'the standard array keeps its element',
      },
      {
        source: 'dTwoImported',
        targets: [],
        drops: ['Sources/Both/Both.swift:6'],
        why: 'two imported modules declare Array, so neither subscript nor the spelling is trusted',
      },
    ],
  },
  {
    name: 'nested Array',
    files: {
      'Models.swift': MODELS,
      'Nested.swift': `enum Outer {
    class Array<T> {
        subscript(i: Int) -> Address { Address() }
    }

    static func dNestedInside(l: Array<User>) {
        l[0].save()
    }
}

func dNestedElsewhere(l: Array<User>) {
    l[0].save()
}
`,
    },
    rows: [
      {
        source: 'dNestedInside',
        targets: ['Function:Models.swift:Address.save#0'],
        drops: [],
        why: 'inside Outer, a bare `Array` is `Outer.Array`',
      },
      {
        source: 'dNestedElsewhere',
        targets: ['Function:Models.swift:User.save#0'],
        drops: [],
        why: 'outside Outer, swiftc resolves Array<User> to the standard array and calls User.save',
      },
    ],
  },
  {
    // The Swift grammar parses struct, enum, actor and extension bodies as a
    // `class_declaration` too; a protocol is a `protocol_declaration`.
    name: 'value types, protocols and Unicode names',
    files: {
      'Models.swift': MODELS,
      'ValueTypes.swift': `struct Table {
    subscript(_ i: Int) -> Cell { Cell() }
}

enum Rows {
    case only
    subscript(_ i: Int) -> Cell { Cell() }
}

struct Array<T> {
    subscript(i: Int) -> Address { Address() }
}

struct Box<T> {
    subscript(_ i: Int) -> T { fatalError() }
}

struct Pair {
    subscript(_ i: Int) -> Cell { Cell() }
    subscript(_ s: String) -> Address { Address() }
}

protocol Indexable {
    subscript(_ i: Int) -> Cell { get }
}

func dStruct(t: Table) {
    t[0].save()
}

func dEnum(r: Rows) {
    r[0].save()
}

func dStructShadow(l: Array<User>) {
    l[0].save()
}

func dStructShadowSugar(l: [User]) {
    l[0].save()
}

func dStructGeneric(b: Box<User>) {
    b[0].save()
}

func dStructOverloaded(p: Pair) {
    p[0].save()
}

func dProtocol(p: Indexable) {
    p[0].save()
}

protocol Defaulted {}

extension Defaulted {
    subscript(_ i: Int) -> Cell { Cell() }
}

struct Concrete: Defaulted {
    subscript(_ i: Int) -> Address { Address() }
}

func dProtocolDefault(c: Concrete) {
    c[0].save()
}
`,
      'Unicode.swift': `class Größe<T> {
    subscript(_ i: Int) -> Address { Address() }
}

enum Café {
    struct Zähler {
        subscript(_ i: Int) -> Cell { Cell() }
    }

    static func dUnicodeNested(z: Zähler) {
        z[0].save()
    }
}

func dUnicode(l: Größe<User>) {
    l[0].save()
}

func dUnicodeOptional(l: Größe<User>?) {
    l?[0].save()
}
`,
    },
    rows: [
      {
        source: 'dStruct',
        targets: ['Function:Models.swift:Cell.save#0'],
        drops: [],
        why: 'a struct subscript is recorded with its concrete element type',
      },
      {
        source: 'dEnum',
        targets: ['Function:Models.swift:Cell.save#0'],
        drops: [],
        why: 'an enum subscript is recorded with its concrete element type',
      },
      {
        source: 'dStructShadow',
        targets: ['Function:Models.swift:Address.save#0'],
        drops: [],
        why: 'a module-declared struct Array shadows the standard one through its subscript',
      },
      {
        source: 'dStructShadowSugar',
        targets: ['Function:Models.swift:User.save#0'],
        drops: [],
        why: '`[User]` is the standard array even next to a struct Array',
      },
      {
        source: 'dStructGeneric',
        targets: [],
        drops: ['ValueTypes.swift:44'],
        why: 'a struct subscript returning its type parameter is not read off the spelling',
      },
      {
        source: 'dStructOverloaded',
        targets: ['Function:Models.swift:Cell.save#0'],
        drops: [],
        why: 'the Int operand selects the compatible subscript; the String subscript cannot compete',
      },
      {
        source: 'dProtocol',
        targets: [],
        drops: ['ValueTypes.swift:52'],
        why: 'a protocol subscript is a requirement, not an implementation, and is not recorded',
      },
      {
        source: 'dProtocolDefault',
        targets: [],
        drops: ['ValueTypes.swift:66'],
        why: 'BOUNDED: a protocol-extension subscript counts as an overload on every conforming type, so the step declines even though Swift picks the concrete Address subscript; overload ranking is not modeled',
      },
      {
        source: 'dUnicode',
        targets: ['Function:Models.swift:Address.save#0'],
        drops: [],
        why: 'a Unicode type name reaches its own subscript',
      },
      {
        source: 'dUnicodeOptional',
        targets: ['Function:Models.swift:Address.save#0'],
        drops: [],
        why: 'an optional Unicode container reaches the same subscript',
      },
      {
        source: 'dUnicodeNested',
        targets: ['Function:Models.swift:Cell.save#0'],
        drops: [],
        why: 'a Unicode struct nested in a Unicode enum is found from inside its owner',
      },
    ],
  },
  {
    name: 'standard Array extended',
    files: {
      'Models.swift': MODELS,
      'Extension.swift': `extension Array {
    subscript(keyPath i: Int) -> Address { Address() }
}

func dExtended(l: Array<User>) {
    l[0].save()
}

func dExtendedSugar(l: [User]) {
    l[0].save()
}
`,
    },
    rows: [
      {
        source: 'dExtended',
        targets: ['Function:Models.swift:User.save#0'],
        drops: [],
        why: 'an extension adds no type declaration, and `m[0]` selects the standard subscript, so the written `Array<User>` gives User (swiftc runs User.save), never Address',
      },
      {
        source: 'dExtendedSugar',
        targets: ['Function:Models.swift:User.save#0'],
        drops: [],
        why: 'the standard array keeps its element',
      },
    ],
  },
  {
    name: 'extension subscript in another target',
    files: {
      'Package.swift': `// swift-tools-version:5.7
import PackageDescription

let package = Package(
    name: "Shadow",
    targets: [
        .target(name: "Models"),
        .target(name: "Coll", dependencies: ["Models"]),
        .target(name: "App", dependencies: ["Models", "Coll"]),
    ]
)
`,
      'Sources/Models/Models.swift': `public class User { public init() {}; public func save() {} }
public class Address { public init() {}; public func save() {} }
`,
      'Sources/Coll/Array.swift': `import Models

public class Array<T> {
    public subscript(i: Int8) -> User { User() }
}
`,
      'Sources/App/App.swift': `import Models
import Coll

extension Array {
    subscript(_ i: Int) -> Address { Address() }
}

func dExtension(l: Array<User>) {
    l[0].save()
}
`,
    },
    rows: [
      {
        source: 'dExtension',
        targets: ['Function:Sources/Models/Models.swift:Address.save#0'],
        drops: [],
        why: 'swiftc 6.4.3 picks the extension subscript for the literal 0 (Address.save); an extension in a dependent target must still count as an overload so the body subscript (User) does not answer',
      },
    ],
  },
  {
    // The maintainer's reproduction: a second module that App does not import
    // also declares Array. Only the imported Array is the extended type.
    name: 'two modules declare Array, only one is imported',
    files: {
      'Package.swift': swiftPackage({
        Models: [],
        Coll: ['Models'],
        Coll2: ['Models'],
        App: ['Models', 'Coll'],
      }),
      'Sources/Models/Models.swift': PUBLIC_MODELS,
      'Sources/Coll/Array.swift': INT8_ARRAY,
      'Sources/Coll2/Array.swift': INT8_ARRAY,
      'Sources/App/App.swift': `import Models
import Coll

extension Array {
    subscript(_ i: Int) -> Address { Address() }
}

func dOnlyImported(l: Array<User>) {
    l[0].save()
}

func dOnlyImportedEscaped(l: \`Array\`<User>) {
    l[0].save()
}
`,
    },
    rows: [
      {
        source: 'dOnlyImported',
        targets: ['Function:Sources/Models/Models.swift:Address.save#0'],
        drops: [],
        why: 'swiftc 6.4.3 extends Coll.Array and picks its Int subscript (Address.save); Coll2, which App does not import, must not make the owner ambiguous and let the Int8 body subscript (User) answer',
      },
      {
        source: 'dOnlyImportedEscaped',
        targets: ['Function:Sources/Models/Models.swift:Address.save#0'],
        drops: [],
        why: 'swiftc 6.4.3 reads `Array` escaped as the same Coll.Array (Address.save)',
      },
    ],
  },
  ...['Other', 'Facade'].map(
    (imported): FixtureCase => ({
      name: `an imported type shadows the local module in an extension qualifier via ${imported}`,
      files: {
        'Package.swift': swiftPackage({
          Models: [],
          Other: [],
          Facade: ['Other'],
          Coll: ['Models', imported],
        }),
        'Sources/Models/Models.swift': PUBLIC_MODELS,
        'Sources/Other/Other.swift': 'public enum Coll { public struct Array {} }',
        'Sources/Facade/Facade.swift': '@_exported import Other',
        'Sources/Coll/Array.swift': INT8_ARRAY,
        'Sources/Coll/Extend.swift': `import Models
import ${imported}
extension Coll.Array {
    subscript(_ i: Int) -> Address { Address() }
}
func local(_ xs: Array<User>) { xs[0].save() }
func nested(_ xs: Coll.Array) { xs[0].save() }
`,
      },
      rows: [
        {
          source: 'local',
          targets: ['Function:Sources/Models/Models.swift:User.save#0'],
          drops: [],
          why: 'the imported Coll shadows the module, so the local Array keeps its own subscript',
        },
        {
          source: 'nested',
          targets: ['Function:Sources/Models/Models.swift:Address.save#0'],
          drops: [],
          why: 'the extension adds its Int subscript to the nested type from Other',
        },
      ],
    }),
  ),
  {
    name: 'a local nested extension takes precedence over an imported namesake',
    files: {
      'Package.swift': swiftPackage({ Models: [], Other: [], Coll: ['Models', 'Other'] }),
      'Sources/Models/Models.swift': PUBLIC_MODELS,
      'Sources/Other/Other.swift': 'public enum Outer { public struct Box {} }',
      'Sources/Coll/Extend.swift': `import Models
import Other
enum Outer { struct Box {} }
extension Outer.Box { subscript(_ i: Int) -> Address { Address() } }
func local(_ xs: Outer.Box) { xs[0].save() }
`,
    },
    rows: [
      {
        source: 'local',
        targets: ['Function:Sources/Models/Models.swift:Address.save#0'],
        drops: [],
        why: 'the local Outer.Box owns the extension even when Other also exports Outer.Box',
      },
    ],
  },
  {
    name: 'module-qualified extension',
    files: {
      'Package.swift': swiftPackage({
        Models: [],
        Coll: ['Models'],
        Coll2: ['Models'],
        App: ['Models', 'Coll'],
      }),
      'Sources/Models/Models.swift': PUBLIC_MODELS,
      'Sources/Coll/Array.swift': INT8_ARRAY,
      'Sources/Coll2/Array.swift': INT8_ARRAY,
      'Sources/App/App.swift': `import Models
import Coll

extension Coll.Array {
    subscript(_ i: Int) -> Address { Address() }
}

func dModuleQualified(l: Array<User>) {
    l[0].save()
}
`,
    },
    rows: [
      {
        source: 'dModuleQualified',
        targets: ['Function:Sources/Models/Models.swift:Address.save#0'],
        drops: [],
        why: "swiftc 6.4.3 extends Coll.Array and picks its Int subscript (Address.save); the module qualifier names Coll's Array",
      },
    ],
  },
  {
    name: 'extension qualified by the standard module',
    files: {
      'Package.swift': swiftPackage({ Models: [], Coll: ['Models'], Lib: ['Models', 'Coll'] }),
      'Sources/Models/Models.swift': PUBLIC_MODELS,
      'Sources/Coll/Array.swift': INT8_ARRAY,
      'Sources/Lib/Lib.swift': `import Models
import Coll

extension Swift.Array {
    subscript(_ i: Int) -> Address { Address() }
}

func dStandardQualified(l: Array<User>) {
    l[0].save()
}
`,
    },
    rows: [
      {
        source: 'dStandardQualified',
        targets: ['Function:Sources/Models/Models.swift:User.save#0'],
        drops: [],
        why: "swiftc 6.4.3 reads Coll.Array's Int8 subscript (User.save); `extension Swift.Array` extends the standard Array, not Coll's",
      },
    ],
  },
  {
    name: 'a private namesake in a sibling file cannot claim an imported extension',
    files: {
      'Package.swift': swiftPackage({ Models: [], Coll: ['Models'], App: ['Models', 'Coll'] }),
      'Sources/Models/Models.swift': PUBLIC_MODELS,
      'Sources/Coll/Array.swift': INT8_ARRAY,
      'Sources/App/Hidden.swift': 'private struct Array<T> {}',
      'Sources/App/App.swift': `import Models
import Coll
extension Array { subscript(_ i: Int) -> Address { Address() } }
func visibleArray(_ l: Array<User>) { l[0].save() }
`,
    },
    rows: [
      {
        source: 'visibleArray',
        targets: ['Function:Sources/Models/Models.swift:Address.save#0'],
        drops: [],
        why: 'only Coll.Array is visible, and its extension has the preferred Int subscript',
      },
    ],
  },
  {
    name: 'an internal namesake in a second import does not obscure the public extension owner',
    files: {
      'Package.swift': swiftPackage({
        Models: [],
        Coll: ['Models'],
        Hidden: [],
        App: ['Models', 'Coll', 'Hidden'],
      }),
      'Sources/Models/Models.swift': PUBLIC_MODELS,
      'Sources/Coll/Array.swift': INT8_ARRAY,
      'Sources/Hidden/Array.swift': 'struct Array<T> {}',
      'Sources/App/App.swift': `import Models
import Coll
import Hidden
extension Array { subscript(_ i: Int) -> Address { Address() } }
func visibleArray(_ l: Array<User>) { l[0].save() }
`,
    },
    rows: [
      {
        source: 'visibleArray',
        targets: ['Function:Sources/Models/Models.swift:Address.save#0'],
        drops: [],
        why: 'only Coll.Array is accessible and the extension provides its Int overload',
      },
    ],
  },
  {
    name: 'both modules that declare Array are imported',
    files: {
      'Package.swift': swiftPackage({
        Models: [],
        Coll: ['Models'],
        Coll2: ['Models'],
        App: ['Models', 'Coll', 'Coll2'],
      }),
      'Sources/Models/Models.swift': PUBLIC_MODELS,
      'Sources/Coll/Array.swift': INT8_ARRAY,
      'Sources/Coll2/Array.swift': INT8_ARRAY,
      'Sources/App/App.swift': `import Models
import Coll
import Coll2

extension Array {
    subscript(_ i: Int) -> Address { Address() }
}

func dBothImported(l: Array<User>) {
    l[0].save()
}
`,
    },
    rows: [
      {
        source: 'dBothImported',
        targets: [],
        drops: ['Sources/App/App.swift:10'],
        why: "swiftc 6.4.3 rejects the file ('Array' is ambiguous for type lookup); with two visible owners nothing may be recorded",
      },
    ],
  },
  {
    name: 'extension in the same target as the type, beside an unimported namesake',
    files: {
      'Package.swift': swiftPackage({ Models: [], Coll: ['Models'], Coll2: ['Models'] }),
      'Sources/Models/Models.swift': PUBLIC_MODELS,
      'Sources/Coll/Array.swift': INT8_ARRAY,
      'Sources/Coll2/Array.swift': INT8_ARRAY,
      'Sources/Coll/Ext.swift': `import Models

extension Array {
    subscript(_ i: Int) -> Address { Address() }
}

func dSameTarget(l: Array<User>) {
    l[0].save()
}
`,
    },
    rows: [
      {
        source: 'dSameTarget',
        targets: ['Function:Sources/Models/Models.swift:Address.save#0'],
        drops: [],
        why: "swiftc 6.4.3 picks the same-module extension's Int subscript (Address.save); the extension is an overload of Coll's own Array",
      },
    ],
  },
  {
    name: 'extension in a target that cannot see the type',
    files: {
      'Package.swift': swiftPackage({
        Models: [],
        Coll: ['Models'],
        App: ['Models'],
        Lib: ['Models', 'Coll'],
      }),
      'Sources/Models/Models.swift': PUBLIC_MODELS,
      'Sources/Coll/Array.swift': INT8_ARRAY,
      // App does not import Coll, so this extends the standard Array.
      'Sources/App/App.swift': `import Models

extension Array {
    subscript(_ i: Int) -> Address { Address() }
}
`,
      'Sources/Lib/Lib.swift': `import Models
import Coll

func dUnseenExtension(l: Array<User>) {
    l[0].save()
}
`,
    },
    rows: [
      {
        source: 'dUnseenExtension',
        targets: ['Function:Sources/Models/Models.swift:User.save#0'],
        drops: [],
        why: "swiftc 6.4.3 reads Coll.Array's Int8 subscript (User.save); App's extension of the standard Array is not an overload of Coll.Array",
      },
    ],
  },
  {
    name: 'an unrelated module that extends its own Array',
    files: {
      'Package.swift': swiftPackage({
        Models: [],
        Coll: ['Models'],
        Coll2: ['Models'],
        Ext2: ['Models', 'Coll2'],
        App: ['Models', 'Coll'],
      }),
      'Sources/Models/Models.swift': PUBLIC_MODELS,
      'Sources/Coll/Array.swift': INT8_ARRAY,
      'Sources/Coll2/Array.swift': INT8_ARRAY,
      'Sources/Ext2/Ext.swift': `import Models
import Coll2

extension Array {
    subscript(_ i: Int) -> Address { Address() }
}

func dOtherModule(l: Array<User>) {
    l[0].save()
}
`,
      'Sources/App/App.swift': `import Models
import Coll

func dUnrelated(l: Array<User>) {
    l[0].save()
}
`,
    },
    rows: [
      {
        source: 'dUnrelated',
        targets: ['Function:Sources/Models/Models.swift:User.save#0'],
        drops: [],
        why: "swiftc 6.4.3 reads Coll.Array's Int8 subscript (User.save); Ext2 extends Coll2.Array, which App does not import",
      },
      {
        source: 'dOtherModule',
        targets: ['Function:Sources/Models/Models.swift:Address.save#0'],
        drops: [],
        why: "swiftc 6.4.3 picks Ext2's extension subscript on Coll2.Array (Address.save)",
      },
    ],
  },
  {
    // The extension's nested type starts on the extension's own line, the shape a
    // line-only check cannot tell from a type declaration.
    name: 'one-line extension with a nested type',
    files: {
      'Models.swift': PUBLIC_MODELS,
      'Grid.swift': `class Grid<T> { subscript(i: Int8) -> User { User() } }
extension Grid { struct Inner {}; subscript(_ i: Int) -> Address { Address() } }

func dOneLineSameFile(g: Grid<User>) {
    g[0].save()
}
`,
      'Table.swift': `class Table<T> { subscript(i: Int8) -> User { User() } }
`,
      'Table+Ext.swift': `extension Table { struct Inner {}; subscript(_ i: Int) -> Address { Address() } }

func dOneLineOtherFile(t: Table<User>) {
    t[0].save()
}
`,
    },
    rows: [
      {
        source: 'dOneLineSameFile',
        targets: ['Function:Models.swift:Address.save#0'],
        drops: [],
        why: "swiftc 6.4.3 picks the one-line extension's Int subscript (Address.save); its nested type must not hide that the subscript overloads Grid's",
      },
      {
        source: 'dOneLineOtherFile',
        targets: ['Function:Models.swift:Address.save#0'],
        drops: [],
        why: "swiftc 6.4.3 picks the one-line extension's Int subscript (Address.save) from another file",
      },
    ],
  },

  {
    // Members keep only the trailing owner name, so `extension Bar` and
    // `extension Foo.Bar` both name their subscript `Bar.subscript`; the written
    // header decides which Bar is extended.
    name: 'extension of a type that shares its name with a nested type',
    files: {
      'Models.swift': PUBLIC_MODELS,
      'Top.swift': `struct Bar { subscript(i: Int8) -> User { User() } }
enum Foo { struct Bar { subscript(i: Int8) -> User { User() } } }
extension Bar { subscript(_ i: Int) -> Address { Address() } }

func dTopLevel(b: Bar) {
    b[0].save()
}

func dNestedUntouched(b: Foo.Bar) {
    b[0].save()
}
`,
      'Nested.swift': `struct Baz { subscript(i: Int8) -> User { User() } }
enum Qux { struct Baz { subscript(i: Int8) -> User { User() } } }
extension Qux.Baz { subscript(_ i: Int) -> Address { Address() } }

func dQualifiedExtension(b: Qux.Baz) {
    b[0].save()
}
`,
      'Deep.swift': `struct Holder {}
extension Holder { struct Inner { struct Deep { subscript(i: Int8) -> User { User() } } } }
extension Holder.Inner.Deep { subscript(_ i: Int) -> Address { Address() } }

func dUnderExtension(d: Holder.Inner.Deep) {
    d[0].save()
}
`,
    },
    rows: [
      {
        source: 'dTopLevel',
        targets: ['Function:Models.swift:Address.save#0'],
        drops: [],
        why: 'swiftc 6.4.3 extends the top-level Bar and picks its Int subscript (Address.save); the nested Foo.Bar must not make the owner ambiguous',
      },
      {
        source: 'dNestedUntouched',
        targets: ['Function:Models.swift:User.save#0'],
        drops: [],
        why: 'the nested Foo.Bar keeps its own Int8 subscript returning User',
      },
      {
        source: 'dQualifiedExtension',
        targets: ['Function:Models.swift:Address.save#0'],
        drops: [],
        why: 'swiftc 6.4.3 extends Qux.Baz and picks its Int subscript (Address.save); the top-level Baz must not make the owner ambiguous',
      },
      {
        source: 'dUnderExtension',
        targets: ['Function:Models.swift:Address.save#0'],
        drops: [],
        why: 'the Int overload on Holder.Inner.Deep returns Address',
      },
    ],
  },
  {
    name: 'visibility of a public subscript added by another module',
    files: {
      'Package.swift': swiftPackage({
        Models: [],
        Coll: ['Models'],
        Extra: ['Models', 'Coll'],
        WithExtra: ['Models', 'Coll', 'Extra'],
        WithoutExtra: ['Models', 'Coll'],
      }),
      'Sources/Models/Models.swift': PUBLIC_MODELS,
      'Sources/Coll/Array.swift': INT8_ARRAY,
      'Sources/Extra/Extension.swift':
        'import Models\nimport Coll\nextension Array { public subscript(_ i: Int) -> Address { Address() } }',
      'Sources/WithExtra/Read.swift':
        'import Models\nimport Coll\nimport Extra\npublic func withExtension(_ a: Array<User>) { a[0].save() }',
      'Sources/WithoutExtra/Read.swift':
        'import Models\nimport Coll\npublic func withoutExtension(_ a: Array<User>) { a[0].save() }',
    },
    rows: [
      {
        source: 'withExtension',
        targets: ['Function:Sources/Models/Models.swift:Address.save#0'],
        drops: [],
        why: 'the imported extension supplies the preferred Int overload',
      },
      {
        source: 'withoutExtension',
        targets: ['Function:Sources/Models/Models.swift:User.save#0'],
        drops: [],
        why: 'only the type body is visible to this module',
      },
    ],
  },
  reviewFixture('extension', [
    ...['oneLine', 'qualifiedInner', 'defaultIndex', 'instanceIndex'].map((source) =>
      requiredTarget(source, 'Good'),
    ),
    NATIVE_INTEGER_WIDTH === 32
      ? compilerRejects('wideInt', 14, 'the literal overflows a 32-bit Int')
      : requiredTarget('wideInt', 'Good'),
    NATIVE_INTEGER_WIDTH === 32
      ? compilerRejects('wideUInt', 15, 'the literal overflows a 32-bit UInt')
      : requiredTarget('wideUInt', 'Good'),
    requiredTarget('otherInner', 'Bad'),
  ]),
  reviewFixture(
    'escaped',
    ['escapedType', 'ordinaryType'].map((source) => requiredTarget(source, 'Good')),
  ),
  reviewFixture('static-negative', [
    compilerRejects('classOnInstance', 4, 'Swift rejects a class subscript on an instance'),
    compilerRejects('staticOnInstance', 5, 'Swift rejects a static subscript on an instance'),
  ]),
  reviewFixture('generic-result', [
    compilerTarget('genericResult', 'Good', 5),
    requiredTarget('concreteResult', 'Element'),
  ]),
  reviewFixture('overflow', [
    compilerRejects('fixedOverflow', 5, 'the literal overflows Int32'),
    compilerRejects('nativeOverflow', 6, 'the literal overflows Int64'),
    compilerRejects('unsignedOverflow', 7, 'the literal overflows UInt64'),
  ]),
];

/** A Package.swift declaring each target with its dependencies. */
function swiftPackage(targets: Readonly<Record<string, readonly string[]>>): string {
  const lines = Object.entries(targets).map(([name, deps]) =>
    deps.length === 0
      ? `        .target(name: "${name}"),`
      : `        .target(name: "${name}", dependencies: [${deps.map((d) => `"${d}"`).join(', ')}]),`,
  );
  return `// swift-tools-version:5.7
import PackageDescription

let package = Package(
    name: "Shadow",
    targets: [
${lines.join('\n')}
    ]
)
`;
}

function definitionOf(
  result: PipelineResult,
  name: string,
): { filePath: string; firstLine: number; lastLine: number } {
  const found: Array<{ filePath: string; firstLine: number; lastLine: number }> = [];
  result.graph.forEachNode((node) => {
    if (node.label !== 'Function' && node.label !== 'Method') return;
    if (node.properties.name !== name) return;
    // Graph node lines are 0-based; resolution outcome ranges are 1-based.
    found.push({
      filePath: String(node.properties.filePath),
      firstLine: Number(node.properties.startLine) + 1,
      lastLine: Number(node.properties.endLine) + 1,
    });
  });
  expect(found).toHaveLength(1);
  const [definition] = found;
  if (definition === undefined) throw new Error(`no definition named ${name}`);
  return definition;
}

describe.skipIf(!isLanguageAvailable(SupportedLanguages.Swift))(
  'Swift index on a program-declared container type (#4461)',
  () => {
    describe.each(CASES)('$name', ({ files, rows }) => {
      let root: string | undefined;
      let result: PipelineResult;

      beforeAll(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-swift-shadowed-container-'));
        writeFixtureRepo(root, files);
        result = await runPipelineFromRepo(root, () => {});
      }, 180000);

      afterAll(() => {
        if (root !== undefined) fs.rmSync(root, { recursive: true, force: true });
      });

      it.each(rows)('$source: $why', ({ source, targets, drops, mayDecline }) => {
        const reached = getRelationships(result, 'CALLS')
          .filter((edge) => edge.source === source && edge.target === 'save')
          .map((edge) => edge.rel.targetId)
          .sort(compareCodeUnits);
        expect(reached).toEqual(mayDecline && reached.length === 0 ? [] : targets);

        const definition = definitionOf(result, source);
        const dropped = getResolutionOutcomes(result)
          .flatMap((outcome) =>
            outcome.kind === 'suppressed' &&
            outcome.reason === 'receiver-unresolved' &&
            outcome.siteKind === 'call' &&
            outcome.name === 'save' &&
            outcome.filePath === definition.filePath &&
            outcome.range.startLine >= definition.firstLine &&
            outcome.range.startLine <= definition.lastLine
              ? [`${outcome.filePath}:${outcome.range.startLine}`]
              : [],
          )
          .sort(compareCodeUnits);
        expect(dropped).toEqual(mayDecline && reached.length > 0 ? [] : drops);
      });

      it('adds no graph node or edge for the subscript defs it reads', () => {
        const named: string[] = [];
        result.graph.forEachNode((node) => {
          if (node.properties.name === 'subscript') named.push(node.id);
        });
        expect(named).toEqual([]);
        const touching: string[] = [];
        result.graph.forEachRelationship((rel) => {
          if (/[.:]subscript\b/.test(`${rel.sourceId} ${rel.targetId}`)) touching.push(rel.id);
        });
        expect(touching).toEqual([]);
      });
    });
  },
);
