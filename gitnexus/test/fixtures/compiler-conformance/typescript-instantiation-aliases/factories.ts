export class Product {
  read() { return 1; }
}

export class Factory {
  static make() { return new Product(); }
  static typed(): Product { return new Product(); }
}

export class Inherited extends Factory {}
