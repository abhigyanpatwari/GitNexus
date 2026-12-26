import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

const source = `using static Lib.Types;
namespace Lib {
    public class Types {
        public class Mode(int x) {
            public string Tag = x == 0 ? "" : "value";
            public Mode(in int x) : this(x) { Tag = "in"; }
        }
        public class Many {
            public string Tag;
            public Many(params int[] values) { Tag = "ints"; }
            public Many(params string[] values) { Tag = "strings"; }
        }
        public class Variadic {
            public Variadic(ref int n, params int[] xs) {}
            public Variadic(in long n, params string[] xs) {}
            public Variadic(out short n, params double[] xs) { n = 0; }
        }
        public class Both {
            public string Tag;
            static Both() {}
            public Both() { Tag = "instance"; }
        }
        public partial class Split { static Split() {} }
        public partial class Split { public Split() {} }
    }
}
namespace Client {
    public class Calls {
        public Mode Value(int n) => new Mode(n);
        public Mode In(int n) => new Mode(in n);
        public Many Ints() => new Many(1, 2);
        public Many Strings() => new Many("a", "b");
        public Variadic RefValues(int n) => new Variadic(ref n, 1, 2);
        public Variadic InValues(long n) => new Variadic(in n, "a", "b");
        public Variadic OutValues(short n) => new Variadic(out n, 1.0, 2.0);
        public Both Instance() => new Both();
        public Split Partial() => new Split();
    }
}`;

describe('C# overloaded constructor endpoints', () => {
  const calls = usePersistedMethodCalls({ 'Endpoint.cs': source });
  it.each([
    ['Value#1', 'Mode.Mode#1~int'],
    ['In#1', 'Mode.Mode#1~in int'],
    ['Ints#0', 'Many.Many#1~int[]'],
    ['Strings#0', 'Many.Many#1~string[]'],
    ['RefValues#1', 'Variadic.Variadic#2~ref int,int[]'],
    ['InValues#1', 'Variadic.Variadic#2~in long,string[]'],
    ['OutValues#1', 'Variadic.Variadic#2~out short,double[]'],
    ['Instance#0', 'Both.Both#0'],
    ['Partial#0', 'Split.Split#0'],
  ])('links %s to its declared overload', (method, constructor) => {
    expect(calls.targetsOf('Method:Endpoint.cs:Calls.' + method)).toEqual([
      'Constructor:Endpoint.cs:' + constructor,
    ]);
  });
  it('retains the static constructor alongside its instance constructor', () => {
    expect(calls.declarations.has('Constructor:Endpoint.cs:Both.Both#0~static')).toBe(true);
    expect(calls.declarations.has('Constructor:Endpoint.cs:Split.Split#0~static')).toBe(true);
    expect(calls.declarations.has('Constructor:Endpoint.cs:Split.Split#0')).toBe(true);
  });
});

describe('C# record copy constructor targets', () => {
  const calls = usePersistedMethodCalls({
    'Types.cs': `using static Lib.Shelf;
namespace Lib {
    public static class Shelf {
        public record Item(object Value) {
            public static Item Copy(Item value) => new Item(value);
            public static Item Named(Item value) => new Item(original: value);
            public static Item Wrap(object value) => new Item(value);
        }
        public record Custom(object Value) {
            protected Custom(Custom other) { Value = "custom"; }
            public static Custom Copy(Custom value) => new Custom(value);
        }
        public record struct ValueRecord(object Value) {
            public static ValueRecord Wrap(ValueRecord value) => new ValueRecord(value);
        }
        public record Generic<T>(object Value) {
            public static Generic<int> Closed(Generic<int> value) => new Generic<int>(value);
            public static Generic<int> Other(Generic<string> value) => new Generic<int>(value);
        }
        public record Empty {
            public static Empty Copy(Empty value) => new Empty(value);
        }
        public class Outside {
            public static Item Wrap(Item value) => new Item(value);
        }
    }
}`,
    'Reject.cs': `using static Lib.Shelf;
namespace Lib;
public static class Reject {
    public static object Hidden(Empty value) => new Empty(value);
    public static object WrongLabel(Custom value) => new Custom(original: value);
}`,
  });

  it.each([
    ['Item.Copy', 'Record:Types.cs:Item'],
    ['Item.Named', 'Record:Types.cs:Item'],
    ['Item.Wrap', 'Constructor:Types.cs:Item.Item#1'],
    ['Outside.Wrap', 'Constructor:Types.cs:Item.Item#1'],
    ['Custom.Copy', 'Constructor:Types.cs:Custom.Custom#1~Custom'],
    ['ValueRecord.Wrap', 'Constructor:Types.cs:ValueRecord.ValueRecord#1'],
    ['Generic.Closed', 'Record:Types.cs:Generic'],
    ['Generic.Other', 'Constructor:Types.cs:Generic.Generic#1'],
    ['Empty.Copy', 'Record:Types.cs:Empty'],
  ])('binds %s to the compiler-selected source declaration', (method, target) => {
    expect(calls.targetsOf(`Method:Types.cs:${method}#1`)).toEqual([target]);
  });

  it.each([
    ['Hidden', 'inaccessible constructor'],
    ['WrongLabel', 'constructor argument types'],
  ])('retains the refusal for %s', (method, detail) => {
    const callerId = `Method:Reject.cs:Reject.${method}#1`;
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(expect.objectContaining({ callerId, detail }));
  });
});
