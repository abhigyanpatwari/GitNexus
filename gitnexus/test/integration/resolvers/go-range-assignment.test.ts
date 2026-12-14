import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { compareCodeUnits } from '../../../tools/compiler-conformance/compare.mjs';
import { FIXTURES, type PipelineResult, runPipelineFromRepo } from './helpers.js';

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
    ['anonymous', 27],
    ['mutable', 33],
    ['concrete', 57],
  ] as const)('uses the iteration value in %s at line %i', (caller, line) => {
    expect(targets(caller, line)).toEqual([['CALLS', 'Method:main.go:Item.Visit#0']]);
  });

  it.each([
    ['named', 18],
    ['named', 22],
    ['mutable', 37],
    ['mutable', 39],
    ['throughInterface', 51],
  ] as const)('preserves the declared interface dispatch in %s at line %i', (caller, line) => {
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
