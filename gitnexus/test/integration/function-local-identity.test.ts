import { createWorkerFixtures } from '../helpers/resolution-worker.js';
/**
 * #2699 — a function-local callable gets its own graph node instead of
 * collapsing onto a same-named file-level one.
 *
 * Graph node ids are file-scoped, so before this a top-level `save()` and a
 * local `const save = …` inside `run()` both keyed `Function:<file>:save`. That
 * is a WRONG answer, not merely a missing one: `run`'s call to its own local
 * was attributed to the top-level function, so `impact` on `save` reported a
 * caller that never calls it.
 *
 * A local's identity is its enclosing-callable chain plus its own position —
 * `run.save@2:2`. The chain is for humans reading `impact` output; the position
 * is what makes it correct. ECMAScript creates an environment record per
 * function AND per block, so a name alone cannot separate sibling blocks, and
 * an anonymous function has no name to contribute at all. Position settles both
 * (SCIP reaches the same place with its document-scoped `local <id>`).
 * Top-level functions and class methods are NOT locals and keep their existing
 * ids — that is the bound on how far this churn reaches.
 *
 * THE SILENT FAILURE THIS GUARDS. Node ids are built twice and independently:
 * once by the definition phase and once by the caller-attribution phase
 * (`findEnclosingFunctionId`). If those two disagree by a single character the
 * caller attaches to a node that does not exist and the edge simply vanishes —
 * nothing throws, and a test that only checked "the node exists" would still
 * pass. Every assertion here is therefore on the EDGE, whose source and target
 * are produced by the two different phases: it can only pass if both agree.
 */
import { describe, expect, it, vi } from 'vitest';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import { DIST_WORKER_URL, distWorkerExists } from '../helpers/worker-parse.js';

const { analyzeLocalIdentity: analyze } = createWorkerFixtures(
  runPipelineFromRepo,
  DIST_WORKER_URL,
);

vi.setConfig({ testTimeout: 90_000 });

const describeIfWorkerBuilt = distWorkerExists() ? describe : describe.skip;

describeIfWorkerBuilt('a function-local callable does not collide with a file-level one', () => {
  it('Python: the same collision, via a lambda binding', async () => {
    const { calls } = await analyze(
      'c.py',
      [
        'def save(x):',
        '    return x',
        '',
        'def run():',
        '    save = lambda x: x * 2',
        '    return save(1)',
      ].join('\n'),
    );

    expect(calls).toEqual(['Function:c.py:run -> Function:c.py:run.save@4:4']);
  });

  it('PHP: the enclosing-callable qualifier composes with the `$` sigil', async () => {
    // Two independent separations, both needed. The sigil (#2693) keeps PHP's
    // variable namespace apart from its function namespace; the qualifier
    // (#2699) keeps this function's local apart from any other scope's.
    const { calls } = await analyze(
      'b.php',
      [
        '<?php',
        'function save($x) { return $x; }',
        'function run() {',
        '  $save = fn($x) => $x * 2;',
        '  return $save(1);',
        '}',
      ].join('\n'),
    );

    expect(calls).toEqual(['Function:b.php:run -> Function:b.php:run.$save@3:2']);
  });

  it.each(['js'])(
    'keeps a lexical for initializer distinct from its body and module in .%s',
    async (extension) => {
      const filename = `loop.${extension}`;
      const { calls, nodes } = await analyze(
        filename,
        [
          'function outerLeaf() { return 0; }',
          'function loopLeaf() { return 1; }',
          'function bodyLeaf() { return 2; }',
          'function save() { return outerLeaf(); }',
          'for (let save = () => loopLeaf(); save(); ) {',
          '  function inLoop() { return save(); }',
          '  {',
          '    const save = function () { return bodyLeaf(); };',
          '    function inBlock() { return save(); }',
          '  }',
          '  break;',
          '}',
          'for (var hoisted = () => 3; false; ) {}',
          'export function after() { return save() + hoisted(); }',
        ].join('\n'),
      );

      const fn = `Function:${filename}:`;
      const outer = `${fn}save`;
      const loop = `${fn}save@4:16`;
      const block = `${fn}save@7:17`;
      expect(nodes).toEqual([outer, loop, block]);
      expect(calls).toEqual([
        `File:${filename} -> ${loop}`,
        `${fn}after -> ${fn}hoisted`,
        `${fn}after -> ${outer}`,
        `${fn}inBlock -> ${block}`,
        `${fn}inLoop -> ${loop}`,
        `${outer} -> ${fn}outerLeaf`,
        `${loop} -> ${fn}loopLeaf`,
        `${block} -> ${fn}bodyLeaf`,
      ]);
    },
  );

  it('`var` still hoists past blocks to the function, per the spec', async () => {
    // The other half of block scoping: a `var` declared in a block belongs to
    // the FUNCTION environment record. If block scopes had captured `var` too,
    // this would silently become two bindings.
    const { calls } = await analyze(
      'v.js',
      [
        'function outer(a) {',
        '  if (a) { var pick = (x) => x * 2; }',
        '  return pick(1);',
        '}',
        'module.exports = { outer };',
      ].join('\n'),
    );

    expect(calls).toEqual(['Function:v.js:outer -> Function:v.js:outer.pick@1:11']);
  });
});
