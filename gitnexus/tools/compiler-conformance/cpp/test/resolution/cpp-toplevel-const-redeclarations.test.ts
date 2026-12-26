/**
 * A C++ prototype and its definition are one function (#4500).
 *
 * Top-level const on a by-value parameter, including `int* const`, is not part
 * of the signature. `g++` links `f(1)` and `k(&n)` to those definitions.
 */
import { assertCachedCalls } from '../../../support/cached-calls.js';
import {
  describe,
  expect,
  getNodesByLabel,
  getRelationships,
  it,
  useFixture,
} from '../../../support/fixtures.js';

const source = `void same(int);
void same(int x) {}
void value(int);
void value(const int x) {}
void pointer(int* p);
void pointer(int* const p) {}
void callSame() { same(1); }
void callValue() { value(1); }
void callPointer() { int n = 0; pointer(&n); }
void pick(int);
void pick(int x) {}
void pick(double);
void pick(double x) {}
void callPick() { pick(1); }
void defaults(int x = 1);
void defaults(int x) {}
void callDefault() { defaults(); }
void callDefaultArg() { defaults(2); }
void pair(int a, int b = 1);
void pair(int a, int b) {}
void callPair() { pair(1); }
void callPairBoth() { pair(1, 2); }
`;

describe('C++ prototype and definition identity', () => {
  const fixture = useFixture('cpp-toplevel-const-redeclarations', { 'main.cpp': source });

  it('publishes one node per signature even if the declaration and definition differ in top-level const', () => {
    const functions = getNodesByLabel(fixture(), 'Function');
    for (const name of ['same', 'value', 'pointer', 'defaults', 'pair']) {
      expect(
        functions.filter((n) => n === name),
        name,
      ).toHaveLength(1);
    }
    expect(functions.filter((n) => n === 'pick')).toHaveLength(2);
  });

  it.each([
    ['callSame', 'same', 'Function:main.cpp:same#1~int'],
    ['callValue', 'value', 'Function:main.cpp:value#1~int'],
    ['callPointer', 'pointer', 'Function:main.cpp:pointer#1~int~shape:int:none:pointer:1'],
    ['callPick', 'pick', 'Function:main.cpp:pick#1~int'],
    ['callDefault', 'defaults', 'Function:main.cpp:defaults#1~int'],
    ['callDefaultArg', 'defaults', 'Function:main.cpp:defaults#1~int'],
    ['callPair', 'pair', 'Function:main.cpp:pair#2~int,int'],
    ['callPairBoth', 'pair', 'Function:main.cpp:pair#2~int,int'],
  ])('links %s to the unique %s function', (caller, _name, target) => {
    const result = fixture();
    const calls = getRelationships(result, 'CALLS').filter((edge) => edge.source === caller);
    expect(calls.map(({ rel }) => rel.targetId)).toEqual([target]);
  });
});

describe('C++ default arguments are local to the translation unit', () => {
  const headers = {
    'Hidden.hpp': 'namespace api { struct Tag; void match(Tag, int = 1); }\n',
    'Bare.hpp': 'namespace api { struct Tag {}; void match(Tag, int); }\n',
    'Test.cpp': `#include "Bare.hpp"
void badAdl(api::Tag x) { match(x); }
void badNs(api::Tag x) { api::match(x); }
void goodAdl(api::Tag x) { match(x, 1); }
void goodNs(api::Tag x) { api::match(x, 1); }
`,
  };
  const prototypes = useFixture('cpp-hidden-default', headers);
  const body = useFixture('cpp-hidden-default-body', {
    ...headers,
    'Impl.cpp': '#include "Bare.hpp"\nnamespace api { void match(Tag, int) {} }\n',
  });

  it('uses defaults only from included headers, even when the definition is indexed', () => {
    for (const [fixture, file] of [
      [prototypes, 'Bare.hpp'],
      [body, 'Impl.cpp'],
    ] as const) {
      const calls = getRelationships(fixture(), 'CALLS').filter((edge) => edge.target === 'match');
      expect(calls.map((edge) => edge.source).sort()).toEqual(['goodAdl', 'goodNs']);
      for (const { rel } of calls) expect(rel.targetId).toBe(`Function:${file}:match#2~Tag,int`);
    }
  });
});

describe('C++ associated namespaces of parameter types', () => {
  const fixture = useFixture('cpp-adl-callback-alias', {
    'callback.cpp': `namespace api {
struct Callback {};
struct Handler {};
void invoke(Callback) {}
void handle(Handler) {}
inline namespace v3 { void receive(void (*)()) {} }
void start() {}
struct Task { void resume(); };
void kickoff();
}
using Callback = void (*)();
typedef void (*Handler)(int);
void alias(Callback cb) { invoke(cb); }
void pointer(Handler cb) { handle(cb); }
void qualified(api::Callback cb) { invoke(cb); }
void nested(api::Handler cb) { handle(cb); }
void imported(Callback cb) { using api::receive; receive(cb); }
void incompatible(Handler cb) { using api::receive; receive(cb); }
void invisible(Callback cb) { receive(cb); }
void api::Task::resume() { start(); }
void api::kickoff() { start(); }
namespace api { namespace detail { void reopened() { start(); } } }`,
  });

  it('keeps callback aliases separate from same-named classes', () => {
    const calls = getRelationships(fixture(), 'CALLS');
    const pairs = calls.map((edge) => [edge.source, edge.target]);
    expect(pairs.sort(([a], [b]) => a.localeCompare(b))).toEqual([
      ['imported', 'receive'],
      ['kickoff', 'start'],
      ['nested', 'handle'],
      ['qualified', 'invoke'],
      ['reopened', 'start'],
      ['resume', 'start'],
    ]);
  });
});

it('replays callback declarations from included headers without adding a namesake class', async () => {
  await assertCachedCalls(
    {
      'callbacks.hpp': `#pragma once
namespace api {
struct Callback {};
struct Handler {};
void invoke(Callback cb) {}
void handle(Handler cb) {}
inline namespace v3 { void take(void (*f)()) {} }
}
using Callback = void (*)();
typedef void (*Handler)(int);
`,
      'entry.hpp': '#include "callbacks.hpp"\n',
      'caller.cpp': `namespace api { void early(void (*cb)()) { take(cb); } }
#include "entry.hpp"
void wrong(Callback cb) { invoke(cb); }
void mismatch(Handler cb) { using api::take; take(cb); }
void hidden(Handler cb) { handle(cb); }
void invisible(Callback cb) { take(cb); }
void right(api::Callback cb) { invoke(cb); }
void valid(Callback cb) { using api::take; take(cb); }
namespace api { void reopened(::Callback cb) { take(cb); } }
`,
    },
    [
      'Function:caller.cpp:reopened#1~Callback -> Function:callbacks.hpp:take#1~void~shape:void:none:pointer:1:void()',
      'Function:caller.cpp:right#1~Callback -> Function:callbacks.hpp:invoke#1~Callback',
      'Function:caller.cpp:valid#1~Callback -> Function:callbacks.hpp:take#1~void~shape:void:none:pointer:1:void()',
    ],
  );
}, 120_000);

describe('qualified factory through a forwarding header', () => {
  const fixture = useFixture('cpp-forwarded-factory', {
    'mod.hpp': 'namespace rp { struct C { int m(){return 1;} }; C make(); }\n',
    'mod.cpp': '#include "mod.hpp"\nnamespace rp { C make() { return {}; } }\n',
    'api.hpp': '#include "mod.hpp"\n',
    'other.hpp': 'struct C { int m(){return 2;} };\n',
    'main.cpp': '#include "api.hpp"\n#include "other.hpp"\nint run(){ return rp::make().m(); }\n',
  });

  it('calls the definition and resolves the return type in the visible declaration', () => {
    const calls = getRelationships(fixture(), 'CALLS').filter((edge) => edge.source === 'run');
    const targets = calls.map(({ rel }) => rel.targetId);
    expect(targets).toHaveLength(2);
    expect(targets).toContain('Function:mod.cpp:make#0');
    expect(targets).toContain('Method:mod.hpp:rp.C.m#0');
  });
});
