import assert from 'node:assert/strict';
import { test } from 'node:test';
import { typescriptProvider } from '../../../../../dist/core/ingestion/languages/typescript.js';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { compilerReport } from '../../compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';

test('uses the first inline resolution-mode and preserves ordinary type-only imports', async () => {
  const source = `class Item { read() {} }
export function empty(x: import('./model.js', { with: {} }).Item) { x.read() }
export function custom(x: import('./model.js', { with: { bad: 'require' } }).Item) { x.read() }
export function explicit(x: import('./model.js', { with: { extra: 'ok', 'resolution-mode': 'import' } }).Item) { x.read() }
export function first(x: import('./model.js', { with: { 'resolution-mode': 'require', 'resolution-mode': 'import' } }).Item) { x.read() }`;
  await assertCachedCalls(
    { 'model.ts': 'export class Item { read() {} }', 'app.ts': source },
    ['empty', 'custom', 'explicit', 'first'].map(
      (name) => `Function:app.ts:${name} -> Method:model.ts:Item.read#0`,
    ),
    ({ graph, repoPath, usedWorkerPool }) => {
      assert.deepEqual(
        Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
          edge.sourceId,
          edge.targetId,
          edge.reason,
        ]),
        [['File:app.ts', 'File:model.ts', 'typescript-scope: import (type-only)']],
      );
      if (!usedWorkerPool) return;
      const { CALLS, USES } = compilerReport(repoPath);
      assert.deepEqual(
        CALLS.sites.map(({ start, target }) => [start, target]),
        ['2:68', '3:85', '4:113', '5:127'].map((start) => [start, 'model.ts#1:20']),
      );
      assert.deepEqual(
        USES.sites.map(({ start, target }) => [start, target]),
        ['2:25', '3:26', '4:28', '5:25'].map((start) => [start, 'model.ts#1:7']),
      );
    },
  );
  const file = 'options.ts';
  const options =
    source +
    `
type Invalid = import('./model.js', { with: { 'resolution-mode': 'bad' } }).Item;
type Dynamic = import('./model.js', { with: { extra: mode } }).Item;
type Numeric = import('./model.js', { with: { extra: 1 } }).Item;
type Extra = import('./model.js', { with: {}, bad: 3 }).Item;
type Repeated = import('./model.js', { with: {}, with: {} }).Item;
type Quoted = import('./model.js', { 'with': {} }).Item;
type Trailing = import('./model.js', { with: {} },).Item;`;
  const parser = await createParserForLanguage(typescriptProvider.id, file);
  const groups = typescriptProvider.emitScopeCaptures?.(options, file, parser.parse(options)) ?? [];
  typescriptProvider.collectCaptureSideChannel?.(file);
  assert.deepEqual(
    groups
      .filter((g) => g['@import.statement'])
      .map((g) => [
        g['@import.statement'].range.startLine,
        !!g['@import.type-only'],
        g['@import.loader']?.text,
      ]),
    [
      [2, true, undefined],
      [3, true, undefined],
      [4, true, 'import'],
      [5, true, 'require'],
    ],
  );
});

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

for (const file of ['client.ts', 'client.tsx']) {
  test('retains unqualified import type arguments and suffixes in ' + file, async () => {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    for (const source of [
      "export const x: import('./model')<{ x: number }> = { data: { x: 12 } };",
      "type Alias = import('./model')<Item>;",
      "type Constructor = typeof import('./model')<Item>;",
      "type Nested = Readonly<import('./model')<Item>>;",
      "type Fields = keyof import('./model')<Item>;",
      "type Result = import('./model')<Item>['data'];",
      "type ArrayValue = string | import('./model')[];",
      "type Field = import('./model')[keyof X];",
      "function read(x: import('./model')<Item>){return x.read()}",
    ]) {
      const raw = parser.parse(source);
      const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
      const root = tree.rootNode;
      assert.equal(root.hasError, false, source);
      const [call] = root.descendantsOfType('import_type');
      assert.equal(call.childForFieldName('source')?.text, "'./model'", source);
      assert.equal(call.startIndex, source.indexOf('import('));
      assert.equal(call.childForFieldName('qualifier'), null, source);
      if (source.includes('<Item>')) {
        const arg = root.descendantsOfType('type_identifier').find((node) => node.text === 'Item');
        assert.equal(arg?.parent?.type, 'type_arguments', source);
        assert.equal(arg?.startIndex, source.indexOf('Item'));
      }
      if (source.includes(' | '))
        assert.equal(root.descendantsOfType('array_type')[0]?.text, "import('./model')[]");
      const groups = typescriptProvider.emitScopeCaptures?.(source, file, tree) ?? [];
      typescriptProvider.collectCaptureSideChannel?.(file);
      assert.deepEqual(
        groups
          .filter((g) => g['@import.statement'])
          .map((g) => [g['@import.statement'].text, !!g['@import.type-only']]),
        [["import('./model')", true]],
        source,
      );
    }
    for (const source of [
      "const p = import('./model') < value > (x);",
      "const x=import('./model')[key];",
      "const y = typeof import('./model');",
    ]) {
      const raw = parser.parse(source);
      const root = (typescriptProvider.recoverParseTree?.(raw, source) ?? raw).rootNode;
      assert.equal(root.descendantsOfType('type_query').length, 0, source);
      assert.equal(root.toString(), raw.rootNode.toString(), source);
    }
    for (const source of [
      'type T=import(name)<Item>;',
      "type T=import('./model')<>;",
      "type T=import('./model')<Item;",
    ]) {
      const raw = parser.parse(source);
      const recovered = typescriptProvider.recoverParseTree?.(raw, source);
      assert.equal(
        recovered?.rootNode.toString() ?? raw.rootNode.toString(),
        raw.rootNode.toString(),
        source,
      );
    }
  });
}
test('resolves a generic export assignment only through its declared class', async () => {
  await assertCachedCalls(
    {
      'model.cts': 'class Model<T> {declare data:T; read():T{return this.data}} export = Model;',
      'client.ts': `class Item { tick(){return 1} }
export type Alias = import('./model.cjs')<Item>;
export function run(x: import('./model.cjs')<Item>){return x.read().tick()}
export type Constructor = typeof import('./model.cjs')<Item>;`,
    },
    [
      'Function:client.ts:run -> Method:model.cts:Model.read#0',
      'Function:client.ts:run -> Method:client.ts:Item.tick#0',
    ],
    ({ graph, repoPath, usedWorkerPool }) => {
      assert.deepEqual(
        Array.from(graph.iterRelationshipsByType('IMPORTS'), (e) => [
          e.sourceId,
          e.targetId,
          e.reason,
        ]),
        [['File:client.ts', 'File:model.cts', 'typescript-scope: import (type-only)']],
      );
      const uses = Array.from(graph.iterRelationshipsByType('USES'), (e) => [
        e.sourceId,
        e.targetId,
      ]).sort();
      assert.deepEqual(uses, [
        ['Function:client.ts:run', 'Class:client.ts:Item'],
        ['TypeAlias:client.ts:Alias', 'Class:client.ts:Item'],
        ['TypeAlias:client.ts:Constructor', 'Class:client.ts:Item'],
      ]);
      if (!usedWorkerPool) return;
      const { CALLS, USES } = compilerReport(repoPath);
      assert.deepEqual(CALLS.sites.map((s) => [s.start, s.end, s.target]).sort(), [
        ['3:59', '3:67', 'model.cts#1:32'],
        ['3:59', '3:74', 'client.ts#1:13'],
      ]);
      assert.deepEqual(
        USES.sites.map((s) => [s.start, s.target, s.owner]),
        [
          ['2:42', 'client.ts#1:0', 'client.ts#2:7'],
          ['3:45', 'client.ts#1:0', 'client.ts#3:7'],
          ['4:55', 'client.ts#1:0', 'client.ts#4:7'],
        ],
      );
    },
  );
});

test('keeps generic import arguments in their alias declaration scope', async () => {
  const files = {
    'box.cts': "class Box<T>{ read():T { throw 'no body' } } export = Box;",
    'named.ts': "export class Container<T> { read():T { throw 'none' } }",
    'aliases.ts':
      "export class Item { tick() {} }\nexport type Closed = import('./box.cjs')<Item>;\nexport type Named = import('./named').Container<Item>;",
    'app.tsx':
      "import type {Closed,Named} from './aliases';\nclass Item { tick() {} }\nexport function first(x:Closed){ x.read().tick() }\nexport function second(x:Named){ x.read().tick() }\nexport function local(x: import('./box.cjs')<Item>){ x.read().tick() }\nexport type Ctor = typeof import('./box.cjs')<Item>;",
  };
  await assertCachedCalls(
    files,
    [
      'Function:app.tsx:first -> Method:box.cts:Box.read#0',
      'Function:app.tsx:first -> Method:aliases.ts:Item.tick#0',
      'Function:app.tsx:second -> Method:named.ts:Container.read#0',
      'Function:app.tsx:second -> Method:aliases.ts:Item.tick#0',
      'Function:app.tsx:local -> Method:box.cts:Box.read#0',
      'Function:app.tsx:local -> Method:app.tsx:Item.tick#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { CALLS } = compilerReport(repoPath);
      assert.deepEqual(CALLS.sites.map((s) => [s.start, s.end, s.target]).sort(), [
        ['3:33', '3:41', 'box.cts#1:14'],
        ['3:33', '3:48', 'aliases.ts#1:20'],
        ['4:33', '4:41', 'named.ts#1:28'],
        ['4:33', '4:48', 'aliases.ts#1:20'],
        ['5:53', '5:61', 'box.cts#1:14'],
        ['5:53', '5:68', 'app.tsx#2:13'],
      ]);
    },
  );
});

test('invalid import types cannot borrow an unrelated local method result', async () => {
  await assertCachedCalls(
    {
      'box.cts': "class Box<T>{ read():T { throw 'no body' } } export = Box;",
      'default.ts': 'export default class Box<T>{ read():T { throw "none" } }',
      'app.ts':
        "class Item { tick() {} }\nclass Box<T>{ read():Item { throw 'no body' } }\nexport function control(x:Box<Item>){x.read().tick()}\nexport function absent(x: import('./absent').Box<Item>){x.read().tick()}\nexport function wrong(x: import('./box.cjs').Box<Item>){x.read().tick()}\nexport function invalid(x: import('./default')<Item>){x.read().tick()}\nexport function valid(x: import('./box.cjs')<Item>){x.read().tick()}",
    },
    [
      'Function:app.ts:control -> Method:app.ts:Box.read#0',
      'Function:app.ts:control -> Method:app.ts:Item.tick#0',
      'Function:app.ts:valid -> Method:box.cts:Box.read#0',
      'Function:app.ts:valid -> Method:app.ts:Item.tick#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { CALLS } = compilerReport(repoPath, [
        'app.ts:4:33 TS2307',
        'app.ts:5:45 TS2694',
        'app.ts:6:27 TS1340',
      ]);
      assert.deepEqual(
        CALLS.sites.map(({ start, target }) => [start, target]),
        [
          ['3:37', 'app.ts#1:13'],
          ['3:37', 'app.ts#2:14'],
          ['7:52', 'app.ts#1:13'],
          ['7:52', 'box.cts#1:14'],
        ],
      );
    },
  );
});
