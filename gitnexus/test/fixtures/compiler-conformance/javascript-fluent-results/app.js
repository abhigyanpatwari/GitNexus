class Parent {
  static create() { return new Decoy(); }
  start() { return this; }
  /** @returns {Parent} */
  fixed() { return this; }
  run() { return 1; }
}
class Child extends Parent {
  create() { return this; }
  run() { return 2; }
}
class Decoy { run() { return 3; } }

export function alias() { const C = Child; return C.create().run(); }
export function own() { return new Parent().start().run(); }
export function child() { return new Child().start().run(); }
export function saved() { const y = new Child().start(); return y.run(); }
export function typed() { return new Child().fixed().run(); }
/** @param {Child} x */
export function param(x) { const c = x.start(); return c.run(); }
/** @param {Parent} x */
export function guard(x) { if (x instanceof Child) return x.start().run(); }
/** @param {Child} x */
export function guardBroad(x) { if (x instanceof Parent) return x.start().run(); }
