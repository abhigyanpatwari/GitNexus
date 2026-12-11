/**
 * C#: an assignment is a write, never a new declaration or a new type (#4483).
 *
 * C# cannot redeclare a parameter's name in the method body (CS0136), and a
 * variable keeps its declared type, so after `p = new Derived()` the compiler
 * still binds `p.Save()` against `Base`. The same holds for a `var` local
 * (typed by its initializer) and a field. `Derived` hides the nonvirtual
 * `Save` and `Run` with `new`, so running the code calls `Base.Save`: a row
 * that lets the assignment type the variable emits `Derived.*`.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getRelationships,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
} from './helpers.js';
import { cleanupTempDirSync } from '../../helpers/test-db.js';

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
  let result: PipelineResult | undefined;

  beforeAll(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-cs-param-write-'));
    try {
      writeFixtureRepo(dir, { [FILE]: SOURCE });
      result = await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true });
    } finally {
      cleanupTempDirSync(dir);
    }
  }, 120000);

  function methodTargets(caller: string): string[] {
    if (result === undefined) throw new Error('pipeline did not run');
    const callerId = `Method:${FILE}:App.${caller}`;
    expect(result.graph.getNode(callerId)).toBeDefined();
    return [
      ...new Set(
        getRelationships(result, 'CALLS')
          .filter((edge) => edge.rel.sourceId === callerId)
          .map((edge) => /^Method:App\.cs:((?:Base|Derived|Gen)\.\w+)#0$/.exec(edge.rel.targetId))
          .filter((match): match is RegExpExecArray => match !== null)
          .map((match) => match[1]!),
      ),
    ].sort();
  }

  for (const row of ROWS) {
    it(`${row.caller}: ${row.name}`, () => {
      expect(methodTargets(row.caller)).toEqual(row.targets);
    });
  }
});
