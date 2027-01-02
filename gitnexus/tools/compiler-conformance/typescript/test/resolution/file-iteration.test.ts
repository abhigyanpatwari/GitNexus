import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('keeps iterator keys distinct from values and rejects unsupported sources', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Real { run() {} }
class Fake { run() {} }
function property(items: Real[]) { for (const index in items) index.run(); }
function getValues(): Fake[] { return []; }
function noCall() { for (const value of getValues) value.run(); }
function wrongCall(items: Fake[]) { for (const value of items()) value.run(); }
function dynamic(items: Map<Real, Fake>, key: string) {
  for (const value of items[key]()) value.run();
}
function refusesProperty(items: Map<Real, Fake>) {
  const values = items.values;
  for (const value of values) value.run();
}
function renamedConstructor() {
  class Bag<K,V> {}
  const Map = Bag;
  const local = new Map<Real, Fake>();
  for (const value of local.values()) value.run();
}
class Holder {
  static items: Fake[] = [];
  inside() { for (const item of this.items.values()) item.run(); }
}
function indexed(items: Real[]) { for (const value of items.keys()) value.run(); }
function shadowMap<Map>(items: Map<Real, Fake>) { for (const [k,v] of items) { k.run(); v.run(); } }
function shadowSet<Set>(items: Set<Fake>) { for (const v of items) v.run(); }
function sync(items: AsyncIterable<Fake>) { for (const v of items) v.run(); }
function genericMap<Fake>(items: Map<Real, Fake>) { for (const v of items.values()) v.run(); }
function customMap() {
  class Map<K,V> {}
  function local(items: Map<Real,Fake>) { for (const [k,v] of items) {k.run();v.run();} }
}
function customSet() {
  class Set<T> {}
  function local(items: Set<Fake>) { for (const v of items) v.run(); }
}
function shadowArray() {
  class Array<T> {}
  function local(items: Array<Fake>) { for (const v of items) v.run(); }
}
function positive(items: Map<Real,Fake>) {
  for (const key of items.keys()) key.run();
  for (const value of items.values()) value.run();
}`,
    },
    [
      // The alias constructs Bag, whose values() has no built-in Map semantics.
      'Function:app.ts:renamedConstructor -> Class:app.ts:Bag',
      'Function:app.ts:positive -> Method:app.ts:Real.run#0',
      'Function:app.ts:positive -> Method:app.ts:Fake.run#0',
    ],
  );
});

it('leaves a resource variable inside its own loop scope and restores the outer receiver', async () => {
  await assertCachedCalls(
    {
      'app.js': `class Resource { [Symbol.dispose]() {} run() {} }
class Outer { run() {} }
/** @param {Resource[]} items
 * @param {Outer} item */
async function consume(items, item) {
  for (using item of items) item.run();
  for await (await using item of items.values()) item.run();
  item.run();
}`,
    },
    [
      'Function:app.js:consume -> Method:app.js:Resource.run#0',
      'Function:app.js:consume -> Method:app.js:Resource.run#0',
      'Function:app.js:consume -> Method:app.js:Outer.run#0',
    ],
  );
});

it('projects the selected custom method and preserves ownership across cache replay', async () => {
  await assertCachedCalls(
    {
      'items.ts': `export class First { run() {} }
export class Second { run() {} }
export class Bag {
  entries(): [First,Second][] { return []; }
  values(): First[] { return []; }
}`,
      'app.ts': `import { Bag } from './items';
class First { run() {} }
class Second { run() {} }
export function walk(b: Bag) {
  for (const [one, two] of b.entries()) { one.run(); two.run(); }
  for (const first of b.values()) first.run();
}`,
    },
    [
      'Function:app.ts:walk -> Method:items.ts:Bag.entries#0',
      'Function:app.ts:walk -> Method:items.ts:Bag.values#0',
      'Function:app.ts:walk -> Method:items.ts:First.run#0',
      'Function:app.ts:walk -> Method:items.ts:Second.run#0',
      'Function:app.ts:walk -> Method:items.ts:First.run#0',
    ],
  );
});

it('resolves a qualified field on its imported owner despite local namesakes', async () => {
  await assertCachedCalls(
    {
      'models.ts': `export class Item { run() {} }
export class Holder { items: Item[] = []; }`,
      'app.ts': `import * as sdk from './models';
class Item { run() {} }
class Holder { items: Item[] = []; }
function walk(h: sdk.Holder) {
  for (const item of h.items.values()) item.run();
}`,
    },
    ['Function:app.ts:walk -> Method:models.ts:Item.run#0'],
  );
});

it('requires an inline member on the winning binding and retains inherited fields', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Item { run() {} }
class Other { run() {} }
class Holder {
  items: Other[] = [];
  get results(): Other[] { return []; }
}
class Child extends Holder {
  visit() {
    for (const item of this.items) item.run();
    for (const result of this.results) result.run();
  }
}
function walk(obj: {items: Item[]}) {
  function shadow(obj: {rows: Other[]}) { for (const item of obj.items.values()) item.run(); }
  function generic<Other>(obj: {items: Other[]}) { for (const item of obj.items) item.run(); }
  function optional(obj: {items?: Other[]}) { for (const item of obj.items.values()) item.run(); }
  for (const item of obj.items.values()) item.run();
}`,
    },
    [
      'Method:app.ts:Child.visit#0 -> Method:app.ts:Other.run#0',
      'Method:app.ts:Child.visit#0 -> Method:app.ts:Other.run#0',
      'Function:app.ts:walk -> Method:app.ts:Item.run#0',
    ],
  );
});

it('separates ordinary array filters from uncalled members and custom methods', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Item { run() {} }
class Other { run() {} }
class Bag { filter(callback: (x: Item) => boolean): Other[] { return []; } }
function uncalled(items: Item[]) { for (const x of items.filter) x.run(); }
function unrelated(items: Set<Item>) { for (const x of items.filter(x => !!x)) x.run(); }
function generic<Item>(items: Item[]) { for (const x of items.filter(x => !!x)) x.run(); }
function empty(items: Item[]) { for (const x of items.filter((x): x is never => false)) x.run(); }
function array(items: Item[]) { for (const x of items.filter(x => !!x)) x.run(); }
function custom(items: Bag) { for (const x of items.filter(x => !!x)) x.run(); }`,
    },
    [
      'Function:app.ts:array -> Method:app.ts:Item.run#0',
      'Function:app.ts:custom -> Method:app.ts:Bag.filter#1',
      'Function:app.ts:custom -> Method:app.ts:Other.run#0',
    ],
  );
});

it('projects the surviving array after a nullish iteration guard', async () => {
  await assertCachedCalls(
    {
      'models.ts': 'export class User { save() {} }',
      'app.ts': `import { User as Member } from './models';
class User { save() {} }
function visit(users: Member[] | undefined) {
  if (!users) return;
  for (const u of users) u.save();
}
function readonlyList(users: readonly Member[] | null) {
  if (users) for (const u of users) u.save();
}
function mixed(users: Member[] | User[] | undefined) {
  if (!users) return;
  for (const u of users) u.save();
}
function shadow(users: Member[] | undefined, other: User[]) {
  if (!users) return;
  { const users = other; for (const u of users) u.save(); }
}`,
    },
    [
      'Function:app.ts:visit -> Method:models.ts:User.save#0',
      'Function:app.ts:readonlyList -> Method:models.ts:User.save#0',
      'Function:app.ts:shadow -> Method:app.ts:User.save#0',
    ],
  );
});
