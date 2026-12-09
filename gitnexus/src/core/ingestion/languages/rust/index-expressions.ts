import type { SyntaxNode } from '../../utils/ast-helpers.js';

function formalType(fn: SyntaxNode, variable: string): string | undefined {
  const parameters = fn.childForFieldName('parameters')?.namedChildren;
  const formal = parameters?.find((p) => p.childForFieldName('pattern')?.text === variable);
  const type = formal?.childForFieldName('type');
  if (type?.type === 'type_identifier') return type.text;
}

function unboundedFormal(fn: SyntaxNode, variable: string): string | undefined {
  const name = formalType(fn, variable);
  if (!name || fn.namedChildren.some((child) => child.type === 'where_clause')) return;
  if (
    fn
      .childForFieldName('type_parameters')
      ?.namedChildren.some(
        (p) =>
          p.type === 'type_parameter' &&
          p.childForFieldName('name')?.text === name &&
          !p.childForFieldName('bounds'),
      ) === true
  )
    return name;
}

function safeEarlierStatement(node: SyntaxNode, variable: string): boolean {
  if (node.isExtra || node.type === 'attribute_item') return true;
  if (
    node.type === 'use_declaration' &&
    node.childForFieldName('argument')?.type === 'use_wildcard'
  )
    return true;
  const lhs = node.childForFieldName('pattern');
  return (
    node.type === 'let_declaration' &&
    lhs?.type === 'identifier' &&
    lhs.text !== variable &&
    node.childForFieldName('value')?.type === 'identifier'
  );
}

function safeEarlierStatements(child: SyntaxNode, variable: string): boolean {
  for (let prev = child.previousNamedSibling; prev; prev = prev.previousNamedSibling) {
    if (!safeEarlierStatement(prev, variable)) return false;
  }
  return true;
}

/** Rust type variables have no operations beyond their bounds. Check only a
 * function parameter that remains unshadowed up to this particular subscript. */
export function rustUnboundedIndex(node: SyntaxNode): string | undefined {
  const variable = node.text;
  for (let child = node, parent = child.parent; parent; child = parent, parent = parent.parent) {
    if (parent.type === 'function_item') return unboundedFormal(parent, variable);
    if (
      parent.type === 'closure_expression' &&
      parent.childForFieldName('parameters')?.namedChildCount
    )
      return;
    if (
      parent.type === 'match_arm' ||
      parent.type === 'for_expression' ||
      parent.type === 'if_expression'
    )
      return;
    if (parent.type === 'block' && !safeEarlierStatements(child, variable)) return;
  }
  return;
}

export function standardRustExpression(node: SyntaxNode): string | undefined {
  if (node.type === 'macro_invocation' && node.childForFieldName('macro')?.text === 'format')
    return '<standard>.format';
  if (node.type === 'generic_function' && node.childForFieldName('function')?.text === 'None')
    return '<standard>.None';
  if (
    node.type === 'unary_expression' &&
    node.firstChild?.type === '-' &&
    node.firstNamedChild?.type === 'identifier'
  )
    return '<neg>.' + node.firstNamedChild.text;
  if (node.type !== 'call_expression') return;
  let callee = node.childForFieldName('function');
  if (callee?.type === 'generic_function') callee = callee.childForFieldName('function');
  const root = /^(?:::)?(core|std)::ptr::null(?:_mut)?$/.exec(callee?.text ?? '')?.[1];
  if (root) return '<standard>.' + root + '.ptr';
}
