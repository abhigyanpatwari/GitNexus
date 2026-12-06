/**
 * Only `contextlib.suppress` makes a `with` body a branch that may stop
 * partway (#4483): a parameter's rebinding in it continues untyped after the
 * `with`. The callee must name it through an import of `contextlib`; another
 * `suppress` is an ordinary context manager.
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
  ])('`%s` + `with %s` may stop the body partway', (prelude, header) => {
    expect(untypedAfterWith(prelude, header)).toBe(true);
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
  ])('`%s` + `with %s` is an ordinary context manager', (prelude, header) => {
    expect(untypedAfterWith(prelude, header)).toBe(false);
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
