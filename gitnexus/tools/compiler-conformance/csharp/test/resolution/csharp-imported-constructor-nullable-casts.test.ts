import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

describe('C# nullable struct arguments without an explicit cast', () => {
  const calls = usePersistedMethodCalls({
    'Boxing.cs': `using static Matrix.Shelf;
namespace Matrix;
public static class Shelf {
  public interface IMark {}
  public struct Number : IMark {}
  public class Pick {
    public Pick(Number x) {}
    public Pick(object x) {}
  }
  public class ViaInterface {
    public ViaInterface(Number x) {}
    public ViaInterface(IMark x) {}
  }
}
public class Call {
  public static object Box(Number? value) => new Pick(value);
  public static object ToInterface(Number? value) => new ViaInterface(value);
  public static object Direct(Number value) => new Pick(value);
}`,
  });
  it.each([
    ['Box', 'Pick.Pick#1~object'],
    ['ToInterface', 'ViaInterface.ViaInterface#1~IMark'],
    ['Direct', 'Pick.Pick#1~Number'],
  ])('checks the selected constructor for %s', (caller, target) => {
    expect(calls.targetsOf(`Method:Boxing.cs:Call.${caller}#1`)).toEqual([
      `Constructor:Boxing.cs:${target}`,
    ]);
  });
});

describe('C# explicit casts from nullable constructor arguments', () => {
  const calls = usePersistedMethodCalls({
    'Explicit.cs': `using static Matrix.Shelf;
namespace Matrix;
public static class Shelf {
  public struct Number {}
  public enum E { None }
  public class Pick {
    public Pick(object x) {}
    public Pick(int x) {}
    public Pick(long x) {}
    public Pick(bool x) {}
    public Pick(Number x) {}
    public Pick(E x) {}
  }
}
public class Call {
  public static object Integer(int? x) => new Pick((int)x);
  public static object Wider(int? x) => new Pick((long)x);
  public static object Narrower(long? x) => new Pick((int)x);
  public static object Boolean(bool? x) => new Pick((bool)x);
  public static object Struct(Number? x) => new Pick((Number)x);
  public static object Enum(E? x) => new Pick((E)x);
  public static object Incompatible(int? x) => new Pick((bool)x);
  public static object NonNullableAs(int? x) => new Pick(x as int);
}`,
  });

  it.each([
    ['Integer', 'int'],
    ['Wider', 'long'],
    ['Narrower', 'int'],
    ['Boolean', 'bool'],
    ['Struct', 'Number'],
    ['Enum', 'E'],
  ])('selects the cast target in %s', (name, target) => {
    expect(calls.targetsOf(`Method:Explicit.cs:Call.${name}#1`)).toEqual([
      `Constructor:Explicit.cs:Pick.Pick#1~${target}`,
    ]);
  });

  it.each(['Incompatible', 'NonNullableAs'])('refuses the invalid cast in %s', (name) => {
    expect(calls.targetsOf(`Method:Explicit.cs:Call.${name}#1`)).toEqual([]);
  });
});

describe('C# nullable type tests at imported constructor calls', () => {
  const calls = usePersistedMethodCalls({
    'As.cs': `using static Matrix.Shelf;
namespace Matrix;
public static class Witness { public static string Last; }
public static class Shelf {
  public struct Number {}
  public struct From { public static implicit operator Number(From x) => default; }
  public enum E { None }
  public class Pick {
    public Pick(object x) { Witness.Last="object"; }
    public Pick(int? x) { Witness.Last="int?"; }
    public Pick(bool? x) { Witness.Last="bool?"; }
    public Pick(Number? x) { Witness.Last="Number?"; }
    public Pick(long? x) { Witness.Last="long?"; }
    public Pick(E? x) { Witness.Last="E?"; }
  }
}
public class Call {
  public static object CaseWiden() => new Pick(1 as long?);
  public static object CaseNarrow() => new Pick(1L as int?);
  public static object CaseBoolean() => new Pick(1 as bool?);
  public static object CaseStruct() => new Pick(1 as Number?);
  public static object CaseNull() => new Pick(null as long?);
  public static object CaseEnum() => new Pick(3 as E?);
  public static object CaseOperator() => new Pick(default(From) as Number?);
  public static object CaseSourceNullable() => new Pick(default(int?) as long?);
  public static object CaseSourceNullableBad() => new Pick(default(int?) as bool?);
  public static object CaseBoolDateTime() => new Pick(true as System.DateTime?);
  public static object CaseStringValue() => new Pick("s" as long?);
}`,
  });

  it.each([
    ['CaseWiden', 'long?'],
    ['CaseNarrow', 'int?'],
    ['CaseNull', 'long?'],
    ['CaseEnum', 'E?'],
    ['CaseSourceNullable', 'long?'],
  ])('links the overload selected in %s', (method, parameter) => {
    expect(calls.targetsOf(`Method:As.cs:Call.${method}#0`)).toEqual([
      `Constructor:As.cs:Pick.Pick#1~${parameter}`,
    ]);
  });

  it.each([
    'CaseBoolean',
    'CaseStruct',
    'CaseOperator',
    'CaseSourceNullableBad',
    'CaseBoolDateTime',
    'CaseStringValue',
  ])('refuses the conversion rejected with CS0039 in %s', (method) => {
    const callerId = `Method:As.cs:Call.${method}#0`;
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({ callerId, name: 'Pick', detail: expect.any(String) }),
    );
  });
});
