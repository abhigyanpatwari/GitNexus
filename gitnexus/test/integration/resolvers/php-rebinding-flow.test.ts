import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  FIXTURES,
  getRelationships,
  getResolutionOutcomes,
  runPipelineFromRepo,
  type PipelineResult,
} from './helpers.js';

const fixture = path.join(FIXTURES, 'php-rebinding-flow');
const lines = readFileSync(path.join(fixture, 'app.php'), 'utf8').split('\n');
const expected = {
  A: [
    'skippedAnd',
    'skippedUnary',
    'skippedArray',
    'skippedOr',
    'skippedTernary',
    'skippedMatch',
    'skippedCoalesce',
    'skippedCoalesceAssign',
    'destructure',
    'importGlobal',
    'variableWrite',
    'localFactory',
    'aliasWrite',
    'refClosure',
    'resetClosure',
    'jump',
    'sameJoin',
    'sameJump',
    'sameJoinTwice',
    'superglobalFunction',
    'superglobalClosure',
  ],
  B: [
    'takenAnd',
    'takenEmptyArray',
    'takenOr',
    'takenTernary',
    'takenMatch',
    'sameMatch',
    'takenCoalesce',
    'takenCoalesceAssign',
    'detachedAlias',
    'unsetCapture',
    'valueClosure',
  ],
  E: ['caught'],
};
const unresolved = [
  'mixedAnd',
  'objectGuard',
  'mixedTernary',
  'mixedMatch',
  'mixedCoalesce',
  'mixedJump',
  'conditionalReset',
  'detachedCapture',
  'nestedInvoke',
  'unionCatch',
  'escapedFactory',
  'factory',
  'mixedFactory',
  'escapedClosure',
  'mixedRefClosure',
  'unknownVariable',
  'changingGlobal',
  'deleteLocal',
  'unreadable',
];

let result: PipelineResult;
beforeAll(async () => {
  result = await runPipelineFromRepo(fixture, () => {}, { skipGraphPhases: true });
}, 120000);

function memberTargets(fn: string, relation: 'CALLS' | 'ACCESSES', member: string): string[] {
  const caller = `Function:app.php:${fn}`;
  expect(result.graph.getNode(caller)).toBeDefined();
  return getRelationships(result, relation)
    .filter(
      ({ rel, target }) =>
        (rel.sourceId === caller || rel.sourceId.startsWith(`${caller}.$f@`)) && target === member,
    )
    .map(({ rel }) => rel.targetId);
}

function receipts(fn: string, offset = 0) {
  const line = lines.findIndex((source) => source.startsWith(`function ${fn}(`)) + 1 + offset;
  expect(line).toBeGreaterThan(0);
  return getResolutionOutcomes(result).filter(
    (outcome) =>
      'range' in outcome &&
      outcome.filePath === 'app.php' &&
      outcome.name === 'm' &&
      outcome.range.startLine === line,
  );
}

describe('PHP method owners after conditional and indirect writes', () => {
  for (const [owner, functions] of Object.entries(expected)) {
    it.each(functions)(`%s calls ${owner}.m`, (fn) => {
      expect(memberTargets(fn, 'CALLS', 'm')).toEqual([`Method:app.php:${owner}.m#0`]);
    });
  }
  it.each(unresolved)('%s records the exact unresolved receiver', (fn) => {
    expect(memberTargets(fn, 'CALLS', 'm')).toEqual([]);
    expect(
      receipts(fn).map((outcome) =>
        outcome.kind === 'suppressed' ? outcome.reason : outcome.kind,
      ),
    ).toEqual(['receiver-type-unresolved']);
  });
  it.each([
    ['conditionalExit', 1, 'B'],
    ['conditionalExit', 2, 'A'],
    ['reusedClosure', 1, 'A'],
    ['reusedClosure', 4, 'B'],
  ] as const)('%s +%i calls %s.m at that site', (fn, offset, owner) => {
    const outcomes = receipts(fn, offset);
    expect(outcomes).toHaveLength(1);
    const declaration = lines.findIndex((line) => line.startsWith(`class ${owner} `));
    const column = lines[declaration].indexOf('function m(');
    expect(outcomes[0]).toMatchObject({
      kind: 'resolved',
      targetId: `def:app.php#${declaration + 1}:${column}:Method:m`,
    });
  });
  it('assigns the property on the object that survives a skipped RHS', () => {
    expect(memberTargets('writeField', 'ACCESSES', 'tag')).toEqual(['Property:app.php:A.tag']);
  });
});
