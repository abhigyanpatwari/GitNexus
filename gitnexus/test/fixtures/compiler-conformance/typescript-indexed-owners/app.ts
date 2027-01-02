import * as Lib from './lib.js';
import { Array as Custom, type Bucket, type Row, type Shelf, type Dict } from './lib.js';

class Decoy {
  check() {
    return 3;
  }
}
class Actual {
  check() {
    return 4;
  }
}

export function qualified(rows: Lib.Array<Decoy>) {
  return rows[0].check();
}
export function named(rows: Lib.Bag<Decoy>, index: number) {
  return rows[index].check();
}
export function alias(rows: Lib.LocalArray<Decoy>) {
  return rows[0].check();
}
export function imported(rows: Bucket<Decoy>) {
  return rows[0].check();
}
export function savedAlias(rows: Lib.Bucket<Decoy>) {
  const selected = rows[0];
  return selected.check();
}
export function savedIndex(rows: Custom<Decoy>) {
  const selected = rows[0];
  return selected.check();
}
export function builtin(rows: Array<Decoy>) {
  const selected = rows[0];
  return selected.check();
}
export function local(rows: Actual[]) {
  return rows[0].check();
}
export function nested(rows: Row[]) {
  const selected = rows[0][1];
  return selected.check();
}
export function namedArray(rows: Shelf) {
  const selected = rows['0'];
  return selected.check();
}
export function member(row: Dict) {
  const selected = row.key;
  return selected.check();
}
export function destructured(row: Dict) {
  const { key: selected } = row;
  return selected.check();
}
