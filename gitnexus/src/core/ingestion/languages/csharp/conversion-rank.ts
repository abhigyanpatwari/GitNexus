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

export function isCsharpNumericType(name: string): boolean {
  return IMPLICIT_NUMERIC.has(name);
}

export function hasImplicitNumericConversion(from: string, to: string): boolean {
  return IMPLICIT_NUMERIC.get(from)?.has(to) === true;
}
