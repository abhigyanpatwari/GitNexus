import { describe, expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';

describe('C#: a qualified constructor only binds a type its qualifier names', () => {
  const run = useFixture('csharp-qualified-constructor-target', {
    'Lib/Rect.cs':
      'namespace TrackerPro { public class Rect { public Rect(int x) { } } }\n' +
      'namespace Gen { public class Bag<T> { } }\n',
    'App/Ui.cs':
      'using TrackerPro;\nusing TP = TrackerPro;\nnamespace MyGame {\n  public class Ui {\n' +
      '    public void Unity() { var r = new UnityEngine.Rect(1); }\n' +
      '    public void Other() { var b = new System.Collections.Generic.Bag<int>(); }\n' +
      '    public void Plain() { var r = new Rect(1); }\n' +
      '    public void Alias() { var r = new TP.Rect(1); }\n' +
      '    public void Full() { var r = new TrackerPro.Rect(1); }\n' +
      '    public void Global() { var r = new global::TrackerPro.Rect(1); }\n' +
      '    public void Generic() { var b = new Gen.Bag<int>(); }\n' +
      '  }\n}\n',
  });

  const callers = () =>
    getRelationships(run(), 'CALLS')
      .filter((edge) => edge.target === 'Rect' || edge.target === 'Bag')
      .map((edge) => edge.source)
      .sort();

  it('drops the edge when the qualifier names a namespace outside the repo', () => {
    expect(callers()).not.toContain('Unity');
    expect(callers()).not.toContain('Other');
  });

  it('keeps plain, aliased, fully qualified and generic constructions', () => {
    expect(callers()).toEqual(['Alias', 'Full', 'Generic', 'Global', 'Plain']);
  });
});
