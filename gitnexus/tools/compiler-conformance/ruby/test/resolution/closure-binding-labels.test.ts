import { describe, expect, it } from '../../../support/fixtures.js';
import { callTargetsFor, callEdgeIdsFor } from '../../../support/worker.js';

describe('closure bindings resolve in the remaining languages (#2693)', () => {
  // Ruby, Java, C# and PHP already emitted correct callable-flow seeds and
  // invokes; what they lacked was the #2687 piece — a CALLABLE graph node at
  // the binding, which is what `buildGraphTargetIndex` joins to by position.
  // Ruby and Java invoke through the callable-object protocol (`.call` /
  // `.apply`); C# and PHP call the binding directly.

  it('Ruby: handler.call(1) resolves', async () => {
    const targets = await callTargetsFor(
      'a.rb',
      'handler = ->(x) { x }\n\ndef caller\n  handler.call(1)\nend\n',
    );

    expect(targets).toEqual(['Function:a.rb:handler']);
  }, 90_000);
});

describe('a closure binding as a call SOURCE (#2699 part B)', () => {
  it('Ruby: a call inside a lambda binding IS attributed to the binding (#2699 S2)', async () => {
    // Ruby had no pinned case before #2699 S2, so this is new coverage rather
    // than an inverted assertion. do_block/block stay @scope.block (matching
    // Kotlin), so this exercises the same Block-scope alignment path.
    const targets = await callEdgeIdsFor(
      'a.rb',
      'def target(x)\n  x\nend\n\nhandler = ->(x) { target(x) }\n',
    );

    expect(targets).toEqual(['rel:CALLS:Function:a.rb:handler->Method:a.rb:target#1']);
  }, 90_000);
});
