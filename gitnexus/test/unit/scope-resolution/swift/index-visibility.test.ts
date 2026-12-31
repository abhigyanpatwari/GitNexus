import { describe, expect, it } from 'vitest';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';
import { isLanguageAvailable } from '../../../../src/core/tree-sitter/parser-loader.js';
import { getSwiftParser } from '../../../../src/core/ingestion/languages/swift/query.js';
import { isSameNameOptionalBinding } from '../../../../src/core/ingestion/languages/swift/condition-binders.js';
import { conditionInitializer } from '../../../../src/core/ingestion/languages/swift/binding-initializer.js';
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

    it.each([
      ['if let /* a */ x /* b */ = /* c */ v {}', 'v', true, undefined],
      ['guard let /* a */ x /* b */ else { return }', 'x', true, undefined],
      ['if case /* a */ let x /* b */ = /* c */ v {}', 'v', false, undefined],
      ['if case /* a */ let /* b */ x? /* c */ = /* d */ v {}', 'v', true, undefined],
      ['if let /* a */ x /* b */ : Int /* c */ = /* d */ v {}', 'v', true, ': Int'],
    ] as const)('reads the initializer in %s', (body, value, unwrap, annotation) => {
      const root = getSwiftParser().parse(`func f(_ x: Int?, _ v: Int?) { ${body} }`).rootNode;
      expect(root.hasError).toBe(false);
      const [condition] = root.descendantsOfType(['if_statement', 'guard_statement']);
      const id = condition.childForFieldName('bound_identifier');
      if (!id) throw new Error('missing binding');
      const result = conditionInitializer(id);
      expect([result?.value.text, result?.unwrap, result?.annotation?.text]).toEqual([
        value,
        unwrap,
        annotation,
      ]);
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
