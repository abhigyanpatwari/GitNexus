import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  mock,
  getRelationships,
  useFixture,
} from '../../../support/fixtures.js';
import * as flow from '../../../../../dist/core/ingestion/scope-resolution/passes/callable-value-flow.js';

const spy = mock.fn(flow.emitCallableValueFlow);
mock.module(
  new URL(
    '../../../../../dist/core/ingestion/scope-resolution/passes/callable-value-flow.js',
    import.meta.url,
  ),
  {
    namedExports: { ...flow, emitCallableValueFlow: spy },
  },
);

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

describe.each(['c'])('cross-file .%s function pointer', (ext) => {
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
    spy.mock.mockImplementation((input) => {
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
    spy.mock.restore();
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
