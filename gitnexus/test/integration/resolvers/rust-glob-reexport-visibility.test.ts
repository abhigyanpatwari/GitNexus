/**
 * Regression tests for Rust glob imports, re-exports, visibility and macro
 * scopes (#4391), on inline fixtures checked against rustc 1.100.1 locally.
 *
 * Each fixture is a Cargo project that was built and run with rustc: its `main`
 * prints which item every call reaches, and the rows below assert the CALLS,
 * USES and IMPORTS edges GitNexus persists for that same source, at both ends.
 * Nothing here invokes rustc or cargo.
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

const usesFrom = (result: PipelineResult, source: string): string[] =>
  getRelationships(result, 'USES')
    .filter((u) => u.source === source && u.targetLabel === 'Macro')
    .map((u) => `${u.sourceFilePath}:${u.source} -> ${u.targetFilePath}:${u.target}`)
    .sort();

const importsOf = (result: PipelineResult, file: string): string[] => [
  ...new Set(
    getRelationships(result, 'IMPORTS')
      .filter((r) => r.sourceFilePath === file)
      .map((r) => r.targetFilePath),
  ),
];

const G1A: Files = {
  'Cargo.toml': `[package]
name = "g1a"
version = "0.1.0"
edition = "2021"
`,
  'src/barrel.rs': `pub(crate) use crate::source::*;
`,
  'src/decoy.rs': `pub fn f() -> &'static str { "decoy::f" }
`,
  'src/main.rs': `mod barrel;
mod decoy;
mod source;
mod user;
fn main() {
    println!("{}", user::via_glob());
    println!("{}", user::via_named());
    println!("{}", decoy::f());
}
`,
  'src/source.rs': `pub fn f() -> &'static str { "source::f" }
`,
  'src/user.rs': `mod globbed {
    use crate::barrel::*;
    pub fn via_glob() -> &'static str { f() }
}
pub use globbed::via_glob;
pub fn via_named() -> &'static str {
    use crate::barrel::f;
    f()
}
`,
};
// NEGATIVE fixture: src/peek.rs is rustc's E0603.
const G1B_NEG: Files = {
  'Cargo.toml': `[package]
name = "g1b_neg"
version = "0.1.0"
edition = "2021"
`,
  'src/decoy.rs': `pub fn hidden_fn() -> &'static str { "decoy::hidden_fn" }
`,
  'src/hidden.rs': `pub mod child;
use crate::inner::*;
`,
  'src/hidden/child.rs': `use super::hidden_fn;
pub fn from_descendant() -> &'static str { hidden_fn() }
`,
  'src/inner.rs': `pub fn hidden_fn() -> &'static str { "inner::hidden_fn" }
`,
  'src/main.rs': `mod decoy;
mod hidden;
mod inner;
mod peek;
fn main() {
    println!("{}", hidden::child::from_descendant());
    println!("{}", decoy::hidden_fn());
}
`,
  'src/peek.rs': `use crate::hidden::hidden_fn;
pub fn outside() -> &'static str { hidden_fn() }
`,
};
const GR1: Files = {
  'Cargo.toml': `[package]
name = "r1"
version = "0.1.0"
edition = "2021"
`,
  'src/decoy.rs': `pub fn f() -> &'static str { "decoy::f" }
`,
  'src/m.rs': `pub mod child;
pub use crate::real::*;
#[allow(unused_imports)]
use crate::other::*;
`,
  'src/m/child.rs': `use crate::m::f;
pub fn c() -> &'static str { f() }
`,
  'src/main.rs': `mod decoy;
mod m;
mod other;
mod real;
fn main() {
    let a = m::child::c();
    println!("{} {} {}", a, decoy::f(), other::g());
}
`,
  'src/other.rs': `pub fn g() -> &'static str { "other::g" }
`,
  'src/real.rs': `pub fn f() -> &'static str { "real::f" }
`,
};
const GR2: Files = {
  'Cargo.toml': `[package]
name = "r2"
version = "0.1.0"
edition = "2021"
`,
  'src/barrel.rs': `#[allow(unused_imports)]
pub(crate) use crate::source::*;
pub fn f() -> &'static str { "barrel::f" }
`,
  'src/decoy.rs': `pub fn f() -> &'static str { "decoy::f" }
`,
  'src/main.rs': `mod barrel;
mod decoy;
mod source;
mod user;
fn main() {
    let a = user::u();
    println!("{} {} {}", a, decoy::f(), source::f());
}
`,
  'src/source.rs': `pub fn f() -> &'static str { "source::f" }
`,
  'src/user.rs': `use crate::barrel::*;
pub fn u() -> &'static str { f() }
`,
};
const GR3: Files = {
  'Cargo.toml': `[package]
name = "r3"
version = "0.1.0"
edition = "2021"
`,
  'src/a.rs': `pub mod b;
#[allow(unused_imports)]
use super::*;
pub fn x() -> &'static str { "a::x" }
`,
  'src/a/b.rs': `use super::*;
pub fn y() -> &'static str { x() }
`,
  'src/decoy.rs': `pub fn x() -> &'static str { "decoy::x" }
`,
  'src/main.rs': `mod a;
mod decoy;
fn x() -> &'static str { "root::x" }
fn main() {
    let r = a::b::y();
    println!("{} {} {}", r, decoy::x(), x());
}
`,
};
const G2: Files = {
  'Cargo.toml': `[package]
name = "g2"
version = "0.1.0"
edition = "2021"
`,
  'src/conv.rs': `#[allow(non_snake_case)]
pub fn Meters(_v: u32) -> &'static str { "conv::Meters" }
`,
  'src/decoy.rs': `#[allow(non_snake_case)]
pub fn Meters(_v: u32) -> &'static str { "decoy::Meters" }
`,
  'src/main.rs': `mod conv;
mod decoy;
mod shapes;
mod user;
fn main() {
    println!("{}", user::call());
    println!("{}", user::literal());
    println!("{}", decoy::Meters(0));
}
`,
  'src/shapes.rs': `pub struct Meters { pub v: u32 }
impl Meters {
    pub fn show(&self) -> &'static str { "shapes::Meters::show" }
}
`,
  'src/user.rs': `use crate::conv::*;
use crate::shapes::*;
pub fn call() -> &'static str { Meters(1) }
pub fn literal() -> &'static str { let m = Meters { v: 2 }; m.show() }
`,
};
// G2 with named imports: the fn and the braced struct bind one name in two namespaces.
const G2N: Files = {
  ...G2,
  'Cargo.toml': G2['Cargo.toml'].replace('"g2"', '"g2n"'),
  'src/user.rs': `use crate::conv::Meters;
use crate::shapes::Meters;
pub fn call() -> &'static str { Meters(1) }
pub fn literal() -> &'static str { let m = Meters { v: 2 }; m.show() }
`,
};
// G2 typing `m` by the associated fn's result, not by the fn `Meters`.
const G2V: Files = {
  ...G2,
  'Cargo.toml': G2['Cargo.toml'].replace('"g2"', '"g2v"'),
  'src/main.rs': `mod conv;
mod decoy;
mod shapes;
mod user;
fn main() {
    println!("{}", user::via_new());
    println!("{} {}", conv::Meters(1), decoy::Meters(0));
}
`,
  'src/shapes.rs': `pub struct Meters { pub v: u32 }
impl Meters {
    pub fn new(v: u32) -> Self { Meters { v } }
    pub fn show(&self) -> &'static str { "shapes::Meters::show" }
}
`,
  'src/user.rs': `use crate::conv::*;
use crate::shapes::*;
pub fn via_new() -> &'static str { let m = Meters::new(2); m.show() }
`,
};
// NEGATIVE fixture: `Meters(1)` is the fn, so `x.show()` is rustc's E0599.
const G2X_NEG: Files = {
  ...G2,
  'Cargo.toml': G2['Cargo.toml'].replace('"g2"', '"g2x"'),
  'src/main.rs': `mod conv;
mod decoy;
mod shapes;
mod user;
fn main() {
    println!("{}", user::value());
    println!("{}", decoy::Meters(0));
}
`,
  'src/user.rs': `use crate::conv::*;
use crate::shapes::*;
pub fn value() -> &'static str { let x = Meters(1); x.show() }
`,
};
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
const G4: Files = {
  'Cargo.toml': `[package]
name = "g4"
version = "0.1.0"
edition = "2021"
`,
  'src/decoy.rs': `pub fn shown() -> &'static str { "decoy::shown" }
`,
  'src/host.rs': `mod inner {
    #[allow(dead_code)]
    fn hidden() -> &'static str { "host::inner::hidden" }
    pub fn shown() -> &'static str { "host::inner::shown" }
    pub mod kid;
}
mod sib {
    use super::inner::*;
    use crate::visible::*;
    pub fn from_sibling() -> &'static str { hidden() }
    pub fn sib_shown() -> &'static str { shown() }
}
use crate::visible::*;
use inner::*;
pub use sib::{from_sibling, sib_shown};
pub fn from_parent() -> &'static str { shown() }
pub fn parent_hidden() -> &'static str { hidden() }
pub fn from_file_child() -> &'static str { inner::kid::kid_call() }
`,
  'src/host/inner/kid.rs': `use super::*;
pub fn kid_call() -> &'static str { hidden() }
`,
  'src/main.rs': `mod decoy;
mod host;
mod visible;
fn main() {
    let r = [host::from_sibling(), host::sib_shown(), host::from_parent(), host::parent_hidden(), host::from_file_child(), decoy::shown()];
    println!("{:?}", r);
}
`,
  'src/visible.rs': `pub fn hidden() -> &'static str { "visible::hidden" }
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
const G6: Files = {
  'Cargo.toml': `[package]
name = "g6"
version = "0.1.0"
edition = "2021"
`,
  'src/conv.rs': `#[allow(non_snake_case)]
pub fn Meters(v: u32) -> u32 { v }
`,
  'src/decoy.rs': `pub struct Meters;
impl Meters {
    pub fn new(_v: u32) -> Self { Meters }
    pub fn show(&self) -> &'static str { "decoy::Meters::show" }
}
`,
  'src/main.rs': `mod conv;
mod decoy;
mod shapes;
mod user;
fn main() {
    println!("{}", user::via_type());
    println!("{} {}", conv::Meters(3), decoy::Meters::new(0).show());
}
`,
  'src/shapes.rs': `pub struct Meters(pub u32);
impl Meters {
    pub fn new(v: u32) -> Self { Meters(v) }
    pub fn show(&self) -> &'static str { "shapes::Meters::show" }
}
`,
  'src/user.rs': `use crate::conv::*;
use crate::shapes::*;
pub fn via_type() -> &'static str {
    let m: Meters = Meters::new(1);
    m.show()
}
`,
};
// G6 through a named import, no glob: decoy::Meters still declares `new` and `show`.
const G6N: Files = {
  ...G6,
  'Cargo.toml': G6['Cargo.toml'].replace('"g6"', '"g6n"'),
  'src/user.rs': `use crate::shapes::Meters;
pub fn via_type() -> &'static str {
    let m: Meters = Meters::new(1);
    m.show()
}
`,
};
const G7: Files = {
  'Cargo.toml': `[package]
name = "g7"
version = "0.1.0"
edition = "2021"
`,
  'src/both.rs': `pub mod gear;
pub mod kid;
pub fn gear() -> &'static str { "both::gear" }
pub fn via_self() -> String {
    use self::gear;
    let f = gear();
    let m = gear::cog();
    format!("{} {}", f, m)
}
`,
  'src/both/gear.rs': `pub fn cog() -> &'static str { "both::gear::cog" }
`,
  'src/both/kid.rs': `use super::gear;
pub fn via_super() -> String {
    let f = gear();
    let m = gear::cog();
    format!("{} {}", f, m)
}
`,
  'src/decoy.rs': `pub fn gear() -> &'static str { "decoy::gear" }
pub fn cog() -> &'static str { "decoy::cog" }
`,
  'src/main.rs': `mod both;
mod decoy;
fn main() {
    println!("{}", both::kid::via_super());
    println!("{}", both::via_self());
    println!("{} {}", decoy::gear(), decoy::cog());
}
`,
};
const G7B: Files = {
  'Cargo.toml': `[package]
name = "g7b"
version = "0.1.0"
edition = "2021"
`,
  'src/both/gear.rs': `pub fn cog() -> &'static str { "both::gear::cog" }
`,
  'src/both/kid/mod.rs': `use super::gear;
pub fn via_super() -> String {
    let f = gear();
    let m = gear::cog();
    format!("{} {}", f, m)
}
`,
  'src/both/mod.rs': `pub mod gear;
pub mod kid;
pub fn gear() -> &'static str { "both::gear" }
pub fn via_self() -> String {
    use self::gear;
    let f = gear();
    let m = gear::cog();
    format!("{} {}", f, m)
}
`,
  'src/decoy.rs': `pub fn gear() -> &'static str { "decoy::gear" }
pub fn cog() -> &'static str { "decoy::cog" }
`,
  'src/main.rs': `mod both;
mod decoy;
fn main() {
    let r = [both::kid::via_super(), both::via_self(), decoy::gear().to_string(), decoy::cog().to_string()];
    println!("{:?}", r);
}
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
const G10: Files = {
  'Cargo.toml': `[package]
name = "g10"
version = "0.1.0"
edition = "2021"
`,
  'build.rs': `mod buildutil;
mod helper;
use self::buildutil::*;
fn main() {
    let own = make();
    let via_crate = helper::via_crate();
    let via_super = helper::via_super();
    println!("cargo:warning=build {} {} {}", own, via_crate, via_super);
}
`,
  'buildutil.rs': `pub fn make() -> &'static str { "buildutil::make" }
`,
  'helper.rs': `pub fn via_crate() -> &'static str {
    use crate::buildutil::*;
    make()
}
pub fn via_super() -> &'static str {
    use super::buildutil::*;
    make()
}
`,
  'src/decoy.rs': `pub fn make() -> &'static str { "decoy::make" }
`,
  'src/main.rs': `mod decoy;
fn main() { println!("{}", decoy::make()); }
`,
};
const G11: Files = {
  'Cargo.toml': `[workspace]
members = ["liba", "app"]
resolver = "2"
`,
  'app/Cargo.toml': `[package]
name = "app"
version = "0.1.0"
edition = "2021"

[dependencies]
liba = { path = "../liba" }
`,
  'liba/Cargo.toml': `[package]
name = "liba"
version = "0.1.0"
edition = "2021"
`,
  'app/src/main.rs': `mod user;
mod visible;
fn main() {
    println!("{}", user::u());
    println!("{}", user::o());
    println!("{}", liba::use_internal());
}
`,
  'app/src/user.rs': `use crate::visible::*;
use liba::m::*;
pub fn u() -> &'static str { pick() }
pub fn o() -> &'static str { open() }
`,
  'app/src/visible.rs': `pub fn pick() -> &'static str { "app::visible::pick" }
`,
  'liba/src/lib.rs': `pub mod m;
pub fn use_internal() -> &'static str { m::pick() }
`,
  'liba/src/m.rs': `pub(crate) fn pick() -> &'static str { "liba::m::pick" }
pub fn open() -> &'static str { "liba::m::open" }
`,
};
const G12: Files = {
  'Cargo.toml': `[package]
name = "g12"
version = "0.1.0"
edition = "2021"

[lib]
path = "custom/lib.rs"
`,
  'custom/a.rs': `pub mod inner;
pub mod kid;
pub fn outside() -> &'static str { crate::visible::pick() }
`,
  'custom/a/inner.rs': `pub(in crate::a) fn pick() -> &'static str { "a::inner::pick" }
`,
  'custom/a/kid.rs': `use super::inner::*;
pub fn from_kid() -> &'static str { pick() }
`,
  'custom/lib.rs': `pub mod a;
pub mod visible;
pub fn run() -> String {
    let k = a::kid::from_kid();
    let o = a::outside();
    format!("{} {}", k, o)
}
`,
  'custom/visible.rs': `pub fn pick() -> &'static str { "visible::pick" }
`,
  'src/main.rs': `fn main() { println!("{}", g12::run()); }
`,
};
const G13: Files = {
  'Cargo.toml': `[package]
name = "g13"
version = "0.1.0"
edition = "2021"
`,
  'src/a.rs': `#[macro_export]
macro_rules! shout { () => { "a::shout" }; }
pub fn same_file() -> &'static str { shout!() }
`,
  'src/decoy.rs': `#[allow(unused_macros)]
macro_rules! shout { () => { "decoy::shout" }; }
`,
  'src/main.rs': `mod a;
mod decoy;
mod user;
fn main() {
    println!("{}", user::via_root_glob());
    println!("{}", user::via_path());
    println!("{}", user::via_named());
    println!("{}", a::same_file());
}
`,
  'src/user.rs': `pub fn via_root_glob() -> &'static str {
    use crate::*;
    shout!()
}
pub fn via_path() -> &'static str { crate::shout!() }
pub fn via_named() -> &'static str {
    use crate::shout;
    shout!()
}
`,
};
const G13_NEG: Files = {
  'Cargo.toml': `[package]
name = "g13_neg"
version = "0.1.0"
edition = "2021"
`,
  'src/a.rs': `#[macro_export]
macro_rules! shout { () => { "a::shout" }; }
`,
  'src/decoy.rs': `#[allow(unused_macros)]
macro_rules! shout { () => { "decoy::shout" }; }
`,
  'src/main.rs': `mod a;
mod decoy;
mod user;
fn main() {
    println!("{}", user::via_root_glob());
    println!("{}", user::via_path());
    println!("{}", user::via_named());
}
`,
  'src/user.rs': `pub fn via_module_glob() -> &'static str {
    use crate::a::*;
    shout!()
}
pub fn via_module_path() -> &'static str { crate::a::shout!() }
pub fn via_root_glob() -> &'static str { "" }
pub fn via_path() -> &'static str { "" }
pub fn via_named() -> &'static str { "" }
`,
};
const G16: Files = {
  'Cargo.toml': `[package]
name = "g16"
version = "0.1.0"
edition = "2021"
`,
  'src/decoy.rs': `#[allow(unused_macros)]
macro_rules! early { () => { "decoy::early" }; }
#[allow(unused_macros)]
macro_rules! loud { () => { "decoy::loud" }; }
`,
  'src/kid.rs': `pub fn k() -> &'static str { early!() }
pub fn l() -> &'static str { loud!() }
`,
  'src/macros.rs': `macro_rules! loud { () => { "macros::loud" }; }
`,
  'src/main.rs': `#[macro_use]
mod macros;
macro_rules! early { () => { "main::early" }; }
mod decoy;
mod kid;
fn main() {
    let a = kid::k();
    let b = kid::l();
    let c = local();
    println!("{} {} {}", a, b, c);
}
fn local() -> &'static str { early!() }
`,
};
const G16_NEG: Files = {
  'Cargo.toml': `[package]
name = "g16_neg"
version = "0.1.0"
edition = "2021"
`,
  'src/before.rs': `pub fn b() -> &'static str { early!() }
pub fn c() -> &'static str { loud!() }
`,
  'src/decoy.rs': `#[allow(unused_macros)]
macro_rules! early { () => { "decoy::early" }; }
#[allow(unused_macros)]
macro_rules! loud { () => { "decoy::loud" }; }
`,
  'src/macros.rs': `macro_rules! loud { () => { "macros::loud" }; }
`,
  'src/main.rs': `mod macros;
mod before;
macro_rules! early { () => { "main::early" }; }
mod decoy;
fn main() { println!("{} {}", before::b(), before::c()); }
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

const GLI: Files = {
  'Cargo.toml': `[package]
name = "lc_inline"
version = "0.1.0"
edition = "2021"
`,
  'src/decoy.rs': `pub fn pick() -> &'static str { "decoy::pick" }
pub fn hidden() -> &'static str { "decoy::hidden" }
`,
  'src/host_a.rs': `mod one {
    pub fn pick() -> &'static str { "host_a::one::pick" }
    #[allow(dead_code)]
    fn hidden() -> &'static str { "host_a::one::hidden" }
    pub mod deeper {
        use super::*;
        pub fn via_deeper() -> &'static str { hidden() }
    }
}
mod two {
    pub fn pick() -> &'static str { "host_a::two::pick" }
}
mod sib {
    use super::two::*;
    pub fn via_sibling() -> &'static str { pick() }
}
use one::*;
pub use deeper::via_deeper;
pub use sib::via_sibling;
pub fn via_bare() -> &'static str { pick() }
`,
  'src/host_b.rs': `#[allow(dead_code)]
mod one {
    pub fn pick() -> &'static str { "host_b::one::pick" }
}
mod two {
    pub fn pick() -> &'static str { "host_b::two::pick" }
}
use self::two::*;
pub fn via_self() -> &'static str { pick() }
`,
  'src/main.rs': `mod decoy;
mod host_a;
mod host_b;
fn main() {
    let r = [host_a::via_bare(), host_a::via_sibling(), host_a::via_deeper(), host_b::via_self(), decoy::pick(), decoy::hidden()];
    println!("{:?}", r);
}
`,
};
const GLC: Files = {
  'Cargo.toml': `[package]
name = "lc_cargo"
version = "0.1.0"
edition = "2021"
`,
  'src/impls/real.rs': `pub fn f() -> &'static str { "imp::f" }
`,
  'src/main.rs': `#[path = "impls/real.rs"]
mod imp;
mod other;
mod user;
mod util;
use util::*;
fn main() {
    let a = user::call();
    let b = helper();
    let c = other::f();
    println!("{} {} {}", a, b, c);
}
`,
  'src/other.rs': `pub fn f() -> &'static str { "other::f" }
`,
  'src/user.rs': `use crate::imp::f;
pub fn call() -> &'static str { f() }
`,
  'src/util.rs': `pub fn helper() -> &'static str { "util::helper" }
`,
};

// A1: `pub(crate) use crate::source::*` republishes source's items to the whole
// crate. rustc: via_glob and via_named both print "source::f".
describe.each(MODES)('Rust pub(crate) glob barrel (#4391) %s', (_label, withCargo) => {
  const result = useFixture('rust-crate-glob-barrel', inMode(G1A, withCargo));

  it.each(['via_glob', 'via_named'])('%s reaches source::f through the barrel', (source) => {
    expect(callsFrom(result(), source)).toEqual([`src/user.rs:${source} -> src/source.rs:f`]);
  });
});

// B4: a private `use crate::inner::*` is visible in `hidden` and its descendants.
// NEGATIVE fixture: rustc runs child.rs ("inner::hidden_fn") and rejects peek.rs
// with E0603 (function import `hidden_fn` is private).
describe.each(MODES)('Rust private glob import (#4391) %s', (_label, withCargo) => {
  const result = useFixture('rust-private-glob', inMode(G1B_NEG, withCargo));

  it('a descendant module names the item through the private glob', () => {
    expect(callsFrom(result(), 'from_descendant')).toEqual([
      'src/hidden/child.rs:from_descendant -> src/inner.rs:hidden_fn',
    ]);
  });

  it('a module outside it does not (E0603)', () => {
    expect(callsFrom(result(), 'outside')).toEqual([]);
  });
});

// A1/B4: a restricted glob brings in only what its own module does not shadow,
// and a named import follows one only to a file that declares the name.
// rustc: c prints "real::f", u "barrel::f", y "a::x".
describe.each(MODES)('Rust restricted glob shadowing (#4391) %s', (_label, withCargo) => {
  const results = {
    named: useFixture('rust-restricted-glob-named', inMode(GR1, withCargo)),
    own: useFixture('rust-restricted-glob-own-item', inMode(GR2, withCargo)),
    chain: useFixture('rust-restricted-glob-super-chain', inMode(GR3, withCargo)),
  };

  it.each([
    ['named', 'c', 'src/m/child.rs:c -> src/real.rs:f'],
    ['own', 'u', 'src/user.rs:u -> src/barrel.rs:f'],
    ['chain', 'y', 'src/a/b.rs:y -> src/a.rs:x'],
  ] as const)('%s: %s binds what rustc binds', (fixture, source, row) => {
    expect(callsFrom(results[fixture](), source)).toEqual([row]);
  });
});

// A2/C2: a braced struct names a type only, so a glob-imported fn of its name is
// no E0659, and named imports of both are no E0252. rustc (glob and named): call
// prints "conv::Meters", literal "shapes::Meters::show".
describe.each(MODES)('Rust braced struct beside a glob fn (#4391) %s', (_label, withCargo) => {
  const results = {
    glob: useFixture('rust-braced-struct-glob', inMode(G2, withCargo)),
    named: useFixture('rust-braced-struct-named', inMode(G2N, withCargo)),
    assoc: useFixture('rust-braced-struct-assoc', inMode(G2V, withCargo)),
    value: useFixture('rust-braced-struct-value', inMode(G2X_NEG, withCargo)),
  };

  it.each(['glob', 'named'] as const)(
    '%s: binds the call to the fn, the literal to the struct',
    (fixture) => {
      const result = results[fixture];
      expect(callsFrom(result(), 'call')).toEqual(['src/user.rs:call -> src/conv.rs:Meters']);
      expect(callsFrom(result(), 'literal')).toEqual([
        'src/user.rs:literal -> src/shapes.rs:Meters',
        'src/user.rs:literal -> src/shapes.rs:show',
      ]);
    },
  );

  it('types `Meters::new(2)` by the struct (rustc: "shapes::Meters::show")', () => {
    expect(callsFrom(results.assoc(), 'via_new')).toEqual([
      'src/user.rs:via_new -> src/shapes.rs:new',
      'src/user.rs:via_new -> src/shapes.rs:show',
    ]);
  });

  it('types `Meters(1)` by the fn, so no `show` (E0599)', () => {
    expect(callsFrom(results.value(), 'value')).toEqual([
      'src/user.rs:value -> src/conv.rs:Meters',
    ]);
  });
});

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

// A4/B1: an inline module's private item is not visible to its parent or its
// siblings, but is to its file child's `use super::*`. rustc: parent_hidden and
// from_sibling print "visible::hidden", from_file_child "host::inner::hidden".
describe.each(MODES)('Rust private item of an inline module (#4391) %s', (_label, withCargo) => {
  const result = useFixture('rust-inline-private', inMode(G4, withCargo));

  it.each([
    ['parent_hidden', 'src/host.rs:parent_hidden -> src/visible.rs:hidden'],
    ['from_sibling', 'src/host.rs:from_sibling -> src/visible.rs:hidden'],
    ['from_parent', 'src/host.rs:from_parent -> src/host.rs:shown'],
    ['sib_shown', 'src/host.rs:sib_shown -> src/host.rs:shown'],
    ['kid_call', 'src/host/inner/kid.rs:kid_call -> src/host.rs:hidden'],
  ])('%s binds what rustc binds', (source, row) => {
    expect(callsFrom(result(), source)).toEqual([row]);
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

// B2: a tuple struct beside a glob fn of its name is ambiguous only as a value;
// its type binding stands, and `Meters::new` names its associated fn, through the
// glob as through a named import. rustc (both): via_type prints "shapes::Meters::show".
describe.each(MODES)('Rust tuple struct type beside a glob fn (#4391) %s', (_label, withCargo) => {
  const results = {
    glob: useFixture('rust-tuple-struct-type', inMode(G6, withCargo)),
    named: useFixture('rust-tuple-struct-type-named', inMode(G6N, withCargo)),
  };

  it.each(['glob', 'named'] as const)(
    '%s: resolves the associated fn and the method',
    (fixture) => {
      expect(callsFrom(results[fixture](), 'via_type')).toEqual([
        'src/user.rs:via_type -> src/shapes.rs:new',
        'src/user.rs:via_type -> src/shapes.rs:show',
      ]);
    },
  );
});

// B3/C1: `use super::gear` and `use self::gear` bind the module and the fn of
// that name alike. rustc: both print "both::gear both::gear::cog".
describe.each(MODES)('Rust self/super homonym import (#4391) %s', (_label, withCargo) => {
  const layouts = {
    'a.rs': useFixture('rust-super-homonym', inMode(G7, withCargo)),
    'mod.rs': useFixture('rust-super-homonym-mod', inMode(G7B, withCargo)),
  };

  it.each([
    ['a.rs', 'via_super', 'src/both/kid.rs', 'src/both.rs'],
    ['a.rs', 'via_self', 'src/both.rs', 'src/both.rs'],
    ['mod.rs', 'via_super', 'src/both/kid/mod.rs', 'src/both/mod.rs'],
    ['mod.rs', 'via_self', 'src/both/mod.rs', 'src/both/mod.rs'],
  ] as const)('%s layout: %s binds both namespaces', (layout, source, from, parent) => {
    expect(callsFrom(layouts[layout](), source)).toEqual(
      [`${from}:${source} -> src/both/gear.rs:cog`, `${from}:${source} -> ${parent}:gear`].sort(),
    );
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

// B7: build.rs is a crate root; its `mod x;` files sit beside it. rustc (the
// build script's cargo:warning): "build buildutil::make" three times.
describe.each(MODES)('Rust build script crate root (#4391) %s', (_label, withCargo) => {
  const result = useFixture('rust-build-script', inMode(G10, withCargo));

  it.each([
    ['main', 'build.rs:main -> buildutil.rs:make'],
    ['via_crate', 'helper.rs:via_crate -> buildutil.rs:make'],
    ['via_super', 'helper.rs:via_super -> buildutil.rs:make'],
  ])('%s calls the build script module', (source, row) => {
    expect(callsFrom(result(), source).filter((r) => r.endsWith(':make'))).toEqual([row]);
  });
});

// A glob of an inline `mod` binds that module's own items, the private ones only
// inside it. rustc: ["host_a::one::pick", "host_a::two::pick",
// "host_a::one::hidden", "host_b::two::pick", "decoy::pick", "decoy::hidden"].
describe.each(MODES)('Rust glob of an inline module (#4391) %s', (_label, withCargo) => {
  const result = useFixture('rust-inline-glob', inMode(GLI, withCargo));

  it.each([
    ['via_bare', 'src/host_a.rs:via_bare -> src/host_a.rs:pick', 'host_a::one::pick'],
    ['via_sibling', 'src/host_a.rs:via_sibling -> src/host_a.rs:pick', 'host_a::two::pick'],
    ['via_deeper', 'src/host_a.rs:via_deeper -> src/host_a.rs:hidden', 'host_a::one::hidden'],
    ['via_self', 'src/host_b.rs:via_self -> src/host_b.rs:pick', 'host_b::two::pick'],
  ])('%s binds %s', (source, row, item) => {
    expect(callsFrom(result(), source)).toEqual([row]);
    // Two inline modules of one host declare `pick`: the edge names rustc's.
    const file = row.slice(row.indexOf(' -> ') + 4, row.lastIndexOf(':'));
    const line = (GLI[file] ?? '').split('\n').findIndex((text) => text.includes(`"${item}"`));
    const targets = getRelationships(result(), 'CALLS')
      .filter((c) => c.source === source)
      .map((c) => result().graph.getNode(c.rel.targetId)?.properties.startLine);
    expect(targets).toEqual([line]);
  });
});

// The Cargo loader reads past a glob whose in-crate target supplies no macro of
// a name the file invokes. Only Cargo knows `#[path] mod imp`; without it the
// call stays unbound. rustc: "imp::f util::helper other::f".
describe('Rust Cargo-only module beside a glob and println! (#4391)', () => {
  const result = useFixture('rust-cargo-glob-macro', GLC);

  it('call reaches the #[path] module', () => {
    expect(callsFrom(result(), 'call')).toEqual(['src/user.rs:call -> src/impls/real.rs:f']);
  });
});

// B8/C5: `pub(crate)` stops at its crate. rustc: u prints "app::visible::pick".
describe.each(MODES)('Rust pub(crate) across crates (#4391) %s', (_label, withCargo) => {
  const result = useFixture('rust-crate-visibility', inMode(G11, withCargo));

  it.each([
    ['u', 'app/src/user.rs:u -> app/src/visible.rs:pick'],
    ['o', 'app/src/user.rs:o -> liba/src/m.rs:open'],
    ['use_internal', 'liba/src/lib.rs:use_internal -> liba/src/m.rs:pick'],
  ])('%s binds what rustc binds', (source, row) => {
    expect(callsFrom(result(), source)).toEqual([row]);
  });
});

// B10: a crate rooted at custom/lib.rs reads `crate::a` as custom/a.rs.
// rustc: "a::inner::pick visible::pick".
describe.each(MODES)('Rust crate rooted outside src/ (#4391) %s', (_label, withCargo) => {
  const result = useFixture('rust-custom-root', inMode(G12, withCargo));

  it.each([
    ['from_kid', 'custom/a/kid.rs:from_kid -> custom/a/inner.rs:pick'],
    ['outside', 'custom/a.rs:outside -> custom/visible.rs:pick'],
  ])('%s binds what rustc binds', (source, row) => {
    expect(callsFrom(result(), source)).toEqual([row]);
  });
});

// C3: `#[macro_export]` makes a macro an item of the crate root (`crate::shout`,
// `use crate::*`), not of its module; a `macro_rules!` is also in textual scope
// after its definition, in the modules declared after it, and through
// `#[macro_use] mod`. rustc: g13 prints "a::shout" four times; g16 prints
// "main::early macros::loud main::early". NEGATIVE fixtures: G13_NEG is E0433
// (`crate::a::shout!`) and "cannot find macro" (`use crate::a::*`); G16_NEG is
// "cannot find macro" for a module declared before the definition and for a
// module without `#[macro_use]`.
describe.each(MODES)('Rust macro scopes (#4391) %s', (_label, withCargo) => {
  const results = {
    exported: useFixture('rust-macro-export', inMode(G13, withCargo)),
    exportedNeg: useFixture('rust-macro-export-neg', inMode(G13_NEG, withCargo)),
    textual: useFixture('rust-macro-textual', inMode(G16, withCargo)),
    textualNeg: useFixture('rust-macro-textual-neg', inMode(G16_NEG, withCargo)),
  };

  it.each([
    ['exported', 'via_root_glob', ['src/user.rs:via_root_glob -> src/a.rs:shout']],
    ['exported', 'via_path', ['src/user.rs:via_path -> src/a.rs:shout']],
    ['exported', 'via_named', ['src/user.rs:via_named -> src/a.rs:shout']],
    ['exported', 'same_file', ['src/a.rs:same_file -> src/a.rs:shout']],
    ['exportedNeg', 'via_module_glob', []],
    ['exportedNeg', 'via_module_path', []],
    ['textual', 'k', ['src/kid.rs:k -> src/main.rs:early']],
    ['textual', 'l', ['src/kid.rs:l -> src/macros.rs:loud']],
    ['textual', 'local', ['src/main.rs:local -> src/main.rs:early']],
    ['textualNeg', 'b', []],
    ['textualNeg', 'c', []],
  ] as const)('%s: %s uses what rustc expands', (fixture, source, rows) => {
    expect(usesFrom(results[fixture](), source)).toEqual(rows);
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
