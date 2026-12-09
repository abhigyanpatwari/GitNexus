import { describe, expect, it } from 'vitest';
import Parser from 'tree-sitter';
import Python from 'tree-sitter-python';
import {
  pythonCallBinds,
  pythonCallShapeOf,
  pythonSignatureOf,
} from '../../src/core/ingestion/languages/python/call-binding.js';

const parser = new Parser();
parser.setLanguage(Python);

const CALLS = [
  '',
  'self=1',
  '1',
  '1, 2',
  '1, 2, 3',
  'a=1',
  'b=2',
  'mode=1',
  'flag=1',
  '1, a=2',
  '1, b=2',
  'a=1, b=2',
  'b=2, a=1',
  'x=1',
  '1, flag=2',
  '1, 2, 3, flag=1, z=2',
  'a=1, flag=2',
  'a=1, mode=2',
  '1, 2, c=3, d=4',
  'c=3, d=4',
  'key=1',
  '1, key=2',
  'c=1, d=2, e=3, x=4',
  '1, 2, d=4',
  'k=1',
  '1, k=2',
];

// The calls that run without a TypeError in python3.13 for `def m(self, <signature>)`
// called on an instance (ground truth by running the call, not by `inspect`).
// Every other call in CALLS raises TypeError.
const BINDS: Record<string, readonly string[]> = {
  '': [''],
  a: ['1', 'a=1'],
  'a, b=1': ['1', '1, 2', 'a=1', '1, b=2', 'a=1, b=2', 'b=2, a=1'],
  'a, /, b=1': ['1', '1, 2', '1, b=2'],
  'a, /': ['1'],
  '*args': ['', '1', '1, 2', '1, 2, 3'],
  '**kw': [
    '',
    'a=1',
    'b=2',
    'mode=1',
    'flag=1',
    'a=1, b=2',
    'b=2, a=1',
    'x=1',
    'a=1, flag=2',
    'a=1, mode=2',
    'c=3, d=4',
    'key=1',
    'c=1, d=2, e=3, x=4',
    'k=1',
  ],
  '/, **kw': [
    '',
    'self=1',
    'a=1',
    'b=2',
    'mode=1',
    'flag=1',
    'a=1, b=2',
    'b=2, a=1',
    'x=1',
    'a=1, flag=2',
    'a=1, mode=2',
    'c=3, d=4',
    'key=1',
    'c=1, d=2, e=3, x=4',
    'k=1',
  ],
  'a, /, **kw': ['1', '1, a=2', '1, b=2', '1, flag=2', '1, key=2', '1, k=2'],
  '*, mode': ['mode=1'],
  '*, mode=0': ['', 'mode=1'],
  'a, *args, flag, **kw': ['1, flag=2', '1, 2, 3, flag=1, z=2', 'a=1, flag=2'],
  'a, b, /, c, *, d, e=1': ['1, 2, c=3, d=4'],
  '*args, key': ['key=1', '1, key=2'],
  'a=1, /, b=2': ['', '1', '1, 2', 'b=2', '1, b=2'],
  'a: int, b: str = "x"': ['1', '1, 2', 'a=1', '1, b=2', 'a=1, b=2', 'b=2, a=1'],
  '*args: int, **kw: str': [
    '',
    '1',
    '1, 2',
    '1, 2, 3',
    'a=1',
    'b=2',
    'mode=1',
    'flag=1',
    '1, a=2',
    '1, b=2',
    'a=1, b=2',
    'b=2, a=1',
    'x=1',
    '1, flag=2',
    '1, 2, 3, flag=1, z=2',
    'a=1, flag=2',
    'a=1, mode=2',
    '1, 2, c=3, d=4',
    'c=3, d=4',
    'key=1',
    '1, key=2',
    'c=1, d=2, e=3, x=4',
    '1, 2, d=4',
    'k=1',
    '1, k=2',
  ],
  '*, k: int': ['k=1'],
  'a: int = 1, /, *, k: int = 2': ['', '1', 'k=1', '1, k=2'],
};

function binds(definition: string, args: string): boolean | undefined {
  const root = parser.parse(
    `class C:\n    ${definition}: pass\ndef caller(x): return x.m(${args})\n`,
  ).rootNode;
  const [method] = root.descendantsOfType('function_definition');
  const [callNode] = root.descendantsOfType('call');
  const signature = method && pythonSignatureOf(method);
  const call = callNode && pythonCallShapeOf(callNode);
  if (!signature || !call) return undefined;
  return pythonCallBinds(signature, call);
}

describe('pythonCallBinds', () => {
  const rows = Object.entries(BINDS).flatMap(([parameters, accepted]) =>
    CALLS.map((args) => [parameters, args, accepted.includes(args)] as const),
  );

  it.each(rows)('def m(self, %s) called as m(%s) binds: %s', (parameters, args, expected) => {
    expect(binds(`def m(${parameters ? 'self, ' + parameters : 'self'})`, args)).toBe(expected);
  });

  // python3.13 passes the receiver by keyword: `m(self=1)` is a second value for it,
  // even with `**kw`, unless the receiver is positional-only or the method is static.
  it.each([
    ['def m(self, **kw)', 'self=1', false],
    ['def m(self, /, **kw)', 'self=1', true],
    ['def m(self, a, **kw)', '1, self=2', false],
    ['@classmethod\n    def m(cls, **kw)', 'cls=1', false],
    ['@classmethod\n    def m(cls, /, **kw)', 'cls=1', true],
    ['@staticmethod\n    def m(self, **kw)', 'self=2', true],
  ])('%s called as m(%s) binds: %s', (definition, args, expected) => {
    expect(binds(definition, args)).toBe(expected);
  });

  it('does not decide a call that unpacks its arguments', () => {
    expect(binds('def m(self, a)', '*items')).toBeUndefined();
    expect(binds('def m(self, a)', '**options')).toBeUndefined();
  });

  it('proves nothing for a plain method with no receiver slot', () => {
    const root = parser.parse('class C:\n    def m(*args): pass\n').rootNode;
    const [method] = root.descendantsOfType('function_definition');
    expect(method && pythonSignatureOf(method)).toBeUndefined();
  });
});
