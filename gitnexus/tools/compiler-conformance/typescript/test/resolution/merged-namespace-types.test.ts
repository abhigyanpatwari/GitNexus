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

test('imports a type and its same-name value independently through direct and renamed exports', async () => {
  const item = 'Method:model.ts:Item.read#0';
  const other = 'Method:model.ts:Other.read#0';
  const methods = [
    ['typed.ts:typed', item, '2:37:2:45'],
    ['typed.ts:actual', other, '3:32:3:43'],
    ['typed.ts:peer', other, '4:37:4:45'],
    ['typed.ts:shadow', other, '5:50:5:61'],
    ['typed.ts:shadow', item, '5:62:5:70'],
    ['typed.ts:factory', 'Method:model.ts:Build.read#0', '6:40:6:48'],
    ['typed.ts:factory', other, '6:49:6:63'],
    ['app.js:saved', item, '3:32:3:40'],
    ['app.js:saved', other, '3:41:3:53'],
    ['only.ts:other', item, '2:37:2:45'],
  ];
  await assertCachedCalls(
    {
      'model.ts': `export interface Item {read(): number}
export class Other {read(){return 2}}
export const Item=new Other()
export interface Build {read():number}
export function Build(): Other {return new Other()}`,
      'typed.ts': `import {Item,Other,Build} from './model.js'
export function typed(x:Item){return x.read()}
export function actual(){return Item.read()}
export function peer(x:Other){return x.read()}
export function shadow(Item: Other,x:Item){return Item.read()+x.read()}
export function factory(x:Build){return x.read()+Build().read()}`,
      'barrel.ts': `export { Item as Selection } from './model.js'`,
      'app.js': `import {Selection as Saved} from './barrel.js'
/** @param {Saved} x */
export function saved(x){return x.read()+Saved.read()}`,
      'only.ts': `import type {Item} from './model.js'
export function other(x:Item){return x.read()}`,
    },
    [
      'File:model.ts -> Class:model.ts:Other',
      'Function:model.ts:Build -> Class:model.ts:Other',
      'Function:typed.ts:factory -> Function:model.ts:Build',
      ...methods.map(([from, to]) => 'Function:' + from + ' -> ' + to),
    ],
    ({ graph }) => {
      const calls = [...graph.iterRelationshipsByType('CALLS')];
      assert.deepEqual(
        new Set(calls.filter((edge) => edge.targetId.startsWith('Method:')).map((edge) => edge.id)),
        new Set(
          methods.map(([from, to, span]) => 'rel:CALLS:Function:' + from + '->' + to + ':' + span),
        ),
      );
      assert.deepEqual(
        new Set(Array.from(graph.iterRelationshipsByType('USES'), (edge) => edge.id)),
        new Set([
          'rel:USES:Function:model.ts:Build->Class:model.ts:Other:5:25:5:30',
          'rel:USES:Function:typed.ts:typed->Interface:model.ts:Item:2:24:2:28',
          'rel:USES:Function:typed.ts:peer->Class:model.ts:Other:4:23:4:28',
          'rel:USES:Function:typed.ts:shadow->Class:model.ts:Other:5:29:5:34',
          'rel:USES:Function:typed.ts:shadow->Interface:model.ts:Item:5:37:5:41',
          'rel:USES:Function:typed.ts:factory->Interface:model.ts:Build:6:26:6:31',
          'rel:USES:Function:app.js:saved->Interface:model.ts:Item:2:12:2:17',
          'rel:USES:Function:only.ts:other->Interface:model.ts:Item:2:24:2:28',
        ]),
      );
    },
  );
});

test('keeps a value annotation separate from the type imported under the same name', async () => {
  const item = 'Method:model.ts:Item.read#0';
  const other = 'Method:model.ts:Other.read#0';
  await assertCachedCalls(
    {
      'model.ts': `export interface Item {read(): number}
export class Other {read(){return 2}}
export const Item:Other=new Other()`,
      'app.ts': `import {Item,Other} from './model.js'
export function typed(x:Item){return x.read()}
export function actual(){return Item.read()}
export function peer(x:Other){return x.read()}`,
      'typed.ts': `import type {Item} from './model.js'
export function viaType(x:Item){return x.read()}`,
      'caller.js': `import {Item as Label} from './model.js'
/** @param {Label} x */
export function viaJs(x){return Label.read()+x.read()}`,
    },
    [
      'File:model.ts -> Class:model.ts:Other',
      'Function:app.ts:typed -> ' + item,
      'Function:app.ts:actual -> ' + other,
      'Function:app.ts:peer -> ' + other,
      'Function:typed.ts:viaType -> ' + item,
      'Function:caller.js:viaJs -> ' + item,
      'Function:caller.js:viaJs -> ' + other,
    ],
    ({ graph }) => {
      const edges = [...graph.iterRelationshipsByType('CALLS')].filter(
        (edge) => edge.sourceId === 'Function:caller.js:viaJs',
      );
      assert.deepEqual(
        new Set(edges.map((edge) => edge.id)),
        new Set([
          'rel:CALLS:Function:caller.js:viaJs->' + other + ':3:32:3:44',
          'rel:CALLS:Function:caller.js:viaJs->' + item + ':3:45:3:53',
        ]),
      );
    },
  );
});

test('type literal methods on parameters use the alias in the type namespace', async () => {
  const item = 'Method:model.ts:Item.read#0';
  const other = 'Method:model.ts:Other.read#0';
  const methods = [
    ['app.ts:typed', item, '3:45:3:53'],
    ['app.ts:typed', other, '3:54:3:66'],
    ['app.ts:typed', 'Method:app.ts:Item.read#0', '3:67:3:75'],
    ['only.ts:exact', item, '2:37:2:45'],
    ['consumer.js:typed', item, '3:32:3:40'],
    ['consumer.js:typed', other, '3:41:3:52'],
  ];
  await assertCachedCalls(
    {
      'model.ts': `export type Item= {read(): number}
export class Other {read(){return 2}}
export const Item=new Other()`,
      'barrel.ts': `export {Item as Copy} from './model.js'`,
      'app.ts': `import {Copy as Alias} from './barrel.js'
class Item {read(){return 3}}
export function typed(x:Alias,y:Item){return x.read()+Alias.read()+y.read()}
export function dynamic(x:Alias|Item){return x.read()}`,
      'only.ts': `import type {Item} from './model.js'
export function exact(x:Item){return x.read()}`,
      'consumer.js': `import {Item} from './model.js'
/** @param {Item} x */
export function typed(x){return x.read()+Item.read()}`,
    },
    [
      'File:model.ts -> Class:model.ts:Other',
      ...methods.map(([from, to]) => 'Function:' + from + ' -> ' + to),
    ],
    ({ graph }) => {
      const calls = new Set(Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id));
      for (const [from, to, span] of methods) {
        const expected = `rel:CALLS:Function:${from}->${to}:${span}`;
        assert.ok(calls.has(expected), expected);
      }
    },
  );
});

test('type literal method results keep the declaring module for direct and saved calls', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-type-literal-call-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'model.ts': `export class Accepted {save(){return 1}}
export class Rejected {save(){return 2}}
export type Item = {read(value:number):Accepted}`,
    'app.ts': `import {Item} from './model.js'
class Accepted {save(){return 3}}
class Rejected {save(){return 4}}
export function direct(x: Item) { return x.read(1).save() }
export function saved(x: Item) { const y=x.read(2); return y.save() }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 4);
  assert.equal(counts.USES, 3);
});

test('a type literal overload keeps the selected signature and return owner', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-type-literal-call-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'model.ts': `export class Accepted {save(){return 1}}
export class Rejected {save(){return 2}}
export type Item = {read(value:string):Rejected;read(value:number):Accepted}`,
    'app.ts': `import {Item} from './model.js'
class Accepted {save(){return 3}}
class Rejected {save(){return 4}}
export function direct(x: Item) { return x.read(1).save() }
export function saved(x: Item) { const y=x.read('ok'); return y.save() }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 4);
  assert.equal(counts.USES, 4);
});

test('type literal overload IDs separate only colliding declarations on replay', async () => {
  await assertCachedCalls(
    {
      'model.ts': `export type Item = {read(value:string):number;read(value:number):number;read():number;close():number}
export type Other = {read(value:number):number}
export type Request = {read<T extends number>(value:T): number}`,
      'app.ts': `import type {Item,Other,Request} from './model.js'
export function first(x:Item){return x.read(1)+x.read('a')+x.read()+x.close()}
export function second(x:Other){return x.read(1)}
export function union(x:Item|Other){return x.read(1)}
export function invalid(x:Request,y:Item){return x.read('a')+y.read(true)+y.read(1,2)}`,
    },
    [
      'Function:app.ts:first -> Method:model.ts:Item.read#1@1:20',
      'Function:app.ts:first -> Method:model.ts:Item.read#1@1:46',
      'Function:app.ts:first -> Method:model.ts:Item.read#0',
      'Function:app.ts:first -> Method:model.ts:Item.close#0',
      'Function:app.ts:second -> Method:model.ts:Other.read#1',
    ],
    ({ graph }) => {
      const calls = new Set(Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id));
      const read = 'rel:CALLS:Function:app.ts:first->Method:model.ts:Item.read#1@1:';
      assert.ok(calls.has(read + '46:2:37:2:46'));
      assert.ok(calls.has(read + '20:2:47:2:58'));
    },
  );
});

test('renamed namespace and inline types retain their declarations alongside exported values', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-qualified-types-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'model.ts': `export interface Item { read():number }
export class Other { read(){return 2} }
export const Item=new Other()
export type Task = { read():number }
export const Task=new Other()`,
    'barrel.ts': `export {Item as Choice,Task as Job} from './model.js'`,
    'app.ts': `import type * as api from './barrel.js'
class Item { read(){return 0} }
export function direct(x:api.Choice,y:Item){return x.read()+y.read()}
export function alias(x:api.Job){return x.read()}
export function inline(x:import('./barrel.js').Choice){return x.read()}
export function inlineAlias(x:import('./barrel.js').Job){return x.read()}
export function value(x:typeof import('./model.js').Item){return x.read()}`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 8);
  assert.equal(counts.USES, 5);
});

test('qualified type companions respect erased and missing exports on replay', async () => {
  await assertCachedCalls(
    {
      'model.ts': `export interface Item { read():number }
export class Other { read(){return 2} }
export const Item=new Other()
interface Hidden { read():number }`,
      'other.ts': `export const Item=1`,
      'barrel.ts': `export type {Item as Choice} from './model.js'`,
      'app.ts': `import * as api from './barrel.js'
import * as foreign from './other.js'
class Choice { read(){return 0} }
export function direct(x:api.Choice,y:Choice){return x.read()+y.read()}
export function erased(){return api.Choice.read()}
export function unknown(x:api.Hidden){return x.read()}
export function wrong(x:foreign.Item){return x.read()}`,
      'consumer.js': `import * as api from './model.js'
/** @param {api.Item} x */
export function direct(x){return x.read()}
/** @param {import('./model.js').Item} x */
export function inline(x){return x.read()}`,
    },
    [
      'File:model.ts -> Class:model.ts:Other',
      'Function:app.ts:direct -> Method:model.ts:Item.read#0',
      'Function:app.ts:direct -> Method:app.ts:Choice.read#0',
      'Function:consumer.js:direct -> Method:model.ts:Item.read#0',
      'Function:consumer.js:inline -> Method:model.ts:Item.read#0',
    ],
    ({ graph }) => {
      const calls = new Set(Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id));
      assert.ok(
        calls.has('rel:CALLS:Function:app.ts:direct->Method:model.ts:Item.read#0:4:53:4:61'),
      );
      assert.ok(
        calls.has('rel:CALLS:Function:app.ts:direct->Method:app.ts:Choice.read#0:4:62:4:70'),
      );
    },
  );
});

test('explicit namespace qualifiers retain their type targets through parameters and local aliases', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-paired-qualifiers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'model.ts': `export interface Item {read():number}
export const Item=1
export type Task={read():number}
export const Task='queued'`,
    'app.ts': `import type * as api from './model.js'
class Item {read(){return 3}}
type First=api.Item
type Second=api.Task
export function direct<api>(x:api.Item,y:Item){return x.read()+y.read()}
export function literal<api>(x:api.Task){return x.read()}
export function fromAlias(x:First,y:Second){return x.read()+y.read()}
export function bare<api>(x:api){return x}`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 5);
  assert.equal(counts.USES, 7);
});

test('an inner namespace blocks the outer import even where a type parameter shares its name', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-shadowed-qualifiers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'model.ts': `export interface Item {read():number}
export const Item=1
export type Task={read():number}
export const Task='queued'`,
    'app.ts': `import * as api from './model.js'
export namespace Inner {
 export namespace api {export interface Item { read(): number }}
 export function run<api>(x:api.Item) { return x.read() }
 export function missing<api>(x:api.Task) { return x.read() }
}
export function outside<api>(x:api.Task){return x.read()}`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 }, ['app.ts:5:32 TS2749']);
  assert.equal(counts.CALLS, 2);
  assert.equal(counts.USES, 2);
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
