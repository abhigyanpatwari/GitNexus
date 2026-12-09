import { describe, expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';

const source = `#![allow(dead_code, unused_imports)]
use std::ops::Index;
struct User; impl User { fn save(&self) {} }
struct Other; impl Other { fn save(&self) {} }
struct Key;
impl Index<Key> for (User,User) { type Output = User; fn index(&self, _: Key)-> &User { &self.0 } }
fn valid_tuple(xs: (User,User), key: Key) { xs[key].save(); }
fn valid_box(xs: Box<[User;2]>) { xs[0].save(); }
fn valid_cast(xs: Vec<User>) { xs[1u32 as usize].save(); }
fn box_bool(xs: Box<[User;2]>) { xs[true].save(); }
fn tuple_int(xs: (User,User)) { xs[1].save(); }
fn raw_bool(xs: *const User) { xs[false].save(); }
fn string_int(xs: String) { xs[0].save(); }
fn vec_closure(xs: Vec<User>) { xs[|| 1].save(); }
fn vec_cast(xs: Vec<User>) { xs[1 as u32].save(); }
fn vec_huge(xs: Vec<User>) { xs[18446744073709551616usize].save(); }
const SHORT: u16 = 0;
const LONG: usize = 0;
fn short_key() -> u32 { 0 }
fn long_key() -> usize { 0 }
fn typed_const(xs: Vec<User>) { xs[SHORT].save(); }
fn typed_call(xs: Vec<User>) { xs[short_key()].save(); }
fn typed_function(xs: Vec<User>) { xs[long_key].save(); }
fn typed_const_ok(xs: Vec<User>) { xs[LONG].save(); }
fn typed_call_ok(xs: Vec<User>) { xs[long_key()].save(); }
#[allow(overflowing_literals)]
fn allowed_overflow(xs: Vec<User>) { xs[18446744073709551616usize].save(); }
fn box_out_of_bounds(xs: Box<[User;2]>) { xs[5].save(); }
fn array_out_of_bounds(xs: [User;0]) { xs[0usize].save(); }
#[allow(unconditional_panic)]
fn allowed_bounds(xs: Box<[User;2]>) { xs[0x5].save(); }`;

describe('Rust native index shapes', () => {
  const result = useFixture(
    'rust-builtin-index-shapes',
    { 'lib.rs': source },
    { workerPoolSize: 1, skipGraphPhases: true },
  );
  it('keeps compiler-bound targets and records the rejected reads and calls', () => {
    const calls = getRelationships(result(), 'CALLS').filter(({ target }) => target === 'save');
    for (const accepted of [
      'valid_box',
      'valid_cast',
      'typed_const_ok',
      'typed_call_ok',
      'allowed_overflow',
      'allowed_bounds',
    ])
      expect(calls.map((edge) => edge.source)).toContain(accepted);
    for (const line of [10, 11, 12, 13, 14, 15, 16, 21, 22, 23, 28, 29]) {
      const caller = /(?:fn|function) (\w+)/.exec(source.split('\n')[line - 1])?.[1];
      for (const kind of ['CALLS', 'ACCESSES'] as const) {
        expect(
          getRelationships(result(), kind).filter(
            (edge) => edge.source === caller && edge.target === 'save',
          ),
          caller,
        ).toEqual([]);
      }
      expect(
        result().resolutionOutcomes?.some(
          (outcome) =>
            outcome.kind === 'suppressed' &&
            outcome.reason === 'receiver-unresolved' &&
            outcome.name === 'save' &&
            outcome.range.startLine === line,
        ),
        caller,
      ).toBe(true);
    }
  });
});
