/**
 * C# overloads chosen from arguments whose type is written at the call site
 * or declared outside the statement-local walk (#4323): casts, `as`,
 * `default(T)`, pattern and `out` variables, and fields and properties.
 *
 * Before #4323 these arguments were untyped, so `S.P(LogA)` / `S.P(ListB)`
 * kept both candidates and emitted no CALLS edge.
 */
import { describe, it, expect } from '../../../support/fixtures.js';
import { getRelationships, useFixture } from '../../../support/fixtures.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';

const TARGETS = `namespace Fx;

public class LogA { }
public class ListB { }

public static class S
{
    public static int P(LogA log) => 0;
    public static int P(ListB items) => 1;
}
`;

const CALLERS = `namespace Fx;

public class C
{
    private LogA _field = new LogA();
    public LogA Prop { get; } = new LogA();
    protected LogA Inherited = new LogA();
    private LogA item = new LogA();

    public int CallCast(object o) => S.P((LogA)o);
    public int CallAs(object o) => S.P(o as LogA);
    public int CallDefault() => S.P(default(LogA));

    public int CallPattern(object o)
    {
        if (o is LogA l) return S.P(l);
        return 0;
    }

    // A variable declared in an \`if\` condition is in scope after the \`if\`.
    public int CallPatternAfterIf(object o)
    {
        if (!(o is LogA l)) return 0;
        return S.P(l);
    }

    public int CallCasePattern(object o)
    {
        switch (o) { case LogA c: return S.P(c); }
        return 0;
    }

    public int CallSwitchArm(object o) => o switch { LogA a => S.P(a), _ => 0 };

    public int CallOut()
    {
        Get(out LogA got);
        return S.P(got);
    }

    // \`out var\` takes the parameter's type, which this lookup does not infer.
    public int CallOutVar()
    {
        Get(out var got);
        return S.P(got);
    }

    public int CallField() => S.P(_field);
    public int CallThisField() => S.P(this._field);
    public int CallProperty() => S.P(Prop);

    // Each \`x\` is scoped to its own branch.
    public int CallSiblingPatterns(object o, bool b)
    {
        if (b) { if (o is LogA x) return S.P(x); }
        else { if (o is ListB x) return S.P(x); }
        return 0;
    }

    // \`item\` here is the field, but the member also binds a local \`item\`
    // (in another scope), so the argument stays untyped rather than risk it.
    public int CallFieldNamedLikeLocal(object o)
    {
        switch (o) { case ListB item: break; }
        return S.P(item);
    }

    static void Get(out LogA a) { a = new LogA(); }
}

public class D : C
{
    // Lookup continues into the base type after the lexical walk misses.
    public int CallInheritedField() => S.P(Inherited);
}
`;

const P_LOG = 'Method:Targets.cs:S.P#1~LogA';
const P_LIST = 'Method:Targets.cs:S.P#1~ListB';

interface Row {
  readonly source: string;
  /** Every CALLS target id of `S.P` from `source`, sorted. Empty = no edge. */
  readonly targets: readonly string[];
}

const ROWS: readonly Row[] = [
  { source: 'CallCast', targets: [P_LOG] },
  { source: 'CallAs', targets: [P_LOG] },
  { source: 'CallDefault', targets: [P_LOG] },
  { source: 'CallPattern', targets: [P_LOG] },
  { source: 'CallPatternAfterIf', targets: [P_LOG] },
  { source: 'CallCasePattern', targets: [P_LOG] },
  { source: 'CallSwitchArm', targets: [P_LOG] },
  { source: 'CallOut', targets: [P_LOG] },
  { source: 'CallOutVar', targets: [] },
  { source: 'CallField', targets: [P_LOG] },
  { source: 'CallThisField', targets: [P_LOG] },
  { source: 'CallProperty', targets: [P_LOG] },
  { source: 'CallSiblingPatterns', targets: [P_LIST, P_LOG] },
  { source: 'CallFieldNamedLikeLocal', targets: [] },
  { source: 'CallInheritedField', targets: [P_LOG] },
];

describe.skipIf(!isLanguageAvailable(SupportedLanguages.CSharp))(
  'C# overload selection from written and member-scoped argument types (#4323)',
  () => {
    const result = useFixture('csharp-overload-argument-shapes', {
      'Targets.cs': TARGETS,
      'Callers.cs': CALLERS,
    });

    it.each(ROWS)('S.P called from $source reaches $targets', ({ source, targets }) => {
      const reached = getRelationships(result(), 'CALLS')
        .filter((edge) => edge.source === source && edge.target === 'P')
        .map((edge) => edge.rel.targetId)
        .sort();
      expect(reached).toEqual(targets);
    });
  },
);
