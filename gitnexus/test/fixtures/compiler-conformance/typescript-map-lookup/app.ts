import { Service as Imported, type Table, type Reversed, type Reader, Box } from './lib.js';

class Service {
  check() { return 'local'; }
}

export function direct(m: Map<string, Imported>) { return m.get("key")?.check(); }
export function required(m: Map<string, Imported>, key: string) { return m.get(key)!.check(); }
export function saved(m: Map<string, Imported>) {
  const item = m.get("item");
  return item?.check();
}
export function reader(m: ReadonlyMap<string, Imported>) { return m.get("x")?.check(); }
export function weak(m: WeakMap<object, Imported>, key: object) { return m.get(key)?.check(); }
export function alias(m: Table) { return m.get("x")?.check(); }
export function field(x: Box) { return x.table.get("x")?.check(); }
export function fresh() {
  const m = new Map<string, Imported>();
  return m.get("x")?.check();
}
export function local(m: Map<number, Service>) { return m.get(0)?.check(); }
export function shadowed(m: Map<string, Imported>) {
  class Imported { check() { return 'hide'; } }
  return m.get("x")?.check();
}
export function optional(m?: Map<string, Imported>) { return m?.get("x")?.check(); }
export function swapped(m: Reversed<Service, string>) { return m.get("x")?.check(); }
export function through(m: Reader<Imported>) { return (m.get("x"))?.check(); }
export function keyed(m: Table) { return m["get"]("x")?.check(); }

class Fluent {
  get(): this { return this; }
  check() {}
}

export function sameSpelling(m: Map<string, Imported>, fluent: Fluent) {
  m.get('key')?.check();
  fluent.get().check();
}
