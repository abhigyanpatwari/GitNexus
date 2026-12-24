import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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

async function assertAmbiguousModule(create: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'gn-rust-ambiguous-build-'));
  try {
    create(dir);
    const check = spawnSync(
      compilerPath('rustc'),
      [
        '--edition=2021',
        '--crate-type=lib',
        '--emit=metadata',
        '--error-format=json',
        'src/lib.rs',
      ],
      { cwd: dir, encoding: 'utf8', timeout: 30_000 },
    );
    if (check.error) throw check.error;
    assert.equal(check.status, 1, check.stderr);
    assert.ok(
      check.stderr
        .trim()
        .split('\n')
        .some((line) => JSON.parse(line).code?.code === 'E0761'),
      check.stderr,
    );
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
