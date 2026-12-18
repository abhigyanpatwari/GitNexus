import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

// Decimal spellings one digit to either side of the midpoint distinguish direct
// single-precision rounding from a parse through a binary64 intermediate.
const singleHalf = 5n ** 150n;
const doubleHalf = 5n ** 1075n;
const singleOverflow = (1n << 128n) - (1n << 103n);
const boundaries = [
  ['DoubleToDecimal', '(decimal)1.25d', 'object'],
  ['FloatToDecimal', '(decimal)-1.5f', 'object'],
  ['DoubleToDecimalZero', '(decimal)5e-29d', 'E'],
  ['SingleToDecimalNonzero', '(decimal)5e-29f', 'object'],
  ['SingleToDecimalZero', '(decimal)4.9999997e-29f', 'E'],
  ['SingleToDecimalOverflow', '(decimal)7.922816251426433e28f', ''],
  ['DoubleToDecimalHigh', '(decimal)7.922816251426433e28d', 'object'],
  ['DoubleToDecimalOverflow', '(decimal)1e30d', ''],
  ['FloatHalfBelow', `${singleHalf - 1n}e-150f`, 'E'],
  ['FloatHalf', `${singleHalf}e-150f`, 'E'],
  ['FloatHalfAbove', `${singleHalf + 1n}e-150f`, 'object'],
  ['DoubleHalfBelow', `${doubleHalf - 1n}e-1075d`, 'E'],
  ['DoubleHalf', `${doubleHalf}e-1075d`, 'E'],
  ['DoubleHalfAbove', `${doubleHalf + 1n}e-1075d`, 'object'],
  ['DecimalVeryClose', '5.0000000000000000000000000000000000000000001e-29m', 'object'],
  ['DecimalMaxLow', '79228162514264337593543950335.1m', 'object'],
  ['FloatMaxBelow', `${singleOverflow - 1n}f`, 'object'],
  ['FloatMaxHalf', `${singleOverflow}f`, ''],
  ['FloatMaxAbove', `${singleOverflow + 1n}f`, ''],
  ['DecimalMaxHalf', '79228162514264337593543950335.5m', ''],
] as const;

describe('C# constant zero in constructor enum conversions', () => {
  const calls = usePersistedMethodCalls({
    'Types.cs': `namespace Matrix;
public static class Witness { public static string Last; }
public static class Shelf {
 public enum E { None }
 public class Only { public Only(E value) { Witness.Last = "enum"; } }
 public class Both { public Both(E value) { Witness.Last = "enum"; }
                     public Both(double value) { Witness.Last = "double"; } }
 public class Box { public Box(E value) { Witness.Last = "enum"; }
                    public Box(object value) { Witness.Last = "object"; } }
}`,
    'Precision.cs': `using static Matrix.Shelf;
namespace Matrix;
public static class Precision {
${boundaries.map(([name, literal]) => ` public static object Case${name}() => new Box(${literal});`).join('\n')}
}`,
    'Casts.cs': `using static Matrix.Shelf;
namespace Matrix;
public static class Casts {
public static object CaseConstIntCast() { const char c='\\0'; return new Box((int)c); }
public static object CaseConstFromChar() { const int z='\\0'; return new Box(z); }
public static object CaseHexCast() { const char c='\\x0'; return new Box((int)c); }
public static object CaseNonzeroCast() { const char c='A'; return new Box((int)c); }
public static object CaseUnicode16() { const char c='\\u0000'; return new Box((int)c); }
public static object CaseUnicode32() { const char c='\\U00000000'; return new Box((int)c); }
public static object CaseEscapeCast() { const char c='\\n'; return new Box((int)c); }
}`,
    'Calls.cs': String.raw`using static Matrix.Shelf;
namespace Matrix;
public static class Calls {
 public static object CaseOnlyConstChar() { const char c='\0'; return new Only(c); }
 public static object CaseOnlyFloatTiny() { return new Only(1e-50f); }
 public static object CaseOnlyFloatSmall() { return new Only(1e-40f); }
 public static object CaseOnlyDoubleTiny() { return new Only(1e-400d); }
 public static object CaseOnlyDoubleSmall() { return new Only(1e-300d); }
 public static object CaseOnlyDecimalTiny() { return new Only(1e-29m); }
 public static object CaseOnlyDecimalHalf() { return new Only(5e-29m); }
 public static object CaseOnlyDecimalAboveHalf() { return new Only(5.01e-29m); }
 public static object CaseBothConstChar() { const char c='\0'; return new Both(c); }
 public static object CaseBothFloatTiny() { return new Both(1e-50f); }
 public static object CaseBothDecimalTiny() { return new Both(1e-29m); }
 public static object CaseBothDecimalHalf() { return new Both(5e-29m); }
 public static object CaseBoxConstChar() { const char c='\0'; return new Box(c); }
 public static object CaseBoxFloatTiny() { return new Box(1e-50f); }
 public static object CaseBoxDoubleTiny() { return new Box(1e-400d); }
 public static object CaseBoxDecimalTiny() { return new Box(1e-29m); }
 public static object CaseBoxDecimalHalf() { return new Box(5e-29m); }
}`,
  });

  it.each(boundaries)(
    'rounds %s before selecting or refusing an overload',
    (name, _literal, target) => {
      const callerId = `Method:Precision.cs:Precision.Case${name}#0`;
      expect(calls.targetsOf(callerId)).toEqual(
        target ? [`Constructor:Types.cs:Box.Box#1~${target}`] : [],
      );
      if (!target) {
        expect(calls.outcomes).toContainEqual(
          expect.objectContaining({ callerId, detail: 'unknown argument type' }),
        );
      }
    },
  );

  it.each([
    ['ConstIntCast', 'E'],
    ['ConstFromChar', 'E'],
    ['HexCast', 'E'],
    ['NonzeroCast', 'object'],
    ['Unicode16', 'E'],
    ['Unicode32', 'E'],
    ['EscapeCast', 'object'],
  ])('carries the numeric value of the character in %s into its conversion', (name, target) => {
    expect(calls.targetsOf(`Method:Casts.cs:Casts.Case${name}#0`)).toEqual([
      `Constructor:Types.cs:Box.Box#1~${target}`,
    ]);
  });

  // Roslyn's HasImplicitEnumerationConversion tests the rounded constant via
  // IsConstantNumericZero. For compatibility this includes Single, Double and
  // Decimal, even though the spec describes integer zero. Char is excluded.
  it.each([
    ['OnlyFloatTiny', 'Only.Only#1'],
    ['OnlyDoubleTiny', 'Only.Only#1'],
    ['OnlyDecimalTiny', 'Only.Only#1'],
    ['OnlyDecimalHalf', 'Only.Only#1'],
    ['BoxFloatTiny', 'Box.Box#1~E'],
    ['BoxDoubleTiny', 'Box.Box#1~E'],
    ['BoxDecimalTiny', 'Box.Box#1~E'],
    ['BoxDecimalHalf', 'Box.Box#1~E'],
    ['BothDecimalTiny', 'Both.Both#1~E'],
    ['BothDecimalHalf', 'Both.Both#1~E'],
    ['BothConstChar', 'Both.Both#1~double'],
    ['BoxConstChar', 'Box.Box#1~object'],
  ])('links %s to the overload selected by the rounded value and type', (name, target) => {
    expect(calls.targetsOf(`Method:Calls.cs:Calls.Case${name}#0`)).toEqual([
      `Constructor:Types.cs:${target}`,
    ]);
  });

  it.each([
    ['OnlyConstChar', 'constructor argument types'],
    ['BothFloatTiny', 'ambiguous constructor overload'],
    ['OnlyFloatSmall', 'constructor argument types'],
    ['OnlyDoubleSmall', 'constructor argument types'],
    ['OnlyDecimalAboveHalf', 'constructor argument types'],
  ])('refuses %s with its compiler-tested reason', (name, detail) => {
    const callerId = `Method:Calls.cs:Calls.Case${name}#0`;
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(expect.objectContaining({ callerId, detail }));
  });
});
