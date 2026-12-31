import type { Callsite } from 'gitnexus-shared';
import type { GoArityMetadata } from './arity-metadata.js';

export function goArityCompatibility(
  def: GoArityMetadata,
  callsite: Pick<Callsite, 'arity'>,
): 'compatible' | 'unknown' | 'incompatible' {
  const max = def.parameterCount;
  const min = def.requiredParameterCount;
  if (max === undefined && min === undefined) return 'unknown';
  if (!Number.isFinite(callsite.arity) || callsite.arity < 0) return 'unknown';

  // Only a variadic parameter can be omitted from a Go declaration. Some
  // captures record its element spelling without the leading ellipsis.
  const variadic =
    (min !== undefined && max !== undefined && min < max) ||
    def.parameterTypes?.some((t) => t.startsWith('...')) === true;
  if (min !== undefined && callsite.arity < min) return 'incompatible';
  if (max !== undefined && callsite.arity > max && !variadic) return 'incompatible';
  return 'compatible';
}
