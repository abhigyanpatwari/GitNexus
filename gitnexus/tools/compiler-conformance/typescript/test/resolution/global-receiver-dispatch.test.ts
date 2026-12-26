import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isCallExpression,
  isFunctionDeclaration,
  isReturnStatement,
} from 'typescript/unstable/ast';
import { API } from 'typescript/unstable/sync';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { compareCodeUnits } from '../../../../../dist/lib/utils.js';
import { TransitionalScopeTree } from '../../../../../dist/storage/scope-index-store.js';
import {
  cleanupTempDirSync,
  describe,
  getRelationships,
  it,
  runPipelineFromRepo,
  useFixture,
  writeFixtureRepo,
  type PipelineResult,
} from '../../../support/fixtures.js';

const options = { skipDerivedGraphPhases: true, workerPoolSize: 1 };
const registry = `
function userAll() {}
function userKeys() {}
function userGet() {}
const handlers = { all: userAll, keys: userKeys, get: userGet };
`;
const calls = `
  Promise.all([]);
  Object.keys({});
  Reflect.get({}, 'id');
`;

function dispatchTargets(result: PipelineResult, file: string) {
  return getRelationships(result, 'CALLS').filter(
    ({ sourceFilePath, rel }) => sourceFilePath === file && rel.reason === 'property-dispatch',
  );
}

function globalDispatch(result: PipelineResult, file: string) {
  return dispatchTargets(result, file)
    .map(({ source, target }) => `${source}->${target}`)
    .sort(compareCodeUnits);
}

describe('property dispatch on host objects', () => {
  const result = useFixture(
    'global-receivers',
    {
      'registry.ts': `${registry}
function onEvent() {}
export const actions = { foo: onEvent };
export { handlers };
export function inline() {
  const Promise = { all: userAll };
  const Object = { keys: userKeys };
  const Reflect = { get: userGet };
  ${calls}
}
`,
      'caller.ts': `
export function plain() { ${calls} }
export function shadow() {
  const Promise = { all: () => {} };
  Promise.all([]);
}
export function viaMemo() { memo.foo(); }
export function viaUseState() { useState.foo(); }
export function viaForEach() { forEach.foo(); }
`,
    },
    options,
  );

  it('filters unbound globals while retaining local shadows and ordinary receiver names', () => {
    assert.deepEqual(globalDispatch(result(), 'caller.ts'), [
      'shadow->userAll',
      'viaForEach->onEvent',
      'viaMemo->onEvent',
      'viaUseState->onEvent',
    ]);
  });
  it('preserves calls to all three locally defined objects', () => {
    assert.deepEqual(globalDispatch(result(), 'registry.ts'), [
      'inline->userAll',
      'inline->userGet',
      'inline->userKeys',
    ]);
  });
});

describe('standard collection receivers', () => {
  it('keeps local types, overrides and returned user values separate from the collection', async () => {
    const source = `
function add(value: string) { return value; }
function at(index: number) { return index; }
function get(key: string) { return key; }
export const handlers = { add, at, get };
export function typed(values: Set<string>) { values.add('one').add('two'); }
export function alias(values: Set<string>) { const ref = values; ref.add('x'); }
export function optional(values?: Set<string> | null) { values?.add('x'); }
export function pair(items: Map<string, number>) { items.get('x'); }
export function local() { const items: Set<string> = new Set(); items.add('x'); }
export function list(items: string[]) { items.at(0); }
export function applied(items: Array<string>) { items.at(0); }
export function nested(items: Set<string>[]) { items[0].add('x'); }
export function byIndex(items: Array<Set<string>>) { items[0].add('x'); }
export function readOnly(items: ReadonlyArray<string>) { items.at(0); }
export function readMap(items: ReadonlyMap<string, number>) { items.get('x'); }
export function lookup(items: Map<string, Set<string>>) { items.get('p')?.add('x'); }
export function readLookup(items: ReadonlyMap<string, Set<string>>) { items.get('p')?.add('x'); }
export function qualified(items: globalThis.Set<string>) { items.add('x'); }
export function arrays<Array>(items: string[]) { items.at(0); }
export function arrayShadow() {
  type Array<T> = { at: typeof at };
  const items: Array<string> = handlers;
  const standard: string[] = ['a'];
  items.at(0);
  standard.at(0);
}
export function returned(items: Map<string, typeof handlers>) { items.get('p')?.add('x'); }
export function generic<Set extends typeof handlers>(items: Set) { items.add('x'); }
export function valueShadow(items: Set<string>) { const Set = handlers; items.add('x'); }
export function shadowed() {
  type Set<T> = { add: typeof add };
  const items: Set<string> = handlers;
  items.add('x');
}
function custom(this: Set<string>, value: string) { return this; }
export function override(items: Set<string>) { items.add = custom; items.add('x'); }`;
    await assertCachedCalls(
      { 'app.ts': source },
      ['generic', 'returned', 'shadowed']
        .map((caller) => `Function:app.ts:${caller} -> Function:app.ts:add`)
        .concat(
          'Function:app.ts:arrayShadow -> Function:app.ts:at',
          'Function:app.ts:override -> Function:app.ts:custom',
        ),
    );
  });

  it('resolves collection aliases and type arguments at their declaring sites', async () => {
    await assertCachedCalls(
      {
        'lib.ts': `
export function add(value: string) { return value; }
export function get(key: string) { return key; }
export function at(index: number) { return index; }
export const handlers = { add, at, get };
export type Values<T> = Set<T>;
export type Words = Values<string>;
export type Table<K, V> = Map<K, V>;
export type Buckets = ReadonlyMap<string, Set<string>>;
export type List<T> = T[];
export type NamedList = readonly string[];
export type NamedTuple = readonly [string];
export type User = typeof handlers;
export namespace local {
  export type Set<T> = typeof handlers;
  export type User = Set<string>;
}`,
        'check.ts': `
import type { Values, Words, Table, Buckets, List, NamedList, NamedTuple, User, local } from './lib';
import { handlers } from './lib';
type Set<T> = typeof handlers;
type UserSet = Set<string>;
export function standard(items: Values<string>) { items.add('x'); }
export function indirect(items: Words) { items.add('x').add('y'); }
export function map(items: Table<string, number>) { items.get('x'); }
export function lookup(items: Buckets) { items.get('x')?.add('x'); }
export function list(items: List<number>) { items.at(0); }
export function named(items: NamedList) { items.at(0); }
export function tuple(items: NamedTuple) { items.at(0); }
export function pair(items: readonly [string, string]) { items.at(0); }
export function user(items: User) { items.add('x'); }
export function shadowed(items: UserSet) { items.add('x'); }
export function imported(items: local.User) { items.add('x'); }
export function fromTable(items: Table<string, Set<string>>) { items.get('x')?.add('x'); }`,
      },
      ['user', 'shadowed', 'imported', 'fromTable'].map(
        (caller) => `Function:check.ts:${caller} -> Function:lib.ts:add`,
      ),
    );
  });

  it('preserves caller types through identity and nullable aliases', async () => {
    await assertCachedCalls(
      {
        'lib.ts': `export function add(value: string) { return value; }
export const handlers = { add };
export type Id<T> = T;
export type Optional = Set<string> | null;
export type OptionalUser = typeof handlers | undefined;
export type Maybe<T> = T | null;
export type Shadow<Set> = Set;`,
        'check.ts': `import { handlers, type Id, type Optional, type OptionalUser, type Maybe, type Shadow } from './lib';
type Set<T> = typeof handlers;
export function actual(value: Id<globalThis.Set<string>>) { value.add('x'); }
export function nullable(value: Optional) { value?.add('x'); }
export function lifted(value: Maybe<globalThis.Set<string>>) { value?.add('x'); }
export function generic(value: Shadow<globalThis.Set<string>>) { value.add('x'); }
export function local(value: Id<Set<string>>) { value.add('x'); }
export function user(value: OptionalUser) { value?.add('x'); }
export function localMaybe(value: Maybe<Set<string>>) { value?.add('x'); }
export function localShadow(value: Shadow<Set<string>>) { value.add('x'); }`,
      },
      ['local', 'user', 'localMaybe', 'localShadow'].map(
        (caller) => `Function:check.ts:${caller} -> Function:lib.ts:add`,
      ),
    );
  });

  it('rejects a generic registration for mixed receivers but keeps explicit writes and shadows', async () => {
    await assertCachedCalls(
      {
        'lib.ts': `export function add(value:string) { return value; }
export const handlers = { add };
export type Mixed = Set<string> | typeof handlers;
export type WithNull = Set<string> | typeof handlers | null;`,
        'check.ts': `import { handlers, type Mixed, type WithNull } from './lib';
type Set<T> = typeof handlers;
export function direct(item: globalThis.Set<string>|typeof handlers) { item.add('x'); }
export function imported(item: Mixed) { item.add('x'); }
export function nullable(item: WithNull) { item?.add('x'); }
export function through(items: Map<string, Mixed>) { items.get('x')?.add('x'); }
export function map(items: Map<string, globalThis.Set<string> | typeof handlers>) { items.get('x')?.add('x'); }
export function local(item: Set<string> | typeof handlers) { item.add('x'); }
export function generic<Set extends typeof handlers>(item: Set | typeof handlers) { item.add('x'); }
function custom(value: string) { return value; }
export function override(item: Mixed) { item.add = custom; item.add('x'); }
export function localAlias(item:Set<string>) { item.add('x'); }
export function ifApp(item: Mixed) { if (!(item instanceof Set)) item.add('x'); }
export function ifHost(item: Mixed) { if (item instanceof Set) item.add('x'); }
export function guard(item: Mixed) { if(item instanceof Set) return; item.add('x'); }
export function branch(item: Mixed) { if('has' in item) return; item.add('x'); }
export function explicit(item: Mixed) { if (!(item instanceof globalThis.Set)) item.add('x'); }
export function ifDirect(item: globalThis.Set<string> | typeof handlers) { if (!(item instanceof Set)) item.add('x'); }
export function missing(item: Mixed) { if ('missing' in item) return; item.add('x'); }
export function fake(item: Mixed) { const Set = class Other {}; if (item instanceof Set) return; item.add('x'); }
export function directBranch(item: globalThis.Set<string> | typeof handlers) { if('has' in item) return; item.add('x'); }
export function inside(item: Mixed) { if (item instanceof globalThis.Set) item.add('x'); }
export function sameKey(item: Mixed) { if ('add' in item) item.add('x'); }
export function changed(item: Mixed, replacement: Mixed) { if (item instanceof Set) return; item = replacement; item.add('x'); }
export function nested(item: Mixed, other: Mixed) { if (item instanceof Set) return; { const item = other; item.add('x'); } }
export function fakeGlobal(item: Mixed) { const globalThis = { Set: class Other {} }; if(item instanceof globalThis.Set) return; item.add('x'); }
export function otherArgument(item: Mixed, second: Mixed) { if(item instanceof Set) return; second.add('x'); }`,
      },
      [
        'local',
        'generic',
        'localAlias',
        'ifApp',
        'guard',
        'branch',
        'explicit',
        'ifDirect',
        'directBranch',
      ]
        .map((caller) => `Function:check.ts:${caller} -> Function:lib.ts:add`)
        .concat('Function:check.ts:override -> Function:check.ts:custom'),
    );
  });

  it('requires a declared collection key before ruling out a receiver', async () => {
    await assertCachedCalls(
      {
        'lib.ts': `export function add(value: string) { return value; }
export function get(value: string) { return value; }
export function has(value: string) { return !!value; }
export const handlers = { add, get, has };
export type Both = Set<string> | typeof handlers;
export type Lookup = Map<string, string> | typeof handlers;
export type Frozen = ReadonlySet<string> | typeof handlers;`,
        'check.ts': `import type { Both, Lookup, Frozen } from './lib';
export function size(item: Both) { if ('size' in item) return; item.add('x'); }
export function stable(item: Both) { if ('clear' in item) return; item.add('x'); }
export function readonlySize(item: Frozen) { if ('size' in item) return; item.has('x'); }
export function readonlyMutable(item: Frozen) { if ('clear' in item) return; item.has('x'); }
export function recentSet(item: Both) { if ('union' in item) return; item.add('x'); }
export function recentMap(item: Lookup) { if ('getOrInsert' in item) return; item.get('x'); }
// The remaining branches have type never. No application call is possible.
export function shared(item: Both) { if ('add' in item) return; item.add('x'); }
export function ctor(item: Both) { if ('constructor' in item) return; item.add('x'); }`,
      },
      [
        'Function:check.ts:size -> Function:lib.ts:add',
        'Function:check.ts:stable -> Function:lib.ts:add',
        'Function:check.ts:readonlySize -> Function:lib.ts:has',
      ],
    );
  });

  it('uses JSDoc collection annotations without suppressing an application object', async () => {
    await assertCachedCalls(
      {
        'app.js': `
function add(value) { return value; }
function get(key) { return key; }
function at(index) { return index; }
export const events = { add, get, at };
/** @param {Set<string>} items */
export function docs(items) { return items.add('x'); }
/** @param {Map<string, number>} items */
export function keys(items) { return items.get('x'); }
/** @param {string[]} items */
export function list(items) { return items.at(0); }
/** @param {typeof events} items */
export function user(items) { return items.add('x'); }`,
      },
      ['Function:app.js:user -> Function:app.js:add'],
    );
  });
});

const force = { 'tsconfig.json': '{"compilerOptions":{"allowJs":true,"moduleDetection":"force"}}' };
const nodeNext = {
  'tsconfig.json': '{"compilerOptions":{"module":"nodenext","moduleDetection":"auto"}}',
};
const esm = { 'package.json': '{"name":"app","type":"module"}' };
const commonjs = { 'package.json': '{"name":"app","type":"commonjs"}' };

function moduleFixture(
  ext: string,
  kind: 'esm' | 'commonjs' | 'implicit',
  config: Record<string, string> = {},
) {
  const cjs = kind === 'commonjs';
  const marker = cjs ? 'module.exports = {};' : kind === 'esm' ? 'export {};' : '';
  return {
    ...config,
    [`local.${ext}`]: `const Promise = class {}; const Object = class {}; const Reflect = class {};\n${marker}`,
    [`registry.${ext}`]:
      registry + (cjs ? 'module.exports = { handlers };' : 'export { handlers };'),
    // The control call proves that the same key still dispatches in this file.
    [`caller.${ext}`]: `function run() { ${calls} }
function control(other) { other.all([]); }
${cjs ? 'module.exports = { run, control };' : 'export { run, control };'}`,
  };
}

function scriptFixture(ext: string, config: Record<string, string> = {}) {
  return {
    ...config,
    [`registry.${ext}`]: `
function userGet(target, key) {}
function userAll(values) {}
var Reflect = { get: userGet };
var Promise = { all: userAll };
`,
    [`caller.${ext}`]: `
function useAll() { return Promise.all([]); }
function useGet() { return Reflect.get({}, 'id'); }
`,
  };
}

async function runUnderScopeSeal(files: Record<string, string>, caller: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-global-seal-'));
  const repo = path.join(root, 'repo');
  const previous = process.env.GITNEXUS_DISK_SCOPE_INDEX;
  try {
    writeFixtureRepo(repo, files);
    process.env.GITNEXUS_DISK_SCOPE_INDEX = '1';
    let sealed = false;
    const result = await runPipelineFromRepo(repo, () => {}, {
      ...options,
      parsedFileStorePath: path.join(root, 'store'),
      onScopeResolved({ indexes: { scopeTree } }) {
        if (scopeTree instanceof TransitionalScopeTree && scopeTree.sealed) sealed = true;
      },
    });
    assert.ok(sealed, 'expected a sealed disk-backed scope tree');
    return globalDispatch(result, caller);
  } finally {
    if (previous === undefined) delete process.env.GITNEXUS_DISK_SCOPE_INDEX;
    else process.env.GITNEXUS_DISK_SCOPE_INDEX = previous;
    cleanupTempDirSync(root);
  }
}

const moduleCalls = ['control->userAll'];
const scriptCalls = ['useAll->userAll', 'useGet->userGet'];
const projects = [
  ['ES module in JavaScript', 'js', moduleFixture('js', 'esm'), moduleCalls],
  ['ES module in TypeScript', 'ts', moduleFixture('ts', 'esm'), moduleCalls],
  ['CommonJS assignment', 'js', moduleFixture('js', 'commonjs'), moduleCalls],
  ['ES module extension', 'mjs', moduleFixture('mjs', 'implicit'), moduleCalls],
  ['ES module package', 'js', moduleFixture('js', 'implicit', esm), moduleCalls, true],
  ['forced JavaScript module', 'js', moduleFixture('js', 'implicit', force), moduleCalls, true],
  ['forced TypeScript module', 'ts', moduleFixture('ts', 'implicit', force), moduleCalls, true],
  [
    'NodeNext ES module',
    'ts',
    moduleFixture('ts', 'implicit', { ...esm, ...nodeNext }),
    moduleCalls,
  ],
  ['classic script', 'js', scriptFixture('js'), scriptCalls, true],
  ['script in a CommonJS package', 'js', scriptFixture('js', commonjs), scriptCalls],
  ['NodeNext script', 'js', scriptFixture('js', { ...commonjs, ...nodeNext }), scriptCalls],
  [
    'legacy script',
    'ts',
    scriptFixture('ts', {
      'tsconfig.json': '{"compilerOptions":{"module":"nodenext","moduleDetection":"legacy"}}',
    }),
    scriptCalls,
  ],
] as const;

for (const [name, ext, files, expected, checkDisk] of projects) {
  describe(`cross-file receiver declarations in ${name}`, () => {
    const caller = `caller.${ext}`;
    const result = useFixture('global-declarations', files, options);
    it('only dispatches through names visible to the caller', () => {
      assert.deepEqual(globalDispatch(result(), caller), expected);
    });
    if (checkDisk) {
      it('preserves visibility after sealing the scope tree', async () => {
        assert.deepEqual(await runUnderScopeSeal(files, caller), expected);
      });
    }
  });
}

/** Read the function selected at each call, excluding standard library signatures. */
function compilerDispatch(result: PipelineResult, caller: string, dir = path.dirname(caller)) {
  const api = new API({ cwd: result.repoPath });
  try {
    const file = path.join(result.repoPath, caller);
    const config = path.join(result.repoPath, dir, 'tsconfig.json');
    const project = api.updateSnapshot({ openProjects: [config] }).getProject(config);
    assert.ok(project);
    const source = project.program.getSourceFile(file);
    assert.ok(source);
    const targets: string[] = [];
    for (const fn of source.statements) {
      assert.ok(isFunctionDeclaration(fn) && fn.name && fn.body);
      const statement = fn.body.statements[0];
      assert.ok(isReturnStatement(statement) && statement.expression);
      assert.ok(isCallExpression(statement.expression));
      const signature = project.checker.getResolvedSignature(statement.expression);
      const target = signature?.declaration?.resolve(project);
      assert.ok(target);
      if (target.getSourceFile().isDeclarationFile) continue;
      assert.ok(isFunctionDeclaration(target) && target.name);
      targets.push(`${fn.name.text}->${target.name.text}`);
    }
    return targets.sort(compareCodeUnits);
  } finally {
    api.close();
  }
}

for (const ext of ['ts', 'js']) {
  describe(`script receivers across .${ext} projects`, () => {
    const script = scriptFixture(ext);
    const caller = `caller.${ext}`;
    const shared = `shared/registry.${ext}`;
    const consumer = `shared/consumer.${ext}`;
    const compilerOptions = {
      allowJs: true,
      checkJs: true,
      noEmit: true,
      noImplicitAny: false,
      types: [],
      lib: ['es2015'],
      module: 'commonjs',
      moduleDetection: 'legacy',
    };
    const files = {
      [shared]: script[`registry.${ext}`],
      [consumer]: 'function consume() { return Promise.all([]); }',
      // The ES5 project supplies its own Promise and Reflect implementations.
      'app/tsconfig.json': JSON.stringify({
        compilerOptions: { ...compilerOptions, lib: ['es5'] },
        files: [caller, `../${shared}`, `../${consumer}`],
      }),
      [`app/${caller}`]: script[caller],
      'other/tsconfig.json': JSON.stringify({ compilerOptions, files: [caller, `../${consumer}`] }),
      [`other/${caller}`]: script[caller],
      'forced/tsconfig.json': JSON.stringify({
        compilerOptions: { ...compilerOptions, moduleDetection: 'force' },
        files: [caller, `../${shared}`],
      }),
      [`forced/${caller}`]: script[caller],
    };
    const result = useFixture('project-receivers', files, options);

    for (const [dir, description] of [
      ['app', 'an explicitly included script outside the project directory'],
      ['other', 'an unrelated project using native receivers'],
      ['forced', 'the same script included as a module'],
    ]) {
      it(`matches compiler dispatch for ${description}`, () => {
        const file = `${dir}/${caller}`;
        const expected = compilerDispatch(result(), file);
        assert.deepEqual(expected, dir === 'app' ? scriptCalls : []);
        assert.deepEqual(globalDispatch(result(), file), expected);
      });
    }
    it('requires agreement when a caller belongs to two programs without its own config', () => {
      assert.deepEqual(compilerDispatch(result(), consumer, 'app'), ['consume->userAll']);
      assert.deepEqual(compilerDispatch(result(), consumer, 'other'), []);
      assert.deepEqual(globalDispatch(result(), consumer), []);
    });
    it('preserves project boundaries with disk-backed scopes', async () => {
      assert.deepEqual(await runUnderScopeSeal(files, `app/${caller}`), scriptCalls);
      assert.deepEqual(await runUnderScopeSeal(files, `other/${caller}`), []);
    });
  });
}

describe('global receivers in Vue script setup', () => {
  const local = 'const Promise = class {};';
  const project = {
    'registry.ts': `${registry}export { handlers };`,
    'App.vue': `<script setup lang="ts">
import { handlers } from './registry';
import './local';
Promise.all([]);
void handlers;
</script>
<template><div /></template>`,
  };
  const script = useFixture('vue-script', { ...project, 'local.ts': local }, options);
  const forced = useFixture('vue-module', { ...project, ...force, 'local.ts': local }, options);
  const component = useFixture(
    'vue-sfc',
    {
      ...project,
      'App.vue': project['App.vue'].replace('./local', './Local.vue'),
      'Local.vue': `<script setup lang="ts">\n${local}\n</script>\n<template><div /></template>`,
    },
    options,
  );

  it('only allows a classic script to replace a global in another component', () => {
    assert.deepEqual(
      dispatchTargets(script(), 'App.vue').map((edge) => edge.target),
      ['userAll'],
    );
    assert.deepEqual(globalDispatch(forced(), 'App.vue'), []);
    assert.deepEqual(globalDispatch(component(), 'App.vue'), []);
  });
});
