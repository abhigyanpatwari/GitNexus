import { Blue, Decoy, Green, Red } from './contracts.js';

export function snapshot() {
  const fresh = new Blue();
  let value: Red | Blue | Green = new Red();
  value = fresh;
  const saved = value;
  value = new Green();
  saved.save();
  value.save();
}

export function initialize(blue: Blue) {
  const value: Red | Blue = blue;
  value.save();
}

export function assigned(value: Red | Blue | Green, blue: Blue) {
  value = blue;
  value.save();
}

export function grouped() {
  const value: Red | Blue = (new Blue());
  value.save();
}

export function nested() {
  let value: Red | Blue = new Red();
  value = new Blue();
  {
    class Blue { save() {} }
    value.save();
  }
}

class Same {
  static helper(): number { return 1; }
  run() {}
}
class Peer {
  static helper(): string { return 'peer'; }
  run() {}
}

export function overlap() {
  let value: Same | Peer = new Same();
  value = new Peer();
  value.run();
}

export function partial(value: Red | Blue | Decoy) {
  value = new Decoy();
  value.save();
}

export function hoisted() {
  let value: Red | Blue = new Red();
  value = new Blue();
  function read() { value.save(); }
  return read;
}

export function late() {
  let value: Red | Blue = new Red();
  value = new Blue();
  const read = () => value.save();
  return read;
}

export function early() {
  let value: Red | Blue = new Blue();
  const read = () => value.save();
  value = new Red();
  return read;
}

export function reassignedVar() {
  var value: Red | Blue = new Red();
  value = new Blue();
  value.save();
}

export function loop(n: number) {
  let value: Red | Blue = new Blue();
  while (n-- > 0) {
    value.save();
    value = new Red();
  }
}

export function repeated(flag: boolean) {
  var value: Red | Blue = new Blue();
  value.save();
  if (flag) {
    var value: Red | Blue = new Red();
    value.save();
  }
  value.save();
}

export function retained() {
  var value = new Same();
  value.run();
  var value = new Peer();
  value.run();
}

type TextResult = string;
class NumberReader { read(): number { return 1; } }
class Writer { read() {} }
class TextReader { read(): TextResult { return 'ok'; } }

export function resultTypes(a: NumberReader | TextReader, b: Writer | TextReader) {
  a = new TextReader();
  b = new TextReader();
  a.read();
  b.read();
}

export function lexicalInitializer(color: Red) {
  var value: Red | Blue = new Red();
  {
    const color: Blue = new Blue();
    var value: Red | Blue = color;
    value.save();
  }
}

export function nestedSlot({ pair: { key: value } }: { pair: { key: Red | Blue } }) {
  value.save();
  value = new Blue();
  value.save();
}

export function tupleSlot([value]: [item: Red | Blue]) {
  value = new Red();
  value.save();
}

export function adjacent({ value }: { value: Red | Blue }) {
  value = new Blue();
  // The second reference starts at the exact end of the inner block.
  { const value = new Red(); value.save(); }value.save();
}
