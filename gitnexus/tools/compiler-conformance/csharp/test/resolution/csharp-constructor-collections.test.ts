import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

describe('C# constructor conversions for arrays and framework collections', () => {
  const calls = usePersistedMethodCalls({
    'Types.cs': `using System;
using System.Collections;
using System.Collections.Generic;
using G = System.Collections.Generic;
namespace Shadow { public interface IEnumerable<T> {} }
namespace Matrix {
  public static class Witness { public static string Last; }
  public class Animal {}
  public class Kitten : Animal {}
  public class OpaqueSequence : System.Collections.ObjectModel.Collection<string> {}
  public static class Shelf {
    public class Seq {
      public Seq(IEnumerable<object> x) { Witness.Last = "seq"; }
      public Seq(object x) { Witness.Last = "object"; }
    }
    public class Plain {
      public Plain(ICollection x) { Witness.Last = "collection"; }
      public Plain(object x) { Witness.Last = "object"; }
    }
    public class Enumerable {
      public Enumerable(IEnumerable x) { Witness.Last = "enumerable"; }
      public Enumerable(object x) { Witness.Last = "object"; }
    }
    public class Root {
      public Root(System.Array x) { Witness.Last = "array"; }
      public Root(object x) { Witness.Last = "object"; }
    }
    public class Mutable {
      public Mutable(IList<string> x) { Witness.Last = "list"; }
      public Mutable(object x) { Witness.Last = "object"; }
    }
    public class ObjectList {
      public ObjectList(IList<object> x) { Witness.Last = "list"; }
      public ObjectList(object x) { Witness.Last = "object"; }
    }
    public class Read {
      public Read(IReadOnlyList<object> x) { Witness.Last = "read"; }
      public Read(object x) { Witness.Last = "object"; }
    }
    public class IntSeq {
      public IntSeq(IEnumerable<int> x) { Witness.Last = "seq"; }
      public IntSeq(object x) { Witness.Last = "object"; }
    }
    public class LongSeq {
      public LongSeq(IEnumerable<long> x) { Witness.Last = "seq"; }
      public LongSeq(object x) { Witness.Last = "object"; }
    }
    public class Box {
      public Box(object x) { Witness.Last = "object"; }
    }
    public class SpanChoice {
      public SpanChoice(Span<int> x) { Witness.Last = "span"; }
      public SpanChoice(object x) { Witness.Last = "object"; }
    }
    public class Chars {
      public Chars(IEnumerable<char> x) { Witness.Last = "chars"; }
      public Chars(object x) { Witness.Last = "object"; }
    }
    public class SeqOnly {
      public SeqOnly(IEnumerable<object> x) { Witness.Last = "seq"; }
    }
    public class Hierarchy {
      public Hierarchy(IList<string> x) { Witness.Last = "list"; }
      public Hierarchy(IEnumerable<object> x) { Witness.Last = "seq"; }
    }
    public class ArrayOrEnumerable {
      public ArrayOrEnumerable(Array x) { Witness.Last = "array"; }
      public ArrayOrEnumerable(IEnumerable x) { Witness.Last = "enumerable"; }
    }
    public class Ambiguous {
      public Ambiguous(IList<string> x) { Witness.Last = "list"; }
      public Ambiguous(IReadOnlyList<string> x) { Witness.Last = "read"; }
    }
    public class Fake {
      public Fake(Shadow.IEnumerable<object> x) { Witness.Last = "fake"; }
      public Fake(object x) { Witness.Last = "object"; }
    }
    public class Qualified {
      public Qualified(global::System.Collections.Generic.IEnumerable<object> x) { Witness.Last = "seq"; }
      public Qualified(object x) { Witness.Last = "object"; }
    }
    public class AnimalSeq {
      public AnimalSeq(IEnumerable<Animal> x) { Witness.Last = "seq"; }
      public AnimalSeq(object x) { Witness.Last = "object"; }
    }
    public class Aliased {
      public Aliased(G.IEnumerable<object> x) { Witness.Last = "seq"; }
      public Aliased(object x) { Witness.Last = "object"; }
    }
    public class SpanSequence {
      public SpanSequence(Span<int> x) { Witness.Last = "span"; }
      public SpanSequence(IEnumerable<int> x) { Witness.Last = "seq"; }
    }
    public class SpanOrRead {
      public SpanOrRead(Span<int> x) { Witness.Last = "span"; }
      public SpanOrRead(ReadOnlySpan<int> x) { Witness.Last = "read"; }
    }
    public class ReadSpanObject {
      public ReadSpanObject(ReadOnlySpan<object> x) { Witness.Last = "read"; }
      public ReadSpanObject(object x) { Witness.Last = "object"; }
    }
    public class ReadSpanChar {
      public ReadSpanChar(ReadOnlySpan<char> x) { Witness.Last = "read"; }
      public ReadSpanChar(object x) { Witness.Last = "object"; }
    }
    public class MixedSpan {
      public MixedSpan(Span<string> x) { Witness.Last = "span"; }
      public MixedSpan(ReadOnlySpan<object> x) { Witness.Last = "read"; }
    }
    public class OneSpan {
      public OneSpan(Span<int> x) { Witness.Last = "span"; }
      public OneSpan(int x) { Witness.Last = "int"; }
    }
    public class MutableSpan {
      public MutableSpan(Span<object> x) { Witness.Last = "span"; }
      public MutableSpan(object x) { Witness.Last = "object"; }
    }
  }
}`,
    'Calls.cs': `using System;
using System.Collections;
using System.Collections.Generic;
using static Matrix.Shelf;
namespace Matrix {
  public class Calls {
    public static object CaseStrings() { string[] x = default; return new Seq(x); }
    public static object CaseIntegers() { int[] x = default; return new Seq(x); }
    public static object CaseRankTwo() { string[,] x = default; return new Seq(x); }
    public static object CaseRankTwoCollection() { string[,] x = default; return new Plain(x); }
    public static object CaseRankTwoEnumerable() { int[,] x = default; return new Enumerable(x); }
    public static object CaseArrayBase() { string[,] x = default; return new Root(x); }
    public static object CaseExactList() { string[] x = default; return new Mutable(x); }
    public static object CaseArrayCovariantList() { string[] x = default; return new ObjectList(x); }
    public static object CaseArrayCovariantRead() { string[] x = default; return new Read(x); }
    public static object CaseValueElements() { int[] x = default; return new IntSeq(x); }
    public static object CaseNumericElement() { int[] x = default; return new LongSeq(x); }
    public static object CaseConcreteList() { List<string> x = default; return new Seq(x); }
    public static object CaseInvariantList() { List<string> x = default; return new ObjectList(x); }
    public static object CaseCovariantReadList() { List<string> x = default; return new Read(x); }
    public static object CaseTuple() { (int, int) x = default; return new Seq(x); }
    public static object CaseSpanValue() { Span<int> x = default; return new Box(x); }
    public static object CaseSpanArray() { int[] x = default; return new SpanChoice(x); }
    public static object CaseStringsAsChars() { string x = default; return new Chars(x); }
    public static object CaseSimpleUnknown() { OpaqueSequence x = default; return new Seq(x); }
    public static object CaseNoConversion() { int[] x = default; return new SeqOnly(x); }
    public static object CaseHierarchy() { string[] x = default; return new Hierarchy(x); }
    public static object CaseArrayOverEnumerable() { int[,] x = default; return new ArrayOrEnumerable(x); }
    public static object CaseAmbiguous() { string[] x = default; return new Ambiguous(x); }
    public static object CaseShadowed() { string[] x = default; return new Fake(x); }
    public static object CaseNotAnArray() { object x = default; return new Root(x); }
    public static object CaseRooted() { string[] x = default; return new Qualified(x); }
    public static object CaseUserElements() { Kitten[] x = default; return new AnimalSeq(x); }
    public static object CaseNullInterface() { return new Seq(null); }
    public static object CaseNullInvariant() { return new ObjectList(null); }
    public static object CaseExactInterface() { IEnumerable<string> x = default; return new Seq(x); }
    public static object CaseAliasInterface() { string[] x = default; return new Aliased(x); }
    public static object CaseSpanSequence() { int[] x = default; return new SpanSequence(x); }
    public static object CaseSpanOrRead() { int[] x = default; return new SpanOrRead(x); }
    public static object CaseSpanReadCovariance() { string[] x = default; return new ReadSpanObject(x); }
    public static object CaseStringAsSpan() { string x = default; return new ReadSpanChar(x); }
    public static object CaseNullSpanAmbiguous() { return new SpanChoice(null); }
    public static object CaseNullReadAmbiguous() { return new ReadSpanObject(null); }
    public static object CaseNullSpanSequence() { return new SpanSequence(null); }
    public static object CaseMixedSpan() { string[] x = default; return new MixedSpan(x); }
    public static object CaseLiteralSpan() { return new OneSpan(null); }
    public static object CaseLiteralRead() { return new SpanOrRead(null); }
    public static object CaseDefaultRead() { return new SpanOrRead(default); }
    public static object CaseMutableCovariance() { string[] x = default; return new MutableSpan(x); }
    public static object CaseReadVariance() { ReadOnlySpan<string> x = default; return new ReadSpanObject(x); }
  }
}`,
  });

  it.each([
    ['Strings', 'Seq.Seq#1~IEnumerable<object>'],
    ['Integers', 'Seq.Seq#1~object'],
    ['RankTwo', 'Seq.Seq#1~object'],
    ['RankTwoCollection', 'Plain.Plain#1~ICollection'],
    ['RankTwoEnumerable', 'Enumerable.Enumerable#1~IEnumerable'],
    ['ArrayBase', 'Root.Root#1~System.Array'],
    ['ExactList', 'Mutable.Mutable#1~IList<string>'],
    ['ArrayCovariantList', 'ObjectList.ObjectList#1~IList<object>'],
    ['ArrayCovariantRead', 'Read.Read#1~IReadOnlyList<object>'],
    ['ValueElements', 'IntSeq.IntSeq#1~IEnumerable<int>'],
    ['NumericElement', 'LongSeq.LongSeq#1~object'],
    ['ConcreteList', 'Seq.Seq#1~IEnumerable<object>'],
    ['InvariantList', 'ObjectList.ObjectList#1~object'],
    ['CovariantReadList', 'Read.Read#1~IReadOnlyList<object>'],
    ['Tuple', 'Seq.Seq#1~object'],
    ['SpanArray', 'SpanChoice.SpanChoice#1~Span<int>'],
    ['StringsAsChars', 'Chars.Chars#1~IEnumerable<char>'],
    ['Hierarchy', 'Hierarchy.Hierarchy#1~IList<string>'],
    ['ArrayOverEnumerable', 'ArrayOrEnumerable.ArrayOrEnumerable#1~Array'],
    ['Shadowed', 'Fake.Fake#1~object'],
    ['NotAnArray', 'Root.Root#1~object'],
    ['Rooted', 'Qualified.Qualified#1~global::System.Collections.Generic.IEnumerable<object>'],
    ['UserElements', 'AnimalSeq.AnimalSeq#1~IEnumerable<Animal>'],
    ['NullInterface', 'Seq.Seq#1~IEnumerable<object>'],
    ['NullInvariant', 'ObjectList.ObjectList#1~IList<object>'],
    ['ExactInterface', 'Seq.Seq#1~IEnumerable<object>'],
    ['AliasInterface', 'Aliased.Aliased#1~G.IEnumerable<object>'],
    ['SpanSequence', 'SpanSequence.SpanSequence#1~Span<int>'],
    ['SpanOrRead', 'SpanOrRead.SpanOrRead#1~ReadOnlySpan<int>'],
    ['SpanReadCovariance', 'ReadSpanObject.ReadSpanObject#1~ReadOnlySpan<object>'],
    ['StringAsSpan', 'ReadSpanChar.ReadSpanChar#1~ReadOnlySpan<char>'],
    ['LiteralSpan', 'OneSpan.OneSpan#1~Span<int>'],
    ['LiteralRead', 'SpanOrRead.SpanOrRead#1~ReadOnlySpan<int>'],
    ['DefaultRead', 'SpanOrRead.SpanOrRead#1~ReadOnlySpan<int>'],
    ['MutableCovariance', 'MutableSpan.MutableSpan#1~object'],
    ['ReadVariance', 'ReadSpanObject.ReadSpanObject#1~ReadOnlySpan<object>'],
  ])('persists Roslyn’s selected constructor for %s', (method, target) => {
    expect(calls.targetsOf(`Method:Calls.cs:Calls.Case${method}#0`)).toEqual([
      `Constructor:Types.cs:${target}`,
    ]);
  });

  it.each([
    ['SpanValue', 'constructor argument types'],
    ['NoConversion', 'constructor argument types'],
    ['Ambiguous', 'ambiguous constructor overload'],
    ['NullSpanAmbiguous', 'ambiguous constructor overload'],
    ['NullReadAmbiguous', 'ambiguous constructor overload'],
    ['NullSpanSequence', 'ambiguous constructor overload'],
    ['MixedSpan', 'ambiguous constructor overload'],
    ['SimpleUnknown', 'constructor conversion is not proven'],
  ])('records a refusal for %s', (method, detail) => {
    const callerId = `Method:Calls.cs:Calls.Case${method}#0`;
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(expect.objectContaining({ callerId, detail }));
  });
});
