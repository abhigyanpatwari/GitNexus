import {
  FIXTURES,
  beforeAll,
  describe,
  expect,
  getRelationships,
  it,
  runPipelineFromRepo,
  type PipelineResult,
} from '../../../support/fixtures.js';
import path from 'node:path';

describe('Go range expression types', () => {
  let graph: PipelineResult;
  beforeAll(async () => {
    graph = await runPipelineFromRepo(path.join(FIXTURES, 'go-range-producer'), () => {}, {
      skipGraphPhases: true,
    });
  }, 60_000);

  function targets(kind: 'CALLS' | 'ACCESSES', caller: string, member: string): string[] {
    const sourceId = `Function:main.go:${caller}`;
    expect(graph.graph.getNode(sourceId)).toBeDefined();
    return getRelationships(graph, kind)
      .filter((edge) => edge.rel.sourceId === sourceId && edge.target === member)
      .map((edge) => edge.rel.targetId);
  }

  it.each([
    ['methodRows', 'Actual'],
    ['otherMethodRows', 'Actual'],
    ['packageRows', 'Wrong'],
    ['parameterRows', 'Actual'],
    ['aliasRows', 'Actual'],
    ['aliasPackageRows', 'Wrong'],
    ['parens', 'Actual'],
    ['fieldRows', 'Actual'],
  ])('uses the iteration variable’s type in %s', (caller, owner) => {
    expect(targets('CALLS', caller, 'Visit')).toEqual([`Method:main.go:${owner}.Visit#0`]);
    expect(targets('ACCESSES', caller, 'Visit')).toEqual([]);
  });

  it('records an untyped range binder when the producer belongs to the standard library', () => {
    expect(targets('CALLS', 'external', 'String')).toEqual([]);
    expect(targets('ACCESSES', 'external', 'String')).toEqual([]);
    for (const siteKind of ['call', 'read']) {
      expect(graph.resolutionOutcomes).toContainEqual(
        expect.objectContaining({
          kind: 'suppressed',
          siteKind,
          phase: 'receiver-bound-calls',
          filePath: 'main.go',
          name: 'String',
          reason: 'receiver-type-unresolved',
          declineDetail: 'untyped-binder',
          candidateIds: [],
        }),
      );
    }
  });

  it('keeps the reads of a method value and a function-valued field', () => {
    expect(targets('ACCESSES', 'methodValue', 'Visit')).toEqual(['Method:main.go:Actual.Visit#0']);
    expect(targets('ACCESSES', 'callback', 'Run')).toEqual(['Property:main.go:Hooks.Run']);
  });
});
