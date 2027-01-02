import {
  describe,
  expect,
  getRelationships,
  it,
  type PipelineResult,
  useFixture,
} from '../../../support/fixtures.js';

function calls(result: PipelineResult) {
  return getRelationships(result, 'CALLS')
    .map(({ source, rel }) => [source, rel.targetId])
    .sort();
}

function functionIds(result: PipelineResult, name: RegExp) {
  return [...result.graph.iterNodes()]
    .filter(({ label, properties }) => label === 'Function' && name.test(properties.name))
    .map(({ id }) => id)
    .sort();
}

describe('C++ overloads that share a declaration', () => {
  const result = useFixture('cpp-namespace-multi-declarator-positions', {
    'main.cpp': `namespace a { long long f(), f(int); }
namespace b { long long f(), f(int); }
void a0() { a::f(); }
void a1() { a::f(1); }
void b0() { b::f(); }
void b1() { b::f(1); }`,
  });

  it('joins both identifiers to the declaration in their own namespace', () => {
    expect(
      getRelationships(result(), 'CALLS')
        .map(({ source, rel }) => [source, rel.targetId])
        .sort(),
    ).toEqual([
      ['a0', 'Function:main.cpp:f#0~namespace:a'],
      ['a1', 'Function:main.cpp:f#1~int~namespace:a'],
      ['b0', 'Function:main.cpp:f#0~namespace:b'],
      ['b1', 'Function:main.cpp:f#1~int~namespace:b'],
    ]);
  });
});

describe('C++ methods that share a declaration', () => {
  const result = useFixture('cpp-member-multi-declarators', {
    'main.cpp': `struct S { int *first(int), second(int, int), &third(double, double, double); };
void one(S s) { s.first(1); }
void two(S s) { s.second(1, 2); }
void three(S s) { s.third(1, 2, 3); }`,
  });

  // The ID of each method still counts the parameters of the first declarator.
  it('reads the parameters of the called declarator', () => {
    expect(calls(result())).toEqual([
      ['one', 'Method:main.cpp:S.first#1'],
      ['three', 'Method:main.cpp:S.third#1'],
      ['two', 'Method:main.cpp:S.second#1'],
    ]);
  });
});

describe('C++ transparent namespaces', () => {
  const result = useFixture('cpp-transparent-namespace-identity', {
    'main.cpp': `namespace N {
  struct A { struct Inner { void h() {} }; };
  namespace {
    struct A { struct Inner { void h() {} }; };
    struct D : A::Inner {};
    void test(D d) { d.h(); }
  }
}
namespace local { struct X { void read() {} }; }
struct Other : local::X {};
void inherited(Other x) { x.read(); }
void qualified(local::X x) { x.read(); }`,
    'other.cpp': 'namespace local { namespace { struct X { void read() {} }; } }',
  });

  it('distinguishes the local base from the visible outer class and a different file', () => {
    expect(
      getRelationships(result(), 'EXTENDS')
        .map(({ rel }) => rel.targetId)
        .sort(),
    ).toEqual(['Struct:main.cpp:N.@anon1.A.Inner', 'Struct:main.cpp:local.X']);
    const read = 'Method:main.cpp:local.X.read#0';
    expect(
      getRelationships(result(), 'CALLS')
        .map(({ source, rel }) => [source, rel.targetId])
        .sort(),
    ).toEqual([
      ['inherited', read],
      ['qualified', read],
      ['test', 'Method:main.cpp:N.@anon1.A.Inner.h#0'],
    ]);
  });
});

describe('C++ class specialization scope', () => {
  const result = useFixture('cpp-specialization-shadowed-global', {
    'main.cpp': `namespace N { constexpr int value = 1; }
template<class, class> struct Box;
template<class N> struct Box<N, decltype(N::value)> { struct Inner {}; };
template<class N> struct Box<N, decltype(::N::value)> { struct Inner {}; };`,
  });

  it('distinguishes a dependent name from the global qualified name', () => {
    expect(
      [...result().graph.iterNodes()]
        .filter(({ id }) => id.endsWith('.Inner'))
        .map(({ id }) => id)
        .sort(),
    ).toEqual([
      'Struct:main.cpp:Box<N,decltype(.N.value)>.Inner',
      'Struct:main.cpp:Box<N,decltype(N.value)>.Inner',
    ]);
  });
});

describe('C++ class specializations with a type from another library', () => {
  const result = useFixture('cpp-external-specialization', {
    'forward.h': `template<class T> struct Codec;`,
    'codec.h': `#include "forward.h"
template<class T> struct Codec { void run() {} };`,
    'number.h': `#include "codec.h"
template<> struct Codec<int> { void run() {} };`,
    'main.cpp': `#include <cstdint>
#include <string>
#include "number.h"
struct User {};
namespace ser {
template<class T> struct Text { static void encode(); };
template<> struct Text<std::string> { static void encode(); };
}
void otherClass() { ser::Text<User>::encode(); }
void sameClass() { ser::Text<std::string>::encode(); }
void sameNumber(Codec<int> c) { c.run(); }
void unknownNumber(Codec<std::int32_t> c) { c.run(); }`,
  });

  it('selects the primary only if no specialization can match', () => {
    const targets = getRelationships(result(), 'CALLS').map(({ source, rel }) => [
      source,
      rel.targetId.replace(/^\w+:|#.*$/g, ''),
    ]);
    expect(targets.sort()).toEqual([
      ['otherClass', 'main.cpp:ser.Text.encode'],
      ['sameClass', 'main.cpp:ser.Text<std::string>.encode'],
      ['sameNumber', 'number.h:Codec<int>.run'],
    ]);
  });
});

describe('C++ class specializations on a size', () => {
  const result = useFixture('cpp-sizeof-specialization', {
    'forward.h': `template<int N> struct Store;`,
    'store.h': `#include "forward.h"
template<int N> struct Store { void run() {} };`,
    'special.h': `#include "store.h"
template<> struct Store<4> { void run() {} };`,
    'main.cpp': `#include "special.h"
struct Item { int value; };
void fixedSize(Store<sizeof(int)> s) { s.run(); }
void otherSize(Store<sizeof(char)> s) { s.run(); }
void unknownSize(Store<sizeof(Item)> s) { s.run(); }
void number(Store<5> s) { s.run(); }`,
  });

  it('compares only sizes that LP64 and LLP64 targets agree on', () => {
    const targets = getRelationships(result(), 'CALLS').map(({ source, rel }) => [
      source,
      rel.targetId.replace(/^\w+:|#.*$/g, ''),
    ]);
    expect(targets.sort()).toEqual([
      ['fixedSize', 'special.h:Store<4>.run'],
      ['number', 'store.h:Store.run'],
      ['otherSize', 'store.h:Store.run'],
    ]);
  });
});

describe('C++ class specializations on the size of a built-in type', () => {
  const result = useFixture('cpp-sizeof-builtin', {
    'main.cpp': `template<unsigned long N> struct Store { void run() {} };
template<> struct Store<1> { void run() {} };
template<> struct Store<2> { void run() {} };
template<> struct Store<4> { void run() {} };
template<> struct Store<8> { void run() {} };
template<int N, class T> struct Pair { void run() {} };
template<> struct Pair<sizeof(long), int> { void run() {} };
template<class...> struct List { void run() {} };
template<class T> struct List<T, int> { void run() {} };
template<int...> struct Numbers { void run() {} };
template<> struct Numbers<1, sizeof(long)> { void run() {} };
void unsignedInt(Store<sizeof(unsigned)> s) { s.run(); }
void boolean(Store<sizeof(bool)> s) { s.run(); }
void unsignedShort(Store<sizeof(unsigned short int)> s) { s.run(); }
void longLong(Store<sizeof(unsigned long long int)> s) { s.run(); }
void constInt(Store<sizeof(const int)> s) { s.run(); }
void character(Store<sizeof(char16_t)> s) { s.run(); }
void otherType(Pair<8, double> p) { p.run(); }
void sameSize(Pair<sizeof(long), int> p) { p.run(); }
void impossibleSize(Pair<0, int> p) { p.run(); }
void targetSize(Pair<8, int> p) { p.run(); }
void shorter(List<char> l) { l.run(); }
void sameLength(List<char, int> l) { l.run(); }
void shorterNumbers(Numbers<1> n) { n.run(); }`,
  });

  // targetSize has no call: long has 4 or 8 bytes.
  it('leaves only a size open that depends on the target', () => {
    const targets = getRelationships(result(), 'CALLS').map(({ source, rel }) => [
      source,
      rel.targetId.replace(/^\w+:main\.cpp:|\.run#.*$/g, ''),
    ]);
    expect(targets.sort()).toEqual([
      ['boolean', 'Store<1>'],
      ['character', 'Store<2>'],
      ['constInt', 'Store<4>'],
      ['impossibleSize', 'Pair'],
      ['longLong', 'Store<8>'],
      ['otherType', 'Pair'],
      ['sameLength', 'List<T, int>'],
      ['sameSize', 'Pair<sizeof(long), int>'],
      ['shorter', 'List'],
      ['shorterNumbers', 'Numbers'],
      ['unsignedInt', 'Store<4>'],
      ['unsignedShort', 'Store<2>'],
    ]);
  });
});

describe('C++ bases from an unnamed namespace', () => {
  const result = useFixture('cpp-unnamed-namespace-base', {
    'main.cpp': `namespace n {
namespace { struct Outer { struct Base { void run() {} }; }; }
struct Hidden : Outer::Base {};
}
namespace m { struct Outer { struct Base { void run() {} }; }; struct Named : Outer::Base {}; }
struct Outer { struct Base { void run() {} }; };
struct Global : Outer::Base {};
void hidden(n::Hidden x) { x.run(); }
void named(m::Named x) { x.run(); }
void global(Global x) { x.run(); }`,
  });

  it('prefers the base in the namespace of the class', () => {
    expect(calls(result())).toEqual([
      ['global', 'Method:main.cpp:Outer.Base.run#0'],
      ['hidden', expect.stringMatching(/^Method:main\.cpp:n\.@\w+\.Outer\.Base\.run#0$/)],
      ['named', 'Method:main.cpp:m.Outer.Base.run#0'],
    ]);
  });
});

describe('C++ global explicit specializations', () => {
  const result = useFixture('cpp-global-explicit-specializations', {
    'main.cpp': `constexpr int n = 1;
template<int> struct Value;
template<> struct Value<[](int n) { return +::n; }(2)> { struct Inner {}; };
template<> struct Value<[](int n) { return +n; }(2)> { struct Inner {}; };
namespace G { struct Tag {}; }
template<class> struct Box;
template<> struct Box<::G::Tag> { struct Inner { template<class T> void f(T); }; };
template<class T> void Box<::G::Tag>::Inner::f(T) {}`,
  });

  it('keeps a global name distinct from a lambda parameter in a template argument', () => {
    expect(
      [...result().graph.iterNodes()]
        .map(({ id }) => id)
        .filter((id) => id.startsWith('Struct:main.cpp:Value<') && id.endsWith('.Inner'))
        .sort(),
    ).toEqual([
      'Struct:main.cpp:Value<[](int n){return+.n;}(2)>.Inner',
      'Struct:main.cpp:Value<[](int n){return+n;}(2)>.Inner',
    ]);
  });

  it('joins a member template definition to its specialized owner', () => {
    const methods = [...result().graph.iterNodes()].filter(({ label }) => label === 'Method');
    expect(methods).toHaveLength(1);
    expect(methods[0].id).toContain('Box<G.Tag>.Inner.f#1');
  });
});

describe('C++ pointer conversions and lambda declarators', () => {
  const result = useFixture('cpp-pointer-and-lambda-declarators', {
    'main.cpp': `#include <functional>
namespace n { struct S { S(S*) {} }; }
void take(n::S) {}
void take(...) {}
std::function<void()> a = [] {}, b = [] {};
void test(n::S* p) { take(p); a(); b(); }`,
  });

  it('ranks S(S*) ahead of ellipsis and keeps both callables', () => {
    expect(
      getRelationships(result(), 'CALLS')
        .filter(({ source }) => source === 'test')
        .map(({ rel }) => rel.targetId)
        .sort(),
    ).toEqual(['Function:main.cpp:a', 'Function:main.cpp:b', 'Function:main.cpp:take#1~S']);
  });
});

describe('C++ template redeclaration with renamed parameters', () => {
  const result = useFixture('cpp-renamed-template-redeclaration', {
    'main.cpp': `template<class A, class B> struct Pair { void run() {} };
using Int = int;
template<class T = int> Pair<T, Int> make();
template<class U> Pair<U, int> make() { return {}; }
void use() { make().run(); }`,
  });

  it('pairs them through an alias beside the parameter in the return type', () => {
    const { graph } = result();
    const calls = getRelationships(result(), 'CALLS').map(({ rel }) => graph.getNode(rel.targetId));
    const made = calls.filter((node) => node?.properties.name === 'make');
    expect(made.map((node) => node?.properties.startLine)).toEqual([3]);
  });
});

describe('C++ template redeclaration with an equivalent return type', () => {
  const result = useFixture('cpp-template-return-identity', {
    'types.hpp': `struct Far { void run() {} };
using Hidden = Far;
template<class T> using HiddenBox = T*;`,
    'main.cpp': `#include "types.hpp"
struct S { void run() {} };
template<class> struct Box { void run() {} };
using R = S;
using B = Box<int>;
typedef S *P, &Ref;
template<class T> using BoxOf = Box<T>;
template<class T = int> R alias();
template<class T> S alias() { return {}; }
template<class T = int> B instance();
template<class T> Box<int> instance() { return {}; }
template<class T = int> const P pointer();
template<class T> S* const pointer() { return nullptr; }
template<class T = int> Ref&& reference();
template<class T> S& reference() { static S s; return s; }
template<class T = int> BoxOf<T> dependent();
template<class T> Box<T> dependent() { return {}; }
template<class T = int> Hidden header();
template<class T> Far header() { return {}; }
template<class T = int> Box<Hidden> nested();
template<class T> Box<Far> nested() { return {}; }
template<class T = int> HiddenBox<T> unknown();
template<class T> T* unknown() { return nullptr; }
namespace n {
using R = S;
template<class T = int> R reopened();
template<class T = int> ::S qualified();
}
namespace n {
template<class T> S reopened() { return {}; }
template<class T> S qualified() { return {}; }
}
namespace { struct Inner {}; template<class T = int> Inner unnamed(); }
namespace { template<class T> ::Inner unnamed() { return {}; } }
using Outer = Inner;
template<class T = int> Outer outside();
template<class T> Inner outside() { return {}; }
void useAlias() { alias().run(); }
void useReopened() { n::reopened().run(); }`,
  });

  it('keeps the prototype and its body on one node', () => {
    const one = (name: string) => `Function:main.cpp:${name}#0~c:16619u1`;
    const names = [
      'alias',
      'dependent',
      'header',
      'instance',
      'nested',
      'outside',
      'pointer',
      'qualified',
      'reference',
      'reopened',
      'unknown',
      'unnamed',
    ];
    expect(functionIds(result(), /^(?!use)/)).toEqual(names.map(one));
    const run = 'Method:main.cpp:S.run#0';
    expect(calls(result())).toEqual([
      ['useAlias', one('alias')],
      ['useAlias', run],
      ['useReopened', one('reopened')],
      ['useReopened', run],
    ]);
  });
});

describe('C++ templates that differ only in their return type', () => {
  const result = useFixture('cpp-template-return-distinction', {
    'main.cpp': `#include <type_traits>
#include <string>
struct S {};
struct W {};
template<class> struct Box {};
using R = S;
using P = S*;
namespace a { struct S {}; }
template<class T = int> R three();
template<class T> S three() { return {}; }
template<class T> W three() { return {}; }
template<class T = int> S scoped();
template<class T> a::S scoped() { return {}; }
template<class T = int> const P pointer();
template<class T> const S* pointer() { return nullptr; }
template<class T = int> Box<R> instance();
template<class T> Box<W> instance() { return {}; }
namespace n { struct S {}; template<class T = int> S shadow(); template<class T> ::S shadow(); }
template<class T> std::enable_if_t<std::is_integral_v<T>, std::string> trait(T);
template<class T> std::enable_if_t<!std::is_integral_v<T>, std::string> trait(T) { return {}; }
template<class T> typename std::enable_if<std::is_integral<T>::value>::type member(T);
template<class T>
typename std::enable_if<std::is_pointer<T>::value>::type member(T) {}
namespace { struct S {}; template<class T = int> S hidden(); template<class T> ::S hidden(); }
namespace m {
struct S {};
using Direct = S;
inline namespace v { struct S {}; template<class T = int> S nearer(); template<class T> Direct nearer(); }
}`,
  });

  it('keeps one node for every distinct type', () => {
    const ids = functionIds(result(), /./).map((id) =>
      decodeURIComponent(id).replace(/^Function:main\.cpp:(.*)~c:\w+$/, '$1'),
    );
    expect(ids).toEqual([
      'hidden#0~return:::S',
      'hidden#0~return:S',
      'instance#0~return:Box<R>',
      'instance#0~return:Box<W>',
      'member#1~T~return:typename std::enable_if<std::is_integral<T>::value>::type',
      'member#1~T~return:typename std::enable_if<std::is_pointer<T>::value>::type',
      'nearer#0~return:Direct',
      'nearer#0~return:S',
      'pointer#0~return:const P',
      'pointer#0~return:const S*',
      'scoped#0~return:S',
      'scoped#0~return:a::S',
      'shadow#0~return:::S',
      'shadow#0~return:S',
      'three#0~return:R',
      'three#0~return:W',
      'trait#1~T~return:std::enable_if_t<!std::is_integral_v<T>, std::string>',
      'trait#1~T~return:std::enable_if_t<std::is_integral_v<T>, std::string>',
    ]);
  });
});

describe('C++ class defaults supplied by a forward declaration', () => {
  const result = useFixture('cpp-forward-named-defaults', {
    'main.cpp': `struct Widget { void outer() {} };
template<class T = Widget> struct Box;
template<class T> struct Box { void run() {} };
using A = Box<>;
struct Child : A {};
void alias() { A a; a.run(); }
void derived() { Child c; c.run(); }
void direct() { Box<> b; b.run(); }
void reference(Box<>& b) { b.run(); }
namespace n { using Local = Widget; template<class T = Local*> struct Open; }
namespace n { template<class T> struct Open { void run() {} }; }
void reopened() { n::Open<> b; b.run(); }
namespace m {
template<class T = Widget> struct Late;
struct Widget {};
template<class T> struct Late { void run() {} };
template<> struct Late< ::Widget> { void exact() {} };
template<> struct Late<Widget> { void wrong() {} };
}
struct Far : m::Late<> {};
void rebound() { m::Late<> b; b.exact(); }
void inherited() { Far f; f.exact(); }
void badRebound() { m::Late<> b; b.wrong(); }
void badInherited() { Far f; f.run(); }
template<class> struct Vec {};
template<class T, class U = Vec<T>> struct List;
template<class X, class Y> struct List { void run() {} };
template<class X> struct List<X, Vec<X>> { void part() {} };
void renamed() { List<int> l; l.part(); }
void badRenamed() { List<int> l; l.run(); }
template<class T, class U = Widget> struct Clash;
template<class Widget, class U> struct Clash { void run() {} };
template<class T> struct Clash<T, T> { void same() {} };
void badClash() { Clash<int> c; c.same(); }
constexpr int Size = 3;
template<int I = Size> struct Buffer;
template<int I> struct Buffer { void run() {} };
template<int I = Size> struct Array { void run() {} };
struct Sized : Buffer<> {};
void constant(Buffer<>& b) { b.run(); }
void constantBody() { Array<> a; a.run(); }
template<int I = Size> struct Exact { void run() {} };
template<> struct Exact<3> { void exact() {} };
void badConstant() { Exact<> e; e.run(); }`,
  });

  it('looks the name up where the default was written', () => {
    const box = 'Method:main.cpp:Box.run#0~c:16619u1';
    const exact = 'Method:main.cpp:m.Late< ::Widget>.exact#0';
    expect(calls(result())).toEqual([
      ['alias', box],
      ['constant', 'Method:main.cpp:Buffer.run#0'],
      ['constantBody', 'Method:main.cpp:Array.run#0~c:1dta5on'],
      ['derived', box],
      ['direct', box],
      ['inherited', exact],
      ['rebound', exact],
      ['reference', box],
      ['renamed', 'Method:main.cpp:List<X, Vec<X>>.part#0~c:1p11ee5'],
      ['reopened', 'Method:main.cpp:n.Open.run#0~c:16619u1'],
    ]);
  });
});

describe('C++ template redeclarations that spell one return type differently', () => {
  const result = useFixture('cpp-template-return-spellings', {
    'main.cpp': `namespace lib {
template<class T> struct Box { void run() {} };
struct Tag {};
}
template<class T> struct Bag { void run() {} };
template<class A, class B> struct Pair {};
template<class T, int N> struct Array {};
template<bool B, class T> struct Choose { using type = T; };
template<class T> struct Small { static const bool value = true; };
using lib::Box;
template<class T> using A1 = Box<T>;
template<class T> using A2 = A1<T>;
template<class T> using Ref = const Box<T>&;
template<class A, class B> using Swap = Pair<B, A>;
template<class T, int N> using Fixed = Array<T, N>;
struct Later;
namespace n {
template<class T> A1<T> alias();
template<class T> lib::Box<T> qualified();
template<class T> A2<T>* pointer();
template<class T> Ref<T> reference();
template<class T> Box<A1<T>> nested();
template<class X, class Y> Swap<X, Y> swapped();
template<class T, int N> Fixed<T, N> sized();
template<class T> Later later();
template<class T> A1<T> deduced(T);
template<class T> typename Choose<Small<T>::value, lib::Box<T>>::type chosen(T);
template<class A, class B> Swap<A, B> badOrder();
template<class T> A1<T> badClass();
}
struct Later { void run() {} };
namespace n {
template<class T> Box<T> alias() { return {}; }
template<class T> Box<T> qualified() { return {}; }
template<class T> A1<T>* pointer() { return nullptr; }
template<class T> const Box<T>& reference() { static Box<T> b; return b; }
template<class T> Box<Box<T>> nested() { return {}; }
template<class A, class B> Pair<B, A> swapped() { return {}; }
template<class T, int M> Array<T, M> sized() { return {}; }
template<class T> Later later() { return {}; }
template<class U> Box<U> deduced(U) { return {}; }
template<class T> typename Choose<Small<T>::value, Box<T>>::type chosen(T) { return {}; }
template<class A, class B> Pair<A, B> badOrder() { return {}; }
template<class T> Bag<T> badClass() { return {}; }
}
void alias() { n::alias<int>().run(); }
void qualified() { n::qualified<int>().run(); }
void pointer() { n::pointer<int>()->run(); }
void reference() { n::reference<int>(); }
void nested() { n::nested<int>().run(); }
void swapped() { n::swapped<int, long>(); }
void sized() { n::sized<int, 3>(); }
void later() { n::later<int>().run(); }
void deduced() { n::deduced(1).run(); }
void chosen() { n::chosen(1); }
void badOrder() { n::badOrder<int, long>(); }
void badClass() { n::badClass<int>(); }`,
  });

  it('keeps every call and leaves templates with different types ambiguous', () => {
    const run = 'Method:main.cpp:lib.Box.run#0';
    expect(calls(result()).map(([source, target]) => [source, target.split('~')[0]])).toEqual([
      ['alias', 'Function:main.cpp:alias#0'],
      ['alias', run],
      ['chosen', 'Function:main.cpp:chosen#1'],
      ['deduced', 'Function:main.cpp:deduced#1'],
      ['deduced', run],
      ['later', 'Function:main.cpp:later#0'],
      ['later', 'Method:main.cpp:Later.run#0'],
      ['nested', 'Function:main.cpp:nested#0'],
      ['nested', run],
      ['pointer', 'Function:main.cpp:pointer#0'],
      ['pointer', run],
      ['qualified', 'Function:main.cpp:qualified#0'],
      ['qualified', run],
      ['reference', 'Function:main.cpp:reference#0'],
      ['sized', 'Function:main.cpp:sized#0'],
      ['swapped', 'Function:main.cpp:swapped#0'],
    ]);
  });
});

describe('C++ template prototypes that see only a forward declaration', () => {
  const result = useFixture('cpp-template-return-forwards', {
    'forward.hpp': `#pragma once
struct Alloc {};
template<class T, class A = Alloc> struct Box;
struct Plain;`,
    'box.hpp': `#pragma once
#include "forward.hpp"
template<class T, class A> struct Box { void run() {} };
struct Plain { void run() {} };`,
    'make.hpp': `#pragma once
#include "forward.hpp"
#include <vendor/list.hpp>
namespace n {
template<class T> Box<T> boxed();
template<class T> Plain plain();
template<class T> vendor::List<T> external();
}`,
    'main.cpp': `#include "make.hpp"
#include "box.hpp"
using namespace vendor;
namespace n {
template<class T> Box<T> boxed() { return {}; }
template<class T> Plain plain() { return {}; }
template<class T> List<T> external() { return {}; }
}
void boxed() { n::boxed<int>(); }
void plain() { n::plain<int>().run(); }
void external() { n::external<int>(); }`,
  });

  it('pairs each prototype with its body', () => {
    expect(calls(result()).map(([source, target]) => [source, target.split('~')[0]])).toEqual([
      ['boxed', 'Function:main.cpp:boxed#0'],
      ['external', 'Function:main.cpp:external#0'],
      ['plain', 'Function:main.cpp:plain#0'],
      ['plain', 'Method:box.hpp:Plain.run#0'],
    ]);
  });
});

describe('C++ members of a template result without explicit arguments', () => {
  const result = useFixture('cpp-unqualified-template-results', {
    'main.cpp': `template<class T> struct Box { void run() {} };
template<> struct Box<long> { void other() {} };
template<class T> struct Slot { void run() {} };
template<> struct Slot<int> { void run() {} };
template<class T> Box<T> make(T) { return {}; }
template<class T> Box<T>* pointer(T) { return nullptr; }
template<class T> Box<T>& reference(T) { static Box<T> b; return b; }
template<class T> Box<Box<T>> nested(T) { return {}; }
namespace lib { template<class T> struct Crate { void run() {} }; }
template<class T> lib::Crate<T>* qualified(T) { return nullptr; }
template<class T> auto trailing(T) -> Box<T>& { static Box<T> b; return b; }
Box<int>* fixed() { return nullptr; }
Slot<int>* exact() { return nullptr; }
Slot<char>& primary() { static Slot<char> s; return s; }
struct Maker { Box<int>* get() { return nullptr; } void member() { get()->run(); } };
void byValue() { make(1).run(); }
void byPointer() { pointer(1)->run(); }
void byReference() { reference(1).run(); }
void byTrailing() { trailing(1).run(); }
void inNamespace() { qualified(1)->run(); }
void inNested() { nested(1).run(); }
void stored() { auto b = pointer(1); b->run(); }
void fixedPointer() { fixed()->run(); }
void selected() { exact()->run(); }
void general() { primary().run(); }`,
  });

  it('keeps the class named by a value, pointer or reference', () => {
    const box = 'Method:main.cpp:Box.run#0~c:16619u1';
    expect(calls(result()).filter(([, target]) => target.startsWith('Method:'))).toEqual([
      ['byPointer', box],
      ['byReference', box],
      ['byTrailing', box],
      ['byValue', box],
      ['fixedPointer', box],
      ['general', 'Method:main.cpp:Slot.run#0~c:16619u1'],
      ['inNamespace', 'Method:main.cpp:lib.Crate.run#0~c:16619u1'],
      ['inNested', box],
      ['member', box],
      ['member', 'Method:main.cpp:Maker.get#0'],
      ['selected', 'Method:main.cpp:Slot<int>.run#0'],
      ['stored', box],
    ]);
  });
});

/** The return types that tell functions of this name apart, or an empty string. */
function returnNames(result: PipelineResult, name: RegExp) {
  return functionIds(result, name)
    .map((id) => decodeURIComponent(/~return:([^~]*)/.exec(id)?.[1] ?? ''))
    .sort();
}

describe('C++ return types declared in the same file', () => {
  const result = useFixture('cpp-return-type-names', {
    'main.cpp': `typedef struct { int x; } First, *Pointer, Second;
typedef struct Tag { int x; } Named;
struct Other {};
using Code = int;
namespace api {
template<class T> First joined(T);
template<class T> Second joined(T) { return {}; }
template<class T> First* pointer(T);
template<class T> Pointer pointer(T) { return nullptr; }
template<class T> Tag tagged(T);
template<class T> Named tagged(T) { return {}; }
template<class T> First layered(T);
template<class T> Pointer layered(T);
}
namespace lib {
inline namespace v1 { struct Item {}; }
template<class T> Item early(T);
template<class T> Other early(T);
template<class T> v1::Item inlined(T);
template<class T> lib::Item inlined(T) { return {}; }
inline namespace v2 { struct Item {}; }
template<class T> Code conditional(T);
template<class T> Other conditional(T);
#if WIDE
using Code = long;
#else
using Code = char;
#endif
}
void joined() { api::joined(1); }
void pointer() { api::pointer(1); }
void tagged() { api::tagged(1); }
void inlined() { lib::inlined(1); }`,
  });

  it('gives each name of one type the same function', () => {
    for (const name of ['joined', 'pointer', 'tagged', 'inlined'])
      expect(returnNames(result(), new RegExp(`^${name}$`)), name).toEqual(['', '']);
    expect(calls(result()).map(([source, target]) => [source, target.split('~', 1)[0]])).toEqual([
      ['inlined', 'Function:main.cpp:inlined#1'],
      ['joined', 'Function:main.cpp:joined#1'],
      ['pointer', 'Function:main.cpp:pointer#1'],
      ['tagged', 'Function:main.cpp:tagged#1'],
    ]);
  });

  it('separates types that differ where the function is declared', () => {
    expect(returnNames(result(), /^layered$/)).toEqual(['First', 'Pointer']);
    expect(returnNames(result(), /^early$/)).toEqual(['Item', 'Other']);
    expect(returnNames(result(), /^conditional$/)).toEqual(['Code', 'Other']);
  });
});

describe('C++ return types with an unsupported expression', () => {
  const result = useFixture('cpp-return-type-expressions', {
    'main.cpp': `#include <type_traits>
struct S {};
struct W {};
using R = S;
using U = unsigned;
template<class T> constexpr bool held = true;
namespace api {
template<class T> std::enable_if_t<!held<T>, R> split(T);
template<class T> std::enable_if_t<!held<T>, W> split(T);
template<class T> std::enable_if_t<(sizeof(T) > 0), R> joined(T);
template<class T> std::enable_if_t<(sizeof(T) > 0), S> joined(T) { return {}; }
template<class T> std::enable_if_t<(sizeof(T) > 0), U> number(T);
template<class T> std::enable_if_t<(sizeof(T) > 0), unsigned int> number(T) { return 1; }
template<class T> decltype(pick(T{}, "int")) text(T);
template<class T> decltype(pick(T{}, "signed int")) text(T);
template<class T> decltype(sizeof(unsigned) + T{}) words(T);
template<class T> decltype(sizeof(unsigned int) + T{}) words(T) { return {}; }
}
void joined() { api::joined(1); }
void number() { api::number(1); }`,
  });

  it('reads the alias behind a name in the expression', () => {
    expect(returnNames(result(), /^split$/)).toEqual([
      'std::enable_if_t<!held<T>, R>',
      'std::enable_if_t<!held<T>, W>',
    ]);
    expect(calls(result()).map(([source]) => source)).toEqual(['joined', 'number']);
  });

  it('compares the words of a type but the exact text of a string', () => {
    expect(returnNames(result(), /^words$/)).toEqual(['']);
    expect(returnNames(result(), /^text$/)).toEqual([
      'decltype(pick(T{}, "int"))',
      'decltype(pick(T{}, "signed int"))',
    ]);
  });
});

describe('C++ return types with names from another header', () => {
  const split = `template<class T> std::enable_if_t<std::is_integral_v<T>, int> f(T);
template<class T> std::enable_if_t<!std::is_integral_v<T>, int> f(T);`;
  const call = `}
void integer() { api::f(1); }
void floating() { api::f(1.5); }`;
  const unknown = '#include <type_traits>\n#include "unknown.h"\n';
  const nested = useFixture('cpp-return-nested-aliases', {
    'lib.h': `template<class T> using A = T;
template<class T> using B = T;
template<class T, class U> struct Pair {};`,
    'main.cpp': `#include "lib.h"
template<class T = int> Pair<T, A<T>> f();
template<class T> Pair<T, B<T>> f() { return {}; }
void call() { f(); }`,
  });
  const body = useFixture('cpp-return-unknown-body', {
    'main.cpp': `${unknown}namespace api {
${split}
template<class T> Ints<T> f(T) { return 1; }
${call}`,
  });
  const prototype = useFixture('cpp-return-unknown-prototype', {
    'main.cpp': `${unknown}namespace api {
${split}
template<class T> Ints<T> f(T);
${call}`,
  });
  const partial = useFixture('cpp-return-partly-unknown', {
    'main.cpp': `${unknown}namespace api {
${split.replaceAll(', int>', ', R>')}
${split.replaceAll('f(T);', 'f(T) { return 1; }')}
${call}`,
  });
  const directive = useFixture('cpp-return-using-directive', {
    'main.cpp': `${unknown}using namespace std;
namespace api {
${split}
${split.replaceAll('std::', '').replaceAll('f(T);', 'f(T) { return 1; }')}
${call}`,
  });
  const targets = (result: PipelineResult) =>
    calls(result).map(([source, target]) => [
      source,
      decodeURIComponent(/~return:([^~]*)/.exec(target)?.[1] ?? ''),
    ]);
  const conditions = [
    ['floating', 'std::enable_if_t<!std::is_integral_v<T>, int>'],
    ['integer', 'std::enable_if_t<std::is_integral_v<T>, int>'],
  ];

  it('allows two nested templates to be aliases of one type', () => {
    expect(calls(nested()).map(([source]) => source)).toEqual(['call']);
    expect(returnNames(nested(), /^f$/)).toEqual(['']);
  });

  it('keeps a declaration with every function that it can belong to', () => {
    // The only body can complete either prototype.
    expect(targets(body())).toEqual([
      ['floating', ''],
      ['integer', ''],
    ]);
    expect(targets(prototype())).toEqual(conditions);
  });

  it('compares the known parts of a partly unknown type', () => {
    expect(targets(partial())).toEqual(conditions);
    expect(targets(directive()).map(([source, type]) => [source, type.includes('!')])).toEqual([
      ['floating', true],
      ['integer', false],
    ]);
  });
});

describe('C++ template parameters with different names', () => {
  const result = useFixture('cpp-renamed-return-parameters', {
    'main.cpp': `template<class T = int> T* f();
template<class U> U* f() { return nullptr; }
template<class T> T& f();`,
  });

  it('gives a renamed parameter the return type of the first declaration', () => {
    expect([...new Set(returnNames(result(), /^f$/))]).toEqual(['T&', 'T*']);
  });
});

describe('C++ classes declared after the lookup', () => {
  const result = useFixture('cpp-later-unnamed-class', {
    'main.cpp': `namespace N { struct X { void run(); }; }
void before(N::X x) { x.run(); }
namespace N { namespace { struct X { void stop(); }; } }`,
  });

  it('ignores an unnamed namespace that follows the function', () => {
    expect(calls(result())).toEqual([['before', 'Method:main.cpp:N.X.run#0']]);
  });

  const sameLine = useFixture('cpp-later-class-same-line', {
    'main.cpp': `namespace N { void early(N::X x) { x.run(); } namespace { struct X { void run() {} }; } }
void late(N::X x) { x.run(); }`,
  });

  it('also ignores one that follows on the same line', () => {
    expect(getRelationships(sameLine(), 'CALLS').map(({ source }) => source)).toEqual(['late']);
  });
});

describe('C++ lambda parameters in a template argument', () => {
  const result = useFixture('cpp-lambda-parameter-scope', {
    'main.cpp': `namespace N { constexpr int value = 1; }
struct Local { static constexpr int value = 2; };
template<int> struct Box;
template<> struct Box<[]<class N = Local, int i = N::value>() { return i; }()> { struct Inner {}; };
template<> struct Box<[]<class N = Local, int i = ::N::value>() { return i; }()> { struct Inner {}; };
template<> struct Box<[]<class N = Local, int i = int{3}, int k = [] { return 1; }(), int j = ::N::value>() { return i + j + k; }()> { struct Inner {}; };
template<> struct Box<[] { return 31; }() + ::N::value> { struct Inner {}; };
template<class> struct Empty;
template<> struct Empty<decltype([]<class N> requires (N::value > 0) {})> { struct Inner {}; };
template<> struct Empty<decltype([]<class N> requires (::N::value > 0) {})> { struct Inner {}; };`,
  });

  it('keeps the :: of a name that the parameters can shadow', () => {
    const innerOf = (name: string) =>
      [...result().graph.iterNodes()]
        .map(({ id }) => id)
        .filter((id) => id.startsWith(`Struct:main.cpp:${name}<`) && id.endsWith('.Inner'))
        .map((id) => id.slice(`Struct:main.cpp:${name}<`.length, -'>.Inner'.length))
        .sort();
    expect(innerOf('Empty')).toEqual([
      'decltype([]<class N>requires(.N.value>0){})',
      'decltype([]<class N>requires(N.value>0){})',
    ]);
    expect(innerOf('Box')).toEqual([
      '[]<class N=Local,int i=.N.value>(){return i;}()',
      '[]<class N=Local,int i=N.value>(){return i;}()',
      '[]<class N=Local,int i=int{3},int k=[]{return 1;}(),int j=.N.value>(){return i+j+k;}()',
      '[]{return 31;}()+N.value',
    ]);
  });
});

describe('C++ constants converted to a narrower alias', () => {
  const result = useFixture('cpp-constant-conversions', {
    'main.cpp': `struct Nested {};
struct Fallback {};
using Byte = unsigned char;
using Alias = Byte;
using Big = long long;
namespace lib { using Byte = unsigned short; constexpr Byte wrapped = 65537; }
constexpr Byte zero = 256;
constexpr Alias one = 257;
constexpr Big negative = 0xffffffffffffffffULL;
constexpr unsigned long long maximum = -1;
enum class Shade : unsigned char { dark = 1 + 1 };
template<int V> struct Int { struct In {}; };
template<long long V> struct Wide { struct In {}; };
template<unsigned long long V> struct Max { struct In {}; };
Nested is0(Int<0>::In); Fallback is0(...);
Nested is1(Int<1>::In); Fallback is1(...);
Nested is256(Int<256>::In); Fallback is256(...);
Nested isNegative(Wide<-1>::In); Fallback isNegative(...);
Nested isMaximum(Max<18446744073709551615ull>::In); Fallback isMaximum(...);
void narrowed(Int<zero>::In x) { is0(x); }
void notOriginal(Int<zero>::In x) { is256(x); }
void throughAlias(Int<one>::In x) { is1(x); }
void nearest(Int<lib::wrapped>::In x) { is1(x); }
void wide(Wide<negative>::In x) { isNegative(x); }
void unsignedWide(Max<maximum>::In x) { isMaximum(x); }`,
  });

  it('uses the converted value', () => {
    const shape = (name: string, type: string) =>
      `Function:main.cpp:${name}#1~In~shape:${type.split('<', 1)[0]}::In:none:value:0:${encodeURIComponent(type + '::In')}`;
    expect(calls(result())).toEqual([
      ['narrowed', shape('is0', 'Int<0>')],
      ['nearest', shape('is1', 'Int<1>')],
      ['notOriginal', 'Function:main.cpp:is256'],
      ['throughAlias', shape('is1', 'Int<1>')],
      ['unsignedWide', shape('isMaximum', 'Max<18446744073709551615ull>')],
      ['wide', shape('isNegative', 'Wide<-1>')],
    ]);
  });
});

describe('C++ constants without a known value', () => {
  const result = useFixture('cpp-unknown-constants', {
    'main.cpp': `struct Nested {};
struct Fallback {};
enum class E { a, b };
constexpr E choice = E::a;
constexpr E other = E::b;
constexpr unsigned long big = 4294967296ULL;
constexpr unsigned long small = 5;
template<E V> struct Shade { struct In {}; };
template<unsigned long V> struct Size { struct In {}; };
Nested shade(Shade<choice>::In); Fallback shade(...);
Nested zero(Size<0>::In); Fallback zero(...);
Nested five(Size<5>::In); Fallback five(...);
void sameConstant(Shade<choice>::In x) { shade(x); }
void otherConstant(Shade<other>::In x) { shade(x); }
void dependsOnTarget(Size<big>::In x) { zero(x); }
void sameOnEveryTarget(Size<small>::In x) { five(x); }`,
  });

  it('matches only the same constant or a value that every target agrees on', () => {
    expect(calls(result()).map(([source]) => source)).toEqual([
      'sameConstant',
      'sameOnEveryTarget',
    ]);
  });
});

describe('C++ typedefs of an unnamed type', () => {
  const result = useFixture('cpp-unnamed-typedefs', {
    'main.cpp': `typedef const struct {} Frozen;
typedef struct {} *First;
typedef struct {} *Second;
typedef struct {} Plain, *PlainPointer;
template<class T> Frozen* frozen();
template<class T> const Frozen* frozen() { return nullptr; }
template<class T> First pointer();
template<class T> Second pointer();
template<class T> Plain* plain();
template<class T> PlainPointer plain() { return nullptr; }`,
  });

  it('keeps const and tells two unnamed types apart', () => {
    expect(returnNames(result(), /^(?:frozen|plain)$/)).toEqual(['', '']);
    expect(returnNames(result(), /^pointer$/)).toEqual(['First', 'Second']);
  });
});

describe('C++ class templates declared more than once', () => {
  const result = useFixture('cpp-later-template-default', {
    'main.cpp': `struct Item {};
template<class> struct Box;
template<class T, class U = Item> struct Pair;
namespace lib { struct Late {}; template<class> struct Own; }
template<class T = int> struct Box {};
template<class T = char, class U> struct Pair {};
namespace lib { struct Later {}; template<class T = Later> struct Own {}; }
template<class T> Box<> one();
template<class T> Box<int> one() { return {}; }
template<class T> Pair<> two();
template<class T> Pair<char, Item> two() { return {}; }
template<class T> lib::Own<> three();
template<class T> lib::Own<lib::Later> three() { return {}; }
template<class T> Box<> different();
template<class T> Box<char> different();
struct Far {};
template<class T, class U = T> struct Renamed;
template<class A = int, class B> struct Renamed {};
template<class T> Renamed<> four();
template<class T> Renamed<int, int> four() { return {}; }
namespace near {
template<class T, class U = Far> struct Placed;
struct Far {};
template<class T = int, class U> struct Placed {};
template<class T> Placed<> five();
template<class T> Placed<int, ::Far> five() { return {}; }
template<class T> Placed<> six();
template<class T> Placed<int, Far> six();
}`,
  });

  it('uses the defaults of every declaration', () => {
    expect(returnNames(result(), /^(?:one|two|three)$/)).toEqual(['', '', '']);
    expect(returnNames(result(), /^different$/)).toEqual(['Box<>', 'Box<char>']);
  });

  it('reads a default with the parameter names and the position of its declaration', () => {
    expect(returnNames(result(), /^(?:four|five)$/)).toEqual(['', '']);
    expect(returnNames(result(), /^six$/)).toEqual(['Placed<>', 'Placed<int, Far>']);
  });
});

describe('C++ guarded prototypes on one line', () => {
  const result = useFixture('cpp-prototypes-on-one-line', {
    'main.cpp': `#include <type_traits>
template<class T> std::enable_if_t<std::is_class_v<T>> keep(T); template<class T> std::enable_if_t<!std::is_class_v<T>> keep(T);
template<class T> std::enable_if_t<std::is_class_v<T>> keep(T) {}
template<class T> std::enable_if_t<!std::is_class_v<T>> keep(T) {}
struct Dog {};
void object() { keep(Dog{}); }
void number() { keep(1); }`,
  });

  it('keeps each one apart', () => {
    const guards = [
      'std::enable_if_t<!std::is_class_v<T>>',
      'std::enable_if_t<std::is_class_v<T>>',
    ];
    expect(returnNames(result(), /^keep$/)).toEqual(guards);
    const targets = new Map(calls(result()) as [string, string][]);
    expect(decodeURIComponent(targets.get('object') ?? '')).toContain(guards[1]);
    expect(decodeURIComponent(targets.get('number') ?? '')).toContain(guards[0]);
  });
});

describe('C++ spaces before the :: of a template argument', () => {
  const result = useFixture('cpp-spaced-scope', {
    'main.cpp': `namespace N { struct T {}; }
template<class T> struct Box {};
template<> struct Box<N::T> { struct Inner { void run(); }; };
void Box<N ::T>::Inner::run() {}`,
  });

  it('give the member of a nested class one node', () => {
    const ids = [...result().graph.iterNodes()]
      .filter(({ properties }) => properties.name === 'run')
      .map(({ id }) => id);
    expect(ids).toEqual(['Method:main.cpp:Box<N.T>.Inner.run#0']);
  });
});

describe('C++ return types that differ in a literal', () => {
  const result = useFixture('cpp-literal-return-types', {
    'main.cpp': `template<unsigned N> struct Tag {};
void first();
void second();
template<class T> Tag<sizeof(T) + sizeof("typename")> keep(T);
template<class T> Tag<sizeof(T) + sizeof("")> keep(T);
template<class T> Tag<sizeof(T) + sizeof("")> keep(T) { second(); return {}; }
template<class T> Tag<sizeof(T) + sizeof("typename")> keep(T) { first(); return {}; }`,
  });

  it('keep the body of each function', () => {
    const { graph } = result();
    const called = [...graph.iterRelationships()]
      .filter(({ type }) => type === 'CALLS')
      .map(({ sourceId, targetId }) => [
        graph.getNode(sourceId)?.properties.startLine,
        graph.getNode(targetId)?.properties.name,
      ]);
    expect(called.sort(([a], [b]) => Number(a) - Number(b))).toEqual([
      [3, 'first'],
      [4, 'second'],
    ]);
  });
});
