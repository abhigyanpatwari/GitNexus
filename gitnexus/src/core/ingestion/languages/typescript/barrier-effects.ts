import type { BarrierEffects, BarrierWrite } from '../../taint/value-refinement.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

interface Operands {
  resolve(node: SyntaxNode): number;
  key(node: SyntaxNode): string | undefined;
  opaque(node: SyntaxNode): boolean;
  external(node: SyntaxNode): boolean;
}

type Target = Omit<BarrierWrite, 'end'>;
const wrappers = new Set([
  'parenthesized_expression',
  'non_null_expression',
  'as_expression',
  'satisfies_expression',
]);

function unwrap(node: SyntaxNode | null): SyntaxNode | null {
  while (node && wrappers.has(node.type))
    node = node.namedChildren.find((c) => c.type !== 'comment') ?? null;
  return node;
}

function isMember(node: SyntaxNode): boolean {
  return node.type === 'member_expression' || node.type === 'subscript_expression';
}

/** The first slot off the binding. An unknown subscript may select any slot. */
function targetOf(node: SyntaxNode | null, operands: Operands): Target | undefined {
  let root = unwrap(node);
  let property: string | undefined;
  while (root && isMember(root)) {
    const key = root.childForFieldName('property') ?? root.childForFieldName('index');
    property =
      key && (root.type === 'member_expression' || key.type === 'string')
        ? operands.key(key)
        : undefined;
    root = unwrap(root.childForFieldName('object'));
  }
  if (root?.type !== 'identifier') return undefined;
  const binding = operands.resolve(root);
  return property === undefined ? { binding } : { binding, property };
}

function assignedMembers(node: SyntaxNode | null, add: (node: SyntaxNode) => void): void {
  const target = unwrap(node);
  if (!target) return;
  if (isMember(target)) add(target);
  else if (
    target.type === 'array_pattern' ||
    target.type === 'object_pattern' ||
    target.type === 'rest_pattern'
  ) {
    for (const child of target.namedChildren) assignedMembers(child, add);
  } else if (target.type === 'pair_pattern')
    assignedMembers(target.childForFieldName('value'), add);
  else if (target.type === 'assignment_pattern')
    assignedMembers(target.childForFieldName('left'), add);
}

function callArguments(node: SyntaxNode): SyntaxNode[] {
  return (
    node.childForFieldName('arguments')?.namedChildren.filter((c) => c.type !== 'comment') ?? []
  );
}

function simpleCondition(statement: SyntaxNode): boolean {
  let test = unwrap(statement);
  while (test?.type === 'unary_expression' && test.childForFieldName('operator')?.type === '!') {
    test = unwrap(test.childForFieldName('argument'));
  }
  if (test?.type !== 'call_expression') return false;
  const args = callArguments(test);
  if (args.length !== 1) return false;
  const arg = args[0];
  return (
    arg.type === 'identifier' ||
    (arg.type === 'member_expression' && arg.childForFieldName('object')?.type === 'identifier')
  );
}

/** A spread literal supplies its elements in positional order. */
function* argumentsInOrder(args: SyntaxNode[]): Generator<SyntaxNode> {
  for (const arg of args) {
    const inner = arg.type === 'spread_element' ? unwrap(arg.namedChild(0)) : null;
    if (inner?.type === 'array') yield* argumentsInOrder(inner.namedChildren);
    else yield arg;
  }
}

type RecordWrite = (target: SyntaxNode, property?: string) => void;

function assignedKeys(source: SyntaxNode, operands: Operands): string[] | undefined {
  if (source.type !== 'object') return undefined;
  const keys: string[] = [];
  for (const entry of source.namedChildren) {
    if (entry.type === 'comment') continue;
    const key = entry.childForFieldName('key');
    const name = key && operands.key(key);
    if (entry.type !== 'pair' || !name) return undefined;
    keys.push(name);
  }
  return keys;
}

function assignWrites(args: Generator<SyntaxNode>, operands: Operands, add: RecordWrite): void {
  const target = unwrap(args.next().value ?? null);
  if (!target) return;
  for (const source of args) {
    const keys = target.type === 'identifier' && assignedKeys(source, operands);
    if (!keys) {
      add(target);
      return;
    }
    for (const property of keys) add(target, property);
  }
}

function callWrites(node: SyntaxNode, operands: Operands, add: RecordWrite): void {
  const callee = unwrap(
    node.childForFieldName('function') ?? node.childForFieldName('constructor'),
  );
  const receiver = callee && unwrap(callee.childForFieldName('object'));
  const args = argumentsInOrder(callArguments(node));
  if (
    callee &&
    receiver &&
    receiver.type === 'identifier' &&
    receiver.text === 'Object' &&
    operands.external(receiver)
  ) {
    const method = callee.childForFieldName('property')?.text;
    if (method === 'freeze') return;
    if (method === 'assign') {
      assignWrites(args, operands, add);
      return;
    }
  }
  if (receiver) add(receiver);
  for (const arg of args) {
    const value = unwrap(arg);
    // Passing a member value or a fresh container does not pass its owning slot.
    if (value?.type === 'identifier') add(value);
  }
}

/** Collect operand identities while the statement AST and lexical binding table are available. */
export function readBarrierEffects(
  statement: SyntaxNode,
  operands: Operands,
): BarrierEffects | undefined {
  const aliases: [number, number][] = [];
  const writes: BarrierWrite[] = [];
  function visit(node: SyntaxNode): void {
    if (operands.opaque(node)) return;
    const add: RecordWrite = (target, property) => {
      const ref = targetOf(target, operands);
      if (ref)
        writes.push({ ...ref, ...(property !== undefined && { property }), end: node.endIndex });
    };
    /** One binding or assignment: an identifier-to-identifier copy is an alias. */
    const assignment = (left: SyntaxNode | null, right: SyntaxNode | null): void => {
      const lhs = unwrap(left);
      const rhs = unwrap(right);
      if (lhs?.type === 'identifier' && rhs?.type === 'identifier') {
        aliases.push([operands.resolve(lhs), operands.resolve(rhs)]);
      }
      assignedMembers(lhs, add);
    };
    switch (node.type) {
      case 'variable_declarator':
        assignment(node.childForFieldName('name'), node.childForFieldName('value'));
        break;
      case 'assignment_expression':
        assignment(node.childForFieldName('left'), node.childForFieldName('right'));
        break;
      case 'augmented_assignment_expression':
        assignedMembers(node.childForFieldName('left'), add);
        break;
      case 'update_expression':
        assignedMembers(node.childForFieldName('argument'), add);
        break;
      case 'unary_expression':
        if (node.childForFieldName('operator')?.type === 'delete')
          assignedMembers(node.childForFieldName('argument'), add);
        break;
      case 'call_expression':
      case 'new_expression':
        callWrites(node, operands, add);
        break;
      case 'for_in_statement': {
        // Only the header belongs to this CFG statement. Body effects have their own blocks.
        const left = node.childForFieldName('left');
        const right = node.childForFieldName('right');
        assignedMembers(left, add);
        if (left) visit(left);
        if (right) visit(right);
        return;
      }
    }
    for (const child of node.namedChildren) visit(child);
  }
  visit(statement);
  const condition = simpleCondition(statement);
  if (!condition && !aliases.length && !writes.length) return undefined;
  return {
    ...(condition ? { simpleCondition: true } : {}),
    ...(aliases.length ? { aliases } : {}),
    ...(writes.length ? { writes } : {}),
  };
}
