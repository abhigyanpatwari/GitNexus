import { Root } from './base.js';
class Result {
  done() {}
}
export class Child extends Root {
  direct() {
    super.plain().done();
  }
  static direct() {
    super.plain().done();
  }
  bound() {
    const value = super.plain();
    value.done();
  }
  static bound() {
    const value = super.plain();
    value.done();
  }
  chained() {
    super.typed().done();
  }
  static chained() {
    super.typed().done();
  }
  indexed() {
    super['typed']().done();
  }
  assigned() {
    const x = super.typed();
    x.done();
  }
  static assigned() {
    const x = super.typed();
    x.done();
  }
}
