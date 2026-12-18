import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

/**
 * A qualified constructor names its type in source. With `using TrackerPro;`
 * in scope, `new UnityEngine.Rect()` must not fall back to the imported
 * `TrackerPro.Rect` by simple name, and `using A.B;` must not make the
 * namespace name `B` available outside `A`.
 */
describe('C#: a qualified constructor only binds a type its written path names', () => {
  const calls = usePersistedMethodCalls({
    'Lib/Types.cs': `
namespace TrackerPro { public class Rect { public Rect(int x) { } } }
namespace Gen { public class Bag<T> { } }
namespace A.B { public class Type { } }
`,
    'App/GlobalAlias.cs': `global using GAlias = TrackerPro;`,
    // Compiler-negative controls live alongside the positive controls in this fixture.
    'App/Ui.cs': `
using TrackerPro;
using TP = TrackerPro;
using A.B;
using G = Gen;

namespace MyGame {
  public class Ui {
    public void Unity() { var r = new UnityEngine.Rect(1); }
    public void Other() { var b = new System.Collections.Generic.Bag<int>(); }
    public void Plain() { var r = new Rect(1); }
    public void Alias() { var r = new TP.Rect(1); }
    public void Full() { var r = new TrackerPro.Rect(1); }
    public void Global() { var r = new global::TrackerPro.Rect(1); }
    public void GlobalAlias() { var r = new GAlias.Rect(1); }
    public void BareGlobal() { var r = new global::Rect(1); }
    public void Beta() { var t = new B.Type(); }
    public void NamespaceAlias() { var b = new G.Bag<int>(); }
    public void GenericExact() { var b = new Gen.Bag<int>(); }
  }
}
`,
    'App/SameNamespace.cs': `
using A.B;

namespace A {
  public class InA {
    public void Relative() { var t = new B.Type(); }
  }
}

namespace A.C {
  public class InAC {
    public void NestedRelative() { var t = new B.Type(); }
  }
}

namespace X.A {
  public class Outside {
    public void OutsideRelative() { var t = new B.Type(); }
  }
}
`,
  });

  const ui = (method: string) => `Method:App/Ui.cs:Ui.${method}#0`;

  it('drops the edges whose qualifier cannot name the candidate', () => {
    for (const caller of [
      ...['Unity', 'Other', 'Beta', 'BareGlobal'].map(ui),
      'Method:App/SameNamespace.cs:Outside.OutsideRelative#0',
    ]) {
      expect(calls.declarations.has(caller)).toBe(true);
      expect(calls.targetsOf(caller)).toEqual([]);
    }
  });

  it('keeps every path that does name the candidate', () => {
    const paths = [
      [
        'Constructor:Lib/Types.cs:Rect.Rect#1',
        ['Alias', 'Full', 'Global', 'GlobalAlias', 'Plain'].map(ui),
      ],
      ['Class:Lib/Types.cs:Bag', ['GenericExact', 'NamespaceAlias'].map(ui)],
      [
        'Class:Lib/Types.cs:Type',
        [
          'Method:App/SameNamespace.cs:InA.Relative#0',
          'Method:App/SameNamespace.cs:InAC.NestedRelative#0',
        ],
      ],
    ] as const;
    for (const [target, callers] of paths) {
      expect(calls.declarations.has(target)).toBe(true);
      expect(calls.callersOf(target)).toEqual(callers);
      for (const caller of callers) expect(calls.targetsOf(caller)).toEqual([target]);
    }
  });
});

describe('C#: aliases bind in their declaring scope', () => {
  const calls = usePersistedMethodCalls({
    'Lib.cs': `
namespace Real.Nested { public class Spaced { } }
namespace Left.Impl { public class Leftie { } }
namespace Right.Impl { public class Rightie { } }
namespace Exact { public class Box { } }
namespace Elsewhere { public class Sib { } }
namespace Shared { public class Everywhere { } public class Commented { } }`,
    'Decoys.cs': `
namespace Right.Impl { public class Leftie { } }
namespace Left.Impl { public class Rightie { } }
namespace Elsewhere { public class Spaced { } public class Box { } public class Everywhere { } public class Commented { } }`,
    'Globals.cs': 'global using All = Shared;\nglobal /* note */ using Noted = Shared;',
    'Use.cs': `
using Choice = Real . Nested;
namespace Left { using T = Left.Impl; public class L { public void Make() { var x = new T.Leftie(); } } }
namespace Right { using T = Right.Impl; public class R { public void Make() { var x = new T.Rightie(); } } }
namespace App {
  using Exact = Elsewhere;
  public class U {
    public void Spaced() { var x = new Choice.Spaced(); }
    public void Absolute() { var x = new global::Exact.Box(); }
    public void FromGlobal() { var x = new All.Everywhere(); }
    public void FromCommentedGlobal() { var x = new Noted.Commented(); }
  }
}`,
  });

  it.each([
    ['L.Make', 'Leftie'],
    ['R.Make', 'Rightie'],
    ['U.Spaced', 'Spaced'],
    ['U.Absolute', 'Box'],
    ['U.FromGlobal', 'Everywhere'],
    ['U.FromCommentedGlobal', 'Commented'],
  ])('links %s to the class %s', (method, type) => {
    const caller = `Method:Use.cs:${method}#0`;
    const target = `Class:Lib.cs:${type}`;
    for (const id of [caller, target, `Class:Decoys.cs:${type}`]) {
      expect(calls.declarations.has(id), `missing persisted declaration ${id}`).toBe(true);
    }
    expect(calls.targetsOf(caller)).toEqual([target]);
    expect(calls.callersOf(target)).toEqual([caller]);
  });
});
