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
 *      names the receiver type or one of its base classes (resolved to a full
 *      name where the extension is declared, so `this Shop.Legacy.Order` never
 *      matches `Shop.Models.Order`, and partial parts are one type), whose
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

import type { ReferenceSite, Scope, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { ReceiverMemberResolution } from '../../scope-resolution/contract/scope-resolver.js';
import { narrowOverloadCandidates } from '../../scope-resolution/passes/overload-narrowing.js';
import { findClassBindingInScope, isClassLike } from '../../scope-resolution/scope/walkers.js';
import { csharpArityCompatibility } from './arity.js';
import { csharpSystemKeyword } from './identifiers.js';

const THIS_PARAMETER = /^this\s+/u;

interface ExtensionCandidate {
  readonly def: SymbolDefinition;
  /** Simple name of the `this` parameter's type (`Order` for `this Order?`). */
  readonly receiverType: string;
  /** Full name (namespace plus type name) of the class the `this` type
   *  resolves to from the extension's own scope, so same-named types in other
   *  namespaces never match and the parts of a partial class are one type. */
  readonly receiverTypeKey: string;
  /** Namespace declaring the extension class; `''` for the global namespace. */
  readonly namespace: string;
  /** Type arguments of a closed generic `this` type (`['int']` for
   *  `this Box<int>`); absent when the type is not generic or is open. */
  readonly receiverTypeArgs?: readonly string[];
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

/** Top-level type arguments of a spelling (`['int', 'List<string>']` for
 *  `Pair<int, List<string>>`), `undefined` when it has none. */
function typeArgumentsOf(spelling: string): string[] | undefined {
  const open = spelling.indexOf('<');
  if (open < 0) return undefined;
  const args: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < spelling.length; i++) {
    const ch = spelling[i];
    if (ch === '<') depth++;
    else if (ch === '>' && --depth === 0) {
      args.push(spelling.slice(start, i));
      return args.map(normalizeTypeArgument);
    } else if (ch === ',' && depth === 1) {
      args.push(spelling.slice(start, i));
      start = i + 1;
    }
  }
  return undefined;
}

// `System.Int32` and `int` are one type; qualification is dropped so a written
// `Shop.Order` and `Order` compare equal.
function normalizeTypeArgument(arg: string): string {
  return arg
    .replace(/\s+/gu, '')
    .replace(/global::/gu, '')
    .replace(
      /[\p{L}_][\p{L}\p{Nd}_]*(?:\.[\p{L}_][\p{L}\p{Nd}_]*)*/gu,
      (name) =>
        (csharpSystemKeyword(name) ?? csharpSystemKeyword('System.' + name) ?? name)
          .split('.')
          .at(-1) ?? name,
    );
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
function workspaceTypeKeys(scopes: ScopeResolutionIndexes): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const def of scopes.defs.byId.values()) {
    const key = isClassLike(def.type) ? typeKey(def) : undefined;
    if (key !== undefined) keys.add(key);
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
  typeKeys: ReadonlySet<string>,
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
  typeKeys: ReadonlySet<string>,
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

/** The table entry for `def` when it is an extension method whose `this`
 *  type resolves to a workspace class, else `undefined`. */
function toCandidate(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
  declaringScopes: ReadonlyMap<string, ScopeId>,
  typeKeys: ReadonlySet<string>,
): { readonly name: string; readonly candidate: ExtensionCandidate } | undefined {
  if (def.type !== 'Method') return undefined;
  // `parameterTypes` keeps only the simple name (`this Order` for
  // `this Shop.Legacy.Order`); the declared spelling keeps the namespace.
  const first = def.declaredParameterTypes?.[0] ?? def.parameterTypes?.[0];
  const spelling = first === undefined ? undefined : extensionReceiverTypeSpelling(first);
  const receiverType = spelling === undefined ? undefined : lastTypeSegment(spelling);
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
  const namespace = namespaceOfClass(owner);
  const receiverTypeKey = resolveReceiverTypeKey(
    spelling,
    declaringScope,
    namespace,
    scopes,
    typeKeys,
  );
  if (receiverTypeKey === undefined) return undefined;
  const typeArgs = typeArgumentsOf((first ?? '').replace(THIS_PARAMETER, ''));
  const typeParameters = new Set(def.typeParameters?.map((parameter) => parameter.name));
  const closed =
    typeArgs !== undefined &&
    !typeArgs.some((arg) =>
      arg.split(/[^\p{L}\p{Nd}_]+/u).some((part) => typeParameters.has(part)),
    );
  return {
    name,
    candidate: {
      def,
      receiverType,
      receiverTypeKey,
      namespace,
      ...(closed ? { receiverTypeArgs: typeArgs } : {}),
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

/** Full names of the types the receiver converts to by an implicit reference
 *  conversion along its base-class chain (itself first), each mapped to the
 *  full names of ITS base classes so candidate `this` types can be compared.
 *  Keyed by full name, so any part of a partial class stands for the type.
 *  Implemented interfaces are not in `mroFor` for C# (they are IMPLEMENTS
 *  edges, not EXTENDS), so `this IFoo` extensions are not matched. */
function supertypeKeys(
  ownerDef: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): ReadonlyMap<string, ReadonlySet<string>> {
  const keys = [
    ownerDef,
    ...scopes.methodDispatch.mroFor(ownerDef.nodeId).map((id) => scopes.defs.get(id)),
  ]
    .map((def) => (def === undefined ? undefined : typeKey(def)))
    .filter((key): key is string => key !== undefined);
  const result = new Map<string, ReadonlySet<string>>();
  keys.forEach((key, index) => {
    if (!result.has(key)) result.set(key, new Set(keys.slice(index + 1).filter((k) => k !== key)));
  });
  return result;
}

function acceptsCall(def: SymbolDefinition, arity: number | undefined, shift: number): boolean {
  if (arity === undefined) return true;
  return csharpArityCompatibility(def, { arity: arity + shift }) !== 'incompatible';
}

/** Built-in parameter types each literal argument type converts to
 *  implicitly (C# §10.2.3, §10.2.11). An unsuffixed integer literal may be
 *  any integral or real type (constant conversions), so it only rules out
 *  `bool`, `string` and `char`; a `u` or `l` suffix types it `uint`, `long`
 *  or `ulong` by suffix and value, which only widen. Real literals are typed by suffix: `float`
 *  widens to `double`, and neither converts to `decimal`. */
const INTEGER_TARGETS = ['sbyte', 'byte', 'short', 'ushort', 'int', 'uint', 'long', 'ulong'];
const REAL_TARGETS = ['float', 'double', 'decimal'];
const LITERAL_TARGETS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['int', new Set([...INTEGER_TARGETS, 'nint', 'nuint', ...REAL_TARGETS])],
  ['uint', new Set(['uint', 'long', 'ulong', 'nuint', ...REAL_TARGETS])],
  // A `long` constant converts to `ulong` when it is not negative (§10.2.11),
  // which a literal never is.
  ['long', new Set(['long', 'ulong', ...REAL_TARGETS])],
  ['ulong', new Set(['ulong', ...REAL_TARGETS])],
  [
    'char',
    new Set(['char', 'ushort', 'int', 'uint', 'long', 'ulong', 'nint', 'nuint', ...REAL_TARGETS]),
  ],
  ['float', new Set(['float', 'double'])],
  ['double', new Set(['double'])],
  ['decimal', new Set(['decimal'])],
  ['bool', new Set(['bool'])],
  ['string', new Set(['string'])],
  // `null` converts to a reference type or a nullable value type only.
  ['null', new Set(['string'])],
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
 *  `object`, interfaces, workspace types and `ref` slots, is treated as
 *  possibly applicable. */
function literalRulesOut(argumentType: string, parameterType: string): boolean {
  const targets = LITERAL_TARGETS.get(argumentType);
  if (targets === undefined) return false;
  const declared = parameterType.trim();
  const nullable = declared.endsWith('?');
  // `int?` accepts what `int` accepts, and `null` as well.
  if (nullable && argumentType === 'null') return false;
  const parameter = nullable ? declared.slice(0, -1) : declared;
  return PREDEFINED_PARAMETER_TYPES.has(parameter) && !targets.has(parameter);
}

/** Conversion cost of a known literal argument type to a parameter type, for
 *  overloads the exact-type filter rejected: 0 identical, 1 implicit numeric
 *  conversion that holds for every value, 2 any other possible parameter type
 *  (`object`, an interface, a workspace type, or a numeric type an `int`
 *  constant reaches only when its value fits), `Infinity` when a predefined
 *  parameter type provably cannot take the literal (`1.5f` to `decimal`). It
 *  only removes overloads the compiler would also reject. */
export function csharpConversionRank(argType: string, paramType: string): number {
  // Whether `null` fits depends on the parameter's nullability, which the
  // ranked type no longer carries (`int` for `int?`), so it rules nothing out.
  if (argType === 'null') return 2;
  const parameter = paramType.trim().replace(/\?$/u, '');
  if (argType === parameter) return 0;
  const targets = LITERAL_TARGETS.get(argType);
  if (targets === undefined || !PREDEFINED_PARAMETER_TYPES.has(parameter)) return 2;
  if (!targets.has(parameter)) return Number.POSITIVE_INFINITY;
  // Whether an `int` constant fits a narrower type depends on its value, which
  // is not known here, so it is never ranked above another possible overload.
  return argType === 'int' ? 2 : 1;
}

/** The parameter type the argument at `index` is checked against. A
 *  `params T[]` slot is stored as `T[]` plus a trailing `params` marker; it
 *  gives its element type `T`, because a literal never converts to an array,
 *  so only the expanded form can apply (C# §12.6.4.2). */
function parameterTypeAt(parameters: readonly string[], index: number): string | undefined {
  if (parameters.at(-1) !== 'params') return parameters[index];
  const paramsIndex = parameters.length - 2;
  if (index < paramsIndex) return parameters[index];
  const arrayType = parameters[paramsIndex];
  return arrayType?.endsWith('[]') === true ? arrayType.slice(0, -2) : undefined;
}

/** Whether no literal argument's type rules out the parameter it fills.
 *  `offset` skips the parameters before the first argument: the `this`
 *  parameter of an extension method. */
function literalsFit(member: SymbolDefinition, site: ReferenceSite, offset: number): boolean {
  // `parameterTypes` drops nullability (`int` for `int?`), which decides
  // whether `null` fits; the declared spelling keeps it.
  const parameters = member.declaredParameterTypes ?? member.parameterTypes;
  const argumentTypes = site.argumentTypes;
  if (parameters === undefined || argumentTypes === undefined) return true;
  return !argumentTypes.some((argumentType, index) => {
    const parameter = parameterTypeAt(parameters, index + offset);
    return parameter !== undefined && literalRulesOut(argumentType, parameter);
  });
}

/** Whether `member` accepts the call: arity first, then no argument whose
 *  literal type rules out its parameter. */
function acceptsInstanceCall(member: SymbolDefinition, site: ReferenceSite): boolean {
  return acceptsCall(member, site.arity, 0) && literalsFit(member, site, 0);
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

/** The scope that declares `member`, searched below its file's module scope. */
function declaringScope(
  member: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): Scope | undefined {
  const moduleScope = scopes.moduleScopes.get(member.filePath);
  const pending: ScopeId[] = moduleScope === undefined ? [] : [moduleScope];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    const scope = scopes.scopeTree.getScope(id);
    if (scope === undefined) continue;
    if (scope.ownedDefs.some((def) => def.nodeId === member.nodeId)) return scope;
    pending.push(...scopes.scopeTree.getChildren(scope.id));
  }
  return undefined;
}

/** Whether a field or property can be invoked like a method. Member lookup
 *  for an invocation drops non-invocable members (C# §12.5), so `int Rank`
 *  does not hide `Rank(this Order)` but a `Func<int> Rank` does. The capture
 *  binds a member's type only for named, generic, qualified and nullable
 *  spellings (`dynamic` included), so an unbound member has a predefined,
 *  array or tuple type and is not invocable. Unsafe function-pointer fields
 *  are not bound either and are treated the same way. */
function isInvocableField(
  field: SymbolDefinition,
  memberName: string,
  scopes: ScopeResolutionIndexes,
): boolean {
  const scope = declaringScope(field, scopes);
  return scope === undefined || scope.typeBindings.has(memberName);
}

/** C# §12.8.10.3: extension invocation is tried only when ordinary member
 *  lookup finds nothing applicable on the receiver type or its bases. A
 *  method counts as applicable unless its arity or a literal argument type
 *  rules it out (`Tag(string)` for `order.Tag(7)`); a field or property
 *  counts only when it is invocable. */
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
      model.fields
        .lookupAllByOwner(ownerId, memberName)
        .some((field) => isInvocableField(field, memberName, scopes)),
  );
}

/** Type arguments written on the receiver variable's declared type
 *  (`['string']` for `Box<string> b`), `undefined` when they are not known. */
function receiverTypeArgs(
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): string[] | undefined {
  const name = site.explicitReceiver?.name;
  if (name === undefined) return undefined;
  const visited = new Set<ScopeId>();
  for (let id: ScopeId | null = site.inScope; id !== null && !visited.has(id); ) {
    visited.add(id);
    const scope = scopes.scopeTree.getScope(id);
    const binding = scope?.typeBindings.get(name);
    if (binding !== undefined) return typeArgumentsOf(binding.declaredSpelling ?? binding.rawName);
    id = scope?.parent ?? null;
  }
  return undefined;
}

/** A closed `this Box<int>` takes only a receiver declared as that very
 *  instantiation. Through a base class, or with unknown arguments, it is
 *  declined rather than guessed. */
function typeArgumentsFit(
  candidate: ExtensionCandidate,
  receiverKey: string | undefined,
  receiverArgs: readonly string[] | undefined,
): boolean {
  const wanted = candidate.receiverTypeArgs;
  if (wanted === undefined) return true;
  return (
    candidate.receiverTypeKey === receiverKey &&
    receiverArgs !== undefined &&
    receiverArgs.length === wanted.length &&
    receiverArgs.every((arg, i) => arg === wanted[i])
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
  receiverKey: string | undefined,
): ExtensionCandidate[] {
  const visible = visibleNamespaces(site.inScope, scopes);
  const receiverArgs = candidates.some((candidate) => candidate.receiverTypeArgs !== undefined)
    ? receiverTypeArgs(site, scopes)
    : undefined;
  return candidates.filter(
    (candidate) =>
      supertypes.has(candidate.receiverTypeKey) &&
      typeArgumentsFit(candidate, receiverKey, receiverArgs) &&
      // A namespace is in scope only when the namespace-sibling hook says so.
      // Without that record only global-namespace extensions are accepted.
      (candidate.namespace === '' || visible?.has(candidate.namespace) === true) &&
      acceptsCall(candidate.def, site.arity, 1) &&
      // Without a conversion ranking, the overload narrowing below keeps
      // `Gauge(this Order, decimal)` for `1.5f`; the literal check drops it.
      literalsFit(candidate.def, site, 1),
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
  const types = [...new Set(applicable.map((candidate) => candidate.receiverTypeKey))];
  const mostSpecific = types.filter((type) =>
    types.every((other) => other === type || supertypes.get(type)?.has(other) === true),
  );
  const tied =
    mostSpecific.length === 1
      ? applicable.filter((candidate) => candidate.receiverTypeKey === mostSpecific[0])
      : applicable;
  // A non-generic method beats a generic one with the same parameters, so a
  // matched `this Box<int>` wins over `Solo<T>(this Box<T>)` (C# §12.6.4.3).
  const closed = tied.filter((candidate) => candidate.receiverTypeArgs !== undefined);
  const best = closed.length > 0 ? closed : tied;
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
  const supertypes = supertypeKeys(ownerDef, scopes);
  const applicable = applicableCandidates(candidates, supertypes, site, scopes, typeKey(ownerDef));
  return pickBetterConversion(narrowByArgumentTypes(applicable, site), supertypes);
}
