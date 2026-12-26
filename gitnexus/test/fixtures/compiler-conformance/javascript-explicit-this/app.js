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
  /**@this {Base} */
  compact() { this.done(); }
  /** @this Base */
  bare() { this.done(); }
  /** @thisExample {Base} */
  otherTag() { this.done(); }
  /** See {@link @this} */
  reference() { this.done(); }
  /** Contact team@this.example */
  email() { this.done(); }
  /** @this {Base} @thisExample */
  documented() { this.done(); }
  /** @this{Base} */
  tight() { this.done(); }
  /** Read {@link Host#done | @this {Other}} here. */
  linkText() { this.done(); }
  /** {@linkcode Host#done | @this {Other}} @this {Base} */
  afterLink() { this.done(); }
  /** {@linkplain Base | @this Other} */
  linkLabel() { this.done(); }
  /** The example `owner @this {Other}` uses this method. */
  example() { this.done(); }
  /** @this Base @returns {void} */
  beforeReturn() { this.done(); }
  /** @this Base @this {Other} */
  firstTag() { this.done(); }
  /** @this Base for legacy callers */
  trailingText() { this.done(); }
  /** @this
   * {Base}
   */
  continued() { this.done(); }
}
