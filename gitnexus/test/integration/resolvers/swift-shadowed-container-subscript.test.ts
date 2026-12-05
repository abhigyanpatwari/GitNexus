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
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getRelationships,
  getResolutionOutcomes,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
} from './helpers.js';
import { isLanguageAvailable } from '../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';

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

const CASES: readonly FixtureCase[] = [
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
        targets: [],
        drops: ['Shadow.swift:23'],
        why: 'the local `l` is a standard array of Cell (swiftc runs Cell.save); the parameter spelling names nothing once the body rebinds `l`, so the module Array subscript must not answer Address',
      },
      {
        source: 'dShadowForRebound',
        targets: [],
        drops: ['Shadow.swift:27'],
        why: 'a `for l` variable rebinds the name to a Cell array element; the module Array subscript must not answer Address',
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
        targets: [],
        drops: ['Indexers.swift:64'],
        why: 'the local `t` is an array of User (swiftc runs User.save); a rebound name must not read the subscript of the Table it replaced',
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
        targets: [],
        drops: ['Indexers.swift:35'],
        why: 'overloads with different elements are chosen by operand type, which is not known',
      },
      {
        source: 'dExtensionSubscript',
        targets: [],
        drops: ['Indexers.swift:39'],
        why: 'an extension subscript records no element type, so the declared type has no known element',
      },
      {
        source: 'dInheritedOverload',
        targets: [],
        drops: ['Indexers.swift:47'],
        why: 'an Int literal selects the inherited Cell subscript, not the subclass String one, so differing inherited overloads decline',
      },
      {
        source: 'dExtensionOverload',
        targets: [],
        drops: ['Indexers.swift:59'],
        why: 'the Int subscript m[0] selects is in an extension and records no element, so the type body String subscript must not answer Cell',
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
        targets: [],
        drops: ['Nested.swift:12'],
        why: 'a top-level `Array` is not `Outer.Array`, so its subscript is never read',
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
        targets: [],
        drops: ['ValueTypes.swift:48'],
        why: 'struct overloads with different elements decline',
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
        targets: [],
        drops: ['Sources/App/App.swift:9'],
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
        targets: [],
        drops: ['Sources/App/App.swift:9'],
        why: 'swiftc 6.4.3 extends Coll.Array and picks its Int subscript (Address.save); Coll2, which App does not import, must not make the owner ambiguous and let the Int8 body subscript (User) answer',
      },
      {
        source: 'dOnlyImportedEscaped',
        targets: [],
        drops: ['Sources/App/App.swift:13'],
        why: 'swiftc 6.4.3 reads `Array` escaped as the same Coll.Array (Address.save)',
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
        targets: [],
        drops: ['Sources/App/App.swift:9'],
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
        targets: [],
        drops: ['Sources/Coll/Ext.swift:8'],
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
        targets: [],
        drops: ['Sources/Ext2/Ext.swift:9'],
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
        targets: [],
        drops: ['Grid.swift:5'],
        why: "swiftc 6.4.3 picks the one-line extension's Int subscript (Address.save); its nested type must not hide that the subscript overloads Grid's",
      },
      {
        source: 'dOneLineOtherFile',
        targets: [],
        drops: ['Table+Ext.swift:4'],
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
        targets: [],
        drops: ['Top.swift:6'],
        why: 'swiftc 6.4.3 extends the top-level Bar and picks its Int subscript (Address.save); the nested Foo.Bar must not make the owner ambiguous',
      },
      {
        source: 'dNestedUntouched',
        targets: [],
        drops: ['Top.swift:10'],
        why: "BOUNDED: swiftc 6.4.3 reads Foo.Bar's own Int8 subscript (User.save), but a qualified parameter type keeps only its first segment, so the step declines",
      },
      {
        source: 'dQualifiedExtension',
        targets: [],
        drops: ['Nested.swift:6'],
        why: 'swiftc 6.4.3 extends Qux.Baz and picks its Int subscript (Address.save); the top-level Baz must not make the owner ambiguous',
      },
      {
        source: 'dUnderExtension',
        targets: [],
        drops: ['Deep.swift:6'],
        why: 'swiftc 6.4.3 extends Foo.Inner.Deep, declared under an extension, and picks its Int subscript (Address.save)',
      },
    ],
  },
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
      let root: string;
      let result: PipelineResult;

      beforeAll(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-swift-shadowed-container-'));
        writeFixtureRepo(root, files);
        result = await runPipelineFromRepo(root, () => {});
      }, 180000);

      afterAll(() => {
        fs.rmSync(root, { recursive: true, force: true });
      });

      it.each(rows)('$source: $why', ({ source, targets, drops }) => {
        const reached = getRelationships(result, 'CALLS')
          .filter((edge) => edge.source === source && edge.target === 'save')
          .map((edge) => edge.rel.targetId)
          .sort();
        expect(reached).toEqual(targets);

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
          .sort();
        expect(dropped).toEqual(drops);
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
