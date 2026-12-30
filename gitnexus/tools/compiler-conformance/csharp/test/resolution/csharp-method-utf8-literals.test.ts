import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

const source = `public static class Utf8Calls {
    public static string Pick(string text) => "string";
    public static string Pick(System.ReadOnlySpan<byte> bytes) => "ReadOnlySpan<byte>";
    public static string Pick(System.ReadOnlySpan<char> chars) => "ReadOnlySpan<char>";
    public static string Fixed(System.ReadOnlySpan<byte> xs) => "fixed byte";
    public static string Fixed<T>(T value, string other) => "generic";
    public static string GenericArity() => Fixed(("a"u8));
    public static string Infer<T>(System.ReadOnlySpan<byte> bytes, \\u0054 other) => "generic";
    public static string Infer(System.ReadOnlySpan<byte> bytes, object other) => "object";
    public static string EscapedType() => Infer("x"u8, 1);
    public static string Omit<T>(System.ReadOnlySpan<byte> bytes, T value = default) => "generic";
    public static string Omit(System.ReadOnlySpan<byte> bytes) => "span";
    public static string OmittedType() => Omit("x"u8);
    public static string Skip<T>(System.ReadOnlySpan<byte> bytes, int n = 0, T other = default) => "generic";
    public static string Skip(System.ReadOnlySpan<byte> bytes, int n = 0, object other = null) => "object";
    public static string NamedOmitted() => Skip("x"u8, n: 1);
    public static string NamedSupplied() => Skip("x"u8, other: 1);
    public static string Mixed(System.ReadOnlySpan<byte> xs, int n) => "mixed byte";
    public static string Mixed(string text, int n) => "mixed string";
    public static string Multi() => Mixed("a"u8, 3);
    public static string Option(System.ReadOnlySpan<byte> xs, int n = 0) => "optional byte";
    public static string Option(string text, int n = 0) => "optional string";
    public static string Optional() => Option("a"u8);
    public static string Named() => Mixed(n: 4, xs: "a"u8);
    public static string Plain() => Pick("u8");
    public static string Quoted() => Pick("a"u8);
    public static string Verbatim() => Pick(@"a"U8);
    public static string Raw() => Pick("""a"""u8);
}`;

const rejected = `public static class Rejected {
    public static int Pick(string text) => 1;
    public static int Pick(object value) => 2;
    public static int Bytes() => Pick("a"u8);
}`;

describe('C# UTF-8 string literals in ordinary method calls', () => {
  const calls = usePersistedMethodCalls({ 'Utf8.cs': source, 'Rejected.cs': rejected });

  it('binds a string containing the text u8 to string', () => {
    expect(calls.targetsOf('Method:Utf8.cs:Utf8Calls.Plain#0')).toEqual([
      'Method:Utf8.cs:Utf8Calls.Pick#1~string',
    ]);
  });

  it.each(['Quoted', 'Verbatim', 'Raw'])('binds %s bytes to the byte span overload', (method) => {
    const targets = calls.targetsOf(`Method:Utf8.cs:Utf8Calls.${method}#0`);
    expect(targets).toEqual(['Method:Utf8.cs:Utf8Calls.Pick#1~System.ReadOnlySpan<byte>']);
  });

  it.each([
    ['Multi', 'Mixed#2~System.ReadOnlySpan<byte>,int'],
    ['Optional', 'Option#2~System.ReadOnlySpan<byte>,int'],
    ['Named', 'Mixed#2~System.ReadOnlySpan<byte>,int'],
    ['GenericArity', 'Fixed#1'],
    ['OmittedType', 'Omit#1'],
    ['NamedOmitted', 'Skip#3~System.ReadOnlySpan<byte>,int,object'],
  ])('binds the byte span with other arguments in %s', (method, target) => {
    expect(calls.targetsOf(`Method:Utf8.cs:Utf8Calls.${method}#0`)).toEqual([
      `Method:Utf8.cs:Utf8Calls.${target}`,
    ]);
  });

  it('keeps a generic candidate with an escaped parameter type in contention', () => {
    const callerId = 'Method:Utf8.cs:Utf8Calls.EscapedType#0';
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({ callerId, name: 'Infer', kind: 'suppressed' }),
    );
  });

  it('keeps a generic candidate when the named argument supplies its type', () => {
    const callerId = 'Method:Utf8.cs:Utf8Calls.NamedSupplied#0';
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({ callerId, name: 'Skip', kind: 'suppressed' }),
    );
  });

  it('rejects UTF-8 bytes when both candidates require an unavailable conversion', () => {
    const callerId = 'Method:Rejected.cs:Rejected.Bytes#0';
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({
        callerId,
        name: 'Pick',
        kind: 'suppressed',
        reason: 'overload-inapplicable',
      }),
    );
  });
});

describe('UTF-8 literal type identity in call signatures', () => {
  const calls = usePersistedMethodCalls({
    'Scopes.cs': `using Bytes = System.ReadOnlySpan<byte>;
namespace Imported {
    using System;
    public static class Simple {
        public static string Pick(ReadOnlySpan<byte> xs) => "byte";
        public static string Pick(string x) => "string";
        public static string Local() => Pick("s"u8);
        public static string Member() => Simple.Pick("s"u8);
    }
}
namespace Aliased {
    public static class Names {
        public static string Pick(Bytes xs) => "byte";
        public static string Pick(string x) => "string";
        public static string Call() => Pick("s"u8);
    }
}
namespace Fake { public class ReadOnlySpan<T> {} }
namespace Shadow {
    using System = Fake;
    public static class Checked {
        public static string Pick(System.ReadOnlySpan<byte> xs) => "fake";
        public static string Pick(global::System.ReadOnlySpan<byte> xs) => "real";
        public static string Call() => Pick("s"u8);
    }
}
namespace Construction {
    using System;
    using static Library;
    public static class Library {
        public class Pick {
            public string Value;
            public Pick(ReadOnlySpan<byte> xs) { Value = "byte"; }
            public Pick(string text) { Value = "string"; }
        }
    }
    public static class Calls { public static string Make() => new Pick("s"u8).Value; }
}`,
    'Access.cs': `public static class Hidden {
    private static int Bytes(System.ReadOnlySpan<byte> xs) => 7;
    public static int Allowed() => Bytes("s"u8);
}
public class Outside {
    public static int Private() => Hidden.Bytes("s"u8);
    public static int Missing() => Bytes("s"u8);
    private int Instance(System.ReadOnlySpan<byte> xs) => 8;
    public static int BadReceiver() => Instance("s"u8);
    public int GoodReceiver() => Instance("s"u8);
}`,
    'OnlyString.cs': `public static class OnlyString {
    public static int Pick(string s) => 1;
    public static int Bad() => Pick("s"u8);
}`,
  });
  it.each([
    ['Simple.Local', 'Method:Scopes.cs:Simple.Pick#1~ReadOnlySpan<byte>'],
    ['Simple.Member', 'Method:Scopes.cs:Simple.Pick#1~ReadOnlySpan<byte>'],
    ['Names.Call', 'Method:Scopes.cs:Names.Pick#1~Bytes'],
    ['Checked.Call', 'Method:Scopes.cs:Checked.Pick#1~global::System.ReadOnlySpan<byte>'],
    ['Calls.Make', 'Constructor:Scopes.cs:Pick.Pick#1~ReadOnlySpan<byte>'],
  ])('links the compiler-selected overload in %s', (method, target) => {
    expect(calls.targetsOf(`Method:Scopes.cs:${method}#0`)).toEqual([target]);
  });
  it.each([
    ['Hidden.Allowed', 'Hidden.Bytes'],
    ['Outside.GoodReceiver', 'Outside.Instance'],
  ])('links the accessible method in %s', (caller, target) => {
    expect(calls.targetsOf(`Method:Access.cs:${caller}#0`)).toEqual([
      `Method:Access.cs:${target}#1`,
    ]);
  });
  it.each(['Private', 'Missing', 'BadReceiver'])(
    'refuses the inaccessible or missing receiver in %s',
    (method) => {
      const callerId = `Method:Access.cs:Outside.${method}#0`;
      expect(calls.targetsOf(callerId)).toEqual([]);
      expect(calls.outcomes).toContainEqual(
        expect.objectContaining({ callerId, kind: 'suppressed' }),
      );
    },
  );
  it('refuses a sole string formal for UTF-8 bytes', () => {
    const callerId = 'Method:OnlyString.cs:OnlyString.Bad#0';
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({
        callerId,
        name: 'Pick',
        kind: 'suppressed',
        reason: 'overload-inapplicable',
      }),
    );
  });
});

describe('UTF-8 method calls with explicit receivers', () => {
  const calls = usePersistedMethodCalls({
    'Receiver.cs': `public class Parent {
    public static string Static(System.ReadOnlySpan<byte> x) => "static";
    public string Instance(System.ReadOnlySpan<byte> x) => "instance";
    public string Print(System.ReadOnlySpan<byte> x) => "base span";
}
public class Child : Parent {
public string Print(string x) => "derived string";
public string InheritedBytes() => this.Print("x"u8);
public string ThroughType() => Parent.Instance("x"u8);
public string ThroughInstance() => this.Static("x"u8);
public string InheritedStatic() => Child.Static("x"u8);
public string InheritedInstance() => this.Instance("x"u8);
public string OwnType() => Parent.Static("x"u8);
public string OwnInstance() => new Parent().Instance("x"u8);
}`,
  });
  it.each([
    ['InheritedStatic', 'Static'],
    ['InheritedInstance', 'Instance'],
    ['InheritedBytes', 'Print'],
    ['OwnType', 'Static'],
    ['OwnInstance', 'Instance'],
  ])('links the inherited or declared method in %s', (method, target) => {
    const targets = calls.targetsOf(`Method:Receiver.cs:Child.${method}#0`);
    expect(targets.filter((id) => id.startsWith('Method:'))).toEqual([
      `Method:Receiver.cs:Parent.${target}#1`,
    ]);
  });
  it.each([
    ['ThroughType', 'Instance'],
    ['ThroughInstance', 'Static'],
  ])('records the invalid receiver in %s', (method, name) => {
    const callerId = `Method:Receiver.cs:Child.${method}#0`;
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({
        callerId,
        name,
        kind: 'suppressed',
        reason: 'overload-inapplicable',
      }),
    );
  });
});
