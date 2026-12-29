import { describe, it, expect } from 'vitest';
import {
  isGrammarRuntimeSkipped,
  isLanguageAvailable,
  loadLanguage,
} from '../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../src/config/supported-languages.js';

describe('isLanguageAvailable', () => {
  it('returns true for installed languages', () => {
    expect(isLanguageAvailable(SupportedLanguages.TypeScript)).toBe(true);
    expect(isLanguageAvailable(SupportedLanguages.JavaScript)).toBe(true);
    expect(isLanguageAvailable(SupportedLanguages.Python)).toBe(true);
    expect(isLanguageAvailable(SupportedLanguages.Java)).toBe(true);
    expect(isLanguageAvailable(SupportedLanguages.Go)).toBe(true);
    expect(isLanguageAvailable(SupportedLanguages.Rust)).toBe(true);
    expect(isLanguageAvailable(SupportedLanguages.PHP)).toBe(true);
    expect(isLanguageAvailable(SupportedLanguages.Ruby)).toBe(true);
  });

  it('returns false for fabricated language values', () => {
    expect(isLanguageAvailable('erlang' as SupportedLanguages)).toBe(false);
    expect(isLanguageAvailable('haskell' as SupportedLanguages)).toBe(false);
  });

  it('returns true for Swift in the default install', () => {
    expect(isLanguageAvailable(SupportedLanguages.Swift)).toBe(true);
  });

  it('reports Lua availability according to the optional grammar state', async () => {
    const available = isLanguageAvailable(SupportedLanguages.Lua);
    if (isGrammarRuntimeSkipped(SupportedLanguages.Lua)) {
      expect(available).toBe(false);
    } else {
      // Without an explicit skip, availability is install-dependent. Check
      // that the boolean probe agrees with the actual optional load result.
      let loaded = false;
      try {
        await loadLanguage(SupportedLanguages.Lua);
        loaded = true;
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
      }
      expect(available).toBe(loaded);
    }
  });

  it('handles Kotlin based on optional dependency availability', () => {
    // Kotlin is now optional — result depends on whether tree-sitter-kotlin is installed
    const result = isLanguageAvailable(SupportedLanguages.Kotlin);
    expect(typeof result).toBe('boolean');
    // Either way, it should not throw
  });
});

describe('Kotlin optional dependency', () => {
  it('handles Kotlin loading gracefully', async () => {
    // Kotlin is optional — it either loads successfully or throws an error
    try {
      await loadLanguage(SupportedLanguages.Kotlin);
      // If it succeeds, tree-sitter-kotlin is installed
    } catch (e: any) {
      // If it fails, it should be because tree-sitter-kotlin is not installed
      expect(e.message).toContain('Unsupported language');
    }
  });
});
