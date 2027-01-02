export class Key { run() {} }
export class Value { run() {} }
export class Holder {
  items: Key[] = [];
  table: Map<Key, Value> = new Map();
  reverse: Map<Value, Key> = new Map();
  inside(items: Value[]) {
    for (const item of this.items.values()) item.run();
    for (const [k, v] of this.table.entries()) { k.run(); v.run(); }
  }
}
