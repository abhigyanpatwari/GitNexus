import {
  makeScopeId,
  type BindingRef,
  type ReferenceSite,
  type Scope,
  type ScopeId,
  type SymbolDefinition,
  type TypeParameter,
  type TypeRef,
} from 'gitnexus-shared';
import type {
  ReceiverMemberResolution,
  ScopeResolver,
} from '../../scope-resolution/contract/scope-resolver.js';
import type { ConversionRankFn } from '../../scope-resolution/passes/overload-narrowing.js';
import {
  findAllCallableBindingsInScope,
  findClassBindingInScope,
  findReceiverTypeBinding,
  isClassLike,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import { kotlinStarImportedClass, onlyNominalBases } from './classes.js';
import {
  hiddenKotlinMember,
  isInnerKotlinExtension,
  kotlinImplicitReceivers,
} from './implicit-receivers.js';
import { kotlinWrittenType } from './interpret.js';
import {
  BASIC_TYPES,
  EXTENSION_RECEIVERS,
  builtInParents,
  collectionParents,
  qualifiedBuiltIns,
} from './standard-types.js';
import { kotlinCallRank, narrowKotlinOverloads } from './conversion-rank.js';
import {
  kotlinClassifierCall,
  kotlinFactoryOrConstructor,
  kotlinReceiverCall,
} from './argument-calls.js';
import { kotlinArityCompatibility } from './arity.js';
import { KOTLIN_UINT_LITERAL } from './argument-types.js';
import { excludesCall, kotlinNestedResult } from './classifier-factories.js';
import { isKotlinSafeCall, kotlinLiteralReceiver } from './capture-side-channel.js';
import { isKotlinStaticOnly } from './owners.js';
import {
  extensionReceiver,
  isKotlinMemberExtension,
  kotlinMemberExtensions,
  memberExtensionVisibility,
} from './receiver-binding.js';
import { isJvmSourceVisible } from '../jvm/source-visibility.js';
import { getKotlinPackageFact } from './package-facts.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { extractTemplateArguments } from '../../utils/template-arguments.js';
import { kotlinNominalType } from './nullable-heritage.js';
import { kotlinQualifiedTypeLookupSpelling } from './qualified-callee.js';

// No extension competes for an ordinary implicit call. When a single
// function is left, an argument without a known conversion cannot rule it out.
function soleCandidate(
  result: ReceiverMemberResolution | undefined,
  scopes: ScopeResolutionIndexes,
): ReceiverMemberResolution | undefined {
  if (result?.kind !== 'unknown' || result.candidateIds.length !== 1) return result;
  const definition = scopes.defs.get(result.candidateIds[0]);
  return definition ? { kind: 'resolved', definition } : result;
}

function select(
  methods: readonly SymbolDefinition[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  rank?: ConversionRankFn,
): ReceiverMemberResolution {
  const { candidates, unresolved, args } = narrowKotlinOverloads(methods, site, scopes, rank);
  // A sole member still has to reject a known incompatible argument. An
  // untyped slot cannot choose among overloads, but it also cannot hide
  // the only declaration, matching shared dispatch's sole-receiver skip.
  const opaqueArguments = Boolean(args?.length) && args.every((type) => type === '');
  if (candidates.length === 1 && (!unresolved || (methods.length === 1 && opaqueArguments))) {
    const chosen = methods.find((def) => def.nodeId === candidates[0]?.nodeId) ?? candidates[0];
    return { kind: 'resolved', definition: chosen };
  }
  const kind = candidates.length ? 'ambiguous' : 'inapplicable';
  return {
    kind: unresolved ? 'unknown' : kind,
    candidateIds: (candidates.length ? candidates : methods).map((def) => def.nodeId),
  };
}

// Only an unqualified name can be shadowed by a local class or an import.
// Preserve unknown qualifications so a foreign String cannot match kotlin.String.
export function kotlinTypeOwner(receiver: TypeRef, scopes: ScopeResolutionIndexes) {
  const name = kotlinQualifiedTypeLookupSpelling(receiver) ?? receiver.rawName;
  const definition = classifier(name, receiver.declaredAtScope, scopes);
  return { definition, key: definition?.nodeId ?? standardName(name) ?? name };
}

type ExtensionImports = Map<ScopeId, Map<string, BindingRef[]>>;
const wildcardExtensions = new WeakMap<
  ScopeResolutionIndexes['bindingAugmentations'],
  ExtensionImports
>();

export function startKotlinWildcardExtensions(scopes: ScopeResolutionIndexes): ExtensionImports {
  const files: ExtensionImports = new Map();
  wildcardExtensions.set(scopes.bindingAugmentations, files);
  return files;
}

function importedExtensions(site: ReferenceSite, name: string, scopes: ScopeResolutionIndexes) {
  const file = scopes.scopeTree.getScope(site.inScope)?.filePath;
  const id = file && scopes.moduleScopes.get(file);
  if (!id) return;
  return wildcardExtensions.get(scopes.bindingAugmentations)?.get(id)?.get(name);
}

/** Every extension the call could mean, whatever its receiver. */
export function visibleKotlinExtensions(
  site: ReferenceSite,
  name: string,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition[] {
  return [
    ...visibleExtensions(site, name, scopes),
    ...(importedExtensions(site, name, scopes) ?? []).map(({ def }) => def),
  ]
    .filter((def) => extensionReceiver(def, scopes))
    .concat(memberExtensions(site, name, scopes));
}

function visibleExtensions(site: ReferenceSite, name: string, scopes: ScopeResolutionIndexes) {
  return findAllCallableBindingsInScope(site.inScope, name, scopes, {
    position: site.atRange,
    purpose: 'value',
    callee: true,
    // The member tier already ran. A class member that does not accept
    // these arguments cannot hide an applicable package extension.
    skipEnclosingClasses: true,
  }).filter((def) => def.type === 'Function');
}

function inheritedExtensions(
  owner: SymbolDefinition,
  name: string,
  scopes: ScopeResolutionIndexes,
) {
  const inherited: SymbolDefinition[] = [];
  for (const id of scopes.methodDispatch.mroFor(owner.nodeId)) {
    const parent = scopes.defs.get(id);
    if (!parent?.declarationRange || !kotlinMemberExtensions.has(parent.filePath)) continue;
    const key = makeScopeId({
      filePath: parent.filePath,
      range: parent.declarationRange,
      kind: 'Class',
    });
    for (const { def } of scopes.scopeTree.getScope(key)?.bindings.get(name) ?? []) {
      const visibility = memberExtensionVisibility(def);
      if (!visibility || visibility === 'private') continue;
      const access = visibility === 'protected' ? 'public' : visibility;
      if (isJvmSourceVisible(owner.filePath, def.filePath, access)) inherited.push(def);
    }
  }
  return inherited;
}

// A member extension needs two receivers. The dispatch receiver must
// be in scope even when the extension receiver is written explicitly.
function memberExtensions(site: ReferenceSite, name: string, scopes: ScopeResolutionIndexes) {
  if (!kotlinMemberExtensions.size) return [];
  const tree = scopes.scopeTree;
  for (let scope = tree.getScope(site.inScope); scope; scope = tree.getParent(scope.id)) {
    if (scope.kind !== 'Class') continue;
    const local =
      scope.bindings
        .get(name)
        ?.map(({ def }) => def)
        .filter(isKotlinMemberExtension) ?? [];
    const owner = scope.ownedDefs.find((def) => isClassLike(def.type));
    return owner ? local.concat(inheritedExtensions(owner, name, scopes)) : local;
  }
  return [];
}

type ReceiverType = Pick<TypeRef, 'rawName' | 'declaredSpelling' | 'declaredAtScope'>;
type ExtensionTarget = SymbolDefinition | ReceiverType;

// Each argument has a lookup scope. In Map<Token, T>, Token belongs to
// the iterable declaration even when the use supplies a different Token.
const iterableArgumentScopes = new WeakMap<
  ReceiverType,
  {
    formal: string;
    substituted: ReadonlySet<string>;
    suppliedAt: ScopeId;
  }
>();

export function bindKotlinIterableArguments(
  element: TypeRef,
  formal: string,
  substituted: ReadonlySet<string>,
  suppliedAt: ScopeId,
) {
  if (collectionParents.has(element.rawName))
    iterableArgumentScopes.set(element, { formal, substituted, suppliedAt });
}

function collectionArgumentScope(element: ReceiverType) {
  const origin = iterableArgumentScopes.get(element);
  if (!origin) return;
  const pattern = extractTemplateArguments(origin.formal);
  if (!pattern) return;
  // Append only the children that the matcher visits. A star may consume
  // a whole subtree. Arguments replacing a parameter keep its use scope.
  return (i: number, children?: string[]) => {
    const name = pattern[i];
    const use = !name || origin.substituted.has(name.replace(/\?$/, ''));
    if (children) {
      const fixed = use ? undefined : extractTemplateArguments(name);
      pattern.push(...(fixed ?? children.map(() => '')));
    }
    return use ? origin.suppliedAt : element.declaredAtScope;
  };
}

function collectionArguments(type: ReceiverType) {
  if (!type.declaredSpelling) return;
  const written = kotlinNominalType(type.declaredSpelling);
  if (!written) return;
  const name = written.split('<', 1)[0];
  if (standardName(name) !== type.rawName) return;
  return extractTemplateArguments(written);
}

function classifier(name: string, scope: ScopeId, scopes: ScopeResolutionIndexes) {
  if (qualifiedBuiltIns.has(name)) return;
  const qualified = name.includes('.');
  const owner = findClassBindingInScope(scope, name, scopes, undefined, {
    purpose: 'type',
    uniqueQualifiedNameFallback: qualified,
  });
  if (owner || qualified) return owner;
  return kotlinStarImportedClass(name, scope, scopes);
}

function standardName(name: string) {
  return EXTENSION_RECEIVERS.has(name) ? name : qualifiedBuiltIns.get(name);
}

// Compare each argument in its own declaration scope. Two imports can
// both spell User while denoting different classes.
function argumentIdentity(name: string, scope: ScopeId, scopes: ScopeResolutionIndexes) {
  const base = name.replace(/\?$/, '');
  if (isClassLike(scopes.defs.get(base)?.type)) return name;
  const owner = classifier(base, scope, scopes);
  const identity =
    owner?.nodeId ?? standardName(base) ?? scopes.scopeTree.getScope(scope)?.filePath + '#' + base;
  return name.endsWith('?') ? identity + '?' : identity;
}

// MutableIterable can remove an item but never takes a T. MutableCollection
// can add a T, so its element is invariant, as are the keys of Map<K, out V>.
const covariantCollections = new Set([
  'Iterable',
  'MutableIterable',
  'Collection',
  'List',
  'Set',
  'Sequence',
  'Map.Entry',
]);

function covariantSlot(owner: string, index: number) {
  return owner === 'Map' ? index === 1 : covariantCollections.has(owner);
}

type ArgumentVariance = 'in' | 'out' | 'invariant';

// Comparable<in T> reverses the subtype check. For example, a value that
// compares List<Any> can also compare List<String>.
function argumentVariance(
  owner: string,
  index: number,
  outer: ArgumentVariance = 'out',
): ArgumentVariance {
  if (outer === 'invariant') return outer;
  if (owner === 'Comparable') return outer === 'out' ? 'in' : 'out';
  return covariantSlot(owner, index) ? outer : 'invariant';
}

function satisfiesElementBound(
  bound: string,
  identity: string,
  scope: ScopeId,
  scopes: ScopeResolutionIndexes,
) {
  if (identity.endsWith('?') && !bound.endsWith('?')) return false;
  const actual = identity.replace(/\?$/, '');
  const expected = argumentIdentity(bound.replace(/\?$/, ''), scope, scopes);
  if (expected === 'Any' || expected === actual) return true;
  if (builtInParents.get(actual)?.includes(expected)) return true;
  return scopes.methodDispatch.mroFor(actual).includes(expected);
}

// Match a parameter only when the extension declares it. A class named T
// still has to match by identity. Repeated parameters share one substitution.
function collectionMatcher(
  parameters: readonly TypeParameter[],
  declaration: ScopeId,
  scopes: ScopeResolutionIndexes,
) {
  const substitutions = new Map<string, string>();
  return (name: string, supplied: string, variance: ArgumentVariance, caller: ScopeId): boolean => {
    if (name === '*') return true;
    const value = supplied === '*' ? 'Any?' : argumentIdentity(supplied, caller, scopes);
    const key = name.replace(/\?$/, '');
    const parameter = parameters.find((p) => p.name === key);
    if (!parameter) {
      if (variance === 'out') return satisfiesElementBound(name, value, declaration, scopes);
      if (supplied === '*') return false;
      const expected = argumentIdentity(name, declaration, scopes);
      return variance === 'in'
        ? satisfiesElementBound(supplied, expected, caller, scopes)
        : expected === value;
    }
    // The upper bound of a star projection on these containers is Any?.
    // A parameter in T? can absorb nullability. A bare T must keep it.
    const type = name.endsWith('?') ? value.replace(/\?$/, '') : value;
    if (
      parameter.bound
        ?.split(' & ')
        .some((bound) => !satisfiesElementBound(bound, type, declaration, scopes))
    )
      return false;
    if (!substitutions.has(key)) substitutions.set(key, type);
    return substitutions.get(key) === type;
  };
}

// Preserve the outer question mark when comparing two nested applications.
function appliedClassifier(type: string): string {
  return type.split('<', 1)[0] + (type.endsWith('?') ? '?' : '');
}

function matchesCollection(
  actual: ReceiverType,
  receiver: TypeRef,
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
) {
  const wanted = collectionArguments(receiver);
  if (!wanted) return false;
  const supplied = collectionArguments(actual);
  if (wanted.length !== supplied?.length) return false;
  const matches = collectionMatcher(def.typeParameters ?? [], receiver.declaredAtScope, scopes);
  const origins = collectionArgumentScope(actual);
  // A parameter can also occur inside another application, e.g. List<List<T>>.
  // Check the enclosing classifier before descending into its arguments.
  const variances = wanted.map((_, index) => argumentVariance(receiver.rawName, index));
  for (let i = 0; i < wanted.length; i++) {
    const name = wanted[i];
    const value = supplied[i];
    const nested = extractTemplateArguments(name);
    const caller = origins?.(i, nested) ?? actual.declaredAtScope;
    if (!nested) {
      if (!matches(name, value, variances[i], caller)) return false;
      continue;
    }
    const values = extractTemplateArguments(value);
    if (values?.length !== nested.length) return false;
    if (!matches(appliedClassifier(name), appliedClassifier(value), variances[i], caller))
      return false;
    const identity = argumentIdentity(name.split('<', 1)[0], receiver.declaredAtScope, scopes);
    variances.push(...nested.map((_, j) => argumentVariance(identity, j, variances[i])));
    wanted.push(...nested);
    supplied.push(...values);
  }
  return true;
}

/** Does the receiver or parameter type take every class, as `Any` or a bare `T` does? */
function isGeneralKotlinType(formal: TypeRef, def: SymbolDefinition): boolean {
  const parameter = def.typeParameters?.find(({ name }) => name === formal.rawName);
  return parameter ? !parameter.bound : formal.rawName === 'Any';
}

/**
 * Does `def` take a value of type `actual` where it writes `formal`? `undefined` when a
 * class outside the repository leaves that open.
 */
export function kotlinTypeAccepts(
  formal: TypeRef,
  def: SymbolDefinition,
  actual: TypeRef | SymbolDefinition | undefined,
  scopes: ScopeResolutionIndexes,
): boolean | undefined {
  const parameter = def.typeParameters?.find(({ name }) => name === formal.rawName);
  const nullable = formal.declaredSpelling?.endsWith('?') === true;
  const value = actual && 'rawName' in actual ? actual : undefined;
  const mayBeNull = value?.declaredSpelling?.endsWith('?') === true;
  if (parameter) {
    const bounds = parameter.bound?.split(' & ') ?? [];
    const plain = value && nullable ? { ...value, declaredSpelling: undefined } : actual;
    const verdicts = bounds.map((bound) => {
      const type = kotlinWrittenType(bound, formal.declaredAtScope, formal.bindingRange);
      return type.rawName === parameter.name || kotlinTypeAccepts(type, def, plain, scopes);
    });
    if (verdicts.includes(false)) return false;
    return verdicts.includes(undefined) ? undefined : true;
  }
  if (mayBeNull && !nullable) return false;
  const wanted = kotlinTypeOwner(formal, scopes);
  if (wanted.key === 'Any') return true;
  if (!actual) return undefined;
  const given = value
    ? kotlinTypeOwner(value, scopes)
    : { definition: actual as SymbolDefinition, key: (actual as SymbolDefinition).nodeId };
  const collection = value && !given.definition && collectionParents.has(value.rawName);
  if (given.key === wanted.key)
    return collection ? matchesCollection(value, formal, def, scopes) : true;
  if (given.definition) {
    if (scopes.methodDispatch.mroFor(given.definition.nodeId).includes(wanted.key)) return true;
    // Its own supertypes may be outside the repository too.
    return wanted.definition || onlyNominalBases(given.definition, scopes) ? false : undefined;
  }
  if (!EXTENSION_RECEIVERS.has(given.key)) return undefined;
  if (!builtInParents.get(given.key)?.includes(wanted.key)) return false;
  return collection ? matchesCollection(value, formal, def, scopes) : true;
}

function acceptsNullReceiver(def: SymbolDefinition, scopes: ScopeResolutionIndexes): boolean {
  return extensionReceiver(def, scopes)?.declaredSpelling?.endsWith('?') === true;
}

// Among extensions on the same type, a non-null receiver is more specific
// when it is applicable. A safe call also enters with a non-null receiver.
function selectReceiverOverloads(
  overloads: readonly SymbolDefinition[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): ReceiverMemberResolution {
  if (overloads.length < 2) return selectApplicableExtension(overloads, site, scopes);
  const strict = overloads.filter((def) => !acceptsNullReceiver(def, scopes));
  if (!strict.length || strict.length === overloads.length)
    return selectApplicableExtension(overloads, site, scopes);
  const best = selectApplicableExtension(strict, site, scopes);
  return best.kind === 'inapplicable'
    ? selectApplicableExtension(
        overloads.filter((def) => acceptsNullReceiver(def, scopes)),
        site,
        scopes,
      )
    : best;
}

// When two receiver overloads are otherwise equally applicable Kotlin
// prefers the non-parameterized function.
function selectApplicableExtension(
  overloads: readonly SymbolDefinition[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): ReceiverMemberResolution {
  const best =
    site.callForm === 'index'
      ? selectIndexOverloads(overloads, site, scopes)
      : select(overloads, site, scopes);
  if (best.kind !== 'ambiguous') return best;
  const tied = new Set(best.candidateIds);
  const concrete = overloads.filter((def) => tied.has(def.nodeId) && !def.typeParameters?.length);
  if (concrete.length === 1) return { kind: 'resolved', definition: concrete[0] };
  const specific =
    overridingExtension(concrete, scopes) ?? mostSpecificCollection(concrete, scopes);
  return specific ? { kind: 'resolved', definition: specific } : best;
}

// Among tied extensions of the same receiver type keep a derived
// implementation only when the parameter lists agree. Different overloads
// remain available, including overloads inherited from the same parent.
function overridingExtension(candidates: SymbolDefinition[], scopes: ScopeResolutionIndexes) {
  const [first, ...others] = candidates;
  if (!first?.ownerId || !others.length) return;
  const ancestors = scopes.methodDispatch.mroFor(first.ownerId);
  const receiver = extensionReceiver(first, scopes);
  const parameters = first.declaredParameterTypes ?? first.parameterTypes ?? [];
  if (parameters.length !== first.parameterCount) return;
  for (const other of others) {
    if (!other.ownerId || !ancestors.includes(other.ownerId)) return;
    const base = extensionReceiver(other, scopes);
    if (
      receiver?.declaredSpelling !== base?.declaredSpelling ||
      receiver?.rawName !== base?.rawName
    )
      return;
    const types = other.declaredParameterTypes ?? other.parameterTypes ?? [];
    if (other.parameterCount !== first.parameterCount || parameters.some((p, i) => p !== types[i]))
      return;
  }
  return first;
}

// A unique receiver narrower than all other tied collections is the
// winner. Compare declarations in their own scopes, independent of order.
function mostSpecificCollection(candidates: SymbolDefinition[], scopes: ScopeResolutionIndexes) {
  const accepts = (formal: SymbolDefinition, actual: SymbolDefinition) => {
    const wanted = extensionReceiver(formal, scopes);
    const value = extensionReceiver(actual, scopes);
    return (
      wanted &&
      value &&
      collectionParents.has(wanted.rawName) &&
      matchesCollection(value, wanted, formal, scopes)
    );
  };
  let best = candidates[0];
  for (const def of candidates) if (def !== best && accepts(best, def)) best = def;
  for (const def of candidates) {
    if (def !== best && (!accepts(def, best) || accepts(best, def))) return;
  }
  return best;
}

function receiverHierarchy(target: ExtensionTarget, scopes: ScopeResolutionIndexes) {
  if ('rawName' in target) {
    return {
      key: target.rawName,
      ancestors: new Set(builtInParents.get(target.rawName)),
      collection: collectionParents.has(target.rawName) ? target : undefined,
    };
  }
  const ancestors = new Set(scopes.methodDispatch.mroFor(target.nodeId));
  return { key: target.nodeId, ancestors, collection: undefined };
}

function groupExtensions(
  target: ExtensionTarget,
  candidates: readonly SymbolDefinition[],
  scopes: ScopeResolutionIndexes,
) {
  const exact: SymbolDefinition[] = [];
  const general: SymbolDefinition[] = [];
  const inherited = new Map<string, SymbolDefinition[]>();
  const { key, ancestors, collection } = receiverHierarchy(target, scopes);
  for (const def of candidates) {
    const receiver = extensionReceiver(def, scopes);
    if (!receiver) continue;
    const { key: owner } = kotlinTypeOwner(receiver, scopes);
    if (owner === 'Any') {
      general.push(def);
      continue;
    }
    if (owner !== key && !ancestors.has(owner)) continue;
    if (collection && !matchesCollection(collection, receiver, def, scopes)) continue;
    if (owner === key) exact.push(def);
    else {
      const group = inherited.get(owner) ?? [];
      group.push(def);
      inherited.set(owner, group);
    }
  }
  return { exact, inherited, general };
}

// Only an applicable receiver can displace its own ancestors. Two unrelated
// interfaces stay ambiguous regardless of the order of their heritage edges.
function selectInheritedExtension(
  groups: ReadonlyMap<string, SymbolDefinition[]>,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): ReceiverMemberResolution | undefined {
  const choices = new Map<string, ReceiverMemberResolution>();
  const shadowed = new Set<string>();
  let rejected: ReceiverMemberResolution | undefined;
  for (const [id, overloads] of groups) {
    const choice = selectReceiverOverloads(overloads, site, scopes);
    if (choice.kind === 'inapplicable') {
      rejected ??= choice;
      continue;
    }
    choices.set(id, choice);
    for (const parent of builtInParents.get(id) ?? scopes.methodDispatch.mroFor(id)) {
      if (parent !== id) shadowed.add(parent);
    }
  }
  if (!choices.size) return rejected;
  const best = [...choices].filter(([id]) => !shadowed.has(id));
  if (best.length === 1) return best[0][1];
  return {
    kind: 'ambiguous',
    candidateIds: best.flatMap(([, choice]) =>
      choice.kind === 'resolved' ? [choice.definition.nodeId] : choice.candidateIds,
    ),
  };
}

function extensionTiers(site: ReferenceSite, name: string, scopes: ScopeResolutionIndexes) {
  const functions = visibleExtensions(site, name, scopes);
  const members = memberExtensions(site, name, scopes);
  if (!members.length) return [functions];
  if (!functions.length) return [members];
  // A local extension takes precedence over an implicit dispatch receiver.
  // A package extension comes after it.
  const claim = lookupNameClaim(site.inScope, name, scopes, {
    position: site.atRange,
    purpose: 'value',
    callee: true,
    skipEnclosingClasses: true,
  });
  return claim.scope && claim.scope.kind !== 'Module' ? [functions, members] : [members, functions];
}

function selectExtension(
  target: ExtensionTarget,
  name: string,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  nullableOnly: boolean,
  exclude?: (def: SymbolDefinition) => boolean,
) {
  const applicable = (def: SymbolDefinition) =>
    !exclude?.(def) && (!nullableOnly || acceptsNullReceiver(def, scopes));
  let first: ReceiverMemberResolution | undefined;
  for (const tier of extensionTiers(site, name, scopes)) {
    const result = chooseExtension(target, tier.filter(applicable), site, scopes);
    if (result && result.kind !== 'inapplicable') return result;
    first ??= result;
  }
  const stars = importedExtensions(site, name, scopes);
  if (!stars) return first;
  const named: SymbolDefinition[] = [];
  const imported: SymbolDefinition[] = [];
  for (const ref of stars) {
    if (applicable(ref.def)) (ref.origin === 'import' ? named : imported).push(ref.def);
  }
  const direct = chooseExtension(target, named, site, scopes);
  if (direct && direct.kind !== 'inapplicable') return direct;
  return chooseExtension(target, imported, site, scopes) ?? direct ?? first;
}

function chooseExtension(
  target: ExtensionTarget,
  candidates: readonly SymbolDefinition[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
) {
  if (!candidates.length) return;
  const { exact, inherited, general } = groupExtensions(target, candidates, scopes);
  const best = exact.length ? selectReceiverOverloads(exact, site, scopes) : undefined;
  if (best && best.kind !== 'inapplicable') return best;
  const base = inherited.size ? selectInheritedExtension(inherited, site, scopes) : undefined;
  if (base && base.kind !== 'inapplicable') return base;
  return general.length ? selectReceiverOverloads(general, site, scopes) : (base ?? best);
}

// Kotlin built-ins often have no source declaration in the workspace.
// A user class named String must still take the ordinary member path.
function builtInExtension(
  type: string,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  nullableOnly = false,
  binding?: TypeRef,
): ReceiverMemberResolution | undefined {
  if (!EXTENSION_RECEIVERS.has(type)) return;
  const receiver = binding ?? { rawName: type, declaredAtScope: site.inScope };
  return selectExtension(receiver, site.name, site, scopes, nullableOnly);
}

export const resolveKotlinExternalMember: NonNullable<
  ScopeResolver['resolveExternalReceiverMember']
> = (site, scopes) => {
  if (site.kind !== 'call' || !site.explicitReceiver || site.receiverChain) return;
  const file = scopes.scopeTree.getScope(site.inScope)?.filePath;
  if (!file) return;
  const literal = kotlinLiteralReceiver(file, site.atRange);
  const binding = literal
    ? undefined
    : findReceiverTypeBinding(site.inScope, site.explicitReceiver.name, scopes, {
        position: site.atRange,
      });
  const type = literal ?? binding?.rawName;
  if (!type || !EXTENSION_RECEIVERS.has(type)) return;
  if (binding && kotlinTypeOwner(binding, scopes).key !== type) return;
  const nullableOnly =
    binding?.declaredSpelling?.endsWith('?') && !isKotlinSafeCall(file, site.atRange);
  const result = builtInExtension(type, site, scopes, nullableOnly, binding);
  return result?.kind === 'resolved' ? result.definition : undefined;
};

function selectOrdinaryMember(
  methods: readonly SymbolDefinition[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  inherited: boolean,
  excludedExtensions: boolean,
): ReceiverMemberResolution | undefined {
  const result = select(methods, site, scopes);
  // A resolved member already beat the competing overloads. Returning it
  // keeps that choice; deferring would re-rank with the unscoped fallback.
  if (result.kind === 'resolved') return result;
  // Shared dispatch would consider the member extensions again.
  if (excludedExtensions || result.kind === 'inapplicable') return result;
  if (inherited) return;
  // An implicit extension receiver has no lexical class to dispatch
  // through. Named arguments and lambdas also depend on this overload set.
  const explicit = site.explicitReceiver || site.receiverChain;
  return explicit ? undefined : result;
}

// An index is a synthetic call. Its operand belongs to the matching step
// of the receiver chain, not to the method invoked on the resulting value.
function kotlinIndexArgument(site: ReferenceSite, scopes: ScopeResolutionIndexes) {
  const chain = decodeReceiverChain(site.receiverChain);
  const step = chain?.steps.filter((s) => s.kind === 'index')[site.indexOrdinal ?? 0];
  const key = step?.operand;
  if (key?.kind === 'binding') {
    const binding = findReceiverTypeBinding(site.inScope, key.value, scopes, {
      position: site.atRange,
    });
    if (!binding) return;
    const { key: type } = kotlinTypeOwner(binding, scopes);
    return type === 'Int' ? 'kotlin.Int' : type;
  }
  if (key?.kind !== 'literal') return;
  const value = key.value;
  if (/^integer(8|16|32)$/.test(value)) return 'Int';
  if (/^unsigned(8|16|32)$/.test(value)) return KOTLIN_UINT_LITERAL;
  if (value === 'integer64') return 'Long';
  if (value === 'unsigned64') return 'ULong';
  return BASIC_TYPES.has(value) ? value : undefined;
}

// A nearer override replaces its base signature, but a wider overload
// must compete with inherited ones. Keep unknown signatures distinct.
function appendIndexOverloads(
  methods: SymbolDefinition[],
  candidates: readonly SymbolDefinition[],
  scopes: ScopeResolutionIndexes,
) {
  for (const def of candidates) {
    const types = def.declaredParameterTypes ?? def.parameterTypes;
    const overridden =
      types?.length &&
      types.every(Boolean) &&
      methods.some((near) => {
        if (
          !near.ownerId ||
          !def.ownerId ||
          !scopes.methodDispatch.mroFor(near.ownerId).includes(def.ownerId)
        )
          return false;
        const other = near.declaredParameterTypes ?? near.parameterTypes;
        return other?.length === types.length && other.every((type, i) => type === types[i]);
      });
    if (!overridden) methods.push(def);
  }
}

// Each get can import its parameter under a different name. Rank the
// classifier visible to the declaration against the one bound to the key.
function indexParameterView(def: SymbolDefinition, scopes: ScopeResolutionIndexes) {
  const types = def.declaredParameterTypes ?? def.parameterTypes;
  if (!types?.length) return def;
  const local =
    def.declarationRange &&
    makeScopeId({
      filePath: def.filePath,
      range: def.declarationRange,
      kind: 'Function',
    });
  const scope =
    (local && scopes.scopeTree.getScope(local)?.id) ?? scopes.moduleScopes.get(def.filePath);
  if (!scope) return def;
  const declaredParameterTypes = types.map((type) =>
    type ? argumentIdentity(type, scope, scopes) : type,
  );
  return { ...def, declaredParameterTypes };
}

function selectIndexOverloads(
  methods: readonly SymbolDefinition[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
) {
  if (!site.argumentTypes?.length) return select(methods, site, scopes);
  const rank = kotlinCallRank(site, false, scopes);
  const indexConversionRank = Object.assign(
    (arg: string, parameter: string) => {
      const ordinary = rank(arg, parameter);
      if (ordinary !== undefined) return ordinary;
      const actual = arg === 'kotlin.Int' ? 'Int' : arg;
      if (builtInParents.get(actual)?.includes(parameter)) return 4;
      if (parameter === 'Any' && BASIC_TYPES.has(actual)) return 5;
      return undefined;
    },
    rank,
    {
      variadicOverloads(candidates: readonly SymbolDefinition[], args: readonly string[]) {
        const views = rank.variadicOverloads?.(candidates, args) ?? candidates;
        return views.map((def) => indexParameterView(def, scopes));
      },
    },
  );
  return select(methods, site, scopes, indexConversionRank);
}

// Applicable members win over extensions. Resolve the declared receiver
// in its own scope to distinguish unrelated classes with the same spelling.
export const resolveKotlinMember: NonNullable<ScopeResolver['resolveReceiverMember']> = (
  owner,
  name,
  site,
  scopes,
  model,
  exclude,
) => {
  if (site.kind !== 'call') return;
  // The selector in x?.method() checks members on the non-null receiver.
  // Only a plain dot on a nullable value restricts lookup to nullable extensions.
  if (requiresSafeCall(site, scopes))
    return selectExtension(owner, name, site, scopes, true, exclude);
  // An implicit call passes over a supertype's private method.
  const implicit = !site.explicitReceiver && !site.receiverChain;
  const hidden = (method: SymbolDefinition) =>
    implicit && method.ownerId !== owner.nodeId && method.isExported === false;
  // Dispatching directly on Host cannot call Host's Card.render().
  // Exclude those declarations from ordinary and inherited method lookup.
  const extensions: string[] = [];
  const ordinary = (method: SymbolDefinition) => {
    if (!isKotlinMemberExtension(method)) return !exclude?.(method) && !hidden(method);
    extensions.push(method.nodeId);
    return false;
  };
  function level(id: string) {
    const inherited = id !== owner.nodeId;
    const field = model.fields.lookupAllByOwner(id, name).length > 0;
    // An inherited field blocks that whole level. A field on the receiver
    // itself still lets its own methods compete before lookup stops.
    const members = inherited && field ? [] : model.methods.lookupAllByOwner(id, name);
    const candidates = members.filter(ordinary);
    const excluded = !inherited && members.length > 0 && !candidates.length && !extensions.length;
    return { inherited, candidates, stop: field || excluded };
  }

  const owners = [owner.nodeId, ...scopes.methodDispatch.mroFor(owner.nodeId)];
  const fallback = (rejection?: ReceiverMemberResolution, lookupSite = site) => {
    if (extensions.length) rejection ??= { kind: 'inapplicable', candidateIds: extensions };
    return selectExtension(owner, name, lookupSite, scopes, false, exclude) ?? rejection;
  };

  // An index must rank the surviving overloads together across all visible
  // levels. Ordinary calls can select the first applicable level.
  const indexed = () => {
    const methods: SymbolDefinition[] = [];
    for (const id of owners) {
      const { candidates, stop } = level(id);
      appendIndexOverloads(methods, candidates, scopes);
      if (!stop) continue;
      if (!methods.length) return;
      break;
    }
    // Even a single member can be inapplicable, allowing a matching extension.
    const argument = kotlinIndexArgument(site, scopes);
    const indexSite = argument ? { ...site, argumentTypes: [argument] } : site;
    if (!methods.length) return fallback(undefined, indexSite);
    const result = selectIndexOverloads(methods, indexSite, scopes);
    return result.kind === 'inapplicable' ? fallback(result, indexSite) : result;
  };
  if (site.callForm === 'index') return indexed();

  let rejection: ReceiverMemberResolution | undefined;
  for (const id of owners) {
    const { candidates, inherited, stop } = level(id);
    if (candidates.length) {
      const result = selectOrdinaryMember(
        candidates,
        site,
        scopes,
        inherited,
        extensions.length > 0,
      );
      if (result?.kind !== 'inapplicable') return result;
      rejection ??= result;
    }
    if (stop) return;
  }
  return fallback(rejection);
};

function requiresSafeCall(site: ReferenceSite, scopes: ScopeResolutionIndexes): boolean {
  if (!site.explicitReceiver || site.receiverChain) return false;
  const file = scopes.scopeTree.getScope(site.inScope)?.filePath;
  if (file && isKotlinSafeCall(file, site.atRange)) return false;
  const binding = findReceiverTypeBinding(site.inScope, site.explicitReceiver.name, scopes, {
    position: site.atRange,
  });
  return binding?.declaredSpelling?.endsWith('?') === true;
}

// B.Inner().method() can name a class directly owned by B. Never look up
// Inner by its simple name elsewhere or through a value shadowing B.
export const resolveKotlinNestedReceiver: NonNullable<
  ScopeResolver['resolveReceiverChainOwner']
> = (site, scopes) => {
  const chain = decodeReceiverChain(site.receiverChain);
  if (!chain || chain.truncated || chain.steps.length !== 1) return;
  const step = chain.steps[0];
  if (step.kind !== 'call') return;
  const position = site.atRange;
  if (findReceiverTypeBinding(site.inScope, chain.baseReceiverName, scopes, { position })) return;
  const base = lookupNameClaim(site.inScope, chain.baseReceiverName, scopes, {
    position,
    purpose: 'value',
  });
  if (base.status !== 'resolved' || base.bindings.length !== 1) return;
  const { def: owner } = base.bindings[0];
  if (owner.type !== 'Class' || !owner.declarationRange) return;
  const id = makeScopeId({
    filePath: owner.filePath,
    range: owner.declarationRange,
    kind: 'Class',
  });
  const nested = scopes.scopeTree.getScope(id)?.bindings.get(step.name);
  if (nested?.length !== 1) return;
  const { def } = nested[0];
  if (def.type !== 'Class' || def.ownerId !== owner.nodeId || !def.qualifiedName) return;
  const inner = kotlinReceiverCall(site);
  if (inner?.name !== step.name || inner.explicitReceiver?.name !== chain.baseReceiverName) return;
  const result = kotlinNestedResult(def, inner, scopes);
  if (result?.qualifiedName) return { def: result, declaredSpelling: result.qualifiedName };
};

function classHasVisibleExtension(site: ReferenceSite, scopes: ScopeResolutionIndexes): boolean {
  return (
    Boolean(importedExtensions(site, site.name, scopes)) ||
    memberExtensions(site, site.name, scopes).length > 0 ||
    visibleExtensions(site, site.name, scopes).some((def) => extensionReceiver(def, scopes))
  );
}

// Ordinary implicit members still need scoped class ranking. Shared
// dispatch only has the unscoped numeric ranker.
function implicitClassMember(
  scope: Scope,
  parent: Scope,
  receiver: TypeRef,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel | undefined,
): ReceiverMemberResolution | undefined {
  if (!model) return;
  const lookup: ImplicitLookup = (owner, exclude = isKotlinStaticOnly) =>
    owner &&
    soleCandidate(resolveKotlinMember(owner, site.name, site, scopes, model, exclude), scopes);
  const { definition: owner } = kotlinTypeOwner(receiver, scopes);
  const member = scope.ownedDefs.some(isKotlinMemberExtension)
    ? memberExtensionCall(owner, parent, receiver, lookup)
    : lookup(owner);
  if (member?.kind !== 'inapplicable') return member;
  return enclosingClassMember(parent, lookup, scopes) ?? member;
}

type ImplicitLookup = (
  owner: SymbolDefinition | undefined,
  exclude?: (method: SymbolDefinition) => boolean,
) => ReceiverMemberResolution | undefined;

function memberExtensionCall(
  owner: SymbolDefinition | undefined,
  parent: Scope,
  receiver: TypeRef,
  lookup: ImplicitLookup,
): ReceiverMemberResolution | undefined {
  // A member extension has two implicit receivers. The extension receiver
  // comes first, but a nullable one has no members to call. If it has no
  // applicable member, the class that declares the extension is next.
  const nullable = receiver.declaredSpelling?.endsWith('?') === true;
  const member = nullable ? undefined : lookup(owner);
  if (member && member.kind !== 'inapplicable') return member;
  return lookup(parent.ownedDefs.find((def) => isClassLike(def.type)));
}

// A member that rejects the arguments does not hide a companion's or an
// outer class's method of the same name.
function enclosingClassMember(
  from: Scope,
  lookup: ImplicitLookup,
  scopes: ScopeResolutionIndexes,
): ReceiverMemberResolution | undefined {
  for (let at: Scope | undefined = from; at; at = scopes.scopeTree.getParent(at.id)) {
    if (at.kind !== 'Class') continue;
    const owner = at.ownedDefs.find((def) => isClassLike(def.type));
    for (const companion of [false, true]) {
      const result = lookup(owner, (method) => isKotlinStaticOnly(method) !== companion);
      if (result && result.kind !== 'inapplicable') return result;
    }
  }
}

// Both class methods and top-level extensions have an implicit receiver.
// Their applicable extensions take precedence over ordinary package functions.
export function resolveKotlinExtensionCall(
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model?: SemanticModel,
): ReceiverMemberResolution | undefined {
  const scope = scopes.scopeTree.getScope(site.inScope);
  if (scope?.kind !== 'Function') return;
  const receiver = scope.typeBindings.get('this');
  if (!receiver) return;
  const parent = scopes.scopeTree.getParent(scope.id);
  if (parent?.kind === 'Class' && !classHasVisibleExtension(site, scopes))
    return implicitClassMember(scope, parent, receiver, site, scopes, model);
  if (parent?.kind !== 'Class' && parent?.kind !== 'Module') return;
  const { definition: owner, key } = kotlinTypeOwner(receiver, scopes);
  const nullableOnly = receiver.declaredSpelling?.endsWith('?') === true;
  if (owner && nullableOnly)
    return selectExtension(owner, site.name, site, scopes, true, isKotlinStaticOnly);
  if (owner) {
    // Dependent arguments are typed before member dispatch is available.
    // An unseen member might win over both an extension and a constructor.
    if (!model) return { kind: 'unknown', candidateIds: [] };
    return resolveKotlinMember(owner, site.name, site, scopes, model, isKotlinStaticOnly);
  }
  const result = builtInExtension(key, site, scopes, nullableOnly, receiver);
  if (result?.kind !== 'inapplicable') return result;
}

// Stop at an applicable or uncertain lexical claim. A local function with
// the wrong arity cannot hide a callable in the next enclosing scope.
function kotlinCallClaim(site: ReferenceSite, scopes: ScopeResolutionIndexes) {
  const options = { position: site.atRange, purpose: 'value', callee: true } as const;
  let claim = lookupNameClaim(site.inScope, site.name, scopes, options);
  const visited = new Set<ScopeId>();
  while (
    claim.scope?.parent &&
    claim.scope.kind !== 'Class' &&
    claim.scope.kind !== 'Module' &&
    !visited.has(claim.scope.id) &&
    claim.bindings.length &&
    claim.bindings.every(
      ({ def }) =>
        def.type === 'Function' && kotlinArityCompatibility(def, site) === 'incompatible',
    )
  ) {
    visited.add(claim.scope.id);
    claim = lookupNameClaim(claim.scope.parent, site.name, scopes, options);
  }
  return { claim, skippedLocal: visited.size > 0 };
}

function isFreeWildcard(ref: BindingRef, scopes: ScopeResolutionIndexes): boolean {
  return (
    ref.origin === 'wildcard' && ref.def.type === 'Function' && !extensionReceiver(ref.def, scopes)
  );
}

// The graph indexes a nested class under its package-qualified name. Supply
// that prefix for the selected call only, so a file alias cannot win by name.
function nestedConstructor(
  claim: ReturnType<typeof lookupNameClaim>,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition | undefined {
  if (claim.status !== 'resolved' || claim.scope?.kind !== 'Class' || claim.bindings.length !== 1)
    return;
  const { def } = claim.bindings[0];
  if (def.type !== 'Class' || !def.ownerId || excludesCall(def, site, claim.scope.filePath, scopes))
    return;
  const pkg = getKotlinPackageFact(def.filePath);
  if (pkg?.status === 'known' && pkg.packageName)
    return { ...def, namespacePrefix: pkg.packageName };
}

// After `x as Swimmer` Kotlin sees both the declared type of `x` and `Swimmer`, but a
// binding holds one type. It holds the first, and the others are found through it.
export const otherTypes = new WeakMap<TypeRef, readonly TypeRef[]>();

/** One step from a value, `x.swim()` or `x.age`. */
export interface MemberStep {
  readonly kind: 'field' | 'call';
  readonly name: string;
  /** The call itself. A step inside a longer chain has no arguments to check. */
  readonly site?: ReferenceSite;
}

/** The type of a smart-cast value that has the member. A member comes before an extension. */
export function kotlinTypeWithMember(
  type: TypeRef,
  step: MemberStep,
  from: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): TypeRef {
  const others = otherTypes.get(type);
  if (!others) return type;
  const types = [type, ...others];
  const { name, site } = step;
  const hidden = hiddenKotlinMember(from.inScope, scopes);
  const accepts = (def: SymbolDefinition) =>
    !hidden(def) && (!site || select([def], site, scopes).kind !== 'inapplicable');
  const withMember = types.find((candidate) => {
    const owner = kotlinTypeOwner(candidate, scopes).definition;
    if (!owner) return false;
    return [owner.nodeId, ...scopes.methodDispatch.mroFor(owner.nodeId)].some((id) =>
      step.kind === 'field'
        ? model.fields.lookupAllByOwner(id, name).length > 0
        : model.methods
            .lookupAllByOwner(id, name)
            .some((method) => !isKotlinMemberExtension(method) && accepts(method)),
    );
  });
  if (withMember || step.kind === 'field') return withMember ?? type;
  const extensions = visibleKotlinExtensions(from, name, scopes).filter(accepts);
  const isTaken = (candidate: TypeRef) =>
    extensions.some((def) => {
      const receiver = extensionReceiver(def, scopes);
      // One that takes every class says nothing about the type.
      if (!receiver || isGeneralKotlinType(receiver, def)) return false;
      return kotlinTypeAccepts(receiver, def, candidate, scopes) === true;
    });
  return types.find(isTaken) ?? type;
}

// Inside `with(dog) { bark() }` the lambda's receiver comes before every receiver
// around the lambda, but after those of a function, class or object inside it. Shared
// lookup reads one `this`, so the receivers around the lambda are tried here as well.
function lambdaReceiverCall(
  claim: ReturnType<typeof lookupNameClaim>,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): ReceiverMemberResolution | undefined {
  const receivers = kotlinImplicitReceivers(site.inScope, scopes);
  if (!receivers.some(({ lambda }) => lambda)) return;
  const hidden = hiddenKotlinMember(site.inScope, scopes);
  for (const { scope, types } of receivers) {
    // An anonymous object has no class to look in, only the names it declares.
    const own = scope.kind === 'Class' && claim.scope?.id === scope.id ? claim.bindings : [];
    if (own.some(({ def }) => kotlinArityCompatibility(def, site) !== 'incompatible')) return;
    for (const type of types) {
      const result = implicitReceiverCall(type, site, scopes, model, hidden);
      if (result && result.kind !== 'inapplicable') return result;
    }
  }
}

function implicitReceiverCall(
  receiver: TypeRef | SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
  hidden: (method: SymbolDefinition) => boolean,
): ReceiverMemberResolution | undefined {
  const member = (owner: SymbolDefinition) =>
    soleCandidate(resolveKotlinMember(owner, site.name, site, scopes, model, hidden), scopes);
  if (!('rawName' in receiver)) return member(receiver);
  if (!receiver.rawName) return;
  const step = { kind: 'call', name: site.name, site } as const;
  const type = kotlinTypeWithMember(receiver, step, site, scopes, model);
  const { definition: owner, key } = kotlinTypeOwner(type, scopes);
  const nullableOnly = type.declaredSpelling?.endsWith('?') === true;
  if (!owner) return builtInExtension(key, site, scopes, nullableOnly, type);
  if (nullableOnly) return selectExtension(owner, site.name, site, scopes, true, hidden);
  return member(owner);
}

export const resolveKotlinFreeCall: NonNullable<ScopeResolver['resolveUnqualifiedCall']> = (
  site,
  scopes,
  model,
) => {
  const { claim, skippedLocal } = kotlinCallClaim(site, scopes);
  const nested = nestedConstructor(claim, site, scopes);
  if (nested) return { kind: 'resolved', definition: nested };
  // A local function comes before every receiver, unless it needs a receiver itself.
  if (
    !claim.scope ||
    claim.scope.kind === 'Module' ||
    claim.scope.kind === 'Class' ||
    (claim.bindings.length && claim.bindings.every(({ def }) => isInnerKotlinExtension(def)))
  ) {
    const received = lambdaReceiverCall(claim, site, scopes, model);
    if (received) return received;
  }
  const ownMethod =
    claim.scope?.kind === 'Class' && claim.bindings.every(({ def }) => def.type === 'Method');
  const lexical = !ownMethod && claim.scope && claim.scope.kind !== 'Module';
  if (lexical && !skippedLocal) return;
  const member = lexical ? undefined : resolveKotlinExtensionCall(site, scopes, model);
  if (member?.kind === 'inapplicable') return packageFunctionPastMembers(site, scopes) ?? member;
  if (member || ownMethod) return member;
  return (
    kotlinClassifierCall(claim, site, scopes) ??
    selectKotlinBinding(claim, site, scopes, skippedLocal)
  );
};

// No member accepts these arguments, so they cannot hide a package function.
function packageFunctionPastMembers(site: ReferenceSite, scopes: ScopeResolutionIndexes) {
  const file = scopes.scopeTree.getScope(site.inScope)?.filePath;
  const moduleId = file && scopes.moduleScopes.get(file);
  if (!moduleId) return;
  const claim = lookupNameClaim(moduleId, site.name, scopes, {
    position: site.atRange,
    purpose: 'value',
    callee: true,
  });
  return (
    kotlinClassifierCall(claim, site, scopes) ??
    soleCandidate(selectKotlinBinding(claim, site, scopes, true), scopes)
  );
}

function selectKotlinBinding(
  claim: ReturnType<typeof lookupNameClaim>,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  skippedLocal: boolean,
): ReceiverMemberResolution | undefined {
  const functions: SymbolDefinition[] = [];
  const file = claim.scope?.filePath;
  let constructorPossible = false;
  for (const ref of claim.bindings) {
    if (isFreeWildcard(ref, scopes)) continue;
    const { def } = ref;
    if (def.type === 'Function') functions.push(def);
    else if (isClassLike(def.type))
      constructorPossible ||= !file || !excludesCall(def, site, file, scopes);
    else return;
  }
  if (!constructorPossible)
    return selectFreeFunctions(functions, site, scopes, claim.scope?.id, skippedLocal);
  if (!functions.length) return;
  const definition = kotlinFactoryOrConstructor(claim.bindings, site, scopes);
  if (definition) return { kind: 'resolved', definition };
}

function selectFreeFunctions(
  functions: readonly SymbolDefinition[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  moduleId: ScopeId | undefined,
  skippedLocal: boolean,
): ReceiverMemberResolution | undefined {
  const free = functions.filter((def) => !extensionReceiver(def, scopes));
  const imports = moduleId ? scopes.bindingAugmentations.get(moduleId)?.get(site.name) : undefined;
  const stars = imports?.filter((ref) => isFreeWildcard(ref, scopes));
  if (!free.length && !stars?.length && !functions.length) return;
  if (
    !skippedLocal &&
    !stars?.length &&
    functions.length === 1 &&
    !site.argumentTypes?.length &&
    site.arity === free[0]?.parameterCount
  )
    return;
  const choice: ReceiverMemberResolution = free.length
    ? select(free, site, scopes)
    : { kind: 'inapplicable', candidateIds: functions.map((def) => def.nodeId) };
  if (stars?.length && choice.kind === 'inapplicable')
    return select(
      stars.map(({ def }) => def),
      site,
      scopes,
    );
  if (skippedLocal || stars?.length || functions.length > 1 || choice.kind === 'inapplicable')
    return choice;
}
