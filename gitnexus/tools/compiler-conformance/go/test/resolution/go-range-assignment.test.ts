import {
  FIXTURES,
  beforeAll,
  describe,
  expect,
  it,
  runPipelineFromRepo,
  type PipelineResult,
} from '../../../support/fixtures.js';
import path from 'node:path';
import { compareCodeUnits } from '../../../compare.mjs';

describe('Go range assignment to existing variables', () => {
  let result: PipelineResult;
  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'go-range-assignment'), () => {}, {
      skipGraphPhases: true,
    });
  }, 60_000);

  function targets(caller: string, line: number, file = 'main.go') {
    const source = `Function:${file}:${caller}`;
    expect(result.graph.getNode(source)).toBeDefined();
    return [...result.graph.iterRelationships()]
      .filter(
        (edge) =>
          edge.sourceId === source &&
          edge.id.split(':').at(-4) === String(line) &&
          (edge.type === 'CALLS' || edge.type === 'ACCESSES'),
      )
      .map((edge) => [edge.type, edge.targetId])
      .sort((left, right) => compareCodeUnits(left[1], right[1]));
  }

  it.each([
    ['named', 20],
    ['mutable', 33],
  ] as const)(
    'keeps the static interface and only the proven implementation in %s',
    (caller, line) => {
      expect(targets(caller, line)).toEqual([
        ['CALLS', 'Method:main.go:Action.Visit#0'],
        ['CALLS', 'Method:main.go:Item.Visit#0'],
      ]);
    },
  );

  it.each([
    ['named', 20],
    ['anonymous', 27],
    ['mutable', 33],
  ] as const)('marks the runtime target as interface dispatch in %s', (caller, line) => {
    const edges = [...result.graph.iterRelationships()].filter(
      (edge) =>
        edge.sourceId === 'Function:main.go:' + caller &&
        edge.id.split(':').at(-4) === String(line) &&
        edge.reason === 'interface-dispatch',
    );
    expect(edges.map((edge) => edge.targetId)).toEqual(['Method:main.go:Item.Visit#0']);
  });

  it('uses only the concrete method for a concrete receiver', () => {
    expect(targets('concrete', 57)).toEqual([['CALLS', 'Method:main.go:Item.Visit#0']]);
  });

  it.each([
    ['named', 18],
    ['named', 22],
    ['mutable', 37],
    ['mutable', 39],
    ['throughInterface', 51],
  ] as const)('preserves the declared interface dispatch in %s at line %d', (caller, line) => {
    expect(targets(caller, line)).toEqual(
      ['Action', 'Alternate', 'Item'].map((owner) => ['CALLS', `Method:main.go:${owner}.Visit#0`]),
    );
  });

  it('uses the definite assignment later in the iteration', () => {
    expect(targets('alwaysReassigned', 45)).toContainEqual([
      'CALLS',
      'Method:main.go:Alternate.Visit#0',
    ]);
  });

  it.each([
    ['badNamed', 10],
    ['badAnonymous', 15],
  ] as const)('refuses a member outside the declared method set in %s', (caller, line) => {
    const file = 'invalid/main.go';
    expect(targets(caller, line, file)).toEqual([]);
    expect(result.resolutionOutcomes).toContainEqual(
      expect.objectContaining({
        filePath: file,
        name: 'OnlyItem',
        siteKind: 'call',
        kind: 'suppressed',
        candidateIds: [],
        range: expect.objectContaining({ startLine: line }),
      }),
    );
  });
});
