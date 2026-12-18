import { createWorkerFixtures } from '../helpers/resolution-worker.js';
/**
 * Regression tests for the findings of the multi-engine review of #2699 part B.
 *
 * Each test here pins a defect that SHIPPED in the first cut of that work and
 * was caught only by review — three of the four by an independent engine
 * disagreeing with the authoring one. They are grouped in one file because they
 * share a root theme: the two query channels (graph-node vs scope-resolution)
 * must agree about which binding shapes exist, and when they cannot agree the
 * bridge must fail closed rather than guess.
 */
import { describe, expect, it, vi } from 'vitest';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import { DIST_WORKER_URL, distWorkerExists } from '../helpers/worker-parse.js';

const { callEdges } = createWorkerFixtures(runPipelineFromRepo, DIST_WORKER_URL);

vi.setConfig({ testTimeout: 90_000 });

const describeIfWorkerBuilt = distWorkerExists() ? describe : describe.skip;
const describeIfPathSupportsColon =
  process.platform === 'win32' ? describe.skip : describeIfWorkerBuilt;

describeIfWorkerBuilt(
  '#2735 — a multi-line closure binding is a call SOURCE (not merely fail-closed)',
  () => {
    it('PHP: both single-line and multi-line bindings emit CALLS to target', async () => {
      // Graph-node queries anchor `@definition.function` on the OUTER assignment;
      // scope-resolution anchors `@declaration.function` on the INNER closure.
      // #2699 made a miss fail closed (no fabricated `outer -> target`). #2735
      // makes the join hit by putting the graph node's `startLine` on the
      // initializer, so the real `outer.$multi -> target` edge appears.
      const edges = await callEdges(
        'ml.php',
        '<?php\nfunction target($x) { return $x; }\nfunction outer() {\n' +
          '  $single = function ($x) { return target($x); };\n' +
          '  $multi =\n    function ($x) { return target($x); };\n  return 1;\n}\n',
      );

      expect(edges).toEqual([
        'Function:ml.php:outer.$multi@4:2 -> Function:ml.php:target',
        'Function:ml.php:outer.$single@3:2 -> Function:ml.php:target',
      ]);
    });

    it('Ruby: a multi-line lambda do-end binding emits CALLS to target', async () => {
      const edges = await callEdges(
        'ml.rb',
        'def target(x)\n  x\nend\ndef outer\n' +
          '  a = ->(x) { target(x) }\n' +
          '  b =\n    lambda do |y|\n      target(y)\n    end\nend\n',
      );

      expect(edges.some((e) => e.includes('.b@') && e.endsWith('-> Method:ml.rb:target#1'))).toBe(
        true,
      );
      expect(edges.some((e) => e.startsWith('Method:ml.rb:outer#0 ->'))).toBe(false);
    });
  },
);

describeIfWorkerBuilt(
  '#2699 review P1-1 — a closure that cannot be named never credits its parent',
  () => {
    it('a MULTI-LINE closure binding does not fabricate a call from the enclosing function', async () => {
      // Retained as the fail-closed half of #2735: even when the join works,
      // `outer` itself must not grow a CALLS edge to `target` — only the
      // binding nodes do.
      const edges = await callEdges(
        'ml.php',
        '<?php\nfunction target($x) { return $x; }\nfunction outer() {\n' +
          '  $single = function ($x) { return target($x); };\n' +
          '  $multi =\n    function ($x) { return target($x); };\n  return 1;\n}\n',
      );

      expect(edges.some((e) => e.startsWith('Function:ml.php:outer ->'))).toBe(false);
      expect(edges).toContain('Function:ml.php:outer.$multi@4:2 -> Function:ml.php:target');
    });
  },
);

describeIfPathSupportsColon('#2734 — def ids parse coordinates after the file path', () => {
  it('a path containing #<line>:<column>: still attributes closure calls', async () => {
    const edges = await callEdges(
      'src/bugs#12:34:test/a.php',
      '<?php\nfunction target($x) { return $x; }\nfunction outer() {\n' +
        '  $handler = function ($x) { return target($x); };\n  return 1;\n}\n',
    );

    expect(edges).toEqual([
      'Function:src/bugs#12:34:test/a.php:outer.$handler@3:2 -> Function:src/bugs#12:34:test/a.php:target',
    ]);
  });
});

describeIfWorkerBuilt(
  '#2699 review P1-4 — Ruby do...end and Proc.new closures are call SOURCES',
  () => {
    it('covers brace, do...end and Proc.new forms alike', async () => {
      // `do ... end` is the dominant MULTI-LINE Ruby style and produces
      // (do_block), while the first cut matched only (block). The scope channel
      // already covered both, so these closures got a Block scope owning nothing
      // and their calls fell through to the enclosing method. Fixing it needed
      // BOTH channels — the graph-node channel had no rule for the (call) forms
      // either, exactly as Rust did.
      const edges = await callEdges(
        'rb.rb',
        'def target(x)\n  x\nend\ndef outer\n' +
          '  a = ->(x) { target(x) }\n' +
          '  b = lambda do |y| target(y) end\n' +
          '  c = Proc.new { |z| target(z) }\n' +
          'end\n',
      );

      expect(edges).toEqual([
        'Function:rb.rb:outer.a@4:2 -> Method:rb.rb:target#1',
        'Function:rb.rb:outer.b@5:2 -> Method:rb.rb:target#1',
        'Function:rb.rb:outer.c@6:2 -> Method:rb.rb:target#1',
      ]);
    });

    it('a receiver-qualified `.lambda` / `.proc` is NOT a closure binding', async () => {
      // The `#eq?` predicate tests the method NAME only, so without `!receiver`
      // `MyMod.lambda { }` was captured as a closure binding. `items.map { }` was
      // already rejected; this is the narrower sibling case.
      const edges = await callEdges(
        'recv.rb',
        'def target(x)\n  x\nend\ndef outer\n' + '  d = MyMod.lambda { |q| target(q) }\n' + 'end\n',
      );

      expect(edges).toEqual(['Method:recv.rb:outer#0 -> Method:recv.rb:target#1']);
    });
  },
);
