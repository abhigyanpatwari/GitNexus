import assert from 'node:assert/strict';
import { it } from 'node:test';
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

it('keeps compatible method overloads without accepting a missing argument on the concrete class', async () => {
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
export function invalid(repo: Repo) { return repo.find(); }`,
    },
    [
      'Function:app.ts:through -> Method:app.ts:Lookup.find#1@2:2',
      'Function:app.ts:direct -> Method:app.ts:Repo.find#1',
    ],
    ({ graph }) => {
      assert.deepEqual(
        [...graph.iterRelationshipsByType('METHOD_IMPLEMENTS')].map(({ sourceId, targetId }) => [
          sourceId,
          targetId,
        ]),
        [['Method:app.ts:Repo.find#1', 'Method:app.ts:Lookup.find#1@2:2']],
      );
    },
  );
});
