/** Syntax shared by constant folding and lexical argument capture. */
import type Parser from 'tree-sitter';
import type { Operand } from '../../route-extractors/constant-resolver.js';
import { decodeStringLiteral } from '../../utils/ecmascript-literals.js';
import { templatePieceText } from './identifiers.js';

/** Shared recursion bound for operand parsing and path folding. */
export const MAX_EXPR_DEPTH = 64;

/** Unwrap TS `x as const` / `x satisfies T` to the underlying expression. */
export function unwrapTsExpression(node: Parser.SyntaxNode): Parser.SyntaxNode {
  let cur = node;
  while (cur.type === 'as_expression' || cur.type === 'satisfies_expression') {
    const inner = cur.namedChild(0);
    if (!inner) break;
    cur = inner;
  }
  return cur;
}

/**
 * The literal string a node denotes, or `null` when it is not a plain literal.
 * A template string counts only when it has no `${…}` substitution — an
 * interpolated one is an expression, handled by {@link parseJsConstOperands}.
 *
 * The value is the DECODED literal (`'/a\u002Fb'` → `/a/b`), the same reading
 * `plainString` gives a literal route path: tree-sitter splits a literal
 * around every `escape_sequence`, so joining only its `string_fragment`
 * children silently dropped each escape. An escape that cannot be decoded
 * makes the literal unreadable (`null`), never a guess.
 */
export function literalStringOf(node: Parser.SyntaxNode): string | null {
  const n = unwrapTsExpression(node);
  if (n.type === 'string') return decodeStringLiteral(n.text);
  if (n.type === 'template_string') {
    if (n.namedChildren.some((c) => c.type === 'template_substitution')) return null;
    return decodeStringLiteral(n.text);
  }
  return null;
}

/**
 * Parse a `+`-concatenation / template string into an operand list the shared
 * fold can resolve, or `null` when a term is not a string literal or a
 * resolvable name reference.
 *
 * Handles the two shapes a JS route path is built with:
 *   `BASE + "/users"`            → [ref BASE, literal /users]
 *   `` `${BASE}/users/${id}` ``  → [ref BASE, literal /users/, ref id]
 *
 * A member reference inside either (`${API_ROUTE_PATH.LISTS}`) becomes a
 * dotted `ref`, which the flattened property table resolves directly.
 */
export function parseJsConstOperands(
  node: Parser.SyntaxNode,
  depth = 0,
  preserveAssertions = false,
): Operand[] | null {
  if (depth > MAX_EXPR_DEPTH) return null;
  const n = unwrapTsExpression(node);
  if (preserveAssertions && n !== node) return null;

  const literal = literalStringOf(n);
  if (literal !== null) return [{ kind: 'literal', value: literal }];

  if (n.type === 'identifier') return [{ kind: 'ref', name: n.text }];

  if (n.type === 'member_expression') {
    const dotted = dottedNameOf(n);
    return dotted === null ? null : [{ kind: 'ref', name: dotted }];
  }

  if (n.type === 'binary_expression') return concatenatedOperands(n, depth, preserveAssertions);

  if (!preserveAssertions && n.type === 'template_string') return parseTemplateOperands(n, depth);

  return null;
}

function concatenatedOperands(
  n: Parser.SyntaxNode,
  depth: number,
  preserveAssertions: boolean,
): Operand[] | null {
  if (n.childForFieldName('operator')?.text !== '+') return null;
  const left = n.childForFieldName('left');
  const right = n.childForFieldName('right');
  if (!left || !right) return null;
  const l = parseJsConstOperands(left, depth + 1, preserveAssertions);
  const r = parseJsConstOperands(right, depth + 1, preserveAssertions);
  if (l && r) return [...l, ...r];

  return null;
}

function parseTemplateOperands(node: Parser.SyntaxNode, depth: number): Operand[] | null {
  const out: Operand[] = [];
  for (const child of node.namedChildren) {
    if (child.type === 'string_fragment' || child.type === 'escape_sequence') {
      const value = templatePieceText(child);
      if (value === null) return null;
      out.push({ kind: 'literal', value });
    } else if (child.type === 'template_substitution') {
      const inner = child.namedChild(0);
      if (!inner) return null;
      const parsed = parseJsConstOperands(inner, depth + 1);
      if (parsed === null) return null;
      out.push(...parsed);
    }
  }
  return out;
}

/**
 * The dotted name a member expression denotes (`A.B.C`), or `null` for a
 * computed / non-identifier chain (`A[key]`, `fn().B`) that has no stable
 * textual key.
 */
export function dottedNameOf(node: Parser.SyntaxNode): string | null {
  const parts: string[] = [];
  let cur: Parser.SyntaxNode | null = node;
  while (cur && cur.type === 'member_expression') {
    const property = cur.childForFieldName('property');
    if (!property || property.type !== 'property_identifier') return null;
    parts.unshift(property.text);
    cur = cur.childForFieldName('object');
  }
  if (!cur || cur.type !== 'identifier') return null;
  parts.unshift(cur.text);
  return parts.join('.');
}
