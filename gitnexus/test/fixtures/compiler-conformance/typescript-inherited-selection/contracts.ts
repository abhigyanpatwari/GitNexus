export interface Reader {
  read(): number;
}
export interface Extended extends Reader {
  read(): number;
}
export interface Inherited extends Extended {}
export interface Counter {
  read(): number;
}
export class Source {
  read() {
    return 1;
  }
  static read() {
    return 10;
  }
}
export class Passthrough extends Source implements Reader, Counter {}
export class Derived extends Passthrough {
  override read() {
    return 2;
  }
  static override read() {
    return 20;
  }
}
