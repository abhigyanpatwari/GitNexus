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
