import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compareProject } from '../../check.mjs';
import { writeFixtureRepo } from '../../../support/fixtures.js';
import { compilerReport } from '../../compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const ext of ['ts', 'js']) {
  test('distinguishes inherited instance and static factory results in ' + ext, async (t) => {
    const repo = await mkdtemp(join(tmpdir(), 'gitnexus-result-side-'));
    t.after(() => rm(repo, { recursive: true, force: true }));
    writeFixtureRepo(repo, {
      ['model.' + ext]: `class Data {save(){return 1}}
class Other {save(){return 2}}
class Base {
  run(){return new Data()}
  static run(){return new Other()}
}
export class Service extends Base {
  run(){return new Data()}
  static run(){return new Other()}
  self(){return this.run().save()}
  stored(){const value=this.run();return value.save()}
  parent(){return super.run().save()}
  static self(){return this.run().save()}
  static stored(){const value=this.run();return value.save()}
  static parent(){return super.run().save()}
  static make(){return new Service()}
}
export function local(){return Service.make().run().save()}`,
      ['use.' + ext]: `import {Service as Reader} from './model.js'
class Data {save(){return 3}}
class Other {save(){return 4}}
export function fresh(){return new Reader().run().save()}
export function stored(){const c=new Reader();return c.run().save()}
export function shared(){return Reader.run().save()}
export function factory(){return Reader.make().run().save()}`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          checkJs: true,
          allowJs: true,
          strict: true,
          noEmit: true,
          target: 'ES2022',
          module: 'ESNext',
          types: [],
        },
      }),
    });
    const { counts } = await compareProject(repo, { workerPoolSize: 1 });
    t.assert.equal(counts.CALLS, 31);
  });

  test('a delegated result retains its declaring class and method side in ' + ext, async (t) => {
    const models = 'models.' + ext;
    const caller = 'use.' + ext;
    const api = `const copy = 'read';
export class Row { save(){ return 1 } }
export class Item { save(){ return 2 } }
export class Service {
  fetch() { return this[copy]() }
  [copy]() { return new Row() }
  static fetch() { return this.read() }
  static read() { return new Item() }
  '[copy]'() { return new Item() }
}
export class Data {
  get() { return this.load() }
  ${ext === 'js' ? '/** @returns {Item} */\n  ' : ''}load()${ext === 'ts' ? ': Item' : ''} { return new Item() }
}`;
    const files = {
      [models]: api,
      [caller]: `import {Service as Reader,Data} from './models.js'
class Row { save(){ return 3 } }
class Item { save(){ return 4 } }
export function direct(){ const x = new Reader(); x.fetch().save() }
export function stored(){ const x = new Reader(); const row = x.fetch(); row.save() }
export function bracket(){ const x = new Reader(); x['fetch']().save() }
export function create(){ new Reader().fetch().save() }
export function bare(){ Reader.fetch().save() }
export function staticCopy(){ const y = Reader.fetch(); y.save() }
export function annotated(){ const x = new Data(); x.get().save() }
function other() { return new Item() }
export function sibling(){const x=new Reader(); const b=new Reader(); b.read=other; x.fetch().save()}`,
    };
    const repo = await mkdtemp(join(tmpdir(), 'gitnexus-delegated-'));
    t.after(() => rm(repo, { recursive: true, force: true }));
    const compilerOptions = {
      checkJs: true,
      allowJs: true,
      strict: true,
      noEmit: true,
      target: 'ES2022',
      module: 'ESNext',
      types: [],
    };
    writeFixtureRepo(repo, { ...files, 'tsconfig.json': JSON.stringify({ compilerOptions }) });
    const { counts } = await compareProject(repo, { workerPoolSize: 1 });
    // Two constructions in sibling have distinct sites and one published caller/target pair.
    t.assert.equal(counts.CALLS, 31);
    t.assert.equal(counts.FUNCTION_VALUES, 1);
    const method = 'Method:' + models + ':';
    const owner = 'Class:' + models + ':';
    const fn = 'Function:' + caller + ':';
    const instance = method + 'Service.fetch#0@5:2';
    const factory = method + 'Service.fetch#0@7:2';
    const read = method + 'Service.read#0@6:2';
    const shared = method + 'Service.read#0@8:2';
    const item = method + 'Item.save#0';
    await assertCachedCalls(files, [
      instance + ' -> ' + read,
      read + ' -> ' + owner + 'Row',
      factory + ' -> ' + shared,
      shared + ' -> ' + owner + 'Item',
      method + 'Service.[copy]#0 -> ' + owner + 'Item',
      method + 'Data.load#0 -> ' + owner + 'Item',
      method + 'Data.get#0 -> ' + method + 'Data.load#0',
      fn + 'annotated -> ' + owner + 'Data',
      fn + 'annotated -> ' + method + 'Data.get#0',
      fn + 'annotated -> ' + item,
      fn + 'other -> Class:' + caller + ':Item',
      ...['direct', 'bracket', 'create', 'stored', 'sibling'].flatMap((name) => [
        fn + name + ' -> ' + owner + 'Service',
        fn + name + ' -> ' + instance,
        fn + name + ' -> ' + method + 'Row.save#0',
      ]),
      ...['bare', 'staticCopy'].flatMap((name) => [
        fn + name + ' -> ' + factory,
        fn + name + ' -> ' + item,
      ]),
    ]);
  });
  test(
    'a replaced or overridden member cannot propagate the prior implementation in ' + ext,
    async () => {
      const file = 'model.' + ext;
      const fn = 'Function:' + file + ':';
      const method = 'Method:' + file + ':';
      const owner = 'Class:' + file + ':';
      const service = method + 'Original.run#0';
      const saved = method + 'Row.save#0';
      const checks = ['base', 'changed', 'alias', 'assign', 'block', 'copied', 'before', 'sibling'];
      await assertCachedCalls(
        {
          [file]: `class Row { save(){ return 1 } }
class Item { save(){ return 2 } }
function other(){ return new Item() }
const key = 'read';
class Original {
  read(){ return new Row() }
  run(){return this[key]()}
}
class Inherited extends Original {
  read(){ return new Item() }
}
class Swapped {
  static read() {return new Row()}
  static run(){return this[key]()}
}
Swapped.read = other;
export function written(){ Swapped.run().save() }
export function derived(){ const x=new Inherited(); x.run().save() }
export function base(){ const x=new Original(); x.run().save() }
export function changed(){const x=new Original(); x[key]=other; x.run().save()}
export function alias(){const x=new Original(); const a=x; a.read=other; x.run().save()}
export function assign(){const x=new Original(); Object.assign(x,{read:other}); x.run().save()}
export function block(){const x=new Original(); {x.read=other} x.run().save()}
export function copied(){const x=new Original(); const a=x; x.read=other; a.run().save()}
export function before(){const x=new Original(); x.run().save(); x.read=other; x.run().save()}
export function sibling(){const x=new Original(); const b=new Original(); b.read=other; x.run().save()}`,
        },
        [
          fn + 'other -> ' + owner + 'Item',
          method + 'Original.read#0 -> ' + owner + 'Row',
          method + 'Inherited.read#0 -> ' + owner + 'Item',
          method + 'Swapped.read#0 -> ' + owner + 'Row',
          service + ' -> ' + method + 'Original.read#0',
          fn + 'written -> ' + method + 'Swapped.run#0',
          fn + 'derived -> ' + owner + 'Inherited',
          fn + 'derived -> ' + service,
          ...checks.flatMap((name) => [
            fn + name + ' -> ' + service,
            fn + name + ' -> ' + owner + 'Original',
          ]),
          // Unlike method calls, repeated constructions share an aggregate edge.
          fn + 'before -> ' + service,
          ...['base', 'sibling', 'before'].map((name) => fn + name + ' -> ' + saved),
        ],
        ({ repoPath, usedWorkerPool }) => {
          if (usedWorkerPool && ext === 'ts') compilerReport(repoPath);
        },
      );
    },
  );
}

test('the selected static or instance method supplies the next receiver across imports', async () => {
  const shared = 'Method:models.ts:Portal.create#0@4:2';
  const local = 'Method:models.ts:Portal.create#0@5:2';
  await assertCachedCalls(
    {
      'models.ts': `export class Saved { run() { return 1; } }
export class Fresh { run() { return 2; } }
export class Portal {
  static create() { return new Saved(); }
  create() { return new Fresh(); }
}`,
      'use.ts': `import { Portal as Parent } from './models.js';
export function direct() { return Parent.create().run(); }
export function fromNew() { return new Parent().create().run(); }
export function parameter(C: typeof Parent) { return C.create().run(); }
export function value(object: Parent) { return object.create().run(); }
export function saved(C: typeof Parent) { const x = C.create(); return x.run(); }
export function fresh(object: Parent) { const x = object.create(); return x.run(); }
export function shadow(Parent: any) { return Parent.create().run(); }
export function dynamic(object: any) { return object.create().run(); }
class Other { create() { return new Fallback(); } }
class Fallback { run() { return 3; } }
export function ordinary(object: Other) { return object.create().run(); }`,
    },
    [
      shared + ' -> Class:models.ts:Saved',
      local + ' -> Class:models.ts:Fresh',
      'Function:use.ts:fromNew -> Class:models.ts:Portal',
      ...['direct', 'parameter', 'saved'].flatMap((name) => [
        'Function:use.ts:' + name + ' -> ' + shared,
        'Function:use.ts:' + name + ' -> Method:models.ts:Saved.run#0',
      ]),
      ...['fromNew', 'value', 'fresh'].flatMap((name) => [
        'Function:use.ts:' + name + ' -> ' + local,
        'Function:use.ts:' + name + ' -> Method:models.ts:Fresh.run#0',
      ]),
      'Function:use.ts:ordinary -> Method:use.ts:Other.create#0',
      'Function:use.ts:ordinary -> Method:use.ts:Fallback.run#0',
      'Method:use.ts:Other.create#0 -> Class:use.ts:Fallback',
    ],
  );
});

for (const service of ['lib.ts', 'lib.d.ts']) {
  test('an invalid ambient static call cannot supply the next receiver in ' + service, async () => {
    await assertCachedCalls(
      {
        [service]: `export declare class Item { read(): void; }
export declare class Owner { static make(key: string): Item; }
export declare class Decoy { static make(key: number): Decoy; read(): void; }`,
        'app.ts': `import { Owner as Factory, Decoy } from './lib.js';
export function direct() { return Factory.make('a').read(); }
export function saved() { const x = Factory.make('b'); return x.read(); }
export function wrong() { return Factory.make(1).read(); }
export function missing() { return Factory.make().read(); }
export function replaced(next: any) { Decoy.make = next; return Decoy.make(1).read(); }`,
      },
      ['direct', 'saved'].flatMap((name) => [
        'Function:app.ts:' + name + ' -> Method:' + service + ':Owner.make#1',
        'Function:app.ts:' + name + ' -> Method:' + service + ':Item.read#0',
      ]),
      ({ repoPath, usedWorkerPool }) => {
        if (usedWorkerPool) compilerReport(repoPath, ['app.ts:4:46 TS2345', 'app.ts:5:43 TS2554']);
      },
    );
  });
}

test('a JS class can declare its instance factory first', async () => {
  const local = 'Method:legacy.js:Factory.create#0@4:2';
  const shared = 'Method:legacy.js:Factory.create#0@5:2';
  await assertCachedCalls(
    {
      'legacy.js': `class Static { run() { return 1; } }
class Instance { run() { return 2; } }
export class Factory {
  create() { return new Instance(); }
  static create() { return new Static(); }
}
export function directJs() { return Factory.create().run(); }
export function instanceJs() { return new Factory().create().run(); }
export function localJs() { const factory = new Factory(); return factory.create().run(); }`,
    },
    [
      local + ' -> Class:legacy.js:Instance',
      shared + ' -> Class:legacy.js:Static',
      'Function:legacy.js:directJs -> ' + shared,
      'Function:legacy.js:directJs -> Method:legacy.js:Static.run#0',
      ...['instanceJs', 'localJs'].flatMap((name) => [
        'Function:legacy.js:' + name + ' -> Class:legacy.js:Factory',
        'Function:legacy.js:' + name + ' -> ' + local,
        'Function:legacy.js:' + name + ' -> Method:legacy.js:Instance.run#0',
      ]),
    ],
  );
});

test('a type parameter does not hide a concrete construction in a generic method', async () => {
  const make = 'Method:kit.ts:Factory.make#0@4:2';
  const build = 'Method:kit.ts:Factory.make#0@5:2';
  const typed = 'Method:kit.ts:Factory.typed#1';
  await assertCachedCalls(
    {
      'kit.ts': `class Product<T> { run() {return 1} }
class Shared { run(){return 2} }
export class Factory<T> {
  static make(){return new Shared()}
  make(){return new Product<T>()}
  typed<V>(v: V){return new Product<V>()}
}`,
      'use.ts': `import { Factory as Imported } from './kit.js';
class Product { run(){return 0} }
class Owner { value!: Imported<number> }
export function nested(v:Owner){return v.value.make().run()}
export function method(v:Imported<string>){return v.typed(1).run()}
export function saved(v:Imported<Product>){const x=v.make();return x.run()}
export function shared(){return Imported.make().run()}
export function dynamic(v:any){return v.make().run()}`,
    },
    [
      make + ' -> Class:kit.ts:Shared',
      build + ' -> Class:kit.ts:Product',
      typed + ' -> Class:kit.ts:Product',
      'Function:use.ts:shared -> ' + make,
      'Function:use.ts:shared -> Method:kit.ts:Shared.run#0',
      'Function:use.ts:method -> ' + typed,
      'Function:use.ts:nested -> ' + build,
      'Function:use.ts:saved -> ' + build,
      ...['method', 'nested', 'saved'].map(
        (name) => 'Function:use.ts:' + name + ' -> Method:kit.ts:Product.run#0',
      ),
    ],
  );
});

test('generic constructor names keep their value bindings through capture and replay', async () => {
  await assertCachedCalls(
    {
      'models.ts': `export class Item { constructor(public n: number) {} run() { return this.n } }
export class Other { run() { return 0 } }
export class Factory<Item> {
  make(n: number) { const Copy = Item; return new Copy(n) }
  typed(C: typeof Other) { return new C() }
}`,
      'use.ts': `import { Factory, Item, Other } from './models.js';
import type { Item as TypeOnly } from './models.js';
class Wrong { other() { return 0 } }
export function local<Item extends Other>() { return new Item(1).run() }
export function saved(v: Factory<Other>) { const x = v.make(2); return x.run() }
export function typed(v: Factory<Other>) { return v.typed(Other).run() }
export function invalid<Item extends Other>() { return new Item(false).run() }
export function missing<Missing extends Other>() { return new Missing().run() }
export function erased<TypeOnly extends Other>() { return new TypeOnly().run() }
export function dynamic<Item extends Other>(Item: any) { return new Item().run() }
export function wrong(v: Factory<Other>) { return v.make('two').run() }
export function wrongCount(v: Factory<Other>) { return v.make().run() }
export function wrongType(v: Factory<Other>) { return v.make<Other>(1).run() }
export function disjoint(v: Factory<Other>) { const x = v.typed(Wrong); return x.run() }
export function primitive(v: Factory<Other>) { return v.typed(1).run() }`,
    },
    [
      'Method:models.ts:Factory.make#1 -> Class:models.ts:Item',
      'Method:models.ts:Factory.typed#1 -> Class:models.ts:Other',
      'Function:use.ts:local -> Class:models.ts:Item',
      'Function:use.ts:local -> Method:models.ts:Item.run#0',
      'Function:use.ts:saved -> Method:models.ts:Factory.make#1',
      'Function:use.ts:saved -> Method:models.ts:Item.run#0',
      'Function:use.ts:typed -> Method:models.ts:Factory.typed#1',
      'Function:use.ts:typed -> Method:models.ts:Other.run#0',
    ],
  );
});

test('factory visibility belongs to the selected declaration including its class side', async () => {
  await assertCachedCalls(
    {
      'models.ts': `class A { run() { return 1 } }
class B { run() { return 2 } }
export class Factory {
  static make() { return new A() }
  private make() { const C = B; return new C() }
  protected create() { return new A() }
  local() { return this.make().run() }
}`,
      'use.ts': `import { Factory } from './models.js';
export function direct() { return Factory.make().run() }
export function privateCall(f: Factory) { const x = f.make(); return x.run() }
export function outside(f: Factory) { return f.create().run() }
export class Child extends Factory {
  inherited() { return super.create().run() }
  allowed(c: Child) { return c.create().run() }
  disallowed(f: Factory) { return f.create().run() }
  hidden() { return this.make().run() }
}`,
    },
    [
      'Method:models.ts:Factory.make#0@4:2 -> Class:models.ts:A',
      'Method:models.ts:Factory.make#0@5:2 -> Class:models.ts:B',
      'Method:models.ts:Factory.create#0 -> Class:models.ts:A',
      'Method:models.ts:Factory.local#0 -> Method:models.ts:Factory.make#0@5:2',
      'Method:models.ts:Factory.local#0 -> Method:models.ts:B.run#0',
      'Function:use.ts:direct -> Method:models.ts:Factory.make#0@4:2',
      'Function:use.ts:direct -> Method:models.ts:A.run#0',
      ...['inherited#0', 'allowed#1'].flatMap((name) => [
        'Method:use.ts:Child.' + name + ' -> Method:models.ts:Factory.create#0',
        'Method:use.ts:Child.' + name + ' -> Method:models.ts:A.run#0',
      ]),
    ],
  );
});

test('callable fields use the public signature for both the call and its result', async () => {
  await assertCachedCalls(
    {
      'service.ts': `class Item { save() {} }
class Other { save() {} }
export class Store {
  read = (keys: string[]): Item[] => [];
  pick: (keys: string[]) => Item[] = (): Other[] => [];
  cast = ((): Other[] => []) as (key: string) => Item[];
  load = async (key: string): Promise<Item> => { throw 1; };
  static read = (key: string): Other[] => [];
  plain = (key: string) => true;
}`,
      'app.ts': `import { Store } from './service.js';
class Item { save() {} }
class Other { save() {} }
export function direct(s: Store, keys: string[]) { s.read(keys)[0].save() }
export function saved(s: Store, keys: string[]) { const item = s.pick(keys)[0]; item.save() }
export function asserted(s: Store) { s.cast('a')[0].save() }
export async function awaited(s: Store) { (await s.load('a')).save() }
export function onClass() { Store.read('a')[0].save() }
export function plain(s: Store) { s.plain('a') }
export function scalar(s: Store, key: string) { s.read(key)[0].save() }
export function invalid(s: Store, key: string) { s.pick(key)[0].save() }
export function array(s: Store, keys: string[]) { s.cast(keys)[0].save() }
export async function wrong(s: Store) { (await s.load(1)).save() }
export function badStatic() { Store.read(42)[0].save() }
export function missing(s: Store) { s.pick()[0].save() }
export function badPlain(s: Store, n: number) { s.plain(n) }
export function alias() { const Parent = Store; Parent.read('a')[0].save() }`,
    },
    [
      'Function:app.ts:direct -> Method:service.ts:Store.read#1@4:2',
      'Function:app.ts:direct -> Method:service.ts:Item.save#0',
      'Function:app.ts:saved -> Method:service.ts:Store.pick',
      'Function:app.ts:saved -> Method:service.ts:Item.save#0',
      'Function:app.ts:asserted -> Method:service.ts:Store.cast',
      'Function:app.ts:asserted -> Method:service.ts:Item.save#0',
      'Function:app.ts:awaited -> Method:service.ts:Store.load',
      'Function:app.ts:awaited -> Method:service.ts:Item.save#0',
      'Function:app.ts:onClass -> Method:service.ts:Store.read#1@8:2',
      'Function:app.ts:onClass -> Method:service.ts:Other.save#0',
      'Function:app.ts:alias -> Method:service.ts:Store.read#1@8:2',
      'Function:app.ts:alias -> Method:service.ts:Other.save#0',
      'Function:app.ts:plain -> Method:service.ts:Store.plain',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:10:55 TS2345',
          'app.ts:11:56 TS2345',
          'app.ts:12:57 TS2345',
          'app.ts:13:54 TS2345',
          'app.ts:14:41 TS2345',
          'app.ts:15:38 TS2554',
          'app.ts:16:56 TS2345',
        ]);
    },
  );
});

test('optional fields require a guard on the callee before publishing a result', async () => {
  await assertCachedCalls(
    {
      'service.ts': `class Item { save() {} }
class Wrong { save() {} }
export class Store {
  optional?: (key: string) => Item[] = (): Wrong[] => [];
  maybe = (() => []) as ((key: string) => Item[]) | undefined;
  nullable: null | ((key: string) => Item[]) = () => [];
  static read?: (key: string) => Wrong[] = () => [];
  zero?: () => Item[] = () => [];
}
export class Child extends Store {}`,
      'app.ts': `import { Store, Child } from './service.js';
class Item { save() {} }
export function guarded(s: Store) { s.optional?.('a')[0].save() }
export function direct(s: Child) { if (s.optional) s.optional('a')[0].save() }
export function prior(s: Store) { if (!s.maybe) return; s.maybe('a')[0].save() }
export function compared(s: Store) { if (s.nullable !== null) s.nullable('a')[0].save() }
export function onClass() { Store.read?.('a')[0].save() }
export function bare(s: Store) { s.optional('a')[0].save() }
export function receiver(s: Store) { s?.optional('a')[0].save() }
export function wrong(s: Store) { s.maybe?.(1)[0].save() }
export function partial(s: Store) { if (s.nullable !== undefined) s.nullable('a')[0].save() }
export function other(s: Store, t: Store) { if (s.optional) t.optional('a')[0].save() }
export function unguarded() { Store.read('a')[0].save() }
export function noArgs(s: Store) { s.zero?.()[0].save() }
export function absent(s: Store) { s.zero()[0].save() }
export function grouped(s: Store) { (s.optional?.('a'))?.[0].save() }
export function afterGroup(s: Store) { (s.optional?.('a'))[0].save() }
export function afterIndex(s: Store) { (s.optional?.('a')[0]).save() }
export function cleared(s: Store) { s.optional = undefined; s.optional?.('a')[0].save() }
export function removed(s: Store) { delete s.optional; s.optional?.('a')[0].save() }
export function callable(s: Store) { if (typeof s.optional === 'function') s.optional('a')[0].save() }
export function wrongCheck(s: Store) { if (typeof s.optional !== 'function') s.optional('a')[0].save() }
export function branch(s: Store) {
  if (s.optional) {
    s.optional('a')[0].save();
    delete s.optional;
    s.optional?.('a')[0].save();
  }
}`,
    },
    [
      'Function:app.ts:guarded -> Method:service.ts:Store.optional',
      'Function:app.ts:guarded -> Method:service.ts:Item.save#0',
      'Function:app.ts:direct -> Method:service.ts:Store.optional',
      'Function:app.ts:direct -> Method:service.ts:Item.save#0',
      'Function:app.ts:prior -> Method:service.ts:Store.maybe',
      'Function:app.ts:prior -> Method:service.ts:Item.save#0',
      'Function:app.ts:compared -> Method:service.ts:Store.nullable',
      'Function:app.ts:compared -> Method:service.ts:Item.save#0',
      'Function:app.ts:onClass -> Method:service.ts:Store.read',
      'Function:app.ts:onClass -> Method:service.ts:Wrong.save#0',
      'Function:app.ts:noArgs -> Method:service.ts:Store.zero',
      'Function:app.ts:noArgs -> Method:service.ts:Item.save#0',
      'Function:app.ts:grouped -> Method:service.ts:Store.optional',
      'Function:app.ts:grouped -> Method:service.ts:Item.save#0',
      'Function:app.ts:afterGroup -> Method:service.ts:Store.optional',
      'Function:app.ts:afterIndex -> Method:service.ts:Store.optional',
      'Function:app.ts:callable -> Method:service.ts:Store.optional',
      'Function:app.ts:callable -> Method:service.ts:Item.save#0',
      'Function:app.ts:branch -> Method:service.ts:Store.optional',
      'Function:app.ts:branch -> Method:service.ts:Item.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:8:33 TS2722',
          'app.ts:9:37 TS2722',
          'app.ts:10:44 TS2345',
          'app.ts:11:66 TS2721',
          'app.ts:12:60 TS2722',
          'app.ts:13:30 TS2722',
          'app.ts:15:35 TS2722',
          'app.ts:17:39 TS2532',
          'app.ts:18:39 TS2532',
          'app.ts:19:62 TS2349',
          'app.ts:20:57 TS2349',
          'app.ts:22:77 TS2722',
          'app.ts:27:6 TS2349',
        ]);
    },
  );
});

test('an optional call cannot restore an absent field or publish its result', async () => {
  await assertCachedCalls(
    {
      'service.ts': `class Item { save() {} }
export class Store {
  optional?: (key: string) => Item[] = () => [];
  zero?: () => Item[] = () => [];
}`,
      'app.ts': `import { Store } from './service.js';
class Item { save() {} }
export function present(s: Store) { if (s.optional) s.optional?.('a')[0].save() }
export function prior(s: Store) { if (!s.optional) return; s.optional?.('a')[0].save() }
export function other(s: Store, t: Store) { if (!s.optional) t.optional?.('a')[0].save() }
export function different(s: Store, t: Store) {
  delete s.optional;
  const item = t.optional?.('a')[0];
  item?.save();
}
export function absent(s: Store) { if (!s.optional) s.optional?.('a')[0].save() }
export function empty(s: Store) { if (s.optional === undefined) s.optional?.('a')[0].save() }
export function exit(s: Store) { if (s.optional) return; s.optional?.('a')[0].save() }
export function otherwise(s: Store) { if (s.optional) {} else s.optional?.('a')[0].save() }
export function cleared(s: Store) { s.optional = undefined; const x = s.optional?.('a')[0]; x?.save() }
export function deleted(s: Store) { delete s.optional; const x = (s.optional)?.('a')[0]; x?.save() }
export function short(s: Store) { s.optional || s.optional?.('a')[0].save() }
export function ternary(s: Store) { return s.optional ? [] : s.optional?.('a')[0].save() }
export function zero(s: Store) { if (!s.zero) s.zero?.()[0].save() }
export function skipped(s: Store) { s.optional = undefined; const x = 1; s.optional?.('a')[0].save() }
export function typed(s: Store) { if (typeof s.optional !== 'function') s.optional?.('a')[0].save() }
export function fallback(s: Store) { s.optional ?? s.optional?.('a')[0].save() }
export function literal(s: Store) { if (s['optional']) s.optional('a')[0].save() }
export function accessed(s: Store) { if (s.optional) s['optional']('a')[0].save() }
export function indexed(s: Store) { if (!s['optional']) s.optional?.('a')[0].save() }
export function removed(s: Store) { delete s.optional; s['optional']?.('a')[0].save() }
export function unknown(s: Store, key: 'optional' | 'zero') { if (s[key]) s.optional('a')[0].save() }
export function shadow(s: Store, undefined: (key: string) => Item[]) {
  if (s.optional === undefined) s.optional?.('a')[0].save();
}
export function replaced(s: Store, t: Store) {
  delete s.optional;
  const first = (s = t), item = s.optional?.('a')[0];
  item?.save();
}`,
    },
    [
      'Function:app.ts:present -> Method:service.ts:Store.optional',
      'Function:app.ts:present -> Method:service.ts:Item.save#0',
      'Function:app.ts:prior -> Method:service.ts:Store.optional',
      'Function:app.ts:prior -> Method:service.ts:Item.save#0',
      'Function:app.ts:other -> Method:service.ts:Store.optional',
      'Function:app.ts:other -> Method:service.ts:Item.save#0',
      'Function:app.ts:different -> Method:service.ts:Store.optional',
      'Function:app.ts:different -> Method:service.ts:Item.save#0',
      'Function:app.ts:literal -> Method:service.ts:Store.optional',
      'Function:app.ts:literal -> Method:service.ts:Item.save#0',
      'Function:app.ts:accessed -> Method:service.ts:Store.optional',
      'Function:app.ts:accessed -> Method:service.ts:Item.save#0',
      'Function:app.ts:shadow -> Method:service.ts:Store.optional',
      'Function:app.ts:shadow -> Method:service.ts:Item.save#0',
      'Function:app.ts:replaced -> Method:service.ts:Store.optional',
      'Function:app.ts:replaced -> Method:service.ts:Item.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:11:54 TS2349',
          'app.ts:12:66 TS2349',
          'app.ts:13:59 TS2349',
          'app.ts:14:64 TS2349',
          'app.ts:15:72 TS2349',
          'app.ts:16:65 TS2349',
          'app.ts:17:50 TS2349',
          'app.ts:18:63 TS2349',
          'app.ts:19:48 TS2349',
          'app.ts:20:75 TS2349',
          'app.ts:21:74 TS2349',
          'app.ts:22:53 TS2349',
          'app.ts:25:58 TS2349',
          'app.ts:26:55 TS2349',
          'app.ts:27:74 TS2722',
        ]);
    },
  );
});

test('a class argument must provide the required constructor and instance methods', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Expected { constructor() {} run() { return 1 } }
class Static { static run() { return 2 } }
class Field { run = 1 }
class Text { run() { return 'x' } }
class Private { private constructor() {} run() { return 1 } }
class Required { constructor(n: number) {} run() { return 1 } }
abstract class Abstract { run() { return 1 } }
class Arity { run(s: string) { return 1 } }
class Valid { run() { return 2 } }
class Factory { make(C: typeof Expected) { return new C() } }
export function wrongSide(f: Factory) { return f.make(Static).run() }
export function wrongKind(f: Factory) { return f.make(Field).run() }
export function wrongReturn(f: Factory) { return f.make(Text).run() }
export function hidden(f: Factory) { return f.make(Private).run() }
export function required(f: Factory) { return f.make(Required).run() }
export function abstract(f: Factory) { return f.make(Abstract).run() }
export function needs(f: Factory) { return f.make(Arity).run() }
export function valid(f: Factory) { return f.make(Valid).run() }`,
    },
    [
      'Method:app.ts:Factory.make#1 -> Class:app.ts:Expected',
      'Function:app.ts:valid -> Method:app.ts:Factory.make#1',
      'Function:app.ts:valid -> Method:app.ts:Expected.run#0',
    ],
  );
});

test('a rejected type argument or overload cannot produce a constructed receiver', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class A<T extends string, N extends number = number> { run() { return 1 } }
class B { constructor(n: 1); constructor(n: number) {} run() { return 2 } }
class Factory {
  wrong() { return new A<((/* nested */ number))>() }
  shape() { return new A<object>() }
  top() { return new A<unknown>() }
  neg() { return new A<-2>() }
  excess() { return new A<string, 1, 2>() }
  literal() { const C = B; return new C(2) }
  correct() { return new A<'ok'>() }
}
export function bad(f: Factory) { return f.wrong().run() }
export function many(f: Factory) { return f.excess().run() }
export function literal(f: Factory) { return f.literal().run() }
export function valid(f: Factory) { return f.correct().run() }
export function object(f: Factory) { return f.shape().run() }
export function top(f: Factory) { return f.top().run() }
export function negative(f: Factory) { return f.neg().run() }
export function nested() { return new A<(number)>().run() }
export function signed() { return new A<-1n>().run() }
export function wrongShape() { return new A<object>().run() }
export function rejected() { return new B(2).run() }
export function constraint() { return new A<'ok', boolean>().run() }
export function allowed() { return new B(1).run() }`,
    },
    [
      'Method:app.ts:Factory.correct#0 -> Class:app.ts:A',
      'Function:app.ts:bad -> Method:app.ts:Factory.wrong#0',
      'Function:app.ts:object -> Method:app.ts:Factory.shape#0',
      'Function:app.ts:top -> Method:app.ts:Factory.top#0',
      'Function:app.ts:negative -> Method:app.ts:Factory.neg#0',
      'Function:app.ts:many -> Method:app.ts:Factory.excess#0',
      'Function:app.ts:literal -> Method:app.ts:Factory.literal#0',
      'Function:app.ts:valid -> Method:app.ts:Factory.correct#0',
      'Function:app.ts:valid -> Method:app.ts:A.run#0',
      'Function:app.ts:allowed -> Class:app.ts:B',
      'Function:app.ts:allowed -> Method:app.ts:B.run#0',
    ],
  );
});

test('a method returning this follows the instance only after a valid invocation', async () => {
  await assertCachedCalls(
    {
      'models.ts': `export class Base {
  step(): this { return this; }
  withNumber(n: number): this { return this; }
  protected hidden(): this { return this; }
  run() {}
}
export class Child extends Base { override run() {} }
export class Other { run() {} }`,
      'app.ts': `import { Base, Child as Target, Other } from './models.js';
class Child { run() {} }
export function good(x: Target) { const y = x.withNumber(1); return y.run(); }
export function inherited(x: Target) { if (x instanceof Base) return x.step().run(); }
export function illTyped(x: Target) { return x.withNumber("bad").run(); }
export function invalid(x: Target) { const y = x.step(1); return y.run(); }
export function extra(x: Target) { return x.step<Other>().run(); }
export function inaccessible(x: Target) { return x.hidden().run(); }
export function invalidNew() { return new Target(0).step().run(); }
export function staticAlias() { const C = Target; return C.step().run(); }
export function ambiguous(x: Target | Other) { return x.step().run(); }
export function dynamic(x: any) { return x.step().run(); }`,
    },
    [
      'Function:app.ts:good -> Method:models.ts:Base.withNumber#1',
      'Function:app.ts:good -> Method:models.ts:Child.run#0',
      'Function:app.ts:inherited -> Method:models.ts:Base.step#0',
      'Function:app.ts:inherited -> Method:models.ts:Child.run#0',
    ],
  );
});

test('indexed and awaited this results select the concrete receiver on replay', async () => {
  const base = 'Method:models.ts:Base.';
  const run = 'Method:models.ts:Child.run#0';
  await assertCachedCalls(
    {
      'models.ts': `
        export class Base {
          one(): this[] { return [this]; }
          matrix(): this[][] { return [[this]]; }
          keyed(n: number): this[] { return [this]; }
          async ready(): Promise<this> { return this; }
          async open(n: number): Promise<this> { return this; }
          run() {}
        }
        export class Child extends Base { override run() {} }
        export class Decoy { run() {} }
      `,
      'app.ts': `
        import { Child as Source } from './models.js';
        class Child { run() {} }
        export function made() { return new Source().one()[0].run(); }
        export function saved(x: Source) { const a = x.one()[0]; a.run(); }
        export function nested(x: Source, i: number) { x.matrix()[i][0].run(); }
        export function grouped(x: Source) { (x.one())[0].run(); }
        export async function direct(x: Source) { (await x.ready()).run(); }
        export async function stored(x: Source) { const a = await x.ready(); a.run(); }
        export function invalidIndex(x: Source) { x.one()[false].run(); }
        export function missingIndex(x: Source) { x.one().run(); }
        export function rejected(x: Source) { x.keyed('bad')[0].run(); }
        export async function rejectedWait(x: Source) { (await x.open()).run(); }
        export function missingWait(x: Source) { x.ready().run(); }
      `,
    },
    [
      'Function:app.ts:made -> Class:models.ts:Child',
      'Function:app.ts:made -> ' + base + 'one#0',
      'Function:app.ts:made -> ' + run,
      'Function:app.ts:saved -> ' + base + 'one#0',
      'Function:app.ts:saved -> ' + run,
      'Function:app.ts:nested -> ' + base + 'matrix#0',
      'Function:app.ts:nested -> ' + run,
      'Function:app.ts:grouped -> ' + base + 'one#0',
      'Function:app.ts:grouped -> ' + run,
      'Function:app.ts:direct -> ' + base + 'ready#0',
      'Function:app.ts:direct -> ' + run,
      'Function:app.ts:stored -> ' + base + 'ready#0',
      'Function:app.ts:stored -> ' + run,
      'Function:app.ts:invalidIndex -> ' + base + 'one#0',
      'Function:app.ts:missingIndex -> ' + base + 'one#0',
      'Function:app.ts:missingWait -> ' + base + 'ready#0',
    ],
  );
});

for (const ext of ['js', 'ts']) {
  test('an imported constructor proves the factory result on replay in ' + ext, async () => {
    const owner = 'owner.' + ext;
    const maker = 'maker.' + ext;
    const app = 'app.' + ext;
    const caller = 'Function:' + app + ':';
    const factory = 'Function:' + maker + ':';
    const create = 'Method:' + maker + ':Factory.create#0';
    const open = 'Method:' + maker + ':Factory.open#0';
    const constructed = ' -> Class:' + owner + ':Entry';
    const run = ' -> Method:' + owner + ':Entry.run#0';
    await assertCachedCalls(
      {
        [owner]: `export class Entry { run() { return 1; } }
export class Other { run() { return 2; } }
export class Replaced { constructor() { return new Other(); } run() { return 3; } }`,
        [maker]: `import { Entry as Product, Replaced } from './owner.js';
export function make() { return new Product(); }
export class Factory {
  create() { return new Product(); }
  static open() { return new Product(); }
}
export function unsafe() { return new Replaced(); }
export function shadow(Product) { return new Product(); }`,
        [app]: `import { make, Factory, unsafe, shadow } from './maker.js';
class Product { run() { return -1; } }
class Entry { run() { return -2; } }
export function direct() { return make().run(); }
export function saved() { const e = make(); return e.run(); }
export function member() { return new Factory().create().run(); }
export function viaClass() { return Factory.open().run(); }
export function changed() { return unsafe().run(); }
export function unknown(value) { return shadow(value).run(); }`,
      },
      [
        caller + 'direct -> ' + factory + 'make',
        caller + 'direct' + run,
        caller + 'saved -> ' + factory + 'make',
        caller + 'saved' + run,
        caller + 'member -> Class:' + maker + ':Factory',
        caller + 'member -> ' + create,
        caller + 'member' + run,
        caller + 'viaClass -> ' + open,
        caller + 'viaClass' + run,
        caller + 'changed -> ' + factory + 'unsafe',
        caller + 'unknown -> ' + factory + 'shadow',
        factory + 'make' + constructed,
        create + constructed,
        open + constructed,
        factory + 'unsafe -> Class:' + owner + ':Replaced',
        'Method:' + owner + ':Replaced.constructor#0 -> Class:' + owner + ':Other',
      ],
    );
  });
}

test('an escaped generic construction retains the parameter count and constraints', async () => {
  await assertCachedCalls(
    {
      'factory.ts': String.raw`class Box<\u0054> { run() {} }
class Direct<T> { run() {} }
class Alt<\u{0058} extends string> { run() {} }
export class Maker {
  direct() { return new Direct<string>(); }
  escaped() { return new Box<string>(); }
  codePoint() { return new Alt<string>(); }
  excess() { return new Box<string, number>(); }
  invalid() { return new Alt<number>(); }
}
export function a(m: Maker) { m.direct().run(); }
export function b(m: Maker) { m.escaped().run(); }
export function c(m: Maker) { m.codePoint().run(); }
export function d(m: Maker) { m.excess().run(); }
export function e(m: Maker) { m.invalid().run(); }`,
    },
    [
      'Function:factory.ts:a -> Method:factory.ts:Maker.direct#0',
      'Function:factory.ts:a -> Method:factory.ts:Direct.run#0',
      'Function:factory.ts:b -> Method:factory.ts:Maker.escaped#0',
      'Function:factory.ts:b -> Method:factory.ts:Box.run#0',
      'Function:factory.ts:c -> Method:factory.ts:Maker.codePoint#0',
      'Function:factory.ts:c -> Method:factory.ts:Alt.run#0',
      'Function:factory.ts:d -> Method:factory.ts:Maker.excess#0',
      'Function:factory.ts:e -> Method:factory.ts:Maker.invalid#0',
      'Method:factory.ts:Maker.direct#0 -> Class:factory.ts:Direct',
      'Method:factory.ts:Maker.escaped#0 -> Class:factory.ts:Box',
      'Method:factory.ts:Maker.codePoint#0 -> Class:factory.ts:Alt',
    ],
  );
});

test('rejected method calls cannot supply a receiver through a chain or saved result', async () => {
  await assertCachedCalls(
    {
      'models.ts': `export class User { save() {} next(): User { return this; } }
export class Store<T extends User> {
  get(key: string): User { return new User(); }
  value(key: string): T { throw new Error(); }
  run(value: void): User { return new User(); }
  none(): User { return new User(); }
}
export class Child extends Store<User> {}
export class Decoy {
  values(n: number): User { throw new Error(); }
  entries(k: string): User { throw new Error(); }
}`,
      'use.ts': `import { Child, Store, User } from './models.js';
export function good(s: Store<User>, key: string) { s.get(key).next().save(); }
export function saved(s: Store<User>) { const user = s.value('k'); user.save(); }
export function missing(s: Store<User>) { s.get().next().save(); }
export function wrong(s: Store<User>) { s.get(3).save(); }
export function typed(s: Store<User>, key: number) { const user = s.get(key); user.save(); }
export function bound(s: Store<User>) { s.value(3).save(); }
export function alone(s: Store<User>) { s.get(3); }
export function omitted(s: Store<User>) { s.run().save(); }
export function inherited(c: Child) { const u = c.run(); u.save(); }
export function extra(c: Child) { const u = c.none(3); u.save(); }
export function items(h: { users: User[] }) {
  for (const user of h.users.values()) user.save();
  for (const [, user] of h.users.entries()) user.save();
}`,
    },
    [
      'Function:use.ts:good -> Method:models.ts:Store.get#1',
      'Function:use.ts:good -> Method:models.ts:User.next#0',
      'Function:use.ts:good -> Method:models.ts:User.save#0',
      'Function:use.ts:inherited -> Method:models.ts:Store.run#1',
      'Function:use.ts:inherited -> Method:models.ts:User.save#0',
      'Function:use.ts:items -> Method:models.ts:User.save#0',
      'Function:use.ts:items -> Method:models.ts:User.save#0',
      'Function:use.ts:omitted -> Method:models.ts:Store.run#1',
      'Function:use.ts:omitted -> Method:models.ts:User.save#0',
      'Function:use.ts:saved -> Method:models.ts:Store.value#1',
      'Function:use.ts:saved -> Method:models.ts:User.save#0',
      'Method:models.ts:Store.get#1 -> Class:models.ts:User',
      'Method:models.ts:Store.none#0 -> Class:models.ts:User',
      'Method:models.ts:Store.run#1 -> Class:models.ts:User',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'use.ts:11:51 TS2554',
          'use.ts:4:44 TS2554',
          'use.ts:5:46 TS2345',
          'use.ts:6:72 TS2345',
          'use.ts:7:48 TS2345',
          'use.ts:8:46 TS2345',
        ]);
    },
  );
});

test('single method signatures validate the argument before projecting their results', async () => {
  await assertCachedCalls(
    {
      'service.ts': `type Name = string;
class Item { save() {} }
export interface Store {
  list(key: Name): Item[];
  load(key: Name): Promise<Item>;
  generic<T extends Name>(key: T): Item[];
}
export declare class Catalog {
  bucket(keys: string[]): Item[];
}`,
      'app.ts': `import type { Store, Catalog } from './service.js';
type Name = number;
class Item { save() {} }
export function indexed(s: Store, key: string) { s.list(key)[0].save() }
export async function awaited(s: Store) { (await s.load('a')).save() }
export function saved(s: Catalog, keys: string[]) { const item = s.bucket(keys)[0]; item.save() }
export function wrong(s: Store, key: Name) { s.list(key)[0].save() }
export async function numeric(s: Store) { (await s.load(1)).save() }
export function scalar(s: Catalog, key: string) { const item = s.bucket(key)[0]; item.save() }
export function missing(s: Store) { s.list()[0].save() }
export function generic(s: Store, key: string) { s.generic<string>(key)[0].save() }`,
    },
    [
      'Function:app.ts:indexed -> Method:service.ts:Store.list#1',
      'Function:app.ts:indexed -> Method:service.ts:Item.save#0',
      'Function:app.ts:awaited -> Method:service.ts:Store.load#1',
      'Function:app.ts:awaited -> Method:service.ts:Item.save#0',
      'Function:app.ts:saved -> Method:service.ts:Catalog.bucket#1',
      'Function:app.ts:saved -> Method:service.ts:Item.save#0',
      'Function:app.ts:generic -> Method:service.ts:Store.generic#1',
      'Function:app.ts:generic -> Method:service.ts:Item.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:7:52 TS2345',
          'app.ts:8:56 TS2345',
          'app.ts:9:72 TS2345',
          'app.ts:10:38 TS2554',
        ]);
    },
  );
});

test('index and await use the selected call and keep the delivered declaration', async () => {
  await assertCachedCalls(
    {
      'payload.ts': `class Hidden { save() {} }
export class Then { then(done: (item: Hidden) => void) {} }`,
      'service.ts': `import { Then } from './payload.js';
class Hidden { save() {} }
export class Store {
  load(key: string): Promise<Then> { throw new Error(); }
  fetch(key: string): Promise<Hidden> { throw new Error(); }
  list(key: string): Hidden[] { return []; }
}`,
      'app.ts': `import { Store } from './service.js';
class Hidden { save() {} }
export async function delivered(s: Store) { (await s.load('ok')).save(); }
export async function plain(s: Store) { (await s.fetch('ok')).save(); }
export function indexed(s: Store) { s.list('ok')[0].save(); }
export async function invalid(s: Store) { (await s.load(2)).save(); }
export async function missing(s: Store) { (await s.fetch()).save(); }
export function wrong(s: Store, key: number) { s.list(key)[0].save(); }`,
    },
    [
      'Function:app.ts:delivered -> Method:service.ts:Store.load#1',
      'Function:app.ts:delivered -> Method:payload.ts:Hidden.save#0',
      'Function:app.ts:plain -> Method:service.ts:Store.fetch#1',
      'Function:app.ts:plain -> Method:service.ts:Hidden.save#0',
      'Function:app.ts:indexed -> Method:service.ts:Store.list#1',
      'Function:app.ts:indexed -> Method:service.ts:Hidden.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:6:56 TS2345',
          'app.ts:7:51 TS2554',
          'app.ts:8:54 TS2345',
        ]);
    },
  );
});

test('saved indices use the selected method and distinguish private result declarations', async () => {
  const service = `class Hidden { save() {} }
class Other { save() {} }
export class Store {
  list(key: string): Hidden[] { return []; }
  tuple(key: string): [Other, Hidden] { throw new Error(); }
  matrix(key: string): Hidden[][] { return []; }
  fixed(key: string): readonly Other[] { return []; }
  read(): Hidden[] { return []; }
  static rows(): Other[] { return []; }
  choices(): [Hidden[]?] { return []; }
}`;

  await assertCachedCalls(
    {
      'service.ts': service,
      'app.ts': `import { Store } from './service.js';
class Hidden { save() {} }
class Other { save() {} }
export function saved(s: Store, key: string) { const x = s.list(key)[0]; x.save() }
export function literal(s: Store) { const x = s.list('k')[1]; x.save() }
export function tuple(s: Store) { const x = s.tuple('k')[0]; x.save() }
export function position(s: Store) { const x = s.tuple('k')[1]; x.save() }
export function nested(s: Store) { const x = s.matrix('k')[0][1]; x.save() }
export function frozen(s: Store) { const x = s.fixed('k')[0]; x.save() }
export function dynamic(s: Store, i: number) { const x = s.list('k')[i]; x.save() }
export function staticList() { const x = Store.rows()[0]; x.save() }
export function zero(s: Store) { const x = s.read()[0]; x.save() }`,
    },
    [
      'Function:app.ts:saved -> Method:service.ts:Store.list#1',
      'Function:app.ts:saved -> Method:service.ts:Hidden.save#0',
      'Function:app.ts:literal -> Method:service.ts:Store.list#1',
      'Function:app.ts:literal -> Method:service.ts:Hidden.save#0',
      'Function:app.ts:tuple -> Method:service.ts:Store.tuple#1',
      'Function:app.ts:tuple -> Method:service.ts:Other.save#0',
      'Function:app.ts:position -> Method:service.ts:Store.tuple#1',
      'Function:app.ts:position -> Method:service.ts:Hidden.save#0',
      'Function:app.ts:nested -> Method:service.ts:Store.matrix#1',
      'Function:app.ts:nested -> Method:service.ts:Hidden.save#0',
      'Function:app.ts:frozen -> Method:service.ts:Store.fixed#1',
      'Function:app.ts:frozen -> Method:service.ts:Other.save#0',
      'Function:app.ts:dynamic -> Method:service.ts:Store.list#1',
      'Function:app.ts:dynamic -> Method:service.ts:Hidden.save#0',
      'Function:app.ts:staticList -> Method:service.ts:Store.rows#0',
      'Function:app.ts:staticList -> Method:service.ts:Other.save#0',
      'Function:app.ts:zero -> Method:service.ts:Store.read#0',
      'Function:app.ts:zero -> Method:service.ts:Hidden.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) compilerReport(repoPath, []);
    },
  );

  await assertCachedCalls(
    {
      'service.ts': service,
      'app.ts': `import { Store } from './service.js';
class Hidden { save() {} }
class Other { save() {} }
export function numeric(s: Store) { const x = s.list(2)[0]; x.save() }
export function wrong(s: Store, key: number) { const x = s.list(key)[0]; x.save() }
export function missing(s: Store) { const x = s.list()[0]; x.save() }
export function outside(s: Store) { const x = s.tuple('k')[2]; x.save() }
export function text(s: Store) { const x = s.list('k')['abc']; x.save() }
export function nested(s: Store) { const x = s.matrix('k')[0]['abc']; x.save() }
export function maybe(s?: Store) { const x = s?.list('k')[0]; x.save() }
export function nestedOptional(v?: { store: Store }) { const x = v?.store.list('k')[0]; x.save() }
export function tupleSafe(s: Store) { const x = s.choices()[0]?.[0]; x?.save() }
export function unsafeTuple(s: Store) { const x = s.choices()[0]?.[0]; x.save() }`,
    },
    [
      'Function:app.ts:outside -> Method:service.ts:Store.tuple#1',
      'Function:app.ts:text -> Method:service.ts:Store.list#1',
      'Function:app.ts:nested -> Method:service.ts:Store.matrix#1',
      'Function:app.ts:maybe -> Method:service.ts:Store.list#1',
      'Function:app.ts:nestedOptional -> Method:service.ts:Store.list#1',
      'Function:app.ts:tupleSafe -> Method:service.ts:Store.choices#0',
      'Function:app.ts:tupleSafe -> Method:service.ts:Hidden.save#0',
      'Function:app.ts:unsafeTuple -> Method:service.ts:Store.choices#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:4:53 TS2345',
          'app.ts:5:64 TS2345',
          'app.ts:6:48 TS2554',
          'app.ts:7:59 TS2493',
          'app.ts:7:63 TS18048',
          'app.ts:8:55 TS7015',
          'app.ts:9:62 TS7015',
          'app.ts:10:62 TS18048',
          'app.ts:11:88 TS18048',
          'app.ts:13:71 TS18048',
        ]);
    },
  );
});
