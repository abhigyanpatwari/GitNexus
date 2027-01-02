import type { Callsite, ConstraintContext, SymbolDefinition } from 'gitnexus-shared';
import {
  narrowOverloads,
  type OverloadNarrowingHookCtx,
} from '../../scope-resolution/passes/overload-narrowing.js';

/** Overloads can hide an argument that fits none of them. The only function
 * in a call has no such doubt, so a conversion that is certain to fail rules
 * it out. */
export function rejectsArguments(
  { parameterTypeClasses }: SymbolDefinition,
  { conversionRankFn, argumentTypeClasses }: OverloadNarrowingHookCtx,
) {
  return !!argumentTypeClasses?.some((argument, i) => {
    const parameter = parameterTypeClasses?.[i];
    return parameter && conversionRankFn?.rejects?.(argument, parameter);
  });
}

/** The template arguments that a call writes out, and the overloads with them. */
export interface CppExplicitCall {
  readonly supplied: readonly string[];
  readonly signatures: readonly SymbolDefinition[];
}

/**
 * Narrow a template overload set once f<int>(...) has fixed some arguments.
 * Each signature is its declaration with those arguments substituted.
 *
 * The constraints see the fixed types, also of a parameter that only they
 * mention, and the conversions are ranked with them. The declarations as written then settle a tie, because f(int) is
 * more specialized than f(T). They also keep a call whose conversion is
 * unresolved, just like one with a deduced parameter.
 */
export function narrowExplicitOverloads(
  declarations: readonly SymbolDefinition[],
  { signatures, supplied }: CppExplicitCall,
  site: Callsite & Pick<ConstraintContext, 'argumentTypes'>,
  { constraintCompatibility, ...hooks }: OverloadNarrowingHookCtx,
) {
  const narrow = (defs: readonly SymbolDefinition[]) =>
    narrowOverloads(defs, site.arity, site.argumentTypes, hooks);
  const written = new Map(signatures.map((signature, i) => [signature, declarations[i]]));
  const original = (signature: SymbolDefinition) => written.get(signature) ?? signature;
  const viable = signatures.filter((signature) => {
    const { parameterTypes: argumentTypes, parameterTypeClasses: argumentTypeClasses } = signature;
    const fixed = { argumentTypes, argumentTypeClasses, explicitTypeArguments: supplied };
    if (constraintCompatibility?.(site, original(signature), fixed) === 'incompatible')
      return false;
    // A known mismatch rules out this overload, even if the others fail too.
    return narrow([signature]).candidates.length > 0;
  });
  if (viable.length === 1 && rejectsArguments(viable[0], hooks))
    return { candidates: [], unresolved: false };
  const best = narrow(viable);
  const candidates = best.candidates.map(original);
  return best.unresolved || candidates.length > 1 ? narrow(candidates) : { ...best, candidates };
}
