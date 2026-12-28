import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { glob } from 'glob';
import {
  cargoTargetRoots,
  loadRustCargoTargets,
  loadRustManifestConfig,
  loadRustResolutionConfig,
  rustCargoImportedModules,
  rustCargoMayImportCrate,
  rustFilesShareCargoTarget,
  rustImportNamesCargoRoot,
  rustResolutionSettings,
} from '../../../src/core/ingestion/languages/rust/cargo-targets.js';
import { emitRustScopeCaptures } from '../../../src/core/ingestion/languages/rust/captures.js';
import { interpretRustImport } from '../../../src/core/ingestion/languages/rust/interpret.js';
import { extractParsedFile } from '../../../src/core/ingestion/scope-extractor-bridge.js';
import { rustScopeResolver } from '../../../src/core/ingestion/languages/rust/scope-resolver.js';

const PACKAGE = '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n';
const temporary: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function fixture(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-cargo-targets-'));
  temporary.push(dir);
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  return dir;
}

describe('Cargo manifest target metadata', () => {
  it.each(['target', 'target/debug', 'node_modules', '.gitnexus'])(
    'prunes metadata and Cargo output relative to a checkout named %s',
    async (checkout) => {
      const skipped = [
        'nested/.git',
        'nested/.gitnexus',
        'nested/node_modules',
        ...['debug', 'release', 'incremental', 'doc', 'tmp', '.fingerprint'].map(
          (name) => 'nested/target/' + name,
        ),
      ];
      const visible = [
        'debug',
        'nested/target/CACHEDIR.TAG', // A directory with the marker's name is still traversable.
        'nested/target/custom',
        'nested/target/debugger',
        'src/release',
        'with-marker/target/custom',
      ];
      // A checkout named target does not turn its own debug/ into Cargo output.
      const owners = (parent: string) => [parent + '/src/build.rs', parent + '/src/build/mod.rs'];
      const dir = fixture({
        [checkout + '/with-marker/target/CACHEDIR.TAG']:
          'Signature: 8a477f597d28d172789f06886806bc55\n',
        ...Object.fromEntries(
          [...skipped, ...visible].flatMap(owners).map((file) => [checkout + '/' + file, '']),
        ),
      });
      for (const load of [loadRustManifestConfig, loadRustResolutionConfig]) {
        const records = [...rustResolutionSettings(await load(path.join(dir, checkout)))];
        expect(
          records.filter(([key]) => key === 'module-conflict').map(([, file]) => file),
        ).toEqual(visible.flatMap(owners));
      }
    },
  );

  it('publishes a sorted snapshot even when manifest collection reaches its cap', async () => {
    const dir = fixture({
      'z/src/build.rs': '',
      'z/src/build/mod.rs': '',
      'a/src/build.rs': '',
      'a/src/build/mod.rs': '',
      'late/src/build.rs': '',
      'late/src/build/mod.rs': '',
    });
    let visitLate: (() => Promise<void>) | undefined;
    vi.spyOn(glob, 'iterate').mockImplementationOnce(async function* (_, options) {
      assert.isDefined(options.fs?.readdir);
      const read = promisify(options.fs.readdir);
      const visit = async (name: string) => {
        const src = path.join(fs.realpathSync(dir), name, 'src');
        await read(src, { withFileTypes: true });
        await read(path.join(src, 'build'), { withFileTypes: true });
      };
      await visit('z');
      await visit('a');
      visitLate = () => visit('late');
      for (let i = 0; i <= 100_000; i++) yield i + '/Cargo.toml';
    });
    const config = await loadRustManifestConfig(dir);
    assert.isDefined(visitLate);
    await visitLate();
    expect(
      [...rustResolutionSettings(config)].filter(([key]) => key === 'module-conflict'),
    ).toEqual([
      ['module-conflict', 'a/src/build.rs'],
      ['module-conflict', 'a/src/build/mod.rs'],
      ['module-conflict', 'z/src/build.rs'],
      ['module-conflict', 'z/src/build/mod.rs'],
    ]);
  });

  it('keeps build owner pairs local to each src directory and stable across visits', async () => {
    const dir = fixture({
      'z/src/build.rs': '',
      'z/src/build/mod.rs': '',
      'a/src/build.rs': '',
      'a/src/build/mod.rs': '',
      'b/src/build.rs': '',
      'c/src/build/mod.rs': '',
      'build.rs': '',
      'build/mod.rs': '',
      'target/debug/demo/src/build.rs': '',
      'target/debug/demo/src/build/mod.rs': '',
    });
    for (const load of [loadRustManifestConfig, loadRustResolutionConfig]) {
      const records = [...rustResolutionSettings(await load(dir))];
      expect(records.filter(([key]) => key === 'module-conflict')).toEqual([
        ['module-conflict', 'a/src/build.rs'],
        ['module-conflict', 'a/src/build/mod.rs'],
        ['module-conflict', 'z/src/build.rs'],
        ['module-conflict', 'z/src/build/mod.rs'],
      ]);
    }
  });

  it.each([
    ['cargo', 'src', 'lib.rs'],
    ['layout', 'src', 'lib.rs'],
    ['unsupported', 'src', 'lib.rs'],
    ['cargo', 'examples', 'demo.rs'],
    ['cargo', 'tests', 'demo.rs'],
    ['layout', 'custom', 'entry.rs'],
    ['layout', '.', 'entry.rs'],
  ])(
    'tracks a second build module owner in both %s resolution receipts under %s',
    async (mode, base, entry) => {
      const dir = fixture({
        [base + '/' + entry]: 'mod build;',
        [base + '/build.rs']: 'pub fn entry() {}',
        [base + '/build/unrelated.rs']: '',
      });
      if (mode !== 'layout')
        fs.writeFileSync(path.join(dir, 'Cargo.toml'), mode === 'cargo' ? PACKAGE : '[invalid');
      const settings = async () => {
        const snapshot = [...rustResolutionSettings(await loadRustManifestConfig(dir))];
        expect([...rustResolutionSettings(await loadRustResolutionConfig(dir))]).toEqual(snapshot);
        return snapshot;
      };
      const initial = await settings();
      const other = path.join(dir, base, 'build/mod.rs');
      fs.writeFileSync(other, 'pub fn entry() {}');
      const conflict = await settings();
      expect(conflict).not.toEqual(initial);
      fs.writeFileSync(other, '// Content is irrelevant to a filename collision.');
      expect(await settings()).toEqual(conflict);
      fs.unlinkSync(other);
      expect(await settings()).toEqual(initial);
    },
  );

  it('keeps possible crate names without guessing module ownership after unknown expansion', async () => {
    const root = fixture({
      'Cargo.toml':
        PACKAGE +
        '[dependencies]\nother-crate = { package = "other-crate", version = "1" }\nvendor = { package = "tool", version = "1" }\n',
      'src/lib.rs': '#[custom_macro] mod helper;',
      'src/helper.rs': 'pub fn run() {}',
    });
    expect(await loadRustCargoTargets(root)).toBeUndefined();
    const config = await loadRustResolutionConfig(root);
    expect(rustCargoMayImportCrate(config, 'src/lib.rs', 'vendor')).toBe(true);
    expect(rustCargoMayImportCrate(config, 'src/lib.rs', 'other_crate')).toBe(true);
    expect(rustCargoMayImportCrate(config, 'src/lib.rs', 'hidden')).toBe(false);
    expect(rustFilesShareCargoTarget(config, 'src/lib.rs', 'src/helper.rs')).toBeUndefined();
    expect(rustCargoImportedModules(config, 'src/lib.rs', ['vendor'], '', true)).toBeUndefined();
  });

  it.each(['"1"', '{ git = "https://example.invalid/upstream" }', '{ path = "../missing" }'])(
    'allows an unknown library name for an unindexed dependency %s without inventing a target',
    async (dependency) => {
      const root = fixture({
        'Cargo.toml': `${PACKAGE}[dependencies]\nupstream = ${dependency}\n`,
        'src/lib.rs': '',
        'build.rs': 'fn main() {}',
      });
      const config = await loadRustCargoTargets(root);
      expect(config).toBeDefined();
      expect(rustCargoMayImportCrate(config, 'src/lib.rs', 'public_api')).toBe(true);
      expect(rustCargoMayImportCrate(config, 'build.rs', 'public_api')).toBe(false);
      expect(rustImportNamesCargoRoot(config, 'src/lib.rs', 'src/lib.rs', 'public_api')).toBe(
        false,
      );
    },
  );

  it('preserves possible custom library names when the module walk stops', async () => {
    const root = fixture({
      'Cargo.toml': `${PACKAGE}[dependencies]\nupstream = "1"\n`,
      'src/lib.rs': '#[custom_macro] mod helper;',
      'src/helper.rs': 'pub fn run() {}',
    });
    expect(await loadRustCargoTargets(root)).toBeUndefined();
    const config = await loadRustResolutionConfig(root);
    expect(config).toBeDefined();
    expect(rustCargoMayImportCrate(config, 'src/lib.rs', 'public_api')).toBe(true);
  });

  it.each(['2015', '2018'])(
    'keeps relative use lookup consistent with Cargo edition %s',
    async (edition) => {
      const sources = {
        'src/lib.rs': 'pub mod models; pub mod handler;',
        'src/models/mod.rs': 'pub mod handler; pub use handler::Handler;',
        'src/models/handler.rs': 'pub struct Handler {}',
        'src/handler.rs': 'pub struct Handler {}',
      };
      const root = fixture({
        'Cargo.toml': `[package]\nname = "edition-use"\nversion = "0.1.0"\nedition = "${edition}"\n`,
        ...sources,
      });
      const config = await loadRustCargoTargets(root);
      expect(config).toBeDefined();
      const parsedFiles = Object.entries(sources).map(([file, source]) => {
        const parsed = extractParsedFile(rustScopeResolver.languageProvider, source, file);
        if (parsed === undefined) throw new Error(`Failed to parse ${file}`);
        rustScopeResolver.populateOwners?.(parsed);
        return parsed;
      });
      const owner = parsedFiles.find((file) => file.filePath === 'src/models/mod.rs')!;
      expect(
        rustScopeResolver.resolveImportTarget(
          'handler::Handler',
          owner.filePath,
          new Set(Object.keys(sources)),
          config,
          { parsedFiles, parsedImport: owner.parsedImports[0] },
        ),
      ).toBe(edition === '2015' ? 'src/handler.rs' : 'src/models/handler.rs');
    },
  );

  it.each(['crate', 'self', 'super'])('preserves the %s keyword in a glob import', (keyword) => {
    const imports = emitRustScopeCaptures(`use ${keyword}::*;`, 'fixture.rs')
      .map(interpretRustImport)
      .filter((entry) => entry !== null);
    // A private glob republishes only within its module (`self`).
    expect(imports).toEqual([
      { kind: 'wildcard', targetRaw: keyword, restrictedVisibility: 'self' },
    ]);
  });

  it.each([
    ['pub use m::*;', [{ kind: 'wildcard', targetRaw: 'm' }]],
    ['pub(crate) use m::*;', [{ kind: 'wildcard', targetRaw: 'm', restrictedVisibility: 'crate' }]],
    ['use m::*;', [{ kind: 'wildcard', targetRaw: 'm', restrictedVisibility: 'self' }]],
  ])('preserves each glob re-export visibility: %s', (src, expected) => {
    const imports = emitRustScopeCaptures(src, 'fixture.rs')
      .map(interpretRustImport)
      .filter((entry) => entry !== null);
    expect(imports).toEqual(expected);
  });
  const files = new Set([
    'src/lib.rs',
    'src/main.rs',
    'src/bin/tool.rs',
    'src/bin/other/main.rs',
    'tests/helper.rs',
    'benches/speed.rs',
    'examples/demo/main.rs',
    'custom/entry.rs',
    'build.rs',
  ]);

  it('discovers lib, main, binary, test, bench, example and build-script roots', () => {
    expect(new Set(cargoTargetRoots('Cargo.toml', PACKAGE, files))).toEqual(
      new Set([...files].filter((file) => file !== 'custom/entry.rs')),
    );
  });

  it('accepts Cargo build=true and declines overlapping build and library roles', () => {
    expect(cargoTargetRoots('Cargo.toml', `${PACKAGE}build=true\n`, files)).toContain('build.rs');
    expect(
      cargoTargetRoots('Cargo.toml', `${PACKAGE}[lib]\npath="build.rs"\n`, files),
    ).toBeUndefined();
  });

  it.each([
    ['autolib', 'src/lib.rs'],
    ['autobins', 'src/bin/tool.rs'],
    ['autotests', 'tests/helper.rs'],
    ['autobenches', 'benches/speed.rs'],
    ['autoexamples', 'examples/demo/main.rs'],
  ])('honors %s = false', (key, absent) => {
    const roots = cargoTargetRoots('Cargo.toml', `${PACKAGE}${key} = false\n`, files);
    expect(roots).toBeDefined();
    expect(roots).not.toContain(absent);
    expect(roots).toContain(key === 'autolib' ? 'src/main.rs' : 'src/lib.rs');
  });

  it('uses an explicit build-script path instead of the default', () => {
    const roots = cargoTargetRoots('Cargo.toml', `${PACKAGE}build="custom/entry.rs"\n`, files);
    expect(roots).toContain('custom/entry.rs');
    expect(roots).toContain('src/lib.rs');
    expect(roots).not.toContain('build.rs');
  });

  it('explicit paths override auto-discovered targets of the same name', () => {
    const roots = cargoTargetRoots(
      'Cargo.toml',
      `${PACKAGE}\n[[test]]\nname = 'helper'\npath = 'custom/entry.rs'\n`,
      files,
    );
    expect(roots).toContain('custom/entry.rs');
    expect(roots).not.toContain('tests/helper.rs');
  });

  it('explicit lib paths work with autolib disabled', () => {
    const roots = cargoTargetRoots(
      'Cargo.toml',
      `${PACKAGE}autolib = false\n[lib]\npath = 'custom/entry.rs'\n`,
      files,
    );
    expect(roots).toContain('custom/entry.rs');
    expect(roots).not.toContain('src/lib.rs');
  });

  it.each([
    ['bin', 'tool', ['src/main.rs', 'src/bin/other/main.rs']],
    ['test', 'helper', ['tests/extra.rs']],
    ['bench', 'speed', ['benches/extra.rs']],
    ['example', 'demo', ['examples/extra.rs']],
  ] as const)(
    'Cargo 2015 explicit %s targets only disable discovery of that kind',
    (kind, name, excluded) => {
      const discovered = new Set([
        ...files,
        'tests/extra.rs',
        'benches/extra.rs',
        'examples/extra.rs',
      ]);
      expect(
        new Set(
          cargoTargetRoots(
            'Cargo.toml',
            `[package]\nname="demo"\nbuild=false\n[[${kind}]]\nname="${name}"\n`,
            discovered,
          ),
        ),
      ).toEqual(
        new Set(
          [...discovered].filter(
            (file) =>
              file !== 'build.rs' &&
              file !== 'custom/entry.rs' &&
              !(excluded as readonly string[]).includes(file),
          ),
        ),
      );
    },
  );

  it('retains workspace/package prefixes', () => {
    expect(
      cargoTargetRoots('crates/a/Cargo.toml', PACKAGE, new Set(['crates/a/src/lib.rs'])),
    ).toEqual(['crates/a/src/lib.rs']);
    expect(cargoTargetRoots('Cargo.toml', '[workspace]\nmembers=["crates/a"]\n', files)).toEqual(
      [],
    );
  });

  it.each([
    '[package',
    `${PACKAGE}\n[[test]]\npath="missing.rs"\n`,
    `${PACKAGE}autotests="false"\n`,
    `${PACKAGE}build=1\n`,
    `${PACKAGE}[[bin]]\npath="custom/entry.rs"\n`,
    `${PACKAGE}[[test]]\npath="custom/entry.rs"\n`,
  ])('does not manufacture evidence from malformed metadata (case %#)', (manifest) => {
    expect(cargoTargetRoots('Cargo.toml', manifest, files)).toBeUndefined();
  });
});

describe('Rust module membership', () => {
  it.each([
    '.env',
    '.git/hidden.rs',
    '.GiT/hidden.rs',
    '.gitnexus/hidden.rs',
    'node_modules/pkg/hidden.rs',
  ])('does not restore excluded non-source/control paths: %s', async (hidden) => {
    const dir = fixture({
      'Cargo.toml': PACKAGE,
      'src/lib.rs': `#[path="../${hidden}"] mod hidden;`,
      [hidden]: 'pub fn helper() {}',
    });
    const realpath = vi.spyOn(fs.promises, 'realpath');
    expect(await loadRustCargoTargets(dir)).toBeUndefined();
    expect(realpath.mock.calls.some(([file]) => String(file) === path.join(dir, hidden))).toBe(
      false,
    );
  });

  it('does not interpret a Cargo std alias as the standard library', async () => {
    const dir = fixture({
      'Cargo.toml': `${PACKAGE}[dependencies]\nstd={package="custom",version="1"}\n`,
      'src/lib.rs': 'use std::*; fn f(){ println!(); }',
    });
    expect(await loadRustCargoTargets(dir)).toBeUndefined();
  });
  it('retains path dependencies from conditional target sections', async () => {
    const dir = fixture({
      'Cargo.toml': `${PACKAGE}[target.'cfg(unix)'.dependencies]\nother={path="other"}\n`,
      'src/lib.rs': '',
      'other/Cargo.toml': '[package]\nname="other"\nedition="2021"\n',
      'other/src/lib.rs': '',
    });
    const config = await loadRustCargoTargets(dir);
    expect(config).toBeDefined();
    expect(rustImportNamesCargoRoot(config, 'src/lib.rs', 'other/src/lib.rs', 'other')).toBe(true);
  });
  it.each(['../..', '../../'])(
    'resolves a directory-form workspace pointer: %s',
    async (workspace) => {
      const dir = fixture({
        'Cargo.toml':
          '[workspace]\nmembers=["crates/a", "crates/b"]\n[workspace.package]\nedition="2021"\n[workspace.dependencies]\nb={path="crates/b"}\n',
        'crates/a/Cargo.toml': `[package]\nname="a"\nworkspace="${workspace}"\nedition.workspace=true\n[dependencies]\nb.workspace=true\n`,
        'crates/a/src/lib.rs': '',
        'crates/a/tests/helper.rs': '',
        'crates/b/Cargo.toml': '[package]\nname="b"\nedition="2021"\n',
        'crates/b/src/lib.rs': '',
      });
      const config = await loadRustCargoTargets(dir);
      expect(config).toBeDefined();
      expect(
        rustFilesShareCargoTarget(config, 'crates/a/src/lib.rs', 'crates/a/tests/helper.rs'),
      ).toBe(false);
      expect(
        rustImportNamesCargoRoot(config, 'crates/a/src/lib.rs', 'crates/b/src/lib.rs', 'b'),
      ).toBe(true);
    },
  );

  it('rejects a manifest filename as workspace pointer, as Cargo does', async () => {
    const dir = fixture({
      'Cargo.toml': '[workspace]\nmembers=["crates/a"]\n[workspace.package]\nedition="2021"\n',
      'crates/a/Cargo.toml':
        '[package]\nname="a"\nworkspace="../../Cargo.toml"\nedition.workspace=true\n',
      'crates/a/src/lib.rs': '',
    });
    expect(await loadRustCargoTargets(dir)).toBeUndefined();
  });

  it.each([
    '#[derive(Custom)] struct T;',
    'use custom::Debug; #[derive(Debug)] struct T;',
    'macro_rules! println { () => { #[path="../tests/helper.rs"] mod shared; } } fn f() { println!(); }',
    'use custom::println; fn f() { println!(); }',
    'use custom::*; fn f() { println!(); }',
    'fn f() { println!("{}", { #[path="../tests/helper.rs"] mod shared; 1 }); }',
    'fn f() { println!("{}", include!("generated.rs")); }',
    '#[tokio::test] async fn f() {}',
    '#[some_macro::cfg] fn f() {}',
    '#[some_macro::allow] fn f() {}',
    'fn f() { custom::println!(); }',
    'println!("item position");',
  ])('does not mistake unknown or shadowed expansion for a builtin: %s', async (source) => {
    const dir = fixture({ 'Cargo.toml': PACKAGE, 'src/lib.rs': source, 'tests/helper.rs': '' });
    expect(await loadRustCargoTargets(dir)).toBeUndefined();
  });

  // A glob shadows `println!` or a derive only with a macro its in-crate target,
  // or a glob there, supplies; an unknown target may supply one.
  it.each([
    ['pub fn helper() {}', '', true],
    ['', '', true],
    ['pub use crate::n::*;', 'pub fn x() {}', true],
    ['pub use custom::println;', '', false],
    ['pub use custom::Debug;', '', false],
    ['pub use custom::*;', '', false],
    ['pub use crate::n::*;', 'pub use custom::println;', false],
  ])('a glob of m.rs %j (n.rs %j) keeps Cargo metadata: %s', async (m, n, loads) => {
    const dir = fixture({
      'Cargo.toml': PACKAGE,
      'src/lib.rs': 'mod m; mod n; use m::*; #[derive(Debug)] struct S; fn f() { println!(); }',
      'src/m.rs': m,
      'src/n.rs': n,
    });
    expect((await loadRustCargoTargets(dir)) !== undefined).toBe(loads);
  });

  it('does not assume a child-module macro is std when its parent shadows that name', async () => {
    const dir = fixture({
      'Cargo.toml': PACKAGE,
      'src/lib.rs': 'macro_rules! println { () => { mod generated; } } mod child;',
      'src/child.rs': 'fn f() { println!(); }',
      'tests/helper.rs': '',
    });
    expect(await loadRustCargoTargets(dir)).toBeUndefined();
  });
  it('keeps build dependencies separate while retaining unit-test dependencies', async () => {
    const dir = fixture({
      'Cargo.toml': `${PACKAGE}[dependencies]\nnormal={path="normal"}\n[dev-dependencies]\ndev={path="dev"}\n[build-dependencies]\nbuilder={path="builder"}\n`,
      'src/lib.rs': '',
      'build.rs': 'fn main() {}',
      ...Object.fromEntries(
        ['normal', 'dev', 'builder'].flatMap((name) => [
          [`${name}/Cargo.toml`, `[package]\nname="${name}"\nedition="2021"\n`],
          [`${name}/src/lib.rs`, ''],
        ]),
      ),
    });
    const config = await loadRustCargoTargets(dir);
    expect(config).toBeDefined();
    for (const name of ['normal', 'dev', 'builder']) {
      expect(rustImportNamesCargoRoot(config, 'src/lib.rs', `${name}/src/lib.rs`, name)).toBe(
        name !== 'builder',
      );
      expect(rustImportNamesCargoRoot(config, 'build.rs', `${name}/src/lib.rs`, name)).toBe(
        name === 'builder',
      );
    }
    expect(rustImportNamesCargoRoot(config, 'build.rs', 'src/lib.rs', 'demo')).toBe(false);
  });

  it.each([false, true])(
    'uses the correct import name for a custom library (package explicit: %s)',
    async (explicit) => {
      const dir = fixture({
        'Cargo.toml': `${PACKAGE}[lib]\nname="public_api"\n`,
        'src/lib.rs': '',
        'consumer/Cargo.toml': `[package]\nname="consumer"\nedition="2021"\n[dependencies]\ndemo={${explicit ? 'package="demo",' : ''}path=".."}\n`,
        'consumer/src/lib.rs': '',
      });
      const config = await loadRustCargoTargets(dir);
      expect(rustCargoMayImportCrate(config, 'consumer/src/lib.rs', 'unrelated')).toBe(false);
      expect(
        rustImportNamesCargoRoot(
          config,
          'consumer/src/lib.rs',
          'src/lib.rs',
          explicit ? 'demo' : 'public_api',
        ),
      ).toBe(true);
      expect(
        rustImportNamesCargoRoot(
          config,
          'consumer/src/lib.rs',
          'src/lib.rs',
          explicit ? 'public_api' : 'demo',
        ),
      ).toBe(false);
    },
  );

  it('a dependency alias in another package is not import evidence for this caller', async () => {
    const dir = fixture({
      'Cargo.toml': PACKAGE,
      'src/lib.rs': '',
      'a/Cargo.toml':
        '[package]\nname="a"\nedition="2021"\n[dependencies]\napi={package="demo",path=".."}\n',
      'a/src/lib.rs': '',
      'b/Cargo.toml': '[package]\nname="b"\nedition="2021"\n',
      'b/src/lib.rs': '',
    });
    const config = await loadRustCargoTargets(dir);
    expect(rustImportNamesCargoRoot(config, 'a/src/lib.rs', 'src/lib.rs', 'api')).toBe(true);
    expect(rustImportNamesCargoRoot(config, 'b/src/lib.rs', 'src/lib.rs', 'api')).toBe(false);
  });

  it('uses Cargo library metadata rather than the entry file name', async () => {
    const dir = fixture({
      'Cargo.toml': `${PACKAGE}[lib]\npath="src/main.rs"\nname="api"\n`,
      'src/main.rs': '',
      'tests/caller.rs': '',
    });
    expect(
      rustImportNamesCargoRoot(
        await loadRustCargoTargets(dir),
        'tests/caller.rs',
        'src/main.rs',
        'api',
      ),
    ).toBe(true);
    fs.writeFileSync(
      path.join(dir, 'Cargo.toml'),
      `${PACKAGE}autolib=false\n[[bin]]\nname="api"\npath="src/main.rs"\n`,
    );
    expect(
      rustImportNamesCargoRoot(
        await loadRustCargoTargets(dir),
        'tests/caller.rs',
        'src/main.rs',
        'api',
      ),
    ).toBe(false);
  });

  it('distinguishes all package targets even though directory prefixes overlap', async () => {
    const paths = [
      'src/lib.rs',
      'src/main.rs',
      'src/bin/tool.rs',
      'tests/helper.rs',
      'benches/helper.rs',
      'examples/helper.rs',
    ];
    const dir = fixture({
      'Cargo.toml': PACKAGE,
      ...Object.fromEntries(paths.map((file) => [file, 'pub fn helper() {}'])),
    });
    const config = await loadRustCargoTargets(dir);
    for (const target of paths.slice(1))
      expect(rustFilesShareCargoTarget(config, paths[0]!, target)).toBe(false);
  });

  it('follows normal, nested, inline and unit-test modules', async () => {
    const dir = fixture({
      'Cargo.toml': PACKAGE,
      'src/lib.rs': 'mod foo; #[cfg(test)] mod tests { mod helper; }',
      'src/foo.rs': 'mod nested;',
      'src/foo/nested.rs': '',
      'src/tests/helper.rs': '',
    });
    const config = await loadRustCargoTargets(dir);
    for (const file of ['src/foo.rs', 'src/foo/nested.rs', 'src/tests/helper.rs']) {
      expect(rustFilesShareCargoTarget(config, 'src/lib.rs', file)).toBe(true);
    }
  });

  it('does not mistake an auto-target named target for a build artifact directory', async () => {
    const dir = fixture({
      'Cargo.toml': PACKAGE,
      'src/lib.rs': '',
      'tests/helper.rs': '',
      'src/bin/target/main.rs':
        '#[path="../../lib.rs"] mod lib; #[path="../../../tests/helper.rs"] mod helper;',
    });
    expect(
      rustFilesShareCargoTarget(await loadRustCargoTargets(dir), 'src/lib.rs', 'tests/helper.rs'),
    ).toBe(true);
  });

  it('permits a tests/ file shared with the library using #[path]', async () => {
    const dir = fixture({
      'Cargo.toml': PACKAGE,
      'src/lib.rs': '#[path = "../tests/helper.rs"] mod helper;',
      'tests/helper.rs': '',
    });
    expect(
      rustFilesShareCargoTarget(await loadRustCargoTargets(dir), 'src/lib.rs', 'tests/helper.rs'),
    ).toBe(true);
  });

  it('a #[path] file owns its directory when loading its own submodules', async () => {
    const dir = fixture({
      'Cargo.toml': PACKAGE,
      'src/lib.rs': '#[path="../tests/helper.rs"] mod helper;',
      'tests/helper.rs': 'pub mod inner;',
      'tests/inner.rs': 'pub fn found() {}',
      'tests/helper/inner.rs': 'pub fn different() {}',
    });
    const config = await loadRustCargoTargets(dir);
    expect(rustFilesShareCargoTarget(config, 'src/lib.rs', 'tests/inner.rs')).toBe(true);
    expect(
      rustFilesShareCargoTarget(config, 'src/lib.rs', 'tests/helper/inner.rs'),
    ).toBeUndefined();
  });

  it('supports raw-string paths and inline path bases in non-mod.rs files', async () => {
    const dir = fixture({
      'Cargo.toml': PACKAGE,
      'src/lib.rs': 'mod foo;',
      'src/foo.rs': 'mod inner { #[path = r#"helper.rs"#] mod helper; }',
      'src/foo/inner/helper.rs': '',
    });
    expect(
      rustFilesShareCargoTarget(
        await loadRustCargoTargets(dir),
        'src/lib.rs',
        'src/foo/inner/helper.rs',
      ),
    ).toBe(true);
  });

  it('an inline module path override is relative to the source directory', async () => {
    const dir = fixture({
      'Cargo.toml': PACKAGE,
      'src/lib.rs': 'mod foo;',
      'src/foo.rs': '#[path="thread_files"] mod thread { #[path="tls.rs"] mod local_data; }',
      'src/thread_files/tls.rs': '',
    });
    expect(
      rustFilesShareCargoTarget(
        await loadRustCargoTargets(dir),
        'src/lib.rs',
        'src/thread_files/tls.rs',
      ),
    ).toBe(true);
  });

  it('does not treat derive or expression-position std macros as unknown expansion', async () => {
    const dir = fixture({
      'Cargo.toml': PACKAGE,
      'src/lib.rs':
        '#[derive(Debug)] struct S;\n#[test] #[should_panic] fn t() { println!("hi"); assert_eq!(1, 1); let _ = vec![1]; let _ = format!("{}", 1); }',
      'tests/helper.rs': '',
    });
    expect(
      rustFilesShareCargoTarget(await loadRustCargoTargets(dir), 'src/lib.rs', 'tests/helper.rs'),
    ).toBe(false);
  });

  it('keeps a library module whose path segment is named target', async () => {
    const dir = fixture({
      'Cargo.toml': PACKAGE,
      'src/lib.rs': 'mod target;',
      'src/target/mod.rs': '',
      'tests/helper.rs': '',
    });
    const config = await loadRustCargoTargets(dir);
    expect(rustFilesShareCargoTarget(config, 'src/lib.rs', 'src/target/mod.rs')).toBe(true);
    expect(rustFilesShareCargoTarget(config, 'src/lib.rs', 'tests/helper.rs')).toBe(false);
  });

  it('keeps an explicit [lib] path under target/', async () => {
    const dir = fixture({
      'Cargo.toml': `${PACKAGE}[lib]\npath = "target/entry.rs"\n`,
      'target/entry.rs': '',
      'tests/helper.rs': '',
    });
    expect(
      rustFilesShareCargoTarget(
        await loadRustCargoTargets(dir),
        'target/entry.rs',
        'tests/helper.rs',
      ),
    ).toBe(false);
  });

  it.each([
    'include!("generated.rs");',
    'extern crate self as api;',
    '#[cfg_attr(feature="x", path="elsewhere.rs")] mod helper;',
    '#[custom_macro] mod helper;',
    'mod missing;',
    'mod broken {',
  ])('returns unknown for incomplete module evidence: %s', async (source) => {
    const dir = fixture({ 'Cargo.toml': PACKAGE, 'src/lib.rs': source, 'tests/helper.rs': '' });
    expect(
      rustFilesShareCargoTarget(await loadRustCargoTargets(dir), 'src/lib.rs', 'tests/helper.rs'),
    ).toBeUndefined();
  });

  it('ignores module-like text in strings and comments', async () => {
    const dir = fixture({
      'Cargo.toml': PACKAGE,
      'src/lib.rs': '// mod missing;\nconst S: &str = "mod absent;";',
      'tests/helper.rs': '',
    });
    expect(
      rustFilesShareCargoTarget(await loadRustCargoTargets(dir), 'src/lib.rs', 'tests/helper.rs'),
    ).toBe(false);
  });

  it('does not retain membership across changed source snapshots', async () => {
    const dir = fixture({ 'Cargo.toml': PACKAGE, 'src/lib.rs': '', 'tests/helper.rs': '' });
    expect(
      rustFilesShareCargoTarget(await loadRustCargoTargets(dir), 'src/lib.rs', 'tests/helper.rs'),
    ).toBe(false);
    fs.writeFileSync(path.join(dir, 'src/lib.rs'), '#[path="../tests/helper.rs"] mod helper;');
    expect(
      rustFilesShareCargoTarget(await loadRustCargoTargets(dir), 'src/lib.rs', 'tests/helper.rs'),
    ).toBe(true);
  });

  it('honors inherited workspace editions and package-local custom targets', async () => {
    const dir = fixture({
      'Cargo.toml':
        '[workspace]\nmembers=["crates/a", "crates/b"]\n[workspace.package]\nedition="2021"\n',
      'crates/a/Cargo.toml':
        '[package]\nname="a"\nedition.workspace=true\n[lib]\npath="library/entry.rs"\n',
      'crates/a/library/entry.rs': '',
      'crates/a/tests/helper.rs': '',
      'crates/b/Cargo.toml': PACKAGE,
      'crates/b/src/lib.rs': '',
    });
    const config = await loadRustCargoTargets(dir);
    expect(
      rustFilesShareCargoTarget(config, 'crates/a/library/entry.rs', 'crates/a/tests/helper.rs'),
    ).toBe(false);
    expect(
      rustFilesShareCargoTarget(config, 'crates/a/library/entry.rs', 'crates/b/src/lib.rs'),
    ).toBe(false);
  });

  it('a disabled integration target can still be a library module', async () => {
    const dir = fixture({
      'Cargo.toml': `${PACKAGE}autotests=false\n`,
      'src/lib.rs': '#[path="../tests/helper.rs"] mod helper;',
      'tests/helper.rs': '',
    });
    expect(
      rustFilesShareCargoTarget(await loadRustCargoTargets(dir), 'src/lib.rs', 'tests/helper.rs'),
    ).toBe(true);
    fs.writeFileSync(path.join(dir, 'src/lib.rs'), '');
    expect(
      rustFilesShareCargoTarget(await loadRustCargoTargets(dir), 'src/lib.rs', 'tests/helper.rs'),
    ).toBeUndefined();
  });

  it('inspects external modules and expansion uncertainty in function bodies', async () => {
    const dir = fixture({
      'Cargo.toml': PACKAGE,
      'src/lib.rs': 'fn local() { #[path="../tests/helper.rs"] mod helper; }',
      'tests/helper.rs': '',
    });
    expect(
      rustFilesShareCargoTarget(await loadRustCargoTargets(dir), 'src/lib.rs', 'tests/helper.rs'),
    ).toBe(true);
    fs.writeFileSync(path.join(dir, 'src/lib.rs'), 'fn local() { include!("generated.rs"); }');
    expect(
      rustFilesShareCargoTarget(await loadRustCargoTargets(dir), 'src/lib.rs', 'tests/helper.rs'),
    ).toBeUndefined();
  });

  it('uses the safe parser for sources exceeding the native Windows string limit', async () => {
    const dir = fixture({
      'Cargo.toml': PACKAGE,
      'src/lib.rs': `// ${'x'.repeat(40_000)}\nmod helper;`,
      'src/helper.rs': '',
      'tests/helper.rs': '',
    });
    const config = await loadRustCargoTargets(dir);
    expect(rustFilesShareCargoTarget(config, 'src/lib.rs', 'src/helper.rs')).toBe(true);
    expect(rustFilesShareCargoTarget(config, 'src/lib.rs', 'tests/helper.rs')).toBe(false);
  });

  it('does not read through a module symlink outside the repository', async () => {
    const outside = fixture({ 'helper.rs': 'pub fn helper() {}' });
    const dir = fixture({
      'Cargo.toml': PACKAGE,
      'src/lib.rs': 'mod helper;',
      'tests/helper.rs': '',
    });
    fs.symlinkSync(path.join(outside, 'helper.rs'), path.join(dir, 'src/helper.rs'));
    expect(
      rustFilesShareCargoTarget(await loadRustCargoTargets(dir), 'src/lib.rs', 'tests/helper.rs'),
    ).toBeUndefined();
  });

  it('discards membership when a checked source is replaced before the read', async () => {
    const dir = fixture({ 'Cargo.toml': PACKAGE, 'src/lib.rs': '', 'tests/helper.rs': '' });
    const source = path.join(dir, 'src/lib.rs');
    const originalStat = fs.statSync(source);
    let replaced = false;
    const replace = (stat: fs.Stats) => {
      if (!replaced && stat.dev === originalStat.dev && stat.ino === originalStat.ino) {
        replaced = true;
        fs.renameSync(source, `${source}.old`);
        fs.writeFileSync(source, 'pub fn replacement() {}');
      }
    };
    // Exercise the same replacement against the old path-stat/read sequence
    // and the descriptor-based reader. Neither may accept the unchecked file.
    const pathStat = fs.promises.stat.bind(fs.promises);
    vi.spyOn(fs.promises, 'stat').mockImplementation(async (...args) => {
      const stat = await pathStat(...args);
      replace(stat as fs.Stats);
      return stat;
    });
    const descriptorStat = fs.fstatSync.bind(fs);
    vi.spyOn(fs, 'fstatSync').mockImplementation((...args) => {
      const stat = descriptorStat(...args);
      replace(stat as fs.Stats);
      return stat;
    });
    const config = await loadRustCargoTargets(dir);
    expect(replaced).toBe(true);
    expect(rustFilesShareCargoTarget(config, 'src/lib.rs', 'tests/helper.rs')).toBeUndefined();
  });

  it('admits unshadowed raw standard-library globs and macro prefixes', async () => {
    const dir = fixture({
      'Cargo.toml': PACKAGE,
      'src/main.rs': 'use r#std::*;\nfn f() { println!("hi"); r#std::println!("ok"); }\n',
      'tests/helper.rs': '',
    });
    const config = await loadRustCargoTargets(dir);
    expect(rustFilesShareCargoTarget(config, 'src/main.rs', 'tests/helper.rs')).toBe(false);
  });

  it('keeps shadowed raw standard-library globs unproven', async () => {
    const dir = fixture({
      'Cargo.toml': PACKAGE,
      'src/main.rs': 'use ext as r#std;\nuse r#std::*;\nfn f() { println!("hi"); }\n',
      'tests/helper.rs': '',
    });
    expect(
      rustFilesShareCargoTarget(await loadRustCargoTargets(dir), 'src/main.rs', 'tests/helper.rs'),
    ).toBeUndefined();
  });
});
