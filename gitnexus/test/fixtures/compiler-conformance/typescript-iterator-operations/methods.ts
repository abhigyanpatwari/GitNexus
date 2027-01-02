import type { Key, Value } from './items.js';

class Bag {
  rows(): [Key, Value][] { return []; }
  items(): Value[] { return []; }
  *records(): Generator<[Value, Key]> {}
}

export function custom(bag: Bag) {
  for (const [key, value] of bag.rows()) { key.run(); value.run(); }
  for (const item of bag.items()) item.run();
  for (const [value, key] of bag.records()) { value.run(); key.run(); }
}

export function aliases(map: Map<Key, Value>) {
  const values = map. values();
  const escaped = map.\u006beys();
  const pairs = map. /* entries */ entries();
  for (const value of values) value.run();
  for (const key of escaped) key.run();
  for (const [key, value] of pairs) { key.run(); value.run(); }
}
