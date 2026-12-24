import { describe, expect, it } from '../../../support/fixtures.js';
import { callEdges as callEdgesFor } from '../../../support/worker.js';

describe('Kotlin receiver ownership', () => {
  it('leaves other languages untouched: a Kotlin lambda still sees the receiver', async () => {
    // A Kotlin lambda can use the enclosing receiver even when the lambda
    // itself is the caller recorded for this.m().
    expect(
      await callEdgesFor(
        'K.kt',
        ['class K {', '    fun m() {}', '    fun run() { val f = { this.m() }; f() }', '}'].join(
          '\n',
        ),
      ),
      // The lambda body is a block (#1757) and supplies the caller run.f (#2699).
    ).toContain('Method:K.kt:K.run.f@2:16 -> Method:K.kt:K.m#0');
  });
});
