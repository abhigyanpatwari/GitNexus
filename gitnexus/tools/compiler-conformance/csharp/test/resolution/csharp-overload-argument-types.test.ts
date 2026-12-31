/**
 * C# overloads chosen from typed identifier arguments (#4312).
 *
 * `SameArity.Project(log, 5)` has two same-arity overloads. Before #4312 the
 * identifier `log` was untyped and `5` (an `int`) matched neither `ulong tick`
 * exactly, so the call kept both candidates and emitted no CALLS edge. An
 * identifier argument now takes its parameter or local type, and C#
 * conversion ranking accepts `5` → `ulong`.
 *
 * Calls whose winner cannot be proven stay unresolved instead of guessing.
 */
import { describe, it, expect, getRelationships, useFixture } from '../../../support/fixtures.js';
import { compareCodeUnits } from '../../../../../dist/lib/utils.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';

const TARGETS = `using System.Collections.Generic;

namespace Fx;

public class LogA { }
public class ListB { }
public class Base { }
public class Derived : Base { }
public class Other { }

public static class SameArity
{
    public static int Project(LogA? log, ulong tick, int stale = 1) => 0;
    public static int Project(ListB? items, ulong tick, int stale = 1) => 1;
}

public static class Single
{
    public static int Project(LogA? log, ulong tick, int stale = 1) => 0;
}

public static class DistinctArity
{
    public static int Project(LogA? log) => 0;
    public static int Project(ListB? items, ulong tick) => 1;
}

public static class Width
{
    public static int Take(int value) => 0;
    public static int Take(long value) => 1;
}

public static class Narrow
{
    public static int Take(ulong value) => 0;
    public static int Take(long value) => 1;
}

public static class Better
{
    public static int Take(long value) => 0;
    public static int Take(float value) => 1;
}

public static class Chars
{
    public static int Take(char value) => 0;
    public static int Take(long value) => 1;
}

public static class Mixed
{
    public static int Take(LogA log, int n) => 0;
    public static int Take(object o, long n) => 1;
}

public static class Pair
{
    public static int Take(Base b, long x) => 0;
    public static int Take(Other o, int x) => 1;
}

public static class Named
{
    public static int Pick(object x, int named) => 0;
    public static int Pick(string x, int other) => 1;
}

public static class Lifted
{
    public static int Pick(bool? b, float f) => 0;
    public static int Pick(bool b, long l) => 1;
}

public static class LiftedTie
{
    public static int Pick(bool? b, long l) => 0;
    public static int Pick(bool b, float f) => 1;
}

public static class Qualified
{
    public static int Pick(Left.Item i, float f) => 0;
    public static int Pick(Right.Item i, long l) => 1;
}

public static class Source
{
    public static string[] Collection(string s) => null;
    public static string[] Collection(Right.Item i) => null;
}

public static class Ctor
{
    public static int Pick(string s) => 0;
    public static int Pick(LogA a) => 1;
}

public class Item { }

public static class Exact
{
    public static int Pick(bool b) => 0;
    public static int Pick(bool? b) => 1;
}

public static class Echo
{
    public static string Pick(string s) => s;
    public static string Pick(LogA a) => null;
}

public static class QualifiedNew
{
    public static int Pick(Item i, long l) => 0;
    public static int Pick(Right.Item i, float f) => 1;
}

public static class QualifiedOnly
{
    public static int Pick(Right.Item i) => 0;
    public static int Pick(LogA a) => 1;
}

public static class Generic
{
    public static int Pick(List<ListB> items) => 0;
    public static int Pick(object o) => 1;
}

public static class GenericMatch
{
    public static int Pick(List<LogA> logs) => 0;
    public static int Pick(string s) => 1;
}

public static class Money
{
    public static int Take(decimal value) => 0;
    public static int Take(double value) => 1;
}
`;

const ITEMS = `namespace Left { public class Item { } }
namespace Right { public class Item { } }
`;

const CALLERS = `using System.Collections.Generic;

namespace Fx;

public static class Callers
{
    public static int CallSameArity(LogA log) => SameArity.Project(log, 5);
    public static int CallSingle(LogA log) => Single.Project(log, 5);
    public static int CallDistinctArity(LogA log) => DistinctArity.Project(log);

    public static int CallLocal()
    {
        ListB items = new ListB();
        return SameArity.Project(items, 5);
    }

    public static int CallVar()
    {
        var items = new ListB();
        return SameArity.Project(items, 5);
    }

    public static void CallForeach(List<LogA> logs)
    {
        foreach (LogA entry in logs) SameArity.Project(entry, 5);
    }

    public static int CallLocalFunction(ListB items)
    {
        int Inner() => SameArity.Project(items, 5);
        return Inner();
    }

    // \`5L\` is a long; before #4312 every integer literal was typed int.
    public static int CallLongLiteral() => Width.Take(5L);
    // Too large for int, so the literal is a uint; only Take(long) accepts it.
    public static int CallWideLiteral() => Width.Take(3000000000);

    // long is the better conversion target: long converts to float, not back.
    public static int CallBetterTarget() => Better.Take(5);
    // An int constant does not convert implicitly to char, so only Take(long) applies.
    public static int CallCharCandidate() => Chars.Take(5);

    // An int variable widens to long. Only a constant can convert to ulong.
    public static int CallIntVariable()
    {
        int n = 5;
        return Narrow.Take(n);
    }

    // A nonconstant long rules out the int slot. The remaining object overload
    // also requires proving that the LogA argument can convert to object.
    public static int CallMixedUnknown(LogA log, long n) => Mixed.Take(log, n);

    // Derived converts to Base but not to Other. Without a type hierarchy
    // neither class conversion is known, so the better int slot of
    // Take(Other, int) must not win. Before #4312 it did, on the int slot alone.
    public static int CallUnknownConversion(Derived d) => Pair.Take(d, 5);

    // \`named:\` binds by name: only Pick(object, int named) applies, though
    // \`s\` matches the string overload's first slot exactly.
    public static int CallNamed(string s) => Named.Pick(s, named: 0);
    public static int CallNamedOther(string s) => Named.Pick(s, other: 0);
    // bool? does not convert to bool, so C# picks Pick(bool?, float).
    public static int CallLifted(bool? b) => Lifted.Pick(b, 5);
    // A bool argument prefers bool over bool?, and 5 prefers long over float.
    public static int CallLiftedPlain(bool b) => Lifted.Pick(b, 5);
    // bool prefers Pick(bool, float), 5 prefers Pick(bool?, long): ambiguous.
    public static int CallLiftedTie(bool b) => LiftedTie.Pick(b, 5);
    // Left.Item converts only to the Left.Item overload.
    public static int CallQualified(Left.Item i) => Qualified.Pick(i, 5);
    public static int CallNewString(char[] chars) => Ctor.Pick(new string(chars));

    // Both overloads erase to Pick(bool); identity beats the lifted bool?.
    public static int CallNullableExact(bool b) => Exact.Pick(b);
    // An earlier declarator of the same statement is in scope.
    public static string CallSameStatement()
    {
        string s = "x", t = Echo.Pick(s);
        return t;
    }
    // Right.Item does not convert to Fx.Item, so C# picks Pick(Right.Item, float);
    // an argument erased to \`Item\` would rank as Fx.Item and pick Pick(Item, long).
    public static int CallQualifiedNew() => QualifiedNew.Pick(new Right.Item(), 5);
    public static int CallQualifiedOnly() => QualifiedOnly.Pick(new Right.Item());

    // List<LogA> does not convert to List<ListB>; C# picks Pick(object).
    public static int CallGenericMismatch() => Generic.Pick(new List<LogA>());
    public static int CallGenericMatch() => GenericMatch.Pick(new List<LogA>());

    // Compiler-negative (CS0121): decimal and double have no implicit conversion
    // between them, so neither is the better target of an int. No edge.
    public static int CallAmbiguousDecimal() => Money.Take(1);
    public static int CallDecimalLiteral() => Money.Take(1m);

    // Inside the method a ref/in parameter has its declared type.
    public static int CallRefParameter(ref LogA log) => SameArity.Project(log, 5);
    public static int CallInParameter(in ListB items) => SameArity.Project(items, 5);
}

public class Fields
{
    private Right.Item item = new Right.Item();

    // The iteration variable is in scope in the loop body only, so the
    // argument is the Right.Item field, not the string being declared.
    public void CallForeachCollection()
    {
        foreach (string item in Source.Collection(item)) { }
    }
}
`;

const SAME_LOG = 'Method:Targets.cs:SameArity.Project#3~LogA?,ulong,int';
const SAME_LIST = 'Method:Targets.cs:SameArity.Project#3~ListB?,ulong,int';

interface Row {
  readonly source: string;
  readonly member: string;
  /** Every CALLS target id of `member` from `source`, sorted. Empty = no edge. */
  readonly targets: readonly string[];
}

const ROWS: readonly Row[] = [
  { source: 'CallSameArity', member: 'Project', targets: [SAME_LOG] },
  { source: 'CallSingle', member: 'Project', targets: ['Method:Targets.cs:Single.Project#3'] },
  {
    source: 'CallDistinctArity',
    member: 'Project',
    targets: ['Method:Targets.cs:DistinctArity.Project#1'],
  },
  { source: 'CallLocal', member: 'Project', targets: [SAME_LIST] },
  { source: 'CallVar', member: 'Project', targets: [SAME_LIST] },
  { source: 'CallForeach', member: 'Project', targets: [SAME_LOG] },
  { source: 'Inner', member: 'Project', targets: [SAME_LIST] },
  { source: 'CallLongLiteral', member: 'Take', targets: ['Method:Targets.cs:Width.Take#1~long'] },
  { source: 'CallWideLiteral', member: 'Take', targets: ['Method:Targets.cs:Width.Take#1~long'] },
  { source: 'CallBetterTarget', member: 'Take', targets: ['Method:Targets.cs:Better.Take#1~long'] },
  { source: 'CallCharCandidate', member: 'Take', targets: ['Method:Targets.cs:Chars.Take#1~long'] },
  { source: 'CallIntVariable', member: 'Take', targets: ['Method:Targets.cs:Narrow.Take#1~long'] },
  { source: 'CallMixedUnknown', member: 'Take', targets: [] },
  { source: 'CallUnknownConversion', member: 'Take', targets: [] },
  { source: 'CallNamed', member: 'Pick', targets: ['Method:Targets.cs:Named.Pick#2~object,int'] },
  {
    source: 'CallNamedOther',
    member: 'Pick',
    targets: ['Method:Targets.cs:Named.Pick#2~string,int'],
  },
  {
    source: 'CallLifted',
    member: 'Pick',
    targets: ['Method:Targets.cs:Lifted.Pick#2~bool?,float'],
  },
  {
    source: 'CallLiftedPlain',
    member: 'Pick',
    targets: ['Method:Targets.cs:Lifted.Pick#2~bool,long'],
  },
  { source: 'CallLiftedTie', member: 'Pick', targets: [] },
  { source: 'CallQualified', member: 'Pick', targets: [] },
  { source: 'CallForeachCollection', member: 'Collection', targets: [] },
  { source: 'CallNewString', member: 'Pick', targets: ['Method:Targets.cs:Ctor.Pick#1~string'] },
  { source: 'CallNullableExact', member: 'Pick', targets: ['Method:Targets.cs:Exact.Pick#1~bool'] },
  {
    source: 'CallSameStatement',
    member: 'Pick',
    targets: ['Method:Targets.cs:Echo.Pick#1~string'],
  },
  { source: 'CallQualifiedNew', member: 'Pick', targets: [] },
  {
    source: 'CallQualifiedOnly',
    member: 'Pick',
    targets: ['Method:Targets.cs:QualifiedOnly.Pick#1~Right.Item'],
  },
  {
    source: 'CallGenericMismatch',
    member: 'Pick',
    targets: ['Method:Targets.cs:Generic.Pick#1~object'],
  },
  {
    source: 'CallGenericMatch',
    member: 'Pick',
    targets: ['Method:Targets.cs:GenericMatch.Pick#1~List<LogA>'],
  },
  { source: 'CallAmbiguousDecimal', member: 'Take', targets: [] },
  {
    source: 'CallDecimalLiteral',
    member: 'Take',
    targets: ['Method:Targets.cs:Money.Take#1~decimal'],
  },
  { source: 'CallRefParameter', member: 'Project', targets: [SAME_LOG] },
  { source: 'CallInParameter', member: 'Project', targets: [SAME_LIST] },
];

describe.skipIf(!isLanguageAvailable(SupportedLanguages.CSharp))(
  'C# overload selection from argument types (#4312)',
  () => {
    const result = useFixture('csharp-overload-argument-types', {
      'Targets.cs': TARGETS,
      'Callers.cs': CALLERS,
      'Items.cs': ITEMS,
    });

    it.each(ROWS)('$member called from $source reaches $targets', ({ source, member, targets }) => {
      const reached = getRelationships(result(), 'CALLS')
        .filter((edge) => edge.source === source && edge.target === member)
        .map((edge) => edge.rel.targetId)
        .sort(compareCodeUnits);
      expect(reached).toEqual(targets);
    });
  },
);
