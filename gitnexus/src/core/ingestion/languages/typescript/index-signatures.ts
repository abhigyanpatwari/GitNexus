import { soleBindingDefinition } from 'gitnexus-shared/scope-resolution/name-claims.js';
import { isArrayElementIndex } from '../../utils/ecmascript-literals.js';
import {
  type BindingRef,
  type SourcePosition,
  type TypeRef,
  type MixedChainStep,
  type ParsedFile,
  type Scope,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import { createHash } from 'node:crypto';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import {
  bindsTypeParameter,
  claimedClassValue,
  findClassBindingInScope,
  lookupNameClaim,
  moduleScopeIdOf,
} from '../../scope-resolution/scope/walkers.js';
import {
  type NamespaceMember,
  namespaceFamilyOwner,
  publishedNamespaceMember,
  publishedTypeMember,
} from '../../scope-resolution/scope/published-namespace-member.js';
import { hasMethodModifier, isStaticField } from './callable-fields.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { MAX_CHAIN_DEPTH } from '../../utils/call-analysis.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import {
  canonicalTypeScriptName,
  canonicalTypeSpelling,
  qualifiedHeritageName,
  SIMPLE_IDENT_RE,
  hasParameterPropertyModifier,
  literalMethodName,
  unwrapLiteral,
  unwrappedType,
  isValueIdentifier,
} from './identifiers.js';
import {
  callStrictNullChecks,
  checksIndexedReads,
  globalArrayMembers,
  projectAugmentsArray,
} from './global-declarations.js';
import { classMemberBindings } from './projection-declarations.js';
import { declaredClassKey } from './index-values.js';
import { newExprConstructorName, normalizeDestructureParamType } from './param-destructuring.js';
import { enumArgument } from './enum-arguments.js';
import { isTypeKeyword, literalValue, primitiveAlternatives } from './argument-evidence.js';
import { resolveTsTarget } from './import-target.js';
import { indexedInvocationFiles, registerIndexedInvocations } from './indexed-invocations.js';
import { declarationScope } from './module-kind.js';
import {
  isReadonlySequence,
  numericTupleElement,
  isNumberParameter,
  GUARDED_NUMBER_PARAMETER,
  type TupleIndex,
  widenedIndex,
  tupleElement,
  tupleElements,
  writtenArrayElement,
} from './tuple-elements.js';
import { isNamedType, tsAppliedName } from './interpret.js';
import { withoutTypeComments } from '../../utils/type-parameters.js';

const INDEX_SIGNATURE_BODIES = new Set(['interface_body', 'object_type', 'class_body']);
const DECLARATION_WRAPPERS = new Set([
  'export_statement',
  'expression_statement',
  'ambient_declaration',
]);

export type IndexKeyType = 'number' | 'string' | 'symbol';
type IndexValue = string | { constructed: string };
export interface IndexProperty {
  name: string;
  value?: IndexValue;
  optional?: true;
}
export interface IndexSignature {
  staticIndex?: {
    string?: string;
    number?: string;
    properties?: Record<string, IndexValue | { optional: IndexValue } | null>;
  };
  tuple?: readonly string[];
  readonlyTuple?: true;
  readonlyArray?: true;
  /** Array aliases expose their element under numeric keys. A named array can be shadowed. */
  array?: true | 'Array' | 'ReadonlyArray';
  key?: IndexKeyType;
  enumKeys?: readonly string[];
  mappedKey?: string;
  /** Every property of an optional mapped type needs a guarded read. */
  optional?: true;
  base?: string;
  value?: string;
  numericValue?: string;
  namedProperties?: IndexProperty[];
  /** Declarations in separately written module or namespace bodies may merge. */
  mergeRegion?: string;
}
export type IndexSignatures = Record<string, IndexSignature>;
type IndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;
type Context = NonNullable<IndexRoute['declarationContext']>;
type DeclarationContext = Pick<Context, 'scope' | 'indexes' | 'position'>;
interface TupleApplication {
  signature: DeclaredSignature;
  container: string;
  outer?: ProjectionContext['outer'];
}
export type ProjectionContext = DeclarationContext & {
  /** Each argument is written in its enclosing alias. The original container
   * still supplies the caller's arguments at the end of the chain. */
  outer?: {
    signature: DeclaredSignature;
    args: readonly string[];
    outer?: ProjectionContext['outer'];
  };
  useSite?: Context['useSite'];
  onPrivateType?: () => void;
};
interface DeclaredSignature extends IndexSignature {
  namespaceMember?: NamespaceMember;
  def: SymbolDefinition;
  scope: ScopeId;
}
interface AliasApplication {
  signature: DeclaredSignature;
  source: TypeRef;
  spelling: string;
}
interface SignatureIndex {
  byId: ReadonlyMap<string, DeclaredSignature>;
  merged: ReadonlySet<string>;
  extensions: ReadonlyMap<string, DeclaredSignature>;
  mergedArrays?: ReadonlyMap<string, DeclaredSignature>;
}
const signaturesByTree = new WeakMap<ScopeResolutionIndexes['scopeTree'], SignatureIndex>();

export function indexKeyType(spelling: string | undefined): IndexKeyType | undefined {
  if (spelling === 'number' || spelling === 'string' || spelling === 'symbol') return spelling;
}

function arrayAlias(value: SyntaxNode): IndexSignature | undefined {
  if (value.type === 'generic_type') {
    const name = canonicalTypeScriptName(value.childForFieldName('name')?.text ?? '');
    if (name !== 'Array' && name !== 'ReadonlyArray') return;
    const args = typeApplicationArguments(canonicalTypeSpelling(value.text));
    const element = args?.length === 1 && tupleElement(args, 0);
    if (element) return { key: 'number', array: name, value: element };
  }
  if (value.type === 'array_type' || value.type === 'readonly_type') {
    const element = writtenArrayElement(canonicalTypeSpelling(value.text));
    if (element)
      return value.type === 'readonly_type'
        ? { key: 'number', array: true, readonlyArray: true, value: element }
        : { key: 'number', array: true, value: element };
  }
}

/** Index choices depend on declaration ownership and inherited members. */
function soleIndexSignature(declaration: SyntaxNode): IndexSignature | undefined {
  const body = unwrappedType(
    declaration.childForFieldName('body') ?? declaration.childForFieldName('value'),
  );
  if (body?.type === 'tuple_type' || body?.type === 'readonly_type') {
    const tuple = tupleElements(body.text);
    if (tuple) return body.type === 'readonly_type' ? { tuple, readonlyTuple: true } : { tuple };
  }
  if (!body) return;
  if (!INDEX_SIGNATURE_BODIES.has(body.type)) return arrayAlias(body);
  const heritage = declaration.namedChildren.find(
    (n) => n.type === 'extends_type_clause' || n.type === 'class_heritage',
  );
  if (body.type === 'class_body') return declaredClassIndices(body, heritage);
  if (heritage) return inheritedIndexSignature(declaration, heritage, body);
  const mapped = mappedIndexSignature(body, declaration);
  if (mapped) return mapped;
  return signatureFromMembers(body, declaration);
}

/** Forward unchanged type parameters through a single, empty interface extension. */
function inheritedIndexSignature(
  declaration: SyntaxNode,
  heritage: SyntaxNode,
  body: SyntaxNode,
): IndexSignature | undefined {
  if (declaration.type !== 'interface_declaration' || body.namedChildren.some((n) => !n.isExtra))
    return;
  const parents = heritage.namedChildren.filter((n) => !n.isExtra);
  if (parents.length !== 1) return;
  const base = parents[0];
  const parameters =
    declaration.childForFieldName('type_parameters')?.namedChildren.filter((n) => !n.isExtra) ?? [];
  if (base.type === 'type_identifier' && !parameters.length)
    return { base: canonicalTypeScriptName(base.text) };
  const name = base.childForFieldName('name'),
    args = base.childForFieldName('type_arguments')?.namedChildren.filter((n) => !n.isExtra);
  if (
    base.type !== 'generic_type' ||
    name?.type !== 'type_identifier' ||
    args?.length !== parameters.length
  )
    return;
  if (
    args.every(
      (a, i) =>
        a.type === 'type_identifier' && a.text === parameters[i].childForFieldName('name')?.text,
    )
  )
    return { base: canonicalTypeScriptName(name.text) };
}

// A key constraint such as K extends keyof T can inherit an optional
// property from T. A literal remap does not remove that modifier. When
// the source depends on a type parameter, require a guard or explicit -?.
/** A plain mapped field preserves optionality. Only an explicit modifier changes it. */
export function mappedOptionalModifier(annotation: string | undefined) {
  if (annotation === 'opting_type_annotation' || annotation === 'adding_type_annotation')
    return true;
  if (annotation === 'omitting_type_annotation') return false;
}

function mappedOptionality(
  declaration: SyntaxNode,
  domain: string,
  annotation: string | undefined,
  alias: SyntaxNode | null | undefined,
): true | undefined {
  if (mappedOptionalModifier(annotation)) return true;
  if (annotation !== 'type_annotation' || alias?.type !== 'literal_type') return;
  const name = (parameter: SyntaxNode) =>
    canonicalTypeScriptName(parameter.childForFieldName('name')?.text ?? '');
  const key = declaration
    .childForFieldName('type_parameters')
    ?.namedChildren.find((p) => name(p) === domain);
  const constraint = key?.childForFieldName('constraint');
  if (!constraint || constraint.lastNamedChild?.type === 'predefined_type') return;
  const referenced = new Set(
    constraint.descendantsOfType('type_identifier').map((id) => canonicalTypeScriptName(id.text)),
  );
  if (!referenced.size) return;
  for (let at: SyntaxNode | null = declaration; at; at = at.parent) {
    if (at.childForFieldName('type_parameters')?.namedChildren.some((p) => referenced.has(name(p))))
      return true;
  }
}

function mappedIndexSignature(
  body: SyntaxNode,
  declaration: SyntaxNode,
): IndexSignature | undefined {
  const members = body.namedChildren.filter((n) => !n.isExtra);
  if (members.length !== 1 || members[0].type !== 'index_signature') return;
  const item = members[0],
    clause = item.namedChildren.find((n) => n.type === 'mapped_type_clause');
  const domain = clause?.childForFieldName('type');
  if (domain?.type !== 'type_identifier' || item.hasError) return;
  const value = mappedResultSpelling(item, clause);
  if (!value) return;
  const mappedKey = canonicalTypeScriptName(domain.text);
  const alias = unwrappedType(clause.childForFieldName('alias'));
  const optional = mappedOptionality(
    declaration,
    mappedKey,
    item.childForFieldName('type')?.type,
    alias,
  );
  // A literal remap declares one property even when the source domain is
  // never. The original keys must not fall through to a broad signature.
  if (alias?.type === 'literal_type') {
    const key = literalValue(alias.text);
    if (typeof key === 'string' || typeof key === 'number')
      return { namedProperties: [{ name: String(key), value, optional }] };
    return;
  }
  if (
    alias &&
    (alias.type !== 'type_identifier' ||
      canonicalTypeScriptName(alias.text) !==
        canonicalTypeScriptName(clause.childForFieldName('name')?.text ?? ''))
  )
    return;
  return { mappedKey, value, optional };
}

// The iteration variable is not visible outside the mapped type. Preserve
// the independent parts of a tuple or application, without resolving the
// variable as a same-name class or changing a qualified name like NS.P.
function mappedResultSpelling(item: SyntaxNode, clause: SyntaxNode) {
  const annotation = item.childForFieldName('type');
  const value = resultSpelling(item, annotation);
  const name = canonicalTypeScriptName(clause.childForFieldName('name')?.text ?? '');
  if (!annotation || !name || !value?.includes(name)) return value;
  const type = unwrappedType(annotation.lastNamedChild);
  if (!type) return;
  const text = type.text;
  let from = 0;
  let result = '';
  for (const id of annotation.descendantsOfType('type_identifier')) {
    if (id.parent?.type === 'nested_type_identifier' || canonicalTypeScriptName(id.text) !== name)
      continue;
    result += text.slice(from, id.startIndex - type.startIndex) + 'unknown';
    from = id.endIndex - type.startIndex;
  }
  return from ? canonicalTypeSpelling(result + text.slice(from)) : value;
}

function memberName(node: SyntaxNode, name = node.childForFieldName('name')): string | undefined {
  if (name?.type === 'property_identifier') return canonicalTypeScriptName(name.text);
  return (
    literalMethodName(name) ??
    (name?.type === 'computed_property_name' ? declaredClassKey(name) : undefined)
  );
}

function indexedTypeName(node: SyntaxNode | null | undefined) {
  const type = unwrappedType(node);
  if (type?.type === 'type_identifier') return canonicalTypeScriptName(type.text);
  if (type?.type === 'nested_type_identifier') return qualifiedHeritageName(type);
}

function resultSpelling(
  member: SyntaxNode,
  annotation = member.childForFieldName('type'),
): string | undefined {
  const value = unwrappedType(annotation?.lastNamedChild);
  if (value?.type === 'predefined_type') return canonicalTypeScriptName(value.text);
  return indexedResultType(value);
}

function numericPropertyName(name: string | undefined) {
  return name !== undefined && String(Number(name)) === name;
}

function optionalIndexMember(member: SyntaxNode | undefined) {
  return (
    member?.type === 'optional_parameter' || member?.children.some((child) => child.type === '?')
  );
}

function recordNamedProperty(
  fact: IndexSignature,
  name: string,
  value?: IndexValue,
  member?: SyntaxNode,
) {
  fact.namedProperties ??= [];
  const property: IndexProperty = { name, value };
  if (optionalIndexMember(member)) property.optional = true;
  fact.namedProperties.push(property);
}

// Index signatures and literal property names need explicit lookup. Keep
// ordinary identifier-only shapes out of the index member list.
function isIndexCandidate(member: SyntaxNode) {
  if (member.type === 'index_signature') return true;
  const node = member.childForFieldName('name');
  const name = memberName(member, node);
  if (name === undefined) return false;
  return (
    node?.type === 'string' || node?.type === 'computed_property_name' || numericPropertyName(name)
  );
}

// TypeScript selects the getter on reads regardless of declaration order.
// Visit setters last so a setter alone still hides an index at its own key.
function* readableIndexMembers(members: readonly SyntaxNode[]) {
  let setters: SyntaxNode[] | undefined;
  for (const member of members) {
    if (
      (member.type === 'method_definition' || member.type === 'method_signature') &&
      hasMethodModifier(member, 'set')
    ) {
      setters ??= [];
      setters.push(member);
    } else yield member;
  }
  if (setters) yield* setters;
}

const arrayInterfaceNames = new Set(['Array', 'ReadonlyArray', 'ArrayConstructor']);

function arrayAugmentation(declaration: SyntaxNode, body: SyntaxNode): IndexSignature | undefined {
  if (declaration.type !== 'interface_declaration' || body.hasError) return;
  const name = canonicalTypeScriptName(declaration.childForFieldName('name')?.text ?? '');
  // An empty augmentation proves the declaration adds no numeric
  // properties. An absent signature leaves that question open.
  if (arrayInterfaceNames.has(name)) return { namedProperties: [] };
}

function signatureFromMembers(
  body: SyntaxNode,
  declaration: SyntaxNode,
): IndexSignature | undefined {
  const members = body.namedChildren;
  const fact: IndexSignature | undefined = members.some(isIndexCandidate)
    ? {}
    : arrayAugmentation(declaration, body);
  if (!fact) return;
  for (const member of readableIndexMembers(members)) {
    if (member.isExtra) continue;
    if (member.type === 'index_signature') {
      const key = indexKeyType(member.childForFieldName('index_type')?.text);
      if (!key || !addIndexDomain(fact, key, resultSpelling(member))) return;
      continue;
    }
    if (member.type !== 'property_signature' && member.type !== 'method_signature') return;
    const name = memberName(member);
    if (name === undefined) return;
    recordNamedProperty(fact, name, indexPropertyValue(member), member);
  }
  return fact;
}

/** Hash UTF-16 code units so even lone surrogates retain distinct identities. */
export function propertyToken(name: string): string {
  if (name.length <= 64 && /^[$\w]+$/.test(name)) return 'p:' + name;
  return 'h:' + createHash('sha256').update(name, 'utf16le').digest('hex');
}

// The Object interface in lib.es5.d.ts takes precedence over a string
// index. Legacy accessors on the host prototype need not be in that type.
export const objectProperties = new Set(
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

// A local value or global augmentation can replace the built-in Array.
// Confirm that binding when scope indexes are available.
function arrayClassIndex(argumentsNode: SyntaxNode): string | undefined {
  const args = argumentsNode.namedChildren.filter((n) => !n.isExtra);
  if (args.length !== 1) return;
  return indexedResultType(args[0]);
}

function indexedResultType(node: SyntaxNode | null | undefined) {
  const element = unwrappedType(node);
  if (
    element?.type === 'tuple_type' ||
    element?.type === 'array_type' ||
    element?.type === 'readonly_type'
  )
    return canonicalTypeSpelling(element.text);
  if (element?.type !== 'generic_type') return indexedTypeName(element);
  const name = indexedTypeName(element.childForFieldName('name'));
  const application = element.childForFieldName('type_arguments');
  if (name && application && !element.hasError)
    return name + canonicalTypeSpelling(application.text);
}

// Retain the extends application. Only after imports and heritage have
// resolved can a base's exact fields be checked against a derived index.
function recordClassIndexBase(
  fact: IndexSignature,
  members: readonly SyntaxNode[],
  parent?: SyntaxNode,
) {
  // A derived class can inherit an index without declaring any members.
  if (!parent) return members.some((m) => m.type === 'index_signature');
  const base = parent.childForFieldName('value');
  if (base?.type !== 'identifier' && base?.type !== 'member_expression') return false;
  const name = canonicalTypeSpelling(base.text);
  const args = parent.childForFieldName('type_arguments');
  const array = args && base.type === 'identifier' && name === 'Array' && arrayClassIndex(args);
  if (array) {
    fact.base = `Array<${array}>`;
    // A declared instance number index overrides the built-in element.
    const overrides = members.some(
      (m) =>
        m.type === 'index_signature' &&
        !isStaticField(m) &&
        m.childForFieldName('index_type')?.text === 'number',
    );
    if (!overrides) {
      // Mark only the synthetic index so a local base can discard it.
      fact.array = 'Array';
      addIndexDomain(fact, 'number', array);
    }
    return true;
  }
  fact.base = name + (args ? canonicalTypeSpelling(args.text) : '');
  return true;
}

// An override hides one inherited property before duplicate declarations
// within the same class are checked.
function withAnonymousBaseFields(members: readonly SyntaxNode[], fields: readonly SyntaxNode[]) {
  const statics = new Set<string>();
  const instances = new Set<string>();
  const keys = (member: SyntaxNode) => (isStaticField(member) ? statics : instances);
  for (const member of members) {
    const name = memberName(member);
    if (name !== undefined) keys(member).add(name);
  }
  const visible = [...members];
  for (const field of fields) {
    const name = memberName(field);
    if (name === undefined || !keys(field).has(name)) visible.push(field);
  }
  return visible;
}

/** An anonymous class expression has no named heritage target. Its fields
 * can use the surrounding scope when neither class introduces type names. */
function declaredClassIndices(body: SyntaxNode, heritage?: SyntaxNode) {
  const parent = heritage?.namedChildren.find((child) => child.type === 'extends_clause');
  const base = parent && unwrapLiteral(parent.childForFieldName('value'));
  if (
    base?.type === 'class' &&
    !base.childForFieldName('name') &&
    !base.childForFieldName('type_parameters') &&
    !body.parent?.childForFieldName('type_parameters') &&
    !base.namedChildren.some((child) => child.type === 'class_heritage')
  ) {
    const fields = base.childForFieldName('body')?.namedChildren;
    if (fields?.every((m) => m.isExtra || m.type === 'public_field_definition'))
      return classIndices(withAnonymousBaseFields(body.namedChildren, fields));
  }
  return classIndices(body.namedChildren, parent);
}

function classIndices(
  members: readonly SyntaxNode[],
  parent?: SyntaxNode,
): IndexSignature | undefined {
  const fact: IndexSignature = {};
  const indexed = recordClassIndexBase(fact, members, parent);
  let instanceKnown = true;
  let staticKnown = true;
  for (const member of indexed ? readableIndexMembers(members) : members) {
    if (member.isExtra || member.type === 'class_static_block') continue;
    // A computed key on one side cannot replace a field on the other.
    if (recordClassMember(fact, member, indexed)) continue;
    if (isStaticField(member)) staticKnown = false;
    else instanceKnown = false;
  }
  if (!staticKnown) delete fact.staticIndex;
  if (!instanceKnown) return fact.staticIndex && { base: fact.base, staticIndex: fact.staticIndex };
  if (fact.base || fact.key || fact.staticIndex || fact.namedProperties) return fact;
}

function recordClassMember(fact: IndexSignature, member: SyntaxNode, indexed: boolean) {
  if (member.type === 'index_signature') return !indexed || addClassIndex(fact, member);
  const field = member.type === 'public_field_definition';
  if (!indexed && !field && member.type !== 'method_definition') return true;
  const first = member.firstChild;
  const plain = first?.type === 'property_identifier';
  const node = plain ? first : member.childForFieldName('name');
  if (node?.type === 'private_property_identifier') return true;
  if (!indexed && !field && node?.text !== 'constructor' && !hasMethodModifier(member, 'get'))
    return true;
  const name = memberName(member, node);
  if (name === undefined) return false;
  // A key that starts the member has no modifier before it.
  const modifiers = !plain && node?.startIndex !== member.startIndex;
  if (modifiers && isStaticField(member)) return recordStaticField(fact, member, name);
  const value = field || modifiers ? indexPropertyValue(member) : undefined;
  // An untyped method still hides an index at this exact key.
  if (indexed || value) recordNamedProperty(fact, name, value, member);
  if (name === 'constructor' && node?.type !== 'computed_property_name')
    recordParameterKeys(fact, member);
  return true;
}

// A parameter initializer sees the constructor's parameters, including
// later bindings. Do not resolve their names in the enclosing class.
function constructorBindingNames(parameters: readonly SyntaxNode[]): Set<string> | 'unknown' {
  const names = new Set<string>();
  for (const parameter of parameters) {
    if (parameter.isExtra) continue;
    const key = parameter.childForFieldName('pattern');
    if (!isValueIdentifier(key)) return 'unknown';
    names.add(canonicalTypeScriptName(key.text));
  }
  return names;
}

function recordParameterKeys(fact: IndexSignature, member: SyntaxNode) {
  const parameters = member.childForFieldName('parameters')?.namedChildren ?? [];
  let bindings: ReturnType<typeof constructorBindingNames> | undefined;
  for (const parameter of parameters) {
    const key = parameter.childForFieldName('pattern');
    if (!isValueIdentifier(key) || !hasParameterPropertyModifier(parameter.children)) continue;
    let value = indexPropertyValue(parameter);
    if (typeof value === 'object') {
      bindings ??= constructorBindingNames(parameters);
      if (bindings === 'unknown' || bindings.has(value.constructed.split('.', 1)[0]))
        value = undefined;
    }
    recordNamedProperty(fact, canonicalTypeScriptName(key.text), value, parameter);
  }
}

function indexPropertyValue(member: SyntaxNode): IndexValue | undefined {
  if (member.type === 'property_signature') return resultSpelling(member);
  if (
    member.type === 'public_field_definition' ||
    member.type === 'required_parameter' ||
    member.type === 'optional_parameter'
  ) {
    const annotation = member.childForFieldName('type');
    if (annotation) return resultSpelling(member, annotation);
    const constructed = newExprConstructorName(member.childForFieldName('value'));
    if (constructed) return { constructed };
  } else if (hasMethodModifier(member, 'get'))
    return resultSpelling(member, member.childForFieldName('return_type'));
}

// An optional static declaration still hides an index signature. Keep the
// existing spelling for required fields and the opaque marker for unknowns.
function staticIndexValue(value: IndexValue | undefined, optional?: boolean) {
  if (value === undefined) return null;
  return optional ? { optional: value } : value;
}

function recordStaticField(fact: IndexSignature, member: SyntaxNode, name: string) {
  const token = propertyToken(name);
  const fields = (fact.staticIndex ??= {});
  const properties = (fields.properties ??= {});
  if (token in properties) return hasMethodModifier(member, 'set');
  properties[token] = staticIndexValue(indexPropertyValue(member), optionalIndexMember(member));
  return true;
}

function addClassIndex(fact: IndexSignature, member: SyntaxNode) {
  const key = indexKeyType(member.childForFieldName('index_type')?.text);
  // An opaque index still owns its domain. It must not erase exact properties
  // or let a wider index supply a result for a key in that domain.
  const value = resultSpelling(member) ?? 'unknown';
  if (!key) return false;
  if (member.firstChild?.text === 'static') {
    fact.staticIndex ??= {};
    if (key === 'symbol' || fact.staticIndex[key]) return false;
    fact.staticIndex[key] = value;
  } else if (!addIndexDomain(fact, key, value)) return false;
  return true;
}

// Numeric keys, including canonical numeric strings, take the more specific
// number signature. Declaration order has no bearing on this choice.
function addIndexDomain(fact: IndexSignature, key: IndexKeyType, value: string | undefined) {
  if (!fact.key) {
    fact.key = key;
    fact.value = value;
    return true;
  }
  if (
    !value ||
    !fact.value ||
    key === fact.key ||
    key === 'symbol' ||
    fact.key === 'symbol' ||
    fact.numericValue
  )
    return false;
  fact.numericValue = key === 'number' ? value : fact.value;
  if (key === 'string') fact.value = value;
  fact.key = 'string';

  return true;
}

function enclosingMergeRegion(declaration: SyntaxNode): string | undefined {
  let parent = declaration.parent;
  while (parent && DECLARATION_WRAPPERS.has(parent.type)) parent = parent.parent;
  if (parent?.type !== 'statement_block') return;
  const owner = parent.parent;
  if (owner?.type === 'ambient_declaration') return 'global';
  if (owner?.type !== 'internal_module' && owner?.type !== 'module') return;
  const name = owner.childForFieldName('name');
  if (name?.type === 'string') return 'external:' + (literalMethodName(name) ?? '');
  if (name) return `${enclosingMergeRegion(owner) ?? ''}.${canonicalTypeScriptName(name.text)}`;
}

export function recordIndexSignature(
  nodes: Readonly<Record<string, SyntaxNode>>,
  facts: IndexSignatures | undefined,
): IndexSignatures | undefined {
  const declaration =
    nodes['@declaration.interface'] ??
    nodes['@declaration.type_alias'] ??
    nodes['@declaration.class'];
  if (!declaration) return facts;
  const signature = soleIndexSignature(declaration);
  const mergeRegion = enclosingMergeRegion(declaration);
  if (!signature && !mergeRegion) return facts;
  facts ??= {};
  const { row, column } = declaration.startPosition;
  facts[`${row + 1}:${column}`] = {
    ...signature,
    ...(mergeRegion && { mergeRegion }),
  };
  return facts;
}

export function recordEnumIndexKeys(
  node: SyntaxNode,
  values: readonly [string, string | number][],
  facts?: IndexSignatures,
): IndexSignatures | undefined {
  const members = node.childForFieldName('body')?.namedChildren.filter((child) => !child.isExtra);
  if (!members?.length || members.length !== values.length) return facts;
  facts ??= {};
  facts[`${node.startPosition.row + 1}:${node.startPosition.column}`] = {
    enumKeys: values.map(([, value]) => String(value)),
    mergeRegion: enclosingMergeRegion(node),
  };
  return facts;
}

const signatureDeclarations = new Set(['TypeAlias', 'Interface', 'Class', 'Enum']);

function declaredSignatures(file: ParsedFile): DeclaredSignature[] {
  const facts = declarationScope(file.captureSideChannel)?.indexSignatures;
  if (!facts) return [];
  const declarations: DeclaredSignature[] = [];
  for (const scope of file.scopes) {
    for (const def of scope.ownedDefs) {
      const at = def.declarationRange;
      if (!at || !signatureDeclarations.has(def.type)) continue;
      const fact = facts[`${at.startLine}:${at.startCol}`];
      if (
        fact &&
        (fact.key ||
          fact.staticIndex ||
          fact.namedProperties ||
          fact.enumKeys ||
          fact.mappedKey ||
          fact.base ||
          fact.tuple)
      )
        declarations.push({ ...fact, def, scope: scope.id });
    }
  }
  return declarations;
}

const simpleName = (def: SymbolDefinition) =>
  def.qualifiedName?.slice(def.qualifiedName.lastIndexOf('.') + 1);

interface MergeSpace {
  id: string;
  externalModule?: boolean;
  augmentation?: string;
}

function declarationSpace(file: ParsedFile, host: Scope, def: SymbolDefinition): MergeSpace {
  const facts = declarationScope(file.captureSideChannel);
  const at = def.declarationRange;
  const region = at && facts?.indexSignatures?.[`${at.startLine}:${at.startCol}`]?.mergeRegion;
  if (region?.startsWith('external:'))
    return { id: host.id, augmentation: region.slice('external:'.length) };
  if (region?.startsWith('global')) return { id: region };
  if (region) return { id: `${facts?.script ? 'global' : file.filePath}${region}` };
  if (host.kind !== 'Module') return { id: host.id };
  return facts?.script ? { id: 'global' } : { id: host.id, externalModule: true };
}

interface DeclarationCounts {
  seen: Map<string, string>;
  merged: Set<string>;
  filePaths: ReadonlySet<string>;
  external: Map<string, SymbolDefinition[]>;
  augmentations: Map<string, Map<string | null, string | undefined>>;
  pairs: Map<string, string>;
}

/** Only an isolated declaration pair can supply a single additional
 * member list. A third declaration invalidates the pair on both sides. */
function noteMerge(tally: DeclarationCounts, first: string, second?: string) {
  const prior = tally.pairs.get(first);
  if (prior) {
    tally.pairs.delete(first);
    tally.pairs.delete(prior);
  } else if (!tally.merged.has(first) && second) {
    tally.pairs.set(first, second);
    tally.pairs.set(second, first);
  }
  tally.merged.add(first);
  if (second) tally.merged.add(second);
}

function countDeclaration(
  tally: DeclarationCounts,
  def: SymbolDefinition,
  name: string,
  space: MergeSpace,
): void {
  const key = `${space.id}\0${name}`;
  const previous = tally.seen.get(key);
  if (previous) noteMerge(tally, previous, def.nodeId);
  else tally.seen.set(key, def.nodeId);
  if (space.augmentation !== undefined) {
    const targets = tally.augmentations.get(name) ?? new Map<string | null, string | undefined>();
    const target = resolveTsTarget(space.augmentation, {
      fromFile: def.filePath,
      allFilePaths: tally.filePaths,
    });
    targets.set(target, targets.has(target) ? undefined : def.nodeId);
    tally.augmentations.set(name, targets);
    tally.merged.add(def.nodeId);
  } else if (space.externalModule && def.isExported !== false) {
    const candidates = tally.external.get(name) ?? [];
    candidates.push(def);
    tally.external.set(name, candidates);
  }
}

function countFileDeclarations(
  file: ParsedFile,
  names: ReadonlySet<string>,
  tally: DeclarationCounts,
): void {
  // Most files declare no matching type, so build the scope lookup on demand.
  let scopes: ReadonlyMap<ScopeId, Scope> | undefined;
  for (const scope of file.scopes) {
    for (const def of scope.ownedDefs) {
      if (!signatureDeclarations.has(def.type)) continue;
      const name = simpleName(def);
      if (!name || !names.has(name)) continue;
      let host = scope;
      if (scope.kind === 'Class' && scope.parent) {
        scopes ??= new Map(file.scopes.map((entry) => [entry.id, entry]));
        host = scopes.get(scope.parent) ?? scope;
      }
      countDeclaration(tally, def, name, declarationSpace(file, host, def));
    }
  }
}

/** A function or ordinary block owns its declarations, including inside a script file.
 * An external module augmentation can add members to an exported interface in another file. */
function countDeclarations(files: readonly ParsedFile[], names: ReadonlySet<string>) {
  const tally: DeclarationCounts = {
    seen: new Map(),
    pairs: new Map(),
    merged: new Set(),
    external: new Map(),
    augmentations: new Map(),
    filePaths: new Set(files.map((file) => file.filePath)),
  };
  for (const file of files) countFileDeclarations(file, names, tally);
  for (const [name, targets] of tally.augmentations) {
    for (const def of tally.external.get(name) ?? []) {
      if (targets.has(null)) noteMerge(tally, def.nodeId);
      else if (targets.has(def.filePath)) noteMerge(tally, def.nodeId, targets.get(def.filePath));
    }
  }
  return tally;
}

export function indexTsSignatures(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
): void {
  const signatures = files.flatMap(declaredSignatures);
  const names = new Set(signatures.flatMap(({ def }) => simpleName(def) ?? []));
  const invocations = indexedInvocationFiles(files, names);
  if (!names.size) return;
  const { merged, pairs } = countDeclarations(files, names);
  if (invocations) registerIndexedInvocations(indexes.scopeTree, invocations, merged);
  const byId = new Map<string, DeclaredSignature>();
  const extensions = new Map<string, DeclaredSignature>();
  let mergedArrays: Map<string, DeclaredSignature> | undefined;
  for (const signature of signatures) {
    const id = signature.def.nodeId;
    if (!merged.has(id)) byId.set(id, signature);
    else if (
      signature.def.type === 'Interface' &&
      signature.def.typeParameters?.length === 1 &&
      arrayInterfaceNames.has(simpleName(signature.def) ?? '')
    ) {
      // Tuple slots inspect every visible declaration. No individual
      // merged interface can supply an ordinary index on its own.
      mergedArrays ??= new Map();
      mergedArrays.set(id, signature);
    } else if (
      !signature.def.typeParameters?.length &&
      (signature.def.type === 'Class' ||
        (signature.def.type === 'Interface' && signature.namedProperties && !signature.key))
    ) {
      const peer = pairs.get(id);
      if (peer) extensions.set(peer, signature);
    }
  }
  signaturesByTree.set(indexes.scopeTree, { byId, merged, extensions, mergedArrays });
}

export function uniqueDeclaration(
  name: string,
  context: DeclarationContext,
): SymbolDefinition | undefined {
  // A value import can spell a keyword, but it cannot replace a primitive type.
  if (isTypeKeyword(name)) return;
  const { scope, indexes, position } = context;
  const dot = name.indexOf('.');
  const root = dot < 0 ? name : name.slice(0, dot);
  const claim = lookupNameClaim(scope, root, indexes, { purpose: 'type', position });
  if (dot < 0) return soleBindingDefinition(claim.bindings);
  // A type parameter occupies the type space, never a module qualifier.
  const namespace = claim.imports.length === 1 && claim.imports[0].kind === 'namespace';
  if (!isNamedType(name) || (!namespace && bindsTypeParameter(scope, root, indexes))) return;
  return publishedTypeMember(claim, name.slice(dot + 1).split('.'), indexes);
}

// Class.prototype has no type arguments. A type parameter from an
// enclosing function can still constrain an ordinary static field.
export function declaredIndexResult(name: string, context: DeclarationContext, prototype = false) {
  const { scope, indexes, position } = context;
  if (!bindsTypeParameter(scope, name, indexes)) return uniqueDeclaration(name, context);
  if (!prototype)
    return findClassBindingInScope(scope, name, indexes, undefined, {
      purpose: 'type',
      position,
      uniqueQualifiedNameFallback: false,
    });
}

/** A named array alias may instead forward to a local class of that name.
 * A closed alias supplies its argument here, a forwarding alias at the use. */
function signatureBase(signature: DeclaredSignature, indexes: ScopeResolutionIndexes) {
  const { array, scope, def } = signature;
  if (def.type === 'Class' && signature.base?.startsWith('Array<')) {
    const claim = lookupNameClaim(scope, 'Array', indexes, {
      purpose: 'value',
      position: def.declarationRange,
    });
    if (claim.status !== 'absent') return signature.base;
    return projectAugmentsArray(scope, indexes) ? null : undefined;
  }
  if (!array || array === true) return signature.base;
  if (bindsTypeParameter(scope, array, indexes)) return null;
  const claim = lookupNameClaim(scope, array, indexes, {
    purpose: 'type',
    position: def.declarationRange,
  });
  if (claim.status === 'absent' || globalArrayOwner(array, scope, indexes, claim.bindings)) return;
  const parameters = def.typeParameters;
  if (!parameters?.length) return array;
  return parameters.length === 1 && parameters[0].name === signature.value ? array : null;
}

// A local Array can contribute inherited keys. Keep the class's own
// declarations and remove only the assumed built-in element type.
function withoutArrayIndex(signature: DeclaredSignature): DeclaredSignature {
  if (signature.array !== 'Array') return signature;
  const own = { ...signature };
  delete own.array;
  if (own.key === 'number') {
    delete own.key;
    delete own.value;
  } else delete own.numericValue;
  return own;
}

// A global augmentation may introduce unknown inherited keys.
function explicitClassProperties(signature: DeclaredSignature): DeclaredSignature | undefined {
  const { def, scope, staticIndex, namedProperties } = signature;
  if (def.type !== 'Class' || (!namedProperties && !staticIndex?.properties)) return;
  return {
    def,
    scope,
    namedProperties,
    staticIndex: staticIndex?.properties && { properties: staticIndex.properties },
  };
}

/** A base's exact property takes precedence over a derived index. Keep the
 * declaring scope, except when the extends clause supplies a type argument. */
function inheritedProperty(
  base: DeclaredSignature,
  property: IndexProperty | true | undefined,
  owner: DeclaredSignature,
  chain: readonly string[],
  signatures: ReadonlyMap<string, DeclaredSignature>,
) {
  if (property === true) return base;
  let value = property ? property.value : base.value;
  if (typeof value !== 'string') return base;
  let declaration = base;
  // Follow a bare formal across each direct extends clause. A concrete
  // argument stays in the scope where that clause supplied it.
  for (let i = chain.indexOf(base.def.nodeId); i >= 0; i--) {
    const parameter =
      declaration.def.typeParameters?.findIndex((p) => canonicalTypeScriptName(p.name) === value) ??
      -1;
    if (parameter < 0) break;
    const derived = i === 0 ? owner : signatures.get(chain[i - 1]);
    if (!derived?.base) return;
    value = typeApplicationArguments(derived.base)?.[parameter];
    if (!value || (i && derived.def.typeParameters?.length && !SIMPLE_IDENT_RE.test(value))) return;
    declaration = derived;
  }
  if (declaration === base) return base;
  if (!property) return { ...declaration, key: base.key, value, numericValue: undefined };
  return { ...declaration, namedProperties: [{ ...property, value }] };
}

function indexDomains(base?: DeclaredSignature) {
  if (!base) return 0;
  return (
    Number(!!base.key) +
    Number(!!base.numericValue) +
    Number(!!base.staticIndex?.number) +
    Number(!!base.staticIndex?.string) -
    Number(base.array === 'Array')
  );
}

function classProperty(
  signature: DeclaredSignature | undefined,
  token: string | undefined,
  staticSide: boolean,
) {
  if (!token) return;
  if (staticSide) return signature?.staticIndex?.properties?.[token] !== undefined;
  return signature?.namedProperties?.find((p) => propertyToken(p.name) === token);
}

// An untyped field can hide a wildcard even when it has no index fact.
// A single known field on the opposite side cannot hide it.
function classHidesIndex(
  members: ReadonlyMap<string, readonly unknown[]>,
  base: DeclaredSignature | undefined,
  token: string,
  staticSide: boolean,
) {
  let name: string | undefined;
  if (token.startsWith('p:')) name = token.slice(2);
  else
    for (const key of members.keys())
      if (propertyToken(key) === token) {
        name = key;
        break;
      }
  const hit = name !== undefined && members.get(name);
  return hit && (hit.length > 1 || !classProperty(base, token, !staticSide));
}

// Keep each side of a class/interface merge in its declaration scope.
// The class can contribute static fields at the same keys as the interface.
function verifiedExtension(
  id: SymbolDefinition['nodeId'],
  signatures: SignatureIndex,
  token: string | undefined,
  staticSide: boolean,
  indexes: ScopeResolutionIndexes,
) {
  const extension = signatures.extensions.get(id);
  if (extension?.def.type !== 'Interface') return null;
  const evidence = classMemberBindings(id, indexes, 0, extension.def.nodeId);
  if (!evidence || evidence.namespace) return null;
  if (!token) return;
  const owner = signatures.extensions.get(extension.def.nodeId);
  if (classProperty(owner, token, staticSide)) return owner;
  if (classHidesIndex(evidence.bindings, owner, token, staticSide)) return null;
  if (classProperty(extension, token, staticSide)) return extension;
}

/** A declaration can hide the wildcard without supplying a known result.
 * Return null for that case and undefined to continue along the chain. */
function inheritedOverride(
  id: SymbolDefinition['nodeId'],
  base: DeclaredSignature | undefined,
  signature: DeclaredSignature,
  token: string | undefined,
  staticSide: boolean,
  indexes: ScopeResolutionIndexes,
  signatures: SignatureIndex,
) {
  if (signatures.merged.has(id))
    return verifiedExtension(id, signatures, token, staticSide, indexes);
  const evidence = classMemberBindings(
    id,
    indexes,
    indexDomains(base),
    undefined,
    base?.array === 'Array',
  );
  if (!evidence) return null;
  if (!token) return;
  if (classHidesIndex(evidence.bindings, base, token, staticSide)) return null;
  if (!staticSide || !evidence.namespace) return;
  if (!token.startsWith('p:')) return null;
  const member = publishedNamespaceMember(evidence.namespace, [token.slice(2)], indexes, 'value');
  if (member === null) return null;
  if (member) return { ...signature, namespaceMember: member };
}

// The closest instance index wins within one domain, but a number index
// is more specific than a string index for a numeric key. Static indexes
// belong only to the class that declares them.
function instanceIndexRank(signature: DeclaredSignature, domain: IndexKeyType) {
  if (signature.key === domain || (domain === 'number' && signature.numericValue)) return 2;
  return domain === 'number' && signature.key === 'string' ? 1 : 0;
}

/** Never inherit a synthetic numeric index from a shadowed or augmented Array. */
function inheritedSignature(base: DeclaredSignature | undefined, indexes: ScopeResolutionIndexes) {
  return base?.array === 'Array' && signatureBase(base, indexes) !== undefined
    ? withoutArrayIndex(base)
    : base;
}

function selectedDomain(signature: DeclaredSignature, domain: IndexKeyType): DeclaredSignature {
  if (domain !== 'number' || !signature.numericValue) return signature;
  return { ...signature, key: 'number', value: signature.numericValue, numericValue: undefined };
}

function inheritedClassIndex(
  signature: DeclaredSignature,
  token: string | undefined,
  indexes: ScopeResolutionIndexes,
  staticSide: boolean,
  domain: IndexKeyType,
) {
  const chain = indexes.methodDispatch.mroFor(signature.def.nodeId);
  const signatures = signaturesByTree.get(indexes.scopeTree);
  if (!signatures || !chain.length || chain.length > MAX_CHAIN_DEPTH) return;
  let selected = signature;
  for (const id of chain) {
    const base = inheritedSignature(signatures.byId.get(id), indexes);
    // A widened key selects a domain rather than any single named field.
    if (!token && base && instanceIndexRank(base, domain) === 2) {
      selected = base;
      break;
    }
    const property = classProperty(base, token, staticSide);
    if (base && property)
      return inheritedProperty(base, property, signature, chain, signatures.byId);
    const override = inheritedOverride(id, base, signature, token, staticSide, indexes, signatures);
    if (override !== undefined) return override ?? undefined;
    if (
      !staticSide &&
      base &&
      instanceIndexRank(base, domain) > instanceIndexRank(selected, domain)
    )
      selected = base;
  }
  if (selected === signature) return signature;
  return inheritedProperty(
    selectedDomain(selected, domain),
    undefined,
    signature,
    chain,
    signatures.byId,
  );
}

// Only a specialization at this position can displace the repeated
// element. The destination tuple determines the array interface.
export function tupleArrayOverridden(index: number | string, immutable: boolean, context: Context) {
  return overriddenArraySlot(index, immutable, context.useSite.inScope, context.indexes);
}

function overriddenArraySlot(
  index: number | string,
  immutable: boolean,
  scope: ScopeId,
  indexes: ScopeResolutionIndexes,
) {
  const module = moduleScopeIdOf(scope, indexes);
  if (!module) return true;
  const signatures = signaturesByTree.get(indexes.scopeTree);
  for (const def of globalArrayMembers(module, immutable ? 'ReadonlyArray' : 'Array', indexes)) {
    const base = signatures?.byId.get(def.nodeId) ?? signatures?.mergedArrays?.get(def.nodeId);
    if (!base || base.base) return true;
    const property = base.namedProperties?.find(({ name }) =>
      typeof index === 'number' ? name === String(index) : propertyToken(name) === index,
    );
    if (property && (!property.value || property.value !== def.typeParameters?.[0]?.name))
      return true;
  }
  return false;
}

// Array<T> describes instances. Augmentations of ArrayConstructor can
// supply exact inherited static properties before a derived index signature.
function arrayConstructorIndex(
  signature: DeclaredSignature,
  token: string | undefined,
  indexes: ScopeResolutionIndexes,
) {
  if (!token || !/^[ph]:/u.test(token) || classProperty(signature, token, true)) return signature;
  const module = moduleScopeIdOf(signature.scope, indexes);
  if (!module) return;
  const signatures = signaturesByTree.get(indexes.scopeTree);
  let selected: DeclaredSignature | undefined;
  for (const def of globalArrayMembers(module, 'ArrayConstructor', indexes)) {
    const base = signatures?.byId.get(def.nodeId);
    if (!base || base.base || base.def.typeParameters?.length) return;
    const property = classProperty(base, token, false);
    if (!property || property === true) continue;
    if (selected && selected.def.nodeId !== def.nodeId) return;
    selected = {
      def,
      scope: base.scope,
      staticIndex: { properties: { [token]: staticIndexValue(property.value, property.optional) } },
    };
  }
  return selected ?? signature;
}

function augmentedArrayClass(
  signature: DeclaredSignature,
  token: string | undefined,
  indexes: ScopeResolutionIndexes,
  numeric: boolean,
) {
  const index = numeric && signature.array ? tupleIndex(token) : undefined;
  if (
    index !== undefined &&
    (classProperty(signature, token, false) ||
      !overriddenArraySlot(index, false, signature.scope, indexes))
  )
    return signature;
  return explicitClassProperties(signature);
}

function classIndexAt(
  signature: DeclaredSignature | undefined,
  token: string | undefined,
  indexes: ScopeResolutionIndexes,
  staticSide: boolean,
  numeric: boolean,
): DeclaredSignature | undefined {
  if (!signature?.base) return signature;
  if (signature.base.startsWith('Array<')) {
    const base = signatureBase(signature, indexes);
    if (staticSide && typeof base !== 'string')
      return arrayConstructorIndex(signature, token, indexes);
    if (base === undefined) return signature;
    if (base === null) return augmentedArrayClass(signature, token, indexes, numeric);
    signature = withoutArrayIndex(signature);
  }
  const exact = token && /^[ph]:/u.test(token) ? token : undefined;
  const domain = numeric ? 'number' : indexKeyType(token);
  if (!exact && (staticSide || !domain || instanceIndexRank(signature, domain) === 2))
    return signature;
  if (classProperty(signature, exact, staticSide)) return signature;
  return inheritedClassIndex(signature, exact, indexes, staticSide, domain ?? 'string');
}

export function boundStaticIndex(
  name: string,
  token: string,
  { scope, indexes, position }: DeclarationContext,
  prototype = false,
  numeric = false,
) {
  const signatures = signaturesByTree.get(indexes.scopeTree)?.byId;
  if (!signatures?.size) return;
  const claim = lookupNameClaim(scope, name, indexes, { purpose: 'value', position });
  if (claim.status === 'blocked') return;
  const bindings =
    (claim.scope && indexes.bindingAugmentations.get(claim.scope.id)?.get(name)) ?? claim.bindings;
  const family = namespaceFamilyOwner(bindings, indexes);
  const owner = family ?? claimedClassValue(claim, name, indexes);
  if (owner?.type !== 'Class') return;
  const signature = classIndexAt(signatures.get(owner.nodeId), token, indexes, !prototype, numeric);
  if (!signature) return;
  if (!family) return { signature, member: signature.namespaceMember };
  // A namespace export can refine the class's index. A hashed spelling
  // cannot be looked up in the namespace, so leave it unresolved.
  if (!token.startsWith('p:')) return;
  const member = publishedNamespaceMember(bindings, [token.slice(2)], indexes, 'value');
  if (member !== null) return { signature, member: member ?? signature.namespaceMember };
}

// Constructor metadata alone says nothing about an instance subscript.
// A class without a proven index blocks the shared generic fallback.
function instanceClassIndex(
  signature: DeclaredSignature | undefined,
  token: string | undefined,
  indexes: ScopeResolutionIndexes,
  numeric: boolean,
) {
  if (
    !signature ||
    (signature.staticIndex && !signature.base && !signature.key && !signature.namedProperties)
  )
    return;
  return classIndexAt(signature, token, indexes, false, numeric);
}

// A closed alias of a locally declared Array behaves like a single base
// application. Reuse the exact-property and type-argument rules for that hop.
function closedArrayIndex(
  alias: DeclaredSignature,
  declaration: SymbolDefinition | undefined,
  signatures: ReadonlyMap<string, DeclaredSignature> | undefined,
  token: string | undefined,
  numeric: boolean,
) {
  if (
    !declaration ||
    !signatures ||
    typeof alias.array !== 'string' ||
    alias.def.typeParameters?.length
  )
    return;
  const base = signatures.get(declaration.nodeId);
  if (!base || !alias.value || base.def.typeParameters?.length !== 1 || base.base) return;
  if (base.def.type !== 'Class' && base.def.type !== 'Interface') return;
  const owner = { def: alias.def, scope: alias.scope, base: alias.array + '<' + alias.value + '>' };
  const property = classProperty(base, token, false) || undefined;
  const selected = numeric && !property ? selectedDomain(base, 'number') : base;
  return inheritedProperty(selected, property, owner, [base.def.nodeId], signatures);
}

export function boundIndexSignature(
  name: string,
  context: DeclarationContext,
  token?: string,
  numeric = false,
  genericFallback = false,
): DeclaredSignature | null | undefined {
  const signatures = signaturesByTree.get(context.indexes.scopeTree)?.byId;
  // An unrelated indexed file must not decide whether this class can
  // block fallback to the first argument of a generic spelling.
  if (!signatures?.size && !genericFallback) return;
  const absentClassIndex = genericFallback ? null : undefined;
  let declaration = uniqueDeclaration(name, context);
  const seen = new Set<string>();
  while (declaration && !seen.has(declaration.nodeId)) {
    seen.add(declaration.nodeId);
    const signature = signatures?.get(declaration.nodeId);
    if (declaration.type === 'Class')
      return instanceClassIndex(signature, token, context.indexes, numeric) ?? absentClassIndex;
    if (!signature) return;
    const extended = signatureBase(signature, context.indexes);
    if (extended === null) return;
    if (!extended) return signature;
    const base = uniqueDeclaration(extended, {
      ...context,
      scope: signature.scope,
      position: signature.def.declarationRange,
    });
    if ((base?.typeParameters?.length ?? 0) !== (signature.def.typeParameters?.length ?? 0))
      return closedArrayIndex(signature, base, signatures, token, numeric);
    declaration = base;
  }
}

export function appliedIndexSignature(
  container: string,
  context: DeclarationContext,
  token?: string,
  numeric = false,
  name = tsAppliedName(container) ?? container,
) {
  const applied = name !== container;
  const signature = boundIndexSignature(name, context, token, numeric, applied);
  if (signature?.def.type !== 'TypeAlias') return signature;
  // An alias with missing or excess arguments has no resolved element,
  // even when the selected property does not refer to any parameter.
  const parameters = signature.def.typeParameters;
  const count = applied ? typeApplicationArguments(container)?.length : 0;
  if (count === undefined || count > (parameters?.length ?? 0)) return null;
  if (parameters?.[count] && !parameters[count].defaultType) return null;
  return signature;
}

export function builtInContainer(
  name: string,
  source: TypeRef,
  indexes: ScopeResolutionIndexes,
): boolean {
  const lookup = { purpose: 'type' as const, position: source.lookupPosition };
  return (
    !bindsTypeParameter(source.declaredAtScope, name, indexes) &&
    lookupNameClaim(source.declaredAtScope, name, indexes, lookup).status === 'absent' &&
    // Following a local constructor alias can replace constructor-inferred
    // with assignment-inferred while retaining the original spelling.
    ((source.source !== 'constructor-inferred' && source.source !== 'assignment-inferred') ||
      lookupNameClaim(source.declaredAtScope, name, indexes, { ...lookup, purpose: 'value' })
        .status === 'absent')
  );
}

// A visible augmentation still describes the built-in array. Only
// tuple repetition checks its numeric properties at the destination.
function isGlobalArrayAugmentation(
  name: 'Array' | 'ReadonlyArray',
  source: TypeRef,
  indexes: ScopeResolutionIndexes,
) {
  const scope = source.declaredAtScope;
  if (bindsTypeParameter(scope, name, indexes)) return false;
  const claim = lookupNameClaim(scope, name, indexes, {
    purpose: 'type',
    position: source.lookupPosition,
  });
  return globalArrayOwner(name, scope, indexes, claim.bindings);
}

function globalArrayOwner(
  name: 'Array' | 'ReadonlyArray',
  scope: ScopeId,
  indexes: ScopeResolutionIndexes,
  bindings: readonly BindingRef[],
) {
  if (!bindings.length || bindings.some(({ def }) => def.type !== 'Interface')) return false;
  const module = moduleScopeIdOf(scope, indexes);
  if (!module) return false;
  const unknown = new Set(bindings.map(({ def }) => def.nodeId));
  for (const def of globalArrayMembers(module, name, indexes)) {
    unknown.delete(def.nodeId);
    if (!unknown.size) return true;
  }
  return false;
}

export function arrayElement(
  spelling: string,
  owner: TypeRef | DeclaredSignature,
  indexes: ScopeResolutionIndexes,
  tupleRest = false,
): string | undefined {
  if (spelling.endsWith('[]')) return writtenArrayElement(spelling);
  spelling = withoutTypeComments(spelling);
  const name = /^(Array|ReadonlyArray)\s*</u.exec(spelling)?.[1];
  if (name !== 'Array' && name !== 'ReadonlyArray') return;
  // A tuple's declaration and its consumer can bind Array to different types.
  const source: TypeRef =
    'def' in owner
      ? {
          rawName: name,
          source: 'annotation',
          declaredAtScope: owner.scope,
          lookupPosition: owner.def.declarationRange,
        }
      : owner;
  if (
    !builtInContainer(name, source, indexes) &&
    !(tupleRest && isGlobalArrayAugmentation(name, source, indexes))
  )
    return;
  const args = typeApplicationArguments(spelling);
  if (args?.length === 1) return tupleElement(args, 0);
}

export function atSource(
  binding: TypeRef,
  source: Pick<TypeRef, 'declaredAtScope' | 'lookupPosition'>,
  rawName: string,
): TypeRef {
  const optional = rawName.endsWith('?');
  return {
    ...binding,
    rawName: optional ? rawName.slice(0, -1) : rawName,
    declaredSpelling: optional ? rawName : undefined,
    declaredAtScope: source.declaredAtScope,
    lookupPosition: source.lookupPosition,
    lookupPurpose: 'type',
  };
}

function signatureParameterIndex(signature: DeclaredSignature, type: string) {
  return (
    signature.def.typeParameters?.findIndex((p) => canonicalTypeScriptName(p.name) === type) ?? -1
  );
}

/** Project one generic alias slot at the application. An inaccessible name
 * stays in its own module, without unresolved formals as type arguments. */
function projectedAliasElement(
  signature: DeclaredSignature,
  container: string,
  slots: readonly string[] | string,
  context: DeclarationContext,
  index: number | undefined,
  remaining: number,
  acceptsRepeat: () => boolean,
) {
  if (!signature.def.typeParameters?.length) return { local: false, value: slots };
  const value =
    typeof slots === 'string'
      ? slots
      : index !== undefined && tupleElement(slots, index, false, undefined, acceptsRepeat);
  // A rest binding or an alias in a spread needs the whole applied tuple.
  // Let tupleElement slice it or continue into the next spread.
  if (
    !value &&
    typeof slots !== 'string' &&
    remaining > 0 &&
    (index === undefined || slots.at(-1)?.startsWith('...'))
  ) {
    return {
      local: true,
      value: signatureTupleSlots(signature, container, context, slots, remaining),
    };
  }
  if (value) return appliedAliasValue(signature, container, context, value);
}

function appliedAliasValue(
  signature: DeclaredSignature,
  container: string,
  context: ProjectionContext,
  value: string,
) {
  const suffix = value.endsWith('?') ? '?' : '';
  const type = suffix ? value.slice(0, -1) : value;
  if (signatureParameterIndex(signature, type) < 0 && !tsAppliedName(type) && isNamedType(type))
    return { local: false, value };
  let local = true;
  const slot = signatureElement(
    signature,
    container,
    {
      ...context,
      onPrivateType() {
        local = false;
      },
    },
    type,
  );
  if (slot && local) return { local, value: slot + suffix };
  // A binding carries one lexical scope. Retain any private siblings without
  // resolving an unapplied parameter to a class of the same name.
  const declared = signatureElement(
    signature,
    container.split('<', 1)[0],
    {
      scope: signature.scope,
      position: signature.def.declarationRange,
      indexes: context.indexes,
      outer: context.outer,
    },
    type,
  );
  if (declared) return { local: false, value: declared + suffix };
}

function nullableSlot(
  binding: TypeRef,
  source: TypeRef,
  slot: string | undefined,
  indexes: ScopeResolutionIndexes,
) {
  if (!slot?.includes('|')) return;
  const type = slot.endsWith('?') ? slot.slice(0, -1) + ' | undefined' : slot;
  const spelling = normalizeDestructureParamType(type, false, true);
  if (!spelling) return;
  const [name] = spelling.split(' | ', 1);
  if (!bindsTypeParameter(source.declaredAtScope, name, indexes))
    return { ...atSource(binding, source, name), declaredSpelling: spelling };
}

/** A finite key union declares required properties. A broad application
 * remains an index signature and can require an undefined check. */
export function mappedIndexKey(signature: DeclaredSignature, spelling: string, token?: string) {
  if (!signature.mappedKey) return;
  const parameter = signatureParameterIndex(signature, signature.mappedKey);
  const formals = signature.def.typeParameters;
  const args = typeApplicationArguments(spelling);
  if (!formals || !args || args.length !== formals.length || parameter < 0) return;
  const domain = args[parameter];
  const bound = formals[parameter].bound;
  if (!domain || (bound !== 'string' && bound !== 'number')) return;
  if (domain === bound) return bound;
  if (!token) return;
  let found = false;
  for (const arm of primitiveAlternatives(domain)) {
    const key = literalValue(arm);
    if (typeof key !== bound) return;
    if (propertyToken(String(key)) === token) found = true;
  }
  if (found) return 'property' as const;
}

function mappedNumericSlot(
  signature: DeclaredSignature,
  spelling: string,
  selected: number | 'number' | undefined,
  acceptsRepeat: (declared?: boolean) => boolean,
) {
  const token = typeof selected === 'number' ? 'p:' + selected : undefined;
  const key = mappedIndexKey(signature, spelling, token);
  if (key === 'property' || (key && acceptsRepeat(true))) return projectedPropertyValue(signature);
}

/** A declared numeric property replaces an array element at that position.
 * An opaque property also hides the wildcard. */
function projectedSlots(
  signature: DeclaredSignature,
  spelling: string,
  selected: number | 'number' | undefined,
  acceptsRepeat: (declared?: boolean) => boolean,
  indexed?: boolean,
) {
  if (signature.tuple) return signature.tuple;
  if (!signature.array && (!indexed || selected === undefined)) return;
  if (signature.mappedKey) return mappedNumericSlot(signature, spelling, selected, acceptsRepeat);
  // A spread can change the position, and its own keys do not carry over.
  if (signature.namedProperties && selected === undefined) return;
  if (signature.namedProperties && typeof selected === 'number') {
    const key = String(selected);
    const member = signature.namedProperties.find((p) => p.name === key);
    if (member) return projectedPropertyValue(member);
  }
  if (!signature.array && signature.key !== 'number' && !signature.numericValue) return;
  // Only a built-in array must check for overrides in the consuming scope.
  const declared = !signature.array || signature.def.type !== 'TypeAlias';
  if (selected !== undefined && !acceptsRepeat(declared)) return;
  return signature.numericValue ?? signature.value;
}

function projectedPropertyValue(member: Pick<IndexProperty, 'value' | 'optional'>) {
  if (typeof member.value !== 'string') return;
  return member.optional ? member.value + '?' : member.value;
}

// Keep spread arguments in their enclosing scope until we know the slot.
// Substituting whole tuples would require every intermediate alias to be public.
function spreadApplication(
  signature: DeclaredSignature,
  name: string,
  slots: readonly string[] | string,
  selected: number | undefined,
  parent: TupleApplication | undefined,
  numeric: boolean,
): TupleApplication | undefined {
  if (numeric) return { signature, container: name };
  if (parent) {
    const args = typeApplicationArguments(name);
    if (args)
      return {
        signature,
        container: parent.container,
        outer: { signature: parent.signature, args, outer: parent.outer },
      };
    return { signature, container: name };
  }
  if (typeof slots === 'string' || !slots.at(-1)?.startsWith('...')) return;
  if (selected === undefined || selected >= slots.length - 1) return { signature, container: name };
}

function inlineTuple(spelling: string, cache?: Map<string, readonly string[]>) {
  const cached = cache?.get(spelling);
  if (cached) return cached;
  const elements = tupleElements(spelling);
  if (elements) cache?.set(spelling, elements);
  return elements;
}

// Only an open slot can vary between otherwise strict projects. An explicitly
// optional element includes undefined in both projects.
export const disputedIndexReads = new WeakSet<TypeRef>();

/** Read an alias at its declaration. Its element names may be shadowed at the use site. */
export function projectedSlot(
  binding: TypeRef,
  source: TypeRef,
  spelling: string,
  operand: TupleIndex,
  rest: boolean,
  indexes: ScopeResolutionIndexes,
  projection?: {
    inlineTuples?: Map<string, readonly string[]>;
    indexed: boolean;
    checked?: boolean | 'mixed';
    nullable?: boolean;
    slots?: readonly string[] | string;
    applications?: AliasApplication[];
    // A call argument may be checked against its original type parameter.
    parameter?: string;
  },
): TypeRef | undefined {
  const index = widenedIndex(operand) ? 'number' : operand;
  const inlineTuples = projection?.inlineTuples;
  const indexed = projection?.indexed;
  // Each applied spread creates a fresh array. A recursive alias can evade
  // tupleElement's identity check, so bound these expansions as well.
  let remaining = MAX_CHAIN_DEPTH;
  const origin = source;
  let deferred: TupleApplication | undefined;
  let immutable = isReadonlySequence(spelling);
  const position = rest ? undefined : index;
  let open = index === 'number';
  function acceptsRepeat(declared = false) {
    open = true;
    return (
      declared ||
      index === 'number' ||
      !overriddenArraySlot(index, immutable, binding.declaredAtScope, indexes)
    );
  }
  function projectedTuple(name: string) {
    const array = arrayElement(name, source, indexes, true);
    if (array) return name !== spelling || rest || acceptsRepeat() ? array : undefined;
    if (bindsTypeParameter(source.declaredAtScope, name, indexes)) return;
    const context = {
      scope: source.declaredAtScope,
      position: source.lookupPosition,
      indexes,
    };
    // A tuple spread may change the index or select several positions.
    const selected = name === spelling ? position : undefined;
    const signature = appliedIndexSignature(
      name,
      context,
      typeof selected === 'number' ? 'p:' + selected : selected,
      selected !== undefined,
    );
    if (!signature) return;
    if (name === spelling)
      immutable =
        !!signature.readonlyTuple ||
        !!signature.readonlyArray ||
        signature.array === 'ReadonlyArray';
    const slots = projectedSlots(signature, name, selected, acceptsRepeat, indexed);
    if (!slots) return;
    const exact = typeof selected === 'number' ? selected : undefined;
    const applications = projection?.applications;
    applications?.push({ signature, source, spelling: name });
    if (!applications && !rest)
      deferred = spreadApplication(signature, name, slots, exact, deferred, index === 'number');
    const element =
      applications || deferred
        ? { local: false, value: slots }
        : projectedAliasElement(signature, name, slots, context, exact, remaining, acceptsRepeat);
    remaining--;
    // An array rest keeps the spelling of its source (including a spread alias),
    // so look it up where that spelling was written.
    if (!element || element.local || (rest && typeof element.value === 'string'))
      return element?.value;
    source = {
      ...source,
      declaredAtScope: signature.scope,
      lookupPosition: signature.def.declarationRange,
    };
    return element.value;
  }
  const slots =
    projection?.slots ?? inlineTuple(spelling, inlineTuples) ?? projectedTuple(spelling);
  if (!slots) return;
  function selectedElement() {
    if (typeof slots === 'string') return rest ? spelling : slots;
    if (index === 'number') return numericTupleElement(slots, false, operand);
    return tupleElement(slots, index, rest, projectedTuple, acceptsRepeat);
  }
  let element = selectedElement();
  if (!element && projection?.nullable && typeof slots !== 'string' && index !== 'number')
    return nullableSlot(binding, source, slots[index], indexes);
  if (!element) return;
  if (deferred) {
    const value = appliedAliasValue(
      deferred.signature,
      deferred.container,
      {
        scope: origin.declaredAtScope,
        position: origin.lookupPosition,
        indexes,
        outer: deferred.outer,
      },
      element,
    );
    if (!value) return;
    if (value.local) source = origin;
    element = value.value;
  }
  const checked = open && !rest && !element.endsWith('?') && projection?.checked;
  const result = atSource(binding, source, checked ? element + '?' : element);
  if (checked === 'mixed') disputedIndexReads.add(result);
  // An exact chain substitutes its formals before checking for a shadow.
  if (
    projection?.applications ||
    projection?.parameter === result.rawName ||
    !bindsTypeParameter(source.declaredAtScope, result.rawName, indexes)
  )
    return result;
}

export function tupleIndex(token: string | undefined): number | undefined {
  if (!token?.startsWith('p:')) return;
  const index = token.slice(2);
  if (/^(0|[1-9]\d*)$/u.test(index) && isArrayElementIndex(Number(index))) return Number(index);
}

/** Enum keys are values at the subscript, even when the tuple is private. */
export function enumIndexValue(
  raw: string | undefined,
  site: Context['useSite'],
  indexes: ScopeResolutionIndexes,
) {
  const optional = raw?.startsWith('optional:');
  const key = optional ? raw.slice('optional:'.length) : raw;
  if (!key?.startsWith('<enum>.')) return;
  const member = enumArgument(key.slice('<enum>.'.length), site.inScope, indexes, site.atRange);
  if (member) return { optional, name: String(member.value) };
}

function tuplePosition(
  step: MixedChainStep,
  site: Context['useSite'],
  indexes: ScopeResolutionIndexes,
  guardedField: boolean,
) {
  if (step.kind === 'field') return { key: propertyToken(step.name), guarded: guardedField };
  if (step.kind !== 'index' || step.operand?.kind !== 'literal') return;
  const token = step.operand.value;
  if (isNumberParameter(token)) {
    const guarded = token.startsWith(GUARDED_NUMBER_PARAMETER);
    const key = guarded ? token.slice('optional:'.length) : token;
    return { index: widenedIndex(key) ? key : ('number' as const), guarded };
  }
  const member = enumIndexValue(token, site, indexes);
  // A negative or fractional number names a property rather than an array slot.
  const literal = token.startsWith('n:') ? token.slice(2) : token;
  const guarded = member?.optional ?? literal.startsWith('optional:');
  const key = member ? propertyToken(member.name) : literal.replace(/^optional:/u, '');
  const index = tupleIndex(key);
  if (index !== undefined) return { index, guarded };
  if (/^[ph]:/u.test(key)) return { key, guarded };
}

/** An alias can forward a caller's argument through another private alias.
 * Only substitute at the declaration that introduced this parameter. */
function appliedSlot(
  applications: AliasApplication[],
  slot: TypeRef,
  indexes: ScopeResolutionIndexes,
) {
  while (applications.length) {
    const { signature, source, spelling } = applications.at(-1)!;
    if (
      slot.lookupPosition !== signature.def.declarationRange ||
      slot.declaredAtScope !== signature.scope
    )
      break;
    const parameter = signatureParameterIndex(signature, slot.rawName);
    if (parameter < 0) break;
    const argument = typeApplicationArguments(spelling)?.[parameter];
    if (!argument) return;
    slot = atSource(slot, source, argument);
    applications.pop();
  }
  if (!bindsTypeParameter(slot.declaredAtScope, slot.rawName, indexes)) return slot;
}

// A named slot can override the wildcard, including with an opaque type.
// Carry the raw spelling in the signature's own scope so later subscripts
// can select a private type without exposing it at the call site.
function keyedSlot(
  source: TypeRef,
  spelling: string,
  token: string,
  indexes: ScopeResolutionIndexes,
  applications: AliasApplication[],
  needsGuard: boolean,
) {
  const signature = appliedIndexSignature(
    spelling,
    {
      scope: source.declaredAtScope,
      position: source.lookupPosition,
      indexes,
    },
    token,
  );
  if (!signature) return;
  const member = classProperty(signature, token, false);
  const mapped = mappedIndexKey(signature, spelling, token);
  let value: string | undefined;
  if (typeof member === 'object') value = projectedPropertyValue(member);
  else if (
    mapped === 'property' ||
    (!needsGuard && (signature.key ?? mapped) === 'string' && !objectProperties.has(token))
  )
    value = projectedPropertyValue(signature);
  if (!value) return;
  applications.push({ signature, source, spelling });
  return atSource(
    source,
    {
      declaredAtScope: signature.scope,
      lookupPosition: signature.def.declarationRange,
    },
    value,
  );
}

/** Nested indexes may select a type private to the tuple declaration. A public
 * spelling at the call site cannot identify it. Follow only exact positions. */
export function declaredTupleOwner(
  receiver: TypeRef,
  steps: readonly MixedChainStep[],
  indexes: ScopeResolutionIndexes,
  site: Context['useSite'],
  guardedField = false,
) {
  const spelling = receiver.declaredSpelling ?? receiver.rawName;
  const name = tsAppliedName(spelling) ?? receiver.rawName;
  if (bindsTypeParameter(receiver.declaredAtScope, name, indexes)) return;
  const applications: AliasApplication[] = [];
  const projection = {
    indexed: true,
    applications,
    checked: checksIndexedReads(site.inScope, indexes),
  };
  let source = receiver;
  let container = spelling;
  for (const step of steps) {
    const position = tuplePosition(step, site, indexes, guardedField);
    if (!position) return;
    const next =
      position.key === undefined
        ? projectedSlot(receiver, source, container, position.index, false, indexes, projection)
        : keyedSlot(
            source,
            container,
            position.key,
            indexes,
            applications,
            // A dotted name must be a declared property. The project may
            // prohibit property access through a string index signature.
            step.kind === 'field' || (!!projection.checked && !position.guarded),
          );
    if (!next) return;
    if (
      next.declaredSpelling?.endsWith('?') &&
      !position.guarded &&
      callStrictNullChecks(site, indexes) !== false
    )
      return;
    const current = appliedSlot(applications, next, indexes);
    if (!current) return;
    source = current;
    container = current.rawName;
  }
  const def = uniqueDeclaration(tsAppliedName(source.rawName) ?? source.rawName, {
    scope: source.declaredAtScope,
    position: source.lookupPosition,
    indexes,
  });
  if (def?.type === 'Class' || def?.type === 'Interface')
    return { def, declaredSpelling: source.rawName };
}

/** The final indexed result may be private to the signature's module.
 * Save the definition at the same source site used by the validation pass. */
export const indexedOwners = new WeakMap<
  SourcePosition,
  { def: SymbolDefinition; declaredSpelling: string }
>();

function sequenceSpelling(value: string, immutable: boolean) {
  return immutable ? 'readonly ' + value : value;
}

/** The next subscript reads the slot at the use site. Rebind each slot independently
 * so an inaccessible sibling cannot hide a known type or capture a local namesake. */
export function signatureTuple(
  signature: DeclaredSignature,
  container: string,
  context: ProjectionContext,
  tuple: readonly string[],
  remaining = MAX_CHAIN_DEPTH,
  immutable = !!signature.readonlyTuple,
): string | undefined {
  if (!remaining) return;
  const slots = signatureTupleSlots(signature, container, context, tuple, remaining);
  return sequenceSpelling('[' + slots.join(', ') + ']', immutable);
}

function signatureTupleSlots(
  signature: DeclaredSignature,
  container: string,
  context: ProjectionContext,
  tuple: readonly string[],
  remaining: number,
) {
  return tuple.map((part) => {
    const rest = part.startsWith('...');
    const optional = part.endsWith('?');
    const type = part.slice(rest ? 3 : 0, optional ? -1 : undefined);
    const slot = signatureElement(signature, container, context, type, undefined, remaining - 1);
    if (rest) return '...' + (slot ?? (writtenArrayElement(type) ? 'unknown[]' : ''));
    return (slot ?? 'unknown') + (optional ? '?' : '');
  });
}

export function signatureElement(
  signature: DeclaredSignature,
  container: string,
  context: ProjectionContext,
  value: string | undefined,
  selectedMember?: string,
  remaining = MAX_CHAIN_DEPTH,
): string | undefined {
  if (!value) return;
  // Bare formals do not consume the nesting budget of their argument.
  let outer = context.outer;
  for (;;) {
    const parameter = signatureParameterIndex(signature, value);
    if (parameter < 0) break;
    if (!outer) return typeApplicationArguments(container)?.[parameter];
    value = outer.args[parameter];
    if (!value) return;
    signature = outer.signature;
    outer = outer.outer;
  }
  // Type keywords keep their identity across scopes without a declaration.
  if (isTypeKeyword(value)) return value;
  if (outer !== context.outer) context = { ...context, outer };
  const array = arrayElement(value, signature, context.indexes);
  if (array) {
    if (!remaining) return;
    const element = signatureElement(
      signature,
      container,
      context,
      array,
      undefined,
      remaining - 1,
    );
    return arraySpelling(element, isReadonlySequence(value));
  }
  const tuple = tupleElements(value);
  // An inline tuple owns its modifier independently of the enclosing alias.
  if (tuple)
    return signatureTuple(
      signature,
      container,
      context,
      tuple,
      remaining,
      isReadonlySequence(value),
    );
  return signatureReference(signature, container, context, value, selectedMember, remaining);
}

function arraySpelling(element: string | undefined, immutable: boolean) {
  if (!element) return;
  const item = isReadonlySequence(element) ? '(' + element + ')' : element;
  return sequenceSpelling(item + '[]', immutable);
}

function signatureReference(
  signature: DeclaredSignature,
  container: string,
  context: ProjectionContext,
  value: string,
  selectedMember: string | undefined,
  remaining: number,
): string | undefined {
  const { def } = signature;
  // The shared field walk will resolve this spelling at the container declaration. A
  // concrete result type from another declaration must denote the same symbol there.
  const head = tsAppliedName(value);
  const result = declaredIndexResult(head ?? value, {
    ...context,
    scope: signature.scope,
    position: def.declarationRange,
  });
  if (!result) return;
  if (
    selectedMember &&
    context.useSite?.atRange &&
    (result.type === 'Class' || result.type === 'Interface')
  )
    indexedOwners.set(context.useSite.atRange, { def: result, declaredSpelling: value });
  const spellings = head ? [value] : [value, ...(typeApplicationArguments(container) ?? [])];
  const local = spellings.find(
    (name) => declaredIndexResult(tsAppliedName(name) ?? name, context)?.nodeId === result.nodeId,
  );
  if (!local) context.onPrivateType?.();
  if (!local || !head) return local;
  if (!remaining) return;
  const args = typeApplicationArguments(value)!.map(
    (argument) =>
      signatureElement(signature, container, context, argument, undefined, remaining - 1) ??
      'unknown',
  );
  return head + '<' + args.join(', ') + '>';
}
