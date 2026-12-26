class Result {
  done() {}
}
class Other {
  done() {}
}
class Root {
  static plain() {
    return new Result();
  }
  plain() {
    return new Other();
  }
  /** @returns {Result} */
  static typed() {
    return new Result();
  }
  /** @returns {Other} */
  typed() {
    return new Other();
  }
  static done() {}
  done() {}
}
class Child extends Root {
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
class Contract {
  done() {}
}
class Annotated extends Root {
  annotated() {
    /** @type {Contract} */
    const x = super.typed();
    x.done();
  }
}
