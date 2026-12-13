import type { SyntaxNode } from '../../utils/ast-helpers.js';

export const stringElementTypes: Readonly<Record<string, string>> = {
  u8: 'char8_t',
  u: 'char16_t',
  U: 'char32_t',
  L: 'wchar_t',
};

/** C++20 [lex.ccon]. An ordinary multicharacter literal has type int. */
export function characterLiteralType(node: SyntaxNode): string {
  const prefix = node.text.slice(0, node.text.indexOf("'"));
  return stringElementTypes[prefix] ?? (node.namedChildCount === 1 ? 'char' : 'int');
}

/** Adjacent unprefixed literals adopt the one explicit encoding, if any. */
export function stringLiteralElementType(tokens: readonly SyntaxNode[]): string | undefined {
  const prefixes = new Set(
    tokens.map((token) => /^(u8|u|U|L)/.exec(token.text)?.[1]).filter(Boolean),
  );
  if (prefixes.size > 1) return undefined;
  const prefix = [...prefixes][0] ?? '';
  return stringElementTypes[prefix] ?? 'char';
}
