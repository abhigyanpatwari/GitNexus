/**
 * Rust glob, visibility, and macro regressions (#4391). These projects were
 * checked against rustc 1.100.1 locally. Each row asserts all graph targets
 * of the indicated relationship kind from a specific source ID.
 */
import { compareCodeUnits } from '../../../../src/lib/utils.js';
import {
  after,
  before,
  describe,
  expect,
  it,
  mock,
  useFixture,
  type PipelineResult,
} from '../../support/fixtures.js';
import { isRustCargoTargetConfig } from '../../../../dist/core/ingestion/languages/rust/cargo-targets.js';
import { rustScopeResolver } from '../../../../dist/core/ingestion/languages/rust/scope-resolver.js';

type Files = Record<string, string>;
type Mode = 'cargo' | 'layout' | 'fallback';

const MODES = [
  ['with Cargo metadata', 'cargo'],
  ['from the file layout alone', 'layout'],
] as const;
const cargoLoader = mock.method(rustScopeResolver, 'loadResolutionConfig');
after(() => cargoLoader.mock.restore());

function useRustFixture(prefix: string, files: Files, mode: Mode) {
  const sources =
    mode === 'layout'
      ? Object.fromEntries(Object.entries(files).filter(([file]) => !file.endsWith('Cargo.toml')))
      : files;
  const result = useFixture(prefix, sources);
  before(async () => {
    const index = cargoLoader.mock.calls.findIndex(
      (call) => call.arguments[0] === result().repoPath,
    );
    expect(index, prefix + ' did not run the Rust target loader').toBeGreaterThanOrEqual(0);
    const config = await cargoLoader.mock.calls[index]!.result;
    expect(isRustCargoTargetConfig(config), prefix + ' target model').toBe(mode === 'cargo');
  });
  return result;
}

function targets(result: PipelineResult, kind: 'CALLS' | 'USES' | 'IMPORTS', sourceId: string) {
  expect(result.graph.getNode(sourceId), sourceId).toBeDefined();
  const ids = new Set<string>();
  for (const edge of result.graph.iterRelationshipsByType(kind)) {
    if (edge.sourceId === sourceId) ids.add(edge.targetId);
  }
  return [...ids].sort(compareCodeUnits);
}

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
describe.each(MODES)('Rust pub(crate) glob barrel (#4391) %s', (_label, mode) => {
  const result = useRustFixture('rust-crate-glob-barrel', G1A, mode);

  it.each([
    ['Function:src/user.rs:globbed.via_glob', ['Function:src/source.rs:f']],
    ['Function:src/user.rs:via_named', ['Function:src/source.rs:f']],
  ] as const)('%s binds the expected targets', (source, expected) => {
    expect(targets(result(), 'CALLS', source)).toEqual(expected);
  });
});

// B4: a private `use crate::inner::*` is visible in `hidden` and its descendants.
// NEGATIVE fixture: rustc runs child.rs ("inner::hidden_fn") and rejects peek.rs
// with E0603 (function import `hidden_fn` is private).
describe.each(MODES)('Rust private glob import (#4391) %s', (_label, mode) => {
  const result = useRustFixture('rust-private-glob', G1B_NEG, mode);

  it.each([
    ['Function:src/hidden/child.rs:from_descendant', ['Function:src/inner.rs:hidden_fn']],
    ['Function:src/peek.rs:outside', []],
  ] as const)('%s binds the expected targets', (source, expected) => {
    expect(targets(result(), 'CALLS', source)).toEqual(expected);
  });
});

// A1/B4: a restricted glob brings in only what its own module does not shadow,
// and a named import follows one only to a file that declares the name.
// rustc: c prints "real::f", u "barrel::f", y "a::x".
describe.each(MODES)('Rust restricted glob shadowing (#4391) %s', (_label, mode) => {
  const results = {
    named: useRustFixture('rust-restricted-glob-named', GR1, mode),
    own: useRustFixture('rust-restricted-glob-own-item', GR2, mode),
    chain: useRustFixture('rust-restricted-glob-super-chain', GR3, mode),
  };

  it.each([
    ['named', 'Function:src/m/child.rs:c', ['Function:src/real.rs:f']],
    ['own', 'Function:src/user.rs:u', ['Function:src/barrel.rs:f']],
    ['chain', 'Function:src/a/b.rs:y', ['Function:src/a.rs:x']],
  ] as const)('%s: %s binds the expected targets', (fixture, source, expected) => {
    expect(targets(results[fixture](), 'CALLS', source)).toEqual(expected);
  });
});

// A2/C2: a braced struct names a type only, so a glob-imported fn of its name is
// no E0659, and named imports of both are no E0252. rustc (glob and named): call
// prints "conv::Meters", literal "shapes::Meters::show".
describe.each(MODES)('Rust braced struct beside a glob fn (#4391) %s', (_label, mode) => {
  const results = {
    glob: useRustFixture('rust-braced-struct-glob', G2, mode),
    named: useRustFixture('rust-braced-struct-named', G2N, mode),
    assoc: useRustFixture('rust-braced-struct-assoc', G2V, mode),
    value: useRustFixture('rust-braced-struct-value', G2X_NEG, mode),
  };

  it.each([
    ['glob', 'Function:src/user.rs:call', ['Function:src/conv.rs:Meters']],
    [
      'glob',
      'Function:src/user.rs:literal',
      ['Function:src/shapes.rs:Meters.show#0', 'Struct:src/shapes.rs:Meters'],
    ],
    ['named', 'Function:src/user.rs:call', ['Function:src/conv.rs:Meters']],
    [
      'named',
      'Function:src/user.rs:literal',
      ['Function:src/shapes.rs:Meters.show#0', 'Struct:src/shapes.rs:Meters'],
    ],
    [
      'assoc',
      'Function:src/user.rs:via_new',
      ['Function:src/shapes.rs:Meters.new#1', 'Function:src/shapes.rs:Meters.show#0'],
    ],
    ['value', 'Function:src/user.rs:value', ['Function:src/conv.rs:Meters']],
  ] as const)('%s: %s binds the expected targets', (fixture, source, expected) => {
    expect(targets(results[fixture](), 'CALLS', source)).toEqual(expected);
  });
});

// A3/B9: a root-level `pub use` names the module's item even when an inline
// module declares a homonym. rustc: "real::f" and "real::g".
describe.each(MODES)('Rust re-export beside an inline homonym (#4391) %s', (_label, mode) => {
  const result = useRustFixture('rust-reexport-inline-homonym', G3, mode);

  it.each([
    ['Function:src/user.rs:a.via_named_reexport', ['Function:src/real.rs:f']],
    ['Function:src/user.rs:b.via_glob_reexport', ['Function:src/real.rs:g']],
  ] as const)('%s binds the expected targets', (source, expected) => {
    expect(targets(result(), 'CALLS', source)).toEqual(expected);
  });

  it('imports both barrels', () => {
    expect(targets(result(), 'IMPORTS', 'File:src/user.rs')).toEqual([
      'File:src/barrel.rs',
      'File:src/globbarrel.rs',
    ]);
  });
});

// A4/B1: an inline module's private item is not visible to its parent or its
// siblings, but is to its file child's `use super::*`. rustc: parent_hidden and
// from_sibling print "visible::hidden", from_file_child "host::inner::hidden".
describe.each(MODES)('Rust private item of an inline module (#4391) %s', (_label, mode) => {
  const result = useRustFixture('rust-inline-private', G4, mode);

  it.each([
    ['Function:src/host.rs:parent_hidden', ['Function:src/visible.rs:hidden']],
    ['Function:src/host.rs:sib.from_sibling', ['Function:src/visible.rs:hidden']],
    ['Function:src/host.rs:from_parent', ['Function:src/host.rs:inner.shown']],
    ['Function:src/host.rs:sib.sib_shown', ['Function:src/host.rs:inner.shown']],
    ['Function:src/host/inner/kid.rs:kid_call', ['Function:src/host.rs:inner.hidden']],
  ] as const)('%s binds the expected targets', (source, expected) => {
    expect(targets(result(), 'CALLS', source)).toEqual(expected);
  });
});

// A5: Cargo's default edition is 2015, where `pub(in a::b)` is crate-relative.
// rustc: inside prints "a::b::c::pick", outside "visible::pick".
describe.each(MODES)('Rust 2015 pub(in path) visibility (#4391) %s', (_label, mode) => {
  const result = useRustFixture('rust-2015-pub-in', G5, mode);

  it.each([
    ['Function:src/a/b/d.rs:inside', ['Function:src/a/b/c.rs:pick']],
    ['Function:src/outside.rs:outside', ['Function:src/visible.rs:pick']],
  ] as const)('%s binds the expected targets', (source, expected) => {
    expect(targets(result(), 'CALLS', source)).toEqual(expected);
  });
});

// B2: a tuple struct beside a glob fn of its name is ambiguous only as a value;
// its type binding stands, and `Meters::new` names its associated fn, through the
// glob as through a named import. rustc (both): via_type prints "shapes::Meters::show".
describe.each(MODES)('Rust tuple struct type beside a glob fn (#4391) %s', (_label, mode) => {
  const results = {
    glob: useRustFixture('rust-tuple-struct-type', G6, mode),
    named: useRustFixture('rust-tuple-struct-type-named', G6N, mode),
  };

  it.each([
    [
      'glob',
      'Function:src/user.rs:via_type',
      ['Function:src/shapes.rs:Meters.new#1', 'Function:src/shapes.rs:Meters.show#0'],
    ],
    [
      'named',
      'Function:src/user.rs:via_type',
      ['Function:src/shapes.rs:Meters.new#1', 'Function:src/shapes.rs:Meters.show#0'],
    ],
  ] as const)('%s: %s binds the expected targets', (fixture, source, expected) => {
    expect(targets(results[fixture](), 'CALLS', source)).toEqual(expected);
  });
});

// B3/C1: `use super::gear` and `use self::gear` bind the module and the fn of
// that name alike. rustc: both print "both::gear both::gear::cog".
describe.each(MODES)('Rust self/super homonym import (#4391) %s', (_label, mode) => {
  const results = {
    'a.rs': useRustFixture('rust-super-homonym', G7, mode),
    'mod.rs': useRustFixture('rust-super-homonym-mod', G7B, mode),
  };

  it.each([
    [
      'a.rs',
      'Function:src/both/kid.rs:via_super',
      ['Function:src/both.rs:gear', 'Function:src/both/gear.rs:cog'],
    ],
    [
      'a.rs',
      'Function:src/both.rs:via_self',
      ['Function:src/both.rs:gear', 'Function:src/both/gear.rs:cog'],
    ],
    [
      'mod.rs',
      'Function:src/both/kid/mod.rs:via_super',
      ['Function:src/both/gear.rs:cog', 'Function:src/both/mod.rs:gear'],
    ],
    [
      'mod.rs',
      'Function:src/both/mod.rs:via_self',
      ['Function:src/both/gear.rs:cog', 'Function:src/both/mod.rs:gear'],
    ],
  ] as const)('%s: %s binds the expected targets', (fixture, source, expected) => {
    expect(targets(results[fixture](), 'CALLS', source)).toEqual(expected);
  });
});

// B5: `pub(in crate::r#type)` names the module whose files live in `type/`.
// rustc: via_raw prints "type::inner::pick", outside "visible::pick".
describe.each(MODES)('Rust raw identifier in a visibility path (#4391) %s', (_label, mode) => {
  const result = useRustFixture('rust-raw-visibility', G8, mode);

  it.each([
    ['Function:src/type/sib.rs:via_raw', ['Function:src/type/inner.rs:pick']],
    ['Function:src/type.rs:outside', ['Function:src/visible.rs:pick']],
  ] as const)('%s binds the expected targets', (source, expected) => {
    expect(targets(result(), 'CALLS', source)).toEqual(expected);
  });
});

// B7: build.rs is a crate root; its `mod x;` files sit beside it. rustc (the
// build script's cargo:warning): "build buildutil::make" three times.
describe.each(MODES)('Rust build script crate root (#4391) %s', (_label, mode) => {
  const result = useRustFixture('rust-build-script', G10, mode);

  it.each([
    [
      'Function:build.rs:main',
      [
        'Function:buildutil.rs:make',
        'Function:helper.rs:via_crate',
        'Function:helper.rs:via_super',
      ],
    ],
    ['Function:helper.rs:via_crate', ['Function:buildutil.rs:make']],
    ['Function:helper.rs:via_super', ['Function:buildutil.rs:make']],
  ] as const)('%s binds the expected targets', (source, expected) => {
    expect(targets(result(), 'CALLS', source)).toEqual(expected);
  });
});

// A glob of an inline `mod` binds that module's own items, the private ones only
// inside it. rustc: ["host_a::one::pick", "host_a::two::pick",
// "host_a::one::hidden", "host_b::two::pick", "decoy::pick", "decoy::hidden"].
describe.each(MODES)('Rust glob of an inline module (#4391) %s', (_label, mode) => {
  const result = useRustFixture('rust-inline-glob', GLI, mode);

  it.each([
    ['Function:src/host_a.rs:via_bare', ['Function:src/host_a.rs:one.pick']],
    ['Function:src/host_a.rs:sib.via_sibling', ['Function:src/host_a.rs:two.pick']],
    ['Function:src/host_a.rs:one.deeper.via_deeper', ['Function:src/host_a.rs:one.hidden']],
    ['Function:src/host_b.rs:via_self', ['Function:src/host_b.rs:two.pick']],
  ] as const)('%s binds the expected targets', (source, expected) => {
    expect(targets(result(), 'CALLS', source)).toEqual(expected);
  });
});

// The Cargo loader reads past a glob whose in-crate target supplies no macro of
// a name the file invokes. Only Cargo knows `#[path] mod imp`; without it the
// call stays unbound. rustc: "imp::f util::helper other::f".
describe('Rust Cargo-only module beside a glob and println! (#4391)', () => {
  const result = useRustFixture('rust-cargo-glob-macro', GLC, 'cargo');

  it.each([['Function:src/user.rs:call', ['Function:src/impls/real.rs:f']]] as const)(
    '%s binds the expected targets',
    (source, expected) => {
      expect(targets(result(), 'CALLS', source)).toEqual(expected);
    },
  );
});

// B8/C5: `pub(crate)` stops at its crate. rustc: u prints "app::visible::pick".
describe.each(MODES)('Rust pub(crate) across crates (#4391) %s', (_label, mode) => {
  const result = useRustFixture('rust-crate-visibility', G11, mode);

  it.each([
    ['Function:app/src/user.rs:u', ['Function:app/src/visible.rs:pick']],
    ['Function:app/src/user.rs:o', ['Function:liba/src/m.rs:open']],
    ['Function:liba/src/lib.rs:use_internal', ['Function:liba/src/m.rs:pick']],
  ] as const)('%s binds the expected targets', (source, expected) => {
    expect(targets(result(), 'CALLS', source)).toEqual(expected);
  });
});

// B10: a crate rooted at custom/lib.rs reads `crate::a` as custom/a.rs.
// rustc: "a::inner::pick visible::pick".
describe.each(MODES)('Rust crate rooted outside src/ (#4391) %s', (_label, mode) => {
  const result = useRustFixture('rust-custom-root', G12, mode);

  it.each([
    ['Function:custom/a/kid.rs:from_kid', ['Function:custom/a/inner.rs:pick']],
    ['Function:custom/a.rs:outside', ['Function:custom/visible.rs:pick']],
  ] as const)('%s binds the expected targets', (source, expected) => {
    expect(targets(result(), 'CALLS', source)).toEqual(expected);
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
describe.each([
  ['with manifest and layout fallback', 'fallback'],
  ['without a manifest', 'layout'],
] as const)('Rust macro scopes (#4391) %s', (_label, mode) => {
  const results = {
    exported: useRustFixture('rust-macro-export', G13, mode),
    exportedNeg: useRustFixture('rust-macro-export-neg', G13_NEG, mode),
    textual: useRustFixture('rust-macro-textual', G16, mode),
    textualNeg: useRustFixture('rust-macro-textual-neg', G16_NEG, mode),
  };

  it.each([
    ['exported', 'Function:src/user.rs:via_root_glob', ['Macro:src/a.rs:shout']],
    ['exported', 'Function:src/user.rs:via_path', ['Macro:src/a.rs:shout']],
    ['exported', 'Function:src/user.rs:via_named', ['Macro:src/a.rs:shout']],
    ['exported', 'Function:src/a.rs:same_file', ['Macro:src/a.rs:shout']],
    ['exportedNeg', 'Function:src/user.rs:via_module_glob', []],
    ['exportedNeg', 'Function:src/user.rs:via_module_path', []],
    ['textual', 'Function:src/kid.rs:k', ['Macro:src/main.rs:early']],
    ['textual', 'Function:src/kid.rs:l', ['Macro:src/macros.rs:loud']],
    ['textual', 'Function:src/main.rs:local', ['Macro:src/main.rs:early']],
    ['textualNeg', 'Function:src/before.rs:b', []],
    ['textualNeg', 'Function:src/before.rs:c', []],
  ] as const)('%s: %s binds the expected targets', (fixture, source, expected) => {
    expect(targets(results[fixture](), 'USES', source)).toEqual(expected);
  });
});

describe.each([
  ['custom/root.rs', 'custom/root.rs', '#[macro_export]', true],
  ['custom/root.rs', 'custom/macros.rs', '#[macro_export]', true],
  ['src/main.rs', 'src/main.rs', '#[cfg_attr(all(), macro_export)]', true],
  ['src/main.rs', 'src/macros.rs', '#[cfg_attr(all(), macro_export)]', true],
  ['src/main.rs', 'src/macros.rs', '#[cfg_attr(any(), macro_export)]', false],
  ['src/main.rs', 'src/macros.rs', '#[cfg_attr(all(), cfg(any()), macro_export)]', false],
] as const)(
  'crate-qualified macro from %s defined in %s with %s',
  (root, definition, attr, visible) => {
    const macro = attr + '\nmacro_rules! chant { () => { 41 }; }';
    const files = {
      'Cargo.toml': `[package]\nname="macro_probe"\nversion="0.1.0"\nedition="2021"\n[[bin]]\nname="macro_probe"\npath="${root}"\n`,
      [definition]: macro,
      [root]: [
        definition === root ? macro : 'mod macros;',
        'fn probe() -> u8 { crate::chant!() }',
        'fn main() { println!("{}", probe()); }',
      ].join('\n'),
    };
    const result = useRustFixture('rust-crate-qualified-macro', files, 'fallback');
    it('binds only the exported macro', () => {
      expect(targets(result(), 'USES', `Function:${root}:probe`)).toEqual(
        visible ? [`Macro:${definition}:chant`] : [],
      );
    });
  },
);

// C4: a glob that brings in no visible item still imports its module; rustc
// resolves `use crate::secret::*` (warning: unused import) and runs.
describe.each(MODES)('Rust glob of only invisible items (#4391) %s', (_label, mode) => {
  const result = useRustFixture('rust-invisible-glob', G14, mode);

  it.each([['Function:src/user.rs:u', []]] as const)(
    '%s binds the expected targets',
    (source, expected) => {
      expect(targets(result(), 'CALLS', source)).toEqual(expected);
    },
  );

  it('keeps the file-level import', () => {
    expect(targets(result(), 'IMPORTS', 'File:src/user.rs')).toEqual(['File:src/secret.rs']);
  });
});

const QUALIFIED: Files = {
  'Cargo.toml': `[package]
name = "qualified"
version = "0.1.0"
edition = "2021"
`,
  'src/decoy.rs': `pub struct Token<T>(pub T);
impl<T> Token<T> { pub fn stamp() -> &'static str { "decoy::Token::stamp" } }
pub struct Dial;
impl Dial {
    pub fn stamp() -> &'static str { "decoy::Dial::stamp" }
    pub fn read(&self) -> &'static str { "decoy::Dial::read" }
}
`,
  'src/impls.rs': `use crate::shapes::Dial;
impl Dial {
    pub fn stamp() -> &'static str { "impls::Dial::stamp" }
    pub fn read(&self) -> &'static str { Self::stamp() }
}
`,
  'src/main.rs': `#![allow(dead_code)]
mod decoy;
mod impls;
mod shapes;
use shapes::{Dial, Token};
fn via_module() -> &'static str { shapes::Local::stamp() }
fn via_turbofish() -> &'static str { Token::<Option<u8>>::stamp() }
fn via_qualified_turbofish() -> &'static str { shapes::Token::<u8>::stamp() }
fn via_imported_impl() -> &'static str { Dial::stamp() }
fn via_receiver(dial: &Dial) -> &'static str { dial.read() }
fn main() {
    let calls = [via_module(), via_turbofish(), via_qualified_turbofish(), Token::<u8>::via_self(), via_imported_impl(), via_receiver(&Dial)];
    println!("{:?}", calls);
}
`,
  'src/shapes.rs': `pub struct Token<T>(pub T);
impl<T> Token<T> {
    pub fn stamp() -> &'static str { "shapes::Token::stamp" }
    pub fn via_self() -> &'static str {
        fn stamp() -> &'static str { "local::stamp" }
        Self::stamp()
    }
}
pub struct Dial;
pub struct Local;
impl Local { pub fn stamp() -> &'static str { "shapes::Local::stamp" } }
`,
};

describe.each(MODES)('Rust associated calls and their impl owners %s', (_label, mode) => {
  const result = useRustFixture('rust-qualified-impl-owner', QUALIFIED, mode);

  it.each([
    ['Function:src/main.rs:via_module', 'Function:src/shapes.rs:Local.stamp#0'],
    ['Function:src/main.rs:via_turbofish', 'Function:src/shapes.rs:Token.stamp#0'],
    ['Function:src/main.rs:via_qualified_turbofish', 'Function:src/shapes.rs:Token.stamp#0'],
    ['Function:src/shapes.rs:Token.via_self#0', 'Function:src/shapes.rs:Token.stamp#0'],
    ['Function:src/main.rs:via_imported_impl', 'Function:src/impls.rs:Dial.stamp#0'],
    ['Function:src/main.rs:via_receiver', 'Function:src/impls.rs:Dial.read#0'],
    ['Function:src/impls.rs:Dial.read#0', 'Function:src/impls.rs:Dial.stamp#0'],
  ])('%s reaches its implementation', (source, target) => {
    expect(targets(result(), 'CALLS', source)).toEqual([target]);
  });
});

const TYPE_BARREL: Files = {
  'Cargo.toml': `[package]
name = "i-type-barrel"
version = "0.1.0"
edition = "2021"
`,
  'src/accidental.rs': `pub struct Slot(pub u8);
impl Slot { pub fn reveal(&self) -> &'static str { "accidental/Slot::reveal" } }
`,
  'src/callable.rs': `pub fn Slot(_x: u8) -> &'static str { "callable/Slot" }
`,
  'src/facade.rs': `pub use crate::callable::*;
pub use crate::metal::*;
`,
  'src/main.rs': `#![allow(dead_code, unused_imports, ambiguous_glob_reexports, non_snake_case)]
mod metal;
mod callable;
mod accidental;
mod facade;
mod read;
fn main() {
    let v = metal::Slot(7);
    let s = read::witness_type_barrel(v);
    println!("{s}");
}
`,
  'src/metal.rs': `pub struct Slot(pub u8);
impl Slot { pub fn reveal(&self) -> &'static str { "metal/Slot::reveal" } }
`,
  'src/read.rs': `use crate::facade::*;
pub fn witness_type_barrel(v: Slot) -> &'static str { v.reveal() }
`,
};

describe.each(MODES)('Rust tuple constructor and public type re-export %s', (_label, mode) => {
  const result = useRustFixture('rust-tuple-type-barrel', TYPE_BARREL, mode);

  it('resolves the qualified constructor even beside a same-named function', () => {
    expect(targets(result(), 'CALLS', 'Function:src/main.rs:main')).toEqual([
      'Function:src/read.rs:witness_type_barrel',
      'Struct:src/metal.rs:Slot',
    ]);
  });

  it('resolves the receiver through the surviving type namespace', () => {
    expect(targets(result(), 'CALLS', 'Function:src/read.rs:witness_type_barrel')).toEqual([
      'Function:src/metal.rs:Slot.reveal#0',
    ]);
  });
});

const PRIVATE_TUPLE: Files = {
  'Cargo.toml': `[package]
name = "qualified-denied"
version = "0.1.0"
edition = "2021"
`,
  'src/callable.rs': `#[allow(non_snake_case)]
pub fn Slot(x: u8) -> u8 { x }
`,
  'src/main.rs': `mod callable;
mod metal;
fn denied() { let _ = metal::Slot(7); }
fn main() { denied(); }
`,
  'src/metal.rs': `pub struct Slot(u8);
`,
};

describe.each(MODES)('Rust inaccessible qualified constructor %s', (_label, mode) => {
  const result = useRustFixture('rust-private-qualified-tuple', PRIVATE_TUPLE, mode);
  it('refuses the private constructor and the unrelated function (E0603)', () => {
    expect(targets(result(), 'CALLS', 'Function:src/main.rs:denied')).toEqual([]);
  });
});

// rustc prints ["ink.draw", "pen.draw"]. The declared child inherits its parent's private import.
const BUILD_MODULE: Files = {
  'Cargo.toml': `[package]
name = "v-build-module"
version = "0.1.0"
edition = "2021"
`,
  'src/build/proof.rs': `use super::*;
pub fn child_build_mod() -> &'static str { draw() }
`,
  'src/build.rs': `pub mod proof;
use crate::ink::*;
`,
  'src/client.rs': `use crate::build::*;
use crate::pen::*;
pub fn peer_build_mod() -> &'static str { draw() }
`,
  'src/ink.rs': `pub fn draw() -> &'static str { "ink.draw" }
`,
  'src/main.rs': `mod build;
mod ink;
mod pen;
mod client;
fn main(){ let status = [build::proof::child_build_mod(),client::peer_build_mod()]; println!("{:?}",status); }
`,
  'src/pen.rs': `pub fn draw() -> &'static str { "pen.draw" }
`,
};

describe.each(MODES)('Rust source inside a declared build module %s', (_label, mode) => {
  const result = useRustFixture('rust-declared-build-module', BUILD_MODULE, mode);

  it('resolves the declared child, its imports and its peer', () => {
    expect(targets(result(), 'CALLS', 'Function:src/build/proof.rs:child_build_mod')).toEqual([
      'Function:src/ink.rs:draw',
    ]);
    expect(targets(result(), 'IMPORTS', 'File:src/build/proof.rs')).toEqual(['File:src/build.rs']);
    expect(targets(result(), 'IMPORTS', 'File:src/build.rs')).toEqual(['File:src/ink.rs']);
    expect(targets(result(), 'CALLS', 'Function:src/client.rs:peer_build_mod')).toEqual([
      'Function:src/pen.rs:draw',
    ]);
  });
});

// A path attribute resolves beside the containing file; the conventional module
// lives under its directory. Both modules declare a free function named marker.
const REMAPPED_MARKER: Files = {
  'Cargo.toml': `[package]
name="scan-module"
version="0.1.0"
edition="2021"
`,
  'src/build/cache/deep/output.rs': `pub fn value() {}`,
  'src/build/copied.rs': `pub fn value() {}`,
  'src/build/disabled.rs': `pub fn value() {}`,
  'src/build/moved.rs': `pub fn value() {}`,
  'src/build/proof.rs': `pub fn marker() -> &'static str { "src/build/proof.rs" }
`,
  'src/build.rs': `pub mod proof;
// mod copied;
#[path = "elsewhere.rs"] mod moved;
#[cfg(any())] mod disabled;
pub fn mapped_marker() -> &'static str { moved::marker() }
`,
  'src/elsewhere.rs': `pub fn marker() -> &'static str { "src/elsewhere.rs" }
`,
  'src/main.rs': `mod build;
fn main() {
    let proof = build::proof::marker();
    let mapped = build::mapped_marker();
    println!("{proof} + {mapped}");
}
`,
};

describe.each(MODES)('Rust calls through a declared path attribute %s', (_label, mode) => {
  const valid = useRustFixture('rust-remapped-call', REMAPPED_MARKER, mode);
  it('resolves both same-named functions through their declared modules', () => {
    expect(targets(valid(), 'CALLS', 'Function:src/main.rs:main')).toEqual([
      'Function:src/build.rs:mapped_marker',
      'Function:src/build/proof.rs:marker',
    ]);
    expect(targets(valid(), 'CALLS', 'Function:src/build.rs:mapped_marker')).toEqual([
      'Function:src/elsewhere.rs:marker',
    ]);
  });
});

describe.each(MODES)('Rust ambiguous declared module %s', (_label, mode) => {
  const invalid = useRustFixture(
    'rust-ambiguous-module-call',
    {
      ...REMAPPED_MARKER,
      'src/build/proof/mod.rs': `pub fn marker() -> &'static str { "src/build/proof/mod.rs" }
`,
    },
    mode,
  );
  it('refuses the competing proof modules (E0761) and keeps the separate lawful call', () => {
    expect(targets(invalid(), 'CALLS', 'Function:src/main.rs:main')).toEqual([
      'Function:src/build.rs:mapped_marker',
    ]);
    expect(targets(invalid(), 'CALLS', 'Function:src/build.rs:mapped_marker')).toEqual([
      'Function:src/elsewhere.rs:marker',
    ]);
  });
});

const CUSTOM_PROOF_ROOT: Files = {
  ...REMAPPED_MARKER,
  'Cargo.toml': `[package]
name="different-root"
version="0.1.0"
edition="2021"
autobins=false
[[bin]]
name="proof-root"
path="src/build.rs"
`,
  'src/main.rs': `fn main() {}
`,
  'src/build.rs': `mod proof; fn main() { let source = proof::origin(); println!("{source}"); }`,
  'src/proof.rs': `pub fn origin() -> &'static str { "src/proof.rs" }`,
  'src/build/proof.rs': `pub fn origin() -> &'static str { "src/build/proof.rs" }`,
};

describe.each(MODES)('Rust standalone module root %s', (_label, mode) => {
  const result = useRustFixture('rust-custom-proof-root', CUSTOM_PROOF_ROOT, mode);
  it('resolves proof relative to the custom binary root', () => {
    expect(targets(result(), 'CALLS', 'Function:src/build.rs:main')).toEqual([
      'Function:src/proof.rs:origin',
    ]);
  });
});

describe.each(MODES)('Rust conflicting module owners %s', (_label, mode) => {
  const result = useRustFixture(
    'rust-ambiguous-proof-owner',
    {
      ...CUSTOM_PROOF_ROOT,
      'Cargo.toml': REMAPPED_MARKER['Cargo.toml']!,
      'src/main.rs': `mod build; fn main() {}
`,
      'src/build/mod.rs': `mod proof;`,
    },
    mode,
  );
  it('refuses the unrelated crate-root function when build has two possible owners (E0761)', () => {
    expect(targets(result(), 'CALLS', 'Function:src/build.rs:main')).toEqual([]);
  });
});

describe('Rust namespace ownership across imports', () => {
  const files = {
    'Cargo.toml': `[package]
name="namespace_module"
version="0.1.0"
edition="2021"`,
    'src/domain/facade.rs': `pub(super) use crate::rival::Pick;
pub use crate::shape::*;`,
    'src/domain.rs': `pub mod facade;`,
    'src/main.rs': `mod domain;
mod model;
mod rival;
mod shape;
use crate::model as Pick;
fn probe() -> u8 {
    use domain::facade::*;
    Pick::mark()
}
fn main() { println!("{}",probe()); }`,
    'src/model.rs': `pub fn mark() -> u8 { 31 }`,
    'src/rival.rs': `pub struct Pick {}`,
    'src/shape.rs': `pub struct Pick(pub u8);
impl Pick { pub fn mark() -> u8 { 99 } }`,
  };
  const result = useRustFixture('rust-outer-module', files, 'fallback');
  // Compiler-negative: the two inner types make the path ambiguous (E0659).
  const ambiguous = useRustFixture(
    'rust-ambiguous-inner-type',
    {
      ...files,
      'src/domain/facade.rs': 'pub use crate::rival::*;\npub use crate::shape::*;',
    },
    'fallback',
  );

  it('finds the outer module through an inner value-only glob', () => {
    expect(targets(result(), 'CALLS', 'Function:src/main.rs:probe')).toEqual([
      'Function:src/model.rs:mark',
    ]);
  });
  it('blocks the outer module when the inner type namespace is ambiguous', () => {
    expect(targets(ambiguous(), 'CALLS', 'Function:src/main.rs:probe')).toEqual([]);
  });
});

describe('Rust explicit inherited name beside competing globs', () => {
  const result = useRustFixture(
    'rust-inherited-name',
    {
      'Cargo.toml': `[package]
name="inherited_name"
version="0.1.0"
edition="2021"`,
      'src/barrel.rs': `pub use crate::left::*;
pub use crate::right::*;
pub use crate::facade::ping;`,
      'src/facade.rs': `pub use crate::selected::ping;`,
      'src/left.rs': `pub fn ping() -> u8 { 1 }`,
      'src/main.rs': `mod barrel;
mod facade;
mod left;
mod right;
mod selected;
use barrel::ping;
fn probe() -> u8 { ping() }
fn main(){println!("{}",probe());}`,
      'src/right.rs': `pub fn ping() -> u8 { 2 }`,
      'src/selected.rs': `pub fn ping() -> u8 { 73 }`,
    },
    'cargo',
  );

  it('binds the selected definition without reporting a wildcard collision', () => {
    expect(targets(result(), 'CALLS', 'Function:src/main.rs:probe')).toEqual([
      'Function:src/selected.rs:ping',
    ]);
    expect(
      result().resolutionOutcomes.filter((outcome) => outcome.kind === 'reexport-ambiguous'),
    ).toEqual([]);
  });
});

describe('Rust imports gated by conditional attributes', () => {
  const reader = (first: string, second: string) =>
    useFixture('rust-conditional-attributes', {
      'src/main.rs': 'mod left; mod right; mod reader; fn main(){println!("{}",reader::probe());}',
      'src/left.rs': 'pub fn pick() -> u8 { 11 }',
      'src/right.rs': 'pub fn pick() -> u8 { 22 }',
      'src/reader.rs': [
        first,
        'use crate::left::pick;',
        second,
        'use crate::right::pick;',
        'pub fn probe() -> u8 { pick() }',
      ].join('\n'),
    });
  const disabled = '#[cfg_attr(all(), allow(unused), cfg(any()))]';
  const firstDisabled = reader(disabled, '');
  const lastDisabled = reader('', disabled);
  const dependent = reader(
    '#[cfg_attr(feature="flip", cfg(any()))]',
    '#[cfg_attr(not(feature="flip"), cfg(any()))]',
  );

  it('omits the disabled file imports in both declaration orders', () => {
    expect(targets(firstDisabled(), 'IMPORTS', 'File:src/reader.rs')).toEqual([
      'File:src/right.rs',
    ]);
    expect(targets(lastDisabled(), 'IMPORTS', 'File:src/reader.rs')).toEqual(['File:src/left.rs']);
  });

  it.each([
    ['first disabled', firstDisabled, 'right'],
    ['last disabled', lastDisabled, 'left'],
    ['unknown configuration uses the positional alternative', dependent, 'right'],
  ] as const)('%s keeps the selected import', (_label, result, module) => {
    expect(targets(result(), 'CALLS', 'Function:src/reader.rs:probe')).toEqual([
      `Function:src/${module}.rs:pick`,
    ]);
  });
});

describe('Rust textual order of macro-use modules', () => {
  // Compiler-negative: stamp! is not yet available in early.
  const unbound = useFixture('rust-before-macro-use', {
    'src/defs.rs': 'macro_rules! stamp { () => { 67u8 } }',
    'src/main.rs':
      'fn early() -> u8 { stamp!() }\n#[macro_use] mod defs;\nfn late() -> u8 { stamp!() }\nfn main(){println!("{}",late());}',
  });
  const shadowed = useRustFixture(
    'rust-macro-same-line',
    {
      'Cargo.toml': `[package]
name="macro_same_line"
version="0.1.0"
edition="2021"`,
      'src/defs.rs': `macro_rules! stamp { () => { 67u8 } }`,
      'src/main.rs': `macro_rules! stamp { () => { 17u8 } }
fn early()->u8 { stamp!() } #[macro_use] mod defs; fn late()->u8 { stamp!() }
fn main(){println!("{} {}",early(),late());}`,
    },
    'fallback',
  );

  const initializers = useFixture('rust-macro-initializers', {
    'src/defs.rs': 'macro_rules! stamp { () => { 67u8 } }',
    'src/main.rs': `macro_rules! stamp { () => { 17u8 } }
const EARLY:u8 = stamp!();
#[macro_use] mod defs;
const LATE:u8 = stamp!();
fn main(){println!("{} {}",EARLY,LATE);}`,
  });
  it('binds both file-level initializers at their invocation positions', () => {
    expect(targets(initializers(), 'USES', 'File:src/main.rs')).toEqual([
      'Macro:src/defs.rs:stamp',
      'Macro:src/main.rs:stamp',
    ]);
  });

  it('keeps a macro out of earlier invocations and binds later ones', () => {
    expect(targets(unbound(), 'USES', 'Function:src/main.rs:early')).toEqual([]);
    expect(targets(unbound(), 'USES', 'Function:src/main.rs:late')).toEqual([
      'Macro:src/defs.rs:stamp',
    ]);
  });

  it('replaces an earlier definition at the module declaration on the same line', () => {
    expect(targets(shadowed(), 'USES', 'Function:src/main.rs:early')).toEqual([
      'Macro:src/main.rs:stamp',
    ]);
    expect(targets(shadowed(), 'USES', 'Function:src/main.rs:late')).toEqual([
      'Macro:src/defs.rs:stamp',
    ]);
  });
});

describe('Rust raw alias shadowing a dependency', () => {
  const result = useRustFixture(
    'rust-raw-alias-private-type',
    {
      'Cargo.toml': `[package]
name = "raw_thing"
version = "0.1.0"
edition = "2021"
[dependencies]
dep = { path = "dep" }
other_crate = { path = "other_crate" }`,
      'dep/Cargo.toml': '[package]\nname = "dep"\nversion = "0.1.0"\nedition = "2021"',
      'dep/src/lib.rs': `pub struct Thing;
impl Thing { pub fn mark() -> u8 { 10 } }`,
      'other_crate/Cargo.toml':
        '[package]\nname = "other_crate"\nversion = "0.1.0"\nedition = "2021"',
      'other_crate/src/lib.rs': `struct Thing;
impl Thing { pub fn mark() -> u8 { 11 } }`,
      'src/main.rs': `use other_crate as r#dep;
use dep::Thing;
fn probe() -> u8 { Thing::mark() }
fn main() { let n = probe(); println!("{n}"); }`,
    },
    'cargo',
  );

  it('omits the shadowed dependency when the aliased type is private (E0603)', () => {
    expect.soft(targets(result(), 'CALLS', 'Function:src/main.rs:probe')).toEqual([]);
    expect(targets(result(), 'IMPORTS', 'File:src/main.rs')).toEqual([
      'File:other_crate/src/lib.rs',
    ]);
  });
});

describe('Rust glob from a module with a conditional lint', () => {
  const result = useRustFixture(
    'rust-cfg-attr-glob',
    {
      'Cargo.toml':
        '[package]\nname = "cfg_lint"\nversion = "0.1.0"\nedition = "2021"\n[features]\nx = []',
      'src/helper.rs': 'pub(crate) fn read() -> u8 { 21 }',
      'src/rival.rs': 'pub fn read() -> u8 { 20 }',
      'src/main.rs': `mod rival;
#[cfg_attr(feature = "x", allow(dead_code))]
mod helper;
use crate::helper::*;
fn probe() -> u8 { read() }
fn main() { let n = probe(); println!("{n}"); }`,
    },
    'fallback',
  );

  it('keeps the glob import and calls read in the module with the conditional lint', () => {
    expect
      .soft(targets(result(), 'CALLS', 'Function:src/main.rs:probe'))
      .toEqual(['Function:src/helper.rs:read']);
    expect(targets(result(), 'IMPORTS', 'File:src/main.rs')).toEqual(['File:src/helper.rs']);
  });
});

describe('Rust receiverless associated function in a separate impl', () => {
  const result = useRustFixture(
    'rust-assoc-without-self',
    {
      'Cargo.toml': '[package]\nname = "bad_self"\nversion = "0.1.0"\nedition = "2021"',
      'src/main.rs': `struct Unit;
impl Unit { fn member(&self) -> u8 { 61 } }
impl Unit { fn assoc() -> u8 { self.member() } }
fn main() { let n = Unit::assoc(); println!("{n}"); }`,
    },
    'cargo',
  );

  it('resolves Unit::assoc but omits its receiverless self.member() call (E0424)', () => {
    expect(targets(result(), 'CALLS', 'Function:src/main.rs:main')).toEqual([
      'Function:src/main.rs:Unit.assoc#0',
    ]);
    expect(targets(result(), 'CALLS', 'Function:src/main.rs:Unit.assoc#0')).toEqual([]);
  });
});
