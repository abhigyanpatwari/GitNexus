export class First { run() { return 'first'; } }
export class Second { run() { return 'second'; } }

export function choose(key: string): First;
export function choose(key: number): Second;
export function choose(key: string | number) {
  return typeof key === 'string' ? new First() : new Second();
}

export const arrow = (key: string): First => new First();
export const expression = function named(key: number): Second { return new Second(); };

export class Base {
  step(): this { return this; }
  withNumber(n: number): this { return this; }
  fixed(): Base { return this; }
  run() { return 1; }
}
export class Child extends Base {
  override run() { return 2; }
  extra() { return 3; }
}
export interface Schema { step(): this; run(): number }
export interface Extended extends Schema { run(): number; extra(): void }

export function find(): First | undefined { return undefined; }
export function alternate(): Second | null { return null; }
export function candidate(): First | Second | undefined { return new First(); }

export function select(value: true): First;
export function select(value: 'home'): First;
export function select(value: string): Second;
export function select(value: boolean): Second;
export function select(value: unknown): Second;
export function select(value: unknown) {
  return value === true || value === 'home' ? new First() : new Second();
}
