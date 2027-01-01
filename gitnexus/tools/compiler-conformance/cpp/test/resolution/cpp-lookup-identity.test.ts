import { describe, expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';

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
