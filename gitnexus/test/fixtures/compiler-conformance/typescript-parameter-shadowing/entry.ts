export class Address { before(): void {} after(): void {} save(): void {} }
export class User { before(): void {} after(): void {} save(): void {} }
export function control(l: Address): void { l.save(); }
export function innerBlock(l: Address): void { { const l = new User(); l.save(); } }
export function forOf(l: Address, users: User[]): void { l.before(); for (const l of users) { l.save(); } l.after(); }
export function partial(l: Address, flag: boolean): void { l.before(); if (flag) { const l = new User(); l.save(); } l.after(); }
export function destructuredVar({ l }: { l: Address }): void { var l = new User(); l.save(); }
export function destructuredWrite({ l }: { l: Address }, flag: boolean): void { l = new User(); l.save(); if (flag) { l = new User(); l.after(); } }

export class Base { run() {} }
export class First extends Base { first = 1; run() {} }
export class Second extends Base { second = 2; run() {} }
export function assignSame({ value }: { value: First }) {
  value = new First();
  value.run();
}
export function assignRenamed({ source: value }: { source: Base }) {
  value = new Second();
  value.run();
}
export function assignUnion({ value }: { value: First | Second }) {
  value = new Second();
  value.run();
  value = new First();
  value.run();
}
export function assignVar({ value }: { value: Base }) {
  var value: Base = new Second();
  value.run();
}
export function assignTuple([value]: [Base]) {
  value = new Second();
  value.run();
}
export function assignConditional({ value }: { value: Base }, flag: boolean) {
  if (flag) value = new Second();
  value.run();
}
export function assignNested({ a: { b: value } }: { a: { b: Base } }) {
  value = new Second();
  value.run();
}
export function captured({ value }: { value: Base }) {
  value.run();
  { const value = new Second(); value.run(); }
  value.run();
}
export function plainUnion(value: First | Second) {
  value = new Second(); value.run();
  value = new First(); value.run();
}
export function narrowPlain(value: Base) {
  value = new Second(); value.run();
}
