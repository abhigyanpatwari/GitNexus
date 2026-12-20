/**
 * A C++ prototype and its definition are one function (#4500).
 *
 * Top-level const on a by-value parameter, including `int* const`, is not part
 * of the signature. `g++` links `f(1)` and `k(&n)` to those definitions.
 */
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
