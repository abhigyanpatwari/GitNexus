import { fileURLToPath } from 'node:url';
import {
  describe,
  expect,
  getRelationships,
  it,
  type PipelineResult,
  useFixture,
  useProject,
} from '../../../support/fixtures.js';
import { checkConfigChanges } from '../../../support/incremental.js';

const baseRead = 'Method:main.cpp:Base.read#0';
const factory = 'Function:main.cpp:make#0';

function callTargets(result: PipelineResult) {
  // An unambiguous target needs only its owner, name and arity. If that
  // prefix names several overloads, check the entire ID, including cv and types.
  const unique = new Map<string, string | null>();
  for (const { id } of result.graph.iterNodes()) {
    const key = id.split('~', 1)[0];
    unique.set(key, unique.has(key) ? null : id);
  }
  return getRelationships(result, 'CALLS')
    .map(({ source, rel }) => {
      const key = rel.targetId.split('~', 1)[0];
      return [source, unique.get(key) === rel.targetId ? key : rel.targetId];
    })
    .sort();
}

describe('C++ direct and aliased lookup paths (#1892)', () => {
  const result = useProject(
    fileURLToPath(
      new URL(
        '../../../../../test/fixtures/compiler-conformance/cpp-alias-lookup-paths/',
        import.meta.url,
      ),
    ),
  );

  const plainRead = 'Method:Calls.cpp:Plain.read';
  const factoryTargets = ['Function:Calls.cpp:make', 'Method:Calls.cpp:lib.S.m'] as const;
  it.each([
    ['aliased', ['Function:Calls.cpp:process']],
    ['direct', ['Function:Calls.cpp:process']],
    ['fromAlias', [plainRead]],
    ['fromDirect', [plainRead]],
    ['fromObject', [plainRead]],
    ['chained', factoryTargets],
    ['inferred', factoryTargets],
    ['declared', ['Method:Calls.cpp:lib.S.m']],
  ] as const)('%s reaches only the expected declarations', (caller, expected) => {
    const calls = getRelationships(result(), 'CALLS').filter(({ source }) => source === caller);
    expect(calls.map(({ rel }) => rel.targetId.split('#')[0]).sort()).toEqual(expected);
  });

  it('records the class behind the base alias in the inheritance graph', () => {
    expect(
      getRelationships(result(), 'EXTENDS')
        .map(({ source, target }) => [source, target])
        .sort(),
    ).toEqual([
      ['Direct', 'Plain'],
      ['Single', 'Plain'],
    ]);
  });
});

describe.each([['Left'], ['Right']] as const)(
  'C++ namespace alias selecting a direct base in %s',
  (choice) => {
    const result = useFixture('cpp-namespace-base-' + choice, {
      'Left.hpp': 'namespace Left { template<class T> struct Base { int read(); }; }',
      'Right.hpp': 'namespace Right { template<class T> struct Base { int read(); }; }',
      'Choice.hpp': `#include "Left.hpp"
#include "Right.hpp"
namespace chosen = ${choice};`,
      'main.cpp': `#include "Choice.hpp"
struct Single : chosen::Base<int> {};
int viaNamespace(Single& d) { return d.read(); }`,
    });

    it('binds the base and its inherited method to the same header without a type alias', () => {
      const base = `${choice}.hpp:${choice}.Base`;
      expect(getRelationships(result(), 'EXTENDS').map(({ rel }) => rel.targetId)).toEqual([
        'Struct:' + base,
      ]);
      expect(callTargets(result())).toEqual([['viaNamespace', 'Method:' + base + '.read#0']]);
    });
  },
);

describe('C++ nested namespaces without aliases', () => {
  const result = useFixture('cpp-nested-namespace', {
    'lib.h': 'namespace a::b { void process(); }',
    'main.cpp': `#include "lib.h"
namespace other { namespace b { void process(); } }
void call() { a::b::process(); }
namespace client {
namespace a::b { void process(); }
void relative() { a::b::process(); }
void absolute() { ::a::b::process(); }
}
void wrong() { absent::b::process(); }`,
  });

  it.each([
    ['call', 'Function:lib.h:process#0'],
    ['relative', 'Function:main.cpp:process#0~namespace:client.a.b'],
    ['absolute', 'Function:lib.h:process#0'],
  ])('respects the full namespace at %s', (caller, target) => {
    const calls = getRelationships(result(), 'CALLS').filter(({ source }) => source === caller);
    expect(calls.map(({ rel }) => rel.targetId)).toEqual([target]);
  });
  it('rejects a missing outer namespace', () => {
    expect(getRelationships(result(), 'CALLS').filter(({ source }) => source === 'wrong')).toEqual(
      [],
    );
  });
});

describe('C++ namespace lookup with class templates', () => {
  const result = useFixture('cpp-template-qualifiers', {
    'main.cpp': `namespace app { namespace detail {
template<class T> struct Registry { static void add(int); };
struct Item {};
void inside() { app::detail::Registry<int>::add(1); }
} }
namespace app { void relative() { detail::Registry<int>::add(1); } }
namespace alt::detail {
template<class T> struct Registry { static void add(int); };
}
namespace api = alt;
template<class T> struct Holder { static void get(); };
void outside() { app::detail::Registry<int>::add(1); }
template<class T> void dependent() { app::detail::Registry<T>::add(1); }
void alias() { api::detail::Registry<int>::add(1); }
void direct() { alt::detail::Registry<int>::add(1); }
void nested() { Holder<app::detail::Item>::get(); }
void missing() { absent::detail::Registry<int>::add(1); }`,
  });

  it('keeps the selected class and ignores namespace names inside template arguments', () => {
    const appAdd = 'Method:main.cpp:app.detail.Registry.add#1';
    expect(callTargets(result())).toEqual([
      ['alias', 'Method:main.cpp:alt.detail.Registry.add#1'],
      ['dependent', appAdd],
      ['direct', 'Method:main.cpp:alt.detail.Registry.add#1'],
      ['inside', appAdd],
      ['nested', 'Method:main.cpp:Holder.get#0'],
      ['outside', appAdd],
      ['relative', appAdd],
    ]);
  });
});

it('keeps the same class target when another file opens a namesake namespace', async () => {
  const target = ['Method:main.cpp:app.detail.Registry.add#1~c:16619u1'];
  await checkConfigChanges({
    name: 'unrelated nested namespace',
    files: {
      'main.cpp': `namespace app { namespace detail {
template<class T> struct Registry { static void add(int); };
} }
void call() { app::detail::Registry<int>::add(1); }`,
      'other.cpp': 'namespace unrelated {}',
    },
    edit: { 'other.cpp': 'namespace unrelated::detail {}' },
    caller: 'Function:main.cpp:call#0',
    before: target,
    after: target,
  });
});

describe('C++ base aliases and template arguments', () => {
  const result = useFixture('cpp-base-aliases', {
    'lib.h': `namespace impl { template<class T> struct Base { void read() {} }; }
namespace decoy { template<class T> struct Base { void read() {} }; }
namespace api = impl;
using api::Base;
template<class T> using Handle = Base<T>;
using Alternative = decoy::Base<int>;
using Equivalent = impl::Base<int>;
using Different = impl::Base<long>;
typedef Handle<int> Concrete;`,
    'main.cpp': `#include "lib.h"
template<class T> struct Derived : Handle<T> {};
struct Single : Concrete {};
struct Private : private Concrete {};
struct Exposed : private Concrete { using Concrete::read; };
struct Reexposed : private Concrete { using Equivalent::read; };
struct Spelled : private impl::Base<int> { using Here = Equivalent; using Here::read; };
struct WrongArgs : private Concrete { using Different::read; };
struct WrongOwner : private Concrete { using Alternative::read; };
struct Other : Alternative {};
struct Multiple : Single, Other {};
namespace client {
using Local = Concrete;
struct Qualified : private client::Local { using Local::read; };
struct Mid : protected Local {};
struct Indirect : private Mid { using Local::read; };
void qualified(Qualified& d) { d.read(); }
void indirect(Indirect& d) { d.read(); }
}
void inherited(Derived<int>& d) { d.read(); }
void single(Single& d) { d.read(); }
void exposed(Exposed& d) { d.read(); }
void reexposed(Reexposed& d) { d.read(); }
void spelled(Spelled& d) { d.read(); }
void wrongArgs(WrongArgs& d) { d.read(); }
void wrongOwner(WrongOwner& d) { d.read(); }
void inaccessible(Private& d) { d.read(); }
void ambiguous(Multiple& d) { d.read(); }`,
  });

  it.each(['inherited', 'single', 'exposed', 'reexposed', 'spelled', 'qualified', 'indirect'])(
    '%s selects the imported base',
    (caller) => {
      const calls = getRelationships(result(), 'CALLS').filter(({ source }) => source === caller);
      expect(calls.map(({ rel }) => rel.targetId)).toEqual([
        expect.stringContaining('Method:lib.h:impl.Base.read#'),
      ]);
    },
  );
  it('retains both distinct bases before rejecting an ambiguous call', () => {
    const parents = getRelationships(result(), 'EXTENDS')
      .filter(({ source }) => source === 'Single' || source === 'Other')
      .map(({ source, rel }) => [source, rel.targetId])
      .sort();
    expect(parents).toEqual([
      ['Other', 'Struct:lib.h:decoy.Base'],
      ['Single', 'Struct:lib.h:impl.Base'],
    ]);
  });
  it.each(['inaccessible', 'ambiguous', 'wrongArgs', 'wrongOwner'])(
    '%s leaves the inherited member unresolved',
    (caller) => {
      expect(getRelationships(result(), 'CALLS').filter(({ source }) => source === caller)).toEqual(
        [],
      );
    },
  );
});

describe('C++ global and local base aliases', () => {
  const result = useFixture('cpp-qualified-base-aliases', {
    'main.cpp': `struct Outer { void read(); void outer(); };
struct Inner { void read(); void inner(); };
using Pick = Outer;
namespace client {
using Pick = Inner;
struct Global : private ::Pick, private Pick { using ::Pick::read; };
struct Local : private ::Pick, private Pick { using Pick::read; };
struct Mixed : public ::Pick, private Pick {};
void global(Global& d) { d.read(); }
void local(Local& d) { d.read(); }
void visible(Mixed& d) { d.outer(); }
void hidden(Mixed& d) { d.inner(); }
}`,
  });

  it('preserves the qualifier on both the base and the using-declaration', () => {
    const calls = getRelationships(result(), 'CALLS').map(({ source, rel }) => [
      source,
      rel.targetId.split('#')[0],
    ]);
    expect(calls.sort()).toEqual([
      ['global', 'Method:main.cpp:Outer.read'],
      ['local', 'Method:main.cpp:Inner.read'],
      ['visible', 'Method:main.cpp:Outer.outer'],
    ]);
  });
});

describe('C++ template aliases in base and member using declarations', () => {
  const result = useFixture('cpp-alias-base-arguments', {
    'main.cpp': `template<class T> struct Base { void read(); };
template<class A, class B> struct Pair { void read(); };
template<class T> using Handle = Base<int>;
template<class T, class U> using Flip = Pair<U, T>;
template<class T> using Twice = Pair<T, T>;
template<class T> using Relay = Twice<T>;
using Reversed = Flip<int, double>;
struct Fixed : Handle<double> {};
struct Swapped : private Flip<int, double> { using Pair<double, int>::read; };
struct Repeated : private Twice<double> { using Pair<double, double>::read; };
struct Chained : private Relay<int> { using Pair<int, int>::read; };
struct Concrete : private Reversed { using Pair<double, int>::read; };
struct Exposed : private Base<int> { using Handle<double>::read; };
struct Wrong : private Flip<int, double> { using Pair<int, double>::read; };
struct Other : private Base<double> { using Handle<double>::read; };
void chained(Chained& d) { d.read(); }
void concrete(Concrete& d) { d.read(); }
void other(Other& d) { d.read(); }
void fixed(Fixed& d) { d.read(); }
void swapped(Swapped& d) { d.read(); }
void repeated(Repeated& d) { d.read(); }
void exposed(Exposed& d) { d.read(); }
void wrong(Wrong& d) { d.read(); }`,
  });

  it('records the primary classes behind the aliases', () => {
    expect(
      getRelationships(result(), 'EXTENDS')
        .map(({ source, target }) => [source, target])
        .sort(),
    ).toEqual([
      ['Chained', 'Pair'],
      ['Concrete', 'Pair'],
      ['Exposed', 'Base'],
      ['Fixed', 'Base'],
      ['Other', 'Base'],
      ['Repeated', 'Pair'],
      ['Swapped', 'Pair'],
      ['Wrong', 'Pair'],
    ]);
  });

  it('exposes read only through the matching specialization', () => {
    const pairRead = 'Method:main.cpp:Pair.read';
    expect(
      getRelationships(result(), 'CALLS')
        .map(({ source, rel }) => [source, rel.targetId.split('#')[0]])
        .sort(),
    ).toEqual([
      ['chained', pairRead],
      ['concrete', pairRead],
      ['exposed', 'Method:main.cpp:Base.read'],
      ['fixed', 'Method:main.cpp:Base.read'],
      ['repeated', pairRead],
      ['swapped', pairRead],
    ]);
  });
});

describe('C++ default arguments in base aliases', () => {
  const result = useFixture('cpp-defaulted-base-aliases', {
    'main.cpp': `template<class T> struct Base { void read(); };
template<class T=int> using Handle = Base<T>;
template<class T, class U=T> using Dependent = Base<U>;
template<class A, class B> struct Pair { void read(); };
template<class T, class U=int> using Flip = Pair<U, T>;
struct Default : Handle<> {};
struct Comment : Handle</* default */> {};
struct Exposed : private Base<int> { using Handle<>::read; };
struct Same : private Dependent<long> { using Base<long>::read; };
struct Partial : private Flip<double> { using Pair<int, double>::read; };
void empty(Default& d) { d.read(); }
void comment(Comment& d) { d.read(); }
void expose(Exposed& d) { d.read(); }
void same(Same& d) { d.read(); }
void partial(Partial& d) { d.read(); }`,
  });

  it('fills the missing arguments before matching the base and using-declaration', () => {
    expect(callTargets(result())).toEqual([
      ['comment', baseRead],
      ['empty', baseRead],
      ['expose', baseRead],
      ['partial', 'Method:main.cpp:Pair.read#0'],
      ['same', baseRead],
    ]);
  });
});

describe('C++ argument identity across base alias declarations', () => {
  const result = useFixture('cpp-base-alias-scopes', {
    'main.cpp': `struct Tag {};
namespace lib {
struct Tag {};
template<class T> struct Base { void read(); };
using Alias = Base<Tag>;
template<class U> using Fixed = Base<Tag>;
template<class T=Tag> using Default = Base<T>;
}
namespace other { struct Tag {}; using Alias = lib::Base<Tag>; }
struct D : lib::Alias {};
struct Match : private lib::Fixed<double> { using lib::Base<lib::Tag>::read; };
struct Inherit : private lib::Default<> { using lib::Alias::read; };
struct Wrong : private lib::Alias { using other::Alias::read; };
void good(D& d) { d.lib::Base<lib::Tag>::read(); }
void bad(D& d) { d.lib::Base<Tag>::read(); }
void match(Match& d) { d.read(); }
void inherit(Inherit& d) { d.read(); }
void wrong(Wrong& d) { d.read(); }`,
  });

  it('keeps the Tag named at the alias declaration distinct from both namesakes', () => {
    const libRead = 'Method:main.cpp:lib.Base.read#0';
    expect(callTargets(result())).toEqual([
      ['good', libRead],
      ['inherit', libRead],
      ['match', libRead],
    ]);
  });
});

describe('C++ alias lookup with collapsed references', () => {
  const result = useFixture('cpp-alias-collapsed-reference', {
    'main.cpp': `template<class T> struct Base { void take(T&&); void f(T&&); void f(double); };
using A = Base<int&>;
struct D : A {};
void call(D& d, int& x) { d.take(x); }
void exact(D& d, int& x) { d.A::take(x); }
void ranked(D& d, int& x) { d.f(x); }
void fallback(D& d) { d.f(1); }
void bad(D& d) { d.take(1); }`,
  });

  it('binds T&& as int& and rejects temporaries on that path', () => {
    expect(callTargets(result())).toEqual([
      ['call', 'Method:main.cpp:Base.take#1'],
      ['exact', 'Method:main.cpp:Base.take#1'],
      ['fallback', 'Method:main.cpp:Base.f#1~double~c:16619u1'],
      ['ranked', 'Method:main.cpp:Base.f#1~T~shape:T:none:rvalue-ref:0~c:16619u1'],
    ]);
  });
});

describe('C++ alias lookup with fixed member template slots', () => {
  const result = useFixture('cpp-member-template-fixed-type', {
    'main.cpp': `struct Widget {};
template<class, class> struct Pair {};
struct Host { template<class T> void f(Pair<T, Widget>, T); };
using Tag = Widget;
void good(Host& d, Pair<int, Widget> p, int x) { d.f(p, x); }
void alias(Host& d, Pair<int, Tag> p, int x) { d.f(p, x); }
void bad(Host& d, Pair<int, Widget> p, double x) { d.f(p, x); }
void conflict(Host& d, Pair<int, Tag> p, double x) { d.f(p, x); }
void wrong(Host& d, Pair<int, double> p, int x) { d.f(p, x); }`,
  });

  it('checks both the fixed type and repeated deduction at their own scopes', () => {
    expect(callTargets(result())).toEqual([
      ['alias', 'Method:main.cpp:Host.f#2'],
      ['good', 'Method:main.cpp:Host.f#2'],
    ]);
  });
});

describe('C++ overloads with fixed and deduced member template slots', () => {
  const result = useFixture('cpp-fixed-member-overloads', {
    'main.cpp': `struct Widget {};
template<class, class> struct Pair {};
struct Host {
  template<class T> void g(Pair<T, Widget>, T);
  void g(Pair<int, Widget>, float);
};
void exact(Host& d, Pair<int, Widget> p, int x) { d.g(p, x); }
void fallback(Host& d, Pair<int, Widget> p, double x) { d.g(p, x); }
void wrong(Host& d, Pair<int, double> p, int x) { d.g(p, x); }`,
  });

  it('ranks the deduced match and retains a converting overload after a conflict', () => {
    const method = 'Method:main.cpp:Host.g#2~';
    expect(callTargets(result())).toEqual([
      ['exact', method + 'Pair<T, Widget>,T~c:16619u1'],
      [
        'fallback',
        method + 'Pair<int, Widget>,float~shape:Pair:none:value:0|double:none:value:0:float',
      ],
    ]);
  });
});

describe('C++ raw strings in qualified factory arguments', () => {
  const result = useFixture('cpp-qualified-raw-literal', {
    'main.cpp': `struct Widget { void run(); };
namespace api { template<int N> Widget make(); }
void quoted() { api::make<sizeof(R"(a"//b)")>().run(); }
void block() { api::make<sizeof(R"end(a"/*b)end")>().run(); }
void angles() { api::make<sizeof(R"end(::>"// <)end")>().run(); }
void bad() { api::make<sizeof(R"(a"//b)"), 1>().run(); }`,
  });

  it('counts arguments outside literals when selecting both the call and its result', () => {
    const run = 'Method:main.cpp:Widget.run#0';
    expect(callTargets(result())).toEqual([
      ['angles', factory],
      ['angles', run],
      ['block', factory],
      ['block', run],
      ['quoted', factory],
      ['quoted', run],
    ]);
  });
});

describe('C++ indexing ordinary factory results without aliases', () => {
  const result = useFixture('cpp-factory-multiple-pointer-results', {
    'main.cpp': `struct Item { void run(); };
namespace api { Item **one(int), **two(double,double); }
void first() { api::one(1)[0]->run(); }
void second() { api::two(1., 2.)[0]->run(); }
void badArity() { api::two(1); }
void badArrow() { api::one(1)->run(); }
void badDot() { api::one(1)[0].run(); }`,
  });

  it('uses both declarators and consumes one pointer per operation', () => {
    const one = 'Function:main.cpp:one#1';
    const run = 'Method:main.cpp:Item.run#0';
    expect(callTargets(result())).toEqual([
      ['badArrow', one],
      ['badDot', one],
      ['first', one],
      ['first', run],
      ['second', 'Function:main.cpp:two#2'],
      ['second', run],
    ]);
  });
});

describe('C++ indexing a double pointer factory result', () => {
  const result = useFixture('cpp-factory-double-pointer', {
    'main.cpp': `struct Widget { void save(); void read() const; };
namespace api {
template<class T> T** make();
template<class T> const T** get() { return {}; }
}
void chained() { api::make<Widget>()[0]->save(); }
void stored() { auto p = api::make<Widget>(); p[0]->save(); }
void readonly() { api::get<Widget>()[0]->read(); }
void bad() { api::make<Widget>()[0].save(); }
void badDirect() { api::make<Widget>()->save(); }
void badConst() { api::get<Widget>()[0]->save(); }
void badIndex() { api::make<Widget>()[1.5]->save(); }`,
  });

  it('consumes one pointer per built-in operator and keeps the object qualifiers', () => {
    const get = 'Function:main.cpp:get#0';
    const save = 'Method:main.cpp:Widget.save#0';
    expect(callTargets(result())).toEqual([
      ['bad', factory],
      ['badConst', get],
      ['badDirect', factory],
      ['badIndex', factory],
      ['chained', factory],
      ['chained', save],
      ['readonly', get],
      ['readonly', 'Method:main.cpp:Widget.read#0'],
      ['stored', factory],
      ['stored', save],
    ]);
  });
});

describe('C++ alias lookup with partially explicit template arguments', () => {
  const result = useFixture('cpp-partial-explicit-deduction', {
    'main.cpp': `template<class, class> struct Pair {};
template<class> struct Box {};
namespace api {
template<class T, class U> void f(T, Pair<U, U>);
template<class T, class U> void g(T, Pair<T, U>, U);
template<class T> void h(Pair<T, Box<T>>);
}
using Age = int;
void good(Pair<int, int> p) { api::f<int>(1, p); }
void temp() { api::f<int>(1, Pair<int, int>{}); }
void convert(Pair<int, int> p, double d) { api::g<int, int>(1, p, d); }
void nested(Pair<int, Box<Age>> p) { api::h(p); }
void bad(Pair<int, double> p) { api::f<int>(1, p); }
void badTemp() { api::f<int>(1, Pair<int, double>{}); }
void badLast(Pair<int, int> p, double d) { api::g<int>(1, p, d); }
void badNested(Pair<int, Box<double>> p) { api::h(p); }`,
  });

  it('permits conversions only for the parameters already supplied', () => {
    expect(callTargets(result())).toEqual([
      ['convert', 'Function:main.cpp:g#3'],
      ['good', 'Function:main.cpp:f#2'],
      ['nested', 'Function:main.cpp:h#1'],
      ['temp', 'Function:main.cpp:f#2'],
    ]);
  });
});

describe('C++ references to cv-qualified factory pointers', () => {
  const result = useFixture('cpp-factory-qualified-pointer', {
    'main.cpp': `struct Widget { void run() &; void read() const; };
namespace api {
struct Widget { void run(); void read(); };
template<class T, class U = T* const&> U make();
template<class T, class U = const T* const&> U view();
template<class T, class U = T* volatile&> U load();
template<class T, class U = T* const* const&> U links();
}
void direct() { api::make<Widget>()->run(); }
void stored() { auto p = api::make<Widget>(); p->run(); }
void indexed() { api::make<Widget>()[0].run(); }
void qualified() { api::view<Widget>()->read(); }
void vol() { api::load<Widget>()->run(); }
void indirect() { api::links<Widget>()[0]->run(); }
void badDot() { api::make<Widget>().run(); }
void badConst() { api::view<Widget>()->run(); }
void badIndex() { api::links<Widget>()[0].run(); }
void badDepth() { api::links<Widget>()->run(); }`,
  });

  it('keeps pointer qualifiers separate from the pointee through each access', () => {
    const run = 'Method:main.cpp:Widget.run#0';
    const view = 'Function:main.cpp:view#0';
    const links = 'Function:main.cpp:links#0';
    expect(callTargets(result())).toEqual([
      ['badConst', view],
      ['badDepth', links],
      ['badDot', factory],
      ['badIndex', links],
      ['direct', factory],
      ['direct', run],
      ['indexed', factory],
      ['indexed', run],
      ['indirect', links],
      ['indirect', run],
      ['qualified', view],
      ['qualified', 'Method:main.cpp:Widget.read#0'],
      ['stored', factory],
      ['stored', run],
      ['vol', 'Function:main.cpp:load#0'],
      ['vol', run],
    ]);
  });
});

describe('C++ alias lookup with factory result declarators', () => {
  const result = useFixture('cpp-factory-result-declarators', {
    'main.cpp': `struct Widget { void save(); void read() const; };
using Alias = Widget;
namespace api {
template<class T> T* make();
template<class T> const T* get();
template<class T> T& value();
template<class T> const T constant();
}
void at() { api::make<Widget>()[0].save(); }
void arrow() { api::make<Alias>()->save(); }
void indexed(int i) { api::make<Alias>()[i].save(); }
void indexedConst() { api::get<Widget>()[0].read(); }
void stored() { auto p = api::make<Widget>(); p[0].save(); }
void readable() { api::get<Widget>()->read(); }
void ref() { api::value<Widget>().save(); }
void badIndex() { api::make<Widget>()[1.5].save(); }
void badElement() { api::get<Widget>()[0].save(); }
void badDot() { api::make<Widget>().save(); }
void badConst() { api::get<Widget>()->save(); }
void badTop() { api::constant<Widget>().save(); }`,
  });

  it('keeps pointers and cv when substituting a qualified factory return type', () => {
    const save = 'Method:main.cpp:Widget.save#0';
    const get = 'Function:main.cpp:get#0';
    expect(callTargets(result())).toEqual([
      ['arrow', factory],
      ['arrow', save],
      ['at', factory],
      ['at', save],
      ['badConst', get],
      ['badDot', factory],
      ['badElement', get],
      ['badIndex', factory],
      ['badTop', 'Function:main.cpp:constant#0'],
      ['indexed', factory],
      ['indexed', save],
      ['indexedConst', get],
      ['indexedConst', 'Method:main.cpp:Widget.read#0'],
      ['readable', get],
      ['readable', 'Method:main.cpp:Widget.read#0'],
      ['ref', 'Function:main.cpp:value#0'],
      ['ref', save],
      ['stored', factory],
      ['stored', save],
    ]);
  });
});

describe('C++ alias lookup with pointer factories and no aliases', () => {
  const result = useFixture('cpp-pointer-factories-no-aliases', {
    'main.cpp': `struct Widget { void save(); };
namespace api {
template<class T> T* make();
template<class T> T* from(T);
template<class T, class U = T*> U defaulted();
}
void at() { api::make<Widget>()[0].save(); }
void deduced(Widget w) { api::from(w)[0].save(); }
void byDefault() { api::defaulted<Widget>()[0].save(); }
void bad() { api::make<Widget>().save(); }`,
  });

  it('retains a pointer and its pointee scope without an alias declaration', () => {
    const save = 'Method:main.cpp:Widget.save#0';
    expect(callTargets(result())).toEqual([
      ['at', factory],
      ['at', save],
      ['bad', factory],
      ['byDefault', 'Function:main.cpp:defaulted#0'],
      ['byDefault', save],
      ['deduced', 'Function:main.cpp:from#1'],
      ['deduced', save],
    ]);
  });
});

describe('C++ alias lookup with stored factory results', () => {
  const result = useFixture('cpp-factory-indexed-object', {
    'main.cpp': `struct Widget { void act(); void act() const; };
using Alias = Widget;
using Ptr = Widget*;
namespace api {
template<class T> T make();
template<class T> const T* read();
template<class T> const T copy();
}
void copied() { auto x = api::copy<Widget>(); x.act(); }
void temporary() { api::copy<Widget>().act(); }
void stored() { auto p = api::read<Widget>(); p[0].act(); }
void alias() { auto p = api::read<Alias>(); p[0].act(); }
void indirect() { api::make<Ptr>()[0].act(); }
void bad() { auto p = api::read<Alias>(); p[1.5].act(); }`,
  });

  it('drops top-level cv on auto copies and retains it on indexed pointees', () => {
    const act = 'Method:main.cpp:Widget.act#0';
    const read = 'Function:main.cpp:read#0';
    const copy = 'Function:main.cpp:copy#0';
    expect(callTargets(result())).toEqual([
      ['alias', read],
      ['alias', act + '$const'],
      ['bad', read],
      ['copied', copy],
      ['copied', act],
      ['indirect', factory],
      ['indirect', act],
      ['stored', read],
      ['stored', act + '$const'],
      ['temporary', copy],
      ['temporary', act + '$const'],
    ]);
  });
});

describe('C++ alias lookup with enclosing specializations', () => {
  const result = useFixture('cpp-enclosing-plain-overloads', {
    'main.cpp': `template<class T> struct Outer { struct Plain {}; };
struct First { void save(); };
struct Second { void save(); };
namespace api {
First make(Outer<int>::Plain);
Second make(Outer<double>::Plain);
First only(Outer<int>::Plain);
}
void first(Outer<int>::Plain a) { api::make(a).save(); }
void second(Outer<double>::Plain b) { api::make(b).save(); }
void temp() { api::make(Outer<int>::Plain{}).save(); }
void single(Outer<int>::Plain a) { api::only(a).save(); }
void mismatch(Outer<double>::Plain b) { api::only(b).save(); }
void bad(Outer<float>::Plain c) { api::make(c).save(); }`,
  });

  it('distinguishes nested non-template types by their enclosing specialization', () => {
    const prefix = 'Function:main.cpp:make#1~Plain~shape:Outer::Plain:none:value:0:';
    const first = prefix + encodeURIComponent('Outer<int>::Plain');
    const second = prefix + encodeURIComponent('Outer<double>::Plain');
    expect(callTargets(result())).toEqual([
      ['first', first],
      ['first', 'Method:main.cpp:First.save#0'],
      ['second', second],
      ['second', 'Method:main.cpp:Second.save#0'],
      ['single', 'Function:main.cpp:only#1'],
      ['single', 'Method:main.cpp:First.save#0'],
      ['temp', first],
      ['temp', 'Method:main.cpp:First.save#0'],
    ]);
  });
});

describe('C++ alias lookup with prototype template defaults', () => {
  const result = useFixture('cpp-prototype-template-defaults', {
    'api.h': `struct Dog { void run(); };
namespace api {
template<class T = int> Dog make();
template<class T = Dog> T get();
template<class T> T required();
}`,
    'api.cpp': `#include "api.h"
namespace api {
template<class U> Dog make() { return {}; }
template<class U> U get() { return {}; }
template<class U> U required() { return {}; }
template Dog make<int>();
template Dog get<Dog>();
}`,
    'main.cpp': `#include "api.h"
void call() { api::make().run(); }
void explicitCall() { api::make<int>().run(); }
void result() { api::get().run(); }
void bad() { api::required().run(); }`,
  });

  it('takes the default from the header and links the call to the definition', () => {
    const run = 'Method:api.h:Dog.run#0';
    expect(callTargets(result())).toEqual([
      ['call', 'Function:api.cpp:make#0'],
      ['call', run],
      ['explicitCall', 'Function:api.cpp:make#0'],
      ['explicitCall', run],
      ['result', 'Function:api.cpp:get#0'],
      ['result', run],
    ]);
  });
});

describe('C++ alias lookup before a template default', () => {
  const result = useFixture('cpp-late-template-default', {
    'main.cpp': `struct Dog { void run(); };
namespace api { template<class T> Dog make() { return {}; } }
void early() { api::make().run(); }
namespace api { template<class T = int> Dog make(); }
void late() { api::make().run(); }`,
  });

  it('only uses defaults declared before the call', () => {
    expect(callTargets(result())).toEqual([
      ['late', factory],
      ['late', 'Method:main.cpp:Dog.run#0'],
    ]);
  });
});

describe('C++ dependent pointer arguments in forwarding base aliases', () => {
  const result = useFixture('cpp-base-pointer-default', {
    'main.cpp': `struct Token {};
template<class T, class U> struct Pair { void take(U); };
template<class T, class U=T*> using Alias = Pair<T, U>;
template<class X> struct D : Alias<X> {};
template<class X> struct E : Alias<X, X*> {};
template<int X> struct Wrong : Alias<X> {};
void implicitArg(D<Token>& d, Token* t) { d.take(t); }
void explicitArg(E<Token>& d, Token* t) { d.take(t); }
void bad(D<Token>& d, Token t) { d.take(t); }`,
  });

  it('substitutes the preceding type under a pointer without accepting a value parameter', () => {
    expect(
      getRelationships(result(), 'EXTENDS')
        .map(({ source, target }) => [source, target])
        .sort(),
    ).toEqual([
      ['D', 'Pair'],
      ['E', 'Pair'],
    ]);
    expect(callTargets(result())).toEqual([
      ['explicitArg', 'Method:main.cpp:Pair.take#1'],
      ['implicitArg', 'Method:main.cpp:Pair.take#1'],
    ]);
  });
});

describe('C++ pointer arguments supplied to a value factory', () => {
  const result = useFixture('cpp-plain-result-pointer', {
    'main.cpp': `struct Widget { void save(); };
namespace api { template<class T> T make(); }
void at() { api::make<Widget*>()[0].save(); }
void arrow() { api::make<Widget*>()->save(); }
void bad() { api::make<Widget>()->save(); }
void badDot() { api::make<Widget*>().save(); }`,
  });

  it('accepts subscripting and arrow only on the pointer instantiation', () => {
    const save = 'Method:main.cpp:Widget.save#0';
    expect(callTargets(result())).toEqual([
      ['arrow', factory],
      ['arrow', save],
      ['at', factory],
      ['at', save],
      ['bad', factory],
      ['badDot', factory],
    ]);
  });
});

describe('C++ template defaults across prototypes', () => {
  const result = useFixture('cpp-merged-template-defaults', {
    'main.cpp': `struct Dog { void run(); };
namespace api { template<class A, class B=A> B make(); }
void premature() { api::make().run(); }
namespace api {
template<class C=Dog, class D> D make();
template<class T, class U> U make() { return {}; }
}
void both() { api::make().run(); }
void one() { api::make<Dog>().run(); }
void two() { api::make<int, Dog>().run(); }`,
  });

  it('collects the visible defaults by position before instantiating a renamed definition', () => {
    const run = 'Method:main.cpp:Dog.run#0';
    const body = factory + '~c:127fa7y';
    expect(callTargets(result())).toEqual([
      ['both', body],
      ['both', run],
      ['one', body],
      ['one', run],
      ['two', body],
      ['two', run],
    ]);
  });
});

describe('C++ value defaults on a template prototype', () => {
  const result = useFixture('cpp-prototype-value-default', {
    'main.cpp': `struct Dog { void run(); };
namespace api {
template<int N=1> Dog make();
template<int N> Dog make() { return {}; }
}
void call() { api::make().run(); }
void complete() { api::make<2>().run(); }
void bad() { api::make<int>().run(); }`,
  });

  it('keeps the value parameter kind and links both calls to the body', () => {
    const run = 'Method:main.cpp:Dog.run#0';
    const body = factory + '~c:gts41d';
    expect(callTargets(result())).toEqual([
      ['call', body],
      ['call', run],
      ['complete', body],
      ['complete', run],
    ]);
  });
});

describe('C++ argument kinds in forwarding base aliases', () => {
  const result = useFixture('cpp-forwarded-base-kinds', {
    'main.cpp': `template<class T> struct Base { void read(); };
template<class T=int> using Handle = Base<T>;
template<class T> using Required = Base<T>;
template<int N> struct Sequence { void read(); };
template<int N> using Index = Sequence<N>;
template<class T, int N> struct Group { void read(); };
template<class T, int N=3> using Batch = Group<T, N>;
struct Kind {};
constexpr int answer = 12;
struct Named : Handle<Kind> {};
struct Value : Index<answer> {};
template<class U> struct Typed : Handle<U> {};
template<int M> struct Valued : Index<M> {};
template<class U> struct Mixed : Batch<U, 2> {};
template<class U> struct Defaulted : Batch<U> {};
template<class U> struct WrongKind : Batch<int, U> {};
struct Bare : Handle {};
struct Empty : Required<> {};
struct Extra : Handle<int, int> {};
struct Number : Handle<12> {};
struct Variable : Handle<answer> {};
struct Unknown : Handle<Missing> {};
struct Type : Index<Kind> {};
struct Builtin : Index<int> {};
void named(Named& d) { d.read(); }
void value(Value& d) { d.read(); }
void typed(Typed<int>& d) { d.read(); }
void valued(Valued<12>& d) { d.read(); }
void mixed(Mixed<Kind>& d) { d.read(); }
void defaulted(Defaulted<Kind>& d) { d.read(); }
void number(Number& d) { d.read(); }
void builtin(Builtin& d) { d.read(); }`,
  });

  it('rejects unproven arguments while preserving type and value parameters', () => {
    expect(
      getRelationships(result(), 'EXTENDS')
        .map(({ source, target }) => [source, target])
        .sort(),
    ).toEqual([
      ['Defaulted', 'Group'],
      ['Mixed', 'Group'],
      ['Named', 'Base'],
      ['Typed', 'Base'],
      ['Value', 'Sequence'],
      ['Valued', 'Sequence'],
    ]);
    expect(callTargets(result())).toEqual([
      ['defaulted', 'Method:main.cpp:Group.read#0'],
      ['mixed', 'Method:main.cpp:Group.read#0'],
      ['named', baseRead],
      ['typed', baseRead],
      ['value', 'Method:main.cpp:Sequence.read#0'],
      ['valued', 'Method:main.cpp:Sequence.read#0'],
    ]);
  });
});

describe('C++ dependent defaults in forwarded base aliases', () => {
  const result = useFixture('cpp-forwarded-base-defaults', {
    'main.cpp': `struct Token {};
template<class T, class U> struct Pair { void take(U); };
template<class T, class U=T> using A = Pair<T, U>;
template<class T, class U, class V> struct Triple { void last(V); };
template<class T, class U=T, class V=U> using B = Triple<T, U, V>;
template<class X> struct Derived : A<X> {};
template<class X> struct Chain : B<X> {};
template<class X> struct Override : B<X, int> {};
template<int N> struct WrongKind : A<N> {};
void first(Derived<Token>& d, Token t) { d.take(t); }
void chained(Chain<Token>& d, Token t) { d.last(t); }
void explicitSlot(Override<Token>& d) { d.last(1); }
void wrong(Derived<Token>& d, Override<Token>& e, Token t) { d.take(1); e.last(t); }`,
  });

  it('uses the preceding argument, including an explicit override, for each default', () => {
    expect(
      getRelationships(result(), 'EXTENDS')
        .map(({ source, target }) => [source, target])
        .sort(),
    ).toEqual([
      ['Chain', 'Triple'],
      ['Derived', 'Pair'],
      ['Override', 'Triple'],
    ]);
    expect(callTargets(result())).toEqual([
      ['chained', 'Method:main.cpp:Triple.last#1'],
      ['explicitSlot', 'Method:main.cpp:Triple.last#1'],
      ['first', 'Method:main.cpp:Pair.take#1'],
    ]);
  });
});

describe('C++ base aliases with visible specializations', () => {
  const result = useFixture('cpp-specialized-base-aliases', {
    'base.h': `template<class T> struct Base { void read(); };
using Special = Base<int>;
using Ordinary = Base<double>;
template<class T> using Via = Base<T>;`,
    'main.cpp': `#include "base.h"
template<> struct Base<int> { void read(); void only(); };
template<class T> struct Base<T*> { void read(); };
struct A : Special {};
struct B : Ordinary {};
struct C : Via<int> {};
struct D : Via<double*> {};
struct E : Special { using Special::only; };
void specialized() { A a; a.read(); }
void inherited() { A a; a.only(); }
void ordinary() { B b; b.read(); }
void forwarded() { C c; c.read(); }
void partial() { D d; d.read(); }
void qualified() { A a; a.Special::only(); }
void introduced() { E e; e.only(); }
void pointer() { D d; d.Base<double*>::read(); }`,
  });
  it('uses the selected specialization for both inheritance and calls', () => {
    expect(
      getRelationships(result(), 'EXTENDS')
        .map(({ source, rel }) => [source, rel.targetId])
        .sort(),
    ).toEqual([
      ['A', 'Struct:main.cpp:Base~int'],
      ['B', 'Struct:base.h:Base'],
      ['C', 'Struct:main.cpp:Base~int'],
      ['D', 'Struct:main.cpp:Base~T*'],
      ['E', 'Struct:main.cpp:Base~int'],
    ]);
    expect(callTargets(result())).toEqual([
      ['forwarded', 'Method:main.cpp:Base<int>.read#0'],
      ['inherited', 'Method:main.cpp:Base<int>.only#0'],
      ['introduced', 'Method:main.cpp:Base<int>.only#0'],
      ['ordinary', 'Method:base.h:Base.read#0'],
      ['partial', 'Method:main.cpp:Base<T*>.read#0'],
      ['pointer', 'Method:main.cpp:Base<T*>.read#0'],
      ['qualified', 'Method:main.cpp:Base<int>.only#0'],
      ['specialized', 'Method:main.cpp:Base<int>.read#0'],
    ]);
  });
});

describe('C++ inherited methods of an aliased partial specialization', () => {
  const result = useFixture('cpp-alias-partial-arguments', {
    'main.cpp': `struct Token {};
template<class T> struct Base {};
template<class U> struct Base<U*> {
  void take(U);
  void ptr(U*);
};
template<class V> using Wrapped = Base<V*>;
using Parent = Wrapped<Token>;
struct Child : Parent {
  void inside(Token t, Token* p) { Parent::take(t); Parent::ptr(p); }
  void badInside(Token* p, Token** pp) { Parent::take(p); Parent::ptr(pp); }
};
void ordinary(Child& d, Token t, Token* p) { d.take(t); d.ptr(p); }
void qualified(Child& d, Token t, Token* p) { d.Parent::take(t); d.Base<Token*>::ptr(p); }
void invalid(Child& d, Token* p, Token** pp) { d.take(p); d.ptr(pp); }
void wrong(Child& d, Token* p, Token** pp) { d.Parent::take(p); d.Base<Token*>::ptr(pp); }`,
  });

  it('binds U to Token and keeps Token* as the identity of the base', () => {
    expect(getRelationships(result(), 'EXTENDS').map(({ rel }) => rel.targetId)).toEqual([
      'Struct:main.cpp:Base~U*',
    ]);
    const ptr = 'Method:main.cpp:Base<U*>.ptr#1';
    const take = 'Method:main.cpp:Base<U*>.take#1';
    expect(callTargets(result())).toEqual([
      ['inside', ptr],
      ['inside', take],
      ['ordinary', ptr],
      ['ordinary', take],
      ['qualified', ptr],
      ['qualified', take],
    ]);
  });
});

describe('C++ unproven alias bases', () => {
  const result = useFixture('cpp-unproven-alias-bases', {
    'main.cpp': `template<class T> struct Base { void read() {} };
template<> struct Base<int> { void read() {} };
using Special = Base<int>;
using Ordinary = Base<double>;
struct Thing { void read() {} };
using Pointer = Thing*;
using Cycle = Cycle;
struct A : Special {};
struct B : Pointer {};
struct C : Cycle {};
struct D : Ordinary {};
template<class T> using Wrapped = Base<T*>;
using WrappedNumber = Wrapped<double>;
struct E : WrappedNumber {};
void specialized(A& a) { a.read(); }
void wrong(A& a) { a.Base<double>::read(); }
void invalid(B& b) { b.read(); }
void cyclic(C& c) { c.read(); }
void wrapped(E& e) { e.read(); }
void exact(E& e) { e.Base<double*>::read(); }
void mismatched(E& e) { e.Base<double>::read(); }
void ordinary(D& d) { d.read(); }`,
  });

  it('uses the primary only for an application that matches it', () => {
    expect(callTargets(result())).toEqual([
      ['exact', baseRead],
      ['ordinary', baseRead],
      ['specialized', 'Method:main.cpp:Base<int>.read#0'],
      ['wrapped', baseRead],
    ]);
    expect(
      getRelationships(result(), 'EXTENDS')
        .map(({ source, rel }) => [source, rel.targetId])
        .sort(),
    ).toEqual([
      ['A', 'Struct:main.cpp:Base~int'],
      ['D', 'Struct:main.cpp:Base'],
      ['E', 'Struct:main.cpp:Base'],
    ]);
  });
});

describe('C++ omitted dependent parameters on an aliased base', () => {
  const result = useFixture('cpp-aliased-base-defaults', {
    'main.cpp': `struct Wrong {};
template<class T> struct B {
  void f(int, T = {});
  void both(int, T, T = {});
};
using A = B<int>;
struct D : A {};
void omitted(D& d) { d.f(1); }
void qualified(D& d) { d.A::f(1); }
void supplied(D& d) { d.f(1, 2); }
void some(D& d) { d.both(1, 2); }
void missing(D& d) { d.both(1); }
void wrong(D& d) { d.f(1, Wrong{}); }
void wrongFirst(D& d) { d.f(Wrong{}); }`,
  });
  it('checks supplied arguments and allows the remaining parameters to use defaults', () => {
    const f = 'Method:main.cpp:B.f#2';
    expect(callTargets(result())).toEqual([
      ['omitted', f],
      ['qualified', f],
      ['some', 'Method:main.cpp:B.both#3'],
      ['supplied', f],
    ]);
  });
});

describe('C++ inherited overloads with dependent defaults', () => {
  const result = useFixture('cpp-aliased-overload-defaults', {
    'main.cpp': `template<class> struct Token {};
template<class T> struct Base {
  void f(int, T = {});
  void f(double);
  void g(int, Token<T> = {});
  void g(double);
  void h(int);
  void h(int, T = {});
};
using Ints = Base<int>;
struct Derived : Ints {};
void one(Derived& d) { d.f(1); }
void exact(Derived& d) { d.f(1.5); }
void nested(Derived& d) { d.g(1); }
void ambiguous(Derived& d) { d.h(1); }
void bad(Derived& d, Token<double> t) { d.g(1, t); }`,
  });
  it('ranks the supplied conversions without breaking ties on the number of defaults', () => {
    expect(callTargets(result())).toEqual([
      ['exact', 'Method:main.cpp:Base.f#1'],
      ['nested', 'Method:main.cpp:Base.g#2'],
      ['one', 'Method:main.cpp:Base.f#2'],
    ]);
  });
});

describe('C++ inherited overloads with dependent parameters', () => {
  const result = useFixture('cpp-aliased-dependent-overloads', {
    'main.cpp': `struct Token {};
template<class T> struct Box {};
template<class T> struct Base {
  void pick(T) {}
  void pick(double) {}
  void accept(T) {}
  void update(T&) {}
  void ready(int) {}
  void ready(T, T) {}
};
using Numbers = Base<int>;
using Tokens = Base<Token>;
using Wrapped = Base<Box<Token>>;
using Longs = Base<long>;
struct Child : Numbers {};
struct Derived : Child {};
struct Other : Tokens {};
struct Holder : Wrapped {};
struct Wide : Longs {};
void choose(Derived& d) { d.pick(1); }
void selectDouble(Derived& d) { d.pick(1.0); }
void explicitBase(Derived& d) { d.Numbers::pick(1); }
void boxed(Holder& d, Box<Token> b) { d.pick(b); }
void fallback(Holder& d) { d.pick(1.0); }
void different(Holder& d, Box<int> b) { d.pick(b); }
void ambiguous(Wide& d) { d.Longs::pick(1); }
void invalid(Other& d) { d.accept(1); }
void temporary(Child& d) { d.update(1); }
void ordinary(Child& d) { d.ready(1); }`,
  });
  it('ranks the inherited overloads with the fixed base argument and rejects invalid calls', () => {
    expect(callTargets(result())).toEqual([
      ['boxed', 'Method:main.cpp:Base.pick#1~T~c:132qlr3'],
      ['choose', 'Method:main.cpp:Base.pick#1~T~c:132qlr3'],
      ['explicitBase', 'Method:main.cpp:Base.pick#1~T~c:132qlr3'],
      ['fallback', 'Method:main.cpp:Base.pick#1~double~c:16619u1'],
      ['ordinary', 'Method:main.cpp:Base.ready#1'],
      ['selectDouble', 'Method:main.cpp:Base.pick#1~double~c:16619u1'],
    ]);
  });
});

describe('C++ implicit conversions to fixed base parameters', () => {
  const result = useFixture('cpp-aliased-fixed-conversions', {
    'main.cpp': `struct X { operator int() const; };
struct Explicit { explicit operator int() const; };
struct Deleted { operator int() const = delete; };
struct Input {};
struct Target { Target(Input); Target(int); explicit Target(Explicit); };
template<class T> struct Base { void take(T); };
using Numbers = Base<int>;
using Objects = Base<Target>;
struct D : Numbers {};
struct E : Objects {};
void temporary(D& d) { d.take(X{}); }
void known(D& d, X x) { d.take(x); }
void qualified(D& d, X x) { d.Numbers::take(x); }
void constructor(E& e, Input x) { e.take(x); }
void qualifiedCtor(E& e, Input x) { e.Objects::take(x); }
void number(E& e) { e.take(1); }
void explicitOperator(D& d, Explicit x) { d.take(x); }
void explicitCtor(E& e, Explicit x) { e.take(x); }
void deleted(D& d, Deleted x) { d.take(x); }
void missing(D& d, Input x) { d.take(x); }
void twoSteps(E& e, X x) { e.take(x); }`,
  });
  it('accepts one viable user-defined conversion in ordinary and qualified calls', () => {
    const take = 'Method:main.cpp:Base.take#1';
    expect(callTargets(result())).toEqual([
      ['constructor', take],
      ['known', take],
      ['number', take],
      ['qualified', take],
      ['qualifiedCtor', take],
      ['temporary', take],
    ]);
  });
});

describe('C++ dependent arguments nested in inherited parameters', () => {
  const result = useFixture('cpp-alias-dependent-arguments', {
    'main.cpp': `namespace q { struct T {}; }
struct Token {};
template<class> struct Box {};
template<class T> struct Base {
  void accept(Box<T>);
  void nested(Box<Box<T>>);
  void pointer(Box<T*>);
  void literal(Box<Token>);
  void qualified(Box<q::T>);
  void plain(int);
  void plain(Box<T>, Box<T>);
};
using Fixed = Base<int>;
struct Child : Fixed {};
struct Derived : Child {};
void invalid(Child& d, Box<double> b) { d.accept(b); }
void indirect(Derived& d, Box<Box<double>> b) { d.nested(b); }
void pointer(Derived& d, Box<double*> b) { d.pointer(b); }
void literal(Derived& d, Box<Token> b) { d.literal(b); }
void qualified(Derived& d, Box<q::T> b) { d.qualified(b); }
void direct(Derived& d) { d.plain(1); }`,
  });

  it('holds back only viable calls that require substitution', () => {
    expect(callTargets(result())).toEqual([
      ['direct', 'Method:main.cpp:Base.plain#1'],
      ['literal', 'Method:main.cpp:Base.literal#1'],
      ['qualified', 'Method:main.cpp:Base.qualified#1'],
    ]);
  });
});

describe('C++ inherited members of an aliased specialization', () => {
  const result = useFixture('cpp-alias-single-candidate', {
    'main.cpp': `template<class> struct Box {};
template<class T> struct B {
  void f(T);
  void boxed(Box<T>);
  void wrapped(Box<Box<T>>);
  void other(T);
  void other(T,T);
  void accept(const T&);
  void ptr(T*);
};
using A = B<int>;
struct D : A {};
struct Indirect : D {};
struct Cat {};
using Cats = B<Cat>;
struct Child : Cats {};
template<class U> using Handle = B<U>;
struct Via : Handle<int> {};
void direct() { D d; d.f(42); }
void indirect() { Indirect d; d.f(42); }
void multiple() { D d; d.other(42); }
void boxed() { D d; d.boxed(Box<int>{}); }
void wrapped() { D d; d.wrapped(Box<Box<int>>{}); }
void ref() { D d; d.accept(42); }
void ptr() { D d; int* p = nullptr; d.ptr(p); }
void typed() { Child d; d.f(Cat{}); }
void via() { Via d; d.f(42); }
template<class T, class Tag> struct Tagged { void send(T); };
using Alias = Tagged<int, Cat>;
struct Sender : Alias {};
void partial() { Sender d; d.send(42); }`,
  });

  it('checks the arguments of the unique viable method against its base specialization', () => {
    const f = 'Method:main.cpp:B.f#1';
    expect(callTargets(result())).toEqual([
      ['boxed', 'Method:main.cpp:B.boxed#1'],
      ['direct', f],
      ['indirect', f],
      ['multiple', 'Method:main.cpp:B.other#1'],
      ['partial', 'Method:main.cpp:Tagged.send#1'],
      ['ptr', 'Method:main.cpp:B.ptr#1'],
      ['ref', 'Method:main.cpp:B.accept#1'],
      ['typed', f],
      ['via', f],
      ['wrapped', 'Method:main.cpp:B.wrapped#1'],
    ]);
  });
});

describe('C++ repeated pointer and reference parameters in factories', () => {
  const result = useFixture('cpp-repeated-indirection', {
    'main.cpp': `struct Dog { void run(); };
struct Cat { void run(); };
namespace api {
template<class T = Dog> T join(const T&, const T&);
template<class T = Dog> T mix(T, const T&);
template<class T = Dog> T lvalue(T&, T&);
template<class T = Dog> T ptr(T*, T*);
template<class T = Dog> T nested(const T**, const T**);
template<class T = Dog> T readonly(const T*, const T*);
template<class T = Dog> T varied(const T&, T*);
}
void ref() { Cat cat; api::join(cat, cat).run(); }
void temp() { api::join(Cat{}, Cat{}).run(); }
void mixed() { Cat cat; auto x = api::mix(cat, cat); x.run(); }
void lvalue() { Cat cat; api::lvalue(cat, cat).run(); }
void pointer() { Cat* p = nullptr; api::ptr(p, p).run(); }
void pointer2() { const Cat** p = nullptr; api::nested(p, p).run(); }
void read() { const Cat* p = nullptr; api::readonly(p, p).run(); }
void both() { Cat cat; Cat* p = nullptr; api::varied(cat, p).run(); }`,
  });
  const invalid = useFixture('cpp-conflicting-indirection', {
    'main.cpp': `struct Dog { void run(); };
struct Cat { void run(); };
namespace api {
template<class T = Dog> T join(const T&, const T&);
template<class T = Dog> T ptr(T*, T*);
template<class T = Dog> T modify(T&, T&);
}
void conflict() { api::join(Cat{}, Dog{}).run(); }
void unknown() { Cat cat; api::join(cat, unindexed()).run(); }
void temporary() { api::modify(Cat{}, Cat{}).run(); }
void pointers(Cat* a, Dog* b) { api::ptr(a, b).run(); }`,
  });

  it('compares the deduced argument after unwrapping each occurrence', () => {
    const cat = 'Method:main.cpp:Cat.run#0';
    expect(callTargets(result())).toEqual([
      ['both', 'Function:main.cpp:varied#2'],
      ['both', cat],
      ['lvalue', 'Function:main.cpp:lvalue#2'],
      ['lvalue', cat],
      ['mixed', 'Function:main.cpp:mix#2'],
      ['mixed', cat],
      ['pointer', 'Function:main.cpp:ptr#2'],
      ['pointer', cat],
      ['pointer2', 'Function:main.cpp:nested#2'],
      ['pointer2', cat],
      ['read', 'Function:main.cpp:readonly#2'],
      ['read', cat],
      ['ref', 'Function:main.cpp:join#2'],
      ['ref', cat],
      ['temp', 'Function:main.cpp:join#2'],
      ['temp', cat],
    ]);
  });

  it('suppresses defaults for conflicting, unknown or unbindable arguments', () => {
    expect(callTargets(invalid()).filter(([, target]) => target.startsWith('Method:'))).toEqual([]);
  });
});

describe('C++ integer literal suffixes in factory parameters', () => {
  const result = useFixture('cpp-factory-integer-suffix', {
    'main.cpp': `struct Product { void run(); };
template<auto> struct Box {};
template<class T> struct Wrap {};
struct Actual { void run(); };
template<class, class> struct Pair {};
namespace api {
template<class u = Product> u make(Box<5u>);
template<class ull = Product> ull upper(Box<17ULL>);
template<class u = Product> u nested(Wrap<Box<5u>>);
template<class u = Product> u many(Box<1'024u>);
template<class u = Product> u hex(Box<0x2Au>);
template<class u = Product> u both(Pair<Box<5u>, u>);
}
void lower() { api::make(Box<5u>{}).run(); }
void upper() { Box<17ULL> v; auto x = api::upper(v); x.run(); }
void nested() { api::nested(Wrap<Box<5u>>{}).run(); }
void sep() { api::many(Box<1'024u>{}).run(); }
void hex() { api::hex(Box<0x2Au>{}).run(); }
void actual() { api::both(Pair<Box<5u>, Actual>{}).run(); }`,
  });

  it('distinguishes a literal suffix from a parameter in the same type', () => {
    const product = 'Method:main.cpp:Product.run#0';
    expect(callTargets(result())).toEqual([
      ['actual', 'Function:main.cpp:both#1'],
      ['actual', 'Method:main.cpp:Actual.run#0'],
      ['hex', 'Function:main.cpp:hex#1'],
      ['hex', product],
      ['lower', 'Function:main.cpp:make#1'],
      ['lower', product],
      ['nested', 'Function:main.cpp:nested#1'],
      ['nested', product],
      ['sep', 'Function:main.cpp:many#1'],
      ['sep', product],
      ['upper', 'Function:main.cpp:upper#1'],
      ['upper', product],
    ]);
  });
});

describe('C++ conversions in aliased base methods', () => {
  const result = useFixture('cpp-bound-parameter-conversions', {
    'main.cpp': `struct Shape {};
struct Circle : Shape {};
template<class T> struct B {
  void f(T);
  void byRef(const T&);
  void ref(T&);
  void ptr(T*);
  void both(T, T);
  void numeric(T, int);
};
using A = B<int>;
struct D : A {};
struct E : D {};
using R = B<double>;
struct F : R {};
using C = B<const int>;
struct G : C {};
using S = B<Shape>;
struct H : S {};
using P = B<int*>;
struct I : P {};
using BasePtr = B<Shape*>;
struct J : BasePtr {};
template<class T> struct Reference { void ref(T&); };
using Ref = Reference<const int&>;
struct K : Ref {};
void collapsed() { K k; k.ref(1.5); }
void converted() { J j; Circle* p = nullptr; j.f(p); }
void constant() { G g; g.ref(1.5); }
void qualified() { G g; int x; g.ptr(&x); }
void derived() { H h; h.byRef(Circle{}); }
void pointer() { H h; Circle* p = nullptr; h.ptr(p); }
void nullPointer() { I i; i.f(nullptr); }
void temporary() { D{}.f(1.5); }
void real() { D d; d.f(1.5); }
void promotion() { D d; d.f('a'); }
void widened() { F f; f.f(1); }
void indirect() { E d; d.byRef(1.5); }
void two() { D d; d.both(4, 1.5); }
void last() { D d; d.numeric(1.5, 1); }`,
  });

  it('checks standard conversions against a fixed class parameter', () => {
    const f = 'Method:main.cpp:B.f#1';
    expect(callTargets(result())).toEqual([
      ['collapsed', 'Method:main.cpp:Reference.ref#1'],
      ['constant', 'Method:main.cpp:B.ref#1'],
      ['converted', f],
      ['derived', 'Method:main.cpp:B.byRef#1'],
      ['indirect', 'Method:main.cpp:B.byRef#1'],
      ['last', 'Method:main.cpp:B.numeric#2'],
      ['nullPointer', f],
      ['pointer', 'Method:main.cpp:B.ptr#1'],
      ['promotion', f],
      ['qualified', 'Method:main.cpp:B.ptr#1'],
      ['real', f],
      ['temporary', f],
      ['two', 'Method:main.cpp:B.both#2'],
      ['widened', f],
    ]);
  });
});

describe('C++ class parameters in inherited member templates', () => {
  const result = useFixture('cpp-aliased-member-templates', {
    'main.cpp': `template<class> struct Box {};
template<class, class> struct Pair {};
template<class T, class V> struct Base {
  template<class U> void f(Box<T>, U);
  template<class U> void nested(Box<Box<T>>, U);
  template<class U> void mixed(Pair<T, U>, U);
  template<class U> void combined(T, Pair<T, V>, U);
};
using A = Base<int, long>;
struct D : A {};
void combined() { D d; d.combined(1.5, Pair<int, long>{}, 2); }
void direct() { D d; d.f(Box<int>{}, 1.5); }
void named() { D d; Box<int> v; d.f(v, 1); }
void deep() { D d; d.nested(Box<Box<int>>{}, 2); }
void mix() { D d; d.mixed(Pair<int, double>{}, 1.5); }`,
  });

  it('binds both the enclosing parameter and the method parameter', () => {
    expect(callTargets(result())).toEqual([
      ['combined', 'Method:main.cpp:Base.combined#3'],
      ['deep', 'Method:main.cpp:Base.nested#2'],
      ['direct', 'Method:main.cpp:Base.f#2'],
      ['mix', 'Method:main.cpp:Base.mixed#2'],
      ['named', 'Method:main.cpp:Base.f#2'],
    ]);
  });
});

describe('C++ factory aliases and receiver scope', () => {
  const result = useFixture('cpp-wrapped-receiver-scope', {
    'main.cpp': `namespace factory {
template<class T> struct B { void f(T); void read(); };
template<class T> struct Carrier : B<T> {};
template<class T> using Alias = Carrier<T>;
template<class T> Alias<T> make();
}
namespace client {
struct Cat {};
template<class T> struct Other { void read(); };
template<class T> using Alias = Other<T>;
void call() { auto v = factory::make<Cat>(); v.read(); }
void method() { auto v = factory::make<Cat>(); v.f(Cat{}); }
void qualified() { auto v = factory::make<Cat>(); v.B<Cat>::read(); }
void chain() { factory::make<Cat>().read(); }
}`,
  });

  it('looks up Alias in the factory and Cat at the call site', () => {
    const read = 'Method:main.cpp:factory.B.read#0';
    expect(callTargets(result())).toEqual([
      ['call', factory],
      ['call', read],
      ['chain', factory],
      ['chain', read],
      ['method', factory],
      ['method', 'Method:main.cpp:factory.B.f#1'],
      ['qualified', factory],
      ['qualified', read],
    ]);
  });
});

describe('C++ qualified template arguments in factory calls', () => {
  const result = useFixture('cpp-qualified-terminal-arguments', {
    'main.cpp': `struct Cat { void run(); };
struct Dog { void run(); };
template<class T> struct Outer {
   template<class U> struct Wrap {};
   struct Plain {};
};
namespace api {
template<class T = Dog> T make(Outer<int>::Wrap<T>);
}
void direct() { api::make(Outer<int>::Wrap<Cat>{}).run(); }
void named() { Outer<int>::Wrap<Cat> v; api::make(v).run(); }
void stored() { auto x = api::make(Outer<int>::Wrap<Cat>{}); x.run(); }`,
  });

  it('uses Wrap<Cat> inside Outer<int> for variables and temporaries', () => {
    const make = 'Function:main.cpp:make#1';
    const run = 'Method:main.cpp:Cat.run#0';
    expect(callTargets(result())).toEqual([
      ['direct', make],
      ['direct', run],
      ['named', make],
      ['named', run],
      ['stored', make],
      ['stored', run],
    ]);
  });
});

describe('C++ factory deductions with fixed template arguments', () => {
  const result = useFixture('cpp-factory-fixed-arguments', {
    'main.cpp': `struct Widget { void run(); };
template<class, class> struct Pair {};
template<class> struct Box {};
template<class, unsigned> struct Sized {};
namespace api {
template<class T> T make(Pair<T, int>);
template<class T> T other(Pair<unsigned, T>);
template<class T, class U> T both(Pair<T, U>);
template<class T, class U> T repeated(Pair<T, U>, U);
template<class T> T nested(Pair<T, Box<unsigned>>);
template<class T> T sized(Sized<T, 4>);
}
void direct(Pair<Widget, int> p) { api::make(p).run(); }
void stored(Pair<Widget, int> p) { auto w = api::make(p); w.run(); }
void reversed(Pair<unsigned int, Widget> p) { api::other(p).run(); }
void freeSlot(Pair<Widget, double> p) { api::both(p).run(); }
void consistent(Pair<Widget, int> p) { api::repeated(p, 1).run(); }
void converted(Pair<Widget, int> p) { api::repeated<Widget, int>(p, 1.5).run(); }
void conflict(Pair<Widget, int> p) { api::repeated(p, 1.5).run(); }
void inner(Pair<Widget, Box<unsigned int>> p) { api::nested(p).run(); }
void wrongInner(Pair<Widget, Box<double>> p) { api::nested(p).run(); }
void size(Sized<Widget, 0x4> p) { api::sized(p).run(); }
void wrongSize(Sized<Widget, 5> p) { api::sized(p).run(); }
void invalid(Pair<Widget, double> p) { api::make(p).run(); }
void invalidStored(Pair<Widget, double> p) { auto w = api::make(p); w.run(); }
void wrongFirst(Pair<int, Widget> p) { api::other(p).run(); }`,
  });
  it('checks the whole pattern before using the deduced element', () => {
    const run = 'Method:main.cpp:Widget.run#0';
    const make = 'Function:main.cpp:make#1';
    const repeated = 'Function:main.cpp:repeated#2';
    expect(callTargets(result())).toEqual([
      ['consistent', repeated],
      ['consistent', run],
      ['converted', repeated],
      ['converted', run],
      ['direct', make],
      ['direct', run],
      ['freeSlot', 'Function:main.cpp:both#1'],
      ['freeSlot', run],
      ['inner', 'Function:main.cpp:nested#1'],
      ['inner', run],
      ['reversed', 'Function:main.cpp:other#1'],
      ['reversed', run],
      ['size', 'Function:main.cpp:sized#1'],
      ['size', run],
      ['stored', make],
      ['stored', run],
    ]);
  });
});

describe('C++ alias lookup in fixed template arguments', () => {
  const result = useFixture('cpp-fixed-argument-aliases', {
    'main.cpp': `struct Widget { void run(); };
template<class, class> struct Pair {};
using I = int;
namespace api {
using Tag = int;
template<class T> T make(Pair<T, Tag>);
}
using Tag = double;
void underlying(Pair<Widget, int> p) { api::make(p).run(); }
void qualified(Pair<Widget, api::Tag> p) { api::make(p).run(); }
void local(Pair<Widget, I> p) { using I = double; api::make(p).run(); }
void hidden(Pair<Widget, Tag> p) { api::make(p).run(); }
void shadow() { using I = double; Pair<Widget, I> p; { using I = int; api::make(p).run(); } }`,
  });
  it('compares the declared parameter with the type at the variable declaration', () => {
    const run = 'Method:main.cpp:Widget.run#0';
    const make = 'Function:main.cpp:make#1';
    expect(callTargets(result())).toEqual([
      ['local', make],
      ['local', run],
      ['qualified', make],
      ['qualified', run],
      ['underlying', make],
      ['underlying', run],
    ]);
  });
});

describe('C++ fixed arguments on inherited method parameters', () => {
  const result = useFixture('cpp-fixed-argument-base-alias', {
    'main.cpp': `struct Widget {};
template<class, class> struct Pair {};
using I = int;
template<class T> struct Base {
  void f(Pair<T, int>);
  void g(Pair<T, I>);
  template<class U> void independent(Pair<U, int>);
};
using B = Base<Widget>;
struct D : B {};
void plain(D& d, Pair<Widget, I> p) { d.f(p); }
void qualified(D& d, Pair<Widget, int> p) { d.B::g(p); }
void generic(D& d, Pair<double, int> p) { d.independent(p); }
void badGeneric(D& d, Pair<double, double> p) { d.independent(p); }
void wrong(D& d, Pair<Widget, double> p) { d.g(p); }`,
  });
  it('accepts equivalent aliases in either position and rejects different fixed arguments', () => {
    expect(callTargets(result())).toEqual([
      ['generic', 'Method:main.cpp:Base.independent#1'],
      ['plain', 'Method:main.cpp:Base.f#1'],
      ['qualified', 'Method:main.cpp:Base.g#1'],
    ]);
  });
});

describe('C++ equivalent enclosing template arguments', () => {
  const result = useFixture('cpp-factory-equivalent-enclosing-types', {
    'main.cpp': `struct Cat { void run(); };
template<class> struct Outer { template<class> struct Wrap {}; };
namespace api {
template<class T> T make(Outer<unsigned int>::Wrap<T>);
template<class T> T inverse(Outer<unsigned>::Wrap<T>);
}
void forward(Outer<unsigned>::Wrap<Cat> x) { api::make(x).run(); }
void reverse(Outer<unsigned int>::Wrap<Cat> x) { api::inverse(x).run(); }
void stored() { auto c = api::make(Outer<unsigned>::Wrap<Cat>{}); c.run(); }
void wrong(Outer<int>::Wrap<Cat> x) { api::make(x).run(); }`,
  });
  it('matches unsigned int with unsigned while keeping int distinct', () => {
    const make = 'Function:main.cpp:make#1';
    const run = 'Method:main.cpp:Cat.run#0';
    expect(callTargets(result())).toEqual([
      ['forward', make],
      ['forward', run],
      ['reverse', 'Function:main.cpp:inverse#1'],
      ['reverse', run],
      ['stored', make],
      ['stored', run],
    ]);
  });
});

describe('C++ incompatible template bindings', () => {
  const result = useFixture('cpp-bound-parameter-conflicts', {
    'main.cpp': `struct Cat { void run(); };
struct Dog { void run(); };
template<class T> struct Outer { template<class> struct Wrap {}; };
template<class> struct Box {};
template<class, class> struct Pair {};
namespace api {
template<class T = Dog> T make(Outer<int>::Wrap<T>);
}
template<class T> struct Base {
  void f(T&);
  void ptr(T*);
  template<class U> void boxed(Box<T>, U);
  void mixed(T, Box<T>);
  template<class U> void repeated(Pair<T, U>, U);
};
using Numbers = Base<int>;
struct D : Numbers {};
void incompatibleOwner() { api::make(Outer<double>::Wrap<Cat>{}).run(); }
void wrongRef() { D d; double y = 1.5; d.f(y); }
void wrongPtr() { D d; double* p = nullptr; d.ptr(p); }
void wrongTemplate() { D d; d.boxed(Box<double>{}, 1); }
void mixed() { D d; d.mixed(1.5, Box<double>{}); }
void conflict() { D d; d.repeated(Pair<int, double>{}, 1); }`,
  });

  it('rejects incompatible outer types, pointer types and reference bindings', () => {
    expect(callTargets(result()).filter(([, target]) => target.startsWith('Method:'))).toEqual([]);
  });
});

describe('C++ independent names in aliased overloads', () => {
  const result = useFixture('cpp-independent-template-names', {
    'main.cpp': `namespace q { template<class> struct T {}; }
struct Obj { template<class> int T(); };
extern Obj* p;
template<class> struct Box {};
template<auto> struct Lit {};
template<class T, class L, class u8> struct B {
  void take(Box<q::template T<int>>);
  void take(int);
  void other(Box<decltype(p->template T<int>())>);
  void other(int);
  void character(Lit<L'x'>);
  void character(int);
  void utf(Lit<u8'x'>);
  void utf(int);
};
using A = B<int, int, int>;
struct D : A {};
void qualified() { D d; d.take(1); }
void pointed() { D d; d.other(1); }
void wide() { D d; d.character(1); }
void eight() { D d; d.utf(1); }
template<class e3> struct Number { void pick(Lit<1.e3>); void pick(int); };
using Fixed = Number<int>;
struct Real : Fixed {};
void real() { Real d; d.pick(1); }`,
  });

  it('ignores the template disambiguator, character prefixes and floating exponents', () => {
    expect(callTargets(result())).toEqual([
      ['eight', 'Method:main.cpp:B.utf#1~int~c:fpx8fa'],
      ['pointed', 'Method:main.cpp:B.other#1~int~c:fpx8fa'],
      ['qualified', 'Method:main.cpp:B.take#1~int~c:fpx8fa'],
      ['real', 'Method:main.cpp:Number.pick#1~int~c:gklvy3'],
      ['wide', 'Method:main.cpp:B.character#1~int~c:fpx8fa'],
    ]);
  });
});

describe('C++ Unicode identifiers in base overloads', () => {
  const result = useFixture('cpp-unicode-base-arguments', {
    'main.cpp': `struct éT {};
struct Tβ {};
template<class> struct Box {};
template<class T> struct B {
  void first(Box<éT>);
  void first(int);
  void last(Box<Tβ>);
  void last(int);
};
using Concrete = B<int>;
struct D : Concrete {};
void prefix() { D d; d.first(1); }
void suffix() { D d; d.last(1); }`,
  });

  it('selects the integer overload when T is only part of another identifier', () => {
    expect(callTargets(result())).toEqual([
      ['prefix', 'Method:main.cpp:B.first#1~int~c:16619u1'],
      ['suffix', 'Method:main.cpp:B.last#1~int~c:16619u1'],
    ]);
  });
});

describe('C++ non-ASCII class template parameters in base aliases', () => {
  const result = useFixture('cpp-unicode-base-parameters', {
    'main.cpp': `struct Token {};
template<class> struct Box {};
template<class α> struct Greek {
  void pick(α);
  void pick(double);
  void nested(Box<α>);
  void nested(int);
};
template<class éT> struct Latin { void take(éT); };
using Ints = Greek<int>;
using Tokens = Latin<Token>;
struct Child : Ints {};
struct Other : Tokens {};
void ordinary(Child& d) { d.pick(1); }
void qualified(Child& d) { d.Ints::pick(1); }
void nested(Child& d, Box<int> x) { d.nested(x); }
void scalar(Child& d) { d.nested(1); }
void invalid(Child& d, Box<double> x) { d.nested(x); }
void valid(Other& d, Token x) { d.take(x); }
void different(Other& d) { d.take(1); }`,
  });
  it('uses the whole parameter name for substitution and overload ranking', () => {
    expect(callTargets(result())).toEqual([
      ['nested', 'Method:main.cpp:Greek.nested#1~Box<α>~c:1hkjq7f'],
      ['ordinary', 'Method:main.cpp:Greek.pick#1~α~c:1dfkwoj'],
      ['qualified', 'Method:main.cpp:Greek.pick#1~α~c:1dfkwoj'],
      ['scalar', 'Method:main.cpp:Greek.nested#1~int~c:fyhoci'],
      ['valid', 'Method:main.cpp:Latin.take#1'],
    ]);
  });
});

describe('C++ forwarding reference factory results', () => {
  const result = useFixture('cpp-forwarding-factory', {
    'main.cpp': `struct Widget { void run() const; };
namespace api { template<class T> T make(T&&); }
void chain() { Widget w; api::make(w).run(); }
void stored() { Widget w; auto x = api::make(w); x.run(); }
void pointer(Widget* p) { api::make(p)->run(); }
void temporary() { api::make(Widget{}).run(); }
void constant() { const Widget w{}; api::make(w).run(); }`,
  });
  it('preserves pointer access and distinguishes lvalues from temporaries', () => {
    expect(callTargets(result())).toEqual(
      ['chain', 'constant', 'pointer', 'stored', 'temporary'].flatMap((name) => [
        [name, 'Function:main.cpp:make#1'],
        [name, 'Method:main.cpp:Widget.run#0'],
      ]),
    );
  });
});

describe('C++ namespace factory result lookup', () => {
  const result = useFixture('cpp-alias-factories', {
    'api.h': `namespace lib {
struct S { void m(); };
S make();
S with_arg(int);
template<class T> T typed();
}
namespace first = lib;
namespace handle = first;`,
    'unrelated.cpp': `namespace hidden { struct Product { void m(); }; }`,
    // No local bindings, so both calls share the file's namespace snapshot.
    'client.cpp': `#include "api.h"
void imported() { handle::make().m(); }
void missing_arg() { handle::with_arg().m(); }`,
    'main.cpp': `#include "api.h"
namespace other { struct S { void m(); }; S make(); }
void bound() { auto item = handle::make(); item.m(); }
void chain() { handle::make().m(); }
void local() { namespace h = lib; h::make().m(); }
void construct() { auto item = handle::S{}; item.m(); }
void needs_arg() { handle::with_arg().m(); }
void bad_initializer() { auto x = handle::with_arg(); x.m(); }
void mixed() { auto x = handle::with_arg(); auto y = handle::with_arg(1); x.m(); }
void second() { auto x = handle::with_arg(); auto y = handle::with_arg(1); y.m(); }
void valid_initializer() {
  auto x =
    handle::with_arg(1);
  x.m();
}
void type_only() { handle::make x; x.m(); }
void unrelated_file() { handle::typed<::hidden::Product>().m(); }
void declared_later() { auto x = handle::typed<::later::Product>(); x.m(); }
namespace later { struct Product { void m(); }; }
namespace overloaded {
struct A { void m(); };
struct B { void m(); };
A make(int);
B make(double);
}
namespace many = overloaded;
void integer() { many::make(1).m(); }
void decimal() { auto item = many::make(1.5); item.m(); }
namespace tied {
struct A { void m(); };
struct B { void m(); };
A make(int = 0);
B make();
}
namespace either = tied;
void uncertain() { either::make().m(); }
void unknown() { auto item = either::make(); item.m(); }`,
  });
  function targets(caller: string) {
    return getRelationships(result(), 'CALLS')
      .filter(({ source, target }) => source === caller && target === 'm')
      .map(({ rel }) => rel.targetId);
  }
  it.each(['bound', 'chain', 'local', 'construct', 'valid_initializer', 'second', 'imported'])(
    '%s uses the declared result class',
    (caller) => {
      expect(targets(caller)).toEqual(['Method:api.h:lib.S.m#0']);
    },
  );
  it('follows the overload selected by the argument type', () => {
    expect(targets('integer')).toEqual(['Method:main.cpp:overloaded.A.m#0']);
    expect(targets('decimal')).toEqual(['Method:main.cpp:overloaded.B.m#0']);
  });
  it.each([
    'uncertain',
    'unknown',
    'needs_arg',
    'bad_initializer',
    'mixed',
    'type_only',
    'missing_arg',
    'unrelated_file',
    'declared_later',
  ])('%s requires a single valid producer and a visible result type', (caller) => {
    expect(targets(caller)).toEqual([]);
  });
});

describe('C++ overloaded factory results', () => {
  const result = useFixture('cpp-overloaded-factory-results', {
    'main.cpp': `namespace real {
struct A { void m(); };
struct B { void m(); };
A make();
B make(int);
}
namespace handle = real;
void empty() { handle::make().m(); }
void stored() { auto x = handle::make(1); x.m(); }
void extra() { auto x = handle::make(1, 2); x.m(); }`,
  });

  it('uses the same overload for the call and its result', () => {
    expect(callTargets(result())).toEqual([
      ['empty', factory],
      ['empty', 'Method:main.cpp:real.A.m#0'],
      ['stored', 'Function:main.cpp:make#1'],
      ['stored', 'Method:main.cpp:real.B.m#0'],
    ]);
  });
});

describe('C++ explicit template factory results', () => {
  const result = useFixture('cpp-explicit-factory-results', {
    // Separate files distinguish the two zero-argument overloads in callTargets.
    'product.h': `namespace real {
struct Product { void m(); };
template<class T> Product make();
}`,
    'main.cpp': `#include "product.h"
struct Tag { void m(); };
namespace real {
struct Other { void m(); };
Other make();
Other plain();
}
namespace handle = real;
void chain() { handle::make<int>().m(); }
void stored() { auto x = handle::make<int>(); x.m(); }
void named() { auto x = handle::make<Tag>(); x.m(); }
void ordinary() { handle::make().m(); }
void empty() { handle::make<>().m(); }
void extra() { auto x = handle::make<int, double>(); x.m(); }
void value() { handle::make<7>().m(); }
void wrong() { handle::plain<int>().m(); }`,
  });

  it('keeps the declared return type distinct from the argument and non-template overload', () => {
    const template = 'Function:product.h:make#0';
    const method = 'Method:product.h:real.Product.m#0';
    expect(callTargets(result())).toEqual([
      ['chain', template],
      ['chain', method],
      ['named', template],
      ['named', method],
      ['ordinary', factory],
      ['ordinary', 'Method:main.cpp:real.Other.m#0'],
      ['stored', template],
      ['stored', method],
    ]);
  });
});

describe('C++ template argument used as a factory result', () => {
  const result = useFixture('cpp-factory-return-parameter', {
    'main.cpp': `struct T { void m(); };
struct Product { void m(); };
namespace data { struct Product { void m(); }; }
namespace real { template<class T> T make(); }
namespace handle = real;
namespace client {
struct Product { void m(); };
namespace data { struct Product { void m(); }; }
void chain() { handle::make<Product>().m(); }
void stored() { auto x = handle::make<Product>(); x.m(); }
void globalChain() { handle::make<::Product>().m(); }
void globalStored() { auto x = handle::make<::Product>(); x.m(); }
void globalType() { handle::make<::data::Product>().m(); }
void localType() { handle::make<data::Product>().m(); }
void missing() { handle::make().m(); }
}`,
  });

  it('respects global and local arguments and ignores an unrelated class named T', () => {
    const method = 'Method:main.cpp:client.Product.m#0';
    const globalMethod = 'Method:main.cpp:Product.m#0';
    expect(callTargets(result())).toEqual([
      ['chain', factory],
      ['chain', method],
      ['globalChain', factory],
      ['globalChain', globalMethod],
      ['globalStored', factory],
      ['globalStored', globalMethod],
      ['globalType', factory],
      ['globalType', 'Method:main.cpp:data.Product.m#0'],
      ['localType', factory],
      ['localType', 'Method:main.cpp:client.data.Product.m#0'],
      ['stored', factory],
      ['stored', method],
    ]);
  });
});

describe('C++ globally qualified factory results', () => {
  const result = useFixture('cpp-global-factory-results', {
    'main.cpp': `struct Product { void m(); };
namespace api {
struct Product { void m(); };
template<class T = ::Product> T make();
::Product create();
}
namespace client {
struct Product { void m(); };
void declared() { api::create().m(); }
void defaults() { auto x = api::make<>(); x.m(); }
}`,
  });

  it('keeps global defaults and return types in a file without aliases', () => {
    const method = 'Method:main.cpp:Product.m#0';
    expect(callTargets(result())).toEqual([
      ['declared', 'Function:main.cpp:create#0'],
      ['declared', method],
      ['defaults', factory],
      ['defaults', method],
    ]);
  });
});

describe('C++ factory result specializations', () => {
  const result = useFixture('cpp-global-factory-templates', {
    'main.cpp': `template<class T> struct Product { void m(); };
template<> struct Product<int> { void m(); };
namespace api { template<class T> T make(); }
namespace handle = api;
namespace client {
template<class T> struct Product { void m(); };
void chain() { handle::make<::Product<int>>().m(); }
void local() { handle::make<Product<int>>().m(); }
void stored() { auto x = handle::make<::Product<int>>(); x.m(); }
}`,
  });

  it('keeps the selected global specialization distinct from the local primary', () => {
    const method = 'Method:main.cpp:Product<int>.m#0';
    expect(callTargets(result())).toEqual([
      ['chain', factory],
      ['chain', method],
      ['local', factory],
      ['local', 'Method:main.cpp:client.Product.m#0'],
      ['stored', factory],
      ['stored', method],
    ]);
  });
});

describe('C++ factory results across translation units', () => {
  const result = useFixture('cpp-factory-return-headers', {
    'api.h': `namespace lib { struct A { void m(); }; struct B { void m(); }; }
namespace real {
using First = lib::A;
using Second = lib::B;
First make();
Second make(int);
}
namespace handle = real;`,
    'impl.cpp': `#include "api.h"
namespace real {
lib::A make() { return {}; }
lib::B make(int) { return {}; }
}`,
    'main.cpp': `#include "api.h"
struct First { void m(); };
void chain() { handle::make().m(); }
void stored() { auto x = handle::make(1); x.m(); }`,
  });

  it('uses the body for each call and its matching prototype for the return alias', () => {
    expect(callTargets(result())).toEqual([
      ['chain', 'Function:impl.cpp:make#0'],
      ['chain', 'Method:api.h:lib.A.m#0'],
      ['stored', 'Function:impl.cpp:make#1'],
      ['stored', 'Method:api.h:lib.B.m#0'],
    ]);
  });
});

describe('C++ default and variadic factory results', () => {
  const result = useFixture('cpp-default-factory-results', {
    'main.cpp': `namespace api {
struct Product { void m(); };
template<class T = Product> T make();
template<class... Args> Product many();
}
namespace handle = api;
struct Product { void m(); };
void defaults() { handle::make<>().m(); }
void pack() { auto x = handle::many<int, double>(); x.m(); }`,
  });

  it('looks up defaults at the declaration and permits multiple arguments for a pack', () => {
    const method = 'Method:main.cpp:api.Product.m#0';
    expect(callTargets(result())).toEqual([
      ['defaults', factory],
      ['defaults', method],
      ['pack', 'Function:main.cpp:many#0'],
      ['pack', method],
    ]);
  });
});

describe('C++ pointer defaults on factory results', () => {
  const result = useFixture('cpp-factory-pointer-default', {
    'main.cpp': `struct Widget { void run(); };
using Alias = Widget;
namespace api {
struct Widget { void run(); };
template<class T, class U = T*> U make();
template<class T, class U = T*, class V = U> V chain();
}
void direct() { api::make<Widget>()->run(); }
void stored() { auto x = api::make<Alias>(); x->run(); }
void nested() { auto x = api::chain<Alias>(); x->run(); }
void wrong() { auto x = api::make<Alias>(); x.run(); }`,
  });

  it('keeps the caller’s pointee through aliases and rejects dot access on the pointer', () => {
    const run = 'Method:main.cpp:Widget.run#0';
    expect(callTargets(result())).toEqual([
      ['direct', factory],
      ['direct', run],
      ['nested', 'Function:main.cpp:chain#0'],
      ['nested', run],
      ['stored', factory],
      ['stored', run],
      ['wrong', factory],
    ]);
  });
});

describe('C++ reference-to-pointer factory defaults', () => {
  const result = useFixture('cpp-factory-pointer-reference', {
    'main.cpp': `struct Widget { void run(); };
using Alias = Widget;
namespace api {
struct Widget { void run(); };
struct Alias { void run(); };
template<class T, class U = T*&> U make();
template<class T, typename U = T*&&> U temp();
template<class T, class U = T*&, class V = U> V chain();
}
void direct() { api::make<Widget>()->run(); }
void stored() { auto x = api::make<Alias>(); x->run(); }
void nested() { auto x = api::chain<Alias>(); x->run(); }
void rvalue() { api::temp<Widget>()->run(); }
void wrong() { auto x = api::make<Alias>(); x.run(); }
void missing() { api::make()->run(); }`,
  });

  it('resolves at the caller without dropping the pointer or defaulting T', () => {
    const run = 'Method:main.cpp:Widget.run#0';
    expect(callTargets(result())).toEqual([
      ['direct', factory],
      ['direct', run],
      ['nested', 'Function:main.cpp:chain#0'],
      ['nested', run],
      ['rvalue', 'Function:main.cpp:temp#0'],
      ['rvalue', run],
      ['stored', factory],
      ['stored', run],
      ['wrong', factory],
    ]);
  });
});

describe('C++ dependent factory defaults', () => {
  const result = useFixture('cpp-dependent-factory-defaults', {
    'main.cpp': `struct Product { void m(); };
template<class T> struct Box { void m(); };
template<> struct Box<Product> { void m(); };
namespace api {
struct Product { void m(); };
struct T { void m(); };
struct U { void m(); };
template<class T = Product, class U = T, class V = U> V make();
template<class T, class U = Box<T>> U wrap();
template<class V, class U = Product> U independent(V);
}
namespace client {
struct Product { void m(); };
void chain() { api::make<Product>().m(); }
void deduced() { api::independent(1).m(); }
void stored() { auto x = api::make<::Product>(); x.m(); }
void defaults() { api::make<>().m(); }
void override_arg() { api::make<::Product, Product>().m(); }
void wrapped() { api::wrap<::Product>().m(); }
}`,
  });

  it('substitutes earlier arguments, retaining their lookup scope through chained defaults', () => {
    expect(callTargets(result())).toEqual([
      ['chain', factory],
      ['chain', 'Method:main.cpp:client.Product.m#0'],
      ['deduced', 'Function:main.cpp:independent#1'],
      ['deduced', 'Method:main.cpp:api.Product.m#0'],
      ['defaults', factory],
      ['defaults', 'Method:main.cpp:api.Product.m#0'],
      ['override_arg', factory],
      ['override_arg', 'Method:main.cpp:client.Product.m#0'],
      ['stored', factory],
      ['stored', 'Method:main.cpp:Product.m#0'],
      ['wrapped', 'Function:main.cpp:wrap#0'],
      ['wrapped', 'Method:main.cpp:Box<Product>.m#0'],
    ]);
  });
});

describe('C++ dependent factory arguments with identical spellings', () => {
  const result = useFixture('cpp-factory-mixed-scopes', {
    'main.cpp': `namespace client { struct Tag {}; }
namespace api {
struct Tag {};
template<class T, class U> struct Box { void run(); };
template<> struct Box<client::Tag,Tag> { void run(); };
template<> struct Box<client::Tag,client::Tag> { void run(); };
template<> struct Box<Tag,Tag> { void run(); };
template<class T, class U = Box<T, Tag>> U make();
}
namespace client {
void direct() { api::make<Tag>().run(); }
void stored() { auto x = api::make<Tag>(); x.run(); }
}`,
  });

  it('looks up the supplied Tag at the call and the second Tag at the declaration', () => {
    const method = 'Method:main.cpp:api.Box<client::Tag,Tag>.run#0';
    expect(callTargets(result())).toEqual([
      ['direct', factory],
      ['direct', method],
      ['stored', factory],
      ['stored', method],
    ]);
  });
});

describe('C++ standard wrapper factories without indexed headers', () => {
  const result = useFixture('cpp-optional-factory', {
    'main.cpp': `#include <optional>
#include <memory>
namespace st = std;
struct Dog { void run(); };
namespace pets { struct Dog { void run(); }; }
namespace app {
struct Cat { void run(); };
template<class T> Cat* make_optional();
}
void aliased() { auto x = st::make_optional<Dog>(); x->run(); }
void adjacent() { auto x = st/* A */::/* B */make_shared/* C */<Dog>(); x->run(); }
void block() { auto x = std::make_shared /* factory */ <Dog>(); x->run(); }
void line() { auto x = st::make_unique // factory
  <Dog>(); x->run(); }
void angle() { auto x = ::std::make_optional/* <Cat> */<Dog>(); x->run(); }
void shared() { auto x = st::make_shared<Dog>(); x->run(); }
void local() { auto x = app::make_optional<Dog>(); x->run(); }
void commented() { auto x = app::make_optional /* <Cat> */ <Dog>(); x->run(); }
void optional() { auto x = std::make_optional<Dog>(); x->run(); }
void qualified() { auto x = ::std::make_optional<pets::Dog>(); x->run(); }`,
  });

  it('uses the optional element and respects a user factory with the same name', () => {
    expect(callTargets(result())).toEqual([
      ['adjacent', 'Method:main.cpp:Dog.run#0'],
      ['aliased', 'Method:main.cpp:Dog.run#0'],
      ['angle', 'Method:main.cpp:Dog.run#0'],
      ['block', 'Method:main.cpp:Dog.run#0'],
      ['commented', 'Function:main.cpp:make_optional#0'],
      ['commented', 'Method:main.cpp:app.Cat.run#0'],
      ['line', 'Method:main.cpp:Dog.run#0'],
      ['local', 'Function:main.cpp:make_optional#0'],
      ['local', 'Method:main.cpp:app.Cat.run#0'],
      ['optional', 'Method:main.cpp:Dog.run#0'],
      ['qualified', 'Method:main.cpp:pets.Dog.run#0'],
      ['shared', 'Method:main.cpp:Dog.run#0'],
    ]);
  });
});

describe('C++ standard wrapper elements through a type alias', () => {
  const result = useFixture('cpp-wrapper-alias', {
    'Pets.hpp': `#pragma once
namespace pets {
struct Retriever { void run(); void reset(); void get(); };
using Dog = Retriever;
}`,
    'main.cpp': `#include "Pets.hpp"
#include <memory>
#include <optional>
namespace st = std;
void shared() { auto x = st::make_shared<pets::Dog>(); x->run(); x.get(); }
void optional() { auto x = std::make_optional<pets::Dog>(); x->run(); x.reset(); }`,
  });

  it('follows the alias for arrow access and keeps dot calls on the wrapper', () => {
    const method = 'Method:Pets.hpp:pets.Retriever.run#0';
    expect(callTargets(result())).toEqual([
      ['optional', method],
      ['shared', method],
    ]);
  });
});

describe('C++ auto with multiple declarators', () => {
  const result = useFixture('cpp-multiple-factory-declarators', {
    'main.cpp': `struct Widget { void m(); };
struct Tag { void m(); };
namespace api {
template<class T> Widget make();
Widget create();
}
void braces() { auto a = Widget{}, b = api::make<Tag>(); b.m(); }
void calls() { auto a = api::create(), b = api::make<Tag>(); b.m(); }`,
  });

  it('uses the initializer belonging to each variable, including its own call site', () => {
    const method = 'Method:main.cpp:Widget.m#0';
    expect(callTargets(result())).toEqual([
      ['braces', factory],
      ['braces', method],
      ['calls', 'Function:main.cpp:create#0'],
      ['calls', factory],
      ['calls', method],
    ]);
  });
});

describe('C++ nested factory defaults', () => {
  const result = useFixture('cpp-nested-factory-defaults', {
    'main.cpp': `namespace client { struct Tag {}; }
namespace api {
struct Tag {};
template<class T> struct Wrap {};
template<class A, class B> struct Box { void run(); };
template<> struct Box<Wrap<client::Tag>,client::Tag> { void run(); };
template<> struct Box<Wrap<client::Tag>,Tag> { void run(); };
template<> struct Box<Wrap<Tag>,client::Tag> { void run(); };
template<> struct Box<Wrap<Tag>,Tag> { void run(); };
template<class T, class U = Wrap<T>> Box<U,T> make();
template<class T, class U = Box<Wrap<T>,Tag>> U build();
}
namespace client {
struct Wrap {};
void chained() { api::make<Tag>().run(); }
void stored() { auto x = api::make<Tag>(); x.run(); }
void direct() { api::build<Tag>().run(); }
void named() { auto x = api::build<Tag>(); x.run(); }
}`,
  });

  it('keeps the origin of T inside a substituted argument and a nested default', () => {
    const both = 'Method:main.cpp:api.Box<Wrap<client::Tag>,client::Tag>.run#0';
    const mixed = 'Method:main.cpp:api.Box<Wrap<client::Tag>,Tag>.run#0';
    const build = 'Function:main.cpp:build#0';
    expect(callTargets(result())).toEqual([
      ['chained', factory],
      ['chained', both],
      ['direct', build],
      ['direct', mixed],
      ['named', build],
      ['named', mixed],
      ['stored', factory],
      ['stored', both],
    ]);
  });
});

describe('C++ factory argument declared after its default', () => {
  const result = useFixture('cpp-factory-argument-order', {
    'main.cpp': `namespace api {
template<class T> struct Wrap {};
template<class A> struct Box { void run(); };
template<class T, class U = Box<Wrap<T>>> U make();
struct Tag {};
template<> struct Box<Wrap<Tag>> { void run(); };
auto var = api::make<Tag>();
void inside() { var.run(); }
void local() { auto x = api::make<Tag>(); x.run(); }
}`,
  });

  it('looks up Tag at the call even in the namespace that declared make', () => {
    const method = 'Method:main.cpp:api.Box<Wrap<Tag>>.run#0';
    expect(callTargets(result())).toEqual([
      ['inside', method],
      ['local', factory],
      ['local', method],
      ['main.cpp', factory],
    ]);
  });
});

describe('C++ standard factory namespace lookup', () => {
  const result = useFixture('cpp-factory-namespace-shadowing', {
    'main.cpp': `#include <memory>
#include <optional>
struct Dog { void run(); };
namespace client {
struct Cat { void run(); };
namespace std {
template<class T> Cat* make_shared();
template<class T> Cat* make_optional();
}
}
namespace st = std;
namespace pets = client::std;
namespace client {
namespace st = std;
namespace pets = ::std;
void hidden() { auto x = std::make_shared<Dog>(); x->run(); }
void optional() { auto x = std::make_optional<Dog>(); x->run(); }
void real() { auto x = ::std::make_shared<Dog>(); x->run(); }
void global_std() { auto x = ::st::make_shared<Dog>(); x->run(); }
void global_user() { auto x = ::pets::make_shared<Dog>(); x->run(); }
void local_user() { auto x = st::make_shared<Dog>(); x->run(); }
void local_std() { auto x = pets::make_shared<Dog>(); x->run(); }
}`,
  });

  it('resolves the written qualifier before inferring a standard wrapper element', () => {
    const cat = 'Method:main.cpp:client.Cat.run#0';
    const dog = 'Method:main.cpp:Dog.run#0';
    const shared = 'Function:main.cpp:make_shared#0';
    expect(callTargets(result())).toEqual([
      ['global_std', dog],
      ['global_user', shared],
      ['global_user', cat],
      ['hidden', shared],
      ['hidden', cat],
      ['local_std', dog],
      ['local_user', shared],
      ['local_user', cat],
      ['optional', 'Function:main.cpp:make_optional#0'],
      ['optional', cat],
      ['real', dog],
    ]);
  });
});

describe('C++ alias templates with a non-template base', () => {
  const result = useFixture('cpp-fixed-alias-base', {
    'main.cpp': `struct Base { void run(); };
template<class T> using Handle = Base;
template<class T = int> using Default = Base;
template<int N> using Count = Base;
using Plain = Base;
template<class T> using Chain = Plain;
struct Chained : Chain<int> {};
struct Direct : Handle<int> {};
struct Empty : Default<> {};
struct Value : Count<2> {};
void direct() { Direct x; x.run(); }
void empty() { Empty x; x.run(); }
void value() { Value x; x.run(); }
void chain() { Chained x; x.run(); }`,
  });

  it('checks arguments on the alias and inherits directly from the plain class', () => {
    const base = 'Method:main.cpp:Base.run#0';
    expect(
      getRelationships(result(), 'EXTENDS')
        .map(({ source, target }) => [source, target])
        .sort(),
    ).toEqual([
      ['Chained', 'Base'],
      ['Direct', 'Base'],
      ['Empty', 'Base'],
      ['Value', 'Base'],
    ]);
    expect(callTargets(result())).toEqual([
      ['chain', base],
      ['direct', base],
      ['empty', base],
      ['value', base],
    ]);
  });
});

describe('C++ malformed base alias applications', () => {
  const result = useFixture('cpp-invalid-fixed-alias-base', {
    'main.cpp': `struct Base { void run(); };
using Plain = Base;
template<class T> using Handle = Base;
template<int N> using Count = Base;
struct Missing : Handle {};
struct Empty : Handle<> {};
struct Extra : Handle<int, int> {};
struct Value : Handle<1> {};
struct Type : Count<int> {};
struct Ordinary : Plain<int> {};`,
  });

  it('rejects missing, extra and mismatched arguments even when the base ignores them', () => {
    expect(getRelationships(result(), 'EXTENDS')).toEqual([]);
  });
});

describe('C++ deduction before factory defaults', () => {
  const result = useFixture('cpp-deduced-factory-default', {
    'main.cpp': `struct Dog { void run(); };
struct Cat { void run(); };
namespace api {
template<class T = Dog> T make(T);
template<class T = Dog, class U = T> U duplicate(const T&);
template<class T, class U = Dog> U select(T, U);
template<class T = Dog> T fetch(const T*);
template<class A = Dog> A ordinary(A = {});
}
void chain() { api::make(Cat{}).run(); }
void stored() { auto x = api::make(Cat{}); x.run(); }
void explicit_arg() { api::make<Cat>(Cat{}).run(); }
void implicit() { api::ordinary().run(); }
void copy() { Cat c; api::duplicate(c).run(); }
void variable() { Cat c; auto x = api::make(c); x.run(); }
void partial() { api::select<int>(1, Cat{}).run(); }
void pointer() { Cat c; Cat* p = &c; api::fetch(p).run(); }`,
  });

  it('uses deduced arguments for both direct and dependent return types', () => {
    const make = 'Function:main.cpp:make#1';
    const cat = 'Method:main.cpp:Cat.run#0';
    expect(callTargets(result())).toEqual([
      ['chain', make],
      ['chain', cat],
      ['copy', 'Function:main.cpp:duplicate#1'],
      ['copy', cat],
      ['explicit_arg', make],
      ['explicit_arg', cat],
      ['implicit', 'Function:main.cpp:ordinary#1'],
      ['implicit', 'Method:main.cpp:Dog.run#0'],
      ['partial', 'Function:main.cpp:select#2'],
      ['partial', cat],
      ['pointer', 'Function:main.cpp:fetch#1'],
      ['pointer', cat],
      ['stored', make],
      ['stored', cat],
      ['variable', make],
      ['variable', cat],
    ]);
  });
});

describe('C++ deduction in the factory caller', () => {
  const result = useFixture('cpp-repeated-deduction', {
    'main.cpp': `namespace api {
struct Dog { void run(); };
struct Cat { void run(); };
template<class T = Dog> T join(T, T);
template<class T = Dog> T make(T);
}
namespace client {
struct Cat : api::Dog { void run(); };
void pair() { api::join(Cat{}, Cat{}).run(); }
void forced() { api::make<api::Dog>(Cat{}).run(); }
void stored() { auto x = api::make(Cat{}); x.run(); }
}`,
  });

  it('keeps the caller scope for deduced types and honors explicit overrides', () => {
    const cat = 'Method:main.cpp:client.Cat.run#0';
    expect(callTargets(result())).toEqual([
      ['forced', 'Function:main.cpp:make#1'],
      ['forced', 'Method:main.cpp:api.Dog.run#0'],
      ['pair', 'Function:main.cpp:join#2'],
      ['pair', cat],
      ['stored', 'Function:main.cpp:make#1'],
      ['stored', cat],
    ]);
  });
});

describe('C++ repeated deductions through aliases', () => {
  const result = useFixture('cpp-factory-deduction-aliases', {
    'main.cpp': `struct W { void run(); };
using Alias = W;
using Chain = Alias;
typedef W Other;
namespace api {
struct W { void run(); };
template<class T> T make(T, T);
template<class T> T copy(T*, T*);
}
void direct(W a, Alias b) { api::make(a, b).run(); }
void stored(W a, Alias b) { auto x = api::make(b, a); x.run(); }
void chained(Other a, Chain b) { api::make(a, b).run(); }
void pointers(W* a, Alias* b) { api::copy(b, a).run(); }
void different(W a, api::W b) { api::make(a, b).run(); }
void depth(W* a, Alias b) { api::make(a, b).run(); }
void qualified(W* a, const Alias* b) { api::copy(a, b).run(); }`,
  });

  it('compares the deduced types in caller scope, including indirection and cv', () => {
    const run = 'Method:main.cpp:W.run#0';
    expect(callTargets(result()).filter(([, target]) => target.startsWith('Method:'))).toEqual([
      ['chained', run],
      ['direct', run],
      ['pointers', run],
      ['stored', run],
    ]);
  });
});

describe('C++ repeated deductions in inherited member templates', () => {
  const result = useFixture('cpp-member-deduction-aliases', {
    'main.cpp': `struct W {};
struct X {};
using Alias = W;
using Different = X;
template<class T> struct Base { template<class U> void take(T, U, U); };
using Fixed = Base<int>;
struct D : Fixed {};
void same(D& d, W a, Alias b) { d.take(3, a, b); }
void mismatch(D& d, W a, Different b) { d.take(3, a, b); }`,
  });

  it('checks the method deduction separately from the fixed base argument', () => {
    expect(callTargets(result())).toEqual([['same', 'Method:main.cpp:Base.take#3']]);
  });
});

describe('C++ repeated deductions across type scopes', () => {
  const result = useFixture('cpp-shadowed-deduction-alias', {
    'main.cpp': `struct W { void run(); };
struct X { void run(); };
using Alias = X;
namespace api { template<class T> T make(T, T); }
void hidden(W a, Alias b) { using Alias = W; api::make(a, b).run(); }
void conflict(Alias a) { using Alias = W; Alias b; api::make(a, b).run(); }
void first(Alias a, X b) { using Alias = W; api::make(a, b).run(); }
void second(Alias a, X b) { using Alias = W; api::make(b, a).run(); }
void local(W a) { using Alias = W; Alias b; api::make(a, b).run(); }
void outer(W a, Alias b) { api::make(b, a).run(); }`,
  });

  it('looks up a variable’s type where the variable was declared', () => {
    expect(callTargets(result()).filter(([, target]) => target.startsWith('Method:'))).toEqual([
      ['first', 'Method:main.cpp:X.run#0'],
      ['local', 'Method:main.cpp:W.run#0'],
      ['second', 'Method:main.cpp:X.run#0'],
    ]);
  });
});

describe('C++ unavailable or conflicting factory arguments', () => {
  const result = useFixture('cpp-unknown-deduction', {
    'main.cpp': `struct Dog { void run(); };
struct Cat { void run(); };
namespace api {
template<class T = Dog> T make(T);
template<class T = Dog> T join(T, T);
}
void unknown() { api::make(unindexed()).run(); }
void conflict() { api::join(Dog{}, Cat{}).run(); }`,
  });

  it('does not guess a default receiver for supplied arguments', () => {
    expect(callTargets(result()).filter(([, target]) => target.startsWith('Method:'))).toEqual([]);
  });
});

describe('C++ nested factory pointer qualification', () => {
  const result = useFixture('cpp-nested-pointer-qualification', {
    'main.cpp': `struct Cat { void run(); };
template<class> struct Wrap {};
namespace api {
template<class T> T make(const Wrap<Wrap<T>>*);
template<class T> T plain(Wrap<Wrap<T>>*);
template<class T> T repeat(const Wrap<T>*, const Wrap<T>*);
template<class T> T deep(const Wrap<Wrap<T>>* const*);
template<class T> T unsafe(const Wrap<Wrap<T>>**);
}
void add(Wrap<Wrap<Cat>>* x) { api::make(x).run(); }
void stored(Wrap<Wrap<Cat>>* x) { auto cat = api::make(x); cat.run(); }
void exact(const Wrap<Wrap<Cat>>* x) { api::make(x).run(); }
void twice(Wrap<Cat>* x, const Wrap<Cat>* y) { api::repeat(x, y).run(); }
void deeper(Wrap<Wrap<Cat>>** x) { api::deep(x).run(); }
void invalid(Wrap<Wrap<Cat>>** x) { api::unsafe(x).run(); }
void lose(const Wrap<Wrap<Cat>>* x) { api::plain(x).run(); }
void discard(volatile Wrap<Wrap<Cat>>* x) { api::make(x).run(); }
void inner(Wrap<const Wrap<Cat>>* x) { api::make(x).run(); }`,
  });
  it('adds only legal pointee qualifiers and preserves nested template arguments', () => {
    const cat = 'Method:main.cpp:Cat.run#0';
    expect(callTargets(result()).filter(([, target]) => target.startsWith('Method:'))).toEqual([
      ['add', cat],
      ['deeper', cat],
      ['exact', cat],
      ['stored', cat],
      ['twice', cat],
    ]);
  });
});

describe('C++ non-dependent template factory results', () => {
  const result = useFixture('cpp-non-dependent-factory', {
    'main.cpp': `template<class> struct Box { void run(); };
namespace api { template<class T> Box<decltype(1)> make(T); }
void direct() { api::make(1).run(); }
void stored() { auto b = api::make(1); b.run(); }`,
  });
  it('keeps the declared result for qualified factory calls without substitution', () => {
    const made = 'Function:main.cpp:make#1';
    const run = 'Method:main.cpp:Box.run#0';
    expect(callTargets(result())).toEqual([
      ['direct', made],
      ['direct', run],
      ['stored', made],
      ['stored', run],
    ]);
  });
});

describe('C++ nested factory deduction', () => {
  const result = useFixture('cpp-nested-factory-deduction', {
    'main.cpp': `struct Dog { void run(); };
struct Cat { void run(); };
template<class T> struct Wrap {};
template<class T, class U> struct Pair {};
namespace api {
struct Cat { void run(); };
template<class T = Dog> T make(Wrap<Wrap<T>> = {});
template<class T = Dog, class U = T> U copy(const Wrap<Wrap<T>>&);
template<class T = Dog> T same(Pair<Wrap<T>, Wrap<T>>);
template<class T = Dog> T pointer(Wrap<T*>);
}
namespace client {
struct Cat { void run(); };
void chain() { api::make(Wrap<Wrap<Cat>>{}).run(); }
void stored() { Wrap<Wrap<Cat>> w; auto x = api::make(w); x.run(); }
void dependent() { Wrap<Wrap<Cat>> w; api::copy(w).run(); }
void global() { api::make(Wrap<Wrap<::Cat>>{}).run(); }
void repeated() { api::same(Pair<Wrap<Cat>, Wrap<Cat>>{}).run(); }
void pointer() { api::pointer(Wrap<Cat*>{}).run(); }
void omitted() { api::make().run(); }
}`,
  });

  it('deduces nested types at the call site and defaults only on omission', () => {
    const make = 'Function:main.cpp:make#1';
    const cat = 'Method:main.cpp:client.Cat.run#0';
    expect(callTargets(result())).toEqual([
      ['chain', make],
      ['chain', cat],
      ['dependent', 'Function:main.cpp:copy#1'],
      ['dependent', cat],
      ['global', make],
      ['global', 'Method:main.cpp:Cat.run#0'],
      ['omitted', make],
      ['omitted', 'Method:main.cpp:Dog.run#0'],
      ['pointer', 'Function:main.cpp:pointer#1'],
      ['pointer', cat],
      ['repeated', 'Function:main.cpp:same#1'],
      ['repeated', cat],
      ['stored', make],
      ['stored', cat],
    ]);
  });
});

describe('C++ nested factory deduction with unrelated or unknown types', () => {
  const result = useFixture('cpp-nested-factory-defaults', {
    'main.cpp': `struct Dog { void run(); };
struct Cat { void run(); };
struct Tag {};
namespace lib { struct T {}; }
template<class T> struct Wrap {};
template<class T, class U> struct Pair {};
namespace api {
template<class T = Dog> T make(Wrap<Wrap<T>>);
template<class T = Dog> T same(Pair<Wrap<T>, Wrap<T>>);
template<class T = Dog> T other(Pair<Wrap<Tag>, Wrap<lib::T>>);
}
void unknown() { api::make(unindexed()).run(); }
void conflict() { api::same(Pair<Wrap<Dog>, Wrap<Cat>>{}).run(); }
void unrelated() { api::other(Pair<Wrap<Tag>, Wrap<lib::T>>{}).run(); }`,
  });

  it('distinguishes a missing binding from an unrelated name', () => {
    expect(callTargets(result()).filter(([, target]) => target.startsWith('Method:'))).toEqual([
      ['unrelated', 'Method:main.cpp:Dog.run#0'],
    ]);
  });
});

describe('C++ globally qualified deduced factory arguments', () => {
  const result = useFixture('cpp-deduced-global-factory', {
    'main.cpp': `struct Cat { void run(); };
namespace api {
template<class T> T make(T);
}
namespace client {
struct Cat { void run(); };
void call() { auto x = api::make(::Cat{}); x.run(); }
}`,
  });

  it('enables global lookup without aliases or explicit template arguments', () => {
    expect(callTargets(result())).toEqual([
      ['call', 'Function:main.cpp:make#1'],
      ['call', 'Method:main.cpp:Cat.run#0'],
    ]);
  });
});

describe('C++ qualified paths to standard factories', () => {
  const result = useFixture('cpp-qualified-std-alias', {
    'main.cpp': `#include <memory>
#include <optional>
struct Dog { void run(); };
namespace api { namespace st = std; }
namespace other = api;
namespace nest::client { namespace lib = ::std; }
void local() { auto x = api::st::make_shared<Dog>(); x->run(); }
void absolute() { auto x = ::api::st::make_optional<Dog>(); x->run(); }
void proxy() { auto x = other::st::make_unique<Dog>(); x->run(); }
void inner() { auto x = nest::client::lib::make_shared<Dog>(); x->run(); }
namespace client {
namespace api::st { struct Cat { void run(); }; template<class T> Cat* make_shared(); }
void shadow() { auto x = api::st::make_shared<Dog>(); x->run(); }
void root() { auto x = ::api::st::make_shared<Dog>(); x->run(); }
}`,
  });

  it('resolves every component including aliases, leading scope and local shadows', () => {
    const dog = 'Method:main.cpp:Dog.run#0';
    expect(callTargets(result())).toEqual([
      ['absolute', dog],
      ['inner', dog],
      ['local', dog],
      ['proxy', dog],
      ['root', dog],
      ['shadow', 'Function:main.cpp:make_shared#0'],
      ['shadow', 'Method:main.cpp:client.api.st.Cat.run#0'],
    ]);
  });
});

describe('C++ grouped non-type arguments in standard factories', () => {
  const result = useFixture('cpp-factory-grouped-arguments', {
    'main.cpp': `#include <memory>
template<int N> struct Box { void run(); };
void greater() { auto x = std::make_shared<Box<(2 > 1)>>(); x->run(); }
void less() { auto x = std::make_shared<Box<(2 < 1)>>(); x->run(); }
void left() { auto x = std::make_unique<Box<(2 << 1)>>(); x->run(); }
void right() { auto x = std::make_unique<Box<(2 >> 1)>>(); x->run(); }`,
  });

  it('keeps comparisons and shifts inside the pointee type', () => {
    const run = 'Method:main.cpp:Box.run#0';
    expect(callTargets(result())).toEqual([
      ['greater', run],
      ['left', run],
      ['less', run],
      ['right', run],
    ]);
  });
});

describe('C++ unresolved namespace aliases hiding std', () => {
  const result = useFixture('cpp-unindexed-std-alias', {
    'aliases.h': `namespace client {
namespace std = vendor;
namespace api = std;
namespace other = api;
namespace real = ::std;
}`,
    'known.cpp': `#include <memory>
namespace vendor {
struct Animal { void run(); };
template<class T> Animal* make_shared();
}
struct Pet {};
#include "aliases.h"
void known() { auto x = client::api::make_shared<Pet>(); x->run(); }`,
    'main.cpp': `#include <memory>
#include <vendor.hpp>
namespace api = std;
struct Dog { void run(); };
namespace client {
void before() { auto x = api::make_shared<Dog>(); x->run(); }
}
#include "aliases.h"
namespace client {
void local() { auto x = std::make_shared<Dog>(); x->run(); }
void indirect() { auto x = api::make_shared<Dog>(); x->run(); }
void chained() { auto x = other::make_shared<Dog>(); x->run(); }
void global() { auto x = ::std::make_shared<Dog>(); x->run(); }
void absolute() { auto x = real::make_shared<Dog>(); x->run(); }
}
void block() {
  namespace std = vendor;
  namespace api = std;
  auto x = api::make_shared<Dog>();
  x->run();
}
void outside() { auto x = api::make_shared<Dog>(); x->run(); }`,
  });

  it('reserves a nearer name even when the vendor header is unavailable', () => {
    const run = 'Method:main.cpp:Dog.run#0';
    expect(callTargets(result())).toEqual([
      ['absolute', run],
      ['before', run],
      ['global', run],
      ['known', 'Function:known.cpp:make_shared#0'],
      ['known', 'Method:known.cpp:vendor.Animal.run#0'],
      ['outside', run],
    ]);
  });
});

describe('C++ namespace named std from a using-directive', () => {
  const result = useFixture('cpp-nominated-std', {
    'main.cpp': `struct Dog { void run(); };
namespace lib { namespace std {
void f();
struct Cat { void run(); };
template<class T> Cat* make_shared();
} }
using namespace lib;
namespace api = std;
void call() { api::f(); }
void named() { auto x = api::make_shared<Dog>(); x->run(); }
void written() { auto x = std::make_shared<Dog>(); x->run(); }`,
  });

  it('uses the visible declaration for both the alias and the written name', () => {
    const cat = 'Method:main.cpp:lib.std.Cat.run#0';
    const shared = 'Function:main.cpp:make_shared#0';
    expect(callTargets(result())).toEqual([
      ['call', 'Function:main.cpp:f#0'],
      ['named', shared],
      ['named', cat],
      ['written', shared],
      ['written', cat],
    ]);
  });
});

describe('C++ empty calls with defaulted function arguments', () => {
  const result = useFixture('cpp-undeduced-default-overload', {
    'main.cpp': `struct Dog { void run(); };
struct Cat { void run(); };
namespace ns {
void f();
template<class T> void f(int = 0);
Cat create();
template<class T> Dog create(T = {});
}
void call() { ns::f(); }
void pick() { ns::create().run(); }
void explicit_arg() { ns::create<int>().run(); }
void stored() { auto x = ns::create(); x.run(); }`,
  });

  it('cannot deduce a required template argument from an omitted argument', () => {
    const ordinary = 'Function:main.cpp:create#0';
    const cat = 'Method:main.cpp:Cat.run#0';
    expect(callTargets(result())).toEqual([
      ['call', 'Function:main.cpp:f#0'],
      ['explicit_arg', 'Function:main.cpp:create#1'],
      ['explicit_arg', 'Method:main.cpp:Dog.run#0'],
      ['pick', ordinary],
      ['pick', cat],
      ['stored', ordinary],
      ['stored', cat],
    ]);
  });
});

describe('C++ member arguments on a specialized qualifier', () => {
  const result = useFixture('cpp-qualified-member-deductions', {
    'main.cpp': `template<class, class> struct Pair {};
struct Widget {};
template<class A> struct Base {
  template<class T> void f(Pair<T, Widget>, T);
  template<class T, class U> void g(T, Pair<U, Widget>, U);
};
struct D : Base<int> {};
void direct(D& d, Pair<int, Widget> p, int x) { d.Base<int>::f(p, x); }
void plain(D& d, Pair<int, Widget> p, int x) { d.f(p, x); }
void convert(D& d, Pair<int, Widget> p, double x) { d.Base<int>::f<int>(p, x); }
void ordinary(D& d, Pair<int, Widget> p, double x) { d.f<int>(p, x); }
void prefix(D& d, Pair<int, Widget> p, int x) { d.Base<int>::g<int>(1, p, x); }
void bad(D& d, Pair<int, Widget> p, double x) { d.Base<int>::f(p, x); }
void badEmpty(D& d, Pair<int, Widget> p, double x) { d.Base<int>::f<>(p, x); }
void badPrefix(D& d, Pair<int, Widget> p, double x) { d.Base<int>::g<int>(1, p, x); }`,
  });

  it('skips only the explicitly supplied member slots during deduction', () => {
    const f = 'Method:main.cpp:Base.f#2';
    expect(callTargets(result())).toEqual([
      ['convert', f],
      ['direct', f],
      ['ordinary', f],
      ['plain', f],
      ['prefix', 'Method:main.cpp:Base.g#3'],
    ]);
  });
});

describe('C++ explicit member calls in unevaluated operands', () => {
  const result = useFixture('cpp-explicit-member-expression', {
    'main.cpp': `struct Obj { template<class T> int get(T); };
void direct(Obj& d, double x) { d.get<int>(x); }
void named(Obj& d, double x) { d.template get<int>(x); }
void type(Obj& d, double x) { using What = decltype(d.template get<int>(x)); }
void sized(Obj& d, double x) { (void)sizeof(d.get<int>(x)); }
void safe(Obj& d, double x) { (void)noexcept(d.get<int>(x)); }
void needed(Obj& d, double x) { (void)requires { d.get<int>(x); }; }`,
  });

  it('emits only the two evaluated member calls', () => {
    const get = 'Method:main.cpp:Obj.get#1';
    expect(callTargets(result())).toEqual([
      ['direct', get],
      ['named', get],
    ]);
  });
});

describe('C++ explicit member template packs', () => {
  const result = useFixture('cpp-explicit-member-pack', {
    'main.cpp': `template<class... T> struct Binder { template<class... U> void run(U...); };
void plain(Binder<int>& b){b.run(1,2);}
void prefix(Binder<int>& b){b.run<int>(1,2);}
void full(Binder<int>& b){b.run<int,int>(1,2);}
void empty(Binder<int>& b){b.run<>(1,2);}`,
  });

  it('allows more than one explicit argument for a parameter pack', () => {
    const run = 'Method:main.cpp:Binder.run';
    expect(callTargets(result())).toEqual([
      ['empty', run],
      ['full', run],
      ['plain', run],
      ['prefix', run],
    ]);
  });
});

describe('C++ equivalent deductions after an alias is shadowed', () => {
  const result = useFixture('cpp-repeated-shadowed-slot', {
    'main.cpp': `struct Widget { void run(); };
struct Wrong { void run(); };
using Alias = Widget;
template<class A, class B> struct Pair {};
namespace api { template<class T> T make(Pair<T, T>); }
void original(Pair<Alias, Widget> p) { api::make(p).run(); }
void shadow(Pair<Alias, Widget> p) { using Alias = Wrong; api::make(p).run(); }
void reverse(Pair<Widget, Alias> p) { using Alias = Wrong; api::make(p).run(); }
void stored(Pair<Alias, Widget> p) { using Alias = Wrong; auto w = api::make(p); w.run(); }
void bad(Pair<Alias, Wrong> p) { using Alias = Wrong; api::make(p).run(); }`,
  });

  it('reuses the spelling that still identifies the deduced type in the caller', () => {
    expect(callTargets(result())).toEqual(
      ['original', 'reverse', 'shadow', 'stored'].flatMap((name) => [
        [name, 'Function:main.cpp:make#1'],
        [name, 'Method:main.cpp:Widget.run#0'],
      ]),
    );
  });
});

describe('C++ defaulted inner classes in distinct specializations', () => {
  const result = useFixture('cpp-empty-inner-template', {
    'main.cpp': `template<class T> struct Outer { template<class U = int> struct Inner {}; };
struct Widget { void run(); };
struct Other { void run(); };
namespace api {
  Widget make(Outer<int>::Inner<>);
  Other make(Outer<double>::Inner<>);
}
void first(Outer<int>::Inner<> p) { api::make(p).run(); }
void second(Outer<double>::Inner<> p) { api::make(p).run(); }
void temp() { api::make(Outer<int>::Inner<>{}).run(); }
void bad(Outer<float>::Inner<> p) { api::make(p).run(); }`,
  });

  it('distinguishes the enclosing argument even with an empty terminal list', () => {
    const id = (type: string) =>
      `Function:main.cpp:make#1~${type}~shape:Outer::Inner:none:value:0:` +
      encodeURIComponent(type);
    const intFactory = id('Outer<int>::Inner<>');
    expect(callTargets(result())).toEqual([
      ['first', intFactory],
      ['first', 'Method:main.cpp:Widget.run#0'],
      ['second', id('Outer<double>::Inner<>')],
      ['second', 'Method:main.cpp:Other.run#0'],
      ['temp', intFactory],
      ['temp', 'Method:main.cpp:Widget.run#0'],
    ]);
  });
});

describe('C++ defaults split over template declarations', () => {
  const result = useFixture('cpp-inherited-concrete-defaults', {
    'main.cpp': `struct Widget { void run(); };
struct Wrong { void run(); };
namespace api {
  using Value = Widget;
  template<class T, class U = double> void f();
  template<class T = int, class U> void f();
  template<class T, class U = Value> U make();
  template<class X = int, class Y> Y make();
  template<class A, class B> B make() { return {}; }
  template<class T, class U = T*> U get();
  template<class X = Widget, class Y> Y get();
  template<class A, class B> B get() { return {}; }
}
using Value = Wrong;
void both() { api::f(); }
void empty() { api::make<>().run(); }
void first() { api::make().run(); }
void pointer() { api::get()->run(); }
void supplied() { api::make<int, Wrong>().run(); }
void bad() { api::f<1>(); }`,
  });

  it('merges fixed and compound defaults and retains each declaration scope', () => {
    const make = 'Function:main.cpp:make#0~c:1jplgs0';
    const run = 'Method:main.cpp:Widget.run#0';
    expect(callTargets(result())).toEqual([
      ['both', 'Function:main.cpp:f#0'],
      ['empty', make],
      ['empty', run],
      ['first', make],
      ['first', run],
      ['pointer', 'Function:main.cpp:get#0~c:1jplgs0'],
      ['pointer', run],
      ['supplied', make],
      ['supplied', 'Method:main.cpp:Wrong.run#0'],
    ]);
  });
});

describe('C++ equivalent enclosing specialization arguments', () => {
  const result = useFixture('cpp-enclosing-specializations', {
    'main.cpp': `struct unsignedint {};
template<class T> struct Outer { struct X {}; };
template<class T> struct Box {};
template<> struct Box<Outer<unsigned int>::X> { void run(); };
template<class T> struct Tag {};
template<> struct Tag<Outer<unsignedint>::X> { void run(); };
using Handle = Box<Outer<unsigned>::X>;
using Other = Box<Outer<int>::X>;
struct Child : Handle {};
struct Wrong : Other {};
void inherited(Child& b) { b.run(); }
void aliased(Handle& b) { b.run(); }
void first(Box<Outer<unsigned int>::X>& b) { b.run(); }
void second(Box<Outer<unsigned>::X>& b) { b.run(); }
void named(Tag<Outer<unsignedint>::X>& t) { t.run(); }
void badSigned(Box<Outer<int>::X>& b) { b.run(); }
void badName(Box<Outer<unsignedint>::X>& b) { b.run(); }
void badOuter(Wrong& b) { b.run(); }
void badNumber(Tag<Outer<unsigned int>::X>& t) { t.run(); }`,
  });

  it('preserves the boundary between fundamental specifiers in a qualified pattern', () => {
    const run = 'Method:main.cpp:Box<Outer<unsigned int>::X>.run#0';
    expect(callTargets(result())).toEqual([
      ['aliased', run],
      ['first', run],
      ['inherited', run],
      ['named', 'Method:main.cpp:Tag<Outer<unsignedint>::X>.run#0'],
      ['second', run],
    ]);
  });
});

describe('C++ specializations with adjacent type names', () => {
  const result = useFixture('cpp-specialization-identity', {
    'main.cpp': `struct unsignedint {};
template<class T> struct Outer { struct X {}; };
template<class T> struct Box {};
template<> struct Box<Outer<unsigned int>::X> { void number(); };
template<> struct Box<Outer<unsignedint>::X> { void named(); };
using Number = Box<Outer<unsigned>::X>;
using Named = Box<Outer<unsignedint>::X>;
struct First : Number {};
struct Second : Named {};
void first(First& x) { x.number(); }
void second(Second& x) { x.named(); }
void badFirst(First& x) { x.named(); }
void badSecond(Second& x) { x.number(); }`,
  });

  it('keeps both base IDs and the methods inherited from each specialization distinct', () => {
    expect(
      getRelationships(result(), 'EXTENDS')
        .map(({ source, rel }) => [source, rel.targetId])
        .sort(),
    ).toEqual([
      ['First', 'Struct:main.cpp:Box~Outer<unsigned int>::X'],
      ['Second', 'Struct:main.cpp:Box~Outer<unsignedint>::X'],
    ]);
    expect(callTargets(result())).toEqual([
      ['first', 'Method:main.cpp:Box<Outer<unsigned int>::X>.number#0'],
      ['second', 'Method:main.cpp:Box<Outer<unsignedint>::X>.named#0'],
    ]);
  });
});

describe('C++ types nested in distinct specializations', () => {
  const result = useFixture('cpp-nested-specialization-identity', {
    'main.cpp': `struct unsignedint {};
template<class T> struct Outer {};
template<> struct Outer<unsigned int> { struct X { void number(); }; };
template<> struct Outer<unsignedint> { struct X { void named(); }; };
using One = Outer<unsigned int>::X;
using Two = Outer<unsignedint>::X;
struct A : One {};
struct B : Two {};
void first(One& a) { a.number(); }
void second(Two& b) { b.named(); }
void third(A& a) { a.number(); }
void fourth(B& b) { b.named(); }
void badFirst(One& a) { a.named(); }
void badSecond(Two& b) { b.number(); }
void badThird(A& a) { a.named(); }
void badFourth(B& b) { b.number(); }`,
  });

  it('uses the outer specialization for both nested bases and their methods', () => {
    expect(
      getRelationships(result(), 'EXTENDS')
        .map(({ source, rel }) => [source, rel.targetId])
        .sort(),
    ).toEqual([
      ['A', 'Struct:main.cpp:Outer<unsigned int>.X'],
      ['B', 'Struct:main.cpp:Outer<unsignedint>.X'],
    ]);
    const number = 'Method:main.cpp:Outer<unsigned int>.X.number#0';
    const named = 'Method:main.cpp:Outer<unsignedint>.X.named#0';
    expect(callTargets(result())).toEqual([
      ['first', number],
      ['fourth', named],
      ['second', named],
      ['third', number],
    ]);
  });
});

describe('C++ comparisons inside alias arguments', () => {
  const result = useFixture('cpp-alias-greater-dot', {
    'main.cpp': `template<bool T> struct Base { void hit(); };
template<bool U> using Handle = Base<U>;
void first(Handle<(2>.5)>& a) { a.hit(); }
void second(Handle<(2 > .5)>& b) { b.hit(); }
void bad(Handle<(2>.5)>& c) { c.miss(); }`,
  });

  it('does not treat a decimal point as a separator after an enclosing specialization', () => {
    const hit = 'Method:main.cpp:Base.hit#0';
    expect(callTargets(result())).toEqual([
      ['first', hit],
      ['second', hit],
    ]);
  });
});

describe('C++ partial specializations with nested arguments', () => {
  const result = useFixture('cpp-partial-nested-arguments', {
    'main.cpp': `template<class T> struct Outer { struct X {}; };
template<class T, class U> struct Box {};
template<class U> struct Box<Outer<unsigned int>::X, U*> {
  void run(U);
  void run(double);
  void take(U);
};
using Handle = Box<Outer<unsigned>::X, int*>;
struct Child : Handle {};
void first(Handle& h) { h.run(1); }
void second(Handle& h) { h.run(1.0); }
void direct(Box<Outer<unsigned int>::X, int*>& h) { h.take(1); }
void inherited(Child& h) { h.take(1); }
void qualified(Handle& h) { h.Handle::take(1); }
void badAlias(Handle& h, const char* p) { h.take(p); }
void badDirect(Box<Outer<unsigned>::X, int*>& h, int* p) { h.take(p); }
void badQualified(Handle& h, int* p) { h.Handle::take(p); }
void badChild(Child& h, int* p) { h.take(p); }`,
  });

  it('deduces U before checking calls and ranking competing overloads', () => {
    const owner = 'Method:main.cpp:Box<Outer<unsigned int>::X, U*>';
    expect(callTargets(result())).toEqual([
      ['direct', owner + '.take#1'],
      ['first', owner + '.run#1~U~c:75alez'],
      ['inherited', owner + '.take#1'],
      ['qualified', owner + '.take#1'],
      ['second', owner + '.run#1~double~c:1026u4m'],
    ]);
  });
});

describe('C++ nested arguments in a specialized enclosing class', () => {
  const result = useFixture('cpp-nested-argument-owner', {
    'main.cpp': `template<class T> struct Outer { struct X {}; };
template<> struct Outer<unsigned int> { using X = int; };
template<class T> struct Box { void fallback(); };
template<> struct Box<Outer<unsigned int>::X> { void run(); };
using Handle = Box<Outer<unsigned>::X>;
struct Child : Handle {};
using Wrong = Box<Outer<int>::X>;
struct Other : Wrong {};
void first(Child& b) { b.run(); }
void second(Other& b) { b.fallback(); }
void badWrong(Other& b) { b.run(); }`,
  });

  it('looks up X on the selected owner and keeps its primary separate', () => {
    expect(callTargets(result())).toEqual([
      ['first', 'Method:main.cpp:Box<Outer<unsigned int>::X>.run#0'],
      ['second', 'Method:main.cpp:Box.fallback#0'],
    ]);
  });
});

describe('C++ Unicode identifiers beginning with value keywords', () => {
  const result = useFixture('cpp-keyword-continuation', {
    'main.cpp': `struct trueÉ { void run(); };
struct sizeofΩ { void run(); };
namespace api { template<class T> T make(); }
template<class T> struct Box { void take(T); };
using Handle = Box<trueÉ>;
struct Child : Handle {};
void first() { api::make<trueÉ>().run(); }
void second() { api::make<sizeofΩ>().run(); }
void inherited(Child& b, trueÉ t) { b.take(t); }
void badType(Child& b, sizeofΩ x) { b.take(x); }
void badValue() { api::make<true>(); }
void badSize() { api::make<sizeof(int)>(); }`,
  });

  it('accepts type names in both aliases and explicit function arguments', () => {
    expect(callTargets(result())).toEqual([
      ['first', factory],
      ['first', 'Method:main.cpp:trueÉ.run#0'],
      ['inherited', 'Method:main.cpp:Box.take#1'],
      ['second', factory],
      ['second', 'Method:main.cpp:sizeofΩ.run#0'],
    ]);
  });
});

describe('C++ equivalent template return types', () => {
  const result = useFixture('cpp-equivalent-template-returns', {
    'main.cpp': `namespace api {
  template<class T> int f();
  template<class T> signed int f() { return 0; }
  template<class T = int> long int* g();
  template<class T> long signed* g() { return nullptr; }
}
void first() { api::f<int>(); }
void second() { api::g<int>(); }
void defaults() { api::g(); }`,
  });

  it('coalesces redeclarations for both graph identity and callable lookup', () => {
    const targets = [...result().graph.iterNodes()]
      .map((node) => node.id)
      .filter((id) => /^Function:main\.cpp:[fg]#/.test(id))
      .sort();
    expect(targets).toEqual(['Function:main.cpp:f#0~c:16619u1', 'Function:main.cpp:g#0~c:16619u1']);
    expect(callTargets(result())).toEqual([
      ['defaults', 'Function:main.cpp:g#0'],
      ['first', 'Function:main.cpp:f#0'],
      ['second', 'Function:main.cpp:g#0'],
    ]);
  });
});

describe('C++ qualified double-pointer prototypes', () => {
  const result = useFixture('cpp-qualified-pointer-returns', {
    'main.cpp': `namespace api {
  int * const *inner(), ** const outer();
  int * volatile *middle();
  int * const *defined() { return nullptr; }
  int * const &ref();
  int * const **triple(), **object;
  int ** volatile **deep() { return nullptr; }
}
void first() { api::inner(); }
void second() { api::outer(); }
void third() { api::middle(); }
void fourth() { api::triple(); }
void fifth() { api::deep(); }`,
  });

  it('attaches each qualifier to the pointer that declares it', () => {
    const functions = [...result().graph.iterNodes()]
      .filter((node) => node.label === 'Function' && node.properties.returnType !== 'void')
      .map(({ id, properties }) => [id, properties.returnType])
      .sort();
    expect(functions).toEqual([
      ['Function:main.cpp:deep#0', 'int** volatile**'],
      ['Function:main.cpp:defined#0', 'int* const*'],
      ['Function:main.cpp:inner#0', 'int* const*'],
      ['Function:main.cpp:middle#0', 'int* volatile*'],
      ['Function:main.cpp:outer#0', 'int** const'],
      ['Function:main.cpp:ref#0', 'int* const&'],
      ['Function:main.cpp:triple#0', 'int* const**'],
    ]);
    expect(callTargets(result())).toEqual([
      ['fifth', 'Function:main.cpp:deep#0'],
      ['first', 'Function:main.cpp:inner#0'],
      ['fourth', 'Function:main.cpp:triple#0'],
      ['second', 'Function:main.cpp:outer#0'],
      ['third', 'Function:main.cpp:middle#0'],
    ]);
  });
});

describe('C++ distinct template return types', () => {
  const result = useFixture('cpp-different-template-returns', {
    'main.cpp': `struct Widget { void run(); };
struct Wrong { void run(); };
namespace api {
  template<class T = Widget> T make();
  template<class U> Wrong make() { return {}; }
  template<class T> long f() { return 0; }
  template<class T = int> T f();
}
void deduced() { api::make().run(); }
void empty() { api::make<>().run(); }
void integer() { api::f<>(); }
void bad() { api::make<Widget>().run(); }
void badInt() { api::f<int>(); }`,
  });

  it('keeps the default on its own template and rejects ambiguous calls', () => {
    const make = 'Function:main.cpp:make#0~return:T~c:16619u1';
    expect(callTargets(result())).toEqual([
      ['deduced', make],
      ['deduced', 'Method:main.cpp:Widget.run#0'],
      ['empty', make],
      ['empty', 'Method:main.cpp:Widget.run#0'],
      ['integer', 'Function:main.cpp:f#0~return:T~c:16619u1'],
    ]);
    const overloads = [...result().graph.iterNodes()]
      .filter((node) => node.id.startsWith('Function:main.cpp:f#'))
      .map((node) => node.properties.returnType)
      .sort();
    expect(overloads).toEqual(['T', 'long']);
  });
});

describe('C++ multiple pointer-returning prototypes in a declaration', () => {
  const result = useFixture('cpp-multi-pointer-declarators', {
    'main.cpp': `namespace api { int **first(int), **second(double, double); }
void one() { api::first(1); }
void two() { api::second(1., 2.); }
void bad() { api::second(1); }`,
  });

  it('uses the parameter list of the matched function declarator', () => {
    expect(callTargets(result())).toEqual([
      ['one', 'Function:main.cpp:first#1'],
      ['two', 'Function:main.cpp:second#2'],
    ]);
    const second = [...result().graph.iterNodes()].find((node) =>
      node.id.startsWith('Function:main.cpp:second#'),
    );
    expect(second?.properties.parameterTypes).toEqual(['double', 'double']);
  });
});

describe('C++ explicit member arguments with template packs', () => {
  const result = useFixture('cpp-member-template-packs', {
    'main.cpp': `struct S {
  template<class... Ts> void f() {}
  template<class T> void fixed() {}
  template<int... Ns> void count() {}
  template<class X, class... Ts> void run(int) {}
};
void first(S& s) { s.f<int, double>(); }
void empty(S& s) { s.f<>(); }
void plain(S& s) { s.f(); }
void prefix(S& s) { s.run<int, double, char>(1); }
void values(S& s) { s.count<1, 2>(); }
void single(S& s) { s.fixed<int>(); }
void excess(S& s) { s.fixed<int, double>(); }
void wrongArity(S& s) { s.f<int, double>(1); }`,
  });

  it('distinguishes a template parameter pack from the function parameter list', () => {
    expect(callTargets(result())).toEqual([
      ['empty', 'Method:main.cpp:S.f#0'],
      ['first', 'Method:main.cpp:S.f#0'],
      ['plain', 'Method:main.cpp:S.f#0'],
      ['prefix', 'Method:main.cpp:S.run#1'],
      ['single', 'Method:main.cpp:S.fixed#0'],
      ['values', 'Method:main.cpp:S.count#0'],
    ]);
  });
});

describe('C++ inherited methods with defaulted partial-specialization arguments', () => {
  const result = useFixture('cpp-alias-partial-defaults', {
    'main.cpp': `struct Token {};
template<class T, class U = int> struct Base;
template<class T> struct Base<T*> { void take(T); void ptr(T*); };
using Parent = Base<Token*>;
struct D : Parent {};
void first(D& d, Token t) { d.take(t); }
void second(D& d, Token* p) { d.ptr(p); }
void named(D& d, Token t) { d.Parent::take(t); }
void qualified(D& d, Token* p) { d.Base<Token*>::ptr(p); }
void badValue(D& d, Token* p) { d.take(p); }
void badPointer(D& d, Token t) { d.ptr(t); }`,
  });

  it('uses the forward-declared primary to complete the pattern and deduce T', () => {
    const take = 'Method:main.cpp:Base<T*>.take#1';
    const ptr = 'Method:main.cpp:Base<T*>.ptr#1';
    expect(callTargets(result())).toEqual([
      ['first', take],
      ['named', take],
      ['qualified', ptr],
      ['second', ptr],
    ]);
    expect(getRelationships(result(), 'EXTENDS').map(({ rel }) => rel.targetId)).toEqual([
      'Struct:main.cpp:Base~T*',
    ]);
  });
});

describe('C++ selection of a partial specialization with a fixed default', () => {
  const result = useFixture('cpp-alias-partial-explicit', {
    'main.cpp': `struct Token {};
template<class T, class U = int> struct Base { void primary(); };
template<class T> struct Base<T*> { void take(T); };
using First = Base<Token*, int>;
using Second = Base<Token*, double>;
struct D : First {};
struct E : Second {};
void first(D& d, Token x) { d.take(x); }
void second(E& e) { e.primary(); }
void badFirst(D& d) { d.primary(); }
void badSecond(E& e, Token x) { e.take(x); }`,
  });

  it('matches an explicit default and keeps a different second argument on the primary', () => {
    expect(callTargets(result())).toEqual([
      ['first', 'Method:main.cpp:Base<T*>.take#1'],
      ['second', 'Method:main.cpp:Base.primary#0'],
    ]);
  });
});

describe('C++ identifiers in enclosing specializations', () => {
  const result = useFixture('cpp-nested-source-spellings', {
    'main.cpp': `struct User {};
struct constUser {};
template<class T> struct Outer { template<class> struct Wrap {}; };
namespace api {
  void take(Outer<constUser>::Wrap<int>);
  void take(Outer<const User>::Wrap<int>);
  template<class T> void call(Outer<constUser>::Wrap<T>);
}
void first(Outer<constUser>::Wrap<int> w) { api::take(w); }
void second(Outer<const User>::Wrap<int> w) { api::take(w); }
void valid(Outer<constUser>::Wrap<int> w) { api::call(w); }
void exact(Outer<constUser>::Wrap<int> w) { api::call<int>(w); }
void mismatch(Outer<constUser>::Wrap<double> w) { api::call<int>(w); }
void wrong(Outer<const User>::Wrap<int> w) { api::call(w); }`,
  });

  it('keeps a cv-prefixed identifier distinct from a qualified type in source', () => {
    expect(callTargets(result())).toEqual([
      ['exact', 'Function:main.cpp:call#1'],
      ['first', 'Function:main.cpp:take#1~Outer<constUser>::Wrap<int>'],
      ['second', 'Function:main.cpp:take#1~Outer<const User>::Wrap<int>'],
      ['valid', 'Function:main.cpp:call#1'],
    ]);
  });
});

describe('C++ template returns containing literals', () => {
  const result = useFixture('cpp-template-literal-returns', {
    'main.cpp': `template<class T, char C> struct Box { void run(); };
namespace api {
  template<class T = int> Box<T, 'T'> make();
  template<class U> Box<U, 'T'> make() { return {}; }
  template<class T> Box<T, 'T'> choose();
  template<class U> Box<U, 'U'> choose() { return {}; }
}
void first() { api::make<int>(); }
void second() { api::make(); }
void chain() { api::make<int>().run(); }
void stored() { auto value = api::make(); value.run(); }
void ambiguous() { api::choose<int>(); }`,
  });

  it('renames template slots outside literal text and preserves distinct literals', () => {
    const body = 'Function:main.cpp:make#0~c:1026u4m';
    expect(callTargets(result())).toEqual([
      ['chain', body],
      ['chain', 'Method:main.cpp:Box.run#0'],
      ['first', body],
      ['second', body],
      ['stored', body],
      ['stored', 'Method:main.cpp:Box.run#0'],
    ]);
  });
});

describe('C++ namespaces with double-pointer prototypes', () => {
  const result = useFixture('cpp-pointer-namespace-identity', {
    'main.cpp': `namespace a { int **f(), **g(double); }
namespace b { int **f(), **g(double); }
void first() { a::f(); }
void second() { b::f(); }
void third() { a::g(1.0); }
void fourth() { b::g(1.0); }
void bad() { a::g(); }`,
  });

  it('distinguishes both declarators by namespace and applies their own arity', () => {
    expect(callTargets(result())).toEqual([
      ['first', 'Function:main.cpp:f#0~namespace:a'],
      ['fourth', 'Function:main.cpp:g#1~double~namespace:b'],
      ['second', 'Function:main.cpp:f#0~namespace:b'],
      ['third', 'Function:main.cpp:g#1~double~namespace:a'],
    ]);
  });
});

describe('C++ double-pointer prototypes on the same line', () => {
  const result = useFixture('cpp-pointer-prototype-columns', {
    'api.h': 'namespace a { int **f(); } namespace b { int **f(); }',
    'main.cpp': `#include "api.h"
void first() { a::f(); }
void second() { b::f(); }`,
  });

  it('uses the exact declarator column to distinguish same-line prototypes', () => {
    expect(callTargets(result())).toEqual([
      ['first', 'Function:api.h:f#0~namespace:a'],
      ['second', 'Function:api.h:f#0~namespace:b'],
    ]);
  });
});

describe('C++ template defaults split over Unicode parameter lists', () => {
  const result = useFixture('cpp-aliased-unicode-defaults', {
    'main.cpp': `namespace api {
  template<class α, class β = double> void f();
  template<class γ = int, class δ> void f();
}
void both() { api::f(); }
void empty() { api::f<>(); }
void all() { api::f<int, double>(); }
void wrong() { api::f<1>(); }`,
  });

  it('merges the captured slots before checking a zero-argument call', () => {
    const f = 'Function:main.cpp:f#0~c:gwhu58';
    expect(callTargets(result())).toEqual([
      ['all', f],
      ['both', f],
      ['empty', f],
    ]);
  });
});

describe('C++ completed forward declarations of class templates', () => {
  const result = useFixture('cpp-completed-class-template', {
    'fwd.hpp': 'template<class T> struct Outer;',
    'main.cpp': `#include "fwd.hpp"
template<class T> struct Base;
template<class T> struct Base { void read(); };
template<class U> struct Outer { void visit(); };
template<class U> struct Outer;
using A = Base<int>;
using B = Outer<double>;
struct D : A, B {};
void one(D& d) { d.read(); }
void two(D& d) { d.visit(); }
void three(Base<int>& b) { b.read(); }
void other(D& d) { d.Outer<int>::visit(); }`,
  });

  it('finds the definition despite repeated declarations in both files', () => {
    expect(callTargets(result())).toEqual([
      ['one', 'Method:main.cpp:Base.read#0'],
      ['three', 'Method:main.cpp:Base.read#0'],
      ['two', 'Method:main.cpp:Outer.visit#0'],
    ]);
  });
});

describe('C++ fields with a forward-declared template and an included definition', () => {
  const result = useFixture('cpp-template-primary-fields', {
    'vec.hpp': `template<class U> struct Vec { void save() {} };
template<> struct Vec<bool> { void save() {} };`,
    'main.cpp': `template<class T = int> struct Vec;
#include "vec.hpp"
struct Store {
  Vec<int> primary;
  Vec<bool> specialized;
  void first() { primary.save(); }
  void second() { specialized.save(); }
};`,
  });

  it('uses the definition for the primary and keeps the exact specialization', () => {
    expect(callTargets(result())).toEqual([
      ['first', 'Method:vec.hpp:Vec.save#0'],
      ['second', 'Method:vec.hpp:Vec<bool>.save#0'],
    ]);
  });
});

describe('C++ template fields with separate declaration and definition headers', () => {
  const result = useFixture('cpp-template-field-headers', {
    'fwd.hpp': 'template<class T> struct Vec;',
    'vec.hpp': `template<class T> struct Vec { void save() {} };
template<> struct Vec<bool> { void save() {} };
template<class U> struct Vec<U*> { void save() {} };`,
    'main.cpp': `#include "fwd.hpp"
#include "vec.hpp"
struct Store {
  Vec<int> primary;
  Vec<bool> exact;
  Vec<char*> partial;
  void first() { primary.save(); }
  void second() { exact.save(); }
  void third() { partial.save(); }
};`,
  });

  it('checks the specialization index before using the primary definition', () => {
    expect(callTargets(result())).toEqual([
      ['first', 'Method:vec.hpp:Vec.save#0'],
      ['second', 'Method:vec.hpp:Vec<bool>.save#0'],
      ['third', 'Method:vec.hpp:Vec<U*>.save#0'],
    ]);
  });
});

describe('C++ abbreviated and conditional member packs', () => {
  const result = useFixture('cpp-template-pack-member-kinds', {
    'main.cpp': `struct S {
#if 1
  template<class... Ts> void f();
#endif
  template<class T> void g(T, auto... args);
  template<class T> void fixed(T, ...);
  template<int... Is> void values();
};
void ok(S& s) { s.f<int, double>(); }
void invented(S& s) { s.g<int, double>(1, 2.0); }
void control(S& s) { s.fixed<int>(1, 2.0); }
void over(S& s) { s.fixed<int, double>(1, 2.0); }
void wrong(S& s) { s.f<1, 2>(); }
void invalid(S& s) { s.values<int, double>(); }`,
  });

  it('checks the kind of a pack and retains invented template parameters', () => {
    expect(callTargets(result())).toEqual([
      ['control', 'Method:main.cpp:S.fixed'],
      ['invented', 'Method:main.cpp:S.g'],
      ['ok', 'Method:main.cpp:S.f#0'],
    ]);
  });
});

describe('C++ double-pointer prototypes followed by definitions', () => {
  const result = useFixture('cpp-pointer-redeclarations', {
    'main.cpp': `namespace a { int **f(); }
namespace b { int **f(); }
namespace a { int **f() { return nullptr; } }
namespace b { int **f() { return nullptr; } }
int **f();
void first() { a::f(); }
void second() { b::f(); }
void third() { ::f(); }`,
  });

  it('keeps the second declaration linked to its own namespace', () => {
    expect(callTargets(result())).toEqual([
      ['first', 'Function:main.cpp:f#0~namespace:a'],
      ['second', 'Function:main.cpp:f#0~namespace:b'],
      ['third', 'Function:main.cpp:f#0'],
    ]);
  });
});

describe('C++ completed primary with earlier defaults', () => {
  const result = useFixture('cpp-partial-earlier-default', {
    'main.cpp': `struct Token {};
template<class T, class U = int> struct Base;
template<class X, class Y> struct Base { void other(Y); };
template<class A> struct Base<A*> { void take(A); };
using Parent = Base<Token*>;
using Fallback = Base<Token>;
struct D : Parent {};
struct E : Fallback {};
void first(D& d, Token t) { d.take(t); }
void second(D& d, Token t) { d.Base<Token*>::take(t); }
void fallback(E& e) { e.other(1); }
void bad(D& d) { d.other(1); }`,
  });

  it('completes both specializations without introducing another class', () => {
    expect(callTargets(result())).toEqual([
      ['fallback', 'Method:main.cpp:Base.other#1'],
      ['first', 'Method:main.cpp:Base<A*>.take#1'],
      ['second', 'Method:main.cpp:Base<A*>.take#1'],
    ]);
  });
});

describe('C++ terminal arguments under a fixed enclosing specialization', () => {
  const result = useFixture('cpp-nested-fixed-terminal', {
    'main.cpp': `template<class T> struct Outer { template<class> struct Wrap {}; };
namespace api {
 void take(Outer<int>::Wrap<int>);
 void take(Outer<int>::Wrap<double>);
}
void first(Outer<int>::Wrap<int> w) { api::take(w); }
void second(Outer<int>::Wrap<double> w) { api::take(w); }
void badOther(Outer<int>::Wrap<char> w) { api::take(w); }`,
  });

  it('selects the exact terminal argument and rejects other built-in types', () => {
    expect(callTargets(result())).toEqual([
      ['first', 'Function:main.cpp:take#1~Outer<int>::Wrap<int>'],
      ['second', 'Function:main.cpp:take#1~Outer<int>::Wrap<double>'],
    ]);
  });
});

describe('C++ equivalent fundamental spellings', () => {
  const result = useFixture('cpp-review-reordered', {
    'main.cpp': `template<class T, class U> struct Pair {};
namespace api { template<class T> void take(Pair<T, long>); }
void first(Pair<int, int long> p) { api::take(p); }
void second(Pair<int, int signed long> p) { api::take(p); }
void control(Pair<int, signed long int> p) { api::take(p); }
void badWidth(Pair<int, long long> p) { api::take(p); }`,
  });

  it('keeps equivalent fixed slots and rejects a different width', () => {
    const take = 'Function:main.cpp:take#1';
    expect(callTargets(result())).toEqual([
      ['control', take],
      ['first', take],
      ['second', take],
    ]);
  });
});

describe('C++ explicit factory arguments that start with const', () => {
  const result = useFixture('cpp-review-factory-choice', {
    'main.cpp': `struct Widget {};
struct constWidget {};
template<class T> struct Box { void run(); };
template<> struct Box<constWidget> { void pick(); };
namespace api { template<class T> Box<T> make(); }
void first() { api::make<constWidget>().pick(); }
void control() { api::make<const Widget>().run(); }
void stored() { auto x=api::make<constWidget>(); x.pick(); }
void badType() { api::make<constWidget>().run(); }`,
  });

  it('selects the specialization for the identifier and the primary for the qualifier', () => {
    const make = 'Function:main.cpp:make#0';
    const pick = 'Method:main.cpp:Box<constWidget>.pick#0';
    expect(callTargets(result())).toEqual([
      ['badType', make],
      ['control', make],
      ['control', 'Method:main.cpp:Box.run#0'],
      ['first', make],
      ['first', pick],
      ['stored', make],
      ['stored', pick],
    ]);
  });
});

describe('C++ factory results with a specifier next to a Unicode letter', () => {
  const result = useFixture('cpp-factory-identifier', {
    'main.cpp': `struct É { void wrong(); };
struct constÉ { void run(); };
namespace api { template<class T> T make(); }
void first() { api::make<constÉ>().run(); }
void stored() { auto x=api::make<constÉ>(); x.run(); }
void control() { api::make<É>().wrong(); }
void badType() { api::make<constÉ>().wrong(); }`,
  });

  it('keeps the complete identifier for chained and stored values', () => {
    const make = 'Function:main.cpp:make#0';
    const run = 'Method:main.cpp:constÉ.run#0';
    expect(callTargets(result())).toEqual([
      ['badType', make],
      ['control', make],
      ['control', 'Method:main.cpp:É.wrong#0'],
      ['first', make],
      ['first', run],
      ['stored', make],
      ['stored', run],
    ]);
  });
});

describe('C++ non-type parameters in factory return types', () => {
  const result = useFixture('cpp-review-non-type', {
    'main.cpp': `template<int I> struct Array { void run(); };
namespace api {
 template<int N> Array<N> make();
 template<int M> Array<M> make() { return {}; }
 template<int N> Array<N> choose();
 template<int M> Array<3> choose();
}
void badAmbiguous() { api::choose<2>(); }
void first() { api::make<2>(); }
void chain() { api::make<2>().run(); }
void badType() { api::make<int>(); }`,
  });

  it('links a renamed non-type slot to the definition and keeps distinct returns ambiguous', () => {
    const body = 'Function:main.cpp:make#0~c:futlg6';
    expect(callTargets(result())).toEqual([
      ['chain', body],
      ['chain', 'Method:main.cpp:Array.run#0'],
      ['first', body],
    ]);
  });
});

describe('C++ interleaved type and value parameters', () => {
  const result = useFixture('cpp-review-mixed', {
    'main.cpp': `template<class U, int I> struct Array { void run(); };
namespace api {
 template<class T, int N> Array<T,N> make();
 template<class V, int M> Array<V,M> make() { return {}; }
}
void first() { api::make<int,2>(); }
void chain() { api::make<int,2>().run(); }
void badType() { api::make<int,int>(); }`,
  });

  it('uses the original position of each parameter in the return type', () => {
    const body = 'Function:main.cpp:make#0~c:7qc6ek';
    expect(callTargets(result())).toEqual([
      ['chain', body],
      ['chain', 'Method:main.cpp:Array.run#0'],
      ['first', body],
    ]);
  });
});

describe('C++ static double-pointer prototypes', () => {
  const result = useFixture('cpp-review-storage', {
    'main.cpp': `struct Widget {};
namespace api { static Widget** make(), **alt(int); Widget** external(); }
void first() { api::make(); }
void second() { api::alt(1); }
void control() { api::external(); }
void badShape() { api::make(1); }`,
  });

  it('keeps storage from the declaration and types from each declarator', () => {
    const functions = [...result().graph.iterNodes()]
      .filter((node) => node.label === 'Function' && node.properties.returnType === 'Widget**')
      .map(({ id, properties }) => [id, properties.isStatic])
      .sort();
    expect(functions).toEqual([
      ['Function:main.cpp:alt#1~int', true],
      ['Function:main.cpp:external#0', false],
      ['Function:main.cpp:make#0', true],
    ]);
    expect(callTargets(result())).toEqual([
      ['control', 'Function:main.cpp:external#0'],
      ['first', 'Function:main.cpp:make#0'],
      ['second', 'Function:main.cpp:alt#1'],
    ]);
  });
});

describe('C++ unnamed namespace class and a global forward', () => {
  const result = useFixture('cpp-unnamed-class-forward', {
    'main.cpp': `template<class T = int> struct X;
namespace {
 template<class U> struct X { void run(); };
 using Local = X<int>;
 struct Child : Local {};
 void badLocal() { X<> value; value.run(); }
}
void first() { Child c; c.run(); }
void badMissing(Child& c) { c.other(); }`,
  });

  it('attaches the base and its method to the local class without the global default', () => {
    expect(callTargets(result())).toEqual([['first', 'Method:main.cpp:@anon1.X.run#0']]);
    expect(
      getRelationships(result(), 'EXTENDS').map(({ rel }) => [rel.sourceId, rel.targetId]),
    ).toEqual([['Struct:main.cpp:@anon1.Child', 'Struct:main.cpp:@anon1.X']]);
  });
});

describe('C++ qualified access into an unnamed namespace', () => {
  const result = useFixture('cpp-unnamed-outer', {
    'main.cpp': `namespace outer {
 template<class T = int> struct X;
 namespace {
   template<class U> struct X { void run(U); };
   using Local = X<int>;
   struct D : Local {};
   void badInner() { X<> x; x.run(1); }
 }
}
void first() { outer::D d; d.run(1); }
void second() { ::outer::D d; d.run(1); }`,
  });

  it('uses the enclosing name for lookup and the anonymous block for graph identity', () => {
    const run = 'Method:main.cpp:outer.@anon1.X.run#1';
    expect(callTargets(result())).toEqual([
      ['first', run],
      ['second', run],
    ]);
    expect(
      getRelationships(result(), 'EXTENDS').map(({ rel }) => [rel.sourceId, rel.targetId]),
    ).toEqual([['Struct:main.cpp:outer.@anon1.D', 'Struct:main.cpp:outer.@anon1.X']]);
  });
});

describe('C++ factory defaults that start with const', () => {
  const result = useFixture('cpp-factory-default-identifier', {
    'main.cpp': `struct constWidget {};
struct Widget {};
template<class T> struct Box { void run(); };
template<> struct Box<constWidget> { void pick(); };
namespace api { template<class T = constWidget> Box<T> make(); }
void first() { api::make<>().pick(); }
void second() { api::make<constWidget>().pick(); }
void control() { api::make<const Widget>().run(); }
void badType() { api::make<>().run(); }`,
  });

  it('keeps the identifier intact through default substitution', () => {
    const make = 'Function:main.cpp:make#0';
    const pick = 'Method:main.cpp:Box<constWidget>.pick#0';
    expect(callTargets(result())).toEqual([
      ['badType', make],
      ['control', make],
      ['control', 'Method:main.cpp:Box.run#0'],
      ['first', make],
      ['first', pick],
      ['second', make],
      ['second', pick],
    ]);
  });
});

describe('C++ defaults distributed over several forwards', () => {
  const result = useFixture('cpp-class-split-defaults', {
    'main.cpp': `template<class T, class V = int*> struct X;
template<class T = long, class V> struct X;
template<class A, class B> struct X { void run(A,B); };
using Alias=X<>;
struct D: Alias {};
void first(D& d, int* p) { d.run(1L,p); }
void badInt(D& d) { d.run(1L,3); }`,
  });

  it('combines defaults by position even after the parameter names change', () => {
    expect(callTargets(result())).toEqual([['first', 'Method:main.cpp:X.run#2']]);
    expect(getRelationships(result(), 'EXTENDS').map(({ rel }) => rel.targetId)).toEqual([
      'Struct:main.cpp:X',
    ]);
  });
});

describe('C++ pointer defaults on a forward declaration', () => {
  const result = useFixture('cpp-review-pointer', {
    'main.cpp': `template<class T = int*> struct X;
template<class T> struct X { void run(T); };
using A = X<>;
struct Child : A {};
void first(Child& c, int* p) { c.run(p); }
void control(X<int*>& c, int* p) { c.run(p); }
void badInt(Child& c) { c.run(7); }`,
  });

  it('finds the base through X<> and checks the inherited parameter', () => {
    const run = 'Method:main.cpp:X.run#1';
    expect(callTargets(result())).toEqual([
      ['control', run],
      ['first', run],
    ]);
    expect(getRelationships(result(), 'EXTENDS').map(({ rel }) => rel.targetId)).toEqual([
      'Struct:main.cpp:X',
    ]);
  });
});

describe('C++ unqualified nullary template factories', () => {
  const result = useFixture('cpp-nullary-unqualified-factories', {
    'main.cpp': `struct Widget { void run(); };
struct Other { void run(); };
template<class T = Widget> T* make();
void direct() { make<Widget>()->run(); }
void empty() { make<>()->run(); }
void omitted() { make()->run(); }
void overrideType() { make<Other>()->run(); }
void stored() { auto x = make<Widget>(); x->run(); }
void badDot() { make<Widget>().run(); }`,
  });

  it('applies explicit arguments and defaults at the call without changing stored results', () => {
    const run = 'Method:main.cpp:Widget.run#0';
    expect(callTargets(result())).toEqual([
      ['badDot', factory],
      ['direct', factory],
      ['direct', run],
      ['empty', factory],
      ['empty', run],
      ['omitted', factory],
      ['omitted', run],
      ['overrideType', factory],
      ['overrideType', 'Method:main.cpp:Other.run#0'],
      ['stored', factory],
      ['stored', run],
    ]);
  });
});

describe('C++ unqualified nullary factory ambiguity', () => {
  const result = useFixture('cpp-ambiguous-nullary-factories', {
    'main.cpp': `struct A { void run(); };
struct B { void other(); };
template<class T = A> T* make();
template<class T = B> T* make(int = 0);
void ambiguous() { make()->run(); }
void empty() { make<>()->other(); }`,
  });

  it('requires a unique producer before attaching a chained method', () => {
    expect(callTargets(result())).toEqual([]);
  });
});

describe('C++ dependent direct bases', () => {
  const result = useFixture('cpp-dependent-direct-base', {
    'main.cpp': `template<class T> struct Base { void run(T); };
template<class T> struct Box : Base<T> { void go(T x) { this->run(x); } };
template<class T> void unknown(Box<T>& b, T x) { b.run(x); }
void good(Box<int>& b) { b.run(1); }
void bad(Box<int>& b, int* p) { b.run(p); }`,
  });

  it('checks fixed arguments while keeping calls in the uninstantiated template', () => {
    const run = 'Method:main.cpp:Base.run#1';
    expect(callTargets(result())).toEqual([
      ['go', run],
      ['good', run],
      ['unknown', run],
    ]);
  });
});

describe('C++ invisible namespace aliases in direct bases', () => {
  const result = useFixture('cpp-invisible-base-alias', {
    'main.cpp': `namespace A { template<class T> struct Base { void read(); }; }
namespace Hidden { namespace chosen = A; }
struct D : chosen::Base<int> {};
void bad(D& d) { d.read(); }`,
  });

  it('does not fall back to a unique leaf from an inaccessible namespace', () => {
    expect(getRelationships(result(), 'EXTENDS')).toHaveLength(0);
    expect(callTargets(result())).toEqual([]);
  });
});

describe('C++ fixed parameters on direct instantiations without aliases', () => {
  const result = useFixture('cpp-direct-pointer-parameters', {
    'main.cpp': `template<class T> struct Box { void run(T); };
void good(Box<int*>& b, int* p) { b.run(p); }
void badValue(Box<int*>& b, int n) { b.run(n); }
void badPointer(Box<int>& b, int* p) { b.run(p); }`,
  });

  it('binds the parameter without requiring an alias elsewhere in the file', () => {
    expect(callTargets(result())).toEqual([['good', 'Method:main.cpp:Box.run#1']]);
  });
});

describe('C++ fixed parameters on primary class templates', () => {
  const result = useFixture('cpp-bound-direct-parameters', {
    'main.cpp': `template<class T> struct Box { void run(T); };
using Alias = Box<int>;
void direct(Box<int>& b) { b.run(1); }
void alias(Alias& b) { b.run(1); }
void convert(Alias& b, short n) { b.run(n); }
void badAlias(Alias& b, int* p) { b.run(p); }
void badDirect(Box<int>& b, int* p) { b.run(p); }`,
  });

  it('checks the substituted parameter and permits a promotion', () => {
    const run = 'Method:main.cpp:Box.run#1';
    expect(callTargets(result())).toEqual([
      ['alias', run],
      ['convert', run],
      ['direct', run],
    ]);
  });
});

describe('C++ fixed parameters on a factory result', () => {
  const result = useFixture('cpp-bound-factory-parameters', {
    'main.cpp': `struct Widget {};
struct constWidget {};
template<class T> struct Box { void run(T); };
namespace api { template<class T> Box<T> make(); }
void first(constWidget w) { api::make<constWidget>().run(w); }
void control(Widget w) { api::make<const Widget>().run(w); }
void badType(Widget w) { api::make<constWidget>().run(w); }`,
  });

  it('keeps the producer call and checks the actual class template argument', () => {
    const run = 'Method:main.cpp:Box.run#1';
    expect(callTargets(result())).toEqual([
      ['badType', factory],
      ['control', factory],
      ['control', run],
      ['first', factory],
      ['first', run],
    ]);
  });
});

describe('C++ class defaults supplied by a forward declaration', () => {
  const result = useFixture('cpp-forward-literal', {
    'main.cpp': `template<int N = 42, class T = int> struct X;
template<int M, class U> struct X { void ordinary(); };
template<> struct X<42, int> { void hit(); };
using A = X<>;
struct D : A {};
void inherited(D& d) { d.hit(); }
void direct(X<>& d) { d.hit(); }
void partial(X<42>& d) { d.hit(); }
void other(X<4>& d) { d.ordinary(); }
void badPrimary(D& d) { d.ordinary(); }
void badValue(X<4>& d) { d.hit(); }`,
  });

  it('matches the same specialization with either or both defaults omitted', () => {
    const hit = 'Method:main.cpp:X<42, int>.hit#0';
    expect(callTargets(result())).toEqual([
      ['direct', hit],
      ['inherited', hit],
      ['other', 'Method:main.cpp:X.ordinary#0'],
      ['partial', hit],
    ]);
    expect(getRelationships(result(), 'EXTENDS').map(({ rel }) => rel.targetId)).toEqual([
      'Struct:main.cpp:X~42,int',
    ]);
  });
});

describe('C++ forward value defaults in direct bases', () => {
  const result = useFixture('cpp-direct-defaulted-base', {
    'main.cpp': `template<int N = 42, class T = int> struct Base;
template<int N, class T> struct Base { void ordinary(); };
template<> struct Base<42, int> { void hit(); };
struct Empty : Base<> {};
struct Short : Base<42> {};
struct Other : Base<4> {};
void one(Empty& d) { d.hit(); }
void two(Short& d) { d.hit(); }
void other(Other& d) { d.ordinary(); }
void bad(Empty& d) { d.ordinary(); }`,
  });

  it('selects the specialization before matching inherited methods', () => {
    const hit = 'Method:main.cpp:Base<42, int>.hit#0';
    expect(callTargets(result())).toEqual([
      ['one', hit],
      ['other', 'Method:main.cpp:Base.ordinary#0'],
      ['two', hit],
    ]);
    const base = 'Struct:main.cpp:Base~42,int';
    expect(
      getRelationships(result(), 'EXTENDS')
        .map(({ source, rel }) => [source, rel.targetId])
        .sort(),
    ).toEqual([
      ['Empty', base],
      ['Other', 'Struct:main.cpp:Base'],
      ['Short', base],
    ]);
  });
});

describe('C++ repeated deduction after an unknown argument', () => {
  const result = useFixture('cpp-partial-deduction-conflict', {
    'main.cpp': `namespace api { template<class T> void f(T,T,T) {} }
void first(int* a) { api::f(a[0], 1, 2); }
void second(int* a) { api::f(1, a[0], 2); }
void third(int* a) { api::f(1, 2, a[0]); }
void badFirst(int* a) { api::f(a[0], 1, 2.0); }
void badSecond(int* a) { api::f(1, a[0], 2.0); }
void badThird(int* a) { api::f(1, 2.0, a[0]); }`,
  });

  it('rejects a known conflict in any pair and keeps consistent candidates', () => {
    const f = 'Function:main.cpp:f#3';
    expect(callTargets(result())).toEqual([
      ['first', f],
      ['second', f],
      ['third', f],
    ]);
  });
});

describe('C++ return aliases on template redeclarations', () => {
  const result = useFixture('cpp-template-return-alias', {
    'main.cpp': `namespace api {
int marker() { return 1; }
using R = int;
template<class T> R f(T, int = 0);
template<class T> int f(T, int) { return marker(); }
}
void shortened() { api::f(1); }
void supplied() { api::f(1, 2); }`,
  });

  it('keeps one callable with the prototype default and the implementation', () => {
    const f = 'Function:main.cpp:f#2';
    expect([...result().graph.iterNodes()].filter((node) => node.id.startsWith(f))).toHaveLength(1);
    expect(callTargets(result())).toEqual([
      ['f', 'Function:main.cpp:marker#0'],
      ['shortened', f],
      ['supplied', f],
    ]);
  });
});

describe('C++ return aliases on qualified and trailing return types', () => {
  const result = useFixture('cpp-template-return-lookup', {
    'main.cpp': `using Count = int;
namespace api { using Value = long; }
namespace api {
template<class T> const Count* first(T, int = 0);
template<class T> const int* first(T, int) { return nullptr; }
template<class T> auto second(T, int = 0) -> Value;
template<class T> long second(T, int) { return 1; }
}
void shortened() { api::first(1); api::second(1); }
void supplied() { api::first(1,2); api::second(1,2); }`,
  });

  it('looks through enclosing and reopened namespaces and preserves the pointer', () => {
    const first = 'Function:main.cpp:first#2';
    const second = 'Function:main.cpp:second#2';
    expect(callTargets(result())).toEqual([
      ['shortened', first],
      ['shortened', second],
      ['supplied', first],
      ['supplied', second],
    ]);
  });
});

describe('C++ return aliases on chained and shadowed declarations', () => {
  const result = useFixture('cpp-template-return-shadowing', {
    'main.cpp': `namespace api {
typedef signed int Base;
using R = Base;
template<class T> R next(T, int = 0);
template<class T> int next(T, int) { return 1; }
template<class R> R choose();
template<class R> int choose();
}
void shortened() { api::next(1); }
void supplied() { api::next(1, 2); }
void ambiguous() { api::choose<double>(); }`,
  });

  it('follows the typedef but never substitutes a template parameter with the same name', () => {
    const next = 'Function:main.cpp:next#2';
    expect(callTargets(result())).toEqual([
      ['shortened', next],
      ['supplied', next],
    ]);
    const choices = [...result().graph.iterNodes()].filter((node) =>
      node.id.startsWith('Function:main.cpp:choose#'),
    );
    expect(choices).toHaveLength(2);
  });
});

describe.each([
  ['direct', 'void take(T); void take(Outer<double>::X);', 'Base<Outer<int>::X>'],
  ['alias', 'void take(Outer<double>::X); void take(T);', 'Alias'],
] as const)('C++ nested types in %s base arguments', (kind, overloads, base) => {
  const result = useFixture('cpp-nested-base-argument-' + kind, {
    'main.cpp': `template<class T> struct Outer { struct X {}; };
template<class T> struct Base { ${overloads} void only(T); };
using Alias = Base<Outer<int>::X>;
struct D : ${base} {};
void first(D& d, Outer<int>::X x) { d.take(x); }
void second(D& d, Outer<double>::X x) { d.take(x); }
void third(D& d, Outer<int>::X x) { d.only(x); }
void badWrong(D& d, Outer<double>::X x) { d.only(x); }
void badOther(D& d, Outer<char>::X x) { d.take(x); }`,
  });

  it('keeps the template arguments on the enclosing type during overload ranking', () => {
    const take = 'Method:main.cpp:Base.take#1';
    expect(callTargets(result())).toEqual([
      ['first', take + '~T~c:132qlr3'],
      [
        'second',
        take + '~Outer<double>::X~shape:Outer::X:none:value:0:Outer%3Cdouble%3E%3A%3AX~c:16619u1',
      ],
      ['third', 'Method:main.cpp:Base.only#1'],
    ]);
  });
});

describe('C++ template redeclarations with differently spelled concrete returns', () => {
  const result = useFixture('cpp-template-concrete-returns', {
    'types.h': `namespace ns { using Result = int; }
struct Traits { typedef int Value; };
using Wide = long;`,
    'main.cpp': `#include "types.h"
namespace api {
template<class T> ns::Result qualified(T, int = 0);
template<class T> int qualified(T, int) { return 0; }
template<class T> Traits::Value member(T, int = 0);
template<class T> int member(T, int) { return 0; }
template<class T> const Wide* included(T, int = 0);
template<class T> const long* included(T, int) { return nullptr; }
}
void shortened() { api::qualified(1); api::member(1); api::included(1); }
void supplied() { api::qualified(1, 2); api::member(1, 2); api::included(1, 2); }`,
  });

  it('keeps one callable, since no call can select a template by a concrete return', () => {
    const names = ['included', 'member', 'qualified'];
    const targets = names.map((name) => `Function:main.cpp:${name}#2`);
    const nodes = [...result().graph.iterNodes()].map((node) => node.id.split('~')[0]);
    expect(nodes.filter((id) => targets.includes(id)).sort()).toEqual(targets);
    expect(callTargets(result())).toEqual([
      ...targets.map((target) => ['shortened', target]),
      ...targets.map((target) => ['supplied', target]),
    ]);
  });
});

describe('C++ overloads sharing one declaration', () => {
  const result = useFixture('cpp-overloads-in-one-declaration', {
    'main.cpp': `int f(), f(int);
int **g(), **g(int);
int h(), **h(int);
extern int counter, *p(int), &r(int, int), /* last */ q(char);
static int s(), t(int);
void f0() { f(); }
void f1() { f(1); }
void g0() { g(); }
void g1() { g(1); }
void h0() { h(); }
void h1() { h(1); }
void others() { p(1); r(1, 2); q('c'); t(1); }`,
  });

  it('gives every declarator its own parameters, identity and declaration specifiers', () => {
    const fn = (name: string) => 'Function:main.cpp:' + name;
    expect(callTargets(result())).toEqual([
      ['f0', fn('f#0')],
      ['f1', fn('f#1')],
      ['g0', fn('g#0')],
      ['g1', fn('g#1')],
      ['h0', fn('h#0')],
      ['h1', fn('h#1')],
      ['others', fn('p#1')],
      ['others', fn('q#1')],
      ['others', fn('r#2')],
      ['others', fn('t#1')],
    ]);
    const declared = [...result().graph.iterNodes()]
      .filter((node) => node.label === 'Function' && node.properties.returnType !== 'void')
      .map(({ id, properties }) => [id, properties.returnType, properties.isStatic])
      .sort();
    expect(declared).toEqual([
      [fn('f#0'), 'int', false],
      [fn('f#1~int'), 'int', false],
      [fn('g#0'), 'int**', false],
      [fn('g#1~int'), 'int**', false],
      [fn('h#0'), 'int', false],
      [fn('h#1~int'), 'int**', false],
      [fn('p#1~int'), 'int', false],
      [fn('q#1~char'), 'int', false],
      [fn('r#2~int,int'), 'int', false],
      [fn('s#0'), 'int', true],
      [fn('t#1~int'), 'int', true],
    ]);
  });
});

describe('C++ global std beside a nominated namespace of the same name', () => {
  const result = useFixture('cpp-global-std-precedence', {
    'main.cpp': `#include <memory>
struct Dog { void run(); };
struct Cat { void run(); };
namespace lib { namespace std { template<class T> Cat* make_shared(); } }
using namespace lib;
namespace api = ::std;
namespace own = lib::std;
void aliased() { auto x = api::make_shared<Dog>(); x->run(); }
void direct() { auto x = ::std::make_shared<Dog>(); x->run(); }
void nested() { auto x = own::make_shared<Dog>(); x->run(); }`,
  });

  it('prefers the unindexed direct declaration to one found through a directive', () => {
    expect(callTargets(result())).toEqual([
      ['aliased', 'Method:main.cpp:Dog.run#0'],
      ['direct', 'Method:main.cpp:Dog.run#0'],
      ['nested', 'Function:main.cpp:make_shared#0'],
      ['nested', 'Method:main.cpp:Cat.run#0'],
    ]);
  });
});

const threeSlotBase = `namespace A {
template<class T, class U = int, class V = int> struct Base {};
template<> struct Base<char, long, int> { void hit(); };
}`;
const twoSlotBase = 'namespace B { template<class T = int, class U = int> struct Base {}; }';
describe.each([
  ['before', [threeSlotBase, twoSlotBase]],
  ['after', [twoSlotBase, threeSlotBase]],
] as const)('C++ base defaults declared %s an unrelated template', (order, declarations) => {
  const result = useFixture('cpp-base-default-arity-' + order, {
    'main.cpp': `${declarations.join('\n')}
struct D : A::Base<char, long> {};
void call(D d) { d.hit(); }`,
  });

  it('selects the specialization through the omitted default', () => {
    const hit = 'Method:main.cpp:A.Base<char, long, int>.hit#0';
    expect(callTargets(result())).toEqual([['call', hit]]);
  });
});

describe('C++ repeated deductions around an unindexed type', () => {
  const result = useFixture('cpp-repeated-unknown-deduction', {
    'main.cpp': `#include "vendor.h"
namespace api {
template<class T> void f(T, T, T) {}
template<class A, class B, class C> void f(A, B, C) {}
}
void first(Vendor v) { api::f(v, 1, 2.0); }
void middle(Vendor v) { api::f(1, v, 2.0); }
void last(Vendor v) { api::f(1, 2.0, v); }`,
  });

  it('rejects the known conflict wherever the unknown argument is written', () => {
    const calls = getRelationships(result(), 'CALLS').map(({ source, rel }) => [
      source,
      rel.targetId.split('~c:')[0],
    ]);
    const target = 'Function:main.cpp:f#3~A,B,C';
    expect(calls.sort()).toEqual([
      ['first', target],
      ['last', target],
      ['middle', target],
    ]);
  });
});

describe('C++ concrete factory results naming a member like the parameter', () => {
  const result = useFixture('cpp-factory-member-named-parameter', {
    'main.cpp': `struct Dog {};
struct X {};
struct Node { int T; };
Dog operator+(int, X);
namespace api {
template<class A> struct Box { void run(); };
template<class A> Node* values[2];
template<class T> Box<decltype(values<Box<int>>[0]->T + X{})> make(T);
}
void call() { api::make(1).run(); }`,
  });

  it('keeps the concrete result when a later operand has braces', () => {
    expect(callTargets(result())).toEqual([
      ['call', 'Function:main.cpp:make#1'],
      ['call', 'Method:main.cpp:api.Box.run#0'],
    ]);
  });
});

describe('C++ fixed member aliases of class templates in deduced arguments', () => {
  const result = useFixture('cpp-fixed-member-alias-argument', {
    'main.cpp': `struct Widget { void run(); };
struct T {};
template<class A, class B> struct Pair {};
template<class T> struct Outer {
  using Fixed = int;
  using Own = T;
  using Through = Own;
  template<class U> struct Inner { using Enclosing = T; };
  struct Part {};
  using Held = Part;
  using Listed = Pair<Part, int>;
  using ByClass = typename Outer::Part;
};
namespace api {
template<class R> R fixed(Pair<Outer<long>::Fixed, R>);
template<class R> R own(Pair<Outer<long>::Own, R>);
template<class R> R through(Pair<Outer<long>::Through, R>);
template<class R> R enclosing(Pair<Outer<long>::Inner<char>::Enclosing, R>);
template<class R> R held(Pair<Outer<long>::Held, R>);
template<class R> R listed(Pair<Outer<long>::Listed, R>);
template<class R> R byClass(Pair<Outer<long>::ByClass, R>);
}
void useFixed(Pair<int, Widget> p) { api::fixed(p).run(); }
void badFixed(Pair<long, Widget> p) { api::fixed(p).run(); }
void badOwn(Pair<T, Widget> p) { api::own(p).run(); }
void badThrough(Pair<T, Widget> p) { api::through(p).run(); }
void badEnclosing(Pair<T, Widget> p) { api::enclosing(p).run(); }
void keepHeld(Pair<Outer<long>::Part, Widget> p) { api::held(p); }
void keepListed(Pair<Pair<Outer<long>::Part, int>, Widget> p) { api::listed(p); }
void keepByClass(Pair<Outer<long>::Part, Widget> p) { api::byClass(p); }`,
  });

  it('deduces through an independent alias and never binds a parameter to a global type', () => {
    const run = 'Method:main.cpp:Widget.run#0';
    const reached = callTargets(result()).filter(([, target]) => target === run);
    expect(reached).toEqual([['useFixed', run]]);
  });

  it('keeps a candidate whose alias names a member of the enclosing instance', () => {
    const kept = callTargets(result()).filter(([source]) => source.startsWith('keep'));
    expect(kept).toEqual([
      ['keepByClass', 'Function:main.cpp:byClass#1'],
      ['keepHeld', 'Function:main.cpp:held#1'],
      ['keepListed', 'Function:main.cpp:listed#1'],
    ]);
  });
});

describe('C++ character literals as explicit template arguments', () => {
  const result = useFixture('cpp-prefixed-character-arguments', {
    'main.cpp': `struct A { void run(); };
struct B { void run(); };
struct L {};
struct u8 {};
namespace ns {
template<class T> A f();
template<auto N> B f();
}
void plain() { ns::f<'x'>().run(); }
void wide() { ns::f<L'x'>().run(); }
void utf8() { ns::f<u8'x'>().run(); }
void utf16() { ns::f<u'x'>().run(); }
void utf32() { ns::f<U'x'>().run(); }`,
  });

  it('excludes the type template for every encoding prefix', () => {
    const run = 'Method:main.cpp:B.run#0';
    const reached = callTargets(result()).filter(([, target]) => target.includes('.run#'));
    expect(reached).toEqual(
      ['plain', 'utf16', 'utf32', 'utf8', 'wide'].map((caller) => [caller, run]),
    );
  });
});

describe('C++ specializations distinguished by a string literal', () => {
  const result = useFixture('cpp-literal-scope-operator', {
    'main.cpp': `namespace ns { struct Tag {}; }
template<char C, class T> struct Box {};
template<> struct Box<"::"[0], ns::Tag> { struct In { void run(); }; };
template<> struct Box<"."[0], ns::Tag> { struct In { void run(); }; };
void colons();
void dot();
void Box<"::"[0], ns::Tag>::In::run() { colons(); }
void Box<"."[0], ns::Tag>::In::run() { dot(); }`,
  });

  it('keeps the nested members apart', () => {
    const run = (literal: string) => `Method:main.cpp:Box<"${literal}"[0],ns.Tag>.In.run#0`;
    const methods = [...result().graph.iterNodes()].filter((node) => node.label === 'Method');
    expect(methods.map((node) => node.id).sort()).toEqual([run('.'), run('::')]);
    const calls = getRelationships(result(), 'CALLS').map(({ rel, target }) => [
      target,
      rel.sourceId,
    ]);
    expect(calls.sort()).toEqual([
      ['colons', run('::')],
      ['dot', run('.')],
    ]);
  });
});

describe('C++ unqualified factories without an alias in the code', () => {
  const result = useFixture('cpp-unqualified-factory-gate', {
    'main.cpp': `struct Widget { void run(); };
struct Other { void run(); };
template<class T> T single() { return T(); }
template<class T> T twice();
template<class T> T twice() { return T(); }
template<class T = Widget> T defaulted();
template<class U> U defaulted() { return U(); }
void one() { single<Widget>().run(); }
void redeclared() { twice<Widget>().run(); }
void omitted() { defaulted().run(); }
void overridden() { defaulted<Other>().run(); }
template<class T> T later();
void early() { later().run(); }
template<class T = Widget> T later();`,
  });

  it('merges declarations and keeps a default supplied only by the prototype', () => {
    const run = 'Method:main.cpp:Widget.run#0';
    const reached = callTargets(result()).filter(([, target]) => target.includes('.run#'));
    expect(reached).toEqual([
      ['omitted', run],
      ['one', run],
      ['overridden', 'Method:main.cpp:Other.run#0'],
      ['redeclared', run],
    ]);
  });
});

describe('C++ explicit arguments for placeholder parameters', () => {
  const result = useFixture('cpp-explicit-placeholder-arguments', {
    'main.cpp': `struct S {
  template<class T> void one(T, auto);
  template<class T> void two(T, auto, const auto&);
  template<int N> void value(auto);
};
void all(S& s) { s.one<int, double>(1, 2.0); }
void partly(S& s) { s.one<int>(1, 2.0); }
void both(S& s) { s.two<int, long, char>(1, 2L, 'c'); }
void afterValue(S& s) { s.value<1, int>(2); }
void tooMany(S& s) { s.one<int, double, char>(1, 2.0); }
void wrongKind(S& s) { s.one<int, 3>(1, 2.0); }`,
  });

  it('counts the invented template parameters and checks their kind', () => {
    expect(callTargets(result())).toEqual([
      ['afterValue', 'Method:main.cpp:S.value#1'],
      ['all', 'Method:main.cpp:S.one#2'],
      ['both', 'Method:main.cpp:S.two#3'],
      ['partly', 'Method:main.cpp:S.one#2'],
    ]);
  });
});

describe('C++ types nested several levels below a template instance', () => {
  const result = useFixture('cpp-deep-nested-arguments', {
    'main.cpp': `struct Widget { void run(); };
template<class A, class B> struct Pair {};
template<class T> struct Outer {
  struct Inner {
    struct Leaf { struct Tip {}; };
    using Fixed = int;
    using Held = Leaf;
  };
};
namespace api {
template<class R> R leaf(Pair<Outer<int>::Inner::Leaf, R>);
template<class R> R tip(Pair<Outer<int>::Inner::Leaf::Tip, R>);
template<class R> R fixed(Pair<Outer<int>::Inner::Fixed, R>);
template<class R> R held(Pair<Outer<int>::Inner::Held, R>);
}
void useLeaf(Pair<Outer<int>::Inner::Leaf, Widget> p) { api::leaf(p).run(); }
void useTip(Pair<Outer<int>::Inner::Leaf::Tip, Widget> p) { api::tip(p).run(); }
void useFixed(Pair<int, Widget> p) { api::fixed(p).run(); }
void keepHeld(Pair<Outer<int>::Inner::Leaf, Widget> p) { api::held(p); }
void badInstance(Pair<Outer<long>::Inner::Leaf, Widget> p) { api::leaf(p).run(); }
void badLevel(Pair<Outer<int>::Inner, Widget> p) { api::leaf(p).run(); }`,
  });

  it('compares every enclosing instance', () => {
    const run = 'Method:main.cpp:Widget.run#0';
    const reached = callTargets(result()).filter(([, target]) => target === run);
    expect(reached).toEqual([
      ['useFixed', run],
      ['useLeaf', run],
      ['useTip', run],
    ]);
  });

  it('keeps a candidate whose alias names a member of the enclosing instance', () => {
    const kept = callTargets(result()).filter(([source]) => source === 'keepHeld');
    expect(kept).toEqual([['keepHeld', 'Function:main.cpp:held#1']]);
  });
});

describe('C++ explicitly specialized members of a template instance', () => {
  const result = useFixture('cpp-specialized-nested-member', {
    'main.cpp': `struct Widget { void run(); };
template<class A, class B> struct Pair {};
template<class T> struct Outer { struct Inner { using Fixed = int; }; };
template<> struct Outer<int>::Inner { using Fixed = long; };
namespace app {
template<class T> struct Outer { struct Inner { using Fixed = int; }; };
template<> struct Outer<int>::Inner { using Fixed = long; };
}
namespace api {
template<class R> R fixed(Pair<Outer<int>::Inner::Fixed, R>);
template<class R> R nested(Pair<app::Outer<int>::Inner::Fixed, R>);
}
void keep(Pair<long, Widget> p) { api::fixed(p); }
void bad(Pair<int, Widget> p) { api::fixed(p).run(); }
void badNested(Pair<int, Widget> p) { api::nested(p).run(); }`,
  });

  it('does not read the primary member of a specialized class', () => {
    const calls = callTargets(result());
    expect(calls.filter(([, target]) => target.includes('.run#'))).toEqual([]);
    expect(calls).toContainEqual(['keep', 'Function:main.cpp:fixed#1']);
  });
});

describe('C++ instances beside an explicitly specialized member', () => {
  const result = useFixture('cpp-specialized-nested-instances', {
    'main.cpp': `struct Widget { void run(); };
struct Value {};
using Int = int;
template<class A, class B> struct Pair {};
template<class T> struct Outer {
  using Value = short;
  struct Inner { using Fixed = int; using Own = int; struct Leaf {}; };
};
template<> struct Outer<Int>::Inner {
  using Fixed = long;
  using Own = Value;
  struct Leaf {};
};
template<> struct Outer<bool>::Inner;
template<> struct Outer<bool>::Inner { using Fixed = long; };
namespace app {
struct Tag {};
template<class T> struct Outer { struct Inner { using Fixed = int; }; };
}
template<> struct app::Outer<app::Tag>::Inner { using Fixed = Widget; };
namespace api {
template<class R> R special(Pair<Outer<int>::Inner::Fixed, R>);
template<class R> R leaf(Pair<Outer<int>::Inner::Leaf, R>);
template<class R> R own(Pair<Outer<int>::Inner::Own, R>);
template<class R> R other(Pair<Outer<char>::Inner::Fixed, R>);
template<class R> R declared(Pair<Outer<bool>::Inner::Fixed, R>);
template<class R> R tagged(Pair<app::Outer<app::Tag>::Inner::Fixed, R>);
template<class R> R plain(Pair<app::Outer<int>::Inner::Fixed, R>);
}
void special(Pair<long, Widget> p) { api::special(p).run(); }
void leaf(Pair<Outer<int>::Inner::Leaf, Widget> p) { api::leaf(p).run(); }
void other(Pair<int, Widget> p) { api::other(p).run(); }
void declared(Pair<long, Widget> p) { api::declared(p).run(); }
void tagged(Pair<Widget, Widget> p) { api::tagged(p).run(); }
void plain(Pair<int, Widget> p) { api::plain(p).run(); }
void badSpecial(Pair<int, Widget> p) { api::special(p).run(); }
void badLeaf(Pair<Outer<char>::Inner::Leaf, Widget> p) { api::leaf(p).run(); }
void badOwn(Pair<Value, Widget> p) { api::own(p).run(); }
void badOther(Pair<long, Widget> p) { api::other(p).run(); }
void badDeclared(Pair<int, Widget> p) { api::declared(p).run(); }
void badTagged(Pair<int, Widget> p) { api::tagged(p).run(); }`,
  });

  it('selects the specialization for its own instance only', () => {
    const callers = callTargets(result())
      .filter(([, target]) => target.includes('.run#'))
      .map(([caller]) => caller);
    expect(callers.sort()).toEqual(['declared', 'leaf', 'other', 'plain', 'special', 'tagged']);
  });
});

describe('C++ specialized members written through another name', () => {
  const result = useFixture('cpp-specialized-nested-names', {
    'main.cpp': `struct Widget { void run(); };
struct Value {};
template<class A, class B> struct Pair {};
namespace api { inline namespace v1 {
template<class T> struct Outer { struct Inner { using Fixed = int; }; };
} }
namespace part {
template<class T> struct Outer;
template<class T> struct Outer<T*> { struct Inner { using Fixed = int; }; };
}
namespace low {
template<class T> struct Outer { struct Inner { using Fixed = int; }; };
}
namespace top {
struct Base { using Value = short; };
template<class T> struct Outer : Base { struct Inner { using Fixed = int; }; };
}
template<class T> struct List { struct Inner; };
template<class T> struct List<T>::Inner { using Fixed = long; };
template<class T> using Alias = api::Outer<T>;
using Short = low::Outer<int>;
template<> struct api::Outer<int>::Inner { using Fixed = long; };
template<> struct Alias<char>::Inner { using Fixed = long; };
template<> struct part::Outer<int*>::Inner { using Fixed = long; };
template<> struct Short::Inner { using Fixed = long; };
template<> struct top::Outer<int>::Inner {
  using Fixed = Value;
  using Chained = Fixed;
  struct Leaf { using Hop = Value; };
};
namespace q {
template<class R> R inlined(Pair<api::Outer<int>::Inner::Fixed, R>);
template<class R> R aliased(Pair<api::Outer<char>::Inner::Fixed, R>);
template<class R> R partial(Pair<part::Outer<int*>::Inner::Fixed, R>);
template<class R> R shortened(Pair<low::Outer<int>::Inner::Fixed, R>);
template<class R> R inherited(Pair<top::Outer<int>::Inner::Fixed, R>);
template<class R> R chained(Pair<top::Outer<int>::Inner::Chained, R>);
template<class R> R hop(Pair<top::Outer<int>::Inner::Leaf::Hop, R>);
}
void inlined(Pair<long, Widget> p) { q::inlined(p).run(); }
void aliased(Pair<long, Widget> p) { q::aliased(p).run(); }
void partial(Pair<long, Widget> p) { q::partial(p).run(); }
void shortened(Pair<long, Widget> p) { q::shortened(p).run(); }
void badInlined(Pair<int, Widget> p) { q::inlined(p).run(); }
void badAliased(Pair<int, Widget> p) { q::aliased(p).run(); }
void badPartial(Pair<int, Widget> p) { q::partial(p).run(); }
void badShortened(Pair<int, Widget> p) { q::shortened(p).run(); }
void badInherited(Pair<Value, Widget> p) { q::inherited(p).run(); }
void badChained(Pair<Value, Widget> p) { q::chained(p).run(); }
void badHop(Pair<Value, Widget> p) { q::hop(p).run(); }`,
  });

  it('compares the class that each name denotes', () => {
    const callers = callTargets(result())
      .filter(([, target]) => target.includes('.run#'))
      .map(([caller]) => caller);
    expect(callers.sort()).toEqual(['aliased', 'inlined', 'partial', 'shortened']);
  });
});

describe('C++ encoded character literals in template values', () => {
  const result = useFixture('cpp-encoded-character-values', {
    'main.cpp': `struct Widget { void run(); };
template<class A, class B> struct Pair {};
template<class T, auto C> struct Box { void run(); };
template<class T, auto C = L'x'> struct Later;
template<class T, auto C> struct Later { void run(); };
template<wchar_t C> struct Wide {};
template<class T, wchar_t C> struct Typed { void run(); };
using Short = Later<int>;
namespace api {
template<class T> Box<T, L'x'> wide();
template<class T> Box<T, u8'x'> utf8();
template<class T> Box<T, u'x'> utf16();
template<class T> Box<T, U'x'> utf32();
template<class T> Typed<T, L'x'> typed();
template<class R> R same(Pair<Wide<L'x'>, R>);
template<class R> R other(Pair<Wide<L'y'>, R>);
}
void fromWide() { api::wide<Widget>().run(); }
void fromUtf8() { api::utf8<Widget>().run(); }
void fromUtf16() { api::utf16<Widget>().run(); }
void fromUtf32() { api::utf32<Widget>().run(); }
void fromTyped() { api::typed<Widget>().run(); }
void fromDefault(Short s) { s.run(); }
void fromConverted(Pair<Wide<'x'>, Widget> p) { api::same(p).run(); }
void fromNumeric(Pair<Wide<120>, Widget> p) { api::same(p).run(); }
void badValue(Pair<Wide<'x'>, Widget> p) { api::other(p).run(); }`,
  });

  it('substitutes a factory result and compares values rather than spellings', () => {
    const reached = callTargets(result()).filter(([, target]) => target.includes('.run#'));
    const box = 'Method:main.cpp:Box.run#0';
    const widget = 'Method:main.cpp:Widget.run#0';
    expect(reached).toEqual([
      ['fromConverted', widget],
      ['fromDefault', 'Method:main.cpp:Later.run#0'],
      ['fromNumeric', widget],
      ['fromTyped', 'Method:main.cpp:Typed.run#0'],
      ['fromUtf16', box],
      ['fromUtf32', box],
      ['fromUtf8', box],
      ['fromWide', box],
    ]);
  });
});

describe('C++ character values forwarded to a deduced parameter', () => {
  const result = useFixture('cpp-forwarded-character-values', {
    'main.cpp': `struct Widget { void run(); };
template<class A, class B> struct Pair {};
template<char C, auto Saved = C> struct Mark {};
template<wchar_t C, auto Saved = C> struct Wide {};
template<char8_t C, auto Saved = C> struct Utf8 {};
template<char16_t C, auto Saved = C> struct Utf16 {};
template<char32_t C, auto Saved = C> struct Utf32 {};
namespace api {
template<class R> R plain(Pair<Mark<'A'>, R>);
template<class R> R wide(Pair<Wide<L'A'>, R>);
template<class R> R utf8(Pair<Utf8<u8'A'>, R>);
template<class R> R utf16(Pair<Utf16<u'A'>, R>);
template<class R> R utf32(Pair<Utf32<U'A'>, R>);
}
void plain(Pair<Mark<'A', 'A'>, Widget> p) { api::plain(p).run(); }
void wide(Pair<Wide<L'A', L'A'>, Widget> p) { api::wide(p).run(); }
void utf8(Pair<Utf8<u8'A', u8'A'>, Widget> p) { api::utf8(p).run(); }
void utf16(Pair<Utf16<u'A', u'A'>, Widget> p) { api::utf16(p).run(); }
void utf32(Pair<Utf32<U'A', U'A'>, Widget> p) { api::utf32(p).run(); }
void converted(Pair<Wide<65, L'A'>, Widget> p) { api::wide(p).run(); }
void badPrefix(Pair<Mark<'A', L'A'>, Widget> p) { api::plain(p).run(); }
void badWide(Pair<Wide<L'A', 'A'>, Widget> p) { api::wide(p).run(); }
void badNumber(Pair<Mark<'A', 65>, Widget> p) { api::plain(p).run(); }
void badValue(Pair<Mark<'A', 'B'>, Widget> p) { api::plain(p).run(); }`,
  });

  it('gives a default the type and value of the parameter it reads', () => {
    const callers = callTargets(result())
      .filter(([, target]) => target.includes('.run#'))
      .map(([caller]) => caller);
    expect(callers.sort()).toEqual(['converted', 'plain', 'utf16', 'utf32', 'utf8', 'wide']);
  });
});

describe('C++ conversions of types nested in a template instance', () => {
  const result = useFixture('cpp-nested-instance-conversions', {
    'main.cpp': `struct Widget { void run(); };
struct Other {};
struct Root {};
template<class T> struct Outer {
  struct Plain { Plain(int); };
  template<class U> struct Deep { Deep(int); };
  struct Item : Root {};
  struct Base {};
  struct Middle : Base {};
  struct Leaf : Middle {};
  struct Copied { Copied(); Copied(const Copied&); };
  Widget take(Base);
  Other take(const char*);
};
struct Derived : Outer<int>::Base {};
struct Second : Derived {};
struct FromDeep : Outer<int>::Deep<char> {};
Widget takesPlain(Outer<int>::Plain);
Other takesPlain(const char*);
Widget takesDeep(Outer<int>::Deep<char>);
Other takesDeep(const char*);
Widget takesRoot(Root);
Other takesRoot(const char*);
Widget takesBase(Outer<int>::Base);
Other takesBase(const char*);
Widget takesPointer(Outer<int>::Base*);
Other takesPointer(int);
Widget takesChar(Outer<char>::Base);
Other takesChar(Root);
Widget takesCharPointer(Outer<char>::Base*);
Other takesCharPointer(int);
Widget takesCopied(Outer<char>::Copied);
Other takesCopied(Root);
void plain() { takesPlain(1).run(); }
void deep() { takesDeep(1).run(); }
void root(Outer<int>::Item x) { takesRoot(x).run(); }
void derived(Derived x) { takesBase(x).run(); }
void second(Second x) { takesBase(x).run(); }
void nested(Outer<int>::Leaf x) { takesBase(x).run(); }
void fromDeep(FromDeep x) { takesDeep(x).run(); }
void pointer(Derived* x) { takesPointer(x).run(); }
void member(Outer<int> o, Outer<int>::Base x) { o.take(x).run(); }
void badDerived(Derived x) { takesChar(x).run(); }
void badNested(Outer<int>::Leaf x) { takesChar(x).run(); }
void badPointer(Derived* x) { takesCharPointer(x).run(); }
void badCopied(Outer<int>::Copied x) { takesCopied(x).run(); }`,
  });

  it('converts through the enclosing instance that each base names', () => {
    const callers = callTargets(result())
      .filter(([, target]) => /takes?\w*#1~/.test(target))
      .map(([caller]) => caller);
    expect(callers.sort()).toEqual([
      'deep',
      'derived',
      'fromDeep',
      'member',
      'nested',
      'plain',
      'pointer',
      'root',
      'second',
    ]);
  });
});

describe('C++ spellings of one enclosing argument', () => {
  const result = useFixture('cpp-enclosing-argument-spellings', {
    'main.cpp': `struct Widget { void run(); };
struct Other {};
struct Root {};
struct Cat {};
struct Dog {};
namespace n { struct Fox {}; }
using n::Fox;
using Arg = int;
constexpr int four = 4;
template<class T, class U = void> struct Box { struct In {}; };
template<int V> struct Num { struct In {}; };
template<char C> struct Chr { struct In {}; };
template<bool B> struct Flag { struct In {}; };
Widget takesInt(Box<int>::In);
Other takesInt(const char*);
Widget takesFox(Box<n::Fox>::In);
Other takesFox(const char*);
Widget takesCat(Box<Cat>::In);
Other takesCat(Root);
Widget takesFour(Num<4>::In);
Other takesFour(const char*);
Widget takesChar(Chr<'x'>::In);
Other takesChar(const char*);
Widget takesFlag(Flag<true>::In);
Other takesFlag(const char*);
Other takesEither(Box<Arg>::In);
Widget takesEither(Box<Dog>::In);
void alias(Box<Arg>::In x) { takesInt(x).run(); }
void filled(Box<int, void>::In x) { takesInt(x).run(); }
void imported(Box<Fox>::In x) { takesFox(x).run(); }
void global(Box<::Cat>::In x) { takesCat(x).run(); }
void constant(Num<four>::In x) { takesFour(x).run(); }
void suffix(Num<4u>::In x) { takesFour(x).run(); }
void escape(Chr<'\\x78'>::In x) { takesChar(x).run(); }
void code(Chr<120>::In x) { takesChar(x).run(); }
void number(Flag<1>::In x) { takesFlag(x).run(); }
void exact(Box<Dog>::In x) { takesEither(x).run(); }
struct Fish {};
namespace m { using Fish = int; void hidden(Box<Fish>::In x) { takesInt(x).run(); } }
void badClass(Box<Dog>::In x) { takesCat(x).run(); }
void badType(Box<char>::In x) { takesInt(x).run(); }
void badValue(Num<5>::In x) { takesFour(x).run(); }
void badChar(Chr<'y'>::In x) { takesChar(x).run(); }`,
  });

  it('rejects a parameter only if its instance certainly differs', () => {
    const calls = callTargets(result()).filter(([, target]) => /takes\w*#1~/.test(target));
    expect(calls.map(([caller]) => caller).sort()).toEqual([
      'alias',
      'code',
      'constant',
      'escape',
      'exact',
      'filled',
      'global',
      'hidden',
      'imported',
      'number',
      'suffix',
    ]);
    expect(calls.find(([caller]) => caller === 'exact')?.[1]).toContain('Dog');
  });
});

/** The return type of the overload that each call selects. */
function selectedOverloads(result: PipelineResult) {
  return getRelationships(result, 'CALLS')
    .map(({ source, rel }) => [source, result.graph.getNode(rel.targetId)?.properties.returnType])
    .sort();
}

describe('C++ named constants in enclosing arguments', () => {
  const overloads = `struct Nested {};
struct Fallback {};
template<int N> struct Box { struct In {}; };
constexpr int one = 1, two = 2;
enum { First = 1, Second = 2 };
enum Color { Red = 1, Blue = 2 };
namespace other { constexpr int one = 2; static const int big = 1'000; }
struct Limits { static constexpr int one = 1, two = 2; enum { three = 3 }; };
Nested literal(Box<1>::In);
Fallback literal(...);
Nested named(Box<one>::In);
Fallback named(...);
Nested large(Box<1000>::In);
Fallback large(...);
Nested alone(Box<one>::In);
`;
  const result = useFixture('cpp-enclosing-constants', {
    'main.cpp':
      overloads +
      `void literalSame(Box<one>::In x) { literal(x); }
void literalOther(Box<two>::In x) { literal(x); }
void namedSame(Box<1>::In x) { named(x); }
void namedOther(Box<2>::In x) { named(x); }
void spelledSame(Box<one>::In x) { named(x); }
void spelledOther(Box<two>::In x) { named(x); }
void aloneSame(Box<1>::In x) { alone(x); }
void badAlone(Box<two>::In x) { alone(x); }
void memberSame(Box<Limits::one>::In x) { named(x); }
void memberOther(Box<Limits::two>::In x) { named(x); }
void memberEnum(Box<Limits::three>::In x) { named(x); }
void enumSame(Box<First>::In x) { named(x); }
void enumOther(Box<Second>::In x) { named(x); }
void scopedSame(Box<Color::Red>::In x) { named(x); }
void scopedOther(Box<Color::Blue>::In x) { named(x); }
void qualifiedOther(Box<other::one>::In x) { named(x); }
void separated(Box<other::big>::In x) { large(x); }
namespace other {
void nearer(Box<one>::In x) { named(x); }
void global(Box<::one>::In x) { named(x); }
}
void shadowed() { constexpr int one = 2; Box<one>::In x; named(x); }
void before() { Box<one>::In x; { constexpr int one = 2; named(x); } }
void temporary() { named(Box<two>::In{}); }`,
  });

  it('compares the values visible where each argument is written', () => {
    expect(selectedOverloads(result())).toEqual([
      ['aloneSame', 'Nested'],
      ['before', 'Nested'],
      ['enumOther', 'Fallback'],
      ['enumSame', 'Nested'],
      ['global', 'Nested'],
      ['literalOther', 'Fallback'],
      ['literalSame', 'Nested'],
      ['memberEnum', 'Fallback'],
      ['memberOther', 'Fallback'],
      ['memberSame', 'Nested'],
      ['namedOther', 'Fallback'],
      ['namedSame', 'Nested'],
      ['nearer', 'Fallback'],
      ['qualifiedOther', 'Fallback'],
      ['scopedOther', 'Fallback'],
      ['scopedSame', 'Nested'],
      ['separated', 'Nested'],
      ['shadowed', 'Fallback'],
      ['spelledOther', 'Fallback'],
      ['spelledSame', 'Nested'],
      ['temporary', 'Fallback'],
    ]);
  });
});

describe('C++ header constants in enclosing arguments', () => {
  const result = useFixture('cpp-enclosing-header-constants', {
    'values.h': `constexpr int kOne = 1;
namespace cfg { inline constexpr int size = 4; }`,
    'box.h': `#include "values.h"
struct Nested {};
struct Fallback {};
template<int N> struct Box { struct In {}; };
Nested take(Box<kOne>::In);
Fallback take(...);
Nested sized(Box<cfg::size>::In);
Fallback sized(...);`,
    'main.cpp': `#include "box.h"
void literal(Box<1>::In x) { take(x); }
void named(Box<kOne>::In x) { take(x); }
void other(Box<cfg::size>::In x) { take(x); }
void four(Box<4>::In x) { sized(x); }
void five(Box<5>::In x) { sized(x); }`,
  });

  it('reads a constant through the include that supplies it', () => {
    expect(selectedOverloads(result())).toEqual([
      ['five', 'Fallback'],
      ['four', 'Nested'],
      ['literal', 'Nested'],
      ['named', 'Nested'],
      ['other', 'Fallback'],
    ]);
  });
});

describe('C++ types of constants forwarded to a deduced parameter', () => {
  const result = useFixture('cpp-enclosing-constant-types', {
    'main.cpp': `struct Nested {};
struct Fallback {};
using Size = decltype(sizeof(0));
constexpr int four = 4;
constexpr long wide = 4;
constexpr Size size = 4;
constexpr bool on = true;
constexpr char letter = 'x';
constexpr int minus = -4;
constexpr unsigned char wrapped = -1;
constexpr signed char folded = 255;
template<auto V> struct Auto { struct In {}; };
template<Size V> struct Sized { struct In {}; };
template<bool V> struct Flag { struct In {}; };
template<char V> struct Letter { struct In {}; };
template<int V> struct Int { struct In {}; };
Nested deduced(Auto<4>::In);
Fallback deduced(...);
Nested sized(Sized<4>::In);
Fallback sized(...);
Nested flag(Flag<true>::In);
Fallback flag(...);
Nested letters(Letter<'x'>::In);
Fallback letters(...);
Nested negative(Int<-4>::In);
Fallback negative(...);
void fromInt(Auto<four>::In x) { deduced(x); }
void fromLong(Auto<wide>::In x) { deduced(x); }
void fromSize(Sized<size>::In x) { sized(x); }
void fromBool(Flag<on>::In x) { flag(x); }
void fromChar(Letter<letter>::In x) { letters(x); }
void fromMinus(Int<minus>::In x) { negative(x); }
void fromPlus(Int<four>::In x) { negative(x); }
Nested byte(Int<255>::In);
Fallback byte(...);
void fromWrapped(Int<wrapped>::In x) { byte(x); }
void fromFolded(Int<folded>::In x) { byte(x); }`,
  });

  it('keeps the declared type only where the parameter deduces it', () => {
    expect(selectedOverloads(result())).toEqual([
      ['fromBool', 'Nested'],
      ['fromChar', 'Nested'],
      ['fromFolded', 'Fallback'],
      ['fromInt', 'Nested'],
      ['fromLong', 'Fallback'],
      ['fromMinus', 'Nested'],
      ['fromPlus', 'Fallback'],
      ['fromSize', 'Nested'],
      ['fromWrapped', 'Nested'],
    ]);
  });
});

describe('C++ aliases in enclosing arguments', () => {
  const result = useFixture('cpp-enclosing-qualified-aliases', {
    'main.cpp': `struct Nested {};
struct Fallback {};
struct Cat {};
namespace types { using I = int; using L = long; using Again = I; using Pet = ::Cat; }
namespace other { using I = long; struct Cat {}; using Same = types::I; }
template<class A, class B> struct Pair {};
template<class T> struct Box { struct In {}; };
Nested take(Box<types::I>::In);
Fallback take(...);
Nested alone(Box<types::I>::In);
Nested pointer(Box<types::I*>::In);
Fallback pointer(...);
Nested pair(Box<Pair<const types::I, types::Pet>>::In);
Fallback pair(...);
Nested cat(Box<Cat>::In);
Fallback cat(...);
void same(Box<types::I>::In x) { take(x); }
void target(Box<int>::In x) { take(x); }
void chained(Box<types::Again>::In x) { take(x); }
void crossed(Box<other::Same>::In x) { take(x); }
void global(Box<::types::I>::In x) { take(x); }
void leaf(Box<other::I>::In x) { take(x); }
void different(Box<types::L>::In x) { take(x); }
namespace nominated { using namespace types; void directive(Box<I>::In x) { take(x); } void wrongDirective(Box<L>::In x) { take(x); } }
void aloneSame(Box<int>::In x) { alone(x); }
void badAlone(Box<types::L>::In x) { alone(x); }
void pointerSame(Box<int*>::In x) { pointer(x); }
void pointerOther(Box<types::L*>::In x) { pointer(x); }
void pairSame(Box<Pair<const int, Cat>>::In x) { pair(x); }
void pairOther(Box<Pair<const int, other::Cat>>::In x) { pair(x); }
void catSame(Box<types::Pet>::In x) { cat(x); }
void catOther(Box<other::Cat>::In x) { cat(x); }`,
  });

  it('resolves a qualified alias at any depth of the argument', () => {
    expect(selectedOverloads(result())).toEqual([
      ['aloneSame', 'Nested'],
      ['catOther', 'Fallback'],
      ['catSame', 'Nested'],
      ['chained', 'Nested'],
      ['crossed', 'Nested'],
      ['different', 'Fallback'],
      ['directive', 'Nested'],
      ['global', 'Nested'],
      ['leaf', 'Fallback'],
      ['pairOther', 'Fallback'],
      ['pairSame', 'Nested'],
      ['pointerOther', 'Fallback'],
      ['pointerSame', 'Nested'],
      ['same', 'Nested'],
      ['target', 'Nested'],
      ['wrongDirective', 'Fallback'],
    ]);
  });
});

describe('C++ template defaults in enclosing arguments', () => {
  const result = useFixture('cpp-enclosing-defaults', {
    'main.cpp': `#include <string>
struct Nested {};
struct Fallback {};
using Default = int;
constexpr int one = 1;
template<class T> struct Alloc {};
template<int N, auto M = N> struct Forward { struct In {}; };
template<unsigned N, auto M = N> struct Unsigned { struct In {}; };
template<int N = one> struct Number { struct In {}; };
template<class T, class U = Default> struct Two { struct In {}; };
template<class T, class A = Alloc<T>> struct List { struct In {}; };
template<class T, class S = std::string> struct Text { struct In {}; };
Nested forward(Forward<1, 1>::In);
Fallback forward(...);
Nested alone(Forward<1, 1>::In);
Nested converted(Unsigned<1, 1u>::In);
Fallback converted(...);
Nested number(Number<1>::In);
Fallback number(...);
Nested two(Two<int, int>::In);
Fallback two(...);
Nested list(List<int, Alloc<int>>::In);
Fallback list(...);
Nested text(Text<int>::In);
Fallback text(...);
void forwarded(Forward<1u>::In x) { forward(x); }
void forwardedName(Forward<one>::In x) { forward(x); }
void forwardedAlone(Forward<1u>::In x) { alone(x); }
void written(Forward<1, 1u>::In x) { forward(x); }
void badWritten(Forward<1, 1u>::In x) { alone(x); }
void convertedDefault(Unsigned<1>::In x) { converted(x); }
void convertedOther(Unsigned<1, 1>::In x) { converted(x); }
void numberDefault(Number<>::In x) { number(x); }
void numberOther(Number<2>::In x) { number(x); }
void twoDefault(Two<int>::In x) { two(x); }
void twoOther(Two<long>::In x) { two(x); }
void listDefault(List<int>::In x) { list(x); }
void listOther(List<long>::In x) { list(x); }
void textDefault(Text<int, std::string>::In x) { text(x); }
void textOther(Text<long>::In x) { text(x); }`,
  });

  it('forwards an argument only after converting it to its parameter', () => {
    expect(selectedOverloads(result())).toEqual([
      ['convertedDefault', 'Nested'],
      ['convertedOther', 'Fallback'],
      ['forwarded', 'Nested'],
      ['forwardedAlone', 'Nested'],
      ['forwardedName', 'Nested'],
      ['listDefault', 'Nested'],
      ['listOther', 'Fallback'],
      ['numberDefault', 'Nested'],
      ['numberOther', 'Fallback'],
      ['textDefault', 'Nested'],
      ['textOther', 'Fallback'],
      ['twoDefault', 'Nested'],
      ['twoOther', 'Fallback'],
      ['written', 'Fallback'],
    ]);
  });
});

describe('C++ enclosing arguments on the way to a parameter', () => {
  const result = useFixture('cpp-enclosing-argument-conversions', {
    'main.cpp': `struct Nested {};
struct Fallback {};
constexpr int one = 1, two = 2;
namespace types { using I = int; using L = long; }
template<int N> struct Box { struct In {}; struct Sub : In {}; struct Leaf : Box<N>::In {}; template<class T> struct Mid { struct Deep {}; }; };
struct First : Box<one>::In {};
struct Second : Box<two>::In {};
struct Wrapped { Wrapped(Box<1>::In); };
struct ToFirst { operator Box<one>::In(); };
struct ToSecond { operator Box<two>::In(); };
struct Host { Nested take(Box<1>::In); Fallback take(...); };
Nested value(Box<1>::In);
Fallback value(...);
Nested constant(const Box<1>::In&);
Fallback constant(...);
Nested pointer(Box<1>::In*);
Fallback pointer(...);
Nested wrapped(Wrapped);
Fallback wrapped(...);
Nested deep(Box<1>::Mid<int>::Deep);
Fallback deep(...);
void baseSame(First x) { value(x); }
void baseOther(Second x) { value(x); }
void subSame(Box<one>::Sub x) { value(x); }
void subOther(Box<two>::Sub x) { value(x); }
void leafSame(Box<one>::Leaf x) { value(x); }
void leafOther(Box<two>::Leaf x) { value(x); }
void referenceSame(Box<one>::In x) { constant(x); }
void referenceOther(Box<two>::In x) { constant(x); }
void pointerSame(Box<one>::In* x) { pointer(x); }
void pointerOther(Box<two>::In* x) { pointer(x); }
void constructorSame(Box<one>::In x) { wrapped(x); }
void constructorOther(Box<two>::In x) { wrapped(x); }
void operatorSame(ToFirst x) { value(x); }
void operatorOther(ToSecond x) { value(x); }
void memberSame(Host h, Box<one>::In x) { h.take(x); }
void memberOther(Host h, Box<two>::In x) { h.take(x); }
void deepSame(Box<one>::Mid<types::I>::Deep x) { deep(x); }
void deepOuter(Box<two>::Mid<types::I>::Deep x) { deep(x); }
void deepInner(Box<one>::Mid<types::L>::Deep x) { deep(x); }`,
  });

  it('applies the same comparison to every conversion of the argument', () => {
    expect(selectedOverloads(result())).toEqual([
      ['baseOther', 'Fallback'],
      ['baseSame', 'Nested'],
      ['constructorOther', 'Fallback'],
      ['constructorSame', 'Nested'],
      ['deepInner', 'Fallback'],
      ['deepOuter', 'Fallback'],
      ['deepSame', 'Nested'],
      ['leafOther', 'Fallback'],
      ['leafSame', 'Nested'],
      ['memberOther', 'Fallback'],
      ['memberSame', 'Nested'],
      ['operatorOther', 'Fallback'],
      ['operatorSame', 'Nested'],
      ['pointerOther', 'Fallback'],
      ['pointerSame', 'Nested'],
      ['referenceOther', 'Fallback'],
      ['referenceSame', 'Nested'],
      ['subOther', 'Fallback'],
      ['subSame', 'Nested'],
    ]);
  });
});

describe('C++ enumerators in enclosing arguments', () => {
  const result = useFixture('cpp-enclosing-enumerators', {
    'main.cpp': `struct Nested {};
struct Fallback {};
enum class Tone { Dark, Light, Grey = 7, Blue };
enum class Mode { Light, Dark };
enum Plain { First = 1, Second, Copy = Second };
enum Computed { Start = [] { enum Other { Ten = 10 }; return 0; }(), After };
using Alias = Tone;
constexpr int Grey = 1;
struct Host { enum Kind { Left, Right }; };
template<Tone T> struct Shade { struct In {}; };
template<Plain P> struct Step { struct In {}; };
template<Host::Kind K> struct Side { struct In {}; };
template<int N> struct Box { struct In {}; };
template<auto V> struct Auto { struct In {}; };
Nested dark(Shade<Tone::Dark>::In);
Fallback dark(...);
Nested blue(Shade<Tone::Blue>::In);
Fallback blue(...);
Nested second(Step<Second>::In);
Fallback second(...);
Nested left(Side<Host::Left>::In);
Fallback left(...);
Nested number(Box<1>::In);
Fallback number(...);
Nested deduced(Auto<Tone::Dark>::In);
Fallback deduced(...);
Nested integer(Auto<1>::In);
Fallback integer(...);
void darkSame(Shade<Tone::Dark>::In x) { dark(x); }
void darkOther(Shade<Tone::Light>::In x) { dark(x); }
void darkAlias(Shade<Alias::Dark>::In x) { dark(x); }
void counted(Shade<Tone::Blue>::In x) { blue(x); }
void countedOther(Shade<Tone::Grey>::In x) { blue(x); }
void secondQualified(Step<Plain::Second>::In x) { second(x); }
void secondOther(Step<First>::In x) { second(x); }
void leftSame(Side<Host::Kind::Left>::In x) { left(x); }
void leftOther(Side<Host::Right>::In x) { left(x); }
void unscoped(Box<First>::In x) { number(x); }
void besideScoped(Box<Grey>::In x) { number(x); }
void sameEnum(Auto<Tone::Dark>::In x) { deduced(x); }
void otherEnum(Auto<Mode::Light>::In x) { deduced(x); }
void enumIsNoInt(Auto<First>::In x) { integer(x); }
Nested eleven(Box<11>::In);
Fallback eleven(...);
void afterInitializer(Box<After>::In x) { eleven(x); }`,
  });

  it('does not count on from an enum inside an initializer', () => {
    const selected = selectedOverloads(result()).filter(([name]) => name === 'afterInitializer');
    expect(selected).toEqual([]);
  });

  it('compares the value and, if it is deduced, the enum', () => {
    expect(selectedOverloads(result())).toEqual([
      ['besideScoped', 'Nested'],
      ['counted', 'Nested'],
      ['countedOther', 'Fallback'],
      ['darkAlias', 'Nested'],
      ['darkOther', 'Fallback'],
      ['darkSame', 'Nested'],
      ['enumIsNoInt', 'Fallback'],
      ['leftOther', 'Fallback'],
      ['leftSame', 'Nested'],
      ['otherEnum', 'Fallback'],
      ['sameEnum', 'Nested'],
      ['secondOther', 'Fallback'],
      ['secondQualified', 'Nested'],
      ['unscoped', 'Nested'],
    ]);
  });
});

describe('C++ enumerators in the arguments of an alias base', () => {
  const result = useFixture('cpp-alias-base-enumerators', {
    'main.cpp': `enum Plain { one = 1, wide = sizeof(long) * 2 };
enum class Tone { dark, light = sizeof(long) };
struct Host { enum Kind { left }; };
struct Type {};
template<int N> struct Number { void run(); };
template<int N> using NumberAlias = Number<N>;
template<Tone T> struct Shade { void run(); };
template<Tone T> using ShadeAlias = Shade<T>;
struct Known : NumberAlias<one> {};
struct Computed : NumberAlias<wide> {};
struct Member : NumberAlias<Host::left> {};
struct Scoped : ShadeAlias<Tone::dark> {};
struct ScopedComputed : ShadeAlias<Tone::light> {};
struct Invalid : NumberAlias<Type> {};
void known(Known x) { x.run(); }
void scoped(Scoped x) { x.run(); }`,
  });

  it('keeps the base with and without a known value', () => {
    expect(
      getRelationships(result(), 'EXTENDS')
        .map(({ source, target }) => [source, target])
        .sort(),
    ).toEqual([
      ['Computed', 'Number'],
      ['Known', 'Number'],
      ['Member', 'Number'],
      ['Scoped', 'Shade'],
      ['ScopedComputed', 'Shade'],
    ]);
    expect(
      getRelationships(result(), 'CALLS')
        .map(({ source, rel }) => [source, rel.targetId])
        .sort(),
    ).toEqual([
      ['known', 'Method:main.cpp:Number.run#0'],
      ['scoped', 'Method:main.cpp:Shade.run#0'],
    ]);
  });
});

describe('C++ nested types named inside their namespace', () => {
  const result = useFixture('cpp-enclosing-relative-names', {
    'main.cpp': `struct Nested {};
struct Fallback {};
template<int N> struct Box { struct In {}; };
namespace app {
constexpr int one = 1, two = 2;
template<int N> struct Box { struct In {}; };
Nested take(Box<one>::In);
Fallback take(...);
Nested outer(::Box<1>::In);
Fallback outer(...);
void relative(Box<1>::In x) { take(x); }
void relativeOther(Box<two>::In x) { take(x); }
void absolute(::app::Box<1>::In x) { take(x); }
void absoluteOther(::Box<1>::In x) { take(x); }
void hidden(Box<1>::In x) { outer(x); }
}
void qualified(app::Box<app::one>::In x) { app::take(x); }
void unrelated(Box<1>::In x) { app::take(x); }
void global(Box<app::one>::In x) { app::outer(x); }
using namespace app;
void wrongValue(app::Box<two>::In x) { take(x); }`,
  });

  it('identifies the enclosing template before comparing its arguments', () => {
    expect(selectedOverloads(result())).toEqual([
      ['absolute', 'Nested'],
      ['absoluteOther', 'Fallback'],
      ['global', 'Nested'],
      ['hidden', 'Fallback'],
      ['qualified', 'Nested'],
      ['relative', 'Nested'],
      ['relativeOther', 'Fallback'],
      ['unrelated', 'Fallback'],
      ['wrongValue', 'Fallback'],
    ]);
  });
});

describe('C++ enclosing arguments without a known value', () => {
  const result = useFixture('cpp-unknown-enclosing-arguments', {
    'main.cpp': `struct Nested {};
struct Fallback {};
struct Unrelated {};
constexpr int computed = 2 - 1;
constexpr int sum = 1 + 1;
enum class Tone { Dark, Light };
template<int N> struct Box { struct In {}; };
template<Tone T> struct Shade { struct In {}; };
struct Wrapped { Wrapped(Box<1>::In); };
Nested open(Box<1>::In);
Fallback open(...);
Nested alone(Box<1>::In);
Nested viable(Box<1>::In);
Fallback viable(Unrelated);
Nested wrapped(Wrapped);
Fallback wrapped(...);
Nested exact(Box<computed>::In);
Fallback exact(Box<sum>::In);
Nested second(Box<1>::In, int);
Fallback second(Box<1>::In, const char*);
Nested tone(Shade<Tone::Dark>::In);
Fallback tone(Shade<Tone::Light>::In);
namespace n { using ::computed; Nested imported(Box<computed>::In); Fallback imported(...); }
void undecided(Box<computed>::In x) { open(x); }
void undecidedSum(Box<sum>::In x) { open(x); }
void undecidedWrapped(Box<computed>::In x) { wrapped(x); }
void sole(Box<computed>::In x) { alone(x); }
void soleViable(Box<computed>::In x) { viable(x); }
void exactSame(Box<computed>::In x) { exact(x); }
void exactOther(Box<sum>::In x) { exact(x); }
void otherArgument(Box<computed>::In x) { second(x, 1); }
void dark(Shade<Tone::Dark>::In x) { tone(x); }
void light(Shade<Tone::Light>::In x) { tone(x); }
void sameConstant(Box<computed>::In x) { n::imported(x); }`,
  });

  it('links the nested parameter only when no viable overload could be meant', () => {
    expect(selectedOverloads(result())).toEqual([
      ['dark', 'Nested'],
      ['exactOther', 'Fallback'],
      ['exactSame', 'Nested'],
      ['light', 'Fallback'],
      ['otherArgument', 'Nested'],
      ['sameConstant', 'Nested'],
      ['sole', 'Nested'],
      ['soleViable', 'Nested'],
    ]);
  });
});

describe('C++ character escapes in a nested specialization argument', () => {
  const result = useFixture('cpp-nested-character-escapes', {
    'main.cpp': `template<char C> struct Box { struct In {}; };
template<class T> struct Hold { void plain(); };
template<> struct Hold<Box<'x'>::In> { void letter(); };
void escape(Hold<Box<'\\x78'>::In>& h) { h.letter(); }
void other(Hold<Box<'y'>::In>& h) { h.plain(); }`,
  });

  it('selects the specialization for an escaped character', () => {
    const calls = callTargets(result()).map(([caller]) => caller);
    expect(calls.sort()).toEqual(['escape', 'other']);
  });
});

describe('C++ user-defined literal in a specialization argument', () => {
  const result = useFixture('cpp-literal-operator-specialization', {
    'main.cpp': `constexpr char operator""_tag(const char*, unsigned long) { return 'a'; }
template<unsigned long N> struct Box { void plain(); };
template<> struct Box<sizeof("abc"_tag)> { void one(); };
namespace n {
constexpr long operator""_tag(const char*, unsigned long) { return 1; }
void nearer(Box<sizeof("abc"_tag)>& b) { b.plain(); }
}`,
  });

  it('does not match two operators by their spelling', () => {
    expect(callTargets(result())).toEqual([['nearer', 'Method:main.cpp:Box.plain#0']]);
  });
});

describe('C++ raw strings in specialization arguments', () => {
  const result = useFixture('cpp-raw-string-specializations', {
    'main.cpp': `template<int N> struct Holder {};
template<> struct Holder<sizeof(R"(a"//b)")> { void run(); };
template<> struct Holder<sizeof("a//b")> { void run(); };
void raw(Holder<sizeof(R"(a"//b)")>& h) { h.run(); }
void ordinary(Holder<sizeof("a//b")>& h) { h.run(); }
template<char C> struct Box {};
template<> struct Box<R"tag(a"::b)tag"[2]> { struct In { void go(); }; };
template<> struct Box<R"tag(a".b)tag"[2]> { struct In { void go(); }; };
void colons();
void dot();
void Box<R"tag(a"::b)tag"[2]>::In::go() { colons(); }
void Box<R"tag(a".b)tag"[2]>::In::go() { dot(); }`,
  });

  it('selects the specialization behind an embedded quote and comment marker', () => {
    const reached = callTargets(result()).filter(([, target]) => target.includes('.run#'));
    expect(reached).toEqual([
      ['ordinary', 'Method:main.cpp:Holder<sizeof("a//b")>.run#0'],
      ['raw', 'Method:main.cpp:Holder<sizeof(R"(a"//b)")>.run#0'],
    ]);
  });

  it('keeps nested members of different literals apart', () => {
    const go = (literal: string) => `Method:main.cpp:Box<R"tag(${literal})tag"[2]>.In.go#0`;
    const calls = getRelationships(result(), 'CALLS')
      .filter(({ target }) => target === 'colons' || target === 'dot')
      .map(({ rel, target }) => [target, rel.sourceId]);
    expect(calls.sort()).toEqual([
      ['colons', go('a"::b')],
      ['dot', go('a".b')],
    ]);
  });
});

describe('C++ global qualifiers in the scope of a specialization', () => {
  const result = useFixture('cpp-global-specialization-scope', {
    'main.cpp': `namespace ns { struct Tag {}; }
template<class A, class B> struct Pair {};
template<class T> struct Box {};
template<> struct Box< ::ns::Tag> { struct In { void run(); }; };
template<> struct Box<Pair<int, ::ns::Tag>> { struct In { void run(); }; };
template<> struct Box<const ::ns::Tag> { struct In { void run(); }; };
void direct();
void nested();
void constant();
void Box<ns::Tag>::In::run() { direct(); }
void Box<Pair<int, ns::Tag>>::In::run() { nested(); }
void Box<const ns::Tag>::In::run() { constant(); }
namespace app {
namespace ns { struct Tag {}; }
template<class T> struct Box {};
template<> struct Box< ::ns::Tag> { struct In { void run(); }; };
template<> struct Box<ns::Tag> { struct In { void run(); }; };
void outer();
void inner();
void Box< ::ns::Tag>::In::run() { outer(); }
void Box<ns::Tag>::In::run() { inner(); }
}`,
  });

  it('joins equal spellings at global scope and separates a shadowed namespace', () => {
    const calls = getRelationships(result(), 'CALLS').map(({ rel, target }) => [
      target,
      rel.sourceId,
    ]);
    const run = (owner: string) => `Method:main.cpp:${owner}.In.run#0`;
    expect(calls.sort()).toEqual([
      ['constant', run('Box<const ns.Tag>')],
      ['direct', run('Box<ns.Tag>')],
      ['inner', run('app.Box<ns.Tag>')],
      ['nested', run('Box<Pair<int,ns.Tag>>')],
      ['outer', run('app.Box<.ns.Tag>')],
    ]);
    const methods = [...result().graph.iterNodes()].filter((node) => node.label === 'Method');
    expect(methods.map((node) => node.id).sort()).toEqual(calls.map(([, id]) => id).sort());
  });
});
