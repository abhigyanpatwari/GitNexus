import * as matrixApi from '../../../support/fixtures.js';
import {
  registerReceiverChains,
  type LanguageCase,
  type Row,
} from '../../../../../test/helpers/receiver-chain-spellings.js';
import fs from 'node:fs';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';
const SWIFT_MODELS = `class Address {
    func save() {}
}

class User {
    var address: Address = Address()
    var first: Address = Address()
    func save() {}
    func append(_ other: User) {}
}

class Service {
    func getUser() -> User { return User() }
    func getUserAsync() async -> User { return User() }
}

class Holder {
    var repo: User = User()
    var users: [User] = []
    var addresses: [Address] = []
    var pending: [User]?
}
`;

function swiftArrayFixture(fileName: string, rows: readonly Row[]): LanguageCase {
  const file = new URL(
    `../../../../../test/fixtures/swift-review-arrays/${fileName}`,
    import.meta.url,
  );
  return {
    language: SupportedLanguages.Swift,
    files: { 'main.swift': fs.readFileSync(file, 'utf8') },
    rows,
  };
}

function markerRow(source: string, owners: readonly string[], drops: readonly string[] = []): Row {
  return {
    language: 'swift',
    source,
    member: 'marker',
    targets: owners.map((owner) => `Function:main.swift:${owner}.marker#0`),
    drops,
  };
}

/**
 * Fixture whose functions each shadow, or rebind, a collection parameter. swiftc
 * 6.4 runs `Item.marker` in every `marker` function except `asCastOther`
 * and `loopOther` / `loopCall` (`Guest.marker`), and `Address.save` in the
 * `save` functions. The call result in `loopCall` lacks written type evidence.
 */
const OPTIONAL_SHADOWS = fs.readFileSync(
  new URL(
    '../../../../../test/fixtures/lang-resolution/swift-optional-shadows/main.swift',
    import.meta.url,
  ),
  'utf8',
);
const ITEM_MARKER = 'Function:main.swift:Item.marker#0';
const GUEST_MARKER = 'Function:main.swift:Guest.marker#0';
const ADDRESS_SAVE = 'Function:main.swift:Address.save#0';

/** `file:line` of `func <name>(` in the fixture, computed so no line is counted by hand. */
function shadowLine(name: string): string {
  const index = OPTIONAL_SHADOWS.split('\n').findIndex((line) => line.startsWith(`func ${name}(`));
  if (index < 0) throw new Error(`fixture has no function ${name}`);
  return `main.swift:${index + 1}`;
}

function optionalShadowRow(source: string, member: string, target?: string, drop?: string): Row {
  return {
    language: 'swift',
    source,
    member,
    targets: target ? [target] : [],
    drops: drop ? [drop] : [],
  };
}

/**
 * Fixture whose functions each shadow a `[Item]` parameter named `items`. swiftc
 * 6.4 runs `Guest.marker` in every function except `forSame`, `ifLetSame`,
 * `closureSame` (they use the parameter itself) and `clauses`, `clausesGuard`
 * (an earlier clause rebinds `groups`), which run `Item.marker`.
 */
const SHADOWED_SOURCES = fs.readFileSync(
  new URL(
    '../../../../../test/fixtures/lang-resolution/swift-shadowed-sources/main.swift',
    import.meta.url,
  ),
  'utf8',
);
/** 1-based line of `func <name>(` in the fixture, so a drop is never a hand-counted number. */
function shadowedSourceLine(name: string): string {
  const index = SHADOWED_SOURCES.split('\n').findIndex((line) => line.startsWith(`func ${name}(`));
  if (index < 0) throw new Error(`fixture has no function ${name}`);
  return `main.swift:${index + 1}`;
}

const shadowedSourceRow = (source: string, targets: string[], drops: string[] = []): Row => ({
  language: 'swift',
  source,
  member: 'marker',
  targets,
  drops,
});

const CASES: readonly LanguageCase[] = [
  {
    language: SupportedLanguages.Swift,
    files: {
      'main.swift': `struct Item { func marker() {} }
struct Bucket { var items: [Item?]; var maybe: [Item]?; func read() -> [Item?] { items } }
func bareField(_ b: Bucket) { b.items[0].marker() }
func chainedField(_ b: Bucket) { b.items[0]?.marker() }
func forcedField(_ b: Bucket) { b.items[0]!.marker() }
func bareContainer(_ b: Bucket) { b.maybe[0].marker() }
func chainedContainer(_ b: Bucket) { b.maybe?[0].marker() }
func bareNested(_ rows: [[Item?]]) { rows[0][0].marker() }
func chainedNested(_ rows: [[Item?]]) { rows[0][0]?.marker() }
func chainedRow(_ rows: [[Item]?]) { rows[0]?[0].marker() }
func chainedOwner(_ b: Bucket?) { b?.items[0].marker() }
func chainedBoth(_ b: Bucket?) { b?.items[0]?.marker() }
func bareResult(_ b: Bucket) { b.read()[0].marker() }
func chainedResult(_ b: Bucket) { b.read()[0]?.marker() }
func extraUnwrap(_ b: Bucket) { b.maybe?[0]?.marker() }
func innerMissing(_ rows: [[Item?]?]) { rows[0]?[0].marker() }
func bothNested(_ rows: [[Item?]?]) { rows[0]?[0]?.marker() }`,
    },
    rows: [
      markerRow('bareField', [], ['main.swift:3']),
      markerRow('chainedField', ['Item']),
      markerRow('forcedField', ['Item']),
      markerRow('bareContainer', [], ['main.swift:6']),
      markerRow('chainedContainer', ['Item']),
      markerRow('bareNested', [], ['main.swift:8']),
      markerRow('chainedNested', ['Item']),
      markerRow('chainedRow', ['Item']),
      markerRow('chainedOwner', [], ['main.swift:11']),
      markerRow('chainedBoth', ['Item']),
      markerRow('bareResult', [], ['main.swift:13']),
      markerRow('chainedResult', ['Item']),
      markerRow('extraUnwrap', [], ['main.swift:15']),
      markerRow('innerMissing', [], ['main.swift:16']),
      markerRow('bothNested', ['Item']),
    ],
  },
  {
    language: SupportedLanguages.Swift,
    files: {
      'main.swift': `struct Item { func marker() {} }
func n3(_ xs: [Item?]) { xs[0].marker() }
func v1(_ xs: [Item?]) { xs[0]?.marker() }
func v2(_ ys: [Item]?) { ys?[0].marker() }
func v3(_ xs: [Item?]) { xs[0]!.marker() }
func n5(_ ys: [Item]?) { ys[0].marker() }
func localOpt() {
    let ls: [Item?] = []
    ls[0].marker()
}
func localOptChained() {
    let ls: [Item?] = []
    ls[0]?.marker()
}
`,
    },
    rows: [
      {
        language: 'swift',
        source: 'n3',
        member: 'marker',
        targets: [],
        drops: ['main.swift:2'],
      },
      {
        language: 'swift',
        source: 'v1',
        member: 'marker',
        targets: ['Function:main.swift:Item.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'v2',
        member: 'marker',
        targets: ['Function:main.swift:Item.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'v3',
        member: 'marker',
        targets: ['Function:main.swift:Item.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'n5',
        member: 'marker',
        targets: [],
        drops: ['main.swift:6'],
      },
      {
        language: 'swift',
        source: 'localOpt',
        member: 'marker',
        targets: [],
        drops: ['main.swift:9'],
      },
      {
        language: 'swift',
        source: 'localOptChained',
        member: 'marker',
        targets: ['Function:main.swift:Item.marker#0'],
        drops: [],
      },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    files: {
      // Positive review cases (all compile under Swift 6.4.3).
      'main.swift': `struct Item {
    func marker() {}
    func ready() -> Bool { true }
}
enum Box { case some([Item]) }
func parenOpt(_ xs: [Item?]) { (xs[0])?.marker() }
func parenBang(_ xs: [Item?]) { (xs[0])!.marker() }
func condList(_ xs: [Item]?) { if let xs, xs[0].ready() { xs[0].marker() } }
func closureShadow(_ xs: [Item?], _ rows: [[Item]]) { rows.forEach { xs in xs[0].marker() } }
func switchCase(_ xs: [Item?], _ e: Box) {
    switch e {
    case .some(let xs): xs[0].marker()
    }
}
func pairedDecl(_ _xs: [Item?]) {
    let xs = [Item()], decoy: [Item?] = []
    _ = decoy.count
    xs[0].marker()
}
func plainOpt(_ xs: [Item?]) { xs[0]?.marker() }
func plainBang(_ xs: [Item?]) { xs[0]!.marker() }
func guardOpt(_ xs: [Item]?) {
    guard let xs else { return }
    xs[0].marker()
}
func nonOptional(_ xs: [Item]) { xs[0].marker() }
parenOpt([Item()])
parenBang([Item()])
condList([Item()])
closureShadow([Item()], [[Item()]])
switchCase([Item()], .some([Item()]))
pairedDecl([Item()])
plainOpt([Item()])
plainBang([Item()])
guardOpt([Item()])
nonOptional([Item()])
`,
    },
    rows: [
      {
        language: 'swift',
        source: 'parenOpt',
        member: 'marker',
        targets: ['Function:main.swift:Item.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'parenBang',
        member: 'marker',
        targets: ['Function:main.swift:Item.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'condList',
        member: 'ready',
        targets: ['Function:main.swift:Item.ready#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'condList',
        member: 'marker',
        targets: ['Function:main.swift:Item.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'closureShadow',
        member: 'marker',
        targets: ['Function:main.swift:Item.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'switchCase',
        member: 'marker',
        targets: ['Function:main.swift:Item.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'pairedDecl',
        member: 'marker',
        targets: ['Function:main.swift:Item.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'plainOpt',
        member: 'marker',
        targets: ['Function:main.swift:Item.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'plainBang',
        member: 'marker',
        targets: ['Function:main.swift:Item.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'guardOpt',
        member: 'marker',
        targets: ['Function:main.swift:Item.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'nonOptional',
        member: 'marker',
        targets: ['Function:main.swift:Item.marker#0'],
        drops: [],
      },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    files: {
      // Negative review case: swiftc rejects unwrapped element inside loop despite nested helper binding.
      'main.swift': `struct Item { func marker() {} }
func helperInLoop(xs: Array<Item?>) {
    for _ in [0] {
        xs[0].marker()
        func helper() { let xs = 1; _ = xs }
        helper()
    }
}
`,
    },
    rows: [
      {
        language: 'swift',
        source: 'helperInLoop',
        member: 'marker',
        targets: [],
        drops: ['main.swift:4'],
      },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    files: {
      'models.swift': SWIFT_MODELS,
      'main.swift': `func parenField(holder: Holder) {
    (holder).repo.save()
}

func awaitParen(svc: Service) async {
    (await svc.getUserAsync()).save()
}

func indexElement(repos: [User]) {
    repos[0].save()
}

func fieldIndexElement(holder: Holder) {
    holder.users[0].save()
}

func genericIndexElement(repos: Array<User>) {
    repos[0].save()
}

func optionalIndexElement(repos: [User]?) {
    repos?[0].save()
}

func forcedIndexElement(repos: [User]!) {
    repos![0].save()
}

func decoyIndexElement(addresses: [Address]) {
    addresses[0].save()
}

func dictionaryValue(byName: [String: User]) {
    byName["a"]?.save()
}

func partialIndexElement(grid: [[User]]) {
    grid[0].save()
}

func rangeIndexElement(repos: [User]) {
    repos[0..<2].first?.save()
    repos[(0..<2)].first?.save()
    repos[((((0..<2))))].first?.save()
}

func rangeVariableIndexElement(repos: [User]) {
    let range = 0..<2
    repos[range].first?.save()
}

func variableIndexElement(repos: [User], i: Int) {
    repos[i].save()
}

extension Array {
    subscript(keyPath index: Int) -> Address { return Address() }
}

func labeledIndexElement(repos: [User]) {
    repos[keyPath: 0].save()
}

func optionalRangeIndexElement(repos: [User]?) {
    repos?[0..<2].first?.save()
}

func fieldDecoyIndexElement(holder: Holder) {
    holder.addresses[0].save()
}

func optionalFieldIndexElement(holder: Holder) {
    holder.pending?[0].save()
}

func localIndexElement() {
    let users: [User] = []
    users[0].save()
}

func fieldRangeIndexElement(holder: Holder) {
    holder.users[0..<2].first?.save()
}

func fieldArrayMethod(holder: Holder) {
    holder.users.append(User())
}

func localArrayMethod() {
    var users: [User] = []
    users.append(User())
}

func arrayParameterAppend(_ l: inout [User]) {
    l.append(User())
}

func inoutIndexElement(_ l: inout [User]) {
    l[0].save()
}

func shArr(_ l: [User]) {
    let l = User()
    l.save()
}

func shFor(_ l: [User]) {
    for l in l {
        l.save()
    }
}

func shForAddr(_ l: [Address]) {
    for l in l {
        l.save()
    }
}

func shadow(_ l: [User]) {
    let l = User()
    l.append(User())
}

enum PatternError: Error { case wrapped(User) }

func swSome(_ l: [User], _ o: User?) {
    switch o {
    case .some(let l): l.save()
    case .none: break
    }
}

func swCast(_ l: [User], _ a: Any) {
    switch a {
    case let l as User: l.save()
    default: break
    }
}

func swSomeAddr(_ l: [Address], _ o: Address?) {
    switch o {
    case .some(let l): l.save()
    case .none: break
    }
}

func ifCaseSome(_ l: [User], _ o: User?) {
    if case .some(let l) = o { l.save() }
}

func tupLet(_ l: [User], _ t: (User, Int)) {
    let (l, _) = t
    l.save()
}

func tupFor(_ l: [User], _ ts: [(User, Int)]) {
    for (l, _) in ts { l.save() }
}

func catchLet(_ l: [User]) {
    do { throw PatternError.wrapped(User()) } catch PatternError.wrapped(let l) { l.save() } catch {}
}

func closureParam(_ l: [User], _ xs: [User]) {
    xs.forEach { l in l.save() }
}

func closureTyped(_ l: [User]) {
    let f = { (l: User) in l.save() }
    f(User())
}

func genericDecoyIndexElement(addresses: Array<Address>) {
    addresses[0].save()
}

func optionalGenericIndexElement(repos: Array<User>?) {
    repos?[0].save()
}

func genericDictionaryValue(byId: Dictionary<Int, User>) {
    byId[0]?.save()
}

func genericParameterAppend(_ l: inout Array<User>) {
    l.append(User())
}

func inoutGenericIndexElement(_ l: inout Array<User>) {
    l[0].save()
}

func guardLetGenericIndex(_ repos: Array<User>?) {
    guard let repos = repos else { return }
    repos[0].save()
}

func shShadowedGenericIndex(_ l: Array<User>) {
    let l = [Address()]
    l[0].save()
}

func ifLetGenericIndex(_ repos: Array<User>?) {
    if let repos = repos { repos[0].save() }
}

func ifLetShorthandGenericIndex(_ repos: Array<User>?) {
    if let repos { repos[0].save() }
}

func guardLetShorthandGenericIndex(_ repos: Array<User>?) {
    guard let repos else { return }
    repos[0].save()
}

func guardVarGenericIndex(_ repos: Array<User>?) {
    guard var repos = repos else { return }
    repos.append(User())
    repos[0].save()
}

func guardThenRebindGenericIndex(_ l: Array<User>?) {
    guard let l = l else { return }
    do {
        let l = [Address()]
        l[0].save()
    }
}

func forRebindGenericIndex(_ l: Array<User>) {
    for l in [[Address()]] { l[0].save() }
}

func closureRebindGenericIndex(_ l: Array<User>) {
    [[Address()]].forEach { l in l[0].save() }
}

func ifLetOtherInitGenericIndex(_ l: Array<User>?, _ o: [Address]?) {
    if let l = o { l[0].save() }
}

func ifLetTypedGenericIndex(_ l: Array<User>?, _ o: [Address]?) {
    if let l: [Address] = o { l[0].save() }
}
`,
    },
    rows: [
      {
        language: 'swift',
        source: 'parenField',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        // The chain `2|svc|cgetUserAsync|a` is built through `(x)`, and the
        // fold reads Swift's hoisted module-scope return type (#3666).
        language: 'swift',
        source: 'awaitParen',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        // `repos[0]` builds `3|repos|i`; `swiftElementType` reads `User` out of `[User]`.
        language: 'swift',
        source: 'indexElement',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        // A `[User]` property is a type binding with its written spelling, so
        // the field step hands the index step `[User]` (SWIFT-05).
        language: 'swift',
        source: 'fieldIndexElement',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        // The parameter keeps its written `Array<User>` as the declared
        // spelling, so the index step reads the element (SWIFT-04).
        language: 'swift',
        source: 'genericIndexElement',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        // An optional container is indexed through `?[` / `![`.
        language: 'swift',
        source: 'optionalIndexElement',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'forcedIndexElement',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'decoyIndexElement',
        member: 'save',
        targets: ['Function:models.swift:Address.save#0'],
        drops: [],
      },
      {
        // A dictionary subscript is keyed and yields an optional. The string operand
        // proves no element, so the chain is minted untypeable and the drop recorded.
        language: 'swift',
        source: 'dictionaryValue',
        member: 'save',
        targets: [],
        drops: ['main.swift:34'],
      },
      {
        // One index into `[[User]]` is `[User]`, which declares no `save`.
        language: 'swift',
        source: 'partialIndexElement',
        member: 'save',
        targets: [],
        drops: ['main.swift:38'],
      },
      {
        // A range subscript yields an `ArraySlice`, whose `first` is a `User?`.
        // `User` also declares `first: Address`, so reading the range as the
        // element would emit a wrong `Address.save`; its chain is minted untypeable.
        language: 'swift',
        source: 'rangeIndexElement',
        member: 'save',
        targets: [],
        drops: ['main.swift:42', 'main.swift:43', 'main.swift:44'],
      },
      {
        // A range held in a variable is still a range: only an integer-literal
        // operand proves the subscript selects one element.
        language: 'swift',
        source: 'rangeVariableIndexElement',
        member: 'save',
        targets: [],
        drops: ['main.swift:49'],
      },
      {
        // The deliberate cost of that rule: a non-literal operand is ambiguous
        // without its type, so `repos[i]` stays a recorded unresolved receiver.
        language: 'swift',
        source: 'variableIndexElement',
        member: 'save',
        targets: [],
        drops: ['main.swift:53'],
      },
      {
        // A labeled subscript is a user-defined overload (here it returns an
        // `Address`), not the built-in element index, so it stays uncertain.
        language: 'swift',
        source: 'labeledIndexElement',
        member: 'save',
        targets: [],
        drops: ['main.swift:61'],
      },
      {
        // Optional chaining takes the same subscript route, so an optional range
        // still yields a slice: no `Address.save` through `first`, one drop.
        language: 'swift',
        source: 'optionalRangeIndexElement',
        member: 'save',
        targets: [],
        drops: ['main.swift:65'],
      },
      {
        // The element of an `[Address]` field is `Address`, not any `save`.
        language: 'swift',
        source: 'fieldDecoyIndexElement',
        member: 'save',
        targets: ['Function:models.swift:Address.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'optionalFieldIndexElement',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        // A local `let` is the same property_declaration node as a field.
        language: 'swift',
        source: 'localIndexElement',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        // A range on a typed field still selects a slice: no `Address.save`
        // through `first`, one recorded drop.
        language: 'swift',
        source: 'fieldRangeIndexElement',
        member: 'save',
        targets: [],
        drops: ['main.swift:82'],
      },
      {
        // `append` on an array-typed field or local is `Array.append`, never the
        // `append` of the element class `User`.
        language: 'swift',
        source: 'fieldArrayMethod',
        member: 'append',
        targets: [],
        drops: ['main.swift:86'],
      },
      {
        language: 'swift',
        source: 'localArrayMethod',
        member: 'append',
        targets: [],
        drops: [],
      },
      {
        // #4457: an un-subscripted member call on an array parameter binds to
        // `Array.append`, never the element's `User.append`.
        language: 'swift',
        source: 'arrayParameterAppend',
        member: 'append',
        targets: [],
        drops: [],
      },
      {
        // Subscripting `inout [User]` still reads `User` via `elementTypeOf`.
        language: 'swift',
        source: 'inoutIndexElement',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        // Shadowing local / for-loop rebinds keep element resolution (#4483).
        language: 'swift',
        source: 'shArr',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'shFor',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'shForAddr',
        member: 'save',
        targets: ['Function:models.swift:Address.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'shadow',
        member: 'append',
        targets: ['Function:models.swift:User.append#1'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'swSome',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'swCast',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'swSomeAddr',
        member: 'save',
        targets: ['Function:models.swift:Address.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'ifCaseSome',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'tupLet',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'tupFor',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'catchLet',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'closureParam',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'closureTyped',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        // The element of `Array<Address>` is `Address`, not any `save`.
        language: 'swift',
        source: 'genericDecoyIndexElement',
        member: 'save',
        targets: ['Function:models.swift:Address.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'optionalGenericIndexElement',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        // A generic dictionary is keyed even by an integer literal, so it
        // declines as `[Int: User]` does.
        language: 'swift',
        source: 'genericDictionaryValue',
        member: 'save',
        targets: [],
        drops: ['main.swift:182'],
      },
      {
        // #4457 and SWIFT-04 together: the written `Array<User>` is neither the
        // element for a member call nor lost for an index.
        language: 'swift',
        source: 'genericParameterAppend',
        member: 'append',
        targets: [],
        drops: ['main.swift:186'],
      },
      {
        language: 'swift',
        source: 'inoutGenericIndexElement',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        // `guard let repos = repos` rebinds the name; the written spelling
        // survives, as it does for `[User]` (#4483 displacement is separate).
        language: 'swift',
        source: 'guardLetGenericIndex',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        // The local array literal supplies the new element type.
        language: 'swift',
        source: 'shShadowedGenericIndex',
        member: 'save',
        targets: ['Function:models.swift:Address.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'ifLetGenericIndex',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'ifLetShorthandGenericIndex',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'guardLetShorthandGenericIndex',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'guardVarGenericIndex',
        member: 'save',
        targets: ['Function:models.swift:User.save#0'],
        drops: [],
      },
      {
        // A later declaration in a nested block shadows the successful guard.
        language: 'swift',
        source: 'guardThenRebindGenericIndex',
        member: 'save',
        targets: ['Function:models.swift:Address.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'forRebindGenericIndex',
        member: 'save',
        targets: ['Function:models.swift:Address.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'closureRebindGenericIndex',
        member: 'save',
        targets: ['Function:models.swift:Address.save#0'],
        drops: [],
      },
      {
        // Swift 6.4.3 runs this and prints `address.save`: `l` is the `[Address]`
        // that `o` unwraps to, not the `Array<User>?` parameter it shadows.
        language: 'swift',
        source: 'ifLetOtherInitGenericIndex',
        member: 'save',
        targets: ['Function:models.swift:Address.save#0'],
        drops: [],
      },
      {
        language: 'swift',
        // `if let l: [Address] = o`: the written type is the binding's type, so
        // `l[0]` is an `Address` (swiftc 6.4 runs `Address.save`).
        source: 'ifLetTypedGenericIndex',
        member: 'save',
        targets: ['Function:models.swift:Address.save#0'],
        drops: [],
      },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    files: { 'main.swift': OPTIONAL_SHADOWS },
    rows: [
      // A same-name optional binding unwraps the parameter: each `items` is the
      // array, so `items[0]` is an `Item`.
      ...[
        'ifLetSame',
        'ifLetShort',
        'guardLet',
        'guardShort',
        'ifVar',
        'guardVar',
        'whileLet',
        'caseLet',
        'asCast',
        'genericOptional',
        'genericOptionalShort',
        'genericOptionalGuard',
        'genericArrayOptional',
        'qualifiedOptional',
        'implicitlyUnwrapped',
        'loopSame',
      ].map((source) => optionalShadowRow(source, 'marker', ITEM_MARKER)),
      // `items as? [Guest]` and a loop over another collection are not the
      // parameter's type.
      optionalShadowRow('asCastOther', 'marker', GUEST_MARKER),
      optionalShadowRow('loopOther', 'marker', GUEST_MARKER),
      // There is no local annotation for the factory's result.
      optionalShadowRow('loopCall', 'marker', undefined, shadowLine('loopCall')),
      // A written `: Type` on the condition binding is the binding's type.
      ...['typed', 'typedGuard', 'typedVar', 'typedWhile', 'typedParam'].map((source) =>
        optionalShadowRow(source, 'save', ADDRESS_SAVE),
      ),
    ],
  },
  {
    language: SupportedLanguages.Swift,
    files: {
      'main.swift': `struct Item { func marker() -> String { "Item" }; func reversed() -> [Item] { [] } }
struct Guest { func marker() -> String { "Guest" } }
extension Array { func marker() -> String { "Array" } }

func outer(_ xs: [Item]) -> [String] {
    func loop() -> String {
        for xs in xs { return xs.marker() }
        return ""
    }
    func pattern() -> String {
        if case let xs? = xs.first { return xs.marker() }
        return ""
    }
    func closure() -> String {
        let read = { xs.map { xs in xs.marker() }.joined() }
        return read()
    }
    func container() -> String { xs.marker() }
    return [loop(), pattern(), closure(), container()]
}
func named(_ xs: Array<Item>, _ other: Array<Guest>) -> String {
    func nested() -> String {
        let read = { [xs = other] in xs[0].marker() }
        return read()
    }
    return nested()
}
print(outer([Item()]).joined(separator: ","), named([Item()], [Guest()]))
func containerControl(_ xs: [Item]) -> Bool { xs.reversed().isEmpty }
func elementControl(_ item: Item) -> Bool { item.reversed().isEmpty }
precondition(!containerControl([Item()]))
precondition(elementControl(Item()))
`,
    },
    rows: [
      {
        language: 'swift',
        source: 'loop',
        member: 'marker',
        targets: ['Function:main.swift:Item.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'pattern',
        member: 'marker',
        targets: ['Function:main.swift:Item.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'closure',
        member: 'marker',
        targets: ['Function:main.swift:Item.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'container',
        member: 'marker',
        targets: ['Function:main.swift:Array.marker#0'],
        drops: [],
      },
      // The standard library implements Array.reversed. Only the element owns the
      // homonymous declaration in this source graph.
      { language: 'swift', source: 'containerControl', member: 'reversed', targets: [], drops: [] },
      {
        language: 'swift',
        source: 'elementControl',
        member: 'reversed',
        targets: ['Function:main.swift:Item.reversed#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'nested',
        member: 'marker',
        targets: ['Function:main.swift:Guest.marker#0'],
        drops: [],
      },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    files: {
      'main.swift': `struct Item { func marker() -> String { "Item" } }
struct Guest { func marker() -> String { "Guest" } }

func outer(_ xs: [Item]) -> String {
    func replace(_ xs: [Guest]) -> String {
        func element() -> String {
            for xs in xs { return xs.marker() }
            return ""
        }
        return element()
    }
    return replace([Guest()])
}
func capture(_ xs: Array<Item>, _ gs: [Guest]) -> String {
    func replacement() -> String {
        let xs = gs
        func picked() -> String { xs[0].marker() }
        return picked()
    }
    return replacement()
}
print(outer([Item()]), capture([], [Guest()]))
`,
    },
    rows: [
      {
        language: 'swift',
        source: 'element',
        member: 'marker',
        targets: ['Function:main.swift:Guest.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'picked',
        member: 'marker',
        targets: ['Function:main.swift:Guest.marker#0'],
        drops: [],
      },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    // Swift 6.4.3 compiles and runs this: every call prints `guest.marker`.
    files: {
      'main.swift': `struct User { func marker() { print("user.marker") } }
struct Guest { func marker() { print("guest.marker") } }
func makeGuest() async -> Guest { Guest() }
func tryGuest() throws -> Guest { Guest() }
func awaitInit(_ items: [User]) async {
    let items = await makeGuest()
    items.marker()
}
func tryInit(_ items: [User]) throws {
    let items = try tryGuest()
    items.marker()
}
func tryAwaitInit(_ items: [User]) async throws {
    let items = try await makeGuest()
    items.marker()
}
func optionalTryInit(_ items: [User]) {
    let items = try? tryGuest()
    items?.marker()
}
struct UnknownHelper {}
func memberInit(_ items: [User], _ helper: UnknownHelper) {
    let items = helper.make()
    items[0].marker()
}
func tryMemberInit(_ items: [User], _ helper: UnknownHelper) throws {
    let items = try helper.make()
    items[0].marker()
}
func run() async throws {
    await awaitInit([]); try tryInit([]); try await tryAwaitInit([]); optionalTryInit([])
}
try await run()
`,
    },
    rows: [
      ...['awaitInit', 'tryInit', 'tryAwaitInit', 'optionalTryInit'].map((source) => ({
        language: 'swift',
        source,
        member: 'marker',
        targets: ['Function:main.swift:Guest.marker#0'],
        drops: [],
      })),
      {
        language: 'swift',
        source: 'memberInit',
        member: 'marker',
        targets: [],
        drops: ['main.swift:24'],
      },
      {
        language: 'swift',
        source: 'tryMemberInit',
        member: 'marker',
        targets: [],
        drops: ['main.swift:28'],
      },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    files: {
      'main.swift': `struct Item { func marker() -> String { "Item" } }
struct Guest: Mark { func marker() -> String { "Guest" } }
protocol Mark { func marker() -> String }
struct T { func marker() -> String { "global T" } }
extension Array { func marker() -> String { "Array" } }

func variadic(_ xs: Array<Item>...) -> String { xs[0].marker() }
func generic<T: Mark>(_ xs: Array<T>) -> String { xs[0].marker() }
func valid(_ xs: Array<Item?>?) -> String { xs?[0]?.marker() ?? "" }
func optionalPattern(_ xs: Array<Item>, _ other: Array<Guest>?) -> String {
    if case let xs? = other { return xs[0].marker() }
    return ""
}
func guarded(_ xs: Array<Item>?) -> String {
    guard let xs else { return "" }
    return xs[0].marker()
}
func nestedOther(_ xs: Array<Item>) -> String {
    func inner() -> String {
        for xs in [[Guest()]] { return xs[0].marker() }
        return ""
    }
    return inner()
}
print(variadic([Item()]), generic([Guest()]), valid([Item()]), optionalPattern([], [Guest()]), guarded([Item()]), nestedOther([]))
`,
    },
    rows: [
      {
        language: 'swift',
        source: 'variadic',
        member: 'marker',
        targets: ['Function:main.swift:Array.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'generic',
        member: 'marker',
        targets: [],
        drops: ['main.swift:8'],
      },
      {
        language: 'swift',
        source: 'valid',
        member: 'marker',
        targets: ['Function:main.swift:Item.marker#0'],
        drops: [],
      },
      {
        // Swift 6.4.3 prints `Guest`: `if case let xs? = other` unwraps the
        // `Array<Guest>?` that `other` holds.
        language: 'swift',
        source: 'optionalPattern',
        member: 'marker',
        targets: ['Function:main.swift:Guest.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'guarded',
        member: 'marker',
        targets: ['Function:main.swift:Item.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'inner',
        member: 'marker',
        targets: ['Function:main.swift:Guest.marker#0'],
        drops: [],
      },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    files: {
      'main.swift': `struct Item { func marker() {} }
func missingContainer(_ xs: Array<Item>?) { xs[0].marker() }
func missingElement(_ xs: Array<Item?>) { xs[0].marker() }
`,
    },
    rows: [
      {
        language: 'swift',
        source: 'missingContainer',
        member: 'marker',
        targets: [],
        drops: ['main.swift:2'],
      },
      {
        language: 'swift',
        source: 'missingElement',
        member: 'marker',
        targets: [],
        drops: ['main.swift:3'],
      },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    files: {
      'main.swift': `struct Item { func marker() -> String { "Item" } }
struct Other { func marker() -> String { "Other" } }
enum Swift { typealias Array<T> = [Other] }
func qualified(_ xs: Swift.Array<Item>) -> String { xs[0].marker() }
print(qualified([Other()]))
`,
    },
    rows: [
      {
        language: 'swift',
        source: 'qualified',
        member: 'marker',
        targets: [],
        drops: ['main.swift:4'],
      },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    files: {
      'Types.swift': `struct Item { func marker() -> String { "Item" } }
struct Other { func marker() -> String { "Other" } }
typealias Array<T> = [Other]
`,
      'main.swift': `func read(_ xs: Array<Item>) -> String { xs[0].marker() }
print(read([Other()]))
`,
    },
    rows: [
      { language: 'swift', source: 'read', member: 'marker', targets: [], drops: ['main.swift:1'] },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    files: {
      'Package.swift': `// swift-tools-version: 5.7
import PackageDescription
let package = Package(name: "Sample", targets: [.target(name: "Models", dependencies: []), .target(name: "Coll", dependencies: ["Models"]), .target(name: "Middle", dependencies: ["Coll"]), .executableTarget(name: "App", dependencies: ["Models", "Middle"])])
`,
      'Sources/App/main.swift': `import Models
import Middle
func observe(_ t: Array<Bad>) { t[0].save() }
observe(Array<Bad>())
`,
      'Sources/Coll/Coll.swift': `import Models
public struct Marker {}
public struct Array<T> {
    public init() {}
    public subscript(_ i: Int) -> Good { Good() }
}
`,
      'Sources/Middle/Middle.swift': `@_exported import Coll
`,
      'Sources/Models/Models.swift': `public struct Bad { public init() {}
    public func save() { print("Bad") } }
public struct Good { public init() {}
    public func save() { print("Good") } }
`,
    },
    rows: [
      {
        language: 'swift',
        source: 'observe',
        member: 'save',
        targets: ['Function:Sources/Models/Models.swift:Good.save#0'],
        drops: [],
      },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    files: {
      'main.swift': `struct Bad { func save() -> Int { 42 } }
struct Good { func save() -> String { "Good" } }
extension Array where Element == Bad {
    subscript(_ i: Int) -> Good { Good() }
}
func observe(_ t: Array<Bad>) -> String { t[0].save() }
print(observe([Bad()]))
`,
    },
    rows: [
      {
        language: 'swift',
        source: 'observe',
        member: 'save',
        targets: [],
        drops: ['main.swift:6'],
      },
    ],
  },
  {
    language: SupportedLanguages.Swift,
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
        language: 'swift',
        source: 'observe',
        member: 'save',
        targets: ['Function:Sources/Models/Models.swift:Good.save#0'],
        drops: [],
      },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    files: {
      'main.swift': `struct Item { func append(_ item: Item) { print("item") } }
extension Array {
    subscript(keyPath index: Int) -> Item { Item() }
}
func add(_ items: inout Array<Item>) {
    items.append(Item())
}
var items: [Item] = []
add(&items)
print(items.count)
`,
    },
    rows: [
      { language: 'swift', source: 'add', member: 'append', targets: [], drops: ['main.swift:6'] },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    // `main.swift` compiles and runs with Swift 6.4.3. `invalid.swift` is rejected
    // ("value of optional type 'Address?' must be unwrapped"), so its call is no edge.
    files: {
      'main.swift': `struct User { func marker() { print("user.marker") } }
struct Address { func marker() { print("address.marker") } }
func ifLet(_ xs: [User?], _ other: [Address]?) { if let xs = other { xs[0].marker() } }
func ifLetGeneric(_ xs: Array<User?>, _ other: Array<Address>?) { if let xs = other { xs[0].marker() } }
func guardLet(_ xs: [User?], _ other: [Address]?) { guard let xs = other else { return }; xs[0].marker() }
func ifCase(_ xs: [User?], _ other: [Address]?) { if case let xs? = other { xs[0].marker() } }
func outerStill(_ xs: [User?], _ other: [Address]?) { if let other = other { xs[0]?.marker(); other[0].marker() } }
func sameName(_ xs: [User?]?) { if let xs = xs { xs[0]?.marker() } }
ifLet([nil], [Address()]); ifLetGeneric([nil], [Address()]); guardLet([nil], [Address()]); ifCase([nil], [Address()])
outerStill([User()], [Address()]); sameName([User()])
`,
      'invalid.swift': `func mirrored(_ xs: [User], _ other: [Address?]?) { if let xs = other { xs[0].marker() } }
`,
    },
    rows: [
      ...['ifLet', 'ifLetGeneric', 'guardLet', 'ifCase'].map((source) => ({
        language: 'swift',
        source,
        member: 'marker',
        targets: ['Function:main.swift:Address.marker#0'],
        drops: [],
      })),
      {
        language: 'swift',
        source: 'sameName',
        member: 'marker',
        targets: ['Function:main.swift:User.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'mirrored',
        member: 'marker',
        targets: [],
        drops: ['invalid.swift:1'],
      },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    // Swift 6.4.3 prints guest.marker twice and user.marker twice.
    files: {
      'main.swift': `struct User { func marker() { print("user.marker") } }
struct Guest { func marker() { print("guest.marker") } }
func guardCopy(_ xs: [Guest]?) {
    guard let xs = xs else { return }
    do { let xs = xs; xs[0].marker() }
}
func paramCopy(_ xs: [User]) { do { let xs = xs; xs[0].marker() } }
func paramCopyTop(_ xs: [User]) { let xs = xs; xs[0].marker() }
func ifCopy(_ xs: [User], _ g: [Guest]?) { if let xs = g { let xs = xs; xs[0].marker() } }
guardCopy([Guest()]); paramCopy([User()]); paramCopyTop([User()]); ifCopy([], [Guest()])
`,
    },
    rows: [
      ...['guardCopy', 'ifCopy'].map((source) => ({
        language: 'swift',
        source,
        member: 'marker',
        targets: ['Function:main.swift:Guest.marker#0'],
        drops: [],
      })),
      ...['paramCopy', 'paramCopyTop'].map((source) => ({
        language: 'swift',
        source,
        member: 'marker',
        targets: ['Function:main.swift:User.marker#0'],
        drops: [],
      })),
    ],
  },
  {
    language: SupportedLanguages.Swift,
    // Swift 6.4.3 prints user.marker three times: an extension of the standard
    // `Swift.Array` does not change what a written `[User]` parameter subscripts to.
    files: {
      'main.swift': `struct User { func marker() { print("user.marker") } }
struct Guest { func marker() { print("guest.marker") } }
extension Swift.Array { subscript(i: UInt8) -> Guest { Guest() } }
func sugar(_ xs: [User]) { xs[0].marker() }
func generic(_ xs: Array<User>) { xs[0].marker() }
func qualified(_ xs: Swift.Array<User>) { xs[0].marker() }
sugar([User()]); generic([User()]); qualified([User()])
`,
    },
    rows: ['sugar', 'generic', 'qualified'].map((source) => ({
      language: 'swift',
      source,
      member: 'marker',
      targets: ['Function:main.swift:User.marker#0'],
      drops: [],
    })),
  },
  {
    language: SupportedLanguages.Swift,
    // Swift 6.4.3 prints guest.marker. The capture's type reaches `xs` only through the
    // labeled parameter `other zs`, found by its local name `zs`.
    files: {
      'main.swift': `struct User { func marker() { print("user.marker") } }
struct Guest { func marker() { print("guest.marker") } }
func labeled(source xs: [User], other zs: [Guest]) {
    let g = { [xs = zs.first!] in xs.marker() }
    g()
}
labeled(source: [User()], other: [Guest()])
`,
    },
    rows: [
      {
        language: 'swift',
        source: 'labeled',
        member: 'marker',
        targets: ['Function:main.swift:Guest.marker#0'],
        drops: [],
      },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    // Swift 6.4.3 selects Address.marker five times. The inferred closure
    // parameter and the annotated lambda both carry that type. The other
    // shadows must also prevent any fallback to the [Guest]? parameter.
    files: {
      'main.swift': `struct User { func marker() { print("user.marker") } }
struct Guest { func marker() { print("guest.marker") } }
struct Address { func marker() { print("address.marker") } }
enum E: Error { case w([Address]?) }
func forShadow(_ xs: [User], _ other: [Guest]?, _ rows: [[Address]?]) {
    for other in rows { if let xs = other { xs[0].marker() } }
}
func caseShadow(_ xs: [User], _ other: [Guest]?, _ rows: [[Address]??]) {
    switch rows[0] { case .some(let other): if let xs = other { xs[0].marker() }; case .none: break }
}
func catchShadow(_ xs: [User], _ other: [Guest]?) {
    do { throw E.w([Address()]) } catch E.w(let other) { if let xs = other { xs[0].marker() } } catch {}
}
func closureShadow(_ xs: [User], _ other: [Guest]?, _ rows: [[Address]?]) {
    rows.forEach { other in if let xs = other { xs[0].marker() } }
}
func lambdaParam(_ xs: [User], _ other: [Guest]?) {
    let f = { (other: [Address]?) in if let xs = other { xs[0].marker() } }
    f([Address()])
}
forShadow([], [Guest()], [[Address()]]); caseShadow([], [Guest()], [[Address()]]); catchShadow([], [Guest()])
closureShadow([], [Guest()], [[Address()]]); lambdaParam([], [Guest()])
`,
    },
    rows: [
      ...[
        ['caseShadow', 9],
        ['catchShadow', 12],
      ].map(([source, line]) => ({
        language: 'swift',
        source: String(source),
        member: 'marker',
        targets: [],
        drops: [`main.swift:${line}`],
      })),
      ...['forShadow', 'closureShadow', 'lambdaParam'].map((source) => ({
        language: 'swift',
        source,
        member: 'marker',
        targets: ['Function:main.swift:Address.marker#0'],
        drops: [],
      })),
    ],
  },
  {
    language: SupportedLanguages.Swift,
    files: {
      'main.swift': `struct Original { func marker() -> String { "Original" } }
struct Guest { func marker() -> String { "Guest" } }
struct Trap { func marker() -> String { "Trap" } }
struct \`Any\` { subscript(_ i: Int) -> Trap { Trap() } }
func use(_ xs: Array<Original>, _ gs: [Guest]) -> String {
  let xs = gs
  return xs[0].marker()
}
print(use([Original()],[Guest()]))
`,
    },
    rows: [markerRow('use', ['Guest'])],
  },
  {
    language: SupportedLanguages.Swift,
    files: {
      'main.swift': `struct Guest { func marker() -> String { "Guest" } }
struct Original { func marker() -> String { "Original" } }
struct Table { subscript(_ i: Int) -> Original { Original() } }
func use(_ xs: Table, _ other: [Guest]) -> [String] {
    func aliased() -> String {
        let xs = other
        func nested() -> String { xs[0].marker() }
        return nested()
    }
    func captured() -> String {
        let visit = { [xs = other] in xs[0].marker() }
        return visit()
    }
    func sibling() -> String { xs[0].marker() }
    return [aliased(), captured(), sibling()]
}
print(use(Table(), [Guest()]).joined(separator: ","))
`,
    },
    rows: [
      {
        language: 'swift',
        source: 'nested',
        member: 'marker',
        targets: ['Function:main.swift:Guest.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'captured',
        member: 'marker',
        targets: ['Function:main.swift:Guest.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'sibling',
        member: 'marker',
        targets: ['Function:main.swift:Original.marker#0'],
        drops: [],
      },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    files: {
      'main.swift': `extension Array { private func marker() -> String { "private" } }
extension Swift.Array { func sibling(_ xs: [Int]) -> String { xs.marker() } }
func outside(_ xs: [Int]) -> String { xs.marker() }
private extension Array { func defaultMarker() -> String { "file" } }
func fileUse(_ xs: [Int]) -> String { xs.defaultMarker() }
`,
    },
    rows: [
      {
        language: 'swift',
        source: 'sibling',
        member: 'marker',
        targets: ['Function:main.swift:Array.marker#0'],
        drops: [],
      },
      { language: 'swift', source: 'outside', member: 'marker', targets: [], drops: [] },
      {
        language: 'swift',
        source: 'fileUse',
        member: 'defaultMarker',
        targets: ['Function:main.swift:Array.defaultMarker#0'],
        drops: [],
      },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    // Swift 6.4.3 prints Array.marker: `#if false` removes the other file's `Array`.
    files: {
      'inactive.swift': `#if false
struct Array {}
#endif
`,
      'main.swift': `struct Item {}
extension Array { func marker() -> String { "Array.marker" } }
func inactive(_ xs: [Item]) -> String { xs.marker() }
print(inactive([Item()]))
`,
    },
    rows: [
      {
        language: 'swift',
        source: 'inactive',
        member: 'marker',
        targets: ['Function:main.swift:Array.marker#0'],
        drops: [],
      },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    // swiftc rejects `xs.marker()` ("value of type '[Item]' has no member 'marker'"): the
    // active `struct Array` in the other file makes `extension Array` extend that struct,
    // so the standard Array has no `marker` and no edge may be linked.
    files: {
      'active.swift': `struct Array<T> {}
`,
      'main.swift': `struct Item {}
extension Array { func marker() -> String { "Array.marker" } }
func activeSibling(_ xs: [Item]) -> String { xs.marker() }
`,
    },
    rows: [
      { language: 'swift', source: 'activeSibling', member: 'marker', targets: [], drops: [] },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    // Swift 6.4.3 prints Array.marker: `App` does not import `Other`, so its
    // `extension Array` extends the standard type.
    files: {
      'Package.swift': `// swift-tools-version: 5.9
import PackageDescription
let package = Package(name: "Sample", targets: [.target(name: "Other"), .executableTarget(name: "App")])
`,
      'Sources/Other/Other.swift': `public struct Array<T> { public init() {} }
`,
      'Sources/App/main.swift': `struct Item {}
extension Array { func marker() -> String { "Array.marker" } }
func unrelated(_ xs: [Item]) -> String { xs.marker() }
print(unrelated([Item()]))
`,
    },
    rows: [
      {
        language: 'swift',
        source: 'unrelated',
        member: 'marker',
        targets: ['Function:Sources/App/main.swift:Array.marker#0'],
        drops: [],
      },
    ],
  },
  {
    language: SupportedLanguages.Swift,
    files: {
      'main.swift': fs.readFileSync(
        new URL(
          '../../../../../test/fixtures/lang-resolution/swift-lexical-array/main.swift',
          import.meta.url,
        ),
        'utf8',
      ),
    },
    rows: [
      { language: 'swift', source: 'partial', member: 'append', targets: [], drops: [] },
      {
        language: 'swift',
        source: 'picked',
        member: 'marker',
        targets: ['Function:main.swift:Guest.marker#0'],
        drops: [],
      },
      {
        language: 'swift',
        source: 'typedCapture',
        member: 'marker',
        targets: ['Function:main.swift:Guest.marker#0', 'Function:main.swift:Item.marker#0'],
        drops: [],
      },
      ...['conditional', 'guarding', 'looping', 'choosing'].map((source) => ({
        language: 'swift',
        source,
        member: 'ready',
        targets: Array<string>(source === 'guarding' ? 2 : 1).fill(
          'Function:main.swift:Item.ready#0',
        ),
        drops: [],
      })),
    ],
  },
  {
    language: SupportedLanguages.Swift,
    files: { 'main.swift': SHADOWED_SOURCES },
    rows: [
      // The variable takes the type of the collection, optional or pattern it is
      // matched against, read from a parameter or an annotated local.
      ...[
        'forOther',
        'forLiteral',
        'forTuple',
        'forCase',
        'forLocal',
        'forShadowedSource',
        'forUntypedLocal',
        'whileLet',
        'ifGenericOptional',
        'ifQualifiedOptional',
        'nestedOptional',
        'nestedLoop',
        'ifLetOther',
        'ifLetCall',
        'genericArray',
        'genericOptional',
        'guardLetOther',
        'ifCase',
        'switchOther',
        'switchCast',
        'catchPayload',
        'closureOther',
        'tupleLetOther',
        'enumSameName',
        'enumNested',
        'enumExtension',
        'enumFirst',
        'enumIndirect',
        'enumSeveral',
        'parenArray',
        'tupleDecl',
      ].map((source) => shadowedSourceRow(source, [GUEST_MARKER])),
      // The expression is the parameter itself, so the element type is right.
      // A local is not in scope in its own initializer or before its declaration.
      ...['initSeesParameter', 'beforeDeclaration', 'ifLetBodyAndAfter'].map((source) =>
        shadowedSourceRow(source, [GUEST_MARKER, ITEM_MARKER]),
      ),
      shadowedSourceRow('varShadow', [GUEST_MARKER]),
      ...['forSame', 'ifLetSame', 'closureSame', 'enumSecond'].map((source) =>
        shadowedSourceRow(source, [ITEM_MARKER]),
      ),
      // swiftc binds `Guest` here too (`Item` for `clauses`, `clausesGuard`). The
      // type is not readable, so the name is unknown in the region: no edge, and
      // never the type of the parameter that is shadowed.
      ...[
        'forMember',
        'forCall',
        'nestedUnknown',
        'closureReduce',
        'tupleLetCall',
        'clauses',
        'clausesGuard',
        // `Wrapper.inside` reads a nested `Inner` that a top-level `Inner` also names:
        // swiftc runs `Address.marker`; two enums of that name leave the payload unknown.
        'inside',
        'opaqueType',
        'existentialType',
      ].map((source) => shadowedSourceRow(source, [])),
      // The remaining shapes lack a supported projection to the member owner.
      ...['dictSugar', 'tupleType', 'functionType', 'genericDictionary'].map((source) =>
        shadowedSourceRow(source, [], [shadowedSourceLine(source)]),
      ),
    ],
  },
  swiftArrayFixture('nested-patterns.swift', [
    markerRow('guardFailure', ['Guest', 'Item']),
    markerRow('genericSource', ['Guest']),
    markerRow('nestedFactory', ['Guest']),
  ]),
  swiftArrayFixture('collections.swift', [
    ...[
      'genericOptional',
      'qualifiedOptional',
      'readElement',
      'variadicLoop',
      'optionalAfterGuard',
      'groupedUnwrap',
    ].map((source) => markerRow(source, ['Item'])),
    markerRow('conditionalUnwrap', ['Item', 'Item']),
    markerRow('localPick', ['Guest']),
    markerRow('captureAlias', ['Guest']),
  ]),
  swiftArrayFixture('conditional.swift', [markerRow('throughStandard', ['Item'])]),
  swiftArrayFixture('custom-sequence.swift', [markerRow('alternate', [])]),
  {
    language: SupportedLanguages.Swift,
    files: {
      'Overloads.swift': `public struct Guest { public func marker() {} }
public extension Array {
    private subscript(_ i: Int) -> Guest { Guest() }
    subscript(_ i: Int, by step: Int) -> Guest { Guest() }
}`,
      'main.swift': `struct Item { func marker() {} }
func single(_ xs: Array<Item>) { xs[0].marker() }`,
    },
    rows: [markerRow('single', ['Item'])],
  },
  {
    language: SupportedLanguages.Swift,
    files: {
      'main.swift': `struct Item { func marker() {} }
struct Guest { func marker() {} }
extension Array { private subscript(_ i: Int) -> Guest { Guest() } }
func outside(_ xs: Array<Item>) { xs[0].marker() }`,
    },
    rows: [markerRow('outside', ['Item'])],
  },
  swiftArrayFixture(
    'repeated-index.swift',
    [
      'twice',
      'chained',
      'regrouped',
      'wrapped',
      'variadicElement',
      'forceElement',
      'chainElement',
      'mixedElement',
      'wrappedElement',
      'groupedElement',
      'maybeElement',
    ].map((name) => markerRow(name, ['Item'])),
  ),
  swiftArrayFixture('custom-optional.swift', [markerRow('customOptional', [], ['main.swift:3'])]),
  swiftArrayFixture('invalid-optionals.swift', [
    markerRow('missingSugar', [], ['main.swift:2']),
    markerRow('missingSugarElement', [], ['main.swift:3']),
    markerRow('missingWrapped', [], ['main.swift:4']),
    markerRow('shadowStillOptional', [], ['main.swift:9']),
    markerRow('nestedContainer', [], ['main.swift:12']),
    markerRow('oneUnwrap', [], ['main.swift:13']),
    markerRow('nestedElement', [], ['main.swift:14']),
  ]),
  swiftArrayFixture('immutable-variadic.swift', [
    {
      language: 'swift',
      source: 'immutableVariadic',
      member: 'append',
      targets: [],
      drops: ['main.swift:3'],
    },
  ]),
  swiftArrayFixture('capture-values.swift', [
    ...[
      'constructorCapture',
      'tupleCapture',
      'literalCapture',
      'factoryCapture',
      'nonoptionalReplacement',
    ].map((source) => markerRow(source, ['Guest'])),
    markerRow('originalTupleCapture', ['Item']),
  ]),
  swiftArrayFixture('capture-optionals.swift', [
    markerRow('optionalCapture', [], ['main.swift:4']),
    markerRow('optionalLocal', [], ['main.swift:11']),
  ]),
  swiftArrayFixture('local-type-boundaries.swift', [
    markerRow('localTypes', ['Item']),
    markerRow('closureScopes', ['Guest', 'Item']),
    markerRow('mapAndOuter', ['Item']),
    {
      language: 'swift',
      source: 'mapAndOuter',
      member: 'innerMarker',
      targets: ['Function:main.swift:Item.innerMarker#0'],
      drops: [],
    },
  ]),
  swiftArrayFixture('extension-requirement.swift', [
    {
      language: 'swift',
      source: 'constraintMismatch',
      member: 'restricted',
      targets: [],
      drops: [],
    },
  ]),
  swiftArrayFixture('extension-receiver-optional.swift', [
    markerRow('optionalReceiver', []),
    markerRow('validReceiver', ['Array']),
  ]),
];

const { it } = matrixApi;
registerReceiverChains(
  { ...matrixApi, register: ({ title, run }) => it(title, run) },
  CASES,
  isLanguageAvailable,
);
