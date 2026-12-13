import { parseAndExtractMethods } from '../../../../../test/helpers/has-method.js';
import { describe, it, expect, beforeAll } from '../../../support/fixtures.js';
import Parser from 'tree-sitter';
import { loadParser, loadLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';

let parser: Parser;

beforeAll(async () => {
  parser = await loadParser();
});

describe('HAS_METHOD integration — Multiple classes in one file', () => {
  describe('TypeScript', () => {
    beforeAll(async () => {
      await loadLanguage(SupportedLanguages.TypeScript, 'multi.ts');
    });

    it('methods associate with their owning class', () => {
      const code = `
class UserService {
  findUser(id: number) {
    return null;
  }
  deleteUser(id: number) {}
}

class OrderService {
  createOrder(data: any) {
    return data;
  }
  cancelOrder(id: number) {}
}

function topLevelUtil() {
  return true;
}
`;
      const results = parseAndExtractMethods(
        parser,
        code,
        SupportedLanguages.TypeScript,
        'src/services.ts',
      );

      // UserService methods
      const findUser = results.find((r) => r.name === 'findUser');
      expect(findUser).toBeDefined();
      expect(findUser!.enclosingClassId).toBe('Class:src/services.ts:UserService');

      const deleteUser = results.find((r) => r.name === 'deleteUser');
      expect(deleteUser).toBeDefined();
      expect(deleteUser!.enclosingClassId).toBe('Class:src/services.ts:UserService');

      // OrderService methods
      const createOrder = results.find((r) => r.name === 'createOrder');
      expect(createOrder).toBeDefined();
      expect(createOrder!.enclosingClassId).toBe('Class:src/services.ts:OrderService');

      const cancelOrder = results.find((r) => r.name === 'cancelOrder');
      expect(cancelOrder).toBeDefined();
      expect(cancelOrder!.enclosingClassId).toBe('Class:src/services.ts:OrderService');

      // Top-level function
      const topLevelUtil = results.find((r) => r.name === 'topLevelUtil');
      expect(topLevelUtil).toBeDefined();
      expect(topLevelUtil!.enclosingClassId).toBeNull();
    });
  });
});

describe('HAS_METHOD integration — TypeScript: abstract, interface, and #private methods', () => {
  beforeAll(async () => {
    await loadLanguage(SupportedLanguages.TypeScript, 'methods.ts');
  });

  it('abstract method signatures are captured and link to abstract class', () => {
    const code = `
abstract class Shape {
  abstract area(): number;
  describe(): string { return "shape"; }
}
`;
    const results = parseAndExtractMethods(
      parser,
      code,
      SupportedLanguages.TypeScript,
      'src/shapes.ts',
    );

    const area = results.find((r) => r.name === 'area' && r.defType === 'definition.method');
    expect(area).toBeDefined();
    expect(area!.enclosingClassId).toBe('Class:src/shapes.ts:Shape');

    const describe = results.find(
      (r) => r.name === 'describe' && r.defType === 'definition.method',
    );
    expect(describe).toBeDefined();
    expect(describe!.enclosingClassId).toBe('Class:src/shapes.ts:Shape');
  });

  it('interface method signatures are captured and link to interface', () => {
    const code = `
interface Printable {
  print(format: string): void;
  getLabel(): string;
}
`;
    const results = parseAndExtractMethods(
      parser,
      code,
      SupportedLanguages.TypeScript,
      'src/printable.ts',
    );

    const print = results.find((r) => r.name === 'print' && r.defType === 'definition.method');
    expect(print).toBeDefined();
    expect(print!.enclosingClassId).toBe('Interface:src/printable.ts:Printable');

    const getLabel = results.find(
      (r) => r.name === 'getLabel' && r.defType === 'definition.method',
    );
    expect(getLabel).toBeDefined();
    expect(getLabel!.enclosingClassId).toBe('Interface:src/printable.ts:Printable');
  });

  it('ES2022 #private methods are captured and link to class', () => {
    const code = `
class Vault {
  #decrypt(data: string): string { return data; }
  read(): string { return this.#decrypt("x"); }
}
`;
    const results = parseAndExtractMethods(
      parser,
      code,
      SupportedLanguages.TypeScript,
      'src/vault.ts',
    );

    const decrypt = results.find((r) => r.name === '#decrypt');
    expect(decrypt).toBeDefined();
    expect(decrypt!.defType).toBe('definition.method');
    expect(decrypt!.enclosingClassId).toBe('Class:src/vault.ts:Vault');

    const read = results.find((r) => r.name === 'read');
    expect(read).toBeDefined();
    expect(read!.enclosingClassId).toBe('Class:src/vault.ts:Vault');
  });
});
