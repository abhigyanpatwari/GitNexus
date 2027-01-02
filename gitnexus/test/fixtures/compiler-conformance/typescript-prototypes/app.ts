import { Base as Root } from './base.js';
import * as ns from './base.js';
class Base { run() {} }
class Other { run() {} }
class Box { prototype = new Other(); }
export function direct() {
  Root.prototype.run();
  Root.run();
}
export function literal() { Root['prototype']['run'](); }
export function nested() { ns.Base.prototype.run(); }
export function shadowed(Root: Box) { Root.prototype.run(); }
class Child extends Root {}
export function inherited() { Child.prototype.run(); }
