import { go, again, other, Thing, Item, SameItem, OtherItem } from './publish.js';
export function test(item: Item) {
  return go() + new Thing().read() + item.field.read();
}
export function repeat(item: SameItem) {
  return again() + item.field.read();
}
export function different(item: OtherItem) {
  return other() + item.field.read();
}
