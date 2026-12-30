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
import {
  narrowOverloadCandidatesOrUnknown,
  type OverloadNarrowingHookCtx,
} from '../../scope-resolution/passes/overload-narrowing.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import {
  qualifiedDeclarations,
  qualifiedNsMemberIndex,
  splitCppQualifiedCallee,
  type QualifiedNsMemberIndex,
} from './inline-namespaces.js';
import { CPP_NARROWING_HOOKS } from './overload-hooks.js';
import { conflictingTemplateArguments, type CppSameType } from './constraint-filter.js';
import { preferCppConstraint } from './constraint-order.js';
import { callableRedeclarationSignature, collapseCppRedeclarations } from './callable-bindings.js';
import { cppArityCompatibility } from './arity.js';
import { cppIncludeClosure } from './include-closure.js';
import type { cppTypeNameAt } from './member-lookup.js';
import type { cppFactoryTypeArgument } from './ctad.js';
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
  { index: QualifiedNsMemberIndex; calls: Map<string, ReferenceSite> }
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
  if (caller === undefined || declarations.length < 2) return selected;
  const file = scopes.scopeTree.getScope(caller)?.filePath;
  if (file === undefined) return selected;
  const visible = cppIncludeClosure(scopes)(file);
  if (visible.has(selected.filePath)) return selected;
  const signature = callableRedeclarationSignature(selected, scopes);
  if (!signature) return selected;
  const available = declarations.filter(
    (def) => visible.has(def.filePath) && callableRedeclarationSignature(def, scopes) === signature,
  );
  return available.length === 1 ? available[0] : selected;
}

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
    explicit: explicit ? (typeApplicationArguments(written.member) ?? []) : undefined,
  };
}

// An empty call cannot deduce a missing parameter. An explicit template
// argument list excludes ordinary overloads even when the list is empty.
function acceptsExplicitArguments(
  def: SymbolDefinition,
  explicit: readonly string[] | undefined,
  arity: number | undefined,
  lookup?: QualifiedLookup,
) {
  if (!def.typeParameters?.length && !def.templateConstraints) return explicit === undefined;
  const at = def.declarationRange;
  const facts = at && lookup?.typeNameAt(def.filePath, at);
  if (facts?.templateArity === undefined) return true;
  const args = explicit ?? [];
  if (args.length > facts.templateArity) return false;
  const required = facts.requiredTemplateArity ?? facts.templateArity;
  if ((arity ?? def.parameterCount) === 0 && args.length < required) return false;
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
    if (site.kind !== 'call' || site.callForm !== 'free' || !site.explicitReceiver) continue;
    calls.set(producerKey(site.inScope, site.atRange), site);
    const group = byScope.get(site.inScope);
    if (group) group.push(site);
    else byScope.set(site.inScope, [site]);
  }
  for (const [id, sites] of byScope) {
    const scope = scopes.scopeTree.getScope(id);
    if (scope) indexBoundProducers(scope, sites, calls);
  }
  if (calls.size) qualifiedProducers.set(scopes, { index: qualifiedNsMemberIndex(files), calls });
}

export function resolveCppQualifiedCallee(
  callee: string,
  caller: ScopeId,
  scopes: ScopeResolutionIndexes,
  position: TypeRef['lookupPosition'],
  lookup: QualifiedLookup,
) {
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
  return owner ? factoryResult(producer, owner, parts.member, site, lookup, scopes) : producer;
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
) {
  if (!producer.returnType || producer.returnType === 'auto') return producer;
  const declared: TypeRef = {
    rawName: normalizeCppTypeName(producer.returnType, { preserveGlobal: true }),
    declaredAtScope: owner,
    bindingRange: producer.declarationRange,
    lookupPosition: producer.declarationRange,
    lookupPurpose: 'type',
    source: 'return-annotation',
  };
  const returnAnnotation = lookup.factoryTypeArgument(
    producer,
    typeApplicationArguments(member) ?? [],
    declared,
    site,
    (a, b) => lookup.sameFactoryArgument(a, b, site, scopes),
  );
  if (returnAnnotation) return { ...producer, returnAnnotation };
}

export function resolveCppQualifiedNamespaceMember(
  receiverName: string,
  memberName: string,
  source: readonly ParsedFile[] | { producer: QualifiedNsMemberIndex },
  scopes: ScopeResolutionIndexes,
  callsite?: QualifiedCallsite,
  callerScope?: ScopeId,
  lookup?: QualifiedLookup,
): SymbolDefinition | 'ambiguous' | undefined {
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
  const members =
    alias?.declarations ??
    qualifiedDeclarations(
      receiver,
      memberName,
      producer ? source.producer : qualifiedNsMemberIndex(source),
      scopes,
      callerScope,
    );
  const declarations =
    explicit || callsite?.arity === 0
      ? members.filter((def) => acceptsExplicitArguments(def, explicit, callsite?.arity, lookup))
      : members;
  if (declarations.length === 0) return alias ? 'ambiguous' : undefined;
  const caller = callerScope !== undefined ? scopes.scopeTree.getScope(callerScope) : undefined;
  const allHits = collapseCppRedeclarations(
    declarations,
    scopes,
    caller && alias ? { filePath: caller.filePath, position: callsite?.atRange } : caller,
    alias?.visible,
  );
  const viable = deductionCandidates(allHits, callsite, explicit, lookup, scopes);
  if (!viable.length) return 'ambiguous';
  const selected = narrowQualifiedCall(viable, callsite, alias !== undefined);
  if (callsite && !producer) return selected;
  if (!selected || selected === 'ambiguous') return 'ambiguous';
  return visibleReturnDeclaration(declarations, selected, callerScope, scopes);
}

function deductionCandidates(
  candidates: SymbolDefinition[],
  site: QualifiedCallsite | undefined,
  explicit: readonly string[] | undefined,
  lookup: QualifiedLookup | undefined,
  scopes: ScopeResolutionIndexes,
) {
  // Supplying U explicitly allows a conversion where deducing it would fail.
  if (explicit?.length || !site?.argumentTypeClasses) return candidates;
  const { inScope, atRange, argumentDetails } = site;
  const sameType: CppSameType | undefined =
    lookup && inScope && atRange
      ? (a, b) => lookup.sameFactoryArgument(a, b, { inScope, atRange, argumentDetails }, scopes)
      : undefined;
  return candidates.filter((def) => !conflictingTemplateArguments(def, site, sameType));
}

function narrowQualifiedCall(
  allHits: SymbolDefinition[],
  callsite: QualifiedCallsite | undefined,
  viaAlias: boolean,
): SymbolDefinition | 'ambiguous' | undefined {
  if (!callsite) return allHits.length === 1 ? allHits[0] : 'ambiguous';
  if (allHits.length === 1) {
    const [target] = allHits;
    if (cppArityCompatibility(target, callsite) === 'incompatible') return undefined;
    // A single visible overload can still reject the arguments of an
    // alias call. Keep the same conversion and constraint checks below.
    if (!viaAlias && !target.templateConstraints) return target;
  }

  // A tie or an unresolved conversion must suppress the qualified fallback.
  // The string argument type can collapse long long to int. Preserve the
  // original argument shape when choosing between visible alias targets
  // or checking a constrained call, as member lookup does.
  const hooks =
    callsite.argumentTypeClasses && (viaAlias || allHits.some((def) => def.templateConstraints))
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
