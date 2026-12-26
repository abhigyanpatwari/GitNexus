import { describe, expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';

// Derived hides the nonvirtual Base methods. A write must preserve the type
// of the parameter, field or local, including the type inferred for a var.
const FILE = 'App.cs';
const SOURCE = `namespace Demo {
public class Base { public void Save() {} public void Run() {} }
public class Derived : Base { public new void Save() {} public new void Run() {} }
public class Gen<T> : Base { public new void Save() {} }
public class App {
  public static Derived Make() { return new Derived(); }
  public void Construct(Base p) { p = new Derived(); p.Save(); }
  public void ConstructGeneric(Base p) { p = new Gen<int>(); p.Save(); }
  public void CallResult(Base p) { p = Make(); p.Run(); }
  public void Alias(Base p, Derived d) { p = d; p.Save(); }
  public void Local() { Base q = new Base(); q = new Derived(); q.Save(); }
  public Base field;
  public void LocalVar() { var q = new Base(); q = new Derived(); q.Save(); }
  public void FieldWrite() { field = new Derived(); field.Save(); }
  public void BlockVar(bool c) { var q = new Base(); if (c) { q = new Derived(); q.Save(); } }
}
}
`;

interface Row {
  readonly name: string;
  readonly caller: string;
  /** Every distinct `Base`/`Derived`/`Gen` method the caller reaches, sorted. */
  readonly targets: readonly string[];
}

const ROWS: readonly Row[] = [
  { name: 'constructor-write-keeps-param-type', caller: 'Construct#1', targets: ['Base.Save'] },
  {
    name: 'generic-constructor-write-keeps-param-type',
    caller: 'ConstructGeneric#1',
    targets: ['Base.Save'],
  },
  { name: 'call-result-write-keeps-param-type', caller: 'CallResult#1', targets: ['Base.Run'] },
  { name: 'alias-write-keeps-param-type', caller: 'Alias#2', targets: ['Base.Save'] },
  // Control: a declared local already kept its type before #4483.
  { name: 'local-write-keeps-declared-type', caller: 'Local#0', targets: ['Base.Save'] },
  // `var` declares the type of its initializer; a later write keeps it.
  { name: 'var-local-write-keeps-inferred-type', caller: 'LocalVar#0', targets: ['Base.Save'] },
  { name: 'field-write-keeps-field-type', caller: 'FieldWrite#0', targets: ['Base.Save'] },
  { name: 'block-write-keeps-var-type', caller: 'BlockVar#1', targets: ['Base.Save'] },
];

describe('C# assignment keeps the declared type (#4483)', () => {
  const result = useFixture('csharp-parameter-write', { [FILE]: SOURCE });

  it.each(ROWS)('$name', ({ caller, targets }) => {
    const callerId = `Method:${FILE}:App.${caller}`;
    const calls = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.rel.sourceId === callerId)
      .flatMap((edge) => {
        const match = /^Method:App\.cs:((?:Base|Derived|Gen)\.\w+)#0$/.exec(edge.rel.targetId);
        return match ? [match[1]!] : [];
      });
    expect(calls.sort()).toEqual(targets);
  });
});
