import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  FIXTURES,
  getRelationships,
  getResolutionOutcomes,
  useDirectoryFixture,
} from '../support/fixtures.js';

const source = readFileSync(path.join(FIXTURES, 'python-parameter-flow', 'app.py'), 'utf8');
const expected = [
  ['skipped_and', 'A'],
  ['taken_and', 'B'],
  ['skipped_or', 'A'],
  ['taken_or', 'B'],
  ['zero_imaginary', 'A'],
  ['empty_string', 'A'],
  ['nonempty_string', 'B'],
  ['walrus_rhs', 'A'],
  ['skipped_ternary', 'A'],
  ['taken_else', 'B'],
  ['settled_ternary', 'B'],
  ['taken_guard', 'B'],
  ['same_conditional', 'A'],
  ['guard_captures', 'B'],
  ['later_case_guard', 'B'],
  ['guard_keeps_parameter', 'A'],
  ['manager_propagates', 'B'],
  ['manager_after_store', 'B'],
  ['terminal_if', 'A'],
  ['terminal_finally', 'A'],
  ['mixed_exits', 'A'],
  ['one_element', 'A'],
  ['first_iteration', 'A'],
  ['mixed_handler', 'A'],
];
const ambiguous = [
  'uncertain_and',
  'uncertain_ternary',
  'guard_undecided',
  'manager',
  'manager_value',
  'manager_ctor',
  'splat',
  'rebound_range',
  'repeatable',
  'handler_resumes',
];
const unresolvedReceivers = new Set(['manager', 'manager_value', 'handler_resumes']);

describe('Python parameter receivers on reachable paths', () => {
  const result = useDirectoryFixture('lang-resolution/python-parameter-flow');
  function markTargets(caller: string): string[] {
    const sourceId = 'Function:app.py:' + caller;
    assert.ok(result().graph.getNode(sourceId), caller);
    return getRelationships(result(), 'CALLS')
      .filter((edge) => edge.rel.sourceId === sourceId && edge.target === 'mark')
      .map((edge) => edge.rel.targetId);
  }
  for (const [caller, owner] of expected) {
    it(caller + ' calls ' + owner + '.mark', () => {
      assert.deepEqual(markTargets(caller), ['Method:app.py:' + owner + '.mark#0']);
    });
  }

  const lines = source.split('\n');
  for (const caller of ambiguous) {
    it(caller + ' has no unique target', () => {
      assert.deepEqual(markTargets(caller), []);
      const start = lines.findIndex((line) => line.startsWith('def ' + caller + '('));
      const use = lines.findIndex((line, index) => index > start && line.includes('p.mark()'));
      const outcomes = getResolutionOutcomes(result()).filter(
        (site) =>
          site.kind === 'suppressed' &&
          site.filePath === 'app.py' &&
          site.range.startLine === use + 1 &&
          site.range.startCol === lines[use]?.indexOf('p.mark()') &&
          site.name === 'mark' &&
          site.siteKind === 'call',
      );
      assert.equal(outcomes.length, 1);
      const [outcome] = outcomes;
      assert.equal(outcome.kind, 'suppressed');
      if (unresolvedReceivers.has(caller)) {
        assert.equal(outcome.reason, 'receiver-unresolved');
      } else {
        assert.equal(outcome.reason, 'receiver-type-unresolved');
        assert.equal(outcome.declineDetail, 'untyped-binder');
      }
    });
  }
});
