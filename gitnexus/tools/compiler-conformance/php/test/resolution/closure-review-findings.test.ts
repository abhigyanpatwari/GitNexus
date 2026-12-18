import { describe, it, expect } from '../../../support/fixtures.js';
import { callEdges } from '../../../support/worker.js';
describe('#2735 — a multi-line closure binding is a call SOURCE (not merely fail-closed)', () => {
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
});

describe('#2699 review P1-1 — a closure that cannot be named never credits its parent', () => {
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
});

if (process.platform !== 'win32')
  describe('#2734 — def ids parse coordinates after the file path', () => {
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
