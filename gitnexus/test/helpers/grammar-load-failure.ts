import type { SupportedLanguages } from 'gitnexus-shared';
import { onTestFinished, vi } from 'vitest';

/** Use the same registry instance as the parser, even after vi.resetModules(). */
export async function failGrammarLoad(language: SupportedLanguages, error: Error) {
  const { GRAMMAR_SOURCES } = await import('../../src/core/tree-sitter/grammar-sources.js');
  const load = vi.spyOn(GRAMMAR_SOURCES[language], 'load').mockImplementation(() => {
    throw error;
  });
  onTestFinished(() => load.mockRestore());
  return load;
}
