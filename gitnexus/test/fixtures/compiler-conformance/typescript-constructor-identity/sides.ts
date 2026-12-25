class Answer { run() { return 1; } }
class BoundAnswer { run() { return 2; } }
class Other {
  static build(): BoundAnswer { return new BoundAnswer(); }
  build(): BoundAnswer { return new BoundAnswer(); }
}

class Value {
  static build(): Answer { return new Answer(); }
  run() { return 3; }
}

export function both<Value extends Other>(input: Value) {
  input.build().run();
  Value.build().run();
  return new Value().run();
}

export function unbounded<Value>() { return Value.build().run(); }

export class Context<Value extends Other> {
  constructed() { return new Value().run(); }
  staticSide() { return Value.build().run(); }
  instanceSide(input: Value) { return input.build().run(); }
}
