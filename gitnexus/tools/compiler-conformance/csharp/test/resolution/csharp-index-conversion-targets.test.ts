import { expect, it, getRelationships, useFixture } from '../../../support/fixtures.js';
const source = `using System;
using System.Collections.Generic;
namespace Route;
public struct User { public int Save()=>1; }
public struct Other { public int Save()=>2; }
public enum Mode {A}
public struct Number {public static implicit operator int(Number x)=>0;}
public class Bag {public User this[bool k]=>default;}
public class Sliced {public int Length=>1; public User Slice(int s,int n)=>default; public User this[bool k]=>default;}
public class Cases {
 public int RowBool(Dictionary<bool,User> xs, Number n)=>xs[n].Save();
 public int RowChar(Dictionary<char,User> xs, Number n)=>xs[n].Save();
 public int RowEnum(Dictionary<Mode,User> xs, Number n)=>xs[n].Save();
 public int RowInt(Dictionary<int,User> xs, Number n)=>xs[n].Save();
 public int RowLong(Dictionary<long,User> xs, Number n)=>xs[n].Save();
 public int NegativeUint(Dictionary<long,User> xs)=>xs[-2147483649].Save();
 public int NegativeUintAsInt(Dictionary<int,User> xs)=>xs[-2147483649].Save();
 public int MinimumInt(Dictionary<int,User> xs)=>xs[-2147483648].Save();
 public int MinimumLong(Dictionary<long,User> xs)=>xs[-9223372036854775808L].Save();
 public int Twice(Dictionary<byte,User> xs)=>xs[- -1].Save();
 public int StillNegative(Dictionary<byte,User> xs)=>xs[+(-1)].Save();
 public int Promoted(Dictionary<long,User> xs)=>xs[- -1u].Save();
 public int NotDemoted(Dictionary<int,User> xs)=>xs[- -1u].Save();
 public int Real(Dictionary<float,User> xs)=>xs[- -1f].Save();
 public int WrongReal(Dictionary<int,User> xs)=>xs[- -1f].Save();
 public int Parenthesized(Dictionary<int,User> xs)=>xs[-(2147483648)].Save();
 public int MinInt(Dictionary<int,User> xs)=>xs[+ -2147483648].Save();
 public int RowPointer(User[] xs, Number n)=>xs[n].Save();
 public int RowRange(Bag xs)=>xs[0..1].Save();
 public int RowSlice(Sliced xs)=>xs[0..1].Save();
}
`;
const fixture = useFixture(
  'csharp-index-conversion-targets',
  { 'Keys.cs': source },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('checks the implicit conversion result and preserves the Range slice pattern', () => {
  const g = fixture();
  const saves = getRelationships(g, 'CALLS').filter((e) => e.target === 'Save');
  for (const name of [
    'RowBool',
    'RowChar',
    'RowEnum',
    'RowRange',
    'NegativeUintAsInt',
    'StillNegative',
    'NotDemoted',
    'WrongReal',
    'Parenthesized',
  ]) {
    expect(
      saves.some((e) => e.source === name),
      name,
    ).toBe(false);
    const line = source.split('\n').findIndex((s) => s.includes(' ' + name + '(')) + 1;
    expect(
      g.resolutionOutcomes?.some(
        (o) => o.kind === 'suppressed' && o.name === 'Save' && o.range.startLine === line,
      ),
      name,
    ).toBe(true);
  }
  for (const name of [
    'RowInt',
    'RowLong',
    'RowPointer',
    'NegativeUint',
    'MinimumInt',
    'MinimumLong',
    'Twice',
    'Promoted',
    'Real',
    'MinInt',
  ])
    expect(
      saves.some((e) => e.source === name),
      name,
    ).toBe(true);
  expect(saves.some((e) => e.source === 'RowSlice' && e.target === 'Save')).toBe(true);
});
