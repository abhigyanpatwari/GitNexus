import { describe, expect, it } from 'vitest';
import { emitPythonScopeCaptures } from '../../../../src/core/ingestion/languages/python/captures.js';
import { pythonProvider } from '../../../../src/core/ingestion/languages/python.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { lookupLexicalName } from 'gitnexus-shared';

const HEADER = `import typing
import zoo
from typing import Any
from zoo import Cat, Dog

def make() -> Dog: ...
Made = make()

`;

/** The class that \`x\` has at each \`x.speak()\`, in source order. */
function classesOfX(body: string): (string | undefined)[] {
  const source = HEADER + body;
  const parsed = extractParsedFile(pythonProvider, source, 'main.py');
  if (!parsed) throw new Error('the sample did not parse');
  const scopes = new Map(parsed.scopes.map((scope) => [scope.id, scope]));
  return parsed.referenceSites
    .filter((site) => site.kind === 'call' && site.name === 'speak')
    .map((site) => {
      const position = { startLine: site.atRange.startLine, startCol: site.atRange.startCol };
      const found = lookupLexicalName(
        site.inScope,
        'x',
        { scopes: { getScope: (id) => scopes.get(id) } },
        { position, purpose: 'value' },
      );
      return found.typeBinding?.rawName;
    });
}

describe('Python isinstance narrowing', () => {
  it.each([
    ['an if body', 'def f(x):\n    if isinstance(x, Cat):\n        x.speak()\n'],
    ['object', 'def f(x: object):\n    if isinstance(x, Cat):\n        x.speak()\n'],
    ['Any', 'def f(x: Any):\n    if isinstance(x, Cat):\n        x.speak()\n'],
    ['typing.Any', 'def f(x: typing.Any = 1):\n    if isinstance(x, Cat):\n        x.speak()\n'],
    ['a default', 'def f(x=None):\n    if isinstance(x, Cat):\n        x.speak()\n'],
    ['and', 'def f(x, y):\n    if y and (isinstance(x, Cat)):\n        x.speak()\n'],
    ['a later operand of and', 'def f(x):\n    return isinstance(x, Cat) and x.speak()\n'],
    ['a later operand of or', 'def f(x):\n    return not isinstance(x, Cat) or x.speak()\n'],
    ['a group in or', 'def f(x, y):\n    return y or (isinstance(x, Cat) and x.speak())\n'],
    ['a ternary', 'def f(x):\n    return x.speak() if isinstance(x, Cat) else None\n'],
    ['a negated ternary', 'def f(x):\n    return 0 if not isinstance(x, Cat) else x.speak()\n'],
    ['assert', 'def f(x):\n    assert isinstance(x, Cat)\n    x.speak()\n'],
    ['while', 'def f(x):\n    while isinstance(x, Cat):\n        x.speak()\n'],
    [
      'an early return',
      'def f(x):\n    if not isinstance(x, Cat):\n        return  # no\n    # yes\n    x.speak()\n',
    ],
    [
      'an early raise with or',
      'def f(x, y):\n    if not isinstance(x, Cat) or not y:\n        raise ValueError\n    x.speak()\n',
    ],
    [
      'an early continue',
      'def f(x, ys):\n    for y in ys:\n        if not isinstance(x, Cat):\n            continue\n        x.speak()\n',
    ],
    [
      'the else of a negated check',
      'def f(x):\n    if not isinstance(x, Cat):\n        pass\n    else:\n        x.speak()\n',
    ],
    [
      'a later elif of a negated check',
      'def f(x, y):\n    if not isinstance(x, Cat):\n        pass\n    elif y:\n        x.speak()\n',
    ],
    [
      'the inner of two checks',
      'def f(x):\n    if isinstance(x, Dog):\n        if isinstance(x, Cat):\n            x.speak()\n',
    ],
    [
      'a method',
      'class C:\n    def f(self, x):\n        if isinstance(x, Cat):\n            x.speak()\n',
    ],
    [
      'the first parameter of a static method',
      'class C:\n    @staticmethod\n    def f(x):\n        if isinstance(x, Cat):\n            x.speak()\n',
    ],
  ])('types the parameter in %s', (_label, code) => {
    expect(classesOfX(code)).toEqual(['Cat']);
  });

  it('types each arm by its own check', () => {
    expect(
      classesOfX(
        'def f(x):\n    if isinstance(x, Cat):\n        x.speak()\n    elif isinstance(x, zoo.Dog):\n        x.speak()\n    else:\n        x.speak()\n    x.speak()\n',
      ),
    ).toEqual(['Cat', 'zoo.Dog', undefined, undefined]);
  });

  it.each([
    ['before the check', 'def f(x):\n    x.speak()\n    if isinstance(x, Cat):\n        pass\n'],
    ['or', 'def f(x, y):\n    if y or isinstance(x, Cat):\n        x.speak()\n'],
    ['a negated check', 'def f(x):\n    if not isinstance(x, Cat):\n        x.speak()\n'],
    [
      'no early exit',
      'def f(x):\n    if not isinstance(x, Cat):\n        print(x)\n    x.speak()\n',
    ],
    [
      'an early exit of elif',
      'def f(x, y):\n    if y:\n        pass\n    elif not isinstance(x, Cat):\n        return\n    x.speak()\n',
    ],
    [
      'a failed assert',
      'def f(x):\n    try:\n        assert isinstance(x, Cat)\n    except AssertionError:\n        x.speak()\n',
    ],
    ['several classes', 'def f(x):\n    if isinstance(x, (Cat, Dog)):\n        x.speak()\n'],
    ['another parameter', 'def f(x, y):\n    if isinstance(y, Cat):\n        x.speak()\n'],
    [
      'a parameter that is bound again',
      'def f(x, ys):\n    for y in ys:\n        if isinstance(x, Cat):\n            x.speak()\n        x = y\n',
    ],
    [
      'a parameter that a nested function changes',
      'def f(x):\n    def g():\n        nonlocal x\n        x = 1\n    if isinstance(x, Cat):\n        g()\n        x.speak()\n',
    ],
    [
      'a comprehension variable',
      'def f(x, ys):\n    return [x.speak() for x in ys if isinstance(x, Cat)]\n',
    ],
    ['a variable as the class', 'def f(x):\n    if isinstance(x, Made):\n        x.speak()\n'],
    [
      'a parameter as the class',
      'def f(x, y: Dog):\n    if isinstance(x, y):\n        x.speak()\n',
    ],
    [
      'a nested function that spells the parameter in another Unicode form',
      'def f(x):\n    def g():\n        nonlocal \uff58\n        \uff58 = 1\n    if isinstance(x, Cat):\n        g()\n        x.speak()\n',
    ],
    [
      'a class that another function replaces',
      'def g():\n    global Cat\n    Cat = Dog\ndef f(x):\n    if isinstance(x, Cat):\n        x.speak()\n',
    ],
    [
      'an isinstance that another function replaces',
      'def g():\n    global isinstance\n    isinstance = print\ndef f(x):\n    if isinstance(x, Cat):\n        x.speak()\n',
    ],
    [
      'an isinstance that a wildcard import can replace',
      'from helpers import *\ndef f(x):\n    if isinstance(x, Cat):\n        x.speak()\n',
    ],
    [
      'another isinstance',
      'def f(x, isinstance):\n    if isinstance(x, Cat):\n        x.speak()\n',
    ],
  ])('leaves the parameter untyped for %s', (_label, code) => {
    expect(classesOfX(code)).toEqual([undefined]);
  });

  it('keeps the declared class of an annotated parameter', () => {
    expect(classesOfX('def f(x: Dog):\n    if isinstance(x, Cat):\n        x.speak()\n')).toEqual([
      'Dog',
    ]);
  });

  it('keeps the class of the first parameter of a method', () => {
    const check = 'if isinstance(x, Cat):\n            x.speak()\n';
    expect(classesOfX(`class A:\n    def __new__(x):\n        ${check}`)).toEqual(['A']);
    expect(classesOfX(`class A:\n    def f(x):\n        ${check}`)).toEqual(['A']);
  });

  it('handles a very long condition', () => {
    const checks = Array.from({ length: 1000 }, () => 'isinstance(x, Cat)').join(' and ');
    const captures = emitPythonScopeCaptures(`def f(x):\n    return ${checks}\n`, 'main.py');
    expect(captures.filter((match) => match['@type-binding.extent'])).toHaveLength(999);
  }, 10_000);
});
