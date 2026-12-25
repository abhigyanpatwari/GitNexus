// The callee at each site is a parameter. The module function with the
// same spelling is a decoy even when its arity agrees.
export function call() {
  return -1;
}

export const invokeArrow = <T>(call: () => T, _deps: unknown[]): T => call();

export const invokeExpression = function (call: (value: number) => number) {
  return call(2);
};

export var invokeGenerator = function* (call: () => string) {
  yield call();
};

export function later<T>() {
  return (call: () => T) => call();
}

export const object = {
  command: (call: () => string) => call(),
};

export const mixed = (_skip = 1, call: () => number) => call();

export function named(this: unknown, _skip = 2, call: () => string) {
  return call();
}
