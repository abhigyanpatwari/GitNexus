import { describe, it, expect } from '../../../support/fixtures.js';
import { analyzeLocalIdentity as analyze } from '../../../support/worker.js';
describe('a function-local callable does not collide with a file-level one', () => {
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
});
