/**
 * Kotlin conversion ranking for overload narrowing (#4349).
 *
 * Kotlin has no implicit numeric widening, so between two of its basic types
 * identity applies. Integer constants can take their width from the expected
 * type, including `UInt` literals in a `ULong` context. An Int variable uses
 * `kotlin.Int` to preserve the distinction through the capture format.
 *   - 0: identity
 *   - 1: T to T?, or a nullable type to `Any?`
 *   - 2, 3: an `Int` literal to `Long` or `Long?`, behind even `Int?`
 *   - 2: a class argument to a nullable or non-null ancestor parameter
 *   - Infinity: disjoint basic types, a nullable value to a non-null type,
 *     or two classes whose known supertypes show no relation
 *   - undefined: anything else (a parameter below the argument's class, `Any`, `Number`, a literal to `Short` or
 *     `Byte`, which depends on its value, or a class whose declaration is
 *     not in scope)
 */

import {
  makeScopeId,
  type ReferenceSite,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  candidatesByArity,
  narrowOverloads,
  type ConversionRankFn,
} from '../../scope-resolution/passes/overload-narrowing.js';
import { findClassBindingInScope, isClassLike } from '../../scope-resolution/scope/walkers.js';
import { KOTLIN_LAMBDA, KOTLIN_UINT_LITERAL } from './argument-types.js';
import {
  inheritIntegerParameterTypes,
  integerParameterTypes,
  replaceIntegerParameterTypes,
} from './integer-types.js';
import { inheritLambdaTail } from './lambda-types.js';
import { kotlinArityCompatibility } from './arity.js';
import { isSameKotlinClass, kotlinStarImportedClass, onlyNominalBases } from './classes.js';
import { BASIC_TYPES } from './standard-types.js';
import { canonicalName } from './identifiers.js';
import { kotlinNominalType } from './nullable-heritage.js';

// Keep the original reference as the key so rename and call resolution
// see the same site after named arguments have been linked.
const namedValues = new WeakMap<ReferenceSite, readonly string[]>();

export function setKotlinNamedArgumentTypes(site: ReferenceSite, values: readonly string[]) {
  namedValues.set(site, values);
}

export function kotlinNamedArgumentTypes(site: ReferenceSite) {
  return site.namedArguments?.length ? namedValues.get(site) : undefined;
}

function nullableRank(argument: string, paramType: string): number | undefined {
  if (!paramType.endsWith('?')) return Infinity;
  if (paramType === 'Any?') {
    const base = argument.slice(0, -1);
    // A matching ancestor is more specific than Any?. Keep Any? behind
    // that rank so Child? still selects choose(Base?) over choose(Any?).
    if (
      !BASIC_TYPES.has(base) &&
      base !== 'Any' &&
      base !== 'kotlin.Int' &&
      !base.startsWith('(') &&
      !base.startsWith('<')
    )
      return 4;
    return 1;
  }
  // Identity was checked first. Sharing null does not make two distinct
  // basic types substitutable, even when both parameters accept null.
  return BASIC_TYPES.has(argument.slice(0, -1)) && BASIC_TYPES.has(paramType.slice(0, -1))
    ? Infinity
    : undefined;
}

// <Int:nodeId> identifies a user declaration named Int. A signed literal
// is represented by plain Int and can still take its width from the parameter.
function differentIntegerTypes(argument: string, paramType: string): boolean {
  return (
    (argument.startsWith('<Int:') && BASIC_TYPES.has(paramType.replace(/\?$/, ''))) ||
    (paramType.startsWith('<Int:') && BASIC_TYPES.has(argument.replace(/\?$/, '')))
  );
}

function unqualifiedInteger(type: string): string {
  if (type === KOTLIN_UINT_LITERAL) return 'UInt';
  return type === 'kotlin.Int' || type === 'kotlin.Int?' ? type.slice('kotlin.'.length) : type;
}

function integerConstantRank(unsigned: boolean, paramType: string): number | undefined {
  const parameter = paramType.replace(/\?$/, '');
  if (parameter === (unsigned ? 'ULong' : 'Long')) return paramType === parameter ? 2 : 3;
  // Smaller types require checking the actual value against their range.
  if (parameter === (unsigned ? 'UShort' : 'Short') || parameter === (unsigned ? 'UByte' : 'Byte'))
    return undefined;
  return BASIC_TYPES.has(parameter) ? Infinity : undefined;
}

function rankKotlinConversion(argType: string, paramType: string): number | undefined {
  const argument = unqualifiedInteger(argType);
  paramType = unqualifiedInteger(paramType);
  if (argument === paramType) return 0;
  if (differentIntegerTypes(argument, paramType)) return Infinity;
  if (argument.startsWith('(')) return callbackConversion(argument, paramType);
  if (argument.endsWith('?')) return nullableRank(argument, paramType);
  const parameter = paramType.replace(/\?$/, '');
  if (argument === parameter) return 1;
  if (argType === 'Int' || argType === KOTLIN_UINT_LITERAL)
    return integerConstantRank(argType === KOTLIN_UINT_LITERAL, paramType);
  return BASIC_TYPES.has(argument) && BASIC_TYPES.has(parameter) ? Infinity : undefined;
}

export function declarationTypeScope(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): ScopeId | undefined {
  const local =
    def.declarationRange &&
    makeScopeId({
      filePath: def.filePath,
      range: def.declarationRange,
      kind: 'Function',
    });
  return (local && scopes.scopeTree.getScope(local)?.id) ?? scopes.moduleScopes.get(def.filePath);
}

function canonicalTypeName(name: string): string {
  return name
    .split('.')
    .map((part) => canonicalName(part))
    .join('.');
}

function lookupClassBinding(
  name: string,
  scope: ScopeId,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition | undefined {
  const existing = scopes.defs.get(name);
  if (existing && isClassLike(existing.type)) return existing;
  const found = findClassBindingInScope(scope, name, scopes, undefined, {
    purpose: 'type',
    uniqueQualifiedNameFallback: name.includes('.'),
  });
  return (
    found ?? nestedClassBinding(name, scope, scopes) ?? kotlinStarImportedClass(name, scope, scopes)
  );
}

function kotlinClassBinding(
  name: string,
  scope: ScopeId,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition | undefined {
  const direct = lookupClassBinding(name, scope, scopes);
  if (direct) return direct;
  // Simple escaped names are stored without backticks. Qualified spellings
  // can still resolve with the source backticks intact.
  const lookup = canonicalTypeName(name);
  return lookup === name ? undefined : lookupClassBinding(lookup, scope, scopes);
}

// Outer.LogA is a nested classifier. Package-style lookup does not walk
// into the owner class when the caller is outside that class.
function nestedClassBinding(
  name: string,
  scope: ScopeId,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition | undefined {
  const parts = name.split('.');
  if (parts.length < 2 || parts.some((part) => !part)) return;
  let owner = findClassBindingInScope(scope, parts[0]!, scopes, undefined, {
    purpose: 'type',
    uniqueQualifiedNameFallback: false,
  });
  if (!owner) return;
  for (const part of parts.slice(1)) {
    if (!owner.declarationRange) return;
    const classScope = makeScopeId({
      filePath: owner.filePath,
      range: owner.declarationRange,
      kind: 'Class',
    });
    const nested = scopes.scopeTree
      .getScope(classScope)
      ?.bindings.get(part)
      ?.find((binding) => isClassLike(binding.def.type))?.def;
    if (!nested || nested.ownerId !== owner.nodeId) return;
    owner = nested;
  }
  return owner;
}

// Rank by the class a spelling denotes, not by the caller's import name.
// Parameter types belong to the declaration; argument types belong to the call.
function kotlinClassIdentity(
  type: string,
  scope: ScopeId | undefined,
  scopes: ScopeResolutionIndexes,
): string {
  if (!type || !scope || type.startsWith('<')) return type;
  const nullable = type.endsWith('?');
  const base = nullable ? type.slice(0, -1) : type;
  if (isClassLike(scopes.defs.get(base)?.type)) return type;
  const nominal = kotlinNominalType(base);
  if (
    !nominal ||
    BASIC_TYPES.has(nominal) ||
    nominal === 'Any' ||
    nominal === 'kotlin.Int' ||
    nominal.includes('<')
  )
    return type;
  const owner = kotlinClassBinding(nominal, scope, scopes);
  if (!owner) return type;
  return nullable ? owner.nodeId + '?' : owner.nodeId;
}

function kotlinRankedOverloadView(
  methods: readonly SymbolDefinition[],
  site: ReferenceSite,
  named: readonly string[] | undefined,
  scopes: ScopeResolutionIndexes,
): {
  readonly methods: readonly SymbolDefinition[];
  readonly site: ReferenceSite;
  readonly named: readonly string[] | undefined;
} {
  const argumentTypes = (named ?? site.argumentTypes)?.map((type) =>
    kotlinClassIdentity(type, site.inScope, scopes),
  );
  let rankedSite = site;
  if (argumentTypes !== undefined) {
    rankedSite = named ? { ...site } : { ...site, argumentTypes };
  }
  if (named && argumentTypes) setKotlinNamedArgumentTypes(rankedSite, argumentTypes);
  return {
    methods: methods.map((def) => {
      const types = integerParameterTypes(def) ?? def.declaredParameterTypes ?? def.parameterTypes;
      if (!types) return def;
      const scope = declarationTypeScope(def, scopes);
      const declaredParameterTypes = types.map((type) => kotlinClassIdentity(type, scope, scopes));
      if (declaredParameterTypes.every((type, index) => type === types[index])) return def;
      const ranked = { ...def, declaredParameterTypes };
      // Named and vararg views read the integer parameter list first.
      // Copying the original spellings would drop declaration-scoped ids.
      if (integerParameterTypes(def)) replaceIntegerParameterTypes(ranked, declaredParameterTypes);
      else inheritIntegerParameterTypes(def, ranked);
      inheritLambdaTail(def, ranked);
      return ranked;
    }),
    site: rankedSite,
    named: named ? argumentTypes : undefined,
  };
}

// Class arguments convert to a matching nullable parameter. A different
// class is inapplicable once both names resolve and neither is an ancestor.
function kotlinNominalConversion(
  argType: string,
  paramType: string,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  smartCasts: boolean,
): number | undefined {
  const argument = argType.replace(/\?$/, '');
  const parameter = paramType.replace(/\?$/, '');
  const argumentName = kotlinNominalType(argument) ?? argument;
  const parameterName = kotlinNominalType(parameter) ?? parameter;
  if (!argumentName || !parameterName || argumentName === parameterName) return;
  if (BASIC_TYPES.has(argumentName) || BASIC_TYPES.has(parameterName)) return;
  if (argumentName === 'Any' || parameterName === 'Any') return;
  const argClass = kotlinClassBinding(argumentName, site.inScope, scopes);
  // The ranked view already resolved the parameter where it is declared. A spelling
  // left there, such as a type parameter, may name an unrelated class at the call.
  const paramClass = scopes.defs.get(parameterName);
  if (!argClass || !paramClass) return;
  if (isSameKotlinClass(argClass, paramClass)) return 1;
  const isParameterClass = (id: string) => {
    const ancestor = scopes.defs.get(id);
    return ancestor !== undefined && isSameKotlinClass(ancestor, paramClass);
  };
  if (scopes.methodDispatch.mroFor(argClass.nodeId).some(isParameterClass)) return 2;
  // A smart cast may have narrowed the argument to the parameter's subclass.
  if (smartCasts && scopes.methodDispatch.mroFor(paramClass.nodeId).includes(argClass.nodeId))
    return;
  return onlyNominalBases(argClass, scopes) ? Infinity : undefined;
}

// Check the arity of simple callback types without inferring a result
// from the body. Only zero or one parameter (`it`) can be implicit.
function callbackArity(type: string): number | undefined {
  const match = /^\(([\w,]*)\)->\w+\??$/.exec(type.replaceAll(/\s/g, ''));
  if (!match) return;
  return match[1] ? match[1].split(',').length : 0;
}

export function acceptsLambda(type: string, arg: string): boolean | undefined {
  const arity = callbackArity(type);
  if (arity === undefined) return BASIC_TYPES.has(type.replace(/\?$/, '')) ? false : undefined;
  return arg === KOTLIN_LAMBDA ? arity <= 1 : arg === KOTLIN_LAMBDA + arity;
}

// A numeric conversion in another slot can move a matching lambda into
// conversion ranking. A callback with the wrong arity is still impossible.
function callbackConversion(argument: string, parameter: string): number | undefined {
  const arity = callbackArity(argument);
  if (arity !== undefined && acceptsLambda(parameter, KOTLIN_LAMBDA + arity) === false)
    return Infinity;
}

export function isKotlinLambda(arg: string): boolean {
  return arg.startsWith(KOTLIN_LAMBDA);
}

// A lambda can exclude a scalar or a callback with the wrong arity. Keep
// its type opaque if the remaining overloads give it different contexts.
function commonLambdaType(
  methods: readonly SymbolDefinition[],
  arg: string,
  index: number,
  named: boolean,
): string {
  let expected: string | undefined;
  for (const method of methods) {
    const type = method.parameterTypes?.[index];
    if (!type) return '';
    const accepts = acceptsLambda(type, arg);
    if (accepts === false) continue;
    if (accepts === undefined || (expected !== undefined && type !== expected)) return '';
    expected = type;
  }
  // Only a label-bound slot can reject the original marker here. A trailing
  // lambda may still skip a default parameter when checking a constructor.
  return expected ?? (named ? arg : '');
}

// An incompatible value (including a spread element) cannot supply a
// competing callback context. Retain every uncertain conversion.
function acceptsValues(def: SymbolDefinition, args: readonly string[]): boolean {
  const types = def.declaredParameterTypes ?? def.parameterTypes;
  return args.every((arg, index) => {
    const parameter = types?.[index];
    return (
      !arg || !parameter || isKotlinLambda(arg) || rankKotlinConversion(arg, parameter) !== Infinity
    );
  });
}

export function kotlinOverloadArguments(
  methods: readonly SymbolDefinition[],
  site: ReferenceSite,
  named?: readonly string[],
): readonly string[] | undefined {
  const args = named ?? site.argumentTypes;
  // Named values are not positional evidence. The arity hook binds their
  // labels and verifies required parameters. The argument view below
  // binds a trailing lambda independently of the vararg it follows.
  if (!named && methods[0]?.type === 'Function' && site.callForm === 'free') {
    if (site.namedArguments?.length) return;
    const spread = site.spreadArguments?.firstPositional;
    if (spread !== undefined && !site.hasTrailingLambda) return args?.slice(0, spread);
  }
  if (!args?.some(isKotlinLambda)) return args;
  const choices = candidatesByArity(methods, site.arity, (def) =>
    kotlinArityCompatibility(def, site),
  );
  const parameters = named
    ? choices.map((def) => namedParameterView(def, site, named))
    : argumentViews(choices, args.length, site.hasTrailingLambda === true);
  const views = parameters.filter((def) => acceptsValues(def, args));
  return args.map((arg, i) =>
    isKotlinLambda(arg) ? commonLambdaType(views, arg, i, named !== undefined) : arg,
  );
}

// Positional arguments stop advancing at a vararg. A lambda outside
// parentheses always binds the final parameter, skipping omitted defaults.
function argumentViews(
  candidates: readonly SymbolDefinition[],
  count: number,
  trailingLambda: boolean,
): readonly SymbolDefinition[] {
  if (
    !trailingLambda &&
    !candidates.some((def) => def.variadicParameter || integerParameterTypes(def))
  )
    return candidates;
  const positional = count - Number(trailingLambda);
  return candidates.map((candidate) => {
    const linked = integerParameterTypes(candidate);
    const def = linked ? { ...candidate, declaredParameterTypes: [...linked] } : candidate;
    const index = def.variadicParameter?.index;
    const types = def.declaredParameterTypes ?? def.parameterTypes;
    const size = def.parameterNames?.length;
    if (!size || !types || types.length < size) return def;
    if (index === undefined && (!trailingLambda || size === count)) return def;
    const parameterTypes = types.slice(0, Math.min(index ?? positional, positional));
    if (index !== undefined) {
      if (!types[index] || types[size - 1] === 'vararg') return def;
      while (parameterTypes.length < positional) parameterTypes.push(types[index]);
    }
    if (trailingLambda) parameterTypes.push(types[size - 1]);
    return { ...def, parameterTypes, declaredParameterTypes: undefined };
  });
}

// A named vararg can take the whole array. With a spread, capture already
// supplied its element type and the ordinary parameter type applies.
function varargArrayType(type: string | undefined): string {
  if (!type) return '';
  const element = unqualifiedInteger(type);
  return element !== 'String' && BASIC_TYPES.has(element) ? element + 'Array' : 'Array';
}

function namedParameterView(def: SymbolDefinition, site: ReferenceSite, args: readonly string[]) {
  const names = def.parameterNames;
  const types = integerParameterTypes(def) ?? def.declaredParameterTypes ?? def.parameterTypes;
  if (!names || !types) return { ...def, parameterTypes: [], declaredParameterTypes: undefined };
  const parameterTypes = kotlinCallParameterTypes(site, args, types, names, def.variadicParameter);
  return { ...def, parameterTypes, declaredParameterTypes: undefined };
}

// Project a constructor or function signature into source argument order.
export function kotlinCallParameterTypes(
  site: ReferenceSite,
  args: readonly string[],
  types: readonly string[],
  names: readonly string[],
  vararg?: { readonly name: string; readonly index: number },
) {
  // Positional values repeat the vararg element type. A label can skip the
  // vararg entirely, and an outside lambda always fills the final slot.
  const limit = vararg && !site.namedArguments?.includes(vararg.name) ? vararg.index : args.length;
  const parameterTypes = args.map((_, i) => types[Math.min(i, limit)] ?? '');
  if (site.hasTrailingLambda) parameterTypes[args.length - 1] = types[names.length - 1] ?? '';
  if (!site.namedArguments?.length) return parameterTypes;
  const slots = new Map(names.map((name, index) => [name, types[index]]));
  if (vararg && !site.spreadArguments?.names?.includes(vararg.name))
    slots.set(vararg.name, varargArrayType(types[vararg.index]));
  site.namedArguments.forEach((name, index) => {
    const position = site.namedArgumentPositions?.[index] ?? index;
    parameterTypes[position] = slots.get(name) ?? '';
  });
  return parameterTypes;
}

/** The argument has already been paired with a specific parameter. */
export function kotlinParameterRank(arg: string, param: string) {
  if (isKotlinLambda(arg) && acceptsLambda(param, arg) === false) return Infinity;
  return rankKotlinConversion(arg, param);
}

function conversionRank(
  trailingLambda: boolean,
  named?: ReferenceSite,
  site?: ReferenceSite,
  scopes?: ScopeResolutionIndexes,
  smartCasts = true,
): ConversionRankFn {
  const rank = (arg: string, param: string) => {
    const base = named ? kotlinParameterRank(arg, param) : rankKotlinConversion(arg, param);
    if (base !== undefined || site === undefined || scopes === undefined) return base;
    return kotlinNominalConversion(arg, param, site, scopes, smartCasts) ?? base;
  };
  return Object.assign(rank, {
    ranksDeclaredParameterTypes: true,
    unknownArgumentsAreOpaque: true,
    // A sole member (including a generated setter) needs no overload choice.
    rankOverloadedReceiversOnly: true,
    variadicOverloads(candidates: readonly SymbolDefinition[], args: readonly string[]) {
      if (named) return candidates.map((def) => namedParameterView(def, named, args));
      return argumentViews(candidates, args.length, trailingLambda);
    },
  });
}

export const kotlinConversionRank = conversionRank(false);
const trailingLambdaRank = conversionRank(true);

export function kotlinCallRank(
  site: ReferenceSite,
  named = false,
  scopes?: ScopeResolutionIndexes,
  smartCasts = true,
): ConversionRankFn {
  if (scopes) {
    const labeled = named ? site : undefined;
    return conversionRank(site.hasTrailingLambda === true, labeled, site, scopes, smartCasts);
  }
  if (named) return conversionRank(false, site);
  return site.hasTrailingLambda ? trailingLambdaRank : kotlinConversionRank;
}

/** Narrow by argument types. A smart cast explains the call only when no candidate fits without one. */
export function narrowKotlinOverloads(
  methods: readonly SymbolDefinition[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  rank?: ConversionRankFn,
) {
  const view = kotlinRankedOverloadView(methods, site, kotlinNamedArgumentTypes(site), scopes);
  const args = kotlinOverloadArguments(view.methods, view.site, view.named);
  const narrow = (smartCasts: boolean) =>
    narrowOverloads(view.methods, view.site.arity, args, {
      providerArity: (def) => kotlinArityCompatibility(def, view.site),
      conversionRankFn:
        rank ?? kotlinCallRank(view.site, view.named !== undefined, scopes, smartCasts),
      incompatibleConversionsAreFinal: true,
    });
  const strict = narrow(false);
  return { ...(strict.candidates.length ? strict : narrow(true)), args };
}
