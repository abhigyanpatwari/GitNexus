import * as Lib from './types.js';
import type { Forward } from './types.js';

class Target { read() { return 0; } }
const Saved = Lib.Target;
type Saved = Target;
interface Local { read(): number }
const Local = Saved;
class Container { nested = new Target(); }
const Alias = Container;

export function use(x: Saved, y: Local, z: Forward) {
  return x.read() + y.read() + z.read() + new Saved().read() + (new Local()).read() +
    new Alias().nested.read();
}

export function shadow(Saved: typeof Lib.Target, Alias: typeof Container) {
  return new Saved().read() + Saved.make() + new Alias().nested.read();
}
