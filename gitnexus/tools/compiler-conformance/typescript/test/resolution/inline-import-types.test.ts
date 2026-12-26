import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

test('typeof import selects published constructor members without a local class binding', async () => {
  await assertCachedCalls(
    {
      'model.ts': `export class Item { static run() {} static size = 1; read() {} }
export namespace Box { export class Item { static run() {} } }
class Internal { static run() {} }`,
      'barrel.ts': "export type { Item as Factory } from './model.js';",
      'decoy.ts': 'export class Item { static run() {} }',
      'ambiguous.ts': "export * from './model.js'; export * from './decoy.js';",
      'app.ts': `class Item { static run() {} static size = 2; }
class Internal { static run() {} }
export function direct(c: typeof import('./model.js').Item) { c.run(); return c.size; }
export function barrel(c: typeof import('./barrel.js').Factory) { c.run(); }
export function nested(c: typeof import('./model.js').Box.Item) { c.run(); }
export function local(c: typeof Item) { c.run(); }
export function instance(c: import('./model.js').Item) { c.read(); }
export function noInstance(c: typeof import('./model.js').Item) { c.read(); }
export function missing(c: typeof import('./absent.js').Item) { c.run(); }
export function hidden(c: typeof import('./model.js').Internal) { c.run(); }
export function ambiguous(c: typeof import('./ambiguous.js').Item) { c.run(); }`,
    },
    [
      'Function:app.ts:direct -> Method:model.ts:Item.run#0',
      'Function:app.ts:barrel -> Method:model.ts:Item.run#0',
      'Function:app.ts:nested -> Method:model.ts:Box.Item.run#0',
      'Function:app.ts:local -> Method:app.ts:Item.run#0',
      'Function:app.ts:instance -> Method:model.ts:Item.read#0',
    ],
    ({ graph }) => {
      assert.deepEqual(
        Array.from(graph.iterRelationshipsByType('ACCESSES'), (e) => [e.sourceId, e.targetId]),
        [['Function:app.ts:direct', 'Property:model.ts:Item.size']],
      );
    },
  );
});

test('private static members of typeof import keep their lexical class brand', async () => {
  await assertCachedCalls(
    {
      'foreign.ts': 'export class Item { static #run() {} static #size = 1; }',
      'app.ts': `export class Item {
  static #run() {}
  static #size = 2;
  local(c: typeof import('./app.js').Item) { c.#run(); return c.#size; }
  foreign(c: typeof import('./foreign.js').Item) { c.#run(); return c.#size; }
}`,
    },
    ['Method:app.ts:Item.local#1 -> Method:app.ts:Item.#run#0'],
    ({ graph }) => {
      assert.deepEqual(
        Array.from(graph.iterRelationshipsByType('ACCESSES'), (e) => [e.sourceId, e.targetId]),
        [['Method:app.ts:Item.local#1', 'Property:app.ts:Item.#size']],
      );
    },
  );
});

test('TSX import queries distinguish a static member from an instance namesake', async () => {
  await assertCachedCalls(
    {
      'model.ts': `export class Item {
  static size = 1;
  static run() {}
  size = 2;
  run() {}
}`,
      'app.tsx': `export function factory(c: typeof import('./model.js', { with: { 'resolution-mode': 'require' } }).Item) {
  c.run();
  return c.size;
}
export function instance(c: import('./model.js').Item) {
  c.run();
  return c.size;
}`,
    },
    [
      'Function:app.tsx:factory -> Method:model.ts:Item.run#0@3:2',
      'Function:app.tsx:instance -> Method:model.ts:Item.run#0@5:2',
    ],
    ({ graph }) => {
      assert.deepEqual(
        Array.from(graph.iterRelationshipsByType('ACCESSES'), (e) => [
          e.sourceId,
          e.targetId,
        ]).sort(),
        [
          ['Function:app.tsx:factory', 'Property:model.ts:Item.size@1:2'],
          ['Function:app.tsx:instance', 'Property:model.ts:Item.size@3:2'],
        ],
      );
    },
  );
});
