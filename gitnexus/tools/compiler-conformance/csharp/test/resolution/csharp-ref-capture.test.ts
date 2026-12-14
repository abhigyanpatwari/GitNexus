import { expect, it, getRelationships, useFixture } from '../../../support/fixtures.js';
const source = `using System;
public class User { public int Save()=>1; public int Marker=>1; }
public class Other { public int Save()=>2; public int Marker=>2; }
public class Holder {
    static void Fill(out Span<User> rows) => rows = new User[]{ new User() };
    public int RowTypedOut(Span<User> a) { Func<int> run = () => { Fill(out Span<User> a); return a[0].Save(); }; return run(); }
    public int RowVarOut(Span<User> a) { Func<int> run = () => { Fill(out var a); return a[0].Save(); }; return run(); }
    public int RowNestedOut(Span<User> a) { Func<int> run = () => { Action nested = () => Fill(out var a); return a[0].Save(); }; return run(); }
    public int RowCapture(Span<User> a) { Func<int> run = () => a[0].Save(); return run(); }
    public int RowParenthesized(Span<User> a) { Func<int> run = () => (a)[0].Save(); return run(); }
    public int RowNestedParentheses(ReadOnlySpan<User> a) { Func<int> run = () => ((/* before */ a /* after */))[0].Marker; return run(); }
    public int RowSpaced(System . ReadOnlySpan<User> a) { Func<int> run = () => a[0].Save(); return run(); }
    public int RowQualified(global :: System . Span<User> a) { Func<int> run = () => a[0].Save(); return run(); }
    public int RowSpacedDirect(System . ReadOnlySpan<User> a) => a[0].Save();
    public int RowRead(ReadOnlySpan<User> a) { Func<int> run = () => a[0].Marker; return run(); }
    public int RowSibling(Span<User> a) { Func<int> other = () => { User[] a = new User[1]; return 0; }; Func<int> run = () => a[0].Save(); return run(); }
    public int RowParameter(Span<User> a, User[] items) { Func<User[], int> run = a => a[0].Save(); return run(items); }
    public int RowOther(Span<User> a, Other[] items) { Func<Other[], int> run = a => a[0].Save(); return run(items); }
    public int RowSecond(Span<User> a, Other[] items) { System.Func<int, Other[], int> run = (i, a) => a[i].Save(); return run(0, items); }
    public void RowAction(Span<User> a, Other[] items) { Action<Other[]> run = a => a[0].Save(); run(items); }
    public int RowDirect(Span<User> a) => a[0].Save();
    public int RowInner(User[] xs) { Func<int> run = () => { Span<User> a = xs; return a[0].Save(); }; return run(); }
    public int RowArray(User[] a) { Func<int> run = () => a[0].Save(); return run(); }
}
namespace CustomDelegate {
    public delegate TResult Func<T, TResult>(Other[] rows);
    public class Calls {
        public int RowCustom(Span<User> a, Other[] items) { Func<User[], int> run = a => a[0].Save(); return run(items); }
    }
}
`;
const fixture = useFixture(
  'csharp-ref-capture',
  { 'Capture.cs': source },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('separates a captured ref-like parameter from a span created inside a closure', () => {
  const g = fixture();
  for (const kind of ['CALLS', 'ACCESSES'] as const) {
    const edges = getRelationships(g, kind);
    for (const name of [
      'RowCapture',
      'RowRead',
      'RowParenthesized',
      'RowNestedParentheses',
      'RowSibling',
      'RowNestedOut',
      'RowSpaced',
      'RowQualified',
    ])
      expect(
        edges.some((e) => e.source === name && (e.target === 'Marker' || e.target === 'Save')),
        name,
      ).toBe(false);
  }
  for (const name of [
    'RowArray',
    'RowDirect',
    'RowSpacedDirect',
    'RowInner',
    'RowParameter',
    'RowTypedOut',
    'RowVarOut',
  ])
    expect(
      getRelationships(g, 'CALLS').some((e) => e.source === name && e.target === 'Save'),
      name,
    ).toBe(true);
});

it.each(['RowParameter', 'RowOther', 'RowSecond', 'RowAction'])(
  'binds %s to the delegate input',
  (caller) => {
    const owner = caller === 'RowParameter' ? 'User' : 'Other';
    const targets = getRelationships(fixture(), 'CALLS')
      .filter((e) => e.source === caller && e.target === 'Save')
      .map(({ rel }) => rel.targetId);
    expect(targets).toEqual([`Method:Capture.cs:${owner}.Save#0`]);
  },
);

it('does not interpret a user-defined Func as the framework delegate', () => {
  const edges = getRelationships(fixture(), 'CALLS').filter((e) => e.source === 'RowCustom');
  expect(edges.some((e) => e.rel.targetId === 'Method:Capture.cs:User.Save#0')).toBe(false);
});

const ordinary = useFixture(
  'csharp-ordinary-span-capture',
  {
    'Custom.cs': `namespace Custom {
public class User { public int Save()=>1; }
public class Other { public int Save()=>2; }
public class Span<T> { public T this[int index] => default; }
public class Cases {
    public int RowOrdinary(Span<User> a) { System.Func<int> run = () => a[0].Save(); return run(); }
}
}
`,
  },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('keeps a closure over an ordinary class with the same short name', () => {
  expect(
    getRelationships(ordinary(), 'CALLS').some(
      (e) => e.source === 'RowOrdinary' && e.target === 'Save',
    ),
  ).toBe(true);
});
