class Zero { run() { return 0; } }
class Label<T extends string, N extends number = number> { run() { return 1; } }
class Overloaded {
  constructor(key: 1);
  constructor(key: number) {}
  run() { return 2; }
}
class Numeric { constructor(value: number) {} run() { return 3; } }
class Maker {
  empty(rest: []) { return new Zero(...rest); }
  inline() { return new Zero(...([] as [])); }
  literal() { const Alias = Overloaded; return new Alias(1); }
  signed() { return new Numeric(-1); }
  parameter(n: number) { return new Numeric((n)); }
  typed() { return new Label<'test'>(); }
}
export function empty(x: Maker) { return x.empty([]).run(); }
export function inline(x: Maker) { return x.inline().run(); }
export function literal(x: Maker) { return x.literal().run(); }
export function signed(x: Maker) { return x.signed().run(); }
export function parameter(x: Maker) { return x.parameter(1).run(); }
export function typed(x: Maker) { return x.typed().run(); }
export function two() { return new Label<string, 2>().run(); }

export function grouped() { return new Label<((/* type */ string)), -1>().run(); }
export function bottom() { return new Label<never>().run(); }
export function top() { return new Label<any>().run(); }
