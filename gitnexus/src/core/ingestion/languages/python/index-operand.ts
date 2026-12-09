import type { IndexOperand } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

import { namedPythonSequenceKey } from './index-declarations.js';
import { pythonMemberDisplays } from './index-displays.js';
type MemberDisplay = ReturnType<typeof pythonMemberDisplays>;

const NON_SEQUENCE_KEYS = new Set([
  'none',
  'ellipsis',
  'list',
  'dictionary',
  'set',
  'tuple',
  'slice',
  'string',
  'concatenated_string',
  'lambda',
  'list_comprehension',
  'set_comprehension',
  'dictionary_comprehension',
  'generator_expression',
]);

const SEQUENCE_DISPLAYS = new Set(['list', 'tuple']);
const UNHASHABLE_DISPLAYS = new Set([
  'list',
  'set',
  'dictionary',
  'list_comprehension',
  'set_comprehension',
  'dictionary_comprehension',
]);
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

function immediateAssignment(subscript: SyntaxNode): SyntaxNode | undefined {
  const previous = receiverStatement(subscript)?.previousNamedSibling;
  if (previous?.type !== 'expression_statement') return;
  const assignment = previous.firstNamedChild;
  if (assignment?.type === 'assignment') return assignment;
}

function precedingAssignment(subscript: SyntaxNode, name: string): SyntaxNode | undefined {
  const assignment = immediateAssignment(subscript);
  const left = assignment?.childForFieldName('left');
  if (left?.type === 'identifier' && left.text === name)
    return assignment.childForFieldName('right') ?? undefined;
}

function constructedMember(
  subscript: SyntaxNode,
  displays?: MemberDisplay,
): SyntaxNode | undefined {
  if (!displays) return;
  const receiver = subscript.childForFieldName('value');
  if (receiver?.type !== 'attribute' && receiver?.type !== 'call') return;
  const assignment = immediateAssignment(subscript);
  if (assignment) return displays(receiver, assignment);
}

function precedingSequenceDisplay(subscript: SyntaxNode, name: string): SyntaxNode | undefined {
  const value = precedingAssignment(subscript, name);
  return SEQUENCE_DISPLAYS.has(value?.type) ? value : undefined;
}

function unhashableDisplay(key: SyntaxNode): boolean {
  if (UNHASHABLE_DISPLAYS.has(key.type)) return true;
  return (
    (key.type === 'tuple' || key.type === 'parenthesized_expression') &&
    key.namedChildren.some(unhashableDisplay)
  );
}

function rejectsDictionaryKey(subscript: SyntaxNode, displays?: MemberDisplay): boolean {
  if (!subscript.childrenForFieldName('subscript').some(unhashableDisplay)) return false;
  const receiver = constructedMember(subscript, displays) ?? subscript.childForFieldName('value');
  const display =
    receiver?.type === 'identifier' ? precedingAssignment(subscript, receiver.text) : receiver;
  return display?.type === 'dictionary' || display?.type === 'dictionary_comprehension';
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
function concreteSequenceReceiver(
  subscript: SyntaxNode,
  displays?: MemberDisplay,
): SyntaxNode | undefined {
  const receiver = constructedMember(subscript, displays) ?? subscript.childForFieldName('value');
  if (SEQUENCE_DISPLAYS.has(receiver?.type)) return receiver;
  if (receiver?.type === 'identifier') return precedingSequenceDisplay(subscript, receiver.text);
  if (receiver?.type === 'subscript') return nestedSequenceDisplay(receiver);
}

function invalidSequenceKey(key: SyntaxNode): boolean {
  if (key.type === 'unary_operator') {
    const sign = key.firstChild?.text;
    const value = key.childForFieldName('argument');
    return (sign === '-' || sign === '+') && value !== null && nonIntegralNumber(value);
  }
  return NON_SEQUENCE_KEYS.has(key.type) || nonIntegralNumber(key);
}

function nonIntegralNumber(node: SyntaxNode): boolean {
  return node.type === 'float' || (node.type === 'integer' && /j$/i.test(node.text));
}

export function pythonSubscriptSelectsElement(
  subscript: SyntaxNode,
  displays?: MemberDisplay,
): boolean | IndexOperand {
  let key = subscript.childForFieldName('subscript');
  while (key?.type === 'parenthesized_expression')
    key = key.namedChildren.find((child) => !child.isExtra) ?? null;
  if (key === null) return true;
  // A comma constructs a tuple key, even with one item. A slice returns a
  // sequence, so a member of its element cannot be attributed to that slice.
  if (rejectsDictionaryKey(subscript, displays)) return { kind: 'rejected' };
  const tupleKey = subscript.children.some((child) => child.type === ',');
  if (!tupleKey && !invalidSequenceKey(key)) {
    const named = namedPythonSequenceKey(key);
    return named && concreteSequenceReceiver(subscript, displays) ? named : true;
  }
  if (!concreteSequenceReceiver(subscript, displays)) return true;
  if (!tupleKey && key.type === 'slice') return false;
  return { kind: 'rejected' };
}

export function pythonIndexOperandForFile(
  root: SyntaxNode,
): (subscript: SyntaxNode) => boolean | IndexOperand {
  const displays = pythonMemberDisplays(root);
  return (subscript) => pythonSubscriptSelectsElement(subscript, displays);
}
