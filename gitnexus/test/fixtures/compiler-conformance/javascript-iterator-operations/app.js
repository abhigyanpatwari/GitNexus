/// <reference lib="esnext.disposable" />
export class Session {
  [Symbol.dispose]() {}
  async [Symbol.asyncDispose]() {}
  run() {}
}
export class Other { run() {} }
/** @param {Session[]} items
 * @param {Other} item */
export async function resource(items, item) {
  for (using item of items) item.run();
  for (await using item of items) item.run();
  for await (using item of items) item.run();
  for await (await using item of items) item.run();
  item.run();
}

class Key { run() {} }
class Item { run() {} }
/** @param {Map<Key,Item>} dict */
export function map(dict) {
  for(const k of dict.keys()) k.run();
  for(const v of dict.values()) v.run();
  for(const [k,v] of dict.entries()) { k.run(); v.run(); }
}
/** @param {Key[]} items */
export function array(items) {
  for(const k of items.values()) k.run();
  for(const [,k] of items.entries()) k.run();
  for(const k of items.filter(key => !!key)) k.run();
  const retained = items.filter(key => key);
  for(const k of retained) k.run();
}
/** @param {Set<Item>} items */
export function set(items) {
  for(const k of items.keys()) k.run();
  for(const k of items.values()) k.run();
  for(const [k,v] of items.entries()) {k.run();v.run();}
}
