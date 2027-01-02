class Active { run() { return 1; } }
class Idle { run() { return 0; } }
function requireActive(x: Active | Idle): asserts x is Active {
  if (!(x instanceof Active)) throw new Error('not ready');
}
function requireTrue(value: boolean): asserts value {
  if (!value) throw new Error('not ready');
}
export function check(x: Active | Idle) {
  requireActive(x);
  return x.run();
}
export function checkCondition(x: Active | Idle) {
  requireTrue(x instanceof Active);
  return x.run();
}
