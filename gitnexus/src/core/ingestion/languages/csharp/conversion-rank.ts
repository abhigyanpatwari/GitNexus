const IMPLICIT_NUMERIC: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  (
    [
      ['sbyte', ['short', 'int', 'nint', 'long', 'float', 'double', 'decimal']],
      [
        'byte',
        [
          'short',
          'ushort',
          'int',
          'nint',
          'uint',
          'long',
          'nuint',
          'ulong',
          'float',
          'double',
          'decimal',
        ],
      ],
      ['short', ['int', 'nint', 'long', 'float', 'double', 'decimal']],
      ['ushort', ['int', 'nint', 'uint', 'long', 'nuint', 'ulong', 'float', 'double', 'decimal']],
      ['int', ['nint', 'long', 'float', 'double', 'decimal']],
      ['uint', ['long', 'nuint', 'ulong', 'float', 'double', 'decimal']],
      ['nint', ['long', 'float', 'double', 'decimal']],
      ['nuint', ['ulong', 'float', 'double', 'decimal']],
      ['long', ['float', 'double', 'decimal']],
      ['ulong', ['float', 'double', 'decimal']],
      [
        'char',
        ['ushort', 'int', 'nint', 'uint', 'long', 'nuint', 'ulong', 'float', 'double', 'decimal'],
      ],
      ['float', ['double']],
      ['double', []],
      ['decimal', []],
    ] as const
  ).map(([from, to]) => [from, new Set<string>(to)]),
);

/** Conversions every non-negative constant of the source type satisfies. */
const LITERAL_CONSTANT: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['int', new Set(['uint', 'nuint', 'ulong'])],
  ['long', new Set(['ulong'])],
]);

/**
 * Numeric targets in an order consistent with C#'s better-conversion-target
 * rule: T1 precedes T2 when T1 converts implicitly to T2 and not back, or when
 * T1 is the signed and T2 the unsigned integral type of a listed pair.
 * Integral targets precede decimal; its order against float/double is
 * explicitly excluded from the per-argument dominance comparison.
 */
export const TARGET_RANK: ReadonlyMap<string, number> = new Map([
  ['sbyte', 1],
  ['byte', 2],
  ['short', 3],
  ['ushort', 4],
  ['int', 5],
  ['nint', 6],
  ['uint', 7],
  ['long', 8],
  ['nuint', 9],
  ['ulong', 10],
  ['float', 11],
  ['double', 12],
  ['decimal', 13],
]);

/** Closed predefined types: no user-defined conversion can involve them. */
export function isClosedPredefined(type: string): boolean {
  return IMPLICIT_NUMERIC.has(type) || type === 'bool' || type === 'string';
}

export const NARROW_INTEGERS = new Set(['sbyte', 'byte', 'short', 'ushort']);

export function isLiftedValueType(type: string): boolean {
  return IMPLICIT_NUMERIC.has(type) || type === 'bool';
}

export function canConvertNumeric(arg: string, target: string, constant: boolean): boolean {
  return (
    IMPLICIT_NUMERIC.get(arg)?.has(target) === true ||
    (constant && LITERAL_CONSTANT.get(arg)?.has(target) === true)
  );
}

const SIGNED = new Set(['sbyte', 'short', 'int', 'nint', 'long']);
const UNSIGNED = new Set(['byte', 'ushort', 'uint', 'nuint', 'ulong']);

/** Better conversion target (§12.6.4.7). A nullable value type cannot
 * implicitly convert to a non-nullable numeric target. The signed target
 * preference applies to both the plain and nullable integral spellings. */
/** Whether `candidate` is the better conversion target than `other`; each comes with its non-nullable spelling. */
function betterNumericTarget(
  candidate: string,
  other: string,
  candidateType: string,
  otherType: string,
): boolean {
  if (
    SIGNED.has(candidateType) &&
    UNSIGNED.has(otherType) &&
    TARGET_RANK.get(candidateType)! < TARGET_RANK.get(otherType)!
  )
    return true;
  return (
    (!candidate.endsWith('?') || other.endsWith('?')) &&
    IMPLICIT_NUMERIC.get(candidateType)!.has(otherType)
  );
}

export function unorderedConversionTargets(left: string, right: string): boolean {
  const a = left.replace(/\?$/u, '');
  const b = right.replace(/\?$/u, '');
  if (a === b || !IMPLICIT_NUMERIC.has(a) || !IMPLICIT_NUMERIC.has(b)) return false;
  return !betterNumericTarget(left, right, a, b) && !betterNumericTarget(right, left, b, a);
}
