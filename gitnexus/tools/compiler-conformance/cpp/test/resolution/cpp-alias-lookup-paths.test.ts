import { fileURLToPath } from 'node:url';
import {
  describe,
  expect,
  getRelationships,
  it,
  useFixture,
  useProject,
} from '../../../support/fixtures.js';

describe('C++ direct and aliased lookup paths (#1892)', () => {
  const result = useProject(
    fileURLToPath(
      new URL(
        '../../../../../test/fixtures/compiler-conformance/cpp-alias-lookup-paths/',
        import.meta.url,
      ),
    ),
  );

  it.each([
    ['aliased', ['Function:Calls.cpp:process']],
    ['direct', ['Function:Calls.cpp:process']],
    ['fromAlias', ['Method:Calls.cpp:Plain.read']],
    ['fromDirect', ['Method:Calls.cpp:Plain.read']],
    ['fromObject', ['Method:Calls.cpp:Plain.read']],
    ['chained', ['Function:Calls.cpp:make', 'Method:Calls.cpp:lib.S.m']],
    ['inferred', ['Function:Calls.cpp:make', 'Method:Calls.cpp:lib.S.m']],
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
    expect(
      getRelationships(result(), 'CALLS')
        .map(({ source, rel }) => [source, rel.targetId.split('#')[0]])
        .sort(),
    ).toEqual([
      ['chained', 'Method:main.cpp:Pair.read'],
      ['concrete', 'Method:main.cpp:Pair.read'],
      ['exposed', 'Method:main.cpp:Base.read'],
      ['fixed', 'Method:main.cpp:Base.read'],
      ['repeated', 'Method:main.cpp:Pair.read'],
      ['swapped', 'Method:main.cpp:Pair.read'],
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
void invalid(B& b) { b.read(); }
void cyclic(C& c) { c.read(); }
void mismatched(E& e) { e.Base<double>::read(); }
void ordinary(D& d) { d.read(); }`,
  });

  it('uses the primary only for an application that matches it', () => {
    const calls = getRelationships(result(), 'CALLS');
    expect(
      calls.filter(({ rel }) => rel.targetId.includes('Base.read')).map(({ source }) => source),
    ).toEqual(['ordinary']);
    expect(
      getRelationships(result(), 'EXTENDS').map(({ source, target }) => [source, target]),
    ).toEqual([['D', 'Base']]);
    expect(calls.filter(({ source }) => source === 'invalid' || source === 'cyclic')).toEqual([]);
  });
});

describe('C++ inherited overloads with dependent parameters', () => {
  const result = useFixture('cpp-aliased-dependent-overloads', {
    'main.cpp': `struct Token {};
template<class T> struct Base {
  void pick(T) {}
  void pick(double) {}
  void accept(T) {}
  void ready(int) {}
  void ready(T, T) {}
};
using Numbers = Base<int>;
using Tokens = Base<Token>;
struct Child : Numbers {};
struct Derived : Child {};
struct Other : Tokens {};
void choose(Derived& d) { d.pick(1); }
void invalid(Other& d) { d.accept(1); }
void ordinary(Child& d) { d.ready(1); }`,
  });
  it('never prefers a conversion by treating an unbound template parameter as a class', () => {
    const calls = getRelationships(result(), 'CALLS');
    expect(
      calls.filter(({ source, rel }) => source === 'choose' && rel.targetId.includes('~double')),
    ).toEqual([]);
    expect(calls.filter(({ source }) => source === 'invalid')).toEqual([]);
    expect(calls.filter(({ source }) => source === 'ordinary').map(({ target }) => target)).toEqual(
      ['ready'],
    );
  });
});

describe('C++ namespace factory result lookup', () => {
  const result = useFixture('cpp-alias-factories', {
    'api.h': `namespace lib { struct S { void m(); }; S make(); S with_arg(int); }
namespace first = lib;
namespace handle = first;`,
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
namespace overloaded {
struct A { void m(); };
struct B { void m(); };
A make(int);
B make(double);
}
namespace many = overloaded;
void uncertain() { many::make(1).m(); }
void unknown() { auto item = many::make(1); item.m(); }`,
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
  it.each([
    'uncertain',
    'unknown',
    'needs_arg',
    'bad_initializer',
    'mixed',
    'type_only',
    'missing_arg',
  ])('%s requires a valid call to a single producer', (caller) => {
    expect(targets(caller)).toEqual([]);
  });
});
