export class Entry {
  save() {
    return 1;
  }
}

export class Selected extends Entry {
  override save() {
    return 2;
  }
}

export class Rows {
  [slot: number]: Entry;
  length = 0;
  [0]!: Selected;
  ['2'] = new Selected();

  constructor(public readonly first?: Selected) {}

  clear() {
    this.length = 0;
  }
}

export class Table {
  static [slot: number]: Entry;
  static 0: Selected;
  [slot: number]: Selected;

  static clear() {}
  update() {}
}

export class Dictionary {
  [name: string]: Entry;
  static first: Selected;

  constructor(readonly start: Selected) {}
}

export class Mixed {
  [name: string]: Entry;
  [slot: number]: Selected;
  label!: Entry;
}

export interface Reversed {
  [slot: number]: Selected;
  [name: string]: Entry;
  title: Selected;
}

export class Inferred {
  constructor(readonly chosen = new Selected()) {}

  static [name: string]: Entry;
  static best = new Selected();
  [slot: number]: Entry;
  get 0(): Selected {
    return new Selected();
  }
}

export class Collection extends Array<Entry> {
  1!: Selected;
}

export class Slot {
  save() {
    return 4;
  }
}

export function localStore<Slot extends Selected>(item: Slot) {
  class Store {
    field: Slot = item;
    constructor(readonly start: Slot) {}
    get key(): Slot {
      return item;
    }
  }
  function read(store: Store) {
    return [store['field'].save(), store['start'].save(), store['key'].save()];
  }
  return read;
}

export class Action {
  call(_receiver: unknown) {}
}

export class Actions {
  [name: string]: Action;
  stored = new Action();
}

export class Accessors {
  [name: string]: Entry;
  set first(_value: Entry) {}
  get first(): Selected {
    return new Selected();
  }
  static [name: string]: Entry;
  static get last(): Selected {
    return new Selected();
  }
  static set last(_value: Entry) {}
}

export interface View {
  [slot: number]: Entry;
  get 0(): Selected;
}

const key: unique symbol = Symbol();
export class Flags {
  get [key]() {
    return true;
  }
  static selected = new Selected();
}
