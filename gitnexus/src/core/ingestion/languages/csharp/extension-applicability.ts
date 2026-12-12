import type { ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findReceiverTypeBinding, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import {
  scalarMemberOf,
  declaredInteger,
  valueTypeOf,
  invocationFacts,
  writableParameter,
  type ExtensionArgument,
  type ExtensionParameter,
  type ExtensionSignature,
} from './extension-facts.js';

import {
  canonicalName,
  isCsharpNativeInteger,
  isCsharpReservedTypeKeyword,
} from './identifiers.js';
import { argumentConversionType, conversionType } from './conversion-type.js';
import { arrayConversion } from './array-conversions.js';
import { csharpArraySuffix } from './heritage-type-shape.js';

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

export function literalRulesOut(argument: ExtensionArgument, type: string): boolean {
  const parameter = type.trim();
  if (parameter.endsWith('?') && argument.type === 'null') return false;
  const target = parameter.replace(/\?$/u, '');
  if (!PREDEFINED.has(target)) return false;
  return (
    LITERAL_TARGETS.get(argument.type)?.has(target) === false ||
    integerFits(argument, target) === 'no'
  );
}

export type Fit = 'yes' | 'no' | 'unknown';
interface CallContext {
  scopes: ScopeResolutionIndexes;
  caller: ScopeId;
  declaration: ScopeId;
  unresolvedNative?: boolean;
}

/** Erase an annotation only after proving the named argument type is a reference.
 * A nullable value type has different overload and boxing behavior. */
function argumentType(type: string, caller: ScopeId, scopes: ScopeResolutionIndexes): string {
  if (!type.endsWith('?')) return type;
  const name = type.slice(0, -1);
  if (name === 'string' || name === 'object') return name;
  const def = conversionType(caller, name, scopes, false);
  return def && nullFit(def, scopes) === 'yes' ? name : type;
}

export function actualArguments(
  args: readonly ExtensionArgument[],
  caller: ScopeId,
  scopes: ScopeResolutionIndexes,
): ExtensionArgument[] {
  const path = scopes.scopeTree.getScope(caller)?.filePath;
  return args.map((arg) => {
    if (!arg.variable) return arg;
    const bindings = lookupNameClaim(caller, arg.variable, scopes).bindings;
    const field = bindings.length === 1 && bindings[0]?.origin === 'local' && bindings[0].def;
    if (!arg.mode && field) {
      const integer = declaredInteger(field, scopes);
      if (integer) return { ...arg, ...integer };
    }
    if (arg.mode) {
      const storage = field && scalarMemberOf(field, scopes);
      if (storage) return { ...arg, ...storage };
    }
    const binding = findReceiverTypeBinding(caller, arg.variable, scopes);
    return {
      ...arg,
      type: argumentType(binding?.declaredSpelling ?? binding?.rawName ?? '', caller, scopes),
      nonConstant: binding?.source === 'parameter-annotation',
      writable: !!arg.mode && !!path && writableParameter(binding, path, scopes, arg.mode),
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
  if (arg.type === 'long' && target === 'ulong') {
    if (arg.nonConstant) return 'no';
    return arg.integer ? 'yes' : 'unknown';
  }
  if (arg.type !== 'int' || max === undefined) return 'yes';
  if (arg.nonConstant) return 'no';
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
  if (isCsharpReservedTypeKeyword(arg.type) && target.endsWith(']')) return 'no';
  if (
    target === 'object' &&
    (PREDEFINED.has(arg.type) ||
      (arg.type.endsWith('?') &&
        isCsharpReservedTypeKeyword(arg.type.slice(0, -1)) &&
        arg.type !== 'void?') ||
      arg.type === 'object' ||
      arg.type === 'object?' ||
      arg.type === 'null')
  )
    return 'yes';
  if (!PREDEFINED.has(target)) return undefined;
  const conversions = LITERAL_TARGETS.get(arg.type);
  if (!conversions) return 'unknown';
  if (!conversions.has(target)) return 'no';
  return integerFits(arg, target);
}

function derivesFrom(actual: SymbolDefinition, base: SymbolDefinition, ctx: CallContext): boolean {
  return ctx.scopes.methodDispatch.mroFor(actual.nodeId).includes(base.nodeId);
}

function nullFit(target: SymbolDefinition, scopes: ScopeResolutionIndexes): Fit {
  if (target.type === 'Class' || target.type === 'Interface' || target.type === 'Delegate')
    return 'yes';
  if (target.type !== 'Record') return 'no';
  const kind = invocationFacts(target, scopes)?.recordKind;
  if (!kind) return 'unknown';
  return kind === 'class' ? 'yes' : 'no';
}

function objectFit(actual: SymbolDefinition | undefined, scopes: ScopeResolutionIndexes): Fit {
  if (!actual) return 'unknown';
  const value = valueTypeOf(actual, scopes);
  if (value === 'ref') return 'no';
  if (
    value === 'boxable' ||
    actual.type === 'Class' ||
    actual.type === 'Interface' ||
    actual.type === 'Delegate' ||
    actual.type === 'Record'
  )
    return 'yes';
  return 'unknown';
}

function nominalFit(arg: ExtensionArgument, type: string, ctx: CallContext): Fit {
  const actual = argumentConversionType(ctx.caller, arg.type, ctx.scopes);
  // Any non-ref-like type converts to object, and a trailing `?` is an annotation
  // on a reference type or Nullable<T> boxing on a value type.
  if (type === 'object' || type === 'object?')
    return objectFit(
      actual ?? conversionType(ctx.caller, arg.type.replace(/\?$/u, ''), ctx.scopes),
      ctx.scopes,
    );
  const target = conversionType(ctx.declaration, type.replace(/\?$/u, ''), ctx.scopes);
  if (!target) return 'unknown';
  if (arg.type === 'null') return nullFit(target, ctx.scopes);
  if (target.type === 'Enum' && arg.integer && arg.type === 'int') {
    return BigInt(arg.integer.replaceAll('_', '')) === 0n ? 'yes' : 'no';
  }
  if (!actual) return 'unknown'; // A user-defined conversion may exist.
  if (actual.nodeId === target.nodeId || derivesFrom(actual, target, ctx)) return 'yes';
  // A base class cannot declare an implicit conversion to its derived class.
  return derivesFrom(target, actual, ctx) ? 'no' : 'unknown';
}

/** Nullable annotations on references preserve storage identity. Nullable value elements do not. */
function knownRefType(type: string): string | undefined {
  const element = type.split('[', 1)[0].replace(/\?$/u, '');
  if (!PREDEFINED.has(element) && element !== 'object') return undefined;
  const array = type.replaceAll(']?', ']');
  return element === 'string' || element === 'object'
    ? array.replace(/^(string|object)\?/u, '$1')
    : array;
}

function argumentFit(
  arg: ExtensionArgument,
  param: ExtensionParameter,
  type: string,
  ctx: CallContext,
): Fit {
  if (ctx.unresolvedNative && isCsharpNativeInteger(param.type.replace(/\?$/u, '')))
    return 'unknown';
  if (arg.mode || param.mode === 'ref' || param.mode === 'out') {
    if (arg.mode !== param.mode || !arg.variable) return 'no';
    if (!arg.writable) return 'unknown';
    // Equal simple names need not identify the same type in two files.
    const actual = knownRefType(arg.type);
    const formal = knownRefType(type);
    if (!actual || !formal) return 'unknown';
    return actual === formal ? 'yes' : 'no';
  }
  return (
    arrayConversion(arg.type, type, ctx) ?? builtinFit(arg, type) ?? nominalFit(arg, type, ctx)
  );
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
  if (name) {
    const label = canonicalName(name);
    return params.findIndex((p) => canonicalName(p.name) === label);
  }
  return params.at(-1)?.variadic ? Math.min(position, params.length - 1) : position;
}

function slotType(
  p: ExtensionParameter,
  arg: ExtensionArgument,
  normalArity: boolean,
  ctx: CallContext,
): string {
  if (!p.variadic) return p.type;
  if (normalArity || arg.name) {
    const conversion = arrayConversion(arg.type, p.type, ctx);
    if (
      arg.type === 'null' ||
      arg.type === 'default' ||
      arg.type === p.type ||
      conversion === 'yes' ||
      conversion === 'unknown'
    )
      return p.type;
  }
  const array = csharpArraySuffix(p.type);
  return array?.ranks[0] === '[]' ? array.element + array.ranks.slice(1).join('') : p.type;
}

// Map written arguments before testing conversions. Multiple positional arguments
// may consume the expanded params element. A name can supply the array or one element.
function argumentSlots(
  args: readonly ExtensionArgument[],
  params: readonly ExtensionParameter[],
  ctx: CallContext,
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
    slots.push({ parameter: p, type: slotType(p, arg, args.length === params.length, ctx) });
  }
  if (params.some((p, i) => !p.optional && !p.variadic && !used.has(i))) return undefined;
  return slots;
}

interface ArgumentMatch {
  fit: Fit;
  types: string[];
}

function explicitConstraintFit(
  constraints: readonly string[],
  substitutions: ReadonlyMap<string, string>,
): Fit {
  for (const clause of constraints) {
    const match = /^where(\p{ID_Continue}+):(class|struct)$/u.exec(clause);
    if (!match) return 'unknown';
    const actual = substitutions.get(match[1]);
    if (!actual) return 'unknown';
    const reference = actual === 'string' || actual === 'object';
    if (reference !== (match[2] === 'class')) return 'no';
  }
  return 'yes';
}

function explicitArguments(
  formals: NonNullable<SymbolDefinition['typeParameters']>,
  types: readonly string[],
  signature: ExtensionSignature,
): { fit: Fit; params: ExtensionParameter[] } {
  const params = signature.parameters.slice(1);
  if (!types.length || types.length !== formals.length || types.includes('void'))
    return { fit: 'no', params };
  // Substitution across declaration scopes requires a stable type identity.
  if (!types.every(isCsharpReservedTypeKeyword)) return { fit: 'unknown', params };
  const substitutions = new Map(formals.map((p, i) => [p.name, types[i]]));
  const fit = explicitConstraintFit(signature.constraints, substitutions);
  return {
    fit,
    params: params.map((p) => ({ ...p, type: substitutions.get(p.type) ?? p.type })),
  };
}

/** Infer one type parameter directly from its single, by-value input. More
 * complicated inference or constraints keep the candidate undecided. */
export function genericArguments(
  def: SymbolDefinition,
  signature: ExtensionSignature,
  args: readonly ExtensionArgument[],
  explicit?: readonly string[],
): { fit: Fit; params: ExtensionParameter[] } {
  if (explicit) return explicitArguments(def.typeParameters ?? [], explicit, signature);
  const params = signature.parameters.slice(1);
  const formals = def.typeParameters;
  if (!formals?.length) return { fit: 'yes', params };
  const inputs = new Set(
    signature.parameters.flatMap((p) => p.type.match(/\p{ID_Continue}+/gu) ?? []),
  );
  if (formals.some((p) => !inputs.has(p.name))) return { fit: 'no', params };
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
  const slots = argumentSlots(args, params, ctx);
  if (!slots) return { fit: 'no', types: [] };
  const fits = new Set(slots.map((s, i) => argumentFit(args[i], s.parameter, s.type, ctx)));
  let fit: Fit = 'yes';
  if (fits.has('unknown')) fit = 'unknown';
  if (fits.has('no')) fit = 'no';
  return { fit, types: slots.map((s) => s.type) };
}
