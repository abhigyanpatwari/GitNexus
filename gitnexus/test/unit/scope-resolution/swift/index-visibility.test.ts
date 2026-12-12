import { describe, expect, it } from 'vitest';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';
import { isLanguageAvailable } from '../../../../src/core/tree-sitter/parser-loader.js';
import { getSwiftParser } from '../../../../src/core/ingestion/languages/swift/query.js';
import { isSameNameOptionalBinding } from '../../../../src/core/ingestion/languages/swift/condition-binders.js';
import {
  swiftPackageDirectory,
  swiftPackageRoots,
} from '../../../../src/core/ingestion/languages/swift/declared-access.js';

describe.skipIf(!isLanguageAvailable(SupportedLanguages.Swift))(
  'Swift optional bindings with comments',
  () => {
    it.each([
      ['if let xs /* unwrap */ { _ = xs }', true],
      ['if let xs // unwrap\n { _ = xs }', true],
      ['if let xs /* unwrap */, !xs.isEmpty { _ = xs }', true],
      ['guard let xs /* unwrap */ else { return }', true],
      ['if let /* a */ xs /* b */ = /* c */ xs { _ = xs }', true],
      ['if let xs /* b */ = /* c */ ys { _ = xs }', false],
      ['if let xs /* b */ : [String] = ys { _ = xs }', false],
    ] as const)('classifies %s', (body, expected) => {
      const root = getSwiftParser().parse(
        `func f(_ xs: [Int]?, _ ys: [String]?) { ${body} }`,
      ).rootNode;
      expect(root.hasError).toBe(false);
      const [condition] = root.descendantsOfType(['if_statement', 'guard_statement']);
      const id = condition.childForFieldName('bound_identifier');
      if (!id) throw new Error('missing binding');
      expect(isSameNameOptionalBinding(id)).toBe(expected);
    });
  },
);

describe('Swift package membership', () => {
  const roots = swiftPackageRoots(['Package.swift', 'Nested/Package.swift']);
  const config = {
    moduleNamesComplete: true,
    modules: [
      {
        key: 'Lib',
        name: 'Lib',
        dir: 'Sources/Lib',
        sources: ['Sources/Lib/Core'],
        excluded: ['Sources/Lib/Core/Other.swift'],
        importable: true,
      },
      { key: 'Child', name: 'Child', dir: 'Nested/Sources/Child', importable: true },
      { key: 'X', name: 'X', files: ['Xcode.swift'], importable: true },
    ],
  };
  it.each([
    ['Sources/Lib/Core/A.swift', '.'],
    ['Sources/Lib/Core/Other.swift', undefined],
    ['Sources/Lib/Outside.swift', undefined],
    ['Nested/Sources/Child/File.swift', 'Nested'],
    ['Nested/Script.swift', undefined],
    ['Package.swift', undefined],
    ['Xcode.swift', undefined],
  ] as const)('checks target membership for %s', (file, expected) => {
    expect(swiftPackageDirectory(file, roots, config)).toBe(expected);
  });
});
