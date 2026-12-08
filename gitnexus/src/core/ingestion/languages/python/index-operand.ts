import type { IndexOperand } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

const NON_SEQUENCE_KEYS = new Set([
  'float',
  'none',
  'ellipsis',
  'list',
  'dictionary',
  'set',
  'tuple',
  'slice',
]);

const SEQUENCE_DISPLAYS = new Set(['list', 'tuple']);
const LEADING_EXPRESSIONS = new Set(['attribute', 'call', 'parenthesized_expression', 'subscript']);

/** Get the statement only if evaluation begins with this receiver expression. */
function receiverStatement(subscript: SyntaxNode): SyntaxNode | undefined {
  let expression = subscript;
  let parent = expression.parent;
  while (parent !== null && parent.firstNamedChild?.id === expression.id) {
    if (parent.type === 'return_statement' || parent.type === 'expression_statement') return parent;
    if (!LEADING_EXPRESSIONS.has(parent.type)) break;
    expression = parent;
    parent = expression.parent;
  }
  return undefined;
}

function precedingSequenceDisplay(subscript: SyntaxNode, name: string): SyntaxNode | undefined {
  // A later assignment or call can replace the value. Only use an assignment
  // immediately preceding the statement which starts with this subscript.
  const previous = receiverStatement(subscript)?.previousNamedSibling;
  if (previous?.type !== 'expression_statement') return undefined;
  const assignment = previous.firstNamedChild;
  if (assignment?.type !== 'assignment') return undefined;
  const left = assignment.childForFieldName('left');
  const value = assignment.childForFieldName('right');
  if (left?.type === 'identifier' && left.text === name && SEQUENCE_DISPLAYS.has(value?.type)) {
    return value;
  }
}

/** A literal position in a concrete display can itself hold a concrete list
 * or tuple. A starred entry changes positions and can run arbitrary code. */
function nestedSequenceDisplay(subscript: SyntaxNode): SyntaxNode | undefined {
  const index = subscript.childForFieldName('subscript');
  if (index?.type !== 'integer' || !/^\d+$/.test(index.text)) return undefined;
  if (subscript.children.some((child) => child.type === ',')) return undefined;
  const sequence = concreteSequenceReceiver(subscript);
  if (!sequence || sequence.namedChildren.some((entry) => entry.type === 'list_splat')) {
    return undefined;
  }
  const element = sequence.namedChildren.filter((entry) => !entry.isExtra)[Number(index.text)];
  return SEQUENCE_DISPLAYS.has(element?.type) ? element : undefined;
}

/** A concrete list or tuple display cannot override __getitem__. An annotation can. */
function concreteSequenceReceiver(subscript: SyntaxNode): SyntaxNode | undefined {
  const receiver = subscript.childForFieldName('value');
  if (SEQUENCE_DISPLAYS.has(receiver?.type)) return receiver;
  if (receiver?.type === 'identifier') return precedingSequenceDisplay(subscript, receiver.text);
  if (receiver?.type === 'subscript') return nestedSequenceDisplay(receiver);
}

// A plain literal is an exact built-in value. Formatting it yields a plain str.
const EXACT_FORMAT_VALUES = new Set(['integer', 'float', 'true', 'false', 'none']);

function plainFormattedString(key: SyntaxNode): boolean {
  const parts = key.namedChildren.filter(
    (child) => child.type !== 'string_start' && child.type !== 'string_end',
  );
  // CPython can preserve a str subclass returned by __format__ for one field.
  // Joining it with literal text or another field constructs a plain str.
  if (parts.length !== 1 || parts[0].type !== 'interpolation') return true;
  const expression = parts[0].childForFieldName('expression');
  if (expression?.type === 'string')
    return !expression.namedChildren.some((child) => child.type === 'interpolation');
  return EXACT_FORMAT_VALUES.has(expression?.type ?? '');
}

function invalidSequenceKey(key: SyntaxNode): boolean {
  if (key.type === 'unary_operator' && key.childForFieldName('argument')?.type === 'float') {
    const sign = key.firstChild?.text;
    return sign === '-' || sign === '+';
  }
  if (key.type === 'string') return plainFormattedString(key);
  return NON_SEQUENCE_KEYS.has(key.type);
}

export function pythonSubscriptSelectsElement(subscript: SyntaxNode): boolean | IndexOperand {
  const key = subscript.childForFieldName('subscript');
  if (key === null) return true;
  // A comma constructs a tuple key, even with one item. A slice returns a
  // sequence, so a member of its element cannot be attributed to that slice.
  const tupleKey = subscript.children.some((child) => child.type === ',');
  if (!tupleKey && !invalidSequenceKey(key)) return true;
  if (!concreteSequenceReceiver(subscript)) return true;
  if (!tupleKey && key.type === 'slice') return false;
  return { kind: 'rejected' };
}
