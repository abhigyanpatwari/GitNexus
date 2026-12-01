import { describe, expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';

/**
 * A qualified constructor names its type in source. With `using TrackerPro;`
 * in scope, `new UnityEngine.Rect()` must not fall back to the imported
 * `TrackerPro.Rect` by simple name, and `using A.B;` must not make the
 * namespace name `B` available outside `A`.
 */
describe('C#: a qualified constructor only binds a type its written path names', () => {
  const run = useFixture('csharp-qualified-constructor-target', {
    'Lib/Types.cs': `
namespace TrackerPro { public class Rect { public Rect(int x) { } } }
namespace Gen { public class Bag<T> { } }
namespace A.B { public class Type { } }
`,
    'App/GlobalAlias.cs': `global using GAlias = TrackerPro;`,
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

  const callersOf = (target: string) =>
    getRelationships(run(), 'CALLS')
      .filter((edge) => edge.target === target)
      .map((edge) => edge.source)
      .sort();

  it('drops the edges whose qualifier cannot name the candidate', () => {
    const callers = getRelationships(run(), 'CALLS');
    for (const caller of ['Unity', 'Other', 'Beta', 'BareGlobal', 'OutsideRelative']) {
      expect(callers.some((edge) => edge.source === caller)).toBe(false);
    }
  });

  it('keeps every path that does name the candidate', () => {
    expect(callersOf('Rect')).toEqual(['Alias', 'Full', 'Global', 'GlobalAlias', 'Plain']);
    expect(callersOf('Bag')).toEqual(['GenericExact', 'NamespaceAlias']);
    expect(callersOf('Type')).toEqual(['NestedRelative', 'Relative']);
  });
});
