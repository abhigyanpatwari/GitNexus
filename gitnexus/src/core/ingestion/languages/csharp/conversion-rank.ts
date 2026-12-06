/** Conversion costs for the declared C# parameter spelling. Unknown conversions
 * stay viable. A constant conversion that depends on a literal's magnitude
 * cannot outrank another viable conversion without that value. */
import type { ParameterTypeClass } from 'gitnexus-shared';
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
 * Integral targets precede decimal; its order against float/double is
 * explicitly excluded from the per-argument dominance comparison.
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
  ['decimal', 11],
]);

/** Closed predefined types: no user-defined conversion can involve them. */
function isClosedPredefined(type: string): boolean {
  return IMPLICIT_NUMERIC.has(type) || type === 'bool' || type === 'string';
}

const NARROW_INTEGERS = new Set(['sbyte', 'byte', 'short', 'ushort']);

function rankCsharpConversion(
  arg: string,
  param: string,
  shape?: ParameterTypeClass,
): number | undefined {
  if (arg === 'null') return undefined;
  if (arg === param) return 0;
  if (param.endsWith('?')) return rankNullableTarget(arg, param.slice(0, -1), shape);
  if (!isClosedPredefined(arg)) return undefined;
  if (param === 'object') return 12;
  if (!isClosedPredefined(param)) return undefined;
  if (IMPLICIT_NUMERIC.get(arg)?.has(param)) return TARGET_RANK.get(param);
  // An unannotated int/long argument comes from a non-negative literal.
  // Member results carry value shape so they only receive ordinary conversions.
  if (shape?.cv !== 'none') {
    if (LITERAL_CONSTANT.get(arg)?.has(param)) return TARGET_RANK.get(param);
    if (arg === 'int' && NARROW_INTEGERS.has(param)) return undefined;
  }
  return Infinity;
}

function rankNullableTarget(
  arg: string,
  underlying: string,
  shape?: ParameterTypeClass,
): number | undefined {
  const rank = rankCsharpConversion(arg, underlying, shape);
  if (!IMPLICIT_NUMERIC.has(underlying) && underlying !== 'bool') return rank;
  return rank === undefined ? undefined : rank + 0.5;
}

const BINARY_FLOAT = new Set(['float', 'double']);
function unorderedConversionTargets(left: string, right: string): boolean {
  const a = left.replace(/\?$/u, '');
  const b = right.replace(/\?$/u, '');
  return (a === 'decimal' && BINARY_FLOAT.has(b)) || (b === 'decimal' && BINARY_FLOAT.has(a));
}

export const csharpConversionRank: ConversionRankFn = Object.assign(rankCsharpConversion, {
  unknownArgumentsAreOpaque: true,
  ranksDeclaredParameterTypes: true,
  unorderedConversionTargets,
});

/** Instance-vs-extension applicability sees the declared nullable spelling.
 * Ranking null between two viable parameters stays indeterminate. */
export function csharpArgumentRulesOut(
  arg: string,
  param: string,
  shape?: ParameterTypeClass,
): boolean {
  if (arg === 'null') return IMPLICIT_NUMERIC.has(param) || param === 'bool';
  return rankCsharpConversion(arg, param, shape) === Infinity;
}
