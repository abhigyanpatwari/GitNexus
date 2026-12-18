import { isCsharpReservedTypeKeyword } from './identifiers.js';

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

/** Additional implicit conversions of an integer constant that fits the target. */
const LITERAL_CONSTANT: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['int', new Set(['sbyte', 'byte', 'short', 'ushort', 'uint', 'nuint', 'ulong'])],
  ['long', new Set(['ulong'])],
]);

/** Conversions between two of these predefined types follow the built-in rules. */
export function isClosedPredefined(type: string): boolean {
  return IMPLICIT_NUMERIC.has(type) || type === 'bool' || type === 'string';
}

export function isLiftedValueType(type: string): boolean {
  return IMPLICIT_NUMERIC.has(type) || type === 'bool';
}

/** Nullable value arguments can widen via their underlying types only when
 * both sides are nullable. They never receive integer constant conversions. */
export function nullableConversionRank(
  argument: string,
  parameter: string,
  builtinNative = false,
): number | undefined {
  if (!argument.endsWith('?')) return undefined;
  const source = argument.slice(0, -1);
  if (!isLiftedValueType(source) || (!builtinNative && !isCsharpReservedTypeKeyword(source)))
    return undefined;
  const target = parameter.replace(/\?$/u, '');
  if (target === 'object') return 14;
  if (!isClosedPredefined(target)) return undefined;
  if (!parameter.endsWith('?')) return Infinity;
  if (source === target) return 0;
  return canConvertNumeric(source, target, false) ? 1 : Infinity;
}

export function canConvertNumeric(arg: string, target: string, constant: boolean): boolean {
  return (
    IMPLICIT_NUMERIC.get(arg)?.has(target) === true ||
    (constant && LITERAL_CONSTANT.get(arg)?.has(target) === true)
  );
}

/** C# §12.6.4.7 uses “T₁ is S₁ or S₁?” and “T₂ is S₂ or S₂?”.
 * After comparing implicit target conversions, prefer the signed S₁ over
 * the unsigned S₂ for these fixed-width pairs. */
const SIGNED_PREFERENCE: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['sbyte', new Set(['byte', 'ushort', 'uint', 'ulong'])],
  ['short', new Set(['ushort', 'uint', 'ulong'])],
  ['int', new Set(['uint', 'ulong'])],
  ['long', new Set(['ulong'])],
]);

/** The native integer rules add these pairs to the fixed-width table. */
const NATIVE_SIGNED_PREFERENCE: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['sbyte', new Set(['nuint'])],
  ['short', new Set(['nuint'])],
  ['int', new Set(['nuint'])],
  ['nint', new Set(['nuint', 'ulong'])],
  ['long', new Set(['nuint'])],
]);

/** Roslyn's BetterConversionTargetCore also prefers signed targets in these
 * otherwise unordered pairs. For example, byte? cannot widen to short, and
 * uint does not widen to nint. These entries keep their actual nullability. */
const ROSLYN_SIGNED_PREFERENCE: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['short', new Set(['byte?'])],
  ['int', new Set(['byte?', 'ushort?'])],
  ['nint', new Set(['byte?', 'ushort?', 'uint', 'uint?'])],
  ['nint?', new Set(['uint', 'uint?'])],
  ['long', new Set(['byte?', 'ushort?', 'uint?'])],
]);

/** The signed rule compares the underlying types, so S? counts as S. Roslyn
 * selects the signed target of each pair for a constant argument of 1:
 * M(int?) over M(uint), M(sbyte) over M(ulong), M(short?) over M(ulong). The
 * rule is not limited to equal widths (the first table above lists them). */
function betterNumericTarget(
  candidate: string,
  other: string,
  candidateType: string,
  otherType: string,
): boolean {
  return (
    SIGNED_PREFERENCE.get(candidateType)?.has(otherType) === true ||
    NATIVE_SIGNED_PREFERENCE.get(candidateType)?.has(otherType) === true ||
    ROSLYN_SIGNED_PREFERENCE.get(candidate)?.has(other) === true
  );
}

export function compareNumericTargets(left: string, right: string): number | undefined {
  const a = left.replace(/\?$/u, '');
  const b = right.replace(/\?$/u, '');
  const fromA = IMPLICIT_NUMERIC.get(a);
  const fromB = IMPLICIT_NUMERIC.get(b);
  if (!fromA || !fromB) return undefined;
  // First compare implicit conversions between the complete (possibly nullable) targets.
  const leftToRight = (!left.endsWith('?') || right.endsWith('?')) && (a === b || fromA.has(b));
  const rightToLeft = (!right.endsWith('?') || left.endsWith('?')) && (a === b || fromB.has(a));
  if (leftToRight !== rightToLeft) return leftToRight ? -1 : 1;
  if (betterNumericTarget(left, right, a, b)) return -1;
  if (betterNumericTarget(right, left, b, a)) return 1;
  return 0;
}

export function isCsharpNumericType(name: string): boolean {
  return IMPLICIT_NUMERIC.has(name);
}

export function hasImplicitNumericConversion(from: string, to: string): boolean {
  return IMPLICIT_NUMERIC.get(from)?.has(to) === true;
}
