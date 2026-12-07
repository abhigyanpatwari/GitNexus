/**
 * Swift: a local or loop variable that reuses a parameter's name (#4483).
 *
 * Swift gives a function one scope, so `let l = User()` lands in the same
 * scope as the parameter `_ l: Address`, and the parameter's type used to win
 * every reference. A redeclaration owns the name from the end of its own
 * declaration; one inside a nested block (`if`, loop, `do`, `switch` case),
 * an if-let or if-case binding, a `for` loop variable, a `switch` / `catch`
 * pattern or a closure parameter owns it only to the end of that block, after
 * which the parameter's type is back. A guard-let owns it to the end of the
 * block that holds the guard. A binding whose type is not known still hides
 * the parameter.
 *
 * `Address` and `User` declare the same method names, so a row that picks the
 * wrong owner swaps a target instead of dropping it. `Repo` iterates `Admin`,
 * so borrowing a shadowed `[User]` parameter (`User.inside`) differs from the
 * element type (`Admin.inside`) and from declining (no edge).
 *
 * A `gap` row records what the resolver emits today, with a one-line reason
 * and a comment naming the target it should reach. It is asserted exactly,
 * so a fix turns it red and must update it.
 *
 * NOTE: Swift is an optional dependency; skipped when it is not installed.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getRelationships,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
} from './helpers.js';
import { cleanupTempDirSync } from '../../helpers/test-db.js';
import { optionalGrammarGate } from '../../helpers/optional-grammar.js';
import { SupportedLanguages } from 'gitnexus-shared';

const SOURCE = `
class Address {
  func items() -> [User] { return [] }
  func toUser() -> User { return User() }
  func save() {}
  func before() {}
  func after() {}
  func inside() {}
  func other() {}
  func check() -> Bool { return true }
  func append(_ u: User) {}
}
class User {
  func toUser() -> User { return self }
  func save() {}
  func before() {}
  func after() {}
  func inside() {}
  func other() {}
  func check() -> Bool { return true }
  func append(_ u: User) {}
}
class Admin {
  func save() {}
  func before() {}
  func after() {}
  func inside() {}
  func other() {}
  func check() -> Bool { return true }
  func append(_ u: User) {}
}
func findUser() -> User { return User() }
func findUserFor(_ key: Any) -> User? { return User() }
func findNested(_ key: Any) -> User?? { return User() }
func makeAdmin() -> Admin { return Admin() }

func shAddr(_ l: Address) { let l = User(); l.save() }
func shBefore(_ l: Address) { l.before(); let l = User(); l.after() }
func shLoop(_ l: Address, _ xs: [User]) { l.before(); for l in xs { l.inside() }; l.after() }
func partial(_ l: Address, _ flag: Bool) { l.before(); if flag { let l = User(); l.inside() }; l.after() }
func annotatedInIf(_ l: Address, _ flag: Bool) {
  l.before()
  if flag { let l: User = findUser(); l.inside() }
  l.after()
}
func guardAfterParam(_ l: Address) { l.before(); guard let l = findUserFor(0) else { return }; l.after() }
func guardInBlock(_ l: Address, _ flag: Bool) {
  if flag { guard let l = findUserFor(0) else { return }; l.inside() }
  l.after()
}
func ifLetShadow(_ l: Address) { if let l = findUserFor(0) { l.inside() } else { l.other() }; l.after() }
func emptyThenElse(_ l: Address) { if let l = findUserFor(0) { } else { l.other() }; l.after() }
func emptyThenNoElse(_ l: Address) { if let l = findUserFor(0) { }; l.after() }
func commentThen(_ l: Address) {
  if let l = findUserFor(0) {
    // nothing yet
  }
  l.after()
}
func guardSole(_ l: Address, _ flag: Bool) {
  if flag { guard let l = findUserFor(0) else { l.other(); return } }
}
func annotatedSole(_ l: Address, _ flag: Bool) {
  if flag { let l: User = l.toUser() }
}
func ifLetAnnotated(_ l: Address) { if let l: User = findUserFor(0) { l.inside() }; l.after() }
func guardLetAnnotated(_ l: Address) { l.before(); guard let l: User = findUserFor(0) else { return }; l.after() }
func ifAnnotatedChain(_ a: Address) { if let a: User? = findNested(1), let u = a { u.inside() } }
func guardAnnotatedChain(_ a: Address) { guard let a: User? = findNested(1), let u = a else { return }; u.after() }
func whileLet(_ l: Address) { while let l = findUserFor(0) { l.inside() }; l.after() }
func annotatedLoop(_ l: Address, _ xs: [User]) { for l: User in xs { l.inside() }; l.after() }
func plainLoop(_ users: [User]) { for u in users { u.save() } }
func loopOverLocal(_ users: [User]) { let u = Address(); for u in users { u.inside() }; u.after() }
class Repo: Sequence {
  func inside() {}
  func makeIterator() -> IndexingIterator<[Admin]> { return [Admin]().makeIterator() }
  func next() -> Repo? { return nil }
  func first() -> Admin? { return nil }
  func admin() -> Admin { return Admin() }
  func adminAsync() async throws -> Admin { return Admin() }
  static func shared() -> Admin { return Admin() }
  func nestedUser() -> User?? { return nil }
  func each(_ body: (Admin) -> Void) {}
}
func makeUserAsync() async throws -> User { return User() }
extension Array { func save() {} }
enum Pick { case user(Int) }
enum Wrap: Error { case user(User), pair(User, Admin), none }
func work() throws {}
func ok(_ u: User) -> Bool { return true }
func loopCustom(_ l: Address, _ repo: Repo) { for l in repo { l.inside() } }
func loopTuple(_ l: Address, _ xs: [User]) { for (i, l) in xs.enumerated() { l.inside(); _ = i } }
func loopLocal(_ l: Address) { let arr = [User()]; for l in arr { l.inside() }; l.after() }
func ifLetMember(_ l: Address, _ repo: Repo) { if let l = repo.first() { l.inside() } }
func whileLetMember(_ xs: [User], _ r: Repo) { while let xs = r.next() { xs.inside() } }
func memberLocal(_ l: Address, _ repo: Repo) { let l = repo.admin(); l.inside() }
func memberInOuter(_ l: Address, _ repo: Repo, _ flag: Bool) {
  let l = User()
  if flag { let l = repo.admin(); l.inside() }
  l.after()
}
func memberOverLocal(_ repo: Repo, _ flag: Bool) {
  let l = User()
  if flag { let l = repo.admin(); l.inside() }
  l.after()
}
func tryAwaitLocal(_ l: Address, _ flag: Bool) async throws {
  if flag { let l = try await makeUserAsync(); l.inside() }
  l.after()
}
func tryAwaitInOuter(_ l: Address, _ flag: Bool) async throws {
  let l = makeAdmin()
  if flag { let l = try await makeUserAsync(); l.inside() }
  l.after()
}
func memberTryAwaitInOuter(_ l: Address, _ repo: Repo, _ flag: Bool) async throws {
  let l = User()
  if flag { let l = try await repo.adminAsync(); l.inside() }
  l.after()
}
func staticInOuter(_ l: Address, _ flag: Bool) {
  let l = User()
  if flag { let l = Repo.shared(); l.inside() }
  l.after()
}
func staticLocal(_ l: Address, _ flag: Bool) {
  if flag { let l = Repo.shared(); l.inside() }
  l.after()
}
func capShadow(_ admins: [Admin]) { let g = { [xs = admins] in let admins = Repo(); for u in xs { u.inside() }; _ = admins }; g() }
func customSequence(_ repo: Repo) { for u in repo { u.inside() } }
func ifLetCondition(_ l: Address) { if let l = findUserFor(l.before()) { l.inside() } }
func loopThenIfLet(_ users: [User], _ maybe: Address?) {
  for u in users { u.inside() }
  if let u = maybe { u.save() }
}
func clauseChain(_ a: Address) { if let a = findNested(1), let u = a { u.inside() } }
func guardChain(_ a: Address) { guard let a = findNested(1), let u = a else { return }; u.after() }
func guardElse(_ l: Address) { guard let l = findUserFor(0) else { l.other(); return }; l.after() }
func closureParam(_ xs: [User]) { let g = { (xs: Repo) in for u in xs { u.inside() } }; g(Repo()) }
func captureRebind(_ xs: [User], _ admins: [Admin]) { let g = { [xs = admins] in for u in xs { u.inside() } }; g() }
func closureOuter(_ xs: [User]) { let g = { for u in xs { u.save() } }; g() }
func selfCapture(_ xs: [User]) { let g = { [xs = xs] in for u in xs { u.save() } }; g() }
func shorthandCapture(_ xs: [User]) { let g = { [xs] in for u in xs { u.save() } }; g() }
func nestedSelfCapture(_ xs: [User]) {
  let g = { [xs = xs] in let h = { [xs = xs] in for u in xs { u.save() } }; h() }
  g()
}
func swapCapture(_ xs: [User], _ admins: [Admin]) {
  let g = { [xs = admins, admins = xs] in for u in xs { u.inside() }; _ = admins }
  g()
}
func recaptureInner(_ xs: [User], _ admins: [Admin]) {
  let g = { [ys = xs] in let h = { [xs = admins] in for u in ys { u.save() }; _ = xs }; h() }
  g()
}
func selfCaptureIfLet(_ m: User?) { let g = { [m = m] in if let u = m { u.save() } }; g() }
func captureOtherIfLet(_ m: Address?, _ other: User?) { let g = { [m = other] in if let u = m { u.save() } }; g() }
func ifChainLocal() { if let user = findNested(0), let alias = user { alias.inside() } }
func guardChainLocal() { guard let user = findNested(0), let alias = user else { return }; alias.after() }
func sameNameOptional(_ user: User?) { if let user = user { user.inside() } }
func sameNameLoop(_ users: [User]) { for users in users { users.save() } }
func ifUntypedChain(_ a: Address?, _ repo: Repo) {
  if let a = repo.nestedUser(), let alias = a { alias.save() }
}
func selfUnwrapChain(_ a: User??) { if let a = a, let u = a { u.inside() } }
func guardSelfUnwrapChain(_ a: User??) { guard let a = a, let u = a else { return }; u.after() }
func localShadowsCollection(_ xs: [User], _ repo: Repo) { let xs: Repo = repo; for u in xs { u.inside() } }
func ifLetShadowsCollection(_ xs: [User], _ repo: Repo?) { if let xs = repo { for u in xs { u.inside() } } }
func guardShadowsOptional(_ maybe: Address?, _ other: User??) { guard let maybe = other else { return }; if let u = maybe { u.save() } }
func ifElseBranch(_ xs: [User], _ r: Repo?) { if let xs = r { xs.inside() } else { for u in xs { u.save() } } }
func guardElseBranch(_ xs: [User], _ r: Repo?) { guard let xs = r else { for u in xs { u.save() }; return }; xs.inside() }
func ifElseAlias(_ maybe: Address?, _ r: User?) { if let maybe = r { maybe.inside() } else { if let a = maybe { a.save() } } }
func guardElseAlias(_ maybe: Address?, _ r: User?) { guard let maybe = r else { if let a = maybe { a.save() }; return }; maybe.after() }
func forCaseEnumName(_ user: [User], _ picks: [Pick]) { for case .user(let n) in picks { for u in user { u.save() }; _ = n } }
func whileLetShadow(_ xs: [User], _ r: Repo) { while let xs = r.next() { for u in xs { u.inside() } } }
func switchCaseShadow(_ xs: [User], _ v: Any) { switch v { case let xs as Repo: for u in xs { u.inside() }; default: break } }
func switchCaseAlias(_ maybe: Address?, _ v: Any) { switch v { case let maybe as User?: if let a = maybe { a.inside() }; default: break } }
func captureThenIfLet(_ xs: [User], _ admins: [Admin], _ r: Repo?) { let g = { [xs = admins] in if let xs = r { for u in xs { u.inside() } } }; g() }
func nestedFunction(_ xs: [User]) { func nestedInner() { for u in xs { u.save() } }; nestedInner() }
func optionalArray(_ users: [User]?) { if let list = users { list.save() } }
func loopOverOwnName(_ l: Address) { for l: User in l.items() { l.inside() } }
func nestedArrayRow(_ grid: [[User]]) { for row in grid { row.save() } }
func nestedArrayShadow(_ row: Address, _ grid: [[User]]) { for row in grid { row.inside() }; row.after() }
func nestedArrayInner(_ grid: [[User]]) { for row in grid { for u in row { u.save() } } }
func nestedDictShadow(_ row: Address, _ grid: [[String: User]]) { for row in grid { row.inside() }; row.after() }
func setLoopShadow(_ u: Address, _ users: Set<User>) { for u in users { u.save() }; u.after() }
func capParamShadow(_ admins: [Admin]) { let g = { [xs = admins] (admins: Repo) in for u in xs { u.inside() }; _ = admins }; g(Repo()) }
func capInnerShadow(_ admins: [Admin]) {
  let g = { [xs = admins] in let h = { (admins: Repo) in for u in xs { u.inside() }; _ = admins }; h(Repo()) }
  g()
}
func nestedShadow(_ l: Address) {
  if let l = findUserFor(0) {
    l.before()
    let l = makeAdmin()
    l.inside()
  }
  l.after()
}
func partialInout(_ l: inout [User], _ flag: Bool) {
  l.append(User())
  if flag { let l = User(); l.save() }
  l.append(User())
}
func inoutLoop(_ l: Address, _ xs: inout [User]) { for l in xs { l.inside() }; l.after() }
func genericArrayLoop(_ l: Address, _ xs: Array<User>) { for l in xs { l.inside() }; l.after() }
func optionalElementLoop(_ xs: [User?]) { for u in xs { u?.inside() } }
func guardCondition(_ flag: Bool) {
  if flag { guard let item = findUserFor(0), item.check() else { return }; item.inside() }
}
func guardConditionShadow(_ item: Address, _ flag: Bool) {
  if flag { guard let item = findUserFor(0), item.check() else { item.other(); return }; item.inside() }
  item.after()
}
func guardConditionTop(_ item: Address) {
  item.before()
  guard let item = findUserFor(0), item.check() else { item.other(); return }
  item.after()
}
func partialDo(_ l: inout [User]) {
  l.append(User())
  do { let l = User(); l.save() }
  l.append(User())
}
func partialLoop(_ l: inout [User], _ xs: [User]) { for l in xs { l.save() }; l.append(User()) }
func appendNoShadow(_ l: inout [User]) { l.append(User()) }
func caseSome(_ l: Address, _ o: User?) {
  switch o {
  case .some(let l): l.inside()
  case .none: break
  }
  l.after()
}
func caseCast(_ l: Address, _ v: Any) {
  switch v {
  case let l as User: l.inside()
  default: break
  }
  l.after()
}
func caseOptional(_ l: Address, _ o: User?) {
  switch o {
  case let l?: l.inside()
  case nil: break
  }
}
func casePayload(_ l: Address, _ w: Wrap) {
  switch w {
  case .user(let l): l.inside()
  case .pair(let u, let l): l.other(); u.save()
  case .none: break
  }
}
func caseMember(_ l: Address, _ r: Repo) {
  switch r.first() {
  case .some(let l): l.inside()
  case .none: break
  }
}
func ifCaseSome(_ l: Address, _ o: User?) { if case .some(let l) = o { l.inside() }; l.after() }
func ifCaseCall(_ item: Address) { if case let item? = findUserFor(0), item.check() { item.inside() }; item.after() }
func ifCaseAlias(_ b: Address) { if let a = findUserFor(0), case let b = a { b.inside() }; b.after() }
func guardCaseCall(_ item: Address, _ flag: Bool) {
  if flag { guard case let item? = findUserFor(0), item.check() else { item.other(); return }; item.inside() }
  item.after()
}
func guardShorthand(_ item: User?) { guard let item, ok(item) else { return }; item.inside() }
func ifShorthand(_ item: User?) { if let item, ok(item) { item.inside() } }
func ifShorthandLast(_ item: User?) { if let item { item.inside() } }
func guardShorthandLast(_ item: User?) { guard let item else { return }; item.inside() }
func ifShorthandArray(_ users: [User]?) { if let users { users.save() } }
func guardShorthandArray(_ users: [User]?) { guard let users else { return }; users.save() }
func commaShorthandArray(_ users: [User]?) { if let users, ok(User()) { users.save() } }
func ifShorthandSet(_ users: Set<User>?) { if let users { users.save() } }
func ifShorthandGenericArray(_ users: Array<User>?) { if let users { users.save() } }
func ifShorthandArrayLoop(_ users: [User]?) { if let users { for u in users { u.save() } } }
func guardShorthandArrayLoop(_ users: [User]?) { guard let users else { return }; for u in users { u.save() } }
func ifExplicitArrayLoop(_ users: [User]?) { if let users = users { for u in users { u.save() } } }
class Box<T> { func open() {} }
func ifShorthandBox(_ b: Box<User>?) { if let b { b.open() } }
func guardShorthandBox(_ b: Box<User>?) { guard let b else { return }; b.open() }
func commaShorthandBox(_ b: Box<User>?) { if let b, ok(User()) { b.open() } }
func shorthandLocal(_ u: Address) { let u: User? = User(); if let u { u.save() } }
func tupleLet(_ l: Address, _ t: (User, Int)) { l.before(); let (l, _) = t; l.inside() }
func tupleInBlock(_ l: Address, _ t: (Admin, User), _ flag: Bool) { if flag { let (_, l) = t; l.inside() }; l.after() }
func tupleLoop(_ l: Address, _ ts: [(User, Int)]) { for (l, _) in ts { l.inside() }; l.after() }
func forCaseOptional(_ l: Address, _ xs: [User?]) { for case let l? in xs { l.inside() }; l.after() }
func dictLoop(_ u: Address, _ m: [String: User]) { for (k, u) in m { u.inside(); _ = k }; u.after() }
func dictEntryLoop(_ u: Address, _ m: [String: User]) { for entry in m { let (_, u) = entry; u.inside(); entry.save() }; u.after() }
func tupleEntryLoop(_ u: Address, _ ts: [(Int, User)]) { for entry in ts { let (_, u) = entry; u.inside() }; u.after() }
func catchPayload(_ l: Address) {
  do { try work() } catch Wrap.user(let l) { l.inside() } catch {}
  l.after()
}
func closureTyped(_ l: Address) { let g = { (l: User) in l.inside() }; g(User()); l.after() }
func closureElement(_ l: Address, _ xs: [User]) { xs.forEach { l in l.inside() }; l.after() }
func closureUnknown(_ l: Address, _ r: Repo) { r.each { l in l.inside() }; l.after() }
func captureCall(_ l: Address, _ u: User) { let g = { [l = u] in l.inside() }; g(); l.after() }
`;

interface Row {
  readonly name: string;
  readonly caller: string;
  /** Every distinct method target on the fixture's classes, sorted. */
  readonly targets: readonly string[];
  /** Why a known-gap row does not reach its target yet. */
  readonly gap?: string;
}

const ROWS: readonly Row[] = [
  { name: 'a local after the parameter owns the name', caller: 'shAddr', targets: ['User.save'] },
  {
    name: 'a call before the local keeps the parameter type',
    caller: 'shBefore',
    targets: ['Address.before', 'User.after'],
  },
  {
    name: 'a loop variable owns the name for the loop only',
    caller: 'shLoop',
    targets: ['Address.after', 'Address.before', 'User.inside'],
  },
  {
    name: 'a local inside an if does not leak past the block',
    caller: 'partial',
    targets: ['Address.after', 'Address.before', 'User.inside'],
  },
  {
    name: 'an annotated local inside an if does not leak past the block',
    caller: 'annotatedInIf',
    targets: ['Address.after', 'Address.before', 'User.inside'],
  },
  {
    name: 'a guard-let owns the name after the guard',
    caller: 'guardAfterParam',
    targets: ['Address.before', 'User.after'],
  },
  {
    name: 'a guard-let in a nested block owns the name to the end of that block',
    caller: 'guardInBlock',
    targets: ['Address.after', 'User.inside'],
  },
  {
    name: 'an if-let owns the name in its body, not its else branch or after',
    caller: 'ifLetShadow',
    targets: ['Address.after', 'Address.other', 'User.inside'],
  },
  {
    name: 'an if-let with an empty body does not own the name in its else branch or after',
    caller: 'emptyThenElse',
    targets: ['Address.after', 'Address.other'],
  },
  {
    name: 'an if-let with an empty body and no else does not own the name after',
    caller: 'emptyThenNoElse',
    targets: ['Address.after'],
  },
  {
    name: 'an if-let whose body holds only a comment does not own the name after',
    caller: 'commentThen',
    targets: ['Address.after'],
  },
  {
    // The guard is the block's only statement; its else branch still reads
    // the parameter.
    name: 'a guard-let alone in a block does not own the name in its else branch',
    caller: 'guardSole',
    targets: ['Address.other'],
  },
  {
    name: 'an annotated local alone in a block reads the parameter in its initializer',
    caller: 'annotatedSole',
    targets: ['Address.toUser'],
  },
  {
    name: 'an annotated if-let owns the name in its body only',
    caller: 'ifLetAnnotated',
    targets: ['Address.after', 'User.inside'],
  },
  {
    name: 'an annotated guard-let owns the name after the guard',
    caller: 'guardLetAnnotated',
    targets: ['Address.before', 'User.after'],
  },
  {
    name: 'an if-let alias of an annotated clause takes its type',
    caller: 'ifAnnotatedChain',
    targets: ['User.inside'],
  },
  {
    name: 'a guard-let alias of an annotated clause takes its type',
    caller: 'guardAnnotatedChain',
    targets: ['User.after'],
  },
  {
    name: 'a while-let owns the name in its body only',
    caller: 'whileLet',
    targets: ['Address.after', 'User.inside'],
  },
  {
    name: 'an annotated loop variable owns the name for the loop only',
    caller: 'annotatedLoop',
    targets: ['Address.after', 'User.inside'],
  },
  {
    name: 'a loop variable without shadowing takes the element type',
    caller: 'plainLoop',
    targets: ['User.save'],
  },
  {
    name: 'a loop variable reusing a local name owns it for the loop only',
    caller: 'loopOverLocal',
    targets: ['Address.after', 'User.inside'],
  },
  {
    // Iterating a custom Sequence yields its element, never the container:
    // the loop variable is left untyped rather than typed as `Repo`.
    // Wants Admin.inside.
    name: 'a loop over a non-array iterable is not typed as the container',
    caller: 'customSequence',
    targets: [],
    gap: 'a Sequence element type is not inferred',
  },
  {
    // The loop variable is untyped, never the parameter. Admin.inside would
    // need the Sequence element type.
    name: 'a loop variable over a non-array iterable hides the parameter it shadows',
    caller: 'loopCustom',
    targets: [],
  },
  {
    // `enumerated()` yields `(Int, User)` pairs.
    name: 'a tuple loop variable hides the parameter it shadows',
    caller: 'loopTuple',
    targets: ['User.inside'],
  },
  {
    // The loop variable is untyped. User.inside would need the local's
    // array literal type.
    name: 'a loop variable over a local array hides the parameter it shadows',
    caller: 'loopLocal',
    targets: ['Address.after'],
  },
  {
    // The binding is untyped. Admin.inside would need the member call's result type.
    name: 'an if-let of a member call hides the parameter it shadows',
    caller: 'ifLetMember',
    targets: ['Repo.first'],
  },
  {
    // The binding is untyped. Repo.inside would need the member call's result type.
    name: 'a while-let of a member call hides the array parameter it shadows',
    caller: 'whileLetMember',
    targets: ['Repo.next'],
  },
  {
    name: 'a local initialized by a member call takes over the parameter',
    caller: 'memberLocal',
    targets: ['Admin.inside', 'Repo.admin'],
  },
  {
    // The outer local owns `l` at the nested call; the member call's result
    // must type the nested local, not be dropped.
    name: 'a member-call local inside a block under an outer local takes the call result',
    caller: 'memberInOuter',
    targets: ['Admin.inside', 'Repo.admin', 'User.after'],
  },
  {
    name: 'a member-call local inside a block does not retype the outer local',
    caller: 'memberOverLocal',
    targets: ['Admin.inside', 'Repo.admin', 'User.after'],
  },
  {
    name: 'a try-await local inside a block does not leak past the block',
    caller: 'tryAwaitLocal',
    targets: ['Address.after', 'User.inside'],
  },
  {
    name: 'a try-await local inside a block under an outer local takes the call result',
    caller: 'tryAwaitInOuter',
    targets: ['Admin.after', 'User.inside'],
  },
  {
    name: 'a try-await member-call local under an outer local takes the call result',
    caller: 'memberTryAwaitInOuter',
    targets: ['Admin.inside', 'Repo.adminAsync', 'User.after'],
  },
  {
    name: 'a static-call local inside a block under an outer local takes the call result',
    caller: 'staticInOuter',
    targets: ['Admin.inside', 'Repo.shared', 'User.after'],
  },
  {
    name: 'a static-call local inside a block does not leak past the block',
    caller: 'staticLocal',
    targets: ['Address.after', 'Admin.inside', 'Repo.shared'],
  },
  {
    name: 'an if-let condition still reads the parameter it shadows',
    caller: 'ifLetCondition',
    targets: ['Address.before', 'User.inside'],
  },
  {
    // `u` has only the loop's fact; it must not type the later `if let u`,
    // which unwraps the `Address?` parameter instead.
    name: 'a loop variable with no other fact does not type the name after the loop',
    caller: 'loopThenIfLet',
    targets: ['Address.save', 'User.inside'],
  },
  {
    name: 'an if-let alias reads the name as an earlier clause rebound it',
    caller: 'clauseChain',
    targets: ['User.inside'],
  },
  {
    // A guard binding starts after the guard, so an alias of an earlier
    // clause takes that clause's own type source, never the parameter's.
    name: 'a guard-let alias reads the name as an earlier clause bound it',
    caller: 'guardChain',
    targets: ['User.after'],
  },
  {
    name: 'an if-let alias of an earlier local clause takes its type',
    caller: 'ifChainLocal',
    targets: ['User.inside'],
  },
  {
    name: 'a guard-let alias of an earlier local clause takes its type',
    caller: 'guardChainLocal',
    targets: ['User.after'],
  },
  {
    // The parameter's own fact is already the unwrapped `User`.
    name: 'a same-name if-let reads the optional parameter it unwraps',
    caller: 'sameNameOptional',
    targets: ['User.inside'],
  },
  {
    // The parameter's own fact is already the element type `User`.
    name: 'a same-name loop variable reads the array parameter it iterates',
    caller: 'sameNameLoop',
    targets: ['User.save'],
  },
  {
    // The first clause rebinds `a` to an untyped value; the alias must not
    // fall through to the `Address?` parameter. Wants Repo.nestedUser and
    // User.save.
    name: 'an if-let alias of an untyped earlier clause is not typed as the parameter',
    caller: 'ifUntypedChain',
    targets: ['Repo.nestedUser'],
    gap: 'an if-let of a member call is not typed',
  },
  {
    // `let a = a` unwraps the `User??` parameter to `User?`; `u` aliases it.
    name: 'an if-let alias after a same-name unwrap reads the parameter',
    caller: 'selfUnwrapChain',
    targets: ['User.inside'],
  },
  {
    name: 'a guard-let alias after a same-name unwrap reads the parameter',
    caller: 'guardSelfUnwrapChain',
    targets: ['User.after'],
  },
  {
    // `xs` is the local `Repo`, not the `[User]` parameter: `u` stays untyped.
    // Wants Admin.inside.
    name: 'a loop over a local that shadows an array parameter is not typed from it',
    caller: 'localShadowsCollection',
    targets: [],
    gap: 'a Sequence element type is not inferred',
  },
  {
    // Wants Admin.inside.
    name: 'a loop over an if-let binding that shadows an array parameter is not typed from it',
    caller: 'ifLetShadowsCollection',
    targets: [],
    gap: 'a Sequence element type is not inferred',
  },
  {
    // `maybe` is the guard's binding now, so the alias must not read the
    // `Address?` parameter; it declines rather than guess. Wants User.save.
    name: 'an if-let alias of a name a guard rebound does not read the parameter',
    caller: 'guardShadowsOptional',
    targets: [],
    gap: 'an if-let alias of a guard binding is not typed',
  },
  {
    name: 'an if-let binding does not hide the parameter in its else branch',
    caller: 'ifElseBranch',
    targets: ['Repo.inside', 'User.save'],
  },
  {
    name: 'a guard-let binding does not hide the parameter in its own else block',
    caller: 'guardElseBranch',
    targets: ['Repo.inside', 'User.save'],
  },
  {
    name: 'an if-let alias in the else branch still reads the parameter',
    caller: 'ifElseAlias',
    targets: ['Address.save', 'User.inside'],
  },
  {
    name: 'an if-let alias in a guard else block still reads the parameter',
    caller: 'guardElseAlias',
    targets: ['Address.save', 'User.after'],
  },
  {
    // `.user` is an enum case, not a binding of the parameter `user`.
    name: 'an enum case name in a for-case pattern does not hide a parameter',
    caller: 'forCaseEnumName',
    targets: ['User.save'],
  },
  {
    // Wants Admin.inside and Repo.next.
    name: 'a while-let binding hides an array parameter from a loop in its body',
    caller: 'whileLetShadow',
    targets: ['Repo.next'],
    gap: 'a Sequence element type is not inferred',
  },
  {
    // Wants Admin.inside.
    name: 'a switch case binding hides an array parameter from a loop in its body',
    caller: 'switchCaseShadow',
    targets: [],
    gap: 'a Sequence element type is not inferred',
  },
  {
    // Wants User.inside.
    name: 'a switch case binding hides an optional parameter from an alias in its body',
    caller: 'switchCaseAlias',
    targets: [],
    gap: 'an if-let alias of a switch case binding is not typed',
  },
  {
    // Wants Admin.inside.
    name: 'an if-let inside a capturing closure hides the captured value',
    caller: 'captureThenIfLet',
    targets: [],
    gap: 'a Sequence element type is not inferred',
  },
  {
    name: 'a loop in a nested function reads the outer function parameter',
    caller: 'nestedFunction.nestedInner',
    targets: ['User.save'],
  },
  {
    name: 'a guard-let does not own the name in its else branch',
    caller: 'guardElse',
    targets: ['Address.other', 'User.after'],
  },
  {
    // The closure's `xs` hides the function's `[User]` parameter: iterating
    // the custom `Repo` leaves `u` untyped. Wants Admin.inside.
    name: 'a loop in a closure does not borrow an outer parameter of the same name',
    caller: 'closureParam',
    targets: [],
    gap: 'a Sequence element type is not inferred',
  },
  {
    // `[xs = admins]` makes `xs` the `[Admin]` parameter inside the closure.
    name: 'a closure capture that rebinds the name iterates the captured value',
    caller: 'captureRebind',
    targets: ['Admin.inside'],
  },
  {
    // `[xs = admins]` is evaluated where the closure is created, so the
    // closure's own later `admins` (a `Repo`) does not change what `xs` holds.
    name: 'a capture value is not hidden by a closure local of the same name',
    caller: 'capShadow',
    targets: ['Admin.inside'],
  },
  {
    name: 'a capture value is not hidden by a closure parameter of the same name',
    caller: 'capParamShadow',
    targets: ['Admin.inside'],
  },
  {
    name: 'a capture value is not hidden by an inner closure parameter of the same name',
    caller: 'capInnerShadow',
    targets: ['Admin.inside'],
  },
  {
    name: 'a closure that does not rebind the name still reads the outer parameter',
    caller: 'closureOuter',
    targets: ['User.save'],
  },
  {
    // A capture's value is read outside its closure: `[xs = xs]` is the parameter.
    name: 'a closure capture of the name itself iterates the outer value',
    caller: 'selfCapture',
    targets: ['User.save'],
  },
  {
    name: 'a shorthand closure capture iterates the outer value',
    caller: 'shorthandCapture',
    targets: ['User.save'],
  },
  {
    name: 'nested closures that each capture the name itself iterate the outer value',
    caller: 'nestedSelfCapture',
    targets: ['User.save'],
  },
  {
    // `admins = xs` does not hide the outer `admins` that `xs = admins` reads.
    name: 'a capture value is not hidden by a sibling capture of its name',
    caller: 'swapCapture',
    targets: ['Admin.inside'],
  },
  {
    // The inner `[xs = admins]` does not change what the outer `ys = xs` captured.
    name: 'a capture followed past an inner closure that recaptures its value',
    caller: 'recaptureInner',
    targets: ['User.save'],
  },
  {
    name: 'an if-let alias in a closure that captures the name itself reads the parameter',
    caller: 'selfCaptureIfLet',
    targets: ['User.save'],
  },
  {
    // `m` is `other` inside the closure, so the alias must not read the
    // `Address?` parameter; it declines. Wants User.save.
    name: 'an if-let alias of a name a capture rebinds does not read the parameter',
    caller: 'captureOtherIfLet',
    targets: [],
    gap: 'an if-let alias does not follow a capture rebinding',
  },
  {
    // `list` is the array, not an element: `list.save()` is the `Array`
    // extension's, never `User.save`.
    name: 'an if-let alias of an optional array parameter is not typed as its element',
    caller: 'optionalArray',
    targets: [],
  },
  {
    name: 'an annotated loop variable is bound after its collection, not in it',
    caller: 'loopOverOwnName',
    targets: ['Address.items', 'User.inside'],
  },
  {
    // `row` is a `[User]`: `row.save()` is the `Array` extension's, never `User.save`.
    name: 'a loop over a nested array parameter is not typed as the innermost element',
    caller: 'nestedArrayRow',
    targets: [],
  },
  {
    // `row` iterates `[[User]]`, so it is a `[User]`, not the `Address` parameter.
    name: 'a loop variable over a nested array parameter hides the parameter it shadows',
    caller: 'nestedArrayShadow',
    targets: ['Address.after'],
  },
  {
    // `row` is a `[User]`, the element of `[[User]]`, so `u` is a `User`.
    name: 'a loop over the loop variable of a nested array parameter',
    caller: 'nestedArrayInner',
    targets: ['User.save'],
  },
  {
    // `row` iterates `[[String: User]]`, so it is a `[String: User]`, not the parameter.
    name: 'a loop variable over a nested dictionary array hides the parameter it shadows',
    caller: 'nestedDictShadow',
    targets: ['Address.after'],
  },
  {
    // A `Set<User>` yields `User`, like an array.
    name: 'a loop variable over a Set parameter takes its element type',
    caller: 'setLoopShadow',
    targets: ['Address.after', 'User.save'],
  },
  {
    name: 'a redeclaration inside an if-let body owns the name after it',
    caller: 'nestedShadow',
    targets: ['Address.after', 'Admin.inside', 'User.before'],
  },
  {
    // The issue's acceptance case: both `l.append` calls are `Array.append`,
    // never the element's homonymous `User.append`. Wants User.save alone.
    name: 'an inout array parameter keeps its array type around a block-local shadow',
    caller: 'partialInout',
    targets: ['User.append', 'User.save'],
    gap: 'a parameter binding strips array sugar to its element (#4457)',
  },
  {
    name: 'a loop variable over an inout array parameter takes the element type',
    caller: 'inoutLoop',
    targets: ['Address.after', 'User.inside'],
  },
  {
    name: 'a loop variable over an Array<T> parameter takes the element type',
    caller: 'genericArrayLoop',
    targets: ['Address.after', 'User.inside'],
  },
  {
    name: 'a loop variable over an array of optionals takes the unwrapped element type',
    caller: 'optionalElementLoop',
    targets: ['User.inside'],
  },
  {
    // The binding holds in the guard's later conditions, then after the guard.
    name: 'a guard-let binding is visible to the conditions after its clause',
    caller: 'guardCondition',
    targets: ['User.check', 'User.inside'],
  },
  {
    name: 'a guard-let condition reads the binding, not the parameter it shadows',
    caller: 'guardConditionShadow',
    targets: ['Address.after', 'Address.other', 'User.check', 'User.inside'],
  },
  {
    name: 'a top-level guard-let condition reads the binding, its else branch the parameter',
    caller: 'guardConditionTop',
    targets: ['Address.before', 'Address.other', 'User.after', 'User.check'],
  },
  {
    // The acceptance case's `do { }` form. Wants User.save alone.
    name: 'an inout array parameter keeps its array type around a do-block shadow',
    caller: 'partialDo',
    targets: ['User.append', 'User.save'],
    gap: 'a parameter binding strips array sugar to its element (#4457)',
  },
  {
    // The acceptance case's loop form. Wants User.save alone.
    name: 'an inout array parameter keeps its array type after a loop variable shadows it',
    caller: 'partialLoop',
    targets: ['User.append', 'User.save'],
    gap: 'a parameter binding strips array sugar to its element (#4457)',
  },
  {
    // No shadow at all: the false edge comes from the parameter's own binding.
    // Wants no edge.
    name: 'an inout array parameter is not typed as its element',
    caller: 'appendNoShadow',
    targets: ['User.append'],
    gap: 'a parameter binding strips array sugar to its element (#4457)',
  },
  {
    name: 'a switch case .some binding owns the name in its case only',
    caller: 'caseSome',
    targets: ['Address.after', 'User.inside'],
  },
  {
    name: 'a switch case cast binding takes the cast type in its case only',
    caller: 'caseCast',
    targets: ['Address.after', 'User.inside'],
  },
  {
    name: 'a switch case optional pattern unwraps the subject',
    caller: 'caseOptional',
    targets: ['User.inside'],
  },
  {
    name: 'a switch case enum payload binding takes the payload type',
    caller: 'casePayload',
    targets: ['Admin.other', 'User.inside', 'User.save'],
  },
  {
    // The subject's type is not known: `l` is untyped, never the parameter.
    // Admin.inside would need the member call's result type.
    name: 'a switch case binding of an untyped subject hides the parameter',
    caller: 'caseMember',
    targets: ['Repo.first'],
  },
  {
    name: 'an if-case binding owns the name in its body only',
    caller: 'ifCaseSome',
    targets: ['Address.after', 'User.inside'],
  },
  {
    name: 'an if-case optional binding is visible to later conditions and the body',
    caller: 'ifCaseCall',
    targets: ['Address.after', 'User.check', 'User.inside'],
  },
  {
    // `a` holds the earlier clause's value, so `b` takes its type.
    name: 'an if-case binding of a name an earlier clause rebound takes that clause type',
    caller: 'ifCaseAlias',
    targets: ['Address.after', 'User.inside'],
  },
  {
    name: 'a guard-case binding is visible to later conditions and after the guard',
    caller: 'guardCaseCall',
    targets: ['Address.after', 'Address.other', 'User.check', 'User.inside'],
  },
  {
    // `guard let item,` ends at its comma: `ok(item)` is a condition, not its value.
    name: 'a shorthand guard-let keeps the parameter type after a call condition',
    caller: 'guardShorthand',
    targets: ['User.inside'],
  },
  {
    name: 'a shorthand if-let keeps the parameter type after a call condition',
    caller: 'ifShorthand',
    targets: ['User.inside'],
  },
  {
    name: 'a shorthand last if-let clause keeps an optional parameter type',
    caller: 'ifShorthandLast',
    targets: ['User.inside'],
  },
  {
    name: 'a shorthand last guard-let clause keeps an optional parameter type',
    caller: 'guardShorthandLast',
    targets: ['User.inside'],
  },
  {
    // `users` is the array, not an element: `users.save()` is the `Array`
    // extension's, never `User.save`, as with `if let users = users`.
    name: 'a shorthand last if-let clause hides an optional array parameter',
    caller: 'ifShorthandArray',
    targets: [],
  },
  {
    name: 'a shorthand last guard-let clause hides an optional array parameter',
    caller: 'guardShorthandArray',
    targets: [],
  },
  {
    name: 'a shorthand if-let clause before a condition hides an optional array parameter',
    caller: 'commaShorthandArray',
    targets: [],
  },
  {
    // A `Set<User>?` or `Array<User>?` parameter binds its base type (`Set`,
    // `Array`), which the clause keeps: never the element's `User.save`.
    name: 'a shorthand last if-let clause over an optional Set parameter never takes the element type',
    caller: 'ifShorthandSet',
    targets: [],
  },
  {
    name: 'a shorthand last if-let clause over an optional Array<T> parameter never takes the element type',
    caller: 'ifShorthandGenericArray',
    targets: [],
  },
  {
    // The clause hides the parameter's element binding, but a loop over the
    // unwrapped name still iterates the array.
    name: 'a loop over a shorthand if-let of an optional array parameter takes its element',
    caller: 'ifShorthandArrayLoop',
    targets: ['User.save'],
  },
  {
    name: 'a loop over a shorthand guard-let of an optional array parameter takes its element',
    caller: 'guardShorthandArrayLoop',
    targets: ['User.save'],
  },
  {
    name: 'a loop over an explicit if-let of an optional array parameter takes its element',
    caller: 'ifExplicitArrayLoop',
    targets: ['User.save'],
  },
  {
    // A generic parameter binds its base type (`Box`), which is already the
    // type of the unwrapped value.
    name: 'a shorthand last if-let clause keeps an optional generic parameter type',
    caller: 'ifShorthandBox',
    targets: ['Box.open'],
  },
  {
    name: 'a shorthand last guard-let clause keeps an optional generic parameter type',
    caller: 'guardShorthandBox',
    targets: ['Box.open'],
  },
  {
    name: 'a shorthand if-let clause before a condition keeps an optional generic parameter type',
    caller: 'commaShorthandBox',
    targets: ['Box.open'],
  },
  {
    name: 'a shorthand if-let clause keeps the type of the local it unwraps',
    caller: 'shorthandLocal',
    targets: ['User.save'],
  },
  {
    name: 'a tuple declaration takes the element type of the tuple it destructures',
    caller: 'tupleLet',
    targets: ['Address.before', 'User.inside'],
  },
  {
    name: 'a tuple declaration in a block owns the name to the end of the block',
    caller: 'tupleInBlock',
    targets: ['Address.after', 'User.inside'],
  },
  {
    name: 'a tuple loop item takes the element type for the loop only',
    caller: 'tupleLoop',
    targets: ['Address.after', 'User.inside'],
  },
  {
    name: 'a for-case optional pattern unwraps the element for the loop only',
    caller: 'forCaseOptional',
    targets: ['Address.after', 'User.inside'],
  },
  {
    name: 'a key-value loop over a dictionary takes the value type for the loop only',
    caller: 'dictLoop',
    targets: ['Address.after', 'User.inside'],
  },
  {
    // A dictionary yields a (key, value) tuple, so `entry` destructures to the value type.
    name: 'a plain loop variable over a dictionary holds its key-value tuple',
    caller: 'dictEntryLoop',
    targets: ['Address.after', 'User.inside'],
  },
  {
    name: 'a plain loop variable over a tuple array holds the tuple',
    caller: 'tupleEntryLoop',
    targets: ['Address.after', 'User.inside'],
  },
  {
    name: 'a catch pattern takes the enum payload type in its body only',
    caller: 'catchPayload',
    targets: ['Address.after', 'User.inside'],
  },
  {
    name: 'a typed closure parameter owns the name in the closure only',
    caller: 'closureTyped',
    targets: ['Address.after', 'User.inside'],
  },
  {
    name: 'a forEach closure parameter takes the array element type',
    caller: 'closureElement',
    targets: ['Address.after', 'User.inside'],
  },
  {
    // Admin.inside would need the closure parameter type of `Repo.each`.
    name: 'an untyped closure parameter hides the parameter it shadows',
    caller: 'closureUnknown',
    targets: ['Address.after', 'Repo.each'],
  },
  {
    name: 'a closure capture that rebinds the name holds the captured value',
    caller: 'captureCall',
    targets: ['Address.after', 'User.inside'],
  },
];

describe.skipIf(optionalGrammarGate(SupportedLanguages.Swift).skip)(
  'Swift parameter shadowing (#4483)',
  () => {
    let result: PipelineResult | undefined;

    beforeAll(async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-swift-param-shadow-'));
      try {
        writeFixtureRepo(dir, { 'main.swift': SOURCE });
        result = await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true });
      } finally {
        cleanupTempDirSync(dir);
      }
    }, 120000);

    /** Distinct method targets on the fixture's classes called by one function, sorted. */
    function methodTargets(caller: string): string[] {
      if (result === undefined) throw new Error('pipeline did not run');
      // A nested function's id carries its position: `outer.inner@line:col`.
      const exactId = `Function:main.swift:${caller}`;
      const callerId = result.graph.getNode(exactId)
        ? exactId
        : getRelationships(result, 'CALLS')
            .map((edge) => edge.rel.targetId)
            .find((id) => id.startsWith(`${exactId}@`));
      expect(callerId).toBeDefined();
      expect(result.graph.getNode(callerId!)).toBeDefined();
      return [
        ...new Set(
          getRelationships(result, 'CALLS')
            .filter((edge) => edge.rel.sourceId === callerId)
            .map((edge) =>
              /^Function:main\.swift:((?:Address|User|Admin|Repo|Box)\.\w+)#\d+$/.exec(
                edge.rel.targetId,
              ),
            )
            .filter((match): match is RegExpExecArray => match !== null)
            .map((match) => match[1]!),
        ),
      ].sort();
    }

    for (const row of ROWS) {
      const label = row.gap === undefined ? row.name : `${row.name} (known gap: ${row.gap})`;
      it(`${row.caller}: ${label}`, () => {
        expect(methodTargets(row.caller)).toEqual(row.targets);
      });
    }
  },
);

/**
 * The call result of a nested local whose value no type-binding pattern reads
 * (a member call, a static call, `try await`), with the models in another
 * file. Under an outer local that owns the name, the result used to be
 * dropped; under only the parameter, it retyped the whole function.
 */
const CROSS_FILE_MODELS = `
class Address { func save() {}; func before() {}; func after() {} }
class User { func save() {}; func before() {}; func after() {} }
class Other { func save() {}; func before() {}; func after() {} }
class Factory {
  func makeUser() -> User { return User() }
  static func shared() -> User { return User() }
}
func makeOther() -> Other { return Other() }
func makeUserAsync() async throws -> User { return User() }
`;

const CROSS_FILE_SOURCE = `
func swMemberInOuter(_ u: Address, _ f: Factory, _ flag: Bool) {
  u.before(); let u = makeOther(); if flag { let u = f.makeUser(); u.save() }; u.after()
}
func swTryAwaitInOuter(_ u: Address, _ flag: Bool) async throws {
  u.before(); let u = makeOther(); if flag { let u = try await makeUserAsync(); u.save() }; u.after()
}
func swStaticInOuter(_ u: Address, _ flag: Bool) {
  u.before(); let u = makeOther(); if flag { let u = Factory.shared(); u.save() }; u.after()
}
func swTryAwait(_ u: Address, _ flag: Bool) async throws {
  u.before(); if flag { let u = try await makeUserAsync(); u.save() }; u.after()
}
`;

const CROSS_FILE_ROWS: readonly Row[] = [
  {
    name: 'a nested member-call local under an outer local takes the call result',
    caller: 'swMemberInOuter',
    targets: ['Address.before', 'Factory.makeUser', 'Other.after', 'User.save', 'makeOther'],
  },
  {
    name: 'a nested try-await local under an outer local takes the call result',
    caller: 'swTryAwaitInOuter',
    targets: ['Address.before', 'Other.after', 'User.save', 'makeOther', 'makeUserAsync'],
  },
  {
    name: 'a nested static-call local under an outer local takes the call result',
    caller: 'swStaticInOuter',
    targets: ['Address.before', 'Factory.shared', 'Other.after', 'User.save', 'makeOther'],
  },
  {
    name: 'a nested try-await local does not retype the parameter',
    caller: 'swTryAwait',
    targets: ['Address.after', 'Address.before', 'User.save', 'makeUserAsync'],
  },
];

describe.skipIf(optionalGrammarGate(SupportedLanguages.Swift).skip)(
  'Swift nested call-result locals with models in another file (#4483)',
  () => {
    let result: PipelineResult | undefined;

    beforeAll(async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-swift-call-result-shadow-'));
      try {
        writeFixtureRepo(dir, {
          'Models.swift': CROSS_FILE_MODELS,
          'main.swift': CROSS_FILE_SOURCE,
        });
        result = await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true });
      } finally {
        cleanupTempDirSync(dir);
      }
    }, 120000);

    /** Distinct targets in `Models.swift` called by one function, sorted. */
    function modelTargets(caller: string): string[] {
      if (result === undefined) throw new Error('pipeline did not run');
      const callerId = `Function:main.swift:${caller}`;
      expect(result.graph.getNode(callerId)).toBeDefined();
      return [
        ...new Set(
          getRelationships(result, 'CALLS')
            .filter((edge) => edge.rel.sourceId === callerId)
            .map((edge) => /^Function:Models\.swift:([\w.]+?)(?:#\d+)?$/.exec(edge.rel.targetId))
            .filter((match): match is RegExpExecArray => match !== null)
            .map((match) => match[1]!),
        ),
      ].sort();
    }

    for (const row of CROSS_FILE_ROWS) {
      it(`${row.caller}: ${row.name}`, () => {
        expect(modelTargets(row.caller)).toEqual(row.targets);
      });
    }
  },
);
