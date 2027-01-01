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

describe('C++ explicit template argument kinds', () => {
  const result = useFixture('cpp-template-argument-kinds', {
    'main.cpp': `struct Widget {};
using Count = int;
enum class Color { Red };
constexpr int K = 3;
template<class T> struct Box {};
template<class T> concept Any = true;
struct S {
  int field;
  template<int... Ns> void values() {}
  template<class... Ts> void types() {}
  template<template<class> class... Cs> void templates() {}
  template<Color... Cs> void colors() {}
  template<class T, T... Vs> void typed() {}
  template<Any... Ts> void constrained() {}
};
struct Result { void run() {} };
namespace api {
  template<int N> Result make() { return {}; }
  template<class... Ts> Result list() { return {}; }
  template<Any T> Result some() { return {}; }
}
void literals(S& s) { s.values<1, -2, K, K + 1, int(3)>(); }
void typeIds(S& s) { s.types<int*, const int, Widget, Count, Box<int>, void(int), int[2]>(); }
void unindexed(S& s) { s.values<LIMIT>(); s.types<Missing>(); }
void templateNames(S& s) { s.templates<Box, Box>(); }
void enumerators(S& s) { s.colors<Color::Red>(); }
void dependentValue(S& s) { s.typed<int, 1, 2>(); }
void concepts(S& s) { s.constrained<int, Widget>(); }
void localValue(S& s) { constexpr int Widget = 1; s.values<Widget>(); }
void localType(S& s) { struct K {}; s.types<K>(); }
template<class K> void typeParameter(S& s) { s.types<K>(); }
void factoryValue() { api::make<K>().run(); }
void factoryTypes() { api::list<int*, Widget>().run(); }
void factoryConcept() { api::some<int>().run(); }
void badPointer(S& s) { s.values<int*>(); }
void badConst(S& s) { s.values<const int>(); }
void badTrailingConst(S& s) { s.values<int const>(); }
void badArray(S& s) { s.values<int[2]>(); }
void badClass(S& s) { s.values<Widget>(); }
void badLater(S& s) { s.values<1, Widget>(); }
void badAlias(S& s) { s.values<Count>(); }
void badTemplateId(S& s) { s.values<Box<int>>(); }
void badTemplateName(S& s) { s.values<Box>(); }
void badEnumSlot(S& s) { s.colors<Widget>(); }
void badTypedSlot(S& s) { s.typed<int, int>(); }
void badTemplateSlot(S& s) { s.templates<Widget>(); }
void badAddress(S& s) { s.types<&S::field>(); }
void badConstant(S& s) { s.types<K>(); }
void badOperator(S& s) { s.types<!1>(); }
void badFactoryClass() { api::make<Widget>().run(); }
void badFactoryPointer() { api::make<int*>().run(); }
void badFactoryAddress() { api::list<&S::field>().run(); }
void badFactoryConstant() { api::list<K>().run(); }`,
  });

  it('reads each name in the scope of the call and keeps an unindexed name possible', () => {
    expect(targets(result())).toEqual([
      ['concepts', 'Method:main.cpp:S.constrained'],
      ['dependentValue', 'Method:main.cpp:S.typed'],
      ['enumerators', 'Method:main.cpp:S.colors'],
      ['factoryConcept', 'Function:main.cpp:some'],
      ['factoryConcept', 'Method:main.cpp:Result.run'],
      ['factoryTypes', 'Function:main.cpp:list'],
      ['factoryTypes', 'Method:main.cpp:Result.run'],
      ['factoryValue', 'Function:main.cpp:make'],
      ['factoryValue', 'Method:main.cpp:Result.run'],
      ['literals', 'Method:main.cpp:S.values'],
      ['localType', 'Method:main.cpp:S.types'],
      ['localValue', 'Method:main.cpp:S.values'],
      ['templateNames', 'Method:main.cpp:S.templates'],
      ['typeIds', 'Method:main.cpp:S.types'],
      ['typeParameter', 'Method:main.cpp:S.types'],
      ['unindexed', 'Method:main.cpp:S.types'],
      ['unindexed', 'Method:main.cpp:S.values'],
    ]);
  });
});

describe('C++ template parameters after a pack', () => {
  const result = useFixture('cpp-slots-after-pack', {
    'main.cpp': `struct S {
  template<class... Ts, class U> void optional(U* p = nullptr) {}
  template<class... Ts, class U> void argument(U) {}
  template<class... Ts, class U = int> void fallback() {}
  template<class... Ts, class... Us> void packs() {}
  template<int... Ns, class U = int> void values() {}
  template<class T, class... Ts> void prefix() {}
  template<class... Ts> void invented(auto) {}
};
struct Result { void run() {} };
namespace api {
  template<class... Ts, class U> Result optional(U* p = nullptr) { return {}; }
  template<class... Ts, class U> Result argument(U) { return {}; }
  template<class... Ts, class U = Result> U fallback() { return {}; }
}
struct Other { void run() {} };
void pointer(S& s) { int i = 0; s.optional<int>(&i); }
void deduced(S& s) { s.argument<int, long>(1); }
void defaulted(S& s) { s.fallback<int, long>(); }
void emptyPack(S& s) { s.packs<int>(); }
void valuePack(S& s) { s.values<1, 2>(); }
void prefixOnly(S& s) { s.prefix<int>(); }
void placeholder(S& s) { s.invented<int, long>(1); }
void factoryDeduced() { api::argument<int, long>(1).run(); }
void factoryDefault() { api::fallback<int, Other>().run(); }
void badOptional(S& s) { s.optional<int>(); }
void badEmpty(S& s) { s.optional(); }
void badValues(S& s) { s.values<1, int>(); }
void badPrefix(S& s) { s.prefix<>(); }
void badFactory() { api::optional<int>().run(); }`,
  });

  it('gives the rest of the list to the pack and deduces the later parameters', () => {
    expect(targets(result())).toEqual([
      ['deduced', 'Method:main.cpp:S.argument'],
      ['defaulted', 'Method:main.cpp:S.fallback'],
      ['emptyPack', 'Method:main.cpp:S.packs'],
      ['factoryDeduced', 'Function:main.cpp:argument'],
      ['factoryDeduced', 'Method:main.cpp:Result.run'],
      ['factoryDefault', 'Function:main.cpp:fallback'],
      ['factoryDefault', 'Method:main.cpp:Result.run'],
      ['placeholder', 'Method:main.cpp:S.invented'],
      ['pointer', 'Method:main.cpp:S.optional'],
      ['prefixOnly', 'Method:main.cpp:S.prefix'],
      ['valuePack', 'Method:main.cpp:S.values'],
    ]);
  });
});

describe('C++ template parameters read by the parser', () => {
  const result = useFixture('cpp-pack-parser-slots', {
    'main.cpp': `template<class T> concept Any = true;
struct S {
  template<class α = int, class... Ts> void unicode() {}
  template<class β, class... Ts> void required() {}
  template<class γ> requires Any<γ> void constrained() {}
  template<class T = int*, class... Ts> void pointer() {}
  template<class = int, class...> void unnamed() {}
};
struct Result { void run() {} };
namespace api {
  template<class α = int, class... Ts> Result unicode() { return {}; }
  template<class α, class... Ts> Result argument(α) { return {}; }
  template<class T = int*, class... Ts> Result pointer() { return {}; }
}
void omitted(S& s) { s.unicode(); }
void emptyList(S& s) { s.unicode<>(); }
void supplied(S& s) { s.required<int>(); }
void satisfied(S& s) { s.constrained<int>(); }
void pointerDefault(S& s) { s.pointer(); }
void unnamedDefault(S& s) { s.unnamed(); }
void factoryOmitted() { api::unicode().run(); }
void factoryEmpty() { api::unicode<>().run(); }
void factoryArgument() { api::argument(1).run(); }
void factoryPointer() { api::pointer().run(); }
void badRequired(S& s) { s.required<>(); }
void badConstrained(S& s) { s.constrained(); }`,
  });

  it('keeps Unicode names, pointer defaults and unnamed positions', () => {
    expect(targets(result())).toEqual([
      ['emptyList', 'Method:main.cpp:S.unicode'],
      ['factoryArgument', 'Function:main.cpp:argument'],
      ['factoryArgument', 'Method:main.cpp:Result.run'],
      ['factoryEmpty', 'Function:main.cpp:unicode'],
      ['factoryEmpty', 'Method:main.cpp:Result.run'],
      ['factoryOmitted', 'Function:main.cpp:unicode'],
      ['factoryOmitted', 'Method:main.cpp:Result.run'],
      ['factoryPointer', 'Function:main.cpp:pointer'],
      ['factoryPointer', 'Method:main.cpp:Result.run'],
      ['omitted', 'Method:main.cpp:S.unicode'],
      ['pointerDefault', 'Method:main.cpp:S.pointer'],
      ['satisfied', 'Method:main.cpp:S.constrained'],
      ['supplied', 'Method:main.cpp:S.required'],
      ['unnamedDefault', 'Method:main.cpp:S.unnamed'],
    ]);
  });
});

describe('C++ operators in explicit template arguments', () => {
  const result = useFixture('cpp-template-argument-operators', {
    'main.cpp': `constexpr int K = 3;
namespace api {
  struct Result { void run() {} };
  template<bool B, class T> T plain() { return {}; }
  template<bool B, class T = int> T fallback() { return {}; }
  template<class T, bool B> T reversed() { return {}; }
  template<int N, class T> T sized() { return {}; }
}
struct S { template<int N> void bits() {} };
void call() { api::plain<(2 > 1), api::Result>(); }
void result() { api::plain<(2 > 1), api::Result>().run(); }
void global() { ::api::plain<(K > 1 && K > 2), ::api::Result>().run(); }
void stored() { auto r = api::fallback<(2 > 1), api::Result>(); r.run(); }
void reversed() { api::reversed<api::Result, (2 > 1)>().run(); }
void less() { api::plain<K < 5, api::Result>().run(); }
void shifted() { api::sized<1 << 3, api::Result>().run(); }
void member(S& s) { s.bits<1 << 3>(); }
void badShift() { api::sized<1 << 3>().run(); }`,
  });

  it('keeps comparisons and shifts inside their own argument', () => {
    expect(targets(result())).toEqual([
      ['call', 'Function:main.cpp:plain'],
      ['global', 'Function:main.cpp:plain'],
      ['global', 'Method:main.cpp:api.Result.run'],
      ['less', 'Function:main.cpp:plain'],
      ['less', 'Method:main.cpp:api.Result.run'],
      ['member', 'Method:main.cpp:S.bits'],
      ['result', 'Function:main.cpp:plain'],
      ['result', 'Method:main.cpp:api.Result.run'],
      ['reversed', 'Function:main.cpp:reversed'],
      ['reversed', 'Method:main.cpp:api.Result.run'],
      ['shifted', 'Function:main.cpp:sized'],
      ['shifted', 'Method:main.cpp:api.Result.run'],
      ['stored', 'Function:main.cpp:fallback'],
      ['stored', 'Method:main.cpp:api.Result.run'],
    ]);
  });
});

describe('C++ explicit arguments of static member templates', () => {
  const result = useFixture('cpp-static-member-arguments', {
    'main.cpp': `struct Widget {};
struct Factory {
  template<class T> static T* create() { return nullptr; }
  template<class T, class U> static T* from(U) { return nullptr; }
  template<int N> static void size() {}
  static void ordinary() {}
};
namespace api {
  template<class T> struct Registry { template<class U> static void add() {} };
  struct Factory { template<class T> static T* create() { return nullptr; } };
}
struct Derived : Factory { void inside() { Factory::create<Widget>(); } };
void direct() { Factory::create<Widget>(); }
void global() { ::Factory::create<Widget>(); }
void deduced() { Factory::from<Widget>(1); }
void value() { Factory::size<1 << 3>(); }
void inherited() { Derived::create<Widget>(); }
void classArguments() { api::Registry<int>::add<Widget>(); }
void sameName() { api::Factory::create<Widget>(); }
void missing() { Factory::create(); }
void wrongKind() { Factory::create<1>(); }
void tooMany() { Factory::create<int, int>(); }
void noTemplate() { Factory::ordinary<int>(); }`,
  });

  it('reads the list after the member name, not the list of its class', () => {
    expect(targets(result())).toEqual([
      ['classArguments', 'Method:main.cpp:api.Registry.add'],
      ['deduced', 'Method:main.cpp:Factory.from'],
      ['direct', 'Method:main.cpp:Factory.create'],
      ['global', 'Method:main.cpp:Factory.create'],
      ['inherited', 'Method:main.cpp:Factory.create'],
      ['inside', 'Method:main.cpp:Factory.create'],
      ['sameName', 'Method:main.cpp:api.Factory.create'],
      ['value', 'Method:main.cpp:Factory.size'],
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
