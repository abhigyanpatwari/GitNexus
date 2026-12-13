/**
 * Rust UFCS (<Type as Trait>::method) and Trait::method calls must resolve to
 * the concrete `impl Trait for Type` method (or suppress cross-file fallback
 * when ambiguous/unresolved) instead of resolving to an unrelated trait method.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  before,
  cleanupTempDirSync,
  describe,
  expect,
  getRelationships,
  it,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
} from '../../support/fixtures.js';
import { isLanguageAvailable } from '../../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';

const rustAvailable = isLanguageAvailable(SupportedLanguages.Rust);

const LIB_FILE = 'src/lib.rs';
const ITEMS_FILE = 'src/items.rs';

const LIB_SOURCE = `pub mod items;
pub mod left;
pub mod right;
use items::{Alpha, Beta, ItemA, ItemB, Shared};

pub fn pick_alpha(a: &ItemA) -> i32 {
    <ItemA as Alpha>::tag(a)
}

pub fn pick_beta(b: &ItemB) -> i32 {
    Beta::tag(b)
}

pub fn unresolved_factory() -> i32 { Beta::make() }
pub fn qualified_factory() -> i32 { <ItemB as Beta>::make() }

pub fn pick_shared(a: &ItemA) -> i32 {
    Shared::shared(a)
}

pub fn pick_borrowed(value: ItemB) -> i32 {
    Shared::shared(&value)
}

pub fn before_shadow(a: &ItemA) -> i32 {
    let a = Shared::shared(a);
    a
}

pub fn after_shadow(a: &ItemA) -> i32 {
    let a = &ItemB;
    Shared::shared(a)
}

pub fn qualified_trait(a: &ItemA) -> i32 {
    <ItemA as crate::left::Mark>::stamp(a)
}

pub fn wrong_trait(a: &ItemA) -> i32 {
    <ItemA as crate::right::Mark>::stamp(a)
}

pub fn pick_ambiguous_shared() -> i32 {
    Shared::shared(&Default::default())
}

pub fn pick_unknown_ufcs(a: &ItemA) -> i32 {
    <Missing as Alpha>::tag(a)
}

pub struct Input;
pub struct Output;
pub trait Build {
    fn build(input: &Input) -> Self;
}
impl Build for Input {
    fn build(_: &Input) -> Self { Input }
}
impl Build for Output {
    fn build(_: &Input) -> Self { Output }
}
pub fn no_receiver(x: &Input) { let _ = Build::build(x); }
pub fn extra_argument(x: &Input) -> Output { Build::build(x, x) }
pub fn chosen_factory(x: &Input) -> Output { <Output as Build>::build(x) }
pub fn mixed_calls(x: &ItemB) -> i32 {
    Shared::shared(&Default::default());
    Shared::shared(x)
}

pub trait Decode<T> {
    fn decode(&self) -> i32;
}
impl Decode<u8> for Input {
    fn decode(&self) -> i32 { 7 }
}
pub fn matching(x: &Input) -> i32 { <Input as Decode<u8>>::decode(x) }
pub fn wrong_argument(x: &Input) -> i32 { <Input as Decode<u16>>::decode(x) }
pub fn unknown_argument(x: &Input) -> i32 { <Input as Decode<Missing>>::decode(x) }
pub fn wrong_turbofish(x: &Input) -> i32 { Decode::<u16>::decode(x) }

pub struct Slot<T>(T);
pub trait Select {
    fn pick(&self) -> i32;
}
impl Select for Slot<u8> {
    fn pick(&self) -> i32 { 8 }
}
pub fn matching_receiver(x: &Slot<u8>) -> i32 { Select::pick(x) }
pub fn wrong_receiver(x: &Slot<u16>) -> i32 { Select::pick(x) }
pub fn wrong_explicit(x: &Slot<u16>) -> i32 { <Slot<u16> as Select>::pick(x) }
pub fn unknown_receiver(x: &Slot<Missing>) -> i32 { Select::pick(x) }
`;

const ITEMS_SOURCE = `pub trait Alpha {
    fn tag(&self) -> i32;
}

pub trait Beta {
    fn tag(&self) -> i32;
    fn make() -> i32;
}

pub trait Shared {
    fn shared(&self) -> i32;
}

pub struct ItemA;
pub struct ItemB;

impl crate::left::Mark for ItemA {
    fn stamp(&self) -> i32 { 7 }
}

impl crate::right::Mark for ItemB {
    fn stamp(&self) -> i32 { 8 }
}

impl Alpha for ItemA {
    fn tag(&self) -> i32 {
        1
    }
}

impl Beta for ItemB {
    fn make() -> i32 { 5 }
    fn tag(&self) -> i32 {
        2
    }
}

impl Shared for ItemA {
    fn shared(&self) -> i32 {
        3
    }
}

impl Shared for ItemB {
    fn shared(&self) -> i32 {
        4
    }
}
`;

describe.skipIf(!rustAvailable)('Rust UFCS and trait-qualified impl resolution', () => {
  let result: PipelineResult;

  before(
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-test-rust-ufcs-'));
      try {
        writeFixtureRepo(dir, {
          [LIB_FILE]: LIB_SOURCE,
          [ITEMS_FILE]: ITEMS_SOURCE,
          'src/left.rs': 'pub trait Mark { fn stamp(&self) -> i32; }',
          'src/right.rs': 'pub trait Mark { fn stamp(&self) -> i32; }',
        });
        result = await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true });
      } finally {
        cleanupTempDirSync(dir);
      }
    },
    { timeout: 60_000 },
  );

  function callTargetsFrom(callerName: string): string[] {
    return getRelationships(result, 'CALLS')
      .filter((edge) => edge.source === callerName)
      .map((edge) => edge.rel.targetId);
  }

  it('resolves <Type as Trait>::method to the concrete impl method', () => {
    expect(callTargetsFrom('pick_alpha')).toEqual([`Function:${ITEMS_FILE}:ItemA.tag#0`]);
  });

  it('resolves Trait::method to the unique concrete impl method', () => {
    expect(callTargetsFrom('pick_beta')).toEqual([`Function:${ITEMS_FILE}:ItemB.tag#0`]);
  });

  it('requires evidence for Self even when only one implementation is indexed', () => {
    expect(callTargetsFrom('unresolved_factory')).toEqual([]);
    expect(callTargetsFrom('qualified_factory')).toEqual([`Function:${ITEMS_FILE}:ItemB.make#0`]);
  });

  it('distinguishes an ordinary argument from self even with a local impl or an extra argument', () => {
    expect(callTargetsFrom('no_receiver')).toEqual([]);
    expect(callTargetsFrom('extra_argument')).toEqual([]);
    expect(callTargetsFrom('chosen_factory')).toEqual([`Function:${LIB_FILE}:Output.build#1`]);
  });

  it('does not fall back to a unique impl with a different trait argument', () => {
    expect(callTargetsFrom('matching')).toEqual([`Function:${LIB_FILE}:Input.decode#0`]);
    for (const caller of ['wrong_argument', 'unknown_argument', 'wrong_turbofish']) {
      expect(callTargetsFrom(caller)).toEqual([]);
    }
  });

  it('does not erase a mismatched or unknown receiver argument when only one impl exists', () => {
    expect(callTargetsFrom('matching_receiver')).toHaveLength(1);
    for (const caller of ['wrong_receiver', 'wrong_explicit', 'unknown_receiver']) {
      expect(callTargetsFrom(caller)).toEqual([]);
    }
  });

  it('keeps receiver evidence local to each call in a block', () => {
    expect(callTargetsFrom('mixed_calls')).toEqual([`Function:${ITEMS_FILE}:ItemB.shared#0`]);
  });

  it('uses the trait path written in both the impl and the qualified call', () => {
    expect(callTargetsFrom('qualified_trait')).toEqual([`Function:${ITEMS_FILE}:ItemA.stamp#0`]);
    expect(callTargetsFrom('wrong_trait')).toEqual([]);
  });

  it('keeps the parameter in scope until a shadowing let is complete', () => {
    expect(callTargetsFrom('before_shadow')).toEqual([`Function:${ITEMS_FILE}:ItemA.shared#0`]);
    expect(callTargetsFrom('after_shadow')).not.toContain(`Function:${ITEMS_FILE}:ItemA.shared#0`);
  });

  it('selects the receiver implementation when multiple types implement the trait', () => {
    expect(callTargetsFrom('pick_shared')).toEqual(['Function:src/items.rs:ItemA.shared#0']);
    expect(callTargetsFrom('pick_borrowed')).toEqual(['Function:src/items.rs:ItemB.shared#0']);
  });

  it('suppresses Trait::method when the receiver type is ambiguous', () => {
    expect(callTargetsFrom('pick_ambiguous_shared')).toEqual([]);
  });

  it('suppresses unresolved <Unknown as Trait>::method rather than falling back by bare name', () => {
    expect(callTargetsFrom('pick_unknown_ufcs')).toEqual([]);
  });
});
