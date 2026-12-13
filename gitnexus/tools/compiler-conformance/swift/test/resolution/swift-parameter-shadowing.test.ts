import { describe, expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';

// The parameter and its replacement expose the same method names. Checking every
// owner catches a leaked binding before the declaration or beyond its block.
describe('Swift parameter shadowing (#4483)', () => {
  const result = useFixture('swift-parameter-shadowing', {
    'main.swift': `
class Address { func before() {}; func inside() {}; func after() {}; func save() {} }
class User { func before() {}; func inside() {}; func after() {}; func save() {} }
class Admin { func inside() {} }
class Box<T> { func open() {} }
enum Wrap: Error { case user(User) }
func work() throws {}
func findUser() -> User { return User() }
func findUserFor(_ key: Any) -> User? { return User() }
func ok(_ u: User) -> Bool { return true }

func shAddr(_ l: Address) { let l = User(); l.save() }
func shBefore(_ l: Address) { l.before(); let l = User(); l.after() }
func shLoop(_ l: Address, _ xs: [User]) { l.before(); for l in xs { l.inside() }; l.after() }
func partial(_ l: Address, _ flag: Bool) { l.before(); if flag { let l = User(); l.inside() }; l.after() }
func annotatedInIf(_ l: Address, _ flag: Bool) {
  l.before()
  if flag { let l: User = findUser(); l.inside() }
  l.after()
}
func ifLetAnnotated(_ l: Address) { if let l: User = findUserFor(0) { l.inside() }; l.after() }
func guardLetAnnotated(_ l: Address) { l.before(); guard let l: User = findUserFor(0) else { return }; l.after() }
func annotatedLoop(_ l: Address, _ xs: [User]) { for l: User in xs { l.inside() }; l.after() }
func inoutLoop(_ l: Address, _ xs: inout [User]) { for l in xs { l.inside() }; l.after() }
func genericArrayLoop(_ l: Address, _ xs: Array<User>) { for l in xs { l.inside() }; l.after() }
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
func ifCaseSome(_ l: Address, _ o: User?) { if case .some(let l) = o { l.inside() }; l.after() }
func guardShorthand(_ item: User?) { guard let item, ok(item) else { return }; item.inside() }
func ifShorthand(_ item: User?) { if let item, ok(item) { item.inside() } }
func commaShorthandBox(_ b: Box<User>?) { if let b, ok(User()) { b.open() } }
func tupleLet(_ l: Address, _ t: (User, Int)) { l.before(); let (l, _) = t; l.inside() }
func tupleInBlock(_ l: Address, _ t: (Admin, User), _ flag: Bool) { if flag { let (_, l) = t; l.inside() }; l.after() }
func tupleLoop(_ l: Address, _ ts: [(User, Int)]) { for (l, _) in ts { l.inside() }; l.after() }
func forCaseOptional(_ l: Address, _ xs: [User?]) { for case let l? in xs { l.inside() }; l.after() }
func catchPayload(_ l: Address) {
  do { try work() } catch Wrap.user(let l) { l.inside() } catch {}
  l.after()
}
func closureTyped(_ l: Address) { let g = { (l: User) in l.inside() }; g(User()); l.after() }
func closureElement(_ l: Address, _ xs: [User]) { xs.forEach { l in l.inside() }; l.after() }
func captureCall(_ l: Address, _ u: User) { let g = { [l = u] in l.inside() }; g(); l.after() }
func tickedLocal(_ x: Address) { x.before(); let \`x\` = User(); x.after() }
func tickedReads(_ x: Address) { \`x\`.before(); let \`x\` = User(); \`x\`.after() }
func tickedParam(_ \`x\`: Address) { x.before(); let x = User(); x.after() }
func tickedInBlock(_ x: Address, _ flag: Bool) { x.before(); if flag { let \`x\` = User(); x.inside() }; x.after() }
`,
  });

  it.each([
    { caller: 'shAddr', targets: ['User.save'] },
    { caller: 'shBefore', targets: ['Address.before', 'User.after'] },
    { caller: 'shLoop', targets: ['Address.after', 'Address.before', 'User.inside'] },
    { caller: 'partial', targets: ['Address.after', 'Address.before', 'User.inside'] },
    { caller: 'annotatedInIf', targets: ['Address.after', 'Address.before', 'User.inside'] },
    { caller: 'ifLetAnnotated', targets: ['Address.after', 'User.inside'] },
    { caller: 'guardLetAnnotated', targets: ['Address.before', 'User.after'] },
    { caller: 'annotatedLoop', targets: ['Address.after', 'User.inside'] },
    { caller: 'inoutLoop', targets: ['Address.after', 'User.inside'] },
    { caller: 'genericArrayLoop', targets: ['Address.after', 'User.inside'] },
    { caller: 'caseSome', targets: ['Address.after', 'User.inside'] },
    { caller: 'caseCast', targets: ['Address.after', 'User.inside'] },
    { caller: 'caseOptional', targets: ['User.inside'] },
    { caller: 'ifCaseSome', targets: ['Address.after', 'User.inside'] },
    { caller: 'guardShorthand', targets: ['User.inside'] },
    { caller: 'ifShorthand', targets: ['User.inside'] },
    { caller: 'commaShorthandBox', targets: ['Box.open'] },
    { caller: 'tupleLet', targets: ['Address.before', 'User.inside'] },
    { caller: 'tupleInBlock', targets: ['Address.after', 'User.inside'] },
    { caller: 'tupleLoop', targets: ['Address.after', 'User.inside'] },
    { caller: 'forCaseOptional', targets: ['Address.after', 'User.inside'] },
    { caller: 'catchPayload', targets: ['Address.after', 'User.inside'] },
    { caller: 'closureTyped', targets: ['Address.after', 'User.inside'] },
    { caller: 'closureElement', targets: ['Address.after', 'User.inside'] },
    { caller: 'captureCall', targets: ['Address.after', 'User.inside'] },
    { caller: 'tickedLocal', targets: ['Address.before', 'User.after'] },
    { caller: 'tickedReads', targets: ['Address.before', 'User.after'] },
    { caller: 'tickedParam', targets: ['Address.before', 'User.after'] },
    { caller: 'tickedInBlock', targets: ['Address.after', 'Address.before', 'User.inside'] },
  ])('keeps the correct method owners in $caller', ({ caller, targets }) => {
    const calls = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.rel.sourceId.startsWith(`Function:main.swift:${caller}#`))
      .flatMap((edge) => {
        const match = /^Function:main\.swift:((?:Address|User|Admin|Box)\.\w+)#\d+$/.exec(
          edge.rel.targetId,
        );
        return match ? [match[1]!] : [];
      });
    expect(calls.sort()).toEqual(targets);
  });
});
