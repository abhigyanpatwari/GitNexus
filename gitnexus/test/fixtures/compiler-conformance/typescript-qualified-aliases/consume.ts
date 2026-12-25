import { go, Thing, Item } from './publish.js';
export function test(item: Item) {
  return go() + new Thing().read() + item.field.read();
}
