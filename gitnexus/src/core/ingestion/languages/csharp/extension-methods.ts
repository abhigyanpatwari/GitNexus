/**
 * C# extension-method dispatch for receiver-bound calls.
 *
 * `order.WithTax(0.18m)` where `WithTax` is declared as
 * `public static decimal WithTax(this Order order, decimal rate)` in a static
 * class compiles to `OrderExtensions.WithTax(order, 0.18m)`. The shared
 * receiver pass looks `WithTax` up on `Order` and its ancestors only, so the
 * call produced no CALLS edge and `impact` on the extension method missed every
 * caller that used instance syntax — the normal way extension methods are
 * called.
 *
 * The method extractor already keeps the `this` modifier on the first
 * parameter type (`parameterTypes: ['this Order', 'decimal']`), so no extra
 * capture is needed: an extension method is a Method whose first parameter
 * type starts with `this `.
 *
 * Lookup follows C# §12.8.10.3 (extension method invocations) in the subset
 * this index can decide:
 *
 *   1. An applicable instance member wins. If the receiver type or any
 *      ancestor declares a member by that name whose arity accepts the call
 *      and whose parameters no literal argument rules out (`Tag(string)`
 *      does not hide `Tag(this Order, int)` for `order.Tag(7)`), this hook
 *      declines and the shared lookup runs unchanged.
 *   2. Candidates are extension methods by that name whose `this` parameter
 *      names the receiver type or one of its base classes (by simple name), whose
 *      arity accepts the call plus the receiver argument, and whose declaring
 *      namespace is visible at the call (the caller's own or an enclosing
 *      namespace, or one imported by `using` — the same
 *      `accessibleNamespacesByScope` gate the namespace-sibling channel uses).
 *   3. Better conversion: a candidate wins only when its `this` type converts
 *      to every other applicable candidate's `this` type (`this Order` beats
 *      `this Entity` for an `Order` receiver). Known argument types narrow
 *      same-arity overloads first, as for instance methods. Candidates still
 *      tied on the same type are reported ambiguous, mirroring CS0121, so no
 *      guessed edge is written.
 *
 * Not handled here, all keeping the shared behavior (no edge):
 *   - receivers whose type is not declared in the workspace (`"text".Shout()`,
 *     `services.AddFoo()` on `IServiceCollection`);
 *   - `this IFoo` extensions reached through an implemented interface, which
 *     the C# method-dispatch index does not record;
 *   - generic `this T` parameters;
 *   - extension classes brought in only by `using static`.
 */

import type { ReferenceSite, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { ReceiverMemberResolution } from '../../scope-resolution/contract/scope-resolver.js';
import { narrowOverloadCandidates } from '../../scope-resolution/passes/overload-narrowing.js';
import { findClassBindingInScope } from '../../scope-resolution/scope/walkers.js';
import { csharpArityCompatibility } from './arity.js';

const THIS_PARAMETER = /^this\s+/u;

interface ExtensionCandidate {
  readonly def: SymbolDefinition;
  /** Simple name of the `this` parameter's type (`Order` for `this Order?`). */
  readonly receiverType: string;
  /** Node id of the class the `this` type resolves to from the extension's
   *  own scope, so same-named types in other namespaces never match. */
  readonly receiverTypeId: string;
  /** Namespace declaring the extension class; `''` for the global namespace. */
  readonly namespace: string;
}

type ExtensionTable = ReadonlyMap<string, readonly ExtensionCandidate[]>;

const tables = new WeakMap<ScopeResolutionIndexes, ExtensionTable>();

/** The `this` parameter's type as written, without `this`, `global::`,
 *  generic arguments, nullability or array ranks (`Shop.Models.Order` for
 *  `this global::Shop.Models.Order?`). `undefined` when it is not a `this`
 *  parameter. */
function extensionReceiverTypeSpelling(parameterType: string): string | undefined {
  if (!THIS_PARAMETER.test(parameterType)) return undefined;
  let type = parameterType.replace(THIS_PARAMETER, '').trim();
  type = type.replace(/^global\s*::\s*/u, '');
  const generic = type.indexOf('<');
  if (generic >= 0) type = type.slice(0, generic);
  type = type.replace(/[?\s]|\[[,\s]*\]/gu, '');
  return type.length > 0 ? type : undefined;
}

/** Simple type name of a parameter spelling: drops `this`, qualification,
 *  generic arguments, nullability and array ranks. */
export function extensionReceiverTypeName(parameterType: string): string | undefined {
  const simple = extensionReceiverTypeSpelling(parameterType)?.split('.').at(-1);
  return simple !== undefined && simple.length > 0 ? simple : undefined;
}

function simpleName(def: SymbolDefinition): string | undefined {
  return def.qualifiedName?.split('.').at(-1);
}

function namespaceOfClass(owner: SymbolDefinition): string {
  if (owner.namespacePrefix !== undefined) return owner.namespacePrefix;
  // Without the sidecar, a qualified name `A.B.Ext` names its namespace `A.B`.
  const q = owner.qualifiedName ?? '';
  const dot = q.lastIndexOf('.');
  return dot > 0 ? q.slice(0, dot) : '';
}

/** The class a `this` type spelling names, resolved from the scope that
 *  declares the extension method (its usings and enclosing namespaces). A
 *  qualified spelling is looked up by its full name. `undefined` when the
 *  type is not declared in the workspace or the name is ambiguous. */
function resolveReceiverTypeId(
  spelling: string,
  declaringScope: ScopeId,
  scopes: ScopeResolutionIndexes,
): string | undefined {
  if (spelling.includes('.')) {
    const ids = scopes.qualifiedNames.get(spelling);
    return ids.length === 1 ? ids[0] : undefined;
  }
  return findClassBindingInScope(declaringScope, spelling, scopes)?.nodeId;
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

/** The table entry for `def` when it is an extension method whose `this`
 *  type resolves to a workspace class, else `undefined`. */
function toCandidate(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
  declaringScopes: ReadonlyMap<string, ScopeId>,
): { readonly name: string; readonly candidate: ExtensionCandidate } | undefined {
  if (def.type !== 'Method') return undefined;
  const first = def.parameterTypes?.[0];
  const spelling = first === undefined ? undefined : extensionReceiverTypeSpelling(first);
  const receiverType = spelling?.split('.').at(-1);
  if (spelling === undefined || receiverType === undefined) return undefined;
  // `this T source` on a generic method binds any receiver; matching `T` by
  // name would invent edges, so generic receivers stay with the shared path.
  if (def.typeParameters?.some((parameter) => parameter.name === receiverType)) return undefined;
  const name = simpleName(def);
  // C# only allows extension methods in non-nested static classes; an owner
  // is required to know the declaring namespace.
  const owner = def.ownerId === undefined ? undefined : scopes.defs.get(def.ownerId);
  const declaringScope = declaringScopes.get(def.nodeId);
  if (name === undefined || owner === undefined || declaringScope === undefined) return undefined;
  const receiverTypeId = resolveReceiverTypeId(spelling, declaringScope, scopes);
  if (receiverTypeId === undefined) return undefined;
  return {
    name,
    candidate: { def, receiverType, receiverTypeId, namespace: namespaceOfClass(owner) },
  };
}

function buildTable(scopes: ScopeResolutionIndexes): ExtensionTable {
  const table = new Map<string, ExtensionCandidate[]>();
  const declaringScopes = owningScopes(scopes);
  for (const def of scopes.defs.byId.values()) {
    const entry = toCandidate(def, scopes, declaringScopes);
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

/** Namespaces visible at `scopeId`, read from the nearest declaration scope
 *  the namespace-sibling hook annotated. `undefined` when none was recorded. */
function visibleNamespaces(
  scopeId: ScopeId,
  scopes: ScopeResolutionIndexes,
): ReadonlySet<string> | undefined {
  const visited = new Set<ScopeId>();
  let current: ScopeId | null = scopeId;
  while (current !== null && !visited.has(current)) {
    visited.add(current);
    const names = scopes.accessibleNamespacesByScope.get(current);
    if (names !== undefined) return new Set(names);
    current = scopes.scopeTree.getScope(current)?.parent ?? null;
  }
  return undefined;
}

/** Node ids of the types the receiver converts to by an implicit reference
 *  conversion along its base-class chain (itself first), each mapped to the
 *  ids of ITS base classes so candidate `this` types can be compared.
 *  Implemented interfaces are not in `mroFor` for C# (they are IMPLEMENTS
 *  edges, not EXTENDS), so `this IFoo` extensions are not matched. */
function supertypeIds(
  defId: string,
  scopes: ScopeResolutionIndexes,
): ReadonlyMap<string, ReadonlySet<string>> {
  const ids = [defId, ...scopes.methodDispatch.mroFor(defId)];
  const result = new Map<string, ReadonlySet<string>>();
  ids.forEach((id, index) => {
    if (!result.has(id)) result.set(id, new Set(ids.slice(index + 1)));
  });
  return result;
}

function acceptsCall(def: SymbolDefinition, arity: number | undefined, shift: number): boolean {
  if (arity === undefined) return true;
  return csharpArityCompatibility(def, { arity: arity + shift }) !== 'incompatible';
}

/** Built-in parameter types each literal argument type converts to
 *  implicitly (C# §10.2.3, §10.2.11). An integer literal may be any
 *  integral or real type (constant conversions and suffixes), so it only
 *  rules out `bool`, `string` and `char`. `double` is left out: the
 *  capture labels `0.18m` and `1f` as `double` too. */
const INTEGER_TARGETS = ['sbyte', 'byte', 'short', 'ushort', 'int', 'uint', 'long', 'ulong'];
const REAL_TARGETS = ['float', 'double', 'decimal'];
const LITERAL_TARGETS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['int', new Set([...INTEGER_TARGETS, 'nint', 'nuint', ...REAL_TARGETS])],
  [
    'char',
    new Set(['char', 'ushort', 'int', 'uint', 'long', 'ulong', 'nint', 'nuint', ...REAL_TARGETS]),
  ],
  ['bool', new Set(['bool'])],
  ['string', new Set(['string'])],
]);
const PREDEFINED_PARAMETER_TYPES: ReadonlySet<string> = new Set([
  ...INTEGER_TARGETS,
  ...REAL_TARGETS,
  'nint',
  'nuint',
  'char',
  'bool',
  'string',
]);

/** Whether a known literal argument type provably cannot convert to a
 *  built-in parameter type (`7` to `string`). Anything else, including
 *  `object`, interfaces, workspace types and `ref`/`params` slots, is
 *  treated as possibly applicable. */
function literalRulesOut(argumentType: string, parameterType: string): boolean {
  const targets = LITERAL_TARGETS.get(argumentType);
  if (targets === undefined) return false;
  // `int?` accepts an `int` argument like `int` does.
  const parameter = parameterType.trim().replace(/\?$/u, '');
  return PREDEFINED_PARAMETER_TYPES.has(parameter) && !targets.has(parameter);
}

/** Whether `member` accepts the call: arity first, then no argument whose
 *  literal type rules out its parameter. */
function acceptsInstanceCall(member: SymbolDefinition, site: ReferenceSite): boolean {
  if (!acceptsCall(member, site.arity, 0)) return false;
  const parameters = member.parameterTypes;
  const argumentTypes = site.argumentTypes;
  if (parameters === undefined || argumentTypes === undefined) return true;
  return !argumentTypes.some((argumentType, index) => {
    const parameter = parameters[index];
    return parameter !== undefined && literalRulesOut(argumentType, parameter);
  });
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

/** C# §12.8.10.3: extension invocation is tried only when ordinary member
 *  lookup finds nothing applicable on the receiver type or its bases. A
 *  method counts as applicable unless its arity or a literal argument type
 *  rules it out (`Tag(string)` for `order.Tag(7)`). */
function hasApplicableInstanceMember(
  ownerDef: SymbolDefinition,
  memberName: string,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): boolean {
  const chain = [ownerDef.nodeId, ...scopes.methodDispatch.mroFor(ownerDef.nodeId)];
  return chain.some(
    (ownerId) =>
      model.methods
        .lookupAllByOwner(ownerId, memberName)
        .some((member) => acceptsInstanceCall(member, site)) ||
      model.fields.lookupFieldByOwner(ownerId, memberName) !== undefined,
  );
}

/** Candidates whose `this` type resolves to the receiver's class or a base
 *  class (by declaration, not by name), whose
 *  namespace is visible at the call, and whose arity accepts the call plus
 *  the receiver as first argument. */
function applicableCandidates(
  candidates: readonly ExtensionCandidate[],
  supertypes: ReadonlyMap<string, ReadonlySet<string>>,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): ExtensionCandidate[] {
  const visible = visibleNamespaces(site.inScope, scopes);
  return candidates.filter(
    (candidate) =>
      supertypes.has(candidate.receiverTypeId) &&
      // A namespace is in scope only when the namespace-sibling hook says so.
      // Without that record only global-namespace extensions are accepted.
      (candidate.namespace === '' || visible?.has(candidate.namespace) === true) &&
      acceptsCall(candidate.def, site.arity, 1),
  );
}

/** Keep the candidates whose parameters match the call's known argument
 *  types, using the same narrowing as instance overloads (`Pad(this Order,
 *  int)` for `order.Pad(4)`). The receiver slot is left unknown: it was
 *  already matched by type. Without argument types every candidate stays. */
function narrowByArgumentTypes(
  applicable: readonly ExtensionCandidate[],
  site: ReferenceSite,
): readonly ExtensionCandidate[] {
  if (applicable.length < 2 || site.argumentTypes === undefined) return applicable;
  const arity = site.arity === undefined ? undefined : site.arity + 1;
  const kept = new Set(
    narrowOverloadCandidates(
      applicable.map((candidate) => candidate.def),
      arity,
      ['', ...site.argumentTypes],
    ),
  );
  const narrowed = applicable.filter((candidate) => kept.has(candidate.def));
  return narrowed.length > 0 ? narrowed : applicable;
}

/** Better conversion: a candidate wins only when its `this` type converts to
 *  every other candidate's `this` type (`Order` beats `Entity`). Otherwise,
 *  or with two candidates on one type, the call is ambiguous, as the compiler
 *  reports (CS0121), and no edge is guessed. */
function pickBetterConversion(
  applicable: readonly ExtensionCandidate[],
  supertypes: ReadonlyMap<string, ReadonlySet<string>>,
): ReceiverMemberResolution | undefined {
  const types = [...new Set(applicable.map((candidate) => candidate.receiverTypeId))];
  const mostSpecific = types.filter((type) =>
    types.every((other) => other === type || supertypes.get(type)?.has(other) === true),
  );
  const best =
    mostSpecific.length === 1
      ? applicable.filter((candidate) => candidate.receiverTypeId === mostSpecific[0])
      : applicable;
  const [only, ...rest] = best;
  if (only === undefined) return undefined;
  if (rest.length === 0) return { kind: 'resolved', definition: only.def };
  return {
    kind: 'ambiguous',
    candidateIds: best.map((candidate) => candidate.def.nodeId),
    detail: 'csharp-extension-method-ambiguous',
  };
}

/**
 * `ScopeResolver.resolveReceiverMember` for C#: resolve a call through an
 * extension method when the receiver type declares no applicable member.
 * Returns `undefined` to keep the shared lookup whenever the hook does not
 * apply.
 */
export function resolveCsharpExtensionMember(
  ownerDef: SymbolDefinition,
  memberName: string,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  // The shared pass may also hand over a static/instance side filter. Extension
  // methods are declared `static` but invoked on an instance, so that filter
  // does not apply to them and is deliberately not accepted here.
  model: SemanticModel,
): ReceiverMemberResolution | undefined {
  if (!isInstanceReceiverCall(ownerDef, site, scopes)) return undefined;
  const candidates = extensionTable(scopes).get(memberName);
  if (candidates === undefined || candidates.length === 0) return undefined;
  if (hasApplicableInstanceMember(ownerDef, memberName, site, scopes, model)) {
    return undefined;
  }
  const supertypes = supertypeIds(ownerDef.nodeId, scopes);
  return pickBetterConversion(
    narrowByArgumentTypes(applicableCandidates(candidates, supertypes, site, scopes), site),
    supertypes,
  );
}
