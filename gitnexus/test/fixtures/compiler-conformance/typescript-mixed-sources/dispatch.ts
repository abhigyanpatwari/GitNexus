class Text { run() { return 2; } }
class Numeric { run() { return 3; } }

export function select(key: string): Text;
export function select(key: number): Numeric;
export function select(key: string | number) {
  return typeof key === 'string' ? new Text() : new Numeric();
}

export function defaultValue() { return new Numeric(); }

export function route(key: "home"): Numeric;
export function route(key: string): Text;
export function route(key: string) {
  return key === "home" ? new Numeric() : new Text();
}

export function pick(key: number): Text;
export function pick<T extends string>(key: number): Text;
export function pick<T extends number>(key: number): Numeric;
export function pick(key: number): Text | Numeric {
  return key === 2 ? new Numeric() : new Text();
}

export function mirror(value: "home"): Numeric;
export function mirror(value: unknown): Text;
export function mirror(value: unknown) {
  return value === "home" ? new Numeric() : new Text();
}

export function possible(value: never): Numeric;
export function possible(value: string): Text;
export function possible(value: string) { return new Text(); }

class Fallback { run() { return 4; } }

export function classify(value: true): Numeric;
export function classify(value: boolean): Text;
export function classify(value: bigint): Numeric;
export function classify(value: number): Text;
export function classify(value: unknown): Fallback;
export function classify(value: unknown) {
  if (typeof value === "bigint" || value === true) return new Numeric();
  if (typeof value === "number" || value === false) return new Text();
  return new Fallback();
}
