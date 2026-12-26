import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

const project = new URL(
  '../../../../../test/fixtures/compiler-conformance/typescript-namespace-type-merging/',
  import.meta.url,
);
const api = readFileSync(new URL('api.ts', project), 'utf8');
const app = readFileSync(new URL('app.ts', project), 'utf8');

test('a type parameter leaves a same-name namespace import available as a qualifier', async () => {
  await assertCachedCalls(
    {
      'api.ts': 'export interface User { run(): void }',
      'app.ts': `import type * as T from './api';
export function qualified<T>(x: T.User): T.User { x.run(); return x; }
export function ordinary<U>(x: T.User): T.User { x.run(); return x; }
export function bare<T>(x: T): T { return x; }`,
    },
    ['qualified', 'ordinary'].map(
      (name) => 'Function:app.ts:' + name + ' -> Method:api.ts:User.run#0',
    ),
    ({ graph }) => {
      const uses = Array.from(graph.iterRelationshipsByType('USES'), (edge) => edge.id);
      assert.deepEqual(uses.sort(), [
        'rel:USES:Function:app.ts:ordinary->Interface:api.ts:User:3:31:3:37',
        'rel:USES:Function:app.ts:ordinary->Interface:api.ts:User:3:40:3:46',
        'rel:USES:Function:app.ts:qualified->Interface:api.ts:User:2:32:2:38',
        'rel:USES:Function:app.ts:qualified->Interface:api.ts:User:2:41:2:47',
      ]);
    },
  );
});

test('a qualified type keeps the namespace owner across shadowed local and imported names', async () => {
  await assertCachedCalls(
    {
      'models.ts': `export namespace Model { export interface User { run(): void } }
export interface User { run(): void }`,
      'app.ts': `import type { Model } from './models';
import type * as API from './models';
namespace Inside { export interface User { run(): void } }
export function local<Inside>(x: Inside.User): Inside.User { x.run(); return x; }
export function named<Model>(x: Model.User): Model.User { x.run(); return x; }
export function nested<API>(x: API.Model.User): API.Model.User { x.run(); return x; }
export function bare<API>(x: API): API { return x; }
export function direct(x: API.User): API.User { x.run(); return x; }`,
    },
    [
      'Function:app.ts:direct -> Method:models.ts:User.run#0',
      'Function:app.ts:local -> Method:app.ts:Inside.User.run#0',
      'Function:app.ts:named -> Method:models.ts:Model.User.run#0',
      'Function:app.ts:nested -> Method:models.ts:Model.User.run#0',
    ],
    ({ graph }) => {
      const uses = Array.from(graph.iterRelationshipsByType('USES'), (edge) => edge.id);
      assert.deepEqual(uses.sort(), [
        'rel:USES:Function:app.ts:direct->Interface:models.ts:User:8:26:8:34',
        'rel:USES:Function:app.ts:direct->Interface:models.ts:User:8:37:8:45',
        'rel:USES:Function:app.ts:local->Interface:app.ts:Inside.User:4:33:4:44',
        'rel:USES:Function:app.ts:local->Interface:app.ts:Inside.User:4:47:4:58',
        'rel:USES:Function:app.ts:named->Interface:models.ts:Model.User:5:32:5:42',
        'rel:USES:Function:app.ts:named->Interface:models.ts:Model.User:5:45:5:55',
        'rel:USES:Function:app.ts:nested->Interface:models.ts:Model.User:6:31:6:45',
        'rel:USES:Function:app.ts:nested->Interface:models.ts:Model.User:6:48:6:62',
      ]);
    },
  );
});

test('qualified type sites point to one exported owner before and after replay', async () => {
  await assertCachedCalls({ 'api.ts': api, 'app.ts': app }, [], ({ graph }) => {
    const uses = [...graph.iterRelationshipsByType('USES')];
    const expected = ['Enum:api.ts:Box.Status', 'Interface:api.ts:Box.Joined'];
    for (const source of ['api.ts:local', 'app.ts:use', 'app.ts:nested']) {
      const edges = uses.filter((edge) => edge.sourceId === 'Function:' + source);
      assert.deepEqual(edges.map((edge) => edge.targetId).sort(), expected, source);
    }
    assert.equal(uses.length, 6);
  });
});

test('a private type, a conflicting alias and a same-name type outside the namespace are not substitutes', async () => {
  await assertCachedCalls(
    {
      'invalid.ts': `interface Private {}
interface Conflict {}
namespace Box { interface Private {} export type Conflict = string; }
namespace Box { interface Private {} export type Conflict = boolean; }
export function invalid(a: Box.Private, b: Box.Conflict) {}`,
    },
    [],
    ({ graph }) => {
      assert.deepEqual([...graph.iterRelationshipsByType('USES')], []);
    },
  );
});

test('a value in the same namespace does not mask the merged type', async () => {
  await assertCachedCalls(
    {
      'both.ts': `namespace Box {
  export interface Item { name: string; }
  export interface Item { size: number; }
  export const Item = 1;
}
export function read(value: Box.Item) { return value.size; }`,
    },
    [],
    ({ graph }) => {
      const uses = [...graph.iterRelationshipsByType('USES')];
      assert.deepEqual(
        uses.map((edge) => edge.targetId),
        ['Interface:both.ts:Box.Item'],
      );
    },
  );
});
