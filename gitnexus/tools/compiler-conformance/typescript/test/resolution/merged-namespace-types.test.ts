import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { writeFixtureRepo } from '../../../support/fixtures.js';
import { compareProject } from '../../check.mjs';

const project = new URL(
  '../../../../../test/fixtures/compiler-conformance/typescript-namespace-type-merging/',
  import.meta.url,
);
const api = readFileSync(new URL('api.ts', project), 'utf8');
const app = readFileSync(new URL('app.ts', project), 'utf8');

test('only namespace-capable values support an unqualified import alias', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-namespace-alias-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { module: 'Preserve', strict: true, types: [], noEmit: true },
    }),
    'index.ts': `namespace Values {
  export class Plain { run() {} }
  export class Merged { run() {} }
  export namespace Merged { export function create() { return new Merged(); } }
  export enum State { Active }
}
import Box = Values.Plain;
import Invalid = Box;
import Task = Values.Merged;
import Copy = Task;
import Code = Values.State;
import Other = Code;
export function identity(value: Other): Code { return value; }
export function accepted() { new Box().run(); new Copy().run(); Copy.create().run(); }
export function rejected() { new Invalid().run(); }`,
  });
  const { counts } = await compareProject(root, {}, ['index.ts:8:17 TS2702']);
  assert.equal(counts.USES, 2);
  assert.equal(counts.CALLS, 7);
});

test('module aliases bind plain classes and select the called overload without a namespace body', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-module-alias-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'model.ts': `export class Task { run() {} }
export class Other { run() {} }
export function select(value: string): Task;
export function select(value: number): Other;
export function select(value: string | number) { return typeof value === 'string' ? new Task() : new Other(); }`,
    'app.ts': `import * as api from './model';
import Box = api.Task;
import Pick = api.select;
class Task { run() {} }
export function start() { new Box().run(); }
export function accept(t: Box): Box { t.run(); return t; }
export function choose() { Pick(1).run(); Pick('x').run(); }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 9);
  assert.equal(counts.USES, 4);
});

test('module aliases preserve merged and ordinary class identities on replay and reject erased or hidden names', async () => {
  await assertCachedCalls(
    {
      'model.ts': `export class Task { run() {} }
export class Suite {}
export namespace Suite { export class Task { run() {} } }
export type { Task as Erased };
class Hidden { run() {} }`,
      'app.ts': `import * as api from './model';
import type * as types from './model';
import Box = api.Task;
import Group = api.Suite;
import Erased = api.Erased;
import Hidden = api.Hidden;
import Inert = types.Task;
namespace Other { export class Task { run() {} } }
export function open() { new Box().run(); new Group.Task().run(); }
export function invalid(Box: unknown) {
  new Box().run(); new Hidden().run(); new Erased().run(); new Inert().run();
}`,
    },
    [
      'Function:app.ts:open -> Class:model.ts:Task',
      'Function:app.ts:open -> Method:model.ts:Task.run#0',
      'Function:app.ts:open -> Class:model.ts:Suite.Task',
      'Function:app.ts:open -> Method:model.ts:Suite.Task.run#0',
    ],
  );
});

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

test('inline import types follow published namespace members and aliases only', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-inline-namespace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    'model.ts': `export namespace Box {
  export interface Item { read(): 'member' }
  interface Private { read(): 'hidden' }
}
export class Item<T = 'module'> { value!: T; read() { return this.value; } }`,
    'api.ts': "export { Box as Named } from './model.js'; export * as Shape from './model.js';",
    'app.ts': `class Item { read(): 'local' { return 'local' } }
type Choice = import('./api.js').Named.Item;
type Applied = import('./api.js').Shape.Item<number>;
export function byAlias(x: Choice) { return x.read(); }
export function applied(x: Applied): number { return x.read(); }
export function nested(x: import('./model.js').Box.Item) { return x.read(); }
export function deep(x: import('./api.js').Shape /* path */ .Box.Item) { return x.read(); }
export function direct(x: import('./api.js').Shape.Item) { return x.read(); }
export function local(x: Item) { return x.read(); }`,
  };
  writeFixtureRepo(root, files);
  const { counts } = await compareProject(root);
  assert.equal(counts.CALLS, 6);
  await assertCachedCalls(
    {
      ...files,
      'bad.ts': `class Item { read() {} }
class Private { read() {} }
function absent(x: import('./missing.js').Box.Item) { x.read(); }
function unknown(x: import('./model.js').Missing.Item) { x.read(); }
type Constructor = typeof import('./api.js').Shape.Item<number>;
function staticOnly(x: Constructor) { x.read(); }
function hidden(x: import('./model.js').Box.Private) { x.read(); }`,
    },
    [
      'Function:app.ts:byAlias -> Method:model.ts:Box.Item.read#0',
      'Function:app.ts:applied -> Method:model.ts:Item.read#0',
      'Function:app.ts:nested -> Method:model.ts:Box.Item.read#0',
      'Function:app.ts:deep -> Method:model.ts:Box.Item.read#0',
      'Function:app.ts:direct -> Method:model.ts:Item.read#0',
      'Function:app.ts:local -> Method:app.ts:Item.read#0',
    ],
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

test('a named namespace cannot displace an import outside its own scope', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export function select() { return 'external'; }
export class Service { run() { return 'real'; } }`,
      'check.ts': `import { select, Service } from './lib';
export namespace nested {
  export function select() { return 'inside'; }
  export function inner() { select(); }
  export class Service { run() { return 'other'; } }
  export function consume(item: Service) { item.run(); }
}
export function outer() { select(); }
export function via() { nested.select(); }
export function read(item: Service) { item.run(); }
export function explicit(item: nested.Service) { item.run(); }`,
    },
    [
      'Function:check.ts:nested.inner -> Function:check.ts:nested.select',
      'Function:check.ts:nested.consume -> Method:check.ts:nested.Service.run#0',
      'Function:check.ts:outer -> Function:lib.ts:select',
      'Function:check.ts:via -> Function:check.ts:nested.select',
      'Function:check.ts:read -> Method:lib.ts:Service.run#0',
      'Function:check.ts:explicit -> Method:check.ts:nested.Service.run#0',
    ],
  );
});
