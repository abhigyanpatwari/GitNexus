import { describe, expect, it } from 'vitest';
import { usePersistedMethodCalls } from '../../helpers/persisted-method-calls.js';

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
