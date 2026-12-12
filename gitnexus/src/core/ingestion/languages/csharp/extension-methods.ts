/** Receiver-style extension invocation (C# §12.8.10.3). An applicable
 * instance member takes precedence. Search namespace declarations and imports
 * one tier at a time; when eligibility or overload preference is uncertain,
 * leave the call unresolved. */
import type { ReferenceSite, ScopeId, SymbolDefinition, ParameterTypeClass } from 'gitnexus-shared';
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
} from '../../scope-resolution/scope/walkers.js';
import { csharpArityCompatibility } from './arity.js';
import { arrayBaseRank, arrayCollectionType, arrayConversion } from './array-conversions.js';
import { conversionType } from './conversion-type.js';

import {
  extensionArguments,
  extensionLookupTiers,
  hasInvocationEvent,
  invocationFacts,
  invocationTypeArguments,
  signatureOf,
  valueTypeOf,
  writableParameter,
  type ExtensionArgument,
  type ExtensionSignature,
} from './extension-facts.js';
import {
  actualArguments,
  genericArguments,
  literalRulesOut,
  matchExtensionArguments,
  type Fit,
} from './extension-applicability.js';
import { invocationHierarchy, type InvocationHierarchy } from './invocation-hierarchy.js';
import {
  hasScalarOverload,
  lookupInvocationMember,
  namedStaticMethod,
} from './invocation-members.js';
/** After exact overload matching, keep only conversions supported by the
 * previous exact-type evidence. A float literal used to be captured as double.
 * Other newly refined numeric literals cannot recover an applicable int or
 * double parameter. In particular a workspace type can define a conversion
 * that beats a built-in widening. With no proven match the shared pass ties. */
export function csharpConversionRank(
  argType: string,
  paramType: string,
  literal?: ParameterTypeClass,
): number {
  if (literal?.cv === 'const') {
    return literal.base === 'float' && paramType === 'double' ? 1 : Infinity;
  }
  return argType === paramType ? 0 : Infinity;
}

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

/** A framework primitive has no source owner. Numeric widening is an argument
 * conversion, but cannot make a differently typed extension receiver applicable. */
export const selectCsharpExtensionReceiver: NonNullable<
  ScopeResolver['selectReceiverTypeOwner']
> = (ref, site, scopes) => {
  const actual = ref.declaredSpelling ?? ref.rawName;
  if (site.kind !== 'call' || !isCsharpReservedTypeKeyword(actual)) return undefined;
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

/** Whether the literals can fill the instance method's parameters. */
function literalsFit(
  member: SymbolDefinition,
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
    return parameter !== undefined && literalRulesOut(argument, parameter);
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
  return literalsFit(member, args, scopes);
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
}
interface RankedCandidate {
  def: SymbolDefinition;
  receiver: number;
  receiverDefinition?: SymbolDefinition;
  arrayReceiver?: ExtensionCandidate;
  types: readonly string[];
  fit: Fit;
}

function constructedReceiverFit(formal: string, actual?: string): Fit {
  if (!formal.includes('<')) return 'yes';
  if (!actual?.includes('<')) return 'unknown';
  const args = (type: string) => type.slice(type.indexOf('<')).replace(/\s/gu, '');
  // Only keywords have scope-independent identity. A substituted generic base
  // or an alias in either scope needs more evidence.
  const a = args(actual);
  const b = args(formal);
  const builtinArgs =
    /^<(?:bool|byte|sbyte|short|ushort|int|uint|long|ulong|float|double|decimal|char|string|object)>$/u;
  if (!builtinArgs.test(a) || !builtinArgs.test(b)) return 'unknown';
  return a === b ? 'yes' : 'no';
}

function valueReceiverFit(formal: string, actual?: string): Fit {
  if (!actual) return 'unknown';
  if (formal.endsWith('?') !== actual.endsWith('?')) return 'no';
  return constructedReceiverFit(formal, actual);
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
  if (rank === 0 && value) return { fit: valueReceiverFit(candidate.spelling, spelling), rank };
  const fit = constructedReceiverFit(candidate.spelling, rank === 0 ? spelling : undefined);
  return { fit, rank };
}

interface CallEvidence {
  args: readonly ExtensionArgument[];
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
  if (signature.privateMember && !insideOwner(def, call)) return undefined;
  const receiver = receiverMatch(candidate, call);
  if (receiver.fit === 'no') return undefined;
  const generic = genericArguments(def, signature, call.args, call.typeArguments);
  if (generic.fit === 'no') return undefined;
  const { fit, types } = matchExtensionArguments(call.args, generic.params, {
    caller: call.scope,
    declaration: candidate.scope,
    scopes: call.scopes,
  });
  if (fit === 'no') return undefined;
  const eligible = receiver.fit === 'yes' && fit === 'yes' && generic.fit === 'yes';
  return {
    def,
    types,
    receiver: receiver.rank,
    receiverDefinition: candidate.receiverDefinition,
    arrayReceiver: call.owner ? undefined : candidate,
    fit: eligible ? 'yes' : 'unknown',
  };
}

function insideOwner(def: SymbolDefinition, call: CallEvidence): boolean {
  const owner = findEnclosingClassDef(call.scope, call.scopes);
  const declaringOwner = def.ownerId && call.scopes.defs.get(def.ownerId);
  const here = owner && typeKey(owner);
  const there = declaringOwner && typeKey(declaringOwner);
  return !!here && !!there && (here === there || here.startsWith(there + '.'));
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
  if (to === 'System.Collections.IEnumerable') return 'better';
  if (from === 'System.Collections.IList' && to === 'System.Collections.ICollection')
    return 'better';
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
    if (csharpConversionRank(arg.type, x) >= csharpConversionRank(arg.type, y)) return false;
    improved = true;
  }
  return improved;
}

function pickBetterConversion(
  applicable: readonly RankedCandidate[],
  call: CallEvidence,
): ReceiverMemberResolution {
  const winner = applicable.find(
    (a) =>
      a.fit === 'yes' &&
      applicable.every((b) => a === b || (b.fit === 'yes' && better(a, b, call.args, call.scopes))),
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

const parameterlessArrayMembers = new Set([
  'ToString',
  'GetHashCode',
  'GetType',
  'Clone',
  'GetEnumerator',
  'Initialize',
]);

function arrayIndexArgument(arg: ExtensionArgument): boolean {
  return !literalRulesOut(arg, 'int') || !literalRulesOut(arg, 'long');
}

/** GetValue and SetValue take one to three scalar indices or a params
 * array of indices. Named calls may put the value after the indices. */
function arrayValueMember(args: readonly ExtensionArgument[], set: boolean): boolean {
  if (args.some((arg) => arg.mode) || (set && !args.length)) return false;
  const namedValue = args.findIndex((arg) => arg.name === 'value');
  const value = Math.max(0, namedValue);
  if (set && args[value].name && args[value].name !== 'value') return false;
  const indices = set ? args.filter((_, i) => i !== value) : args;
  if (indices.length === 1) {
    const arg = indices[0];
    const array = ['int[]', 'long[]', 'null', 'default', ''].includes(arg.type);
    if (arg.name === 'indices') return array;
    if (!arg.name && array) return true;
    return (!arg.name || arg.name === 'index') && arrayIndexArgument(arg);
  }
  const names = new Set(['index1', 'index2']);
  if (indices.length === 3) names.add('index3');
  return indices.every(
    (arg) => (!arg.name || (indices.length <= 3 && names.has(arg.name))) && arrayIndexArgument(arg),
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
  const def = conversionType(caller, name, scopes, false);
  if (!def) return true;
  const hierarchy = invocationHierarchy(def, scopes);
  return (
    hierarchy.incomplete ||
    hierarchy.levels.some((level) =>
      level.some((part) => invocationFacts(part, scopes)?.hasImplicitConversion),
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
  return arrayIndexArgument(index) && possibleCopyDestination(array.type, caller, scopes);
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
    return arrayValueMember(args, name === 'SetValue');
  if (name === 'CopyTo') return arrayCopyMember(args, caller, scopes);
  if (args.length === 0) return parameterlessArrayMembers.has(name);
  if (args.length !== 1 || args[0].mode) return false;
  const argument = args[0];
  if (name === 'Equals') return !argument.name || argument.name === 'obj';
  if (argument.name && argument.name !== 'dimension') return false;
  return (
    ['GetLength', 'GetLongLength', 'GetLowerBound', 'GetUpperBound'].includes(name) &&
    !literalRulesOut(argument, 'int')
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
  if (args.some((arg) => arg.name)) return true;
  const methods = model.methods.lookupAllByOwner(owner.nodeId, name);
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

export function resolveCsharpExtensionMember(
  ownerDef: SymbolDefinition,
  memberName: string,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): ReceiverMemberResolution | undefined {
  const receiver = site.explicitReceiver;
  if (!receiver) return undefined;
  if (!isInstanceReceiverCall(ownerDef, site, scopes))
    return namedStaticMethod(ownerDef, site, scopes, model);
  const candidates = extensionTable(scopes).get(memberName);
  const path = scopes.scopeTree.getScope(site.inScope)?.filePath;
  if (!path) return undefined;
  const args = extensionArguments(scopes, path, site);
  if (!args) return undefined;
  const typeArguments = invocationTypeArguments(scopes, site);
  const onlyEvents =
    !candidates &&
    !typeArguments &&
    !needsArgumentRanking(args, ownerDef, memberName, model, scopes);
  if (onlyEvents && !hasInvocationEvent(scopes, memberName)) return undefined;
  const hierarchy = invocationHierarchy(ownerDef, scopes);
  const actual = actualArguments(args, site.inScope, scopes);
  const ordinary = lookupInvocationMember({
    site,
    scopes,
    model,
    hierarchy,
    args: actual,
    onlyEvents,
    acceptsMethod: (member) => acceptsInstanceCall(member, site, args, scopes),
  });
  if (ordinary && ordinary !== 'method-group') return ordinary;
  if (ordinary === 'method-group' || !candidates) return unrankedInvocation(typeArguments);
  const ref = findReceiverTypeBinding(site.inScope, receiver.name, scopes);
  const spelling = ref?.declaredSpelling ?? ref?.rawName;
  // Some type bindings project a collection to its element for chain lookup.
  // That projection cannot supply an extension receiver for the collection itself.
  if (!site.receiverChain && spelling && ref?.declaredSpelling) {
    const written = extensionReceiverTypeName('this ' + spelling);
    if (written !== simpleName(ownerDef)) return undefined;
  }
  const call: CallEvidence = {
    args: actual,
    typeArguments,
    scope: site.inScope,
    path,
    owner: ownerDef,
    spelling,
    writableReceiver: !site.receiverChain && writableParameter(ref, path, scopes),
    ranks: supertypeKeys(hierarchy, scopes),
    scopes,
  };
  return lookupExtensionCandidates(candidates, call);
}
