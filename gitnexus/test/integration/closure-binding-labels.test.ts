import { createWorkerFixtures } from '../helpers/resolution-worker.js';
/**
 * #2687 follow-up — a closure bound to a name emits ONE `Function` node in
 * every language, not `Variable` in some and `Property` in others.
 *
 * `const f = () => {}` already produced a `Function` in TS/JS (that is what the
 * #2687 twin fix preserved), but the same construct produced a `Variable` in
 * Go/Python/Dart/C++ and a `Property` in Kotlin/Swift. The graph schema states
 * "Function: Functions and arrow functions", and every syntactic tagger the
 * convention was checked against (tree-sitter tags, universal-ctags) labels the
 * binding a function — so the callable label is the consistent one.
 *
 * Each language's value capture still matches the same declaration node, so
 * these rely on the #2687 pre-scan collapsing the pair; a regression there
 * would surface here as a twin rather than a wrong label.
 *
 * The label alone does not make `f()` resolve. Go, Python and C++ carry a
 * `@declaration.function` capture anchored on the inner closure literal, so
 * free-call resolution finds the def directly. Kotlin, Swift and Dart cannot
 * take that route — they lack a `@scope.function` whose range matches the
 * closure literal (Kotlin deliberately scopes `lambda_literal` as a BLOCK,
 * #1757) and an unaligned declaration anchor mis-attributes callers.
 *
 * #2693 resolves those three through `callable-value-flow` instead: the graph
 * node this file asserts IS the evidence that admits the binding as a callable
 * target, so a regression in the labels above now also breaks call resolution.
 */
import { describe, expect, it, vi } from 'vitest';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import {
  DIST_WORKER_URL,
  distWorkerExists,
  parseFilesWithWorkers,
} from '../helpers/worker-parse.js';
// Every test here spins its own worker pool (see the note above), and the file
// now covers a dozen languages across four describes. Under that contention a
// single case can exceed the 30s default even though it takes ~7s alone, so the
// budget is raised file-wide rather than per-test.
const { labelsFor, callTargetsFor, callEdgeIdsFor } = createWorkerFixtures(
  runPipelineFromRepo,
  DIST_WORKER_URL,
);

vi.setConfig({ testTimeout: 90_000 });

describe('closure bindings emit a single Function node in every language', () => {
  it('Python: f = lambda x: x', async () => {
    expect(await labelsFor('src/handler.py', 'handler = lambda x: x\n', 'handler')).toEqual([
      'Function',
    ]);
  });

  // The suppression must key on an actual closure value, never on the
  // declaration keyword — otherwise ordinary constants would vanish. One `it`
  // per language: each spins its own worker pool and four in a single test
  // exceeds the default timeout.

  it('Python: leaves a genuine assignment alone', async () => {
    expect(await labelsFor('src/consts.py', 'MAX_SIZE = 10\n', 'MAX_SIZE')).toEqual(['Variable']);
  });

  it('Python: an annotated attribute stays a Property, not a Variable', async () => {
    // Regression guard. Python matches BOTH `@definition.property` (annotated)
    // and `@definition.variable` (bare assignment) on the same statement at the
    // same byte offset. Ranking `Property` level with the value labels made the
    // winner depend on match order, which silently turned every typed attribute
    // — including dataclass fields — into a file-level `Variable`.
    expect(await labelsFor('src/model.py', 'class C:\n    name: str = "x"\n', 'name')).toEqual([
      'Property',
    ]);
  });

  it('Python: an annotated attribute keeps its owning HAS_PROPERTY edge', async () => {
    // The label regression above also detached the attribute from its class:
    // the node became `Variable:<file>:name` reached by `File -DEFINES->`
    // instead of `Property:<file>:C.name` reached by `Class -HAS_PROPERTY->`.
    const { graph } = await parseFilesWithWorkers([
      { path: 'src/owned.py', content: 'class C:\n    name: str = "x"\n' },
    ]);

    expect(
      graph.relationships
        .filter((rel) => rel.type === 'HAS_PROPERTY')
        .map((rel) => `${rel.sourceId} -> ${rel.targetId}`),
    ).toEqual(['Class:src/owned.py:C -> Property:src/owned.py:C.name']);
  });
});

const describeIfWorkerBuilt = distWorkerExists() ? describe : describe.skip;

describeIfWorkerBuilt('calls to a closure binding resolve to its Function node', () => {
  // Two independent routes reach the same outcome.
  //
  // Go, Python and C++ take the DECLARATION route: a `@declaration.function`
  // anchored on the inner closure literal, so the def is owned by the closure's
  // own scope and free-call resolution finds it directly.
  //
  // Kotlin, Swift and Dart cannot — an unaligned declaration anchor
  // mis-attributes callers, and Kotlin scopes `lambda_literal` as a BLOCK on
  // purpose (#1757, smart casts). They take the CALLABLE-VALUE-FLOW route
  // instead (#2693): their capture layer already emits a `seed` naming the
  // binding as its own callable, and `buildGraphTargetIndex` admits the
  // binding because the graph node #2687 created for it is a `Function`.

  it('Python: handler(1) resolves', async () => {
    const targets = await callTargetsFor(
      'app.py',
      'handler = lambda x: x\n\ndef caller():\n    return handler(1)\n',
    );

    expect(targets).toContain('Function:app.py:handler');
  });
});

describeIfWorkerBuilt('the declaration route does not double-emit (#2693)', () => {
  // Go, Python and C++ already resolved these calls through their
  // `@declaration.function` capture. Widening `buildGraphTargetIndex` gives the
  // same call a SECOND possible route, so each must still produce exactly one
  // edge — `tryEmitEdge` dedups by key, and a collapsed and a site-anchored key
  // are different keys, so a genuine regression here shows up as two ids.

  it('Python: one CALLS edge for one call site', async () => {
    expect(
      await callEdgeIdsFor(
        'app.py',
        'handler = lambda x: x\n\ndef caller():\n    return handler(1)\n',
      ),
    ).toHaveLength(1);
  });
});

describeIfWorkerBuilt('closure bindings resolve in the remaining languages (#2693)', () => {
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
  });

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

  it('JavaScript: a class-field arrow is a callable member', async () => {
    const targets = await callTargetsFor(
      'C.js',
      'export class C {\n  handler = (x) => x;\n  caller() { return this.handler(1); }\n}\n',
    );

    expect(targets).toEqual(['Method:C.js:C.handler']);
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

  it('JavaScript: a `var` closure binding is a Function, like const/let', async () => {
    // `var` is a different grammar node than const/let, so it kept a Variable
    // label — and the CALLS edge that resolved through the declaration route
    // pointed at a NON-callable node.
    const targets = await callTargetsFor(
      'c.js',
      'var handler = (x) => x;\n\nexport function caller() { return handler(1); }\n',
    );

    expect(targets).toEqual(['Function:c.js:handler']);
  });

  it('JavaScript: an exported `var` generator expression resolves too', async () => {
    // Covers the two axes the rules multiply over — declaration keyword and
    // export wrapper — in the language where `var` is idiomatic.
    const targets = await callTargetsFor(
      'gen.js',
      'export var g = function* (x) {\n  yield x;\n};\n\nexport function caller() {\n  return g(1);\n}\n',
    );

    expect(targets).toEqual(['Function:gen.js:g']);
  });
});

describeIfWorkerBuilt('a closure binding as a call SOURCE (#2699 part B)', () => {
  // Known limit, pinned deliberately so it is visible rather than surprising.
  //
  // A call made INSIDE a closure binding is attributed to the ENCLOSING scope,
  // not to the binding's own node — so `impact(handler, direction:"downstream")`
  // reports nothing even though the closure calls `target`.
  //
  // Cause: `pickCallerCallableDef` (graph-bridge/ids.ts) finds the caller by
  // walking CHILD scopes whose range contains the call site, gated on
  // `child.kind === 'Function'`, and then requires that child to OWN a
  // callable def. The languages here fail at different points, which is worth
  // stating precisely because an earlier version of this comment claimed one
  // shared cause and that error propagated into a follow-up plan:
  //
  //   - Kotlin (`lambda_literal` @scope.block, deliberately — #1757 smart
  //     casts) and Ruby (`do_block`/`block` @scope.block) fail the KIND gate.
  //   - PHP does NOT: `anonymous_function`/`arrow_function` are already
  //     @scope.function (php/query.ts:61-62). It fails only the second half —
  //     the `$handler` def is owned by the enclosing scope, so the closure's
  //     own scope owns no callable def.
  //   - Dart has no scope over a closure literal at all, so there is no child
  //     scope for the walk to consider.
  //
  // So a fix needs per-language work, not one switch: a callable-boundary
  // signal independent of scope `kind` (Kotlin/Ruby — DONE, S2), an
  // association from a closure scope to its binding's def (PHP — DONE, S1;
  // Rust — DONE, S3), and a scope that did not exist at all (Dart — DONE, S4).
  // See #2699.
  //
  // All five languages now attribute closure calls to the binding. The review
  // of that work found the FIRST cut incomplete in four ways — multi-line
  // bindings, Dart top-level/`final` shapes, Ruby `do ... end`/`Proc.new`, and
  // TS constructor parameter properties — each now pinned in
  // `closure-review-findings.test.ts`.
  //
  // Probe-measured root cause (#2699): EVERY still-failing language has an
  // EMPTY ownedDefs on the closure's own scope, because the closure-binding
  // declaration rule (binding name + @declaration.function on the INNER
  // closure node) existed only in javascript/query.ts. Kotlin and Ruby need
  // BOTH that rule AND a relaxed kind gate — their lambda_literal / do_block
  // is @scope.block deliberately (#1757), so the rule alone leaves them
  // rejected. Dart has no closure scope at all: dart/query.ts declares no
  // @scope.function, and dart/captures.ts synthesizes one only from a
  // declaration WITH a body node, which an expression-bodied closure lacks.
  //
  // TS/JS free bindings are the exception: their arrow has a `@scope.function`
  // with a matching range, so the closure IS the anchor there. These tests exist
  // to catch that asymmetry changing in EITHER direction.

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

  it('Ruby: a call inside a lambda binding IS attributed to the binding (#2699 S2)', async () => {
    // Ruby had no pinned case before #2699 S2, so this is new coverage rather
    // than an inverted assertion. do_block/block stay @scope.block (matching
    // Kotlin), so this exercises the same Block-scope alignment path.
    const targets = await callEdgeIdsFor(
      'a.rb',
      'def target(x)\n  x\nend\n\nhandler = ->(x) { target(x) }\n',
    );

    expect(targets).toEqual(['rel:CALLS:Function:a.rb:handler->Method:a.rb:target#1']);
  });

  it('JavaScript: a free arrow binding IS the caller anchor', async () => {
    // The counter-case: an aligned @scope.function makes the closure the anchor.
    const targets = await callEdgeIdsFor(
      'c.js',
      'export function target(x) { return x; }\nvar handler = (x) => target(x);\n',
    );

    expect(targets).toEqual(['rel:CALLS:Function:c.js:handler->Function:c.js:target']);
  });
});
