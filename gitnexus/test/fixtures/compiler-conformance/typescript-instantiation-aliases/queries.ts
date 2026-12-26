import * as Lib from './factories.js';
import { Factory } from './factories.js';

class Inherited {
  static make() { return new Inherited(); }
  read() { return 0; }
}
class Product {
  read() { return 0; }
}

export function aliasFactoryProduct(first: typeof Factory, other: typeof Lib.Inherited) {
  class Factory { static make() { return new Inherited(); } }
  const selected = other.make();
  return first.make().read() + first.typed().read() + other.make().read() +
    other.typed().read() + selected.read() + new Product().read();
}

const Original = Factory;

export function queriedFactory(selected: typeof Original, other: typeof Lib.Inherited) {
  const Original = Inherited;
  const Lib = { Inherited };
  return selected.make().read() + other.make().read() + Original.make().read() + Lib.Inherited.name;
}

export function earlierParameter(Original: typeof Inherited, selected: typeof Original) {
  return selected.make().read();
}
