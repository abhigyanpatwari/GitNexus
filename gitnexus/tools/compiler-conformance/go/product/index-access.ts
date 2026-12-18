import assert from 'node:assert/strict';
import { it } from 'node:test';
import { getRelationships } from '../../../../test/helpers/resolution-graph.js';
import { compareCodeUnits } from '../../compare.mjs';
import { analyzeFixture } from '../fixture.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { bundledParseWorker } from '../../bundled-worker.mjs';
import { runPipelineFromRepo } from '../../../../dist/core/ingestion/pipeline.js';
const root = path.resolve(import.meta.dirname, '../../../../test/fixtures/compiler-conformance');
function workerFixture(project: string) {
  return runPipelineFromRepo(path.join(root, project), () => {}, {
    workerPoolSize: 1,
    parseWorkerUrl: bundledParseWorker,
    skipGraphPhases: true,
  });
}
it('resolves builtins, local constant initializers and unexported methods at their declaration sites', async () => {
  const calls = getRelationships(await workerFixture('go-index-lexical-keys'), 'CALLS');
  const sources = (target: string) =>
    calls
      .filter((e) => e.target === target)
      .map((e) => e.source)
      .sort(compareCodeUnits);
  assert.deepEqual(sources('Store'), [
    'GoodBound',
    'GoodExport',
    'GoodGrouped',
    'GoodLength',
    'GoodPointer',
    'GoodPrivateIdentity',
    'GoodPublicIdentity',
    'GoodSamePackage',
    'GoodShadow',
    'GoodSpec',
    'GoodValue',
  ]);
  assert.deepEqual(sources('Write'), ['GoodRedeclared']);
});

for (const kind of ['CALLS', 'ACCESSES'] as const)
  it('checks qualified generic field keys for ' + kind, async () => {
    const edges = getRelationships(await workerFixture('go-index-lexical-keys'), kind).filter(
      (e) => e.target === 'Save',
    );
    assert.deepEqual(edges.map((e) => e.source).sort(compareCodeUnits), [
      'GoodQualified',
      'GoodSpaced',
    ]);
  });

it('only records a method value reachable on the indexed result', async () => {
  const edges = getRelationships(
    await workerFixture('go-index-terminal-methods'),
    'ACCESSES',
  ).filter((e) => e.target === 'Store');
  for (const name of [
    'WrongString',
    'WrongSigned',
    'WrongBound',
    'WrongAlias',
    'WrongSlice',
    'WrongAny',
  ])
    assert.equal(
      edges.some((e) => e.source === name),
      false,
      name,
    );
  for (const name of ['RightAlias', 'RightSlice', 'RightSigned'])
    assert.equal(
      edges.some((e) => e.source === name),
      true,
      name,
    );
});

it('qualifies unexported struct fields and checks embedded interface keys', async () => {
  const edges = getRelationships(await workerFixture('go-index-package-fields'), 'CALLS').filter(
    (edge) => edge.target === 'Save',
  );
  assert.deepEqual(
    new Set(edges.map((edge) => edge.source)),
    new Set(['LocalPrivate', 'ForeignPublic', 'NilReader']),
  );
});

it('checks the key against the made collection and the method against the selected value', async () => {
  const graph = await workerFixture('go-indexable-map-receivers');
  const source = await readFile(path.join(root, 'go-indexable-map-receivers/main.go'), 'utf8');
  const calls = getRelationships(graph, 'CALLS');
  for (const name of ['slice', 'pointerMap', 'madePointer', 'nested'])
    assert.equal(
      calls.some((edge) => edge.source === name && edge.target === 'Touch'),
      true,
      name,
    );
  assert.equal(
    calls.some((edge) => edge.source === 'valueMethod' && edge.target === 'Look'),
    true,
  );
  const reads = getRelationships(graph, 'ACCESSES');
  assert.equal(
    [...calls, ...reads].some((edge) => edge.source === 'copied' && edge.target === 'Touch'),
    true,
  );
  assert.equal(
    reads.some((edge) => edge.source === 'methodValue' && edge.target === 'Touch'),
    true,
  );
  const refused = new Set(
    (graph.resolutionOutcomes ?? []).flatMap((outcome) =>
      outcome.kind === 'suppressed' &&
      outcome.reason === 'receiver-unresolved' &&
      outcome.name === 'Touch'
        ? [outcome.range.startLine]
        : [],
    ),
  );
  for (const [index, line] of source.split('\n').entries()) {
    const name = /^func (wrong\w+)\(/.exec(line)?.[1];
    if (!name) continue;
    assert.equal(
      [...calls, ...reads].some((edge) => edge.source === name && edge.target === 'Touch'),
      false,
      name,
    );
    assert.equal(refused.has(index + 1), true, name);
  }
});

it('resolves a pointer method only when the map element is a pointer', async () => {
  const graph = await analyzeFixture('lang-resolution/go-make-builtin');
  const calls = getRelationships(graph, 'CALLS').filter(
    (edge) => edge.target === 'Greet' && edge.targetFilePath === 'models.go',
  );
  assert.deepEqual(
    calls.map((edge) => edge.source),
    ['pointerMapGreet'],
  );
  assert.ok(
    graph.resolutionOutcomes?.some(
      (outcome) =>
        outcome.kind === 'suppressed' &&
        outcome.reason === 'receiver-unresolved' &&
        outcome.name === 'Greet' &&
        outcome.range.startLine === 8,
    ),
  );
});
