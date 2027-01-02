export class Item {
  run() {}
  get(): Item { return this; }
}

export class Instance {
  run() {}
  get(): Instance { return this; }
}

export class Holder {
  static #prepare() {}
  #prepareLocal() {}

  get current(): Instance { return new Instance(); }
  static get current(): Item { return new Item(); }
  static set current(value: Item) { value.run(); }

  saved: Instance = new Instance();
  static saved: Item = new Item();

  runLocal() {
    this.#prepareLocal();
    this.current.run();
    this.saved.get().run();
  }
  static runShared() {
    this.#prepare();
    this.current.run();
    this.saved.get().run();
  }
}

export class Child extends Holder {
  static throughArrow() {
    const read = () => this.current.run();
    read();
  }
  inherited() { this.current.run(); }
}
