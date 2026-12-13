// Rust Axum route extraction utilities.
//
// Axum commonly declares routes through chained Router::route calls:
//   Router::new()
//       .route("/api/items", get(list_items))
//       .route(
//           "/api/items/:id",
//           get(get_item).put(update_item),
//       )
//
// The route phase only needs the mounted URL and owning file to create Route
// nodes. Handler-level call resolution remains the responsibility of the Rust
// call graph.

import type { SyntaxNode } from '../utils/ast-helpers.js';

export interface AxumRoute {
  routePath: string;
  lineNumber: number;
}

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

function rustStringValue(literal: SyntaxNode): string | undefined {
  if (literal.type !== 'string_literal' && literal.type !== 'raw_string_literal') return;
  const text = literal.text.replaceAll('\r\n', '\n');
  if (text.includes('\r')) return;
  // Byte and C strings cannot supply an Axum &str. Raw strings retain
  // backslashes, including sequences that would be invalid when cooked.
  if (literal.type === 'raw_string_literal') {
    if (!text.startsWith('r') || literal.hasError) return;
    return text.slice(text.indexOf('"') + 1, text.lastIndexOf('"'));
  }
  if (!text.startsWith('"') || !text.endsWith('"')) return;
  return cookedStringValue(text.slice(1, -1));
}

function routePathArgument(field: SyntaxNode): string | undefined {
  if (field.text !== 'route') return undefined;
  const member = field.parent;
  const call = member?.parent;
  if (
    member?.type !== 'field_expression' ||
    call?.type !== 'call_expression' ||
    call.childForFieldName('function')?.id !== member.id
  )
    return undefined;

  const literal = call.childForFieldName('arguments')?.namedChildren.find((node) => !node.isExtra);
  const path = literal && rustStringValue(literal);
  return path?.startsWith('/') ? path : undefined;
}

export function extractAxumRoutes(root: SyntaxNode): AxumRoute[] {
  const routes: AxumRoute[] = [];
  const seen = new Set<string>();
  // Field names occur in source order even when chained calls nest.
  for (const field of root.descendantsOfType('field_identifier')) {
    const routePath = routePathArgument(field);
    if (routePath === undefined || seen.has(routePath)) continue;
    seen.add(routePath);
    routes.push({ routePath, lineNumber: field.startPosition.row + 1 });
  }
  return routes;
}
