/**
 * #4571 parts (2) and (3): Swift member overloads with the same arity and the
 * same labels narrow by the argument types written in source, an initializer
 * call such as `LogA()` or a value declared with a type, when exactly one
 * overload's parameter types match. Every fixture was checked against swiftc
 * (`-dump-ast`): each linked call goes to the overload swiftc picks, and the
 * call is bound to the declaration swiftc names. Each declined call is one
 * where Swift also ranks by something the written types do not show, where
 * lookup can meet a declaration the facts do not see, where the facts cannot
 * tell which declaration a name means, where access control or a module
 * boundary decides which overloads the call can see, or where the overload
 * shares its graph node with another, so an edge could not tell them apart.
 */
import {
  describe,
  it,
  expect,
  getRelationships,
  useFixture,
  type PipelineResult,
} from '../../../support/fixtures.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';

const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);

/** CALLS edges from `caller` to methods named `member`. */
function overloadTargets(result: PipelineResult, caller: string, member: string): string[] {
  return getRelationships(result, 'CALLS')
    .filter((edge) => edge.source === caller && edge.target === member)
    .map((edge) => edge.rel.targetId)
    .sort();
}

/**
 * Where the calls to `member` in `caller` were bound, as `file#line`. The
 * definition IDs keep apart overloads that share a graph node ID.
 */
function boundIn(result: PipelineResult, caller: string, member: string): string[] {
  const spans = [...result.graph.iterNodes()].flatMap(({ properties: node }) =>
    node.name === caller && node.startLine !== undefined && node.endLine !== undefined
      ? [{ file: node.filePath, from: node.startLine + 1, to: node.endLine + 1 }]
      : [],
  );
  const bound = result.resolutionOutcomes.flatMap((outcome) =>
    outcome.kind === 'resolved' &&
    outcome.name === member &&
    spans.some(
      ({ file, from, to }) =>
        file === outcome.filePath &&
        outcome.range.startLine >= from &&
        outcome.range.startLine <= to,
    )
      ? [/^def:(.+?#\d+):/.exec(outcome.targetId)?.[1] ?? outcome.targetId]
      : [],
  );
  return [...new Set(bound)].sort();
}

/** Why calls to `member` in `caller` were left unlinked. */
function suppressedIn(result: PipelineResult, caller: string, member: string): string[] {
  return result.resolutionOutcomes.flatMap((outcome) =>
    outcome.kind === 'suppressed' &&
    outcome.name === member &&
    outcome.callerId !== undefined &&
    result.graph.getNode(outcome.callerId)?.properties.name === caller
      ? [outcome.reason]
      : [],
  );
}

interface Fixture {
  readonly title: string;
  readonly files: Readonly<Record<string, string>>;
  /** Caller, member, the overload swiftc picks, and where swiftc says it is declared. */
  readonly picks: readonly (readonly [string, string, string, string])[];
  /**
   * Caller and member, where the written types cannot settle the call, and
   * how many such calls the caller makes when more than one.
   */
  readonly declines: readonly (readonly [string, string, number?])[];
}

const FIXTURES: Readonly<Record<string, Fixture>> = {
  moduleName: {
    title: 'an import path does not shadow a project type of the same name',
    files: {
      'Input.swift': `import Foundation
struct Foundation {}
struct Packet {}
struct Sink {
    func send(_ value: Foundation) {}
    func send(_ value: Packet) {}
}
func use(sink: Sink) { sink.send(Foundation()) }
`,
    },
    picks: [['use', 'send', 'Function:Input.swift:Sink.send#1~Foundation', 'Input.swift#5']],
    declines: [],
  },
  inheritedLabels: {
    title: 'only inherited methods with compatible labels compete',
    files: {
      'Input.swift': `struct Packet {}
struct Text {}
class Parent {
    func emit(legacy item: Packet) {}
    func send(item: Any) {}
}
class Child: Parent {
    func emit(item: Packet) {}
    func emit(item: Text) {}
    func send(item: Packet) {}
    func send(item: Text) {}
}
func emitPacket(child: Child) { child.emit(item: Packet()) }
func sendPacket(child: Child) { child.send(item: Packet()) }
`,
    },
    picks: [['emitPacket', 'emit', 'Function:Input.swift:Child.emit#1~Packet', 'Input.swift#8']],
    declines: [['sendPacket', 'send']],
  },
  issue: {
    title: 'the cases from the issue',
    files: {
      'Targets.swift': `class LogA {}
class ListB {}
class Base {}
class Derived: Base {}
class Other {}

struct SameArity {
    static func project(_ log: LogA, _ tick: Int) -> Int { return 0 }
    static func project(_ items: ListB, _ tick: Int) -> Int { return 1 }
}

class Sink {
    func take(_ log: LogA, _ tick: Int) -> Int { return 0 }
    func take(_ items: ListB, _ tick: Int) -> Int { return 1 }

    func pick(_ value: Int) -> Int { return value }
    func pick(_ value: String) -> Int { return 0 }

    func tail(_ log: LogA, _ tick: Int) -> Int { return 0 }
    func tail(_ log: LogA, _ tick: String) -> Int { return 1 }

    func widen(_ base: Base) -> Int { return 0 }
    func widen(_ other: Other) -> Int { return 1 }
}

func makeLog() -> LogA { return LogA() }
`,
      'Callers.swift': `func callSameArityNew() -> Int { return SameArity.project(LogA(), 5) }
func callSameArityNewList() -> Int { return SameArity.project(ListB(), 5) }
func callSameArity(log: LogA) -> Int { return SameArity.project(log, 5) }
func callSameArityList(items: ListB) -> Int { return SameArity.project(items, 5) }

func viaInstanceNew(sink: Sink) -> Int { return sink.take(ListB(), 1) }
func viaInstanceParam(sink: Sink, log: LogA) -> Int { return sink.take(log, 1) }
func viaAnnotatedLocal(sink: Sink) -> Int {
    let items: ListB = ListB()
    return sink.take(items, 1)
}
func viaInferredLocal(sink: Sink) -> Int {
    let made = ListB()
    return sink.take(made, 1)
}
func viaResultLocal(sink: Sink) -> Int {
    let got = makeLog()
    return sink.take(got, 1)
}
func viaShadowedParam(sink: Sink, value: LogA) -> Int {
    let value: ListB = ListB()
    return sink.take(value, 1)
}

func viaLiteral(sink: Sink) -> Int { return sink.pick(5) }
func viaFunctionResult(sink: Sink) -> Int { return sink.take(makeLog(), 1) }
func viaSameFirstType(sink: Sink, log: LogA) -> Int { return sink.tail(log, 5) }
func viaSubclass(sink: Sink, derived: Derived) -> Int { return sink.widen(derived) }
`,
    },
    picks: [
      [
        'callSameArityNew',
        'project',
        'Function:Targets.swift:SameArity.project#2~LogA,Int',
        'Targets.swift#8',
      ],
      [
        'callSameArityNewList',
        'project',
        'Function:Targets.swift:SameArity.project#2~ListB,Int',
        'Targets.swift#9',
      ],
      [
        'callSameArity',
        'project',
        'Function:Targets.swift:SameArity.project#2~LogA,Int',
        'Targets.swift#8',
      ],
      [
        'callSameArityList',
        'project',
        'Function:Targets.swift:SameArity.project#2~ListB,Int',
        'Targets.swift#9',
      ],
      [
        'viaInstanceNew',
        'take',
        'Function:Targets.swift:Sink.take#2~ListB,Int',
        'Targets.swift#14',
      ],
      [
        'viaInstanceParam',
        'take',
        'Function:Targets.swift:Sink.take#2~LogA,Int',
        'Targets.swift#13',
      ],
      [
        'viaAnnotatedLocal',
        'take',
        'Function:Targets.swift:Sink.take#2~ListB,Int',
        'Targets.swift#14',
      ],
      [
        'viaInferredLocal',
        'take',
        'Function:Targets.swift:Sink.take#2~ListB,Int',
        'Targets.swift#14',
      ],
    ],
    declines: [
      // value is bound twice in the function
      ['viaShadowedParam', 'take'],
      // a function result's type is not written
      ['viaResultLocal', 'take'],
      // a lowercase call is not an initializer call
      ['viaFunctionResult', 'take'],
      // literal types are not modeled
      ['viaLiteral', 'pick'],
      // the known argument fits both
      ['viaSameFirstType', 'tail'],
      // the argument needs an upcast
      ['viaSubclass', 'widen'],
    ],
  },
  exact: {
    title: 'exact matches beside supertype, protocol, Optional and Any overloads',
    files: {
      'Input.swift': `class Base {}
class Derived: Base {}
protocol P {}
final class Impl: P {}

final class Sink {
    func take(_ x: Derived, _ n: Int) -> Int { 0 }
    func take(_ x: Base, _ n: Int) -> Int { 1 }
}
final class Sink2 {
    func take(_ x: Impl, _ n: Int) -> Int { 0 }
    func take(_ x: P, _ n: Int) -> Int { 1 }
}
final class Sink4 {
    func take(_ x: Impl, _ n: Int) -> Int { 0 }
    func take(_ x: Impl?, _ n: Int) -> Int { 1 }
}
final class Sink5 {
    func take(_ x: Impl, _ n: Int) -> Int { 0 }
    func take(_ x: Any, _ n: Int) -> Int { 1 }
}
final class Holder {
    let impl: Impl = Impl()
    func viaProperty(s: Sink5) -> Int { s.take(impl, 1) }
}

func exactDerived(s: Sink) -> Int { s.take(Derived(), 1) }
func exactBase(s: Sink) -> Int { s.take(Base(), 1) }
func viaDerivedVar(s: Sink, d: Derived) -> Int { s.take(d, 1) }
func exactImpl(s: Sink2) -> Int { s.take(Impl(), 1) }
func viaP(s: Sink2, p: P) -> Int { s.take(p, 1) }
func promo(s: Sink4) -> Int { s.take(Impl(), 1) }
func anyOverload(s: Sink5) -> Int { s.take(Impl(), 1) }
`,
    },
    picks: [
      ['exactDerived', 'take', 'Function:Input.swift:Sink.take#2~Derived,Int', 'Input.swift#7'],
      ['exactBase', 'take', 'Function:Input.swift:Sink.take#2~Base,Int', 'Input.swift#8'],
      ['viaDerivedVar', 'take', 'Function:Input.swift:Sink.take#2~Derived,Int', 'Input.swift#7'],
      ['exactImpl', 'take', 'Function:Input.swift:Sink2.take#2~Impl,Int', 'Input.swift#11'],
      ['viaP', 'take', 'Function:Input.swift:Sink2.take#2~P,Int', 'Input.swift#12'],
      ['promo', 'take', 'Function:Input.swift:Sink4.take#2~Impl,Int', 'Input.swift#15'],
      ['anyOverload', 'take', 'Function:Input.swift:Sink5.take#2~Impl,Int', 'Input.swift#19'],
      ['viaProperty', 'take', 'Function:Input.swift:Sink5.take#2~Impl,Int', 'Input.swift#19'],
    ],
    declines: [],
  },
  unicode: {
    title: 'non-ASCII type names',
    files: {
      'Input.swift': `class Café {}
class ListB {}

final class Sink {
    func take(_ x: Café, _ n: Int) -> Int { 0 }
    func take(_ x: ListB, _ n: Int) -> Int { 1 }
}

func built(sink: Sink) -> Int { sink.take(Café(), 1) }
func param(sink: Sink, c: Café) -> Int { sink.take(c, 1) }
`,
    },
    picks: [
      ['built', 'take', 'Function:Input.swift:Sink.take#2~Café,Int', 'Input.swift#5'],
      ['param', 'take', 'Function:Input.swift:Sink.take#2~Café,Int', 'Input.swift#5'],
    ],
    declines: [],
  },
  hiddenParent: {
    title: 'file-private superclass methods do not compete with child overloads in another file',
    files: {
      'Base.swift': `class LogA {}
class LogB {}
class Parent {
    fileprivate func take(_ x: Any, _ n: Int) -> Int { 3 }
}
`,
      'Child.swift': `final class Child: Parent {
    func take(_ x: LogA, _ n: Int) -> Int { 1 }
    func take(_ x: LogB, _ n: Int) -> Int { 2 }
}
func picksVisible(_ c: Child) -> Int { c.take(LogA(), 1) }
`,
    },
    picks: [
      ['picksVisible', 'take', 'Function:Child.swift:Child.take#2~LogA,Int', 'Child.swift#2'],
    ],
    declines: [],
  },
  xfile: {
    title: 'overloads split across files and an extension',
    files: {
      'Types.swift': `class LogA {}
class ListB {}

final class Sink {
    func take(_ x: LogA, _ n: Int) -> Int { 0 }
}
`,
      'Ext.swift': `extension Sink {
    func take(_ x: ListB, _ n: Int) -> Int { 1 }
}
`,
      'Callers.swift': `func built(sink: Sink) -> Int { sink.take(ListB(), 1) }
func param(sink: Sink, log: LogA) -> Int { sink.take(log, 1) }
func local(sink: Sink) -> Int {
    let items: ListB = ListB()
    return sink.take(items, 1)
}
`,
    },
    picks: [
      ['built', 'take', 'Function:Ext.swift:Sink.take#2', 'Ext.swift#2'],
      ['param', 'take', 'Function:Types.swift:Sink.take#2', 'Types.swift#5'],
      ['local', 'take', 'Function:Ext.swift:Sink.take#2', 'Ext.swift#2'],
    ],
    declines: [],
  },
  chain: {
    title: 'chained calls, which share a start position',
    files: {
      'Input.swift': `class LogA {}
class ListB {}

final class Out {
    func put(_ log: LogA, _ n: Int) -> Int { 0 }
    func put(_ v: Int, _ n: Int) -> Int { 1 }
}

final class Sink {
    func take(_ log: LogA, _ tick: Int) -> Out { Out() }
    func take(_ items: ListB, _ tick: Int) -> Out { Out() }
}

func chainLiteral(sink: Sink) -> Int { sink.take(LogA(), 1).put(7, 2) }
func chainBoth(sink: Sink, items: ListB) -> Int { sink.take(items, 1).put(LogA(), 2) }
`,
    },
    picks: [
      ['chainLiteral', 'take', 'Function:Input.swift:Sink.take#2~LogA,Int', 'Input.swift#10'],
      ['chainBoth', 'take', 'Function:Input.swift:Sink.take#2~ListB,Int', 'Input.swift#11'],
    ],
    declines: [],
  },
  failable: {
    title: 'initializer calls that can build an Optional',
    files: {
      'Input.swift': `import Foundation

enum Level: Int { case low = 0, high = 1 }
final class Parsed { init?(text: String) { if text.isEmpty { return nil } } }
class Model { init?(json: String) { if json.isEmpty { return nil } } }
final class Derived: Model {}
protocol Loadable { init() }
extension Loadable {
    init?(path: String) {
        if path.isEmpty { return nil }
        self.init()
    }
}
struct Asset: Loadable { init() {} }
final class Link: NSURL {}
final class Plain {}

final class Sink {
    func put(_ level: Level, _ tick: Int) -> Int { 0 }
    func put(_ level: Level?, _ tick: Int) -> Int { 1 }
    func eat(_ p: Parsed, _ tick: Int) -> Int { 0 }
    func eat(_ p: Parsed?, _ tick: Int) -> Int { 1 }
    func derive(_ d: Derived, _ n: Int) -> Int { 0 }
    func derive(_ d: Derived?, _ n: Int) -> Int { 1 }
    func asset(_ a: Asset, _ n: Int) -> Int { 0 }
    func asset(_ a: Asset?, _ n: Int) -> Int { 1 }
    func link(_ l: Link, _ n: Int) -> Int { 0 }
    func link(_ l: Link?, _ n: Int) -> Int { 1 }
    func load(_ url: URL, _ retries: Int) -> Int { 0 }
    func load(_ url: URL?, _ retries: Int) -> Int { 1 }
    func set(_ value: Int, _ key: String) -> Int { 0 }
    func set(_ value: Int?, _ key: String) -> Int { 1 }
    func plain(_ p: Plain, _ n: Int) -> Int { 0 }
    func plain(_ p: Plain?, _ n: Int) -> Int { 1 }
}

func rawValueInit(sink: Sink) -> Int { sink.put(Level(rawValue: 1), 1) }
func rawValueLocal(sink: Sink) -> Int {
    let level = Level(rawValue: 1)
    return sink.put(level, 1)
}
func failableInit(sink: Sink) -> Int { sink.eat(Parsed(text: "x"), 1) }
func failableLocal(sink: Sink) -> Int {
    let p = Parsed(text: "y")
    return sink.eat(p, 1)
}
func inheritedInit(sink: Sink) -> Int { sink.derive(Derived(json: "{}"), 1) }
func protocolInit(sink: Sink) -> Int { sink.asset(Asset(path: "a"), 1) }
func externalBase(sink: Sink, text: String) -> Int { sink.link(Link(string: text), 1) }
func sdkInit(sink: Sink, text: String) -> Int { sink.load(URL(string: text), 3) }
func stdlibInit(sink: Sink, text: String) -> Int { sink.set(Int(text), "limit") }
func totalInit(sink: Sink) -> Int { sink.plain(Plain(), 1) }
`,
    },
    picks: [
      ['totalInit', 'plain', 'Function:Input.swift:Sink.plain#2~Plain,Int', 'Input.swift#33'],
    ],
    declines: [
      // init(rawValue:) is failable
      ['rawValueInit', 'put'],
      // init(rawValue:) is failable
      ['rawValueLocal', 'put'],
      // init? in the type
      ['failableInit', 'eat'],
      // init? in the type
      ['failableLocal', 'eat'],
      // init? inherited from a superclass
      ['inheritedInit', 'derive'],
      // init? from a protocol extension
      ['protocolInit', 'asset'],
      // a superclass outside the project
      ['externalBase', 'link'],
      // a type outside the project
      ['sdkInit', 'load'],
      // a type outside the project
      ['stdlibInit', 'set'],
    ],
  },
  static: {
    title: 'static and instance overloads',
    files: {
      'Input.swift': `class Base {}
class LogA: Base {}

struct SameArity {
    static func project(_ log: Base, _ tick: Int) -> Int { 0 }
    func project(_ log: LogA, _ tick: Int) -> Int { 1 }
}
struct Reverse {
    static func run(_ log: LogA, _ tick: Int) -> Int { 0 }
    func run(_ log: Base, _ tick: Int) -> Int { 1 }
}
struct Both {
    func run(_ log: LogA, _ tick: Int) -> Int { 0 }
    func run(_ log: Base, _ tick: Int) -> Int { 1 }
}

func staticCall() -> Int { SameArity.project(LogA(), 5) }
func instanceCall(s: SameArity) -> Int { s.project(LogA(), 5) }
func reverseInstance(r: Reverse) -> Int { r.run(LogA(), 5) }
func reverseStatic() -> Int { Reverse.run(LogA(), 5) }
func instanceOnly(b: Both) -> Int { b.run(LogA(), 5) }
`,
    },
    picks: [['instanceOnly', 'run', 'Function:Input.swift:Both.run#2~LogA,Int', 'Input.swift#13']],
    declines: [
      // only the static overload fits a type receiver
      ['staticCall', 'project'],
      // static and instance overloads differ
      ['instanceCall', 'project'],
      // only the instance overload fits an instance receiver
      ['reverseInstance', 'run'],
      // static and instance overloads differ
      ['reverseStatic', 'run'],
    ],
  },
  nested: {
    title: 'type names that a nested type or typealias shadows',
    files: {
      'Input.swift': `class Base {}
class Item: Base {}

struct Store {
    struct Item {}
    func add(_ x: Item, _ n: Int) -> Int { 0 }
    func add(_ x: Base, _ n: Int) -> Int { 1 }
}

func topLevelItem(store: Store) -> Int { store.add(Item(), 1) }
func topLevelItemParam(store: Store, item: Item) -> Int { store.add(item, 1) }

final class Bin {
    func put(_ x: Item, _ n: Int) -> Int { 0 }
    func put(_ x: Base, _ n: Int) -> Int { 1 }
}

struct Shelf {
    final class Item: Base {}
    func fill(bin: Bin) -> Int { bin.put(Item(), 1) }
    func fillParam(bin: Bin, item: Item) -> Int { bin.put(item, 1) }
}

class ListB {}
struct Ctx {
    typealias LogA = ListB
}
final class Sink {
    func take(_ x: LogA, _ n: Int) -> Int { 0 }
    func take(_ x: ListB, _ n: Int) -> Int { 1 }
}
class LogA {}
extension Ctx {
    func call(sink: Sink) -> Int { sink.take(LogA(), 1) }
}
func direct(sink: Sink) -> Int { sink.take(ListB(), 1) }
`,
    },
    picks: [['direct', 'take', 'Function:Input.swift:Sink.take#2~ListB,Int', 'Input.swift#30']],
    declines: [
      // Item in Store's parameter is Store.Item
      ['topLevelItem', 'add'],
      // Item in Store's parameter is Store.Item
      ['topLevelItemParam', 'add'],
      // Item() in Shelf builds Shelf.Item
      ['fill', 'put'],
      // item in Shelf is a Shelf.Item
      ['fillParam', 'put'],
      // LogA in Ctx is a typealias
      ['call', 'take'],
    ],
  },
  local: {
    title: 'type names that a local type, method or enum case shadows',
    files: {
      'Input.swift': `class LogA {}
final class Sink {
    func take(_ x: LogA, _ n: Int) -> Int { 0 }
    func take(_ x: Any, _ n: Int) -> Int { 1 }
}
func localType(sink: Sink) -> Int {
    struct LogA {}
    return sink.take(LogA(), 1)
}

class ListB {}
class Mark {}
final class Board {
    func pin(_ x: Mark, _ n: Int) -> Int { 0 }
    func pin(_ x: ListB, _ n: Int) -> Int { 1 }
}
struct Maker {
    func Mark() -> ListB { ListB() }
    func useMark(board: Board) -> Int { board.pin(Mark(), 1) }
}
func outside(board: Board) -> Int { board.pin(ListB(), 1) }

class Note {}
final class Pad {
    func jot(_ x: Note, _ n: Int) -> Int { 0 }
    func jot(_ x: Any, _ n: Int) -> Int { 1 }
}
enum Shape {
    case Note(Int)
    static func useNote(pad: Pad) -> Int { pad.jot(Note(1), 1) }
}
`,
    },
    picks: [['outside', 'pin', 'Function:Input.swift:Board.pin#2~ListB,Int', 'Input.swift#15']],
    declines: [
      // LogA() builds the local LogA
      ['localType', 'take'],
      // Mark() calls the method
      ['useMark', 'pin'],
      // Note(1) builds the enum case
      ['useNote', 'jot'],
    ],
  },
  generic: {
    title: 'generic and constrained contexts',
    files: {
      'Input.swift': `class Base {}
class Element: Base {}

struct Bag<Element> {
    func add(_ x: Element, _ n: Int) -> Int { 0 }
    func add(_ x: Base, _ n: Int) -> Int { 1 }
}
final class Sink {
    func take<Element>(_ x: Element, _ n: Int) -> Int { 0 }
    func take(_ x: Base, _ n: Int) -> Int { 1 }
}
func bag(b: Bag<Int>) -> Int { b.add(Element(), 1) }
func bagParam(b: Bag<Int>, e: Element) -> Int { b.add(e, 1) }
func genericFn(sink: Sink) -> Int { sink.take(Element(), 1) }

struct Box<T> {
    let value: T
    init(_ value: T) { self.value = value }
}
extension Box {
    func merge(_ o: Box, _ n: Int) -> Int { 0 }
    func merge(_ o: Any, _ n: Int) -> Int { 1 }
}
func inferredInline(b: Box<String>) -> Int { b.merge(Box(5), 1) }
func inferredLocal(b: Box<String>) -> Int {
    let other = Box(5)
    return b.merge(other, 1)
}

final class Impl: Base {}
struct Opaque {}
func makeOpaque() -> Opaque { Opaque() }
final class Constrained {
    func take<T: Hashable>(_ x: Impl, _ y: T) -> Int { 0 }
    func take<T>(_ x: Base, _ y: T) -> Int { 1 }
}
struct Shelf<T> {}
extension Shelf where T: Equatable {
    func put(_ x: Impl, _ n: Int) -> Int { 0 }
}
extension Shelf {
    func put(_ x: Base, _ n: Int) -> Int { 1 }
}
func constrained(s: Constrained) -> Int { s.take(Impl(), makeOpaque()) }
func conditional(b: Shelf<Opaque>) -> Int { b.put(Impl(), 1) }

struct Holder<T> {
    func put(_ x: T, _ n: Int) -> Int { 0 }
    func put(_ x: Any, _ n: Int) -> Int { 1 }
}
func genericLocal<T>(h: Holder<Int>, v: T) -> Int {
    let w: T = v
    return h.put(w, 1)
}

final class Plainer {
    func take(_ x: Impl, _ n: Int) -> Int { 0 }
    func take(_ x: Base, _ n: Int) -> Int { 1 }
}
func control(p: Plainer) -> Int { p.take(Impl(), 1) }
`,
    },
    picks: [['control', 'take', 'Function:Input.swift:Plainer.take#2~Impl,Int', 'Input.swift#57']],
    declines: [
      // Element is the generic parameter
      ['bag', 'add'],
      // Element is the generic parameter
      ['bagParam', 'add'],
      // a generic overload
      ['genericFn', 'take'],
      // Box(5) builds a Box<Int>
      ['inferredInline', 'merge'],
      // Box(5) builds a Box<Int>
      ['inferredLocal', 'merge'],
      // generic constraints
      ['constrained', 'take'],
      // a conditional extension
      ['conditional', 'put'],
      // T is a generic parameter
      ['genericLocal', 'put'],
    ],
  },
  members: {
    title: 'values that inherited or extension members shadow',
    files: {
      'Input.swift': `class LogA {}
class ListB {}

let log: LogA = LogA()

final class Sink {
    func take(_ x: LogA, _ n: Int) -> Int { 0 }
    func take(_ x: ListB, _ n: Int) -> Int { 1 }
}

class Base {
    var log: ListB = ListB()
}
final class Child: Base {
    func inherited(sink: Sink) -> Int { sink.take(log, 1) }
}

final class Extended {}
extension Extended {
    var log: ListB { ListB() }
}
extension Extended {
    func viaExtensionProperty(sink: Sink) -> Int { sink.take(log, 1) }
}

func global(sink: Sink) -> Int { sink.take(log, 1) }
`,
    },
    picks: [['global', 'take', 'Function:Input.swift:Sink.take#2~LogA,Int', 'Input.swift#7']],
    declines: [
      // log is the inherited property
      ['inherited', 'take'],
      // log is the extension property
      ['viaExtensionProperty', 'take'],
    ],
  },
  values: {
    title: 'inout, implicitly unwrapped and inferred values',
    files: {
      'Input.swift': `class Base {}
class LogA: Base {}
class ListB {}
final class Matrix { subscript(i: Int) -> ListB { ListB() } }

final class Sink {
    func take(_ x: inout LogA, _ n: Int) -> Int { 0 }
    func take(_ x: Base, _ n: Int) -> Int { 1 }
}
final class Sink2 {
    func take(_ x: LogA!, _ n: Int) -> Int { 0 }
    func take(_ x: Base, _ n: Int) -> Int { 1 }
}
final class Sink3 {
    func take(_ log: LogA, _ tick: Int) -> Int { 0 }
    func take(_ log: LogA?, _ tick: Int) -> Int { 1 }
    func grid(_ m: Matrix, _ tick: Int) -> Int { 0 }
    func grid(_ items: ListB, _ tick: Int) -> Int { 1 }
}

func noAmp(sink: Sink, log: LogA) -> Int { sink.take(log, 1) }
func iuoSlotParam(sink: Sink2, log: LogA) -> Int { sink.take(log, 1) }
func iuoSlotInline(sink: Sink2) -> Int { sink.take(LogA(), 1) }
func iuoParam(sink: Sink3, log: LogA!) -> Int { sink.take(log, 1) }
func iuoLocal(sink: Sink3) -> Int {
    let log: LogA! = LogA()
    return sink.take(log, 1)
}
func subscripted(sink: Sink3, m: Matrix) -> Int {
    let row = m[0]
    return sink.grid(row, 1)
}
func copied(sink: Sink3, m: Matrix) -> Int {
    let other = m
    return sink.grid(other, 1)
}
func inoutParam(sink: Sink3, log: inout LogA) -> Int { sink.take(log, 1) }
func plainParam(sink: Sink3, log: LogA) -> Int { sink.take(log, 1) }
`,
    },
    picks: [['plainParam', 'take', 'Function:Input.swift:Sink3.take#2~LogA,Int', 'Input.swift#15']],
    declines: [
      // an inout parameter needs &
      ['noAmp', 'take'],
      // an implicitly unwrapped parameter type
      ['iuoSlotParam', 'take'],
      // an implicitly unwrapped parameter type
      ['iuoSlotInline', 'take'],
      // an implicitly unwrapped argument
      ['iuoParam', 'take'],
      // an implicitly unwrapped argument
      ['iuoLocal', 'take'],
      // a subscript result's type is not written
      ['subscripted', 'grid'],
      // a copy's type is not written
      ['copied', 'grid'],
      // an inout argument
      ['inoutParam', 'take'],
    ],
  },
  traits: {
    title: 'attributes, effects, results and supertype overloads',
    files: {
      'Input.swift': `class Base {}
class LogA: Base {}
class ListB {}

final class Disfavored {
    @_disfavoredOverload func take(_ x: LogA, _ n: Int) -> Int { 0 }
    func take(_ x: Base, _ n: Int) -> Int { 1 }
}
final class Unavailable {
    @available(*, unavailable) func take(_ x: LogA, _ n: Int) -> Int { 0 }
    func take(_ x: Base, _ n: Int) -> Int { 1 }
}
final class AsyncOnly {
    func take(_ x: LogA, _ n: Int) async -> Int { 0 }
    func take(_ x: Base, _ n: Int) -> Int { 1 }
}
struct Counter {
    mutating func bump(_ x: LogA, _ n: Int) -> Int { 0 }
    func bump(_ x: Base, _ n: Int) -> Int { 1 }
}
final class Giver {
    func give(_ x: LogA, _ n: Int) -> Int { 0 }
    func give(_ x: Base, _ n: Int) -> String { "" }
}
class Parent {
    func take(_ x: LogA, _ n: Int) -> Int { 0 }
}
final class Child: Parent {
    func take(_ x: LogA, _ n: Any) -> Int { 1 }
    func take(_ x: ListB, _ n: Any) -> Int { 2 }
}
protocol Feeder {}
extension Feeder {
    func feed(_ x: LogA, _ n: Int) -> Int { 0 }
}
final class Farm: Feeder {
    func feed(_ x: LogA, _ n: Any) -> Int { 1 }
    func feed(_ x: ListB, _ n: Any) -> Int { 2 }
}
final class Isolated {
    nonisolated func run(_ x: LogA, _ n: Int) -> Int { 0 }
    func run(_ x: Base, _ n: Int) -> Int { 1 }
}
final class Fine {
    func take(_ x: LogA, _ n: Int) -> Int { 0 }
    func take(_ x: Base, _ n: Int) -> Int { 1 }
}

func disfavored(s: Disfavored) -> Int { s.take(LogA(), 1) }
func unavailable(s: Unavailable) -> Int { s.take(LogA(), 1) }
func syncContext(s: AsyncOnly) -> Int { s.take(LogA(), 1) }
func letReceiver(c: Counter) -> Int { c.bump(LogA(), 1) }
func resultContext(g: Giver) -> String { g.give(LogA(), 1) }
func inheritedBetter(c: Child) -> Int { c.take(LogA(), 1) }
func protocolBetter(f: Farm) -> Int { f.feed(LogA(), 1) }
func isolation(i: Isolated) -> Int { i.run(LogA(), 1) }
func control(f: Fine) -> Int { f.take(LogA(), 1) }
`,
    },
    picks: [['control', 'take', 'Function:Input.swift:Fine.take#2~LogA,Int', 'Input.swift#45']],
    declines: [
      // @_disfavoredOverload
      ['disfavored', 'take'],
      // @available(*, unavailable)
      ['unavailable', 'take'],
      // an async overload
      ['syncContext', 'take'],
      // a mutating overload
      ['letReceiver', 'bump'],
      // the result types differ
      ['resultContext', 'give'],
      // a better overload in the superclass
      ['inheritedBetter', 'take'],
      // a better overload in a protocol extension
      ['protocolBetter', 'feed'],
      // nonisolated
      ['isolation', 'run'],
    ],
  },
  names: {
    title: 'type names that a local binding reuses',
    files: {
      'Input.swift': `class LogA {}
class ListB {}

final class Sink {
    func take(_ x: LogA, _ n: Int) -> Int { 0 }
    func take(_ x: ListB, _ n: Int) -> Int { 1 }
}

func forIn(sink: Sink, makers: [() -> ListB]) -> Int {
    var total = 0
    for LogA in makers { total += sink.take(LogA(), 1) }
    return total
}

func ifLet(sink: Sink, maker: (() -> ListB)?) -> Int {
    if let LogA = maker { return sink.take(LogA(), 1) }
    return 0
}

func guardLet(sink: Sink, maker: (() -> ListB)?) -> Int {
    guard let LogA = maker else { return 0 }
    return sink.take(LogA(), 1)
}

func whileLet(sink: Sink, makers: [() -> ListB]) -> Int {
    var it = makers.makeIterator()
    var total = 0
    while let LogA = it.next() { total += sink.take(LogA(), 1) }
    return total
}

func tupleSecond(sink: Sink, a: @escaping () -> ListB, b: @escaping () -> ListB) -> Int {
    let (first, LogA) = (a, b)
    _ = first
    return sink.take(LogA(), 1)
}

func caseLet(sink: Sink, maker: (() -> ListB)?) -> Int {
    switch maker {
    case let LogA?: return sink.take(LogA(), 1)
    default: return 0
    }
}

func captureList(sink: Sink, maker: @escaping () -> ListB) -> Int {
    let run = { [LogA = maker] in sink.take(LogA(), 1) }
    return run()
}

func control(sink: Sink) -> Int { sink.take(ListB(), 1) }
`,
    },
    picks: [['control', 'take', 'Function:Input.swift:Sink.take#2~ListB,Int', 'Input.swift#6']],
    declines: [
      // LogA is the loop variable
      ['forIn', 'take'],
      // LogA is an if-let binding
      ['ifLet', 'take'],
      // LogA is a guard binding
      ['guardLet', 'take'],
      // LogA is a while-let binding
      ['whileLet', 'take'],
      // LogA is bound by a tuple pattern
      ['tupleSecond', 'take'],
      // LogA is bound by a case pattern
      ['caseLet', 'take'],
      // LogA is a capture list entry
      ['captureList', 'take'],
    ],
  },
  shadow: {
    title: 'values that an inner binding shadows',
    files: {
      'Input.swift': `class ListB {}

final class Sink {
    func take(_ x: ListB, _ n: Int) -> Int { 0 }
    func take(_ x: Any, _ n: Int) -> Int { 1 }
}

func makeAny() -> Any { 0 }
func fail() throws {}

// Inner declarations of log that shadow the one declared with a type.
func innerDo(sink: Sink, log: Any) -> Int {
    let log: ListB = ListB()
    _ = log
    do {
        let log = makeAny()
        return sink.take(log, 1)
    }
}
func closureParam(sink: Sink, log: ListB) -> Int {
    [makeAny()].map { log in sink.take(log, 1) }.first ?? 0
}
func forInShadow(sink: Sink, log: ListB, anys: [Any]) -> Int {
    var total = 0
    for log in anys { total += sink.take(log, 1) }
    return total
}
func ifLetShadow(sink: Sink, log: ListB, maybe: Any?) -> Int {
    if let log = maybe { return sink.take(log, 1) }
    return 0
}
func ifLetShorthand(sink: Sink, log: ListB?) -> Int {
    if let log { return sink.take(log, 1) }
    return 0
}
func guardShadow(sink: Sink, log: ListB, maybe: Any?) -> Int {
    guard let log = maybe else { return 0 }
    return sink.take(log, 1)
}
func tupleShadow(sink: Sink, log: ListB) -> Int {
    let (log, _) = (makeAny(), 1)
    return sink.take(log, 1)
}
func caseShadow(sink: Sink, log: ListB, value: Any) -> Int {
    switch value {
    case let log as Int: return sink.take(log, 1)
    default: return 0
    }
}
func catchShadow(sink: Sink, log: ListB) -> Int {
    do { try fail() } catch let log { return sink.take(log, 1) }
    return 0
}
func localFunc(sink: Sink, log: ListB) -> Int {
    func inner(_ log: Any) -> Int { sink.take(log, 1) }
    return inner(log)
}
func nestedClosureTyped(sink: Sink, log: ListB) -> Int {
    let run = { (log: Any) -> Int in sink.take(log, 1) }
    return run(log)
}
var globalLog: ListB = ListB()
func globalShadowedByLocal(sink: Sink) -> Int {
    let globalLog = makeAny()
    return sink.take(globalLog, 1)
}

func unshadowed(sink: Sink, log: ListB) -> Int { sink.take(log, 1) }
`,
    },
    picks: [['unshadowed', 'take', 'Function:Input.swift:Sink.take#2~ListB,Int', 'Input.swift#4']],
    declines: [
      // a local in a do block
      ['innerDo', 'take'],
      // a closure parameter
      ['closureParam', 'take'],
      // a loop variable
      ['forInShadow', 'take'],
      // an if-let binding
      ['ifLetShadow', 'take'],
      // an if-let shorthand unwraps the Optional
      ['ifLetShorthand', 'take'],
      // a guard binding
      ['guardShadow', 'take'],
      // a tuple pattern
      ['tupleShadow', 'take'],
      // a case pattern
      ['caseShadow', 'take'],
      // a catch pattern
      ['catchShadow', 'take'],
      // a local function's parameter
      ['inner', 'take'],
      // a closure parameter with a type
      ['nestedClosureTyped', 'take'],
      // a local that shadows a global
      ['globalShadowedByLocal', 'take'],
    ],
  },
  sdkext: {
    title: 'type names that a library generic parameter shadows',
    files: {
      'Input.swift': `struct Element {}
struct Value {}

final class Sink {
    func take(_ x: Element, _ n: Int) -> Int { 0 }
    func take(_ x: Any, _ n: Int) -> Int { 1 }
    func give(_ x: Value, _ n: Int) -> Int { 2 }
    func give(_ x: Any, _ n: Int) -> Int { 3 }
}

// In extensions of generic library types, Element and Value are their generic parameters.
extension Array {
    func arrayParam(sink: Sink, e: Element) -> Int { sink.take(e, 1) }
    func arrayLocal(sink: Sink) -> Int {
        let e: Element = self[0]
        return sink.take(e, 1)
    }
}
extension Array where Element == Int {
    func arrayInline(sink: Sink) -> Int { sink.take(Element(), 1) }
}
extension Dictionary {
    func dictionaryParam(sink: Sink, v: Value) -> Int { sink.give(v, 1) }
}

func fileScope(sink: Sink, v: Value) -> Int { sink.give(v, 1) }
`,
    },
    picks: [['fileScope', 'give', 'Function:Input.swift:Sink.give#2~Value,Int', 'Input.swift#7']],
    declines: [
      // Element is Array's generic parameter
      ['arrayParam', 'take'],
      // Element is Array's generic parameter
      ['arrayLocal', 'take'],
      // Element is Int here
      ['arrayInline', 'take'],
      // Value is Dictionary's generic parameter
      ['dictionaryParam', 'give'],
    ],
  },
  assoc: {
    title: 'type names that a library associated type shadows',
    files: {
      'Input.swift': `struct Element {}
struct ID {}

final class Sink {
    func take(_ x: Element, _ n: Int) -> Int { 0 }
    func take(_ x: Any, _ n: Int) -> Int { 1 }
    func give(_ x: ID, _ n: Int) -> Int { 2 }
    func give(_ x: Any, _ n: Int) -> Int { 3 }
}

// Inside a Sequence, Element is the associated type (Int here), not the struct.
struct Numbers: Sequence {
    func makeIterator() -> IndexingIterator<[Int]> { [1, 2].makeIterator() }
    func numbersInline(sink: Sink) -> Int { sink.take(Element(), 1) }
    func numbersLocal(sink: Sink) -> Int {
        let e = Element()
        return sink.take(e, 1)
    }
    func numbersAnnotated(sink: Sink) -> Int {
        let e: Element = 5
        return sink.take(e, 1)
    }
    func numbersParam(sink: Sink, e: Element) -> Int { sink.take(e, 1) }
}

// Inside an Identifiable type, ID is the associated type (String here).
struct User: Identifiable {
    let id: String
    func userInline(sink: Sink) -> Int { sink.give(ID(), 1) }
    func userParam(sink: Sink, other: ID) -> Int { sink.give(other, 1) }
}

func fileScope(sink: Sink) -> Int { sink.take(Element(), 1) }
`,
    },
    picks: [['fileScope', 'take', 'Function:Input.swift:Sink.take#2~Element,Int', 'Input.swift#5']],
    declines: [
      // Element() builds the associated type, Int
      ['numbersInline', 'take'],
      // Element() builds the associated type, Int
      ['numbersLocal', 'take'],
      // e has the associated type, Int
      ['numbersAnnotated', 'take'],
      // a library conformance can bring member types
      ['numbersParam', 'take'],
      // ID() builds the associated type, String
      ['userInline', 'give'],
      // a library conformance can bring member types
      ['userParam', 'give'],
    ],
  },
  sdknested: {
    title: 'type names that a library member type shadows',
    files: {
      'Input.swift': `import Foundation

struct OutputFormatting {}
struct Options {}

final class Sink {
    func take(_ x: OutputFormatting, _ n: Int) -> Int { 0 }
    func take(_ x: Any, _ n: Int) -> Int { 1 }
    func give(_ x: Options, _ n: Int) -> Int { 2 }
    func give(_ x: Any, _ n: Int) -> Int { 3 }
}

// Inside a JSONEncoder subclass, OutputFormatting is JSONEncoder.OutputFormatting.
final class Encoder: JSONEncoder {
    func encoderInline(sink: Sink) -> Int { sink.take(OutputFormatting(), 1) }
    func encoderLocal(sink: Sink) -> Int {
        let f = OutputFormatting()
        return sink.take(f, 1)
    }
}

// Inside an NSRegularExpression subclass, Options is NSRegularExpression.Options.
final class Pattern: NSRegularExpression {
    func patternInline(sink: Sink) -> Int { sink.give(Options(), 1) }
}

func fileScope(sink: Sink) -> Int { sink.take(OutputFormatting(), 1) }
`,
    },
    picks: [
      [
        'fileScope',
        'take',
        'Function:Input.swift:Sink.take#2~OutputFormatting,Int',
        'Input.swift#7',
      ],
    ],
    declines: [
      // OutputFormatting is JSONEncoder.OutputFormatting
      ['encoderInline', 'take'],
      // OutputFormatting is JSONEncoder.OutputFormatting
      ['encoderLocal', 'take'],
      // Options is NSRegularExpression.Options
      ['patternInline', 'give'],
    ],
  },
  owners: {
    title: 'overloads in types that inherit library types',
    files: {
      'Input.swift': `import Foundation

struct Element {}
struct OutputFormatting {}

// Overloads in types that inherit library types, whose member types and
// overloads the facts do not see.
final class SequenceSink: Sequence {
    func makeIterator() -> IndexingIterator<[Int]> { [1].makeIterator() }
    func take(_ x: Element, _ n: Int) -> Int { 0 }
    func take(_ x: Any, _ n: Int) -> Int { 1 }
}

// Here OutputFormatting in the parameter is JSONEncoder.OutputFormatting.
final class EncoderSink: JSONEncoder, @unchecked Sendable {
    func take(_ x: OutputFormatting, _ n: Int) -> Int { 0 }
    func take(_ x: Any, _ n: Int) -> Int { 1 }
}

final class PlainSink {
    func take(_ x: OutputFormatting, _ n: Int) -> Int { 0 }
    func take(_ x: Any, _ n: Int) -> Int { 1 }
}

func sequenceInline(sink: SequenceSink) -> Int { sink.take(Element(), 1) }
func sequenceParam(sink: SequenceSink, e: Element) -> Int { sink.take(e, 1) }
func encoderInline(sink: EncoderSink) -> Int { sink.take(OutputFormatting(), 1) }
func encoderParam(sink: EncoderSink, f: OutputFormatting) -> Int { sink.take(f, 1) }
func plain(sink: PlainSink, f: OutputFormatting) -> Int { sink.take(f, 1) }
`,
    },
    picks: [
      [
        'plain',
        'take',
        'Function:Input.swift:PlainSink.take#2~OutputFormatting,Int',
        'Input.swift#21',
      ],
    ],
    declines: [
      // a library conformance can bring overloads
      ['sequenceInline', 'take'],
      // a library conformance can bring overloads
      ['sequenceParam', 'take'],
      // OutputFormatting in the overload is JSONEncoder.OutputFormatting
      ['encoderInline', 'take'],
      // OutputFormatting in the overload is JSONEncoder.OutputFormatting
      ['encoderParam', 'take'],
    ],
  },
  codable: {
    title: 'failable initializers that library protocol extensions add',
    files: {
      'Input.swift': `import Foundation

// A common helper: a failable initializer on every Decodable type.
extension Decodable {
    init?(jsonString: String) {
        guard let data = jsonString.data(using: .utf8),
              let value = try? JSONDecoder().decode(Self.self, from: data) else { return nil }
        self = value
    }
}

protocol Defaultable { init() }
extension Equatable where Self: Defaultable {
    init?(text: String) {
        if text.isEmpty { return nil }
        self.init()
    }
}

// Codable is Decodable & Encodable; Hashable refines Equatable.
struct User: Codable { var name: String = "" }
struct Tag: Hashable, Defaultable {}

final class Sink {
    func take(_ x: User, _ n: Int) -> Int { 0 }
    func take(_ x: User?, _ n: Int) -> Int { 1 }
    func give(_ x: Tag, _ n: Int) -> Int { 2 }
    func give(_ x: Tag?, _ n: Int) -> Int { 3 }
}

func decoded(sink: Sink) -> Int { sink.take(User(jsonString: "{}"), 1) }
func decodedLocal(sink: Sink) -> Int {
    let user = User(jsonString: "{}")
    return sink.take(user, 1)
}
func refined(sink: Sink) -> Int { sink.give(Tag(text: "x"), 1) }
`,
    },
    picks: [],
    declines: [
      // init?(jsonString:) from extension Decodable
      ['decoded', 'take'],
      // init?(jsonString:) from extension Decodable
      ['decodedLocal', 'take'],
      // init?(text:) from extension Equatable
      ['refined', 'give'],
    ],
  },
  alias: {
    title: 'extensions written through a typealias',
    files: {
      'Input.swift': `struct LogA {}
typealias LogAlias = LogA

// A failable initializer added through a typealias.
extension LogAlias {
    init?(text: String) {
        if text.isEmpty { return nil }
        self.init()
    }
}

protocol Parseable { init() }
extension Parseable {
    init?(raw: Int) {
        if raw < 0 { return nil }
        self.init()
    }
}

struct LogB {}
typealias LogBAlias = LogB
// A conformance (bringing a failable initializer) added through a typealias.
extension LogBAlias: Parseable {}

final class Sink {
    func take(_ x: LogA, _ n: Int) -> Int { 0 }
    func take(_ x: LogA?, _ n: Int) -> Int { 1 }
    func give(_ x: LogB, _ n: Int) -> Int { 2 }
    func give(_ x: LogB?, _ n: Int) -> Int { 3 }
}

func aliasInit(sink: Sink) -> Int { sink.take(LogA(text: "x"), 1) }
func aliasInitLocal(sink: Sink) -> Int {
    let a = LogA(text: "y")
    return sink.take(a, 1)
}
func aliasConformance(sink: Sink) -> Int { sink.give(LogB(raw: 1), 1) }
func aliasConformanceLocal(sink: Sink) -> Int {
    let b = LogB(raw: 2)
    return sink.give(b, 1)
}
`,
    },
    picks: [],
    declines: [
      // init?(text:) from an extension of the alias
      ['aliasInit', 'take'],
      // init?(text:) from an extension of the alias
      ['aliasInitLocal', 'take'],
      // init?(raw:) from a conformance added through the alias
      ['aliasConformance', 'give'],
      // init?(raw:) from a conformance added through the alias
      ['aliasConformanceLocal', 'give'],
    ],
  },
  implicit: {
    title: 'values Swift declares implicitly',
    files: {
      'Input.swift': `struct AppError: Error {}
class LogA {}

final class Sink {
    func take(_ x: AppError, _ n: Int) -> Int { 0 }
    func take(_ x: Any, _ n: Int) -> Int { 1 }
    func give(_ x: LogA, _ n: Int) -> Int { 2 }
    func give(_ x: Any, _ n: Int) -> Int { 3 }
}

func fail() throws {}

// Inside catch { }, error is the caught any Error, not the parameter.
func report(sink: Sink, error: AppError) -> Int {
    do { try fail(); return 0 } catch { return sink.take(error, 1) }
}

// Inside property observers, newValue and oldValue are the implicit values.
func observeNew(sink: Sink, newValue: LogA) -> Int {
    var total = 0
    var count: Int = 0 {
        willSet { total += sink.give(newValue, 1) }
    }
    count = 1
    _ = count
    return total
}
func observeOld(sink: Sink, oldValue: LogA) -> Int {
    var total = 0
    var count: Int = 0 {
        didSet { total += sink.give(oldValue, 1) }
    }
    count = 1
    _ = count
    return total
}

func rethrow(sink: Sink, failure: AppError) -> Int { sink.take(failure, 1) }
`,
    },
    picks: [['rethrow', 'take', 'Function:Input.swift:Sink.take#2~AppError,Int', 'Input.swift#5']],
    declines: [
      // error in catch is the caught error
      ['report', 'take'],
      // newValue in willSet is the new value
      ['observeNew', 'give'],
      // oldValue in didSet is the old value
      ['observeOld', 'give'],
    ],
  },
  modifier: {
    title: 'parameter modifiers the parser cannot read',
    files: {
      'Callers.swift': `func viaSending(sink: Sink, log: LogA) -> Int { sink.take(makeList(), log) }
func viaShared(sink: Sink, log: LogA) -> Int { sink.give(makeList(), log) }
`,
      'Sink.swift': `// The parser keeps only the modifier as the parameter type: sending and __shared.
final class Sink {
    func take(_ x: sending LogA, _ y: LogA) -> Int { 0 }
    func take(_ x: sending ListB, _ y: Base) -> Int { 1 }
    func give(_ x: __shared LogA, _ y: LogA) -> Int { 2 }
    func give(_ x: __shared ListB, _ y: Base) -> Int { 3 }
}
`,
      'Types.swift': `class Base {}
final class LogA: Base {}
final class ListB {}
func makeList() -> ListB { ListB() }
`,
    },
    picks: [],
    declines: [
      // the parser reads sending as the type
      ['viaSending', 'take'],
      // the parser reads __shared as the type
      ['viaShared', 'give'],
    ],
  },
  receiver: {
    title: 'receivers that a member of the enclosing type shadows',
    files: {
      'Input.swift': `class LogA {}
class ListB {}

final class SinkA {
    func take(_ x: LogA, _ n: Int) -> Int { 0 }
    func take(_ x: ListB, _ n: Int) -> Int { 1 }
}
final class SinkB {
    func take(_ x: LogA, _ n: Int) -> Int { 2 }
    func take(_ x: ListB, _ n: Int) -> Int { 3 }
}

let sink: SinkA = SinkA()

class Base {
    var sink: SinkB = SinkB()
}

// sink is the inherited self.sink (SinkB), not the global (SinkA).
final class Child: Base {
    func inherited() -> Int { sink.take(LogA(), 1) }
}

// sink is the property another extension adds.
final class Extended {}
extension Extended {
    var sink: SinkB { SinkB() }
}
extension Extended {
    func extended() -> Int { sink.take(LogA(), 1) }
}

func fileScope() -> Int { sink.take(LogA(), 1) }
`,
    },
    picks: [['fileScope', 'take', 'Function:Input.swift:SinkA.take#2~LogA,Int', 'Input.swift#5']],
    declines: [
      // sink is the inherited property
      ['inherited', 'take'],
      // sink is another extension's property
      ['extended', 'take'],
    ],
  },
  ifdef: {
    title: 'overloads inside #if groups',
    files: {
      'Input.swift': `class Base {}
final class LogA: Base {}

final class Sink {
#if false
    func take(_ x: LogA, _ n: Int) -> Int { 0 }
#endif
    func take(_ x: Base, _ n: Int) -> Int { 1 }
}

final class Probe {
#if DEBUG
    func give(_ x: LogA, _ n: Int) -> Int { 2 }
#else
    func give(_ x: Base, _ n: Int) -> Int { 3 }
#endif
}

final class Plain {
    func put(_ x: LogA, _ n: Int) -> Int { 4 }
    func put(_ x: Base, _ n: Int) -> Int { 5 }
}

func deadBranch(sink: Sink) -> Int { sink.take(LogA(), 1) }
func releaseBranch(probe: Probe) -> Int { probe.give(LogA(), 1) }
func plain(p: Plain) -> Int { p.put(LogA(), 1) }
`,
    },
    picks: [['plain', 'put', 'Function:Input.swift:Plain.put#2~LogA,Int', 'Input.swift#20']],
    declines: [
      // an overload in #if false
      ['deadBranch', 'take'],
      // which overload exists depends on the build
      ['releaseBranch', 'give'],
    ],
  },
  conforming: {
    title: 'overloads that implicit conformances bring',
    files: {
      'Input.swift': `struct LogA {}
struct ListB {}

// Payload-free enums conform to Equatable and Hashable without saying so.
extension Equatable { func take(_ a: LogA, _ b: Int) {} }
enum Sink {
  case only
  func take(_ a: LogA, _ b: Any) {}
  func take(_ a: ListB, _ b: Any) {}
}
func inline(sink: Sink) { sink.take(LogA(), 1) }
func viaLocal(sink: Sink) { let a = LogA(); sink.take(a, 1) }

extension Hashable { func give(_ a: LogA, _ b: Int) {} }
enum Hub {
  case one, two
  func give(_ a: LogA, _ b: Any) {}
  func give(_ a: ListB, _ b: Any) {}
}
func viaHashable(hub: Hub) { hub.give(LogA(), 1) }

// Actors conform to Actor without saying so.
extension Actor { func put(_ a: LogA, _ b: Int) {} }
actor Box {
  func put(_ a: LogA, _ b: Any) {}
  func put(_ a: ListB, _ b: Any) {}
}
func viaActor(box: Box) async { await box.put(LogA(), 1) }
`,
    },
    picks: [],
    declines: [
      // a payload-free enum is Equatable without saying so
      ['inline', 'take'],
      // a payload-free enum is Equatable without saying so
      ['viaLocal', 'take'],
      // a payload-free enum is Hashable too
      ['viaHashable', 'give'],
      // an actor conforms to Actor
      ['viaActor', 'put'],
    ],
  },
  namespace: {
    title: 'a caseless enum used as a namespace',
    files: {
      'Input.swift': `struct LogA {}
struct ListB {}
// A caseless enum used as a namespace is Equatable and Hashable too.
extension Hashable { static func make(_ a: LogA, _ b: Int) -> Int { 0 } }
enum Factory {
  static func make(_ a: LogA, _ b: Any) -> Int { 1 }
  static func make(_ a: ListB, _ b: Any) -> Int { 2 }
}
func viaNamespace() -> Int { Factory.make(LogA(), 1) }
`,
    },
    picks: [],
    declines: [
      // a caseless enum is Hashable too
      ['viaNamespace', 'make'],
    ],
  },
  protocolExtensions: {
    title: 'overloads in extensions of protocols the type conforms to',
    files: {
      'Callers.swift': `func viaExtension(sink: SinkA) { sink.take(LogA(), 1) }
func viaRefinement(sink: SinkB) { sink.give(LogA(), 1) }
func viaSuperclass(sink: SinkC) { sink.put(LogA(), 1) }
func viaOtherFile(sink: SinkD) { sink.eat(LogA(), 1) }
`,
      'Conformances.swift': `extension SinkA: P {}
extension SinkD: T {}
extension T { func eat(_ a: LogA, _ b: Int) {} }
`,
      'Types.swift': `struct LogA {}
struct ListB {}

protocol P {}
extension P { func take(_ a: LogA, _ b: Int) {} }
struct SinkA {
  func take(_ a: LogA, _ b: Any) {}
  func take(_ a: ListB, _ b: Any) {}
}

protocol Q {}
protocol R: Q {}
extension Q { func give(_ a: LogA, _ b: Int) {} }
struct SinkB: R {
  func give(_ a: LogA, _ b: Any) {}
  func give(_ a: ListB, _ b: Any) {}
}

protocol S {}
extension S { func put(_ a: LogA, _ b: Int) {} }
class Base: S {}
final class SinkC: Base {
  func put(_ a: LogA, _ b: Any) {}
  func put(_ a: ListB, _ b: Any) {}
}

protocol T {}
struct SinkD {
  func eat(_ a: LogA, _ b: Any) {}
  func eat(_ a: ListB, _ b: Any) {}
}
`,
    },
    picks: [],
    declines: [
      // a conformance added in another file
      ['viaExtension', 'take'],
      // a protocol that the conformance refines
      ['viaRefinement', 'give'],
      // the superclass's conformance
      ['viaSuperclass', 'put'],
      // the conformance and the extension are in another file
      ['viaOtherFile', 'eat'],
    ],
  },
  conformanceExtension: {
    title: 'a conformance added by an extension of the type',
    files: {
      'Input.swift': `struct LogA {}
struct ListB {}
protocol P {}
extension P { func take(_ a: LogA, _ b: Int) {} }
struct Sink {
  func take(_ a: LogA, _ b: Any) {}
  func take(_ a: ListB, _ b: Any) {}
}
extension Sink: P {}
func viaExtension(sink: Sink) { sink.take(LogA(), 1) }
`,
    },
    picks: [],
    declines: [
      // the extension adds P, whose extension has a better overload
      ['viaExtension', 'take'],
    ],
  },
  superclassConformance: {
    title: 'a conformance added by an extension of the superclass',
    files: {
      'Input.swift': `struct LogA {}
struct ListB {}
protocol P {}
extension P { func take(_ a: LogA, _ b: Int) {} }
class Base {}
extension Base: P {}
final class Sink: Base {
  func take(_ a: LogA, _ b: Any) {}
  func take(_ a: ListB, _ b: Any) {}
}
func viaSuperclassExtension(sink: Sink) { sink.take(LogA(), 1) }
`,
    },
    picks: [],
    declines: [
      // extension Base: P brings a better overload
      ['viaSuperclassExtension', 'take'],
    ],
  },
  wrapperStorage: {
    title: 'backing storage that property wrappers declare',
    files: {
      'Input.swift': `struct LogA {}
@propertyWrapper struct Box { var wrappedValue: Int }

let _count = LogA()
let _limit: LogA = LogA()

struct Sink {
  func take(_ a: LogA, _ b: Int) {}
  func take(_ a: Box, _ b: Int) {}
}

// A wrapped local declares its backing storage '_count' too.
func local(sink: Sink) {
  @Box var count = 1
  sink.take(_count, 1)
}

// So does a wrapped parameter.
func parameter(sink: Sink, @Box limit: Int) {
  sink.take(_limit, 1)
}
`,
    },
    picks: [],
    declines: [
      // _count is the wrapped local's storage
      ['local', 'take'],
      // _limit is the wrapped parameter's storage
      ['parameter', 'take'],
    ],
  },
  enumCases: {
    title: "enum cases that share a method's name",
    files: {
      'Input.swift': `struct LogA {}
struct ListB {}

enum Sink {
  case take(LogA, Int)
  static func take(_ a: LogA, _ b: Any) -> Sink { .take(LogA(), 0) }
  static func take(_ a: ListB, _ b: Any) -> Sink { .take(LogA(), 0) }
}
func viaCase() -> Sink { Sink.take(LogA(), 1) }

enum Hub {
  case give(a: LogA, b: Int)
  static func give(a: LogA, b: Any) -> Hub { .give(a: LogA(), b: 0) }
  static func give(a: ListB, b: Any) -> Hub { .give(a: LogA(), b: 0) }
}
func viaLabeledCase() -> Hub { Hub.give(a: LogA(), b: 1) }
`,
    },
    picks: [],
    declines: [
      // the enum case is a better match
      ['viaCase', 'take'],
      // the labeled enum case is a better match
      ['viaLabeledCase', 'give'],
    ],
  },
  functionProperties: {
    title: "properties of function type that share a method's name",
    files: {
      'Input.swift': `struct LogA {}
struct ListB {}

struct Sink {
  var take: (LogA, Int) -> Void = { _, _ in }
  func take(_ a: LogA, _ b: Any) {}
  func take(_ a: ListB, _ b: Any) {}
}
func viaProperty(sink: Sink) { sink.take(LogA(), 1) }

final class Hub {
  static let give: (LogA, Int) -> Void = { _, _ in }
  static func give(_ a: LogA, _ b: Any) {}
  static func give(_ a: ListB, _ b: Any) {}
}
func viaStatic() { Hub.give(LogA(), 1) }
`,
    },
    picks: [],
    declines: [
      // the property is a better match
      ['viaProperty', 'take'],
      // the static property is a better match
      ['viaStatic', 'give'],
    ],
  },
  selfConstraints: {
    title: 'Self constraints on protocols and protocol extensions',
    files: {
      'Input.swift': `import Foundation

struct OutputFormatting {}
struct Element {}
class Holder: JSONEncoder {}

struct Sink {
  func take(_ a: OutputFormatting, _ b: Int) {}
  func take(_ a: Any, _ b: Int) {}
  func give(_ a: Element, _ b: Int) {}
  func give(_ a: Any, _ b: Int) {}
}

// A 'Self' constraint on a protocol extension brings the constraining
// type's members, and its supertypes' member types, into scope.
protocol P {}
extension P where Self: Holder {
  func superclassInline(sink: Sink) { sink.take(OutputFormatting(), 1) }
  func superclassLocal(sink: Sink) { let f = OutputFormatting(); sink.take(f, 1) }
}

// The same constraint written on the protocol itself.
protocol Q where Self: Holder {}
extension Q {
  func protocolWhere(sink: Sink) { sink.take(OutputFormatting(), 1) }
}

// A 'Self: Sequence' constraint brings 'Element'.
protocol R {}
extension R where Self: Sequence, Element == Int {
  func sequenceInline(sink: Sink) { sink.give(Element(), 1) }
  func sequenceParam(sink: Sink, e: Element) { sink.give(e, 1) }
}
`,
    },
    picks: [],
    declines: [
      // OutputFormatting can be a member type of JSONEncoder
      ['superclassInline', 'take'],
      // OutputFormatting can be a member type of JSONEncoder
      ['superclassLocal', 'take'],
      // the constraint is written on the protocol
      ['protocolWhere', 'take'],
      // Element is Sequence's associated type
      ['sequenceInline', 'give'],
      // Element is Sequence's associated type
      ['sequenceParam', 'give'],
    ],
  },
  selfSequence: {
    title: 'Self constraints that bring an associated type',
    files: {
      'Input.swift': `struct Element {}
struct Sink {
  func give(_ a: Element, _ b: Int) {}
  func give(_ a: Any, _ b: Int) {}
}

// 'Self: Sequence' brings the associated type 'Element' into scope.
protocol R {}
extension R where Self: Sequence {
  func sequenceParam(sink: Sink, e: Element) { sink.give(e, 1) }
  func sequenceLocal(sink: Sink, first: Element) { let e: Element = first; sink.give(e, 1) }
}

// So does a protocol that refines Sequence.
protocol Ordered: Sequence {}
protocol S {}
extension S where Self: Ordered {
  func refinedParam(sink: Sink, e: Element) { sink.give(e, 1) }
}
`,
    },
    picks: [],
    declines: [
      // Element is Sequence's associated type
      ['sequenceParam', 'give'],
      // Element is Sequence's associated type
      ['sequenceLocal', 'give'],
      // a protocol that refines Sequence
      ['refinedParam', 'give'],
    ],
  },
  unparsed: {
    title: 'an extension in a file the parser cannot read',
    files: {
      'Callers.swift': `func inline(sink: Sink) { sink.take(LogA(), 1) }
func viaLocal(sink: Sink) { let a = LogA(); sink.take(a, 1) }
`,
      'InlineArray.swift': `extension Sink {
  func buffer(_ a: [4 of Int]) {}
  func take(_ a: LogA, _ b: Int) {}
}
`,
      'Types.swift': `struct LogA {}
struct ListB {}
struct Sink {
  func take(_ a: LogA, _ b: Any) {}
  func take(_ a: ListB, _ b: Any) {}
  func give(_ a: LogA, _ b: Any) {}
  func give(_ a: ListB, _ b: Any) {}
}
`,
    },
    picks: [],
    declines: [
      // the better overload is in a file that does not parse
      ['inline', 'take'],
      // the better overload is in a file that does not parse
      ['viaLocal', 'take'],
    ],
  },
  unparsedAlias: {
    title: 'an unreadable file that extends the type through a typealias',
    files: {
      'Callers.swift': `func inline(sink: Sink) { sink.take(LogA(), 1) }
func viaLocal(sink: Sink) { let a = LogA(); sink.take(a, 1) }
`,
      'InlineArray.swift': `extension Store {
  func buffer(_ a: [4 of Int]) {}
  func take(_ a: LogA, _ b: Int) {}
}
`,
      'Types.swift': `struct LogA {}
struct ListB {}
struct Sink {
  func take(_ a: LogA, _ b: Any) {}
  func take(_ a: ListB, _ b: Any) {}
}
typealias Store = Sink
`,
    },
    picks: [],
    declines: [
      // Store may name Sink
      ['inline', 'take'],
      // Store may name Sink
      ['viaLocal', 'take'],
    ],
  },
  nestedProtocol: {
    title: 'a conformance to a protocol nested in the type',
    files: {
      'A.swift': `struct LogA {}
struct ListB {}

// Sink conforms to a protocol nested in itself, which refines Equatable.
struct Sink: Sink.Marker {
  protocol Marker: Equatable {}
  func take(_ a: LogA, _ b: Any) {}
  func take(_ a: ListB, _ b: Any) {}
}
extension Equatable { func take(_ a: LogA, _ b: Int) {} }

// Resolved first: asks whether Marker is closed, which asks about Sink while
// Marker is still provisionally closed.
extension Sink.Marker {
  func first(sink: Sink) { sink.take(LogA(), 1) }
}
`,
      'B.swift': `func second(sink: Sink) { sink.take(LogA(), 1) }
`,
    },
    picks: [],
    declines: [
      // Equatable's extension has a better overload
      ['first', 'take'],
      // the answer does not depend on which call is resolved first
      ['second', 'take'],
    ],
  },
  nestedProtocolAlone: {
    title: 'a conformance to a protocol nested in the type, with one caller',
    files: {
      'A.swift': `struct LogA {}
struct ListB {}

// Sink conforms to a protocol nested in itself, which refines Equatable.
struct Sink: Sink.Marker {
  protocol Marker: Equatable {}
  func take(_ a: LogA, _ b: Any) {}
  func take(_ a: ListB, _ b: Any) {}
}
extension Equatable { func take(_ a: LogA, _ b: Int) {} }
`,
      'B.swift': `func second(sink: Sink) { sink.take(LogA(), 1) }
`,
    },
    picks: [],
    declines: [
      // Equatable's extension has a better overload
      ['second', 'take'],
    ],
  },
  imports: {
    title: 'overloads in files that import different modules',
    files: {
      'Callers.swift': `import StoreKit
func purchase(sink: Sink, t: Transaction) { sink.take(LogA(), t) }
`,
      'Types.swift': `struct LogA {}
struct Sink {}
`,
      'WithStoreKit.swift': `import StoreKit
// 'Transaction' here is StoreKit.Transaction.
extension Sink {
  func take(_ a: Any, _ b: Transaction) {}
}
`,
      'WithSwiftUI.swift': `import SwiftUI
// 'Transaction' here is SwiftUI.Transaction.
extension Sink {
  func take(_ a: LogA, _ b: Transaction) {}
}
`,
    },
    picks: [],
    declines: [
      // Transaction names a different type in each file
      ['purchase', 'take'],
    ],
  },
  scopedImport: {
    title: 'an overload in a file with a scoped import',
    files: {
      'Callers.swift': `func record(sink: Sink) { sink.take(Transaction(), 1) }
`,
      'Plain.swift': `extension Sink {
  func take(_ a: Any, _ b: Int) {}
}
`,
      'Scoped.swift': `import struct StoreKit.Transaction
// Does 'Transaction' here name the project's struct or StoreKit's?
extension Sink {
  func take(_ a: Transaction, _ b: Int) {}
}
`,
      'Types.swift': `struct Transaction {}
struct Sink {}
`,
    },
    picks: [],
    declines: [
      // Transaction there may be StoreKit's
      ['record', 'take'],
    ],
  },
  privates: {
    title: 'private globals with the same name in two files',
    files: {
      'One.swift': `private let shared = SinkA()
private let value = LogA()
func oneReceiver() { shared.take(LogA(), 1) }
func oneArgument(sink: SinkA) { sink.take(value, 1) }
`,
      'Two.swift': `private let shared = SinkB()
private let value = ListB()
func twoReceiver() { shared.take(LogA(), 1) }
func twoArgument(sink: SinkA) { sink.take(value, 1) }
`,
      'Types.swift': `struct LogA {}
struct ListB {}
final class SinkA {
  func take(_ a: LogA, _ b: Int) {}
  func take(_ a: ListB, _ b: Int) {}
}
final class SinkB {
  func take(_ a: LogA, _ b: Any) {}
  func take(_ a: ListB, _ b: Any) {}
}
`,
    },
    picks: [
      ['oneReceiver', 'take', 'Function:Types.swift:SinkA.take#2~LogA,Int', 'Types.swift#4'],
      ['oneArgument', 'take', 'Function:Types.swift:SinkA.take#2~LogA,Int', 'Types.swift#4'],
      ['twoReceiver', 'take', 'Function:Types.swift:SinkB.take#2~LogA,Any', 'Types.swift#8'],
      ['twoArgument', 'take', 'Function:Types.swift:SinkA.take#2~ListB,Int', 'Types.swift#5'],
    ],
    declines: [],
  },
  observers: {
    title: 'values that observers and setters name',
    files: {
      'Input.swift': `struct LogA {}
struct ListB {}
struct Sink {
  func take(_ a: LogA, _ b: Int) {}
  func take(_ a: ListB, _ b: Int) {}
}
let sink = Sink()
let next = LogA()
let previous = LogA()
let incoming = LogA()

// Accessors can name the value they receive.
var stored = ListB() {
  willSet(next) { sink.take(next, 1) }
  didSet(previous) { sink.take(previous, 1) }
}
var computed: ListB {
  get { ListB() }
  set(incoming) { sink.take(incoming, 1) }
}

// The same on a local.
func local() {
  var observed = ListB() {
    didSet(previous) { sink.take(previous, 1) }
  }
  observed = ListB()
  _ = observed
}
`,
    },
    picks: [],
    declines: [
      // a file-scope willSet, didSet and set name their value
      ['Input.swift', 'take', 3],
      // a local's didSet names its value
      ['local', 'take'],
    ],
  },
  memberObservers: {
    title: 'values that member observers and setters name',
    files: {
      'Input.swift': `struct LogA {}
struct ListB {}
struct Sink {
  func take(_ a: LogA, _ b: Int) {}
  func take(_ a: ListB, _ b: Int) {}
}
let sink = Sink()
let next = LogA()
let previous = LogA()
let incoming = LogA()

var annotated: ListB = ListB() {
  willSet(next) { sink.take(next, 1) }
  didSet(previous) { sink.take(previous, 1) }
}
struct Holder {
  var member = ListB() {
    willSet(next) { sink.take(next, 1) }
  }
  var typed: ListB = ListB() {
    didSet(previous) { sink.take(previous, 1) }
  }
  subscript(index: Int) -> ListB {
    get { ListB() }
    set(incoming) { sink.take(incoming, 1) }
  }
  var computed: ListB {
    get { ListB() }
    set(incoming) { sink.take(incoming, 1) }
  }
}
`,
    },
    picks: [],
    declines: [
      // a file-scope willSet and didSet name their value
      ['Input.swift', 'take', 2],
      // member observers, a subscript setter and a property setter
      ['Holder', 'take', 4],
    ],
  },
  casts: {
    title: 'bindings that cast patterns declare',
    files: {
      'Input.swift': `class LogA {}
final class Child: LogA {}
enum AppError: Error { case failed }
final class Sink {
  func take(_ a: LogA, _ b: Int) {}
  func take(_ a: Child, _ b: Int) {}
  func take(_ a: AppError, _ b: Int) {}
}
func fail() throws {}
func ifCaseCast(sink: Sink, log: LogA) {
  if case let log as Child = log { sink.take(log, 1) }
}
func guardCaseCast(sink: Sink, log: LogA) {
  guard case let log as Child = log else { return }
  sink.take(log, 1)
}
func forCaseCast(sink: Sink, log: LogA, logs: [LogA]) {
  for case let log as Child in logs { sink.take(log, 1) }
}
func switchCast(sink: Sink, log: LogA) {
  switch log {
  case let log as Child: sink.take(log, 1)
  default: break
  }
}
func catchCast(sink: Sink, log: LogA) {
  do { try fail() } catch let log as AppError { sink.take(log, 1) } catch {}
}
func ifVarCast(sink: Sink, log: LogA) {
  if var log = log as? Child { sink.take(log, 1); log = Child() }
}
func whileCast(sink: Sink, log: LogA, logs: [LogA]) {
  var it = logs.makeIterator()
  while let log = it.next() as? Child { sink.take(log, 1) }
}
func optionalPattern(sink: Sink, log: LogA, maybe: Child?) {
  if case .some(let log) = maybe { sink.take(log, 1) }
}
`,
    },
    picks: [],
    declines: [
      // if case let ... as
      ['ifCaseCast', 'take'],
      // guard case let ... as
      ['guardCaseCast', 'take'],
      // for case let ... as
      ['forCaseCast', 'take'],
      // case let ... as
      ['switchCast', 'take'],
      // catch let ... as
      ['catchCast', 'take'],
      // if var ... = ... as?
      ['ifVarCast', 'take'],
      // while let ... = ... as?
      ['whileCast', 'take'],
      // case .some(let ...)
      ['optionalPattern', 'take'],
    ],
  },
  defaults: {
    title: 'overloads with default or variadic parameters',
    files: {
      'Input.swift': `struct LogA {}
struct ListB {}
struct Sink {
  func take(_ a: LogA, _ b: Any) {}
  func take(_ a: ListB, _ b: Any) {}
  func take(_ a: LogA, _ b: Int, _ c: Int = 0) {}
  func give(_ a: LogA, _ b: Any) {}
  func give(_ a: ListB, _ b: Any) {}
  func give(_ a: LogA, _ b: Int, extra: Int = 0) {}
  func put(_ a: LogA, _ b: Any) {}
  func put(_ a: ListB, _ b: Any) {}
  func put(_ a: LogA, _ b: Int...) {}
}
func unlabeledDefault(sink: Sink) { sink.take(LogA(), 1) }
func labeledDefault(sink: Sink) { sink.give(LogA(), 1) }
func variadic(sink: Sink) { sink.put(LogA(), 1) }
`,
    },
    picks: [],
    declines: [
      // an overload with a defaulted third parameter
      ['unlabeledDefault', 'take'],
      // an overload with a defaulted labeled parameter
      ['labeledDefault', 'give'],
      // a variadic overload
      ['variadic', 'put'],
    ],
  },
  superclassExtension: {
    title: 'an overload in an extension of the superclass',
    files: {
      'BaseExtras.swift': `extension Base {
  func take(_ a: LogA, _ b: Int) {}
}
`,
      'Callers.swift': `func viaSuperExtension(sink: Sink) { sink.take(LogA(), 1) }
`,
      'Types.swift': `struct LogA {}
struct ListB {}
class Base {}
final class Sink: Base {
  func take(_ a: LogA, _ b: Any) {}
  func take(_ a: ListB, _ b: Any) {}
}
`,
    },
    picks: [],
    declines: [
      // extension Base is in another file
      ['viaSuperExtension', 'take'],
    ],
  },
  crlf: {
    title: '#if groups in a file with CRLF line endings',
    files: {
      'Input.swift': `class Base {}
final class LogA: Base {}
final class ListB {}
struct Sink {
  func take(_ a: Base, _ b: Int) {}
#if false
  func take(_ a: LogA, _ b: Int) {}
#endif
  func take(_ a: ListB, _ b: Int) {}
}
func crlf(sink: Sink) { sink.take(LogA(), 1) }
`.replaceAll('\n', '\r\n'),
    },
    picks: [],
    declines: [
      // an overload inside #if
      ['crlf', 'take'],
    ],
  },
  ifSpellings: {
    title: '#if lines with tabs and comments',
    files: {
      'Input.swift': `class Base {}
final class LogA: Base {}
final class ListB {}
struct Sink {
  func take(_ a: Base, _ b: Int) {}
	#if false // tab-indented, trailing comment
  func take(_ a: LogA, _ b: Int) {}
	#endif
  func take(_ a: ListB, _ b: Int) {}
  func give(_ a: Base, _ b: Int) {}
  /* note */ #if false
  func give(_ a: LogA, _ b: Int) {}
  #endif
  func give(_ a: ListB, _ b: Int) {}
}
func tabbed(sink: Sink) { sink.take(LogA(), 1) }
func commented(sink: Sink) { sink.give(LogA(), 1) }
`,
    },
    picks: [],
    declines: [
      // a tab before #if
      ['tabbed', 'take'],
      // a comment before #if
      ['commented', 'give'],
    ],
  },
  captures: {
    title: 'names that captures and tuple patterns bind',
    files: {
      'Input.swift': `struct LogA {}
struct ListB {}
struct Sink {
  func take(_ a: LogA, _ b: Int) {}
  func take(_ a: ListB, _ b: Int) {}
}
// A capture list entry declares a new name.
func captured(sink: Sink, log: ListB) {
  let run = { [log = LogA()] in sink.take(log, 1) }
  run()
}
// A for-in tuple pattern.
func tupleFor(sink: Sink, log: ListB, pairs: [(LogA, Int)]) {
  for (log, _) in pairs { sink.take(log, 1) }
}
// A switch over a tuple.
func tupleSwitch(sink: Sink, log: ListB, pair: (LogA, Int)) {
  switch pair { case let (log, _): sink.take(log, 1) }
}
`,
    },
    picks: [],
    declines: [
      // log is a capture list entry
      ['captured', 'take'],
      // log is bound by a for-in tuple pattern
      ['tupleFor', 'take'],
      // log is bound by a case tuple pattern
      ['tupleSwitch', 'take'],
    ],
  },
  held: {
    title: 'names that extensions, generics and dynamic members hold',
    files: {
      'Extensions.swift': `// A nested type in an extension hides the top-level LogA in Holder.
extension Holder {
  struct LogA {}
  func nested(sink: Sink) { sink.take(LogA(), 1) }
}
// A generic parameter reached through a closure.
func generic<LogA>(_ make: () -> LogA, sink: Sink) {
  let run = { (x: LogA) in sink.take(x, 1) }
  run(make())
}
// A closure inside an extension of a generic type.
extension Graph {
  func closure(sink: Sink) { let run = { sink.take(LogA(), 1) }; run() }
}
func dynamic(d: Dyn) { d.take(LogA(), 1) }
`,
      'Types.swift': `struct LogA {}
struct ListB {}
struct Sink {
  func take(_ a: LogA, _ b: Int) {}
  func take(_ a: Any, _ b: Int) {}
}
struct Holder {}
final class Graph<Node> {}
@dynamicMemberLookup struct Dyn {
  subscript(dynamicMember key: String) -> Int { 0 }
  func take(_ a: LogA, _ b: Any) {}
  func take(_ a: ListB, _ b: Any) {}
}
`,
    },
    picks: [],
    declines: [
      // LogA in Holder is the nested type
      ['nested', 'take'],
      // LogA is the generic parameter
      ['generic', 'take'],
      // a closure in an extension of a generic type
      ['closure', 'take'],
      // @dynamicMemberLookup
      ['dynamic', 'take'],
    ],
  },
  bindings: {
    title: 'values bound in each form a function body allows',
    files: {
      'Input.swift': `struct LogA {}
struct ListB {}
struct Sink {
  func take(_ a: LogA, _ b: Int) {}
  func take(_ a: ListB, _ b: Int) {}
  func take(_ a: Any, _ b: Int) {}
}
let sink = Sink()
let log = LogA()

func typedClosure() {
  let run = { (log: ListB) in sink.take(log, 1) }
  run(ListB())
}
func untypedClosure() {
  [ListB()].forEach { log in sink.take(log, 1) }
}
func tupleLocal() {
  let (log, other) = (ListB(), 1)
  _ = other
  sink.take(log, 1)
}
func multiLocal() {
  let other = 1, log = ListB()
  _ = other
  sink.take(log, 1)
}
func localFunction() {
  func log() {}
  sink.take(log, 1)
}
func nestedParameter() {
  func inner(log: ListB) { sink.take(log, 1) }
  inner(log: ListB())
}
func forIn() {
  for log in [ListB()] { sink.take(log, 1) }
}
func blockLocal() {
  do {
    let log = ListB()
    sink.take(log, 1)
  }
}
func defaultParameter(log: ListB = ListB()) {
  sink.take(log, 1)
}
func optionalShorthand(log: ListB?) {
  if let log { sink.take(log, 1) }
}
func guardShorthand(log: ListB?) {
  guard let log else { return }
  sink.take(log, 1)
}
func conditionList(maybe: ListB?) {
  if let other = Optional(1), let log = maybe { _ = other; sink.take(log, 1) }
}
func lazyLocal() {
  lazy var log = ListB()
  sink.take(log, 1)
}
func closureInClosure() {
  let outer = { (log: ListB) in
    let inner = { sink.take(log, 1) }
    inner()
  }
  outer(ListB())
}
func repeatLocal() {
  repeat {
    let log = ListB()
    sink.take(log, 1)
  } while false
}
func switchBody(value: Int) {
  switch value {
  case 0:
    let log = ListB()
    sink.take(log, 1)
  default:
    break
  }
}
func deferBody() {
  defer {
    let log = ListB()
    sink.take(log, 1)
  }
}
struct Member {
  let log = LogA()
  subscript(log: ListB) -> Int { sink.take(log, 1); return 0 }
  init(log: ListB) { sink.take(log, 1) }
  func method(log: ListB) { sink.take(log, 1) }
  static func + (log: Member, other: ListB) -> Member { sink.take(other, 1); return log }
}
`,
    },
    picks: [
      ['blockLocal', 'take', 'Function:Input.swift:Sink.take#2~ListB,Int', 'Input.swift#5'],
      ['repeatLocal', 'take', 'Function:Input.swift:Sink.take#2~ListB,Int', 'Input.swift#5'],
      ['switchBody', 'take', 'Function:Input.swift:Sink.take#2~ListB,Int', 'Input.swift#5'],
      ['deferBody', 'take', 'Function:Input.swift:Sink.take#2~ListB,Int', 'Input.swift#5'],
      ['lazyLocal', 'take', 'Function:Input.swift:Sink.take#2~ListB,Int', 'Input.swift#5'],
      ['defaultParameter', 'take', 'Function:Input.swift:Sink.take#2~ListB,Int', 'Input.swift#5'],
      ['inner', 'take', 'Function:Input.swift:Sink.take#2~ListB,Int', 'Input.swift#5'],
    ],
    declines: [
      // a closure parameter
      ['typedClosure', 'take'],
      // a closure parameter without a type
      ['untypedClosure', 'take'],
      // the enclosing closure's parameter
      ['closureInClosure', 'take'],
      // a tuple pattern
      ['tupleLocal', 'take'],
      // a declaration that binds two names
      ['multiLocal', 'take'],
      // log is a local function
      ['localFunction', 'take'],
      // a loop variable
      ['forIn', 'take'],
      // an if-let shorthand
      ['optionalShorthand', 'take'],
      // a guard-let shorthand
      ['guardShorthand', 'take'],
      // an if-let binding in a condition list
      ['conditionList', 'take'],
      // the parameter shares its name with a property
      ['method', 'take'],
      // the parameter shares its name with a property
      ['init', 'take'],
      // a subscript and an operator
      ['Member', 'take', 2],
    ],
  },
  fileAlias: {
    title: 'a fileprivate typealias that renames a parameter type',
    files: {
      'A.swift': `fileprivate typealias Int = String

extension SameArity {
  fileprivate static func project(_ a: LogA, _ b: Int) {}
}

func callerInA() {
  SameArity.project(LogA(), 5)
}
`,
      'B.swift': `protocol Loggable {}
struct LogA: Loggable {}
struct ListB {}

struct SameArity {
  static func project(_ a: Loggable, _ b: Int) {}
}

func callerInB() {
  SameArity.project(LogA(), 5)
}
`,
    },
    picks: [['callerInB', 'project', 'Function:B.swift:SameArity.project#2', 'B.swift#6']],
    declines: [
      // Int in A.swift is a fileprivate typealias for String
      ['callerInA', 'project'],
    ],
  },
  nestedAlias: {
    title: 'a typealias nested in the enclosing type',
    files: {
      'Input.swift': `protocol Loggable {}
struct LogA: Loggable {}

struct Outer {
  typealias Int = String
  struct SameArity {
    static func project(_ a: LogA, _ b: Int) {}
  }
  static func nestedCaller() {
    SameArity.project(LogA(), 5)
  }
}

extension Outer.SameArity {
  static func project(_ a: Loggable, _ b: Int) {}
}
`,
    },
    picks: [],
    declines: [
      // Int in Outer is String, and Int in the extension is Swift's
      ['nestedCaller', 'project'],
    ],
  },
  resultAlias: {
    title: 'a fileprivate typealias in a result type',
    files: {
      'A.swift': `fileprivate typealias Int = String

extension SameArity {
  fileprivate static func project(_ a: LogA) -> Int { "" }
}

func resultCaller() {
  let n: Swift.Int = SameArity.project(LogA())
  _ = n
}
`,
      'B.swift': `protocol Loggable {}
struct LogA: Loggable {}

struct SameArity {
  static func project(_ a: Loggable) -> Int { 0 }
}
`,
    },
    picks: [],
    declines: [
      // the result type Int in A.swift is a fileprivate typealias for String
      ['resultCaller', 'project'],
    ],
  },
  extensionOfNested: {
    title: "an extension of a nested type, where the enclosing type's members are not in scope",
    files: {
      'Input.swift': `import Foundation

struct Outer {
  struct Data {}
  struct Inner {
    struct SameArity {
      static func project(_ a: Data, _ b: Int) {}
      static func project(_ a: Any, _ b: Int) {}
    }
  }
}

extension Outer.Inner {
  static func viaInit() {
    SameArity.project(Data(), 5)
  }
  static func viaLocal() {
    let d = Data()
    SameArity.project(d, 5)
  }
  static func viaAnnotated(d: Data) {
    SameArity.project(d, 5)
  }
}
`,
    },
    picks: [],
    declines: [
      // Data() there builds Foundation.Data, not Outer.Data
      ['viaInit', 'project'],
      // Data() there builds Foundation.Data, not Outer.Data
      ['viaLocal', 'project'],
      // Data there is Foundation.Data, not Outer.Data
      ['viaAnnotated', 'project'],
    ],
  },
  overloadInExtensionOfNested: {
    title: 'an overload in an extension of a nested type',
    files: {
      'Input.swift': `import Foundation

struct Outer {
  struct Data {}
  struct SameArity {
    static func project(_ a: Any, _ b: Int) {}
  }
  static func mirrorCaller() {
    SameArity.project(Data(), 5)
  }
}

extension Outer.SameArity {
  static func project(_ a: Data, _ b: Int) {}
}
`,
    },
    picks: [],
    declines: [
      // Data in the extension's overload is Foundation.Data
      ['mirrorCaller', 'project'],
    ],
  },
  overloadInExtensionFile: {
    title: 'an overload in an extension of a nested type, in another file',
    files: {
      'Ext.swift': `import Foundation

extension Outer.SameArity {
  static func project(_ a: Data, _ b: Int) {}
}
`,
      'Input.swift': `import Foundation

struct Outer {
  struct Data {}
  struct SameArity {
    static func project(_ a: Any, _ b: Int) {}
  }
  static func mirrorCaller() {
    SameArity.project(Data(), 5)
  }
}
`,
    },
    picks: [],
    declines: [
      // Data in the extension's overload is Foundation.Data
      ['mirrorCaller', 'project'],
    ],
  },
  fileprivateType: {
    title: "a fileprivate type with a library type's name",
    files: {
      'A.swift': `import Foundation

fileprivate struct Data {}

func callerA() {
  SameArity.project(Data(), 5)
}
`,
      'B.swift': `import Foundation

struct SameArity {
  static func project(_ a: Data, _ b: Int) {}
  static func project(_ a: Any, _ b: Int) {}
}
`,
    },
    picks: [],
    declines: [
      // Data in B.swift is Foundation.Data, and A.swift's Data is fileprivate
      ['callerA', 'project'],
    ],
  },
  subclassMembers: {
    title: "subclass members that share the overloads' names",
    files: {
      'Input.swift': `protocol Loggable {}
struct LogA: Loggable {}

class Base {
  func project(_ a: LogA, _ b: Int) {}
  func project(_ a: Loggable, _ b: Int) {}
  static func build(_ a: LogA, _ b: Int) {}
  static func build(_ a: Loggable, _ b: Int) {}
}

class Sub: Base {
  var project: (Any, Int) -> Void = { _, _ in }
  struct build {
    init(_ a: Any, _ b: Int) {}
  }
}

func instanceCaller() {
  let s = Sub()
  s.project(LogA(), 5)
}

func staticCaller() {
  Sub.build(LogA(), 5)
}
`,
    },
    picks: [],
    declines: [
      // Sub declares a property named project
      ['instanceCaller', 'project'],
      // Sub.build is a nested type
      ['staticCaller', 'build'],
    ],
  },
  privateOverloads: {
    title: 'private overloads called from outside their type',
    files: {
      'Input.swift': `protocol Loggable {}
struct LogA: Loggable {}

struct SameArity {
  static func project(_ a: Loggable, _ b: Int) {}
  private static func project(_ a: LogA, _ b: Int) {}
}

struct Other {
  static func build(_ a: Loggable, _ b: Int) {}
}
extension Other {
  private static func build(_ a: LogA, _ b: Int) {}
}

func topLevelCaller() {
  SameArity.project(LogA(), 5)
}

func topLevelExtCaller() {
  Other.build(LogA(), 5)
}

struct Unrelated {
  static func nestedCaller() {
    SameArity.project(LogA(), 5)
  }
}
`,
    },
    // swiftc selects the accessible protocol overload in each caller.
    picks: [
      [
        'topLevelCaller',
        'project',
        'Function:Input.swift:SameArity.project#2~Loggable,Int',
        'Input.swift#5',
      ],
      ['topLevelExtCaller', 'build', 'Function:Input.swift:Other.build#2', 'Input.swift#10'],
      [
        'nestedCaller',
        'project',
        'Function:Input.swift:SameArity.project#2~Loggable,Int',
        'Input.swift#5',
      ],
    ],
    declines: [],
  },
  curriedMember: {
    title: 'an instance method that a type receiver names curried',
    files: {
      'Input.swift': `struct LogA {}

struct SameArity {
  func project(_ a: LogA, _ b: Int) {}
  static func project(_ s: SameArity) {}
  static func project(_ s: Any) {}
}

func curriedTyped(s: SameArity) {
  let f: (LogA, Int) -> Void = SameArity.project(s)
  f(LogA(), 1)
}
`,
    },
    picks: [],
    declines: [
      // SameArity.project(s) is the curried instance method
      ['curriedTyped', 'project'],
    ],
  },
  privateInOwner: {
    title: 'a private overload called from its own type',
    files: {
      'Input.swift': `protocol Loggable {}
struct LogA: Loggable {}

struct SameArity {
  static func project(_ a: Loggable, _ b: Int) {}
  private static func project(_ a: LogA, _ b: Int) {}
  static func insideBody() {
    SameArity.project(LogA(), 5)
  }
  struct Nested {
    static func insideNested() {
      SameArity.project(LogA(), 5)
    }
  }
}

extension SameArity {
  static func insideExtension() {
    SameArity.project(LogA(), 5)
  }
}

func outside() {
  SameArity.project(LogA(), 5)
}

final class Holder {
  fileprivate func take(_ a: LogA, _ b: Int) {}
  func take(_ a: Loggable, _ b: Int) {}
}

func fileprivateCaller(h: Holder) {
  h.take(LogA(), 1)
}
`,
    },
    picks: [
      [
        'insideBody',
        'project',
        'Function:Input.swift:SameArity.project#2~LogA,Int',
        'Input.swift#6',
      ],
      [
        'insideExtension',
        'project',
        'Function:Input.swift:SameArity.project#2~LogA,Int',
        'Input.swift#6',
      ],
      [
        'fileprivateCaller',
        'take',
        'Function:Input.swift:Holder.take#2~LogA,Int',
        'Input.swift#28',
      ],
      [
        'outside',
        'project',
        'Function:Input.swift:SameArity.project#2~Loggable,Int',
        'Input.swift#5',
      ],
      [
        'insideNested',
        'project',
        'Function:Input.swift:SameArity.project#2~LogA,Int',
        'Input.swift#6',
      ],
    ],
    declines: [],
  },
  inherited: {
    title: 'overloads that a subclass inherits',
    files: {
      'Input.swift': `protocol Loggable {}
struct LogA: Loggable {}

class Base {
  func project(_ a: LogA, _ b: Int) {}
  func project(_ a: Loggable, _ b: Int) {}
}
class Mid: Base {}
class Leaf: Mid {}

func leafCaller() {
  let leaf = Leaf()
  leaf.project(LogA(), 5)
}

func midCaller(mid: Mid) {
  mid.project(LogA(), 5)
}
`,
    },
    picks: [
      ['leafCaller', 'project', 'Function:Input.swift:Base.project#2~LogA,Int', 'Input.swift#5'],
      ['midCaller', 'project', 'Function:Input.swift:Base.project#2~LogA,Int', 'Input.swift#5'],
    ],
    declines: [],
  },
  otherModule: {
    title: "a type with a library type's name, beside overloads in another module",
    files: {
      'Package.swift': `// swift-tools-version:5.9
import PackageDescription

let package = Package(
  name: "Probe",
  targets: [
    .target(name: "Lib"),
    .target(name: "App", dependencies: ["Lib"]),
  ]
)
`,
      'Sources/Lib/Sink.swift': `import Foundation

public struct Sink {
  public init() {}
  public func take(_ a: Data, _ b: Int) {}
  public func take(_ a: Any, _ b: Int) {}
}
`,
      'Sources/App/Main.swift': `import Lib

struct Data {}

func caller(sink: Sink) {
  sink.take(Data(), 1)
}
`,
    },
    picks: [],
    declines: [
      // Data in Lib is Foundation.Data, and the overloads are in another module
      ['caller', 'take'],
    ],
  },
  otherModuleTypes: {
    title: 'overloads and argument types in another module',
    files: {
      'Package.swift': `// swift-tools-version:5.9
import PackageDescription

let package = Package(
  name: "Probe",
  targets: [
    .target(name: "Lib"),
    .target(name: "App", dependencies: ["Lib"]),
  ]
)
`,
      'Sources/Lib/Sink.swift': `public protocol Loggable {}
public struct LogA: Loggable {
  public init() {}
}

public struct Sink {
  public init() {}
  public func take(_ a: LogA, _ b: Int) {}
  public func take(_ a: Loggable, _ b: Int) {}
}
`,
      'Sources/App/Main.swift': `import Lib

func caller(sink: Sink) {
  sink.take(LogA(), 1)
}
`,
    },
    picks: [],
    declines: [
      // the overloads are in another module
      ['caller', 'take'],
    ],
  },
  blockLocals: {
    title: 'locals declared in blocks',
    files: {
      'Input.swift': `struct LogA {}
struct ListB {}
struct Sink {
  func take(_ a: LogA, _ b: Int) -> Int { 0 }
  func take(_ a: ListB, _ b: Int) -> Int { 1 }
}
let sink = Sink()
let log = ListB()
func afterIf(flag: Bool) -> Int {
  if flag { let log = LogA(); _ = log }
  return sink.take(log, 1)
}
func afterClosure() -> Int {
  let run = { let log = LogA(); _ = log }
  run()
  return sink.take(log, 1)
}
func afterCase(n: Int) -> Int {
  switch n {
  case 0: let log = LogA(); _ = log
  default: break
  }
  return sink.take(log, 1)
}
func insideIf(flag: Bool) -> Int {
  if flag {
    let log = LogA()
    return sink.take(log, 1)
  }
  return 0
}
func insideClosure() -> Int {
  let run = { () -> Int in let log = LogA(); return sink.take(log, 1) }
  return run()
}
func nestedUse(flag: Bool) -> Int {
  let log = LogA()
  if flag { return sink.take(log, 1) }
  return 0
}
struct Accessors {
  var computed: Int { let log = LogA(); _ = log; return 0 }
  let initial: Int = { let log = LogA(); _ = log; return 0 }()
  func sibling() -> Int { sink.take(log, 1) }
}
`,
    },
    picks: [
      ['insideIf', 'take', 'Function:Input.swift:Sink.take#2~LogA,Int', 'Input.swift#4'],
      ['insideClosure', 'take', 'Function:Input.swift:Sink.take#2~LogA,Int', 'Input.swift#4'],
      ['nestedUse', 'take', 'Function:Input.swift:Sink.take#2~LogA,Int', 'Input.swift#4'],
    ],
    declines: [
      // the if block's log is out of scope at the call, which names the global
      ['afterIf', 'take'],
      // the closure's log is out of scope at the call, which names the global
      ['afterClosure', 'take'],
      // the case's log is out of scope at the call, which names the global
      ['afterCase', 'take'],
      // the getter's and the initializer's log are out of scope in sibling, which names the global
      ['sibling', 'take'],
    ],
  },
  mainBlock: {
    title: 'a local declared in a block of top-level code',
    files: {
      'Types.swift': `struct LogA {}
struct ListB {}
struct Sink {
  func take(_ a: LogA, _ b: Int) -> Int { 0 }
  func take(_ a: ListB, _ b: Int) -> Int { 1 }
}
let log = ListB()
`,
      'main.swift': `let sink = Sink()
if CommandLine.arguments.count > 5 {
  let log = LogA()
  print(log)
}
func later() -> Int { sink.take(log, 2) }
print(later())
`,
    },
    picks: [],
    declines: [
      // the if block's log is out of scope in later, which names the global in Types.swift
      ['later', 'take'],
    ],
  },
  typeReceiverNames: {
    title: 'type receivers whose names do not start with an uppercase letter',
    files: {
      'Input.swift': `protocol Loggable {}
struct LogA: Loggable {}
// Type names that do not start with an uppercase letter.
struct sink {
  static func take(_ a: LogA, _ b: Int) -> Int { 0 }
  static func take(_ a: Loggable, _ b: Int) -> Int { 1 }
}
struct _Sink {
  static func take(_ a: LogA, _ b: Int) -> Int { 0 }
  static func take(_ a: Loggable, _ b: Int) -> Int { 1 }
}
struct Other {
  func take(_ a: LogA, _ b: Int) -> Int { 2 }
  func take(_ a: Loggable, _ b: Int) -> Int { 3 }
}
func viaClosureParam() -> Int {
  let f = { (sink: Other) -> Int in sink.take(LogA(), 5) }
  return f(Other())
}
func viaTuple() -> Int {
  let (sink, n) = (Other(), 1)
  return sink.take(LogA(), n)
}
func viaUnderscore() -> Int {
  let f = { (_Sink: Other) -> Int in _Sink.take(LogA(), 5) }
  return f(Other())
}
func lowercaseType() -> Int { sink.take(LogA(), 5) }
`,
    },
    picks: [],
    declines: [
      // the closure parameter sink hides the type sink
      ['viaClosureParam', 'take'],
      // the tuple pattern binds a value sink that hides the type
      ['viaTuple', 'take'],
      // the closure parameter _Sink hides the type _Sink
      ['viaUnderscore', 'take'],
      // values are counted only for names that start with an uppercase letter, so sink could name one
      ['lowercaseType', 'take'],
    ],
  },
  weakValues: {
    title: 'values that weak and unowned variables hold',
    files: {
      'Input.swift': `final class LogA {}
final class Sink {
  func take(_ a: LogA, _ b: Int) -> Int { 0 }
  func take(_ a: LogA?, _ b: Int) -> Int { 1 }
}
weak var weakGlobal = LogA()
final class Holder {
  weak var member = LogA()
  func viaMember(sink: Sink) -> Int { sink.take(member, 1) }
}
func viaWeakGlobal(sink: Sink) -> Int { sink.take(weakGlobal, 1) }
func viaWeakLocal(sink: Sink) -> Int {
  weak var log = LogA()
  return sink.take(log, 1)
}
func viaUnownedLocal(sink: Sink) -> Int {
  unowned let log = LogA()
  return sink.take(log, 1)
}
`,
    },
    picks: [
      ['viaUnownedLocal', 'take', 'Function:Input.swift:Sink.take#2~LogA,Int', 'Input.swift#3'],
    ],
    declines: [
      // a weak property holds LogA?, whatever its initializer builds
      ['viaMember', 'take'],
      // a weak global holds LogA?
      ['viaWeakGlobal', 'take'],
      // a weak local holds LogA?
      ['viaWeakLocal', 'take'],
    ],
  },
  sharedNodes: {
    title: 'overloads that share a graph node',
    files: {
      'Input.swift': `final class LogA {}
struct ListB {}
final class Sink {
  func eat(_ a: LogA!, _ b: Int) -> Int { 1 }
  func eat(_ a: LogA, _ b: Int) -> Int { 0 }
  func set(_ a: inout LogA, _ b: Int) -> Int { 1 }
  func set(_ a: LogA, _ b: Int) -> Int { 0 }
  func load(_ a: LogA, _ rest: Int...) -> Int { 0 }
  func load(_ a: ListB, _ rest: Int...) -> Int { 1 }
  func put(_ a: LogA, _ b: Int) -> Int { 0 }
  func put(_ a: ListB, _ b: Int) -> Int { 1 }
  func opt(_ a: LogA?, _ b: Int) -> Int { 1 }
  func opt(_ a: LogA, _ b: Int) -> Int { 0 }
}
extension Sink {
  func take(_ a: ListB, _ b: Int) -> Int { 1 }
  func put(_ a: Int, _ b: Int) -> Int { 2 }
}
extension Sink {
  func take(_ a: LogA, _ b: Int) -> Int { 0 }
}
func viaEat(sink: Sink) -> Int { sink.eat(LogA(), 1) }
func viaSet(sink: Sink) -> Int { sink.set(LogA(), 1) }
func viaLoad(sink: Sink) -> Int { sink.load(LogA(), 1) }
func viaTake(sink: Sink) -> Int { sink.take(LogA(), 1) }
func viaPut(sink: Sink) -> Int { sink.put(LogA(), 1) }
func viaOpt(sink: Sink) -> Int { sink.opt(LogA(), 1) }
`,
    },
    picks: [
      ['viaPut', 'put', 'Function:Input.swift:Sink.put#2~LogA,Int', 'Input.swift#10'],
      ['viaOpt', 'opt', 'Function:Input.swift:Sink.opt#2~LogA,Int', 'Input.swift#13'],
    ],
    declines: [
      // the graph gives eat(LogA!) and eat(LogA) one node
      ['viaEat', 'eat'],
      // the graph gives set(inout LogA) and set(LogA) one node
      ['viaSet', 'set'],
      // the graph gives variadic overloads one node
      ['viaLoad', 'load'],
      // the graph gives overloads alone in their extensions one node
      ['viaTake', 'take'],
    ],
  },
  defaultArguments: {
    title: 'default arguments, which Swift reads outside the declaration',
    files: {
      'Input.swift': `protocol Loggable {}
struct LogA: Loggable {}
struct ListB: Loggable {}
struct Sink {
  func take(_ a: LogA, _ b: Int) -> Int { 0 }
  func take(_ a: ListB, _ b: Int) -> Int { 1 }
}
struct Other {
  func take(_ a: LogA, _ b: Int) -> Int { 2 }
  func take(_ a: Loggable, _ b: Int) -> Int { 3 }
}
let sink = Sink()
let log = ListB()
func viaDefault(log: LogA, n: Int = sink.take(log, 1)) -> Int { n }
func viaDefaultReceiver(sink: Other, n: Int = sink.take(LogA(), 1)) -> Int { n }
func viaClosure(log: LogA, run: () -> Int = { sink.take(log, 1) }) -> Int { run() }
func viaLaterParam(n: Int = sink.take(log, 1), log: LogA) -> Int { n }
func viaBody(log: LogA) -> Int { sink.take(log, 1) }
func outer(log: LogA) -> Int {
  func inner(n: Int = sink.take(log, 1)) -> Int { n }
  return inner()
}
struct Holder {
  static let log = ListB()
  static let sink = Sink()
  static func viaStatic(log: LogA, n: Int = sink.take(log, 1)) -> Int { n }
  init(log: LogA, n: Int = sink.take(log, 1)) {}
  subscript(log: LogA, n: Int = sink.take(log, 1)) -> Int { n }
  func viaReceiver(sink: Other, n: Int = sink.take(LogA(), 1)) -> Int { n }
}
`,
    },
    picks: [['viaBody', 'take', 'Function:Input.swift:Sink.take#2~LogA,Int', 'Input.swift#5']],
    declines: [
      // log in the default argument names the global, a ListB, not the parameter
      ['viaDefault', 'take'],
      // sink in the default argument names the global Sink, not the parameter
      ['viaDefaultReceiver', 'take'],
      // log in a closure in the default argument names the global, not the parameter
      ['viaClosure', 'take'],
      // log names the global: no parameter is in scope in a default argument
      ['viaLaterParam', 'take'],
      // inner's default argument is read in outer, so log is outer's parameter; headers have no facts
      ['inner', 'take'],
      // log names a ListB outside the method, not the parameter
      ['viaStatic', 'take'],
      // sink names a Sink outside the method, not the parameter, an Other
      ['viaReceiver', 'take'],
    ],
  },
  qualifiedNames: {
    title: 'qualified names that may name a type of another module',
    files: {
      'Types.swift': `import Foundation
protocol Loggable {}
struct LogA: Loggable {}
struct Data {
  func take(_ a: Loggable, _ b: Int) -> Int { 1 }
}
struct Mirror {
  func take(_ a: Loggable, _ b: Int) -> Int { 1 }
}
`,
      'Ext.swift': `import Foundation
extension Foundation.Data {
  func take(_ a: LogA, _ b: Int) -> Int { 0 }
}
extension Swift.Mirror {
  func take(_ a: LogA, _ b: Int) -> Int { 0 }
}
`,
      'Caller.swift': `func viaData(d: Data) -> Int { d.take(LogA(), 1) }
func viaDataLocal() -> Int {
  let d = Data()
  return d.take(LogA(), 1)
}
func viaMirror(m: Mirror) -> Int { m.take(LogA(), 1) }
`,
      'Bag.swift': `protocol Sequence {}
struct Element {}
struct Sink {
  func take(_ a: Element, _ b: Int) -> Int { 0 }
  func take(_ a: Any, _ b: Int) -> Int { 1 }
}
struct Bag: Swift.Sequence {
  let items: [Int]
  func makeIterator() -> IndexingIterator<[Int]> { items.makeIterator() }
  func bagRun(s: Sink) -> Int { s.take(Element(), 1) }
}
struct Plain {
  func plainRun(s: Sink) -> Int { s.take(Element(), 1) }
}
`,
    },
    picks: [['plainRun', 'take', 'Function:Bag.swift:Sink.take#2~Element,Int', 'Bag.swift#4']],
    declines: [
      // extension Foundation.Data extends Foundation's Data, so the project's Data has one take
      ['viaData', 'take'],
      // extension Foundation.Data extends Foundation's Data, so the project's Data has one take
      ['viaDataLocal', 'take'],
      // extension Swift.Mirror extends the standard library's Mirror, not the project's
      ['viaMirror', 'take'],
      // Element in Bag is the associated type of Swift.Sequence, an Int
      ['bagRun', 'take'],
    ],
  },
  memberValues: {
    title: 'member values that other members of the name can hide',
    files: {
      'Input.swift': `protocol Loggable {}
struct LogA: Loggable {}
struct ListB: Loggable {}
struct Sink {
  func take(_ a: LogA, _ b: Int) -> Int { 0 }
  func take(_ a: ListB, _ b: Int) -> Int { 1 }
}
struct Other {
  func take(_ a: LogA, _ b: Int) -> Int { 2 }
  func take(_ a: Loggable, _ b: Int) -> Int { 3 }
}
struct Holder {
  let log: LogA = LogA()
  static func viaStaticExtension(s: Sink) -> Int { s.take(log, 1) }
}
extension Holder {
  static var log: ListB { ListB() }
}
struct Holder2 {
  static let log: ListB = ListB()
  func viaInstanceExtension(s: Sink) -> Int { s.take(log, 1) }
}
extension Holder2 {
  var log: LogA { LogA() }
}
class Base {
  static var log: ListB { ListB() }
  var item: LogA { LogA() }
  static var sink: Sink { Sink() }
}
final class Child: Base {
  let log: LogA = LogA()
  static let item: ListB = ListB()
  let sink: Other = Other()
  static func viaStaticSuper(s: Sink) -> Int { s.take(log, 1) }
  func viaInstanceSuper(s: Sink) -> Int { s.take(item, 1) }
  static func viaSuperReceiver() -> Int { sink.take(LogA(), 5) }
}
protocol Provider {}
extension Provider {
  static var value: ListB { ListB() }
  static var sink: Sink { Sink() }
}
struct Provided: Provider {
  let value: LogA = LogA()
  let sink: Other = Other()
  static func viaProtocol(s: Sink) -> Int { s.take(value, 1) }
  static func viaProtocolReceiver() -> Int { sink.take(LogA(), 5) }
}
struct Plain {
  let log: LogA = LogA()
  func viaOwnMember(s: Sink) -> Int { s.take(log, 1) }
}
`,
    },
    picks: [['viaOwnMember', 'take', 'Function:Input.swift:Sink.take#2~LogA,Int', 'Input.swift#5']],
    declines: [
      // log in a static method is the extension's static log, a ListB
      ['viaStaticExtension', 'take'],
      // log in an instance method is the extension's instance log, a LogA
      ['viaInstanceExtension', 'take'],
      // log in a static method is the superclass's static log, a ListB
      ['viaStaticSuper', 'take'],
      // item in an instance method is the superclass's instance item, a LogA
      ['viaInstanceSuper', 'take'],
      // sink in a static method is the superclass's static sink, a Sink
      ['viaSuperReceiver', 'take'],
      // value in a static method is the protocol extension's static value, a ListB
      ['viaProtocol', 'take'],
      // sink in a static method is the protocol extension's static sink, a Sink
      ['viaProtocolReceiver', 'take'],
    ],
  },
};

for (const [prefix, fixture] of Object.entries(FIXTURES)) {
  describe.skipIf(!swiftAvailable)(
    `Swift same-arity overloads by written argument types (#4571): ${fixture.title}`,
    () => {
      const result = useFixture(`swift-4571-${prefix}`, fixture.files, { skipGraphPhases: true });

      for (const [caller, member, target, declared] of fixture.picks) {
        it(`links ${member} in ${caller} to ${target}`, () => {
          expect(overloadTargets(result(), caller, member)).toEqual([target]);
          expect(boundIn(result(), caller, member)).toEqual([declared]);
        });
      }

      for (const [caller, member, count = 1] of fixture.declines) {
        it(`leaves ${member} in ${caller} ambiguous`, () => {
          expect(overloadTargets(result(), caller, member)).toEqual([]);
          expect(suppressedIn(result(), caller, member)).toEqual(
            new Array<string>(count).fill('member-lookup-ambiguous'),
          );
        });
      }
    },
  );
}
