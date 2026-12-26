class Item { close() {} }

export namespace State {
  export class Item { close() {} }
  export const badge = () => 1;
  export const entries = function* () { yield 1; };
  export namespace Inner { export class Item { close() {} } }
}

export namespace State {
  export function start(): Item { return new Item(); }
  export namespace Inner {
    export function start(): Item { return new Item(); }
  }
}

export namespace Other {
  export class Item { close() {} }
  export const badge = () => 2;
  export const entries = function* () { yield 2; };
  export function start(): Item { return new Item(); }
  export namespace Item { export const id = 1; }
  export namespace start { export const id = 2; }
}

export function pair() {
  State.start().close();
  Other.start().close();
  State.Inner.start().close();
  State.entries();
  Other.entries();
  return State.badge() + Other.badge();
}

export namespace Tools {
  export class First { close() {} }
  export class Second { close() {} }
  export function open(key: number): First;
  export function open(key: string): Second;
  export function open(key: number | string): First | Second {
    return typeof key === 'number' ? new First() : new Second();
  }
  export namespace open { export const id = 3; }
}

export function overloaded() {
  Tools.open(1).close();
  Tools.open('x').close();
}
