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
        targets: [],
        drops: ['Shadow.swift:18'],
        why: '`Swift.Array` is never the module type; the parameter binding keeps only the qualifier today, so the call stays unresolved rather than reaching Address',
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
      'Sources/Models/Models.swift': `public class User { public func save() {} }
public class Address { public func save() {} }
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
        targets: [],
        drops: ['Sources/App/App.swift:9'],
        why: 'KNOWN GAP: a module-qualified parameter type binds only its qualifier, so nothing types the receiver',
      },
      {
        source: 'dNotImported',
        targets: [],
        drops: ['Sources/Plain/Plain.swift:4'],
        why: 'without `import Coll` the name is the standard Array; its element is not read off `Array<User>` here, so no Address edge',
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
        targets: [],
        drops: ['Extension.swift:6'],
        why: 'an extension adds no type declaration and no element, so the index is never typed as Address',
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
      'Sources/Models/Models.swift': `public class User { public func save() {} }
public class Address { public func save() {} }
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
];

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
