import { describe, expect, it, getRelationships, useFixture } from '../../../support/fixtures.js';

// The expected declarations match the calls emitted by g++ -std=c++20 -O0.
const source = `struct RefReceiver {
  int choose(int&) && { return 1; }
  int choose(const int&) & { return 2; }
};
int lvalueReceiver(RefReceiver& h, int x) { return h.choose(x); }

struct CvReceiver {
  int chooseCv(int&) { return 1; }
  int chooseCv(const int&) const { return 2; }
};
int constReceiver(const CvReceiver& h, int x) { return h.chooseCv(x); }
int mutableReceiver(CvReceiver& h, int x) { return h.chooseCv(x); }
int pointerReceiver(const CvReceiver* h, int x) { return h->chooseCv(x); }

struct SameParameters {
  int take(int&) { return 1; }
  int take(int&) const { return 2; }
};
int mutableObject(SameParameters& m, int i) { return m.take(i); }
int immutableObject(const SameParameters& m, int i) { return m.take(i); }

struct Source { operator int() & { return 1; } };
int accept(int) { return 1; }
int accept(...) { return 2; }
int constSource(const Source& x) { return accept(x); }
int mutableSource(Source& x) { return accept(x); }
int temporarySource() { return accept(Source{}); }

struct RefSource { int value; operator int&() { return value; } };
int takeResult(int&&) { return 1; }
int takeResult(...) { return 2; }
int lvalueResult(RefSource x) { return takeResult(x); }
int takeLvalue(int&) { return 1; }
int takeLvalue(...) { return 2; }
int compatibleResult(RefSource x) { return takeLvalue(x); }

int bind(int&) { return 1; }
int bind(const int&) { return 2; }
int innerBinding(int x) { { const int x = 5; return bind(x); } }
int beforeInnerBinding(int x) { { int result = bind(x); const int x = 5; return result; } }

int widthLong(const long&) { return 1; }
int widthLong(int&&) { return 2; }
int longLiteral() { return widthLong(1L); }
int intLiteral() { return widthLong(1); }
int widthFloat(const float&) { return 1; }
int widthFloat(double&&) { return 2; }
int floatLiteral() { return widthFloat(1.0f); }
int doubleLiteral() { return widthFloat(1.0); }
int signedFloatLiteral() { return widthFloat(-0.5f); }
`;

// g++ -std=c++20 -pedantic-errors rejects this call as ambiguous.
const conflicting = `struct Mixed {
  int mixed(int&) const { return 1; }
  int mixed(const int&) { return 2; }
};
int conflictingRanks(Mixed& h, int x) { return h.mixed(x); }
`;

const sameArguments = `struct SameArguments {
  int use(int&) && { return 1; }
  int use(int&) & { return 2; }
};
int sameArguments(SameArguments& object, int x) { return object.use(x); }
`;

// After one conversion function the standard conversion of its result ranks the overloads.
// Each rank* caller is the compiler's pick (g++ -std=c++20 runs it); refuse* calls are
// rejected by g++ as ambiguous, because the sequences use different conversion functions.
const afterConversion = `struct Short { operator short() const { return 1; } };
struct Single { operator float() const { return 1; } };
int promoted(int) { return 1; }
int promoted(double) { return 2; }
int rankPromotion() { return promoted(Short{}); }
int widening(int) { return 1; }
int widening(double) { return 2; }
int rankFloatToDouble() { return widening(Single{}); }
int wider(long double) { return 1; }
int wider(double) { return 2; }
int rankFloatToWider() { return wider(Single{}); }
int truth(bool) { return 1; }
int truth(int) { return 2; }
int rankOverBool() { return truth(Short{}); }
struct TwoWays { operator short() const { return 1; } operator long() const { return 2; } };
int either(int) { return 1; }
int either(double) { return 2; }
int refuseTwoFunctions() { return either(TwoWays{}); }
struct FromInt { FromInt(int) {} };
struct FromLong { FromLong(long) {} };
int build(FromInt) { return 1; }
int build(FromLong) { return 2; }
int refuseTwoConstructors() { return build(1); }
namespace app { struct Box { Box(int) {} }; }
namespace other { struct Box { explicit Box(int) {} }; }
int qualifiedBuild(app::Box) { return 1; }
int qualifiedBuild(other::Box) { return 2; }
int qualifiedConstructor() { return qualifiedBuild(1); }
namespace alpha { struct Base {}; struct Derived : Base {}; }
namespace beta { struct Other { operator int() const { return 7; } }; struct Derived : Other {}; }
int qualifiedBase(alpha::Base const&) { return 3; }
int qualifiedBase(int) { return 4; }
int inheritedNamespace(alpha::Derived const& d) { return qualifiedBase(d); }
struct DefaultPack { template<class... Ts, int N = 0> DefaultPack(int, Ts...) {} };
int packCall(DefaultPack) { return 1; }
int packCall(...) { return 2; }
int zeroPackDefault() { return packCall(1); }
struct DeducedPack { template<class T, class... Ts> DeducedPack(T, Ts...) {} };
int deducePack(DeducedPack) { return 1; }
int deducePack(...) { return 2; }
int literalPack() { return deducePack(1); }
int namedPack(long value) { return deducePack(value); }
struct LargeDefault { template<class... Ts, int N = 40000> LargeDefault(int, Ts...) {} };
int largePack(LargeDefault) { return 1; }
int largePack(...) { return 2; }
int largeDefaultCall() { return largePack(1); }
namespace first { struct Choice { operator int() const { return 1; } }; }
namespace second { struct Choice {}; }
int qualifiedOp(int) { return 1; }
int qualifiedOp(...) { return 2; }
int fromFirst(first::Choice x) { return qualifiedOp(x); }
int fromSecond(second::Choice x) { return qualifiedOp(x); }
`;

const afterConversionTargets = [
  ['rankPromotion', 'promoted', 'int promoted(int)'],
  ['rankFloatToDouble', 'widening', 'int widening(double)'],
  ['rankFloatToWider', 'wider', 'int wider(double)'],
  ['rankOverBool', 'truth', 'int truth(int)'],
  ['qualifiedConstructor', 'qualifiedBuild', 'int qualifiedBuild(app::Box)'],
  ['inheritedNamespace', 'qualifiedBase', 'int qualifiedBase(alpha::Base const&)'],
  ['zeroPackDefault', 'packCall', 'int packCall(DefaultPack)'],
  ['literalPack', 'deducePack', 'int deducePack(DeducedPack)'],
  ['namedPack', 'deducePack', 'int deducePack(DeducedPack)'],
  ['largeDefaultCall', 'largePack', 'int largePack(LargeDefault)'],
  ['fromFirst', 'qualifiedOp', 'int qualifiedOp(int)'],
  ['fromSecond', 'qualifiedOp', 'int qualifiedOp(...)'],
];

// GraphNode.startLine is the zero-based Tree-sitter row of the declaration.
function declarationRow(sourceText: string, signature: string): number {
  const row = sourceText.split('\n').findIndex((line) => line.trim().startsWith(signature));
  expect(row).toBeGreaterThanOrEqual(0);
  return row;
}

const targets = [
  ['mutableObject', 'take', 'int take(int&) {'],
  ['immutableObject', 'take', 'int take(int&) const {'],
  ['longLiteral', 'widthLong', 'int widthLong(const long&)'],
  ['intLiteral', 'widthLong', 'int widthLong(int&&)'],
  ['floatLiteral', 'widthFloat', 'int widthFloat(const float&)'],
  ['doubleLiteral', 'widthFloat', 'int widthFloat(double&&)'],
  ['signedFloatLiteral', 'widthFloat', 'int widthFloat(const float&)'],
  ['lvalueReceiver', 'choose', 'int choose(const int&) &'],
  ['constReceiver', 'chooseCv', 'int chooseCv(const int&) const'],
  ['mutableReceiver', 'chooseCv', 'int chooseCv(int&)'],
  ['pointerReceiver', 'chooseCv', 'int chooseCv(const int&) const'],
  ['constSource', 'accept', 'int accept(...)'],
  ['mutableSource', 'accept', 'int accept(int)'],
  ['temporarySource', 'accept', 'int accept(...)'],
  ['lvalueResult', 'takeResult', 'int takeResult(...)'],
  ['compatibleResult', 'takeLvalue', 'int takeLvalue(int&)'],
  ['innerBinding', 'bind', 'int bind(const int&)'],
  ['beforeInnerBinding', 'bind', 'int bind(int&)'],
];

describe('C++ overloads with qualified receivers and conversion results', () => {
  const result = useFixture(
    'cpp-object-conversions',
    { 'objects.cpp': source, 'ambiguous.cpp': conflicting, 'same.cpp': sameArguments },
    { skipGraphPhases: true },
  );

  it('keeps competing receiver and argument preferences ambiguous', () => {
    const edges = getRelationships(result(), 'CALLS').filter(
      (edge) => edge.source === 'conflictingRanks' && edge.target === 'mixed',
    );
    expect(edges).toEqual([]);
  });

  it('links the lvalue receiver to its lvalue-qualified overload', () => {
    const pipeline = result();
    const rows = getRelationships(pipeline, 'CALLS')
      .filter(({ source, target }) => source === 'sameArguments' && target === 'use')
      .map(({ rel }) => pipeline.graph.getNode(rel.targetId)?.properties.startLine);
    expect(rows).toEqual([declarationRow(sameArguments, 'int use(int&) & {')]);
  });

  it.each(targets)(
    '%s calls %s at the compiler-selected declaration',
    (caller, callee, signature) => {
      const pipeline = result();
      const edges = getRelationships(pipeline, 'CALLS').filter(
        (edge) => edge.source === caller && edge.target === callee,
      );
      const sourceLines = edges.map(
        ({ rel }) => pipeline.graph.getNode(rel.targetId)?.properties.startLine,
      );
      expect(sourceLines).toEqual([declarationRow(source, signature)]);
    },
  );
});

describe('out-of-class bodies of equally shaped member overloads', () => {
  const fixture = useFixture('cpp-detached-member-shape', {
    'members.cpp': `struct A {
  int take(int&);
  int take(int&) const;
};
int nonConstBody() { return 1; }
int constBody() { return 2; }
int A::take(int&) { return nonConstBody(); }
int A::take(int&) const { return constBody(); }
int readConst(const A& object, int value) { return object.take(value); }
int readMutable(A& object, int value) { return object.take(value); }
int main() { A object; return readConst(object, 0) != 2 || readMutable(object, 0) != 1; }
`,
  });
  it('attributes the helper calls to the matching receiver qualifications', () => {
    const pipeline = fixture();
    const calls = getRelationships(pipeline, 'CALLS');
    const bodies = calls
      .filter(({ source, target }) => source === 'take' && target.endsWith('Body'))
      .map(({ rel, target }) => [
        target,
        pipeline.graph.getNode(rel.sourceId)?.properties.isConst === true,
      ]);
    expect(bodies).toHaveLength(2);
    expect(bodies).toEqual(
      expect.arrayContaining([
        ['constBody', true],
        ['nonConstBody', false],
      ]),
    );
    for (const [caller, body] of [
      ['readMutable', 'nonConstBody'],
      ['readConst', 'constBody'],
    ]) {
      const invocation = calls.find(({ source, target }) => source === caller && target === 'take');
      const helper = calls.find(({ source, target }) => source === 'take' && target === body);
      expect(invocation?.rel.targetId).toBe(helper?.rel.sourceId);
    }
  });
});

describe('C++ standard conversion after a conversion function', () => {
  const result = useFixture(
    'cpp-after-conversion',
    { 'after.cpp': afterConversion },
    { skipGraphPhases: true },
  );

  it.each(afterConversionTargets)(
    '%s calls %s at the compiler-selected declaration',
    (caller, callee, signature) => {
      const pipeline = result();
      const rows = getRelationships(pipeline, 'CALLS')
        .filter((edge) => edge.source === caller && edge.target === callee)
        .map(({ rel }) => pipeline.graph.getNode(rel.targetId)?.properties.startLine);
      expect(rows).toEqual([declarationRow(afterConversion, signature)]);
    },
  );

  it.each([
    ['refuseTwoFunctions', 'either'],
    ['refuseTwoConstructors', 'build'],
  ])('keeps %s unresolved because its sequences use different conversions', (caller, callee) => {
    expect(
      getRelationships(result(), 'CALLS').filter(
        (edge) => edge.source === caller && edge.target === callee,
      ),
    ).toEqual([]);
  });
});

describe('C++ conversions with a condition', () => {
  const result = useFixture('cpp-conditional-conversions', {
    'main.cpp': `template<class T> struct Box {
  Box(int) requires (sizeof(T) == 1) = delete;
  Box(long);
};
template<bool B> struct Value {
  operator int() const requires (B) = delete;
  operator long() const;
};
struct Source { explicit(sizeof(long) == 8) operator int() const = delete; operator long() const; };
struct Target { explicit(sizeof(long) == 8) Target(int) = delete; Target(long); };
namespace api {
void box(Box<int>);
void value(int);
void source(int);
void target(Target);
}
void constrainedConstructor() { api::box(1); }
void constrainedOperator(Value<false> v) { api::value(v); }
void conditionalOperator(Source s) { api::source(s); }
void conditionalConstructor() { api::target(1); }`,
  });

  it('keeps the call if the condition can remove the better conversion', () => {
    const calls = getRelationships(result(), 'CALLS').map(({ source, target }) => [source, target]);
    expect(calls.sort()).toEqual([
      ['conditionalConstructor', 'target'],
      ['conditionalOperator', 'source'],
      ['constrainedConstructor', 'box'],
      ['constrainedOperator', 'value'],
    ]);
  });
});

describe('C++ conversions to a base with unknown arguments', () => {
  const result = useFixture('cpp-unknown-base-tie', {
    'main.cpp': `#include "external.h"
template<class T> struct Outer { struct Inner {}; };
struct Base {};
struct Derived : Outer<external::X>::Inner, Base {};
void tie(Outer<external::Y>::Inner*);
void tie(Base*);
void exact(Outer<external::Y>::Inner*);
void exact(Derived*);
void unknown(Derived* d) { tie(d); }
void better(Derived* d) { exact(d); }`,
  });

  it('leaves two conversions of the same rank open', () => {
    const calls = getRelationships(result(), 'CALLS').map(({ source, target }) => [source, target]);
    expect(calls).toEqual([['better', 'exact']]);
  });
});

describe('C++ overloads of a class template called through a derived class', () => {
  const result = useFixture('cpp-bound-base-overloads', {
    'main.cpp': `#include <string>
template<class T> struct Box { T value; };
template<class D> struct Equal { void same(const D&) {} void same(int) {} };
struct Value : Equal<Value> {};
template<class T> struct List {
  void add(const T&) {}
  void add(const List<T>&) {}
  void add(const char*) {}
};
struct Numbers : List<int> {};
template<class T> struct Sink { void put(Box<T>) {} void put(int) {} };
struct Chars : Sink<char> {};
struct Derived : Box<char> {};
struct A {};
struct B {};
template<class T> struct Handler { void on(const T&) {} };
struct All : Handler<A>, Handler<B> {
  using Handler<A>::on;
  using Handler<B>::on;
  void on(int) {}
};
void ownType(Value v) { v.same(v); }
void ownNumber(Value v) { v.same(1); }
void text(Numbers n) { n.add("x"); }
void list(Numbers n) { n.add(n); }
void temporary(Chars c) { c.put(Box<char>()); }
void derived(Chars c, Derived d) { c.put(d); }
void number(Chars c) { c.put(1); }
void twoInstances(All a) { a.on(1); }`,
  });

  it('binds the parameters and keeps the overloads it cannot bind', () => {
    const targets = getRelationships(result(), 'CALLS').map(({ source, rel }) => [
      source,
      rel.targetId.replace(/^.*?:.*?:|~(?:shape|c):.*$/g, ''),
    ]);
    expect(targets.sort()).toEqual([
      ['derived', 'Sink.put#1~Box<T>'],
      ['list', 'List.add#1~List<T>'],
      ['number', 'Sink.put#1~int'],
      ['ownNumber', 'Equal.same#1~int'],
      ['ownType', 'Equal.same#1~D'],
      ['temporary', 'Sink.put#1~Box<T>'],
      ['text', 'List.add#1~char'],
      ['twoInstances', 'All.on#1'],
    ]);
  });
});

describe('C++ classes with several names', () => {
  const result = useFixture('cpp-renamed-argument-classes', {
    'main.cpp': `#include <string>
#include <filesystem>
namespace base { struct Text {}; }
namespace lib {
using base::Text;
void any(const Text&) {}
void any(...) {}
void pointer(const Text&) {}
void pointer(const char*) {}
}
using std::string;
namespace fs = std::filesystem;
struct View { View(const std::string&) {} };
template<class T> struct Log { void log(const T&) {} void log(const string&) {} };
struct ViewLog : Log<View> {};
namespace io { void open(const fs::path&) {} void open(...) {} }
void usingClass(lib::Text t) { lib::any(t); lib::pointer(t); }
void usingString(ViewLog l, std::string s) { l.log(s); }
void unknownAlias(std::filesystem::path p) { io::open(p); }`,
  });

  it('matches both names and does not select the ellipsis instead', () => {
    const targets = getRelationships(result(), 'CALLS').map(({ source, rel }) => [
      source,
      rel.targetId.replace(/^.*?:.*?:|~(?:shape|c):.*$/g, ''),
    ]);
    expect(targets.sort()).toEqual([
      ['usingClass', 'any#1~Text'],
      ['usingClass', 'pointer#1~Text'],
      ['usingString', 'Log.log#1~string'],
    ]);
  });
});

describe('C++ constexpr arguments', () => {
  const result = useFixture('cpp-constexpr-arguments', {
    'main.cpp': `struct Item { int go(); int go() const; };
constexpr int number = 4;
constexpr Item item{};
constexpr int compute() { return 1; }
int take(int&);
int take(const int&);
void constant() { take(number); }
void object() { item.go(); }
void computed() { int value = compute(); take(value); }`,
  });

  it('treats a constexpr variable as const', () => {
    const targets = getRelationships(result(), 'CALLS').map(({ source, rel }) => [
      source,
      rel.targetId.replace(/^.*?:.*?:/, ''),
    ]);
    expect(targets.sort()).toEqual([
      ['computed', 'compute#0'],
      ['computed', 'take#1~int~shape:int:none:lvalue-ref:0'],
      ['constant', 'take#1~int~shape:int:const:lvalue-ref:0'],
      ['object', 'Item.go#0$const'],
    ]);
  });
});

describe('C++ overloads on instances of a class template', () => {
  const result = useFixture('cpp-template-instance-overloads', {
    'main.cpp': `#include <memory>
#include <string>
#include <string_view>
using std::shared_ptr;
template<class T> struct Box {};
struct Item {};
struct Other {};
using Alias = Item;
struct FromBox { FromBox(Box<Item> b) {} };
struct FromShared { FromShared(std::shared_ptr<Item> p) {} };
void exact(const Box<Item>& b) {}
void exact(const FromBox& b) {}
void exact(...) {}
void pointee(const std::shared_ptr<Item>& p) {}
void pointee(const std::shared_ptr<Other>& p) {}
void spelled(std::shared_ptr<Item> p) {}
void spelled(FromShared p) {}
void deduced(FromBox b) {}
template<class T> void deduced(const Box<T>& b) {}
void view(int n) {}
void view(std::string_view s) {}
struct Volatile { Volatile(const volatile std::string& s) {} };
void changing(std::string_view s) {}
void changing(Volatile s) {}
namespace app {
struct Part {};
void pointer(Box<Part>* b) {}
void pointer(void* b) {}
}
void sameInstance(Box<Item> b) { exact(b); }
void otherInstance(Box<Other> b) { exact(b); }
void aliasedInstance(Box<Alias> b) { exact(b); }
void sharedItem(std::shared_ptr<Item> p) { pointee(p); }
void sharedOther(std::shared_ptr<Other> p) { pointee(p); }
void shortName(shared_ptr<Item> p) { spelled(p); }
void openArgument(Box<Item> b) { deduced(b); }
void text(const std::string& s) { view(s); }
void volatileText(volatile std::string& s) { changing(s); }
void qualified(Box<app::Part>* b) { app::pointer(b); }`,
  });

  // In openArgument, T is deduced, so the template fits without a conversion.
  it('compares the template arguments before any conversion', () => {
    const targets = getRelationships(result(), 'CALLS').map(({ source, rel }) => [
      source,
      rel.targetId.replace(/^.*?:.*?:|~(?:shape|c):.*$/g, ''),
    ]);
    expect(targets.sort()).toEqual([
      ['aliasedInstance', 'exact#1~Box'],
      ['openArgument', 'deduced#1~Box'],
      ['otherInstance', 'exact'],
      ['qualified', 'pointer#1~Box'],
      ['sameInstance', 'exact#1~Box'],
      ['sharedItem', 'pointee#1~std::shared_ptr<Item>'],
      ['sharedOther', 'pointee#1~std::shared_ptr<Other>'],
      ['shortName', 'spelled#1~std::shared_ptr<Item>'],
      ['text', 'view#1~string_view'],
      ['volatileText', 'changing#1~Volatile'],
    ]);
  });
});

describe('C++ overloads on instances with types from other libraries', () => {
  const result = useFixture('cpp-open-instance-overloads', {
    'main.cpp': `#include <cstddef>
#include <cstdint>
#include <memory>
using std::shared_ptr;
template<class T> struct Box {};
void two(Box<std::uint32_t>*) {}
void two(const Box<std::size_t>*) {}
void one(Box<std::uint32_t>*) {}
void one(const Box<std::uint32_t>*) {}
void other(std::shared_ptr<char>) {}
void other(...) {}
void unknown(Box<std::uint64_t>* b) { two(b); }
void sameType(Box<std::uint32_t>* b) { one(b); }
void constant(const Box<std::uint32_t>* b) { one(b); }
void shortName(shared_ptr<int> p) { other(p); }
void sameShortName(shared_ptr<char> p) { other(p); }`,
  });

  // unknown has no call: std::uint64_t is std::size_t on some targets only.
  it('does not take two instances for one type', () => {
    const targets = getRelationships(result(), 'CALLS').map(({ source, rel }) => [
      source,
      rel.targetId.replace(/^.*?:.*?:/, ''),
    ]);
    expect(targets.sort()).toEqual([
      ['constant', 'one#1~Box~shape:Box:const:pointer:1'],
      ['sameShortName', 'other#1~std::shared_ptr<char>'],
      ['sameType', 'one#1~Box~shape:Box:none:pointer:1'],
      ['shortName', 'other'],
    ]);
  });
});

describe('C++ base overloads on the template itself', () => {
  const result = useFixture('cpp-own-instance-overloads', {
    'main.cpp': `template<class T, int N> struct Array {
  void add(T value) {}
  void add(const Array<T, N>& other) {}
};
constexpr int size = 3;
struct Three : Array<int, size> {};
void own(Three a, Three b) { a.add(b); }
void element(Three a) { a.add(1); }`,
  });

  it('converts a derived object although the size is not known', () => {
    const targets = getRelationships(result(), 'CALLS').map(({ source, rel }) => [
      source,
      rel.targetId.replace(/^.*?:.*?:|~(?:shape|c):.*$/g, ''),
    ]);
    expect(targets.sort()).toEqual([
      ['element', 'Array.add#1~T'],
      ['own', 'Array.add#1~Array<T, N>'],
    ]);
  });
});
