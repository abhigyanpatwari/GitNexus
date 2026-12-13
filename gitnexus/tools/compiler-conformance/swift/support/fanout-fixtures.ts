/**
 * Swift fixtures for the `import X` narrowing tests: the T1 layouts and
 * matrix (`swift-import-fanout.test.ts`), the size fixture
 * (`swift-import-fanout-size.test.ts`), and the soundness properties that run
 * over all of them (`swift-import-soundness.test.ts`).
 */

import { getRelationships, type PipelineResult } from '../../support/fixtures.js';
import { compareCodeUnits } from '../../../../dist/lib/utils.js';

export const SWIFT_IMPORT_REASON = 'swift-scope: import';

/** Persisted `import X` targets per importer, sorted. */
export function swiftImportTargets(result: PipelineResult): Map<string, string[]> {
  const bySource = new Map<string, string[]>();
  for (const edge of getRelationships(result, 'IMPORTS')) {
    if (edge.rel.reason !== SWIFT_IMPORT_REASON) continue;
    const targets = bySource.get(edge.sourceFilePath) ?? [];
    targets.push(edge.targetFilePath);
    bySource.set(edge.sourceFilePath, targets);
  }
  for (const targets of bySource.values()) targets.sort(compareCodeUnits);
  return bySource;
}

export const MODULES = 3;
export const FILES_PER_MODULE = 8;
export const IMPORTERS = 12;

/** Every importer imports all modules and spells exactly one type of each. */
export function typeFor(module: number, importer: number): string {
  return `Model${module}_${importer % FILES_PER_MODULE}`;
}

export function fanoutFixture(layout: { modulePath: (m: string) => string; manifest?: string }) {
  const files: Record<string, string> = {};
  if (layout.manifest !== undefined) files['Package.swift'] = layout.manifest;
  for (let m = 0; m < MODULES; m++) {
    const dir = layout.modulePath('Mod' + m);
    for (let f = 0; f < FILES_PER_MODULE; f++) {
      files[`${dir}/Model${m}_${f}.swift`] = [
        `public struct Model${m}_${f} {`,
        '    public let id: Int',
        '    public init(id: Int) { self.id = id }',
        '    public func describe() -> String { return "model" }',
        '}',
        '',
      ].join('\n');
    }
  }
  for (let i = 0; i < IMPORTERS; i++) {
    const [a, b, c] = [0, 1, 2].map((m) => typeFor(m, i));
    files[`${layout.modulePath('App')}/View${i}.swift`] = [
      'import Mod0',
      'import Mod1',
      'import Mod2',
      '',
      `struct View${i} {`,
      `    func render(_ a: ${a}, _ b: ${b}, _ c: ${c}) -> Int {`,
      '        _ = a.describe()',
      '        _ = b.describe()',
      '        _ = c.describe()',
      '        let x = a.id',
      '        let y = b.id',
      '        let z = c.id',
      '        return x + y + z',
      '    }',
      '}',
      '',
    ].join('\n');
  }
  return files;
}

export const FANOUT_LAYOUTS = [
  {
    name: 'directory-named modules (no manifest)',
    prefix: 'swift-fanout-dirs',
    modulePath: (m: string) => m,
    manifest: undefined,
    // One membership edge per file (recorded on upstream/main).
    membership: 36,
  },
  {
    name: 'Package.swift targets',
    prefix: 'swift-fanout-spm',
    modulePath: (m: string) => `Sources/${m}`,
    manifest: [
      '// swift-tools-version:5.7',
      'import PackageDescription',
      '',
      'let package = Package(',
      '    name: "Fanout",',
      '    targets: [',
      '        .target(name: "Mod0"),',
      '        .target(name: "Mod1"),',
      '        .target(name: "Mod2"),',
      '        .target(name: "App", dependencies: ["Mod0", "Mod1", "Mod2"]),',
      '    ]',
      ')',
      '',
    ].join('\n'),
    membership: 36,
  },
] as const;

export const NAMES_FIXTURE: Record<string, string> = {
  'Mod0/Model.swift': 'public struct Model0 {\n    public let id: Int\n}\n',
  // Reached by calling the member, not by spelling the extended type.
  'Mod0/Model+Ext.swift': 'extension Model0 {\n    func ext() {}\n}\n',
  // A conformance is used through values of the type: reached by spelling it.
  'Mod0/Model+Eq.swift': 'extension Model0: Equatable {}\n',
  'Mod0/Other.swift': 'public struct Other0 {}\n',
  'Mod0/Config.swift': 'let sharedConfig = 1\n\nfunc makeModel() -> Int {\n    return 1\n}\n',
  'Mod0/Notes.swift': '// Nothing is declared here.\n',
  'Mod1/Thing.swift': 'public struct Thing1 {}\n',
  'App/UsesModel.swift': 'import Mod0\nimport Mod1\n\nfunc show(_ m: Model0) {}\n',
  'App/CallsExt.swift': 'import Mod0\n\nfunc call(_ m: Model0) {\n    m.ext()\n}\n',
  'App/UsesConfig.swift':
    'import Mod0\n\nfunc configured() -> Int {\n    return sharedConfig + makeModel()\n}\n',
  // An explicit `import struct` keeps its edge whatever the file spells.
  'App/Explicit.swift':
    'import struct Mod0.Other0\nimport Mod0\n\nfunc configured() -> Int {\n    return makeModel()\n}\n',
};

export const UNKNOWN_FIXTURE: Record<string, string> = {
  'Err/Good.swift': 'public struct Good {}\n',
  // A parse error can hide declarations: the file is kept for every importer.
  'Err/Broken.swift': 'public struct Hidden {}\nstruct Bad {\n    func f(\n}\n',
  'Err/Unused.swift': 'public struct Unused {}\n',
  'App/E.swift': 'import Err\n\nlet g: Good? = nil\n',
  // `@_exported import` is a re-export: never narrowed.
  'App/Reexport.swift': '@_exported import Err\n',
};

export const NEGATIVES_FIXTURE: Record<string, string> = {
  'Neg/Holder.swift': 'public enum Holder {}\n',
  'Neg/Holder+Members.swift':
    'extension Holder {\n    public static func build() {}\n    public enum Kind { case alpha }\n}\n',
  'App/SpellsHolder.swift': 'import Neg\n\nlet h: Holder? = nil\n',
  'Neg/MakeKind.swift': 'public func makeKind() -> Holder.Kind { .alpha }\n',
  // A case of the importer's own enum, and the module's case on a value of
  // `Holder.Kind` it never spells.
  'App/OtherCase.swift':
    'import Neg\n\nenum Local { case beta }\n\nfunc use(_ k: Local) { if case .beta = k {} }\n',
  'App/SameCase.swift': 'import Neg\n\nfunc use() { if case .alpha = makeKind() {} }\n',
};

export const DROPS_FIXTURE: Record<string, string> = {
  'Drop/Base.swift': 'open class Base {\n    public init() {}\n    public func configure() {}\n}\n',
  'Drop/Sub.swift': 'open class Sub: Base {}\n',
  'Drop/P.swift': 'public protocol P {\n    func req()\n}\n',
  'Drop/PDefault.swift': 'extension P {\n    public func req() {}\n}\n',
  'Drop/Cfg.swift': 'public struct Cfg {\n    public init(x: Int) {}\n}\n',
  'Drop/Setup.swift': 'public func setup(_ c: Cfg) {}\n',
  'Drop/Runner.swift':
    'public struct Runner {\n    public init() {}\n    public func run() {}\n    public var state = 0\n}\n',
  'Drop/Make.swift': 'public func makeRunner() -> Runner { Runner() }\n',
  // A member reached through a member chain, on a type the importer never
  // spells (swiftc references `Holder.runner` and `Runner.state`).
  'Drop/Holder.swift':
    'public struct Holder {\n    public var runner = Runner()\n    public init() {}\n}\n',
  // A result builder whose `buildOptional` is in an extension: swiftc calls
  // it for an `if` without `else` in a `@Sum` body, unnamed.
  'Drop/Sum.swift':
    '@resultBuilder\npublic struct Sum {\n    public static func buildBlock(_ parts: Int...) -> Int { parts.reduce(0, +) }\n}\n',
  'Drop/Sum+Optional.swift':
    'extension Sum {\n    public static func buildOptional(_ part: Int?) -> Int { part ?? 0 }\n}\n',
  'App/BuilderUse.swift':
    'import Drop\n\n@Sum func total(_ flag: Bool) -> Int {\n    1\n    if flag { 2 }\n}\n',
  // Declarations in the importer's own module (`Own`) that type what it
  // writes: an alias in a sibling file and in its own file, and a class in
  // a sibling file whose superclass has an operator overload (swiftc binds
  // `Conv.+` in Shape2Plus.swift for `a + b` on `Mine`s).
  'Conv/Shape2.swift': 'open class Shape2 {\n    public init() {}\n}\n',
  'Conv/Shape2Plus.swift': 'public func + (lhs: Shape2, rhs: Shape2) -> Shape2 { lhs }\n',
  'Own/Mine.swift': 'import Conv\n\nfinal class Mine: Shape2 {}\n',
  'Own/ConvUse.swift': 'import Conv\n\nfunc convUse(_ a: Mine, _ b: Mine) {\n    _ = a + b\n}\n',
  'Own/Alias.swift': 'import Drop\n\ntypealias RunnerAlias = Runner\n',
  'Own/AliasUse.swift': 'import Drop\n\nfunc aliasUse(_ r: RunnerAlias) -> RunnerAlias { r }\n',
  'Own/SelfAlias.swift': 'import Drop\n\ntypealias Kept = Holder\n\nfunc selfAlias(_ h: Kept) {}\n',
  // Values typed by a member's declared type, where resolution records no
  // edge: an implicit `.init` assigned to a property, a method's result
  // used through a member, and through an unlabelled extension subscript.
  'Chain/Runner3.swift':
    'public struct Runner3 {\n    public init() {}\n    public init(fast: Bool) {}\n}\n',
  'Chain/Holder3.swift':
    'public struct Holder3 {\n    public var runner = Runner3()\n    public init() {}\n}\n',
  'Chain/Worker.swift':
    'public struct Worker {\n    public init() {}\n    public func run() {}\n}\n',
  'Chain/Bag.swift': 'public struct Bag {\n    public init() {}\n}\n',
  'Chain/Bag+Index.swift': 'extension Bag {\n    public subscript(i: Int) -> Int { i }\n}\n',
  'Chain/Factory3.swift':
    'public struct Factory3 {\n    public init() {}\n    public func make() -> Worker { Worker() }\n    public func items() -> Bag { Bag() }\n}\n',
  // A member applied to a closure parameter only the type checker types
  // (`$0` is a `Worker` through `visit`'s parameter): swiftc binds
  // `Worker.run()`.
  'Chain/Visit.swift': 'public func visit(_ body: (Worker) -> Void) {\n    body(Worker())\n}\n',
  'App/ClosureUse.swift': 'import Chain\n\nfunc runAll() {\n    visit { $0.run() }\n}\n',
  'App/PropInit.swift':
    'import Chain\n\nfunc reset(_ h: inout Holder3) {\n    h.runner = .init(fast: true)\n}\n',
  'App/MethodChain.swift': 'import Chain\n\nfunc chain() {\n    Factory3().make().run()\n}\n',
  'App/MethodSubscript.swift':
    'import Chain\n\nfunc first() -> Int {\n    Factory3().items()[0]\n}\n',
  // Sibling declarations of the importer's own module that type a value:
  // a function's result and a function's parameter (`.init`); and an
  // importer whose own declarations are unknown (`#warning` in a type
  // body) still takes `P`'s defaults for its conformance.
  'Own/HelperBag.swift': 'import Chain\n\nfunc helperBag() -> Bag { Bag() }\n',
  'Own/HelperUse.swift': 'import Chain\n\nfunc firstItem() -> Int {\n    helperBag()[0]\n}\n',
  'Own/LocalSetup.swift': 'import Chain\n\nfunc localSetup(_ r: Runner3) {}\n',
  'Own/LocalSetupUse.swift':
    'import Chain\n\nfunc callSetup() {\n    localSetup(.init(fast: true))\n}\n',
  'App/ConformsWarn.swift': 'import Drop\n\nstruct W: P {\n    #warning("todo")\n}\n',
  // NEGATIVE FIXTURE (does not compile, on purpose): an importer with a
  // parse error. What it writes inside the error cannot be read, so it keeps
  // every file of the module, as `main` does.
  'App/BrokenUse.swift': 'import Drop\n\nfunc use( {\n    _ = Runner()\n}\n',
  // Attached macros (compiled with swiftc 6.4.3 and the offline peer-macro
  // plugin in /tmp/wt/4224-conf/macro): `@AddMaker` adds a peer
  // `makeThing()` to Mac/Thing.swift that MakerUse calls; ApplyUse applies a
  // member macro whose names are `arbitrary` (its expansion uses `Other`).
  'Mac/Macros.swift':
    '@attached(peer, names: prefixed(make))\npublic macro AddMaker() = #externalMacro(module: "PeerPlugin", type: "AddMakerMacro")\n\n@attached(member, names: arbitrary)\npublic macro Anything() = #externalMacro(module: "PeerPlugin", type: "AddMembersMacro")\n',
  'Mac/Thing.swift': '@AddMaker\npublic struct Thing {\n    public init() {}\n}\n',
  'Mac/Other.swift': 'public struct Other {\n    public init() {}\n}\n',
  'App/MakerUse.swift': 'import Mac\n\nfunc use() {\n    _ = makeThing()\n}\n',
  'App/ApplyUse.swift': 'import Mac\n\n@Anything\npublic struct Local {\n    public init() {}\n}\n',
  'App/MemberChain.swift':
    'import Drop\n\nfunc use(_ h: Holder) -> Int {\n    let n = h.runner.state\n    return n + n\n}\n',
  'Drop/Label.swift': 'public func label() -> String { "" }\n',
  'Drop/StringIndex.swift':
    'extension String {\n    public subscript(i: Int) -> Character { first! }\n}\n',
  'App/Inherited.swift': 'import Drop\n\nfunc use() {\n    Sub().configure()\n}\n',
  'App/InheritedLocal.swift':
    'import Drop\n\nfunc use() {\n    let s = Sub()\n    s.configure()\n}\n',
  'App/InheritedParam.swift': 'import Drop\n\nfunc use(_ s: Sub) {\n    s.configure()\n}\n',
  'App/InheritedInside.swift':
    'import Drop\n\nfinal class Mine: Sub {\n    func use() {\n        configure()\n    }\n}\n',
  'App/UnlabelledSubscript.swift': 'import Drop\n\nfunc use() -> Character {\n    label()[0]\n}\n',
  'App/Conforms.swift': 'import Drop\n\nstruct S: P {}\n',
  'App/ImplicitInit.swift': 'import Drop\n\nfunc use() {\n    setup(.init(x: 1))\n}\n',
  'App/Inferred.swift':
    'import Drop\n\nfunc use() {\n    let r = makeRunner()\n    r.run()\n    _ = r.state\n}\n',
  // Values only the type checker types (compiled with swiftc 6.4.3; each
  // `-dump-ast` binds the member to the module's declaration): a member
  // reached through a chain whose value walk cannot follow a link (a property
  // whose type is inferred, a generic result), and an implicit `.init(...)`
  // that no parameter or member type tells.
  'Gap/GapRunner.swift':
    'public struct GapRunner {\n    public static let shared = GapRunner()\n    public init() {}\n    public func run() {}\n}\n',
  'Gap/GapHolder.swift':
    'public struct GapHolder {\n    public var gapRunner = GapRunner.shared\n    public var gapRunners = [GapRunner.shared]\n    public init() {}\n}\n',
  'Gap/GapWrap.swift':
    'public struct GapWrap<T> {\n    public var gapValue: T\n    public init(_ value: T) { self.gapValue = value }\n    public func gapMap<U>(_ f: (T) -> U) -> GapWrap<U> { GapWrap<U>(f(gapValue)) }\n}\n',
  'Gap/GapWrapHolder.swift':
    'public struct GapWrapHolder {\n    public var gapWrap = GapWrap(GapRunner.shared)\n    public init() {}\n}\n',
  'Gap/GapCfg.swift': 'public struct GapCfg {\n    public init(x: Int) {}\n}\n',
  'Gap/GapCfgDefaulted.swift':
    'public struct GapCfgDefaulted {\n    public init(a: Int, b: Int = 0) {}\n}\n',
  'Gap/GapStore.swift':
    'public struct GapStore {\n    public var gapList = [GapCfg(x: 0)]\n    public var gapDefaulted = [GapCfgDefaulted(a: 0)]\n    public init() {}\n}\n',
  'App/GapChainMember.swift':
    'import Gap\n\nfunc chainMember(_ h: GapHolder) {\n    h.gapRunner.run()\n}\n',
  'App/GapChainClosure.swift':
    'import Gap\n\nfunc chainClosure(_ h: GapHolder) {\n    h.gapRunners.map { $0 }[0].run()\n}\n',
  'App/GapChainGeneric.swift':
    'import Gap\n\nfunc chainGeneric(_ h: GapWrapHolder) {\n    h.gapWrap.gapMap { $0 }.gapValue.run()\n}\n',
  'App/GapInitLabels.swift':
    'import Gap\n\nfunc initLabels(_ s: inout GapStore) {\n    s.gapList.append(.init(x: 1))\n}\n',
  'App/GapInitDefaulted.swift':
    'import Gap\n\nfunc initDefaulted(_ s: inout GapStore) {\n    s.gapDefaulted.append(.init(a: 1))\n}\n',
  // An operator applied to the results of generic functions, on a type the
  // importer never spells (swiftc binds `+` in OpVPlus.swift and `-` in
  // OpVExt.swift), and a protocol requirement called through a value of the
  // protocol (swiftc binds `OpProvider.opMake()` in OpProvider.swift).
  'Op/OpId.swift':
    'public func opId<T>(_ x: T) -> T { x }\npublic func opFirst<T>(_ xs: [T]) -> T { xs[0] }\n',
  'Op/OpV.swift': 'public struct OpV {\n    public init() {}\n}\n',
  'Op/OpVPlus.swift': 'public func + (l: OpV, r: OpV) -> OpV { l }\n',
  'Op/OpVExt.swift': 'extension OpV {\n    public static func - (l: OpV, r: OpV) -> OpV { l }\n}\n',
  'Op/OpSrc.swift':
    'public struct OpSrc {\n    public var opV = OpV()\n    public var opVs = [OpV()]\n    public init() {}\n}\n',
  'Op/OpMake.swift': 'public func opMakeV() -> OpV { OpV() }\n',
  'Op/OpWidget.swift':
    'public struct OpWidget {\n    public init() {}\n    public func opRender() {}\n}\n',
  'Op/OpProvider.swift': 'public protocol OpProvider {\n    func opMake() -> OpWidget\n}\n',
  'Op/OpHost.swift':
    'public struct OpHost {\n    public var opProviders: [OpProvider]\n    public init(_ p: OpProvider) { opProviders = [p] }\n}\n',
  'App/OpIdPlus.swift':
    'import Op\n\nfunc opIdPlus(_ s: OpSrc) {\n    _ = opId(s.opV) + opId(s.opV)\n}\n',
  'App/OpIdMinus.swift':
    'import Op\n\nfunc opIdMinus(_ s: OpSrc) {\n    _ = opId(s.opV) - opId(s.opV)\n}\n',
  'App/OpFirstPlus.swift':
    'import Op\n\nfunc opFirstPlus(_ s: OpSrc) {\n    _ = opFirst(s.opVs) + opFirst(s.opVs)\n}\n',
  'App/OpFirstMinus.swift':
    'import Op\n\nfunc opFirstMinus(_ s: OpSrc) {\n    _ = opFirst(s.opVs) - opFirst(s.opVs)\n}\n',
  'App/OpIdMake.swift':
    'import Op\n\nfunc opIdMake() {\n    _ = opId(opMakeV()) + opId(opMakeV())\n}\n',
  'App/OpProtocolCall.swift':
    'import Op\n\nfunc opProtocolCall(_ h: OpHost) {\n    h.opProviders.map { $0 }[0].opMake().opRender()\n}\n',
};

/** A type the importer uses only through a `typealias`, in every shape the
 *  alias can take: each importer names the alias and nothing it stands for,
 *  and no CALLS or ACCESSES edge records the use, so the persisted IMPORTS
 *  edge is the only evidence of the dependency. */
export const ALIASES_FIXTURE: Record<string, string> = {
  // A chain of aliases across files, and a cycle.
  'Lib/Outer1.swift': 'public typealias Outer1 = Middle1\n',
  'Lib/Middle1.swift': 'public typealias Middle1 = Deep1\n',
  'Lib/Deep1.swift': 'public struct Deep1 {\n    public static let shared = Deep1()\n}\n',
  'Lib/Ping.swift': 'public typealias Ping = Pong\n',
  'Lib/Pong.swift': 'public typealias Pong = Ping\n',
  'App/Chain.swift': 'import Lib\n\nfunc use() {\n    _ = Outer1.shared\n}\n',
  'App/Cycle.swift': 'import Lib\n\nlet p: Ping? = nil\n',
  // An alias in a type body, reached through the type.
  'Lib/Svc.swift': 'public struct Svc {\n    public typealias Model = User\n}\n',
  'Lib/User.swift': 'public struct User {\n    public static let shared = User()\n}\n',
  'App/NestedAlias.swift': 'import Lib\n\nfunc use() {\n    _ = Svc.Model.shared\n}\n',
  // Its name alone, written for another type, is not the alias.
  'Other/ModelOnly.swift': 'import Lib\n\nstruct Model {}\nlet m: Model? = nil\n',
  // An alias in an extension, and one in a type nested in an extension.
  'Lib/Outer.swift': 'public struct Outer {}\n',
  'Lib/Outer+Alias.swift':
    'extension Outer {\n    public typealias Item = Payload\n    public struct Inner {\n        public typealias Row = Cell\n    }\n}\n',
  'Lib/Payload.swift': 'public struct Payload {\n    public static let empty = Payload()\n}\n',
  'Lib/Cell.swift': 'public struct Cell {\n    public static let blank = Cell()\n}\n',
  'App/ExtensionAlias.swift': 'import Lib\n\nfunc use() {\n    _ = Outer.Item.empty\n}\n',
  'App/ExtensionNestedAlias.swift':
    'import Lib\n\nfunc use() {\n    _ = Outer.Inner.Row.blank\n}\n',
  // An alias in a file whose declarations are unknown.
  'Lib/Broken.swift': 'public typealias Handle = Resource\nstruct Oops { func f( }\n',
  'Lib/Resource.swift': 'public struct Resource {\n    public static let main = Resource()\n}\n',
  'App/UnknownAlias.swift': 'import Lib\n\nfunc use() {\n    _ = Handle.main\n}\n',
  // An alias to a type nested in an extension in another file.
  'Lib/Holder.swift': 'public struct Holder {}\n',
  'Lib/Holder+Nested.swift':
    'extension Holder {\n    public struct Nested {\n        public static let one = Nested()\n    }\n}\n',
  'Lib/NestedTarget.swift': 'public typealias Bar = Holder.Nested\n',
  'App/AliasToNested.swift': 'import Lib\n\nfunc use() {\n    _ = Bar.one\n}\n',
  // The extension files of the aliased type.
  'Lib/Foo.swift': 'public struct Foo {\n    public init() {}\n}\n',
  'Lib/Foo+Init.swift': 'extension Foo {\n    public init(x: Int) { self.init() }\n}\n',
  'Lib/FooAlias.swift': 'public typealias FooBar = Foo\n',
  'App/AliasInit.swift': 'import Lib\n\nfunc use() {\n    _ = FooBar(x: 1)\n}\n',
  // An alias in a protocol body, reached through the protocol.
  'Lib/Service.swift':
    'public protocol Service {\n    typealias Completion = (Result<Reply, Error>) -> Void\n}\n',
  'Lib/Reply.swift': 'public struct Reply {\n    public static let ok = Reply()\n}\n',
  'App/ProtocolAlias.swift': 'import Lib\n\nfunc go(_ done: Service.Completion) {}\n',
  // An extension's alias name alone, written for another type, is not it.
  'Other/ItemOnly.swift': 'import Lib\n\nstruct Item {}\nlet i: Item? = nil\n',
  // An alias to a type of another import statement.
  'Core/Money.swift': 'public struct Money {\n    public static let zero = Money()\n}\n',
  'Facade/Cash.swift': 'import Core\n\npublic typealias Cash = Money\n',
  'App/CrossImportAlias.swift':
    'import Core\nimport Facade\n\nfunc use() {\n    _ = Cash.zero\n}\n',
};

/** An importer that uses a type of the module only through an overload of a
 *  standard operator, in each place the overload can be declared: on
 *  operand types the importer has, for any operand (generic or protocol
 *  typed, module `Gen`), and on operands whose types the facts cannot tell
 *  (a member's result, module `Mem`). No CALLS or ACCESSES edge records an
 *  operator use. */
export const OPERATORS_FIXTURE: Record<string, string> = {
  // A top-level overload on a type the importer spells.
  'Op/Tok.swift': 'public struct Tok {}\n',
  'Op/TokEq.swift': 'public func == (a: Tok, b: Tok) -> Bool { true }\n',
  'App/StdOp.swift': 'import Op\n\nfunc use(_ a: Tok, _ b: Tok) -> Bool {\n    a == b\n}\n',
  // An extension overload of an SDK type, used on literals.
  'Op/StringPlus.swift':
    'extension String {\n    public static func + (a: String, b: Int) -> String { a }\n}\n',
  'App/LiteralOp.swift': 'import Op\n\nfunc use() -> Int {\n    ("a" + 1).count\n}\n',
  // A type-body overload, on values of a top-level function's result type.
  'Op/Vec.swift':
    'public struct Vec {\n    public init() {}\n    public static func + (a: Vec, b: Vec) -> Vec { a }\n}\n',
  'Op/MakeVec.swift': 'public func makeVec() -> Vec { Vec() }\n',
  'App/TypeBodyOp.swift': 'import Op\n\nfunc use() {\n    _ = makeVec() + makeVec()\n}\n',
  // `==` on operands of a type no `==` overload here takes.
  'App/IntsOnly.swift': 'import Op\n\nfunc use(_ x: Int) -> Bool {\n    x - 1 == 2\n}\n',
  // An overload over optionals of a module type, and an importer that
  // compares only optionals and integers of other types (it spells
  // `Optional`, the type `Op/OptionalPlus.swift` extends).
  'Op/Opt.swift': 'public struct Opt {\n    public var id = 0\n}\n',
  'Op/Opt+Eq.swift':
    'extension Opt: Equatable {\n    public static func == (lhs: Opt?, rhs: Opt?) -> Bool { true }\n}\n',
  'App/OptionalsOnly.swift':
    'import Op\n\nfunc use(_ a: Int, _ flag: Bool?) -> Bool {\n    a == 1 && flag == nil\n}\n',
  // A generic key-path comparison, used on a key-path literal.
  'Op/Model.swift': 'public struct Model {\n    public var id = 0\n}\n',
  'Op/KeyPathEq.swift':
    'public func == <Root, V: Equatable>(lhs: KeyPath<Root, V>, rhs: V) -> Bool { true }\n',
  'App/KeyPathUse.swift': 'import Op\n\nfunc use() -> Bool {\n    \\Model.id == 5\n}\n',
  // Overloads in extensions of standard wrappers on `Self`, used on values a
  // top-level function's result gives: `[Int]`, `Bool?`, `[Bool: Bool]`,
  // `Set<Int>`. Each importer reaches only its wrapper's overload.
  'Op/MakeInts.swift': 'public func makeInts() -> [Int] { [1] }\n',
  'Op/ArrayMinus.swift':
    'extension Array {\n    public static func - (lhs: Self, rhs: Self) -> Self { lhs }\n}\n',
  'App/ArrayResultOp.swift': 'import Op\n\nfunc use() {\n    _ = makeInts() - makeInts()\n}\n',
  'Op/MakeOptional.swift': 'public func makeOptional() -> Bool? { nil }\n',
  'Op/OptionalPlus.swift':
    'extension Optional {\n    public static func + (lhs: Self, rhs: Self) -> Self { lhs }\n}\n',
  'App/OptionalResultOp.swift':
    'import Op\n\nfunc use() {\n    _ = makeOptional() + makeOptional()\n}\n',
  'Op/MakeTable.swift': 'public func makeTable() -> [Bool: Bool] { [:] }\n',
  'Op/DictionaryPlus.swift':
    'extension Dictionary {\n    public static func + (lhs: Self, rhs: Self) -> Self { lhs }\n}\n',
  'App/DictionaryResultOp.swift':
    'import Op\n\nfunc use() {\n    _ = makeTable() + makeTable()\n}\n',
  'Op/MakeSet.swift': 'public func makeSet() -> Set<Int> { [] }\n',
  'Op/SetMinus.swift':
    'extension Set {\n    public static func - (lhs: Self, rhs: Self) -> Self { lhs }\n}\n',
  'App/SetResultOp.swift': 'import Op\n\nfunc use() {\n    _ = makeSet() - makeSet()\n}\n',
  // A declared result typed by an alias: of a wrapper, and of a concrete
  // type that overloads `+` in its body.
  'Op/Ints.swift': 'public typealias Ints = [Int]\n',
  'Op/MakeAliasedInts.swift': 'public func makeAliasedInts() -> Ints { [1] }\n',
  'App/AliasArrayResultOp.swift':
    'import Op\n\nfunc use() {\n    _ = makeAliasedInts() - makeAliasedInts()\n}\n',
  'Op/Distance.swift':
    'public struct Distance {\n    public init() {}\n    public static func + (lhs: Distance, rhs: Distance) -> Distance { lhs }\n}\n',
  'Op/Meters.swift': 'public typealias Meters = Distance\n',
  'Op/MakeMeters.swift': 'public func makeMeters() -> Meters { Distance() }\n',
  'App/AliasResultOp.swift': 'import Op\n\nfunc use() {\n    _ = makeMeters() + makeMeters()\n}\n',
  // A generic overload and protocol-extension overloads (in the protocol's
  // file and in another), used on values of a conforming type: kept for
  // every importer that uses the token.
  'Gen/Shape.swift':
    'public protocol Shape {\n    var area: Double { get }\n}\n\nextension Shape {\n    public static func < (lhs: Self, rhs: Self) -> Bool { lhs.area < rhs.area }\n}\n',
  'Gen/Circle.swift':
    'public struct Circle: Shape {\n    public var area: Double { 3 }\n    public init() {}\n}\n',
  'Gen/Shape+Compare.swift':
    'extension Shape {\n    public static func > (lhs: Self, rhs: Self) -> Bool { lhs.area > rhs.area }\n}\n',
  'Gen/ShapeEq.swift':
    'public func == <T: Shape>(lhs: T, rhs: T) -> Bool { lhs.area == rhs.area }\n',
  'App/GenericOp.swift': 'import Gen\n\nfunc use() -> Bool {\n    Circle() == Circle()\n}\n',
  'App/OtherFileProtocolOp.swift':
    'import Gen\n\nfunc use() -> Bool {\n    Circle() > Circle()\n}\n',
  'App/ProtocolOp.swift': 'import Gen\n\nfunc use() -> Bool {\n    Circle() < Circle()\n}\n',
  // Operands that are a member's result, directly or through a local of
  // inferred type: every overload of the token is kept, of no other token.
  'Mem/Vec2.swift':
    'public struct Vec2 {\n    public init() {}\n    public static func + (a: Vec2, b: Vec2) -> Vec2 { a }\n}\n',
  'Mem/Factory.swift':
    'public struct Factory {\n    public init() {}\n    public func make() -> Vec2 { Vec2() }\n    public func make3() -> Vec3 { Vec3() }\n}\n',
  'Mem/Vec3.swift':
    'public struct Vec3 {\n    public static func + (a: Vec3, b: Vec3) -> Vec3 { a }\n}\n',
  'Mem/MakeVec2.swift': 'public func makeVec2() -> Vec2 { Vec2() }\n',
  'Mem/Tag.swift':
    'public struct Tag {\n    public static func - (a: Tag, b: Tag) -> Tag { a }\n}\n',
  'App/MemberOp.swift':
    'import Mem\n\nfunc use() {\n    _ = Factory().make() + Factory().make()\n}\n',
  // Operands of a function's declared result type: only its overloads.
  'App/ResultOp.swift': 'import Mem\n\nfunc use() {\n    _ = makeVec2() + makeVec2()\n}\n',
  // A local without a type that shadows a module function, and a call of a
  // function the importer's own module declares: every overload of the token.
  'App/ShadowOp.swift':
    'import Mem\n\nfunc use() {\n    let makeVec2 = Factory().make3()\n    _ = makeVec2 + makeVec2\n}\n',
  // An inferred local next to a function's result, and a typed parameter
  // there: the first keeps every overload of the token, the second only the
  // overloads on the types it has.
  'App/MixedOp.swift':
    'import Mem\n\nfunc use() {\n    let x = Factory().make3()\n    _ = x + makeVec2()\n}\n',
  'App/TypedMixedOp.swift': 'import Mem\n\nfunc use(_ a: Vec2) {\n    _ = a + makeVec2()\n}\n',
  // A capitalized extension member is no type: its call's value is untold.
  'Mem/Factory+Model.swift': 'extension Factory {\n    public func Model() -> Vec3 { Vec3() }\n}\n',
  'App/ExtMemberOp.swift':
    'import Mem\n\nextension Factory {\n    func use() {\n        _ = Model() + Model()\n    }\n}\n',
  // Nested operator values: the same type throughout keeps only that
  // type's overload; an overload of another result type (`Meter + Meter`
  // is a `Box`) keeps every overload of the outer token.
  'App/SameTypeOp.swift': 'import Mem\n\nfunc use(_ v: Vec2) {\n    _ = v + v + v\n}\n',
  'Ret/Meter.swift':
    'public struct Meter {\n    public static func + (a: Meter, b: Meter) -> Box { Box() }\n}\n',
  'Ret/Box.swift':
    'public struct Box {\n    public init() {}\n    public static func + (a: Box, b: Box) -> Box { a }\n}\n',
  'App/RetypeOp.swift': 'import Ret\n\nfunc use(_ m: Meter) {\n    _ = (m + m) + (m + m)\n}\n',
  // A nominal type named like a standard wrapper (`Foo.Array`): its overload
  // is reached through `Foo`, not by every importer that writes an array.
  'Qual/Foo.swift': 'public enum Foo {\n    public struct Array { public init() {} }\n}\n',
  'Qual/FooArrayPlus.swift': 'public func + (l: Foo.Array, r: Foo.Array) -> Foo.Array { l }\n',
  'App/QualifiedOp.swift': 'import Qual\n\nfunc use(_ a: Foo.Array) {\n    _ = a + a\n}\n',
  'App/SugarOp.swift': 'import Qual\n\nfunc use(_ xs: [Int]) {\n    _ = xs + xs\n}\n',
  'App/Pairs.swift': 'import Mem\n\nfunc Pair() -> Vec2 { Factory().make() }\n',
  'App/UpperFnOp.swift': 'import Mem\n\nfunc use() {\n    _ = Pair() + Pair()\n}\n',
  'App/InferredLocalOp.swift':
    'import Mem\n\nfunc use() {\n    let v = Factory().make()\n    _ = v + v\n}\n',
  // Conversions swiftc applies to an operand of a told type: a subclass value
  // to its superclass (`a + b` picks `+ (Base, Base)`), and integer literals
  // to a module type conforming to `ExpressibleByIntegerLiteral` (`record`
  // takes a `Celsius`, so `1 + 2` picks `Celsius.+`). Controls: a subclass
  // without the token, and string literals.
  'Sub/Base.swift':
    'open class Base {\n    public init() {}\n}\n\npublic final class Derived: Base {}\n',
  'Sub/BasePlus.swift': 'public func + (lhs: Base, rhs: Base) -> Base { lhs }\n',
  'App/SubclassOp.swift':
    'import Sub\n\nfunc use(_ a: Derived, _ b: Derived) {\n    _ = a + b\n}\n',
  'App/SubclassNoOp.swift': 'import Sub\n\nfunc use(_ a: Derived) -> Derived {\n    a\n}\n',
  'Lit/Celsius.swift':
    'public struct Celsius: ExpressibleByIntegerLiteral {\n    public var degrees: Int\n    public init(integerLiteral value: Int) { degrees = value }\n}\n\npublic func record(_ c: Celsius) {}\n',
  'Lit/CelsiusPlus.swift':
    'extension Celsius {\n    public static func + (lhs: Celsius, rhs: Celsius) -> Celsius { lhs }\n}\n',
  'App/LiteralTypedOp.swift': 'import Lit\n\nfunc use() {\n    record(1 + 2)\n}\n',
  // A literal-protocol chain across two imports: `Temp` refines
  // `ExpressibleByIntegerLiteral` in `LitP`; `Kelvin: Temp` in `LitC`
  // (swiftc binds `1 + 2` to `Kelvin.+`).
  'LitP/Temp.swift': 'public protocol Temp: ExpressibleByIntegerLiteral {}\n',
  'LitC/Kelvin.swift':
    'import LitP\n\npublic struct Kelvin: Temp {\n    public var v: Int\n    public init(integerLiteral value: Int) { v = value }\n}\n\npublic func log(_ k: Kelvin) {}\n',
  'LitC/KelvinPlus.swift':
    'extension Kelvin {\n    public static func + (lhs: Kelvin, rhs: Kelvin) -> Kelvin { lhs }\n}\n',
  'App/ChainLiteralOp.swift': 'import LitP\nimport LitC\n\nfunc use() {\n    log(1 + 2)\n}\n',
  // A conversion to a protocol (not a superclass): `Pt: Scalable` in
  // another file, `+ (Scalable, Scalable)` (swiftc erases `Pt`s to it).
  'Proto/Scalable.swift': 'public protocol Scalable {}\n',
  'Proto/Pt.swift': 'public struct Pt: Scalable {\n    public init() {}\n}\n',
  'Proto/ScalablePlus.swift': 'public func + (lhs: Scalable, rhs: Scalable) -> Int { 0 }\n',
  'App/ProtoConvOp.swift': 'import Proto\n\nfunc use(_ a: Pt, _ b: Pt) -> Int {\n    a + b\n}\n',
  'App/StringLiteralOp.swift': 'import Lit\n\nfunc use() -> String {\n    "a" + "b"\n}\n',
};

/** One declaration per target file, next to an unrelated `struct Keep_k`, and an
 *  importer that reaches only that declaration. Support files the importer
 *  also names are listed in `alsoKept`. */
export const MATRIX: readonly {
  readonly kind: string;
  readonly declaration: string;
  readonly use: string;
  readonly alsoKept?: readonly string[];
}[] = [
  {
    kind: 'typealias',
    declaration: 'public typealias UserID = String',
    use: 'func f(_ x: UserID) {}',
  },
  {
    kind: 'macro',
    declaration:
      '@freestanding(expression) public macro stringify(_ v: Int) -> Int = #externalMacro(module: "M", type: "S")',
    use: 'let v = #stringify(1)',
  },
  {
    kind: 'custom operator',
    declaration:
      'infix operator <+>: AdditionPrecedence\npublic func <+>(a: Int, b: Int) -> Int { a + b }',
    use: 'let v = 1 <+> 2',
  },
  { kind: 'tuple let', declaration: 'public let (tupA, tupB) = (1, 2)', use: 'let v = tupB' },
  {
    kind: 'SDK-type extension member',
    declaration: 'extension String {\n    public var shout: String { self }\n}',
    use: 'let v = "a".shout',
  },
  {
    kind: 'extension static used as an implicit member',
    declaration: 'extension Style {\n    public static let primary = Style()\n}',
    use: 'func use() { apply(.primary) }',
    alsoKept: ['Take.swift'],
  },
  {
    kind: 'enum case used as an implicit member',
    declaration: 'public enum Size {\n    case large\n}',
    use: 'func use() { take(.large) }',
    alsoKept: ['Take.swift'],
  },
  {
    kind: 'nested-type extension',
    declaration: 'extension Holder.Util {\n    public func extra() {}\n}',
    use: 'func use() { makeUtil().extra() }',
    alsoKept: ['Take.swift'],
  },
  {
    kind: 'key path to an environment value',
    declaration: 'extension EnvironmentValues {\n    public var theme: Int { get { 0 } set {} }\n}',
    use: 'struct V {\n    @Environment(\\.theme) var theme\n}',
  },
  {
    kind: 'static member of a type used as an implicit member',
    declaration: 'public struct Theme {\n    public static let dark = Theme()\n}',
    use: 'func use() { paint(.dark) }',
    alsoKept: ['Take.swift'],
  },
  { kind: 'enum', declaration: 'public enum Mode {}', use: 'let m: Mode? = nil' },
  { kind: 'protocol', declaration: 'public protocol Proto {}', use: 'struct S: Proto {}' },
  { kind: 'actor', declaration: 'public actor Act {}', use: 'let a: Act? = nil' },
  {
    kind: 'top-level function',
    declaration: 'public func helper() {}',
    use: 'func use() { helper() }',
  },
  {
    kind: 'top-level var',
    declaration: 'public var counter = 0',
    use: 'func use() { counter += 1 }',
  },
  {
    kind: 'extension initializer of an SDK type',
    declaration:
      'extension URL {\n    public init(path: String, base: Int) { self.init(string: path)! }\n}',
    use: 'let u = URL(path: "a", base: 1)',
  },
  {
    kind: 'enum case matched by `if case`',
    declaration: 'public enum Signal {\n    case ready\n}',
    use: 'func use() { if case .ready = current() {} }',
    alsoKept: ['Take.swift'],
  },
  {
    kind: 'enum case bound by `case let`',
    declaration: 'public enum Payload {\n    case data(Int)\n}',
    use: 'func use() {\n    switch payload() {\n    case let .data(v): _ = v\n    default: break\n    }\n}',
    alsoKept: ['Take.swift'],
  },
  {
    kind: 'enum case matched by `for case`',
    declaration: 'public enum Step {\n    case go\n}',
    use: 'func use() { for case .go in steps() {} }',
    alsoKept: ['Take.swift'],
  },
  {
    kind: 'backticked static used as `.default`',
    declaration: 'public struct Preset {\n    public static let `default` = Preset()\n}',
    use: 'func use() { setPreset(.default) }',
    alsoKept: ['Take.swift'],
  },
  {
    kind: 'extension member called through an implicit self in a subclass',
    declaration: 'extension Screen {\n    public func showAlert() {}\n}',
    use: 'final class Home: Screen {\n    func load() { showAlert() }\n}',
    alsoKept: ['Take.swift'],
  },
  {
    kind: 'protocol-extension member called in a conforming type',
    declaration: 'extension Greeter {\n    public func greet() {}\n}',
    use: 'struct Hi: Greeter {\n    func f() { greet() }\n}',
    alsoKept: ['Take.swift'],
  },
  {
    kind: 'type nested in an extension, used bare',
    declaration: 'extension Box {\n    public struct Inner { public init() {} }\n}',
    use: 'extension Box {\n    static func make() -> Inner { Inner() }\n}',
    alsoKept: ['Take.swift'],
  },
  {
    kind: '`++` operator',
    declaration:
      'prefix operator ++\nextension Int {\n    public static prefix func ++(x: inout Int) { x += 1 }\n}',
    use: 'func use() {\n    var n = 0\n    ++n\n}',
  },
  {
    kind: 'array extension subscript',
    declaration: 'extension [Int] {\n    public subscript(at i: Int) -> Int? { nil }\n}',
    use: 'func use(_ xs: [Int]) { _ = xs[at: 0] }',
  },
  {
    kind: 'labelled subscript of a protocol extension, through a value',
    declaration:
      'extension Collection {\n    public subscript(safe i: Index) -> Element? { indices.contains(i) ? self[i] : nil }\n}',
    use: 'func use() { _ = steps()[safe: 0] }',
    alsoKept: ['Take.swift'],
  },
  {
    kind: 'alias of a struct, used as `Alias.shared`',
    declaration: 'public typealias BarShared = Aliased',
    use: 'func use() { BarShared.shared.run() }',
    alsoKept: ['Aliased.swift'],
  },
  {
    kind: 'alias of a struct, used as `Alias()`',
    declaration: 'public typealias BarMake = Aliased',
    use: 'func use() {\n    let b = BarMake()\n    b.run()\n}',
    alsoKept: ['Aliased.swift'],
  },
  {
    kind: 'alias of a struct, extended',
    declaration: 'public typealias BarExt = Aliased',
    use: 'extension BarExt {\n    func refresh() { run() }\n}',
    alsoKept: ['Aliased.swift'],
  },
  {
    kind: 'alias of an enum, used as `Alias.case`',
    declaration: 'public typealias KindAlias = AliasedKind',
    use: 'func use() { _ = KindAlias.alpha }',
    alsoKept: ['AliasedKind.swift'],
  },
];

/** Support declarations the matrix importers call. */
export const SUPPORT = {
  'Take.swift': [
    'public struct Style { public init() {} }',
    'public enum Holder { public struct Util {} }',
    'public func apply(_ s: Style) {}',
    'public func take(_ s: Size) {}',
    'public func paint(_ t: Theme) {}',
    'public func makeUtil() -> Holder.Util { Holder.Util() }',
    'public func current() -> Signal { .ready }',
    'public func payload() -> Payload { .data(1) }',
    'public func steps() -> [Step] { [] }',
    'public func setPreset(_ p: Preset) {}',
    'open class Screen { public init() {} }',
    'public protocol Greeter {}',
    'public enum Box {}',
    '',
  ].join('\n'),
  'Aliased.swift': [
    'public struct Aliased {',
    '    public static let shared = Aliased()',
    '    public init() {}',
    '    public func run() {}',
    '}',
    '',
  ].join('\n'),
  'AliasedKind.swift': 'public enum AliasedKind {\n    case alpha\n}\n',
};

export function matrixFixture(
  module: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  const files: Record<string, string> = {};
  for (const [name, source] of Object.entries(SUPPORT)) files[`${module}/${name}`] = source;
  MATRIX.forEach(({ declaration, use }, k) => {
    files[`${module}/K${k}.swift`] = `public struct Keep${k} {}\n\n${declaration}\n`;
    files[`App/U${k}.swift`] = `import ${module}\n\n${use}\n`;
  });
  for (const [name, source] of Object.entries(extra)) files[name] = source;
  return files;
}

/** Same-named types beside the matrix declarations. */
export const SAME_NAMED_TYPES: Record<string, string> = {
  'Kit/Dup/Util.swift': 'public struct Util {}\n',
  'Kit/Dup/Style.swift': 'struct Style {}\n',
  'Kit/Dup/Holder.swift': 'enum Holder {}\n',
};

export const LOCALS_FILES = 4;
export const LOCALS_IMPORTING = 4;

/** Every module file and importer shares the usual local and member names. */
export function localsFixture(): Record<string, string> {
  const files: Record<string, string> = {};
  for (let m = 0; m < MODULES; m++) {
    for (let f = 0; f < LOCALS_FILES; f++) {
      files[`Mod${m}/Rec${m}_${f}.swift`] = [
        `public struct Rec${m}_${f} {`,
        '    public var id: Int',
        '    public var data: String',
        '    public var value: Int',
        '    public var result: Int',
        '    public func compute(id: Int, data: String) -> Int {',
        '        let value = id + 1',
        '        var result = value',
        '        result += data.count',
        '        return result',
        '    }',
        '}',
        '',
        `func helper${m}_${f}() -> Int {`,
        '    func inner(value: Int) -> Int {',
        '        let result = value',
        '        return result',
        '    }',
        '    return inner(value: 1)',
        '}',
        '',
      ].join('\n');
    }
  }
  for (let i = 0; i < LOCALS_IMPORTING; i++) {
    files[`App/Use${i}.swift`] = [
      'import Mod0',
      'import Mod1',
      'import Mod2',
      '',
      `func use${i}(_ a: Rec0_${i}, _ b: Rec1_${i}, _ c: Rec2_${i}) -> Int {`,
      '    let id = a.id',
      '    let data = b.data',
      '    var value = c.value',
      '    var result = id + value + a.result',
      '    result += data.count',
      '    value = a.compute(id: id, data: data)',
      '    return result + value',
      '}',
      '',
    ].join('\n');
  }
  return files;
}

export const SIZE_TYPES = 40;
export const SIZE_SDK_EXTENSIONS = 50;
/** SDK extension files that also declare a common member name (`name`). */
export const SIZE_COMMON_EXTENSIONS = 5;
export const SIZE_DTO_FILES = 20;
export const SIZE_IMPORTERS = 30;
/** Model files that each conform to `Equatable` with their own `==`. */
export const SIZE_EQUATABLE = 40;
/** Models whose `==` takes optionals, and importers that compare only
 *  optionals and integers of other types. */
export const SIZE_OPTIONAL_MODELS = 40;
/** Models with an `extension Optional where Wrapped == Model` that overloads
 *  `==`, and importers comparing optionals that factories return. */
export const SIZE_WRAPPED_MODELS = 20;

function sizeCoreFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  for (let i = 0; i < SIZE_TYPES; i++)
    files[`Core/Type${i}.swift`] = [
      '// MARK: - Model',
      '/// A model type, as a SwiftUI module writes it.',
      `public struct Type${i} {`,
      '    // MARK: Fields',
      '    /* stored */',
      '    public var id = 0',
      '    public var name = ""',
      '    public var title = ""',
      '    public var data: [UInt8] = []',
      '    public var value = 0',
      `    public static let shared = Type${i}()`,
      `    public static let \`default\` = Type${i}()`,
      '    public enum Kind {',
      `        case none, kind${i}`,
      '    }',
      '}',
      '',
      '#Preview {',
      `    Type${i}()`,
      '}',
      '',
    ].join('\n');
  for (let n = 0; n < SIZE_SDK_EXTENSIONS; n++)
    files[`Core/${n % 2 === 0 ? 'String' : 'UIView'}+E${n}.swift`] = [
      `extension ${n % 2 === 0 ? 'String' : 'UIView'} {`,
      `    public func e${n}() -> Int { 0 }`,
      ...(n < SIZE_COMMON_EXTENSIONS ? ['    public var name: String { "" }'] : []),
      '}',
      '',
    ].join('\n');
  return files;
}

export function sizeFixture(): Record<string, string> {
  const files = sizeCoreFiles();
  files['DTO/DTO.swift'] = 'public enum DTO {\n    public static let version = 1\n}\n';
  for (let d = 0; d < SIZE_DTO_FILES; d++)
    files[`DTO/Model${d}.swift`] = `public struct Model${d} {\n    public var id = 0\n}\n`;
  for (let k = 0; k < SIZE_IMPORTERS; k++) {
    const t = k % SIZE_TYPES;
    files[`App/Spelled${k}.swift`] = [
      'import Core',
      'import DTO',
      '',
      `func spelled${k}(_ t: Type${t}, _ m: Model${k % SIZE_DTO_FILES}) -> Int {`,
      '    let a = t.id + t.value + m.id',
      '    let b = t.name + t.title',
      `    let s = Type${t}.shared.data.count + Type${t}.default.id`,
      `    let e = "x".e${(2 * k) % SIZE_SDK_EXTENSIONS}()`,
      '    let n = "y".name',
      '    let v = DTO.version',
      '    return a + b.count + s + e + n.count + v',
      '}',
      '',
    ].join('\n');
    // The same importer, also writing implicit members that Optional and many
    // SDK types declare too.
    files[`App/Implicit${k}.swift`] = [
      'import Core',
      '',
      `func implicit${k}(_ t: Type${t}?, _ kind: Type${t}.Kind) -> Bool {`,
      '    _ = [Type0](repeating: .default, count: 1)',
      '    return t == .none || kind == .none',
      '}',
      '',
    ].join('\n');
    // An importer that spells one Equatable model, compares two of its
    // values, and compares and adds plain integers.
    const q = k % SIZE_EQUATABLE;
    files[`App/Compares${k}.swift`] = [
      'import Eq',
      '',
      `func compares${k}(_ a: Eq${q}, _ b: Eq${q}, _ x: Int, _ s: String?) -> Bool {`,
      '    a == b && x + 1 == 2 && x < 3 && s == nil',
      '}',
      '',
    ].join('\n');
  }
  for (let m = 0; m < SIZE_OPTIONAL_MODELS; m++) {
    files[`Opt/M${m}.swift`] = `public struct M${m} {\n    public var id = 0\n}\n`;
    files[`Opt/M${m}+Equatable.swift`] = [
      `extension M${m}: Equatable {`,
      `    public static func == (lhs: M${m}?, rhs: M${m}?) -> Bool { lhs?.id == rhs?.id }`,
      '}',
      '',
    ].join('\n');
  }
  for (let m = 0; m < SIZE_WRAPPED_MODELS; m++) {
    files[`Wrapped/W${m}.swift`] = `public struct W${m} {\n    public var id = 0\n}\n`;
    files[`Wrapped/W${m}+Optional.swift`] = [
      `extension Optional where Wrapped == W${m} {`,
      '    public static func == (lhs: Self, rhs: Self) -> Bool { true }',
      '}',
      '',
    ].join('\n');
  }
  files['Wrapped/Make.swift'] = [
    'public func makeCount() -> Int? { nil }',
    ...Array.from(
      { length: SIZE_WRAPPED_MODELS },
      (_, m) => `public func makeW${m}() -> W${m}? { nil }`,
    ),
    '',
  ].join('\n');
  for (let k = 0; k < SIZE_IMPORTERS; k++) {
    // An importer whose only optional is a factory's `Int?`.
    files[`App/CountOptional${k}.swift`] =
      `import Wrapped\n\nfunc count${k}() -> Bool {\n    makeCount() == makeCount()\n}\n`;
    const m = k % SIZE_WRAPPED_MODELS;
    files[`App/WrappedOptional${k}.swift`] =
      `import Wrapped\n\nfunc wrapped${k}() -> Bool {\n    makeW${m}() == makeW${m}()\n}\n`;
  }
  for (let k = 0; k < SIZE_IMPORTERS; k++)
    files[`App/Optionals${k}.swift`] = [
      'import Opt',
      '',
      `func optionals${k}(_ a: Int, _ flag: Bool?) -> Bool {`,
      '    a == 1 && flag == nil',
      '}',
      '',
    ].join('\n');
  for (let q = 0; q < SIZE_EQUATABLE; q++)
    files[`Eq/Eq${q}.swift`] = [
      `public struct Eq${q}: Equatable {`,
      '    public var id = 0',
      // Every other model compares optionals: `Eq?` is an `Eq` operand.
      q % 2 === 0
        ? `    public static func == (lhs: Eq${q}, rhs: Eq${q}) -> Bool { lhs.id == rhs.id }`
        : `    public static func == (lhs: Eq${q}?, rhs: Eq${q}?) -> Bool { lhs?.id == rhs?.id }`,
      '}',
      '',
    ].join('\n');
  return files;
}
