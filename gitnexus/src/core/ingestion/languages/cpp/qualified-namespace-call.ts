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
import type { QualifiedCallee } from '../../scope-resolution/contract/scope-resolver.js';
import {
  narrowOverloadCandidatesOrUnknown,
  type OverloadNarrowingHookCtx,
} from '../../scope-resolution/passes/overload-narrowing.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { maskRawStrings } from './template-parameters.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { findReceiverTypeBinding } from '../../scope-resolution/scope/walkers.js';
import {
  qualifiedDeclarations,
  qualifiedNsMemberIndex,
  splitCppQualifiedCallee,
  type QualifiedNsMemberIndex,
} from './inline-namespaces.js';
import { CPP_NARROWING_HOOKS } from './overload-hooks.js';
import { conflictingTemplateArguments, type CppSameType } from './constraint-filter.js';
import { preferCppConstraint } from './constraint-order.js';
import {
  callableRedeclarationSignature,
  collapseCppRedeclarations,
  findCallableBindingsAndAdlBlocker,
  visiblePrototypes,
} from './callable-bindings.js';
import { cppArityCompatibility } from './arity.js';
import { cppHeaderVisibleBefore, cppIncludeClosure } from './include-closure.js';
import type { cppTypeNameAt } from './member-lookup.js';
import type { cppFactoryTypeArgument, CppDefaultSource } from './ctad.js';
import {
  CPP_FUNDAMENTAL_POINTEE,
  CPP_VALUE_ARGUMENT_PREFIX,
  normalizeCppTypeName,
  cppStandardFactory,
} from './interpret.js';
import type { cppNamespaceAliasCall, cppSameFactoryArgument } from './type-aliases.js';

// Return-type lookup receives the scope indexes but no parsed files.
// Keep just the call evidence and the existing namespace index for that pass.
let qualifiedProducers = new WeakMap<
  ScopeResolutionIndexes,
  {
    index: QualifiedNsMemberIndex;
    calls: Map<string, ReferenceSite>;
    results: WeakMap<NonNullable<TypeRef['lookupPosition']>, TypeRef>;
  }
>();

export function clearCppQualifiedProducers(): void {
  qualifiedProducers = new WeakMap();
}

/** The call targets the body, but a factory's return annotation can depend on
 * names visible only in its header. Use the caller's unique visible declaration
 * for type lookup after proving the candidates denote the same function. */
function visibleReturnDeclaration(
  declarations: readonly SymbolDefinition[],
  selected: SymbolDefinition,
  caller: ScopeId | undefined,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition {
  if (caller === undefined || (declarations.length === 1 && declarations[0] === selected))
    return selected;
  const file = scopes.scopeTree.getScope(caller)?.filePath;
  if (file === undefined) return selected;
  const visible = cppIncludeClosure(scopes)(file);
  if (visible.has(selected.filePath) && declarations.some((d) => d.nodeId === selected.nodeId))
    return selected;
  const signature = callableRedeclarationSignature(selected, scopes);
  if (!signature) return selected;
  const available = declarations.filter(
    (def) => visible.has(def.filePath) && callableRedeclarationSignature(def, scopes) === signature,
  );
  return available.length === 1 ? available[0] : selected;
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
}

// Split on the masked spelling but look up each argument using the exact
// literal. An embedded quote must not expose a comma or comment to the
// shared scanner, and distinct raw strings can have the same length.
function qualifiedTemplateArguments(member: string) {
  if (!member.includes('R"')) return typeApplicationArguments(member) ?? [];
  const { spelling, masked } = maskRawStrings(member);
  let start = masked.indexOf('<') + 1;
  return (typeApplicationArguments(masked) ?? []).map((argument) => {
    const offset = masked.indexOf(argument, start);
    start = offset + argument.length;
    return spelling.slice(offset, start);
  });
}

// A class qualifier can have a list of its own. Only the terminal list
// supplies member arguments. Keep the qualifier intact for base lookup.
export function explicitMemberArguments(site: ReferenceSite, name: string) {
  const raw = site.rawQualifiedName;
  if (site.callForm !== 'member' || name !== site.name || !raw?.includes('<')) return;
  const parts = splitCppQualifiedCallee(raw);
  const member = parts?.member ?? raw;
  if (!member.startsWith(name) || !member.slice(name.length).trimStart().startsWith('<')) return;
  return {
    supplied: qualifiedTemplateArguments(member),
    site: { ...site, rawQualifiedName: parts ? parts.receiver + '::' + name : undefined },
  };
}

/** Keep the whole written qualifier when the capture names this member.
 * An explicit template argument list excludes non-template overloads. */
function qualifiedCallSpelling(receiver: string, member: string, raw?: string) {
  const written = raw ? splitCppQualifiedCallee(raw) : undefined;
  if (!written) return { receiver };
  const explicit =
    written.member.startsWith(member) &&
    written.member.slice(member.length).trimStart().startsWith('<');
  return {
    receiver: written.member === member || explicit ? written.receiver : receiver,
    explicit: explicit ? qualifiedTemplateArguments(written.member) : undefined,
  };
}

// Defaults may be split across prototypes. Start from the declaration
// supplying the first omitted argument so its names stay in scope. A later
// slot can forward an earlier parameter even if the prototypes rename it.
function inheritedTemplateDefaults(
  members: readonly SymbolDefinition[],
  supplied: number,
  caller: Scope,
  position: Range,
  scopes: ScopeResolutionIndexes,
) {
  return members.map((def) => {
    const params = def.typeParameters;
    if (!params?.[supplied]?.defaultType || !params.slice(supplied).some((p) => !p.defaultType))
      return def;
    const signature = callableRedeclarationSignature(def, scopes);
    if (!signature) return def;
    const same = members.filter(
      (other) => callableRedeclarationSignature(other, scopes) === signature,
    );
    const visible = visiblePrototypes(same, scopes, { filePath: caller.filePath, position });
    const inheritedDefaults = new Map<number, CppDefaultSource>();
    const typeParameters = params.map((param, i) => {
      if (i < supplied || param.defaultType) return param;
      const previous = visible.find((candidate) => candidate.typeParameters?.[i]?.defaultType);
      const defaultType = previous?.typeParameters?.[i]?.defaultType;
      if (!previous || !defaultType) return param;
      // A copied default keeps its original parameter names and lookup scope.
      const scope = qualifiedProducers.get(scopes)?.index.ownerScopeByDefId.get(previous.nodeId);
      inheritedDefaults.set(i, { previous, scope });
      return { ...param, defaultType };
    });
    return { ...def, typeParameters, inheritedDefaults };
  });
}

// The declaration providing an omitted argument has to be visible now.
function templateDefaultsVisible(
  def: SymbolDefinition,
  site: QualifiedCallsite | undefined,
  caller: Scope | undefined,
  scopes: ScopeResolutionIndexes,
) {
  const at = def.declarationRange;
  if (!caller || !site?.atRange || !at) return true;
  if (caller.filePath === def.filePath) return compareStart(at, site.atRange) <= 0;
  return cppHeaderVisibleBefore(scopes, caller.filePath, site.atRange.startLine, def.filePath);
}

// An empty call cannot deduce a missing parameter. An explicit template
// argument list excludes ordinary overloads even when the list is empty.
function acceptsExplicitArguments(
  def: SymbolDefinition,
  explicit: readonly string[] | undefined,
  site: QualifiedCallsite | undefined,
  caller: Scope | undefined,
  scopes: ScopeResolutionIndexes,
  lookup?: QualifiedLookup,
) {
  if (!def.typeParameters?.length && !def.templateConstraints) return explicit === undefined;
  const at = def.declarationRange;
  const facts = at && lookup?.typeNameAt(def.filePath, at);
  if (facts?.templateArity === undefined) return true;
  const args = explicit ?? [];
  if (args.length > facts.templateArity) return false;
  const required = facts.requiredTemplateArity ?? facts.templateArity;
  if ((site?.arity ?? def.parameterCount) === 0 && args.length < facts.templateArity) {
    const params =
      'inheritedDefaults' in def
        ? def.typeParameters
        : (facts.parameterSlots ?? def.typeParameters);
    if (
      params?.length === facts.templateArity
        ? params.slice(args.length).some((p) => !p.defaultType)
        : args.length < required
    )
      return false;
    if (!templateDefaultsVisible(def, site, caller, scopes)) return false;
  }
  return args.every((arg, i) =>
    facts.parameterKinds?.[i] === 'type'
      ? !CPP_VALUE_ARGUMENT_PREFIX.test(arg)
      : !CPP_FUNDAMENTAL_POINTEE.test(arg),
  );
}

function producerKey(scope: ScopeId, point: NonNullable<TypeRef['lookupPosition']>) {
  return `${scope}\0${point.startLine}:${point.startCol}`;
}

function compareStart(a: Range, b: Range) {
  return a.startLine - b.startLine || a.startCol - b.startCol;
}

// Find the outer call of an initializer without scanning all the calls
// in the same block for every declaration.
function producerSite(sites: readonly ReferenceSite[], binding: Range) {
  let lo = 0;
  let hi = sites.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareStart(sites[mid].atRange, binding) < 0) lo = mid + 1;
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
  sites.sort((a, b) => compareStart(a.atRange, b.atRange));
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
    calls.set(producerKey(site.inScope, site.atRange), site);
    if (!site.explicitReceiver) continue;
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
      calls,
      results: new WeakMap(),
    });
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
  const template =
    member.startsWith(call.name) && member.slice(call.name.length).trimStart().startsWith('<');
  if (member !== call.name && !(template && member.endsWith('>'))) return;
  const ordinary = findCallableBindingsAndAdlBlocker(call.inScope, call.name, scopes, {
    position: call.atRange,
  });
  if (ordinary.nonCallableFound || ordinary.blockScopeDeclFound) return;
  const explicit = template ? qualifiedTemplateArguments(member) : undefined;
  const caller = scopes.scopeTree.getScope(call.inScope);
  const { declarations } = eligibleMemberDeclarations(
    ordinary.callables,
    explicit,
    call,
    caller,
    scopes,
    lookup,
  );
  const selected = narrowQualifiedCall([...declarations], call, false);
  if (!selected || selected === 'ambiguous' || selected.ownerId || !selected.typeParameters?.length)
    return;
  const owner =
    pass.index.ownerScopeByDefId.get(selected.nodeId) ??
    scopes.moduleScopes.byFilePath.get(selected.filePath);
  if (!owner) return;
  const result = factoryResult(selected, owner, member, call, lookup, scopes)?.returnAnnotation;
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
    const callee =
      producer.rawQualifiedName ?? producer.explicitReceiver?.name + '::' + producer.name;
    type = resolveCppQualifiedCallee(
      callee,
      site.inScope,
      scopes,
      producer.atRange,
      lookup,
    )?.returnAnnotation;
  }
  if (type?.source === 'return-annotation' && type.declaredSpelling)
    return { type, written: type.declaredSpelling, operand: index.operand };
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
  if (!pass || !site) return;
  // A binding can enclose several calls. Check the whole spelling, keeping
  // any leading global qualifier that type normalization stripped.
  const written = site.rawQualifiedName ?? site.explicitReceiver?.name + '::' + site.name;
  if (
    written !== callee &&
    written.replace(/^::/, '').replace(/\s/g, '') !== callee.replace(/\s/g, '')
  )
    return;
  const parts = splitCppQualifiedCallee(written, caller, scopes, site.atRange);
  if (!parts) return;
  // The index uses the declared name. The site keeps the template-id for
  // filtering non-template overloads and reading explicit type arguments.
  const producer = resolveCppQualifiedNamespaceMember(
    parts.receiver,
    site.name,
    { producer: pass.index },
    scopes,
    site,
    caller,
    lookup,
  );
  if (producer === 'ambiguous' || !producer) return;
  const owner = pass.index.ownerScopeByDefId.get(producer.nodeId);
  const selected: QualifiedCallee | undefined = owner
    ? factoryResult(producer, owner, parts.member, site, lookup, scopes)
    : producer;
  if (selected?.returnAnnotation) pass.results.set(position, selected.returnAnnotation);
  return selected;
}

// A name-keyed type binding cannot hold two return types for make.
// Keep the type of the selected declaration, including its lookup scope.
function factoryResult(
  producer: SymbolDefinition,
  owner: ScopeId,
  member: string,
  site: ReferenceSite,
  lookup: QualifiedLookup,
  scopes: ScopeResolutionIndexes,
): QualifiedCallee | undefined {
  if (!producer.returnType || producer.returnType === 'auto') return producer;
  const declared: TypeRef = {
    rawName: normalizeCppTypeName(producer.returnType, { preserveGlobal: true }),
    declaredSpelling: producer.returnType,
    declaredAtScope: owner,
    bindingRange: producer.declarationRange,
    lookupPosition: producer.declarationRange,
    lookupPurpose: 'type',
    source: 'return-annotation',
  };
  const returnAnnotation = lookup.factoryTypeArgument(
    producer,
    qualifiedTemplateArguments(member),
    declared,
    site,
    (a, b) => lookup.sameFactoryArgument(a, b, site, scopes),
  );
  if (returnAnnotation) return { ...producer, returnAnnotation };
}

// The shared reader can omit a non-ASCII slot. Restore the parser's names
// before pairing redeclarations, including the source of each copied default.
function namedTemplateSlots(def: SymbolDefinition, lookup?: QualifiedLookup) {
  const at = def.declarationRange;
  const slots = at && lookup?.typeNameAt(def.filePath, at)?.parameterSlots;
  if (!slots) return def;
  const typeParameters = [];
  for (const slot of slots) {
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
) {
  if (!explicit && callsite?.arity !== 0) return { members: candidates, declarations: candidates };
  const members =
    candidates.length > 1 && callsite?.arity === 0 && caller && callsite.atRange
      ? inheritedTemplateDefaults(
          candidates.map((def) => namedTemplateSlots(def, lookup)),
          explicit?.length ?? 0,
          caller,
          callsite.atRange,
          scopes,
        )
      : candidates;
  const declarations = members.filter((def) =>
    acceptsExplicitArguments(def, explicit, callsite, caller, scopes, lookup),
  );
  return { members, declarations };
}

export function resolveCppQualifiedNamespaceMember(
  receiverName: string,
  memberName: string,
  source: readonly ParsedFile[] | { producer: QualifiedNsMemberIndex },
  scopes: ScopeResolutionIndexes,
  callsite?: QualifiedCallsite,
  callerScope?: ScopeId,
  lookup?: QualifiedLookup,
): QualifiedTarget {
  const { receiver, explicit } = qualifiedCallSpelling(
    receiverName,
    memberName,
    callsite?.rawQualifiedName,
  );
  // Object access (x.m() or x->m()) cannot name a namespace alias.
  const alias =
    callerScope !== undefined && callsite?.callForm === 'free'
      ? lookup?.namespaceAlias(receiver, memberName, callerScope, scopes, callsite.atRange)
      : undefined;
  if (alias === null) return 'ambiguous';
  const producer = 'producer' in source;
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
  );
  if (declarations.length === 0) return alias ? 'ambiguous' : undefined;
  // Check defaults on the visible prototype without discarding its body.
  // A single eligible declaration admits its whole redeclaration group.
  const accepted = declarations.length === members.length ? undefined : new Set(declarations);
  const allHits = collapseCppRedeclarations(
    members,
    scopes,
    caller && { filePath: caller.filePath, position: callsite?.atRange },
    accepted ? (def) => accepted.has(def) && (!alias || alias.visible(def)) : alias?.visible,
  );
  const viable = deductionCandidates(allHits, callsite, explicit, lookup, scopes);
  if (!viable.length) return 'ambiguous';
  const selected = narrowQualifiedCall(viable, callsite, alias !== undefined);
  if (callsite && !producer) return declarationAnchor(selected, members, scopes);
  if (!selected || selected === 'ambiguous') return 'ambiguous';
  return visibleReturnDeclaration(declarations, selected, callerScope, scopes);
}

// The graph keeps the first occurrence of a same-file function ID. Use its
// location after overload selection so a later body cannot fall back to the
// simple name of a function in a different namespace. Template bodies can
// have distinct constraint IDs and must retain their own location.
function declarationAnchor(
  selected: QualifiedTarget,
  members: readonly SymbolDefinition[],
  scopes: ScopeResolutionIndexes,
) {
  if (!selected || selected === 'ambiguous' || members.length < 2 || selected.templateConstraints)
    return selected;
  const signature = callableRedeclarationSignature(selected, scopes);
  if (!signature) return selected;
  let first = selected;
  for (const member of members) {
    if (
      member.filePath === selected.filePath &&
      member.declarationRange &&
      first.declarationRange &&
      compareStart(member.declarationRange, first.declarationRange) < 0 &&
      callableRedeclarationSignature(member, scopes) === signature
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
        expected !== given &&
        CPP_FUNDAMENTAL_POINTEE.test(expected) &&
        CPP_FUNDAMENTAL_POINTEE.test(given)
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
  return candidates.filter(
    (def) =>
      !conflictingSpecialization(def, site, explicit) &&
      !conflictingTemplateArguments(def, site, sameType, explicit?.length),
  );
}

function narrowQualifiedCall(
  allHits: SymbolDefinition[],
  callsite: QualifiedCallsite | undefined,
  viaAlias: boolean,
): QualifiedTarget {
  if (!callsite) return allHits.length === 1 ? allHits[0] : 'ambiguous';
  const specializedOwner = callsite.argumentTypeClasses?.some(
    (arg) => arg.typeIdentity?.includes('<') || arg.base.includes('>::'),
  );
  if (allHits.length === 1) {
    const [target] = allHits;
    if (cppArityCompatibility(target, callsite) === 'incompatible') return undefined;
    // A single visible overload can still reject the arguments of an
    // alias call. Keep the same conversion and constraint checks below.
    if (!viaAlias && !target.templateConstraints && !specializedOwner) return target;
  }

  // A tie or an unresolved conversion must suppress the qualified fallback.
  // The string argument type can collapse long long to int. Preserve the
  // original argument shape when choosing between visible alias targets
  // or checking a constrained call, as member lookup does.
  const hooks =
    callsite.argumentTypeClasses &&
    (viaAlias || specializedOwner || allHits.some((def) => def.templateConstraints))
      ? { ...CPP_NARROWING_HOOKS, argumentTypeClasses: callsite.argumentTypeClasses }
      : CPP_NARROWING_HOOKS;
  const narrowed = narrowOverloadCandidatesOrUnknown(
    allHits,
    callsite.arity,
    callsite.argumentTypes,
    hooks,
  );
  if (narrowed === undefined) return 'ambiguous';
  if (narrowed.length === 1) return narrowed[0];
  if (narrowed.length === 0) return undefined;
  return preferCppConstraint(narrowed, callsite) ?? 'ambiguous';
}
