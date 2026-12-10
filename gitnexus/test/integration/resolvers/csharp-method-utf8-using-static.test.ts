import { describe, expect, it } from 'vitest';
import { usePersistedMethodCalls } from '../../helpers/persisted-method-calls.js';

describe('UTF-8 method calls through static imports', () => {
  const calls = usePersistedMethodCalls({
    'Extra.cs': `using static Library;
public static class Library {
    public static string Pick(System.ReadOnlySpan<byte> xs) => "imported byte";
    public static string Pick(string text) => "string";
    public static int Tie(System.ReadOnlySpan<byte> xs, short x, long y) => 1;
    public static int Tie(System.ReadOnlySpan<byte> xs, long x, short y) => 2;
}
public class Instance {
    public string Pick(System.ReadOnlySpan<byte> xs) => "instance byte";
    public string Pick(string xs) => "string";
}
public class Consumer {
    public string Imported() => Pick("s"u8);
    public string Parameter(Instance value) => value.Pick("s"u8);
    public int Ambiguous() => Tie("s"u8, 1, 1);
}`,
    'Local.cs': `using static Library;
public class LocalShadow {
    public string Check() { int Pick = 42; return Pick("x"u8); }
}`,
    'Scoped.cs': `namespace Named {
    public static class Shelf {
        public static string Read(System.ReadOnlySpan<byte> xs) => "scoped byte";
    }
}
namespace Allowed {
    using static Named.Shelf;
    public class Yes { public string Check() => Read("a"u8); }
}
namespace Sibling {
    public class No { public string Check() => Read("a"u8); }
}`,
  });
  it.each([
    [
      'Method:Extra.cs:Consumer.Imported#0',
      'Method:Extra.cs:Library.Pick#1~System.ReadOnlySpan<byte>',
    ],
    [
      'Method:Extra.cs:Consumer.Parameter#1',
      'Method:Extra.cs:Instance.Pick#1~System.ReadOnlySpan<byte>',
    ],
    ['Method:Scoped.cs:Yes.Check#0', 'Method:Scoped.cs:Shelf.Read#1'],
  ])('links %s to the visible byte-span method', (caller, target) => {
    expect(calls.targetsOf(caller)).toEqual([target]);
  });
  it.each([
    ['Method:Extra.cs:Consumer.Ambiguous#0', 'Tie', 'member-lookup-ambiguous'],
    ['Method:Scoped.cs:No.Check#0', 'Read', 'overload-inapplicable'],
  ])('records the compiler refusal for %s', (callerId, name, reason) => {
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({ callerId, name, reason, kind: 'suppressed' }),
    );
  });
  it('refuses the imported method when a local value owns its name', () => {
    const callerId = 'Method:Local.cs:LocalShadow.Check#0';
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({
        kind: 'suppressed',
        callerId,
        name: 'Pick',
        detail: 'callee is a value',
      }),
    );
  });
});
