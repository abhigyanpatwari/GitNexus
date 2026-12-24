import type { CaptureMatch } from 'gitnexus-shared';
import { nodeToCapture, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import {
  conditionalAccessResult,
  conditionalBindingReceiver,
} from '../../utils/conditional-access.js';
import { canonicalName } from './identifiers.js';

const OPEN_PROPERTY = new Set(['virtual', 'abstract', 'override']);
const STATEMENTS = new Set(['return_statement', 'expression_statement']);
const STORAGE_OWNERS = new Set(['class_declaration', 'struct_declaration', 'record_declaration']);
const LITERALS = new Set([
  'integer_literal',
  'real_literal',
  'boolean_literal',
  'null_literal',
  'character_literal',
  'string_literal',
  'verbatim_string_literal',
  'raw_string_literal',
]);
type Lookup = (name: SyntaxNode) => SyntaxNode | undefined;

function storageOwner(node: SyntaxNode): SyntaxNode | null {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (STORAGE_OWNERS.has(parent.type)) return parent;
  }
  return null;
}

function dynamicStorage(declaration: SyntaxNode): boolean {
  if (declaration.type === 'variable_declarator') {
    const variable = declaration.parent;
    return (
      variable?.parent?.type === 'field_declaration' &&
      variable.childForFieldName('type')?.text === 'dynamic'
    );
  }
  if (
    declaration.type !== 'property_declaration' ||
    declaration.childForFieldName('type')?.text !== 'dynamic'
  )
    return false;
  if (
    declaration.namedChildren.some(
      (child) => child.type === 'modifier' && OPEN_PROPERTY.has(child.text),
    )
  )
    return false;
  const accessors = declaration.childForFieldName('accessors')?.namedChildren;
  return (
    !!accessors?.length &&
    accessors.every(
      (child) =>
        child.type === 'comment' ||
        (child.type === 'accessor_declaration' &&
          child.lastChild?.type === ';' &&
          !child.childForFieldName('body')),
    )
  );
}

function slotName(node: SyntaxNode | null): SyntaxNode | null {
  while (
    node?.type === 'parenthesized_expression' ||
    (node?.type === 'postfix_unary_expression' && node.lastChild?.type === '!')
  )
    node = node.firstNamedChild;
  if (node?.type === 'identifier') return node;
  if (
    node?.type === 'member_access_expression' &&
    node.childForFieldName('expression')?.type === 'this'
  )
    return node.childForFieldName('name');
  return null;
}

interface SlotRead {
  call: SyntaxNode;
  name: SyntaxNode;
  receiver: SyntaxNode;
}
type Effect = 'none' | 'unknown' | SlotRead;

function directRead(call: SyntaxNode, slot: string): SlotRead | undefined {
  const target = call.childForFieldName('function');
  const receiver =
    target && (target.childForFieldName('expression') ?? conditionalBindingReceiver(target));
  const name = slotName(receiver);
  return receiver && name && canonicalName(name.text) === slot
    ? { call, receiver, name }
    : undefined;
}

function firstEffect(value: SyntaxNode, slot: string, lookup: Lookup, depth = 0): Effect {
  if (depth > 32) return 'unknown';
  if (LITERALS.has(value.type)) return 'none';
  if (value.type === 'identifier') {
    const declaration = lookup(value);
    return declaration?.type === 'parameter' ||
      declaration?.parent?.parent?.type === 'local_declaration_statement'
      ? 'none'
      : 'unknown';
  }
  if (value.type === 'parenthesized_expression' && value.firstNamedChild)
    return firstEffect(value.firstNamedChild, slot, lookup, depth + 1);
  const call = conditionalAccessResult(value);
  if (call.type !== 'invocation_expression') return 'unknown';
  const direct = directRead(call, slot);
  if (direct) return direct; // C# evaluates a member's receiver before its arguments.
  const fn = call.childForFieldName('function');
  if (fn?.type !== 'identifier' || lookup(fn)?.type === 'property_declaration') return 'unknown';
  // The first argument runs before the method. Converting a preceding argument can call a user operator.
  const arg = call
    .childForFieldName('arguments')
    ?.namedChildren.find((child) => child.type === 'argument');
  const effect = arg?.lastNamedChild && firstEffect(arg.lastNamedChild, slot, lookup, depth + 1);
  return effect && effect !== 'none' ? effect : 'unknown';
}

function statementEffect(statement: SyntaxNode, slot: string, lookup: Lookup): Effect {
  if (statement.type === 'comment' || statement.type === 'empty_statement') return 'none';
  const value = statement.firstNamedChild;
  if (!value) return 'unknown';
  if (STATEMENTS.has(statement.type)) return firstEffect(value, slot, lookup);
  if (statement.type !== 'local_declaration_statement' || value.type !== 'variable_declaration')
    return 'unknown';
  for (const declarator of value.namedChildren) {
    if (declarator.type !== 'variable_declarator') continue;
    const initializer = declarator.lastNamedChild;
    if (!initializer || initializer.id === declarator.childForFieldName('name')?.id) continue;
    const effect = firstEffect(initializer, slot, lookup);
    if (effect !== 'none') return effect;
    const type = value.childForFieldName('type');
    if (
      type?.type !== 'implicit_type' &&
      !(type?.type === 'predefined_type' && LITERALS.has(initializer.type))
    )
      return 'unknown'; // A user-defined implicit conversion can change the slot.
  }
  return 'none';
}

function reachingRead(statement: SyntaxNode, slot: string, lookup: Lookup): SlotRead | undefined {
  for (let next = statement.nextNamedSibling; next; next = next.nextNamedSibling) {
    const effect = statementEffect(next, slot, lookup);
    if (effect === 'unknown') return undefined;
    if (effect !== 'none') return effect;
  }
  return undefined;
}

/** A straight-line store proves the receiver until an operation could change it. */
export function dynamicWriteBinding(
  assignment: SyntaxNode,
  lookup: Lookup,
  qualifiedReceivers: Map<number, SyntaxNode>,
): CaptureMatch[] {
  const name = slotName(assignment.childForFieldName('left'));
  const value = assignment.childForFieldName('right');
  const statement = assignment.parent;
  if (
    !name ||
    value?.type !== 'object_creation_expression' ||
    statement?.type !== 'expression_statement' ||
    statement.parent?.type !== 'block' ||
    assignment.childForFieldName('operator')?.type !== '='
  )
    return [];
  const type = value.childForFieldName('type');
  const member = lookup(name);
  if (
    !type ||
    !member ||
    !dynamicStorage(member) ||
    storageOwner(member)?.id !== storageOwner(name)?.id
  )
    return [];
  const read = reachingRead(statement, canonicalName(name.text), lookup);
  if (!read) return [];
  if (read.receiver.id !== read.name.id) qualifiedReceivers.set(read.receiver.id, read.name);
  return [
    {
      '@csharp.dynamic-store': syntheticCapture('@csharp.dynamic-store', name, 'dynamic'),
      '@type-binding.annotation': syntheticCapture('@type-binding.annotation', assignment, ''),
      '@type-binding.type': nodeToCapture('@type-binding.type', type),
      '@type-binding.name': nodeToCapture('@type-binding.name', name),
      '@type-binding.extent': syntheticCapture('@type-binding.extent', read.call, ''),
    },
  ];
}
