import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, expect, it } from 'vitest';
import {
  FIXTURES,
  getResolutionOutcomes,
  runPipelineFromRepo,
  type PipelineResult,
} from './helpers.js';
const fixture = path.join(FIXTURES, 'php-nested-reference-captures');
const lines = readFileSync(path.join(fixture, 'app.php'), 'utf8').split('\n');
let result: PipelineResult;
beforeAll(async () => {
  result = await runPipelineFromRepo(fixture, () => {}, { skipGraphPhases: true });
}, 120000);

it.each([
  ['directNested', 2, 'A'],
  ['changeBeforeOuter', 2, 'B'],
  ['changeInsideOuter', 2, 'B'],
  ['copiedOuter', 2, 'A'],
  ['copiedInner', 2, 'A'],
  ['twoOuterCalls', 2, undefined],
  ['closedUnused', 1, 'A'],
  ['unusedAfterChange', 1, undefined],
  ['escapedInner', 2, undefined],
  ['leafWrite', 6, 'B'],
  ['copiedLeafWrite', 4, 'B'],
  ['copiedLeafWrite', 6, 'A'],
  ['returnedBeforeCall', 7, 'A'],
] as const)('binds %s +%i to the captured cell', (fn, offset, owner) => {
  const line = lines.findIndex((source) => source.startsWith(`function ${fn}(`)) + 1 + offset;
  const sites = getResolutionOutcomes(result).filter(
    (entry) => 'range' in entry && entry.range.startLine === line && entry.name === 'm',
  );
  expect(sites).toHaveLength(1);
  if (!owner) {
    expect(sites[0]).toMatchObject({ kind: 'suppressed', reason: 'receiver-type-unresolved' });
    return;
  }
  const declaration = lines.findIndex((source) => source.startsWith(`class ${owner} `));
  expect(sites[0]).toMatchObject({
    kind: 'resolved',
    targetId: `def:app.php#${declaration + 1}:${lines[declaration].indexOf('function m(')}:Method:m`,
  });
});
