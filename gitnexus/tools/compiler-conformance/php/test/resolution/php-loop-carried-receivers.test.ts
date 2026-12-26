import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  beforeAll,
  expect,
  it,
  FIXTURES,
  getRelationships,
  getResolutionOutcomes,
  runPipelineFromRepo,
  type PipelineResult,
} from '../../../support/fixtures.js';
import { compareCodeUnits } from '../../../../../dist/lib/utils.js';

const fixture = path.join(FIXTURES, 'php-loop-carried-receivers');
const lines = readFileSync(path.join(fixture, 'app.php'), 'utf8').split('\n');
let result: PipelineResult;
beforeAll(async () => {
  result = await runPipelineFromRepo(fixture, () => {}, { skipGraphPhases: true });
}, 120000);

it.each([
  ['laterVisit', 2, 'B'],
  ['eitherVisit', 2, undefined],
  ['firstVisit', 2, 'A'],
  ['sameType', 2, 'A'],
  ['beforeWrite', 1, 'A'],
  ['beforeWrite', 3, 'B'],
  ['afterWrite', 3, 'B'],
] as const)('resolves %s +%i at the reachable iteration', (name, offset, owner) => {
  const line = lines.findIndex((source) => source.startsWith(`function ${name}(`)) + 1 + offset;
  const outcomes = getResolutionOutcomes(result).filter(
    (entry) => 'range' in entry && entry.range.startLine === line && entry.name === 'm',
  );
  expect(outcomes).toHaveLength(1);
  const callees = getRelationships(result, 'CALLS')
    .filter(({ rel, target }) => rel.sourceId === `Function:app.php:${name}` && target === 'm')
    .map(({ rel }) => rel.targetId);
  if (!owner) {
    expect(outcomes[0]).toMatchObject({ kind: 'suppressed', reason: 'receiver-type-unresolved' });
    expect(callees).toEqual([]);
    return;
  }
  const declaration = lines.findIndex((source) => source.startsWith(`class ${owner} `));
  expect(outcomes[0]).toMatchObject({
    kind: 'resolved',
    targetId: `def:app.php#${declaration + 1}:${lines[declaration].indexOf('function m(')}:Method:m`,
  });
  if (name === 'beforeWrite')
    expect(callees.sort(compareCodeUnits)).toEqual([
      'Method:app.php:A.m#0',
      'Method:app.php:B.m#0',
    ]);
  else expect(callees).toEqual([`Method:app.php:${owner}.m#0`]);
});
