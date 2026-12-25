class Product { run() { return 1; } }
class Alternative { run() { return 2; } }

/** Constructs a product. */
function build() { return new Product(); }

/** @returns {Alternative} */
function documented() { return new Product(); }

export function direct() { return build().run(); }

export function repeated() {
  var result = build();
  result.run();
  var result = new Alternative();
  return result.run();
}

export function explicit() { return documented().run(); }
