'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { ensureDependencies, markerName } = require('./dependencies.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-dependencies-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ dependencies: { example: '1.0.0' } }),
  );
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{}');
  let installs = 0;
  const run = () => {
    installs++;
    fs.mkdirSync(path.join(root, 'node_modules/example'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules/example/package.json'), '{}');
  };
  return { root, run, count: () => installs };
}

test('reuses completed dependency volumes and reinstalls after lockfile changes', (t) => {
  const f = fixture(t);
  assert.equal(ensureDependencies(f.root, { run: f.run }), true);
  assert.equal(ensureDependencies(f.root, { run: f.run }), false);
  fs.writeFileSync(path.join(f.root, 'package-lock.json'), '{"lockfileVersion":3}');
  assert.equal(ensureDependencies(f.root, { run: f.run }), true);
  assert.equal(f.count(), 2);
});

test('repairs a missing direct dependency even if the receipt matches', (t) => {
  const f = fixture(t);
  ensureDependencies(f.root, { run: f.run });
  fs.rmSync(path.join(f.root, 'node_modules/example'), { recursive: true });
  assert.equal(ensureDependencies(f.root, { run: f.run }), true);
});

test('runtime ABI changes and explicit repair invalidate reuse', (t) => {
  const f = fixture(t);
  ensureDependencies(f.root, { run: f.run });
  const runtime = {
    version: 'v22.23.3',
    versions: { modules: 'different' },
    platform: 'linux',
    arch: 'arm64',
  };
  assert.equal(ensureDependencies(f.root, { run: f.run, runtime }), true);
  assert.equal(ensureDependencies(f.root, { run: f.run, runtime, force: true }), true);
});

for (const group of ['dependencies', 'devDependencies', 'optionalDependencies']) {
  test(`local file-dependency manifest changes in ${group} invalidate reuse`, (t) => {
    const f = fixture(t);
    const local = path.join(f.root, 'local');
    fs.mkdirSync(local);
    fs.writeFileSync(path.join(local, 'package.json'), '{"version":"1.0.0"}');
    const manifest = { dependencies: { example: '1.0.0' } };
    manifest[group] ??= {};
    manifest[group].local = 'file:./local';
    fs.writeFileSync(path.join(f.root, 'package.json'), JSON.stringify(manifest));
    const run = () => {
      f.run();
      fs.mkdirSync(path.join(f.root, 'node_modules/local'), { recursive: true });
      fs.copyFileSync(
        path.join(local, 'package.json'),
        path.join(f.root, 'node_modules/local/package.json'),
      );
    };
    ensureDependencies(f.root, { run });
    assert.equal(ensureDependencies(f.root, { run }), false);
    fs.writeFileSync(path.join(local, 'package.json'), '{"version":"1.0.1"}');
    assert.equal(ensureDependencies(f.root, { run }), true);
    assert.equal(ensureDependencies(f.root, { run }), false);
    assert.equal(f.count(), 2);
  });
}

test('Linux ARM64 prepares corrected grammar prebuilds before dependency hooks', (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, 'scripts'));
  fs.writeFileSync(path.join(f.root, 'scripts/prepare-tree-sitter-bundle.cjs'), '// fixture');
  const runtime = {
    version: 'v22.23.3',
    versions: { modules: '127' },
    platform: 'linux',
    arch: 'arm64',
  };
  const commands = [];
  const run = (_, args) => {
    commands.push(args);
    if (args[0] === 'ci') f.run();
  };
  assert.equal(ensureDependencies(f.root, { run, runtime }), true);
  assert.equal(ensureDependencies(f.root, { run, runtime }), false);
  assert.deepEqual(commands, [
    ['ci', '--ignore-scripts'],
    ['run', 'postinstall'],
    ['rebuild'],
    ['run', 'prepare'],
  ]);
});

test('tracked native source and installer edits invalidate reuse', (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, 'scripts'));
  fs.mkdirSync(path.join(f.root, 'vendor'));
  fs.mkdirSync(path.join(f.root, 'prebuilds/bundled'), { recursive: true });
  fs.writeFileSync(path.join(f.root, 'scripts/build-tree-sitter-grammars.cjs'), '// original');
  fs.writeFileSync(path.join(f.root, 'scripts/arm64-prebuild.cjs'), '// original validator');
  fs.writeFileSync(path.join(f.root, 'prebuilds/bundled/manifest.json'), '{"schemaVersion":1}');
  fs.writeFileSync(path.join(f.root, 'prebuilds/bundled/grammar.node'), Buffer.from([1, 2, 3]));
  fs.writeFileSync(path.join(f.root, 'vendor/grammar.c'), '// original');
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        ...args,
      ],
      { cwd: f.root, stdio: 'pipe' },
    );
  git('init');
  git(
    'add',
    'package.json',
    'package-lock.json',
    'scripts/build-tree-sitter-grammars.cjs',
    'scripts/arm64-prebuild.cjs',
    'prebuilds/bundled',
    'vendor/grammar.c',
  );
  git('commit', '-m', 'fixture');
  ensureDependencies(f.root, { run: f.run });
  assert.equal(ensureDependencies(f.root, { run: f.run }), false);
  fs.writeFileSync(path.join(f.root, 'vendor/grammar.c'), '// changed grammar');
  assert.equal(ensureDependencies(f.root, { run: f.run }), true);
  fs.writeFileSync(
    path.join(f.root, 'scripts/build-tree-sitter-grammars.cjs'),
    '// changed installer',
  );
  assert.equal(ensureDependencies(f.root, { run: f.run }), true);
  for (const [file, content] of [
    ['scripts/arm64-prebuild.cjs', '// changed validator'],
    ['prebuilds/bundled/manifest.json', '{"schemaVersion":2}'],
    ['prebuilds/bundled/grammar.node', Buffer.from([4, 5, 6])],
  ]) {
    fs.writeFileSync(path.join(f.root, file), content);
    assert.equal(ensureDependencies(f.root, { run: f.run }), true, file);
    assert.equal(ensureDependencies(f.root, { run: f.run }), false, file);
  }
});

test('failed reinstall removes its receipt and is retried', (t) => {
  const f = fixture(t);
  ensureDependencies(f.root, { run: f.run });
  assert.throws(
    () =>
      ensureDependencies(f.root, {
        force: true,
        run: () => {
          throw new Error('install failed');
        },
      }),
    /install failed/,
  );
  assert.equal(fs.existsSync(path.join(f.root, 'node_modules', markerName)), false);
  assert.equal(ensureDependencies(f.root, { run: f.run }), true);
});

test('changing optional-grammar policy invalidates the core install receipt', (t) => {
  const f = fixture(t);
  const previous = process.env.GITNEXUS_SKIP_OPTIONAL_GRAMMARS;
  t.after(() => {
    if (previous === undefined) delete process.env.GITNEXUS_SKIP_OPTIONAL_GRAMMARS;
    else process.env.GITNEXUS_SKIP_OPTIONAL_GRAMMARS = previous;
  });
  fs.mkdirSync(path.join(f.root, 'scripts'));
  fs.writeFileSync(path.join(f.root, 'scripts/build-tree-sitter-grammars.cjs'), '// fixture');
  execFileSync('git', ['init', '-q'], { cwd: f.root });
  execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '--allow-empty',
      '-m',
      'fixture',
    ],
    { cwd: f.root, stdio: 'pipe' },
  );
  process.env.GITNEXUS_SKIP_OPTIONAL_GRAMMARS = '1';
  assert.equal(ensureDependencies(f.root, { run: f.run }), true);
  assert.equal(ensureDependencies(f.root, { run: f.run }), false);
  delete process.env.GITNEXUS_SKIP_OPTIONAL_GRAMMARS;
  assert.equal(ensureDependencies(f.root, { run: f.run }), true);
  process.env.GITNEXUS_SKIP_OPTIONAL_GRAMMARS = '0';
  assert.equal(ensureDependencies(f.root, { run: f.run }), false);
  process.env.GITNEXUS_SKIP_OPTIONAL_GRAMMARS = '1';
  assert.equal(ensureDependencies(f.root, { run: f.run }), true);
  assert.equal(f.count(), 3);
});

test('cached lifecycle restores real Husky and rebuilds changed sources', (t) => {
  const f = fixture(t);
  const packages = [
    ['workspace', f.root, { prepare: 'node lifecycle.cjs prepare' }],
    ['gitnexus', path.join(f.root, 'gitnexus'), { build: 'node ../lifecycle.cjs build' }],
    ['gitnexus-web', path.join(f.root, 'gitnexus-web'), {}],
    [
      'gitnexus-shared',
      path.join(f.root, 'gitnexus-shared'),
      { build: 'node ../lifecycle.cjs build' },
    ],
  ];
  for (const [name, directory, scripts] of packages) {
    fs.mkdirSync(directory, { recursive: true });
    const identity = { name, version: '1.0.0' };
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({ ...identity, scripts }),
    );
    fs.writeFileSync(
      path.join(directory, 'package-lock.json'),
      JSON.stringify({ ...identity, lockfileVersion: 3, packages: { '': identity } }),
    );
  }
  fs.mkdirSync(path.join(f.root, '.husky'));
  fs.writeFileSync(path.join(f.root, '.husky/pre-commit'), 'exit 0\n');
  const global = path.join(f.root, 'gitconfig');
  fs.writeFileSync(global, '');
  const env = {
    ...process.env,
    PATH: `${f.root}:${process.env.PATH}`,
    HUSKY: '',
    GIT_CONFIG_GLOBAL: global,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '0',
    GITNEXUS_FORCE_DEPS: '0',
    GITNEXUS_DEV_UI: '0',
    npm_config_audit: 'false',
  };
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'])
    delete env[key];
  execFileSync('git', ['init', '-q'], { cwd: f.root, env });
  const husky = path.resolve(__dirname, '../node_modules/husky/bin.js');
  fs.writeFileSync(path.join(f.root, 'npm'), '#!/bin/sh\nexit 86\n', { mode: 0o755 });
  fs.writeFileSync(
    path.join(f.root, 'lifecycle.cjs'),
    `const fs = require('node:fs');
const path = require('node:path');
const action = process.argv[2];
fs.appendFileSync(path.join(__dirname, 'calls'), path.basename(process.cwd()) + ':' + action + '\\n');
if (action === 'prepare') require('node:child_process').execFileSync(process.execPath, [${JSON.stringify(husky)}], { stdio: 'inherit' });
`,
  );
  const invoke = () => {
    const result = spawnSync(process.execPath, [path.join(__dirname, 'dependencies.cjs'), f.root], {
      env,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
  };
  invoke();
  const cachedFile = path.join(f.root, 'gitnexus/node_modules/cached');
  fs.writeFileSync(cachedFile, '');
  fs.rmSync(path.join(f.root, '.husky/_'), { recursive: true });
  fs.writeFileSync(path.join(f.root, 'calls'), '');
  invoke();
  const calls = fs.readFileSync(path.join(f.root, 'calls'), 'utf8');
  assert.ok(fs.existsSync(cachedFile));
  assert.match(calls, /:prepare/);
  assert.match(calls, /gitnexus:build/);
  assert.ok(fs.existsSync(path.join(f.root, '.husky/_/pre-commit')));
});
