import { registerIndexOperands } from '../../../support/matrix.js';
import { describe, expect, it, getRelationships, useFixture } from '../../../support/fixtures.js';
import { compareCodeUnits } from '../../../../../dist/lib/utils.js';
const cs = `using System;
using System.Collections.Generic;
class User { internal void Save() {} }
class Table<T> { public T this[bool key] => default; }
struct Key { public static implicit operator int(Key k) => 0; }
namespace Custom { class Dictionary<K, V> { public V this[bool key] => default; } }
class App {
  internal void Valid(User[] v, uint k) { v[k].Save(); }
  internal void Expression(User[] v, int k) { v[k + 1].Save(); }
  internal void FromEnd(User[] v) { v[^1].Save(); }
  internal void Implicit(User[] v, Key k) { v[k].Save(); }
  internal void Literal(User[] v) { v[(true)].Save(); }
  internal void Bound(User[] v, bool k) { v[k].Save(); }
  internal void Conditional(User[] v, bool k) { v?[k]?.Save(); }
  internal void Floating(User[] v, float k) { v[k].Save(); }
  internal void StringKey(Dictionary<string, User> d) { d["s"].Save(); }
  internal void NamedArgument(Dictionary<string, User> d, bool key) { d[key: "s"].Save(); }
  internal void WrongNamedArgument(Dictionary<string, User> d, string key) { d[key: true].Save(); }
  internal void BoolKey(Dictionary<bool, User> d, bool k) { d[k].Save(); }
  internal void Custom(Table<User> t) { t[true].Save(); }
  internal void CustomDictionary(Custom.Dictionary<string, User> d) { d[true].Save(); }
  internal void WrongKey(global::System.Collections.Generic.Dictionary<string, User> d) { d[true].Save(); }
  internal void WrongImportedKey(Dictionary<string, User> d) { d[true].Save(); }
  internal void Nested(Dictionary<string, User[]> d) { d["s"][0].Save(); }
  internal void NestedInvalid(Dictionary<string, User[]> d, bool k) { d["s"][k].Save(); }
}
namespace Other {
  using Custom;
  class Consumer {
    internal void ImportedCustom(Dictionary<string, User> d) { d[true].Save(); }
  }
}
namespace Shadow.System.Collections.Generic { class Dictionary<K, V> { public V this[bool k] => default; } }
namespace Shadow { class Consumer { internal void RelativeCustom(System.Collections.Generic.Dictionary<string, User> d) { d[true].Save(); } } }`;

describe('List shadowed by a local type (#4461)', () => {
  const result = useFixture('cs-shadow-list', {
    'Sample.cs': `public class User { public int save() => 1; }
public class Address { public int save() => 2; }
public class List<T> { public Address this[int key] => new Address(); }
public class Test {
    public static int shadow(List<User> xs) => xs[0].save();
    public static int standard(System.Collections.Generic.List<User> xs) => xs[0].save();
}`,
  });

  it('uses the declared index result and keeps the standard element type', () => {
    const calls = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.target === 'save')
      .map((edge) => [edge.source, edge.rel.targetId])
      .sort(([a], [b]) => compareCodeUnits(a, b));
    expect(calls).toEqual([
      ['shadow', 'Method:Sample.cs:Address.save#0'],
      ['standard', 'Method:Sample.cs:User.save#0'],
    ]);
  });
});

describe('C# index operands', () => {
  const result = useFixture('csharp-index-operands', { 'App.cs': cs });
  it('resolves integral, dictionary and overloaded indexers', () => {
    const callers = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.rel.targetId === 'Method:App.cs:User.Save#0')
      .map((edge) => edge.source)
      .sort(compareCodeUnits);
    expect(callers).toEqual([
      'BoolKey',
      'Custom',
      'CustomDictionary',
      'Expression',
      'FromEnd',
      'Implicit',
      'ImportedCustom',
      'NamedArgument',
      'Nested',
      'RelativeCustom',
      'StringKey',
      'Valid',
    ]);
  });
});

describe('C# numeric dictionary keys', () => {
  const result = useFixture('csharp-numeric-index-operands', {
    'App.cs': `using System.Collections.Generic;
class User { internal void Save() {} }
class ManualKey { public int Id; public string Other => ""; }
class KeyLimits { public const int Large = 300; public const int Small = 30; }
class App {
  internal void BadMutable(Dictionary<byte,User> d) { int k = GetIndex(); d[k].Save(); }
  static int GetIndex()=>1;
  internal void GoodMember(Dictionary<int,User> d, ManualKey h) { d[h.Id].Save(); }
  internal void BadMember(Dictionary<int,User> d, ManualKey h) { d[h.Other].Save(); }
  internal void BadFloat(Dictionary<int,User> d, float k) { d[k].Save(); }
  internal void BadLong(Dictionary<int,User> d, long k) { d[k].Save(); }
  internal void BadIntToByte(Dictionary<byte,User> d, int k) { d[k].Save(); }
  internal void BadFraction(Dictionary<int,User> d) { d[1.5].Save(); }
  internal void BadQualified(Dictionary<byte,User> d) { d[KeyLimits.Large].Save(); }
  internal void GoodQualified(Dictionary<byte,User> d) { d[KeyLimits.Small].Save(); }
  internal void BadLocal(Dictionary<byte,User> d) { const int k = 300; d[k].Save(); }
  internal void GoodWiden(Dictionary<long,User> d, int k) { d[k].Save(); }
  internal void GoodConstant(Dictionary<byte,User> d) { const int k = 1; d[k].Save(); }
  internal void GoodLiteral(Dictionary<byte,User> d) { d[1].Save(); }
  internal void GoodFloat(Dictionary<double,User> d, float k) { d[k].Save(); }
}`,
  });
  it('accepts implicit widening and representable constants', () => {
    const callers = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.rel.targetId === 'Method:App.cs:User.Save#0')
      .map((edge) => edge.source)
      .sort(compareCodeUnits);
    expect(callers).toEqual([
      'GoodConstant',
      'GoodFloat',
      'GoodLiteral',
      'GoodMember',
      'GoodQualified',
      'GoodWiden',
    ]);
  });
});

describe.each([
  {
    name: 'framework lists and interfaces',
    program: `using System;
using System.Collections.Generic;
class User { internal void Save() {} }
class Key { public static implicit operator int(Key k) => 0; }
class Test {
    void BadBool(List<User> v) { v[true].Save(); }
    void BadLong(IList<User> v, long k) { v[k].Save(); }
    void BadString(IReadOnlyList<User> v, string k) { v[k].Save(); }
    void BadNested(List<User[]> v) { v[true][0].Save(); }
    void BadQualified(System.Collections.Generic.List<User> v) { v["x"].Save(); }
    void BadMap(IDictionary<int, User> d) { d[true].Save(); }
    void BadReadMap(IReadOnlyDictionary<string, User> d) { d[true].Save(); }
    void GoodShort(List<User> v, short k) { v[k].Save(); }
    void GoodFromEnd(List<User> v, Index k) { v[k].Save(); }
    void GoodConversion(IList<User> v, Key k) { v[k].Save(); }
    void GoodMap(IReadOnlyDictionary<bool, User> d) { d[true].Save(); }
    void GoodCustom(Custom.List<User> v) { v[true].Save(); }
}
namespace Custom { class List<T> { public T this[bool k] => default; } }`,
    expected: ['GoodConversion', 'GoodCustom', 'GoodFromEnd', 'GoodMap', 'GoodShort'],
  },
  {
    name: 'same-named local and imported indexers',
    program: `using System.Collections.Generic;
class User { internal void Save() {} }
namespace Custom {
  public class List<T> { public T this[bool key] => default; }
  public interface IList<T> { T this[string key] { get; } }
}
namespace Consumer {
  using Custom;
  class App {
    void ImportedList(List<User> v) { v[true].Save(); }
    void ImportedInterface(IList<User> v) { v["x"].Save(); }
  }
}
namespace Local {
  class IReadOnlyList<T> { public T this[bool key] => default; }
  class App { void LocalList(IReadOnlyList<User> v) { v[true].Save(); } }
}`,
    expected: ['ImportedInterface', 'ImportedList', 'LocalList'],
  },
])('C# $name', ({ name, program, expected }) => {
  const result = useFixture('csharp-collection-index-' + name, { 'App.cs': program });
  it('resolves the compiler-accepted element calls', () => {
    const callers = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.rel.targetId === 'Method:App.cs:User.Save#0')
      .map((edge) => edge.source)
      .sort(compareCodeUnits);
    expect(callers).toEqual(expected);
  });
});

const memberReadsCs = `using System;
class User { public int Marker = 1; public Func<int> Handler = () => 1; public int Save() => Marker; }
class Gate { public User[] Valid = Array.Empty<User>(); }
class App {
  static Func<int> directMethod(User v) => v.Save;
  static int directRead(User v) => v.Marker;
  static int directCall(User v) => v.Save();
  static int validRead(User[] v, int k) => v[k].Marker;
  static Func<int> validMethod(User[] v, int k) => v[k].Save;
  static int validCall(User[] v) => v[0].Handler();
  static int invalidRead(User[] v) => v[true].Marker;
  static Func<int> invalidMethod(User[] v) => v[true].Save;
  static int invalidCall(User[] v) => v[true].Handler();
  static int invalidNested(User[][] v) => v[0][true].Marker;
  static int invalidNamed(User[] v, bool k) => v[k].Marker;
  static int invalidString(User[] v, string k) => v[k].Marker;
  static int wrongSibling(Gate v) => v.Valid[true].Marker;
}`;

registerIndexOperands([
  { language: 'C#', file: 'App.cs', source: memberReadsCs, method: 'Save', field: 'Marker' },
]);

describe.each([
  { key: 'bool', prefix: 'Valid', accepted: true },
  { key: 'int', prefix: 'Invalid', accepted: false },
])('C# custom indexer returning a $key-keyed dictionary', ({ key, prefix, accepted }) => {
  const result = useFixture('cs-custom-dictionary-result', {
    'App.cs': `class User { public int Marker = 1; public int Save() => Marker; }
namespace Custom {
  class Dictionary<K, V> { public System.Collections.Generic.Dictionary<${key}, User> this[int i] => default; }
}
class App {
  static int ${prefix}Nested(Custom.Dictionary<string, User[]> v) => v[0][true].Marker;
  static System.Func<int> ${prefix}NestedMethod(Custom.Dictionary<string, User[]> v) => v[0][true].Save;
  static int ${prefix}NestedCall(Custom.Dictionary<string, User[]> v) => v[0][true].Save();
}`,
  });
  it('uses the declared key for the terminal call, method group, and field read', () => {
    const edges = [
      ...getRelationships(result(), 'ACCESSES'),
      ...getRelationships(result(), 'CALLS'),
    ].filter(({ source }) => source.startsWith(prefix));
    expect(
      edges
        .map(({ source, rel }) => [source, rel.type, rel.targetId])
        .sort((left, right) => compareCodeUnits(left.join(), right.join())),
    ).toEqual(
      accepted
        ? [
            ['ValidNested', 'ACCESSES', 'Property:App.cs:User.Marker'],
            ['ValidNestedCall', 'CALLS', 'Method:App.cs:User.Save#0'],
            ['ValidNestedMethod', 'ACCESSES', 'Method:App.cs:User.Save#0'],
          ]
        : [],
    );
  });
});

describe('C# indexers declared on partial types', () => {
  const partialIndexers = useFixture('csharp-ambiguous-partial-indexers', {
    'Models.cs': `public class Row { public int Save() => 1; }
public class Other { public int Save() => 2; }
public partial class Mixed { public Row this[bool key] => new Row(); }
public partial class Conditional {
#if OTHER
    public Other this[int key] => new Other();
#else
    public Row this[int key] => new Row();
#endif
}`,
    'Parts.cs': `public partial class Mixed { public Other this[int key] => new Other(); }`,
    'Reader.cs': `public class Reader {
    public int Direct(Row row) => row.Save();
    public int MixedKey(Mixed xs) => xs[0].Save();
    public int ConditionalKey(Conditional xs) => xs[0].Save();
}`,
  });

  it('keeps a direct call and leaves competing or conditional indexers open', () => {
    const saves = getRelationships(partialIndexers(), 'CALLS')
      .filter(({ target }) => target === 'Save')
      .map(({ source, rel }) => source + ' → ' + rel.targetId)
      .sort(compareCodeUnits);
    expect(saves).toEqual(['Direct → Method:Models.cs:Row.Save#0']);
  });
});

describe('C# declared indexers across namespaces', () => {
  const result = useFixture('cs-declared-indexer-imports', {
    'Models.cs': `namespace Models {
  using System.Collections.Generic;
  public class User { public int Marker = 1; public int Save() => Marker; }
  public class Bag<K, V> { public Dictionary<K, V> this[int i] { get { return default; } } }
  public class ArrayBag<T> { public T[] this[int i] => default; }
  public class Scalar<T> { public T this[bool k] => default; }
  public class Overloaded<T> { public T this[bool k] => default; public T this[int k] => default; }
  public class Base<T> { public T this[bool k] => default; }
  public class Derived<T> : Base<T> { public T this[int k] => default; }
  public partial class Partial<T> { public T this[bool k] => default; }
  public partial class Partial<T> { public T this[int k] => default; }
  public class Pairs<T> { public T this[int a, int b] => default; }
}`,
    'App.cs': `using Models;
class App {
  static int Imported(Bag<bool, User> v) => v[0][true].Save();
  static System.Func<int> ImportedMethod(Bag<bool, User> v) => v[0][true].Save;
  static int ImportedBad(Bag<int, User> v) => v[0][true].Marker;
  static System.Func<int> ImportedBadMethod(Bag<int, User> v) => v[0][true].Save;
  static int Array(ArrayBag<User> v) => v[0][0].Save();
  static int ArrayBad(ArrayBag<User> v) => v[0][true].Marker;
  static int Scalar(Scalar<User> v) => v[true].Save();
  static int ScalarBad(Scalar<User> v) => v[0].Marker;
  static int Overload(Overloaded<User> v) => v[true].Save();
  static int OtherOverload(Overloaded<User> v) => v[0].Save();
  static int Inherited(Derived<User> v) => v[true].Save();
  static int Partial(Partial<User> v) => v[0].Save();
  static int Pair(Pairs<User> v) => v[0, 0].Save();
  static int Unknown(Scalar<User> v, dynamic k) => v[k].Save();
}`,
  });
  it('applies the declaration’s using directive and generic arguments while preserving open cases', () => {
    const reads = getRelationships(result(), 'ACCESSES').filter(
      ({ sourceFilePath }) => sourceFilePath === 'App.cs',
    );
    expect(reads.map(({ source, rel }) => [source, rel.targetId])).toEqual([
      ['ImportedMethod', 'Method:Models.cs:User.Save#0'],
    ]);
    const calls = getRelationships(result(), 'CALLS').filter(
      ({ rel }) => rel.targetId === 'Method:Models.cs:User.Save#0',
    );
    expect(calls.map(({ source }) => source).sort(compareCodeUnits)).toEqual([
      'Array',
      'Imported',
      'Inherited',
      'OtherOverload',
      'Overload',
      'Pair',
      'Partial',
      'Scalar',
      'Unknown',
    ]);
  });
});
