import { describe, expect, it, vi } from 'vitest';
import type Parser from 'tree-sitter';
import { emitKotlinScopeCaptures } from '../../../../src/core/ingestion/languages/kotlin/captures.js';
import { getKotlinParser } from '../../../../src/core/ingestion/languages/kotlin/query.js';
import { isLanguageAvailable } from '../../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';

function measureLookups(count: number) {
  let source = 'fun inspect(values: List<Item>) {\n';
  for (let i = 0; i < count; i++) {
    source += `val local${i} = values\nfor (item${i} in local${i}) { item${i}.show() }\n`;
    source += `local${i}.forEach { entry${i} -> entry${i}.show() }\n`;
  }
  source += '}\n';
  const tree = getKotlinParser().parse(source);
  let prototype = Object.getPrototypeOf(tree.rootNode) as Parser.SyntaxNode;
  while (!Object.hasOwn(prototype, 'descendantsOfType'))
    prototype = Object.getPrototypeOf(prototype);
  const lookup = vi.spyOn(prototype, 'descendantsOfType');
  try {
    const captures = emitKotlinScopeCaptures(source, 'File.kt', tree);
    const names = new Set(
      captures
        .filter((m) => m['@type-binding.type']?.text === 'Item')
        .map((m) => m['@type-binding.name']?.text)
        .filter((name) => name && /^(item|entry)\d+$/.test(name)),
    );
    expect(names.size).toBe(count * 2);
    // Count returned nodes so a whole-function walk per binder is observable.
    return lookup.mock.results.reduce(
      (total, result) => total + (result.type === 'return' ? result.value.length : 0),
      0,
    );
  } finally {
    lookup.mockRestore();
  }
}

describe.skipIf(!isLanguageAvailable(SupportedLanguages.Kotlin))('Kotlin local lookup work', () => {
  it('visits declarations a bounded number of times across loops and lambdas', () => {
    const small = measureLookups(12);
    expect(small).toBeGreaterThan(0);
    expect(measureLookups(48)).toBeLessThan(small * 5);
  });
});
