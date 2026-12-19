import {
  describe,
  expect,
  it,
  getRelationships,
  getResolutionOutcomes,
  useFixture,
} from '../../../support/fixtures.js';

const rejected = `enum class Code { ok };
struct Explicit { explicit Explicit(int) {} };
int booleanOnly(bool) { return 1; }
int pointerOnly(int*) { return 1; }
int refOnly(int&) { return 1; }
int integerOnly(int) { return 1; }
int explicitOnly(Explicit) { return 1; }
// bool b(nullptr) is direct-initialization. A function argument needs an
// implicit conversion, which g++ and clang++ both reject for nullptr_t here.
int nullToBool() { return booleanOnly(nullptr); }
int dropsConst(const int* p) { return pointerOnly(p); }
int temporaryToLvalue() { return refOnly(1); }
int scopedToInt(Code x) { return integerOnly(x); }
int explicitConstructor() { return explicitOnly(1); }
struct Receiver {
  int byPointer(int*) { return 1; }
  int byValue(int) { return 1; }
};
int invalidMember(Receiver& r) { return r.byPointer(1); }
int missingMemberArgument(Receiver& r) { return r.byValue(); }
int tooManyMemberArguments(Receiver& r) { return r.byValue(1,2); }
struct Locked { private: operator int() const { return 1; } };
struct Guarded { protected: Guarded(int) {} };
int privateChoice(int) { return 1; }
int privateChoice(...) { return 2; }
int protectedChoice(Guarded) { return 1; }
int protectedChoice(...) { return 2; }
int privateOperator(Locked x) { return privateChoice(x); }
int protectedConstructor() { return protectedChoice(1); }
struct Root {};
struct Left : Root {};
struct Right : Root {};
struct Diamond : Left, Right {};
struct Hidden : private Root {};
int valueBase(Root) { return 1; }
// Root* beats void* for a pointer to a derived class, and then the base is not usable.
// g++ and clang++ reject pointerBase(h) and pointerBase(d) below ("'Root' is an
// inaccessible base of 'Hidden'", "'Root' is an ambiguous base of 'AliasDiamond'"):
// overload resolution never falls back to the void* overload.
int pointerBase(Root*) { return 1; }
int pointerBase(void*) { return 2; }
int ambiguousBase(Diamond d) { return valueBase(d); }
int inaccessibleBase(Hidden* h) { return pointerBase(h); }
using RootAlias = Root;
struct AliasSide : RootAlias {};
struct AliasDiamond : Left, AliasSide {};
int aliasDiamondValue(AliasDiamond d) { return valueBase(d); }
int aliasDiamondPointer(AliasDiamond* d) { return pointerBase(d); }
struct NumberBase { operator int() const { return 7; } };
class PrivateNumber : NumberBase {};
int inheritedNumber(int) { return 1; }
int inheritedNumber(...) { return 2; }
int privateInherited(PrivateNumber d) { return inheritedNumber(d); }
#include <vector>
int integerVector(const std::vector<int>&) { return 1; }
int explicitVectorSize() { return integerVector(1); }
int differentVector(std::vector<long> v) { return integerVector(v); }
`;

const detached = `int leftBody() { return 1; }
int rightBody() { return 2; }
struct Qualified {
  int pick() &;
  int pick() &&;
  int use(int) &;
  int use(int) &&;
};
int Qualified::pick() & { return leftBody(); }
int Qualified::pick() && { return rightBody(); }
int Qualified::use(int) & { return leftBody(); }
int Qualified::use(int) && { return rightBody(); }
int invokeLvalue(Qualified& q) { return q.pick() + q.use(1); }
int invokeRvalue() { return Qualified{}.pick() + Qualified{}.use(1); }
`;

const introduced = `struct Parent {};
struct Child : Parent {};
struct Base { int take(Parent*) { return 1; } };
struct Visitor : Base {
  using Base::take;
  int take(...) { return 2; }
};
int throughUsing(Child* p) { Visitor visitor; return visitor.take(p); }
struct NumberSource { operator int() const { return 7; } };
struct InheritedNumber : NumberSource {};
int fromNumber(int) { return 1; }
int fromNumber(...) { return 2; }
int useInheritedNumber(InheritedNumber v) { return fromNumber(v); }
struct Constructible { Constructible(int) {} };
struct InheritedCtor : Constructible { using Constructible::Constructible; };
int fromCtor(InheritedCtor) { return 1; }
int fromCtor(...) { return 2; }
int useInheritedCtor() { return fromCtor(7); }
`;

const controls = `struct VirtualRoot {};
struct VirtualLeft : virtual VirtualRoot {};
struct VirtualRight : virtual VirtualRoot {};
struct Joined : VirtualLeft, VirtualRight {};
int consumeRoot(VirtualRoot) { return 1; }
int virtualBase(Joined d) { return consumeRoot(d); }
struct Event {};
int consumeEvent(Event&&) { return 2; }
int castRvalue(Event&& event) { return consumeEvent(static_cast<Event&&>(event)); }
namespace library { struct QualifiedParent {}; struct QualifiedChild : QualifiedParent {}; }
int consumeQualified(const library::QualifiedParent&) { return 1; }
int consumeQualified(...) { return 2; }
int qualifiedBase(library::QualifiedChild d) { return consumeQualified(d); }
#include <vector>
int takeNumbers(const std::vector<int>&) { return 1; }
int takeNumbers(const std::vector<long>&) { return 2; }
int intVector(std::vector<int> v) { return takeNumbers(v); }
int longVector(std::vector<long> v) { return takeNumbers(v); }
`;

describe('C++ overload applicability and detached receivers', () => {
  const fixture = useFixture(
    'cpp-overload-refusals',
    {
      'rejected.cpp': rejected,
      'detached.cpp': detached,
      'using.cpp': introduced,
      'controls.cpp': controls,
    },
    { skipGraphPhases: true },
  );

  it.each([
    ['virtualBase', 'consumeRoot', 'consumeRoot(VirtualRoot)'],
    ['castRvalue', 'consumeEvent', 'consumeEvent(Event&&)'],
    ['qualifiedBase', 'consumeQualified', 'consumeQualified(const library::QualifiedParent&)'],
    ['intVector', 'takeNumbers', 'takeNumbers(const std::vector<int>&)'],
    ['longVector', 'takeNumbers', 'takeNumbers(const std::vector<long>&)'],
  ])('binds the compiler-selected argument in %s', (caller, name, signature) => {
    const result = fixture();
    const calls = getRelationships(result, 'CALLS').filter(
      (edge) => edge.source === caller && edge.target === name,
    );
    // Graph nodes store zero-based declaration rows. Resolution outcomes use one-based call lines.
    const row = controls.split('\n').findIndex((line) => line.includes(signature));
    expect(row).toBeGreaterThanOrEqual(0);
    expect(
      calls.map(({ rel }) => result.graph.getNode(rel.targetId)?.properties.startLine),
    ).toEqual([row]);
  });

  it.each([
    ['nullToBool', 'booleanOnly'],
    ['dropsConst', 'pointerOnly'],
    ['temporaryToLvalue', 'refOnly'],
    ['scopedToInt', 'integerOnly'],
    ['explicitConstructor', 'explicitOnly'],
    ['invalidMember', 'byPointer'],
    ['missingMemberArgument', 'byValue'],
    ['tooManyMemberArguments', 'byValue'],
    ['privateOperator', 'privateChoice'],
    ['protectedConstructor', 'protectedChoice'],
    ['ambiguousBase', 'valueBase'],
    ['inaccessibleBase', 'pointerBase'],
    ['aliasDiamondValue', 'valueBase'],
    ['aliasDiamondPointer', 'pointerBase'],
    ['privateInherited', 'inheritedNumber'],
    ['explicitVectorSize', 'integerVector'],
    ['differentVector', 'integerVector'],
  ])('refuses the compiler-rejected call in %s', (caller, name) => {
    const result = fixture();
    expect(
      getRelationships(result, 'CALLS').filter(
        (edge) => edge.source === caller && edge.target === name,
      ),
    ).toEqual([]);
    const oneBasedCallLine =
      rejected.split('\n').findIndex((line) => line.startsWith(`int ${caller}(`)) + 1;
    expect(oneBasedCallLine).toBeGreaterThan(0);
    expect(getResolutionOutcomes(result)).toContainEqual(
      expect.objectContaining({
        filePath: 'rejected.cpp',
        name,
        kind: 'suppressed',
        range: expect.objectContaining({ startLine: oneBasedCallLine }),
      }),
    );
  });

  it.each(['pick', 'use'])('attributes outgoing calls to the correct detached %s body', (name) => {
    const result = fixture();
    const edges = getRelationships(result, 'CALLS');
    const calls = edges.filter((edge) => edge.source === name);
    const invoked = edges.filter((edge) => edge.target === name);
    expect(new Set(invoked.map(({ rel }) => rel.targetId))).toEqual(
      new Set(calls.map(({ rel }) => rel.sourceId)),
    );
    const bindings = calls.map(({ rel, target }) => {
      const row = result.graph.getNode(rel.sourceId)?.properties.startLine;
      return [detached.split('\n')[row ?? -1]?.trim(), target];
    });
    const signature = name === 'pick' ? 'pick()' : 'use(int)';
    expect(bindings).toHaveLength(2);
    expect(bindings).toEqual(
      expect.arrayContaining([
        [`int ${signature} &;`, 'leftBody'],
        [`int ${signature} &&;`, 'rightBody'],
      ]),
    );
  });

  it.each([
    ['throughUsing', 'take', 'take(Parent*)'],
    ['useInheritedNumber', 'fromNumber', 'fromNumber(int)'],
    ['useInheritedCtor', 'fromCtor', 'fromCtor(InheritedCtor)'],
  ])('keeps the inherited conversion in contention for %s', (caller, name, signature) => {
    const result = fixture();
    const calls = getRelationships(result, 'CALLS').filter(
      (edge) => edge.source === caller && edge.target === name,
    );
    if (calls.length === 0) {
      expect(getResolutionOutcomes(result)).toContainEqual(
        expect.objectContaining({
          filePath: 'using.cpp',
          name,
          kind: 'suppressed',
          siteKind: 'call',
        }),
      );
    } else {
      expect(
        calls.map(({ rel }) => result.graph.getNode(rel.targetId)?.properties.startLine),
      ).toEqual([introduced.split('\n').findIndex((line) => line.includes(signature))]);
    }
  });
});
