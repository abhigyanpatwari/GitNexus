import {
  describe,
  expect,
  getRelationships,
  it,
  suppressionReasonsAt,
  useFixture,
} from '../../../support/fixtures.js';
import { compareCodeUnits } from '../../../compare.mjs';

const TYPES = `namespace Demo {
public class A { public string Touch() { return "A.Touch"; } }
public class B : A { public new string Touch() { return "B.Touch"; } }
public class T { public string Touch() { return "unrelated"; } }
public class Factory {
  public static bool Make(out B made) { made = new B(); return true; }
  public static (A first, B second) Pair() { return (new B(), new B()); }
  public static void Named(out B result, int seed) { result = new B(); }
  public static void Choose(int n, out A result) { result = new A(); }
  public static void Choose(string s, out B result) { result = new B(); }
  public static T Identity<T>(T value) { return value; }
  public static A Concrete<T>(T value) { return new B(); }
  public static void Forward<T>(T value, out T result) { result = value; }
  public static void Optional<T>(T value, out T? result) where T : class { result = value; }
  public static B Build() { return new B(); }
  public static void Nominal(out T result) { result = new T(); }
  public static void ValueOnly<T>(T value, out T result) where T : struct { result = value; }
}
}`;
const APP = `#nullable enable
namespace Demo {
public class Cases {
  private A item = new A();
  public string Out() { if (Factory.Make(out var item)) return item.Touch(); return ""; }
  public string NamedOut() { Factory.Named(seed: 0, result: out var item); return item.Touch(); }
  public string SelectedOut() { Factory.Choose("text", out var item); return item.Touch(); }
  public string TypedOut() { Factory.Make(out B @item); return item.Touch(); }
  public string OutAlias() { Factory.Make(out var item); var copy = item; return copy.Touch(); }
  public string Tuple() { var (_, item) = Factory.Pair(); return item.Touch(); }
  public string LiteralTuple() { var (item, _) = (new B(), 1); return item.Touch(); }
  public string NestedTuple() { var ((_, item), _) = ((new A(), new B()), 0); return item.Touch(); }
  public string TupleVariable() { (A, B) pair = (new A(), new B()); var (_, item) = pair; return item.Touch(); }
  public string ImplicitArray() { var array = new[]{new B(), new B()}; var item = array[0]; return item.Touch(); }
  public string TypedTuple() { (var _, B item) = Factory.Pair(); return item.Touch(); }
  public string FirstTuple() { var (item, _) = Factory.Pair(); item = new B(); return item.Touch(); }
  public string OuterField() { return item.Touch(); }
  public string Nullable() { A? item = null; item = new B(); return item.Touch(); }
  public string As(A p) { var item = p as A; item = new B(); return item.Touch(); }
  public string Cast(A p) { var item = (A)p; item = new B(); return item.Touch(); }
  public string Array() { var item = new A[]{new B()}[0]; item = new B(); return item.Touch(); }
  public string Ref() { A[] a = new A[]{new B()}; ref var item = ref a[0]; item = new B(); return item.Touch(); }
  public string Conditional(bool flag) { var item = flag ? new B() : new B(); return item.Touch(); }
  public string TupleMember() { (B key,int count) pair = (new B(), 0); var item = pair.key; return item.Touch(); }
  public string Generic() { var item = Factory.Identity(new B()); return item.Touch(); }
  public string ConcreteGeneric() { var item = Factory.Concrete(new B()); return item.Touch(); }
  public string GenericOut() { Factory.Forward(new B(), out var item); return item.Touch(); }
  public string GenericNamedOut() { Factory.Forward(result: out var item, value: new B()); return item.Touch(); }
  public string NominalOut() { Factory.Nominal(out var item); return item.Touch(); }
  public string OpaqueOut() { Factory.Forward(Factory.Build(), out var item); return item.Touch(); }
  public string OpaqueOptional() { Factory.Optional(Factory.Build(), out var item); return item.Touch(); }
  public string OutOfBlock() { { Factory.Make(out var item); item.Touch(); } return item.Touch(); }
}
}`;

// Both overloads compile. The call with an implicitly typed output is ambiguous (CS0121).
const AMBIGUOUS = `namespace Demo {
public class Ambiguous {
  private A item = new A();
  static void Pick(out A made) { made = new A(); }
  static void Pick(out B made) { made = new B(); }
  public string Read() { Pick(out var item); return item.Touch(); }
  public string Rejected() { Factory.Choose(new A(), out var item); return item.Touch(); }
  static void ArrayOutput(out B[] output) { output = new B[1]; }
  public string Container() { ArrayOutput(out var item); return item.Touch(); }
  public string Constraint() { Factory.ValueOnly(new B(), out var item); return item.Touch(); }
}
}`;

describe('C# receiver declarations', () => {
  const result = useFixture(
    'cs-receiver-declarations',
    { 'App.cs': APP, 'Types.cs': TYPES, 'Ambiguous.cs': AMBIGUOUS },
    { skipGraphPhases: true },
  );

  const methodTargets = (sourceId: string) => {
    expect(result().graph.getNode(sourceId)).toBeDefined();
    return getRelationships(result(), 'CALLS')
      .filter(({ rel }) => rel.sourceId === sourceId && rel.targetId.endsWith('.Touch#0'))
      .map(({ rel }) => rel.targetId)
      .sort(compareCodeUnits);
  };
  it.each([
    ['Out#0', 'B'],
    ['NamedOut#0', 'B'],
    ['SelectedOut#0', 'B'],
    ['NestedTuple#0', 'B'],
    ['TupleVariable#0', 'B'],
    ['ImplicitArray#0', 'B'],
    ['TypedOut#0', 'B'],
    ['OutAlias#0', 'B'],
    ['Tuple#0', 'B'],
    ['LiteralTuple#0', 'B'],
    ['TypedTuple#0', 'B'],
    ['FirstTuple#0', 'A'],
    ['OuterField#0', 'A'],
    ['Nullable#0', 'A'],
    ['As#1', 'A'],
    ['Cast#1', 'A'],
    ['Array#0', 'A'],
    ['Ref#0', 'A'],
    ['Conditional#1', 'B'],
    ['TupleMember#0', 'B'],
    ['Generic#0', 'B'],
    ['ConcreteGeneric#0', 'A'],
    ['GenericOut#0', 'B'],
    ['GenericNamedOut#0', 'B'],
    ['NominalOut#0', 'T'],
  ])('%s binds to the declared or proven owner %s', (method, owner) => {
    expect(methodTargets('Method:App.cs:Cases.' + method)).toEqual([
      `Method:Types.cs:${owner}.Touch#0`,
    ]);
  });

  it('restores the field after the out variable leaves its block', () => {
    expect(methodTargets('Method:App.cs:Cases.OutOfBlock#0')).toEqual([
      'Method:Types.cs:A.Touch#0',
      'Method:Types.cs:B.Touch#0',
    ]);
  });

  it.each([
    ['OpaqueOut', 'Forward'],
    ['OpaqueOptional', 'Optional'],
  ])('records an unresolved projection in %s from a generic out method', (caller, producer) => {
    const source = 'Method:App.cs:Cases.' + caller + '#0';
    expect(methodTargets(source)).toEqual([]);
    expect(
      getRelationships(result(), 'CALLS').some(
        ({ rel }) =>
          rel.sourceId === source && rel.targetId === 'Method:Types.cs:Factory.' + producer + '#2',
      ),
    ).toBe(true);
    const lines = APP.split('\n');
    const line = lines.findIndex((text) => text.includes('public string ' + caller));
    const col = lines[line]?.indexOf('item.Touch()') ?? -1;
    expect(col).toBeGreaterThanOrEqual(0);
    expect(result().resolutionOutcomes).toContainEqual(
      expect.objectContaining({
        kind: 'suppressed',
        phase: 'receiver-bound-calls',
        siteKind: 'call',
        reason: 'receiver-unresolved',
        filePath: 'App.cs',
        name: 'Touch',
        range: expect.objectContaining({ startLine: line + 1, startCol: col }),
      }),
    );
  });

  it('retains the output type Roslyn infers before reporting an unsatisfied generic constraint', () => {
    const source = 'Method:Ambiguous.cs:Ambiguous.Constraint#0';
    expect(methodTargets(source)).toEqual(['Method:Types.cs:B.Touch#0']);
    expect(
      getRelationships(result(), 'CALLS').some(
        ({ rel }) =>
          rel.sourceId === source && rel.targetId === 'Method:Types.cs:Factory.ValueOnly#2',
      ),
    ).toBe(false);
  });

  it.each(['Read', 'Rejected', 'Container'])(
    '%s records an unresolved receiver for a rejected out call',
    (name) => {
      expect(methodTargets('Method:Ambiguous.cs:Ambiguous.' + name + '#0')).toEqual([]);
      const lines = AMBIGUOUS.split('\n');
      const line = lines.findIndex((text) => text.includes('public string ' + name));
      const col = lines[line]?.indexOf('item.Touch()') ?? -1;
      expect(col).toBeGreaterThanOrEqual(0);
      expect(
        suppressionReasonsAt(result(), ['Ambiguous.cs', line + 1, col, 'Touch', 'call']),
      ).toContain('receiver-unresolved');
    },
  );
});

const ORDER = `public class FieldType {
  public string Before() { return "field.before"; }
  public string After() { return "field.after"; }
}
public class OutputType {
  public string Before() { return "local.before"; }
  public string After() { return "local.after"; }
}
public class Order {
  FieldType item = new FieldType();
  static void Make(out OutputType found) { found = new OutputType(); }
  public void Explicit() {
    item.Before();
    OutputType item = new OutputType();
    item.After();
    this.item.Before();
  }
  public void Out() {
    item.Before();
    Make(out var item);
    item.After();
    this.item.Before();
  }
  public void NewName() {
    other.Before();
    Make(out var other);
    other.After();
  }
  public void Siblings() {
    item.Before();
    { Make(out var item); item.After(); }
    item.After();
  }
  public static void Main() {}
}`;

describe('C# local declaration order', () => {
  const result = useFixture('cs-local-order', { 'Order.cs': ORDER }, { skipGraphPhases: true });

  it.each([
    ['Explicit', ['FieldType.Before#0', 'OutputType.After#0']],
    ['Out', ['FieldType.Before#0', 'Order.Make#1', 'OutputType.After#0']],
    ['NewName', ['Order.Make#1', 'OutputType.After#0']],
    ['Siblings', ['FieldType.After#0', 'FieldType.Before#0', 'Order.Make#1', 'OutputType.After#0']],
  ] as const)('%s keeps independently selected calls', (caller, expected) => {
    const source = `Method:Order.cs:Order.${caller}#0`;
    const targets = getRelationships(result(), 'CALLS')
      .filter(({ rel }) => rel.sourceId === source && rel.targetId.startsWith('Method:Order.cs:'))
      .map(({ rel }) => rel.targetId.slice('Method:Order.cs:'.length))
      .sort(compareCodeUnits);
    expect(targets).toEqual(expected);
  });

  it.each([
    ['Explicit', 'item.Before()'],
    ['Out', 'item.Before()'],
    ['NewName', 'other.Before()'],
  ])('%s reports the receiver used before its declaration', (caller, invocation) => {
    const lines = ORDER.split('\n');
    const line = lines.findIndex((text) => text.includes('void ' + caller + '()')) + 1;
    const col = lines[line]?.indexOf(invocation) ?? -1;
    expect(line).toBeGreaterThan(0);
    expect(col).toBeGreaterThanOrEqual(0);
    expect(result().resolutionOutcomes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'suppressed',
          reason: 'receiver-type-unresolved',
          declineDetail: 'untyped-binder',
          phase: 'receiver-bound-calls',
          siteKind: 'call',
          filePath: 'Order.cs',
          name: 'Before',
          range: expect.objectContaining({ startLine: line + 1, startCol: col }),
        }),
      ]),
    );
  });
});

const STORAGE = `public class Base { public string Touch() => "base"; }
public class Derived : Base { public new string Touch() => "derived"; }
public class BaseError : System.Exception { public string Touch() => "base error"; }
public class DerivedError : BaseError { public new string Touch() => "derived error"; }
public class Storage {
  protected Base slot = new Base();
  protected Base Slot { get; set; } = new Base();
}`;

const SCOPES = `public class Cases : Storage {
  private Derived item = new Derived();
  public string ForInit() {
    for (var item = new Base(); item != null;) { item = new Derived(); return item.Touch(); }
    return "";
  }
  public string Catch() {
    try { throw new BaseError(); }
    catch (BaseError item) { item = new DerivedError(); return item.Touch(); }
  }
  public string InheritedField() { slot = new Derived(); return slot.Touch(); }
  public string InheritedProperty() { Slot = new Derived(); return Slot.Touch(); }
  public string After() { return item.Touch(); }
}
public class Hides : Storage {
  private new Derived slot = new Derived();
  public string Nearer() { return slot.Touch(); }
}
public static class Driver { public static void Main() {} }`;

describe('C# loop, catch and inherited member receivers', () => {
  const result = useFixture(
    'cs-declaration-scopes',
    { 'Storage.cs': STORAGE, 'Cases.cs': SCOPES },
    { skipGraphPhases: true },
  );

  it.each([
    ['Cases.ForInit', 'Base'],
    ['Cases.Catch', 'BaseError'],
    ['Cases.InheritedField', 'Base'],
    ['Cases.InheritedProperty', 'Base'],
    ['Cases.After', 'Derived'],
    ['Hides.Nearer', 'Derived'],
  ])('%s uses %s.Touch', (caller, owner) => {
    const targets = getRelationships(result(), 'CALLS')
      .filter(
        ({ rel }) =>
          rel.sourceId === `Method:Cases.cs:${caller}#0` && rel.targetId.endsWith('.Touch#0'),
      )
      .map(({ rel }) => rel.targetId);
    expect(targets).toEqual([`Method:Storage.cs:${owner}.Touch#0`]);
  });
});

const VISIBILITY = `public class T { public void Touch() {} }
public class Base { protected T good = new T(); private T hidden = new T(); public T Prop { private get; set; } = new T(); public static T Static = new T(); public T Open { get; private set; } = new T(); }
public class C : Base {
 public string A() { hidden.Touch(); return ""; }
 public static void S() { good.Touch(); Static.Touch(); }
 public void P() { Prop.Touch(); }
 public void Instance() { good.Touch(); }
 public void Getter() { Open.Touch(); }
 public void Lambda() { System.Action action = static () => good.Touch(); }
}`;

describe('C# inherited receiver access', () => {
  const result = useFixture(
    'cs-inherited-receiver-access',
    { 'Program.cs': VISIBILITY },
    { skipGraphPhases: true },
  );
  const touch = 'Method:Program.cs:T.Touch#0';

  it.each([
    ['A', 'hidden', 4, 21],
    ['S', 'good', 5, 26],
    ['P', 'Prop', 6, 19],
    ['Lambda', 'good', 9, 60],
  ] as const)(
    'records the inaccessible receiver %s.%s at its source position',
    (caller, name, line, col) => {
      const source = `Method:Program.cs:C.${caller}#0`;
      expect(VISIBILITY.split('\n')[line - 1]?.startsWith(name + '.Touch()', col)).toBe(true);
      expect(suppressionReasonsAt(result(), ['Program.cs', line, col, 'Touch', 'call'])).toEqual([
        'receiver-type-unresolved',
      ]);
      expect(
        getRelationships(result(), 'ACCESSES').some(
          ({ rel }) =>
            rel.sourceId === source && rel.targetId === 'Property:Program.cs:Base.' + name,
        ),
      ).toBe(false);
      if (caller !== 'S') {
        expect(
          getRelationships(result(), 'CALLS').some(
            ({ rel }) => rel.sourceId === source && rel.targetId === touch,
          ),
        ).toBe(false);
      }
    },
  );

  it.each([
    ['S', 'Static', 5, 40],
    ['Instance', 'good', 7, 26],
    ['Getter', 'Open', 8, 24],
  ] as const)('keeps the legal inherited call in %s', (caller, name, line, col) => {
    expect(VISIBILITY.split('\n')[line - 1]?.startsWith(name + '.Touch()', col)).toBe(true);
    expect(suppressionReasonsAt(result(), ['Program.cs', line, col, 'Touch', 'call'])).toEqual([]);
    expect(
      getRelationships(result(), 'CALLS').some(
        ({ rel }) => rel.sourceId === `Method:Program.cs:C.${caller}#0` && rel.targetId === touch,
      ),
    ).toBe(true);
  });
});

const LAMBDAS = `using System;
class A {
  public string Before() => "A.Before";
  public string Inside() => "A.Inside";
  public string After() => "A.After";
}
class B : A {
  public new string Before() => "B.Before";
  public new string Inside() => "B.Inside";
  public new string After() => "B.After";
}
class Lambdas {
  public string Typed(A p) {
    var before = p.Before();
    Func<B, string> f = (B p) => p.Inside();
    return before + f(new B()) + p.After();
  }
  public string Anonymous(A p) {
    var before = p.Before();
    Func<B, string> f = delegate(B p) { return p.Inside(); };
    return before + f(new B()) + p.After();
  }
  public string Nested(A p) {
    Func<B, string> outer = (B p) => {
      Func<A, string> inner = (A p) => p.Inside();
      return p.Before() + inner(new A()) + p.After();
    };
    return p.Before() + outer(new B()) + p.After();
  }
  public string RejectedArray(A p) {
    Func<B[], string> f = (B[] p) => p.Inside();
    return p.Before() + f(new B[0]) + p.After();
  }
}`;

const LOOPS = `class Loops {
  private A item = new A();
  public string Typed() {
    var before = item.Before();
    foreach (var item in new B[] { new B() }) before += item.Inside();
    return before + item.After();
  }
  public string Inferred() {
    var before = item.Before();
    foreach (var item in new[] { new B(), new B() }) before += item.Inside();
    return before + item.After();
  }
  public string Opaque(global::System.Collections.IEnumerable values) {
    var before = item.Before();
    foreach (var item in values) before += item.Inside();
    return before + item.After();
  }
}`;

describe('C# anonymous function and foreach scopes', () => {
  const result = useFixture(
    'cs-anonymous-scope',
    { 'Lambda.cs': LAMBDAS, 'Loop.cs': LOOPS },
    { skipGraphPhases: true },
  );

  it.each([
    ['Typed', ['A.After', 'A.Before', 'B.Inside']],
    ['Anonymous', ['A.After', 'A.Before', 'B.Inside']],
    ['Nested', ['A.After', 'A.Before', 'A.Inside', 'B.After', 'B.Before']],
    ['RejectedArray', ['A.After', 'A.Before']],
  ] as const)('%s keeps each receiver in its declaration scope', (method, selected) => {
    const targets = getRelationships(result(), 'CALLS')
      .filter(
        ({ rel }) =>
          rel.sourceId === `Method:Lambda.cs:Lambdas.${method}#1` &&
          rel.targetId.startsWith('Method:Lambda.cs:'),
      )
      .map(({ rel }) => rel.targetId)
      .sort(compareCodeUnits);
    expect(targets).toEqual(selected.map((name) => `Method:Lambda.cs:${name}#0`));
  });

  it('reports the array member rejected by Roslyn', () => {
    const lines = LAMBDAS.split('\n');
    const line = lines.findIndex((text) => text.includes('(B[] p)'));
    const col = lines[line]?.indexOf('p.Inside()') ?? -1;
    expect(col).toBeGreaterThanOrEqual(0);
    expect(
      suppressionReasonsAt(result(), ['Lambda.cs', line + 1, col, 'Inside', 'call']),
    ).toContain('receiver-type-unresolved');
  });

  it.each([
    ['Typed', 0, ['A.After', 'A.Before', 'B.Inside']],
    ['Inferred', 0, ['A.After', 'A.Before', 'B.Inside']],
    ['Opaque', 1, ['A.After', 'A.Before']],
  ] as const)('foreach in %s restores the surrounding field', (caller, arity, selected) => {
    const targets = getRelationships(result(), 'CALLS')
      .filter(
        ({ rel }) =>
          rel.sourceId === `Method:Loop.cs:Loops.${caller}#${arity}` &&
          rel.targetId.startsWith('Method:Lambda.cs:'),
      )
      .map(({ rel }) => rel.targetId)
      .sort(compareCodeUnits);
    expect(targets).toEqual(selected.map((name) => `Method:Lambda.cs:${name}#0`));
  });

  it('keeps the rejected member on the non-generic sequence element unresolved', () => {
    const lines = LOOPS.split('\n');
    const line = lines.findIndex((text) => text.includes('in values'));
    const col = lines[line]?.indexOf('item.Inside()') ?? -1;
    expect(col).toBeGreaterThanOrEqual(0);
    expect(suppressionReasonsAt(result(), ['Loop.cs', line + 1, col, 'Inside', 'call'])).toEqual([
      'receiver-type-unresolved',
    ]);
  });
});
