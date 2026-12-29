import { withoutTypeComments } from '../../utils/type-parameters.js';
import { kotlinNominalType } from './nullable-heritage.js';

/** Semantic identifier spelling; source graph names and ranges remain unchanged. */
export const canonicalName = (name: string): string =>
  name.startsWith('`') && name.endsWith('`') ? name.slice(1, -1) : name;

/** Keep the built-in distinct from a local Int even with trivia around the dot or '?'. */
export function qualifiedKotlinInt(spelling: string | null | undefined): string | undefined {
  if (!spelling?.startsWith('kotlin')) return;
  const type = kotlinNominalType(withoutTypeComments(spelling));
  if (type === 'kotlin.Int' || type === 'kotlin.Int?') return type;
}
