import { Child, Factory, Item, Other } from './models.js';

class Product { run() { return 3; } }
const Alias = Item;

export function direct(x: Factory<Other>) { return x.direct().run(); }
export function saved(x: Factory<Other>) { const y = x.aliased(); return y.run(); }
export function parameter(x: Factory<Other>) { return x.parameter(Other).run(); }
export function structural(x: Factory<Other>) { return x.parameter(Child).run(); }
export function local(x: Factory<Other>) { return x.local(Other).run(); }
export function bound(x: Factory<Other>) { return x.bound().run(); }
export function literal(x: Factory<Other>) { return x.copied().run(); }
export function argument(x: Factory<Other>) { return x.numbered(2).run(); }
export function generic<Product extends Other>() { return new Product().run(); }
export function imported<Item extends Other>() { return new Item(1).run(); }
export function alias<Alias extends Other>() { const value = new Alias(2); return value.run(); }
export function nested() {
  class Product { run() { return 4; } }
  class Local<Product extends Other> {
    make() { const C = Product; return new C(); }
  }
  const x = new Local<Other>();
  return x.make().run();
}
export function enclosing<Product extends Other>() {
  class Local { make() { const C = Product; return new C(); } }
  const x = new Local();
  return x.make().run();
}
