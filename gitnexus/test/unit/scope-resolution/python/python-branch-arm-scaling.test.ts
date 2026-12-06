/**
 * Branch settling for a parameter's rebindings is computed once per branch
 * and name (#4483 review). Recomputed per rebinding, it rescanned every
 * binding of the name for each one: a two-arm branch with 96 writes per arm
 * took 253 ms to capture instead of 29 ms. Node offset reads count that work
 * without timing it.
 */
import Parser from 'tree-sitter';
import { describe, expect, it } from 'vitest';
import { emitPythonScopeCaptures } from '../../../../src/core/ingestion/languages/python/index.js';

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
