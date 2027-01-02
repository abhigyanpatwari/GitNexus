import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const ext of ['ts', 'js']) {
  const base = 'base.' + ext;
  const app = 'app.' + ext;
  test('a private object preserves a constructor’s owner and class side in ' + app, async () => {
    const typed =
      ext === 'ts'
        ? `
export function query(arg: typeof groups.Key){ return arg.create().run() }
export function dynamic(groups: any){ return new groups.Key().run() }`
        : '';
    const source = `import { Factory as Original } from './base.js';
class Key { run(){return 0} }
const groups = { Key: Original };
const Alias = groups.Key;
export function make(){ return groups.Key.create().run() }
export function value(){ return new groups.Key().create().run() }
export function copied(){ class Original {run(){return 4}} return new Alias().run() }
export function assigned(){ const item = new groups.Key(); return item.run() }
export function direct(){ return new groups.Key().run() }
export function sibling(){ const Cls=groups.Key; return Cls.create().run() }${typed}`;
    const factory = `export class Product { run(){return 1} }
export class Instance { run(){return 2} }
export class Factory {
  static create(){return new Product()}
  create(){return new Instance()}
  run(){return 3}
}`;
    const fn = 'Function:' + app + ':';
    const cls = 'Class:' + base + ':';
    const method = 'Method:' + base + ':';
    const shared = method + 'Factory.create#0@4:2';
    const instance = method + 'Factory.create#0@5:2';
    const makers = ['make', 'sibling'];
    if (typed) makers.push('query');
    await assertCachedCalls({ [base]: factory, [app]: source }, [
      shared + ' -> ' + cls + 'Product',
      instance + ' -> ' + cls + 'Instance',
      ...makers.flatMap((name) => [
        fn + name + ' -> ' + shared,
        fn + name + ' -> ' + method + 'Product.run#0',
      ]),
      fn + 'value -> ' + cls + 'Factory',
      fn + 'value -> ' + instance,
      fn + 'value -> ' + method + 'Instance.run#0',
      ...['copied', 'assigned', 'direct'].flatMap((name) => [
        fn + name + ' -> ' + cls + 'Factory',
        fn + name + ' -> ' + method + 'Factory.run#0',
      ]),
    ]);
  });

  test(
    'writes, accessors, exports and erased annotations block literal inference in ' + app,
    async () => {
      const annotation =
        ext === 'ts' ? 'const box:any={Key:Other};' : '/** @type {any} */\nconst box={Key:Other};';
      const source = `class Key { run(){return 0} }
class Other { run(){return 1} }
const written={Key:Other};
if (Date.now() % 2) written.Key=Key;
const Saved=written.Key;
export function reassigned(){ return new Saved().run() }
const escaped={Key:Other};
export const alias=escaped;
const Taken=escaped.Key;
export function unknown(){ return new Taken().run() }
const fallback={Key:Other};
export function replace(copy=fallback){
  copy.Key=Key;
  const Updated=fallback.Key;
  return new Updated().run()
}
const access={Key:Other,get update(){if (Date.now() % 2) this.Key=Key;return 1}};
const change=access.update;
const After=access.Key;
export function getter(){ return new After().run() }
class Product { run(){return 4} }
class Replacement { run(){return 2} }
class Provider { static create(){return new Product()} }
class Changed { static create(){return new Replacement()} }
const copied={Key:Provider};
const Copy=copied.Key;
Copy.create=Changed.create;
export function fromCopy(){ return copied.Key.create() }
class Service { static create(){return new Product()} }
const passed={Key:Service};
Object.assign(passed.Key, { create: Changed.create });
export function fromArgument(){ return passed.Key.create() }
class Original { static create(){return new Product()} static stable(){return 5} run(){return 6} }
const registry={Key:Original};
const Alias=registry.Key;
Original.create=Changed.create;
export function changed(){ return registry.Key.create() }
export function aliasChanged(){ return Alias.create() }
export function chained(){ return Alias.create().run() }
export function assigned(){ const x=Alias.create(); return x.run() }
export function saved(){ return new Alias().run() }
export function stable(){ return registry.Key.stable() }
const key='create';
class Parent { static create(){return 7} }
class Child extends Parent { static [key](){return 8} }
const runtimeKey = Math.random() > 0.5 ? 'create' : 'other';
class DynamicChild extends Parent { static [runtimeKey](){return 10} }
const fallbackClass = {Key:DynamicChild};
export function ambiguous(){return fallbackClass.Key.create()}
function target(){ return 9 }
class Accessor { static get create(){return target} }
const dynamicKey={Key:Child};
const getterKey={Key:Accessor};
const Dynamic=dynamicKey.Key;
const Getter=getterKey.Key;
export function shadowed(){ return dynamicKey.Key.create() }
export function shadowedCopy(){ return Dynamic.create() }
export function accessor(){ return getterKey.Key.create() }
export function accessorCopy(){ return Getter.create() }
${annotation}
const Hidden=box.Key;
export function untyped(){ return new Hidden().run() }`;
      const fn = 'Function:' + app + ':';
      const method = 'Method:' + app + ':Original.';
      await assertCachedCalls({ [app]: source }, [
        ...['Original', 'Provider', 'Service'].map(
          (name) => 'Method:' + app + ':' + name + '.create#0 -> Class:' + app + ':Product',
        ),
        'Method:' + app + ':Changed.create#0 -> Class:' + app + ':Replacement',
        fn + 'saved -> Class:' + app + ':Original',
        fn + 'saved -> ' + method + 'run#0',
        fn + 'stable -> ' + method + 'stable#0',
        fn + 'shadowed -> Method:' + app + ':Child.create#0',
        fn + 'shadowedCopy -> Method:' + app + ':Child.create#0',
      ]);
    },
  );

  test(
    'a write to an imported class invalidates only its changed static member in ' + app,
    async () => {
      const other = 'other.' + ext;
      const stable = 'stable.' + ext;
      const update = 'update.' + ext;
      const declaration = `export class A {
  static create(){return 1}
  static stable(){return 2}
  run(){return 3}
}`;
      const replacement = 'class Replacement { static create(){return 4} }';
      const source = `import { A } from './base.js';
import { A as Other } from './other.js';
import { A as Stable } from './stable.js';
import { A as Assigned } from './assigned.js';
import './update.js';
const r={Key:A};
const Alias=r.Key;
const second={Key:Other};
const third={Key:Stable};
const mutated={Key:Assigned};
export function assigned(){return mutated.Key.create()}
export function changed(){return r.Key.create()}
export function copied(){return Alias.create()}
export function reassigned(){return second.Key.create()}
export function untouched(){return third.Key.create()}
export function sibling(){return r.Key.stable()}
export function construct(){return new Alias().run()}`;
      const fn = 'Function:' + app + ':';
      await assertCachedCalls(
        {
          [app]: source,
          [base]: declaration + '\n' + replacement + '\nA.create=Replacement.create;',
          [other]: declaration,
          [stable]: declaration,
          ['assigned.' + ext]:
            declaration + '\n' + replacement + '\nObject.assign(A, {create:Replacement.create});',
          [update]:
            "import {A as Target} from './other.js';\n" +
            replacement +
            '\nTarget.create=Replacement.create;',
        },
        [
          fn + 'untouched -> Method:' + stable + ':A.create#0',
          fn + 'sibling -> Method:' + base + ':A.stable#0',
          fn + 'construct -> Class:' + base + ':A',
          fn + 'construct -> Method:' + base + ':A.run#0',
        ],
      );
    },
  );
}
