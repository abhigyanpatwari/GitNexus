import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadParseCache, saveParseCache } from '../../../../../dist/storage/parse-cache.js';
import { runtimeParseIdentity } from '../../../bundled-worker.mjs';
import { relationshipSite } from '../../../compare.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { writeFixtureRepo } from '../../../support/fixtures.js';
import { compareProject } from '../../check.mjs';
import { compilerReport } from '../../compiler-report.mjs';

function project(t: TestContext, files: Record<string, string>) {
  const temp = mkdtempSync(path.join(tmpdir(), 'gitnexus-contextual-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'repo');
  writeFixtureRepo(root, {
    ...files,
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        strict: true,
        types: [],
        lib: ['ES2022'],
      },
    }),
  });
  return { root, storage: path.join(temp, 'cache') };
}

function contract(model = 'Semantic') {
  return {
    'model.ts': `export interface Methods { lookupAllByOwner(owner: string, name: string): string[] }
export interface Fields { lookupAllByOwner(owner: string, name: string): string[] }
export interface Imports { edgesAt(id: string): string[] }
export interface Semantic { methods: Methods; fields: Fields }
export interface Indexes { imports: Imports }
export interface Swapped { methods: Fields; fields: Methods }`,
    'hooks.ts': `import type { ${model}, Indexes } from './model.js';
export interface Hooks {
  readonly pick?: (owner: string, model: Semantic) => string[];
  readonly post?: (file: string, indexes: Indexes) => string[];
}
export type Reader = (id: string, input: Semantic) => string[];
export interface Visitors {
  at(this: void, key: string, input: Semantic): string[];
  each: (input: Semantic) => string[];
  rest: (label: string, ...items: Semantic[]) => string[];
}`,
  };
}

test('contextually typed parameters retain the signature module and slot after replay', async (t) => {
  const { root, storage } = project(t, {
    ...contract(),
    'app.ts': `import type { Hooks as Resolver, Reader as Handler, Visitors } from './hooks.js';
import type { Semantic as Explicit } from './model.js';
interface Wrong { lookupAllByOwner(owner: string, name: string): string[]; edgesAt(id: string): string[] }
interface Semantic { methods: Wrong; fields: Wrong }
interface Indexes { imports: Wrong }
export const direct: Resolver['pick'] = (id, model) => model.methods.lookupAllByOwner(id, 'go');
export const indexed: NonNullable<Resolver['pick']> = (id, model) => [
  ...model.methods.lookupAllByOwner(id, 'go'),
  ...model.fields.lookupAllByOwner(id, 'go'),
];
export const hooks: Resolver = {
  post(id, indexes) { return indexes.imports.edgesAt(id); },
  pick: (id, model) => model.fields.lookupAllByOwner(id, 'go'),
};
export function explicit(id: string, model: Explicit) {
  return model.methods.lookupAllByOwner(id, 'go');
}
export const shadow: Resolver['pick'] = (id, model) => {
  function nested(model: Semantic) { return model.fields.lookupAllByOwner(id, 'go'); }
  return model.methods.lookupAllByOwner(id, 'go');
};
export const alias: Handler = (id, value) => value.fields.lookupAllByOwner(id, 'alias');
export const expr: Resolver['pick'] = function (id, value) { return value.methods.lookupAllByOwner(id, 'go') };
export const visitors: Visitors = {
  at(key: string, value) { return value.fields.lookupAllByOwner(key, 'at'); },
  each: v => v.methods.lookupAllByOwner('id', 'each'),
  rest: (key, ...rest) => [],
};`,
    'negatives.ts': `import type { Hooks } from './hooks.js';
interface Wrong { lookupAllByOwner(owner: string, name: string): number[] }
interface Local { methods: Wrong }
type NonNullable<T> = (key: string, model: Local) => number[];
export const custom: NonNullable<Hooks['pick']> = (key, model) => model.methods.lookupAllByOwner(key, 'value');
export const opaque: Hooks['pick'] = (key, model: any) => model.methods.lookupAllByOwner(key, 'value');
export function dynamic(model: any) { return model.methods.lookupAllByOwner('id', 'value'); }
interface T { methods: Wrong; bind(receiver: unknown): unknown }
type Wrapper<T> = (key:string, model: T) => unknown;
export const generic: Wrapper<any> = (id, m) => m.methods.lookupAllByOwner(id, 'none');
export function genericContext() {
  type NonNullable<T> = (handler: T) => unknown;
  const accept: NonNullable<Hooks['pick']> = handler => handler?.bind(undefined);
  return accept;
}
interface Callable { (payload: string): string; trim?(): number }
interface WriteOnly { set action(handler: Callable) }
export const viaSetter: WriteOnly['action'] = payload => payload.trim();
interface Service { bind(receiver: unknown): unknown }
interface Setter { slot: (value: Service) => void }
export const setter: Setter = {
  get slot(): (value: Service) => void { return () => {}; },
  set slot(value) { value.bind(null); }
};`,
  });
  const identity = await runtimeParseIdentity();
  const cache = await loadParseCache(storage, identity, storage);
  const cold = await compareProject(root, { workerPoolSize: 1, parseCache: cache });
  assert.equal(cold.pipeline.usedWorkerPool, true);
  assert.equal(cold.counts.CALLS, 13);
  await saveParseCache(storage, cache);
  const replay = await loadParseCache(storage, identity, storage);
  const warm = await compareProject(root, { workerPoolSize: 1, parseCache: replay });
  assert.equal(warm.pipeline.usedWorkerPool, false);
  assert.equal(warm.pipeline.parseCacheHitFileCount, 4);
  assert.deepEqual(warm.counts, cold.counts);

  // Only the signature's import changes. Reused callers must follow the new declaration.
  writeFixtureRepo(root, { 'hooks.ts': contract('Swapped as Semantic')['hooks.ts'] });
  const changed = await compareProject(root, {
    workerPoolSize: 1,
    parseCache: await loadParseCache(storage, identity, storage),
  });
  assert.equal(changed.pipeline.parseCacheHitFileCount, 3);
  assert.equal(changed.counts.CALLS, 13);
});

test('an array callback closes over the contextual parameter of its enclosing function', async (t) => {
  const files = {
    ...contract(),
    'app.ts': `import type { Hooks as Resolver } from './hooks.js';
export const mapped: Resolver['pick'] = (id, model) => [id].flatMap(key => model.methods.lookupAllByOwner(key, 'go'));`,
  };
  const { root } = project(t, files);
  const { publishedCalls } = compilerReport(root);
  const at = { file: 'app.ts', start: '2:75', end: '2:116' };
  // The compiler reports the anonymous body. The named enclosing function owns the public edge.
  assert.deepEqual(publishedCalls, [
    { ...at, status: 'resolved', target: 'model.ts#1:27', caller: 'app.ts#2:68', member: true },
  ]);
  await assertCachedCalls(
    files,
    ['Function:app.ts:mapped -> Method:model.ts:Methods.lookupAllByOwner#2'],
    ({ graph }) => {
      const [edge] = graph.iterRelationshipsByType('CALLS');
      assert.deepEqual(relationshipSite('CALLS', edge, 'app.ts'), at);
    },
  );
});

test('missing callback or parameter imports never select same-name decoys', async () => {
  await assertCachedCalls(
    {
      'app.ts': `import type { Hooks } from './hook.js';
import type { Missing } from './never.js';
interface Model { run(): void }
export const missingType: Hooks['use'] = value => value.run();
export const missingHook: Missing['use'] = value => value.run();`,
      'hook.ts': `import type { Model } from './unavailable.js';
export interface Hooks { use?: (x: Model) => void }`,
      'decoy.ts': `export interface Model { run(): void }
export interface Missing { use?: (value: Model) => void }`,
    },
    [],
  );
});
