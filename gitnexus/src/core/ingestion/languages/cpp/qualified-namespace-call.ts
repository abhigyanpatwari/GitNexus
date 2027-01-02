import type {
  Callsite,
  ParsedFile,
  Range,
  ReferenceSite,
  Scope,
  ScopeId,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type {
  QualifiedCallee,
  ScopeResolver,
} from '../../scope-resolution/contract/scope-resolver.js';
import {
  narrowOverloads,
  type OverloadNarrowingHookCtx,
} from '../../scope-resolution/passes/overload-narrowing.js';
import { withoutTypeComments } from '../../utils/type-parameters.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import {
  findClassBindingInScope,
  findReceiverTypeBinding,
} from '../../scope-resolution/scope/walkers.js';
import {
  CPP_GLOBAL_NAMESPACE,
  qualifiedDeclarations,
  qualifiedNsMemberIndex,
  splitCppQualifiedCallee,
  type QualifiedNsMemberIndex,
} from './inline-namespaces.js';
import { CPP_NARROWING_HOOKS } from './overload-hooks.js';
import { conflictingTemplateArguments, type CppSameType } from './constraint-filter.js';
import { preferCppConstraint } from './constraint-order.js';
import {
  narrowExplicitOverloads,
  rejectsArguments,
  type CppExplicitCall,
} from './explicit-overloads.js';
import {
  comparePositions,
  collapseCppRedeclarations,
  cppDeclarationsOfNode,
  groupCppRedeclarations,
  findCallableBindingsAndAdlBlocker,
  hasBody,
} from './callable-bindings.js';
import { cppArityCompatibility } from './arity.js';
import { normalizeCppTemplateArgType } from './arity-metadata.js';
import { cppHeaderVisibleBefore, cppIncludeClosure } from './include-closure.js';
import { declaredByUnreadPrototype } from './unread-prototypes.js';
import {
  CPP_INVENTED_SLOT,
  baseArguments,
  cppAcceptsTemplateArguments,
  cppSlotArguments,
} from './template-parameters.js';
import { isCppNamespaceQualifierShadowed } from './qualified-name-claims.js';
import type { CppConstraintPayload } from './constraint-extractor.js';
import { integerId, splitIntegerArgument } from './integer-literal.js';
import { assumedCppResult, cppTransformedType } from './assumed-results.js';
import { decayedCppType } from './type-qualifiers.js';
import type { cppTypeNameAt } from './member-lookup.js';
import type { cppFactoryTypeArgument, CppDefaultSource } from './ctad.js';
import {
  CPP_FUNDAMENTAL_POINTEE,
  CPP_PLACEHOLDER_TYPES,
  normalizeCppTypeName,
  cppStandardFactory,
  cppStandardFactoryElement,
} from './interpret.js';
import type {
  cppArgumentCategory,
  cppExplicitSignatures,
  cppNamespaceAliasCall,
  cppQualifiedClassMembers,
  cppSameFactoryArgument,
} from './type-aliases.js';

// Return-type lookup receives the scope indexes but no parsed files.
// Keep just the call evidence and the existing namespace index for that pass.
let qualifiedProducers = new WeakMap<
  ScopeResolutionIndexes,
  {
    index: QualifiedNsMemberIndex;
    calls: Map<string, ReferenceSite>;
    members: Map<string, ReferenceSite>;
    factoryCalls: WeakMap<TypeRef, ReferenceSite>;
    results: WeakMap<NonNullable<TypeRef['lookupPosition']>, TypeRef>;
  }
>();

export function clearCppQualifiedProducers(): void {
  qualifiedProducers = new WeakMap();
}

/** The edge targets the body, but deduction uses the declaration visible
 * at the call. This can be a copy carrying inherited template defaults. */
function visibleReturnDeclaration(
  declarations: readonly SymbolDefinition[],
  selected: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition {
  const visible = declarations.find((d) => d.nodeId === selected.nodeId);
  if (visible) return visible;
  const groups = groupCppRedeclarations([selected, ...declarations], scopes);
  const [group, other] = groups.filter((defs) => defs.includes(selected));
  return (!other && group[1]) || selected;
}

type QualifiedTarget = SymbolDefinition | 'ambiguous' | undefined;

type QualifiedCallsite = Callsite &
  Pick<OverloadNarrowingHookCtx, 'argumentTypeClasses'> &
  Partial<
    Pick<ReferenceSite, 'rawQualifiedName' | 'atRange' | 'callForm' | 'inScope' | 'argumentDetails'>
  >;

// These lookups depend on inline namespaces. The provider supplies
// the functions to keep the imports here type-only.
interface QualifiedLookup {
  readonly namespaceAlias: typeof cppNamespaceAliasCall;
  readonly typeNameAt: typeof cppTypeNameAt;
  readonly factoryTypeArgument: typeof cppFactoryTypeArgument;
  readonly sameFactoryArgument: typeof cppSameFactoryArgument;
  readonly argumentCategory: typeof cppArgumentCategory;
  readonly explicitSignatures: typeof cppExplicitSignatures;
  readonly classMembers: typeof cppQualifiedClassMembers;
}

function templateFacts(def: SymbolDefinition, lookup?: QualifiedLookup) {
  const at = def.declarationRange;
  return at && lookup?.typeNameAt(def.filePath, at);
}

// Only the written empty list permits a zero-argument instantiation. A
// malformed nonempty list must not select an overload through its defaults.
function explicitArguments(member: string) {
  return baseArguments(withoutTypeComments(member).trimEnd());
}

// A class qualifier can have a list of its own. Only the terminal list
// supplies member arguments. Keep the qualifier intact for base lookup.
export function explicitMemberArguments(site: ReferenceSite, name: string) {
  const { rawQualifiedName: raw, callForm } = site;
  if (callForm !== 'member' && callForm !== 'free') return;
  if (name !== site.name || !raw?.includes('<')) return;
  const parts = splitCppQualifiedCallee(raw);
  const member = parts?.member ?? raw;
  if (!hasExplicitArguments(member, name)) return;
  const supplied = explicitArguments(member);
  if (supplied === null) return null;
  // Factory::make<T>() has already been looked up through its class.
  if (callForm === 'free') return { supplied, site };
  return {
    supplied,
    site: { ...site, rawQualifiedName: parts ? parts.receiver + '::' + name : undefined },
  };
}

/** Keep the whole written qualifier when the capture names this member.
 * An explicit template argument list excludes non-template overloads. */
function qualifiedCallSpelling(receiver: string, member: string, raw?: string) {
  const written = raw ? splitCppQualifiedCallee(raw) : undefined;
  if (!written) return { receiver };
  const explicit = hasExplicitArguments(written.member, member);
  return {
    receiver: written.member === member || explicit ? written.receiver : receiver,
    explicit: explicit ? explicitArguments(written.member) : undefined,
  };
}

// Defaults can be split across prototypes. A slot may also be deduced
// from a function argument, so the first omitted slot need not have a
// default. Retain the original scope and names for every copied default.
function inheritedTemplateDefaults(
  visible: readonly SymbolDefinition[],
  supplied: number,
  scopes: ScopeResolutionIndexes,
) {
  if (visible.length < 2) return visible;
  const suppliesDefault = (def: SymbolDefinition) =>
    def.typeParameters?.some((p, i) => i >= supplied && p.defaultType);
  if (!visible.some(suppliesDefault)) return visible;
  const defaultsOf = new Map<SymbolDefinition, Map<number, CppDefaultSource>>();
  for (const group of groupCppRedeclarations(visible, scopes)) {
    const defaults = new Map<number, CppDefaultSource>();
    for (const previous of group) {
      const scope = qualifiedProducers.get(scopes)?.index.ownerScopeByDefId.get(previous.nodeId);
      for (const [i, param] of previous.typeParameters?.entries() ?? []) {
        if (i >= supplied && param.defaultType) defaults.set(i, { previous, scope });
      }
      defaultsOf.set(previous, defaults);
    }
  }
  return visible.map((def) => {
    const params = def.typeParameters;
    const defaults = defaultsOf.get(def);
    if (!defaults?.size || !params?.some((p, i) => i >= supplied && !p.defaultType)) return def;
    const inheritedDefaults = new Map<number, CppDefaultSource>();
    const typeParameters = params.map((param, i) => {
      const source = defaults.get(i);
      const defaultType = source?.previous.typeParameters?.[i]?.defaultType;
      if (param.defaultType || !source || !defaultType) return param;
      inheritedDefaults.set(i, source);
      return { ...param, defaultType };
    });
    return { ...def, typeParameters, inheritedDefaults };
  });
}

// A declaration admits a signature at the call site. The signature can
// still link to a later definition, including a body in a different file.
function declarationVisible(
  def: SymbolDefinition,
  site: QualifiedCallsite | undefined,
  caller: Scope | undefined,
  scopes: ScopeResolutionIndexes,
) {
  const at = def.declarationRange;
  if (!caller || !site?.atRange || !at) return true;
  const { filePath } = caller;
  const { startLine } = site.atRange;
  if (filePath === def.filePath) return comparePositions(at, site.atRange) <= 0;
  return cppHeaderVisibleBefore(scopes, filePath, startLine, def.filePath);
}

/** The code compiles, so some declaration precedes the call even if none is
 * visible here. An include may not resolve, or the file that includes this one
 * supplies it. A later declaration in the files we know is not that one. */
function declaredElsewhere(
  members: readonly SymbolDefinition[],
  caller: Scope | undefined,
  scopes: ScopeResolutionIndexes,
) {
  if (!caller) return [];
  const included = cppIncludeClosure(scopes)(caller.filePath);
  return members.filter((def) => !included.has(def.filePath));
}

function mayTakeArguments(def: SymbolDefinition, site: QualifiedCallsite | undefined) {
  if (!site) return true;
  return (
    cppArityCompatibility(def, site) !== 'incompatible' && !rejectsArguments(def, hooksAt(site))
  );
}

/** A system header can supply ::close(fd). A function that no visible file declares
 * is not its target then. The libraries have few global templates. */
function mayNameLibraryFunction(
  site: QualifiedCallsite | undefined,
  explicit: readonly string[] | undefined,
) {
  const written = site?.rawQualifiedName ?? '';
  if (explicit || !written.startsWith('::')) return false;
  return splitCppQualifiedCallee(written)?.receiver === CPP_GLOBAL_NAMESPACE;
}

function signedInt(text: string) {
  const literal = splitIntegerArgument(text);
  if (!literal || literal.suffix) return;
  const value = Number(integerId(text, true, literal));
  if (Number.isInteger(value) && value >= -2147483648 && value <= 2147483647) return value;
}

function matchesIntegerCondition(value: number, operator: string, limit: number) {
  switch (operator) {
    case '<':
      return value < limit;
    case '<=':
      return value <= limit;
    case '>':
      return value > limit;
    case '>=':
      return value >= limit;
    case '==':
      return value === limit;
    case '!=':
      return value !== limit;
    default:
      return true; // The operator is outside the supported subset.
  }
}

// A literal supplied for a single int parameter can decide a direct
// comparison even without a function argument. Other clauses stay opaque.
function acceptsValueConstraint(def: SymbolDefinition, explicit: string | undefined) {
  const template = def.templateConstraints as CppConstraintPayload | undefined;
  const params = template?.parameterListTokens;
  if (!explicit || params?.length !== 4 || params[1] !== 'int') return true;
  const value = signedInt(explicit);
  if (value === undefined) return true;
  for (const tokens of [template?.leadingClauseTokens, template?.trailingClause?.tokens]) {
    if (tokens?.length !== 6 || tokens[1] !== '(' || tokens[5] !== ')') continue;
    const [, , name, op, right] = tokens;
    if (name !== params[2]) continue;
    const limit = signedInt(right);
    if (limit === undefined) continue;
    if (!matchesIntegerCondition(value, op, limit)) return false;
  }
  return true;
}

function acceptsExplicitArguments(
  def: SymbolDefinition,
  explicit: readonly string[] | undefined,
  site: QualifiedCallsite | undefined,
  scopes: ScopeResolutionIndexes,
  lookup?: QualifiedLookup,
) {
  if (!acceptsValueConstraint(def, explicit?.[0])) return false;
  return cppAcceptsTemplateArguments(
    def,
    templateFacts(def, lookup),
    explicit,
    site?.arity ?? def.parameterCount,
    (spelling, declaredBy) => lookup?.argumentCategory(spelling, site, scopes, declaredBy),
  );
}

function hasExplicitArguments(spelling: string, name: string) {
  return spelling.startsWith(name) && spelling.slice(name.length).trimStart().startsWith('<');
}

function writtenCallee(site: ReferenceSite) {
  return site.rawQualifiedName ?? site.explicitReceiver?.name + '::' + site.name;
}

function producerKey(scope: ScopeId, point: NonNullable<TypeRef['lookupPosition']>) {
  return `${scope}\0${point.startLine}:${point.startCol}`;
}

// Find the outer call of an initializer without scanning all the calls
// in the same block for every declaration.
function producerSite(sites: readonly ReferenceSite[], binding: Range) {
  let lo = 0;
  let hi = sites.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (comparePositions(sites[mid].atRange, binding) < 0) lo = mid + 1;
    else hi = mid;
  }
  const site = sites[lo];
  if (!site) return;
  const end = site.atRange;
  if (
    end.endLine < binding.endLine ||
    (end.endLine === binding.endLine && end.endCol <= binding.endCol)
  )
    return site;
}

// A stored initializer is looked up at its declaration, before the call.
function indexBoundProducers(
  scope: Scope,
  sites: ReferenceSite[],
  calls: Map<string, ReferenceSite>,
) {
  if (!scope.typeBindings.size) return;
  sites.sort((a, b) => comparePositions(a.atRange, b.atRange));
  for (const [name, ref] of scope.typeBindings) {
    if (!ref.bindingRange || !ref.lookupPosition || ref.lookupPurpose !== 'value') continue;
    // Extraction cannot distinguish std from client::std. Give a visible
    // producer its normal return-type lookup before inferring an element.
    const written = ref.declaredSpelling;
    if (ref.source === 'constructor-inferred' && written && cppStandardFactory(written)) {
      const bindings = scope.typeBindings as Map<string, TypeRef>;
      bindings.set(name, { ...ref, rawName: written });
    } else if (!ref.rawName.includes('::')) continue;
    const site = producerSite(sites, ref.bindingRange);
    if (site) calls.set(producerKey(scope.id, ref.lookupPosition), site);
  }
}

export function populateCppQualifiedProducers(
  files: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
) {
  const calls = new Map<string, ReferenceSite>();
  const byScope = new Map<ScopeId, ReferenceSite[]>();
  for (const site of scopes.referenceSites) {
    if (site.kind !== 'call' || site.callForm !== 'free') continue;
    // An unqualified zero-argument call has no associated arguments for
    // ADL. Keep its exact site for an immediately chained member access.
    if (!site.explicitReceiver && site.arity !== 0) continue;
    // A synthetic free call for ptr in api::make().ptr()->run() starts
    // at make as well. It cannot replace the qualified producer.
    const key = producerKey(site.inScope, site.atRange);
    if (!site.explicitReceiver) {
      calls.set(key, calls.get(key) ?? site);
      continue;
    }
    calls.set(key, site);
    const group = byScope.get(site.inScope);
    if (group) group.push(site);
    else byScope.set(site.inScope, [site]);
  }
  for (const [id, sites] of byScope) {
    const scope = scopes.scopeTree.getScope(id);
    if (scope) indexBoundProducers(scope, sites, calls);
  }
  if (calls.size)
    qualifiedProducers.set(scopes, {
      index: qualifiedNsMemberIndex(files),
      members: factoryMemberSites(scopes, calls),
      calls,
      results: new WeakMap(),
      factoryCalls: new WeakMap(),
    });
}

// Successive member calls share a start position. Use their different end
// positions to identify the immediate receiver of each access.
function factoryMemberSites(
  scopes: ScopeResolutionIndexes,
  calls: ReadonlyMap<string, ReferenceSite>,
) {
  const members = new Map<string, ReferenceSite>();
  for (const site of scopes.referenceSites) {
    if (site.kind !== 'call' || site.callForm !== 'member') continue;
    const key = producerKey(site.inScope, site.atRange);
    if (!calls.get(key)?.explicitReceiver) continue;
    const { endLine, endCol } = site.atRange;
    members.set(`${key}:${endLine}:${endCol}`, site);
  }
  return members;
}

export const cppReceiverCallSite: ScopeResolver['receiverCallSite'] = (site, scopes) => {
  const receiver = site.explicitReceiver?.name;
  if (site.callForm !== 'member' || !receiver?.endsWith(')')) return;
  const pass = qualifiedProducers.get(scopes);
  if (!pass?.members.size) return;
  const key = producerKey(site.inScope, site.atRange);
  const { startLine, startCol } = site.atRange;
  const lines = receiver.split('\n');
  const endLine = startLine + lines.length - 1;
  const endCol = (lines.length === 1 ? startCol : 0) + (lines.at(-1)?.length ?? 0);
  const producer = pass.members.get(`${key}:${endLine}:${endCol}`);
  if (!producer || producer === site) return;
  return {
    name: producer.name,
    range: producer.atRange,
    declaredMemberResult(method, index) {
      if (!method.ownerId || !method.returnType) return;
      const owner = index.classScopeByDefId.get(method.ownerId);
      if (!owner) return;
      return {
        rawName: method.returnType,
        declaredAtScope: owner.id,
        lookupPosition: method.declarationRange,
        source: 'return-annotation',
      };
    },
    projectIndexedResult(returned) {
      const declaredSpelling = returned.declaredSpelling ?? returned.rawName;
      const rawName = normalizeCppTypeName(declaredSpelling, { preserveGlobal: true });
      if (!rawName) return;
      pass.results.set(site.atRange, {
        ...returned,
        rawName,
        declaredSpelling,
        lookupPurpose: 'type',
      });
      return { spelling: rawName, addressable: false };
    },
  };
};

// Resolve a return alias at its declaration, but check class completeness at the call.
export function cppFactoryCall(ref: TypeRef, scopes: ScopeResolutionIndexes) {
  return qualifiedProducers.get(scopes)?.factoryCalls.get(ref);
}

/** The compound receiver lookup returns a class. Keep the expression type
 * at that same member site for the access operator and object qualifiers. */
export function cppQualifiedResultAt(site: ReferenceSite, scopes: ScopeResolutionIndexes) {
  return qualifiedProducers.get(scopes)?.results.get(site.atRange);
}

/** For make<T>()->run(), the free call and the member access start at
 * the same position. A name-only return binding still contains T. */
export function cppUnqualifiedFactoryResult(
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  lookup: QualifiedLookup,
) {
  const expression = site.explicitReceiver?.name;
  if (site.callForm !== 'member' || !expression?.endsWith(')')) return;
  const pass = qualifiedProducers.get(scopes);
  const call = pass?.calls.get(producerKey(site.inScope, site.atRange));
  if (!call || call.explicitReceiver || call.arity !== 0) return;
  const member = expression.replace(/\(\s*\)$/, '').trimEnd();
  const template = hasExplicitArguments(member, call.name) && member.endsWith('>');
  if (member !== call.name && !template) return;
  const ordinary = findCallableBindingsAndAdlBlocker(call.inScope, call.name, scopes, {
    position: call.atRange,
    keepRedeclarations: true,
  });
  if (ordinary.nonCallableFound || ordinary.blockScopeDeclFound) return;
  const explicit = template ? explicitArguments(member) : undefined;
  if (explicit === null) return;
  const caller = scopes.scopeTree.getScope(call.inScope);
  const eligible = eligibleMemberDeclarations(
    ordinary.callables,
    explicit,
    call,
    caller,
    scopes,
    lookup,
  );
  const callables = admittedCallables(
    eligible,
    scopes,
    caller && { filePath: caller.filePath, position: call.atRange },
  );
  const target = narrowQualifiedCall(callables, call);
  if (!target || target === 'ambiguous' || target.ownerId || !target.typeParameters?.length) return;
  const selected = visibleReturnDeclaration(eligible.declarations, target, scopes);
  const owner =
    pass.index.ownerScopeByDefId.get(selected.nodeId) ??
    scopes.moduleScopes.byFilePath.get(selected.filePath);
  if (!owner) return;
  const result = factoryResult(selected, owner, explicit, call, lookup, scopes)?.returnAnnotation;
  if (result) pass.results.set(site.atRange, result);
  return result;
}

export function cppIndexedFactory(
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  lookup: QualifiedLookup,
) {
  if (site.callForm !== 'member') return;
  const chain = decodeReceiverChain(site.receiverChain);
  const index = chain?.steps.at(-1);
  if (!chain || chain.truncated || index?.kind !== 'index' || index.operand?.kind === 'rejected')
    return;
  let type: TypeRef | undefined;
  if (chain.steps.length === 1) {
    // A stored result already carries the substituted return annotation.
    type = findReceiverTypeBinding(site.inScope, chain.baseReceiverName, scopes, {
      position: site.atRange,
    });
  } else if (chain.steps.length === 2 && chain.steps[0].kind === 'call') {
    const producer = qualifiedProducers
      .get(scopes)
      ?.calls.get(producerKey(site.inScope, site.atRange));
    if (!producer?.explicitReceiver || producer.name !== chain.steps[0].name) return;
    type = resolveCppQualifiedCallee(
      writtenCallee(producer),
      site.inScope,
      scopes,
      producer.atRange,
      lookup,
    )?.returnAnnotation;
  }
  if (!type) return;
  const { source, rawName, declaredSpelling } = type;
  if (source === 'return-annotation')
    return declaredSpelling && { type, written: declaredSpelling, operand: index.operand };
  // In "auto dogs = std::make_unique<Dog[]>(3)", dogs[0] is a Dog.
  const element =
    source === 'constructor-inferred' &&
    cppStandardFactoryElement(declaredSpelling ?? rawName, () => true, true);
  if (element) return { type, written: element + '*', operand: index.operand };
}

/** The path and the arguments that the source gives this call. */
function writtenCall(callee: string, site: ReferenceSite) {
  // A binding can enclose several calls. Check the whole spelling, keeping
  // any leading global qualifier that type normalization stripped.
  const written = writtenCallee(site);
  if (
    written !== callee &&
    written.replace(/^::/, '').replace(/\s/g, '') !== callee.replace(/\s/g, '')
  )
    return;
  const parts = splitCppQualifiedCallee(written);
  if (!parts) return;
  const explicit = hasExplicitArguments(parts.member, site.name)
    ? explicitArguments(parts.member)
    : undefined;
  return explicit === null ? undefined : { written, parts, explicit };
}

export function resolveCppQualifiedCallee(
  callee: string,
  caller: ScopeId,
  scopes: ScopeResolutionIndexes,
  position: TypeRef['lookupPosition'],
  lookup: QualifiedLookup,
): QualifiedCallee | undefined {
  if (!position || !callee.includes('::')) return;
  const pass = qualifiedProducers.get(scopes);
  const site = pass?.calls.get(producerKey(caller, position));
  // The result of a direct call ::hold<User>().go() can be any type. A binding
  // such as auto x = ::make<User>() is taken as the type that it names.
  const isDirect = !!site && comparePositions(site.atRange, position) === 0;
  const global = () => assumedGlobalResult(callee, position, caller, scopes, isDirect);
  // ::Item{} is not a call.
  if (!pass || !site) return global();
  const call = writtenCall(callee, site);
  if (!call) return;
  const { written, parts, explicit } = call;
  // The index uses the declared name. The site keeps the template-id for
  // filtering non-template overloads and reading explicit type arguments.
  const producer = resolveCppQualifiedNamespaceMember(
    parts.receiver,
    site.name,
    { producer: pass.index, explicit },
    scopes,
    site,
    caller,
    lookup,
  );
  if (producer === 'ambiguous') return;
  // A stored std::make_unique<T>() keeps its written form. Its members need
  // both the wrapper and the element, and the return type names one of them.
  const isStandard = producer?.namespacePrefix === 'std';
  if (isStandard && !isDirect && cppStandardFactoryElement(written, () => true)) return;
  const owner = producer && pass.index.ownerScopeByDefId.get(producer.nodeId);
  // ns::Ref<Dog>(p) constructs a class. An arrow on it calls its operator.
  const isClass = () => !!lookup.argumentCategory(`${parts.receiver}::${site.name}`, site, scopes);
  const assumed = () => (isDirect ? undefined : assumedResult(parts.receiver, explicit, site));
  let selected: QualifiedCallee | undefined = producer;
  if (!producer)
    selected =
      classFactoryResult(parts.receiver, explicit, site, lookup, scopes) ??
      global() ??
      (isClass() ? undefined : assumed());
  else if (owner) selected = factoryResult(producer, owner, explicit, site, lookup, scopes);
  // The body of an auto function does not always show what it returns.
  if (selected && !selected.returnAnnotation && isDeducedResult(selected))
    selected = assumed() ?? selected;
  if (selected?.returnAnnotation) pass.results.set(position, selected.returnAnnotation);
  return selected;
}

/** The result of Factory::create<T>(), from the overload the call selects. */
function classFactoryResult(
  receiver: string,
  explicit: readonly string[] | undefined,
  site: ReferenceSite,
  lookup: QualifiedLookup,
  scopes: ScopeResolutionIndexes,
) {
  const named = lookup.classMembers(receiver, site, scopes);
  if (!named) return;
  const caller = scopes.scopeTree.getScope(site.inScope);
  // Class lookup already established that the members are visible here.
  const { declarations } = eligibleMemberDeclarations(
    named.members,
    explicit,
    site,
    caller,
    scopes,
    lookup,
    () => true,
  );
  const viable = deductionCandidates(declarations, site, explicit, lookup, scopes);
  if (!viable.length) return;
  const call = explicitCall(viable, site, explicit, lookup, scopes);
  const selected = narrowQualifiedCall(viable, site, call);
  if (!selected || selected === 'ambiguous') return;
  return factoryResult(selected, named.owner, explicit, site, lookup, scopes);
}

/** An auto function returns a copy, as if the result was passed by value. */
function copiedResult(type: TypeRef): TypeRef {
  const { declaredSpelling: spelling } = type;
  return spelling ? { ...type, declaredSpelling: decayedCppType(spelling) } : type;
}

/** The result of a call ::name() if the global namespace declares no function of that name.
 * It can be a class, or come from a using-directive. If ::make<User> has no declaration
 * here at all, it most likely returns a User. */
function assumedGlobalResult(
  callee: string,
  position: NonNullable<TypeRef['lookupPosition']>,
  caller: ScopeId,
  scopes: ScopeResolutionIndexes,
  isDirect: boolean,
): QualifiedCallee | undefined {
  if (!callee.startsWith('::')) return;
  if (splitCppQualifiedCallee(callee)?.receiver !== CPP_GLOBAL_NAMESPACE) return;
  const written = callee.slice(CPP_GLOBAL_NAMESPACE.length).trim();
  const file = scopes.scopeTree.getScope(caller)?.filePath;
  const global = file && scopes.moduleScopes.byFilePath.get(file);
  if (!global) return;
  const [, name, type] = /^(\p{XID_Continue}+)\s*<\s*(\p{XID_Continue}+)\s*>$/u.exec(written) ?? [];
  const isFactory = name && !findClassBindingInScope(global, name, scopes);
  if (isFactory && isDirect) return;
  const returnAnnotation: TypeRef = {
    rawName: isFactory ? type : written,
    declaredAtScope: isFactory ? caller : global,
    lookupPosition: position,
    lookupPurpose: isFactory ? 'type' : 'value',
    source: 'return-annotation',
  };
  return { nodeId: '', filePath: '', type: 'Function', qualifiedName: written, returnAnnotation };
}

const isDeducedResult = ({ returnType }: SymbolDefinition) =>
  CPP_PLACEHOLDER_TYPES.has(returnType ?? '');

/** The stored result of a function that nothing here describes. */
function assumedResult(
  receiver: string,
  explicit: readonly string[] | undefined,
  site: ReferenceSite,
): QualifiedCallee | undefined {
  if (!explicit?.length) return;
  const qualifiedName = `${receiver}::${site.name}`;
  const returnAnnotation = assumedCppResult(receiver, site.name, explicit, site);
  if (!returnAnnotation) return;
  return { nodeId: '', filePath: '', type: 'Function', qualifiedName, returnAnnotation };
}

// A name-keyed type binding cannot hold two return types for make.
// Keep the type of the selected declaration, including its lookup scope.
function factoryResult(
  producer: SymbolDefinition,
  owner: ScopeId,
  explicit: readonly string[] | undefined,
  site: ReferenceSite,
  lookup: QualifiedLookup,
  scopes: ScopeResolutionIndexes,
): QualifiedCallee | undefined {
  const facts = templateFacts(producer, lookup);
  const isDeduced = isDeducedResult(producer);
  const written = isDeduced ? facts?.deducedReturn : producer.returnType;
  if (!written) return producer;
  const transformed = cppTransformedType(written);
  const returnType = transformed?.type ?? written;
  const declared: TypeRef = {
    rawName: normalizeCppTypeName(returnType, { preserveGlobal: true }),
    declaredSpelling: returnType,
    declaredAtScope: owner,
    bindingRange: producer.declarationRange,
    lookupPosition: producer.declarationRange,
    lookupPurpose: 'type',
    source: 'return-annotation',
  };
  const argument = lookup.factoryTypeArgument(
    producer,
    cppSlotArguments(facts, explicit ?? []),
    declared,
    site,
    (a, b) => lookup.sameFactoryArgument(a, b, site, scopes),
    scopes,
  );
  if (!argument) return;
  const spelling = argument.declaredSpelling ?? argument.rawName;
  const result = transformed?.apply
    ? { ...argument, declaredSpelling: transformed.apply(spelling) }
    : argument;
  // decltype(auto) keeps the exact type, and auto& or const auto add their own.
  const isCopy =
    isDeduced &&
    producer.returnType !== 'decltype(auto)' &&
    !/[*&]$|\b(?:const|volatile)\b/.test(returnType);
  const returnAnnotation = isCopy ? copiedResult(result) : result;
  qualifiedProducers.get(scopes)?.factoryCalls.set(returnAnnotation, site);
  return { ...producer, returnAnnotation };
}

// The shared reader can omit a non-ASCII slot. Restore the parser's names
// before pairing redeclarations, including the source of each copied default.
function namedTemplateSlots(def: SymbolDefinition, lookup?: QualifiedLookup) {
  const slots = templateFacts(def, lookup)?.parameterSlots;
  if (!slots) return def;
  const typeParameters = [];
  for (const slot of slots) {
    if (slot.name === CPP_INVENTED_SLOT) break;
    if (!slot.name) return def;
    typeParameters.push({ name: slot.name, defaultType: slot.defaultType });
  }
  return { ...def, typeParameters };
}

function eligibleMemberDeclarations(
  candidates: readonly SymbolDefinition[],
  explicit: readonly string[] | undefined,
  callsite: QualifiedCallsite | undefined,
  caller: Scope | undefined,
  scopes: ScopeResolutionIndexes,
  lookup?: QualifiedLookup,
  visible?: (def: SymbolDefinition) => boolean | undefined,
) {
  const members =
    candidates.length > 1 && candidates.some((def) => def.templateConstraints)
      ? candidates.map((def) => namedTemplateSlots(def, lookup))
      : candidates;
  const site = callsite?.atRange;
  const unread = declaredByUnreadPrototype(members, (file, at) => {
    if (!caller || !site) return true;
    if (file === caller.filePath) return comparePositions(at, site) <= 0;
    return cppHeaderVisibleBefore(scopes, caller.filePath, site.startLine, file);
  });
  const seen = members.filter(
    (def) =>
      visible?.(def) ??
      (unread.declared.has(def) || declarationVisible(def, callsite, caller, scopes)),
  );
  // If no visible overload takes the arguments, the call names one that is not visible.
  const isLimited =
    seen.some((def) => mayTakeArguments(def, callsite)) ||
    mayNameLibraryFunction(callsite, explicit);
  const others = isLimited ? [] : members.filter((def) => !seen.includes(def));
  const known = [...seen, ...declaredElsewhere(others, caller, scopes)];
  // If every declaration is in a file we know, the one before the call is
  // unreadable, as in DECLARE(f). A definition below the call still names it, but
  // not if that declaration is known to have other parameter types.
  const isKnown = isLimited || known.length > 0 || unread.isMissing;
  const available = isKnown ? known : members.filter((def) => hasBody(def, scopes));
  const declarations = inheritedTemplateDefaults(available, explicit?.length ?? 0, scopes).filter(
    (def) => acceptsExplicitArguments(def, explicit, callsite, scopes, lookup),
  );
  return { members, declarations };
}

// Check defaults on the visible prototype without discarding its body.
// A single eligible declaration admits its whole redeclaration group.
function admittedCallables(
  { members, declarations }: ReturnType<typeof eligibleMemberDeclarations>,
  scopes: ScopeResolutionIndexes,
  caller: Parameters<typeof collapseCppRedeclarations>[2],
) {
  if (declarations.length === members.length)
    return collapseCppRedeclarations(members, scopes, caller);
  const accepted = new Set(declarations.map((def) => def.nodeId));
  return collapseCppRedeclarations(members, scopes, caller, (def) => accepted.has(def.nodeId));
}

function qualifiedNamespaceAlias(
  receiver: string,
  memberName: string,
  callerScope: ScopeId | undefined,
  scopes: ScopeResolutionIndexes,
  callsite?: QualifiedCallsite,
  lookup?: QualifiedLookup,
) {
  // Object access (x.m() or x->m()) cannot name a namespace alias.
  if (callerScope === undefined || callsite?.callForm !== 'free') return;
  return lookup?.namespaceAlias(receiver, memberName, callerScope, scopes, callsite.atRange);
}

export function resolveCppQualifiedNamespaceMember(
  receiverName: string,
  memberName: string,
  source:
    | readonly ParsedFile[]
    | {
        producer: QualifiedNsMemberIndex;
        explicit: readonly string[] | undefined;
      },
  scopes: ScopeResolutionIndexes,
  callsite?: QualifiedCallsite,
  callerScope?: ScopeId,
  lookup?: QualifiedLookup,
): QualifiedTarget {
  const producer = 'producer' in source;
  const { receiver, explicit } = producer
    ? { receiver: receiverName, explicit: source.explicit }
    : qualifiedCallSpelling(receiverName, memberName, callsite?.rawQualifiedName);
  if (explicit === null) return 'ambiguous';
  const alias = qualifiedNamespaceAlias(
    receiver,
    memberName,
    callerScope,
    scopes,
    callsite,
    lookup,
  );
  if (alias === null) return 'ambiguous';
  // A visible namespace alias can hide a class in an enclosing scope.
  // Only look for a class or a template parameter after lexical alias lookup.
  if (
    producer &&
    !alias &&
    callerScope &&
    !receiver.startsWith('::') &&
    isCppNamespaceQualifierShadowed(
      receiver.split('::', 1)[0].trim(),
      callerScope,
      scopes,
      callsite?.atRange,
    )
  )
    return;
  // The same visible alias determines both the call and its result.
  // A namespace hidden by that alias contributes no overloads.
  const candidates =
    alias?.declarations ??
    qualifiedDeclarations(
      receiver,
      memberName,
      producer ? source.producer : qualifiedNsMemberIndex(source),
      scopes,
      callerScope,
    );
  const caller = callerScope !== undefined ? scopes.scopeTree.getScope(callerScope) : undefined;
  const { members, declarations } = eligibleMemberDeclarations(
    candidates,
    explicit,
    callsite,
    caller,
    scopes,
    lookup,
    alias?.visible,
  );
  if (declarations.length === 0) return alias ? 'ambiguous' : undefined;
  const allHits = admittedCallables(
    { members, declarations },
    scopes,
    caller && { filePath: caller.filePath, position: callsite?.atRange },
  );
  const viable = deductionCandidates(allHits, callsite, explicit, lookup, scopes);
  if (!viable.length) return 'ambiguous';
  const call = explicitCall(viable, callsite, explicit, lookup, scopes);
  const selected = narrowQualifiedCall(viable, callsite, call, !!alias);
  if (callsite && !producer) return declarationAnchor(selected, members, scopes);
  if (typeof selected === 'object') return visibleReturnDeclaration(declarations, selected, scopes);
  return sameResult(selected, viable);
}

/** The result of a tie is known if all of the overloads return the same type. A T* of
 * two templates can still differ by the default of T. */
function sameResult(
  selected: 'ambiguous' | undefined,
  overloads: readonly SymbolDefinition[],
): QualifiedTarget {
  if (!selected) return 'ambiguous';
  const written = (def: SymbolDefinition) => JSON.stringify([def.returnType, def.typeParameters]);
  const [first, ...others] = overloads;
  const isKnown = first.returnType && !CPP_PLACEHOLDER_TYPES.has(first.returnType);
  return isKnown && others.every((def) => written(def) === written(first)) ? first : 'ambiguous';
}

// The graph keeps the first occurrence of a same-file function ID. Use its
// location after overload selection so a later body cannot fall back to the
// simple name of a function in a different namespace. Only identical
// constraint payloads produce the same graph ID.
function declarationAnchor(
  selected: QualifiedTarget,
  members: readonly SymbolDefinition[],
  scopes: ScopeResolutionIndexes,
) {
  if (!selected || selected === 'ambiguous' || members.length < 2) return selected;
  const others = members.filter((member) => member !== selected);
  const group = cppDeclarationsOfNode([selected, ...others], scopes);
  const constraints = JSON.stringify(selected.templateConstraints);
  let first = selected;
  for (const member of group) {
    if (
      member.filePath === selected.filePath &&
      member.declarationRange &&
      first.declarationRange &&
      comparePositions(member.declarationRange, first.declarationRange) < 0 &&
      JSON.stringify(member.templateConstraints) === constraints
    )
      first = member;
  }
  return first;
}

// The enclosing specialization is part of the container name. Compare
// known terminal arguments too, leaving unsupplied slots for deduction.
function conflictingSpecialization(
  def: SymbolDefinition,
  site: QualifiedCallsite,
  explicit?: readonly string[],
) {
  return def.parameterTypeClasses?.some((param, i) => {
    const arg = site.argumentTypeClasses?.[i];
    if (!param.base.includes('>::') || param.base !== arg?.base) return false;
    return param.templateArguments?.some((raw, j) => {
      const slot = def.typeParameters?.findIndex((p) => p.name === raw) ?? -1;
      const expected = slot < 0 ? raw : explicit?.[slot];
      const given = arg.templateArguments?.[j];
      return (
        expected &&
        given &&
        CPP_FUNDAMENTAL_POINTEE.test(expected) &&
        CPP_FUNDAMENTAL_POINTEE.test(given) &&
        normalizeCppTemplateArgType(expected) !== normalizeCppTemplateArgType(given)
      );
    });
  });
}

function deductionCandidates(
  candidates: SymbolDefinition[],
  site: QualifiedCallsite | undefined,
  explicit: readonly string[] | undefined,
  lookup: QualifiedLookup | undefined,
  scopes: ScopeResolutionIndexes,
) {
  if (!site?.argumentTypeClasses) return candidates;
  const { inScope, atRange, argumentDetails } = site;
  const sameType: CppSameType | undefined =
    lookup && inScope && atRange
      ? (a, b) => lookup.sameFactoryArgument(a, b, { inScope, atRange, argumentDetails }, scopes)
      : undefined;
  return candidates.filter((def) => {
    const filled = explicit && cppSlotArguments(templateFacts(def, lookup), explicit);
    return (
      !conflictingSpecialization(def, site, filled) &&
      !conflictingTemplateArguments(def, site, sameType, filled?.length)
    );
  });
}

function explicitCall(
  candidates: readonly SymbolDefinition[],
  site: QualifiedCallsite | undefined,
  explicit: readonly string[] | undefined,
  lookup: QualifiedLookup | undefined,
  scopes: ScopeResolutionIndexes,
): CppExplicitCall | undefined {
  if (!explicit?.length || !site?.inScope || !site.atRange) return;
  const call = { ...site, inScope: site.inScope, atRange: site.atRange };
  const signatures = lookup?.explicitSignatures(candidates, explicit, call, scopes);
  return signatures && { signatures, supplied: explicit };
}

function hooksAt({ argumentTypeClasses }: QualifiedCallsite) {
  return argumentTypeClasses
    ? { ...CPP_NARROWING_HOOKS, argumentTypeClasses }
    : CPP_NARROWING_HOOKS;
}

function narrowQualifiedCall(
  allHits: SymbolDefinition[],
  callsite: QualifiedCallsite | undefined,
  explicit?: CppExplicitCall,
  viaAlias = false,
): QualifiedTarget {
  if (!callsite) return allHits.length === 1 ? allHits[0] : 'ambiguous';
  if (allHits.length === 1 && cppArityCompatibility(allHits[0], callsite) === 'incompatible')
    return undefined;

  // Even a single function may reject a known conversion. Use the same
  // original argument shape for direct calls, aliases and result deduction.
  const hooks = hooksAt(callsite);
  const { candidates: narrowed, unresolved } = explicit
    ? narrowExplicitOverloads(allHits, explicit, callsite, hooks)
    : narrowOverloads(allHits, callsite.arity, callsite.argumentTypes, hooks);
  if (unresolved) {
    // Unknown types and access do not rule out the only function. A call
    // through an alias or to a constrained template needs a known conversion.
    const [only] = allHits;
    const needsProof = viaAlias || allHits.length > 1 || only.templateConstraints;
    return needsProof || rejectsArguments(only, hooks) ? 'ambiguous' : only;
  }
  if (narrowed.length === 1) return narrowed[0];
  if (narrowed.length === 0) return undefined;
  return preferCppConstraint(narrowed, callsite) ?? 'ambiguous';
}
