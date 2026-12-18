import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  describe,
  expect,
  it,
  FIXTURES,
  getRelationships,
  getResolutionOutcomes,
  useFixture,
} from '../../../support/fixtures.js';

describe('untyped takeover of a parameter', () => {
  const result = useFixture('php-untyped-takeover', {
    'app.php': readFileSync(join(FIXTURES, 'php-untyped-takeover', 'app.php'), 'utf8'),
  });

  it('resolves the call before the factory and records why the later receiver is unknown', () => {
    const members = getRelationships(result(), 'CALLS').filter(
      (edge) => edge.source === 'rebound' && edge.target === 'm',
    );
    expect(members.map((edge) => edge.rel.targetId)).toEqual(['Method:app.php:A.m#0']);
    const outcomes = getResolutionOutcomes(result()).filter((site) => site.name === 'm');
    expect(outcomes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'suppressed',
          reason: 'receiver-type-unresolved',
          declineDetail: 'untyped-binder',
          filePath: 'app.php',
          siteKind: 'call',
          range: expect.objectContaining({ startLine: 10 }),
          binderScopeId: expect.any(String),
          candidateIds: [],
        }),
      ]),
    );
  });
  it.each([
    ['unicodeReceiver', 'm', 17],
    ['uniqueMember', 'onlyA', 24],
  ] as const)('records the untyped binder at the call in %s', (caller, name, line) => {
    const members = getRelationships(result(), 'CALLS').filter(
      (edge) => edge.source === caller && edge.target === name,
    );
    expect(members).toEqual([]);
    expect(getResolutionOutcomes(result())).toContainEqual(
      expect.objectContaining({
        kind: 'suppressed',
        reason: 'receiver-type-unresolved',
        declineDetail: 'untyped-binder',
        filePath: 'app.php',
        siteKind: 'call',
        name,
        range: expect.objectContaining({ startLine: line }),
      }),
    );
  });
});
