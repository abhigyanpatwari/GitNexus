import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

describe('C# validity of converted constructor operands', () => {
  const calls = usePersistedMethodCalls({
    'Checks.cs': `using static Matrix.Shelf;
namespace Matrix;
public static class Witness { public static string Last; }
public static class Shelf {
    public interface IMark {}
    public class Base {}
    public sealed class Widget : Base, IMark {}
    public abstract class Abstract {}
    public class Pick {
        public Pick(object x) { Witness.Last="object"; }
        public Pick(Base x) { Witness.Last="base"; }
        public Pick(IMark x) { Witness.Last="interface"; }
        public Pick(long? x) { Witness.Last="long?"; }
        public Pick(int? x) { Witness.Last="int?"; }
    }
}
public class More {
    public static object CaseLocal() { Widget w=default; var value = (Base)w; return new Pick(value); }
    public static object CaseNullableValue() => new Pick(1 as int?);
    public static object CaseNullableWiden() => new Pick(1 as long?);
    public static object CaseNullReferenceAs() => new Pick(null as Base);
    public static object CaseDefault() => new Pick((Base)default);
    public static object CaseDefaultAs() => new Pick(default as Base);
    public static object CaseOpaque() => new Pick((object)System.Guid.Empty);
    public static object CaseBadInnerArity() => new Pick((object)new Widget(42));
    public static object CaseBadInnerAbstract() => new Pick((object)new Abstract());
}`,
  });

  it.each([
    ['CaseLocal', 'Base'],
    ['CaseNullableValue', 'int?'],
    ['CaseNullableWiden', 'long?'],
    ['CaseNullReferenceAs', 'Base'],
    ['CaseDefault', 'Base'],
    ['CaseOpaque', 'object'],
  ])('links the overload selected in %s', (method, parameter) => {
    const targets = calls.targetsOf(`Method:Checks.cs:More.${method}#0`);
    expect(targets.filter((id) => id.startsWith('Constructor:Checks.cs:Pick.Pick#'))).toEqual([
      `Constructor:Checks.cs:Pick.Pick#1~${parameter}`,
    ]);
  });

  it.each(['CaseDefaultAs', 'CaseBadInnerArity', 'CaseBadInnerAbstract'])(
    'records a refusal for the operand in %s',
    (method) => {
      const callerId = `Method:Checks.cs:More.${method}#0`;
      const targets = calls.targetsOf(callerId);
      expect(targets.filter((id) => id.includes('Pick.Pick#'))).toEqual([]);
      expect(calls.outcomes).toContainEqual(
        expect.objectContaining({ callerId, name: 'Pick', detail: expect.any(String) }),
      );
    },
  );
});

describe('C# explicit numeric casts before constructor selection', () => {
  const calls = usePersistedMethodCalls({
    'Numeric.cs': `using static Matrix.Shelf;
namespace Matrix;
public enum Shade { Gray = 2 }
public enum Palette : byte { Red = 1 }
public enum Large : uint { Max = 0xffffffff }
public static class Shelf {
    public class Number {
        public Number(object value) {}
        public Number(int value) {}
        public Number(float value) {}
    }
    public class Color {
        public Color(Shade value) {}
        public Color(object value) {}
    }
}
public class Conversions {
    public object FromDouble(double d) => new Number((float)d);
    public object FromDecimal(decimal d) => new Number((float)d);
    public object FromLiteral() => new Number((float)1.25d);
    public object FromEnum() => new Number((int)Shade.Gray);
    public object FromByteEnum() => new Number((int)Palette.Red);
    public object FromAnotherEnum() => new Color((Shade)Palette.Red);
    public object FromEnumCast() => new Color((Shade)(Palette)1);
    public object RoundedZero() => new Color((float)1e-60d);
    public object SmallNonzero() => new Color((float)1e-40d);
}`,
    'Overflow.cs': `using static Matrix.Shelf;
namespace Matrix;
public class Overflow {
    public object Invalid() => new Number((int)Large.Max);
    public object InvalidEnum() => new Color((Shade)Large.Max);
}`,
    'Boxed.cs': `using static Boxed.Targets;
namespace Boxed;
public static class Targets {
    public class Pick {
        public Pick(object value) {}
        public Pick(decimal value) {}
        public Pick(float value) {}
        public Pick(byte value) {}
    }
}
public class Chain {
    public object ToDecimal(object value) => new Pick((decimal)(float)(object)value);
    public object ToFloat(object value) => new Pick((float)(decimal)value);
    public object ToByte(object value) => new Pick((byte)(int)value);
    public object Checked(object value) => new Pick(checked((byte)(int)value));
    public object Native(object value) => new Pick(checked((byte)(nint)(int)value));
    public object UnsignedNative(object value) => new Pick(checked((byte)(nuint)(int)value));
}`,
    'ShadowNative.cs': `using static Boxed.Targets;
namespace ShadowNative;
public struct @nint {}
public class Shadow {
    public object Invalid(object value) => new Pick(checked((byte)(nint)(int)value));
}`,
    'InvalidChain.cs': `using static Boxed.Targets;
namespace Boxed;
public class InvalidChain {
    public object Invalid(object value) => new Pick((decimal)(bool)value);
    public object OutOfRange() => new Pick((decimal)(float)1e32f);
    public object BadInner(object value) => new Pick((decimal)(float)(string)value);
}`,
  });

  it.each([
    ['FromDouble#1', 'Number', 'float'],
    ['FromDecimal#1', 'Number', 'float'],
    ['FromLiteral#0', 'Number', 'float'],
    ['FromEnum#0', 'Number', 'int'],
    ['FromByteEnum#0', 'Number', 'int'],
    ['FromAnotherEnum#0', 'Color', 'Shade'],
    ['FromEnumCast#0', 'Color', 'Shade'],
    ['RoundedZero#0', 'Color', 'Shade'],
    ['SmallNonzero#0', 'Color', 'object'],
  ])('uses the cast result for %s', (method, owner, parameter) => {
    const targets = calls.targetsOf(`Method:Numeric.cs:Conversions.${method}`);
    expect(targets.filter((id) => id.startsWith('Constructor:'))).toEqual([
      `Constructor:Numeric.cs:${owner}.${owner}#1~${parameter}`,
    ]);
  });

  it('does not assume an enum member fits in a narrower target', () => {
    expect(calls.targetsOf('Method:Overflow.cs:Overflow.Invalid#0')).toEqual([]);
    expect(calls.targetsOf('Method:Overflow.cs:Overflow.InvalidEnum#0')).toEqual([]);
  });

  it.each([
    ['ToDecimal', 'decimal'],
    ['ToFloat', 'float'],
    ['ToByte', 'byte'],
    ['Checked', 'byte'],
    ['Native', 'byte'],
    ['UnsignedNative', 'byte'],
  ])('uses the numeric conversion after unboxing in %s', (method, parameter) => {
    expect(calls.targetsOf(`Method:Boxed.cs:Chain.${method}#1`)).toEqual([
      `Constructor:Boxed.cs:Pick.Pick#1~${parameter}`,
    ]);
  });

  it('does not assume a shadowed nint is a numeric target', () => {
    expect(calls.targetsOf('Method:ShadowNative.cs:Shadow.Invalid#1')).toEqual([]);
  });

  it.each(['Invalid#1', 'OutOfRange#0', 'BadInner#1'])(
    'declines invalid numeric chains in %s',
    (method) => {
      expect(calls.targetsOf(`Method:InvalidChain.cs:InvalidChain.${method}`)).toEqual([]);
    },
  );
});
