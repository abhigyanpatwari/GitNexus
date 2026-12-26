import { describe, expect, it } from '../../../support/fixtures.js';
import { capturedConstructors } from '../../support/captured-constructors.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

const source = `using System;
using static Matrix.Shelf;
namespace Matrix;
public static class Witness { public static string Last; }
public static class Shelf {
    public class Pick {
        public Pick(int x) { Witness.Last = "int"; }
        public Pick(object x) { Witness.Last = "object"; }
    }
    public class Bytes {
        public Bytes(byte x) { Witness.Last = "byte"; }
        public Bytes(object x) { Witness.Last = "object"; }
    }
    public class Pair {
        public Pair((int,string) x) { Witness.Last = "tuple"; }
        public Pair(object x) { Witness.Last = "object"; }
    }
    public class Views {
        public Views(Span<int> x) { Witness.Last = "span"; }
        public Views(ReadOnlySpan<int> x) { Witness.Last = "readonlyspan"; }
        public Views(Span<nint> x) { Witness.Last = "native"; }
        public Views(Span<nuint> x) { Witness.Last = "unsigned"; }
    }
}
public class Expressions {
    public static object CaseDefault() => new Pick(default(int));
    public static object CaseChecked() { int x=5; return new Pick(checked(x)); }
    public static object CaseUnchecked() => new Pick(unchecked(1));
    public static object CaseCheckedNarrow() => new Bytes(checked(12));
    public static object CaseOverflow() => new Pick(checked(2147483647 + 1));
    public static object CaseConditional() { bool b=false; int x=1; int y=2; return new Pick(b ? x : y); }
    public static object CaseConditionalConstant() => new Bytes(true ? 12 : 13);
    public static object CaseConditionalRuntime() { bool b=false; return new Bytes(b ? 12 : 13); }
    public static object CaseConditionalInvalid() => new Pick(2 ? 1 : 2);
    public static object CaseSwitch() { bool b=false; return new Pick(b switch { true => 1, false => 2 }); }
    public static object CaseSwitchWiden() { bool b=false; return new Bytes(b switch { true => 12, false => 13 }); }
    public static object CaseSwitchInvalid() { bool b=false; return new Pick(b switch { _ => 1, true => 2 }); }
    public static object CaseTuple() => new Pair((1,"x"));
    public static object CaseStack() => new Views(stackalloc int[2]);
    public static object CaseNative() => new Views(stackalloc nint[1]);
    public static object CaseUnsigned() => new Views(stackalloc nuint[1]);
    public static object CaseStackNegative() => new Views(stackalloc int[-2]);
    public static object CaseStackManaged() => new Views(stackalloc string[1]);
}`;

describe('C# constructor arguments with a typed expression', () => {
  const calls = usePersistedMethodCalls({
    'Stage.cs': source,
    'Shadow.cs': `using static Matrix.Shelf;
namespace Shadow;
public class @nint {}
public class NegativeStack {
    public static object Managed() => new Views(stackalloc nint[1]);
}`,
    'Opaque.cs': `using System;
using External.NumericTypes;
using static Matrix.Shelf;
namespace Opaque;
public class ExternalStack {
    public static object Unknown() => new Views(stackalloc nuint[1]);
}`,
  });
  const captured = capturedConstructors(source, 'Stage.cs');

  it.each([
    ['CaseConditionalConstant', 'int', { constantValue: '12' }],
    ['CaseConditionalRuntime', 'int', undefined],
    ['CaseSwitchWiden', 'int', { constantBranches: ['12', '13'] }],
    ['CaseStack', 'global::System.Span<int>', { stackAllocated: true }],
    ['CaseNative', 'global::System.Span<nint>', { stackAllocated: true, requiredBuiltin: 'nint' }],
    [
      'CaseUnsigned',
      'global::System.Span<nuint>',
      { stackAllocated: true, requiredBuiltin: 'nuint' },
    ],
    ['CaseStackNegative', '', { invalidReason: 'negative stack allocation size' }],
  ] as const)('captures the conversion evidence for %s', (method, type, detail) => {
    const site = captured(method);
    expect(site.argumentTypes).toEqual([type]);
    expect(site.argumentDetails?.[0]).toEqual(detail);
  });

  it.each([
    ['Default', 'Pick.Pick#1~int'],
    ['Checked', 'Pick.Pick#1~int'],
    ['Unchecked', 'Pick.Pick#1~int'],
    ['CheckedNarrow', 'Bytes.Bytes#1~byte'],
    ['Conditional', 'Pick.Pick#1~int'],
    ['ConditionalConstant', 'Bytes.Bytes#1~byte'],
    ['ConditionalRuntime', 'Bytes.Bytes#1~object'],
    ['Switch', 'Pick.Pick#1~int'],
    ['SwitchWiden', 'Bytes.Bytes#1~byte'],
    ['Tuple', 'Pair.Pair#1~(int,string)'],
    ['Stack', 'Views.Views#1~Span<int>'],
    ['Native', 'Views.Views#1~Span<nint>'],
    ['Unsigned', 'Views.Views#1~Span<nuint>'],
  ])('binds %s to the compiler-selected constructor', (method, target) => {
    expect(calls.targetsOf(`Method:Stage.cs:Expressions.Case${method}#0`)).toEqual([
      `Constructor:Stage.cs:${target}`,
    ]);
  });

  it.each(['Method:Shadow.cs:NegativeStack.Managed#0', 'Method:Opaque.cs:ExternalStack.Unknown#0'])(
    'refuses stack allocation without a known native integer in %s',
    (callerId) => {
      expect(calls.targetsOf(callerId)).toEqual([]);
      expect(calls.outcomes).toContainEqual(
        expect.objectContaining({ callerId, kind: 'suppressed' }),
      );
    },
  );

  it.each(['Overflow', 'ConditionalInvalid', 'SwitchInvalid', 'StackNegative', 'StackManaged'])(
    'records a refusal for %s',
    (method) => {
      const callerId = `Method:Stage.cs:Expressions.Case${method}#0`;
      expect(calls.targetsOf(callerId)).toEqual([]);
      expect(calls.outcomes).toContainEqual(
        expect.objectContaining({ callerId, detail: expect.any(String) }),
      );
    },
  );
});
