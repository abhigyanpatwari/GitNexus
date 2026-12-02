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
 *      ancestor declares a member by that name whose arity accepts the call,
 *      this hook declines and the shared lookup runs unchanged.
 *   2. Candidates are extension methods by that name whose `this` parameter
 *      names the receiver type or one of its base classes (by simple name), whose
 *      arity accepts the call plus the receiver argument, and whose declaring
 *      namespace is visible at the call (the caller's own or an enclosing
 *      namespace, or one imported by `using` — the same
 *      `accessibleNamespacesByScope` gate the namespace-sibling channel uses).
 *   3. Better conversion: a candidate wins only when its `this` type converts
 *      to every other applicable candidate's `this` type (`this Order` beats
 *      `this Entity` for an `Order` receiver). Two candidates on the same type
 *      are reported ambiguous, mirroring CS0121, so no guessed edge is written.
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
import { csharpArityCompatibility } from './arity.js';

const THIS_PARAMETER = /^this\s+/u;

interface ExtensionCandidate {
  readonly def: SymbolDefinition;
  /** Simple name of the `this` parameter's type (`Order` for `this Order?`). */
  readonly receiverType: string;
  /** Namespace declaring the extension class; `''` for the global namespace. */
  readonly namespace: string;
}

type ExtensionTable = ReadonlyMap<string, readonly ExtensionCandidate[]>;

const tables = new WeakMap<ScopeResolutionIndexes, ExtensionTable>();

/** Simple type name of a parameter spelling: drops `this`, qualification,
 *  generic arguments, nullability and array ranks. `undefined` for a generic
 *  type parameter we cannot match by name. */
export function extensionReceiverTypeName(parameterType: string): string | undefined {
  if (!THIS_PARAMETER.test(parameterType)) return undefined;
  let type = parameterType.replace(THIS_PARAMETER, '').trim();
  type = type.replace(/^global\s*::\s*/u, '');
  const generic = type.indexOf('<');
  if (generic >= 0) type = type.slice(0, generic);
  type = type.replace(/[?\s]|\[[,\s]*\]/gu, '');
  const simple = type.split('.').at(-1);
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

/** The table entry for `def` when it is an extension method we can match by
 *  name, else `undefined`. */
function toCandidate(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): { readonly name: string; readonly candidate: ExtensionCandidate } | undefined {
  if (def.type !== 'Method') return undefined;
  const first = def.parameterTypes?.[0];
  const receiverType = first === undefined ? undefined : extensionReceiverTypeName(first);
  if (receiverType === undefined) return undefined;
  // `this T source` on a generic method binds any receiver; matching `T` by
  // name would invent edges, so generic receivers stay with the shared path.
  if (def.typeParameters?.some((parameter) => parameter.name === receiverType)) return undefined;
  const name = simpleName(def);
  // C# only allows extension methods in non-nested static classes; an owner
  // is required to know the declaring namespace.
  const owner = def.ownerId === undefined ? undefined : scopes.defs.get(def.ownerId);
  if (name === undefined || owner === undefined) return undefined;
  return { name, candidate: { def, receiverType, namespace: namespaceOfClass(owner) } };
}

function buildTable(scopes: ScopeResolutionIndexes): ExtensionTable {
  const table = new Map<string, ExtensionCandidate[]>();
  for (const def of scopes.defs.byId.values()) {
    const entry = toCandidate(def, scopes);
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

/** Simple names of the types the receiver converts to by an implicit
 *  reference conversion along its base-class chain (itself first), each
 *  mapped to the names of ITS base classes so candidate `this` types can be
 *  compared. Implemented interfaces are not in `mroFor` for C# (they are
 *  IMPLEMENTS edges, not EXTENDS), so `this IFoo` extensions are not matched. */
function supertypeNames(
  defId: string,
  scopes: ScopeResolutionIndexes,
): ReadonlyMap<string, ReadonlySet<string>> {
  const names: string[] = [];
  for (const id of [defId, ...scopes.methodDispatch.mroFor(defId)]) {
    const def = scopes.defs.get(id);
    const name = def === undefined ? undefined : simpleName(def);
    if (name !== undefined) names.push(name);
  }
  const result = new Map<string, ReadonlySet<string>>();
  names.forEach((name, index) => {
    if (!result.has(name)) result.set(name, new Set(names.slice(index + 1)));
  });
  return result;
}

function acceptsCall(def: SymbolDefinition, arity: number | undefined, shift: number): boolean {
  if (arity === undefined) return true;
  return csharpArityCompatibility(def, { arity: arity + shift }) !== 'incompatible';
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
 *  lookup finds nothing applicable on the receiver type or its bases. */
function hasApplicableInstanceMember(
  ownerDef: SymbolDefinition,
  memberName: string,
  arity: number | undefined,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): boolean {
  const chain = [ownerDef.nodeId, ...scopes.methodDispatch.mroFor(ownerDef.nodeId)];
  return chain.some(
    (ownerId) =>
      model.methods
        .lookupAllByOwner(ownerId, memberName)
        .some((member) => acceptsCall(member, arity, 0)) ||
      model.fields.lookupFieldByOwner(ownerId, memberName) !== undefined,
  );
}

/** Candidates whose `this` type is the receiver type or a base class, whose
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
      supertypes.has(candidate.receiverType) &&
      // A namespace is in scope only when the namespace-sibling hook says so.
      // Without that record only global-namespace extensions are accepted.
      (candidate.namespace === '' || visible?.has(candidate.namespace) === true) &&
      acceptsCall(candidate.def, site.arity, 1),
  );
}

/** Better conversion: a candidate wins only when its `this` type converts to
 *  every other candidate's `this` type (`Order` beats `Entity`). Otherwise,
 *  or with two candidates on one type, the call is ambiguous, as the compiler
 *  reports (CS0121), and no edge is guessed. */
function pickBetterConversion(
  applicable: readonly ExtensionCandidate[],
  supertypes: ReadonlyMap<string, ReadonlySet<string>>,
): ReceiverMemberResolution | undefined {
  const types = [...new Set(applicable.map((candidate) => candidate.receiverType))];
  const mostSpecific = types.filter((type) =>
    types.every((other) => other === type || supertypes.get(type)?.has(other) === true),
  );
  const best =
    mostSpecific.length === 1
      ? applicable.filter((candidate) => candidate.receiverType === mostSpecific[0])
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
  if (hasApplicableInstanceMember(ownerDef, memberName, site.arity, scopes, model)) {
    return undefined;
  }
  const supertypes = supertypeNames(ownerDef.nodeId, scopes);
  return pickBetterConversion(
    applicableCandidates(candidates, supertypes, site, scopes),
    supertypes,
  );
}
