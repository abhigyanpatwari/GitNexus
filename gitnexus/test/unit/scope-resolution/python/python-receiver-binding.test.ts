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

it.each([
  ['__getattribute__', 'self, key', false],
  ['__ｇetattribute__', 'self, key', false],
  ['__new__', 'cls', false],
  ['__ｎew__', 'cls', false],
  ['ordinary', 'self', true],
] as const)('checks the owner of run when it declares %s', (method, parameters, plain) => {
  const source = `class C:
    def ${method}(${parameters}): pass
    def run(self, marker): pass
`;
  emitPythonScopeCaptures(source, 'receivers.py');
  const declarations = Object.values(invocationFacts('receivers.py')?.declarations ?? {});
  const run = declarations.find((signature) => signature.parameters.includes('marker'));
  expect(run?.receiver).toBe('instance');
  expect(run?.plainInstanceOwner === true).toBe(plain);
  if (!plain) expect(declarations.some((signature) => signature.plainInstanceOwner)).toBe(false);
});

it.each([
  ['', 'instance'],
  ['        ｓelf = object()\n', undefined],
])('records receiver evidence for super() after %j', (assignment, expected) => {
  const source = `class Base:
    def method(self): pass
class Child(Base):
    def f(self):
${assignment}        return super().method()
`;
  emitPythonScopeCaptures(source, 'receivers.py');
  const calls = Object.values(invocationFacts('receivers.py')?.calls ?? {}).filter(
    (call) => call.constructedOwner === 'super',
  );
  expect(calls.map((call) => call.superOwner)).toEqual([expected]);
});

it.each([
  ['super(Child, cls).method()\n        cls = object()', 'class'],
  ['ｓｕｐｅｒ(Child, ｃｌｓ).method()', 'class'],
  ['cls = object()\n        super(Child, cls).method()', undefined],
  [
    'for value in values:\n            super(Child, cls).method()\n            cls = value',
    undefined,
  ],
])('records the class receiver visible at the super call in %s', (body, expected) => {
  const source = `class Child:
    @classmethod
    def run(cls, values):
        ${body}
`;
  emitPythonScopeCaptures(source, 'receivers.py');
  const calls = Object.values(invocationFacts('receivers.py')?.calls ?? {}).filter(
    (call) => call.constructedOwner === 'super',
  );
  expect(calls.map((call) => call.superOwner)).toEqual([expected]);
});
