import type { ParsedFile, Range, ScopeTree } from 'gitnexus-shared';
import { sourceRangeKey, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { unwrapTransparentReceiver } from '../../utils/call-analysis.js';
import { simpleQualifiedName } from '../../scope-resolution/graph-bridge/ids.js';
import { tsJsCallArguments, type CallEvidence } from './argument-evidence.js';
import { supportsNamedTypeOperands } from '../../heritage-substitutions.js';
import { opaqueSpans, withoutTypeComments } from '../../utils/type-parameters.js';
import { computeTsArityMetadata } from './arity-metadata.js';
import {
  assignedCallableType,
  callableFieldSignature,
  nullableCallable,
  closureFieldInitializer,
  enclosingCallableField,
} from './callable-fields.js';
import { canonicalTypeScriptName, primitiveInitializerType, unwrappedType } from './identifiers.js';
import { directReturnValue, returnAfterConst } from './default-factory.js';
import { declarationScope, type ParamAccessGuard } from './module-kind.js';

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
  | { min: number; max: number; target?: Range };
type InvocationGuard = ParamAccessGuard | 'broken' | 'unavailable';

export interface IndexedInvocations {
  calls: Record<string, number>;
  /** Source and use of a constructor returned by another construction. */
  constructionSources?: Record<string, string>;
  /** Type application on a constructed receiver in new Box<T>().get(). */
  receiverTypes?: Record<string, string>;
  /** Exact call below the trailing subscripts in e.g. xs[i].make(1)[j].save(). */
  producers?: Record<string, string>;
  members: Record<string, Shape>;
  /** A question mark alone permits omission. An explicit undefined arm
   * also permits a present field under exactOptionalPropertyTypes. */
  nullableMembers?: Record<string, ParamAccessGuard | 'optional'>;
  callGuards?: Record<string, InvocationGuard>;
  /** Required class methods with a written union or rest parameter. */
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
const functionNodes = new Set(['function_type', 'arrow_function', 'function_expression']);

function maximumParameters(fn: SyntaxNode): number | undefined {
  const params = fn.childForFieldName('parameters');
  if (!params) return fn.childForFieldName('parameter') ? 1 : undefined;
  // A rest binding inside a destructured parameter or a callback type
  // does not make the enclosing call variadic.
  let count = 0;
  for (const parameter of params.namedChildren) {
    if (parameter.isExtra) continue;
    const pattern = parameter.childForFieldName('pattern') ?? parameter;
    if (pattern.type === 'rest_pattern') return;
    if (pattern.type !== 'this') count++;
  }
  return count;
}

// Type-parameter defaults replace each comment with one space. Move both
// ends of each operand into that spelling, leaving quoted text intact.
function adjustDefaultOffsets(source: string, offsets: number[]) {
  let next = 0;
  let removed = 0;
  for (const span of opaqueSpans(source, 0)) {
    if (!span.comment) continue;
    while (next < offsets.length && offsets[next] <= span.start) offsets[next++] -= removed;
    removed += span.end - span.start - 1;
  }
  while (next < offsets.length) offsets[next++] -= removed;
}

// A property name or parameter in a structural type is not a type operand.
// Use the grammar only for signatures the named-type substitution cannot read.
function recordTypeOperands(
  type: SyntaxNode | null | undefined,
  facts: IndexedInvocations,
  defaultType = false,
) {
  if (!type) return;
  const source = type.text;
  const text = defaultType ? withoutTypeComments(source) : source;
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
  if (source !== text) adjustDefaultOffsets(source, offsets);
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
      recordTypeOperands(param.childForFieldName('value')?.lastNamedChild, facts, true);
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
  const value = directReturnValue(member);
  const result = annotation ?? value;
  if (!result) return;
  if (!annotation && (result.type === 'object' || result.type === 'array')) return 'object';
  if (!functionNodes.has(result.type))
    return annotation ? annotatedFieldShape(result) : initializedFieldShape(result);
  const max = maximumParameters(result);
  if (max === undefined) return;
  const min = result.childForFieldName('parameter')
    ? 1
    : computeTsArityMetadata(result).requiredParameterCount;
  if (min === undefined) return;
  // A written signature supplies arity. Only an actual returned closure
  // identifies a callee. Retain its scope even for a cross-file receiver.
  const target =
    value && functionNodes.has(value.type)
      ? syntheticCapture('@scope.function', value, '').range
      : undefined;
  return { min, max, target };
}

function invocationShape(member: SyntaxNode): Shape | undefined {
  const body = member.parent?.type;
  if (
    member.type === 'property_signature' &&
    (body === 'interface_body' ||
      (body === 'object_type' && member.parent?.parent?.type === 'type_alias_declaration'))
  ) {
    const type = unwrappedType(member.childForFieldName('type')?.lastNamedChild);
    // Both typed grammars parse bigint as a type identifier. Only primitive spellings qualify.
    if (type?.type === 'predefined_type' || type?.type === 'type_identifier')
      return annotatedFieldShape(type);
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

function initializedFieldShape(value: SyntaxNode | null) {
  return value?.type === 'null' ? 'primitive' : primitiveInitializerType(value);
}

function fieldInvocationShape(member: SyntaxNode): Shape | undefined {
  const initializer = closureFieldInitializer(member);
  if (initializer) {
    const signature = callableFieldSignature(member, initializer);
    return signature && maximumParameters(signature);
  }
  const annotation = member.childForFieldName('type')?.lastNamedChild;
  if (annotation) return annotatedFieldShape(annotation);
  return initializedFieldShape(member.childForFieldName('value'));
}

function hasUnionParameter(params: SyntaxNode): boolean {
  if (!params.text.includes('|')) return false;
  return params.namedChildren.some(
    (param) =>
      unwrappedType(param.childForFieldName('type')?.lastNamedChild)?.type === 'union_type',
  );
}

function hasTypedRest(params: SyntaxNode) {
  return params.namedChildren.some(
    (p) => p.childForFieldName('pattern')?.type === 'rest_pattern' && p.childForFieldName('type'),
  );
}

function nullableMember(
  member: SyntaxNode,
  field?: SyntaxNode,
): ParamAccessGuard | 'optional' | undefined {
  if (!field && member.type !== 'method_signature') return;
  const missing = field
    ? nullableCallable(assignedCallableType(field, member))?.missing
    : undefined;
  if (!(field ?? member).children.some((part) => part.type === '?')) return missing;
  return missing === 'null' ? true : (missing ?? 'optional');
}

export function recordIndexedInvocationMember(
  facts: IndexedInvocations,
  nodes: Readonly<Record<string, SyntaxNode>>,
): void {
  const owner = nodes['@declaration.class'] ?? nodes['@declaration.interface'];
  if (owner) recordHeritageOperands(owner, facts);
  const member = nodes['@declaration.method'] ?? nodes['@declaration.property'];
  if (!member) return;
  // A closure-valued field is declared at its function; the field holds the written type.
  const field = enclosingCallableField(member);
  const shape = invocationShape(field ?? member);
  const missing = nullableMember(member, field);
  // A typed rest has no fixed maximum but can still satisfy an overload contract.
  const params =
    member.type === 'method_definition' && member.parent?.type === 'class_body'
      ? member.childForFieldName('parameters')
      : undefined;
  const contract =
    !!params?.namedChildCount &&
    (typeof shape === 'number' ? hasUnionParameter(params) : hasTypedRest(params)) &&
    !member.children.some((child) => child.type === '?');
  // A written this parameter changes structural compatibility even when
  // it consumes no positional arguments.
  const abstractReceiver =
    member.type === 'abstract_method_signature' &&
    member.childForFieldName('parameters')?.text.includes('this');
  if (
    contract ||
    member.type === 'method_signature' ||
    abstractReceiver ||
    (typeof shape === 'number' && params && params.namedChildCount > shape)
  )
    recordSignatureOperands(member, facts);
  if (shape === undefined && !contract && !missing) return;
  const key = `${member.startPosition.row + 1}:${member.startPosition.column}`;
  if (missing) {
    facts.nullableMembers ??= {};
    facts.nullableMembers[key] = missing;
  }
  if (shape !== undefined) facts.members[key] = shape;
  if (contract) {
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
  if (target?.type === 'parenthesized_expression' || target?.type === 'non_null_expression')
    return constructedOperand(target);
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
  guard?: InvocationGuard,
): void {
  if (guard) {
    facts.callGuards ??= {};
    facts.callGuards[sourceRangeKey(at)] = guard;
  }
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
  if (receiver?.type === 'new_expression') {
    const types = receiver.childForFieldName('type_arguments');
    if (types) {
      facts.receiverTypes ??= {};
      facts.receiverTypes[sourceRangeKey(at)] = types.text;
    }
    return;
  }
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

export function indexedInvocationWorkspace(tree: ScopeTree) {
  return workspaces.get(tree);
}
