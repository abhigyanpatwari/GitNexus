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
