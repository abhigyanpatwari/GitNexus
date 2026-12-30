import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

describe.each([
  {
    label: 'framework and lexical names',
    file: 'Fields.cs',
    source: `using System;
using G = global::System.Guid;
using static Matrix.Shelf;
namespace Matrix;
public static class Witness { public static string Last; }
public static class Shelf {
    public class Pick {
        public Pick(object x) { Witness.Last="object"; }
        public Pick(Guid x) { Witness.Last="Guid"; }
        public Pick(string x) { Witness.Last="string"; }
    }
}
public class Fields {
    public static object CaseBox() => new Pick((object)System.Guid.Empty);
    public static object CaseRooted() => new Pick((object)global::System.Guid.Empty);
    public static object CaseAlias() => new Pick(G.Empty);
    public static object CaseGuid() => new Pick(Guid.Empty);
    public static object CaseString() => new Pick(System.String.Empty);
    public static object CaseAsObject() => new Pick(System.Guid.Empty as object);
    public static object CaseMissing() => new Pick((object)System.Guid.Absent);
    public static object CaseLocalShadow() { int System=0; return new Pick((object)System.Guid.Empty); }
    public static object CaseWrongCast() => new Pick((string)System.Guid.Empty);
}
public class NestedNames {
    public static class Guid { public static string Empty = "source"; }
    public static object CaseNestedField() => new Pick(Guid.Empty);
    public static object CaseKeywordField() => new Pick(string.Empty);
    public static object CaseUnknownField() => new Pick((object)Guid.Absent);
}
public class Hidden {
    private static int System = 0;
    public static object CaseFieldShadow() => new Pick((object)System.Guid.Empty);
    public static object CaseFieldRooted() => new Pick(global::System.Guid.Empty);
}`,
    cases: [
      ['Fields.CaseBox', 'object'],
      ['Fields.CaseRooted', 'object'],
      ['Fields.CaseAlias', 'Guid'],
      ['Fields.CaseGuid', 'Guid'],
      ['Fields.CaseString', 'string'],
      ['Fields.CaseAsObject', 'object'],
      ['Fields.CaseMissing', null],
      ['Fields.CaseLocalShadow', null],
      ['Fields.CaseWrongCast', null],
      ['NestedNames.CaseNestedField', 'string'],
      ['NestedNames.CaseKeywordField', 'string'],
      ['NestedNames.CaseUnknownField', null],
      ['Hidden.CaseFieldShadow', null],
      ['Hidden.CaseFieldRooted', 'Guid'],
    ],
  },
  {
    label: 'source declarations and aliases',
    file: 'Shadow.cs',
    source: `using static Matrix.Shelf;
namespace Matrix {
    public static class Witness { public static string Last; }
    public static class Shelf {
        public class Pick {
            public Pick(object x) { Witness.Last="object"; }
            public Pick(int x) { Witness.Last="int"; }
        }
    }
}
namespace Client {
    using System = Shadow;
    public static class Shadow {
        public static class Guid { public static int Empty = 7; }
    }
    public class Other {
        public static object CaseSource() => new Pick(System.Guid.Empty);
        public static object CaseSourceBox() => new Pick((object)System.Guid.Empty);
        public static object CaseRootedFramework() => new Pick((object)global::System.Guid.Empty);
        public static object CaseAliasMissing() => new Pick((object)System.String.Empty);
    }
}
namespace OtherClient {
    public static class System {
        public ref struct StackValue {}
        public static class Guid { public static StackValue Empty => default; }
    }
    public class Negative {
        public static object CaseRefStruct() => new Pick((object)System.Guid.Empty);
        public static object CaseMemberMissing() => new Pick((object)System.Guid.Missing);
    }
}`,
    cases: [
      ['Other.CaseSource', 'int'],
      ['Other.CaseSourceBox', 'object'],
      ['Other.CaseRootedFramework', 'object'],
      ['Other.CaseAliasMissing', null],
      ['Negative.CaseRefStruct', null],
      ['Negative.CaseMemberMissing', null],
    ],
  },
] satisfies { label: string; file: string; source: string; cases: [string, string | null][] }[])(
  'C# static field operands with $label',
  ({ file, source, cases }) => {
    const calls = usePersistedMethodCalls({ [file]: source });
    it.each(cases)('checks the constructor for %s', (method, parameter) => {
      const callerId = `Method:${file}:${method}#0`;
      expect(calls.targetsOf(callerId)).toEqual(
        parameter ? [`Constructor:${file}:Pick.Pick#1~${parameter}`] : [],
      );
      if (!parameter)
        expect(calls.outcomes).toContainEqual(
          expect.objectContaining({ callerId, kind: 'suppressed', detail: expect.any(String) }),
        );
    });
  },
);
