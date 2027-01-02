export class Result {
  done() {}
}
export class Other {
  done() {}
}
export class Root {
  static plain() {
    return new Result();
  }
  plain() {
    return new Other();
  }
  static typed(): Result {
    return new Result();
  }
  typed(): Other {
    return new Other();
  }
  static done() {}
  done() {}
}
