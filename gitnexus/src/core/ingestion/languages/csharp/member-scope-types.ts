/**
 * Types an identifier argument can take from outside the statement-local
 * walk in `captures.ts` (#4323), from patterns and typed `out` declarations.
 */

import type { SyntaxNode } from '../../utils/ast-helpers.js';

import { canonicalName } from './identifiers.js';

/** Nodes that bound the scope of a pattern or `out` variable declared in them.
 *  An `if` condition is not one: its variables are in scope in the enclosing
 *  block (`if (!int.TryParse(s, out var n)) return; Use(n);`). */
const EXPRESSION_VARIABLE_SCOPES: ReadonlySet<string> = new Set([
  'block',
  'switch_section',
  'switch_expression_arm',
  'while_statement',
  'do_statement',
  'for_statement',
  'foreach_statement',
  'catch_clause',
  'using_statement',
  'lambda_expression',
  'anonymous_method_expression',
  'arrow_expression_clause',
  'local_function_statement',
  'method_declaration',
  'constructor_declaration',
  'operator_declaration',
  'conversion_operator_declaration',
  'accessor_declaration',
]);

interface ExpressionVariable {
  /** Offset where the declaration ends; the variable is read after it. */
  readonly end: number;
  readonly scope: SyntaxNode;
  readonly type: SyntaxNode | null;
}

type TreeCache<T> = WeakMap<object, Map<number, T>>;

function cached<T>(cache: TreeCache<T>, node: SyntaxNode, build: () => T): T {
  let byNode = cache.get(node.tree);
  if (byNode === undefined) {
    byNode = new Map();
    cache.set(node.tree, byNode);
  }
  let value = byNode.get(node.id);
  if (value === undefined) {
    value = build();
    byNode.set(node.id, value);
  }
  return value;
}

const expressionVariablesByTree: TreeCache<ReadonlyMap<string, ExpressionVariable[]>> =
  new WeakMap();

/** `T x` in a declaration pattern (`o is T x`, `case T x`) or an `out T x`
 *  argument, indexed once per member. */
function expressionVariables(member: SyntaxNode): ReadonlyMap<string, ExpressionVariable[]> {
  return cached(expressionVariablesByTree, member, () => {
    const byName = new Map<string, ExpressionVariable[]>();
    for (const node of member.descendantsOfType([
      'declaration_pattern',
      'declaration_expression',
    ])) {
      if (node === null) continue;
      const name = node.childForFieldName('name') ?? node.lastNamedChild;
      const scope = enclosingScope(node);
      if (name?.type !== 'identifier' || scope === undefined) continue;
      const entry = { end: node.endIndex, scope, type: node.childForFieldName('type') };
      const key = canonicalName(name.text);
      const entries = byName.get(key);
      if (entries) entries.push(entry);
      else byName.set(key, [entry]);
    }
    return byName;
  });
}

function enclosingScope(node: SyntaxNode): SyntaxNode | undefined {
  for (let scope = node.parent; scope !== null; scope = scope.parent) {
    if (EXPRESSION_VARIABLE_SCOPES.has(scope.type)) return scope;
  }
  return undefined;
}

/** The type of the one pattern or `out` variable named by `identifier` that
 *  is declared before it in a scope containing it; `undefined` when none is.
 *  C# forbids two such variables with one name in overlapping scopes. */
export function expressionVariableType<T>(
  member: SyntaxNode,
  identifier: SyntaxNode,
  spell: (type: SyntaxNode | null) => T,
): T | '' | undefined {
  const visible = (expressionVariables(member).get(canonicalName(identifier.text)) ?? []).filter(
    (v) =>
      v.end <= identifier.startIndex &&
      v.scope.startIndex <= identifier.startIndex &&
      identifier.endIndex <= v.scope.endIndex,
  );
  if (visible.length === 0) return undefined;
  return visible.length === 1 ? spell(visible[0]!.type) : '';
}
