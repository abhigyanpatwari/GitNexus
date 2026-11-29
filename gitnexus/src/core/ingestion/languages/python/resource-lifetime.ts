import type { Range } from 'gitnexus-shared';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import type { ResourceLifetime } from '../../resource-lifetime.js';

export interface PythonResourceLifetime extends ResourceLifetime {
  ownerName: string;
  ownerLine: number;
  closeCall?: {
    readonly acquisitionRange: Range;
    readonly range: Range;
    readonly awaited: boolean;
    readonly method: string;
  };
}

export type PythonCleanupDeclaration =
  | { kind: 'class'; range: Range; hasBase: boolean; members: readonly string[] }
  | { kind: 'factory'; range: Range; constructs: Range }
  | { kind: 'method'; range: Range; execution: 'immediate' | 'coroutine'; closedField: string };

const range = (node: SyntaxNode): Range => syntheticCapture('', node, '').range;

function bodyStatements(node: SyntaxNode): SyntaxNode[] {
  const body = statements(node.childForFieldName('body'));
  if (body[0]?.type === 'expression_statement' && body[0].firstNamedChild?.type === 'string')
    body.shift();
  return body;
}

/** Inspect a direct assignment to the receiver without evaluating user code. */
function instanceWrite(statement: SyntaxNode, receiver: string | undefined) {
  const assignment = statement.type === 'expression_statement' ? statement.firstNamedChild : null;
  if (assignment?.type !== 'assignment') return;
  const left = assignment.childForFieldName('left');
  const value = assignment.childForFieldName('right');
  if (
    left?.type !== 'attribute' ||
    left.childForFieldName('object')?.text !== receiver ||
    !value ||
    !['true', 'false', 'none', 'integer', 'string'].includes(value.type)
  )
    return;
  return { field: left.childForFieldName('attribute')?.text, value: value.type };
}

const unsafeMembers = new Set([
  '__new__',
  '__getattribute__',
  '__getattr__',
  '__setattr__',
  '__init_subclass__',
  '__delattr__',
]);

/** `__init__` may only assign literals to ordinary fields of its receiver. */
function initWritesOnlyFields(init: SyntaxNode): boolean {
  const receiver = init.childForFieldName('parameters')?.firstNamedChild?.text;
  for (const statement of bodyStatements(init)) {
    if (statement.type === 'pass_statement') continue;
    const write = instanceWrite(statement, receiver);
    if (!write?.field || ['close', 'aclose', '__class__', '__dict__'].includes(write.field))
      return false;
  }
  return true;
}

/** Member names of a class whose body only defines plain methods, or
 * undefined when a member can change how instances dispatch. */
function plainMethodNames(node: SyntaxNode): Set<string> | undefined {
  const members = new Set<string>();
  for (const child of bodyStatements(node)) {
    if (child.type === 'pass_statement') continue;
    if (child.type !== 'function_definition') return;
    const name = child.childForFieldName('name')?.text;
    if (!name || members.has(name) || unsafeMembers.has(name)) return;
    members.add(name);
    if (name === '__init__' && !initWritesOnlyFields(child)) return;
  }
  return members;
}

function classDeclaration(node: SyntaxNode): PythonCleanupDeclaration | undefined {
  const bases = statements(node.childForFieldName('superclasses'));
  if (bases.length > 1 || bases.some((base) => base.type !== 'identifier')) return;
  const members = plainMethodNames(node);
  if (!members) return;
  return {
    kind: 'class',
    range: range(node),
    hasBase: bases.length === 1,
    members: [...members].filter((name) => name === 'close' || name === 'aclose'),
  };
}

/** A cleanup method whose only statement sets `closed` or `_closed` to True. */
function closeMethodDeclaration(
  node: SyntaxNode,
  statement: SyntaxNode,
): PythonCleanupDeclaration | undefined {
  const parameters = statements(node.childForFieldName('parameters'));
  if (parameters.length !== 1 || parameters[0]?.type !== 'identifier') return;
  const write = instanceWrite(statement, parameters[0].text);
  if (write?.value !== 'true' || (write.field !== 'closed' && write.field !== '_closed')) return;
  return {
    kind: 'method',
    range: range(node),
    execution: node.firstChild?.type === 'async' ? 'coroutine' : 'immediate',
    closedField: write.field,
  };
}

/** A synchronous function whose only statement returns a call of a plain name. */
function factoryDeclaration(
  node: SyntaxNode,
  statement: SyntaxNode,
): PythonCleanupDeclaration | undefined {
  const returned = statement.type === 'return_statement' ? statement.firstNamedChild : null;
  if (
    node.firstChild?.type !== 'async' &&
    returned?.type === 'call' &&
    returned.childForFieldName('function')?.type === 'identifier'
  ) {
    return { kind: 'factory', range: range(node), constructs: range(returned) };
  }
}

/** Retain declarations by source identity. The caller still has to resolve the
 * acquisition, the returned constructor, and dispatch on the resulting class. */
export function pythonCleanupDeclaration(node: SyntaxNode): PythonCleanupDeclaration | undefined {
  if (node.hasError || node.parent?.type === 'decorated_definition') return;
  if (node.type === 'class_definition') return classDeclaration(node);
  if (node.type !== 'function_definition') return;
  const name = node.childForFieldName('name')?.text;
  const body = bodyStatements(node);
  if (body.length !== 1) return;
  if (name === 'close' || name === 'aclose') return closeMethodDeclaration(node, body[0]);
  return factoryDeclaration(node, body[0]);
}

const statements = (node: SyntaxNode | null) =>
  node?.namedChildren.filter((child) => child.type !== 'comment') ?? [];

const site = (node: SyntaxNode) => ({
  startLine: node.startPosition.row,
  endLine: node.endPosition.row,
});

function yieldsBinding(block: SyntaxNode | null, name: string): boolean {
  const body = statements(block);
  const yielded = body[0]?.firstNamedChild;
  const value = yielded?.firstNamedChild;
  return (
    body.length === 1 &&
    yielded?.type === 'yield' &&
    yielded.firstChild?.type === 'yield' &&
    yielded.childCount === 2 &&
    value?.type === 'identifier' &&
    value.text === name
  );
}

function cleanupCall(
  statement: SyntaxNode | undefined,
  name: string,
): { call: SyntaxNode; awaited: boolean; method: string } | undefined {
  if (statement?.type !== 'expression_statement') return;
  const expression = statement.firstNamedChild;
  const awaited = expression?.type === 'await';
  const call = awaited ? expression.firstNamedChild : expression;
  if (call?.type !== 'call' || call.childForFieldName('arguments')?.namedChildCount !== 0) return;
  const method = call.childForFieldName('function');
  if (method?.type !== 'attribute') return;
  const object = method.childForFieldName('object');
  const attribute = method.childForFieldName('attribute')?.text;
  if (
    object?.type === 'identifier' &&
    object.text === name &&
    (attribute === 'close' || attribute === 'aclose')
  )
    return { call, awaited, method: attribute };
}

type LifetimeOwner = Pick<PythonResourceLifetime, 'ownerName' | 'ownerLine'>;

/** `with factory() as binding: yield binding` with a single context item. */
function contextManagerLifetime(
  owner: LifetimeOwner,
  scope: SyntaxNode,
): PythonResourceLifetime | undefined {
  const clause = scope.firstNamedChild;
  if (clause?.type !== 'with_clause' || clause.namedChildCount !== 1) return;
  const item = clause.firstNamedChild?.childForFieldName('value');
  if (item?.type !== 'as_pattern' || item.firstNamedChild?.type !== 'call') return;
  const binding = item.childForFieldName('alias')?.firstNamedChild;
  if (
    binding?.type !== 'identifier' ||
    !yieldsBinding(scope.childForFieldName('body'), binding.text)
  )
    return;
  const manager = item.firstNamedChild;
  const factory = manager.childForFieldName('function');
  const name = factory?.type === 'attribute' ? factory.childForFieldName('attribute') : factory;
  if (name?.type !== 'identifier') return;
  return {
    ...owner,
    name: name.text,
    acquisition: site(manager),
    cleanup: site(scope),
    cleanupKind: 'context-manager exit',
  };
}

/** `binding = call()` then `try: yield binding` with a lone close in `finally`. */
function explicitCloseLifetime(
  owner: LifetimeOwner,
  body: readonly SyntaxNode[],
): PythonResourceLifetime | undefined {
  if (
    body.length !== 2 ||
    body[0].type !== 'expression_statement' ||
    body[1].type !== 'try_statement'
  )
    return;
  const assignment = body[0].firstNamedChild;
  const acquired = assignment?.type === 'assignment' ? assignment.childForFieldName('right') : null;
  if (!assignment || acquired?.type !== 'call') return;
  const binding = assignment.childForFieldName('left');
  const guarded = statements(body[1]);
  if (
    binding?.type !== 'identifier' ||
    guarded.length !== 2 ||
    guarded[1].type !== 'finally_clause' ||
    !yieldsBinding(guarded[0], binding.text)
  )
    return;
  const teardown = statements(guarded[1].lastNamedChild);
  const close = teardown.length === 1 ? cleanupCall(teardown[0], binding.text) : undefined;
  if (!close) return;
  return {
    ...owner,
    name: binding.text,
    acquisition: site(assignment),
    cleanup: site(close.call),
    cleanupKind: 'explicit close',
    closeCall: {
      acquisitionRange: range(acquired),
      range: range(close.call),
      awaited: close.awaited,
      method: close.method,
    },
  };
}

/** Prove only straight-line generator patterns. A method name alone cannot prove ownership. */
export function pythonResourceLifetime(fn: SyntaxNode): PythonResourceLifetime | undefined {
  const ownerName = fn.childForFieldName('name')?.text;
  if (!ownerName || fn.hasError) return;
  const body = bodyStatements(fn);
  const owner = { ownerName, ownerLine: fn.startPosition.row };
  if (body.length === 1 && body[0].type === 'with_statement')
    return contextManagerLifetime(owner, body[0]);
  return explicitCloseLifetime(owner, body);
}
