import {
  describe,
  expect,
  it,
  getRelationships,
  getResolutionOutcomes,
  useFixture,
} from '../../../support/fixtures.js';
import { compareCodeUnits } from '../../../../../dist/lib/utils.js';

function linkedIndexRows(result: Parameters<typeof getRelationships>[0]): string[] {
  return [...getRelationships(result, 'CALLS'), ...getRelationships(result, 'ACCESSES')]
    .filter(
      ({ source, target }) =>
        source.startsWith('Row') && (target === 'Save' || target === 'Marker'),
    )
    .map(({ source }) => source)
    .sort(compareCodeUnits);
}

const program = `class User { public string Marker = "User.Marker"; public string Save() => "User.Save"; }
class Other { public string Marker = "Other.Marker"; public string Save() => "Other.Save"; }
interface IRepo { User this[int k] { get; } }
class Repo : IRepo { public User this[int k] => new User(); }
struct ValueRepo : IRepo { public User this[int k] => new User(); }
class Base<T> where T : new() { public virtual T this[bool k] => new T(); }
class Derived<T> : Base<T> where T : new() { public User this[int k] => new User(); }
class Middle<T> : Base<T> where T : new() {}
class Leaf : Middle<Other> { public User this[int k] => new User(); }
class Distinct : Base<Other> { public User this[int k] => new User(); }
class Override : Base<User> { public override User this[bool k] => new User(); }
class Hidden : Base<Other> { public new User this[bool k] => new User(); }
record RootRecord { public Other this[bool k] => new Other(); }
record ChildRecord : RootRecord { public User this[int k] => new User(); }
class Cases {
  public static string Own(Repo v) => v[0].Save();
  public static string StructOwn(ValueRepo v) => v[0].Save();
  public static string DerivedOwn(Derived<User> v) => v[0].Save();
  public static string Inherited(Derived<User> v) => v[true].Save();
  public static string TwoLevels(Leaf v) => v[true].Save();
  public static string Substituted(Distinct v) => v[true].Save();
  public static string Direct(Distinct v) => v[0].Save();
  public static string Overridden(Override v) => v[true].Save();
  public static string Hides(Hidden v) => v[true].Save();
  public static string RecordOwn(ChildRecord v) => v[0].Save();
  public static string RecordBase(ChildRecord v) => v[true].Save();
  public static string BaseRead(Distinct v) => v[true].Marker;
  public static string OwnRead(Distinct v) => v[0].Marker;
  public static string Refused(Derived<User> v) => v["bad"].Save();
  public static string RefusedRead(Derived<User> v) => v["bad"].Marker;
}`;

const interfaces = useFixture('csharp-inherited-interface-indexers', {
  'Base.cs': `interface IBase<T> { T this[bool k] { get; } }
interface IDerived<T> : IBase<T> {}
interface ILeaf : IDerived<Item> {}
interface IAlt { Other this[bool k] { get; } }
interface IAmbiguous : IAlt, ILeaf {}
class Item { public int Save() => 1; public int Id => 1; }
class Other { public int Save() => 2; public int Id => 2; }
class Lookup {
    int Inherited(IDerived<Item> a) => a[true].Save();
    int Read(ILeaf a) => a[false].Id;
    int WrongKey(IDerived<Item> a) => a[1].Save();
    int Conflicting(IAmbiguous a) => a[true].Save();
}`,
});

it('substitutes inherited interface indexers and declines competing base interfaces', () => {
  const graph = interfaces();
  expect(
    getRelationships(graph, 'CALLS')
      .filter((e) => e.target === 'Save')
      .map((e) => [e.source, e.rel.targetId]),
  ).toEqual([['Inherited', 'Method:Base.cs:Item.Save#0']]);
  expect(
    getRelationships(graph, 'ACCESSES')
      .filter((e) => e.target === 'Id')
      .map((e) => [e.source, e.rel.targetId]),
  ).toEqual([['Read', 'Property:Base.cs:Item.Id']]);
});

describe('C# indexer member lookup', () => {
  const result = useFixture('csharp-indexer-inheritance', { 'Cases.cs': program });
  it('uses the first applicable class indexer and its substituted result type', () => {
    const targets = getRelationships(result(), 'CALLS')
      .filter(({ target }) => target === 'Save')
      .map(({ source, rel }) => [source, rel.targetId])
      .sort(([a], [b]) => compareCodeUnits(a, b));
    const user = 'Method:Cases.cs:User.Save#0';
    const other = 'Method:Cases.cs:Other.Save#0';
    expect(targets).toEqual([
      ['DerivedOwn', user],
      ['Direct', user],
      ['Hides', user],
      ['Inherited', user],
      ['Overridden', user],
      ['Own', user],
      ['RecordBase', other],
      ['RecordOwn', user],
      ['StructOwn', user],
      ['Substituted', other],
      ['TwoLevels', other],
    ]);
    const reads = getRelationships(result(), 'ACCESSES')
      .filter(({ target }) => target === 'Marker')
      .map(({ source, rel }) => [source, rel.targetId])
      .sort(([a], [b]) => compareCodeUnits(a, b));
    expect(reads).toEqual([
      ['BaseRead', 'Property:Cases.cs:Other.Marker'],
      ['OwnRead', 'Property:Cases.cs:User.Marker'],
    ]);
  });

  it('records a refusal when every indexer rejects the operand', () => {
    const rejected = new Set(
      program.split('\n').flatMap((line, i) => (line.includes('string Refused') ? [i + 1] : [])),
    );
    expect(
      getResolutionOutcomes(result())
        .filter(
          (outcome) =>
            outcome.kind === 'suppressed' &&
            outcome.reason === 'receiver-unresolved' &&
            rejected.has(outcome.range.startLine),
        )
        .map(({ name }) => name)
        .sort(compareCodeUnits),
    ).toEqual(['Marker', 'Save']);
  });
});

describe('C# dictionary keys containing nested commas', () => {
  const result = useFixture('csharp-structured-dictionary-keys', {
    'Cases.cs': `using System.Collections.Generic;
class User { public int Marker = 1; public int Save() => Marker; }
class Cases {
  public static int RowTupleKey(Dictionary<(int, string), User> map) => map[(1, "x")].Save();
  public static int RowRankedKey(Dictionary<int[,], User> map, int[,] k) => map[k].Marker;
  public static int RowTupleNested(Dictionary<(int, int), User[]> map) => map[(0, 0)][0].Save();
  public static int RowBadNested(Dictionary<(int, int), User[]> map) => map[(0, 0)][true].Save();
}`,
  });
  it('carries the full mapped type and checks the next subscript', () => {
    const calls = getRelationships(result(), 'CALLS').filter(({ target }) => target === 'Save');
    expect(calls.map(({ source }) => source).sort(compareCodeUnits)).toEqual([
      'RowTupleKey',
      'RowTupleNested',
    ]);
    const reads = getRelationships(result(), 'ACCESSES').filter(
      ({ target, source }) => target === 'Marker' && source.startsWith('Row'),
    );
    expect(reads.map(({ source }) => source)).toEqual(['RowRankedKey']);
  });
});

describe('C# index operands with closed source types', () => {
  const result = useFixture('csharp-nominal-index-operands', {
    'Operands.cs': `using System.Collections.Generic;
class User { public int Marker = 1; public int Save() => Marker; }
enum Color { Red }
struct Plain {}
class Opaque {}
class Coerced { public static implicit operator int(Coerced key) => 0; }
class InheritsConversion : Coerced {}
struct Flag { public static implicit operator bool(Flag key) => true; }
class Repository<T> { public T this[bool k] => default; }
interface IRead<T> { T this[bool k] { get; } }
unsafe class Samples {
  public static int RowArrayLambda(User[] a) => a[() => 0].Save();
  public static int RowArrayPointer(User[] a, int* p) => a[p].Marker;
  public static int RowArrayEnum(User[] a, Color k) => a[k].Save();
  public static int RowArrayEnumValue(User[] a) => a[Color.Red].Marker;
  public static int RowArrayStruct(User[] a, Plain k) => a[k].Save();
  public static int RowArrayClass(User[] a, Opaque k) => a[k].Marker;
  public static int RowArrayConversion(User[] a, InheritsConversion k) => a[k].Save();
  public static int RowInterfaceBad(IRead<User> a) => a[42].Save();
  public static int RowInterfaceGood(IRead<User> a) => a[true].Save();
  public static int RowListLambda(List<User> a) => a[() => 0].Save();
  public static int RowDictPointer(Dictionary<object, User> d, int* p) => d[p].Save();
  public static int RowDictRange(Dictionary<string, User> d) => d[1..].Marker;
  public static int RowCustomPointer(Repository<User> d, int* p) => d[p].Save();
  public static int RowCustomStruct(Repository<User> d, Plain k) => d[k].Marker;
  public static int RowCustomIndex(Repository<User> d) => d[^1].Save();
  public static int RowCustomConversion(Repository<User> d, Flag k) => d[k].Save();
  public static int RowDelegateKey(Dictionary<System.Func<int>, User> d) => d[() => 0].Save();
  public static int RowObjectLambda(Dictionary<object, User> d) => d[() => 0].Save();
}`,
  });
  it('preserves implicit conversions and delegate keys and suppresses rejected calls and reads', () => {
    expect(linkedIndexRows(result())).toEqual([
      'RowArrayConversion',
      'RowCustomConversion',
      'RowDelegateKey',
      'RowInterfaceGood',
      'RowObjectLambda',
    ]);
  });
});

describe('C# declared dictionary key and range conversions', () => {
  const result = useFixture('csharp-key-conversions', {
    'Keys.cs': `using System.Collections.Generic;
class User { public int Marker = 1; public int Save() => Marker; }
enum Choice { Zero, Other }
enum Another { Zero }
class Options {
  public Choice Field;
  public Choice Property { get; set; }
  public Another OtherField;
  public Another OtherProperty { get; set; }
}
struct RecordKey {}
struct Converted { public static implicit operator Choice(Converted v) => Choice.Other; }
class Keys {
  private int key = 0;
  private long amount = 0;
  private int Current { get; set; }
  private const int Code = 2;
  public int RowPrivateField(Dictionary<uint, User> d) => d[key].Save();
  public int RowPrivateProperty(Dictionary<uint, User> d) => d[Current].Save();
  public int RowPrivateLong(Dictionary<ulong, User> d) => d[amount].Save();
  public int RowPrivateThis(Dictionary<uint, User> d) => d[this.key].Save();
  public int RowPrivateConstant(Dictionary<uint, User> d) => d[Code].Save();
  public int RowPrivateExact(Dictionary<int, User> d) => d[key].Save();
  public static int RowEnumField(Dictionary<Choice, User> d, Options x) => d[x.Field].Save();
  public static int RowEnumProperty(Dictionary<Choice, User> d, Options x) => d[x.Property].Save();
  public static int RowWrongField(Dictionary<Choice, User> d, Options x) => d[x.OtherField].Save();
  public static int RowWrongProperty(Dictionary<Choice, User> d, Options x) => d[x.OtherProperty].Save();
  public static int RowEnumZero(Dictionary<Choice, User> d) => d[0].Save();
  public static int RowEnumZeroSuffix(Dictionary<Choice, User> d) => d[0L].Save();
  public static int RowEnumZeroFloat(Dictionary<Choice, User> d) => d[0.0].Save();
  public static int RowEnumConstant(Dictionary<Choice, User> d) { const int zero = 0; return d[zero].Save(); }
  public static int RowEnumNumber(Dictionary<Choice, User> d) => d[1].Save();
  public static int RowEnumBool(Dictionary<Choice, User> d) => d[true].Marker;
  public static int RowEnumString(Dictionary<Choice, User> d) => d["s"].Save();
  public static int RowEnumNull(Dictionary<Choice, User> d) => d[null].Marker;
  public static int RowEnumConversion(Dictionary<Choice, User> d, Converted key) => d[key].Save();
  public static int RowEnumPlain(Dictionary<Choice, User> d, RecordKey key) => d[key].Save();
  public static int RowStructNumber(Dictionary<RecordKey, User> d) => d[0].Save();
  public static int RowStructCorrect(Dictionary<RecordKey, User> d, RecordKey key) => d[key].Save();
  public static int RowArrayRange(User[] d) => d[..].Save();
  public static int RowSliceThenIndex(User[] d) => d[0..][0].Save();
}`,
  });
  it('distinguishes enum zero conversions and an array slice from its element', () => {
    expect(linkedIndexRows(result())).toEqual([
      'RowEnumConstant',
      'RowEnumConversion',
      'RowEnumField',
      'RowEnumProperty',
      'RowEnumZero',
      'RowEnumZeroFloat',
      'RowEnumZeroSuffix',
      'RowPrivateConstant',
      'RowPrivateExact',
      'RowSliceThenIndex',
      'RowStructCorrect',
    ]);
  });
});

describe('C# index-from-end and range patterns', () => {
  const result = useFixture('csharp-index-range-patterns', {
    'Range.cs': `using System.Collections.Generic;
class User { public int Marker = 1; public int Save() => Marker; }
class Rows {
  public static int RowDictIntIndex(Dictionary<int,User> d) => d[^1].Save();
  public static int RowDictObjectIndex(Dictionary<object,User> d) => d[^1].Marker;
  public static int RowListRange(List<User> d) => d[0..].Save();
  public static int RowListSliceIndex(List<User> d) => d[0..][0].Marker;
  public static int RowIListRange(IList<User> d) => d[0..].Save();
  public static int RowListIndex(List<User> d) => d[^1].Save();
}`,
  });
  it('uses the key conversion or the collection slice pattern from the concrete declaration', () => {
    expect(linkedIndexRows(result())).toEqual([
      'RowDictObjectIndex',
      'RowListIndex',
      'RowListSliceIndex',
    ]);
  });
});

describe('C# span index and slice patterns', () => {
  const result = useFixture('csharp-framework-spans', {
    'Span.cs': `using System;
struct User { public int Marker; public int Save() => Marker; }
struct Plain {}
struct Coerce { public static implicit operator int(Coerce key) => 0; }
class Rows {
  public static int RowSpanBool(Span<User> a) => a[true].Save();
  public static int RowSpanNull(System.Span<User> a) => a[null].Marker;
  public static int RowSpanString(global::System.ReadOnlySpan<User> a) => a["s"].Save();
  public static int RowSpanPlain(ReadOnlySpan<User> a, Plain key) => a[key].Marker;
  public static int RowSpanCoerce(Span<User> a, Coerce key) => a[key].Save();
  public static int RowSpanIndex(ReadOnlySpan<User> a) => a[^1].Save();
  public static int RowSpanRange(Span<User> a) => a[1..].Save();
  public static int RowSpanSliceIndex(Span<User> a) => a[1..][0].Marker;
}
namespace Shadow { class Span<T> { public T this[bool k] => default; } class Rows { public static int RowCustomSpan(Span<User> a) => a[true].Save(); } }`,
  });
  it('uses the framework declaration and preserves a source-defined Span indexer', () => {
    expect(linkedIndexRows(result())).toEqual([
      'RowCustomSpan',
      'RowSpanCoerce',
      'RowSpanIndex',
      'RowSpanSliceIndex',
    ]);
  });
});

describe('C# index operands with generic parameters', () => {
  const result = useFixture('csharp-generic-index-operands', {
    'Generic.cs': `using System.Collections.Generic;
class User { public int Marker = 1; public int Save() => Marker; }
class Bag<K> { public User this[K key] => new(); }
struct Coerce<T> { public static implicit operator T(Coerce<T> _) => default; }
interface IOffset<T> where T : IOffset<T> { static abstract implicit operator int(T x); }
class Rows<K> {
  public static int RowArrayUnbound(User[] a, K key) => a[key].Save();
  public static int RowListUnbound(List<User> a, K key) => a[key].Marker;
  public static int RowDictNumeric(Dictionary<K,User> a) => a[42].Save();
  public static int RowDictNull(Dictionary<K,User> a) => a[null].Marker;
  public static int RowCustomBool(Bag<K> a) => a[true].Save();
  public static int RowCustomNull(Bag<K> a) => a[null].Marker;
  public static int RowCustomKey(Bag<K> a, K key) => a[key].Save();
  public static int RowGenericOperator(Dictionary<K,User> a, Coerce<K> key) => a[key].Save();
  public static int RowBoxed(Dictionary<object,User> a, K key) => a[key].Marker;
  public static int RowConstrained<T>(User[] a, T key) where T : IOffset<T> => a[key].Save();
  public static int RowNullable<T>(Dictionary<T,User> a) where T : class => a[null].Save();
}`,
  });
  it('distinguishes unbounded parameters from boxed, conversion-constrained, and nullable keys', () => {
    expect(linkedIndexRows(result())).toEqual([
      'RowBoxed',
      'RowConstrained',
      'RowCustomKey',
      'RowGenericOperator',
      'RowNullable',
    ]);
  });
});

describe('C# indexer declarations with comments', () => {
  const longOwner = 'Type' + 'a'.repeat(512);
  const result = useFixture('csharp-commented-indexers', {
    'Cases.cs': `class User { public int Save() => 1; }
class Other { public int Save() => 2; }
class Base<T> { public T this[bool k] => default; }
class Commented : /* base class */ Base<Other> { public User this[/* key */ int i] => default; }
struct Conditional {
#if true
  public static implicit operator int(Conditional v) => 0;
#endif
}
class ${longOwner} { public static int Offset => 0; }
class Rows {
  public static int RowLongOwner(User[] a) => a[${longOwner}.Offset].Save();
  public static int RowConversion(User[] a, Conditional k) => a[k].Save();
  public static int RowOwn(Commented a) => a[42].Save();
  public static int RowBase(Commented a) => a[true].Save();
  public static int RowBad(Commented a) => a["x"].Save();
}`,
  });
  it('skips comments in base lists and indexer parameter lists', () => {
    const calls = getRelationships(result(), 'CALLS').filter(({ target }) => target === 'Save');
    expect(
      calls
        .map(({ source, rel }) => [source, rel.targetId])
        .sort(([a], [b]) => compareCodeUnits(a, b)),
    ).toEqual([
      ['RowBase', 'Method:Cases.cs:Other.Save#0'],
      ['RowConversion', 'Method:Cases.cs:User.Save#0'],
      ['RowLongOwner', 'Method:Cases.cs:User.Save#0'],
      ['RowOwn', 'Method:Cases.cs:User.Save#0'],
    ]);
  });
});

const charKeys = useFixture('csharp-char-indexer-keys', {
  'Characters.cs': `public class Row { public int Save() => 1; }
public class Other { public int Save() => 2; }
public class Table { public Row this[char key] => new Row(); }
public class Client {
    public int RowCharacter(Table t) => t['a'].Save();
    public int RowZero(Table t) => t[0].Save();
    public int RowOne(Table t) => t[1].Save();
    public int RowMaximum(Table t) => t[65535].Save();
}`,
});

it('requires a char key even for in-range int constants (Roslyn CS1503)', () => {
  expect(linkedIndexRows(charKeys())).toEqual(['RowCharacter']);
});
