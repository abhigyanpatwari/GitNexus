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

const moduleBarrels: Record<string, Record<string, string>> = {
  'namespace re-export': { 'barrel.ts': "export * as nested from './model.js';" },
  'named import publication': {
    'barrel.ts': "import * as inner from './model.js'; export { inner as nested };",
  },
  'declaration file': {
    'barrel.d.ts': "import * as inner from './model.js'; export { inner as nested };",
  },
  'default re-export': {
    'middle.d.ts': "import * as inner from './model.js'; export default inner;",
    'barrel.ts': "export { default as nested } from './middle.js';",
  },
  'exported import alias': {
    'barrel.ts': "import * as inner from './model.js'; export import nested = inner;",
  },
  'renamed import alias': {
    'barrel.ts':
      "import * as inner from './model.js'; import copy = inner; export { copy as nested };",
  },
  'chained import alias': {
    'barrel.ts':
      "import * as inner from './model.js'; import copy = inner; export import nested = copy;",
  },
  'external module assignment': {
    'barrel.d.ts': "import inner = require('./model.js'); export import nested = inner;",
  },
};

for (const [kind, barrel] of Object.entries(moduleBarrels)) {
  it(`binds a qualified import through an ES module ${kind}`, async () => {
    await assertCachedCalls(
      {
        ...barrel,
        'model.ts': 'export class Task { run() {} }',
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
            compilerReport(repoPath).CALLS.sites.map(({ start, end, target }) => [
              start,
              end,
              target,
            ]),
            [
              ['3:36', '3:46', 'model.ts#1:20'],
              ['3:55', '3:70', 'model.ts#1:20'],
              ['3:55', '3:64', 'model.ts#1:7'],
            ],
          );
        assert.deepEqual(
          [...graph.iterRelationshipsByType('CALLS')]
            .filter(({ targetId }) => targetId === 'Method:model.ts:Task.run#0')
            .map(({ id }) => id)
            .sort(),
          [
            'rel:CALLS:Function:client.ts:launch->Method:model.ts:Task.run#0:3:36:3:46',
            'rel:CALLS:Function:client.ts:launch->Method:model.ts:Task.run#0:3:55:3:70',
          ],
        );
        assert.deepEqual(
          [...graph.iterRelationshipsByType('USES')].map(({ sourceId, targetId, id }) => [
            sourceId,
            targetId,
            id,
          ]),
          [
            [
              'Function:client.ts:launch',
              'Class:model.ts:Task',
              'rel:USES:Function:client.ts:launch->Class:model.ts:Task:3:29:3:32',
            ],
          ],
        );
      },
    );
  });
}

it('does not turn hidden, erased or missing namespaces into value imports', async () => {
  await assertCachedCalls(
    {
      'model.ts': 'export class Task { run() {} }',
      'hidden.ts':
        "import * as inner from './model.js'; namespace Private { export import nested = inner; }",
      'erased.ts':
        "import * as inner from './model.js'; import alias = inner; export type { alias as nested };",
      'missing.d.ts': "import * as inner from './missing-lib.js'; export { inner as nested };",
      'client.ts': `import * as api from './hidden.js';
import * as erased from './erased.js';
import * as missing from './missing.js';
import Box = api.nested.Task;
import Hidden = erased.nested.Task;
import Absent = missing.nested.Task;
export function launch() { new Box().run(); new Hidden().run(); new Absent().run(); }`,
    },
    [],
    ({ graph, repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) {
        // TS recovers the type of Hidden for diagnostics. TS1379 still
        // rejects that value, so neither recovered call may be published.
        const report = compilerReport(repoPath, [
          'client.ts:4:17 TS2694',
          'client.ts:5:16 TS1379',
          'missing.d.ts:1:23 TS2307',
        ]);
        assert.deepEqual(
          report.CALLS.sites.map(({ start, end, target }) => [start, end, target]),
          [
            ['7:44', '7:62', 'model.ts#1:20'],
            ['7:44', '7:56', 'model.ts#1:7'],
          ],
        );
      }
      assert.deepEqual([...graph.iterRelationshipsByType('USES')], []);
    },
  );
});

it('does not use a declaration barrel to supply a missing JavaScript module', async () => {
  await assertCachedCalls(
    {
      'model.ts': 'export class Task { run() {} }',
      'barrel.d.ts': "import * as inner from './model.js'; export { inner as nested };",
      'client.js':
        "import * as api from './barrel.js'; export function launch() { return new api.nested.Task().run(); }",
    },
    [],
    ({ graph }) => {
      assert.equal(
        [...graph.iterRelationshipsByType('IMPORTS')].some(
          (edge) => edge.sourceId === 'File:client.js',
        ),
        false,
      );
    },
  );
});
