/**
 * Capture-level test for Swift property-wrapper type references.
 *
 * The resolver graph dedupes edges, so duplicate `@reference.type` captures for
 * one property declaration (stacked wrappers, repeated `@Environment(T.self)`)
 * are only observable here, at capture synthesis.
 */
import { describe, it, expect } from 'vitest';
import { emitSwiftScopeCaptures } from '../../../../src/core/ingestion/languages/swift/index.js';
import { isLanguageAvailable } from '../../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';

const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);

function typeReferenceNames(src: string): string[] {
  return emitSwiftScopeCaptures(src, 'Probe.swift')
    .filter((m) => m['@reference.type'] !== undefined)
    .map((m) => m['@reference.name']?.text ?? '');
}

const HEADER = 'import SwiftUI\nimport SwiftData\n';

describe.skipIf(!swiftAvailable)('Swift property-wrapper type captures', () => {
  it.each([
    {
      title: 'two wrappers on one declaration emit one capture',
      body: '  @EnvironmentObject @ObservedObject var vm: Svc\n',
      expected: ['Svc'],
    },
    {
      title: 'a repeated @Environment(Svc.self) on one declaration emits one capture',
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
