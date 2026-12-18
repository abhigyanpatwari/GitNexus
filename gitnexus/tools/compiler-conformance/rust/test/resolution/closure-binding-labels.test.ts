import { callTargetsFor } from '../../../support/worker.js';
import { describe, expect, it } from '../../../support/fixtures.js';
describe('a value binding is never aliased onto a same-named callable', () => {
  it('Rust: a let binding does not call the same-named function', async () => {
    // Rust `let` bindings get no graph node at all, so the simple-name
    // fallback was the ONLY route — this is the shape with no value node to
    // claim the qualified key first.
    const targets = await callTargetsFor(
      'main.rs',
      'fn handler() -> i32 {\n    1\n}\n\n' +
        'fn caller(cb: fn() -> i32) -> i32 {\n    let handler = cb;\n    handler()\n}\n',
    );

    expect(targets).toEqual([]);
  });
});
