import { describe, expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';
import type { PipelineResult } from './helpers.js';

const callersOf = (result: PipelineResult, target: string) =>
  getRelationships(result, 'CALLS')
    .filter((edge) => edge.target === target)
    .map((edge) => edge.source)
    .sort();

describe('C#: a qualified constructor only binds a type its qualifier names', () => {
  const run = useFixture('csharp-qualified-constructor-target', {
    'Lib/Rect.cs':
      'namespace TrackerPro { public class Rect { public Rect(int x) { } } }\n' +
      'namespace Gen { public class Bag<T> { } }\n',
    'App/Ui.cs':
      'using TrackerPro;\nusing TP = TrackerPro;\nnamespace MyGame {\n  public class Ui {\n' +
      '    public void Unity() { var r = new UnityEngine.Rect(1); }\n' +
      '    public void Other() { var b = new System.Collections.Generic.Bag<int>(); }\n' +
      '    public void GlobalBare() { var r = new global::Rect(1); }\n' +
      '    public void Plain() { var r = new Rect(1); }\n' +
      '    public void Alias() { var r = new TP.Rect(1); }\n' +
      '    public void Full() { var r = new TrackerPro.Rect(1); }\n' +
      '    public void Global() { var r = new global::TrackerPro.Rect(1); }\n' +
      '    public void Generic() { var b = new Gen.Bag<int>(); }\n' +
      '  }\n}\n',
  });

  it('drops the edge when the qualifier cannot name the type', () => {
    expect(callersOf(run(), 'Rect')).toEqual(['Alias', 'Full', 'Global', 'Plain']);
    expect(callersOf(run(), 'Bag')).toEqual(['Generic']);
  });
});

describe('C#: importing a namespace does not import its parent', () => {
  const run = useFixture('csharp-qualified-constructor-parent', {
    'Lib.cs': 'namespace A.B { public class Type { } }\n',
    'Use.cs':
      'using A.B;\nnamespace Outside { public class C { public void Make() { var t = new B.Type(); } } }\n' +
      'namespace A { public class D { public void Make() { var t = new B.Type(); } } }\n',
  });

  it('links `new B.Type()` only from inside namespace A', () => {
    const sources = getRelationships(run(), 'CALLS')
      .filter((edge) => edge.target === 'Type')
      .map((edge) => edge.rel.sourceId);
    expect(sources).toEqual(['Method:Use.cs:D.Make#0']);
  });
});

describe('C#: aliases are read where they are declared', () => {
  const run = useFixture('csharp-qualified-constructor-aliases', {
    'Lib.cs':
      'namespace Real.Nested { public class Spaced { } }\n' +
      'namespace Left.Impl { public class Leftie { } }\n' +
      'namespace Right.Impl { public class Rightie { } }\n' +
      'namespace Exact { public class Box { } }\n' +
      'namespace Elsewhere { public class Sib { } }\n' +
      'namespace Shared { public class Everywhere { } public class Commented { } }\n',
    'Globals.cs': 'global using All = Shared;\nglobal /* note */ using Noted = Shared;\n',
    'Use.cs':
      'using Choice = Real . Nested;\n' +
      'namespace Left { using T = Left.Impl; public class L { public void Make() { var x = new T.Leftie(); } } }\n' +
      'namespace Right { using T = Right.Impl; public class R { public void Make() { var x = new T.Rightie(); } } }\n' +
      'namespace App {\n  using Exact = Elsewhere;\n  public class U {\n' +
      '    public void Spaced() { var x = new Choice.Spaced(); }\n' +
      '    public void Absolute() { var x = new global::Exact.Box(); }\n' +
      '    public void FromGlobal() { var x = new All.Everywhere(); }\n' +
      '    public void FromCommentedGlobal() { var x = new Noted.Commented(); }\n' +
      '  }\n}\n',
  });

  it('keeps an alias confined to its own namespace', () => {
    expect(callersOf(run(), 'Leftie')).toEqual(['Make']);
    expect(callersOf(run(), 'Rightie')).toEqual(['Make']);
  });

  it('normalises whitespace in an alias target', () => {
    expect(callersOf(run(), 'Spaced')).toEqual(['Spaced']);
  });

  it('reads global usings from another file, comments included', () => {
    expect(callersOf(run(), 'Everywhere')).toEqual(['FromGlobal']);
    expect(callersOf(run(), 'Commented')).toEqual(['FromCommentedGlobal']);
  });

  it('does not expand a local alias under global::', () => {
    expect(callersOf(run(), 'Box')).toEqual(['Absolute']);
  });
});
