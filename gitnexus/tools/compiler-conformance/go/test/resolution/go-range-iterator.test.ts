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

describe('Go iteration over a yield function', () => {
  let result: PipelineResult;
  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'go-range-iterator'), () => {}, {
      skipGraphPhases: true,
    });
  }, 60_000);

  it.each([
    ['valid', 'named', 14, 'Key'],
    ['valid', 'named', 16, 'Item'],
    ['valid', 'named', 18, 'Key'],
    ['valid', 'pairs', 22, 'Key'],
    ['valid', 'pairs', 23, 'Item'],
    ['valid', 'direct', 28, 'Item'],
    ['namesake', 'named', 11, 'int'],
    ['scalar', 'mixed', 9, 'Item'],
  ] as const)('resolves %s/%s at line %d to %s.Visit', (pkg, caller, line, owner) => {
    const calls = [...result.graph.iterRelationships()].filter(
      (edge) =>
        edge.type === 'CALLS' &&
        edge.sourceId === `Function:${pkg}/main.go:${caller}` &&
        edge.id.split(':').at(-4) === String(line),
    );
    expect(calls.map((edge) => edge.targetId)).toEqual([`Method:${pkg}/main.go:${owner}.Visit#0`]);
  });

  it.each([
    ['invalid', 13],
    ['invalid', 18],
    ['invalid', 23],
    ['invalid', 31],
    ['scalar', 8],
  ] as const)('refuses the invalid receiver in %s at line %d', (pkg, line) => {
    const edges = [...result.graph.iterRelationships()].filter(
      (edge) =>
        edge.sourceId.startsWith(`Function:${pkg}/main.go:`) &&
        edge.id.split(':').at(-4) === String(line) &&
        edge.targetId.endsWith('.Visit#0'),
    );
    expect(edges).toEqual([]);
    for (const siteKind of ['call', 'read']) {
      expect(result.resolutionOutcomes).toContainEqual(
        expect.objectContaining({
          kind: 'suppressed',
          reason: 'receiver-type-unresolved',
          declineDetail: 'untyped-binder',
          siteKind,
          name: 'Visit',
          filePath: `${pkg}/main.go`,
          range: expect.objectContaining({ startLine: line }),
        }),
      );
    }
  });
});
