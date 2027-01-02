import type { Prefixed, Plain, Suffixed, State as Store } from './defs.js';

class Right {
  run() {}
}
class Left {
  run() {}
}
interface State {
  left: Left;
  right: Right;
}

export function remap(v: Prefixed<Store>) {
  v.useRight.run();
  v.useLeft.run();
}
export function local(v: Prefixed<State>) {
  v.useLeft.run();
}
export function plain(v: Plain<Store>) {
  v.getright.run();
}
export function post(v: Suffixed<Store>) {
  v.LeftRef.run();
}
