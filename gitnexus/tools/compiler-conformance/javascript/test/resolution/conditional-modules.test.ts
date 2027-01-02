import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  loadNodeWorkspacePackages,
  resolveNodeWorkspaceImport,
} from '../../../../../dist/core/ingestion/languages/typescript/workspace-packages.js';
import { readJsResolutionInputs } from '../../../../../dist/core/ingestion/languages/typescript/resolution-config-files.js';
import { loadParseCache, saveParseCache } from '../../../../../dist/storage/parse-cache.js';
import { runtimeParseIdentity } from '../../../bundled-worker.mjs';
import {
  it,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineOptions,
  type PipelineResult,
} from '../../../support/fixtures.js';
import { compilerPath } from '../../../toolchain.mjs';
import { compareProject } from '../../../typescript/check.mjs';
import { compilerImportTrace } from '../../../typescript/import-trace.mjs';
import { withWorkspacePackages } from '../../../typescript/workspace.mjs';

// Ask the installed Node host about both loader forms without executing the fixture.
function nodeTargets(root: string, specifiers: string[]) {
  const script = `
    import { existsSync, statSync } from 'node:fs';
    import { createRequire } from 'node:module';
    import { relative } from 'node:path';
    import { fileURLToPath } from 'node:url';
    const require = createRequire(import.meta.url);
    const resolve = (name, load) => {
      try {
        const resolved = load(name);
        if (resolved.startsWith('node:')) return resolved;
        const target = resolved.startsWith('file:') ? fileURLToPath(resolved) : resolved;
        return existsSync(target) && statSync(target).isFile() ? relative(process.cwd(), target).replaceAll('\\\\', '/') : null;
      } catch (error) {
        return error.code;
      }
    };
    console.log(JSON.stringify(process.argv.slice(1).map(name => [
      resolve(name, import.meta.resolve),
      resolve(name, require.resolve),
    ])));
  `;
  return JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', script, ...specifiers], {
      cwd: root,
      encoding: 'utf8',
    }),
  );
}

function moduleEdges({ graph }: PipelineResult, kind: 'CALLS' | 'IMPORTS') {
  return Array.from(graph.iterRelationshipsByType(kind), (edge) => [
    edge.sourceId,
    edge.targetId,
  ]).sort();
}

it.each(['imports', 'exports'])('uses Node %s conditions at each import site', async (field) => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-node-conditions-'));
  try {
    const prefix = field === 'imports' ? '#local' : 'palette';
    const key = field === 'imports' ? prefix : '.';
    const api = prefix + '/api';
    const blocked = prefix + '/private';
    const open = prefix + '/public';
    const ordered = prefix + '/ordered';
    const rejected =
      field === 'imports' ? 'ERR_PACKAGE_IMPORT_NOT_DEFINED' : 'ERR_PACKAGE_PATH_NOT_EXPORTED';
    const draw = 'export function draw() { return 1; }\n';
    writeFixtureRepo(root, {
      'package.json': JSON.stringify({
        name: 'palette',
        type: 'module',
        [field]: {
          [key + '/api']: {
            types: './decoy.js',
            node: { require: './paint.cjs', import: './paint.mjs' },
            default: './decoy.js',
          },
          [key + '/ordered']: { default: './chosen.js', node: './decoy.js' },
          [key + '/private']: null,
          [key + '/*']: './src/*.mjs',
        },
      }),
      'paint.mjs': draw,
      'paint.mts': draw,
      'paint.cjs': 'exports.draw = function draw() { return 2; };\n',
      'paint.cts': draw,
      'decoy.js': draw,
      'chosen.js': draw,
      'src/private.mjs': draw,
      'src/public.mjs': draw,
      'forward.cjs': `const paint = require('${api}');
const { draw } = require('${api}');
exports.byMember = paint.draw;
exports.byName = draw;
`,
      'consumer.cjs': `const { byMember, byName } = require('./forward.cjs');
function first() { return byMember(); }
function second() { return byName(); }
`,
      'entry.mjs': `import { draw } from '${api}';
import { draw as denied } from '${blocked}';
export function render() { return draw(); }
export function forbidden() { return denied(); }
`,
      'entry.cjs': `const { draw } = require('${api}');
const { draw: allowed } = require('${open}');
const { draw: orderedDraw } = require('${ordered}');
const { draw: denied } = require('${blocked}');
function render() { return draw(); }
function sibling() { return allowed(); }
function first() { return orderedDraw(); }
function forbidden() { return denied(); }
async function lazy() {
  const { draw: later } = await import('${api}');
  return later();
}
`,
    });
    assert.deepEqual(nodeTargets(root, [api, blocked, open, ordered]), [
      ['paint.mjs', 'paint.cjs'],
      [rejected, rejected],
      ['src/public.mjs', 'src/public.mjs'],
      ['chosen.js', 'chosen.js'],
    ]);
    const result = await runPipelineFromRepo(root, () => {});
    assert.deepEqual(moduleEdges(result, 'IMPORTS'), [
      ['File:consumer.cjs', 'File:forward.cjs'],
      ['File:entry.cjs', 'File:chosen.js'],
      ['File:entry.cjs', 'File:paint.cjs'],
      ['File:entry.cjs', 'File:paint.mjs'],
      ['File:entry.cjs', 'File:src/public.mjs'],
      ['File:entry.mjs', 'File:paint.mjs'],
      ['File:forward.cjs', 'File:paint.cjs'],
    ]);
    assert.deepEqual(moduleEdges(result, 'CALLS'), [
      ['Function:consumer.cjs:first', 'Function:paint.cjs:draw'],
      ['Function:consumer.cjs:second', 'Function:paint.cjs:draw'],
      ['Function:entry.cjs:first', 'Function:chosen.js:draw'],
      ['Function:entry.cjs:lazy', 'Function:paint.mjs:draw'],
      ['Function:entry.cjs:render', 'Function:paint.cjs:draw'],
      ['Function:entry.cjs:sibling', 'Function:src/public.mjs:draw'],
      ['Function:entry.mjs:render', 'Function:paint.mjs:draw'],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('selects a Node URL before looking for any indexed implementation', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-node-targets-'));
  try {
    const draw = 'export function draw() { return 1; }\n';
    const files: Record<string, string> = {
      'package.json': JSON.stringify({
        name: 'palette',
        type: 'module',
        exports: './nested.js',
        imports: {
          '#missing': { node: './missing.mjs', default: './decoy.mjs' },
          '#inactive': { browser: './decoy.mjs' },
          '#blocked': { node: null, default: './decoy.mjs' },
          '#addons': { browser: './decoy.mjs', 'node-addons': './chosen.mjs' },
          '#sync': { types: './decoy.mjs', 'module-sync': './chosen.mjs' },
          '#array': [{ require: null, import: null }, './chosen.mjs'],
          '#first': ['./missing.mjs', './decoy.mjs'],
          '#literal': './indexed',
          '#doubled': './doubled.js',
          '#external': 'decoy.mjs',
          '#item/*': './lib/*.mjs',
          '#item/*.js': null,
          '#item/pair/*': './lib/*/*.mjs',
          '#': './decoy.mjs',
          '#/decoy': './decoy.mjs',
          '#redirect': ['#sync', './decoy.mjs'],
        },
      }),
      'chosen.mjs': draw,
      'decoy.mjs': draw,
      'indexed.js': draw,
      'indexed.ts': draw,
      'nested.js/index.js': draw,
      'nested.js/index.ts': draw,
      'doubled.js.js': draw,
      'missing.mts': draw,
      'missing.d.cts': 'export declare function draw(): number;\n',
      'theme.d.css.ts': 'export declare function draw(): number;\n',
      'lib/red.js.mjs': draw,
      'lib/red/red.mjs': draw,
    };
    const specifiers = [
      '#missing',
      '#inactive',
      '#blocked',
      '#addons',
      '#sync',
      '#array',
      '#first',
      '#literal',
      '#external',
      '#item/red.js',
      '#item/pair/red',
      'palette/decoy.mjs',
      './missing.mjs',
      './missing.cjs',
      './theme.css',
      './indexed',
      // Only relative require() may probe a JS-looking name as a file stem or directory.
      './nested.js',
      './doubled.js',
      'palette',
      '#doubled',
      '#',
      '#/decoy',
      '#redirect',
    ];
    for (const [i, name] of specifiers.entries()) {
      files['use-' + i + '.mjs'] =
        `import { draw } from '${name}';\nexport function render() { return draw(); }\n`;
      files['use-' + i + '.cjs'] =
        `const { draw } = require('${name}');\nfunction render() { return draw(); }\n`;
    }
    writeFixtureRepo(root, files);
    const expected = nodeTargets(root, specifiers);
    assert.deepEqual(expected.slice(-3), [
      ['ERR_INVALID_MODULE_SPECIFIER', 'ERR_INVALID_MODULE_SPECIFIER'],
      ['ERR_INVALID_MODULE_SPECIFIER', 'ERR_INVALID_MODULE_SPECIFIER'],
      ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'],
    ]);
    const imports: string[][] = [];
    const calls: string[][] = [];
    for (const [i, targets] of expected.entries()) {
      for (const [mode, target] of targets.entries()) {
        if (!Object.hasOwn(files, target)) continue;
        const file = 'use-' + i + (mode === 0 ? '.mjs' : '.cjs');
        imports.push(['File:' + file, 'File:' + target]);
        calls.push(['Function:' + file + ':render', 'Function:' + target + ':draw']);
      }
    }
    assert.equal(imports.length, 11);
    const { graph } = await runPipelineFromRepo(root, () => {});
    for (const [kind, edges] of [
      ['IMPORTS', imports],
      ['CALLS', calls],
    ] as const) {
      assert.deepEqual(
        Array.from(graph.iterRelationshipsByType(kind), (edge) => [
          edge.sourceId,
          edge.targetId,
        ]).sort(),
        edges.sort(),
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('resolves .js sites under their declared Node package type', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-node-js-'));
  try {
    const draw = 'export function draw() { return 1; }\n';
    const common = 'exports.draw = function draw() { return 2; };\n';
    writeFixtureRepo(root, {
      'package.json': JSON.stringify({ type: 'module' }),
      'paint.js': draw,
      'paint.ts': draw,
      'set/index.js': draw,
      'entry.js': `import { draw as absent } from './paint';
import { draw as directory } from './set';
import { draw } from './paint.js';
export function render() { return draw(); }
export function refused() { return absent() + directory(); }
`,
      'common/package.json': JSON.stringify({ type: 'commonjs' }),
      'common/paint.js': common,
      'common/paint.ts': draw,
      'common/set/index.js': common,
      'common/set/index.ts': draw,
      'common/only.ts': draw,
      'common/entry.js': `const { draw } = require('./paint');
const { draw: group } = require('./set');
const { draw: absent } = require('./only');
function render() { return draw() + group(); }
function refused() { return absent(); }
async function lazy() {
  const { draw: inferred } = await import('./paint');
  return inferred();
}
async function exact() {
  const { draw: loaded } = await import('./paint.js');
  return loaded();
}
`,
    });
    assert.deepEqual(nodeTargets(root, ['./paint', './paint.js', './set']), [
      [null, 'paint.js'],
      ['paint.js', 'paint.js'],
      [null, 'set/index.js'],
    ]);
    assert.deepEqual(
      nodeTargets(path.join(root, 'common'), ['./paint', './only', './paint.js', './set']),
      [
        [null, 'paint.js'],
        [null, 'MODULE_NOT_FOUND'],
        ['paint.js', 'paint.js'],
        [null, 'set/index.js'],
      ],
    );
    const { graph } = await runPipelineFromRepo(root, () => {});
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]).sort(),
      [
        ['File:common/entry.js', 'File:common/paint.js'],
        ['File:common/entry.js', 'File:common/set/index.js'],
        ['File:entry.js', 'File:paint.js'],
      ],
    );
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]).sort(),
      [
        ['Function:common/entry.js:exact', 'Function:common/paint.js:draw'],
        ['Function:common/entry.js:render', 'Function:common/paint.js:draw'],
        ['Function:common/entry.js:render', 'Function:common/set/index.js:draw'],
        ['Function:entry.js:render', 'Function:paint.js:draw'],
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('uses Node require without a package type outside the compiler project', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-js-require-'));
  try {
    writeFixtureRepo(root, {
      'package.json': '{}',
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', allowJs: true, noEmit: true, types: [] },
        files: ['checked.js'],
      }),
      'paint.js': 'exports.draw = function draw() {};\n',
      'paint.ts': 'export function draw() {}\n',
      'only.ts': 'export function draw() {}\n',
      'entry.js': `const { draw } = require('./paint');
const { draw: absent } = require('./only');
function render() { draw(); }
function refused() { absent(); }
`,
      'checked.js': "const { draw } = require('./paint'); function render() { draw(); }",
    });
    assert.deepEqual(nodeTargets(root, ['./paint', './only']), [
      [null, 'paint.js'],
      [null, 'MODULE_NOT_FOUND'],
    ]);
    const { graph } = await runPipelineFromRepo(root, () => {});
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]).sort(),
      [
        ['File:checked.js', 'File:paint.ts'],
        ['File:entry.js', 'File:paint.js'],
      ],
    );
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]).sort(),
      [
        ['Function:checked.js:render', 'Function:paint.ts:draw'],
        ['Function:entry.js:render', 'Function:paint.js:draw'],
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps Node self-references inside their package with legacy compiler settings', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-node-self-'));
  try {
    writeFixtureRepo(root, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'CommonJS', moduleResolution: 'node10' },
        files: ['legacy.ts'],
      }),
      'legacy.ts': 'export const id = 1;',
      'package.json': JSON.stringify({ name: 'paint', type: 'commonjs', exports: './paint.js' }),
      'paint.js': 'exports.draw = function draw() {};',
      'entry.js': "const { draw } = require('paint'); function render() { draw(); }",
      'nested/package.json': '{"type":"commonjs"}',
      'nested/app.js': "const { draw } = require('paint'); function outside() { draw(); }",
    });
    assert.deepEqual(nodeTargets(root, ['paint']), [['paint.js', 'paint.js']]);
    assert.deepEqual(nodeTargets(path.join(root, 'nested'), ['paint']), [
      ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'],
    ]);
    const { graph } = await runPipelineFromRepo(root, () => {});
    assert.deepEqual(
      [...graph.iterRelationshipsByType('IMPORTS')].map((edge) => [edge.sourceId, edge.targetId]),
      [['File:entry.js', 'File:paint.js']],
    );
    assert.deepEqual(
      [...graph.iterRelationshipsByType('CALLS')].map((edge) => [edge.sourceId, edge.targetId]),
      [['Function:entry.js:render', 'Function:paint.js:draw']],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['module', undefined])('limits aliases to selected scripts with type %s', async (type) => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-node-aliases-'));
  try {
    const draw = 'export function draw() { return 1; }';
    const use = "import { draw } from 'palette'; export function render() { return draw(); }";
    const paths = { palette: ['./alias.js'], 'node:fs': ['./alias.js'] };
    writeFixtureRepo(root, {
      'package.json': JSON.stringify({ name: 'palette', type, exports: './actual.js' }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          allowJs: true,
          moduleResolution: 'bundler',
          module: 'ESNext',
          moduleSuffixes: ['.native', ''],
          paths,
          noEmit: true,
          types: [],
          rootDir: '.',
        },
        include: ['typed/**/*'],
      }),
      'actual.js': draw,
      'alias.js': draw,
      'alias.native.js': draw,
      'app.mjs': "import 'node:fs'; " + use,
      'app.js': use,
      'app.cjs': "const { draw } = require('palette'); function render() { return draw(); }",
      'typed/app.mjs': use,
      'typed/launch.cjs':
        "const { draw } = require('palette'); function render() { return draw(); }",
      'typed/client.js': use,
      'plain/tsconfig.json': JSON.stringify({ compilerOptions: { paths } }),
      'plain/alias.js': draw,
      'plain/app.js': use,
      'owned/jsconfig.json': JSON.stringify({ compilerOptions: { paths } }),
      'owned/alias.js': draw,
      'owned/app.js': use,
    });
    assert.deepEqual(nodeTargets(root, ['palette', 'node:fs']), [
      ['actual.js', 'actual.js'],
      ['node:fs', 'node:fs'],
    ]);
    const trace = compilerImportTrace(root, 'tsconfig.json');
    assert.equal(
      trace.get(path.join(root, 'typed/app.mjs'))?.get('palette'),
      path.join(root, 'alias.native.js'),
    );
    assert.deepEqual(nodeTargets(path.join(root, 'typed'), ['palette']), [
      ['../actual.js', '../actual.js'],
    ]);
    const { graph } = await runPipelineFromRepo(root, () => {});
    const expected = [
      ['app.mjs', 'actual.js'],
      ['app.js', 'actual.js'],
      ['app.cjs', 'actual.js'],
      ['typed/app.mjs', 'actual.js'],
      ['typed/launch.cjs', 'actual.js'],
      ['typed/client.js', 'alias.native.js'],
      ['plain/app.js', 'actual.js'],
      ['owned/app.js', 'owned/alias.js'],
    ];
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]).sort(),
      expected.map(([file, target]) => ['File:' + file, 'File:' + target]).sort(),
    );
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]).sort(),
      expected
        .map(([file, target]) => ['Function:' + file + ':render', 'Function:' + target + ':draw'])
        .sort(),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['Node16', 'NodeNext'])(
  'uses compiler paths before package imports for JavaScript under %s',
  async (module) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-js-private-'));
    try {
      const draw = 'export function draw() { return 1; }';
      writeFixtureRepo(root, {
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            module,
            moduleResolution: module,
            allowJs: true,
            checkJs: true,
            noEmit: true,
            types: [],
            paths: { '#util': ['./mapped.js'], '#fallback': ['./missing.js'] },
          },
        }),
        'package.json': JSON.stringify({
          type: 'module',
          imports: { '#util': './actual.js', '#fallback': './actual.js' },
        }),
        'actual.js': draw,
        'mapped.js': draw,
        'entry.js': `import { draw } from '#util';
import { draw as fallback } from '#fallback';
export function render() { return draw() + fallback(); }`,
      });
      assert.deepEqual(nodeTargets(root, ['#util']), [['actual.js', 'actual.js']]);
      const { counts } = await compareProject(root);
      assert.equal(counts.IMPORTS, 2);
      assert.equal(counts.CALLS, 2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('matches both Node loaders when a trailing-slash main has a file sibling', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-node-directory-'));
  try {
    const common = 'exports.draw = function draw() { return 1; };';
    const manifest = (name: string) => JSON.stringify({ name, type: 'commonjs', main: './lib/' });
    const files = {
      'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
      'packages/both/package.json': manifest('both'),
      'packages/both/lib.js': common,
      'packages/both/lib/index.js': common,
      'packages/both/index.js': common,
      'packages/directory/package.json': manifest('directory'),
      'packages/directory/lib/index.js': common,
      'packages/directory/index.js': common,
      'packages/fallback/package.json': manifest('fallback'),
      'packages/fallback/index.js': common,
      'packages/hidden/package.json': manifest('hidden'),
      'packages/hidden/lib.js': common,
      'packages/hidden/lib/.js': common,
      'packages/hidden/lib/index.js': common,
      'packages/dot/package.json': JSON.stringify({ name: 'dot', main: './lib/.' }),
      'packages/dot/lib.js': common,
      'packages/dot/lib/.js': common,
      'packages/dot/lib/..js': common,
      'root.mjs': `import { draw } from 'both';
import { draw as literal } from 'hidden';
import { draw as child } from 'directory';
import { draw as parent } from 'fallback';
export function render() { return literal() + child() + parent(); }
export function refused() { return draw(); }`,
      'root.cjs': `const { draw } = require('both');
const { draw: child } = require('directory');
const { draw: parent } = require('fallback');
function render() { return draw() + child() + parent(); }`,
    };
    writeFixtureRepo(root, files);
    // For the sibling, import infers ".js" but appends it to the original
    // URL. It then fails at lib/.js, even when both index files exist.
    assert.deepEqual(
      withWorkspacePackages(root, (linked: string) => {
        // import.meta.resolve can return the URL of a missing file. Verify
        // that importing this fixture also stops before either index.
        const check = `
          import assert from 'node:assert/strict';
          await assert.rejects(import('both'), { code: 'ERR_MODULE_NOT_FOUND' });
        `;
        execFileSync(process.execPath, ['--input-type=module', '-e', check], { cwd: linked });
        return nodeTargets(linked, ['both', 'directory', 'fallback', 'hidden', 'dot']);
      }),
      [
        [null, 'packages/both/lib.js'],
        ['packages/directory/lib/index.js', 'packages/directory/lib/index.js'],
        ['packages/fallback/index.js', 'packages/fallback/index.js'],
        ['packages/hidden/lib/.js', 'packages/hidden/lib.js'],
        ['packages/dot/lib/..js', 'packages/dot/lib.js'],
      ],
    );
    const packages = await loadNodeWorkspacePackages(root);
    const paths = new Set(Object.keys(files));
    const conditions = {
      node: true,
      nativeScript: true,
      loader: 'import',
      typescript: false,
    } as const;
    assert.equal(
      resolveNodeWorkspaceImport('hidden', packages, paths, conditions),
      'packages/hidden/lib/.js',
    );
    assert.equal(
      resolveNodeWorkspaceImport('dot', packages, paths, conditions),
      'packages/dot/lib/..js',
    );
    // The default scanner excludes dotfiles. An absent target must not
    // redirect the call to a sibling or either index file.
    const { graph } = await runPipelineFromRepo(root, () => {});
    assert.ok(graph.getNode('Function:root.mjs:refused'));
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]).sort(),
      [
        ['Function:root.cjs:render', 'Function:packages/both/lib.js:draw'],
        ['Function:root.cjs:render', 'Function:packages/directory/lib/index.js:draw'],
        ['Function:root.cjs:render', 'Function:packages/fallback/index.js:draw'],
        ['Function:root.mjs:render', 'Function:packages/directory/lib/index.js:draw'],
        ['Function:root.mjs:render', 'Function:packages/fallback/index.js:draw'],
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('uses native entry points and extensions in workspaces without exports', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-node-subpaths-'));
  try {
    const common = 'exports.draw = function draw() { return 1; };';
    const decoy = 'export function draw() { return 2; }';
    const manifest = (main: string) =>
      JSON.stringify({ name: 'palette', type: 'commonjs', main, module: './paint.js' });
    writeFixtureRepo(root, {
      'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
      'packages/lib/package.json': manifest('./paint.cjs'),
      'packages/lib/paint.cjs': common,
      'packages/lib/paint.mjs': decoy,
      'packages/lib/paint.js': common,
      'packages/lib/paint.ts': decoy,
      'packages/lib/kit/index.js': common,
      'packages/lib/kit/index.ts': decoy,
      'packages/lib/only.ts': decoy,
      'packages/other/package.json': JSON.stringify({ name: 'plain', type: 'commonjs' }),
      'packages/other/index.js': common,
      'packages/other/index.ts': decoy,
      'root.cjs': "const { draw } = require('palette'); function render() { return draw(); }",
      'root.mjs': "import { draw } from 'plain'; export function render() { return draw(); }",
      'app.cjs': `const { draw } = require('palette/paint');
const { draw: group } = require('palette/kit');
const { draw: missing } = require('palette/only');
function render() { return draw() + group() + missing(); }`,
      'app.mjs': `import { draw as missing } from 'palette/paint';
import { draw } from 'palette/paint.js';
export function render() { return draw(); }
export function refused() { return missing(); }`,
    });
    assert.deepEqual(
      withWorkspacePackages(root, (linked: string) =>
        nodeTargets(linked, [
          'palette',
          'plain',
          'palette/paint',
          'palette/paint.js',
          'palette/kit',
          'palette/only',
        ]),
      ),
      [
        ['packages/lib/paint.cjs', 'packages/lib/paint.cjs'],
        ['packages/other/index.js', 'packages/other/index.js'],
        [null, 'packages/lib/paint.js'],
        ['packages/lib/paint.js', 'packages/lib/paint.js'],
        [null, 'packages/lib/kit/index.js'],
        [null, 'MODULE_NOT_FOUND'],
      ],
    );
    const { graph } = await runPipelineFromRepo(root, () => {});
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]).sort(),
      [
        ['Function:app.cjs:render', 'Function:packages/lib/kit/index.js:draw'],
        ['Function:app.cjs:render', 'Function:packages/lib/paint.js:draw'],
        ['Function:app.mjs:render', 'Function:packages/lib/paint.js:draw'],
        ['Function:root.cjs:render', 'Function:packages/lib/paint.cjs:draw'],
        ['Function:root.mjs:render', 'Function:packages/other/index.js:draw'],
      ],
    );
    const before = Array.from((await readJsResolutionInputs(root)).settings);
    await writeFile(path.join(root, 'packages/lib/package.json'), manifest('./paint.mjs'));
    assert.notDeepEqual(Array.from((await readJsResolutionInputs(root)).settings), before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('does not replace an external package imports target with the next array item', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-node-external-'));
  try {
    writeFixtureRepo(root, {
      'package.json': JSON.stringify({
        name: 'palette',
        type: 'module',
        imports: { '#io': ['fs', './decoy.js'] },
      }),
      'decoy.js': 'export function readFile() {}\n',
      'entry.mjs': "import { readFile } from '#io';\nexport function read() { readFile(); }\n",
      'entry.cjs': "const { readFile } = require('#io');\nfunction read() { readFile(); }\n",
    });
    assert.deepEqual(nodeTargets(root, ['#io']), [['node:fs', 'ERR_INVALID_URL_SCHEME']]);
    const { graph } = await runPipelineFromRepo(root, () => {});
    assert.deepEqual([...graph.iterRelationshipsByType('IMPORTS')], []);
    assert.deepEqual([...graph.iterRelationshipsByType('CALLS')], []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['plain', 'BOM'])('inherits explicit CommonJS from parent JSON (%s)', async (mode) => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-node-cjs-'));
  const repo = path.join(root, 'repo');
  try {
    writeFixtureRepo(root, {
      'package.json': (mode === 'BOM' ? '\uFEFF' : '') + JSON.stringify({ type: 'commonjs' }),
      'repo/entry.js': `const { draw } = require('./paint');
function render() { return draw(); }
async function refused() {
  const { draw: omitted } = await import('./paint');
  return omitted();
}
`,
      'repo/paint.js': 'exports.draw = function draw() {};\n',
      'repo/paint.ts': 'export function draw() {}\n',
    });
    assert.deepEqual(nodeTargets(repo, ['./paint']), [[null, 'paint.js']]);
    const { graph } = await runPipelineFromRepo(repo, () => {});
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]),
      [['File:entry.js', 'File:paint.js']],
    );
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => [edge.sourceId, edge.targetId]),
      [['Function:entry.js:render', 'Function:paint.js:draw']],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('requires explicit extensions in a checkout inside an ES module package', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-node-esm-'));
  const repo = path.join(root, 'repo');
  try {
    writeFixtureRepo(root, {
      'package.json': JSON.stringify({ type: 'module' }),
      'repo/entry.js': `import { getUser } from './models.js';
import { getUser as omitted } from './models';
import { getUser as missing } from './other.js';
class User { save() {} }
export function run() { const u = getUser(); u.save(); }
export function refused() { const a = omitted(); const b = missing(); a.save(); b.save(); }
export function shadow(getUser) { const u = getUser(); u.save(); }
`,
      'repo/models.js': `export class User { save() {} }
/** @returns {User} */
export function getUser() { return new User(); }
`,
      'repo/other.ts': 'export function getUser() {}\n',
    });
    assert.deepEqual(nodeTargets(repo, ['./models.js', './models', './other.js']), [
      ['models.js', 'models.js'],
      [null, 'models.js'],
      [null, 'MODULE_NOT_FOUND'],
    ]);
    const { graph } = await runPipelineFromRepo(repo, () => {});
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]),
      [['File:entry.js', 'File:models.js']],
    );
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]).sort(),
      [
        ['Function:entry.js:run', 'Function:models.js:getUser'],
        ['Function:entry.js:run', 'Method:models.js:User.save#0'],
        ['Function:models.js:getUser', 'Class:models.js:User'],
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('links a missing emitted file to its mixed-project source without calling declarations', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-js-source-'));
  try {
    writeFixtureRepo(root, {
      'package.json': '{}',
      'entry.js': `import { draw } from './paint.js';
import { draw as literal } from './literal.js';
import { draw as declaration } from './only.js';
import { draw as inferred } from './only';
export function render() { draw(); literal(); }
export function refused() { declaration(); inferred(); }
`,
      'paint.ts': 'export function draw() {}\n',
      'literal.js': 'export function draw() {}\n',
      'literal.ts': 'export function draw() {}\n',
      'only.d.ts': 'export declare function draw(): void;\n',
    });
    const { graph } = await runPipelineFromRepo(root, () => {});
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => edge.targetId).sort(),
      ['File:literal.js', 'File:paint.ts'],
    );
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]).sort(),
      [
        ['Function:entry.js:render', 'Function:literal.js:draw'],
        ['Function:entry.js:render', 'Function:paint.ts:draw'],
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function bundledJsFiles(option: string, overrides: Record<string, unknown> = {}) {
  const draw = 'export function draw() { return 1; }\n';
  return {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        [option]: true,
        noEmit: true,
        types: [],
        module: 'ESNext',
        moduleResolution: 'bundler',
        customConditions: ['mobile'],
        moduleSuffixes: ['.native', ''],
        ...overrides,
      },
    }),
    'package.json': JSON.stringify({
      type: 'module',
      name: 'palette',
      imports: { '#private': { mobile: './private.js', node: './node.js' } },
      exports: { mobile: './public.js', node: './node.js' },
    }),
    'relative.native.js': draw,
    'relative.js': draw,
    'private.native.js': draw,
    'private.js': draw,
    'public.native.js': draw,
    'public.js': draw,
    'node.js': draw,
  };
}

it.each(['allowJs', 'checkJs'])(
  'uses bundler conditions and suffixes in JavaScript with %s',
  async (option) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-js-bundler-'));
    try {
      writeFixtureRepo(root, {
        ...bundledJsFiles(option),
        'entry.js': `import { draw as local } from '#private';
import { draw as published } from 'palette';
import { draw as sibling } from './relative.js';
export function render() { return local() + published() + sibling(); }
`,
      });
      const { counts } = await compareProject(root);
      assert.equal(counts.IMPORTS, 3);
      assert.equal(counts.CALLS, 3);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each(['Preserve', 'ESNext', 'CommonJS'])(
  'uses implicit Bundler resolution for included JavaScript under %s',
  async (module) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-js-default-mode-'));
    try {
      writeFixtureRepo(root, {
        ...bundledJsFiles('checkJs', {
          module,
          moduleResolution: undefined,
          resolvePackageJsonImports: false,
        }),
        'entry.js': `import { draw } from '#private';
import { draw as published } from 'palette';
export function render() { return draw() + published(); }
`,
      });
      const { counts } = await compareProject(root, {}, ['entry.js:1:21 TS2307']);
      assert.equal(counts.IMPORTS, 1);
      assert.equal(counts.CALLS, 1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('applies the compiler jsconfig default before inherited options and honors an explicit override', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-jsconfig-'));
  try {
    const draw = 'export function draw() {}';
    const use = "import { draw } from 'palette'; export function render() { draw(); }";
    const options = { paths: { palette: ['./alias.js'] } };
    const base = { extends: '../base.json' };
    writeFixtureRepo(root, {
      'package.json': JSON.stringify({ name: 'palette', type: 'module', exports: './actual.js' }),
      'actual.js': draw,
      'base.json': JSON.stringify({ compilerOptions: { allowJs: false } }),
      'enabled/jsconfig.json': JSON.stringify({ ...base, compilerOptions: options }),
      'inherited/tsconfig.json': JSON.stringify({ ...base, compilerOptions: options }),
      'disabled/jsconfig.json': JSON.stringify({
        ...base,
        compilerOptions: { ...options, allowJs: false },
      }),
      'enabled/alias.js': draw,
      'disabled/alias.js': draw,
      'enabled/app.js': use,
      'disabled/app.js': use,
      'disabled/other.ts': 'export {};',
      'inherited/app.js': use,
      'inherited/alias.js': draw,
      'inherited/other.ts': 'export {};',
    });
    for (const dir of ['enabled', 'disabled', 'inherited']) {
      const config = path.join(root, dir, dir === 'inherited' ? 'tsconfig.json' : 'jsconfig.json');
      const shown = JSON.parse(
        execFileSync(process.execPath, [compilerPath('tsc'), '--project', config, '--showConfig'], {
          encoding: 'utf8',
        }),
      );
      assert.equal(shown.compilerOptions.allowJs, dir === 'enabled');
      assert.equal(shown.files.includes('./app.js'), dir === 'enabled');
    }
    const { graph } = await runPipelineFromRepo(root, () => {});
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]).sort(),
      [
        ['Function:disabled/app.js:render', 'Function:actual.js:draw'],
        ['Function:enabled/app.js:render', 'Function:enabled/alias.js:draw'],
        ['Function:inherited/app.js:render', 'Function:actual.js:draw'],
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('ignores JavaScript glob matches in a TS-only solution project', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-js-solution-'));
  try {
    const files = bundledJsFiles('allowJs');
    const server = (allowJs: boolean) =>
      JSON.stringify({
        compilerOptions: { module: 'NodeNext', types: [], noEmit: true, allowJs },
        include: ['**/*'],
      });
    writeFixtureRepo(root, {
      ...files,
      'tsconfig.web.json': files['tsconfig.json'],
      'tsconfig.server.json': server(false),
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './tsconfig.web.json' }, { path: './tsconfig.server.json' }],
      }),
      'server.ts': 'export const port = 1;',
      'entry.js': "import { draw } from '#private'; export function render() { return draw(); }",
    });
    const { counts } = await compareProject(root);
    assert.equal(counts.IMPORTS, 1);
    assert.equal(counts.CALLS, 1);

    // When both projects include the same file their targets genuinely disagree.
    await writeFile(path.join(root, 'tsconfig.server.json'), server(true));
    const { graph } = await runPipelineFromRepo(root, () => {});
    assert.deepEqual(Array.from(graph.iterRelationshipsByType('CALLS')), []);
    assert.deepEqual(Array.from(graph.iterRelationshipsByType('IMPORTS')), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps native launchers outside baseUrl even when included in a JavaScript project', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-js-baseurl-'));
  try {
    const draw = 'export function draw() {}';
    const use = "import {draw} from 'palette'; export function render(){draw()}";
    writeFixtureRepo(root, {
      ...bundledJsFiles('allowJs', { baseUrl: './src' }),
      'src/palette.js': draw,
      'entry.mjs': use,
      'require.cjs': "const {draw}=require('palette'); function render(){draw()}",
      'client.js': use,
    });
    assert.deepEqual(nodeTargets(root, ['palette']), [['node.js', 'node.js']]);
    await assertModuleCalls(root, [
      ['entry.mjs', 'node.js'],
      ['require.cjs', 'node.js'],
      ['client.js', 'src/palette.js'],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps explicit Node launchers and disabled JS outside bundler resolution', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-js-node-'));
  try {
    writeFixtureRepo(root, {
      ...bundledJsFiles('allowJs'),
      'entry.mjs': "import { draw } from 'palette'; export function render() { draw(); }",
      'entry.cjs': "const { draw } = require('#private'); function render() { draw(); }",
      'app/tsconfig.json': JSON.stringify({
        extends: '../tsconfig.json',
        compilerOptions: { allowJs: false },
      }),
      'app/entry.js': "import { draw } from '../relative.js'; export function render() { draw(); }",
    });
    assert.deepEqual(nodeTargets(root, ['palette', '#private', './relative.js']), [
      ['node.js', 'node.js'],
      ['node.js', 'node.js'],
      ['relative.js', 'relative.js'],
    ]);
    const { graph } = await runPipelineFromRepo(root, () => {});
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]).sort(),
      [
        ['Function:app/entry.js:render', 'Function:relative.js:draw'],
        ['Function:entry.cjs:render', 'Function:node.js:draw'],
        ['Function:entry.mjs:render', 'Function:node.js:draw'],
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['allowJs', 'checkJs'])(
  'uses compiler-selected declaration signatures with %s',
  async (option) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-js-signatures-'));
    try {
      const signature = 'export declare function draw(): void;\n';
      writeFixtureRepo(root, {
        'tsconfig.json': JSON.stringify({
          files: ['entry.js'],
          compilerOptions: {
            [option]: true,
            noEmit: true,
            types: [],
            module: 'ESNext',
            moduleResolution: 'bundler',
          },
        }),
        'excluded.js': `import { draw } from './paint.js';
export function excluded() { draw(); }`,
        'entry.js': `import { draw } from './paint.js';
import { draw as modern } from './modern.mjs';
import { draw as legacy } from './legacy.cjs';
export function render() { draw(); modern(); legacy(); }
`,
        'paint.d.ts': signature,
        'modern.d.mts': signature,
        'legacy.d.cts': signature,
      });
      const { counts } = await compareProject(root);
      assert.equal(counts.IMPORTS, 3);
      assert.equal(counts.CALLS, 3);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each(['entry.js', 'entry.ts', 'bridge.ts'])(
  'includes transitive JavaScript dependencies through %s without admitting disconnected scripts',
  async (source) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-js-transitive-'));
    try {
      const entry = source === 'entry.ts' ? source : 'entry.js';
      const bridge = source === 'bridge.ts' ? source : 'bridge.js';
      writeFixtureRepo(root, {
        'tsconfig.json': JSON.stringify({
          files: [entry],
          compilerOptions: {
            allowJs: true,
            checkJs: true,
            noEmit: true,
            types: [],
            module: 'ESNext',
            moduleResolution: 'bundler',
          },
        }),
        // The dependency sorts before its importer, and the re-export creates a cycle.
        'a.js': `import { draw } from './paint.js';
import './bridge.js';
export function used() { draw(); }`,
        [bridge]: "export { used } from './a.js';",
        [entry]: `import { used } from './bridge.js';
export function render() { used(); }`,
        'outside.js': `import { draw } from './other.js';
export function unused() { draw(); }`,
        'other.d.ts': 'export declare function draw(): void;',
        'paint.d.ts': 'export declare function draw(): void;',
        'paint.js': 'export function draw() {}',
      });
      const { counts } = await compareProject(root);
      assert.equal(counts.IMPORTS, 4);
      assert.equal(counts.CALLS, 2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('keeps explicit declaration imports as type evidence only (TS2846)', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-js-ambient-'));
  try {
    const files: Record<string, string> = { 'package.json': JSON.stringify({ type: 'module' }) };
    const variants = ['cts', 'mts', 'ts'];
    for (const ext of variants) {
      files[ext + '.d.' + ext] = `export declare function draw(): void;
export interface Paint { paint(): void; }
`;
      files[ext + '.js'] = `import { draw, Paint } from './${ext}.d.${ext}';
/** @implements {Paint} */
export class Vessel { paint() {} }
export function refused() { draw(); }
`;
    }
    writeFixtureRepo(root, files);
    const { graph } = await runPipelineFromRepo(root, () => {});
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('IMPLEMENTS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]).sort(),
      variants.map((ext) => [`Class:${ext}.js:Vessel`, `Interface:${ext}.d.${ext}:Paint`]),
    );
    assert.deepEqual(Array.from(graph.iterRelationshipsByType('CALLS')), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('uses root exports across a package boundary only through an explicit link', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-root-link-'));
  const nested = path.join(root, 'nested');
  const manifest = { name: '@demo/host', type: 'module' };
  try {
    const source = "import { draw } from '@demo/host'; export function render() { return draw(); }";
    writeFixtureRepo(root, {
      'package.json': JSON.stringify(manifest),
      'index.js': 'export function draw() { return 2; }',
      'actual.js': 'export function draw() { return 1; }',
      'app.mjs': source,
      'nested/package.json': '{}',
      'nested/app.mjs': source,
      'nested/app.cjs':
        "const { draw } = require('@demo/host'); function render() { return draw(); }",
    });
    const settings = async () => Array.from((await readJsResolutionInputs(root)).settings);
    const check = async (callers: string[], target = 'actual.js') => {
      const { graph } = await runPipelineFromRepo(root, () => {});
      assert.deepEqual(
        Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
          edge.sourceId,
          edge.targetId,
        ]).sort(),
        callers.map((from) => ['File:' + from, 'File:' + target]),
      );
      assert.deepEqual(
        Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => [
          edge.sourceId,
          edge.targetId,
        ]).sort(),
        callers.map((from) => ['Function:' + from + ':render', 'Function:' + target + ':draw']),
      );
    };
    const missing = ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'];
    assert.deepEqual(nodeTargets(root, ['@demo/host']), [missing]);
    assert.deepEqual(nodeTargets(nested, ['@demo/host']), [missing]);
    await check([]);
    const file = path.join(root, 'package.json');
    await writeFile(file, JSON.stringify({ ...manifest, exports: './actual.js' }));
    assert.deepEqual(nodeTargets(root, ['@demo/host']), [['actual.js', 'actual.js']]);
    assert.deepEqual(nodeTargets(nested, ['@demo/host']), [
      ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'],
    ]);
    const before = await settings();
    await check(['app.mjs']);
    const scope = path.join(root, 'node_modules', '@demo');
    await mkdir(scope, { recursive: true });
    await symlink(root, path.join(scope, 'host'), 'junction');
    assert.deepEqual(nodeTargets(nested, ['@demo/host']), [['../actual.js', '../actual.js']]);
    assert.notDeepEqual(await settings(), before);
    const callers = ['app.mjs', 'nested/app.cjs', 'nested/app.mjs'];
    await check(callers);
    await writeFile(file, JSON.stringify({ ...manifest, main: './index.js' }));
    assert.deepEqual(nodeTargets(nested, ['@demo/host']), [['../index.js', '../index.js']]);
    await check(callers, 'index.js');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function assertModuleCalls(
  root: string,
  selected: [string, string][],
  options: PipelineOptions = {},
) {
  const result = await runPipelineFromRepo(root, () => {}, options);
  assert.deepEqual(
    moduleEdges(result, 'IMPORTS'),
    selected.map(([from, to]) => ['File:' + from, 'File:' + to]).sort(),
  );
  assert.deepEqual(
    moduleEdges(result, 'CALLS'),
    selected
      .map(([from, to]) => ['Function:' + from + ':render', 'Function:' + to + ':draw'])
      .sort(),
  );
  return result;
}

it('keeps discovered sources out of native package exports on cold and replayed graphs', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-node-source-'));
  const repo = path.join(root, 'repo');
  const storage = path.join(root, 'store');
  try {
    await mkdir(repo);
    const source = 'packages/palette/src/index.js';
    const output = 'packages/palette/dist/index.js';
    const common = 'exports.draw = function draw() { return 1; };';
    const draw = 'export function draw() { return 2; }';
    writeFixtureRepo(repo, {
      'package.json': '{"workspaces":["packages/*"]}',
      'packages/palette/package.json': JSON.stringify({
        name: 'palette',
        type: 'commonjs',
        exports: './dist/index.js',
        source: 'src/index.js',
      }),
      [source]: common,
      'packages/ready/package.json': JSON.stringify({
        name: 'ready',
        exports: { types: './typed.ts', import: './actual.mjs', require: './actual.cjs' },
      }),
      'packages/ready/actual.mjs': draw,
      'packages/ready/actual.cjs': common,
      'packages/ready/typed.ts': draw,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', types: [], noEmit: true },
        files: ['entry.ts'],
      }),
      'entry.ts': "import { draw } from 'ready'; export function render() { return draw(); }",
      'workspace.js': "import { draw } from 'palette'; export function render() { return draw(); }",
      'entry.mjs': `import { draw } from 'ready';
import { draw as absent } from 'palette';
export function render() { return draw() + absent(); }`,
      'entry.cjs': `const { draw } = require('ready');
const { draw: absent } = require('palette');
function render() { return draw() + absent(); }`,
    });
    // Workspace discovery still supplies the explicitly declared source entry.
    const packages = await loadNodeWorkspacePackages(repo);
    assert.equal(resolveNodeWorkspaceImport('palette', packages, new Set([source])), source);
    const identity = await runtimeParseIdentity();
    for (const replay of [false, true]) {
      // Node can select a build output the repository walker does not index.
      if (replay) {
        await mkdir(path.join(repo, 'packages/palette/dist'));
        await writeFile(path.join(repo, output), common);
      }
      withWorkspacePackages(repo, (linked: string) => {
        assert.deepEqual(nodeTargets(linked, ['palette', 'ready']), [
          replay ? [output, output] : [null, 'MODULE_NOT_FOUND'],
          ['packages/ready/actual.mjs', 'packages/ready/actual.cjs'],
        ]);
        const trace = compilerImportTrace(linked, 'tsconfig.json');
        assert.equal(
          trace.get(path.join(linked, 'entry.ts'))?.get('ready'),
          path.join(linked, 'packages/ready/typed.ts'),
        );
      });
      const parseCache = await loadParseCache(storage, identity, storage);
      const result = await assertModuleCalls(
        repo,
        [
          ['entry.mjs', 'packages/ready/actual.mjs'],
          ['entry.cjs', 'packages/ready/actual.cjs'],
          ['entry.ts', 'packages/ready/typed.ts'],
          ['workspace.js', source],
        ],
        { workerPoolSize: 1, parseCache },
      );
      assert.equal(result.usedWorkerPool, !replay);
      assert.deepEqual(result.scopeExtractionFailures, []);
      assert.equal(result.graph.getNode('File:' + output), undefined);
      if (replay) assert.equal(result.parseCacheHitFileCount, 8);
      else await saveParseCache(storage, parseCache);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('decodes only native ESM subpaths inside a package without exports', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-package-subpaths-'));
  try {
    const dir = 'packages/paint%20/';
    const draw = 'export function draw() {}';
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
      [dir + 'package.json']: JSON.stringify({
        name: '@example/paint',
        type: 'module',
        main: './brush.js',
      }),
      [dir + 'two words.js']: draw,
      [dir + 'two%20words.js']: draw,
      [dir + 'two%2520words.js']: draw,
      [dir + 'brush.js']: draw,
      [dir + 'color#name.js']: draw,
      [dir + 'bad%.js']: draw,
      [dir + 'dir%2Fbrush.js']: draw,
      [dir + 'dir/brush.js']: draw,
      [dir + 'dir.js']: draw,
      [dir + 'dir/index.js']: draw,
    };
    const tails = [
      'two%20words.js',
      'two%2520words.js',
      'two%20words.js#theme',
      'brush.js?v=1',
      'brush.js#sample',
      'color%23name.js',
      'bad%.js',
      'dir%2Fbrush.js',
      'dir/%2e%2E/brush.js',
      'brush.js#%2F',
      'brush',
      'dir//../brush.js',
      'brush.js/.',
      '',
      'dir/',
      'dir//',
      'dir/.',
      'dir/..',
      'br\tush.js',
      'brush.js ',
      'br%09ush.js',
      'brush.js?dir=/',
    ];
    const specifiers = tails.map((tail) => '@example/paint/' + tail);
    for (const [i, name] of specifiers.entries()) {
      files['entry' + i + '.mjs'] =
        `import {draw} from '${name}'; export function render(){draw()}`;
      files['entry' + i + '.cjs'] = `const {draw}=require('${name}'); function render(){draw()}`;
    }
    writeFixtureRepo(root, files);
    const targets = withWorkspacePackages(root, (linked: string) =>
      nodeTargets(linked, specifiers),
    );
    assert.deepEqual(targets, [
      [dir + 'two words.js', dir + 'two%20words.js'],
      [dir + 'two%20words.js', dir + 'two%2520words.js'],
      [dir + 'two words.js', 'MODULE_NOT_FOUND'],
      [dir + 'brush.js', 'MODULE_NOT_FOUND'],
      [dir + 'brush.js', 'MODULE_NOT_FOUND'],
      [dir + 'color#name.js', 'MODULE_NOT_FOUND'],
      [null, dir + 'bad%.js'],
      ['ERR_INVALID_MODULE_SPECIFIER', dir + 'dir%2Fbrush.js'],
      [dir + 'brush.js', 'MODULE_NOT_FOUND'],
      [dir + 'brush.js', 'MODULE_NOT_FOUND'],
      [null, dir + 'brush.js'],
      [dir + 'dir/brush.js', dir + 'brush.js'],
      [null, 'MODULE_NOT_FOUND'],
      [null, dir + 'brush.js'],
      [null, dir + 'dir/index.js'],
      [null, dir + 'dir/index.js'],
      [null, dir + 'dir/index.js'],
      [null, dir + 'brush.js'],
      [dir + 'brush.js', 'MODULE_NOT_FOUND'],
      [dir + 'brush.js', 'MODULE_NOT_FOUND'],
      [null, 'MODULE_NOT_FOUND'],
      [dir + 'brush.js', 'MODULE_NOT_FOUND'],
    ]);
    const selected: [string, string][] = [];
    for (const [i, [esm, common]] of targets.entries()) {
      if (esm && esm !== 'ERR_INVALID_MODULE_SPECIFIER') selected.push(['entry' + i + '.mjs', esm]);
      if (common !== 'MODULE_NOT_FOUND') selected.push(['entry' + i + '.cjs', common]);
    }
    assert.equal(selected.length, 23);
    await assertModuleCalls(root, selected);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('selects a nested CommonJS main after file probes and before the directory index', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-directory-main-'));
  try {
    const draw = 'exports.draw = function draw() {};';
    const deep = 'd/'.repeat(24) + 'ink';
    const files: Record<string, string> = {
      'package.json': '{"workspaces":["packages/*"],"main":"./entry.js"}',
      'entry.js': draw,
      'index.js': draw,
      'up/package.json': '{"main":".."}',
      'up/index.js': draw,
      'packages/lib/package.json': '{"name":"palette","type":"commonjs","main":"./root.js"}',
      'packages/lib/index.js': draw,
      'packages/lib/root.js': draw,
      'packages/lib.js': draw,
      'packages/lib/parent/package.json': '{"main":".."}',
      'packages/lib/parent/index.js': draw,
      'packages/lib/slash/package.json': '{"main":"./lib/"}',
      'packages/lib/slash/lib.js': draw,
      'packages/lib/slash/lib/index.js': draw,
      'packages/lib/kit/package.json': '{"main":"./entry.js","exports":"./index.js"}',
      'packages/lib/kit/entry.js': draw,
      'packages/lib/kit/entry.ts': draw,
      'packages/lib/kit/index.js': draw,
      'packages/lib/sibling.js': draw,
      'packages/lib/sibling/package.json': '{"main":"./brush"}',
      'packages/lib/sibling/brush/index.js': draw,
      'packages/lib/sibling/index.js': draw,
      'packages/lib/plain/package.json': '{}',
      'packages/lib/plain/index.js': draw,
      [`packages/lib/${deep}/package.json`]: '{"main":"./ink.cjs"}',
      [`packages/lib/${deep}/ink.cjs`]: draw,
      [`packages/lib/${deep}/index.js`]: draw,
      'packages/lib/broken/package.json': '{',
      'packages/lib/broken/index.js': draw,
    };
    const specifiers = [
      'kit',
      'kit/',
      'sibling',
      'sibling/',
      'plain/',
      'parent',
      'slash',
      deep,
      'broken',
    ].map((tail) => 'palette/' + tail);
    // A relative path can see the physical sibling of a workspace directory.
    specifiers.push(
      './packages/lib/kit',
      './packages/lib/sibling/',
      './packages/lib/parent',
      '.',
      './up',
    );
    for (const [i, name] of specifiers.entries()) {
      files['use' + i + '.mjs'] = `import {draw} from '${name}'; export function render(){draw()}`;
      files['use' + i + '.cjs'] = `const {draw}=require('${name}'); function render(){draw()}`;
    }
    writeFixtureRepo(root, files);
    const targets = withWorkspacePackages(root, (linked: string) =>
      nodeTargets(linked, specifiers),
    );
    assert.deepEqual(targets, [
      [null, 'packages/lib/kit/entry.js'],
      [null, 'packages/lib/kit/entry.js'],
      [null, 'packages/lib/sibling.js'],
      [null, 'packages/lib/sibling/brush/index.js'],
      [null, 'packages/lib/plain/index.js'],
      [null, 'packages/lib/index.js'],
      [null, 'packages/lib/slash/lib.js'],
      [null, `packages/lib/${deep}/ink.cjs`],
      [null, 'ERR_INVALID_PACKAGE_CONFIG'],
      [null, 'packages/lib/kit/entry.js'],
      [null, 'packages/lib/sibling/brush/index.js'],
      [null, 'packages/lib.js'],
      [null, 'entry.js'],
      [null, 'index.js'],
    ]);
    const selected: [string, string][] = [];
    for (const [i, [, file]] of targets.entries()) {
      if (Object.hasOwn(files, file)) selected.push(['use' + i + '.cjs', file]);
    }
    await assertModuleCalls(root, selected);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('captures a manifest-only require directory beyond the workspace scan', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-manifest-only-'));
  try {
    const prefix = 'd/'.repeat(26);
    const dir = prefix + 'lib';
    const manifest = dir + '/package.json';
    const draw = 'exports.draw = function draw() {};';
    const files = {
      [manifest]: '{"main":"../one.js"}',
      [prefix + 'one.js']: draw,
      [prefix + 'two.js']: draw,
      'app.cjs': `const {draw}=require('./${dir}'); function render(){draw()}`,
    };
    writeFixtureRepo(root, files);
    const first = prefix + 'one.js';
    const second = prefix + 'two.js';
    const scanFiles = Object.keys(files);
    const before = await loadNodeWorkspacePackages(root, { scanFiles });
    assert.deepEqual(nodeTargets(root, ['./' + dir]), [[null, first]]);
    await assertModuleCalls(root, [['app.cjs', first]]);
    assert.equal(before?.directoryMains?.get(dir), first);
    await writeFile(path.join(root, manifest), '{"main":"../two.js"}');
    const after = await loadNodeWorkspacePackages(root, { scanFiles: [...scanFiles] });
    assert.deepEqual(nodeTargets(root, ['./' + dir]), [[null, second]]);
    assert.equal(before?.directoryMains?.get(dir), first);
    assert.equal(after?.directoryMains?.get(dir), second);
    await assertModuleCalls(root, [['app.cjs', second]]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('validates CommonJS directory manifests inside and beyond the workspace scan', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-directory-config-'));
  try {
    const draw = 'exports.draw = function draw() {};';
    const files: Record<string, string> = {};
    const requests: string[] = [];
    const expected: [null, string][] = [];
    const selected: [string, string][] = [];
    for (const prefix of ['', 'd/'.repeat(26)]) {
      for (const [manifest, entry] of [
        ['\uFEFF{"main":"./entry.js"}', 'entry.js'],
        ['{"main":false}', 'index.js'],
        ['null', null],
        ['[]', null],
        ['42', null],
      ] as const) {
        const dir = prefix + 'lib' + requests.length;
        const caller = 'app' + requests.length + '.cjs';
        files[dir + '/package.json'] = manifest;
        files[dir + '/entry.js'] = draw;
        files[dir + '/index.js'] = draw;
        files[caller] = `const {draw}=require('./${dir}'); function render(){draw()}`;
        requests.push('./' + dir);
        expected.push([null, entry ? dir + '/' + entry : 'ERR_INVALID_PACKAGE_CONFIG']);
        if (entry) selected.push([caller, dir + '/' + entry]);
      }
    }
    writeFixtureRepo(root, files);
    assert.deepEqual(nodeTargets(root, requests), expected);
    await assertModuleCalls(root, selected);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('uses the linked root main without crossing package boundaries or inventing a URL', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-linked-main-'));
  try {
    const draw = 'exports.draw = function draw() {};';
    const common = (name: string) => `const {draw}=require('${name}'); function render(){draw()}`;
    const esm = (name: string) => `import {draw} from '${name}'; export function render(){draw()}`;
    writeFixtureRepo(root, {
      'package.json': '{"workspaces":["packages/*"]}',
      'packages/ink/package.json': '{"name":"ink","main":"./lib/"}',
      'packages/ink/lib.js': draw,
      'packages/ink/lib/index.js': draw,
      'packages/ink/index.js': draw,
      'packages/dye/package.json': '{"name":"dye","main":"./lib/"}',
      'packages/dye/lib/index.js': draw,
      'packages/dye/index.js': draw,
      'packages/outside/package.json': '{"name":"outside","main":"../decoy"}',
      'packages/decoy.js': draw,
      'ink.cjs': common('ink'),
      'ink.mjs': esm('ink'),
      'dye.cjs': common('dye'),
      'dye.mjs': esm('dye'),
      'outside.cjs': common('outside'),
      'outside.mjs': esm('outside'),
    });
    const targets = withWorkspacePackages(root, (linked: string) =>
      nodeTargets(linked, ['ink', 'dye', 'outside']),
    );
    assert.deepEqual(targets, [
      [null, 'packages/ink/lib.js'],
      ['packages/dye/lib/index.js', 'packages/dye/lib/index.js'],
      ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'],
    ]);
    await assertModuleCalls(root, [
      ['ink.cjs', 'packages/ink/lib.js'],
      ['dye.cjs', 'packages/dye/lib/index.js'],
      ['dye.mjs', 'packages/dye/lib/index.js'],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps Node package URLs distinct from direct require paths', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-package-urls-'));
  try {
    const draw = 'export function draw() { return 1; }\n';
    const files: Record<string, string> = {
      'package.json': JSON.stringify({
        type: 'module',
        name: 'palette',
        imports: {
          '#nested': './dir\\paint.js',
          '#fragment': './paint.js#test',
          '#invalid': ['../escape.js', './fallback.js'],
          '#missing': ['./missing.js', './decoy.js'],
          '#space': './two%20words.js',
          '#trailing': './paint.js ',
          '#encoded': './paint.js%20',
          '#before-query': './paint.js ?v=1',
          '#files/*': './*.js',
          '#blocked/*': ['./%2e/*.js', './fallback.js'],
          '#odd/*': ['./*.js', './fallback.js'],
          '#alias/*': 'palette/exact/*',
          '#malformed': ['./100%.js', './decoy.js'],
          '#dot': ['./%2e/escape.js', './fallback.js'],
        },
        exports: {
          '.': './public.js',
          './query': './public.js?v=1',
          './invalid': ['./nested/../escape.js', './fallback.js'],
          './missing': ['./missing.js', './decoy.js'],
          './percent': './100%25.js',
          './controls': './pub\tlic.js\u001f',
          './folder/*': './dir\\*.js?cache',
          './malformed': ['./dir%5Cpaint.js', './decoy.js'],
          './before-fragment': './public.js #test',
          './mask/*': './%2A.js',
          './exact/node_modules': './public.js',
          './query/*': './*?v=1',
          './tail/*': './*',
          './slash': ['./dir%2Fitem.js', './decoy.js'],
          './modules': ['./node%5Fmodules/item.js', './fallback.js'],
        },
      }),
      'paint.js': draw,
      'paint .js': draw,
      'node_modules.js': draw,
      'public.js': draw,
      'fallback.js': draw,
      'decoy.js': draw,
      'escape.js': draw,
      'two words.js': draw,
      'two%20words.js': draw,
      '100%.js': draw,
      '100%25.js': draw,
      'dir/paint.js': draw,
      'dir%2Fitem.js': draw,
      'node%5Fmodules/item.js': draw,
    };
    const specifiers = [
      '#nested',
      'palette/folder/paint',
      '#fragment',
      '#invalid',
      '#missing',
      'palette/query',
      'palette/invalid',
      'palette/missing',
      './paint.js#test',
      './public.js?v=1',
      '#space',
      '#trailing',
      '#encoded',
      '#before-query',
      'palette/controls',
      'palette/before-fragment',
      '#files/two%20words',
      '#files/paint ',
      '#blocked/%2f',
      '#odd/paint/%2e?query',
      '#alias/node_modules',
      'palette/mask/paint',
      'palette/query/public.js ',
      'palette/tail/public.js ',
      '#dot',
      'palette/percent',
      'palette/modules',
      './two%20words.js',
      './100%.js',
      './dir//../paint.js',
      './paint.js/',
      './paint.js/.',
      './paint.js/%2e',
      './paint.js/#extra',
    ];
    const rejected = [
      '#malformed',
      'palette/malformed',
      'palette/slash',
      '#files/node%5Fmodules',
      'palette/',
    ];
    for (const [i, name] of [...specifiers, ...rejected].entries()) {
      files['entry-' + i + '.mjs'] =
        `import { draw } from '${name}';\nexport function render() { return draw(); }\n`;
      files['entry-' + i + '.cjs'] =
        `const { draw } = require('${name}');\nfunction render() { return draw(); }\n`;
    }
    writeFixtureRepo(root, files);
    const expected = nodeTargets(root, specifiers);
    assert.deepEqual(expected, [
      ['dir/paint.js', 'dir/paint.js'],
      ['dir/paint.js', 'dir/paint.js'],
      ['paint.js', 'paint.js'],
      ['fallback.js', 'fallback.js'],
      [null, 'MODULE_NOT_FOUND'],
      ['public.js', 'public.js'],
      ['fallback.js', 'fallback.js'],
      [null, 'MODULE_NOT_FOUND'],
      ['paint.js', 'MODULE_NOT_FOUND'],
      ['public.js', 'MODULE_NOT_FOUND'],
      ['two words.js', 'two words.js'],
      ['paint.js', 'paint.js'],
      [null, 'MODULE_NOT_FOUND'],
      [null, 'MODULE_NOT_FOUND'],
      ['public.js', 'public.js'],
      [null, 'MODULE_NOT_FOUND'],
      ['two words.js', 'two words.js'],
      ['paint .js', 'paint .js'],
      ['fallback.js', 'fallback.js'],
      [null, 'MODULE_NOT_FOUND'],
      ['public.js', 'public.js'],
      [null, 'MODULE_NOT_FOUND'],
      [null, 'MODULE_NOT_FOUND'],
      ['public.js', 'public.js'],
      ['fallback.js', 'fallback.js'],
      ['100%.js', '100%.js'],
      ['fallback.js', 'fallback.js'],
      ['two words.js', 'two%20words.js'],
      [null, '100%.js'],
      ['dir/paint.js', 'paint.js'],
      [null, 'MODULE_NOT_FOUND'],
      [null, 'MODULE_NOT_FOUND'],
      [null, 'MODULE_NOT_FOUND'],
      [null, 'MODULE_NOT_FOUND'],
    ]);
    assert.deepEqual(nodeTargets(root, rejected), [
      [null, null],
      ['ERR_INVALID_MODULE_SPECIFIER', 'ERR_INVALID_MODULE_SPECIFIER'],
      ['ERR_INVALID_MODULE_SPECIFIER', 'ERR_INVALID_MODULE_SPECIFIER'],
      ['ERR_INVALID_MODULE_SPECIFIER', 'ERR_INVALID_MODULE_SPECIFIER'],
      ['ERR_PACKAGE_PATH_NOT_EXPORTED', 'ERR_PACKAGE_PATH_NOT_EXPORTED'],
    ]);
    const selected: [string, string][] = [];
    for (const [i, [esm, common]] of expected.entries()) {
      if (esm) selected.push(['entry-' + i + '.mjs', esm]);
      if (common !== 'MODULE_NOT_FOUND') selected.push(['entry-' + i + '.cjs', common]);
    }
    assert.equal(selected.length, 41);
    await assertModuleCalls(root, selected);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects mixed exports maps for the whole package under both Node loaders', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-mixed-exports-'));
  try {
    const files: Record<string, string> = {};
    const subpaths = { '.': './index.js', './paint': './paint.js' };
    const conditions = { default: './other.js' };
    const maps = {
      first: { ...conditions, ...subpaths },
      last: { ...subpaths, ...conditions },
      valid: { ...subpaths, '.': { node: './index.js', ...conditions } },
    };
    files['package.json'] = JSON.stringify({ private: true, workspaces: Object.keys(maps) });
    for (const [name, exports] of Object.entries(maps)) {
      files[name + '/package.json'] = JSON.stringify({
        name,
        type: 'commonjs',
        main: './other.js',
        exports,
      });
      for (const file of ['index', 'paint', 'other']) {
        files[name + '/' + file + '.js'] = 'exports.draw = function draw() {};';
      }
      for (const [entry, specifier] of [
        ['root', name],
        ['sub', name + '/paint'],
      ]) {
        files[name + '/' + entry + '.mjs'] =
          `import {draw} from '${specifier}'; export function render(){draw()}`;
        files[name + '/' + entry + '.cjs'] =
          `const {draw} = require('${specifier}'); function render(){draw()}`;
      }
    }
    writeFixtureRepo(root, files);
    const invalid = ['ERR_INVALID_PACKAGE_CONFIG', 'ERR_INVALID_PACKAGE_CONFIG'];
    for (const name of ['first', 'last']) {
      assert.deepEqual(nodeTargets(path.join(root, name), [name, name + '/paint']), [
        invalid,
        invalid,
      ]);
    }
    assert.deepEqual(nodeTargets(path.join(root, 'valid'), ['valid', 'valid/paint']), [
      ['index.js', 'index.js'],
      ['paint.js', 'paint.js'],
    ]);
    const { graph } = await runPipelineFromRepo(root, () => {});
    const selected = ['mjs', 'cjs'].flatMap((ext) => [
      ['valid/root.' + ext, 'valid/index.js'],
      ['valid/sub.' + ext, 'valid/paint.js'],
    ]);
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]).sort(),
      selected.map(([from, to]) => ['File:' + from, 'File:' + to]).sort(),
    );
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]).sort(),
      selected
        .map(([from, to]) => ['Function:' + from + ':render', 'Function:' + to + ':draw'])
        .sort(),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('stops private imports at malformed package manifests inside and beyond the workspace scan', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-malformed-package-'));
  try {
    const source = "import { draw } from '#paint'; export function render() { return draw(); }";
    const deep = 'level/'.repeat(26);
    writeFixtureRepo(root, {
      'package.json': JSON.stringify({ imports: { '#paint': './outer.mjs' } }),
      'outer.mjs': 'export function draw() {}',
      'nested/entry.mjs': source,
      'nested/package.json': '{',
      [deep + 'entry.mjs']: source,
      [deep + 'package.json']: '{',
      'open/entry.mjs': source,
    });
    const errors = [['ERR_INVALID_PACKAGE_CONFIG', 'ERR_INVALID_PACKAGE_CONFIG']];
    assert.deepEqual(nodeTargets(path.join(root, 'nested'), ['#paint']), errors);
    assert.deepEqual(nodeTargets(path.join(root, deep), ['#paint']), errors);
    assert.deepEqual(nodeTargets(path.join(root, 'open'), ['#paint']), [
      ['../outer.mjs', '../outer.mjs'],
    ]);
    const { graph } = await runPipelineFromRepo(root, () => {});
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('IMPORTS'), (e) => [e.sourceId, e.targetId]),
      [['File:open/entry.mjs', 'File:outer.mjs']],
    );
    assert.deepEqual(
      Array.from(graph.iterRelationshipsByType('CALLS'), (e) => [e.sourceId, e.targetId]),
      [['Function:open/entry.mjs:render', 'Function:outer.mjs:draw']],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects array-index conditions only in selected maps under both Node loaders', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-index-conditions-'));
  try {
    const target = './entry.js';
    const bad = { '0': './other.js', default: target };
    const maps = {
      zero: bad,
      last: { default: target, '4294967294': './other.js' },
      nested: [{ node: bad }, './other.js'],
      inactive: { unused: bad, default: target },
      ordinary: {
        '01': './other.js',
        '-0': './other.js',
        '4294967295': './other.js',
        default: target,
      },
    };
    const paths = (prefix: string) =>
      Object.fromEntries(Object.entries(maps).map(([name, value]) => [prefix + name, value]));
    const draw = 'exports.draw = function draw() {};';
    const files: Record<string, string> = {
      'package.json': JSON.stringify({
        name: 'palette',
        type: 'commonjs',
        imports: paths('#'),
        exports: paths('./'),
      }),
      'entry.js': draw,
      'other.js': draw,
    };
    const expected: string[] = [];
    const specs: string[] = [];
    for (const [source, prefix] of [
      ['internal', '#'],
      ['self', 'palette/'],
    ]) {
      for (const key of Object.keys(maps)) {
        const spec = prefix + key;
        const file = source + '-' + key;
        specs.push(spec);
        files[file + '.mjs'] = `import {draw} from '${spec}'; export function render(){draw()}`;
        files[file + '.cjs'] = `const {draw}=require('${spec}'); function render(){draw()}`;
        if (key === 'inactive' || key === 'ordinary') expected.push(file + '.mjs', file + '.cjs');
      }
    }
    writeFixtureRepo(root, files);
    const invalid = ['ERR_INVALID_PACKAGE_CONFIG', 'ERR_INVALID_PACKAGE_CONFIG'];
    const valid = ['entry.js', 'entry.js'];
    const targets = [invalid, invalid, invalid, valid, valid];
    assert.deepEqual(nodeTargets(root, specs), [...targets, ...targets]);
    const { graph } = await runPipelineFromRepo(root, () => {});
    const edges = (kind: 'IMPORTS' | 'CALLS') =>
      Array.from(
        graph.iterRelationshipsByType(kind),
        (e) => e.sourceId + ' -> ' + e.targetId,
      ).sort();
    assert.deepEqual(
      edges('IMPORTS'),
      expected.map((f) => 'File:' + f + ' -> File:entry.js').sort(),
    );
    assert.deepEqual(
      edges('CALLS'),
      expected.map((f) => 'Function:' + f + ':render -> Function:entry.js:draw').sort(),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['legacy', 'mapped'])(
  'keeps emitted-name fallback for unmanaged JavaScript in %s packages',
  async (kind) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-source-package-'));
    const repo = path.join(root, 'repo');
    const storage = path.join(root, 'store');
    try {
      const mapped = kind === 'mapped';
      const target = 'packages/palette/' + (mapped ? 'selected' : 'feature') + '.ts';
      const actual = 'packages/palette/actual.js';
      const draw = 'export function draw(){return 1}';
      const request = `import { draw } from 'palette/feature.js';
import { draw as other } from 'palette/actual.js';
import { draw as missing } from 'palette/missing.js';
export function render(){ return draw() + other() + missing() }`;
      const privateRequest = `import {draw as feature} from '#feature';
import {draw as local} from '#local';
import {draw as blocked} from '#exact';
export function render(){return feature()+local()+blocked()}`;
      await mkdir(repo);
      writeFixtureRepo(repo, {
        'package.json': JSON.stringify({
          workspaces: ['packages/*'],
          imports: {
            '#feature': 'palette/feature.js',
            '#local': './local.js',
            '#exact': './unwritten',
          },
        }),
        'via.js': privateRequest,
        'via.mjs': privateRequest,
        'unwritten.ts': draw,
        'local.ts': draw,
        'packages/palette/package.json': JSON.stringify({
          name: 'palette',
          exports: mapped
            ? {
                './feature.js': './selected.js',
                './actual.js': './actual.js',
                './missing.js': './missing.js',
              }
            : undefined,
        }),
        [target]: draw,
        [actual]: draw,
        'packages/palette/actual.ts': draw,
        'packages/palette/missing.d.ts': 'export declare function draw():number;',
        'entry.js': request,
        'native.mjs': request,
      });
      withWorkspacePackages(repo, (linked: string) => {
        assert.deepEqual(
          nodeTargets(linked, ['palette/feature.js', 'palette/actual.js', 'palette/missing.js']),
          [
            [null, 'MODULE_NOT_FOUND'],
            [actual, actual],
            [null, 'MODULE_NOT_FOUND'],
          ],
        );
      });
      const identity = await runtimeParseIdentity();
      for (const reuse of [false, true]) {
        const parseCache = await loadParseCache(storage, identity, storage);
        const bindings: string[] = [];
        const result = await assertModuleCalls(
          repo,
          [
            ['entry.js', target],
            ['entry.js', actual],
            ['via.js', target],
            ['via.js', 'local.ts'],
            ['native.mjs', actual],
          ],
          {
            workerPoolSize: 1,
            parseCache,
            onScopeResolved({ parsedFiles, referenceBindings }) {
              for (const file of parsedFiles) {
                if (file.filePath !== 'entry.js' && file.filePath !== 'via.js') continue;
                for (const site of file.referenceSites) {
                  if (site.kind !== 'call') continue;
                  const binding = referenceBindings.get(site);
                  if (binding?.status !== 'resolved') continue;
                  const { startLine, startCol, endLine, endCol } = site.atRange;
                  bindings.push(
                    [
                      file.filePath,
                      startLine,
                      startCol,
                      endLine,
                      endCol,
                      binding.targetDefIds.join(),
                    ].join(':'),
                  );
                }
              }
            },
          },
        );
        assert.equal(result.usedWorkerPool, !reuse);
        assert.deepEqual(bindings.sort(), [
          'entry.js:4:33:4:39:def:' + target + '#1:7:Function:draw',
          'entry.js:4:42:4:49:def:' + actual + '#1:7:Function:draw',
          'via.js:4:32:4:41:def:' + target + '#1:7:Function:draw',
          'via.js:4:42:4:49:def:local.ts#1:7:Function:draw',
        ]);
        if (reuse) assert.equal(result.reparsedFileCount, 0);
        else await saveParseCache(storage, parseCache);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
