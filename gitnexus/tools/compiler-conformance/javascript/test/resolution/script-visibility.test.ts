import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { useFixture } from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

// The checker resolves only the imported and lexical declarations. A unique
// spelling in a sibling module supplies neither a value nor a receiver type.
for (const extension of ['js', 'ts']) {
  it('retains the first var receiver across repeated declarations in .' + extension, async () => {
    const models = 'models.' + extension;
    const site = 'site.' + extension;
    const kept = 'Function:' + site + ':kept -> ';
    const opaque = 'Function:' + site + ':opaque -> ';
    await assertCachedCalls(
      {
        [models]: `export class First { run() {} }
export class Second { run() {} }
export class Decoy { run() {} }`,
        [site]: `import { First, Second } from './models.js';
export function kept() {
  var x = new First();
  x.run();
  { var x = new Second(); }
  x.run();
}
export function opaque(make) {
  var x = make();
  x.run();
  var x = new Second();
  x.run();
}`,
      },
      [
        kept + 'Class:' + models + ':First',
        kept + 'Class:' + models + ':Second',
        kept + 'Method:' + models + ':First.run#0',
        kept + 'Method:' + models + ':First.run#0',
        opaque + 'Class:' + models + ':Second',
      ],
    );
  });

  it('respects module and nested function ownership in .' + extension, async () => {
    const declarations = 'lib.' + extension;
    const calls = 'site.' + extension;
    const client = 'client.' + extension;
    const fn = (file: string, name: string) => 'Function:' + file + ':' + name;
    const use = fn(client, 'use') + ' -> ';
    const outer = fn(calls, 'outer');
    await assertCachedCalls(
      {
        [declarations]: `export class Resource { run() {} static load() {} }
export function read() {}
function helper() {}`,
        [calls]: `export function outer() { function local() {} local(); }
export function sibling() { local(); }
export function leaked() {
  read();
  helper();
  Resource.load();
  new Resource().run();
  const r = new Resource();
  r.run();
}`,
        [client]: `import { read as get, Resource } from './lib.js';
export function use() {
  get();
  Resource.load();
  const r = new Resource();
  r.run();
}`,
      },
      [
        outer + ' -> ' + outer + '.local@0:26',
        use + fn(declarations, 'read'),
        use + 'Class:' + declarations + ':Resource',
        use + 'Method:' + declarations + ':Resource.load#0',
        use + 'Method:' + declarations + ':Resource.run#0',
      ],
    );
  });
}

it('keeps script globals and require bindings, excluding nested declarations and modules', async () => {
  await assertCachedCalls(
    {
      'library.js':
        'function shared() {} class Widget { launch() {} } function nest(){ function local(){} }',
      'consumer.js': `function use() {
  shared();
  new Widget().launch();
  local();
  moduleLocal();
  nativeModule();
  registered();
}`,
      'worker.cjs': 'function moduleLocal() {}',
      'service.mjs': 'function nativeModule() {}',
      'registered.cjs': 'function registered() {} module.exports = { registered };',
      'client.cjs':
        "const { registered } = require('./registered.cjs'); function call() { registered(); }",
    },
    [
      'Function:consumer.js:use -> Function:library.js:shared',
      'Function:consumer.js:use -> Class:library.js:Widget',
      'Function:consumer.js:use -> Method:library.js:Widget.launch#0',
      'Function:client.cjs:call -> Function:registered.cjs:registered',
    ],
  );
});

const commonjs = { 'package.json': '{"type":"commonjs"}' };
const force = { 'tsconfig.json': '{"compilerOptions":{"allowJs":true,"moduleDetection":"force"}}' };
const legacy = {
  ...commonjs,
  'tsconfig.json':
    '{"compilerOptions":{"allowJs":true,"checkJs":true,"module":"esnext","moduleDetection":"legacy"}}',
};
for (const [host, config, shared] of [
  ['unconfigured CommonJS', commonjs, false],
  ['an ES module package', { 'package.json': '{"type":"module"}' }, false],
  ['forced modules', force, false],
  ['a compiler-selected legacy script', legacy, true],
] as const) {
  describe('JavaScript in ' + host, () => {
    const result = useFixture(
      'script-visibility',
      {
        ...config,
        'lib.js': 'function known() {} class Visible { run() {} static load() {} }',
        'site.js':
          'function use() { local(); known(); new Visible().run(); Visible.load(); } function local() {}',
      },
      { workerPoolSize: 1, skipDerivedGraphPhases: true },
    );
    it('requires a visible program binding for every cross-file call', () => {
      const calls = [...result().graph.iterRelationshipsByType('CALLS')];
      const expected = ['Function:site.js:local'];
      if (shared)
        expected.push(
          'Class:lib.js:Visible',
          'Function:lib.js:known',
          'Method:lib.js:Visible.load#0',
          'Method:lib.js:Visible.run#0',
        );
      assert.deepEqual(
        calls.map((edge) => edge.sourceId + ' -> ' + edge.targetId).sort(),
        expected.map((target) => 'Function:site.js:use -> ' + target).sort(),
      );
    });
  });
}
