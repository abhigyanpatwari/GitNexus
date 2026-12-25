export class Base { done() {} }
class Other { done() {} }
export function run(this: Base) { this.done(); }
export function child(this: Base) {
  const next = () => this.done();
  next();
}
export function* stream(this: Base) { this.done(); }
export const direct = function (this: Base) { this.done(); };
export class Host {
  done() {}
  static done() {}
  method(this: Base) { this.done(); }
  static launch(this: Base) { this.done(); }
  nested(this: Base) {
    function inner(this: Other) { this.done(); }
    return () => this.done();
  }
}
