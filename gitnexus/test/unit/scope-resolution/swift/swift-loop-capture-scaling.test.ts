/**
 * Capture work for a long run of `for` loops in one Swift body stays linear
 * (#4483).
 *
 * Typing each loop variable looks up the collection's declaration from the
 * loop outward, which asks whether an earlier statement of the block declares
 * the name. Walking every earlier sibling for every loop made capture
 * extraction quadratic in the length of a block; the block's declarations are
 * now indexed once. The test counts native tree navigation, so it does not
 * depend on timing.
 */
import { describe, expect, it, vi } from 'vitest';
import type Parser from 'tree-sitter';
import { emitSwiftScopeCaptures } from '../../../../src/core/ingestion/languages/swift/captures.js';
import { getSwiftParser } from '../../../../src/core/ingestion/languages/swift/query.js';
import { isLanguageAvailable } from '../../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';

/** A function whose body holds `loops` loops over an array parameter, each after a local. */
function source(loops: number): string {
  let body = '';
  for (let i = 0; i < loops; i++) body += `  let v${i} = 0\n  for u${i} in xs { u${i}.save() }\n`;
  return `func f(_ xs: [User]) {\n${body}}\n`;
}

/** Sibling and child reads made while extracting the captures of `source(loops)`. */
function captureWork(loops: number): { readonly reads: number; readonly loopBindings: number } {
  const text = source(loops);
  const tree = getSwiftParser().parse(text);
  let prototype = Object.getPrototypeOf(tree.rootNode) as Parser.SyntaxNode;
  while (!Object.hasOwn(prototype, 'previousNamedSibling'))
    prototype = Object.getPrototypeOf(prototype);
  const spies = [
    vi.spyOn(prototype, 'previousNamedSibling', 'get'),
    vi.spyOn(prototype, 'previousSibling', 'get'),
    vi.spyOn(prototype, 'namedChildren', 'get'),
    vi.spyOn(prototype, 'children', 'get'),
    vi.spyOn(prototype, 'namedChild'),
    vi.spyOn(prototype, 'child'),
  ];
  try {
    const matches = emitSwiftScopeCaptures(text, 'loops.swift', tree);
    return {
      reads: spies.reduce((total, spy) => total + spy.mock.calls.length, 0),
      loopBindings: matches.filter(
        (match) =>
          match['@type-binding.name'] !== undefined &&
          match['@type-binding.extent']?.text.startsWith('for ') === true,
      ).length,
    };
  } finally {
    vi.restoreAllMocks();
  }
}

describe.skipIf(!isLanguageAvailable(SupportedLanguages.Swift))('Swift loop capture work', () => {
  it('stays linear in the number of loops in one block', () => {
    const small = captureWork(100);
    const large = captureWork(400);
    // Every loop variable is typed, so the work is not skipped.
    expect([small.loopBindings, large.loopBindings]).toEqual([100, 400]);
    // Four times the loops: linear work grows about fourfold, quadratic sixteenfold.
    expect(large.reads / small.reads).toBeLessThan(5);
  });
});
