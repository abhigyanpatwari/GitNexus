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
  if (!names?.length) return true;
  if (names.length === 1) return !declared || declared.includes(names[0]);
  const supplied = new Set(names);
  if (supplied.size !== names.length) return false;
  if (!declared) return true;
  for (const label of declared) supplied.delete(label);
  return supplied.size === 0;
}

type ArgumentBinding = Pick<
  Callsite,
  'namedArguments' | 'namedArgumentPositions' | 'hasTrailingLambda' | 'spreadArguments'
>;

/** In-order labels advance the positional cursor, including an explicitly named vararg.
 *  An out-of-order label makes every remaining parenthesized argument named-only. */
function bindMixedArguments(
  site: ArgumentBinding,
  arity: number,
  names: readonly string[],
  variadicIndex?: number,
): Set<string> | undefined {
  const supplied = new Set<string>();
  const count = arity - (site.hasTrailingLambda ? 1 : 0);
  let slot = 0;
  let labelIndex = 0;
  for (let i = 0; i < count; i++) {
    const next = names[slot];
    const positional = site.namedArgumentPositions?.[labelIndex] !== i;
    const label = positional ? next : site.namedArguments?.[labelIndex++];
    if (label === undefined || (!positional && supplied.has(label))) return;
    if (i === site.spreadArguments?.firstPositional && slot !== variadicIndex) return;
    supplied.add(label);
    if (positional && slot === variadicIndex) continue;
    slot = label === next ? slot + 1 : names.length;
  }
  return supplied;
}

export function suppliesRequiredParameters(
  callsite: ArgumentBinding,
  arity: number,
  names?: readonly string[],
  required?: readonly string[],
  variadicIndex?: number,
): boolean {
  if (!names) return true;
  if (callsite.namedArgumentPositions) {
    const supplied = bindMixedArguments(callsite, arity, names, variadicIndex);
    if (!supplied) return false;
    const tail = callsite.hasTrailingLambda ? names.at(-1) : undefined;
    if (tail !== undefined && supplied.has(tail)) return false;
    return !required || required.every((name) => name === tail || supplied.has(name));
  }
  if (!required) return true;
  const supplied = new Set(callsite.namedArguments);
  let positional = arity - (callsite.namedArguments?.length ?? 0);
  if (callsite.hasTrailingLambda) {
    positional--;
    supplied.add(names.at(-1));
  }
  // An ordinary positional value can claim the next unbound slot only before
  // a vararg. Required parameters beyond the vararg need a label or outside lambda.
  const limit = variadicIndex ?? names.length;
  for (let i = 0; i < limit && positional > 0; i++) {
    if (supplied.has(names[i])) continue;
    supplied.add(names[i]);
    positional--;
  }
  return required.every((name) => supplied.has(name));
}

function bindsNamedArguments(
  def: SymbolDefinition,
  callsite: Callsite,
  trailingName: string | false | undefined,
): boolean {
  if (!acceptsArgumentNames(def.parameterNames, callsite.namedArguments)) return false;
  const parameter = def.variadicParameter;
  if (
    !suppliesRequiredParameters(
      callsite,
      callsite.arity,
      def.parameterNames,
      def.requiredParameterNames ?? parameter?.requiredAfter,
      parameter?.index,
    )
  )
    return false;
  // An outside lambda supplies the last parameter exactly once. A final vararg
  // itself only accepts parenthesized arguments.
  const last = def.parameterNames?.at(-1);
  const lambdaSlot = callsite.hasTrailingLambda ? (trailingName ?? last) : undefined;
  if (lambdaSlot === false) return false;
  if (
    lambdaSlot &&
    (lambdaSlot === parameter?.name || callsite.namedArguments?.includes(lambdaSlot))
  )
    return false;
  if (def.parameterNames || !parameter?.requiredAfter) return true;
  const supplied = new Set(callsite.namedArguments);
  return parameter.requiredAfter.every((name) => name === lambdaSlot || supplied.has(name));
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

  const trailingName = callsite.hasTrailingLambda
    ? (def.variadicParameter?.trailingLambdaName ?? resolvedLambdaTailName(def))
    : undefined;
  if (!bindsNamedArguments(def, callsite, trailingName)) return 'incompatible';
  const parameter = def.variadicParameter;
  const spread = callsite.spreadArguments;
  if (min !== undefined && argCount - (spread?.count ?? 0) < min) return 'incompatible';
  const result =
    callsite.hasTrailingLambda && trailingName === undefined ? 'unknown' : 'compatible';
  if (parameter && spread && !acceptsSpread(spread, parameter)) return 'incompatible';
  if (parameter || def.parameterTypes?.includes('vararg')) return result;
  if (max === undefined) return 'unknown';
  if (spread || argCount > max) return 'incompatible';
  return result;
}
