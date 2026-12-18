import { describe, expect, it } from '../../../support/fixtures.js';
import { labelsFor, callTargetsFor, callEdgeIdsFor } from '../../../support/worker.js';

describe('closure bindings emit a single Function node in every language', () => {
  it('Dart: var f = (int x) => x', async () => {
    expect(await labelsFor('src/handler.dart', 'var handler = (int x) => x;\n', 'handler')).toEqual(
      ['Function'],
    );
  });
});

describe('calls to a closure binding resolve to its Function node', () => {
  it('Dart: a top-level closure binding resolves', async () => {
    // The top-level form parses as `initialized_identifier`; the function-local
    // form as `initialized_variable_definition`. Only the latter was in Dart's
    // `bindingNodeTypes`, so the top-level binding emitted no flow captures.
    const targets = await callTargetsFor(
      'app.dart',
      'var handler = (int x) => x;\n\nint caller() {\n  return handler(1);\n}\n',
    );

    expect(targets).toEqual(['Function:app.dart:handler']);
  });

  it('Dart: a function-local closure binding resolves', async () => {
    const targets = await callTargetsFor(
      'local.dart',
      'int caller() {\n  var handler = (int x) => x;\n  return handler(1);\n}\n',
    );

    // Qualified by #2699: Dart's enclosing callable is a SIBLING of the body
    // (function_signature + function_body), so the ancestor walk that builds
    // this prefix found nothing and every Dart local stayed bare. Two
    // same-named closures in one file therefore collapsed onto ONE node. Now
    // carries the same enclosing-callable + position identity as every other
    // language.
    expect(targets).toEqual(['Function:local.dart:caller.handler@1:2']);
  });

  it('Dart: a top-level `final` closure binding resolves', async () => {
    // `final` is the idiomatic top-level binding keyword and parses as a
    // static_final_declaration_list, not an initialized_identifier_list, so it
    // reaches neither the #2687 label rule nor the #2693 flow captures unless
    // both are taught about it.
    const targets = await callTargetsFor(
      'final.dart',
      'final handler = (int x) => x;\n\nint caller() {\n  return handler(1);\n}\n',
    );

    expect(targets).toEqual(['Function:final.dart:handler']);
  });

  it('Dart: every declarator of a multi-name local closure resolves', async () => {
    // Dart wraps only the FIRST declarator in initialized_variable_definition;
    // `g` is a nested initialized_identifier, so a rule keyed on the `name:`
    // field alone silently drops it.
    const targets = await callTargetsFor(
      'multi.dart',
      'int caller() {\n  var f = (int x) => x, g = (int y) => y;\n  return f(1) + g(2);\n}\n',
    );

    // Both declarators are function-local, so both carry the enclosing-callable
    // + position identity (#2699). The distinct columns are the point: `g` is a
    // nested initialized_identifier on the SAME line as `f`.
    expect(targets).toEqual([
      'Function:multi.dart:caller.f@1:2',
      'Function:multi.dart:caller.g@1:24',
    ]);
  });
});

describe('a closure binding as a call SOURCE (#2699 part B)', () => {
  it('Dart: two same-named closures in one file stay DISTINCT nodes (#2699 S4)', async () => {
    // The defect this pins is worse than a missing edge. Before #2699 S4 gave
    // Dart locals an enclosing-callable prefix, both closures keyed to the bare
    // `Function:collide.dart:handler`, so ONE node appeared to call BOTH
    // `target` and `other` — a CALLS edge that exists nowhere in the source.
    //
    // Dart is the only grammar here that splits a callable into a signature and
    // a SIBLING body, so its enclosing callable was unreachable by ancestor
    // walk and every Dart local stayed unqualified. Distinct positions in the
    // two ids are the whole property.
    const targets = await callEdgeIdsFor(
      'collide.dart',
      'int target(int x) => x;\nint other(int x) => x;\n' +
        'int outer() {\n  var handler = (int x) => target(x);\n  return handler(1);\n}\n' +
        'int second() {\n  var handler = (int x) => other(x);\n  return handler(2);\n}\n',
    );

    // The trailing `:5:9:5:16` / `:9:9:9:16` on the first and third edges is the CALL
    // SITE, not part of the node id: invoking a closure binding is an indirect
    // call emitted by the callable-value-flow pass, which keys its edge by the
    // invocation span. The direct `handler -> target` calls carry no such
    // suffix. Do not "normalize" these away — they are different edge kinds.
    expect(targets).toEqual([
      'rel:CALLS:Function:collide.dart:outer->Function:collide.dart:outer.handler@3:2:5:9:5:16',
      'rel:CALLS:Function:collide.dart:outer.handler@3:2->Function:collide.dart:target',
      'rel:CALLS:Function:collide.dart:second->Function:collide.dart:second.handler@7:2:9:9:9:16',
      'rel:CALLS:Function:collide.dart:second.handler@7:2->Function:collide.dart:other',
    ]);
  });
});

describe('a value binding is never aliased onto a same-named callable', () => {
  it('Dart: a local closure does not call a same-named class method', async () => {
    // Before the positional join this emitted the WRONG edge and lost the
    // right one: the only target was `Svc.save`, while the closure's own node
    // got nothing.
    const targets = await callTargetsFor(
      'svc.dart',
      'class Svc {\n  int save(int x) => x;\n}\n\n' +
        'int run() {\n  var save = (int x) => x * 2;\n  return save(1);\n}\n',
    );

    // The target is the LOCAL closure, never `Svc.save`. Since #2699 the local
    // also carries its enclosing callable and position, so the two are now
    // distinct by id and not merely by which node the edge happened to reach —
    // `run.save@5:2` cannot collide with the method however the lookup is keyed.
    expect(targets).toEqual(['Function:svc.dart:run.save@5:2']);
  });
});
