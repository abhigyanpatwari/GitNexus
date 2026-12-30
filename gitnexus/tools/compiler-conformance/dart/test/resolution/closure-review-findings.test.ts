import { describe, expect, it } from '../../../support/fixtures.js';
import { callEdges } from '../../../support/worker.js';

describe('#2735 — a multi-line closure binding is a call SOURCE (not merely fail-closed)', () => {
  it('Dart: a multi-line var closure binding emits CALLS to target', async () => {
    const edges = await callEdges(
      'ml.dart',
      'int target(int x) => x;\nint outer() {\n' +
        '  var single = (int x) => target(x);\n' +
        '  var multi =\n    (int x) => target(x);\n  return 1;\n}\n',
    );

    expect(edges.some((e) => e.includes('multi') && e.endsWith('-> Function:ml.dart:target'))).toBe(
      true,
    );
    expect(
      edges.some((e) => e.startsWith('Function:ml.dart:outer ->') && e.endsWith('target')),
    ).toBe(false);
  });
});

describe('#2699 review P1-3 — every Dart binding shape can be a call SOURCE', () => {
  it('top-level `var` and `final` closures are call sources, not just function-local ones', async () => {
    // The first cut matched only `initialized_variable_definition`, which is
    // Dart's FUNCTION-LOCAL shape. A top-level `var` is `initialized_identifier`
    // and a top-level `final` is `static_final_declaration`, so idiomatic
    // top-level closures got no declaration capture, no synthesized scope, and
    // could never be sources. captures.ts already listed all three shapes for
    // callable-flow — the declaration rule just did not mirror it.
    const edges = await callEdges(
      'top.dart',
      'int target(int x) => x;\n' +
        'var topVar = (int x) => target(x);\n' +
        'final topFinal = (int y) => target(y);\n',
    );

    expect(edges).toEqual([
      'Function:top.dart:topFinal -> Function:top.dart:target',
      'Function:top.dart:topVar -> Function:top.dart:target',
    ]);
  });
});
