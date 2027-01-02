import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { extractRustWorkspaceLinks } from '../../../src/core/group/extractors/rust-workspace-extractor.js';
import { _captureLogger } from '../../../src/core/logger.js';

describe('RustWorkspaceExtractor', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-rust-ws-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function writeFile(relPath: string, content: string) {
    const absPath = path.join(tmpDir, relPath);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, content, 'utf-8');
  }

  it('discovers cross-crate imports from workspace dependencies', async () => {
    // Crate A: defines Expression
    await writeFile(
      'crate-a/Cargo.toml',
      `[package]\nname = "mathlex"\nversion = "0.1.0"\n\n[dependencies]\n`,
    );
    await writeFile('crate-a/src/lib.rs', 'pub struct Expression {}\npub struct Token {}\n');

    // Crate B: depends on A via workspace, imports Expression
    await writeFile(
      'crate-b/Cargo.toml',
      `[package]\nname = "thales"\nversion = "0.1.0"\n\n[dependencies]\nmathlex = { workspace = true }\n`,
    );
    await writeFile('crate-b/src/main.rs', 'use mathlex::Expression;\nfn eval(e: Expression) {}\n');

    const repos = {
      'parser/mathlex': 'mathlex',
      'engine/thales': 'thales',
    };
    const repoPaths = new Map([
      ['parser/mathlex', path.join(tmpDir, 'crate-a')],
      ['engine/thales', path.join(tmpDir, 'crate-b')],
    ]);

    const result = await extractRustWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0]).toEqual({
      from: 'parser/mathlex',
      to: 'engine/thales',
      type: 'custom',
      contract: 'mathlex::Expression',
      role: 'provider',
    });
  });

  it('handles hyphenated crate names (converted to underscores in use statements)', async () => {
    await writeFile(
      'units/Cargo.toml',
      `[package]\nname = "mathcore-units"\nversion = "0.1.0"\n\n[dependencies]\n`,
    );
    await writeFile('units/src/lib.rs', 'pub struct Unit {}\npub struct Dimension {}\n');

    await writeFile(
      'engine/Cargo.toml',
      `[package]\nname = "thales"\nversion = "0.1.0"\n\n[dependencies]\nmathcore-units = { workspace = true }\n`,
    );
    await writeFile(
      'engine/src/main.rs',
      'use mathcore_units::Unit;\nuse mathcore_units::Dimension;\n',
    );

    const repos = {
      'core/units': 'mathcore-units',
      'engine/thales': 'thales',
    };
    const repoPaths = new Map([
      ['core/units', path.join(tmpDir, 'units')],
      ['engine/thales', path.join(tmpDir, 'engine')],
    ]);

    const result = await extractRustWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(2);
    const contracts = result.links.map((l) => l.contract).sort();
    expect(contracts).toEqual(['mathcore-units::Dimension', 'mathcore-units::Unit']);
  });

  it('handles grouped imports (use crate::{Type1, Type2})', async () => {
    await writeFile(
      'lib/Cargo.toml',
      `[package]\nname = "shared"\nversion = "0.1.0"\n\n[dependencies]\n`,
    );
    await writeFile('lib/src/lib.rs', 'pub struct Foo {}\npub struct Bar {}\n');

    await writeFile(
      'app/Cargo.toml',
      `[package]\nname = "myapp"\nversion = "0.1.0"\n\n[dependencies]\nshared = { workspace = true }\n`,
    );
    await writeFile('app/src/main.rs', 'use shared::{Foo, Bar};\n');

    const repos = { lib: 'shared', app: 'myapp' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractRustWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(2);
    const contracts = result.links.map((l) => l.contract).sort();
    expect(contracts).toEqual(['shared::Bar', 'shared::Foo']);
  });

  it('ignores snake_case imports (functions/modules, not types)', async () => {
    await writeFile(
      'lib/Cargo.toml',
      `[package]\nname = "utils"\nversion = "0.1.0"\n\n[dependencies]\n`,
    );
    await writeFile('lib/src/lib.rs', 'pub fn helper() {}\npub struct Config {}\n');

    await writeFile(
      'app/Cargo.toml',
      `[package]\nname = "myapp"\nversion = "0.1.0"\n\n[dependencies]\nutils = { workspace = true }\n`,
    );
    await writeFile('app/src/main.rs', 'use utils::helper;\nuse utils::Config;\n');

    const repos = { lib: 'utils', app: 'myapp' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractRustWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('utils::Config');
  });

  it('skips repos without Cargo.toml', async () => {
    await writeFile('js-app/package.json', '{"name": "js-app"}');
    await writeFile('js-app/src/index.ts', 'export const x = 1;');

    const repos = { app: 'js-app' };
    const repoPaths = new Map([['app', path.join(tmpDir, 'js-app')]]);

    const result = await extractRustWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(0);
    expect(result.discoveredCrates.size).toBe(0);
  });

  it('deduplicates identical imports from multiple files', async () => {
    await writeFile(
      'lib/Cargo.toml',
      `[package]\nname = "shared"\nversion = "0.1.0"\n\n[dependencies]\n`,
    );
    await writeFile('lib/src/lib.rs', 'pub struct Config {}\n');

    await writeFile(
      'app/Cargo.toml',
      `[package]\nname = "myapp"\nversion = "0.1.0"\n\n[dependencies]\nshared = { workspace = true }\n`,
    );
    await writeFile('app/src/main.rs', 'use shared::Config;\n');
    await writeFile('app/src/other.rs', 'use shared::Config;\n');

    const repos = { lib: 'shared', app: 'myapp' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractRustWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
  });

  it('handles path dependencies alongside workspace deps', async () => {
    await writeFile(
      'lib/Cargo.toml',
      `[package]\nname = "mylib"\nversion = "0.1.0"\n\n[dependencies]\n`,
    );
    await writeFile('lib/src/lib.rs', 'pub trait Handler {}\n');

    await writeFile(
      'app/Cargo.toml',
      `[package]\nname = "myapp"\nversion = "0.1.0"\n\n[dependencies]\nmylib = { path = "../lib" }\n`,
    );
    await writeFile('app/src/main.rs', 'use mylib::Handler;\n');

    const repos = { lib: 'mylib', app: 'myapp' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractRustWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('mylib::Handler');
  });

  it('warns and skips duplicate crate names', async () => {
    await writeFile(
      'repo-a/Cargo.toml',
      `[package]\nname = "shared"\nversion = "0.1.0"\n\n[dependencies]\n`,
    );
    await writeFile('repo-a/src/lib.rs', 'pub struct Alpha {}\n');

    await writeFile(
      'repo-b/Cargo.toml',
      `[package]\nname = "shared"\nversion = "0.2.0"\n\n[dependencies]\n`,
    );
    await writeFile('repo-b/src/lib.rs', 'pub struct Beta {}\n');

    await writeFile(
      'consumer/Cargo.toml',
      `[package]\nname = "consumer"\nversion = "0.1.0"\n\n[dependencies]\nshared = { workspace = true }\n`,
    );
    await writeFile('consumer/src/main.rs', 'use shared::Alpha;\n');

    const repos = { a: 'shared-a', b: 'shared-b', consumer: 'consumer' };
    const repoPaths = new Map([
      ['a', path.join(tmpDir, 'repo-a')],
      ['b', path.join(tmpDir, 'repo-b')],
      ['consumer', path.join(tmpDir, 'consumer')],
    ]);

    const cap = _captureLogger();
    try {
      const result = await extractRustWorkspaceLinks(repos, repoPaths);

      expect(
        cap.records().some((r) => String(r.msg ?? '').includes('duplicate crate name "shared"')),
      ).toBe(true);
      expect(result.links).toHaveLength(1);
      expect(result.links[0].from).toBe('a');
    } finally {
      cap.restore();
    }
  });

  it('produces distinct contracts when two crates export same symbol name', async () => {
    await writeFile(
      'lib-a/Cargo.toml',
      `[package]\nname = "alpha"\nversion = "0.1.0"\n\n[dependencies]\n`,
    );
    await writeFile('lib-a/src/lib.rs', 'pub struct Config {}\n');

    await writeFile(
      'lib-b/Cargo.toml',
      `[package]\nname = "beta"\nversion = "0.1.0"\n\n[dependencies]\n`,
    );
    await writeFile('lib-b/src/lib.rs', 'pub struct Config {}\n');

    await writeFile(
      'app/Cargo.toml',
      `[package]\nname = "myapp"\nversion = "0.1.0"\n\n[dependencies]\nalpha = { workspace = true }\nbeta = { workspace = true }\n`,
    );
    await writeFile('app/src/main.rs', 'use alpha::Config;\nuse beta::Config;\n');

    const repos = { alpha: 'alpha', beta: 'beta', app: 'myapp' };
    const repoPaths = new Map([
      ['alpha', path.join(tmpDir, 'lib-a')],
      ['beta', path.join(tmpDir, 'lib-b')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractRustWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(2);
    const contracts = result.links.map((l) => l.contract).sort();
    expect(contracts).toEqual(['alpha::Config', 'beta::Config']);
  });

  it('respects .gitnexusignore patterns', async () => {
    await writeFile(
      'lib/Cargo.toml',
      `[package]\nname = "mylib"\nversion = "0.1.0"\n\n[dependencies]\n`,
    );
    await writeFile('lib/src/lib.rs', 'pub struct Real {}\n');
    await writeFile('lib/generated/gen.rs', 'pub struct Fake {}\n');
    await writeFile('lib/.gitnexusignore', 'generated/\n');

    await writeFile(
      'app/Cargo.toml',
      `[package]\nname = "myapp"\nversion = "0.1.0"\n\n[dependencies]\nmylib = { workspace = true }\n`,
    );
    await writeFile('app/src/main.rs', 'use mylib::Real;\n');
    await writeFile('app/generated/gen.rs', 'use mylib::Fake;\n');
    await writeFile('app/.gitnexusignore', 'generated/\n');

    const repos = { lib: 'mylib', app: 'myapp' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractRustWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('mylib::Real');
  });

  it('handles nested module imports (use crate::module::Type)', async () => {
    await writeFile(
      'lib/Cargo.toml',
      `[package]\nname = "shared"\nversion = "0.1.0"\n\n[dependencies]\n`,
    );
    await writeFile('lib/src/lib.rs', '');

    await writeFile(
      'app/Cargo.toml',
      `[package]\nname = "myapp"\nversion = "0.1.0"\n\n[dependencies]\nshared = { workspace = true }\n`,
    );
    await writeFile('app/src/main.rs', 'use shared::models::User;\nuse shared::auth::Token;\n');

    const repos = { lib: 'shared', app: 'myapp' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractRustWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(2);
    const contracts = result.links.map((l) => l.contract).sort();
    expect(contracts).toEqual(['shared::Token', 'shared::User']);
  });

  it.each([
    ['one line (control)', 'use shared::{Bar, Foo};\n', ['Bar', 'Foo']],
    ['wrapped by rustfmt', 'use shared::{\n    Bar,\n    Foo,\n};\n', ['Bar', 'Foo']],
    [
      'wrapped under a module path',
      'use shared::model::{\n    Bar,\n    Foo,\n};\n',
      ['Bar', 'Foo'],
    ],
    [
      'next to other declarations (control)',
      'use std::fmt;\nuse shared::Foo;\nuse shared::Bar;\n',
      ['Bar', 'Foo'],
    ],
    [
      'below an unfinished example in a block comment',
      '/*\nuse example::Thing\n*/\nuse shared::Foo;\n',
      ['Foo'],
    ],
    [
      'with comments inside the group',
      'use shared::{\n    Bar, // the bar; not the baz\n    /* and */ Foo,\n};\n',
      ['Bar', 'Foo'],
    ],
    [
      'with a nested block comment inside the group',
      'use shared::{Bar, /* outer /* inner; */ end */ Foo};\n',
      ['Bar', 'Foo'],
    ],
    [
      'with nested groups',
      'use shared::{\n model::{Foo as F, Bar},\n Repo,\n};\n',
      ['Bar', 'Foo', 'Repo'],
    ],
    [
      'with self below an enum',
      'use shared::{Color::{self as Hue, Red}, Other::{Blue}};',
      ['Blue', 'Color', 'Red'],
    ],
    [
      'after an unfinished indented import',
      'use other::{\n   Thing,\n   use shared::Foo;',
      ['Foo'],
    ],
    ['through a raw identifier', 'use shared::r#as::Foo as Other;', ['Foo']],
    ['on the same line as another import', 'use shared::Foo; use shared::Bar;', ['Bar', 'Foo']],
    ['through a module with a non-ASCII name', 'use shared::módulo::Foo;\n', ['Foo']],
    ['through a Unicode identifier ending in as', 'use shared::caféas::Foo as Local;\n', ['Foo']],
    [
      'without confusing a local module with a dependency',
      'mod shared { pub struct Local; }\nfn main() {\n use shared::Local;\n let _ = Local;\n}\n',
      [],
    ],
    [
      'after a macro argument containing a module item',
      'macro_rules! ignore_item { ($item:item) => {} }\nignore_item!(mod shared;);\nuse shared::Foo;',
      ['Foo'],
    ],
    [
      'after an uninvoked parenthesized macro definition',
      'macro_rules! make ( () => (mod shared;) );\nuse shared::Foo;',
      ['Foo'],
    ],
    [
      'after an exported macro definition with a bracketed body',
      '#[macro_export]\nmacro_rules! make [ () => (use shared::Hidden;) ];\n#[cfg(all())]\nuse shared::Foo;',
      ['Foo'],
    ],
    [
      'with an attributed local module after a macro definition',
      'macro_rules! make ( () => () );\n#[macro_use] mod shared;\nuse shared::Local;',
      [],
    ],
    [
      'after nested macro arguments with comments and delimiters in strings',
      'tools::ignore! [nested!("]"), /* ] */ mod shared;];\nuse shared::Foo;',
      ['Foo'],
    ],
    [
      'outside a macro argument containing an import',
      'ignore! { use shared::Hidden; }\nuse shared::Foo;',
      ['Foo'],
    ],
    [
      'inside a negated block expression',
      'fn check() -> bool { return !{ use shared::Foo; Foo::ready() }; }',
      ['Foo'],
    ],
    [
      'with a real local module immediately after a macro',
      'ignore!(nested! { mod ignored; }); mod shared;\nuse shared::Local;',
      [],
    ],
    [
      'outside the scope of a local module',
      'mod example { mod shared { pub struct Local; }\n use shared::Local;\n}\nuse shared::Foo;',
      ['Foo'],
    ],
    [
      'inside a separate child module despite a crate-root module of the same name',
      'mod shared {}\nmod inner {\n use shared::Foo;\n}\nuse shared::Local;',
      ['Foo'],
    ],
    ['inside a one-line child module', 'mod shared {} mod inner { use shared::Foo; }', ['Foo']],
    [
      'outside a disabled inline module without exposing its imports',
      'mod shared {}\n#[cfg(any())] mod disabled {\n use shared::Hidden;\n}\nmod inner { use shared::Foo; }',
      ['Foo'],
    ],
    [
      'inside nested modules with local declarations before and after the imports',
      'mod outer {\n use shared::Local;\n mod shared {}\n pub mod inner {\n use shared::Foo;\n }\n}\nmod sibling {\n use shared::Bar;\n}',
      ['Bar', 'Foo'],
    ],
    [
      'inside an ordinary function block shadowed by a later module declaration',
      'mod inner {\n fn f() {\n use shared::Local;\n }\n mod shared {}\n}',
      [],
    ],
    [
      'under a cfg mutually exclusive with the local module',
      '#[cfg(test)]\nmod shared { pub struct Local; }\n#[cfg(not(test))]\nuse shared::Foo;\n#[cfg(test)]\nuse shared::Local;',
      ['Foo'],
    ],
    [
      'on the same line as cfg before a module with the opposite condition',
      '#[cfg(test)] use shared::Foo;\n#[cfg(not(test))] pub mod shared;',
      ['Foo'],
    ],
    [
      'beside a disabled module, excluding an always-disabled import',
      '#[cfg(any())] mod shared;\nuse shared::Foo;\n#[cfg(any())]\nuse shared::Hidden;',
      ['Foo'],
    ],
    [
      'unconditionally when the local module only exists for tests',
      '#[cfg(test)] mod shared { pub struct Foo; }\nuse shared::Foo;',
      ['Foo'],
    ],
    [
      'with a trivially true import guard and a conditional local module',
      '#[cfg(feature = "mock")] mod shared;\n#[cfg(all())] use shared::Foo;',
      ['Foo'],
    ],
    [
      'with a trivially true local module guard',
      '#[cfg(not(any()))] mod shared;\nuse shared::Local;',
      [],
    ],
    [
      'with complementary local module guards covering every build',
      '#[cfg(test)] mod shared;\n#[cfg(not(test))] mod shared;\nuse shared::Local;',
      [],
    ],
    [
      'inside a module whose guard also enables the local module',
      '#[cfg(test)] mod tests { #[cfg(test)] mod shared;\n use shared::Local; }',
      [],
    ],
    [
      'inside a nested module inheriting the guard on the local module',
      '#[cfg(test)] mod tests { mod nested { #[cfg(test)] mod shared;\n use shared::Local; } }',
      [],
    ],
    [
      'on non-Unix platforms with the API feature enabled',
      '#[cfg(unix)] mod shared;\n#[cfg(feature = "api")] use shared::Foo;',
      ['Foo'],
    ],
    [
      'when every build enabling the import enables the module',
      '#[cfg(unix)] mod shared;\n#[cfg(unix)] #[cfg(feature = "api")] use shared::Local;',
      [],
    ],
    [
      'when all import conditions include the module guard',
      '#[cfg(unix)] mod shared;\n#[cfg(all(unix, feature="api"))] use shared::Local;',
      [],
    ],
    [
      'when complementary local modules cover the import guard',
      '#[cfg(unix)] #[cfg(test)] mod shared;\n#[cfg(unix)] #[cfg(not(test))] mod shared;\n#[cfg(unix)] use shared::Local;',
      [],
    ],
    [
      'when complementary compound guards cover every build',
      '#[cfg(all(unix, test))] mod shared;\n#[cfg(not(all(unix, test)))] mod shared;\nuse shared::Local;',
      [],
    ],
    [
      'when cfg_attr disables a local module for a feature',
      '#[cfg_attr(feature="external", cfg(any()))] mod shared { pub struct Foo; }\nuse shared::Foo;\n#[cfg(not(feature="external"))] use shared::Local;',
      ['Foo'],
    ],
    [
      'when cfg_attr lists a disabling guard alongside an unrelated attribute',
      '#[cfg_attr(feature="external", allow(dead_code), cfg(any()))] mod shared;\nuse shared::Foo;',
      ['Foo'],
    ],
    [
      'when cfg_attr selects a nonconstant gate',
      '#[cfg_attr(feature="external", cfg(unix))] mod shared;\nuse shared::Foo;\n#[cfg(unix)] use shared::Local;\n#[cfg(not(feature="external"))] use shared::Hidden;',
      ['Foo'],
    ],
    [
      'when a negated cfg_attr leaves the module enabled for the import',
      '#[cfg_attr(not(feature="api"), cfg(any()))] mod shared;\n#[cfg(feature="api")] use shared::Local;',
      [],
    ],
    [
      'when an inactive cfg_attr leaves a local module unconditional',
      '#[cfg_attr(any(), cfg(any()))] mod shared;\nuse shared::Local;',
      [],
    ],
    [
      'when cfg_attr cannot remove a local module',
      '#[cfg_attr(test, allow(dead_code), cfg(all()))] mod shared;\nuse shared::Local;',
      [],
    ],
    [
      'when cfg_attr always disables an import',
      '#[cfg_attr(all(), cfg(any()))] use shared::Hidden;',
      [],
    ],
    [
      'when nested cfg_attr disables a local module and an import',
      '#[cfg_attr(all(), cfg_attr(all(), cfg(any())))] mod shared;\nuse shared::Foo;\n#[cfg_attr(all(), cfg_attr(not(any()), cfg(any())))] use shared::Hidden;',
      ['Foo'],
    ],
    [
      'when an inactive outer cfg_attr leaves the local module enabled',
      '#[cfg_attr(any(), cfg_attr(all(), cfg(any())))] mod shared;\nuse shared::Local;',
      [],
    ],
    [
      'when nested cfg_attr depends on an outer feature',
      '#[cfg_attr(feature="external", cfg_attr(all(), cfg(any())))] mod shared;\nuse shared::Foo;\n#[cfg(not(feature="external"))] use shared::Local;',
      ['Foo'],
    ],
    [
      'in debug builds outside tests',
      '#[cfg(test)] mod shared;\n#[cfg(debug_assertions)]\nuse shared::Local;',
      ['Local'],
    ],
    [
      'with opposite feature gates and an independent feature',
      '#[cfg(feature = "mock")]\n#[allow(unused)]\npub(crate) mod shared;\n#[cfg(not(feature="mock"))]\nuse shared::Foo;\n#[cfg(not(feature="other"))]\nuse shared::Local;',
      ['Foo', 'Local'],
    ],
    [
      'with equivalent raw and ordinary feature names and an unrelated raw feature',
      '#[cfg(feature = r#"mock"#)] mod shared;\n#[cfg(not(feature = "mock"))] use shared::Foo;\n#[cfg(not(feature = r##"other"##))] use shared::Local;\n#[cfg(feature = "mock")] use shared::Hidden;',
      ['Foo', 'Local'],
    ],
    [
      'with a plain raw feature name in the negated predicate',
      '#[cfg(feature = "mock")] mod shared;\n#[cfg(not(feature = r"mock"))]\nuse shared::Foo;',
      ['Foo'],
    ],
    [
      'between unfinished ones',
      'use other::{\n    Thing,\n\nuse shared::Foo;\nuse shared::{\n\nfn main() { let a = Foo::Ghost; }\n',
      ['Foo'],
    ],
    [
      'below a wrapped example in a block comment',
      '/* don\'t "copy:\nuse shared::{\n    Ghost,\n};\n*/\nuse shared::Foo;\n',
      ['Foo'],
    ],
    [
      'below a wrapped example in a string',
      'const CODE: &str = r#"\nuse shared::{\n    Ghost,\n};\n"#;\nuse shared::Foo;\n',
      ['Foo'],
    ],
    [
      'between quotes that are not strings',
      "const Q: [char; 2] = ['\"', '\\''];\nuse shared::Foo;\nfn f<'a>(s: &'a str) {}\nuse shared::Bar; // \"\n",
      ['Bar', 'Foo'],
    ],
  ])('links a use declaration %s', async (_name, source, symbols) => {
    await writeCrates(source);
    expect(await linkedContracts()).toEqual(symbols.map((s) => `shared::${s}`));
  });

  it.each([
    [
      'an unfinished use declaration with many comment marks',
      `use other::{\n    ${'//x'.repeat(16)}\n    a / b\n`,
    ],
    ['many unfinished use declarations', 'use other::{\n'.repeat(5000)],
  ])('recovers the next complete import after %s', async (_name, unfinished) => {
    await writeCrates(`${unfinished}\nuse shared::Foo;\n`);

    expect(await linkedContracts()).toEqual(['shared::Foo']);
  });

  async function writeCrates(source: string): Promise<void> {
    await writeFile('lib/Cargo.toml', '[package]\nname = "shared"\nversion = "0.1.0"\n');
    await writeFile(
      'app/Cargo.toml',
      '[package]\nname = "myapp"\nversion = "0.1.0"\n\n[dependencies]\nshared = { path = "../lib" }\n',
    );
    await writeFile('app/src/main.rs', source);
  }

  async function linkedContracts(): Promise<string[]> {
    const result = await extractRustWorkspaceLinks(
      { lib: 'shared', app: 'myapp' },
      new Map([
        ['lib', path.join(tmpDir, 'lib')],
        ['app', path.join(tmpDir, 'app')],
      ]),
    );
    return result.links.map((link) => link.contract).sort();
  }
});
