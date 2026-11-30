/**
 * C# conversion ranking for overload narrowing (#4312).
 *
 * Operates on the spellings `computeCsharpArityMetadata` records for
 * parameters and `inferArgType` records for arguments:
 *   - 0: identity
 *   - 1..10: implicit numeric conversion between predefined types (C# spec
 *        §10.2.3), plus the constant conversions every non-negative `int` or
 *        `long` literal satisfies (`5` → `ulong`). The rank is the target's
 *        place in `TARGET_RANK`, so a better conversion target (§12.6.4.7)
 *        ranks lower: `5` prefers `Take(long)` over `Take(float)`.
 *   - Infinity: two predefined value types or `string` with no implicit
 *        conversion; user-defined conversions cannot exist between them
 *   - undefined: anything else (class types, `object`, `null`, arrays,
 *        `nint`/`nuint` (contextual keywords that may name a workspace type),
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
 * T1 is the signed and T2 the unsigned integral type of a listed pair. Where
 * C# prefers neither (`decimal` against `float` or `double`) the order may
 * still rank one lower; that can only pick an overload C# rejects as
 * ambiguous, which does not compile, never override the overload C# picks.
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
  ['decimal', 9],
  ['double', 10],
]);

/** Closed predefined types: no user-defined conversion can involve them. */
function isClosedPredefined(type: string): boolean {
  return IMPLICIT_NUMERIC.has(type) || type === 'bool' || type === 'string';
}

function rankCsharpConversion(argType: string, paramType: string): number | undefined {
  if (argType === paramType) return 0;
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

/** An untyped argument (a method call, an `int` variable) may be any type, so
 *  it cannot leave the overload choice to the arguments that are typed. */
export const csharpConversionRank: ConversionRankFn = Object.assign(rankCsharpConversion, {
  unknownArgumentsAreOpaque: true,
});
