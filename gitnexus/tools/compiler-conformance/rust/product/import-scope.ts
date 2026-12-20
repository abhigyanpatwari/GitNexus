import { compareCodeUnits } from '../../../../src/lib/utils.js';
import { loadRustCargoTargets } from '../../../../src/core/ingestion/languages/rust/cargo-targets.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  describe,
  expect,
  it,
  getRelationships,
  runPipelineFromRepo,
  useFixture,
  writeFixtureRepo,
  type PipelineResult,
} from '../../support/fixtures.js';

async function callsFor(
  source: string,
  targetSource = 'pub fn uniqueScopeHelper() {}\n',
  targetName = 'uniqueScopeHelper',
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-rust-import-scope-'));
  try {
    writeFixtureRepo(dir, {
      'Cargo.toml': '[package]\nname = "scope-test"\nversion = "0.1.0"\nedition = "2021"\n',
      'src/lib.rs': source,
      'src/target.rs': targetSource,
    });
    const result = await runPipelineFromRepo(dir, () => {});
    return getRelationships(result, 'CALLS').filter((edge) => edge.target === targetName);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

describe('Rust import scope through full ingestion', () => {
  it('respects a local type import when inferring a destructured receiver', async () => {
    const calls = await callsFor(
      `
mod target;
pub fn allowed(source: target::Container) {
    use crate::target::Container;
    let Container { item } = source;
    item.save();
}
pub fn denied(source: target::Container) {
    use crate::missing::Container;
    let Container { item } = source;
    item.save();
}
`,
      'pub struct User {}\nimpl User { pub fn save(&self) {} }\npub struct Container { pub item: User }\n',
      'save',
    );
    expect(calls.filter((edge) => edge.source === 'denied')).toEqual([]);
    expect(
      calls
        .filter((edge) => edge.source === 'allowed')
        .map((edge) => [edge.targetFilePath, edge.targetLabel, edge.target]),
    ).toEqual([['src/target.rs', 'Function', 'save']]);
  });

  it('does not fabricate receiver calls from an unresolved local factory or factory parameter', async () => {
    const calls = await callsFor(
      `
mod target;
use crate::target::make_user;
pub fn unresolved() {
    use crate::missing::make_user;
    let user = make_user();
    user.save();
    for entry in make_user() { entry.save(); }
}
pub fn parameter(make_user: F) {
    let user = make_user();
    user.save();
    for entry in make_user() { entry.save(); }
}
pub fn allowed() {
    for entry in make_user() { entry.save(); }
}
`,
      'pub struct User {}\nimpl User { pub fn save(&self) {} }\npub fn make_user() -> Vec<User> { vec![] }\n',
      'save',
    );
    expect(calls.filter((edge) => edge.source === 'unresolved')).toEqual([]);
    expect(calls.filter((edge) => edge.source === 'parameter')).toEqual([]);
    expect(
      calls.filter((edge) => edge.source === 'allowed').map((edge) => edge.targetFilePath),
    ).toEqual(['src/target.rs']);
  });

  it('keeps sibling local factories with equal type names attached to their own declarations', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-rust-factory-scope-'));
    try {
      writeFixtureRepo(dir, {
        'Cargo.toml':
          '[package]\nname = "factory-scope-test"\nversion = "0.1.0"\nedition = "2021"\n',
        'src/lib.rs': `
mod left;
mod right;
pub fn use_left() { use crate::left::make; let item = make(); item.save(); }
pub fn use_right() { use crate::right::make; let item = make(); item.save(); }
pub fn iterate_left() { use crate::left::all; for item in all() { item.save(); } }
pub fn iterate_right() { use crate::right::all; for item in all() { item.save(); } }
`,
        'src/left.rs':
          'pub struct Item {}\nimpl Item { pub fn save(&self) {} }\npub fn make() -> Item { Item {} }\npub fn all() -> Vec<Item> { vec![] }\n',
        'src/right.rs':
          'pub struct Item {}\nimpl Item { pub fn save(&self) {} }\npub fn make() -> Item { Item {} }\npub fn all() -> Vec<Item> { vec![] }\n',
      });
      const result = await runPipelineFromRepo(dir, () => {});
      const calls = getRelationships(result, 'CALLS').filter((edge) => edge.target === 'save');
      for (const side of ['left', 'right']) {
        for (const prefix of ['use', 'iterate']) {
          expect(
            calls
              .filter((edge) => edge.source === `${prefix}_${side}`)
              .map((edge) => edge.targetFilePath),
          ).toEqual([`src/${side}.rs`]);
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('preserves method calls on the result of a function-local imported factory', async () => {
    const calls = await callsFor(
      `
mod target;
pub fn allowed() {
    use crate::target::make_user;
    let user = make_user();
    user.save();
}
`,
      'pub struct User {}\nimpl User { pub fn save(&self) {} }\npub fn make_user() -> User { User {} }\n',
      'save',
    );
    expect(calls.filter((edge) => edge.source === 'allowed')).toHaveLength(1);
  });

  it('an import in one inline module cannot bind or authorize calls in its sibling', async () => {
    const calls = await callsFor(`
mod target;
mod importing {
    use crate::target::uniqueScopeHelper;
    pub fn allowed() { uniqueScopeHelper(); }
}
mod sibling {
    pub fn denied() { uniqueScopeHelper(); }
}
`);
    expect(calls.filter((edge) => edge.source === 'allowed')).toHaveLength(1);
    expect(calls.find((edge) => edge.source === 'allowed')?.rel.reason).toBe('import-resolved');
    expect(calls.filter((edge) => edge.source === 'denied')).toEqual([]);
  });

  it('function-local alias imports remain usable inside that function, not its sibling', async () => {
    const calls = await callsFor(`
mod target;
pub fn allowed() {
    use crate::target::uniqueScopeHelper as localHelper;
    localHelper();
}
pub fn denied() { localHelper(); }
`);
    expect(calls.filter((edge) => edge.source === 'allowed')).toHaveLength(1);
    expect(calls.filter((edge) => edge.source === 'denied')).toEqual([]);
  });
});

const targets = (result: PipelineResult, from: string, kind: 'CALLS' | 'IMPORTS' | 'USES') => {
  expect(result.graph.getNode(from), from).toBeDefined();
  return [...result.graph.iterRelationships()]
    .filter((edge) => edge.sourceId === from && edge.type === kind)
    .map((edge) => edge.targetId)
    .sort(compareCodeUnits);
};

const manifest = (name: string) =>
  `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n`;

describe('namespaces across glob re-exports', () => {
  const result = useFixture('rust-glob-namespace-collisions', {
    'Cargo.toml': manifest('namespace_collision'),
    'src/lib.rs': 'mod shapes; mod values; mod decoy; mod barrel; mod consumer;',
    'src/shapes.rs': `pub struct Boxed {}
pub struct Meters(pub u32);
impl Meters { pub fn val(&self) -> u32 { self.0 } }`,
    'src/values.rs': `pub fn Boxed(_: u32) -> u32 { 7 }
pub fn Meters(v: u32) -> u32 { v }`,
    'src/decoy.rs': `pub fn Meters(v: u32) -> u32 { v + 1 }
pub fn Boxed(_: u32) -> u32 { 9 }
pub struct Decoy;
impl Decoy { pub fn val(&self) -> u32 { 99 } }`,
    'src/barrel.rs': 'pub use crate::shapes::*; pub use crate::values::*;',
    'src/consumer.rs': `use crate::barrel::*;
pub fn braced_fn() -> u32 { Boxed(1) }
pub fn tuple_type(m: Meters) -> u32 { m.val() }
// Compiler-negative: E0659. Both globs supply the value Meters.
pub fn tuple_value() { let _ = Meters(1); }`,
  });

  it('binds the value function alongside the empty braced type', () => {
    expect(targets(result(), 'Function:src/consumer.rs:braced_fn', 'CALLS')).toEqual([
      'Function:src/values.rs:Boxed',
    ]);
  });

  it('retains the tuple type through the barrel and refuses its ambiguous value', () => {
    expect(targets(result(), 'Function:src/consumer.rs:tuple_type', 'CALLS')).toEqual([
      'Function:src/shapes.rs:Meters.val#0',
    ]);
    expect(targets(result(), 'Function:src/consumer.rs:tuple_value', 'CALLS')).toEqual([]);
  });
});

describe('crate-restricted re-export across packages', () => {
  const result = useFixture('rust-cross-crate-restricted-glob', {
    'Cargo.toml': '[workspace]\nmembers = ["a", "b"]\nresolver = "2"\n',
    'a/Cargo.toml': manifest('a'),
    'a/src/lib.rs': 'mod inner; pub(crate) use inner::*; pub fn local() { crate_only_glob_fn(); }',
    'a/src/inner.rs': 'pub fn crate_only_glob_fn() {}',
    'b/Cargo.toml': manifest('b') + '[dependencies]\na = { path = "../a" }\n',
    // Compiler-negative: E0603. The named import crosses the package's crate boundary.
    'b/src/lib.rs': 'use a::crate_only_glob_fn; pub fn rejected() { crate_only_glob_fn(); }',
  });

  it('keeps the legal local call and rejects the external named import and call', () => {
    expect(targets(result(), 'Function:a/src/lib.rs:local', 'CALLS')).toEqual([
      'Function:a/src/inner.rs:crate_only_glob_fn',
    ]);
    expect(targets(result(), 'Function:b/src/lib.rs:rejected', 'CALLS')).toEqual([]);
    expect(targets(result(), 'File:b/src/lib.rs', 'IMPORTS')).toEqual([]);
  });
});

describe('ambiguous glob value beside a usable type', () => {
  const result = useFixture('rust-unit-collision', {
    'Cargo.toml': manifest('unit_collision'),
    'src/lib.rs': `mod a; mod b; mod read;`,
    'src/a.rs': `pub struct Token; impl Token {pub fn mark(&self)->u8{4}}`,
    'src/b.rs': `pub const Token:u8=5;`,
    'src/read.rs': `use crate::a::*; use crate::b::*;
pub fn ambiguous()->u8{let item=Token; item.mark()}
pub fn typed(x:&Token)->u8{x.mark()}`,
  });
  it('keeps the type method and refuses a receiver inferred from the ambiguous value', () => {
    expect(targets(result(), 'Function:src/read.rs:typed', 'CALLS')).toEqual([
      'Function:src/a.rs:Token.mark#0',
    ]);
    expect(targets(result(), 'Function:src/read.rs:ambiguous', 'CALLS')).toEqual([]);
  });
});

describe('textual macros across a module declaration', () => {
  const result = useFixture('rust-inherited', {
    'Cargo.toml': manifest('inherited'),
    'src/main.rs': `macro_rules! stamp { () => { 11u8 } }
mod child;
fn main() { println!("{} {}",child::early(),child::late()); }`,
    'src/child.rs': `pub fn early() -> u8 { stamp!() }
macro_rules! stamp { () => { 22u8 } }
pub fn late() -> u8 { stamp!() }`,
  });
  it('uses the inherited macro before the child declaration and its own macro after it', () => {
    expect(targets(result(), 'Function:src/child.rs:early', 'USES')).toEqual([
      'Macro:src/main.rs:stamp',
    ]);
    expect(targets(result(), 'Function:src/child.rs:late', 'USES')).toEqual([
      'Macro:src/child.rs:stamp',
    ]);
  });
});

describe('crate-qualified textual macro without a path binding', () => {
  const result = useFixture('rust-nested-bad', {
    'Cargo.toml': manifest('nested_bad'),
    'src/lib.rs': `mod a;
macro_rules! stamp { () => { 7u8 } }
pub fn bare()->u8 { stamp!() }
pub fn bad()->u8 { crate::a::stamp!() }`,
    'src/a.rs': `pub fn unrelated() {}`,
  });
  it('rejects a missing nested macro despite a same-named local macro', () => {
    expect(targets(result(), 'Function:src/lib.rs:bare', 'USES')).toEqual([
      'Macro:src/lib.rs:stamp',
    ]);
    expect(targets(result(), 'Function:src/lib.rs:bad', 'USES')).toEqual([]);
  });
});

describe('crate-qualified re-exported macro', () => {
  const result = useFixture('rust-nested-ok', {
    'Cargo.toml': manifest('nested_ok'),
    'src/main.rs': `mod a;
macro_rules! stamp { () => { 7u8 } }
fn bare()->u8 { stamp!() }
fn good()->u8 { crate::a::stamp!() }
fn main() { println!("{} {}",bare(),good()); }`,
    'src/a.rs': `macro_rules! published { () => { 19u8 } }
pub(crate) use published as stamp;`,
  });
  it('resolves a nested macro alias independently of the caller\u2019s textual macro', () => {
    expect(targets(result(), 'Function:src/main.rs:good', 'USES')).toEqual([
      'Macro:src/a.rs:published',
    ]);
    expect(targets(result(), 'Function:src/main.rs:bare', 'USES')).toEqual([
      'Macro:src/main.rs:stamp',
    ]);
  });
});

describe('module wildcard surface', () => {
  const result = useFixture('rust-glob-surface', {
    'Cargo.toml': manifest('glob_surface'),
    'src/lib.rs': `mod srcs; mod facade; mod read;`,
    'src/srcs.rs': `pub fn real()->u8{1}`,
    'src/facade.rs': `pub use crate::srcs::*;
pub mod inner { pub fn hidden()->u8{2} }`,
    'src/read.rs': `use crate::facade::*;
pub fn ok()->u8 { real() }
pub fn bad()->u8 { hidden() }`,
  });
  it('imports the re-exported item and refuses the nested item absent from the glob', () => {
    expect(targets(result(), 'Function:src/read.rs:ok', 'CALLS')).toEqual([
      'Function:src/srcs.rs:real',
    ]);
    expect(targets(result(), 'Function:src/read.rs:bad', 'CALLS')).toEqual([]);
  });
});

describe('conditional import trivia', () => {
  const result = useFixture('rust-cfg-comments', {
    'Cargo.toml': manifest('cfg_comments') + '[features]\na = []\n',
    'src/main.rs': `mod a; mod b; mod read;
fn main(){println!("{}",read::probe());}`,
    'src/a.rs': `pub fn pick()->u8{11}`,
    'src/b.rs': `pub fn pick()->u8{22}`,
    'src/read.rs': `#[cfg(feature="a")]
// first import
use crate::a::pick;
#[cfg(not(feature="a"))]
/* second import */
use crate::b::pick;
pub fn probe()->u8 { pick() }`,
  });
  it('keeps conditional import alternatives separate across line and block comments', () => {
    expect(targets(result(), 'Function:src/read.rs:probe', 'CALLS')).toEqual([
      'Function:src/b.rs:pick',
    ]);
  });
});

describe('raw aliases of built-in macro names', () => {
  const glob = useFixture('rust-raw-glob', {
    'Cargo.toml': manifest('raw_glob'),
    'src/main.rs': `mod names; mod read;
fn main(){println!("{}",read::witness());}`,
    'src/names.rs': `macro_rules! custom { () => { 31u8 } }
pub(crate) use custom as r#vec;`,
    'src/read.rs': `use crate::names::*;
pub fn witness()->u8{ vec!() }`,
  });
  const named = useFixture('rust-raw-named', {
    'Cargo.toml': manifest('raw_named'),
    'src/main.rs': `mod names;
use crate::names::custom as r#vec;
fn witness()->u8{vec!()}
fn main(){println!("{}",witness());}`,
    'src/names.rs': `macro_rules! custom { () => { 31u8 } }
pub(crate) use custom;`,
  });
  it('binds the raw alias of an explicitly imported macro to its declaration', () => {
    expect(targets(named(), 'Function:src/main.rs:witness', 'USES')).toEqual([
      'Macro:src/names.rs:custom',
    ]);
  });
  it.each([
    ['glob', glob],
    ['named', named],
  ] as const)(
    'withholds complete Cargo membership for a %s import that can shadow a built-in',
    async (_kind, result) => {
      expect(await loadRustCargoTargets(result().repoPath)).toBeUndefined();
    },
  );
});

describe('type imported from an inline module beside a same-named function', () => {
  const result = useFixture('rust-inline-type-and-function', {
    'Cargo.toml': manifest('lifted_import'),
    'src/defs.rs': `use self::inner::Pick;
pub fn Pick()->u8{44}
pub mod inner { pub struct Pick {} impl Pick { pub fn mark(&self)->u8{33} } }
pub fn typed(x:&Pick)->u8 {x.mark()}
pub fn value()->u8{Pick()}`,
    'src/main.rs': `mod defs;
fn main(){println!("{} {}",defs::typed(&defs::inner::Pick{}),defs::value());}`,
  });
  it('resolves the explicitly imported type and the local function in their own namespaces', () => {
    expect(targets(result(), 'Function:src/defs.rs:typed', 'CALLS')).toEqual([
      'Function:src/defs.rs:inner.Pick.mark#0',
    ]);
    expect(targets(result(), 'Function:src/defs.rs:value', 'CALLS')).toEqual([
      'Function:src/defs.rs:Pick',
    ]);
  });
});
