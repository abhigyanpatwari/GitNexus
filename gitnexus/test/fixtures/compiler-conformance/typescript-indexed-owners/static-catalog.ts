class Entry {
  check() {
    return 1;
  }
  toUpperCase() {
    return 2;
  }
}

class Row {
  check() {
    return 3;
  }
  toUpperCase() {
    return 4;
  }
}

export class Catalog {
  static [slot: string]: Entry;
  [slot: string]: Row;
}

export class Numeric {
  static readonly [key: number]: Entry;
}

class SeparateLine {
  static
  readonly [key: number]: Entry;
}

export function separateLine() {
  return SeparateLine[0].check();
}

export class Selected extends Entry {
  override check() {
    return 5;
  }
}

export class Merged {
  static [key: string]: Entry;
}
export namespace Merged {
  export const selected = new Selected();
}

export function localMember() {
  return Merged['selected'].check();
}

export class Named {
  static [key: string]: Entry;
  static selected: Selected;
}

export class Derived extends Catalog {
  static selected: Selected;
}

export class Mixed {
  static [key: string]: Entry;
  static [key: number]: Selected;
}

class T {
  check() {
    return 6;
  }
}

class Box<T> {
  static [key: string]: Entry;
  [key: string]: T;
}

export function unboundPrototype() {
  return Box.prototype['field'].check();
}

export function boundInstance(box: Box<Selected>) {
  return box['field'].check();
}

export function distinct(value: T) {
  return value.check();
}

export function constrained<T extends Selected>() {
  class Local {
    static [name: string]: T;
  }
  return Local['key'].check();
}
