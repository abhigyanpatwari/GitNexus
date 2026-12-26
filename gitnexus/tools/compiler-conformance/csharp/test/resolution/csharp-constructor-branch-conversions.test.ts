import { describe, expect, it } from '../../../support/fixtures.js';
import { capturedConstructors } from '../../support/captured-constructors.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

const source = `using System;
using static Matrix.ExtraShelf;
namespace Matrix;
public static class Witness { public static string Last; }
public static class ExtraShelf {
    public class Bytes {
        public Bytes(byte value) { Witness.Last = "byte"; }
        public Bytes(object value) { Witness.Last = "object"; }
    }
    public class Vec {
        public Vec(Span<int> value) { Witness.Last = "span"; }
        public Vec(ReadOnlySpan<int> value) { Witness.Last = "read"; }
    }
    public class Ref {
        public Ref(ref int value) { Witness.Last = "ref"; }
    }
    public ref struct Result {
        private Span<int> buffer;
        public Result(Span<int> value) { buffer = value; Witness.Last = "result"; }
    }
    public class Signed {
        public Signed(int value) { Witness.Last = "int"; }
        public Signed(long value) { Witness.Last = "long"; }
    }
}
public class ExtraCases {
    public static object CaseNonconstantArm() { int x = 13; return new Bytes(true ? 12 : x); }
    public static object CaseConstantBoolean() { const bool b = true; return new Bytes(b ? 12 : 13); }
    public static object CaseMixedSwitch() { bool b = true; return new Bytes(b switch { true => 12, false => 300 }); }
    public static object CaseReversedSwitch() { bool b = false; return new Bytes(b switch { true => 300, false => 12 }); }
    public static object CaseDiscardLast() { bool b = true; return new Bytes(b switch { false => 12, _ => 13 }); }
    public static object CaseUnknownConditional() => new Bytes(true ? 12 : Missing);
    public static object CaseInvalidGuard() { bool b = true; return new Bytes(b switch { true when 1 => 12, _ => 13 }); }
    public static object CaseBadLength() => new Vec(stackalloc int[2] { 1 });
    public static Result CaseEscape() => new Result(stackalloc int[2]);
    public static object CaseRefChecked() { int x = 1; return new Ref(ref checked(x)); }
    public static object CaseCheckedNarrowCast() => new Signed(checked((int)1L));
    public static object CaseUncheckedCast() => new Bytes(unchecked((byte)300));
    public static object CaseUncheckedBlock() { unchecked { return new Bytes((byte)257); } }
    public static object CaseUncheckedParens() => new Bytes(unchecked(((byte)256)));
    public static object CaseCheckedInside() { unchecked { return new Bytes(checked((byte)256)); } }
    public static object CaseOverflow() => new Bytes((byte)256);
}`;

describe('C# branch expression conversions and stack lifetimes', () => {
  const calls = usePersistedMethodCalls({ 'Branches.cs': source });
  const captured = capturedConstructors(source, 'Branches.cs');

  it.each([
    ['CaseMixedSwitch', { constantBranches: ['12', '300'] }],
    ['CaseReversedSwitch', { constantBranches: ['300', '12'] }],
    ['CaseRefChecked', { mode: 'ref' }],
    ['CaseUncheckedCast', { constantValue: '44' }],
    ['CaseUncheckedBlock', { constantValue: '1' }],
    ['CaseUncheckedParens', { constantValue: '0' }],
  ] as const)(
    'keeps the operand evidence needed to select the overload in %s',
    (method, detail) => {
      expect(captured(method).argumentDetails?.[0]).toEqual(detail);
    },
  );

  it.each([
    ['NonconstantArm', 'Bytes.Bytes#1~object'],
    ['ConstantBoolean', 'Bytes.Bytes#1~byte'],
    ['MixedSwitch', 'Bytes.Bytes#1~object'],
    ['ReversedSwitch', 'Bytes.Bytes#1~object'],
    ['DiscardLast', 'Bytes.Bytes#1~byte'],
    ['RefChecked', 'Ref.Ref#1'],
    ['CheckedNarrowCast', 'Signed.Signed#1~int'],
    ['UncheckedCast', 'Bytes.Bytes#1~byte'],
    ['UncheckedBlock', 'Bytes.Bytes#1~byte'],
    ['UncheckedParens', 'Bytes.Bytes#1~byte'],
  ])('binds %s to its selected overload', (method, target) => {
    expect(calls.targetsOf(`Method:Branches.cs:ExtraCases.Case${method}#0`)).toEqual([
      `Constructor:Branches.cs:${target}`,
    ]);
  });

  it.each([
    'UnknownConditional',
    'InvalidGuard',
    'BadLength',
    'Escape',
    'CheckedInside',
    'Overflow',
  ])('refuses a constructor with an invalid argument in %s', (method) => {
    const callerId = `Method:Branches.cs:ExtraCases.Case${method}#0`;
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({ callerId, detail: expect.any(String) }),
    );
  });
});

const overloads = `using static Matrix.Shelf;
namespace Matrix;
public static class Witness { public static string Last; }
public static class Shelf {
    public class Single { public Single(byte value) { Witness.Last = "byte"; } }
    public class Better { public Better(byte value) { Witness.Last = "byte"; } public Better(long value) { Witness.Last = "long"; } }
}
public class Controls {
    public static object CaseOnly() { bool b=false; return new Single(b ? 12 : 13); }
    public static object CaseDirectConditional() { bool b=false; return new Better(b ? 12 : 13); }
    public static object CaseDirectSwitch() { bool b=false; return new Better(b switch { true => 12, false => 13 }); }
    public static object CaseBadOnly() { bool b=false; return new Single(b ? 12 : 300); }
}`;

describe('C# conversions of int-valued conditional and switch expressions', () => {
  const calls = usePersistedMethodCalls({ 'Only.cs': overloads });

  it.each([
    ['DirectConditional', 'long'],
    ['DirectSwitch', 'byte'],
  ])('binds %s to the better conversion', (method, param) => {
    expect(calls.targetsOf(`Method:Only.cs:Controls.Case${method}#0`)).toEqual([
      `Constructor:Only.cs:Better.Better#1~${param}`,
    ]);
  });

  it.each(['Only', 'BadOnly'])('refuses the int-valued conditional in %s', (method) => {
    const callerId = `Method:Only.cs:Controls.Case${method}#0`;
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({ callerId, reason: 'overload-inapplicable' }),
    );
  });
});
