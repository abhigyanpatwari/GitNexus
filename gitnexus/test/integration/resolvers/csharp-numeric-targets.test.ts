import { describe, expect, it } from 'vitest';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';
import { isLanguageAvailable } from '../../../src/core/tree-sitter/parser-loader.js';
import { csharpConversionRank } from '../../../src/core/ingestion/languages/csharp/extension-methods.js';
import { getRelationships, useFixture } from './helpers.js';

const describeCsharp = describe.skipIf(!isLanguageAvailable(SupportedLanguages.CSharp));

describe('C# constant-expression conversions', () => {
  it.each([
    ['int', 'uint'],
    ['int', 'nuint'],
    ['int', 'ulong'],
    ['int', 'byte'],
    ['long', 'ulong'],
  ])('requires a value to prove %s to %s', (from, to) => {
    const unknown = { base: from, cv: 'unknown', indirection: 'value', pointerDepth: 0 } as const;
    const formal = to === 'nuint' ? { ...unknown, base: 'System.UIntPtr' } : undefined;
    expect(csharpConversionRank(from, to, undefined, formal)).toBeUndefined();
    expect(csharpConversionRank(from, to, unknown, formal)).toBeUndefined();
    expect(csharpConversionRank(from, to, { ...unknown, cv: 'none' }, formal)).toBe(Infinity);
    expect(csharpConversionRank(from, to, { ...unknown, cv: 'const' }, formal)).toBeUndefined();
    const one = { ...unknown, cv: 'const', integer: '1' } as const;
    expect(csharpConversionRank(from, to, one, formal)).toBeLessThan(Infinity);
  });
  it('rejects negative constants for unsigned targets', () => {
    const literal = {
      base: 'int',
      cv: 'const',
      indirection: 'value',
      pointerDepth: 0,
      integer: '-1',
    } as const;
    expect(csharpConversionRank('int', 'uint', literal)).toBe(Infinity);
    expect(csharpConversionRank('long', 'ulong', { ...literal, base: 'long' })).toBe(Infinity);
    expect(csharpConversionRank('int', 'sbyte', literal)).toBeLessThan(Infinity);
  });
});

// Each chosen overload returns its declared type. Roslyn's executable probes
// use the same pairs, including mixed nullability and native integers.
const pairs = [
  ['Narrow', 'sbyte', 'int?', '1', 'sbyte'],
  ['Lifted', 'byte?', 'int?', '1', 'byte?'],
  ['Signed', 'int?', 'uint', '1', 'int?'],
  ['Wide', 'sbyte?', 'ulong', '1', 'sbyte?'],
  ['Widen', 'byte', 'short?', '1', 'byte'],
  ['ReverseLift', 'byte?', 'short', '1', 'short'],
  ['UnsignedLift', 'uint?', 'long', '1', 'long'],
  ['Native', 'uint', 'nint', '1', 'nint'],
  ['NativeLift', 'nint?', 'uint', '1', 'nint?'],
  ['LongLiteral', 'ulong', 'float', '1L', 'ulong'],
  ['SmallHex', 'byte', 'long', '0x7_F', 'byte'],
  ['OutOfRange', 'byte', 'long', '0x1_00', 'long'],
  ['Unordered', 'float', 'decimal', '1', undefined],
] as const;

const methods = pairs.flatMap(([name, x, y]) =>
  [x, y].flatMap((t) => [
    `public static string ${name}(${t} v) => "${t}";`,
    `public static string Ext${name}(this Calls c, ${t} v) => "${t}";`,
  ]),
);
const calls = pairs.flatMap(([name, , , arg]) => [
  `public string Call${name}() => Choices.${name}(${arg});`,
  `public static string CallExt${name}(Calls c) => c.Ext${name}(${arg});`,
]);

describeCsharp('C# numeric overload targets', () => {
  const result = useFixture('csharp-numeric-targets', {
    'Numeric.cs': `public static class Choices {\n${methods.join('\n')}\n}\npublic class Calls {\n${calls.join('\n')}\n}\n`,
    'Ties.cs': `class Ties {
    static string Triple(byte v) => "byte";
    static string Triple(sbyte? v) => "sbyte?";
    static string Triple(decimal v) => "decimal";
    static string Three() => Triple(1);
}`,
    'Variables.cs': `public static class Variables {
    public static string Pick(this Calls c, uint n) => "uint";
    public static string Pick(this Calls c, long n) => "long";
    public static string FromVariable(Calls c, int n) => c.Pick(n);
    public static string FromConstant(Calls c) { const int n = 1; return c.Pick(n); }
}`,
  });
  it.each(pairs)(
    '%s follows the compiler in ordinary and extension calls',
    (name, _x, _y, _arg, winner) => {
      const edges = getRelationships(result(), 'CALLS');
      for (const [member, suffix] of [
        [name, '#1~'],
        ['Ext' + name, '#2~Calls,'],
      ]) {
        const actual = edges
          .filter((e) => e.source === 'Call' + member && e.target === member)
          .map((e) => e.rel.targetId);
        expect(actual).toEqual(
          winner ? ['Method:Numeric.cs:Choices.' + member + suffix + winner] : [],
        );
      }
    },
  );
  it('requires one overload to beat every competitor', () => {
    const edges = getRelationships(result(), 'CALLS');
    expect(edges.filter((e) => e.source === 'Three' && e.target === 'Triple')).toEqual([]);
  });
  it('uses the constant classification of a typed integer argument', () => {
    const calls = getRelationships(result(), 'CALLS').filter((e) => e.target === 'Pick');
    const variable = calls.filter((e) => e.source === 'FromVariable');
    expect(variable.map((e) => e.rel.targetId)).toEqual([
      'Method:Variables.cs:Variables.Pick#2~Calls,long',
    ]);
    const constant = calls.filter((e) => e.source === 'FromConstant');
    expect(constant.map((e) => e.rel.targetId)).toEqual([
      'Method:Variables.cs:Variables.Pick#2~Calls,uint',
    ]);
  });
});

describeCsharp('C# contextual numeric names', () => {
  const result = useFixture('csharp-numeric-target-shadow', {
    'Shadow.cs': `public class nint {
    public static implicit operator nint(int value) => new nint();
}
public class Input {}
public static class Extensions {
    public static string Pick(this Input target, nint value) => "custom";
    public static string Pick(this Input target, uint value) => "uint";
    public static string Ambiguous(Input input) => input.Pick(1);
}
`,
  });
  it('keeps the ambiguous user-defined conversion when nint is a class', () => {
    const edges = getRelationships(result(), 'CALLS');
    expect(edges.filter((e) => e.source === 'Ambiguous' && e.target === 'Pick')).toEqual([]);
  });
});
