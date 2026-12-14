/**
 * Kotlin conversion ranking for overload narrowing (#4349).
 *
 * Kotlin has no implicit numeric widening, so between two of its basic types
 * only identity applies, with one exception: an integer literal whose type
 * defaults to `Int` takes `Long` when that is the expected type. `Int`
 * arguments reach this function only from literals. A variable uses
 * `kotlin.Int` to preserve the distinction through the capture format.
 *   - 0: identity
 *   - 1: an `Int` literal to `Long`
 *   - Infinity: two different basic types
 *   - undefined: anything else (class types, `Any`, `Number`, a literal to
 *     `Short` or `Byte`, which depends on its value)
 */

import type { ConversionRankFn } from '../../scope-resolution/passes/overload-narrowing.js';

export const BASIC_TYPES: ReadonlySet<string> = new Set([
  'Byte',
  'Short',
  'Int',
  'Long',
  'Float',
  'Double',
  'Char',
  'Boolean',
  'String',
  'UByte',
  'UShort',
  'UInt',
  'ULong',
]);

function rankKotlinConversion(argType: string, paramType: string): number | undefined {
  if (argType === 'kotlin.Int') {
    if (paramType === 'Int') return 0;
    return BASIC_TYPES.has(paramType) ? Infinity : undefined;
  }
  if (argType === paramType) return 0;
  if (argType === 'Int' && paramType === 'Long') return 1;
  if (argType === 'Int' && (paramType === 'Short' || paramType === 'Byte')) return undefined;
  return BASIC_TYPES.has(argType) && BASIC_TYPES.has(paramType) ? Infinity : undefined;
}

/** An untyped argument may be any type, so it cannot leave the overload
 *  choice to the arguments that are typed. */
export const kotlinConversionRank: ConversionRankFn = Object.assign(rankKotlinConversion, {
  unknownArgumentsAreOpaque: true,
  // A sole member (including a generated setter) needs no overload choice.
  rankOverloadedReceiversOnly: true,
});
