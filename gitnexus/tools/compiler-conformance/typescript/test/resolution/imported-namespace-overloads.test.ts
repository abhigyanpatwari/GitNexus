import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { runPipelineFromRepo, writeFixtureRepo } from '../../../support/fixtures.js';
import { compareProject } from '../../check.mjs';

it('uses literal bounds from the caller to select imported generic overloads', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-literal-bounds-'));
  try {
    writeFixtureRepo(root, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          strict: true,
          noEmit: true,
          types: [],
          rootDir: '.',
        },
      }),
      'factory.ts': `export class Textual { read() { return 'text' as const; } }
export class Numeric { read() { return 'number' as const; } }
export class Flag { read() { return 'flag' as const; } }
export class Wide { read() { return 'wide' as const; } }
export class Other { read() { return 'other' as const; } }
export function pick<U extends string>(key: number): Textual;
export function pick<U extends number>(key: number): Numeric;
export function pick<U extends boolean>(key: number): Flag;
export function pick<U extends bigint>(key: number): Wide;
export function pick<U>(key: number): Other;
export function pick(key: number): Textual | Numeric | Flag | Wide | Other { throw key; }`,
      'entry.ts': `import * as api from './factory.js';
import { pick } from './factory.js';
class Other { read() {} }
export function word<T extends 'a'>(): 'text' { return pick<T>(1).read(); }
export function words<T extends ('a|b' | 'c')>(): 'text' { return api.pick<T>(1).read(); }
export function numbers<T extends -1 | 2>(): 'number' { return pick<T>(1).read(); }
export function flag<T extends false>(): 'flag' { return api.pick<T>(1).read(); }
export function big<T extends -1n | 2n>(): 'wide' { return pick<T>(1).read(); }
export function mixed<T extends 'a' | 1>(): 'other' { return api.pick<T>(1).read(); }
export function broad<T extends unknown>(): 'other' { return pick<T>(1).read(); }
export function primitive<T extends number>(): 'number' { return api.pick<T>(1).read(); }`,
    });
    const { counts } = await compareProject(root);
    assert.equal(counts.CALLS, 16);
    assert.equal(counts.IMPORTS, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('selects imported overloads through a namespace and keeps their return owners on replay', async () => {
  await assertCachedCalls(
    {
      'factory.ts': `class Text { run() {} }
class Numeric { run() {} }
export function select(key: string): Text;
export function select(key: number): Numeric;
export function select(key: string | number) {
  return typeof key === 'string' ? new Text() : new Numeric();
}
export const create = (key: string): Text => new Text();`,
      'bridge.ts': "export * as group from './factory.js';",
      'named.ts': `import { group as lib } from './bridge.js';
export function fromNamed() { return lib.select(...[3] as const).run(); }`,
      'nested.ts': `import * as api from './bridge.js';
export function fromNested() { return api.group.select(...[3] as const).run(); }
export function badNested() { return api.group.select(...[false] as const).run(); }`,
      'barrel.ts': "export { select as pick } from './factory.js';",
      'app.ts': `import * as lib from './factory.js';
import * as api from './barrel.js';
class Numeric { run() {} }
class Local { select(id: number): Numeric { return new Numeric(); } }
export function text() { return lib.select('ok').run(); }
export function number(select: number) { return lib.select(3).run(); }
export function alias(pick: unknown) { return api.pick(...[3] as const).run(); }
export function saved() { const value = api.pick(3); return value.run(); }
export function arrow() { const value = lib.create('ok'); return value.run(); }
export function shadow(lib: Local) { return lib.select(3).run(); }
export function invalid() {
  lib.select(false).run();
  api.pick().run();
  const value = lib.select(...[false] as const);
  value.run();
  lib.create(3).run();
}`,
    },
    [
      'Function:named.ts:fromNamed -> Function:factory.ts:select',
      'Function:named.ts:fromNamed -> Method:factory.ts:Numeric.run#0',
      'Function:nested.ts:fromNested -> Function:factory.ts:select',
      'Function:nested.ts:fromNested -> Method:factory.ts:Numeric.run#0',
      'Function:app.ts:text -> Function:factory.ts:select',
      'Function:app.ts:text -> Method:factory.ts:Text.run#0',
      'Function:app.ts:number -> Function:factory.ts:select',
      'Function:app.ts:number -> Method:factory.ts:Numeric.run#0',
      'Function:app.ts:alias -> Function:factory.ts:select',
      'Function:app.ts:alias -> Method:factory.ts:Numeric.run#0',
      'Function:app.ts:saved -> Function:factory.ts:select',
      'Function:app.ts:saved -> Method:factory.ts:Numeric.run#0',
      'Function:app.ts:arrow -> Function:factory.ts:create',
      'Function:app.ts:arrow -> Method:factory.ts:Text.run#0',
      'Function:app.ts:shadow -> Method:app.ts:Local.select#1',
      'Function:app.ts:shadow -> Method:app.ts:Numeric.run#0',
      'Method:app.ts:Local.select#1 -> Class:app.ts:Numeric',
      'Function:factory.ts:select -> Class:factory.ts:Numeric',
      'Function:factory.ts:select -> Class:factory.ts:Text',
      'Function:factory.ts:create -> Class:factory.ts:Text',
    ],
  );
});

it('keeps JavaScript optional arguments and JSDoc results across namespace calls', async () => {
  await assertCachedCalls(
    {
      'service.js': `export class Task { run() {} }
/** @param {number} [n] @returns {Task} */
export function documented(n) { return new Task(); }
/** @returns {Task} */
export function optional(value) { return new Task(); }`,
      'app.ts': `import * as lib from './service.js';
class Task { run() {} }
export function first() { lib.documented().run(); }
export function second() { lib.optional().run(); }`,
    },
    [
      'Function:app.ts:first -> Function:service.js:documented',
      'Function:app.ts:second -> Function:service.js:optional',
      'Function:app.ts:first -> Method:service.js:Task.run#0',
      'Function:app.ts:second -> Method:service.js:Task.run#0',
      'Function:service.js:documented -> Class:service.js:Task',
      'Function:service.js:optional -> Class:service.js:Task',
    ],
  );
});

it('checks published aliases against the original signatures and rejects invalid arguments', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-namespace-signatures-'));
  try {
    writeFixtureRepo(root, {
      'source.ts': `export function read(key: string): number;
export function read(key: "x"): number;
export function read(key: number): number;
export function read(key: string | number) { return 1; }`,
      'public.ts': "export { read as find } from './source.js';",
      'app.ts': `import * as api from './public.js';
export function use(find: unknown) {
  api.find('x');
  api.find('y');
  api.find(...[3] as const);
  api.find(false);
}`,
    });
    const selected: string[] = [];
    await runPipelineFromRepo(root, () => {}, {
      workerPoolSize: 1,
      skipDerivedGraphPhases: true,
      onScopeResolved({ parsedFiles, referenceBindings }) {
        const app = parsedFiles.find((file) => file.filePath === 'app.ts');
        assert.ok(app);
        for (const site of app.referenceSites) {
          if (site.kind !== 'call') continue;
          const binding = referenceBindings.get(site);
          assert.ok(binding);
          selected.push(
            binding.status === 'resolved' ? binding.targetDefIds.join(',') : binding.status,
          );
        }
      },
    });
    assert.deepEqual(selected, [
      'def:source.ts#2:7:Function:read',
      'def:source.ts#1:7:Function:read',
      'def:source.ts#3:7:Function:read',
      'blocked',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const strictNullChecks of [true, false]) {
  it(`checks nullish generic constraints with strictNullChecks=${strictNullChecks}`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-nullish-bounds-'));
    try {
      writeFixtureRepo(root, {
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            strict: true,
            strictNullChecks,
            noEmit: true,
            types: [],
            rootDir: '.',
          },
        }),
        'factory.ts': `export class A { run() { return 'A' as const; } }
export class B { run() { return 'B' as const; } }
export function choose<T extends null>(x: number): A;
export function choose<T>(x: number): B;
export function choose(x: number): A | B { throw x; }
export function absent<T extends undefined>(x: number): A;
export function absent<T>(x: number): B;
export function absent(x: number): A | B { throw x; }`,
        'app.ts': `import { choose as pick } from './factory.js';
import * as api from './factory.js';
class A { run() {} }
class B { run() {} }
export function numeric() { return pick<number>(1).run(); }
export function other() { return api.absent<number>(1).run(); }
export function exact() { return pick<null>(1).run(); }
export function empty() { return api.absent<undefined>(1).run(); }
export function nullable() { return pick<undefined>(1).run(); }
export function optional() { return api.absent<null>(1).run(); }`,
      });
      const { counts } = await compareProject(root);
      assert.equal(counts.CALLS, 12);
      assert.equal(counts.IMPORTS, 2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

it('resolves overloaded instance results in the namespace of the declared receiver', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-namespace-receiver-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'lib.ts': `export class First { read() { return 1; } }
export class Second { read() { return 2; } }
export class Group {
  get(): First { throw 1; }
  pick(x: string): Second;
  pick(x: number): First;
  pick(x: string | number): First | Second { throw 1; }
}
export { Group as Alias };`,
    'app.ts': `import * as lib from './lib.js';
import { Group as LocalGroup } from './lib.js';
class First { read() { return 3; } }
class Group { pick(x: number): First { throw 1; } }
export function plain(v: lib.Group) { return v.get().read(); }
export function number(v: lib.Group) { return v.pick(5).read(); }
export function text(v: lib.Group) { return v.pick('s').read(); }
export function saved(v: lib.Group) { const a = v.pick(5); return a.read(); }
export function alias(v: lib.Alias) { return v.pick('s').read(); }
export function local(v: Group) { return v.pick(5).read(); }
export function named(v: LocalGroup) { return v.pick(5).read(); }
export function shadows(v: lib.Group, lib: Group) { return v.pick(5).read(); }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 16);
  assert.equal(counts.USES, 15);
  assert.equal(counts.IMPORTS, 2);
});
