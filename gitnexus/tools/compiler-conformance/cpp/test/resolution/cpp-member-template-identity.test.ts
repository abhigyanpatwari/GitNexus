import {
  describe,
  expect,
  getRelationships,
  it,
  type PipelineResult,
  useFixture,
} from '../../../support/fixtures.js';

function targets(result: PipelineResult) {
  return getRelationships(result, 'CALLS')
    .map(({ source, rel }) => [source, rel.targetId.split('#')[0]])
    .sort();
}

describe('C++ omitted member template arguments', () => {
  const result = useFixture('cpp-omitted-member-slots', {
    'main.cpp': `struct S {
  template<class T, class U> void both() {}
  template<class T, class U = int> void fallback() {}
  template<class T, class U> void partial(U) {}
  template<class T, class U> void unused(T) {}
  template<class... Ts> void pack() {}
  template<int... Ns> void values() {}
};
void full(S& s) { s.both<int, double>(); }
void missing(S& s) { s.both<int>(); }
void empty(S& s) { s.both<>(); }
void absent(S& s) { s.both(); }
void defaults(S& s) { s.fallback<double>(); }
void deduced(S& s) { s.partial<int>(1); }
void noSource(S& s) { s.unused<int>(1); }
void packed(S& s) { s.pack<int, double>(); }
void integers(S& s) { s.values<1, 2>(); }
void wrongKind(S& s) { s.values<int>(); }`,
  });

  it('requires a deduction source or default for each omitted fixed slot', () => {
    expect(targets(result())).toEqual([
      ['deduced', 'Method:main.cpp:S.partial'],
      ['defaults', 'Method:main.cpp:S.fallback'],
      ['full', 'Method:main.cpp:S.both'],
      ['integers', 'Method:main.cpp:S.values'],
      ['packed', 'Method:main.cpp:S.pack'],
    ]);
  });
});

describe('C++ class and method template arguments', () => {
  const result = useFixture('cpp-fixed-member-slots', {
    'main.cpp': `template<class T> struct Base {
  template<class U> void both(T, U, U) {}
  template<class U, class V> void tail(T, U, V, V) {}
};
using Fixed = Base<int>;
struct D : Fixed {};
struct Other {};
void explicitCall(D& d) { d.both<double>(1, 1, 2.0); }
void deduced(D& d) { d.both(1, 1, 2); }
void conflict(D& d) { d.both(1, 1, 2.0); }
void incompatible(D& d, Other x) { d.both<double>(1, x, 2.0); }
void partial(D& d) { d.tail<double>(1, 1, 2, 3); }
void badTail(D& d) { d.tail<double>(1, 1, 2, 3.0); }`,
  });

  it('allows conversions to a fixed U and continues deducing V', () => {
    expect(targets(result())).toEqual([
      ['deduced', 'Method:main.cpp:Base.both'],
      ['explicitCall', 'Method:main.cpp:Base.both'],
      ['partial', 'Method:main.cpp:Base.tail'],
    ]);
  });
});

describe('C++ abbreviated function templates', () => {
  const result = useFixture('cpp-invented-free-slots', {
    'main.cpp': `struct Result { void run(); };
namespace api { template<class T> Result make(T, auto); }
void all() { api::make<int, double>(1, 2.0).run(); }
void partial() { api::make<int>(1, 2.0).run(); }
void tooMany() { api::make<int, double, long>(1, 2.0).run(); }
void wrongKind() { api::make<int, 2>(1, 2.0).run(); }`,
  });

  it('counts the invented type slot in both the call and its result', () => {
    expect(targets(result())).toEqual([
      ['all', 'Function:main.cpp:make'],
      ['all', 'Method:main.cpp:Result.run'],
      ['partial', 'Function:main.cpp:make'],
      ['partial', 'Method:main.cpp:Result.run'],
    ]);
  });
});

describe('C++ forward declarations used by an alias', () => {
  const result = useFixture('cpp-template-alias-before-body', {
    'main.cpp': `template<class T> struct Base;
using A = Base<int>;
template<class X> struct Base { void read() {} };
struct D : A {};
void inherited(D& d) { d.read(); }
void direct(A& a) { a.read(); }`,
  });

  it('retains the visible declaration and the unique owner of the body', () => {
    expect(getRelationships(result(), 'EXTENDS').map(({ rel }) => rel.targetId)).toEqual([
      'Struct:main.cpp:Base',
    ]);
    expect(targets(result())).toEqual([
      ['direct', 'Method:main.cpp:Base.read'],
      ['inherited', 'Method:main.cpp:Base.read'],
    ]);
  });
});

describe('C++ nested conversion identity', () => {
  const result = useFixture('cpp-nested-conversion-identity', {
    'main.cpp': `template<class T, class V = long> struct Outer {
  struct Plain {};
  template<class U> struct Inner {};
};
template<auto N> struct Auto { struct In {}; };
template<unsigned N> struct Fixed { struct In {}; };
namespace api {
  void outer(Outer<int>::Plain);
  void inner(Outer<int>::Inner<int>);
  void value(Auto<1>::In);
  void fixed(Fixed<1>::In);
}
void filled(Outer<int, long>::Plain x) { api::outer(x); }
void badDefault(Outer<int, int>::Plain x) { api::outer(x); }
void terminal(Outer<int>::Inner<int> x) { api::inner(x); }
void badTerminal(Outer<int>::Inner<double> x) { api::inner(x); }
void sameValue(Auto<0x1>::In x) { api::value(x); }
void badType(Auto<1u>::In x) { api::value(x); }
void converted(Fixed<1u>::In x) { api::fixed(x); }`,
  });

  it('compares enclosing defaults, terminal arguments and typed constants', () => {
    expect(targets(result())).toEqual([
      ['converted', 'Function:main.cpp:fixed'],
      ['filled', 'Function:main.cpp:outer'],
      ['sameValue', 'Function:main.cpp:value'],
      ['terminal', 'Function:main.cpp:inner'],
    ]);
  });
});

describe('C++ nested conversions with defaults on forward declarations', () => {
  const result = useFixture('cpp-nested-forward-default', {
    'main.cpp': `using Default = int;
template<class T = Default> struct Box;
template<class T> struct Box { struct In {}; };
template<class T, class U = Default> struct Pair;
template<class T, class U> struct Pair { struct In {}; };
namespace api {
  void take(Box<int>::In);
  void reverse(Box<>::In);
  void pair(Pair<int, int>::In);
}
void omitted(Box<>::In x) { api::take(x); }
void supplied(Box<int>::In x) { api::reverse(x); }
void samePrefix(Pair<int>::In x) { api::pair(x); }
void differentPrefix(Pair<long>::In x) { api::pair(x); }`,
  });

  it('keeps an unresolved default possible while comparing known arguments', () => {
    expect(targets(result())).toEqual([
      ['omitted', 'Function:main.cpp:take'],
      ['samePrefix', 'Function:main.cpp:pair'],
      ['supplied', 'Function:main.cpp:reverse'],
    ]);
  });
});

describe('C++ aliases in nested conversion arguments', () => {
  const result = useFixture('cpp-nested-conversion-aliases', {
    'main.cpp': `template<class T> struct Box { struct In {}; };
struct Wrong { void run(); };
struct Right { void run(); };
namespace api {
  using Tag = int;
  Wrong make(Box<Tag>::In);
  Right make(Box<long>::In);
  void tied(Box<int>::In, long);
  void tied(Box<Tag>::In, double);
  void byRef(Box<int>::In);
  void byRef(const Box<Tag>::In&);
}
namespace client {
  using Tag = long;
  void different(Box<Tag>::In x) { api::make(x).run(); }
  void direct(Box<long>::In x) { api::make(x).run(); }
  void ambiguous(Box<int>::In x) { api::tied(x, 0); }
  void byValue(Box<int>::In x) { api::byRef(x); }
}`,
  });

  it('binds aliases at their declarations and leaves equivalent conversions tied', () => {
    expect(targets(result())).toEqual([
      ['different', 'Function:main.cpp:make'],
      ['different', 'Method:main.cpp:Right.run'],
      ['direct', 'Function:main.cpp:make'],
      ['direct', 'Method:main.cpp:Right.run'],
    ]);
    for (const { rel, target } of getRelationships(result(), 'CALLS')) {
      if (target === 'make') expect(rel.targetId).toContain(encodeURIComponent('Box<long>::In'));
    }
  });
});
