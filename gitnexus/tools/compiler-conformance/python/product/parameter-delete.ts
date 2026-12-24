import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  getRelationships,
  getResolutionOutcomes,
  useDirectoryFixture,
} from '../support/fixtures.js';

describe('Explicit deletion of a Python parameter', () => {
  const result = useDirectoryFixture('lang-resolution/python-parameter-delete');
  function markTargets(caller: string): string[] {
    const sourceId = 'Function:app.py:' + caller;
    assert.ok(result().graph.getNode(sourceId), caller);
    return getRelationships(result(), 'CALLS')
      .filter((edge) => edge.rel.sourceId === sourceId && edge.target === 'mark')
      .map((edge) => edge.rel.targetId);
  }

  for (const [caller, line] of [
    ['deleted', 12],
    ['initial', 17],
  ] as const) {
    it('reports why ' + caller + ' cannot call mark', () => {
      assert.deepEqual(markTargets(caller), []);
      const outcomes = getResolutionOutcomes(result()).filter(
        (site) =>
          site.kind === 'suppressed' &&
          site.filePath === 'app.py' &&
          site.siteKind === 'call' &&
          site.name === 'mark' &&
          site.range.startLine === line &&
          site.range.startCol === 11,
      );
      assert.equal(outcomes.length, 1);
      const [outcome] = outcomes;
      assert.equal(outcome.kind, 'suppressed');
      assert.equal(outcome.reason, 'receiver-type-unresolved');
      assert.equal(outcome.declineDetail, 'untyped-binder');
      assert.equal(typeof outcome.binderScopeId, 'string');
      assert.deepEqual(outcome.candidateIds, []);
    });
  }

  for (const caller of ['restored', 'sibling']) {
    it('keeps the surviving receiver in ' + caller, () => {
      assert.deepEqual(markTargets(caller), ['Method:app.py:A.mark#0']);
    });
  }
});
