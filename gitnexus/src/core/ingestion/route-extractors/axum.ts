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
  if (literal?.type !== 'string_literal' && literal?.type !== 'raw_string_literal')
    return undefined;
  const text = literal.text;
  // Byte and C strings cannot supply an Axum &str. Keep the written path
  // between the quotes, including any '#' characters in a raw string.
  if (!text.startsWith('"') && !text.startsWith('r')) return undefined;
  const path = text.slice(text.indexOf('"') + 1, text.lastIndexOf('"'));
  return path.startsWith('/') ? path : undefined;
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
