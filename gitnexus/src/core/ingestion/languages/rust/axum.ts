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

import { splitRustUseDeclaration } from './import-decomposer.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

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

const routerMethods = new Set([
  'route',
  'route_service',
  'nest',
  'nest_service',
  'merge',
  'fallback',
  'fallback_service',
  'method_not_allowed_fallback',
  'reset_fallback',
  'layer',
  'route_layer',
  'with_state',
  'without_v07_checks',
  'clone',
]);

interface RouterEvidence {
  imports: Map<number, Map<string, string>>;
  values: Map<number, boolean>;
}

function routerImport(item: SyntaxNode, names: Map<string, string>): void {
  for (const match of splitRustUseDeclaration(item)) {
    const name = match['@import.name']?.text;
    const path = match['@import.source']?.text;
    if (name && path) names.set(name, path);
  }
}

// A local type or a non-Axum import overrides the ordinary Router::new spelling.
// Items, unlike local variables, are visible throughout their block.
function routerImports(scope: SyntaxNode, evidence: RouterEvidence): Map<string, string> {
  const cached = evidence.imports.get(scope.id);
  if (cached) return cached;
  const names = new Map<string, string>();
  for (const item of scope.namedChildren) {
    if (item.type === 'use_declaration') {
      routerImport(item, names);
    } else if (
      ['struct_item', 'type_item', 'enum_item', 'mod_item', 'union_item', 'trait_item'].includes(
        item.type,
      )
    ) {
      const name = item.childForFieldName('name');
      if (name) names.set(name.text, '');
    }
  }
  evidence.imports.set(scope.id, names);
  return names;
}

function routerPath(node: SyntaxNode, evidence: RouterEvidence): string {
  const path = node.text.replaceAll(/\s+/g, '');
  if (path.startsWith('::')) return path.slice(2);
  const name = path.split('::', 1)[0];
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (!['block', 'source_file', 'declaration_list'].includes(scope.type)) continue;
    const imported = routerImports(scope, evidence).get(name);
    if (imported !== undefined) return imported + path.slice(name.length);
    if (scope.parent?.type === 'mod_item') break;
  }
  return path === 'Router' ? 'axum::Router' : path;
}

function isRouterType(node: SyntaxNode | null, evidence: RouterEvidence): boolean {
  while (node?.type === 'generic_type' || node?.type === 'reference_type')
    node = node.childForFieldName('type');
  if (!node) return false;
  const path = routerPath(node, evidence);
  return path === 'axum::Router' || path === 'axum::routing::Router';
}

function localBinding(scope: SyntaxNode, use: SyntaxNode): SyntaxNode | undefined {
  const name = use.text;
  if (scope.type === 'block') {
    let binding: SyntaxNode | undefined;
    for (const item of scope.namedChildren) {
      if (item.endIndex > use.startIndex) break;
      if (item.type === 'let_declaration' && item.childForFieldName('pattern')?.text === name)
        binding = item;
    }
    return binding;
  }
  if (scope.type === 'function_item' || scope.type === 'closure_expression') {
    return scope
      .childForFieldName('parameters')
      ?.namedChildren.find((param) => (param.childForFieldName('pattern') ?? param).text === name);
  }
  if (scope.type === 'for_expression' && scope.childForFieldName('pattern')?.text === name)
    return scope;
}

function receiverBinding(use: SyntaxNode): SyntaxNode | undefined {
  for (let scope = use.parent; scope; scope = scope.parent) {
    const binding = localBinding(scope, use);
    if (binding || scope.type === 'function_item') return binding;
  }
}

function routerOrigin(value: SyntaxNode, evidence: RouterEvidence): boolean | SyntaxNode | null {
  if (value.type === 'parenthesized_expression') return value.firstNamedChild;
  if (value.type === 'identifier') {
    const binding = receiverBinding(value);
    const type = binding?.childForFieldName('type');
    if (type) return isRouterType(type, evidence);
    if (binding?.type === 'let_declaration') return binding.childForFieldName('value');
    return false;
  }
  if (value.type !== 'call_expression') return false;
  let fn = value.childForFieldName('function');
  if (fn?.type === 'generic_function') fn = fn.childForFieldName('function');
  if (
    fn?.type === 'field_expression' &&
    routerMethods.has(fn.childForFieldName('field')?.text ?? '')
  )
    return fn.childForFieldName('value');
  if (fn?.type !== 'scoped_identifier') return false;
  const method = fn.childForFieldName('name')?.text;
  return (
    (method === 'new' || method === 'default') &&
    isRouterType(fn.childForFieldName('path'), evidence)
  );
}

// Cache prefixes so a chain of N routes only follows its builder N times.
function isRouterReceiver(value: SyntaxNode | null, evidence: RouterEvidence): boolean {
  const visited: number[] = [];
  let origin: SyntaxNode | boolean | null = value;
  while (origin && typeof origin !== 'boolean') {
    visited.push(origin.id);
    origin = evidence.values.get(origin.id) ?? routerOrigin(origin, evidence);
  }
  for (const id of visited) evidence.values.set(id, !!origin);
  return !!origin;
}

function routePathArgument(field: SyntaxNode, evidence: RouterEvidence): string | undefined {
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
  if (!path?.startsWith('/')) return;
  if (isRouterReceiver(member.childForFieldName('value'), evidence)) return path;
}

export function extractAxumRoutes(root: SyntaxNode): AxumRoute[] {
  const evidence: RouterEvidence = { imports: new Map(), values: new Map() };
  const routes: AxumRoute[] = [];
  const seen = new Set<string>();
  // Field names occur in source order even when chained calls nest.
  for (const field of root.descendantsOfType('field_identifier')) {
    const routePath = routePathArgument(field, evidence);
    if (routePath === undefined || seen.has(routePath)) continue;
    seen.add(routePath);
    routes.push({ routePath, lineNumber: field.startPosition.row + 1 });
  }
  return routes;
}
