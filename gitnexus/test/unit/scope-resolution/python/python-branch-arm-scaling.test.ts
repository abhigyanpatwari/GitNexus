/**
 * Branch settling for a parameter's rebindings is computed once per branch
 * and name (#4483 review). Recomputed per rebinding, it rescanned every
 * binding of the name for each one: a two-arm branch with 96 writes per arm
 * took 253 ms to capture instead of 29 ms. Node offset reads count that work
 * without timing it.
 */
import Parser from 'tree-sitter';
import { describe, expect, it, vi } from 'vitest';
import { emitPythonScopeCaptures } from '../../../../src/core/ingestion/languages/python/index.js';
import { getPythonParser } from '../../../../src/core/ingestion/languages/python/query.js';
import { pythonValueBindingsInScope } from '../../../../src/core/ingestion/languages/python/builtin-descriptors.js';

// The runtime exports the class; the typings declare SyntaxNode only as an interface.
const nodePrototype = (Parser as unknown as { SyntaxNode: { prototype: object } }).SyntaxNode
  .prototype;

/** `startIndex` and `endIndex` reads while `run` executes. */
function countOffsetReads(run: () => void): number {
  const properties = ['startIndex', 'endIndex'] as const;
  const descriptors = properties.map(
    (property) => Object.getOwnPropertyDescriptor(nodePrototype, property)!,
  );
  let reads = 0;
  properties.forEach((property, i) =>
    Object.defineProperty(nodePrototype, property, {
      ...descriptors[i],
      get() {
        reads++;
        return descriptors[i]!.get!.call(this);
      },
    }),
  );
  try {
    run();
  } finally {
    properties.forEach((property, i) =>
      Object.defineProperty(nodePrototype, property, descriptors[i]!),
    );
  }
  return reads;
}

/** Both arms of an `if`/`else` rebind the parameter `writes` times. */
function twoArmWrites(writes: number): string {
  const arm = '        p = A()\n        p.m()\n'.repeat(writes);
  return `class A:\n    def m(self): pass\n\ndef f(p: A, c: bool):\n    if c:\n${arm}    else:\n${arm}    p.m()\n`;
}

describe('Python branch settling scales with the rebindings (#4483)', () => {
  it('reads node offsets linearly in the writes per arm', () => {
    const at48 = countOffsetReads(() => emitPythonScopeCaptures(twoArmWrites(48), 'a.py'));
    const at96 = countOffsetReads(() => emitPythonScopeCaptures(twoArmWrites(96), 'b.py'));
    // Linear doubles; the per-rebinding rescans grew 3.8x per doubling.
    expect(at96 / at48).toBeLessThan(2.5);
  });
});

/** Counts the actual identifier results and arm statements returned by tree-sitter. */
function countArmNodes(source: string): { identifiers: number; statements: number } {
  const prototype = nodePrototype as Parser.SyntaxNode;
  const descendants = prototype.descendantsOfType;
  const children = Object.getOwnPropertyDescriptor(nodePrototype, 'namedChildren')!.get!;
  let identifiers = 0;
  let statements = 0;
  const identifierSpy = vi.spyOn(prototype, 'descendantsOfType').mockImplementation(function (
    this: Parser.SyntaxNode,
    ...args
  ) {
    const nodes = descendants.apply(this, args);
    if (args[0] === 'identifier') identifiers += nodes.length;
    return nodes;
  });
  const childSpy = vi.spyOn(prototype, 'namedChildren', 'get').mockImplementation(function (
    this: Parser.SyntaxNode,
  ) {
    const nodes: Parser.SyntaxNode[] = children.call(this);
    if (this.type === 'block') statements += nodes.length;
    return nodes;
  });
  try {
    emitPythonScopeCaptures(source, 'distinct.py');
  } finally {
    identifierSpy.mockRestore();
    childSpy.mockRestore();
  }
  return { identifiers, statements };
}

function distinctParameters(count: number): string {
  const names = Array.from({ length: count }, (_, i) => `p${i}`);
  const parameters = names.map((name) => `${name}: A`).join(', ');
  const arm = names.map((name) => `        ${name} = A()\n`).join('');
  return `class A: pass\ndef f(${parameters}, flag: bool):\n    if flag:\n${arm}    else:\n${arm}`;
}

function independentWiths(count: number): string {
  const functions = Array.from(
    { length: count },
    (_, i) => `def f${i}(p: A):\n    with suppress(ValueError):\n        q = A()\n`,
  );
  return `from contextlib import suppress\nclass A: pass\n${functions.join('')}`;
}

describe('Python branch capture traversal', () => {
  it('keeps binding sites in separate module, class, function and lambda namespaces', () => {
    const root = getPythonParser().parse(`p = 0
class C:
    p = 1
    def outer(self, p):
        p = 2
        read = lambda p: p
        def inner(p):
            p = 3
        p: object
        return p
`).rootNode;
    const [klass] = root.descendantsOfType('class_definition');
    const [outer, inner] = root.descendantsOfType('function_definition');
    const [lambda] = root.descendantsOfType('lambda');
    const lines = (scope: Parser.SyntaxNode) =>
      pythonValueBindingsInScope(scope, 'p').map((node) => node.startPosition.row + 1);
    expect(lines(root)).toEqual([1]);
    expect(lines(klass!)).toEqual([3]);
    expect(lines(outer!)).toEqual([4, 5]);
    expect(lines(lambda!)).toEqual([6]);
    expect(lines(inner!)).toEqual([7, 8]);
  });

  it('enumerates identifiers and arm statements linearly across distinct parameters', () => {
    const small = countArmNodes(distinctParameters(24));
    const large = countArmNodes(distinctParameters(48));
    expect(large.identifiers).toBeLessThan(2.5 * small.identifiers);
    expect(large.statements).toBeLessThan(2.5 * small.statements);
  });

  it('reads offsets linearly for independent functions using contextlib.suppress', () => {
    const count = (n: number) =>
      countOffsetReads(() => emitPythonScopeCaptures(independentWiths(n), 'with.py'));
    expect(count(96)).toBeLessThan(2.5 * count(48));
  });
});
