import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { runtimeParseIdentity } from '../../../bundled-worker.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { useFixture, writeFixtureRepo } from '../../../support/fixtures.js';
import { loadParseCache, saveParseCache } from '../../../../../dist/storage/parse-cache.js';
import { compareProject } from '../../check.mjs';

const contract = 'interface Out { callOut(): void; }';
const target = ' -> Method:helper.ts:Out.callOut#0';

it('requires a visible interface even if an unimported module has the only matching method', async () => {
  await assertCachedCalls(
    {
      'helper.ts': 'export ' + contract,
      'app/hidden.ts': 'export function hidden(a: Out) { a.callOut(); }',
      'app/visible.ts': `import type { Out } from '../helper';
import type * as API from '../helper';
export function use(a: Out) { a.callOut(); }
export function qualified(a: API.Out) { a.callOut(); }`,
    },
    ['Function:app/visible.ts:use' + target, 'Function:app/visible.ts:qualified' + target],
  );
});

for (const include of [true, false]) {
  describe((include ? 'included' : 'excluded') + ' script interface', () => {
    const result = useFixture(
      'script-interfaces',
      {
        'helper.ts': contract,
        'app/site.ts': 'export function use(a: Out) { a.callOut(); }',
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'esnext', moduleResolution: 'bundler', noEmit: true },
          include: [include ? '**/*.ts' : 'app/**/*.ts'],
        }),
      },
      { workerPoolSize: 1, skipDerivedGraphPhases: true },
    );
    it('uses the caller’s project membership for type annotations', () => {
      const calls = [...result().graph.iterRelationshipsByType('CALLS')];
      assert.deepEqual(
        calls.map((call) => call.sourceId + ' -> ' + call.targetId),
        include ? ['Function:app/site.ts:use' + target] : [],
      );
    });
  });
}

it('keeps an interface declared in a function local to that function', async () => {
  await assertCachedCalls(
    {
      'input.ts': `function outer() {
  interface Local { run(): void; }
  function inside(a: Local) { a.run(); }
}
function sibling(a: Local) { a.run(); }`,
    },
    ['Function:input.ts:outer.inside@2:2 -> Method:input.ts:Local.run#0'],
  );
});

const receiverClasses = `export class Item { run(){return 1} static run(){return 2} item(){} }
export class Other { run(){return 3} static run(){return 4} other(){} }`;

function sameNameReceivers(ext: 'js' | 'ts') {
  const ts = ext === 'ts';
  const values = "import {Item,Other} from './model.js';";
  const types = ts
    ? "import type {Item, Item as Choice} from './model.js';"
    : "/** @import {Item, Item as Choice} from './model.js' */";
  const read = (name: string, type: string, body = 'return Item.run()') =>
    ts
      ? `export function ${name}(Item: ${type}){${body}}`
      : `/** @param {${type}} Item */\nexport function ${name}(Item){${body}}`;
  const shadow = ts
    ? 'function shadow(Item:Other){return Item.run()}'
    : '/** @param {Other} Item */\n  function shadow(Item){return Item.run()}';
  return {
    [`model.${ext}`]: receiverClasses,
    [`direct.${ext}`]: `${values}
${read('read', 'Item')}
${read('different', 'Other')}
${read('nested', 'Item', '\n  {const Item=Other;Item.run();}\n  return Item.run();\n')}
export function staticValue(){return Item.run()}
export function localValue(){class Item {static run(){return 7}} return Item.run()}
export function create(){return new Item().run()}`,
    [`types.${ext}`]: [types, read('read', 'Item'), read('choice', 'Choice')].join('\n'),
    [`scope.${ext}`]: [
      values,
      read('outer', 'Item', `\n  ${shadow}\n  return Item.run()+shadow(new Other());\n`),
    ].join('\n'),
    [`alias.${ext}`]: `${values}
export function own(){class Item {run(){return 8}} return new Item().run()}
export function copied(){const Item=Other;return new Item().run()}`,
    [`typedValue.${ext}`]: `${values}
export function work(){
  ${ts ? 'const Item: Item' : '/** @type {Item} */\n  const Item'} = provide();
  return Item.run();
}
${ts ? '' : '/** @returns {Item} */\n'}function provide(){return new Item()}`,
    [`indexed.${ext}`]: [
      values,
      read('array', 'Item[]', 'return Item[0].run()'),
      read('generic', 'ReadonlyArray<Item>', 'return Item[0].run()'),
    ].join('\n'),
    [`arrays.${ext}`]: [
      values,
      read('wrong', 'Item[]'),
      read('promise', 'Promise<Item>'),
      read('container', 'ReadonlyArray<Item>'),
    ].join('\n'),
    [`erased.${ext}`]: `${types}
export function erased(){return Item.run()}
export function construct(){return new Item().run()}`,
    [`wrong.${ext}`]: [
      ts ? "import type {Item} from './absent.js';" : "/** @import {Item} from './absent.js' */",
      read('read', 'Item'),
    ].join('\n'),
    [`decoy.${ext}`]: 'export class Item{run(){return 5}} export class Other {run(){return 6}}',
    [`nested.${ext}`]: [
      values,
      read(
        'assign',
        'Item',
        `
  { let Item = new Other(); Item = new Other(); Item.run() }
  return Item.run();
`,
      ),
    ].join('\n'),
  };
}

function constrainedReceivers(ext: 'js' | 'ts') {
  const ts = ext === 'ts';
  const values = "import {Item,Other} from './model.js';";
  const types = ts
    ? "import type {Item,Other} from './model.js';"
    : "/** @import {Item,Other} from './model.js' */";
  const parameter = (bound: string) => {
    if (!bound) return ts ? '<T>' : '@template T';
    return ts ? '<T extends ' + bound + '>' : '@template {' + bound + '} T';
  };
  const read = (declaration: string, bound: string) =>
    ts
      ? `${declaration}${parameter(bound)}(Other: T){return Other.run()}`
      : `/** ${parameter(bound)} @param {T} Other */\n${declaration}(Other){return Other.run()}`;
  const owner = (name: string, bound: string) =>
    ts
      ? `export class ${name}${parameter(bound)}{ read(Other: T){return Other.run()} }`
      : `/** ${parameter(bound)} */\nexport class ${name} {\n/** @param {T} Other */\nread(Other){return Other.run()}\n}`;
  const project = (header: string, bound: string) =>
    [
      header,
      read('export function same', bound),
      owner('Direct', bound),
      'export class Methods {',
      read('same', bound),
      '}',
    ].join('\n');
  return {
    [`model.${ext}`]: receiverClasses,
    [`direct.${ext}`]: [
      values,
      read('export function same', 'Other'),
      read('export function different', 'Item'),
      ts
        ? 'export function read<T extends Other>(arg: T){return arg.run()}'
        : '/** @template {Other} T @param {T} arg */\nexport function read(arg){return arg.run()}',
      ts
        ? 'export function ctor<OtherName extends Other>(arg: OtherName){return Other.run()}'
        : '/** @template {Other} OtherName @param {OtherName} arg */\nexport function ctor(arg){return Other.run()}',
      owner('Direct', 'Other'),
      owner('Diff', 'Item'),
      'export class Methods {',
      read('same', 'Other'),
      read('different', 'Item'),
      '}',
    ].join('\n'),
    [`types.${ext}`]: project(types, 'Other'),
    [`alias.${ext}`]: project("import {Other as Bound,Item} from './model.js';", 'Bound'),
    [`qualified.${ext}`]: project("import * as api from './model.js';", 'api.Other'),
    [`hidden.${ext}`]: [
      "import { Item } from './model.js';",
      read('export function same', 'Other'),
      owner('Direct', 'Other'),
    ].join('\n'),
    [`classShadow.${ext}`]:
      values +
      '\n' +
      (ts
        ? `export class M<T extends Other>{ use<T extends Item>(Other:T){return Other.run()} pass(Other:T){return Other.run()}}`
        : `/** @template {Other} T */
export class M {
/** @template {Item} T @param {T} Other */
use(Other){return Other.run()}
/** @param {T} Other */
pass(Other){return Other.run()} }`),
    [`arrays.${ext}`]: [
      values,
      read('export function array', 'Other[]'),
      read('export function promise', 'Promise<Other>'),
      owner('ArrayKind', 'Other[]'),
    ].join('\n'),
    [`names.${ext}`]: [
      values,
      'class T {static run(){return 4} run(){return 2}}',
      read('export function unbound', ''),
      read('export function primitive', 'string'),
      read('export function unknown', 'unknown'),
      owner('Unbound', ''),
      owner('Primitive', 'string'),
    ].join('\n'),
  };
}

async function checkReceiverProject(
  t: TestContext,
  files: Record<string, string>,
  diagnostics: string[],
) {
  const temp = await mkdtemp(join(tmpdir(), 'gitnexus-receiver-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'repo');
  const storage = join(temp, 'cache');
  const compilerOptions = {
    target: 'ES2022',
    module: 'ESNext',
    allowJs: true,
    checkJs: true,
    strict: true,
    noEmit: true,
    types: [],
  };
  writeFixtureRepo(root, { ...files, 'tsconfig.json': JSON.stringify({ compilerOptions }) });
  const identity = await runtimeParseIdentity();
  const cache = await loadParseCache(storage, identity, storage);
  const cold = await compareProject(root, { parseCache: cache, workerPoolSize: 1 }, diagnostics);
  assert.equal(cold.pipeline.usedWorkerPool, true);
  await saveParseCache(storage, cache);
  const replay = await loadParseCache(storage, identity, storage);
  const warm = await compareProject(root, { parseCache: replay, workerPoolSize: 1 }, diagnostics);
  assert.equal(warm.pipeline.usedWorkerPool, false);
  assert.equal(warm.pipeline.parseCacheHitFileCount, Object.keys(files).length);
  assert.deepEqual(warm.counts, cold.counts);
  return cold.counts;
}

it('rejects parameter types found only in the function body', async (t) => {
  const files = {
    'model.js': `export class Imported {run(){return 1}}`,
    'app.js': `import { Imported } from './model.js';
/** @param {Simple} arg */
export function simple(arg){class Simple {run(){}} return arg.run()}
/** @template {Hidden} T @param {T} arg */
export function closure(arg){class Hidden {run(){}} return ()=>arg.run()}
/** @template {Imported} T @param {T} arg */
export function fromModule(arg){class Imported{} return arg.run()}
export function owner(){
 class Outer {run(){return 2}}
 /** @template {Local} T @param {T} arg */
 function missing(arg){class Local {run(){}} return arg.run()}
 /** @param {Outer} arg */
 function visible(arg){{const copy=arg;copy.run()}return arg.run()}
 return [missing,visible]
}
/** @param {Copied} arg */
export function copied(arg){class Copied{run(){}} {const copy=arg;return copy.run()}}`,
    'typed.ts': `import { Imported } from './model.js';
export function simple(arg:Missing){class Missing {run(){}} return arg.run()}
export function fromModule(arg:Imported){class Imported{} return arg.run()}
export function owner(){
 class Outer {run(){return 2}}
 function visible(arg:Outer){{const copy=arg;copy.run()}return arg.run()}
 return visible(new Outer())
}
export function copied(arg:Copied){class Copied{run(){}} {const copy=arg;return copy.run()}}`,
  };
  const counts = await checkReceiverProject(t, files, [
    'app.js:2:12 TS2304',
    'app.js:4:15 TS2304',
    'app.js:10:16 TS2304',
    'app.js:16:12 TS2304',
    'typed.ts:2:27 TS2304',
    'typed.ts:9:27 TS2304',
  ]);
  assert.equal(counts.CALLS, 8);
  assert.equal(counts.USES, 4);
  assert.equal(counts.IMPORTS, 2);
  assert.equal(counts.TYPE_PARAMETER_USES, 3);
});

for (const ext of ['js', 'ts'] as const) {
  it(`resolves an imported type when a same-name value hides its constructor in ${ext}`, async (t) => {
    const diagnostics = [
      ...(ext === 'ts'
        ? ['arrays.ts:2:48 TS2339', 'arrays.ts:3:57 TS2339', 'arrays.ts:4:65 TS2339']
        : ['arrays.js:3:40 TS2339', 'arrays.js:5:42 TS2339', 'arrays.js:7:44 TS2339']),
      `erased.${ext}:2:32 TS1361`,
      `erased.${ext}:3:39 TS1361`,
      `wrong.${ext}:1:24 TS2307`,
    ];
    const counts = await checkReceiverProject(t, sameNameReceivers(ext), diagnostics);
    assert.equal(counts.CALLS, 27);
    assert.equal(counts.REJECTED_CALLS, 6);
    assert.equal(counts.IMPORTS, 9);
    assert.equal(counts.USES, ext === 'ts' ? 14 : 15);
  });

  it(`resolves a receiver whose name matches its generic constraint in ${ext}`, async (t) => {
    const diagnostics =
      ext === 'ts'
        ? [
            'arrays.ts:2:64 TS2339',
            'arrays.ts:3:73 TS2339',
            'arrays.ts:4:71 TS2339',
            'hidden.ts:2:31 TS2304',
            'hidden.ts:3:30 TS2304',
            'names.ts:3:50 TS2339',
            'names.ts:4:67 TS2339',
            'names.ts:5:66 TS2339',
            'names.ts:6:53 TS2339',
            'names.ts:7:70 TS2339',
          ]
        : [
            'arrays.js:3:42 TS2339',
            'arrays.js:5:44 TS2339',
            'arrays.js:9:25 TS2339',
            'hidden.js:2:15 TS2304',
            'hidden.js:4:15 TS2304',
            'names.js:4:44 TS2339',
            'names.js:6:46 TS2339',
            'names.js:8:44 TS2339',
            'names.js:12:25 TS2339',
            'names.js:17:25 TS2339',
          ];
    const counts = await checkReceiverProject(t, constrainedReceivers(ext), diagnostics);
    assert.equal(counts.CALLS, 19);
    assert.equal(counts.REJECTED_CALLS, 8);
    assert.equal(counts.IMPORTS, 8);
    assert.equal(counts.USES, 22);
    assert.equal(counts.TYPE_PARAMETER_USES, 29);
    assert.equal(counts.CLASS_TYPE_PARAMETERS, 10);
  });
}
