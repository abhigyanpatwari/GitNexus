/**
 * Rust glob imports, re-exports and visibility, checked against rustc (#4391).
 *
 * Each fixture is a Cargo project built and run with rustc 1.100: its `main`
 * prints which item every call reaches, and the rows below assert the CALLS
 * and IMPORTS edges GitNexus persists for that same source, at both ends.
 * A NEGATIVE fixture does not compile; its comment names rustc's error. Calls
 * inside `println!`/`format!` are token trees GitNexus does not parse, so every
 * asserted call sits outside a macro.
 */
import { describe, it, expect } from 'vitest';
import { getRelationships, useFixture, type PipelineResult } from './helpers.js';

type Files = Record<string, string>;

const MODES = [
  ['with Cargo metadata', true],
  ['from the file layout alone', false],
] as const;

/** Without its manifests GitNexus reads the crate from the file layout alone. */
const inMode = (files: Files, withCargo: boolean): Files =>
  withCargo
    ? files
    : Object.fromEntries(Object.entries(files).filter(([file]) => !file.endsWith('Cargo.toml')));

const callsFrom = (result: PipelineResult, source: string): string[] =>
  getRelationships(result, 'CALLS')
    .filter((c) => c.source === source)
    .map((c) => `${c.sourceFilePath}:${c.source} -> ${c.targetFilePath}:${c.target}`)
    .sort();

const importsOf = (result: PipelineResult, file: string): string[] => [
  ...new Set(
    getRelationships(result, 'IMPORTS')
      .filter((r) => r.sourceFilePath === file)
      .map((r) => r.targetFilePath),
  ),
];

const G3: Files = {
  'Cargo.toml': `[package]
name = "g3"
version = "0.1.0"
edition = "2021"
`,
  'src/barrel.rs': `pub use crate::real::f;
#[allow(dead_code)]
mod nested {
    pub fn f() -> &'static str { "barrel::nested::f" }
}
`,
  'src/decoy.rs': `pub fn f() -> &'static str { "decoy::f" }
pub fn g() -> &'static str { "decoy::g" }
`,
  'src/globbarrel.rs': `pub use crate::real::*;
#[allow(dead_code)]
mod nested {
    pub fn g() -> &'static str { "globbarrel::nested::g" }
}
`,
  'src/main.rs': `mod barrel;
mod decoy;
mod globbarrel;
mod real;
mod user;
fn main() {
    println!("{}", user::via_named_reexport());
    println!("{}", user::via_glob_reexport());
    println!("{}", decoy::f());
    println!("{}", decoy::g());
}
`,
  'src/real.rs': `pub fn f() -> &'static str { "real::f" }
pub fn g() -> &'static str { "real::g" }
`,
  'src/user.rs': `mod a {
    use crate::barrel::*;
    pub fn via_named_reexport() -> &'static str { f() }
}
mod b {
    use crate::globbarrel::*;
    pub fn via_glob_reexport() -> &'static str { g() }
}
pub use a::via_named_reexport;
pub use b::via_glob_reexport;
`,
};
const G5: Files = {
  'Cargo.toml': `[package]
name = "g5"
version = "0.1.0"
`,
  'src/a/b/c.rs': `pub(in a::b) fn pick() -> &'static str { "a::b::c::pick" }
`,
  'src/a/b/d.rs': `use a::b::c::*;
pub fn inside() -> &'static str { pick() }
`,
  'src/a/b/mod.rs': `pub mod c;
pub mod d;
`,
  'src/a/mod.rs': `pub mod b;
`,
  'src/main.rs': `mod a;
mod outside;
mod visible;
fn main() {
    println!("{}", a::b::d::inside());
    println!("{}", outside::outside());
}
`,
  'src/outside.rs': `use a::b::c::*;
use visible::*;
pub fn outside() -> &'static str { pick() }
`,
  'src/visible.rs': `pub fn pick() -> &'static str { "visible::pick" }
`,
};
const G8: Files = {
  'Cargo.toml': `[package]
name = "g8"
version = "0.1.0"
edition = "2021"
`,
  'src/main.rs': `mod r#type;
mod visible;
fn main() {
    println!("{}", r#type::sib::via_raw());
    println!("{}", r#type::outside());
}
`,
  'src/type.rs': `pub mod inner;
pub mod sib;
pub fn outside() -> &'static str { crate::visible::pick() }
`,
  'src/type/inner.rs': `pub(in crate::r#type) fn pick() -> &'static str { "type::inner::pick" }
`,
  'src/type/sib.rs': `use super::inner::*;
pub fn via_raw() -> &'static str { pick() }
`,
  'src/visible.rs': `pub fn pick() -> &'static str { "visible::pick" }
`,
};
const G14: Files = {
  'Cargo.toml': `[package]
name = "g14"
version = "0.1.0"
edition = "2021"
`,
  'src/main.rs': `mod secret;
mod user;
fn main() { println!("{}", user::u()); }
`,
  'src/secret.rs': `#[allow(dead_code)]
fn helper() -> u32 { 1 }
`,
  'src/user.rs': `#[allow(unused_imports)]
use crate::secret::*;
pub fn u() -> &'static str { "user::u" }
`,
};

// A3/B9: a root-level `pub use` names the module's item even when an inline
// module declares a homonym. rustc: "real::f" and "real::g".
describe.each(MODES)('Rust re-export beside an inline homonym (#4391) %s', (_label, withCargo) => {
  const result = useFixture('rust-reexport-inline-homonym', inMode(G3, withCargo));

  it.each([
    ['via_named_reexport', 'src/real.rs:f'],
    ['via_glob_reexport', 'src/real.rs:g'],
  ])('%s binds %s through the barrel', (source, target) => {
    expect(callsFrom(result(), source)).toEqual([`src/user.rs:${source} -> ${target}`]);
  });

  it('imports both barrels', () => {
    expect(importsOf(result(), 'src/user.rs')).toEqual(
      expect.arrayContaining(['src/barrel.rs', 'src/globbarrel.rs']),
    );
  });
});

// A5: Cargo's default edition is 2015, where `pub(in a::b)` is crate-relative.
// rustc: inside prints "a::b::c::pick", outside "visible::pick".
describe.each(MODES)('Rust 2015 pub(in path) visibility (#4391) %s', (_label, withCargo) => {
  const result = useFixture('rust-2015-pub-in', inMode(G5, withCargo));

  it.each([
    ['inside', 'src/a/b/d.rs:inside -> src/a/b/c.rs:pick'],
    ['outside', 'src/outside.rs:outside -> src/visible.rs:pick'],
  ])('%s binds what rustc binds', (source, row) => {
    expect(callsFrom(result(), source)).toEqual([row]);
  });
});

// B5: `pub(in crate::r#type)` names the module whose files live in `type/`.
// rustc: via_raw prints "type::inner::pick", outside "visible::pick".
describe.each(MODES)('Rust raw identifier in a visibility path (#4391) %s', (_label, withCargo) => {
  const result = useFixture('rust-raw-visibility', inMode(G8, withCargo));

  it.each([
    ['via_raw', 'src/type/sib.rs:via_raw -> src/type/inner.rs:pick'],
    ['outside', 'src/type.rs:outside -> src/visible.rs:pick'],
  ])('%s binds what rustc binds', (source, row) => {
    expect(callsFrom(result(), source)).toEqual([row]);
  });
});

// C4: a glob that brings in no visible item still imports its module; rustc
// resolves `use crate::secret::*` (warning: unused import) and runs.
describe.each(MODES)('Rust glob of only invisible items (#4391) %s', (_label, withCargo) => {
  const result = useFixture('rust-invisible-glob', inMode(G14, withCargo));

  it('keeps the file-level import', () => {
    expect(importsOf(result(), 'src/user.rs')).toContain('src/secret.rs');
  });
});
