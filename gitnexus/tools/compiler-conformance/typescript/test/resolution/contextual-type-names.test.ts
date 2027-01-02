import assert from 'node:assert/strict';
import { assertTypeScriptRejections } from './invalid-syntax.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadParseCache, saveParseCache } from '../../../../../dist/storage/parse-cache.js';
import { runtimeParseIdentity } from '../../../bundled-worker.mjs';
import { compareProject } from '../../check.mjs';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { typescriptProvider } from '../../../../../dist/core/ingestion/languages/typescript.js';

for (const file of ['names.ts', 'names.tsx']) {
  test('distinguishes primitive types from namespace and parameter names in ' + file, async () => {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    for (const name of [
      'any',
      'boolean',
      'never',
      'number',
      'object',
      'string',
      'symbol',
      'undefined',
      'unknown',
    ]) {
      const source = `type Input = (${name}) => string;
type Value = ${name} /* 🧪 */ .Item;
type Deep = ${name}.Nested.Item;
type Original = (${name});`;
      const raw = parser.parse(source);
      const fixed = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
      const root = fixed.rootNode;
      assert.equal(root.hasError, false, source);
      const [parameter] = root.descendantsOfType('required_parameter');
      const [qualified, nested] = root.descendantsOfType('nested_type_identifier');
      const binding = parameter.childForFieldName('pattern');
      const owner = qualified.childForFieldName('module');
      assert.equal(binding?.text, name);
      assert.equal(binding?.startIndex, source.indexOf(name));
      assert.equal(owner?.text, name);
      assert.equal(owner?.startIndex, source.indexOf(name + ' /*'));
      assert.equal(qualified.childForFieldName('name')?.text, 'Item');
      assert.equal(nested.childForFieldName('module')?.text, name + '.Nested');
      assert.deepEqual(
        root.descendantsOfType('parenthesized_type').map((n) => n.text),
        ['(' + name + ')'],
      );
      assert.equal(typescriptProvider.recoverParseTree?.(fixed, source), fixed);
    }
    assertTypeScriptRejections(parser, file, [
      ['type Bad = (void) => string;', 1005, true],
      ['type Bad = (true) => unknown;', 1005, true],
      ['type Bad = false.Item;', 1005, true],
      ['type Bad = (string) => void.Item;', 1005, true],
      ['type Bad = null.Item;', 1005, true],
      ['type Bad = ((string)) => number;', 1005, true],
      ['const invalid = (void) => true;', 1109, true],
      ['const broken = void.Item;', 1109, true],
      ['export {}; declare const await: any; class Child extends await {}', 1109, false],
      [
        'export {}; declare const await: any; export declare class Child extends await {}',
        1097,
        false,
      ],
    ]);
  });
}

test('preserves await as an ambient class base at the written location', async () => {
  for (const ext of ['ts', 'mts', 'cts', 'd.ts', 'd.mts', 'd.cts']) {
    const parser = await createParserForLanguage(typescriptProvider.id, 'api.' + ext);
    for (const suffix of [
      '',
      '\nexport interface Marker {}',
      '\nexport declare function marker(): Child;',
    ]) {
      const source =
        'export {}; declare const await: any; declare class Child extends await {}' + suffix;
      const raw = parser.parse(source);
      const fixed = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
      assert.equal(fixed.rootNode.hasError, false, ext);
      const [clause] = fixed.rootNode.descendantsOfType('extends_clause');
      const base = clause.childForFieldName('value');
      assert.equal(base?.type, 'identifier');
      assert.equal(base?.text, 'await');
      assert.equal(base?.startIndex, source.lastIndexOf('await'));
      assert.equal(typescriptProvider.recoverParseTree?.(fixed, source), fixed);
    }
  }
});

test('keeps ambient bases, callback returns and qualified receivers exact on cache replay', async () => {
  await assertCachedCalls(
    {
      'ambient.d.ts': `export {};
declare class await { read(): string; }
declare class Child extends /* base */ await {}`,
      'names.ts': `namespace string { export interface Item { read(): void } }
interface Item { read(): void }
type Callback = (string) => string.Item;
function run(input: string.Item) { input.read(); }`,
      'missing.ts': `interface Local { run(): void }
declare namespace number { interface Else {} }
function missing(input: number.Local) { input.run(); }`,
    },
    ['Function:names.ts:run -> Method:names.ts:string.Item.read#0'],
    ({ graph }) => {
      const targets = (kind: 'EXTENDS' | 'USES') =>
        [...graph.iterRelationshipsByType(kind)]
          .map(({ sourceId, targetId }) => sourceId + ' -> ' + targetId)
          .sort();
      assert.deepEqual(targets('EXTENDS'), [
        'Class:ambient.d.ts:Child -> Class:ambient.d.ts:await',
      ]);
      assert.deepEqual(targets('USES'), [
        'Function:names.ts:run -> Interface:names.ts:string.Item',
        'TypeAlias:names.ts:Callback -> Interface:names.ts:string.Item',
      ]);
    },
  );
});

test('a nearer type declaration masks a generic parameter only in its own scope', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-parameter-ownership-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(
    path.join(repo, 'app.ts'),
    `class Letters { read() { return 'word' as const; } }
class Digits { read() { return 'number' as const; } }
function pick(s: string): Letters;
function pick(n: number): Digits;
function pick(x: number | string): Digits | Letters { throw x; }
export function outer<T extends number>(item: T): 'number' {
  {
    let earlier: T;
    type T = string;
    function nested(value: T): 'word' { return pick(value).read(); }
    function own<T>(x: T): T { return x; }
  }
  { const T = false; let unchanged: T; }
  { class T {} let instance: T; }
  { interface T { name: string; } let shape: T; }
  { let early: T; enum T { A } let later: T; }
  return pick(item).read();
}`,
  );
  const identity = await runtimeParseIdentity();
  const cache = await loadParseCache(root, identity, root);
  const cold = await compareProject(repo, { workerPoolSize: 1, parseCache: cache });
  assert.equal(cold.pipeline.usedWorkerPool, true);
  assert.equal(cold.counts.TYPE_PARAMETER_USES, 4);
  assert.equal(cold.counts.USES, 10);
  assert.equal(cold.counts.CALLS, 4);
  await saveParseCache(root, cache);
  const replay = await loadParseCache(root, identity, root);
  const warm = await compareProject(repo, { workerPoolSize: 1, parseCache: replay });
  assert.equal(warm.pipeline.usedWorkerPool, false);
  assert.equal(warm.pipeline.parseCacheHitFileCount, 1);
  assert.deepEqual(warm.counts, cold.counts);
});

test('split lexical bindings and exported contextual let names retain exact callers', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-lexical-binding-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(
    path.join(repo, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        checkJs: true,
        allowJs: true,
        module: 'esnext',
        moduleResolution: 'bundler',
        jsx: 'preserve',
        noEmit: true,
        strict: true,
        types: [],
      },
    }),
  );
  for (const ext of ['js', 'ts', 'tsx']) {
    fs.writeFileSync(
      path.join(repo, 'line-' + ext + '.' + ext),
      `function work(){return 1}
function pick(){return 2}
export function use(){
 let
 pick = () => work();
 return pick();
}
export function outer(){return pick()}`,
    );
    fs.writeFileSync(
      path.join(repo, 'trivia-' + ext + '.' + ext),
      `function work(){return 1}
export function use(){
  let // line
  pick = () => work();
  return pick();
}`,
    );
    fs.writeFileSync(
      path.join(repo, 'lib-' + ext + '.' + ext),
      `function work(){return 1}
let as = () => work();
let satisfies = () => work();
export { as as start, satisfies };`,
    );
    fs.writeFileSync(
      path.join(repo, 'app-' + ext + '.' + ext),
      `import {start,satisfies as other} from './lib-${ext}.js';
export function call(){return start()+other()}`,
    );
  }
  const identity = await runtimeParseIdentity();
  const cache = await loadParseCache(root, identity, root);
  const cold = await compareProject(repo, { workerPoolSize: 1, parseCache: cache });
  assert.equal(cold.pipeline.usedWorkerPool, true);
  assert.equal(cold.counts.CALLS, 27);
  await saveParseCache(root, cache);
  const warm = await compareProject(repo, {
    workerPoolSize: 1,
    parseCache: await loadParseCache(root, identity, root),
  });
  assert.equal(warm.pipeline.usedWorkerPool, false);
  assert.equal(warm.pipeline.parseCacheHitFileCount, 12);
  assert.deepEqual(warm.counts, cold.counts);
});
