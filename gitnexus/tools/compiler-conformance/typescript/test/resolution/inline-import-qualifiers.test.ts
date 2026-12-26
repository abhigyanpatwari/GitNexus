import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

test('inline import types record published declaration owners and preserve qualifier spans', async () => {
  await assertCachedCalls(
    {
      'model.ts': `export class Item {}
export type Result = { ok: boolean };
export namespace Box { export interface Member { key: string } }
class Hidden {}`,
      'barrel.ts': "export type { Item as Visible } from './model.js';",
      'decoy.ts': 'export class Item {}',
      'ambiguous.ts': "export * from './model.js'; export * from './decoy.js';",
      'app.ts': `class Item {}
class Hidden {}
type Imported = import('./barrel.js').Visible;
type Nested = import('./model.js').Box.Member;
export function check(value: import('./model.js').Item): import('./model.js').Result { return {ok: true}; }
type Missing = import('./absent.js').Item;
type Private = import('./model.js').Hidden;
type Ambiguous = import('./ambiguous.js').Item;
type Wrong = import('./model.js').Wrong.Item;
type Constructor = typeof import('./model.js').Item;`,
    },
    [],
    ({ graph }) => {
      const uses = Array.from(graph.iterRelationshipsByType('USES'), (e) => [
        e.sourceId,
        e.targetId,
      ]).sort();
      assert.deepEqual(uses, [
        ['Function:app.ts:check', 'Class:model.ts:Item'],
        ['Function:app.ts:check', 'TypeAlias:model.ts:Result'],
        ['TypeAlias:app.ts:Imported', 'Class:model.ts:Item'],
        ['TypeAlias:app.ts:Nested', 'Interface:model.ts:Box.Member'],
      ]);
      assert.deepEqual([...graph.iterRelationshipsByType('ACCESSES')], []);
    },
  );
});

test('inline import types keep exact alias, signature and same-line generic owners', async () => {
  await assertCachedCalls(
    {
      'model.ts': 'export class Item {} export interface Wrap<T> { value: T }',
      'other.ts': 'export class Item {}',
      'app.ts': `type Reader = () => import('./model.js').Item;
type Factory = new () => import('./model.js').Item;
type Callback = (x: import('./model.js').Item) => import('./other.js').Item;
type Signature = { get(): import('./model.js').Item };
type Wrapped = import('./model.js').Wrap<import('./other.js').Item>;`,
    },
    [],
    ({ graph }) => {
      assert.deepEqual(Array.from(graph.iterRelationshipsByType('USES'), (e) => e.id).sort(), [
        'rel:USES:Method:app.ts:Signature.get#0->Class:model.ts:Item:4:26:4:51',
        'rel:USES:TypeAlias:app.ts:Callback->Class:model.ts:Item:3:20:3:45',
        'rel:USES:TypeAlias:app.ts:Callback->Class:other.ts:Item:3:50:3:75',
        'rel:USES:TypeAlias:app.ts:Factory->Class:model.ts:Item:2:25:2:50',
        'rel:USES:TypeAlias:app.ts:Reader->Class:model.ts:Item:1:20:1:45',
        'rel:USES:TypeAlias:app.ts:Wrapped->Class:other.ts:Item:5:41:5:66',
        'rel:USES:TypeAlias:app.ts:Wrapped->Interface:model.ts:Wrap:5:15:5:67',
      ]);
    },
  );
});
