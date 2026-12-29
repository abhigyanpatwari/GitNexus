import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createFileResultsFixture } from '../../../../../test/helpers/file-results-fixture.js';
import { walkRepositoryPaths } from '../../../../../dist/core/ingestion/filesystem-walker.js';
import { resolveTsModule } from '../../../../../dist/core/ingestion/languages/typescript/module-resolution.js';
import { loadNodeWorkspacePackages } from '../../../../../dist/core/ingestion/languages/typescript/workspace-packages.js';
import { readJsResolutionInputs } from '../../../../../dist/core/ingestion/languages/typescript/resolution-config-files.js';
import { bundledParseWorker } from '../../../bundled-worker.mjs';
import {
  it,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
} from '../../../support/fixtures.js';
import { compareProject } from '../../check.mjs';
import { compilerReport } from '../../compiler-report.mjs';
import { compilerImportTrace } from '../../import-trace.mjs';

const draw = 'export function draw() { return 1; }\n';
const options = { rootDir: '.', target: 'ES2022', strict: true, noEmit: true, types: [] };
const node = { module: 'NodeNext', moduleResolution: 'NodeNext' };
const bundler = { module: 'Preserve', moduleResolution: 'Bundler' };

for (const ext of ['ts', 'js']) {
  it('uses cooked module names for imports, re-exports and loaders in ' + ext, async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-module-strings-'));
    try {
      const entry =
        ext === 'ts'
          ? "import load = require('./l\\u0069b.js');"
          : "const load=require('./l\\u0069b.js');";
      const fixture = await createFileResultsFixture(
        root,
        {
          'tsconfig.json': JSON.stringify({
            compilerOptions: { ...options, ...node, allowJs: true, checkJs: true },
          }),
          ['lib.' + ext]: 'export class Item { value(){return 2} } export function run(){return 1}',
          ['decoy.' + ext]:
            'export class Item { value(){return 3} } export function run(){return 4}',
          ['barrel.' + ext]: String.raw`export {run as task} from './l\u0069b.js'`,
          ['app.' + ext]: `import {Item} from './l\\x69b.js';
import {task} from './barrel.js';
export function start(){return new Item().value()+task()}
export async function quoted(){const m=await import('./l\\u{69}b.js');return m.run()}
export async function raw(){const m=await import(\`./lib.js\`);return m.run()}
export async function escaped(){const m=await import(\`./l\\x69b.js\`);return m.run()}
export async function named(){const m=await import('./lib.js');return m.run()}
${entry}
export function extra(){return load.run()}`,
        },
        bundledParseWorker,
      );
      const { counts } = await compareProject(fixture.repo, { workerPoolSize: 1 });
      assert.equal(counts.CALLS, 8);
      for (const mode of ['cold', 'reuse'] as const) {
        const result = await fixture.run(mode);
        if (mode === 'reuse') assert.equal(result.parseCacheHitFileCount, 4);
        assert.deepEqual(
          Array.from(result.graph.iterRelationshipsByType('IMPORTS'), (e) => [
            e.sourceId,
            e.targetId,
          ]).sort(),
          [
            ['File:app.' + ext, 'File:barrel.' + ext],
            ['File:app.' + ext, 'File:lib.' + ext],
            ['File:barrel.' + ext, 'File:lib.' + ext],
          ],
        );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

it('preserves the two meanings of type and from in import bindings across replay', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-import-names-'));
  try {
    const fixture = await createFileResultsFixture(
      root,
      {
        'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node } }),
        'default.ts': 'export default class Service { read() { return 1; } }',
        'named.ts': 'export class Service { read() { return 2; } }',
        'utility.ts': draw,
        'decoy.ts': 'export class Service { read() { return 3; } }\n' + draw,
        'first.ts': `import type /* name */ from from './default.js';
export function first(item: from) { return item.read(); }`,
        'second.ts': `import type from = require('./named.js');
export function second(item: from.Service) { return item.read(); }`,
        'third.ts': `import type = require('./utility.js');
export function third() { return type.draw(); }`,
        'types.ts': "export import type from = require('./named.js');",
        'consumer.ts': `import type { from } from './types.js';
export function consume(item: from.Service){return item.read();}`,
      },
      bundledParseWorker,
    );
    const { counts } = await compareProject(fixture.repo);
    assert.equal(counts.CALLS, 4);
    assert.equal(counts.IMPORTS, 5);
    for (const cache of ['cold', 'reuse'] as const) {
      const result = await fixture.run(cache);
      const erased = 'typescript-scope: import (type-only)';
      assert.deepEqual(
        Array.from(result.graph.iterRelationshipsByType('IMPORTS'), (edge) => [
          edge.sourceId,
          edge.targetId,
          edge.reason,
        ]).sort(),
        [
          ['File:consumer.ts', 'File:types.ts', erased],
          ['File:first.ts', 'File:default.ts', erased],
          ['File:second.ts', 'File:named.ts', erased],
          ['File:third.ts', 'File:utility.ts', 'typescript-scope: import'],
          ['File:types.ts', 'File:named.ts', erased],
        ],
      );
      if (cache === 'reuse') assert.equal(result.parseCacheHitFileCount, 9);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['c', 'm'])('publishes a local require namespace in a .%sts barrel', async (prefix) => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-export-import-'));
  try {
    writeFixtureRepo(root, {
      'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node } }),
      'package.json': JSON.stringify({
        imports: { '#tools': { import: './decoy.js', require: './tools.js' } },
      }),
      'tools.ts': draw,
      'decoy.ts': draw,
      [`barrel.${prefix}ts`]: `/** Public tools. */
export /* retain this */ import tools = require('#tools');
export import type = require
  ('#tools');
import helper = require('#tools');
export { helper as renamed, tools as another };
export function local() { return tools.draw(); }`,
      [`entry.${prefix}ts`]: `import { tools, type as second, renamed, another } from './barrel.${prefix}js';
export function consumer() { return tools.draw(); }
export function additional() { return second.draw(); }
export function forwarded() { return renamed.draw(); }
export function repeated() { return another.draw(); }`,
    });
    const { counts, pipeline } = await compareProject(root);
    assert.equal(counts.CALLS, 5);
    // Three require sites in the barrel contribute one file dependency.
    assert.equal(counts.IMPORTS, 4);
    assert.deepEqual(edgeIds(pipeline.graph, 'IMPORTS'), [
      ['File:barrel.' + prefix + 'ts', 'File:tools.ts'],
      ['File:entry.' + prefix + 'ts', 'File:barrel.' + prefix + 'ts'],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('binds an export assignment to its class in type and value space', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-assigned-class-'));
  try {
    const service = 'class Service { read() { return 1; } static create() { return 2; } }\n';
    writeFixtureRepo(root, {
      'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node } }),
      'service.cts': service + 'export = Service;',
      'typed.cts': `import type from = require('./service.cjs');
export function read(item: from) { return item.read(); }`,
      'direct.mts': `import Direct = require('./service.cjs');
export function make(){return new Direct().read();}
export function stat(){return Direct.create();}`,
      'valuealias.cts': service + 'const alias = Service;\nexport = alias;',
      'instance.cts': "import Service = require('./service.cjs');\nexport = new Service();",
      'denied.cts': `import type Alias = require('./valuealias.cjs');
import type Instance = require('./instance.cjs');
export function one(item: Alias){return item.read()}
export function two(item: Instance){return item.read()}`,
      'bad.cts': `import { Service } from './service.cjs';
export function three(item: Service){return item.read()}`,
    });
    const { counts } = await compareProject(root, {}, [
      'bad.cts:1:9 TS2595',
      'denied.cts:3:26 TS2749',
      'denied.cts:4:26 TS2749',
    ]);
    assert.equal(counts.CALLS, 5);
    assert.equal(counts.USES, 1);
    assert.equal(counts.IMPORTS, 6);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('distinguishes ambient require declarations from shadowed load calls across replay', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-ambient-loader-'));
  try {
    const config = (mode: typeof node) =>
      JSON.stringify({ compilerOptions: { ...options, ...mode } });
    const fixture = await createFileResultsFixture(
      root,
      {
        'tsconfig.json': config(node),
        'library.ts': draw,
        'decoy.ts': draw,
        'barrel.cts': `declare function require(s: string): unknown;
export import api = require('./library.js');`,
        'entry.cts': `import { api } from './barrel.cjs';
export function consume(){ return api.draw(); }`,
        'direct.cts': `declare const require: (s:string) => unknown;
import tools = require('./library.js');
export function load(){ return tools.draw(); }`,
        'shadow.mts': `const require = (_s:string) => ({draw:()=>0});
import tools = require('./library.js');
export function native(){ return tools.draw(); }`,
        'write.mts': `declare var require: (s:string) => unknown;
require = () => ({draw:()=>0});
import tools = require('./library.js');
export function nativeWrite(){ return tools.draw(); }`,
      },
      bundledParseWorker,
    );
    const { counts } = await compareProject(fixture.repo);
    assert.equal(counts.CALLS, 4);
    assert.equal(counts.IMPORTS, 5);
    const expected = [
      ['Function:direct.cts:load', 'Function:library.ts:draw'],
      ['Function:entry.cts:consume', 'Function:library.ts:draw'],
    ];
    const initial = await fixture.run('cold');
    assert.deepEqual(edgeIds(initial.graph, 'CALLS'), [
      ...expected,
      ['Function:shadow.mts:native', 'Function:library.ts:draw'],
      ['Function:write.mts:nativeWrite', 'Function:library.ts:draw'],
    ]);
    // NodeNext emits a private createRequire alias in an ES module.
    // Preserve emits a bare call, so the local implementation wins.
    await writeFile(path.join(fixture.repo, 'tsconfig.json'), config(bundler));
    const reused = await fixture.run('reuse');
    assert.equal(reused.parseCacheHitFileCount, 7);
    assert.deepEqual(edgeIds(reused.graph, 'CALLS'), expected);
    assert.deepEqual(edgeIds(reused.graph, 'IMPORTS'), [
      ['File:barrel.cts', 'File:library.ts'],
      ['File:direct.cts', 'File:library.ts'],
      ['File:entry.cts', 'File:barrel.cts'],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([node, bundler, { module: 'ESNext' }])(
  'selects $module conditions and explicit aliases',
  async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-module-mode-'));
    try {
      writeFixtureRepo(root, {
        'tsconfig.json': JSON.stringify({
          compilerOptions: { ...options, ...mode, paths: { '#alias': ['./aliased.ts'] } },
        }),
        'package.json': JSON.stringify({
          name: 'palette',
          type: 'commonjs',
          imports: {
            '#alias': './decoy.js',
            '#mode': {
              node: { import: './decoy.js', require: './common.js' },
              import: { types: './api.d.mts', default: './decoy.js' },
              require: './common.js',
            },
            '#private': null,
            '#*': './src/*.js',
          },
        }),
        'entry.ts': `import { draw as selected } from '#mode';
import { draw as alias } from '#alias';
import { draw as allowed } from '#public';
import { draw as blocked } from '#private';
export function render() { return selected() + alias() + allowed(); }
export function forbidden() { return blocked(); }
`,
        'entry.cts': `import { draw } from '#mode';
export function common() { return draw(); }
`,
        'common.ts': draw,
        'api.d.mts': 'export declare function draw(): number;\n',
        'aliased.ts': draw,
        'decoy.ts': draw,
        'src/private.ts': draw,
        'src/public.ts': draw,
      });
      const { counts } = await compareProject(root, {}, ['entry.ts:4:32 TS2307']);
      assert.equal(counts.CALLS, 4);
      assert.equal(counts.IMPORTS, 4);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('applies NodeNext conditions at each site across a JavaScript boundary', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-node-sites-'));
  try {
    writeFixtureRepo(root, {
      'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node, allowJs: true } }),
      'package.json': JSON.stringify({
        type: 'commonjs',
        imports: {
          '#site': { import: './modern.mjs', require: './common.cjs' },
          '#null': { require: null, default: './decoy.js' },
          '#literal': './decoy',
          '#array': [null, './decoy.js'],
          '#custom': {
            'module-sync': './decoy.js',
            'node-addons': './decoy.js',
            default: './selected.js',
          },
          '#fallback': { node: './missing.mjs', default: './fallback.js' },
        },
      }),
      'common.cts': draw,
      'modern.mjs': draw,
      'selected.ts': draw,
      'fallback.ts': draw,
      'decoy.ts': draw,
      'entry.cts': `import { draw } from '#site';
import { draw as blocked } from '#null';
import { draw as absent } from '#literal';
import { draw as rejected } from '#array';
import { draw as selected } from '#custom';
import { draw as fallback } from '#fallback';
export function use() { return draw() + selected() + fallback(); }
export function denied() { return absent() + rejected() + blocked(); }
export async function lazy() { const { draw: later } = await import('#site'); return later(); }
`,
      'entry.mts': `import { draw } from './decoy';
export function forbidden() { return draw(); }
`,
    });
    const { counts } = await compareProject(root, {}, [
      'entry.cts:2:32 TS2307',
      'entry.cts:3:31 TS2307',
      'entry.cts:4:33 TS2307',
      'entry.mts:1:21 TS2835',
    ]);
    assert.equal(counts.CALLS, 4);
    assert.equal(counts.IMPORTS, 4);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('uses the compiler root set for declarations beside implementations', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-declaration-roots-'));
  try {
    writeFixtureRepo(root, {
      'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node } }),
      'entry.ts': `export function use() { return selectCommon(); }
export function absent() { hidden(); decoy(); }`,
      'common.cts': draw,
      'common.d.cts': 'export {}; declare global { function selectCommon(): number; }',
      'modern.mts': draw,
      'modern.d.mts': 'export {}; declare global { function hidden(): number; }',
      'plain.ts': draw,
      'plain.d.ts': 'export {}; declare global { function decoy(): number; }',
    });
    const { counts } = await compareProject(root, {}, [
      'entry.ts:2:27 TS2304',
      'entry.ts:2:37 TS2304',
    ]);
    assert.equal(counts.CALLS, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps declarations supplied by typed wildcard aliases after a suffix reset', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-declaration-wildcards-'));
  try {
    const signature = 'export declare function draw(): number;';
    writeFixtureRepo(root, {
      'base.json': JSON.stringify({ compilerOptions: { moduleSuffixes: ['.native'] } }),
      'tsconfig.json': JSON.stringify({
        extends: './base.json',
        compilerOptions: {
          ...options,
          ...node,
          allowImportingTsExtensions: true,
          moduleSuffixes: [],
          paths: {
            'slot-*': ['./src/*.ts'],
            'output-*': ['./src/*.js'],
            'part-*': ['./src/view.*.ts'],
            'source-*': ['./src/*'],
          },
        },
      }),
      'entry.ts': `import { draw } from 'slot-lib.d';
import { draw as second } from 'part-d';
import { draw as emitted } from 'output-exports.d';
import type { Choice } from 'source-lib.d.ts';
export function render(value: Choice = 'source') { return draw() + second() + emitted(); }
export function blocked() { secret(); }
`,
      'src/lib.ts': "export type Choice = 'source'; " + draw,
      'src/lib.d.ts': "export type Choice = 'type'; " + signature,
      'src/lib.native.d.ts': signature,
      'src/view.ts': draw,
      'src/view.d.ts': signature,
      'src/exports.ts': draw,
      'src/exports.d.ts': signature,
      'src/idle.ts': 'export {};',
      'src/idle.d.ts': 'declare function secret(): void;',
    });
    const { counts } = await compareProject(root, {}, ['entry.ts:6:28 TS2304']);
    assert.equal(counts.IMPORTS, 4);
    assert.equal(counts.CALLS, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('selects declaration aliases without exposing unused globals', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-declaration-aliases-'));
  try {
    const signature = 'export declare function draw(): number;';
    writeFixtureRepo(root, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          ...options,
          ...node,
          allowImportingTsExtensions: true,
          moduleSuffixes: ['.native', ''],
          paths: {
            exact: ['./lib.d.ts'],
            'modern/*': ['./*.d.mts'],
            legacy: ['./legacy.d.cts'],
            unused: ['./idle.d.ts'],
          },
        },
      }),
      'entry.ts': `import { draw } from 'exact';
import type { Choice } from './lib.d.ts';
export function render(value: Choice = 'source') { return draw(); }
export function blocked() { secret(); }
`,
      'entry.mts':
        "import { draw } from 'modern/paint'; export function render() { return draw(); }",
      'entry.cts': "import { draw } from 'legacy'; export function render() { return draw(); }",
      'lib.ts': "export type Choice = 'source'; " + draw,
      'lib.d.ts': "export type Choice = 'type'; " + signature,
      'paint.mts': draw,
      'paint.d.mts': signature,
      'legacy.native.cts': draw,
      'legacy.native.d.cts': signature,
      'idle.ts': 'export {};',
      'idle.d.ts': 'declare function secret(): void;',
    });
    const { counts } = await compareProject(root, {}, ['entry.ts:4:28 TS2304']);
    assert.equal(counts.IMPORTS, 4);
    assert.equal(counts.CALLS, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('replays loader forms and reselects workspace exports after a condition-only edit', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-workspace-conditions-'));
  try {
    const manifest = (condition: string) =>
      JSON.stringify({
        name: '@demo/palette',
        exports: {
          '.': {
            [condition]: { import: './es.mjs', require: './common.cjs' },
            default: './fallback.js',
          },
        },
      });
    const fixture = await createFileResultsFixture(
      root,
      {
        'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node } }),
        'package.json': JSON.stringify({ name: 'drawing', workspaces: ['packages/*'] }),
        'packages/lib/package.json': manifest('node'),
        'packages/lib/es.mts': draw,
        'packages/lib/common.cts': draw,
        'packages/lib/fallback.ts': draw,
        'entry.mts': `import paint = require('@demo/palette');
export function render() { return paint.draw(); }
`,
        'entry.cts': `import { draw } from '@demo/palette';
export function render() { return draw(); }
export async function lazy() {
  const paint = await import('@demo/palette');
  return paint.draw();
}
`,
      },
      bundledParseWorker,
    );
    const settings = async () => Array.from((await readJsResolutionInputs(fixture.repo)).settings);
    const before = await settings();
    const check = async (cache: 'cold' | 'reuse' | 'none', common: string, es: string) => {
      const result = await fixture.run(cache);
      const expected = [
        ['entry.cts', 'render', common],
        ['entry.cts', 'lazy', es],
        ['entry.mts', 'render', common],
      ];
      const calls = Array.from(result.graph.iterRelationshipsByType('CALLS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]);
      assert.deepEqual(
        calls.sort(),
        expected
          .map(([file, caller, target]) => [
            'Function:' + file + ':' + caller,
            'Function:packages/lib/' + target + ':draw',
          ])
          .sort(),
      );
      const imports = Array.from(
        result.graph.iterRelationshipsByType('IMPORTS'),
        (edge) => edge.sourceId + ' -> ' + edge.targetId,
      );
      assert.deepEqual(
        imports.sort(),
        [
          ...new Set(
            expected.map(([file, , target]) => 'File:' + file + ' -> File:packages/lib/' + target),
          ),
        ].sort(),
      );
      if (cache === 'reuse') {
        assert.equal(result.reparsedFileCount, 0);
        assert.equal(result.parseCacheHitFileCount, 5);
      }
    };
    const compilerCalls = () =>
      compilerReport(fixture.repo)
        .CALLS.edges.map(({ from, to }) => from + ' -> ' + to)
        .sort();
    assert.deepEqual(compilerCalls(), [
      'entry.cts#2:7 -> packages/lib/common.cts#1:7',
      'entry.cts#3:7 -> packages/lib/es.mts#1:7',
      'entry.mts#2:7 -> packages/lib/common.cts#1:7',
    ]);
    await check('cold', 'common.cts', 'es.mts');
    await check('reuse', 'common.cts', 'es.mts');

    await writeFile(path.join(fixture.repo, 'packages/lib/package.json'), manifest('browser'));
    assert.notDeepEqual(await settings(), before);
    assert.deepEqual(compilerCalls(), [
      'entry.cts#2:7 -> packages/lib/fallback.ts#1:7',
      'entry.cts#3:7 -> packages/lib/fallback.ts#1:7',
      'entry.mts#2:7 -> packages/lib/fallback.ts#1:7',
    ]);
    await check('reuse', 'fallback.ts', 'fallback.ts');
    await check('none', 'fallback.ts', 'fallback.ts');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function edgeIds(graph: PipelineResult['graph'], kind: 'IMPORTS' | 'CALLS' | 'USES') {
  return Array.from(graph.iterRelationshipsByType(kind), (edge) => [
    edge.sourceId,
    edge.targetId,
  ]).sort();
}

it.each(['module', 'commonjs'])(
  'preserves both Vue loader forms in a %s package across cache replay',
  async (type) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-vue-loaders-'));
    try {
      const fixture = await createFileResultsFixture(
        root,
        {
          'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node } }),
          'package.json': JSON.stringify({
            type,
            name: 'palette',
            exports: { import: './modern.mts', require: './legacy.cts' },
          }),
          'App.vue': `<script setup lang="ts">
const { draw } = require('palette');
function eager() { return draw(); }
async function lazy() { const { draw: later } = await import('palette'); return later(); }
</script>`,
          'Unknown.vue': `<script setup lang="ts">
function load(palette: string) { return import(palette); }
</script>`,
          'modern.mts': draw,
          'legacy.cts': draw,
        },
        bundledParseWorker,
      );
      for (const cache of ['cold', 'reuse'] as const) {
        const result = await fixture.run(cache);
        assert.deepEqual(edgeIds(result.graph, 'IMPORTS'), [
          ['File:App.vue', 'File:legacy.cts'],
          ['File:App.vue', 'File:modern.mts'],
        ]);
        assert.deepEqual(edgeIds(result.graph, 'CALLS'), [
          ['Function:App.vue:eager', 'Function:legacy.cts:draw'],
          ['Function:App.vue:lazy', 'Function:modern.mts:draw'],
        ]);
        if (cache === 'reuse') {
          assert.equal(result.reparsedFileCount, 0);
          assert.equal(result.parseCacheHitFileCount, 4);
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('uses the type-only resolution-mode at each site on cold and replayed imports', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-type-conditions-'));
  try {
    const fixture = await createFileResultsFixture(
      root,
      {
        'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node } }),
        'package.json': JSON.stringify({
          name: 'palette',
          exports: { import: './modern.d.mts', require: './legacy.d.cts' },
        }),
        'modern.d.mts': 'export interface Draw { modern: true }',
        'legacy.d.cts': 'export interface Draw { legacy: true }',
        'direct.mts': "export type { Draw } from 'palette' with { 'resolution-mode': 'require' };",
        'star.mts': "export type * from 'palette' with { 'resolution-mode': 'require' };",
        'star.cts': "export type * as ns from 'palette' with { 'resolution-mode': 'import' };",
        'forward.mts': String.raw`export type { Draw as Mark } from 'palette' with {
  'resolution-\u006dode': 're\u0071uire', // retains the spelling and original range
};`,
        'forward.cts':
          "export type { Draw as Mark } from 'palette' with { 'resolution-mode': 'import' };",
        'entry.mts': String.raw`import type { Draw } from 'palette' with {
  'resolution-\u006dode': 're\u0071uire' /* value */, // trailing
} /* attribute */;
import type { Mark } from './forward.mjs';
import type { Draw as Pencil } from './direct.mjs';
import type { Draw as Brush } from './star.mjs';
export function wildcard(value: Brush) {}
export function direct(value: Pencil) {}
export function forwarded(value: Mark) {}
export function use(value: Draw) {}
`,
        'entry.cts': `import type { Draw as Pen } from 'palette' with { 'resolution-mode': 'import' };
import type { Mark } from './forward.cjs';
import type { ns } from './star.cjs';
export function qualified(value: ns.Draw) {}
export function forwarded(value: Mark) {}
export type { Pen };
export function use(value: Pen) {}
`,
      },
      bundledParseWorker,
    );
    const { counts } = await compareProject(fixture.repo);
    assert.equal(counts.IMPORTS, 12);
    assert.equal(counts.USES, 7);
    for (const cache of ['cold', 'reuse'] as const) {
      const result = await fixture.run(cache);
      assert.deepEqual(
        Array.from(result.graph.iterRelationshipsByType('IMPORTS'), (edge) => [
          edge.sourceId,
          edge.targetId,
          edge.reason,
        ]).sort(),
        [
          ['File:direct.mts', 'File:legacy.d.cts', 'typescript-scope: import (type-only)'],
          ['File:entry.cts', 'File:forward.cts', 'typescript-scope: import (type-only)'],
          ['File:entry.cts', 'File:modern.d.mts', 'typescript-scope: import (type-only)'],
          ['File:entry.cts', 'File:star.cts', 'typescript-scope: import (type-only)'],
          ['File:entry.mts', 'File:direct.mts', 'typescript-scope: import (type-only)'],
          ['File:entry.mts', 'File:forward.mts', 'typescript-scope: import (type-only)'],
          ['File:entry.mts', 'File:legacy.d.cts', 'typescript-scope: import (type-only)'],
          ['File:entry.mts', 'File:star.mts', 'typescript-scope: import (type-only)'],
          ['File:forward.cts', 'File:modern.d.mts', 'typescript-scope: import (type-only)'],
          ['File:forward.mts', 'File:legacy.d.cts', 'typescript-scope: import (type-only)'],
          ['File:star.cts', 'File:modern.d.mts', 'typescript-scope: import (type-only)'],
          ['File:star.mts', 'File:legacy.d.cts', 'typescript-scope: import (type-only)'],
        ],
      );
      assert.deepEqual(edgeIds(result.graph, 'USES'), [
        ['Function:entry.cts:forwarded', 'Interface:modern.d.mts:Draw'],
        ['Function:entry.cts:qualified', 'Interface:modern.d.mts:Draw'],
        ['Function:entry.cts:use', 'Interface:modern.d.mts:Draw'],
        ['Function:entry.mts:direct', 'Interface:legacy.d.cts:Draw'],
        ['Function:entry.mts:forwarded', 'Interface:legacy.d.cts:Draw'],
        ['Function:entry.mts:use', 'Interface:legacy.d.cts:Draw'],
        ['Function:entry.mts:wildcard', 'Interface:legacy.d.cts:Draw'],
      ]);
      assert.deepEqual(edgeIds(result.graph, 'CALLS'), []);
      if (cache === 'reuse') {
        assert.equal(result.reparsedFileCount, 0);
        assert.equal(result.parseCacheHitFileCount, 9);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('selects each inline import type by loader without attaching a runtime dependency', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-inline-imports-'));
  const typeImports = (mode: string) => `type Draw = import('#draw').Draw;
type Selected = import('#draw', { with: { 'resolution-mode': '${mode}' } }).Draw;
export function implicit(value: Draw) { return value.read(); }
export function explicit(Draw: Selected) { return Draw.read(); }`;
  try {
    const fixture = await createFileResultsFixture(
      root,
      {
        'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node } }),
        'package.json': JSON.stringify({
          imports: { '#draw': { import: './modern.mts', require: './legacy.cts' } },
        }),
        'modern.mts': "export interface Draw { read(): 'modern' }",
        'legacy.cts': "export interface Draw { read(): 'legacy' }",
        'entry.cts': typeImports('import'),
        'entry.mts': typeImports('require'),
        'nested.cts': `type Maybe = import('#draw').Draw | undefined;
type Future = Promise<import('#draw').Draw>;
type Factory<T extends import('#draw').Draw = import('#draw').Draw> = () => T;
type Fields = { [K in 'key']?: import('#draw').Draw };
declare const data: unknown;
const cast = data as import('#draw').Draw;
const checked = cast satisfies import('#draw').Draw;`,
        'runtime.cts': `const cast = import('#draw') as Promise<unknown>;
const checked = import('#draw') satisfies Promise<unknown>;`,
      },
      bundledParseWorker,
    );
    const { counts } = await compareProject(fixture.repo);
    assert.equal(counts.IMPORTS, 13);
    assert.equal(counts.CALLS, 4);
    assert.equal(counts.USES, 15);
    for (const cache of ['cold', 'reuse'] as const) {
      const result = await fixture.run(cache);
      const typeOnly = 'typescript-scope: import (type-only)';
      assert.deepEqual(
        Array.from(result.graph.iterRelationshipsByType('IMPORTS'), (edge) => [
          edge.sourceId,
          edge.targetId,
          edge.reason,
        ]).sort(),
        [
          ['File:entry.cts', 'File:legacy.cts', typeOnly],
          ['File:entry.cts', 'File:modern.mts', typeOnly],
          ['File:entry.mts', 'File:legacy.cts', typeOnly],
          ['File:entry.mts', 'File:modern.mts', typeOnly],
          ['File:nested.cts', 'File:legacy.cts', typeOnly],
          ['File:runtime.cts', 'File:modern.mts', 'typescript-scope: import (deferred)'],
        ],
      );
      assert.deepEqual(edgeIds(result.graph, 'CALLS'), [
        ['Function:entry.cts:explicit', 'Method:modern.mts:Draw.read#0'],
        ['Function:entry.cts:implicit', 'Method:legacy.cts:Draw.read#0'],
        ['Function:entry.mts:explicit', 'Method:legacy.cts:Draw.read#0'],
        ['Function:entry.mts:implicit', 'Method:modern.mts:Draw.read#0'],
      ]);
      assert.deepEqual(
        Array.from(result.graph.iterRelationshipsByType('USES'), (edge) => edge.id).sort(),
        [
          'rel:USES:File:nested.cts->Interface:legacy.cts:Draw:6:21:6:41',
          'rel:USES:File:nested.cts->Interface:legacy.cts:Draw:7:31:7:51',
          'rel:USES:Function:entry.cts:explicit->TypeAlias:entry.cts:Selected:4:31:4:39',
          'rel:USES:Function:entry.cts:implicit->TypeAlias:entry.cts:Draw:3:32:3:36',
          'rel:USES:Function:entry.mts:explicit->TypeAlias:entry.mts:Selected:4:31:4:39',
          'rel:USES:Function:entry.mts:implicit->TypeAlias:entry.mts:Draw:3:32:3:36',
          'rel:USES:TypeAlias:entry.cts:Draw->Interface:legacy.cts:Draw:1:12:1:32',
          'rel:USES:TypeAlias:entry.cts:Selected->Interface:modern.mts:Draw:2:16:2:79',
          'rel:USES:TypeAlias:entry.mts:Draw->Interface:modern.mts:Draw:1:12:1:32',
          'rel:USES:TypeAlias:entry.mts:Selected->Interface:legacy.cts:Draw:2:16:2:80',
          'rel:USES:TypeAlias:nested.cts:Factory->Interface:legacy.cts:Draw:3:23:3:43',
          'rel:USES:TypeAlias:nested.cts:Factory->Interface:legacy.cts:Draw:3:46:3:66',
          'rel:USES:TypeAlias:nested.cts:Fields->Interface:legacy.cts:Draw:4:31:4:51',
          'rel:USES:TypeAlias:nested.cts:Future->Interface:legacy.cts:Draw:2:22:2:42',
          'rel:USES:TypeAlias:nested.cts:Maybe->Interface:legacy.cts:Draw:1:13:1:33',
        ],
      );
      if (cache === 'reuse') assert.equal(result.parseCacheHitFileCount, 6);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('uses only the nearest manifest for private imports, including unnamed packages', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-private-imports-'));
  const source = "import { draw } from '#draw';\nexport function render() { return draw(); }\n";
  const deep = 'level/'.repeat(26);
  try {
    writeFixtureRepo(root, {
      'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node } }),
      'package.json': JSON.stringify({ imports: { '#draw': './root.js' } }),
      'entry.ts': source,
      'root.ts': draw,
      'nested/package.json': JSON.stringify({ imports: { '#draw': './local.js' } }),
      'nested/entry.ts': source,
      'nested/local.ts': draw,
      'nested/isolated/package.json': '{}',
      'nested/isolated/entry.ts': source,
      [deep + 'package.json']: JSON.stringify({ imports: { '#draw': './deep.js' } }),
      [deep + 'entry.ts']: source,
      [deep + 'deep.ts']: draw,
    });
    const { counts } = await compareProject(root, {}, ['nested/isolated/entry.ts:1:21 TS2307']);
    assert.equal(counts.CALLS, 3);
    assert.equal(counts.IMPORTS, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('separates root self-exports from linked dependencies and keeps compiler paths literal', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-self-exports-'));
  const source = `import { draw as app } from '@demo/host';
import { draw as api } from '@demo/host/api';
import { draw as lib } from '@demo/tool/';
export function render() { return app() + api() + lib(); }
`;
  try {
    writeFixtureRepo(root, {
      'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node } }),
      'package.json': JSON.stringify({
        name: '@demo/host',
        type: 'module',
        workspaces: ['packages/*'],
        exports: {
          '.': './public.mjs',
          './api': './two%20words.mjs',
          './native': './dir\\draw.mjs',
          './nested/*': './dir\\*.mjs',
          './query-path': './dir\\draw.mjs?cache',
          './padded': ['./public.mjs ', './two%20words.mjs'],
          './files/*': './*.mjs',
        },
      }),
      'entry.mts': source,
      'dir/draw.mts': draw,
      'slash.mts': `import { draw } from '@demo/host/native';
export function render() { return draw(); }`,
      'star.mts': `import { draw } from '@demo/host/nested/draw';
export function render() { return draw(); }`,
      'unresolved.mts': `import { draw } from '@demo/host/query-path';
export function render() { return draw(); }`,
      'pattern.mts': `import { draw } from '@demo/host/files/two%20words';
export function render() { return draw(); }
`,
      'literal.mts': `import { draw } from '@demo/host/padded';
export function render() { return draw(); }
`,
      'public.mts': draw,
      'two%20words.mts': draw,
      'two words.mts': draw,
      'nested/package.json': '{}',
      'nested/entry.mts': source,
      'packages/tool/package.json': JSON.stringify({ name: '@demo/tool', exports: './index.mjs' }),
      'packages/tool/index.mts': draw,
    });
    const { pipeline } = await compareProject(root, {}, [
      'nested/entry.mts:1:28 TS2307',
      'nested/entry.mts:2:28 TS2307',
      'unresolved.mts:1:21 TS2307',
    ]);
    const targets = [
      ['entry.mts', 'packages/tool/index.mts'],
      ['entry.mts', 'public.mts'],
      ['entry.mts', 'two%20words.mts'],
      ['literal.mts', 'two%20words.mts'],
      ['nested/entry.mts', 'packages/tool/index.mts'],
      ['pattern.mts', 'two%20words.mts'],
      ['slash.mts', 'dir/draw.mts'],
      ['star.mts', 'dir/draw.mts'],
    ];
    assert.deepEqual(
      edgeIds(pipeline.graph, 'IMPORTS'),
      targets.map(([from, to]) => ['File:' + from, 'File:' + to]),
    );
    assert.deepEqual(
      edgeIds(pipeline.graph, 'CALLS'),
      targets.map(([from, to]) => ['Function:' + from + ':render', 'Function:' + to + ':draw']),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('reselects a custom condition after a tsconfig-only edit', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-custom-condition-'));
  try {
    const config = (customConditions: string[]) =>
      JSON.stringify({ compilerOptions: { ...options, ...node, customConditions } });
    const fixture = await createFileResultsFixture(
      root,
      {
        'tsconfig.json': config([]),
        'package.json': JSON.stringify({
          name: 'palette',
          imports: { '#draw': { preview: './preview.js', default: './stable.js' } },
        }),
        'entry.ts': "import { draw } from '#draw';\nexport function render() { return draw(); }\n",
        'stable.ts': draw,
        'preview.ts': draw,
      },
      bundledParseWorker,
    );
    for (const condition of ['stable', 'preview']) {
      const edited = condition === 'preview';
      if (edited) await writeFile(path.join(fixture.repo, 'tsconfig.json'), config(['preview']));
      const fresh = await compareProject(fixture.repo);
      const cached = await fixture.run(edited ? 'reuse' : 'cold');
      if (edited) assert.equal(cached.reparsedFileCount, 0);
      const graphs: (typeof cached.graph)[] = [fresh.pipeline.graph, cached.graph];
      for (const graph of graphs) {
        assert.deepEqual(
          Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => [
            edge.sourceId,
            edge.targetId,
          ]),
          [['Function:entry.ts:render', 'Function:' + condition + '.ts:draw']],
        );
        assert.deepEqual(
          Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
            edge.sourceId,
            edge.targetId,
          ]),
          [['File:entry.ts', 'File:' + condition + '.ts']],
        );
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('tries only the best paths pattern before package imports in NodeNext', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-alias-conditions-'));
  try {
    const paths = {
      '#*': ['./fallback/*.ts'],
      '#alias': ['./extensionless'],
      '#second': ['./missing.ts', './selected.ts'],
      '#denied': ['./missing.ts'],
      '#deep/*': ['./absent/*.ts'],
    };
    writeFixtureRepo(root, {
      'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node, paths } }),
      'package.json': JSON.stringify({
        type: 'module',
        imports: { '#alias': './mapped.js', '#denied': null, '#deep/*': null },
      }),
      'entry.mts': `import { draw as alias } from '#alias';
import { draw as second } from '#second';
import { draw as blocked } from '#denied';
import { draw as privateItem } from '#deep/item';
export function render() { return alias() + second(); }
export function refused() { return blocked() + privateItem(); }
`,
      'entry.cts': "import { draw } from '#alias';\nexport function common() { return draw(); }\n",
      'mapped.ts': draw,
      'selected.ts': draw,
      'extensionless.ts': draw,
      'fallback/denied.ts': draw,
      'fallback/deep/item.ts': draw,
    });
    const { counts } = await compareProject(root, {}, [
      'entry.mts:3:32 TS2307',
      'entry.mts:4:36 TS2307',
    ]);
    assert.equal(counts.IMPORTS, 3);
    assert.equal(counts.CALLS, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([node, bundler, { module: 'ESNext' }])(
  'does not infer module-specific extensions for extensionless $module paths',
  async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-node-extensions-'));
    try {
      writeFixtureRepo(root, {
        'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...mode } }),
        'entry.cts': `import { draw as first } from './modern';
import { draw as second } from './classic';
import { draw as third } from './esm';
import { draw as fourth } from './cjs';
import { draw } from './real';
export function render() { return draw(); }
export function refused() { return first() + second() + third() + fourth(); }
`,
        'modern.mts': draw,
        'classic/index.cts': draw,
        'esm/index.mjs': draw,
        'cjs.cjs': 'exports.draw = function draw() {};\n',
        'real.ts': draw,
      });
      const { counts } = await compareProject(root, {}, [
        'entry.cts:1:30 TS2307',
        'entry.cts:2:31 TS2307',
        'entry.cts:3:30 TS2307',
        'entry.cts:4:31 TS2307',
      ]);
      assert.equal(counts.IMPORTS, 1);
      assert.equal(counts.CALLS, 1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each([node, bundler])(
  'checks $module exports for declarations while preserving imports order',
  async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-declaration-order-'));
    try {
      const conditions = { import: './runtime.js', types: './contract.d.ts' };
      writeFixtureRepo(root, {
        'package.json': JSON.stringify({
          type: 'module',
          name: 'palette',
          imports: { '#draw': conditions },
          exports: {
            '.': conditions,
            './js': { import: './runtime.js', types: './missing.d.ts' },
            './source': { import: './runtime.js', default: './source.js' },
            './blocked': ['./runtime.js', null, './source.js'],
          },
        }),
        'entry.mts': `import { draw as publicDraw } from 'palette';
import { draw as privateDraw } from '#draw';
import { draw as legacy } from 'palette/js';
import { draw as source } from 'palette/source';
import { draw as blocked } from 'palette/blocked';
export function publicCall() { return publicDraw(); }
export function privateCall() { return privateDraw(); }
export function fallback() { return legacy(); }
export function later() { return source(); }
export function blockedCall() { return blocked(); }
`,
        'runtime.js': draw,
        'source.ts': draw,
        'contract.d.ts': 'export declare function draw(): number;\n',
      });
      for (const jsOptions of [{ allowJs: false }, { allowJs: true }, { checkJs: true }]) {
        const allowJs = jsOptions.allowJs ?? jsOptions.checkJs;
        const config = path.join(root, 'tsconfig.json');
        await writeFile(
          config,
          JSON.stringify({ compilerOptions: { ...options, ...mode, ...jsOptions } }),
        );
        // The trace retains the JavaScript path even when the checker excludes
        // that file from the program.
        const trace = compilerImportTrace(root, config).get(path.join(root, 'entry.mts'));
        assert.equal(
          trace?.get('palette/blocked'),
          allowJs ? path.join(root, 'runtime.js') : undefined,
        );
        const expected = [
          ['publicCall', 'palette', allowJs ? 'runtime.js' : 'contract.d.ts'],
          ['privateCall', '#draw', 'runtime.js'],
          ['fallback', 'palette/js', 'runtime.js'],
          ['later', 'palette/source', allowJs ? 'runtime.js' : 'source.ts'],
          ...(allowJs ? [['blockedCall', 'palette/blocked', 'runtime.js']] : []),
        ];
        for (const [, specifier, target] of expected)
          assert.equal(trace?.get(specifier), path.join(root, target));
        const { graph } = await runPipelineFromRepo(root, () => {});
        assert.deepEqual(
          Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => [
            edge.sourceId,
            edge.targetId,
          ]).sort(),
          expected
            .map(([caller, , target]) => [
              'Function:entry.mts:' + caller,
              'Function:' + target + ':draw',
            ])
            .sort(),
        );
        assert.deepEqual(
          Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
            edge.sourceId,
            edge.targetId,
          ]).sort(),
          [...new Set(expected.map(([, , target]) => target))]
            .map((target) => ['File:entry.mts', 'File:' + target])
            .sort(),
        );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('withholds version-dependent type selections when the project compiler is unknown', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-versioned-types-'));
  try {
    const versioned = { 'types@>=6': './modern.js', types: './older.js' };
    writeFixtureRepo(root, {
      'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node } }),
      'package.json': JSON.stringify({
        name: 'palette',
        type: 'module',
        imports: {
          '#draw': { node: versioned },
          '#fixed': { types: './fixed.js', 'types@>=6': './modern.js' },
        },
        exports: versioned,
      }),
      'entry.mts': `import { draw as first } from '#draw';
import { draw as second } from 'palette';
import { draw as fixed } from '#fixed';
export function privateCall() { return first(); }
export function publicCall() { return second(); }
export function certain() { return fixed(); }
`,
      'modern.ts': draw,
      'older.ts': draw,
      'fixed.ts': draw,
    });
    assert.deepEqual(
      compilerReport(root)
        .CALLS.edges.map(({ from, to }) => [from, to])
        .sort(),
      [
        ['entry.mts#4:7', 'modern.ts#1:7'],
        ['entry.mts#5:7', 'modern.ts#1:7'],
        ['entry.mts#6:7', 'fixed.ts#1:7'],
      ],
    );
    const { graph } = await runPipelineFromRepo(root, () => {});
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]),
      [['File:entry.mts', 'File:fixed.ts']],
    );
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => [edge.sourceId, edge.targetId]),
      [['Function:entry.mts:certain', 'Function:fixed.ts:draw']],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('follows package redirects through exports and preserves explicit paths targets', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-redirect-'));
  try {
    const paths = { '#literal': ['./paint.js'], '#files/*': ['./*'] };
    writeFixtureRepo(root, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { ...options, ...node, allowJs: true, jsx: 'preserve', paths },
      }),
      'package.json': JSON.stringify({
        name: 'palette',
        type: 'module',
        imports: { '#public/*': 'palette/*', '#fallback': ['fs', './fallback.js'] },
        exports: { './draw': { types: './api.d.ts', default: './paint.js' }, './blocked': null },
      }),
      'entry.mts': `import { draw as api } from '#public/draw';
import { draw as runtime } from '#literal';
import { draw as source } from './paint.js';
import { draw as widget } from './widget.jsx';
import { draw as blocked } from '#public/blocked';
import { draw as wildcard } from '#files/paint.js';
import { draw as jsx } from './view.js';
import { draw as fallback } from '#fallback';
export function render() { return api() + runtime() + source() + widget() + jsx(); }
export function selected() { return wildcard() + fallback(); }
export function refused() { return blocked(); }
`,
      'api.d.ts': 'export declare function draw(): number;\n',
      'paint.js': draw,
      'paint.ts': draw,
      'widget.ts': draw,
      'widget.jsx': draw,
      'view.jsx': draw,
      'fallback.ts': draw,
      'blocked.ts': draw,
    });
    const { counts } = await compareProject(root, {}, ['entry.mts:5:32 TS2307']);
    assert.equal(counts.IMPORTS, 7);
    assert.equal(counts.CALLS, 7);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// TypeScript 7 removed baseUrl. GitNexus still reads legacy projects with this setting.
it('uses the importing loader for legacy baseUrl lookups', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-legacy-base-'));
  try {
    writeFixtureRepo(root, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { ...options, ...node, baseUrl: './src' },
      }),
      'entry.cts': "import { draw } from 'paint';\nexport function common() { return draw(); }\n",
      'entry.mts': `import { draw as omitted } from 'paint';
import { draw } from 'paint.js';
export function refused() { return omitted(); }
export function exact() { return draw(); }
`,
      'src/paint.ts': draw,
    });
    const { graph } = await runPipelineFromRepo(root, () => {});
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]).sort(),
      [
        ['Function:entry.cts:common', 'Function:src/paint.ts:draw'],
        ['Function:entry.mts:exact', 'Function:src/paint.ts:draw'],
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  { suffixes: ['.native', ''], count: 5, diagnostics: [] },
  { suffixes: ['.native'], count: 4, diagnostics: ['entry.mts:5:33 TS2307'] },
])(
  'honors ordered module suffixes across declarations, aliases and conditional targets (%#)',
  async ({ suffixes, count, diagnostics }) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-module-suffixes-'));
    try {
      writeFixtureRepo(root, {
        'base.json': JSON.stringify({ compilerOptions: { moduleSuffixes: suffixes } }),
        'tsconfig.json': JSON.stringify({
          extends: './base.json',
          compilerOptions: { ...options, ...node, paths: { '#alias': ['./alias.ts'] } },
        }),
        'package.json': JSON.stringify({
          name: 'palette',
          type: 'module',
          imports: { '#draw': './private.js' },
          exports: { types: './api.d.mts', default: './decoy.js' },
        }),
        'entry.mts': `import { draw as relative } from './module.js';
import { draw as alias } from '#alias';
import { draw as privateDraw } from '#draw';
import { draw as publicDraw } from 'palette';
import { draw as fallback } from './plain.js';
export function render() { return relative() + alias() + privateDraw() + publicDraw() + fallback(); }
`,
        'module.ts': draw,
        'module.native.ts': draw,
        'alias.ts': draw,
        'alias.native.ts': draw,
        'private.ts': draw,
        'private.native.ts': draw,
        'api.d.mts': 'export declare function draw(): number;\n',
        'api.native.d.mts': 'export declare function draw(): number;\n',
        'decoy.ts': draw,
        'plain.ts': draw,
      });
      const { counts } = await compareProject(root, {}, diagnostics);
      assert.equal(counts.IMPORTS, count);
      assert.equal(counts.CALLS, count);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each([node, bundler])(
  'tries typed file substitutions before the next path under $module',
  async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-typed-files-'));
    try {
      const signature = 'export declare function draw(): number;\n';
      writeFixtureRepo(root, {
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            ...options,
            ...mode,
            allowJs: true,
            allowImportingTsExtensions: true,
            jsx: 'preserve',
            moduleSuffixes: ['.native', ''],
            paths: {
              palette: ['./first.ts', './decoy.ts'],
              folder: ['./folder.ts', './fallback.ts'],
              double: ['./double.js', './plain.ts'],
            },
          },
        }),
        'package.json': JSON.stringify({
          type: 'module',
          name: 'pkg',
          imports: { '#private': { types: './first.ts', default: './private.ts' } },
          exports: { types: './second.tsx', default: './public.ts' },
        }),
        'entry.mts': `import { draw as mapped } from 'palette';
import { draw as second } from './second.tsx';
import { draw as modern } from './modern.mts';
import { draw as common } from './common.cts';
import { draw as runtime } from './runtime.ts';
import { draw as local } from '#private';
import { draw as published } from 'pkg';
import { draw as nested } from 'folder';
import { draw as suffixed } from 'double';
export function render() { return mapped() + second() + modern() + common() + runtime(); }
export function fromPackages() { return local() + published(); }
export function fromStems() { return nested() + suffixed(); }
`,
        'first.native.tsx': draw,
        'first.tsx': draw,
        'second.ts': draw,
        'modern.native.d.mts': signature,
        'common.d.cts': signature,
        'runtime.js': draw,
        'decoy.ts': draw,
        'private.ts': draw,
        'public.ts': draw,
        'folder.ts/index.ts': draw,
        'double.js.ts': draw,
        'fallback.ts': draw,
        'plain.ts': draw,
      });
      const { counts } = await compareProject(root);
      assert.equal(counts.IMPORTS, 9);
      assert.equal(counts.CALLS, 9);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each([node, bundler])(
  'substitutes source files for relative declaration names under $module',
  async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-declaration-suffixes-'));
    try {
      const decl = 'export interface Draw { selected: string }';
      const source = 'export interface Draw { selected: number }';
      writeFixtureRepo(root, {
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            ...options,
            ...mode,
            jsx: 'preserve',
            moduleSuffixes: ['.native', ''],
            paths: { '#alias': ['./mapped.d.ts'], '#source': ['./fallback.d.ts'] },
          },
        }),
        'package.json': JSON.stringify({
          name: 'palette',
          imports: { '#private': './private.d.ts' },
          exports: { types: './public.d.ts' },
        }),
        'entry.mts': `import type { Draw as A } from './plain.d.ts';
import type { Draw as B } from './modern.d.mts';
import type { Draw as C } from './legacy.d.cts';
import type { Draw as D } from './view.d.ts';
import type { Draw as E } from './only.d.ts';
import type { Draw as F } from '#alias';
import type { Draw as G } from '#private';
import type { Draw as H } from 'palette';
import type { Draw as I } from '#source';
export function use(a: A, b: B, c: C, d: D, e: E, f: F, g: G, h: H, i: I) {}
`,
        'plain.ts': source,
        'plain.native.d.ts': decl,
        'modern.mts': source,
        'modern.native.mts': source,
        'modern.native.d.mts': decl,
        'legacy.cts': source,
        'legacy.native.d.cts': decl,
        'view.tsx': source,
        'view.native.d.ts': decl,
        'only.native.d.ts': decl,
        'only.d.ts': decl,
        'mapped.ts': source,
        'mapped.native.d.ts': decl,
        'private.ts': source,
        'private.native.d.ts': decl,
        'public.ts': source,
        'public.native.d.ts': decl,
        'fallback.ts': source,
      });
      const { counts } = await compareProject(root);
      assert.equal(counts.IMPORTS, 9);
      assert.equal(counts.USES, 9);
      assert.equal(counts.CALLS, 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('reselects files after inherited suffix and JavaScript options change', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-inherited-options-'));
  try {
    const fixture = await createFileResultsFixture(
      root,
      {
        'base.json': JSON.stringify({
          compilerOptions: { moduleSuffixes: ['.native', ''], allowJs: false },
        }),
        'tsconfig.json': JSON.stringify({
          extends: './base.json',
          compilerOptions: { ...options, ...node },
        }),
        'package.json': JSON.stringify({
          name: 'palette',
          type: 'module',
          exports: { import: './runtime.js', types: './api.d.ts' },
        }),
        'entry.mts':
          "import { draw as relative } from './module.js';\nimport { draw } from 'palette';\nexport function render() { return relative() + draw(); }\n",
        'module.ts': draw,
        'module.native.ts': draw,
        'runtime.js': draw,
        'api.d.ts': 'export declare function draw(): number;\n',
      },
      bundledParseWorker,
    );
    const before = Array.from((await readJsResolutionInputs(fixture.repo)).settings);
    for (const [cache, relative, api] of [
      ['cold', 'module.native.ts', 'api.d.ts'],
      ['reuse', 'module.native.ts', 'api.d.ts'],
      ['reuse', 'module.ts', 'runtime.js'],
      ['none', 'module.ts', 'runtime.js'],
    ] as const) {
      if (cache === 'reuse' && api === 'runtime.js') {
        await writeFile(
          path.join(fixture.repo, 'base.json'),
          JSON.stringify({ compilerOptions: { moduleSuffixes: [''], checkJs: true } }),
        );
        assert.notDeepEqual(
          Array.from((await readJsResolutionInputs(fixture.repo)).settings),
          before,
        );
      }
      const trace = compilerImportTrace(fixture.repo, path.join(fixture.repo, 'tsconfig.json')).get(
        path.join(fixture.repo, 'entry.mts'),
      );
      assert.equal(trace?.get('./module.js'), path.join(fixture.repo, relative));
      assert.equal(trace?.get('palette'), path.join(fixture.repo, api));
      const result = await fixture.run(cache);
      if (cache === 'reuse') assert.equal(result.reparsedFileCount, 0);
      assert.deepEqual(
        Array.from(result.graph.iterRelationshipsByType('IMPORTS'), (edge) => [
          edge.sourceId,
          edge.targetId,
        ]).sort(),
        [relative, api].map((file) => ['File:entry.mts', 'File:' + file]).sort(),
      );
      assert.deepEqual(
        Array.from(result.graph.iterRelationshipsByType('CALLS'), (edge) => [
          edge.sourceId,
          edge.targetId,
        ]).sort(),
        [relative, api]
          .map((file) => ['Function:entry.mts:render', 'Function:' + file + ':draw'])
          .sort(),
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['paint', '#paint'])(
  'requires the projects that own a file to agree on the target of %s',
  async (specifier) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-project-target-'));
    const a = 'tsconfig.a.json';
    const b = 'tsconfig.b.json';
    const config = (suffix: string, allowJs: boolean) =>
      JSON.stringify({
        files: ['entry.ts'],
        compilerOptions: {
          ...options,
          ...bundler,
          allowJs,
          paths: { [specifier]: ['./selected.js'] },
          moduleSuffixes: [suffix],
        },
      });
    try {
      const fixture = await createFileResultsFixture(
        root,
        {
          'tsconfig.json': JSON.stringify({
            files: [],
            references: [{ path: './' + a }, { path: './' + b }],
            ...(specifier === '#paint' && {
              compilerOptions: { paths: { '#paint': ['./override.ts'] } },
            }),
          }),
          [a]: config('', false),
          [b]: config('', true),
          'package.json': JSON.stringify({ name: 'paint', type: 'module', exports: './decoy.js' }),
          'entry.ts': `import { draw } from '${specifier}';\nexport function render() { return draw(); }\n`,
          'selected.ts': draw,
          'selected.native.ts': draw,
          'override.ts': draw,
          'decoy.ts': draw,
        },
        bundledParseWorker,
      );
      const from = path.join(fixture.repo, 'entry.ts');
      const target = (file: string) =>
        compilerImportTrace(fixture.repo, path.join(fixture.repo, file)).get(from)?.get(specifier);
      const selected = path.join(fixture.repo, 'selected.ts');
      assert.equal(target(a), selected);
      assert.equal(target(b), selected);
      const check = async (cache: 'cold' | 'reuse' | 'none', agrees: boolean) => {
        const result = await fixture.run(cache);
        if (cache === 'reuse') assert.equal(result.reparsedFileCount, 0);
        assert.deepEqual(
          edgeIds(result.graph, 'IMPORTS'),
          agrees ? [['File:entry.ts', 'File:selected.ts']] : [],
        );
        assert.deepEqual(
          edgeIds(result.graph, 'CALLS'),
          agrees ? [['Function:entry.ts:render', 'Function:selected.ts:draw']] : [],
        );
      };
      await check('cold', true);
      await check('reuse', true);
      await writeFile(path.join(fixture.repo, b), config('.native', true));
      assert.equal(target(b), path.join(fixture.repo, 'selected.native.ts'));
      await check('reuse', false);
      await check('none', false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each([node, bundler])(
  'resolves arbitrary extension declarations before same-name files under $module',
  async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-asset-declarations-'));
    try {
      const files: Record<string, string> = {
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            ...options,
            ...mode,
            allowArbitraryExtensions: true,
            resolveJsonModule: true,
            moduleSuffixes: ['.native', ''],
            paths: { icons: ['./button.svg'] },
          },
        }),
        'package.json': JSON.stringify({
          name: 'pkg',
          type: 'module',
          imports: { '#image': './private.png' },
          exports: { './photo': './public.png' },
        }),
        'entry.mts': `import {draw as css} from './theme.css';
import {draw as json} from './tokens.json';
import {draw as linked} from 'icons';
import {draw as priv} from '#image';
import {draw as pub} from 'pkg/photo';
export function paint() { return css() + json() + linked() + priv() + pub(); }`,
        'tokens.json': '{"draw":1}',
      };
      const signature = 'export declare function draw(): number;';
      for (const [stem, ext] of [
        ['theme', 'css'],
        ['tokens', 'json'],
        ['button', 'svg'],
        ['private', 'png'],
        ['public', 'png'],
      ]) {
        files[`${stem}.d.${ext}.native.ts`] = signature;
        files[`${stem}.d.${ext}.ts`] = signature;
        files[`${stem}.${ext}.ts`] = draw;
      }
      writeFixtureRepo(root, files);
      const { counts } = await compareProject(root);
      assert.equal(counts.IMPORTS, 5);
      assert.equal(counts.CALLS, 5);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

const packageOptions = (compilerOptions: object) =>
  JSON.stringify({ extends: './base.json', compilerOptions });
const dependency = (types: string) =>
  JSON.stringify({
    name: '@demo/palette',
    exports: { '.': './public.js', './hidden': null, './tool': './mapped.js' },
    types,
    main: './main.js',
    module: './decoy.js',
  });
const packageFiles = {
  'base.json': JSON.stringify({
    compilerOptions: {
      ...options,
      ...bundler,
      paths: { '#alias': ['./alias.ts'] },
      resolvePackageJsonImports: false,
      resolvePackageJsonExports: true,
    },
  }),
  'tsconfig.json': packageOptions({ resolvePackageJsonExports: false }),
  'package.json': JSON.stringify({
    name: 'drawing',
    workspaces: ['packages/*'],
    imports: {
      '#alias': './decoy.js',
      '#local': './local.js',
      '#linked': '@demo/palette/tool',
      '#unsafe': '../escape.js',
    },
    exports: './self.js',
  }),
  'entry.ts': `import { draw as ali } from '#alias';
import { draw as loc } from '#local';
import { draw as own } from 'drawing';
import { draw as dep } from '@demo/palette';
import { draw as hid } from '@demo/palette/hidden';
import { draw as lnk } from '#linked';
import { draw as bad } from '#unsafe';
export function render() { return ali() + loc() + own() + dep() + hid() + lnk() + bad(); }
`,
  'alias.ts': draw,
  'decoy.ts': draw,
  'local.ts': draw,
  'self.ts': draw,
  'index.ts': draw,
  'escape.ts': draw,
  'packages/lib/package.json': dependency('./types.ts'),
  'packages/lib/public.ts': draw,
  'packages/lib/types.ts': draw,
  'packages/lib/main.ts': draw,
  'packages/lib/decoy.ts': draw,
  'packages/lib/hidden.ts': draw,
  'packages/lib/tool.ts': draw,
  'packages/lib/mapped.ts': draw,
};

it('replays package options across inherited flags, overrides and entry edits', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-package-options-'));
  try {
    const fixture = await createFileResultsFixture(root, packageFiles, bundledParseWorker);
    const settings = async () => Array.from((await readJsResolutionInputs(fixture.repo)).settings);
    const edit = async (file: string, content: string) => {
      const before = await settings();
      await writeFile(path.join(fixture.repo, file), content);
      assert.notDeepEqual(await settings(), before);
    };
    const check = async (cache: 'cold' | 'reuse', count: number, blocked: number[]) => {
      const diagnostics = blocked.map((line) => 'entry.ts:' + line + ':28 TS2307');
      const { pipeline, counts } = await compareProject(fixture.repo, {}, diagnostics);
      assert.equal(counts.IMPORTS, count);
      assert.equal(counts.CALLS, count);
      const replay = await fixture.run(cache);
      for (const kind of ['IMPORTS', 'CALLS', 'USES'] as const) {
        assert.deepEqual(edgeIds(replay.graph, kind), edgeIds(pipeline.graph, kind));
      }
      if (cache === 'reuse') {
        assert.equal(replay.reparsedFileCount, 0);
        assert.equal(replay.parseCacheHitFileCount, 14);
      }
    };
    // Inherit imports=false, override exports=true. Paths and self-name still work.
    await check('cold', 4, [2, 6, 7]);
    await edit(
      'tsconfig.json',
      packageOptions({
        resolvePackageJsonImports: true,
        resolvePackageJsonExports: false,
      }),
    );
    await check('reuse', 6, [7]);
    await edit('packages/lib/package.json', dependency('./main.ts'));
    await check('reuse', 6, [7]);
    await edit('tsconfig.json', packageOptions({ resolvePackageJsonImports: true }));
    await check('reuse', 5, [5, 7]);
    // The NodeNext loader consults both maps despite explicit false.
    await edit('tsconfig.json', packageOptions({ ...node, resolvePackageJsonExports: false }));
    await check('reuse', 5, [5, 7]);
    // In TS7, CommonJS without an explicit resolution mode uses both maps.
    await edit(
      'tsconfig.json',
      JSON.stringify({ compilerOptions: { ...options, module: 'CommonJS' } }),
    );
    await check('reuse', 5, [5, 7]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([bundler, node])(
  'uses declarations and main before module in $module dependencies without exports',
  async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-no-exports-'));
    try {
      const fields = { main: './main.js', module: './decoy.js' };
      writeFixtureRepo(root, {
        'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...mode } }),
        'package.json': JSON.stringify({
          name: '@demo/host',
          type: 'module',
          workspaces: ['packages/*'],
        }),
        'index.ts': draw,
        'unlinked.ts': `import { draw } from '@demo/host';
import { draw as deep } from '@demo/host/index.js';
export function refused() { return draw() + deep(); }`,
        'entry.ts': `import { draw as typed } from '@demo/lib';
import { draw as plain } from '@demo/code';
export function render() { return typed() + plain(); }
`,
        'packages/lib/package.json': JSON.stringify({
          name: '@demo/lib',
          ...fields,
          types: './types.ts',
        }),
        'packages/lib/types.ts': draw,
        'packages/lib/main.ts': draw,
        'packages/lib/decoy.ts': draw,
        'packages/code/package.json': JSON.stringify({ name: '@demo/code', ...fields }),
        'packages/code/main.ts': draw,
        'packages/code/decoy.ts': draw,
      });
      const { pipeline } = await compareProject(root, {}, [
        'unlinked.ts:1:21 TS2307',
        'unlinked.ts:2:29 TS2307',
      ]);
      assert.deepEqual(edgeIds(pipeline.graph, 'IMPORTS'), [
        ['File:entry.ts', 'File:packages/code/main.ts'],
        ['File:entry.ts', 'File:packages/lib/types.ts'],
      ]);
      assert.deepEqual(edgeIds(pipeline.graph, 'CALLS'), [
        ['Function:entry.ts:render', 'Function:packages/code/main.ts:draw'],
        ['Function:entry.ts:render', 'Function:packages/lib/types.ts:draw'],
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each([node, { module: 'Node16', moduleResolution: 'Node16' }, bundler])(
  'resolves workspace subpaths without exports by the $module import site',
  async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-package-subpaths-'));
    try {
      const source = `import { draw as file } from 'pkg/feature';
import { draw as path } from 'pkg/folder';
export function render() { return file() + path(); }`;
      writeFixtureRepo(root, {
        'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...mode } }),
        'package.json': JSON.stringify({ type: 'module', workspaces: ['packages/*'] }),
        'entry.mts': source,
        'entry.cts': source,
        'formats.cts':
          "import { draw } from 'pkg/modern'; export function render() { return draw(); }",
        'explicit.ts': `import { draw as file } from 'pkg/feature.js';
import { draw as path } from 'pkg/folder/index.js';
import { draw as mapped } from 'mapped/feature';
export function render() { return file() + path() + mapped(); }`,
        'packages/pkg/package.json': JSON.stringify({ name: 'pkg' }),
        'packages/pkg/feature.ts': draw,
        'packages/pkg/folder/index.ts': draw,
        'packages/pkg/modern.mts': draw,
        'packages/mapped/package.json': JSON.stringify({
          name: 'mapped',
          exports: { './feature': './selected.js' },
        }),
        'packages/mapped/selected.ts': draw,
        'packages/mapped/feature.ts': draw,
      });
      const exact = mode.moduleResolution !== 'Bundler';
      const diagnostics = ['formats.cts:1:21 TS2307'];
      if (exact) diagnostics.push('entry.mts:1:29 TS2307', 'entry.mts:2:29 TS2307');
      const { counts } = await compareProject(root, {}, diagnostics);
      assert.equal(counts.IMPORTS, exact ? 5 : 7);
      assert.equal(counts.CALLS, exact ? 5 : 7);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each([node, bundler])(
  'uses nested manifests for $module package subpaths after direct files and paths',
  async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-nested-package-'));
    try {
      const source = `import { draw as name } from 'pkg/theme';
import { draw as twin } from 'pkg/sibling';
import { draw as main } from 'pkg/tool';
import { draw as path } from 'pkg/path';
import { draw as move } from 'pkg/tool/../paint.js';
import { draw as flat } from 'pkg/./direct.js';
import { draw as miss } from 'pkg/empty';
import { draw as exit } from 'pkg/../escape.js';
import { draw as back } from 'pkg/../pkg/back.js';
import { draw as loop } from 'pkg/loop';
import { draw as away } from 'pkg/outside';
import { draw as root } from 'pkg/absolute';
import { draw as self } from 'pkg/self';
import { draw as deep } from 'pkg/deep';
import { draw as none } from 'pkg/none';
export function render() { return name() + twin() + main() + path() + move() + flat() + miss() + exit() + back() + loop() + away() + root() + self() + deep() + none(); }`;
      writeFixtureRepo(root, {
        'tsconfig.json': JSON.stringify({
          compilerOptions: { ...options, ...mode, paths: { 'pkg/path': ['./alias.ts'] } },
        }),
        'package.json': JSON.stringify({ type: 'module', workspaces: ['packages/*'] }),
        'entry.mts': source,
        'entry.cts': source,
        'alias.ts': draw,
        'packages/escape.ts': draw,
        'packages/pkg/package.json': JSON.stringify({ name: 'pkg' }),
        'packages/pkg/theme/package.json': JSON.stringify({
          typings: './selected.ts',
          types: './decoy.ts',
          main: './runtime.js',
        }),
        'packages/pkg/theme/selected.ts': draw,
        'packages/pkg/theme/decoy.ts': draw,
        'packages/pkg/theme/runtime.ts': draw,
        'packages/pkg/theme/index.ts': draw,
        'packages/pkg/sibling.ts': draw,
        'packages/pkg/sibling/package.json': JSON.stringify({ types: './selected.ts' }),
        'packages/pkg/sibling/selected.ts': draw,
        'packages/pkg/tool/package.json': JSON.stringify({ main: './selected.js' }),
        'packages/pkg/tool/selected.ts': draw,
        'packages/pkg/tool/index.ts': draw,
        'packages/pkg/path/package.json': JSON.stringify({ types: './decoy.ts' }),
        'packages/pkg/path/decoy.ts': draw,
        'packages/pkg/paint.ts': draw,
        'packages/pkg/back.ts': draw,
        'packages/pkg/loop/package.json': JSON.stringify({ types: './' }),
        'packages/pkg/loop/index.ts': draw,
        'packages/pkg/loop.ts': draw,
        'packages/pkg/self/package.json': JSON.stringify({ main: './' }),
        'packages/pkg/self/index.ts': draw,
        'packages/pkg/self.ts': draw,
        'packages/pkg/deep/package.json': JSON.stringify({ main: './' }),
        'packages/pkg/deep/index/index.ts': draw,
        'packages/pkg/none/package.json': JSON.stringify({ types: './absent.ts' }),
        'packages/pkg/none/index/index.ts': draw,
        'packages/pkg/outside/package.json': JSON.stringify({
          types: '../../escape.ts',
          main: './runtime.js',
        }),
        'packages/pkg/outside/runtime.ts': draw,
        'packages/pkg/outside/index.ts': draw,
        'packages/pkg/absolute/package.json': JSON.stringify({
          types: '/gitnexus-absent.ts',
          main: './runtime.js',
        }),
        'packages/pkg/absolute/runtime.ts': draw,
        'packages/pkg/absolute/index.ts': draw,
        'packages/pkg/direct.ts': draw,
        'packages/pkg/empty/package.json': JSON.stringify({ main: './absent.js' }),
        'packages/pkg/empty/index.ts': draw,
      });
      const exact = mode.moduleResolution === 'NodeNext';
      const diagnostics = ['entry.cts', 'entry.mts'].flatMap((file) =>
        [8, 14, 15].map((line) => file + ':' + line + ':29 TS2307'),
      );
      if (exact)
        diagnostics.push(
          'entry.mts:7:29 TS2307',
          'entry.mts:11:29 TS2307',
          'entry.mts:12:29 TS2307',
        );
      const { counts } = await compareProject(root, {}, diagnostics);
      assert.equal(counts.IMPORTS, exact ? 21 : 24);
      assert.equal(counts.CALLS, exact ? 21 : 24);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('rechecks nested types beyond the package scan without changing native loaders', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-deep-types-'));
  try {
    const subpath = 'pkg/' + 'd/'.repeat(24) + 'theme';
    const folder = 'packages/' + subpath;
    const manifest = (entry: string) =>
      JSON.stringify({ types: './' + entry, main: './runtime.js' });
    const files = {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { ...options, ...bundler, resolvePackageJsonExports: false },
      }),
      'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
      'entry.ts': `import { draw } from '${subpath}'; export function paint() { return draw(); }`,
      'packages/pkg/package.json': JSON.stringify({ name: 'pkg' }),
      [folder + '/package.json']: manifest('first.ts'),
      [folder + '/first.ts']: draw,
      [folder + '/second.ts']: draw,
      [folder + '/index.ts']: draw,
      [folder + '/runtime.js']: 'exports.draw = () => 0;',
    };
    const fixture = await createFileResultsFixture(root, files, bundledParseWorker);
    const allFilePaths = new Set(Object.keys(files));
    const settings = async () =>
      Array.from(
        (
          await readJsResolutionInputs(fixture.repo, undefined, {
            files: Object.keys(files),
            providers: [],
          })
        ).settings,
      );
    const before = await settings();
    const check = async (cache: 'cold' | 'reuse', entry: string) => {
      const ctx = {
        allFilePaths,
        tsconfigs: null,
        workspacePackages: await loadNodeWorkspacePackages(fixture.repo, { fresh: true }),
      };
      assert.equal(resolveTsModule(subpath, { ...ctx, fromFile: 'app.mjs' }), null);
      assert.equal(
        resolveTsModule(subpath, { ...ctx, fromFile: 'app.cjs', loader: 'require' }),
        folder + '/runtime.js',
      );
      assert.equal(
        resolveTsModule(subpath, { ...ctx, fromFile: 'entry.ts' }),
        folder + '/' + entry,
      );
      const { pipeline } = await compareProject(fixture.repo);
      const replay = await fixture.run(cache);
      for (const kind of ['IMPORTS', 'CALLS'] as const)
        assert.deepEqual(edgeIds(replay.graph, kind), edgeIds(pipeline.graph, kind));
      assert.deepEqual(edgeIds(replay.graph, 'CALLS'), [
        ['Function:entry.ts:paint', 'Function:' + folder + '/' + entry + ':draw'],
      ]);
      if (cache === 'reuse') assert.equal(replay.reparsedFileCount, 0);
    };
    await check('cold', 'first.ts');
    await writeFile(path.join(fixture.repo, folder, 'package.json'), manifest('second.ts'));
    assert.notDeepEqual(await settings(), before);
    await check('reuse', 'second.ts');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('uses legacy dependency entries without package maps for Node10', async () => {
  // TS7 removed Node10. Keep its historical resolution separate from TS5108 recovery.
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-node10-'));
  try {
    writeFixtureRepo(root, packageFiles);
    const ctx = {
      allFilePaths: new Set(Object.keys(packageFiles)),
      fromFile: 'entry.ts',
      tsconfigs: { scopes: [{ dir: '', paths: [], baseUrl: null, moduleResolution: 'node10' }] },
      workspacePackages: await loadNodeWorkspacePackages(root),
    };
    assert.equal(resolveTsModule('#local', ctx), null);
    assert.equal(resolveTsModule('drawing', ctx), null);
    assert.equal(resolveTsModule('@demo/palette', ctx), 'packages/lib/types.ts');
    assert.equal(resolveTsModule('@demo/palette/hidden', ctx), 'packages/lib/hidden.ts');
    assert.equal(resolveTsModule('@demo/palette/tool', ctx), 'packages/lib/tool.ts');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([bundler, node, { module: 'Node16', moduleResolution: 'Node16' }])(
  'resolves $module private redirects through the same compiler project',
  async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-private-redirects-'));
    try {
      const files = {
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            ...options,
            ...mode,
            paths: { '#path': ['./aliased.ts'], tools: ['./tools.ts'] },
          },
        }),
        'package.json': JSON.stringify({
          name: 'drawing',
          type: 'module',
          imports: {
            '#': './decoy.js',
            '#/item': './item.js',
            '#alias': '#next',
            '#next': '#direct',
            '#direct': './inside.js',
            '#redirect': '#path',
            '#path': './decoy.js',
            '#package': 'tools',
            '#public/*': '#internal/*',
            '#internal/*': './*.js',
          },
        }),
        'entry.ts': `import { draw as bad } from '#';
import { draw as slh } from '#/item';
import { draw as red } from '#alias';
import { draw as pth } from '#redirect';
import { draw as ext } from '#package';
import { draw as key } from '#public/paint';
export function render() { return bad() + slh() + red() + pth() + ext() + key(); }
`,
        'decoy.ts': draw,
        'item.ts': draw,
        'inside.ts': draw,
        'aliased.ts': draw,
        'tools.ts': draw,
        'paint.ts': draw,
      };
      writeFixtureRepo(root, files);
      const diagnostics = ['entry.ts:1:28 TS2307'];
      if (mode.module === 'Node16') diagnostics.push('entry.ts:2:28 TS2307');
      const { counts } = await compareProject(root, {}, diagnostics);
      assert.equal(counts.IMPORTS, 6 - diagnostics.length);
      assert.equal(counts.CALLS, 6 - diagnostics.length);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('stops cyclic and expanding private redirects without guessing an alternative', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-private-cycles-'));
  try {
    writeFixtureRepo(root, {
      'package.json': JSON.stringify({
        imports: { '#a': '#b', '#b': ['#a', './decoy.js'], '#grow/*': '#grow/x*' },
      }),
      'decoy.ts': draw,
    });
    const ctx = {
      allFilePaths: new Set(['entry.ts', 'decoy.ts']),
      fromFile: 'entry.ts',
      tsconfigs: null,
      workspacePackages: await loadNodeWorkspacePackages(root),
    };
    assert.equal(resolveTsModule('#a', ctx), null);
    assert.equal(resolveTsModule('#grow/x', ctx), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([bundler, node])(
  'distinguishes invalid package targets from explicit null in $module',
  async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-package-array-'));
    try {
      const files = {
        'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...mode } }),
        'package.json': JSON.stringify({
          type: 'module',
          name: 'palette',
          imports: {
            '#invalid': ['../escape.js', './chosen.js'],
            '#blocked': [null, './decoy.js'],
            '#fragment': './decoy.js#test',
            '#condition': { import: '../escape.js', default: './fallback.js' },
          },
          exports: {
            './invalid': ['../escape.js', './public.js'],
            './missing': ['./missing.js', './other.js'],
            './query': './decoy.js?v=1',
            './blocked': [null, './decoy.js'],
          },
        }),
        'entry.ts': `import { draw as inv } from '#invalid';
import { draw as blk } from '#blocked';
import { draw as frg } from '#fragment';
import { draw as alt } from '#condition';
import { draw as pub } from 'palette/invalid';
import { draw as opt } from 'palette/missing';
import { draw as qry } from 'palette/query';
import { draw as nil } from 'palette/blocked';
import { draw as rel } from './decoy.js#test';
export function render() {
  return inv() + blk() + frg() + alt() + pub() + opt() + qry() + nil() + rel();
}
`,
        'decoy.ts': draw,
        'chosen.ts': draw,
        'fallback.ts': draw,
        'public.ts': draw,
        'other.ts': draw,
      };
      writeFixtureRepo(root, files);
      const diagnostics = [2, 3, 7, 8, 9].map((line) => 'entry.ts:' + line + ':28 TS2307');
      const { counts } = await compareProject(root, {}, diagnostics);
      assert.equal(counts.IMPORTS, 4);
      assert.equal(counts.CALLS, 4);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('preserves declarations beside implementations selected by private imports and exports', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-package-declarations-'));
  try {
    const files: Record<string, string> = {
      'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node } }),
      'package.json': JSON.stringify({
        name: 'palette',
        exports: {
          '.': { types: './api.d.ts', default: './other.js' },
          './tiles/*': { types: './tiles/*.d.ts', default: './other.js' },
        },
        imports: {
          '#paint': { types: './paint.d.ts', default: './other.js' },
          '#icons/*': { types: './icons/*.d.ts', default: './other.js' },
          '#fonts/*': { types: './fonts/*/*.d.ts', default: './other.js' },
          '#unused': { types: './unused.d.ts', default: './other.js' },
        },
      }),
      'entry.ts': `import {draw} from '#paint';
import {draw as icon} from '#icons/star';
import {draw as font} from '#fonts/serif';
import {draw as api} from 'palette';
import {draw as tile} from 'palette/tiles/color';
export function render() { return draw() + icon() + font() + api() + tile(); }
export function refused() { return hidden(); }`,
      'other.ts': draw,
      'unused.ts': draw,
      'unused.d.ts': 'export {}; declare global { function hidden(): number }',
    };
    const targets = ['api', 'fonts/serif/serif', 'icons/star', 'paint', 'tiles/color'];
    for (const stem of targets) {
      files[stem + '.ts'] = draw;
      files[stem + '.d.ts'] = 'export declare function draw(): number;';
    }
    writeFixtureRepo(root, files);
    const { pipeline } = await compareProject(root, {}, ['entry.ts:7:35 TS2304']);
    assert.deepEqual(
      edgeIds(pipeline.graph, 'IMPORTS'),
      targets.map((stem) => ['File:entry.ts', 'File:' + stem + '.d.ts']),
    );
    assert.deepEqual(
      edgeIds(pipeline.graph, 'CALLS'),
      targets.map((stem) => ['Function:entry.ts:render', 'Function:' + stem + '.d.ts:draw']),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([node, bundler])(
  'keeps $moduleResolution package directory declarations beside implementation siblings',
  async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-directory-declarations-'));
    try {
      const suffix = mode.moduleResolution === 'Bundler' ? '.native' : '';
      const theme = 'packages/pkg/theme';
      const tool = 'packages/pkg/tool';
      const files: Record<string, string> = {
        'tsconfig.json': JSON.stringify({
          compilerOptions: { ...options, ...mode, moduleSuffixes: [suffix] },
        }),
        'package.json': JSON.stringify({ type: 'module', workspaces: ['packages/*'] }),
        'packages/pkg/package.json': JSON.stringify({ name: 'pkg' }),
        [theme + '/package.json']: JSON.stringify({ types: './api.d.ts', main: './other.d.ts' }),
        [tool + '/package.json']: JSON.stringify({ main: './api.d.mts' }),
        'loose/package.json': JSON.stringify({ types: './api.d.ts' }),
        'packages/closed/package.json': JSON.stringify({ name: 'closed', exports: './root.js' }),
        'packages/closed/sub/package.json': JSON.stringify({ types: './api.d.ts' }),
        'entry.ts': `import { draw } from 'pkg/theme';
import { draw as paint } from 'pkg/tool';
export function render() { return draw() + paint(); }`,
        [theme + '/index' + suffix + '.ts']: draw,
        [tool + '/index' + suffix + '.ts']: draw,
      };
      const targets = [theme + '/api' + suffix + '.d.ts', tool + '/api' + suffix + '.d.mts'];
      for (const file of [
        ...targets,
        theme + '/api.d.ts',
        theme + '/other' + suffix + '.d.ts',
        theme + '/neighbor' + suffix + '.d.ts',
        'loose/api' + suffix + '.d.ts',
        'packages/closed/sub/api' + suffix + '.d.ts',
      ]) {
        files[file] = 'export declare function draw(): number;';
        files[file.replace('.d.', '.')] = draw;
      }
      writeFixtureRepo(root, files);
      const { pipeline } = await compareProject(root, { workerPoolSize: 1 });
      assert.deepEqual(
        edgeIds(pipeline.graph, 'IMPORTS'),
        targets.map((file) => ['File:entry.ts', 'File:' + file]),
      );
      assert.deepEqual(
        edgeIds(pipeline.graph, 'CALLS'),
        targets.map((file) => ['Function:entry.ts:render', 'Function:' + file + ':draw']),
      );
      const walked = await walkRepositoryPaths(root);
      assert.deepEqual(
        walked
          .map((file) => file.path)
          .filter((file) => file.includes('.d.'))
          .sort(),
        targets,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('respects the loader when scanning directory declaration siblings behind exports', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-directory-visibility-'));
  try {
    const target = 'packages/pkg/tool/api.d.ts';
    writeFixtureRepo(root, {
      'package.json': JSON.stringify({ type: 'module', workspaces: ['packages/*'] }),
      'packages/pkg/package.json': JSON.stringify({ name: 'pkg', exports: './root.js' }),
      'packages/pkg/tool/package.json': JSON.stringify({ types: './api.d.ts' }),
      [target]: 'export declare function draw(): number;',
      'packages/pkg/tool/api.ts': draw,
      'entry.ts':
        "import { draw } from 'pkg/tool'; function base(){return 1;} export function render(){ return base() + draw(); }",
    });
    for (const mode of [bundler, node, { module: 'Node16', moduleResolution: 'Node16' }]) {
      const compilerOptions = { ...options, ...mode, resolvePackageJsonExports: false };
      await writeFile(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions }));
      const visible = mode === bundler;
      const { pipeline } = await compareProject(
        root,
        { workerPoolSize: 1 },
        visible ? [] : ['entry.ts:1:21 TS2307'],
      );
      assert.deepEqual(
        edgeIds(pipeline.graph, 'IMPORTS'),
        visible ? [['File:entry.ts', 'File:' + target]] : [],
      );
      assert.deepEqual(edgeIds(pipeline.graph, 'CALLS'), [
        ['Function:entry.ts:render', 'Function:entry.ts:base'],
        ...(visible ? [['Function:entry.ts:render', 'Function:' + target + ':draw']] : []),
      ]);
      const walked = await walkRepositoryPaths(root);
      assert.equal(
        walked.some((file) => file.path === target),
        visible,
        mode.moduleResolution,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('refreshes declaration mappings in standalone walks at every package depth', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-standalone-companions-'));
  const deep = 'sub/'.repeat(26);
  try {
    const manifest = JSON.stringify({ imports: { '#paint': './paint.d.ts' } });
    for (const dir of ['', deep]) {
      writeFixtureRepo(root, {
        [dir + 'package.json']: manifest,
        [dir + 'paint.ts']: draw,
        [dir + 'paint.d.ts']: 'export declare function draw(): number;',
      });
    }
    const declarations = async () =>
      (await walkRepositoryPaths(root))
        .map((file) => file.path)
        .filter((name) => name.endsWith('.d.ts'))
        .sort();
    assert.deepEqual(await declarations(), ['paint.d.ts', deep + 'paint.d.ts']);
    await writeFile(path.join(root, 'package.json'), '{}');
    assert.deepEqual(await declarations(), [deep + 'paint.d.ts']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([{}, { allowJs: true }])(
  'propagates referenced compiler projects through transitive script imports (%#)',
  async (solution) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-solution-closure-'));
    try {
      const app = 'tsconfig.app.json';
      const source =
        "import { draw } from './paint.js'; export function render() { return draw(); }";
      writeFixtureRepo(root, {
        'tsconfig.json': JSON.stringify({
          compilerOptions: solution,
          files: [],
          references: [{ path: './' + app }],
        }),
        [app]: JSON.stringify({
          files: ['entry.js'],
          compilerOptions: { ...options, ...bundler, allowJs: true, checkJs: true },
        }),
        'entry.js': "import './bridge.js';",
        'bridge.js': source,
        'outside.js': source,
        'paint.d.ts': 'export declare function draw(): void;',
      });
      const trace = compilerImportTrace(root, path.join(root, app));
      assert.equal(
        trace.get(path.join(root, 'bridge.js'))?.get('./paint.js'),
        path.join(root, 'paint.d.ts'),
      );
      assert.equal(trace.has(path.join(root, 'outside.js')), false);
      const { graph } = await runPipelineFromRepo(root, () => {});
      assert.deepEqual(edgeIds(graph, 'IMPORTS'), [
        ['File:bridge.js', 'File:paint.d.ts'],
        ['File:entry.js', 'File:bridge.js'],
      ]);
      assert.deepEqual(edgeIds(graph, 'CALLS'), [
        ['Function:bridge.js:render', 'Function:paint.d.ts:draw'],
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('keeps source substitutions for compiler-selected CommonJS scripts under NodeNext', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-cjs-output-'));
  try {
    const source = "const { draw } = require('./paint'); function render() { return draw(); }";
    writeFixtureRepo(root, {
      'tsconfig.json': JSON.stringify({
        files: ['src/entry.js'],
        compilerOptions: {
          ...node,
          allowJs: true,
          rootDir: 'src',
          outDir: 'dist',
          types: [],
        },
      }),
      'package.json': JSON.stringify({ type: 'commonjs' }),
      'src/entry.js': source,
      'src/outside.js': source,
      'src/launcher.cjs': source,
      'src/paint.ts': draw,
    });
    const selected = compilerImportTrace(root, path.join(root, 'tsconfig.json')).get(
      path.join(root, 'src/entry.js'),
    );
    assert.equal(selected?.get('./paint'), path.join(root, 'src/paint.ts'));
    const { graph } = await runPipelineFromRepo(root, () => {});
    assert.deepEqual(edgeIds(graph, 'IMPORTS'), [['File:src/entry.js', 'File:src/paint.ts']]);
    assert.deepEqual(edgeIds(graph, 'CALLS'), [
      ['Function:src/entry.js:render', 'Function:src/paint.ts:draw'],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([true, false])(
  'uses the legacy main of a linked root with exports %s when a nested project disables them',
  async (declaresExports) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-linked-legacy-'));
    try {
      const name = '@demo/host';
      const from = 'nested/entry.ts';
      const config = path.join(root, 'tsconfig.json');
      writeFixtureRepo(root, {
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            ...options,
            ...bundler,
            allowJs: true,
            resolvePackageJsonExports: false,
          },
        }),
        'package.json': JSON.stringify({
          name,
          ...(declaresExports && { exports: './decoy.js' }),
          main: './actual.js',
        }),
        'nested/package.json': '{}',
        [from]: "import { draw } from '@demo/host'; export function render() { return draw(); }",
        'actual.js': draw,
        'decoy.js': draw,
      });
      const check = async (target?: string) => {
        const selected = compilerImportTrace(root, config).get(path.join(root, from))?.get(name);
        assert.equal(selected, target && path.join(root, target));
        const { graph } = await runPipelineFromRepo(root, () => {});
        assert.deepEqual(
          edgeIds(graph, 'IMPORTS'),
          target ? [['File:' + from, 'File:' + target]] : [],
        );
        assert.deepEqual(
          edgeIds(graph, 'CALLS'),
          target ? [['Function:' + from + ':render', 'Function:' + target + ':draw']] : [],
        );
      };
      await check();
      const scope = path.join(root, 'node_modules', '@demo');
      await mkdir(scope, { recursive: true });
      await symlink(root, path.join(scope, 'host'), 'junction');
      await check('actual.js');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('withholds transitive script targets when a second project reaches the shared importer later', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-solution-overlap-'));
  try {
    const app = 'tsconfig.app.json';
    const other = 'tsconfig.lib.json';
    const program = (entry: string, suffixes: string[]) =>
      JSON.stringify({
        files: [entry],
        compilerOptions: { ...options, ...bundler, allowJs: true, moduleSuffixes: suffixes },
      });
    const fixture = await createFileResultsFixture(
      root,
      {
        'tsconfig.json': JSON.stringify({
          files: [],
          references: [{ path: app }, { path: other }],
        }),
        [app]: program('entry.js', ['']),
        [other]: program('z.js', ['.native', '']),
        'entry.js': "import './bridge.js';",
        'z.js': "import './late.js';",
        'late.js': "import './bridge.js';",
        'bridge.js': "import './consumer.js';",
        'consumer.js':
          "import { draw } from './paint.js'; export function render() { return draw(); }",
        'paint.d.ts': 'export declare function draw(): number;',
        'paint.native.d.ts': 'export declare function draw(): string;',
      },
      bundledParseWorker,
    );
    const selected = (config: string) =>
      compilerImportTrace(fixture.repo, path.join(fixture.repo, config))
        .get(path.join(fixture.repo, 'consumer.js'))
        ?.get('./paint.js');
    const target = path.join(fixture.repo, 'paint.d.ts');
    assert.equal(selected(app), target);
    assert.equal(selected(other), path.join(fixture.repo, 'paint.native.d.ts'));
    const check = async (cache: Parameters<typeof fixture.run>[0], agreed: boolean) => {
      const result = await fixture.run(cache);
      if (cache === 'reuse') assert.equal(result.reparsedFileCount, 0);
      assert.deepEqual(
        edgeIds(result.graph, 'IMPORTS').filter(([from]) => from === 'File:consumer.js'),
        agreed ? [['File:consumer.js', 'File:paint.d.ts']] : [],
      );
      assert.deepEqual(
        edgeIds(result.graph, 'CALLS'),
        agreed ? [['Function:consumer.js:render', 'Function:paint.d.ts:draw']] : [],
      );
    };
    await check('cold', false);
    await check('reuse', false);
    await writeFile(path.join(fixture.repo, other), program('z.js', ['']));
    assert.equal(selected(other), target);
    await check('reuse', true);
    await check('none', true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('allows a bundler workspace to provide a bare builtin name while Node keeps its builtin', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-builtin-'));
  try {
    const entry = 'entry.ts';
    const target = 'packages/util/draw.ts';
    writeFixtureRepo(root, {
      'package.json': JSON.stringify({ type: 'module', workspaces: ['packages/*'] }),
      'packages/util/package.json': JSON.stringify({ name: 'util', exports: './draw.ts' }),
      [target]: draw,
      [entry]: "import {draw} from 'util'; export function render() { return draw() }",
      'native.mjs': "import {draw} from 'node:util'; export function native() { return draw() }",
      'runtime.mjs': "import {draw} from 'util'; export function runtime() { return draw() }",
      'decoy.ts': draw,
    });
    const modules = path.join(root, 'node_modules');
    await mkdir(modules, { recursive: true });
    await symlink(path.join(root, 'packages', 'util'), path.join(modules, 'util'), 'junction');
    const config = path.join(root, 'tsconfig.json');
    for (const mode of [bundler, node]) {
      await writeFile(config, JSON.stringify({ compilerOptions: { ...options, ...mode } }));
      if (mode === bundler) {
        const trace = compilerImportTrace(root, config);
        assert.equal(trace.get(path.join(root, entry))?.get('util'), path.join(root, target));
      }
      const { graph } = await runPipelineFromRepo(root, () => {});
      assert.deepEqual(
        edgeIds(graph, 'IMPORTS'),
        mode === bundler ? [['File:' + entry, 'File:' + target]] : [],
      );
      assert.deepEqual(
        edgeIds(graph, 'CALLS'),
        mode === bundler
          ? [['Function:entry.ts:render', 'Function:packages/util/draw.ts:draw']]
          : [],
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps the compiler fallback for array-index conditions in NodeNext', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-typed-index-conditions-'));
  try {
    const target = { '0': './other.js', default: './entry.js' };
    writeFixtureRepo(root, {
      'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node } }),
      'package.json': JSON.stringify({
        name: 'palette',
        type: 'module',
        exports: target,
        imports: { '#api': target },
      }),
      'entry.ts': draw,
      'other.ts': draw,
      'app.mts': `import { draw as a } from 'palette';
import { draw as b } from '#api';
export function use() { return a() + b(); }`,
    });
    const { counts } = await compareProject(root, { workerPoolSize: 1 });
    assert.equal(counts.CALLS, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([node, { module: 'Node16', moduleResolution: 'Node16' }, bundler])(
  'checks installed files and nearer package links under $module across replay',
  async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-package-link-files-'));
    try {
      const use = (name: string) =>
        "import { draw } from '" + name + "'; export function paint(){ return draw(); }";
      const fixture = await createFileResultsFixture(
        root,
        {
          'tsconfig.json': JSON.stringify({
            compilerOptions: { ...options, ...mode, allowJs: true },
          }),
          'package.json': JSON.stringify({ type: 'module', workspaces: ['packages/*'] }),
          'entry.mts': use('@demo/one'),
          'declared.mts': use('declared'),
          'app/script.cts': use('script-api'),
          'app/select.cts': use('public-api'),
          'app/strict.mts': use('public-api'),
          'app/use.cts': use('@demo/one'),
          'missing.mts': use('hidden'),
          'exported.cts': use('public-api'),
          'packages/one/package.json': JSON.stringify({ name: '@demo/one', main: '.' }),
          'packages/one/index.ts': draw,
          'packages/one.ts': draw,
          'packages/hidden/package.json': JSON.stringify({ name: 'hidden', types: '.' }),
          'packages/hidden/index.ts': draw,
          'packages/exposed/package.json': JSON.stringify({
            name: 'public-api',
            exports: './selected.js',
          }),
          'packages/exposed/selected.ts': draw,
          'packages/script/package.json': JSON.stringify({
            name: 'script-api',
            exports: './index.js',
          }),
          'packages/script/index.js': 'function draw(){return 1}\nmodule.exports={draw};',
          'bridges/script.cjs': 'function draw(){return 2}\nmodule.exports={draw};',
          'packages/declared/package.json': JSON.stringify({ name: 'declared', types: '.' }),
          'packages/declared/index.ts': draw,
          'bridges/declared.d.ts': 'export declare function draw(): number;',
          'bridges/declared.ts': draw,
          'bridges/hidden.d.ts': 'export declare function draw(): number;',
          'bridges/hidden.ts': draw,
          'bridges/current.ts': draw,
          'packages/current.ts': draw,
          'bridges/next.ts': draw,
        },
        bundledParseWorker,
      );
      const file = (name: string) => path.join(fixture.repo, name);
      await mkdir(file('node_modules/@demo'), { recursive: true });
      await mkdir(file('app/node_modules/@demo'), { recursive: true });
      for (const prefix of ['', 'app/'])
        await symlink(file('packages/one'), file(prefix + 'node_modules/@demo/one'), 'junction');
      await symlink(file('packages/hidden'), file('node_modules/hidden'), 'junction');
      await symlink(file('packages/exposed'), file('node_modules/public-api'), 'junction');
      await writeFile(file('node_modules/hidden.d.ts'), 'export declare function draw(): number;');
      await symlink(file('packages/declared'), file('node_modules/declared'), 'junction');
      await symlink(file('bridges/declared.d.ts'), file('node_modules/declared.d.ts'), 'file');
      await symlink(file('bridges/hidden.d.ts'), file('node_modules/public-api.d.ts'), 'file');
      await symlink(file('bridges/hidden.d.ts'), file('node_modules/@demo/one.d.ts'), 'file');
      await symlink(file('packages/script'), file('node_modules/script-api'), 'junction');
      await symlink(file('bridges/script.cjs'), file('app/node_modules/script-api.js'), 'file');
      await symlink(file('bridges/current.ts'), file('app/node_modules/public-api.ts'), 'file');
      const link = file('node_modules/@demo/one.ts');
      const settings = async () =>
        Array.from((await readJsResolutionInputs(fixture.repo)).settings);
      const verify = async (state: 'cold' | 'reuse', bridge: string) => {
        const trace = compilerImportTrace(fixture.repo, file('tsconfig.json'));
        const targets = [
          ['app/script.cts', 'script-api', 'bridges/script.cjs'],
          ['app/select.cts', 'public-api', 'bridges/current.ts'],
          [
            'app/strict.mts',
            'public-api',
            mode.moduleResolution === 'Bundler'
              ? 'bridges/current.ts'
              : 'packages/exposed/selected.ts',
          ],
          ['app/use.cts', '@demo/one', 'packages/one/index.ts'],
          ['declared.mts', 'declared', 'bridges/declared.d.ts'],
          ['entry.mts', '@demo/one', bridge],
          ['exported.cts', 'public-api', 'packages/exposed/selected.ts'],
        ];
        for (const [from, specifier, target] of targets)
          assert.equal(trace.get(file(from))?.get(specifier), file(target));
        assert.equal(
          trace.get(file('missing.mts'))?.get('hidden'),
          file('node_modules/hidden.d.ts'),
        );
        const result = await fixture.run(state);
        assert.deepEqual(
          edgeIds(result.graph, 'IMPORTS'),
          targets.map(([source, , target]) => ['File:' + source, 'File:' + target]),
        );
        assert.deepEqual(
          edgeIds(result.graph, 'CALLS'),
          targets.map(([source, , target]) => [
            'Function:' + source + ':paint',
            'Function:' + target + ':draw',
          ]),
        );
        if (state === 'reuse') assert.equal(result.reparsedFileCount, 0);
      };
      // Preserve the raw parent segment. Normalizing before the filesystem
      // follows "jump" can choose bridges/current.ts over packages/current.ts.
      await symlink(file('packages/one'), file('bridges/jump'), 'junction');
      const redirected = file('bridges/jump') + path.sep + '..' + path.sep + 'current.ts';
      await symlink(redirected, file('bridges/current-alias.ts'), 'file');
      await symlink(file('bridges/current-alias.ts'), link, 'file');
      const declarations = (await walkRepositoryPaths(fixture.repo))
        .map((item) => item.path)
        .filter((file) => file.endsWith('.d.ts'));
      assert.deepEqual(declarations, ['bridges/declared.d.ts']);
      const initial = await settings();
      const current = path
        .relative(fixture.repo, await realpath(link))
        .split(path.sep)
        .join('/');
      await verify('cold', current);
      await rm(link);
      await symlink(file('bridges/next.ts'), link, 'file');
      assert.notDeepEqual(await settings(), initial);
      await verify('reuse', 'bridges/next.ts');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each([
  { label: 'an ordinary link', fields: {}, peers: false, esm: 'index' },
  { label: 'an export map', fields: { exports: './selected.js' }, peers: true, esm: 'selected' },
  { label: 'a main file probe', fields: { main: '.' }, peers: true, esm: 'bridge' },
  { label: 'a types file probe', fields: { types: '.' }, peers: true, esm: 'bridge' },
  { label: 'a types directory probe', fields: { types: './' }, peers: true, esm: 'index' },
])('keeps consumer-local root installations scoped for $label', async ({ fields, peers, esm }) => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-local-root-'));
  try {
    const name = '@demo/host';
    const entry = 'exports' in fields ? 'selected' : 'index';
    const direct = peers && !('exports' in fields);
    const native = direct ? 'bridge.cjs' : entry + '.js';
    const source = "import { draw } from '@demo/host'; export function paint(){return draw()}";
    const script = 'function draw(){return 1}\nmodule.exports={draw};\n';
    const fixture = await createFileResultsFixture(
      root,
      {
        'package.json': JSON.stringify({
          name,
          main: './index.js',
          ...fields,
        }),
        'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node } }),
        'index.ts': draw,
        'index.js': script,
        'selected.ts': draw,
        'selected.js': script,
        'bridge.ts': draw,
        'bridge.cjs': script,
        'linked/package.json': '{}',
        'linked/use.cjs':
          "const {draw}=require('@demo/host');function paint(){return draw()}module.exports={paint};",
        'linked/use.cts': source,
        'linked/use.mts': source,
        'other/package.json': '{}',
        'other/use.cts': source,
        'peer/package.json': '{}',
        'peer/use.cts': source,
        'peer/use.mts': source,
      },
      bundledParseWorker,
    );
    const file = (pathInRepo: string) => path.join(fixture.repo, pathInRepo);
    await mkdir(file('linked/node_modules/@demo'), { recursive: true });
    await symlink(fixture.repo, file('linked/node_modules/@demo/host'), 'junction');
    if (peers) {
      await symlink(file('bridge.ts'), file('linked/node_modules/@demo/host.ts'), 'file');
      await symlink(file('bridge.cjs'), file('linked/node_modules/@demo/host.js'), 'file');
      // A consumer with only a file can use require. NodeNext import cannot
      // borrow the other consumer's package to resolve a bare file.
      await mkdir(file('peer/node_modules/@demo'), { recursive: true });
      await symlink(file('bridge.ts'), file('peer/node_modules/@demo/host.ts'), 'file');
    }
    const trace = compilerImportTrace(fixture.repo, file('tsconfig.json'));
    const targets = [['linked/use.cjs', native]];
    assert.equal(createRequire(file('linked/use.cjs')).resolve(name), file(native));
    for (const [from, target] of [
      ['linked/use.cts', direct ? 'bridge.ts' : entry + '.ts'],
      ['linked/use.mts', esm + '.ts'],
      ['other/use.cts', undefined],
      ['peer/use.cts', peers ? 'bridge.ts' : undefined],
      ['peer/use.mts', undefined],
    ] as const) {
      assert.equal(trace.get(file(from))?.get(name), target && file(target));
      if (target) targets.push([from, target]);
    }
    for (const state of ['cold', 'reuse'] as const) {
      const result = await fixture.run(state);
      assert.deepEqual(
        edgeIds(result.graph, 'IMPORTS'),
        targets.map(([from, target]) => ['File:' + from, 'File:' + target]),
      );
      assert.deepEqual(
        edgeIds(result.graph, 'CALLS'),
        targets.map(([from, target]) => [
          'Function:' + from + ':paint',
          'Function:' + target + ':draw',
        ]),
      );
      if (state === 'reuse') assert.equal(result.reparsedFileCount, 0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('checks nearer typed files before excluded outer packages and script fallbacks', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-outer-package-'));
  try {
    const source = "import { draw } from 'host'; export function paint(){return draw()}";
    const fixture = await createFileResultsFixture(
      root,
      {
        'package.json': JSON.stringify({ name: 'host', main: './decoy.js' }),
        'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node } }),
        'decoy.ts': draw,
        'bridge.ts': draw,
        'bridge.cjs': 'function draw(){return 1}\nmodule.exports={draw};\n',
        'node_modules/host/package.json': JSON.stringify({ name: 'host', types: './index.ts' }),
        'node_modules/host/index.ts': draw,
        'app/use.cts': source,
        'app/use.mts': source,
        'app/use.cjs':
          "const {draw}=require('host');function paint(){return draw()}module.exports={paint};",
        'script/use.cts': source,
      },
      bundledParseWorker,
    );
    const file = (name: string) => path.join(fixture.repo, name);
    for (const dir of ['app', 'script']) {
      await mkdir(file(dir + '/node_modules'));
      await symlink(file('bridge.cjs'), file(dir + '/node_modules/host.js'), 'file');
    }
    await symlink(file('bridge.ts'), file('app/node_modules/host.ts'), 'file');
    const trace = compilerImportTrace(fixture.repo, file('tsconfig.json'));
    assert.equal(createRequire(file('app/use.cjs')).resolve('host'), file('bridge.cjs'));
    assert.equal(trace.get(file('app/use.cts'))?.get('host'), file('bridge.ts'));
    // NodeNext ESM and the compiler's typed pass before script fallback must
    // both stop at the excluded installation, leaving the graph unresolved.
    for (const from of ['app/use.mts', 'script/use.cts'])
      assert.equal(trace.get(file(from))?.get('host'), file('node_modules/host/index.ts'));
    for (const state of ['cold', 'reuse'] as const) {
      const result = await fixture.run(state);
      assert.deepEqual(edgeIds(result.graph, 'IMPORTS'), [
        ['File:app/use.cjs', 'File:bridge.cjs'],
        ['File:app/use.cts', 'File:bridge.ts'],
      ]);
      assert.deepEqual(edgeIds(result.graph, 'CALLS'), [
        ['Function:app/use.cjs:paint', 'Function:bridge.cjs:draw'],
        ['Function:app/use.cts:paint', 'Function:bridge.ts:draw'],
      ]);
      if (state === 'reuse') assert.equal(result.reparsedFileCount, 0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('verifies chained package links against physical and native owners', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gitnexus-link-owners-')));
  try {
    const manifest = JSON.stringify({ name: 'host', exports: './chosen.js' });
    const script = 'function draw(){return 1}\nmodule.exports={draw};\n';
    const source = "import {draw} from 'host';export function paint(){return draw()}";
    const consumer =
      "const {draw}=require('host');function paint(){return draw()}module.exports={paint};";
    writeFixtureRepo(root, {
      'outside/package.json': JSON.stringify({ name: 'host', exports: './foreign.js' }),
      'outside/foreign.ts': draw,
      'outside/foreign.js': script,
    });
    const files: Record<string, string> = {
      'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node } }),
      'package.json': manifest,
      'chosen.ts': draw,
      'chosen.js': script,
      'node_modules/hidden/package.json': manifest,
      'node_modules/hidden/chosen.ts': draw,
      'node_modules/hidden/chosen.js': script,
    };
    const dirs = ['chain', 'cycle', 'foreign', 'reverse', 'same', 'wrong'];
    for (const dir of dirs) {
      files[dir + '/package.json'] = '{}';
      files[dir + '/use.cts'] = source;
      files[dir + '/use.cjs'] = consumer;
    }
    const fixture = await createFileResultsFixture(root, files, bundledParseWorker);
    const file = (name: string) => path.resolve(fixture.repo, name);
    const outside = file('../outside');
    const link = async (dir: string, raw: string) => {
      await mkdir(file(dir + '/node_modules'));
      await symlink(raw, file(dir + '/node_modules/host'), 'dir');
    };
    await mkdir(file('../outside/deeper'));
    await mkdir(file('deeper'));
    await symlink(fixture.repo, file('alias'), 'junction');
    await symlink(file('loop'), file('loop'), 'dir');
    await symlink(file('../outside/deeper'), file('jump'), 'junction');
    await symlink(file('deeper'), file('here'), 'junction');
    await symlink(file('deeper'), file('node_modules/hidden/jump'), 'junction');
    await link('chain', file('alias'));
    await link('cycle', file('loop'));
    await link('foreign', outside);
    // A parent segment after a symlink can change the package in either
    // direction. Normalization alone cannot establish the manifest owner.
    const parent = path.sep + '..';
    await link('reverse', file('node_modules/hidden/jump') + parent);
    await link('same', file('here') + parent);
    await link('wrong', file('jump') + parent);
    const native = (dir: string) => createRequire(file(dir + '/use.cjs')).resolve('host');
    assert.equal(native('chain'), file('chosen.js'));
    assert.throws(
      () => native('cycle'),
      (e: NodeJS.ErrnoException) =>
        e.code === 'MODULE_NOT_FOUND' || e.code === 'ERR_INVALID_PACKAGE_CONFIG',
    );
    assert.equal(native('foreign'), file('../outside/foreign.js'));
    const reversed = realpathSync(file('reverse/node_modules/host'));
    assert.equal(native('reverse'), path.join(reversed, 'chosen.js'));
    assert.equal(native('same'), file('chosen.js'));
    const wrong = await realpath(file('wrong/node_modules/host'));
    if (wrong !== realpathSync(file('wrong/node_modules/host')))
      assert.throws(() => native('wrong'), { code: 'ENOENT' });
    else
      assert.equal(
        native('wrong'),
        path.join(wrong, wrong === outside ? 'foreign.js' : 'chosen.js'),
      );
    const settings = async () => Array.from((await readJsResolutionInputs(fixture.repo)).settings);
    const verify = async (state: 'cold' | 'reuse') => {
      const trace = compilerImportTrace(fixture.repo, file('tsconfig.json'));
      const targets: string[][] = [];
      for (const dir of dirs) {
        const ts = dir + '/use.cts';
        const owner =
          dir === 'cycle' ? undefined : await realpath(file(dir + '/node_modules/host'));
        const target = owner && path.join(owner, owner === outside ? 'foreign.ts' : 'chosen.ts');
        assert.equal(trace.get(file(ts))?.get('host'), target);
        if (owner !== fixture.repo) continue;
        if (dir !== 'reverse' || reversed === fixture.repo)
          targets.push([dir + '/use.cjs', 'chosen.js']);
        targets.push([ts, 'chosen.ts']);
      }
      const { graph, reparsedFileCount } = await fixture.run(state);
      assert.deepEqual(
        edgeIds(graph, 'IMPORTS'),
        targets.map(([from, to]) => ['File:' + from, 'File:' + to]),
      );
      assert.deepEqual(
        edgeIds(graph, 'CALLS'),
        targets.map(([from, to]) => ['Function:' + from + ':paint', 'Function:' + to + ':draw']),
      );
      if (state === 'reuse') assert.equal(reparsedFileCount, 0);
    };
    const initial = await settings();
    await verify('cold');
    await rm(file('alias'));
    await symlink(outside, file('alias'), 'junction');
    assert.notDeepEqual(await settings(), initial);
    await verify('reuse');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['node_modules', 'node_modules/@demo'])(
  'checks the owner beyond a linked %s parent and preserves nearer installations',
  async (parent) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gitnexus-install-parent-')));
    try {
      const name = parent === 'node_modules' ? 'host' : '@demo/host';
      const member = name === 'host' ? '' : 'packages/lib/';
      const manifest = JSON.stringify({ name, exports: './chosen.js' });
      const script = 'function draw(){return 1}\nmodule.exports={draw};\n';
      writeFixtureRepo(root, {
        'outside/package.json': manifest,
        'outside/chosen.ts': draw,
        'outside/chosen.js': script,
      });
      const source = "import {draw} from '" + name + "';export function paint(){return draw()}";
      const consumer =
        "const {draw}=require('" +
        name +
        "');function paint(){return draw()}module.exports={paint};";
      const fixture = await createFileResultsFixture(
        root,
        {
          'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node } }),
          ...(member && { 'package.json': JSON.stringify({ workspaces: ['packages/*'] }) }),
          [member + 'package.json']: manifest,
          [member + 'chosen.ts']: draw,
          [member + 'chosen.js']: script,
          'far/package.json': '{}',
          'far/use.cts': source,
          'far/use.cjs': consumer,
          'near/package.json': '{}',
          'near/use.cts': source,
          'near/use.cjs': consumer,
        },
        bundledParseWorker,
      );
      const file = (s: string) => path.resolve(fixture.repo, s);
      const link = file(parent);
      const outside = file('../outside/' + parent);
      const inside = file('other/' + parent);
      const nearer = file('near/' + parent);
      for (const dir of [outside, inside, nearer, path.dirname(link)])
        await mkdir(dir, { recursive: true });
      await symlink(path.relative(outside, file('../outside')), path.join(outside, 'host'), 'dir');
      for (const dir of [inside, nearer])
        await symlink(file(member), path.join(dir, 'host'), 'junction');
      await symlink(outside, link, 'junction');
      assert.equal(createRequire(file('far/use.cjs')).resolve(name), file('../outside/chosen.js'));
      assert.equal(createRequire(file('near/use.cjs')).resolve(name), file(member + 'chosen.js'));
      const verify = async (selected: 'outside' | 'inside' | 'cycle') => {
        const trace = compilerImportTrace(fixture.repo, file('tsconfig.json'));
        const chosen = member + 'chosen.ts';
        const target = selected === 'outside' ? '../outside/chosen.ts' : chosen;
        assert.equal(
          trace.get(file('far/use.cts'))?.get(name),
          selected === 'cycle' ? undefined : file(target),
        );
        assert.equal(trace.get(file('near/use.cts'))?.get(name), file(chosen));
        const mode = selected === 'outside' ? 'cold' : 'reuse';
        const { graph, reparsedFileCount } = await fixture.run(mode);
        const dirs = selected === 'inside' ? ['far', 'near'] : ['near'];
        const targets = dirs.flatMap((dir) => [
          [dir + '/use.cjs', member + 'chosen.js'],
          [dir + '/use.cts', chosen],
        ]);
        assert.deepEqual(
          edgeIds(graph, 'IMPORTS'),
          targets.map(([from, to]) => ['File:' + from, 'File:' + to]),
        );
        assert.deepEqual(
          edgeIds(graph, 'CALLS'),
          targets.map(([from, to]) => ['Function:' + from + ':paint', 'Function:' + to + ':draw']),
        );
        if (mode === 'reuse') assert.equal(reparsedFileCount, 0);
        return Array.from((await readJsResolutionInputs(fixture.repo)).settings);
      };
      const before = await verify('outside');
      await rm(link);
      await symlink(inside, link, 'junction');
      const exposed = await verify('inside');
      assert.notDeepEqual(exposed, before);
      await rm(link);
      await symlink(link, link, 'dir');
      assert.notDeepEqual(await verify('cycle'), exposed);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('bounds a lexical file alias cycle without losing the compiler target', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gitnexus-link-cycle-')));
  try {
    const fixture = await createFileResultsFixture(
      root,
      {
        'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node } }),
        'package.json': JSON.stringify({ name: 'host' }),
        'app/package.json': '{}',
        'app/use.cts': "import {draw} from 'host';export function paint(){return draw()}",
        'app/use.cjs':
          "const {draw}=require('host');function paint(){return draw()}module.exports={paint};",
        'bridges/host.js': 'function draw(){return 1}\nmodule.exports={draw};\n',
        'broken/package.json': '{}',
        'broken/use.cts': "import {draw} from 'host';export function paint(){return draw()}",
        'broken/use.cjs':
          "const {draw}=require('host');function paint(){return draw()}module.exports={paint};",
        'broken/decoy.js': 'function draw(){return 2}\nmodule.exports={draw};\n',
      },
      bundledParseWorker,
    );
    const file = (name: string) => path.join(fixture.repo, name);
    await mkdir(file('bridges/deeper'));
    await mkdir(file('app/node_modules'));
    await symlink(file('bridges/deeper'), file('app/node_modules/jump'), 'junction');
    const link = file('app/node_modules/host.js');
    await symlink(
      file('app/node_modules/jump') + path.sep + '..' + path.sep + 'host.js',
      link,
      'file',
    );
    // The native spelling follows a second link. Its missing intermediate
    // directory makes that link unusable even though removing it names a file.
    await mkdir(file('broken/node_modules'));
    await symlink(file('bridges/deeper'), file('broken/jump'), 'junction');
    await symlink(
      file('broken/jump') + path.sep + '..' + path.sep + 'host.js',
      file('broken/node_modules/host.js'),
      'file',
    );
    await symlink(
      file('broken/missing') + path.sep + '..' + path.sep + 'decoy.js',
      file('broken/host.js'),
      'file',
    );
    const trace = compilerImportTrace(fixture.repo, file('tsconfig.json'));
    for (const dir of ['app', 'broken'])
      assert.equal(trace.get(file(dir + '/use.cts'))?.get('host'), file('bridges/host.js'));
    // Check the host's parent order on the acyclic prefix alone. The
    // whole file spelling can loop on hosts that collapse parents first.
    const physical = realpathSync(file('broken/jump') + path.sep + '..') === file('bridges');
    const from = (dir: string) => createRequire(file(dir + '/use.cjs')).resolve('host');
    assert.equal(from('app'), physical ? file('bridges/host.js') : link);
    if (physical) assert.equal(from('broken'), file('bridges/host.js'));
    else assert.throws(() => from('broken'), { code: 'ENOENT' });
    const callers = physical
      ? ['app/use.cjs', 'app/use.cts', 'broken/use.cjs', 'broken/use.cts']
      : ['app/use.cts', 'broken/use.cts'];
    for (const state of ['cold', 'reuse'] as const) {
      const result = await fixture.run(state);
      assert.deepEqual(
        edgeIds(result.graph, 'IMPORTS'),
        callers.map((name) => ['File:' + name, 'File:bridges/host.js']),
      );
      assert.deepEqual(
        edgeIds(result.graph, 'CALLS'),
        callers.map((name) => ['Function:' + name + ':paint', 'Function:bridges/host.js:draw']),
      );
      if (state === 'reuse') assert.equal(result.reparsedFileCount, 0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([node, bundler])(
  'retains root declaration targets only for linked $module consumers',
  async (mode) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gitnexus-local-declarations-')));
    try {
      const declaration = 'export declare function draw():number;\n';
      const fixture = await createFileResultsFixture(
        root,
        {
          'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...mode } }),
          'package.json': JSON.stringify({
            name: 'host',
            types: './entry.d.ts',
            typesVersions: {
              '*': { 'entry.d.ts': ['./mapped.d.ts'], feature: ['./modern.d.mts'] },
            },
          }),
          'entry.d.ts': declaration,
          'mapped.d.ts': declaration,
          'mapped.ts': draw,
          'modern.d.mts': declaration,
          'modern.mts': draw,
          'child/package.json': JSON.stringify({ types: './entry.d.ts' }),
          'child/entry.d.ts': declaration,
          'child/entry.ts': draw,
          'nested/package.json': JSON.stringify({ main: './entry.d.ts' }),
          'nested/entry.d.ts': declaration,
          'nested/entry.ts': draw,
          'unused.d.ts': declaration,
          'unused.ts': draw,
          'peer.ts': draw,
          'app/package.json': '{}',
          'app/use.cts': `import {draw as root} from 'host';
import {draw as child} from 'host/child';
import {draw as nested} from 'host/nested';
import {draw as feature} from 'host/feature';
export function paint(){return root()+child()+nested()+feature()}`,
          'other/package.json': '{}',
          'other/use.cts': "import {draw} from 'host';export function paint(){return draw()}",
        },
        bundledParseWorker,
      );
      const file = (name: string) => path.join(fixture.repo, name);
      await mkdir(file('other/node_modules'));
      await symlink(file('peer.ts'), file('other/node_modules/host.ts'), 'file');
      const walked = async () =>
        (await walkRepositoryPaths(fixture.repo))
          .map((item) => item.path)
          .filter((name) => name.includes('.d.'))
          .sort();
      assert.deepEqual(await walked(), ['entry.d.ts']);
      await mkdir(file('app/node_modules'));
      await symlink(fixture.repo, file('app/node_modules/host'), 'junction');
      const targets = [
        ['host/child', 'child/entry.d.ts'],
        ['host', 'mapped.d.ts'],
        ['host/feature', 'modern.d.mts'],
        ['host/nested', 'nested/entry.d.ts'],
      ];
      const trace = compilerImportTrace(fixture.repo, file('tsconfig.json'));
      for (const [name, target] of targets)
        assert.equal(trace.get(file('app/use.cts'))?.get(name), file(target));
      assert.equal(trace.get(file('other/use.cts'))?.get('host'), file('peer.ts'));
      const selected = targets.map(([, target]) => target);
      assert.deepEqual(await walked(), ['entry.d.ts', ...selected].sort());
      for (const phase of ['cold', 'reuse'] as const) {
        const result = await fixture.run(phase);
        assert.deepEqual(edgeIds(result.graph, 'IMPORTS'), [
          ...selected.map((target) => ['File:app/use.cts', 'File:' + target]),
          ['File:other/use.cts', 'File:peer.ts'],
        ]);
        assert.deepEqual(edgeIds(result.graph, 'CALLS'), [
          ...selected.map((target) => [
            'Function:app/use.cts:paint',
            'Function:' + target + ':draw',
          ]),
          ['Function:other/use.cts:paint', 'Function:peer.ts:draw'],
        ]);
        if (phase === 'reuse') assert.equal(result.reparsedFileCount, 0);
      }
      await rm(file('app/node_modules/host'));
      assert.deepEqual(await walked(), ['entry.d.ts']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('prefers an exact CommonJS file link over workspace and extension candidates', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-exact-link-'));
  try {
    const script = 'function draw(){return 1}\nmodule.exports={draw};\n';
    const call = (name: string) =>
      `const {draw}=require('${name}');function paint(){return draw()}module.exports={paint};`;
    const fixture = await createFileResultsFixture(
      root,
      {
        'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
        'packages/owned/package.json': JSON.stringify({ name: 'owned', exports: './decoy.js' }),
        'packages/owned/decoy.js': script,
        'packages/hidden/package.json': JSON.stringify({ name: 'hidden', main: './decoy.js' }),
        'packages/hidden/decoy.js': script,
        'bridge.cjs': script,
        'other.cjs': script,
        'use.cjs': call('owned'),
        'hidden.cjs': call('hidden'),
        'esm.mjs': "import { draw } from 'owned'; export function paint(){return draw()}",
      },
      bundledParseWorker,
    );
    const file = (name: string) => path.join(fixture.repo, name);
    await mkdir(file('node_modules'));
    await symlink(file('bridge.cjs'), file('node_modules/owned'), 'file');
    await writeFile(file('node_modules/hidden'), script);
    for (const name of ['owned', 'hidden'])
      await symlink(file('other.cjs'), file('node_modules/' + name + '.js'), 'file');
    const req = createRequire(file('use.cjs'));
    assert.equal(req.resolve('owned'), realpathSync(file('bridge.cjs')));
    assert.equal(req.resolve('hidden'), realpathSync(file('node_modules/hidden')));
    await assert.rejects(import(pathToFileURL(file('esm.mjs')).href), {
      code: 'ERR_MODULE_NOT_FOUND',
    });
    for (const state of ['cold', 'reuse'] as const) {
      const result = await fixture.run(state);
      assert.deepEqual(edgeIds(result.graph, 'IMPORTS'), [['File:use.cjs', 'File:bridge.cjs']]);
      assert.deepEqual(edgeIds(result.graph, 'CALLS'), [
        ['Function:use.cjs:paint', 'Function:bridge.cjs:draw'],
      ]);
      if (state === 'reuse') assert.equal(result.reparsedFileCount, 0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps native linked files separate from legacy ESM main URLs', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-native-link-files-'));
  try {
    const script = 'function draw(){return 1}\nmodule.exports={draw};\n';
    const fixture = await createFileResultsFixture(
      root,
      {
        'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
        'packages/owned/package.json': JSON.stringify({ name: 'owned', main: '.' }),
        'packages/owned/index.js': script,
        'packages/hidden/package.json': JSON.stringify({ name: 'hidden', main: '.' }),
        'packages/hidden/index.js': script,
        'bridge.cjs': script,
        'packages/bridge.cjs': script,
        'use.cjs':
          "const {draw}=require('owned');function paint(){return draw()}module.exports={paint};",
        'hidden.cjs':
          "const {draw}=require('hidden');function paint(){return draw()}module.exports={paint};",
        'esm.mjs': "import { draw } from 'owned'; export function paint(){return draw()}",
      },
      bundledParseWorker,
    );
    const file = (name: string) => path.join(fixture.repo, name);
    await mkdir(file('node_modules'));
    for (const name of ['owned', 'hidden'])
      await symlink(file('packages/' + name), file('node_modules/' + name), 'junction');
    await symlink(file('packages/owned'), file('jump'), 'junction');
    const redirected = file('jump') + path.sep + '..' + path.sep + 'bridge.cjs';
    await symlink(redirected, file('bridge-alias.cjs'), 'file');
    await symlink(file('bridge-alias.cjs'), file('node_modules/owned.js'), 'file');
    await writeFile(file('node_modules/hidden.js'), script);
    const req = createRequire(file('use.cjs'));
    const bridge = realpathSync(file('bridge-alias.cjs'));
    assert.equal(req.resolve('owned'), bridge);
    const target = path.relative(fixture.repo, bridge).split(path.sep).join('/');
    assert.equal(req.resolve('hidden'), file('node_modules/hidden.js'));
    await assert.rejects(import(pathToFileURL(file('esm.mjs')).href), {
      code: 'ERR_MODULE_NOT_FOUND',
    });
    for (const state of ['cold', 'reuse'] as const) {
      const result = await fixture.run(state);
      assert.deepEqual(edgeIds(result.graph, 'IMPORTS'), [['File:use.cjs', 'File:' + target]]);
      assert.deepEqual(edgeIds(result.graph, 'CALLS'), [
        ['Function:use.cjs:paint', 'Function:' + target + ':draw'],
      ]);
      if (state === 'reuse') assert.equal(result.reparsedFileCount, 0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([node, { module: 'Node16', moduleResolution: 'Node16' }, bundler])(
  'keeps $module root entry probes inside linked package directories',
  async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-package-own-root-'));
    try {
      const fixture = await createFileResultsFixture(
        root,
        {
          'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...mode } }),
          'package.json': JSON.stringify({ type: 'module', workspaces: ['packages/*'] }),
          'use.ts': `import {draw as one} from 'one';
import {draw as two} from 'two';
import {draw as real} from './packages/one.js';
export function paint(){ return one()+two()+real() }
import {draw as inner} from 'one/child';
export function nested(){return inner()+dot()+slash()+folder()}
import {draw as absent} from 'empty';
export function wrong(){return absent()}
import {draw as dot} from 'one/dot';
import {draw as slash} from 'one/slash';
import {draw as folder} from 'one/folder';`,
          'packages/one/package.json': JSON.stringify({ name: 'one', main: '.' }),
          'packages/one.ts': draw,
          'packages/one/index.ts': draw,
          'packages/one/child/package.json': JSON.stringify({ main: '.' }),
          'packages/one/child.ts': draw,
          'packages/one/child/index.ts': draw,
          'packages/one/dot/package.json': JSON.stringify({ types: '.' }),
          'packages/one/dot.ts': draw,
          'packages/one/dot/index.ts': draw,
          'packages/one/slash/package.json': JSON.stringify({ types: './' }),
          'packages/one/slash.ts': draw,
          'packages/one/slash/index.ts': draw,
          'packages/one/folder/package.json': JSON.stringify({ main: './' }),
          'packages/one/folder.ts': draw,
          'packages/one/folder/index.ts': draw,
          'packages/empty/package.json': JSON.stringify({ name: 'empty', types: '.' }),
          'packages/empty.ts': draw,
          'packages/empty/index/index.ts': draw,
          'packages/two/package.json': JSON.stringify({
            name: 'two',
            types: '.',
            main: './other.js',
          }),
          'packages/two.ts': draw,
          'packages/two/index.ts': draw,
          'packages/two/other.ts': draw,
        },
        bundledParseWorker,
      );
      const diagnostics = ['use.ts:7:29 TS2307'];
      const { counts } = await compareProject(fixture.repo, {}, diagnostics);
      assert.equal(counts.IMPORTS, 7);
      assert.equal(counts.CALLS, 7);
      // Bundler can probe the sibling directly before consulting the nested manifest.
      const suffix = mode.moduleResolution === 'Bundler' ? '.ts' : '/index.ts';
      assert.deepEqual(
        compilerReport(fixture.repo, diagnostics).publishedCalls.map(({ start, end, target }) => [
          start,
          end,
          target,
        ]),
        [
          ['4:32', '4:37', 'packages/one/index.ts#1:7'],
          ['4:38', '4:43', 'packages/two/index.ts#1:7'],
          ['4:44', '4:50', 'packages/one.ts#1:7'],
          ['6:32', '6:39', 'packages/one/child.ts#1:7'],
          ['6:40', '6:45', 'packages/one/dot.ts#1:7'],
          ['6:46', '6:53', 'packages/one/slash' + suffix + '#1:7'],
          ['6:54', '6:62', 'packages/one/folder' + suffix + '#1:7'],
        ],
      );
      for (const state of ['cold', 'reuse'] as const) {
        const result = await fixture.run(state);
        assert.deepEqual(
          Array.from(result.graph.iterRelationshipsByType('CALLS'), (e) => e.id).sort(),
          [
            'rel:CALLS:Function:use.ts:nested->Function:packages/one/child.ts:draw',
            'rel:CALLS:Function:use.ts:nested->Function:packages/one/dot.ts:draw',
            'rel:CALLS:Function:use.ts:nested->Function:packages/one/folder' + suffix + ':draw',
            'rel:CALLS:Function:use.ts:nested->Function:packages/one/slash' + suffix + ':draw',
            'rel:CALLS:Function:use.ts:paint->Function:packages/one.ts:draw',
            'rel:CALLS:Function:use.ts:paint->Function:packages/one/index.ts:draw',
            'rel:CALLS:Function:use.ts:paint->Function:packages/two/index.ts:draw',
          ],
        );
        if (state === 'reuse') assert.equal(result.reparsedFileCount, 0);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each([node, { module: 'Node16', moduleResolution: 'Node16' }, bundler])(
  'selects versioned root and subpath declarations under $module without overriding exports',
  async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-types-versions-'));
    try {
      // An oracle upgrade must not silently change the modeled package host.
      const { version } = createRequire(import.meta.url)('typescript/package.json') as {
        version: string;
      };
      const fixture = await createFileResultsFixture(
        root,
        {
          'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...mode } }),
          'package.json': JSON.stringify({ type: 'module', workspaces: ['packages/*'] }),
          'use.ts': `import {draw as first} from 'versioned';
import {draw as second} from 'versioned/feature.js';
import {draw as third} from 'versioned/lib/item.js';
import {draw as fourth} from 'declarations';
import {draw as fifth} from 'mapped';
import {draw as sixth} from 'versioned/lib/folder';
import {draw as seventh} from 'definitions';
import {draw as eighth} from 'versioned/lib/x/../only.js';
export function paint() { return first() + second() + third() + fourth() + fifth() + sixth() + seventh() + eighth(); }`,
          'packages/versioned/package.json': JSON.stringify({
            name: 'versioned',
            types: '.',
            typesVersions: {
              '>99': { '*': ['wrong.ts'] },
              [version]: {
                '*': ['missing/*', 'current/*'],
                'lib/*': ['api/*'],
                'feature.js': ['selected.ts'],
              },
              '*': { '*': ['wrong.ts'] },
            },
          }),
          'packages/versioned/index.ts': draw,
          'packages/versioned/current/index.ts': draw,
          'packages/versioned/current.ts': draw,
          'packages/versioned/api/folder/current/index.ts': draw,
          'packages/versioned/api/folder/index.ts': draw,
          'packages/versioned/current/feature.ts': draw,
          'packages/versioned/current/lib/item.ts': draw,
          'packages/versioned/feature.ts': draw,
          'packages/versioned/selected.ts': draw,
          'packages/versioned/lib/item.ts': draw,
          'packages/versioned/api/item.ts': draw,
          'packages/versioned/api/only.ts': draw,
          'packages/versioned/lib/only.ts': draw,
          'packages/versioned/wrong.ts': draw,
          'packages/declarations/package.json': JSON.stringify({
            name: 'declarations',
            types: './api.d.ts',
            typesVersions: { '>=7.0 <8': { 'api.d.ts': ['current.d.ts'] } },
          }),
          'packages/declarations/api.d.ts': 'export declare function draw(): number;',
          'packages/declarations/current.d.ts': 'export declare function draw(): number;',
          'packages/declarations/current.ts': draw,
          'packages/definitions/package.json': JSON.stringify({
            name: 'definitions',
            types: 'lib/index.d.ts',
            typesVersions: { '>=7.1.2-beta <8.0.0-0': { '*': ['v/*'] } },
          }),
          'packages/definitions/lib/index.d.ts': 'export declare function draw(): number;',
          'packages/definitions/v/lib/index.d.ts': 'export declare function draw(): number;',
          'packages/definitions/v/lib/index.ts': draw,
          'packages/definitions/v/lib/decoy.d.ts': 'export declare function draw(): number;',
          'packages/definitions/v/lib/decoy.ts': draw,
          'packages/mapped/package.json': JSON.stringify({
            name: 'mapped',
            exports: './public.js',
            typesVersions: { '*': { '*': ['wrong.ts'] } },
          }),
          'packages/mapped/public.ts': draw,
          'packages/mapped/wrong.ts': draw,
        },
        bundledParseWorker,
      );
      const { counts } = await compareProject(fixture.repo);
      assert.equal(counts.CALLS, 8);
      assert.equal(counts.IMPORTS, 8);
      const walked = await walkRepositoryPaths(fixture.repo);
      assert.deepEqual(
        walked
          .map((file) => file.path)
          .filter((file) => file.startsWith('packages/definitions/v/') && file.endsWith('.d.ts')),
        ['packages/definitions/v/lib/index.d.ts'],
      );
      const targets = [
        'versioned/current/index.ts',
        'versioned/api/only.ts',
        'definitions/v/lib/index.d.ts',
        'versioned/api/folder/current/index.ts',
        'versioned/selected.ts',
        'versioned/api/item.ts',
        'declarations/current.d.ts',
        'mapped/public.ts',
      ];
      for (const phase of ['cold', 'reuse'] as const) {
        const result = await fixture.run(phase);
        assert.deepEqual(
          Array.from(result.graph.iterRelationshipsByType('CALLS'), (edge) => edge.id).sort(),
          targets
            .map((file) => 'rel:CALLS:Function:use.ts:paint->Function:packages/' + file + ':draw')
            .sort(),
        );
        if (phase === 'reuse') assert.equal(result.reparsedFileCount, 0);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('invalidates versioned paths and respects a nearer consumer compiler pin', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-versioned-types-refresh-'));
  try {
    const manifest = (file: string) =>
      JSON.stringify({
        name: 'versioned',
        main: './runtime.js',
        typesVersions: { '^7.1': { '*': [file] } },
      });
    const consumer = (version: string) =>
      JSON.stringify({ devDependencies: { typescript: version } });
    const use = "import {draw} from 'versioned'; export function paint() { return draw(); }";
    const fixture = await createFileResultsFixture(
      root,
      {
        'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...node } }),
        'package.json': JSON.stringify({
          workspaces: ['packages/*'],
          devDependencies: { typescript: '^7.1' },
        }),
        'entry.ts': use,
        'app/package.json': consumer('7.1.2'),
        ['z/'.repeat(26) + 'package.json']: consumer('6.0.2'),
        ['z/'.repeat(26) + 'entry.ts']: use,
        'app/entry.ts': use,
        'packages/lib/package.json': manifest('old.ts'),
        'packages/lib/old.ts': draw,
        'packages/lib/next.ts': draw,
        'packages/lib/runtime.js': 'exports.draw = function draw() { return 1; };',
      },
      bundledParseWorker,
    );
    const settings = async () => Array.from((await readJsResolutionInputs(fixture.repo)).settings);
    const calls = async (
      phase: 'cold' | 'reuse',
      file: string,
      readers = ['app/entry.ts', 'entry.ts'],
    ) => {
      const result = await fixture.run(phase);
      assert.deepEqual(
        Array.from(result.graph.iterRelationshipsByType('CALLS'), (edge) => edge.id).sort(),
        readers.map(
          (reader) =>
            'rel:CALLS:Function:' + reader + ':paint->Function:packages/lib/' + file + ':draw',
        ),
      );
      if (phase === 'reuse') assert.equal(result.reparsedFileCount, 0);
    };
    const initial = await settings();
    await calls('cold', 'old.ts');
    await writeFile(path.join(fixture.repo, 'packages/lib/package.json'), manifest('next.ts'));
    const updated = await settings();
    assert.notDeepEqual(updated, initial);
    await calls('reuse', 'next.ts');
    await writeFile(path.join(fixture.repo, 'app/package.json'), consumer('6.0.2'));
    assert.notDeepEqual(await settings(), updated);
    await calls('reuse', 'next.ts', ['entry.ts']);
    const workspacePackages = await loadNodeWorkspacePackages(fixture.repo, { fresh: true });
    assert.equal(
      resolveTsModule('versioned', {
        fromFile: 'app/native.cjs',
        loader: 'require',
        tsconfigs: null,
        workspacePackages,
        allFilePaths: new Set(['packages/lib/runtime.js', 'packages/lib/next.ts']),
      }),
      'packages/lib/runtime.js',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('bounds nested typesVersions substitutions before trying a lower priority file', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-versioned-redirects-'));
  try {
    const targets = Array.from({ length: 128 }, (_, i) => 'r' + i + '/*');
    writeFixtureRepo(root, {
      'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
      'packages/pkg/package.json': JSON.stringify({
        name: 'versions',
        typesVersions: { '7.x.2': { '*': targets } },
      }),
      'packages/pkg/r0/early.ts': draw,
      'packages/pkg/r127/late.ts': draw,
      'packages/pkg/late.ts': draw,
      'packages/pkg/r0/missing/other.ts': draw,
      'packages/pkg/r1/missing/other.ts': draw,
      'packages/pkg/r2/missing/other.ts': draw,
    });
    let probes = 0;
    class CountedFiles extends Set<string> {
      override has(file: string) {
        probes++;
        return super.has(file);
      }
    }
    const ctx = {
      allFilePaths: new CountedFiles([
        'entry.ts',
        'packages/pkg/r0/early.ts',
        'packages/pkg/r127/late.ts',
        'packages/pkg/late.ts',
        'packages/pkg/r0/missing/other.ts',
        'packages/pkg/r1/missing/other.ts',
        'packages/pkg/r2/missing/other.ts',
      ]),
      fromFile: 'entry.ts',
      tsconfigs: null,
      workspacePackages: await loadNodeWorkspacePackages(root),
    };
    assert.equal(resolveTsModule('versions/early', ctx), 'packages/pkg/r0/early.ts');
    assert.equal(resolveTsModule('versions/late', ctx), 'packages/pkg/r127/late.ts');
    assert.ok(probes < 2048, 'excessive direct path probes: ' + probes);
    probes = 0;
    assert.equal(resolveTsModule('versions/missing', ctx), null);
    assert.ok(probes < 4096, 'excessive versioned path probes: ' + probes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([bundler, node])(
  'orders versioned package substitutions and script fallbacks under $module',
  async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-versioned-order-'));
    try {
      const specifier = mode === bundler ? 'feature' : 'feature.js';
      const fixture = await createFileResultsFixture(
        root,
        {
          'tsconfig.json': JSON.stringify({
            compilerOptions: { ...options, ...mode, allowJs: true },
          }),
          'package.json': JSON.stringify({ type: 'module', workspaces: ['packages/*'] }),
          'use.ts': `import {draw as first} from 'colors/${specifier}';
import {draw as second} from 'colors/literal';
import {draw as third} from 'colors/special/a/b';
import {draw as fourth} from 'colors/nested';
import {draw as fifth} from 'colors/implicit';
import {draw as sixth} from 'colors/types/a/b';
import {draw as seventh} from 'colors/detail';
import {draw as eighth} from 'colors/runtime/solo';
export function paint() { return first() + second() + third() + fourth() + fifth() + sixth() + seventh() + eighth(); }`,
          'packages/lib/package.json': JSON.stringify({
            name: 'colors',
            typesVersions: {
              '*': {
                '*': ['legacy/*', 'typed/*'],
                literal: ['legacy/feature.js'],
                'special/*': ['compat/*/../entry.ts'],
                nested: ['lib/feature'],
                implicit: ['legacy/implicit.d.ts'],
                'types/*': ['types/*/../selected.d.ts'],
                detail: ['./detail.d.ts'],
                index: ['decl.d.ts', 'js/selected'],
              },
            },
          }),
          'packages/lib/legacy/feature.js': draw,
          'packages/lib/legacy/implicit.js': draw,
          'packages/lib/runtime/solo/js/selected.js': draw,
          'packages/lib/runtime/solo/index.js': draw,
          'packages/lib/types/a/selected.d.ts': 'export declare function draw(): number;',
          'packages/lib/types/a/selected.ts': draw,
          'packages/lib/types/a/other.d.ts': 'export declare function draw(): number;',
          'packages/lib/types/a/other.ts': draw,
          'packages/lib/detail.d.ts': 'export declare function draw(): number;',
          'packages/lib/detail.ts': draw,
          'packages/lib/typed/feature.ts': draw,
          'packages/lib/compat/entry.ts': draw,
          'packages/lib/compat/a/entry.ts': draw,
          'packages/lib/lib/feature/decl.ts': draw,
          'packages/lib/lib/feature/decl.d.ts': 'export declare function draw(): number;',
          'packages/lib/lib/feature/decoy.ts': draw,
          'packages/lib/lib/feature/decoy.d.ts': 'export declare function draw(): number;',
          'packages/lib/lib/feature/index.ts': draw,
        },
        bundledParseWorker,
      );
      const { counts, pipeline } = await compareProject(fixture.repo);
      assert.equal(counts.CALLS, 8);
      const expected = [
        'compat/a/entry.ts',
        'detail.d.ts',
        'legacy/feature.js',
        'legacy/implicit.js',
        'lib/feature/decl.d.ts',
        'runtime/solo/js/selected.js',
        'typed/feature.ts',
        'types/a/selected.d.ts',
      ].map((file) => ['Function:use.ts:paint', 'Function:packages/lib/' + file + ':draw']);
      assert.deepEqual(edgeIds(pipeline.graph, 'CALLS'), expected);
      const walked = await walkRepositoryPaths(fixture.repo);
      assert.deepEqual(
        walked
          .map((f) => f.path)
          .filter((f) => f.endsWith('.d.ts'))
          .sort(),
        [
          'packages/lib/detail.d.ts',
          'packages/lib/lib/feature/decl.d.ts',
          'packages/lib/types/a/selected.d.ts',
        ],
      );
      for (const phase of ['cold', 'reuse'] as const) {
        const result = await fixture.run(phase);
        assert.deepEqual(edgeIds(result.graph, 'CALLS'), expected);
        if (phase === 'reuse') assert.equal(result.reparsedFileCount, 0);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each([node, bundler])(
  'retains rebased index declarations inside versioned package directories under $module',
  async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-versioned-index-'));
    try {
      const declaration = 'export declare function draw(): number;';
      const fixture = await createFileResultsFixture(
        root,
        {
          'package.json': JSON.stringify({ type: 'module', workspaces: ['packages/*'] }),
          'tsconfig.json': JSON.stringify({ compilerOptions: { ...options, ...mode } }),
          'use.ts': `import {draw as first} from 'colors/one';
import {draw as second} from 'colors/two';
import {draw as third} from 'colors/three';
export function paint(){return first()+second()+third()}
`,
          'packages/lib/package.json': JSON.stringify({
            name: 'colors',
            type: 'module',
            typesVersions: {
              '*': {
                one: ['src/deep'],
                two: ['src/a/inner/deep'],
                three: ['narrow'],
                index: ['../selected.d.ts', '../../selected.d.ts'],
              },
            },
          }),
          'packages/lib/src/deep/file.ts': draw,
          'packages/lib/src/a/inner/deep/file.ts': draw,
          'packages/lib/narrow/file.ts': draw,
          'packages/lib/selected.ts': draw,
          'packages/lib/selected.d.ts': declaration,
          'packages/lib/src/selected.ts': draw,
          'packages/lib/src/selected.d.ts': declaration,
          'packages/lib/src/a/selected.ts': draw,
          'packages/lib/src/a/selected.d.ts': declaration,
          'packages/lib/src/spare.ts': draw,
          'packages/lib/src/spare.d.ts': declaration,
          'packages/peer/src/selected.ts': draw,
          'packages/peer/src/selected.d.ts': declaration,
          'packages/closed/package.json': JSON.stringify({
            name: 'closed',
            exports: './entry.js',
            typesVersions: { '*': { index: ['../selected.d.ts'] } },
          }),
          'packages/closed/src/selected.ts': draw,
          'packages/closed/src/selected.d.ts': declaration,
        },
        bundledParseWorker,
      );
      const { counts, pipeline } = await compareProject(fixture.repo);
      assert.equal(counts.CALLS, 3);
      const files = [
        'packages/lib/selected.d.ts',
        'packages/lib/src/a/selected.d.ts',
        'packages/lib/src/selected.d.ts',
      ];
      const expected = files.map((file) => ['Function:use.ts:paint', 'Function:' + file + ':draw']);
      assert.deepEqual(edgeIds(pipeline.graph, 'CALLS'), expected);
      const walked = await walkRepositoryPaths(fixture.repo);
      assert.deepEqual(
        walked
          .map((file) => file.path)
          .filter((file) => file.endsWith('.d.ts'))
          .sort(),
        files,
      );
      for (const phase of ['cold', 'reuse'] as const) {
        const result = await fixture.run(phase);
        assert.deepEqual(edgeIds(result.graph, 'CALLS'), expected);
        if (phase === 'reuse') assert.equal(result.reparsedFileCount, 0);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('keeps uncertain versioned dependencies terminal across private and legacy lookups', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-versioned-host-'));
  try {
    const imports = {
      '#pinned': ['versions/early', './decoy.js'],
      '#deep': ['versions/late', './decoy.js'],
      '#outside': ['bounded/late', './decoy.js'],
      '#absent': ['unlinked', './decoy.js'],
    };
    const files = {
      'package.json': JSON.stringify({
        workspaces: ['packages/*'],
        devDependencies: { typescript: '7.1.2' },
        imports,
      }),
      'app/package.json': JSON.stringify({ devDependencies: { typescript: '6.0.2' }, imports }),
      'app/decoy.ts': draw,
      'decoy.ts': draw,
      'packages/pkg/package.json': JSON.stringify({
        name: 'versions',
        typesVersions: { '*': { '*': Array.from({ length: 128 }, (_, i) => 'r' + i + '/*') } },
      }),
      'packages/pkg/r0/early.ts': draw,
      'packages/pkg/r0/late/other.ts': draw,
      'packages/pkg/r1/late/other.ts': draw,
      'packages/pkg/r2/late/other.ts': draw,
      'packages/pkg/r3/late.ts': draw,
      'packages/bounded/package.json': JSON.stringify({
        name: 'bounded',
        typesVersions: {
          '*': {
            late: ['a', 'b', 'c', 'decoy.ts'],
            index: Array.from({ length: 128 }, (_, i) => '../../outside' + i),
          },
        },
      }),
      'packages/bounded/a/file.ts': draw,
      'packages/bounded/b/file.ts': draw,
      'packages/bounded/c/file.ts': draw,
      'packages/bounded/decoy.ts': draw,
      'packages/module/package.json': JSON.stringify({
        name: 'esm',
        type: 'module',
        typesVersions: { '*': { index: ['v/selected'] } },
      }),
      'packages/module/v/selected.ts': draw,
      'packages/module/feature/v/selected.js': draw,
    };
    writeFixtureRepo(root, files);
    const ctx = {
      fromFile: 'entry.ts',
      tsconfigs: null,
      allFilePaths: new Set(Object.keys(files)),
      workspacePackages: await loadNodeWorkspacePackages(root),
    };
    const app = { ...ctx, fromFile: 'app/entry.ts' };
    const legacy = { scopes: [{ dir: '', paths: [], baseUrl: null, moduleResolution: 'node10' }] };
    const tsconfigs = {
      scopes: [
        { dir: '', paths: [], baseUrl: null, moduleResolution: 'nodenext', module: 'nodenext' },
      ],
    };
    const typed = { ...ctx, tsconfigs };
    const esm = { ...typed, fromFile: 'entry.mts' };
    assert.equal(resolveTsModule('esm', typed), 'packages/module/v/selected.ts');
    assert.equal(resolveTsModule('esm/feature', typed), 'packages/module/feature/v/selected.js');
    assert.equal(resolveTsModule('esm', esm), null);
    assert.equal(resolveTsModule('esm/feature', esm), null);
    assert.equal(resolveTsModule('#absent', ctx), 'decoy.ts');
    assert.equal(resolveTsModule('#pinned', ctx), 'packages/pkg/r0/early.ts');
    // Rejected substitutions still count towards the nested lookup bound.
    assert.equal(resolveTsModule('#outside', ctx), null);
    assert.deepEqual(
      [
        resolveTsModule('#deep', ctx),
        resolveTsModule('#pinned', app),
        resolveTsModule('versions/early', { ...app, tsconfigs: legacy }),
      ],
      [null, null, null],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
