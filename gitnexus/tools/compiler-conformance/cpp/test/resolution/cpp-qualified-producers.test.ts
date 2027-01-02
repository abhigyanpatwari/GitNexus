import {
  describe,
  expect,
  getRelationships,
  it,
  type PipelineResult,
  useFixture,
} from '../../../support/fixtures.js';

function targets(result: PipelineResult, caller: string) {
  return getRelationships(result, 'CALLS')
    .filter(({ source }) => source === caller)
    .map(({ rel }) => rel.targetId.split('~c:', 1)[0])
    .sort();
}

describe('C++ concrete return types on otherwise identical function templates', () => {
  const result = useFixture('cpp-template-concrete-return-selection', {
    'main.cpp': `struct Good { void run(); };
struct Wrong { void run(); };
namespace api {
  template<class T> Wrong make();
  template<class T = int> Good make();
  template<class T = int> int value(T);
  template<class T> long value(T);
}
void omitted() { api::make().run(); }
void empty() { api::make<>().run(); }
void both() { api::make<int>().run(); }
void ambiguous() { api::value<int>(1); }`,
  });

  it('keeps both return-only overloads and gives the default only to its declaration', () => {
    const nodes = [...result().graph.iterNodes()]
      .filter(
        (node) => node.label === 'Function' && ['make', 'value'].includes(node.properties.name),
      )
      .map((node) => node.properties.returnType)
      .sort();
    expect(nodes).toEqual(['Good', 'Wrong', 'int', 'long']);
    for (const caller of ['omitted', 'empty']) {
      expect(targets(result(), caller)).toEqual([
        'Function:main.cpp:make#0~return:Good',
        'Method:main.cpp:Good.run#0',
      ]);
    }
    expect(targets(result(), 'both')).toEqual([]);
    expect(targets(result(), 'ambiguous')).toEqual([]);
  });
});

describe('C++ aliases of concrete template return types', () => {
  const result = useFixture('cpp-template-return-specialization', {
    'main.cpp': `template<class> struct Box {};
using R = Box<int>;
namespace api {
  template<class T> R f(T);
  template<class T> Box<int> f(T) { return {}; }
  template<class T = int> R other();
  template<class T> Box<double> other() { return {}; }
}
void matched() { api::f(1); }
void defaulted() { api::other(); }
void ambiguous() { api::other<int>(); }`,
  });

  it('pairs an alias with its specialization and keeps other specializations distinct', () => {
    expect(targets(result(), 'matched')).toEqual(['Function:main.cpp:f#1~T']);
    expect(targets(result(), 'defaulted')).toEqual(['Function:main.cpp:other#0~return:R']);
    expect(targets(result(), 'ambiguous')).toEqual([]);
  });
});

describe('C++ template declaration in an included header', () => {
  const result = useFixture('cpp-distinct-return-header', {
    'api.hpp': `struct Good { void run(); };
namespace api { template<class T = int> Good make(); }`,
    'main.cpp': `#include "api.hpp"
struct Wrong { void run(); };
namespace api { template<class T> Wrong make() { return {}; } }
void fromHeader() { api::make().run(); }`,
  });

  it('does not donate the header default to an unrelated definition', () => {
    expect(targets(result(), 'fromHeader')).toEqual([
      'Function:api.hpp:make#0',
      'Method:api.hpp:Good.run#0',
    ]);
  });
});

describe('C++ template defaults with nonempty function argument lists', () => {
  const result = useFixture('cpp-qualified-deduced-defaults', {
    'main.cpp': `struct Product { void run(); };
namespace api { template<class T> T make(int); }
void early() { api::make(1).run(); }
namespace api {
  template<class T = Product> T make(int);
  template<class U> U make(int) { return U{}; }
  template<class T, class R = Product> R get(T);
  template<class A, class B> B get(A) { return B{}; }
}
void direct() { api::make(1).run(); }
void stored() { auto x = api::make(1); x.run(); }
void explicitType() { api::make<Product>(1).run(); }
void deduced() { api::get(1).run(); }`,
  });

  it('uses the visible declaration for substitution and the matching body for the call', () => {
    expect(targets(result(), 'early')).toEqual([]);
    for (const caller of ['direct', 'stored', 'explicitType', 'deduced']) {
      const calls = getRelationships(result(), 'CALLS').filter(({ source }) => source === caller);
      const producer = calls.find(
        ({ target }) => target === (caller === 'deduced' ? 'get' : 'make'),
      );
      if (!producer) throw new Error(`Missing producer for ${caller}`);
      expect(result().graph.getNode(producer.rel.targetId)?.properties.startLine).toBe(
        caller === 'deduced' ? 7 : 5,
      );
      expect(targets(result(), caller)).toContain('Method:main.cpp:Product.run#0');
    }
  });
});

describe('C++ explicit non-type arguments and leading constraints', () => {
  const result = useFixture('cpp-leading-int-constraints', {
    'main.cpp': `namespace api {
  template<int N> requires (N > 0) void f();
  template<int M> requires (M < 0) void f() {}
  template<int N> requires (N > 0) void g();
  template<int N> requires (N < 0) void g() {}
}
void positive() { api::f<1>(); api::g<1>(); }
void negative() { api::f<-1>(); api::g<-1>(); }
void zero() { api::f<0>(); api::g<0>(); }`,
  });

  it('separates both the redeclaration signatures and graph identities', () => {
    const positions = (caller: string) =>
      getRelationships(result(), 'CALLS')
        .filter(({ source }) => source === caller)
        .map(({ rel }) => result().graph.getNode(rel.targetId)?.properties.startLine)
        .sort();
    expect(positions('positive')).toEqual([1, 3]);
    expect(positions('negative')).toEqual([2, 4]);
    expect(positions('zero')).toEqual([]);
  });
});

describe('C++ namespace-specific template declaration anchors', () => {
  const result = useFixture('cpp-ns-template-anchors', {
    'main.cpp': `namespace n::a { template<class T> int make(); }
namespace n::b { template<class T> int make(); }
namespace n::a { template<class T> int make() { return 1; } }
namespace n::b { template<class T> int make() { return 2; } }
void first() { n::a::make<int>(); }
void second() { n::b::make<int>(); }`,
  });

  it('uses the retained graph declaration of each selected template', () => {
    expect(targets(result(), 'first')).toEqual(['Function:main.cpp:make#0~namespace:n.a']);
    expect(targets(result(), 'second')).toEqual(['Function:main.cpp:make#0~namespace:n.b']);
  });
});

describe('C++ visible overloads and argument shapes on namespace producers', () => {
  const result = useFixture('cpp-qualified-producer-selection', {
    'main.cpp': `struct Early { void run(); };
struct Late { void run(); };
struct Wrong {};
struct handle {};
namespace api {
  Early make(double);
  Late pick(int);
  Early pick(void*);
  Early only(int);
}
namespace client {
  namespace handle = api;
  void nearer() { handle::make(1).run(); }
  void nearerStored() { auto x = handle::make(1); x.run(); }
}
void direct() { api::make(1).run(); }
void stored() { auto x = api::make(1); x.run(); }
namespace api { Late make(int); }
void after() { api::make(1).run(); }
void pointer(int* p) { api::pick(p).run(); }
void mismatch(Wrong x) { api::only(x).run(); }
template<class T> struct Outer { template<class U> struct Wrap {}; };
namespace api { template<class T> void take(Outer<int>::Wrap<T>); }
void equivalent(Outer<int>::Wrap<unsigned> x) { api::take<unsigned int>(x); }
void different(Outer<int>::Wrap<unsigned> x) { api::take<int>(x); }`,
  });

  it.each(['direct', 'stored', 'nearer', 'nearerStored', 'pointer'])(
    '%s selects the visible and convertible producer',
    (caller) => {
      const edges = targets(result(), caller);
      expect(edges).toHaveLength(2);
      expect(edges).toContain('Method:main.cpp:Early.run#0');
      const [producer] = edges;
      expect(result().graph.getNode(producer)?.properties.returnType).toBe('Early');
    },
  );

  it('admits the better conversion only after its declaration', () => {
    expect(targets(result(), 'after')).toContain('Method:main.cpp:Late.run#0');
  });

  it('checks a lone overload and compares canonical explicit argument types', () => {
    expect(targets(result(), 'mismatch')).toEqual([]);
    expect(targets(result(), 'equivalent')).toHaveLength(1);
    expect(targets(result(), 'different')).toEqual([]);
  });
});

describe('C++ explicit template arguments fix the parameter types', () => {
  const result = useFixture('cpp-explicit-argument-conversions', {
    'main.cpp': `struct Product { void run(); };
struct Good {};
struct Wrong {};
struct Derived : Good {};
struct From { From(int); };
struct Any { template<class U> Any(U); };
struct Into { template<class U> operator U(); };
template<class> struct Box {};
using GoodAlias = Good;
using Ints = Box<int>;
struct S {
  template<class T> void take(T);
  template<class T> void ref(const T&);
  template<class T> void forward(T&&);
  template<class T> void box(const Box<T>&);
  template<class T, class U> void pair(T, U);
  template<class T, class... Args> void pack(T, Args...);
  template<class T> static void still(T);
};
namespace api {
  template<class T> T make(T);
  template<class T> void only(T);
  template<class T> requires(sizeof(T) == sizeof(int)) void sized(T);
}
void exact(S& s) { s.take<int>(1); }
void converted(S& s) { s.take<double>(1); }
void literal(S& s) { s.take<const char*>("x"); }
void constructed(S& s) { s.take<From>(1); }
void deducedConstructor(S& s) { s.take<Any>(1); }
void deducedOperator(S& s) { s.take<int>(Into{}); }
void aliased(S& s, Good g) { s.take<GoodAlias>(g); }
void base(S& s, Derived d) { s.ref<Good>(d); }
void nested(S& s, Ints b) { s.box<int>(b); }
void partial(S& s) { s.pair<double>(1, "x"); }
void packed(S& s) { s.pack<double>(1, "x", 2); }
void lvalue(S& s, int x) { s.forward<int&>(x); }
void fixedStatic() { S::still<double>(1); }
void mismatch(S& s) { s.take<int>("x"); }
void referenceMismatch(S& s) { s.ref<Good>(Wrong{}); }
void nestedMismatch(S& s) { s.box<int>(Wrong{}); }
void partialMismatch(S& s) { s.pair<int>("x", 1); }
void packedMismatch(S& s) { s.pack<Good>(Wrong{}, 1); }
void lvalueMismatch(S& s, int x) { s.forward<int>(x); }
void staticMismatch() { S::still<int>("x"); }
void product() { api::make<Product>(Product{}).run(); }
void notProduct() { api::make<Product>(1).run(); }
void producer() { api::only<double>(1); }
void producerMismatch() { api::only<Good>(Wrong{}); }
void constrained() { api::sized<int>(1.5); }`,
  });

  it.each([
    ['exact', 'take#1'],
    ['converted', 'take#1'],
    ['literal', 'take#1'],
    ['constructed', 'take#1'],
    ['deducedConstructor', 'take#1'],
    ['deducedOperator', 'take#1'],
    ['aliased', 'take#1'],
    ['base', 'ref#1~shape:T:const:lvalue-ref:0'],
    ['nested', 'box#1~shape:Box:const:lvalue-ref:0'],
    ['partial', 'pair#2'],
    ['packed', 'pack'],
    ['lvalue', 'forward#1~shape:T:none:rvalue-ref:0'],
    ['fixedStatic', 'still#1'],
  ])('%s links the convertible member', (caller, member) => {
    expect(targets(result(), caller)).toEqual(['Method:main.cpp:S.' + member]);
  });

  it.each([
    'mismatch',
    'referenceMismatch',
    'nestedMismatch',
    'partialMismatch',
    'packedMismatch',
    'lvalueMismatch',
    'staticMismatch',
  ])('%s has no conversion to the fixed member parameter', (caller) => {
    expect(targets(result(), caller)).toEqual([]);
  });

  it('types a namespace result only when the argument converts', () => {
    expect(targets(result(), 'product')).toEqual([
      'Function:main.cpp:make#1~T',
      'Method:main.cpp:Product.run#0',
    ]);
    expect(targets(result(), 'notProduct')).toEqual([]);
    expect(targets(result(), 'producer')).toEqual(['Function:main.cpp:only#1~T']);
    expect(targets(result(), 'producerMismatch')).toEqual([]);
    expect(targets(result(), 'constrained')).toEqual(['Function:main.cpp:sized#1~T']);
  });
});

describe('C++ names in explicit template arguments', () => {
  const result = useFixture('cpp-explicit-argument-scopes', {
    'api.hpp': `struct Value {};
namespace api {
  using Kind = Value;
  template<class T> void take(T);
  template<class T> void both(Kind, T);
}`,
    'api.cpp': `#include "api.hpp"
namespace api {
  template<class Renamed> void take(Renamed) {}
  template<class Value> void both(Kind, Value) {}
}`,
    'main.cpp': `#include "api.hpp"
struct T {};
using Kind = int;
void callerAlias() { api::take<Kind>(1); }
void sameName(T t) { api::take<T>(t); }
void bothScopes(Value v) { api::both<Kind>(v, 1); }
void callerAliasMismatch(Value v) { api::take<Kind>(v); }
void sameNameMismatch(T t) { api::take<Value>(t); }`,
  });

  it('looks up an argument at the call and a parameter at its declaration', () => {
    expect(targets(result(), 'callerAlias')).toEqual(['Function:api.cpp:take#1~Renamed']);
    expect(targets(result(), 'sameName')).toEqual(['Function:api.cpp:take#1~Renamed']);
    expect(targets(result(), 'bothScopes')).toEqual(['Function:api.cpp:both#2~Kind,Value']);
    expect(targets(result(), 'callerAliasMismatch')).toEqual([]);
    expect(targets(result(), 'sameNameMismatch')).toEqual([]);
  });
});

describe('C++ overload ranking with explicit template arguments', () => {
  const result = useFixture('cpp-explicit-argument-ranking', {
    'main.cpp': `struct A { void run(); };
struct B { void run(); };
namespace api {
  template<class T> A make(T);
  template<class T> B make(double);
  template<class T, class U> A later(T, U);
  template<class T> B later(T, double);
  template<class T> A fixed(T);
  template<class T> B fixed(int);
  template<class T> A dots(T);
  template<class T> B dots(...);
}
struct S {
  template<class T> A pick(T);
  template<class T> B pick(double);
  template<class T> A mixed(T);
  B mixed(double);
  template<class T> static A still(T);
  template<class T> static B still(double);
};
void exact() { api::make<int>(1).run(); }
void floating() { api::make<int>(1.5).run(); }
void deduced() { api::later<int>(1, 2).run(); }
void specialized() { api::fixed<int>(1).run(); }
void overDots() { api::dots<int>(1).run(); }
void onlyDots() { api::dots<int>("x").run(); }
void member(S& s) { s.pick<int>(1); }
void memberFloating(S& s) { s.pick<int>(1.5); }
void templateOnly(S& s) { s.mixed<int>(1); }
void still() { S::still<int>(1); }
void stillFloating() { S::still<int>(1.5); }`,
  });

  it.each([
    ['exact', 'Function:main.cpp:make#1~T', 'A'],
    ['floating', 'Function:main.cpp:make#1~double', 'B'],
    ['deduced', 'Function:main.cpp:later#2~T,U', 'A'],
    ['specialized', 'Function:main.cpp:fixed#1~int', 'B'],
    ['overDots', 'Function:main.cpp:dots#1~T', 'A'],
    ['onlyDots', 'Function:main.cpp:dots', 'B'],
  ])('%s selects the producer and its result', (caller, producer, type) => {
    expect(targets(result(), caller)).toEqual([producer, `Method:main.cpp:${type}.run#0`]);
  });

  it.each([
    ['member', 'pick#1~T'],
    ['memberFloating', 'pick#1~double'],
    ['templateOnly', 'mixed#1~T'],
    ['still', 'still#1~T'],
    ['stillFloating', 'still#1~double'],
  ])('%s selects the member declaration', (caller, member) => {
    expect(targets(result(), caller)).toEqual(['Method:main.cpp:S.' + member]);
  });
});

describe('C++ namespace calls through several constructors or bases', () => {
  const result = useFixture('cpp-selected-conversions', {
    'main.cpp': `struct Two { Two(int); Two(long); void run(); };
struct Mixed { Mixed(int); Mixed(double); };
struct Text { Text(const char*); Text(int); };
struct Wide { Wide(long); Wide(double); };
struct Ref { Ref(); };
struct Bound { Bound(const Ref&); Bound(Ref&&); };
struct Partly { Partly(const char*); Partly(int) = delete; };
using Whole = int;
struct Named { Named(Whole); };
struct Base { Base(int); explicit Base(const char*); };
struct Inherited : Base { using Base::Base; };
struct Again : Inherited { using Inherited::Inherited; };
struct Plain : Base { Plain(); };
struct Strict : Base { using Base::Base; explicit Strict(int); };
struct Erased : Base { using Base::Base; Erased(int) = delete; };
struct ToInt { operator int() const; };
struct Middle : ToInt {};
struct Deep : Middle {};
struct Hidden : ToInt { explicit operator int() const; };
struct A {};
struct B {};
struct ToA { operator A() const; };
struct ToB { operator B() const; };
struct Both : ToA, ToB {};
struct Either { operator int() const; operator double() const; };
struct Neither { operator long() const; operator double() const; };
struct ToWhole { operator Whole() const; };
template<class T> struct Mixin : T { using T::T; };
struct Composed : Mixin<Base> { using Mixin<Base>::Mixin; };
struct ComposedInt : Mixin<ToInt> {};
namespace p {
  void two(Two); void mixed(Mixed); void text(Text); void wide(Wide); void bound(Bound);
  void partly(Partly); void named(Named); void inherited(const Inherited&); void again(Again);
  void plain(Plain); void strict(Strict); void erased(Erased); void composed(Composed);
  void number(int); void real(double); void a(A); void b(B); void any(auto&&);
  Two same(Two);
}
void intExact() { p::two(1); }
void longExact() { p::two(1L); }
void promoted() { p::two('c'); }
void mixedInt() { p::mixed(1); }
void mixedFloat() { p::mixed(1.5f); }
void mixedChar() { p::mixed('c'); }
void textLiteral() { p::text("x"); }
void textInt() { p::text(1); }
void textNull() { p::text(nullptr); }
void temporary() { p::bound(Ref{}); }
void wideLong() { p::wide(1L); }
void partlyText() { p::partly("x"); }
void aliased() { p::named(1); }
void oneBase() { p::inherited(1); }
void twoBases() { p::again(1); }
void oneLevel(Middle m) { p::number(m); }
void twoLevels(Deep d) { p::number(d); }
void followed(Deep d) { p::real(d); }
void firstBase(Both b) { p::a(b); }
void secondBase(Both b) { p::b(b); }
void eitherInt(Either e) { p::number(e); }
void eitherReal(Either e) { p::real(e); }
void aliasedResult(ToWhole w) { p::number(w); }
void dependentBase() { p::composed(1); }
void dependentOperator(ComposedInt c) { p::number(c); }
void forwarded() { p::any(1); }
void chained() { p::same(1).run(); }
void wideTie() { p::wide(1); }
void wideChar() { p::wide('c'); }
void textWrong() { p::text(A{}); }
void partlyDeleted() { p::partly(1); }
void explicitBase() { p::inherited("x"); }
void notInherited() { p::plain(1); }
void hiddenExplicit() { p::strict(1); }
void hiddenDeleted() { p::erased(1); }
void hiddenOperator(Hidden h) { p::number(h); }
void noOperator(Deep d) { p::a(d); }
void wrongBases(Both b) { p::number(b); }
void neither(Neither n) { p::number(n); }`,
  });

  it.each([
    ['intExact', 'two#1~Two'],
    ['longExact', 'two#1~Two'],
    ['promoted', 'two#1~Two'],
    ['mixedInt', 'mixed#1~Mixed'],
    ['mixedFloat', 'mixed#1~Mixed'],
    ['mixedChar', 'mixed#1~Mixed'],
    ['textLiteral', 'text#1~Text'],
    ['textInt', 'text#1~Text'],
    ['textNull', 'text#1~Text'],
    ['temporary', 'bound#1~Bound'],
    ['wideLong', 'wide#1~Wide'],
    ['partlyText', 'partly#1~Partly'],
    ['aliased', 'named#1~Named'],
    ['oneBase', 'inherited#1~Inherited~shape:Inherited:const:lvalue-ref:0'],
    ['twoBases', 'again#1~Again'],
    ['oneLevel', 'number#1~int'],
    ['twoLevels', 'number#1~int'],
    ['followed', 'real#1~double'],
    ['firstBase', 'a#1~A'],
    ['secondBase', 'b#1~B'],
    ['eitherInt', 'number#1~int'],
    ['eitherReal', 'real#1~double'],
    ['aliasedResult', 'number#1~int'],
    ['dependentBase', 'composed#1~Composed'],
    ['dependentOperator', 'number#1~int'],
    ['forwarded', 'any#1~auto~shape:auto:none:rvalue-ref:0'],
  ])('%s links the function its argument converts to', (caller, callee) => {
    expect(targets(result(), caller)).toEqual(['Function:main.cpp:' + callee]);
  });

  it('types the result of a converted call', () => {
    expect(targets(result(), 'chained')).toEqual([
      'Function:main.cpp:same#1~Two',
      'Method:main.cpp:Two.run#0',
    ]);
  });

  it.each([
    'wideTie',
    'wideChar',
    'textWrong',
    'partlyDeleted',
    'explicitBase',
    'notInherited',
    'hiddenExplicit',
    'hiddenDeleted',
    'hiddenOperator',
    'noOperator',
    'wrongBases',
    'neither',
  ])('%s has no usable conversion', (caller) => {
    expect(targets(result(), caller)).toEqual([]);
  });
});

describe('C++ overloads that need a user-defined conversion', () => {
  const result = useFixture('cpp-selected-conversion-overloads', {
    'main.cpp': `struct Two { Two(int); Two(long); };
struct Wide { Wide(long); Wide(double); };
struct Text { Text(const char*); };
struct Base { Base(int); };
struct Strict : Base { using Base::Base; explicit Strict(int); };
struct ToInt { operator int() const; };
struct Closed : private ToInt {};
struct Hidden : ToInt { explicit operator int() const; };
template<bool B> struct Either { operator int() requires B; operator short() requires (!B); };
template<bool B> struct Sized { Sized(int) requires B; Sized(long) requires (!B); };
namespace p {
  void large(long); void sized(Sized<true>);
  void two(Two); void two(...);
  void classes(Two); void classes(Text);
  void strict(Strict); void strict(...);
  void wide(Wide); void wide(...);
  void number(int); void number(...);
  void lone(Wide); void closed(int);
}
namespace q = p;
struct S { template<class T> void take(T); };
void overDots() { p::two(1); }
void onlyDots() { p::two("x"); }
void toTwo() { p::classes(1); }
void toText() { p::classes("x"); }
void explicitDots() { p::strict(1); }
void hiddenOperator(Hidden h) { p::number(h); }
void constrainedOperator(Either<true> e) { p::large(e); }
void constrainedConstructor(short s) { p::sized(s); }
void blockedTie() { p::wide(1); }
void blockedBase(Closed c) { p::number(c); }
void aliasTie() { q::lone(1); }
void aliasPrivate(Closed c) { q::closed(c); }
void fixedTie(S& s) { s.take<Wide>(1); }`,
  });

  it.each([
    ['overDots', 'two#1~Two'],
    ['onlyDots', 'two'],
    ['toTwo', 'classes#1~Two'],
    ['toText', 'classes#1~Text'],
    ['explicitDots', 'strict'],
    ['hiddenOperator', 'number'],
    ['constrainedOperator', 'large#1~long~shape:int:none:value:0:long'],
    ['constrainedConstructor', 'sized#1~Sized'],
  ])('%s selects the best overload', (caller, callee) => {
    expect(targets(result(), caller)).toEqual(['Function:main.cpp:' + callee]);
  });

  it.each(['blockedTie', 'blockedBase', 'aliasTie', 'aliasPrivate', 'fixedTie'])(
    '%s selects a conversion that cannot be used',
    (caller) => {
      expect(targets(result(), caller)).toEqual([]);
    },
  );
});
