export class Base { done() {} }
class Other { done() {} }
/** @this {Base} */
export function run() { this.done(); }
/** @this {Base} */
export function* stream() { this.done(); }
export class Host {
  done() {}
  static done() {}
  /** @this {Base} */
  method() { this.done(); }
  /** @this {Base} */
  static launch() { this.done(); }
}
