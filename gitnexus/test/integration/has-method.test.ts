import { parseAndExtractMethods } from '../helpers/has-method.js';
import { describe, it, expect, beforeAll } from 'vitest';
import Parser from 'tree-sitter';
import { loadParser, loadLanguage } from '../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../src/config/supported-languages.js';

let parser: Parser;

beforeAll(async () => {
  parser = await loadParser();
});

describe('HAS_METHOD integration — Python: class methods vs standalone functions', () => {
  beforeAll(async () => {
    await loadLanguage(SupportedLanguages.Python);
  });

  it('methods link to class, standalone functions get null', () => {
    const code = `
def standalone_helper():
    return 42

class Calculator:
    def __init__(self):
        self.value = 0

    def add(self, x):
        self.value += x
        return self

    def result(self):
        return self.value

def another_standalone():
    pass
`;
    const results = parseAndExtractMethods(parser, code, SupportedLanguages.Python, 'src/calc.py');

    // Standalone functions should not be enclosed
    const standaloneHelper = results.find((r) => r.name === 'standalone_helper');
    expect(standaloneHelper).toBeDefined();
    expect(standaloneHelper!.enclosingClassId).toBeNull();

    const anotherStandalone = results.find((r) => r.name === 'another_standalone');
    expect(anotherStandalone).toBeDefined();
    expect(anotherStandalone!.enclosingClassId).toBeNull();

    // Class methods should be enclosed
    const init = results.find((r) => r.name === '__init__');
    expect(init).toBeDefined();
    expect(init!.enclosingClassId).toBe('Class:src/calc.py:Calculator');

    const add = results.find((r) => r.name === 'add');
    expect(add).toBeDefined();
    expect(add!.enclosingClassId).toBe('Class:src/calc.py:Calculator');

    const resultMethod = results.find((r) => r.name === 'result');
    expect(resultMethod).toBeDefined();
    expect(resultMethod!.enclosingClassId).toBe('Class:src/calc.py:Calculator');
  });
});

describe('HAS_METHOD integration — JavaScript: ES2022 #private methods', () => {
  beforeAll(async () => {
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
    expect(internal!.defType).toBe('definition.method');
    expect(internal!.enclosingClassId).toBe('Class:src/encapsulated.js:Encapsulated');
  });
});
