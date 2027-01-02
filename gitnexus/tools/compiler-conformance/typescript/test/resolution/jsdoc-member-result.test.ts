import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { relationshipSite } from '../../../compare.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { runPipelineFromRepo, writeFixtureRepo } from '../../../support/fixtures.js';
import { compareProject } from '../../check.mjs';

async function compareDocumentation(
  t: TestContext,
  files: Record<string, string>,
  expectedDiagnostics: string[] = [],
) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-jsdoc-owner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const compilerOptions = {
    allowJs: true,
    checkJs: true,
    strict: true,
    noEmit: true,
    target: 'ES2022',
    module: 'ESNext',
    types: [],
  };
  writeFixtureRepo(root, { ...files, 'tsconfig.json': JSON.stringify({ compilerOptions }) });
  const { counts } = await compareProject(root, { workerPoolSize: 1 }, expectedDiagnostics);
  return counts;
}

test('binds JSDoc imports in type space and keeps lexical values and classes independent', async (t) => {
  const files = {
    'model.js': 'export class Item { run(){return 42} } export class Other { run(){return 9} }',
    'decoy.js': 'export class Item { run(){return 1} }',
    'literal.js': `/** @type {' @import { Item } from "./decoy.js" '} */
export let label;`,
    'app.js': `/**
 * @import { Item as Entry, Other } from './model.js'
 * @param {Entry} value
 */
export function use(value) { return value.run(); }
/** @param {Other} value */
export function second(value) { return value.run(); }
/** @param {Entry} value */
export function withValue(value) { const Entry=()=>1; return Entry()+value.run(); }
export function inner() {
  class Entry { run() { return 7; } }
  /** @param {Entry} value */
  function local(value) { return value.run(); }
  return local;
}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.IMPORTS, 1);
  assert.equal(counts.CALLS, 5);
  assert.equal(counts.USES, 4);
  await assertCachedCalls(
    files,
    [
      'Function:app.js:use -> Method:model.js:Item.run#0',
      'Function:app.js:second -> Method:model.js:Other.run#0',
      'Function:app.js:withValue -> Method:model.js:Item.run#0',
      'Function:app.js:withValue -> Function:app.js:withValue.Entry@8:35',
      'Function:app.js:inner.local@12:2 -> Method:app.js:Entry.run#0',
    ],
    ({ graph }) => {
      assert.deepEqual(
        Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
          edge.sourceId,
          edge.targetId,
          edge.reason,
        ]),
        [['File:app.js', 'File:model.js', 'javascript-scope: import (type-only)']],
      );
    },
  );
});

test('keeps JSDoc imports erased and refuses unresolved type owners', async (t) => {
  const files = {
    'model.js': 'export class Item { run() {} }',
    'decoy.js': 'export class Missing { run() {} } export class Unknown { run() {} }',
    'nested.js': 'export class Item { run() {} }',
    'app.js': `/** @import {Item, Missing} from './model.js' */
/** @import {Unknown} from './absent.js' */
/** @param {Item} x */
export function valid(x) { x.run(); }
/** @param {Missing} x */
export function missing(x) { x.run(); }
/** @param {Unknown} x */
export function unknown(x) { x.run(); }
export function erased() { return new Item(); }
export function nested() { class Item { run() {} } return new Item().run(); }
export function invalid() {
  /** @import { Item as Inner } from './nested.js' */
  /** @param {Inner} value */
  function read(value) { value.run(); }
  return read;
}`,
  };
  const counts = await compareDocumentation(t, files, [
    'app.js:1:19 TS2305',
    'app.js:2:27 TS2307',
    'app.js:9:38 TS1361',
    'app.js:12:6 TS1473',
    'app.js:12:37 TS2307',
  ]);
  assert.equal(counts.IMPORTS, 1);
  assert.equal(counts.CALLS, 3);
  assert.equal(counts.USES, 1);
  await assertCachedCalls(files, [
    'Function:app.js:valid -> Method:model.js:Item.run#0',
    'Function:app.js:nested -> Class:app.js:Item',
    'Function:app.js:nested -> Method:app.js:Item.run#0',
  ]);
});

test('binds inherited JSDoc results in the scope of the declared extends argument', async (t) => {
  const files = {
    'model.js': 'export class User {save() {return 1}}',
    'base.js': `/** @template [T=any] */
export class Box {
  /** @param {T} item */
  constructor(item){this.item=item}
  /** @returns {T} */
  get(){return this.item}
}
export class Admin {save(){return 2}}`,
    'app.js': `/** @import {User as Entry} from './model.js' */
import {Box as Base, Admin} from './base.js';
/** @extends {Base<Entry>} */
export class Users extends Base {
  read() {return this.get().save()}
}
/** @param {Users} box */
export function outside(box){class Entry {save(){return -1}} return box.get().save()}
/** @param {Users} box */
export function snapshot(box){const item=box.get();return item.save()}
/** @augments {Base<Admin>} */
export class Admins extends Base {}
/** @extends Base <Admin> */
export class Spaced extends Base {
  read(){return this.get().save()}
}
export function fresh(){return new Admins(new Admin()).get().save()}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 11);
  assert.equal(counts.USES, 4);
  // Braces do not make a separated type argument valid. TypeScript still resolves
  // the runtime base method, but the malformed tag cannot specialize its result.
  const spaced = await compareDocumentation(
    t,
    {
      'base.js': files['base.js'],
      'app.js': `import {Box as Base, Admin} from './base.js';
/** @extends {Base <Admin>} */
export class Braced extends Base { read(){return this.get().save()} }`,
    },
    ['app.js:2:19 TS1005'],
  );
  assert.equal(spaced.EXTENDS, 1);
  assert.equal(spaced.CALLS, 1);
  assert.equal(spaced.USES, 0);
  await assertCachedCalls(
    {
      ...files,
      'controls.js': `/** @import {User as Entry} from './model.js' */
import {Box, Admin} from './base.js';
export class Unbound extends Box {}
/** @param {Unbound} x */
export function bare(x){return x.get().save()}
/** @extends {Box<Entry>} */
export class Override extends Box {
  /** @returns {any} */
  get(){return undefined}
  read(){return this.get().save()}
}
/** @extends {Other<Entry>} */
export class Mismatch extends Box {
  read(){return this.get().save()}
}
/** @extends {Box<Missing>} */
export class Opaque extends Box {
  read(){return this.get().save()}
}
/** @augments {Box <Admin>} */
export class Gap extends Box {
  read(){return this.get().save()}
}
/** @extends {Box<Entry>} */
export class Current extends Box {}
/** @param {Current} x */
export function changed(x){x.get=()=>new Admin();return x.get().save()}
/** @extends {Box<Entry>} */
export class Swapped extends Box {}
Swapped.prototype.get=function(){return new Admin()};
/** @param {Swapped} x */
export function swapped(x){return x.get().save()}`,
    },
    [
      'Method:app.js:Users.read#0 -> Method:base.js:Box.get#0',
      'Method:app.js:Users.read#0 -> Method:model.js:User.save#0',
      'Function:app.js:outside -> Method:base.js:Box.get#0',
      'Function:app.js:outside -> Method:model.js:User.save#0',
      'Function:app.js:snapshot -> Method:base.js:Box.get#0',
      'Function:app.js:snapshot -> Method:model.js:User.save#0',
      'Method:app.js:Spaced.read#0 -> Method:base.js:Box.get#0',
      'Function:app.js:fresh -> Class:app.js:Admins',
      'Function:app.js:fresh -> Class:base.js:Admin',
      'Function:app.js:fresh -> Method:base.js:Box.get#0',
      'Function:app.js:fresh -> Method:base.js:Admin.save#0',
      'Function:controls.js:bare -> Method:base.js:Box.get#0',
      'Method:controls.js:Override.read#0 -> Method:controls.js:Override.get#0',
      'Method:controls.js:Mismatch.read#0 -> Method:base.js:Box.get#0',
      'Method:controls.js:Opaque.read#0 -> Method:base.js:Box.get#0',
      'Method:controls.js:Gap.read#0 -> Method:base.js:Box.get#0',
      'Function:controls.js:changed -> Class:base.js:Admin',
      'Method:controls.js:Swapped.get -> Class:base.js:Admin',
    ],
    ({ graph }) => {
      assert.deepEqual(
        Array.from(graph.iterRelationshipsByType('IMPORTS'))
          .filter((edge) => edge.targetId === 'File:model.js')
          .map((edge) => edge.reason),
        ['javascript-scope: import (type-only)', 'javascript-scope: import (type-only)'],
      );
    },
  );
});

test('resolves default, namespace and container JSDoc imports without builtin fallbacks', async (t) => {
  const files = {
    'model.js': `export default class Default { save() {} }
export class Item { save() {} }
/** @template T */
export class Container { save() {} }`,
    'app.js': `/** @import Selected, {Container as Array} from './model.js' */
/** @import * as api from './model.js' */
/** @param {Selected} value */
export function first(value) { value.save(); }
/** @param {api.Item} value */
export function second(value) { value.save(); }
/** @param {Array<Selected>} rows */
export function third(rows) { rows.save(); }`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 3);
  assert.equal(counts.USES, 4);
  await assertCachedCalls(files, [
    'Function:app.js:first -> Method:model.js:Default.save#0',
    'Function:app.js:second -> Method:model.js:Item.save#0',
    'Function:app.js:third -> Method:model.js:Container.save#0',
  ]);
});

test('resolves conditional and quoted JSDoc imports at their selected module', async (t) => {
  const model = 'export class Item { run() {} } export { Item as "item,key" };';
  const consume = `/** @param {Item} x */
export function use(x) { x.run(); }`;
  const counts = await compareDocumentation(t, {
    'package.json': JSON.stringify({
      type: 'module',
      imports: { '#model': { import: './import.js', require: './require.js' } },
    }),
    'import.js': model,
    'require.js': model,
    'decoy.js': 'export default class Wrong { run() {} }',
    'keys.js': `export default class Selected { run() {} }
class Row { run() {} }
export { Row as "item from './decoy.js'", Row as "@named", Row as "odd-key" };`,
    'names.js': String.raw`/** @import Selected, { "item from './decoy.js'" as Row, "@named" as Other, "odd\x2dkey" as Last } from "./keys.js" */
/** @param {Selected} a @param {Row} b @param {Other} c @param {Last} d */
export function keys(a,b,c,d) { a.run(); b.run(); c.run(); d.run(); }`,
    'escaped.js': "/** @import {It\\u0065m} from '#model' */\n" + consume,
    'plain.js': "/** @import {Item} from '#model' */\n" + consume,
    'inline.js': `/** @param {import('#model', {with: {'resolution-mode': 'require'}}).Item} x */
export function inline(x) { x.run(); }`,
    'explicit.js':
      "/** @import {Item} from '#model' with {'resolution-mode':'require'} */\n" + consume,
    'quoted.js': '/** @import {"item,key" as Item} from "#model" */\n' + consume,
  });
  assert.equal(counts.IMPORTS, 6);
  assert.equal(counts.CALLS, 9);
  assert.equal(counts.USES, 9);
});

test('resolves inline JSDoc parameter imports without giving them a lexical value', async (t) => {
  const files = {
    'left.js': 'export class Item { run() { return 1; } } export { Item as Row };',
    'right.js': 'export class Item { run() { return 2; } }',
    'app.js': `class Item { run() { return 0; } }
/** @param {import('./left.js').Item} x @param y {import("./right.js").Item} */
export function use(x,y) { return x.run() + y.run(); }
/** @param {Item} x */
export function local(x) { return x.run(); }
/** @param {import('./le\\u0066t.js').It\\u0065m}
 * x */
export function shadow(x) { class Item { run() { return 4; } } return x.run(); }
export function outer() {
  class Row { run() { return 5; } }
  /** @param {import(
   * './left.js'
   * ).Row} [row] */
  function nested(row) { return row?.run(); }
  return nested;
}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.IMPORTS, 4);
  assert.equal(counts.CALLS, 5);
  assert.equal(counts.USES, 5);
  await assertCachedCalls(
    files,
    [
      'Function:app.js:use -> Method:left.js:Item.run#0',
      'Function:app.js:use -> Method:right.js:Item.run#0',
      'Function:app.js:local -> Method:app.js:Item.run#0',
      'Function:app.js:shadow -> Method:left.js:Item.run#0',
      'Function:app.js:outer.nested@13:2 -> Method:left.js:Item.run#0',
    ],
    ({ graph }) => {
      assert.deepEqual(graph.getNode('Function:app.js:use')?.properties.parameterTypes, [
        "import('./left.js').Item",
        'import("./right.js").Item',
      ]);
      const imports = [...graph.iterRelationshipsByType('IMPORTS')];
      assert.equal(imports.length, 2);
      for (const edge of imports) assert.equal(edge.reason, 'javascript-scope: import (type-only)');
    },
  );
});

test('selects annotated fields from the inline JSDoc parameter module', async (t) => {
  const files = {
    'model.js': `class Service { run() { return 1; } }
export class Item {
  /** @type {Service} */
  service = new Service();
}`,
    'app.js': `class Service { run() { return 2; } }
class Item { service = new Service(); }
/** @param {import('./model.js').Item} x */
export function use(x) { return x.service.run(); }
/** @param {Item} x */
export function local(x) { return x.service.run(); }`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.IMPORTS, 1);
  assert.equal(counts.CALLS, 4);
  await assertCachedCalls(files, [
    'Class:app.js:Item -> Class:app.js:Service',
    'Class:model.js:Item -> Class:model.js:Service',
    'Function:app.js:use -> Method:model.js:Service.run#0',
    'Function:app.js:local -> Method:app.js:Service.run#0',
  ]);
});

const instanceModels = `export class Base { read() { return 1 } }
export class Child extends Base { read() { return 2 } }
export class Store {
  /** @type {Base | undefined} */
  field
}`;

for (const ext of ['js', 'ts']) {
  test('selects named unions at guarded field calls in ' + ext, async (t) => {
    const js = ext === 'js';
    const receiver = js ? 'x' : 'x: Box';
    const doc = js ? '/** @param {Box} x */' : '';
    const fields = '{field: User|Role, second: Role|User, spare?: Role|User}';
    const header = `import { User, Admin as Role } from './model.js';
${js ? '/** @typedef {' + fields + '} Box */' : 'type Box = ' + fields}`;
    const file = 'app.' + ext;
    const model = 'model.' + ext;
    const files = {
      [model]: `export class User { save(){return 1} inspect(flag=true){return flag} own(){} }
export class Admin { save(){return 2} inspect(flag=true){return !flag} grant(){} }`,
      [file]: `${header}
class Member extends User {save(){return 3} manage(){}}
${doc}
export function refined(${receiver}){if(x.field instanceof Member)return x.field.save()}
${doc}
export function after(${receiver}){if(x.field instanceof Role)return;return x.field.save()}
${doc}
export function direct(${receiver}){if(x.field instanceof Role){return x.field.save()}}
${doc}
export function inverse(${receiver}){if(!(x.second instanceof Role))return x.second.save()}
${doc}
export function optional(${receiver}){if(x.spare instanceof Role)return;return x.spare?.save()}
${doc}
export function beforeArg(${receiver}){if(x.field instanceof Role)return x.field.inspect(Object.is(Object.assign(x,{field:x.second}),x))}
${doc}
export function both(${receiver}){return x.field instanceof Role ? x.field.save() : x.field.save()}`,
    };
    const counts = await compareDocumentation(t, files);
    assert.equal(counts.CALLS, 8);
    assert.equal(counts.USES, 13);
    const user = 'Method:' + model + ':User.save#0';
    const admin = 'Method:' + model + ':Admin.save#0';
    const from = 'Function:' + file + ':';
    await assertCachedCalls(
      {
        ...files,
        [file]:
          files[file] +
          `
${doc}
export function unknown(${receiver}){return x.field.save()}
${doc}
export function sibling(${receiver}){if(x.second instanceof Role)return;return x.field.save()}
${doc}
export function shadow(${receiver}){class Role { save(){} } if(x.field instanceof Role)return;return x.field.save()}
${doc}
export function replaced(${receiver}){if(x.field instanceof Role)return;x.field=x.second;return x.field.save()}
${doc}
export function viaAlias(${receiver}){const y=x;if(x.field instanceof Role){y.field=x.second;return x.field.save()}}
${doc}
export function assigned(${receiver}){if(!(x.field instanceof Role)){Object.assign(x,{field:x.second});return x.field.save()}}
${doc}
function replace(${receiver}){x.field=x.second}
${doc}
export function passed(${receiver}){if(x.field instanceof Role){replace(x);return x.field.save()}}
function make(){return User}
${doc}
export function changedTest(${receiver}){const y=x;if(x.field instanceof Role){y.field=x.second;if(x.field instanceof make())return x.field.save()}}
class Editor extends Member {save(){return 4} edit(){}}
${js ? '/** @typedef {{field:User|Editor}} Branch */\n/** @param {Branch} x */' : 'type Branch = {field:User|Editor}'}
export function branch(${js ? 'x' : 'x: Branch'}){if(x.field instanceof Member)return x.field.save()}
${doc}
export function nested(${receiver}){if(x.field instanceof Role)return Object.is(Object.assign(x,{field:x.second}),x.field.save())}`,
      },
      [
        from + 'refined -> Method:' + file + ':Member.save#0',
        from + 'after -> ' + user,
        from + 'direct -> ' + admin,
        from + 'inverse -> ' + user,
        from + 'optional -> ' + user,
        from + 'beforeArg -> Method:' + model + ':Admin.inspect#1',
        from + 'both -> ' + admin,
        from + 'both -> ' + user,
        from + 'passed -> ' + from + 'replace',
        from + 'changedTest -> ' + from + 'make',
      ],
    );
  });
}

test('instance checks on JSDoc fields preserve exact constructors, shadows and writes', async (t) => {
  const files = {
    'model.js': instanceModels,
    'app.js': `import { Base, Child as Narrow } from './model.js'
class Child extends Base { read() { return 4 } }
/** @typedef {{field: Base, other: Base}} Box */
/** @param {import('./model.js').Store} box */
export function stored(box) { if (box.field instanceof Narrow) return box.field.read() }
/** @param {Box} box */
export function local(box) { if (box.field instanceof Child) return box.field.read() }
/** @param {Box} box */
export function after(box) { if (!(box.field instanceof Narrow)) return; return box.field.read() }
/** @param {Box} box */
export function shadow(box) { const Narrow = Child; if (box.field instanceof Narrow) return box.field.read() }
/** @param {Box} box */
export function separate(box) { if (box.other instanceof Narrow) return box.field.read() }
/** @param {Box} box @param {Base} other */
export function reset(box, other) { if (box.field instanceof Narrow) { box.field = other; return box.field.read() } }`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 6);
  await assertCachedCalls(files, [
    'Function:app.js:stored -> Method:model.js:Child.read#0',
    'Function:app.js:local -> Method:app.js:Child.read#0',
    'Function:app.js:after -> Method:model.js:Child.read#0',
    'Function:app.js:shadow -> Method:app.js:Child.read#0',
    'Function:app.js:separate -> Method:model.js:Base.read#0',
    'Function:app.js:reset -> Method:model.js:Base.read#0',
  ]);
});

test('preserves field checks across conjunctions and repeated JSDoc calls until a write', async (t) => {
  const files = {
    'model.js': instanceModels,
    'app.js': `import { Base, Child as Narrow } from './model.js'
class Local extends Base { read() { return 4 } }
/** @typedef {{field: Base, other: Base}} Box */
/** @param {Box} box */
export function pair(box) { if (box.field instanceof Narrow && box.other instanceof Local) return box.field.read() }
/** @param {Box} box */
export function twice(box) { if (box.field instanceof Narrow) { box.field.read(); return box.field.read() } }
/** @param {Box} box */
export function local(box) { if (box.field instanceof Narrow) { const Narrow = Local; return box.field.read() } }
/** @param {Box} box @param {Base} item */
export function reset(box, item) { if (box.field instanceof Narrow) { box.field.read(); box.field = item; return box.field.read() } }`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 6);
  await assertCachedCalls(files, [
    'Function:app.js:pair -> Method:model.js:Child.read#0',
    'Function:app.js:twice -> Method:model.js:Child.read#0',
    'Function:app.js:twice -> Method:model.js:Child.read#0',
    'Function:app.js:local -> Method:model.js:Child.read#0',
    'Function:app.js:reset -> Method:model.js:Child.read#0',
    'Function:app.js:reset -> Method:model.js:Base.read#0',
  ]);
});

test('keeps the checked field owner after computed or grouped deletes', async (t) => {
  const files = {
    'model.js': instanceModels,
    'app.js': `import { Base, Store, Child as Narrow } from './model.js'
/** @param {import('./model.js').Store} box */
export function computed(box){if(box.field instanceof Narrow){delete box['field'];return box.field?.read()}}
/** @param {import('./model.js').Store} box */
export function grouped(box){if(box.field instanceof Narrow){delete (box.field);return box.field?.read()}}
/** @param {import('./model.js').Store} box @param {import('./model.js').Store} peer */
export function other(box,peer){if(box.field instanceof Narrow){delete peer?.field;return box.field.read()}}
/** @param {Store} box @param {Base} b */
export function assigned(box,b){if(box.field instanceof Narrow){box['field']=b;return box.field.read()}}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 4);
  await assertCachedCalls(files, [
    'Function:app.js:computed -> Method:model.js:Child.read#0',
    'Function:app.js:grouped -> Method:model.js:Child.read#0',
    'Function:app.js:other -> Method:model.js:Child.read#0',
    'Function:app.js:assigned -> Method:model.js:Base.read#0',
  ]);
});

test('preserves a JSDoc field when the writing branch cannot reach the call', async (t) => {
  const files = {
    'model.js': instanceModels,
    'app.js': `import {Base,Child as Narrow} from './model.js'
/** @typedef {{field: Base}} Box */
/** @param {Box} box @param {Base} b @param {boolean} c */
export function after(box,b,c){if(box.field instanceof Narrow){if(c){box.field=b;return box.field.read()}return box.field.read()}}
/** @param {Box} box @param {Base} b @param {boolean} c */
export function joined(box,b,c){if(box.field instanceof Narrow){if(c)box.field=b;return box.field.read()}}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 3);
  await assertCachedCalls(files, [
    'Function:app.js:after -> Method:model.js:Base.read#0',
    'Function:app.js:after -> Method:model.js:Child.read#0',
    'Function:app.js:joined -> Method:model.js:Base.read#0',
  ]);
});

test('checks synchronous inline writes on JSDoc fields in the caller', async (t) => {
  const files = {
    'model.js': instanceModels,
    'app.js': `import {Base, Child as Narrow} from './model.js'
/** @typedef {{field:Base}} Box */
/** @param {Box} x @param {Base} b */
export function direct(x,b){if(x.field instanceof Narrow){(()=>{x.field=b})();return x.field.read()}}
/** @param {Box} x @param {Base} b */
export function deferred(x,b){if(x.field instanceof Narrow){const later=()=>{x.field=b};return x.field.read()}}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 3);
  await assertCachedCalls(files, [
    'Function:app.js:direct -> Method:model.js:Base.read#0',
    'Function:app.js:deferred -> Method:model.js:Child.read#0',
    'Function:app.js:direct -> Function:app.js:direct.fn@3:59',
  ]);
});

test('keeps optional JSDoc calls narrowed after a conditional nullish write', async (t) => {
  const files = {
    'model.js': instanceModels,
    'app.js': `import {Base, Child as Narrow, Store} from './model.js'
/** @param {Store} x @param {boolean} c */
export function stored(x,c){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?.read()}}
/** @param {import('./model.js').Store} x @param {boolean} c */
export function imported(x,c){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?.read()}}
/** @param {Store} x @param {Base} y @param {boolean} c */
export function changed(x,y,c){if(x.field instanceof Narrow){if(c)x.field=y;return x.field?.read()}}
/** @param {Store} x @param {boolean} c @param {boolean} d */
export function twice(x,c,d){if(x.field instanceof Narrow){if(c)x.field=undefined;if(d)x.field=undefined;return x.field?.read()}}
/** @param {Store} x @param {boolean} c @param {boolean} d @param {Base} y */
export function assigned(x,c,d,y){if(x.field instanceof Narrow){if(c)x.field=undefined;if(d)x.field=y;return x.field?.read()}}
/** @param {Store} x @param {boolean} c @param {boolean} d @param {Base} y */
export function skipped(x,c,d,y){if(x.field instanceof Narrow){if(c){x.field=y;return}if(d){x.field=y;return}return x.field?.read()}}
/** @param {Store} x @param {boolean} c @param {Base} y */
export function cleared(x,c,y){if(x.field instanceof Narrow){if(c){x.field=y;x.field=undefined}return x.field?.read()}}
/** @param {Store} x @param {boolean} c @param {Base} y */
export function restored(x,c,y){if(x.field instanceof Narrow){if(c){x.field=undefined;x.field=y}return x.field?.read()}}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 8);
  await assertCachedCalls(files, [
    'Function:app.js:stored -> Method:model.js:Child.read#0',
    'Function:app.js:imported -> Method:model.js:Child.read#0',
    'Function:app.js:changed -> Method:model.js:Base.read#0',
    'Function:app.js:twice -> Method:model.js:Child.read#0',
    'Function:app.js:assigned -> Method:model.js:Base.read#0',
    'Function:app.js:skipped -> Method:model.js:Child.read#0',
    'Function:app.js:cleared -> Method:model.js:Child.read#0',
    'Function:app.js:restored -> Method:model.js:Base.read#0',
  ]);
});

test('binds bracketed JSDoc properties to the documented class across imports', async (t) => {
  const files = {
    'widgets.js': 'export class Widget { draw(){return 1} }',
    'app.js': `import { Widget } from './widgets.js'
/** @typedef {Object} Options
 * @property {Widget} [child]
 * @prop {Widget} [other=undefined] */
/** @param {Options} options */
export function render(options){
  class Widget{draw(){return 2}}
  return options.child?.draw() ?? options.other?.draw()
}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 2);
  const draw = 'Function:app.js:render -> Method:widgets.js:Widget.draw#0';
  await assertCachedCalls(files, [draw, draw], ({ graph }) => {
    const fields = [...graph.iterRelationshipsByType('HAS_PROPERTY')].filter(
      (edge) => edge.sourceId === 'TypeAlias:app.js:Options',
    );
    assert.deepEqual(fields.map((edge) => edge.targetId).sort(), [
      'Property:app.js:Options.child',
      'Property:app.js:Options.other',
    ]);
  });
});

test('preserves nullable JSDoc typedef fields and their exact type references', async (t) => {
  const files = {
    'model.js': instanceModels,
    'decoy.js': `export class Missing { read(){return 8} }
export class T{read(){return 9}}
export class Base{read(){return 0}}`,
    'app.js': `import { Base, Child as Narrow } from './model.js'
class Child extends Base { read(){return 99} }
/** @typedef {{field:Base|undefined}} Box */
/** @typedef {{field: null | Base}} Nullable */
/** @typedef {Object} Options
 * @property {Base | undefined} field */
/** @typedef {{field?:Base}} Optional */
/** @typedef {{field:(Base|undefined)}} Wrapped */
/** @typedef {Object} Maybe
 * @property {Base} [field] */
/** @template T @typedef {{field:T|undefined}} Generic */
/** @param {Box} x */
export function direct(x){return x.field?.read()}
/** @param {Box} x @param {boolean} c */
export function typed(x,c){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?.read()}}
/** @param {Box} x @param {Base} y @param {boolean} c */
export function changed(x,y,c){if(x.field instanceof Narrow){if(c)x.field=y;return x.field?.read()}}
/** @param {Nullable} x @param {boolean} c */
export function nil(x,c){if(x.field instanceof Narrow){if(c)x.field=null;return x.field?.read()}}
/** @param {Options} x @param {boolean} c */
export function tagged(x,c){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?.read()}}
/** @param {Optional} x @param {boolean} c */
export function missing(x,c){if(x.field instanceof Narrow){if(c)delete x.field;return x.field?.read()}}
/** @param {Wrapped} x */
export function wrapped(x){return x.field?.read()}
/** @param {Maybe} x */
export function maybe(x){return x.field?.read()}
/** @param {Generic<Base>} x */
export function slot(x){return x.field?.read()}
/** @param {Box} x */
export function nearby(x){if(x.field instanceof Child)return x.field.read()}
/** @param {Nullable} x */
export function present(x){if(x.field)return x.field.read()}
class e { read(){return 10} }
/** @typedef {{field:undefined | e}} Reversed */
/** @typedef {{field?:Base[]}} Rows */
/** @param {Reversed} x */
export function reversed(x){return x.field?.read()}
/** @param {Rows} x */
export function indexed(x){return x.field?.[0].read()}
/** @param {Wrapped} x @param {boolean} c */
export function protectedRead(x,c){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?.read()}}
/** @param {Generic<Base>} x @param {boolean} c */
export function applied(x,c){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?.read()}}
/** @param {Box} x */
export function decoy(x){class Base { read(){return 7} }return x.field?.read()}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 16);
  assert.equal(counts.USES, 28);
  assert.equal(counts.TYPE_PARAMETER_USES, 1);
  await assertCachedCalls(
    files,
    [
      ...['direct', 'changed', 'wrapped', 'maybe', 'slot', 'present', 'indexed', 'decoy'].map(
        (name) => 'Function:app.js:' + name + ' -> Method:model.js:Base.read#0',
      ),
      ...['typed', 'nil', 'tagged', 'missing', 'protectedRead', 'applied'].map(
        (name) => 'Function:app.js:' + name + ' -> Method:model.js:Child.read#0',
      ),
      'Function:app.js:reversed -> Method:app.js:e.read#0',
      'Function:app.js:nearby -> Method:app.js:Child.read#0',
    ],
    ({ graph }) => {
      const fields = [...graph.iterRelationshipsByType('HAS_PROPERTY')].filter((edge) =>
        edge.sourceId.startsWith('TypeAlias:app.js:'),
      );
      assert.deepEqual(
        fields.map((edge) => edge.id).sort(),
        [
          'Box',
          'Generic',
          'Maybe',
          'Nullable',
          'Optional',
          'Options',
          'Reversed',
          'Rows',
          'Wrapped',
        ].map(
          (name) =>
            'HAS_PROPERTY:TypeAlias:app.js:' + name + '->Property:app.js:' + name + '.field',
        ),
      );
    },
  );
});

test('rejects cleared or unresolved nullable JSDoc typedef fields', async (t) => {
  const files = {
    'model.js': instanceModels,
    'decoy.js': `export class Missing { read(){return 8} }
export class T{read(){return 9}}
export class Base{read(){return 0}}`,
    'app.js': `import { Base } from './model.js'
/** @typedef {{field:Base|undefined}} Box */
/** @typedef {{field:Base|null}} Nullable */
/** @typedef {{field?:Base}} Optional */
/** @typedef {{field:Missing|undefined}} Absent */
/** @param {Box} x */
export function cleared(x){x.field=undefined;return x.field?.read()}
/** @param {Nullable} x */
export function nil(x){x.field=null;return x.field?.read()}
/** @param {Optional} x */
export function removed(x){delete x.field;return x.field?.read()}
/** @param {Absent} x */
export function absent(x){return x.field?.read()}
/** @typedef {{field:unknown|undefined}} Opaque */
/** @param {Opaque} x */
export function opaque(x){return x.field?.read()}
/** @typedef {{field?:Base[]}} Rows */
/** @param {Rows} x */
export function unindexed(x){return x.field?.read()}
/** @template T @typedef {{field:T|undefined}} Generic */
/** @param {Generic<Base>} x */
export function alsoEmpty(x){x.field=undefined;return x.field?.read()}`,
  };
  const counts = await compareDocumentation(t, files, [
    'app.js:5:21 TS2304',
    'app.js:7:61 TS2339',
    'app.js:9:52 TS2339',
    'app.js:11:58 TS2339',
    'app.js:16:42 TS2339',
    'app.js:19:45 TS2339',
    'app.js:22:63 TS2339',
  ]);
  assert.equal(counts.CALLS, 0);
  await assertCachedCalls(files, []);
});

test('instance checks on JSDoc fields reject custom instance predicates', async (t) => {
  const files = {
    'model.js': instanceModels,
    'app.js': `import { Base } from './model.js'
class Custom extends Base {
  read() { return 2 }
  /** @param {unknown} x @returns {x is never} */
  static [Symbol.hasInstance](x) { return false }
}
class Inherited extends Custom { read() { return 3 } }
/** @typedef {{field: Base}} Box */
/** @param {Box} box */
export function direct(box) { if (box.field instanceof Custom) return box.field.read() }
/** @param {Box} box */
export function inherited(box) { if (box.field instanceof Inherited) return box.field.read() }
/** @param {import('./model.js').Store} box */
export function stored(box) { if (box.field instanceof Custom) return box.field.read() }`,
  };
  const counts = await compareDocumentation(t, files, [
    'app.js:10:80 TS2339',
    'app.js:12:86 TS2339',
    'app.js:14:80 TS2339',
  ]);
  assert.equal(counts.CALLS, 0);
  await assertCachedCalls(files, []);
});

test('declines missing inline JSDoc parameter owners beside a namesake', async (t) => {
  const files = {
    'wrong.js': 'export class Other { run() {} }',
    'app.js': `class Item { run() {} }
/** @param {import('./wrong.js').Item} x */
export function wrong(x) { x.run(); }
/** @param {import('./missing.js').Item} x */
export function missing(x) { x.run(); }
/** @param {Item} value */
export function local(value) { value.run(); }`,
  };
  const counts = await compareDocumentation(t, files, ['app.js:2:33 TS2694', 'app.js:4:19 TS2307']);
  assert.equal(counts.IMPORTS, 1);
  assert.equal(counts.CALLS, 1);
  assert.equal(counts.USES, 1);
  await assertCachedCalls(files, ['Function:app.js:local -> Method:app.js:Item.run#0']);
});

test('keeps same-block JSDoc imports separate from the typedef or callback they supply', async (t) => {
  const files = {
    'model.js': `export class Item { run() { return 1; } }
export class Other { run() { return 2; } }
export { Item as "quoted @callback @typedef {Ignored} Phantom tail" };`,
    'leading.js': `/** @import {"quoted @callback @typedef {Ignored} Phantom tail" as Item} from './model.js' with {'resolution-mode':'import'};
 * @typedef {Item} Row */
/** @param {Row} row */
export function read(row) { class Item { run() { return 0; } } return row.run(); }`,
    'trailing.js': `/** @typedef {{item: Part}} Row @import {Other as Part} from './model.js' with {'resolution-mode':'require'} */
/** @param {Row} row */
export function read(row) { return row.item.run(); }`,
    'callback.js': `/** @import {Item} from './model.js' @callback Build @returns {Item} */
/** @param {Build} build */
export function read(build) { return build().run(); }`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.IMPORTS, 3);
  assert.equal(counts.USES, 6);
  // The checker also selects Build's signature. No implementation is supplied.
  assert.equal(counts.CALLS, 4);
  await assertCachedCalls(files, [
    'Function:leading.js:read -> Method:model.js:Item.run#0',
    'Function:trailing.js:read -> Method:model.js:Other.run#0',
    'Function:callback.js:read -> Method:model.js:Item.run#0',
  ]);
});

test('leaves same-block JSDoc aliases unresolved for missing or incorrect imports', async (t) => {
  const call = `/** @param {Row} row */
export function read(row) { class Item { run() { return 0; } } return row.run(); }`;
  const files = {
    'model.js': 'export class Item { run() { return 1; } }',
    'missing.js': "/** @import {Item} from './absent.js' @typedef {Item} Row */\n" + call,
    'wrong.js': "/** @import {Wrong as Item} from './model.js' @typedef {Item} Row */\n" + call,
  };
  const counts = await compareDocumentation(t, files, [
    'missing.js:1:24 TS2307',
    'wrong.js:1:13 TS2305',
  ]);
  assert.equal(counts.IMPORTS, 1);
  assert.equal(counts.USES, 2);
  assert.equal(counts.CALLS, 0);
  await assertCachedCalls(files, []);
});

test('keeps consecutive JSDoc typedefs distinct through import and value shadows', async (t) => {
  const files = {
    'model.js': `export class Item { run(){return 1} } export class Other { run(){return 2} }`,
    'pair.js': `/** @import {Item, Other} from './model.js' @typedef {Item} Row @typedef {Other} Pair */
const Row = () => 3;
/** @param {Row} row @param {Pair} Item */
export function read(row, Item) { const Other = () => 4; return row.run()+Item.run()+Other()+Row(); }`,
    'chain.js': `/** @import {Item} from './model.js'
 * @typedef {Item} Row
 * @typedef {Row} Entry */
/** @param {Entry} row */
export function read(row) { class Item { run() { return 2; } } return row.run(); }`,
    'object.js': `/** @import {Item, Other} from './model.js'
 * @typedef {{ first: Item }} Row
 * @typedef {Object} Pair
 * @property {Other} second
 */
/** @param {Row} row @param {Pair} pair */
export function use(row,pair){return row.first.run()+pair.second.run()}`,
    'callback.js': `/** @import {Item, Other} from './model.js'
 * @callback Build
 * @returns {Item}
 * @typedef {Other} Row */
/** @param {Build} make @param {Row} row */
export function use(make,row){return make().run()+row.run()}`,
    'nullable.js': `/** @import {Item} from './model.js' @typedef {!Item} Present @typedef {?Item} Maybe */
/** @param {Present} value @param {Maybe} other */
export function use(value,other){
  class Present {run(){return 0}}
  class Maybe {run(){return 0}}
  return [value.run(),other?.run()]
}`,
    'nested.js': `/** @import {Item} from './model.js' */
export function outer(){const Item=()=>3;
/** @typedef {Item} Row @typedef {Item} Pair */
/** @param {Row} row @param {Pair} pair */
function use(row,pair){return row.run()+pair.run()+Item()}
return use;}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.IMPORTS, 6);
  // The checker selects the Build signature as well as the 14 executable calls.
  assert.equal(counts.CALLS, 15);
  await assertCachedCalls(
    files,
    [
      'Function:pair.js:read -> Method:model.js:Item.run#0',
      'Function:pair.js:read -> Method:model.js:Other.run#0',
      'Function:pair.js:read -> Function:pair.js:read.Other@3:34',
      'Function:pair.js:read -> Function:pair.js:Row',
      'Function:chain.js:read -> Method:model.js:Item.run#0',
      'Function:callback.js:use -> Method:model.js:Item.run#0',
      'Function:callback.js:use -> Method:model.js:Other.run#0',
      'Function:nullable.js:use -> Method:model.js:Item.run#0',
      'Function:nullable.js:use -> Method:model.js:Item.run#0',
      'Function:object.js:use -> Method:model.js:Item.run#0',
      'Function:object.js:use -> Method:model.js:Other.run#0',
      'Function:nested.js:outer.use@4:0 -> Method:model.js:Item.run#0',
      'Function:nested.js:outer.use@4:0 -> Method:model.js:Item.run#0',
      'Function:nested.js:outer.use@4:0 -> Function:nested.js:outer.Item@1:24',
    ],
    ({ graph }) => {
      const uses = Array.from(graph.iterRelationshipsByType('USES'), (edge) => edge.id)
        .filter((id) => id.startsWith('rel:USES:TypeAlias:pair.js:'))
        .sort();
      assert.deepEqual(uses, [
        'rel:USES:TypeAlias:pair.js:Pair->Class:model.js:Other:1:74:1:79',
        'rel:USES:TypeAlias:pair.js:Row->Class:model.js:Item:1:54:1:58',
      ]);
    },
  );
});

test('keeps multiple JSDoc typedefs with opaque or missing sources away from namesakes', async (t) => {
  const files = {
    'model.js': `export class Item { run(){return 1} } export class Other { run(){return 2} }`,
    'missing.js': `/** @import {Item, Wrong} from './model.js'
 * @typedef {Item} Row
 * @typedef {Wrong} Missing */
/** @param {Row} row @param {Missing} x */
export function read(row, x) { class Missing { run() { return 0; } } return row.run()+x.run(); }`,
    'opaque.js': `/** @import {Item} from './model.js' @typedef {Item} Row @typedef {any} Dynamic @typedef {*} Opaque */
/** @param {Row} row @param {Dynamic} anyValue @param {Opaque} other */
export function use(row,anyValue,other){
  class Dynamic {run(){return 0}}
  class Opaque {run(){return 0}}
  return row.run()+anyValue.run()+other.run()
}`,
    'unresolved.js': `/** @import {Item} from './model.js' @typedef {Item} Row @typedef {Unseen} Unknown */
/** @param {Row} row @param {Unknown[]} others */
export function read(row, others) {
  class Unknown { run() { return 0; } }
  return row.run()+others[0].run();
}`,
    'bare.js': `/** @typedef {object} Data @typedef {Object} Plain */
/** @param {Data} data @param {Plain} plain */
export function use(data,plain){
  class Data {run(){return 0}}
  class Plain {run(){return 0}}
  data.run();
  plain.run();
}`,
  };
  const counts = await compareDocumentation(t, files, [
    'bare.js:6:7 TS2339',
    'bare.js:7:8 TS2339',
    'missing.js:1:19 TS2305',
    'unresolved.js:1:67 TS2304',
  ]);
  assert.equal(counts.CALLS, 3);
  await assertCachedCalls(files, [
    'Function:missing.js:read -> Method:model.js:Item.run#0',
    'Function:opaque.js:use -> Method:model.js:Item.run#0',
    'Function:unresolved.js:read -> Method:model.js:Item.run#0',
  ]);
});

test('stops JSDoc property and callback lists at import and declaration boundaries', async (t) => {
  const files = {
    'model.js': 'export class Item {run(){return 1}}',
    'before.js': `/** @callback Make @returns {Item} @import {Item} from './model.js' @typedef {Item} Row */
/** @param {Make} make @param {Row} row */
export function use(make,row){return make().run()+row.run()}`,
    'after.js': `/** @callback Make @import {Item} from './model.js' @returns {Item} @typedef {Item} Row */
/** @param {Make} make @param {Row} row */
export function use(make,row){return make().run()+row.run()}`,
    'empty.js': `/** @import {Item} from './model.js' @callback Make @import {} from './model.js' @returns {Item} @typedef {Item} Row */
/** @param {Make} make @param {Row} row */
export function use(make,row){return make().run()+row.run()}`,
    'field.js': `/** @typedef {Object} Row @import {Item} from './model.js' @property {Item} item @typedef {Item} Pair */
/** @param {Row} row @param {Pair} pair */
export function use(row,pair){return row.item.run()+pair.run()}`,
    'tagged.js': `/** @typedef {Object} Row @property {Item} item @import {Item} from './model.js' @typedef {Item} Pair */
/** @param {Row} row @param {Pair} pair */
export function use(row,pair){return row.item.run()+pair.run()}`,
    'shared.js': `/** @import {Item} from './model.js' @template T @typedef {{item: T}} Row @typedef {{value: T}} Pair */
/** @param {Row<Item>} row @param {Pair<Item>} pair */
export function use(row,pair){return row.item.run()+pair.value.run()}`,
    'params.js': `/** @import {Item} from './model.js'
 * @callback Make @param {Item} value
 * @typedef {Item} Row */
/** @param {Make} make @param {Row} row */
export function use(make,row){return make(row).run()+row.run()}`,
  };
  const counts = await compareDocumentation(t, files, ['field.js:3:41 TS2339']);
  assert.equal(counts.CALLS, 14);
  assert.equal(counts.PARAMETER_CALLS, 4);
  assert.equal(counts.TYPE_PARAMETER_USES, 2);
  await assertCachedCalls(files, [
    'Function:before.js:use -> Method:model.js:Item.run#0',
    'Function:before.js:use -> Method:model.js:Item.run#0',
    'Function:after.js:use -> Method:model.js:Item.run#0',
    'Function:empty.js:use -> Method:model.js:Item.run#0',
    'Function:field.js:use -> Method:model.js:Item.run#0',
    'Function:tagged.js:use -> Method:model.js:Item.run#0',
    'Function:tagged.js:use -> Method:model.js:Item.run#0',
    'Function:shared.js:use -> Method:model.js:Item.run#0',
    'Function:shared.js:use -> Method:model.js:Item.run#0',
    'Function:params.js:use -> Method:model.js:Item.run#0',
  ]);
});

test('blocks duplicate JSDoc typedefs without hiding an unrelated alias', async () => {
  // TS2300 reports both Row names. A recovered first declaration cannot
  // uniquely supply the call, whereas the independent alias is unambiguous.
  await assertCachedCalls(
    {
      'model.js': 'export class Item { run(){return 1} } export class Other { run(){return 2} }',
      'duplicate.js': `/** @import {Item, Other} from './model.js'
 * @typedef {Item} Row
 * @typedef {Other} Row
 * @typedef {Item} Valid */
/** @param {Row} row */
export function duplicate(row){class Row{run(){return 2}} return row.run()}
/** @param {Valid} valid */
export function positive(valid){return valid.run()}`,
    },
    ['Function:duplicate.js:positive -> Method:model.js:Item.run#0'],
    ({ graph }) => {
      assert.equal(graph.getNode('TypeAlias:duplicate.js:Row'), undefined);
    },
  );
});

test('publishes written JSDoc parameter types at their declared positions across replay', async (t) => {
  const files = {
    'app.js': `class Entry {}
/**
 * @template T
 * @callback Run
 * @param {T} item
 * @returns {T}
 */
/** @callback Factory
 * @returns {Entry}
 */
/** @param {Entry} item @param {Run<Entry>} cb */
export function direct(cb, item) { return item; }
/** @argument {Factory} cb */
export function value(cb) { return cb; }
/** @param cb {Run<Entry>} */
export function nameFirst(cb) { return cb; }
/** @arg {Run<Entry>} cb */
export function* second(skip, cb) { yield cb; }
/** @param {Run<Entry>} cb */
export function tail(cb, ...items) { return items; }
/** @param cb */
export function untyped(cb) { return cb; }
/** @overload
 * @param {Factory} cb
 * @returns {Factory}
 */
export function overloaded(cb) { return cb; }
/** @param {Factory} cb */
export const wrapped = (cb) => cb;
export function plain(cb) { return cb; }
/** @callback Unrelated
 * @param {Entry} item
 * @returns {Entry}
 */
export function unrelated(item) { return item; }
/** @type {Unrelated} @param {Factory} item */
export function typed(item) { return item; }
/** @overload
 * @param {Factory} cb
 * @returns {Factory}
 */
/** @param {Factory|Run<Entry>} cb */
export function implementation(cb) { return cb; }`,
  };
  const expected = {
    direct: ['Run<Entry>', 'Entry'],
    value: ['Factory'],
    second: ['', 'Run<Entry>'],
    nameFirst: ['Run<Entry>'],
    tail: ['Run<Entry>'],
    untyped: undefined,
    overloaded: undefined,
    wrapped: undefined,
    plain: undefined,
    unrelated: undefined,
    typed: undefined,
    implementation: undefined,
  };
  const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-jsdoc-parameters-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, files);
  const declarations = new Map<string, readonly string[] | undefined>();
  const { scopeExtractionFailures } = await runPipelineFromRepo(root, () => {}, {
    workerPoolSize: 1,
    skipDerivedGraphPhases: true,
    onScopeResolved({ parsedFiles }) {
      for (const def of parsedFiles[0].localDefs) {
        if (def.type === 'Function' && def.qualifiedName)
          declarations.set(def.qualifiedName, def.parameterTypes);
      }
    },
  });
  assert.deepEqual(scopeExtractionFailures, []);
  assert.deepEqual(Object.fromEntries(declarations), {
    ...expected,
    tail: ['Run<Entry>', '', 'params'],
  });
  await assertCachedCalls(files, [], ({ graph }) => {
    for (const [name, types] of Object.entries(expected)) {
      const node = graph.getNode('Function:app.js:' + name);
      assert.ok(node, name);
      assert.deepEqual(node.properties.parameterTypes, types, name);
    }
    assert.equal(graph.getNode('Function:app.js:tail')?.properties.parameterCount, undefined);
  });
});

test('binds name-first JSDoc parameters at their written type positions', async (t) => {
  const files = {
    'app.js': `class Entry { save() { return 1; } }
/** @param item {Entry} */
export function direct(item) { return item.save(); }
/** @arg item{Entry} */
export function adjacent(item) { return item.save(); }
/** @argument item
 * {Entry}
 */
export function nextLine(item) { return item.save(); }
/** @param {Entry} item */
export function normal(item) { return item.save(); }
/** @param item - {Entry} */
export function dashed(item) { return item.save(); }
/** @param item example {Entry} */
export function described(item) { return item.save(); }`,
  };
  const counts = await compareDocumentation(t, files, [
    'app.js:13:23 TS7006',
    'app.js:15:26 TS7006',
  ]);
  assert.equal(counts.CALLS, 4);
  assert.equal(counts.USES, 4);
  await assertCachedCalls(
    files,
    ['direct', 'adjacent', 'nextLine', 'normal'].map(
      (name) => 'Function:app.js:' + name + ' -> Method:app.js:Entry.save#0',
    ),
  );
});

test('rechecks guarded JSDoc field reads after a conditional clear', async (t) => {
  const files = {
    'model.js': instanceModels,
    'app.js': `import { Base, Child as Narrow } from './model.js'
class Child extends Base {read(){return 3}}
/** @typedef {{field?:Base|undefined|null}} Row */
/** @param {Row} x @param {boolean} c @param {boolean} d @param {Base} b */
export function nested(x,c,d,b){if(x.field instanceof Narrow){if(c)x.field=undefined;if(x.field)return x.field.read()}}
/** @param {Row} x @param {boolean} c @param {boolean} d @param {Base} b */
export function condition(x,c,d,b){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field&&x.field.read()}}
/** @param {Row} x @param {boolean} c @param {boolean} d @param {Base} b */
export function optional(x,c,d,b){if(x.field instanceof Narrow){if(c)delete x.field;if(x.field!==undefined)return x.field.read()}}
/** @param {Row} x @param {boolean} c @param {boolean} d @param {Base} b */
export function nil(x,c,d,b){if(x.field instanceof Narrow){if(c)x.field=null;if(x.field!==null)return x.field.read()}}
/** @param {Row} x @param {boolean} c @param {boolean} d @param {Base} b */
export function opposite(x,c,d,b){if(x.field instanceof Narrow){if(c)x.field=undefined;if(d)x.field=b;else if(x.field)return x.field.read()}}
/** @param {Row} x @param {boolean} c @param {boolean} d @param {Base} b */
export function assigned(x,c,d,b){if(x.field instanceof Narrow){if(c)x.field=undefined;x.field=b;if(x.field)return x.field.read()}}
/** @param {Row} x @param {boolean} c @param {boolean} d @param {Base} b */
export function different(x,c,d,b){if(x.field instanceof Narrow){if(c)x.field=b;if(x.field)return x.field.read()}}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 7);
  await assertCachedCalls(files, [
    ...['nested', 'condition', 'optional', 'nil', 'opposite'].map(
      (name) => 'Function:app.js:' + name + ' -> Method:model.js:Child.read#0',
    ),
    ...['assigned', 'different'].map(
      (name) => 'Function:app.js:' + name + ' -> Method:model.js:Base.read#0',
    ),
  ]);
});

test('preserves earlier clears on JSDoc records without an instance check', async (t) => {
  const files = {
    'model.js': instanceModels,
    'app.js': `import { Base } from './model.js'
/** @typedef {{field?:Base|undefined|null}} Row */
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function twice(x,y,b,c){x.field=undefined;x.field?.read();return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function logged(x,y,b,c){x.field=undefined;b.read();return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function joined(x,y,b,c){if(c)x.field=undefined;else x.field=undefined;return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function braces(x,y,b,c){if(c){x.field=undefined}else{delete x.field}return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function deleted(x,y,b,c){delete x.field;b.read();return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function nulled(x,y,b,c){x.field=null;b.read();return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function bothNil(x,y,b,c){if(c)x.field=null;else x.field=null;return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function prior(x,y,b,c){x.field=undefined;const z=1;b.read();return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function later(x,y,b,c){x.field=undefined;b.read();const z=2;return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function shadow(x,y,b,c){if(c)x.field=undefined;else{const x=y;x.field=undefined}return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function possible(x,y,b,c){if(c)x.field=undefined;else x.field=b;return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function between(x,y,b,c){if(c)x.field=undefined;else x.field=b;b.read();return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function oneSide(x,y,b,c){if(c)x.field=undefined;b.read();return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function anew(x,y,b,c){x.field=undefined;b.read();x.field=b;return x.field?.read()}`,
  };
  const counts = await compareDocumentation(t, files, [
    'app.js:4:58 TS2339',
    'app.js:4:81 TS2339',
    'app.js:6:75 TS2339',
    'app.js:8:94 TS2339',
    'app.js:10:92 TS2339',
    'app.js:12:73 TS2339',
    'app.js:14:70 TS2339',
    'app.js:16:85 TS2339',
    'app.js:18:84 TS2339',
    'app.js:20:84 TS2339',
  ]);
  assert.equal(counts.CALLS, 13);
  const target = (name: string) => 'Function:app.js:' + name + ' -> Method:model.js:Base.read#0';
  await assertCachedCalls(files, [
    ...['logged', 'deleted', 'nulled', 'prior', 'later', 'shadow', 'possible'].map(target),
    ...['between', 'oneSide', 'anew'].flatMap((name) => [target(name), target(name)]),
  ]);
});

test('mixed nullish clears respect continuing JSDoc record writes', async (t) => {
  const files = {
    'model.js': instanceModels,
    'app.js': `import { Base, Child as Narrow } from './model.js'
/** @typedef {{field?:Base|undefined|null}} Row */
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function mixed(x,y,b,c){if(c)x.field=null;else x.field=undefined;return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function reverse(x,y,b,c){if(c)x.field=undefined;else x.field=null;return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function removed(x,y,b,c){if(c)delete x.field;else x.field=null;return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function dropped(x,y,b,c){if(c)x.field=null;else delete x.field;return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function other(x,y,b,c){if(c)x.field=null;else y.field=undefined;return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function ordinary(x,y,b,c){if(c)x.field=null;else x.field=b;return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function earlier(x,y,b,c){if(c)x.field=null;else x.field=undefined;b.read();return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function one(x,y,b,c){if(c)x.field=undefined;b.read();return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function restore(x,y,b,c){if(c)x.field=null;else x.field=undefined;x.field=b;return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function opposite(x,y,b,c){if(c)x.field=null;else x.field=b;b.read();return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function guarded(x,y,b,c){if(x.field instanceof Narrow){if(c)x.field=null;else x.field=undefined;return x.field?.read()}}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function child(x,y,b,c){if(x.field instanceof Narrow){if(c)x.field=null;b.read();return x.field?.read()}}`,
  };
  const counts = await compareDocumentation(t, files, [
    'app.js:4:88 TS2339',
    'app.js:6:90 TS2339',
    'app.js:8:87 TS2339',
    'app.js:10:87 TS2339',
    'app.js:16:99 TS2339',
    'app.js:24:120 TS2339',
  ]);
  assert.equal(counts.CALLS, 10);
  await assertCachedCalls(files, [
    ...[
      'other',
      'ordinary',
      'earlier',
      'restore',
      'child',
      'one',
      'one',
      'opposite',
      'opposite',
    ].map((name) => 'Function:app.js:' + name + ' -> Method:model.js:Base.read#0'),
    'Function:app.js:child -> Method:model.js:Child.read#0',
  ]);
});

test('keeps an earlier clear across direct tests and literal calls in JSDoc', async (t) => {
  const files = {
    'model.js': `export class Base { read() { return 1 }
/** @param {unknown} value */
mark(value){return value} }
export class Child extends Base { read() { return 2 } }
export class Store {
  /** @type {Base | undefined} */
  field
}`,
    'app.js': `import { Base } from './model.js'
/** @typedef {{field?:Base|undefined|null}} Row */
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function tested(x,y,b,c){x.field=undefined;if(x.field)return x.field.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function nested(x,y,b,c){x.field=undefined;if(c)return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function block(x,y,b,c){delete x.field;if(c){return x.field?.read()}}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function otherArm(x,y,b,c){x.field=null;if(c)return;else return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function literal(x,y,b,c){x.field=undefined;b.mark('x');return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function again(x,y,b,c){x.field=undefined;b.mark(1);b.mark(2);return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function replaced(x,y,b,c){x.field=undefined;b.mark(x.field=b);return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function changed(x,y,b,c){x.field=undefined;if(x.field=b)return x.field.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function move(x,y,b,c){x.field=undefined;if(x=y)return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function same(x,y,b,c){x.field=undefined;if(c){const x=y;return x.field?.read()}}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function side(x,y,b,c){x.field=undefined;if(c){x.field=b;return x.field?.read()}}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function different(x,y,b,c){x.field=undefined;b.mark('x');return y.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function restored(x,y,b,c){x.field=undefined;b.mark('x');x.field=b;return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function third(x,y,b,c){if(c)x.field=null;b.mark(null);return x.field?.read()}
/** @param {Row} x @param {Row} y @param {Base} b @param {boolean} c */
export function assignment(x,y,b,c){x.field=undefined;if(x.field=b)return x.field?.read()}`,
  };
  const counts = await compareDocumentation(t, files, [
    'app.js:4:76 TS2339',
    'app.js:6:71 TS2339',
    'app.js:8:68 TS2339',
    'app.js:10:80 TS2339',
    'app.js:12:79 TS2339',
    'app.js:14:85 TS2339',
  ]);
  assert.equal(counts.CALLS, 16);
  await assertCachedCalls(files, [
    ...['literal', 'again', 'again', 'replaced', 'different', 'restored', 'third'].map(
      (name) => 'Function:app.js:' + name + ' -> Method:model.js:Base.mark#1',
    ),
    ...[
      'replaced',
      'changed',
      'move',
      'same',
      'side',
      'different',
      'restored',
      'third',
      'assignment',
    ].map((name) => 'Function:app.js:' + name + ' -> Method:model.js:Base.read#0'),
  ]);
});

test('nullable record paths retain the exact nested field and array element', async (t) => {
  const files = {
    'model.js': instanceModels,
    'app.js': `import {Base} from './model.js'
/** @typedef {{field?:Base[],other?:Base[]}} Rows */
/** @typedef {{row:{field?:Base,other?:Base}}} Outer */
/** @param {Rows} x @param {Rows} y @param {Base} b @param {boolean} c */
export function array(x,y,b,c){return x.field?.[0].read()}
/** @param {Rows} x @param {Rows} y @param {Base} b @param {boolean} c */
export function cleared(x,y,b,c){x.field=undefined;return x.field?.[0].read()}
/** @param {Rows} x @param {Rows} y @param {Base} b @param {boolean} c */
export function deleted(x,y,b,c){delete x.field;return x.field?.[0].read()}
/** @param {Rows} x @param {Rows} y @param {Base} b @param {boolean} c */
export function optional(x,y,b,c){delete x.field;return x.field?.[0]?.read?.()}
/** @param {Rows} x @param {Rows} y @param {Base} b @param {boolean} c */
export function conditional(x,y,b,c){if(c)delete x.field;return x.field?.[0].read()}
/** @param {Rows} x @param {Rows} y @param {Base} b @param {boolean} c */
export function arrayOther(x,y,b,c){delete x.field;return y.field?.[0].read()}
/** @param {Rows} x @param {Rows} y @param {Base} b @param {boolean} c */
export function arrayRestore(x,y,b,c){x.field=undefined;x.field=[b];return x.field?.[0].read()}
/** @param {Rows} x @param {Rows} y @param {Base} b @param {boolean} c */
export function arrayMove(x,y,b,c){x.field=undefined;x=y;return x.field?.[0].read()}
/** @param {Rows} x @param {Rows} y @param {Base} b @param {boolean} c */
export function arrayAlias(x,y,b,c){x.field=undefined;b.read();return x.field?.[0].read()}
/** @param {Rows} x @param {Rows} y @param {Base} b @param {boolean} c */
export function arrayNeighbor(x,y,b,c){delete x.field;return x.other?.[0].read()}
/** @param {Outer} x @param {Outer} y @param {Base} b @param {boolean} c */
export function nested(x,y,b,c){return x.row.field?.read()}
/** @param {Outer} x @param {Outer} y @param {Base} b @param {boolean} c */
export function nestedClear(x,y,b,c){x.row.field=undefined;return x.row.field?.read()}
/** @param {Outer} x @param {Outer} y @param {Base} b @param {boolean} c */
export function nestedDelete(x,y,b,c){delete x.row.field;return x.row.field?.read()}
/** @param {Outer} x @param {Outer} y @param {Base} b @param {boolean} c */
export function nestedCall(x,y,b,c){x.row.field=undefined;b.read();return x.row.field?.read()}
/** @param {Outer} x @param {Outer} y @param {Base} b @param {boolean} c */
export function nestedConditional(x,y,b,c){if(c)delete x.row.field;return x.row.field?.read()}
/** @param {Outer} x @param {Outer} y @param {Base} b @param {boolean} c */
export function nestedRestore(x,y,b,c){x.row.field=undefined;x.row.field=b;return x.row.field?.read()}
/** @param {Outer} x @param {Outer} y @param {Base} b @param {boolean} c */
export function nestedMove(x,y,b,c){delete x.row.field;x.row=y.row;return x.row.field?.read()}
/** @param {Outer} x @param {Outer} y @param {Base} b @param {boolean} c */
export function nestedOther(x,y,b,c){delete x.row.field;return y.row.field?.read()}
/** @param {Outer} x @param {Outer} y @param {Base} b @param {boolean} c */
export function nestedNeighbor(x,y,b,c){delete x.row.field;return x.row.other?.read()}
/** @param {Outer} x @param {Outer} y @param {Base} b @param {boolean} c */
export function nestedDouble(x,y,b,c){if(c)x.row.field=undefined;else delete x.row.field;return x.row.field?.read()}
/** @param {Outer} x @param {Outer} y @param {Base} b @param {boolean} c */
export function nestedRepeated(x,y,b,c){delete x.row.field;x.row.field?.read();return x.row.field?.read()}`,
  };
  const counts = await compareDocumentation(t, files, [
    'app.js:7:71 TS2339',
    'app.js:9:68 TS2339',
    'app.js:11:70 TS2339',
    'app.js:21:83 TS2339',
    'app.js:27:79 TS2339',
    'app.js:29:77 TS2339',
    'app.js:31:87 TS2339',
    'app.js:43:109 TS2339',
    'app.js:45:72 TS2339',
    'app.js:45:99 TS2339',
  ]);
  assert.equal(counts.CALLS, 14);
  await assertCachedCalls(
    files,
    [
      'array',
      'conditional',
      'arrayOther',
      'arrayRestore',
      'arrayMove',
      'arrayAlias',
      'arrayNeighbor',
      'nested',
      'nestedCall',
      'nestedConditional',
      'nestedRestore',
      'nestedMove',
      'nestedOther',
      'nestedNeighbor',
    ].map((name) => 'Function:app.js:' + name + ' -> Method:model.js:Base.read#0'),
  );
});

test('resolves optional JSDoc parameter types without losing the written suffix', async (t) => {
  const files = {
    'app.js': `class Entry { save() { return 1; } }
class Empty {}
class T { save() { return 2; } }
/** @param {Entry=} item */
export function guarded(item) { return item ? item.save() : 0; }
/** @param {Entry} [item] */
export function bracket(item) { return item ? item.save() : 0; }
/** @param item {Entry=} */
export function optionalChain(item) { return item?.save(); }
/** @param {Entry=} item */
export function shadowed(item) { class Entry { save() { return 3; } } return item?.save(); }
/** @param {Entry[]=} items */
export function indexed(items) { return items?.[0].save(); }
/** @param {Entry|Empty=} item */
export function union(item) { return item?.save(); }
/** @template T @param {T=} item */
export function opaque(item) { return item?.save(); }`,
  };
  const counts = await compareDocumentation(t, files, [
    'app.js:15:43 TS2339',
    'app.js:17:44 TS2339',
  ]);
  assert.equal(counts.CALLS, 5);
  assert.equal(counts.USES, 7);
  assert.equal(counts.TYPE_PARAMETER_USES, 1);
  await assertCachedCalls(
    files,
    ['guarded', 'bracket', 'optionalChain', 'shadowed', 'indexed'].map(
      (name) => 'Function:app.js:' + name + ' -> Method:app.js:Entry.save#0',
    ),
    ({ graph }) => {
      const guarded = graph.getNode('Function:app.js:guarded');
      assert.deepEqual(guarded?.properties.parameterTypes, ['Entry=']);
    },
  );
});

test('retains a declared callback result across structurally compatible parameter assignments', async (t) => {
  const files = {
    'app.js': `class Entry { save(){return 1;} }
class Other { save(){return 2;} }
/** @callback Factory @returns {Entry} */
/** @template T @callback Run @returns {T} */
/** @param {Factory} cb @param {Run<Other>} other */
export function branch(cb,other) { const a=cb().save(); cb=other; return a+cb().save(); }`,
    'typed.ts': `class Entry { save(){return 1;} }
class Other { save(){return 2;} }
type Factory = () => Entry;
type Run<T> = () => T;
export function branch(cb: Factory, other: Run<Other>) { const a=cb().save(); cb=other; return a+cb().save(); }`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.PARAMETER_CALLS, 4);
  assert.equal(counts.CALLS, 8);
  assert.equal(counts.TYPE_PARAMETER_USES, 2);
  await assertCachedCalls(
    files,
    ['app.js', 'typed.ts'].flatMap((file) =>
      Array(2).fill('Function:' + file + ':branch -> Method:' + file + ':Entry.save#0'),
    ),
  );
});

test('uses earlier JSDoc type slots for callback and record defaults at the declaring scope', async (t) => {
  const files = {
    'model.js': `export class Entry { save() { return 1; } }
export class Other { save() { return 2; } }`,
    'app.js': `import { Entry, Other } from './model.js';
class T {save() {return -1}}
class U {save() {return -2}}
/** @template T, [U=T] @typedef {{value:U}} Pair */
/** @template [T=Entry], [U=T] @callback Factory @returns {U} */
/** @param {Pair<Other>} arg */
export function previous(arg){return arg.value.save();}
/** @param {Factory} cb */
export function def(cb){ class Entry {save(){return -1;}} return cb().save(); }
/** @param {Factory<Other>} cb */
export function given(cb){ class Other {save(){return -1;}} return cb().save(); }
/** @param {Factory<Other,Entry>} cb */
export function override(cb){return cb().save();}
/** @param {Factory<any>} cb */
export function opaque(cb){return cb().save();}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.PARAMETER_CALLS, 4);
  assert.equal(counts.CALLS, 8);
  assert.equal(counts.TYPE_PARAMETER_USES, 4);
  await assertCachedCalls(files, [
    'Function:app.js:previous -> Method:model.js:Other.save#0',
    'Function:app.js:def -> Method:model.js:Entry.save#0',
    'Function:app.js:given -> Method:model.js:Other.save#0',
    'Function:app.js:override -> Method:model.js:Entry.save#0',
  ]);
});

test('resolves chained callback defaults without capturing a shadow or replacing any', async (t) => {
  const files = {
    'app.ts': `class Entry { save(){return 1;} }
class T { save(){return 2;} }
class U { save(){return 3;} }
type Factory<T = Entry, U = T, V = U> = () => V;
export function def(cb: Factory){ class Entry {save(){return -1;}} return cb().save(); }
export function given(cb: Factory<U>){ class U {save(){return -1;}} return cb().save(); }
export function opaque(cb: Factory<any>){return cb().save();}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.PARAMETER_CALLS, 3);
  assert.equal(counts.CALLS, 5);
  assert.equal(counts.TYPE_PARAMETER_USES, 3);
  await assertCachedCalls(files, [
    'Function:app.ts:def -> Method:app.ts:Entry.save#0',
    'Function:app.ts:given -> Method:app.ts:U.save#0',
  ]);
});

test('traces the exact factory beneath a documented property and rejects casts and computed keys', async (t) => {
  const files = {
    'model.js': `export class Entry { save() { return 1; } }
export class Other { save() { return 2; } }
/** @template T @typedef {{value:T}} Box */
/** @returns {Box<Entry>} */
export function make() { return {value:new Entry()}; }
/** @param {Other} other @returns {Box<Other>} */
export function build(other){ return {value:other}; }`,
    'app.js': `import { make, build, Other } from './model.js';
export function result() { return make().value.save(); }
export function spaces() { return make( ).value.save(); }
export function wrapped() { return (make()).value.save(); }
export function keyed() { return make()['value'].save(); }
export function optional() { return make?.()?.value?.save(); }
export function annotated() { return make(/* one */)['value'].save(); }
export function called() { return build(new Other()).value.save(); }
export function multiline() {
  return (make(
  )).value.save();
}
export function uncalled() { return make.value.save(); }
export function wrongKey() { return make()['wrong'].save(); }
/** @param {string} key */
export function dynamic(key){return make()[key].save();}
export function casted() { return /** @type {{value: string}} */ (make()).value.save(); }
export function leaked() { return (make).value.save(); }
export function variable() { const value='wrong';return make()[value].save(); }
export function computed() { return make()['val' + 'ue'].save(); }
export function shadow() { function make() {return {value:''};} return make().value.save(); }`,
  };
  const counts = await compareDocumentation(t, files, [
    'app.js:13:41 TS2339',
    'app.js:14:36 TS7053',
    'app.js:16:36 TS7053',
    'app.js:17:45 TS2352',
    'app.js:17:80 TS2339',
    'app.js:18:41 TS2339',
    'app.js:19:56 TS7053',
    'app.js:20:36 TS7053',
    'app.js:21:84 TS2339',
  ]);
  assert.equal(counts.CALLS, 24);
  assert.equal(counts.USES, 5);
  assert.equal(counts.TYPE_PARAMETER_USES, 1);
  assert.equal(counts.REJECTED_CALLS, 2);
  const consumers = ['result', 'spaces', 'wrapped', 'keyed', 'optional', 'annotated', 'multiline'];
  await assertCachedCalls(files, [
    ...consumers.map((name) => 'Function:app.js:' + name + ' -> Method:model.js:Entry.save#0'),
    ...[...consumers, 'wrongKey', 'dynamic', 'casted', 'variable', 'computed'].map(
      (name) => 'Function:app.js:' + name + ' -> Function:model.js:make',
    ),
    'Function:model.js:make -> Class:model.js:Entry',
    'Function:app.js:called -> Class:model.js:Other',
    'Function:app.js:called -> Function:model.js:build',
    'Function:app.js:called -> Method:model.js:Other.save#0',
    'Function:app.js:shadow -> Function:app.js:shadow.make@20:27',
  ]);
});

test('preserves nested JSDoc applications and array levels through identity aliases', async (t) => {
  const files = {
    'model.js': `export class Entry { save() { return 1; } }
export class Other { save() { return 2; } }`,
    'app.js': `import { Entry, Other } from './model.js';
/** @template T @typedef {T} Alias */
/** @template T @typedef {{value:T}} Box */
/** @typedef {Other} Item */
/** @template T @typedef {{value:T[]}} Rows */
/** @template T @typedef {T[]} Batch */
/** @param {Alias<Alias<Entry>>} item */
export function direct(item) { return item.save(); }
/** @param {Alias<Box<Entry>>} item */
export function inAlias(item) { return item.value.save(); }
/** @param {Box<Alias<Other>>} item */
export function inBox(item) { return item.value.save(); }
/** @param {Box<Box<Entry>>} item */
export function boxes(item) { return item.value.value.save(); }
/** @param {Box<Alias<Alias<Item>>>} item */
export function nested(item) { class Other{ save() {} } return item.value.save(); }
/** @param {Box<Alias<Entry[]>>} item */
export function indexed(item) { return item.value[0].save(); }
/** @param {Rows<Alias<Entry>>} item */
export function rows(item) { return item.value[0].save(); }
/** @param {Batch<Alias<Entry>>} items */
export function batch(items) { return items[0].save(); }
/** @param {Box<Alias<Entry[]>>} item */
export function unindexed(item) { return item.value.save(); }
/** @param {Box<Box<Entry>>} item */
export function noField(item) { return item.value.save(); }
/** @param {Box<Alias<unknown>>} item */
export function unknown(item) { return item.value.save(); }`,
    'decoy.js': `export class Alias { save() {} }
export class Box { save() {} }
export class Entry { save() {} }`,
  };
  const counts = await compareDocumentation(t, files, [
    'app.js:24:52 TS2339',
    'app.js:26:50 TS2339',
    'app.js:28:39 TS18046',
  ]);
  assert.equal(counts.CALLS, 8);
  assert.equal(counts.USES, 34);
  assert.equal(counts.TYPE_PARAMETER_USES, 4);
  await assertCachedCalls(files, [
    ...['direct', 'inAlias', 'boxes', 'indexed', 'rows', 'batch'].map(
      (name) => 'Function:app.js:' + name + ' -> Method:model.js:Entry.save#0',
    ),
    ...['inBox', 'nested'].map(
      (name) => 'Function:app.js:' + name + ' -> Method:model.js:Other.save#0',
    ),
  ]);
});

test('keeps nested JSDoc template slots bound or opaque in the presence of a namesake class', async (t) => {
  const files = {
    'model.js': `export class Entry { save() { return 1; } }
export class Other { save() { return 2; } }`,
    'app.js': `import { Entry, Other } from './model.js';
class T {save() {return -1}}
/** @template T @typedef {T} Alias */
/** @template T @typedef {{value:T}} Box */
/** @template {Entry} T @param {Box<Box<T>>} arg */
export function bound(arg){return arg.value.value.save();}
/** @template T @param {Box<Box<T>>} arg */
export function opaque(arg){return arg.value.value.save();}
/** @template {Other} T @param {Box<Box<T[]>>} arg */
export function arrayBound(arg){return arg.value.value[0].save();}
/** @template T @param {Box<Box<T[]>>} arg */
export function arrayOpaque(arg){return arg.value.value[0].save();}
/** @template {Entry} T @param {Alias<Alias<T>>} item */
export function directBound(item){return item.save();}
/** @template T @param {Alias<Alias<T>>} item */
export function directOpaque(item){return item.save();}
/** @template {Other} T @param {Alias<Box<T>>} item */
export function wrappedBound(item){return item.value.save();}
/** @template T @param {Alias<Box<T>>} item */
export function wrappedOpaque(item){return item.value.save();}
/** @template {Entry} T @param {Box<Alias<T>>} arg */
export function throughIdentity(arg){return arg.value.save();}
/** @template T @param {Box<Alias<T>>} arg */
export function opaqueIdentity(arg){return arg.value.save();}
/** @template {Other} T @param {Box<Alias<T[]>>} arg */
export function arrayIdentity(arg){return arg.value[0].save();}
/** @template T @param {Box<Alias<T[]>>} arg */
export function opaqueArrayIdentity(arg){return arg.value[0].save();}
/** @template T @param {Alias<Alias<Alias<Box<Box<T>>>>>} item */
export function deepOpaque(item){return item.value.value.save();}`,
    'decoy.js': `export class T { save() {} }
export class Box { save() {} }`,
  };
  const counts = await compareDocumentation(t, files, [
    'app.js:8:51 TS2339',
    'app.js:12:59 TS2339',
    'app.js:16:47 TS2339',
    'app.js:20:54 TS2339',
    'app.js:24:53 TS2339',
    'app.js:28:61 TS2339',
    'app.js:30:57 TS2339',
  ]);
  assert.equal(counts.CALLS, 6);
  assert.equal(counts.REJECTED_CALLS, 7);
  assert.equal(counts.USES, 35);
  assert.equal(counts.TYPE_PARAMETER_USES, 15);
  await assertCachedCalls(files, [
    ...['bound', 'directBound', 'throughIdentity'].map(
      (name) => 'Function:app.js:' + name + ' -> Method:model.js:Entry.save#0',
    ),
    ...['arrayBound', 'wrappedBound', 'arrayIdentity'].map(
      (name) => 'Function:app.js:' + name + ' -> Method:model.js:Other.save#0',
    ),
  ]);
});

test('indexes each array dimension around applied JSDoc aliases before selecting members', async (t) => {
  const files = {
    'model.js': `export class Entry { save() { return 1; } }
export class Other { save() { return 2; } }`,
    'app.js': `import { Entry, Other } from './model.js';
/** @template T @typedef {T} Alias */
/** @template T @typedef {{value:T}} Box */
/** @template T @typedef {T[]} Batch */
/** @param {Alias<Alias<Other>[]>} item */
export function repeated(item){return item[0].save();}
/** @param {Alias<Alias<Entry[]>[]>} item */
export function stacked(item){return item[0][0].save();}
/** @param {Batch<Alias<Entry>[]>} item */
export function batch(item){return item[0][0].save();}
/** @param {Alias<Box<Other>[]>} item */
export function row(item){return item[0].value.save();}
/** @param {Alias<Box<Alias<Other>>[]>} item */
export function mixed(item){return item[0].value.save();}
/** @param {Alias<Alias<Entry>[]>} item */
export function unindexed(item){return item.save();}
/** @param {Alias<Alias<Entry[]>[]>} item */
export function incomplete(item){return item[0].save();}
/** @param {Alias<Alias<Entry>[]|number>} item */
export function either(item){return item.save();}
/** @param {Alias<Alias<unknown>[]>} item */
export function opaque(item){return item[0].save();}`,
    'decoy.js': `export class Alias { save() {} }
export class Box { save() {} }
export class Entry { save() {} }`,
  };
  const counts = await compareDocumentation(t, files, [
    'app.js:16:44 TS2339',
    'app.js:18:48 TS2339',
    'app.js:20:41 TS2339',
    'app.js:22:36 TS2571',
  ]);
  assert.equal(counts.CALLS, 5);
  assert.equal(counts.REJECTED_CALLS, 3);
  assert.equal(counts.USES, 27);
  assert.equal(counts.TYPE_PARAMETER_USES, 3);
  await assertCachedCalls(files, [
    ...['stacked', 'batch'].map(
      (name) => 'Function:app.js:' + name + ' -> Method:model.js:Entry.save#0',
    ),
    ...['repeated', 'row', 'mixed'].map(
      (name) => 'Function:app.js:' + name + ' -> Method:model.js:Other.save#0',
    ),
  ]);
});

test('preserves JSDoc template bounds in named arrays without indexing a user-defined Array', async (t) => {
  const files = {
    'builtins.js': `class T {save(){return 0;}}
class Entry {save(){return 1;}}
/** @template T @typedef {{value:T}} Box */
/** @template T @typedef {T} Alias */
/** @template {Entry} T @param {Box<Array<T>>} arg */
export function array(arg){return arg.value[0].save();}
/** @template T @param {Box<Array<T>>} arg */
export function opaque(arg){return arg.value[0].save();}
/** @template {Entry} T @param {Box<ReadonlyArray<T>>} arg */
export function read(arg){return arg.value[0].save();}
/** @template T @param {Box<ReadonlyArray<T>>} arg */
export function opaqueRead(arg){return arg.value[0].save();}
/** @template T @param {Box<Alias<Array<T>>>} arg */
export function opaqueAlias(arg){return arg.value[0].save();}
/** @template {Entry} T @param {Box<T[]>} arg */
export function ordinary(arg){return arg.value[0].save();}
/** @template T @param {Box<T[]>} arg */
export function ordinaryOpaque(arg){return arg.value[0].save();}`,
    'local.js': `class Entry {save(){return 1;}}
/** @template X */
class Array {save(){return 2;}}
/** @template T @typedef {{value:T}} Box */
/** @param {Box<Array<Entry>>} arg */
export function owner(arg){return arg.value.save();}
/** @param {Box<Array<Entry>>} arg */
export function shadow(arg){return arg.value[0].save();}
/** @param {Box<Entry[]>} arg */
export function element(arg){return arg.value[0].save();}
/** @template {Entry} T @param {Box<Array<T>>} arg */
export function bound(arg){return arg.value.save();}
/** @template {Entry} T @param {Box<Array<T>>} arg */
export function blocked(arg){return arg.value[0].save();}`,
  };
  const counts = await compareDocumentation(t, files, [
    'builtins.js:12:52 TS2339',
    'builtins.js:14:53 TS2339',
    'builtins.js:18:56 TS2339',
    'builtins.js:8:48 TS2339',
    'local.js:14:36 TS7053',
    'local.js:8:35 TS7053',
  ]);
  assert.equal(counts.CALLS, 6);
  assert.equal(counts.REJECTED_CALLS, 4);
  assert.equal(counts.USES, 25);
  assert.equal(counts.TYPE_PARAMETER_USES, 12);
  await assertCachedCalls(files, [
    ...['array', 'read', 'ordinary'].map(
      (name) => 'Function:builtins.js:' + name + ' -> Method:builtins.js:Entry.save#0',
    ),
    ...['owner', 'bound'].map(
      (name) => 'Function:local.js:' + name + ' -> Method:local.js:Array.save#0',
    ),
    'Function:local.js:element -> Method:local.js:Entry.save#0',
  ]);
});

test('preserves callback parameter and return references at the alias declaration', async (t) => {
  const counts = await compareDocumentation(t, {
    'app.js': `class Entry { save() { return 1; } }
class T { save() { return 2; } }
/**
 * @template T
 * @callback Run
 * @param {T} value
 * @returns {T}
 */
/** @callback Factory
 * @returns {Entry}
 */
/** @param {Run<Entry>} cb @param {Entry} item */
export function direct(cb, item) { return [cb, item]; }
/** @param {Factory} cb */
export function factory(cb) { return cb; }`,
  });
  assert.equal(counts.TYPE_PARAMETER_USES, 2);
  assert.equal(counts.USES, 5);
});

for (const ext of ['js', 'ts']) {
  test(
    'selects a named callback result in its declaration or argument scope in ' + ext,
    async (t) => {
      const files: Record<string, string> =
        ext === 'js'
          ? {
              'app.js': `class Entry { save() { return 1; } }
class T { save() { return 2; } }
/**
 * @template T
 * @callback Run
 * @param {T} value
 * @returns {T}
 */
/** @callback Factory
 * @returns {Entry}
 */
/** @param {Run<Entry>} cb @param {Entry} item */
export function direct(cb, item) { return cb(item).save(); }
/** @param {Factory} cb */
export function value(cb) { const item = cb(); return item.save(); }
/** @param {Run<any>} cb @param {Entry} item */
export function opaque(cb, item) { return cb(item).save(); }
/** @param {Factory} cb */
export function shadow(cb) {
  class Entry { save() { return 3; } }
  return cb().save();
}`,
            }
          : {
              'app.ts': `import { Entry as Selected, type Run, type Factory } from './model.js';
class Entry { save() { return 2; } }
class T { save() { return 3; } }
export function direct(cb: Run<Selected>, item: Selected) { return cb(item).save(); }
export function value(cb: Factory) { const item = cb(); return item.save(); }
export function opaque(cb: Run<any>, item: Selected) { return cb(item).save(); }
export function shadow(cb: Factory) { return cb().save(); }`,
              'model.ts': `export class Entry { save() { return 1; } }
export type Run<T> = (value: T) => T;
export type Factory = () => Entry;`,
            };
      const counts = await compareDocumentation(t, files);
      assert.equal(counts.TYPE_PARAMETER_USES, 2);
      assert.equal(counts.PARAMETER_CALLS, 4);
      assert.equal(counts.CALLS, 7);
      const file = 'app.' + ext;
      const target = ext === 'js' ? 'app.js' : 'model.ts';
      await assertCachedCalls(
        files,
        ['direct', 'value', 'shadow'].map(
          (caller) => 'Function:' + file + ':' + caller + ' -> Method:' + target + ':Entry.save#0',
        ),
        ({ graph }) => {
          const positions =
            ext === 'js'
              ? ['13:42:13:57', '15:54:15:65', '21:9:21:20']
              : ['4:67:4:82', '5:63:5:74', '7:45:7:56'];
          for (const [i, caller] of ['direct', 'value', 'shadow'].entries()) {
            const id =
              'rel:CALLS:Function:' +
              file +
              ':' +
              caller +
              '->Method:' +
              target +
              ':Entry.save#0:' +
              positions[i];
            assert.ok(graph.getRelationship(id), id);
          }
        },
      );
    },
  );
}

test('resolves chained typedefs at their declarations through generic applications', async (t) => {
  const files = {
    'model.js': `export class Entry { save() { return 1; } }`,
    'app.js': `import { Entry } from './model.js';
/** @template T @typedef {{value:T}} Box */
/** @template T @typedef {T} Alias */
/** @typedef {Entry} Item */
/** @typedef {Item} Saved */
/** @param {Alias<Item>} item */
export function copy(item) { return item.save(); }
/** @param {Box<Item>} item */
export function store(item) { class Entry {save() {return 99;}} return item.value.save(); }
/** @param {Alias<Saved>} item */
export function chain(item) { return item.save(); }
/** @param {Box<Saved>} item */
export function record(item) { class Item {save() {return 98;}} return item.value.save(); }
/** @param {Box<Entry>} item */
export function optional(item) { return item?.value?.save(); }
/** @param {Box<Saved[]>} item */
export function grouped(item) { return item.value[0].save(); }
/** @param {Box<Saved[]>} item */
export function ungrouped(item) { return item.value.save(); }`,
    'decoy.js': `export class Item { save() {return 4;} }
export class Saved { save() {return 6;} }`,
  };
  const counts = await compareDocumentation(t, files, ['app.js:19:52 TS2339']);
  assert.equal(counts.TYPE_PARAMETER_USES, 2);
  assert.equal(counts.USES, 16);
  assert.equal(counts.CALLS, 6);
  await assertCachedCalls(
    files,
    ['copy', 'store', 'chain', 'record', 'optional', 'grouped'].map(
      (name) => 'Function:app.js:' + name + ' -> Method:model.js:Entry.save#0',
    ),
  );
});

test('binds JSDoc typedef templates and exact inline and tagged property owners across replay', async (t) => {
  const files = {
    'model.js': `export class Entry { save() { return 1; } }
export class Other { save() { return 2; } }`,
    'app.js': `import { Entry, Other } from './model.js';
class T { save() { return 0; } }
/** @template T @typedef {T} Alias */
/** @template T @typedef {{item: T, raw: Entry}} Options */
/**
 * @template T
 * @typedef {object} Box
 * @property {T} value
 */
/** @template {Entry} [T=Entry] @typedef {{item:T}} Defaulted */
/** @typedef {{item: Entry}} Plain */
/** @param {Alias<Other>} item */
export function direct(item) { return item.save(); }
/** @param {Options<Other>} opts */
export function generic(opts) { return opts.item.save() + opts.raw.save(); }
/** @param {Box<Entry>} item */
export function field(item) { class Entry { save() {} } return item.value.save(); }
/** @param {Defaulted} opts */
export function implicit(opts) { return opts.item.save(); }
/** @param {Plain} item */
export function plain(item) { return item.item.save(); }
/** @returns {Options<Entry>} */
export function make() { const item = new Entry(); return {item, raw:item}; }
export function forward() { return make().item.save(); }
/** @template T @typedef {{value:T}} Unused */
export class Named {}`,
    'decoy.js': `export class Options { save() {} }
export class T { save() {} }
export class Entry { save() {} }`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 9);
  assert.equal(counts.TYPE_PARAMETER_USES, 5);
  assert.equal(counts.USES, 14);
  await assertCachedCalls(
    files,
    [
      'Function:app.js:direct -> Method:model.js:Other.save#0',
      'Function:app.js:generic -> Method:model.js:Other.save#0',
      'Function:app.js:make -> Class:model.js:Entry',
      'Function:app.js:forward -> Function:app.js:make',
      ...['generic', 'field', 'implicit', 'plain', 'forward'].map(
        (name) => 'Function:app.js:' + name + ' -> Method:model.js:Entry.save#0',
      ),
    ],
    ({ graph }) => {
      const fields = Array.from(graph.iterRelationshipsByType('HAS_PROPERTY'), (edge) => edge.id);
      assert.deepEqual(
        fields.sort(),
        [
          'Box.value',
          'Defaulted.item',
          'Options.item',
          'Options.raw',
          'Plain.item',
          'Unused.value',
        ].map(
          (field) =>
            'HAS_PROPERTY:TypeAlias:app.js:' + field.split('.')[0] + '->Property:app.js:' + field,
        ),
      );
    },
  );
});

test('rejects missing, opaque, unindexed and uncalled JSDoc typedef receivers', async (t) => {
  const files = {
    'app.js': `class Entry { save() { return 1; } }
class T { save() { return 0; } }
/** @template T @typedef {{item:T}} Box */
/** @template T @typedef {T} Alias */
/** @param {Box<Missing>} opts */
export function unavailable(opts){return opts.item.save();}
/** @param {Box<unknown>} opts */
export function unknown(opts){return opts.item.save();}
/** @param {Box<Entry[]>} opts */
export function missingIndex(opts){return opts.item.save();}
/** @param {Box<Entry>} opts */
export function missingField(opts){return opts.other.save();}
/** @param {Box<Entry>} opts */
export function missingAccess(opts){return opts.save();}
/** @param {Box<Entry | number>} opts */
export function dynamic(opts){return opts.item.save();}
/** @returns {Box<Entry>} */
function make(){return {item:new Entry()};}
export function uncalled(){return make.item.save();}
/** @param {Alias<Missing>} item */
export function missingDirect(item){return item.save();}`,
    'decoy.js': `export class Missing { save() { return 2; } }
export class T { save() { return 3; } }
export class Box { save() { return 4; } }
export class Alias { save() { return 5; } }`,
  };
  const counts = await compareDocumentation(t, files, [
    'app.js:10:52 TS2339',
    'app.js:12:47 TS2339',
    'app.js:14:48 TS2339',
    'app.js:16:47 TS2339',
    'app.js:19:39 TS2339',
    'app.js:20:18 TS2304',
    'app.js:5:16 TS2304',
    'app.js:8:37 TS18046',
  ]);
  assert.equal(counts.TYPE_PARAMETER_USES, 2);
  assert.equal(counts.USES, 13);
  assert.equal(counts.CALLS, 1);
  await assertCachedCalls(files, ['Function:app.js:make -> Class:app.js:Entry']);
});

test('preserves the declaring function of JSDoc templates used as typedef arguments', async (t) => {
  const files = {
    'app.js': `import { Entry } from './entry.js';
class T { save() { return 0; } }
/** @template T @typedef {{value:T}} Box */
/** @template T @typedef {T} Alias */
/** @template {Entry} T @param {Box<T>} box */
export function record(box){return box.value.save();}
/** @template {Entry} T @param {Alias<T>} item */
export function direct(item){return item.save();}
/** @template T @param {Box<T>} box */
export function opaque(box){return box.value.save();}
/** @template T @param {Alias<T>} item */
export function unknown(item){return item.save();}
/** @template T @param {T} item @returns {T} */
export function id(item){return item;}`,
    'entry.js': `export class Entry { save() { return 1; } }`,
  };
  const counts = await compareDocumentation(t, files, [
    'app.js:10:45 TS2339',
    'app.js:12:42 TS2339',
  ]);
  assert.equal(counts.TYPE_PARAMETER_USES, 8);
  assert.equal(counts.USES, 6);
  assert.equal(counts.CALLS, 2);
  await assertCachedCalls(files, [
    'Function:app.js:record -> Method:entry.js:Entry.save#0',
    'Function:app.js:direct -> Method:entry.js:Entry.save#0',
  ]);
});

test('resolves template arguments on both sides of an array boundary in JSDoc typedefs', async (t) => {
  const files = {
    'app.js': `import { Entry } from './entry.js';
class T { save(){return 43;} }
/** @template U @typedef {{item:U}} Box */
/** @template U @typedef {U} Alias */
/** @template T @param {Box<T[]>} opts */
export function inner(opts) { return opts.item[0].save(); }
/** @template T @param {Box<T>[]} opts */
export function outer(opts) { return opts[0].item.save(); }
/** @template T @param {Alias<T[]>} opts */
export function alias(opts) { return opts[0].save(); }
/** @template T @param {Alias<T>[]} opts */
export function nested(opts) { return opts[0].save(); }
/** @template {Entry} T @param {Box<T[]>} opts */
export function boundInner(opts) { return opts.item[0].save(); }
/** @template {Entry} T @param {Box<T>[]} opts */
export function boundOuter(opts) { return opts[0].item.save(); }
/** @template {Entry} T @param {Alias<T[]>} opts */
export function boundAlias(opts) { return opts[0].save(); }
/** @template {Entry} T @param {Alias<T>[]} opts */
export function boundNested(opts) { return opts[0].save(); }`,
    'entry.js': `export class Entry { save() { return 1; } }`,
  };
  const counts = await compareDocumentation(t, files, [
    'app.js:6:50 TS2339',
    'app.js:8:50 TS2339',
    'app.js:10:45 TS2339',
    'app.js:12:46 TS2339',
  ]);
  assert.equal(counts.TYPE_PARAMETER_USES, 10);
  assert.equal(counts.USES, 12);
  assert.equal(counts.CALLS, 4);
  await assertCachedCalls(
    files,
    ['boundInner', 'boundOuter', 'boundAlias', 'boundNested'].map(
      (name) => 'Function:app.js:' + name + ' -> Method:entry.js:Entry.save#0',
    ),
  );
});

test('resolves default parameters in JavaScript before body shadows and after explicit JSDoc', async (t) => {
  const files = {
    'lib.js': `export class Entry {save(){return 1}}
export class Other {save(){return 2}}
export function make(){return new Entry()}
/** @returns {Entry} */
export function known(){return new Entry()}`,
    'app.js': `import {Entry,Other,make,known} from './lib.js'
export function plain(item=new Entry()){return item.save()}
export function bodyClass(item=new Entry()){class Entry{save(){return 3}};return item.save()}
export function inferred(item=(make())){return item.save()}
export function bodyFunction(item=make()){function make(){return new Other()};return item.save()}
export function documented(item=known()){return item.save()}
export const arrow = (item=new Entry())=>item.save()
export class Use { method(item=new Entry()){return item.save()} }
/** @param {Other} item */
export function explicit(item=/** @type {Entry} */ (new Entry())){return item.save()}
/** @param {any} item */
export function opaque(item=new Entry()){return item.save()}
export function inline(/** @type {Other} */ item=new Entry()){return item.save()}
export function cast(item=(/** @type {Other} */ (new Entry()))){return item.save()}
export function normal(){const item=make();return item.save()}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 26);
  await assertCachedCalls(files, [
    ...['plain', 'bodyClass', 'arrow', 'explicit', 'opaque', 'inline', 'cast'].map(
      (name) => 'Function:app.js:' + name + ' -> Class:lib.js:Entry',
    ),
    ...['plain', 'bodyClass', 'arrow', 'inferred', 'bodyFunction', 'documented', 'normal'].map(
      (name) => 'Function:app.js:' + name + ' -> Method:lib.js:Entry.save#0',
    ),
    ...['inferred', 'bodyFunction', 'normal'].map(
      (name) => 'Function:app.js:' + name + ' -> Function:lib.js:make',
    ),
    'Function:app.js:bodyFunction.make@4:42 -> Class:lib.js:Other',
    'Function:app.js:documented -> Function:lib.js:known',
    ...['explicit', 'inline', 'cast'].map(
      (name) => 'Function:app.js:' + name + ' -> Method:lib.js:Other.save#0',
    ),
    'Method:app.js:Use.method#1 -> Class:lib.js:Entry',
    'Method:app.js:Use.method#1 -> Method:lib.js:Entry.save#0',
    'Function:lib.js:make -> Class:lib.js:Entry',
    'Function:lib.js:known -> Class:lib.js:Entry',
  ]);
});

// The compiler's structural parameter type can admit two different method
// bodies. Preserve calls evidenced by a default only when no exact caller
// supplies a competing value at that position.
test('checks supplied arguments at default parameters in JavaScript across imports and aliases', async () => {
  const files = {
    'lib.js': `export class Entry {save(){return 1}}
export class Other {save(){return 2}}
export function supplied(item=new Entry()){return item.save()}
export function same(item=new Entry()){return item.save()}
export function inferred(item=new Entry()){return item.save()}
export function shadow(item=new Entry()){return item.save()}
export function multi(first=new Entry(),second=new Other()){return first.save()+second.save()}
export class Box {use(item=new Entry()){return item.save()}}
export class Decoy {use(item=new Entry()){return item.save()}}`,
    'app.js': `import {Box,Entry,Other,supplied as select,same,inferred,shadow,multi} from './lib.js'
export function test(){const copy=inferred;return select()+select(new Other())+same(new Entry())+copy(new Other())+multi(new Other())+new Box().use(new Other())}
export function nested(){class Entry{save(){return 3}};return shadow(new Entry())}`,
  };
  await assertCachedCalls(
    files,
    [
      ...['supplied', 'same', 'inferred', 'shadow', 'multi'].map(
        (name) => 'Function:lib.js:' + name + ' -> Class:lib.js:Entry',
      ),
      ...['Box', 'Decoy'].map((name) => 'Method:lib.js:' + name + '.use#1 -> Class:lib.js:Entry'),
      'Function:lib.js:multi -> Class:lib.js:Other',
      'Function:lib.js:same -> Method:lib.js:Entry.save#0',
      'Function:lib.js:multi -> Method:lib.js:Other.save#0',
      'Method:lib.js:Decoy.use#1 -> Method:lib.js:Entry.save#0',
      ...['supplied', 'same', 'inferred', 'multi'].map(
        (name) => 'Function:app.js:test -> Function:lib.js:' + name,
      ),
      ...['Box', 'Entry', 'Other'].map((name) => 'Function:app.js:test -> Class:lib.js:' + name),
      'Function:app.js:test -> Method:lib.js:Box.use#1',
      'Function:app.js:nested -> Function:lib.js:shadow',
      'Function:app.js:nested -> Class:app.js:Entry',
    ],
    ({ graph }) => {
      const edge = Array.from(graph.iterRelationshipsByType('CALLS')).find(
        (e) => e.targetId === 'Method:lib.js:Other.save#0',
      );
      assert.ok(edge);
      assert.deepEqual(relationshipSite('CALLS', edge, 'lib.js'), {
        file: 'lib.js',
        start: '7:80',
        end: '7:93',
      });
    },
  );
});

test('invalidates default parameters in JavaScript after writes and across closures', async () => {
  const files = {
    'app.js': `class Entry {save(){return 1}}
class Other {save(){return 2}}
/** @param {any} [value] @returns {any} */
function unknown(value){return null}
export function direct(item=new Entry()){item=unknown();return item.save()}
export function prior(item=new Entry()){const first=item.save();item=unknown(item);return first}
export function assigned(item=new Entry()){item=new Other();return item.save()}
export function deferred(item=new Entry()){const later=()=>item.save(); item=unknown(); return later()}
export function nested(item=new Entry()){function setter(){item=unknown()} return item.save()}
export function conditional(item=new Entry()){if(yes())item=unknown();return item.save()}
function yes(){return true}
/** @type {(item?: Other)=>number} */
export const context=(item=new Entry())=>item.save()
function replace(){return 3}
export function member(item=new Entry()){item.save=replace;return item.save()}`,
  };
  const writes = ['direct', 'prior', 'deferred', 'conditional'];
  await assertCachedCalls(
    files,
    [
      ...[...writes, 'assigned', 'nested', 'context', 'member'].map(
        (name) => 'Function:app.js:' + name + ' -> Class:app.js:Entry',
      ),
      ...[...writes, 'nested.setter@8:41'].map(
        (name) => 'Function:app.js:' + name + ' -> Function:app.js:unknown',
      ),
      'Function:app.js:prior -> Method:app.js:Entry.save#0',
      'Function:app.js:assigned -> Class:app.js:Other',
      'Function:app.js:assigned -> Method:app.js:Other.save#0',
      'Function:app.js:deferred -> Function:app.js:deferred.later@7:43',
      'Function:app.js:conditional -> Function:app.js:yes',
      'Function:app.js:member -> Function:app.js:replace',
    ],
    ({ graph }) => {
      const edge = Array.from(graph.iterRelationshipsByType('CALLS')).find(
        (e) => e.targetId === 'Method:app.js:Entry.save#0',
      );
      assert.ok(edge);
      assert.deepEqual(relationshipSite('CALLS', edge, 'app.js'), {
        file: 'app.js',
        start: '6:52',
        end: '6:63',
      });
    },
  );
});

test('resolves the common method of a direct JSDoc union result at its declaration', async (t) => {
  const files = {
    'lib.js': `class Base { shared(){return 1} }
class A extends Base {static shared(){return 2} save(){return 3}}
class B extends Base {save(){return 4}}
/** @param {boolean} flag @returns {A | B} */
export function either(flag){return flag?new A():new B()}
/** @param {boolean} flag @returns {A | B} */
export function copied(flag){class A{shared(){return 0}};return either(flag)}`,
    'app.js': `import {either as choose,copied} from './lib.js'
class A{shared(){return 5}}
class B extends A{}
export function direct(){return choose(true).shared()}
export function assigned(){const x=choose(false);return x.shared()}
export function nested(){return choose(!!choose(true)).shared()}
export function copiedResult(){return copied(true).shared()}`,
  };
  const counts = await compareDocumentation(t, files);
  // The compiler checks both nested choose ranges. The graph aggregates
  // free calls with identical source and target declarations.
  assert.equal(counts.CALLS, 12);
  const controls = {
    ...files,
    'other.js': `import {either} from './lib.js'
export function divergent(){return either(true).save()}
export function shadow(either){return either(true).shared()}
export function deeper(){return either(true)().shared()}
export function bare(){return either.shared()}
class C {shared(){return 42}}
/** @returns {C} */
function single(){return new C()}
export function bareSingle(){return single.shared()}
export function invoked(){return single().shared()}`,
  };
  await assertCachedCalls(controls, [
    'Function:lib.js:either -> Class:lib.js:A',
    'Function:lib.js:either -> Class:lib.js:B',
    ...['direct', 'assigned', 'nested'].flatMap((name) => [
      'Function:app.js:' + name + ' -> Function:lib.js:either',
      'Function:app.js:' + name + ' -> Method:lib.js:Base.shared#0',
    ]),
    'Function:app.js:copiedResult -> Function:lib.js:copied',
    'Function:app.js:copiedResult -> Method:lib.js:Base.shared#0',
    'Function:lib.js:copied -> Function:lib.js:either',
    'Function:other.js:divergent -> Function:lib.js:either',
    'Function:other.js:deeper -> Function:lib.js:either',
    'Function:other.js:single -> Class:other.js:C',
    'Function:other.js:invoked -> Function:other.js:single',
    'Function:other.js:invoked -> Method:other.js:C.shared#0',
  ]);
});

test('a direct JSDoc union does not substitute a template namesake or overload implementation', async () => {
  const files = {
    'lib.js': `class Base {run(){return 1}}
class A extends Base{}
class B extends Base{}
class T extends Base{}
class C extends Base{run(){return 2}}
/** @template T @param {T} x @returns {T|B} */
function generic(x){return Math.random()>0.5?x:new B()}
/** @overload @param {string} x @returns {C|B} */
/** @overload @param {number} x @returns {A} */
/** @param {string|number} x @returns {B|A} */
function overloaded(x){return typeof x==='string'?new C():new A()}
export function direct(){return generic(new C()).run()+overloaded('s').run()}
export function assigned(){const x=generic(new C());const y=overloaded('s');return x.run()+y.run()}`,
  };
  await assertCachedCalls(
    files,
    [
      'Function:lib.js:generic -> Class:lib.js:B',
      'Function:lib.js:overloaded -> Class:lib.js:A',
      'Function:lib.js:overloaded -> Class:lib.js:C',
      ...['direct', 'assigned'].flatMap((name) => [
        'Function:lib.js:' + name + ' -> Class:lib.js:C',
        'Function:lib.js:' + name + ' -> Function:lib.js:generic',
        'Function:lib.js:' + name + ' -> Function:lib.js:overloaded',
      ]),
    ],
    ({ graph }) => {
      const derived = Array.from(graph.iterRelationshipsByType('EXTENDS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]);
      assert.deepEqual(
        derived.sort(),
        ['A', 'B', 'C', 'T'].map((name) => ['Class:lib.js:' + name, 'Class:lib.js:Base']),
      );
    },
  );
});

test('keeps nested JSDoc records separate from siblings and unrelated aliases', async (t) => {
  const files = {
    'model.js': `export class Admin { grant() { return true } }
export class Other { grant() { return false } }`,
    'app.js': `import {Admin, Other} from './model.js'
/** @typedef {{admin:Other,nested:{admin:Admin}}} Nested */
/** @param {Nested} obj */
export function inner(obj) { class Admin {grant(){}} return obj.nested.admin.grant() }
/** @param {Nested} obj */
export function outer(obj) { return obj.admin.grant() }
/** @typedef {{admin:Other}} Decoy */
/** @typedef {{nested:Decoy}} Indirect */
/** @param {Indirect} obj */
export function named(obj){return obj.nested.admin.grant()}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 3);
  await assertCachedCalls(
    files,
    [
      'Function:app.js:inner -> Method:model.js:Admin.grant#0',
      'Function:app.js:outer -> Method:model.js:Other.grant#0',
      'Function:app.js:named -> Method:model.js:Other.grant#0',
    ],
    ({ graph }) => {
      const access = [...graph.iterRelationshipsByType('ACCESSES')].filter(
        (e) => e.sourceId === 'Function:app.js:inner',
      );
      assert.deepEqual(access.map((e) => e.targetId).sort(), [
        'Property:app.js:Nested.nested',
        'Property:app.js:Nested.nested.admin',
      ]);
    },
  );
});

test('binds nested JSDoc records in property tags and dotted paths', async (t) => {
  const files = {
    'app.js': `class A{grant(){return 1}}
class B{grant(){return 2}}
class T{grant(){return 3}}
/** @template T @typedef {Object} Tagged
 * @property {{
 *   branch: {admin: T}
 * }} nested
 * @property {A} admin
 */
/** @param {Tagged<B>} obj */
export function tagged(obj) { return obj.nested.branch.admin.grant()+obj.admin.grant() }
/** @typedef {object} Dotted
 * @property {Object} nested
 * @property {object} nested.branch
 * @property {B} nested.branch.admin
 * @property {A} nested.admin
 */
/** @param {Dotted} obj */
export function dotted(obj) {return obj.nested.branch.admin.grant()+obj.nested.admin.grant()}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 4);
  await assertCachedCalls(
    files,
    ['tagged', 'dotted'].flatMap((fn) =>
      ['A', 'B'].map((cls) => 'Function:app.js:' + fn + ' -> Method:app.js:' + cls + '.grant#0'),
    ),
    ({ graph }) => {
      const reads = Array.from(graph.iterRelationshipsByType('ACCESSES'), (e) => e.id);
      assert.deepEqual(
        reads.sort(),
        [
          'tagged->Property:app.js:Tagged.nested:read:11:37:11:47',
          'tagged->Property:app.js:Tagged.nested.branch:read:11:37:11:54',
          'tagged->Property:app.js:Tagged.nested.branch.admin:read:11:37:11:60',
          'tagged->Property:app.js:Tagged.admin:read:11:69:11:78',
          'dotted->Property:app.js:Dotted.nested:read:19:36:19:46',
          'dotted->Property:app.js:Dotted.nested.branch:read:19:36:19:53',
          'dotted->Property:app.js:Dotted.nested.branch.admin:read:19:36:19:59',
          'dotted->Property:app.js:Dotted.nested:read:19:68:19:78',
          'dotted->Property:app.js:Dotted.nested.admin:read:19:68:19:84',
        ]
          .map((read) => 'rel:ACCESSES:Function:app.js:' + read)
          .sort(),
      );
    },
  );
});

test('rejects duplicate fields and paths under scalar parents in nested JSDoc records', async () => {
  const files = {
    'app.js': `class A { grant(){} }
class B { grant(){} }
/** @typedef {{nested:{admin:A,admin:B}}} Duplicate */
/** @param {Duplicate} obj */
export function conflict(obj){return obj.nested.admin.grant()}
/** @typedef {object} Scalar
 * @property {A} nested
 * @property {B} nested.admin
 */
/** @param {Scalar} obj */
export function scalar(obj){return obj.nested.admin.grant()}`,
  };
  await assertCachedCalls(files, [], ({ graph }) => {
    assert.deepEqual(Array.from(graph.iterRelationshipsByType('HAS_PROPERTY')), []);
  });
});

test('attributes JSDoc alias targets and property types to their own declarations', async (t) => {
  const files = {
    'model.js': `export class User { save() { return true; } }
export class Admin { grant() { return true; } }`,
    'gaps.js': `import { User, Admin } from './model.js';

/** @typedef {User} UserAlias */
/** @param {UserAlias} u */
export function viaAlias(u) { class User { save() {} } return u.save(); }

/**
 * @typedef {Object} Ctx
 * @property {Admin} admin
 */
/** @param {Ctx} ctx */
export function viaTypedef(ctx) { class Admin { grant() {} } return ctx.admin.grant(); }

/** @param {User} u */
export function control(u) { return u.save(); }`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 3);
  assert.equal(counts.USES, 5);
  await assertCachedCalls(
    files,
    [
      'Function:gaps.js:control -> Method:model.js:User.save#0',
      'Function:gaps.js:viaAlias -> Method:model.js:User.save#0',
      'Function:gaps.js:viaTypedef -> Method:model.js:Admin.grant#0',
    ],
    ({ graph }) => {
      const uses = Array.from(graph.iterRelationshipsByType('USES'), (edge) => edge.id).sort();
      assert.deepEqual(uses, [
        'rel:USES:Function:gaps.js:control->Class:model.js:User:14:12:14:16',
        'rel:USES:Function:gaps.js:viaAlias->TypeAlias:gaps.js:UserAlias:4:12:4:21',
        'rel:USES:Function:gaps.js:viaTypedef->TypeAlias:gaps.js:Ctx:11:12:11:15',
        'rel:USES:TypeAlias:gaps.js:Ctx->Class:model.js:Admin:9:14:9:19',
        'rel:USES:TypeAlias:gaps.js:UserAlias->Class:model.js:User:3:14:3:18',
      ]);
    },
  );
});

test('written types take precedence over the selected factory result in case.js', async () => {
  const source = `class Static { run() { return 1; } }
class Instance { run() { return 2; } }
export class Factory {
  create() { return new Instance(); }
  static create() { return new Static(); }
}
class Declared { run() { return 4; } }
export function tight() {
  /** @type{Declared} */
  const value = Factory.create();
  return value.run();
}
export function bare() {
  /** @type Declared */
  const value = Factory.create();
  return value.run();
}
export function erased() {
  /** @type {any} */
  const value = Factory.create();
  return value.run();
}
export function inferred() {
  const value = Factory.create();
  return value.run();
}`;
  const shared = 'Method:case.js:Factory.create#0@5:2';
  await assertCachedCalls(
    { 'case.js': source },
    [
      'Method:case.js:Factory.create#0@4:2 -> Class:case.js:Instance',
      shared + ' -> Class:case.js:Static',
      ...['tight', 'bare', 'erased', 'inferred'].map(
        (name) => 'Function:case.js:' + name + ' -> ' + shared,
      ),
      'Function:case.js:tight -> Method:case.js:Declared.run#0',
      'Function:case.js:bare -> Method:case.js:Declared.run#0',
      'Function:case.js:inferred -> Method:case.js:Static.run#0',
    ],
    ({ graph }) => {
      assert.equal(graph.getNode(shared)?.properties.startLine, 4);
      assert.equal(graph.getNode('Method:case.js:Factory.create#0@4:2')?.properties.startLine, 3);
    },
  );
});

test('keeps class and method template references on their lexical owners', async (t) => {
  const files = {
    'model.js': 'export class Entry { save(){} }',
    'app.js': `import {Entry} from './model.js';
class T {save(){}}
class U {save(){}}
/** @template {Entry} T,[U=T] */
export class Holder {
 /** @param {T} value */
 read(value){return value.save();}
 /** @template T @param {T} local */
 copy(local){return local;}
 /** @param {U} second */
 other(second){return second;}
}
export function run(){return new Holder().read(new Entry());}
export function local(){
 /** @template V */
 class Holder {
   /** @param {V} item */
   show(item){return item;}
 }
 return new Holder();
}
export class Bare {}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CLASS_TYPE_PARAMETERS, 2);
  assert.equal(counts.TYPE_PARAMETER_USES, 5);
  assert.equal(counts.CALLS, 5);
  assert.equal(counts.USES, 1);
  await assertCachedCalls(files, [
    'Function:app.js:local -> Class:app.js:Holder@15:1',
    'Function:app.js:run -> Class:app.js:Holder',
    'Function:app.js:run -> Class:model.js:Entry',
    'Function:app.js:run -> Method:app.js:Holder.read#1',
    'Method:app.js:Holder.read#1 -> Method:model.js:Entry.save#0',
  ]);
});

test('preserves template slots and source ranges in nested and multiline defaults', async (t) => {
  const counts = await compareDocumentation(t, {
    'app.js': `/** @template {Record<string, unknown>} [T={left:string, right:number}], [U=Array<T>] */
export class RecordClass {}
/** @template [T=[number,string]], [U={x:T, label:']'}] */
export class Compound {}
/** @template T
 * @template {object} [U=Record<string, T>]
 */
export class Nested {}`,
  });
  assert.equal(counts.CLASS_TYPE_PARAMETERS, 3);
  assert.equal(counts.TYPE_PARAMETER_USES, 3);
});

test('looks up JSDoc constraints and defaults before the function body', async (t) => {
  const files = {
    'model.js': `export class Item { run(){return 1} static run(){return 2} item(){} }
export class Other { run(){return 3} static run(){return 4} other(){} }`,
    'app.js': `import {Item,Other} from './model.js';
/** @template {Other} T @param {T} arg */
export function bound(arg){class Other{} return arg.run()}
/** @template [T=Other] @param {T} arg */
export function defaulted(arg){class Other{} return arg}
/** @template {U} T @template {Other} U @param {T} arg */
export function forward(arg){return arg}
/** @template {Other} T @template [U=T] @param {U} arg */
export function same(arg){return arg}
/** @template {Other} T */
export class Cell{
 /** @template {T} U @param {U} arg */
 use(arg){class T{} return arg}
 /** @template {Item} U @param {U} arg */
 read(arg){class Item{} return arg}
}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 1);
  assert.equal(counts.USES, 6);
  assert.equal(counts.TYPE_PARAMETER_USES, 9);
  assert.equal(counts.CLASS_TYPE_PARAMETERS, 1);
  await assertCachedCalls(files, ['Function:app.js:bound -> Method:model.js:Other.run#0@2:21']);
});

test('separates a JSDoc template bound from a constructor value with the same name', async (t) => {
  const files = {
    'model.js': `export class Item { run(){return 1} static run(){return 2} item(){} }
export class Other { run(){return 3} static run(){return 4} other(){} }`,
    'direct.js': `import { Item, Other } from './model.js';
/** @template {Other} Item @param {Item} Item */
export function read(Item){return Item.run()}
/** @template {Other} Item @param {Item} arg */
export function value(arg){return Item.run()}
/** @template {Other} Item @param {Item} arg */
export function construct(arg){return new Item().run()}
/** @template {Other} Item @param {Item} Item */
export function* iter(Item){yield Item.run()}
/** @template {Other} Item */
export class Store {
 /** @param {Item} Item */
 read(Item){return Item.run()}
}
export class Desk {
 /** @template {Other} Item @param {Item} Item */
 read(Item){return Item.run()}
}
export function unchanged(){return Other.run()}`,
    'aliases.js': `import { Other as Alias } from './model.js';
import * as api from './model.js';
/** @template {Alias} Item @param {Item} Item */
export function viaAlias(Item){return Item.run()}
/** @template {api.Other} Item @param {Item} Item */
export function viaProperty(Item){return Item.run()}
/** @template {Alias} Item @param {Item} arg */
export function noValue(arg){return Item.run()}
/** @template Item @param {Item} Item */
export function unbound(Item){return Item.run()}`,
    'local.js': `export function outer(){
 class Other { run(){return 3} static run(){return 4} }
 /** @template {Other} Item @param {Item} Item */
 function inner(Item){return Item.run()}
 return inner
}`,
  };
  const counts = await compareDocumentation(t, files, [
    'aliases.js:8:36 TS2693',
    'aliases.js:10:42 TS2339',
  ]);
  assert.equal(counts.CALLS, 11);
  assert.equal(counts.TYPE_PARAMETER_USES, 11);
  assert.equal(counts.CLASS_TYPE_PARAMETERS, 1);
  const instance = ' -> Method:model.js:Other.run#0@2:21';
  await assertCachedCalls(files, [
    'Function:direct.js:read' + instance,
    'Function:direct.js:value -> Method:model.js:Item.run#0@1:36',
    'Function:direct.js:construct -> Class:model.js:Item',
    'Function:direct.js:construct -> Method:model.js:Item.run#0@1:20',
    'Function:direct.js:iter' + instance,
    'Method:direct.js:Store.read#1' + instance,
    'Method:direct.js:Desk.read#1' + instance,
    'Function:direct.js:unchanged -> Method:model.js:Other.run#0@2:37',
    'Function:aliases.js:viaAlias' + instance,
    'Function:aliases.js:viaProperty' + instance,
    'Function:local.js:outer.inner@3:1 -> Method:local.js:Other.run#0@2:15',
  ]);
});

test('refuses a same-name class for an opaque template and respects a method bound', async (t) => {
  const files = {
    'app.js': `class A {save(){}}
class B {save(){}}
/** @template {object} A */
export class Named {
 /** @param {A} item */
 invalid(item){item.save();}
 /** @template {B} A @param {A} item */
 nested(item){item.save();}
 /** @param {B} item */
 positive(item){item.save();}
}`,
  };
  const counts = await compareDocumentation(t, files, ['app.js:6:20 TS2339']);
  assert.equal(counts.TYPE_PARAMETER_USES, 2);
  assert.equal(counts.CALLS, 2);
  await assertCachedCalls(files, [
    'Method:app.js:Named.nested#1 -> Method:app.js:B.save#0',
    'Method:app.js:Named.positive#1 -> Method:app.js:B.save#0',
  ]);
});

test('substitutes a method template independently of the receiver class', async (t) => {
  const files = {
    'model.js': `export class Entry { save(){return 1;} }
export class Other { save(){return 2;} }
export class Child extends Other { save(){return 3;} }
/** @template T */
export class Holder {
 /** @param {T} item */
 constructor(item){this.item=item;}
 /** @returns {T} */
 get(){return this.item;}
 /** @template {Other} T @param {T} item @returns {T} */
 pick(item){return item;}
 /** @template T @param {T} item @returns {T} */
 id(item){return item;}
}`,
    'app.js': `import {Child, Entry, Holder, Other} from './model.js';
/** @param {Holder<Entry>} h */
export function outer(h){return h.get().save();}
/** @param {Holder<Entry>} h */
export function inner(h){return h.pick(new Other()).save();}
/** @param {Holder<Entry>} h */
export function saved(h){const x = h.pick(new Child());return x.save();}
/** @param {Holder<Entry>} h */
export function free(h){return h.id(new Other()).save();}
/** @param {Holder<Entry>} h @param {unknown} value */
export function opaque(h,value){return h.id(value).save();}
/** @param {Holder<Entry>} h @param {any} value */
export function uncertain(h,value){return h.pick(value).save();}`,
  };
  const counts = await compareDocumentation(t, files, ['app.js:11:39 TS2571']);
  assert.equal(counts.TYPE_PARAMETER_USES, 6);
  assert.equal(counts.CALLS, 13);
  await assertCachedCalls(files, [
    'Function:app.js:outer -> Method:model.js:Holder.get#0',
    'Function:app.js:outer -> Method:model.js:Entry.save#0',
    'Function:app.js:inner -> Method:model.js:Holder.pick#1',
    'Function:app.js:saved -> Method:model.js:Holder.pick#1',
    'Function:app.js:free -> Method:model.js:Holder.id#1',
    'Function:app.js:opaque -> Method:model.js:Holder.id#1',
    'Function:app.js:uncertain -> Method:model.js:Holder.pick#1',
    'Function:app.js:saved -> Class:model.js:Child',
    'Function:app.js:saved -> Method:model.js:Child.save#0',
    ...['inner', 'free'].flatMap((name) => [
      'Function:app.js:' + name + ' -> Class:model.js:Other',
      'Function:app.js:' + name + ' -> Method:model.js:Other.save#0',
    ]),
  ]);
});

test('keeps inferred static method results on the argument declaration in JS and TS', async (t) => {
  for (const ext of ['js', 'ts']) {
    const model = 'model.' + ext;
    const app = 'app.' + ext;
    const signature =
      ext === 'js'
        ? `/** @template {Entry} T @param {T} item @returns {T} */
 static select(item){return item;}`
        : 'static select<T extends Entry>(item:T):T{return item;}';
    const files = {
      [model]: `export class Entry { save(){return 1;} }
export class Child extends Entry { save(){return 2;} }
export class Holder {
 ${signature}
}
export class Extra extends Holder {}`,
      [app]: `import {Holder, Child, Extra} from './model.js';
export function inner(){return Holder.select(new Child()).save();}
export function saved(){const x = Extra.select(new Child());return x.save();}
export function copied(){const C = Holder;return C.select(new Child()).save();}
export function nested(){const box = {Holder};return box.Holder.select(new Child()).save();}
${ext === 'js' ? '/** @param {any} value */' : ''}
export function opaque(value${ext === 'ts' ? ':any' : ''}){return Holder.select(value).save();}
${ext === 'js' ? '/** @param {any} Holder */' : ''}
export function shadow(Holder${ext === 'ts' ? ':any' : ''}){return Holder.select(new Child()).save();}`,
    };
    const counts = await compareDocumentation(t, files);
    assert.equal(counts.CALLS, 14);
    await assertCachedCalls(files, [
      ...['inner', 'saved', 'copied', 'nested', 'opaque'].map(
        (name) => `Function:${app}:${name} -> Method:${model}:Holder.select#1`,
      ),
      ...['inner', 'saved', 'copied', 'nested', 'shadow'].map(
        (name) => `Function:${app}:${name} -> Class:${model}:Child`,
      ),
      ...['inner', 'saved', 'copied', 'nested'].map(
        (name) => `Function:${app}:${name} -> Method:${model}:Child.save#0`,
      ),
    ]);
  }
});

test('uses qualified JSDoc owners for direct, indexed and parameter calls', async (t) => {
  const files = {
    'model.js': `export class Entry { save(){return 1;} }
/** @template T */
export class Cursor { read(){return 3;} }`,
    'app.js': `import * as models from './model.js';
class Entry { save(){return 0;} }
/** @template X */
class Cursor { read(){return 0;} }
/** @returns {models.Entry} */
function one(){return new models.Entry();}
/** @returns {models.Cursor<models.Entry>} */
function cursor(){return new models.Cursor();}
/** @returns {models.Cursor<models.Entry>[]} */
function group(){return [new models.Cursor()];}
/** @returns {Cursor<number>[]} */
function local(){return [new Cursor()];}
/** @param {models.Cursor<models.Entry>} item */
export function consume(item){return item.read();}
export function plain(){const item = one();return item.save();}
export function direct(){return cursor().read();}
export function indexed(){const batch = group();return batch[0].read();}
export function nearby(){const batch = local();return batch[0].read();}
/** @type {models.Entry} */
const entry = new models.Entry();
export function assigned(){return entry.save();}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.USES, 9);
  assert.equal(counts.CALLS, 15);
  await assertCachedCalls(files, [
    'File:app.js -> Class:model.js:Entry',
    'Function:app.js:assigned -> Method:model.js:Entry.save#0',
    'Function:app.js:consume -> Method:model.js:Cursor.read#0',
    'Function:app.js:cursor -> Class:model.js:Cursor',
    'Function:app.js:direct -> Function:app.js:cursor',
    'Function:app.js:direct -> Method:model.js:Cursor.read#0',
    'Function:app.js:group -> Class:model.js:Cursor',
    'Function:app.js:indexed -> Function:app.js:group',
    'Function:app.js:indexed -> Method:model.js:Cursor.read#0',
    'Function:app.js:local -> Class:app.js:Cursor',
    'Function:app.js:nearby -> Function:app.js:local',
    'Function:app.js:nearby -> Method:app.js:Cursor.read#0',
    'Function:app.js:one -> Class:model.js:Entry',
    'Function:app.js:plain -> Function:app.js:one',
    'Function:app.js:plain -> Method:model.js:Entry.save#0',
  ]);
});

test('resolves namespace imports in method template bounds', async (t) => {
  const files = {
    'model.js': `export class Entry { save(){return 1;} }
export class Other { save(){return 2;} }`,
    'app.js': `import * as lib from './model.js';
class Entry {save(){return 0;}}
class Other {save(){return 0;}}
class Missing {save(){return 0;}}
/** @template {lib.Entry} T */
export class Bucket {
 /** @param {T} item */
 normal(item){return item.save();}
 /** @template {lib.Other} T @param {T} item */
 qualified(item){return item.save();}
 /** @template {lib.Missing} T @param {T} item */
 missing(item){return item.save();}
 /** @template {bad.Other} U @param {U} item */
 wrong(item){return item.save();}
 /** @template U @param {U} item */
 opaque(item){return item.save();}
 /** @template {lib.Other} T @param {T[]} items */
 indexed(items){return items[0].save();}
}`,
  };
  const counts = await compareDocumentation(t, files, [
    'app.js:11:20 TS2694',
    'app.js:13:16 TS2503',
    'app.js:16:26 TS2339',
  ]);
  assert.equal(counts.TYPE_PARAMETER_USES, 6);
  assert.equal(counts.CALLS, 3);
  await assertCachedCalls(files, [
    'Method:app.js:Bucket.normal#1 -> Method:model.js:Entry.save#0',
    'Method:app.js:Bucket.qualified#1 -> Method:model.js:Other.save#0',
    'Method:app.js:Bucket.indexed#1 -> Method:model.js:Other.save#0',
  ]);
});

test('rejects a missing qualifier and a call on the array instead of the element', async (t) => {
  const files = {
    'model.js': `export class Entry { save(){return 1;} }
/** @template T */
export class Cursor { read(){return 3;} }`,
    'app.js': `import * as models from './model.js';
class Entry { save(){} }
class Cursor { read(){} }
/** @returns {unknownModels.Entry} */
function missing(){return new Entry();}
/** @returns {models.Cursor<models.Entry>[]} */
function group(){return [new models.Cursor()];}
export function shadow(){const item = missing();return item.save();}
export function wrong(){const batch = group();return batch.read();}`,
  };
  const counts = await compareDocumentation(t, files, ['app.js:4:14 TS2503', 'app.js:9:59 TS2339']);
  assert.equal(counts.CALLS, 4);
  await assertCachedCalls(files, [
    'Function:app.js:group -> Class:model.js:Cursor',
    'Function:app.js:missing -> Class:app.js:Entry',
    'Function:app.js:shadow -> Function:app.js:missing',
    'Function:app.js:wrong -> Function:app.js:group',
  ]);
});

const overloadedLibrary = `export class First { mark(){return 1} }
export class Second { mark(){return 2} }
/** @overload @param {number} id @returns {First} */
/** @overload @param {string} id @returns {Second} */
/** @param {string|number} id @returns {First|Second} */
export function get(id){return typeof id === 'number' ? new First() : new Second()}`;

test('selects JSDoc overload results without publishing a nested factory outside its scope', async (t) => {
  const files = {
    'lib.js': overloadedLibrary,
    'app.js': `import { get as load } from './lib.js';
class First { mark(){return 3} }
class Second { mark(){return 4} }
export function numberCall() { return load(1).mark() }
export function stringCall() { return load('x').mark() }
export function saved() { const item=load('y'); return item.mark() }
export function other() { const item=load(2); return item.mark() }
class Local {mark(){return 8}}
export function inside() {
  /** @param {number} x @returns {Local} */
  function load(x){return new Local()}
  return load(3).mark()
}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 13);
  assert.equal(counts.USES, 5);
  await assertCachedCalls(files, [
    'Function:app.js:inside -> Function:app.js:inside.load@10:2',
    'Function:app.js:inside -> Method:app.js:Local.mark#0',
    'Function:app.js:inside.load@10:2 -> Class:app.js:Local',
    'Function:app.js:numberCall -> Function:lib.js:get',
    'Function:app.js:numberCall -> Method:lib.js:First.mark#0',
    'Function:app.js:other -> Function:lib.js:get',
    'Function:app.js:other -> Method:lib.js:First.mark#0',
    'Function:app.js:saved -> Function:lib.js:get',
    'Function:app.js:saved -> Method:lib.js:Second.mark#0',
    'Function:app.js:stringCall -> Function:lib.js:get',
    'Function:app.js:stringCall -> Method:lib.js:Second.mark#0',
    'Function:lib.js:get -> Class:lib.js:First',
    'Function:lib.js:get -> Class:lib.js:Second',
  ]);
});

test('keeps JSDoc overloads on the exported function through namespace and copied aliases', async (t) => {
  const files = {
    'lib.js': overloadedLibrary,
    'app.ts': `import * as api from './lib.js';
import { get as load } from './lib.js';
class Second { mark(){return 3} }
export function copy(){const see=load;return [see(2).mark(),see('s').mark()]}
export function typed(id: number, s: string){return [load(id).mark(),load(s).mark()]}
export function direct(){return api.get(2).mark()}
export function saved(){const x=api.get('a');return x.mark()}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 14);
  assert.equal(counts.USES, 4);
});

test('keeps a documented method result separate from a same-name import', async (t) => {
  const counts = await compareDocumentation(t, {
    'lib.js': `export class Real {save(){return 1}}
/** @returns {Real} */
export function make(){return new Real()}`,
    'app.js': `import {make} from './lib.js';
class Other {save(){return 2}}
export class Local {
  /** @returns {Other} */
  make(){return new Other()}
}
export function instance(){const c=new Local();const v=c.make();return c.make().save()+v.save()}
export function root(){const v=make();return make().save()+v.save()}`,
  });
  assert.equal(counts.CALLS, 11);
  assert.equal(counts.USES, 2);
});

test('isolates the JSDoc return of a plain local factory from a same-name import', async (t) => {
  const files = {
    'lib.js': `export class Real{show(){return 1}}
/** @returns {Real} */
export function make(){return new Real()}`,
    'app.js': `import {make} from './lib.js';
class Inner {show(){return 2}}
export function root(){const item=make();return item.show()+make().show()}
export function local(){
  /** @returns {Inner} */
  function make(){return new Inner()}
  const item=make();
  return item.show()+make().show()
}`,
  };
  const counts = await compareDocumentation(t, files);
  assert.equal(counts.CALLS, 10);
  assert.equal(counts.USES, 2);
});

for (const file of ['app.js', 'app.ts']) {
  test('keeps ordinary documented results at definite writes and copies in ' + file, async (t) => {
    const files = {
      'lib.js': `export class First {mark(){return 1}}
export class Second {mark(){return 2}}
/** @returns {First} */
export function first(){return new First()}
/** @returns {Second} */
export function second(){return new Second()}
export function single(){let value;value=first();return value.mark()}`,
      [file]: `import {first as make,second as replace} from './lib.js';
class First {mark(){return 3}}
class Second {mark(){return 4}}
export function direct(){let value;value=make();const n=value.mark();value=replace();return n+value.mark()}
export function copies(){const start=make;let value;value=start();const before=value;value=replace();const after=value;return before.mark()+after.mark()}`,
    };
    const counts = await compareDocumentation(t, files);
    assert.equal(counts.CALLS, 12);
    const caller = 'Function:' + file + ':';
    const withUnknowns = {
      ...files,
      [file]:
        files[file] +
        `
export function changed(){let value;value=make();value=JSON.parse('{}');return value.mark()}
export function either(flag=false){let value;value=make();if(flag)value=replace();return value.mark()}`,
    };
    await assertCachedCalls(withUnknowns, [
      'Function:lib.js:first -> Class:lib.js:First',
      'Function:lib.js:second -> Class:lib.js:Second',
      'Function:lib.js:single -> Function:lib.js:first',
      'Function:lib.js:single -> Method:lib.js:First.mark#0',
      caller + 'changed -> Function:lib.js:first',
      caller + 'either -> Function:lib.js:first',
      caller + 'either -> Function:lib.js:second',
      ...['direct', 'copies'].flatMap((name) => [
        caller + name + ' -> Function:lib.js:first',
        caller + name + ' -> Function:lib.js:second',
        caller + name + ' -> Method:lib.js:First.mark#0',
        caller + name + ' -> Method:lib.js:Second.mark#0',
      ]),
    ]);
  });

  test('copies the overload selected at each definite write in ' + file, async (t) => {
    const files = {
      // First is callable. Calling it returns an unknown value, unlike copying it.
      'lib.js': overloadedLibrary.replace('class First {', 'class First extends Function {'),
      [file]: `import {get as load} from './lib.js';
class First {mark(){return 3}}
class Second {mark(){return 4}}
export function copies(){let x;x=load(1);const a=x;x=load('s');const b=x;return a.mark()+b.mark()}
export function saved(){let x;x=load('s');const a=x;const b=a;x=JSON.parse('{}');return b.mark()}
export function reassigned(){const x=load('s');let y;y=x;const n=y.mark();y=load(1);return n+y.mark()}
export function shadow(){let x;x=load('s');const a=x;{let x;x=load(1);const b=x;return a.mark()+b.mark()}}
export function prior(){let x;x=load(1);let y=x;const z=y;const n=y.mark();y=JSON.parse('{}');return n+z.mark()}`,
    };
    const counts = await compareDocumentation(t, files);
    assert.equal(counts.CALLS, 19);
    const caller = 'Function:' + file + ':';
    const first = ' -> Method:lib.js:First.mark#0';
    const second = ' -> Method:lib.js:Second.mark#0';
    await assertCachedCalls(
      {
        ...files,
        [file]:
          files[file] +
          `
export function changed(){let x;x=load(1);let y=x;y=JSON.parse('{}');return y.mark()}
export function later(){let x;x=load(1);x=JSON.parse('{}');const y=x;return y.mark()}
export function invoked(){let x;x=load(1);const y=x();return y.mark()}
export function conditional(flag=false){let x;x=load(1);if(flag)x=load('s');const y=x;return y.mark()}`,
      },
      [
        'Function:lib.js:get -> Class:lib.js:First',
        'Function:lib.js:get -> Class:lib.js:Second',
        ...[
          'copies',
          'saved',
          'reassigned',
          'shadow',
          'prior',
          'changed',
          'later',
          'invoked',
          'conditional',
        ].map((name) => caller + name + ' -> Function:lib.js:get'),
        caller + 'copies' + first,
        caller + 'copies' + second,
        caller + 'saved' + second,
        caller + 'reassigned' + second,
        caller + 'reassigned' + first,
        caller + 'shadow' + first,
        caller + 'shadow' + second,
        caller + 'prior' + first,
        caller + 'prior' + first,
      ],
    );
  });

  test('uses the published namespace factory at each definite write in ' + file, async (t) => {
    const files = {
      'lib.js':
        overloadedLibrary +
        `
/** @returns {First} */
export function first(){return new First()}
/** @returns {Second} */
export function second(){return new Second()}`,
      'barrel.js': "export {first as create} from './lib.js';",
      [file]: `import * as api from './lib.js';
import * as barrel from './barrel.js';
class First {mark(){return 3}}
class Second {mark(){return 4}}
export function first(){return new Second()}
export function direct(){let x;x=api.first();const n=x.mark();x=api.second();return n+x.mark()}
export function renamed(){let x;x=barrel.create();const a=x;x=api.second();return a.mark()+x.mark()}
export function overloaded(){let x;x=api.get(1);const a=x;x=api.get('s');return a.mark()+x.mark()}
export function held(flag=false){let x;x=api.first();const a=x;if(flag)x=api.second();return a.mark()}`,
    };
    const counts = await compareDocumentation(t, files);
    assert.equal(counts.CALLS, 20);
    const caller = 'Function:' + file + ':';
    await assertCachedCalls(
      {
        ...files,
        'lib.js':
          files['lib.js'] +
          `
/** @returns {First} */
function hidden(){return new First()}`,
        [file]:
          files[file] +
          `
export function changed(){let x;x=api.first();x=JSON.parse('{}');return x.mark()}
export function conditional(flag=false){let x;x=api.first();if(flag)x=api.second();return x.mark()}
export function unpublished(){let x;x=api.hidden();return x.mark()}
export function shadow(api=JSON.parse('{}')){let x;x=api.first();return x.mark()}`,
      },
      [
        'Function:lib.js:get -> Class:lib.js:First',
        'Function:lib.js:get -> Class:lib.js:Second',
        'Function:lib.js:first -> Class:lib.js:First',
        'Function:lib.js:second -> Class:lib.js:Second',
        'Function:lib.js:hidden -> Class:lib.js:First',
        caller + 'first -> Class:' + file + ':Second',
        ...['direct', 'renamed', 'held', 'conditional'].flatMap((name) => [
          caller + name + ' -> Function:lib.js:first',
          caller + name + ' -> Function:lib.js:second',
        ]),
        caller + 'changed -> Function:lib.js:first',
        // Both qualified invocations carry their own source span.
        caller + 'overloaded -> Function:lib.js:get',
        caller + 'overloaded -> Function:lib.js:get',
        ...['direct', 'renamed', 'overloaded'].flatMap((name) => [
          caller + name + ' -> Method:lib.js:First.mark#0',
          caller + name + ' -> Method:lib.js:Second.mark#0',
        ]),
        caller + 'held -> Method:lib.js:First.mark#0',
      ],
    );
  });

  test('keeps a factory template separate from a module class in ' + file, async (t) => {
    const files = {
      'lib.js': `export class T {mark(){return 1}}
/** @template T @param {T} input @returns {T} */
export function same(input){return input}
/** @template U @param {U} input @returns {T} */
export function fixed(input){return new T()}`,
      [file]: `import * as api from './lib.js';
import {same} from './lib.js';
export function concrete(){let x;x=api.fixed(0);return x.mark()}
export function unknown(){let x;x=api.same(JSON.parse('{}'));return x.mark()}
export function direct(){let x;x=same(JSON.parse('{}'));return x.mark()}`,
    };
    const counts = await compareDocumentation(t, files);
    assert.equal(counts.CALLS, 5);
    const caller = 'Function:' + file + ':';
    await assertCachedCalls(files, [
      'Function:lib.js:fixed -> Class:lib.js:T',
      caller + 'concrete -> Function:lib.js:fixed',
      caller + 'concrete -> Method:lib.js:T.mark#0',
      caller + 'unknown -> Function:lib.js:same',
      caller + 'direct -> Function:lib.js:same',
    ]);
  });

  test('bounds saved copies at immediately invoked writes in ' + file, async (t) => {
    const files = {
      'lib.js': overloadedLibrary,
      [file]: `import * as api from './lib.js';
import {get, First} from './lib.js';
export function changed(){let x;x=api.get(1);let y;y=x;const a=y;(()=>{y=JSON.parse('{}')})();return a.mark()+y.mark()}
export function ordinary(){let x;x=get(1);let y;y=x;const a=y;(function(){y=JSON.parse('{}')})();return a.mark()+y.mark()}
export function created(){let y;y=new First();const a=y;(()=>y=JSON.parse('{}'))();return a.mark()+y.mark()}
export function shadow(){let x;x=get('s');let y;y=x;(()=>{let y=JSON.parse('{}')})();return y.mark()}`,
    };
    const counts = await compareDocumentation(t, files);
    assert.equal(counts.CALLS, 14);
    const caller = 'Function:' + file + ':';
    await assertCachedCalls(files, [
      'Function:lib.js:get -> Class:lib.js:First',
      'Function:lib.js:get -> Class:lib.js:Second',
      caller + 'changed -> Function:lib.js:get',
      caller + 'ordinary -> Function:lib.js:get',
      caller + 'created -> Class:lib.js:First',
      caller + 'shadow -> Function:lib.js:get',
      caller + 'changed -> ' + caller + 'changed.fn@2:66',
      caller + 'ordinary -> ' + caller + 'ordinary.fn@3:63',
      caller + 'created -> ' + caller + 'created.fn@4:57',
      caller + 'shadow -> ' + caller + 'shadow.fn@5:53',
      caller + 'changed -> Method:lib.js:First.mark#0',
      caller + 'ordinary -> Method:lib.js:First.mark#0',
      caller + 'created -> Method:lib.js:First.mark#0',
      caller + 'shadow -> Method:lib.js:Second.mark#0',
    ]);
  });

  test('keeps exact string and nested namespace result owners in ' + file, async (t) => {
    const files = {
      'lib.js':
        overloadedLibrary +
        `
/** @returns {Second} */
export function plain(){return new Second()}`,
      'typed.ts': `import {First} from './lib.js';
export function make():First{return new First()}`,
      'barrel.js': `export * as methods from './lib.js';
class First {mark(){return 3}}
/** @returns {First} */
export function get(){return new First()}
export * as typed from './typed.js';`,
      [file]: `import * as api from './lib.js';
import * as box from './barrel.js';
export function quoted(){let x;x=api['plain']();return x.mark()}
export function nested(){let x;x=box.methods.plain();return x.mark()}
export function selected(){let x;x=api['get']('a');const y=x;x=api['get'](1);return y.mark()+x.mark()}
export function chained(){let x;x=box.methods.get(1);const y=x;x=box.methods.get('a');return y.mark()+x.mark()}
export function typed(){let x;x=box.typed.make();const y=x;return y.mark()}`,
    };
    const counts = await compareDocumentation(t, files);
    assert.equal(counts.CALLS, 19);
    const caller = 'Function:' + file + ':';
    const methods = [
      ['quoted', 'Second', '3:55', '3:63'],
      ['nested', 'Second', '4:60', '4:68'],
      ['selected', 'Second', '5:84', '5:92'],
      ['selected', 'First', '5:93', '5:101'],
      ['chained', 'First', '6:93', '6:101'],
      ['chained', 'Second', '6:102', '6:110'],
      ['typed', 'First', '7:66', '7:74'],
    ];
    const mark = (owner: string) => 'Method:lib.js:' + owner + '.mark#0';
    await assertCachedCalls(
      {
        ...files,
        [file]:
          files[file] +
          `
export function missing(){let x;x=box.methods.missing();return x.mark()}
export function unknown(key=JSON.parse('{}')){let x;x=api[key]();return x.mark()}
export function shadow(box=JSON.parse('{}')){let x;x=box.methods.plain();return x.mark()}
export function dotted(){let x;x=box['methods.plain']();return x.mark()}`,
      },
      [
        'Function:lib.js:get -> Class:lib.js:First',
        'Function:lib.js:get -> Class:lib.js:Second',
        'Function:lib.js:plain -> Class:lib.js:Second',
        'Function:barrel.js:get -> Class:barrel.js:First',
        'Function:typed.ts:make -> Class:lib.js:First',
        caller + 'typed -> Function:typed.ts:make',
        caller + 'quoted -> Function:lib.js:plain',
        caller + 'nested -> Function:lib.js:plain',
        ...['selected', 'chained'].flatMap((name) => [
          caller + name + ' -> Function:lib.js:get',
          caller + name + ' -> Function:lib.js:get',
        ]),
        ...methods.map(([name, owner]) => caller + name + ' -> ' + mark(owner)),
      ],
      ({ graph }) => {
        const calls = Array.from(graph.iterRelationshipsByType('CALLS'));
        for (const [name, owner, start, end] of methods) {
          const edge = calls.find(
            (e) => e.sourceId === caller + name && e.targetId === mark(owner),
          );
          assert.ok(edge);
          assert.deepEqual(relationshipSite('CALLS', edge, file), { file, start, end });
        }
      },
    );
  });

  test('copies only the selected typed namespace overload result in ' + file, async (t) => {
    const files = {
      'lib.ts': `export class First {a=1;mark(){return 1}}
export class Second {b=2;mark(){return 2}}
export function get(id:number):First;
export function get(id:string):Second;
export function get(id:number|string){return typeof id==='number'?new First():new Second()}`,
      'barrel.ts': "export * as tools from './lib.js';",
      [file]: `import * as api from './lib.js';
import * as box from './barrel.js';
class First {mark(){return 3}}
class Second {mark(){return 4}}
export function quoted(){let x;x=api['get'](1);let y;y=x;const a=y;x=api['get']('s');y=x;return a.mark()+y.mark()}
export function nested(){let x;x=box.tools.get('s');const b=x;x=box.tools.get(1);return b.mark()+x.mark()}`,
    };
    const counts = await compareDocumentation(t, files);
    assert.equal(counts.CALLS, 10);
    const caller = 'Function:' + file + ':';
    await assertCachedCalls(
      {
        ...files,
        [file]:
          files[file] +
          `
export function replaced(){let x;x=api.get(1);let y;y=x;y=JSON.parse('{}');return y.mark()}`,
      },
      [
        'Function:lib.ts:get -> Class:lib.ts:First',
        'Function:lib.ts:get -> Class:lib.ts:Second',
        caller + 'replaced -> Function:lib.ts:get',
        ...['quoted', 'nested'].flatMap((name) => [
          caller + name + ' -> Function:lib.ts:get',
          caller + name + ' -> Function:lib.ts:get',
          caller + name + ' -> Method:lib.ts:First.mark#0',
          caller + name + ' -> Method:lib.ts:Second.mark#0',
        ]),
      ],
    );
  });

  test('retains saved overloads at their own binding positions in ' + file, async (t) => {
    const files = {
      'lib.js': overloadedLibrary,
      [file]: `import {get} from './lib.js';
import * as api from './lib.js';
class Local {mark(){return 3}}
export function direct(){let item=get(1);return item.mark()}
export function chain(){const x=api.get('x');const y=x;const z=y;return z.mark()}
export function earlier(){let item=get(1);const n=item.mark();item=new Local();return n}
export function saved(){let item=get('x');const copy=item;item=new Local();return copy.mark()}
export function shadow(){const x=get('x');const y=x;{const x=get(1);return y.mark()+x.mark()}}
export function sequence(){let x;x=get(1);const n=x.mark();x=get('x');return n+x.mark()}
export function conditional(flag=false){let x=get(1);const y=x;if(flag)x=new Local();return y.mark()}
export function opaque(){let x=get(1);const y=x.mark();x=JSON.parse('{}');return y}`,
    };
    const counts = await compareDocumentation(t, files);
    assert.equal(counts.CALLS, 25);
    const caller = 'Function:' + file + ':';
    const first = ' -> Method:lib.js:First.mark#0';
    const second = ' -> Method:lib.js:Second.mark#0';
    await assertCachedCalls(files, [
      'Function:lib.js:get -> Class:lib.js:First',
      'Function:lib.js:get -> Class:lib.js:Second',
      ...['direct', 'chain', 'earlier', 'saved', 'shadow', 'sequence', 'conditional', 'opaque'].map(
        (name) => caller + name + ' -> Function:lib.js:get',
      ),
      caller + 'direct' + first,
      caller + 'chain' + second,
      caller + 'earlier' + first,
      caller + 'saved' + second,
      caller + 'shadow' + first,
      caller + 'shadow' + second,
      caller + 'sequence' + first,
      caller + 'sequence' + second,
      caller + 'conditional' + first,
      caller + 'conditional -> Class:' + file + ':Local',
      caller + 'opaque' + first,
      caller + 'earlier -> Class:' + file + ':Local',
      caller + 'saved -> Class:' + file + ':Local',
    ]);
  });
  test('keeps definite receiver writes separate from earlier copies in ' + file, async () => {
    const files = {
      'lib.js': overloadedLibrary,
      [file]: `import {get} from './lib.js';
class Local {mark(){return 3}}
class Other {mark(){return 4}}
export function saved(){let x=get('x');const old=x;x=new Local();const fresh=x;return old.mark()+fresh.mark()}
export function changed(){let x;x=new Local();x.mark();x=new Other();return x.mark()}
export function unknown(flag=false){let x=get(1);if(flag)x=new Local();const y=x;return y.mark()}
export function either(flag=false){let x;if(flag)x=new Local();else x=new Other();return x.mark()}
export function replaced(){let x=get(1);x=JSON.parse('{}');const y=x;return y.mark()}`,
    };
    const caller = 'Function:' + file + ':';
    const local = ' -> Class:' + file + ':Local';
    const other = ' -> Class:' + file + ':Other';
    // A structural result type can survive reassignment in the checker.
    // Dispatch after an unconditional construction follows the new value.
    await assertCachedCalls(
      files,
      [
        'Function:lib.js:get -> Class:lib.js:First',
        'Function:lib.js:get -> Class:lib.js:Second',
        caller + 'saved -> Function:lib.js:get',
        caller + 'saved -> Method:lib.js:Second.mark#0',
        caller + 'saved' + local,
        caller + 'saved -> Method:' + file + ':Local.mark#0',
        caller + 'changed' + local,
        caller + 'changed' + other,
        caller + 'changed -> Method:' + file + ':Local.mark#0',
        caller + 'changed -> Method:' + file + ':Other.mark#0',
        caller + 'replaced -> Function:lib.js:get',
        caller + 'unknown -> Function:lib.js:get',
        caller + 'unknown' + local,
        caller + 'either' + local,
        caller + 'either' + other,
      ],
      ({ graph }) => {
        const calls = Array.from(graph.iterRelationshipsByType('CALLS'));
        function assertPosition(owner: string, target: string, start: string, end: string) {
          const edge = calls.find(
            (e) => e.sourceId === caller + owner && e.targetId === 'Method:' + target + '.mark#0',
          );
          assert.ok(edge);
          assert.deepEqual(relationshipSite('CALLS', edge, file), { file, start, end });
        }
        assertPosition('saved', 'lib.js:Second', '4:86', '4:96');
        assertPosition('saved', file + ':Local', '4:97', '4:109');
        assertPosition('changed', file + ':Local', '5:46', '5:54');
        assertPosition('changed', file + ':Other', '5:76', '5:84');
      },
    );
  });
}
