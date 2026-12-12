import { expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';
const source = String.raw`using System.Collections.Generic;
enum Mode { First }
struct User { public int Save() => 1; }
struct Other { public int Save() => 2; }
class Keys {
 public static int RowFloat(Dictionary<Mode,User> xs) => xs[0.5f].Save();
 public static int RowDecimal(Dictionary<Mode,User> xs) => xs[1.2m].Save();
 public static int RowDouble(Dictionary<Mode,User> xs) => xs[-0.5].Save();
 public static int RowChar(Dictionary<Mode,User> xs) => xs['x'].Save();
 public static int RowFloatZero(Dictionary<Mode,User> xs) => xs[0.0f].Save();
 public static int RowUnderflow(Dictionary<Mode,User> xs) => xs[1.0e-90f].Save();
 public static int RowDecimalZero(Dictionary<Mode,User> xs) => xs[-0.00m].Save();
 public static int RowCharacterZero(Dictionary<Mode,User> xs) => xs['\0'].Save();
}`;
const result = useFixture(
  'csharp-enum-index-literals',
  { 'Keys.cs': source },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('applies the implicit constant-zero enum conversion to the represented literal', () => {
  const graph = result();
  const calls = getRelationships(graph, 'CALLS').filter((edge) => edge.target === 'Save');
  expect(new Set(calls.map((e) => e.source))).toEqual(
    new Set(['RowFloatZero', 'RowUnderflow', 'RowDecimalZero']),
  );
  const rejected = ['RowFloat', 'RowDecimal', 'RowDouble', 'RowChar', 'RowCharacterZero'];
  for (const row of rejected) {
    const line = source.split('\n').findIndex((s) => s.includes(' ' + row + '(')) + 1;
    expect(
      graph.resolutionOutcomes?.some(
        (o) => o.kind === 'suppressed' && o.name === 'Save' && o.range.startLine === line,
      ),
      row,
    ).toBe(true);
  }
});
