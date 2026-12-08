/**
 * Capture-level test for Swift property-wrapper type references.
 *
 * The resolver graph dedupes edges, so duplicate `@reference.type` captures for
 * one property declaration (stacked wrappers, repeated `@Environment(T.self)`)
 * are only observable here, at capture synthesis.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import { getSwiftParser } from '../../../../src/core/ingestion/languages/swift/query.js';
import { collectSwiftWrapperFacts } from '../../../../src/core/ingestion/languages/swift/wrapper-facts.js';
import { emitSwiftScopeCaptures } from '../../../../src/core/ingestion/languages/swift/index.js';
import { isLanguageAvailable } from '../../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';

const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);

function typeReferenceNames(src: string): string[] {
  return emitSwiftScopeCaptures(src, 'Probe.swift')
    .filter((m) => m['@reference.type'] !== undefined)
    .map((m) => m['@reference.name']?.text ?? '');
}

const HEADER = `import SwiftUI
import SwiftData
final class Svc {}
struct Model {}
class Store<T> {}
enum Models { final class Store<T> {} }
`;

describe.skipIf(!swiftAvailable)('Swift property-wrapper type captures', () => {
  it('records nested declaration paths without rereading syntax parents', () => {
    const source = readFileSync(
      new URL(
        '../../../fixtures/lang-resolution/swift-property-wrappers/operands/Models.swift',
        import.meta.url,
      ),
      'utf8',
    );
    const root = getSwiftParser().parse(source).rootNode;
    const declaration = root.firstNamedChild;
    if (!declaration) throw new Error('expected a model declaration');
    const parent = vi.spyOn(Object.getPrototypeOf(declaration), 'parent', 'get');
    try {
      const facts = collectSwiftWrapperFacts(root, 'Models.swift', []);
      expect(facts.declarations.map((d) => d.path)).toEqual(
        expect.arrayContaining(['East.Service', 'West.Service']),
      );
      expect(parent).not.toHaveBeenCalled();
    } finally {
      parent.mockRestore();
    }
  });

  it.each([
    {
      title: 'a rejected wrapper composition retains one reference site for its refusal',
      body: '  @EnvironmentObject @ObservedObject var vm: Svc\n',
      expected: ['Svc'],
    },
    {
      title: 'a repeated Environment retains one reference site for its refusal',
      body: '  @Environment(Svc.self) @Environment(Svc.self) var svc\n',
      expected: ['Svc'],
    },
    {
      title: 'separate declarations each emit their own capture (dedupe is per declaration)',
      body: '  @EnvironmentObject var a: Svc\n  @EnvironmentObject var b: Svc\n',
      expected: ['Svc', 'Svc'],
    },
    {
      title: 'a generic @Environment(Store<Model>.self) emits the base type',
      body: '  @Environment(Store<Model>.self) var store\n',
      expected: ['Store'],
    },
    {
      title: 'a qualified generic @Environment(Models.Store<Model>.self) emits the base type',
      body: '  @Environment(Models.Store<Model>.self) var store\n',
      expected: ['Store'],
    },
  ])('$title', ({ body, expected }) => {
    expect(typeReferenceNames(`${HEADER}struct Probe {\n${body}}\n`)).toEqual(expected);
  });
});
