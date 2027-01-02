import type Parser from 'tree-sitter';

/** The JS grammar gives resource declarations their own node kind.
 * Both forms bind names to the containing block or loop. */
export function isLexicalDeclaration(node: Parser.SyntaxNode): boolean {
  return node.type === 'lexical_declaration' || node.type === 'using_declaration';
}
