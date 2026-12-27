import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { writeFixtureRepo } from '../../../support/fixtures.js';
import { compareProject } from '../../check.mjs';

it('keeps qualified value lookup across an import, a namespace and a shadowing parameter', async () => {
  await assertCachedCalls(
    {
      'models.ts': `export class User<T> {}
export namespace Nested { export class User {} }`,
      'app.ts': `import * as ns from './models.js';
class User {}
export function explicit() { new ns.User<string>(); }
export function nested() { new ns.Nested.User(); }
export function own() { new User(); }
export function shadow(ns: any) { new ns.User(); }
export function dynamic(runtime: any) { new runtime.User(); }`,
    },
    [
      'Function:app.ts:explicit -> Class:models.ts:User',
      'Function:app.ts:nested -> Class:models.ts:Nested.User',
      'Function:app.ts:own -> Class:app.ts:User',
    ],
  );
});

it('retains the selected method result after qualified constructions and fluent calls', async () => {
  const group = 'Class:models.ts:Group';
  const pick = 'Method:models.ts:Group.pick#1';
  const read = 'Method:models.ts:Numeric.read#0';
  const calls = (name: string, ...targets: string[]) =>
    targets.map((target) => 'Function:app.ts:' + name + ' -> ' + target);
  await assertCachedCalls(
    {
      'models.ts': `export class Numeric {
  read() { return 0; }
  next(): Textual { throw 1; }
}
export class Textual { read() { return 'a'; } }
export class Group {
  current() { return this; }
  plain(): Numeric { throw 1; }
  pick(x: number): Numeric;
  pick(x: string): Textual;
  pick(x: string | number): Numeric | Textual { throw x; }
}
export { Group as Alias };`,
      'app.ts': `import * as api from './models.js';
class Numeric { read() { return 1; } }
class Group { pick(x: number): Numeric { throw x; } }
export function typed<Group>() { return new api.Group().pick(5).read(); }
export function alias() { return new api.Alias().pick('a').read(); }
export function chain() { return new api.Group().current().pick(2).read(); }
export function simple() { return new api.Group().plain().read(); }
export function deep() { return new api.Group().plain().next().read(); }
export function local() { return new Group().pick(0).read(); }
export function shadow<Group>(api: any) { return new api.Group().pick(0).read(); }`,
    },
    [
      ...calls('typed', group, pick, read),
      ...calls('alias', group, pick, 'Method:models.ts:Textual.read#0'),
      ...calls('chain', group, 'Method:models.ts:Group.current#0', pick, read),
      ...calls('simple', group, 'Method:models.ts:Group.plain#0', read),
      ...calls(
        'deep',
        group,
        'Method:models.ts:Group.plain#0',
        'Method:models.ts:Numeric.next#0',
        'Method:models.ts:Textual.read#0',
      ),
      ...calls(
        'local',
        'Class:app.ts:Group',
        'Method:app.ts:Group.pick#1',
        'Method:app.ts:Numeric.read#0',
      ),
    ],
  );
});

it('resolves the constructed owner through checked namespaces and literal aliases', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-constructed-owner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'lib.ts': `export class Correct { read() { return 1; } }
export class Group { plain(): Correct { throw 1; } }`,
    'app.ts': `import * as api from './lib.js';
class Decoy { read() { return 2; } }
class Group {
  current(): this { return this; }
  plain(): Decoy { throw 1; }
}
class Child extends Group {}
const lib = { Group: Child };
export function literal() { return new lib.Group().current().plain().read(); }
export function checked() { return new (api satisfies typeof api).Group().plain().read(); }
export function cast() { return new (api as typeof api).Group().plain().read(); }
export function asserted() { return new api!.Group().plain().read(); }
export function either(x: boolean) { return new (x ? api : api).Group().plain().read(); }
export function logical(x: boolean) { return new (x && api || api).Group().plain().read(); }
export function erased() { return new (api as any).Group().plain().read(); }
export function saved() { const c = new (api as typeof api).Group(); return c.plain().read(); }
export function opaque() { const c = new (api as any).Group(); return c.plain().read(); }
export function runtime(api: any) { return new api.Group().plain().read(); }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 22);
  assert.equal(counts.EXTENDS, 1);
});

it('rejects chains on inaccessible and inapplicable qualified constructors', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Entry { read() { return 1; } }
export class Locked { private constructor() {} plain(): Entry { throw 1; } }
export abstract class Abstract { plain(): Entry { throw 1; } }
export class Required { constructor(n: string) {} plain(): Entry { throw 1; } }
export { Required as Open };`,
      'app.ts': `import * as api from './lib.js';
export function hidden() { return new api.Locked().plain().read(); }
export function abstracted() { return new api.Abstract().plain().read(); }
export function missing() { return new api.Required().plain().read(); }
export function visible() { return new api.Open('ok').plain().read(); }`,
    },
    [
      'Function:app.ts:visible -> Class:lib.ts:Required',
      'Function:app.ts:visible -> Method:lib.ts:Required.plain#0',
      'Function:app.ts:visible -> Method:lib.ts:Entry.read#0',
    ],
  );
});
