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

  it('reads the parameters of the called declarator', () => {
    expect(calls(result()).map(([source, target]) => [source, target.split('#')[0]])).toEqual([
      ['one', 'Method:main.cpp:S.first'],
      ['three', 'Method:main.cpp:S.third'],
      ['two', 'Method:main.cpp:S.second'],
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
