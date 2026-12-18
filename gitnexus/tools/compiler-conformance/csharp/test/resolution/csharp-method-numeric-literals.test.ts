import { describe, expect, it } from '../../../support/fixtures.js';
import { csharpProvider } from '../../../../../dist/core/ingestion/languages/csharp.js';
import { extractParsedFile } from '../../../../../dist/core/ingestion/scope-extractor-bridge.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

const source = `public static class NumericCalls {
    public static string M(int value) => "int";
    public static string M(uint value) => "uint";
    public static string M(long value) => "long";
    public static string M(ulong value) => "ulong";
    public static string M(float value) => "float";
    public static string M(double value) => "double";
    public static string M(decimal value) => "decimal";
    public static string Int() => M(1);
    public static string UInt() => M(1u);
    public static string Long() => M(1L);
    public static string ULong() => M(1UL);
    public static string Float() => M(1f);
    public static string Double() => M(1d);
    public static string Decimal() => M(1M);
    public static string Hex() => M(0x8000_0000);
    public static string AboveUInt() => M(4_294_967_296);
    public static string AboveLong() => M(0x8000_0000_0000_0000);
    public static string NegatedUInt() => M(-1U);
    public static string IntMinimum() => M(-2147483648);
    public static string LongMinimum() => M(-9223372036854775808);
    public static string PositiveFloat() => M(+1e2F);
    public static string NegativeDecimal() => M(-0.125m);
}`;

const cases = [
  ['Int', 'int'],
  ['UInt', 'uint'],
  ['Long', 'long'],
  ['ULong', 'ulong'],
  ['Float', 'float'],
  ['Double', 'double'],
  ['Decimal', 'decimal'],
  ['Hex', 'uint'],
  ['AboveUInt', 'long'],
  ['AboveLong', 'ulong'],
  ['NegatedUInt', 'long'],
  ['IntMinimum', 'int'],
  ['LongMinimum', 'long'],
  ['PositiveFloat', 'float'],
  ['NegativeDecimal', 'decimal'],
] as const;

describe('C# numeric literals in ordinary method calls', () => {
  const calls = usePersistedMethodCalls({ 'Literals.cs': source });

  it.each(cases)('persists the selected overload for %s', (method, parameter) => {
    expect(calls.targetsOf(`Method:Literals.cs:NumericCalls.${method}#0`)).toEqual([
      `Method:Literals.cs:NumericCalls.M#1~${parameter}`,
    ]);
  });

  it.each([
    ['IntegerOverflow', '18446744073709551616'],
    ['FloatOverflow', '1e100f'],
    ['DecimalOverflow', '1e100m'],
    ['UnsignedNegation', '-1UL'],
  ])('leaves the argument type unknown for %s', (method, literal) => {
    const code = `class Invalid { static void M(int value) {} void ${method}() => M(${literal}); }`;
    const parsed = extractParsedFile(csharpProvider, code, 'Invalid.cs');
    const call = parsed?.referenceSites.find((site) => site.kind === 'call' && site.name === 'M');
    expect(call?.argumentTypes).toEqual(['']);
  });
});
