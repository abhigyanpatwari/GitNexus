import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, expect, it } from 'vitest';
import {
  FIXTURES,
  getRelationships,
  getResolutionOutcomes,
  runPipelineFromRepo,
  type PipelineResult,
} from './helpers.js';
const fixture = path.join(FIXTURES, 'php-foreach-element-reference');
const lines = readFileSync(path.join(fixture, 'app.php'), 'utf8').split('\n');
let result: PipelineResult;
beforeAll(async () => {
  result = await runPipelineFromRepo(fixture, () => {}, { skipGraphPhases: true });
}, 120000);

it.each([
  ['singleToA', 'A'],
  ['singleToB', 'B'],
  ['emptyRows', 'A'],
  ['earlierElement', 'B'],
  ['lastElement', 'A'],
  ['changedBefore', 'A'],
  ['appended', 'B'],
  ['replacedArray', 'B'],
  ['removedElement', 'B'],
  ['detached', 'B'],
  ['pickedIndex', undefined],
  ['maybeRows', undefined],
  ['stopsEarly', undefined],
  ['sharedTargets', 'A'],
  ['parameterRows', undefined],
  ['extracted', undefined],
  ['escapedArray', undefined],
  ['referencedLiteral', undefined],
  ['importedExtract', undefined],
  ['globalSlots', undefined],
] as const)('resolves %s through the foreach value reference', (fn, owner) => {
  const line = lines.findIndex((source) => source.startsWith(`function ${fn}(`)) + 1;
  const sites = getResolutionOutcomes(result).filter(
    (entry) => 'range' in entry && entry.range.startLine === line && entry.name === 'm',
  );
  expect(sites).toHaveLength(1);
  const edges = getRelationships(result, 'CALLS')
    .filter(({ rel, target }) => rel.sourceId === `Function:app.php:${fn}` && target === 'm')
    .map(({ rel }) => rel.targetId);
  if (!owner) {
    expect(edges).toEqual([]);
    expect(sites[0]).toMatchObject({ kind: 'suppressed', reason: 'receiver-type-unresolved' });
    return;
  }
  expect(edges).toEqual([`Method:app.php:${owner}.m#0`]);
  expect(sites[0]).toMatchObject({ kind: 'resolved' });
});
