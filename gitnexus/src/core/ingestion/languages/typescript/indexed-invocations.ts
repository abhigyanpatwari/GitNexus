import type { ParsedFile, Range, ScopeTree } from 'gitnexus-shared';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { sourceRangeKey, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { unwrapTransparentReceiver } from '../../utils/call-analysis.js';
import { simpleQualifiedName } from '../../scope-resolution/graph-bridge/ids.js';
import { tsJsCallArguments, type CallEvidence } from './argument-evidence.js';
import { expandedSpreadArity } from './call-arguments.js';
import { supportsNamedTypeOperands } from '../../heritage-substitutions.js';
import { computeTsArityMetadata } from './arity-metadata.js';
import {
  callableFieldSignature,
  closureFieldInitializer,
  enclosingCallableField,
} from './callable-fields.js';
import { receiverTypeIsOutOfScope } from './global-declarations.js';
import { canonicalTypeScriptName, primitiveInitializerType, unwrappedType } from './identifiers.js';
import { returnAfterConst } from './default-factory.js';
import { declarationScope, memberShape } from './module-kind.js';

// Strings denote non-callable values. A field can also contribute
// its primitive kind to a guarded argument's structural comparison.
type Shape =
  | number
  | 'primitive'
  | 'object'
  | 'number'
  | 'string'
  | 'boolean'
  | 'bigint'
  | { min: number; max: number };
export interface IndexedInvocations {
  calls: Record<string, number>;
  /** Source and use of a constructor returned by another construction. */
  constructionSources?: Record<string, string>;
  /** Exact call below the trailing subscripts in e.g. xs[i].make(1)[j].save(). */
  producers?: Record<string, string>;
  members: Record<string, Shape>;
  /** Required class methods with a written union or rest parameter and return annotation. */
  unionMethods?: Record<string, true>;
  /** Explicit receivers constrain compatibility without consuming an argument. */
  contractReceivers?: Record<string, string>;
  /** Pairs of source offsets into written method types with nested declarations. */
  contractOperands?: Record<string, readonly number[] | null>;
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

// A property name or parameter in a structural type is not a type operand.
// Use the grammar only for signatures the named-type substitution cannot read.
function recordTypeOperands(type: SyntaxNode | null | undefined, facts: IndexedInvocations) {
  if (!type) return;
  const text = type.text;
  if (supportsNamedTypeOperands(text) || facts.contractOperands?.[text] !== undefined) return;
  const sites = (facts.contractOperands ??= {});
  const offsets: number[] = [];
  for (const n of type.descendantsOfType([
    'type_identifier',
    'nested_type_identifier',
    'type_parameter',
    'mapped_type_clause',
    'infer_type',
    'type_query',
    'computed_property_name',
  ])) {
    // A locally introduced type variable can hide an outer name.
    if (n.type !== 'type_identifier' && n.type !== 'nested_type_identifier') {
      sites[text] = null;
      return;
    }
    if (n.parent?.type !== 'nested_type_identifier')
      offsets.push(n.startIndex - type.startIndex, n.endIndex - type.startIndex);
  }
  sites[text] = offsets;
}
function recordSignatureOperands(member: SyntaxNode, facts: IndexedInvocations) {
  recordTypeOperands(member.childForFieldName('return_type')?.lastNamedChild, facts);
  const parameters = member.childForFieldName('type_parameters');
  if (parameters && !supportsNamedTypeOperands(parameters.text))
    for (const param of parameters.namedChildren)
      recordTypeOperands(param.childForFieldName('constraint')?.lastNamedChild, facts);
  const params = member.childForFieldName('parameters');
  if (!params) return;
  for (const p of params.namedChildren) {
    const type = p.childForFieldName('type')?.lastNamedChild;
    if (type && p.childForFieldName('pattern')?.type === 'this') {
      const at = member.startPosition;
      facts.contractReceivers ??= {};
      facts.contractReceivers[at.row + 1 + ':' + at.column] = type.text;
    }
    recordTypeOperands(type, facts);
  }
}

function recordHeritageOperands(owner: SyntaxNode, facts: IndexedInvocations) {
  // A default is scoped to its declaration, even when the owner has no
  // explicit base and every signature names only the type parameter.
  const parameters = owner.childForFieldName('type_parameters');
  if (parameters && !supportsNamedTypeOperands(parameters.text))
    for (const param of parameters.namedChildren)
      recordTypeOperands(param.childForFieldName('value')?.lastNamedChild, facts);
  const clause = owner.namedChildren.find(
    (c) => c.type === 'class_heritage' || c.type === 'extends_type_clause',
  );
  if (!clause || supportsNamedTypeOperands(clause.text)) return;
  for (const args of clause.descendantsOfType('type_arguments'))
    for (const arg of args.namedChildren) recordTypeOperands(arg, facts);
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
  if (!annotation && (result.type === 'object' || result.type === 'array')) return 'object';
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
  const body = member.parent?.type;
  if (body === 'interface_body' && member.type === 'property_signature') {
    const type = member.childForFieldName('type')?.lastNamedChild;
    if (type?.type === 'predefined_type') return annotatedFieldShape(type);
  }
  if (body !== 'class_body') return;
  if (member.type === 'method_definition') {
    if (member.children.some((child) => child.type === 'get')) return getterShape(member);
    if (member.children.some((child) => child.type === 'set')) return;
    return maximumParameters(member);
  }
  if (member.type === 'public_field_definition') return fieldInvocationShape(member);
}

function annotatedFieldShape(annotation: SyntaxNode): Shape | undefined {
  const name = annotation.text;
  if (name === 'number' || name === 'string' || name === 'boolean' || name === 'bigint')
    return name;
  if (primitiveTypes.has(name)) return 'primitive';
  if (annotation.type === 'function_type') return maximumParameters(annotation);
}

function fieldInvocationShape(member: SyntaxNode): Shape | undefined {
  const initializer = closureFieldInitializer(member);
  if (initializer) {
    const signature = callableFieldSignature(member, initializer);
    return signature && maximumParameters(signature);
  }
  const annotation = member.childForFieldName('type')?.lastNamedChild;
  if (annotation) return annotatedFieldShape(annotation);
  const value = member.childForFieldName('value');
  if (!value) return;
  const kind = primitiveInitializerType(value);
  if (kind) return kind;
  if (primitiveInitializers.has(value.type)) return 'primitive';
}

function hasUnionParameter(member: SyntaxNode): boolean {
  const params = member.childForFieldName('parameters');
  if (!params?.text.includes('|')) return false;
  return params.namedChildren.some(
    (param) =>
      unwrappedType(param.childForFieldName('type')?.lastNamedChild)?.type === 'union_type',
  );
}

function hasTypedRest(member: SyntaxNode) {
  return member
    .childForFieldName('parameters')
    ?.namedChildren.some(
      (p) => p.childForFieldName('pattern')?.type === 'rest_pattern' && p.childForFieldName('type'),
    );
}

export function recordIndexedInvocationMember(
  facts: IndexedInvocations,
  nodes: Readonly<Record<string, SyntaxNode>>,
): void {
  const owner = nodes['@declaration.class'] ?? nodes['@declaration.interface'];
  if (owner) recordHeritageOperands(owner, facts);
  const member = nodes['@declaration.method'] ?? nodes['@declaration.property'];
  if (!member) return;
  if (member.type === 'method_signature') recordSignatureOperands(member, facts);
  // A closure-valued field is declared at its function; the field holds the written type.
  const shape = invocationShape(enclosingCallableField(member) ?? member);
  // A typed rest has no fixed maximum but can still satisfy an overload contract.
  const contract =
    member.type === 'method_definition' &&
    member.parent?.type === 'class_body' &&
    member.childForFieldName('return_type') &&
    (typeof shape === 'number' ? hasUnionParameter(member) : hasTypedRest(member)) &&
    !member.children.some((child) => child.type === '?');
  if (shape === undefined && !contract) return;
  const key = `${member.startPosition.row + 1}:${member.startPosition.column}`;
  if (shape !== undefined) facts.members[key] = shape;
  if (contract) {
    recordSignatureOperands(member, facts);
    facts.unionMethods ??= {};
    facts.unionMethods[key] = true;
  }
}

export function constructedOperand(operand: SyntaxNode) {
  const inner = unwrapTransparentReceiver(operand);
  if (inner.type !== 'new_expression' || inner.childForFieldName('type_arguments')) return;
  const callee = inner.childForFieldName('constructor');
  if (
    callee &&
    unwrapTransparentReceiver(callee).type === 'identifier' &&
    !tsJsCallArguments(inner).length
  )
    return inner;
}

/** A mutable binding can change inside another function or through eval.
 * Accept only a direct nested expression or an immediate immutable copy. */
function constructionSource(call: SyntaxNode) {
  const target = call.childForFieldName('constructor');
  if (target?.type === 'parenthesized_expression') return constructedOperand(target);
  if (target?.type !== 'identifier') return;
  const parent = call.parent;
  const statement = parent?.type === 'member_expression' ? parent.parent?.parent : parent;
  if (statement?.type !== 'return_statement') return;
  const pair = returnAfterConst(statement.parent);
  if (pair?.local === canonicalTypeScriptName(target.text))
    return constructedOperand(pair.initializer);
}

export function recordIndexedInvocation(
  facts: IndexedInvocations,
  call: SyntaxNode,
  at: Range,
  args: readonly SyntaxNode[],
): void {
  if (call.type === 'new_expression') {
    const source = !args.length && constructionSource(call);
    if (source) {
      facts.constructionSources ??= {};
      facts.constructionSources[sourceRangeKey(at)] = sourceRangeKey(
        syntheticCapture('@reference.call.constructor', source, '').range,
      );
    }
    return;
  }
  const object = call.childForFieldName('function')?.childForFieldName('object');
  const receiver = object && unwrapTransparentReceiver(object);
  // A spread may be empty. Every other argument contributes to the minimum count.
  if (receiver?.type !== 'subscript_expression') return;
  const key = sourceRangeKey(at);
  facts.calls[key] = args.filter((arg) => arg.type !== 'spread_element').length;
  let producer: SyntaxNode | null = receiver;
  while (producer?.type === 'subscript_expression') {
    producer = producer.childForFieldName('object');
    if (producer) producer = unwrapTransparentReceiver(producer);
  }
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
  const shape = memberShape(member, workspace.facts.get(member.filePath));
  if (shape === undefined || excludeMember?.(member)) return;
  const spread = expandedSpreadArity(site, indexes, facts?.arguments?.[key]);
  const count = spread ?? fixed;
  const max = typeof shape === 'object' ? shape.max : shape;
  if (typeof max === 'string' || count > max)
    return { kind: 'inapplicable', candidateIds: [member.nodeId] };
  if (spread === undefined && (site.arity !== fixed || typeof shape !== 'object')) return;
  const min = typeof shape === 'object' ? shape.min : member.requiredParameterCount;
  if (min === undefined || receiverTypeIsOutOfScope(owner, site, indexes)) return;
  if (count < min) return { kind: 'inapplicable', candidateIds: [member.nodeId] };
  return { kind: 'resolved', definition: member };
};
