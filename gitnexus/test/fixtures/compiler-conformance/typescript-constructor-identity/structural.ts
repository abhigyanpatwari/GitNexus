class Expected { run() { return 1; } }
class Peer { run() { return 2; } }
class Merged {}
interface Merged { run(): number; }
Merged.prototype.run = () => 1;
class Required { toString() { return 'label'; } }
class Actual {}
class Creator {
  described(C: typeof Required) { return new C(); }
  make(C: typeof Expected) { return new C(); }
  overloaded(C: typeof Expected): Expected;
  overloaded(C: typeof Expected) { return new C(); }
}
export function implicit(v: Creator) { return v.described(Actual).toString(); }
export function merged(v: Creator) { return v.make(Merged).run(); }
export function structural(v: Creator) { return v.overloaded(Peer).run(); }
export function saved(v: Creator) { const x = v.overloaded(Peer); return x.run(); }

class Hidden { private constructor() {} run() { return 3; } }
class Restricted { protected constructor() {} run() { return 4; } }
export function hidden(v: Creator) { return v.make(Hidden).run(); }
export function restricted(v: Creator) { return v.make(Restricted).run(); }
