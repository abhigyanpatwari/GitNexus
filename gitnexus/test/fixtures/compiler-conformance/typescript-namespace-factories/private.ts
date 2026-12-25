export namespace Parts {
  class Item { close() {} }
  function open(): Item { return new Item(); }
  export function first() { open().close(); }
  namespace Hidden {
    export class Item { close() {} }
    export function open(): Item { return new Item(); }
  }
  export function wrapFirst(): Hidden.Item { return Hidden.open(); }
  export function shadowed(): Item {
    class Item { close() {} }
    return new Item();
  }
}

export namespace Parts {
  class Item { close() {} }
  function open(): Item { return new Item(); }
  export function second() { open().close(); }
  namespace Hidden {
    export class Item { close() {} }
    export function open(): Item { return new Item(); }
  }
  export function wrapSecond(): Hidden.Item { return Hidden.open(); }
}

export function run() {
  Parts.first();
  Parts.second();
  Parts.shadowed().close();
  Parts.wrapFirst().close();
  const saved = Parts.wrapSecond();
  saved.close();
}
