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

// Only flow edges count: Kotlin's `::fn` reference alone already yields a
// `local-call` edge to fn, which would make its assertions vacuous.
const callsOf = (result: PipelineResult): string[] =>
  edgeSet(
    getRelationships(result, 'CALLS').filter((edge) => edge.rel.reason === 'callable-value-flow'),
  );

describe('Kotlin callable chosen by `?:` / `if` expression', () => {
  let result: PipelineResult;
  beforeAll(async () => {
    result = await runFixture('kotlin-callable-alternatives');
  }, 60000);

  it('`override ?: ::fn` reaches fn', () => {
    expect(callsOf(result)).toContain('elvis → runSweep');
  });

  it('`::fn ?: fallback` reaches fn through the LEFT operand', () => {
    expect(callsOf(result)).toContain('callableLeft → runLeft');
  });

  it('`if (c) ::f else ::g` reaches both branches', () => {
    expect(callsOf(result)).toEqual(
      expect.arrayContaining(['ifExpression → runThen', 'ifExpression → runElse']),
    );
  });

  // A braced branch nests its value in a `statements` node one level below
  // the `control_structure_body` wrapper.
  it('`if (c) { ::f } else { ::g }` reaches both branches', () => {
    expect(callsOf(result)).toEqual(
      expect.arrayContaining(['braced → runBracedThen', 'braced → runBracedElse']),
    );
  });

  it('a multi-statement branch keeps the whole `if` opaque', () => {
    expect(callsOf(result).filter((edge) => edge.startsWith('multiStatement →'))).toEqual([]);
  });
});
