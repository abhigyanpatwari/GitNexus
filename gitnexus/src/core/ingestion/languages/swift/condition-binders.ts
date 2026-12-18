import type { SyntaxNode } from '../../utils/ast-helpers.js';

export const CONDITION_BINDING_NODE_TYPES = new Set([
  'if_statement',
  'guard_statement',
  'while_statement',
]);

export function adjacentToken(node: SyntaxNode, direction: 'nextSibling' | 'previousSibling') {
  let token = node[direction];
  while (token?.type === 'comment' || token?.type === 'multiline_comment') token = token[direction];
  return token;
}

/**
 * `if let x = x`, `guard var x = x` and the shorthand `if let x` unwrap the same value
 * under the same name, so an array's element type is unchanged. The condition list is
 * flat: `bound_identifier`, then `=` and the initializer, or the next `,` / `{` / `else`;
 * a `: Type` annotation counts as another binding.
 */
export function isSameNameOptionalBinding(bound: SyntaxNode): boolean {
  if (bound.parent === null || !CONDITION_BINDING_NODE_TYPES.has(bound.parent.type)) return false;
  const previous = adjacentToken(bound, 'previousSibling');
  if (
    previous?.type !== 'value_binding_pattern' ||
    adjacentToken(previous, 'previousSibling')?.type === 'case'
  )
    return false;
  const next = adjacentToken(bound, 'nextSibling');
  if (next?.type === '=') {
    const initializer = adjacentToken(next, 'nextSibling');
    return initializer?.type === 'simple_identifier' && initializer.text === bound.text;
  }
  // Shorthand: nothing but `,` / `{` / `else` follows. A typed binding may change the type.
  return next?.type === ',' || next?.type === '{' || next?.type === 'else';
}

/** The last node that passes `test` (the target library has no findLast). */
function lastWhere(
  nodes: readonly SyntaxNode[],
  test: (node: SyntaxNode) => boolean,
): SyntaxNode | undefined {
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (test(nodes[i])) return nodes[i];
  }
  return undefined;
}

/** The last condition binder of `name` in an if/guard/while statement. */
export function binderNamed(stmt: SyntaxNode, name: string): SyntaxNode | undefined {
  return lastWhere(stmt.childrenForFieldName('bound_identifier'), (id) => id.text === name);
}

/** The condition binder of `name` that `node` sees from its own position: a later
 * condition of the same statement, or the successful arm of an if/while. A guard's
 * continuation is a following statement of its block, which the caller scans. */
export function conditionBinderOf(node: SyntaxNode, name: string): SyntaxNode | undefined {
  const parent = node.parent;
  if (!parent || !CONDITION_BINDING_NODE_TYPES.has(parent.type)) return undefined;
  if (node.type === 'statements') {
    // An empty success arm has no statements node. The first statement
    // list can then belong to the else branch, where the binding failed.
    const failure = parent.children.find((child) => child.type === 'else');
    return parent.type !== 'guard_statement' && (!failure || node.startIndex < failure.startIndex)
      ? binderNamed(parent, name)
      : undefined;
  }
  const end = parent.children.find((child) => child.type === '{' || child.type === 'else');
  if (!end || node.startIndex >= end.startIndex) return undefined;
  return lastWhere(
    parent.childrenForFieldName('bound_identifier'),
    (bound) =>
      bound.text === name &&
      parent.children.some(
        (child) =>
          child.type === ',' &&
          child.startIndex >= bound.endIndex &&
          child.endIndex <= node.startIndex,
      ),
  );
}

export const BINDERS = new Set([
  'for_statement',
  'switch_entry',
  'catch_block',
  'if_statement',
  'guard_statement',
  'while_statement',
  'lambda_literal',
  'property_declaration',
]);

export function boundRegion(nameNode: SyntaxNode): SyntaxNode | undefined {
  for (let node = nameNode.parent; node !== null; node = node.parent) {
    if (BINDERS.has(node.type)) return node;
    if (node.type === 'statements' || node.type === 'parameter') return undefined;
  }
  return undefined;
}

export function declaredName(node: SyntaxNode): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type === 'capture_list_item' && !parent.childForFieldName('value')) return false;
  if (parent.type === 'lambda_parameter' || parent.type === 'capture_list_item')
    return parent.childForFieldName('name')?.id === node.id;
  if (parent.childrenForFieldName('bound_identifier').some((bound) => bound.id === node.id))
    return true;
  if (parent.type !== 'pattern' || parent.childCount !== 1) return false;
  // Tuple patterns in a declaration/iteration can have bare identifier leaves.
  // An expression pattern in a switch can instead refer to an existing value.
  let pattern = parent;
  while (pattern.parent?.type === 'pattern') {
    pattern = pattern.parent;
    if (pattern.namedChildren.some((c) => c.type === 'value_binding_pattern')) return true;
  }
  const owner = pattern.parent;
  return (
    (owner?.type === 'for_statement' && owner.childForFieldName('item')?.id === pattern.id) ||
    (owner?.type === 'property_declaration' && owner.childForFieldName('name')?.id === pattern.id)
  );
}

export function headerBinds(owner: SyntaxNode, name: string): boolean {
  const end =
    owner.namedChildren.find((child) => child.type === 'statements')?.startIndex ??
    owner.childForFieldName('value')?.startIndex ??
    owner.endIndex;
  return owner
    .descendantsOfType('simple_identifier')
    .some(
      (id) =>
        id.startIndex < end &&
        id.text === name &&
        declaredName(id) &&
        boundRegion(id)?.id === owner.id,
    );
}
