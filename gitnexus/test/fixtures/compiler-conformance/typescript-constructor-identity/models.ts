export class Product { run() { return 1; } }
export class Other { run() { return 2; } }
export class Child extends Product {}
export class Item { constructor(public n: number) {} run() { return this.n; } }

export class Factory<Product> {
  direct() { return new Product(); }
  aliased() { const C = Product; return new C(); }
  parameter(C: typeof Other) { return new C(); }
  local(Product: typeof Other) { return new Product(); }
  bound<Other extends Product>() { return new Other(); }
  numbered(n: number) { return new Item(n); }
  copied() { const C = Item; return new C(1); }
  protected inside() { return new Product(); }
  private hidden() { return new Other(); }
  own() { return this.hidden().run(); }
}

export class Sub extends Factory<Other> {
  parent() { return super.inside().run(); }
  self(value: Sub) { return value.inside().run(); }
}
