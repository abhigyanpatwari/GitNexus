import type { ParsedFile, Range, ScopeTree, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { sourceRangeKey, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { simpleQualifiedName } from '../../scope-resolution/graph-bridge/ids.js';
import type { CallEvidence } from './argument-evidence.js';
import { expandedSpreadArity } from './call-arguments.js';
import { computeTsArityMetadata } from './arity-metadata.js';
import {
  callableFieldSignature,
  closureFieldInitializer,
  enclosingCallableField,
} from './callable-fields.js';
import { receiverTypeIsOutOfScope } from './global-declarations.js';
import { declarationScope } from './module-kind.js';

// A primitive has no call signatures. A fixed parameter list supplies an upper bound.
type Shape = number | 'primitive' | { min: number; max: number };
export interface IndexedInvocations {
  calls: Record<string, number>;
  /** Exact call below the trailing subscripts in e.g. xs[i].make(1)[j].save(). */
  producers?: Record<string, string>;
  members: Record<string, Shape>;
  arguments?: CallEvidence;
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

/** A getter has no parameters. A call on its result uses the returned
 * function's signature, when it is written or returned directly. */
function getterShape(member: SyntaxNode): Shape | undefined {
  const annotation = member.childForFieldName('return_type')?.lastNamedChild;
  const statements = member.childForFieldName('body')?.namedChildren.filter((n) => !n.isExtra);
  const only = statements?.length === 1 ? statements[0] : undefined;
  const value = only?.type === 'return_statement' ? only.firstNamedChild : undefined;
  const result = annotation ?? value;
  if (!result) return;
  if (annotation ? primitiveTypes.has(result.text) : primitiveInitializers.has(result.type))
    return 'primitive';
  if (!functionNodes.has(result.type)) return;
  const max = maximumParameters(result);
  if (max === undefined) return;
  const min = result.childForFieldName('parameter')
    ? 1
    : computeTsArityMetadata(result).requiredParameterCount;
  if (min !== undefined) return { min, max };
}

function invocationShape(member: SyntaxNode): Shape | undefined {
  if (member.parent?.type !== 'class_body') return;
  if (member.type === 'method_definition') {
    if (member.children.some((child) => child.type === 'get')) return getterShape(member);
    if (member.children.some((child) => child.type === 'set')) return;
    return maximumParameters(member);
  }
  if (member.type === 'public_field_definition') return fieldInvocationShape(member);
}

function fieldInvocationShape(member: SyntaxNode): Shape | undefined {
  const initializer = closureFieldInitializer(member);
  if (initializer) {
    const signature = callableFieldSignature(member, initializer);
    return signature && maximumParameters(signature);
  }
  const annotation = member.childForFieldName('type')?.lastNamedChild;
  if (annotation) {
    if (primitiveTypes.has(annotation.text)) return 'primitive';
    if (annotation.type === 'function_type') return maximumParameters(annotation);
    return;
  }
  const value = member.childForFieldName('value');
  if (!value) return;
  if (primitiveInitializers.has(value.type)) return 'primitive';
}

export function recordIndexedInvocationMember(
  facts: IndexedInvocations,
  nodes: Readonly<Record<string, SyntaxNode>>,
): void {
  const member = nodes['@declaration.method'] ?? nodes['@declaration.property'];
  if (!member) return;
  // A closure-valued field is declared at its function; the field holds the written type.
  const shape = invocationShape(enclosingCallableField(member) ?? member);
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
  if (receiver?.type !== 'subscript_expression') return;
  const key = sourceRangeKey(at);
  facts.calls[key] = args.filter((arg) => arg.type !== 'spread_element').length;
  let producer = receiver.childForFieldName('object');
  while (producer?.type === 'subscript_expression') producer = producer.childForFieldName('object');
  if (producer?.type === 'call_expression') {
    facts.producers ??= {};
    facts.producers[key] = sourceRangeKey(
      syntheticCapture('@reference.call.member', producer, '').range,
    );
  }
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
    const scope = declarationScope(file.captureSideChannel);
    const capture = scope?.indexedInvocations;
    if (!capture) continue;
    if (Object.keys(capture.calls).length) indexedCall = true;
    facts.set(file.filePath, { ...capture, arguments: scope.callArguments });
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
  excludeMember,
) => {
  if (!site.receiverChain || owner.type !== 'Class') return;
  const workspace = workspaces.get(indexes.scopeTree);
  if (workspace?.merged.has(owner.nodeId) !== false) return;
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  const facts = file === undefined ? undefined : workspace.facts.get(file);
  const key = sourceRangeKey(site.atRange);
  const fixed = facts?.calls[key];
  if (fixed === undefined) return;
  const candidates = [
    ...model.methods.lookupAllByOwner(owner.nodeId, name),
    ...model.fields.lookupAllByOwner(owner.nodeId, name),
  ];
  if (candidates.length !== 1) return;
  const member = candidates[0];
  const shape = memberShape(member, workspace.facts);
  if (shape === undefined || excludeMember?.(member)) return;
  const spread = expandedSpreadArity(site, indexes, facts?.arguments?.[key]);
  const count = spread ?? fixed;
  const max = typeof shape === 'object' ? shape.max : shape;
  if (max === 'primitive' || count > max)
    return { kind: 'inapplicable', candidateIds: [member.nodeId] };
  if (spread === undefined && (site.arity !== fixed || typeof shape !== 'object')) return;
  const min = typeof shape === 'object' ? shape.min : member.requiredParameterCount;
  if (min === undefined || receiverTypeIsOutOfScope(owner, site, indexes)) return;
  if (count < min) return { kind: 'inapplicable', candidateIds: [member.nodeId] };
  return { kind: 'resolved', definition: member };
};
