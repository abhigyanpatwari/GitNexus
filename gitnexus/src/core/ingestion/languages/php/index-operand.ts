import type { SyntaxNode } from '../../utils/ast-helpers.js';

const RECEIVER_EXPRESSIONS = new Set([
  'subscript_expression',
  'parenthesized_expression',
  'member_call_expression',
  'nullsafe_member_call_expression',
  'member_access_expression',
]);

/** Other expressions in the statement may call user code or rebind either variable. */
function leadingStatement(node: SyntaxNode): SyntaxNode | undefined {
  for (let parent = node.parent; parent?.firstNamedChild?.id === node.id; parent = node.parent) {
    if (parent.type === 'return_statement' || parent.type === 'expression_statement') return parent;
    if (!RECEIVER_EXPRESSIONS.has(parent.type)) return undefined;
    node = parent;
  }
  return undefined;
}

function entryParameterType(name: string, statement?: SyntaxNode): string | undefined {
  const block = statement?.parent;
  if (!statement || block?.firstNamedChild?.id !== statement.id) return undefined;
  const fn = block.parent;
  if (fn?.childForFieldName('body')?.id !== block.id) return undefined;
  const param = fn
    .childForFieldName('parameters')
    ?.namedChildren.find(
      (p) => p.type === 'simple_parameter' && p.childForFieldName('name')?.text === name,
    );
  const type = param?.childForFieldName('type');
  return type?.type === 'named_type' ? 'object' : type?.text.toLowerCase();
}

/** A literal assigned by the immediately preceding statement still denotes a native array. */
function arrayDisplay(value: SyntaxNode, statement?: SyntaxNode): SyntaxNode | undefined {
  if (value.type === 'array_creation_expression') return value;
  if (value.type !== 'variable_name') return undefined;
  const previous = statement?.previousNamedSibling;
  if (previous?.type !== 'expression_statement') return undefined;
  const assignment = previous.firstNamedChild;
  if (
    assignment?.type !== 'assignment_expression' ||
    assignment.childForFieldName('left')?.text !== value.text
  )
    return undefined;
  const right = assignment.childForFieldName('right');
  return right?.type === 'array_creation_expression' ? right : undefined;
}

function isNativeArray(value: SyntaxNode, statement?: SyntaxNode): boolean {
  if (arrayDisplay(value, statement)) return true;
  if (value.type === 'variable_name') return entryParameterType(value.text, statement) === 'array';
  const base = value.firstNamedChild;
  if (value.type !== 'subscript_expression' || !base || value.lastNamedChild?.type !== 'integer')
    return false;
  const outer = arrayDisplay(base, statement);
  // A native array parameter can contain ArrayAccess objects. A display of
  // nested native arrays proves the selected value cannot be such an object.
  return (
    outer !== undefined &&
    outer.namedChildren.every(
      (entry) =>
        entry.type === 'array_element_initializer' &&
        entry.lastNamedChild?.type === 'array_creation_expression',
    )
  );
}

const SCALAR_LITERALS = new Set(['integer', 'float', 'boolean', 'null', 'string']);

/** A display of literals, however deeply nested, runs no user code. */
function literalDisplay(node: SyntaxNode): boolean {
  if (node.type !== 'array_creation_expression') return false;
  return node.namedChildren.every(
    (entry) =>
      entry.type === 'array_element_initializer' &&
      entry.namedChildren.every(
        (child) => SCALAR_LITERALS.has(child.type) || literalDisplay(child),
      ),
  );
}

/** Evaluating a key expression can replace the receiver before PHP reads the offset. */
function invalidNativeKey(key: SyntaxNode, statement?: SyntaxNode): boolean {
  while (key.type === 'parenthesized_expression' && key.namedChildCount === 1)
    key = key.firstNamedChild;
  // Constructing a closure does not execute its body or rebind the receiver.
  if (key.type === 'arrow_function' || key.type === 'anonymous_function') return true;
  if (key.type === 'variable_name') {
    const type = entryParameterType(key.text, statement);
    return type === 'array' || type === 'object';
  }
  if (key.type === 'object_creation_expression')
    return /^new\s+\\stdClass\s*(?:\(\s*\))?$/i.test(key.text);
  return literalDisplay(key);
}

export function phpSubscriptSelectsElement(subscript: SyntaxNode): boolean {
  const base = subscript.firstNamedChild;
  const key = subscript.lastNamedChild;
  if (!base || !key || base.id === key.id) return true;
  const statement = leadingStatement(subscript);
  return !invalidNativeKey(key, statement) || !isNativeArray(base, statement);
}
