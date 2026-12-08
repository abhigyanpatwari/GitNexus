import Parser from 'tree-sitter';
import { describe, expect, it, vi } from 'vitest';
import { emitPythonScopeCaptures } from '../../../../src/core/ingestion/languages/python/captures.js';

const prototype = (Parser as unknown as { SyntaxNode: { prototype: Parser.SyntaxNode } }).SyntaxNode
  .prototype;
const wildcard = 'from helpers import *\n';
const classes = 'class A: pass\nclass B: pass\n';

function underManager(uses: number): string {
  return `def f(p: A, manager):\n${'    with manager:\n        p = B()\n'.repeat(uses)}    return p\n`;
}

function wildcardReads(size: number): number {
  const offset = Object.getOwnPropertyDescriptor(prototype, 'startIndex')?.get;
  if (!offset) throw new Error('Missing tree-sitter startIndex getter');
  let reads = 0;
  const spy = vi.spyOn(prototype, 'startIndex', 'get').mockImplementation(function (
    this: Parser.SyntaxNode,
  ) {
    if (this.type === 'wildcard_import') reads++;
    return offset.call(this) as number;
  });
  try {
    emitPythonScopeCaptures(wildcard.repeat(size) + classes + underManager(size), 'many.py');
    return reads;
  } finally {
    spy.mockRestore();
  }
}

describe('wildcard visibility when proving an initial context-manager store', () => {
  it.each([
    [wildcard + classes, false],
    [classes + wildcard, true],
    [wildcard + classes + wildcard, true],
  ] as const)(
    'uses the last wildcard relative to the constructed class in %s',
    (prefix, untyped) => {
      const captures = emitPythonScopeCaptures(prefix + underManager(1), 'manager.py');
      expect(
        captures.some(
          (row) => row['@type-binding.untyped'] && row['@type-binding.name']?.text === 'p',
        ),
      ).toBe(untyped);
    },
  );
  it('reads wildcard offsets linearly as imports and manager stores both grow', () => {
    const small = wildcardReads(24);
    const large = wildcardReads(48);
    expect(small).toBeGreaterThan(0);
    expect(large / small).toBeLessThan(2.5);
  });
});
