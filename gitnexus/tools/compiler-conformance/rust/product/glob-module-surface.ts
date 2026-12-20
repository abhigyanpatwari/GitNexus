import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compareCodeUnits } from '../../compare.mjs';
import {
  describe,
  expect,
  it,
  getRelationships,
  runPipelineFromRepo,
  useFixture,
  writeFixtureRepo,
} from '../../support/fixtures.js';
import { loadRustCargoTargets } from '../../../../src/core/ingestion/languages/rust/cargo-targets.js';

const manifest = (name: string) =>
  `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n`;
const moduleSources = {
  'src/main.rs':
    'mod oven; mod rooms; mod bulk; mod counter; mod local; mod spare; mod read; fn main() {}',
  'src/oven.rs': 'pub fn temperature() -> u8 { 1 }',
  'src/spare.rs':
    'pub fn temperature() {} pub fn price() {} pub fn count() {} pub fn malt() {} pub fn rye() {}',
  'src/rooms.rs': `mod sealed {
    use crate::oven::*;
    pub mod kid { use super::temperature; pub fn lawful() -> u8 { temperature() } }
  }
  mod spy { use super::sealed::temperature; pub fn forbidden() -> u8 { temperature() } }
  pub mod shelf { pub use crate::oven::temperature as heat; }
  pub use self::shelf::*;`,
  'src/local.rs': 'pub fn premium() -> u8 { 7 }',
  'src/bulk.rs':
    'pub fn price() -> u8 { 3 } pub fn count() -> u8 { 4 } pub fn malt() -> u8 { 5 } pub fn rye() -> u8 { 6 }',
  'src/counter.rs': `pub(crate) use crate::bulk::*;
    pub use crate::local::premium as price;
    pub fn malt() -> u8 { 8 }`,
  'src/read.rs': `use crate::counter::*; use crate::rooms::*;
    pub fn explicit() -> u8 { price() }
    pub fn other() -> u8 { count() }
    pub fn local_item() -> u8 { malt() }
    pub fn unshadowed() -> u8 { rye() }
    pub fn inline_reexport() -> u8 { heat() }`,
};

const remapped = {
  'src/main.rs': `mod corridor; mod stock; mod alternate;
    #[path = "corridor/looks_under.rs"] mod outsider;
    fn main() {}`,
  'src/corridor/mod.rs': 'pub mod gate; #[path = "../relocated.rs"] pub mod inspector;',
  'src/corridor/gate.rs': 'pub(super) use crate::stock::*;',
  'src/relocated.rs': 'use crate::corridor::gate::*; pub fn inside() -> u8 { ink() }',
  'src/corridor/looks_under.rs':
    'use crate::corridor::gate::*; use crate::alternate::*; pub fn outside() -> u8 { ink() }',
  'src/stock.rs': 'pub fn ink() -> u8 { 2 }',
  'src/alternate.rs': 'pub fn ink() -> u8 { 3 }',
};

const longInline = {
  'src/main.rs':
    'mod corridor; mod source; mod read; mod decoy; fn main() { println!("{}", read::witness()) }',
  'src/corridor.rs': [
    ...Array.from({ length: 95 }, (_, i) => `pub mod m${i} { pub use super::m${i + 1}::*; }`),
    'pub mod m95 { pub use crate::source::answer; }',
  ].join('\n'),
  'src/source.rs': 'pub fn answer() -> u8 { 71 }',
  'src/decoy.rs': 'pub fn answer() -> u8 { 0 }',
  'src/read.rs': 'use crate::corridor::m0::*; pub fn witness() -> u8 { answer() }',
};

const packages = {
  'exchange/src/lib.rs': 'mod vault; mod access; pub mod facade;',
  'exchange/src/vault.rs': 'pub fn quote() -> u8 { 1 } pub fn other_private() -> u8 { 2 }',
  'exchange/src/access.rs': 'pub(crate) use crate::vault::*; pub fn open() -> u8 { 3 }',
  'exchange/src/facade.rs': 'pub use crate::access::*;',
  'reader/src/main.rs': 'mod local; mod read; fn main() {}',
  'reader/src/local.rs': 'pub fn quote() -> u8 { 4 }',
  'reader/src/read.rs': `use exchange::facade::*; use crate::local::*;
    pub fn local_quote() -> u8 { quote() }
    pub fn public_value() -> u8 { open() }
    pub fn denied() -> u8 { other_private() }`,
};

const sharedSources = {
  'src/lib.rs': 'pub mod gate; pub mod common; mod winding;',
  'src/main.rs': 'mod common; mod panel; mod local; fn main() {}',
  'src/gate.rs': 'pub(super) use crate::winding::*;',
  'src/winding.rs': 'pub fn pulse() -> u8 { 1 }',
  'src/common.rs': 'pub(crate) fn stamp() -> u8 { 2 } pub fn inside() -> u8 { stamp() }',
  'src/local.rs': 'pub fn pulse() -> u8 { 3 } pub fn stamp() -> u8 { 4 }',
  'src/panel.rs': `use shared_sources::gate::*; use shared_sources::common::*; use crate::local::*;
    pub fn from_lib() -> u8 { pulse() } pub fn dual() -> u8 { stamp() }`,
};

// The manifest proves the binary's use path starts at its package's library.
// A source such as common.rs is compiled once per target and has two identities.
describe('Rust package library and binary scopes', () => {
  const result = useFixture('rust-shared-target-sources', {
    ...sharedSources,
    'Cargo.toml': manifest('shared_sources'),
  });
  it.each([
    ['Function:src/panel.rs:from_lib', ['Function:src/local.rs:pulse']],
    ['Function:src/panel.rs:dual', ['Function:src/local.rs:stamp']],
    ['Function:src/common.rs:inside', ['Function:src/common.rs:stamp']],
  ] as const)('calls from %s', (source, expected) => {
    expect(result().graph.getNode(source)).toBeDefined();
    expect(
      getRelationships(result(), 'CALLS')
        .filter((edge) => edge.rel.sourceId === source)
        .map((edge) => edge.rel.targetId)
        .sort(compareCodeUnits),
    ).toEqual(expected);
  });
  it('keeps the binary imports on the three named modules', () => {
    expect(
      getRelationships(result(), 'IMPORTS')
        .filter((edge) => edge.rel.sourceId === 'File:src/panel.rs')
        .map((edge) => edge.rel.targetId)
        .sort(compareCodeUnits),
    ).toEqual(['File:src/common.rs', 'File:src/gate.rs', 'File:src/local.rs']);
  });
});

it('links the directory-named library from a sibling binary in the manifest-free layout', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-layout-siblings-'));
  try {
    const root = path.join(temp, 'shared-sources');
    writeFixtureRepo(root, {
      ...sharedSources,
      'src/main.rs': 'mod common; mod panel; mod local; mod unknown; fn main() {}',
      'src/unknown.rs': `use different_crate::gate::*; use different_crate::common::*;
          use shared_sources::common::missing; use shared_sources::gate::pulse;
          use shared_sources::facade::missing; use shared_sources::absent_module::*;`,
      'src/lib.rs': 'pub mod gate; pub mod common; mod winding; pub mod facade;',
      'src/facade.rs': 'pub use crate::common::*;',
    });
    const result = await runPipelineFromRepo(root, () => {}, { skipGraphPhases: true });
    const imports = getRelationships(result, 'IMPORTS');
    const targets = (source: string) =>
      imports
        .filter((edge) => edge.rel.sourceId === source)
        .map((edge) => edge.rel.targetId)
        .sort(compareCodeUnits);
    expect(result.graph.getNode('File:src/unknown.rs')).toBeDefined();
    expect(targets('File:src/unknown.rs')).toEqual([]);
    expect(targets('File:src/panel.rs')).toEqual([
      'File:src/common.rs',
      'File:src/gate.rs',
      'File:src/local.rs',
    ]);
    const calls = getRelationships(result, 'CALLS');
    for (const [source, target] of [
      ['dual', 'stamp'],
      ['from_lib', 'pulse'],
    ]) {
      expect(
        calls
          .filter((edge) => edge.rel.sourceId === `Function:src/panel.rs:${source}`)
          .map((edge) => edge.rel.targetId),
      ).toEqual([`Function:src/local.rs:${target}`]);
    }
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

it('leaves a directory-named library unresolved when another crate can supply the same module', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-layout-alias-'));
  try {
    const root = path.join(temp, 'supplied');
    writeFixtureRepo(root, {
      'src/main.rs': 'mod panel; fn main() {}',
      'src/panel.rs': 'use supplied::gate::*; pub fn probe() { route() }',
      'src/lib.rs': 'pub mod gate;',
      'src/gate.rs': 'pub fn route() {}',
      'remote/src/lib.rs': 'pub mod gate;',
      'remote/src/gate.rs': 'pub fn route() {}',
    });
    const result = await runPipelineFromRepo(root, () => {}, { skipGraphPhases: true });
    const source = 'Function:src/panel.rs:probe';
    expect(result.graph.getNode(source)).toBeDefined();
    expect(
      getRelationships(result, 'CALLS').filter((edge) => edge.rel.sourceId === source),
    ).toEqual([]);
    expect(
      getRelationships(result, 'IMPORTS').filter(
        (edge) => edge.rel.sourceId === 'File:src/panel.rs',
      ),
    ).toEqual([]);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

describe.each([true, false])('Rust module visibility (manifests %s)', (cargo) => {
  const redirected = useFixture('rust-inline-path', {
    ...(cargo && { 'Cargo.toml': manifest('inline_path') }),
    'src/main.rs': `#[path = "redirect"] mod logical { pub mod child; }
      fn probe() -> u8 { logical::child::entry() }
      fn main() { println!("{}", probe()); }`,
    'src/logical/child.rs': 'pub fn entry() -> u8 { 99 }',
    'src/redirect/child.rs': 'mod deep; pub fn entry() -> u8 { deep::read() }',
    'src/redirect/child/deep.rs': 'pub(in crate::logical) fn read() -> u8 { 41 }',
  });
  it('resolves both calls through a redirected inline module', async () => {
    const result = redirected();
    const config = await loadRustCargoTargets(result.repoPath);
    if (cargo) expect(config).toBeDefined();
    else expect(config).toBeUndefined();
    const decoy = 'Function:src/logical/child.rs:entry';
    expect(result.graph.getNode(decoy)).toBeDefined();
    const calls = getRelationships(result, 'CALLS');
    expect(calls.some(({ rel }) => rel.targetId === decoy)).toBe(false);
    for (const [source, target] of [
      ['Function:src/main.rs:probe', 'Function:src/redirect/child.rs:entry'],
      ['Function:src/redirect/child.rs:entry', 'Function:src/redirect/child/deep.rs:read'],
    ]) {
      expect(
        calls.filter(({ rel }) => rel.sourceId === source).map(({ rel }) => rel.targetId),
      ).toEqual([target]);
    }
  });

  const projection = useFixture(
    'rust-projection',
    cargo ? { ...moduleSources, 'Cargo.toml': manifest('projection') } : moduleSources,
  );
  const topology = useFixture(
    'rust-remap-visibility',
    cargo ? { ...remapped, 'Cargo.toml': manifest('remapped') } : remapped,
  );
  const facade = useFixture(
    'rust-facade-visibility',
    cargo
      ? {
          ...packages,
          'Cargo.toml': '[workspace]\nmembers = ["exchange", "reader"]\nresolver = "2"\n',
          'exchange/Cargo.toml': manifest('exchange'),
          'reader/Cargo.toml': `${manifest('reader')}[dependencies]\nexchange = { path = "../exchange" }\n`,
        }
      : packages,
  );
  const chain = useFixture(
    'rust-long-inline',
    cargo ? { ...longInline, 'Cargo.toml': manifest('long_inline') } : longInline,
  );
  const results = { projection, topology, facade, chain };
  it.each([
    ['chain', 'Function:src/read.rs:witness', ['Function:src/source.rs:answer']],
    ['projection', 'Function:src/rooms.rs:sealed.kid.lawful', ['Function:src/oven.rs:temperature']],
    // rustc E0603. The private use in sealed is outside its sibling's scope.
    ['projection', 'Function:src/rooms.rs:spy.forbidden', []],
    ['projection', 'Function:src/read.rs:explicit', ['Function:src/local.rs:premium']],
    ['projection', 'Function:src/read.rs:other', ['Function:src/bulk.rs:count']],
    ['projection', 'Function:src/read.rs:local_item', ['Function:src/counter.rs:malt']],
    ['projection', 'Function:src/read.rs:unshadowed', ['Function:src/bulk.rs:rye']],
    ['projection', 'Function:src/read.rs:inline_reexport', ['Function:src/oven.rs:temperature']],
    ['topology', 'Function:src/relocated.rs:inside', ['Function:src/stock.rs:ink']],
    ['topology', 'Function:src/corridor/looks_under.rs:outside', ['Function:src/alternate.rs:ink']],
    ['facade', 'Function:reader/src/read.rs:local_quote', ['Function:reader/src/local.rs:quote']],
    [
      'facade',
      'Function:reader/src/read.rs:public_value',
      ['Function:exchange/src/access.rs:open'],
    ],
    // rustc E0425. The public facade cannot widen access's crate-only glob.
    ['facade', 'Function:reader/src/read.rs:denied', []],
  ] as const)('%s calls from %s', (which, source, expected) => {
    const result = results[which]();
    expect(result.graph.getNode(source)).toBeDefined();
    expect(
      getRelationships(result, 'CALLS')
        .filter((edge) => edge.rel.sourceId === source)
        .map((edge) => edge.rel.targetId)
        .sort(compareCodeUnits),
    ).toEqual(expected);
  });
});
