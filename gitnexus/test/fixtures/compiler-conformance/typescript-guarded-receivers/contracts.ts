export class Red {
  readonly kind = 'red';
  save() {}
  red() {}
}
export class Blue {
  readonly kind = 'blue';
  save() {}
  blue() {}
}
export class Decoy {
  readonly kind = 'blue';
  save() {}
  blue() {}
}
export function isBlue(value: Red | Blue): value is Blue { return value.kind === 'blue'; }
export function choose(_index: number, value: Red | Blue): value is Blue { return value.kind === 'blue'; }
export function visible(_value: Red | Blue): boolean { return true; }
export class Green {
  readonly kind = 'green';
  save() {}
}
export type Color = Red | Blue;
