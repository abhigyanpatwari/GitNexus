import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

const source = `using static Matrix.Shelf;
namespace Matrix;
public static class Witness { public static string Last; }
public static class Shelf {
    public class Widget {}
    public struct Small {
        public static implicit operator Small(byte value) => default;
    }
    public struct Box<T> {
        public static implicit operator Small(Box<T> value) => default;
    }
    public class Only {
        public Only(object value) { Witness.Last = "object"; }
    }
    public class Choice {
        public Choice(object value) { Witness.Last = "object"; }
        public Choice(Small value) { Witness.Last = "small"; }
    }
}
public class Cases {
    public static object CaseClosedOperator(Box<int> box) => new Choice(box);
    public static object CaseConstant() => new Choice(1);
    public static object CaseLarge() => new Choice(256);
    public static object CaseVariable() { int x=1; return new Choice(x); }
    public static object CaseByte() { byte x=1; return new Choice(x); }
    public static object CaseBadConditionalArm() { bool flag = false; return new Only(flag ? new Widget(42) : new Widget()); }
    public static object CaseBadSwitchArm() { bool flag = false; return new Only(flag switch {true => new Widget(42), false => new Widget()}); }
    public static object CaseSwitchConversion() { bool flag = false; return new Choice(flag switch {true => 1, false => 2}); }
    public static object CaseConditionalConversion() { bool flag = false; return new Choice(flag ? 1 : 2); }
}`;

describe('C# conversions of constructor expression arms', () => {
  const calls = usePersistedMethodCalls({ 'Review.cs': source });

  it('uses the conversion declared by the closed argument type', () => {
    expect(calls.targetsOf('Method:Review.cs:Cases.CaseClosedOperator#1')).toEqual([
      'Constructor:Review.cs:Choice.Choice#1~Small',
    ]);
  });

  it.each([
    ['Constant', 'Small'],
    ['Large', 'object'],
    ['Variable', 'object'],
    ['Byte', 'Small'],
    ['SwitchConversion', 'Small'],
    ['ConditionalConversion', 'object'],
  ])('binds %s to the compiler-selected parameter', (method, parameter) => {
    expect(calls.targetsOf(`Method:Review.cs:Cases.Case${method}#0`)).toEqual([
      `Constructor:Review.cs:Choice.Choice#1~${parameter}`,
    ]);
  });

  it.each(['BadConditionalArm', 'BadSwitchArm'])(
    'binds the enclosing call but refuses the invalid construction in %s',
    (method) => {
      const callerId = `Method:Review.cs:Cases.Case${method}#0`;
      // Both arms have static type Widget. Only the parameterless arm constructs one.
      expect(calls.targetsOf(callerId).slice().sort()).toEqual([
        'Class:Review.cs:Widget',
        'Constructor:Review.cs:Only.Only#1',
      ]);
      expect(calls.outcomes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            callerId,
            name: 'Widget',
            detail: 'constructor argument count',
          }),
        ]),
      );
    },
  );
});
