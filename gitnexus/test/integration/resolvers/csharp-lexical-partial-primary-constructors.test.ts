import { describe, expect, it } from 'vitest';
import { usePersistedMethodCalls } from '../../helpers/persisted-method-calls.js';

describe('constructors of a nested type split across partial declarations', () => {
  const calls = usePersistedMethodCalls({
    'Imports.cs': `using static Matrix.Shelf;
namespace Matrix;
public static class ImportedCalls {
 public static object CaseImportedAbstract() => new Split(1);
 public static object CaseImportedDerived() => new Child();
}`,
    'Parts.cs': `using System.Reflection;
namespace Matrix;
public static partial class Shelf {
 public abstract partial class Split {}
 public static object CaseAbstract() => new Split(1);
 public static object CaseDerived() { var c = new Child(); Witness.Last = typeof(Split).GetConstructors(BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public)[0].Attributes.ToString(); return c; }
}`,
    'Types.cs': `namespace Matrix;
public static class Witness { public static string Last; }
public static partial class Shelf {
 public partial class Split(int x) {}
 public sealed class Child() : Split(1) {}
}`,
  });

  it.each(['Parts.cs:Shelf.CaseDerived', 'Imports.cs:ImportedCalls.CaseImportedDerived'])(
    'binds %s to the concrete primary constructor',
    (caller) => {
      expect(calls.targetsOf(`Method:${caller}#0`)).toEqual(['Constructor:Types.cs:Child.Child#0']);
    },
  );

  it.each(['Parts.cs:Shelf.CaseAbstract', 'Imports.cs:ImportedCalls.CaseImportedAbstract'])(
    'refuses %s based on the abstract modifier from the other partial',
    (caller) => {
      const callerId = `Method:${caller}#0`;
      expect(calls.targetsOf(callerId)).toEqual([]);
      expect(calls.outcomes).toContainEqual(
        expect.objectContaining({ callerId, detail: 'abstract type' }),
      );
    },
  );
});
