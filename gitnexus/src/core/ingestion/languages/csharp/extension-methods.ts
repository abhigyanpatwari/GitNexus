/** Receiver-style extension invocation (C# §12.8.10.3). An applicable
 * instance member takes precedence. Search namespace declarations and imports
 * one tier at a time; when eligibility or overload preference is uncertain,
 * leave the call unresolved. */
import {
  makeScopeId,
  type ReferenceSite,
  type ScopeId,
  type SymbolDefinition,
  type ParameterTypeClass,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import { canonicalName, isCsharpReservedTypeKeyword } from './identifiers.js';
import type {
  ReceiverMemberResolution,
  ScopeResolver,
} from '../../scope-resolution/contract/scope-resolver.js';
import {
  findClassBindingInScope,
  findEnclosingClassDef,
  findReceiverTypeBinding,
  isClassLike,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import { narrowOverloadCandidates } from '../../scope-resolution/passes/overload-narrowing.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { csharpArityCompatibility } from './arity.js';
import { concreteList, implementsCollection } from './constructor-collections.js';
import {
  arrayBaseRank,
  arrayCollectionType,
  arrayConversion,
  arrayTypeName,
  frameworkArgumentType,
  elementFit as referenceConversionFit,
} from './array-conversions.js';
import { csharpArraySuffix } from './heritage-type-shape.js';
import { conversionType } from './conversion-type.js';

import {
  bindingStorage,
  extensionArguments,
  extensionLookupTiers,
  hasEnclosingInstance,
  methodAccessOf,
  hasInvocationEvent,
  invocationFacts,
  invocationTypeNames,
  invocationTypeArguments,
  signatureOf,
  valueTypeOf,
  type ExtensionArgument,
  type ExtensionSignature,
} from './extension-facts.js';
import {
  actualArguments,
  explicitArgumentFit,
  genericArguments,
  integerFits,
  isUnboxableArgument,
  literalRulesOut,
  matchExtensionArguments,
  refLikeIdentity,
  type Fit,
} from './extension-applicability.js';
import { invocationHierarchy, type InvocationHierarchy } from './invocation-hierarchy.js';
import {
  declaringScope,
  fixedParameters,
  hasScalarOverload,
  lookupInvocationMember,
  namedStaticMethod,
  protectedReceiverAllowed,
  shadowedNativeFit,
  visibleFrom,
} from './invocation-members.js';
import {
  canConvertNumeric,
  compareNumericTargets,
  isLiftedValueType,
  isClosedPredefined,
  nullableConversionRank,
} from './conversion-rank.js';
import { ordinaryArgumentRefusal, ordinaryArguments } from './ordinary-arguments.js';
import { constructedScalarOverloads } from './constructed-member.js';
import { csharpVariadicOverloads } from './variadic-overloads.js';
import { frameworkListRank, integerToken } from './conversion-shapes.js';
import { hasBuiltinParameterIdentity, nativeArgumentShape } from './native-integers.js';

/** Cost of a declared conversion. An unknown user conversion or a constant
 * conversion that depends on a missing value cannot decide an overload. */
export function csharpConversionRank(
  argType: string,
  paramType: string,
  literal?: ParameterTypeClass,
  formal?: ParameterTypeClass,
): number | undefined {
  if (argType === 'null') return undefined;
  // Normalize qualified object spellings only after lookup has excluded source shadows.
  if (literal?.typeIdentity === 'object') argType = 'object';
  if (formal?.typeIdentity === 'object') paramType = 'object';
  // Reference annotations do not lift conversions. Keep nullable value types
  // intact so a value such as int? cannot silently bind to int.
  if (argType === 'string?' || argType === 'object?') argType = argType.slice(0, -1);
  const listRank = frameworkListRank(literal, formal, paramType, argType);
  if (listRank !== undefined) return listRank ?? undefined;
  if (argType === paramType) return 0;
  const arrayRank = arrayArgumentRank(argType, paramType);
  if (arrayRank !== undefined) return arrayRank;
  const target = paramType.replace(/\?$/u, '');
  const lift = target !== paramType && isLiftedValueType(target) ? 0.5 : 0;
  if (argType === target) return lift;
  if (!hasBuiltinParameterIdentity(target, formal)) return undefined;
  if (argType.endsWith('?'))
    return nullableConversionRank(
      argType,
      paramType,
      hasBuiltinParameterIdentity(argType.slice(0, -1), literal),
    );
  if (!isClosedPredefined(argType) || !hasBuiltinParameterIdentity(argType, literal))
    return undefined;
  if (target === 'object') return 14;
  if (!isClosedPredefined(target)) return undefined;
  return numericRank(argType, target, literal);
}

function arrayArgumentRank(argType: string, paramType: string): number | undefined {
  if (!isArrayType(argType)) return undefined;
  const fit = arrayConversion(argType, paramType);
  if (fit === 'no') return Infinity;
  if (fit === 'yes') return isArrayType(paramType) ? 1 : 14;
  return undefined;
}

function numericRank(
  argType: string,
  target: string,
  literal?: ParameterTypeClass,
): number | undefined {
  // All proven numeric conversions precede boxing. Competing numeric
  // targets use compareNumericTargets after exact expression matches.
  if (canConvertNumeric(argType, target, false)) return 1;
  if (!canConvertNumeric(argType, target, true) || literal?.cv === 'none') return Infinity;
  const integer = literal?.cv === 'const' && integerToken(literal);
  if (!integer) return undefined;
  const fit = integerFits({ type: argType, integer }, target);
  if (fit === 'unknown') return undefined;
  return fit === 'yes' ? 1 : Infinity;
}

csharpConversionRank.unknownArgumentsAreOpaque = true;
csharpConversionRank.ranksDeclaredParameterTypes = true;
csharpConversionRank.rankOverloadedReceiversOnly = true;
csharpConversionRank.variadicOverloads = csharpVariadicOverloads;
csharpConversionRank.compareConversionTargets = compareNumericTargets;

const THIS_PARAMETER = /^this\s+/u;

interface ExtensionCandidate {
  readonly def: SymbolDefinition;
  readonly signature: ExtensionSignature;
  readonly scope: ScopeId;
  readonly spelling: string;
  readonly receiverTypeKey?: string;
  readonly receiverDefinition?: SymbolDefinition;
  readonly interfaceReceiver: boolean;
  readonly namespace: string;
  readonly ownerKey: string;
}

type ExtensionTable = ReadonlyMap<string, readonly ExtensionCandidate[]>;

const tables = new WeakMap<ScopeResolutionIndexes, ExtensionTable>();

/** Whether a type ends in an array rank (`Order[]`, `Order[,]?`,
 *  `Box<int>[]`). String checks instead of a regex keep this linear. */
function isArrayType(type: string): boolean {
  const trimmed = type.trimEnd();
  const withoutNullable = trimmed.endsWith('?') ? trimmed.slice(0, -1).trimEnd() : trimmed;
  return withoutNullable.endsWith(']');
}

/** Prefix of a type name rooted at the global namespace. */
const GLOBAL_ALIAS = 'global::';

/** The `this` parameter's type as written, without `this`, generic
 *  arguments or nullability (`global::Shop.Models.Order` for
 *  `this global :: Shop.Models.Order?`). A `global::` root is kept, because
 *  it changes where the name is looked up. `undefined` when it is not a
 *  `this` parameter, or when it is an array type: `this Order[]` extends
 *  `Order[]`, not `Order`, and an array receiver never resolves to a
 *  workspace class. */
function extensionReceiverTypeSpelling(parameterType: string): string | undefined {
  if (!THIS_PARAMETER.test(parameterType)) return undefined;
  let type = parameterType.replace(THIS_PARAMETER, '').trim();
  if (isArrayType(type)) return undefined;
  type = type.replace(/^global\s*::\s*/u, GLOBAL_ALIAS);
  const generic = type.indexOf('<');
  if (generic >= 0) type = type.slice(0, generic);
  type = type.replace(/[?\s]/gu, '');
  return type.length > 0 ? type : undefined;
}

/** Last name in a type spelling (`Order` for `global::Shop.Models.Order`). */
function lastTypeSegment(spelling: string): string | undefined {
  const unrooted = spelling.startsWith(GLOBAL_ALIAS)
    ? spelling.slice(GLOBAL_ALIAS.length)
    : spelling;
  const simple = unrooted.split('.').at(-1);
  return simple !== undefined && simple.length > 0 ? simple : undefined;
}

/** Simple type name of a parameter spelling: drops `this`, qualification,
 *  generic arguments and nullability. `undefined` for array types. */
export function extensionReceiverTypeName(parameterType: string): string | undefined {
  const spelling = extensionReceiverTypeSpelling(parameterType);
  return spelling === undefined ? undefined : lastTypeSegment(spelling);
}

function simpleName(def: SymbolDefinition): string | undefined {
  return def.qualifiedName?.split('.').at(-1);
}

/** Full name of a type: its namespace plus its (possibly nested) name, so
 *  every part of a partial class maps to the same key. */
function typeKey(def: SymbolDefinition): string | undefined {
  const name = def.qualifiedName;
  if (name === undefined || name.length === 0) return undefined;
  const namespace = def.namespacePrefix ?? '';
  return namespace.length > 0 ? `${namespace}.${name}` : name;
}

/** Full names of every class-like type declared in the workspace. */
function workspaceTypeKeys(scopes: ScopeResolutionIndexes): ReadonlyMap<string, SymbolDefinition> {
  const keys = new Map<string, SymbolDefinition>();
  for (const def of scopes.defs.byId.values()) {
    const key = isClassLike(def.type) ? typeKey(def) : undefined;
    if (key !== undefined) keys.set(key, def);
  }
  return keys;
}

function namespaceOfClass(owner: SymbolDefinition): string {
  if (owner.namespacePrefix !== undefined) return owner.namespacePrefix;
  // Without the sidecar, a qualified name `A.B.Ext` names its namespace `A.B`.
  const q = owner.qualifiedName ?? '';
  const dot = q.lastIndexOf('.');
  return dot > 0 ? q.slice(0, dot) : '';
}

/** Full name of the class a qualified `this` spelling names. As in C#
 *  namespace lookup, `Models.Order` declared inside `namespace Shop.Extensions`
 *  is tried as `Shop.Extensions.Models.Order`, then `Shop.Models.Order`, then
 *  `Models.Order`. Using aliases are not followed. */
function resolveQualifiedTypeKey(
  spelling: string,
  declaringNamespace: string,
  typeKeys: ReadonlyMap<string, SymbolDefinition>,
): string | undefined {
  const segments = declaringNamespace.length > 0 ? declaringNamespace.split('.') : [];
  for (let depth = segments.length; depth >= 0; depth--) {
    const prefix = segments.slice(0, depth).join('.');
    const key = prefix.length > 0 ? `${prefix}.${spelling}` : spelling;
    if (typeKeys.has(key)) return key;
  }
  return undefined;
}

/** Full name of the class a `this` type spelling names, resolved where the
 *  extension method is declared. A simple name binds through that scope's
 *  usings and enclosing namespaces; a qualified name is matched by namespace,
 *  never by its last segment alone; a `global::` name is looked up from the
 *  root namespace only. `undefined` when the type is not declared in the
 *  workspace. */
function resolveReceiverTypeKey(
  spelling: string,
  declaringScope: ScopeId,
  declaringNamespace: string,
  scopes: ScopeResolutionIndexes,
  typeKeys: ReadonlyMap<string, SymbolDefinition>,
): string | undefined {
  if (spelling.startsWith(GLOBAL_ALIAS)) {
    const rooted = spelling.slice(GLOBAL_ALIAS.length);
    return typeKeys.has(rooted) ? rooted : undefined;
  }
  if (spelling.includes('.')) {
    return resolveQualifiedTypeKey(spelling, declaringNamespace, typeKeys);
  }
  const def = findClassBindingInScope(declaringScope, spelling, scopes);
  return def === undefined ? undefined : typeKey(def);
}

/** Scope that owns each definition, for resolving names where it was declared. */
function owningScopes(scopes: ScopeResolutionIndexes): ReadonlyMap<string, ScopeId> {
  const byDef = new Map<string, ScopeId>();
  for (const scope of scopes.scopeTree.byId.values()) {
    for (const def of scope.ownedDefs) {
      if (def.type === 'Method' && !byDef.has(def.nodeId)) byDef.set(def.nodeId, scope.id);
    }
  }
  return byDef;
}

/** Preserve array receivers by their complete spelling. They cannot be
 * represented by an owner key for the element type. */
function toCandidate(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
  declaringScopes: ReadonlyMap<string, ScopeId>,
  typeKeys: ReadonlyMap<string, SymbolDefinition>,
): { readonly name: string; readonly candidate: ExtensionCandidate } | undefined {
  if (def.type !== 'Method') return undefined;
  const signature = signatureOf(def, scopes);
  const first = def.declaredParameterTypes?.[0] ?? def.parameterTypes?.[0];
  const base = first && extensionReceiverTypeSpelling(first);
  const name = simpleName(def);
  const owner = def.ownerId && scopes.defs.get(def.ownerId);
  const scope = declaringScopes.get(def.nodeId);
  const receiver = signature?.parameters[0];
  if (!signature || !receiver || !name || !owner || !scope) return undefined;
  if (!base && !isArrayType(receiver.type)) return undefined;
  const namespace = namespaceOfClass(owner);
  const ownerKey = typeKey(owner);
  if (!ownerKey) return undefined;
  const receiverTypeKey =
    base &&
    (base === 'object' ? base : resolveReceiverTypeKey(base, scope, namespace, scopes, typeKeys));
  return {
    name,
    candidate: {
      def,
      signature,
      scope,
      spelling: receiver.type,
      receiverTypeKey,
      receiverDefinition: receiverTypeKey ? typeKeys.get(receiverTypeKey) : undefined,
      interfaceReceiver: !!receiverTypeKey && typeKeys.get(receiverTypeKey)?.type === 'Interface',
      namespace,
      ownerKey,
    },
  };
}

function buildTable(scopes: ScopeResolutionIndexes): ExtensionTable {
  const table = new Map<string, ExtensionCandidate[]>();
  const declaringScopes = owningScopes(scopes);
  const typeKeys = workspaceTypeKeys(scopes);
  for (const def of scopes.defs.byId.values()) {
    const entry = toCandidate(def, scopes, declaringScopes, typeKeys);
    if (entry === undefined) continue;
    const bucket = table.get(entry.name);
    if (bucket === undefined) table.set(entry.name, [entry.candidate]);
    else bucket.push(entry.candidate);
  }
  return table;
}

function extensionTable(scopes: ScopeResolutionIndexes): ExtensionTable {
  let table = tables.get(scopes);
  if (table === undefined) {
    table = buildTable(scopes);
    tables.set(scopes, table);
  }
  return table;
}

/** A namespace can be repeated as a sequence of enclosing types. Resolve
 * the written path before a lookup by its final identifier can lose it. */
function qualifiedReceiverOwner(
  actual: string,
  path: string | undefined,
  scope: ScopeId,
  names: ReturnType<typeof invocationTypeNames>,
): SymbolDefinition | null | undefined {
  if (!path || !names || !actual.includes('.') || /[[<(?*]/u.test(actual)) return;
  const parts = names.lookupAt(path, scope, actual);
  if (parts === null) return null;
  return parts?.length === 1 ? parts[0] : undefined;
}

// A visible class named dynamic is static. A class in a sibling namespace
// cannot override a late-bound receiver or its proven straight-line store.
function dynamicReceiverOwner(
  rawName: string,
  path: string | undefined,
  scope: ScopeId,
  names: ReturnType<typeof invocationTypeNames>,
): SymbolDefinition | null | undefined {
  const parts = names?.lookupAt(path, scope, 'dynamic');
  if (parts !== undefined) return parts?.length === 1 ? parts[0] : null;
  return rawName === 'dynamic' ? null : undefined;
}

/** A framework primitive has no source owner. Numeric widening is an argument
 * conversion, but cannot make a differently typed extension receiver applicable. */
export const selectCsharpExtensionReceiver: NonNullable<
  ScopeResolver['selectReceiverTypeOwner']
> = (ref, site, scopes) => {
  if (site.kind !== 'call') return undefined;
  const actual = ref.declaredSpelling ?? ref.rawName;
  const names = invocationTypeNames(scopes);
  const scope = ref.declaredAtScope;
  const path = scopes.scopeTree.getScope(scope)?.filePath;
  // An open receiver has no concrete owner. A workspace type of the same
  // name cannot supply the call, even when it is the only name match.
  if (path && names?.typeParameterAt(path, scope, actual)) return null;
  const alias = path ? names?.receiverAlias(path, scope, actual) : undefined;
  if (alias !== undefined) return alias;
  const qualified = qualifiedReceiverOwner(actual, path, scope, names);
  if (qualified !== undefined) return qualified;
  const constructed = path ? names?.constructedPartsAt(path, scope, actual) : undefined;
  if (constructed?.length === 0) return null;
  if (actual === 'dynamic') return dynamicReceiverOwner(ref.rawName, path, scope, names);
  if (!isCsharpReservedTypeKeyword(actual)) return undefined;
  const candidates = extensionTable(scopes).get(site.name);
  const mismatched = candidates?.every(
    ({ spelling }) =>
      isCsharpReservedTypeKeyword(spelling) && spelling !== 'object' && spelling !== actual,
  );
  return mismatched ? null : undefined;
};

function visibleNamespaces(scopeId: ScopeId, scopes: ScopeResolutionIndexes) {
  const tiers = extensionLookupTiers(scopes);
  const visited = new Set<ScopeId>();
  let current: ScopeId | null = scopeId;
  while (current !== null && !visited.has(current)) {
    visited.add(current);
    const found = tiers?.get(current);
    if (found) return found;
    current = scopes.scopeTree.getScope(current)?.parent ?? null;
  }
  return [];
}

/** C# has single class inheritance. The first occurrence is the shortest
 * distance; retaining the full ancestor suffix at each hop would be quadratic. */
function supertypeKeys(
  hierarchy: InvocationHierarchy,
  scopes: ScopeResolutionIndexes,
): Map<string, number> {
  const ranks = new Map<string, number>();
  for (const [id, depth] of hierarchy.owners) {
    const def = scopes.defs.get(id);
    const key = def && typeKey(def);
    if (key && !ranks.has(key)) ranks.set(key, depth);
  }
  ranks.set('object', ranks.size);
  return ranks;
}

function parameterTypeAt(parameters: readonly string[], index: number): string | undefined {
  if (parameters.at(-1) !== 'params') return parameters[index];
  const paramsIndex = parameters.length - 2;
  if (index < paramsIndex) return parameters[index];
  const arrayType = parameters[paramsIndex];
  return arrayType?.endsWith('[]') === true ? arrayType.slice(0, -2) : undefined;
}

function hasVariableInteger(site: ReferenceSite): boolean {
  return (
    site.argumentTypes?.some(
      (arg, i) => (arg === 'int' || arg === 'long') && site.argumentTypeClasses?.[i]?.cv === 'none',
    ) === true
  );
}

function rejectsVariableInteger(def: SymbolDefinition, site: ReferenceSite): boolean {
  const params = def.declaredParameterTypes ?? def.parameterTypes;
  if (!params) return false;
  return (
    site.argumentTypes?.some((arg, i) => {
      const shape = site.argumentTypeClasses?.[i];
      if (shape?.cv !== 'none' || (arg !== 'int' && arg !== 'long')) return false;
      const target = parameterTypeAt(params, i);
      return (
        target !== undefined &&
        csharpConversionRank(arg, target, shape, def.parameterTypeClasses?.[i]) === Infinity
      );
    }) === true
  );
}

function callReceiverForm(
  owner: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
) {
  const receiver = site.explicitReceiver?.name;
  if (!receiver) return hasEnclosingInstance(site, scopes) ? 'either' : 'static';
  if (receiver === 'this' || receiver === 'base')
    return hasEnclosingInstance(site, scopes) ? 'instance' : undefined;
  return isInstanceReceiverCall(owner, site, scopes) ? 'instance' : 'static';
}

function accessibleOverloads(
  owner: SymbolDefinition,
  methods: readonly SymbolDefinition[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): boolean {
  const form = callReceiverForm(owner, site, scopes);
  if (!form) return false;
  return methods.every((def) => {
    const access = methodAccessOf(def, scopes);
    return (
      def.ownerId === owner.nodeId &&
      access &&
      (form === 'either' || access.isStatic === (form === 'static')) &&
      (access.isPublic || insideOwner(def, site.inScope, scopes) === true)
    );
  });
}

/** Resolve an array parameter in normal or expanded form using only
 * candidates available with this receiver and argument list. */
function variadicCall(
  owner: SymbolDefinition,
  methods: readonly SymbolDefinition[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): ReceiverMemberResolution | undefined {
  const args = site.argumentTypes;
  if (!args?.length || args.some((arg) => !arg) || methods.length < 2) return undefined;
  const form = callReceiverForm(owner, site, scopes);
  if (!form) return undefined;
  const eligible =
    form === 'either'
      ? methods
      : methods.filter((method) => {
          const access = methodAccessOf(method, scopes);
          return !access || access.isStatic === (form === 'static');
        });
  if (!accessibleOverloads(owner, eligible, site, scopes)) return undefined;
  const definition = variadicWinner(eligible, args, site);
  if (definition) return { kind: 'resolved', definition };
  // A second ranking over the unfiltered set could select an instance
  // method from a static caller or a static method through an instance.
  if (eligible.length === methods.length) return undefined;
  return {
    kind: eligible.length ? 'unknown' : 'inapplicable',
    detail: 'csharp-variadic-receiver',
    candidateIds: methods.map((method) => method.nodeId),
  };
}

function variadicWinner(
  methods: readonly SymbolDefinition[],
  args: readonly string[],
  site: ReferenceSite,
): SymbolDefinition | undefined {
  const views = csharpVariadicOverloads(methods, args);
  const ranked = narrowOverloadCandidates(views, args.length, args, {
    conversionRankFn: csharpConversionRank,
    argumentTypeClasses: site.argumentTypeClasses,
  });
  if (ranked.length !== 1) return undefined;
  const pick = ranked[0];
  const types = pick.declaredParameterTypes ?? pick.parameterTypes;
  const known =
    types &&
    args.every(
      (arg, i) =>
        types[i] !== undefined &&
        Number.isFinite(
          csharpConversionRank(
            arg,
            types[i],
            site.argumentTypeClasses?.[i],
            pick.parameterTypeClasses?.[i],
          ),
        ),
    );
  return known ? methods.find((def) => def.nodeId === pick.nodeId) : undefined;
}

/** A sole arity match still needs a legal conversion. Leave unresolved types,
 * delegate fields and applicable overloads to ordinary member lookup. */
function rejectIntegerCall(
  owner: SymbolDefinition,
  name: string,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): ReceiverMemberResolution | undefined {
  if (!site.argumentTypes?.length) return undefined;
  const direct = model.methods.lookupAllByOwner(owner.nodeId, name);
  const path = scopes.scopeTree.getScope(site.inScope)?.filePath;
  // The ordinary matcher maps named arguments to their formals. The fallback
  // below compares positional slots, including expanded params arguments.
  if (path && extensionArguments(scopes, path, site)?.some((arg) => arg.name)) return undefined;
  const variable = hasVariableInteger(site);
  const variadic =
    direct.length > 1 && direct.some((def) => def.parameterTypes?.at(-1) === 'params');
  if (!variable && !variadic) return undefined;
  const owners = [owner.nodeId, ...scopes.methodDispatch.mroFor(owner.nodeId)];
  if (owners.some((id) => model.fields.lookupAllByOwner(id, name).length)) return undefined;
  const ranked = variadic && variadicCall(owner, direct, site, scopes);
  if (ranked) return ranked;
  if (!variable) return undefined;
  const methods = owners.flatMap((id) => model.methods.lookupAllByOwner(id, name));
  if (!methods.length || !methods.every((def) => rejectsVariableInteger(def, site)))
    return undefined;
  return {
    kind: 'inapplicable',
    candidateIds: methods.map((def) => def.nodeId),
    detail: 'incompatible-argument',
  };
}

/** Interface method lookup must check a protected declaration even when the file
 * has no extension method of the same name to trigger extension lookup. */
function protectedInterfaceInvocation(
  owner: SymbolDefinition,
  methods: readonly SymbolDefinition[],
  scopes: ScopeResolutionIndexes,
): boolean {
  return (
    owner.type === 'Interface' &&
    methods.some((method) => invocationFacts(method, scopes)?.visibility?.includes('protected'))
  );
}

function protectedInstanceInvocation(
  owner: SymbolDefinition,
  methods: readonly SymbolDefinition[],
  hierarchy: InvocationHierarchy,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): ReceiverMemberResolution | undefined {
  if (!isInstanceReceiverCall(owner, site, scopes)) return undefined;
  const hidden = methods.filter((method) => {
    const declaring = method.ownerId && scopes.defs.get(method.ownerId);
    if (declaring && invocationFacts(method, scopes)?.visibility === 'private')
      return !visibleFrom('private', declaring, { site, scopes, hierarchy });
    return !protectedReceiverAllowed(method, owner, site, scopes);
  });
  if (!hidden.length && !protectedInterfaceInvocation(owner, methods, scopes)) return undefined;
  const protectedDetail =
    owner.type === 'Interface' ? 'csharp-protected-interface-member' : 'csharp-protected-receiver';
  const refusal = {
    kind: 'inapplicable',
    detail: hidden.some((method) => invocationFacts(method, scopes)?.visibility === 'private')
      ? 'csharp-private-receiver'
      : protectedDetail,
    candidateIds: methods.map((method) => method.nodeId),
  } as const;
  if (hidden.length === methods.length) return refusal;
  const path = scopes.scopeTree.getScope(site.inScope)?.filePath;
  const inputs = site.arity === 0 ? [] : path && extensionArguments(scopes, path, site);
  if (!inputs) return undefined;
  const args = actualArguments(inputs, site.inScope, scopes);
  const decision = lookupInvocationMember({
    site,
    scopes,
    model,
    hierarchy,
    args,
    onlyEvents: false,
    acceptsMethod: (method) => acceptsInstanceCall(method, site, args, scopes),
  });
  if (decision === 'method-group') return undefined;
  return decision ?? refusal;
}

/** Keep the full element identity when ordinary overloads differ by a
 * single array parameter. The shared ranker only sees normalized names. */
function applicableArrayTargets(
  methods: readonly SymbolDefinition[],
  type: string,
  caller: ScopeId,
  declaration: ScopeId,
  scopes: ScopeResolutionIndexes,
) {
  const matches: { definition: SymbolDefinition; target: string }[] = [];
  for (const definition of methods) {
    const facts = invocationFacts(definition, scopes);
    if (
      definition.typeParameters?.length ||
      facts?.explicitInterface ||
      facts?.parameters?.length !== 1
    )
      return;
    const parameter = facts.parameters[0];
    if (parameter.mode || parameter.variadic) return;
    if (
      !isArrayType(parameter.type) &&
      arrayBaseRank(parameter.type, declaration, scopes) === undefined
    )
      return;
    const fit = arrayConversion(type, parameter.type, { caller, declaration, scopes });
    if (fit !== 'yes' && fit !== 'no') return;
    if (fit === 'yes') matches.push({ definition, target: parameter.type });
  }
  return matches;
}

function argumentArrayPreference(
  left: string,
  right: string,
  from: ScopeId,
  to: ScopeId,
  scopes: ScopeResolutionIndexes,
) {
  // For an applicable array conversion the order is a concrete array,
  // then System.Array, then object. Compare element types within the first group.
  const leftRank = arrayBaseRank(left, from, scopes) ?? 0;
  const rightRank = arrayBaseRank(right, to, scopes) ?? 0;
  if (leftRank !== rightRank) return leftRank < rightRank;
  return (
    arrayConversion(left, right, { caller: from, declaration: to, scopes }) === 'yes' &&
    arrayConversion(right, left, { caller: to, declaration: from, scopes }) === 'no'
  );
}

function nativeArgumentWinner(
  owner: SymbolDefinition,
  methods: readonly SymbolDefinition[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  type: string,
  shape: ParameterTypeClass,
): ReceiverMemberResolution | undefined {
  if (!accessibleOverloads(owner, methods, site, scopes)) return;
  const candidates: SymbolDefinition[] = [];
  for (const method of methods) {
    const shadowed = shadowedNativeFit(method, type, scopes);
    if (shadowed === 'unknown')
      return {
        kind: 'unknown',
        detail: 'csharp-native-parameter',
        candidateIds: methods.map((m) => m.nodeId),
      };
    if (!shadowed) candidates.push(method);
  }
  const definition = variadicWinner(candidates, [type], { ...site, argumentTypeClasses: [shape] });
  if (definition) return { kind: 'resolved', definition };
}

/** A fallback to the original overload set would turn a proven mismatch
 * into an ambiguity. Keep deferred conversions and open signatures undecided. */
function refuseInapplicableListCall(
  owner: SymbolDefinition,
  methods: readonly SymbolDefinition[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  type: string,
): ReceiverMemberResolution | undefined {
  if (!accessibleOverloads(owner, methods, site, scopes)) return;
  const source = site.argumentTypeClasses?.[0];
  const rejected = methods.every((method) => {
    const params = invocationFacts(method, scopes)?.parameters;
    if (method.typeParameters?.length || params?.length !== 1) return false;
    const [param] = params;
    if (param.mode || param.variadic) return false;
    return (
      frameworkListRank(source, method.parameterTypeClasses?.[0], param.type, type) === Infinity
    );
  });
  if (rejected)
    return {
      kind: 'inapplicable',
      candidateIds: methods.map((def) => def.nodeId),
      detail: 'incompatible-argument',
    };
}

/** A null literal has no source type to rank. The declared reference targets
 * still have an order when the compiler's framework identities are known. */
function nullReferenceDecision(
  owner: SymbolDefinition,
  methods: readonly SymbolDefinition[],
  declaration: ScopeId,
  scopes: ScopeResolutionIndexes,
): ReceiverMemberResolution | undefined {
  const names = invocationTypeNames(scopes);
  if (!names) return;
  const file = owner.filePath;
  const exceptionConversion = (from: string, to: string) =>
    names.frameworkExceptionConversion(from, file, declaration, to, file, declaration);
  const targets: string[] = [];
  for (const method of methods) {
    const params = fixedParameters(method, scopes);
    if (params?.length !== 1) return;
    const type = arrayTypeName(params[0].type, declaration, scopes).replace(/\?$/u, '');
    if (type !== 'string' && type !== 'object' && !exceptionConversion(type, type)) return;
    targets.push(type);
  }
  const converts = (from: string, to: string) =>
    from === to || to === 'object' || exceptionConversion(from, to);
  // A better conversion target must convert to its rival in only one direction.
  const moreSpecific = (candidate: string, rival: string) =>
    converts(candidate, rival) && !converts(rival, candidate);
  const winner = targets.findIndex((from, i) =>
    targets.every((to, j) => i === j || moreSpecific(from, to)),
  );
  return winner < 0
    ? { kind: 'ambiguous', candidateIds: methods.map((method) => method.nodeId) }
    : { kind: 'resolved', definition: methods[winner] };
}

/** Some unqualified calls only carry their argument's type in its lexical
 * binding. Compare a reference overload against object in declaration scope. */
function ordinaryReferenceWinner(
  owner: SymbolDefinition,
  methods: readonly SymbolDefinition[],
  argument: ExtensionArgument,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): ReceiverMemberResolution | undefined {
  if (!argument.type) return;
  const declaration = declaringScope(owner);
  if (!declaration) return;
  if (argument.type === 'null') return nullReferenceDecision(owner, methods, declaration, scopes);
  const context = { caller: site.inScope, declaration, scopes };
  if (referenceConversionFit(argument.type, 'object', context) !== 'yes') return;
  const fallbacks: SymbolDefinition[] = [];
  let specific: SymbolDefinition | undefined;
  for (const method of methods) {
    const params = fixedParameters(method, scopes);
    if (params?.length !== 1) return;
    const target = params[0].type;
    if (target === 'object' || target === 'object?') {
      fallbacks.push(method);
      continue;
    }
    const { fit } = matchExtensionArguments([argument], params, context);
    if (fit === 'no') continue;
    // Competing reference targets or an unproven conversion need the full overload resolver.
    if (
      specific ||
      fit !== 'yes' ||
      referenceConversionFit(argument.type, target, context) !== 'yes'
    )
      return;
    specific = method;
  }
  if (fallbacks.length === 1) return { kind: 'resolved', definition: specific ?? fallbacks[0] };
}

function singleArgumentWinner(
  owner: SymbolDefinition,
  methods: readonly SymbolDefinition[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): ReceiverMemberResolution | undefined {
  if (site.arity !== 1 || methods.length < 2 || !owner.declarationRange) return;
  const file = scopes.scopeTree.getScope(site.inScope)?.filePath;
  if (!file) return;
  const args = extensionArguments(scopes, file, site);
  if (args?.length !== 1 || args[0].mode || args[0].name || invocationTypeArguments(scopes, site))
    return;
  const [argument] = ordinaryArguments(args, site.inScope, scopes);
  const shape = argument.evidence?.builtinNative && nativeArgumentShape(argument.type);
  if (shape) return nativeArgumentWinner(owner, methods, site, scopes, argument.type, shape);
  if (isArrayType(argument.type))
    return arrayArgumentWinner(owner, methods, site, scopes, argument.type);
  if (
    site.argumentTypeClasses?.[0]?.base === concreteList ||
    methods.every((method) => method.parameterTypeClasses?.[0]?.base === concreteList)
  )
    return refuseInapplicableListCall(owner, methods, site, scopes, argument.type);
  if (!accessibleOverloads(owner, methods, site, scopes)) return;
  if (!owner.typeParameters?.length)
    return ordinaryReferenceWinner(owner, methods, argument, site, scopes);
  if (!isClosedPredefined(argument.type)) return;
  const views = constructedScalarOverloads(owner, methods, site, scopes);
  const winner = views && variadicWinner(views, [argument.type], site);
  const definition = winner && methods.find((method) => method.nodeId === winner.nodeId);
  if (definition) return { kind: 'resolved', definition };
}

function arrayArgumentWinner(
  owner: SymbolDefinition,
  methods: readonly SymbolDefinition[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  type: string,
): ReceiverMemberResolution | undefined {
  if (!owner.declarationRange) return;
  const declaration = makeScopeId({
    filePath: owner.filePath,
    range: owner.declarationRange,
    kind: 'Class',
  });
  const matches = applicableArrayTargets(methods, type, site.inScope, declaration, scopes);
  if (!matches?.length) return;
  if (
    callReceiverForm(owner, site, scopes) === 'static' &&
    methods.every(
      (method) =>
        method.ownerId === owner.nodeId && methodAccessOf(method, scopes)?.isStatic === false,
    )
  )
    return { kind: 'inapplicable', candidateIds: methods.map((method) => method.nodeId) };
  if (!accessibleOverloads(owner, methods, site, scopes)) return;
  const winner = matches.find((left) =>
    matches.every(
      (right) =>
        left === right ||
        argumentArrayPreference(left.target, right.target, declaration, declaration, scopes),
    ),
  );
  if (winner) return { kind: 'resolved', definition: winner.definition };
  // Every remaining parameter was proved applicable in its declaration
  // scope. An unranked conversion in the shared fallback would lose this tie.
  return { kind: 'ambiguous', candidateIds: matches.map(({ definition }) => definition.nodeId) };
}

/** A passing mode controls applicability and storage. Rank the applicable
 * parameter types in call order, keeping the original declaration identities. */
function passingModeViews(
  methods: readonly SymbolDefinition[],
  args: readonly ExtensionArgument[],
  site: ReferenceSite,
  declaration: ScopeId,
  scopes: ScopeResolutionIndexes,
) {
  const views: { method: SymbolDefinition; types: string[]; byValue: boolean }[] = [];
  for (const method of methods) {
    const params = invocationFacts(method, scopes)?.parameters;
    if (!params || method.typeParameters?.length || params.some((p) => p.variadic)) return;
    const { fit, types } = matchExtensionArguments(args, params, {
      caller: site.inScope,
      declaration,
      scopes,
      argumentShapes: site.argumentTypeClasses,
    });
    if (fit === 'unknown') return;
    if (fit === 'yes') views.push({ method, types, byValue: !params.some((p) => p.mode) });
  }
  // For equivalent parameter types an omitted 'in' loses to by-value.
  const values = views.filter((view) => view.byValue);
  return views
    .filter(
      ({ byValue, types }) =>
        byValue || !values.some((other) => types.every((type, i) => type === other.types[i])),
    )
    .map(({ method, types }) => ({
      ...method,
      parameterTypes: types,
      declaredParameterTypes: types,
    }));
}

function referenceArgumentWinner(
  owner: SymbolDefinition,
  methods: readonly SymbolDefinition[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): ReceiverMemberResolution | undefined {
  if (!site.arity || methods.length < 2 || !owner.declarationRange) return;
  if (!methods.some((m) => invocationFacts(m, scopes)?.parameters?.some((p) => p.mode))) return;
  if (!accessibleOverloads(owner, methods, site, scopes)) return;
  const path = scopes.scopeTree.getScope(site.inScope)?.filePath;
  const inputs = path && extensionArguments(scopes, path, site);
  if (!inputs || inputs.some((arg) => arg.name)) return;
  const args = ordinaryArguments(inputs, site.inScope, scopes);
  const declaration = makeScopeId({
    filePath: owner.filePath,
    range: owner.declarationRange,
    kind: 'Class',
  });
  const candidates = passingModeViews(methods, args, site, declaration, scopes);
  if (!candidates?.length) return;
  const pick =
    candidates.length === 1
      ? candidates[0]
      : variadicWinner(
          candidates,
          args.map((a) => a.type),
          site,
        );
  const definition = pick && methods.find((def) => def.nodeId === pick.nodeId);
  if (definition) return { kind: 'resolved', definition };
}

function ordinaryMemberCall(
  owner: SymbolDefinition,
  name: string,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): ReceiverMemberResolution | undefined {
  const hierarchy = invocationHierarchy(owner, scopes);
  const owners = hierarchy.levels.flat();
  if (owners.some((part) => model.fields.lookupAllByOwner(part.nodeId, name).length))
    return undefined;
  const methods = owners.flatMap((part) => [
    ...model.methods.lookupAllByOwner(part.nodeId, name),
    ...model.methods.lookupAllByOwner(
      part.nodeId,
      name.startsWith('@') ? name.slice(1) : '@' + name,
    ),
  ]);
  return (
    ordinaryArgumentRefusal(owner, methods, site, scopes) ??
    protectedInstanceInvocation(owner, methods, hierarchy, site, scopes, model) ??
    referenceArgumentWinner(owner, methods, site, scopes) ??
    singleArgumentWinner(owner, methods, site, scopes) ??
    rejectIntegerCall(owner, name, site, scopes, model)
  );
}

/** The generic free-call ranker cannot erase an explicit method argument.
 * Only take a unique direct member after proving its substitution and receiver. */
function explicitFreeCall(
  owner: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
  explicit: readonly string[],
): SymbolDefinition | undefined {
  const claim = lookupNameClaim(site.inScope, site.name, scopes, {
    position: site.atRange,
    purpose: 'value',
    callee: true,
  });
  if (
    claim.typeBinding ||
    claim.bindings.some(({ def }) => def.type !== 'Method' || def.ownerId !== owner.nodeId)
  )
    return;
  const methods = model.methods
    .lookupAllByOwner(owner.nodeId, site.name)
    .filter((def) => def.typeParameters?.length === explicit.length);
  if (methods.length !== 1) return;
  const [method] = methods;
  const facts = invocationFacts(method, scopes);
  if (!facts || facts.explicitInterface || (!facts.static && !hasEnclosingInstance(site, scopes)))
    return;
  const declaration = declaringScope(owner);
  const path = scopes.scopeTree.getScope(site.inScope)?.filePath;
  const inputs = path && extensionArguments(scopes, path, site);
  if (!declaration || !inputs) return;
  const args = ordinaryArguments(inputs, site.inScope, scopes);
  const fit = explicitArgumentFit(method, args, explicit, {
    caller: site.inScope,
    declaration,
    scopes,
  });
  return fit === 'yes' ? method : undefined;
}

export function rejectCsharpUnqualifiedArguments(
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): ReceiverMemberResolution | undefined {
  if (site.explicitReceiver) return undefined;
  const owner = findEnclosingClassDef(site.inScope, scopes);
  const explicit = invocationTypeArguments(scopes, site);
  if (explicit) {
    const definition = owner && explicitFreeCall(owner, site, scopes, model, explicit);
    return definition
      ? { kind: 'resolved', definition }
      : {
          kind: 'unknown',
          detail: 'csharp-explicit-type-arguments',
          candidateIds: [],
          candidateSetComplete: false,
        };
  }
  const imported = owner && unqualifiedExtensionImport(owner, site, scopes, model);
  if (imported) return imported;
  const candidate = owner && ordinaryMemberCall(owner, site.name, site, scopes, model);
  if (!candidate) return undefined;
  const claim = lookupNameClaim(site.inScope, site.name, scopes);
  return claim.bindings.some((binding) => binding.def.type !== 'Method') ? undefined : candidate;
}

function staticMethodsOf(
  part: SymbolDefinition,
  name: string,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
) {
  if (model.fields.lookupAllByOwner(part.nodeId, name).length) return undefined;
  const methods: SymbolDefinition[] = [];
  for (const method of model.methods.lookupAllByOwner(part.nodeId, name)) {
    const access = methodAccessOf(method, scopes);
    if (!access?.isPublic) return undefined;
    if (access.isStatic) methods.push(method);
  }
  return methods;
}

function importedStaticMethods(
  imports: ReadonlySet<string>,
  owner: SymbolDefinition,
  name: string,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
) {
  const names = invocationTypeNames(scopes);
  const methods: SymbolDefinition[] = [];
  for (const path of imports) {
    const parts = names?.lookup(owner, path);
    if (!parts) return undefined;
    for (const part of parts) {
      const members = staticMethodsOf(part, name, scopes, model);
      if (!members) return undefined;
      methods.push(...members);
    }
  }
  return methods;
}

/** A using static directive contributes extensions to receiver lookup only.
 * A local callable or an inherited member still owns its unqualified name. */
function unqualifiedExtensionImport(
  owner: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): ReceiverMemberResolution | undefined {
  const imports = new Set(
    visibleNamespaces(site.inScope, scopes)
      .flat()
      .filter((target) => target.staticClass)
      .map((target) => target.path),
  );
  if (!imports.size || lookupNameClaim(site.inScope, site.name, scopes).status !== 'absent')
    return undefined;
  const methods = importedStaticMethods(imports, owner, site.name, scopes, model);
  if (!methods?.length) return undefined;
  const hierarchy = invocationHierarchy(owner, scopes);
  if (hierarchy.incomplete) return undefined;
  for (const id of hierarchy.owners.keys()) {
    if (
      model.fields.lookupAllByOwner(id, site.name).length ||
      model.methods.lookupAllByOwner(id, site.name).length
    )
      return undefined;
  }
  const ordinary = methods.filter((method) => !signatureOf(method, scopes));
  // Ordinary imported static overloads need their own applicability check.
  // Keep the candidate identities when the free-call resolver cannot prove it.
  if (ordinary.length)
    return {
      kind: 'unknown',
      candidateIds: ordinary.map((method) => method.nodeId),
      detail: 'csharp-static-import-overload-unproven',
    };
  return {
    kind: 'inapplicable',
    candidateIds: methods.map((method) => method.nodeId),
    detail: 'csharp-extension-requires-receiver',
  };
}

/** Whether the literals can fill the instance method's parameters. */
function literalsFit(
  member: SymbolDefinition,
  site: ReferenceSite,
  args: readonly ExtensionArgument[],
  scopes: ScopeResolutionIndexes,
): boolean {
  // `parameterTypes` drops nullability (`int` for `int?`), which decides
  // whether `null` fits; the declared spelling keeps it.
  const parameters = member.declaredParameterTypes ?? member.parameterTypes;
  if (!parameters) return true;
  const named = args.some((arg) => arg.name) && invocationFacts(member, scopes)?.parameters;
  return !args.some((argument, index) => {
    // A named argument targets the declared slot even for a params array.
    if (argument.name) {
      if (!named) return false;
      const label = canonicalName(argument.name);
      const formal = named.find((p) => canonicalName(p.name) === label);
      return !formal || literalRulesOut(argument, formal.type);
    }
    // A single null at the params slot can bind the normal array form.
    if (
      argument.type === 'null' &&
      parameters.at(-1) === 'params' &&
      args.length === parameters.length - 1 &&
      index === parameters.length - 2
    )
      return false;
    const parameter = parameterTypeAt(parameters, index);
    if (parameter === undefined) return false;
    const slot = parameters.at(-1) === 'params' ? Math.min(index, parameters.length - 2) : index;
    const formal = member.parameterTypeClasses?.[slot];
    if (!hasBuiltinParameterIdentity(parameter.replace(/\?$/u, ''), formal)) return false;
    if (literalRulesOut(argument, parameter)) return true;
    return (
      csharpConversionRank(argument.type, parameter, site.argumentTypeClasses?.[index], formal) ===
      Infinity
    );
  });
}

/** Whether `member` accepts the call: arity first, then no argument whose
 *  literal type rules out its parameter. */
function acceptsInstanceCall(
  member: SymbolDefinition,
  site: ReferenceSite,
  args: readonly ExtensionArgument[],
  scopes: ScopeResolutionIndexes,
): boolean {
  if (
    site.arity !== undefined &&
    csharpArityCompatibility(member, { arity: site.arity }) === 'incompatible'
  )
    return false;
  return literalsFit(member, site, args, scopes);
}

/** Whether `name` is a variable (local, parameter, or a typed field binding)
 *  visible at `scopeId`, read from the scope chain's type bindings. */
function isValueBinding(name: string, scopeId: ScopeId, scopes: ScopeResolutionIndexes): boolean {
  const visited = new Set<ScopeId>();
  let current: ScopeId | null = scopeId;
  while (current !== null && !visited.has(current)) {
    visited.add(current);
    const scope = scopes.scopeTree.getScope(current);
    if (scope?.typeBindings.has(name) === true) return true;
    current = scope?.parent ?? null;
  }
  return false;
}

/** Whether the hook applies to this call site at all: an instance call with
 *  an explicit receiver other than `base`. A receiver spelled like the type
 *  (`Order.IsLarge()`) is a static call unless a variable of that name is in
 *  scope: C# allows `Order Order = …; Order.IsLarge()` (the "Color Color"
 *  case, §12.8.7.2), where the receiver is an instance. */
function isInstanceReceiverCall(
  ownerDef: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): boolean {
  if (site.kind !== 'call' || site.callForm === 'constructor') return false;
  const receiverName = site.explicitReceiver?.name;
  if (receiverName === undefined || receiverName === 'base') return false;
  const ownerName = simpleName(ownerDef);
  if (ownerName === undefined) return false;
  return receiverName !== ownerName || isValueBinding(receiverName, site.inScope, scopes);
}

interface ReceiverMatch {
  fit: Fit;
  rank: number;
  typeArguments?: readonly string[];
}
interface RankedCandidate {
  def: SymbolDefinition;
  scope: ScopeId;
  receiver: number;
  receiverDefinition?: SymbolDefinition;
  inferredReceiver?: boolean;
  arrayReceiver?: ExtensionCandidate;
  types: readonly string[];
  fit: Fit;
}

function constructedReceiverFit(
  candidate: ExtensionCandidate,
  call: CallEvidence,
  actual?: string,
  typeArguments?: readonly string[],
): Fit {
  const formal = candidate.spelling;
  if (!formal.includes('<') || typeArguments) return 'yes';
  if (!actual?.includes('<')) return 'unknown';
  const expected = typeApplicationArguments(formal.replace(/\?$/u, ''));
  const supplied = typeApplicationArguments(actual.replace(/\?$/u, ''));
  if (!expected || !supplied) return 'unknown';
  if (expected.length !== supplied.length) return 'no';
  // A framework name like Int32 can be hidden at either use site. Resolve
  // each spelling in its own scope before comparing the closed receiver.
  const declaration = { path: candidate.def.filePath, scope: candidate.scope, scopes: call.scopes };
  let fit: Fit = 'yes';
  for (const [i, name] of expected.entries()) {
    if (candidate.def.typeParameters?.some((param) => param.name === name)) return 'unknown';
    const wanted = knownReceiverArgument(name, declaration);
    const given = knownReceiverArgument(supplied[i], call);
    if (!wanted || !given) fit = 'unknown';
    else if (wanted !== given) return 'no';
  }
  return fit;
}

function valueReceiverFit(
  candidate: ExtensionCandidate,
  call: CallEvidence,
  actual?: string,
  typeArguments?: readonly string[],
): Fit {
  if (!actual) return 'unknown';
  if (candidate.spelling.endsWith('?') !== actual.endsWith('?')) return 'no';
  return constructedReceiverFit(candidate, call, actual, typeArguments);
}

/** Unknown names cannot establish a substitution or a closed receiver match. */
function knownReceiverArgument(
  name: string,
  call: Pick<CallEvidence, 'path' | 'scope' | 'scopes'>,
): string | undefined {
  if (isCsharpReservedTypeKeyword(name)) return name === 'void' ? undefined : name;
  const names = invocationTypeNames(call.scopes);
  if (!names || name.includes('<')) return;
  if (names.typeParameterAt(call.path, call.scope, name)) return canonicalName(name);
  const declarations = names.lookupAt(call.path, call.scope, name);
  if (declarations === null) return;
  if (declarations?.length)
    return declarations[0].typeParameters?.length ? undefined : declarations[0].nodeId;
  return names.frameworkScalarAt(name, call.path, call.scope);
}

/** A direct Store<T> receiver supplies T even when there are no other
 * arguments. Only bind a one-to-one list of the method's own parameters.
 * A base type can reorder or replace its receiver's arguments. */
function receiverTypeArguments(
  candidate: ExtensionCandidate,
  call: CallEvidence,
): readonly string[] | undefined {
  const formals = candidate.def.typeParameters;
  if (!formals?.length || !call.spelling || !candidate.spelling.includes('<')) return;
  const pattern = typeApplicationArguments(candidate.spelling.replace(/\?$/u, ''));
  if (pattern?.length !== formals.length || pattern.some((p, i) => p !== formals[i].name)) return;
  const args = typeApplicationArguments(call.spelling.replace(/\?$/u, ''));
  if (args?.length !== formals.length) return;
  const explicit = call.typeArguments;
  if (explicit && explicit.length !== args.length) return;
  for (const [i, arg] of args.entries()) {
    const key = knownReceiverArgument(arg, call);
    if (!key || (explicit && knownReceiverArgument(explicit[i], call) !== key)) return;
  }
  return args;
}

function receiverMatch(candidate: ExtensionCandidate, call: CallEvidence): ReceiverMatch {
  const { ranks, owner, spelling } = call;
  if (!owner) return arrayReceiverMatch(candidate, call);
  if (isArrayType(candidate.spelling) && spelling && !isArrayType(spelling)) {
    return { fit: 'no', rank: Infinity };
  }
  const key = candidate.receiverTypeKey;
  if (!key) return { fit: 'unknown', rank: Infinity };
  const rank = ranks.get(key);
  if (rank === undefined)
    return { fit: candidate.interfaceReceiver ? 'unknown' : 'no', rank: Infinity };
  if (candidate.signature.byRefReceiver && !call.writableReceiver) return { fit: 'unknown', rank };
  const value = valueTypeOf(owner, call.scopes);
  if (value === 'ref' && (key === 'object' || candidate.interfaceReceiver))
    return { fit: 'no', rank };
  const typeArguments = rank === 0 ? receiverTypeArguments(candidate, call) : undefined;
  const actual = rank === 0 ? spelling : undefined;
  const fit =
    rank === 0 && value
      ? valueReceiverFit(candidate, call, actual, typeArguments)
      : constructedReceiverFit(candidate, call, actual, typeArguments);
  return { fit, rank, typeArguments };
}

interface CallEvidence {
  args: readonly ExtensionArgument[];
  argumentShapes: ReferenceSite['argumentTypeClasses'];
  typeArguments?: readonly string[];
  scope: ScopeId;
  path: string;
  owner?: SymbolDefinition;
  spelling?: string;
  writableReceiver: boolean;
  ranks: ReadonlyMap<string, number>;
  scopes: ScopeResolutionIndexes;
}

function checkCandidate(
  candidate: ExtensionCandidate,
  call: CallEvidence,
): RankedCandidate | undefined {
  const { signature, def } = candidate;
  if (signature.fileLocal && def.filePath !== call.path) return undefined;
  if (signature.privateMember && !insideOwner(def, call.scope, call.scopes)) return undefined;
  const receiver = receiverMatch(candidate, call);
  if (receiver.fit === 'no') return undefined;
  const generic = genericArguments(
    def,
    signature,
    call.args,
    call.typeArguments,
    receiver.typeArguments,
  );
  if (generic.fit === 'no') return undefined;
  const { fit, types } = matchExtensionArguments(call.args, generic.params, {
    caller: call.scope,
    declaration: candidate.scope,
    scopes: call.scopes,
    extensionMethod: def,
    argumentShapes: call.argumentShapes,
  });
  if (fit === 'no') return undefined;
  const eligible = receiver.fit === 'yes' && fit === 'yes' && generic.fit === 'yes';
  return {
    def,
    types,
    receiver: receiver.rank,
    scope: candidate.scope,
    receiverDefinition: candidate.receiverDefinition,
    inferredReceiver: receiver.typeArguments !== undefined,
    arrayReceiver: call.owner ? undefined : candidate,
    fit: eligible ? 'yes' : 'unknown',
  };
}

function insideOwner(
  def: SymbolDefinition,
  scope: ScopeId,
  scopes: ScopeResolutionIndexes,
): boolean | undefined {
  const owner = findEnclosingClassDef(scope, scopes);
  const declaringOwner = def.ownerId && scopes.defs.get(def.ownerId);
  const here = owner && typeKey(owner);
  const there = declaringOwner && typeKey(declaringOwner);
  if (!here || !there) return undefined;
  return here === there || here.startsWith(there + '.');
}

function betterArgument(
  arg: ExtensionArgument,
  index: number,
  first: RankedCandidate,
  second: RankedCandidate,
  scopes: ScopeResolutionIndexes,
): boolean {
  const a = first.types[index];
  const b = second.types[index];
  // Both candidates have already proved applicability. Exact expression
  // matches precede the pairwise comparison of their conversion targets.
  if (arg.type === a || arg.type === b) return arg.type === a && a !== b;
  if (
    b.replace(/\?$/u, '') === 'object' &&
    a.replace(/\?$/u, '') !== 'object' &&
    referenceConversionFit(a, b, { caller: first.scope, declaration: second.scope, scopes }) ===
      'yes'
  )
    return true;
  if (isArrayType(a) && isArrayType(b))
    return argumentArrayPreference(a, b, first.scope, second.scope, scopes);
  const preference = compareNumericTargets(a, b);
  if (preference !== undefined) return preference < 0;
  const shape = {
    base: arg.type,
    cv: arg.integer ? 'const' : 'none',
    indirection: 'value',
    pointerDepth: 0,
    integer: arg.integer,
  } as const;
  const source = arg.evidence?.builtinNative ? nativeArgumentShape(arg.type) : shape;
  const left = csharpConversionRank(arg.type, a, source);
  const right = csharpConversionRank(arg.type, b, source);
  if (left === undefined) return false;
  return right === undefined ? left === 0 : left < right;
}

function arrayReceiverMatch(candidate: ExtensionCandidate, call: CallEvidence): ReceiverMatch {
  if (!call.spelling || candidate.signature.byRefReceiver)
    return { fit: 'unknown', rank: Infinity };
  const fit = arrayConversion(call.spelling, candidate.spelling, {
    caller: call.scope,
    declaration: candidate.scope,
    scopes: call.scopes,
  });
  // An array may implement an external interface without a source declaration.
  const rank = isArrayType(candidate.spelling)
    ? 0
    : arrayBaseRank(candidate.spelling, candidate.scope, call.scopes);
  // The applicable interfaces and System.Array all outrank object.
  // Compare conversions between those targets in arrayPreference.
  return { fit: fit ?? 'unknown', rank: rank ?? (fit === 'yes' ? 1 : Infinity) };
}

/** Compare the declared targets in their own scopes, including when the
 * actual array converts by covariance to both of them. */
function arrayTargetFit(
  from: ExtensionCandidate,
  to: ExtensionCandidate,
  scopes: ScopeResolutionIndexes,
) {
  return arrayConversion(from.spelling, to.spelling, {
    caller: from.scope,
    declaration: to.scope,
    scopes,
  });
}

/** System.Array implements IList, which extends ICollection and IEnumerable.
 * The generic vector interfaces also extend non-generic IEnumerable. */
function arrayCollectionPreference(
  left: ExtensionCandidate,
  right: ExtensionCandidate,
  scopes: ScopeResolutionIndexes,
) {
  const to = arrayCollectionType(right.spelling, right.scope, scopes);
  if (!to) return 'incomparable';
  const from = arrayCollectionType(left.spelling, left.scope, scopes);
  if (from === to) return 'equal';
  if (from) return implementsCollection(from, to) ? 'better' : 'incomparable';
  // The remaining rank-one targets are System.Array and generic vector interfaces.
  if (to === 'System.Collections.IEnumerable') return 'better';
  return arrayBaseRank(left.spelling, left.scope, scopes) === 1 ? 'better' : 'incomparable';
}

/** Equal ranks do not imply comparable targets. An array overload can
 * outrank a generic interface only if that array actually implements it. */
function arrayPreference(a: RankedCandidate, b: RankedCandidate, scopes: ScopeResolutionIndexes) {
  const left = a.arrayReceiver;
  const right = b.arrayReceiver;
  if (!left || !right) return undefined;
  if (a.receiver === 0 && b.receiver < 2) {
    if (arrayTargetFit(left, right, scopes) !== 'yes') return 'incomparable';
    return b.receiver > 0 || arrayTargetFit(right, left, scopes) === 'no' ? 'better' : 'equal';
  }
  if (a.receiver === 1 && b.receiver === 1 && left.spelling !== right.spelling)
    return arrayCollectionPreference(left, right, scopes);
  return undefined;
}

/** A better receiver cannot compensate for a worse argument, or vice versa.
 * Distinct conversion targets with tied costs have no proven preference. */
function better(
  a: RankedCandidate,
  b: RankedCandidate,
  args: readonly ExtensionArgument[],
  scopes: ScopeResolutionIndexes,
): boolean {
  const left = a.receiverDefinition;
  const right = b.receiverDefinition;
  const preference = arrayPreference(a, b, scopes);
  if (preference === 'incomparable') return false;
  let improved = preference === 'better' || a.receiver < b.receiver;
  if (left && right && left.nodeId !== right.nodeId) {
    // The better conversion target converts to the other target. A redundant
    // implements clause changes graph distance but does not change this ordering.
    if (
      !invocationHierarchy(left, scopes).owners.has(right.nodeId) ||
      invocationHierarchy(right, scopes).owners.has(left.nodeId)
    )
      return false;
    improved = true;
  } else if (a.receiver > b.receiver) return false;
  for (const [i, arg] of args.entries()) {
    const x = a.types[i];
    const y = b.types[i];
    if (x === y) continue;
    if (!betterArgument(arg, i, a, b, scopes)) return false;
    improved = true;
  }
  // Identical conversions to the same constructed type prefer the
  // non-generic overload over one inferred from the receiver (#4492).
  return (
    improved ||
    (left !== undefined &&
      left.nodeId === right?.nodeId &&
      !a.def.typeParameters?.length &&
      b.inferredReceiver === true)
  );
}

/** A possible user conversion cannot beat identity. This only decides the
 * single argument when the array receiver is identical for both candidates. */
function exactRefLikeMatch(a: RankedCandidate, b: RankedCandidate, call: CallEvidence): boolean {
  const { args, scopes } = call;
  const left = a.arrayReceiver;
  const right = b.arrayReceiver;
  if (!left || !right || args.length !== 1 || args[0].mode || a.receiver !== 0 || b.receiver !== 0)
    return false;
  if (
    arrayTargetFit(left, right, scopes) !== 'yes' ||
    arrayTargetFit(right, left, scopes) !== 'yes'
  )
    return false;
  const actual = refLikeIdentity(args[0].type, call.scope, scopes);
  if (!actual || refLikeIdentity(a.types[0], a.scope, scopes) !== actual) return false;
  if (isCsharpReservedTypeKeyword(b.types[0])) return true;
  const alternative = refLikeIdentity(b.types[0], b.scope, scopes);
  return alternative !== undefined && alternative !== actual;
}

function pickBetterConversion(
  applicable: readonly RankedCandidate[],
  call: CallEvidence,
): ReceiverMemberResolution {
  const winner = applicable.find(
    (a) =>
      a.fit === 'yes' &&
      applicable.every(
        (b) =>
          a === b ||
          (b.fit === 'yes' ? better(a, b, call.args, call.scopes) : exactRefLikeMatch(a, b, call)),
      ),
  );
  if (winner) return { kind: 'resolved', definition: winner.def };
  const kind = applicable.some((c) => c.fit === 'unknown') ? 'unknown' : 'ambiguous';
  return {
    kind,
    candidateIds: applicable.map((c) => c.def.nodeId),
    detail: `csharp-extension-method-${kind}`,
  };
}

function lookupExtensionCandidates(
  candidates: readonly ExtensionCandidate[],
  call: CallEvidence,
): ReceiverMemberResolution {
  const rejected: string[] = [];
  for (const tier of visibleNamespaces(call.scope, call.scopes)) {
    const visible = candidates.filter((c) =>
      tier.some((target) => target.path === (target.staticClass ? c.ownerKey : c.namespace)),
    );
    const matches = visible
      .map((c) => checkCandidate(c, call))
      .filter((c): c is RankedCandidate => c !== undefined);
    if (matches.length) return pickBetterConversion(matches, call);
    rejected.push(...visible.map((candidate) => candidate.def.nodeId));
  }
  return {
    kind: 'inapplicable',
    candidateIds: rejected,
    detail: rejected.length
      ? 'csharp-extension-method-inapplicable'
      : 'csharp-extension-method-out-of-scope',
  };
}

/** An element type projected for an index cannot serve as the receiver of the collection's own call. */
function isProjectedCollectionReceiver(
  site: ReferenceSite,
  owner: SymbolDefinition,
  declared: string | undefined,
): boolean {
  return (
    !site.receiverChain &&
    !!declared &&
    extensionReceiverTypeName('this ' + declared) !== simpleName(owner)
  );
}

const parameterlessArrayMembers = new Set([
  'ToString',
  'GetHashCode',
  'GetType',
  'Clone',
  'GetEnumerator',
  'Initialize',
]);

function acceptsScalarIndex(type: string, dimension: boolean): boolean {
  return (
    type === 'int' ||
    canConvertNumeric(type, 'int', false) ||
    (!dimension && (type === 'long' || canConvertNumeric(type, 'long', false)))
  );
}

function arrayIndexArgument(
  arg: ExtensionArgument,
  caller: ScopeId,
  scopes: ScopeResolutionIndexes,
  dimension = false,
): boolean {
  // A boxed object or an array has no implicit conversion to a scalar
  // index. GetValue and SetValue consider params arrays separately.
  if (arg.type === 'null' || isArrayType(arg.type)) return false;
  const name = arg.type.replace(/\?$/u, '');
  const type = frameworkArgumentType(name, caller, scopes);
  if (type) return !arg.type.endsWith('?') && acceptsScalarIndex(type, dimension);
  return possibleUserConversion(name, caller, scopes, dimension);
}

function normalIndexArray(type: string, caller: ScopeId, scopes: ScopeResolutionIndexes) {
  if (!type || type === 'null' || type === 'default') return true;
  const shape = csharpArraySuffix(type);
  if (shape?.ranks.length !== 1 || shape.ranks[0] !== '[]') return false;
  const element = frameworkArgumentType(shape.element, caller, scopes);
  return element === 'int' || element === 'long';
}

function arrayValueArgument(
  arg: ExtensionArgument,
  caller: ScopeId,
  scopes: ScopeResolutionIndexes,
): boolean {
  return (!arg.name || arg.name === 'value') && !isUnboxableArgument(arg, caller, scopes);
}

/** GetValue and SetValue take one to three scalar indices or a params
 * array of indices. Named calls may put the value after the indices. */
function arrayValueMember(
  args: readonly ExtensionArgument[],
  set: boolean,
  caller: ScopeId,
  scopes: ScopeResolutionIndexes,
): boolean {
  if (args.some((arg) => arg.mode) || (set && !args.length)) return false;
  const namedValue = args.findIndex((arg) => arg.name === 'value');
  const value = Math.max(0, namedValue);
  if (set && !arrayValueArgument(args[value], caller, scopes)) return false;
  const indices = set ? args.filter((_, i) => i !== value) : args;
  // Both params int[] and params long[] accept zero indices. Roslyn reports
  // CS0121 before extension lookup, so neither extension is a valid target.
  if (!indices.length) return true;
  if (indices.length === 1) {
    const arg = indices[0];
    const array = normalIndexArray(arg.type, caller, scopes);
    if (arg.name === 'indices') return array;
    if (!arg.name && array) return true;
    return (!arg.name || arg.name === 'index') && arrayIndexArgument(arg, caller, scopes);
  }
  const names = new Set(['index1', 'index2']);
  if (indices.length === 3) names.add('index3');
  return indices.every(
    (arg) =>
      (!arg.name || (indices.length <= 3 && names.has(arg.name))) &&
      arrayIndexArgument(arg, caller, scopes),
  );
}

/** Do not block extension lookup for an unrelated destination. Keep uncertain
 * destinations conservative, including user-defined conversions to Array. */
function possibleCopyDestination(
  type: string,
  caller: ScopeId,
  scopes: ScopeResolutionIndexes,
): boolean {
  if (!type || type === 'null' || type === 'default' || isArrayType(type)) return true;
  const name = type.replace(/\?$/u, '');
  if (isCsharpReservedTypeKeyword(name)) return false;
  const framework = arrayBaseRank(name, caller, scopes);
  if (framework !== undefined) return framework === 1;
  return possibleUserConversion(name, caller, scopes);
}

function possibleUserConversion(
  name: string,
  caller: ScopeId,
  scopes: ScopeResolutionIndexes,
  dimension?: boolean,
): boolean {
  const def = conversionType(caller, name, scopes, false);
  if (!def) return true;
  if (def.type === 'Enum') return false;
  const hierarchy = invocationHierarchy(def, scopes);
  return (
    hierarchy.incomplete ||
    hierarchy.levels.some((level) =>
      level.some((part) => {
        const facts = invocationFacts(part, scopes);
        if (!facts?.hasImplicitConversion) return false;
        const outputs = facts.scalarConversion?.outputs;
        if (!outputs) return true;
        return (
          dimension !== undefined && outputs.some((type) => acceptsScalarIndex(type, dimension))
        );
      }),
    )
  );
}

function arrayCopyMember(
  args: readonly ExtensionArgument[],
  caller: ScopeId,
  scopes: ScopeResolutionIndexes,
): boolean {
  if (args.length !== 2 || args.some((arg) => arg.mode)) return false;
  const [array, index] = args[0].name === 'index' ? [args[1], args[0]] : args;
  if ((array.name && array.name !== 'array') || (index.name && index.name !== 'index'))
    return false;
  return (
    arrayIndexArgument(index, caller, scopes) && possibleCopyDestination(array.type, caller, scopes)
  );
}

/** These framework members are applicable before extension lookup. Preserve
 * other arities, including extension overloads with the same name. */
function arrayInstanceMember(
  name: string,
  args: readonly ExtensionArgument[],
  caller: ScopeId,
  scopes: ScopeResolutionIndexes,
): boolean {
  if (name === 'GetValue' || name === 'SetValue')
    return arrayValueMember(args, name === 'SetValue', caller, scopes);
  if (name === 'CopyTo') return arrayCopyMember(args, caller, scopes);
  if (args.length === 0) return parameterlessArrayMembers.has(name);
  if (args.length !== 1 || args[0].mode) return false;
  const argument = args[0];
  if (name === 'Equals')
    return (
      (!argument.name || argument.name === 'obj') && !isUnboxableArgument(argument, caller, scopes)
    );
  if (argument.name && argument.name !== 'dimension') return false;
  return (
    ['GetLength', 'GetLongLength', 'GetLowerBound', 'GetUpperBound'].includes(name) &&
    arrayIndexArgument(argument, caller, scopes, true)
  );
}

/** Arrays have no workspace owner. Use the declared ranks and element
 * identity before any projection to an element class for chain lookup. */
export const resolveCsharpArrayMember: NonNullable<
  ScopeResolver['resolveDeclaredReceiverMember']
> = (ref, name, site, scopes) => {
  if (site.kind !== 'call' || site.callForm === 'constructor' || site.receiverChain)
    return undefined;
  const spelling = ref.declaredSpelling ?? ref.rawName;
  if (!isArrayType(spelling)) return undefined;
  const candidates = extensionTable(scopes).get(name);
  if (!candidates) return undefined;
  const path = scopes.scopeTree.getScope(site.inScope)?.filePath;
  if (!path) return undefined;
  const args = site.arity === 0 ? [] : extensionArguments(scopes, path, site);
  if (!args) return undefined;
  const typeArguments = invocationTypeArguments(scopes, site);
  const actual = actualArguments(args, site.inScope, scopes);
  if (!typeArguments && arrayInstanceMember(name, actual, site.inScope, scopes))
    return {
      kind: 'unknown',
      detail: 'csharp-array-instance-member',
      candidateIds: [],
      candidateSetComplete: false,
    };
  return lookupExtensionCandidates(candidates, {
    args: actual,
    argumentShapes: site.argumentTypeClasses,
    typeArguments,
    scope: site.inScope,
    path,
    spelling,
    scopes,
    ranks: new Map(),
    writableReceiver: false,
  });
};

// Keep parameter names, nullability, literal magnitude and user-defined
// conversions available even when there is no extension with this name.
function needsArgumentRanking(
  args: readonly ExtensionArgument[] | undefined,
  owner: SymbolDefinition,
  name: string,
  model: SemanticModel,
  scopes: ScopeResolutionIndexes,
): boolean {
  if (!args?.length) return false;
  const methods = model.methods.lookupAllByOwner(owner.nodeId, name);
  // A single method on a constructed receiver needs its type arguments
  // substituted by ordinaryArgumentRefusal, including for a named argument.
  if (methods.length === 1 && owner.typeParameters?.length) return false;
  if (args.some((arg) => arg.name)) return true;
  if (methods.length < 2) return false;
  if (args.length === 1 && (args[0].type === 'null' || args[0].integer !== undefined)) return true;
  return hasScalarOverload(methods, args, scopes);
}

function unrankedInvocation(
  typeArguments?: readonly string[],
): ReceiverMemberResolution | undefined {
  // The shared ranker cannot distinguish method type arities.
  if (!typeArguments) return undefined;
  return {
    kind: 'unknown',
    detail: 'csharp-explicit-method-type-arguments',
    candidateIds: [],
    candidateSetComplete: false,
  };
}

function missingInstance(
  receiver: string,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): boolean {
  return (receiver === 'this' || receiver === 'base') && !hasEnclosingInstance(site, scopes);
}

/** An indexed element can expose a base overload or a callable field even
 * when no extension method has this name. */
function isIndexedInvocation(site: ReferenceSite): boolean {
  const chain = site.receiverChain;
  return !!chain && decodeReceiverChain(chain)?.steps.at(-1)?.kind === 'index';
}

export function resolveCsharpExtensionMember(
  ownerDef: SymbolDefinition,
  memberName: string,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
  literalRejection?: ReceiverMemberResolution,
): ReceiverMemberResolution | undefined {
  const receiver = site.explicitReceiver;
  if (!receiver) return undefined;
  if (missingInstance(receiver.name, site, scopes))
    return { kind: 'inapplicable', candidateIds: [], detail: 'csharp-instance-unavailable' };
  if (!isInstanceReceiverCall(ownerDef, site, scopes))
    return (
      literalRejection ??
      namedStaticMethod(ownerDef, site, scopes, model) ??
      ordinaryMemberCall(ownerDef, memberName, site, scopes, model)
    );
  return resolveInstanceInvocation(
    ownerDef,
    receiver.name,
    memberName,
    site,
    scopes,
    model,
    literalRejection,
  );
}

function resolveInstanceInvocation(
  ownerDef: SymbolDefinition,
  receiverName: string,
  memberName: string,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
  literalRejection?: ReceiverMemberResolution,
): ReceiverMemberResolution | undefined {
  const candidates = extensionTable(scopes).get(memberName);
  // A definitive literal rejection rules out another ordinary lookup. The
  // same argument can still be accepted by an in-scope extension method.
  if (literalRejection && !candidates) return literalRejection;
  const path = scopes.scopeTree.getScope(site.inScope)?.filePath;
  const args = path ? extensionArguments(scopes, path, site) : undefined;
  const typeArguments = invocationTypeArguments(scopes, site);
  const onlyEvents =
    !isIndexedInvocation(site) &&
    !candidates &&
    !typeArguments &&
    !needsArgumentRanking(args, ownerDef, memberName, model, scopes);
  if (onlyEvents && !hasInvocationEvent(scopes, memberName))
    return ordinaryMemberCall(ownerDef, memberName, site, scopes, model);
  if (!path || !args) return literalRejection ?? unrankedInvocation(typeArguments);
  const hierarchy = invocationHierarchy(ownerDef, scopes);
  const actual = actualArguments(args, site.inScope, scopes);
  const ordinary = literalRejection
    ? undefined
    : lookupInvocationMember({
        site,
        scopes,
        model,
        hierarchy,
        args: actual,
        onlyEvents,
        acceptsMethod: (member) => acceptsInstanceCall(member, site, args, scopes),
      });
  if (ordinary && ordinary !== 'method-group') return ordinary;
  if (ordinary === 'method-group' || !candidates)
    return (
      unrankedInvocation(typeArguments) ??
      ordinaryMemberCall(ownerDef, memberName, site, scopes, model)
    );
  const ref = findReceiverTypeBinding(site.inScope, receiverName, scopes);
  const spelling = ref?.declaredSpelling ?? ref?.rawName;
  if (isProjectedCollectionReceiver(site, ownerDef, ref?.declaredSpelling)) return undefined;
  const call: CallEvidence = {
    args: actual,
    argumentShapes: site.argumentTypeClasses,
    typeArguments,
    scope: site.inScope,
    path,
    owner: ownerDef,
    spelling,
    writableReceiver:
      !site.receiverChain &&
      bindingStorage(ref, receiverName, path, scopes, site.nameRange) === 'writable',
    ranks: supertypeKeys(hierarchy, scopes),
    scopes,
  };
  const extension = lookupExtensionCandidates(candidates, call);
  if (extension.kind === 'inapplicable' && !typeArguments)
    return (
      literalRejection ?? ordinaryMemberCall(ownerDef, memberName, site, scopes, model) ?? extension
    );
  return extension;
}
