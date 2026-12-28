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
import { canonicalTypeScriptName } from '../typescript/identifiers.js';

function freshInvocation(created: SyntaxNode) {
  const parent = created.parent;
  if (parent?.type === 'member_expression' && parent.childForFieldName('object')?.id === created.id)
    return parent.parent?.childForFieldName('function')?.id === parent.id
      ? parent.parent
      : undefined;
  if (parent?.type !== 'variable_declarator' || parent.parent?.firstNamedChild?.id !== parent.id)
    return;
  const pair = returnAfterConst(parent.parent?.parent ?? null);
  if (pair?.initializer.id !== created.id || pair.returned.type !== 'call_expression') return;
  const method = pair.returned.childForFieldName('function');
  const receiver = method?.childForFieldName('object');
  if (
    method?.type === 'member_expression' &&
    receiver?.type === 'identifier' &&
    canonicalTypeScriptName(receiver.text) === pair.local
  )
    return pair.returned;
}

/** A plain constructor with no initializers cannot return a different
 * object or hide an installed method behind an own property. */
function emptyConstructor(node: SyntaxNode) {
  const fn = node.type === 'export_statement' ? node.childForFieldName('declaration') : node;
  if (
    fn?.type === 'function_declaration' &&
    fn.firstChild?.type === 'function' &&
    fn.childForFieldName('parameters')?.namedChildCount === 0 &&
    fn.childForFieldName('body')?.namedChildCount === 0
  )
    return fn;
}

function position(node: SyntaxNode) {
  return sourceRangeKey(syntheticCapture('', node, '').range);
}

function installation(statement: SyntaxNode) {
  if (statement.type !== 'expression_statement') return;
  const assignment = statement.firstNamedChild;
  const owner = assignment && prototypeAssignmentOwnerName(assignment);
  if (!assignment || !owner || owner !== canonicalTypeScriptName(owner)) return;
  const property = assignment.childForFieldName('left')?.childForFieldName('property');
  const value = assignment.childForFieldName('right');
  if (!property || !value || property.text !== canonicalTypeScriptName(property.text)) return;
  return { owner, assignment, property, value, key: owner + '.' + property.text };
}

function prototypeDeclarations(root: SyntaxNode) {
  const owners = new Map<string, SyntaxNode>();
  const methods = new Map<string, ReturnType<typeof installation>>();
  const allowed = new Set<number>();
  for (const statement of root.namedChildren) {
    const fn = emptyConstructor(statement);
    const name = fn?.childForFieldName('name');
    if (fn && name) {
      owners.set(name.text, fn);
      allowed.add(name.startIndex);
    }
    const method = installation(statement);
    if (!method) continue;
    methods.set(method.key, methods.has(method.key) ? undefined : method);
    allowed.add(method.assignment.startIndex);
  }
  return { owners, methods, allowed };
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
    if (parent?.type === 'formal_parameters' || parent?.type === 'class_declaration') continue;
    const call = parent?.type === 'new_expression' && freshInvocation(parent);
    if (!call) {
      owners.delete(name);
      continue;
    }
    calls.push({ name, call });
  }
  return calls;
}

/** A prototype assignment is a method declaration without a lexical
 * binding. Only a single, unconditional installation supplies a target. */
export function capturePrototypeCalls(
  source: string,
  tree: NamedTree,
  out: CaptureMatch[],
  facts: ReceiverFacts,
) {
  if (!source.includes('prototype')) return;
  const prototypes = prototypeDeclarations(tree.root);
  const { owners, methods } = prototypes;
  if (!methods.size || !owners.size) return;
  for (const method of methods.values()) {
    if (!method || !owners.has(method.owner)) continue;
    const { assignment, value, property, key } = method;
    out.push({
      '@declaration.method': syntheticCapture('@declaration.method', value, ''),
      '@declaration.name': nodeToCapture('@declaration.name', property),
      '@declaration.binding-name': syntheticCapture('@declaration.binding-name', property, ''),
      '@declaration.qualified_name': syntheticCapture('@declaration.qualified_name', property, key),
      '@declaration.graph-position': syntheticCapture(
        '@declaration.graph-position',
        assignment,
        '',
      ),
    });
  }
  for (const { name, call } of freshCalls(tree, prototypes)) {
    const owner = owners.get(name);
    const property = call.childForFieldName('function')?.childForFieldName('property');
    if (!owner || !property) continue;
    const method = methods.get(name + '.' + property.text);
    if (!method || method.assignment.endIndex > call.startIndex) continue;
    facts.prototypeCalls ??= {};
    facts.prototypeCalls[position(call)] = {
      owner: position(owner),
      method: position(method.value),
    };
  }
}
