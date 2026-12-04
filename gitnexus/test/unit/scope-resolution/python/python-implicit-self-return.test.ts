/**
 * An unannotated method that always returns its receiver (the fluent-builder
 * `return self`) gets the same receiver-relative return binding as `-> Self`;
 * any shape that may return something else gets none.
 */
import { describe, expect, it } from 'vitest';
import { pythonProvider } from '../../../../src/core/ingestion/languages/python.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';

const makeReturn = (source: string) => {
  const parsed = extractParsedFile(pythonProvider, source, 'm.py');
  expect(parsed).toBeDefined();
  const ref = parsed?.scopes
    .map((scope) => scope.typeBindings.get('make'))
    .find((binding) => binding !== undefined);
  return { rawName: ref?.rawName, receiverRelative: ref?.receiverRelative };
};

const factory = (method: string) => `class Factory:\n${method}`;

describe('Python implicit `return self` return bindings', () => {
  it.each([
    ['a single return', '    def make(self):\n        return self\n'],
    ['work before the return', '    def make(self, n):\n        self.n = n\n        return self\n'],
    [
      'every branch returning the receiver',
      '    def make(self, x):\n        if x:\n            return self\n        return self\n',
    ],
    ['a renamed receiver', '    def make(this):\n        return this\n'],
    [
      'comments around the return',
      '    def make(self):\n        # chainable\n        return self  # fluent\n',
    ],
    [
      'a nested function returning something else',
      '    def make(self):\n        def helper():\n            return 1\n        return self\n',
    ],
  ])('binds the enclosing class for %s', (_label, method) => {
    expect(makeReturn(factory(method))).toEqual({
      rawName: 'Factory',
      receiverRelative: true,
    });
  });

  it.each([
    [
      'a path falling through to None',
      '    def make(self, x):\n        if x:\n            return self\n',
    ],
    ['another value returned', '    def make(self):\n        return self.inner\n'],
    [
      'a mixed return',
      '    def make(self, x):\n        if x:\n            return None\n        return self\n',
    ],
    ['a bare return', '    def make(self):\n        return\n'],
    ['a tuple return', '    def make(self):\n        return self, 1\n'],
    ['a generator', '    def make(self):\n        yield 1\n        return self\n'],
    ['an async method', '    async def make(self):\n        return self\n'],
    [
      'a rebound receiver',
      '    def make(self, other):\n        self = other\n        return self\n',
    ],
    [
      'a receiver rebound by a loop',
      '    def make(self, items):\n        for self in items:\n            pass\n        return self\n',
    ],
    [
      'a receiver rebound by a walrus',
      '    def make(self, o):\n        if (self := o):\n            pass\n        return self\n',
    ],
    [
      'only a nested function returning the receiver',
      '    def make(self):\n        def inner():\n            return self\n        return None\n',
    ],
    ['a classmethod', '    @classmethod\n    def make(cls):\n        return cls\n'],
    ['a staticmethod', '    @staticmethod\n    def make(x):\n        return x\n'],
  ])('binds nothing for %s', (_label, method) => {
    expect(makeReturn(factory(method))).toEqual({
      rawName: undefined,
      receiverRelative: undefined,
    });
  });

  it('binds nothing for a module-level function returning its first parameter', () => {
    expect(makeReturn('def make(self):\n    return self\n')).toEqual({
      rawName: undefined,
      receiverRelative: undefined,
    });
  });

  it('keeps a written annotation instead of inferring one', () => {
    expect(makeReturn(factory('    def make(self) -> int:\n        return self\n'))).toEqual({
      rawName: 'int',
      receiverRelative: undefined,
    });
  });
});
