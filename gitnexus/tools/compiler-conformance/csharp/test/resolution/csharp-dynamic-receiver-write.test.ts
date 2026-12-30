import {
  describe,
  expect,
  getRelationships,
  it,
  suppressionReasonsAt,
  useFixture,
} from '../../../support/fixtures.js';

const SOURCE = `#nullable enable
public class A { public string Touch() { return "A.Touch"; } }
public class B : A { public new string Touch() { return "B.Touch"; } }
namespace Unrelated { public class dynamic { public string Touch() => "wrong"; } }
public class Other { public static dynamic slot = null!; }
public class Cases {
  private dynamic Custom { get { return new A(); } set {} }
  protected virtual dynamic Open { get; set; } = null!;
  private static string Prefix(string s) { return s; }
  private static void Reset() { slot = new A(); }
  private static dynamic slot = null!;
  private dynamic Slot { get; set; } = null!;
  public string DynamicField() { slot = new B(); return slot.Touch(); }
  public string DynamicProperty() { Slot = new B(); return Slot.Touch(); }
  public string DynamicConditional(bool flag) { if (flag) slot = new B(); return slot.Touch(); }
  public string DynamicTwoWrites(bool flag) { Slot = new A(); if (flag) Slot = new B(); return Slot.Touch(); }
  public string Harmless() { slot = new B(); int i = 4; var text = slot.Touch(); return text + i; }
  public string NestedRead() { Slot = new B(); return Prefix(Slot.Touch()); }
  public string? ConditionalAccess() { slot = new B(); return slot?.Touch(); }
  public string Qualified() { this.Slot = new B(); return this.Slot.Touch(); }
  public string CustomGetter() { Custom = new B(); return Custom.Touch(); }
  public string OpenGetter() { Open = new B(); return Open.Touch(); }
  public string Changed() { slot = new B(); Reset(); return slot.Touch(); }
  public string Foreign() { Other.slot = new B(); return slot.Touch(); }
  public string StaticParameter(A slot) { slot = new B(); return slot.Touch(); }
}`;

describe('C# dynamic field and property writes', () => {
  const result = useFixture('cs-dynamic-write', { 'App.cs': SOURCE }, { skipGraphPhases: true });

  const methodTargets = (caller: string) => {
    const source = 'Method:App.cs:Cases.' + caller;
    expect(result().graph.getNode(source)).toBeDefined();
    return getRelationships(result(), 'CALLS')
      .filter(({ rel }) => rel.sourceId === source && rel.targetId.endsWith('.Touch#0'))
      .map(({ rel }) => rel.targetId);
  };

  it.each([
    ['DynamicField#0', 'B'],
    ['DynamicProperty#0', 'B'],
    ['StaticParameter#1', 'A'],
    ['Harmless#0', 'B'],
    ['NestedRead#0', 'B'],
    ['Qualified#0', 'B'],
    ['ConditionalAccess#0', 'B'],
  ])('%s binds to %s', (caller, owner) => {
    expect(methodTargets(caller)).toEqual([`Method:App.cs:${owner}.Touch#0`]);
  });

  it.each([
    ['CustomGetter#0', 'Custom'],
    ['OpenGetter#0', 'Open'],
    ['Changed#0', 'slot'],
    ['Foreign#0', 'slot'],
    ['DynamicConditional#1', 'slot'],
    ['DynamicTwoWrites#1', 'Slot'],
  ])('%s records its runtime receiver as unresolved', (caller, receiver) => {
    expect(methodTargets(caller)).toEqual([]);
    const lines = SOURCE.split('\n');
    const line = lines.findIndex((text) =>
      text.includes('public string ' + caller.split('#')[0] + '('),
    );
    const col = lines[line]?.indexOf(receiver + '.Touch()') ?? -1;
    expect(col).toBeGreaterThanOrEqual(0);
    expect(suppressionReasonsAt(result(), ['App.cs', line + 1, col, 'Touch', 'call'])).toContain(
      'receiver-unresolved',
    );
  });
});
