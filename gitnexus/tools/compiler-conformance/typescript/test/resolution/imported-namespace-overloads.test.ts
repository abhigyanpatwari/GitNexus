import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { runPipelineFromRepo, writeFixtureRepo } from '../../../support/fixtures.js';
import { compilerReport } from '../../compiler-report.mjs';
import { compareProject } from '../../check.mjs';

it('uses literal bounds from the caller to select imported generic overloads', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-literal-bounds-'));
  try {
    writeFixtureRepo(root, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          strict: true,
          noEmit: true,
          types: [],
          rootDir: '.',
        },
      }),
      'factory.ts': `export class Textual { read() { return 'text' as const; } }
export class Numeric { read() { return 'number' as const; } }
export class Flag { read() { return 'flag' as const; } }
export class Wide { read() { return 'wide' as const; } }
export class Other { read() { return 'other' as const; } }
export function pick<U extends string>(key: number): Textual;
export function pick<U extends number>(key: number): Numeric;
export function pick<U extends boolean>(key: number): Flag;
export function pick<U extends bigint>(key: number): Wide;
export function pick<U>(key: number): Other;
export function pick(key: number): Textual | Numeric | Flag | Wide | Other { throw key; }`,
      'entry.ts': `import * as api from './factory.js';
import { pick } from './factory.js';
class Other { read() {} }
export function word<T extends 'a'>(): 'text' { return pick<T>(1).read(); }
export function words<T extends ('a|b' | 'c')>(): 'text' { return api.pick<T>(1).read(); }
export function numbers<T extends -1 | 2>(): 'number' { return pick<T>(1).read(); }
export function flag<T extends false>(): 'flag' { return api.pick<T>(1).read(); }
export function big<T extends -1n | 2n>(): 'wide' { return pick<T>(1).read(); }
export function mixed<T extends 'a' | 1>(): 'other' { return api.pick<T>(1).read(); }
export function broad<T extends unknown>(): 'other' { return pick<T>(1).read(); }
export function primitive<T extends number>(): 'number' { return api.pick<T>(1).read(); }`,
    });
    const { counts } = await compareProject(root);
    assert.equal(counts.CALLS, 16);
    assert.equal(counts.IMPORTS, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('selects imported overloads through a namespace and keeps their return owners on replay', async () => {
  await assertCachedCalls(
    {
      'factory.ts': `class Text { run() {} }
class Numeric { run() {} }
export function select(key: string): Text;
export function select(key: number): Numeric;
export function select(key: string | number) {
  return typeof key === 'string' ? new Text() : new Numeric();
}
export const create = (key: string): Text => new Text();`,
      'bridge.ts': "export * as group from './factory.js';",
      'named.ts': `import { group as lib } from './bridge.js';
export function fromNamed() { return lib.select(...[3] as const).run(); }`,
      'nested.ts': `import * as api from './bridge.js';
export function fromNested() { return api.group.select(...[3] as const).run(); }
export function badNested() { return api.group.select(...[false] as const).run(); }`,
      'barrel.ts': "export { select as pick } from './factory.js';",
      'app.ts': `import * as lib from './factory.js';
import * as api from './barrel.js';
class Numeric { run() {} }
class Local { select(id: number): Numeric { return new Numeric(); } }
export function text() { return lib.select('ok').run(); }
export function number(select: number) { return lib.select(3).run(); }
export function alias(pick: unknown) { return api.pick(...[3] as const).run(); }
export function saved() { const value = api.pick(3); return value.run(); }
export function arrow() { const value = lib.create('ok'); return value.run(); }
export function shadow(lib: Local) { return lib.select(3).run(); }
export function invalid() {
  lib.select(false).run();
  api.pick().run();
  const value = lib.select(...[false] as const);
  value.run();
  lib.create(3).run();
}`,
    },
    [
      'Function:named.ts:fromNamed -> Function:factory.ts:select',
      'Function:named.ts:fromNamed -> Method:factory.ts:Numeric.run#0',
      'Function:nested.ts:fromNested -> Function:factory.ts:select',
      'Function:nested.ts:fromNested -> Method:factory.ts:Numeric.run#0',
      'Function:app.ts:text -> Function:factory.ts:select',
      'Function:app.ts:text -> Method:factory.ts:Text.run#0',
      'Function:app.ts:number -> Function:factory.ts:select',
      'Function:app.ts:number -> Method:factory.ts:Numeric.run#0',
      'Function:app.ts:alias -> Function:factory.ts:select',
      'Function:app.ts:alias -> Method:factory.ts:Numeric.run#0',
      'Function:app.ts:saved -> Function:factory.ts:select',
      'Function:app.ts:saved -> Method:factory.ts:Numeric.run#0',
      'Function:app.ts:arrow -> Function:factory.ts:create',
      'Function:app.ts:arrow -> Method:factory.ts:Text.run#0',
      'Function:app.ts:shadow -> Method:app.ts:Local.select#1',
      'Function:app.ts:shadow -> Method:app.ts:Numeric.run#0',
      'Method:app.ts:Local.select#1 -> Class:app.ts:Numeric',
      'Function:factory.ts:select -> Class:factory.ts:Numeric',
      'Function:factory.ts:select -> Class:factory.ts:Text',
      'Function:factory.ts:create -> Class:factory.ts:Text',
    ],
  );
});

it('keeps JavaScript optional arguments and JSDoc results across namespace calls', async () => {
  await assertCachedCalls(
    {
      'service.js': `export class Task { run() {} }
/** @param {number} [n] @returns {Task} */
export function documented(n) { return new Task(); }
/** @returns {Task} */
export function optional(value) { return new Task(); }`,
      'app.ts': `import * as lib from './service.js';
class Task { run() {} }
export function first() { lib.documented().run(); }
export function second() { lib.optional().run(); }`,
    },
    [
      'Function:app.ts:first -> Function:service.js:documented',
      'Function:app.ts:second -> Function:service.js:optional',
      'Function:app.ts:first -> Method:service.js:Task.run#0',
      'Function:app.ts:second -> Method:service.js:Task.run#0',
      'Function:service.js:documented -> Class:service.js:Task',
      'Function:service.js:optional -> Class:service.js:Task',
    ],
  );
});

it('checks published aliases against the original signatures and rejects invalid arguments', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-namespace-signatures-'));
  try {
    writeFixtureRepo(root, {
      'source.ts': `export function read(key: string): number;
export function read(key: "x"): number;
export function read(key: number): number;
export function read(key: string | number) { return 1; }`,
      'public.ts': "export { read as find } from './source.js';",
      'app.ts': `import * as api from './public.js';
export function use(find: unknown) {
  api.find('x');
  api.find('y');
  api.find(...[3] as const);
  api.find(false);
}`,
    });
    const selected: string[] = [];
    await runPipelineFromRepo(root, () => {}, {
      workerPoolSize: 1,
      skipDerivedGraphPhases: true,
      onScopeResolved({ parsedFiles, referenceBindings }) {
        const app = parsedFiles.find((file) => file.filePath === 'app.ts');
        assert.ok(app);
        for (const site of app.referenceSites) {
          if (site.kind !== 'call') continue;
          const binding = referenceBindings.get(site);
          assert.ok(binding);
          selected.push(
            binding.status === 'resolved' ? binding.targetDefIds.join(',') : binding.status,
          );
        }
      },
    });
    assert.deepEqual(selected, [
      'def:source.ts#2:7:Function:read',
      'def:source.ts#1:7:Function:read',
      'def:source.ts#3:7:Function:read',
      'blocked',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const strictNullChecks of [true, false]) {
  it(`checks nullish generic constraints with strictNullChecks=${strictNullChecks}`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-nullish-bounds-'));
    try {
      writeFixtureRepo(root, {
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            strict: true,
            strictNullChecks,
            noEmit: true,
            types: [],
            rootDir: '.',
          },
        }),
        'factory.ts': `export class A { run() { return 'A' as const; } }
export class B { run() { return 'B' as const; } }
export function choose<T extends null>(x: number): A;
export function choose<T>(x: number): B;
export function choose(x: number): A | B { throw x; }
export function absent<T extends undefined>(x: number): A;
export function absent<T>(x: number): B;
export function absent(x: number): A | B { throw x; }`,
        'app.ts': `import { choose as pick } from './factory.js';
import * as api from './factory.js';
class A { run() {} }
class B { run() {} }
export function numeric() { return pick<number>(1).run(); }
export function other() { return api.absent<number>(1).run(); }
export function exact() { return pick<null>(1).run(); }
export function empty() { return api.absent<undefined>(1).run(); }
export function nullable() { return pick<undefined>(1).run(); }
export function optional() { return api.absent<null>(1).run(); }`,
      });
      const { counts } = await compareProject(root);
      assert.equal(counts.CALLS, 12);
      assert.equal(counts.IMPORTS, 2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

it('resolves overloaded instance results in the namespace of the declared receiver', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-namespace-receiver-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'lib.ts': `export class First { read() { return 1; } }
export class Second { read() { return 2; } }
export class Group {
  get(): First { throw 1; }
  pick(x: string): Second;
  pick(x: number): First;
  pick(x: string | number): First | Second { throw 1; }
}
export { Group as Alias };`,
    'app.ts': `import * as lib from './lib.js';
import { Group as LocalGroup } from './lib.js';
class First { read() { return 3; } }
class Group { pick(x: number): First { throw 1; } }
export function plain(v: lib.Group) { return v.get().read(); }
export function number(v: lib.Group) { return v.pick(5).read(); }
export function text(v: lib.Group) { return v.pick('s').read(); }
export function saved(v: lib.Group) { const a = v.pick(5); return a.read(); }
export function alias(v: lib.Alias) { return v.pick('s').read(); }
export function local(v: Group) { return v.pick(5).read(); }
export function named(v: LocalGroup) { return v.pick(5).read(); }
export function shadows(v: lib.Group, lib: Group) { return v.pick(5).read(); }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 16);
  assert.equal(counts.USES, 15);
  assert.equal(counts.IMPORTS, 2);
});

it('distinguishes inferred arguments, defaults and constraints on generic methods', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-method-arguments-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'lib.ts': `export class Base { read() { return 1; } }
export class Preferred extends Base { read() { return 2; } }
export class Plain {
  pick<T extends Base = Preferred>(x?: T): T { throw 0; }
  plain<T extends Base>(): T { throw 0; }
  pair<A extends Base = Preferred, B extends Base = A>(): B { throw 0; }
  future<T extends Base = Preferred>(): Promise<T> { throw 0; }
  tuple<T extends Base = Preferred>(): [T] { throw 0; }
}
export interface Face { pick<T extends Base = Preferred>(): T }`,
    'app.ts': `import { Plain, Face, Base } from './lib.js';
class Local extends Base { read() { return 3; } }
class Preferred { read() { return 4; } }
export function implicit(x: Plain) { return x.pick().read(); }
export function explicit(x: Plain) { return x.pick<Local>().read(); }
export function inferred(x: Plain, local: Local) { return x.pick(local).read(); }
export function constraint(x: Plain) { return x.plain().read(); }
export function forwarded(x: Plain) { return x.pair<Local>().read(); }
export function saved(x: Face) { const result = x.pick(); return result.read(); }
export async function future(x: Plain) { return (await x.future()).read(); }
export function tuple(x: Plain) { return x.tuple<Local>()[0].read(); }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 16);
  assert.equal(counts.IMPORTS, 1);
});

const namespaceFactory = `export class Result { read() { return 1; } }
export class Instance { read() { return 2; } }
export class Text { read() { return 3; } }
export class Owner {
  static make(): Result { throw 1; }
  make(): Instance { throw 1; }
  pick(id: number): Instance { throw 1; }
  static pick(id: number): Result;
  static pick(id: string): Text;
  static pick(id: number | string): Result | Text { throw 1; }
  private static hidden(): Result { throw 1; }
  instanceOnly(): Instance { throw 1; }
}
export class Sub extends Owner {}
export namespace Box { export class Child extends Owner {} }
export declare class Ambient {
  static make(): Result;
  make(): Instance;
}
export namespace Owner { export function extra(): Text { throw 1; } }`;

it('selects static overloads on namespace class values and preserves their result owners', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-namespace-static-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'factory.ts': namespaceFactory,
    'bridge.ts':
      "export * as ns from './factory.js'; export { Owner as Alias } from './factory.js';",
    'app.ts': `import * as api from './factory.js';
import * as bridge from './bridge.js';
class Owner { static make(): Owner { throw 1; } read() {} }
const copy = api;
export function direct() { return api.Owner.make().read(); }
export function saved() { const x = api.Sub.make(); return x.read(); }
export function moved() { return bridge.Alias.pick(3).read(); }
export function nested() { const x = bridge.ns.Owner.pick('s'); return x.read(); }
export function namespace() { return api.Box.Child.make().read(); }
export function copied(api: Owner) { return copy.Owner.make().read(); }
export function instance(v: api.Owner) { return v.make().read(); }
export function local() { return Owner.make().read(); }
export function ambient() { return api.Ambient.make().read(); }
export function merged() { return api.Owner.extra().read(); }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 20);
  assert.equal(counts.USES, 15);
  assert.equal(counts.IMPORTS, 4);
});

it('rejects invalid and shadowed calls on namespace class values before propagating results', async () => {
  await assertCachedCalls(
    {
      'factory.ts': namespaceFactory,
      'app.ts': `import * as api from './factory.js';
import type * as erased from './factory.js';
const copy = api;
export function instance() { return api.Owner.instanceOnly().read(); }
export function hidden() { return api.Owner.hidden().read(); }
export function wrong() { return api.Owner.pick(false).read(); }
export function typeOnly() { return erased.Owner.make().read(); }
export function arity() { const x = api.Owner.make(1); return x.read(); }
export function local(api: {Owner: any}) { return api.Owner.make().read(); }
export function copied(copy: {Owner: any}) { return copy.Owner.make().read(); }
export function ambientArity() { return api.Ambient.make(1).read(); }`,
    },
    [],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:11:57 TS2554',
          'app.ts:4:46 TS2339',
          'app.ts:5:44 TS2341',
          'app.ts:6:48 TS2769',
          'app.ts:7:36 TS1361',
          'app.ts:8:51 TS2554',
        ]);
    },
  );
});

it('preserves declaration and caller scopes for defaulted receiver type arguments', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-namespace-type-defaults-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'lib.ts': `export class First { read(){ return 1; } }
export class Other { read(){ return 2; } }
export class Group<T extends First = Other, U extends First = T, V extends First = U> {
  get(): V { throw 1; }
  first(): T { throw 1; }
}
export class Fixed<T=Other> { get(): T { throw 1; } }`,
    'app.ts': `import * as api from './lib.js';
class First { read() { return 3; } }
class Other { read() { return 4; } }
export function local(v: api.Group<First>) { return v.get().read(); }
export function remote(v: api.Group) { return v.get().read(); }
export function override(v: api.Group<First,Other>) { const x = v.get(); return x.read(); }
export function full(v: api.Group<First,Other,api.First>) { return v.get().read(); }
export function fixed(v: api.Fixed) { return v.get().read(); }
export function previous(v: api.Group<Other>) { return v.first().read(); }
export function opaque(v: api.Group<any>) { return v.get().read(); }
export function constructed() { const x = new api.Group<First>(); return x.get().read(); }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 16);
  assert.equal(counts.USES, 20);
  assert.equal(counts.TYPE_PARAMETER_USES, 5);
});

it('resolves inherited method arguments in their original declaration scopes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-inherited-results-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'lib.ts': `export class Bound { read() { return 1; } }
export class Target { read() { return 2; } }
export class Pair<A extends Bound = Target, B extends Bound = A> {
  first(): A { throw 1; }
  get(): B { throw 1; }
  choose(x: number): B;
  choose(x: string): Target;
  choose(x: number | string): Bound { throw 1; }
}
export interface Source<T extends Bound> { get(): T; }`,
    'classes.ts': `import * as api from './lib.js';
import { Target as Imported } from './lib.js';
export class Fixed extends api.Pair<Imported> {}
export class Swap<T extends api.Bound, U extends api.Bound> extends api.Pair<U, T> {}
export class Derived<V extends api.Bound> extends Swap<Imported, V> {}
export class Default<T extends api.Bound = Imported> extends api.Pair<T> {}
export interface Forward<T extends api.Bound> extends api.Source<T> {}
export class Override extends api.Pair<Imported> { override get(): Local { throw 1; } }
export class Local { read() { return 3; } }`,
    'app.ts': `import * as ns from './classes.js';
class Imported { read() { return 4; } }
class Target { read() { return 5; } }
class Local { read() { return 6; } }
export function fixed(v: ns.Fixed) { return v.get().read(); }
export function first(v: ns.Swap<Target, Local>) { return v.first().read(); }
export function saved(v: ns.Swap<Target, Local>) { const x = v.choose(1); return x.read(); }
export function concrete(v: ns.Swap<Target, Local>) { return v.choose('a').read(); }
export function forwarded(v: ns.Derived<Imported>) { return v.first().read(); }
export function other(v: ns.Derived<Imported>) { return v.get().read(); }
export function face(v: ns.Forward<Target>) { return v.get().read(); }
export function defaults() { const v = new ns.Default(); return v.get().read(); }
export function override(v: ns.Override) { return v.get().read(); }
export function opaque(v: ns.Forward<any>) { return v.get().read(); }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 20);
  assert.equal(counts.USES, 34);
  assert.equal(counts.EXTENDS, 6);
  assert.equal(counts.TYPE_PARAMETER_USES, 10);
});

it('keeps opaque inherited arguments and shadowed methods off the constraint', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Bound { read() { return 1; } }
export class Target { read() { return 2; } }
export class Group<T extends Bound> { get(): T { throw 1; } }
export interface Source<T extends Bound> { get(): T; }`,
      'classes.ts': `import * as api from './lib.js';
export class Erased extends api.Group<any> {}
export class Shadow extends api.Group<api.Target> {
  constructor(public override get: () => any) { super(); }
}
export class Inferred<T extends api.Bound = api.Target> extends api.Group<T> {
  constructor(value: T) { super(); }
}
export class Static extends api.Group<api.Target> { static get(): api.Bound { throw 1; } }
export interface Empty { unrelated(): void }
export interface Left extends api.Source<any>, Empty {}
export interface Right extends Empty, api.Source<any> {}`,
      'app.ts': `import * as ns from './classes.js';
export function erased(v: ns.Erased) { return v.get().read(); }
export function shadow(v: ns.Shadow) { const x = v.get(); return x.read(); }
export function wrong(v: ns.Erased) { return v.get(1).read(); }
export function inferred(value: any) { const v = new ns.Inferred(value); return v.get().read(); }
export function left(v: ns.Left) { return v.get().read(); }
export function right(v: ns.Right) { const x = v.get(); return x.read(); }
export function staticOnly(v: ns.Static) { return v.get().read(); }`,
    },
    [
      'Function:app.ts:erased -> Method:lib.ts:Group.get#0',
      'Function:app.ts:inferred -> Class:classes.ts:Inferred',
      'Function:app.ts:inferred -> Method:lib.ts:Group.get#0',
      'Function:app.ts:left -> Method:lib.ts:Source.get#0',
      'Function:app.ts:right -> Method:lib.ts:Source.get#0',
      'Function:app.ts:shadow -> Property:classes.ts:Shadow.get',
      'Function:app.ts:staticOnly -> Method:lib.ts:Group.get#0',
      'Function:app.ts:staticOnly -> Method:lib.ts:Target.read#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) compilerReport(repoPath, ['app.ts:4:51 TS2554']);
    },
  );
});

it('preserves inline constructor arguments for inherited method results on replay', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Bound { read() { return 1; } }
export class Other { read() { return 2; } }
export class Parent<T extends Bound> { get(): T { throw 1; } }
export class Fixed extends Parent<Other> {}
export class Child<T extends Bound = Other> extends Parent<T> {}`,
      'app.ts': `import * as ns from './lib.js';
class Other { read() { return 3; } }
export function fixed() { return new ns.Fixed().get().read(); }
export function inline() { return new ns.Child<Other>().get().read(); }
export function saved() { const v = new ns.Child<ns.Other>().get(); return v.read(); }
export function erased() { return new ns.Child<any>().get().read(); }`,
    },
    [
      'Function:app.ts:fixed -> Class:lib.ts:Fixed',
      ...['inline', 'saved', 'erased'].map(
        (name) => `Function:app.ts:${name} -> Class:lib.ts:Child`,
      ),
      ...['fixed', 'inline', 'saved', 'erased'].map(
        (name) => `Function:app.ts:${name} -> Method:lib.ts:Parent.get#0`,
      ),
      'Function:app.ts:fixed -> Method:lib.ts:Other.read#0',
      'Function:app.ts:inline -> Method:app.ts:Other.read#0',
      'Function:app.ts:saved -> Method:lib.ts:Other.read#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) compilerReport(repoPath, []);
    },
  );
});

it('resolves indexed and awaited results through inherited class arguments', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-inherited-projections-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'lib.ts': `export class Bound { read() { return 1; } }
export class Target { read() { return 2; } }
export class Group<T extends Bound> {
  list(): T[] { throw 1; }
  nested(): T[][] { throw 1; }
  tuple(): [Target, T] { throw 1; }
  future(): Promise<T> { throw 1; }
  plain(): T { throw 1; }
  data(): Record<string, T> { throw 1; }
}
export class Child<U extends Bound> extends Group<U> {}
export class Fixed extends Group<Target> {}
export interface Source<T extends Bound> { future(): Promise<T>; }
export interface Forward<X extends Bound> extends Source<X> {}
export class Deliver {
  read() { return 3; }
  then(cb: (value: Target) => void) { throw 1; }
  self(): Promise<this> { throw 1; }
}`,
    'masked.ts': `class Local { read() { return 4; } }
class Promise<T> { read() { return 5; } }
interface Array<T> { [i: number]: Local; }
export class Wrapped<T> {
  future(): Promise<T> { throw 1; }
  list(): Array<T> { throw 1; }
}`,
    'app.ts': `import * as api from './lib.js';
import { Wrapped } from './masked.js';
class Target { read() { return 6; } }
class Local { read() { return 7; } }
export function list(v: api.Child<Target>) { return v.list()[0].read(); }
export function nested(v: api.Fixed) { const x = v.nested()[0][1]; return x.read(); }
export function tuple(v: api.Child<Local>) { return v.tuple()[1].read(); }
export function first(v: api.Child<Local>) { const x = v.tuple()[0]; return x.read(); }
export function lookup(v: api.Child<Local>) { return v.data()['a'].read(); }
export async function future(v: api.Forward<Target>) { return (await v.future()).read(); }
export async function plain(v: api.Child<Local>) { return (await v.plain()).read(); }
export async function saved(v: api.Child<Local>) { const x = await v.future(); return x.read(); }
export async function thenable(v: api.Child<api.Deliver>) { return (await v.future()).read(); }
export async function self(v: api.Deliver) { return (await v.self()).read(); }
export async function shadow(v: Wrapped<Target>) { return (await v.future()).read(); }
export function custom(v: Wrapped<Target>) { const x = v.list()[0]; return x.read(); }
export function unknown(v: api.Child<any>) { return v.list()[0].read(); }
export async function opaque(v: api.Forward<any>) { return (await v.future()).read(); }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 26);
  assert.equal(counts.USES, 34);
  assert.equal(counts.TYPE_PARAMETER_USES, 11);
});

it('keeps inherited class and method type arguments in their declaration scopes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-method-arguments-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'lib.ts': `export class Bound { read() { return 1; } }
export class Fixed { read() { return 2; } }
export class Other { read() { return 3; } }
export class Group<T extends Bound> {
  select<U>(arg: string): T;
  select<U>(arg: number): U;
  select<U>(arg: number | string): T | U { throw 1; }
  multiple<B extends Bound, T extends Bound = B>(): T { throw 1; }
  names<U extends Bound = Other>(): U[] { throw 1; }
  maybe<U extends Bound = T>(value?: U): U { throw 1; }
  pick<U>(id: U): T { throw 1; }
  values<U>(value: U): T[] { throw 1; }
  shadow<T extends Bound = Other>(): T { throw 1; }
  again<U extends Bound>(value: U): U { throw 1; }
}
export class Parent extends Group<Fixed> {}
export class Open<X extends Bound> extends Group<X> {}`,
    'app.ts': `import * as api from './lib.js';
class Fixed { read() { return 4; } }
class Other { read() { return 5; } }
export function implicit(v: api.Parent) { return v.pick(1).read(); }
export function explicit(v: api.Open<Other>) { const x = v.pick<number>(1); return x.read(); }
export function projected(v: api.Parent) { return v.values('t')[0].read(); }
export function defaults(v: api.Parent) { return v.shadow().read(); }
export function supplied(v: api.Parent) { const x = v.shadow<Fixed>(); return x.read(); }
export function inferred(v: api.Parent) { return v.again(new Other()).read(); }
export function imported(v: api.Open<Other>) { const x = v.again(new api.Other()); return x.read(); }
export function erased(v: api.Parent) { return v.shadow<any>().read(); }
export function opaque(v: api.Parent, x: any) { return v.again(x).read(); }
export function text(v: api.Parent) { return v.select<Other>('a').read(); }
export function numeric(v: api.Parent) { return v.select<Other>(1).read(); }
export function copied(v: api.Parent) { return v.multiple<Fixed>().read(); }
export function indexed(v: api.Parent) { return v.names<Fixed>()[0].read(); }
export function omitted(v: api.Parent) { return v.maybe().read(); }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 28);
  assert.equal(counts.USES, 32);
  assert.equal(counts.TYPE_PARAMETER_USES, 18);
});

it('blocks constraint fallback for erased and deeply inherited method arguments on replay', async () => {
  const levels = Array.from(
    { length: 34 },
    (_, i) => `export class Level${i} extends ${i ? 'Level' + (i - 1) : 'Start'} {}`,
  );
  await assertCachedCalls(
    {
      'lib.ts': `export class Bound { read() { return 1; } }
export class Group<T extends Bound> {
  get(): T { throw 1; }
  pick<U>(input: U): T { throw 1; }
  identity<U extends Bound>(input: U): U { throw 1; }
  withThis(this: Group<T>): T { throw 1; }
}
export class Fresh { own<U extends Bound>(value: U): U { throw 1; } }
export class Child extends Fresh {}
export class Start extends Group<any> {}
${levels.join('\n')}`,
      'app.ts': `import * as api from './lib.js';
export function deep(v: api.Level33) { return v.get().read(); }
export function receiver(v: api.Start) { return v.withThis().read(); }
export function erased(v: api.Start) { return v.pick<number>(1).read(); }
export function received(v: api.Start, x: any) { return v.identity(x).read(); }
export function independent(v: api.Child, x: any) { return v.own(x).read(); }`,
    },
    [
      'Function:app.ts:deep -> Method:lib.ts:Group.get#0',
      'Function:app.ts:receiver -> Method:lib.ts:Group.withThis#0',
      'Function:app.ts:erased -> Method:lib.ts:Group.pick#1',
      'Function:app.ts:received -> Method:lib.ts:Group.identity#1',
      'Function:app.ts:independent -> Method:lib.ts:Fresh.own#1',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) compilerReport(repoPath, []);
    },
  );
});

it('selects inherited generic overloads in declaration order for constructed arguments', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-generic-arguments-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'lib.ts': `export class Bound { read() { return 1; } }
export class Fixed { read() { return 2; } }
export class Other { extra = 2; read() { return 3; } }
export class Group<T extends Bound> {
  first<U extends Bound>(id: U): U;
  first(id: Bound): T;
  first<U extends Bound>(id: U | Bound): U | T { throw 1; }
  next(id: Bound): T;
  next<U extends Bound>(id: U): U;
  next<U extends Bound>(id: U | Bound): U | T { throw 1; }
  loose<U>(id: U): U;
  loose(id: Bound): T;
  loose<U>(id: U | Bound): U | T { throw 1; }
  exact<U extends Bound>(id: U): U;
  exact(id: Other): T;
  exact<U extends Bound>(id: U | Other): U | T { throw 1; }
}
export class Child extends Group<Fixed> {}`,
    'app.ts': `import * as api from './lib.js';
import { Bound } from './lib.js';
class Other extends Bound { read() { return 5; } }
export function generic(v: api.Child) { return v.first(new Bound()).read(); }
export function specialized(v: api.Child) { return v.next(new Bound()).read(); }
export function unbounded(v: api.Child) { return v.loose(new Bound()).read(); }
export function subclass(v: api.Child) { const x = v.exact(new Other()); return x.read(); }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 12);
  assert.equal(counts.USES, 20);
  assert.equal(counts.TYPE_PARAMETER_USES, 24);
});

it('keeps same-name constructor arguments unresolved across generic overloads on replay', async () => {
  // A different declaration cannot establish structural compatibility with
  // either parameter. The imported alias supplies an exact declaration.
  await assertCachedCalls(
    {
      'lib.ts': `export class Bound { read() { return 1; } }
class Fixed { read() { return 2; } }
export class Other { extra = 2; read() { return 3; } }
class Group<T extends Bound> {
  pick<U extends Bound>(id: U): any;
  pick(id: Other): T;
  pick(id: Bound | Other): any { throw 1; }
  next(id: Other): T;
  next<U extends Bound>(id: U): any;
  next(id: Bound | Other): any { throw 1; }
}
export class Child extends Group<Fixed> {}`,
      'app.ts': `import { Child, Other as Known } from './lib.js';
class Other { read() { return 4; } }
export function opaque(v: Child) { return v.pick(new Other()).read(); }
export function reverse(v: Child) { const x = v.next(new Other()); return x.read(); }
export function named(v: Child) { return v.next(new Known()).read(); }`,
    },
    [
      'Function:app.ts:opaque -> Class:app.ts:Other',
      'Function:app.ts:reverse -> Class:app.ts:Other',
      'Function:app.ts:named -> Class:lib.ts:Other',
      'Function:app.ts:named -> Method:lib.ts:Group.next#1',
      'Function:app.ts:named -> Method:lib.ts:Fixed.read#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) compilerReport(repoPath, []);
    },
  );
});

it('prevents unchecked indices from publishing a generic constraint as the element owner', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Bound { read() { return 1; } }
class Local extends Bound { read() { return 2; } }
class Target extends Bound { read() { return 3; } }
export class Group<T extends Bound> {
  list(): T[] { throw 1; }
  nested(): T[][] { throw 1; }
  table(): Record<string, T> { throw 1; }
  fixed(): Target[] { throw 1; }
}
export class Child extends Group<Local> {}`,
      'app.ts': `import { Child, Group } from './lib.js';
export function typed(v: Child, key: string) { return v.table()[key].read(); }
export function fixed(v: Child, n: number) { return v.fixed()[n + 1].read(); }
export function known(v: Child) { return v.list()[0].read(); }
export function computed(v: Group<any>, flag: boolean) { return v.table()[flag ? 'a' : 'b'].read(); }
export function offset(v: Group<any>, n: number) { return v.list()[n + 1].read(); }
export function nested(v: Group<any>, n: number) { return v.nested()[0][n + 1].read(); }`,
    },
    [
      'Function:app.ts:computed -> Method:lib.ts:Group.table#0',
      'Function:app.ts:fixed -> Method:lib.ts:Group.fixed#0',
      'Function:app.ts:fixed -> Method:lib.ts:Target.read#0',
      'Function:app.ts:known -> Method:lib.ts:Group.list#0',
      'Function:app.ts:known -> Method:lib.ts:Local.read#0',
      'Function:app.ts:nested -> Method:lib.ts:Group.nested#0',
      'Function:app.ts:offset -> Method:lib.ts:Group.list#0',
      'Function:app.ts:typed -> Method:lib.ts:Group.table#0',
      'Function:app.ts:typed -> Method:lib.ts:Local.read#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) assert.equal(compilerReport(repoPath, []).CALLS.sites.length, 9);
    },
  );
});

it('substitutes class parameters before selecting inherited overloads and their results', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-class-overloads-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'lib.ts': `export class Bound { read() { return 1; } }
export class A { read() { return 2; } }
export class B { read() { return 3; } }
export class Need { need() {} read() { return 4; } }
export class Group<T extends Bound = A> {
  first(x: T): T;
  first(x: A): B;
  first(x: T | A): T | B { throw 1; }
  next(x: A): B;
  next(x: T): T;
  next(x: A | T): T | B { throw 1; }
  values(x: T): T[];
  values(x: A): B[];
  values(x: T | A): (T | B)[] { throw 1; }
  future(x: T): Promise<T>;
  future(x: A): Promise<B>;
  future(x: A | T): Promise<T | B> { throw 1; }
}
export class Child extends Group<A> {}
export class Other extends Group<B> {}
export class Diff extends Group<Need> {}
export class Open<X extends Bound> extends Group<X> {}
export class Parent extends Open<A> {}
export class Default extends Group {}`,
    'app.ts': `import * as api from './lib.js';
import { A, B, Child, Need } from './lib.js';
class Derived extends A { read() { return 5; } }
export function direct(v: api.Group<A>) { return v.first(new A()).read(); }
export function standalone(v: api.Child) { return v.first(new A()); }
export function derived(v: api.Child) { return v.first(new Derived()).read(); }
export function saved(v: api.Child) { const x = v.first(new A()); return x.read(); }
export function reverse(v: api.Child) { return v.next(new A()).read(); }
export function different(v: api.Diff) { return v.first(new A()).read(); }
export function compatible(v: api.Other) { return v.first(new A()).read(); }
export function other(v: api.Other) { return v.first(new B()).read(); }
export function require(v: api.Diff) { return v.first(new Need()).read(); }
export function defaulted(v: api.Default) { return v.first(new A()).read(); }
export function nested(v: api.Parent) { return v.first(new A()).read(); }
export function item(v: api.Child) { return v.values(new A())[0].read(); }
export async function future(v: api.Child) { return (await v.future(new A())).read(); }
export function value(v: api.Child, x: A) { return v.first(x).read(); }
export function built() { const v = new Child(); return v.first(new A()).read(); }`,
    'decoy.ts': `import {Child, Open, Diff} from './lib.js';
class A { read(){ return 8; } }
class Need { read(){ return 9; } }
export function same(v: Child){ return v.first(new A()).read(); }
export function local(v: Open<A>){ return v.first(new A()).read(); }
export function mismatch(v: Diff){ return v.first(new A()).read(); }
export function declared(v: Open<Need>){ return v.first(new Need()).read(); }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 56);
  assert.equal(counts.USES, 45);
  assert.equal(counts.TYPE_PARAMETER_USES, 17);
});

it('checks rest tuple arity when comparing class arguments for generic overloads', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-rest-methods-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'lib.ts': `export class Need { read() { return 1; } }
class Other { read() { return 2; } }
export class Pick<T> {
  first(x: T): Need;
  first(x: unknown): Other;
  first(x: unknown): Need | Other { throw 1; }
  value(x: typeof Need): Need;
  value(x: unknown): Other;
  value(x: unknown): Need | Other { throw 1; }
}
type Args = [number];
export class Required { read(...args: Args) { return 1; } }
export class Construct { constructor(...args: Args) {} read() { return 1; } }`,
    'app.ts': `import { Pick, Need, Required, Construct } from './lib.js';
type Args = [number?];
class Fixed { read(...args: [number]) { return 1; } }
class Optional { read(...args: Args) { return 1; } }
class Empty { constructor(...args: Args) {} read() { return 1; } }
class Open { read(...args: number[]) { return 1; } }
class Either { read(...args: [number] | [string]) { return 1; } }
class Same { read(...args: [number] | [number]) { return 1; } }
class Label { read(...args: [n: number, s?: string] | [n: number, s?: string]) { return 1; } }
class Readonly { read(...args: [number] | readonly [number]) { return 1; } }
class Tail { read(...args: [...string[], number]) { return 1; } }
class Head { read(...args: [number, ...string[]]) { return 1; } }
export function fixed(v: Pick<Need>) { return v.first(new Fixed()).read(); }
export function required(v: Pick<Need>) { return v.first(new Required()).read(); }
export function optional(v: Pick<Need>) { return v.first(new Optional()).read(); }
export function open(v: Pick<Need>) { return v.first(new Open()).read(); }
export function must(v: Pick<Need>) { return v.value(Fixed).read(); }
export function may(v: Pick<Need>) { return v.value(Optional).read(); }
export function construct(v: Pick<Need>) { return v.value(Construct).read(); }
export function empty(v: Pick<Need>) { return v.value(Empty).read(); }
export function either(v: Pick<Need>) { return v.first(new Either()).read(); }
export function same(v: Pick<Need>) { return v.first(new Same()).read(); }
export function label(v: Pick<Need>) { return v.first(new Label()).read(); }
export function readonly(v: Pick<Need>) { return v.first(new Readonly()).read(); }
export function tail(v: Pick<Need>) { return v.first(new Tail()).read(); }
export function head(v: Pick<Need>) { return v.first(new Head()).read(); }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 38);
});

it('compares declared rest constructors when selecting class overloads', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-rest-constructors-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'lib.ts': `type Args = [number];
class Need { constructor(...args: Args) {} read() { return 1; } }
class Either { constructor(...args: [number] | [string]) {} read() { return 1; } }
class Mixed { constructor(...args: readonly [number] | [number]) {} read() { return 1; } }
class Tail { constructor(...args: [...number[], string]) {} read() { return 1; } }
class Other { read() { return 2; } }
export class Pick {
  first(x: typeof Need): Need;
  first(x: unknown): Other;
  first(x: unknown): Need | Other { throw 1; }
  either(x: typeof Either): Need;
  either(x: unknown): Other;
  either(x: unknown): Need | Other { throw 1; }
  mixed(x: typeof Mixed): Need;
  mixed(x: unknown): Other;
  mixed(x: unknown): Need | Other { throw 1; }
  tail(x: typeof Tail): Need;
  tail(x: unknown): Other;
  tail(x: unknown): Need | Other { throw 1; }
}`,
    'app.ts': `import { Pick } from './lib.js';
type Args = [string];
class Fixed { constructor(value: number) {} read() { return 1; } }
class Text { constructor(...args: Args) {} read() { return 1; } }
class Open { constructor(...args: number[]) {} read() { return 1; } }
class Empty { constructor(...args: []) {} read() { return 1; } }
class Decoy { constructor(value: number) {} }
class Optional { constructor(value?: number) {} read() { return 1; } }
class Union { constructor(value: number | string) {} read() { return 1; } }
class ArrayValue { constructor(value: Array<number>) {} read() { return 1; } }
type Immutable = ReadonlyArray<number>;
class Frozen { constructor(...args: Immutable) {} read() { return 1; } }
class Readonly { constructor(...args: readonly number[]) {} read() { return 1; } }
export function fixed(v: Pick) { return v.first(Fixed).read(); }
export function text(v: Pick) { return v.first(Text).read(); }
export function open(v: Pick) { return v.first(Open).read(); }
export function empty(v: Pick) { return v.first(Empty).read(); }
export function missing(v: Pick) { return v.first(Decoy).read(); }
export function optional(v: Pick) { return v.first(Optional).read(); }
export function union(v: Pick) { return v.first(Union).read(); }
export function array(v: Pick) { return v.first(ArrayValue).read(); }
export function either(v: Pick) { return v.either(Text).read(); }
export function other(v: Pick) { return v.either(Open).read(); }
export function mutable(v: Pick) { return v.mixed(Open).read(); }
export function immutable(v: Pick) { return v.mixed(Frozen).read(); }
export function direct(v: Pick) { return v.mixed(Readonly).read(); }
export function tail(v: Pick) { return v.tail(Text).read(); }
export function fail(v: Pick) { return v.tail(Fixed).read(); }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 30);
});

it('keeps opaque defaults and type arguments separate from imported values named any', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-opaque-default-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        target: 'ES2023',
        module: 'ESNext',
        moduleResolution: 'bundler',
        types: [],
      },
    }),
    'alias.ts': `export class Alias { read() { return 3; } }`,
    'lib.ts': `import { Alias as any } from './alias.js';
export class Bound { read() { return 1; } }
export class Value { read() { return 2; } }
export class Box<T extends Bound = Value> {
  get(): T { throw 1; }
  list(): T[] { throw 1; }
  async future(): Promise<T> { throw 1; }
}
export class Pass<T extends Bound = Value> extends Box<T> {}
export class Erased<T extends Bound = any> extends Box<T> {}
export class Fixed extends Box<any> {}
export class Default { item<T extends Bound = any>(): T { throw 1; } }
export class Control { item<T extends Bound>(): T { throw 1; } }`,
    'app.ts': `import * as api from './lib.js';
import { Alias as any } from './alias.js';
export function supplied(v: api.Box<any>) { return v.get().read(); }
export function forwarded(v: api.Pass<any>) { const x=v.get(); return x.read(); }
export function inline() { return new api.Pass<any>().get().read(); }
export function saved() { const x=new api.Pass<any>().get(); return x.read(); }
export function indexed(v: api.Pass<any>) { return v.list()[0].read(); }
export async function awaited(v: api.Pass<any>) { return (await v.future()).read(); }
export function qualified(v: api.Box<api.Value>) { return v.get().read(); }
export function regular(v: api.Pass) { return v.get().read(); }
export function defaulted(v: api.Erased) { return v.get().read(); }
export function fixed(v: api.Fixed) { return v.get().read(); }
export function method(v: api.Default) { return v.item().read(); }
export function control(v: api.Control) { return v.item().read(); }
export function erased(v: api.Control) { return v.item<any>().read(); }
export function passed(v: api.Pass<any | null>) { return v.get().read(); }
export function reduced(v: api.Pass<any & api.Value>) { return v.get().read(); }
export function own() { return new any().read(); }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 22);
});
