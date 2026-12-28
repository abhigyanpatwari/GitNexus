import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileResultsFixture } from '../../../../../test/helpers/file-results-fixture.js';
import { bundledParseWorker } from '../../../bundled-worker.mjs';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { useFixture } from '../../../support/fixtures.js';
import { compilerReport } from '../../compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('matches each interface property once using the public overloads even when their order differs', async () => {
  await assertCachedCalls(
    {
      'contract.ts': `export interface InOrder {
  find(x: number): string;
  find(x: string): string;
}
export interface InReverse {
  find(x: string): string;
  find(x: number): string;
}
export interface OnlyString { find(x: string): string; }
export interface OnlyNumber { find(x: number): string; }`,
      'ordinary.ts': `export interface InOrder { find(id: number): string; }
export class Local implements InOrder {
  find(id: number) { return ''; }
}`,
      'impl.ts': `import { InOrder, InReverse, OnlyString, OnlyNumber } from './contract.js';
export class Repo implements InOrder, InReverse, OnlyString, OnlyNumber {
  find(x: number): string;
  find(x: string): string;
  find(x: string | number) { return typeof x === 'string' ? x : ''; }
}
export class Other implements InOrder, InReverse, OnlyString, OnlyNumber {
  find(x: string): string;
  find(x: number): string;
  find(x: string | number) { return typeof x === 'string' ? x : ''; }
}
class Base {
  find(x: number): string;
  find(x: string): string;
  find(x: string | number) { return String(x); }
}
export class Derived extends Base implements OnlyString {}
// Invalid. The public signatures lack string despite a compatible implementation.
export class Incomplete implements InOrder, OnlyString {
  find(x: number): string;
  find(x: boolean): string;
  find(x: string | number | boolean) { return ''; }
}`,
    },
    [],
    ({ graph }) => {
      const edges = [...graph.iterRelationshipsByType('METHOD_IMPLEMENTS')].map(
        ({ sourceId, targetId }) => [sourceId, targetId],
      );
      const targets = [
        'Method:contract.ts:InOrder.find#1@2:2',
        'Method:contract.ts:InReverse.find#1@6:2',
        'Method:contract.ts:OnlyString.find#1',
        'Method:contract.ts:OnlyNumber.find#1',
      ];
      assert.deepEqual(
        edges.sort(),
        [
          ...targets.map((target) => ['Method:impl.ts:Repo.find#1', target]),
          ...targets.map((target) => ['Method:impl.ts:Other.find#1', target]),
          ['Method:impl.ts:Base.find#1', 'Method:contract.ts:OnlyString.find#1'],
          ['Method:ordinary.ts:Local.find#1', 'Method:ordinary.ts:InOrder.find#1'],
        ].sort(),
      );
      for (const [method, line] of [
        ['Repo', 4],
        ['Other', 9],
      ] as const) {
        const body = graph.getNode(`Method:impl.ts:${method}.find#1`);
        assert.equal(body?.properties.startLine, line);
        assert.deepEqual(body?.properties.parameterTypes, ['string | number']);
      }
    },
  );
});

it('checks a single implementation against every public signature of an overloaded interface', async () => {
  await assertCachedCalls(
    {
      'contract.ts': `export interface Contract {
  find(x: number): string;
  find(x: string): string;
}
export interface Ordinary { find(x: string | number): string; }
export interface Optional {
  find(x?: number): string;
  find(x: string): string;
}
export interface Mixed {
  find(x: number): string;
  find(x: string): number;
}
export interface Pair {
  find(x: number, y?: string): string;
  find(x: string, y: number): string;
}`,
      'impl.ts': `import { Contract, Ordinary, Optional, Mixed, Pair } from './contract.js';
class Wide implements Contract, Ordinary {
  find(x: string | number): string { return ''; }
}
class Base {
  find(x: number | (boolean | string)): string { return ''; }
}
class Derived extends Base implements Contract {}
class OptionalWide implements Optional {
  find(x?: string | number): string { return ''; }
}
class HiddenOverloads implements Optional {
  private find(x?: number): string;
  private find(x: string): string;
  private find(x?: string | number): string { return ''; }
}
class RestrictedOverloads implements Optional {
  protected find(x?: number): string;
  protected find(x: string): string;
  protected find(x?: string | number): string { return ''; }
}
class RequiredLast implements Pair {
  find(x: string | number = 0, y: string | number): string { return ''; }
}
class Incompatible implements Optional, Mixed {
  find(x: string | number): string { return ''; }
}
class MayBeAbsent implements Contract {
  find?(x: string | number): string { return ''; }
}
class NoBody implements Contract {
  find(x: string | number): string;
}
class Quoted implements Contract {
  find(x: "number|string"): string { return ''; }
}
class Comment implements Contract {
  find(x: string /* | number */): string { return ''; }
}
class Subset implements Contract {
  find(x: number | boolean): string { return ''; }
}
class Nested implements Contract {
  find(x: (number | string)[]): string { return ''; }
}
class Hidden implements Contract {
  find(x: number): string;
  find(x: boolean): string;
  find(x: string | number | boolean): string { return ''; }
}`,
    },
    [],
    ({ graph }) => {
      const target = 'Method:contract.ts:Contract.find#1@2:2';
      assert.deepEqual(
        [...graph.iterRelationshipsByType('METHOD_IMPLEMENTS')]
          .map(({ sourceId, targetId }) => [sourceId, targetId])
          .sort(),
        [
          ['Method:impl.ts:Base.find#1', target],
          ['Method:impl.ts:OptionalWide.find#1', 'Method:contract.ts:Optional.find#1@7:2'],
          ['Method:impl.ts:Wide.find#1', target],
          ['Method:impl.ts:Wide.find#1', 'Method:contract.ts:Ordinary.find#1'],
        ],
      );
    },
  );
});

it('checks overload return types on the required side and keeps one property across declarations and arities', async () => {
  await assertCachedCalls(
    {
      'app.ts': `interface Contract {
  find(x: number): string;
  find(x: string): number;
}
class Correct implements Contract, Merged {
  find(x: string): number;
  find(x: number): string;
  find(x: number | string): string | number { return ''; }
  static find(x: number): number;
  static find(x: string): string;
  static find(x: number | string): number | string { return 0; }
}
class Wrong implements Contract {
  find(x: number): number;
  find(x: string): string;
  find(x: number | string): string | number { return ''; }
  static find(x: string): number;
  static find(x: number): string;
  static find(x: number | string): string | number { return ''; }
}
interface Merged {
  find(x: number): string;
}
interface Merged {
  find(x: string): number;
}
interface DifferentArity {
  find(): string;
  find(x: number): string;
}
class Multi implements DifferentArity {
  find(x: number): string;
  find(): string;
  find(x?: number) { return ''; }
}`,
    },
    [],
    ({ graph }) => {
      // Wrong's instance results are reversed. Its static methods cannot satisfy Contract.
      assert.deepEqual(
        [...graph.iterRelationshipsByType('METHOD_IMPLEMENTS')]
          .map(({ sourceId, targetId }) => [sourceId, targetId])
          .sort(),
        [
          ['Method:app.ts:Correct.find#1@8:2', 'Method:app.ts:Contract.find#1@2:2'],
          ['Method:app.ts:Correct.find#1@8:2', 'Method:app.ts:Merged.find#1@22:2'],
          ['Method:app.ts:Multi.find#1', 'Method:app.ts:DifferentArity.find#0'],
        ],
      );
    },
  );
});

it('keeps both heritage roles without a self-edge when a base is also the contract', async () => {
  await assertCachedCalls(
    {
      'contract.ts': `export class Root { read() { return 1; } }
export class Parent extends Root { override read() { return 2; } }`,
      'owner.ts': `import { Root, Parent } from './contract.js';
export class Inherited extends Root implements Root {}
export class Dual extends Root implements Root { override read() { return 3; } }
export class Distant extends Parent implements Root {}
export class Leaf extends Distant { override read() { return 4; } }
export function run(a: Inherited, b: Dual, c: Distant, d: Leaf) {
  return a.read() + b.read() + c.read() + d.read();
}`,
    },
    [
      'Function:owner.ts:run -> Method:contract.ts:Root.read#0',
      'Function:owner.ts:run -> Method:contract.ts:Parent.read#0',
      'Function:owner.ts:run -> Method:owner.ts:Dual.read#0',
      'Function:owner.ts:run -> Method:owner.ts:Leaf.read#0',
    ],
    ({ graph }) => {
      const root = 'Method:contract.ts:Root.read#0';
      const parent = 'Method:contract.ts:Parent.read#0';
      const overrides = [...graph.iterRelationshipsByType('METHOD_OVERRIDES')];
      assert.deepEqual(overrides.map(({ sourceId, targetId }) => [sourceId, targetId]).sort(), [
        ['Class:contract.ts:Parent', root],
        ['Class:owner.ts:Distant', parent],
        ['Class:owner.ts:Dual', root],
        ['Class:owner.ts:Leaf', parent],
      ]);
      const witnesses = [...graph.iterRelationshipsByType('METHOD_IMPLEMENTS')];
      assert.deepEqual(witnesses.map(({ sourceId, targetId }) => [sourceId, targetId]).sort(), [
        [parent, root],
        ['Method:owner.ts:Dual.read#0', root],
        ['Method:owner.ts:Leaf.read#0', root],
      ]);
    },
  );
});

it('distinguishes the declared interface from the argument counts of its concrete overloads', async () => {
  await assertCachedCalls(
    {
      'app.ts': `interface Lookup {
  find(x?: number): string;
  find(x: string): string;
}
class Repo implements Lookup {
  find(x: number): string;
  find(x: string): string;
  find(x: string | number): string { return ''; }
}
export function through(repo: Repo) {
  const lookup: Lookup = repo;
  return lookup.find();
}
export function direct(repo: Repo) { return repo.find(1); }
// TS2554. The optional parameter belongs to Lookup alone.
export function invalid(repo: Repo) { return repo.find(); }
class Compatible implements Lookup {
  find(x?: number): string;
  find(x: string): string;
  find(x?: string | number): string { return ''; }
}
class Explicit implements Lookup {
  find(x: number | undefined): string;
  find(x: string): string;
  find(x: string | number | undefined): string { return ''; }
}
export function allowed(c: Compatible) { return c.find(); }
export function explicit(e: Explicit) { return e.find(undefined); }
export function missing(e: Explicit) { return e.find(); }`,
    },
    [
      'Function:app.ts:allowed -> Method:app.ts:Compatible.find#1',
      'Function:app.ts:explicit -> Method:app.ts:Explicit.find#1',
      'Function:app.ts:through -> Method:app.ts:Lookup.find#1@2:2',
      'Function:app.ts:direct -> Method:app.ts:Repo.find#1',
    ],
    ({ graph, repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) compilerReport(repoPath, ['app.ts:16:50 TS2554', 'app.ts:29:48 TS2554']);
      // TypeScript accepts all three implements clauses. Only Compatible
      // exposes the interface's zero-argument call on the concrete class.
      assert.deepEqual(
        [...graph.iterRelationshipsByType('IMPLEMENTS')]
          .map(({ sourceId, targetId }) => [sourceId, targetId])
          .sort(),
        ['Compatible', 'Explicit', 'Repo'].map((name) => [
          'Class:app.ts:' + name,
          'Interface:app.ts:Lookup',
        ]),
      );
      assert.deepEqual(
        [...graph.iterRelationshipsByType('METHOD_IMPLEMENTS')].map(({ sourceId, targetId }) => [
          sourceId,
          targetId,
        ]),
        [['Method:app.ts:Compatible.find#1', 'Method:app.ts:Lookup.find#1@2:2']],
      );
    },
  );
});

async function assertContracts(
  files: Record<string, string>,
  diagnostics: string[],
  expected: string[][],
) {
  await assertCachedCalls(files, [], ({ graph, repoPath, usedWorkerPool }) => {
    if (usedWorkerPool) compilerReport(repoPath, diagnostics);
    assert.deepEqual(
      [...graph.iterRelationshipsByType('METHOD_IMPLEMENTS')]
        .map(({ sourceId, targetId }) => [sourceId, targetId])
        .sort(),
      expected,
    );
  });
}

it('keeps methods of inline parameter types off their enclosing class and interface', async () => {
  const source = `export interface Service {
  run(key: number, state: { f(): number }): number;
  run(key: string, state: { f(): number }): number;
}
export class Model implements Service {
  run(key: number | string, state: { f(): number }): number { return state.f() }
}
export type State = { f(): number };
export function direct(s: State): number { return s.f() }
export class Real {
  f(): string { return '' }
  run(state: { f(): number }): number { return state.f() }
  check() { return this.f() }
}`;
  await assertCachedCalls(
    {
      'api.ts': source,
      'Widget.vue': `<script lang="ts">\n${source}\n</script>`,
      'wrong.ts': `import { Service, Model } from './api.js';
export function invalid(s: Service) {return s.f()}
export function wrong(m: Model) {return m.f()}`,
    },
    [
      'Function:Widget.vue:direct -> Method:Widget.vue:State.f',
      'Function:api.ts:direct -> Method:api.ts:State.f#0',
      'Method:Widget.vue:Model.run -> Method:Widget.vue:Model.run.f@6:37',
      'Method:Widget.vue:Real.check -> Method:Widget.vue:Real.f',
      'Method:Widget.vue:Real.run -> Method:Widget.vue:Real.run.f@12:15',
      'Method:api.ts:Model.run#2 -> Method:api.ts:Model.run.f@5:37#0',
      'Method:api.ts:Real.check#0 -> Method:api.ts:Real.f#0',
      'Method:api.ts:Real.run#1 -> Method:api.ts:Real.run.f@11:15#0',
    ],
    ({ graph, repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) {
        const sites = compilerReport(repoPath, ['wrong.ts:2:46 TS2339', 'wrong.ts:3:42 TS2339'])
          .CALLS.sites;
        assert.deepEqual(
          sites.map(({ target }) => target),
          ['api.ts#6:37', 'api.ts#8:22', 'api.ts#12:15', 'api.ts#11:2'],
        );
      }
      const edges = (type: 'HAS_METHOD' | 'METHOD_IMPLEMENTS') =>
        [...graph.iterRelationshipsByType(type)]
          .map(({ sourceId, targetId }) => sourceId + ' -> ' + targetId)
          .sort();
      assert.deepEqual(edges('METHOD_IMPLEMENTS'), [
        'Method:Widget.vue:Model.run -> Method:Widget.vue:Service.run',
        'Method:api.ts:Model.run#2 -> Method:api.ts:Service.run#2@2:2',
      ]);
      assert.deepEqual(edges('HAS_METHOD'), [
        'Class:Widget.vue:Model -> Method:Widget.vue:Model.run',
        'Class:Widget.vue:Real -> Method:Widget.vue:Real.check',
        'Class:Widget.vue:Real -> Method:Widget.vue:Real.f',
        'Class:Widget.vue:Real -> Method:Widget.vue:Real.run',
        'Class:api.ts:Model -> Method:api.ts:Model.run#2',
        'Class:api.ts:Real -> Method:api.ts:Real.check#0',
        'Class:api.ts:Real -> Method:api.ts:Real.f#0',
        'Class:api.ts:Real -> Method:api.ts:Real.run#1',
        'Interface:Widget.vue:Service -> Method:Widget.vue:Service.run',
        'Interface:api.ts:Service -> Method:api.ts:Service.run#2@2:2',
        'Interface:api.ts:Service -> Method:api.ts:Service.run#2@3:2',
        'TypeAlias:Widget.vue:State -> Method:Widget.vue:State.f',
        'TypeAlias:api.ts:State -> Method:api.ts:State.f#0',
      ]);
    },
  );
});

it('keeps a generic constraint distinct from the class method it resembles', async () => {
  await assertCachedCalls(
    {
      'generic.ts': `export interface Host { f(): number }
export class Missing<T extends { f(): string }> implements Host {}
export class Real<T extends { f(): string }> implements Host {
  state!: { f(): string }
  f(): number { return 1 }
}
export interface Box<T extends { f(): number }> { state: { f(): string }; read(): T }
export type Memo<T extends { f(): number }> = { get(): T }
export function check(value: Real<{ f(): string }>) { return value.f() }`,
    },
    ['Function:generic.ts:check -> Method:generic.ts:Real.f#0'],
    ({ graph, repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) {
        const sites = compilerReport(repoPath, ['generic.ts:2:13 TS2420']).CALLS.sites;
        assert.deepEqual(
          sites.map(({ target }) => target),
          ['generic.ts#5:2'],
        );
      }
      assert.equal(graph.getNode('Method:generic.ts:Real.f#0')?.properties.startLine, 4);
      assert.deepEqual(
        [...graph.iterRelationshipsByType('METHOD_IMPLEMENTS')].map(({ sourceId, targetId }) => [
          sourceId,
          targetId,
        ]),
        [['Method:generic.ts:Real.f#0', 'Method:generic.ts:Host.f#0']],
      );
      assert.deepEqual(
        [...graph.iterRelationshipsByType('HAS_METHOD')].map(({ targetId }) => targetId).sort(),
        [
          'Method:generic.ts:Box.read#0',
          'Method:generic.ts:Host.f#0',
          'Method:generic.ts:Memo.get#0',
          'Method:generic.ts:Real.f#0',
        ],
      );
    },
  );
});

it('matches imported overload results by declaration and rejects a same-name local class', async () => {
  await assertContracts(
    {
      'contract.ts': `export class Product { private tag = 0; }
export interface Contract {
  find(x: string): Product;
  find(x: number): Product;
}`,
      'implementation.ts': `import { Contract, Product as ImportedProduct } from './contract.js';
export class Repo implements Contract {
  find(x: number): ImportedProduct;
  find(x: string): ImportedProduct;
  find(x: string | number): ImportedProduct { throw x; }
}`,
      'decoy.ts': `import { Contract } from './contract.js';
class Product { private tag=1; }
export class Incorrect implements Contract {
  find(x: number): Product;
  find(x: string): Product;
  find(x: string | number): Product { throw x; }
}`,
    },
    ['decoy.ts:4:2 TS2416', 'decoy.ts:5:2 TS2416', 'decoy.ts:6:2 TS2416'],
    [['Method:implementation.ts:Repo.find#1', 'Method:contract.ts:Contract.find#1@3:2']],
  );
});

it('accepts contract signatures covered by public overloads in either order', async () => {
  await assertContracts(
    {
      'wide.ts': `interface Contract {
  find(x: string): string;
  find(x: number): string;
}
export class Wide implements Contract {
  find(x: string | number): string;
  find(x: boolean): string;
  find(x: string | number | boolean): string { throw x; }
}
export class Narrow implements Contract {
  find(x: number): string;
  find(x: boolean): string;
  find(x: string | number | boolean): string { throw x; }
}
export class WrongReturn implements Contract {
  find(x: string | number): number;
  find(x: boolean): number;
  find(x: string | number | boolean): number { throw x; }
}
export class Second implements Contract {
  find(x: boolean): string;
  find(x: number | string): string;
  find(x: string | number | boolean): string { throw x; }
}
export class Split implements Contract {
  find(x: boolean | number): string;
  find(x: string): string;
  find(x: string | number | boolean): string { throw x; }
}`,
    },
    [11, 12, 13, 16, 17, 18].map((line) => 'wide.ts:' + line + ':2 TS2416'),
    ['Second', 'Split', 'Wide'].map((owner) => [
      'Method:wide.ts:' + owner + '.find#1',
      'Method:wide.ts:Contract.find#1@2:2',
    ]),
  );
});

it('uses each declaration’s imports for generic bases, composite types and mixed overloads', async () => {
  await assertContracts(
    {
      'model.ts': `export class Product { private tag = 1; }
export interface Base<Product> {
  load(x: number): Product;
  load(x: string): Product;
}
export interface Save {
  save(value: Product[]): Promise<Product>;
  save(value: string): Promise<Product>;
}
export interface Setter {
  set(value:Product, key:string):Product;
  set(value:Product, key:number):Product;
}
export interface Pair {
  put(x: string, y?: number): Product;
  put(x: number, y?: string): Product;
}
export class Parent<T> {
  load(x: number): T;
  load(x: string): T;
  load(x: number | string): T { throw x; }
}`,
      'ok.ts': `import { Product as Left, Product as Right, Base, Save, Setter, Pair, Parent } from './model.js';
export class Through extends Parent<Left> implements Base<Right> {}
export class Good implements Save {
  save(x: Left[]): Promise<Right>;
  save(x: string): Promise<Right>;
  save(x: Left[] | string): Promise<Right> { throw x; }
}
export class Both implements Setter {
  set(x: Left, key: string | number): Right;
  set(x: boolean): Right;
  set(x: Left | boolean, key?: string | number): Right { throw x; }
}
export class Trailing implements Pair {
  put(x: number | string, y?: number | string): Left { throw y; }
}`,
      'bad.ts': `import { Product as Real, Base, Save, Setter, Pair, Parent } from './model.js';
class Product {private tag = 1;}
export class WrongBase extends Parent<Product> implements Base<Real> {}
export class BadInput implements Save {
  save(x: Product[]): Promise<Real>;
  save(x: string): Promise<Real>;
  save(x: Product[] | string): Promise<Real> { throw x; }
}
export class BadReturn implements Save {
  save(x: Real[]): Promise<Product>;
  save(x: string): Promise<Product>;
  save(x: Real[] | string): Promise<Product> { throw x; }
}
export class Bad implements Setter {
  set(x: Product, key: string | number): Real;
  set(x: boolean): Real;
  set(x: Product | boolean, key?: string | number): Real { throw x; }
}
export class Required implements Pair {
  put(x: string | number = 0, y: string | number): Real { throw y; }
}`,
    },
    [
      'bad.ts:3:13 TS2420',
      ...[5, 6, 7, 10, 11, 12, 15, 16, 17, 20].map((line) => 'bad.ts:' + line + ':2 TS2416'),
    ].sort(),
    [
      ['Method:model.ts:Parent.load#1', 'Method:model.ts:Base.load#1@3:2'],
      ['Method:ok.ts:Both.set#2', 'Method:model.ts:Setter.set#2@11:2'],
      ['Method:ok.ts:Good.save#1', 'Method:model.ts:Save.save#1@7:2'],
      ['Method:ok.ts:Trailing.put#2', 'Method:model.ts:Pair.put#2@15:2'],
    ],
  );
});

it('keeps property labels and nested type operands separate in overload results', async () => {
  await assertContracts(
    {
      'library.ts': `export class Product { private tag = 1; }
export interface Api {
  find(x: number): { value: Product };
  find(x: string): { value: Product };
}
export interface FunctionApi {
  create(x: number): () => Product;
  create(x: string): () => Product;
}`,
      'impl.ts': `import { Api, FunctionApi, Product as Item } from './library.js';
class Product { private tag = 1; }
export class Decoy implements Api {
  find(x: number): { value: Product };
  find(x: string): { value: Product };
  find(x: string | number): { value: Product } { throw x; }
}
export class Real implements Api {
  find(x: number): { value: Item };
  find(x: string): { value: Item };
  find(x: string | number): { value: Item } { throw x; }
}
export class Bad implements FunctionApi {
  create(x: number): () => Product;
  create(x: string): () => Product;
  create(x: string | number): () => Product { throw x; }
}
export class Good implements FunctionApi {
  create(x: number): () => Item;
  create(x: string): () => Item;
  create(x: string | number): () => Item { throw x; }
}`,
    },
    [4, 5, 6, 14, 15, 16].map((line) => 'impl.ts:' + line + ':2 TS2416').sort(),
    [
      ['Method:impl.ts:Good.create#1', 'Method:library.ts:FunctionApi.create#1@7:2'],
      ['Method:impl.ts:Real.find#1', 'Method:library.ts:Api.find#1@3:2'],
    ],
  );
});

it('matches a union of imported parameter types without treating declarations as numbers', async () => {
  await assertContracts(
    {
      'types.ts': `export class A { private id = 1; }
export class B { private id = 2; }
export interface Foo {
  value(x: A): string;
  value(x: B): string;
}
export interface Alias {
  get(x: number): A;
  get(x: string): A;
}`,
      'impl.ts': `import { A as First, B as Second, Foo, Alias } from './types.js';
export class Negative implements Foo {
  value(x: number): string;
  value(x: string): string;
  value(x: number | string): string { throw x; }
}
export class Positive implements Foo {
  value(x: First | Second): string;
  value(x: string): string;
  value(x: First | Second | string): string { throw x; }
}
export class Fake implements Alias {
  get(x: number): 0;
  get(x: string): 0;
  get(x: number | string): 0 { throw x; }
}`,
    },
    [3, 4, 5, 13, 14, 15].map((line) => 'impl.ts:' + line + ':2 TS2416').sort(),
    [['Method:impl.ts:Positive.value#1', 'Method:types.ts:Foo.value#1@4:2']],
  );
});

it('keeps class parameters distinct from the declarations they shadow', async () => {
  await assertContracts(
    {
      'lib.ts': `export class Product { private tag = 1; }
export interface Contract {
  find(x: Product): Product;
  find(x: string): Product;
}
export interface Lookup {
  use(x: number): Product;
  use(x: string): Product;
}`,
      'impl.ts': `import { Product, Contract, Lookup } from './lib.js';
export class SameSpelling implements Lookup {
  use(x: string): Product;
  use(x: number): Product;
  use(x: string | number): Product { throw x; }
}
export class SameSpellingParameter implements Contract {
  find(x: Product): Product;
  find(x: string): Product;
  find(x: Product | string): Product { throw x; }
}
export class Generic<Product> implements Lookup {
  use(x: number): Product;
  use(x: string): Product;
  use(x: number | string): Product { throw x; }
}
export class Doubled<Product> implements Contract {
  find(x: Product): Product;
  find(x: string): Product;
  find(x: Product | string): Product { throw x; }
}`,
    },
    [13, 14, 15, 18, 19, 20].map((line) => 'impl.ts:' + line + ':2 TS2416'),
    [
      ['Method:impl.ts:SameSpelling.use#1', 'Method:lib.ts:Lookup.use#1@7:2'],
      ['Method:impl.ts:SameSpellingParameter.find#1', 'Method:lib.ts:Contract.find#1@3:2'],
    ],
  );
});

it('allows a variadic overload with a wider fixed prefix and rejects a narrower one', async () => {
  await assertContracts(
    {
      'app.ts': `interface Required {
  read(x: number, ...args: string[]): string;
  read(x: string, ...args: number[]): number;
}
interface Optional {
  read(x?: number, ...args: string[]): string;
  read(x: string, ...args: number[]): number;
}
export class Wide implements Required, Optional {
  read(x?: number, ...args: string[]): string;
  read(x: string, ...args: number[]): number;
  read(...args: any[]): any { throw 0; }
}
export class Tight implements Required, Optional {
  read(x: number, ...args: string[]): string;
  read(x: string, ...args: number[]): number;
  read(...args: any[]): any { throw 0; }
}`,
    },
    [],
    [
      ['Method:app.ts:Tight.read', 'Method:app.ts:Required.read#2@2:2'],
      ['Method:app.ts:Wide.read', 'Method:app.ts:Optional.read#2@6:2'],
      ['Method:app.ts:Wide.read', 'Method:app.ts:Required.read#2@2:2'],
    ],
  );
});

it('retains omitted void unions and Array rests in the applicable overloads', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class First { read() {return 1} }
export class Second { read() {return 2} }
export function array(done: void, ...args: Array<string>): First;
export function array(): Second;
export function array(done?: void, ...args: string[]): First | Second { throw 1 }
export function union(done: void | string, ...args: []): First;
export function union(): Second;
export function union(done?: string | void): First | Second { throw 1 }
export function later(done: void | string, ...args: [number]): First;
export function later(): Second;
export function later(...args: unknown[]): First | Second { throw 1 }
export function undef(done: undefined, ...args: []): First;
export function undef(): Second;
export function undef(...args: unknown[]): First | Second { throw 1 }`,
      'app.ts': `import { array, union, later, undef } from './lib.js';
export function one() { array().read() }
export function two() { union().read() }
export function three() { later().read() }
export function four() { undef().read() }`,
    },
    [
      'Function:app.ts:one -> Function:lib.ts:array',
      'Function:app.ts:one -> Method:lib.ts:First.read#0',
      'Function:app.ts:two -> Function:lib.ts:union',
      'Function:app.ts:two -> Method:lib.ts:First.read#0',
      'Function:app.ts:three -> Function:lib.ts:later',
      'Function:app.ts:three -> Method:lib.ts:Second.read#0',
      'Function:app.ts:four -> Function:lib.ts:undef',
      'Function:app.ts:four -> Method:lib.ts:Second.read#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        assert.deepEqual(
          compilerReport(repoPath)
            .CALLS.sites.filter(
              ({ target }) => target.startsWith('lib.ts#1:') || target.startsWith('lib.ts#2:'),
            )
            .map(({ target }) => target),
          ['lib.ts#1:21', 'lib.ts#1:21', 'lib.ts#2:22', 'lib.ts#2:22'],
        );
    },
  );
});

it('applies omitted void prefixes to fluent calls and grouped overloads', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `type Done = void | string;
export class Flow {
  read() {}
  union(done: void | string, ...xs: []) { return this; }
  group(done: (void), ...xs: string[]) { return this; }
  tuple(done: (void), ...xs: [void | number]) { return this; }
  alias(done: Done, ...xs: []) { return this; }
  later(done: void | string, ...xs: [number]) { return this; }
  absorbed(done: void | unknown, ...xs: []) { return this; }
  callback(done: () => void, ...xs: []) { return this; }
}
export class First { read() {} }
export class Second { read() {} }
export function pick(done: (void), ...xs: []): First;
export function pick(): Second;
export function pick(...xs: unknown[]): First | Second { throw 1; }`,
      'app.ts': `import { Flow, pick } from './lib.js';
export function union(f: Flow) { f.union().read(); }
export function group(f: Flow) { f.group().read(); }
export function tuple(f: Flow) { f.tuple().read(); }
export function alias(f: Flow) { f.alias().read(); }
export function later(f: Flow) { f.later().read(); }
export function absorbed(f: Flow) { f.absorbed().read(); }
export function callback(f: Flow) { f.callback().read(); }
export function selected() { pick().read(); }`,
    },
    [
      ...['union', 'group', 'tuple', 'alias'].flatMap((name) => [
        `Function:app.ts:${name} -> Method:lib.ts:Flow.${name}`,
        `Function:app.ts:${name} -> Method:lib.ts:Flow.read#0`,
      ]),
      'Function:app.ts:selected -> Function:lib.ts:pick',
      'Function:app.ts:selected -> Method:lib.ts:First.read#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { sites } = compilerReport(repoPath, [
        'app.ts:6:35 TS2554',
        'app.ts:7:38 TS2554',
        'app.ts:8:38 TS2554',
      ]).CALLS;
      assert.deepEqual(
        sites.filter(({ start }) => start === '9:29').map(({ target }) => target),
        ['lib.ts#12:21', 'lib.ts#14:7'],
      );
    },
  );
});

it('keeps fixed array parameters distinct from scalar overload contracts', async () => {
  await assertContracts(
    {
      'contract.ts': `export interface Scalar {
  send(key: string, data: number): string;
  send(key: number, data: number): string;
}
export interface Sequence {
  send(key: string, data: number[]): string;
  send(key: number, data: number[]): string;
}`,
      'implementation.ts': `import { Scalar, Sequence } from './contract.js';
export class Packet implements Scalar, Sequence {
  send(key: string | number, data: number[]): string { return ''; }
}
export class One implements Scalar, Sequence {
  send(key: string | number, data: number): string { return ''; }
}`,
    },
    ['implementation.ts:3:2 TS2416', 'implementation.ts:6:2 TS2416'],
    [
      ['Method:implementation.ts:One.send#2', 'Method:contract.ts:Scalar.send#2@2:2'],
      ['Method:implementation.ts:Packet.send#2', 'Method:contract.ts:Sequence.send#2@6:2'],
    ],
  );
});

it('distinguishes a readonly outer array from readonly elements in method contracts', async () => {
  await assertContracts(
    {
      'contract.ts': `export interface Matrices {
  fixed(key: number, data: ReadonlyArray<number>[]): string;
  fixed(key: string, data: ReadonlyArray<number>[]): string;
  many(key: number, ...data: ReadonlyArray<number>[][]): string;
  many(key: string, ...data: ReadonlyArray<number>[][]): string;
}`,
      'impl.ts': `import { Matrices } from './contract.js';
export class Compatible implements Matrices {
  fixed(key: number | string, data: (readonly number[])[]): string { return ''; }
  many(key: number | string, ...data: (readonly number[])[][]): string { return ''; }
}
export class Crossed implements Matrices {
  fixed(key: number | string, data: readonly number[][]): string { return ''; }
  many(key: number | string, ...data: (readonly number[][])[]): string { return ''; }
}`,
    },
    ['impl.ts:7:2 TS2416', 'impl.ts:8:2 TS2416'],
    [
      ['Method:impl.ts:Compatible.fixed#2', 'Method:contract.ts:Matrices.fixed#2@2:2'],
      ['Method:impl.ts:Compatible.many', 'Method:contract.ts:Matrices.many#2@4:2'],
    ],
  );
});

it('tests the complete union in both directions for a repeated method parameter', async () => {
  await assertContracts(
    {
      'contract.ts': `export class Id {private id = 1}
export interface Visitor {
  visit(key: string, ...values: (Id | number)[]): string;
  visit(key: number, ...values: (Id | number)[]): string;
}`,
      'implementation.ts': `import { Visitor, Id } from './contract.js';
export class Narrow implements Visitor {
  visit(key: string | number, ...values: (Id | 1)[]): string { return ''; }
}
export class Wide implements Visitor {
  visit(key: string | number, ...values: (object | number)[]): string { return ''; }
}
export class Partial implements Visitor {
  visit(key: string | number, ...values: (Id | string)[]): string { return ''; }
}
export class Crossing implements Visitor {
  visit(key: string | number, ...values: (object | 1)[]): string { return ''; }
}`,
    },
    ['implementation.ts:9:2 TS2416', 'implementation.ts:12:2 TS2416'],
    ['Narrow', 'Wide'].map((owner) => [
      'Method:implementation.ts:' + owner + '.visit',
      'Method:contract.ts:Visitor.visit#2@3:2',
    ]),
  );
});

it('checks global array declarations where a contract names its rest arguments', async () => {
  await assertContracts(
    {
      'contract.ts': `export interface Channel {
  send(key: number, ...args: globalThis.Array<number>): string;
  send(key: string, ...args: globalThis.ReadonlyArray<number>): string;
}`,
      'impl.ts': `import { Channel } from './contract.js';
type Array<T> = [T, string];
export class Numeric implements Channel {
  send(key: number | string, ...args: number[]): string { return ''; }
}
export class Qualified implements Channel {
  send(key: number | string, ...args: globalThis.Array<number>): string { return ''; }
}
export class Shadow implements Channel {
  send(key: number | string, ...args: Array<number>): string { return ''; }
}`,
      'shadow.ts': `import { Channel } from './contract.js';
namespace globalThis { export type Array<T> = [T, string]; }
export class Local implements Channel {
  send(key: number | string, ...args: globalThis.Array<number>): string { return ''; }
}`,
    },
    ['impl.ts:10:2 TS2416', 'shadow.ts:4:2 TS2416'],
    ['Numeric', 'Qualified'].map((owner) => [
      'Method:impl.ts:' + owner + '.send',
      'Method:contract.ts:Channel.send#2@2:2',
    ]),
  );
});

it('keeps each sequence intact when comparing rest unions and required tuple suffixes', async () => {
  await assertContracts(
    {
      'contract.ts': `export interface Batch {
  send(key: number, ...args: [number]): string;
  send(key: string, ...args: [number, number]): string;
}
export interface Labelled {
  send(key: number, ...args: [...number[], string]): string;
  send(key: string, ...args: [...number[], string]): string;
}
export interface Either {
  send(key: number, ...args: number[] | string[]): string;
  send(key: string, ...args: number[] | string[]): string;
}
export interface Empty {
  send(key: number, ...args: []): string;
  send(key: number | string, ...args: []): string;
}`,
      'impl.ts': `import { Batch, Labelled, Either, Empty } from './contract.js';
export class Separate implements Batch, Labelled {
  send(key: number | string, ...args: number[] | string[]): string { return ''; }
}
export class Mixed implements Labelled {
  send(key: number | string, ...args: (number | string)[]): string { return ''; }
}
export class Short implements Either {
  send(key: number | string, ...args: []): string { return ''; }
}
export class Narrow implements Empty {
  send(key: 1, ...args: number[] | string[]): string { return ''; }
}`,
    },
    ['impl.ts:12:2 TS2416', 'impl.ts:3:2 TS2416', 'impl.ts:9:2 TS2416'],
    [
      ['Method:impl.ts:Mixed.send', 'Method:contract.ts:Labelled.send#2@6:2'],
      ['Method:impl.ts:Separate.send', 'Method:contract.ts:Batch.send#2@2:2'],
    ],
  );
});

it('aligns fixed tuples with required suffixes and complete alternatives', async () => {
  await assertContracts(
    {
      'api.ts': `export interface Event {
  emit(key: number, ...args: [...number[], string]): string;
  emit(key: string, ...args: [...number[], string]): string;
  pick(key: number, ...args: [number] | [string]): string;
  pick(key: string, ...args: [number] | [string]): string;
  data(key: string, values: [number?]): string;
  data(key: number, values: [number?]): string;
}`,
      'impl.ts': `import { Event } from './api.js';
export class Matching implements Event {
  emit(key: string | number, ...args: [number, string]): string { return ''; }
  pick(key: string | number, ...args: [number | string]): string { return ''; }
  data(key: string | number, values: [number]): string { return ''; }
}
export class Wrong implements Event {
  emit(key: string | number, ...args: [string, number]): string { return ''; }
  pick(key: string | number, ...args: [boolean]): string { return ''; }
  data(key: string | number, values: [number, number]): string { return ''; }
}`,
    },
    ['impl.ts:10:2 TS2416', 'impl.ts:8:2 TS2416', 'impl.ts:9:2 TS2416'],
    [
      ['Method:impl.ts:Matching.data#2', 'Method:api.ts:Event.data#2@6:2'],
      ['Method:impl.ts:Matching.emit', 'Method:api.ts:Event.emit#2@2:2'],
      ['Method:impl.ts:Matching.pick', 'Method:api.ts:Event.pick#2@4:2'],
    ],
  );
});

it('checks the preceding argument when a tuple removes the final rest position', async () => {
  await assertContracts(
    {
      'app.ts': `interface Tail {
  run(key: number, ...args: [...string[], unknown]): string;
  run(key: string, ...args: [...string[], unknown]): string;
}
interface Empty {
  run(key: number, ...args: []): string;
  run(key: number | string, ...args: []): string;
}
export class Optional implements Tail {
  run(key: number | string, ...args: [void]): string { return ''; }
}
export class Wide implements Empty {
  run(key: number | string, ...args: number[] | string[]): string { return ''; }
}
export class Narrow implements Empty {
  run(key: 1, ...args: number[] | string[]): string { return ''; }
}
export class Required implements Empty {
  run(key: number | string, ...args: [number] | [string]): string { return ''; }
}`,
    },
    ['app.ts:10:2 TS2416', 'app.ts:16:2 TS2416', 'app.ts:19:2 TS2416'],
    [['Method:app.ts:Wide.run', 'Method:app.ts:Empty.run#2@6:2']],
  );
});

describe('exact optional tuple slots in method contracts', () => {
  const result = useFixture('ts-optional-tuple-contracts', {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { strict: true, exactOptionalPropertyTypes: true, noEmit: true },
    }),
    'app.ts': `interface Rows {
  take(key: string, values: [number?]): string;
  take(key: number, values: [number?]): string;
  tail(key: string, ...values: [...number[], unknown]): string;
  tail(key: number, ...values: [...number[], unknown]): string;
}
export class Present implements Rows {
  take(key: string | number, values: [1]): string { return ''; }
  tail(key: string | number, ...values: [number, number]): string { return ''; }
}
export class Absent implements Rows {
  take(key: string | number, values: [number | undefined]): string { return ''; }
  tail(key: string | number, ...values: [number, number?]): string { return ''; }
}`,
  });
  it('requires a present tuple value for a suffix and preserves exact optional slots', () => {
    const { repoPath, graph } = result();
    compilerReport(repoPath, ['app.ts:12:2 TS2416', 'app.ts:13:2 TS2416']);
    assert.deepEqual(
      [...graph.iterRelationshipsByType('METHOD_IMPLEMENTS')]
        .map(({ sourceId, targetId }) => [sourceId, targetId])
        .sort(),
      [
        ['Method:app.ts:Present.tail', 'Method:app.ts:Rows.tail#2@4:2'],
        ['Method:app.ts:Present.take#2', 'Method:app.ts:Rows.take#2@2:2'],
      ],
    );
  });
});

it('distinguishes callback results from arrays of callbacks in method contracts', async () => {
  await assertContracts(
    {
      'app.ts': `interface Data {
  read(key: number, items: (() => number)[]): string;
  read(key: string, items: (() => number)[]): string;
  next(key: number, load: () => readonly number[]): string;
  next(key: string, load: () => readonly number[]): string;
  save(key: number, item: { f(): number[] }): string;
  save(key: string, item: { f(): number[] }): string;
}
interface WithKey {
  next(key: number, load: (id: number) => number[]): string;
  next(key: string, load: (id: number) => number[]): string;
}
export class Accepts implements Data {
  read(key: number | string, items: object[]): string { return ''; }
  next(key: number | string, load: (id: number) => number[]): string { return ''; }
  save(key: number | string, item: object): string { return ''; }
}
export class Wrong implements Data {
  read(key: number | string, items: (() => string)[]): string { return ''; }
  next(key: number | string, load: (id: number) => string[]): string { return ''; }
  save(key: number | string, item: number): string { return ''; }
}
export class Missing implements WithKey {
  next(key: number | string, load: () => number[]): string { return ''; }
}`,
    },
    ['app.ts:19:2 TS2416', 'app.ts:20:2 TS2416', 'app.ts:21:2 TS2416', 'app.ts:24:2 TS2416'],
    [
      ['Method:app.ts:Accepts.next#2', 'Method:app.ts:Data.next#2@4:2'],
      ['Method:app.ts:Accepts.read#2', 'Method:app.ts:Data.read#2@2:2'],
      ['Method:app.ts:Accepts.save#2', 'Method:app.ts:Data.save#2@6:2'],
    ],
  );
});

it('requires a proven array element before matching an empty tuple', async () => {
  await assertContracts(
    {
      'app.ts': `interface Rows {
  send(key: number, data: number[]): string;
  send(key: string, data: number[]): string;
}
interface Factory {
  send(key: number, data: () => number[]): string;
  send(key: string, data: () => number[]): string;
}
export class Empty implements Rows, Factory {
  send(key: string | number, data: []): string { return ''; }
}`,
    },
    ['app.ts:10:2 TS2416'],
    [['Method:app.ts:Empty.send#2', 'Method:app.ts:Rows.send#2@2:2']],
  );
});

it('checks each fixed overload against the typed rest positions of an implementation', async () => {
  await assertContracts(
    {
      'api.ts': `export interface Lookup {
  find(x: string): string;
  find(x: number): string;
}
export interface Pair {
  find(x: string, y: number): string;
  find(x: number, y: string): string;
}
export interface Open {
  find(...xs: string[]): string;
  find(...xs: number[]): string;
}
export interface Optional {
  find(x?: string): string;
  find(x?: number): string;
}`,
      'impl.ts': `import { Lookup, Pair, Open, Optional } from './api.js';
export class Mixed implements Lookup, Pair {
  find(...xs: (string | number)[]): string { return ''; }
}
export class Partial implements Lookup {
  find(...xs: string[]): string { return ''; }
}
export class Extra implements Lookup {
  find(...xs: [string | number, number]): string { return ''; }
}
export class Wrong implements Lookup {
  find(...xs: boolean[]): string { return ''; }
}
export class Fixed implements Open {
  find(x: number | string): string { return ''; }
}
export class Tuple implements Pair {
  find(...xs: [number | string, number | string]): string { return ''; }
}
export class First implements Pair {
  find(x: number | string, ...ys: number[]): string { return ''; }
}
export class Missing implements Optional {
  find(...xs: (string | number)[]): string { return ''; }
}
export class Nullable implements Optional {
  find(...xs: (string | number | undefined)[]): string { return ''; }
}`,
    },
    [
      'impl.ts:12:2 TS2416',
      'impl.ts:21:2 TS2416',
      'impl.ts:24:2 TS2416',
      'impl.ts:6:2 TS2416',
      'impl.ts:9:2 TS2416',
    ],
    [
      ['Method:impl.ts:Fixed.find#1', 'Method:api.ts:Open.find#1@10:2'],
      ['Method:impl.ts:Mixed.find', 'Method:api.ts:Lookup.find#1@2:2'],
      ['Method:impl.ts:Mixed.find', 'Method:api.ts:Pair.find#2@6:2'],
      ['Method:impl.ts:Nullable.find', 'Method:api.ts:Optional.find#1@14:2'],
      ['Method:impl.ts:Tuple.find', 'Method:api.ts:Pair.find#2@6:2'],
    ],
  );
});

it('matches a single array rest implementation to each public overload', async () => {
  await assertContracts(
    {
      'api.ts': `export interface Lookup {
  find(...xs: string[]): string;
  find(...xs: number[]): string;
}`,
      'app.ts': `import { Lookup } from './api.js';
export class Mixed implements Lookup {
  find(...xs: (string | number)[]): string { return ''; }
}
export class Generic implements Lookup {
  find(...xs: Array<number | string>): string { return ''; }
}
export class Readonly implements Lookup {
  find(...xs: readonly (number | string)[]): string { return ''; }
}`,
      'decoys.ts': `import { Lookup } from './api.js';
type Array<T> = [boolean];
export class Shadow implements Lookup {
  find(...xs: Array<number | string>): string { return ''; }
}
export class Narrow implements Lookup {
  find(...xs: string[]): string { return ''; }
}
export class Fixed implements Lookup {
  find(xs: (string | number)[]): string { return ''; }
}
export class WrongPrefix implements Lookup {
  find(first: boolean, ...xs: (string | number)[]): string { return ''; }
}
export class Optional implements Lookup {
  find?(...xs: (string | number)[]): string { return ''; }
}`,
      'blocked.ts': `import { Lookup } from './api.js';
import type { ReadonlyArray } from './missing.js';
type Array<T> = [T, T];
export class Pair implements Lookup {
  find(...xs: Array<boolean>): string { return ''; }
}
export class Unresolved implements Lookup {
  find(...xs: ReadonlyArray<string | number>): string { return ''; }
}`,
      'generic.ts': `import { Lookup } from './api.js';
export class Parameter<Array extends boolean[]> implements Lookup {
  find(...xs: Array<string | number>): string { return ''; }
}`,
    },
    [
      'blocked.ts:2:35 TS2307',
      'blocked.ts:5:2 TS2416',
      ...[4, 7, 10, 13, 16].map((line) => 'decoys.ts:' + line + ':2 TS2416'),
      'generic.ts:3:14 TS2315',
    ],
    ['Generic', 'Mixed', 'Readonly'].map((owner) => [
      'Method:app.ts:' + owner + '.find',
      'Method:api.ts:Lookup.find#1@2:2',
    ]),
  );
});

it('compares the receiver, fixed prefix and declared element owner of a repeated rest', async () => {
  await assertContracts(
    {
      'api.ts': `export class Key { private id = 1; }
export class Entry { private id = 2; }
export interface Store<T> {
  save(this: T, id: number, ...xs: Key[]): string;
  save(this: T, id: string, ...xs: Entry[]): string;
}`,
      'app.ts': `import { Store, Key as Model, Entry } from './api.js';
class Key { private id = 1; }
export class Correct implements Store<Model> {
  save(this: Model, id: number | string, ...xs: (Entry | Model)[]): string { return ''; }
}
export class WrongOwner implements Store<Model> {
  save(this: Model, id: number | string, ...xs: (Entry | Key)[]): string { return ''; }
}
export class WrongHead implements Store<Model> {
  save(this: Model, id: string, ...xs: (Entry | Model)[]): string { return ''; }
}
export class WrongReceiver implements Store<Model> {
  save(this: Key, id: number | string, ...xs: (Entry | Model)[]): string { return ''; }
}
export class Free<T> implements Store<Model> {
  save(this: T, id: number | string, ...xs: (Entry | Model)[]): string { return ''; }
}`,
    },
    ['app.ts:7:2 TS2416', 'app.ts:10:2 TS2416', 'app.ts:13:2 TS2416', 'app.ts:16:2 TS2416'],
    [['Method:app.ts:Correct.save', 'Method:api.ts:Store.save#2@4:2']],
  );
});

it('requires declaration evidence even when both rest spellings agree', async () => {
  await assertContracts(
    {
      'api.ts': `import type { Array } from './missing.js';
export interface Lookup {
  pick(id: number, ...xs: Array<string>): string;
  pick(id: string, ...xs: Array<number>): string;
}
export interface Store {
  save(id: number, ...xs: Missing[]): string;
  save(id: string, ...xs: Missing[]): string;
}
export class Item {}
export interface Verified {
  save(id: number, ...xs: Item[]): string;
  save(id: string, ...xs: Item[]): string;
}`,
      'app.ts': `import { Lookup, Store, Item, Verified } from './api.js';
import type { Array } from './missing.js';
export class Repo implements Lookup, Store {
  pick(id: number | string, ...xs: Array<string | number>): string { return ''; }
  save(id: number | string, ...xs: Missing[]): string { return ''; }
}
export class Real implements Verified {
  save(id: number | string, ...xs: Item[]): string { return ''; }
}`,
    },
    [
      'api.ts:1:27 TS2307',
      'api.ts:7:26 TS2304',
      'api.ts:8:26 TS2304',
      'app.ts:2:27 TS2307',
      'app.ts:5:35 TS2304',
    ],
    [['Method:app.ts:Real.save', 'Method:api.ts:Verified.save#2@12:2']],
  );
});

it('keeps a valid rest method together with its result and rejects invalid chains', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Entry { read() {return 1} }
type Done = void;
export class Box {
  union(done: string | void, ...args: []): Entry {throw 1}
  array(done: void, ...args: Array<string>): Entry {throw 1}
  wrapped(done: Done, ...args: [number?, ...ReadonlyArray<string>]): Entry {throw 1}
  required(done: void, ...args: [number]): Entry {throw 1}
  undef(done: undefined, ...args: []): Entry {throw 1}
  top(done: unknown | void, ...args: []): Entry {throw 1}
  callback(done: () => void, ...args: []): Entry {throw 1}
}`,
      'app.ts': `import { Box } from './lib.js';
export function first(b: Box) { return b.union().read() }
export function second(b: Box) { return b.array().read() }
export function third(b: Box) { return b.wrapped().read() }
export function supplied(b: Box) { return b.array(undefined, 's').read() }
export function missing(b: Box) { return b.required().read() }
export function undef(b: Box) { return b.undef().read() }
export function top(b: Box) { return b.top().read() }
export function callback(b: Box) { return b.callback().read() }
export function wrong(b: Box) { return b.array(undefined, 1).read() }`,
      'shadow.ts': `import { Entry } from './lib.js';
type Array<T> = [T];
class Box { array(done: void, ...args: Array<string>): Entry {throw 1} }
export function blocked(b: Box) { return b.array().read() }
export function exact(b: Box) { return b.array(undefined, 's').read() }`,
    },
    [
      'Function:app.ts:first -> Method:lib.ts:Box.union',
      'Function:app.ts:first -> Method:lib.ts:Entry.read#0',
      'Function:app.ts:second -> Method:lib.ts:Box.array',
      'Function:app.ts:second -> Method:lib.ts:Entry.read#0',
      'Function:app.ts:third -> Method:lib.ts:Box.wrapped',
      'Function:app.ts:third -> Method:lib.ts:Entry.read#0',
      'Function:app.ts:supplied -> Method:lib.ts:Box.array',
      'Function:app.ts:supplied -> Method:lib.ts:Entry.read#0',
      'Function:shadow.ts:exact -> Method:shadow.ts:Box.array',
      'Function:shadow.ts:exact -> Method:lib.ts:Entry.read#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const sites = compilerReport(repoPath, [
        'app.ts:10:58 TS2345',
        'app.ts:6:43 TS2554',
        'app.ts:7:41 TS2554',
        'app.ts:8:39 TS2554',
        'app.ts:9:44 TS2554',
        'shadow.ts:4:43 TS2554',
      ]).CALLS.sites;
      assert.deepEqual(
        sites
          .filter(
            ({ file, start }) =>
              (file === 'app.ts' && Number.parseInt(start, 10) < 6) ||
              (file === 'shadow.ts' && start === '5:39'),
          )
          .map(({ file, start, target }) => [file, start, target]),
        [
          ['app.ts', '2:39', 'lib.ts#1:21'],
          ['app.ts', '2:39', 'lib.ts#4:2'],
          ['app.ts', '3:40', 'lib.ts#1:21'],
          ['app.ts', '3:40', 'lib.ts#5:2'],
          ['app.ts', '4:39', 'lib.ts#1:21'],
          ['app.ts', '4:39', 'lib.ts#6:2'],
          ['app.ts', '5:42', 'lib.ts#1:21'],
          ['app.ts', '5:42', 'lib.ts#5:2'],
          ['shadow.ts', '5:39', 'lib.ts#1:21'],
          ['shadow.ts', '5:39', 'shadow.ts#3:12'],
        ],
      );
    },
  );
});

it('checks every supplied rest argument against the same array or tuple alternative', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class First { read() {return 1} }
export class Second { read() {return 2} }
export function choose(...args: Array<number> | string[]): First;
export function choose(...args: unknown[]): Second;
export function choose(...args: any[]): First | Second {throw 1}
export function both(...args: Array<string> & [string]): First;
export function both(...args: unknown[]): Second;
export function both(...args: any[]): First | Second {throw 1}
export function nested(...args: [...[number], ...string[]]): First;
export function nested(...args: unknown[]): Second;
export function nested(...args: any[]): First | Second {throw 1}`,
      'app.ts': `import { choose, both, nested } from './lib.js';
export function strings() { return choose('a', 'b').read() }
export function numbers() { return choose(2).read() }
export function mixed() { return choose(2, 'b').read() }
export function one() { return both('a').read() }
export function two() { return both('a', 'b').read() }
export function empty() { return both().read() }
export function rest() { return nested(1,'a').read() }
export function prefix() { return nested('a').read() }`,
    },
    [
      'Function:app.ts:strings -> Function:lib.ts:choose',
      'Function:app.ts:strings -> Method:lib.ts:First.read#0',
      'Function:app.ts:numbers -> Function:lib.ts:choose',
      'Function:app.ts:numbers -> Method:lib.ts:First.read#0',
      'Function:app.ts:mixed -> Function:lib.ts:choose',
      'Function:app.ts:mixed -> Method:lib.ts:Second.read#0',
      'Function:app.ts:one -> Function:lib.ts:both',
      'Function:app.ts:one -> Method:lib.ts:First.read#0',
      'Function:app.ts:two -> Function:lib.ts:both',
      'Function:app.ts:two -> Method:lib.ts:Second.read#0',
      'Function:app.ts:empty -> Function:lib.ts:both',
      'Function:app.ts:empty -> Method:lib.ts:Second.read#0',
      'Function:app.ts:rest -> Function:lib.ts:nested',
      'Function:app.ts:rest -> Method:lib.ts:First.read#0',
      'Function:app.ts:prefix -> Function:lib.ts:nested',
      'Function:app.ts:prefix -> Method:lib.ts:Second.read#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const sites = compilerReport(repoPath).CALLS.sites;
      assert.deepEqual(
        sites.map(({ target }) => target),
        [
          'lib.ts#1:21',
          'lib.ts#3:7',
          'lib.ts#1:21',
          'lib.ts#3:7',
          'lib.ts#2:22',
          'lib.ts#4:7',
          'lib.ts#1:21',
          'lib.ts#6:7',
          'lib.ts#2:22',
          'lib.ts#7:7',
          'lib.ts#2:22',
          'lib.ts#7:7',
          'lib.ts#1:21',
          'lib.ts#9:7',
          'lib.ts#2:22',
          'lib.ts#10:7',
        ],
      );
    },
  );
});

it('accepts compatible method receivers but rejects a partial union overlap', async () => {
  await assertContracts(
    {
      'api.ts': `export class A { private a = 1; }
export class B { private b = 1; }
export class C { private c = 1; }
export interface Narrow {
  save(this: A, id: number): string;
  save(this: A, id: string): string;
}
export interface Wide {
  save(this: A | B, id: number): string;
  save(this: A | B, id: string): string;
}
export class Both implements Narrow, Wide {
  save(this: A | B, id: number | string): string {return ''}
}
export class General implements Narrow {
  save(this: object, id: number | string): string {return ''}
}
export class Specific implements Wide {
  save(this: A, id: number | string): string {return ''}
}
export class Unrelated implements Narrow {
  save(this: B, id: number | string): string {return ''}
}
export class Partial implements Wide {
  save(this: A | C, id: number | string): string {return ''}
}`,
    },
    ['api.ts:22:2 TS2416', 'api.ts:25:2 TS2416'],
    [
      ['Method:api.ts:Both.save#1', 'Method:api.ts:Narrow.save#1@5:2'],
      ['Method:api.ts:Both.save#1', 'Method:api.ts:Wide.save#1@9:2'],
      ['Method:api.ts:General.save#1', 'Method:api.ts:Narrow.save#1@5:2'],
      ['Method:api.ts:Specific.save#1', 'Method:api.ts:Wide.save#1@9:2'],
    ],
  );
});

it('distinguishes named rest aliases from global arrays in the declaring scope', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class First { read() {return 1} }
export class Second { read() {return 2} }
type Array<T> = [T];
type Maybe = [string?];
export function empty(value: void, ...args: [...Maybe]): First;
export function empty(...args: unknown[]): Second;
export function empty(...args: any[]): First | Second {throw 1}
export function local(value: void, ...args: Array<number>): First;
export function local(...args: unknown[]): Second;
export function local(...args: any[]): First | Second {throw 1}
export function standard(value: void, ...args: globalThis.Array<number>): First;
export function standard(...args: unknown[]): Second;
export function standard(...args: any[]): First | Second {throw 1}
export function rows(...args: Array<number>[]): First;
export function rows(...args: unknown[]): Second;
export function rows(...args: any[]): First | Second {throw 1}`,
      'app.ts': `import { empty, local, standard, rows } from './lib.js';
type Maybe = [number];
export function none() { return empty().read() }
export function text() { return empty(undefined, 'x').read() }
export function shadow() { return empty(undefined, 1).read() }
export function missing() { return local().read() }
export function correct() { return local(undefined, 1).read() }
export function wrong() { return local(undefined, 'x').read() }
export function global() { return standard().read() }
export function nested() { return rows(3).read() }`,
    },
    [
      'Function:app.ts:none -> Function:lib.ts:empty',
      'Function:app.ts:none -> Method:lib.ts:First.read#0',
      'Function:app.ts:text -> Function:lib.ts:empty',
      'Function:app.ts:text -> Method:lib.ts:First.read#0',
      'Function:app.ts:shadow -> Function:lib.ts:empty',
      'Function:app.ts:shadow -> Method:lib.ts:Second.read#0',
      'Function:app.ts:missing -> Function:lib.ts:local',
      'Function:app.ts:missing -> Method:lib.ts:Second.read#0',
      'Function:app.ts:correct -> Function:lib.ts:local',
      'Function:app.ts:correct -> Method:lib.ts:First.read#0',
      'Function:app.ts:wrong -> Function:lib.ts:local',
      'Function:app.ts:wrong -> Method:lib.ts:Second.read#0',
      'Function:app.ts:global -> Function:lib.ts:standard',
      'Function:app.ts:global -> Method:lib.ts:First.read#0',
      'Function:app.ts:nested -> Function:lib.ts:rows',
      'Function:app.ts:nested -> Method:lib.ts:Second.read#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      assert.deepEqual(
        compilerReport(repoPath).CALLS.sites.map(({ target }) => target),
        [
          'lib.ts#1:21',
          'lib.ts#5:7',
          'lib.ts#1:21',
          'lib.ts#5:7',
          'lib.ts#2:22',
          'lib.ts#6:7',
          'lib.ts#2:22',
          'lib.ts#9:7',
          'lib.ts#1:21',
          'lib.ts#8:7',
          'lib.ts#2:22',
          'lib.ts#9:7',
          'lib.ts#1:21',
          'lib.ts#11:7',
          'lib.ts#2:22',
          'lib.ts#15:7',
        ],
      );
    },
  );
});

it('keeps a required suffix after a union of tuple spreads', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Entry { read() {return 1} }
export class Group {
  pick(...args: [...([number] | [string]), boolean]): Entry {throw 1}
}`,
      'app.ts': `import { Group } from './lib.js';
export function one(g: Group) { return g.pick(1, true).read() }
export function two(g: Group) { return g.pick('x', false).read() }
export function empty(g: Group) { return g.pick().read() }
export function prefix(g: Group) { return g.pick(true, false).read() }
export function suffix(g: Group) { return g.pick('x', 'tail').read() }`,
    },
    [
      'Function:app.ts:one -> Method:lib.ts:Group.pick',
      'Function:app.ts:one -> Method:lib.ts:Entry.read#0',
      'Function:app.ts:two -> Method:lib.ts:Group.pick',
      'Function:app.ts:two -> Method:lib.ts:Entry.read#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:4:41 TS2345',
          'app.ts:5:49 TS2345',
          'app.ts:6:49 TS2345',
        ]);
    },
  );
});

it('matches a variadic overload only to the same declared rest parameter', async () => {
  await assertContracts(
    {
      'app.ts': `interface Lookup {
  find(...xs: string[]): string;
  find(...xs: number[]): string;
}
export class Exact implements Lookup {
  find(...xs: number[]): string;
  find(...xs: string[]): string;
  find(...xs: (number|string)[]): string {return xs.join('');}
}
export class Partial implements Lookup {
  find(...xs: string[]): string;
  find(...xs: boolean[]): string;
  find(...xs: any[]): string {return xs.join('');}
}
export class Ordinary implements Lookup {
  find(xs: string[]): string;
  find(xs: number[]): string;
  find(xs: any[]): string {return xs.join('');}
}`,
    },
    [
      'app.ts:11:2 TS2416',
      'app.ts:12:2 TS2416',
      'app.ts:13:2 TS2416',
      'app.ts:16:2 TS2416',
      'app.ts:17:2 TS2416',
      'app.ts:18:2 TS2416',
    ],
    [['Method:app.ts:Exact.find', 'Method:app.ts:Lookup.find#1@2:2']],
  );
});

it('checks overloaded results covariantly and rejects a wider result', async () => {
  await assertContracts(
    {
      'api.ts': `export interface Result {
  pick(x: string): string | number;
  pick(x: number): string | number;
}
export interface Narrow {
  pick(x: string): string;
  pick(x: number): string;
}`,
      'app.ts': `import type { Result, Narrow } from './api.js';
export class Text implements Result {
  pick(x: string | number): string { return '' }
}
export class Literal implements Result {
  pick(x: string | number): 'ok' { return 'ok' }
}
export class TooWide implements Narrow {
  pick(x: string | number): string | number { return x }
}
export class Wrong implements Result {
  pick(x: string | number): boolean { return true }
}`,
    },
    ['app.ts:9:2 TS2416', 'app.ts:12:2 TS2416'],
    [
      ['Method:app.ts:Literal.pick#1', 'Method:api.ts:Result.pick#1@2:2'],
      ['Method:app.ts:Text.pick#1', 'Method:api.ts:Result.pick#1@2:2'],
    ],
  );
});

it('binds structural overload defaults in the declaring file without relying on another signature', async () => {
  await assertContracts(
    {
      'api.ts': `export class Token { private tag = 1 }
export interface Values<T = { x: string }> {
  put(x: T): void;
  put(x: number): void;
}
export interface Items<T = { key: Token }> {
  read(x: T): void;
  read(x: string): void;
}`,
      'app.ts': `import type { Values, Items, Token as Imported } from './api.js';
class Token { private tag = 1 }
export class Valid implements Values, Items {
  put(x: { x: string }): void;
  put(x: number): void;
  put(x: unknown): void {}
  read(x: { key: Imported }): void;
  read(x: string): void;
  read(x: unknown): void {}
}
export class Decoy implements Items {
  read(x: { key: Token }): void;
  read(x: string): void;
  read(x: unknown): void {}
}`,
    },
    ['app.ts:12:2 TS2416', 'app.ts:13:2 TS2416', 'app.ts:14:2 TS2416'],
    [
      ['Method:app.ts:Valid.put#1', 'Method:api.ts:Values.put#1@3:2'],
      ['Method:app.ts:Valid.read#1', 'Method:api.ts:Items.read#1@7:2'],
    ],
  );
});

it('specializes structural defaults for inherited overload implementations', async () => {
  await assertContracts(
    {
      'api.ts': `export interface Read<T, U = { value: T }> {
  take(x: U): void;
  take(x: number): void;
}
export class Exact {
  take(x: { value: string }): void;
  take(x: number): void;
  take(x: unknown): void {}
}
export class Decoy {
  take(x: { value: boolean }): void;
  take(x: number): void;
  take(x: unknown): void {}
}`,
      'app.ts': `import { Read, Exact, Decoy } from './api.js';
export class Positive extends Exact implements Read<string> {}
export class Wrong extends Decoy implements Read<string> {}`,
    },
    ['app.ts:3:13 TS2420'],
    [['Method:api.ts:Exact.take#1', 'Method:api.ts:Read.take#1@2:2']],
  );
});

it('preserves structural labels, literals and declaration identity in generic defaults', async () => {
  await assertContracts(
    {
      'api.ts': `export class Token { private tag = 1 }
export interface Named<T, U = { T: T[]; role: 'T'; id: Token }> {
  save(x: U): void;
  save(x: boolean): void;
}`,
      'app.ts': `import type { Named, Token as Imported } from './api.js';
class Token { private tag = 1 }
export class Valid implements Named<number | string> {
  save(x: { T: (number | string)[]; role: 'T'; id: Imported }): void;
  save(x: boolean): void;
  save(x: unknown): void {}
}
export class Decoy implements Named<number | string> {
  save(x: { T: (number | string)[]; role: 'T'; id: Token }): void;
  save(x: boolean): void;
  save(x: unknown): void {}
}`,
    },
    ['app.ts:9:2 TS2416', 'app.ts:10:2 TS2416', 'app.ts:11:2 TS2416'],
    [['Method:app.ts:Valid.save#1', 'Method:api.ts:Named.save#1@3:2']],
  );
});

it('specializes a captured default once when a supplied name matches another formal', async () => {
  await assertContracts(
    {
      'api.ts': `export interface Read<A, B, C = { key: /* input */ A; list: A /* keep */ []; tag: "/*A*/" }> {
  take(x: C): void;
  take(x: number): void;
}`,
      'app.ts': `import type { Read } from './api.js';
export class Valid<B> implements Read<B, string> {
  take(x: { key: B; list: B[]; tag: "/*A*/" }): void;
  take(x: number): void;
  take(x: unknown): void {}
}
export class Decoy<B> implements Read<B, string> {
  take(x: { key: string; list: string[]; tag: "/*A*/" }): void;
  take(x: number): void;
  take(x: unknown): void {}
}`,
    },
    ['app.ts:8:2 TS2416', 'app.ts:9:2 TS2416', 'app.ts:10:2 TS2416'],
    [['Method:app.ts:Valid.take#1', 'Method:api.ts:Read.take#1@2:2']],
  );
});

it('resolves generic defaults in the base scope before substituting arguments', async () => {
  await assertContracts(
    {
      'api.ts': `export class Brand { private tag=1; }
export interface API<T,R=Brand> {
  select(x:string):R;
  select(x:number):R;
}
export class Base {
  select(x:string):Brand;
  select(x:number):Brand;
  select(x:string|number):Brand {throw x}
}
export class Generic<T> {
  select(x:string):T;
  select(x:number):T;
  select(x:string|number):T {throw x}
}
export interface Defaults<R=Brand> {
  select(x:string):R;
  select(x:number):R;
}`,
      'app.ts': `import {Base,Generic,API,Defaults} from "./api.js";
class Brand {private tag=1;}
export class Exact extends Base implements API<number>, Defaults {}
export class Decoy extends Generic<Brand> implements API<number>, Defaults {}`,
    },
    ['app.ts:4:13 TS2420', 'app.ts:4:13 TS2420'],
    [
      ['Method:api.ts:Base.select#1', 'Method:api.ts:API.select#1@3:2'],
      ['Method:api.ts:Base.select#1', 'Method:api.ts:Defaults.select#1@17:2'],
    ],
  );
});

it('keeps numeric literals intact next to named operands in overloads', async () => {
  await assertContracts(
    {
      'api.ts': `export interface API {
  get(x: string): 1e3;
  get(x: number): [0xA, 1.e2];
}`,
      'app.ts': `import type { API } from "./api.js";
class e3 {}
class e2 {}
class xA {}
export class Concrete implements API {
  get(x: string): 1e3;
  get(x: number): [0xA, 1.e2];
  get(x: string | number): any { throw x; }
}`,
    },
    [],
    [['Method:app.ts:Concrete.get#1', 'Method:api.ts:API.get#1@2:2']],
  );
});

it('normalizes named operands without replacing labels or quoted literals', async () => {
  await assertContracts(
    {
      'api.ts': `export class Brand { private tag=1; }
export interface API {
  get(x:string): Brand | "none";
  get(x:number): [Brand: Brand];
  get(x:boolean): Map<"Brand",Brand>;
}`,
      'app.ts': `import type {API, Brand as Real} from "./api.js";
class Brand {private tag=1;}
export class Positive implements API {
  get(x:string): Real | "none";
  get(x:number): [Brand: Real];
  get(x:boolean): Map<"Brand",Real>;
  get(x:string|number|boolean):any {throw x}
}
export class Decoy implements API {
  get(x:string): Brand | "none";
  get(x:number): [Brand: Brand];
  get(x:boolean): Map<"Brand",Brand>;
  get(x:string|number|boolean):any {throw x}
}`,
    },
    ['app.ts:10:2 TS2416', 'app.ts:11:2 TS2416', 'app.ts:12:2 TS2416', 'app.ts:13:2 TS2416'],
    [['Method:app.ts:Positive.get#1', 'Method:api.ts:API.get#1@3:2']],
  );
});

it('compares inherited signature operands after specializing the local constraint', async () => {
  await assertContracts(
    {
      'api.ts': `export class A { private value=1 }
export class B { private value=1 }
export interface API<T> {
  choose<X extends T>(x:X):X;
  choose(x:string):string;
}
export class Parent<K> {
  choose<Y extends K>(x:Y):Y;
  choose(x:string):string;
  choose(x:any):any {return x}
}
export interface Sink<T> {
  put(item:T):string;
  put(item:number):number;
}
export class Storage<K> {
  put(item:K):string;
  put(item:number):number;
  put(item:any):any {return item}
}`,
      'app.ts': `import {A,A as Alias,B,API,Parent,Sink,Storage} from "./api.js";
export class Child extends Parent<A> implements API<Alias> {}
export class Wrong extends Storage<{v:B}> implements Sink<{v:A}> {}`,
    },
    ['app.ts:3:13 TS2420'],
    [['Method:api.ts:Parent.choose#1', 'Method:api.ts:API.choose#1@4:2']],
  );
});

it('compares labelled rest tuples across trivia and preserves the tail owner', async () => {
  await assertContracts(
    {
      'api.ts': `export class Real { private lib = 1; save() {} }
export class Alternate { private other = 2; save() {} }

export interface API {
 take(...items:[key: Real, ...others: Real[]]): Real;
 take(...items:[key: number]): Alternate;
}
`,
      'app.ts': `import {API,Real as Item,Alternate} from "./api.js";
class Real {private lib = 1;save(){}}
export class Good implements API {
 take(...items:[key:Item,...others:Item[]]):Item;
 take(...items:[key:number]):Alternate;
 take(...items:any[]):any {throw items}
}
export class Wrong implements API {
 take(...items:[key:Real,...others:Real[]]):Item;
 take(...items:[key:number]):Alternate;
 take(...items:any[]):any {throw items}
}
export class WrongTail implements API {
 take(...items:[key:Item,...others:Real[]]):Item;
 take(...items:[key:number]):Alternate;
 take(...items:any[]):any {throw items}
}
`,
    },
    [
      'app.ts:10:1 TS2416',
      'app.ts:11:1 TS2416',
      'app.ts:14:1 TS2416',
      'app.ts:15:1 TS2416',
      'app.ts:16:1 TS2416',
      'app.ts:9:1 TS2416',
    ],
    [['Method:app.ts:Good.take', 'Method:api.ts:API.take#1@5:1']],
  );
});

it('keeps defaults before a required argument in the minimum arity across files', async () => {
  await assertCachedCalls(
    {
      'source.ts': `export class Receiver {
  choose(value: number | string = 0, key: string | number) { return key; }
  trailing(key: string, value: number = 0) { return key; }
  rest(value: number = 0, ...more: number[]) { return value; }
  mixed(x=1, y=2, z:string, last?: boolean) { return z; }
}
export function pick(value=0, key: string) { return key; }`,
      'app.ts': `import { Receiver, pick } from './source.js';
export function noKey(c: Receiver) { return c.choose(1); }
export function direct(c: Receiver) { return c.choose(1, 2); }
export function useDefault(c: Receiver) { return c.choose(undefined, 'key'); }
export function trailing(c: Receiver) { return c.trailing('key'); }
export function variadic(c: Receiver) { return c.rest(); }
export function short(c: Receiver) { return c.mixed(1, 2); }
export function complete(c: Receiver) { return c.mixed(undefined, 2, 'key'); }
export function missing() { return pick(1); }
export function enough() { return pick(undefined, 'ok'); }
export function spread(c: Receiver, args: [number,string]) { return c.choose(...args); }
export function unpack(args: [number, string]) { return pick(...args); }
export function extras() { return pick(1, 'yes', 'too many'); }`,
    },
    [
      'Function:app.ts:direct -> Method:source.ts:Receiver.choose#2',
      'Function:app.ts:useDefault -> Method:source.ts:Receiver.choose#2',
      'Function:app.ts:trailing -> Method:source.ts:Receiver.trailing#2',
      'Function:app.ts:variadic -> Method:source.ts:Receiver.rest',
      'Function:app.ts:complete -> Method:source.ts:Receiver.mixed#4',
      'Function:app.ts:spread -> Method:source.ts:Receiver.choose#2',
      'Function:app.ts:enough -> Function:source.ts:pick',
      'Function:app.ts:unpack -> Function:source.ts:pick',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:13:49 TS2554',
          'app.ts:2:46 TS2554',
          'app.ts:7:46 TS2554',
          'app.ts:9:35 TS2554',
        ]);
    },
  );
});

it('checks the declared parameter sequence when spreading through defaults', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export function choose(a=0,b:string){return b}
export class A {
  choose(a=0,b:string){return b}
  withThis(this: A, a=0, b:string){ return b }
  test(a:number,b:string): string;
  test(a:number): string;
  test(a:number, b=''){return b}
}`,
      'test.ts': `import { A, choose } from './lib.js';
export function valid(c:A,args: [number,string]) { return c.choose(...args); }
export function direct(c:A) { return c.choose(...[1,'x'] as const); }
export function partial(c:A, args: [string]) {return c.choose(1,...args)}
export function withThis(c:A,args:[number,string]) {return c.withThis(...args)}
export function both(c:A, x:[number], y:[string]) {return c.choose(...x,...y)}
export function t(c:A, args:[number,string]) { return c.test(...args) }
export function invalid(c:A, x:[number]) {return c.choose(...x)}
export function fewer(x:[number]) {return choose(...x)}
export function many(x:[number,string,string]) {return choose(...x)}
export function decoy(c:A,x:[string,string]) {return c.choose(...x)}
export function wrong(x:[string,string]) {return choose(...x)}`,
    },
    [
      'Function:test.ts:valid -> Method:lib.ts:A.choose#2',
      'Function:test.ts:direct -> Method:lib.ts:A.choose#2',
      'Function:test.ts:partial -> Method:lib.ts:A.choose#2',
      'Function:test.ts:withThis -> Method:lib.ts:A.withThis#2',
      'Function:test.ts:both -> Method:lib.ts:A.choose#2',
      'Function:test.ts:t -> Method:lib.ts:A.test#2',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'test.ts:10:62 TS2554',
          'test.ts:11:62 TS2345',
          'test.ts:12:56 TS2345',
          'test.ts:8:51 TS2554',
          'test.ts:9:42 TS2554',
        ]);
    },
  );
});

it('distinguishes an optional overload from one requiring the same type', async () => {
  await assertCachedCalls(
    {
      'contract.ts': `export interface Contract {
  read(x?: number): string;
  read(x: string): number;
}
export class Correct implements Contract {
  read(x?: number): string;
  read(x: string): number;
  read(x?: number | string): string | number { return '' }
}
export class Required implements Contract {
  read(x: number): string;
  read(x: string): number;
  read(x: number | string): string | number { return '' }
}`,
      'app.ts': `import { Correct, Required } from './contract.js';
export function accepted(c: Correct) { return c.read() }
export function rejected(r: Required) { return r.read() }`,
    },
    ['Function:app.ts:accepted -> Method:contract.ts:Correct.read#1'],
    ({ graph, repoPath, usedWorkerPool }) => {
      // TypeScript permits the bivariant implements clause but rejects the
      // omitted argument on Required. Only Correct covers both call shapes.
      if (usedWorkerPool) compilerReport(repoPath, ['app.ts:3:49 TS2554']);
      assert.deepEqual(
        [...graph.iterRelationshipsByType('METHOD_IMPLEMENTS')].map(({ sourceId, targetId }) => [
          sourceId,
          targetId,
        ]),
        [['Method:contract.ts:Correct.read#1', 'Method:contract.ts:Contract.read#1@2:2']],
      );
    },
  );
});

it('keeps omittable void before an empty rest when choosing an overload', async () => {
  await assertCachedCalls(
    {
      'void.ts': `export class Good { read() { return 1 } }
export class Bad { read() { return '' } }
export function pick(done: void, ...args: []): Good;
export function pick(...args: []): Bad;
export function pick(done?: void): Good | Bad { throw 1 }
export function call() { return pick().read() }
export function rest(done: void, ...args: []) { return 1 }
export function explicit(done: undefined, ...args: []) {}
export function later(done: void, ...args: [number]) {}
export function zero() { rest(); explicit(); later(); }
export class Pick { run(done: void, ...args: []) { return 2 } }
export class Box { field = (done: void, ...args: []) => 1 }
export function read(p: Pick, b: Box) { p.run(); b.field() }`,
    },
    [
      'Function:void.ts:call -> Function:void.ts:pick',
      'Function:void.ts:call -> Method:void.ts:Good.read#0',
      'Function:void.ts:zero -> Function:void.ts:rest',
      'Function:void.ts:read -> Method:void.ts:Pick.run',
      'Function:void.ts:read -> Method:void.ts:Box.field',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const report = compilerReport(repoPath, ['void.ts:10:33 TS2554', 'void.ts:10:45 TS2554']);
      assert.deepEqual(
        report.CALLS.sites.filter(({ start }) => start === '6:32').map(({ target }) => target),
        ['void.ts#1:20', 'void.ts#3:7'],
      );
    },
  );
});

it('preserves omittable void parameters without making undefined optional', async () => {
  await assertCachedCalls(
    {
      'api.ts': `type Done = void;
export function end(x: void) {}
export function pair(name: string, done: void) {}
export function alias(done: Done) {}
export function union(done: void | string) {}
export function leading(x = 1, done: void) {}
export function undef(done: undefined) {}
export function explicit(x: void): void {}
export function both(a:void,b:void) {}`,
      'app.ts': `import {end, pair, alias, union, leading, undef, explicit, both} from "./api.js";
export function one() {end();}
export function arg() {pair("text");}
export function named() {alias();}
export function mixed() {union();}
export function defaultFirst() {leading();}
export function negative() {undef();}
export function spelled() {explicit();}
export function zero() {both();}
export function enough() {end(undefined);}
export function tooMany() {end(undefined, undefined);}`,
    },
    [
      'Function:app.ts:arg -> Function:api.ts:pair',
      'Function:app.ts:enough -> Function:api.ts:end',
      'Function:app.ts:mixed -> Function:api.ts:union',
      'Function:app.ts:named -> Function:api.ts:alias',
      'Function:app.ts:one -> Function:api.ts:end',
      'Function:app.ts:spelled -> Function:api.ts:explicit',
      'Function:app.ts:zero -> Function:api.ts:both',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:11:42 TS2554',
          'app.ts:6:32 TS2554',
          'app.ts:7:28 TS2554',
        ]);
    },
  );
});

it('chooses the first applicable overload with omitted void and a named rest', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class First { read() { return 1 } }
export class Second { read() { return 2 } }
type Empty = [];
type Optional = [next?: number];
type Option<T> = [next?: T];
type List = string[];
type Needed = [number];
type Array<T> = [T];
export function empty(done: void, ...args: Empty): First;
export function empty(...args: []): Second;
export function empty(...args: any[]): First | Second { throw 0 }
export function optional(done: void, ...args: Optional): First;
export function optional(...args: []): Second;
export function optional(...args: any[]): First | Second { throw 0 }
export function option(done: void, ...args: Option<number>): First;
export function option(...args: []): Second;
export function option(...args: any[]): First | Second { throw 0 }
export function array(done: void, ...args: List): First;
export function array(...args: []): Second;
export function array(...args: any[]): First | Second { throw 0 }
export function generic(done: void, ...args: ReadonlyArray<string>): First;
export function generic(...args: []): Second;
export function generic(...args: any[]): First | Second { throw 0 }
export function concrete(done: void, ...args: Needed): First;
export function concrete(...args: []): Second;
export function concrete(...args: any[]): First | Second { throw 0 }
export function shadow(done: void, ...args: Array<string>): First;
export function shadow(...args: []): Second;
export function shadow(...args: any[]): First | Second { throw 0 }
export function both(done: void, ...args: Needed & string[]): First;
export function both(...args: []): Second;
export function both(...args: any[]): First | Second { throw 0 }`,
      'app.ts': `import { empty, optional, option, array, generic, concrete, shadow, both } from './lib.js';
export function emptyCall() { return empty().read() }
export function optionalCall() { return optional().read() }
export function optionCall() { return option().read() }
export function arrayCall() { return array().read() }
export function genericCall() { return generic().read() }
export function concreteCall() { return concrete().read() }
export function shadowCall() { return shadow().read() }
export function intersectionCall() { return both().read() }`,
    },
    [
      'Function:app.ts:emptyCall -> Function:lib.ts:empty',
      'Function:app.ts:emptyCall -> Method:lib.ts:First.read#0',
      'Function:app.ts:optionalCall -> Function:lib.ts:optional',
      'Function:app.ts:optionalCall -> Method:lib.ts:First.read#0',
      'Function:app.ts:optionCall -> Function:lib.ts:option',
      'Function:app.ts:optionCall -> Method:lib.ts:First.read#0',
      'Function:app.ts:arrayCall -> Function:lib.ts:array',
      'Function:app.ts:arrayCall -> Method:lib.ts:First.read#0',
      'Function:app.ts:genericCall -> Function:lib.ts:generic',
      'Function:app.ts:genericCall -> Method:lib.ts:First.read#0',
      'Function:app.ts:concreteCall -> Function:lib.ts:concrete',
      'Function:app.ts:concreteCall -> Method:lib.ts:Second.read#0',
      'Function:app.ts:shadowCall -> Function:lib.ts:shadow',
      'Function:app.ts:shadowCall -> Method:lib.ts:Second.read#0',
      'Function:app.ts:intersectionCall -> Function:lib.ts:both',
      'Function:app.ts:intersectionCall -> Method:lib.ts:Second.read#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const sites = compilerReport(repoPath).CALLS.sites;
      assert.deepEqual(
        sites
          .filter(({ target }) => target === 'lib.ts#1:21' || target === 'lib.ts#2:22')
          .map(({ target }) => target),
        [
          'lib.ts#1:21',
          'lib.ts#1:21',
          'lib.ts#1:21',
          'lib.ts#1:21',
          'lib.ts#1:21',
          'lib.ts#2:22',
          'lib.ts#2:22',
          'lib.ts#2:22',
        ],
      );
    },
  );
});

it('checks supplied arguments before omitting a trailing void parameter', async () => {
  await assertCachedCalls(
    {
      'api.ts': `export class Real { private lib = 1; save() {} }
export class Alternate { private other = 2; save() {} }

export function make(id: number, done: void): Real { throw id }
export function defaults(id: number=1, done: void): Real { throw id }
export function strict(id:number, flag: void | boolean): Real { throw id }
export function ordinary(id:number): Real { throw id }
`,
      'app.ts': `import {make, defaults, strict, ordinary} from "./api.js";
export function valid(){ make(1).save() }
export function invalid(){ make("x").save() }
export function invalidFull(){ make("x", undefined).save() }
export function goodDefault(){ defaults(undefined).save() }
export function invalidDefault(){ defaults("x").save() }
export function emptyDefault(){ defaults().save() }
export function badUnion(){ strict(false).save() }
export function goodUnion(){ strict(1).save() }
export function ordinaryBad(){ ordinary("x").save() }
`,
    },
    [
      'Function:app.ts:valid -> Function:api.ts:make',
      'Function:app.ts:goodDefault -> Function:api.ts:defaults',
      'Function:app.ts:goodUnion -> Function:api.ts:strict',
      'Function:app.ts:valid -> Method:api.ts:Real.save#0',
      'Function:app.ts:goodDefault -> Method:api.ts:Real.save#0',
      'Function:app.ts:goodUnion -> Method:api.ts:Real.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:10:40 TS2345',
          'app.ts:3:32 TS2345',
          'app.ts:4:36 TS2345',
          'app.ts:6:43 TS2345',
          'app.ts:7:32 TS2554',
          'app.ts:8:35 TS2345',
        ]);
    },
  );
});

it('checks each void overload without requiring a result from the implementation', async () => {
  await assertCachedCalls(
    {
      'app.ts': `interface I { f(x: number): void; f(x: string): void }
class C implements I { f(x: number | string) {} }
class D implements I { f(x: number | string) { return 1; } }
class Narrow implements I { f(x: number) {} }
interface Value { f(x: number): number; f(x: string): number }
class Missing implements Value { f(x: number | string) {} }`,
    },
    [],
    ({ graph, repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) compilerReport(repoPath, ['app.ts:4:28 TS2416', 'app.ts:6:33 TS2416']);
      assert.deepEqual(
        [...graph.iterRelationshipsByType('METHOD_IMPLEMENTS')]
          .map(({ sourceId, targetId }) => [sourceId, targetId])
          .sort(),
        ['C', 'D'].map((owner) => [`Method:app.ts:${owner}.f#1`, 'Method:app.ts:I.f#1@1:14']),
      );
    },
  );
});

it('defaults a missing interface return only where the project allows implicit any', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-implicit-contracts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = `interface Contract {
  f(x:number);
  f(x:string);
}
class Full implements Contract { f(x:number | string): number { return 42; } }
class Explicit implements Contract {
  f(x:string): string;
  f(x:number): number;
  f(x:string|number){return x}
}
class Inferred implements Contract { f(x:number|string) { return x; } }`;
  await assertContracts({ 'app.ts': source }, ['app.ts:2:2 TS7010', 'app.ts:3:2 TS7010'], []);
  const fixture = await createFileResultsFixture(
    root,
    {
      'base.json': JSON.stringify({
        compilerOptions: { strict: true, noImplicitAny: false, types: [], noEmit: true },
      }),
      'tsconfig.json': JSON.stringify({ extends: './base.json' }),
      'app.ts':
        source +
        `
interface Result {
  f(x:number): string;
  f(x:string): string;
}
class Missing implements Contract {
  f(x:number): number;
  f(x:boolean): boolean;
  f(x:string|number|boolean) {return x}
}
class Wrong implements Result {
  f(x:number|string): number {return 42}
}
class Narrow implements Contract {
  f(x:number): number {return 1}
}`,
    },
    bundledParseWorker,
  );
  compilerReport(fixture.repo, [
    'app.ts:17:2 TS2416',
    'app.ts:18:2 TS2416',
    'app.ts:19:2 TS2416',
    'app.ts:22:2 TS2416',
    'app.ts:25:2 TS2416',
  ]);
  const expected = ['Explicit', 'Full', 'Inferred'].map((owner) => [
    'Method:app.ts:' + owner + '.f#1',
    'Method:app.ts:Contract.f#1@2:2',
  ]);
  for (const pass of ['cold', 'reuse'] as const) {
    const result = await fixture.run(pass);
    if (pass === 'reuse') assert.equal(result.parseCacheHitFileCount, 1);
    assert.deepEqual(
      [...result.graph.iterRelationshipsByType('METHOD_IMPLEMENTS')]
        .map(({ sourceId, targetId }) => [sourceId, targetId])
        .sort(),
      expected,
    );
  }
});
