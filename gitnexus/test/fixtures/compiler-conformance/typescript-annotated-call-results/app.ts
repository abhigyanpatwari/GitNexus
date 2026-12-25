import { choose as pick, arrow, expression, find, alternate, candidate } from './factory.js';

class First { run() { return 'decoy'; } }
class Second { run() { return 'local'; } }

export function spread() { return pick(...['x'] as const).run(); }
export function direct() { return pick(1).run(); }
export function tuple(keys: readonly [string]) { return pick(...keys).run(); }
export function imported() { return arrow('x').run(); }
export function saved() {
  const item = expression(1);
  return item.run();
}
export function shadow() {
  const pick = (key: string): Second => new Second();
  return pick('x').run();
}
export function generic(x: Second) {
  const id = <First>(value: First): First => value;
  return id(x).run();
}

export function optional() { return find()?.run(); }
export function checked() {
  const value = alternate();
  if (!value) return;
  return value.run();
}
export function nonNull() { return find()!.run(); }
export function sharedSignature() {
  const value = candidate();
  if (value) return value.run();
}

function apply(value: string, predicate: (text: string) => boolean = () => true): boolean {
  let copy = value;
  return predicate(copy);
}

export function validate(value: string) {
  return apply(value, (text) => text.length > 0);
}
