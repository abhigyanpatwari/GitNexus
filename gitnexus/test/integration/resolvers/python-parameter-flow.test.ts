import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FIXTURES, getRelationships, getResolutionOutcomes, useFixture } from './helpers.js';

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
  const result = useFixture(
    'python-parameter-flow',
    { 'app.py': source },
    { skipGraphPhases: true },
  );
  function markTargets(caller: string): string[] {
    const sourceId = `Function:app.py:${caller}`;
    expect(result().graph.getNode(sourceId), caller).toBeDefined();
    return getRelationships(result(), 'CALLS')
      .filter(({ rel, target }) => rel.sourceId === sourceId && target === 'mark')
      .map(({ rel }) => rel.targetId);
  }

  it.each(expected)('%s calls %s.mark', (caller, owner) => {
    expect(markTargets(caller)).toEqual([`Method:app.py:${owner}.mark#0`]);
  });

  it.each(ambiguous)('%s records why the receiver has no unique target', (caller) => {
    expect(markTargets(caller)).toEqual([]);
    const lines = source.split('\n');
    const start = lines.findIndex((line) => line.startsWith(`def ${caller}(`));
    const use = lines.findIndex((line, index) => index > start && line.includes('p.mark()'));
    const outcomes = getResolutionOutcomes(result()).filter(
      (outcome) =>
        outcome.kind === 'suppressed' &&
        outcome.filePath === 'app.py' &&
        outcome.range.startLine === use + 1 &&
        outcome.range.startCol === lines[use]?.indexOf('p.mark()') &&
        outcome.name === 'mark' &&
        outcome.siteKind === 'call',
    );
    expect(outcomes).toHaveLength(1);
    const refusal = unresolvedReceivers.has(caller)
      ? { reason: 'receiver-unresolved' }
      : { reason: 'receiver-type-unresolved', declineDetail: 'untyped-binder' };
    expect(outcomes[0]).toMatchObject(refusal);
  });
});
