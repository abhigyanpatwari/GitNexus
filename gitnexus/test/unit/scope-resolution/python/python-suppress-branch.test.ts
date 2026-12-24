/**
 * The import and shadowing rows exercise the contextlib.suppress contract.
 * Their suite contains a single store from a local class with default
 * construction. The store completes on entry even under an unfamiliar manager.
 * The interpreter fixture python-parameter-flow also covers managers that
 * suppress an exception before, during, or after a store and one that propagates it.
 */
import { describe, expect, it } from 'vitest';
import { emitPythonScopeCaptures } from '../../../../src/core/ingestion/languages/python/index.js';

/** Does the rebinding of `l` in the `with` body continue untyped after it? */
function untypedAfterWith(prelude: string, header: string): boolean {
  const source = `${prelude}
class A:
    def m(self): pass

def f(l: A, other):
    with ${header}:
        l = A()
    l.m()
`;
  return emitPythonScopeCaptures(source, 'suppress.py').some(
    (match) => match['@type-binding.untyped'] !== undefined,
  );
}

describe('Python `contextlib.suppress` branches (#4483)', () => {
  it.each([
    ['from contextlib import suppress', 'suppress(ValueError)'],
    ['from contextlib import suppress as quiet', 'quiet(ValueError)'],
    ['from contextlib import *', 'suppress(ValueError)'],
    ['import contextlib', 'contextlib.suppress(ValueError)'],
    ['import contextlib as cl', 'cl.suppress(ValueError) as s'],
    // A bare annotation at module level binds nothing.
    ['from contextlib import suppress\nsuppress: object', 'suppress(ValueError)'],
    ['import contextlib\ncontextlib: object', 'contextlib.suppress(ValueError)'],
    // An `except ... as` target is unbound when its handler ends.
    [
      'from contextlib import suppress\ntry:\n    pass\nexcept ValueError as suppress:\n    pass',
      'suppress(ValueError)',
    ],
    // A rebinding that may not run leaves the import possibly in effect: a
    // loop may run zero times, an arm may not be taken.
    ['from contextlib import suppress\nfor suppress in managers: pass', 'suppress(ValueError)'],
    ['import contextlib\nfor contextlib in modules: pass', 'contextlib.suppress(ValueError)'],
    ['from contextlib import suppress\nwhile cond:\n    suppress = make()', 'suppress(ValueError)'],
    ['from contextlib import suppress\nif cond:\n    suppress = make()', 'suppress(ValueError)'],
    [
      'from contextlib import suppress\ntry:\n    suppress = make()\nexcept E:\n    pass',
      'suppress(ValueError)',
    ],
    [
      'from contextlib import suppress\nmatch m:\n    case 1:\n        pass\n    case suppress:\n        pass',
      'suppress(ValueError)',
    ],
    ['from contextlib import suppress\ncond or (suppress := make())', 'suppress(ValueError)'],
  ])('`%s` makes the contextlib.suppress contract applicable to `with %s`', (prelude, header) => {
    expect(untypedAfterWith(prelude, header)).toBe(true);
  });

  /** Does the rebinding of `l` in a `with` continue untyped after it? */
  const untyped = (source: string): boolean =>
    emitPythonScopeCaptures(source, 'order.py').some(
      (match) => match['@type-binding.untyped'] !== undefined,
    );

  it.each([
    ['from contextlib import suppress', 'suppress(ValueError)'],
    ['import contextlib', 'contextlib.suppress(ValueError)'],
  ])('`%s` written after the function still names it for `with %s`', (postlude, header) => {
    expect(
      untyped(`class A:
    def m(self): pass

def f(l: A):
    with ${header}:
        l = A()
    l.m()

${postlude}
`),
    ).toBe(true);
  });

  /** A function `f` reading `suppress`, indented by `indent`. */
  const reader = (indent: string) =>
    `${indent}def f(l: A):\n${indent}    with suppress(ValueError):\n${indent}        l = A()\n${indent}    l.m()\n`;
  const classA = 'from contextlib import suppress\nclass A:\n    def m(self): pass\n';

  // A rebinding in one part of a statement, read from a later part of it.
  it.each([
    ['an earlier `if` arm', 'if c:\n    suppress = make()\nelse:\n', true],
    ['a `try` body, from a handler', 'try:\n    suppress = make()\nexcept E:\n', true],
    ['a `for` body, from its `else`', 'for suppress in ms:\n    pass\nelse:\n', true],
    ['a `for` target, from its body', 'for suppress in ms:\n', false],
    [
      'a `try` body, from its `else`',
      'try:\n    suppress = make()\nexcept E:\n    pass\nelse:\n',
      false,
    ],
  ])('reads a rebinding in %s', (_label, prelude, expected) => {
    expect(untyped(classA + prelude + reader('    '))).toBe(expected);
  });

  it('reads the last module binding: a later rebinding replaces the later import', () => {
    expect(
      untyped(`class A:
    def m(self): pass

def f(l: A):
    with suppress(ValueError):
        l = A()
    l.m()

from contextlib import suppress
suppress = make_manager()
`),
    ).toBe(false);
  });

  it.each([
    ['def suppress(*args): pass', 'suppress(ValueError)'],
    ['import contextlib', 'other.suppress()'],
    ['from contextlib import suppress', 'other.suppress()'],
    // A later binding of the name replaces the import.
    ['from contextlib import suppress\nsuppress = make_manager()', 'suppress(ValueError)'],
    ['from contextlib import suppress\ndef suppress(*args): pass', 'suppress(ValueError)'],
    ['from contextlib import suppress\nfrom other import suppress', 'suppress(ValueError)'],
    ['import contextlib\ncontextlib = make_module()', 'contextlib.suppress(ValueError)'],
    // So does every other binding form.
    [
      'from contextlib import suppress\nwith make_manager() as suppress: pass',
      'suppress(ValueError)',
    ],
    // A `with` target is an expression: its tuples and lists bind each name.
    [
      'from contextlib import suppress\nwith make_manager() as (first, suppress): pass',
      'suppress(ValueError)',
    ],
    [
      'from contextlib import suppress\nwith make_manager() as [first, *suppress]: pass',
      'suppress(ValueError)',
    ],
    [
      'import contextlib\nwith make_manager() as (first, (second, contextlib)): pass',
      'contextlib.suppress(ValueError)',
    ],
    ['from contextlib import suppress\ndel (first, suppress)', 'suppress(ValueError)'],
    ['from contextlib import suppress\n(suppress := make_manager())', 'suppress(ValueError)'],
    ['from contextlib import suppress\nsuppress += extra', 'suppress(ValueError)'],
    ['from contextlib import suppress\n[suppress] = managers', 'suppress(ValueError)'],
    ['from contextlib import suppress\ndel suppress', 'suppress(ValueError)'],
    // Parts that always run rebind it.
    ['from contextlib import suppress\nif (suppress := make()):\n    pass', 'suppress(ValueError)'],
    [
      'from contextlib import suppress\ntry:\n    pass\nfinally:\n    suppress = make()',
      'suppress(ValueError)',
    ],
    [
      'from contextlib import suppress\nfor x in (suppress := make()): pass',
      'suppress(ValueError)',
    ],
    [
      'from contextlib import suppress\nmatch managers:\n    case suppress:\n        pass',
      'suppress(ValueError)',
    ],
  ])(
    '`%s` leaves the single default-construction store definite in `with %s`',
    (prelude, header) => {
      expect(untypedAfterWith(prelude, header)).toBe(false);
    },
  );

  it.each([
    ['a comprehension target', '[suppress for suppress in managers]'],
    ['a lambda parameter', 'f = lambda suppress: suppress'],
    // Read, not bound: a tuple the `with` evaluates, and one `del` reads into.
    ['a `with` value tuple', 'with make_manager((first, suppress)) as other: pass'],
    ['a `del` subscript', 'del table[(first, suppress)]'],
  ])('keeps the import past %s, which binds only inside itself', (_label, statement) => {
    expect(untypedAfterWith(`from contextlib import suppress\n${statement}`, 'suppress(E)')).toBe(
      true,
    );
  });

  it('reads a parameter that rebinds the name', () => {
    const source = `from contextlib import suppress

class A:
    def m(self): pass

def f(l: A, suppress):
    with suppress(ValueError):
        l = A()
    l.m()
`;
    expect(
      emitPythonScopeCaptures(source, 'parameter.py').some(
        (match) => match['@type-binding.untyped'] !== undefined,
      ),
    ).toBe(false);
  });

  it('reads a bare annotation in the function, which makes the name local', () => {
    const source = `from contextlib import suppress

class A:
    def m(self): pass

def f(l: A):
    suppress: object
    with suppress(ValueError):
        l = A()
    l.m()
`;
    expect(
      emitPythonScopeCaptures(source, 'annotated.py').some(
        (match) => match['@type-binding.untyped'] !== undefined,
      ),
    ).toBe(false);
  });

  it('reads an import inside the function', () => {
    const source = `class A:
    def m(self): pass

def f(l: A):
    from contextlib import suppress
    with suppress(ValueError):
        l = A()
    l.m()
`;
    expect(
      emitPythonScopeCaptures(source, 'local.py').some(
        (match) => match['@type-binding.untyped'] !== undefined,
      ),
    ).toBe(true);
  });

  it.each([
    ['an import inside another function', 'def g():\n    from contextlib import suppress\n'],
    ['an import in a class body', 'class C:\n    from contextlib import suppress\n'],
  ])('does not read %s', (_label, prelude) => {
    const source = `${prelude}
from other import suppress

class A:
    def m(self): pass

def f(l: A):
    with suppress(ValueError):
        l = A()
    l.m()
`;
    expect(
      emitPythonScopeCaptures(source, 'scoped.py').some(
        (match) => match['@type-binding.untyped'] !== undefined,
      ),
    ).toBe(false);
  });

  // `global` / `nonlocal` make a binding in a function write the outer name.
  it.each([
    [
      'a `global` rebinding in an earlier function',
      'from contextlib import suppress\n\ndef rebind():\n    global suppress\n    suppress = make_manager()\n\nrebind()',
      false,
    ],
    [
      'a `global` import in an earlier function',
      'from contextlib import suppress\n\ndef rebind():\n    global suppress\n    from other import suppress\n\nrebind()',
      false,
    ],
    [
      'a `global` rebinding in a class body',
      'from contextlib import suppress\n\nclass C:\n    global suppress\n    suppress = make_manager()',
      false,
    ],
    [
      'a `global` import of `contextlib.suppress`',
      'def setup():\n    global suppress\n    from contextlib import suppress\n\nsetup()',
      true,
    ],
  ])('reads %s', (_label, prelude, untyped) => {
    expect(untypedAfterWith(prelude, 'suppress(ValueError)')).toBe(untyped);
  });

  it('keeps the import past a `global` rebinding later in the same function', () => {
    const source = `from contextlib import suppress

class A:
    def m(self): pass

def f(l: A):
    global suppress
    with suppress(ValueError):
        l = A()
    l.m()
    suppress = make_manager()
`;
    expect(
      emitPythonScopeCaptures(source, 'global.py').some(
        (match) => match['@type-binding.untyped'] !== undefined,
      ),
    ).toBe(true);
  });

  it.each([
    [
      'a nested function',
      'def inner():\n        nonlocal suppress\n        suppress = make()\n    inner()',
      false,
    ],
    [
      'a function nested past one that does not bind the name',
      'def mid():\n        def inner():\n            nonlocal suppress\n            suppress = make()\n        inner()\n    mid()',
      false,
    ],
    [
      'a function nested in one that binds the name itself',
      'def mid():\n        suppress = make()\n        def inner():\n            nonlocal suppress\n            suppress = make()\n        inner()\n    mid()',
      true,
    ],
  ])('reads a `nonlocal` rebinding in %s', (_label, nested, untyped) => {
    const source = `class A:
    def m(self): pass

def f(l: A):
    from contextlib import suppress
    ${nested}
    with suppress(ValueError):
        l = A()
    l.m()
`;
    expect(
      emitPythonScopeCaptures(source, 'nonlocal.py').some(
        (match) => match['@type-binding.untyped'] !== undefined,
      ),
    ).toBe(untyped);
  });

  // A `break` or `continue` that no raise interrupts still goes on to the
  // loop around the `with`, whatever the loop body ends with past it: the
  // name is untyped after the loop, and at its top after a `continue`.
  it.each(
    ['with suppress(ValueError)', 'if c'].flatMap((header) =>
      ['break', 'continue'].flatMap((jump) =>
        ['return', 'raise ValueError', 'break', 'pass'].map((tail) => [header, jump, tail]),
      ),
    ),
  )('`%s` ending in `%s`, then `%s`, reaches the loop', (header, jump, tail) => {
    const source = `from contextlib import suppress

class A:
    def m(self): pass

class B:
    def n(self): pass

def f(l: A, c):
    while c:
        l.m()
        ${header}:
            l = B()
            g()
            ${jump}
        ${tail}
    l.m()
`;
    const lines = source.split('\n');
    const loopHeader = '    while c:';
    const headerIndex = lines.indexOf(loopHeader);
    const tailLine = `        ${tail}`;
    const tailIndex = lines.lastIndexOf(tailLine);
    // A resumed takeover starts at the end of its captured node. The loop
    // keyword and the body's last statement end at distinct coordinates.
    const top = `${headerIndex + 1}:${loopHeader.indexOf('while') + 'while'.length}`;
    const join = `${tailIndex + 1}:${tailLine.length}`;
    const starts = emitPythonScopeCaptures(source, 'jump.py')
      .filter((match) => match['@type-binding.untyped'] !== undefined)
      .flatMap((match) => {
        const range = match['@type-binding.resume']?.range;
        return range ? [`${range.endLine}:${range.endCol}`] : [];
      });
    // After the loop body (the loop's join), and from its top after a
    // `continue` or, past a swallowed raise, a body that runs on to its end:
    // a `break` that runs leaves the loop, but one that a raise before it
    // (here from `g()`, after the rebinding) skips does not, and `suppress`
    // swallows that raise.
    expect(starts).toContain(join);
    expect(starts.includes(top)).toBe(
      jump === 'continue' || (tail === 'pass' && header.startsWith('with')),
    );
  });

  it('reads an import in an enclosing function', () => {
    const source = `class A:
    def m(self): pass

def outer():
    from contextlib import suppress

    def f(l: A):
        with suppress(ValueError):
            l = A()
        l.m()
`;
    expect(
      emitPythonScopeCaptures(source, 'enclosing.py').some(
        (match) => match['@type-binding.untyped'] !== undefined,
      ),
    ).toBe(true);
  });
});
