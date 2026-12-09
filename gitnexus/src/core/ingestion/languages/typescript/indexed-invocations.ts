import type { ParsedFile, Range, ScopeTree, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { sourceRangeKey } from '../../utils/ast-helpers.js';
import { simpleQualifiedName } from '../../scope-resolution/graph-bridge/ids.js';
import { declarationScope } from './module-kind.js';

// A primitive has no call signatures. A fixed parameter list supplies an upper bound.
type Shape = number | 'primitive';
export interface IndexedInvocations {
  calls: Record<string, number>;
  members: Record<string, Shape>;
}
const primitiveTypes = new Set([
  'number',
  'string',
  'boolean',
  'bigint',
  'symbol',
  'null',
  'undefined',
  'void',
]);
const primitiveInitializers = new Set([
  'number',
  'string',
  'template_string',
  'true',
  'false',
  'null',
]);
const functionNodes = new Set(['function_type', 'arrow_function', 'function_expression']);

function maximumParameters(fn: SyntaxNode): number | undefined {
  const params = fn.childForFieldName('parameters');
  if (!params) return fn.childForFieldName('parameter') ? 1 : undefined;
  if (params.descendantsOfType('rest_pattern').length) return;
  return params.namedChildren.filter(
    (child) => !child.isExtra && child.childForFieldName('pattern')?.type !== 'this',
  ).length;
}

function invocationShape(member: SyntaxNode): Shape | undefined {
  if (member.parent?.type !== 'class_body') return;
  if (member.type === 'method_definition') {
    if (member.children.some((child) => child.type === 'get' || child.type === 'set')) return;
    return maximumParameters(member);
  }
  if (member.type !== 'public_field_definition') return;
  const annotation = member.childForFieldName('type')?.lastNamedChild;
  if (annotation) {
    if (primitiveTypes.has(annotation.text)) return 'primitive';
    if (annotation.type === 'function_type') return maximumParameters(annotation);
    return;
  }
  const value = member.childForFieldName('value');
  if (!value) return;
  if (primitiveInitializers.has(value.type)) return 'primitive';
  if (functionNodes.has(value.type)) return maximumParameters(value);
}

export function recordIndexedInvocationMember(
  facts: IndexedInvocations,
  nodes: Readonly<Record<string, SyntaxNode>>,
): void {
  const member = nodes['@declaration.property'] ?? nodes['@declaration.method'];
  if (!member) return;
  const shape = invocationShape(member);
  if (shape !== undefined)
    facts.members[`${member.startPosition.row + 1}:${member.startPosition.column}`] = shape;
}

export function recordIndexedInvocation(
  facts: IndexedInvocations,
  call: SyntaxNode,
  at: Range,
  args: readonly SyntaxNode[],
): void {
  const receiver = call.childForFieldName('function')?.childForFieldName('object');
  // A spread may be empty. Every other argument contributes to the minimum count.
  if (receiver?.type === 'subscript_expression')
    facts.calls[sourceRangeKey(at)] = args.filter((arg) => arg.type !== 'spread_element').length;
}

const workspaces = new WeakMap<
  ScopeTree,
  { facts: Map<string, IndexedInvocations>; merged: ReadonlySet<string> }
>();
function addOwnerNames(file: ParsedFile, names: Set<string>): void {
  for (const def of file.localDefs) {
    const name = def.type === 'Class' && simpleQualifiedName(def);
    if (name) names.add(name);
  }
}

export function indexedInvocationFiles(
  files: readonly ParsedFile[],
  names: Set<string>,
): Map<string, IndexedInvocations> | undefined {
  const facts = new Map<string, IndexedInvocations>();
  let indexedCall = false;
  for (const file of files) {
    const capture = declarationScope(file.captureSideChannel)?.indexedInvocations;
    if (!capture) continue;
    if (Object.keys(capture.calls).length) indexedCall = true;
    facts.set(file.filePath, capture);
  }
  if (!indexedCall) return;
  for (const file of files) {
    if (facts.has(file.filePath)) addOwnerNames(file, names);
  }
  return facts;
}

export function registerIndexedInvocations(
  tree: ScopeTree,
  facts: Map<string, IndexedInvocations>,
  merged: ReadonlySet<string>,
): void {
  workspaces.set(tree, { facts, merged });
}

function memberShape(
  def: SymbolDefinition,
  facts: Map<string, IndexedInvocations>,
): Shape | undefined {
  const at = def.declarationRange;
  if (at) return facts.get(def.filePath)?.members[`${at.startLine}:${at.startCol}`];
}

/** A valid index can select a property whose written type cannot be called with these arguments. */
export const resolveIndexedInvocation: NonNullable<ScopeResolver['resolveReceiverMember']> = (
  owner,
  name,
  site,
  indexes,
  model,
) => {
  if (!site.receiverChain || owner.type !== 'Class') return;
  const workspace = workspaces.get(indexes.scopeTree);
  if (!workspace || workspace.merged.has(owner.nodeId)) return;
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  const count = file && workspace.facts.get(file)?.calls[sourceRangeKey(site.atRange)];
  if (typeof count !== 'number') return;
  const candidates = [
    ...model.methods.lookupAllByOwner(owner.nodeId, name),
    ...model.fields.lookupAllByOwner(owner.nodeId, name),
  ];
  if (candidates.length !== 1) return;
  const member = candidates[0];
  const shape = memberShape(member, workspace.facts);
  if (shape === 'primitive' || (typeof shape === 'number' && count > shape))
    return { kind: 'inapplicable', candidateIds: [member.nodeId] };
};
