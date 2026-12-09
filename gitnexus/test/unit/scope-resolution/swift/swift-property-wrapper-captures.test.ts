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
import { swiftProvider } from '../../../../src/core/ingestion/languages/swift.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { preprocessSwiftConditionalDirectives } from '../../../../src/core/ingestion/languages/swift/conditional-directive-preprocess.js';
import { collectSwiftCaptureSideChannel } from '../../../../src/core/ingestion/languages/swift/name-facts.js';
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

  // The state of every wrapper site by the variable it wraps: the program a
  // compiler sees without compilation flags. A site under a false branch is
  // absent; one under an unknown condition is `conditional`.
  function siteStates(
    source: string,
    emit: (file: string) => void = (file) => void emitSwiftScopeCaptures(source, file),
  ) {
    emit('Probe.swift');
    const lines = source.split('\n');
    const sites = collectSwiftCaptureSideChannel('Probe.swift')?.wrappers?.sites ?? [];
    return Object.fromEntries(
      sites.map((site) => {
        const row = Number(site.position.split(':')[0]);
        const name = /\bvar (\w+)/.exec(lines[row - 1] ?? '')?.[1] ?? lines[row - 1];
        return [name, site.conditional ? 'conditional' : 'unconditional'];
      }),
    );
  }

  const NESTED = [
    '// 日本語 😀 héllo',
    'struct Body {',
    '  #if DEBUG',
    '  @Environment(Svc.self) var inBody',
    '  #endif',
    '  @Environment(Svc.self) var after',
    '}',
    'extension Body {',
    '  #if os(macOS)',
    '  @Environment(Svc.self) var inExtension',
    '  #endif',
    '}',
    'struct Outer {',
    '  #if DEBUG',
    '  struct Inner {',
    '    #if os(iOS)',
    '    @Environment(Svc.self) var twoDeep',
    '    #endif',
    '    @Environment(Svc.self) var oneDeep',
    '  }',
    '  #endif',
    '}',
    'struct Branches {',
    '  #if DEBUG',
    '  var plain = 1',
    '  #else',
    '  @Environment(Svc.self) var inElse',
    '  #endif',
    '  #if true',
    '  @Environment(Svc.self) var literalTrue',
    '  #else',
    '  @Environment(Svc.self) var neverCompiled',
    '  #endif',
    '  #if false',
    '  @Environment(Svc.self) var literalFalse',
    '  #endif',
    '  @Environment(Svc.self) var last',
    '}',
    'struct InFunction {',
    '  func use() {',
    '    #if DEBUG',
    '    struct Local {',
    '      @Environment(Svc.self) var inLocal',
    '    }',
    '    #endif',
    '  }',
    '}',
    '',
  ].join('\n');

  const NESTED_STATES = {
    inBody: 'conditional',
    after: 'unconditional',
    inExtension: 'conditional',
    twoDeep: 'conditional',
    oneDeep: 'conditional',
    inElse: 'conditional',
    literalTrue: 'unconditional',
    last: 'unconditional',
    inLocal: 'conditional',
  };

  it('marks a wrapper under any enclosing conditional-compilation branch', () => {
    expect(siteStates(NESTED)).toEqual(NESTED_STATES);
  });

  it('reads the branches from the text before directives were blanked', () => {
    const emitPreparsed = (file: string) => {
      const parseText = preprocessSwiftConditionalDirectives(NESTED);
      const tree = getSwiftParser().parse(parseText);
      emitSwiftScopeCaptures(parseText, file, tree, { originalText: NESTED });
    };
    expect(siteStates(NESTED, emitPreparsed)).toEqual(NESTED_STATES);
  });

  it.each([
    ['re-parses the file', (file: string) => void extractParsedFile(swiftProvider, NESTED, file)],
    [
      'reuses a tree parsed from the rewritten text',
      (file: string) => {
        const tree = getSwiftParser().parse(preprocessSwiftConditionalDirectives(NESTED));
        void extractParsedFile(swiftProvider, NESTED, file, undefined, tree);
      },
    ],
  ])('marks nested branches when extraction %s', (_label, emit) => {
    expect(siteStates(NESTED, emit)).toEqual(NESTED_STATES);
  });

  it('ignores a directive that closes no group', () => {
    const source = [
      '#endif',
      '#else',
      'struct S {',
      '  @Environment(Svc.self) var a',
      '}',
      '',
    ].join('\n');
    expect(siteStates(source)).toEqual({ a: 'unconditional' });
  });

  it('reads a literal condition up to a trailing line comment', () => {
    const source = [
      'struct S {',
      '  #if false // never compiled',
      '  @Environment(Svc.self) var dropped',
      '  #else // the compiled branch',
      '  @Environment(Svc.self) var kept',
      '  #endif',
      '  #if true // always compiled',
      '  @Environment(Svc.self) var alsoKept',
      '  #endif',
      '  #if DEBUG // a flag',
      '  @Environment(Svc.self) var flagged',
      '  #endif',
      '}',
      '',
    ].join('\n');
    expect(siteStates(source)).toEqual({
      kept: 'unconditional',
      alsoKept: 'unconditional',
      flagged: 'conditional',
    });
  });

  it('records a bound only for a parameter written with a constraint', () => {
    const source = [
      'final class Box<T> {}',
      'final class Mixed<T: Base, U> {}',
      'final class Pair<T, U: Model> {}',
      'final class Where<T> where T: Base {}',
      'final class Plain {}',
    ].join('\n');
    const root = getSwiftParser().parse(source).rootNode;
    const facts = collectSwiftWrapperFacts(root, 'Probe.swift', []).declarations;
    const byName = Object.fromEntries(facts.map((d) => [d.path, d]));
    expect(byName.Box).toMatchObject({ arity: 1 });
    expect(byName.Box.bounds).toBeUndefined();
    expect(byName.Mixed.bounds).toEqual(['Base', null]);
    expect(byName.Pair.bounds).toEqual([null, 'Model']);
    expect(byName.Where).toMatchObject({ arity: 1, constrained: true });
    expect(byName.Where.bounds).toBeUndefined();
    expect(byName.Plain.bounds).toBeUndefined();
  });
});
