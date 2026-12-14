import { describe, expect, it } from '../../../support/fixtures.js';
import { callEdges as callEdgesFor } from '../../../support/worker.js';

describe('Kotlin receiver ownership', () => {
  it('leaves other languages untouched: a Kotlin lambda still sees the receiver', async () => {
    // `ownsReceivers` is unset for every language but JS/TS, so a Kotlin lambda
    // — which DOES capture the enclosing `this` — must keep resolving. This is
    // the guard against the boundary leaking into shared code.
    expect(
      await callEdgesFor(
        'K.kt',
        ['class K {', '    fun m() {}', '    fun run() { val f = { this.m() }; f() }', '}'].join(
          '\n',
        ),
      ),
      // Attributed to `f` since #2699 S2. Kotlin still scopes `lambda_literal`
      // as a BLOCK (#1757 — that has NOT changed), but a Block-kind scope is now
      // accepted as a caller anchor when the scope IS the callable's body, so
      // the lambda is its own anchor. The property this test exists for is
      // unchanged and is what the assertion still checks: `this` inside a Kotlin
      // lambda resolves to the enclosing receiver, so the `this.m()` edge exists.
      // Only its SOURCE moved, from `run` to `run.f`.
    ).toContain('Method:K.kt:K.run.f@2:16 -> Method:K.kt:K.m#0');
  });
});
