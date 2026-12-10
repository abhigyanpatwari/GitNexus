import { describe, expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';

// Each translation unit was checked independently with g++ -std=c++20 -O0.
// A zero denotes a rejected call. Positive lines identify the selected definition.
const programs = [
  {
    name: 'decay of a named function reference',
    caller: 'caller',
    callee: 'pick',
    line: 1,
    source: `int pick(int (*f)()) { return 1; }
int pick(bool&&) { return 2; }
int caller(int (&g)()) { return pick(g); }`,
  },
  {
    name: 'ambiguous',
    caller: 'probe_amb',
    callee: 'byval',
    line: 0,
    source: `int byval(int) { return 1; }
int byval(const int&) { return 2; }
int probe_amb() { return byval(1); }`,
  },
  {
    name: 'bind no fallback',
    caller: 'probe_bad',
    callee: 'nogo',
    line: 0,
    source: `int nogo(int&&) { return 1; }
int nogo(double&) { return 2; }
int probe_bad(int x) { return nogo(x); }`,
  },
  {
    name: 'bind temporary',
    caller: 'probe_conversion',
    callee: 'refgo',
    line: 3,
    source: `int refgo(int&&) { return 1; }
int refgo(double&) { return 2; }
int refgo(...) { return 3; }
int probe_conversion(int x) { return refgo(x); }`,
  },
  {
    name: 'int long',
    caller: 'litprobe',
    callee: 'aliased',
    line: 2,
    source: `int aliased(long&&) { return 1; }
int aliased(const int&) { return 2; }
int litprobe() { return aliased(1); }`,
  },
  {
    // [dcl.init.ref]: only a non-volatile const lvalue reference binds the prvalue 1, so
    // g++ -std=c++20 skips const volatile int& and runs the ellipsis overload (line 3).
    name: 'volatile ref',
    caller: 'volprobe',
    callee: 'bindcv',
    line: 3,
    source: `int bindcv(int&) { return 1; }
int bindcv(const volatile int&) { return 2; }
int bindcv(...) { return 3; }
int volprobe() { return bindcv(1); }`,
  },
  {
    name: 'per-level cv loss',
    caller: 'caller',
    callee: 'pick',
    line: 2,
    source: `int pick(const int**) { return 1; }
int pick(volatile int* const*) { return 2; }
int caller(int* const* p) { return pick(p); }`,
  },
  {
    name: 'different pointer depths',
    caller: 'caller',
    callee: 'pick',
    line: 2,
    source: `int pick(int**) { return 1; }
int pick(const int*) { return 2; }
int caller(int* p) { return pick(p); }`,
  },
  {
    name: 'incomparable qualifications',
    caller: 'caller',
    callee: 'pick',
    line: 0,
    source: `int pick(int* volatile*) { return 1; }
int pick(const int* const*) { return 2; }
int caller(int** p) { return pick(p); }`,
  },
  {
    name: 'four-level qualification versus bool',
    caller: 'caller',
    callee: 'pick',
    line: 1,
    source: `int pick(const volatile int* const volatile* const volatile* const volatile*) { return 1; }
int pick(bool) { return 2; }
int caller(int**** p) { return pick(p); }`,
  },
  {
    name: 'different arithmetic pointees',
    caller: 'caller',
    callee: 'pick',
    line: 0,
    source: `int pick(bool*) { return 1; }
int pick(double) { return 2; }
int caller(int* p) { return pick(p); }`,
  },
  {
    name: 'conversion to bool lvalue reference',
    caller: 'caller',
    callee: 'pick',
    line: 0,
    source: `int pick(bool&) { return 1; }
int pick(double) { return 2; }
int caller(int* p) { return pick(p); }`,
  },
  {
    name: 'named pointer and rvalue reference',
    caller: 'caller',
    callee: 'pick',
    line: 2,
    source: `int pick(int*&&) { return 1; }
int pick(const int*) { return 2; }
int caller(int* p) { return pick(p); }`,
  },
  {
    name: 'void pointer and nested const',
    caller: 'caller',
    callee: 'pick',
    line: 2,
    source: `struct X {};
int pick(void*) { return 1; }
int pick(X) { return 2; }
int caller(const int** p) { return pick(p); }`,
  },
  {
    name: 'qualified void pointer versus bool',
    caller: 'caller',
    callee: 'pick',
    line: 1,
    source: `int pick(const void*) { return 1; }
int pick(bool) { return 2; }
int caller(int* p) { return pick(p); }`,
  },
  {
    name: 'function pointer to void pointer',
    caller: 'caller',
    callee: 'pick',
    line: 0,
    source: `int pick(void*) { return 1; }
int pick(double) { return 2; }
int caller(int (*p)()) { return pick(p); }`,
  },
  {
    name: 'void double pointer',
    caller: 'caller',
    callee: 'pick',
    line: 0,
    source: `int pick(void**) { return 1; }
int pick(double) { return 2; }
int caller(int* p) { return pick(p); }`,
  },
  {
    name: 'local array decay',
    caller: 'caller',
    callee: 'pick',
    line: 3,
    source: `int pick(int&) { return 1; }
int pick(const int&) { return 2; }
int pick(int*) { return 3; }
int caller() { int xs[2]{}; return pick(xs); }`,
  },
  {
    name: 'array parameter adjustment',
    caller: 'caller',
    callee: 'pick',
    line: 3,
    source: `int pick(int&) { return 1; }
int pick(const int&) { return 2; }
int pick(int*) { return 3; }
int caller(int xs[]) { return pick(xs); }`,
  },
  {
    name: 'unrelated pointees versus qualified void',
    caller: 'caller',
    callee: 'pick',
    line: 1,
    source: `int pick(const void*) { return 1; }
int pick(char*) { return 2; }
int caller(int* p) { return pick(p); }
int main() { return caller(nullptr) != 1; }`,
  },
  {
    name: 'literal wider than int',
    caller: 'wide',
    callee: 'take',
    line: 1,
    source: `int take(int) { return 1; }
int take(...) { return 2; }
int wide() { return take(2147483648); }`,
  },
  {
    name: 'float promotion',
    caller: 'promoted',
    callee: 'pick',
    line: 1,
    source: `int pick(double) { return 1; }
int pick(int) { return 2; }
int pick(...) { return 3; }
int promoted(float f) { return pick(f); }`,
  },
  {
    name: 'short promotion',
    caller: 'promoted',
    callee: 'pick',
    line: 1,
    source: `int pick(int) { return 1; }
int pick(double) { return 2; }
int pick(...) { return 3; }
int promoted(short s) { return pick(s); }`,
  },
  {
    name: 'reference to a pointer, exact over const pointer',
    caller: 'caller',
    callee: 'pick',
    line: 1,
    source: `int pick(int*&) { return 1; }
int pick(int* const&) { return 2; }
int caller(int* p) { return pick(p); }`,
  },
  {
    name: 'reference to a pointer to const, exact over const pointer',
    caller: 'caller',
    callee: 'pick',
    line: 1,
    source: `int pick(const int*&) { return 1; }
int pick(const int* const&) { return 2; }
int caller(const int* p) { return pick(p); }`,
  },
  {
    name: 'reference to a const pointer, fewer qualifiers added',
    caller: 'caller',
    callee: 'pick',
    line: 1,
    source: `int pick(int* const&) { return 1; }
int pick(int* const volatile&) { return 2; }
int caller(int* p) { return pick(p); }`,
  },
];
describe.each(programs)('$name', ({ source, caller, callee, line }) => {
  const fixture = useFixture('cpp-standard-conversion', { 'case.cpp': source });
  it('records the compiler-selected overload', () => {
    const result = fixture();
    const lines = getRelationships(result, 'CALLS')
      .filter((edge) => edge.source === caller && edge.target === callee)
      .map((edge) => result.graph.getNode(edge.rel.targetId)!.properties.startLine! + 1);
    expect(lines).toEqual(line === 0 ? [] : [line]);
  });
});

describe('reference to a qualified pointer', () => {
  const fixture = useFixture('cpp-pointer-reference', {
    'case.cpp': `int mutableRef(const int*&) { return 1; }
int mutableRef(...) { return 2; }
int convertedRvalue(const int*&&) { return 1; }
int convertedRvalue(...) { return 2; }
int constRef(int* const&) { return 1; }
int constRef(...) { return 2; }
int testMutable(int* p) { return mutableRef(p); }
int testRvalue(int* p) { return convertedRvalue(p); }
int testConst(int* p) { return constRef(p); }`,
  });
  it('distinguishes qualification of the pointer from qualification of its pointee', () => {
    const result = fixture();
    const calls = getRelationships(result, 'CALLS').filter((edge) =>
      edge.source.startsWith('test'),
    );
    const targets = calls
      .sort((left, right) => left.source.localeCompare(right.source))
      .map((edge) => [
        edge.source,
        result.graph.getNode(edge.rel.targetId)!.properties.startLine! + 1,
      ]);
    expect(targets).toEqual([
      ['testConst', 5],
      ['testMutable', 2],
      ['testRvalue', 4],
    ]);
  });
});
