import { expect, it, getRelationships, useFixture } from '../../../support/fixtures.js';
const source = `using static Conditional.Constants;
using System.Collections.Generic;
namespace Conditional;
public struct User { public int Save() => 1; }
public struct Other { public int Save() => 2; }
public enum Mode { A }
public class Keys {
 public static int RowZero(Dictionary<Mode,User> xs) => xs[Zero].Save();
 public static int RowOne(Dictionary<Mode,User> xs) => xs[One].Save();
 public static int RowMethod(User[] xs) => xs[ReadInt].Save();
 public static int RowCall(Dictionary<bool,User> xs) => xs[ReadInt()].Save();
 public static int RowChar(Dictionary<Mode,User> xs) => xs[Letter].Save();
 public static int RowEnumResult(Dictionary<Mode,User> xs) => xs[ReturnZero()].Save();
 public static int RowByteResult(Dictionary<byte,User> xs) => xs[ReturnZero()].Save();
 public static int RowIndex(User[] xs) => xs[ReadInt()].Save();
 public static int RowShadow(User[] xs, int ReadInt) => xs[ReadInt].Save();
 public static int RowDelegate(Dictionary<System.Func<int>,User> xs) => xs[ReadInt].Save();
}
public class Store<K,V> { public V this[K k] => default; }
public class GenericRows<K> {
 public int RowGenericGroup(Store<K,User> xs) => xs[ReadInt].Save();
 public int RowGenericKey(Store<K,User> xs,K k) => xs[k].Save();
}
`;
const constants = `namespace Conditional { public class More { public const int ConstantOne=1; public static int Position()=>0; } public static class Constants { public const int Zero=0, One=1; public const char Letter='a'; public static int ReadInt()=>1; public static int ReturnZero()=>0; } }
`;
const fixture = useFixture(
  'csharp-static-index-values',
  {
    'Keys.cs': source,
    'Constants.cs': constants,
    'Ordinary.cs': `using static Conditional.More;
using System.Collections.Generic;
namespace Conditional;
public class Ordinary {
 public static int OrdinaryOwner(User[] xs) => xs[Position()].Save();
 public static int OrdinaryOwnerConst(Dictionary<Mode,User> xs) => xs[ConstantOne].Save();
}`,
  },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('checks imported constants and distinguishes a method group from a returned index', () => {
  const graph = fixture();
  const saves = getRelationships(graph, 'CALLS').filter((e) => e.target === 'Save');
  expect(new Set(saves.map((e) => e.source))).toEqual(
    new Set(['OrdinaryOwner', 'RowZero', 'RowIndex', 'RowShadow', 'RowDelegate', 'RowGenericKey']),
  );
  expect(
    graph.resolutionOutcomes?.some(
      (o) => o.filePath === 'Ordinary.cs' && o.kind === 'suppressed' && o.name === 'Save',
    ),
  ).toBe(true);
  for (const name of [
    'RowOne',
    'RowMethod',
    'RowCall',
    'RowChar',
    'RowEnumResult',
    'RowByteResult',
    'RowGenericGroup',
  ]) {
    const line = source.split('\n').findIndex((s) => s.includes(' ' + name + '(')) + 1;
    expect(
      graph.resolutionOutcomes?.some(
        (o) => o.kind === 'suppressed' && o.name === 'Save' && o.range.startLine === line,
      ),
      name,
    ).toBe(true);
  }
});

const escapedRows = useFixture('csharp-static-index-escaped-names', {
  'Constants.cs': `namespace Lib {
    public static class Shelf { public const int Zero = 0, One = 1; }
    public static class @Other { public const int @First = 0, @Second = 1; }
}
public class Item { public int Save() => 1; }
public class Alternate { public int Save() => 2; }
public enum Choice { A }`,
  'Escaped.cs': `using static global::@Lib.@Shelf;
using System.Collections.Generic;
class Reader {
    public int ZeroKey(Dictionary<Choice, Item> xs) => xs[Zero].Save();
    public int OneKey(Dictionary<Choice, Item> xs) => xs[One].Save();
}`,
  'Unescaped.cs': `using static Lib.Other;
using System.Collections.Generic;
class SecondReader {
    public int FirstKey(Dictionary<Choice, Item> xs) => xs[First].Save();
    public int SecondKey(Dictionary<Choice, Item> xs) => xs[Second].Save();
}`,
  'Global.cs': `using System.Collections.Generic;
class GlobalReader {
    public int GlobalZero(Dictionary<Choice, Item> xs) => xs[0].Save();
    public int GlobalOne(Dictionary<Choice, Item> xs) => xs[1].Save();
}`,
});

it('uses the same identifier spelling for static imports and their owners', () => {
  // Only a zero constant converts implicitly to Choice.
  const saves = getRelationships(escapedRows(), 'CALLS').filter(
    (call) => call.target === 'Save' && call.sourceFilePath !== 'Global.cs',
  );
  expect(saves.map((call) => call.source).sort()).toEqual(['FirstKey', 'ZeroKey']);
});

it('keeps an enum following a block namespace visible without importing that namespace', () => {
  const saves = getRelationships(escapedRows(), 'CALLS').filter(
    (call) => call.target === 'Save' && call.sourceFilePath === 'Global.cs',
  );
  expect(saves.map((call) => call.source)).toEqual(['GlobalZero']);
});
