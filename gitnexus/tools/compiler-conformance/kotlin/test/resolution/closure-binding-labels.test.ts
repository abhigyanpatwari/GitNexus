import { describe, expect, it } from '../../../support/fixtures.js';
import { labelsFor, callTargetsFor, callEdgeIdsFor } from '../../../support/worker.js';

describe('closure bindings emit a single Function node in every language', () => {
  it('Kotlin: val f = { x -> x }', async () => {
    expect(await labelsFor('src/Handler.kt', 'val handler = { x: Int -> x }\n', 'handler')).toEqual(
      ['Function'],
    );
  });

  it('Kotlin: leaves a genuine property alone', async () => {
    expect(await labelsFor('src/Consts.kt', 'val maxSize = 10\n', 'maxSize')).toEqual(['Property']);
  });
});

describe('calls to a closure binding resolve to its Function node', () => {
  it('Kotlin: handler(1) resolves', async () => {
    const targets = await callTargetsFor(
      'App.kt',
      'val handler = { x: Int -> x }\n\nfun caller(): Int {\n    return handler(1)\n}\n',
    );

    expect(targets).toEqual(['Function:App.kt:handler']);
  });

  it('Kotlin: a class-body closure property resolves to its Method node', async () => {
    // The class-body form is the common real-world shape and is the ONLY case
    // that exercises the `Method` arm of the callable-label check — narrowing
    // that check to `Function` would delete this silently.
    const targets = await callTargetsFor(
      'Box.kt',
      'class Box {\n    val handler = { x: Int -> x }\n    fun caller(): Int {\n        return handler(1)\n    }\n}\n',
    );

    expect(targets).toEqual(['Method:Box.kt:Box.handler']);
  });
});

describe('a closure binding as a call SOURCE (#2699 part B)', () => {
  it('Kotlin: a call inside the closure IS attributed to the binding (#2699 S2)', async () => {
    // FLIPPED by #2699 S2, which took BOTH halves:
    //   1. kotlin/query.ts gained the closure-binding declaration rule, with
    //      @declaration.function on the INNER lambda_literal so its range
    //      aligns with the (lambda_literal) @scope.block range;
    //   2. pickCallerCallableDef now accepts a Block-kind scope as a callable
    //      boundary when the scope IS the callable's body (def start position
    //      == scope start position).
    // Half 1 alone changes nothing here — the lambda stays @scope.block
    // deliberately (#1757 smart casts), so the kind gate would still reject it.
    const targets = await callEdgeIdsFor(
      'A.kt',
      'fun target(x: Int): Int = x\n\nval handler = { x: Int -> target(x) }\n',
    );

    expect(targets).toEqual(['rel:CALLS:Function:A.kt:handler->Function:A.kt:target#1~Int']);
  });

  it('Kotlin: a call at block level is not attributed to a nested named function (#2736)', async () => {
    // A Block-kind scope may own a nested function without being that
    // function's body. The start-position alignment check is what keeps the
    // block-level call attributed to `outer`, rather than swallowing it into
    // the uncalled `nested`.
    const targets = await callEdgeIdsFor(
      'Block.kt',
      'fun target(): Int = 1\n\nfun outer(): Int {\n' +
        '  if (true) {\n    fun nested(): Int = 0\n    return target()\n  }\n' +
        '  return 0\n}\n',
    );

    expect(targets).toEqual(['rel:CALLS:Function:Block.kt:outer#0->Function:Block.kt:target#0']);
  });
});

describe('a value binding is never aliased onto a same-named callable', () => {
  it('Kotlin: a genuine constant mints no CALLS', async () => {
    const targets = await callTargetsFor(
      'Consts.kt',
      'val maxSize = 10\n\nfun size(): Int {\n    return maxSize\n}\n',
    );

    expect(targets).toEqual([]);
  });

  it('Kotlin: a property initialised from a call is not itself callable', async () => {
    const targets = await callTargetsFor(
      'Made.kt',
      'fun make(): Int = 1\n\nval made = make()\n\nfun caller(): Int {\n    return made\n}\n',
    );

    expect(targets).toEqual(['Function:Made.kt:make#0']);
  });
});
