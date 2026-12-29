import {
  describe,
  expect,
  it,
  findDanglingEdges,
  getRelationships,
  useFixture,
} from '../../../support/fixtures.js';
import { SupportedLanguages } from 'gitnexus-shared';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import type { PipelineResult } from '../../../support/fixtures.js';

const describeSwift = describe.skipIf(!isLanguageAvailable(SupportedLanguages.Swift));

describeSwift('Swift: an extension never supplies the extended type span', () => {
  const inner = '  class Inner {\n    func foo() -> Int { 1 }\n  }';
  const outer = `class Outer {\n${inner}\n}\n`;
  const other = 'class Other { class Inner { func bar() -> Int { 1 } } }\n';
  const extension = 'extension Outer.Inner { func ext() -> Int { 1 } }\n';
  const extensionFirst = extension + outer + other;
  const extensionLast = outer + other + extension;
  const widget = 'class Widget {\n  func foo() -> Int { 1 }\n}';
  const widgetSource = `extension Widget { func ext() -> Int { 1 } }\n${widget}\n`;
  const before = useFixture('swift-extension-first', { 'E.swift': extensionFirst });
  const after = useFixture('swift-extension-last', { 'E.swift': extensionLast });
  const topLevel = useFixture('swift-extension-top-level', { 'W.swift': widgetSource });

  function declarationText(result: PipelineResult, id: string, source: string) {
    const span = result.graph.getNode(id)?.properties;
    if (span?.startLine === undefined || span.endLine === undefined) {
      throw new Error(`Missing source span for ${id}`);
    }
    // Graph nodes store zero-based, inclusive Tree-sitter rows.
    return source
      .split('\n')
      .slice(span.startLine, span.endLine + 1)
      .join('\n');
  }

  it('uses the nested declaration span in both source orders', () => {
    expect(declarationText(before(), 'Class:E.swift:Outer.Inner', extensionFirst)).toBe(inner);
    expect(declarationText(after(), 'Class:E.swift:Outer.Inner', extensionLast)).toBe(inner);
  });

  it('uses the declaration span for a top-level type extended first', () => {
    expect(declarationText(topLevel(), 'Class:W.swift:Widget', widgetSource)).toBe(widget);
  });

  it('keeps extension members on the extended type', () => {
    for (const result of [before(), after()]) {
      const members = getRelationships(result, 'HAS_METHOD')
        .filter((edge) => edge.rel.sourceId === 'Class:E.swift:Outer.Inner')
        .map((edge) => edge.rel.targetId)
        .sort();
      expect(members).toEqual([
        'Function:E.swift:Outer.Inner.ext#0',
        'Function:E.swift:Outer.Inner.foo#0',
      ]);
      expect(findDanglingEdges(result)).toEqual([]);
    }
  });
});
