import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

describe('C# cast targets in their lexical scope', () => {
  const calls = usePersistedMethodCalls({
    'Shadow.cs': `using static Matrix.Shelf;
namespace Matrix {
  public static class Witness { public static string Last; }
  public class TopWidget {}
  public static class Shelf {
    public abstract class Abstract {}
    public static class Static {}
    public ref struct StackValue {}
    public class Widget {}
    public class Fake {}
    public class T : Widget {}
    public class Pick {
        public Pick(object x) { Witness.Last="object"; }
        public Pick(Widget x) { Witness.Last="widget"; }
        public Pick(Abstract x) { Witness.Last="abstract"; }
        public Pick(StackValue x) { Witness.Last="stack"; }
    }
  }
  public class Generic<T> where T : class {
     public static object CaseGenericShadow() => new Pick((T)(object)"x");
  }
  public class Call {
    public static object CaseVoidCast() => new Pick((void)default);
    public static object CaseAbstractCast() => new Pick((Abstract)default);
    public static object CaseStaticCast() => new Pick((Static)default);
    public static object CaseRefCast() => new Pick((StackValue)default);
    public static object CaseRefCastBox() => new Pick((object)(StackValue)default);
    public static object CaseTopLevelBox() => new Pick((object)new TopWidget());
    public static object CaseSystemCast() => new Pick((System.Object)new Widget());
    public static object CaseRootSystemCast() => new Pick((global::System.Object)new Widget());
  }
}
namespace Shadow {
  using System = Matrix.Shelf.Fake;
  public class Call {
    public static object CaseMissingSystemMember() => new Pick((System.Object)new Widget());
    public static object CaseRootDespiteShadow() => new Pick((global::System.Object)new Widget());
  }
}`,
  });

  it.each([
    ['Generic.CaseGenericShadow', 'object'],
    ['Matrix.Call.CaseAbstractCast', 'Abstract'],
    ['Matrix.Call.CaseRefCast', 'StackValue'],
    ['Matrix.Call.CaseTopLevelBox', 'object'],
    ['Matrix.Call.CaseSystemCast', 'object'],
    ['Matrix.Call.CaseRootSystemCast', 'object'],
    ['Shadow.Call.CaseRootDespiteShadow', 'object'],
  ])('links the overload selected in %s', (method, parameter) => {
    const targets = calls.targetsOf(`Method:Shadow.cs:${method}#0`);
    expect(targets.filter((id) => id.startsWith('Constructor:Shadow.cs:Pick.Pick#'))).toEqual([
      `Constructor:Shadow.cs:Pick.Pick#1~${parameter}`,
    ]);
  });

  it.each([
    'Matrix.Call.CaseVoidCast',
    'Matrix.Call.CaseStaticCast',
    'Matrix.Call.CaseRefCastBox',
    'Shadow.Call.CaseMissingSystemMember',
  ])('records a refusal for the cast in %s', (method) => {
    const callerId = `Method:Shadow.cs:${method}#0`;
    expect(calls.targetsOf(callerId).filter((id) => id.includes('Pick.Pick#'))).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({ callerId, name: 'Pick', detail: expect.any(String) }),
    );
  });
});
