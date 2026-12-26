import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('selects a single public signature and rejects arguments accepted only by the implementation', async () => {
  await assertCachedCalls(
    {
      'service.ts': `class Entry { save() {} }
class Snapshot { save() {} }
export class Service {
  use(id: number): Entry;
  use(id?: number) { return new Entry(); }
  blank(): Entry;
  blank(id?: number) { return new Entry(); }
  static use(label: string): Snapshot;
  static use(label?: string) { return new Snapshot(); }
  restricted(this: Derived, id: number): Entry;
  restricted(id?: number) { return new Entry(); }
  constrained<T extends string>(id: number): Entry;
  constrained(id?: number) { return new Entry(); }
}
export class Derived extends Service { flag = true; }`,
      'caller.ts': `import { Service as Factory, Derived } from './service.js';
export function direct(s: Factory) {
  const item = s.use(1);
  item.save();
}
export function inherited(s: Derived) {
  const item = s.blank();
  item.save();
}
export function snapshot() {
  const item = Factory.use('one');
  item.save();
}
export function allowed(s: Derived) {
  const item = s.restricted(1);
  item.save();
}
export function invalid(s: Factory) {
  s.use();
  s.use('one');
  s.blank(1);
  Factory.use(1);
  Factory.use();
  s.restricted(1);
  s.constrained<number>(1);
}`,
    },
    [
      'Function:caller.ts:direct -> Method:service.ts:Service.use#1@5:2',
      'Function:caller.ts:direct -> Method:service.ts:Entry.save#0',
      'Function:caller.ts:inherited -> Method:service.ts:Service.blank#0',
      'Function:caller.ts:inherited -> Method:service.ts:Entry.save#0',
      'Function:caller.ts:snapshot -> Method:service.ts:Service.use#1@9:2',
      'Function:caller.ts:snapshot -> Method:service.ts:Snapshot.save#0',
      'Function:caller.ts:allowed -> Method:service.ts:Service.restricted#1',
      'Function:caller.ts:allowed -> Method:service.ts:Entry.save#0',
      'Method:service.ts:Service.use#1@5:2 -> Class:service.ts:Entry',
      'Method:service.ts:Service.blank#1 -> Class:service.ts:Entry',
      'Method:service.ts:Service.use#1@9:2 -> Class:service.ts:Snapshot',
      'Method:service.ts:Service.restricted#1 -> Class:service.ts:Entry',
      'Method:service.ts:Service.constrained#1 -> Class:service.ts:Entry',
    ],
  );
});

it('matches an annotated class argument by declaration in a public method overload', async () => {
  await assertCachedCalls(
    {
      'api.ts': `export class Item { private value = 1; }
export class Store {
  set(key: string, value: Item): void;
  set(key: unknown, value: unknown): void {}
}`,
      'app.ts': `import { Item as RecordValue, Store } from './api.js';
class Item { private value = 1; }
class Child extends RecordValue {}
function direct(store: Store, item: RecordValue) { store.set('a', item); }
function derived(store: Store, item: Child) { store.set('a', item); }
function local(store: Store, item: Child) { const copy: RecordValue = item; store.set('a', copy); }
function bounded<T extends RecordValue>(store: Store, item: T) { store.set('a', item); }
function chain<U extends RecordValue, T extends U>(store: Store, item: T) { store.set('a', item); }
function both<T extends Child | RecordValue>(store: Store, item: T) { store.set('a', item); }
function mixed<T extends Child | Item>(store: Store, item: T) { store.set('a', item); }
function other<U extends Item, T extends U>(store: Store, item: T) { store.set('a', item); }
function copied(store: Store, item: RecordValue) { const copy = item; store.set('a', copy); }
function created(store: Store) { const copy = new RecordValue(); store.set('a', copy); }
function present(store: Store, item?: RecordValue) { if (item) store.set('a', item); }
function narrowed(store: Store, item: RecordValue | null) { if (item) store.set('a', item); }
function wrong<T extends Item>(store: Store, item: T) { store.set('a', item); }
function absent(store: Store, item?: RecordValue) { const copy = item; store.set('a', copy); }
function missing(store: Store, item?: RecordValue) { if (!item) store.set('a', item); }
function invalid(store: Store, item: RecordValue) { store.set(1, item); store.set('a'); }
function decoy(store: Store, item: Item) { store.set('a', item); }
function unknown(store: Store, item: unknown) { store.set('a', item); }
function optional(store: Store, item?: RecordValue) { store.set('a', item); }
function nullable(store: Store, item: RecordValue | null) { store.set('a', item); }
function shadow<RecordValue>(store: Store, item: RecordValue) { store.set('a', item); }`,
    },
    [
      'Function:app.ts:bounded -> Method:api.ts:Store.set#2',
      'Function:app.ts:chain -> Method:api.ts:Store.set#2',
      'Function:app.ts:both -> Method:api.ts:Store.set#2',
      'Function:app.ts:copied -> Method:api.ts:Store.set#2',
      'Function:app.ts:created -> Class:api.ts:Item',
      'Function:app.ts:created -> Method:api.ts:Store.set#2',
      'Function:app.ts:present -> Method:api.ts:Store.set#2',
      'Function:app.ts:narrowed -> Method:api.ts:Store.set#2',
      'Function:app.ts:direct -> Method:api.ts:Store.set#2',
      'Function:app.ts:derived -> Method:api.ts:Store.set#2',
      'Function:app.ts:local -> Method:api.ts:Store.set#2',
    ],
  );
});

it('checks inline constructions without treating array or regex literals as local classes', async () => {
  await assertCachedCalls(
    {
      'api.ts': `export class Item { private tag = 1; }
export class Store {
  set(key: string, item: Item): void;
  set(key: unknown, item: unknown) {}
}`,
      'app.ts': `import { Item as RecordValue, Store } from './api.js';
class Item { private tag = 1; }
function direct(s: Store) { s.set('a', new RecordValue()); }
function rejected(s: Store) { s.set(1, new RecordValue()); }
function shadow(s: Store) { s.set('a', new Item()); }
class Array { private tag = 1; }
class RegExp { private tag = 1; }
class Matcher {
  set(key: string, item: Array): void;
  set(key: unknown, item: unknown) {}
  match(key: string, item: RegExp): void;
  match(key: unknown, item: unknown) {}
}
function declared(s: Matcher) { s.set('a', new Array()); }
function regular(s: Matcher) { s.match('a', new RegExp()); }
function literals(s: Matcher) { s.set('a', []); s.match('a', /x/); }`,
    },
    [
      'Function:app.ts:direct -> Class:api.ts:Item',
      'Function:app.ts:direct -> Method:api.ts:Store.set#2',
      'Function:app.ts:rejected -> Class:api.ts:Item',
      'Function:app.ts:shadow -> Class:app.ts:Item',
      'Function:app.ts:declared -> Class:app.ts:Array',
      'Function:app.ts:declared -> Method:app.ts:Matcher.set#2',
      'Function:app.ts:regular -> Class:app.ts:RegExp',
      'Function:app.ts:regular -> Method:app.ts:Matcher.match#2',
    ],
  );
});
