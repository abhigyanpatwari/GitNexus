import {
  describe,
  it,
  expect,
  beforeAll,
  FIXTURES,
  getRelationships,
  edgeSet,
  runPipelineFromRepo,
  type PipelineResult,
} from '../../../support/fixtures.js';
import path from 'path';

const runFixture = (name: string): Promise<PipelineResult> =>
  runPipelineFromRepo(path.join(FIXTURES, name), () => {});

const callsOf = (result: PipelineResult): string[] =>
  edgeSet(
    getRelationships(result, 'CALLS').filter((edge) => edge.rel.reason === 'callable-value-flow'),
  );

describe('Dart callable chosen by `??` / `?:`', () => {
  let result: PipelineResult;
  beforeAll(async () => {
    result = await runFixture('dart-callable-alternatives');
  }, 60000);

  it('`override ?? fn` reaches fn', () => {
    expect(callsOf(result)).toContain('ifNull → runSweep');
  });

  it('`fn ?? fallback` reaches fn through the LEFT operand', () => {
    expect(callsOf(result)).toContain('callableLeft → runLeft');
  });

  it('`c ? f : g` reaches both branches', () => {
    expect(callsOf(result)).toEqual(
      expect.arrayContaining(['conditional → runThen', 'conditional → runElse']),
    );
  });
});
