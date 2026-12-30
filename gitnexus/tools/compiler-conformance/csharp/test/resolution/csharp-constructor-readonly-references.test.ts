import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

describe.each([
  {
    label: 'parameters',
    owner: 'Modifiers',
    source: `using System;
using static Matrix.Shelf;
namespace Matrix;
public static class Witness { public static string Last; }
public static class Shelf {
    public class Read { public Read(ref readonly int x) { Witness.Last="ref readonly"; } }
    public class Modes {
        public Modes(in int x) { Witness.Last="in"; }
        public Modes(int x) { Witness.Last="value"; }
    }
    public class Write { public Write(ref int x) { Witness.Last="ref"; } }
    public class Output { public Output(out int x) { x=1; Witness.Last="out"; } }
}
public class Modifiers {
    public static object CaseRefRead() { int x=1; return new Read(ref x); }
    public static object CaseInRead() { int x=1; return new Read(in x); }
    public static object CaseBareRead() { int x=1; return new Read(x); }
    public static object CaseTemporaryRead() => new Read(1);
    public static object CaseOutRead() { int x=1; return new Read(out x); }
    public static object CaseRefIn() { int x=1; return new Modes(ref x); }
    public static object CaseExplicitIn() { int x=1; return new Modes(in x); }
    public static object CaseValue() { int x=1; return new Modes(x); }
    public static object CaseOut() { int x; return new Output(out x); }
    public static object CaseMisplacedIn() { int x=1; return new Output(in x); }
    public static object CaseReadLocation(ref readonly int x) => new Read(in x);
    public static object CaseWriteReadonly(ref readonly int x) => new Write(ref x);
    public static object CaseOutReadonly(ref readonly int x) => new Output(out x);
}`,
    cases: [
      ['CaseRefRead#0', 'Read.Read#1'],
      ['CaseInRead#0', 'Read.Read#1'],
      ['CaseBareRead#0', 'Read.Read#1'],
      ['CaseTemporaryRead#0', 'Read.Read#1'],
      ['CaseOutRead#0', null],
      ['CaseRefIn#0', 'Modes.Modes#1~in int'],
      ['CaseExplicitIn#0', 'Modes.Modes#1~in int'],
      ['CaseValue#0', 'Modes.Modes#1~int'],
      ['CaseOut#0', 'Output.Output#1'],
      ['CaseMisplacedIn#0', null],
      ['CaseReadLocation#1', 'Read.Read#1'],
      ['CaseWriteReadonly#1', null],
      ['CaseOutReadonly#1', null],
    ],
  },
  {
    label: 'locations and primary constructors',
    owner: 'MoreModes',
    source: `using static Matrix.Shelf;
namespace Matrix;
public static class Witness { public static string Last; public static int Mark(int x) { Last="primary"; return x; } }
public static class Shelf {
    public class Select {
        public Select(ref readonly int x) { Witness.Last="read"; }
        public Select(int x) { Witness.Last="value"; }
    }
    public class Read { public Read(ref readonly int x) { Witness.Last="readonly"; } }
    public class Spaced { public Spaced(ref   readonly int x) { Witness.Last="spaced"; } }
    public class Split { public Split(ref
        readonly int x) { Witness.Last="split"; } }
    public class Write { public Write(ref int x) { Witness.Last="ref"; } }
    public class Primary(ref readonly int x) { public int Value=Witness.Mark(x); }
}
public class MoreModes {
    public static object CaseBare() { int x=1; return new Select(x); }
    public static object CaseIn() { int x=1; return new Select(in x); }
    public static object CaseRef() { int x=1; return new Select(ref x); }
    public static object CasePrimary() { int x=1; return new Primary(in x); }
    public static object CaseSpaced() { int x=1; return new Spaced(in x); }
    public static object CaseSplit() { int x=1; return new Split(in x); }
    public static object CaseReadonlyRef(ref readonly int x) => new Read(ref x);
    public static object CaseReadonlyLocal() { int x=1; ref readonly int loc=ref x; return new Read(in loc); }
    public static object CaseBadLocal() { int x=1; ref readonly int loc=ref x; return new Write(ref loc); }
    static readonly int field=1;
    public static object CaseConstLocal() { const int x=1; return new Read(in x); }
    public static object CaseField() => new Read(in field);
    public static object CaseInvalidField() => new Write(ref field);
    public static object CaseConstWithoutMode() { const int x=1; return new Read(x); }
}`,
    cases: [
      ['CaseBare#0', 'Select.Select#1~int'],
      ['CaseIn#0', 'Select.Select#1~ref readonly int'],
      ['CaseRef#0', 'Select.Select#1~ref readonly int'],
      ['CasePrimary#0', 'Primary.Primary#1'],
      ['CaseSpaced#0', 'Spaced.Spaced#1'],
      ['CaseSplit#0', 'Split.Split#1'],
      ['CaseReadonlyRef#1', null],
      ['CaseReadonlyLocal#0', 'Read.Read#1'],
      ['CaseBadLocal#0', null],
      ['CaseConstLocal#0', null],
      ['CaseField#0', 'Read.Read#1'],
      ['CaseInvalidField#0', null],
      ['CaseConstWithoutMode#0', 'Read.Read#1'],
    ],
  },
] satisfies { label: string; owner: string; source: string; cases: [string, string | null][] }[])(
  'C# readonly references for $label',
  ({ owner, source, cases }) => {
    const calls = usePersistedMethodCalls({ 'Stage.cs': source });
    it.each(cases)('%s', (method, target) => {
      const callerId = `Method:Stage.cs:${owner}.${method}`;
      expect(calls.targetsOf(callerId)).toEqual(target ? [`Constructor:Stage.cs:${target}`] : []);
      if (!target) {
        expect(calls.outcomes).toContainEqual(
          expect.objectContaining({ callerId, kind: 'suppressed', detail: expect.any(String) }),
        );
      }
    });
  },
);
