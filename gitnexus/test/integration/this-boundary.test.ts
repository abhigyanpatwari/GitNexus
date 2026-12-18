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
});
