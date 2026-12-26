import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

describe('C# overload resolution at a nested constructor call', () => {
  const calls = usePersistedMethodCalls({
    'Types.cs': `using static Lib.Shelf;
namespace Lib;
public static class Shelf {
    public interface IMark {}
    public class Base {}
    public class Derived : Base, IMark {}
    public record Data(int Value);
    public struct Number {}
    public struct Token { public static implicit operator int(Token t) => 4; }
    public struct Converted { public static implicit operator Converted(int n) => default; }
    public struct Explicit { public static explicit operator int(Explicit t) => 4; }
    public class ConvertArg { public ConvertArg(object x) {} public ConvertArg(int x) {} }
    public class ConvertFormal { public ConvertFormal(Converted x) {} }
    public class Pair { public Pair((int, string) x) {} public Pair(object x) {} }
    public class Any { public Any(object x) {} }
    public class Specific { public Specific(object x) {} public Specific(Base x) {} }
    public class Implements { public Implements(object x) {} public Implements(IMark x) {} }
    public class Values { public Values(byte x) {} public Values(object x) {} }
    public class Signed { public Signed(short x) {} public Signed(ushort x) {} }
    public class Lifted { public Lifted(int? x) {} public Lifted(object x) {} }
    public class Variadic { public Variadic(params int[] xs) {} }
    public class Compete { public Compete(int x) {} public Compete(params int[] xs) {} }
    public class NullParams { public NullParams(object x) {} public NullParams(params string[] xs) {} }
    public class Label { public Label(int @a, string b = "s") {} public Label(string a, int b = 0) {} }
    public class Modes { public Modes(in int x) {} public Modes(int x) {} }
    public class Ties { public Ties(long a, int b = 0) {} public Ties(ulong a) {} }
    public struct DefaultStruct { public DefaultStruct(int i = 1) {} }
}`,
    'Call.cs': `using static Lib.Shelf;
namespace Client;
public class Call {
    public object ClassObject() => new Any(new Derived());
    public object SourceConversion() => new ConvertArg(new Token());
    public object TargetConversion() => new ConvertFormal((byte)1);
    public object ExplicitOnly() => new ConvertArg(new Explicit());
    public object ValueTuple() => new Pair((1, "s"));
    public object StructObject() => new Any(new Number());
    public object RecordObject() => new Any(new Data(1));
    public object BaseOverObject(Derived v) => new Specific(v);
    public object InterfaceOverObject(Derived v) => new Implements(v);
    public object InRange() => new Values(255);
    public object OutOfRange() => new Values(256);
    public object Variable(int n) => new Values(n);
    public object SignedConstant() => new Signed(1);
    public object LiftNull() => new Lifted(null);
    public object LiftInt() => new Lifted(1);
    public object LiftNullable(int? n) => new Lifted(n);
    public object Zero() => new Variadic();
    public object One() => new Variadic(1);
    public object Several() => new Variadic(1,2,3);
    public object Normal(int[] a) => new Variadic(a);
    public object Fixed() => new Compete(1);
    public object NullNormal() => new NullParams(null);
    public object NamedExpanded() => new Variadic(xs: 1);
    public object Reorder() => new Label(b: "x", a: 1);
    public object ByValue(int x) => new Modes(x);
    public object ByIn(int x) => new Modes(in x);
    public object OptionalVsSign(uint x) => new Ties(x);
    public object ImplicitStruct() => new DefaultStruct();
    private int GetValue() => 1;
    public object KnownResult() => new Compete(GetValue());
    public object UnknownResult() => new Compete(System.Math.Abs(-1));
    public object RefToIn(ref int x) => new Modes(ref x);
}`,
    'Bad.cs': `using static Lib.Shelf;
namespace Client;
public class Bad {
    public object WrongElement() => new Variadic("x");
    public object WrongTail() => new Variadic(1, "x");
    public object DuplicateName() => new Label(a: 1, a: 2);
    public object BadPosition() => new Label(b: "x", 1);
    public object BadMode(ref short n) => new Modes(in n);
    public object NamedTail() => new Variadic(xs: 1, 2, 3);
    public object TooMany() => new Any(1,2);
}`,
  });

  it.each([
    ['ClassObject', 0, 'Any.Any#1'],
    ['SourceConversion', 0, 'ConvertArg.ConvertArg#1~int'],
    ['TargetConversion', 0, 'ConvertFormal.ConvertFormal#1'],
    ['ExplicitOnly', 0, 'ConvertArg.ConvertArg#1~object'],
    ['ValueTuple', 0, 'Pair.Pair#1~(int, string)'],
    ['StructObject', 0, 'Any.Any#1'],
    ['RecordObject', 0, 'Any.Any#1'],
    ['BaseOverObject', 1, 'Specific.Specific#1~Base'],
    ['InterfaceOverObject', 1, 'Implements.Implements#1~IMark'],
    ['InRange', 0, 'Values.Values#1~byte'],
    ['OutOfRange', 0, 'Values.Values#1~object'],
    ['Variable', 1, 'Values.Values#1~object'],
    ['SignedConstant', 0, 'Signed.Signed#1~short'],
    ['LiftNull', 0, 'Lifted.Lifted#1~int?'],
    ['LiftInt', 0, 'Lifted.Lifted#1~int?'],
    ['LiftNullable', 1, 'Lifted.Lifted#1~int?'],
    ['Zero', 0, 'Variadic.Variadic'],
    ['One', 0, 'Variadic.Variadic'],
    ['Several', 0, 'Variadic.Variadic'],
    ['Normal', 1, 'Variadic.Variadic'],
    ['Fixed', 0, 'Compete.Compete#1'],
    ['NullNormal', 0, 'NullParams.NullParams'],
    ['NamedExpanded', 0, 'Variadic.Variadic'],
    ['Reorder', 0, 'Label.Label#2~int,string'],
    ['OptionalVsSign', 1, 'Ties.Ties#2'],
    ['KnownResult', 0, 'Compete.Compete#1'],
    // Since C# 12 a ref argument binds this in parameter with warning CS9191. C# 11 reports CS9194.
    ['RefToIn', 1, 'Modes.Modes#1~in int'],
  ] as const)('binds %s to the selected overload', (method, arity, target) => {
    const targets = calls.targetsOf(`Method:Call.cs:Call.${method}#${arity}`);
    const owner = target.split('.')[0];
    expect(targets.filter((id) => id.startsWith(`Constructor:Types.cs:${owner}.`))).toEqual([
      `Constructor:Types.cs:${target}`,
    ]);
  });

  it('uses the implicit parameterless constructor of a struct with an optional constructor', () => {
    expect(calls.targetsOf('Method:Call.cs:Call.ImplicitStruct#0')).toEqual([
      'Struct:Types.cs:DefaultStruct',
    ]);
  });

  it('records an unknown method-result argument', () => {
    const callerId = 'Method:Call.cs:Call.UnknownResult#0';
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({ callerId, detail: 'unknown argument type' }),
    );
  });

  it.each([
    ['WrongElement', 0],
    ['WrongTail', 0],
    ['DuplicateName', 0],
    ['BadPosition', 0],
    ['NamedTail', 0],
    ['BadMode', 1],
    ['TooMany', 0],
  ] as const)('records why %s cannot call any constructor', (method, arity) => {
    const callerId = `Method:Bad.cs:Bad.${method}#${arity}`;
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({ callerId, reason: 'overload-inapplicable' }),
    );
  });
});

describe('C# native integer identity in nested constructor overloads', () => {
  const calls = usePersistedMethodCalls({
    'Native.cs': `using static Numbers.Shelf;
namespace Numbers {
    public struct nint {}
    public struct nuint {}
    public static class Shelf {
        public class Source { public Source(long n) {} public Source(object n) {} }
        public class Target { public Target(nuint n) {} public Target(object n) {} }
    }
    public class Shadow {
        public object FromCustom() => new Source(default(nint));
        public object ToCustom() => new Target(1);
    }
}
namespace Native {
    using static Native.Builtins;
    public static class Builtins {
        public class Unsigned { public Unsigned(nuint n) {} public Unsigned(object n) {} }
    }
    public class Control {
        public object FromNative() => new Source(default(nint));
        public object ToNative() => new Unsigned(1);
    }
}`,
  });

  it.each([
    ['Shadow.FromCustom', 'Source.Source#1~object'],
    ['Shadow.ToCustom', 'Target.Target#1~object'],
    ['Control.FromNative', 'Source.Source#1~long'],
    ['Control.ToNative', 'Unsigned.Unsigned#1~nuint'],
  ])('uses declared type identity for %s', (caller, target) => {
    expect(calls.targetsOf(`Method:Native.cs:${caller}#0`)).toEqual([
      `Constructor:Native.cs:${target}`,
    ]);
  });
});

describe('C# numeric zero and closed generic constructor ties', () => {
  const calls = usePersistedMethodCalls({
    'Specificity.cs': `using static Lib.Shelf;
namespace Lib {
    public static class Shelf {
        public enum E : byte { Zero, Other }
        public class EnumValue {
            public string Tag;
            public EnumValue(E value) { Tag = "enum"; }
            public EnumValue(object value) { Tag = "object"; }
        }
        public class Generic<T> {
            public string Tag;
            public Generic(T x) { Tag = "parameter"; }
            public Generic(int x) { Tag = "int"; }
        }
        public class Multiple<T> {
            public string Tag;
            public Multiple(T[] x) { Tag = "parameters"; }
            public Multiple(int[] x) { Tag = "ints"; }
        }
    }
}
namespace AliasedNumbers {
    using nuint = System.String;
    public class Aliased {
        public string NativeAlias() => new EnumValue(default(nuint)).Tag;
    }
}
namespace Client {
    public struct nint {}
    public class Examples {
        public string ShadowDefault() => new EnumValue(default(nint)).Tag;
        public string ExplicitOne() => new EnumValue((E)1).Tag;
        public string ExplicitLimit() => new EnumValue((E)255).Tag;
        public string ExplicitOverflow() => new EnumValue((E)256).Tag;
        public string ExplicitUnchecked() => new EnumValue(unchecked((E)300)).Tag;
        public string UncheckedBlock() { unchecked { return new EnumValue((E)300).Tag; } }
        public string CheckedInsideUnchecked() { unchecked { return new EnumValue(checked((E)300)).Tag; } }
        public string ExplicitVariable(int x) => new EnumValue((E)x).Tag;
        public string Signed() => new EnumValue(0).Tag;
        public string Unsigned() => new EnumValue(0U).Tag;
        public string Long() => new EnumValue(0L).Tag;
        public string Real() => new EnumValue(0F).Tag;
        public string Decimal() => new EnumValue(0.0M).Tag;
        public string Character() => new EnumValue((char)0).Tag;
        public string Byte() => new EnumValue((byte)0).Tag;
        public string One() => new EnumValue(1U).Tag;
        public string Variable(uint x) => new EnumValue(x).Tag;
        public string GenericClosed() => new Generic<int>(1).Tag;
        public string GenericOpen() => new Generic<long>(1L).Tag;
        public string GenericArray(int[] xs) => new Multiple<int>(xs).Tag;
    }
}`,
  });

  it('boxes default(nuint) when a lexical alias denotes string', () => {
    expect(calls.targetsOf('Method:Specificity.cs:Aliased.NativeAlias#0')).toEqual([
      'Constructor:Specificity.cs:EnumValue.EnumValue#1~object',
    ]);
  });

  it('declines a constant outside the enum underlying range', () => {
    expect(calls.targetsOf('Method:Specificity.cs:Examples.ExplicitOverflow#0')).toEqual([]);
    expect(calls.targetsOf('Method:Specificity.cs:Examples.CheckedInsideUnchecked#0')).toEqual([]);
  });

  it.each([
    ['ExplicitOne', 0, 'EnumValue.EnumValue#1~E'],
    ['ExplicitLimit', 0, 'EnumValue.EnumValue#1~E'],
    ['ExplicitUnchecked', 0, 'EnumValue.EnumValue#1~E'],
    ['UncheckedBlock', 0, 'EnumValue.EnumValue#1~E'],
    ['ExplicitVariable', 1, 'EnumValue.EnumValue#1~E'],
    ['ShadowDefault', 0, 'EnumValue.EnumValue#1~object'],
    ['Signed', 0, 'EnumValue.EnumValue#1~E'],
    ['Unsigned', 0, 'EnumValue.EnumValue#1~E'],
    ['Long', 0, 'EnumValue.EnumValue#1~E'],
    ['Real', 0, 'EnumValue.EnumValue#1~E'],
    ['Decimal', 0, 'EnumValue.EnumValue#1~E'],
    ['Character', 0, 'EnumValue.EnumValue#1~object'],
    ['Byte', 0, 'EnumValue.EnumValue#1~E'],
    ['One', 0, 'EnumValue.EnumValue#1~object'],
    ['Variable', 1, 'EnumValue.EnumValue#1~object'],
    ['GenericClosed', 0, 'Generic.Generic#1~int'],
    ['GenericOpen', 0, 'Generic.Generic#1~T'],
    ['GenericArray', 1, 'Multiple.Multiple#1~int[]'],
  ] as const)('persists the selected overload for %s', (method, arity, target) => {
    expect(calls.targetsOf(`Method:Specificity.cs:Examples.${method}#${arity}`)).toEqual([
      `Constructor:Specificity.cs:${target}`,
    ]);
  });
});

describe('C# lexical type aliases in explicit constructor arguments', () => {
  const calls = usePersistedMethodCalls({
    'InvalidNativeCastAlias.cs': `using static Lib.Types;
namespace Lib { public static class Types {
    public class Pick { public Pick(string text) {} public Pick(int number) {} }
    public class Any { public Any(object value) {} }
} }
namespace Shadow {
    using nuint = System.String;
    public class Call {
        public Pick Invalid() => new Pick((nuint)3);
        public Any InvalidBox() => new Any((nuint)3);
        public Any Control() => new Any((object)"text");
    }
}`,
  });

  it.each(['Invalid', 'InvalidBox'])('refuses the invalid cast in %s', (method) => {
    const callerId = `Method:InvalidNativeCastAlias.cs:Call.${method}#0`;
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({ callerId, detail: 'unknown argument type' }),
    );
  });

  it('retains the valid boxed string in the same scope', () => {
    expect(calls.targetsOf('Method:InvalidNativeCastAlias.cs:Call.Control#0')).toEqual([
      'Constructor:InvalidNativeCastAlias.cs:Any.Any#1',
    ]);
  });
});

describe('C# constructor refusal reasons with inaccessible and variadic candidates', () => {
  const calls = usePersistedMethodCalls({
    'Cases.cs': `using static Lib.Shelf;
namespace Lib;
public static class Shelf {
    public class Tie {
        private Tie(bool value, byte tag = 0) {}
        private Tie(bool value, short tag = 0) {}
    }
    public class Hidden {
        private Hidden(int value) {}
        public Hidden(int a, int b, int c, int d) {}
    }
    public class ArrayArgs { public ArrayArgs(params int[] values) {} }
    public record Arrays(params string[] values) {
        public Arrays(params int[] values) : this(default(string[])) {}
    }
    public record Pos(string value, byte tag = 0) {
        public Pos(string value, short tag = 0) : this(value, (byte)0) {}
    }
}
public class Reject {
    public object NoVisibleCount() => new Tie(true);
    public object HiddenWrongType() => new Hidden("text");
    public object HiddenExact() => new Hidden(1);
    public object ClosedTail() => new ArrayArgs(values: 1, 2, 3);
    public object RecordNull() => new Pos(null);
    public object AmbiguousArrays() => new Arrays(null);
}`,
  });

  it.each([
    ['NoVisibleCount', 'constructor argument count'],
    ['HiddenWrongType', 'constructor argument count'],
    ['HiddenExact', 'inaccessible constructor'],
    ['ClosedTail', 'constructor argument count'],
    ['RecordNull', 'inaccessible constructor'],
    ['AmbiguousArrays', 'ambiguous constructor overload'],
  ])('records the applicable refusal for %s', (method, detail) => {
    const callerId = `Method:Cases.cs:Reject.${method}#0`;
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(expect.objectContaining({ callerId, detail }));
  });
});

describe('C# lexical values that shadow a field or the nameof operator', () => {
  const ordinary = usePersistedMethodCalls({
    'ShadowCases.cs': `using System.Linq;
using static Lib.Types;
using static Lib.Names;
namespace Lib {
    public static class Types {
        public class Pick {
            public string Tag;
            public Pick(int value) { Tag = "int"; }
            public Pick(string text) { Tag = "string"; }
        }
    }
    public static class Names {
        public static int @nameof(string arg) => 0;
    }
}
namespace Unused {
    public static class Operators { public static R Select<R>(this int[] input, System.Func<string,R> f) => f("x"); }
}
namespace Client {
    public class Shadows {
        public string Select(int index) => "ordinary";
        private string field = "s";
        public string Deconstruction() { var (field, other) = (1, 2); return new Pick(field).Tag; }
        public string Query() => (from field in new[] { 1 } select new Pick(field)).Single().Tag;
        public string NameOf() => new Pick(nameof(field)).Tag;
    }
}`,
  });
  const custom = usePersistedMethodCalls({
    'Controls.cs': `using static Lib.Shelf;
using System.Linq;
namespace Lib {
    public static class Shelf {
        public class Pick { public Pick(int x) { System.Console.WriteLine("int"); } public Pick(string x) { System.Console.WriteLine("string"); } }
    }
}
namespace Custom {
    public static class Changing {
        public static R Select<R>(this int[] input, System.Func<string,R> f) => f("x");
    }
    public class CustomQuery {
        public object Query() => from x in new[] { 1 } select new Pick(x);
    }
}
namespace Other {
    public class TupleCalls {
        private string field = "text";
        public object Before() { var (a, b) = (1, "x"); return new Pick(b); }
        public object Constant() { var (a, b) = (1, 2); return new Pick(a); }
    }
}`,
  });
  const invalid = usePersistedMethodCalls({
    'Controls.cs': `using static Lib.Shelf;
namespace Lib {
    public static class Shelf {
        public class Pick { public Pick(int n) {} public Pick(string text) {} }
        public static int @nameof(string arg) => 1;
    }
    public class C {
        private int field = 1;
        public object Name() => new Pick(nameof(field));
        public object MissingSelect() => from x in new[] { 1 } select new Pick(x);
        public object NoTarget() { var (x, y) = (1, null); return new Pick(y); }
    }
}`,
  });

  // Roslyn binds the imported int @nameof(string) here. Without that method, nameof(field) returns a string.
  it.each(['Deconstruction', 'Query', 'NameOf'])(
    'retains the integer constructor in %s',
    (method) => {
      expect(ordinary.targetsOf(`Method:ShadowCases.cs:Shadows.${method}#0`)).toEqual([
        'Constructor:ShadowCases.cs:Pick.Pick#1~int',
      ]);
    },
  );

  it.each([
    ['Before', 'string'],
    ['Constant', 'int'],
  ])('uses the selected tuple element in %s', (method, type) => {
    expect(custom.targetsOf(`Method:Controls.cs:TupleCalls.${method}#0`)).toEqual([
      `Constructor:Controls.cs:Pick.Pick#1~${type}`,
    ]);
  });

  it('refuses to infer the range variable from a custom query operator', () => {
    const callerId = 'Method:Controls.cs:CustomQuery.Query#0';
    expect(custom.targetsOf(callerId)).toEqual([]);
    expect(custom.outcomes).toContainEqual(
      expect.objectContaining({ callerId, detail: 'unknown argument type' }),
    );
  });

  it.each(['Name', 'MissingSelect', 'NoTarget'])('retains a refusal for %s', (method) => {
    const callerId = `Method:Controls.cs:C.${method}#0`;
    expect(invalid.targetsOf(callerId)).toEqual([]);
    expect(invalid.outcomes).toContainEqual(
      expect.objectContaining({ callerId, detail: 'unknown argument type' }),
    );
  });
});
