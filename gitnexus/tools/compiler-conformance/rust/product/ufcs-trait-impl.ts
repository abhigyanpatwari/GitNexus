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
pub mod provided;
use provided::Message;
use items::{Alpha, Beta, ItemA, ItemB, Shared};

macro_rules! override_text { () => { fn text(&self) -> i32 { 99 } }; }
impl Message for ItemA { override_text!(); }
impl Message for ItemB {}
pub fn supplied_by_macro(x: &ItemA) -> i32 { Message::text(x) }
pub fn default_in_another_file(x: &ItemB) -> i32 { <ItemB as Message>::text(x) }
pub fn repeated_default(x: &mut ItemB) -> i32 { Message::text(x) }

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

pub fn inherited(b: &ItemB) -> i32 { Shared::extra(b) }
pub fn inherited_explicit(b: &ItemB) -> i32 { <ItemB as Shared>::extra(b) }
pub fn inherited_borrowed(b: ItemB) -> i32 { Shared::extra(&b) }
pub fn overridden(a: &ItemA) -> i32 { Shared::extra(a) }
pub fn not_implemented(x: &Input) -> i32 { Shared::extra(x) }
pub fn not_implemented_explicit(x: &Input) -> i32 { <Input as Shared>::extra(x) }
pub fn missing_borrow(x: ItemB) -> i32 { Shared::extra(x) }
pub fn missing_receiver() -> i32 { Shared::extra() }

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
    fn fallback(&self) -> i32 { 8 }
    fn factory() -> i32 { 9 }
}
impl Decode<u8> for Input {
    fn decode(&self) -> i32 { 7 }
}
pub fn matching(x: &Input) -> i32 { <Input as Decode<u8>>::decode(x) }
pub fn wrong_argument(x: &Input) -> i32 { <Input as Decode<u16>>::decode(x) }
pub fn unknown_argument(x: &Input) -> i32 { <Input as Decode<Missing>>::decode(x) }
pub fn wrong_turbofish(x: &Input) -> i32 { Decode::<u16>::decode(x) }
pub fn default_for_u8(x: &Input) -> i32 { <Input as Decode<u8>>::fallback(x) }
pub fn default_for_u16(x: &Input) -> i32 { <Input as Decode<u16>>::fallback(x) }
pub fn inherited_factory() -> i32 { <Input as Decode<u8>>::factory() }
pub fn unbound_factory() -> i32 { Decode::<u8>::factory() }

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
    fn extra(&self) -> i32 { 12 }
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
    fn extra(&self) -> i32 { 13 }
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
          'src/provided.rs': 'pub trait Message { fn text(&self) -> i32 { 1 } }',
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

  it('uses the inherited body only for implementations without an override', () => {
    for (const caller of ['inherited', 'inherited_explicit', 'inherited_borrowed']) {
      expect(callTargetsFrom(caller)).toEqual([`Function:${ITEMS_FILE}:Shared.extra#0`]);
    }
    expect(callTargetsFrom('overridden')).toEqual([`Function:${ITEMS_FILE}:ItemA.extra#0`]);
  });

  it('preserves a trait-only file and does not infer a default across a macro override', () => {
    for (const caller of ['default_in_another_file', 'repeated_default']) {
      expect(callTargetsFrom(caller)).toEqual(['Function:src/provided.rs:Message.text#0']);
    }
    expect(callTargetsFrom('supplied_by_macro')).toEqual([]);
  });

  it('requires the right receiver and a matching implementation before using a default', () => {
    for (const caller of [
      'not_implemented',
      'not_implemented_explicit',
      'missing_borrow',
      'missing_receiver',
    ]) {
      expect(callTargetsFrom(caller)).toEqual([]);
    }
  });

  it('matches generic defaults and requires explicit Self for an associated function', () => {
    expect(callTargetsFrom('default_for_u8')).toEqual([`Function:${LIB_FILE}:Decode.fallback#0`]);
    expect(callTargetsFrom('default_for_u16')).toEqual([]);
    expect(callTargetsFrom('inherited_factory')).toEqual([`Function:${LIB_FILE}:Decode.factory#0`]);
    expect(callTargetsFrom('unbound_factory')).toEqual([]);
  });

  it('suppresses Trait::method when the receiver type is ambiguous', () => {
    expect(callTargetsFrom('pick_ambiguous_shared')).toEqual([]);
  });

  it('suppresses unresolved <Unknown as Trait>::method rather than falling back by bare name', () => {
    expect(callTargetsFrom('pick_unknown_ufcs')).toEqual([]);
  });
});
