import { convert, Box } from './utils.js';
const numberValue = convert<number>;
const StringBox = Box<string>;
export function use() {
  const box = new StringBox('valid');
  return numberValue(box.read().item.length);
}

export function local() {
  class Box<T> {
    constructor(public item: T) {}
    read(): this { return this; }
  }
  const NumberBox = Box<number>;
  const DirectBox = NumberBox;
  const original = new StringBox('test');
  const copy = new DirectBox(1);
  return convert(original.read().item) + copy.read().item;
}
