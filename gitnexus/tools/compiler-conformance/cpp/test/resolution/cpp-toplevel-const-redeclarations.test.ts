/**
 * A C++ prototype and its definition are one function (#4500).
 *
 * Top-level const on a by-value parameter, including `int* const`, is not part
 * of the signature. `g++` links `f(1)` and `k(&n)` to those definitions.
 */
import { describe, expect, it, getRelationships, useFixture } from '../../../support/fixtures.js';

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
