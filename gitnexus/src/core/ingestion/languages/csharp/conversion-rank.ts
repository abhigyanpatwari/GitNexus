/**
 * C# conversion ranking for overload narrowing (#4312).
 *
 * Operates on the spellings `computeCsharpArityMetadata` records for
 * parameters and `inferArgType` records for arguments:
 *   - 0: identity
 *   - 1: implicit numeric conversion between predefined types (C# spec
 *        §10.2.3), plus the constant conversions every non-negative `int` or
 *        `long` literal satisfies (`5` → `ulong`)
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

/** Closed predefined types: no user-defined conversion can involve them. */
function isClosedPredefined(type: string): boolean {
  return IMPLICIT_NUMERIC.has(type) || type === 'bool' || type === 'string';
}

export function csharpConversionRank(argType: string, paramType: string): number | undefined {
  if (argType === paramType) return 0;
  if (!isClosedPredefined(argType) || !isClosedPredefined(paramType)) return undefined;
  if (IMPLICIT_NUMERIC.get(argType)?.has(paramType) === true) return 1;
  if (LITERAL_CONSTANT.get(argType)?.has(paramType) === true) return 1;
  // An `int` literal converts to sbyte/byte/short/ushort only when it fits.
  if (argType === 'int' && IMPLICIT_NUMERIC.has(paramType) && paramType !== 'char') {
    return undefined;
  }
  return Infinity;
}
