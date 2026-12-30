import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

describe('C# constructor lookup with a namespace following a using on the same line', () => {
  const calls = usePersistedMethodCalls({
    'Compact.cs': `using System; using static Matrix.Shelf; namespace Matrix {
  public static class Witness { public static string Last; }
  public static class Shelf {
    public class C {
      public C(int value) { Witness.Last = "int"; }
      public C(string value) { Witness.Last = "string"; }
    }
  }
  public class Calls {
    public static object CaseString() { return new C("text"); }
    public static object CaseInvalid() { return new C(true); }
  }
}`,
  });

  it('selects the second overload for a string', () => {
    expect(calls.targetsOf('Method:Compact.cs:Calls.CaseString#0')).toEqual([
      'Constructor:Compact.cs:C.C#1~string',
    ]);
  });

  it('records a refusal for the incompatible bool without emitting a call', () => {
    const callerId = 'Method:Compact.cs:Calls.CaseInvalid#0';
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({ callerId, detail: 'constructor argument types' }),
    );
  });
});
