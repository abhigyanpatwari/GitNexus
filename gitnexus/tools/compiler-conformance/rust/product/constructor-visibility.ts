import assert from 'node:assert/strict';
import { compareCodeUnits } from '../../../../src/lib/utils.js';
import { describe, expect, it, useFixture, type PipelineResult } from '../../support/fixtures.js';

function calls(result: PipelineResult, from: string) {
  expect(result.graph.getNode(from), from).toBeDefined();
  return [...result.graph.iterRelationships()]
    .filter((edge) => edge.type === 'CALLS' && edge.sourceId === from)
    .map((edge) => edge.targetId)
    .sort(compareCodeUnits);
}

const files = {
  'Cargo.toml': '[package]\nname="ctor_visibility"\nversion="0.1.0"\nedition="2021"\n',
  'src/lib.rs': 'mod types; mod build; mod consumer; mod other;',
  'src/types.rs': 'pub struct Part(pub u8, u8);',
  'src/build.rs': 'pub fn Part(_: u8, _: u8) -> u8 { 22 }',
  'src/other.rs': 'pub fn Part(_: u8, _: u8) -> u8 { 90 }',
  'src/consumer.rs':
    'use crate::build::*; use crate::types::*; pub fn probe() -> u8 { Part(1, 2) }',
};

const collision = {
  'Cargo.toml': '[package]\nname="ctor_collision"\nversion="0.1.0"\nedition="2021"\n',
  'src/lib.rs': 'mod records; mod fabrication; mod consumer;',
  'src/records.rs': 'pub struct Bolt(pub u8); impl Bolt { pub fn tick(&self) -> u8 { 71 } }',
  'src/fabrication.rs': 'pub fn Bolt(_: u8) -> u8 { 72 }',
  // Compiler-negative: E0659 for Bolt(3). The type annotation is legal.
  'src/consumer.rs': `use crate::records::*; use crate::fabrication::*;
pub fn illegal_constructor() { let _ = Bolt(3); }
pub fn legal_type(chosen: &Bolt) -> u8 { chosen.tick() }`,
};

for (const withManifest of [true, false]) {
  const mode = withManifest ? 'with a manifest' : 'from the file layout';
  const inMode = (fixture: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(fixture).filter(([path]) => withManifest || path !== 'Cargo.toml'),
    );
  describe(`tuple constructor namespace ${mode}`, () => {
    const valid = useFixture('rust-private-tuple-field', inMode(files));
    const invalid = useFixture('rust-tuple-value-ambiguity', inMode(collision));
    it('does not import the private constructor alongside the public type', () => {
      expect(calls(valid(), 'Function:src/consumer.rs:probe')).toEqual([
        'Function:src/build.rs:Part',
      ]);
    });
    it('requires a captured caller when checking a refusal', () => {
      assert.throws(
        () => calls(invalid(), 'Function:src/consumer.rs:missing_caller'),
        /Function:src\/consumer\.rs:missing_caller/u,
      );
    });
    it('refuses the ambiguous value even when there is just one same-named function', () => {
      expect(calls(invalid(), 'Function:src/consumer.rs:illegal_constructor')).toEqual([]);
      expect(calls(invalid(), 'Function:src/consumer.rs:legal_type')).toEqual([
        'Function:src/records.rs:Bolt.tick#0',
      ]);
    });
  });
}

describe('tuple variants imported from an enum', () => {
  const result = useFixture('rust-enum-glob-constructor', {
    'src/lib.rs': 'mod wire; mod decoy; mod read;',
    'src/wire.rs': 'pub enum Frame { Bits(u8) } impl Frame { pub fn describe(&self) -> u8 { 7 } }',
    'src/decoy.rs':
      'pub struct Idle; pub fn Bits(_: u8) -> Idle { Idle } impl Idle { pub fn describe(&self) -> u8 { 9 } }',
    'src/read.rs':
      'use crate::wire::Frame::*; pub fn witness() -> u8 { let packet = Bits(7); packet.describe() }',
  });
  it('uses the variant constructor and its own enum method', () => {
    expect(calls(result(), 'Function:src/read.rs:witness')).toEqual([
      'Constructor:src/wire.rs:Frame.Bits',
      'Function:src/wire.rs:Frame.describe#0',
    ]);
  });
});

describe('explicit type beside conflicting glob values', () => {
  const result = useFixture('rust-type-alias-value-collision', {
    'src/lib.rs': 'mod types; mod left; mod right; mod barrel; mod read;',
    'src/types.rs': 'pub struct Unit {} impl Unit { pub fn marker(&self) -> u8 { 9 } }',
    'src/left.rs': 'pub fn X(_: u8) -> u8 { 1 }',
    'src/right.rs': 'pub fn X(_: u8) -> u8 { 2 }',
    'src/barrel.rs':
      'pub use crate::types::Unit as X; pub use crate::left::*; pub use crate::right::*;',
    // Compiler-negative E0659. The type alias is legal and both values are ambiguous.
    'src/read.rs':
      'use crate::barrel::*; pub fn probe(x: &X) -> u8 { x.marker() } pub fn ambiguous() -> u8 { X(7) }',
  });
  it('resolves the explicit type and refuses both value targets', () => {
    expect(calls(result(), 'Function:src/read.rs:probe')).toEqual([
      'Function:src/types.rs:Unit.marker#0',
    ]);
    expect(calls(result(), 'Function:src/read.rs:ambiguous')).toEqual([]);
  });
});
