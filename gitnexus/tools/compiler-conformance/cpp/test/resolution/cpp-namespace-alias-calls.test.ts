import {
  describe,
  expect,
  getNodesByLabelFull,
  getRelationships,
  it,
  useFixture,
} from '../../../support/fixtures.js';
import { assertMarkedCalls } from '../../../support/marked-calls.js';

describe('C++ calls qualified through a namespace alias', () => {
  const result = useFixture('cpp-namespace-alias-calls', {
    'lib.h': `namespace a { namespace b { void process(); } }
namespace shared = a::b;`,
    'other.h': 'namespace h { void process(); }',
    'main.cpp': `#include "lib.h"
#include "other.h"
namespace x = a::b;
namespace y = x;
namespace outer = a;
void direct() { a::b::process(); }
void aliased() { x::process(); }
void chained() { y::process(); }
void nested() { outer::b::process(); }
void from_header() { shared::process(); }
namespace client {
namespace h = a::b;
void scoped() { h::process(); }
}
void outside_scope() { h::process(); }
namespace other {
struct x { static void process(); };
void class_hides_alias() { x::process(); }
}
void before_alias() { late::process(); }
namespace late = a::b;
void global_alias() { ::x::process(); }
struct k { static void process(); };
namespace n {
namespace k = a::b;
void nearer_alias() { k::process(); }
}
namespace m { namespace inner = a::b; }
void inner_alias() { m::inner::process(); }
namespace r { namespace z = a::b; }
namespace r {
void reopened() { z::process(); }
}
namespace lib2 { inline namespace v1 { namespace api = a::b; } }
void inline_alias() { lib2::api::process(); }
namespace g { namespace api = a::b; }
namespace client2 {
void later_namespace() { g::api::process(); }
namespace g {}
}
namespace lib { namespace nested = a::b; }
void local_type() {
  struct lib { struct nested { static void process(); }; };
  lib::nested::process();
}
struct Gadget { void process(); };
void member_dot(Gadget x) { x.process(); }
void member_arrow(Gadget* x) { x->process(); }
namespace lib3 { inline namespace v { namespace sub { namespace api = ::a::b; } } }
void inline_sub() { lib3::sub::api::process(); }
namespace { namespace anon = a::b; }
void from_anonymous() { anon::process(); }
namespace n2 {
namespace { namespace q = ::a::b; }
namespace q { void process(); }
void anonymous_ambiguous() { q::process(); }
}
void anonymous_hidden() { n2::q::process(); }
namespace outer4 {
inline namespace v4 { namespace lib4 { namespace api = ::a::b; } }
void inline_head() { lib4::api::process(); }
}`,
  });

  function targets(caller: string): string[] {
    return getRelationships(result(), 'CALLS')
      .filter(({ source, target }) => source === caller && target === 'process')
      .map(({ rel }) => rel.targetId)
      .sort();
  }
  it.each([
    'direct',
    'aliased',
    'chained',
    'nested',
    'from_header',
    'scoped',
    'global_alias',
    'nearer_alias',
    'inner_alias',
    'reopened',
    'inline_alias',
    'later_namespace',
    'inline_sub',
    'from_anonymous',
    'inline_head',
  ])('%s resolves to the namespace the alias names', (caller) => {
    expect(targets(caller)).toEqual(['Function:lib.h:process#0']);
  });
  it('keeps the real namespace outside the alias scope', () => {
    expect(targets('outside_scope')).toEqual(['Function:other.h:process#0']);
  });
  it('lets a class with the alias name hide it', () => {
    expect(targets('class_hides_alias')).toEqual(['Method:main.cpp:other.x.process#0']);
  });
  it('lets a local class hide an alias reached through the same name', () => {
    expect(targets('local_type')).not.toContain('Function:lib.h:process#0');
  });
  it.each(['member_dot', 'member_arrow'])('%s calls the object, not an alias', (caller) => {
    expect(targets(caller)).toEqual(['Method:main.cpp:Gadget.process#0']);
  });
  it('prefers a direct member to an unnamed namespace in qualified lookup', () => {
    expect(targets('anonymous_hidden')).toEqual(['Function:main.cpp:process#0']);
  });
  it('leaves conflicting direct and unnamed declarations ambiguous in unqualified lookup', () => {
    expect(targets('anonymous_ambiguous')).toEqual([]);
  });
  it('ignores an alias declared after the call', () => {
    expect(targets('before_alias')).toEqual([]);
  });
});

describe('C++ namespace alias visibility', () => {
  const aliases = useFixture('cpp-alias-visibility', {
    'lib.h': `namespace a { void process(); }
namespace x = a;`,
    'test.cpp': `#include "lib.h"
namespace client { namespace x { void process(); } }
namespace client { void call() { x::process(); } }
void direct() { x::process(); }
namespace nested { struct x { static void process(); }; }
namespace nested { void class_call() { x::process(); } }`,
    'anon.cpp': `#include "lib.h"
namespace { struct x { static void process() {} };
void anonymous_class() { x::process(); } }`,
    'global.cpp': `namespace target { void process(); }
namespace { namespace x = target; }
struct x { static void process(); };
void global_class() { ::x::process(); }`,
  });

  it.each([
    ['call', 'Function:test.cpp:process#0'],
    ['direct', 'Function:lib.h:process#0'],
    ['class_call', 'Method:test.cpp:nested.x.process#0'],
    ['anonymous_class', 'Method:anon.cpp:@anon1.x.process#0'],
    ['global_class', 'Method:global.cpp:x.process#0'],
  ])('selects the declaration visible to %s', (caller, target) => {
    const calls = getRelationships(aliases(), 'CALLS').filter(({ source }) => source === caller);
    expect(calls.map(({ rel }) => rel.targetId)).toEqual([target]);
  });
});

describe('C++ namespace aliases across directives and translation units', () => {
  const result = useFixture('cpp-alias-directives-and-bodies', {
    'api.h': `namespace A { inline namespace V {
namespace B { namespace C { void process(); } }
} }`,
    'import.h': `#include "api.h"
using namespace A::B;`,
    'directives.cpp': `#include "import.h"
namespace X = C;
void imported() { X::process(); }`,
    'chain.cpp': `#include "api.h"
using namespace A;
using namespace B;
namespace Y = C;
void transitive() { Y::process(); }`,
    'block.cpp': `#include "api.h"
void block_alias() {
  namespace base = A;
  {
    using namespace base::B;
    namespace inner = C;
    inner::process();
  }
}
void after_block() {
  { namespace base = A; using namespace base::B; }
  namespace escaped = C;
  escaped::process();
}`,
    'local.cpp': `namespace api { inline void f() {} }
namespace x = api;
void local() { x::f(); }`,
    'other.cpp': `namespace api { inline void f() {} }
namespace x = api;
void other() { x::f(); }`,
  });

  it.each([
    ['imported', 'Function:api.h:process#0'],
    ['transitive', 'Function:api.h:process#0'],
    ['block_alias', 'Function:api.h:process#0'],
    ['local', 'Function:local.cpp:f#0'],
    ['other', 'Function:other.cpp:f#0'],
  ])('selects the declaration visible to %s', (caller, target) => {
    const calls = getRelationships(result(), 'CALLS').filter(({ source }) => source === caller);
    expect(calls.map(({ rel }) => rel.targetId)).toEqual([target]);
  });

  it('keeps a directive through a block alias inside that block', () => {
    expect(
      getRelationships(result(), 'CALLS').filter(({ source }) => source === 'after_block'),
    ).toEqual([]);
  });
});

describe('C++ namespace aliases and inline namespace membership', () => {
  const result = useFixture('cpp-alias-inline-members', {
    'version.h': 'namespace lib { inline namespace v1 {} }',
    'client.cpp': `#include "version.h"
namespace lib::v1 { void reopened(); }
namespace api = lib;
void from_header() { api::reopened(); }`,
    'local.cpp': `namespace lib { namespace v1 { void hidden(); } }
namespace local = lib;
void unrelated() { local::hidden(); }`,
    'internal.cpp': `namespace outer { inline namespace v {
namespace { void run() {} namespace detail { void work() {} } }
} }
namespace a = outer;
void unnamed_function() { a::run(); }
void unnamed_child() { a::detail::work(); }`,
  });

  it.each([
    ['from_header', 'reopened'],
    ['unnamed_function', 'run'],
    ['unnamed_child', 'work'],
  ])('finds the inline member visible to %s', (caller, name) => {
    const calls = getRelationships(result(), 'CALLS').filter(({ source }) => source === caller);
    expect(calls.map(({ target }) => target)).toEqual([name]);
  });

  it('ignores an inline opening from a header the caller did not include', () => {
    expect(
      getRelationships(result(), 'CALLS').filter(({ source }) => source === 'unrelated'),
    ).toEqual([]);
  });
});

describe('C++ namespace aliases and the point of a using-declaration', () => {
  const result = useFixture('cpp-alias-using-order', {
    'one.h': 'namespace src { void pick(int); }',
    'two.h': 'namespace src { void pick(double); }',
    'nested.h': '#include "two.h"',
    'client.cpp': `#include "one.h"
namespace early { using src::pick; }
namespace live { using namespace src; }
#include "nested.h"
namespace late { using src::pick; }
namespace a = early;
namespace b = late;
namespace c = live;
void before_include() { a::pick(1.0); }
void after_include() { b::pick(1.0); }
void via_directive() { c::pick(1.0); }`,
    'inline.h': 'namespace lib { inline namespace v1 { namespace api { void run(); } } }',
    'other.cpp': `#include "inline.h"
namespace Q { using namespace lib::api; }
namespace R { using namespace Q; }
namespace direct = Q;
namespace indirect = R;
void via_inline() { direct::run(); }
void via_earlier_directive() { indirect::run(); }`,
    'local.cpp': `namespace { void local(); }
namespace { void local() {} }
namespace lib { namespace { void inner(); } namespace { void inner() {} } }
namespace x = lib;
void invoke() { x::inner(); }`,
    'shared.h': `namespace base { void select(int); }
namespace facade { using base::select; }
namespace shared = facade;`,
    'more.h': 'namespace base { void select(double); }',
    'first.cpp': `#include "more.h"
#include "shared.h"
void first() { shared::select(1.0); }`,
    'last.cpp': `#include "shared.h"
#include "more.h"
void last() { shared::select(1.0); }`,
    'use.h': 'namespace wrapper { using outer::nested::start; }',
    'caller.cpp': `namespace outer { inline namespace v { namespace nested { void start(); } } }
#include "use.h"
namespace w = wrapper;
void in_parent() { w::start(); }`,
  });

  it.each([
    ['before_include', 'one.h'],
    ['after_include', 'two.h'],
    ['via_directive', 'two.h'],
    ['via_inline', 'inline.h'],
    ['via_earlier_directive', 'inline.h'],
    ['invoke', 'local.cpp'],
    ['first', 'more.h'],
    ['last', 'shared.h'],
    ['in_parent', 'caller.cpp'],
  ])('uses the declaration visible to %s', (caller, file) => {
    const calls = getRelationships(result(), 'CALLS').filter(({ source }) => source === caller);
    expect(calls.map(({ rel }) => rel.targetId)).toEqual([
      expect.stringContaining('Function:' + file + ':'),
    ]);
  });

  it.each(['local', 'inner'])(
    'keeps one function for %s across unnamed namespace blocks',
    (name) => {
      expect(
        getNodesByLabelFull(result(), 'Function').filter((node) => node.name === name),
      ).toHaveLength(1);
    },
  );
});

describe('C++ invalid namespace alias calls', () => {
  const invalid = useFixture('cpp-namespace-alias-rejections', {
    'decoy.cpp': 'namespace x { void work(); } namespace y { void work(); }',
    'conflict.cpp': `namespace source { int value; void work(); namespace impl { void work(); } }
int occupied;
namespace occupied = source;
void variable() { occupied::work(); }
namespace client {
using source::value;
namespace value = source;
void imported() { value::work(); }
}
void block() {
  { using namespace source; }
  namespace escaped = impl;
  escaped::work();
}`,
    'main.cpp': `namespace lib { void work(); void pick(int); }
void early() { x::work(); }
namespace x = lib;
void escaped() { { namespace y = lib; } y::work(); }
void bad_conversion() { x::pick("text"); }
void no_template() { x::pick<int>(1); }
namespace first { void choose(long); void choose(unsigned long); }
namespace second { void choose(int); }
namespace a = first;
void tied() { a::choose(1); }
namespace mixed {
inline namespace v1 { namespace api = first; }
inline namespace v2 { namespace api = second; }
}
void ambiguous() { mixed::api::choose(1); }
namespace empty { namespace x {} }
namespace empty { void hidden() { x::work(); } }
namespace later {}
namespace z = later;
void before_using() { z::work(); }
namespace later { using lib::work; }
namespace api { namespace detail { void work(); } }
namespace client {
namespace api {}
namespace wrong = api::detail;
void missing_child() { wrong::work(); }
}
namespace conflict {
inline namespace v1 { namespace api {} }
inline namespace v2 { namespace api {} }
namespace wrong = api::detail;
void ambiguous_head() { wrong::work(); }
}`,
  });

  it('does not borrow a declaration from another file, scope or overload', () => {
    expect(getRelationships(invalid(), 'CALLS')).toEqual([]);
  });
});

describe('C++ aliases of the global std', () => {
  const source = `namespace lib { namespace std { void work(); } }
using namespace lib;
namespace api = ::std;
void call() { api::work(); }`;
  const own = useFixture('cpp-global-std-own', { 'main.cpp': source });
  const standard = useFixture('cpp-global-std-header', {
    'main.cpp': '#include <vector>\n' + source,
  });
  const sameName = useFixture('cpp-global-std-same-name', {
    'other/vector': 'void unrelated();',
    'main.cpp': '#include <vector>\n' + source,
  });
  const notStandard = useFixture('cpp-global-std-other-library', {
    'main.cpp': '#include <unistd.h>\n#include <sdk/api>\n' + source,
  });
  const project = useFixture('cpp-global-std-project-header', {
    'main.cpp': '#include "config.h"\n' + source,
  });
  const unqualified = useFixture('cpp-global-std-unqualified', {
    'main.cpp': '#include <vector>\n' + source.replace('::std', 'std'),
  });
  const later = useFixture('cpp-global-std-later-header', {
    'main.cpp': source.replace('void call()', '#include <vector>\nvoid call()'),
  });

  it.each([
    ['no header', own],
    ['a missing project header', project],
    ['a header that is not part of the standard library', notStandard],
    ['a library header after the alias', later],
  ] as const)('finds the nominated std with %s', (_, result) => {
    expect(getRelationships(result(), 'CALLS').map(({ target }) => target)).toEqual(['work']);
  });

  it.each([
    ['is not indexed', standard],
    ['only shares its name with an indexed file', sameName],
    ['makes the name std ambiguous', unqualified],
  ] as const)('expects a hidden global std if a library header %s', (_, result) => {
    expect(getRelationships(result(), 'CALLS')).toEqual([]);
  });
});

it('C++ namespace alias next to a header that is not from the standard library', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#include <vendor>
namespace lib { namespace std { void run() {} } }
using namespace lib;
namespace api = std;
void call() { api::run(); }`,
    },
    ['call -> run'],
  ));
