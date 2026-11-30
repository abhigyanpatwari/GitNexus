import type { Callsite, SymbolDefinition } from 'gitnexus-shared';

function acceptsSpread(
  spread: NonNullable<Callsite['spreadArguments']>,
  parameter: NonNullable<SymbolDefinition['variadicParameter']>,
): boolean {
  if (spread.firstPositional !== undefined && spread.firstPositional < parameter.index)
    return false;
  const names = spread.names;
  return !names?.length || (names.length === 1 && names[0] === parameter.name);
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

  const parameter = def.variadicParameter;
  if (
    parameter?.requiredAfter?.some(
      (name) =>
        !callsite.namedArguments?.includes(name) &&
        !(callsite.hasTrailingLambda && parameter.trailingLambdaName === name),
    )
  )
    return 'incompatible';

  const spread = callsite.spreadArguments;
  if (min !== undefined && argCount - (spread?.count ?? 0) < min) return 'incompatible';
  if (spread && parameter) {
    return acceptsSpread(spread, parameter) ? 'compatible' : 'incompatible';
  }
  if (!spread && (max === undefined || argCount <= max)) return 'compatible';
  if (def.parameterTypes === undefined && max === undefined) return 'unknown';
  return def.parameterTypes?.includes('vararg') ? 'compatible' : 'incompatible';
}
