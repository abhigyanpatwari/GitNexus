/**
 * Receiver chains over callee and receiver spellings the chain walk used to
 * misread (#3498 shape arm).
 *
 * `extractMixedChain` turns the receiver of `x.save()` into a chain of steps the
 * resolver folds into a type. Each row below is a spelling where the walk read
 * the wrong name, stopped early, or never started, so the call either lost its
 * edge or vanished without a recorded drop:
 *
 * - explicit type arguments inside the callee (`svc.GetTyped<User>()`,
 *   `svc.get_typed::<User>()`, `svc->getTyped<User>()`);
 * - wrappers that denote exactly their operand: C# `svc!` and Swift's
 *   one-element tuple, which is how Swift parses `(x)`;
 * - C# null-conditional access (`svc?.GetUser()`, `user?.Address`,
 *   `repos?[0]`), which splits the receiver and the member across two nodes;
 * - subscripts spelled as other node types: Ruby's `element_reference`, and
 *   Swift's call with a bracketed argument list.
 *
 * A row lists every CALLS target of `member` from `source`, and every
 * `receiver-unresolved` call drop recorded for `member` in that method. A row
 * with no target and one drop is a KNOWN GAP: the chain is now built and
 * visible, but folding it needs something this change does not add (noted on
 * the row).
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
  readonly language: string;
  /** Name of the function or method holding the chained call. */
  readonly source: string;
  /** Member called at the end of the chain. */
  readonly member: string;
  /** Every CALLS target id of `member` from `source`, sorted. */
  readonly targets: readonly string[];
  /** Every `receiver-unresolved` call drop for `member` in `source`, as `file:line`. */
  readonly drops: readonly string[];
}

interface LanguageCase {
  readonly language: SupportedLanguages;
  readonly files: Readonly<Record<string, string>>;
  readonly rows: readonly Row[];
}

const CSHARP_MODELS = `using System.Threading.Tasks;

public class Address {
    public void Save() {}
}

public class User {
    public Address Address;
    public void Save() {}
}

public class Service {
    public User GetUser() { return new User(); }
    public async Task<User> GetUserAsync() { return new User(); }
    public User GetTyped<T>() { return new User(); }
}
`;

const RUST_MODELS = `pub struct Address;

impl Address {
    pub fn save(&self) {}
}

pub struct User {
    pub address: Address,
}

impl User {
    pub fn save(&self) {}
}

pub struct Service;

impl Service {
    pub fn get_typed<T>(&self) -> User {
        User { address: Address }
    }
}
`;

const CPP_MODELS = `#pragma once

class Address {
public:
    void save();
};

class User {
public:
    Address addr;
    void save();
};

class Service {
public:
    User* getUser();
    template <typename T>
    T* getTyped();
};
`;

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

const RUBY_MODELS = `class Address
  def save; end
end

class User
  attr_reader :address
  def initialize
    @address = Address.new
  end
  def save; end
end
`;

/**
 * Fixture whose functions each shadow a `[Item]` parameter named `items`. swiftc
 * 6.4 runs `Guest.marker` in every function except `forSame`, `ifLetSame`,
 * `closureSame` (they use the parameter itself) and `clauses`, `clausesGuard`
 * (an earlier clause rebinds `groups`), which run `Item.marker`.
 */
const SHADOWED_SOURCES = fs.readFileSync(
  new URL('../../fixtures/lang-resolution/swift-shadowed-sources/main.swift', import.meta.url),
  'utf8',
);
const GUEST_MARKER = 'Function:main.swift:Guest.marker#0';
const ITEM_MARKER = 'Function:main.swift:Item.marker#0';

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
    language: SupportedLanguages.CSharp,
    files: {
      'Models.cs': CSHARP_MODELS,
      'Main.cs': `public class Caller {
    void ExplicitTypeArgs(Service svc) {
        svc.GetTyped<User>().Save();
    }
    void ExplicitTypeArgsThenField(Service svc) {
        svc.GetTyped<User>().Address.Save();
    }
    void NonNullAssert(Service svc) {
        svc!.GetUser().Save();
    }
    void OptionalChain(Service svc) {
        svc?.GetUser().Save();
    }
    void OptionalTypeArgs(Service svc) {
        svc?.GetTyped<User>().Save();
    }
    void OptionalField(User user) {
        user?.Address.Save();
    }
    void OptionalElement(User[] repos) {
        repos?[0].Save();
    }
    void IndexElement(User[] repos) {
        repos[0].Save();
    }
}
`,
    },
    rows: [
      {
        language: 'csharp',
        source: 'ExplicitTypeArgs',
        member: 'Save',
        targets: ['Method:Models.cs:User.Save#0'],
        drops: [],
      },
      {
        language: 'csharp',
        source: 'ExplicitTypeArgsThenField',
        member: 'Save',
        targets: ['Method:Models.cs:Address.Save#0'],
        drops: [],
      },
      {
        language: 'csharp',
        source: 'NonNullAssert',
        member: 'Save',
        targets: ['Method:Models.cs:User.Save#0'],
        drops: [],
      },
      {
        language: 'csharp',
        source: 'OptionalChain',
        member: 'Save',
        targets: ['Method:Models.cs:User.Save#0'],
        drops: [],
      },
      {
        language: 'csharp',
        source: 'OptionalTypeArgs',
        member: 'Save',
        targets: ['Method:Models.cs:User.Save#0'],
        drops: [],
      },
      {
        // Resolved before this change too, through the receiver-text cascade.
        // Pinned so the structural walk cannot regress it.
        language: 'csharp',
        source: 'OptionalField',
        member: 'Save',
        targets: ['Method:Models.cs:Address.Save#0'],
        drops: [],
      },
      {
        // An array-typed parameter (`User[] repos`) binds `User[]`, and the
        // index step peels it to the element type `User` (#4098).
        language: 'csharp',
        source: 'OptionalElement',
        member: 'Save',
        targets: ['Method:Models.cs:User.Save#0'],
        drops: [],
      },
      {
        language: 'csharp',
        source: 'IndexElement',
        member: 'Save',
        targets: ['Method:Models.cs:User.Save#0'],
        drops: [],
      },
    ],
  },
  {
    language: SupportedLanguages.Rust,
    files: {
      'models.rs': RUST_MODELS,
      'main.rs': `mod models;
use models::{Address, Service, User};

fn explicit_type_args(svc: &Service) {
    svc.get_typed::<User>().save();
}

fn explicit_type_args_then_field(svc: &Service) {
    svc.get_typed::<User>().address.save();
}
`,
    },
    rows: [
      {
        language: 'rust',
        source: 'explicit_type_args',
        member: 'save',
        targets: ['Function:models.rs:User.save#0'],
        drops: [],
      },
      {
        language: 'rust',
        source: 'explicit_type_args_then_field',
        member: 'save',
        targets: ['Function:models.rs:Address.save#0'],
        drops: [],
      },
    ],
  },
  {
    language: SupportedLanguages.CPlusPlus,
    files: {
      'models.h': CPP_MODELS,
      'main.cpp': `#include "models.h"

void explicitTypeArgs(Service* svc) {
    svc->getTyped<User>()->save();
}
`,
    },
    rows: [
      {
        // KNOWN GAP. The chain step is now `getTyped`, not `getTyped<User>`, but
        // `template <typename T> T* getTyped()` has no return type until the
        // call's type arguments are substituted for `T`.
        language: 'cpp',
        source: 'explicitTypeArgs',
        member: 'save',
        targets: [],
        drops: ['main.cpp:4'],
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
        // `repos[0]` builds `2|repos|i`; `swiftElementType` reads `User` out of `[User]`.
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
        // KNOWN GAP. Parameter capture keeps `Array<User>` only as `Array`, so
        // there is no element for `elementTypeOf` to read.
        language: 'swift',
        source: 'genericIndexElement',
        member: 'save',
        targets: [],
        drops: ['main.swift:18'],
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
        targets: [],
        drops: ['main.swift:23'],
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
        targets: [],
        drops: ['main.swift:17'],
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
      'main.swift': fs.readFileSync(
        new URL('../../fixtures/lang-resolution/swift-lexical-array/main.swift', import.meta.url),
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
        'forTuple',
        'forCase',
        'forLocal',
        'forShadowedSource',
        'forUntypedLocal',
        'ifGenericOptional',
        'ifQualifiedOptional',
        'nestedOptional',
        'nestedLoop',
        'ifLetOther',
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
        'forLiteral',
        'whileLet',
        'ifLetCall',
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
        'genericOptional',
      ].map((source) => shadowedSourceRow(source, [])),
      // Annotation shapes the scope query does not type, and the generic spellings
      // it types as the outer name (`Array`, `Dictionary`).
      ...['dictSugar', 'tupleType', 'functionType', 'genericArray', 'genericDictionary'].map(
        (source) => shadowedSourceRow(source, [], [shadowedSourceLine(source)]),
      ),
    ],
  },
  {
    language: SupportedLanguages.Ruby,
    files: {
      'models.rb': RUBY_MODELS,
      'main.rb': `require_relative 'models'

def index_element(repos)
  repos[0].save
end
`,
    },
    rows: [
      {
        // KNOWN GAP. `repos` is untyped, so there is nothing to fold; the
        // `2|repos|i` chain makes the miss visible instead of silent.
        language: 'ruby',
        source: 'index_element',
        member: 'save',
        targets: [],
        drops: ['main.rb:4'],
      },
    ],
  },
];

/** Every function or method named `name`, with its 1-based line span. */
function definitionsNamed(
  result: PipelineResult,
  name: string,
): Array<{ filePath: string; firstLine: number; lastLine: number }> {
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
  return found;
}

describe.each(CASES)('receiver chain spellings ($language)', ({ language, files, rows }) => {
  // Swift is a vendored optional grammar; a host without its prebuild skips it.
  describe.skipIf(!isLanguageAvailable(language))('with the grammar loaded', () => {
    let root: string;
    let result: PipelineResult;

    beforeAll(async () => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), `gitnexus-chain-spellings-${language}-`));
      writeFixtureRepo(root, files);
      result = await runPipelineFromRepo(root, () => {});
    }, 180000);

    afterAll(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });

    it.each(rows)(
      '$language: $member called from $source reaches $targets with drops $drops',
      ({ source, member, targets, drops }) => {
        const reached = getRelationships(result, 'CALLS')
          .filter((edge) => edge.source === source && edge.target === member)
          .map((edge) => edge.rel.targetId)
          .sort();
        expect(reached).toEqual(targets);

        const definitions = definitionsNamed(result, source);
        expect(definitions).toHaveLength(1);
        const [definition] = definitions;
        const dropped = getResolutionOutcomes(result)
          .filter((outcome) => outcome.kind === 'suppressed')
          .filter(
            (outcome) =>
              outcome.reason === 'receiver-unresolved' &&
              outcome.siteKind === 'call' &&
              outcome.name === member &&
              outcome.filePath === definition.filePath &&
              outcome.range.startLine >= definition.firstLine &&
              outcome.range.startLine <= definition.lastLine,
          )
          .map((outcome) => `${outcome.filePath}:${outcome.range.startLine}`)
          .sort();
        expect(dropped).toEqual(drops);
      },
    );
  });
});
