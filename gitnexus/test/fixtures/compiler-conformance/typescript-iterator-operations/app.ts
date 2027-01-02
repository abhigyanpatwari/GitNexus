import { Key as K, Value as V, Holder } from './items.js';
class Value { run() {} }
class Key { run() {} }
export function mapped(items: Map<K,V>, reversed: ReadonlyMap<V,K>) {
  for (const key of items.keys()) key.run();
  for (const item of items.values()) item.run();
  for (const [k, v] of items.entries()) { k.run(); v.run(); }
  for (const [, v] of reversed.entries()) v.run();
}
export function array(items: K[], more: ReadonlyArray<V>, typed: Array<K>) {
  for (const key of items.values()) key.run();
  for (const [, item] of more.entries()) item.run();
  for (const item of more.values()) item.run();
  for (const [idx, k] of typed.entries()) k.run();
}
export function set(items: ReadonlySet<K>, other: Set<V>) {
  for (const key of items.keys()) key.run();
  for (const val of items.values()) val.run();
  for (const [k,v] of other.entries()) { k.run(); v.run(); }
}
export function nested(items: Map<K, [V,K]>, rows: [V,K][]) {
  for (const [v,k] of items.values()) { v.run(); k.run(); }
  for (const [key,[val]] of items.entries()) { key.run(); val.run(); }
  for (const [, [a,b]] of rows.entries()) { a.run(); b.run(); }
}
export async function asyncLoop(items: Map<K,V>) {
  for await (const [key, val] of items.entries()) { key.run(); val.run(); }
}

export function* keys(key: K): Generator<K, void, undefined> { yield key; }
export async function* values(value: V): AsyncGenerator<V, void, unknown> { yield value; }
export async function walk(key: K, value: V, keysIt: Generator<K, void, unknown>, vals: AsyncGenerator<V, void, unknown>, all: IterableIterator<K>) {
  for (const one of keys(key)) one.run();
  for (const one of keysIt) one.run();
  for await (const item of values(value)) item.run();
  for await (const item of vals) item.run();
  for (const one of all) one.run();
}

export function constructed() {
  const keys = new Set<K>();
  const m = new Map<K, V>();
  for (const k of keys.values()) k.run();
  for (const [k, v] of m) { k.run(); v.run(); }
  for (const pair of m.entries()) { pair[0].run(); pair[1].run(); }
  for (const [k, v] of m['entries']()) { k.run(); v.run(); }
  for (const v of m['values']()) v.run();
}

class Bag {
  values(): Key[] { return []; }
  entries(): [Key, Value][] { return []; }
  keys(): ReadonlySet<Value> { return new Set<Value>(); }
}
export function custom(bag: Bag) {
  for (const key of bag.values()) key.run();
  for (const value of bag.keys()) value.run();
  for (const [key, value] of bag.entries()) { key.run(); value.run(); }
}

export async function pending(items: Promise<K>[], others: Array<Promise<V>>,
  more: Set<Promise<K>>, stream: AsyncIterable<Promise<V>>) {
  for await (const key of items) key.run();
  for await (const value of others.values()) value.run();
  for await (const key of more) key.run();
  for await (const next of stream) (await next).run();
}

export function member(holder: Holder, m: Map<K, V>) {
  const entries = holder.table.entries();
  const keys = m.keys();
  const values = m.values();
  for (const item of holder.items.values()) item.run();
  for (const [k, v] of entries) { k.run(); v.run(); }
  for (const k of keys) k.run();
  function nested(m: Map<V, K>) {
    for (const v of values) v.run();
  }
  nested(holder.reverse);
}

export function writes(items: Key[], item: Value) {
  for (let item of items.values()) {
    item.run();
    item = new Value();
    item.run();
  }
  item.run();
}

export function filtered(items: K[], other: ReadonlyArray<V>, pairs: [K,V][]) {
  for (const item of items.filter(x => !!x)) item.run();
  for (const item of other.filter(() => true)) item.run();
  const retained = other.filter(x => x);
  for (const item of retained) item.run();
  for (const [k, v] of pairs.filter((pair): boolean => pair.length > 0)) { k.run(); v.run(); }
}

export function inlineFields(data: {items: K[], readonly rows: ReadonlyArray<V>, table: Map<K,V>}) {
  for (const k of data.items.values()) k.run();
  for (const [, v] of data.rows.entries()) v.run();
  for (const [k, v] of data.table) { k.run(); v.run(); }
  for (const k of data.items.filter(x => !!x)) k.run();
  function nested(data: {items: V[]}) {
    for (const v of data.items.values()) v.run();
  }
  const local: {items: Value[]} = {items: []};
  for (const item of local.items) item.run();
}
