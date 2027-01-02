import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const file of ['case.js', 'case.ts']) {
  test(
    'the selected inherited or parenthesized call supplies the receiver in ' + file,
    async () => {
      const override = file.endsWith('.ts')
        ? 'create(): Declared'
        : '/** @returns {Declared} */ create()';
      const staticOverride = file.endsWith('.ts')
        ? 'static create(): Declared'
        : '/** @returns {Declared} */ static create()';
      const cast = file.endsWith('.ts')
        ? '(Factory.create() as Declared)'
        : '(/** @type {Declared} */ (Factory.create()))';
      const castTop = file.endsWith('.ts')
        ? '(<Declared>Factory.create())'
        : '/** @type {Declared} */ (Factory.create())';
      const erased = file.endsWith('.ts')
        ? '(Factory.create() as any)'
        : '(/** @type {any} */ (Factory.create()))';
      const source = `class Static { run() { return 1; } }
class Instance { run() { return 2; } }
export class Factory {
  create() { return new Instance(); }
  static create() { return new Static(); }
}
class Child extends Factory {}
class Override extends Factory { ${override} { return new Declared(); } }
class Declared { run() { return 5; } }
export function inherited() { return Child.create().run(); }
export function inheritedValue() { return new Child().create().run(); }
export function override() { return new Override().create().run(); }
export function opposite() { return Override.create().run(); }
export function assignedParent() { const item = Child.create(); return item.run(); }
export function wrapped() { return (Factory.create()).run(); }
export function wrappedBoth() {
  return ((/* before */ (new Child()).create()
    /* after */)).run();
}
export function cast() { return ${cast}.run(); }
export function castTop() { return ${castTop}.run(); }
export function erased() { return ${erased}.run(); }
export function wrappedValue() { const c = new Child(); return (c.create()).run(); }
class OnlyStatic { static create() { return new Static(); } }
class AddInstance extends OnlyStatic { ${override} { return new Declared(); } }
class OnlyInstance { create() { return new Instance(); } }
class AddStatic extends OnlyInstance { ${staticOverride} { return new Declared(); } }
class Leaf extends AddStatic {}
export function inheritedStatic() { const item = AddInstance.create(); return item.run(); }
export function ownInstance() { return (new AddInstance().create()).run(); }
export function ownStatic() { return AddStatic.create().run(); }
export function inheritedInstance() { return new Leaf().create().run(); }`;
      const fn = 'Function:' + file + ':';
      const member = 'Method:' + file + ':';
      const cls = 'Class:' + file + ':';
      const local = member + 'Factory.create#0@4:2';
      const shared = member + 'Factory.create#0@5:2';
      await assertCachedCalls({ [file]: source }, [
        local + ' -> ' + cls + 'Instance',
        shared + ' -> ' + cls + 'Static',
        member + 'Override.create#0 -> ' + cls + 'Declared',
        ...['inherited', 'opposite', 'assignedParent', 'wrapped'].flatMap((name) => [
          fn + name + ' -> ' + shared,
          fn + name + ' -> ' + member + 'Static.run#0',
        ]),
        ...['inheritedValue', 'wrappedBoth', 'wrappedValue'].flatMap((name) => [
          fn + name + ' -> ' + cls + 'Child',
          fn + name + ' -> ' + local,
          fn + name + ' -> ' + member + 'Instance.run#0',
        ]),
        ...['cast', 'castTop'].flatMap((name) => [
          fn + name + ' -> ' + shared,
          fn + name + ' -> ' + member + 'Declared.run#0',
        ]),
        member + 'OnlyStatic.create#0 -> ' + cls + 'Static',
        member + 'OnlyInstance.create#0 -> ' + cls + 'Instance',
        member + 'AddStatic.create#0 -> ' + cls + 'Declared',
        member + 'AddInstance.create#0 -> ' + cls + 'Declared',
        fn + 'inheritedStatic -> ' + member + 'OnlyStatic.create#0',
        fn + 'inheritedStatic -> ' + member + 'Static.run#0',
        fn + 'ownInstance -> ' + cls + 'AddInstance',
        fn + 'ownInstance -> ' + member + 'AddInstance.create#0',
        fn + 'ownInstance -> ' + member + 'Declared.run#0',
        fn + 'ownStatic -> ' + member + 'AddStatic.create#0',
        fn + 'ownStatic -> ' + member + 'Declared.run#0',
        fn + 'inheritedInstance -> ' + cls + 'Leaf',
        fn + 'inheritedInstance -> ' + member + 'OnlyInstance.create#0',
        fn + 'inheritedInstance -> ' + member + 'Instance.run#0',
        fn + 'erased -> ' + shared,
        fn + 'override -> ' + cls + 'Override',
        fn + 'override -> ' + member + 'Override.create#0',
        fn + 'override -> ' + member + 'Declared.run#0',
      ]);
    },
  );
}

test('generic arguments preserve the instance side of a class imported under another name', async () => {
  const shared = 'Method:factory.ts:Parent.create#0@4:2';
  const instance = 'Method:factory.ts:Parent.create#0@5:2';
  await assertCachedCalls(
    {
      'app.ts': `import { Parent as Typed, Child } from './factory.js';
class Parent<T>{create(){return 0}}
class Value {run() { return 0; }}
export function typed(v: Typed<number>){ return v.create<string>().run() }
export function child(v: Child<Map<string, number>>){ return v.create<boolean>().run() }
export function factory(){ return Typed.create<string>().run() }
export function erased(v:any){ return v.create().run() }`,
      'factory.ts': `class Shared { run() { return 1; } }
class Value { run() { return 2; } }
export class Parent<T>{
  static create<U>(): Shared { return new Shared(); }
  create<U>(): Value { return new Value(); }
}
export class Child<T> extends Parent<T>{}`,
    },
    [
      shared + ' -> Class:factory.ts:Shared',
      instance + ' -> Class:factory.ts:Value',
      ...['typed', 'child'].flatMap((name) => [
        'Function:app.ts:' + name + ' -> ' + instance,
        'Function:app.ts:' + name + ' -> Method:factory.ts:Value.run#0',
      ]),
      'Function:app.ts:factory -> ' + shared,
      'Function:app.ts:factory -> Method:factory.ts:Shared.run#0',
    ],
  );
});

test('indexed and projected generic receivers preserve their declaration and method side', async () => {
  const kit = `class Instance { run() { return 1; } }
class Shared { run() { return 2; } }
export class Factory<T> {
  static create(): Shared { throw 0; }
  create(): Instance { throw 0; }
  check() { return 3; }
}
export class Child<T> extends Factory<T> {}
export type Registry = { one: Factory<number> };`;
  const app = `import {Factory as Unit, Child, Registry} from './kit.js';
import * as Kit from './kit.js';
class Factory<T> { check() { return 4; } }
class Instance { run() { return 5; } }
export function byTuple(v:[zero: 0, picked: Unit<number>]){ return v[1].check() }
export function byQualified(v:Kit.Factory<boolean>[]){ return v[0].check() }
export function byArray(v:Array<Child<boolean>>){ return v[0].check() }
export function byNamed(v:Unit<number>[]){ return v[0].check() }
export function byReadonly(v:readonly Unit<number>[]){ return v[0].check() }
export function byNested(v:Unit<{x:number}>[][]){ return v[0][0].check() }
export function byMember(v:Registry){ return v.one.check() }
export function byKey(v:Registry['one']){ return v.check() }
export function byInstance(v:Unit<number>[]){ return v[0].create().run() }
export function byProperty(v:Registry){ return v.one.create().run() }
export function byIndexed(v:Registry['one']){ return v.create().run() }
export function dynamic(v: any[]){ return v[0].check() }
export function either(v: (Unit<string> | Factory<number>)[]){ return v[0].check() }
export function byDotted(v: Kit . Factory<number>){ return v.check() }
export function byType(v: Kit.Factory<Kit.Child<number>>){ return v.check() }
export function local(v: Factory<Kit.Child<number>>){ return v.check() }`;
  const fn = 'Function:app.ts:';
  const method = 'Method:kit.ts:';
  await assertCachedCalls({ 'kit.ts': kit, 'app.ts': app }, [
    ...[
      'byTuple',
      'byQualified',
      'byArray',
      'byNamed',
      'byReadonly',
      'byNested',
      'byMember',
      'byKey',
      'byDotted',
      'byType',
    ].map((name) => fn + name + ' -> ' + method + 'Factory.check#0'),
    ...['byInstance', 'byProperty', 'byIndexed'].flatMap((name) => [
      fn + name + ' -> ' + method + 'Factory.create#0@5:2',
      fn + name + ' -> ' + method + 'Instance.run#0',
    ]),
    fn + 'local -> Method:app.ts:Factory.check#0',
  ]);
});
