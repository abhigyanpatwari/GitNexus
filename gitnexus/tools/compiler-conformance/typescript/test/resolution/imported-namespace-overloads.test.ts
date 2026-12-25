import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { runPipelineFromRepo, writeFixtureRepo } from '../../../support/fixtures.js';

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
