namespace Values {
  export function convert<T>(a: T) { return a; }
  export class Box<T> {
    constructor(public value: T) {}
    read() { return this.value; }
  }
}
const NumberBox = Values.Box<number>;
const convert = Values.convert<string>;
export function use() {
  return new NumberBox(1).read() + convert('ab');
}
