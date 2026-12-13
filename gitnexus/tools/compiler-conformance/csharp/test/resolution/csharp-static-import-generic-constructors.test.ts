import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

describe('C# constructed generic owners and nested types under using static', () => {
  const calls = usePersistedMethodCalls({
    'Types.cs': `namespace Lib {
  public partial class Outer<T> {
    public class Leaf {}
    public partial class Nested<U> {
      public readonly string Selected;
      public Nested() { Selected = "empty"; }
      public Nested(T first, U second) { Selected = "typed"; }
      public Nested(object first, object second) { Selected = "objects"; }
    }
  }
  public class Open<T> {
    public class Stamp {}
    public class Page<U> where U : struct { public class Tab {} }
  }
  public class ValueOnly<V> where V : struct {}
  public static class Anchor {}
}`,
    'Parts.cs': `namespace Lib {
  public partial class Outer<T> where T : class {
    public partial class Nested<U> where U : struct {}
  }
}`,
    'Positive.cs': `using static Lib.Outer<string>;
using Closed = Lib.Outer<string>;
namespace Client {
  public class Positive {
    public object Qualified() => new Lib.Outer<string>.Nested<int>();
    public object Imported() => new Nested<int>();
    public object Alias() => new Closed.Nested<int>();
    public object TypedOwnerAndMember() => new Lib.Outer<string>.Nested<int>("a", 1);
    public object TypedImport() => new Nested<int>("a", 1);
    public object OtherOverload() => new Closed.Nested<int>(1, "a");
    public object NestedArgument() => new Lib.Outer<Lib.ValueOnly<int>>.Nested<long>();
    public object MiddleArgument() => new Lib.Open<string>.Page<int>.Tab();
  }
}`,
    'Invalid.cs': `using static Lib.Anchor;
namespace Client {
  public class Invalid {
    public object BadOwner() => new Lib.Outer<int>.Nested<int>();
    public object BadMember() => new Lib.Open<int>.Page<string>();
    public object BadMiddle() => new Lib.Open<int>.Page<string>.Tab();
    public object BadArgument() => new Lib.Open<Lib.ValueOnly<string>>.Stamp();
    public object MissingArgument() => new Lib.Open<Lib.ValueOnly<Absent>>.Stamp();
    public object HiddenArgument() => new Lib.Open<Secrets.Hidden>.Stamp();
  }
  public class Secrets { private class Hidden {} }
}`,
    'InvalidImport.cs': `using static Lib.Outer<int>;
public class InvalidImport {
  public object FromInvalidImport() => new Leaf();
}`,
    'Conflicting.cs': `using static Lib.Open<int>;
using static Lib.Open<string>;
public class Conflicting {
  public object CompetingImports() => new Stamp();
}`,
    'Lexical.cs': `using static Lib.Outer<Lexical.Container.Secret>;
namespace Lexical {
  public class Container {
    private class Secret {}
    public object DirectiveScope() => new Leaf();
  }
}
namespace Bounds {
  using static Lib.Anchor;
  public class T {}
  public class Factory<T> where T : new() { public class Job {} }
  public class InvalidTypeArguments {
    public object Shadowed<T>() => new Lib.Outer<T>.Leaf();
    public object OtherConstraint() => new Factory<string>.Job();
    public object StaticArgument() => new Lib.Open<Lib.Anchor>.Stamp();
  }
}`,
    'PositiveExtras.cs': `namespace Same {
  using static Lib.Open<Lib.ValueOnly<int>>;
  using static Lib.Open<global::Lib.ValueOnly<int>>;
  public class Duplicates {
    public object SameConstruction() => new Stamp();
  }
}
namespace Multiple {
  using static Lib.Anchor;
  public class Pair<A, B> where A : class where B : struct {
    public class Cell<C, D> where C : struct where D : class {}
  }
  public class Pairs {
    public object TwoArgumentsEach() => new Pair<string, int>.Cell<long, string>();
  }
}`,
    'OwnCases.cs': `using static Declared.Shelf;
namespace Declared {
  public class BaseArgument {}
  public partial class Shelf {
    public class OwnBox {
      public readonly string Selected;
      internal OwnBox(BaseArgument value) { Selected = "base"; }
      internal OwnBox(object value) { Selected = "object"; }
      public static object Inside() => new OwnBox(true);
    }
  }
}`,
    'OwnInvalid.cs': `using static Declared.Shelf;
namespace Declared {
  public partial class Shelf {
    public class OwnInvalid {
      protected OwnInvalid(int? value) {}
      public static object InsideInvalid() => new OwnInvalid(true);
    }
  }
}`,
    'Custom.cs': `namespace Domain { public class Key {} }
namespace Signatures {
  using static Lib.Outer<Domain.Key>;
  using Alias = Domain.Key;
  public class CustomArgument {
    public object Choose(Alias key) => new Nested<int>(key, 1);
  }
}`,
    'Tuples.cs': `using static TupleSource.Shelf;
namespace TupleSource {
  public static class Shelf {
    public class Payload<U> where U : struct {
      public readonly string Selected;
      public Payload(U actual) { Selected = "tuple"; }
      public Payload(object other) { Selected = "object"; }
    }
  }
  public class TupleCalls {
    public object Choose() => new Payload<(int, string)>((1, "x"));
    public object Named() => new Payload<(int id, string name)>((1, "x"));
  }
}`,
    'Aliased.cs': `using Whole = int;
using static Lib.Anchor;
public class @int {}
public class PrimitiveAlias {
  public object SatisfiesValue() => new Lib.Outer<Lib.ValueOnly<Whole>>.Nested<long>();
}`,
    'InvalidAlias.cs': `using Whole = int;
using static Lib.Anchor;
public class InvalidAlias {
  public object FailsReference() => new Lib.Outer<Whole>.Leaf();
}`,
    'ClosedTypes.cs': `namespace ClosedDomain {
  public interface ITag {}
  public class Token<V> : ITag where V : struct {}
  public class Envelope<V> {}
}
namespace ClosedTargets {
  using ClosedDomain;
  using LongToken = ClosedDomain.Token<long>;
  public static class Shelf {
    public class Choose {
      public readonly string Selected;
      public Choose(Token<int> x) { Selected = "int"; }
      public Choose(LongToken x) { Selected = "long"; }
      public Choose(object x) { Selected = "object"; }
    }
    public class Only { public Only(Token<int> x) {} }
    public class Tagged {
      public readonly string Selected;
      public Tagged(ITag x) { Selected = "tag"; }
      public Tagged(object x) { Selected = "object"; }
    }
  }
  public class Special<T> {
    public class Complex {
      public readonly string Selected;
      public Complex(Envelope<T> x) { Selected = "formal"; }
      public Complex(object x) { Selected = "object"; }
    }
  }
}`,
    'ClosedCalls.cs': `using IntToken = ClosedDomain.Token<int>;
using static ClosedTargets.Shelf;
using static Lib.Outer<ClosedDomain.Token<int>>;
public class ClosedCalls {
  public object ExactAlias(IntToken x) => new Choose(x);
  public object OtherClosed(ClosedDomain.Token<long> x) => new Choose(x);
  public object ClosedInterface(IntToken x) => new Tagged(x);
  public object SubstitutedWhole(IntToken x) => new Nested<int>(x, 1);
  public object SubstitutedOperand(ClosedDomain.Envelope<int> x) => new ClosedTargets.Special<int>.Complex(x);
  public object DifferentOperand(ClosedDomain.Envelope<long> x) => new ClosedTargets.Special<int>.Complex(x);
}`,
    'InvalidClosed.cs': `using static ClosedTargets.Shelf;
public class InvalidClosed {
  public object Wrong(ClosedDomain.Token<long> x) => new Only(x);
  public object BadConstraint() => new Only(default(ClosedDomain.Token<string>));
}`,
    'Native.cs': `namespace Native {
  public static class Shelf {
    public class Number<T> where T : struct {
      public readonly string Selected;
      public Number(T x) { Selected = "native"; }
      public Number(object x) { Selected = "object"; }
    }
  }
}
namespace Calls {
  using static Native.Shelf;
  public class NativeCalls {
    public object Signed(nint x) => new Number<nint>(x);
    public object Unsigned(nuint x) => new Number<nuint>(x);
  }
}`,
    'InvalidNative.cs': `namespace ShadowNative {
  using static Native.Shelf;
  public class @nint {}
  public class InvalidNative {
    public object Source() => new Number<nint>(1);
    public object Escaped() => new Number<@nuint>(1);
  }
}
namespace AliasNative {
  using static Native.Shelf;
  using nuint = System.String;
  public class AliasedNative { public object Alias() => new Number<nuint>(1); }
}
namespace AliasValue {
  using static Native.Shelf;
  using nuint = global::System.Int32;
  public class AliasedValue { public object Valid(int n) => new Number<nuint>(n); }
}`,
  });

  const empty = 'Constructor:Types.cs:Nested.Nested#0';
  const typed = 'Constructor:Types.cs:Nested.Nested#2~T,U';
  const objects = 'Constructor:Types.cs:Nested.Nested#2~object,object';
  it.each([
    ['Qualified', empty],
    ['Imported', empty],
    ['Alias', empty],
    ['TypedOwnerAndMember', typed],
    ['TypedImport', typed],
    ['OtherOverload', objects],
    ['NestedArgument', empty],
    ['MiddleArgument', 'Class:Types.cs:Tab'],
  ])('binds %s to the constructed declaration', (method, target) => {
    expect(calls.declarations.has(target)).toBe(true);
    expect(calls.targetsOf(`Method:Positive.cs:Positive.${method}#0`)).toEqual([target]);
  });

  it.each([
    ['Duplicates.SameConstruction', 'Class:Types.cs:Stamp'],
    ['Pairs.TwoArgumentsEach', 'Class:PositiveExtras.cs:Cell'],
  ])('binds %s', (method, target) => {
    expect(calls.targetsOf(`Method:PositiveExtras.cs:${method}#0`)).toEqual([target]);
  });

  it('keeps an alias to int distinct from a source class named @int', () => {
    expect(calls.targetsOf('Method:Aliased.cs:PrimitiveAlias.SatisfiesValue#0')).toEqual([empty]);
  });

  it.each(['Choose', 'Named'])('substitutes the tuple type in %s', (method) => {
    expect(calls.targetsOf(`Method:Tuples.cs:TupleCalls.${method}#0`)).toEqual([
      'Constructor:Tuples.cs:Payload.Payload#1~U',
    ]);
  });

  it('substitutes a source type supplied by a static directive', () => {
    expect(calls.targetsOf('Method:Custom.cs:CustomArgument.Choose#1')).toEqual([typed]);
  });

  it('selects the accessible overload inside the nested type itself', () => {
    expect(calls.targetsOf('Method:OwnCases.cs:OwnBox.Inside#0')).toEqual([
      'Constructor:OwnCases.cs:OwnBox.OwnBox#1~object',
    ]);
  });

  it('refuses the invalid conversion inside the nested type itself', () => {
    const caller = 'Method:OwnInvalid.cs:OwnInvalid.InsideInvalid#0';
    expect(calls.targetsOf(caller)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({ callerId: caller, kind: 'suppressed' }),
    );
  });

  describe('closed source types used as constructor operands', () => {
    it.each([
      ['ExactAlias', 'Constructor:ClosedTypes.cs:Choose.Choose#1~Token<int>'],
      ['OtherClosed', 'Constructor:ClosedTypes.cs:Choose.Choose#1~LongToken'],
      ['ClosedInterface', 'Constructor:ClosedTypes.cs:Tagged.Tagged#1~ITag'],
      ['SubstitutedWhole', typed],
      ['SubstitutedOperand', 'Constructor:ClosedTypes.cs:Complex.Complex#1~Envelope<T>'],
      ['DifferentOperand', 'Constructor:ClosedTypes.cs:Complex.Complex#1~object'],
    ])('selects the compiler overload for %s', (method, target) => {
      expect(calls.declarations.has(target)).toBe(true);
      expect(calls.targetsOf(`Method:ClosedCalls.cs:ClosedCalls.${method}#1`)).toEqual([target]);
    });

    it.each([
      ['Wrong', 1],
      ['BadConstraint', 0],
    ])('rejects %s', (method, arity) => {
      const caller = `Method:InvalidClosed.cs:InvalidClosed.${method}#${arity}`;
      expect(calls.targetsOf(caller)).toEqual([]);
      expect(calls.outcomes).toContainEqual(
        expect.objectContaining({ callerId: caller, kind: 'suppressed' }),
      );
    });
  });

  it.each(['Signed', 'Unsigned'])('binds an unshadowed native integer in %s', (method) => {
    expect(calls.targetsOf(`Method:Native.cs:NativeCalls.${method}#1`)).toEqual([
      'Constructor:Native.cs:Number.Number#1~T',
    ]);
  });

  it('checks the aliased framework type when applying the struct constraint', () => {
    expect(calls.targetsOf('Method:InvalidNative.cs:AliasedValue.Valid#1')).toEqual([
      'Constructor:Native.cs:Number.Number#1~T',
    ]);
  });

  it.each([
    ['InvalidNative.cs:InvalidNative.Source', 'type argument violates its constraint'],
    ['InvalidNative.cs:InvalidNative.Escaped', 'type argument is unresolved'],
    ['InvalidNative.cs:AliasedNative.Alias', 'type argument violates its constraint'],
    ['InvalidAlias.cs:InvalidAlias.FailsReference', 'type argument violates its constraint'],
    ['Invalid.cs:Invalid.BadOwner', 'type argument violates its constraint'],
    ['Invalid.cs:Invalid.BadMember', 'type argument violates its constraint'],
    ['Invalid.cs:Invalid.BadMiddle', 'type argument violates its constraint'],
    ['Invalid.cs:Invalid.BadArgument', 'type argument violates its constraint'],
    ['Invalid.cs:Invalid.MissingArgument', 'type argument is unresolved'],
    ['Invalid.cs:Invalid.HiddenArgument', 'type argument is unresolved'],
    ['InvalidImport.cs:InvalidImport.FromInvalidImport', 'type argument violates its constraint'],
    ['Conflicting.cs:Conflicting.CompetingImports', 'ambiguous imported type'],
    ['Lexical.cs:Container.DirectiveScope', 'type argument is unresolved'],
    ['Lexical.cs:InvalidTypeArguments.Shadowed', 'type argument is unresolved'],
    ['Lexical.cs:InvalidTypeArguments.OtherConstraint', 'generic constraints are unverified'],
    ['Lexical.cs:InvalidTypeArguments.StaticArgument', 'type argument is unresolved'],
  ])('refuses %s', (method, detail) => {
    const caller = `Method:${method}#0`;
    expect(calls.targetsOf(caller)).toEqual([]);
    expect(calls.outcomes).toContainEqual(expect.objectContaining({ callerId: caller, detail }));
  });
});

describe('C# interface constraints on outer and nested constructor owners', () => {
  const calls = usePersistedMethodCalls({
    'Types.cs': `#nullable enable
using static Lib.Shelf;
namespace Lib {
    public interface IMark {}
    public class Yes : IMark {}
    public class No {}
    public static class Shelf {
        public class Pair<T, @U> where T : U { public Pair() {} }
        public class Outer<T> where T : IMark {
            public class Annotated<U> where U : Lib.IMark? {
                public Annotated(int x) {}
                public Annotated(string x) {}
            }
            public class Inner<U> where U : IMark {
                public Inner(int x) { System.Console.WriteLine("inner(int)"); }
                public Inner(string x) { System.Console.WriteLine("inner(string)"); }
            }
        }
    }
}`,
    'Valid.cs': `using static Lib.Shelf;
public class Valid {
    public static object Both() => new Outer<Lib.Yes>.Inner<Lib.Yes>(42);
    public static object WithAnnotation() => new Outer<Lib.Yes>.Annotated<Lib.Yes>(42);
    public static void Main() => _ = Both();
}`,
    'Invalid.cs': `using static Lib.Shelf;
public class Reject {
    public object Outer() => new Lib.Shelf.Outer<Lib.No>.Inner<Lib.Yes>(42);
    public object Inner() => new Lib.Shelf.Outer<Lib.Yes>.Inner<Lib.No>(42);
    public object WithAnnotation() => new Lib.Shelf.Outer<Lib.Yes>.Annotated<Lib.No>(42);
    public object Dependent() => new Pair<Lib.No, Lib.IMark>();
    public object DifferentScalars() => new Pair<int, long>();
}`,
  });

  it('retains the selected constructor when each type argument implements the named constraint', () => {
    expect(calls.targetsOf('Method:Valid.cs:Valid.Both#0')).toEqual([
      'Constructor:Types.cs:Inner.Inner#1~int',
    ]);
  });

  it('keeps the interface bound through a nullable reference annotation', () => {
    expect(calls.targetsOf('Method:Valid.cs:Valid.WithAnnotation#0')).toEqual([
      'Constructor:Types.cs:Annotated.Annotated#1~int',
    ]);
  });

  it.each(['Outer', 'Inner', 'WithAnnotation', 'Dependent', 'DifferentScalars'])(
    'records the constraint failure on %s',
    (method) => {
      const callerId = `Method:Invalid.cs:Reject.${method}#0`;
      expect(calls.targetsOf(callerId)).toEqual([]);
      expect(calls.outcomes).toContainEqual(
        expect.objectContaining({ callerId, detail: 'type argument violates its constraint' }),
      );
    },
  );
});

describe('C# public parameterless constructor constraints', () => {
  const calls = usePersistedMethodCalls({
    'Cases.cs': `using static Lib.Shelf;
namespace Lib;
public static class Shelf {
    public class Constraint<T> where T : new() { public class Nested {} }
    public class Choose { public Choose(Constraint<Implicit> x) {} public Choose(object x) {} }
}
public class Implicit {}
public class Defined { public Defined() {} }
public class Closed { private Closed() {} }
public class Optional { public Optional(int x = 1) {} }
public abstract class Abstract {}
public class Required { public required string Name { get; set; } }
public class Calls {
    public object Known(Constraint<Implicit> value) => new Choose(value);
    public object DefinedBound() => new Constraint<Defined>.Nested();
    public object PrivateBound() => new Constraint<Closed>.Nested();
    public object OptionalBound() => new Constraint<Optional>.Nested();
    public object AbstractBound() => new Constraint<Abstract>.Nested();
    public object RequiredBound() => new Constraint<Required>.Nested();
}`,
  });

  it.each([
    ['Known#1', 'Constructor:Cases.cs:Choose.Choose#1~Constraint<Implicit>'],
    ['DefinedBound#0', 'Class:Cases.cs:Nested'],
  ])('retains the constrained constructor in %s', (method, target) => {
    expect(calls.targetsOf(`Method:Cases.cs:Calls.${method}`)).toEqual([target]);
  });

  it.each([
    ['PrivateBound', 'type argument violates its constraint'],
    ['OptionalBound', 'type argument violates its constraint'],
    ['AbstractBound', 'type argument violates its constraint'],
    ['RequiredBound', 'generic constraints are unverified'],
  ])('records why the constraint cannot bind in %s', (method, detail) => {
    const callerId = `Method:Cases.cs:Calls.${method}#0`;
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(expect.objectContaining({ callerId, detail }));
  });
});
