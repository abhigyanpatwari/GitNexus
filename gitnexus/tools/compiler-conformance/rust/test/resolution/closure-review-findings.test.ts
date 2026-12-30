import { callEdges } from '../../../support/worker.js';
import { describe, expect, it } from '../../../support/fixtures.js';
describe('#2735 — a multi-line closure binding is a call SOURCE (not merely fail-closed)', () => {
  it('Rust: a wrapped closure binding emits CALLS to target', async () => {
    const edges = await callEdges(
      'ml.rs',
      'fn target(x: i32) -> i32 { x }\nfn outer() -> i32 {\n' +
        '    let handler =\n        || target(1);\n    handler()\n}\n',
    );

    expect(edges).toEqual([
      'Function:ml.rs:outer -> Function:ml.rs:outer.handler@2:4',
      'Function:ml.rs:outer.handler@2:4 -> Function:ml.rs:target',
    ]);
  });
});
describe('#2699 review S3 — Rust closure bindings (previously untested entirely)', () => {
  it('a Rust closure binding is a call SOURCE', async () => {
    // The Rust half of this work shipped with ZERO test coverage — it was
    // verified once by a throwaway fixture and never pinned. Rust needed BOTH
    // channels because it emitted no graph node for `let f = || ...` at all.
    const edges = await callEdges(
      'a.rs',
      'fn target(x: i32) -> i32 { x }\nfn outer() -> i32 {\n    let handler = || target(1);\n    handler()\n}\n',
    );

    expect(edges).toEqual([
      'Function:a.rs:outer -> Function:a.rs:outer.handler@2:4',
      'Function:a.rs:outer.handler@2:4 -> Function:a.rs:target',
    ]);
  });
});
