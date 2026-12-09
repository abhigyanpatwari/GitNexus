import { describe, expect, it } from 'vitest';
import { cppClassConfig } from '../../src/core/ingestion/class-extractors/configs/c-cpp.js';
import { rubyClassConfig } from '../../src/core/ingestion/class-extractors/configs/ruby.js';
import { createClassExtractor } from '../../src/core/ingestion/class-extractors/generic.js';
import { providers } from '../../src/core/ingestion/languages/index.js';
import { SupportedLanguages } from 'gitnexus-shared';

describe('qualifiedMemberIds opt-in (#2874)', () => {
  it('is on for C++ and Ruby and off for every other qualifiedNodeId language', () => {
    expect(createClassExtractor(cppClassConfig).qualifiedMemberIds).toBe(true);
    expect(createClassExtractor(rubyClassConfig).qualifiedMemberIds).toBe(true);
    // Every other language that keys types by qualified path keeps its member ids.
    const extractors = Object.entries(providers).flatMap(([language, provider]) =>
      provider.classExtractor ? [{ language, extractor: provider.classExtractor }] : [],
    );
    const optedIn = extractors
      .filter(({ extractor }) => extractor.qualifiedMemberIds)
      .map(({ language }) => language)
      .sort();
    expect(optedIn).toEqual([SupportedLanguages.CPlusPlus, SupportedLanguages.Ruby].sort());
    expect(
      extractors.filter(
        ({ extractor }) => extractor.qualifiedNodeId && !extractor.qualifiedMemberIds,
      ).length,
    ).toBeGreaterThan(0);
  });

  it('cannot be on without qualifiedNodeId', () => {
    const extractor = createClassExtractor({
      ...cppClassConfig,
      qualifiedNodeId: false,
      qualifiedMemberIds: true,
    });
    expect(extractor.qualifiedMemberIds).toBe(false);
  });
});
