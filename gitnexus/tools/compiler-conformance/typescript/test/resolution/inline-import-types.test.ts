import assert from 'node:assert/strict';
import { assertTypeScriptRejections } from './invalid-syntax.js';
import { test } from 'node:test';
import { compilerReport } from '../../compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { typescriptProvider } from '../../../../../dist/core/ingestion/languages/typescript.js';

for (const ext of ['ts', 'tsx']) {
  test('recovers grouped import types in constructor assertions in app.' + ext, async () => {
    const app = 'app.' + ext;
    const source = `import { Driver } from './lib.js';
class Device { read() { return 5; } }
export function simple() { const x = new Driver() as (import('./lib.js').Device); return x.read(); }
export function stacked() { const x = new Driver() as ((import('./lib.js').Device)); return x.read(); }
export function comments() { const x = new Driver() as /*type*/ (/*ok*/ import('./lib.js').Device); return x.read(); }
export function nullable() { const x = new Driver() as (import('./lib.js').Device | undefined); return x?.read(); }
export function mixed() { const x = new Driver() as (import('./lib.js').Device & {}); return x.read(); }
export function qualified() { const x = new Driver() as (import('./lib.js').devices.Device); return x.read(); }
export function generic() { const x = new Driver() as unknown as (import('./lib.js').Box<Device>); return x.read(); }
export function checked() { const x = new Driver() satisfies (import('./lib.js').Device); return x.read(); }`;
    const parser = await createParserForLanguage(typescriptProvider.id, app);
    const parse = (text: string) => {
      const raw = parser.parse(text);
      return typescriptProvider.recoverParseTree?.(raw, text) ?? raw;
    };
    const tree = parse(source);
    assert.equal(tree.rootNode.hasError, false);
    const groups = typescriptProvider.emitScopeCaptures?.(source, app, tree) ?? [];
    assert.deepEqual(
      groups
        .filter((g) => g['@import.type-only'])
        .map((g) => g['@import.statement'].range.startLine),
      [3, 4, 5, 6, 7, 8, 9, 10],
    );
    assertTypeScriptRejections(parser, app, [
      ['const x = new C() as (import(path).D);', 1141, true],
      ["const x = new C() as (import('m').D());", 1005, true],
      ["const x = new C() as (import('m').D().X);", 1005, true],
      ["const x = new C() as (import('m').D?.X);", 1005, true],
      ["const x = new C() as (import('m').D || Other);", 1005, false],
      ["const x = new C() as (import('m').D && Other);", 1005, false],
      ["const x = new C() as (import('m').D).read();", 1005, false],
    ]);
    const methods = [
      ['simple', 'Device', '2:22'],
      ['stacked', 'Device', '2:22'],
      ['comments', 'Device', '2:22'],
      ['nullable', 'Device', '2:22'],
      ['mixed', 'Device', '2:22'],
      ['qualified', 'devices.Device', '4:49'],
      ['generic', 'Box', '3:79'],
      ['checked', 'Driver', '1:22'],
    ];
    await assertCachedCalls(
      {
        'lib.ts': `export class Driver { read() { return 1; } }
export class Device { read() { return 2; } }
export class Box<T> { constructor(private x: T) {} get(): T { return this.x; } read() { return 3; } }
export namespace devices { export class Device { read() { return 4; } } }`,
        [app]: source,
      },
      methods.flatMap(([caller, owner]) => [
        `Function:${app}:${caller} -> Class:lib.ts:Driver`,
        `Function:${app}:${caller} -> Method:lib.ts:${owner}.read#0`,
      ]),
      ({ repoPath, usedWorkerPool }) => {
        if (usedWorkerPool) return;
        assert.deepEqual(
          compilerReport(repoPath).CALLS.sites.map(({ target }) => target),
          methods.flatMap(([, , at]) => ['lib.ts#1:7', 'lib.ts#' + at]),
        );
      },
    );
  });
}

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

test('typeof import follows the exported variable type through aliases and literal keys', async () => {
  await assertCachedCalls(
    {
      'model.ts': `export class Item { static read() {} read() {} }
export declare const item: Item;
export const born = new Item();`,
      'barrel.ts': `export { item as selected } from './model.js';
export type Stored = typeof import('./model.js').item;`,
      'app.tsx': `import type { Stored } from './barrel.js';
class Item { read() {} }
declare const item: Item, missing: Item;
type Alias = typeof import('./barrel.js').selected;
type Indexed = typeof import('./model.js')['item'];
export function direct(x: typeof import('./model.js').item) { x.read() }
export function renamed(x: typeof import('./barrel.js').selected) { x.read() }
export function alias(x: Alias) { x.read() }
export function indexed(x: Indexed) { x.read() }
export function literal(x: typeof import('./model.js')['item']) { x.read() }
export function local(x: Item) { x.read() }
export function factory(x: typeof import('./model.js').Item) { x.read() }
export function born(x: typeof import('./model.js').born) { x.read() }
export function cross(x: Stored) { x.read() }
export function missingName(x: typeof import('./model.js').missing) { x.read() }
export function missingModule(x: typeof import('./absent.js').item) { x.read() }`,
    },
    [
      'File:model.ts -> Class:model.ts:Item',
      ...['direct', 'renamed', 'alias', 'indexed', 'literal', 'born', 'cross'].map(
        (name) => `Function:app.tsx:${name} -> Method:model.ts:Item.read#0@1:37`,
      ),
      'Function:app.tsx:local -> Method:app.tsx:Item.read#0',
      'Function:app.tsx:factory -> Method:model.ts:Item.read#0@1:20',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { CALLS } = compilerReport(repoPath, ['app.tsx:15:59 TS2694', 'app.tsx:16:47 TS2307']);
      assert.deepEqual(
        CALLS.sites
          .filter(({ file }) => file === 'app.tsx')
          .map(({ start, target }) => [start, target]),
        [
          ['6:62', 'model.ts#1:37'],
          ['7:68', 'model.ts#1:37'],
          ['8:34', 'model.ts#1:37'],
          ['9:38', 'model.ts#1:37'],
          ['10:66', 'model.ts#1:37'],
          ['11:33', 'app.tsx#2:13'],
          ['12:63', 'model.ts#1:20'],
          ['13:60', 'model.ts#1:37'],
          ['14:35', 'model.ts#1:37'],
        ],
      );
    },
  );
});

test('keeps ambient and literal import queries separate from constructor aliases', async () => {
  await assertCachedCalls(
    {
      'model.ts': `export class Item { static read() { return 0; } read() { return 2; } }
export declare const item: Item;`,
      'app.ts': `import {Item} from './model.js';
declare const query: typeof import('./model.js').item;
declare const dotted: typeof import('./model.js')['item'];
export function external() { return query.read(); }
export function bracket() { return dotted.read(); }
export function named() { const x: typeof import('./model.js').item = { read() { return 1 } }; return x.read() }
export function indexed() { const x: typeof import('./model.js')['item'] = { read() { return 1 } }; return x.read() }
export function typed() { const x: Item = { read() { return 1 } }; return x.read() }
export function local() { const x = { read() { return 1 } }; return x.read() }
export function assigned() { const x: typeof import('./model.js').item = new Item(); return x.read() }
export function factory() { const x: typeof import('./model.js').Item = Item; return x.read() }
export function instance() { const x: typeof import('./model.js').Item = Item; return new x().read() }`,
    },
    [
      ...['external', 'bracket', 'named', 'indexed', 'typed', 'assigned', 'instance'].map(
        (name) => `Function:app.ts:${name} -> Method:model.ts:Item.read#0@1:48`,
      ),
      'Function:app.ts:local -> Method:app.ts:local.read@8:38#0',
      'Function:app.ts:factory -> Method:model.ts:Item.read#0@1:20',
      'Function:app.ts:assigned -> Class:model.ts:Item',
      'Function:app.ts:instance -> Class:model.ts:Item',
    ],
    ({ graph, repoPath, usedWorkerPool }) => {
      assert.ok(graph.getNode('Method:app.ts:named.read@5:72#0'));
      assert.ok(graph.getNode('Method:app.ts:indexed.read@6:77#0'));
      if (!usedWorkerPool) return;
      const { CALLS } = compilerReport(repoPath);
      assert.deepEqual(
        CALLS.sites.map(({ start, target }) => [start, target]),
        [
          ['4:36', 'model.ts#1:48'],
          ['5:35', 'model.ts#1:48'],
          ['6:102', 'model.ts#1:48'],
          ['7:107', 'model.ts#1:48'],
          ['8:74', 'model.ts#1:48'],
          ['9:68', 'app.ts#9:38'],
          ['10:73', 'model.ts#1:7'],
          ['10:92', 'model.ts#1:48'],
          ['11:85', 'model.ts#1:20'],
          ['12:86', 'model.ts#1:48'],
          ['12:86', 'model.ts#1:7'],
        ],
      );
    },
  );
});

test('module type queries select exports relative to their declaration and guard each use', async () => {
  await assertCachedCalls(
    {
      'producer/model.ts': `export class Item { read() {} } export declare const item: Item;`,
      'producer/barrel.ts': `export { item as selected } from './model.js';
export type API = typeof import('./model.js');`,
      'client/model.ts': `export class Item { read() {} } export declare const item: Item;`,
      'client/app.ts': `import type { API } from '../producer/barrel.js';
type Local = typeof import('./model.js');
export function across(x: API) { return x.item.read() }
export function renamed(x: typeof import('../producer/barrel.js')) { return x.selected.read() }
export function key(x: API) { const k = 'item'; return x[k].read() }
export function saved(x: API) { const v = x.item; return v.read() }
export function shadow(x: API) {
  function inner(x: Local) { return x.item.read() }
  return x.item.read();
}
export function replaced(x: API, local: Local) { x = local; return x.item.read() }
export function optional(x?: Local) { return x?.item.read() }
export function early(x?: Local) { if (!x) return; return x.item.read() }
export function branch(x?: Local) { if (x) { return x['item'].read() } }`,
    },
    [
      ...['across', 'renamed', 'key', 'saved', 'shadow', 'replaced'].map(
        (name) => `Function:client/app.ts:${name} -> Method:producer/model.ts:Item.read#0`,
      ),
      ...['shadow.inner@7:2', 'optional', 'early', 'branch'].map(
        (name) => `Function:client/app.ts:${name} -> Method:client/model.ts:Item.read#0`,
      ),
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { CALLS } = compilerReport(repoPath);
      const producer = 'producer/model.ts#1:20';
      const local = 'client/model.ts#1:20';
      assert.deepEqual(
        CALLS.sites.map(({ start, target }) => [start, target]),
        [
          ['3:40', producer],
          ['4:76', producer],
          ['5:55', producer],
          ['6:57', producer],
          ['8:36', local],
          ['9:9', producer],
          ['11:67', producer],
          ['12:45', local],
          ['13:58', local],
          ['14:52', local],
        ],
      );
    },
  );
});

test('module type queries reject missing exports, ambiguous owners and unchecked reads', async () => {
  await assertCachedCalls(
    {
      'model.ts': `export class Item { read() {} } export declare const item: Item;`,
      'other.ts': `export class Item { read() {} } export declare const item: Item;`,
      'barrel.ts': `export { item as renamed } from './model.js';
export type { item as hidden } from './model.js';`,
      'app.ts': `type Lib = typeof import('./model.js');
export function missing(x: typeof import('./barrel.js')) { return x.item.read() }
export function union(x: Lib | typeof import('./other.js')) { return x.item.read() }
export function shadow(x: Lib) { function inner(x: any) { return x.item.read() } }
export function bare(x?: Lib) { return x.item.read() }
export function key(x?: Lib) { return x['item'].read() }
export function grouped(x?: Lib) { return (x?.item).read() }
export function cleared(x?: Lib) { if (!x) return; x = undefined; return x.item.read() }
export function nullable(x: Lib | undefined) { return x.item.read() }
export function hidden(x: typeof import('./barrel.js')) { return x.hidden.read() }
export function hiddenKey(x: typeof import('./barrel.js')) { return x['hidden'].read() }`,
    },
    [],
    ({ graph, repoPath, usedWorkerPool }) => {
      assert.ok(graph.getNode('Method:model.ts:Item.read#0'));
      assert.ok(graph.getNode('Method:other.ts:Item.read#0'));
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:10:67 TS2339',
          'app.ts:11:68 TS7053',
          'app.ts:2:68 TS2339',
          'app.ts:5:39 TS18048',
          'app.ts:6:38 TS18048',
          'app.ts:7:42 TS2532',
          'app.ts:8:73 TS18048',
          'app.ts:9:54 TS18048',
        ]);
    },
  );
});

test('module type queries check each nullish arm of an explicit union at the call', async () => {
  await assertCachedCalls(
    {
      'model.ts': `export class Item { read() {} } export declare const item: Item;`,
      'app.ts': `type API = typeof import('./model.js');
export function optional(x: API | undefined) { return x?.item.read() }
export function asserted(x: API | undefined) { return x!.item.read() }
export function indexed(x: API | undefined) { return x?.['item'].read() }
export function early(x: API | undefined) { if (!x) return; return x.item.read() }
export function branch(x: API | null) { if (x) { return x.item.read() } }
export function present(x: API | null) { if (x !== null) return x.item.read() }
export function defined(x: undefined | API) { if (x !== undefined) return x['item'].read() }
export function mixed(x: null | API | undefined) { if (x != null) return x.item.read() }
export function and(x: API | undefined) { return x && x.item.read() }
export function assertedKey(x: API | undefined) { return x!['item'].read() }
export function opt(x: typeof import('./model.js') | undefined) { return x?.item.read() }
export function conditional(x: null | typeof import('./model.js')) { if (x) { return x.item.read() } }
export function key(x: typeof import('./model.js') | null | undefined) { if (x) return x['item'].read() }`,
      'invalid.ts': `type API = typeof import('./model.js');
export function absent(x: API | undefined) { return x.item.read() }
export function onlyNull(x: API | undefined) { if(x !== null) return x.item.read() }
export function onlyUndefined(x: API | null) { if(x !== undefined) return x.item.read() }
export function mixed(x: API | null | undefined) { if(x !== null) return x['item'].read() }
export function grouped(x: API | null) { return (x?.item).read() }
export function late(x: API | undefined) { return x.item?.read() }
export function alias(x: API | null) { if (x) { x = null; return x.item.read() } }
export function shadow(x: API | undefined, undefined: API) { if (x !== undefined) return x.item.read() }
export function cleared(x: API | undefined) { if(!x) return; x=undefined; return x.item.read() }
export function partial(x: typeof import('./model.js') | null | undefined) { if (x !== null) return x['item'].read() }
export function opaque(x: typeof import('./model.js') | unknown) { if (x) return x.item.read() }
export function inlineAbsent(x: typeof import('./model.js') | undefined) { return x.item.read() }`,
    },
    [
      'optional',
      'asserted',
      'indexed',
      'early',
      'branch',
      'present',
      'defined',
      'mixed',
      'and',
      'assertedKey',
      'opt',
      'conditional',
      'key',
    ].map((name) => `Function:app.ts:${name} -> Method:model.ts:Item.read#0`),
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { CALLS } = compilerReport(repoPath, [
        'invalid.ts:10:81 TS18048',
        'invalid.ts:11:100 TS18048',
        'invalid.ts:12:83 TS2339',
        'invalid.ts:13:82 TS18048',
        'invalid.ts:2:52 TS18048',
        'invalid.ts:3:69 TS18048',
        'invalid.ts:4:74 TS18047',
        'invalid.ts:5:73 TS18048',
        'invalid.ts:6:48 TS2532',
        'invalid.ts:7:50 TS18048',
        'invalid.ts:8:65 TS18047',
        'invalid.ts:9:89 TS18048',
      ]);
      assert.deepEqual(
        CALLS.sites
          .filter(({ file }) => file === 'app.ts')
          .map(({ start, target }) => [start, target]),
        [
          '2:54',
          '3:54',
          '4:53',
          '5:67',
          '6:56',
          '7:64',
          '8:74',
          '9:73',
          '10:54',
          '11:57',
          '12:73',
          '13:85',
          '14:87',
        ].map((start) => [start, 'model.ts#1:20']),
      );
    },
  );
});

test('module type queries distinguish quoted export names from namespace paths', async () => {
  await assertCachedCalls(
    {
      'producer/model.ts': `export class Item { read() {} } export declare const item: Item;`,
      'client/model.ts': `export class Item { read() {} } export declare const item: Item;
export declare const shadow: Item;`,
      'producer/barrel.ts': `export { item as 'group.item', item as 'dashed-name', item as '結果' } from './model.js';
export { item as 'Group.item', item } from '../client/model.js';
export * as group from '../client/model.js';
export type { item as 'types.item' } from './model.js';`,
      'client/barrel.ts': `export {item as 'group.item'} from './model.js';`,
      'client/app.ts': `import type { API } from '../producer/api.js';
type Local = typeof import('./barrel.js');
export function dotted(x: API) { return x['group.item'].read() }
export function peer(x: Local) { return x['group.item'].read() }
export function optional(x?: API) { return x?.['group.item'].read() }
export function escaped(x: API) { return x['group\\x2eitem'].read() }
export function capital(x: API) { return x['Group.item'].read() }
export function dash(x: API) { return x[\`dashed-name\`].read() }
export function text(x: API) { return x['結果'].read() }
export function simple(x: API) { return x.item.read() }`,
      'client/invalid.ts': `import type { API } from '../producer/api.js';
export function hidden(x: API) { return x['types.item'].read() }
export function missing(x: API) { return x['group.shadow'].read() }
export function dynamic(x: API, k: string) { return x[k].read() }
export function optional(x?: API) { return x['group.item'].read() }
export function opaque(x: any) { return x['group.item'].read() }
export function ambiguous(x: API, k: 'group.item' | 'Group.item') { return x[k].read() }`,
      'producer/api.ts': `export type API = typeof import('./barrel.js');`,
    },
    [
      ...['dotted', 'optional', 'escaped', 'dash', 'text'].map(
        (name) => `Function:client/app.ts:${name} -> Method:producer/model.ts:Item.read#0`,
      ),
      ...['peer', 'capital', 'simple'].map(
        (name) => `Function:client/app.ts:${name} -> Method:client/model.ts:Item.read#0`,
      ),
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { CALLS } = compilerReport(repoPath, [
        'client/invalid.ts:2:40 TS7053',
        'client/invalid.ts:3:41 TS7053',
        'client/invalid.ts:4:52 TS7053',
        'client/invalid.ts:5:43 TS18048',
      ]);
      const producer = 'producer/model.ts#1:20';
      const client = 'client/model.ts#1:20';
      assert.deepEqual(
        CALLS.sites
          .filter(({ file }) => file === 'client/app.ts')
          .map(({ start, target }) => [start, target]),
        [
          ['3:40', producer],
          ['4:40', client],
          ['5:43', producer],
          ['6:41', producer],
          ['7:41', client],
          ['8:38', producer],
          ['9:38', producer],
          ['10:40', client],
        ],
      );
    },
  );
});

test('module type queries preserve saved quoted keys and check the selected binding', async () => {
  await assertCachedCalls(
    {
      'producer/model.ts': `export class Item { read() {} } export declare const item: Item;`,
      'client/model.ts': `export class Item { read() {return 1;} } export declare const peer: Item;`,
      'producer/barrel.ts': `export { item as 'group.item', item as 'dashed-name', item as '', item as '1.2', item as '-1', item as 'optional:p:a|b' } from './model.js';
export { peer as 'Group.item' } from '../client/model.js';
export type { item as 'types.item' } from './model.js';`,
      'client/app.ts': `import type { API } from '../producer/api.js';
export function local(x: API) { const name = 'group\\x2eitem'; return x[name].read() }
export function annotated(x: API) { const key: 'group.item' = 'group.item'; return x[key].read() }
export function copied(x: API) { const key = 'Group.item'; const copy = key; return x[copy].read() }
export function asserted(x: API) { const key = 'group.item' as const; return x[key].read() }
export function parameter(x: API, k: 'Group.item') { return x[k].read() }
export function commented(x: API) { return x[/*key*/'group.item'].read() }
export function grouped(x: API) { return (x['group.item']).read() }
export function spaced(x: API) { return x [ 'group.item' ].read() }
export function template(x?: API) { return x?.[\`dashed-name\`].read() }
export function inline(x: API, key: 'group.item') { return x[key].read() }
export function assigned(x: API) { let k: 'group.item' | 'Group.item' = 'group.item'; k = 'Group.item'; return x[k].read() }
export function initialized(x: API) { let k: 'group.item' | 'Group.item' = 'group.item'; return x[k].read() }
export function checked(x: API, k: 'group.item' | 'Group.item') { if (k === 'Group.item') return x[k].read() }
export function excluded(x: API, k: 'group.item' | 'Group.item') { if (k === 'Group.item') return; return x[k].read() }
export function refined(x: API, k: string) { if (k === 'Group.item') return x[k].read() }
export function aliased(x: API, k: 'group.item' | 'Group.item') { if (k === 'Group.item') { const key = k; return x[key].read() } }
export function inOrder(x: API) { let k: 'group.item' | 'Group.item' = 'group.item'; return (k = 'Group.item', x[k].read()) }
export function assertedKey(x: API) { const k = 'group.item' as 'group.item'; return x[k].read() }
export function stale(x: API, k: 'group.item' | 'Group.item') { if (k === 'group.item') { k = 'Group.item'; return x[k].read() } }
export function decimal(x: API) { return x[1.2].read() }
export function quoted(x?: API) { return x?.['1.2'].read() }
export function signed(x: API) { const key = '-1'; return x[key].read() }
export function negative(x: API) { return x[-1].read() }
export function empty(x: API) { return x[''].read() }
export function delimiter(x: API) { return x['optional:p:a|b'].read() }`,
      'producer/api.ts': `export type API = typeof import('./barrel.js');`,
      'client/invalid.ts': `import type { API } from '../producer/api.js';
export function widened(x: API) { let k='group.item'; return x[k].read() }
export function hidden(x: API) { const k='group.x'; return x[k].read() }
export function erased(x: API) { const k='types.item'; return x[k].read() }
export function dynamic(x: API, key: string) { return x[\`\${key}\`].read() }
export function unsafe(x?: API) { return x[\`dashed-name\`].read() }
export function lower(x: API, k: string) { const name='group.item'; {const name=k; return x[name].read()} }
export function choice(x: API, k: 'group.item'|'Group.item') { return x[k].read() }
export function hiddenParam(x: API, k: 'types.item') {return x[k].read();}
export function delayed(x: API) {let k='group.item'; return () => x[k].read()}
export function uncertain(x: API, flag: boolean) { let k: 'group.item' | 'Group.item' = 'group.item'; if (flag) k = 'Group.item'; return x[k].read() }
export function copied(x: API, k: string) { const saved = k; if (k === 'Group.item') return x[saved].read() }
export function numeric(x: API) { let key = 1.2; return x[key].read() }
export function captured(x: API, k: 'group.item' | 'Group.item', fn: (cb: () => void) => void) { if (k === 'group.item') { fn(() => { k = 'Group.item'; }); return x[k].read() } }`,
    },
    [
      ...[
        'local',
        'annotated',
        'asserted',
        'commented',
        'grouped',
        'spaced',
        'template',
        'inline',
        'initialized',
        'excluded',
        'assertedKey',
        'decimal',
        'quoted',
        'signed',
        'negative',
        'empty',
        'delimiter',
      ].map((name) => `Function:client/app.ts:${name} -> Method:producer/model.ts:Item.read#0`),
      ...[
        'copied',
        'parameter',
        'assigned',
        'checked',
        'refined',
        'aliased',
        'inOrder',
        'stale',
      ].map((name) => `Function:client/app.ts:${name} -> Method:client/model.ts:Item.read#0`),
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { CALLS } = compilerReport(repoPath, [
        'client/invalid.ts:2:61 TS7053',
        'client/invalid.ts:3:59 TS7053',
        'client/invalid.ts:4:62 TS7053',
        'client/invalid.ts:5:54 TS7053',
        'client/invalid.ts:6:41 TS18048',
        'client/invalid.ts:7:90 TS7053',
        'client/invalid.ts:9:61 TS7053',
        'client/invalid.ts:10:66 TS7053',
        'client/invalid.ts:12:92 TS7053',
        'client/invalid.ts:13:56 TS7053',
      ]);
      const producer = 'producer/model.ts#1:20';
      const client = 'client/model.ts#1:20';
      assert.deepEqual(
        CALLS.sites
          .filter(({ file }) => file === 'client/app.ts')
          .map(({ start, target }) => [start, target]),
        [
          ['2:69', producer],
          ['3:83', producer],
          ['4:84', client],
          ['5:77', producer],
          ['6:60', client],
          ['7:43', producer],
          ['8:41', producer],
          ['9:40', producer],
          ['10:43', producer],
          ['11:59', producer],
          ['12:111', client],
          ['13:96', producer],
          ['14:97', client],
          ['15:106', producer],
          ['16:76', client],
          ['17:114', client],
          ['18:111', client],
          ['19:85', producer],
          ['20:115', client],
          ['21:41', producer],
          ['22:41', producer],
          ['23:58', producer],
          ['24:42', producer],
          ['25:39', producer],
          ['26:43', producer],
        ],
      );
    },
  );
});

test('module type queries track immutable keys across module and parameter boundaries', async () => {
  await assertCachedCalls(
    {
      'models.ts': `class Item { read() {} }
class Peer { read() { return 1; } }
declare const item: Item, peer: Peer;
export { item as 'group.item', peer as 'Group.item' };`,
      'app.ts': `type API = typeof import('./models.js');
const k = 'group.item';
const peer = 'Group.item' as const;
const exact: 'Group.item' = 'Group.item';
const copied = k;
const structured = \`group.item\`;
export function use(x: API){return x[k].read()}
export function assertion(x: API){return x[peer].read()}
export function typed(x: API){return x[exact].read()}
export function copy(x: API){const next = k; return x[next].read()}
export function chained(x: API){const next = k; const chosen = next; return x[chosen].read()}
export function copyModule(x: API){return x[copied].read()}
export function template(x: API){return x[structured].read()}
export function closure(x: API){return (() => x[k].read())()}
export function defaulted(x: API, name = 'Group.item' as const){return x[name].read()}
export function localDefault(x: API, name = 'Group.item' as const){const selected = name; return x[selected].read()}
export function typedDefault(x: API, name: 'Group.item' = 'Group.item'){return x[name].read()}
export function shadow(x: API){const k='Group.item'; return x[k].read()}
export function later(x: API){return x[after].read()}
const after='Group.item';
export function optional(x?: API) {return x?.[k].read()}
export function checked(x?: API) {if(!x)return; return x[k].read()}
export function inside(x?: API) {if(x)return x[k].read()}
export function same(x: API, key = 'Group.item' as const) {key='Group.item';return x[key].read()}
export function guardedCopy(x?: API) {const copy=k; if(!x)return; return x[copy].read()}
export function unrelated(x: API) {const another='Group.item'; return x[k].read()}`,
      'invalid.ts': `type API = typeof import('./models.js');
const k = 'group.item';
let changed: 'group.item'|'Group.item' = 'group.item';
const wide: string = 'group.item';
export function widened(x: API){return x[wide].read()}
export function ordinary(x: API,name = 'group.item') {return x[name].read()}
export function shadowed(x: API, k: string) {return x[k].read()}
export function blocked(x: API, k: 'group.item' | 'Group.item') {return x[k].read()}
export function mutated(x: API, flag: boolean) {let key: 'group.item'|'Group.item' = k; if(flag) key='Group.item'; return x[key].read()}
export function changedAlias(x: API) {let key=k; key='Group.item'; return x[key].read()}
export function copied(x: API, k: string) {const saved=k; return x[saved].read()}
export function inner(x: API) {return (k:string)=>x[k].read()}
export function before(x: API) {return x[k].read(); const k='Group.item';}
export function hoisted(x: API) {return x[k].read(); var k='Group.item';}
export const context:(x: API,k?:'group.item'|'Group.item')=>void=(x,k='Group.item' as const) => x[k].read();
export function deferred(x: API) { return () => x[changed].read() }
export function flip(){changed='Group.item'}
const mixed: 'group.item' | 'Group.item' = 'Group.item';
export function unsupported(x: API) {return x[mixed].read()}
export function escaped(x: API, k: 'group.item'|'Group.item') {const copy=k; return x[copy].read()}
export function temporal(x: API) {return x[key].read(); const key='Group.item'}
export function mutatedDefault(x: API, k='Group.item' as const){ k='group.item'; return x[k].read() }
export function empty(x: API, k: string = 'Group.item') {return x[k].read()}
export function falseArm(x:API){if(!k)return x[k].read()}
export function falseAfter(x:API){if(k)return;return x[k].read()}
export function option(x?:API){return x[k].read()}
export function alternative(x?:API){if(x)return x[k].read();else var k='Group.item'}
export function unknown(x:API,k:string){const copy=k; if(x)return x[copy].read()}`,
    },
    [
      ...[
        'use',
        'copy',
        'chained',
        'copyModule',
        'template',
        'closure.fn@13:40',
        'optional',
        'checked',
        'inside',
        'guardedCopy',
        'unrelated',
      ].map((name) => `Function:app.ts:${name} -> Method:models.ts:Item.read#0`),
      ...[
        'assertion',
        'typed',
        'defaulted',
        'localDefault',
        'typedDefault',
        'shadow',
        'later',
        'same',
      ].map((name) => `Function:app.ts:${name} -> Method:models.ts:Peer.read#0`),
      'Function:app.ts:closure -> Function:app.ts:closure.fn@13:40',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { CALLS } = compilerReport(repoPath, [
        'invalid.ts:5:39 TS7053',
        'invalid.ts:6:61 TS7053',
        'invalid.ts:7:52 TS7053',
        'invalid.ts:10:74 TS7053',
        'invalid.ts:11:65 TS7053',
        'invalid.ts:12:50 TS7053',
        'invalid.ts:13:41 TS2448',
        'invalid.ts:13:41 TS2454',
        'invalid.ts:14:40 TS7053',
        'invalid.ts:14:42 TS2454',
        'invalid.ts:21:43 TS2448',
        'invalid.ts:21:43 TS2454',
        'invalid.ts:22:65 TS2322',
        'invalid.ts:23:64 TS7053',
        'invalid.ts:24:50 TS2339',
        'invalid.ts:25:58 TS2339',
        'invalid.ts:26:38 TS18048',
        'invalid.ts:27:48 TS7053',
        'invalid.ts:27:50 TS2454',
        'invalid.ts:28:66 TS7053',
      ]);
      const item = 'models.ts#1:13';
      const peer = 'models.ts#2:13';
      assert.deepEqual(
        CALLS.sites
          .filter(({ file }) => file === 'app.ts')
          .map(({ start, target }) => [start, target]),
        [
          ['7:35', item],
          ['8:41', peer],
          ['9:37', peer],
          ['10:52', item],
          ['11:76', item],
          ['12:42', item],
          ['13:40', item],
          ['14:39', 'app.ts#14:40'],
          ['14:46', item],
          ['15:71', peer],
          ['16:97', peer],
          ['17:79', peer],
          ['18:60', peer],
          ['19:37', peer],
          ['21:42', item],
          ['22:55', item],
          ['23:45', item],
          ['24:83', peer],
          ['25:73', item],
          ['26:70', item],
        ],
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
