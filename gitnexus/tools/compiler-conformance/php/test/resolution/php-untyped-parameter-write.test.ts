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

describe('PHP untyped parameters with a later assignment', () => {
  const run = useFixture('php-untyped-parameter-write', {
    'app.php': readFileSync(join(FIXTURES, 'php-untyped-parameter-write', 'app.php'), 'utf8'),
  });

  it.each([
    ['beforeThenRebind', 13, 14, 'owner', '12:0-18:1'],
    ['receiverOnRhs', 21, 14, 'owner', '20:0-24:1'],
    ['receiverOnRhs', 22, 9, 'chain', '20:0-24:1'],
    ['uniqueBefore', 27, 14, 'onlyAudit', '26:0-30:1'],
    ['conditionalWrite', 44, 14, 'owner', '43:0-50:1'],
    ['conditionalWrite', 49, 37, 'owner', '43:0-50:1'],
    ['unknownResult', 75, 13, 'where', '74:0-77:1'],
    ['unknownResult', 76, 11, 'get', '74:0-77:1'],
    ['observedUnchanged', 100, 13, 'where', '98:0-102:1'],
    ['observedUnchanged', 101, 11, 'get', '98:0-102:1'],
    ['conditionalInput', 105, 13, 'where', '103:0-107:1'],
    ['conditionalInput', 106, 11, 'get', '103:0-107:1'],
  ] as const)('%s records its untyped parameter at %i:%i', (caller, line, col, name, scope) => {
    const result = run();
    expect(result.graph.getNode(`Function:app.php:${caller}`)).toBeDefined();
    const sites = getResolutionOutcomes(result).filter(
      (site) =>
        'range' in site &&
        site.filePath === 'app.php' &&
        site.name === name &&
        site.range.startLine === line &&
        site.range.startCol === col,
    );
    expect(sites).toEqual([
      expect.objectContaining({
        kind: 'suppressed',
        reason: 'receiver-type-unresolved',
        declineDetail: 'untyped-binder',
        candidateIds: [],
        siteKind: 'call',
        binderScopeId: `scope:app.php#${scope}:Function`,
      }),
    ]);
  });

  it.each([
    ['beforeThenRebind', 'owner', ['AuditLog.owner#0:15:13', 'Other.owner#0:17:29']],
    ['receiverOnRhs', 'owner', []],
    ['receiverOnRhs', 'chain', []],
    ['uniqueBefore', 'onlyAudit', []],
    ['uniqueFallback', 'onlyAudit', ['AuditLog.onlyAudit#0']],
    [
      'typedControl',
      'owner',
      ['Other.owner#0:37:14', 'Other.owner#0:40:21', 'AuditLog.owner#0:40:38'],
    ],
    ['conditionalWrite', 'owner', ['AuditLog.owner#0:47:18']],
    ['unknownResult', 'where', []],
    ['unknownResult', 'get', []],
    ['knownResult', 'where', ['Report.where#0:81:13']],
    ['knownResult', 'get', ['Report.get#0:82:11']],
    ['knownFactory', 'where', ['Report.where#0:92:13']],
    ['knownFactory', 'get', ['Report.get#0:93:11']],
    ['observedUnchanged', 'where', []],
    ['observedUnchanged', 'get', []],
    ['conditionalInput', 'where', []],
    ['conditionalInput', 'get', []],
  ] as const)('%s emits the exact %s calls', (caller, name, targets) => {
    const result = run();
    expect(result.graph.getNode(`Function:app.php:${caller}`)).toBeDefined();
    const calls = getRelationships(result, 'CALLS')
      .filter((edge) => edge.rel.sourceId === `Function:app.php:${caller}` && edge.target === name)
      .map(({ rel }) => {
        const suffix = rel.id.slice(rel.id.lastIndexOf(rel.targetId) + rel.targetId.length);
        const position = /^(:\d+:\d+)/.exec(suffix)?.[1] ?? '';
        return rel.targetId.slice('Method:app.php:'.length) + position;
      });
    expect(calls).toHaveLength(targets.length);
    expect(calls).toEqual(expect.arrayContaining([...targets]));
  });
});
