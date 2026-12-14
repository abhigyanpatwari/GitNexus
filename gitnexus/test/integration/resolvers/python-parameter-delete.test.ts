import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FIXTURES, getRelationships, getResolutionOutcomes, useFixture } from './helpers.js';

const source = readFileSync(join(FIXTURES, 'python-parameter-delete', 'app.py'), 'utf8');
describe('explicit deletion of a Python parameter', () => {
  const result = useFixture(
    'python-parameter-delete',
    { 'app.py': source },
    { skipGraphPhases: true },
  );
  const targets = (caller: string): string[] => {
    const sourceId = `Function:app.py:${caller}`;
    expect(result().graph.getNode(sourceId), caller).toBeDefined();
    return getRelationships(result(), 'CALLS')
      .filter((edge) => edge.rel.sourceId === sourceId && edge.target === 'mark')
      .map((edge) => edge.rel.targetId);
  };

  it.each([
    ['deleted', 12],
    ['initial', 17],
  ] as const)('reports why %s cannot call mark', (caller, startLine) => {
    expect(targets(caller)).toEqual([]);
    const outcomes = getResolutionOutcomes(result()).filter(
      (site) =>
        site.kind === 'suppressed' &&
        site.filePath === 'app.py' &&
        site.siteKind === 'call' &&
        site.name === 'mark' &&
        site.range.startLine === startLine &&
        site.range.startCol === 11,
    );
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      kind: 'suppressed',
      reason: 'receiver-type-unresolved',
      declineDetail: 'untyped-binder',
      binderScopeId: expect.any(String),
      candidateIds: [],
    });
  });

  it.each(['restored', 'sibling'])('keeps the surviving receiver in %s', (caller) => {
    expect(targets(caller)).toEqual(['Method:app.py:A.mark#0']);
  });
});
