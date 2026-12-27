import assert from 'node:assert/strict';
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
    for (const bad of [
      'as (import(path).D)',
      "as (import('m').D())",
      "as (import('m').D().X)",
      "as (import('m').D?.X)",
      "as (import('m').D || Other)",
      "as (import('m').D && Other)",
      "as (import('m').D).read()",
    ])
      assert.equal(parse('const x = new C() ' + bad + ';').rootNode.hasError, true, bad);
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
