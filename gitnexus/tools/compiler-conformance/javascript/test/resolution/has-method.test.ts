import { parseAndExtractMethods } from '../../../../../test/helpers/has-method.js';
import { beforeAll, describe, expect, it } from '../../../support/fixtures.js';
import type Parser from 'tree-sitter';
import { loadParser, loadLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';

describe('HAS_METHOD integration — JavaScript: ES2022 #private methods', () => {
  let parser: Parser;
  beforeAll(async () => {
    parser = await loadParser();
    await loadLanguage(SupportedLanguages.JavaScript);
  });

  it('#private methods are captured and link to class', () => {
    const code = `
class Encapsulated {
  #internal() { return 42; }
  expose() { return this.#internal(); }
}
`;
    const results = parseAndExtractMethods(
      parser,
      code,
      SupportedLanguages.JavaScript,
      'src/encapsulated.js',
    );

    const internal = results.find((r) => r.name === '#internal');
    expect(internal).toBeDefined();
    expect(internal?.defType).toBe('definition.method');
    expect(internal?.enclosingClassId).toBe('Class:src/encapsulated.js:Encapsulated');
  });
});
