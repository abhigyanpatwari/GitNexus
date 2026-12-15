import {
  describe,
  expect,
  it,
  getNodesByLabel,
  getRelationships,
  useFixture,
} from '../../../support/fixtures.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';

import type { PipelineResult } from '../../../../../dist/types/pipeline.js';

const describeCsharp = describe.skipIf(!isLanguageAvailable(SupportedLanguages.CSharp));

function callTargets(result: PipelineResult, caller: string, method: string): string[] {
  const declarations = getNodesByLabel(result, 'Method');
  expect(declarations).toContain(caller);
  expect(declarations).toContain(method);
  return getRelationships(result, 'CALLS')
    .filter((edge) => edge.source === caller && edge.target === method)
    .map((edge) => edge.rel.targetId);
}

const ranks = `using System;
public class Input {}
public static class Choice {
    public static string Mixed(short value) => "short";
    public static string Mixed(uint value) => "uint";
    public static string Signed(int? value) => "int?";
    public static string Signed(uint value) => "uint";
    public static string Lift(this Input self, int? value) => "int?";
    public static string Lift(this Input self, uint value) => "uint";
    // Pack(1, 2): the expanded form of Pack(params long[]) is applicable and int to long
    // is better than int to object, so Roslyn runs it, not the object pair.
    public static string Pack(params long[] xs) => "params-long";
    public static string Pack(object x, object y) => "object-pair";
    public static string Tied(int x, int y) => "fixed";
    public static string Tied(params int[] xs) => "expanded-int";
    public static string Number(byte x) => "byte";
    public static string Number(long x) => "long";
}
public class Program {
    public static string MixedCall(byte x) => Choice.Mixed(x);
    public static string SignedCall() => Choice.Signed(1);
    public static string LiftCall(Input x) => x.Lift(1);
    public static string Expanded() => Choice.Pack(1, 2);
    public static string Normal(long[] values) => Choice.Pack(values);
    public static string FixedForm() => Choice.Tied(1, 2);
    public static string TypedNumber(int n) => Choice.Number(n);
    public static string LiteralNumber() => Choice.Number(1);
    public static void Main() => Console.WriteLine($"mixed={MixedCall(1)} signed={SignedCall()} extension={LiftCall(new Input())} expanded={Expanded()} normal={Normal(new long[]{1})} tie={FixedForm()} typed={TypedNumber(1)} literal={LiteralNumber()}");
}
`;
describeCsharp('ordinary and extension conversion targets', () => {
  const result = useFixture('csharp-call-conversions', { 'Ranks.cs': ranks });
  it.each([
    ['MixedCall', 'Mixed', 'Choice.Mixed#1~short'],
    ['SignedCall', 'Signed', 'Choice.Signed#1~int?'],
    ['LiftCall', 'Lift', 'Choice.Lift#2~Input,int?'],
    ['Expanded', 'Pack', 'Choice.Pack'],
    ['Normal', 'Pack', 'Choice.Pack'],
    ['FixedForm', 'Tied', 'Choice.Tied#2'],
    ['TypedNumber', 'Number', 'Choice.Number#1~long'],
    ['LiteralNumber', 'Number', 'Choice.Number#1~byte'],
  ])('%s reaches the compiler target', (caller, method, expected) => {
    expect(callTargets(result(), caller, method)).toEqual(['Method:Ranks.cs:' + expected]);
  });
});

// Many(1, 2) runs the expanded params overload: int converts to long better than to
// object, and the normal-form preference only breaks ties between equal parameter types.
const instanceMethods = `public class InstanceMethods {
    private string Many(params long[] xs) => "expanded";
    private string Many(object x, object y) => "boxed";
    public string Bare() => Many(1, 2);
    public string Self() => this.Many(1, 2);
}
`;

describeCsharp('expanded arguments on the containing instance', () => {
  const valid = useFixture('csharp-instance-params', { 'Ordinary.cs': instanceMethods });
  const invalid = useFixture('csharp-static-instance-params', {
    'Ordinary.cs': instanceMethods.replace(
      'public string Bare()',
      'public static string StaticBad()',
    ),
  });
  it.each(['Bare', 'Self'])('%s selects the expanded array overload', (caller) => {
    expect(callTargets(valid(), caller, 'Many')).toEqual([
      'Method:Ordinary.cs:InstanceMethods.Many',
    ]);
  });
  it('requires an instance for a bare instance method in a static context', () => {
    expect(callTargets(invalid(), 'StaticBad', 'Many')).toEqual([]);
  });
});

const rejected = {
  'Rejected.cs': `class Numeric {
    static void Only(ulong x) {}
    static void Only(string x) {}
    static void Sole(ulong x) {}
    static void BadSingle(int x) => Sole(x);
    static void Bad(int x) => Only(x);
    static void BadLong(long x) => Only(x);
}
`,
  'Access.cs': `interface HiddenReader {
    private string Secret() => "secret";
}
class Access {
    static void Choose(string s) {}
    static void Choose(object x) {}
    static void NoAccess(HiddenReader r) => Choose(r.Secret());
}
`,
};
describeCsharp('compiler-rejected calls', () => {
  const result = useFixture('csharp-rejected-conversions', rejected);
  it.each([
    ['Bad', 'Only'],
    ['BadLong', 'Only'],
    ['BadSingle', 'Sole'],
    ['NoAccess', 'Choose'],
  ])('%s has no edge to %s', (caller, method) => {
    expect(callTargets(result(), caller, method)).toEqual([]);
  });
});

// #4465: an out-of-range int literal must not keep an instance Foo(byte) /
// Foo(sbyte) applicable when an extension Foo(int) is the only runtime target.
// Positive out-of-range already worked; unary minus must capture the value too.
const instanceVsExtension = `public class Order {
    public string Foo(byte b) => "instance Foo(byte)";
    public string Bar(sbyte b) => "instance Bar(sbyte)";
    public string Q(short s) => "instance Q(short)";
}
public static class Ext {
    public static string Foo(this Order o, int i) => "extension Foo(int)";
    public static string Bar(this Order o, int i) => "extension Bar(int)";
    public static string Q(this Order o, int i) => "extension Q(int)";
}
public class Calls {
    public static string OutOfRange() => new Order().Foo(1000);
    public static string InRange() => new Order().Foo(5);
    public static string PlusInRange() => new Order().Foo(+5);
    public static string NegOutOfRange() => new Order().Bar(-200);
    public static string ParenNegOutOfRange() => new Order().Bar((-200));
    public static string MinusParenOutOfRange() => new Order().Bar(-(200));
    public static string HexNegOutOfRange() => new Order().Bar(-0xC8);
    public static string NegInRange() => new Order().Bar(-1);
    public static string NegByte() => new Order().Foo(-1);
    public static string ShortOutOfRange() => new Order().Q(40000);
}
`;
describeCsharp('instance vs extension with integer-literal range (#4465)', () => {
  const result = useFixture('csharp-instance-extension-literal-range', {
    'Case.cs': instanceVsExtension,
  });
  it.each([
    ['OutOfRange', 'Foo', 'Method:Case.cs:Ext.Foo#2'],
    ['InRange', 'Foo', 'Method:Case.cs:Order.Foo#1'],
    ['PlusInRange', 'Foo', 'Method:Case.cs:Order.Foo#1'],
    ['NegOutOfRange', 'Bar', 'Method:Case.cs:Ext.Bar#2'],
    ['ParenNegOutOfRange', 'Bar', 'Method:Case.cs:Ext.Bar#2'],
    ['MinusParenOutOfRange', 'Bar', 'Method:Case.cs:Ext.Bar#2'],
    ['HexNegOutOfRange', 'Bar', 'Method:Case.cs:Ext.Bar#2'],
    ['NegInRange', 'Bar', 'Method:Case.cs:Order.Bar#1'],
    ['NegByte', 'Foo', 'Method:Case.cs:Ext.Foo#2'],
    ['ShortOutOfRange', 'Q', 'Method:Case.cs:Ext.Q#2'],
  ])('%s links to %s', (caller, method, expected) => {
    expect(callTargets(result(), caller, method)).toEqual([expected]);
  });
});

const lookalike = `namespace Custom;
public class A {}
public class B {}
public class List<T> {
    public static implicit operator List<B>(List<T> value) => new List<B>();
}
public class CustomCalls {
    public static string Pick(List<B> target) => "converted";
    public static string Pick(object target) => "object";
    public static string UserConversion() => Pick(new List<A>());
    static void Main() => System.Console.WriteLine(UserConversion());
}
`;
describeCsharp('user-defined conversion on a class named List', () => {
  const result = useFixture('csharp-user-list', { 'Lookalike.cs': lookalike });
  it('keeps the possible conversion to the other constructed type', () => {
    expect(callTargets(result(), 'UserConversion', 'Pick')).not.toContain(
      'Method:Lookalike.cs:CustomCalls.Pick#1~object',
    );
  });
});

const project = (output: string, references = '') =>
  `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework><OutputType>${output}</OutputType></PropertyGroup>${references}</Project>`;
const reference = '<ItemGroup><ProjectReference Include="../Models/Models.csproj"/></ItemGroup>';
const projects = {
  'Models/Models.csproj': project('Library'),
  'App/App.csproj': project('Exe', reference),
  'Other/Other.csproj': project('Library', reference),
  'App/Imports.cs': `global using Enabled;
global using static StaticOnly.Ext;
`,
  'App/Program.cs': `using Model;
namespace App;
public class Program {
    public static string GlobalCall(S s) => s.Reach();
    public static string GlobalStatic(S s) => s.Ping();
    public static string OrdinaryGlobal() => Utility();
    public static void Main() => System.Console.WriteLine(GlobalCall(new S()) + " " + GlobalStatic(new S()));
}
`,
  'Models/Types.cs': `namespace Model { public class S { } }
namespace Enabled { public static class Ext { public static string Reach(this Model.S s) => "global"; } }
namespace StaticOnly { public static class Ext {
    public static string Ping(this Model.S s) => "static";
    public static string Utility() => "imported";
} }
namespace Separate { public static class OtherExt { public static string Utility() => "unimported"; } }
`,
  'Other/Isolated.cs': `using Model;
namespace Other;
public class Isolated {
    public static string Leaked(S s) => s.Reach();
    public static string LeakedStatic(S s) => s.Ping();
    public static string WithoutGlobal() => Utility();
}
`,
};

describeCsharp('implicit struct construction alongside declared constructors', () => {
  const result = useFixture('csharp-implicit-struct-construction', {
    'Values.cs': `public struct Value { public Value(int number) {} }
public struct Explicit { public Explicit() {} public Explicit(int value) {} }
public class Caller {
  public Value Empty() => new Value();
  public Value WithValue() => new Value(1);
  public Explicit ExplicitEmpty() => new Explicit();
}`,
  });
  it.each([
    ['Empty', 'Struct:Values.cs:Value'],
    ['WithValue', 'Constructor:Values.cs:Value.Value#1'],
    ['ExplicitEmpty', 'Constructor:Values.cs:Explicit.Explicit#0'],
  ])('%s reaches the selected construction target', (caller, expected) => {
    const targets = getRelationships(result(), 'CALLS').filter((edge) => edge.source === caller);
    expect(targets.map((edge) => edge.rel.targetId)).toEqual([expected]);
  });
});

describeCsharp('global extension imports in one compilation', () => {
  const result = useFixture('csharp-global-extension-imports', projects);
  it.each([
    ['GlobalCall', 'Reach', 'Enabled.Ext.Reach#1'],
    ['GlobalStatic', 'Ping', 'StaticOnly.Ext.Ping#1'],
    ['OrdinaryGlobal', 'Utility', 'StaticOnly.Ext.Utility#0'],
    ['WithoutGlobal', 'Utility', undefined],
    ['Leaked', 'Reach', undefined],
    ['LeakedStatic', 'Ping', undefined],
  ] as const)('%s follows its project imports', (caller, method, expected) => {
    expect(callTargets(result(), caller, method)).toEqual(
      expected ? ['Method:Models/Types.cs:' + expected] : [],
    );
  });
});
