import { createWorkerFixtures } from '../helpers/resolution-worker.js';
import { describe, expect, it, vi } from 'vitest';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import { DIST_WORKER_URL, distWorkerExists } from '../helpers/worker-parse.js';

const { callEdges: callEdgesFor } = createWorkerFixtures(runPipelineFromRepo, DIST_WORKER_URL);

vi.setConfig({ testTimeout: 90_000 });

const describeIfWorkerBuilt = distWorkerExists() ? describe : describe.skip;

describeIfWorkerBuilt('an arrow inherits `this`; every other function form binds it', () => {
  it('JavaScript: the same boundary, via the JavaScript grammar', async () => {
    // JS and TS have separate query files; a marker added to one only would
    // pass the TypeScript case above and silently leave JavaScript broken.
    expect(
      await callEdgesFor(
        'h.js',
        [
          'class H {',
          '  m() {}',
          '  viaArrow() { const good = () => { this.m(); }; return good; }',
          '  viaFn() { const bad = function () { this.m(); }; return bad; }',
          '  direct() { this.m(); }',
          '}',
          'module.exports = { H };',
        ].join('\n'),
      ),
    ).toEqual([
      'Function:h.js:H.viaArrow.good@2:15 -> Method:h.js:H.m#0',
      'Method:h.js:H.direct#0 -> Method:h.js:H.m#0',
    ]);
  });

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
