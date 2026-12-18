import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

describe('C# array types written in constructor casts', () => {
  const calls = usePersistedMethodCalls({
    'Arrays.cs': `using static Matrix.Shelf;
namespace Matrix;
public static class Witness { public static string Last; }
public static class Shelf {
  public class Pick {
    public Pick(object x) { Witness.Last="object"; }
    public Pick(string[] x) { Witness.Last="string[]"; }
  }
}
public class Call {
  public static object CaseMissingArrayTarget() => new Pick((Missing[])null);
  public static object CaseMissingArraySource() => new Pick((object)default(Missing[]));
  public static object CaseDeclaredArray() => new Pick((string[])null);
}`,
  });

  it.each(['CaseMissingArrayTarget', 'CaseMissingArraySource'])(
    'requires the element type in %s',
    (method) => {
      const callerId = `Method:Arrays.cs:Call.${method}#0`;
      expect(calls.targetsOf(callerId)).toEqual([]);
      expect(calls.outcomes).toContainEqual(
        expect.objectContaining({ callerId, name: 'Pick', detail: 'unknown argument type' }),
      );
    },
  );

  it('uses the exact overload for an array of a known element type', () => {
    expect(calls.targetsOf('Method:Arrays.cs:Call.CaseDeclaredArray#0')).toEqual([
      'Constructor:Arrays.cs:Pick.Pick#1~string[]',
    ]);
  });
});

describe('C# array operands at a single object constructor', () => {
  const calls = usePersistedMethodCalls({
    'Review.cs': `using static Matrix.Shelf;
namespace Matrix;
public static class Shelf {
    public ref struct StackValue {}
    public class Only { public Only(object value) {} }
}
public class Cases {
    public static object CaseArrayMissing() => new Only((Missing[])null);
    public static object CaseBoxMissingArray() => new Only((object)default(Missing[]));
    public static object CaseRefStructArray() => new Only((StackValue[])null);
}`,
  });

  it.each(['CaseArrayMissing', 'CaseBoxMissingArray', 'CaseRefStructArray'])(
    'requires a valid array element type in %s',
    (method) => {
      const callerId = `Method:Review.cs:Cases.${method}#0`;
      expect(calls.targetsOf(callerId)).toEqual([]);
      expect(calls.outcomes).toContainEqual(
        expect.objectContaining({ callerId, name: 'Only', detail: 'unknown argument type' }),
      );
    },
  );
});
