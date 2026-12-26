import { describe, expect, it } from '../../../support/fixtures.js';
import { capturedConstructors } from '../../support/captured-constructors.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

describe('C# casts at imported nested constructor calls', () => {
  const source = `using static Matrix.Shelf;
using Alias = Matrix.Shelf.Base;
namespace Matrix;
public static class Witness { public static string Last; }
public static class Shelf {
    public interface IMark {}
    public class Base {}
    public sealed class Widget : Base, IMark {}
    public struct Number : IMark {}
    public ref struct StackValue {}
    public class Pick {
        public Pick(object x) { Witness.Last = "object"; }
        public Pick(Base x) { Witness.Last = "base"; }
        public Pick(IMark x) { Witness.Last = "interface"; }
        public Pick(Widget x) { Witness.Last = "widget"; }
        public Pick(int? x) { Witness.Last = "nullable"; }
    }
}
public class Call {
    public static object CaseObject() => new Pick((object)new Widget());
    public static object CaseBase() => new Pick((Base)new Widget());
    public static object CaseInterface() => new Pick((IMark)new Widget());
    public static object CaseBoxStruct() => new Pick((object)new Number());
    public static object CaseBoxInterface() => new Pick((IMark)new Number());
    public static object CaseChain() => new Pick((object)((Base)new Widget()));
    public static object CaseAlias() => new Pick((Alias)new Widget());
    public static object CaseAsBase() => new Pick(new Widget() as Base);
    public static object CaseAsInterface() => new Pick(new Widget() as Matrix.Shelf.IMark);
    public static object CaseDowncast() => new Pick((Widget)(Base)new Widget());
    public static object CaseAsDowncast() => new Pick(((object)new Widget()) as Widget);
    public static object CaseNullable() => new Pick((object)1 as int?);
    public static object CaseInvalidSealed() => new Pick((IMark)"invalid");
    public static object CaseInvalidAs() => new Pick("invalid" as IMark);
    public static object CaseInvalidChain() => new Pick((object)(IMark)"invalid");
    public static object CaseRefBox() => new Pick((object)new StackValue());
    public static object CaseNonnullableAs() => new Pick((object)1 as int);
}
public class Generic<T> where T : class {
    public static object CaseTypeParameter() => new Pick((T)(object)"s");
    public static object CaseAsParameter() => new Pick((object)"s" as T);
}`;
  const calls = usePersistedMethodCalls({ 'Casts.cs': source });
  const captured = capturedConstructors(source, 'Casts.cs');

  it.each([
    ['CaseChain', [{ target: 'Base' }, { target: 'object' }]],
    ['CaseAsDowncast', [{ target: 'object' }, { target: 'Widget', conditional: true }]],
  ] as const)('ties the ordered conversions in %s to the nested construction', (method, steps) => {
    const { startLine, startCol } = captured(method, 'Widget').atRange;
    expect(captured(method, 'Pick').argumentDetails?.[0]?.conversion).toEqual({
      source: 'Widget',
      sourceCall: { startLine, startCol },
      steps,
    });
  });

  it.each([
    ['Call.CaseObject', 'object'],
    ['Call.CaseBase', 'Base'],
    ['Call.CaseInterface', 'IMark'],
    ['Call.CaseBoxStruct', 'object'],
    ['Call.CaseBoxInterface', 'IMark'],
    ['Call.CaseChain', 'object'],
    ['Call.CaseAlias', 'Base'],
    ['Call.CaseAsBase', 'Base'],
    ['Call.CaseAsInterface', 'IMark'],
    ['Call.CaseDowncast', 'Widget'],
    ['Call.CaseAsDowncast', 'Widget'],
    ['Call.CaseNullable', 'int?'],
    ['Generic.CaseTypeParameter', 'object'],
    ['Generic.CaseAsParameter', 'object'],
  ] as const)('uses the static type of the conversion in %s', (method, parameter) => {
    const targets = calls.targetsOf(`Method:Casts.cs:${method}#0`);
    expect(targets.filter((id) => id.startsWith('Constructor:Casts.cs:Pick.Pick#'))).toEqual([
      `Constructor:Casts.cs:Pick.Pick#1~${parameter}`,
    ]);
  });

  it.each([
    'CaseInvalidSealed',
    'CaseInvalidAs',
    'CaseInvalidChain',
    'CaseRefBox',
    'CaseNonnullableAs',
  ])('refuses the invalid conversion in %s', (method) => {
    const callerId = `Method:Casts.cs:Call.${method}#0`;
    expect(calls.targetsOf(callerId).filter((id) => id.includes('Pick.Pick#'))).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({ callerId, reason: 'overload-inapplicable' }),
    );
  });
});
