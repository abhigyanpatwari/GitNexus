import { beforeAll, describe, expect, it } from 'vitest';
import type Parser from 'tree-sitter';
import { SupportedLanguages } from '../../src/config/supported-languages.js';
import { loadLanguage, loadParser } from '../../src/core/tree-sitter/parser-loader.js';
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

function findAll(node: Parser.SyntaxNode, type: string, out: Parser.SyntaxNode[] = []) {
  if (node.type === type) out.push(node);
  for (const child of node.namedChildren) findAll(child, type, out);
  return out;
}

describe('dartProvider.definitionEndPosition', () => {
  let root: Parser.SyntaxNode | undefined;

  beforeAll(async () => {
    const parser = await loadParser();
    try {
      await loadLanguage(SupportedLanguages.Dart);
    } catch {
      return; // grammar not installed on this platform
    }
    root = parser.parse(SOURCE).rootNode;
  });

  const endOf = (node: Parser.SyntaxNode, label: 'Function' | 'Method') =>
    dartProvider.definitionEndPosition?.(node, label);

  const signature = (type: 'function_signature' | 'method_signature', prefix: string) => {
    const found = findAll(root as Parser.SyntaxNode, type).find((n) => n.text.startsWith(prefix));
    if (found === undefined) throw new Error(`no ${type} starting with ${prefix}`);
    return found;
  };

  it('extends a function signature to the end of its body', () => {
    if (root === undefined) return;
    expect(endOf(signature('function_signature', 'int top'), 'Function')?.row).toBe(2);
  });

  it('extends a method signature across comments to the end of its body', () => {
    if (root === undefined) return;
    expect(endOf(signature('method_signature', 'int next'), 'Method')?.row).toBe(7);
  });

  it('keeps abstract and external declarations at their signature', () => {
    if (root === undefined) return;
    for (const declaration of findAll(root, 'declaration')) {
      expect(endOf(declaration, 'Method')).toBeUndefined();
    }
    for (const signature of findAll(root, 'method_signature')) {
      if (signature.text.startsWith('int next')) continue;
      expect(endOf(signature, 'Method')).toBeUndefined();
    }
  });

  it('answers only for the label that matches the node kind', () => {
    if (root === undefined) return;
    expect(endOf(signature('function_signature', 'int top'), 'Method')).toBeUndefined();
    expect(endOf(signature('method_signature', 'int next'), 'Function')).toBeUndefined();
  });
});
