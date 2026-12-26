import { assert, describe, expect, it } from 'vitest';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';
import { emitSwiftScopeCaptures } from '../../../../src/core/ingestion/languages/swift/captures.js';
import { collectSwiftOverloadLabels } from '../../../../src/core/ingestion/languages/swift/overload-labels.js';
import { getSwiftParser } from '../../../../src/core/ingestion/languages/swift/query.js';
import { swiftProvider } from '../../../../src/core/ingestion/languages/swift.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { readSwiftNameFacts } from '../../../../src/core/ingestion/languages/swift/name-facts.js';
import {
  indexSwiftOverloadLabels,
  swiftArgumentLabels,
} from '../../../../src/core/ingestion/languages/swift/overload-labels.js';
import type { ScopeResolutionIndexes } from '../../../../src/core/ingestion/model/scope-resolution-indexes.js';
import { isLanguageAvailable } from '../../../../src/core/tree-sitter/parser-loader.js';

const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);

describe.skipIf(!swiftAvailable)('Swift overload-label capture with the vendored grammar', () => {
  it('retains free-function parameter labels and access evidence', () => {
    const source = 'public func choose(input value: Int) -> Int { value }\n';
    const tree = getSwiftParser().parse(source);
    expect(tree.rootNode.hasError).toBe(false);
    const declaration = tree.rootNode.descendantsOfType('function_declaration')[0];
    emitSwiftScopeCaptures(source, 'Free.swift', tree);
    const captured = collectSwiftOverloadLabels('Free.swift');
    const key = `${declaration.startPosition.row + 1}:${declaration.startPosition.column}`;
    expect(captured?.parametersByPosition[key]).toEqual(['input']);
    expect(captured?.memberAccessByPosition?.[key]).toBe('public');
  });

  it('preserves name facts and overload facts together across worker/cache serialization', () => {
    const parsed = extractParsedFile(
      swiftProvider,
      'import Core\npublic func choose(input: Int) -> Int { input }\nfunc run() { choose(input: 1) }\n',
      'Both.swift',
    );
    assert(parsed !== undefined);
    const restored = JSON.parse(
      JSON.stringify(
        structuredClone({
          ...parsed,
          captureSideChannel: swiftProvider.collectCaptureSideChannel?.('Both.swift'),
        }),
      ),
    );
    expect(readSwiftNameFacts(restored)?.declares?.top.has('choose')).toBe(true);
    expect(restored.captureSideChannel).toMatchObject({
      kind: 'swift',
      parametersByPosition: { '2:0': ['input'] },
      memberAccessByPosition: { '2:0': 'public' },
    });
    const call = restored.referenceSites.find((site: { name: string }) => site.name === 'choose');
    expect(call).toBeDefined();
    const indexes = {} as ScopeResolutionIndexes;
    indexSwiftOverloadLabels([restored], indexes);
    expect(swiftArgumentLabels(indexes, 'Both.swift', call.atRange)).toEqual(['input']);

    const next = extractParsedFile(swiftProvider, 'struct Empty {}\n', 'Next.swift');
    assert(next !== undefined);
    const nextWithFacts = {
      ...next,
      captureSideChannel: swiftProvider.collectCaptureSideChannel?.('Next.swift'),
    };
    expect(readSwiftNameFacts(nextWithFacts)?.declares?.top.has('Empty')).toBe(true);
    indexSwiftOverloadLabels([restored, nextWithFacts], indexes);
    expect(swiftArgumentLabels(indexes, 'Next.swift', call.atRange)).toBeUndefined();
  });

  it('retains member access evidence through serialization, including extension defaults', () => {
    const source = `
struct Handler {
    private static func one() {}
    fileprivate static func two() {}
    static func three() {}
}
private extension Handler { static func four() {} }
public extension Handler { static func five() {} }
`;
    const tree = getSwiftParser().parse(source);
    expect(tree.rootNode.hasError).toBe(false);
    const declarations = tree.rootNode.descendantsOfType('function_declaration');
    emitSwiftScopeCaptures(source, 'Access.swift', tree);
    const captured = collectSwiftOverloadLabels('Access.swift');
    const hydrated = JSON.parse(JSON.stringify(captured));
    expect(
      declarations.map((node) => {
        const key = `${node.startPosition.row + 1}:${node.startPosition.column}`;
        return hydrated.memberAccessByPosition[key];
      }),
    ).toEqual(['private', 'fileprivate', 'internal', 'private', 'public']);
    const { row, column } = declarations[0].startPosition;
    expect(hydrated.ownerPrivateByPosition).toEqual({ [`${row + 1}:${column}`]: true });
  });

  it('captures direct parameter nodes with external names and unlabeled parameters', () => {
    const source = `
extension Handler {
    static func choose(input value: Int, _ count: Int) -> Int {
        func nested(other: Int) -> Int { other }
        return value + count
    }
}
`;
    const tree = getSwiftParser().parse(source);
    expect(tree.rootNode.hasError).toBe(false);
    const declaration = tree.rootNode.descendantsOfType('function_declaration')[0];
    const parameters = declaration.namedChildren.filter((node) => node.type === 'parameter');
    expect(parameters.map((node) => node.childForFieldName('external_name')?.text)).toEqual([
      'input',
      '_',
    ]);

    emitSwiftScopeCaptures(source, 'Parameters.swift', tree);
    const captured = collectSwiftOverloadLabels('Parameters.swift');
    const position = `${declaration.startPosition.row + 1}:${declaration.startPosition.column}`;
    expect(captured?.parametersByPosition[position]).toEqual(['input', '']);
  });

  it('captures the name field wrapping value_argument_label and survives serialization', () => {
    const source = `
extension Handler {
    static func run() {
        choose(input: 1)
        choose(other: 2)
        choose(3)
    }
}
`;
    const tree = getSwiftParser().parse(source);
    expect(tree.rootNode.hasError).toBe(false);
    const argumentsInSource = tree.rootNode.descendantsOfType('value_argument');
    const firstLabel = argumentsInSource[0].childForFieldName('name');
    expect(firstLabel?.type).toBe('value_argument_label');
    expect(firstLabel?.text).toBe('input');
    expect(argumentsInSource[2].childForFieldName('name')).toBeNull();

    emitSwiftScopeCaptures(source, 'Arguments.swift', tree);
    const captured = collectSwiftOverloadLabels('Arguments.swift');
    expect(captured).toBeDefined();
    const hydrated = JSON.parse(JSON.stringify(captured));
    expect(Object.values(hydrated.argumentsByPosition)).toEqual([['input'], ['other'], ['']]);
  });

  it('consumes each capture once and clears metadata for the next file', () => {
    emitSwiftScopeCaptures(
      'extension Handler { static func choose(input: Int) -> Int { input } }\n',
      'First.swift',
    );
    expect(collectSwiftOverloadLabels('First.swift')).toBeDefined();
    expect(collectSwiftOverloadLabels('First.swift')).toBeUndefined();

    emitSwiftScopeCaptures('struct Other {}\n', 'Second.swift');
    expect(collectSwiftOverloadLabels('Second.swift')).toBeUndefined();
  });
});
