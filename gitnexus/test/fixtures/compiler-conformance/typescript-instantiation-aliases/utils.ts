export function convert<T>(value: T) { return value; }
export class Box<T> {
  constructor(public item: T) {}
  read(): this { return this; }
}
