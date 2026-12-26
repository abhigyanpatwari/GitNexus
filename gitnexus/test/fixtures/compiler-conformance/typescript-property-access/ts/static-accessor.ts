class Counter {
  read() {
    return 1;
  }
}

class Store {
  static accessor item: Counter = new Counter();

  static inspect() {
    return this.item.read();
  }
}

class Literal {
  static accessor = 3;
  static item = 0;
}

class Factory {
  static accessor() {
    return 4;
  }
}

export function replace() {
  Store.item = new Counter();
  return Store.item.read() + Literal.accessor + Factory.accessor();
}

abstract class Registry {
  abstract accessor source: Counter;

  readSource() {
    return this.source.read();
  }
}

class LocalRegistry extends Registry {
  override accessor source = new Counter();
}

export function localRead(registry: LocalRegistry) {
  return registry.source.read();
}
