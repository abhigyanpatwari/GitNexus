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
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';

const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);

const runFixture = (name: string): Promise<PipelineResult> =>
  runPipelineFromRepo(path.join(FIXTURES, name), () => {});
const callsOf = (result: PipelineResult): string[] =>
  edgeSet(
    getRelationships(result, 'CALLS').filter((edge) => edge.rel.reason === 'callable-value-flow'),
  );

describe.skipIf(!swiftAvailable)('Swift callable chosen by `??` / `?:`', () => {
  let result: PipelineResult;
  beforeAll(async () => {
    result = await runFixture('swift-callable-alternatives');
  }, 60000);

  it('`override ?? fn` reaches fn', () => {
    expect(callsOf(result)).toContain('nilCoalescing → runSweep');
  });

  it('`fn ?? fallback` reaches fn through the LEFT operand', () => {
    expect(callsOf(result)).toContain('callableLeft → runLeft');
  });

  it('`c ? f : g` reaches both branches', () => {
    expect(callsOf(result)).toEqual(
      expect.arrayContaining(['ternary → runThen', 'ternary → runElse']),
    );
  });
});
