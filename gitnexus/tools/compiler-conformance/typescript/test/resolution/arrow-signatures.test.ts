import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runtimeParseIdentity } from '../../../bundled-worker.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { loadParseCache, saveParseCache } from '../../../../../dist/storage/parse-cache.js';
import { compareProject } from '../../check.mjs';
import { describe, it, useFixture } from '../../../support/fixtures.js';

test('callback sites retain exact parameter owners and types after file-result replay', async (t) => {
  const root = path.resolve(
    import.meta.dirname,
    '../../../../../test/fixtures/compiler-conformance/typescript-callback-signatures',
  );
  const storage = await mkdtemp(path.join(tmpdir(), 'gitnexus-arrow-signatures-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const identity = await runtimeParseIdentity();
  const cache = await loadParseCache(storage, identity, storage);
  const cold = await compareProject(root, { parseCache: cache, workerPoolSize: 1 });
  assert.equal(cold.pipeline.usedWorkerPool, true);
  assert.equal(cold.counts.PARAMETER_CALLS, 7);
  assert.equal(cold.counts.CALLS, 0);
  await saveParseCache(storage, cache);
  const replay = await loadParseCache(storage, identity, storage);
  const warm = await compareProject(root, { parseCache: replay, workerPoolSize: 1 });
  assert.equal(warm.pipeline.usedWorkerPool, false);
  assert.equal(warm.pipeline.parseCacheHitFileCount, 1);
  assert.deepEqual(warm.counts, cold.counts);
});

test('bare arrows and explicit this preserve the argument bound to a callback', async () => {
  await assertCachedCalls(
    {
      'callbacks.js': `export function task() {}
export function cb() {}
export const invoke = cb => cb();
export const api = { run: cb => cb() };
export function use() { invoke(task); api.run(task); }`,
      'callbacks.ts': `export function task() {}
export function cb() {}
export const invoke: (cb: () => void) => void = cb => cb();
export function declared(this: unknown, cb: () => void) { cb(); }
export function use() { invoke(task); declared(task); }`,
    },
    [
      'Function:callbacks.js:use -> Function:callbacks.js:invoke',
      'Function:callbacks.js:use -> Function:callbacks.js:api.run',
      'Function:callbacks.js:invoke -> Function:callbacks.js:task',
      'Function:callbacks.js:api.run -> Function:callbacks.js:task',
      'Function:callbacks.ts:use -> Function:callbacks.ts:invoke',
      'Function:callbacks.ts:use -> Function:callbacks.ts:declared',
      'Function:callbacks.ts:invoke -> Function:callbacks.ts:task',
      'Function:callbacks.ts:declared -> Function:callbacks.ts:task',
    ],
  );
});

for (const file of ['entry.js', 'entry.ts']) {
  describe('bound expressions in ' + file, () => {
    const result = useFixture(
      'arrow-signatures',
      {
        [file]: `export const one = value => value, two = function (a, b) { return a + b; };
export var sequence = function* (initial, step = 1) { yield initial + step; };
export const mapped = [1].map(value => value);
export const object = { visit: (first, second) => first + second };`,
      },
      { workerPoolSize: 1, skipDerivedGraphPhases: true },
    );

    it('reads each signature from the expression and keeps the binding identity', () => {
      const { graph } = result();
      const signatures = Array.from(graph.iterNodes())
        .filter((node) => node.label === 'Function')
        .map(({ id, properties: p }) => [id, p.startLine, p.startColumn, p.parameterCount])
        .sort();
      const prefix = 'Function:' + file + ':';
      assert.deepEqual(signatures, [
        [prefix + 'object.visit', 3, 31, 2],
        [prefix + 'one', 0, 19, 1],
        [prefix + 'sequence', 1, 22, 2],
        [prefix + 'two', 0, 41, 2],
      ]);
    });
  });
}
