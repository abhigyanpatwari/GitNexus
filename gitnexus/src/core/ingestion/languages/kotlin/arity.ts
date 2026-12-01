import { resolvedLambdaTailName } from './lambda-types.js';
import type { Callsite, SymbolDefinition } from 'gitnexus-shared';

export function acceptsSpread(
  spread: NonNullable<Callsite['spreadArguments']>,
  parameter: NonNullable<SymbolDefinition['variadicParameter']>,
): boolean {
  if (spread.firstPositional !== undefined && spread.firstPositional < parameter.index)
    return false;
  const names = spread.names;
  return !names?.length || (names.length === 1 && names[0] === parameter.name);
}

export function acceptsArgumentNames(
  declared: readonly string[] | undefined,
  names: readonly string[] | undefined,
): boolean {
  return !declared || !names?.some((name) => !declared.includes(name));
}

function bindsNamedArguments(def: SymbolDefinition, callsite: Callsite): boolean {
  if (!acceptsArgumentNames(def.parameterNames, callsite.namedArguments)) return false;
  const parameter = def.variadicParameter;
  const trailingName = callsite.hasTrailingLambda
    ? (parameter?.trailingLambdaName ?? resolvedLambdaTailName(def))
    : undefined;
  // An outside lambda supplies the last parameter exactly once, even when it
  // has a default. A final vararg itself only accepts parenthesized arguments.
  if (
    parameter &&
    callsite.hasTrailingLambda &&
    (!trailingName || callsite.namedArguments?.includes(trailingName))
  )
    return false;
  return !parameter?.requiredAfter?.some(
    (name) => name !== trailingName && !callsite.namedArguments?.includes(name),
  );
}

export function kotlinArityCompatibility(
  def: SymbolDefinition,
  callsite: Callsite,
): 'compatible' | 'unknown' | 'incompatible' {
  const min = def.requiredParameterCount;
  const max = def.parameterCount;
  if (min === undefined && max === undefined) return 'unknown';

  const argCount = callsite.arity;
  if (!Number.isFinite(argCount) || argCount < 0) return 'unknown';

  if (!bindsNamedArguments(def, callsite)) return 'incompatible';
  const parameter = def.variadicParameter;
  const spread = callsite.spreadArguments;
  if (min !== undefined && argCount - (spread?.count ?? 0) < min) return 'incompatible';
  if (spread && parameter) {
    return acceptsSpread(spread, parameter) ? 'compatible' : 'incompatible';
  }
  if (!spread && (max === undefined || argCount <= max)) return 'compatible';
  if (def.parameterTypes === undefined && max === undefined) return 'unknown';
  return def.parameterTypes?.includes('vararg') ? 'compatible' : 'incompatible';
}
