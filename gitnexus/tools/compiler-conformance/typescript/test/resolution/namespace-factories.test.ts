import assert from 'node:assert/strict';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { it } from '../../../support/fixtures.js';
import { compilerReport } from '../../compiler-report.mjs';

it('retains namespace owners on replay and rejects hidden, shadowed and uncalled factories', async () => {
  await assertCachedCalls(
    {
      'library.ts': `export namespace State {
  export class Item { close() {} }
  export const callback = () => 1;
  function hidden() {}
}
export namespace State {
  export async function start(): Promise<Item> { return new Item(); }
}
export namespace Other {
  export class Item { close() {} }
  export const callback = () => 2;
  export function start(): Item { return new Item(); }
}
`,
      'client.ts': `import { State as Alias, Other } from './library.js';
import * as api from './library.js';
import type * as erased from './library.js';

class Item { close() {} }

export async function run() {
  const a = await Alias.start();
  a.close();
  api.Other.start().close();
  Alias.callback();
  Other.callback();
}

export function invalid(Alias: unknown) {
  Alias.start().close();
  const uncalled = Other.start;
  uncalled.close();
  api.State.hidden();
  erased.Other.start().close();
}
`,
    },
    [
      'Function:library.ts:State.start -> Class:library.ts:State.Item',
      'Function:library.ts:Other.start -> Class:library.ts:Other.Item',
      'Function:client.ts:run -> Function:library.ts:State.start',
      'Function:client.ts:run -> Method:library.ts:State.Item.close#0',
      'Function:client.ts:run -> Function:library.ts:Other.start',
      'Function:client.ts:run -> Method:library.ts:Other.Item.close#0',
      'Function:client.ts:run -> Function:library.ts:State.callback',
      'Function:client.ts:run -> Function:library.ts:Other.callback',
    ],
  );
});

it('binds merged namespace aliases to one family and preserves the augmented value', async () => {
  await assertCachedCalls(
    {
      'page.ts': `class Values { static simple() {} }
namespace Values { export class Task { run() {} } }
function Tools(): void;
function Tools(value: number): void;
function Tools(value?: number) {}
namespace Tools { export function call() {} }
enum Style { Cold }
namespace Style { export class Task { run() {} } }
namespace More { export function first() {} }
namespace More { export function last() {} }
import A = Values;
import B = Tools;
import C = Style;
import D = More;
export function values() { new A.Task().run(); }
export function tools() { B.call(); }
export function style() { new C.Task().run(); }
export function extra() { D.first(); D.last(); }
export function direct() { A.simple(); B(); }
class Task { run() {} }
namespace Decoy { export class Task { run() {} } }
export function shadow(A: unknown) { new A.Task().run(); }
export function invalid() { new B.Task().run(); D.missing(); }`,
    },
    [
      'Function:page.ts:values -> Class:page.ts:Values.Task',
      'Function:page.ts:values -> Method:page.ts:Values.Task.run#0',
      'Function:page.ts:tools -> Function:page.ts:Tools.call',
      'Function:page.ts:style -> Class:page.ts:Style.Task',
      'Function:page.ts:style -> Method:page.ts:Style.Task.run#0',
      'Function:page.ts:extra -> Function:page.ts:More.first',
      'Function:page.ts:extra -> Function:page.ts:More.last',
      'Function:page.ts:direct -> Method:page.ts:Values.simple#0',
      'Function:page.ts:direct -> Function:page.ts:Tools',
    ],
  );
});

it('keeps imported class and function aliases with their merged namespace', async () => {
  await assertCachedCalls(
    {
      'ui.ts': `export class Values {}
export namespace Values { export class Task {run(){}} }
export function Work(x: number) {return x;}
export namespace Work {export function show(){} function hidden(){} }`,
      'page.ts': `import * as ui from './ui.js';
import A = ui.Values;
import B = ui.Work;
export function aliased() { new A.Task().run(); B(1); B.show(); }
export function qualified() { new ui.Values.Task().run(); ui.Work(2); ui.Work.show(); }
export function invalid(A: unknown) { new A.Task().run(); B.hidden(); }`,
    },
    ['aliased', 'qualified'].flatMap((name) => [
      'Function:page.ts:' + name + ' -> Method:ui.ts:Values.Task.run#0',
      'Function:page.ts:' + name + ' -> Class:ui.ts:Values.Task',
      'Function:page.ts:' + name + ' -> Function:ui.ts:Work',
      'Function:page.ts:' + name + ' -> Function:ui.ts:Work.show',
    ]),
  );
});

it('binds aliases to namespaces exported directly from a module', async () => {
  await assertCachedCalls(
    {
      'library.ts': `export namespace State {
  export class Item { close() {} }
  export function start(): Item { return new Item(); }
  function hidden() {}
}
export namespace Other {
  export function start() {}
}
`,
      'client.ts': `import * as lib from './library.js';
import type * as erased from './library.js';
import S = lib.State;
import T = lib.Other;
import E = erased.State;
class Item { close() {} }

export function open() { S.start().close(); }
export function other() { T.start(); }
export function invalid(T: unknown) {
  T.start();
  S.hidden();
  E.start();
}
`,
    },
    [
      'Function:library.ts:State.start -> Class:library.ts:State.Item',
      'Function:client.ts:open -> Function:library.ts:State.start',
      'Function:client.ts:open -> Method:library.ts:State.Item.close#0',
      'Function:client.ts:other -> Function:library.ts:Other.start',
    ],
  );
});

it('keeps the class and function augmented by a nested namespace on replay', async () => {
  await assertCachedCalls(
    {
      'library.cts': `export namespace State {
  export class Task { run() {} }
  export namespace Task { export const tag = 1; }
  export function start() {}
  export namespace start { export const tag = 2; }
}
export function local() { new State.Task().run(); State.start(); }`,
      'page.cts': `import { State as Alias } from './library.cjs';
import type { State as Erased } from './library.cjs';
class Task { run() {} }
function start() {}
namespace Conflict {
  export class Task {}
  export class Task {}
  export namespace Task { export const tag = 3; }
}
const Copy = Alias.Task;
export function imported() { new Alias.Task().run(); Alias.start(); }
export function copied() { new Copy().run(); }
export function invalid(Alias: unknown) {
  new Alias.Task().run(); Alias.start();
  new Erased.Task().run(); Erased.start();
  new Conflict.Task();
}`,
    },
    [
      'Function:library.cts:local -> Class:library.cts:State.Task',
      'Function:library.cts:local -> Method:library.cts:State.Task.run#0',
      'Function:library.cts:local -> Function:library.cts:State.start',
      'Function:page.cts:imported -> Class:library.cts:State.Task',
      'Function:page.cts:imported -> Method:library.cts:State.Task.run#0',
      'Function:page.cts:imported -> Function:library.cts:State.start',
      'Function:page.cts:copied -> Class:library.cts:State.Task',
      'Function:page.cts:copied -> Method:library.cts:State.Task.run#0',
    ],
  );
});

it('binds a qualified import through an ES module namespace re-export', async () => {
  await assertCachedCalls(
    {
      'model.ts': 'export class Task { run() {} }',
      'barrel.ts': "export * as nested from './model.js';",
      'client.ts': `import * as api from './barrel.js';
import Box = api.nested.Task;
export function launch(task: Box) { task.run(); return new Box().run(); }`,
      'other.ts': 'export class Task { run() {} } export class Box { run() {} }',
    },
    [
      'Function:client.ts:launch -> Class:model.ts:Task',
      'Function:client.ts:launch -> Method:model.ts:Task.run#0',
      'Function:client.ts:launch -> Method:model.ts:Task.run#0',
    ],
    ({ graph, repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        assert.deepEqual(
          compilerReport(repoPath).CALLS.sites.map(({ target }) => target),
          ['model.ts#1:20', 'model.ts#1:20', 'model.ts#1:7'],
        );
      assert.deepEqual(
        [...graph.iterRelationshipsByType('USES')].map(({ sourceId, targetId }) => [
          sourceId,
          targetId,
        ]),
        [['Function:client.ts:launch', 'Class:model.ts:Task']],
      );
    },
  );
});
