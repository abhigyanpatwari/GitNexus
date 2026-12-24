/**
 * Static PHP string literals (no interpolation). Shared by Blade view extraction
 * and Eloquent ORM evidence.
 */

import type { SyntaxNode } from '../../utils/ast-helpers.js';

const SIMPLE_ESCAPES = new Map([
  ['n', '\n'],
  ['t', '\t'],
  ['r', '\r'],
  ['v', '\v'],
  ['e', '\x1b'],
  ['f', '\f'],
  ['\\', '\\'],
  ['$', '$'],
  ['"', '"'],
  ["'", "'"],
]);
const OCTAL_ESCAPE_RE = /^[0-7]{1,3}$/;
const HEX_ESCAPE_RE = /^x[0-9a-f]{1,2}$/i;
const UNICODE_ESCAPE_RE = /^u\{([0-9a-f]+)\}$/i;

const decodeEscape = (sequence: string): string | null => {
  const body = sequence.slice(1);
  const simple = SIMPLE_ESCAPES.get(body);
  if (simple !== undefined) return simple;
  if (OCTAL_ESCAPE_RE.test(body)) return String.fromCodePoint(Number.parseInt(body, 8) & 0xff);
  if (HEX_ESCAPE_RE.test(body)) return String.fromCodePoint(Number.parseInt(body.slice(1), 16));
  const unicode = UNICODE_ESCAPE_RE.exec(body);
  const codePoint = unicode ? Number.parseInt(unicode[1], 16) : Number.NaN;
  return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : null;
};

const stringPartValue = (part: SyntaxNode): string | null => {
  if (part.type === 'string_content') return part.text;
  if (part.type === 'escape_sequence') return decodeEscape(part.text);
  return null;
};

/** Decoded single-quoted/double-quoted literal, or null when not fully static. */
export function staticPhpStringLiteral(node: SyntaxNode | null | undefined): string | null {
  if (!node || (node.type !== 'string' && node.type !== 'encapsed_string')) return null;
  let value = '';
  for (const part of node.namedChildren) {
    const text = stringPartValue(part);
    if (text === null) return null;
    value += text;
  }
  return value;
}
