import type { ReferenceSite, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  findClassBindingInScope,
  findReceiverTypeBinding,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import {
  bindingStorage,
  scalarMemberOf,
  declaredInteger,
  invocationTypeNames,
  valueTypeOf,
  invocationFacts,
  type ExtensionArgument,
  type ExtensionParameter,
  type ExtensionSignature,
} from './extension-facts.js';

import { invocationHierarchy } from './invocation-hierarchy.js';
import { integerConstantValue } from './argument-evidence.js';
import {
  canonicalName,
  isCsharpNativeInteger,
  isCsharpReservedTypeKeyword,
} from './identifiers.js';
import { argumentConversionType, conversionType } from './conversion-type.js';
import {
  arrayConversion,
  arrayTypeName,
  frameworkArgumentType,
  elementFit as referenceConversionFit,
} from './array-conversions.js';
import { utf8StringLiteral } from './constructor-collections.js';
import {
  canConvertNumeric,
  isClosedPredefined,
  nullableConversionRank,
} from './conversion-rank.js';
import { hasBuiltinParameterIdentity, isNativeInteger } from './native-integers.js';
import { normalSpanArgument, paramsArrayElement } from './variadic-overloads.js';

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
  unresolvedNative?: boolean;
  scopes: ScopeResolutionIndexes;
  caller: ScopeId;
  declaration: ScopeId;
  extensionMethod?: SymbolDefinition;
  argumentShapes?: ReferenceSite['argumentTypeClasses'];
}

function fieldArgument(
  arg: ExtensionArgument,
  field: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): ExtensionArgument | undefined {
  if (!arg.mode) {
    const integer = declaredInteger(field, scopes);
    return integer ? { ...arg, ...integer } : undefined;
  }
  const member = scalarMemberOf(field, scopes);
  if (!member) return undefined;
  return {
    ...arg,
    type: member.type,
    storage: member.storage ?? (member.writable ? 'writable' : undefined),
  };
}

/** Erase an annotation only after proving the named argument type is a reference.
 * A nullable value type has different overload and boxing behavior. */
function argumentType(type: string, caller: ScopeId, scopes: ScopeResolutionIndexes): string {
  type = arrayTypeName(type, caller, scopes);
  if (!type.endsWith('?')) return type;
  const name = type.slice(0, -1);
  if (name === 'string' || name === 'object') return name;
  const def = conversionType(caller, name, scopes, false);
  return def && nullFit(def, scopes) === 'yes' ? name : type;
}

function builtinNullableNative(
  type: string,
  scope: ScopeId,
  scopes: ScopeResolutionIndexes,
): boolean {
  if (!type.endsWith('?')) return false;
  const source = type.slice(0, -1);
  return isNativeInteger(source) && frameworkArgumentType(source, scope, scopes) === source;
}

/** Accept a lift such as (nint?)value only if both spellings name the same
 * builtin. A type parameter at the cast can shadow the operand's type. */
function nativeCast(arg: ExtensionArgument, caller: ScopeId, scopes: ScopeResolutionIndexes) {
  const evidence = arg.evidence;
  if (!evidence?.nativeOperand || !builtinNullableNative(evidence.type, caller, scopes)) return arg;
  const source = findReceiverTypeBinding(caller, evidence.nativeOperand, scopes);
  const type = source?.declaredSpelling ?? source?.rawName;
  if (!type || type + '?' !== evidence.type) return arg;
  if (frameworkArgumentType(type, source?.declaredAtScope ?? caller, scopes) !== type) return arg;
  return { ...arg, type: evidence.type, evidence: { ...evidence, builtinNative: true as const } };
}

function uniqueLocalDefinition(
  scope: ScopeId,
  name: string,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition | undefined {
  const bindings = lookupNameClaim(scope, name, scopes).bindings;
  if (bindings.length !== 1 || bindings[0]?.origin !== 'local') return undefined;
  return bindings[0].def;
}

function enclosingFieldArgument(
  arg: ExtensionArgument,
  name: string,
  caller: ScopeId,
  scopes: ScopeResolutionIndexes,
): ExtensionArgument | undefined {
  const owner = scopes.scopeTree
    .getAncestors(caller)
    .find((id) => scopes.scopeTree.getScope(id)?.kind === 'Class');
  if (!owner) return undefined;
  const field = uniqueLocalDefinition(owner, name, scopes);
  return field && fieldArgument(arg, field, scopes);
}

export function actualArguments(
  args: readonly ExtensionArgument[],
  caller: ScopeId,
  scopes: ScopeResolutionIndexes,
): ExtensionArgument[] {
  const path = scopes.scopeTree.getScope(caller)?.filePath;
  return args.map((arg) => {
    if (!arg.variable) return nativeCast(arg, caller, scopes);
    // The declaration seen from this argument takes precedence over outer fields.
    if (arg.mode && arg.storage) return arg;
    if (arg.evidence && builtinNullableNative(arg.evidence.type, caller, scopes))
      return {
        ...arg,
        type: arg.evidence.type,
        evidence: { ...arg.evidence, builtinNative: true },
      };
    const field = uniqueLocalDefinition(caller, arg.variable, scopes);
    const captured = field && fieldArgument(arg, field, scopes);
    if (captured) return captured;
    const binding = findReceiverTypeBinding(caller, arg.variable, scopes);
    if (arg.mode && field?.type === 'Variable' && binding?.source !== 'parameter-annotation') {
      // The capture walk already checked all visible locals. A variable
      // from a completed sibling block can still occupy the method's name
      // table. Only a field on the current type can prove storage here.
      const candidate = enclosingFieldArgument(arg, arg.variable, caller, scopes);
      if (candidate) return candidate;
    }
    const type = argumentType(
      binding?.declaredSpelling ?? binding?.rawName ?? arg.type,
      caller,
      scopes,
    );
    const native = builtinNullableNative(type, binding?.declaredAtScope ?? caller, scopes);
    return {
      ...arg,
      type,
      evidence: native ? { ...arg.evidence, type, builtinNative: true } : arg.evidence,
      storage: arg.mode && path ? bindingStorage(binding, arg.variable, path, scopes) : undefined,
      nonConstant: arg.nonConstant || binding?.source === 'parameter-annotation',
    };
  });
}

// Bounds for implicit integer constant conversions, including native uint's
// portable range. A captured constant may carry its normalized signed value.
const CONSTANT_RANGE = new Map<string, readonly [bigint, bigint]>([
  ['sbyte', [-128n, 127n]],
  ['byte', [0n, 255n]],
  ['short', [-32768n, 32767n]],
  ['ushort', [0n, 65535n]],
  ['uint', [0n, 4294967295n]],
  ['ulong', [0n, 18446744073709551615n]],
  ['nuint', [0n, 4294967295n]],
]);

export function integerFits(arg: ExtensionArgument, target: string): Fit {
  const range = CONSTANT_RANGE.get(target);
  if (!range || (arg.type !== 'int' && !(arg.type === 'long' && target === 'ulong'))) return 'yes';
  if (arg.nonConstant) return 'no';
  if (!arg.integer) return 'unknown';
  const value = integerConstantValue(arg.integer);
  if (value === undefined) return 'unknown';
  return value >= range[0] && value <= range[1] ? 'yes' : 'no';
}

function hasBuiltinObjectConversion(type: string): boolean {
  const underlying = type.replace(/\?$/u, '');
  return PREDEFINED.has(underlying) || underlying === 'object' || type === 'null';
}

function builtinFit(arg: ExtensionArgument, type: string): Fit | undefined {
  const target = type.replace(/\?$/u, '');
  if (arg.type === 'dynamic') return 'no';
  if (!arg.type) return 'unknown';
  if (arg.type === 'default') return 'yes';
  if (arg.type === 'null' && (type.endsWith('?') || type.endsWith(']'))) return 'yes';
  if (isCsharpReservedTypeKeyword(arg.type) && target.endsWith(']')) return 'no';
  if (target === 'object' && hasBuiltinObjectConversion(arg.type)) return 'yes';
  if (!PREDEFINED.has(target)) return undefined;
  const nullable = nullableConversionRank(arg.type, type, arg.evidence?.builtinNative);
  if (nullable !== undefined) return nullable === Infinity ? 'no' : 'yes';
  return predefinedArgumentFit(arg, target);
}

function predefinedArgumentFit(arg: ExtensionArgument, target: string): Fit {
  if (
    !isNativeInteger(arg.type) &&
    (arg.type === target || canConvertNumeric(arg.type, target, false))
  )
    return 'yes';
  const conversions = LITERAL_TARGETS.get(arg.type);
  if (!conversions)
    return isClosedPredefined(arg.type) && !isNativeInteger(arg.type) ? 'no' : 'unknown';
  if (!conversions.has(target)) return 'no';
  return integerFits(arg, target);
}

function derivesFrom(actual: SymbolDefinition, base: SymbolDefinition, ctx: CallContext): boolean {
  if (base.type === 'Interface') {
    return (
      valueTypeOf(actual, ctx.scopes) !== 'ref' &&
      invocationHierarchy(actual, ctx.scopes).owners.has(base.nodeId)
    );
  }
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

function frameworkArgumentFit(arg: ExtensionArgument, target: string, ctx: CallContext): Fit {
  const source = frameworkArgumentType(arg.type.replace(/\?$/u, ''), ctx.caller, ctx.scopes);
  if (target === 'object') return source ? 'yes' : 'unknown';
  if (source === 'string' && referenceConversionFit(source, target, ctx) === 'yes') return 'yes';
  if (
    source?.startsWith('System.') &&
    source === frameworkArgumentType(target, ctx.declaration, ctx.scopes)
  )
    return 'yes';
  const callerFile = ctx.scopes.scopeTree.getScope(ctx.caller)?.filePath;
  const declarationFile = ctx.scopes.scopeTree.getScope(ctx.declaration)?.filePath;
  const names = invocationTypeNames(ctx.scopes);
  if (
    arg.type === 'null' &&
    declarationFile &&
    names?.frameworkExceptionConversion(
      target,
      declarationFile,
      ctx.declaration,
      target,
      declarationFile,
      ctx.declaration,
    )
  )
    return 'yes';
  if (
    callerFile &&
    declarationFile &&
    names?.frameworkExceptionConversion(
      arg.type,
      callerFile,
      ctx.caller,
      target,
      declarationFile,
      ctx.declaration,
    )
  )
    return 'yes';
  return 'unknown';
}

function nominalFit(arg: ExtensionArgument, type: string, ctx: CallContext): Fit {
  const actual = argumentConversionType(ctx.caller, arg.type, ctx.scopes);
  const name = type.replace(/\?$/u, '');
  // Any non-ref-like type converts to object. A trailing '?' can be a
  // reference annotation or a nullable value that is boxed.
  if (name === 'object') {
    const def = actual ?? conversionType(ctx.caller, arg.type.replace(/\?$/u, ''), ctx.scopes);
    return def ? objectFit(def, ctx.scopes) : frameworkArgumentFit(arg, name, ctx);
  }
  const target = conversionType(ctx.declaration, name, ctx.scopes);
  if (!target) return frameworkArgumentFit(arg, name, ctx);
  if (arg.type === 'null') return nullFit(target, ctx.scopes);
  if (target.type === 'Enum' && arg.integer && arg.type === 'int') {
    const value = integerConstantValue(arg.integer);
    if (value === undefined) return 'unknown';
    return value === 0n ? 'yes' : 'no';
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

function referenceIdentity(
  type: string,
  scope: ScopeId,
  scopes: ScopeResolutionIndexes,
): string | undefined {
  const builtin = knownRefType(type);
  if (builtin) return builtin;
  if (!type || type.includes('<') || type.includes('[')) return undefined;
  const names = invocationTypeNames(scopes);
  const path = scopes.scopeTree.getScope(scope)?.filePath;
  if (!names || !path || names.typeParameterAt(path, scope, type)) return undefined;
  const declarations = names.lookupAt(path, scope, type);
  if (declarations?.length === 1 && !declarations[0].typeParameters?.length)
    return declarations[0].nodeId;
  if (declarations !== undefined) return undefined;
  return names.frameworkScalarAt(type, path, scope);
}

function referenceArgumentFit(
  arg: ExtensionArgument,
  param: ExtensionParameter,
  type: string,
  ctx: CallContext,
): Fit {
  const readonlyReference = param.mode === 'in' && arg.mode === 'ref';
  if (!arg.variable || (arg.mode !== param.mode && !readonlyReference)) return 'no';
  if (arg.storage === 'invalid' || (arg.storage === 'readonly' && arg.mode !== 'in')) return 'no';
  if (
    !arg.storage ||
    arg.storage === 'unknown' ||
    (arg.storage === 'out-only' && arg.mode !== 'out')
  )
    return 'unknown';
  if (arg.type === 'var') return 'yes';
  // Equal simple names need not identify the same type in two files.
  const actual = referenceIdentity(arg.type, ctx.caller, ctx.scopes);
  const formal = referenceIdentity(type, ctx.declaration, ctx.scopes);
  if (!actual || !formal) return 'unknown';
  return actual === formal ? 'yes' : 'no';
}

function visibleTypeOperand(
  operand: true | SymbolDefinition | undefined,
  file: string,
  scopes: ScopeResolutionIndexes,
): boolean {
  if (!operand) return false;
  if (operand === true || operand.filePath === file) return true;
  const visibility = invocationFacts(operand, scopes)?.topLevelVisibility;
  return (
    visibility === 'public' ||
    (visibility === 'internal' &&
      invocationTypeNames(scopes)?.sameAssembly(operand.filePath, file) === true)
  );
}

function typeObjectFit(operand: string, parameter: string, ctx: CallContext): Fit {
  const names = invocationTypeNames(ctx.scopes);
  const callerFile = ctx.scopes.scopeTree.getScope(ctx.caller)?.filePath;
  if (
    !callerFile ||
    !visibleTypeOperand(
      names?.typeofOperand(operand, callerFile, ctx.caller),
      callerFile,
      ctx.scopes,
    )
  )
    return 'unknown';
  const type = parameter.replace(/\?$/u, '');
  if (type === 'object') return 'yes';
  const file = ctx.scopes.scopeTree.getScope(ctx.declaration)?.filePath;
  return file && names?.runtimeTypeAt(type, file, ctx.declaration) ? 'yes' : 'unknown';
}

function spanArgumentFit(
  arg: ExtensionArgument,
  param: ExtensionParameter,
  type: string,
  ctx: CallContext,
): Fit | undefined {
  const literal = arg.type === utf8StringLiteral;
  if (!literal && !(type === param.type && type.includes('Span'))) return;
  const span = spanTypeAt(type, ctx.declaration, ctx.scopes);
  if (!span) return literal ? 'no' : undefined;
  if (normalSpanArgument(arg.type, span, (t) => spanTypeAt(t, ctx.caller, ctx.scopes)))
    return 'yes';
  if (literal || spanTypeAt(arg.type, ctx.caller, ctx.scopes)) return 'no';
  return param.variadic || arg.type === 'null' ? 'unknown' : undefined;
}

function argumentFit(
  arg: ExtensionArgument,
  param: ExtensionParameter,
  type: string,
  ctx: CallContext,
): Fit {
  if (ctx.unresolvedNative && isCsharpNativeInteger(param.type.replace(/\?$/u, '')))
    return 'unknown';
  if (arg.mode || param.mode === 'ref' || param.mode === 'out')
    return referenceArgumentFit(arg, param, type, ctx);
  if (arg.evidence?.typeofOperand) return typeObjectFit(arg.evidence.typeofOperand, type, ctx);
  type = arrayTypeName(type, ctx.declaration, ctx.scopes);
  if (
    arg.type === 'dynamic' &&
    findClassBindingInScope(ctx.caller, arg.type, ctx.scopes, undefined, {
      uniqueQualifiedNameFallback: false,
    })
  ) {
    return nominalFit(arg, type, ctx);
  }
  // Ordinary expression evidence proves that a contextual native cast denoted the builtin.
  const target = type.replace(/\?$/u, '');
  if (
    arg.evidence?.builtinNative &&
    canConvertNumeric(arg.type, target, false) &&
    !isNativeInteger(target)
  )
    return 'yes';
  return (
    spanArgumentFit(arg, param, type, ctx) ??
    arrayConversion(arg.type, type, ctx) ??
    builtinFit(arg, type) ??
    nominalFit(arg, type, ctx)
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
  // Reference arguments check identity before ordinary numeric conversions.
  // Resolve a qualified primitive at the declaration before that check.
  if (!p.variadic) return p.mode ? arrayTypeName(p.type, ctx.declaration, ctx.scopes) : p.type;
  const span = p.type.includes('Span')
    ? spanTypeAt(p.type, ctx.declaration, ctx.scopes)
    : undefined;
  if (normalArity || arg.name) {
    if (span)
      return normalSpanArgument(arg.type, span, (t) => spanTypeAt(t, ctx.caller, ctx.scopes))
        ? p.type
        : span.element;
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
  return span?.element ?? paramsArrayElement(p.type) ?? p.type;
}

function spanTypeAt(type: string, scope: ScopeId, scopes: ScopeResolutionIndexes) {
  const path = scopes.scopeTree.getScope(scope)?.filePath;
  return path ? invocationTypeNames(scopes)?.span(type, path, scope) : undefined;
}

/** Compare closed ref-like types in their own lexical scopes. A spelling alone
 * cannot distinguish a framework span from a user declaration with the same name. */
export function refLikeIdentity(
  type: string,
  scope: ScopeId,
  scopes: ScopeResolutionIndexes,
): string | undefined {
  const span = spanTypeAt(type, scope, scopes);
  if (span) return (span.readOnly ? 'ReadOnlySpan<' : 'Span<') + span.element + '>';
  const def = conversionType(scope, type, scopes, false);
  if (def && !def.typeParameters?.length && valueTypeOf(def, scopes) === 'ref') return def.nodeId;
}

/** An unknown argument still leaves the framework member in contention.
 * Only proved ref-like values cannot pass through an object parameter. */
export function isUnboxableArgument(
  arg: ExtensionArgument,
  caller: ScopeId,
  scopes: ScopeResolutionIndexes,
): boolean {
  if (arg.type === utf8StringLiteral || spanTypeAt(arg.type, caller, scopes)) return true;
  const def = argumentConversionType(caller, arg.type, scopes);
  return objectFit(def, scopes) === 'no';
}

// Map written arguments before testing conversions. Multiple positional arguments
// may consume the expanded params element. A named argument fills the slot once.
export function argumentSlots(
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
    const match = /^where(\p{ID_Continue}+):(class\??|struct)$/u.exec(clause);
    if (!match) return 'unknown';
    const actual = substitutions.get(match[1]);
    if (!actual) return 'unknown';
    const underlying = actual.replace(/\?$/u, '');
    const reference = underlying === 'string' || underlying === 'object';
    if (match[2] === 'struct' ? reference || actual !== underlying : !reference) return 'no';
  }
  return 'yes';
}

function explicitArguments(
  formals: NonNullable<SymbolDefinition['typeParameters']>,
  types: readonly string[],
  params: ExtensionParameter[],
  constraints: readonly string[],
): { fit: Fit; params: ExtensionParameter[] } {
  if (
    !types.length ||
    types.length !== formals.length ||
    types.some((type) => /^void\??$/u.test(type))
  )
    return { fit: 'no', params };
  // Substitution across declaration scopes requires a stable type identity.
  if (!types.every((type) => isCsharpReservedTypeKeyword(type.replace(/\?$/u, ''))))
    return { fit: 'unknown', params };
  const substitutions = new Map(formals.map((p, i) => [p.name, types[i]]));
  const fit = explicitConstraintFit(constraints, substitutions);
  return {
    fit,
    params: params.map((p) => ({ ...p, type: substitutions.get(p.type) ?? p.type })),
  };
}

/** A single ordinary T parameter is target-typed by the supplied method
 * argument. In particular, null and default need no inference here. */
export function explicitArgumentFit(
  method: SymbolDefinition,
  args: readonly ExtensionArgument[],
  types: readonly string[],
  ctx: CallContext,
): Fit | undefined {
  const facts = invocationFacts(method, ctx.scopes);
  const params = facts?.parameters;
  const formals = method.typeParameters;
  if (!formals?.length || types.length !== formals.length) return 'no';
  if (formals.length !== 1 || params?.length !== 1 || params[0].type !== formals[0].name)
    return undefined;
  if (!facts?.constraints) return 'unknown';
  const fixed = explicitArguments(formals, types, params, facts.constraints);
  if (fixed.fit !== 'yes') return fixed.fit;
  return matchExtensionArguments(args, fixed.params, ctx).fit;
}

/** A direct receiver can fix every argument before ordinary arguments
 * are considered. Otherwise infer from a single by-value input. */
export function genericArguments(
  def: SymbolDefinition,
  signature: ExtensionSignature,
  args: readonly ExtensionArgument[],
  explicit?: readonly string[],
  receiver?: readonly string[],
): { fit: Fit; params: ExtensionParameter[] } {
  if (receiver && signature.parameters.length === 1 && !signature.constraints.length)
    return { fit: 'yes', params: [] };
  const fixed = explicit ?? receiver;
  const params = signature.parameters.slice(1);
  if (fixed)
    return explicitArguments(def.typeParameters ?? [], fixed, params, signature.constraints);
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
    (!PREDEFINED.has(type) && type !== 'object')
  ) {
    return { fit: 'unknown', params };
  }
  const constraints = signature.constraints;
  if (
    constraints.length > 1 ||
    (constraints.length && constraints[0] !== 'where' + name + ':class')
  )
    return { fit: 'unknown', params };
  if (constraints.length && type !== 'string' && type !== 'object') return { fit: 'no', params };
  return { fit: 'yes', params: [{ ...params[0], type }] };
}

export function matchExtensionArguments(
  args: readonly ExtensionArgument[],
  params: readonly ExtensionParameter[],
  ctx: CallContext,
): ArgumentMatch {
  const slots = argumentSlots(args, params, ctx);
  if (!slots) return { fit: 'no', types: [] };
  const fits = new Set(
    slots.map((s, i) => {
      const target = s.type.replace(/\?$/u, '');
      if (ctx.extensionMethod && isNativeInteger(target)) {
        // The declaration retains its receiver at slot zero.
        const formal = ctx.extensionMethod.parameterTypeClasses?.[params.indexOf(s.parameter) + 1];
        if (!hasBuiltinParameterIdentity(target, formal)) return 'unknown';
      }
      const arg = args[i];
      if (
        !arg.integer &&
        ctx.argumentShapes?.[i]?.cv === 'none' &&
        canConvertNumeric(arg.type, target, true) &&
        !canConvertNumeric(arg.type, target, false)
      )
        return 'no';
      return argumentFit(arg, s.parameter, s.type, ctx);
    }),
  );
  let fit: Fit = 'yes';
  if (fits.has('unknown')) fit = 'unknown';
  if (fits.has('no')) fit = 'no';
  return { fit, types: slots.map((s) => s.type) };
}
