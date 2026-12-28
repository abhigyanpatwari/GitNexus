import { describe, expect, it } from 'vitest';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';
import {
  collectSwiftOverloadTypeFacts,
  recordSwiftOverloadTypeFacts,
  swiftOverloadTypeFacts,
} from '../../../../src/core/ingestion/languages/swift/overload-type-facts.js';
import { startsUppercase } from '../../../../src/core/ingestion/languages/swift/identifiers.js';
import { emitSwiftScopeCaptures } from '../../../../src/core/ingestion/languages/swift/captures.js';
import { getSwiftParser } from '../../../../src/core/ingestion/languages/swift/query.js';
import { swiftProvider } from '../../../../src/core/ingestion/languages/swift.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import type { SyntaxNode } from '../../../../src/core/ingestion/utils/ast-helpers.js';
import { isLanguageAvailable } from '../../../../src/core/tree-sitter/parser-loader.js';

const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);

it.each([
  ['𐐀name', true],
  ['𐐨name', false],
  ['`LogA`', true],
  ['`logA`', false],
  ['ßite', false],
  ['`ßite`', false],
  ['ẞite', true],
  ['', false],
  ['_Type', false],
] as const)('checks the first Swift identifier code point in %s', (name, upper) => {
  expect(startsUppercase(name)).toBe(upper);
});

const SOURCE = `class Base {}
class LogA: Base {}
protocol P {}
protocol Loadable { init() }
extension Loadable {
    init?(path: String) { return nil }
}
struct Box<T> {
    struct Inner {}
}
extension Box: P {}
final class Parsed { init?(text: String) { return nil } }
struct Store {
    struct Item {}
}
class Item {}
enum Shape { case Note(Int), round }
final class Sink {
    func take(_ x: inout LogA, _ n: Int) -> Int { 0 }
    func take(_ x: LogA!, _ n: Int) -> Int { 1 }
    static func project(_ x: LogA, _ n: Int) -> Int { 0 }
    func load(_ x: LogA) throws -> Int { 0 }
    func pick<U>(_ x: U) -> Int { 0 }
    @_disfavoredOverload func soft(_ x: LogA) -> Int { 0 }
    @discardableResult func plain(_ x: LogA) -> Int { 0 }
    func wait(_ x: LogA) async -> Int { 0 }
    func Mark() -> Int { 0 }
}
struct Counter { mutating func bump(_ x: LogA) {} }
func free(_ x: LogA) -> Int { 0 }
func use(sink: Sink, n: Int) -> Int {
    let made = LogA()
    let typed: LogA! = nil
    let row = [made][0]
    let built = Sink.project(LogA(), n)
    let taken = sink.take(typed, 1)
    return sink.pick(5)
}
`;

const factsOf = (source: string) => swiftOverloadTypeFacts(getSwiftParser().parse(source).rootNode);

const keyOf = (node: SyntaxNode): string =>
  `${node.startPosition.row + 1}:${node.startPosition.column}`;

describe.skipIf(!swiftAvailable)('Swift overload type facts (#4571)', () => {
  const tree = getSwiftParser().parse(SOURCE);
  const facts = swiftOverloadTypeFacts(tree.rootNode);
  const functions = (name: string): SyntaxNode[] =>
    tree.rootNode
      .descendantsOfType('function_declaration')
      .filter((node) => node.childForFieldName('name')?.text === name);
  const declaration = (name: string, nth = 0) => {
    const node = functions(name)[nth];
    return node === undefined ? undefined : facts.declarations[keyOf(node)];
  };
  const call = (text: string) => {
    const node = tree.rootNode
      .descendantsOfType('call_expression')
      .find((candidate) => candidate.text === text);
    if (node === undefined) return undefined;
    const end = `${node.endPosition.row + 1}:${node.endPosition.column}`;
    return facts.calls[`${keyOf(node)}-${end}`];
  };

  it('counts every declaration a type spelling can name', () => {
    expect(tree.rootNode.hasError).toBe(false);
    expect(Object.fromEntries(facts.names)).toEqual({
      Base: 1,
      Box: 1,
      Counter: 1,
      Inner: 1,
      Item: 2,
      Loadable: 1,
      LogA: 1,
      Mark: 1,
      Note: 1,
      P: 1,
      Parsed: 1,
      Shape: 1,
      Sink: 1,
      Store: 1,
      T: 1,
      U: 1,
    });
  });

  it('records nominal kinds, generic and nested contexts, inheritance and extensions', () => {
    expect(facts.nominals).toEqual([
      { name: 'Base', kind: 'class', line: 1 },
      { name: 'LogA', kind: 'class', line: 2, inherits: ['Base'] },
      { name: 'P', kind: 'protocol', line: 3 },
      { name: 'Loadable', kind: 'protocol', line: 4 },
      { name: 'Box', kind: 'struct', line: 8, generic: true },
      { name: 'Inner', kind: 'struct', line: 9, generic: true, outer: 'Box' },
      { name: 'Parsed', kind: 'class', line: 12 },
      { name: 'Store', kind: 'struct', line: 13 },
      { name: 'Item', kind: 'struct', line: 14, outer: 'Store' },
      { name: 'Item', kind: 'class', line: 16 },
      { name: 'Shape', kind: 'enum', line: 17 },
      { name: 'Sink', kind: 'class', line: 18 },
      { name: 'Counter', kind: 'struct', line: 29 },
    ]);
    expect(facts.extensions).toEqual([['Loadable'], ['Box', 'P']]);
    expect(facts.failable).toEqual(['Loadable', 'Parsed']);
    // `@_disfavoredOverload` is not on the built-in list, so it may be a macro.
    expect(facts.open).toEqual(['Sink']);
    expect(facts.incomplete).toBeUndefined();
    expect(facts.macros).toBeUndefined();
  });

  it('distinguishes import paths and compilation conditions from declarations', () => {
    const imports = [
      'import Foundation',
      'import class Kit.Widget',
      '@testable import `Other`.Tools',
    ];
    const source = [
      ...imports,
      '#if canImport(Kit.Tools)',
      '#endif',
      'struct Widget {}',
      'struct Tools {}',
    ];
    const facts = factsOf(source.join('\n'));
    expect(facts.imports).toEqual(imports);
    expect(facts.names).toEqual([
      ['Tools', 1],
      ['Widget', 1],
    ]);
  });

  it('keeps uppercase functions in the free call channel and marks type initializers', () => {
    const source = `func use() { 𐐀act(); Mark(); _ = 𐐀Model() }
func 𐐀act() {}
#if compiler(>=5.0)
#if true
func Mark() {}
#endif
#endif
class 𐐀Model {}
class Other { func 𐐀Model() {} }
`;
    const calls = emitSwiftScopeCaptures(source, 'Uppercase.swift').flatMap((match) => {
      const kind = match['@reference.call.free'] ?? match['@reference.call.constructor'];
      return kind ? [[match['@reference.name']?.text, kind.name]] : [];
    });
    expect(calls).toEqual([
      ['𐐀act', '@reference.call.free'],
      ['Mark', '@reference.call.free'],
      ['𐐀Model', '@reference.call.constructor'],
    ]);
  });

  it('separates written parameter types from default expressions', () => {
    const facts = factsOf(`struct Example {
      func demo(n: Int = 0, user: User = User(), active: Bool = true) {}
    }`);
    expect(Object.values(facts.declarations).map((fact) => fact.types)).toEqual([
      ['Int', 'User', 'Bool'],
    ]);
  });

  it('records written parameter types and the traits that change ranking', () => {
    expect(declaration('take', 0)).toEqual({
      names: ['x', 'n'],
      types: ['inout LogA', 'Int'],
      result: 'Int',
      owner: 'Sink',
      in: 'Sink',
    });
    expect(declaration('take', 1)?.types).toEqual(['LogA !', 'Int']);
    expect(declaration('project')).toMatchObject({ isStatic: true, owner: 'Sink' });
    expect(declaration('project')?.opaque).toBeUndefined();
    expect(declaration('load')).toMatchObject({ throws: 'throws', result: 'Int' });
    expect(declaration('bump')).toEqual({
      names: ['x'],
      types: ['LogA'],
      result: '',
      owner: 'Counter',
      in: 'Counter',
      mutating: true,
    });
    expect(declaration('plain')?.opaque).toBeUndefined();
    for (const name of ['pick', 'soft']) expect(declaration(name)?.opaque, name).toBe(true);
    expect(declaration('wait')?.async).toBe(true);
    for (const name of ['free', 'use']) expect(declaration(name)?.opaque, name).toBeUndefined();
    expect(declaration('free')?.owner).toBeUndefined();
    expect(functions('Mark')).toHaveLength(1);
    expect(declaration('Mark')).toMatchObject({ types: [], result: 'Int', owner: 'Sink' });
  });

  it('anchors the expected type to the entire call, excluding nested arguments and closures', () => {
    const source = `func run() -> String {
    let n: Int = read()
    let f = { read() }
    return printValue(read())
}
func more() -> Int { read() }
func chained() -> String { read().text() }`;
    const written = factsOf(source);
    expect(written.expectedResults).toEqual({
      '2:17-2:23': 'Int',
      '4:11-4:29': 'String',
      '6:21-6:27': 'Int',
      '7:27-7:40': 'String',
    });
  });

  it('keeps effects on the wrapped call without passing through try? or an outer call', () => {
    const source = `func run() async throws -> String {
    let n: Int = try await read()
    return try /* comment */ await wrap(read())
}
func optional() -> Int? { try? read() }`;
    expect(factsOf(source).expectedResults).toEqual({
      '2:27-2:33': { type: 'Int', awaited: true },
      '3:35-3:47': { type: 'String', awaited: true },
    });
  });

  it('records how values were declared and what member calls pass', () => {
    expect(Object.values(facts.values)).toEqual([
      { name: 'made', constructs: 'LogA', visible: [32, 4, 38, 0] },
      { name: 'typed', type: 'LogA !', visible: [33, 4, 38, 0] },
    ]);
    expect(Object.values(facts.shadows)).toEqual(Object.values(facts.values));
    expect(call('Sink.project(LogA(), n)')).toEqual({
      labels: ['', ''],
      args: [{ constructs: 'LogA' }, { name: 'n', bound: 1 }],
      receiver: { name: 'Sink', bound: 0 },
      region: [31, 0, 38, 1],
    });
    expect(call('sink.take(typed, 1)')).toEqual({
      labels: ['', ''],
      args: [{ name: 'typed', bound: 1 }, {}],
      receiver: { name: 'sink', bound: 1 },
      region: [31, 0, 38, 1],
    });
    // Literal-only arguments carry no evidence.
    expect(Object.keys(facts.calls)).toHaveLength(2);
  });

  it('lists the members each type declares, leaving protocol requirements out', () => {
    expect(facts.methods).toEqual([
      ['Counter', 'bump'],
      ['Sink', 'take', 'take', 'project', 'load', 'pick', 'soft', 'plain', 'wait', 'Mark'],
    ]);
    expect(facts.fields).toEqual([
      ['Box', 'Inner'],
      ['Shape', 'Note', 'round'],
      ['Store', 'Item'],
    ]);
    expect(facts.imports).toEqual([]);
    const members = factsOf(`import Foundation
@testable import Kit
protocol P {
    func take(_ x: Int)
    var give: Int { get }
}
extension P { func take(_ x: Int) {} }
struct S {
    var give = 0
    var (a, b) = (1, 2)
    static let shared = S()
    typealias Alias = Int
    func take(_ x: Int) {}
}
enum E { case take(Int), give(a: Int) }
extension [Int] { func sum() {} }`);
    expect(members.methods).toEqual([
      ['', 'sum'],
      ['P', 'take'],
      ['S', 'take'],
    ]);
    expect(members.fields).toEqual([
      ['E', 'give', 'take'],
      ['S', 'Alias', 'a', 'b', 'give', 'shared'],
    ]);
    expect(members.imports).toEqual(['import Foundation', '@testable import Kit']);
  });

  it('lists module-wide type names, static methods and private members', () => {
    expect(facts.global).toEqual([
      'Base',
      'Box',
      'Counter',
      'Item',
      'Loadable',
      'LogA',
      'P',
      'Parsed',
      'Shape',
      'Sink',
      'Store',
    ]);
    expect(facts.statics).toEqual([['Sink', 'project']]);
    const access = factsOf(`struct Kept {}
public final class Shown {
  private func hide(_ a: Int) {}
  fileprivate func near(_ a: Int) {}
  static func make(_ a: Int) {}
  class func build(_ a: Int) {}
  func run(_ a: Int) {}
}
private struct Hidden {}
fileprivate typealias Near = Int
typealias Wide = Int
protocol Seen {}
enum Outer { struct Inner {} }
func local() { struct Local {} }`);
    // Only file scope, without private or fileprivate, names a type in every file.
    expect(access.global).toEqual(['Kept', 'Outer', 'Seen', 'Shown', 'Wide']);
    expect(access.statics).toEqual([['Shown', 'make', 'build']]);
    const marked = Object.entries(access.declarations).map(([at, fact]) => [at, fact.private]);
    expect(Object.fromEntries(marked)).toStrictEqual({
      '3:2': true,
      '4:2': undefined,
      '5:2': undefined,
      '6:2': undefined,
      '7:2': undefined,
    });
    // What a file that does not parse declares is not fully known.
    const broken = factsOf('struct Kept {}\nlet x = \n');
    expect(broken.incomplete).toBe(true);
    expect(broken.global).toEqual([]);
  });

  it('counts each binding of a name in the declaration that holds a call, whatever its form', () => {
    const bound = factsOf(`func f(sink: Sink, log: LogA, pairs: [(ListB, Int)]) {
    let run = { (log: ListB) in sink.take(log, 1) }
    for (log, _) in pairs { sink.take(log, 1) }
    sink.take(other, label: log)
}
var stored = ListB() {
    willSet(next) { sink.take(next, 1) }
}`);
    const calls = Object.entries(bound.calls).map(([key, fact]) => [key.split(':')[0], fact]);
    const inF = { receiver: { name: 'sink', bound: 1 }, region: [1, 0, 5, 1] };
    expect(calls).toEqual([
      ['2', { labels: ['', ''], args: [{ name: 'log', bound: 3 }, {}], ...inF }],
      ['3', { labels: ['', ''], args: [{ name: 'log', bound: 3 }, {}], ...inF }],
      [
        '4',
        {
          labels: ['', 'label'],
          args: [
            { name: 'other', bound: 0 },
            { name: 'log', bound: 3 },
          ],
          ...inF,
        },
      ],
      // tree-sitter reads the observer as a call with a trailing closure.
      [
        '7',
        {
          labels: ['', ''],
          args: [{ name: 'next', bound: 1 }, {}],
          receiver: { name: 'sink', bound: 0 },
          region: [6, 0, 8, 1],
        },
      ],
    ]);
  });

  it('leaves out calls in a header, such as a default argument, but not those in the body', () => {
    const headers = factsOf(`func f(
    log: LogA,
    n: Int = sink.take(log, 1),
    run: () -> Int = { sink.take(log, 2) }
) -> Int {
    func inner(m: Int = sink.take(log, 3)) -> Int {
        sink.take(log, 4)
    }
    return sink.take(log, 5)
}
struct Holder {
    init(log: LogA, n: Int = sink.take(log, 6)) {
        sink.take(log, 7)
    }
    subscript(log: LogA, n: Int = sink.take(log, 8)) -> Int {
        sink.take(log, 9)
    }
}
enum Event {
    case logged(n: Int = sink.take(log, 10))
}`);
    const lines = Object.keys(headers.calls).map((key) => Number(key.split(':')[0]));
    expect(lines).toEqual([7, 9, 13, 16]);
  });

  it('records the qualifier of each qualified name an extension or inheritance clause writes', () => {
    const written = factsOf(`struct Bag: Swift.Sequence, Loggable {}
protocol Ordered: Swift.Comparable {}
extension Foundation.Data: Swift.Equatable {}
extension Outer.Inner {}
extension Plain: Kit.Proto {}
extension Plain {}`);
    expect(written.qualified).toEqual([
      ['Swift', 'Bag'],
      ['Swift', 'Ordered'],
      ['Foundation', 'Data'],
      ['Swift', 'Data'],
      ['Outer', 'Inner'],
      ['Kit', 'Plain'],
    ]);
    // The names themselves are read by their last component.
    expect(written.nominals.map(({ name, inherits }) => [name, inherits])).toEqual([
      ['Bag', ['Sequence', 'Loggable']],
      ['Ordered', ['Comparable']],
    ]);
    expect(written.extensions).toEqual([
      ['Data', 'Equatable'],
      ['Inner'],
      ['Plain', 'Proto'],
      ['Plain'],
    ]);
    expect(factsOf('struct A: B {}\nextension A: C {}').qualified).toBeUndefined();
  });

  it('lists a member name once per declaration, static or not', () => {
    const repeated = factsOf(`struct H { let log = 1 }
extension H { static var log: Int { 2 } }`);
    expect(repeated.fields).toEqual([['H', 'log', 'log']]);
  });

  it('treats a where clause as a context the facts do not see into', () => {
    const constrained = factsOf(`protocol Q where Self: Holder {}
extension P where Self: Holder {
    func f(sink: Sink) { sink.take(LogA(), 1) }
}`);
    expect(constrained.open).toEqual(['Q']);
    expect(Object.values(constrained.calls).map((call) => call.in)).toEqual(['']);
  });

  it('counts uppercase names a binding of any form declares, but not callees or member targets', () => {
    const bound =
      factsOf(`func f(makers: [() -> Int], maker: (() -> Int)?, pair: (Int, Int)) throws {
    for LogA in makers { _ = LogA() }
    if let ListB = maker { _ = ListB() }
    guard let Item = maker else { return }
    while let Note = maker { _ = Note() }
    let (first, Pair) = pair
    switch maker { case let Mark?: _ = Mark(); default: break }
    _ = { [Cap = maker] in 0 }
    do { try g() } catch let Failure { _ = 0 }
    _ = Sink.project(Built(), Kind.self)
}`);
    expect(Object.fromEntries(bound.names)).toEqual({
      Cap: 1,
      Failure: 1,
      Item: 1,
      ListB: 1,
      LogA: 1,
      Mark: 1,
      Note: 1,
      Pair: 1,
    });
  });

  it('records the innermost type or extended type whose body holds a declaration', () => {
    const scoped = factsOf(`class Outer {
    func make(sink: Sink) -> Int {
        struct Local {}
        let local: LogA = LogA()
        return sink.take(local, 1)
    }
}
extension Outer {
    func more(x: LogA) -> Int { let y: LogA = x; return 0 }
}
extension [Int] {
    func sum(x: LogA) -> Int { 0 }
}`);
    expect(scoped.nominals).toContainEqual({
      name: 'Local',
      kind: 'struct',
      line: 3,
      outer: 'Outer',
    });
    expect(Object.values(scoped.values)).toEqual([
      { name: 'local', type: 'LogA', in: 'Outer', visible: [4, 8, 6, 4] },
      { name: 'y', type: 'LogA', in: 'Outer', visible: [9, 32, 9, 57] },
    ]);
    expect(Object.values(scoped.calls)).toEqual([
      {
        labels: ['', ''],
        args: [{ name: 'local', bound: 1 }, {}],
        receiver: { name: 'sink', bound: 1 },
        region: [2, 4, 6, 5],
        in: 'Outer',
      },
    ]);
    expect(scoped.declarations['9:4']).toMatchObject({ owner: 'Outer', in: 'Outer' });
    // An extension of a type the walk cannot name is no known context.
    expect(scoped.declarations['12:4']).toMatchObject({ in: '' });
    expect(scoped.declarations['12:4']?.owner).toBeUndefined();
  });

  it('records typed throws, and leaves attributed parameters and locals unranked', () => {
    const written = factsOf(`final class S {
    func a(_ x: Int) throws ( MyErr ) -> Int { 0 }
    func b(_ x: Int) rethrows {}
    func c(@W _ x: LogA) {}
}
func g() {
    @Wrapped var w: LogA = LogA()
    let v: LogA = LogA()
}`);
    expect(written.declarations['2:4']).toMatchObject({ throws: 'throws(MyErr)', result: 'Int' });
    expect(written.declarations['3:4']).toMatchObject({ throws: 'rethrows' });
    expect(written.declarations['4:4']?.opaque).toBe(true);
    expect(Object.values(written.values)).toEqual([
      { name: 'v', type: 'LogA', visible: [8, 4, 9, 0] },
    ]);
  });

  it('records where a local can be named, and no value a weak reference holds', () => {
    const blocks = factsOf(`let global = LogA()
weak var weakGlobal = LogA()
final class Holder {
    let member = LogA()
    weak var weakMember = LogA()
    unowned let unownedMember = LogA()
    var computed: Int { let inGetter = LogA(); return 0 }
    func run(flag: Bool) {
        let top = LogA()
        if flag { let inIf = LogA() }
        let run = { let inClosure = LogA() }
        weak var weakLocal = LogA()
    }
}
extension Holder {
    func more(_ x: LogA) {}
}
if true { let inMain = LogA() }`);
    const visible = Object.values(blocks.values).map(({ name, visible }) => [name, visible]);
    expect(Object.fromEntries(visible)).toStrictEqual({
      global: undefined,
      member: undefined,
      unownedMember: undefined,
      computed: undefined,
      inGetter: [7, 24, 7, 55],
      top: [9, 8, 13, 4],
      inIf: [10, 18, 10, 35],
      inClosure: [11, 20, 11, 42],
      inMain: [18, 10, 18, 29],
    });
  });

  it('records what the graph adds to each method node id after the name', () => {
    const ids = factsOf(`final class Sink {
    func eat(_ a: LogA!, _ b: Int) -> Int { 1 }
    func eat(_ a: LogA, _ b: Int) -> Int { 0 }
    func opt(_ a: LogA?, _ b: Int) -> Int { 1 }
    func opt(_ a: LogA, _ b: Int) -> Int { 0 }
    func load(_ a: LogA, _ rest: Int...) -> Int { 0 }
    func take(_ a: LogA, _ b: Int) -> Int { 0 }
    func none() -> Int { 0 }
}
extension Sink {
    func take(_ a: ListB, _ b: Int) -> Int { 1 }
}
func free(_ a: LogA) {}`);
    // Types tell same-arity methods apart only within one body, and leave
    // out '!'; a variadic method gets no arity.
    expect(ids.nodes).toStrictEqual({
      '2:4': '#2~LogA,Int',
      '3:4': '#2~LogA,Int',
      '4:4': '#2~LogA?,Int',
      '5:4': '#2~LogA,Int',
      '6:4': '',
      '7:4': '#2',
      '8:4': '#0',
      '11:4': '#2',
    });
    expect(factsOf('final class S { func f(_ a: Int) {} }\nlet x = \n').nodes).toEqual({});
  });

  it('marks types an attribute or macro may add members to, and records what aliases stand for', () => {
    const marked = factsOf(`@Observable final class Model {}
@objc final class Bridged {}
final class Member { @Published var x: Int = 0 }
final class Safe {
    @available(*, deprecated) func old(_ x: Int) {}
    @MainActor func ui(_ x: Int) {}
}
extension Safe: P {}
@Macro extension Bridged {}
typealias LogAlias = Outer.LogA
typealias Pair<T> = (T, LogB)`);
    expect(marked.open).toEqual(['Bridged', 'Member', 'Model']);
    expect(marked.extensions).toEqual([['Safe', 'P'], ['Bridged']]);
    expect(marked.aliases).toEqual([
      ['LogAlias', 'LogA', 'Outer'],
      ['Pair', 'LogB', 'T'],
    ]);
    expect(factsOf('typealias LogAlias == LogA\n').hiddenAliases).toEqual(['LogAlias']);
  });

  it('notes freestanding macros that may declare names, but not previews or expectations', () => {
    expect(factsOf('#addMembers(Sink.self)\n').macros).toBe(true);
    const tested = factsOf(`#Preview { V() }
func t(s: Sink) { #expect(s.take(LogA(), 1) == 0); _ = s.take(LogA(), 1) }`);
    expect(tested.macros).toBeUndefined();
    expect(Object.keys(tested.calls)).toHaveLength(2);
    // A macro in a body may declare a local the calls there reach.
    expect(factsOf('func t(s: Sink) { #declare(X); _ = s.take(LogA(), 1) }').calls).toEqual({});
  });

  it('records only names and type facts for a file with a parse error', () => {
    const broken = factsOf('class Kept {}\nimport Kit.Tools\nclass Lost: {\n');
    expect(broken.incomplete).toBe(true);
    expect(Object.fromEntries(broken.names)).toEqual({ Kept: 1, Lost: 1 });
    expect(broken.nominals).toEqual([{ name: 'Kept', kind: 'class', line: 1 }]);
    // It may declare any name it mentions, as a member of any type.
    expect(broken.hidden).toEqual(['Kept', 'Kit', 'Lost', 'Tools']);
    expect(facts.hidden).toBeUndefined();
    // A MISSING token is a parse error too.
    const unclosed = factsOf(
      'struct T { func f(_ x: LogA) -> Int { let v: LogA = LogA(); return s.take(v, 1) }',
    );
    expect(unclosed.incomplete).toBe(true);
    expect(unclosed.declarations).toEqual({});
    expect(unclosed.values).toEqual({});
    expect(unclosed.calls).toEqual({});
  });

  it('reads a 20,000-deep nest of types without overflowing the stack', () => {
    const depth = 20000;
    const nested = factsOf(
      'struct S {'.repeat(depth) + ' static let deep = 1 ' + '}'.repeat(depth),
    );
    expect(nested.nominals).toHaveLength(depth);
    expect(nested.nominals.at(-1)).toEqual({ name: 'S', kind: 'struct', line: 1, outer: 'S' });
  });

  it('hands facts only to the file they were recorded for', () => {
    recordSwiftOverloadTypeFacts('A.swift', tree.rootNode);
    expect(collectSwiftOverloadTypeFacts('B.swift')).toBeUndefined();
    expect(collectSwiftOverloadTypeFacts('A.swift')).toBeUndefined();
    recordSwiftOverloadTypeFacts('A.swift', tree.rootNode);
    expect(collectSwiftOverloadTypeFacts('A.swift')).toEqual(facts);
  });

  it('survives worker and parse-cache serialization on the capture side channel', () => {
    expect(extractParsedFile(swiftProvider, SOURCE, 'Facts.swift')).toBeDefined();
    const channel = swiftProvider.collectCaptureSideChannel?.('Facts.swift');
    const restored = JSON.parse(JSON.stringify(structuredClone(channel)));
    expect(restored.overloadTypes).toEqual(facts);
    expect(restored.kind).toBe('swift');
    expect(restored.argumentsByPosition).toBeDefined();
  });
});
