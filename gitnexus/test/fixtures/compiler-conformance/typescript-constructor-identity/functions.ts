import { Product as Item } from './models.js';

class Product { run() { return 3; } }
function create() { return new Product(); }
export function documented(): Item { return new Product(); }

export function direct() { return create().run(); }

export function repeated() {
  var result = create();
  result.run();
  var result = new Item();
  return result.run();
}

export function explicit() { return documented().run(); }
