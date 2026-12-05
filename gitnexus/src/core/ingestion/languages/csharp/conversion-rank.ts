/**
 * C# conversion ranking for overload narrowing (#4312).
 *
 * Operates on the spellings `computeCsharpArityMetadata` records for
 * parameters and `inferArgType` records for arguments:
 *   - 0: identity
 *   - 0.5: `T` to `T?` for a predefined value type `T` (see
 *        `rankNullableTarget`; other lifted ranks add the same 0.5)
 *   - 1..10: implicit numeric conversion between predefined types (C# spec
 *        §10.2.3), plus the constant conversions every non-negative `int` or
 *        `long` literal satisfies (`5` → `ulong`). The rank is the target's
 *        place in `TARGET_RANK`, so a better conversion target (§12.6.4.7)
 *        ranks lower: `5` prefers `Take(long)` over `Take(float)`.
 *   - Infinity: two predefined value types or `string` with no implicit
 *        conversion; user-defined conversions cannot exist between them
 *   - undefined: anything else (class types, `object`, `null`, arrays,
 *        `nint`/`nuint` (contextual keywords that may name a workspace type),
 *        `decimal` targets (no better-target order against `float`/`double`),
 *        `ref`/`out`/`params` slots, `int` to a narrower type that depends on
 *        the literal's value)
 *
 * Argument types of `int` and `long` reach this function only from literals:
 * `inferArgType` leaves identifiers of those types untyped, because a variable
 * does not get the constant conversions.
 */

import type { ConversionRankFn } from '../../scope-resolution/passes/overload-narrowing.js';

const IMPLICIT_NUMERIC: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  (
    [
      ['sbyte', ['short', 'int', 'long', 'float', 'double', 'decimal']],
      ['byte', ['short', 'ushort', 'int', 'uint', 'long', 'ulong', 'float', 'double', 'decimal']],
      ['short', ['int', 'long', 'float', 'double', 'decimal']],
      ['ushort', ['int', 'uint', 'long', 'ulong', 'float', 'double', 'decimal']],
      ['int', ['long', 'float', 'double', 'decimal']],
      ['uint', ['long', 'ulong', 'float', 'double', 'decimal']],
      ['long', ['float', 'double', 'decimal']],
      ['ulong', ['float', 'double', 'decimal']],
      ['char', ['ushort', 'int', 'uint', 'long', 'ulong', 'float', 'double', 'decimal']],
      ['float', ['double']],
      ['double', []],
      ['decimal', []],
    ] as const
  ).map(([from, to]) => [from, new Set<string>(to)]),
);

/** Conversions every non-negative constant of the source type satisfies. */
const LITERAL_CONSTANT: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['int', new Set(['uint', 'ulong'])],
  ['long', new Set(['ulong'])],
]);

/**
 * Numeric targets in an order consistent with C#'s better-conversion-target
 * rule: T1 precedes T2 when T1 converts implicitly to T2 and not back, or when
 * T1 is the signed and T2 the unsigned integral type of a listed pair.
 * `decimal` has no entry: it converts to and from neither `float` nor `double`,
 * so C# prefers neither against them and no numeric rank can place it. A
 * conversion to `decimal` is therefore unranked (`undefined`): viable, never
 * dominating, and dominated only by an exact match.
 */
const TARGET_RANK: ReadonlyMap<string, number> = new Map([
  ['sbyte', 1],
  ['byte', 2],
  ['short', 3],
  ['ushort', 4],
  ['int', 5],
  ['uint', 6],
  ['long', 7],
  ['ulong', 8],
  ['float', 9],
  ['double', 10],
]);

/** Closed predefined types: no user-defined conversion can involve them. */
function isClosedPredefined(type: string): boolean {
  return IMPLICIT_NUMERIC.has(type) || type === 'bool' || type === 'string';
}

function rankCsharpConversion(argType: string, paramType: string): number | undefined {
  if (argType === paramType) return 0;
  if (paramType.endsWith('?')) return rankNullableTarget(argType, paramType.slice(0, -1));
  if (!isClosedPredefined(argType) || !isClosedPredefined(paramType)) return undefined;
  if (
    IMPLICIT_NUMERIC.get(argType)?.has(paramType) === true ||
    LITERAL_CONSTANT.get(argType)?.has(paramType) === true
  ) {
    return TARGET_RANK.get(paramType);
  }
  // An `int` constant converts to sbyte/byte/short/ushort only when it fits.
  // It never converts implicitly to `char` (§10.2.11 omits it).
  if (argType === 'int' && TARGET_RANK.has(paramType)) return undefined;
  return Infinity;
}

/**
 * Parameters keep their declared `T?` spelling. For a predefined value type
 * `T?` is `Nullable<T>`: the lifted conversion ranks just after the one to
 * `T`, so `bool` prefers `Pick(bool)` to `Pick(bool?)` and `int` still
 * prefers `long?` to `float?`. Any other `T?` is read as a nullable reference
 * annotation, the same type as `T`; a user struct `S?` is ranked like `S`,
 * as it was when parameter spellings were erased.
 */
function rankNullableTarget(argType: string, underlying: string): number | undefined {
  const rank = rankCsharpConversion(argType, underlying);
  if (!IMPLICIT_NUMERIC.has(underlying) && underlying !== 'bool') return rank;
  return rank === undefined || !Number.isFinite(rank) ? rank : rank + 0.5;
}

/** An untyped argument (a method call, an `int` variable) may be any type, so
 *  it cannot leave the overload choice to the arguments that are typed. */
export const csharpConversionRank: ConversionRankFn = Object.assign(rankCsharpConversion, {
  unknownArgumentsAreOpaque: true,
  ranksDeclaredParameterTypes: true,
});
