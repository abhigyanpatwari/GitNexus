import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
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

function assertRustError(dir: string, code: string) {
  const check = spawnSync(
    compilerPath('rustc'),
    ['--edition=2021', '--crate-type=lib', '--emit=metadata', '--error-format=json', 'src/lib.rs'],
    { cwd: dir, encoding: 'utf8', timeout: 30_000 },
  );
  if (check.error) throw check.error;
  assert.equal(check.status, 1, check.stderr);
  assert.ok(
    check.stderr
      .trim()
      .split('\n')
      .some((line) => JSON.parse(line).code?.code === code),
    check.stderr,
  );
}

async function assertAmbiguousModule(create: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'gn-rust-ambiguous-build-'));
  try {
    create(dir);
    assertRustError(dir, 'E0761');
    // The topology can come from Cargo or from layout and module declarations.
    for (const manifest of [true, false]) {
      if (!manifest) unlinkSync(join(dir, 'Cargo.toml'));
      const result = await runPipelineFromRepo(dir, () => {});
      const functions = getNodesByLabel(result, 'Function');
      assert.ok(functions.includes('entry') && functions.includes('probe'));
      assert.deepEqual(getRelationships(result, 'CALLS'), []);
      assert.deepEqual(findDanglingEdges(result), []);
    }
  } finally {
    cleanupTempDirSync(dir);
  }
}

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
      .sort();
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

const exported = 'pub mod parent { pub use crate::build::Alias as Selected; }';
const selected = 'crate::parent::Selected';
const duplicate = 'pub type Alias = crate::Item; pub type Alias = u32;';
const excluded = '#[cfg(any())] pub type Alias = crate::Item;';
for (const [code, declaration, imports, path] of [
  ['E0391', 'pub type Alias = Other; type Other = Alias;', exported, selected],
  ['E0432', excluded, exported, selected],
  ['E0433', excluded, '', 'crate::build::Alias'],
  ['E0428', duplicate, exported, selected],
  ['E0428', duplicate, 'use build::Alias;', 'Alias'],
  ['E0603', 'type Alias = crate::Item;', 'use build::Alias;', 'Alias'],
  ['E0603', 'type Alias = crate::Item;', '', 'build::Alias'],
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
  it(`rejects ${path}::make() when rustc reports ${code} for ${declaration}`, async () => {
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
          `pub fn probe() -> u32 { ${path}::make() }`,
        ].join('\n'),
      );
      assertRustError(dir, code);
      const result = await runPipelineFromRepo(dir, () => {});
      const functions = getNodesByLabel(result, 'Function');
      assert.ok(functions.includes('probe') && functions.includes('make'));
      assert.deepEqual(getRelationships(result, 'CALLS'), []);
      assert.deepEqual(findDanglingEdges(result), []);
    } finally {
      cleanupTempDirSync(dir);
    }
  });
}
