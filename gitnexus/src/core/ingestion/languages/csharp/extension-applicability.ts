import type { ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  findClassBindingInScope,
  findReceiverTypeBinding,
  isClassLike,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import {
  fieldStorageOf,
  writableParameter,
  type ExtensionArgument,
  type ExtensionParameter,
  type ExtensionSignature,
} from './extension-facts.js';

export interface NominalSegment {
  readonly name: string;
  readonly arity: number;
  readonly args?: readonly string[];
}

export interface ParsedNominalType {
  readonly rooted: boolean;
  readonly segments: readonly NominalSegment[];
}

export interface WorkspaceTypeIndex {
  readonly typeDefs: ReadonlyMap<string, readonly SymbolDefinition[]>;
  readonly partialGroups: ReadonlyMap<string, readonly SymbolDefinition[]>;
}

const typeIndexes = new WeakMap<ScopeResolutionIndexes, WorkspaceTypeIndex>();

/** Full dotted name of a class-like type: namespace prefix plus (possibly nested) name. */
export function typeKey(def: SymbolDefinition): string | undefined {
  const name = def.qualifiedName;
  if (name === undefined || name.length === 0) return undefined;
  const namespace = def.namespacePrefix ?? '';
  return namespace.length > 0 ? `${namespace}.${name}` : name;
}

export function partialGroupKey(def: SymbolDefinition): string | undefined {
  const key = typeKey(def);
  return key === undefined ? undefined : `${key}\`${def.typeParameters?.length ?? 0}`;
}

export function workspaceTypeIndex(scopes: ScopeResolutionIndexes): WorkspaceTypeIndex {
  const cached = typeIndexes.get(scopes);
  if (cached) return cached;
  const typeDefs = new Map<string, SymbolDefinition[]>();
  const partialGroups = new Map<string, SymbolDefinition[]>();
  for (const def of scopes.defs.byId.values()) {
    if (!isClassLike(def.type)) continue;
    const key = typeKey(def);
    if (key !== undefined) {
      const bucket = typeDefs.get(key);
      if (bucket === undefined) typeDefs.set(key, [def]);
      else bucket.push(def);
    }
    const gk = partialGroupKey(def);
    if (gk !== undefined) {
      const group = partialGroups.get(gk);
      if (group === undefined) partialGroups.set(gk, [def]);
      else group.push(def);
    }
  }
  const index = { typeDefs, partialGroups };
  typeIndexes.set(scopes, index);
  return index;
}

export function namespaceOfScope(scopeId: ScopeId, scopes: ScopeResolutionIndexes): string {
  const parts: string[] = [];
  const visited = new Set<ScopeId>();
  let current: ScopeId | null = scopeId;
  while (current !== null && !visited.has(current)) {
    visited.add(current);
    const scope = scopes.scopeTree.getScope(current);
    if (!scope) break;
    if (scope.kind === 'Namespace') {
      const nsDef = scope.ownedDefs.find((d) => d.type === 'Namespace');
      if (nsDef?.qualifiedName) parts.unshift(nsDef.qualifiedName);
    }
    current = scope.parent;
  }
  return parts.join('.');
}

function splitTopLevelCommas(text: string): string[] {
  const args: string[] = [];
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '<') angle++;
    else if (ch === '>' && angle > 0) angle--;
    else if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (ch === '[') bracket++;
    else if (ch === ']' && bracket > 0) bracket--;
    else if (ch === ',' && angle === 0 && paren === 0 && bracket === 0) {
      args.push(text.slice(start, i));
      start = i + 1;
    }
  }
  args.push(text.slice(start));
  return args;
}

/** Parse a nominal C# type spelling into dot-separated segments with generic arities
 *  (e.g. `Bag<int>.Hook` -> `[{ name: 'Bag', arity: 1, args: ['int'] }, { name: 'Hook', arity: 0 }]`). */
export function parseNominalType(raw: string): ParsedNominalType {
  const cleaned = raw.replace(/^global\s*::\s*/u, 'global::').replace(/[?\s]/gu, '');
  const rooted = cleaned.startsWith('global::');
  const body = rooted ? cleaned.slice('global::'.length) : cleaned;
  const rawSegments: string[] = [];
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '<') angle++;
    else if (ch === '>' && angle > 0) angle--;
    else if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (ch === '[') bracket++;
    else if (ch === ']' && bracket > 0) bracket--;
    else if (ch === '.' && angle === 0 && paren === 0 && bracket === 0) {
      rawSegments.push(body.slice(start, i));
      start = i + 1;
    }
  }
  if (start < body.length) rawSegments.push(body.slice(start));
  const segments: NominalSegment[] = [];
  for (const seg of rawSegments) {
    const lt = seg.indexOf('<');
    if (lt >= 0 && seg.endsWith('>')) {
      const inner = seg.slice(lt + 1, -1);
      const args = splitTopLevelCommas(inner);
      segments.push({ name: seg.slice(0, lt), arity: args.length, args });
    } else {
      segments.push({ name: seg, arity: 0 });
    }
  }
  return { rooted, segments };
}

function matchesSegmentArities(
  def: SymbolDefinition,
  segments: readonly NominalSegment[],
  rooted: boolean,
  scopes: ScopeResolutionIndexes,
): boolean {
  const nsParts = def.namespacePrefix ? def.namespacePrefix.split('.') : [];
  const nameParts = (def.qualifiedName ?? '').split('.').filter(Boolean);
  if (rooted && segments.length !== nsParts.length + nameParts.length) return false;
  if (!rooted && segments.length > nsParts.length + nameParts.length) return false;
  const typeSegStart = Math.max(0, segments.length - nameParts.length);
  for (let i = 0; i < typeSegStart; i++) {
    if (segments[i].arity !== 0) return false;
  }
  let cur: SymbolDefinition | undefined = def;
  for (let i = segments.length - 1; i >= typeSegStart; i--) {
    if (!cur || (cur.typeParameters?.length ?? 0) !== segments[i].arity) return false;
    cur = cur.ownerId ? scopes.defs.get(cur.ownerId) : undefined;
  }
  return true;
}

function matchingTypeDef(
  key: string,
  parsed: ParsedNominalType,
  scopes: ScopeResolutionIndexes,
  index: WorkspaceTypeIndex,
): SymbolDefinition | undefined {
  const candidates = index.typeDefs.get(key);
  if (!candidates) return undefined;
  return candidates.find((def) => matchesSegmentArities(def, parsed.segments, parsed.rooted, scopes));
}

/** Resolve a nominal type spelling in its declaring scope, preserving nesting and generic arity. */
export function resolveNominalWorkspaceType(
  spelling: string,
  declaringScope: ScopeId,
  declaringNamespace: string,
  scopes: ScopeResolutionIndexes,
  index: WorkspaceTypeIndex = workspaceTypeIndex(scopes),
): SymbolDefinition | undefined {
  const parsed = parseNominalType(spelling);
  if (parsed.segments.length === 0 || parsed.segments.some((s) => s.name.length === 0)) {
    return undefined;
  }
  const pathKey = parsed.segments.map((s) => s.name).join('.');
  if (parsed.rooted) {
    return matchingTypeDef(pathKey, parsed, scopes, index);
  }
  if (parsed.segments.length === 1) {
    const bound = findClassBindingInScope(declaringScope, pathKey, scopes);
    const boundKey = bound && typeKey(bound);
    if (boundKey) {
      const matched = matchingTypeDef(boundKey, parsed, scopes, index);
      if (matched) return matched;
    }
  }
  // Enclosing class scopes (nested types referenced from sibling/enclosing types)
  const visited = new Set<ScopeId>();
  let current: ScopeId | null = declaringScope;
  while (current !== null && !visited.has(current)) {
    visited.add(current);
    const scope = scopes.scopeTree.getScope(current);
    if (!scope) break;
    if (scope.kind === 'Class') {
      for (const owner of scope.ownedDefs) {
        if (!isClassLike(owner.type)) continue;
        const ownerKey = typeKey(owner);
        if (!ownerKey) continue;
        const hit = matchingTypeDef(`${ownerKey}.${pathKey}`, parsed, scopes, index);
        if (hit) return hit;
      }
    }
    current = scope.parent;
  }
  // Enclosing namespaces (deepest to root)
  const nsSegments = declaringNamespace.length > 0 ? declaringNamespace.split('.') : [];
  for (let depth = nsSegments.length; depth >= 0; depth--) {
    const prefix = nsSegments.slice(0, depth).join('.');
    const candidate = prefix.length > 0 ? `${prefix}.${pathKey}` : pathKey;
    const hit = matchingTypeDef(candidate, parsed, scopes, index);
    if (hit) return hit;
  }
  // Head type imported via `using`, followed by nested segments (`Bag<int>.Hook`)
  if (parsed.segments.length > 1) {
    const head = findClassBindingInScope(declaringScope, parsed.segments[0].name, scopes);
    const headKey = head && typeKey(head);
    if (headKey) {
      const rest = parsed.segments.slice(1).map((s) => s.name).join('.');
      const hit = matchingTypeDef(`${headKey}.${rest}`, parsed, scopes, index);
      if (hit) return hit;
    }
  }
  return undefined;
}

const INTEGER_TARGETS = ['sbyte', 'byte', 'short', 'ushort', 'int', 'uint', 'long', 'ulong'];
const REAL_TARGETS = ['float', 'double', 'decimal'];
const LITERAL_TARGETS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['int', new Set([...INTEGER_TARGETS, 'nint', 'nuint', ...REAL_TARGETS])],
  ['uint', new Set(['uint', 'long', 'ulong', 'nuint', ...REAL_TARGETS])],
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
  ['null', new Set(['string'])],
]);
const PREDEFINED = new Set([
  ...INTEGER_TARGETS,
  ...REAL_TARGETS,
  'char',
  'bool',
  'string',
  'nint',
  'nuint',
]);

export function literalRulesOut(argument: string, type: string): boolean {
  const parameter = type.trim();
  if (parameter.endsWith('?') && argument === 'null') return false;
  const target = parameter.replace(/\?$/u, '');
  return PREDEFINED.has(target) && LITERAL_TARGETS.get(argument)?.has(target) === false;
}

export type Fit = 'yes' | 'no' | 'unknown';
interface CallContext {
  scopes: ScopeResolutionIndexes;
  caller: ScopeId;
  declaration: ScopeId;
}

function enclosingNonCallableScope(scopeId: ScopeId, scopes: ScopeResolutionIndexes): ScopeId {
  const visited = new Set<ScopeId>();
  let current: ScopeId | null = scopeId;
  while (current !== null && !visited.has(current)) {
    visited.add(current);
    const scope = scopes.scopeTree.getScope(current);
    if (!scope) break;
    if (scope.kind !== 'Function' && scope.kind !== 'Block') return current;
    current = scope.parent;
  }
  return scopeId;
}

export function actualArguments(
  args: readonly ExtensionArgument[],
  caller: ScopeId,
  scopes: ScopeResolutionIndexes,
): ExtensionArgument[] {
  const callerPath = scopes.scopeTree.getScope(caller)?.filePath;
  return args.map((arg) => {
    if (!arg.variable || arg.localShadow) return arg;
    const lookupScope = enclosingNonCallableScope(caller, scopes);
    if (arg.mode) {
      const claim = lookupNameClaim(lookupScope, arg.variable, scopes);
      const bindings = claim.bindings;
      const field = bindings.length === 1 && bindings[0]?.origin === 'local' && bindings[0].def;
      const storage = field && fieldStorageOf(field, scopes);
      if (storage) return { ...arg, ...storage, assigned: true };
    }
    const binding = findReceiverTypeBinding(lookupScope, arg.variable, scopes);
    const type = binding?.declaredSpelling ?? binding?.rawName ?? '';
    if (!arg.mode || !callerPath) return { ...arg, type };
    return {
      ...arg,
      type,
      writable: writableParameter(binding, callerPath, scopes),
      assigned: true,
    };
  });
}

// The only implicit int-constant conversions which depend on its magnitude.
// A literal token is nonnegative; negative expressions have no captured value.
const MAX_CONSTANT = new Map<string, bigint>([
  ['sbyte', 127n],
  ['byte', 255n],
  ['short', 32767n],
  ['ushort', 65535n],
  ['uint', 4294967295n],
  ['ulong', 18446744073709551615n],
  ['nuint', 4294967295n],
]);

function integerFits(arg: ExtensionArgument, target: string): Fit {
  const max = MAX_CONSTANT.get(target);
  if (arg.type === 'long' && target === 'ulong') return arg.integer ? 'yes' : 'unknown';
  if (arg.type !== 'int' || max === undefined) return 'yes';
  if (!arg.integer) return 'unknown';
  const n = BigInt(arg.integer.replaceAll('_', ''));
  return n <= max ? 'yes' : 'no';
}

function builtinFit(arg: ExtensionArgument, type: string): Fit | undefined {
  const nullable = type.endsWith('?');
  const target = nullable ? type.slice(0, -1) : type;
  if (arg.type === 'dynamic') return 'no';
  if (!arg.type) return 'unknown';
  if (arg.type === 'default') return 'yes';
  if (arg.type === 'null' && (nullable || type.endsWith(']'))) return 'yes';
  if (target === 'object' && (PREDEFINED.has(arg.type) || arg.type === 'null')) return 'yes';
  if (!PREDEFINED.has(target)) return undefined;
  const conversions = LITERAL_TARGETS.get(arg.type);
  if (!conversions) return 'unknown';
  if (!conversions.has(target)) return 'no';
  return integerFits(arg, target);
}

function derivesFrom(actual: SymbolDefinition, base: SymbolDefinition, ctx: CallContext): boolean {
  return ctx.scopes.methodDispatch.mroFor(actual.nodeId).includes(base.nodeId);
}

function nullFit(target: SymbolDefinition): Fit {
  if (target.type === 'Class' || target.type === 'Interface') return 'yes';
  return target.type === 'Record' ? 'unknown' : 'no';
}

function nominalFit(arg: ExtensionArgument, type: string, ctx: CallContext): Fit {
  const actual = findClassBindingInScope(ctx.caller, arg.type, ctx.scopes);
  if (type === 'object')
    return actual?.type === 'Class' || actual?.type === 'Interface' ? 'yes' : 'unknown';
  const target = findClassBindingInScope(ctx.declaration, type.replace(/\?$/u, ''), ctx.scopes);
  if (!target) return 'unknown';
  if (arg.type === 'null') return nullFit(target);
  if (target.type === 'Enum' && arg.integer && arg.type === 'int') {
    return BigInt(arg.integer.replaceAll('_', '')) === 0n ? 'yes' : 'no';
  }
  if (!actual) return 'unknown'; // A user-defined conversion may exist.
  if (actual.nodeId === target.nodeId || derivesFrom(actual, target, ctx)) return 'yes';
  // A base class cannot declare an implicit conversion to its derived class.
  return derivesFrom(target, actual, ctx) ? 'no' : 'unknown';
}

function splitArrayRanks(type: string): { element: string; ranks: string } {
  let trimmed = type.trim();
  const ranks: string[] = [];
  while (trimmed.endsWith(']')) {
    const open = trimmed.lastIndexOf('[');
    if (open < 0) break;
    ranks.unshift(trimmed.slice(open).replace(/\s+/gu, ''));
    trimmed = trimmed.slice(0, open).trimEnd();
  }
  return { element: trimmed, ranks: ranks.join('') };
}

function isInScopeTypeParameter(
  name: string,
  scopeId: ScopeId,
  scopes: ScopeResolutionIndexes,
): boolean {
  const visited = new Set<ScopeId>();
  let current: ScopeId | null = scopeId;
  while (current !== null && !visited.has(current)) {
    visited.add(current);
    const scope = scopes.scopeTree.getScope(current);
    if (!scope) break;
    for (const def of scope.ownedDefs) {
      if (def.typeParameters?.some((tp) => tp.name === name)) return true;
    }
    current = scope.parent;
  }
  return false;
}

function refTypesMatch(actualType: string, formalType: string, ctx: CallContext): Fit {
  if (!actualType || !formalType) return 'unknown';
  const actualArr = splitArrayRanks(actualType);
  const formalArr = splitArrayRanks(formalType);
  if (actualArr.ranks !== formalArr.ranks) return 'no';
  const aRaw = actualArr.element;
  const bRaw = formalArr.element;
  const aNoQ = aRaw.replace(/\?$/u, '').trim();
  const bNoQ = bRaw.replace(/\?$/u, '').trim();
  if (PREDEFINED.has(aNoQ) && PREDEFINED.has(bNoQ)) {
    if (aNoQ !== bNoQ) return 'no';
    if (aNoQ !== 'string' && aRaw.endsWith('?') !== bRaw.endsWith('?')) return 'no';
    return 'yes';
  }
  if (PREDEFINED.has(aNoQ) || PREDEFINED.has(bNoQ)) return 'no';
  const typeIndex = workspaceTypeIndex(ctx.scopes);
  const callerNs = namespaceOfScope(ctx.caller, ctx.scopes);
  const declNs = namespaceOfScope(ctx.declaration, ctx.scopes);
  const actualDef = resolveNominalWorkspaceType(aRaw, ctx.caller, callerNs, ctx.scopes, typeIndex);
  const formalDef = resolveNominalWorkspaceType(
    bRaw,
    ctx.declaration,
    declNs,
    ctx.scopes,
    typeIndex,
  );
  if (actualDef && formalDef) {
    if (typeKey(actualDef) !== typeKey(formalDef)) return 'no';
    const aSegs = parseNominalType(aRaw).segments;
    const bSegs = parseNominalType(bRaw).segments;
    const tailPairs = Math.min(aSegs.length, bSegs.length);
    for (let i = 1; i <= tailPairs; i++) {
      const aSeg = aSegs[aSegs.length - i];
      const bSeg = bSegs[bSegs.length - i];
      if (aSeg.arity !== bSeg.arity) return 'no';
      if (aSeg.args && bSeg.args) {
        for (let k = 0; k < aSeg.args.length; k++) {
          const argFit = refTypesMatch(aSeg.args[k], bSeg.args[k], ctx);
          if (argFit !== 'yes') return argFit;
        }
      }
    }
    return 'yes';
  }
  if (actualDef || formalDef) {
    if (
      (!actualDef && isInScopeTypeParameter(aNoQ, ctx.caller, ctx.scopes)) ||
      (!formalDef && isInScopeTypeParameter(bNoQ, ctx.declaration, ctx.scopes))
    ) {
      return 'unknown';
    }
    return 'no';
  }
  return aRaw.replace(/\s+/gu, '') === bRaw.replace(/\s+/gu, '') ? 'yes' : 'unknown';
}

function argumentFit(
  arg: ExtensionArgument,
  param: ExtensionParameter,
  type: string,
  ctx: CallContext,
): Fit {
  if (arg.mode || param.mode === 'ref' || param.mode === 'out') {
    if (arg.mode !== param.mode || !arg.variable) return 'no';
    if (arg.mode !== 'out' && arg.assigned === false) return 'no';
    if (arg.writable === false) return 'no';
    if (!arg.writable) return 'unknown';
    return refTypesMatch(arg.type, type, ctx);
  }
  return builtinFit(arg, type) ?? nominalFit(arg, type, ctx);
}

interface Slot {
  parameter: ExtensionParameter;
  type: string;
}

function parameterIndex(
  params: readonly ExtensionParameter[],
  position: number,
  name?: string,
): number {
  if (name) return params.findIndex((p) => p.name === name);
  return params.at(-1)?.variadic ? Math.min(position, params.length - 1) : position;
}

function slotType(p: ExtensionParameter, arg: ExtensionArgument, normalArity: boolean): string {
  if (!p.variadic || arg.name) return p.type;
  if (normalArity && (arg.type === 'null' || arg.type === p.type)) return p.type;
  return p.type.replace(/\[\]$/u, '');
}

// Map written arguments before testing conversions. Multiple positional arguments
// may consume the expanded params element. A named argument consumes its array.
function argumentSlots(
  args: readonly ExtensionArgument[],
  params: readonly ExtensionParameter[],
): Slot[] | undefined {
  const used = new Set<number>();
  const slots: Slot[] = [];
  let reordered = false;
  let expandedIndex = -1;
  for (const [i, arg] of args.entries()) {
    if (reordered && !arg.name) return undefined;
    const index = parameterIndex(params, i, arg.name);
    const p = params[index];
    if (!p || (used.has(index) && (arg.name || index !== expandedIndex))) return undefined;
    reordered ||= !!arg.name && index !== i;
    if (p.variadic && !arg.name) expandedIndex = index;
    used.add(index);
    slots.push({ parameter: p, type: slotType(p, arg, args.length === params.length) });
  }
  if (params.some((p, i) => !p.optional && !p.variadic && !used.has(i))) return undefined;
  return slots;
}

interface ArgumentMatch {
  fit: Fit;
  types: string[];
}

/** Infer one type parameter directly from its single, by-value input. More
 * complicated inference or constraints keep the candidate undecided. */
export function genericArguments(
  def: SymbolDefinition,
  signature: ExtensionSignature,
  args: readonly ExtensionArgument[],
): { fit: Fit; params: ExtensionParameter[] } {
  const params = signature.parameters.slice(1);
  const formals = def.typeParameters;
  if (!formals?.length) return { fit: 'yes', params };
  const inputs = signature.parameters.flatMap((p) => p.type.match(/[\p{ID_Continue}]+/gu) ?? []);
  if (formals.some((p) => !inputs.includes(p.name))) return { fit: 'no', params };
  const name = formals[0].name;
  const type = args[0]?.type;
  if (
    formals.length !== 1 ||
    params.length !== 1 ||
    params[0].type !== name ||
    !PREDEFINED.has(type)
  ) {
    return { fit: 'unknown', params };
  }
  const constraints = signature.constraints;
  if (
    constraints.length > 1 ||
    (constraints.length && constraints[0] !== 'where' + name + ':class')
  )
    return { fit: 'unknown', params };
  if (constraints.length && type !== 'string') return { fit: 'no', params };
  return { fit: 'yes', params: [{ ...params[0], type }] };
}

export function matchExtensionArguments(
  args: readonly ExtensionArgument[],
  params: readonly ExtensionParameter[],
  ctx: CallContext,
): ArgumentMatch {
  const slots = argumentSlots(args, params);
  if (!slots) return { fit: 'no', types: [] };
  const fits = slots.map((s, i) => argumentFit(args[i], s.parameter, s.type, ctx));
  let fit: Fit = 'yes';
  if (fits.includes('unknown')) fit = 'unknown';
  if (fits.includes('no')) fit = 'no';
  return { fit, types: slots.map((s) => s.type) };
}
