import { Derived, Inherited, Passthrough } from './contracts.js';
class Leaf extends Derived {}
class Another extends Passthrough {}
export function run(leaf: Leaf, other: Another, view: Inherited) {
  return leaf.read() + Leaf.read() + other.read() + Another.read() + view.read();
}
