import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { writeFixtureRepo } from '../../../support/fixtures.js';
import { compareProject } from '../../check.mjs';
import { compilerReport } from '../../compiler-report.mjs';

function compareConstructors(t: TestContext, files: Record<string, string>) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-super-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        target: 'ES2022',
        allowJs: true,
        checkJs: true,
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    ...files,
  });
  return compareProject(root, { workerPoolSize: 1 });
}

for (const file of ['entry.js', 'entry.ts']) {
  it('follows super() through named and namespace aliases in ' + file, async (t) => {
    const base = file.replace('entry', 'base');
    const { counts } = await compareConstructors(t, {
      [base]: 'export class Base { constructor(n = 1) { this.draw(); } draw() {} }',
      [file]: `import * as api from './base.js';
import { Base as Parent } from './base.js';
class Base { constructor() {} }
class Child extends Parent { constructor() { super(1); super.draw(); } }
class Forward extends api.Base {}
class Leaf extends Forward { constructor() { { super(2); } } }
class Blank {}
class Implicit extends Blank { constructor() { super() } }
export function use() { return new Child() }`,
    });
    assert.equal(counts.CALLS, 5);
    assert.equal(counts.IMPORTS, 2);
    assert.equal(counts.EXTENDS, 4);
  });

  it('distinguishes super() from constructor properties on replay in ' + file, async () => {
    const method = 'Method:' + file + ':';
    const call = (from: string, to: string) => method + from + '#0 -> ' + method + to;
    await assertCachedCalls(
      {
        [file]: `class Parent { constructor() {} }
class Plain extends Parent { constructor(){ super() } run(){ super.constructor() } }
class Layer extends Parent { ['constructor']() {} }
class Child extends Layer { constructor(){ super() } run(){ super.constructor() } }
class Decoy { ['constructor']() {} }
class OnlyMethod extends Decoy { constructor(){ super() } run(){ super.constructor() } }
class Quoted { 'constructor'() {} }
class Real extends Quoted { constructor(){ super() } }
class Both { constructor() {} ['constructor']() {} }
class Mixed extends Both { constructor(){ super() } run(){ super['constructor']() } }
class Static { static ['constructor']() {} }
class Last extends Static { constructor(){ super() } static run(){ super.constructor() } }
class Outer extends Parent { nest() { return class extends (class { constructor(){} }) { constructor() { super() } } } }`,
      },
      [
        call('Plain.constructor', 'Parent.constructor#0'),
        call('Child.constructor', 'Parent.constructor#0'),
        call('Child.run', 'Layer.constructor#0'),
        call('OnlyMethod.run', 'Decoy.constructor#0'),
        call('Real.constructor', 'Quoted.constructor#0'),
        call('Mixed.constructor', 'Both.constructor#0@9:13'),
        call('Mixed.run', 'Both.constructor#0@9:30'),
        call('Last.run', 'Static.constructor#0'),
      ],
      ({ graph }) => assert.deepEqual([...graph.iterRelationshipsByType('METHOD_OVERRIDES')], []),
    );
  });
}

it('selects the exact protected constructor overload through an implicit base', async (t) => {
  const { counts } = await compareConstructors(t, {
    'base.ts': `abstract class Root {
  protected constructor(v: number);
  protected constructor(v: string);
  protected constructor(v: string | number) {}
}
export abstract class Middle extends Root {}`,
    'entry.ts': `import * as api from './base.js';
class Root { constructor() {} }
class First extends api.Middle { constructor(){ super(1) } }
class Second extends api.Middle { constructor(){ super('a') } }`,
  });
  assert.equal(counts.CALLS, 2);
  assert.equal(counts.EXTENDS, 3);
});

it('rejects invalid arguments, inaccessible constructors and non-constructor calls to super', async () => {
  await assertCachedCalls(
    {
      'wrong.ts': `class Root { constructor(n: number) {} }
class Valid extends Root { constructor(n: number) { super(n) } }
class Bad extends Root { constructor() { super('s') } }
class Missing extends Root { constructor() { super() } }
class Hidden { private constructor() {} }
class Closed extends Hidden { constructor() { super() } }
class Wrong extends Root { method() { super(1) } }
class Box<T> { constructor(value: T) {} }
class Middle<U> extends Box<U> {}
class Good extends Middle<number> { constructor() { super(3) } }
class BadBox extends Middle<number> { constructor() { super('s') } }
class Nested extends Root { constructor(){ const fn = () => super(5); fn() } }
class Exact extends Box<"yes"> { constructor() { super("yes") } }
class Reject extends Box<"yes"> { constructor() { super("no") } }`,
    },
    [
      'Method:wrong.ts:Valid.constructor#1 -> Method:wrong.ts:Root.constructor#1',
      'Method:wrong.ts:Good.constructor#0 -> Method:wrong.ts:Box.constructor#1',
      'Method:wrong.ts:Exact.constructor#0 -> Method:wrong.ts:Box.constructor#1',
      'Method:wrong.ts:Nested.constructor#0 -> Function:wrong.ts:Nested.constructor.fn@11:43',
    ],
    ({ usedWorkerPool, repoPath }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'wrong.ts:11:60 TS2345',
          'wrong.ts:12:28 TS2377',
          'wrong.ts:12:60 TS2337',
          'wrong.ts:14:56 TS2345',
          'wrong.ts:3:47 TS2345',
          'wrong.ts:4:45 TS2554',
          'wrong.ts:6:21 TS2675',
          'wrong.ts:7:38 TS2337',
        ]);
    },
  );
});

for (const file of ['override.js', 'override.ts']) {
  it('preserves real override relationships on both receiver sides in ' + file, async (t) => {
    const { counts } = await compareConstructors(t, {
      [file]: `class Root { constructor() {} work() {} static ['constructor'](){} }
class Child extends Root { constructor() { super() } work() {} static ['constructor']() {} }
class Other extends Child {}
class Another extends Child { constructor() {super()} static run(){super.constructor()} }
class Plain { ['constructor']() {} }
class Next extends Plain { ['constructor']() {} }`,
    });
    assert.equal(counts.CALLS, 3);
    assert.equal(counts.METHOD_OVERRIDES, 7);
  });
}

it('requires an ordinary method to satisfy a constructor property contract on replay', async () => {
  await assertCachedCalls(
    {
      'entry.ts': `interface Ordinary { constructor(): number }
class Root implements Ordinary { ['constructor']() { return 1 } }
class Leaf extends Root implements Ordinary { constructor() { super() } }
class Grandpa { constructor() {} }
class Derived extends Grandpa implements Ordinary { constructor() { super() } ['constructor']() { return 2 } }`,
    },
    ['Method:entry.ts:Derived.constructor#0@5:52 -> Method:entry.ts:Grandpa.constructor#0'],
    ({ graph, repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) compilerReport(repoPath);
      assert.deepEqual([...graph.iterRelationshipsByType('METHOD_OVERRIDES')], []);
      const implemented = Array.from(
        graph.iterRelationshipsByType('METHOD_IMPLEMENTS'),
        (edge) => edge.sourceId + ' -> ' + edge.targetId,
      ).sort();
      assert.deepEqual(implemented, [
        'Method:entry.ts:Derived.constructor#0@5:78 -> Method:entry.ts:Ordinary.constructor#0',
        'Method:entry.ts:Root.constructor#0 -> Method:entry.ts:Ordinary.constructor#0',
      ]);
    },
  );
});
