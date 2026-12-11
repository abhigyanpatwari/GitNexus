import { beforeAll, describe, expect, it } from 'vitest';
import type Parser from 'tree-sitter';
import { SupportedLanguages } from '../../src/config/supported-languages.js';
import {
  createParserForLanguage,
  isLanguageAvailable,
} from '../../src/core/tree-sitter/parser-loader.js';
import { dartProvider } from '../../src/core/ingestion/languages/dart.js';

const SOURCE = `int top() /* before body */ {
  return 1;
}
abstract class Counter {
  int absent();
  int next() // before body
    =>
      4;
  external int outside();
}
`;

const BOUNDARIES = `class Pair {
  int left() =>
    8; int right() => 3;
}
int outer() {
  int local() {
    return 1;
  } /* between */ int other() => 2;
  return local() + other();
}
int alone() {
  return 9;
} // trailing comment
int tiny() => 4; int tail() => 5;
void main() => print([Pair().left(), Pair().right(), outer(), alone(), tiny(), tail()]);
`;

const describeDart = describe.skipIf(!isLanguageAvailable(SupportedLanguages.Dart));

describeDart('dartProvider.definitionEndPosition', () => {
  let parser: Parser;
  let root: Parser.SyntaxNode;

  beforeAll(async () => {
    parser = await createParserForLanguage(SupportedLanguages.Dart);
    root = parser.parse(SOURCE).rootNode;
  });

  const endOf = (node: Parser.SyntaxNode, label: 'Function' | 'Method') =>
    dartProvider.definitionEndPosition?.(node, label);

  const signature = (type: 'function_signature' | 'method_signature', prefix: string) => {
    const found = root.descendantsOfType(type).find((n) => n.text.startsWith(prefix));
    if (found === undefined) throw new Error(`no ${type} starting with ${prefix}`);
    return found;
  };

  it('extends a function signature to the end of its body', () => {
    expect(endOf(signature('function_signature', 'int top'), 'Function')?.row).toBe(2);
  });

  it('extends a method signature across comments to the end of its body', () => {
    expect(endOf(signature('method_signature', 'int next'), 'Method')?.row).toBe(7);
  });

  it('keeps abstract and external declarations at their signature', () => {
    const declarations = root.descendantsOfType('declaration');
    expect(declarations.map((node) => node.text)).toEqual([
      'int absent()',
      'external int outside()',
    ]);
    expect(declarations.map((node) => endOf(node, 'Method'))).toEqual([undefined, undefined]);
  });

  it('answers only for the label that matches the node kind', () => {
    expect(endOf(signature('function_signature', 'int top'), 'Method')).toBeUndefined();
    expect(endOf(signature('method_signature', 'int next'), 'Function')).toBeUndefined();
  });

  it('identifies the exact source of declarations that end on a shared line', async () => {
    const tree = parser.parse(BOUNDARIES);
    const slices = tree.rootNode
      .descendantsOfType(['method_signature', 'function_signature'])
      .filter((node) => node.parent?.type !== 'method_signature')
      .flatMap((node) => {
        const label = node.type === 'method_signature' ? 'Method' : 'Function';
        const span = endOf(node, label)?.sharedLineSource;
        return span ? [BOUNDARIES.slice(...span)] : [];
      });
    expect(slices).toEqual([
      'int left() =>\n    8;',
      'int local() {\n    return 1;\n  }',
      'int tiny() => 4;',
    ]);
  });
});
