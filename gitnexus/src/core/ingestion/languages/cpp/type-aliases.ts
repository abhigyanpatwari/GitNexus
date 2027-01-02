import type {
  BindingRef,
  DefId,
  ParsedFile,
  Range,
  ReferenceSite,
  Scope,
  ScopeId,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import type { DefinitionNamespaces } from '../../scope-resolution/utils/definition-id.js';
import {
  bindsTypeParameter,
  findReceiverTypeBinding,
  findEnclosingClassDef,
  isClassLike,
  lookupNameClaim,
  resolveInheritanceBaseInScope,
} from '../../scope-resolution/scope/walkers.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import {
  parameterDelimiters,
  syntaxOffsets,
  withoutTypeComments,
} from '../../utils/type-parameters.js';
import { MAX_CPP_TEMPLATE_ARG_LENGTH, normalizeCppTemplateArgType } from './arity-metadata.js';
import { cppArrowOperators, selectCppArrowOperator } from './arrow-operators.js';
import { isCppAnonymousNamespaceScope } from './file-local-linkage.js';
import {
  combineCppCv,
  cppArrowObject,
  cppAliasAccess,
  cppCallObject,
  cppFieldAccess,
  type CppFieldAccess,
  cppReceiverUsesArrow,
  cppMethodObject,
  recordCppAliasObject,
  type CppImplicitObject,
} from './implicit-object.js';
import {
  cppHeaderVisibleBefore,
  cppIncludeClosure,
  createIncludeClosure,
} from './include-closure.js';
import { splitCppObjectCv, withoutCppReference } from './type-qualifiers.js';
import type { CppDeduction } from './constraint-filter.js';
import { cppConversionRank } from './conversion-rank.js';
import { isCppInlineNamespaceScope, splitCppQualifiedCallee } from './inline-namespaces.js';
import { cppFactoryCall, cppQualifiedResultAt } from './qualified-namespace-call.js';
import {
  CPP_FUNDAMENTAL_POINTEE,
  CPP_VALUE_ARGUMENT_PREFIX,
  cppStandardFactory,
  cppStandardFactoryElement,
  cppStandardWrapper,
  normalizeCppTypeName,
} from './interpret.js';
import { characterId, splitIntegerArgument, type CppParameterKind } from './integer-literal.js';
import {
  aliasArgumentCount,
  baseArguments,
  cppDependentReturnType,
  cppPathWithoutArguments,
  cppTemplateTokens,
  mentionsBaseParameter,
  type CppArgumentCategory,
  type CppParameterSlot,
} from './template-parameters.js';
import {
  argumentTerms,
  registerPositionalClass,
  sameDeducedType,
  sameTemplateArguments,
  specializedBase,
  unreadSpecializations,
  templateArgumentKeys,
  type Origin,
  type ArgumentRole,
  type ArgumentShapes,
  type BoundTemplate,
  type CppArgumentSite,
  type MemberRole,
  type ResolveArgument,
} from './base-template-arguments.js';
import {
  canonicalCppTypeTerm,
  matchCppTemplateSpecializations,
  parseCppTypeTerm,
  type CppTypeTerm,
} from './template-specialization.js';
import { cppReturnTypeIdentity, type CppReturnIdentity } from './return-type-terms.js';
import { substituteBindingsInRawType } from './ctad.js';
import {
  classParameterSlots,
  explicitSignature,
  bindCppClassFriends,
  bindCppNestedConversions,
  bindCppMemberUsings,
  type CppAccessContext,
  type CppExplicitSite,
  type QualifiedBaseTemplate,
  cppCanNameInheritedAlias,
  cppConstantArgument,
  cppConstantTypeName,
  cppHasNestedConversions,
  cppHasQualifiedFriends,
  cppNeedsTemplateLookup,
  cppHasMemberFriends,
  cppClassGrantsFriendship,
  cppInheritedTypeDeclarations,
  cppMatchesClassTemplate,
  cppNamesConstant,
  cppNestedTemplatePath,
  cppTemplateFacts,
  cppTypeNameAt,
  addCppForwardDefaults,
  cppWrittenBases,
  definitionQualifiedName,
  recordCppBaseAlias,
  splitQualifiedSegments,
} from './member-lookup.js';
import {
  CPP_UNNAMED_NAMESPACE as ANONYMOUS,
  cppClassScopeId,
  cppDirectiveScope,
  cppNamespaceAliasesAt,
  cppNamespaceDirectives,
  cppNamespaceUsingFunctions,
  type CppNamespaceDirective,
  cppNamespaceName,
  populateCppUsingBindings,
  usingDeclarations,
} from './using-bindings.js';
import { setCppTypeLookup } from './workspace-types.js';

type Position = Pick<Range, 'startLine' | 'startCol'>;
type Lookup = SymbolDefinition | null | undefined;
// A namespace has one logical path, possibly spread across many scopes.
type Qualifier = Lookup | ForwardTag | string;
const TYPE_NAME = /^(?:::)?[A-Za-z_]\w*(?:(?:::|\.)[A-Za-z_]\w*)*$/;
const GLOBAL_TYPE = /^(?:(?:const|volatile)\s+)*::/;
// In T* const& the qualifiers follow the pointer. They do not qualify T.
const POINTER_SUFFIX = /\*(?:\s*(?:const|volatile)){0,2}\s*&{0,2}$/;

interface DeclarationPoint {
  readonly file: string;
  readonly at?: Position;
}

interface NamespaceOpening extends DeclarationPoint {
  readonly target: string | null;
}

interface NamespaceFunction extends DeclarationPoint {
  readonly def: SymbolDefinition;
}

interface Candidates<T> {
  readonly all: T[];
  byFile?: Map<string, T[]>;
}

interface NamespaceOpenings extends Candidates<NamespaceOpening> {
  multipleTargets?: boolean;
  /** Each inline opening must be visible in the caller's translation unit. */
  inlineChildren?: Map<string, Candidates<DeclarationPoint>>;
}

/** A tag can establish the type before its definition is visible. Cache
 * its namespace bucket across callers, never another file's completion. */
interface ForwardTag {
  readonly tag: string;
  readonly declarations: Candidates<ScopeId>;
}

interface AliasArity {
  readonly required: number;
  readonly total: number;
  readonly kinds: readonly CppParameterKind[];
  /** Only cache spellings whose argument kinds are independent of lookup. */
  lastValid?: string;
}

type Indirection = 'pointer' | 'lvalue-ref' | 'rvalue-ref';

/** The body of template<> struct Outer<int>::Inner has a scope but no class
 * definition. A definition with parameters covers every instance of one
 * template, so it has no single name to compare. */
interface SpecializedMember extends DeclarationPoint {
  readonly name?: string;
  readonly template?: string;
  readonly from: ScopeId;
  readonly body: ScopeId;
}

interface AliasIndex {
  readonly scopes: ScopeResolutionIndexes;
  readonly names: Set<string>;
  readonly aliasFields: Set<string>;
  readonly declaredIn: Map<DefId, ScopeId>;
  readonly corrected: Map<ScopeId, Map<string, readonly BindingRef[]>>;
  readonly paths: Map<ScopeId, string>;
  readonly forwards: Map<string, Candidates<DeclarationPoint>>;
  readonly qualifiers: Map<DefId, CppImplicitObject['cv']>;
  readonly indirections: Map<DefId, Indirection>;
  readonly templateArities: Map<DefId, AliasArity>;
  readonly specializations: Map<
    string,
    Candidates<
      DeclarationPoint & {
        readonly id?: DefId;
        readonly args?: readonly string[];
      }
    >
  >;
  /** Specialized nested classes by their own name. The rest of the path can be
   * written through an alias or omit an inline namespace. */
  readonly specializedMembers: Map<string, Candidates<SpecializedMember>>;
  /** Keep the declaration that supplied the arguments through alias chains. */
  readonly templateAliases: Map<DefId, SymbolDefinition>;
  readonly namespaces: Map<string, NamespaceOpenings>;
  readonly namespaceAliasNames: Set<string>;
  readonly namespaceFunctions: Map<string, Candidates<NamespaceFunction>>;
  readonly directives: Map<string, Candidates<CppNamespaceDirective>>;
  readonly anonymousParents: Set<string>;
  readonly members: Map<string, Candidates<ScopeId>>;
  /** Variables and enumerators, only collected for enclosing arguments. */
  readonly constants?: Map<string, Candidates<ScopeId>>;
  readonly targets: Map<DefId, DefId | ForwardTag | null>;
  readonly includedAt: Map<string, Candidates<DeclarationPoint>>;
  readonly visibleFrom: Map<string, Map<string, number>>;
  readonly units: Map<string, AliasIndex>;
  readonly unit?: string;
}

const byPass = new WeakMap<ScopeResolutionIndexes, AliasIndex>();

function isAlias(def: SymbolDefinition): boolean {
  return (
    def.type === 'Typedef' ||
    def.type === 'TypeAlias' ||
    (def.declaredType !== undefined &&
      (def.type === 'Struct' || def.type === 'Union' || def.type === 'Class'))
  );
}

function key(path: string, name: string): string {
  return path === '' ? name : path + '.' + name;
}

function addScope<T>(table: Map<string, Candidates<T>>, name: string, id: T): void {
  const bucket = table.get(name)?.all;
  if (!bucket) table.set(name, { all: [id] });
  else if (bucket.at(-1) !== id) bucket.push(id);
}

/** Tree-sitter end positions are exclusive. At the exact boundary in
 * `namespace n {}using A = T;`, range lookup can assign A to n. Correct
 * only those binding buckets in this pass, leaving cached scopes intact. */
function aliasScope(
  scope: Scope,
  name: string,
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
  corrected: Map<ScopeId, Map<string, readonly BindingRef[]>>,
): ScopeId {
  const at = def.declarationRange;
  if (!at) return scope.id;
  let owner = scope;
  while (
    owner.parent &&
    owner.range.endLine === at.startLine &&
    owner.range.endCol === at.startCol
  ) {
    const parent = scopes.scopeTree.getScope(owner.parent);
    if (!parent) break;
    owner = parent;
  }
  if (owner === scope) return scope.id;
  const from = corrected.get(scope.id) ?? new Map(scope.bindings);
  const to = corrected.get(owner.id) ?? new Map(owner.bindings);
  const refs = from.get(name) ?? [];
  const ref = refs.find((entry) => entry.def.nodeId === def.nodeId);
  if (!ref) return scope.id;
  from.set(
    name,
    refs.filter((entry) => entry !== ref),
  );
  to.set(name, [...(to.get(name) ?? []), ref]);
  corrected.set(scope.id, from);
  corrected.set(owner.id, to);
  return owner.id;
}

function createAliasIndex(scopes: ScopeResolutionIndexes, withConstants: boolean): AliasIndex {
  return {
    scopes,
    ...(withConstants && { constants: new Map() }),
    names: new Set(),
    aliasFields: new Set(),
    declaredIn: new Map(),
    corrected: new Map(),
    paths: new Map(),
    namespaces: new Map(),
    namespaceAliasNames: new Set(),
    namespaceFunctions: new Map(),
    directives: new Map(),
    anonymousParents: new Set(),
    forwards: new Map(),
    templateArities: new Map(),
    specializations: new Map(),
    specializedMembers: new Map(),
    templateAliases: new Map(),
    qualifiers: new Map(),
    indirections: new Map(),
    members: new Map(),
    targets: new Map(),
    includedAt: new Map(),
    visibleFrom: new Map(),
    units: new Map(),
  };
}

/** Declarations and include edges are shared. An alias in a header can
 * pick up a different target, cv or indirection from each including file.
 * A call in a shared header still requires agreement across its includers. */
function indexForTranslationUnit(index: AliasIndex, file: string): AliasIndex {
  if (!index.includedAt.size || index.includedAt.has(file)) return index;
  let local = index.units.get(file);
  if (!local) {
    local = {
      ...index,
      unit: file,
      targets: new Map(),
      templateAliases: new Map(),
      qualifiers: new Map(),
      indirections: new Map(),
    };
    index.units.set(file, local);
  }
  return local;
}

function templateArityOf(def: SymbolDefinition): AliasArity | undefined {
  const fact = def.declarationRange && cppTypeNameAt(def.filePath, def.declarationRange);
  if (!fact?.templateArity || !fact.parameterKinds) return;
  return {
    kinds: fact.parameterKinds,
    total: fact.templateArity,
    required: fact.requiredTemplateArity ?? fact.templateArity,
  };
}

function indexNamespaceQualifiers(scope: Scope, index: AliasIndex) {
  // A C++17 namespace a::b has one scope and no standalone declaration
  // for b. Route calls naming b through the same path lookup as aliases.
  if (scope.kind === 'Namespace') {
    const path = cppNamespaceName(scope);
    // A visible namespace named std can also be reached through a using-directive.
    if (path === 'std' || path?.includes('.'))
      index.namespaceAliasNames.add(path.slice(path.lastIndexOf('.') + 1));
  }
  for (const name of cppNamespaceAliasesAt(index.scopes, scope.id)?.keys() ?? []) {
    index.namespaceAliasNames.add(name.slice(name.lastIndexOf('.') + 1));
  }
}

// Named constants, fixed slots in Pair<T, Tag> and concrete template return types
// use aliases visible at the function declaration.
function needsDeclarationScope(def: SymbolDefinition, index: AliasIndex) {
  return (
    (index.constants && cppConstantTypeName(def)) ||
    (def.type === 'Function' && def.templateConstraints && def.returnType) ||
    def.parameterTypeClasses?.some((param) => (param.templateArguments?.length ?? 0) > 1)
  );
}

function indexFileAliases(file: ParsedFile, index: AliasIndex): void {
  for (const scope of file.scopes) {
    indexNamespaceQualifiers(scope, index);
    for (const def of scope.ownedDefs) {
      if (needsDeclarationScope(def, index)) index.declaredIn.set(def.nodeId, scope.id);
      if (!isAlias(def) || !def.qualifiedName) continue;
      const name = def.qualifiedName.slice(def.qualifiedName.lastIndexOf('.') + 1);
      const owner = aliasScope(scope, name, def, index.scopes, index.corrected);
      index.declaredIn.set(def.nodeId, owner);
      index.names.add(name);
      if (isClassLike(def.type)) continue;
      const arity = templateArityOf(def);
      if (arity) index.templateArities.set(def.nodeId, arity);
    }
  }
}

/** A nested-namespace specifier opens each component on its canonical path. */
function openNamespace(scope: Scope, parentPath: string, index: AliasIndex): string | undefined {
  const name = cppNamespaceName(scope);
  if (!name) {
    if (!isCppAnonymousNamespaceScope(scope.id)) return;
    index.anonymousParents.add(parentPath);
    return key(parentPath, ANONYMOUS);
  }
  let suffix = '';
  for (const part of name.split('.')) {
    suffix = key(suffix, part);
    const target = key(parentPath, suffix);
    addScope(index.namespaces, target, { file: scope.filePath, at: scope.range, target });
  }
  return key(parentPath, name);
}

/** Named using-declarations introduce members here. Directives are
 * followed only when this namespace has no visible member. */
function indexNamespaceFunctions(
  index: AliasIndex,
  file: string,
  name: string,
  refs: readonly BindingRef[],
  imported: boolean,
): void {
  for (const ref of refs) {
    const { def } = ref;
    if (def.type !== 'Function' || def.ownerId) continue;
    if (imported ? cppDirectiveScope(ref) !== undefined : ref.origin !== 'local') continue;
    addScope(index.namespaceFunctions, name, {
      file,
      at: imported ? ref.availableFrom : def.declarationRange,
      def,
    });
  }
}

function indexNamespaceName(
  index: AliasIndex,
  name: string,
  refs: readonly BindingRef[],
  scope: ScopeId,
): void {
  if (refs.some(({ def }) => isAlias(def) || isClassLike(def.type)))
    addScope(index.members, name, scope);
  if (index.constants && refs.some(({ def }) => cppNamesConstant(def)))
    addScope(index.constants, name, scope);
}

function indexNamespaceMembers(scope: Scope, path: string, index: AliasIndex): void {
  for (const [name, alias] of cppNamespaceAliasesAt(index.scopes, scope.id) ?? []) {
    addScope(index.namespaces, key(path, name), {
      file: scope.filePath,
      at: alias.availableFrom,
      target: alias.target,
    });
  }
  const imports = index.scopes.bindingAugmentations.get(scope.id);
  const collectFunctions = index.namespaceAliasNames.size > 0 && scope.kind === 'Namespace';
  for (const bindings of [index.corrected.get(scope.id) ?? scope.bindings, imports]) {
    if (!bindings) continue;
    for (const [name, refs] of bindings) {
      if (collectFunctions) {
        indexNamespaceFunctions(index, scope.filePath, key(path, name), refs, bindings === imports);
      }
      indexNamespaceName(index, key(path, name), refs, scope.id);
    }
  }
}

function indexNamespace(scope: Scope, index: AliasIndex): void {
  let path = scope.parent === null ? '' : (index.paths.get(scope.parent) ?? '');
  if (scope.kind === 'Namespace') {
    const opened = openNamespace(scope, path, index);
    if (opened === undefined) return;
    if (isCppInlineNamespaceScope(scope.id)) {
      // The global namespace has no explicit opening.
      const parent: NamespaceOpenings = index.namespaces.get(path) ?? { all: [] };
      parent.inlineChildren ??= new Map();
      addScope(parent.inlineChildren, opened, { file: scope.filePath, at: scope.range });
      index.namespaces.set(path, parent);
    }
    path = opened;
  } else {
    index.scopes.imports.forEachTarget(scope.id, (target, edge) => {
      if (edge.linkStatus === 'unresolved') return;
      // A forwarding header need not declare any aliases of its own.
      addScope(index.includedAt, target, { file: scope.filePath, at: edge.atRange });
    });
  }
  index.paths.set(scope.id, path);
  indexNamespaceMembers(scope, path, index);
}

function indexNamespaceDirectives(index: AliasIndex) {
  for (const directive of cppNamespaceDirectives(index.scopes)) {
    // Namespace reopenings share a path. A block directive stays lexical.
    addScope(index.directives, index.paths.get(directive.owner) ?? directive.owner, directive);
  }
  for (const { owner, name, file, at, def } of cppNamespaceUsingFunctions(index.scopes)) {
    const path = index.paths.get(owner);
    if (path !== undefined) addScope(index.namespaceFunctions, key(path, name), { file, at, def });
  }
}

/** Copying every member into each inline ancestor takes quadratic space on
 * a chain with one function per level. Walk the visible child links once
 * per lookup and use the same group for direct names and directives. */
function inlineNamespaces(path: string, use: Use): readonly string[] {
  const { namespaces } = use.index;
  if (!namespaces.get(path)?.inlineChildren) return [path];
  const group = new Set([path]);
  for (const owner of group) {
    for (const [child, openings] of namespaces.get(owner)?.inlineChildren ?? []) {
      if (candidates(openings, use).some(({ file, at }) => visible(file, at, use))) {
        group.add(child);
      }
    }
  }
  return [...group];
}

function* unnamedNamespaces(owners: readonly string[], index: AliasIndex) {
  if (!index.anonymousParents.size) return;
  for (const owner of owners) {
    if (index.anonymousParents.has(owner)) yield key(owner, ANONYMOUS);
  }
}

function namespaceEntries<T>(
  owners: readonly string[],
  table: ReadonlyMap<string, Candidates<T>>,
  name?: string,
): Candidates<T> | undefined {
  if (!table.size) return;
  const bucket = (owner: string) => table.get(name === undefined ? owner : key(owner, name));
  if (owners.length === 1) return bucket(owners[0]);
  const all: T[] = [];
  for (const owner of owners) {
    for (const entry of bucket(owner)?.all ?? []) all.push(entry);
  }
  return all.length ? { all } : undefined;
}

function needsCallClassLookup(site: ReferenceSite): boolean {
  // Direct calls need the selected return type even when no alias or
  // template is present. A factory returning by value produces an rvalue.
  if (site.callForm === 'member') {
    const receiver = site.explicitReceiver?.name;
    if (receiver?.endsWith(')') && receiver.includes('::')) return true;
    if (
      site.receiverChain &&
      decodeReceiverChain(site.receiverChain)?.steps.at(-1)?.kind === 'index'
    )
      return true;
  }
  const name = site.rawQualifiedName;
  if (
    name &&
    (site.callForm === 'member' ||
      name.includes('<') ||
      name.indexOf('::') !== name.lastIndexOf('::'))
  )
    return true;
  // For make(Wrap<::Cat>{}) the global qualifier is in the supplied
  // argument, outside both the function name and the declared return type.
  return (
    site.callForm === 'free' &&
    !!site.argumentTypeClasses?.some(
      ({ base, templateArguments }) =>
        base.startsWith('::') || templateArguments?.some((arg) => /(?:^|[<,\s])::/.test(arg)),
    )
  );
}

// make<T>() has no arguments to deduce from. Only the selected declaration
// tells what a member access on its result designates.
function isNullaryFactory({ type, typeParameters, ...def }: SymbolDefinition) {
  return (
    type === 'Function' &&
    !(def.requiredParameterCount ?? def.parameterCount) &&
    !!cppDependentReturnType(
      def.returnType,
      typeParameters?.map((p) => p.name),
    )
  );
}

// Factory results need declaration lookup for ::Name and for the pointee
// of T* (including a dependent default) even without any aliases.
function needsResultLookup(type: string | undefined) {
  return (
    !!type && (GLOBAL_TYPE.test(type) || POINTER_SUFFIX.test(type) || pointeeCv(type) !== 'none')
  );
}

function needsClassLookup(file: ParsedFile, scopes: ScopeResolutionIndexes): boolean {
  return (
    file.referenceSites.some(needsCallClassLookup) ||
    file.localDefs.some(
      (def) =>
        !!def.templateArguments ||
        GLOBAL_TYPE.test(def.returnType ?? '') ||
        ((def.type === 'Function' || def.typeParameters?.length) &&
          needsResultLookup(def.returnType)) ||
        (def.typeParameters?.length && (forwardTemplate(def) || isNullaryFactory(def))) ||
        // A direct Box<int>::run(T) needs bindings even without an alias.
        (def.type === 'Method' &&
          def.ownerId &&
          def.parameterTypes?.length &&
          scopes.defs.get(def.ownerId)?.typeParameters?.length) ||
        def.typeParameters?.some((p) => needsResultLookup(p.defaultType)) ||
        (def.type === 'Method' && !def.ownerId && def.qualifiedName?.includes('.')),
    )
  );
}

/** [namespace.memdef] Search enclosing classes before introducing a tag
 * in the innermost namespace. Never continue into an outer namespace. */
function nestedFriend(name: string, host: Scope, use: Use): Lookup | ForwardTag {
  for (let scope = lookupParent(host, use); scope; scope = lookupParent(scope, use)) {
    if (scope.kind === 'Class') {
      const found = lookupAt(scope, name, use);
      if (found !== undefined) return found;
    } else {
      const path = use.index.paths.get(scope.id);
      if (path === undefined) return;
      const declarations = namespaceEntries(inlineNamespaces(path, use), use.index.members, name);
      if (declarations) return { tag: name, declarations };
      return;
    }
  }
}

function classFriendDefinition(
  host: SymbolDefinition,
  spelling: string,
  index: AliasIndex,
  member?: string,
) {
  const from = classScope(host.nodeId, index.scopes);
  if (!from) return;
  const use = { file: from.filePath, point: from.range, index, declaring: host.nodeId };
  const target =
    !member && !spelling.includes('::')
      ? nestedFriend(spelling, from, use)
      : lookupType(spelling, from, use);
  if (!target) return;
  if (!('tag' in target)) return isClassLike(target.type) ? target : undefined;
  // The friend can be defined after the declaration, even in a source
  // that includes the granting header. Complete only its original tag.
  const includes = cppIncludeClosure(index.scopes);
  return (
    uniqueTagDefinition(
      target.tag,
      target.declarations.all,
      index,
      (def) =>
        includes(def.filePath).has(from.filePath) || includes(from.filePath).has(def.filePath),
    ) ?? undefined
  );
}

function classSpecializationKey(scope: Scope, name: string, index: AliasIndex) {
  const parent = scope.parent;
  return key(parent ? (index.paths.get(parent) ?? parent) : '', name);
}

function indexSpecializedMember(
  scope: Scope,
  fact: NonNullable<ReturnType<typeof cppTypeNameAt>>,
  index: AliasIndex,
) {
  const [member, template] = fact.name.split('.').reverse();
  if (!scope.parent || !template) return;
  addScope(index.specializedMembers, member, {
    file: scope.filePath,
    at: fact,
    ...(fact.specializedMember ? { name: fact.specializedMember } : { template }),
    from: scope.parent,
    body: scope.id,
  });
}

function indexClassAliases(scope: Scope, index: AliasIndex): void {
  const fact = cppTypeNameAt(scope.filePath, scope.range);
  if (fact?.parameterSlots) {
    const owner = scope.ownedDefs.find((def) => def.ownerId === def.nodeId);
    if (owner) registerPositionalClass(index.scopes, owner, fact);
  }
  if (fact?.specialization) {
    const name = classSpecializationKey(scope, fact.name, index);
    const self = scope.ownedDefs.find((def) => def.ownerId === def.nodeId);
    addScope(index.specializations, name, {
      file: scope.filePath,
      at: fact,
      id: self?.nodeId,
      args: self?.templateArguments,
    });
    indexSpecializedMember(scope, fact, index);
  }
  if (scope.parent !== null && !scope.ownedDefs.length) {
    if (!fact || fact.specialization) return;
    // A block or class declaration hides outer tags only in that lexical scope.
    const name = key(index.paths.get(scope.parent) ?? scope.parent, fact.name);
    addScope(index.forwards, name, { file: scope.filePath, at: fact });
    return;
  }
  // Limit the additional owner lookup to fields that could have an alias type.
  if (!index.names.size || !scope.typeBindings.size) return;
  for (const [name, type] of scope.typeBindings) {
    if (index.names.has(aliasLeafName(type.rawName))) index.aliasFields.add(name);
  }
}

/** The class template that a scope declares, unless it is a specialization. */
function declaredClassTemplate(scope: Scope, index: AliasIndex) {
  if (scope.kind !== 'Class') return [];
  const fact = cppTypeNameAt(scope.filePath, scope.range);
  if (!fact?.templateArity || fact.specialization) return [];
  // A declaration without members has no definition that owns itself.
  const isSelf = (own: SymbolDefinition) => (own.ownerId ?? own.nodeId) === own.nodeId;
  const defs = scope.ownedDefs.filter((own) => isClassLike(own.type) && isSelf(own));
  const name = classSpecializationKey(scope, fact.name, index);
  return defs.slice(-1).map((def) => ({ name, def, fact }));
}

/** Combine a class template with the defaults of its declarations in other files. */
function inheritForwardDefaults(files: readonly ParsedFile[], index: AliasIndex): void {
  const forwards = new Map<string, SymbolDefinition[]>();
  const templates = files.flatMap(({ scopes }) =>
    scopes.flatMap((scope) => declaredClassTemplate(scope, index)),
  );
  const bodies = templates.filter(({ fact }) => !fact.templateForward);
  for (const { name, def, fact } of templates)
    if (fact.templateForward && fact.requiredTemplateArity !== undefined)
      forwards.set(name, [...(forwards.get(name) ?? []), def]);
  if (!forwards.size) return;
  const includes = cppIncludeClosure(index.scopes);
  for (const { name, def } of bodies) {
    const isIncluded = (forward: SymbolDefinition) => includes(def.filePath).has(forward.filePath);
    const group = forwards.get(name) ?? [];
    // Another copy of a library can declare the same class with different defaults.
    const related = group.filter(isIncluded);
    for (const forward of related.length ? related : group) {
      const facts = addCppForwardDefaults(def, forward);
      if (facts?.parameterSlots) registerPositionalClass(index.scopes, def, facts);
    }
  }
}

/** Ordinary lookup for a constraint, which only has the written name of a type. */
const findTypeAt: Parameters<typeof setCppTypeLookup>[1] = (name, { scope, at }, scopes) => {
  const index = byPass.get(scopes);
  const from = scopes.scopeTree.getScope(scope);
  if (!index || !from) return;
  const { filePath: file, range } = from;
  const use = { file, point: at ?? range, index: indexForTranslationUnit(index, file) };
  const found = lookupType(name, from, use);
  // A forward declaration does not tell what the name stands for.
  return found && ('tag' in found ? undefined : found);
};

/** Store identities rather than parsed files, which may be released before dispatch. */
/** With a specialization Reg<2>, Reg<two> depends on the value of the constant. */
function hasValueSpecialization({ localDefs }: ParsedFile): boolean {
  return localDefs.some(
    (def) =>
      isClassLike(def.type) &&
      def.templateArguments?.some((arg) => writtenTypeArgument(arg) === false),
  );
}

function indexTypeAliases(
  parsedFiles: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
  nestedConversions: boolean,
  isNeeded = false,
): AliasIndex | undefined {
  setCppTypeLookup(scopes, findTypeAt);
  const index = createAliasIndex(
    scopes,
    nestedConversions || parsedFiles.some(hasValueSpecialization),
  );
  for (const file of parsedFiles) indexFileAliases(file, index);
  if (
    !isNeeded &&
    !nestedConversions &&
    // A fixed template argument can require declaration lookup even
    // when the translation unit contains no aliases.
    !index.declaredIn.size &&
    !index.namespaceAliasNames.size &&
    !cppHasQualifiedFriends() &&
    !cppNeedsTemplateLookup() &&
    !parsedFiles.some((file) => needsClassLookup(file, scopes))
  )
    return;
  // Index only the scopes contributing each name, including reopenings.
  for (const file of parsedFiles) {
    for (const scope of file.scopes) {
      if (scope.kind === 'Namespace' || scope.kind === 'Module') {
        indexNamespace(scope, index);
      } else if (scope.kind === 'Class') {
        indexClassAliases(scope, index);
      }
    }
  }
  indexNamespaceDirectives(index);
  inheritForwardDefaults(parsedFiles, index);
  byPass.set(scopes, index);
  return index;
}

/** Also bind the types and bases that each declaration names. This happens once,
 * after the hierarchy is complete. */
export function populateCppTypeAliasScopes(
  parsedFiles: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
): void {
  const nestedConversions = cppHasNestedConversions(parsedFiles);
  const index = indexTypeAliases(parsedFiles, scopes, nestedConversions);
  if (!index) return;
  if (nestedConversions) {
    bindCppNestedConversions(
      parsedFiles,
      scopes,
      (site) => valueBindings(index, site),
      (id) => cppClassScopeId(scopes, id),
    );
  }
  bindCppMemberUsings(
    scopes,
    (child, { baseName, baseQualifiedName, templateArguments, position }) => {
      const isAlias = index.names.has(baseName);
      if (!isAlias && !templateArguments) return;
      const from = classScope(child.nodeId, scopes);
      if (!from) return;
      const name = baseQualifiedName?.replaceAll('.', '::') ?? baseName;
      const written =
        templateArguments === undefined ? undefined : baseArguments(templateArguments);
      if (written === null) return null;
      // Like a base, S<int> can name a specialization.
      const direct = isAlias ? undefined : 'specialized';
      return baseAliasTarget(name, written, from, position ?? from.range, index, direct);
    },
  );
  if (cppHasQualifiedFriends()) {
    bindCppClassFriends(
      (host, spelling, member) => classFriendDefinition(host, spelling, index, member),
      createIncludeClosure(
        (file) => index.includedAt.get(file)?.all.map((edge) => edge.file) ?? [],
      ),
    );
  }
}

function before(at: Position | undefined, point: Position): boolean {
  return (
    !at ||
    at.startLine < point.startLine ||
    (at.startLine === point.startLine && at.startCol <= point.startCol)
  );
}

interface Use {
  readonly file: string;
  readonly point: Position;
  readonly index: AliasIndex;
  /** A typedef or using name is not in scope in its own type-id. */
  readonly declaring?: DefId;
  /** A qualified call in a header may name a class supplied by every includer. */
  readonly qualifiedHeader?: boolean;
  /** Lookup before matching the arguments of a template-id. */
  readonly templateName?: boolean;
  /** Let a variable, field or enumerator hide an outer type of the same name. */
  readonly values?: boolean;
  /** Look for a variable or an enumerator instead of a type. */
  readonly constant?: boolean;
  /** Return a tag for a class that is only declared so far. */
  readonly incomplete?: boolean;
}

function isType(def: SymbolDefinition) {
  return isAlias(def) || isClassLike(def.type);
}

function groupByFile<T extends ScopeId | DeclarationPoint>(
  items: readonly T[],
  scopes: ScopeResolutionIndexes,
): Map<string, T[]> {
  const byFile = new Map<string, T[]>();
  for (const item of items) {
    const file = typeof item === 'string' ? scopes.scopeTree.getScope(item)?.filePath : item.file;
    if (file === undefined) continue;
    const group = byFile.get(file);
    if (group) group.push(item);
    else byFile.set(file, [item]);
  }
  return byFile;
}

/** Prefer the call's translation unit. For a shared header, any one
 * includer bounds the candidates that can agree across all includers.
 * Keep the full bucket if the first chain cycles. */
function candidateUnit(use: Use): string | undefined {
  const { includedAt } = use.index;
  let file = use.file;
  if ((!use.declaring && !use.qualifiedHeader) || !includedAt.has(file)) return file;
  if (use.index.unit) return use.index.unit;
  const seen = new Set<string>();
  while (!seen.has(file)) {
    const parent = includedAt.get(file)?.all[0];
    if (!parent) return file;
    seen.add(file);
    file = parent.file;
  }
}

/** Intersect common names with the existing include closure. This only
 * narrows the search. visible() still checks declaration and include order.
 * Build the file index lazily when it saves a walk of the whole bucket. */
function candidates<T extends ScopeId | DeclarationPoint>(
  bucket: Candidates<T> | undefined,
  use: Use,
): readonly T[] {
  if (!bucket) return [];
  if (bucket.all.length === 1) return bucket.all;
  const { scopes } = use.index;
  const unit = candidateUnit(use);
  if (!unit) return bucket.all;
  const files = cppIncludeClosure(scopes)(unit);
  if (files.size >= bucket.all.length || !files.has(use.file)) return bucket.all;
  bucket.byFile ??= groupByFile(bucket.all, scopes);
  if (files.size === 1) return bucket.byFile.get(use.file) ?? [];
  const matches: T[] = [];
  for (const file of files) {
    const group = bucket.byFile.get(file);
    if (group) for (const item of group) matches.push(item);
  }
  return matches;
}

/** Check each path up to its first source of the declaration. A root
 * without evidence vetoes the shared alias, and a cycle alone proves nothing.
 * Visit each forwarding header once, even in a diamond of includes. */
function suppliedByIncluders(file: string, at: Position | undefined, use: Use): boolean {
  const { includedAt, scopes, unit } = use.index;
  if (!includedAt.has(use.file)) return false;
  const active = unit && cppIncludeClosure(scopes)(unit);
  if (active && !active.has(file)) return false;
  const pending = new Set([use.file]);
  let supplied = false;
  const follow = ({ file: parent, at: include }: DeclarationPoint): boolean => {
    if (active && !active.has(parent)) return true;
    if (!include) return false;
    if (parent === file) {
      supplied = true;
      return at !== undefined && at.startLine < include.startLine;
    }
    if (cppHeaderVisibleBefore(scopes, parent, include.startLine, file)) supplied = true;
    else pending.add(parent);
    return true;
  };
  for (const header of pending) {
    const parents = includedAt.get(header);
    if (!parents || !(active ? candidates(parents, use) : parents.all).every(follow)) return false;
  }
  return supplied;
}

function visible(
  file: string,
  at: Position | undefined,
  use: Use,
  throughAlias = use.declaring !== undefined || use.qualifiedHeader === true,
): boolean {
  if (file === use.file) return before(at, use.point);
  // Qualified and typed calls run in separate passes, not in source order.
  // A successful include check covers later lines only. Store only pairs
  // actually used, without copying the transitive closure into this index.
  const line = use.point.startLine;
  let headers = use.index.visibleFrom.get(use.file);
  const known = headers?.get(file);
  if (known !== undefined && known <= line) return true;
  if (!cppHeaderVisibleBefore(use.index.scopes, use.file, line, file)) {
    // Includer evidence applies only to this declaration, not the whole file.
    return throughAlias && suppliedByIncluders(file, at, use);
  }
  if (!headers) {
    headers = new Map();
    use.index.visibleFrom.set(use.file, headers);
  }
  headers.set(file, line);
  return true;
}

function forwardTemplate(def: SymbolDefinition) {
  return def.declarationRange && cppTypeNameAt(def.filePath, def.declarationRange)?.templateForward;
}

function sameTemplateKinds(left: SymbolDefinition, right: SymbolDefinition) {
  const a = cppTemplateFacts(left)?.parameterKinds;
  const b = cppTemplateFacts(right)?.parameterKinds;
  if (!a || !b) return a === b;
  if (a.length !== b.length) return false;
  return a.every((kind, i) => {
    const other = b[i];
    return (
      kind === other ||
      (typeof kind === 'object' && typeof other === 'object' && kind.typeName === other.typeName)
    );
  });
}

// A declaration and a definition of the same primary may be in different
// namespace openings or files. Never combine two bodies or imported names
// belonging to different namespaces.
function mergeTemplateDeclarations(
  left: SymbolDefinition,
  right: SymbolDefinition,
  index: AliasIndex,
) {
  const forward = forwardTemplate(left) ? left : right;
  if (forward === right && !forwardTemplate(right)) return null;
  const other = forward === left ? right : left;
  // Unknown macros can make the parser lose "template <class T>" before a body.
  // No other class of that namespace can have the template's name.
  const lostHeader = !other.typeParameters?.length;
  if (
    !other.qualifiedName ||
    other.templateArguments ||
    (!lostHeader &&
      (other.typeParameters?.length !== forward.typeParameters?.length ||
        !sameTemplateKinds(other, forward)))
  )
    return null;
  const a = classScope(forward.nodeId, index.scopes);
  const b = classScope(other.nodeId, index.scopes);
  const name = aliasLeafName(other.qualifiedName);
  if (!a || !b || classSpecializationKey(a, name, index) !== classSpecializationKey(b, name, index))
    return null;
  return other;
}

function merge(left: Lookup, right: Lookup, use: Use): Lookup {
  if (left === undefined) return right;
  if (right === undefined || left?.nodeId === right?.nodeId) return left;
  if (!left || !right) return null;
  if (!isAlias(left) && !isAlias(right)) return mergeTemplateDeclarations(left, right, use.index);
  // A repeated typedef can also share the tag's name (typedef struct X X).
  // Only merge equal types, including any qualifiers added by the alias.
  const target = isAlias(left) ? chaseAlias(left, use) : left;
  const other = isAlias(right) ? chaseAlias(right, use) : right;
  if (
    target &&
    target.nodeId === other?.nodeId &&
    use.index.templateAliases.get(left.nodeId) === use.index.templateAliases.get(right.nodeId) &&
    use.index.indirections.get(left.nodeId) === use.index.indirections.get(right.nodeId) &&
    use.index.qualifiers.get(left.nodeId) === use.index.qualifiers.get(right.nodeId)
  )
    return isAlias(left) ? left : right;
  return null;
}

interface NamespaceSearch {
  // Allocate only for directives that contribute at an outer namespace.
  outer?: Map<string, Qualifier>;
}

function deferQualifier(search: NamespaceSearch, path: string, value: Qualifier, use: Use) {
  search.outer ??= new Map();
  search.outer.set(path, mergeQualifiers(search.outer.get(path), value, use));
}

function deferDirective(ref: BindingRef, use: Use, search?: NamespaceSearch): boolean {
  const scope = cppDirectiveScope(ref);
  if (scope === null) return true; // Ordinary declaration, read at its own scope.
  if (!search || scope === undefined) return false;
  const anchor = use.index.paths.get(scope.id);
  if (anchor === undefined) return false;
  const path = scope.suffix ? key(anchor, scope.suffix) : anchor;
  deferQualifier(search, path, ref.def, use);
  return true;
}

/** A using declaration and the original definition must both be visible.
 * Finalized imports include hoisted names, so use only lexical bindings
 * and the provider's explicit using augmentations. */
function visibleTypeBinding(ref: BindingRef, file: string, use: Use, complete: boolean): boolean {
  const { def, availableFrom } = ref;
  // A class is in scope in its own base list and body, as in struct V : Cmp<V>.
  if (def.nodeId === use.declaring && isAlias(def)) return false;
  // Lookup of a template name in an alias finds its primary. Check
  // visible specializations against the arguments at the point of use.
  if (
    def.templateArguments &&
    (use.templateName || (use.declaring && use.index.declaredIn.has(use.declaring)))
  )
    return false;
  const named =
    (!use.constant && isType(def)) || ((use.constant || use.values) && cppNamesConstant(def));
  if (!named) return false;
  if (availableFrom && !visible(file, availableFrom, use)) return false;
  if (complete || visible(def.filePath, def.declarationRange ?? def.nameRange, use)) return true;
  // A coalesced primary may already be declared at "using A = Base<int>".
  // isAliasVisible checks the actual body at the later call or base specifier.
  if (!use.declaring || !def.declarationRange || !def.typeParameters?.length) return false;
  const forward = cppTypeNameAt(def.filePath, def.declarationRange)?.forwardDeclaration;
  return !!forward && visible(def.filePath, forward, use);
}

function matchBindings(
  refs: readonly BindingRef[] | undefined,
  file: string,
  use: Use,
  complete = false,
  search?: NamespaceSearch,
): Lookup {
  if (!refs) return;
  let match: Lookup;
  for (const ref of refs) {
    if (!visibleTypeBinding(ref, file, use, complete)) continue;
    if (ref.origin === 'namespace' && deferDirective(ref, use, search)) continue;
    match = merge(match, ref.def, use);
    if (match === null) return null;
  }
  return match;
}

/** [temp.local] In d.Base<int>::f(), Base can be the injected name of a class
 * template in a namespace that is not visible at the call. */
function injectedClass(scope: Scope, name: string, use: Use): SymbolDefinition | undefined {
  const owner = scope.ownedDefs.find((def) => isClassLike(def.type));
  // Before "<", the name stands for the template, which has other instances.
  const isInjected = owner?.templateArguments ? !use.templateName : owner?.typeParameters?.length;
  if (isInjected && owner.qualifiedName && aliasLeafName(owner.qualifiedName) === name)
    return owner;
}

function lookupAt(
  scope: Scope,
  name: string,
  use: Use,
  completeClass = false,
): Lookup | ForwardTag {
  const bindings = use.index.corrected.get(scope.id) ?? scope.bindings;
  const own = matchBindings(bindings.get(name), scope.filePath, use, completeClass);
  if (own === undefined && scope.kind === 'Class') {
    const injected = injectedClass(scope, name, use);
    if (injected) return injected;
  }
  if (own === undefined && use.index.forwards.size) {
    const forwards = use.index.forwards.get(key(scope.id, name));
    if (forwards?.all.some(({ at }) => before(at, use.point))) {
      // A forward declaration hides outer types immediately. Defer completion
      // until the call, just as for a namespace tag.
      return (use.declaring || use.incomplete) && !completeClass
        ? { tag: name, declarations: { all: [scope.id] } }
        : null;
    }
  }
  const imported = use.index.scopes.bindingAugmentations.get(scope.id)?.get(name);
  return imported ? merge(own, matchBindings(imported, scope.filePath, use), use) : own;
}

/** Only a definition of the original tag can complete it. A nearer type,
 * a using-directive or a declaration in a different translation unit cannot. */
function completeTag({ tag, declarations }: ForwardTag, use: Use): SymbolDefinition | null {
  return uniqueTagDefinition(tag, candidates(declarations, use), use.index, (def) =>
    visible(def.filePath, def.declarationRange, use),
  );
}

function uniqueTagDefinition(
  tag: string,
  declarations: readonly ScopeId[],
  index: AliasIndex,
  accept: (def: SymbolDefinition) => boolean,
): SymbolDefinition | null {
  let target: SymbolDefinition | null = null;
  for (const id of declarations) {
    const scope = index.scopes.scopeTree.getScope(id);
    const bindings = index.corrected.get(id) ?? scope?.bindings;
    for (const { def } of bindings?.get(tag) ?? []) {
      if (!isClassLike(def.type) || !accept(def)) continue;
      if (target && target.nodeId !== def.nodeId) return null;
      target = def;
    }
  }
  return target;
}

function namespaceOpening(
  owners: readonly string[],
  name: string,
  use: Use,
): string | null | undefined {
  const openings: NamespaceOpenings | undefined = namespaceEntries(
    owners,
    use.index.namespaces,
    name,
  );
  if (!openings) return;
  // Repeated openings usually all denote the same namespace. Cache only
  // that fact. The first visible declaration still depends on the caller.
  openings.multipleTargets ??= openings.all.some(({ target }) => target !== openings.all[0].target);
  let target: string | undefined;
  for (const opening of candidates(openings, use)) {
    if (!visible(opening.file, opening.at, use)) continue;
    // A shared header may have no common target across its includers.
    // Each translation unit has its own binding at the include site,
    // including a blocker if the alias is unresolved there.
    if (opening.target === null && use.index.unit && use.index.includedAt.has(opening.file))
      continue;
    if (!openings.multipleTargets || opening.target === null) return opening.target;
    // Two inline children may introduce the same alias. They must agree.
    if (target !== undefined && target !== opening.target) return null;
    target = opening.target;
  }
  return target;
}

function mergeQualifiers(left: Qualifier, right: Qualifier, use: Use): Qualifier {
  if (left === undefined || left === right) return right;
  if (right === undefined) return left;
  if (!left || !right || typeof left === 'string' || typeof right === 'string') return null;
  if ('tag' in left || 'tag' in right) return null;
  return merge(left, right, use);
}

function nominatedNamespace(
  owners: readonly string[],
  name: string,
  use: Use,
  search?: NamespaceSearch,
) {
  const bucket = namespaceEntries(owners, use.index.directives);
  if (!bucket) return;
  let match: Qualifier;
  for (const directive of candidates(bucket, use)) {
    if (!visible(directive.file, directive.at, use)) continue;
    const child = namespaceOpening(inlineNamespaces(directive.target, use), name, use);
    if (child === undefined) continue;
    if (search && directive.common !== owners[0])
      deferQualifier(search, directive.common, child, use);
    else match = mergeQualifiers(match, child, use);
  }
  return match;
}

function namespaceBindings(
  declarations: Candidates<ScopeId> | undefined,
  name: string,
  use: Use,
  search?: NamespaceSearch,
) {
  const { index } = use;
  let match: Lookup;
  let imported: Lookup;
  for (const id of candidates(declarations, use)) {
    const scope = index.scopes.scopeTree.getScope(id);
    if (!scope) continue;
    const bindings = index.corrected.get(id) ?? scope.bindings;
    const own = matchBindings(bindings.get(name), scope.filePath, use);
    match = merge(match, own, use);
    if (match === null) break;
    const refs = index.scopes.bindingAugmentations.get(id)?.get(name);
    if (refs) {
      const active = matchBindings(refs, scope.filePath, use, false, search);
      imported = merge(imported, active, use);
    }
  }
  return { match, imported };
}

function inNamespace(
  path: string,
  name: string,
  use: Use,
  mode: 'qualified' | 'introduced-tag' | NamespaceSearch = 'qualified',
): Qualifier {
  const { index } = use;
  const owners = inlineNamespaces(path, use);
  const table = (use.constant && index.constants) || index.members;
  const declarations = namespaceEntries(owners, table, name);
  const search = typeof mode === 'string' ? undefined : mode;
  const { match, imported } = namespaceBindings(declarations, name, use, search);
  if (
    match === undefined &&
    (mode === 'introduced-tag' ||
      candidates(index.forwards.get(key(path, name)), use).some(({ file, at }) =>
        visible(file, at, use),
      ))
  ) {
    return (use.declaring || use.incomplete) && declarations ? { tag: name, declarations } : null;
  }
  const direct = match === undefined ? namespaceOpening(owners, name, use) : match;
  // Qualified lookup follows directives only after direct lookup fails.
  // Each enclosing namespace implicitly imports its unnamed namespace.
  // In unqualified lookup both declarations can contribute to ambiguity.
  if (direct !== undefined && !search) return direct;
  // An unindexed library header still declares ::std directly.
  if (!path && name === 'std' && !search) return 'std';
  const nested = nominatedNamespace(owners, name, use, search);
  const introduced = mergeQualifiers(imported, search?.outer?.get(path), use);
  const local = mergeQualifiers(direct, nested, use);
  let found = mergeQualifiers(local, introduced, use);
  for (const unnamed of unnamedNamespaces(owners, index)) {
    found = mergeQualifiers(found, inNamespace(unnamed, name, use), use);
  }
  return found;
}

function classMember(
  scope: Scope,
  name: string,
  use: Use,
  complete: boolean,
  from: Scope,
): Lookup | ForwardTag {
  const own = lookupAt(scope, name, use, complete);
  if (own !== undefined) return accessibleQualifier(own, from, use);
  const owner = scope.ownedDefs.find((def) => isClassLike(def.type));
  if (!owner) return;
  const { scopes } = use.index;
  const inherited = cppInheritedTypeDeclarations(owner.nodeId, name, (base) => {
    const id = cppClassScopeId(scopes, base);
    const parent = id === undefined ? undefined : scopes.scopeTree.getScope(id);
    const found = parent && lookupAt(parent, name, use, true);
    if (found === undefined) return;
    return found === null || 'tag' in found ? null : found;
  });
  if (!inherited) return null;
  let match: Lookup;
  let accessible = false;
  for (const { ownerDefId, definitions } of inherited) {
    for (const def of definitions) {
      match = merge(match, def, use);
      if (match === null) return null;
      if (accessible || !isAlias(def)) {
        accessible = true;
        continue;
      }
      const context = cppAccessCaller(from.id, scopes);
      accessible = cppCanNameInheritedAlias(owner.nodeId, ownerDefId, name, def, context);
    }
  }
  return accessible || !match ? match : null;
}

/** One C++17 namespace A::B scope also encloses A. Search every
 * semantic parent, including those without a distinct AST node. */
function enclosingNamespace(
  path: string,
  name: string,
  use: Use,
  search: NamespaceSearch,
): Qualifier {
  for (;;) {
    const match = inNamespace(path, name, use, search);
    if (match !== undefined || !path) return match;
    path = path.slice(0, Math.max(0, path.lastIndexOf('.')));
  }
}

/** In B::In, "using B = Box<int>" can name a specialization of Box. */
function aliasQualifier(alias: SymbolDefinition, from: Scope, use: Use): SymbolDefinition | null {
  const target = chaseAlias(alias, use);
  const { declaredIn, indirections, scopes, templateAliases } = use.index;
  if (!target || indirections.has(alias.nodeId)) return null;
  const template = templateAliases.get(alias.nodeId);
  if (!template?.declaredType) return target;
  const selected = aliasSpecialization({ target, template }, from, use, false);
  if (selected) return selected.target;
  // An argument from outside the index, as in Box<std::string>, has only its spelling.
  const id = declaredIn.get(template.nodeId);
  const scope = id === undefined ? undefined : scopes.scopeTree.getScope(id);
  const spelling = normalizeSeparators(template.declaredType);
  const angle = spelling.indexOf('<');
  if (!scope || angle < 0 || nestedMemberStart(spelling, angle) >= 0) return target;
  return qualifiedTemplateOwner(target, spelling, angle, scope, use) ?? target;
}

function qualifierScope(owner: SymbolDefinition | ForwardTag, from: Scope, use: Use) {
  if ('tag' in owner) return null;
  const type = isAlias(owner) ? aliasQualifier(owner, from, use) : owner;
  return type && classScope(type.nodeId, use.index.scopes);
}

/** Rejoin the lexical walk at C for an out-of-line A::B::C::f.
 * This searches enclosing classes before the surrounding namespace. */
function lookupParent(scope: Scope, use: Use) {
  const next = scope.lookupPolicy?.parentScope ?? scope.parent;
  const parent = next === null ? undefined : use.index.scopes.scopeTree.getScope(next);
  if (scope.kind !== 'Function') return parent;
  const owner = detachedClass(scope, parent, use);
  return owner ? qualifierScope(owner, scope, use) : parent;
}

function detachedClass(scope: Scope, parent: Scope | undefined, use: Use) {
  if (!parent || parent.kind === 'Class') return;
  const method = scope.ownedDefs.find((def) => def.type === 'Method')?.qualifiedName;
  if (!method?.includes('.')) return;
  const owner = method.slice(0, method.lastIndexOf('.'));
  return lookupType(owner, parent, use.constant ? { ...use, constant: false } : use);
}

function lexicalQualifier(
  scope: Scope,
  name: string,
  use: Use,
  inBody: boolean,
  from: Scope,
): Qualifier {
  const alias = cppNamespaceAliasesAt(use.index.scopes, scope.id)?.get(name);
  if (alias && before(alias.availableFrom, use.point)) return alias.target;
  return scope.kind === 'Class'
    ? classMember(scope, name, use, inBody, from)
    : lookupAt(scope, name, use);
}

function unqualified(name: string, from: Scope, use: Use): Qualifier {
  const { index } = use;
  const { scopes } = index;
  if (bindsTypeParameter(from.id, name, scopes)) return null;
  const search: NamespaceSearch = {};
  let scope: Scope | undefined = from;
  let inBody = false;
  while (scope) {
    const path = index.paths.get(scope.id);
    if (path !== undefined) return enclosingNamespace(path, name, use, search);
    const match = lexicalQualifier(scope, name, use, inBody, from);
    if (match !== undefined) return match;
    // Block directives contribute only at the common enclosing namespace.
    if (index.directives.size) nominatedNamespace([scope.id], name, use, search);
    if (scope.kind === 'Function') inBody = true;
    const parent = lookupParent(scope, use);
    if (parent === null) return null;
    scope = parent;
  }
  return undefined;
}

/** A method body sees later members even through an explicit qualifier.
 * Merely naming a class from outside its body does not grant that visibility. */
function inCompleteClassContext(
  owner: Scope,
  from: Scope,
  scopes: ScopeResolutionIndexes,
): boolean {
  if (from.filePath !== owner.filePath || owner.range.endLine < from.range.startLine) return false;
  let current: Scope | undefined = from;
  let body = false;
  while (current && current.parent !== null) {
    if (current.kind === 'Function') body = true;
    if (current.parent === owner.id) return body;
    current = scopes.scopeTree.getScope(current.parent);
  }
  return false;
}

function qualified(
  owner: SymbolDefinition | ForwardTag | string,
  name: string,
  use: Use,
  from: Scope,
): Qualifier {
  if (typeof owner === 'string') return inNamespace(owner, name, use);
  const scope = qualifierScope(owner, from, use);
  return (
    scope &&
    classMember(scope, name, use, inCompleteClassContext(scope, from, use.index.scopes), from)
  );
}

/** Check each written name in its lexical context. A public alias can
 * expose a type whose private spelling was used inside its class. */
function accessibleQualifier(
  value: Lookup | ForwardTag,
  from: Scope,
  use: Use,
): Lookup | ForwardTag {
  if (!value || 'tag' in value || !value.ownerId) return value;
  const access = cppAliasAccess(value);
  const owner = value.ownerId;
  if (!access) return value;
  const { scopes } = use.index;
  const context = cppAccessCaller(from.id, scopes);
  const allowed =
    access === 'protected' ? context.canNameProtectedType(owner) : context.canAccessPrivate(owner);
  return allowed ? value : null;
}

/** Bind the first component before looking inside it. A nearer qualifier
 * hides the global one even when it has no matching member. */
function lookupQualifier(
  spelling: string,
  from: Scope,
  use: Use,
  receiver?: SymbolDefinition,
): Qualifier {
  const absolute = spelling.startsWith('::');
  const parts = (absolute ? spelling.slice(2) : spelling).split(/::|\./);
  // [basic.lookup.qual] Only the last component can name a constant.
  const outer = use.constant && parts.length > 1 ? { ...use, constant: false } : use;
  let def = absolute
    ? inNamespace('', parts[0], outer)
    : receiver && qualified(receiver, parts[0], outer, from);
  if (!absolute && def === undefined) def = unqualified(parts[0], from, outer);
  for (let i = 1; def && i < parts.length; i++) {
    def = qualified(def, parts[i], i === parts.length - 1 ? use : outer, from);
  }
  return def;
}

/** Qualified lookup stops at the first direct overload set on each path.
 * Keep the declarations of a visible signature together for body selection. */
function namespaceOverloads(path: string, member: string, use: Use) {
  const declarations = new Map<DefId, SymbolDefinition>();
  const admitted = new Set<DefId>();
  const pending = new Set([path]);
  for (const owner of pending) {
    let direct = false;
    const owners = inlineNamespaces(owner, use);
    const functions = namespaceEntries(owners, use.index.namespaceFunctions, member);
    for (const { file, at, def } of functions?.all ?? []) {
      declarations.set(def.nodeId, def);
      if (!visible(file, at, use)) continue;
      admitted.add(def.nodeId);
      direct = true;
    }
    if (direct) continue;
    for (const unnamed of unnamedNamespaces(owners, use.index)) pending.add(unnamed);
    const directives = namespaceEntries(owners, use.index.directives);
    for (const directive of candidates(directives, use)) {
      if (visible(directive.file, directive.at, use)) pending.add(directive.target);
    }
  }
  return {
    declarations: [...declarations.values()],
    // A declaration the caller can see was left out for its place, for example after the
    // using-declaration. Undefined means that no include found here leads to the declaration.
    visible: (def: SymbolDefinition) =>
      admitted.has(def.nodeId) ||
      (visible(def.filePath, def.declarationRange, use) ? false : undefined),
  };
}

/** Such a file is compiled on its own. Other files cannot see what it declares. */
const SOURCE_FILE = /\.(?:c|cc|cpp|cxx|c\+\+|cu)$/i;

/** No visible file declares the qualifier, but a header in the workspace does. An include
 * did not resolve, or the index has only a specialization of an outside template. A path
 * that nothing declares, as in absent::detail::Registry<int>, is not detail::Registry. */
function isDeclaredUnseen(spelling: string, from: Scope, use: Use): boolean {
  const { members, namespaces, paths, scopes, specializations } = use.index;
  const included = cppIncludeClosure(scopes)(use.file);
  const isUnseen = (file: string | undefined) =>
    file !== undefined && !SOURCE_FILE.test(file) && !included.has(file);
  const isUnseenTemplate = (path: string) =>
    specializations.has(path) ||
    members.get(path)?.all.some((id) => isUnseen(scopes.scopeTree.getScope(id)?.filePath));
  // After "using namespace std", chrono::steady_clock can be a class of a library even
  // if a header that this file does not include has one of that name.
  const isDeclared = (path: string) =>
    namespaces.get(path)?.all.some(({ file }) => isUnseen(file)) ||
    (use.templateName && isUnseenTemplate(path));
  const written = spelling.replace(/^::/, '').replaceAll('::', '.');
  let scope: Scope | undefined = spelling.startsWith('::') ? undefined : from;
  while (scope) {
    const path = paths.get(scope.id);
    if (path && isDeclared(key(path, written))) return true;
    scope = scope.parent ? scopes.scopeTree.getScope(scope.parent) : undefined;
  }
  return !!isDeclared(written);
}

/** Resolve a namespace-qualified call in its original lexical context. A
 * canonical path includes unnamed components and is never looked up again
 * relative to the caller. A factory result uses the same lookup as its call. */
export function cppNamespaceAliasCall(
  receiver: string,
  member: string,
  caller: ScopeId,
  scopes: ScopeResolutionIndexes,
  position?: Position,
) {
  const index = byPass.get(scopes);
  if (!index?.namespaceAliasNames.size) return;
  // A template-id qualifies a class member. Even a namespace inside its
  // arguments (Holder<app::detail::Item>) cannot be the call's receiver.
  if (receiver.includes('<')) return;
  const spelling = normalizeSeparators(receiver);
  if (!spelling.split('::').some((part) => index.namespaceAliasNames.has(part))) return;
  const from = scopes.scopeTree.getScope(caller);
  if (!from) return;
  const use = {
    file: from.filePath,
    point: position ?? from.range,
    index: indexForTranslationUnit(index, from.filePath),
    qualifiedHeader: index.includedAt.has(from.filePath),
  };
  const path = lookupQualifier(spelling, from, use);
  // Do not retry an out-of-scope qualifier against the workspace by name.
  if (path === undefined && isDeclaredUnseen(spelling, from, use)) return;
  if (path === null || path === undefined) return null;
  if (typeof path !== 'string') return;
  return namespaceOverloads(path, member, use);
}

function lookupType(
  spelling: string,
  from: Scope,
  use: Use,
  receiver?: SymbolDefinition,
): Lookup | ForwardTag {
  const def = lookupQualifier(spelling, from, use, receiver);
  return typeof def === 'string' ? undefined : def;
}

// A prototype can see only a forward declaration of the class it returns.
// Both declarations of a class have the same name in the same namespace.
function classPath(id: DefId, index: AliasIndex) {
  const scope = classScope(id, index.scopes);
  const name = index.scopes.defs.get(id)?.qualifiedName;
  return scope && name ? classSpecializationKey(scope, aliasLeafName(name), index) : id;
}

/** Identify the return type of a function template where it is declared. */
export function cppTemplateReturnIdentity(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): CppReturnIdentity | undefined {
  const index = byPass.get(scopes);
  const inScope = index?.declaredIn.get(def.nodeId);
  if (!index || !inScope || !def.returnType) return;
  const value = normalizeCppTemplateArgType(def.returnType);
  if (value.length > MAX_CPP_TEMPLATE_ARG_LENGTH) return { text: { type: value, open: value } };
  const typeParameters = classParameterSlots(def).map(({ name = '' }) => ({ name }));
  const kinds = cppTemplateFacts(def)?.parameterKinds;
  const isValue = (i: number) => (kinds?.[i] ?? 'type') !== 'type';
  return cppReturnTypeIdentity(value, { ...def, typeParameters }, isValue, {
    definitions: scopes,
    resolve: (name, origin, role) => templateArgumentName(name, origin, { inScope }, index, role),
    facts: cppTemplateFacts,
    nameOf: (id) => classPath(id, index),
  });
}

function normalizeSeparators(spelling: string): string {
  if (!/\s/.test(spelling)) return spelling;
  return spelling
    .split('::')
    .map((part) => part.trim())
    .join('::');
}

function stripAliasCv(raw: string, id: DefId, index: AliasIndex): string {
  const { type, cv } = splitCppObjectCv(raw);
  if (cv !== 'none') index.qualifiers.set(id, combineCppCv(index.qualifiers.get(id) ?? 'none', cv));
  return type;
}

/** Only the pointee's cv affects a call through a pointer. A reference
 * to a pointer uses the same built-in arrow as the pointer itself. */
function aliasObjectType(raw: string, id: DefId, index: AliasIndex): string {
  let type = raw.trim();
  if (type.endsWith('&')) {
    index.indirections.set(id, type.endsWith('&&') ? 'rvalue-ref' : 'lvalue-ref');
    type = type.slice(0, type.endsWith('&&') ? -2 : -1).trimEnd();
  }
  const pointer = /\*(?:\s*(?:const|volatile)){0,2}$/.exec(type);
  if (pointer) {
    index.indirections.set(id, 'pointer');
    type = type.slice(0, pointer.index);
  }
  return stripAliasCv(type, id, index);
}

function classAliasTarget(
  def: SymbolDefinition,
  target: SymbolDefinition,
  spelling: string,
  angle: number,
  scope: Scope,
  use: Use,
): Lookup {
  if (angle < 0) {
    // A bare primary name can stand for its injected-class-name inside the class.
    if (!target.typeParameters?.length) return target;
    return findEnclosingClassDef(scope.id, use.index.scopes)?.nodeId === target.nodeId
      ? target
      : null;
  }
  if (target.templateArguments) return null;
  const arity = templateArityOf(target);
  if (arity && !matchesAliasArguments(spelling, angle, arity, scope, use)) return null;
  use.index.templateAliases.set(def.nodeId, def);
  return target;
}

function aliasToAliasTarget(
  def: SymbolDefinition,
  target: SymbolDefinition,
  spelling: string,
  angle: number,
  scope: Scope,
  use: Use,
) {
  const { index } = use;
  const arity = index.templateArities.get(target.nodeId);
  if (arity || !target.typeParameters?.length) {
    return matchesAliasArguments(spelling, angle, arity, scope, use) ? target : null;
  }
  if (angle < 0) return null;
  // This declaration fixes an application, e.g. using A = Select<X>.
  // Cache its primary, never the specialization visible at the first call.
  const instance = instantiateAlias(def, undefined, scope, use);
  if (!instance) return null;
  if (instance.applied) index.templateAliases.set(def.nodeId, def);
  if (instance.indirection) index.indirections.set(def.nodeId, instance.indirection);
  if (instance.indirection || instance.cv !== 'none') index.qualifiers.set(def.nodeId, instance.cv);
  return instance.target;
}

function nestedMemberStart(spelling: string, angle: number) {
  if (angle < 0 || !spelling.includes('>::', angle)) return -1;
  for (const i of parameterDelimiters(spelling, angle + 1)) {
    if (spelling[i] === '>') return spelling.startsWith('::', i + 1) ? i + 1 : -1;
  }
  return -1;
}

function nestedOwner(
  owner: SymbolDefinition,
  spelling: string,
  angle: number,
  scope: Scope,
  use: Use,
) {
  const binding = isAlias(owner)
    ? aliasTargetAtUse(owner, spelling, angle, scope, use, use)
    : appliedClassTarget(owner, spelling, angle, scope, use);
  if (!binding || binding.indirection) return null;
  return aliasSpecialization(binding, scope, use, false)?.target;
}

// Resolve Outer<int> first. In Outer<int>::Inner<double>, only the
// trailing arguments belong to the member template.
function nestedAliasTarget(
  owner: SymbolDefinition,
  spelling: string,
  angle: number,
  end: number,
  scope: Scope,
  use: Use,
  alias?: SymbolDefinition,
): Lookup | ForwardTag {
  const member = spelling.slice(end + 2);
  const inner = member.indexOf('<');
  const tail = aliasBaseName(member, inner);
  if (tail.startsWith('::') || !TYPE_NAME.test(tail)) return null;
  const outer = spelling.slice(0, end);
  if (hasOpenValue(owner, outer, angle, scope, use)) return null;
  let target: Qualifier = qualifiedTemplateOwner(owner, outer, angle, scope, use);
  for (const name of tail.split('::')) {
    if (!target) return null;
    target = qualified(target, name, use, scope);
  }
  if (!target || typeof target === 'string') return null;
  if (inner < 0) return 'typeParameters' in target && target.typeParameters?.length ? null : target;
  if ('tag' in target || isAlias(target)) return null;
  return alias
    ? classAliasTarget(alias, target, member, inner, scope, use)
    : nestedOwner(target, member, inner, scope, use);
}

/** Resolve one link at its declaration, even if the use is in another file. */
function declaredAliasTarget(def: SymbolDefinition, index: AliasIndex): Lookup | ForwardTag {
  const id = index.declaredIn.get(def.nodeId);
  const scope = id === undefined ? undefined : index.scopes.scopeTree.getScope(id);
  if (!scope || !def.declaredType) return null;
  const type = aliasObjectType(def.declaredType, def.nodeId, index);
  const spelling = normalizeSeparators(type.replace(/^(?:struct|class|union)(?:\s+|(?=::))/, ''));
  const angle = spelling.indexOf('<');
  const base = aliasBaseName(spelling, angle);
  if (!TYPE_NAME.test(base)) return null;
  const use: Use = {
    file: def.filePath,
    // A named class defined inside a typedef precedes its declarator.
    point: def.nameRange ?? def.declarationRange ?? scope.range,
    index,
    declaring: def.nodeId,
  };
  const target = lookupType(base, scope, use);
  if (target && !('tag' in target)) {
    const end = nestedMemberStart(spelling, angle);
    if (end >= 0) return nestedAliasTarget(target, spelling, angle, end, scope, use, def);
    if (!isAlias(target)) return classAliasTarget(def, target, spelling, angle, scope, use);
    return aliasToAliasTarget(def, target, spelling, angle, scope, use);
  }
  if (angle >= 0) return null;
  if (target !== undefined || spelling.includes('::') || !/^(?:struct|class|union)\s/.test(type))
    return target;
  // An unqualified elaborated type can itself declare a class. Look for
  // the later definition only after exhausting visible enclosing types.
  const path = index.paths.get(scope.id);
  if (path === undefined) return;
  const tag = inNamespace(path, spelling, use, 'introduced-tag');
  if (typeof tag !== 'string') return tag;
}

/** A cv-qualified typedef of an unnamed class owns its members. Seed
 * that identity and its qualifiers on first use in the current unit. */
function cachedAliasTarget(def: SymbolDefinition, index: AliasIndex) {
  const cached = index.targets.get(def.nodeId);
  if (cached !== undefined || !def.declaredType || !isClassLike(def.type)) return cached;
  stripAliasCv(def.declaredType, def.nodeId, index);
  index.targets.set(def.nodeId, def.nodeId);
  return def.nodeId;
}

/** Cache by identity. Seed a negative result before following a link to
 * terminate cycles, including aliases used as qualifiers. Simple chains
 * need no recursion or depth cap. */
function chaseAlias(alias: SymbolDefinition, at: Use): SymbolDefinition | null {
  const { index } = at;
  let def: Lookup | ForwardTag = alias;
  const chain: DefId[] = [];
  let inner: DefId | undefined;
  while (def && !('tag' in def) && isAlias(def)) {
    const cached = cachedAliasTarget(def, index);
    if (cached !== undefined) {
      inner = def.nodeId;
      def = typeof cached === 'string' ? index.scopes.defs.get(cached) : cached;
      break;
    }
    chain.push(def.nodeId);
    index.targets.set(def.nodeId, null);
    def = declaredAliasTarget(def, index);
  }
  if (!def || (!('tag' in def) && !isClassLike(def.type))) return null;
  const identity = 'tag' in def ? def : def.nodeId;
  if (chain.length && !cacheAliasChain(index, chain, identity, inner)) return null;
  return 'tag' in def ? completeTag(def, at) : def;
}

function collapseIndirection(inner?: Indirection, outer?: Indirection) {
  if (inner === 'rvalue-ref' && outer === 'lvalue-ref') return outer;
  return inner ?? outer;
}

/** Propagate qualifiers outwards from the resolved suffix, leaving the
 * shared target untouched. A forward tag is completed separately at each use. */
function cacheAliasChain(
  index: AliasIndex,
  chain: readonly DefId[],
  identity: DefId | ForwardTag,
  inner: DefId | undefined,
): boolean {
  let cv = inner === undefined ? 'none' : (index.qualifiers.get(inner) ?? 'none');
  let indirect = inner === undefined ? undefined : index.indirections.get(inner);
  const last = inner ?? chain.at(-1);
  const template = last && index.templateAliases.get(last);
  for (let i = chain.length - 1; i >= 0; i--) {
    const id = chain[i];
    const outer = index.indirections.get(id);
    // A second pointer needs another dereference. A reference to a
    // pointer preserves its pointee, as does top-level cv on that pointer.
    if (indirect && outer === 'pointer') return false;
    if (!indirect) cv = combineCppCv(cv, index.qualifiers.get(id) ?? 'none');
    indirect = collapseIndirection(indirect, outer);
    if (indirect) index.indirections.set(id, indirect);
    if (cv !== 'none' || indirect) index.qualifiers.set(id, cv);
    if (template) index.templateAliases.set(id, template);
    index.targets.set(id, identity);
  }
  return true;
}

function aliasBaseName(spelling: string, angle: number): string {
  if (angle < 0) return normalizeSeparators(spelling);
  return normalizeSeparators(withoutTypeComments(spelling.slice(0, angle)).trimEnd());
}

function aliasLeafName(spelling: string, angle = spelling.indexOf('<')): string {
  // In the graph name Outer<T>.Inner the arguments belong to the owner.
  const end = angle < 0 ? -1 : spelling.lastIndexOf('>');
  if (end > angle && spelling[end + 1] === '.')
    return spelling.slice(spelling.lastIndexOf('.') + 1);
  const base = aliasBaseName(spelling, angle);
  return base.slice(Math.max(base.lastIndexOf(':'), base.lastIndexOf('.')) + 1);
}

// A decltype-specifier is a type, but a member of that type can be
// either a type or a value. Do not cache its kind from the prefix alone.
function decltypeArgument(argument: string): boolean | undefined {
  let depth = 0;
  for (const i of syntaxOffsets(argument)) {
    if (argument[i] === '(') depth++;
    if (argument[i] !== ')') continue;
    depth--;
    if (depth !== 0) continue;
    const rest = argument.slice(i + 1).trimStart();
    if (rest.startsWith('::')) return rest.endsWith(')') ? false : undefined;
    return !rest || /^(?:\*|&|\[|const\b|volatile\b)/.test(rest);
  }
}

function decltypeMemberType(argument: string, from: Scope, use: Use): boolean | undefined {
  const member = /^decltype\s*\(\s*([A-Za-z_]\w*)\s*\)\s*::\s*([A-Za-z_]\w*)$/.exec(argument);
  if (!member) return;
  const { scopes } = use.index;
  const binding = findReceiverTypeBinding(from.id, member[1], scopes, { position: use.point });
  if (!binding?.declaredAtScope) return;
  // Resolve the object's type where it was declared. A class of the same
  // name at the call site must not change a value argument into a type.
  const declared = scopes.scopeTree.getScope(binding.declaredAtScope);
  if (!declared) return;
  const owner = lookupType(binding.rawName, declared, {
    file: declared.filePath,
    point: binding.lookupPosition ?? binding.bindingRange ?? declared.range,
    index: use.index,
  });
  if (!owner) return;
  const refs = qualifierScope(owner, from, use)?.bindings.get(member[2]);
  if (refs?.length) return refs.some(({ def }) => isAlias(def) || isClassLike(def.type));
}

function writtenTypeArgument(argument: string): boolean | undefined {
  if (/^decltype\b/.test(argument)) return decltypeArgument(argument);
  if (
    CPP_FUNDAMENTAL_POINTEE.test(argument) ||
    /^(?:typename|class|struct|union|enum|const|volatile)\b/.test(argument)
  )
    return true;
  if (CPP_VALUE_ARGUMENT_PREFIX.test(argument)) return false;
  if (/[*&]$/.test(argument)) return true;
}

/** What a name denotes at this point. Keep it undecided if it is not indexed,
 * or if declarations of more than one kind can be meant. */
function nameCategory(name: string, from: Scope, use: Use): CppArgumentCategory | undefined {
  const def = lookupType(name, from, { ...use, values: true });
  if (def === null) return;
  // Type lookup does not index the variables and functions of a namespace.
  const near = lookupNameClaim(from.id, name, use.index.scopes, { position: use.point });
  const defs = near.bindings.map((ref) => ref.def);
  if (def && !('tag' in def)) defs.push(def);
  if (defs.length && defs.every(cppNamesConstant)) return 'value';
  if (!def || !defs.every(isType)) return;
  return 'tag' in def || !def.typeParameters?.length ? 'type' : 'template';
}

function namedCategory(argument: string, from: Scope, use: Use): CppArgumentCategory | undefined {
  const memberType = decltypeMemberType(argument, from, use);
  if (memberType !== undefined) return memberType ? 'type' : 'value';
  // The array bound and trailing cv in "Item const" and "Item[2]" do not
  // change the category. Box<int>::value need not be a type like Box<int>.
  const name = normalizeCppTypeName(argument, { preserveGlobal: true });
  if (CPP_FUNDAMENTAL_POINTEE.test(name)) return 'type';
  const angle = name.indexOf('<');
  if (angle >= 0 && (!name.endsWith('>') || />\s*::/.test(name))) return;
  const base = aliasBaseName(name, angle);
  const category = TYPE_NAME.test(base) ? nameCategory(base, from, use) : undefined;
  return angle >= 0 && category === 'template' ? 'type' : category;
}

/** Whether an explicit template argument is a type, a value or a template.
 * Names are looked up at the call, or where the given template was declared. */
export function cppArgumentCategory(
  spelling: string,
  site: { readonly inScope?: ScopeId; readonly atRange?: Position } | undefined,
  scopes: ScopeResolutionIndexes,
  declaredBy?: SymbolDefinition,
): CppArgumentCategory | undefined {
  const written = writtenTypeArgument(spelling);
  if (written !== undefined) return written ? 'type' : 'value';
  const index = byPass.get(scopes);
  if (!index) return;
  const owner = declaredBy?.ownerId && classScope(declaredBy.ownerId, scopes)?.id;
  const id = declaredBy ? (owner ?? index.declaredIn.get(declaredBy.nodeId)) : site?.inScope;
  const from = id && scopes.scopeTree.getScope(id);
  if (!from) return;
  return namedCategory(spelling, from, {
    file: from.filePath,
    point: (declaredBy ? declaredBy.declarationRange : site?.atRange) ?? from.range,
    index: indexForTranslationUnit(index, from.filePath),
  });
}

function matchesAliasArguments(
  spelling: string,
  angle: number,
  arity: AliasArity | undefined,
  from: Scope,
  use: Use,
): boolean {
  if (angle < 0) return arity === undefined;
  if (!arity) return false;
  if (arity.lastValid === spelling) return true;
  let independent = true;
  // In template<Shape T> the captures cannot tell a concept from the type of a value.
  const mayBeConcept = (kind: AliasArity['kinds'][number] | undefined) =>
    typeof kind === 'object' && !lookupType(kind.typeName, from, use);
  const count = aliasArgumentCount(spelling, angle, (argument, i, comparison) => {
    if (mayBeConcept(arity.kinds[i])) return true;
    const needsType = arity.kinds[i] === 'type';
    if (comparison) return !needsType;
    const written = writtenTypeArgument(argument);
    if (written !== undefined) return written === needsType;
    independent = false;
    const category = namedCategory(argument, from, use);
    return !category || (category !== 'value') === needsType;
  });
  if (count === undefined || count < arity.required || count > arity.total) return false;
  if (independent) arity.lastValid = spelling;
  return true;
}

function templateBindings(
  index: AliasIndex,
  site: { readonly inScope: ScopeId; readonly atRange?: Position },
  resolve: ResolveArgument = (name, origin, role) =>
    templateArgumentName(name, origin, site, index, role),
) {
  const shapes: ArgumentShapes = new Map();
  const argumentsOf = templateArgumentKeys(index.scopes, resolve, cppTemplateFacts, shapes);
  return { shapes, argumentsOf };
}

/** Also looks up named constants and enumerators. */
function valueBindings(
  index: AliasIndex,
  site: { readonly inScope: ScopeId; readonly atRange?: Position },
) {
  return templateBindings(
    index,
    site,
    (name, origin, role) =>
      templateArgumentName(name, origin, site, index, role) ??
      (role ? undefined : constantArgumentName(name, origin, site, index)),
  );
}

/** A qualified factory still deduces its arguments in the caller's scope. */
export function cppSameFactoryArgument(
  left: CppDeduction,
  right: CppDeduction,
  site: CppArgumentSite,
  scopes: ScopeResolutionIndexes,
) {
  const index = byPass.get(scopes);
  if (!index) return left.type === right.type ? left : undefined;
  return sameDeducedType(templateBindings(index, site).argumentsOf, site, scopes, left, right);
}

/** Parameter types of f<int>(...), for ranking the overloads of one call. */
export function cppExplicitSignatures(
  candidates: readonly SymbolDefinition[],
  supplied: readonly string[],
  site: CppExplicitSite,
  scopes: ScopeResolutionIndexes,
) {
  const index = byPass.get(scopes);
  if (!index) return;
  return candidates.map((def) =>
    explicitSignature(def, supplied, site, { ...templateBindings(index, site), scopes }),
  );
}

// A lexical forward declaration supplies parameters but owns no methods.
// Only complete it when every other primary names the same class and
// exactly one has a body. An exact or partial specialization still wins.
function completedPrimary(candidates: readonly SymbolDefinition[], index: AliasIndex) {
  const declarations = candidates.filter((def) => !def.templateArguments);
  if (declarations.length < 2) return;
  const body = declarations.find((def) => !forwardTemplate(def));
  const scope = body && classScope(body.nodeId, index.scopes);
  if (
    !scope ||
    !body?.qualifiedName ||
    declarations.some((def) => def !== body && !mergeTemplateDeclarations(def, body, index))
  )
    return;

  // Imported bindings can contain just the two primary declarations.
  // Let the workspace lookup consider any remaining specializations first.
  const name = classSpecializationKey(scope, aliasLeafName(body.qualifiedName), index);
  const group = index.specializations.get(name);
  if (!group) return body;
  const seen = new Set(candidates.map((def) => def.nodeId));
  if (group.all.every(({ id }) => id && seen.has(id))) return body;
}

function mentionsAlias(arg: string, { names }: AliasIndex): boolean {
  return names.has(arg) || !!arg.match(/[A-Za-z_]\w*/g)?.some((name) => names.has(name));
}

/** The body of a class template that is also declared without one. */
export function cppCompletedTemplate(
  candidates: readonly SymbolDefinition[],
  scopes: ScopeResolutionIndexes,
) {
  const index = byPass.get(scopes);
  return index && completedPrimary(candidates, index);
}

// A direct receiver such as Box<Value<1>> can match Box<Alias<N>>.
// Also bind the arguments before falling back to a completed primary.
export function cppAliasSpecializationMatcher(
  primary: SymbolDefinition,
  candidates: readonly SymbolDefinition[],
  wanted: readonly string[],
  { scopeId, scopes }: { readonly scopeId: ScopeId; readonly scopes: ScopeResolutionIndexes },
) {
  if (candidates.length < 2) return;
  const index = byPass.get(scopes);
  if (!index) return;
  const body = completedPrimary(candidates, index);
  // Without a specialization every argument names the body, also an unknown one.
  if (body && !candidates.some((def) => def.templateArguments)) return () => [body];
  const missingDefault = classParameterSlots(primary)[wanted.length]?.defaultType !== undefined;
  const isAliased = (arg: string) => mentionsAlias(arg, index);
  const patternMentionsAlias = (def: SymbolDefinition) => {
    const args = def.templateArguments;
    if (!args) return false;
    const written = cppTemplateFacts(def)?.specializationArguments;
    return written ? isAliased(written) : args.some(isAliased);
  };
  const spelled =
    !missingDefault && !wanted.some(isAliased) && !candidates.some(patternMentionsAlias);
  const kinds = cppTemplateFacts(primary)?.parameterKinds;
  const namesValue = (arg: string, i: number) =>
    !!kinds?.[i] && kinds[i] !== 'type' && writtenTypeArgument(arg) === undefined;
  const hasConstant = !!index.constants && wanted.some((arg, i) => namesValue(arg, i));
  if (spelled && !body && !hasConstant) return;
  return (terms: readonly CppTypeTerm[]) => {
    const site = { inScope: scopeId };
    const bindings = hasConstant ? valueBindings(index, site) : templateBindings(index, site);
    const args = bindings.argumentsOf(primary, terms);
    // Box<std::string> has an argument from outside the project. Without
    // an alias its spelling still decides between the specializations.
    const unknown = spelled ? undefined : ('ambiguous' as const);
    if (!args) return unknown;
    const specs = candidates.filter((def) => def.templateArguments);
    const selected = specializedBase(
      primary,
      specs,
      { ...bindings, wanted: args },
      cppTemplateFacts,
    );
    if (!selected) return unknown;
    if (selected !== primary) return [selected];
    return body ? [body] : [];
  };
}

// A dependent alias must be substituted at each application. Argument names
// belong to the caller. Names in the type-id belong to the declaration.
function instantiateAlias(
  def: SymbolDefinition,
  written: string | undefined,
  scope: Scope,
  use: Use,
  application?: TypeRef,
) {
  if (!def.declaredType) return;
  const { index } = use;
  const { shapes, argumentsOf } = templateBindings(index, {
    inScope: scope.id,
    atRange: use.point,
  });
  const actual = written ? argumentsOf(def, written, application) : undefined;
  if (written && !actual) return;
  const result = argumentsOf(undefined, '<' + def.declaredType + '>', def, actual);
  const arg = result?.length === 1 && result[0];
  if (!arg || arg.isValue) return;
  // A reference preserves its referent's identity. An arrow consumes one
  // pointer and uses the pointee's cv, including for a reference to a pointer.
  let object = arg;
  let indirection: Indirection | undefined = arg.reference;
  const outer = shapes.get(arg.id);
  if (outer?.name === '*') {
    const pointee = outer.args[0];
    if (!pointee || pointee.reference || pointee.isValue) return;
    object = pointee;
    indirection = 'pointer';
  }
  const shape = shapes.get(object.id);
  const target = index.scopes.defs.get(shape?.name ?? object.id);
  if (!target || !isClassLike(target.type)) return;
  const arity = shape?.args.length;
  if (
    arity !== target.typeParameters?.length &&
    (arity === undefined || arity !== cppTemplateFacts(target)?.parameterSlots?.length)
  )
    return;
  const applied = shape && { wanted: shape.args, shapes, argumentsOf };
  return { target, cv: object.cv, applied, indirection };
}

interface AliasTarget {
  readonly target: SymbolDefinition;
  readonly applied?: BoundTemplate;
  readonly cv?: CppImplicitObject['cv'];
  readonly template?: SymbolDefinition;
  readonly indirection?: Indirection;
}

function aliasTargetAtUse(
  def: SymbolDefinition,
  spelling: string,
  angle: number,
  scope: Scope,
  use: Use,
  call: Use,
  application?: TypeRef,
): AliasTarget | undefined {
  const { index } = use;
  const arity = index.templateArities.get(def.nodeId);
  if (!arity && def.typeParameters?.length) {
    return angle < 0
      ? undefined
      : instantiateAlias(def, spelling.slice(angle), scope, use, application);
  }
  if (!matchesAliasArguments(spelling, angle, arity, scope, use)) return;
  const target = chaseAlias(def, call);
  if (!target) return;
  return {
    target,
    template: index.templateAliases.get(def.nodeId),
    cv: index.qualifiers.get(def.nodeId),
    indirection: index.indirections.get(def.nodeId),
  };
}

// A specialization may be declared after the alias and before its use.
// Select members with the same structural ordering as a qualified base.
function aliasSpecialization(
  binding: AliasTarget,
  scope: Scope,
  call: Use,
  qualified: boolean,
): AliasTarget | undefined {
  const { target, template } = binding;
  if (!template && !binding.applied) return binding;
  const specs = qualified
    ? undefined
    : visibleSpecializations(target, call.file, call.point, call.index);
  if (specs === null) return;
  if (!qualified && !specs) return binding;
  const applied =
    binding.applied ?? (template && instantiateAlias(template, undefined, scope, call)?.applied);
  if (!applied) return;
  // For d.A::f the inheritance walk needs the primary and the substituted
  // arguments. A = Pointer<int> can designate Box<int*>, not Box<int>.
  if (!specs) return { ...binding, applied };
  const unread = unreadSpecializations(target, specs, applied, cppTemplateFacts);
  const readable = specs.filter((spec) => !unread.includes(spec));
  const selected = specializedBase(target, readable, applied, cppTemplateFacts);
  // Box<std::string> cannot be the specialization for an argument that is known here.
  const isKnown = applied.wanted?.every((arg) => arg && (!arg.isValue || isFixedValue(arg.id)));
  if (!selected || (selected === target && unread.length && !isKnown)) return;
  return { ...binding, target: selected };
}

function isAliasVisible(def: SymbolDefinition, target: SymbolDefinition, call: Use): boolean {
  if (def.ownerId && def.ownerId === target.ownerId) return true;
  // A call inside a header can depend on a declaration supplied before
  // the include. Require the same evidence as at the alias declaration.
  return visible(target.filePath, target.declarationRange, call, true);
}

// Validate explicit arguments and bind defaults in the primary's scope
// before selecting a specialization, including for a global factory result.
function appliedClassTarget(
  def: SymbolDefinition,
  spelling: string,
  angle: number,
  scope: Scope,
  use: Use,
  application?: TypeRef,
  call?: Use,
): AliasTarget | undefined {
  if (!matchesAliasArguments(spelling, angle, templateArityOf(def), scope, use)) return;
  const bindings = templateBindings(use.index, { inScope: scope.id, atRange: use.point });
  const wanted = bindings.argumentsOf(def, spelling.slice(angle), application);
  if (wanted && !wanted.includes(undefined))
    return { target: def, applied: { ...bindings, wanted } };
  // A decltype-specifier names a type even when the term parser cannot
  // bind its expression. A default can likewise be a named constant. The
  // primary alone suffices for member lookup only if no visible
  // specialization can change the owner at this call.
  const named = baseArguments(spelling)?.every(
    (arg) => /^decltype\s*\(\s*[^)\s]/.test(arg) && decltypeArgument(arg),
  );
  if (named && call && visibleSpecializations(def, call.file, call.point, call.index) === undefined)
    return { target: def };
}

/** The class that S* make() returns need only be complete at its call. */
function completeAt(found: ReturnType<typeof lookupType>, call: Use | undefined) {
  return found && 'tag' in found ? call && completeTag(found, call) : found;
}

function resolveAlias(
  spelling: string,
  scopeId: ScopeId,
  position: Position | undefined,
  index: AliasIndex,
  site?: { readonly inScope: ScopeId; readonly atRange?: Position; readonly application?: TypeRef },
  receiver?: SymbolDefinition,
  includeClass = receiver !== undefined,
) {
  const angle = spelling.indexOf('<');
  const base = aliasBaseName(spelling, angle);
  if (!TYPE_NAME.test(base)) return;
  const scope = index.scopes.scopeTree.getScope(scopeId);
  if (!scope) return;
  const caller = site?.atRange && index.scopes.scopeTree.getScope(site.inScope);
  const { filePath: file } = caller || scope;
  index = indexForTranslationUnit(index, file);
  const use = {
    file: scope.filePath,
    point: position ?? scope.range,
    index,
    templateName: angle >= 0,
    incomplete: includeClass,
  };
  const atCall = site?.atRange && { file, point: site.atRange, index };
  const def = completeAt(lookupType(base, scope, use, receiver), atCall);
  if (def === undefined) return;
  if (!def || 'tag' in def) return null;
  const alias = isAlias(def);
  if (!alias && (!includeClass || !isClassLike(def.type))) return;
  const call = atCall || use;
  let binding: AliasTarget | undefined;
  if (alias) binding = aliasTargetAtUse(def, spelling, angle, scope, use, call, site?.application);
  else if (!receiver && angle >= 0)
    binding = appliedClassTarget(def, spelling, angle, scope, use, site?.application, call);
  else binding = { target: def };
  if (!binding || !isAliasVisible(def, binding.target, call)) return null;
  const result = aliasSpecialization(binding, scope, call, !!receiver);
  return result ? { ...result, file: call.file, definition: def } : null;
}

function enclosingFunction(site: Pick<ReferenceSite, 'inScope'>, scopes: ScopeResolutionIndexes) {
  let scope = scopes.scopeTree.getScope(site.inScope);
  while (scope && scope.kind !== 'Function') {
    if (scope.parent === null || scope.kind === 'Namespace' || scope.kind === 'Module') return;
    scope = scopes.scopeTree.getScope(scope.parent);
  }
  return scope;
}

/** An out-of-line definition has a qualified method name rather than a
 * lexical class scope. Resolve the owner in its declaration context. */
function cppDetachedCallerId(site: Pick<ReferenceSite, 'inScope'>, scopes: ScopeResolutionIndexes) {
  const index = byPass.get(scopes);
  const scope = enclosingFunction(site, scopes);
  if (!index || !scope?.parent) return;
  const owner = detachedClass(scope, scopes.scopeTree.getScope(scope.parent), {
    file: scope.filePath,
    point: scope.range,
    index,
  });
  if (owner && !('tag' in owner) && isClassLike(owner.type)) return owner.nodeId;
}

function classScope(id: DefId | undefined, scopes: ScopeResolutionIndexes) {
  const key = id && cppClassScopeId(scopes, id);
  return key === undefined ? undefined : scopes.scopeTree.getScope(key);
}

/** Reuse a spelling only if it denotes the argument selected by the C++ binder.
 * An alias can reorder or repeat arguments, but T alone cannot spell T*. */
function baseArgumentSpellings(
  bound: BoundTemplate,
  candidates: readonly string[],
  index: AliasIndex,
) {
  const keys = bound.argumentsOf(undefined, '<' + candidates.join(',') + '>');
  if (!keys) return null;
  // Wrapped<T> = Base<T*> supplies T but the base needs T*. Qualify each
  // declaration in the bound type before looking it up in the derived class.
  const terms = argumentTerms(bound.wanted, bound.shapes, (id) => {
    const type = index.scopes.defs.get(id);
    return type?.qualifiedName ? '::' + definitionQualifiedName(type).replaceAll('.', '::') : id;
  });
  const result: string[] = [];
  for (const [i, arg] of bound.wanted.entries()) {
    if (!arg) return null;
    const spelling = terms && canonicalCppTypeTerm(terms[i]);
    if (
      spelling &&
      sameTemplateArguments([arg], bound.argumentsOf(undefined, '<' + spelling + '>'))
    ) {
      result.push(spelling);
      continue;
    }
    const slot = keys.findIndex((key) => sameTemplateArguments([arg], [key]));
    if (slot < 0) return null;
    result.push(candidates[slot]);
  }
  return result;
}

// A dependent parameter has no concrete argument identity yet. Only forward
// it unchanged if the enclosing class declares a parameter of the right kind.
// A forwarded parameter can be wrapped in cv, pointers or references.
// Do not rebind a qualified name or an enclosing template in the child.
function forwardedParameterName(spelling: string) {
  if (!/[&*\s]/.test(spelling)) return spelling;
  let term = parseCppTypeTerm(spelling);
  while (term?.kind === 'lvalue-ref' || term?.kind === 'rvalue-ref') term = term.target;
  while (term?.kind === 'pointer') term = term.pointee;
  return term?.kind === 'named' && !term.qualifier ? term.name : undefined;
}

/** The type binder does not look up named values. An enumerator has no declared type. */
function namesValue(name: string, from: Scope, use: Use) {
  const { point: position, index } = use;
  if (findReceiverTypeBinding(from.id, name, index.scopes, { position })) return true;
  if (namedCategory(name, from, use) === 'value') return true;
  const site = { inScope: from.id, atRange: position };
  return constantArgumentName(name, undefined, site, index) !== undefined;
}

function canForwardBaseArguments(
  def: SymbolDefinition,
  supplied: readonly string[],
  fixedDefaults: readonly number[],
  from: Scope,
  use: Use,
) {
  const kinds = cppTemplateFacts(def)?.parameterKinds;
  const child = findEnclosingClassDef(from.id, use.index.scopes);
  if (!child || kinds?.length !== supplied.length) return false;
  const { argumentsOf } = templateBindings(use.index, { inScope: from.id, atRange: use.point });
  const keys = argumentsOf(undefined, '<' + supplied.join(',') + '>');
  if (!keys) return false;
  if (fixedDefaults.length) {
    const defaults = '<' + fixedDefaults.map((i) => supplied[i]).join(',') + '>';
    const written = fixedDefaults.map((i) => keys[i]);
    if (!sameTemplateArguments(written, argumentsOf(undefined, defaults, def))) return false;
  }
  const facts = cppTemplateFacts(child);
  const params = classParameterSlots(child);
  return supplied.every((name, i) => {
    const key = keys[i];
    if (key) return !!key.isValue === (kinds[i] !== 'type');
    const forwarded = kinds[i] === 'type' ? forwardedParameterName(name) : name;
    const slot = forwarded ? params.findIndex((param) => param.name === forwarded) : -1;
    const kind = slot >= 0 ? facts?.parameterKinds?.[slot] : undefined;
    if (kind) return (kind === 'type') === (kinds[i] === 'type');
    return kinds[i] !== 'type' && namesValue(name, from, use);
  });
}

function fixedBaseArguments(
  instance: AliasTarget | undefined,
  args: readonly string[],
  index: AliasIndex,
) {
  const bound = instance?.applied;
  if (!bound) return null;
  // The primary may supply defaults omitted from the fixed alias.
  const written = bound.argumentsOf(instance.target, '<' + args.join(',') + '>');
  return sameTemplateArguments(bound.wanted, written)
    ? args
    : baseArgumentSpellings(bound, args, index);
}

function aliasBaseArguments(
  def: SymbolDefinition,
  typeArguments: readonly string[] | undefined,
  from: Scope,
  use: Use,
  instance?: AliasTarget,
) {
  const template = instance ? def : use.index.templateAliases.get(def.nodeId);
  const params = classParameterSlots(def);
  const isTemplate = params.length > 0;
  if (isTemplate !== (typeArguments !== undefined)) return null;
  const suffix = typeArguments && '<' + typeArguments.join(',') + '>';
  if (!template) {
    // In Handle<int> with "template<class T> using Handle = Base", the
    // arguments belong to Handle alone. Base receives no arguments.
    if (!suffix) return;
    const arity = use.index.templateArities.get(def.nodeId);
    return matchesAliasArguments(suffix, 0, arity, from, use) ? undefined : null;
  }
  const args = template.declaredType && baseArguments(template.declaredType);
  if (!args) return null;

  instance ??= instantiateAlias(template, suffix, from, use);
  if (!typeArguments) return fixedBaseArguments(instance, args, use.index);

  const defaults = params
    .slice(typeArguments.length)
    .flatMap((p) => (p.defaultType ? [p.defaultType] : []));
  const supplied = [...typeArguments, ...defaults];
  if (instance?.applied)
    return baseArgumentSpellings(instance.applied, [...supplied, ...args], use.index);
  if (args.length !== params.length || !params.every((p, i) => p.name === args[i])) return null;
  const fixedDefaults = expandForwardedDefaults(params, supplied, typeArguments.length);
  if (!fixedDefaults) return null;
  return canForwardBaseArguments(def, supplied, fixedDefaults, from, use) ? supplied : null;
}

// In A<X> with U = T and V = U, both defaults denote X in the derived
// class. Only fixed defaults need to agree with lookup at the alias.
function expandForwardedDefaults(
  params: readonly CppParameterSlot[],
  supplied: string[],
  start: number,
) {
  const fixedDefaults: number[] = [];
  for (let i = start; i < supplied.length; i++) {
    const raw = supplied[i];
    const name = forwardedParameterName(raw);
    const slot = params.findIndex((p) => p.name && p.name === name);
    if (!name || slot < 0 || slot >= i) fixedDefaults.push(i);
    else if (raw === name) supplied[i] = supplied[slot];
    else {
      const bound = parseCppTypeTerm(supplied[slot]);
      if (!bound) return null;
      const spelling = substituteBindingsInRawType(raw, new Set([name]), new Map([[name, bound]]));
      if (!spelling || spelling.length > 4096) return null;
      supplied[i] = spelling;
    }
  }
  return fixedDefaults;
}

type DirectBaseLookup = 'namespace' | 'default' | 'ambiguous' | 'specialized';

function writtenBase(spelling: string, args: readonly string[] | undefined) {
  return args ? spelling + '<' + args.join(',') + '>' : spelling;
}

// A namespace qualifier or an omitted default can change the selected
// declaration even when the base itself is not a type alias.
function directBaseTarget(
  base: SymbolDefinition,
  spelling: string,
  args: readonly string[] | undefined,
  from: Scope,
  point: Position,
  index: AliasIndex,
  direct: DirectBaseLookup,
) {
  if (!isClassLike(base.type) || !base.qualifiedName) return;
  // In "struct Node : List", List can be the injected name of its own template.
  if (!args && base.typeParameters?.length) return direct === 'ambiguous' ? undefined : null;
  const written = writtenBase(spelling, args);
  const selected = resolveAlias(written, from.id, point, index, undefined, undefined, true);
  if (!selected) return direct === 'namespace' ? null : undefined;
  const id = selected.target.nodeId;
  return {
    id,
    name: aliasLeafName(base.qualifiedName),
    typeArguments: args,
    primary: id === base.nodeId ? undefined : base,
  };
}

// Select at the base specifier: a specialization can appear between the
// alias and the derived class. Its injected name starts the inheritance walk.
function selectedBase(
  target: SymbolDefinition,
  written: string,
  from: Scope,
  use: Use,
  index: AliasIndex,
) {
  const specialized = visibleSpecializations(target, use.file, use.point, use.index) !== undefined;
  return specialized ? resolveAlias(written, from.id, use.point, index)?.target : target;
}

interface SelectedBase {
  readonly id: string;
  readonly name: string;
  readonly typeArguments?: readonly string[];
  /** The primary template of a selected specialization. */
  readonly primary?: SymbolDefinition;
  readonly inSpecialization?: boolean;
}

function baseAliasTarget(
  spelling: string,
  args: readonly string[] | undefined,
  from: Scope,
  point: Position,
  index: AliasIndex,
  direct?: DirectBaseLookup,
) {
  const use = {
    file: from.filePath,
    point,
    templateName: !!args,
    index: indexForTranslationUnit(index, from.filePath),
  };
  const alias = lookupType(spelling, from, use);
  if (!alias || 'tag' in alias) return direct === 'namespace' ? null : undefined;
  if (!isAlias(alias))
    return direct && directBaseTarget(alias, spelling, args, from, point, index, direct);
  const primary = chaseAlias(alias, use);
  // A dependent alias chain may need its arguments to identify the primary.
  const instance =
    !primary && args ? instantiateAlias(alias, '<' + args.join(',') + '>', from, use) : undefined;
  const target = primary ?? instance?.target;
  if (
    !target?.qualifiedName ||
    instance?.indirection ||
    use.index.indirections.has(alias.nodeId) ||
    !isAliasVisible(alias, target, use)
  )
    return null;
  const typeArguments = aliasBaseArguments(alias, args, from, use, instance);
  if (typeArguments === null) return null;
  const selected = typeArguments
    ? selectedBase(target, writtenBase(spelling, args), from, use, index)
    : target;
  if (!selected) return null;
  const id = selected.nodeId;
  if (id === target.nodeId && forwardTemplate(target)) return null;
  return {
    id,
    name: aliasLeafName(target.qualifiedName),
    typeArguments,
    primary: id === target.nodeId ? undefined : target,
  };
}

// [temp.local] Within a specialization, the injected class name denotes
// that specialization. Without a local binding the shared heritage walk
// would climb to the enclosing namespace and bind the primary instead.
function bindSpecializedBase(
  scopes: ScopeResolutionIndexes,
  scope: ScopeId,
  name: string,
  def: SymbolDefinition,
) {
  const additions = scopes.bindingAugmentations as Map<ScopeId, Map<string, BindingRef[]>>;
  let local = additions.get(scope);
  if (!local) {
    local = new Map();
    additions.set(scope, local);
  }
  // A constructor has the same name. With a range, the class is added beside it.
  const { declarationRange } = def;
  if (!local.has(name))
    local.set(name, [{ def, origin: 'local', ...(declarationRange && { declarationRange }) }]);
}

function resolveCppBaseAlias(
  site: ReferenceSite,
  index: AliasIndex,
  scopes: ScopeResolutionIndexes,
  direct?: DirectBaseLookup,
) {
  const from = scopes.scopeTree.getScope(site.inScope);
  if (!from) return;
  const base = baseAliasTarget(
    site.rawQualifiedName ?? site.name,
    site.typeArguments,
    from,
    site.atRange,
    index,
    direct,
  );
  if (base === undefined) return;
  if (base === null) return null;
  const replacement = replacedBase(site, base, index, scopes);
  // Without a replacement, the shared lookup still finds the primary template.
  const keepsPrimary = direct === 'ambiguous' || (direct === 'specialized' && !base.primary);
  return replacement ?? (keepsPrimary ? undefined : null);
}

function replacedBase(
  site: ReferenceSite,
  base: SelectedBase,
  index: AliasIndex,
  scopes: ScopeResolutionIndexes,
): ReferenceSite | undefined {
  const { id, name, typeArguments } = base;
  const lookupScope = cppClassScopeId(index.scopes, id);
  const child = findEnclosingClassDef(site.inScope, scopes);
  if (!child || !lookupScope) return;
  const definition = scopes.defs.get(id);
  if (definition?.templateArguments) bindSpecializedBase(scopes, lookupScope, name, definition);
  const resolved = resolveInheritanceBaseInScope(lookupScope, name, scopes, undefined, child, {
    purpose: 'type',
    position: site.atRange,
  });
  if (resolved?.nodeId !== id) return;
  recordCppBaseAlias(child, site, base);
  return { ...site, name, lookupScope, rawQualifiedName: undefined, typeArguments };
}

/** The declarations of each base name. The arity is the largest that a default
 * can complete. Unrelated templates can share the name, so a smaller one must
 * not replace it. */
function baseDeclarations(files: readonly ParsedFile[], names: ReadonlySet<string>) {
  const arities = new Map<string, number>();
  const namespaces = new Map<string, Set<string>>();
  const specialized = new Set<string>();
  let hasAlias = false;
  const add = (def: SymbolDefinition & DefinitionNamespaces) => {
    if (!def.qualifiedName) return;
    const name = aliasLeafName(def.qualifiedName);
    if (!names.has(name)) return;
    if (isAlias(def)) hasAlias = true;
    else if (isClassLike(def.type)) {
      const arity = def.typeParameters?.length ? templateArityOf(def) : undefined;
      if (arity && arity.required < arity.total)
        arities.set(name, Math.max(arity.total, arities.get(name) ?? 0));
      if (def.templateArguments) specialized.add(name);
      if (def.qualifiedName !== name) return;
      const declared = namespaces.get(name) ?? new Set();
      namespaces.set(name, declared.add(def.graphNamespacePrefix ?? def.namespacePrefix ?? ''));
    }
  };
  for (const file of files) file.localDefs.forEach(add);
  return { hasAlias, arities, namespaces, specialized };
}

/** The class that O<int>::I names if the arguments select a specialization of O,
 * or that A::I names if A is an alias of a class. Otherwise the path is enough. */
function nestedBase(site: ReferenceSite, index: AliasIndex): SelectedBase | null | undefined {
  const path = site.rawQualifiedName ?? '';
  const parts = splitQualifiedSegments(path);
  const applied = parts.findIndex((part) => part.includes('<') || index.names.has(part)) + 1;
  if (!applied || applied === parts.length) return;
  const outer = (path.startsWith('::') ? '::' : '') + parts.slice(0, applied).join('::');
  const owner = resolveAlias(outer, site.inScope, site.atRange, index, undefined, undefined, true);
  if (!owner || owner.indirection) return;
  const inSpecialization = !!owner.target.templateArguments;
  if (!inSpecialization && !isAlias(owner.definition)) return;
  let target = owner.target;
  for (const name of parts.slice(applied)) {
    const members = classScope(target.nodeId, index.scopes)?.bindings.get(name) ?? [];
    const [id, ...others] = new Set(
      members.filter(({ def }) => isClassLike(def.type)).map(({ def }) => def.nodeId),
    );
    const member = id && !others.length && index.scopes.defs.get(id);
    // The specialization can inherit it. The class in the primary is not meant.
    if (!member) return inSpecialization ? null : undefined;
    target = member;
  }
  return {
    id: target.nodeId,
    name: site.name,
    typeArguments: site.typeArguments,
    inSpecialization,
  };
}

/** Bases needing the full lookup even though they do not name a type alias. */
function directBaseLookups(
  files: readonly ParsedFile[],
  bases: readonly ReferenceSite[],
  { arities, namespaces, specialized }: ReturnType<typeof baseDeclarations>,
) {
  const qualifiers = new Set<string>();
  // Only a qualified base can go through a namespace alias.
  for (const file of bases.some((site) => site.rawQualifiedName) ? files : []) {
    for (const { alias } of usingDeclarations(file)) if (alias) qualifiers.add(alias);
  }
  const reasonFor = (site: ReferenceSite): DirectBaseLookup | undefined => {
    const parts = site.rawQualifiedName?.split('::').slice(0, -1);
    if (parts?.some((name) => qualifiers.has(name))) return 'namespace';
    const args = site.typeArguments;
    if (args && args.length < (arities.get(site.name) ?? 0)) return 'default';
    if (args && specialized.has(site.name)) return 'specialized';
    // A file can declare the name in several namespaces, and each of them has
    // an entry in its module scope. Only the full lookup tells them apart.
    if (!parts && (namespaces.get(site.name)?.size ?? 0) > 1) return 'ambiguous';
  };
  const direct = new Map<ReferenceSite, DirectBaseLookup>();
  for (const site of bases) {
    const reason = reasonFor(site);
    if (reason) direct.set(site, reason);
  }
  return direct;
}

/** Inheritance runs before namespace siblings and inherited members exist.
 * Only build a temporary view when a base can actually name an alias.
 * Keep using-declaration bindings out of the shared pre-inheritance model. */
export function refineCppAliasBases(
  files: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
  replacements: Map<ReferenceSite, ReferenceSite>,
) {
  const written = scopes.referenceSites.filter(
    (site) => site.kind === 'inherits' && !site.unresolvedInheritanceBase,
  );
  if (!written.length) return;
  // Only the lookup of a specialization needs the arguments inside a path.
  const bases = written.map((site) => {
    if (!site.rawQualifiedName?.includes('<')) return site;
    const base = { ...site, rawQualifiedName: cppPathWithoutArguments(site.rawQualifiedName) };
    replacements.set(site, base);
    return base;
  });
  const isNested = bases.some((site, i) => site !== written[i]);
  const names = new Set(
    bases.flatMap(({ name, rawQualifiedName: path }) =>
      path ? splitQualifiedSegments(path) : [name],
    ),
  );
  const declared = baseDeclarations(files, names);
  const direct = directBaseLookups(files, bases, declared);
  if (!declared.hasAlias && !direct.size && !isNested) return;

  const early = { ...scopes, bindingAugmentations: new Map() };
  populateCppUsingBindings(files, early);
  const isNeeded = isNested || direct.size > 0;
  const index = indexTypeAliases(files, early, cppHasNestedConversions(files), isNeeded);
  if (!index) return;
  for (const [i, site] of bases.entries()) {
    const nested = nestedBase(written[i], index);
    let base = nested && replacedBase(written[i], nested, index, scopes);
    if (base === undefined && (direct.has(site) || index.names.has(site.name)))
      base = resolveCppBaseAlias(site, index, scopes, direct.get(site));
    if (base !== undefined)
      replacements.set(written[i], base ?? { ...site, unresolvedInheritanceBase: true });
  }
}

function sameParameters(left: SymbolDefinition, right: SymbolDefinition): boolean {
  const a = left.parameterTypes;
  const b = right.parameterTypes;
  return !!a && a.length === b?.length && a.every((item, i) => item === b[i]);
}

/** A friend function belongs to the enclosing namespace. Its prototype
 * is captured as a Function in the granting class, unlike a Method. */
function grantsFriendAccess(declaring: DefId, inScope: ScopeId, scopes: ScopeResolutionIndexes) {
  const host = classScope(declaring, scopes);
  const fn = enclosingFunction({ inScope }, scopes)?.ownedDefs.find((d) => d.type === 'Function');
  if (!host || !fn?.qualifiedName) return false;
  const name = fn.qualifiedName.split('.').at(-1);
  if (!name) return false;
  return host.bindings.get(name)?.some(({ def }) => {
    if (def.type !== 'Function' || def.ownerId !== declaring || !sameParameters(def, fn))
      return false;
    const ns = def.qualifiedName?.split('.').slice(0, -2).join('.') ?? '';
    return fn.qualifiedName === key(ns, name) && fn.namespacePrefix === def.namespacePrefix;
  });
}

export function cppAccessCaller(
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
): CppAccessContext {
  const lexical = findEnclosingClassDef(inScope, scopes);
  const caller = lexical?.nodeId ?? cppDetachedCallerId({ inScope }, scopes);
  const method =
    caller && cppHasMemberFriends(caller)
      ? enclosingFunction({ inScope }, scopes)?.ownedDefs.find((d) => d.type === 'Method')
      : undefined;
  // A nested class has its enclosing class's access to protected type names.
  // Keep the actual caller for non-static member object checks.
  const canAccess = (declaring: string, protectedType = false) => {
    if (!caller) return !!grantsFriendAccess(declaring, inScope, scopes);
    const granted = (id: DefId) =>
      id === declaring ||
      cppClassGrantsFriendship(declaring, id, id === caller ? method : undefined) ||
      (protectedType && scopes.methodDispatch.mroFor(id).includes(declaring));
    if (granted(caller)) return true;
    let parent = (lexical ?? scopes.defs.get(caller))?.ownerId;
    if (!parent) return false;
    const seen = new Set<DefId>();
    while (parent && !seen.has(parent)) {
      if (granted(parent)) return true;
      seen.add(parent);
      parent = scopes.defs.get(parent)?.ownerId;
    }
    return false;
  };
  return {
    caller,
    // Sibling overloads and free functions can have different grants.
    cacheKey: method?.nodeId ?? caller ?? inScope,
    canAccessPrivate: canAccess,
    canNameProtectedType: (declaring) => canAccess(declaring, true),
  };
}

/** Out-of-line definitions omit static. Use the matching class declaration
 * to decide whether an unqualified body has an implicit object. */
function detachedObject(method: SymbolDefinition, owner: DefId, scopes: ScopeResolutionIndexes) {
  const name = method.qualifiedName?.split('.').at(-1);
  if (!name) return;
  const declarations = classScope(owner, scopes)
    ?.bindings.get(name)
    ?.filter(({ def }) => {
      if (def.type !== 'Method' || !sameParameters(def, method)) return false;
      // A cv- or ref-qualified body already carries its own object. For a
      // plain definition, exclude qualified siblings before checking uniqueness.
      const object = cppMethodObject(def);
      return !object || (object.cv === 'none' && !object.category);
    });
  if (declarations?.length === 1) return cppMethodObject(declarations[0].def);
}

/** BaseAlias::f() inside a non-static member uses *this, an lvalue
 * with the enclosing method's qualifiers, even in an && member. */
function implicitObject(
  site: ReferenceSite,
  owner: DefId,
  scopes: ScopeResolutionIndexes,
): CppImplicitObject | undefined {
  const scope = enclosingFunction(site, scopes);
  const method = scope?.ownedDefs.find((def) => def.type === 'Method');
  if (!method) return;
  const caller = method.ownerId ?? cppDetachedCallerId(site, scopes);
  if (!caller || (caller !== owner && !scopes.methodDispatch.mroFor(caller).includes(owner)))
    return;
  const object =
    cppMethodObject(method) ?? (!method.ownerId && detachedObject(method, caller, scopes));
  if (object && !object.isStatic) return { cv: object.cv, category: 'lvalue' };
}

type FactoryResult = (site: ReferenceSite) => TypeRef | undefined;

function resolveFileReceivers(
  file: ParsedFile,
  index: AliasIndex,
  factory: FactoryResult,
): ReferenceSite[] | undefined {
  let sites: ReferenceSite[] | undefined;
  for (let i = 0; i < file.referenceSites.length; i++) {
    const site = file.referenceSites[i];
    const receiver = site.explicitReceiver;
    if (!receiver || receiver.typeId !== undefined) continue;
    const result = factory(site);
    const owner = result
      ? cppAliasReceiverOwner(result, index.scopes, site)
      : cppQualifiedAliasOwner(receiver.name, site, index);
    if (owner === undefined) continue;
    const object = owner && !result && implicitObject(site, owner.nodeId, index.scopes);
    if (object) recordCppAliasObject(index.scopes, site.atRange, object);
    sites ??= file.referenceSites.slice();
    sites[i] = { ...site, explicitReceiver: { ...receiver, typeId: owner?.nodeId ?? null } };
  }
  return sites;
}

/** Attach the type to this pass's sites without changing cached captures.
 * An exact receiver uses the ordinary member, overload and inheritance
 * lookup. A null type blocks unrelated class and namespace fallbacks. */
export function resolveCppAliasReceivers(
  files: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
  factory: FactoryResult,
): ReadonlyMap<string, readonly ReferenceSite[]> {
  const replacements = new Map<string, readonly ReferenceSite[]>();
  const index = byPass.get(scopes);
  if (!index) return replacements;
  for (const file of files) {
    const sites = resolveFileReceivers(file, index, factory);
    if (sites) replacements.set(file.filePath, sites);
  }
  return replacements;
}

/** A nested class is a different type in each instance of its template, so an
 * alias of it needs the enclosing arguments. Lookup of the target already
 * rejects template parameters. */
function namesTemplateMember(alias: SymbolDefinition, owner: SymbolDefinition, use: Use) {
  const { scopes } = use.index;
  const tokens = [...cppTemplateTokens(alias.declaredType ?? '')];
  let member = false;
  let scope = classScope(owner.nodeId, scopes);
  while (scope?.kind === 'Class') {
    const { bindings, ownedDefs, parent } = scope;
    member ||= tokens.some(([token, bindable]) => bindable && bindings.has(token));
    const type = ownedDefs.find((def) => isClassLike(def.type));
    if (member && type?.typeParameters?.length) return true;
    scope = parent ? scopes.scopeTree.getScope(parent) : undefined;
  }
  return false;
}

/** Whether Outer<int> in Outer<int>::Inner is the instance that encloses the
 * class. Undefined if the written name cannot be compared. */
function namesInstance({ name, from, at }: SpecializedMember, enclosing: BoundTemplate) {
  if (!name) return;
  const rawName = name.slice(0, name.lastIndexOf('::'));
  const actual = enclosing.argumentsOf(undefined, '<' + rawName + '>', {
    rawName,
    declaredAtScope: from,
    lookupPosition: at,
    source: 'annotation',
  });
  if (actual?.length !== 1 || !actual[0]) return;
  return sameTemplateArguments(enclosing.wanted, actual);
}

/** template<> struct Outer<int>::Inner replaces Inner in that instance only.
 * Null means that a specialization may apply but cannot be compared or is not
 * known to precede the use. */
function specializedBodies(member: SymbolDefinition, instance: BoundTemplate, use: Use) {
  const { scopes, specializedMembers } = use.index;
  const owner = member.ownerId ? scopes.defs.get(member.ownerId) : undefined;
  if (!owner?.qualifiedName || !member.qualifiedName) return null;
  const template = aliasLeafName(owner.qualifiedName);
  const group = specializedMembers.get(aliasLeafName(member.qualifiedName));
  const bodies: Scope[] = [];
  for (const entry of candidates(group, use)) {
    if (entry.template !== undefined && entry.template !== template) continue;
    const same = namesInstance(entry, instance);
    if (same === false) continue;
    const body = scopes.scopeTree.getScope(entry.body);
    if (!same || !body || !visible(entry.file, entry.at, use)) return null;
    bodies.push(body);
  }
  return bodies;
}

/** The body of Outer<int>::Inner is written outside Outer. Its lookup would
 * miss a member of Outer and could find an unrelated type of the same name. */
function namesEnclosingMember(
  alias: SymbolDefinition,
  body: Scope,
  primary: SymbolDefinition,
  use: Use,
) {
  const { scopeTree } = use.index.scopes;
  const names = [...cppTemplateTokens(alias.declaredType ?? '')]
    .filter(([, bindable]) => bindable)
    .map(([name]) => name);
  if (names.some((name) => body.bindings.has(name))) return true;
  let parent = classScope(primary.nodeId, use.index.scopes)?.parent;
  for (;;) {
    const scope = parent ? scopeTree.getScope(parent) : undefined;
    if (scope?.kind !== 'Class') return false;
    if (names.some((name) => classMember(scope, name, use, true, scope) !== undefined)) return true;
    parent = scope.parent;
  }
}

function specializedArgumentMember(
  bodies: readonly Scope[],
  primary: SymbolDefinition,
  name: string,
  use: Use,
) {
  // A separate declaration of the specialization has no members.
  const declaring = bodies.filter((body) => body.bindings.has(name));
  if (declaring.length !== 1) return;
  const [body] = declaring;
  const member = lookupAt(body, name, use);
  if (!member || 'tag' in member || member.typeParameters?.length) return;
  if (!isAlias(member)) return member.nodeId;
  if (!namesEnclosingMember(member, body, primary, use)) return member;
}

// A specialization can redeclare or omit the primary's nested class.
function nestedArgumentMember(binding: MemberRole, name: string, from: Scope, use: Use) {
  const { target, enclosing } = binding;
  const bodies = enclosing ? specializedBodies(target, enclosing, use) : [];
  if (!bodies) return;
  if (bodies.length) return specializedArgumentMember(bodies, target, name, use);
  const owner = aliasSpecialization(binding, from, use, false)?.target;
  if (!owner) return;
  const member = qualified(owner, name, use, from);
  if (!member || typeof member === 'string' || 'tag' in member) return;
  if (member.ownerId !== owner.nodeId || member.typeParameters?.length) return;
  if (!isAlias(member)) return member.nodeId;
  // A fixed alias has its own declaration scope. A dependent alias would
  // additionally require the enclosing class's parameter bindings.
  if (!namesTemplateMember(member, owner, use)) return member;
}

/** The base specifier, receiver declaration and written qualifier can each
 * name a different type with the same spelling. Look up each at its source. */
function argumentLookup(
  origin: Origin,
  site: { readonly inScope: ScopeId; readonly atRange?: Position },
  index: AliasIndex,
): { readonly from: Scope; readonly use: Use } | undefined {
  const { scopes } = index;
  let id: ScopeId | null | undefined = site.inScope;
  let point: Position | undefined = site.atRange;
  if (origin) {
    if ('nodeId' in origin) {
      id =
        index.declaredIn.get(origin.nodeId) ??
        classScope(origin.nodeId, scopes)?.parent ??
        classScope(origin.ownerId, scopes)?.id;
      point = origin.nameRange ?? origin.declarationRange;
    } else {
      id = origin.declaredAtScope;
      point = origin.lookupPosition ?? origin.bindingRange;
    }
  }
  const from = id && scopes.scopeTree.getScope(id);
  if (!from) return;
  const unit = scopes.scopeTree.getScope(site.inScope)?.filePath ?? from.filePath;
  const use = {
    file: from.filePath,
    point: point ?? from.range,
    index: indexForTranslationUnit(index, unit),
    declaring: origin && 'nodeId' in origin ? origin.nodeId : undefined,
  };
  return { from, use };
}

function templateArgumentName(
  name: string,
  origin: Origin,
  site: { readonly inScope: ScopeId; readonly atRange?: Position },
  index: AliasIndex,
  role?: ArgumentRole,
) {
  if (role === 'receiver' && !index.names.has(aliasLeafName(name))) return;
  const lookup = argumentLookup(origin, site, index);
  if (!lookup) return;
  const { from } = lookup;
  const use = { ...lookup.use, templateName: role === 'template' };
  if (typeof role === 'object') return nestedArgumentMember(role, name, from, use);
  const type = lookupType(name, from, use);
  if (!type || 'tag' in type) return;
  if (!isAlias(type)) return type.nodeId;
  return aliasTemplateArgument(type, use, role);
}

/** The enumerators of an enum are declared next to it, so Color::Red needs the enum first. */
function constantArgumentName(
  name: string,
  origin: Origin,
  site: { readonly inScope: ScopeId; readonly atRange?: Position },
  index: AliasIndex,
) {
  const lookup = argumentLookup(origin, site, index);
  if (!lookup) return;
  const { from, use } = lookup;
  const constant = lookupType(name, from, { ...use, constant: true });
  if (constant) {
    if ('tag' in constant) return;
    return cppConstantArgument(constant, undefined, (type) => {
      const { argumentsOf } = templateBindings(index, site);
      return argumentsOf(undefined, '<' + type + '>', constant)?.[0]?.id;
    });
  }
  const last = name.lastIndexOf('::');
  const owner = last > 0 ? lookupType(name.slice(0, last), from, use) : undefined;
  if (!owner || 'tag' in owner) return;
  const type = isAlias(owner) ? chaseAlias(owner, use) : owner;
  return type?.type === 'Enum' ? cppConstantArgument(type, name.slice(last + 2)) : undefined;
}

function aliasTemplateArgument(type: SymbolDefinition, use: Use, role?: 'receiver' | 'template') {
  // Keep a template intact until its arguments can be substituted.
  if (type.typeParameters?.length) return role ? type : undefined;
  if (role === 'template') return;
  const { index } = use;
  if (type.declaredType && CPP_FUNDAMENTAL_POINTEE.test(type.declaredType)) {
    const builtin = parseCppTypeTerm(type.declaredType);
    if (builtin?.kind === 'named') return builtin.name;
  }
  const target = chaseAlias(type, use);
  // Receiver cv and indirection have already been checked by member lookup.
  if (role === 'receiver') return target ? index.templateAliases.get(type.nodeId) : undefined;
  if (!target || index.indirections.has(type.nodeId) || index.qualifiers.has(type.nodeId))
    return type;
  return index.templateAliases.get(type.nodeId) ?? target.nodeId;
}

// A direct base can still identify the primary. An alias base may already
// have selected the specialization at its declaration.
function visibleSpecializations(
  primary: SymbolDefinition,
  file: string,
  point: Position | undefined,
  index: AliasIndex,
) {
  if (!index.specializations.size || !point || !primary.qualifiedName || primary.templateArguments)
    return;
  const scope = classScope(primary.nodeId, index.scopes);
  if (!scope) return;
  const name = classSpecializationKey(scope, aliasLeafName(primary.qualifiedName), index);
  const group = index.specializations.get(name);
  if (!group) return;
  const use = {
    file,
    point,
    index: indexForTranslationUnit(index, file),
    qualifiedHeader: index.includedAt.has(file),
  };
  const defs: SymbolDefinition[] = [];
  for (const candidate of candidates(group, use)) {
    if (!visible(candidate.file, candidate.at, use)) continue;
    const def = candidate.id && index.scopes.defs.get(candidate.id);
    if (!def?.templateArguments) return null;
    defs.push(def);
  }
  return defs.length ? defs : undefined;
}

// In d.Base::Key::f access to the first name is checked even if Key
// is public. ::Base and unrelated external names bypass injection.
function injectedNameOwner(
  path: string,
  alias: NonNullable<ReturnType<typeof resolveAlias>>,
  owner: SymbolDefinition,
  site: ReferenceSite,
  index: AliasIndex,
) {
  const base = aliasBaseName(path, path.indexOf('<'));
  const separator = base.indexOf('::');
  if (separator === 0) return;
  if (separator < 0) return isAlias(alias.definition) ? undefined : alias.target.nodeId;
  const first = resolveAlias(
    base.slice(0, separator),
    site.inScope,
    site.atRange,
    index,
    site,
    owner,
  );
  if (!first || isAlias(first.definition)) return;
  const id = first.target.nodeId;
  if (id === owner.nodeId || index.scopes.methodDispatch.mroFor(owner.nodeId).includes(id))
    return id;
}

function qualifiedMemberPath(site: ReferenceSite) {
  const name = site.rawQualifiedName;
  if (!name) return;
  const member = name.lastIndexOf('::');
  if (member < 0 || name.slice(member + 2).trim() !== site.name) return;
  // aliasBaseName normalizes the type prefix. A :: inside a template
  // argument may be literal data, so preserve the argument spelling.
  const written = name.slice(0, member).trim();
  return written.includes('<') ? written : normalizeSeparators(written);
}

/** Select the specialization before looking up the introduced overloads.
 * The using-declaration itself controls the resulting access level. */
export function cppUniqueUsingBase(
  receiver: SymbolDefinition,
  base: QualifiedBaseTemplate,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
) {
  const index = byPass.get(scopes);
  const file = scopes.scopeTree.getScope(site.inScope)?.filePath;
  if (!index || !file) return;
  const candidates = visibleSpecializations(base.target, file, site.atRange, index);
  if (candidates === null || (!candidates && base.needsSpecialization)) return;
  return cppMatchesClassTemplate(
    receiver,
    { ...base, candidates, receiverType: cppQualifiedResultAt(site, scopes) },
    site,
    scopes,
    (name, origin, role) => templateArgumentName(name, origin, site, index, role),
    cppAccessCaller(site.inScope, scopes),
    cppConversionRank,
  );
}

/** In object.Alias::f(), look up Alias in the object's class before the
 * surrounding scope. Explicit qualification selects that class's member,
 * even if a derived declaration hides or overrides it. */
export function cppQualifiedMemberOwner(
  owner: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  access?: CppAccessContext,
) {
  const index = byPass.get(scopes);
  const path = qualifiedMemberPath(site);
  if (!path || !index) return;
  const nested = cppNestedTemplatePath(path);
  const name = nested?.name ?? path;
  const alias = resolveAlias(name, site.inScope, site.atRange, index, site, owner);
  if (!alias || alias.indirection) return;
  let { target } = alias;
  const angle = path.indexOf('<');
  const applied = alias.applied || (angle >= 0 && !isAlias(alias.definition));
  const specs = applied
    ? visibleSpecializations(target, alias.file, site.atRange, index)
    : undefined;
  if (specs === null) return;
  // For a template-id the path check below can select a different class
  // from the primary. Its identity, arguments and access must all agree.
  if (
    !specs &&
    owner.nodeId !== target.nodeId &&
    !scopes.methodDispatch.mroFor(owner.nodeId).includes(target.nodeId)
  )
    return;
  let specialization: ReturnType<typeof cppMatchesClassTemplate>;
  if (applied) {
    const matched = cppMatchesClassTemplate(
      owner,
      {
        target,
        qualifier: name,
        candidates: specs,
        applied: alias.applied,
        receiverType: cppQualifiedResultAt(site, scopes),
        enclosingArguments: nested?.enclosingArguments,
      },
      site,
      scopes,
      (argument, origin, role) => templateArgumentName(argument, origin, site, index, role),
      access ?? cppAccessCaller(site.inScope, scopes),
      cppConversionRank,
    );
    if (!matched) return;
    specialization = matched;
    target = matched.selected ?? target;
  }
  const injected = injectedNameOwner(name, alias, owner, site, index);
  const nameOwner = injected === alias.target.nodeId ? target.nodeId : injected;
  return { target, nameOwner, specialization };
}

/** A qualified template-id names a class even if an argument cannot be bound:
 * T* in a template, a class outside the index or a constant from a macro. Without
 * a visible specialization it can only be the primary. */
function qualifiedTemplateOwner(
  def: SymbolDefinition,
  spelling: string,
  angle: number,
  from: Scope,
  use: Use,
) {
  const target = nestedOwner(def, spelling, angle, from, use);
  if (target) return target;
  // The captures give no arity for a pack, a template template parameter or a constraint.
  const arity = templateArityOf(def);
  if (isAlias(def) || (arity && !matchesAliasArguments(spelling, angle, arity, from, use)))
    return null;
  let specs = visibleSpecializations(def, use.file, use.point, use.index);
  if (!specs) return specs === undefined ? def : null;
  const bindings = valueBindings(use.index, { inScope: from.id, atRange: use.point });
  const wanted = bindings.argumentsOf(def, spelling.slice(angle));
  if (wanted && !wanted.includes(undefined)) {
    const bound = { ...bindings, wanted };
    const unread = unreadSpecializations(def, specs, bound, cppTemplateFacts);
    const readable = specs.filter((spec) => !unread.includes(spec));
    const selected = specializedBase(def, readable, bound, cppTemplateFacts);
    if (selected !== def || !unread.length) return selected ?? null;
    specs = unread;
  }
  // A type or constant from outside the index, as in Codec<std::tuple<int>> or
  // Codec<NPY_BOOL>, has only its spelling. Objects of the class compare it too.
  // An alias of such a type has a different spelling from the specialization.
  const args = baseArguments(spelling) ?? [];
  const isFixed = (i: number) =>
    specs.some(
      ({ typeParameters, templateArguments }) =>
        !typeParameters?.some(({ name }) => name === templateArguments?.[i]),
    );
  if (args.some((arg, i) => mentionsAlias(arg, use.index) && isFixed(i))) return null;
  const matched = matchCppTemplateSpecializations(
    [def, ...specs],
    args,
    { scopeId: from.id, scopes: use.index.scopes },
    templateArityOf(def)?.kinds,
    undefined,
    cppTemplateFacts,
  );
  return matched === 'ambiguous' ? null : (matched[0] ?? def);
}

/** The value of N + 1 is unknown here, so Reg<N + 1> can also be the specialization Reg<2>. */
function hasOpenValue(
  def: SymbolDefinition,
  spelling: string,
  angle: number,
  from: Scope,
  use: Use,
): boolean {
  const specs = !isAlias(def) && visibleSpecializations(def, use.file, use.point, use.index);
  if (!specs) return false;
  const kinds = cppTemplateFacts(def)?.parameterKinds;
  const site = { inScope: from.id, atRange: use.point };
  const bound = valueBindings(use.index, site).argumentsOf(def, spelling.slice(angle));
  return (baseArguments(spelling) ?? []).some((written, i) => {
    const arg = bound?.[i];
    const isOpen = arg ? arg.isValue && !isFixedValue(arg.id) : kinds?.[i] !== 'type';
    return isOpen && !specs.some(({ templateArguments }) => templateArguments?.[i] === written);
  });
}

function isFixedValue(id: string): boolean {
  return !!splitIntegerArgument(id) || !!characterId(id, true) || /^(?:true|false)$/.test(id);
}

/** Keep all components of N::C::f. Short-name fallback must not bind a
 * different C when the qualifier is a namespace alias or a relative name. */
function cppQualifiedClassOwner(spelling: string, site: ReferenceSite, index: AliasIndex): Lookup {
  const angle = spelling.indexOf('<');
  const end = nestedMemberStart(spelling, angle);
  const base = aliasBaseName(spelling, angle);
  const isQualified = end >= 0 || base.includes('::');
  const from = index.scopes.scopeTree.getScope(site.inScope);
  if (!from || !isQualified || !TYPE_NAME.test(base)) return;
  const use = {
    file: from.filePath,
    point: site.atRange ?? from.range,
    index: indexForTranslationUnit(index, from.filePath),
    qualifiedHeader: index.includedAt.has(from.filePath),
    templateName: angle >= 0,
  };
  let def = lookupQualifier(base, from, use);
  // Namespace functions still use ordinary namespace-member resolution.
  if (typeof def === 'string') return;
  if (def === undefined && isDeclaredUnseen(base, from, use)) return;
  if (angle >= 0) {
    if (!def || 'tag' in def) return null;
    if (end < 0) return qualifiedTemplateOwner(def, spelling, angle, from, use);
    def = nestedAliasTarget(def, spelling, angle, end, from, use);
  }
  if (!def || 'tag' in def) return null;
  if (!isAlias(def)) return isClassLike(def.type) ? def : null;
  const target = chaseAlias(def, use);
  return use.index.indirections.has(def.nodeId) ? null : target;
}

/** Only scope-qualified calls can use the receiver spelling as a type.
 * Object and pointer expressions get their type from the binding instead. */
function cppQualifiedAliasOwner(
  receiverName: string,
  site: ReferenceSite,
  index: AliasIndex,
): Lookup {
  if (site.kind !== 'call' || site.callForm !== 'free') return;
  const alias = index.names.size > 0 && index.names.has(aliasLeafName(receiverName));
  if (!alias && !site.rawQualifiedName) return;
  const raw = site.rawQualifiedName && normalizeSeparators(site.rawQualifiedName);
  const spelling = (raw && splitCppQualifiedCallee(raw)?.receiver) || receiverName;
  const resolved = alias ? resolveAlias(spelling, site.inScope, site.atRange, index) : undefined;
  if (resolved === undefined) return cppQualifiedClassOwner(spelling, site, index);
  // Only class names can qualify a call. A pointer or reference alias
  // can still name the type of a member-access expression.
  if (resolved === null || resolved.indirection) return null;
  return resolved.target;
}

/** Overloads named through their class, as in Factory::create<T>(). The
 * nearest class that declares the name hides the members of its bases. */
export function cppQualifiedClassMembers(
  receiver: string,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
) {
  const index = byPass.get(scopes);
  const named =
    index && resolveAlias(receiver, site.inScope, site.atRange, index, undefined, undefined, true);
  if (!named || named.indirection) return;
  const { nodeId } = named.target;
  for (const id of [nodeId, ...scopes.methodDispatch.mroFor(nodeId)]) {
    const scope = classScope(id, scopes);
    const bound = scope?.bindings.get(site.name);
    if (!scope || !bound?.length) continue;
    // Two queries can capture the same inline definition.
    const members = new Map(bound.map(({ def }) => [def.nodeId, def]));
    return { owner: scope.id, members: [...members.values()] };
  }
}

/** The arguments of an applied alias belong to the declaration that
 * supplied them, which may be in a different scope from the primary. */
export function cppSubscriptApplication(
  template: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
) {
  const scope = byPass.get(indexes)?.declaredIn.get(template.nodeId);
  if (scope && template.declaredType) return { scope, type: template.declaredType };
}

/** Look up a fixed result at the operator declaration, or a substituted
 * argument at its binding. A forward declaration need only be complete
 * at the eventual call. */
export function cppSubscriptAlias(
  result: string,
  container: string,
  fixedScope: ScopeId | undefined,
  ctx: NonNullable<Extract<ElementAccessRoute, { kind: 'index' }>['declarationContext']>,
  resultAt?: Position,
) {
  const index = byPass.get(ctx.indexes);
  if (!index?.names.has(aliasLeafName(result))) return;
  if (fixedScope) return resolveAlias(result, fixedScope, resultAt, index, ctx.useSite);
  if (container.includes('<'))
    return resolveAlias(result, ctx.scope, ctx.position, index, ctx.useSite);

  const scope = ctx.indexes.scopeTree.getScope(ctx.scope);
  if (!scope) return null;
  const use = { file: scope.filePath, point: ctx.position ?? scope.range, index };
  const owner = lookupType(container, scope, use);
  if (!owner || 'tag' in owner || !isClassLike(owner.type)) return null;
  const id = cppClassScopeId(ctx.indexes, owner.nodeId);
  return id ? resolveAlias(result, id, resultAt ?? owner.nameRange, index, ctx.useSite) : null;
}

/** Exclude cv on the pointer itself and inside template arguments. */
function pointeeCv(spelling: string): CppImplicitObject['cv'] {
  if (!spelling.includes('const') && !spelling.includes('volatile')) return 'none';
  const star = spelling.indexOf('*', spelling.lastIndexOf('>') + 1);
  const object = star < 0 ? spelling.replace(/&{1,2}$/, '') : spelling.slice(0, star);
  return splitCppObjectCv(object).cv;
}

/** A single built-in arrow consumes one pointer. A star inside a
 * template argument belongs to the type, not the receiver declarator. */
function matchesAliasAccess(
  spelling: string | undefined,
  indirect: Indirection | undefined,
  arrow: boolean | undefined,
  indexed = false,
): boolean {
  // A built-in subscript consumes one pointer before the member access.
  // The remaining object can itself be a pointer, as in make<T>()[0]->f().
  let type = spelling ?? '';
  if (indexed) {
    const element = type.replace(POINTER_SUFFIX, '');
    if (element !== type) type = element.trimEnd();
    else if (indirect === 'pointer') indirect = undefined;
    else return false;
  }
  const star = type.search(POINTER_SUFFIX);
  if (star >= 0 && (indirect || type.indexOf('*', type.lastIndexOf('>') + 1) !== star))
    return false;
  // Owner-only queries have no access operator to check.
  if (arrow === undefined) return !indirect;
  return arrow === (star >= 0 || indirect === 'pointer');
}

// The caller may supply only a nested argument, as in Box<Wrap<T>>.
// Its translation unit also determines which specializations are visible.
function suppliedArgument(ref: TypeRef): TypeRef | undefined {
  for (const arg of ref.typeArgs ?? []) {
    if (
      arg.declaredAtScope !== ref.declaredAtScope ||
      arg.lookupPosition?.startLine !== ref.lookupPosition?.startLine ||
      arg.lookupPosition?.startCol !== ref.lookupPosition?.startCol
    )
      return arg;
    const nested = suppliedArgument(arg);
    if (nested) return nested;
  }
}

/** The normalized name strips cv/ref and pointer declarators. Keep the
 * leading global qualifier and reject erased container specializations. */
function receiverAlias(
  receiver: TypeRef,
  index: AliasIndex,
  site?: ReferenceSite,
  includeClass = false,
) {
  const raw = receiver.rawName;
  const open = raw.indexOf('<');
  const name = aliasLeafName(raw, open);
  if (
    (!includeClass && !index.names.has(name)) ||
    (open < 0 && receiver.declaredSpelling?.includes('<'))
  )
    return;
  const absolute = GLOBAL_TYPE.test(receiver.declaredSpelling ?? '');
  const supplied = suppliedArgument(receiver);
  const found = resolveAlias(
    absolute && !raw.startsWith('::') ? '::' + raw : raw,
    receiver.declaredAtScope,
    receiver.lookupPosition ?? receiver.bindingRange,
    index,
    supplied
      ? {
          inScope: supplied.declaredAtScope,
          atRange: supplied.lookupPosition,
          application: receiver,
        }
      : site,
    undefined,
    includeClass,
  );
  // An unqualified call does not deduce T in its result Box<T>. Ordinary
  // lookup can still find the primary template, which usually has the member.
  const undeduced = open >= 0 && !supplied && receiver.source === 'return-annotation';
  return found === null && undeduced ? undefined : found;
}

function aliasFieldBase(site: ReferenceSite, index: AliasIndex) {
  const chain = decodeReceiverChain(site.receiverChain);
  if (!chain || chain.truncated || chain.steps.length !== 1) return;
  const [step] = chain.steps;
  if (step.kind !== 'field') return;
  const base = findReceiverTypeBinding(site.inScope, chain.baseReceiverName, index.scopes, {
    position: site.atRange,
  });
  const alias = base && receiverAlias(base, index, site, index.aliasFields.has(step.name));
  if (!base || !alias) return;
  // The structural chain records the field name but erases the operator.
  // Check the one built-in access against the captured receiver spelling.
  const spelling = site.explicitReceiver?.name.replaceAll(/\s/g, '');
  const arrow = spelling === chain.baseReceiverName + '->' + step.name;
  if (!arrow && spelling !== chain.baseReceiverName + '.' + step.name) return;
  if (!matchesAliasAccess(base.declaredSpelling, alias.indirection, arrow)) return;
  const scope = classScope(alias.target.nodeId, index.scopes);
  if (!scope) return;
  const bindings = scope.bindings.get(step.name);
  const field = scope.typeBindings.get(step.name);
  if (bindings?.length !== 1 || !field) return;
  const property = bindings[0].def;
  if (property.type !== 'Property' || property.ownerId !== alias.target.nodeId) return;
  const cv = alias.indirection ? 'none' : pointeeCv(base.declaredSpelling ?? '');
  return {
    scope,
    field,
    property,
    cv: combineCppCv(cv, alias.cv ?? 'none'),
    file: alias.file,
    throughAlias: isAlias(alias.definition),
  };
}

/** [expr.ref] A non-static data member inherits the containing object's
 * qualifiers, except that mutable removes const. References, static members
 * and a dereferenced pointer use the referred object's own qualifiers. */
function fieldObjectCv(cv: CppImplicitObject['cv'], access?: CppFieldAccess) {
  if (access === 'independent') return 'none';
  if (access !== 'mutable') return cv;
  return cv.includes('volatile') ? 'volatile' : 'none';
}

/** Resolve one directly declared data member if the object or the member
 * is alias-typed. Leave other receivers to the shared structural fold. */
export function cppAliasFieldOwner(site: ReferenceSite, scopes: ScopeResolutionIndexes) {
  if (site.callForm !== 'member') return;
  const index = byPass.get(scopes);
  if (!index?.names.size) return;
  const base = aliasFieldBase(site, index);
  if (!base) return;
  const { property, field, scope } = base;
  const access = cppFieldAccess(property);
  if (access === 'restricted') return;
  const alias = receiverAlias(field, index, site);
  if (!alias && (!base.throughAlias || !TYPE_NAME.test(field.rawName))) return;
  const arrow = cppReceiverUsesArrow(base.file, site);
  if (alias === null || !matchesAliasAccess(field.declaredSpelling, alias?.indirection, arrow))
    return;
  const def =
    alias?.target ??
    lookupType(field.rawName, scope, {
      index,
      file: scope.filePath,
      point: field.lookupPosition ?? field.bindingRange ?? scope.range,
    });
  if (!def || 'tag' in def || !isClassLike(def.type)) return;
  const declaredSpelling = field.declaredSpelling ?? field.rawName;
  const inherited = arrow || alias?.indirection ? 'none' : fieldObjectCv(base.cv, access);
  const direct = alias?.indirection ? 'none' : pointeeCv(declaredSpelling);
  recordCppAliasObject(scopes, site.atRange, {
    category: 'lvalue',
    cv: combineCppCv(inherited, combineCppCv(direct, alias?.cv ?? 'none')),
  });
  return { def, declaredSpelling };
}

/** Resolve aliases, qualified names and template applications in the result's
 * own scope. A chained call has no local receiver binding to expand later. */
export function cppReturnTypeAlias(ref: TypeRef, scopes?: ScopeResolutionIndexes) {
  const index = scopes && byPass.get(scopes);
  if (!index) return;
  if (ref.source === 'return-annotation') return returnedClass(ref, index);
  // The binding keeps the written factory. In p->next->run() the first
  // arrow reaches its element, as it does in p->run().
  const element = standardElement(ref, index);
  return element && (returnedClass(element.type, index) ?? null);
}

function returnedClass(ref: TypeRef, index: AliasIndex) {
  const { scopes } = index;
  const qualified = ref.rawName.includes('::');
  const applied = ref.rawName.includes('<');
  const element = ref.source === 'constructor-inferred';
  const site = cppFactoryCall(ref, scopes);
  const alias = receiverAlias(ref, index, site, qualified || applied || element);
  if (alias === null) return null;
  // A global lookup already checked includes and declaration order. A
  // workspace-wide retry could pick a type invisible at the call.
  if (!alias) return ref.rawName.startsWith('::') ? null : undefined;
  if (qualified && !applied && alias.definition.typeParameters?.length) return null;
  const target = alias.target;
  const scope = classScope(target.nodeId, scopes)?.parent;
  const name = target.qualifiedName?.split('.').at(-1);
  if (!scope || !name) return;
  const args = target.templateArguments;
  return { scope, spelling: args ? `${name}<${args.join(', ')}>` : name };
}

/** Whether a qualifier in the type names the standard namespace. */
function standardNamespace(ref: TypeRef, index: AliasIndex) {
  return (ns: string) => {
    const from = index.scopes.scopeTree.getScope(ref.declaredAtScope);
    if (!from) return false;
    const path = lookupQualifier(ns, from, {
      file: from.filePath,
      point: ref.lookupPosition ?? ref.bindingRange ?? from.range,
      index: indexForTranslationUnit(index, from.filePath),
    });
    // Library headers may be absent. A nearer declaration or an ambiguous
    // lookup must still prevent fallback to the global standard namespace.
    return path === 'std' || (path === undefined && (ns === 'std' || ns === '::std'));
  };
}

/** Follow a member alias such as "using pointer = T*" in the written type. One
 * step is enough for the usual member types. */
function memberTypeSpelling(type: string, scope: Scope): string {
  const pointer = type.endsWith('*');
  const [cv] = /^(?:(?:const|volatile) )*/.exec(type) ?? [''];
  const name = type.slice(cv.length).replace(/\*$/, '').trim();
  const alias = scope.bindings.get(name)?.find(({ def }) => isAlias(def))?.def.declaredType;
  if (!alias) return type;
  // The const in "const pointer" belongs to the pointer itself.
  if (alias.endsWith('*')) return pointer ? type : alias;
  return cv + alias + (pointer ? '*' : '');
}

/** Ref<T> with the arguments that Derived<Node> gives to its own T. An argument that
 * names no parameter, such as Node in Ref<Node>, belongs to the class instead. */
function passedType(
  ref: TypeRef,
  target: SymbolDefinition,
  { name, list, scope }: { name: string; list?: string; scope: Scope },
): TypeRef | undefined {
  const slots = classParameterSlots(target);
  const given = typeApplicationArguments(ref.rawName);
  const own = { ...ref, typeArgs: undefined, declaredAtScope: scope.id };
  const at = { ...own, lookupPosition: target.declarationRange };
  const passed = (typeApplicationArguments(list ?? '') ?? []).map((written) => {
    const plain = written.replace(/^const\b|\bconst$/g, '').trim();
    const slot = slots.findIndex((parameter) => parameter.name === plain);
    const argument = given?.[slot];
    if (slot >= 0 && plain !== written)
      return argument && !/[*&]$/.test(argument)
        ? typeNamed(ref.typeArgs?.[slot] ?? own, `const ${argument}`)
        : undefined;
    if (slot >= 0) return argument && (ref.typeArgs?.[slot] ?? typeNamed(own, argument));
    const isOwn = slots.some(({ name: own }) => own && mentionsBaseParameter(written, own));
    return isOwn ? undefined : typeNamed(at, written);
  });
  const typeArgs = passed.filter((argument) => !!argument);
  if (typeArgs.length < passed.length || target.templateArguments) return;
  const spelling = typeArgs.length
    ? `${name}<${typeArgs.map((argument) => argument.declaredSpelling ?? argument.rawName).join(',')}>`
    : name;
  return typeNamed({ ...at, typeArgs }, spelling);
}

/** Returning another object applies the "operator->" of that object as well. */
function chainedPointee(
  ref: TypeRef,
  target: SymbolDefinition,
  result: { type: string; category: CppImplicitObject['category']; scope: Scope; point: Position },
  index: AliasIndex,
  depth: number,
): TypeRef | undefined {
  const { type: name, cv } = splitCppObjectCv(result.type);
  const open = name.indexOf('<');
  const leaf = open < 0 ? name : name.slice(0, open);
  const list = name.slice(leaf.length);
  const next = passedType(ref, target, { name: leaf, list, scope: result.scope });
  if (!next || /[*&]$/.test(name)) return;
  const standard = cppStandardFactory(name);
  if (standard && standardNamespace(next, index)(standard.namespace)) {
    const element = next.typeArgs?.[0];
    return element && typeNamed(element, `${element.declaredSpelling ?? element.rawName}*`);
  }
  const owner = lookupType(leaf, result.scope, {
    file: result.scope.filePath,
    point: result.point,
    index: indexForTranslationUnit(index, result.scope.filePath),
  });
  if (!owner || 'tag' in owner || isAlias(owner)) return;
  return declaredPointee(next, owner, { cv, category: result.category }, index, depth);
}

/** The pointer that an inherited "operator->" returns, if only one base has one. */
function inheritedPointee(
  ref: TypeRef,
  target: SymbolDefinition,
  object: CppImplicitObject,
  { index, scope, depth }: { index: AliasIndex; scope: Scope; depth: number },
): TypeRef | undefined {
  const found = cppWrittenBases(target.nodeId).flatMap(({ id, templateArguments: list }) => {
    const base = id ? index.scopes.defs.get(id) : undefined;
    const type = base && passedType(ref, target, { name: base.qualifiedName ?? '', list, scope });
    return (type && declaredPointee(type, base, object, index, depth)) ?? [];
  });
  return found.length === 1 ? found[0] : undefined;
}

/** The pointer that "operator->" of an indexed class returns. Undefined if the
 * class has none here, or if its type needs more than the class's arguments. */
function declaredPointee(
  ref: TypeRef,
  target: SymbolDefinition,
  object: CppImplicitObject,
  index: AliasIndex,
  depth = 0,
): TypeRef | undefined {
  const operator = selectCppArrowOperator(cppArrowOperators(target), object);
  const scope = classScope(target.nodeId, index.scopes);
  if (!scope || depth > MAX_ARROW_STEPS) return;
  if (!operator) return inheritedPointee(ref, target, object, { index, scope, depth: depth + 1 });
  const at = { startLine: operator.startLine, startCol: operator.startCol };
  // A reference to a pointer gives access to the same members as the pointer.
  const written = withoutCppReference(operator.type);
  const type = memberTypeSpelling(written, scope);
  const category = operator.type.slice(written.length) === '&' ? 'lvalue' : 'rvalue';
  if (!type.endsWith('*'))
    return chainedPointee(ref, target, { type, category, scope, point: at }, index, depth + 1);
  const { type: name, cv } = splitCppObjectCv(type.slice(0, -1));
  if (!name || /[*&]/.test(name)) return;
  const slots = classParameterSlots(target);
  const slot = slots.findIndex((parameter) => parameter.name === name);
  if (slot >= 0) {
    const argument = typeApplicationArguments(ref.rawName)?.[slot];
    if (!argument || target.templateArguments) return;
    const qualified = cv === 'none' ? argument : `${cv} ${argument}`;
    return typeNamed(ref.typeArgs?.[slot] ?? ref, qualified + '*');
  }
  // A member such as "using element_type = T" depends on the arguments as well.
  const isDependent =
    scope.bindings.has(aliasLeafName(name)) ||
    slots.some((parameter) => parameter.name && mentionsBaseParameter(name, parameter.name));
  if (isDependent) return;
  return typeNamed(
    { ...ref, typeArgs: undefined, declaredAtScope: scope.id, lookupPosition: at },
    type,
  );
}

/** More steps than any real chain of smart pointers or bases needs. */
const MAX_ARROW_STEPS = 8;

/** The class or alias that a type names before its arguments. */
function namedTemplate(ref: TypeRef, index: AliasIndex): Lookup | ForwardTag {
  const from = index.scopes.scopeTree.getScope(ref.declaredAtScope);
  if (!from) return;
  return lookupType(ref.rawName.split('<', 1)[0], from, {
    file: from.filePath,
    point: ref.lookupPosition ?? ref.bindingRange ?? from.range,
    index: indexForTranslationUnit(index, from.filePath),
  });
}

/** "using Ptr = Ref<const T>" gives Ptr<Node> the arguments of Ref. Undefined if the
 * alias does not name the class directly. */
function unaliasedType(
  ref: TypeRef,
  target: SymbolDefinition,
  index: AliasIndex,
): TypeRef | undefined {
  const alias = namedTemplate(ref, index);
  if (!alias || 'tag' in alias || !isAlias(alias)) return ref;
  const at = index.declaredIn.get(alias.nodeId);
  const scope = at && index.scopes.scopeTree.getScope(at);
  const type = alias.declaredType?.trim() ?? '';
  const [name] = type.split('<', 1);
  if (!scope || aliasLeafName(name) !== aliasLeafName(target.qualifiedName ?? '')) return;
  return passedType(ref, alias, { name, list: type.slice(name.length), scope });
}

/** The argument that a wrapper without a definition here points to. An alias
 * must pass on its own argument, as in "using Ref = std::shared_ptr<const T>". */
function wrappedArgument(ref: TypeRef, isStandard: boolean, index: AliasIndex) {
  const args = typeApplicationArguments(ref.rawName);
  if (!args || isStandard) return args?.[0];
  const alias = namedTemplate(ref, index);
  // Without any definition only the usual Ref<T> is clear.
  if (alias === undefined) return args.length === 1 ? args[0] : undefined;
  if (!alias || 'tag' in alias || !alias.declaredType) return;
  const passed = typeApplicationArguments(alias.declaredType)?.[0];
  const name = passed?.replace(/^const\b|\bconst$/g, '').trim();
  if (!name || name !== alias.typeParameters?.[0]?.name) return;
  return name === passed ? args[0] : `const ${args[0]}`;
}

/** An arrow on a value calls its "operator->". An indexed class declares what it
 * returns. An operator that cannot be read, or is inherited, can return anything.
 * A standard wrapper such as std::unique_ptr<T> points to its first argument. */
function returnedPointee(ref: TypeRef, index: AliasIndex, site?: ReferenceSite) {
  if (ref.source !== 'return-annotation' || site?.callForm !== 'member') return;
  const spelling = ref.declaredSpelling ?? ref.rawName;
  if (spelling.lastIndexOf('*') > spelling.lastIndexOf('>')) return;
  const file = index.scopes.scopeTree.getScope(site.inScope)?.filePath;
  if (!file || !cppReceiverUsesArrow(file, site)) return;
  const standard = cppStandardFactory(spelling);
  const isStandard = !!standard && standardNamespace(ref, index)(standard.namespace);
  const owner = isStandard ? undefined : receiverAlias(ref, index, site, true);
  if (owner?.indirection) return;
  const object = cppArrowObject(file, site);
  const objectCv = () =>
    object === 'result' || object === 'exact' ? pointeeCv(spelling) : (object ?? 'none');
  if (owner) {
    const type = unaliasedType(ref, owner.target, index);
    // A function that returns W& or a variable names an object that stays alive.
    const isTemporary = object === 'result' && !/(?:^|[^&])&$/.test(spelling.trim());
    const category = isTemporary ? 'rvalue' : 'lvalue';
    return type && declaredPointee(type, owner.target, { cv: objectCv(), category }, index);
  }
  const element = wrappedArgument(ref, isStandard, index);
  if (!element) return;
  // In "auto x = get()" the copy is not const, even if get returns a const optional.
  const isConst = standard?.name === 'optional' && objectCv().includes('const');
  return {
    ...(ref.typeArgs?.[0] ?? ref),
    rawName: normalizeCppTypeName(element, { preserveGlobal: true }),
    declaredSpelling: `${isConst ? 'const ' : ''}${element}*`,
  };
}

/** The element of a stored make_unique<T>() or unique_ptr<T>(…). Only an array has a
 * subscript. */
function standardElement(ref: TypeRef, index: AliasIndex, isIndexed = false) {
  if (ref.source !== 'constructor-inferred') return;
  const spelling = ref.declaredSpelling ?? ref.rawName;
  const factory = cppStandardFactory(spelling);
  const element =
    factory && cppStandardFactoryElement(spelling, standardNamespace(ref, index), isIndexed);
  if (!element) return;
  return { factory, element, type: typeNamed(ref, element) };
}

function typeNamed(ref: TypeRef, spelling: string): TypeRef {
  return {
    ...ref,
    rawName: normalizeCppTypeName(spelling, { preserveGlobal: true }),
    declaredSpelling: spelling,
  };
}

function factoryPointee(
  ref: TypeRef,
  index: AliasIndex,
  site: ReferenceSite | undefined,
  indexed: boolean,
) {
  // The arrow after a subscript belongs to the element, not to the result.
  if (ref.source !== 'constructor-inferred')
    return indexed ? undefined : returnedPointee(ref, index, site);
  const standard = standardElement(ref, index, indexed);
  // ns::Ref<Dog>(p) can have an arrow of its own, like the result of a function.
  if (!standard)
    return indexed
      ? undefined
      : returnedPointee({ ...ref, source: 'return-annotation' }, index, site);
  const { factory, element, type } = standard;
  const file = site && index.scopes.scopeTree.getScope(site.inScope)?.filePath;
  // p.reset() calls a member of the wrapper, never one of its element.
  if (file && !indexed && site.callForm === 'member' && !cppReceiverUsesArrow(file, site))
    return typeNamed(ref, cppStandardWrapper(factory, element));
  // [optional.observe] optional::operator->() const returns const T*. The
  // arrow of a const smart pointer still returns T*.
  const isConst =
    !!file && cppArrowObject(file, site) === 'const' && factory.name.endsWith('optional');
  return { ...type, declaredSpelling: `${isConst ? 'const ' : ''}${element}*` };
}

export function cppAliasReceiverOwner(
  receiver: TypeRef,
  scopes: ScopeResolutionIndexes,
  site?: ReferenceSite,
  indexed = false,
): Lookup {
  const index = byPass.get(scopes);
  if (!index) return;
  const pointee = factoryPointee(receiver, index, site, indexed);
  const type = pointee ?? receiver;
  const spelling = type.declaredSpelling ?? '';
  const writtenCv = pointeeCv(spelling);
  const pointer = POINTER_SUFFIX.test(spelling);
  const decorated =
    type.source === 'return-annotation' &&
    (type.lookupPurpose === 'type' || pointer || writtenCv !== 'none');
  const resolved = receiverAlias(
    type,
    index,
    site,
    indexed || decorated || !!pointee || type.rawName.endsWith('<>'),
  );
  if (resolved === null || (pointee && !resolved)) return null;
  // A plain class can still have an alias qualifying its member.
  if (!resolved && (!site?.rawQualifiedName || site.callForm !== 'member')) return;
  const file = resolved?.file ?? (site && scopes.scopeTree.getScope(site.inScope)?.filePath);
  if (!file) return null;
  const arrow = site?.callForm === 'member' ? cppReceiverUsesArrow(file, site) : undefined;
  if (!matchesAliasAccess(spelling, resolved?.indirection, arrow, indexed)) return null;
  if (!resolved || !site) return resolved?.target;
  if (indexed || resolved.indirection === 'pointer' || pointer) {
    recordDereferencedObject(scopes, site, resolved, writtenCv);
  } else if (resolved.cv || resolved.indirection || decorated) {
    recordAliasReceiverObject(
      scopes,
      site,
      resolved,
      writtenCv,
      type.source === 'return-annotation' ? spelling : undefined,
    );
  }
  return resolved.target;
}

function recordDereferencedObject(
  scopes: ScopeResolutionIndexes,
  site: ReferenceSite,
  resolved: NonNullable<ReturnType<typeof receiverAlias>>,
  writtenCv: CppImplicitObject['cv'],
) {
  // Dereferencing a pointer produces an lvalue even for a temporary pointer.
  // Qualifiers on an alias for a pointer qualify the pointer itself.
  const cv = resolved.indirection ? 'none' : writtenCv;
  recordCppAliasObject(scopes, site.atRange, {
    category: 'lvalue',
    cv: combineCppCv(resolved.cv ?? 'none', cv),
  });
}

function recordAliasReceiverObject(
  scopes: ScopeResolutionIndexes,
  site: ReferenceSite,
  resolved: NonNullable<ReturnType<typeof receiverAlias>>,
  writtenCv: CppImplicitObject['cv'],
  result: string | undefined,
) {
  const object = cppCallObject(resolved.file, site);
  let category = resolved.indirection ? ('lvalue' as const) : object?.category;
  if (result !== undefined) {
    if (site.explicitReceiver?.name.endsWith(')')) {
      // A call returning T& is an lvalue. T and T&& select rvalue overloads.
      category =
        resolved.indirection === 'lvalue-ref' || /(?<!&)&$/.test(result) ? 'lvalue' : 'rvalue';
    } else {
      // A named auto copy has its own top-level cv, even for a T& initializer.
      if (object?.category === 'lvalue') return;
      category = 'lvalue';
    }
  }
  const cv = resolved.indirection ? 'none' : writtenCv;
  recordCppAliasObject(scopes, site.atRange, {
    category,
    cv: combineCppCv(resolved.cv ?? 'none', combineCppCv(cv, object?.cv ?? 'none')),
  });
}
