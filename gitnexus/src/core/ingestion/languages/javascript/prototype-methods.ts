import type { CaptureMatch } from 'gitnexus-shared';
import {
  prototypeAssignmentOwnerName,
  sourceRangeKey,
  syntheticCapture,
  nodeToCapture,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import type { NamedTree } from '../../utils/named-tree.js';
import type { ReceiverFacts } from '../typescript/awaited.js';
import { returnAfterConst } from '../typescript/default-factory.js';
import {
  canonicalTypeScriptName,
  isSymbolShadowed,
  methodPropertyName,
  qualifiedHeritageName,
} from '../typescript/identifiers.js';

function freshInvocation(created: SyntaxNode) {
  const parent = created.parent;
  if (parent?.childForFieldName('object')?.id === created.id)
    return parent.parent?.childForFieldName('function')?.id === parent.id
      ? parent.parent
      : undefined;
  if (parent?.type !== 'variable_declarator' || parent.parent?.firstNamedChild?.id !== parent.id)
    return;
  const pair = returnAfterConst(parent.parent?.parent ?? null);
  if (pair?.initializer.id !== created.id || pair.returned.type !== 'call_expression') return;
  const method = pair.returned.childForFieldName('function');
  const receiver = method?.childForFieldName('object');
  if (receiver?.type === 'identifier' && canonicalTypeScriptName(receiver.text) === pair.local)
    return pair.returned;
}

/** A plain constructor with no initializers cannot return a different
 * object or hide an installed method behind an own property. */
function emptyConstructor(node: SyntaxNode) {
  const fn = node.type === 'variable_declarator' ? node.childForFieldName('value') : node;
  if (
    (fn?.type === 'function_declaration' || fn?.type === 'function_expression') &&
    fn.firstChild?.type === 'function' &&
    fn.childForFieldName('body')?.namedChildCount === 0 &&
    fn.childForFieldName('parameters')?.namedChildren.every((param) => param.type === 'identifier')
  )
    return fn;
}

function position(node: SyntaxNode) {
  return sourceRangeKey(syntheticCapture('', node, '').range);
}

function namedInstallationOwner(left: SyntaxNode) {
  const receiver = left.childForFieldName('object');
  const path = receiver && qualifiedHeritageName(receiver);
  if (!path) return;
  const [owner, part, extra] = path.split('.');
  if (part === 'prototype' && !extra) return owner;
}

function memberKey(access: SyntaxNode | null) {
  return access?.childForFieldName('property') ?? access?.childForFieldName('index');
}

function keyName(key: SyntaxNode) {
  return key.type === 'property_identifier'
    ? canonicalTypeScriptName(key.text)
    : methodPropertyName(key);
}

function installation(statement: SyntaxNode) {
  if (statement.type !== 'expression_statement') return;
  const assignment = statement.firstNamedChild;
  if (assignment?.type !== 'assignment_expression') return;
  const left = assignment.childForFieldName('left');
  const property = memberKey(left);
  const value = assignment.childForFieldName('right');
  if (!left || !property || !value) return;
  const name = keyName(property);
  if (!name) return;
  const owner =
    value.type === 'identifier'
      ? namedInstallationOwner(left)
      : prototypeAssignmentOwnerName(assignment, canonicalTypeScriptName);
  if (!owner) return;
  return { assignment, property, name, value, key: canonicalTypeScriptName(owner) + '.' + name };
}

type Installation = NonNullable<ReturnType<typeof installation>>;

function prototypeDeclarations(root: SyntaxNode, out: CaptureMatch[]) {
  const owners = new Map<string, SyntaxNode>();
  const methods = new Map<string, Installation | undefined>();
  const allowed = new Set<number>();
  function registerOwner(binding: SyntaxNode) {
    const fn = emptyConstructor(binding);
    const name = fn && binding.childForFieldName('name');
    if (fn && name?.type === 'identifier') {
      owners.set(canonicalTypeScriptName(name.text), fn);
      allowed.add(name.startIndex);
    }
  }
  for (const statement of root.namedChildren) {
    const node =
      statement.type === 'export_statement'
        ? statement.childForFieldName('declaration')
        : statement;
    if (node?.type === 'lexical_declaration' || node?.type === 'variable_declaration') {
      for (const binding of node.namedChildren) registerOwner(binding);
    } else if (node?.type === 'function_declaration') registerOwner(node);
    const method = installation(statement);
    if (!method) continue;
    if (method.value.type !== 'identifier') emitMethodBody(out, method);
    methods.set(method.key, methods.has(method.key) ? undefined : method);
    allowed.add(method.assignment.startIndex);
  }
  return { owners, methods, allowed };
}

/** The assigned body owns its references even when dispatch is unproven. */
function emitMethodBody(out: CaptureMatch[], { value, property, name, key }: Installation) {
  if (name === '__proto__') return;
  out.push({
    '@declaration.method': syntheticCapture('@declaration.method', value, ''),
    '@declaration.name': syntheticCapture('@declaration.name', property, name),
    '@declaration.binding-name': syntheticCapture('@declaration.binding-name', value, ''),
    '@declaration.qualified_name': syntheticCapture('@declaration.qualified_name', property, key),
    ...(name.includes('.') && {
      '@declaration.literal-member-name': syntheticCapture(
        '@declaration.literal-member-name',
        property,
        name,
      ),
    }),
  });
}

function installedValue(value: SyntaxNode, writes?: ReadonlyMap<string, number>) {
  if (value.type !== 'identifier') return position(value);
  const name = canonicalTypeScriptName(value.text);
  if ((writes?.get(name) ?? Infinity) <= value.startIndex) return;
  return { name, at: nodeToCapture('', value).range };
}

/** Nested writes still supply bodies, but cannot prove an unconditional installation. */
export function captureNestedPrototypeMethod(
  hasPrototype: boolean,
  value: SyntaxNode,
  out: CaptureMatch[],
) {
  if (!hasPrototype) return;
  const assignment = value.parent;
  if (assignment?.type !== 'assignment_expression') return;
  const statement = assignment.parent;
  if (!statement || statement.parent?.type === 'program') return;
  const method = installation(statement);
  if (method?.value.id === value.id) emitMethodBody(out, method);
}

/** A constructor or an instance can escape into an unknown prototype write.
 * A nearer parameter or class is checked at the call by lexical lookup. */
function freshCalls(
  tree: NamedTree,
  { owners, allowed }: ReturnType<typeof prototypeDeclarations>,
) {
  const calls: { name: string; call: SyntaxNode }[] = [];
  for (const node of tree.nodes) {
    if (node.type === 'with_statement') return [];
    if (node.type !== 'identifier' && node.type !== 'shorthand_property_identifier') continue;
    const name = canonicalTypeScriptName(node.text);
    if (name === 'eval') return [];
    if (!owners.has(name) || allowed.has(node.startIndex)) continue;
    const parent = tree.parentById.get(node.id);
    const call = parent?.type === 'new_expression' && freshInvocation(parent);
    if (call) calls.push({ name, call });
    else if (!isSymbolShadowed(node, name, tree.root)) owners.delete(name);
  }
  return calls;
}

/** A prototype assignment is a method declaration without a lexical
 * binding. Only a single, unconditional installation supplies a target. */
export function capturePrototypeCalls(
  hasPrototype: boolean,
  tree: NamedTree,
  out: CaptureMatch[],
  facts: ReceiverFacts,
  writes?: ReadonlyMap<string, number>,
) {
  if (!hasPrototype) return;
  const prototypes = prototypeDeclarations(tree.root, out);
  const { owners, methods } = prototypes;
  if (!methods.size || !owners.size) return;
  for (const { name, call } of freshCalls(tree, prototypes)) {
    const owner = owners.get(name);
    const property = memberKey(call.childForFieldName('function'));
    const key = property && keyName(property);
    // The inherited __proto__ setter can change the prototype instead of defining a method.
    if (!owner || !key || key === '__proto__') continue;
    const method = methods.get(name + '.' + key);
    if (!method || method.assignment.endIndex > call.startIndex) continue;
    if (owner.type === 'function_expression' && owner.endIndex > method.assignment.startIndex)
      continue;
    const installed = installedValue(method.value, writes);
    if (!installed) continue;
    facts.prototypeCalls ??= {};
    facts.prototypeCalls[position(call)] = {
      owner: position(owner),
      method: installed,
    };
  }
}
