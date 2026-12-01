import { describe, expect, it } from 'vitest';
import { findDanglingEdges, getRelationships, useFixture } from './helpers.js';
import { SupportedLanguages } from 'gitnexus-shared';
import { optionalGrammarGate } from '../../helpers/optional-grammar.js';
import type { PipelineResult } from './helpers.js';

const describeKotlin = describe.skipIf(optionalGrammarGate(SupportedLanguages.Kotlin).skip);
const describeSwift = describe.skipIf(optionalGrammarGate(SupportedLanguages.Swift).skip);

const idsIn = (result: PipelineResult, file: string) => {
  const ids: string[] = [];
  result.graph.forEachNode((node) => {
    if (node.properties.filePath === file && node.label !== 'File') ids.push(node.id);
  });
  return ids.sort();
};

describeKotlin('Kotlin: same-name nested types keep their own superclass', () => {
  const run = useFixture('nested-kotlin-extends', {
    'K.kt':
      'package app\nopen class BaseA\nopen class BaseB\n' +
      'class A { class Inner : BaseA() { fun foo() = helper() } }\n' +
      'class B { class Inner : BaseB() { fun foo() = helper() } }\n' +
      'fun helper() = 1\n',
  });

  it('attaches each EXTENDS edge to its declaring class', () => {
    const edges = getRelationships(run(), 'EXTENDS')
      .map((edge) => `${edge.rel.sourceId} -> ${edge.rel.targetId}`)
      .sort();
    expect(edges).toEqual([
      'Class:K.kt:app.A.Inner -> Class:K.kt:BaseA',
      'Class:K.kt:app.B.Inner -> Class:K.kt:BaseB',
    ]);
  });

  it('attributes calls to the nested method that makes them', () => {
    const sources = getRelationships(run(), 'CALLS')
      .filter((edge) => edge.target === 'helper')
      .map((edge) => edge.rel.sourceId)
      .sort();
    expect(sources).toEqual(['Method:K.kt:app.A.Inner.foo#0', 'Method:K.kt:app.B.Inner.foo#0']);
  });
});

describe('C#: partial declarations are one type, not a name collision', () => {
  const single = useFixture('csharp-partial-one', {
    'W.cs': 'namespace App;\npublic partial class Widget { public void Paint() {} }\n',
  });
  const split = useFixture('csharp-partial-two', {
    'W.cs':
      'namespace App;\npublic partial class Widget { public void Paint() {} }\n' +
      'public partial class Widget { public void Resize() {} }\n',
  });
  const clash = useFixture('csharp-partial-clash', {
    'W.cs':
      'namespace App;\npublic partial class Widget { public void Paint() {} }\n' +
      'public partial class Widget { public void Resize() {} }\n' +
      'public class Box { public class Widget { public void Fold() {} } }\n',
  });

  it('keeps the class and member ids when a second partial is added', () => {
    expect(idsIn(single(), 'W.cs')).toEqual([
      'Class:W.cs:Widget',
      'Method:W.cs:Widget.Paint#0',
      'Namespace:W.cs:App',
    ]);
    expect(idsIn(split(), 'W.cs')).toEqual([
      'Class:W.cs:Widget',
      'Method:W.cs:Widget.Paint#0',
      'Method:W.cs:Widget.Resize#0',
      'Namespace:W.cs:App',
    ]);
  });

  it('still qualifies a partial type when another type shares its name', () => {
    const owners = getRelationships(clash(), 'HAS_METHOD')
      .map((edge) => `${edge.rel.sourceId} -> ${edge.rel.targetId}`)
      .sort();
    expect(owners).toEqual([
      'Class:W.cs:App.Box.Widget -> Method:W.cs:App.Box.Widget.Fold#0',
      'Class:W.cs:App.Widget -> Method:W.cs:App.Widget.Paint#0',
      'Class:W.cs:App.Widget -> Method:W.cs:App.Widget.Resize#0',
    ]);
    expect(findDanglingEdges(clash())).toEqual([]);
  });
});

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
