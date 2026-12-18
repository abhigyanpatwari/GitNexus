import { describe, expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';

type Fixture = ReturnType<typeof useFixture>;

/** Check the complete set of owners, including cases where a shadowed name
 * has no known type. An empty set still requires a real caller. */
function targetsFrom(result: Fixture, caller: string, target: RegExp) {
  const model = result();
  const prefix = `Function:main.swift:${caller}`;
  const ids = [...model.graph.iterNodes()].filter(
    ({ id }) => id === prefix || id.startsWith(`${prefix}#`) || id.startsWith(`${prefix}@`),
  );
  expect(ids).toHaveLength(1);
  const targets = new Set<string>();
  for (const edge of getRelationships(model, 'CALLS')) {
    if (edge.rel.sourceId !== ids[0].id) continue;
    const name = target.exec(edge.rel.targetId)?.[1];
    if (name) targets.add(name);
  }
  return [...targets].sort();
}

describe('Swift parameter shadowing (#4483)', () => {
  const result = useFixture('swift-parameter-shadowing', {
    'main.swift': `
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
struct User: Hashable {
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
extension Array { func save() {}; func inside() {} }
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
func ifShorthandSet(_ users: Set<User>?) { if let users { for item in users { item.save() } } }
func ifShorthandGenericArray(_ users: Array<User>?) { if let users { users.save() } }
func ifShorthandArrayLoop(_ users: [User]?) { if let users { for u in users { u.save() } } }
func guardShorthandArrayLoop(_ users: [User]?) { guard let users else { return }; for u in users { u.save() } }
func ifExplicitArrayLoop(_ users: [User]?) { if let users = users { for u in users { u.save() } } }
class Box<T> { func open() {} }
func ifShorthandBox(_ b: Box<User>?) { if let b { b.open() } }
func guardShorthandBox(_ b: Box<User>?) { guard let b else { return }; b.open() }
func commaShorthandBox(_ b: Box<User>?) { if let b, ok(User()) { b.open() } }
func genericIf(_ item: Optional<User>) { if let item = item { item.inside() } }
func genericGuard(_ item: Swift.Optional<User>) { guard let item else { return }; item.inside() }
func genericPayload(_ b: Optional<Box<User>>) { if let b { b.open() } }
func shorthandLocal(_ u: Address) { let u: User? = User(); if let u { u.save() } }
func tupleLet(_ l: Address, _ t: (User, Int)) { l.before(); let (l, _) = t; l.inside() }
func tupleInBlock(_ l: Address, _ t: (Admin, User), _ flag: Bool) { if flag { let (_, l) = t; l.inside() }; l.after() }
func tupleLoop(_ l: Address, _ ts: [(User, Int)]) { for (l, _) in ts { l.inside() }; l.after() }
func forCaseOptional(_ l: Address, _ xs: [User?]) { for case let l? in xs { l.inside() }; l.after() }
func dictLoop(_ u: Address, _ m: [String: User]) { for (k, u) in m { u.inside(); _ = k }; u.after() }
func dictEntryLoop(_ u: Address, _ m: [String: User]) { for entry in m { let (_, u) = entry; u.inside(); u.save() }; u.after() }
func tupleEntryLoop(_ u: Address, _ ts: [(Int, User)]) { for entry in ts { let (_, u) = entry; u.inside() }; u.after() }
func catchPayload(_ l: Address) {
  do { try work() } catch Wrap.user(let l) { l.inside() } catch {}
  l.after()
}
func catchLocalPayload() {
  let l = Address()
  do { try work() } catch Wrap.user(let l) where l.check() { l.inside() } catch {}
  l.after()
}
extension Error { func other() {} }
func catchLocalOpaque() {
  let l = Address()
  do { try work() } catch let l { l.other() }
  l.after()
}
func closureTyped(_ l: Address) { let g = { (l: User) in l.inside() }; g(User()); l.after() }
func closureGenericTyped<T>(_ l: [T]) { let g = { (l: User) in l.inside() }; g(User()) }
func closureGenericElement<T>(_ l: Box<T>, _ xs: [User]) { xs.forEach { l in l.inside() }; l.open() }
protocol Opens { func open() }
func closureGenericUnknown<T: Opens>(_ l: Box<T>, _ xs: [T]) { xs.forEach { l in l.open() } }
func closureElement(_ l: Address, _ xs: [User]) { xs.forEach { l in l.inside() }; l.after() }
func closureUnknown(_ l: Address, _ r: Repo) { r.each { l in l.inside() }; l.after() }
func captureCall(_ l: Address, _ u: User) { let g = { [l = u] in l.inside() }; g(); l.after() }
func tickedLocal(_ x: Address) { x.before(); let \`x\` = User(); x.after() }
func tickedReads(_ x: Address) { \`x\`.before(); let \`x\` = User(); \`x\`.after() }
func tickedParam(_ \`x\`: Address) { x.before(); let x = User(); x.after() }
func tickedInBlock(_ x: Address, _ flag: Bool) { x.before(); if flag { let \`x\` = User(); x.inside() }; x.after() }
`,
  });

  // Array.append is a library call. Only the program's save method belongs
  // on the element, even when an inout array shares the element's local name.
  // Custom sequences and some closures still lack element type information.
  // In those cases a fallback to the hidden parameter would be a false edge.
  it.each([
    { caller: 'shAddr', targets: ['User.save'] },
    { caller: 'shBefore', targets: ['Address.before', 'User.after'] },
    { caller: 'shLoop', targets: ['Address.after', 'Address.before', 'User.inside'] },
    { caller: 'partial', targets: ['Address.after', 'Address.before', 'User.inside'] },
    { caller: 'annotatedInIf', targets: ['Address.after', 'Address.before', 'User.inside'] },
    { caller: 'guardAfterParam', targets: ['Address.before', 'User.after'] },
    { caller: 'guardInBlock', targets: ['Address.after', 'User.inside'] },
    { caller: 'ifLetShadow', targets: ['Address.after', 'Address.other', 'User.inside'] },
    { caller: 'emptyThenElse', targets: ['Address.after', 'Address.other'] },
    { caller: 'emptyThenNoElse', targets: ['Address.after'] },
    { caller: 'commentThen', targets: ['Address.after'] },
    { caller: 'guardSole', targets: ['Address.other'] },
    { caller: 'annotatedSole', targets: ['Address.toUser'] },
    { caller: 'ifLetAnnotated', targets: ['Address.after', 'User.inside'] },
    { caller: 'guardLetAnnotated', targets: ['Address.before', 'User.after'] },
    { caller: 'ifAnnotatedChain', targets: ['User.inside'] },
    { caller: 'guardAnnotatedChain', targets: ['User.after'] },
    { caller: 'whileLet', targets: ['Address.after', 'User.inside'] },
    { caller: 'annotatedLoop', targets: ['Address.after', 'User.inside'] },
    { caller: 'plainLoop', targets: ['User.save'] },
    { caller: 'loopOverLocal', targets: ['Address.after', 'User.inside'] },
    { caller: 'customSequence', targets: [] },
    { caller: 'loopCustom', targets: [] },
    { caller: 'loopTuple', targets: ['User.inside'] },
    { caller: 'loopLocal', targets: ['Address.after'] },
    { caller: 'ifLetMember', targets: ['Repo.first'] },
    { caller: 'whileLetMember', targets: ['Repo.next'] },
    { caller: 'memberLocal', targets: ['Admin.inside', 'Repo.admin'] },
    { caller: 'memberInOuter', targets: ['Admin.inside', 'Repo.admin', 'User.after'] },
    { caller: 'memberOverLocal', targets: ['Admin.inside', 'Repo.admin', 'User.after'] },
    { caller: 'tryAwaitLocal', targets: ['Address.after', 'User.inside'] },
    { caller: 'tryAwaitInOuter', targets: ['Admin.after', 'User.inside'] },
    { caller: 'memberTryAwaitInOuter', targets: ['Admin.inside', 'Repo.adminAsync', 'User.after'] },
    { caller: 'staticInOuter', targets: ['Admin.inside', 'Repo.shared', 'User.after'] },
    { caller: 'staticLocal', targets: ['Address.after', 'Admin.inside', 'Repo.shared'] },
    { caller: 'ifLetCondition', targets: ['Address.before', 'User.inside'] },
    { caller: 'loopThenIfLet', targets: ['Address.save', 'User.inside'] },
    { caller: 'clauseChain', targets: ['User.inside'] },
    { caller: 'guardChain', targets: ['User.after'] },
    { caller: 'ifChainLocal', targets: ['User.inside'] },
    { caller: 'guardChainLocal', targets: ['User.after'] },
    { caller: 'sameNameOptional', targets: ['User.inside'] },
    { caller: 'sameNameLoop', targets: ['User.save'] },
    { caller: 'ifUntypedChain', targets: ['Repo.nestedUser'] },
    { caller: 'selfUnwrapChain', targets: ['User.inside'] },
    { caller: 'guardSelfUnwrapChain', targets: ['User.after'] },
    { caller: 'localShadowsCollection', targets: [] },
    { caller: 'ifLetShadowsCollection', targets: [] },
    { caller: 'guardShadowsOptional', targets: ['User.save'] },
    { caller: 'ifElseBranch', targets: ['Repo.inside', 'User.save'] },
    { caller: 'guardElseBranch', targets: ['Repo.inside', 'User.save'] },
    { caller: 'ifElseAlias', targets: ['Address.save', 'User.inside'] },
    { caller: 'guardElseAlias', targets: ['Address.save', 'User.after'] },
    { caller: 'forCaseEnumName', targets: ['User.save'] },
    { caller: 'whileLetShadow', targets: ['Repo.next'] },
    { caller: 'switchCaseShadow', targets: [] },
    { caller: 'switchCaseAlias', targets: [] },
    { caller: 'captureThenIfLet', targets: [] },
    { caller: 'nestedFunction.nestedInner', targets: ['User.save'] },
    { caller: 'guardElse', targets: ['Address.other', 'User.after'] },
    { caller: 'closureParam', targets: [] },
    { caller: 'captureRebind', targets: ['Admin.inside'] },
    { caller: 'capShadow', targets: ['Admin.inside'] },
    { caller: 'capParamShadow', targets: ['Admin.inside'] },
    { caller: 'capInnerShadow', targets: ['Admin.inside'] },
    { caller: 'closureOuter', targets: ['User.save'] },
    { caller: 'selfCapture', targets: ['User.save'] },
    { caller: 'shorthandCapture', targets: ['User.save'] },
    { caller: 'nestedSelfCapture', targets: ['User.save'] },
    { caller: 'swapCapture', targets: ['Admin.inside'] },
    { caller: 'recaptureInner', targets: ['User.save'] },
    { caller: 'selfCaptureIfLet', targets: ['User.save'] },
    { caller: 'captureOtherIfLet', targets: ['User.save'] },
    { caller: 'optionalArray', targets: ['Array.save'] },
    { caller: 'loopOverOwnName', targets: ['Address.items', 'User.inside'] },
    { caller: 'nestedArrayRow', targets: ['Array.save'] },
    { caller: 'nestedArrayShadow', targets: ['Address.after', 'Array.inside'] },
    { caller: 'nestedArrayInner', targets: ['User.save'] },
    { caller: 'setLoopShadow', targets: ['Address.after', 'User.save'] },
    { caller: 'nestedShadow', targets: ['Address.after', 'Admin.inside', 'User.before'] },
    { caller: 'partialInout', targets: ['User.save'] },
    { caller: 'inoutLoop', targets: ['Address.after', 'User.inside'] },
    { caller: 'genericArrayLoop', targets: ['Address.after', 'User.inside'] },
    { caller: 'optionalElementLoop', targets: ['User.inside'] },
    { caller: 'guardCondition', targets: ['User.check', 'User.inside'] },
    {
      caller: 'guardConditionShadow',
      targets: ['Address.after', 'Address.other', 'User.check', 'User.inside'],
    },
    {
      caller: 'guardConditionTop',
      targets: ['Address.before', 'Address.other', 'User.after', 'User.check'],
    },
    { caller: 'partialDo', targets: ['User.save'] },
    { caller: 'partialLoop', targets: ['User.save'] },
    { caller: 'appendNoShadow', targets: [] },
    { caller: 'caseSome', targets: ['Address.after', 'User.inside'] },
    { caller: 'caseCast', targets: ['Address.after', 'User.inside'] },
    { caller: 'caseOptional', targets: ['User.inside'] },
    { caller: 'casePayload', targets: ['Admin.other', 'User.inside', 'User.save'] },
    { caller: 'caseMember', targets: ['Repo.first'] },
    { caller: 'ifCaseSome', targets: ['Address.after', 'User.inside'] },
    { caller: 'ifCaseCall', targets: ['Address.after', 'User.check', 'User.inside'] },
    { caller: 'ifCaseAlias', targets: ['Address.after', 'User.inside'] },
    {
      caller: 'guardCaseCall',
      targets: ['Address.after', 'Address.other', 'User.check', 'User.inside'],
    },
    { caller: 'guardShorthand', targets: ['User.inside'] },
    { caller: 'ifShorthand', targets: ['User.inside'] },
    { caller: 'ifShorthandLast', targets: ['User.inside'] },
    { caller: 'guardShorthandLast', targets: ['User.inside'] },
    { caller: 'ifShorthandArray', targets: ['Array.save'] },
    { caller: 'guardShorthandArray', targets: ['Array.save'] },
    { caller: 'commaShorthandArray', targets: ['Array.save'] },
    { caller: 'ifShorthandSet', targets: ['User.save'] },
    { caller: 'ifShorthandGenericArray', targets: ['Array.save'] },
    { caller: 'ifShorthandArrayLoop', targets: ['User.save'] },
    { caller: 'guardShorthandArrayLoop', targets: ['User.save'] },
    { caller: 'ifExplicitArrayLoop', targets: ['User.save'] },
    { caller: 'ifShorthandBox', targets: ['Box.open'] },
    { caller: 'guardShorthandBox', targets: ['Box.open'] },
    { caller: 'commaShorthandBox', targets: ['Box.open'] },
    { caller: 'genericIf', targets: ['User.inside'] },
    { caller: 'genericGuard', targets: ['User.inside'] },
    { caller: 'genericPayload', targets: ['Box.open'] },
    { caller: 'shorthandLocal', targets: ['User.save'] },
    { caller: 'tupleLet', targets: ['Address.before', 'User.inside'] },
    { caller: 'tupleInBlock', targets: ['Address.after', 'User.inside'] },
    { caller: 'tupleLoop', targets: ['Address.after', 'User.inside'] },
    { caller: 'forCaseOptional', targets: ['Address.after', 'User.inside'] },
    { caller: 'dictLoop', targets: ['Address.after', 'User.inside'] },
    { caller: 'dictEntryLoop', targets: ['Address.after', 'User.inside', 'User.save'] },
    { caller: 'tupleEntryLoop', targets: ['Address.after', 'User.inside'] },
    { caller: 'catchPayload', targets: ['Address.after', 'User.inside'] },
    { caller: 'catchLocalPayload', targets: ['Address.after', 'User.check', 'User.inside'] },
    { caller: 'catchLocalOpaque', targets: ['Address.after'] },
    { caller: 'closureTyped', targets: ['Address.after', 'User.inside'] },
    { caller: 'closureGenericTyped', targets: ['User.inside'] },
    { caller: 'closureGenericElement', targets: ['Box.open', 'User.inside'] },
    { caller: 'closureGenericUnknown', targets: [] },
    { caller: 'closureElement', targets: ['Address.after', 'User.inside'] },
    { caller: 'closureUnknown', targets: ['Address.after', 'Repo.each'] },
    { caller: 'captureCall', targets: ['Address.after', 'User.inside'] },
    { caller: 'tickedLocal', targets: ['Address.before', 'User.after'] },
    { caller: 'tickedReads', targets: ['Address.before', 'User.after'] },
    { caller: 'tickedParam', targets: ['Address.before', 'User.after'] },
    { caller: 'tickedInBlock', targets: ['Address.after', 'Address.before', 'User.inside'] },
  ])('keeps the correct method owners in $caller', ({ caller, targets }) => {
    const member = /^Function:main\.swift:([^.#]+\.[^#]+)#\d+/;
    expect(targetsFrom(result, caller, member)).toEqual(targets);
  });
});

describe('Swift call-result bindings in a nested block (#4483)', () => {
  const result = useFixture('swift-call-result-shadowing', {
    'Models.swift': `
class Address { func save() {}; func before() {}; func after() {} }
class User { func save() {}; func before() {}; func after() {} }
class Other { func save() {}; func before() {}; func after() {} }
class Factory {
  func makeUser() -> User { return User() }
  static func shared() -> User { return User() }
}
func makeOther() -> Other { return Other() }
func makeUserAsync() async throws -> User { return User() }
`,
    'main.swift': `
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
`,
  });
  it.each([
    {
      caller: 'swMemberInOuter',
      targets: ['Address.before', 'Factory.makeUser', 'Other.after', 'User.save', 'makeOther'],
    },
    {
      caller: 'swTryAwaitInOuter',
      targets: ['Address.before', 'Other.after', 'User.save', 'makeOther', 'makeUserAsync'],
    },
    {
      caller: 'swStaticInOuter',
      targets: ['Address.before', 'Factory.shared', 'Other.after', 'User.save', 'makeOther'],
    },
    {
      caller: 'swTryAwait',
      targets: ['Address.after', 'Address.before', 'User.save', 'makeUserAsync'],
    },
  ])('preserves the outer receiver in $caller', ({ caller, targets }) => {
    const member = /^Function:Models\.swift:([\w.]+?)(?:#\d+)?$/;
    expect(targetsFrom(result, caller, member)).toEqual(targets);
  });
});

describe('Swift parameter shadowing across scopes (#4483)', () => {
  const result = useFixture('swift-parameter-scopes', {
    'App.swift': `class Address { func before() {}; func after() {}; func save() {} }
class User { func before() {}; func after() {}; func save() {} }
func control(_ l: Address) { l.save() }
func shAddr(_ l: Address) { let l = User(); l.save() }
func shBefore(_ l: Address) { l.before(); let l = User(); l.save() }
func partial(_ l: Address, _ flag: Bool) { l.before(); if flag { let l = User(); l.save() }; l.after() }
func findUser() -> User? { return User() }
func guardSole(_ l: Address, _ flag: Bool) { if flag { guard let l = findUser() else { l.after(); return } } }
`,
  });

  it.each([
    { caller: 'control#1~Address', targets: ['Function:App.swift:Address.save#0'] },
    {
      caller: 'shAddr#1~Address',
      targets: ['Class:App.swift:User', 'Function:App.swift:User.save#0'],
    },
    {
      caller: 'shBefore#1~Address',
      targets: [
        'Class:App.swift:User',
        'Function:App.swift:Address.before#0',
        'Function:App.swift:User.save#0',
      ],
    },
    {
      caller: 'partial#2~Address,Bool',
      targets: [
        'Class:App.swift:User',
        'Function:App.swift:Address.after#0',
        'Function:App.swift:Address.before#0',
        'Function:App.swift:User.save#0',
      ],
    },
    {
      caller: 'guardSole#2~Address,Bool',
      targets: ['Function:App.swift:Address.after#0', 'Function:App.swift:findUser#0'],
    },
  ])('resolves every call in $caller', ({ caller, targets }) => {
    const calls = getRelationships(result(), 'CALLS')
      .filter(({ rel }) => rel.sourceId === `Function:App.swift:${caller}`)
      .map(({ rel }) => rel.targetId);
    expect([...new Set(calls)].sort()).toEqual(targets);
  });
});

describe('Swift sequence identity', () => {
  const result = useFixture('swift-sequence-identity', {
    'main.swift': `
struct Expected: Hashable { func save() {} }
struct Actual { func save() {} }
struct Set<T>: Sequence {
    func makeIterator() -> IndexingIterator<[Actual]> { [Actual()].makeIterator() }
}
func custom(_ records: Set<Expected>) {
    for record in records { record.save() }
}
func standard(_ records: Swift.Set<Expected>) {
    for record in records { record.save() }
}
`,
  });

  const member = /^Function:main\.swift:([\w.]+\.save)(?:#\d+)?$/;

  it('uses the iterator element of a user-defined Set', () => {
    expect(targetsFrom(result, 'custom', member)).toEqual(['Actual.save']);
  });

  it('recognizes an explicitly qualified Swift.Set in the same file', () => {
    expect(targetsFrom(result, 'standard', member)).toEqual(['Expected.save']);
  });
});

describe('Swift optional binding identity', () => {
  const result = useFixture('swift-optional-identity', {
    'main.swift': `
struct Requested { func save() {} }
struct Actual { func save() {} }
typealias Optional<T> = Actual?
func localWrapper(_ value: Optional<Requested>) {
    if let value { value.save() }
}
func swiftWrapper(_ value: Swift.Optional<Requested>) {
    if let value { value.save() }
}
`,
  });

  const member = /^Function:main\.swift:([\w.]+\.save)(?:#\d+)?$/;

  it('does not project the generic argument of a shadowing Optional alias', () => {
    expect(targetsFrom(result, 'localWrapper', member)).not.toContain('Requested.save');
  });

  it('unwraps Swift.Optional in the same file', () => {
    expect(targetsFrom(result, 'swiftWrapper', member)).toEqual(['Requested.save']);
  });
});

describe('Swift rejects members absent from the shadowing collection or tuple', () => {
  const result = useFixture('swift-rejected-collection-members', {
    'main.swift': `
struct Address { func inside() {}; func after() {} }
struct User: Hashable { func save() {}; func inside() {} }
func nestedArrayShadow(_ row: Address, _ grid: [[User]]) { for row in grid { row.inside() }; row.after() }
func nestedDictShadow(_ row: Address, _ grid: [[String: User]]) { for row in grid { row.inside() }; row.after() }
func ifShorthandSet(_ users: Set<User>?) { if let users { users.save() } }
func dictEntryLoop(_ u: Address, _ m: [String: User]) { for entry in m { let (_, u) = entry; u.inside(); entry.save() }; u.after() }
`,
  });

  it.each([
    { caller: 'nestedArrayShadow', targets: ['Address.after'] },
    { caller: 'nestedDictShadow', targets: ['Address.after'] },
    { caller: 'ifShorthandSet', targets: [] },
    { caller: 'dictEntryLoop', targets: ['Address.after', 'User.inside'] },
  ])('keeps only the valid members in $caller', ({ caller, targets }) => {
    const member = /^Function:main\.swift:([^.#]+\.[^#]+)#\d+/;
    expect(targetsFrom(result, caller, member)).toEqual(targets);
  });
});
