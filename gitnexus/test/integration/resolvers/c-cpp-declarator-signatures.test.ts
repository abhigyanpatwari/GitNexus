import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as flow from '../../../src/core/ingestion/scope-resolution/passes/callable-value-flow.js';
import { getRelationships, useFixture } from './helpers.js';

describe('visible C prototypes alongside old-style declarations', () => {
  const result = useFixture(
    'c-prototype-order',
    {
      'main.c': `int first();
int first(int value);
int last(int value);
int last();
int legacy();
int wrongFirst(void) { return first(); }
int wrongLast(void) { return last(1, 2); }
int valid(void) { return first(1) + last(2); }
int before(void) { return legacy(); }
int legacy(int value) { return value; }
int after(void) { return legacy(); }
int first(int value) { return value; }
int last(int value) { return value; }
int near(int); int wrongNear(void) { return near(); } int near(int n) { return n; }`,
    },
    { skipGraphPhases: true },
  );

  it('uses the prototype in either order and never applies a later prototype retroactively', () => {
    const calls = getRelationships(result(), 'CALLS').map(({ source, target }) => [source, target]);
    expect(calls).toHaveLength(3);
    expect(calls).toEqual(
      expect.arrayContaining([
        ['valid', 'first'],
        ['valid', 'last'],
        ['before', 'legacy'],
      ]),
    );
  });

  it('attributes a rejected call only to declarations visible at its position', () => {
    const evidence = (result().resolutionOutcomes ?? []).flatMap((outcome) =>
      outcome.kind === 'suppressed' && outcome.detail === 'c-prototype-arity'
        ? [[outcome.name, outcome.candidateIds]]
        : [],
    );
    expect(evidence).toHaveLength(4);
    expect(evidence).toEqual(
      expect.arrayContaining([
        ['first', ['def:main.c#1:0:Function:first', 'def:main.c#2:0:Function:first']],
        ['last', ['def:main.c#3:0:Function:last', 'def:main.c#4:0:Function:last']],
        ['legacy', ['def:main.c#5:0:Function:legacy', 'def:main.c#10:0:Function:legacy']],
        ['near', ['def:main.c#14:0:Function:near']],
      ]),
    );
  });
});

describe.each(['int **p', 'int *(*p)'])('C callback parameter declared as %s', (param) => {
  const result = useFixture(
    'c-callback-declarator',
    {
      'invoke.c': `void invoke(${param}, void (*callback)(void)) { callback(); }`,
      'main.c': `int calls;
void target(void) { ++calls; }
void invoke(int **p, void (*callback)(void));
int main(void) {
  int *p = 0;
  invoke(&p, target);
  return calls != 1;
}`,
    },
    { skipGraphPhases: true },
  );

  it('propagates the callback to its invocation in the definition', () => {
    const edges = getRelationships(result(), 'CALLS').filter((edge) => edge.source === 'invoke');
    expect(edges.map((edge) => [edge.sourceFilePath, edge.targetFilePath, edge.target])).toEqual([
      ['invoke.c', 'main.c', 'target'],
    ]);
  });
});

describe.each(['c', 'cpp'])('cross-file .%s function pointer', (ext) => {
  const result = useFixture(
    'pointer-declarator',
    {
      [`main.${ext}`]: `void target(int **p);
int main(void) {
  int i=0, *p=&i;
  void (*assigned)(int **) = target;
  assigned(&p);
  return i != 2;
}`,
      [`target.${ext}`]: 'void target(int *(*p)) { **p = 2; }',
    },
    { skipGraphPhases: true },
  );

  it('targets the definition with the equivalent parenthesized type', () => {
    const edges = getRelationships(result(), 'CALLS').filter((edge) => edge.source === 'main');
    expect(edges.map((edge) => [edge.target, edge.targetFilePath, edge.rel.reason])).toEqual([
      ['target', `target.${ext}`, 'callable-value-flow'],
    ]);
  });
});

describe('a signature with incomplete qualification evidence', () => {
  let omittedQualification = false;
  const emit = flow.emitCallableValueFlow;
  beforeAll(() => {
    vi.spyOn(flow, 'emitCallableValueFlow').mockImplementation((input) => {
      for (const def of input.scopes.defs.byId.values()) {
        if (def.filePath !== 'target.c') continue;
        const type = def.parameterTypeClasses?.[0];
        if (type?.cvLevels === undefined) continue;
        // Model a producer that supplies pointer depth and aggregate cv only.
        delete type.cvLevels;
        omittedQualification = true;
      }
      return emit(input);
    });
  });
  afterAll(() => {
    vi.restoreAllMocks();
  });
  const result = useFixture(
    'incomplete-qualification',
    {
      'main.c': `void target(int **p);
int main(void) {
  int i=0, *p=&i;
  void (*assigned)(int **) = target;
  assigned(&p);
  return i != 2;
}`,
      'target.c': 'void target(int **p) { **p = 2; }',
    },
    { skipGraphPhases: true },
  );

  it('joins the prototype with the unique compatible definition', () => {
    expect(omittedQualification).toBe(true);
    const edges = getRelationships(result(), 'CALLS').filter((edge) => edge.source === 'main');
    expect(edges.map((edge) => edge.targetFilePath)).toEqual(['target.c']);
  });
});

describe('virtual dispatch with incomplete multilevel qualifiers', () => {
  let omittedQualification = false;
  const emit = flow.emitCallableValueFlow;
  beforeAll(() => {
    vi.spyOn(flow, 'emitCallableValueFlow').mockImplementation((input) => {
      for (const def of input.scopes.defs.byId.values()) {
        if (def.qualifiedName !== 'VirtualDerived.choose') continue;
        const type = def.parameterTypeClasses?.[0];
        if (!type?.cvLevels) continue;
        delete type.cvLevels;
        omittedQualification = true;
      }
      return emit(input);
    });
  });
  afterAll(() => {
    vi.restoreAllMocks();
  });
  const result = useFixture(
    'incomplete-virtual-signature',
    {
      'probes.cpp': `struct Base { virtual int choose(int* const*) {return 1;} };
struct VirtualDerived : Base { int choose(const int**) {return 2;} };
int invoke(VirtualDerived& v, int (Base::*p)(int* const*), int* const* arg){return (v.*p)(arg);}
int virtualProbe(){VirtualDerived v;return invoke(v, &Base::choose, nullptr);}`,
    },
    { skipGraphPhases: false },
  );
  it('keeps the base member selected by the pointer', () => {
    const edges = getRelationships(result(), 'CALLS').filter(
      (edge) => edge.source === 'invoke' && edge.target === 'choose',
    );
    expect(omittedQualification).toBe(true);
    expect(edges.map((edge) => edge.rel.targetId)).toEqual(['Method:probes.cpp:Base.choose#1']);
  });
});

describe('qualifiers at different pointer levels', () => {
  const result = useFixture(
    'different-pointer-levels',
    {
      'main.cpp': `void target(int* const*);
int main() {
  int i=0, *p=&i;
  void (*assigned)(int* const*) = target;
  assigned(&p);
  return i != 2;
}`,
      'target.cpp': `void target(const int**) {}
void target(int* const (*p)) { **p = 2; }`,
    },
    { skipGraphPhases: true },
  );

  it('joins the prototype only to the same qualified type', () => {
    const pipeline = result();
    const ids = getRelationships(pipeline, 'CALLS').filter((edge) => edge.source === 'main');
    expect(
      ids.map(({ targetFilePath, rel }) => [
        targetFilePath,
        pipeline.graph.getNode(rel.targetId)?.properties.startLine,
      ]),
    ).toEqual([['target.cpp', 1]]);
  });
});

const calls = [
  {
    label: 'logical and in a default',
    caller: 'defprobe',
    callee: 'defexpr',
    line: 1,
    source: `int defexpr(bool b = true && false) { return 1; }
int defexpr(int) { return 2; }
int defprobe(bool x) { return defexpr(x); }`,
  },
  {
    label: 'cast in a local initializer',
    caller: 'initprobe',
    callee: 'initcv',
    line: 1,
    source: `int initcv(int&) { return 1; }
int initcv(const int&) { return 2; }
int initprobe(int x) { int y = static_cast<const int&>(x); return initcv(y); }`,
  },
  {
    label: 'class template rvalue reference',
    caller: 'run',
    callee: 'sink',
    line: 3,
    source: `template<class T> struct Holder {
  int sink(T&&) { return 1; }
  int sink(const T&) { return 2; }
  int run(T& x) { return sink(x); }
};
int instantiate(int x) { return Holder<int>{}.run(x); }`,
  },
  {
    label: 'multiplication in an initializer',
    caller: 'caller',
    callee: 'pick',
    line: 2,
    source: `struct X {};
int pick(double) { return 1; }
int pick(X) { return 2; }
int caller() { int x = 2 * 3; return pick(x); }`,
  },
  {
    label: 'dereference in an initializer',
    caller: 'caller',
    callee: 'pick',
    line: 2,
    source: `struct X {};
int pick(double) { return 1; }
int pick(X) { return 2; }
int caller(int* p) { int x = *p; return pick(x); }`,
  },
  {
    label: 'arithmetic initializer with a void-pointer overload',
    caller: 'caller',
    callee: 'pick',
    line: 1,
    source: `int pick(double) { return 1; }
int pick(void*) { return 2; }
int caller() { int x = 2 * 3; return pick(x); }`,
  },
  {
    // g++ and clang++ report ambiguity for int (&)[2] versus int* on this mutable array.
    label: 'a local array can bind an array reference or decay to a pointer',
    caller: 'choose',
    callee: 'pick',
    line: undefined,
    source: `int pick(int (&)[2]);
int pick(int*);
int choose() {
  int xs[2]{};
  return pick(xs);
}`,
  },
  {
    label: 'an array parameter is already a pointer',
    caller: 'choose',
    callee: 'pick',
    line: 2,
    source: `int pick(int (&)[2]) { return 1; }
int pick(int*) { return 2; }
int choose(int xs[2]) { return pick(xs); }`,
  },
  {
    label: 'a decayed array cannot bind a mutable reference to a pointer',
    caller: 'choose',
    callee: 'pick',
    line: 2,
    source: `int pick(int*&) { return 1; }
int pick(...) { return 2; }
int choose() { int xs[2]{}; return pick(xs); }`,
  },
];

describe.each(calls)('$label', ({ source, caller, callee, line }) => {
  const result = useFixture(
    'declared-call-target',
    { 'case.cpp': source },
    { skipGraphPhases: true },
  );

  it('records the compiler result at the call site', () => {
    const pipeline = result();
    const edges = getRelationships(pipeline, 'CALLS').filter(
      (edge) => edge.source === caller && edge.target === callee,
    );
    expect(
      edges.map(({ rel }) => pipeline.graph.getNode(rel.targetId)?.properties.startLine),
    ).toEqual(line === undefined ? [] : [line - 1]);
  });
});

describe('array extents in function signatures', () => {
  const source = `int fold(int (&)[02]);
int fold(int (&value)[2]) { return 1; }
int distinct(int (&value)[02]) { return 2; }
int distinct(int (&value)[010]) { return 8; }
int callFold() { int values[2]{}; return fold(values); }
int callTwo() { int values[2]{}; return distinct(values); }
int callEight() { int values[8]{}; return distinct(values); }`;
  const fixture = useFixture(
    'cpp-array-extent-identity',
    { 'signature.cpp': source },
    { skipGraphPhases: true },
  );

  it('stores the declaration and definition of the same extent as one function', () => {
    const nodes = [...fixture().graph.iterNodes()].filter(
      (node) => node.label === 'Function' && node.properties.name === 'fold',
    );
    expect(nodes).toHaveLength(1);
  });

  it.each([
    ['callTwo', 'int distinct(int (&value)[02])'],
    ['callEight', 'int distinct(int (&value)[010])'],
  ])('anchors %s to the definition for its extent', (caller, declaration) => {
    const pipeline = fixture();
    const row = source.split('\n').findIndex((line) => line.startsWith(declaration));
    expect(row).toBeGreaterThanOrEqual(0);
    const targets = getRelationships(pipeline, 'CALLS').filter(
      (edge) => edge.source === caller && edge.target === 'distinct',
    );
    expect(
      targets.map(({ rel }) => pipeline.graph.getNode(rel.targetId)?.properties.startLine),
    ).toEqual([row]);
  });
});
