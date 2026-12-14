import { describe, expect, it } from '../../../support/fixtures.js';
import { callEdges } from '../../../support/worker.js';

describe('#2735 — a multi-line closure binding is a call SOURCE (not merely fail-closed)', () => {
  it('Kotlin: a multi-line val lambda binding emits CALLS to target', async () => {
    const edges = await callEdges(
      'ml.kt',
      'fun target(x: Int): Int = x\nfun outer(): Int {\n' +
        '  val single = { x: Int -> target(x) }\n' +
        '  val multi =\n    { x: Int -> target(x) }\n  return 1\n}\n',
    );

    expect(
      edges.some((e) => e.includes('multi') && e.endsWith('-> Function:ml.kt:target#1~Int')),
    ).toBe(true);
    expect(
      edges.some((e) => e.startsWith('Function:ml.kt:outer#0 ->') && e.endsWith('target#1~Int')),
    ).toBe(false);
  });
});
