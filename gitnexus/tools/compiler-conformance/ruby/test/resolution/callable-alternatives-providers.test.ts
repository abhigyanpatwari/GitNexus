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

describe('Ruby statement-bodied `if` as a callable source', () => {
  let result: PipelineResult;
  beforeAll(async () => {
    result = await runFixture('ruby-callable-alternatives');
  }, 60000);

  it('single-statement branches each reach their callable', () => {
    expect(callsOf(result)).toEqual(
      expect.arrayContaining(['single_statement_if → run_then', 'single_statement_if → run_else']),
    );
  });

  it('an identifier read inside a multi-statement branch does not flow into the binding', () => {
    expect(callsOf(result)).not.toContain('statement_if → run_other');
  });

  it('a multi-statement branch is skipped while its sibling branch still flows', () => {
    expect(callsOf(result)).toContain('statement_if → run_sweep');
  });

  it('a multi-statement `elsif` does not hide the branches around it', () => {
    expect(callsOf(result)).toEqual(
      expect.arrayContaining(['elsif_chain → run_a', 'elsif_chain → run_b']),
    );
    expect(callsOf(result)).not.toContain('elsif_chain → run_inner');
  });
});
