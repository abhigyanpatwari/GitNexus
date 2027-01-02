import assert from 'node:assert/strict';
import { it } from 'node:test';
import * as tuples from '../../../../../dist/core/ingestion/languages/typescript/tuple-elements.js';

it('splits a tuple read from a binding once per population, including cache replay', async (t) => {
  const split = t.mock.fn(tuples.tupleElements);
  t.mock.module(
    new URL(
      '../../../../../dist/core/ingestion/languages/typescript/tuple-elements.js',
      import.meta.url,
    ),
    { namedExports: { ...tuples, tupleElements: split } },
  );
  // Observe the host's range bindings. The worker only publishes the source name.
  const { assertCachedCalls } = await import('../../../support/cached-calls.js');
  const types = Array.from({ length: 32 }, (_, i) => 'Item' + i);
  const locals = types.map((_, i) => 'slot' + i);
  const tuple = '[' + types.join(',') + ']';
  const source = [
    ...types.map((name) => 'class ' + name + ' { save() {} }'),
    'export function read(row: ' + tuple + ') {',
    'const [' + locals.join(',') + '] = row;',
    ...locals.map((local) => local + '.save();'),
    '}',
  ].join('\n');
  await assertCachedCalls(
    { 'app.ts': source },
    types.map((name) => 'Function:app.ts:read -> Method:app.ts:' + name + '.save#0'),
    () => {
      const reads = split.mock.calls.filter(({ arguments: [text] }) => text === tuple);
      assert.equal(reads.length, 1);
      split.mock.resetCalls();
    },
  );
});
