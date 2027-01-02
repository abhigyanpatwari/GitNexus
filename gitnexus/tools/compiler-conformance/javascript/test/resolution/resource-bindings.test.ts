import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parse } from '@babel/parser';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../../../../dist/core/ingestion/languages/typescript.js';
import { referenceEdgeKey } from '../../../../../dist/core/ingestion/scope-resolution/graph-bridge/edges.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import type { PipelineResult } from '../../../support/fixtures.js';

// ECMA-262 draft §14.3.1 and §14.7.4. Both disposal methods exist, but neither
// is called explicitly. The complete edge set must retain only written calls.
const classes = `class Resource {
  run() {}
  [Symbol.dispose]() {}
  [Symbol.asyncDispose]() {}
}
class Outer { run() {} }
class Second { run() {} [Symbol.dispose]() {} }`;

function assertRunSite(
  { graph }: PipelineResult,
  caller: string,
  target: string,
  line: number,
  col: number,
) {
  const key = referenceEdgeKey('CALLS', caller, target, {
    kind: 'call',
    atRange: { startLine: line, startCol: col, endLine: line, endCol: col + 10 },
  });
  assert.ok(
    [...graph.iterRelationshipsByType('CALLS')].some((edge) => edge.id === 'rel:' + key),
    key,
  );
}

for (const [file, provider] of [
  ['resources.js', javascriptProvider],
  ['resources.ts', typescriptProvider],
] as const) {
  const fn = (name: string) => 'Function:' + file + ':' + name;
  const ctor = (name: string) => 'Class:' + file + ':' + name;
  const run = (name: string) => 'Method:' + file + ':' + name + '.run#0';
  const construct = (caller: string, name: string) => fn(caller) + ' -> ' + ctor(name);
  const call = (caller: string, name: string) => fn(caller) + ' -> ' + run(name);

  it('limits using declarations to their lexical block in ' + file, async () => {
    await assertCachedCalls(
      {
        [file]: `${classes}
export function plain() {
  const item = new Outer();
  { using item = new Resource(); item.run(); }
  item.run();
}
export async function asyncBlock() {
  const item = new Outer();
  { await using item = new Resource(), next = new Second(); item.run(); next.run(); }
  item.run();
}
export function opaque(value) {
  const item = new Outer();
  { using item = value; item.run(); }
  item.run();
}`,
      },
      [
        construct('plain', 'Outer'),
        construct('plain', 'Resource'),
        call('plain', 'Resource'),
        call('plain', 'Outer'),
        construct('asyncBlock', 'Outer'),
        construct('asyncBlock', 'Resource'),
        construct('asyncBlock', 'Second'),
        call('asyncBlock', 'Resource'),
        call('asyncBlock', 'Second'),
        call('asyncBlock', 'Outer'),
        construct('opaque', 'Outer'),
        call('opaque', 'Outer'),
      ],
      (result) => {
        assertRunSite(result, fn('plain'), run('Outer'), 11, 2);
        assertRunSite(result, fn('asyncBlock'), run('Outer'), 16, 2);
        assertRunSite(result, fn('opaque'), run('Outer'), 21, 2);
      },
    );
  });

  it('keeps classic for initializers local to the loop in ' + file, async () => {
    await assertCachedCalls(
      {
        [file]: `${classes}
function check() { return false; }
function advance() {}
export function classic() {
  const item = new Outer();
  for (using item = new Resource(); check(); advance()) item.run();
  item.run();
}
export async function awaited() {
  const item = new Outer();
  for (await using item = new Resource(); check(); advance()) item.run();
  item.run();
}`,
      },
      ['classic', 'awaited'].flatMap((caller) => [
        construct(caller, 'Outer'),
        construct(caller, 'Resource'),
        fn(caller) + ' -> ' + fn('check'),
        fn(caller) + ' -> ' + fn('advance'),
        call(caller, 'Resource'),
        call(caller, 'Outer'),
      ]),
      (result) => {
        assertRunSite(result, fn('classic'), run('Resource'), 12, 56);
        assertRunSite(result, fn('awaited'), run('Resource'), 17, 62);
      },
    );
  });

  it('retains source positions across resource and class-field recovery in ' + file, async () => {
    const parser = await createParserForLanguage(provider.id, file);
    const source =
      'class C { static get\n *items() {} }\nasync function use(){ for (await /* 中 */ using /*💙*/ π = new C();;) π.run(); }';
    const use = parse(source, { sourceType: 'module' }).program.body[1];
    assert.ok(use?.type === 'FunctionDeclaration');
    const loop = use.body.body[0];
    assert.ok(loop?.type === 'ForStatement' && loop.init?.type === 'VariableDeclaration');
    assert.equal(loop.init.kind, 'await using');
    const raw = parser.parse(source);
    const tree = provider.recoverParseTree?.(raw, source) ?? raw;
    assert.equal(tree.rootNode.hasError, false);
    assert.equal(tree.rootNode.text, source);
    const init = tree.rootNode
      .descendantsOfType('for_statement')[0]
      ?.childForFieldName('initializer');
    assert.ok(init);
    assert.equal(init.text, 'await /* 中 */ using /*💙*/ π = new C();');
    assert.equal(init.startIndex, loop.init.start);
    assert.equal(init.endIndex, source.indexOf(';;') + 1);
    assert.equal(tree.rootNode.descendantsOfType('method_definition')[0]?.text, '*items() {}');
    assert.equal(provider.recoverParseTree?.(tree, source), tree);
    for (const invalid of [
      'for (using item in items) {}',
      'for (using item; ;) {}',
      'for (using of of items) {}',
      'switch (1) { case 1: using item = null; }',
      'switch (1) { default: await using item = null; }',
      'label: using item = null;',
      'function nested() { await using item = null; }',
      'await /* line\nbreak */ using item = null;',
      'using item = null; if (',
    ]) {
      const body = 'async function f(){' + invalid + '}';
      assert.throws(() => parse(body, { sourceType: 'module' }), SyntaxError);
      const broken = parser.parse(body);
      assert.equal(provider.recoverParseTree?.(broken, body), broken, body);
    }
  });

  it('distinguishes identifiers named using from resources named of in ' + file, async () => {
    await assertCachedCalls(
      {
        [file]: `${classes}
function using() {}
export function call() { using(); }
export function member() {
  const using = new Resource();
  using.run();
}
export function ofName() {
  const of = new Outer();
  for (using of = new Resource();;) { of.run(); break; }
  of.run();
}`,
      },
      [
        fn('call') + ' -> ' + fn('using'),
        construct('member', 'Resource'),
        call('member', 'Resource'),
        construct('ofName', 'Outer'),
        construct('ofName', 'Resource'),
        call('ofName', 'Resource'),
        call('ofName', 'Outer'),
      ],
    );
  });

  it('preserves contextual identifiers, indexed access and ASI in ' + file, async () => {
    const parser = await createParserForLanguage(provider.id, file);
    const ordinary = 'const text = "using"; const obj = {using:1}; const copy = obj.using;';
    const untouched = parser.parse(ordinary);
    assert.equal(untouched.rootNode.hasError, false);
    assert.equal(provider.recoverParseTree?.(untouched, ordinary), untouched);
    for (const [source, expected] of [
      [
        'async function visit(using, items, x) { using[x] = null; await using[x]; using\nx = 1; for (using of items) using(); }',
        ['using[x]', 'using[x]'],
      ],
      ['var using, of; for (using of of [0, 1, 2]) {}', ['of [0, 1, 2]']],
      ['async function f(using,x) { await using /* a\nb */ x = 1; for (using of[1]) {} }', []],
    ] as const) {
      parse(source, { sourceType: 'module' });
      const raw = parser.parse(source);
      const tree = provider.recoverParseTree?.(raw, source) ?? raw;
      const root = tree.rootNode;
      assert.equal(root.hasError, false);
      assert.equal(root.text, source);
      const loop = root.descendantsOfType('for_in_statement')[0];
      assert.ok(loop);
      assert.equal(loop.childForFieldName('kind'), null);
      assert.equal(loop.childForFieldName('left')?.text, 'using');
      const access = root.descendantsOfType('subscript_expression').map((n) => n.text);
      assert.deepEqual(access, expected);
      for (const match of source.matchAll(/\busing\b/g))
        assert.equal(root.descendantForIndex(match.index).type, 'identifier');
    }
  });

  it(
    'restricts resources to labelled and switch blocks inside a nested class in ' + file,
    async () => {
      const owner = 'Method:' + file + ':Nested.work#1 -> ';
      await assertCachedCalls(
        {
          [file]: `${classes}
export function host() {
  class Nested {
    async work(n) {
      const item = new Outer();
      using: { await using item = new Resource(); item.run(); }
      switch (n) { case 1: { using item = new Second(); item.run(); } }
      item.run();
    }
  }
}`,
        },
        ['Outer', 'Resource', 'Second'].flatMap((name) => [owner + ctor(name), owner + run(name)]),
      );
    },
  );
}

it('preserves the owners of typed and iterated TS resources', async () => {
  await assertCachedCalls(
    {
      'items.ts': `${classes}
export async function iterate(items: Resource[]) {
  const item = new Outer();
  for (using item of items) item.run();
  for (await /* descriptor */ using item of items) item.run();
  for await (using item of items) item.run();
  for await (await using item of items.values()) item.run();
  item.run();
}
export function typed() {
  const item = new Outer();
  { using item: Resource = new Resource(); item.run(); }
  item.run();
}`,
    },
    [
      'Function:items.ts:iterate -> Class:items.ts:Outer',
      ...Array(4).fill('Function:items.ts:iterate -> Method:items.ts:Resource.run#0'),
      'Function:items.ts:iterate -> Method:items.ts:Outer.run#0',
      'Function:items.ts:typed -> Class:items.ts:Outer',
      'Function:items.ts:typed -> Class:items.ts:Resource',
      'Function:items.ts:typed -> Method:items.ts:Resource.run#0',
      'Function:items.ts:typed -> Method:items.ts:Outer.run#0',
    ],
    (result) => {
      assertRunSite(result, 'Function:items.ts:iterate', 'Method:items.ts:Outer.run#0', 14, 2);
      assertRunSite(result, 'Function:items.ts:typed', 'Method:items.ts:Outer.run#0', 19, 2);
    },
  );
});

it('retains both initializers, the enclosing function and the imported class in JS', async () => {
  await assertCachedCalls(
    {
      'asset.js': `export class Asset { run() {} [Symbol.dispose]() {} }`,
      'client.js': `import { Asset as Handle } from './asset.js';
class Asset { run() {} }
class Outer { run() {} }
class Second { run() {} [Symbol.dispose]() {} }
/** @returns {Second} */
function acquire() { return new Second(); }
function check() { return true; }
function advance() {}
export function multi() {
  const item = new Outer();
  for (using item = new Handle(), next = acquire(); check(); advance()) {
    item.run(); next.run();
  }
  item.run();
}`,
    },
    [
      'Function:client.js:acquire -> Class:client.js:Second',
      'Function:client.js:multi -> Class:client.js:Outer',
      'Function:client.js:multi -> Class:asset.js:Asset',
      'Function:client.js:multi -> Function:client.js:acquire',
      'Function:client.js:multi -> Function:client.js:check',
      'Function:client.js:multi -> Function:client.js:advance',
      'Function:client.js:multi -> Method:asset.js:Asset.run#0',
      'Function:client.js:multi -> Method:client.js:Second.run#0',
      'Function:client.js:multi -> Method:client.js:Outer.run#0',
    ],
  );
});
