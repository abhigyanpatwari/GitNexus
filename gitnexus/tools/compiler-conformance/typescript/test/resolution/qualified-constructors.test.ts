import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { writeFixtureRepo } from '../../../support/fixtures.js';
import { compareProject } from '../../check.mjs';

it('resolves inferred generator elements in the lexical scope of the producer', async (t) => {
  const files = {
    'producer.ts': `class User { save() {} }
export function* users() { yield new User(); }
export async function* stream() { yield new User(); }`,
    'app.ts': `import { users as source, stream } from './producer.js';
class User { save() {} }
export function sync() { for (const item of source()) item.save(); }
export async function asyncItems() { for await (const item of stream()) item.save(); }
export async function adapted() { for await (const item of source()) item.save(); }`,
  };
  await assertCachedCalls(files, [
    'Function:producer.ts:users -> Class:producer.ts:User',
    'Function:producer.ts:stream -> Class:producer.ts:User',
    'Function:app.ts:sync -> Function:producer.ts:users',
    'Function:app.ts:asyncItems -> Function:producer.ts:stream',
    'Function:app.ts:adapted -> Function:producer.ts:users',
    ...['sync', 'asyncItems', 'adapted'].map(
      (fn) => 'Function:app.ts:' + fn + ' -> Method:producer.ts:User.save#0',
    ),
  ]);
  const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-generator-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, files);
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 8);
});

it('keeps qualified value lookup across an import, a namespace and a shadowing parameter', async () => {
  await assertCachedCalls(
    {
      'models.ts': `export class User<T> {}
export namespace Nested { export class User {} }`,
      'app.ts': `import * as ns from './models.js';
class User {}
export function explicit() { new ns.User<string>(); }
export function nested() { new ns.Nested.User(); }
export function own() { new User(); }
export function shadow(ns: any) { new ns.User(); }
export function dynamic(runtime: any) { new runtime.User(); }`,
    },
    [
      'Function:app.ts:explicit -> Class:models.ts:User',
      'Function:app.ts:nested -> Class:models.ts:Nested.User',
      'Function:app.ts:own -> Class:app.ts:User',
    ],
  );
});

it('retains the selected method result after qualified constructions and fluent calls', async () => {
  const group = 'Class:models.ts:Group';
  const pick = 'Method:models.ts:Group.pick#1';
  const read = 'Method:models.ts:Numeric.read#0';
  const calls = (name: string, ...targets: string[]) =>
    targets.map((target) => 'Function:app.ts:' + name + ' -> ' + target);
  await assertCachedCalls(
    {
      'models.ts': `export class Numeric {
  read() { return 0; }
  next(): Textual { throw 1; }
}
export class Textual { read() { return 'a'; } }
export class Group {
  current() { return this; }
  plain(): Numeric { throw 1; }
  pick(x: number): Numeric;
  pick(x: string): Textual;
  pick(x: string | number): Numeric | Textual { throw x; }
}
export { Group as Alias };`,
      'app.ts': `import * as api from './models.js';
class Numeric { read() { return 1; } }
class Group { pick(x: number): Numeric { throw x; } }
export function typed<Group>() { return new api.Group().pick(5).read(); }
export function alias() { return new api.Alias().pick('a').read(); }
export function chain() { return new api.Group().current().pick(2).read(); }
export function simple() { return new api.Group().plain().read(); }
export function deep() { return new api.Group().plain().next().read(); }
export function local() { return new Group().pick(0).read(); }
export function shadow<Group>(api: any) { return new api.Group().pick(0).read(); }`,
    },
    [
      ...calls('typed', group, pick, read),
      ...calls('alias', group, pick, 'Method:models.ts:Textual.read#0'),
      ...calls('chain', group, 'Method:models.ts:Group.current#0', pick, read),
      ...calls('simple', group, 'Method:models.ts:Group.plain#0', read),
      ...calls(
        'deep',
        group,
        'Method:models.ts:Group.plain#0',
        'Method:models.ts:Numeric.next#0',
        'Method:models.ts:Textual.read#0',
      ),
      ...calls(
        'local',
        'Class:app.ts:Group',
        'Method:app.ts:Group.pick#1',
        'Method:app.ts:Numeric.read#0',
      ),
    ],
  );
});

it('resolves the constructed owner through checked namespaces and literal aliases', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-constructed-owner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'lib.ts': `export class Correct { read() { return 1; } }
export class Group { plain(): Correct { throw 1; } }`,
    'app.ts': `import * as api from './lib.js';
class Decoy { read() { return 2; } }
class Group {
  current(): this { return this; }
  plain(): Decoy { throw 1; }
}
class Child extends Group {}
const lib = { Group: Child };
export function literal() { return new lib.Group().current().plain().read(); }
export function checked() { return new (api satisfies typeof api).Group().plain().read(); }
export function cast() { return new (api as typeof api).Group().plain().read(); }
export function asserted() { return new api!.Group().plain().read(); }
export function either(x: boolean) { return new (x ? api : api).Group().plain().read(); }
export function logical(x: boolean) { return new (x && api || api).Group().plain().read(); }
export function erased() { return new (api as any).Group().plain().read(); }
export function saved() { const c = new (api as typeof api).Group(); return c.plain().read(); }
export function opaque() { const c = new (api as any).Group(); return c.plain().read(); }
export function keyed() { return new api['Group']().plain().read(); }
export function grouped() { return new (api['Group'])().plain().read(); }
export function stored() { const c = new api['Group'](); return c.plain().read(); }
export function dynamic(api: any, key: string) { return new api[key]().plain().read(); }
export function shadowed(api: any) { return new api['Group']().plain().read(); }
export function runtime(api: any) { return new api.Group().plain().read(); }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 31);
  assert.equal(counts.EXTENDS, 1);
});

it('keeps a non-null namespace on direct and saved construction across replay', async () => {
  await assertCachedCalls(
    {
      'models.ts': `export class Group { read() { return 1; } }
export namespace Parts { export class Item {} }`,
      'app.ts': `import * as api from './models.js';
class Group { read() { return 2; } }
export function direct() { return new api!.Group().read(); }
export function saved() { const g = new api!.Group(); return g.read(); }
export function nested() { return new api!.Parts!.Item(); }
export function opaque() { return new (api as any)!.Parts!.Item(); }
export function shadow(api: any) { return new api!.Group().read(); }
export function erased() { return new (api as any)!.Group().read(); }`,
    },
    [
      'Function:app.ts:nested -> Class:models.ts:Parts.Item',
      ...['direct', 'saved'].flatMap((fn) => [
        'Function:app.ts:' + fn + ' -> Class:models.ts:Group',
        'Function:app.ts:' + fn + ' -> Method:models.ts:Group.read#0',
      ]),
    ],
    ({ graph }) =>
      assert.ok(
        graph.getRelationship(
          'rel:CALLS:Function:app.ts:direct->Method:models.ts:Group.read#0:3:34:3:57',
        ),
        'The original call range includes the non-null assertion.',
      ),
  );
});

it('tracks constructor copies through data properties and saved receivers', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-copied-constructor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'models.ts': `export class Item { read() { return 1; } }
export class Group { fluent(): this { return this; } plain(): Item { throw 1; } }`,
    'app.ts': `import * as api from './models.js';
import { Group as Imported } from './models.js';
class Decoy { read() { return 2; } }
class Group { plain(): Decoy { throw 1; } }
namespace Local { export class Group { plain(): Decoy { throw 1; } } }
const direct = { Group: api.Group };
const Copy = api.Group;
const copied = { Group: Copy };
const named = { Group: Imported };
const local = { Group };
const declared = { Group: Local.Group };
export function saved() { const c = new direct['Group'](); return c.fluent().plain().read(); }
export function alias(api: any) { return new copied.Group().plain().read(); }
export function viaImport() { const c = new named.Group(); return c.plain().read(); }
export function own() { const c = new local['Group'](); return c.plain().read(); }
export function viaNamespace() { return new declared.Group().plain().read(); }
export function grouped() { return new (declared['Group'])().plain().read(); }
export function shadow(api: any) { const box = { Group: api.Group }; return new box.Group().plain(); }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 19);
  assert.equal(counts.IMPORTS, 2);
});

it('rejects chains on inaccessible and inapplicable qualified constructors', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Entry { read() { return 1; } }
export class Locked { private constructor() {} plain(): Entry { throw 1; } }
export abstract class Abstract { plain(): Entry { throw 1; } }
export class Required { constructor(n: string) {} plain(): Entry { throw 1; } }
export { Required as Open };`,
      'app.ts': `import * as api from './lib.js';
export function hidden() { return new api.Locked().plain().read(); }
export function abstracted() { return new api.Abstract().plain().read(); }
export function missing() { return new api.Required().plain().read(); }
const locked = { Group: api.Locked };
const required = { Group: api.Required };
export function hiddenCopy() { const c = new locked.Group(); return c.plain().read(); }
export function missingCopy() { return new required['Group']().plain().read(); }
export function visible() { return new api.Open('ok').plain().read(); }`,
    },
    [
      'Function:app.ts:visible -> Class:lib.ts:Required',
      'Function:app.ts:visible -> Method:lib.ts:Required.plain#0',
      'Function:app.ts:visible -> Method:lib.ts:Entry.read#0',
    ],
  );
});

it('distinguishes live constructor exports from saved default values', async () => {
  await assertCachedCalls(
    {
      'lib.js': `export class Item {constructor(){} read(){return 1}}
export class Other {constructor(){} read(){return 2}}
export class Safe {constructor(){} read(){return 3}}
export function load(){return 1}
export function other(){return 2}
export function stable(){return 3}
export {Item as Alias, Safe as Still, load as first, stable as last}
export default Item
if(Math.random()){Item=Other;load=other}`,
      'barrel.js': "export {Alias as Renamed} from './lib.js'",
      'app.js': `import * as api from './lib.js'
import * as bar from './barrel.js'
export function plain(){const first=api;return new first.Item().read()}
export function alias(){const first=api;const C=first.Alias;return new C().read()}
export function barrel(){const first=bar;const C=first.Renamed;return new C().read()}
export function saved(){const first=api;return new first.default().read()}
export function stable(){const first=api;return new first.Safe().read()}
export function stableAlias(){const first=api;const C=first.Still;return new C().read()}
export function directFn(){return api.load()}
export function directFnAlias(){return api.first()}
export function stableFn(){return api.stable()}
export function stableFnAlias(){return api.last()}
export function live(){return new api.Item().read()}
export function aliasLive(){const C=api.Alias;return new C().read()}
export function barrelLive(){const C=bar.Renamed;return new C().read()}
export function retained(){return new api.default().read()}
export function stableLive(){return new api.Safe().read()}`,
    },
    [
      'Function:app.js:saved -> Class:lib.js:Item',
      'Function:app.js:saved -> Method:lib.js:Item.read#0',
      'Function:app.js:retained -> Class:lib.js:Item',
      'Function:app.js:retained -> Method:lib.js:Item.read#0',
      ...['stable', 'stableAlias', 'stableLive'].flatMap((caller) => [
        'Function:app.js:' + caller + ' -> Class:lib.js:Safe',
        'Function:app.js:' + caller + ' -> Method:lib.js:Safe.read#0',
      ]),
      ...['stableFn', 'stableFnAlias'].map(
        (caller) => 'Function:app.js:' + caller + ' -> Function:lib.js:stable',
      ),
    ],
    ({ graph }) =>
      assert.ok(
        [...graph.iterRelationshipsByType('CALLS')].some(
          (edge) =>
            edge.id === 'rel:CALLS:Function:app.js:saved->Method:lib.js:Item.read#0:6:47:6:73',
        ),
      ),
  );
});

it('keeps a declared receiver type when a class export can change', async () => {
  const target = 'Method:lib.js:Item.read#0';
  const sites = [
    ['typed.ts', '2:42:2:50'],
    ['app.js', '3:32:3:40'],
  ];
  await assertCachedCalls(
    {
      'lib.js': `export class Item {read(){return 1}}
if(Math.random())Item=class Other {read(){return 2}}`,
      'typed.ts': `import * as api from './lib.js'
export function typed(x: api.Item){return x.read()}
export function live(){return new api.Item().read()}`,
      'app.js': `import * as api from './lib.js'
/** @param {api.Item} x */
export function typed(x){return x.read()}
export function live(){return new api.Item().read()}`,
    },
    sites.map(([file]) => 'Function:' + file + ':typed -> ' + target),
    ({ graph }) =>
      assert.deepEqual(
        new Set(Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id)),
        new Set(
          sites.map(
            ([file, span]) => 'rel:CALLS:Function:' + file + ':typed->' + target + ':' + span,
          ),
        ),
      ),
  );
});

it('keeps imported types separate from a reassignment of the constructor', async () => {
  const sites = [
    ['Function:typed.ts:named', 'Method:model.js:Item.read#0', '3:37:3:45'],
    ['Function:typed.ts:qualified', 'Method:model.js:Item.read#0', '4:45:4:53'],
    ['Function:typed.ts:peer', 'Method:model.js:Other.read#0', '5:37:5:45'],
    ['Function:app.js:named', 'Method:model.js:Item.read#0', '4:32:4:40'],
    ['Function:app.js:qualified', 'Method:model.js:Item.read#0', '6:36:6:44'],
    ['Function:app.js:peer', 'Method:model.js:Other.read#0', '8:31:8:39'],
  ];
  await assertCachedCalls(
    {
      'model.js': `export class Item {read(){return 1}}
export class Other {read(){return 2}}
if(Math.random()) Item=Other`,
      'typed.ts': `import * as api from './model.js'
import {Item,Other} from './model.js'
export function named(x:Item){return x.read()}
export function qualified(x:api.Item){return x.read()}
export function peer(x:Other){return x.read()}`,
      'app.js': `import * as api from './model.js'
import {Item,Other} from './model.js'
/** @param {Item} x */
export function named(x){return x.read()}
/** @param {api.Item} x */
export function qualified(x){return x.read()}
/** @param {Other} x */
export function peer(x){return x.read()}`,
    },
    sites.map(([from, to]) => from + ' -> ' + to),
    ({ graph }) =>
      assert.deepEqual(
        new Set(Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id)),
        new Set(sites.map(([from, to, span]) => 'rel:CALLS:' + from + '->' + to + ':' + span)),
      ),
  );
});

for (const ext of ['js', 'ts', 'tsx']) {
  const app = 'app.' + ext;
  const lib = 'lib.' + ext;

  it('tracks immutable computed constructor keys and their results in ' + ext, async (t) => {
    const files = {
      [lib]: 'export class Task { run() {} }',
      [app]: `import * as registry from './lib.js';
class Task { run() {} }
class Other { run() {} }
const map = { Task, Secondary: Other };
const key = 'Task';
export function direct() { return new map[key]().run() }
export function grouped() { return new (map[key])().run() }
export function stored() { const instance = new map[key](); return instance.run() }
export function aliased() { const C = map[key]; return new C().run() }
export function bracket() { const C = map['Task']; return new C().run() }
export function copied() { const k = key; return (new map[k]()).run() }
export function alternate() { const key = 'Secondary'; return new map[key]().run() }
export function remote() { return new registry[key]().run() }
export function saved() { const C = registry[key]; return new C().run() }
export function shadow() { const map = {Task: Other}; return new map[key]().run() }
export function baseCopy() { const index = map; class Task { run() {} } return new index[key]().run() }
export function groupKey() { return new map[(key)]().run() }`,
    };
    const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-indexed-constructor-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const compilerOptions = {
      allowJs: true,
      checkJs: true,
      strict: true,
      noEmit: true,
      target: 'ES2023',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      jsx: 'preserve',
      types: [],
    };
    writeFixtureRepo(root, { ...files, 'tsconfig.json': JSON.stringify({ compilerOptions }) });
    const { counts } = await compareProject(root, { workerPoolSize: 1 });
    assert.equal(counts.CALLS, 24);
    const calls = (name: string, file: string, owner: string) => {
      const from = 'Function:' + app + ':' + name + ' -> ';
      return [
        from + 'Class:' + file + ':' + owner,
        from + 'Method:' + file + ':' + owner + '.run#0',
      ];
    };
    await assertCachedCalls(files, [
      ...[
        'direct',
        'grouped',
        'stored',
        'aliased',
        'bracket',
        'copied',
        'baseCopy',
        'groupKey',
      ].flatMap((name) => calls(name, app, 'Task')),
      ...['alternate', 'shadow'].flatMap((name) => calls(name, app, 'Other')),
      ...['remote', 'saved'].flatMap((name) => calls(name, lib, 'Task')),
    ]);
  });

  it('follows module copies at the constructor initializer in ' + ext, async () => {
    const alt = 'alt.' + ext;
    const targets = [
      ['direct', lib, '4:52:4:66'],
      ['copied', lib, '5:70:5:84'],
      ['named', lib, '6:66:6:80'],
      ['hidden', lib, '7:85:7:99'],
      ['peer', alt, '8:83:8:97'],
      ['rebound', alt, '9:88:9:102'],
      ['double', lib, '10:101:10:123'],
      ['shadow', alt, '11:81:11:95'],
      ['factory', lib, '14:85:14:99'],
      ['instance', lib, '15:50:15:73'],
    ].map(([caller, file, span]) => ({
      source: 'Function:' + app + ':' + caller,
      owner: 'Class:' + file + ':Item',
      method: 'Method:' + file + ':Item.read#0',
      span,
    }));
    await assertCachedCalls(
      {
        [lib]: 'export class Item { constructor(){} read(){return 1} }',
        [alt]: 'export class Item { constructor(){} read(){return 2} }',
        [app]: `import * as api from './lib.js'
import * as alt from './alt.js'
export class Item { constructor(){} read(){return 0} }
export function direct(){const C=api['Item'];return new C().read()}
export function copied(){const first=api;const C=first['Item'];return new C().read()}
export function named(){const first=api;const C=first.Item;return new C().read()}
export function hidden(){const first=api;{const api=alt;const C=first['Item'];return new C().read()}}
export function peer(){const first=alt;{const alt=api;const C=first['Item'];return new C().read()}}
export function rebound(){const first=api;{const first=alt;const C=first['Item'];return new C().read()}}
export function double(){const first=api;const next=first;const C=next.Item;const Construct=C;return new Construct().read()}
export function shadow(){const api=alt;const first=api;const C=first.Item;return new C().read()}
export function opaque(){const first=Math.random()?api:alt;const C=first['Item'];return new C().read()}
export function written(){let first=api;first=Math.random()?api:alt;const C=first.Item;return new C().read()}
export function factory(){const first=api;const key='Item';const C=first[key];return new C().read()}
export function instance(){const first=api;return new first.Item().read()}`,
      },
      targets.flatMap(({ source, owner, method }) => [
        source + ' -> ' + owner,
        source + ' -> ' + method,
      ]),
      ({ graph }) =>
        assert.deepEqual(
          new Set(Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id)),
          new Set(
            targets.flatMap(({ source, owner, method, span }) => [
              'rel:CALLS:' + source + '->' + owner,
              'rel:CALLS:' + source + '->' + method + ':' + span,
            ]),
          ),
        ),
    );
  });

  it('withholds ambiguous computed constructors and stale copied values in ' + ext, async () => {
    const flag = ext === 'js' ? 'swap' : 'swap: boolean';
    const field = ext === 'js' ? 'name' : "name: 'Task' | 'Other'";
    await assertCachedCalls(
      {
        [app]: `class Task { run() {} }
class Other { run() {} }
const key = 'Task';
const table = { Task };
export function changed(${flag}) {
  const copy = table;
  if (swap) copy.Task = Other;
  return new table[key]().run();
}
export function dynamic(${field}) { const map = { Task, Other }; return new map[name]().run(); }
export function getter(${flag}) {
  const map = { get Task() { return swap ? Task : Other; } };
  return new map[key]().run();
}
export function rebound(${flag}) {
  const map = { Task };
  let C = map[key];
  if (swap) C = Other;
  return new C().run();
}`,
      },
      [],
      ({ graph }) => {
        // Both candidates exist. An empty call set must reflect ambiguity, not a lost declaration.
        const methods = [...graph.iterNodes()].filter(
          (node) => node.label === 'Method' && node.properties.name === 'run',
        );
        assert.deepEqual(
          methods.map((node) => node.id).sort(),
          ['Other', 'Task'].map((owner) => 'Method:' + app + ':' + owner + '.run#0'),
        );
      },
    );
  });
}
