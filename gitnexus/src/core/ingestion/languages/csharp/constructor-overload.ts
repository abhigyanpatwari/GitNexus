import type { SymbolDefinition } from 'gitnexus-shared';
import type {
  ConstructorCallSite,
  ReceiverMemberResolution,
} from '../../scope-resolution/contract/scope-resolver.js';
import {
  accessibleDeclaration,
  constructorRefusal,
  type ConstructorAccess,
} from './constructor-access.js';
import {
  betterTarget,
  constructorOperand,
  implicitConversion,
  type ConstructorTypeContext,
  type ConversionContext,
  type Match,
  type Operand,
} from './constructor-conversions.js';
import { castArgument } from './constructor-casts.js';
import { concreteList, spanConversionPreference } from './constructor-collections.js';
import { csharpArraySuffix, csharpParameterMode } from './heritage-type-shape.js';
import { canonicalName } from './identifiers.js';
import { csharpArityCompatibility } from './arity.js';

export type { ConstructorTypeContext } from './constructor-conversions.js';

interface Argument {
  readonly type: Operand;
  readonly invalidReason?: string;
  readonly mode?: string;
  readonly name?: string;
  readonly constant?: string | null;
  readonly constantBranches?: NonNullable<
    ConstructorCallSite['site']['argumentDetails']
  >[number]['constantBranches'];
}
interface Formal {
  readonly type: Operand;
  readonly mode?: string;
  readonly genericParameter: boolean;
}
interface Candidate {
  readonly definition: SymbolDefinition;
  /** Formals in call-site argument order, after named binding and expansion. */
  readonly parameters: readonly Formal[];
  readonly expanded: boolean;
  readonly count: number;
  readonly omitted: number;
  readonly match: Match;
}

function argumentConversion(arg: Argument, formal: Formal, conversions: ConversionContext): Match {
  if (arg.mode !== undefined || formal.mode === 'ref' || formal.mode === 'out') {
    const readonlyReference = formal.mode === 'in' && arg.mode === 'ref';
    if (arg.mode !== formal.mode && !readonlyReference) return 'inapplicable';
    if (!arg.type.identity || !formal.type.identity) return 'unknown';
    return arg.type.identity === formal.type.identity ? 'applicable' : 'inapplicable';
  }
  const direct = implicitConversion(arg.type, formal.type, conversions, arg.constant);
  if (!arg.constantBranches || direct !== 'inapplicable') return direct;
  const matches = new Set(
    arg.constantBranches.map((value) =>
      implicitConversion(arg.type, formal.type, conversions, value),
    ),
  );
  if (matches.has('inapplicable')) return 'inapplicable';
  return matches.has('unknown') ? 'unknown' : 'applicable';
}

function variadic(def: SymbolDefinition): boolean {
  return def.parameterTypes?.includes('params') === true;
}

function fitsArity(def: SymbolDefinition, arity: number): boolean {
  if (arity < (def.requiredParameterCount ?? 0)) return false;
  return variadic(def) || def.parameterCount === undefined || arity <= def.parameterCount;
}

function formalAt(text: string, context: ConstructorTypeContext, def: SymbolDefinition): Formal {
  const prefix = csharpParameterMode.exec(text)?.[0] ?? '';
  const spelling = text.slice(prefix.length);
  return {
    type: constructorOperand(spelling, context, def),
    // Callers can pass a readonly reference using in, ref or an omitted modifier.
    mode: prefix.includes('readonly') ? 'in' : prefix.trim() || undefined,
    genericParameter: context.substitutions.has(csharpArraySuffix(spelling)?.element ?? spelling),
  };
}

function parameterSlot(
  arg: Argument,
  index: number,
  def: SymbolDefinition,
  count: number,
  expanded: boolean,
): number {
  if (arg.name) {
    const name = canonicalName(arg.name);
    return def.parameterNames?.findIndex((parameter) => canonicalName(parameter) === name) ?? -1;
  }
  return expanded ? Math.min(index, count - 1) : index;
}

function allRequiredSupplied(
  def: SymbolDefinition,
  used: ReadonlySet<number>,
  count: number,
  expanded: boolean,
): boolean {
  const required = def.requiredParameterCount ?? 0;
  for (let i = 0; i < required; i++) if (!used.has(i)) return false;
  return expanded || !variadic(def) || used.has(count - 1);
}

/** A named argument permits subsequent positional arguments only in declaration order.
 * An explicitly named params parameter consumes the entire tail. */
function argumentPositions(
  args: readonly Argument[],
  def: SymbolDefinition,
  count: number,
  expanded: boolean,
): number[] | undefined {
  const used = new Set<number>();
  const result: number[] = [];
  let namedOutOfOrder = false;
  for (const [i, arg] of args.entries()) {
    if (!arg.name && namedOutOfOrder) return undefined;
    const slot = parameterSlot(arg, i, def, count, expanded);
    if (slot < 0 || slot >= count) return undefined;
    const tail = expanded && slot === count - 1;
    if (arg.name && tail && i + 1 < args.length) return undefined;
    if (used.has(slot) && (arg.name || !tail)) return undefined;
    namedOutOfOrder ||= !!arg.name && slot !== i;
    used.add(slot);
    result.push(slot);
  }
  return allRequiredSupplied(def, used, count, expanded) ? result : undefined;
}

function candidateForm(
  def: SymbolDefinition,
  formals: readonly Formal[],
  args: readonly Argument[],
  conversions: ConversionContext,
  expanded: boolean,
): Candidate | undefined {
  const positions = argumentPositions(args, def, formals.length, expanded);
  if (!positions) return undefined;
  const last = formals.length - 1;
  const parameters = positions.map((i) => formals[i]);
  if (expanded) {
    const element = formals[last]?.type.element;
    if (!element || formals[last].type.rank !== '[]') {
      return {
        definition: def,
        parameters,
        expanded,
        count: formals.length,
        omitted: 0,
        match: 'unknown',
      };
    }
    for (const [i, position] of positions.entries()) {
      if (position === last) parameters[i] = { ...formals[last], type: element };
    }
  }
  const matches = new Set(
    args.map((arg, i) => argumentConversion(arg, parameters[i], conversions)),
  );
  if (matches.has('inapplicable')) return undefined;
  const supplied = new Set(positions);
  if (expanded) supplied.add(last);
  return {
    definition: def,
    parameters,
    expanded,
    count: formals.length,
    omitted: formals.length - supplied.size,
    match: matches.has('unknown') ? 'unknown' : 'applicable',
  };
}

function applicability(
  def: SymbolDefinition,
  args: readonly Argument[],
  conversions: ConversionContext,
): Candidate | undefined {
  const raw = def.declaredParameterTypes ?? def.parameterTypes ?? [];
  const formals = raw.filter((t) => t !== 'params').map((t) => formalAt(t, conversions, def));
  const normal = candidateForm(def, formals, args, conversions, false);
  if (normal?.match === 'applicable' || !variadic(def)) return normal;
  const expanded = candidateForm(def, formals, args, conversions, true);
  return normal ?? expanded;
}

function conversionPreference(
  actual: Operand,
  left: Operand,
  right: Operand,
  conversions: ConversionContext,
): number {
  if (left.identity !== undefined && left.identity === right.identity) return 0;
  if (actual.identity !== undefined) {
    if (actual.identity === left.identity) return 1;
    if (actual.identity === right.identity) return -1;
  }
  const spanPreference = spanConversionPreference(actual, left, right);
  if (spanPreference !== undefined) return spanPreference;
  if (betterTarget(left, right, conversions)) return 1;
  return betterTarget(right, left, conversions) ? -1 : 0;
}

function equivalentTie(left: Candidate, right: Candidate, args: readonly Argument[]): boolean {
  if (left.expanded !== right.expanded) return !left.expanded;
  if (left.expanded && left.count !== right.count) return left.count > right.count;
  const moreSpecific = (candidate: Candidate, rival: Candidate) =>
    candidate.parameters.some(
      (p, i) => !p.genericParameter && rival.parameters[i].genericParameter,
    );
  const specificLeft = moreSpecific(left, right);
  const specificRight = moreSpecific(right, left);
  if (specificLeft || specificRight) return specificLeft && !specificRight;
  if ((left.omitted === 0) !== (right.omitted === 0)) return left.omitted === 0;
  // With the modifier omitted, passing by value is better than passing by readonly reference.
  const valueModes = (candidate: Candidate) =>
    candidate.parameters.every((p, i) => p.mode === args[i].mode);
  return valueModes(left) && !valueModes(right);
}

/** One better conversion wins only if no other argument prefers the rival.
 * Member tie-breakers require equivalent effective parameter type sequences. */
function better(
  left: Candidate,
  right: Candidate,
  args: readonly Argument[],
  conversions: ConversionContext,
): boolean {
  const preferences = new Set(
    args.map((arg, i) =>
      conversionPreference(
        arg.type,
        left.parameters[i].type,
        right.parameters[i].type,
        conversions,
      ),
    ),
  );
  if (preferences.has(-1)) return false;
  if (preferences.has(1)) return true;
  return (
    left.parameters.every(
      (p, i) =>
        p.type.identity !== undefined && p.type.identity === right.parameters[i].type.identity,
    ) && equivalentTie(left, right, args)
  );
}

function bestApplicable(
  viable: readonly Candidate[],
  args: readonly Argument[],
  conversions: ConversionContext,
) {
  return viable.find(
    (c) =>
      c.match === 'applicable' &&
      viable.every((other) => c === other || better(c, other, args, conversions)),
  );
}

/** Every method type parameter must be inferable from a supplied argument
 * when the call writes no type arguments. Return types cannot supply it. */
function mayInferMethodTypes(
  def: SymbolDefinition,
  args: readonly Argument[],
  context: ConstructorTypeContext,
): boolean {
  const parameters = def.declaredParameterTypes ?? def.parameterTypes;
  if (!def.typeParameters?.length || !parameters) return true;
  const formals = parameters.filter((type) => type !== 'params');
  const positions =
    argumentPositions(args, def, formals.length, false) ??
    (variadic(def) ? argumentPositions(args, def, formals.length, true) : undefined);
  // Incomplete parameter metadata cannot rule out an inferred overload.
  if (!positions) return true;
  const names = new Set<string>();
  for (const [index, position] of positions.entries()) {
    const source = args[index].type;
    // Untyped null/default supply no bounds. An unknown source or a declared
    // class could still supply them, including through a constructed base.
    if (source.category === 'literal') continue;
    const formal = formals[position].replace(csharpParameterMode, '');
    if (
      source.category !== 'unknown' &&
      !source.parts &&
      source.collection?.path !== concreteList &&
      context.collectionTypeOf?.(formal, def)?.path === concreteList
    )
      continue;
    for (const name of canonicalName(formal).match(/\p{ID_Continue}+/gu) ?? []) names.add(name);
  }
  return def.typeParameters.every((param) => names.has(canonicalName(param.name)));
}

export function selectLiteralMethod(
  candidates: readonly SymbolDefinition[],
  call: ConstructorCallSite,
  context: ConstructorTypeContext,
): ReceiverMemberResolution {
  const conversions = { ...context, scopes: call.scopes };
  const args = callArguments(call, conversions);
  const explicitTypes = call.site.typeArguments?.length;
  const eligible = candidates.filter(
    (def) =>
      csharpArityCompatibility(def, call.site) !== 'incompatible' &&
      (explicitTypes
        ? def.typeParameters?.length === explicitTypes
        : mayInferMethodTypes(def, args, context)),
  );
  const ids = eligible.map((def) => def.nodeId);
  if (!eligible.length || args.some((arg) => arg.invalidReason))
    return { kind: 'inapplicable', candidateIds: ids };
  if (
    args.some((arg) => arg.type.category === 'unknown') ||
    eligible.some((def) => def.typeParameters?.length)
  )
    return { kind: 'unknown', candidateIds: ids };
  const viable = eligible.flatMap((def) => applicability(def, args, conversions) ?? []);
  const winner = bestApplicable(viable, args, conversions);
  if (winner) return { kind: 'resolved', definition: winner.definition };
  if (!viable.length) return { kind: 'inapplicable', candidateIds: ids };
  return {
    kind: viable.some((c) => c.match === 'unknown') ? 'unknown' : 'ambiguous',
    candidateIds: viable.map((c) => c.definition.nodeId),
  };
}

function selectApplicable(
  viable: readonly Candidate[],
  args: readonly Argument[],
  conversions: ConversionContext,
): ReceiverMemberResolution {
  const winner = bestApplicable(viable, args, conversions);
  if (winner) return { kind: 'resolved', definition: winner.definition };
  const definitions = viable.map((c) => c.definition);
  if (viable.some((c) => c.match === 'unknown'))
    return constructorRefusal('constructor conversion is not proven', definitions, 'unknown');
  return constructorRefusal('ambiguous constructor overload', definitions, 'ambiguous');
}

function implicitDefault(
  parts: readonly SymbolDefinition[],
  instances: readonly SymbolDefinition[],
): boolean {
  if (instances.length === 0) return true;
  const valueType = parts.some(
    (p) => p.type === 'Struct' || p.valueNamespaceRestrictions?.includes('struct'),
  );
  return valueType && !instances.some((ctor) => !variadic(ctor) && ctor.parameterCount === 0);
}

function withElementConstants(
  type: Operand,
  constants: NonNullable<
    ConstructorCallSite['site']['argumentDetails']
  >[number]['elementConstants'],
): Operand {
  if (!constants?.length || type.tuple?.length !== constants.length) return type;
  const tuple = type.tuple.map((element, i) => {
    const value = constants[i];
    if (value === null) return element;
    return typeof value === 'string'
      ? { ...element, elementConstant: value }
      : withElementConstants(element, value);
  });
  return { ...type, tuple };
}

function callArguments(call: ConstructorCallSite, context: ConversionContext): Argument[] {
  return (call.site.argumentTypes ?? []).map((spelling, i) => {
    const details = call.site.argumentDetails?.[i];
    const conversion = details?.conversion;
    const source = conversion?.source ?? spelling;
    const value = !source && details?.lookup ? context.argumentValue?.(details.lookup) : undefined;
    const required = details?.requiredBuiltin;
    // A contextual cast is evidence only when its target denotes the builtin at this call site.
    const proven = !required || context.isBuiltinType?.(required);
    const input = proven ? (value?.type ?? source) : '';
    const argument = conversion
      ? castArgument(conversion, input, context)
      : {
          type: withElementConstants(constructorOperand(input, context), details?.elementConstants),
        };
    const constant =
      details?.constantValue ?? value?.constantValue ?? (value?.isConstant ? null : undefined);
    return {
      ...argument,
      mode: details?.mode,
      constantBranches: details?.constantBranches,
      name: details?.name,
      constant: conversion ? undefined : constant,
    };
  });
}

function declaresCopy(def: SymbolDefinition, type: Operand, context: ConversionContext): boolean {
  const raw = def.declaredParameterTypes ?? def.parameterTypes;
  if (raw?.length !== 1 || !type.identity) return false;
  const formal = formalAt(raw[0], context, def);
  return !formal.mode && formal.type.identity === type.identity;
}

/** A record class without a declared copy constructor has a protected copy
 * constructor. Its source declaration is the record, just as for an implicit default. */
function recordCopy(
  record: SymbolDefinition,
  spelling: string,
  constructors: readonly SymbolDefinition[],
  arg: Argument,
  context: ConversionContext,
): Candidate | undefined {
  if (arg.name && canonicalName(arg.name) !== 'original') return undefined;
  const type = constructorOperand(spelling, context);
  if (constructors.some((def) => declaresCopy(def, type, context))) return undefined;
  const parameter: Formal = { type, genericParameter: false };
  const match = argumentConversion(arg, parameter, context);
  if (match === 'inapplicable') return undefined;
  return {
    definition: record,
    parameters: [parameter],
    expanded: false,
    count: 1,
    omitted: 0,
    match,
  };
}

function acceptsArgumentCount(def: SymbolDefinition, args: readonly Argument[]): boolean {
  const names = def.parameterNames;
  if (!variadic(def) || !names || args.length <= names.length) return true;
  const tail = names.at(-1);
  const named = args.findIndex((arg) => arg.name && canonicalName(arg.name) === tail);
  return named < 0 || !args.slice(named + 1).some((arg) => !arg.name);
}

interface CopyConstructor {
  readonly candidate?: Candidate;
  readonly accessible: boolean;
}

function chooseAccessible(
  candidates: readonly Candidate[],
  args: readonly Argument[],
  conversions: ConversionContext,
  copy?: CopyConstructor,
): ReceiverMemberResolution {
  const result = selectApplicable(candidates, args, conversions);
  // When every visible alternative needs optional arguments, the inaccessible
  // copy constructor supplies the exact-arity diagnostic on a failed lookup.
  if (
    result.kind === 'ambiguous' &&
    copy?.candidate?.match === 'applicable' &&
    !copy.accessible &&
    candidates.every((c) => c.omitted > 0)
  )
    return constructorRefusal('inaccessible constructor', [copy.candidate.definition]);
  return result;
}

function chooseConstructor(
  candidates: readonly SymbolDefinition[],
  args: readonly Argument[],
  conversions: ConversionContext,
  parts: readonly SymbolDefinition[],
  access: ConstructorAccess,
  copy?: CopyConstructor,
): ReceiverMemberResolution {
  const visible = new Set(
    candidates.filter((def) => accessibleDeclaration([def], parts, access, true)),
  );
  const viable = candidates.flatMap((def) => applicability(def, args, conversions) ?? []);
  const accessible = viable.filter((c) => visible.has(c.definition));
  if (copy?.candidate) {
    viable.push(copy.candidate);
    if (copy.accessible) accessible.push(copy.candidate);
  }
  if (accessible.length) return chooseAccessible(accessible, args, conversions, copy);
  const hidden = selectApplicable(viable, args, conversions);
  if (hidden.kind === 'resolved')
    return constructorRefusal('inaccessible constructor', [hidden.definition]);
  if (!copy?.accessible && ![...visible].some((def) => acceptsArgumentCount(def, args)))
    return constructorRefusal('constructor argument count', candidates);
  return constructorRefusal('constructor argument types', candidates);
}

/** Evidence is stored in source order, before named arguments are mapped to parameters. */
function unverifiedStackArgument(
  call: ConstructorCallSite,
  args: readonly Argument[],
  parts: readonly SymbolDefinition[],
): boolean {
  const details = call.site.argumentDetails;
  if (!details?.some((item) => item.stackAllocated)) return false;
  return (
    details.some((item, i) => item.stackAllocated && !args[i]?.type.collection) ||
    parts.some((part) => part.valueNamespaceRestrictions?.includes('ref'))
  );
}

export function selectImportedConstructor(
  parts: readonly SymbolDefinition[],
  call: ConstructorCallSite,
  access: ConstructorAccess,
  context: ConstructorTypeContext,
): ReceiverMemberResolution {
  const ctors = new Map(parts.flatMap(call.constructorsOf).map((def) => [def.nodeId, def]));
  const instances = [...ctors.values()].filter(
    (ctor) => !ctor.valueNamespaceRestrictions?.includes('static'),
  );
  const { arity } = call.site;
  if (arity === undefined)
    return constructorRefusal('constructor argument count is unknown', instances, 'unknown');
  if (arity === 0 && implicitDefault(parts, instances))
    return { kind: 'resolved', definition: parts[0] };
  const candidates = instances.filter((ctor) => fitsArity(ctor, arity));
  const record = parts[0];
  const hasCopyForm =
    arity === 1 &&
    record.type === 'Record' &&
    !record.valueNamespaceRestrictions?.includes('struct');
  if (!candidates.length && !hasCopyForm)
    return constructorRefusal('constructor argument count', instances.length ? instances : parts);
  const invalid = call.site.argumentDetails?.find((item) => item.invalidReason)?.invalidReason;
  if (invalid) return constructorRefusal(invalid, candidates);
  const conversions = { ...context, scopes: call.scopes };
  const args = callArguments(call, conversions);
  const invalidConversion = args.find((arg) => arg.invalidReason)?.invalidReason;
  if (invalidConversion) return constructorRefusal(invalidConversion, candidates);
  if (unverifiedStackArgument(call, args, parts))
    return constructorRefusal('unknown argument type', candidates, 'unknown');
  if (args.length !== arity || args.some((arg) => arg.type.category === 'unknown')) {
    return constructorRefusal('unknown argument type', candidates, 'unknown');
  }
  const copy = hasCopyForm
    ? {
        candidate: recordCopy(
          record,
          call.site.rawQualifiedName ?? call.site.name,
          candidates,
          args[0],
          conversions,
        ),
        accessible:
          access.baseInitializer || parts.some((part) => access.enclosing.has(part.nodeId)),
      }
    : undefined;
  return chooseConstructor(candidates, args, conversions, parts, access, copy);
}
