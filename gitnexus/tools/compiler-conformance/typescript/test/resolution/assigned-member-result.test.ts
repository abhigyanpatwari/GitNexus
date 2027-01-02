import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const file of ['case.js', 'case.ts']) {
  test('an immutable factory result follows the selected method in ' + file, async () => {
    const typed = file.endsWith('.ts');
    const annotation = typed ? 'const value: Declared' : '/** @type {Declared} */\n  const value';
    const parameter = typed ? 'Factory: any' : 'Factory';
    const source = `class Static { run() { return 1; } }
class Instance { run() { return 2; } }
export class Factory {
  create() { return new Instance(); }
  static create() { return new Static(); }
}
class Declared { run() { return 4; } }
export function assigned() { const value = Factory.create(); return value.run(); }
export function made() { const value = new Factory().create(); return value.run(); }
export function annotated() {
  ${annotation} = Factory.create();
  return value.run();
}
export function reassigned() {
  let value;
  value = Factory.create();
  value = new Declared();
  return value.run();
}
export function instance() { const obj = new Factory(); const value = obj.create(); return value.run(); }
export function readOnly() { const value = Factory.create; return value.name; }
${typed ? '' : '/** @param {any} Factory */'}
export function dynamic(${parameter}) { const value = Factory.create(); return value.run(); }`;
    const local = 'Method:' + file + ':Factory.create#0@4:2';
    const shared = 'Method:' + file + ':Factory.create#0@5:2';
    const fn = 'Function:' + file + ':';
    await assertCachedCalls({ [file]: source }, [
      local + ' -> Class:' + file + ':Instance',
      shared + ' -> Class:' + file + ':Static',
      fn + 'assigned -> ' + shared,
      fn + 'assigned -> Method:' + file + ':Static.run#0',
      fn + 'annotated -> ' + shared,
      fn + 'annotated -> Method:' + file + ':Declared.run#0',
      fn + 'reassigned -> ' + shared,
      fn + 'reassigned -> Class:' + file + ':Declared',
      fn + 'reassigned -> Method:' + file + ':Declared.run#0',
      ...['made', 'instance'].flatMap((name) => [
        fn + name + ' -> Class:' + file + ':Factory',
        fn + name + ' -> ' + local,
        fn + name + ' -> Method:' + file + ':Instance.run#0',
      ]),
    ]);
  });
}

for (const extension of ['js', 'ts']) {
  test('a free factory requires one stable binding and class in .' + extension, async () => {
    const models = 'models.' + extension;
    const site = 'site.' + extension;
    const app = (name: string) => 'Function:' + site + ':' + name + ' -> ';
    const producer = (name: string) => 'Function:' + models + ':' + name;
    const ctor = 'Class:' + models + ':Product';
    const run = 'Method:' + models + ':Product.run#0';
    await assertCachedCalls(
      {
        [models]: `class Product { run() {} }
class Alternative { run() {} }
class Replacement { constructor() { return new Alternative(); } run() {} }
export function create() { return (new Product()); }
export function replace() { return new Replacement(); }
export function opaque(Product) { return new Product(); }
export function mutable() { return new Product(); }
export function setFactory(f) { mutable = f; }
export function independent() { let create = mutable; create = mutable; }`,
        [site]: `import { create as build, replace, opaque, mutable } from './models.js';
class Product { run() {} }
export function direct() { return build().run(); }
export function saved() { const result = build(); return result.run(); }
export function replaced() { return replace().run(); }
export function dynamic(ctor) { return opaque(ctor).run(); }
export function changed() { return mutable().run(); }`,
      },
      [
        producer('create') + ' -> ' + ctor,
        producer('mutable') + ' -> ' + ctor,
        producer('replace') + ' -> Class:' + models + ':Replacement',
        'Method:' + models + ':Replacement.constructor#0 -> Class:' + models + ':Alternative',
        app('direct') + producer('create'),
        app('direct') + run,
        app('saved') + producer('create'),
        app('saved') + run,
        app('replaced') + producer('replace'),
        app('dynamic') + producer('opaque'),
        app('changed') + producer('mutable'),
      ],
    );
  });
}

for (const extension of ['js', 'ts']) {
  test('keeps an uncalled writer separate from a live import in .' + extension, async () => {
    const source = 'function current() { return 1; }\nfunction next() { return 2; }\n';
    const exported = 'export ' + source + 'export function set() { current = next; }\n';
    const module = 'binding.' + extension;
    const site = 'use.' + extension;
    const call = 'Function:' + site + ':read -> Function:' + module + ':';
    const use =
      "import { current } from './binding.js';\nexport function read() { return current(); }";
    await assertCachedCalls({ [module]: exported, [site]: use }, [call + 'current']);
    await assertCachedCalls({ [module]: exported + 'set();', [site]: use }, [
      'File:' + module + ' -> Function:' + module + ':set',
    ]);
    await assertCachedCalls(
      {
        [module]: exported,
        [site]:
          "import { current, set as replace } from './binding.js';\nexport function read() { replace(); return current(); }",
      },
      [call + 'set'],
    );
    await assertCachedCalls({ [module]: exported + 'current = next;', [site]: use }, []);
  });
}
