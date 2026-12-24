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
