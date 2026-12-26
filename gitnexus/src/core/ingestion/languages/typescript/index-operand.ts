import {
  bindsTypeParameter,
  lookupNameClaim,
  typeParameterAt,
} from '../../scope-resolution/scope/walkers.js';
import type { IndexOperand, ReferenceSite } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { indexOnlyElementType } from '../../type-extractors/shared.js';
import { decodeStringLiteral } from '../../utils/ecmascript-literals.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { MAX_CHAIN_DEPTH } from '../../utils/call-analysis.js';
import { tsAwaitedType } from './awaited.js';
import { outerParenthesizedExpression, type SyntaxNode } from '../../utils/ast-helpers.js';
import {
  canonicalTypeScriptName,
  constAssertionOperand,
  isArrayElementIndex,
  literalMethodName,
  numericLiteralValue,
  signedNumericLiteral,
  unwrapLiteral,
} from './identifiers.js';
import {
  outerTsIndexParameter,
  tsDeclaredIndexValue,
  type TsIndexValueFacts,
} from './index-values.js';
import { allowsImplicitIndex, classValue, projectAugmentsArray } from './global-declarations.js';
import {
  declaredNamespaceValue,
  type NamespaceMember,
} from '../../scope-resolution/scope/published-namespace-member.js';
import { tupleElement, tupleElements, writtenArrayElement } from './tuple-elements.js';
import {
  boundIndexSignature,
  boundStaticIndex,
  enumIndexValue,
  indexKeyType,
  propertyToken,
  signatureElement,
  signatureTuple,
  tupleIndex,
  declaredIndexResult,
  type IndexKeyType,
  type IndexSignature,
  indexedOwners,
  type IndexProperty,
} from './index-signatures.js';

const SIMPLE_PROPERTY_KEYS = new Set(['identifier', 'number', 'string']);
const CONSTANT_ARGUMENTS = new Set([
  'identifier',
  'number',
  'string',
  'true',
  'false',
  'null',
  'comment',
]);
const INVALID_INDEX_TYPE_NAMES = new Set([
  'boolean',
  'true',
  'false',
  'bigint',
  'null',
  'undefined',
  'object',
]);

type IndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;
type StatementEvidence<T = boolean> = Map<string, Map<number, T>>;
interface BindingEvidence extends TsIndexValueFacts {
  parameters: StatementEvidence;
  bindings: StatementEvidence<boolean | string>;
}

function parameterNamed(owner: SyntaxNode | null, name: string): SyntaxNode | undefined {
  return owner?.childForFieldName('parameters')?.namedChildren.find((parameter) => {
    const binding = parameter.childForFieldName('pattern');
    return binding?.type === 'identifier' && canonicalTypeScriptName(binding.text) === name;
  });
}

function simpleReceiver(node: SyntaxNode | null): boolean {
  while (node && node.type !== 'identifier' && node.type !== 'this') {
    if (node.type === 'call_expression') {
      // Reading a name or literal cannot assign or narrow the following index key.
      const args = node.childForFieldName('arguments');
      if (args?.namedChildren.some((argument) => !CONSTANT_ARGUMENTS.has(argument.type)))
        return false;
      node = node.childForFieldName('function');
      continue;
    }
    if (node.type === 'subscript_expression') {
      const key = node.childForFieldName('index');
      if (!key || !SIMPLE_PROPERTY_KEYS.has(key.type)) return false;
    } else if (node.type !== 'member_expression') return false;
    node = node.childForFieldName('object');
  }
  return node !== null;
}

const INDEX_IDENTIFIERS = ['identifier', 'shorthand_property_identifier_pattern'];

function preservesIndexType(statement: SyntaxNode, name: string): boolean {
  if (statement.type === 'comment') return true;
  if (
    statement.parent?.type !== 'array' &&
    statement.type !== 'expression_statement' &&
    statement.type !== 'lexical_declaration' &&
    statement.type !== 'variable_declarator' &&
    statement.type !== 'variable_declaration'
  )
    return false;
  return !statement
    .descendantsOfType(INDEX_IDENTIFIERS)
    .some(
      (id) =>
        canonicalTypeScriptName(id.text) === name &&
        id.parent?.childForFieldName('index')?.id !== id.id,
    );
}

/** Each statement's result for a name is fixed within this parse. Share it
 * across uses, including sites visited in a different order by the query. */
function evidenceBefore<T>(
  statement: SyntaxNode,
  name: string,
  cache: StatementEvidence<T>,
  initial: T,
  changed: (previous: SyntaxNode) => T | undefined,
): T {
  let facts = cache.get(name);
  if (!facts) {
    facts = new Map();
    cache.set(name, facts);
  }
  const pending: number[] = [];
  let result = initial;
  for (
    let previous = statement.previousNamedSibling;
    previous;
    previous = previous.previousNamedSibling
  ) {
    const known = facts.get(previous.id);
    if (known !== undefined) {
      result = known;
      break;
    }
    pending.push(previous.id);
    const fact = changed(previous);
    if (fact !== undefined) {
      result = fact;
      break;
    }
  }
  for (const id of pending) facts.set(id, result);
  return result;
}

function stableIndexBefore(statement: SyntaxNode, name: string, evidence: BindingEvidence) {
  return evidenceBefore(statement, name, evidence.parameters, true, (previous) => {
    if (!preservesIndexType(previous, name)) return false;
  });
}

function initialParameter(
  statement: SyntaxNode,
  owner: SyntaxNode | null,
  name: string,
  evidence: BindingEvidence,
): boolean {
  if (parameterNamed(owner, name)?.childForFieldName('type')?.lastNamedChild?.text !== 'string')
    return false;
  return stableIndexBefore(statement, name, evidence);
}

// A mutable string initializer widens to the string index, even when the
// value started as a numeric-looking string. Keep computed templates separate.
const WIDENED_STRING = 'widened-string';

function indexInitializer(value: SyntaxNode | null) {
  let exact = false;
  for (let node = unwrapLiteral(value); node; ) {
    const asserted = constAssertionOperand(node);
    if (asserted) exact = true;
    else if (node.type !== 'satisfies_expression') return { node, exact };
    node = unwrapLiteral(asserted ?? node.firstNamedChild);
  }
}

// A primitive in the same domain subsumes a literal. Unknown constituents
// can change the result, so require a closed set of directly written types.
function literalUnionKey(type: SyntaxNode, value: SyntaxNode): string | undefined {
  const key = literalIndexType(value);
  if (!key || (key !== 'number' && !/^[nhp]:/u.test(key))) return;
  const isText = value.type === 'string' || value.type === 'template_string';
  const domain = isText ? 'string' : 'number';
  const pending = [type];
  let exact = false;
  let broad = false;
  while (pending.length) {
    const part = pending.pop()!;
    if (part.type === 'union_type' || part.type === 'parenthesized_type')
      pending.push(...part.namedChildren);
    else if (part.type === 'literal_type') {
      const literal = part.firstNamedChild;
      exact ||=
        !!literal && (literal.type === 'string') === isText && literalIndexType(literal) === key;
    } else if (part.type === 'predefined_type' && /^(?:string|number)$/u.test(part.text))
      broad ||= part.text === domain;
    else if (!part.isExtra) return;
  }
  if (broad) return isText ? WIDENED_STRING : 'number';
  if (exact) return key;
}

function inferredIndexType(value: SyntaxNode, exact: boolean) {
  if (value.type === 'as_expression') {
    const type = value.lastNamedChild;
    const operand = unwrapLiteral(value.firstNamedChild);
    if (operand && (type?.type === 'literal_type' || type?.type === 'predefined_type'))
      return literalUnionKey(type, operand);
    return;
  }
  const key = literalIndexType(value);
  if (exact || !key || key === 'string') return key;
  if (value.type === 'string' || value.type === 'template_string') return WIDENED_STRING;
  return key.startsWith('n:') ? 'number' : key;
}

function localIndexType(
  declaration: SyntaxNode,
  owner: SyntaxNode | null,
  evidence: BindingEvidence,
): boolean | string {
  const type = declaration.childForFieldName('type')?.lastNamedChild;
  if (type?.type === 'literal_type' && type.firstNamedChild)
    return literalIndexType(type.firstNamedChild) ?? true;
  const initial = indexInitializer(declaration.childForFieldName('value'));
  if (!initial) return !!type;
  const { node, exact } = initial;
  if (!type) {
    const fixed = exact || declaration.parent?.firstChild?.type === 'const';
    return inferredIndexType(node, fixed) ?? false;
  }
  if (type.type === 'union_type' || type.type === 'parenthesized_type')
    return literalUnionKey(type, node) ?? false;
  if (type.text !== 'string') return true;
  if (node.type === 'identifier')
    return initialParameter(
      declaration.parent,
      owner,
      canonicalTypeScriptName(node.text),
      evidence,
    );
  return literalMethodName(node) !== undefined;
}

/** A test, assignment or assertion can narrow an annotation to a numeric key. */
function unchangedBinding(
  statement: SyntaxNode,
  owner: SyntaxNode | null,
  name: string,
  evidence: BindingEvidence,
): boolean | string {
  const parameter = indexParameterValue(parameterNamed(owner, name));
  return evidenceBefore(statement, name, evidence.bindings, parameter, (previous) => {
    const local = previous.namedChildren.find(
      (child) =>
        child.type === 'variable_declarator' &&
        canonicalTypeScriptName(child.childForFieldName('name')?.text ?? '') === name,
    );
    // A subsequent declarator can assign to this key in the same statement.
    for (let next = local?.nextNamedSibling; next; next = next.nextNamedSibling)
      if (!preservesIndexType(next, name)) return false;
    if (local) return localIndexType(local, owner, evidence);
    if (!preservesIndexType(previous, name)) return false;
  });
}

function indexParameterValue(parameter: SyntaxNode | undefined) {
  if (!parameter) return false;
  const type = parameter.childForFieldName('type')?.lastNamedChild;
  if (
    parameter.type === 'required_parameter' &&
    type?.type === 'literal_type' &&
    type.firstNamedChild
  )
    return literalIndexType(type.firstNamedChild) ?? true;
  return true;
}

// Only follow an operand up to its first execution scope. A condition or
// another expression evaluated first can narrow or replace the binding.
function indexOperandFromName(
  subscript: SyntaxNode,
  name: string,
  evidence: BindingEvidence,
): IndexOperand | undefined {
  if (!simpleReceiver(subscript.childForFieldName('object'))) return;
  let value: boolean | string = false;
  for (let node = subscript; node.parent; node = node.parent) {
    const parent = node.parent;
    if (parent.type === 'arrow_function') {
      value = indexParameterValue(parameterNamed(parent, name));
      break;
    }
    if (parent.type === 'statement_block') {
      value = unchangedBinding(node, parent.parent, name, evidence);
      break;
    }
    if (parent.type === 'array') {
      if (!stableIndexBefore(node, name, evidence)) return;
    } else if (parent.firstNamedChild?.id !== node.id || !RECEIVER_PATH.has(parent.type)) break;
  }
  if (typeof value === 'string') return literalIndexBinding(subscript, value);
  if (value || outerTsIndexParameter(subscript, name)) return { kind: 'binding', value: name };
}

const RECEIVER_PATH = new Set([
  'subscript_expression',
  'member_expression',
  'call_expression',
  'parenthesized_expression',
  'expression_statement',
  'return_statement',
]);

function stringKey(value: string | undefined): 'string' | 'numeric-string' | undefined {
  if (value === undefined) return;
  return String(Number(value)) === value ? 'numeric-string' : 'string';
}

const mapProperties = new Set(Object.getOwnPropertyNames(Map.prototype).map(propertyToken));
// The Object interface in lib.es5.d.ts takes precedence over a string
// index. Legacy accessors on the host prototype need not be in that type.
const objectProperties = new Set(
  [
    'constructor',
    'toString',
    'toLocaleString',
    'valueOf',
    'hasOwnProperty',
    'isPrototypeOf',
    'propertyIsEnumerable',
  ].map(propertyToken),
);
const constructorProperties = new Set(
  [...Object.getOwnPropertyNames(Function.prototype), 'prototype'].map(propertyToken),
);
const arrayProperties = new Set(Object.getOwnPropertyNames(Array.prototype).map(propertyToken));

function literalStringKey(name: string | undefined): string | undefined {
  if (name === undefined) return;
  const token = propertyToken(name);
  return stringKey(name) === 'numeric-string' ? 'n:' + token : token;
}

/** A fixed nonnumeric prefix remains nonnumeric for every interpolation. A
 * purely interpolated template can have the type `${number}`. */
function templateIndex(node: SyntaxNode): string | undefined {
  const exact = literalStringKey(literalMethodName(node));
  if (exact) return exact;
  const first = node.firstNamedChild;
  if (
    first?.type === 'string_fragment' &&
    /^[a-z_$]/iu.test(first.text) &&
    !/^[in]/iu.test(first.text)
  )
    return 'string';
}

function widenedNumericOperand(node: SyntaxNode) {
  while (node.type === 'unary_expression') {
    const operator = node.childForFieldName('operator')?.text;
    if (operator !== '+' && operator !== '-') return;
    const operand = unwrapLiteral(node.childForFieldName('argument'));
    if (!operand) return;
    node = operand;
  }
  if (node.type === 'number') return node.text;
}

// TypeScript retains a sign applied directly to a literal, even in (+0).
// A grouped operand (+(0)) or a second sign widens the entire key to number.
function numericIndexType(node: SyntaxNode): string | undefined {
  const spelling = node.type === 'number' ? node.text : signedNumericLiteral(node);
  const literal = spelling ?? widenedNumericOperand(node);
  if (literal === undefined) return;
  const value = numericLiteralValue(literal);
  if (typeof value === 'number')
    return spelling === undefined ? 'number' : 'n:' + propertyToken(String(value));
  if (typeof value === 'bigint') return 'bigint';
}

function literalIndexType(node: SyntaxNode): string | undefined {
  switch (node.type) {
    case 'true':
    case 'false':
      return 'boolean';
    case 'null':
      return 'null';
    case 'arrow_function':
    case 'function_expression':
    case 'generator_function':
    case 'object':
    case 'array':
      return 'object';
    case 'string':
      return literalStringKey(literalMethodName(node));
    case 'template_string':
      return templateIndex(node);
    case 'number':
    case 'unary_expression':
      return numericIndexType(node);
  }
}

export function createTsIndexOperandClassifier(
  scriptLanguage?: string,
): ((subscript: SyntaxNode) => IndexOperand | undefined) | undefined {
  // An unannotated Vue script uses the TS grammar to parse JavaScript.
  if (scriptLanguage === '') return;
  const evidence: BindingEvidence = { parameters: new Map(), bindings: new Map() };
  return (subscript) => tsIndexOperand(subscript, evidence);
}

function followingAccess(receiver: SyntaxNode) {
  const access = receiver.parent;
  if (
    (access?.type === 'member_expression' || access?.type === 'subscript_expression') &&
    access.childForFieldName('object')?.id === receiver.id
  )
    return access;
}

/** Grouping ends optional chaining. In (xs[0]?.[1]).m(), m still
 * dereferences an undefined result unless the new chain is guarded. */
function guardedElement(subscript: SyntaxNode) {
  let access = followingAccess(outerParenthesizedExpression(subscript));
  if (!access?.children.some((child) => child.type === 'optional_chain')) return false;
  for (let depth = 0; access && depth < MAX_CHAIN_DEPTH; depth++) {
    const group = outerParenthesizedExpression(access);
    const next = followingAccess(group);
    if (
      next &&
      group.id !== access.id &&
      !next.children.some((child) => child.type === 'optional_chain')
    )
      return false;
    access = next;
  }
  return !access;
}

function literalIndexBinding(
  subscript: SyntaxNode,
  value: string | undefined,
): IndexOperand | undefined {
  // The guard belongs to the access after this subscript. An optional
  // subscript on the container does not guard the selected element.
  if ((value?.startsWith('n:p:') || value?.startsWith('<enum>.')) && guardedElement(subscript))
    return { kind: 'literal', value: optionalOperand(value) };
  if (value) return { kind: 'literal', value };
}

function tsIndexOperand(
  subscript: SyntaxNode,
  evidence: BindingEvidence,
): IndexOperand | undefined {
  let node = subscript.childForFieldName('index');
  while (node?.type === 'parenthesized_expression') {
    node = node.namedChildren.find((child) => child.type !== 'comment') ?? null;
  }
  if (!node) return;
  if (node.type === 'undefined') return { kind: 'literal', value: '<global>.undefined' };
  if (node.type === 'identifier') {
    const name = canonicalTypeScriptName(node.text);
    const declared = indexOperandFromName(subscript, name, evidence);
    if (declared) return declared;
    if (name === 'undefined') return { kind: 'literal', value: '<global>.undefined' };
  }
  const value =
    literalIndexType(node) ?? tsDeclaredIndexValue(node, subscript, evidence, literalStringKey);
  return literalIndexBinding(subscript, value);
}

function builtinArray(type: string, name: string, via: IndexRoute): boolean {
  if (type.endsWith('[]')) {
    const context = via.declarationContext;
    return (
      !context ||
      ![context.scope, context.useSite.inScope].some((scope) =>
        projectAugmentsArray(scope, context.indexes),
      )
    );
  }
  return (name === 'Array' || name === 'ReadonlyArray') && !via.hasDeclaration?.(name);
}

type OperandType = IndexKeyType | 'numeric-string' | 'property-key' | 'invalid';

function operandType(spelling: string): OperandType | undefined {
  if (INVALID_INDEX_TYPE_NAMES.has(spelling)) return 'invalid';
  if (spelling === 'numeric-string' || spelling.startsWith('n:')) return 'numeric-string';
  if (spelling === WIDENED_STRING || spelling.startsWith('p:') || spelling.startsWith('h:'))
    return 'string';
  const named = indexKeyType(spelling);
  if (named) return named;
  return stringKey(decodeStringLiteral(spelling) ?? undefined);
}

/** An unchanged generic operand can only use indices admitted by its declared bound. */
function parameterIndexType(via: IndexRoute): OperandType | undefined {
  const ctx = via.declarationContext;
  if (!ctx || via.operand?.kind !== 'type') return;
  const key = via.operand.value;
  const tree = ctx.indexes.scopeTree;
  for (
    let scope = tree.getScope(ctx.operandBinding?.declaredAtScope ?? ctx.useSite.inScope);
    scope;
    scope = tree.getParent(scope.id)
  ) {
    const { range } = scope;
    const owner = scope.ownedDefs.find(
      (def) =>
        def.declarationRange?.startLine === range.startLine &&
        def.declarationRange.startCol === range.startCol,
    );
    const parameter = (scope.typeParameters ?? owner?.typeParameters)?.find((p) => p.name === key);
    if (!parameter) continue;
    if (
      !parameter.bound ||
      parameter.bound === 'keyof any' ||
      (parameter.bound === 'PropertyKey' && !via.hasDeclaration?.('PropertyKey'))
    )
      return 'property-key';
    return indexKeyType(parameter.bound);
  }
}

function builtinKey(container: string, name: string, via: IndexRoute): IndexKeyType | undefined {
  if (builtinArray(container, name, via)) return 'number';
  if (name === 'Record' && !via.hasDeclaration?.(name))
    return indexKeyType(typeApplicationArguments(container)?.[0]);
}

function matchesIndex(key: IndexKeyType, operand: OperandType): boolean {
  if (operand === 'number' || operand === 'numeric-string')
    return key === 'number' || key === 'string';
  return operand === key;
}

export function namespaceFieldOwner(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  base: string,
  key: string,
) {
  const members = declaredNamespaceValue(base, key, site.inScope, indexes, site.atRange);
  const member = members?.size === 1 && members.values().next().value;
  if (member) return namespaceElement(member, indexes);
}

/** A namespace export keeps its own annotation or constructed type. */
function namespaceElement(member: NamespaceMember, indexes: ScopeResolutionIndexes) {
  const binding = indexes.scopeTree.getScope(member.scope)?.typeBindings.get(member.local);
  const at = member.def.nameRange;
  if (
    !binding?.bindingRange ||
    !at ||
    binding.bindingRange.startLine !== at.startLine ||
    binding.bindingRange.startCol !== at.startCol
  )
    return;
  const { declaredAtScope: scope, rawName, lookupPosition: position } = binding;
  const def =
    binding.source === 'constructor-inferred'
      ? classValue(scope, rawName, indexes, position)
      : binding.source === 'annotation' &&
        declaredIndexResult(rawName, { scope, indexes, position });
  if (def && (def.type === 'Class' || def.type === 'Interface'))
    return { def, declaredSpelling: rawName };
}

function indexedResult(signature: IndexSignature, kind: OperandType) {
  return signature.numericValue && matchesIndex('number', kind)
    ? signature.numericValue
    : signature.value;
}

function constructedIndexOwner(
  signature: NonNullable<ReturnType<typeof boundIndexSignature>>,
  name: string,
  indexes: ScopeResolutionIndexes,
) {
  const def = classValue(signature.scope, name, indexes, signature.def.declarationRange);
  if (def?.type === 'Class') return { def, declaredSpelling: name };
}

function prototypeElement(
  signature: IndexSignature,
  operand: string,
  token: string,
  kind: OperandType,
) {
  const member = mayNameProperty(
    signature.namedProperties,
    { kind: 'literal', value: operand },
    token,
  );
  if (member === 'unknown') return;
  if (member) return member.value;
  if (signature.key && matchesIndex(signature.key, kind)) return indexedResult(signature, kind);
}

function staticElement(signature: IndexSignature, token: string, kind: OperandType) {
  const fields = signature.staticIndex;
  if (!fields) return;
  const named = fields.properties?.[token];
  if (named !== undefined) return named;
  if (objectProperties.has(token) || constructorProperties.has(token)) return;
  if (fields.number && matchesIndex('number', kind)) return fields.number;
  if (matchesIndex('string', kind)) return fields.string;
}

/** An indexed constructor is a value. Resolve the result type at its declaration. */
export function staticIndexOwner(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  base: string,
  operand?: IndexOperand,
  prototype = false,
) {
  if (operand?.kind !== 'literal') return;
  const token = exactProperty({ kind: operand.kind, value: operand.value });
  // A widened numeric operand selects the index signature without naming a field.
  if (
    !token ||
    (token !== 'number' && !/^[hp]:/u.test(token)) ||
    (prototype && objectProperties.has(token))
  )
    return;
  const owner = boundStaticIndex(base, token, {
    scope: site.inScope,
    position: site.atRange,
    indexes,
  });
  if (!owner) return;
  if (owner.member && !prototype) return namespaceElement(owner.member, indexes);
  const kind = operandType(operand.value);
  if (!kind) return;
  const { signature } = owner;
  const value = prototype
    ? prototypeElement(signature, operand.value, token, kind)
    : staticElement(signature, token, kind);
  if (!value) return;
  if (typeof value !== 'string')
    return constructedIndexOwner(signature, value.constructed, indexes);
  if (prototype && signature.def.typeParameters?.some((parameter) => parameter.name === value))
    return;
  const def = declaredIndexResult(
    value,
    {
      scope: signature.scope,
      position: signature.def.declarationRange,
      indexes,
    },
    prototype,
  );
  if (def?.type === 'Class' || def?.type === 'Interface') return { def, declaredSpelling: value };
}

function mayNameProperty(
  properties: readonly IndexProperty[] | undefined,
  operand: NonNullable<IndexRoute['operand']>,
  token: string | undefined,
): IndexProperty | 'unknown' | undefined {
  if (!properties) return;
  // An older cache may have recorded the presence or names of members without their types.
  if (!Array.isArray(properties) || typeof properties[0] === 'string') return 'unknown';
  if (operand.kind === 'literal' && operand.value === 'string') return 'unknown';
  if (operand.kind === 'type') {
    const name = decodeStringLiteral(operand.value);
    return properties.find((property) => property.name === name);
  }
  if (token) return properties.find((property) => propertyToken(property.name) === token);
}

function exactProperty(operand: NonNullable<IndexRoute['operand']>): string | undefined {
  if (operand.kind === 'literal') return operand.value.replace(/^n:(?:optional:)?/u, '');
  const name = decodeStringLiteral(operand.value);
  if (name !== null) return propertyToken(name);
}

function namedElement(
  container: string,
  name: string,
  via: IndexRoute,
  token: string | undefined,
  previous: string | undefined,
): string | undefined {
  const context = via.declarationContext;
  // An Array member, such as length or push, is not the element the array holds.
  const arrayMember =
    token &&
    (arrayProperties.has(token) || objectProperties.has(token)) &&
    builtinArray(container, name, via);
  if (arrayMember) return via.rejectOperand?.();
  if (token && objectProperties.has(token)) return previous;
  if (token && (name === 'Map' || name === 'ReadonlyMap') && mapProperties.has(token))
    return previous;
  if (
    via.hasDeclaration?.('Object') ||
    (context && allowsImplicitIndex(context.useSite.inScope, context.indexes))
  )
    return previous;
  return via.rejectOperand?.();
}

function optionalOperand(value: string): string {
  if (value.startsWith('n:p:')) return 'n:optional:' + value.slice(2);
  return value.startsWith('<enum>.') ? 'optional:' + value : value;
}

function resolveEnumOperand(via: IndexRoute): IndexRoute {
  const ctx = via.declarationContext;
  if (!ctx) return via;
  const member = enumIndexValue(via.operand?.value, ctx.useSite, ctx.indexes);
  if (!member) return via;
  const value = literalStringKey(member.name);
  if (!value) return via;
  return {
    ...via,
    operand: { kind: 'literal', value: member.optional ? optionalOperand(value) : value },
  };
}

function enumRecordKeys(container: string, via: IndexRoute): readonly string[] | undefined {
  if (!via.declarationContext || !container.startsWith('Record<') || via.hasDeclaration?.('Record'))
    return;
  const key = typeApplicationArguments(container)?.[0];
  return key ? boundIndexSignature(key, via.declarationContext)?.enumKeys : undefined;
}

function rejectsEnumRecordKey(
  container: string,
  via: IndexRoute,
  token: string | undefined,
  operand: OperandType,
): boolean {
  const keys = enumRecordKeys(container, via);
  if (!keys) return false;
  if (token?.startsWith('p:') || token?.startsWith('h:'))
    return !keys.some((key) => propertyToken(key) === token);
  if (operand === 'string' && keys.every((k) => stringKey(k) === 'numeric-string')) return true;
  return operand === 'symbol' || operand === 'property-key';
}

function tsOperandType(value: string, via: IndexRoute): OperandType | undefined {
  if (value === '<global>.symbol') return via.hasDeclaration?.('Symbol') ? undefined : 'symbol';
  return operandType(value) ?? parameterIndexType(via);
}

function indexedTupleElement(
  slots: readonly string[],
  via: IndexRoute,
  container: string,
  signature?: ReturnType<typeof boundIndexSignature>,
): string | undefined {
  if (!via.operand) return;
  const index = tupleIndex(exactProperty(via.operand));
  if (index === undefined) return;
  const context = via.declarationContext;
  function indexedTupleAlias(name: string) {
    if (!context || signature?.def.typeParameters?.some((param) => param.name === name)) return;
    const scope = signature?.scope ?? context.scope;
    if (bindsTypeParameter(scope, name, context.indexes)) return;
    signature = boundIndexSignature(name, {
      scope,
      indexes: context.indexes,
      position: signature?.def.declarationRange ?? context.position,
    });
    if (!signature?.def.typeParameters?.length) return signature?.tuple;
  }
  const element = tupleElement(slots, index, false, indexedTupleAlias);
  if (!element) return;
  const optional = element.endsWith('?');
  if (optional && !via.operand.value.startsWith('n:optional:')) return;
  const value = optional ? element.slice(0, -1) : element;
  if (!context) return value;
  const slot = signature
    ? signatureElement(signature, container, context, value, via.selectedMember)
    : value;
  // An in-bounds slot can have a private owner. Validate the position without
  // publishing the inaccessible spelling as a name in the consumer.
  if (signature && !slot && via.rejectOperand) return 'unknown';
  if (!slot || bindsTypeParameter(context.scope, slot, context.indexes)) return;
  const alias = boundIndexSignature(slot, context);
  return alias?.tuple ? signatureTuple(alias, slot, context, alias.tuple) : slot;
}

function checkedTsElement(
  container: string,
  via: ElementAccessRoute,
  previous: string | undefined,
): string | undefined {
  if (via.kind !== 'index') return previous;
  const tuple = tupleElements(container);
  if (tuple) {
    // The chain walker probes whether an intermediate spelling is itself indexable.
    if (!via.operand && !via.declarationContext) return container;
    return indexedTupleElement(tuple, resolveEnumOperand(via), container) ?? via.rejectOperand?.();
  }
  if (
    (container.startsWith('readonly') || container.startsWith('[')) &&
    container.endsWith('[]') &&
    builtinArray(container, '', via)
  )
    previous = writtenArrayElement(container) ?? previous;
  if (!via.operand) return previous;
  if (via.operand.value === '<global>.undefined')
    return via.hasDeclaration?.('undefined') ? previous : via.rejectOperand?.();
  const resolved = resolveEnumOperand(via);
  const operand = tsOperandType(resolved.operand?.value ?? via.operand.value, resolved);
  if (operand === 'invalid') return via.rejectOperand?.();
  const context = via.declarationContext;
  if (!operand || !context) return previous;
  return selectedTsElement(container, resolved, previous, context, operand);
}

function broadTypeParameter(
  name: string,
  context: NonNullable<IndexRoute['declarationContext']>,
): boolean {
  const tree = context.indexes.scopeTree;
  for (let at = tree.getScope(context.scope); at; at = tree.getParent(at.id)) {
    const owner = at.ownedDefs.find(
      (d) =>
        d.declarationRange?.startLine === at.range.startLine &&
        d.declarationRange.startCol === at.range.startCol,
    );
    const parameter = (at.typeParameters ?? owner?.typeParameters)?.find((p) => p.name === name);
    if (parameter)
      return (
        !parameter.bound ||
        parameter.bound === 'keyof any' ||
        (parameter.bound === 'PropertyKey' &&
          !lookupNameClaim(at.id, 'PropertyKey', context.indexes, {
            purpose: 'type',
            position: context.position,
          }).bindings.length)
      );
  }
  return false;
}

function unresolvedIndexDomain(
  container: string,
  via: IndexRoute,
  previous: string | undefined,
  signature: ReturnType<typeof boundIndexSignature>,
  mapped: string | undefined,
  token: string | undefined,
): string | undefined {
  const name = container.split('<', 1)[0].trim();
  if (signature?.mappedKey) {
    const context = via.declarationContext;
    if (!context || !mapped || !broadTypeParameter(mapped, context)) return previous;
    if (via.operand?.value === mapped)
      return signatureElement(signature, container, context, signature.value);
  }
  const nativeMap = (name === 'Map' || name === 'ReadonlyMap') && !via.hasDeclaration?.(name);
  if (!signature && !nativeMap) return previous;
  return namedElement(container, name, via, token, previous);
}

function constrainedTuple(name: string, context: NonNullable<IndexRoute['declarationContext']>) {
  const owner = typeParameterAt(context.scope, name, context.indexes);
  // A name in a constraint belongs to the scope that introduced the type parameter.
  if (owner?.scope.id !== context.scope || !owner.parameter.bound) return;
  return tupleElements(owner.parameter.bound);
}

function indexMemberElement(
  signature: NonNullable<ReturnType<typeof boundIndexSignature>>,
  member: IndexProperty,
  container: string,
  via: IndexRoute,
  context: NonNullable<IndexRoute['declarationContext']>,
) {
  if (typeof member.value !== 'object')
    return signatureElement(signature, container, context, member.value, via.selectedMember);
  const owner = constructedIndexOwner(signature, member.value.constructed, context.indexes);
  if (owner && via.selectedMember && context.useSite.atRange)
    indexedOwners.set(context.useSite.atRange, owner);
}

function selectedTsElement(
  container: string,
  via: IndexRoute,
  previous: string | undefined,
  context: NonNullable<IndexRoute['declarationContext']>,
  operand: OperandType,
): string | undefined {
  if (!via.operand) return previous;
  const name = container.split('<', 1)[0].trim();
  const parameter = name === container && bindsTypeParameter(context.scope, name, context.indexes);
  const signature = parameter ? undefined : boundIndexSignature(name, context);
  const tuple = parameter ? constrainedTuple(name, context) : signature?.tuple;
  if (tuple) return indexedTupleElement(tuple, via, container, signature) ?? via.rejectOperand?.();
  const mapped =
    signature?.mappedKey && signatureElement(signature, container, context, signature.mappedKey);
  const key = signature?.key ?? indexKeyType(mapped) ?? builtinKey(container, name, via);
  const token = exactProperty(via.operand);
  if (rejectsEnumRecordKey(container, via, token, operand))
    return namedElement(container, name, via, token, previous);
  const member = mayNameProperty(signature?.namedProperties, via.operand, token);
  if (member === 'unknown') return previous;
  if (member && signature) return indexMemberElement(signature, member, container, via, context);
  if (!key) return unresolvedIndexDomain(container, via, previous, signature, mapped, token);
  if (!matchesIndex(key, operand)) return namedElement(container, name, via, token, previous);
  if (!signature?.value || (token && objectProperties.has(token))) return previous;
  return signatureElement(
    signature,
    container,
    context,
    indexedResult(signature, operand),
    via.selectedMember,
  );
}

export function tsElementType(container: string, via: ElementAccessRoute): string | undefined {
  if (via.kind === 'await') return tsAwaitedType(container);
  // A namespace qualifier may denote an arbitrary published type, including
  // a shadowed built-in. The qualifier alone cannot prove which argument it yields.
  const qualified = container.includes('.') && container.split('<', 1)[0].includes('.');
  const previous = qualified ? undefined : indexOnlyElementType(container, via);
  if (
    !previous &&
    (container.includes('<') || container.includes('.') || container.endsWith('[][]'))
  )
    return validateTsIndexElement(container, via);
  return checkedTsElement(container, via, previous);
}

/** A validator can follow written arrays, built-ins and declared signatures through nested indices. */
export function validateTsIndexElement(
  container: string,
  via: ElementAccessRoute,
  arrayKeys: 'type' | 'runtime' = 'type',
): string | undefined {
  if (via.kind !== 'index') return;
  const name = container.split('<', 1)[0].trim();
  let element: string | undefined;
  if (builtinArray(container, name, via)) {
    // A type-level number index also accepts fractions and negatives. A runtime
    // array index always has a short decimal token, never a hashed property key.
    if (
      arrayKeys === 'runtime' &&
      via.operand?.kind === 'literal' &&
      via.operand.value.startsWith('n:')
    ) {
      const token = exactProperty(via.operand);
      if (!token?.startsWith('p:') || !isArrayElementIndex(Number(token.slice(2)))) {
        return via.rejectOperand?.();
      }
    }
    element = container.endsWith('[]')
      ? container.slice(0, -2).trimEnd()
      : typeApplicationArguments(container)?.[0];
  } else if (name === 'Record' && !via.hasDeclaration?.(name)) {
    element = typeApplicationArguments(container)?.[1];
  }
  return checkedTsElement(container, via, element);
}
