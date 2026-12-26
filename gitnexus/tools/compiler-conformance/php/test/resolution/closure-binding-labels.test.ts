import { describe, it, expect } from '../../../support/fixtures.js';
import { callTargetsFor, callEdgeIdsFor } from '../../../support/worker.js';
describe('closure bindings resolve in the remaining languages (#2693)', () => {
  it('PHP: $handler(1) resolves', async () => {
    const targets = await callTargetsFor(
      'a.php',
      '<?php\n$handler = fn($x) => $x;\n' +
        'function caller() {\n  global $handler;\n  return $handler(1);\n}\n',
    );

    expect(targets).toEqual(['Function:a.php:$handler']);
  });

  it('PHP: an anonymous function binding resolves too', async () => {
    const targets = await callTargetsFor(
      'b.php',
      '<?php\n$handler = function ($x) { return $x; };\n' +
        'function caller() {\n  global $handler;\n  return $handler(1);\n}\n',
    );

    expect(targets).toEqual(['Function:b.php:$handler']);
  });

  it('PHP: a local closure sharing a name with a function resolves to the CLOSURE', async () => {
    // PHP keeps variables and functions in SEPARATE namespaces, so `$save` and
    // `save()` cannot collide in the language. Dropping the `$` made both mint
    // Function:<file>:save, so the closure was swallowed by the function's node
    // and the call got NO edge at all. Keeping the sigil restores PHP's own
    // separation; the positional join normalises it when matching.
    //
    // #2699 then added the enclosing-callable qualifier, so the id is
    // `run.$save`. The two fixes are independent and both still needed: the
    // sigil separates the VARIABLE namespace from the function one, the
    // qualifier separates this function's local from any other scope's.
    const targets = await callTargetsFor(
      'c.php',
      '<?php\nfunction save($x) { return $x; }\n' +
        'function run() {\n  $save = fn($x) => $x * 2;\n  return $save(1);\n}\n',
    );

    expect(targets).toEqual(['Function:c.php:run.$save@3:2']);
  });

  it('PHP: calling the real function still resolves to the function', async () => {
    const targets = await callTargetsFor(
      'f.php',
      '<?php\nfunction save($x) { return $x; }\nfunction run() { return save(1); }\n',
    );

    expect(targets).toEqual(['Function:f.php:save']);
  });
});
describe('a closure binding as a call SOURCE (#2699 part B)', () => {
  it('PHP: a call inside the closure IS attributed to the binding (#2699 S1)', async () => {
    // FLIPPED by #2699 S1. php/query.ts now carries the closure-binding
    // declaration rule with javascript/query.ts's anchor discipline
    // (@declaration.function on the INNER anonymous_function, so its range
    // aligns with the (anonymous_function) @scope.function above). The closure
    // scope therefore owns the callable def and pickCallerCallableDef stops
    // falling through to the enclosing scope — the closure is now a call
    // SOURCE, not only a TARGET.
    const targets = await callEdgeIdsFor(
      'a.php',
      '<?php\nfunction target($x) { return $x; }\n' +
        '$handler = function ($x) { return target($x); };\n',
    );

    expect(targets).toEqual(['rel:CALLS:Function:a.php:$handler->Function:a.php:target']);
  });
});
