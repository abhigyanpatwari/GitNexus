import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { GLOBAL_NAME_FALLBACK_REASON } from '../../../../dist/core/graph/edge-reasons.js';
import { getRelationships } from '../../../../test/helpers/resolution-graph.ts';
import { compareCodeUnits } from '../../compare.mjs';
import { analyzeFixture } from '../fixture.ts';

describe('Go runtime interface dispatch', () => {
  let result;
  before(async () => {
    result = await analyzeFixture('compiler-conformance/go-runtime-dispatch');
  });

  function targets(file, method) {
    return getRelationships(result, 'CALLS')
      .filter(
        (edge) =>
          edge.sourceFilePath === file &&
          edge.target === method &&
          edge.rel.reason === 'interface-dispatch',
      )
      .map((edge) => edge.targetFilePath)
      .sort(compareCodeUnits);
  }

  it('reaches only the implementor of the receiver instantiation', () => {
    assert.deepEqual(targets('generic/runner.go', 'Check'), ['generic/string_validator.go']);
  });

  it('fans out to every implementor when no generics are involved', () => {
    assert.deepEqual(targets('plain/runner.go', 'Greet'), ['plain/loud.go', 'plain/quiet.go']);
  });
});

describe('Go package-private name fallback', () => {
  let result;
  before(async () => {
    result = await analyzeFixture('compiler-conformance/go-private-fallback');
  });

  it('keeps ordinary same-file resolution as a control', () => {
    const local = getRelationships(result, 'CALLS').find(
      (edge) => edge.source === 'UseItLocally' && edge.target === 'uniqueHelperXyz',
    );
    assert.ok(local);
    assert.notEqual(local.rel.reason, GLOBAL_NAME_FALLBACK_REASON);
  });

  for (const [name, title] of [
    ['uniqueHelperXyz', 'records the drop as a refusal rather than losing it silently'],
    ['uniqueWidget', 'refuses an unexported Go composite literal from another package'],
  ]) {
    it(title, () => {
      const refusals = result.resolutionOutcomes.filter(
        (outcome) => outcome.kind === 'fallback-refused' && outcome.name === name,
      );
      assert.ok(refusals.length > 0);
      assert.ok(refusals.every((outcome) => outcome.language === 'go'));
    });
  }
});
