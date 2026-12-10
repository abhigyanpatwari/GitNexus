import { describe, expect, it } from 'vitest';
import { emitPythonScopeCaptures } from '../../../../src/core/ingestion/languages/python/captures.js';
import { invocationFacts } from '../../../../src/core/ingestion/languages/python/invocation.js';

function receivers(source: string): string[] {
  emitPythonScopeCaptures(source, 'receivers.py');
  const declarations = invocationFacts('receivers.py')?.declarations ?? {};
  return Object.values(declarations).map((declaration) => declaration.receiver);
}

// CPython normalizes identifiers with NFKC, so these spellings define the same special methods:
// `__ｎew__` is a static method, `__ｉnit_subclass__` and `__ｃlass_getitem__` are class methods.
describe('Python special methods under NFKC-equivalent spellings', () => {
  it.each([
    ['__new__', 'cls', 'none'],
    ['__ｎew__', 'cls', 'none'],
    ['__init_subclass__', 'cls', 'class'],
    ['__ｉnit_subclass__', 'cls', 'class'],
    ['__class_getitem__', 'cls, key', 'class'],
    ['__ｃlass_getitem__', 'cls, key', 'class'],
    ['ｃlass_getitem', 'self, key', 'instance'],
    ['plain', 'self', 'instance'],
  ])('classifies %s(%s) as %s', (name, parameters, receiver) => {
    expect(receivers(`class C:\n    def ${name}(${parameters}):\n        pass\n`)).toEqual([
      receiver,
    ]);
  });
});
