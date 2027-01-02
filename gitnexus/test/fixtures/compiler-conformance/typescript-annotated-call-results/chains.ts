import { Base, Child as Actual, Extended } from './factory.js';

class Child { run() { return 0; } }
export function inherited(x: Actual) { return x.step().step().run(); }
export function bounded(x: Actual) { return x.fixed().run(); }
export function fromNew() { return new Actual().step().extra(); }
export function grouped(x: Actual) { return (x.step()).run(); }
export function optional(x?: Actual) { return x?.step()?.run(); }
export function explicit(x: Actual) { const y: Base = x.step(); return y.run(); }
export function saved(x: Actual) { const y = x.withNumber(1); return y.run(); }
export function guarded(x: Base) {
  if (x instanceof Actual && x instanceof Base) {
    const y = x.step();
    return y.run();
  }
}
export function signature(x: Extended) { return x.step().run(); }
export function extension(x: Extended) { return x.step().extra(); }
