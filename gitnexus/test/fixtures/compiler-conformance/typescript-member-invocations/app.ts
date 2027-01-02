function leaf(value: number) { return value; }
function argument() { return 5; }

function viaKey(fn: (n: number) => number, key: string) {
  return (fn as any)[key](argument());
}
function viaLiteral(fn: (n: number) => number) {
  return (fn as any)["other"](argument());
}
function viaCall(fn: (n: number) => number) {
  return fn(argument());
}
function viaMethod(fn: (n: number) => number) {
  return (fn as any).other(argument());
}
export function run() {
  return viaKey(leaf, 'other') + viaLiteral(leaf) + viaCall(leaf) + viaMethod(leaf);
}
