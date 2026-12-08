import type { SyntaxNode } from '../../utils/ast-helpers.js';

export const CONDITION_BINDING_NODE_TYPES = new Set([
  'if_statement',
  'guard_statement',
  'while_statement',
]);

/**
 * `if let x = x`, `guard var x = x` and the shorthand `if let x` unwrap the same value
 * under the same name, so an array's element type is unchanged. The condition list is
 * flat: `bound_identifier`, then `=` and the initializer, or the next `,` / `{` / `else`;
 * a `: Type` annotation counts as another binding.
 */
export function isSameNameOptionalBinding(bound: SyntaxNode): boolean {
  if (bound.parent === null || !CONDITION_BINDING_NODE_TYPES.has(bound.parent.type)) return false;
  const previous = bound.previousSibling;
  if (previous?.type !== 'value_binding_pattern' || previous.previousSibling?.type === 'case')
    return false;
  const next = bound.nextSibling;
  if (next?.type === '=') {
    const initializer = next.nextSibling;
    return initializer?.type === 'simple_identifier' && initializer.text === bound.text;
  }
  // Shorthand: nothing but `,` / `{` / `else` follows. A typed binding may change the type.
  return next?.type === ',' || next?.type === '{' || next?.type === 'else';
}

/** The last condition binder of `name` in an if/guard/while statement. */
export function binderNamed(stmt: SyntaxNode, name: string): SyntaxNode | undefined {
  return stmt
    .childrenForFieldName('bound_identifier')
    .filter((id) => id.text === name)
    .at(-1);
}

/** The condition binder of `name` that `node` sees from its own position: a later
 * condition of the same statement, or the successful arm of an if/while. A guard's
 * continuation is a following statement of its block, which the caller scans. */
export function conditionBinderOf(node: SyntaxNode, name: string): SyntaxNode | undefined {
  const parent = node.parent;
  if (!parent || !CONDITION_BINDING_NODE_TYPES.has(parent.type)) return undefined;
  if (node.type === 'statements') {
    const arm = parent.namedChildren.find((c) => c.type === 'statements');
    return parent.type !== 'guard_statement' && arm?.id === node.id
      ? binderNamed(parent, name)
      : undefined;
  }
  const end = parent.children.find((child) => child.type === '{' || child.type === 'else');
  if (!end || node.startIndex >= end.startIndex) return undefined;
  return parent
    .childrenForFieldName('bound_identifier')
    .filter(
      (bound) =>
        bound.text === name &&
        parent.children.some(
          (child) =>
            child.type === ',' &&
            child.startIndex >= bound.endIndex &&
            child.endIndex <= node.startIndex,
        ),
    )
    .at(-1);
}
