import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { it } from 'node:test';
import { compareCodeUnits } from '../../compare.mjs';
import { compilerPath } from '../../toolchain.mjs';
import {
  cleanupTempDirSync,
  findDanglingEdges,
  getNodesByLabel,
  getRelationships,
  runPipelineFromRepo,
} from '../../support/fixtures.js';

const fixtures = join(import.meta.dirname, '../../../../test/fixtures/compiler-conformance');

for (const name of ['rust-dir-build', 'rust-file-build', 'rust-dir-build-path']) {
  it(name + ' has no dangling graph edges', async () => {
    const result = await runPipelineFromRepo(join(fixtures, name), () => {});
    assert.deepEqual(findDanglingEdges(result), []);
  });
}

function assertRustError(
  dir: string,
  code: string | RegExp,
  flags: readonly string[] = [],
  entry = 'src/lib.rs',
) {
  const check = spawnSync(
    compilerPath('rustc'),
    [
      '--edition=2021',
      '--crate-type=lib',
      '--emit=metadata',
      '--error-format=json',
      ...flags,
      entry,
    ],
    { cwd: dir, encoding: 'utf8', timeout: 30_000 },
  );
  if (check.error) throw check.error;
  assert.equal(check.status, 1, check.stderr);
  // A missing explicit file has a diagnostic without a rustc error code.
  if (code instanceof RegExp) return assert.match(check.stderr, code);
  assert.ok(
    check.stderr
      .trim()
      .split('\n')
      .some((line) => JSON.parse(line).code?.code === code),
    check.stderr,
  );
}

function assertRustCompiles(dir: string, flags: readonly string[] = []) {
  execFileSync(
    compilerPath('rustc'),
    ['--edition=2021', '--crate-type=lib', '--emit=metadata', ...flags, 'src/lib.rs'],
    { cwd: dir, timeout: 30_000 },
  );
}

async function assertAmbiguousModule(create: (dir: string) => void, entry = 'src/lib.rs') {
  const dir = mkdtempSync(join(tmpdir(), 'gn-rust-ambiguous-build-'));
  try {
    create(dir);
    assertRustError(dir, 'E0761', [], entry);
    // The topology can come from Cargo or from layout and module declarations.
    for (const manifest of [true, false]) {
      if (!manifest) unlinkSync(join(dir, 'Cargo.toml'));
      const result = await runPipelineFromRepo(dir, () => {}, { workerPoolSize: 1 });
      const functions = getNodesByLabel(result, 'Function');
      assert.ok(functions.includes('entry') && functions.includes('probe'));
      assert.deepEqual(getRelationships(result, 'CALLS'), []);
      assert.deepEqual(findDanglingEdges(result), []);
    }
  } finally {
    cleanupTempDirSync(dir);
  }
}

it('rejects conflicting build owners under a nested module when rustc reports E0761', () => {
  return assertAmbiguousModule((dir) => {
    mkdirSync(join(dir, 'src/foo/build'), { recursive: true });
    copyFileSync(join(fixtures, 'rust-dir-build/Cargo.toml'), join(dir, 'Cargo.toml'));
    writeFileSync(join(dir, 'src/lib.rs'), 'pub mod foo;');
    writeFileSync(join(dir, 'src/foo.rs'), 'mod build;\npub fn probe() { build::entry(); }');
    for (const file of ['build.rs', 'build/mod.rs']) {
      writeFileSync(join(dir, 'src/foo', file), 'pub fn entry() {}');
    }
  });
});

it('rejects a repository-level collision reached through a parent directory', () => {
  return assertAmbiguousModule((dir) => {
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, 'build'));
    copyFileSync(join(fixtures, 'rust-dir-build/Cargo.toml'), join(dir, 'Cargo.toml'));
    writeFileSync(
      join(dir, 'src/lib.rs'),
      '#[path=".."] pub mod parent { pub mod build; }\npub fn probe() { parent::build::entry(); }',
    );
    writeFileSync(join(dir, 'build.rs'), 'pub fn entry() {} fn main() {}');
    writeFileSync(join(dir, 'build/mod.rs'), 'pub fn entry() {}');
  });
});

it('rejects a hidden second build owner beside a Cargo example', () => {
  const entry = 'examples/demo.rs';
  return assertAmbiguousModule((dir) => {
    mkdirSync(join(dir, 'examples/build'), { recursive: true });
    copyFileSync(join(fixtures, 'rust-dir-build/Cargo.toml'), join(dir, 'Cargo.toml'));
    writeFileSync(join(dir, entry), 'mod build; pub fn probe() { build::entry(); } fn main() {}');
    writeFileSync(join(dir, 'examples/build.rs'), 'pub fn entry() {}');
    writeFileSync(join(dir, 'examples/build/mod.rs'), 'pub fn entry() {}');
  }, entry);
});

for (const [description, root, file, declaration] of [
  [
    'a nested module named src',
    'pub mod foo { pub mod src { pub mod build; } }',
    'foo/src',
    'foo::src',
  ],
  ['a redirected parent', '#[path="bridge.rs"] pub mod bridge;', 'foo', 'bridge'],
  ['an ordinary parent', 'pub mod bridge;', 'foo', 'bridge'],
  ...(process.platform === 'win32'
    ? []
    : [['a relative drive-like name', '#[path="C:/bridge.rs"] pub mod bridge;', 'C:', 'bridge']]),
]) {
  it('follows the compiler through ' + description + ' to a declared build child', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gn-rust-redirect-'));
    try {
      const owner = join(dir, 'src', file);
      mkdirSync(join(owner, 'build'), { recursive: true });
      writeFileSync(
        join(dir, 'src/lib.rs'),
        root + '\npub fn probe() { ' + declaration + '::build::part::entry() }',
      );
      if (file === 'foo')
        writeFileSync(join(dir, 'src/bridge.rs'), '#[path="foo/build.rs"] pub mod build;');
      if (file === 'C:')
        writeFileSync(join(owner, 'bridge.rs'), '#[path="build.rs"] pub mod build;');
      writeFileSync(join(owner, 'build.rs'), '#[path="build/part.rs"] pub mod part;');
      writeFileSync(join(owner, 'build/part.rs'), 'pub fn entry() {}');
      assertRustCompiles(dir);
      const result = await runPipelineFromRepo(dir, () => {}, { workerPoolSize: 1 });
      assert.deepEqual(
        getRelationships(result, 'CALLS').map(({ source, target }) => [source, target]),
        [['probe', 'entry']],
      );
      assert.deepEqual(findDanglingEdges(result), []);
    } finally {
      cleanupTempDirSync(dir);
    }
  });
}

it('follows a custom Cargo binary through a nested directory-form build module', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gn-rust-custom-target-'));
  try {
    mkdirSync(join(dir, 'src/foo/build'), { recursive: true });
    writeFileSync(
      join(dir, 'Cargo.toml'),
      '[package]\nname="app"\nversion="0.1.0"\nedition="2021"\n[[bin]]\nname="tool"\npath="src/tool.rs"\n',
    );
    writeFileSync(join(dir, 'src/tool.rs'), 'mod foo; fn main() { foo::build::part::entry() }');
    writeFileSync(join(dir, 'src/foo.rs'), 'pub mod build;');
    writeFileSync(join(dir, 'src/foo/build/mod.rs'), 'pub mod part;');
    writeFileSync(join(dir, 'src/foo/build/part.rs'), 'pub fn entry() {}');
    execFileSync(compilerPath('rustc'), ['--edition=2021', '--emit=metadata', 'src/tool.rs'], {
      cwd: dir,
      timeout: 30_000,
    });
    const result = await runPipelineFromRepo(dir, () => {}, { workerPoolSize: 1 });
    assert.deepEqual(
      getRelationships(result, 'CALLS').map(({ source, target }) => [source, target]),
      [['main', 'entry']],
    );
    assert.deepEqual(findDanglingEdges(result), []);
  } finally {
    cleanupTempDirSync(dir);
  }
});

it('follows a named binary without a manifest path to a redirected build module', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gn-rust-inferred-target-'));
  try {
    mkdirSync(join(dir, 'src/bin/tool'), { recursive: true });
    mkdirSync(join(dir, 'src/build'), { recursive: true });
    writeFileSync(join(dir, '.gitnexusignore'), '!src/bin/\n');
    writeFileSync(
      join(dir, 'Cargo.toml'),
      '[package]\nname="app"\nversion="0.1.0"\nedition="2021"\nautobins=false\n[[bin]]\nname="tool"\n',
    );
    writeFileSync(
      join(dir, 'src/bin/tool/main.rs'),
      '#[path="../../build/mod.rs"] mod build; fn main() { build::entry() }',
    );
    writeFileSync(join(dir, 'src/build/mod.rs'), 'mod part; pub fn entry() { part::read() }');
    writeFileSync(join(dir, 'src/build/part.rs'), 'pub fn read() {}');
    execFileSync(
      compilerPath('rustc'),
      ['--edition=2021', '--emit=metadata', 'src/bin/tool/main.rs'],
      {
        cwd: dir,
        timeout: 30_000,
      },
    );
    const result = await runPipelineFromRepo(dir, () => {}, { workerPoolSize: 1 });
    assert.deepEqual(
      getRelationships(result, 'CALLS')
        .map(({ source, target }) => [source, target])
        .sort(([a = ''], [b = '']) => a.localeCompare(b)),
      [
        ['entry', 'read'],
        ['main', 'entry'],
      ],
    );
    assert.deepEqual(findDanglingEdges(result), []);
  } finally {
    cleanupTempDirSync(dir);
  }
});

for (const [root, declaration] of [
  ['tests/check.rs', '#[path="../src/build/mod.rs"] mod build;'],
  ['build.rs', '#[path="src/build/mod.rs"] mod build;'],
  ['src/main.rs', 'mod build { mod proof; pub fn entry() { proof::read() } }'],
] as const) {
  it(`follows the external child selected from ${root} without a manifest path`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gn-rust-target-child-'));
    try {
      mkdirSync(join(dir, 'src/build'), { recursive: true });
      mkdirSync(join(dir, 'tests'));
      writeFileSync(
        join(dir, 'Cargo.toml'),
        '[package]\nname="app"\nversion="0.1.0"\nedition="2021"\n',
      );
      writeFileSync(join(dir, 'src/lib.rs'), '');
      writeFileSync(join(dir, root), declaration + '\nfn main() { build::entry() }');
      if (root !== 'src/main.rs')
        writeFileSync(join(dir, 'src/build/mod.rs'), 'mod proof; pub fn entry() { proof::read() }');
      writeFileSync(join(dir, 'src/build/proof.rs'), 'pub fn read() {}');
      execFileSync(compilerPath('rustc'), ['--edition=2021', '--emit=metadata', root], {
        cwd: dir,
        timeout: 30_000,
      });
      const result = await runPipelineFromRepo(dir, () => {}, { workerPoolSize: 1 });
      assert.deepEqual(
        getRelationships(result, 'CALLS')
          .map(({ source, target, targetFilePath }) => [source, target, targetFilePath])
          .sort(([a = ''], [b = '']) => a.localeCompare(b)),
        [
          ['entry', 'read', 'src/build/proof.rs'],
          ['main', 'entry', root === 'src/main.rs' ? root : 'src/build/mod.rs'],
        ],
      );
      assert.deepEqual(findDanglingEdges(result), []);
    } finally {
      cleanupTempDirSync(dir);
    }
  });
}

it('selects a path under an inline module even when implicit lookup is ambiguous', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gn-rust-inline-build-'));
  try {
    mkdirSync(join(dir, 'src/foo/build'), { recursive: true });
    const lib = join(dir, 'src/lib.rs');
    const module = 'mod build;\npub fn probe() { build::entry(); }';
    writeFileSync(join(dir, 'src/foo/build.rs'), 'pub fn entry() {}');
    writeFileSync(join(dir, 'src/foo/build/mod.rs'), 'pub fn entry() {}');
    writeFileSync(lib, 'pub mod foo {\n' + module + '\n}');
    assertRustError(dir, 'E0761');
    const ambiguous = await runPipelineFromRepo(dir, () => {});
    assert.deepEqual(getRelationships(ambiguous, 'CALLS'), []);
    writeFileSync(lib, 'pub mod foo {\n#[path = "build/mod.rs"]\n' + module + '\n}');
    assertRustCompiles(dir);
    const result = await runPipelineFromRepo(dir, () => {});
    const calls = getRelationships(result, 'CALLS').filter(({ source }) => source === 'probe');
    assert.deepEqual(
      calls.map(({ targetFilePath }) => targetFilePath),
      ['src/foo/build/mod.rs'],
    );
    assert.deepEqual(findDanglingEdges(result), []);
  } finally {
    cleanupTempDirSync(dir);
  }
});

it('keeps a value and a path-selected module under one bare import alias', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gn-rust-module-value-'));
  try {
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src/other.rs'), 'pub fn child() -> u32 { 2 }');
    writeFileSync(
      join(dir, 'src/lib.rs'),
      [
        '#[path="other.rs"] pub mod foo;',
        'fn foo() -> u32 { 1 }',
        'pub fn probe() -> u32 { use foo as alias; alias() + alias::child() }',
      ].join('\n'),
    );
    assertRustCompiles(dir);
    const result = await runPipelineFromRepo(dir, () => {});
    const edges = getRelationships(result, 'CALLS').filter((edge) => edge.source === 'probe');
    assert.deepEqual(
      edges
        .map(({ target, targetFilePath }) => targetFilePath + ':' + target)
        .sort(compareCodeUnits),
      ['src/lib.rs:foo', 'src/other.rs:child'],
    );
    assert.deepEqual(findDanglingEdges(result), []);
  } finally {
    cleanupTempDirSync(dir);
  }
});

it('rejects both implicit build owners when rustc reports E0761', () => {
  return assertAmbiguousModule((dir) => {
    cpSync(join(fixtures, 'rust-dir-build'), dir, { recursive: true });
    copyFileSync(join(fixtures, 'rust-file-build/src/build.rs'), join(dir, 'src/build.rs'));
    writeFileSync(
      join(dir, 'src/lib.rs'),
      [
        'mod build;',
        'use build as selected;',
        'use build::*;',
        'pub fn probe() {',
        '    build::entry();',
        '    selected::entry();',
        '    self::selected::entry();',
        '    entry();',
        '}',
      ].join('\n'),
    );
  });
});

it('does not choose the first target of a module alias when rustc reports E0761', () => {
  return assertAmbiguousModule((dir) => {
    // Both files are ordinary sources, so neither is pruned by the scanner.
    const example = join(fixtures, 'rust-build-reexport');
    mkdirSync(join(dir, 'src/tools'), { recursive: true });
    copyFileSync(join(example, 'Cargo.toml'), join(dir, 'Cargo.toml'));
    copyFileSync(join(example, 'src/chosen.rs'), join(dir, 'src/tools.rs'));
    copyFileSync(join(example, 'src/other.rs'), join(dir, 'src/tools/mod.rs'));
    writeFileSync(
      join(dir, 'src/lib.rs'),
      'mod tools;\nuse tools as selected;\npub fn probe() -> u32 { selected::entry() }\n',
    );
  });
});

it('rejects imports below a parent with E0761 even when only one owner defines the child', () => {
  return assertAmbiguousModule((dir) => {
    mkdirSync(join(dir, 'src/tools'), { recursive: true });
    copyFileSync(join(fixtures, 'rust-dir-build/Cargo.toml'), join(dir, 'Cargo.toml'));
    writeFileSync(join(dir, 'src/tools.rs'), 'pub mod inner { pub fn entry() {} }\n');
    writeFileSync(join(dir, 'src/tools/mod.rs'), 'pub fn other() {}\n');
    writeFileSync(
      join(dir, 'src/lib.rs'),
      'mod tools;\nuse crate::tools::inner::*;\npub fn probe() { entry() }\n',
    );
  });
});

it('preserves E0761 when a Cargo binary already selected the file-form module', () => {
  return assertAmbiguousModule((dir) => {
    mkdirSync(join(dir, 'src/build'), { recursive: true });
    writeFileSync(
      join(dir, 'Cargo.toml'),
      '[package]\nname="owners"\nversion="0.1.0"\nedition="2021"\n' +
        '[[bin]]\nname="builder"\npath="src/build.rs"\n',
    );
    writeFileSync(join(dir, 'src/build.rs'), 'pub fn entry() {}\nfn main() {}\n');
    writeFileSync(join(dir, 'src/build/mod.rs'), 'pub fn other() {}\n');
    writeFileSync(
      join(dir, 'src/lib.rs'),
      'mod build;\nuse crate::build::entry;\npub fn probe() { entry(); build::entry(); }\n',
    );
  });
});

const implicitBuild = '#[cfg(not(feature="alt"))] mod build;';
const explicitBuild = '#[cfg(feature="alt")] #[path="build.rs"] mod build;';
for (const [file, declaration, name] of [
  ['tools.rs', 'mod tools;', 'tools'],
  ['tools/mod.rs', 'mod tools;', 'tools'],
  ['build.rs', implicitBuild + '\n' + explicitBuild, 'build'],
  ['build.rs', explicitBuild + '\n' + implicitBuild, 'build'],
]) {
  it('preserves E0761 with target ' + file + ' and ' + declaration, () => {
    return assertAmbiguousModule((dir) => {
      mkdirSync(join(dir, 'src', name), { recursive: true });
      writeFileSync(
        join(dir, 'Cargo.toml'),
        '[package]\nname="listed"\nversion="0.1.0"\nedition="2021"\n' +
          '[[bin]]\nname="other"\npath="src/' +
          file +
          '"\n',
      );
      const entry = 'pub fn entry() {}\nfn main() {}\n';
      writeFileSync(join(dir, 'src', name + '.rs'), entry);
      writeFileSync(join(dir, 'src', name, 'mod.rs'), entry);
      writeFileSync(
        join(dir, 'src/lib.rs'),
        declaration + '\npub fn probe() { ' + name + '::entry() }\n',
      );
    });
  });
}

it('keeps the common target of opposite cfg branches when the sibling is absent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gn-rust-common-target-'));
  try {
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src/build.rs'), 'pub fn entry() {}\n');
    writeFileSync(
      join(dir, 'src/lib.rs'),
      [implicitBuild, explicitBuild, 'pub fn probe() { build::entry() }'].join('\n'),
    );
    assertRustCompiles(dir);
    assertRustCompiles(dir, ['--cfg', 'feature="alt"']);
    const result = await runPipelineFromRepo(dir, () => {});
    const calls = getRelationships(result, 'CALLS').map(({ source, target }) => [source, target]);
    assert.deepEqual(calls, [['probe', 'entry']]);
  } finally {
    cleanupTempDirSync(dir);
  }
});

it('scans both compiler selections of a conditional inline module path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gn-rust-inline-path-'));
  try {
    mkdirSync(join(dir, 'src/build/inner'), { recursive: true });
    mkdirSync(join(dir, 'src/build/alt'));
    writeFileSync(join(dir, 'src/lib.rs'), 'pub mod build;\n');
    writeFileSync(
      join(dir, 'src/build/mod.rs'),
      [
        '#[cfg_attr(feature="x", path="alt")] pub mod inner { pub mod child; }',
        '#[cfg(not(feature="x"))] #[path="inner"] mod platform { mod first; }',
        '#[cfg(feature="x")] #[path="alt"] mod platform { mod second; }',
      ].join('\n'),
    );
    writeFileSync(join(dir, 'src/build/inner/child.rs'), 'pub fn ordinary() {}\n');
    writeFileSync(join(dir, 'src/build/alt/child.rs'), 'pub fn alternate() {}\n');
    writeFileSync(join(dir, 'src/build/alt/output.rs'), 'pub fn unwanted() {}\n');
    writeFileSync(join(dir, 'src/build/inner/first.rs'), 'pub fn first() {}');
    writeFileSync(join(dir, 'src/build/alt/second.rs'), 'pub fn second() {}');
    writeFileSync(join(dir, 'src/build/inner/second.rs'), 'pub fn decoy_inner() {}');
    writeFileSync(join(dir, 'src/build/alt/first.rs'), 'pub fn decoy_alt() {}');
    for (const [name, member, ...flags] of [
      ['inner', 'first'],
      ['alt', 'second', '--cfg', 'feature="x"'],
    ]) {
      const deps = execFileSync(
        compilerPath('rustc'),
        ['--edition=2021', '--crate-type=lib', '--emit=dep-info=-', ...flags, 'src/lib.rs'],
        { cwd: dir, timeout: 30_000, encoding: 'utf8' },
      );
      assert.ok(deps.replaceAll('\\', '/').includes('src/build/' + name + '/child.rs'), deps);
      assert.ok(
        deps.replaceAll('\\', '/').includes('src/build/' + name + '/' + member + '.rs'),
        deps,
      );
    }
    const result = await runPipelineFromRepo(dir, () => {});
    assert.deepEqual(
      new Set(getNodesByLabel(result, 'Function')),
      new Set(['alternate', 'ordinary', 'first', 'second']),
    );
  } finally {
    cleanupTempDirSync(dir);
  }
});

for (const inline of [false, true]) {
  it(
    'never rebases an absolute cfg_attr path for ' + (inline ? 'an inline module' : 'a file'),
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'gn-missing-module-'));
      try {
        const name = basename(dir);
        const spec = '/' + name + (inline ? '' : '/external.rs');
        const declaration = inline ? 'mod inner { pub mod child; }' : 'mod child;';
        const imported = inline ? 'inner::child' : 'child';
        copyFileSync(join(fixtures, 'rust-dir-build/Cargo.toml'), join(dir, 'Cargo.toml'));
        mkdirSync(join(dir, 'src', name), { recursive: true });
        writeFileSync(
          join(dir, 'src', name, inline ? 'child.rs' : 'external.rs'),
          'pub fn decoy() {}',
        );
        writeFileSync(
          join(dir, 'src/lib.rs'),
          '#[cfg_attr(all(), path="' +
            spec +
            '")] ' +
            declaration +
            '\nuse crate::' +
            imported +
            '::decoy;\npub fn probe() { decoy() }\n',
        );
        assertRustError(dir, inline ? 'E0583' : /couldn.t (?:read|find file).*external\.rs/);
        for (const manifest of [true, false]) {
          if (!manifest) unlinkSync(join(dir, 'Cargo.toml'));
          const result = await runPipelineFromRepo(dir, () => {});
          assert.ok(getNodesByLabel(result, 'Function').includes('decoy'));
          assert.deepEqual(getRelationships(result, 'IMPORTS'), []);
          assert.deepEqual(getRelationships(result, 'CALLS'), []);
        }
      } finally {
        cleanupTempDirSync(dir);
      }
    },
  );
}

it('keeps explicitly selected owners in separate Cargo targets distinct', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gn-rust-shared-owners-'));
  try {
    mkdirSync(join(dir, 'src/build'), { recursive: true });
    copyFileSync(join(fixtures, 'rust-dir-build/Cargo.toml'), join(dir, 'Cargo.toml'));
    const owner = 'pub struct Thing;\nimpl Thing { pub fn make() {} }\npub fn run() {}\n';
    writeFileSync(join(dir, 'src/build.rs'), owner);
    writeFileSync(join(dir, 'src/build/mod.rs'), owner);
    writeFileSync(
      join(dir, 'src/shared.rs'),
      [
        'use crate::foo::{self, Thing, run};',
        'pub fn f() { Thing::make(); run(); foo::run(); }',
      ].join('\n'),
    );
    for (const [file, selected, entry] of [
      ['lib.rs', 'build.rs', 'pub fn probe() { shared::f() }'],
      ['main.rs', 'build/mod.rs', 'fn main() { shared::f() }'],
    ]) {
      writeFileSync(
        join(dir, 'src', file),
        `#[path = "${selected}"] mod foo;\nmod shared;\n${entry}\n`,
      );
      execFileSync(
        compilerPath('rustc'),
        [
          '--edition=2021',
          '--crate-type=' + (file === 'lib.rs' ? 'lib' : 'bin'),
          '--emit=metadata',
          'src/' + file,
        ],
        { cwd: dir, timeout: 30_000 },
      );
    }
    const result = await runPipelineFromRepo(dir, () => {});
    const imports = getRelationships(result, 'IMPORTS')
      .filter(({ rel }) => rel.sourceId === 'File:src/shared.rs')
      .map(({ rel }) => rel.targetId)
      .sort(compareCodeUnits);
    assert.deepEqual(imports, ['File:src/build.rs', 'File:src/build/mod.rs']);
    // The two roots disagree about the callee at each shared call site.
    const sharedCalls = getRelationships(result, 'CALLS').filter(({ rel }) =>
      rel.sourceId.includes('src/shared.rs:'),
    );
    assert.deepEqual(sharedCalls, []);
    assert.deepEqual(findDanglingEdges(result), []);
  } finally {
    cleanupTempDirSync(dir);
  }
});

it('keeps an ignored explicit owner out of import and call targets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gn-rust-ignored-owner-'));
  try {
    cpSync(join(fixtures, 'rust-dir-build'), dir, { recursive: true });
    writeFileSync(join(dir, '.gitignore'), 'src/build/mod.rs\n');
    const body = 'pub fn entry() {}\npub mod inner { pub fn nested() {} }\n';
    writeFileSync(join(dir, 'src/build/mod.rs'), body);
    writeFileSync(join(dir, 'src/build.rs'), body);
    writeFileSync(
      join(dir, 'src/lib.rs'),
      '#[path = "build/mod.rs"] mod build;\nmod caller;\n' +
        'use build::*;\nuse build::entry as imported;\npub fn local() { entry(); imported(); }\n',
    );
    writeFileSync(
      join(dir, 'src/caller.rs'),
      'use crate::build::{self, entry as named, *};\nuse crate::build::inner::nested;\n' +
        'pub fn f() { build::entry(); named(); entry(); nested(); }\n',
    );
    execFileSync(
      compilerPath('rustc'),
      ['--edition=2021', '--crate-type=lib', '--emit=metadata', 'src/lib.rs'],
      {
        cwd: dir,
        timeout: 30_000,
      },
    );
    for (const manifest of [true, false]) {
      if (!manifest) unlinkSync(join(dir, 'Cargo.toml'));
      const result = await runPipelineFromRepo(dir, () => {});
      assert.ok(getNodesByLabel(result, 'Function').includes('entry'));
      assert.deepEqual(getRelationships(result, 'CALLS'), []);
      assert.deepEqual(getRelationships(result, 'IMPORTS'), []);
      assert.deepEqual(findDanglingEdges(result), []);
    }
  } finally {
    cleanupTempDirSync(dir);
  }
});

it('imports a function from an inline module even when a file module shares its name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gn-rust-inline-homonym-'));
  try {
    mkdirSync(join(dir, 'src/outer'), { recursive: true });
    writeFileSync(
      join(dir, 'src/lib.rs'),
      'pub mod outer { pub mod foo; pub fn foo() {} }\npub mod caller;\n',
    );
    writeFileSync(join(dir, 'src/outer/foo.rs'), 'pub fn other() {}\n');
    writeFileSync(join(dir, 'src/caller.rs'), 'use crate::outer::foo;\npub fn run() { foo() }\n');
    execFileSync(
      compilerPath('rustc'),
      ['--edition=2021', '--crate-type=lib', '--emit=metadata', 'src/lib.rs'],
      { cwd: dir, timeout: 30_000 },
    );
    for (const ignored of [false, true]) {
      if (ignored) writeFileSync(join(dir, '.gitignore'), 'src/outer/foo.rs\n');
      const result = await runPipelineFromRepo(dir, () => {});
      const calls = getRelationships(result, 'CALLS').map(({ source, target }) => [source, target]);
      assert.deepEqual(calls, [['run', 'foo']]);
      assert.deepEqual(findDanglingEdges(result), []);
    }
  } finally {
    cleanupTempDirSync(dir);
  }
});

const exported = 'pub mod parent { pub use crate::build::Alias as Selected; }';
const selected = 'crate::parent::Selected';
const duplicate = 'pub type Alias = crate::Item; pub type Alias = u32;';
const excluded = '#[cfg(any())] pub type Alias = crate::Item;';
const repeated = 'pub struct Pair<T,U>(T,U); impl<T> Pair<T,T> { pub fn make() -> u32 { 1 } }';
const buffer = 'pub struct Buffer<const N:usize>; impl Buffer<3> { pub fn make() -> u32 { 3 } }';
const overloaded =
  'pub struct Slot<T>(T); impl Slot<u8> { pub fn make() -> u32 { 8 } } impl Slot<u32> { pub fn make() -> u32 { 32 } }';
const defaulted =
  'pub struct Choice<T,U=u8>(T,U); impl<T> Choice<T> { pub fn make() -> u32 { 8 } }';
const nested = 'pub struct Slot<T>(T); impl<T> Slot<Vec<T>> { pub fn make() -> u32 { 1 } }';
const byte = 'pub struct Byte<const N:u8>; impl Byte<0> { pub fn make() -> u32 { 0 } }';

it('matches array specializations by the UTF-8 byte length of Rust string literals', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gn-rust-array-literals-'));
  try {
    mkdirSync(join(dir, 'src/build'), { recursive: true });
    writeFileSync(
      join(dir, 'src/build/mod.rs'),
      [
        'pub struct C<const N: usize>;',
        'pub struct Slot<T>(T);',
        'impl Slot<[C<{r#"x" }; ignored"#.len()}>; 2]> { pub fn raw() {} }',
        'impl Slot<[C<11>; 2]> { pub fn utf8() {} }',
        'impl Slot<[u8 /* outer /* inner */ ; ignored */; 2]> { pub fn nested() {} }',
      ].join('\n'),
    );
    const lib = join(dir, 'src/lib.rs');
    const header = 'mod build;\nuse build::{C, Slot};\n';
    writeFileSync(
      lib,
      header +
        [
          'pub fn probe() {',
          '    Slot::<[C<13>; 2]>::raw();',
          '    Slot::<[C<{r##"é)"; // }}"##.len()}>; 2]>::utf8();',
          '    Slot::<[u8; 2]>::nested();',
          '}',
        ].join('\n'),
    );
    assertRustCompiles(dir);
    const result = await runPipelineFromRepo(dir, () => {});
    const calls = getRelationships(result, 'CALLS').filter(({ source }) => source === 'probe');
    assert.deepEqual(calls.map(({ target }) => target).sort(compareCodeUnits), [
      'nested',
      'raw',
      'utf8',
    ]);
    assert.deepEqual(findDanglingEdges(result), []);

    writeFileSync(lib, header + 'pub fn probe() { Slot::<[C<12>; 2]>::raw(); }');
    assertRustError(dir, 'E0599');
    const rejected = await runPipelineFromRepo(dir, () => {});
    assert.deepEqual(getRelationships(rejected, 'CALLS'), []);
  } finally {
    cleanupTempDirSync(dir);
  }
});

it('matches aliases, raw pointers and callbacks in directory module receivers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gn-rust-pointer-receivers-'));
  try {
    mkdirSync(join(dir, 'src/build'), { recursive: true });
    writeFileSync(
      join(dir, 'src/build/mod.rs'),
      [
        'pub struct Slot<T>(T);',
        'impl Slot<Vec<u8>> { pub fn bytes() {} }',
        "impl<'r#type> Slot<&'r#type str> { pub fn text() {} }",
        "pub type View<'r#type> = &'r#type str;",
        "impl Slot<View<'_>> { pub fn view() {} }",
        'impl<T> Slot<*const T> { pub fn read() {} }',
        'impl<T> Slot<Vec<*mut T>> { pub fn write() {} }',
        'impl<T> Slot<fn(T) -> T> { pub fn call() {} }',
        'impl Slot<unsafe extern "C" fn(*mut u8)> { pub fn callback() {} }',
        "impl Slot<for<'a> fn(&'a str)> { pub fn ranked() {} }",
        "impl Slot<for<'a> fn(&'a str) -> &'a str> { pub fn identity() {} }",
        "impl Slot<for<'r#a> fn(&'a str)> { pub fn raw() {} }",
        "impl Slot<for<'a> fn(for<'b> fn(&'a str, &'b str))> { pub fn nested() {} }",
        "impl<'a> Slot<fn(&'a str)> { pub fn early() {} }",
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'src/lib.rs'),
      [
        'pub mod build;',
        'type ByteVec = Vec<u8>;',
        'pub fn probe() {',
        '    build::Slot::<ByteVec>::bytes();',
        '    build::Slot::<&str>::text();',
        '    build::Slot::<&str>::view();',
        '    build::Slot::<*const u8>::read();',
        '    build::Slot::<Vec<*mut u8>>::write();',
        '    build::Slot::<fn(u8) -> u8>::call();',
        '    build::Slot::<unsafe extern "C" fn(ptr: *mut u8) -> ()>::callback();',
        "    build::Slot::<for<'b> fn(value: &'b str)>::ranked();",
        '    build::Slot::<fn(&str) -> &str>::identity();',
        "    build::Slot::<for<'b> fn(&'r#b str)>::raw();",
        "    build::Slot::<for<'x> fn(for<'y> fn(&'x str, &'y str))>::nested();",
        "    build::Slot::<fn(&'static str)>::early();",
        '}',
      ].join('\n'),
    );
    assertRustCompiles(dir);
    const result = await runPipelineFromRepo(dir, () => {});
    const targets = getRelationships(result, 'CALLS')
      .filter(({ source }) => source === 'probe')
      .map(({ target }) => target)
      .sort(compareCodeUnits);
    assert.deepEqual(targets, [
      'bytes',
      'call',
      'callback',
      'early',
      'identity',
      'nested',
      'ranked',
      'raw',
      'read',
      'text',
      'view',
      'write',
    ]);
    assert.deepEqual(findDanglingEdges(result), []);
  } finally {
    cleanupTempDirSync(dir);
  }
});

const strictFeature = ['--cfg', 'feature="strict"'] as const;
for (const [description, attributes, rejected, flags] of [
  ['allowed on mod build', '#[allow(overflowing_literals)]', false],
  ['allowed by raw names', '#[r#allow(r#overflowing_literals)]', false],
  [
    'a sibling cfg removes the denied module',
    '#![allow(overflowing_literals)]\n#[cfg_attr(feature="strict",cfg(any()),deny(overflowing_literals))]',
    false,
    strictFeature,
  ],
  ['denied on mod build', '#![allow(overflowing_literals)]\n#[deny(overflowing_literals)]', true],
  [
    'denied by a raw lint name',
    '#![allow(overflowing_literals)]\n#[deny(r#overflowing_literals)]',
    true,
  ],
  [
    'denied by raw conditional attributes',
    '#![allow(overflowing_literals)]\n#[r#cfg_attr(feature="strict",r#deny(overflowing_literals))]',
    true,
    strictFeature,
  ],
  [
    'denied by an enabled feature',
    '#![allow(overflowing_literals)]\n#[cfg_attr(feature="strict",deny(overflowing_literals))]',
    true,
    strictFeature,
  ],
] as const) {
  it(`checks overflowing literals in the selected build module when ${description}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gn-rust-module-lint-'));
    try {
      mkdirSync(join(dir, 'src/build'), { recursive: true });
      writeFileSync(join(dir, 'src/lib.rs'), `${attributes}\npub mod build;`);
      writeFileSync(
        join(dir, 'src/build/mod.rs'),
        `${byte}\npub fn probe() -> u32 { Byte::<256>::make() }`,
      );
      if (rejected) assertRustError(dir, 'overflowing_literals', flags);
      else {
        assertRustCompiles(dir);
        if (flags) assertRustCompiles(dir, flags);
      }
      const result = await runPipelineFromRepo(dir, () => {});
      const calls = getRelationships(result, 'CALLS').map(({ source, target }) => [source, target]);
      assert.deepEqual(calls, rejected ? [] : [['probe', 'make']]);
      assert.ok(getNodesByLabel(result, 'Function').includes('probe'));
    } finally {
      cleanupTempDirSync(dir);
    }
  });
}

for (const cargo of [false, true]) {
  it(`binds inherited lint levels to the selected mod item (Cargo ${cargo})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gn-rust-cfg-lint-'));
    try {
      mkdirSync(join(dir, 'src'));
      if (cargo)
        copyFileSync(join(fixtures, 'rust-build-type-alias/Cargo.toml'), join(dir, 'Cargo.toml'));
      writeFileSync(
        join(dir, 'src/lib.rs'),
        [
          '#[cfg(feature="x")] #[allow(overflowing_literals)] #[path="a.rs"] pub mod build;',
          '#[cfg(not(feature="x"))] #[path="b.rs"] pub mod build;',
        ].join('\n'),
      );
      writeFileSync(
        join(dir, 'src/a.rs'),
        byte + '\npub fn allowed() -> u32 { Byte::<256>::make() }',
      );
      writeFileSync(
        join(dir, 'src/b.rs'),
        byte + '\npub fn denied() -> u32 { Byte::<256>::make() }',
      );
      assertRustError(dir, 'overflowing_literals');
      execFileSync(
        compilerPath('rustc'),
        [
          '--edition=2021',
          '--crate-type=lib',
          '--emit=metadata',
          '--cfg',
          'feature="x"',
          'src/lib.rs',
        ],
        { cwd: dir, timeout: 30_000 },
      );
      const result = await runPipelineFromRepo(dir, () => {});
      const calls = getRelationships(result, 'CALLS').map(({ source, target }) => [source, target]);
      assert.deepEqual(calls, [['allowed', 'make']]);
      assert.ok(getNodesByLabel(result, 'Function').includes('denied'));
      assert.deepEqual(findDanglingEdges(result), []);
    } finally {
      cleanupTempDirSync(dir);
    }
  });
}

for (const [code, declaration, imports, path, parameters = '', body = `${path}::make()`] of [
  ['E0391', 'pub type Alias = Other; type Other = Alias;', exported, selected],
  ['E0432', excluded, exported, selected],
  ['E0433', excluded, '', 'crate::build::Alias'],
  ['E0428', duplicate, exported, selected],
  ['E0428', duplicate, 'use build::Alias;', 'Alias'],
  [
    'E0599',
    'pub struct Slot<T>(T); impl Slot<u8> { pub fn make() -> u32 { 1 } } pub type Alias = Slot<u32>;',
    exported,
    selected,
  ],
  [
    'E0599',
    'pub struct Pair<T,U>(T,U); impl<T> Pair<T,u8> { pub fn make() -> u32 { 1 } } pub type Alias = Pair<u32,u16>;',
    exported,
    selected,
  ],
  ['E0599', repeated + ' pub type Alias = Pair<u8,u16>;', exported, selected],
  ['E0599', repeated, '', 'build::Pair::<T,U>', '<T,U>'],
  ['E0599', repeated, 'struct T;', 'build::Pair::<T,crate::T>', '<T>'],
  [
    'E0401',
    repeated,
    '',
    'build::Pair::<T,T>',
    '<T>',
    'fn inner() -> u32 { build::Pair::<T,T>::make() } 0',
  ],
  ['E0401', repeated, '', 'Alias', '<T>', 'type Alias = build::Pair<T,T>; Alias::make()'],
  [
    'E0401',
    'pub fn make() -> u32 { 1 }',
    'fn target() {}',
    'target',
    '<const target: usize>',
    'fn inner() { target(); } 0',
  ],
  [
    'E0599',
    "pub struct Slot<T>(T); impl Slot<for<'a> fn(&'a str)> { pub fn make() -> u32 { 1 } }",
    '',
    "build::Slot::<fn(&'static str)>",
  ],
  [
    'E0599',
    "pub struct Slot<T>(T); impl Slot<for<'a> fn(&'a str, &'a str)> { pub fn make() -> u32 { 1 } }",
    '',
    "build::Slot::<for<'a,'b> fn(&'a str, &'b str)>",
  ],
  [
    'E0599',
    "pub struct Slot<T>(T); impl<'a> Slot<fn(&'a str)> { pub fn make() -> u32 { 1 } }",
    '',
    'build::Slot::<fn(&str)>',
  ],
  [
    'E0599',
    "pub struct Slot<T>(T); impl Slot<for<'a> fn(for<'b> fn(&'a str, &'b str))> { pub fn make() -> u32 { 1 } }",
    '',
    "build::Slot::<for<'a> fn(for<'b> fn(&'b str, &'a str))>",
  ],
  ['E0599', buffer, '', 'build::Buffer::<4>'],
  ['E0599', buffer + ' pub type Alias = Buffer<5>;', exported, selected],
  ['E0308', buffer, '', 'build::Buffer::<3u8>'],
  ['E0599', defaulted, '', 'build::Choice::<i32,u16>'],
  [
    'E0034',
    defaulted + ' impl<T> Choice<T,u16> { pub fn make() -> u32 { 16 } }',
    '',
    'build::Choice::<i32,_>',
  ],
  ['E0599', nested, '', 'build::Slot::<Option<u8>>'],
  [
    'E0599',
    "pub struct Slot<T>(T); impl<'r#type> Slot<&'r#type str> { pub fn make() -> u32 { 1 } }",
    '',
    'build::Slot::<&[u8]>',
  ],
  [
    'E0599',
    'pub struct Slot<T>(T); impl Slot<Vec<u8>> { pub fn make() -> u32 { 1 } }',
    'type WideVec = Vec<u16>;',
    'build::Slot::<WideVec>',
  ],
  [
    'E0599',
    'pub struct Slot<T>(T); impl<T> Slot<*const T> { pub fn make() -> u32 { 1 } }',
    '',
    'build::Slot::<*mut u8>',
  ],
  [
    'E0599',
    'pub struct Slot<T>(T); impl<T> Slot<fn(T) -> T> { pub fn make() -> u32 { 1 } }',
    '',
    'build::Slot::<fn(u8) -> u16>',
  ],
  [
    'E0599',
    'pub struct Slot<T>(T); impl Slot<unsafe extern "C" fn(u8)> { pub fn make() -> u32 { 1 } }',
    '',
    'build::Slot::<unsafe fn(u8)>',
  ],
  [
    'E0599',
    nested + ' pub mod inner { pub struct Vec<T>(T); }',
    '',
    'build::Slot::<build::inner::Vec<u8>>',
  ],
  [
    'E0599',
    'pub struct Pair<T,U>(T,U); impl<T> Pair<Vec<T>,T> { pub fn make() -> u32 { 2 } }',
    '',
    'build::Pair::<Vec<u8>,u16>',
  ],
  [
    'E0277',
    'pub struct Slot<T>(T); pub type Alias = Slot<u16>; pub trait Trait { fn make() -> u32; } ' +
      'impl Trait for Slot<u8> { fn make() -> u32 { 8 } }',
    '',
    '<build::Alias as build::Trait>',
  ],
  [
    'E0277',
    'pub struct Slot<T>(T); pub type Narrow = Slot<u8>; pub type Wide = Slot<u16>; ' +
      'pub struct Foo; pub trait Select<T> { fn make() -> u32; } ' +
      'impl Select<Narrow> for Foo { fn make() -> u32 { 8 } }',
    '',
    '<build::Foo as build::Select<build::Wide>>',
  ],
  [
    'E0599',
    'pub struct Slot<T>(T); impl Slot<[u8; 3]> { pub fn make() -> u32 { 3 } }',
    '',
    'build::Slot::<[u8; 4]>',
  ],
  [
    'E0599',
    'pub struct Slot<T>(T); impl Slot<&mut [u8]> { pub fn make() -> u32 { 1 } }',
    '',
    'build::Slot::<&mut[u8; 3]>',
  ],
  [
    'E0599',
    'pub struct Slot<T>(T); impl Slot<&mut (u8,)> { pub fn make() -> u32 { 1 } }',
    '',
    'build::Slot::<&(u8,)>',
  ],
  [
    'E0599',
    'pub struct Pair<T,U>(T,U); impl<T> Pair<T,Vec<T>> { pub fn make() -> u32 { 1 } }',
    '',
    'build::Pair::<u16, Vec<u8>>',
  ],
  [
    'E0599',
    'pub struct Pair<T,U>(T,U); impl<const N:usize> Pair<[u8;N],[u16;N]> { pub fn make() -> u32 { 1 } }',
    '',
    'build::Pair::<[u8;3],[u16;4]>',
  ],
  [
    'E0599',
    'pub struct Fresh<A,B,C=A>(A,B,C); impl<T> Fresh<T,Vec<u8>> { pub fn make() -> u32 { 1 } }',
    '',
    'build::Fresh::<u32,Vec<u8>,u64>',
  ],
  ['overflowing_literals', byte, '', 'build::Byte::<256>'],
  ['overflowing_literals', byte, '#[deny(overflowing_literals)]', 'build::Byte::<256>'],
  [
    'E0453',
    byte,
    '#[cfg_attr(all(),forbid(overflowing_literals),allow(overflowing_literals))]',
    'build::Byte::<256>',
  ],
  ['E0599', byte, '#[allow(overflowing_literals)]', 'build::Byte::<257>'],
  ['E0308', byte, '#[allow(overflowing_literals)]', 'build::Byte::<256u16>'],
  [
    'E0599',
    'pub struct Triple<T,U,V>(T,U,V); impl<T> Triple<T,T,u8> { pub fn make() -> u32 { 1 } } pub type Alias<X> = Triple<X,u32,X>;',
    exported,
    selected,
  ],
  ['E0034', overloaded, '', 'build::Slot'],
  ['E0034', overloaded + ' pub type Alias<T> = Slot<T>;', exported, selected],
  ['E0603', 'type Alias = crate::Item;', 'use build::Alias;', 'Alias'],
  ['E0603', 'type Alias = crate::Item;', '', 'build::Alias'],
  [
    'E0252',
    'pub fn make() -> u32 { 1 }',
    'pub mod api { pub fn make() -> u32 { 2 } }\nmod facade { pub use crate::build as r#alias; pub use crate::api as alias; }',
    'crate::facade::alias',
  ],
  [
    'E0603',
    'pub fn make() -> u32 { 1 }',
    'mod facade { use crate::build as alias; }',
    'crate::facade::alias',
  ],
  [
    'E0603',
    'pub mod sub { pub fn make() -> u32 { 1 } }',
    'mod facade { pub(self) use crate::build as alias; }',
    'crate::facade::alias::sub',
  ],
  [
    'E0603',
    'pub struct Alias; impl Alias { pub fn make() -> u32 { 1 } }',
    'pub mod parent { use crate::build::Alias as Selected; }',
    selected,
  ],
  [
    'E0603',
    'pub type Alias = crate::Item;',
    'pub mod parent { use crate::build::Alias as Selected; }',
    selected,
  ],
  [
    'E0603',
    'mod hidden { struct Hidden; impl Hidden { pub fn make() -> u32 { 5 } } } pub type Alias = self::hidden::Hidden;',
    exported,
    selected,
  ],
  [
    'E0624',
    'pub struct Owner; impl Owner { fn make() -> u32 { 5 } } pub type Alias = Owner;',
    exported,
    selected,
  ],
  ['E0761', 'pub type Alias = crate::Item;', exported, selected],
] as const) {
  it(`rejects ${body} when rustc reports ${code} for ${declaration}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gn-rust-rejected-alias-'));
    try {
      cpSync(join(fixtures, 'rust-build-type-alias'), dir, { recursive: true });
      writeFileSync(join(dir, 'src/build/mod.rs'), declaration);
      if (code === 'E0761') writeFileSync(join(dir, 'src/build.rs'), declaration);
      writeFileSync(
        join(dir, 'src/lib.rs'),
        [
          'pub struct Item;',
          'impl Item { pub fn make() -> u32 { 0 } }',
          'pub mod build;',
          imports,
          `pub fn probe${parameters}() -> u32 { ${body} }`,
        ].join('\n'),
      );
      assertRustError(dir, code);
      // Each case indexes a fresh crate with just a handful of files.
      const result = await runPipelineFromRepo(dir, () => {}, { workerPoolSize: 1 });
      const functions = getNodesByLabel(result, 'Function');
      assert.ok(functions.includes('probe') && functions.includes('make'));
      assert.deepEqual(getRelationships(result, 'CALLS'), []);
      assert.deepEqual(findDanglingEdges(result), []);
    } finally {
      cleanupTempDirSync(dir);
    }
  });
}
