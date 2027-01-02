import type {
  Callsite,
  ConstraintContext,
  ParameterTypeClass,
  ParsedFile,
  ReferenceSite,
  ScopeId,
  SourcePosition,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import type { KnowledgeGraph } from '../../../graph/types.js';
import { cppAnonymousNamespaceSegment } from '../../class-extractors/configs/c-cpp.js';
import {
  AMBIGUOUS_POSITION,
  qualifiedKey,
  receiverShapeTag,
  type GraphNodeLookup,
} from '../../scope-resolution/graph-bridge/node-lookup.js';
import { resolveDefGraphId } from '../../scope-resolution/graph-bridge/ids.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { ReceiverMemberResolution } from '../../scope-resolution/contract/scope-resolver.js';
import { buildMro, defaultLinearize } from '../../scope-resolution/passes/mro.js';
import {
  isOverloadAmbiguousAfterNormalization,
  narrowOverloadCandidates,
  narrowOverloads,
} from '../../scope-resolution/passes/overload-narrowing.js';
import { findReceiverTypeBinding, isClassLike } from '../../scope-resolution/scope/walkers.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { parameterShapeIdTag } from '../../utils/method-props.js';
import { extractTemplateArguments } from '../../utils/template-arguments.js';
import {
  parseTypeParameterList,
  syntaxOffsets,
  withoutTypeComments,
} from '../../utils/type-parameters.js';
import { cppInlineNamespaceNames } from './adl.js';
import { cppArityCompatibility } from './arity.js';
import {
  classifyCppParameterType,
  computeCppDeclarationArity,
  findCppOperatorCast,
  findFuncDeclarator,
  normalizeCppTemplateArgType,
} from './arity-metadata.js';
import { integerId } from './integer-literal.js';
import { conditionalFriends } from './friend-conditions.js';
import {
  CPP_INVENTED_SLOT,
  cppAcceptsTemplateArguments,
  cppDeducedReturn,
  cppParameterSlots,
  cppPathWithoutArguments,
  cppSlotArguments,
  cppTemplateParameterName,
  cppTemplateTokens,
  isCppParameterPack,
  mayContainCppCv,
  mentionsBaseParameter,
  type CppCategoryOf,
  type CppParameterSlot,
  type CppTemplateFacts,
} from './template-parameters.js';
import {
  argumentTerms,
  baseParameterBindings,
  bindDeducedType,
  CPP_UNKNOWN_KIND,
  CPP_UNKNOWN_VALUE,
  sameDeducedType,
  sameTemplateArguments,
  specializedBase,
  templateArgumentKeys,
  type ArgumentList,
  type ArgumentShapes,
  type BoundTemplate,
  type CppArgumentSite,
  type ResolveArgument,
} from './base-template-arguments.js';
import {
  canonicalCppTypeTerm,
  excludesCppArgument,
  specializationPatterns,
} from './template-specialization.js';
import { CPP_FUNDAMENTAL_POINTEE, stripCppSpecifiers } from './interpret.js';
import {
  isCppParameterKind,
  splitIntegerArgument,
  valueParameterKind,
  type CppParameterKind,
} from './integer-literal.js';
import { extractCppVisibility } from './member-visibility.js';
import {
  captureCppConstants,
  cppTypedValue,
  isCapturedConstant,
  type CapturedConstant,
} from './named-constants.js';
import { cppUnresolvedQualifiedBase } from './two-phase-lookup.js';
import {
  conflictingTemplateArguments,
  cppDeducedTemplateArgument,
  cppTemplateArgumentUses,
  type CppSameType,
} from './constraint-filter.js';
import { cppReturnGuard, isConstraintExpr } from './constraint-extractor.js';
import { preferCppConstraint } from './constraint-order.js';
import {
  clearCppImplicitObjects,
  combineCppCv,
  cppAliasAccess,
  cppCallObject,
  cppImplicitObjectFacts,
  cppMethodQualifiers,
  cppMethodObject,
  cppObjectCanBind,
  cppObjectNoWorse,
  cppReceiverQualifier,
  type CppImplicitObject,
} from './implicit-object.js';
import { narrowExplicitOverloads } from './explicit-overloads.js';
import { anchorCppTemplateRedeclarations } from './template-anchors.js';
import { indexCppWorkspaceTypes, isCppTemplateParameterName } from './workspace-types.js';
import type { CPP_NARROWING_HOOKS } from './overload-hooks.js';

interface EnclosingTemplates {
  /** In Outer<T>::Base<U>, T belongs to Outer. Keep it out of Base's arguments. */
  readonly enclosingArguments?: readonly string[];
}

interface CapturedBaseEdge extends EnclosingTemplates {
  /** Only if the base has the same name, as in Box<int> : Box<char>. */
  readonly childArguments?: readonly string[];
  readonly childName: string;
  readonly childQualifiedName?: string;
  readonly baseName: string;
  readonly baseQualifiedName?: string;
  readonly templateArguments?: string;
  readonly isVirtual: boolean;
  readonly isPublic?: boolean;
  readonly isProtected?: true;
}

interface CapturedMemberUsing extends EnclosingTemplates {
  readonly position?: { readonly startLine: number; readonly startCol: number };
  readonly childName: string;
  readonly childQualifiedName?: string;
  readonly baseName: string;
  readonly baseQualifiedName?: string;
  readonly templateArguments?: string;
  readonly memberName: string;
  readonly visibility?: 'private' | 'protected';
}

interface ResolvedMemberUsing extends EnclosingTemplates {
  readonly baseDefId: string;
  /** The primary template if the base is a specialization of it. */
  readonly primary?: SymbolDefinition;
  readonly templateArguments?: string;
  readonly unique?: boolean;
  readonly memberName: string;
  readonly visibility?: 'private' | 'protected';
}

interface CapturedClassFriend {
  readonly childName: string;
  readonly childQualifiedName: string;
  readonly target: string;
  /** A qualified function friend grants only this overload access. */
  readonly member?: string;
  /** Resolve the leading qualifier in the granting class's lexical scope. */
  readonly relative?: true;
}

export interface CppMemberLookupSideChannel {
  readonly classFriends?: readonly CapturedClassFriend[];
  readonly baseEdges: readonly CapturedBaseEdge[];
  readonly memberUsings: readonly CapturedMemberUsing[];
  /** Names and template parameter facts keyed by the start of each
   * class, namespace, alias or function template declaration. */
  readonly typeNames?: readonly CapturedTypeName[];
  readonly constants?: readonly CapturedConstant[];
}

interface CapturedParameterSlot extends Omit<CppParameterSlot, 'defaultOwner'> {
  /** A parameter of the body hides a name in the default from the forward declaration. */
  readonly unresolvedDefault?: true;
}

interface CapturedTypeName extends CppTemplateFacts {
  readonly parameterSlots?: readonly CapturedParameterSlot[];
  readonly startLine: number;
  readonly startCol: number;
  readonly name: string;
  readonly specialization?: true;
  /** The written name after template<>, as in Outer<int>::Inner. */
  readonly specializedMember?: string;
  readonly templateForward?: true;
  /** Earliest declaration of the retained primary in this file. */
  readonly forwardDeclaration?: { readonly startLine: number; readonly startCol: number };
  /** This class has an operator T() template, which has no definition of its own. */
  readonly conversionTemplate?: true;
  readonly templateArity?: number;
  /** Only present when trailing defaults permit a shorter argument list. */
  readonly requiredTemplateArity?: number;
}

/** The same facts, with the defaults of declarations in other files. */
interface CompletedTypeName extends CapturedTypeName {
  readonly parameterSlots?: readonly CompletedSlot[];
}
type CompletedSlot = CapturedParameterSlot & Pick<CppParameterSlot, 'defaultOwner'>;

const capturedByFile = new Map<string, CppMemberLookupSideChannel>();
// Captures keep the source spelling for access and virtual inheritance.
// Associate it with the exact parent selected before EXTENDS emission.
interface BaseAlias {
  readonly id: string;
  readonly typeArguments?: readonly string[];
  readonly primary?: SymbolDefinition;
  /** The base is nested in a specialization. The arguments written for the
   * enclosing template do not bind the parameters of that specialization. */
  readonly inSpecialization?: boolean;
}
const cppBaseAliases = new Map<string, Map<string, BaseAlias>>();

function templateArgumentList(args: readonly string[] | undefined) {
  return args && '<' + args.join(',') + '>';
}

/** O<int>::I and O<char>::I are different bases with the same path. */
function baseAliasKey(name: string, args = '', enclosing: readonly string[] = []) {
  const base = normalizeTemplateSpacing(name).replaceAll('::', '.');
  const outer = enclosing.map(normalizeTemplateSpacing).join('');
  return base + (templateArgumentsOf(args) ?? args) + '|' + outer;
}

/** The path of a dependent base can have been completed to ::ns::Outer::Base. */
function baseAliasAt(aliases: ReadonlyMap<string, BaseAlias> | undefined, key: string) {
  const exact = aliases?.get(key);
  if (exact || !aliases) return exact;
  const longer = [...aliases].filter(([path]) => path.startsWith('.') && path.endsWith('.' + key));
  return longer.length === 1 ? longer[0][1] : undefined;
}

function cppBaseAlias(child: SymbolDefinition, edge: CapturedBaseEdge): BaseAlias | undefined {
  const aliases = cppBaseAliases.get(child.nodeId);
  const { templateArguments: args, enclosingArguments: enclosing } = edge;
  const name = edge.baseQualifiedName ?? edge.baseName;
  const alias = baseAliasAt(aliases, baseAliasKey(name, args));
  if (alias || !aliases || !enclosing) return alias;
  const nested = baseAliasAt(aliases, baseAliasKey(name, args, enclosing));
  if (nested || !args) return nested;
  // The reference to O<int>::I<char> does not have the arguments of I.
  const template = baseAliasAt(aliases, baseAliasKey(name, '', enclosing));
  return template && { ...template, typeArguments: extractTemplateArguments(args) };
}

export function recordCppBaseAlias(child: SymbolDefinition, site: ReferenceSite, alias: BaseAlias) {
  const written = templateArgumentList(site.typeArguments);
  let aliases = cppBaseAliases.get(child.nodeId);
  if (!aliases) {
    aliases = new Map();
    cppBaseAliases.set(child.nodeId, aliases);
  }
  const parts = splitQualifiedSegments(site.rawQualifiedName ?? site.name);
  const path = cppPathWithoutArguments(site.rawQualifiedName ?? site.name);
  aliases.set(baseAliasKey(path, written, enclosingLists(parts)), alias);
}

const classFriendPairs = new Set<string>();
const memberFriendClasses = new Set<string>();
type FriendFiles = Map<string, string | null>;
type Includers = (file: string) => ReadonlySet<string>;
const pendingClassFriends: (
  | { host: SymbolDefinition; spelling: string; member?: string }
  | { hosts: readonly SymbolDefinition[]; targets: FriendFiles }
)[] = [];

export function cppHasQualifiedFriends(): boolean {
  return pendingClassFriends.length > 0;
}

/** Hierarchy construction identifies the host. Namespace and include
 * visibility become available later, when the provider builds type scopes. */
export function bindCppClassFriends(
  resolve: (
    host: SymbolDefinition,
    spelling: string,
    member?: string,
  ) => SymbolDefinition | undefined,
  includedBy: Includers,
): void {
  for (const pending of pendingClassFriends) {
    if ('targets' in pending) {
      bindIncludedFriends(pending.hosts, pending.targets, includedBy);
      continue;
    }
    const { host, spelling, member } = pending;
    const friend = resolve(host, spelling, member);
    if (!friend) continue;
    const pair = `${host.nodeId}\0${friend.nodeId}`;
    if (member) memberFriendClasses.add(friend.nodeId);
    classFriendPairs.add(member ? pair + '\0' + member : pair);
  }
  pendingClassFriends.length = 0;
}

// Group each spelling once by translation unit. Two headers can be visible
// together even if neither includes the other. Conflicts stay in that unit.
function bindIncludedFriends(
  hosts: readonly SymbolDefinition[],
  targets: FriendFiles,
  includedBy: Includers,
) {
  const units: FriendFiles = new Map();
  for (const [file, id] of targets) {
    for (const unit of includedBy(file)) units.set(unit, units.has(unit) ? null : id);
  }
  for (const host of hosts) {
    for (const unit of includedBy(host.filePath)) {
      const id = units.get(unit);
      if (id) classFriendPairs.add(`${host.nodeId}\0${id}`);
    }
  }
}

export function cppHasMemberFriends(caller: string) {
  return memberFriendClasses.has(caller);
}

function friendSignature(
  name: string,
  fn: Pick<SymbolDefinition, 'parameterTypes' | 'parameterTypeClasses'>,
  object?: CppImplicitObject,
) {
  if (!fn.parameterTypes) return;
  const shape = parameterShapeIdTag(fn.parameterTypes, fn.parameterTypeClasses, true);
  return JSON.stringify([name, fn.parameterTypes, shape, object?.cv ?? 'none', object?.category]);
}

export function cppClassGrantsFriendship(
  declaring: string,
  caller: string,
  method?: SymbolDefinition,
) {
  if (!classFriendPairs.size) return false;
  const pair = `${declaring}\0${caller}`;
  if (classFriendPairs.has(pair)) return true;
  if (!method?.qualifiedName) return false;
  const name = method.qualifiedName.slice(method.qualifiedName.lastIndexOf('.') + 1);
  const signature = friendSignature(name, method, cppMethodObject(method));
  return !!signature && classFriendPairs.has(pair + '\0' + signature);
}
const typeNamesByPosition = new WeakMap<
  CppMemberLookupSideChannel,
  Map<string, CapturedTypeName>
>();

/** Class templates with defaults from another file. The captured facts stay unchanged,
 * because a later analysis can reuse them with a different header. */
let completedFacts = new WeakMap<CapturedTypeName, CompletedTypeName>();

/** Share sparse type-name facts between using and alias lookup. A new
 * parse or worker replay replaces the file snapshot and its cache key. */
export function cppTypeNameAt(
  file: string,
  at: Pick<CapturedTypeName, 'startLine' | 'startCol'>,
): CompletedTypeName | undefined {
  const fact = capturedTypeNameAt(file, at);
  return fact && (completedFacts.get(fact) ?? fact);
}

function capturedTypeNameAt(file: string, at: Pick<CapturedTypeName, 'startLine' | 'startCol'>) {
  const facts = capturedByFile.get(file);
  if (!facts?.typeNames) return;
  let entries = typeNamesByPosition.get(facts);
  if (!entries) {
    entries = new Map(facts.typeNames.map((name) => [name.startLine + ':' + name.startCol, name]));
    typeNamesByPosition.set(facts, entries);
  }
  return entries.get(at.startLine + ':' + at.startCol);
}

export function cppConversionTemplateOwners(file: string) {
  const names = capturedByFile.get(file)?.typeNames ?? [];
  return names.flatMap((fact) => (fact.conversionTemplate ? [fact.name] : []));
}

const constantsByPosition = new WeakMap<
  CppMemberLookupSideChannel,
  Map<string, CapturedConstant>
>();

function constantAt(file: string, key: string): CapturedConstant | undefined {
  const facts = capturedByFile.get(file);
  if (!facts?.constants) return;
  let entries = constantsByPosition.get(facts);
  if (!entries) {
    entries = new Map();
    for (const fact of facts.constants) {
      entries.set(fact.startLine + ':' + fact.startCol, fact);
      if (!fact.member) continue;
      // Two branches of an #if can declare one enumerator.
      const other = entries.get(fact.member);
      const { value, ...unknown } = fact;
      entries.set(fact.member, other && other.value !== value ? unknown : fact);
    }
    constantsByPosition.set(facts, entries);
  }
  return entries.get(key);
}

function positionKey(range: SymbolDefinition['nameRange']) {
  return range ? range.startLine + ':' + range.startCol : '';
}

/** A scoped enumerator needs the name of its enum. */
export function cppNamesConstant(def: SymbolDefinition): boolean {
  if (def.type === 'Const') return !constantAt(def.filePath, positionKey(def.nameRange))?.scoped;
  return def.type === 'Variable' || def.type === 'Property';
}

/** The declared type of a constant, if it has to be looked up. */
export function cppConstantTypeName(def: SymbolDefinition) {
  return constantAt(def.filePath, positionKey(def.nameRange))?.typeName;
}

function variableValue(
  { value, typeName }: CapturedConstant,
  def: SymbolDefinition,
  typeOf?: (name: string) => string | undefined,
) {
  if (!value || !typeName) return value;
  const type = typeOf?.(typeName);
  if (type) return cppTypedValue(value, type);
  // An alias of an unsigned type would wrap a negative value.
  return value.startsWith('-') ? undefined : `${value}\0?${def.nodeId}`;
}

/** A constant as a template argument. An enumerator keeps its enum next to the
 * value, for a parameter that deduces the type. A `?` marks what is not known, and
 * the declaration that follows it makes two uses of one constant equal. */
export function cppConstantArgument(
  def: SymbolDefinition,
  enumerator?: string,
  typeOf?: (name: string) => string | undefined,
) {
  const key =
    enumerator === undefined
      ? positionKey(def.nameRange)
      : positionKey(def.declarationRange) + ':' + enumerator;
  const fact = constantAt(def.filePath, key);
  if (!fact?.member) {
    if (enumerator !== undefined) return;
    return (fact && variableValue(fact, def, typeOf)) ?? CPP_UNKNOWN_VALUE + def.nodeId;
  }
  const value = fact.value ?? `${CPP_UNKNOWN_VALUE}${def.filePath}:${fact.member}`;
  const start = fact.member.slice(0, fact.member.lastIndexOf(':'));
  return `${value}\0enum:${def.filePath}:${start}`;
}

let directParentsByDefId = new Map<string, readonly string[]>();
let virtualEdges = new Set<string>();
let ancestorsByDefId = new Map<string, ReadonlySet<string>>();
const pendingMemberUsings: { child: SymbolDefinition; declaration: CapturedMemberUsing }[] = [];
let memberUsingsByDefId = new Map<string, readonly ResolvedMemberUsing[]>();
const templateUsingNames = new Set<string>();
let inheritedLookupCache = new Map<string, CachedInheritedLookup>();
const possibleBaseNames = new Map<string, Set<string>>();
const conversionClassIds = new Map<string, string>();
/** The complete name behind a name, or an empty one if it is the name of several classes.
 * A template and its specializations have one path, but several IDs. */
const conversionClassPaths = new Map<string, string>();
const primaryTemplateIds = new Map<string, string>();
/** The names of namespace aliases, as in "namespace fs = std::filesystem". */
let namespaceAliases: ReadonlySet<string> = new Set();
const STANDARD_NAMESPACE = /^(?:::)?std(?:::|$)/;
/** The namespaces of the project, as in "app::detail" and "detail". */
const namespacePaths = new Set<string>();
const conversionTemplates = new Map<string, CppTemplateFacts>();
// The type behind each alias name, or an empty string if it has several.
const conversionAliases = new Map<string, string>();
const identityTokens = new Map<string, string>();
let nestedConversionTypes = new WeakMap<ParameterTypeClass, string>();
interface ConversionParent extends EnclosingTemplates {
  readonly id?: string;
  readonly primary?: SymbolDefinition;
  readonly templateArguments?: string;
  readonly isVirtual: boolean;
  readonly isPublic: boolean;
  readonly isProtected?: true;
  /** Both classes are members of one class. */
  readonly sharesOwner: boolean;
  /** The written arguments after lookup, only for conversion ranking. Inside Outer<T>,
   * Outer<T>::Base names the Base of the same instance. */
  bound?: {
    readonly enclosing?: readonly string[];
    readonly terminal?: string;
    readonly injected: boolean;
  };
}
const conversionParents = new Map<string, ConversionParent[]>();
/** By name, the declarations of a template that derive from another instance of it,
 * with the bases that they write. */
const selfDerivedClasses = new Map<string, Map<SymbolDefinition, readonly CapturedBaseEdge[]>>();
const classSpecializations = new Map<string, SymbolDefinition[]>();

// A named using can select a specialization even if no call spells it.
// An ordinary base can also fix the parameter types of inherited overloads.
export function cppNeedsTemplateLookup() {
  if (pendingMemberUsings.length || templateUsingNames.size) return true;
  for (const edges of conversionParents.values()) {
    if (edges.some((edge) => !!edge.templateArguments)) return true;
  }
  return false;
}

export interface BaseAccess {
  readonly accessible: boolean;
  readonly unique: boolean;
}
const SAME_CLASS: BaseAccess = { accessible: true, unique: true };
const UNKNOWN_BASE: BaseAccess = { accessible: false, unique: false };
const accessibleBaseCache = new Map<string, BaseAccess>();

// Names of the direct bases whose constructors a class inherits.
const inheritedConstructorBases = new Map<string, Set<string>>();

/** The conversion indexes list Outer<int>::Inner by its plain name. */
export function cppConversionClass(type: string) {
  const nested = cppNestedTemplatePath(type);
  if (!nested) return { name: type };
  return {
    name: stripTemplateSuffix(nested.name),
    enclosing: nested.enclosingArguments,
    terminal: templateArgumentsOf(nested.name),
  };
}

// A second Owner::In makes the short name ambiguous, but the qualified
// declaration still proves which template instance is being converted.
export function hasIndexedCppNestedClass(type: string): boolean {
  return type.includes('>::') && !!conversionClassIds.get(cppConversionClass(type).name);
}

// The shape stores Inner<U>'s arguments separately for deduction. Put them
// back only for conversion ranking, leaving the graph signature untouched.
export function cppNestedConversionType(type: string, shape?: ParameterTypeClass): string {
  if (!shape) return type;
  return nestedConversionTypes.get(shape) ?? writtenConversionType(type, shape);
}

function writtenConversionType(type: string, shape: ParameterTypeClass): string {
  if (!shape.typeIdentity && shape.base.includes('>::') && shape.templateArguments)
    return shape.base + templateArgumentList(shape.templateArguments);
  return type;
}

const ARGUMENT_NAME =
  /(?:::)?[_\p{XID_Start}]\p{XID_Continue}*(?:::[_\p{XID_Start}]\p{XID_Continue}*)*/gu;

/** Stands for a declaration in an argument list. Its ID can contain a comma or a quote. */
function identityToken(id: string): string {
  let token = identityTokens.get(id);
  if (!token) {
    token = '#' + identityTokens.size;
    identityTokens.set(id, token);
  }
  return token;
}

/** Overloads are compared pairwise, so the same few arguments come up again and again. */
const certainArguments = new Map<string, { value: string | undefined }>();

function certainArgument(arg: string, kind?: CppParameterKind): string | undefined {
  const isAuto = kind === 'auto';
  const key = isAuto ? '\0' + arg : arg;
  let known = certainArguments.get(key);
  if (!known) {
    // Stored before the search, because an alias can lead back to its own name.
    known = { value: undefined };
    certainArguments.set(key, known);
    known.value = findCertainArgument(arg, isAuto);
  }
  return known.value;
}

/** The value or type of an argument, if it is known. A list that was bound in its
 * own scope starts each argument with `@` and has a `?` for an unknown value. In any other
 * list a constant, an expression and a class outside the index stay undefined. */
function findCertainArgument(arg: string, isAuto: boolean): string | undefined {
  if (arg.startsWith('@')) {
    const bound = integerId(arg.slice(1), isAuto);
    if (!bound.includes('?')) return bound;
    // Both lists belong to one template, so a number has the same type in them. Only a
    // number above 127 can become another one in a narrow type.
    const number = bound.split(CPP_UNKNOWN_KIND, 1)[0];
    return !isAuto && bound === number + CPP_UNKNOWN_KIND && Number(number) <= 127
      ? number
      : undefined;
  }
  const text = integerId(normalizeCppTemplateArgType(arg), isAuto);
  if (splitIntegerArgument(text) || /^(?:true|false|(?:u8|[LUu])?'\\x[\da-f]+')$/.test(text))
    return text;
  let certain = /^[\s\p{XID_Continue}:,*&<>]+$/u.test(text);
  const type = text.replaceAll(ARGUMENT_NAME, (name, offset: number) => {
    if (/^(?:const|volatile)$/.test(name) || CPP_FUNDAMENTAL_POINTEE.test(name)) return name;
    const id = conversionClassIds.get(name.replace(/^::/, ''));
    if (id && !conversionAliases.has(trailingIdentifier(name))) return identityToken(id);
    // In Outer<long>::Value the alias depends on the arguments of Outer.
    const isMember = text[offset - 1] === '>';
    const target = id || isMember ? undefined : aliasedArgument(trailingIdentifier(name));
    certain &&= target !== undefined;
    return target ?? name;
  });
  return certain ? type : undefined;
}

/** The type behind "using Number = int" if every alias of that name has the same one. */
function aliasedArgument(name: string): string | undefined {
  const target = !isCppTemplateParameterName(name) && conversionAliases.get(name);
  const type = target ? certainArgument(target) : undefined;
  // The const in "const Pointer" would belong to another level of the pointer.
  return type && !/[*&]/.test(type) ? type : undefined;
}

const NO_CLASS_PATH = /[*&()[\]]|\b(?:const|volatile|typename|decltype)\b/;
let classesBehindAlias = new WeakMap<ParameterTypeClass, ParameterTypeClass>();

/** The path behind "using BoxI = Box<int>" if every alias of that name has the same one. */
function aliasedClass(name: string, depth = 0): string | undefined {
  // A class of that name can be meant as well.
  if (depth > 8 || conversionClassIds.has(name)) return;
  const target = isCppTemplateParameterName(name) ? undefined : conversionAliases.get(name);
  const path = target?.replace(/^(?:struct|class|union|enum)\s+/, '').trim();
  if (!path || NO_CLASS_PATH.test(path) || CPP_FUNDAMENTAL_POINTEE.test(path)) return;
  return aliasedClass(path, depth + 1) ?? path;
}

/** Spell BoxI as Box<int> and BoxI::Item as Box<int>::Item. Otherwise two names of one
 * class look like two classes. */
export function withoutCppClassAlias(shape: ParameterTypeClass): ParameterTypeClass {
  const [first] = shape.base.split('::', 1);
  // The other type can be written without n::, so the short name must have one meaning too.
  const isAlias = [shape.base, trailingIdentifier(shape.base)].every(
    (name) => conversionAliases.get(name) && !conversionClassIds.has(name),
  );
  const name = isAlias ? shape.base : first;
  if (!conversionAliases.get(name) || shape.pointeeKind) return shape;
  let result = classesBehindAlias.get(shape);
  if (!result) {
    const path = aliasedClass(name);
    const rest = { ...shape };
    delete rest.typeIdentity;
    const isWhole = name === shape.base && !shape.templateArguments;
    if (path && isWhole) {
      const { base, templateArguments } = classifyCppParameterType(path, '');
      result = { ...rest, base, ...(templateArguments && { templateArguments }) };
    } else if (path && name !== shape.base)
      result = { ...rest, base: path + shape.base.slice(name.length) };
    else result = shape;
    classesBehindAlias.set(shape, result);
  }
  return result;
}

/** One certain difference decides, even next to an unknown argument. */
function provenSame(parts: readonly (boolean | undefined)[]): boolean | undefined {
  if (parts.includes(false)) return false;
  return parts.includes(undefined) ? undefined : true;
}

function instanceArguments(written: readonly string[], info?: CppTemplateFacts) {
  const args: (string | undefined)[] = [...written];
  const slots: readonly CapturedParameterSlot[] = info?.parameterSlots ?? [];
  // Binding a list adds its defaults. Without it they are present but unknown.
  for (const slot of slots.slice(args.length)) {
    if (!hasDefault(slot)) break;
    args.push(undefined);
  }
  return args;
}

/** Undefined if the arguments may or may not be equal. */
function sameArguments(left: string, right: string, info?: CppTemplateFacts): boolean | undefined {
  if (left === right) return true;
  const written = (list: string) => extractTemplateArguments(list) ?? [];
  return sameArgumentLists(written(left), written(right), info);
}

function sameArgumentLists(
  left: readonly string[],
  right: readonly string[],
  info?: CppTemplateFacts,
): boolean | undefined {
  const a = instanceArguments(left, info);
  const b = instanceArguments(right, info);
  // Sig<Args...> takes any number of arguments.
  if ([...left, ...right].some((arg) => arg.endsWith('...'))) return;
  if (a.length !== b.length) return false;
  return provenSame(
    a.map((arg, i) => {
      const other = b[i];
      if (arg === undefined || other === undefined) return;
      // After using std::string, both names are left without a declaration.
      if (arg === other || arg.endsWith('::' + other) || other.endsWith('::' + arg)) return true;
      const kind = info?.parameterKinds?.[i];
      const first = certainArgument(arg, kind);
      const second = certainArgument(other, kind);
      return first && second ? first === second : undefined;
    }),
  );
}

/** The ID of the class template with this name, also if it has specializations. */
function templateIdOf(name: string): string | undefined {
  const id =
    conversionClassIds.get(name) || primaryTemplateIds.get(conversionClassPaths.get(name) ?? '');
  return id && conversionTemplates.has(id) ? id : undefined;
}

const templateOfClass = (name: string) => conversionTemplates.get(templateIdOf(name) ?? '');

/** The templates around a class from the inside out. Namespaces and ordinary classes in
 * paths such as Outer<1u>::Plain::Inner have no arguments. */
function enclosingTemplateIds(owner: string): string[] {
  const templates: string[] = [];
  for (let end = owner.lastIndexOf('::'); end > 0; end = owner.lastIndexOf('::', end - 1)) {
    const id = templateIdOf(owner.slice(0, end));
    if (id) templates.push(id);
  }
  return templates;
}

/** Different spellings can name one instance. A class named inside its template,
 * as in void take(Inner), has no written arguments at all. */
function sameInstance(owner: string, left?: readonly string[], right?: readonly string[]) {
  if (!left || !right) return true;
  if (left.length !== right.length) return false;
  if (left.every((list, i) => list === right[i])) return true;
  const ids = enclosingTemplateIds(owner);
  return provenSame(
    left.map((list, i) =>
      sameArguments(list, right[i], conversionTemplates.get(ids[left.length - i - 1])),
    ),
  );
}

export function cppConversionBaseNames(
  type: string,
  constructors = false,
): ReadonlySet<string> | undefined {
  const { name } = cppConversionClass(type);
  if (!constructors) return possibleBaseNames.get(name);
  // using B::B also passes on the constructors that B inherits.
  const bases = new Set(inheritedConstructorBases.get(name));
  for (const base of bases)
    for (const next of inheritedConstructorBases.get(base) ?? []) bases.add(next);
  return bases;
}

/** True if a base of this class is a template parameter, ambiguous or not indexed. */
export function cppHasUnknownBase(type: string): boolean {
  const id = conversionClassIds.get(cppConversionClass(type).name);
  if (!id) return false;
  return [id, ...(ancestorsByDefId.get(id) ?? [])].some((owner) =>
    conversionParents.get(owner)?.some((parent) => !parent.id),
  );
}

function isCppProjectNamespace(path: string): boolean {
  return namespacePaths.has(path) || path.split('::').some((name) => namespaceAliases.has(name));
}

/** Whether a member of this scope can be a class of the project with another name. It
 * comes from a using-declaration, an alias or a base. */
export function isCppProjectScope(path: string): boolean {
  return conversionClassIds.has(path) || isCppProjectNamespace(path);
}

/** Compare the name of a class outside the index with any other class name. A
 * using-declaration or a namespace alias gives one class several names. */
function sameSpelledClass(unseen: string, other: string, isIndexed: boolean): boolean | undefined {
  if (unseen.includes('>::') || other.includes('>::')) return false;
  const [a, b] = [unseen, other].map((name) => {
    const end = stripTemplateSuffix(name).lastIndexOf('::');
    return { owner: end < 0 ? '' : name.slice(0, end), name: name.slice(end < 0 ? 0 : end + 2) };
  });
  if (a.name !== b.name) return false;
  // A project namespace without a class of that name can only name another one.
  if (isCppProjectNamespace(a.owner) && (isIndexed || isCppProjectNamespace(b.owner)))
    return conversionClassPaths.get(stripTemplateSuffix(a.name)) ? true : undefined;
  // Outside the index "string" only makes sense as std::string.
  if (!isIndexed) return !a.owner || !b.owner || undefined;
  // A project cannot add one of its own classes to std.
  return STANDARD_NAMESPACE.test(a.owner) && !STANDARD_NAMESPACE.test(b.owner) ? false : undefined;
}

/** The direct bases with their arguments as written, e.g. "<T>". A base outside the index has no ID. */
export function cppWrittenBases(
  classId: string,
): readonly { readonly id?: string; readonly templateArguments?: string }[] {
  return conversionParents.get(classId) ?? [];
}

/** Whether two names could be one class, but nothing here proves it. */
export function isOpenCppSpelling(left: string, right: string): boolean {
  return sameConversionClass(left, right) === undefined;
}

/** An unqualified class spelling is usable here only when the workspace index
 * maps it and the qualified spelling to the same unambiguous declaration. */
function sameConversionClass(left: string, right: string): boolean | undefined {
  if (left === right) return true;
  if (!left.includes('::') && !right.includes('::')) return false;
  const a = cppConversionClass(left);
  const b = cppConversionClass(right);
  const path = conversionClassPaths.get(a.name);
  const other = conversionClassPaths.get(b.name);
  if (!path || !other) {
    const [unseen, known] = path ? [right, left] : [left, right];
    const spelled = sameSpelledClass(unseen, known, !!path || !!other);
    // An empty path is the name of several classes, such as A and n::A.
    return spelled && (path === '' || other === '') ? undefined : spelled;
  }
  if (path !== other) return false;
  return provenSame([
    !a.terminal || !b.terminal || sameArguments(a.terminal, b.terminal, templateOfClass(a.name)),
    sameInstance(a.name, a.enclosing, b.enclosing),
  ]);
}

/** Box<Item> keeps its arguments beside the name Box. Undefined if an alias or a class
 * outside the index leaves open whether two lists are equal. */
export function sameCppTemplateInstance(
  left: ParameterTypeClass,
  right: ParameterTypeClass,
): boolean | undefined {
  const a = left.templateArguments;
  const b = right.templateArguments;
  if (!a || !b || left.base.includes('>::') || right.base.includes('>::')) return false;
  return provenSame([
    left.base === right.base || sameConversionClass(left.base, right.base),
    sameArgumentLists(a, b, templateOfClass(left.base)),
  ]);
}

/** Whether an instance with these arguments uses this declaration of its template.
 * Undefined if another declaration can be a better match, or if an argument is unknown. */
function usesDeclaration(args: readonly string[], def: SymbolDefinition): boolean | undefined {
  if (!def.templateArguments) return;
  if (!def.typeParameters?.length) return sameArgumentLists(def.templateArguments, args);
  const params = new Set(def.typeParameters.map(({ name }) => name));
  const patterns = specializationPatterns(def.templateArguments, params);
  const terms = specializationPatterns(args, 'source');
  const isOther = patterns?.some(
    (pattern, i) =>
      terms?.[i] && excludesCppArgument(pattern, terms[i], params, (name) => certainArgument(name)),
  );
  return isOther ? false : undefined;
}

/** Whether Box<int> derives from Box<char>, which only a specialization can say.
 * Undefined if the index does not know which specialization the argument uses. */
export function derivesFromCppInstance(
  argument: ParameterTypeClass,
  parameter: ParameterTypeClass,
): boolean | undefined {
  const declarations = selfDerivedClasses.get(argument.base);
  const isSameTemplate =
    !!parameter.templateArguments && sameCppConversionClass(argument.base, parameter.base);
  if (!declarations || !isSameTemplate) return false;
  const args = argument.templateArguments ?? [];
  const uses = (def: SymbolDefinition) => usesDeclaration(args, def);
  const selected = classSpecializations.get(argument.base)?.find((def) => uses(def) === true);
  let isPossible = false;
  const wanted = templateArgumentList(parameter.templateArguments) ?? '';
  for (const [def, bases] of declarations) {
    const isArgument = selected ? selected === def : uses(def);
    if (isArgument === false) continue;
    const isBase = bases.some(
      ({ isPublic, templateArguments: list }) =>
        isPublic && !!list && sameArguments(list, wanted) === true,
    );
    if (isArgument && isBase) return true;
    isPossible = true;
  }
  return isPossible ? undefined : false;
}

/** Whether a parameter such as Box<T, U> takes the argument with any template arguments.
 * Box<T> does not if the argument replaces a default, as in Box<int, Other>. */
export function takesEveryCppInstance(
  param: ParameterTypeClass,
  argument: ParameterTypeClass,
): boolean {
  const names = param.templateArguments ?? [];
  const written = argument.templateArguments ?? [];
  const isDeduced = (name: string) =>
    isCppTemplateParameterName(name) &&
    !conversionAliases.has(name) &&
    !conversionClassIds.has(name);
  return (
    sameConversionClass(argument.base, param.base) === true &&
    new Set(names).size === names.length &&
    (written.length <= names.length || !!names.at(-1)?.endsWith('...')) &&
    names.every((name) => isDeduced(name.replace(/\.{3}$/, '')))
  );
}

/** Whether two parameters certainly have one type, even if only one names its namespace. */
export function sameCppParameterType(left: ParameterTypeClass, right: ParameterTypeClass): boolean {
  if (left.templateArguments || right.templateArguments)
    return sameCppTemplateInstance(left, right) === true;
  const name = left.typeIdentity ?? left.base;
  return sameConversionClass(name, right.typeIdentity ?? right.base) === true;
}

/** Unknown arguments can still be equal, so only a certain difference counts here.
 * isOpenCppConversion tells whether the answer is proven. */
export function sameCppConversionClass(left: string, right: string): boolean {
  return sameConversionClass(left, right) !== false;
}

/** Whether a conversion to the same class or to a base assumes equal arguments that
 * are unknown. It is viable, but it must not win over another overload. */
export function isOpenCppConversion(from: string, to: string): boolean {
  const same = sameConversionClass(from, to);
  if (same !== false) return same === undefined;
  const derived = cppConversionClass(from);
  const base = cppConversionClass(to);
  const source = conversionClassIds.get(derived.name);
  const target = conversionClassIds.get(base.name);
  if (!source || !target) return false;
  return inheritsInstance(source, target, derived.enclosing, base) === undefined;
}

export function cppMayDeriveFrom(derived: string, base: string): boolean {
  derived = cppConversionClass(derived).name;
  base = cppConversionClass(base).name;
  const child = conversionClassIds.get(derived);
  const parent = conversionClassIds.get(base);
  if (child && parent) return isAncestor(parent, child);
  const names = cppConversionBaseNames(derived);
  if (!names) return false;
  return (
    names.has(base) ||
    (!base.includes('::') && [...names].some((name) => name.endsWith('::' + base)))
  );
}

/** Friendship grants access to a particular class. It does not change
 * which class is making the call or which objects it may use. */
export interface CppAccessContext {
  readonly caller?: string;
  readonly cacheKey: string;
  canAccessPrivate(declaring: string): boolean;
  canNameProtectedType(declaring: string): boolean;
}

// [class.protected] A grant from D extends to protected members of D's
// bases, but only on a D object or one of its subclasses. Walk the existing
// ancestry of this object, never all friends or all classes in the project.
function hasProtectedAccess(
  declaring: string,
  through: string,
  access: CppAccessContext,
  needsObject: boolean,
): boolean {
  const { caller } = access;
  if (
    caller &&
    isAncestor(declaring, caller) &&
    (!needsObject || caller === through || isAncestor(caller, through))
  )
    return true;
  if (!isAncestor(declaring, through)) return false;
  if (access.canAccessPrivate(through)) return true;
  for (const base of ancestorsByDefId.get(through) ?? []) {
    if (isAncestor(declaring, base) && access.canAccessPrivate(base)) return true;
  }
  return false;
}

function canTraverseBase(
  child: string,
  base: ConversionParent,
  access: CppAccessContext | undefined,
  through: string,
  needsObject: boolean,
): boolean {
  if (base.isPublic || access?.canAccessPrivate(child)) return true;
  return !!base.isProtected && !!access && hasProtectedAccess(child, through, access, needsObject);
}

// A non-virtual edge identifies a distinct base in its immediate object.
// Virtual paths coalesce only when they reach the same specialization.
function baseSubobject(
  path: string,
  index: number,
  virtualBase: string | undefined,
  args?: ArgumentList,
): string {
  if (!virtualBase) return `${path}\0${index}`;
  return args ? JSON.stringify([virtualBase, args]) : virtualBase;
}

interface BasePath {
  readonly id: string;
  readonly args?: ArgumentList;
  readonly primary?: SymbolDefinition;
  readonly subobject: string;
  readonly accessible: boolean;
}

interface TemplatePath {
  readonly wanted?: ArgumentList;
  readonly injected?: string;
  readonly initial?: Pick<BasePath, 'args' | 'primary'>;
  readonly enclosing?: readonly (ArgumentList | undefined)[];
  readonly scopes: ScopeResolutionIndexes;
  readonly argumentsOf: ReturnType<typeof templateArgumentKeys>;
}

function differentSpecialization(
  previous: ArgumentList | undefined,
  current: ArgumentList | undefined,
) {
  return previous ? !sameTemplateArguments(previous, current) : current !== undefined;
}

/** A private path can introduce a second non-virtual copy of the base,
 * even if only one of the paths is accessible to the caller. */
function inspectBasePaths(
  derived: string,
  target: string,
  access: CppAccessContext | undefined,
  object: string | undefined,
  template?: TemplatePath,
): (BaseAccess & Pick<BasePath, 'args' | 'primary'>) | undefined {
  const pending: BasePath[] = [
    {
      id: derived,
      subobject: derived,
      accessible: true,
      args: template?.initial?.args,
      primary: template?.initial?.primary,
    },
  ];
  const subobjects = new Set<string>();
  let accessible = false;
  let matched: BasePath | undefined;
  let injected: TemplatePath['enclosing'];
  let visits = 0;
  for (let current = pending.pop(); current; current = pending.pop()) {
    if (++visits > MAX_INHERITANCE_VISITS) return;
    if (current.id !== target) {
      if (!enqueueParents(current)) return;
    } else if (!recordTarget(current)) return;
  }
  if (!subobjects.size) return;
  const unique = subobjects.size === 1;
  return unique && matched?.args
    ? { accessible, unique, args: matched.args, primary: matched.primary }
    : { accessible, unique };

  function recordTarget(current: BasePath) {
    // An injected name can find the partial specialization directly. Only
    // the matched inheritance path knows the primary that supplies defaults.
    if (template?.wanted) {
      const wanted =
        template.injected && current.primary
          ? template.argumentsOf(current.primary, template.injected)
          : template.wanted;
      if (!wanted || !sameTemplateArguments(wanted, current.args)) return true;
    }
    // Without a qualifier the lookup sets must name the same specialization,
    // even for static members that require no unique object conversion.
    if (template && subobjects.size && differentSpecialization(matched?.args, current.args))
      return false;
    subobjects.add(current.subobject);
    accessible ||= current.accessible;
    matched = current;
    return true;
  }

  function acceptsOwner(path: TemplatePath, current: BasePath, parent: ConversionParent) {
    const expected = path.enclosing ?? injected;
    if (expected) return matchesEnclosing(expected, path, current, parent);
    // An injected template name is ambiguous if the two bases name
    // different templates, even when just one has the requested arguments.
    if (parent.enclosingArguments) {
      const origin = path.scopes.defs.get(current.id);
      if (!origin) return false;
      injected = parent.enclosingArguments.map((args) =>
        path.argumentsOf(undefined, args, origin, current.args),
      );
    }
    return true;
  }

  function enqueueParents(current: BasePath): boolean {
    const parents = conversionParents.get(current.id);
    if (!parents) return true;
    for (let i = 0; i < parents.length; i++) {
      const parent = parents[i];
      // An unresolved sibling could introduce another target subobject.
      if (!parent.id) return false;
      if (parent.id === target && template && !acceptsOwner(template, current, parent)) {
        if (!template.enclosing) return false;
        continue;
      }
      const args = template && inheritedTemplateArguments(template, current, parent);
      pending.push({
        id: parent.id,
        args,
        primary: parent.primary,
        subobject: baseSubobject(
          current.subobject,
          i,
          parent.isVirtual ? parent.id : undefined,
          args,
        ),
        accessible:
          current.accessible &&
          canTraverseBase(current.id, parent, access, object ?? derived, object !== undefined),
      });
    }
    return true;
  }
}

function baseAccess(
  source: string,
  target: string,
  context?: CppAccessContext,
  object?: string,
): BaseAccess {
  if (source === target) return SAME_CLASS;
  const key = `${source}\0${target}\0${context?.cacheKey ?? ''}\0${object ?? ''}`;
  let access = accessibleBaseCache.get(key);
  if (access === undefined) {
    access = inspectBasePaths(source, target, context, object) ?? UNKNOWN_BASE;
    accessibleBaseCache.set(key, access);
  }
  return access;
}

export function cppHasPublicBase(source: string, target: string): boolean {
  const path = baseAccess(source, target);
  return path.accessible && path.unique;
}

function normalizeTemplateSpacing(text: string): string {
  return text.replaceAll(/\s+/g, ' ').replaceAll(/ ?([<>,:]) ?/g, '$1');
}

// Keep the written argument list, including <>. A base graph ID alone
// cannot distinguish Base<int> from Base<float>.
function templateArgumentsOf(type: string): string | undefined {
  const first = type.indexOf('<');
  if (first < 0) return;
  // The terminal name owns the arguments, even when its enclosing class
  // is a template too. Skip scanning ordinary and namespace-qualified types.
  const tail = type.includes('::', first) ? splitQualifiedSegments(type).at(-1) : type;
  if (!tail) return;
  const open = tail === type ? first : tail.indexOf('<');
  if (open < 0) return;
  const args = tail.slice(open);
  if (!/\s|\//.test(args)) return args;
  // Raw strings can contain unescaped quotes. Only trim the outer list
  // when the shared scanner cannot identify all literal boundaries.
  if (args.includes('R"') && args.endsWith('>')) return '<' + args.slice(1, -1).trim() + '>';
  const text = withoutTypeComments(args);
  if (!/['"]/.test(text)) return normalizeTemplateSpacing(text);
  // Gaps in the syntax offsets are opaque. In particular, preserve spaces
  // around punctuation inside literals such as sizeof("a :: b").
  let result = '';
  let start = 0;
  let end = 0;
  for (const i of syntaxOffsets(text)) {
    if (i > end) {
      result += normalizeTemplateSpacing(text.slice(start, end)) + text.slice(end, i);
      start = i;
    }
    end = i + 1;
  }
  return result + normalizeTemplateSpacing(text.slice(start, end)) + text.slice(end);
}

function matchesEnclosing(
  enclosing: NonNullable<TemplatePath['enclosing']>,
  path: TemplatePath,
  child: BasePath,
  edge: ConversionParent,
): boolean {
  const actual = edge.enclosingArguments;
  const { argumentsOf } = path;
  if (actual?.length !== enclosing.length) return false;
  const origin = path.scopes.defs.get(child.id);
  return (
    !!origin &&
    enclosing.every(
      (wanted, i) =>
        wanted &&
        sameTemplateArguments(wanted, argumentsOf(undefined, actual[i], origin, child.args)),
    )
  );
}

/** Rebind at every hop. In Middle<A, B> : Derived<B>, the first parameter
 * of Derived comes from the second argument of Middle. */
function inheritedTemplateArguments(
  template: TemplatePath,
  child: BasePath,
  edge: ConversionParent,
) {
  if (!edge.templateArguments || !edge.id) return;
  const { defs } = template.scopes;
  const base = edge.primary ?? defs.get(edge.id);
  const origin = defs.get(child.id);
  if (base && origin) return template.argumentsOf(base, edge.templateArguments, origin, child.args);
}

// Parent::take(t) names a type, so it has no object binding. The alias
// pass has already resolved the qualifier to this class at the call site.
function templateReceiverSource(
  receiver: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
) {
  const object = site.explicitReceiver;
  if (!object) return;
  const isTemplateId = object.typeId === undefined && object.name.includes('<');
  if (site.callForm === 'free' && (isTemplateId || object.typeId === receiver.nodeId)) {
    const raw = site.rawQualifiedName;
    const end = raw?.lastIndexOf('::') ?? -1;
    return { raw: raw && end >= 0 ? raw.slice(0, end).trim() : object.name };
  }
  const binding = findReceiverTypeBinding(site.inScope, object.name, scopes, {
    position: site.atRange,
  });
  if (binding) return { raw: binding.rawName, binding };
}

function receiverTemplateArguments(
  receiver: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  resolve: ResolveArgument,
  argumentsOf: TemplatePath['argumentsOf'],
  shapes: ArgumentShapes | undefined,
  result?: TypeRef,
) {
  if (!receiver.typeParameters?.length) return;
  const source = result
    ? { raw: result.rawName, binding: result }
    : templateReceiverSource(receiver, site, scopes);
  if (!source) return;
  const { raw, binding } = source;
  const open = raw.indexOf('<');
  const alias = resolve(open < 0 ? raw : raw.slice(0, open).trimEnd(), binding, 'receiver');
  if (typeof alias !== 'object' && !receiver.templateArguments)
    return { args: argumentsOf(receiver, templateArgumentsOf(raw), binding) };

  // Transform<int> can name Carrier<int*>. Expand it using the same
  // argument identities as the base qualifier. Lookup already checked
  // any indirection after the template-id in a typedef.
  const origin = open < 0 && typeof alias === 'object' ? alias : binding;
  const type = origin && 'nodeId' in origin ? origin.declaredType : raw;
  if (!type) return;
  const written = type.slice(0, type.lastIndexOf('>') + 1);
  const applied = argumentsOf(undefined, '<' + written + '>', origin)?.[0];
  const shape = applied && shapes?.get(applied.id);
  if (!shape) return;
  if (shape.name === receiver.nodeId) return { args: shape.args };
  // The receiver names the selected partial specialization. Its written
  // arguments still belong to the primary, just as on an inheritance edge.
  if (receiver.templateArguments) return { args: shape.args, primary: scopes.defs.get(shape.name) };
}

export interface QualifiedBaseTemplate extends EnclosingTemplates {
  readonly target: SymbolDefinition;
  /** The concrete factory result can differ from the declared template return. */
  readonly receiverType?: TypeRef;
  /** Absent for ordinary lookup through more than one base path. */
  readonly qualifier?: string;
  /** A using-declaration binds arguments in the introducing class. */
  readonly declaring?: SymbolDefinition;
  readonly candidates?: readonly SymbolDefinition[];
  /** The match only matters if a specialization can replace the target. */
  readonly needsSpecialization?: true;
  readonly applied?: BoundTemplate;
}

export function cppTemplateFacts(owner: SymbolDefinition): CppTemplateFacts | undefined {
  const at = owner.declarationRange;
  return at ? cppTypeNameAt(owner.filePath, at) : undefined;
}

// Bind a using-declaration in its own specialization. A receiver can
// inherit Adapter<int>, which in turn introduces Source<T>::read.
function introducedArguments(
  receiver: SymbolDefinition,
  declaring: SymbolDefinition,
  target: SymbolDefinition,
  written: string | undefined,
  path: TemplatePath,
) {
  let initial = path.initial;
  if (declaring.nodeId !== receiver.nodeId && declaring.typeParameters?.length) {
    const parent = inspectBasePaths(receiver.nodeId, declaring.nodeId, undefined, undefined, path);
    if (!parent?.unique) return;
    initial = parent;
  }
  if (written) return path.argumentsOf(target, written, declaring, initial?.args);
  // using Via::read can introduce a method inherited from Base<int>.
  const parent = inspectBasePaths(declaring.nodeId, target.nodeId, undefined, undefined, {
    ...path,
    initial,
  });
  return parent?.unique ? parent.args : undefined;
}

function conversionTypeName(id: string, scopes: ScopeResolutionIndexes) {
  const def = scopes.defs.get(id);
  if (!def) return id;
  const name = definitionQualifiedName(def).replaceAll('.', '::');
  return conversionClassIds.get(name) === id ? name : undefined;
}

// A compound ID belongs to one lookup path. Rank Box<Cat> by its complete
// spelling and leave it unresolved if any component has an ambiguous name.
function boundTypeName(id: string, scopes: ScopeResolutionIndexes, shapes: ArgumentShapes) {
  if (!shapes.has(id)) return conversionTypeName(id, scopes);
  let ambiguous = false;
  const terms = argumentTerms([{ id, cv: 'none' }], shapes, (key) => {
    const name = conversionTypeName(key, scopes);
    if (!name) ambiguous = true;
    return name ?? key;
  });
  const term = terms?.[0];
  return !ambiguous && (term?.kind === 'app' || term?.kind === 'named')
    ? canonicalCppTypeTerm(term)
    : undefined;
}

// A fixed T can itself be a reference. Qualifying a reference has no
// effect, and only two rvalue references collapse to an rvalue reference.
function boundIndirection(param: ParameterTypeClass, ref: ParameterTypeClass['referenceKind']) {
  if (!ref) return param.indirection;
  if (param.pointerDepth) return;
  return param.indirection === 'lvalue-ref' ? 'lvalue-ref' : ref;
}

function boundParameter(
  param: ParameterTypeClass,
  bound: NonNullable<ArgumentList[number]>,
  scopes: ScopeResolutionIndexes,
  shapes: ArgumentShapes,
): ParameterTypeClass | undefined {
  if (param.cv === 'unknown' || param.pointeeKind) return;
  const indirection = boundIndirection(param, bound.reference);
  if (!indirection || indirection === 'unknown') return;
  const cv = bound.reference ? bound.cv : combineCppCv(param.cv, bound.cv);
  const shape = shapes.get(bound.id);
  if (shape?.name !== '*') {
    const base = boundTypeName(bound.id, scopes, shapes);
    if (!base) return;
    // Only pointers carry a separate referenceKind. A reference to a
    // non-pointer is described by the collapsed indirection alone.
    const result = { ...param, base, cv, indirection };
    if (bound.reference) delete result.referenceKind;
    // T&& only forwards while T is deduced.
    delete result.forwardingReference;
    delete result.singleArgumentDeduction;
    return result;
  }
  const pointee = shape.args[0];
  const base = pointee && boundTypeName(pointee.id, scopes, shapes);
  if (!base) return;
  if (param.pointerDepth) {
    if (param.pointerDepth > 1 || param.referenceKind) return;
    // f(const T*) with T = int* takes an int* const*.
    return {
      base,
      cv: pointee.cv,
      cvLevels: [pointee.cv, cv],
      pointerCv: param.pointerCv,
      pointerDepth: 2,
      indirection: 'pointer',
    };
  }
  // In f(const T&) with T = int*, const applies to the pointer.
  return {
    base,
    cv: pointee.cv,
    pointerCv: cv,
    pointerDepth: 1,
    indirection: 'pointer',
    referenceKind:
      indirection === 'lvalue-ref' || indirection === 'rvalue-ref' ? indirection : undefined,
  };
}

interface BaseArgumentContext {
  readonly argumentsOf: TemplatePath['argumentsOf'];
  readonly scopes: ScopeResolutionIndexes;
  readonly shapes: ArgumentShapes;
  readonly conversionRankFn: typeof CPP_NARROWING_HOOKS.conversionRankFn;
}

interface BaseMethodContext extends BaseArgumentContext {
  readonly receiver: SymbolDefinition;
  readonly target: SymbolDefinition;
  readonly primary?: SymbolDefinition;
  readonly actual?: ArgumentList;
}

interface BoundMethods extends BaseMethodContext {
  /** Slots of the selected declaration, e.g. U = int for Base<U*> on Base<int*>. */
  readonly bindings: ArgumentList;
}

export interface CppBaseMatch extends BaseAccess {
  readonly selected?: SymbolDefinition;
  readonly methods?: BaseMethodContext;
}

// B<int>::f(T) can accept a double. That conversion says nothing about
// f(Box<T>) called with Box<double>.
function rejectsFixedParameter(
  param: ParameterTypeClass,
  bound: NonNullable<ArgumentList[number]>,
  site: ReferenceSite,
  index: number,
  { scopes, shapes, conversionRankFn }: BaseArgumentContext,
) {
  const arg = site.argumentTypeClasses?.[index];
  const fixed = boundParameter(param, bound, scopes, shapes);
  if (!arg || !fixed) return false;
  const rank = conversionRankFn(site.argumentTypes?.[index] ?? arg.base, fixed.base, arg, fixed);
  // A fixed parameter permits one implicit user-defined conversion (rank 4).
  const isConvertible = rank < 5;
  return !isConvertible && conversionRankFn.rejects(arg, fixed);
}

export function classParameterSlots(target: SymbolDefinition): readonly CppParameterSlot[] {
  return cppTemplateFacts(target)?.parameterSlots ?? target.typeParameters ?? [];
}

// A method can use only part of the class's argument list. Compare each
// deduction in the same lookup scope and interning table as the base path.
// Overload resolution has already selected the method. Only an argument of a
// known type can rule it out, not the unknown type of v[0] or {1, 2}.
function rejectsBaseArguments(
  method: SymbolDefinition,
  site: ReferenceSite,
  context: BoundMethods,
  supplied?: readonly string[],
) {
  const { target, argumentsOf, scopes, bindings, conversionRankFn } = context;
  const parameters = classParameterSlots(target);
  const arity = site.arity ?? site.argumentTypes?.length ?? 0;
  // In Base<T, V>::f(Pair<T, V>, U), the method lists only U.
  const signature = {
    ...method,
    typeParameters: [
      ...parameters.flatMap(({ name }) => (name ? [{ name }] : [])),
      ...(method.typeParameters ?? []),
    ],
  };
  const fixedArguments = cppSlotArguments(cppTemplateFacts(method), supplied ?? []);
  const sameType: CppSameType = (a, b) => sameDeducedType(argumentsOf, site, scopes, a, b);
  // Class arguments and explicitly supplied method arguments are fixed.
  // A direct occurrence of U can convert. The U inside Box<U> cannot, unless
  // Box itself has a conversion.
  const rejectsFixed = (name: string | undefined, fixed: ArgumentList[number]) => {
    if (!name || !fixed) return false;
    const uses = cppTemplateArgumentUses(name, signature, site, arity, sameType);
    for (const { index, param, type } of uses) {
      const given = type ? argumentsOf(undefined, '<' + type + '>') : undefined;
      if (given && sameTemplateArguments([fixed], given)) continue;
      const arg = site.argumentTypeClasses?.[index];
      const isRejected =
        param.base === name
          ? rejectsFixedParameter(param, fixed, site, index, context)
          : !!given?.[0] && !(arg && conversionRankFn.mayConvert(arg, param));
      if (isRejected) return true;
    }
    return false;
  };
  if (parameters.some(({ name }, i) => rejectsFixed(name, bindings[i]))) return true;
  const own = method.typeParameters ?? [];
  const isRejected = own.some(({ name }, i) => {
    const explicit = fixedArguments[i];
    return !!explicit && rejectsFixed(name, argumentsOf(undefined, '<' + explicit + '>')?.[0]);
  });
  const deducedFrom = signature.typeParameters.length - own.length + fixedArguments.length;
  return isRejected || conflictingTemplateArguments(signature, site, sameType, deducedFrom);
}

function canMatchBaseTemplate(
  { qualifier, applied, declaring, target }: QualifiedBaseTemplate,
  written: string | undefined,
) {
  if (qualifier === undefined) return true;
  if (!written && !applied && !declaring) return false;
  return !!(classParameterSlots(target).length || target.templateArguments);
}

/** The ordinary access cache suffices for a single, fixed direct base. */
function isOnlyFixedBase(
  receiver: SymbolDefinition,
  { target, candidates, enclosingArguments }: QualifiedBaseTemplate,
  written: string | undefined,
) {
  const [parent, ...others] = conversionParents.get(receiver.nodeId) ?? [];
  if (!written || !parent || others.length || enclosingArguments || candidates) return false;
  const isSame = parent.id === target.nodeId && parent.templateArguments === written;
  return isSame && CPP_FUNDAMENTAL_POINTEE.test(written.slice(1, -1));
}

/** A base that no qualifier names, as in a member call on a derived object. */
function matchesPlainBase(
  receiver: SymbolDefinition,
  { target, candidates }: QualifiedBaseTemplate,
  context: BaseArgumentContext & Pick<TemplatePath, 'initial'>,
  access: CppAccessContext,
): CppBaseMatch | undefined {
  const path = inspectBasePaths(receiver.nodeId, target.nodeId, access, undefined, context);
  if (!path) return;
  const wanted = path.args?.includes(undefined) ? undefined : path.args;
  return {
    ...path,
    selected:
      wanted && candidates
        ? specializedBase(target, candidates, { wanted, ...context }, cppTemplateFacts)
        : undefined,
    methods: { ...context, receiver, target, actual: path.args, primary: path.primary },
  };
}

/** Keep the access result for the matched specialization. The primary
 * class alone cannot distinguish Base<int> from Base<float>. */
export function cppMatchesClassTemplate(
  receiver: SymbolDefinition,
  base: QualifiedBaseTemplate,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  resolve: ResolveArgument,
  access: CppAccessContext,
  conversionRankFn: typeof CPP_NARROWING_HOOKS.conversionRankFn,
): CppBaseMatch | undefined {
  const { target, qualifier, declaring, candidates, applied, enclosingArguments } = base;
  const written = applied || !qualifier ? undefined : templateArgumentsOf(qualifier);
  if (!canMatchBaseTemplate(base, written)) return;
  if (isOnlyFixedBase(receiver, base, written))
    return baseAccess(receiver.nodeId, target.nodeId, access);
  // A written qualifier can already name the partial specialization.
  // Keep the shape of its arguments even without a candidate search.
  const shapes: ArgumentShapes = applied?.shapes ?? new Map();
  const argumentsOf =
    applied?.argumentsOf ?? templateArgumentKeys(scopes, resolve, cppTemplateFacts, shapes);
  const initial = receiverTemplateArguments(
    receiver,
    site,
    scopes,
    resolve,
    argumentsOf,
    shapes,
    base.receiverType,
  );
  const context = { initial, scopes, argumentsOf, shapes, conversionRankFn };
  if (qualifier === undefined) return matchesPlainBase(receiver, base, context, access);
  const wanted = declaring
    ? introducedArguments(receiver, declaring, target, written, context)
    : (applied?.wanted ?? argumentsOf(target, written));
  if (!wanted || wanted.includes(undefined)) return;
  const template = {
    initial,
    scopes,
    argumentsOf,
    wanted,
    injected: target.templateArguments && !declaring ? written : undefined,
    enclosing: enclosingArguments?.map((args) =>
      argumentsOf(undefined, args, declaring, initial?.args),
    ),
  };
  const selected = candidates
    ? specializedBase(target, candidates, { wanted, argumentsOf, shapes }, cppTemplateFacts)
    : target;
  if (!selected) return;
  // A base introduced through an alias has an edge to the selected
  // declaration. Direct template-ids can still have an edge to the primary.
  const id =
    receiver.nodeId === selected.nodeId ||
    scopes.methodDispatch.mroFor(receiver.nodeId).includes(selected.nodeId)
      ? selected.nodeId
      : target.nodeId;
  const path = inspectBasePaths(receiver.nodeId, id, access, undefined, template);
  // Qualified lookup starts at the selected class. Retain the arguments
  // of this particular path for ranking its overloads.
  const methods = {
    ...context,
    receiver,
    target: selected,
    actual: path?.args ?? wanted,
    primary: path?.primary ?? target,
  };
  return path && { ...path, selected, methods };
}

type CppMemberSelection = ReceiverMemberResolution & {
  /** The class at which lookup stopped, including a using-declaration. */
  readonly foundIn?: string;
  readonly usingAccess?: 'private' | 'protected' | 'public';
};

/** Static calls need access to the name, but no object conversion. An
 * external alias can name a base even when its injected name is private. */
export function cppCanAccessQualifiedMember(
  receiver: string,
  qualifier: string,
  nameOwner: string | undefined,
  member: Extract<CppMemberSelection, { kind: 'resolved' }>,
  context: CppAccessContext,
  specialization?: BaseAccess,
): boolean {
  const method = cppMethodObject(member.definition);
  const instance = method !== undefined && !method.isStatic;
  const declaring = member.foundIn ?? qualifier;
  if (nameOwner && nameOwner !== qualifier && !baseAccess(receiver, nameOwner, context).accessible)
    return false;
  if (instance || nameOwner === qualifier) {
    const object = specialization ?? baseAccess(receiver, qualifier, context);
    if (!object.accessible || (instance && !object.unique)) return false;
  }
  // [class.protected] restricts a non-static member of the designating
  // class. It does not restrict the object conversion in b.Base::f().
  const path = baseAccess(qualifier, declaring, context, instance ? receiver : undefined);
  if (!path.accessible || (instance && !path.unique)) return false;

  const restricted = method?.isProtected ? 'protected' : 'private';
  const visibility = member.usingAccess ?? (method?.restrictedAccess ? restricted : 'public');
  if (visibility === 'public' || context.canAccessPrivate(declaring)) return true;
  // [class.access.base] A static member is designated by the qualifier.
  // A friend of D may name D::f, but d.B::f still designates B.
  return (
    visibility === 'protected' &&
    hasProtectedAccess(declaring, instance ? receiver : qualifier, context, instance)
  );
}

/** A nested type has no object conversion. Its declaration can be
 * introduced by a using-declaration with a different access level. */
export function cppCanNameInheritedAlias(
  through: string,
  foundIn: string,
  name: string,
  alias: SymbolDefinition,
  context: CppAccessContext,
): boolean {
  if (!baseAccess(through, foundIn, context).accessible) return false;
  // A using-declaration controls access even when it was inherited in turn.
  const access =
    foundIn === alias.ownerId
      ? cppAliasAccess(alias)
      : memberUsingsByDefId.get(foundIn)?.find((entry) => entry.memberName === name)?.visibility;
  if (!access) return true;
  return access === 'protected'
    ? context.canNameProtectedType(foundIn)
    : context.canAccessPrivate(foundIn);
}

export function cppBaseConversionRank(derived: string, base: string): number {
  const from = cppConversionClass(derived);
  const to = cppConversionClass(base);
  const source = conversionClassIds.get(from.name);
  const target = conversionClassIds.get(to.name);
  if (!source || !target || !cppHasPublicBase(source, target)) return Number.NaN;
  if (!to.enclosing) return 2;
  return inheritsInstance(source, target, from.enclosing, to) === false ? Infinity : 2;
}

/** Compare the arguments written on the way to the base. Inside a template,
 * struct D : B names the B of the same instance. An alias hides the arguments. */
function inheritsInstance(
  source: string,
  target: string,
  enclosing: readonly string[] | undefined,
  wanted: ReturnType<typeof cppConversionClass>,
): boolean | undefined {
  const pending: { id: string; enclosing: readonly string[] | null | undefined }[] = [
    { id: source, enclosing },
  ];
  function visitParent(parent: ConversionParent, current: (typeof pending)[number]['enclosing']) {
    if (!parent.id) return;
    const written = parent.bound?.enclosing ?? parent.enclosingArguments;
    const inside = parent.sharesOwner && (!written || parent.bound?.injected);
    const actual = inside ? current : (written ?? null);
    if (parent.id !== target) {
      pending.push({ id: parent.id, enclosing: actual });
      return true;
    }
    if (actual === null) return;
    const terminal = parent.bound?.terminal ?? parent.templateArguments;
    return provenSame([
      sameInstance(wanted.name, actual, wanted.enclosing),
      !wanted.terminal ||
        !terminal ||
        sameArguments(terminal, wanted.terminal, conversionTemplates.get(target)),
    ]);
  }

  const paths: (boolean | undefined)[] = [];
  let visits = 0;
  for (let current = pending.pop(); current; current = pending.pop()) {
    if (++visits > MAX_INHERITANCE_VISITS) return;
    for (const parent of conversionParents.get(current.id) ?? [])
      paths.push(visitParent(parent, current.enclosing));
  }
  return provenSame(paths);
}

const unaddressableMemberDefs = new Set<string>();

const MAX_INHERITANCE_VISITS = 4096;

type CachedInheritedLookup =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'candidates';
      readonly foundIn: string;
      readonly repeatedTemplate?: boolean;
      readonly definitions: readonly SymbolDefinition[];
    }
  | { readonly kind: 'ambiguous'; readonly candidateIds: readonly string[] };

export function clearCppMemberLookupState(): void {
  clearCppImplicitObjects();
  capturedByFile.clear();
  completedFacts = new WeakMap();
  cppBaseAliases.clear();
  classFriendPairs.clear();
  memberFriendClasses.clear();
  pendingClassFriends.length = 0;
  directParentsByDefId = new Map();
  virtualEdges = new Set();
  ancestorsByDefId = new Map();
  inheritedConstructorBases.clear();
  possibleBaseNames.clear();
  conversionAliases.clear();
  conversionClassIds.clear();
  conversionClassPaths.clear();
  primaryTemplateIds.clear();
  conversionTemplates.clear();
  identityTokens.clear();
  certainArguments.clear();
  pendingConversionTypes.length = 0;
  nestedConversionTypes = new WeakMap();
  conversionParents.clear();
  selfDerivedClasses.clear();
  classSpecializations.clear();
  namespaceAliases = new Set();
  accessibleBaseCache.clear();
  pendingMemberUsings.length = 0;
  memberUsingsByDefId = new Map();
  templateUsingNames.clear();
  inheritedLookupCache = new Map();
  unaddressableMemberDefs.clear();
}

function permitsFixedTarget(param: SyntaxNode, target: string | ReadonlySet<string>): boolean {
  switch (param.type) {
    case 'type_parameter_declaration':
    case 'optional_type_parameter_declaration':
    case 'parameter_declaration':
    case 'optional_parameter_declaration':
      break;
    default:
      // Packs and template-template parameters need different matching rules.
      return false;
  }
  if (!target) return true;
  const name = cppTemplateParameterName(param);
  return !name || (typeof target === 'string' ? name !== target : !target.has(name));
}

export function parameterKind(param: SyntaxNode): CppParameterKind {
  if (param.type.endsWith('type_parameter_declaration') || pointerTypeDefault(param)) return 'type';
  return valueParameterKind(param.childForFieldName('type')?.text);
}

/** A fixed target needs no substitution. Count both type and value parameters,
 * but never treat a template parameter as a namespace or class of the same name. */
function fixedAliasArity(alias: SyntaxNode, template: SyntaxNode) {
  const target = alias.childForFieldName('type')?.childForFieldName('type');
  if (
    !target ||
    !['type_identifier', 'qualified_identifier', 'template_type'].includes(target.type)
  )
    return;
  // Box<T> can select a different specialization for every T. Inspect
  // the entire type-id once, including nested arguments and array bounds.
  const names =
    target.type === 'type_identifier'
      ? target.text
      : new Set(
          target
            .descendantsOfType(['identifier', 'type_identifier', 'namespace_identifier'])
            .map((node) => node.text),
        );
  return templateParameterFacts(template, names);
}

// The grammar can recover "class U = T*&" as an unnamed non-type
// parameter with an error at "= T". Read its full type default, just as
// the declaration's typeParameters do, before checking explicit arity.
function pointerTypeDefault(param: SyntaxNode) {
  if (!param.hasError || param.type !== 'parameter_declaration') return;
  if (param.childForFieldName('declarator')?.type !== 'abstract_pointer_declarator') return;
  const kind = param.childForFieldName('type')?.type;
  if (kind !== 'class_specifier' && kind !== 'dependent_type') return;
  const slot = parseTypeParameterList('<' + param.text + '>')?.[0];
  if (slot?.defaultType) return slot;
}

// A bare * or & after a type default can be a sibling ERROR node.
// Keep it in the preceding slot, never as an extra argument.
function recoverTemplateParameters(list: SyntaxNode, all = false) {
  const suffixes = list.hasError ? new Map<number, string>() : undefined;
  const params = suffixes
    ? list.namedChildren.filter((param) => {
        if (param.type !== 'ERROR' || !/^(?:\*|&&?)$/.test(param.text)) return true;
        const previous = param.previousSibling;
        if (previous?.type !== 'optional_type_parameter_declaration') return true;
        suffixes.set(previous.startIndex, param.text);
        return false;
      })
    : list.namedChildren;
  const parameterSlots = cppParameterSlots(params, all);
  if (!suffixes || !parameterSlots) return { params, parameterSlots };
  let index = 0;
  for (const param of params) {
    if (param.type === 'comment') continue;
    const pointer = pointerTypeDefault(param);
    if (pointer) parameterSlots[index] = pointer;
    const suffix = suffixes.get(param.startIndex);
    if (suffix) {
      const slot = parameterSlots[index];
      if (!slot?.defaultType) return;
      parameterSlots[index] = { ...slot, defaultType: slot.defaultType + suffix };
    }
    index++;
  }
  return { params, parameterSlots };
}

/** Only ordinary, fixed arities can be checked without instantiation. */
function templateParameterFacts(template: SyntaxNode, target: string | ReadonlySet<string>) {
  const list = template.childForFieldName('parameters');
  if (!list || directChildOfType(template, 'requires_clause')) return;
  const recoveredParams = recoverTemplateParameters(list);
  if (!recoveredParams) return;
  const { params, parameterSlots } = recoveredParams;
  const parameterKinds: ReturnType<typeof parameterKind>[] = [];
  let required = 0;
  for (const param of params) {
    if (param.type === 'comment') continue;
    if (!permitsFixedTarget(param, target)) return;
    parameterKinds.push(parameterKind(param));
    if (!param.type.startsWith('optional_') && !pointerTypeDefault(param)) required++;
  }
  const total = parameterKinds.length;
  if (!total) return;
  return {
    parameterKinds,
    ...(parameterSlots && { parameterSlots }),
    templateArity: total,
    requiredTemplateArity: required < total ? required : undefined,
  };
}

function isForwardDeclaration(node: SyntaxNode): boolean {
  // An include guard can wrap the entire declaration list. Preserve its
  // lexical owner, including blocks inside nested conditional branches.
  let parent = node.parent;
  while (parent?.type.startsWith('preproc_')) parent = parent.parent;
  switch (parent?.type) {
    case 'translation_unit':
    case 'declaration_list':
    case 'compound_statement':
      return true;
    case 'field_declaration':
      // `struct Item;` declares a nested class. `struct Item* p;` can
      // refer to an existing outer type instead.
      return !parent.childForFieldName('declarator');
    default:
      return false;
  }
}

/** An unqualified elaborated friend can introduce a class in the nearest
 * namespace. A qualified friend instead names an existing declaration. */
function classFriendTarget(
  node: SyntaxNode,
  body: SyntaxNode,
): Pick<CapturedClassFriend, 'target' | 'relative' | 'member'> | undefined {
  const target = node.namedChild(0);
  if (target?.type === 'declaration') return memberFriendTarget(target);
  if (target?.type !== 'type_identifier' && target?.type !== 'qualified_identifier') return;
  const spelling = target.text.replaceAll(/\s/g, '');
  if (!/^(?:::)?[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*$/.test(spelling)) return;
  if (spelling.startsWith('::')) return { target: spelling.slice(2) };
  if (spelling.includes('::')) return { target: spelling, relative: true };
  // A nested class can befriend an earlier declaration in an enclosing
  // class. Its scope bindings become available after capture.
  const parts = [spelling];
  for (let parent = body.parent; parent; parent = parent.parent) {
    if (parent.type === 'field_declaration_list') return { target: spelling, relative: true };
    if (parent.type !== 'namespace_definition') continue;
    const name = parent.childForFieldName('name');
    // The owning namespace has an identity but no writable name.
    // Resolve it from the host after we have indexed its declarations.
    if (!name) return { target: spelling, relative: true };
    parts.unshift(name.text.replaceAll(/\s/g, ''));
  }
  return { target: parts.join('::') };
}

function memberFriendTarget(declaration: SyntaxNode) {
  const fn = declaration.childForFieldName('declarator');
  if (fn?.type !== 'function_declarator') return;
  const id = fn.childForFieldName('declarator');
  if (id?.type !== 'qualified_identifier') return;
  const path = id.text.replaceAll(/\s/g, '');
  const offset = path.lastIndexOf('::');
  if (offset <= 0) return;
  const member = friendSignature(
    path.slice(offset + 2),
    computeCppDeclarationArity(declaration),
    cppMethodQualifiers(fn),
  );
  if (member) return { target: path.slice(0, offset), member, relative: true as const };
}

function captureMemberDeclarations(
  body: SyntaxNode,
  childName: string,
  childQualifiedName: string,
  usings: CapturedMemberUsing[],
  friends: CapturedClassFriend[],
  possible: ReturnType<typeof conditionalFriends>,
): void {
  function addFriend(node: SyntaxNode) {
    const target = classFriendTarget(node, body);
    if (target) friends.push({ childName, childQualifiedName, ...target });
  }
  for (let i = 0; i < body.namedChildCount; i++) {
    const child = body.namedChild(i);
    if (child?.type === 'using_declaration') {
      const parsed = parseMemberUsing(child, childName, childQualifiedName);
      if (parsed) usings.push(parsed);
    } else if (child?.type === 'friend_declaration') {
      addFriend(child);
    } else if (child?.type === 'preproc_if' || child?.type === 'preproc_ifdef') {
      for (const friend of child.descendantsOfType('friend_declaration')) {
        if (possible(friend, body)) addFriend(friend);
      }
    }
  }
}

// Unlike a class, a function can have parameters after a pack. They keep
// their slots. Each placeholder function parameter invents one more.
function functionTemplateFacts(
  template: SyntaxNode,
  node: SyntaxNode,
  fn: SyntaxNode,
): CppTemplateFacts | undefined {
  const list = template.childForFieldName('parameters');
  const recovered = list && recoverTemplateParameters(list, true);
  // Positions are unknown if anything else in the list did not parse.
  if (!recovered?.parameterSlots || recovered.params.some((p) => p.type === 'ERROR')) return;
  const params = recovered.params.filter((p) => p.type !== 'comment');
  const invented = (fn.childForFieldName('parameters')?.namedChildren ?? []).filter(
    (p) => p.childForFieldName('type')?.type === 'placeholder_type_specifier',
  );
  const deducedReturn = cppDeducedReturn(node);
  const returnGuard = cppReturnGuard(node, fn);
  return {
    ...(deducedReturn && { deducedReturn }),
    ...(returnGuard && { returnGuard }),
    parameterKinds: [...params.map(parameterKind), ...invented.map(() => 'type' as const)],
    parameterSlots: [
      ...recovered.parameterSlots,
      ...invented.map((p) => ({
        name: CPP_INVENTED_SLOT,
        ...(isCppParameterPack(p) && { pack: true as const }),
      })),
    ],
  };
}

// The grammar may leave the star in "class T = int*" outside the slot.
// Prefer the complete spelling in that case, with positional recovery for
// names the shared list reader cannot represent.
function earlierClassSlots(list: SyntaxNode, count: number) {
  if (!list.hasError) return cppParameterSlots(list.namedChildren, true);
  const parsed = parseTypeParameterList(list.text);
  return parsed?.length === count ? parsed : recoverTemplateParameters(list)?.parameterSlots;
}

// Literals and built-ins are independent of the declaration's location.
// Rebind earlier parameters by position and preserve the whole declarator.
// Other names still belong to the scope of the forward declaration.
export function inheritedClassDefault(
  value: string,
  index: number,
  before: readonly CppParameterSlot[],
  after: readonly CppParameterSlot[],
  defaultPosition: SourcePosition,
): Pick<CppParameterSlot, 'defaultType' | 'defaultPosition'> | undefined {
  if (
    splitIntegerArgument(value) ||
    /^(?:true|false|nullptr|(?:u8|[LUu])?'(?:[^'\\\r\n]|\\.)+')$/u.test(value) ||
    CPP_FUNDAMENTAL_POINTEE.test(stripCppSpecifiers(value.replaceAll(/[&*]/g, ' ')))
  )
    return { defaultType: value };
  const earlier = new Map(before.slice(0, index).map(({ name }, i) => [name, after[i].name]));
  const names = new Set(after.map(({ name }) => name));
  for (const [token, bindable] of cppTemplateTokens(value)) {
    // In q::T or 'T' the spelling of an earlier parameter does not refer to
    // it. The body can also reuse the name of an outer type for a parameter.
    if (earlier.has(token) ? !bindable || !earlier.get(token) : bindable && names.has(token))
      return;
  }
  return {
    defaultType: value.replaceAll(
      /[_\p{XID_Start}]\p{XID_Continue}*/gu,
      (word) => earlier.get(word) ?? word,
    ),
    defaultPosition,
  };
}

export function cppNodePosition({ startPosition }: SyntaxNode): SourcePosition {
  return { startLine: startPosition.row + 1, startCol: startPosition.column };
}

function inheritClassDefaults(forward: SyntaxNode, body: SyntaxNode, facts: CapturedTypeName) {
  if (forward.startIndex > body.startIndex || !facts.templateArity) return facts;
  const before = forward.parent?.childForFieldName('parameters');
  const after = body.parent?.childForFieldName('parameters');
  if (!after || !before?.text.includes('=')) return facts;
  const slots = facts.parameterSlots ?? cppParameterSlots(after.namedChildren, true);
  if (!slots) return facts;
  const earlier = earlierClassSlots(before, slots.length);
  if (earlier?.length !== slots.length) return facts;
  return withForwardDefaults(facts, slots, earlier, cppNodePosition(forward));
}

function withForwardDefaults(
  facts: CapturedTypeName,
  slots: readonly CompletedSlot[],
  earlier: readonly CppParameterSlot[],
  position: SourcePosition,
  defaultOwner?: SymbolDefinition,
) {
  const parameterSlots = slots.map((slot, i): CompletedSlot => {
    const value = earlier[i].defaultType;
    if (slot.defaultType || !value) return slot;
    const inherited = inheritedClassDefault(value, i, earlier, slots, position);
    if (!inherited) return { ...slot, unresolvedDefault: true };
    return { ...slot, ...inherited, ...(defaultOwner && { defaultOwner }) };
  });
  let required = slots.length;
  while (required && hasDefault(parameterSlots[required - 1])) required--;
  // A second forward can supply a trailing default. Keep earlier slots
  // even before they change the number of required arguments.
  return {
    ...facts,
    parameterSlots,
    requiredTemplateArity: required < slots.length ? required : undefined,
  };
}

function hasDefault({ defaultType, unresolvedDefault }: CapturedParameterSlot) {
  return !!defaultType || !!unresolvedDefault;
}

/** Only a header such as json_fwd.hpp can have the defaults of a class template.
 * The result is the facts of the class if that declaration adds one. */
export function addCppForwardDefaults(body: SymbolDefinition, forward: SymbolDefinition) {
  const at = body.declarationRange;
  const facts = at && capturedTypeNameAt(body.filePath, at);
  if (!facts?.templateArity || !forward.declarationRange) return;
  const slots = classParameterSlots(body);
  const earlier = classParameterSlots(forward);
  if (earlier.length !== slots.length) return;
  if (!slots.some((slot, i) => !hasDefault(slot) && earlier[i].defaultType)) return;
  const position = forward.declarationRange;
  const known = completedFacts.get(facts) ?? facts;
  const completed = withForwardDefaults(known, slots, earlier, position, forward);
  completedFacts.set(facts, completed);
  return completed;
}

// Include forward and out-of-namespace specializations, even if the
// parser emits no class definition for this scope.
function specializationFacts(node: SyntaxNode, template: SyntaxNode) {
  const name = node.childForFieldName('name')?.text;
  if (!name) return;
  // Any parameter makes this a definition for more than one instance.
  const fixed = template.childForFieldName('parameters')?.namedChildCount === 0;
  // With Short = Outer<int>, template<> struct Short::Inner is one too.
  if (!name.includes('<') && !(fixed && name.includes('::'))) return;
  return {
    name: qualifiedTypeName(name),
    specialization: true,
    parameterKinds: templateParameterFacts(template, '')?.parameterKinds,
    ...(fixed && !name.endsWith('>') && { specializedMember: name }),
    ...((mayContainCppCv(name) || /\s|\//.test(name)) && {
      specializationArguments: templateArgumentsOf(name),
    }),
  } as const;
}

export function captureCppMemberLookupFacts(root: SyntaxNode, filePath: string) {
  const classFriends: CapturedClassFriend[] = [];
  const definitions = new Map<string, { node: SyntaxNode; index: number }>();
  const forwards = new Map<SyntaxNode, string>();
  const possible = conditionalFriends(root);
  const baseEdges: CapturedBaseEdge[] = [];
  const memberUsings: CapturedMemberUsing[] = [];
  const typeNames: CapturedTypeName[] = [];
  const constants: CapturedConstant[] = [];
  const record = (
    node: SyntaxNode,
    name: string,
    facts?: Omit<CapturedTypeName, 'startLine' | 'startCol' | 'name'>,
  ) => {
    const { row, column } = node.startPosition;
    typeNames.push({ startLine: row + 1, startCol: column, name, ...facts });
  };

  function captureClass(node: SyntaxNode) {
    const childName = classNameOf(node);
    if (!childName) return;
    const qualified = classQualifiedNameOf(node);
    const bases = directChildOfType(node, 'base_class_clause');
    if (bases) captureBaseEdges(bases, childName, qualified, baseEdges);
    const body = directChildOfType(node, 'field_declaration_list');
    if (body)
      captureMemberDeclarations(body, childName, qualified, memberUsings, classFriends, possible);
    else if (isForwardDeclaration(node)) record(node, childName);
    if (node.parent?.type !== 'template_declaration') return;
    const specialization = specializationFacts(node, node.parent);
    if (specialization) return record(node, specialization.name, specialization);
    const facts = templateParameterFacts(node.parent, childName);
    const owner = classQualifiedNameOf(node, true);
    if (!body) {
      forwards.set(node, owner);
      return record(node, childName, { ...facts, templateForward: true });
    }
    definitions.set(owner, { node, index: facts ? typeNames.length : -1 });
    if (facts) return record(node, childName, facts);
    // Preserve deduced argument types even for a constrained template.
    const params = node.parent.childForFieldName('parameters');
    if (params?.text.includes('auto')) {
      const parameterKinds = params.namedChildren
        .filter((p) => p.type !== 'comment')
        .map(parameterKind);
      if (parameterKinds.includes('auto')) record(node, childName, { parameterKinds });
    }
  }

  // The constraint payload contributes to the graph ID. Keep arity and
  // argument kinds with the other lookup facts so they survive worker replay
  // without changing the identity of existing functions.
  function captureFunctionTemplate(node: SyntaxNode) {
    const template = node.parent;
    if (template?.type !== 'template_declaration') return;
    const fn = findFuncDeclarator(node);
    const owner = template.parent?.parent;
    if (owner && findCppOperatorCast(node))
      return record(node, classNameOf(owner), { conversionTemplate: true });
    if (!fn) return;
    const name = fn.childForFieldName('declarator');
    const facts = name && functionTemplateFacts(template, node, fn);
    if (facts) record(node, name.text, facts);
  }

  function captureTypeName(node: SyntaxNode) {
    const name = node.childForFieldName('name');
    if (!name && node.type === 'namespace_definition')
      return record(node, cppAnonymousNamespaceSegment(node));
    if (!name) return;
    if (name.type === 'nested_namespace_specifier') {
      const parts = name.descendantsOfType('namespace_identifier');
      record(node, parts.map((part) => part.text).join('.'));
    } else if (node.type === 'alias_declaration' && node.parent?.type === 'template_declaration') {
      const arity = fixedAliasArity(node, node.parent);
      if (arity) {
        record(node, name.text, arity);
      } else {
        // The target needs substitution. Record the kinds for nested
        // arguments without offering it to the fixed-target shortcut.
        const facts = templateParameterFacts(node.parent, '');
        if (!facts) return;
        const { parameterKinds, parameterSlots } = facts;
        record(node, name.text, {
          parameterKinds,
          ...(parameterSlots && { parameterSlots }),
        });
      }
    }
  }

  const stack: SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    switch (node.type) {
      case 'class_specifier':
      case 'struct_specifier':
      case 'union_specifier':
        captureClass(node);
        break;
      case 'namespace_definition':
      case 'alias_declaration':
        captureTypeName(node);
        break;
      case 'enum_specifier':
        captureCppConstants(node, constants);
        break;
      case 'field_declaration':
      case 'declaration':
        captureCppConstants(node, constants);
        captureFunctionTemplate(node);
        break;
      case 'function_definition':
        captureFunctionTemplate(node);
        break;
    }
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child !== null) stack.push(child);
    }
  }

  const completed = completedTemplateDeclarations(forwards, definitions, typeNames);
  const facts = [baseEdges, memberUsings, classFriends, typeNames, constants];
  if (facts.every((list) => !list.length)) {
    capturedByFile.delete(filePath);
  } else {
    capturedByFile.set(filePath, {
      baseEdges,
      memberUsings,
      ...(classFriends.length && { classFriends }),
      ...(typeNames.length && { typeNames }),
      ...(constants.length && { constants }),
    });
  }
  return completed;
}

// Keep one class scope as the owner of its methods. Publishing a second
// primary in this file would make the member index bind the empty scope.
function completedTemplateDeclarations(
  forwards: ReadonlyMap<SyntaxNode, string>,
  definitions: ReadonlyMap<string, { node: SyntaxNode; index: number }>,
  typeNames: CapturedTypeName[],
) {
  const duplicates = new Set<number>();
  for (const [node, name] of forwards) {
    const match = definitions.get(name);
    if (!match) continue;
    duplicates.add(node.id);
    if (match.index < 0 || node.startIndex > match.node.startIndex) continue;
    const facts = inheritClassDefaults(node, match.node, typeNames[match.index]);
    const { row, column } = node.startPosition;
    const first = facts.forwardDeclaration;
    const earlier =
      !first ||
      row + 1 < first.startLine ||
      (row + 1 === first.startLine && column < first.startCol);
    typeNames[match.index] = earlier
      ? { ...facts, forwardDeclaration: { startLine: row + 1, startCol: column } }
      : facts;
  }
  return duplicates;
}

export function collectCppMemberLookupSideChannel(filePath: string): CppMemberLookupSideChannel {
  return capturedByFile.get(filePath) ?? { baseEdges: [], memberUsings: [] };
}

function hasBaseNames(entry: Partial<CapturedBaseEdge> | undefined): boolean {
  return (
    typeof entry?.childName === 'string' &&
    typeof entry.baseName === 'string' &&
    (entry.childQualifiedName === undefined || typeof entry.childQualifiedName === 'string') &&
    (entry.enclosingArguments === undefined ||
      (Array.isArray(entry.enclosingArguments) &&
        entry.enclosingArguments.every((arg) => typeof arg === 'string'))) &&
    (entry.baseQualifiedName === undefined || typeof entry.baseQualifiedName === 'string')
  );
}

function validDefaultPosition({ defaultType, defaultPosition: at }: CapturedParameterSlot) {
  return (
    at === undefined ||
    (defaultType !== undefined &&
      Number.isSafeInteger(at?.startLine) &&
      at.startLine > 0 &&
      Number.isSafeInteger(at.startCol) &&
      at.startCol >= 0)
  );
}

function validParameterSlot(slot: CapturedParameterSlot): boolean {
  return (
    !!slot &&
    typeof slot === 'object' &&
    !Array.isArray(slot) &&
    (slot.name === undefined || typeof slot.name === 'string') &&
    (slot.defaultType === undefined || typeof slot.defaultType === 'string') &&
    validDefaultPosition(slot) &&
    (slot.pack === undefined || slot.pack === true) &&
    (slot.unresolvedDefault === undefined ||
      (slot.unresolvedDefault === true && slot.defaultType === undefined))
  );
}

function validAliasArity({
  templateArity: total,
  requiredTemplateArity: required,
  parameterKinds,
  parameterSlots,
}: CapturedTypeName): boolean {
  if (
    parameterSlots !== undefined &&
    (!Array.isArray(parameterSlots) ||
      parameterSlots.length !== parameterKinds?.length ||
      !parameterSlots.every(validParameterSlot))
  )
    return false;
  if (
    parameterKinds !== undefined &&
    (!Array.isArray(parameterKinds) ||
      (total !== undefined && total !== parameterKinds.length) ||
      !parameterKinds.every(isCppParameterKind))
  )
    return false;
  if (total === undefined) return required === undefined;
  if (!Number.isSafeInteger(total) || total <= 0) return false;
  return (
    required === undefined || (Number.isSafeInteger(required) && required >= 0 && required < total)
  );
}

export function applyCppMemberLookupSideChannel(
  filePath: string,
  data: CppMemberLookupSideChannel | undefined,
): void {
  const edges = data?.baseEdges;
  const usings = data?.memberUsings;
  const validEdges =
    Array.isArray(edges) &&
    edges.every(
      (edge) =>
        hasBaseNames(edge) &&
        (edge.templateArguments === undefined || typeof edge.templateArguments === 'string') &&
        typeof edge.isVirtual === 'boolean' &&
        (edge.isPublic === undefined || typeof edge.isPublic === 'boolean') &&
        (edge.isProtected === undefined || (edge.isProtected === true && !edge.isPublic)),
    );
  const validUsings =
    Array.isArray(usings) &&
    usings.every(
      (item) =>
        hasBaseNames(item) &&
        (item.position === undefined ||
          (Number.isSafeInteger(item.position?.startLine) &&
            item.position.startLine > 0 &&
            Number.isSafeInteger(item.position.startCol) &&
            item.position.startCol >= 0)) &&
        (item.templateArguments === undefined || typeof item.templateArguments === 'string') &&
        typeof item.memberName === 'string' &&
        (item.visibility === undefined ||
          item.visibility === 'private' ||
          item.visibility === 'protected'),
    );
  const friends = data?.classFriends ?? [];
  const validFriends =
    Array.isArray(friends) &&
    friends.every(
      (item) =>
        typeof item?.childName === 'string' &&
        typeof item.childQualifiedName === 'string' &&
        typeof item.target === 'string' &&
        (item.member === undefined ||
          (item.relative === true && typeof item.member === 'string' && !!item.member)) &&
        (item.relative === undefined || item.relative === true),
    );
  const names = data?.typeNames ?? [];
  const validNames =
    Array.isArray(names) &&
    names.every(
      (name) =>
        typeof name?.name === 'string' &&
        Number.isSafeInteger(name.startLine) &&
        name.startLine > 0 &&
        Number.isSafeInteger(name.startCol) &&
        name.startCol >= 0 &&
        (name.specialization === undefined || name.specialization === true) &&
        (name.templateForward === undefined || name.templateForward === true) &&
        (name.forwardDeclaration === undefined ||
          (Number.isSafeInteger(name.forwardDeclaration?.startLine) &&
            name.forwardDeclaration.startLine > 0 &&
            Number.isSafeInteger(name.forwardDeclaration.startCol) &&
            name.forwardDeclaration.startCol >= 0)) &&
        (name.conversionTemplate === undefined || name.conversionTemplate === true) &&
        (name.deducedReturn === undefined || typeof name.deducedReturn === 'string') &&
        (name.returnGuard === undefined || isConstraintExpr(name.returnGuard)) &&
        (name.specializationArguments === undefined ||
          (name.specialization && typeof name.specializationArguments === 'string')) &&
        (name.specializedMember === undefined ||
          (name.specialization && typeof name.specializedMember === 'string')) &&
        validAliasArity(name),
    );
  const constants = data?.constants ?? [];
  const validConstants = Array.isArray(constants) && constants.every(isCapturedConstant);
  if (
    !validEdges ||
    !validUsings ||
    !validNames ||
    !validFriends ||
    !validConstants ||
    edges.length + usings.length + friends.length + names.length + constants.length === 0
  ) {
    capturedByFile.delete(filePath);
    return;
  }
  capturedByFile.set(filePath, {
    baseEdges: edges.slice(),
    memberUsings: usings.slice(),
    ...(friends.length && { classFriends: friends.slice() }),
    ...(names.length && { typeNames: names.slice() }),
    ...(constants.length && { constants: constants.slice() }),
  });
}

/** Join detached bodies to their declaration when explicit parameter shapes coincide. */
function anchorQualifiedMember(
  def: SymbolDefinition,
  graph: KnowledgeGraph,
  lookup: GraphNodeLookup,
): void {
  if (def.type !== 'Method' || !def.qualifiedName?.includes('.')) return;
  const shape = parameterShapeIdTag(def.parameterTypes, def.parameterTypeClasses, true);
  const receiver = cppMethodObject(def);
  const qualifier = cppReceiverQualifier(receiver);
  if (!shape && !qualifier) return;
  const name = definitionQualifiedName(def);
  const key = (tag: string) => qualifiedKey(def.filePath, 'Method', name + tag);
  if (shape && lookup.get(key(shape)) !== AMBIGUOUS_POSITION) return;
  // An unqualified detached definition has no implicit-object record. Use that
  // convention only when the file's provider facts were actually collected.
  if (!cppImplicitObjectFacts(def.filePath)) return;
  const id = lookup.get(
    key(
      receiverShapeTag(
        shape,
        receiver?.cv.includes('const') === true,
        qualifier,
        def.parameterTypes,
      ),
    ),
  );
  const declaration = id ? graph.getNode(id)?.properties : undefined;
  if (declaration?.startLine !== undefined && typeof declaration.startColumn === 'number') {
    def.graphPosition = { startLine: declaration.startLine + 1, startCol: declaration.startColumn };
  }
}

// A detached body may have its own graph node or share an arity key with
// another overload. Use the in-class declaration only for an exact local match.
function detachedMethodKey(def: SymbolDefinition): string {
  const receiver = cppMethodObject(def);
  return JSON.stringify([
    definitionQualifiedName(def),
    def.parameterTypes,
    parameterShapeIdTag(def.parameterTypes, def.parameterTypeClasses, true),
    def.templateConstraints,
    receiver?.cv ?? 'none',
    receiver?.category,
  ]);
}

function methodDeclarationIndex(parsed: ParsedFile) {
  const declarations = new Map<string, SymbolDefinition | null>();
  for (const def of parsed.localDefs) {
    if (!def.ownerId || def.type !== 'Method' || !def.parameterTypes) continue;
    const key = detachedMethodKey(def);
    const prior = declarations.get(key);
    if (prior === undefined) declarations.set(key, def);
    else if (prior?.nodeId !== def.nodeId) declarations.set(key, null);
  }
  return declarations;
}

function anchorCppMethodDefinitions(
  parsed: ParsedFile,
  graph: KnowledgeGraph,
  lookup: GraphNodeLookup,
) {
  let declarations: ReturnType<typeof methodDeclarationIndex> | undefined;
  for (const def of parsed.localDefs) {
    anchorQualifiedMember(def, graph, lookup);
    if (
      def.type !== 'Method' ||
      def.ownerId ||
      def.graphPosition ||
      !def.parameterTypes ||
      !def.qualifiedName?.includes('.')
    )
      continue;
    declarations ??= methodDeclarationIndex(parsed);
    const at = declarations.get(detachedMethodKey(def))?.declarationRange;
    if (at) def.graphPosition = { startLine: at.startLine, startCol: at.startCol };
  }
}

export function buildCppMemberLookupMro(
  graph: KnowledgeGraph,
  parsedFiles: readonly ParsedFile[],
  nodeLookup: GraphNodeLookup,
  aliases: ReadonlySet<string>,
): Map<string, string[]> {
  namespaceAliases = aliases;
  const hierarchy = parsedFiles.map((parsed) => {
    anchorCppMethodDefinitions(parsed, graph, nodeLookup);
    anchorCppTemplateRedeclarations(parsed, nodeLookup);
    // An injected-class-name (Box.Box) is a binding for the same class.
    // Looking it up as a second graph node can overwrite ::Box with api::Box.
    // Keep the scope bindings intact and omit it from both hierarchy views.
    if (!parsed.localDefs.some((def) => def.ownerId === def.nodeId)) return parsed;
    return { ...parsed, localDefs: parsed.localDefs.filter((def) => def.ownerId !== def.nodeId) };
  });
  populateResolvedHierarchy(graph, hierarchy, nodeLookup);
  return buildMro(graph, hierarchy, nodeLookup, defaultLinearize);
}

function ambiguousDependentReceiver(
  owner: SymbolDefinition,
  foundIn: string,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): boolean {
  if (
    site.explicitReceiver?.name !== 'this' ||
    site.rawQualifiedName ||
    !owner.typeParameters?.length
  )
    return false;
  const base = scopes.defs.get(foundIn);
  if (!base) return false;
  const name = simpleName(base);
  return conversionClassIds.get(name) === '' && cppUnresolvedQualifiedBase(owner, name, foundIn);
}

type UniqueUsingBase = (
  receiver: SymbolDefinition,
  base: QualifiedBaseTemplate,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
) => ReturnType<typeof cppMatchesClassTemplate>;

function validInheritedMethod(method: SymbolDefinition, path: BaseAccess | undefined) {
  if (!path) return false;
  const object = cppMethodObject(method);
  return path.unique || !object || object.isStatic;
}

// The primary's signatures still contain the class template parameters.
function dependsOnAliasedBase(
  owner: string,
  method: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
) {
  const declaring = method.ownerId;
  if (!declaring || !method.parameterTypes?.length) return false;
  const target = scopes.defs.get(declaring);
  if (!target) return false;
  const dependent = classParameterSlots(target).some(
    ({ name }) =>
      name &&
      (method.parameterTypes?.includes(name) ||
        method.parameterTypeClasses?.some((type) =>
          type?.templateArguments?.some((arg) => mentionsBaseParameter(arg, name)),
        )),
  );
  if (!dependent) return false;
  if (declaring === owner) return true;

  const throughAlias = (child: string) => {
    // A written template-id fixes the same slots as a type alias for it.
    if (
      conversionParents.get(child)?.some((edge) => edge.id === declaring && edge.templateArguments)
    )
      return true;
    for (const { id } of cppBaseAliases.get(child)?.values() ?? []) {
      if (id === declaring || isAncestor(declaring, id)) return true;
    }
    return false;
  };
  if (throughAlias(owner)) return true;
  for (const base of ancestorsByDefId.get(owner) ?? []) if (throughAlias(base)) return true;
  return false;
}

function needsBaseSubstitution(
  method: SymbolDefinition,
  receiver: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
) {
  return (
    dependsOnAliasedBase(receiver.nodeId, method, scopes) &&
    cppArityCompatibility(method, site) !== 'incompatible'
  );
}

type ParameterBindings = Pick<
  BoundMethods,
  'target' | 'bindings' | 'argumentsOf' | 'shapes' | 'scopes'
>;

/** Undefined if the parameter mentions no slot of the target, and null if
 * its type cannot be established. */
function substitutedParameter(param: ParameterTypeClass, context: ParameterBindings) {
  const { target, bindings, argumentsOf, shapes, scopes } = context;
  const slots = classParameterSlots(target);
  // Resolve Box<T> on the same path as Base<T>. Its complete identity
  // matters both when ranking Box<int> and when rejecting Box<double>.
  const args = param.templateArguments;
  const nested = args?.some((arg) =>
    slots.some(({ name }) => name && mentionsBaseParameter(arg, name)),
  );
  // Invented slots share one name, so it does not identify a parameter.
  const slot = slots.findIndex(({ name }) => name === param.base && name !== CPP_INVENTED_SLOT);
  if (!nested && slot < 0) return;
  // C<int> applies a template template parameter, which names no type.
  if (args && slot >= 0) return null;
  const value = nested
    ? argumentsOf(undefined, `<${param.base}<${args.join(',')}>>`, target, bindings)?.[0]
    : bindings[slot];
  const shape = nested ? { ...param, templateArguments: undefined } : param;
  const type = value && boundParameter(shape, value, scopes, shapes);
  return type ? { type, value } : null;
}

/** Inside Box, Box<T> is the injected name Box. A class derived from Box converts
 * to it even if the index does not know what T is. */
function injectedParameter(
  param: ParameterTypeClass,
  target: SymbolDefinition,
  arg: ParameterTypeClass | undefined,
) {
  const slots = classParameterSlots(target);
  const isOwn =
    trailingIdentifier(param.base) === trailingIdentifier(target.qualifiedName ?? '') &&
    param.templateArguments?.length === slots.length &&
    slots.every(({ name, pack }, i) => !pack && name === param.templateArguments?.[i]);
  if (!isOwn || !arg || !cppMayDeriveFrom(arg.base, param.base)) return;
  return { type: param.base, typeClass: { ...param, templateArguments: undefined } };
}

// Substitute only for ranking. The selected declaration keeps its original
// identity, including the T in the graph ID for Base<int>::pick(T).
// A parameter that cannot be bound accepts any argument, but only an exact
// match can win against it.
function boundOverload(
  method: SymbolDefinition,
  context: BoundMethods | undefined,
  site: CppExplicitSite,
): SymbolDefinition {
  if (!method.parameterTypes || !method.parameterTypeClasses) return method;
  const types = [...method.parameterTypes];
  const classes = [...method.parameterTypeClasses];
  for (const [i, param] of classes.entries()) {
    const fixed = context ? substitutedParameter(param, context) : null;
    if (fixed === undefined) continue;
    const shape = fixed
      ? context && explicitParameter(fixed, site, i, context)
      : context && injectedParameter(param, context.target, site.argumentTypeClasses?.[i]);
    types[i] = shape?.type ?? '';
    classes[i] = shape?.typeClass ?? classifyCppParameterType('unknown');
  }
  return { ...method, parameterTypes: types, parameterTypeClasses: classes };
}

/** For t(T) and a template t(U) of Base<int>, T has a type here but U does not. Ranking
 * must not prefer t(T) for a character because of that. */
function withOpenSlots(method: SymbolDefinition): SymbolDefinition {
  const slots = new Set(method.typeParameters?.map(({ name }) => name));
  const { parameterTypes: types, parameterTypeClasses: classes } = method;
  if (!slots.size || !types || !classes?.some(({ base }) => slots.has(base))) return method;
  return {
    ...method,
    parameterTypes: types.map((type, i) => (slots.has(classes[i].base) ? '' : type)),
    parameterTypeClasses: classes.map((type) =>
      slots.has(type.base) ? classifyCppParameterType('unknown') : type,
    ),
  };
}

type ExplicitContext = Pick<BoundMethods, 'argumentsOf' | 'shapes' | 'scopes'>;
export type CppExplicitSite = CppArgumentSite & Callsite & ConstraintContext;

// Written arguments fill the slots in order, up to a pack. Later slots are
// still deduced from the call, e.g. U in f<int>(1, x) for f(T, U).
function explicitBindings(
  method: SymbolDefinition,
  supplied: readonly string[],
  site: CppExplicitSite,
  { argumentsOf, scopes }: ExplicitContext,
): ArgumentList {
  const fixed = cppSlotArguments(cppTemplateFacts(method), supplied);
  const arity = site.arity ?? site.argumentTypes?.length ?? 0;
  const sameType: CppSameType = (a, b) => sameDeducedType(argumentsOf, site, scopes, a, b);
  return classParameterSlots(method).map(({ name, pack }, i) => {
    if (i < fixed.length && !pack) return argumentsOf(undefined, '<' + fixed[i] + '>')?.[0];
    if (!name) return;
    for (const { type, index } of cppTemplateArgumentUses(name, method, site, arity, sameType)) {
      if (type) return bindDeducedType(argumentsOf, site, scopes, { type, index })?.[0];
    }
  });
}

// Ranking compares spellings. An equal type keeps the one at the call, which
// can be an alias or a template-id without its defaults. Whether two other
// instances of one template convert depends on that template.
function explicitParameter(
  { type, value }: NonNullable<ReturnType<typeof substitutedParameter>>,
  site: CppExplicitSite,
  index: number,
  { argumentsOf, shapes, scopes }: ExplicitContext,
) {
  const base = stripTemplateSuffix(type.base);
  const fixed = { type: base, typeClass: { ...type, base } };
  const arg = site.argumentTypeClasses?.[index];
  if (!arg) return fixed;
  const { typeIdentity, templateArguments } = arg;
  const spelling = typeIdentity ?? arg.base + (templateArgumentList(templateArguments) ?? '');
  const actual = bindDeducedType(argumentsOf, site, scopes, { type: spelling, index })?.[0];
  const shape = shapes.get(value.id);
  const wanted = shape?.name === '*' ? shape.args[0] : value;
  if (actual?.id === wanted.id)
    return {
      type: site.argumentTypes?.[index] ?? arg.base,
      typeClass: { ...type, base: arg.base, typeIdentity, templateArguments },
    };
  const sameTemplate = base === arg.base || sameCppConversionClass(base, arg.base);
  return base !== type.base && sameTemplate ? null : fixed;
}

/** Parameter types of an explicit call, for ranking only. Arguments are
 * looked up at the call and the rest of a parameter at its declaration.
 * An unresolved type stays empty, so that it cannot rule out a conversion. */
export function explicitSignature(
  method: SymbolDefinition,
  supplied: readonly string[],
  site: CppExplicitSite,
  context: ExplicitContext,
): SymbolDefinition {
  if (!method.parameterTypes || !method.parameterTypeClasses) return method;
  const typeParameters = classParameterSlots(method).map(({ name = '' }) => ({ name }));
  const bindings = explicitBindings(method, supplied, site, context);
  const target = { ...method, typeParameters };
  const types = [...method.parameterTypes];
  const classes = [...method.parameterTypeClasses];
  for (const [i, param] of classes.entries()) {
    const fixed = substitutedParameter(param, { ...context, target, bindings });
    if (fixed === undefined) continue;
    const shape = fixed && explicitParameter(fixed, site, i, context);
    types[i] = shape?.type ?? '';
    classes[i] = shape?.typeClass ?? classifyCppParameterType('unknown');
  }
  return { ...method, parameterTypes: types, parameterTypeClasses: classes };
}

// A using-declaration can bring in overloads from several bases. Bind each
// declaring class once for this call. Explicit qualification fixes the path.
function baseMethodContexts(
  owner: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  select: UniqueUsingBase,
  qualified?: BaseMethodContext,
) {
  const contexts = new Map<string, BoundMethods>();
  return (method: SymbolDefinition) => {
    const id = method.ownerId;
    if (!id) return;
    const existing = contexts.get(id);
    if (existing) return existing;
    let context = qualified;
    if (context?.target.nodeId !== id) {
      const target = scopes.defs.get(id);
      const path = target && select(owner, { target }, site, scopes);
      if (!path?.unique || !path.methods) return;
      context = path.methods;
    }
    const { target, actual, argumentsOf, shapes } = context;
    // Without bindings no argument can rule out a lone method, e.g. in
    // Grid<int*, kSize> with a constant from a header outside the index.
    const bindings =
      baseParameterBindings(
        target,
        actual,
        argumentsOf,
        shapes,
        cppTemplateFacts,
        context.primary,
      ) ?? [];
    const bound = { ...context, bindings };
    contexts.set(id, bound);
    return bound;
  };
}

/** An exact match among the overloads whose parameters are all known. A parameter of
 * unknown type could at best tie with it, which would make the call ill-formed. */
function exactOverload(
  methods: readonly SymbolDefinition[],
  { argumentTypes = [], argumentTypeClasses, arity }: ReferenceSite,
  rank: typeof CPP_NARROWING_HOOKS.conversionRankFn,
  choose: (candidates: readonly SymbolDefinition[]) => ReceiverMemberResolution | undefined,
): ReceiverMemberResolution | undefined {
  const known = methods.filter((method) => !method.parameterTypes?.includes(''));
  const result = known.length < methods.length ? choose(known) : undefined;
  if (result?.kind !== 'resolved' || argumentTypes.length !== arity) return;
  const { parameterTypes = [], parameterTypeClasses, typeParameters } = result.definition;
  // A function that is not a template wins a tie against one.
  if (typeParameters?.length || parameterTypes.length !== arity) return;
  const isExact = argumentTypes.every(
    (type, i) =>
      type &&
      rank(type, parameterTypes[i], argumentTypeClasses?.[i], parameterTypeClasses?.[i]) === 0,
  );
  return isExact ? result : undefined;
}

function chooseBaseOverload(
  methods: readonly SymbolDefinition[],
  owner: SymbolDefinition,
  callsite: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  select: UniqueUsingBase,
  choose: (candidates: readonly SymbolDefinition[]) => ReceiverMemberResolution | undefined,
  {
    qualified,
    supplied,
    conversionRankFn,
  }: {
    qualified: BaseMethodContext | undefined;
    supplied: readonly string[] | undefined;
    conversionRankFn: typeof CPP_NARROWING_HOOKS.conversionRankFn;
  },
): ReceiverMemberResolution | undefined {
  if (
    callsite.arity === 0 ||
    (!qualified && !conversionParents.has(owner.nodeId) && !owner.typeParameters?.length)
  )
    return choose(methods);
  const contextFor = baseMethodContexts(owner, callsite, scopes, select, qualified);
  const dependent = (method: SymbolDefinition) => {
    const receiver =
      qualified && qualified.target.nodeId === method.ownerId ? qualified.receiver : owner;
    if (!needsBaseSubstitution(method, receiver, callsite, scopes)) return false;
    if (!receiver.typeParameters?.length || receiver.templateArguments) return true;
    // An uninstantiated primary (e.g. this->f inside the class template)
    // has no fixed argument to enforce. Keep ordinary deduction in that case.
    const actual = contextFor(method)?.bindings;
    return !!actual?.length && !actual.includes(undefined);
  };
  const first = methods.find(dependent);
  if (!first) return choose(methods);
  const competing = methods.some(
    (other) => other !== first && cppArityCompatibility(other, callsite) !== 'incompatible',
  );
  const unknown = () => ({ kind: 'unknown' as const, candidateIds: methods.map((m) => m.nodeId) });
  // A lone candidate can be checked directly, even for a nested Box<T>.
  const ranked = competing
    ? methods.map((method) =>
        withOpenSlots(
          dependent(method) ? boundOverload(method, contextFor(method), callsite) : method,
        ),
      )
    : methods;
  const ordinary = choose(ranked);
  const result =
    ordinary?.kind === 'resolved'
      ? ordinary
      : (exactOverload(ranked, callsite, conversionRankFn, choose) ?? ordinary);
  if (result?.kind !== 'resolved') return result;
  const original = methods.find((method) => method.nodeId === result.definition.nodeId);
  if (!original || !dependent(original)) return result;
  const context = contextFor(original);
  return context && !rejectsBaseArguments(original, callsite, context, supplied)
    ? { ...result, definition: original }
    : unknown();
}

export function resolveCppReceiverMember(
  {
    target: ownerDef,
    specialization,
  }: {
    target: SymbolDefinition;
    specialization?: CppBaseMatch;
  },
  memberName: string,
  callsite: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
  {
    uniqueUsingBase,
    narrowing,
    sameType,
    categoryOf,
    supplied,
    explicitSignatures,
  }: {
    supplied: readonly string[] | undefined;
    categoryOf: CppCategoryOf;
    explicitSignatures: ExplicitSignatures;
    uniqueUsingBase: UniqueUsingBase;
    narrowing: typeof CPP_NARROWING_HOOKS;
    sameType: CppSameType;
  },
): CppMemberSelection | undefined {
  if (callsite.kind !== 'call') return undefined;
  const receiver = cppCallObject(
    scopes.scopeTree.getScope(callsite.inScope)?.filePath,
    callsite,
    scopes,
  );

  const own = memberUsingsByDefId.has(ownerDef.nodeId)
    ? undefined
    : model.methods.lookupAllByOwner(ownerDef.nodeId, memberName);
  const choose = (methods: readonly SymbolDefinition[]) =>
    chooseBaseOverload(
      methods,
      ownerDef,
      callsite,
      scopes,
      uniqueUsingBase,
      (candidates) =>
        chooseOverload(candidates, callsite, receiver, narrowing, sameType, {
          supplied,
          categoryOf,
          explicitSignatures,
        }),
      {
        qualified: specialization?.methods,
        supplied,
        conversionRankFn: narrowing.conversionRankFn,
      },
    );
  if (own?.length) return choose(uniqueDefinitions(own));

  const walk = templateUsingNames.has(memberName)
    ? introducedTemplate(ownerDef, callsite, scopes, uniqueUsingBase)
    : undefined;
  const lookup = inheritedLookupSet(ownerDef.nodeId, memberName, model, walk);
  if (lookup.kind === 'none') return undefined;
  if (lookup.kind === 'ambiguous') return lookup;
  // For this->f() in a template, a same-named base in another namespace
  // must not bypass the dependent-base lookup policy (#1634).
  if (ambiguousDependentReceiver(ownerDef, lookup.foundIn, callsite, scopes))
    return { kind: 'ambiguous', candidateIds: lookup.definitions.map((def) => def.nodeId) };
  const replaced = replacedBase(ownerDef, lookup.foundIn, callsite, scopes, uniqueUsingBase);
  const definitions = replacedMembers(replaced, memberName, model) ?? lookup.definitions;
  if (!definitions.length)
    return { kind: 'ambiguous', candidateIds: lookup.definitions.map((def) => def.nodeId) };
  const result = choose(definitions);
  if (result?.kind !== 'resolved' || replaced) return result;
  const method = result.definition;
  const foundIn = lookup.foundIn;
  if (lookup.repeatedTemplate) {
    const target = scopes.defs.get(foundIn);
    const match = target && uniqueUsingBase(ownerDef, { target }, callsite, scopes);
    if (!validInheritedMethod(method, match))
      return { kind: 'ambiguous', candidateIds: [method.nodeId] };
  }
  if (!method.ownerId || method.ownerId === foundIn) return { ...result, foundIn };

  const entry = introducedAccess(foundIn, memberName, method, model, walk);
  if (
    entry === null ||
    !hasUniqueMethodObject(entry, method, ownerDef, callsite, scopes, uniqueUsingBase)
  )
    return { kind: 'ambiguous', candidateIds: [method.nodeId] };
  return { ...result, foundIn, usingAccess: entry?.visibility ?? 'public' };
}

/** The members of D<char> : Base<char> can come from a specialization of Base. */
function replacedMembers(
  replaced: SymbolDefinition | undefined,
  memberName: string,
  model: SemanticModel,
) {
  return replaced && uniqueDefinitions(model.methods.lookupAllByOwner(replaced.nodeId, memberName));
}

/** The specialization that the receiver inherits instead of the primary template. */
function replacedBase(
  receiver: SymbolDefinition,
  foundIn: string,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  select: UniqueUsingBase,
) {
  const target = scopes.defs.get(foundIn);
  if (!target?.typeParameters?.length || target.templateArguments) return;
  const match = select(receiver, { target, needsSpecialization: true }, site, scopes);
  return match?.selected?.nodeId === foundIn ? undefined : match?.selected;
}

function hasUniqueMethodObject(
  entry: ResolvedMemberUsing | undefined,
  method: SymbolDefinition,
  receiver: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  select: UniqueUsingBase,
) {
  const object = cppMethodObject(method);
  if (!object || object.isStatic || !method.ownerId) return true;
  if (entry?.baseDefId === method.ownerId && entry.unique !== undefined) return entry.unique;
  return (
    baseAccess(receiver.nodeId, method.ownerId).unique ||
    viaIntermediate(entry, method.ownerId, receiver, site, scopes, select)
  );
}

function viaIntermediate(
  entry: ResolvedMemberUsing | undefined,
  owner: string,
  receiver: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  select: UniqueUsingBase,
) {
  if (!entry || entry.baseDefId === owner) return false;
  const target = scopes.defs.get(owner);
  const declaring = scopes.defs.get(entry.baseDefId);
  if (!target?.typeParameters?.length || !declaring) return false;
  const match = select(receiver, { target, declaring, qualifier: '' }, site, scopes);
  return match?.unique && (!match.selected || match.selected.nodeId === owner);
}

// A method set that depends on receiver arguments must never enter the
// class-only cache. Reuse it within this lookup, including the access check.
function introducedTemplate(
  receiver: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  select: UniqueUsingBase,
): MethodLookupWalk {
  let bindings: Map<ResolvedMemberUsing, ResolvedMemberUsing> | undefined;
  return {
    active: new Set(),
    remaining: MAX_INHERITANCE_VISITS,
    truncated: false,
    bind(owner, entry) {
      if (!entry.templateArguments) return entry;
      // An unrelated class can introduce the same name. Switch to a
      // per-call cache only when this lookup actually uses template arguments.
      this.cache ??= new Map();
      bindings ??= new Map();
      const bound = bindings.get(entry);
      if (bound) return bound;
      // The arguments below select the specialization again.
      const target = entry.primary ?? scopes.defs.get(entry.baseDefId);
      const declaring = scopes.defs.get(owner);
      if (!target || !declaring) return;
      const base = {
        target,
        declaring,
        qualifier: entry.templateArguments,
        enclosingArguments: entry.enclosingArguments,
      };
      const match = select(receiver, base, site, scopes);
      if (!match) return;
      const result = {
        ...entry,
        baseDefId: match.selected?.nodeId ?? target.nodeId,
        unique: match.unique,
      };
      bindings.set(entry, result);
      return result;
    },
  };
}

function introducedLookup(
  owner: string,
  entry: ResolvedMemberUsing,
  model: SemanticModel,
  walk?: MethodLookupWalk,
) {
  if (walk?.bind) {
    const selected = walk.bind(owner, entry);
    if (!selected) return;
    entry = selected;
  }
  const lookup = inheritedLookupSet(entry.baseDefId, entry.memberName, model, walk);
  return { using: entry, lookup };
}

function introducedAccess(
  foundIn: string,
  memberName: string,
  method: SymbolDefinition,
  model: SemanticModel,
  walk?: MethodLookupWalk,
) {
  let match: ResolvedMemberUsing | undefined;
  for (const entry of memberUsingsByDefId.get(foundIn) ?? []) {
    if (entry.memberName !== memberName) continue;
    const base = introducedLookup(foundIn, entry, model, walk);
    if (
      base?.lookup.kind !== 'candidates' ||
      !base.lookup.definitions.some((def) => def.nodeId === method.nodeId)
    )
      continue;
    if (match) return null;
    match = base.using;
  }
  return match;
}

interface MemberOccurrence {
  readonly ownerDefId: string;
  readonly definitions: readonly SymbolDefinition[];
  readonly virtualAnchor?: string;
  readonly templatePath?: 'single' | 'repeated';
}

// EXTENDS can collapse Base<int> and Base<float> to one primary template.
// Keep that evidence without walking the same subtree twice.
function inheritedTemplatePath(
  owner: string,
  parentCount: number,
  path: MemberOccurrence['templatePath'],
) {
  const edges = conversionParents.get(owner);
  if (!edges || path === 'repeated') return path;
  if (edges.length > parentCount && edges.every((edge) => edge.id)) return 'repeated';
  return path ?? (edges.some((edge) => edge.templateArguments) ? 'single' : undefined);
}

function collectInheritedOccurrences(
  ownerDefId: string,
  declarations: (id: string) => readonly SymbolDefinition[],
  virtualAnchor: string | undefined,
  active: Set<string>,
  budget: { remaining: number; truncated: boolean },
  templatePath?: MemberOccurrence['templatePath'],
): MemberOccurrence[] {
  if (budget.remaining <= 0) {
    budget.truncated = true;
    return [];
  }
  budget.remaining--;
  if (active.has(ownerDefId)) return [];
  const nextActive = new Set(active);
  nextActive.add(ownerDefId);

  const definitions = declarations(ownerDefId);
  if (definitions.length > 0) {
    return [{ ownerDefId, definitions, virtualAnchor, templatePath }];
  }

  const results: MemberOccurrence[] = [];
  const parents = directParentsByDefId.get(ownerDefId) ?? [];
  const path = inheritedTemplatePath(ownerDefId, parents.length, templatePath);
  for (const parentDefId of parents) {
    const edgeKey = `${ownerDefId}\0${parentDefId}`;
    results.push(
      ...collectInheritedOccurrences(
        parentDefId,
        declarations,
        virtualEdges.has(edgeKey) ? parentDefId : virtualAnchor,
        nextActive,
        budget,
        path,
      ),
    );
  }
  return results;
}

function undominatedOccurrences(occurrences: MemberOccurrence[]): MemberOccurrence[] {
  if (occurrences.length < 2 || !occurrences.some((entry) => entry.virtualAnchor))
    return occurrences;
  // Only a virtual edge below a declaration reaches the shared subobject.
  // A non-virtual base of the same type is a separate subobject.
  const hidden = new Set<string>();
  const addVirtualBases = (id: string) => {
    for (const edge of conversionParents.get(id) ?? []) {
      if (edge.isVirtual && edge.id) hidden.add(edge.id);
    }
  };
  for (const { ownerDefId } of occurrences) {
    addVirtualBases(ownerDefId);
    for (const base of ancestorsByDefId.get(ownerDefId) ?? []) addVirtualBases(base);
  }
  return occurrences.filter((entry) => !entry.virtualAnchor || !hidden.has(entry.virtualAnchor));
}

/** Types share the method lookup walk, including hiding, using declarations
 * and virtual dominance. Unlike calls on objects, reaching a type through
 * several subobjects is allowed when the declarations agree. */
export function cppInheritedTypeDeclarations(
  owner: string,
  name: string,
  own: (id: string) => SymbolDefinition | null | undefined,
): readonly MemberOccurrence[] | null {
  if (!directParentsByDefId.has(owner)) return [];
  const budget = { remaining: MAX_INHERITANCE_VISITS, truncated: false };
  const active = new Set<string>();
  let ambiguous = false;
  function declarations(id: string): SymbolDefinition[] {
    const def = id === owner ? undefined : own(id);
    if (def === null) ambiguous = true;
    const defs = def ? [def] : [];
    for (const entry of memberUsingsByDefId.get(id) ?? []) {
      // A using-declaration introduces the result of qualified lookup in
      // the nominated base, which can itself inherit or introduce the name.
      if (entry.memberName !== name) continue;
      for (const source of lookup(entry.baseDefId)) defs.push(...source.definitions);
    }
    return defs;
  }
  function lookup(root: string): MemberOccurrence[] {
    if (active.has(root)) {
      ambiguous = true;
      return [];
    }
    active.add(root);
    const found = collectInheritedOccurrences(root, declarations, undefined, new Set(), budget);
    active.delete(root);
    // Retain the introducing class for access checks after merging types.
    return undominatedOccurrences(found);
  }
  const result = lookup(owner);
  return ambiguous || budget.truncated ? null : result;
}

interface MethodLookupWalk {
  readonly active: Set<string>;
  cache?: Map<string, CachedInheritedLookup>;
  readonly bind?: (owner: string, entry: ResolvedMemberUsing) => ResolvedMemberUsing | undefined;
  remaining: number;
  truncated: boolean;
  conflict?: Extract<CachedInheritedLookup, { kind: 'ambiguous' }>;
}

function inheritedLookupSet(
  ownerDefId: string,
  memberName: string,
  model: SemanticModel,
  walk?: MethodLookupWalk,
): CachedInheritedLookup {
  const cacheKey = `${ownerDefId}\0${memberName}`;
  const cached = (walk?.cache ?? inheritedLookupCache).get(cacheKey);
  if (cached !== undefined) return cached;

  const state: MethodLookupWalk = walk ?? {
    active: new Set(),
    remaining: MAX_INHERITANCE_VISITS,
    truncated: false,
  };
  if (state.active.has(ownerDefId)) return { kind: 'ambiguous', candidateIds: [] };
  state.active.add(ownerDefId);
  const occurrences = collectInheritedOccurrences(
    ownerDefId,
    (id) => introducedDefinitions(id, memberName, model, state),
    undefined,
    new Set(),
    state,
  );
  state.active.delete(ownerDefId);
  if (state.conflict) return state.conflict;
  if (state.truncated) return ambiguousLookup(occurrences);
  const result = classifyOccurrences(occurrences);
  // A nested using-declaration may have made the whole result receiver-specific.
  (state.cache ?? inheritedLookupCache).set(cacheKey, result);
  return result;
}

function ambiguousLookup(occurrences: MemberOccurrence[]): CachedInheritedLookup {
  return {
    kind: 'ambiguous',
    candidateIds: uniqueDefinitions(occurrences.flatMap((entry) => entry.definitions)).map(
      (definition) => definition.nodeId,
    ),
  };
}

function classifyOccurrences(occurrences: MemberOccurrence[]): CachedInheritedLookup {
  if (occurrences.length === 0) return { kind: 'none' };
  const undominated = undominatedOccurrences(occurrences);
  const first = undominated[0];
  // Equal lookup sets can name a static member through repeated bases.
  // Object uniqueness is checked after overload resolution.
  if (!first || undominated.some((entry) => entry.ownerDefId !== first.ownerDefId))
    return ambiguousLookup(undominated);
  return {
    kind: 'candidates',
    foundIn: first.ownerDefId,
    definitions: first.definitions,
    repeatedTemplate: undominated.some(
      ({ templatePath }) =>
        templatePath === 'repeated' || (templatePath === 'single' && undominated.length > 1),
    ),
  };
}

// A declaration in the derived class hides just the matching base overload.
// Keep distinct parameter shapes and cv/ref-qualified methods in the set.
function hidesIntroducedMethod(own: SymbolDefinition, base: SymbolDefinition): boolean {
  const count = own.parameterCount;
  if (count === undefined || count !== base.parameterCount) return false;
  if (own.typeParameters?.length !== base.typeParameters?.length) return false;
  if (differentObjectRequirements([own, base])) return false;
  if (count === 0) return true;
  if (own.parameterTypes?.length !== count || base.parameterTypes?.length !== count) return false;
  return (
    own.parameterTypes.every((type, i) => type === base.parameterTypes?.[i]) &&
    parameterShapeIdTag(own.parameterTypes, own.parameterTypeClasses, true) ===
      parameterShapeIdTag(base.parameterTypes, base.parameterTypeClasses, true)
  );
}

function introducedDefinitions(
  ownerDefId: string,
  memberName: string,
  model: SemanticModel,
  state: MethodLookupWalk,
): SymbolDefinition[] {
  const own = model.methods.lookupAllByOwner(ownerDefId, memberName);
  const definitions = [...own];
  for (const entry of memberUsingsByDefId.get(ownerDefId) ?? []) {
    if (entry.memberName !== memberName) continue;
    // Qualified lookup in the nominated base can itself follow another
    // using-declaration. Share the visit budget across the complete lookup.
    const lookup = introducedLookup(ownerDefId, entry, model, state)?.lookup ?? {
      kind: 'ambiguous' as const,
      candidateIds: [],
    };
    if (lookup.kind === 'ambiguous') {
      state.conflict = lookup;
      break;
    }
    if (lookup.kind !== 'candidates') continue;
    for (const method of lookup.definitions) {
      if (!own.some((local) => hidesIntroducedMethod(local, method))) definitions.push(method);
    }
  }
  return uniqueDefinitions(definitions);
}

function uniqueDefinitions(definitions: readonly SymbolDefinition[]): SymbolDefinition[] {
  return [...new Map(definitions.map((definition) => [definition.nodeId, definition])).values()];
}

function differentObjectRequirements(methods: readonly SymbolDefinition[]): boolean {
  if (methods.length < 2) return false;
  const first = cppMethodObject(methods[0]!);
  return methods.some((method) => {
    const other = cppMethodObject(method);
    return (first?.cv ?? 'none') !== (other?.cv ?? 'none') || first?.category !== other?.category;
  });
}

/** Compare the explicit conversions before allowing a better object binding to break a tie. */
function explicitArgumentsNoWorse(
  preferred: SymbolDefinition,
  other: SymbolDefinition,
  site: ReferenceSite,
  cppConversionRank: typeof CPP_NARROWING_HOOKS.conversionRankFn,
): boolean {
  if (site.arity === 0) return true;
  if (site.arity === undefined || site.argumentTypes?.length !== site.arity) return false;
  return site.argumentTypes.every((type, index) => {
    const argument = site.argumentTypeClasses?.[index];
    const left = preferred.parameterTypeClasses?.[index];
    const right = other.parameterTypeClasses?.[index];
    const leftType = preferred.parameterTypes?.[index];
    const rightType = other.parameterTypes?.[index];
    if (!type || !argument || !left || !right || !leftType || !rightType) return false;
    const leftRank = cppConversionRank(type, leftType, argument, left);
    const rightRank = cppConversionRank(type, rightType, argument, right);
    return (
      Number.isFinite(leftRank) &&
      Number.isFinite(rightRank) &&
      cppConversionRank.compare(leftRank, rightRank, argument, left, right) <= 0
    );
  });
}

function rankTiedMemberObjects(
  candidates: readonly SymbolDefinition[],
  receiver: CppImplicitObject | undefined,
  site: ReferenceSite,
  cppConversionRank: typeof CPP_NARROWING_HOOKS.conversionRankFn,
): readonly SymbolDefinition[] {
  if (!receiver || candidates.length < 2) return candidates;
  return candidates.filter((candidate) => {
    const object = cppMethodObject(candidate);
    return !candidates.some((other) => {
      const otherObject = cppMethodObject(other);
      return (
        cppObjectNoWorse(otherObject, object, receiver) &&
        !cppObjectNoWorse(object, otherObject, receiver) &&
        explicitArgumentsNoWorse(other, candidate, site, cppConversionRank)
      );
    });
  });
}

function confirmSelectedMember(
  selected: SymbolDefinition,
  eligible: readonly SymbolDefinition[],
  receiver: CppImplicitObject | undefined,
  acceptsArguments: (candidate: SymbolDefinition) => boolean,
  callsite: ReferenceSite,
): CppMemberSelection {
  if (unaddressableMemberDefs.has(selected.nodeId)) {
    return { kind: 'unknown', candidateIds: [selected.nodeId] };
  }
  const method = cppMethodObject(selected);
  // Better explicit arguments cannot compensate for a worse implicit object.
  // A competing receiver matters only when that member's other arguments fit.
  const competing =
    receiver &&
    eligible.filter(
      (candidate) =>
        !cppObjectNoWorse(method, cppMethodObject(candidate), receiver) &&
        acceptsArguments(candidate),
    );
  if (competing?.length) {
    return {
      kind: 'ambiguous',
      candidateIds: [selected, ...competing].map((candidate) => candidate.nodeId),
    };
  }
  // Access is checked on the selected overload, including own declarations.
  // A type-qualified instance call also needs a usable implicit object.
  if (
    !receiver &&
    method &&
    !method.isStatic &&
    callsite.callForm === 'free' &&
    callsite.explicitReceiver?.typeId
  )
    return { kind: 'inapplicable', candidateIds: [selected.nodeId] };
  if (method?.restrictedAccess)
    return { kind: 'resolved', definition: selected, foundIn: selected.ownerId };
  return { kind: 'resolved', definition: selected };
}

// The shared ranker sees Pair<int, Widget> on the argument but only Pair
// on the parameter. Restore the full spelling for an exact match, after
// checking every fixed slot in its declaration scope and every deduction.
function memberRankingSignature(
  method: SymbolDefinition,
  site: ReferenceSite,
  sameType: CppSameType,
) {
  const shapes = method.parameterTypeClasses;
  if (!method.parameterTypes || !shapes?.some((p) => (p.templateArguments?.length ?? 0) > 1))
    return method;
  const bindings = new Map(
    method.typeParameters?.map(({ name }) => [
      name,
      cppDeducedTemplateArgument(name, method, site, sameType),
    ]),
  );
  const parameterTypes = method.parameterTypes.map((type, index) => {
    const param = shapes[index];
    const arg = site.argumentTypeClasses?.[index];
    const written = site.argumentTypes?.[index];
    if (!param || !arg || !written || param.indirection !== 'value' || param.typeIdentity)
      return type;
    const parts = param.templateArguments;
    if (!parts) return bindings.get(param.base) ?? type;
    const given = arg.templateArguments;
    if (param.base !== arg.base || given?.length !== parts.length) return type;
    const exact = parts.every((part, i) => {
      const slot = { type: given[i], index };
      if (!bindings.has(part)) return sameType({ type: part, index, declaredBy: method }, slot);
      const bound = bindings.get(part);
      return bound && sameType({ type: bound, index }, slot);
    });
    return exact ? written : type;
  });
  return { ...method, parameterTypes };
}

function acceptsMemberTemplateArguments(
  method: SymbolDefinition,
  site: ReferenceSite,
  sameType: CppSameType,
  categoryOf: CppCategoryOf,
  supplied?: readonly string[],
) {
  const facts = cppTemplateFacts(method);
  const arity = site.arity ?? site.argumentTypes?.length;
  if (!cppAcceptsTemplateArguments(method, facts, supplied, arity, categoryOf)) return false;
  const filled = supplied && cppSlotArguments(facts, supplied).length;
  return !conflictingTemplateArguments(method, site, sameType, filled);
}

type ExplicitSignatures = (
  methods: readonly SymbolDefinition[],
) => readonly SymbolDefinition[] | undefined;

function chooseOverload(
  candidates: readonly SymbolDefinition[],
  callsite: ReferenceSite,
  receiver: CppImplicitObject | undefined,
  narrowing: typeof CPP_NARROWING_HOOKS,
  sameType: CppSameType,
  {
    supplied,
    categoryOf,
    explicitSignatures,
  }: {
    supplied: readonly string[] | undefined;
    categoryOf: CppCategoryOf;
    explicitSignatures: ExplicitSignatures;
  },
): ReceiverMemberResolution | undefined {
  if (candidates.length === 0) return undefined;
  const eligible = candidates.filter(
    (candidate) =>
      (!receiver || cppObjectCanBind(cppMethodObject(candidate), receiver)) &&
      acceptsMemberTemplateArguments(candidate, callsite, sameType, categoryOf, supplied),
  );
  if (eligible.length === 0)
    return { kind: 'inapplicable', candidateIds: candidates.map((candidate) => candidate.nodeId) };
  const receiverFiltered = eligible.length !== candidates.length;
  const hooks = { argumentTypeClasses: callsite.argumentTypeClasses, ...narrowing };
  const signatures = supplied?.length ? explicitSignatures(eligible) : undefined;
  const acceptsArguments = (candidate: SymbolDefinition) =>
    narrowOverloadCandidates([candidate], callsite.arity, callsite.argumentTypes, {
      ...hooks,
      incompatibleConversionsAreFinal: true,
    }).length > 0;
  // Without an object type, two otherwise viable members may swap order or
  // become inapplicable depending on the receiver's cv/ref qualification.
  if (!receiver && differentObjectRequirements(eligible)) {
    const possible = (signatures ?? eligible).filter(acceptsArguments);
    if (differentObjectRequirements(possible)) {
      return { kind: 'unknown', candidateIds: possible.map((candidate) => candidate.nodeId) };
    }
  }
  const ranked =
    candidates.length > 1 && !signatures
      ? eligible.map((method) => memberRankingSignature(method, callsite, sameType))
      : eligible;
  const { candidates: explicit, unresolved } = signatures
    ? narrowExplicitOverloads(eligible, { signatures, supplied: supplied ?? [] }, callsite, hooks)
    : narrowOverloads(ranked, callsite.arity, callsite.argumentTypes, {
        ...hooks,
        incompatibleConversionsAreFinal: receiverFiltered,
      });
  if (unresolved)
    return { kind: 'unknown', candidateIds: explicit.map((candidate) => candidate.nodeId) };
  const narrowed = rankTiedMemberObjects(explicit, receiver, callsite, narrowing.conversionRankFn);
  const selected = narrowed.length === 1 ? narrowed[0] : preferCppConstraint(narrowed, callsite);
  if (selected) {
    const original = eligible[ranked.indexOf(selected)] ?? selected;
    return confirmSelectedMember(
      original,
      signatures ?? eligible,
      receiver,
      acceptsArguments,
      callsite,
    );
  }
  if (narrowed.length === 0)
    return { kind: 'inapplicable', candidateIds: eligible.map((candidate) => candidate.nodeId) };
  if (narrowed.length > 1 || isOverloadAmbiguousAfterNormalization(narrowed, callsite.arity)) {
    return {
      kind: 'ambiguous',
      candidateIds: narrowed.map((candidate) => candidate.nodeId),
    };
  }
  return undefined;
}

function conversionSpellings(def: SymbolDefinition): Set<string> {
  return new Set([simpleName(def), definitionQualifiedName(def).replaceAll('.', '::')]);
}

function recordSelfDerivedClass(def: SymbolDefinition, bases: readonly CapturedBaseEdge[] = []) {
  for (const name of conversionSpellings(def)) {
    const known = selfDerivedClasses.get(name) ?? new Map<SymbolDefinition, CapturedBaseEdge[]>();
    known.set(def, [...(known.get(def) ?? []), ...bases]);
    selfDerivedClasses.set(name, known);
  }
}

/** The name of a class without the inline namespaces around it. */
function withoutInlineNamespaces(path: string, inlineNamespaces: ReadonlySet<string>): string {
  const parts = path.split('.');
  let prefix = '';
  const visible = parts.filter((part, index) => {
    prefix = prefix ? prefix + '.' + part : part;
    return index === parts.length - 1 || !inlineNamespaces.has(prefix);
  });
  return visible.join('::');
}

function indexClassTemplate(def: SymbolDefinition, path: string): void {
  if (!def.typeParameters?.length) return;
  if (!def.templateArguments) primaryTemplateIds.set(path, def.nodeId);
  const facts = cppTemplateFacts(def);
  conversionTemplates.set(def.nodeId, {
    parameterKinds: facts?.parameterKinds,
    parameterSlots: facts?.parameterSlots ?? def.typeParameters,
  });
}

function indexConversionClasses(
  definitions: Iterable<SymbolDefinition>,
  inlineNamespaces: ReadonlySet<string>,
): void {
  conversionClassIds.clear();
  conversionClassPaths.clear();
  primaryTemplateIds.clear();
  conversionTemplates.clear();
  conversionParents.clear();
  accessibleBaseCache.clear();
  certainArguments.clear();
  const partialIds = new Map<string, string>();
  const partialPaths = new Map<string, string>();
  for (const def of definitions) {
    const path = definitionQualifiedName(def);
    indexClassTemplate(def, path);
    const names = conversionSpellings(def);
    if (inlineNamespaces.size) names.add(withoutInlineNamespaces(path, inlineNamespaces));
    for (const name of names) {
      addClassId(conversionClassIds, name, def.nodeId);
      addClassId(conversionClassPaths, name, path);
    }
    const parts = path.split('.');
    for (let i = 1; i < parts.length - 1; i++) {
      addClassId(partialIds, parts.slice(i).join('::'), def.nodeId);
      addClassId(partialPaths, parts.slice(i).join('::'), path);
    }
  }
  // Inside namespace lib, detail::In is lib::detail::In.
  addMissing(conversionClassIds, partialIds);
  addMissing(conversionClassPaths, partialPaths);
}

function addMissing(names: Map<string, string>, others: ReadonlyMap<string, string>): void {
  for (const [name, value] of others) if (!names.has(name)) names.set(name, value);
}

/** An empty ID is the name of several classes. */
function addClassId(ids: Map<string, string>, name: string, id: string) {
  ids.set(name, (ids.get(name) ?? id) === id ? id : '');
}

function indexNamespacePaths(parsedFiles: readonly ParsedFile[]): void {
  const prefixes = new Set<string | undefined>();
  for (const { localDefs } of parsedFiles) {
    for (const def of localDefs)
      prefixes.add(def.type === 'Namespace' ? definitionQualifiedName(def) : def.namespacePrefix);
  }
  namespacePaths.clear();
  for (const prefix of prefixes) {
    const path = prefix?.split('.') ?? [];
    // Inside namespace lib, detail::In is lib::detail::In.
    path.forEach((_, i) => namespacePaths.add(path.slice(i).join('::')));
  }
}

/** Record the type behind an alias, or an empty one if its name has several targets. */
function addConversionAlias(name: string, type: string) {
  const known = conversionAliases.get(name) ?? type;
  conversionAliases.set(name, known === type ? type : '');
}

function indexConversionAliases(parsedFiles: readonly ParsedFile[]): void {
  conversionAliases.clear();
  classesBehindAlias = new WeakMap();
  certainArguments.clear();
  for (const { localDefs } of parsedFiles) {
    for (const def of localDefs) {
      if (def.type !== 'Typedef' && def.type !== 'TypeAlias') continue;
      const type = def.typeParameters?.length ? '' : (def.declaredType ?? '');
      for (const name of conversionSpellings(def)) addConversionAlias(name, type);
    }
  }
}

/** Where the arguments in a type were written. */
export interface ConversionOrigin {
  readonly inScope: ScopeId;
  readonly atRange?: TypeRef['lookupPosition'];
}

type ConversionBindings = Omit<BoundTemplate, 'wanted'>;

const pendingConversionTypes: { shape: ParameterTypeClass; origin: ConversionOrigin }[] = [];

/** The result of a conversion function belongs to no parameter or argument. */
export function recordCppConversionType(shape: ParameterTypeClass, origin: ConversionOrigin) {
  if (isNestedConversion(shape)) pendingConversionTypes.push({ shape, origin });
}

function isNestedConversion(shape: ParameterTypeClass): boolean {
  return (shape.typeIdentity ?? shape.base).includes('>::');
}

/** Constants only need an index if an enclosing argument could name one. */
export function cppHasNestedConversions(files: readonly ParsedFile[]): boolean {
  return files.some(
    (file) =>
      file.localDefs.some((def) => def.parameterTypeClasses?.some(isNestedConversion)) ||
      file.referenceSites.some((site) => site.argumentTypeClasses?.some(isNestedConversion)),
  );
}

/** Spell every argument by what it denotes, and add the defaults. */
function boundArguments(
  list: string,
  owner: SymbolDefinition | undefined,
  { argumentsOf, shapes }: ConversionBindings,
): string {
  const written = extractTemplateArguments(list) ?? [];
  const info = owner && conversionTemplates.get(owner.nodeId);
  const slots: readonly CapturedParameterSlot[] = info?.parameterSlots ?? [];
  const bound = argumentsOf(owner, list);
  // One argument can be known while its neighbour or the type of its parameter is not.
  const single = (text?: string, origin?: SymbolDefinition) =>
    text ? argumentsOf(undefined, '<' + text + '>', origin)?.[0] : undefined;
  const spell = (arg: ArgumentList[number]) => {
    const term = arg && argumentTerms([arg], shapes, identitySpelling)?.[0];
    return term && '@' + canonicalCppTypeTerm(term);
  };
  const args = written.map((text, i) => spell(bound?.[i] ?? single(text)) ?? text);
  for (const [i, slot] of slots.entries()) {
    if (i < written.length) continue;
    const text = slot.defaultType;
    if (!text && !slot.unresolvedDefault) break;
    // The spelling of a default such as std::string is enough if no parameter occurs in it.
    const fixed = text && !slots.some(({ name }) => name && text.includes(name));
    args.push(spell(bound?.[i] ?? single(text, owner)) ?? (fixed ? text : '@?'));
  }
  return '<' + args.join(',') + '>';
}

function identitySpelling(id: string): string {
  if (/(?:def|enum):/.test(id)) return id.replace(/(?:def|enum):.*$/s, identityToken);
  if (id.endsWith(CPP_UNKNOWN_KIND)) return id;
  // An operator such as sizeof or + is not evaluated.
  return /[(.!~]|.[-+*/%<>=&|^?]/.test(id) ? '?' + id : id;
}

/** An enclosing argument binds where the parameter, variable or base is declared.
 * Store just the resolved spellings used for ranking, without retaining the
 * scopes or changing graph IDs. */
export function bindCppNestedConversions(
  files: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
  bindingsAt: (origin: ConversionOrigin) => ConversionBindings,
  classScopeId: (classId: string) => ScopeId | undefined,
) {
  const definition = (id?: string) => (id ? scopes.defs.get(id) : undefined);

  function bindLists(name: string, lists: readonly string[], bindings: ConversionBindings) {
    const ids = enclosingTemplateIds(name);
    return lists.map((list, i) =>
      boundArguments(list, definition(ids[lists.length - i - 1]), bindings),
    );
  }

  /** Box<1>::In inside namespace n is n::Box<1>::In, as the index lists it. */
  function qualifiedSegments(type: string, { argumentsOf }: ConversionBindings): string[] {
    const parts = splitQualifiedSegments(type);
    const end = parts.findIndex((part) => part.includes('<'));
    const written = [...parts.slice(0, end), stripTemplateSuffix(parts[end])].join('::');
    const id = argumentsOf(undefined, `<${type.startsWith('::') ? '::' : ''}${written}>`)?.[0]?.id;
    const name = id && conversionTypeName(id, scopes);
    if (!name) return parts;
    return [name + templateArgumentsOf(parts[end]), ...parts.slice(end + 1)];
  }

  function bind(shape: ParameterTypeClass, origin: ConversionOrigin) {
    const written = writtenConversionType(shape.typeIdentity ?? shape.base, shape);
    const bindings = bindingsAt(origin);
    const parts = qualifiedSegments(written, bindings);
    const { name, enclosing, terminal } = cppConversionClass(parts.join('::'));
    const id = conversionClassIds.get(name);
    if (!id || !enclosing) return;
    const lists = bindLists(name, enclosing, bindings);
    if (terminal) lists.push(boundArguments(terminal, definition(id), bindings));
    const bound = parts.map((part) =>
      part.includes('<') ? stripTemplateSuffix(part) + lists.shift() : part,
    );
    nestedConversionTypes.set(shape, bound.join('::'));
  }

  function bindParameters(file: ParsedFile) {
    for (const scope of file.scopes) {
      for (const def of scope.ownedDefs) {
        for (const shape of def.parameterTypeClasses ?? []) {
          if (isNestedConversion(shape))
            bind(shape, { inScope: scope.id, atRange: def.declarationRange });
        }
      }
    }
  }

  function bindArguments(site: ReferenceSite) {
    for (const [i, shape] of site.argumentTypeClasses?.entries() ?? []) {
      if (!isNestedConversion(shape)) continue;
      const source = site.argumentDetails?.[i]?.lookup;
      if (!source) {
        bind(shape, site);
        continue;
      }
      const ref = findReceiverTypeBinding(site.inScope, source.name, scopes, {
        position: site.atRange,
      });
      if (ref)
        bind(shape, {
          inScope: ref.declaredAtScope,
          atRange: ref.lookupPosition ?? ref.bindingRange,
        });
    }
  }

  function bindParent(child: string, parent: ConversionParent) {
    const target = definition(parent.id);
    const inScope = classScopeId(child);
    if (!target || !inScope || !(parent.enclosingArguments || parent.templateArguments)) return;
    const name = definitionQualifiedName(target).replaceAll('.', '::');
    const owners = enclosingTemplateIds(name).reverse();
    if (!owners.length) return;
    const { enclosingArguments, templateArguments } = parent;
    const bindings = bindingsAt({ inScope });
    const parameters = owners.map((id) => definition(id)?.typeParameters?.map((p) => p.name));
    const written = enclosingArguments?.map((list) => extractTemplateArguments(list));
    parent.bound = {
      injected: parameters.join(';') === written?.join(';'),
      enclosing: enclosingArguments && bindLists(name, enclosingArguments, bindings),
      terminal: templateArguments && boundArguments(templateArguments, target, bindings),
    };
  }

  for (const file of files) {
    bindParameters(file);
    for (const site of file.referenceSites) bindArguments(site);
  }
  for (const { shape, origin } of pendingConversionTypes) bind(shape, origin);
  pendingConversionTypes.length = 0;
  for (const [child, parents] of conversionParents) {
    for (const parent of parents) bindParent(child, parent);
  }
}

function indexHierarchyClasses(
  graph: KnowledgeGraph,
  parsedFiles: readonly ParsedFile[],
  nodeLookup: GraphNodeLookup,
) {
  const defByGraphId = new Map<string, SymbolDefinition | null>();
  const defById = new Map<string, SymbolDefinition>();
  const defsByFileAndName = new Map<string, SymbolDefinition[]>();
  unaddressableMemberDefs.clear();

  function record(file: string, def: SymbolDefinition) {
    const graphId = resolveDefGraphId(file, def, nodeLookup);
    if (graphId === undefined) return;
    // A template and its injected class name share a definition ID.
    // Different declarations claiming the same graph node are ambiguous.
    const existing = defByGraphId.get(graphId);
    if (existing === undefined) defByGraphId.set(graphId, def);
    else if (existing?.nodeId !== def.nodeId) defByGraphId.set(graphId, null);
    if (defById.has(def.nodeId)) return;
    defById.set(def.nodeId, def);
    const names = new Set([simpleName(def), definitionQualifiedName(def)]);
    for (const name of names) {
      if (name === '') continue;
      const key = `${file}\0${name}`;
      const bucket = defsByFileAndName.get(key);
      if (bucket === undefined) defsByFileAndName.set(key, [def]);
      else bucket.push(def);
    }
  }

  for (const parsed of parsedFiles) {
    recordMemberTargetCollisions(parsed, graph, nodeLookup);
    for (const def of parsed.localDefs) {
      if (isClassLike(def.type)) record(parsed.filePath, def);
    }
  }
  return { defByGraphId, defById, defsByFileAndName };
}

function populateResolvedHierarchy(
  graph: KnowledgeGraph,
  parsedFiles: readonly ParsedFile[],
  nodeLookup: GraphNodeLookup,
): void {
  const classes = indexHierarchyClasses(graph, parsedFiles, nodeLookup);
  const { defByGraphId, defById } = classes;

  const parents = new Map<string, string[]>();
  for (const rel of graph.iterRelationshipsByType('EXTENDS')) {
    const child = defByGraphId.get(rel.sourceId);
    const parent = defByGraphId.get(rel.targetId);
    if (!child || !parent) continue;
    const bucket = parents.get(child.nodeId);
    if (bucket === undefined) parents.set(child.nodeId, [parent.nodeId]);
    else bucket.push(parent.nodeId);
  }
  directParentsByDefId = parents;
  ancestorsByDefId = buildAncestorClosure(parents);
  indexConversionClasses(defById.values(), cppInlineNamespaceNames(parsedFiles));
  indexConversionAliases(parsedFiles);
  indexNamespacePaths(parsedFiles);
  indexCppWorkspaceTypes(parsedFiles);
  inheritedConstructorBases.clear();
  indexSpecializations(defById.values());
  indexBaseNames(defById);
  inheritedLookupCache = new Map();

  attachHierarchyAccess(parsedFiles, classes);
}

function indexSpecializations(definitions: Iterable<SymbolDefinition>): void {
  classSpecializations.clear();
  for (const def of definitions) {
    if (!def.templateArguments || def.typeParameters?.length) continue;
    for (const name of conversionSpellings(def)) {
      const known = classSpecializations.get(name);
      if (known) known.push(def);
      else classSpecializations.set(name, [def]);
    }
  }
}

function indexBaseNames(defById: ReadonlyMap<string, SymbolDefinition>): void {
  possibleBaseNames.clear();
  selfDerivedClasses.clear();
  for (const [id, ancestors] of ancestorsByDefId) {
    const child = defById.get(id)!;
    const paths = Array.from(ancestors, (base) => definitionQualifiedName(defById.get(base)!));
    if (paths.includes(definitionQualifiedName(child))) recordSelfDerivedClass(child);
    for (const name of conversionSpellings(child)) {
      const bases = possibleBaseNames.get(name) ?? new Set<string>();
      for (const path of paths) bases.add(path.replaceAll('.', '::'));
      possibleBaseNames.set(name, bases);
    }
  }
}

/** A friend declaration names one exact class. The conversion index also
 * stores short names and can conflate ::Auditor with Other::Auditor. */
function indexClassFriends(
  hosts: ReadonlyMap<string, readonly SymbolDefinition[]>,
  classes: Iterable<SymbolDefinition>,
): void {
  if (!hosts.size) return;
  const targets = new Map<string, FriendFiles>();
  for (const def of classes) {
    const name = definitionQualifiedName(def);
    if (!hosts.has(name)) continue;
    const files = targets.get(name) ?? new Map<string, string | null>();
    files.set(def.filePath, files.has(def.filePath) ? null : def.nodeId);
    targets.set(name, files);
  }
  for (const [name, owners] of hosts) {
    const files = targets.get(name);
    if (files) pendingClassFriends.push({ hosts: owners, targets: files });
  }
}

function attachHierarchyAccess(
  parsedFiles: readonly ParsedFile[],
  { defById, defsByFileAndName }: ReturnType<typeof indexHierarchyClasses>,
): void {
  classFriendPairs.clear();
  memberFriendClasses.clear();
  pendingClassFriends.length = 0;
  const exactHosts = new Map<string, SymbolDefinition[]>();
  const nextVirtualEdges = new Set<string>();
  pendingMemberUsings.length = 0;
  memberUsingsByDefId = new Map();
  templateUsingNames.clear();

  function addBase(child: SymbolDefinition, edge: CapturedBaseEdge) {
    const alias = cppBaseAlias(child, edge);
    const parent = findCapturedParent(
      directParentsByDefId.get(child.nodeId) ?? [],
      edge.baseName,
      edge.baseQualifiedName,
      defById,
      alias?.id,
    );
    const links = conversionParents.get(child.nodeId) ?? [];
    links.push({
      id: parent?.nodeId,
      primary: alias?.primary,
      templateArguments: alias ? templateArgumentList(alias.typeArguments) : edge.templateArguments,
      enclosingArguments: alias?.inSpecialization ? undefined : edge.enclosingArguments,
      isVirtual: edge.isVirtual === true,
      isPublic: edge.isPublic === true,
      isProtected: edge.isProtected,
      sharesOwner: !!child.ownerId && child.ownerId === parent?.ownerId,
    });
    conversionParents.set(child.nodeId, links);
    if (parent && edge.isVirtual === true)
      nextVirtualEdges.add(`${child.nodeId}\0${parent.nodeId}`);
  }

  // The hierarchy has no edge from Tag to itself for Tag<N> : Tag<N - 1>, and a
  // specialization has the name of its primary template.
  function addSelfBase(file: string, edge: CapturedBaseEdge) {
    if (edge.baseName !== edge.childName) return;
    const path = edge.childQualifiedName ?? edge.childName;
    const spelling = edge.childArguments?.join();
    for (const def of defsByFileAndName.get(`${file}\0${path}`) ?? []) {
      if (
        definitionQualifiedName(def) === path &&
        def.templateArguments?.join() === spelling &&
        matchesCapturedBase(def, edge.baseName, edge.baseQualifiedName)
      )
        recordSelfDerivedClass(def, [edge]);
    }
  }

  // Resolve same-file declarations from the hierarchy's existing index.
  // Only cross-file friends need to wait for include resolution.
  function attachExactFriend(file: string, name: string, hosts: readonly SymbolDefinition[]) {
    const local = defsByFileAndName
      .get(`${file}\0${name}`)
      ?.filter((def) => definitionQualifiedName(def) === name);
    if (local?.length) {
      if (local.length === 1) {
        for (const host of hosts) classFriendPairs.add(`${host.nodeId}\0${local[0].nodeId}`);
      }
      return;
    }
    const bucket = exactHosts.get(name);
    if (bucket) bucket.push(...hosts);
    else exactHosts.set(name, [...hosts]);
  }

  function attachClassFriends(file: string, friends: readonly CapturedClassFriend[]) {
    for (const friend of friends) {
      const hosts = matchingChildren(
        file,
        friend.childName,
        friend.childQualifiedName,
        defsByFileAndName,
      );
      if (friend.relative) {
        for (const host of hosts)
          pendingClassFriends.push({ host, spelling: friend.target, member: friend.member });
        continue;
      }
      attachExactFriend(file, friend.target.replaceAll('::', '.'), hosts);
    }
  }

  for (const { filePath } of parsedFiles) {
    const captured = capturedByFile.get(filePath);
    if (!captured) continue;
    const children = (item: CapturedBaseEdge | CapturedMemberUsing) =>
      matchingChildren(filePath, item.childName, item.childQualifiedName, defsByFileAndName);
    for (const edge of captured.baseEdges) {
      for (const child of children(edge)) addBase(child, edge);
      addSelfBase(filePath, edge);
    }
    for (const declaration of captured.memberUsings) {
      for (const child of children(declaration)) pendingMemberUsings.push({ child, declaration });
    }
    if (captured.classFriends) attachClassFriends(filePath, captured.classFriends);
  }
  indexClassFriends(exactHosts, defById.values());
  virtualEdges = nextVirtualEdges;
}

/** In D : A { using B::read; }, B is looked up in D, independently of
 * how the base was spelled. Type scopes become available after the MRO. */
export function bindCppMemberUsings(
  scopes: ScopeResolutionIndexes,
  resolve: (
    child: SymbolDefinition,
    declaration: CapturedMemberUsing,
  ) => BaseAlias | null | undefined,
) {
  if (!pendingMemberUsings.length) return;
  const nextUsings = new Map<string, ResolvedMemberUsing[]>();
  for (const { child, declaration } of pendingMemberUsings) {
    const alias = resolve(child, declaration);
    if (alias === null) continue;
    const entry = resolveMemberUsing(child, declaration, scopes.defs.byId, alias);
    if (!entry) continue;
    if (entry.templateArguments) templateUsingNames.add(entry.memberName);
    const bucket = nextUsings.get(child.nodeId);
    if (bucket === undefined) nextUsings.set(child.nodeId, [entry]);
    else bucket.push(entry);
  }
  pendingMemberUsings.length = 0;
  memberUsingsByDefId = nextUsings;
}

/** Inheriting constructors requires a direct base. Other members may be
 * named through any unambiguous base of this class. */
function resolveMemberUsing(
  child: SymbolDefinition,
  {
    baseName,
    baseQualifiedName,
    memberName,
    templateArguments,
    enclosingArguments,
    visibility,
  }: CapturedMemberUsing,
  defById: ReadonlyMap<string, SymbolDefinition>,
  alias?: BaseAlias,
) {
  const constructor = memberName === baseName;
  const candidates = constructor ? directParentsByDefId : ancestorsByDefId;
  const parents = candidates.get(child.nodeId) ?? [];
  // The hierarchy keeps the primary template if it cannot place a specialization.
  const base =
    (alias && findCapturedParent(parents, baseName, baseQualifiedName, defById, alias.id)) ??
    findCapturedParent(parents, baseName, baseQualifiedName, defById);
  if (!base) return;
  if (constructor) {
    for (const name of conversionSpellings(child)) {
      const bases = inheritedConstructorBases.get(name) ?? new Set<string>();
      bases.add(definitionQualifiedName(base).replaceAll('.', '::'));
      inheritedConstructorBases.set(name, bases);
    }
  }
  return {
    baseDefId: base.nodeId,
    primary: alias?.primary,
    templateArguments: alias ? templateArgumentList(alias.typeArguments) : templateArguments,
    enclosingArguments,
    memberName,
    visibility,
  };
}

/** Qualified names of methods whose trailing ref/volatile qualifiers a graph ID can omit. */
function qualifiedNamesWithObjectQualifiers(parsed: ParsedFile): Set<string> {
  const names = new Set<string>();
  for (const def of parsed.localDefs) {
    if (def.type !== 'Method' || !def.qualifiedName) continue;
    const object = cppMethodObject(def);
    if (object?.category || object?.cv.includes('volatile')) names.add(def.qualifiedName);
  }
  return names;
}

function groupMethodsByGraphId(
  parsed: ParsedFile,
  names: ReadonlySet<string>,
  nodeLookup: GraphNodeLookup,
): Map<string, SymbolDefinition[]> {
  const groups = new Map<string, SymbolDefinition[]>();
  for (const def of parsed.localDefs) {
    if (def.type !== 'Method' || !def.qualifiedName || !names.has(def.qualifiedName)) continue;
    const id = resolveDefGraphId(parsed.filePath, def, nodeLookup);
    if (!id) continue;
    const group = groups.get(id);
    if (group) group.push(def);
    else groups.set(id, [def]);
  }
  return groups;
}

/** Mark every member of a colliding group except the one declaration the graph node represents. */
function markUnrepresentedMembers(
  graph: KnowledgeGraph,
  id: string,
  group: readonly SymbolDefinition[],
): void {
  const props = graph.getNode(id)?.properties;
  const represented = group.filter((def) => {
    const start = def.declarationRange;
    return (
      start &&
      props?.startLine === start.startLine - 1 &&
      (props.startColumn === undefined || props.startColumn === start.startCol)
    );
  });
  for (const def of group) {
    if (represented.length !== 1 || def !== represented[0]) unaddressableMemberDefs.add(def.nodeId);
  }
}

/** Some method graph IDs omit trailing ref/volatile qualifiers. A lexical
 * winner can only name that graph node if it represents the same declaration. */
function recordMemberTargetCollisions(
  parsed: ParsedFile,
  graph: KnowledgeGraph,
  nodeLookup: GraphNodeLookup,
): void {
  const names = qualifiedNamesWithObjectQualifiers(parsed);
  if (!names.size) return;
  for (const [id, group] of groupMethodsByGraphId(parsed, names, nodeLookup)) {
    if (differentObjectRequirements(group)) markUnrepresentedMembers(graph, id, group);
  }
}

function baseNames(
  childName: string,
  childQualifiedName: string,
  baseName: string,
  baseQualifiedName: string,
  absolute: boolean,
) {
  // A class can inherit from both ::Pick and Pick with different access.
  const path = absolute ? '::' + baseQualifiedName : baseQualifiedName;
  return {
    childName,
    ...(childQualifiedName !== childName ? { childQualifiedName } : {}),
    baseName,
    ...(path !== baseName ? { baseQualifiedName: path } : {}),
  };
}

function captureBaseEdges(
  baseClause: SyntaxNode,
  childName: string,
  childQualifiedName: string,
  output: CapturedBaseEdge[],
): void {
  const defaultAccess = baseClause.parent?.type === 'struct_specifier' ? 'public' : 'private';
  const childArguments = extractTemplateArguments(
    baseClause.parent?.childForFieldName('name')?.text ?? '',
  );
  let access = defaultAccess;
  let isVirtual = false;
  for (let i = 0; i < baseClause.childCount; i++) {
    const child = baseClause.child(i);
    if (!child) continue;
    switch (child.type) {
      case ',':
        access = defaultAccess;
        isVirtual = false;
        break;
      case 'virtual':
        isVirtual = true;
        break;
      case 'access_specifier':
        access = child.text;
        break;
      case 'type_identifier':
      case 'template_type':
      case 'qualified_identifier': {
        const parts = splitQualifiedSegments(child.text);
        const baseQualifiedName = parts.map(stripTemplateSuffix).filter(Boolean).join('.');
        const baseName = baseQualifiedName.split('.').at(-1) ?? '';
        if (!baseName) break;
        output.push({
          ...baseNames(
            childName,
            childQualifiedName,
            baseName,
            baseQualifiedName,
            child.text.startsWith('::'),
          ),
          ...baseArguments(parts),
          ...(baseName === childName && childArguments && { childArguments }),
          isVirtual,
          isPublic: access === 'public',
          ...(access === 'protected' && { isProtected: true }),
        });
        break;
      }
    }
  }
}

function parseMemberUsing(
  node: SyntaxNode,
  childName: string,
  childQualifiedName: string,
): CapturedMemberUsing | undefined {
  const qualified = node.namedChildren.find((child) => child.type === 'qualified_identifier');
  if (qualified === undefined) return undefined;
  const parts = splitQualifiedSegments(qualified.text);
  if (parts.length < 2) return undefined;
  const memberName = stripTemplateSuffix(parts.at(-1) ?? '');
  const baseParts = parts.slice(0, -1).map(stripTemplateSuffix).filter(Boolean);
  const baseName = baseParts.at(-1) ?? '';
  const baseQualifiedName = baseParts.join('.');
  if (baseName === '' || memberName === '') return undefined;
  const visibility = extractCppVisibility(node);
  return {
    position: { startLine: node.startPosition.row + 1, startCol: node.startPosition.column },
    ...baseNames(
      childName,
      childQualifiedName,
      baseName,
      baseQualifiedName,
      qualified.text.startsWith('::'),
    ),
    ...baseArguments(parts.slice(0, -1)),
    memberName,
    ...(visibility === 'private' || visibility === 'protected' ? { visibility } : {}),
  };
}

function classNameOf(node: SyntaxNode): string {
  const name = node.childForFieldName?.('name');
  return name === null || name === undefined ? '' : trailingIdentifier(name.text);
}

// Reopenings of an unnamed namespace in this file share one lexical scope,
// distinct from the enclosing scope even though lookup exposes both.
function classQualifiedNameOf(node: SyntaxNode, lexical = false): string {
  const parts = lexical
    ? splitQualifiedSegments(node.childForFieldName('name')?.text ?? '')
    : [classNameOf(node)];
  let current = node.parent;
  while (current !== null) {
    if (
      current.type === 'class_specifier' ||
      current.type === 'struct_specifier' ||
      current.type === 'union_specifier'
    ) {
      parts.unshift(
        lexical ? (current.childForFieldName('name')?.text ?? '(anonymous)') : classNameOf(current),
      );
    } else if (current.type === 'namespace_definition') {
      const name = current.childForFieldName?.('name');
      if (name) {
        parts.unshift(
          ...splitQualifiedSegments(name.text).map(stripTemplateSuffix).filter(Boolean),
        );
      } else if (lexical) parts.unshift('(anonymous)');
    }
    current = current.parent;
  }
  return parts.filter(Boolean).join('.');
}

function directChildOfType(node: SyntaxNode, type: string): SyntaxNode | null {
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child?.type === type) return child;
  }
  return null;
}

function trailingIdentifier(value: string): string {
  return stripTemplateSuffix(splitQualifiedSegments(value).at(-1) ?? '');
}

function qualifiedTypeName(value: string): string {
  return splitQualifiedSegments(value).map(stripTemplateSuffix).filter(Boolean).join('.');
}

function enclosingLists(parts: readonly string[]): string[] | undefined {
  let lists: string[] | undefined;
  for (let i = 0; i < parts.length - 1; i++) {
    const list = templateArgumentsOf(parts[i]);
    if (list) {
      lists ??= [];
      lists.push(list);
    }
  }
  return lists;
}

function baseArguments(parts: readonly string[]) {
  const templateArguments = templateArgumentsOf(parts.at(-1) ?? '');
  const enclosingArguments = enclosingLists(parts);
  return {
    ...(templateArguments && { templateArguments }),
    ...(enclosingArguments && { enclosingArguments }),
  };
}

// Resolve the class using its qualified name, then compare each written
// argument list at the declaration and call sites.
export function cppNestedTemplatePath(path: string) {
  const first = path.indexOf('<');
  if (first < 0 || !path.includes('::', first)) return;
  const parts = splitQualifiedSegments(path);
  const enclosingArguments = enclosingLists(parts);
  if (!enclosingArguments) return;
  const last = parts.length - 1;
  const name = parts.map((part, i) => (i === last ? part : stripTemplateSuffix(part))).join('::');
  return { name: path.startsWith('::') ? '::' + name : name, enclosingArguments };
}

export function splitQualifiedSegments(value: string): string[] {
  if (!value.includes('::')) return [value.trim()];
  if (!value.includes('<'))
    return value
      .split('::')
      .map((part) => part.trim())
      .filter(Boolean);
  const parts: string[] = [];
  let angleDepth = 0;
  let segmentStart = 0;
  for (const i of syntaxOffsets(value)) {
    const char = value[i];
    if (char === '<') angleDepth++;
    else if (char === '>' && angleDepth > 0) angleDepth--;
    else if (char === ':' && value[i + 1] === ':' && angleDepth === 0) {
      const segment = value.slice(segmentStart, i).trim();
      if (segment !== '') parts.push(segment);
      segmentStart = i + 2;
    }
  }
  const tail = value.slice(segmentStart).trim();
  if (tail !== '') parts.push(tail);
  return parts;
}

function stripTemplateSuffix(value: string): string {
  const templateStart = value.indexOf('<');
  return (templateStart >= 0 ? value.slice(0, templateStart) : value).trim();
}

function simpleName(def: SymbolDefinition): string {
  return def.qualifiedName?.split('.').at(-1) ?? '';
}

export function definitionQualifiedName(def: SymbolDefinition): string {
  const name = def.qualifiedName ?? '';
  if (name === '' || def.namespacePrefix === undefined || def.namespacePrefix === '') return name;
  return name.startsWith(`${def.namespacePrefix}.`) ? name : `${def.namespacePrefix}.${name}`;
}

function matchingChildren(
  filePath: string,
  childName: string,
  childQualifiedName: string | undefined,
  defsByFileAndName: ReadonlyMap<string, readonly SymbolDefinition[]>,
): readonly SymbolDefinition[] {
  if (childQualifiedName !== undefined) {
    const qualified = defsByFileAndName.get(`${filePath}\0${childQualifiedName}`) ?? [];
    if (qualified.length > 0) return qualified;
  }
  const simple = defsByFileAndName.get(`${filePath}\0${childName}`) ?? [];
  if (simple.length <= 1) return simple;
  // A namespace can contain a different class with the same simple name.
  if (childQualifiedName !== undefined) return [];
  const global = simple.filter((def) => definitionQualifiedName(def) === childName);
  return global.length === 1 ? global : [];
}

function matchesCapturedBase(
  definition: SymbolDefinition,
  baseName: string,
  baseQualifiedName: string | undefined,
) {
  if (baseQualifiedName === undefined) return simpleName(definition) === baseName;
  const name = definitionQualifiedName(definition);
  if (baseQualifiedName.startsWith('::')) return name === baseQualifiedName.slice(2);
  return name === baseQualifiedName || name.endsWith(`.${baseQualifiedName}`);
}

function findCapturedParent(
  parentIds: Iterable<string>,
  baseName: string,
  baseQualifiedName: string | undefined,
  defById: ReadonlyMap<string, SymbolDefinition>,
  aliasId?: string,
): SymbolDefinition | undefined {
  let match: SymbolDefinition | undefined;
  for (const id of parentIds) {
    if (aliasId) {
      if (id === aliasId) return defById.get(id);
      continue;
    }
    const definition = defById.get(id);
    if (!definition || !matchesCapturedBase(definition, baseName, baseQualifiedName)) continue;
    if (match) return;
    match = definition;
  }
  return match;
}

function buildAncestorClosure(
  parents: ReadonlyMap<string, readonly string[]>,
): Map<string, ReadonlySet<string>> {
  const closure = new Map<string, ReadonlySet<string>>();
  const visiting = new Set<string>();

  const ancestorsOf = (defId: string): ReadonlySet<string> => {
    const cached = closure.get(defId);
    if (cached !== undefined) return cached;
    if (visiting.has(defId)) return new Set();
    visiting.add(defId);
    const ancestors = new Set<string>();
    for (const parent of parents.get(defId) ?? []) {
      ancestors.add(parent);
      for (const ancestor of ancestorsOf(parent)) ancestors.add(ancestor);
    }
    visiting.delete(defId);
    closure.set(defId, ancestors);
    return ancestors;
  };

  for (const defId of parents.keys()) ancestorsOf(defId);
  return closure;
}

function isAncestor(ancestorDefId: string, descendantDefId: string): boolean {
  return ancestorsByDefId.get(descendantDefId)?.has(ancestorDefId) === true;
}
