import { describe, expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';

const source = `#![allow(dead_code, unused_imports)]
use std::collections::*;
struct User { score: i32 }
impl User { fn save(&self) {} }
struct Other;
impl Other { fn save(&self) {} }
fn valid(xs: Vec<User>) { xs[0].save(); }
fn wrong(xs: Vec<User>) { xs[true].save(); }
fn read(xs: Vec<User>) -> i32 { xs[true].score }
fn wrong_deque(xs: VecDeque<User>) { xs[false].save(); }
fn wrong_map(xs: HashMap<u32,User>) { xs[false].save(); }
fn nested(xs: Vec<Vec<User>>) { xs[0][true].save(); }
fn with_foreign(xs: &[User]) { use crate::own::*; xs[true].save(); }
mod own { pub struct Vec<T>(T); impl<T> std::ops::Index<bool> for Vec<T> { type Output = T; fn index(&self, _: bool) -> &T { &self.0 } } }
mod custom { use crate::own::*; use super::User; pub fn allowed(xs: Vec<User>) { xs[true].save(); } pub fn qualified(xs: std::vec::Vec<User>) { xs[true].save(); } }
fn grouped(xs: std::vec::Vec<User>) { xs[(true)].save(); }
fn borrow_literal(xs: std::vec::Vec<User>) { xs[&true].save(); }
fn wrong_str(xs: std::collections::HashMap<usize,User>) { xs["bad"].save(); }
fn correct_str(xs: std::collections::HashMap<String,User>) { xs["key"].save(); }
fn borrowed_str(xs: std::collections::HashMap<&str,User>) { xs["key"].save(); }`;

describe('Rust indices in the presence of glob imports', () => {
  const result = useFixture(
    'rust-index-globs',
    { 'lib.rs': source },
    { workerPoolSize: 1, skipGraphPhases: true },
  );
  it('only links calls selected by the prelude or the imported custom indexer', () => {
    const calls = getRelationships(result(), 'CALLS').filter(({ target }) => target === 'save');
    expect(new Set(calls.map(({ source }) => source))).toEqual(
      new Set(['allowed', 'borrowed_str', 'correct_str', 'valid']),
    );
    const reads = getRelationships(result(), 'ACCESSES').filter(({ source }) => source === 'read');
    expect(reads).toEqual([]);
  });
  it('records each rejected member even when its container came through a glob', () => {
    for (const [member, line] of [
      ['save', 8],
      ['score', 9],
      ['save', 10],
      ['save', 11],
      ['save', 12],
      ['save', 13],
      ['save', 15],
      ['save', 16],
      ['save', 17],
      ['save', 18],
    ] as const) {
      expect(
        result().resolutionOutcomes?.some(
          (outcome) =>
            outcome.kind === 'suppressed' &&
            outcome.reason === 'receiver-unresolved' &&
            outcome.name === member &&
            outcome.range.startLine === line,
        ),
        `${member} at ${line}`,
      ).toBe(true);
    }
  });
});
