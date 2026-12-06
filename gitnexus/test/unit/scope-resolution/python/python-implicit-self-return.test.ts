/**
 * An unannotated method that always returns its receiver (the fluent-builder
 * `return self`) records a receiver-relative result on the method itself.
 * Written return annotations keep their existing binding.
 */
import { describe, expect, it } from 'vitest';
import { pythonProvider } from '../../../../src/core/ingestion/languages/python.js';
import {
  applyPythonSubtypeDispatchSideChannel,
  collectPythonSubtypeDispatchSideChannel,
} from '../../../../src/core/ingestion/languages/python/subtype-dispatch.js';
import { definitionIdPosition } from '../../../../src/core/ingestion/scope-resolution/utils/definition-id.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';

const makeReturn = (source: string) => {
  const parsed = extractParsedFile(pythonProvider, source, 'm.py');
  expect(parsed).toBeDefined();
  const ref = parsed?.scopes
    .map((scope) => scope.typeBindings.get('make'))
    .find((binding) => binding !== undefined);
  const methods = collectPythonSubtypeDispatchSideChannel('m.py')?.receiverReturnMethods;
  const owner = parsed?.scopes.find(
    (scope) =>
      scope.kind === 'Class' &&
      scope.bindings.get('make')?.some(({ def }) => {
        const at = definitionIdPosition(def.nodeId, def.filePath);
        return at && methods?.some(([line, column]) => line === at.line && column === at.column);
      }),
  );
  if (owner) {
    expect(ref).toBeUndefined();
    return {
      rawName: owner.ownedDefs.find((def) => def.type === 'Class')?.qualifiedName,
      receiverRelative: true,
    };
  }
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
    ['a normalized receiver name', '    def make(self):\n        return ｓｅｌｆ\n'],
    [
      'comments around the return',
      '    def make(self):\n        # chainable\n        return self  # fluent\n',
    ],
    [
      'a with statement that only reads the receiver',
      '    def make(self):\n        with self.lock as held:\n            held.touch()\n        return self\n',
    ],
    [
      'a nested function that only reads the receiver',
      '    def make(self):\n        def helper():\n            return self.n\n        helper()\n        return self\n',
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
    [
      'a receiver rebound by a with alias',
      '    def make(self, cm):\n        with cm as self:\n            pass\n        return self\n',
    ],
    [
      'a receiver rebound by a tuple with alias',
      '    def make(self, cm):\n        with cm as (self, b):\n            pass\n        return self\n',
    ],
    [
      'a receiver rebound by an except alias',
      '    def make(self):\n        try:\n            pass\n        except ValueError as self:\n            pass\n        return self\n',
    ],
    ['a deleted receiver', '    def make(self):\n        del self\n        return self\n'],
    [
      'an unparenthesized deletion list',
      '    def make(self, b):\n        del self, b\n        return self\n',
    ],
    [
      'a normalized assignment target',
      '    def make(self, other):\n        ｓｅｌｆ = other\n        return self\n',
    ],
    [
      'a normalized deletion target',
      '    def make(self):\n        del ｓｅｌｆ\n        return self\n',
    ],
    [
      'a nested definition that rebinds the normalized receiver',
      '    def make(self):\n        def ｓｅｌｆ(): pass\n        return self\n',
    ],
    [
      'an assignment to the receiver class',
      '    def make(self, Other):\n        self.__class__ = Other\n        return self\n',
    ],
    [
      'a nested function default evaluated in the method',
      '    def make(self, other):\n        def inner(value=(self := other)): pass\n        return self\n',
    ],
    [
      'a lambda default evaluated in the method',
      '    def make(self, other):\n        inner = lambda value=(self := other): value\n        return self\n',
    ],
    [
      'a nested parameter annotation evaluated in the method',
      '    def make(self, other):\n        def inner(value: (self := other)): pass\n        return self\n',
    ],
    [
      'a nested class base evaluated in the method',
      '    def make(self, Other):\n        class Inner((self := Other)): pass\n        return self\n',
    ],
    [
      'a yield in a nested function default',
      '    def make(self):\n        def inner(value=(yield 1)): pass\n        return self\n',
    ],
    ['a property getter', '    @property\n    def make(self):\n        return self\n'],
    [
      'a deleted receiver in a tuple',
      '    def make(self, b):\n        del (self, b)\n        return self\n',
    ],
    [
      'a receiver rebound by an import alias',
      '    def make(self):\n        import os as self\n        return self\n',
    ],
    [
      'a receiver rebound by a match capture',
      '    def make(self, o):\n        match o:\n            case self:\n                pass\n        return self\n',
    ],
    [
      'a receiver rebound by a list pattern',
      '    def make(self, z):\n        [self, b] = z\n        return self\n',
    ],
    [
      'a receiver rebound by a starred target',
      '    def make(self, z):\n        *self, = z\n        return self\n',
    ],
    [
      'a nested function that declares the receiver nonlocal',
      '    def make(self, o):\n        def swap():\n            nonlocal self\n            self = o\n        swap()\n        return self\n',
    ],
    [
      'a nested function named like the receiver',
      '    def make(self):\n        def self():\n            return 1\n        return self\n',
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

  it('restores declaration and selector positions from a worker snapshot', () => {
    const path = 'cached.py';
    const parsed = extractParsedFile(
      pythonProvider,
      [
        'class Factory:',
        '    def make(self, value=0): return self',
        'Factory().make().make(42)',
      ].join('\n'),
      path,
    );
    if (!parsed) throw new Error('Expected the worker snapshot fixture to parse');
    const snapshot = structuredClone(collectPythonSubtypeDispatchSideChannel(path));
    if (!snapshot) throw new Error('Expected a subtype dispatch snapshot for the fixture');
    expect(snapshot.receiverReturnMethods).toEqual([[2, 4]]);
    expect(snapshot.memberPositionalCalls?.slice().sort((a, b) => a[1] - b[1])).toEqual([
      [3, 10, 0],
      [3, 17, 1],
    ]);
    // Older snapshots recorded only the start shared by an entire chain.
    applyPythonSubtypeDispatchSideChannel({
      ...parsed,
      captureSideChannel: {
        kind: snapshot.kind,
        simplePositionalCalls: snapshot.simplePositionalCalls,
        positionalCapacities: snapshot.positionalCapacities,
      },
    });
    expect(collectPythonSubtypeDispatchSideChannel(path)?.receiverReturnMethods).toBeUndefined();
    expect(collectPythonSubtypeDispatchSideChannel(path)?.memberPositionalCalls).toBeUndefined();
    applyPythonSubtypeDispatchSideChannel({ ...parsed, captureSideChannel: snapshot });
    expect(collectPythonSubtypeDispatchSideChannel(path)).toEqual(snapshot);
  });

  it('keeps a written annotation instead of inferring one', () => {
    expect(makeReturn(factory('    def make(self) -> int:\n        return self\n'))).toEqual({
      rawName: 'int',
      receiverRelative: undefined,
    });
  });
});
