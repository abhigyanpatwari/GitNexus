import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

describe('C# closed framework collection aliases in constructor overloads', () => {
  const calls = usePersistedMethodCalls({
    'Types.cs': `using Items = System.Collections.Generic.IEnumerable<object>;
namespace Matrix;
public static class Witness { public static string Last; }
public static class Shelf {
 public class Pick {
  public Pick(object x) { Witness.Last = "object"; }
  public Pick(Items x) { Witness.Last = "sequence"; }
 }
 public class Only { public Only(Items x) { Witness.Last = "sequence"; } }
}`,
    'Calls.cs': `using static Matrix.Shelf;
using static Decl.Inner.Domain;
using TextList = System.Collections.Generic.List<string>;
namespace Matrix;
public class Calls {
 public class Token {}
 public static object CaseDeclaredElement() { Decl.Token[] x = default; return new Scoped(x); }
 public static object CaseCallerElement() { Token[] x = default; return new Scoped(x); }
 public static object CaseArray() { string[] x = default; return new Pick(x); }
 public static object CaseInts() { int[] x = default; return new Pick(x); }
 public static object CaseList() { TextList x = default; return new Pick(x); }
 public static object CaseOnly() { string[] x = default; return new Only(x); }
}`,
    'Scope.cs': `namespace Decl {
 public class Token {}
 namespace Inner {
  using Items = System.Collections.Generic.IEnumerable<Token>;
  public static class Domain {
   public class Scoped {
    public Scoped(Items items) { Matrix.Witness.Last = "scoped"; }
    public Scoped(object other) { Matrix.Witness.Last = "other"; }
   }
  }
 }
}`,
  });

  it.each([
    ['Array', 'Types.cs:Pick.Pick#1~Items'],
    ['Ints', 'Types.cs:Pick.Pick#1~object'],
    ['List', 'Types.cs:Pick.Pick#1~Items'],
    ['Only', 'Types.cs:Only.Only#1'],
    ['DeclaredElement', 'Scope.cs:Scoped.Scoped#1~Items'],
    ['CallerElement', 'Scope.cs:Scoped.Scoped#1~object'],
  ])('persists the selected constructor for %s', (method, target) => {
    expect(calls.targetsOf(`Method:Calls.cs:Calls.Case${method}#0`)).toEqual([
      `Constructor:${target}`,
    ]);
  });
});
