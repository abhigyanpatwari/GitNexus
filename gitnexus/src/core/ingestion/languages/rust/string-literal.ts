import type { SyntaxNode } from '../../utils/ast-helpers.js';

const rustStringEscapes = new Map([
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
  ['0', '\0'],
  ['"', '"'],
  ["'", "'"],
  ['\\', '\\'],
]);

function decodeRustEscape(escape: string): string | undefined {
  if (escape.startsWith('\n')) return '';
  if (escape.startsWith('x')) return String.fromCodePoint(Number.parseInt(escape.slice(1), 16));
  if (!escape.startsWith('u')) return rustStringEscapes.get(escape);
  const digits = escape.slice(2, -1).replaceAll('_', '');
  if (digits.length > 6) return;
  const scalar = Number.parseInt(digits, 16);
  if (scalar > 0x10ffff || (scalar >= 0xd800 && scalar <= 0xdfff)) return;
  return String.fromCodePoint(scalar);
}

/** Consume each escape once. A bare backslash or interior quote means
 * parser recovery left us without a trustworthy string value. */
function cookedStringValue(body: string): string | undefined {
  const escapes = /\\(x[0-7][\da-fA-F]|u\{[\da-fA-F][\da-fA-F_]*\}|\n[ \t\n]*|[nrt0"'\\])|["\\]/gu;
  const parts: string[] = [];
  let start = 0;
  for (const match of body.matchAll(escapes)) {
    if (!match[1]) return;
    const decoded = decodeRustEscape(match[1]);
    if (decoded === undefined) return;
    parts.push(body.slice(start, match.index), decoded);
    start = match.index + match[0].length;
  }
  parts.push(body.slice(start));
  return parts.join('');
}

/** A char holds one Unicode scalar. Its escapes follow the cooked string
 * rules, but a double quote may also appear unescaped. */
export function rustCharValue(text: string): string | undefined {
  if (!text.startsWith("'") || !text.endsWith("'")) return;
  const body = text.slice(1, -1);
  const value = body.startsWith('\\') ? cookedStringValue(body) : body;
  if (value && value.length <= 2 && [...value].length === 1) return value;
}

export function rustStringValue(literal: SyntaxNode): string | undefined {
  if (literal.type !== 'string_literal' && literal.type !== 'raw_string_literal') return;
  const text = literal.text.replaceAll('\r\n', '\n');
  if (text.includes('\r')) return;
  // Exclude byte and C strings. Raw strings retain backslashes, including
  // sequences that would be invalid when cooked.
  if (literal.type === 'raw_string_literal') {
    if (!text.startsWith('r') || literal.hasError) return;
    return text.slice(text.indexOf('"') + 1, text.lastIndexOf('"'));
  }
  if (!text.startsWith('"') || !text.endsWith('"')) return;
  return cookedStringValue(text.slice(1, -1));
}
