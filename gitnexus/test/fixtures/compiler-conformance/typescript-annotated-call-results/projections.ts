class Base {
  one(): this[] { return [this]; }
  multi(): this[][] { return [[this]]; }
  tuple(): [this, Base] { return [this, this]; }
  async ready(): Promise<this> { return this; }
}

class Derived extends Base {
  run() { return 1; }
}

export function made() { return new Derived().one()[0].run(); }

export function saved(value: Derived) {
  const current = value.one()[0];
  return current.run();
}

export function named(value: Derived, key: number) {
  return value.multi()[key][0].run();
}

export function selected(value: Derived) { return value.tuple()[0].run(); }

export async function directWait(value: Derived) { return (await value.ready()).run(); }

export async function savedWait(value: Derived) {
  const current = await value.ready();
  return current.run();
}
