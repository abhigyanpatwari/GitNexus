import { describe, expect, it, getRelationships, useFixture } from '../../support/fixtures.js';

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

// Both modules export Vec<T>. The same argument User yields a fixed type
// in one and the supplied type parameter in the other.
describe('Rust sibling modules with shadowing index owners', () => {
  const result = useFixture(
    'rust-sibling-index-owners',
    {
      'lib.rs': `pub struct User;
impl User { pub fn save(&self) -> i32 { 1 } }
mod one {
  pub struct Address;
  impl Address { pub fn save(&self) -> i32 { 2 } }
  pub struct Vec<T>(T, Address);
  impl<T> std::ops::Index<bool> for Vec<T> {
    type Output = Address;
    fn index(&self, _: bool) -> &Address { &self.1 }
  }
}
mod two {
  use std::ops::Index;
  pub struct Vec<T>(T);
  impl<T> Index<usize> for Vec<T> {
    type Output = T;
    fn index(&self, _: usize) -> &T { &self.0 }
  }
}
mod unrelated {
  use other::Index;
  pub struct Vec<T>(T);
  impl<T> Index<usize> for Vec<T> {
    type Output = T;
    fn index(&self, _: usize) -> &T { &self.0 }
  }
}
mod a {
  use super::{one::*,User};
  pub fn first(xs: Vec<User>) -> i32 { xs[true].save() }
}
mod b {
  use super::{two::*,User};
  pub fn second(xs: Vec<User>) -> i32 { xs[0].save() }
}
mod c {
  use super::{unrelated::*,User};
  pub fn unproven(xs: Vec<User>) -> i32 { xs[0].save() }
}
pub fn standard(xs: Vec<User>) -> i32 { xs[0].save() }
`,
    },
    { workerPoolSize: 1, skipGraphPhases: true },
  );

  it('pairs each glob with its own Index::Output and leaves the prelude visible outside', () => {
    for (const kind of ['CALLS', 'ACCESSES'] as const) {
      const targets = getRelationships(result(), kind)
        .filter(({ target }) => target === 'save')
        .map(({ source, rel }) => [source, rel.targetId])
        .sort(([a], [b]) => a.localeCompare(b));
      expect(targets).toEqual([
        ['first', 'Function:lib.rs:one.Address.save#0'],
        ['second', 'Function:lib.rs:User.save#0'],
        ['standard', 'Function:lib.rs:User.save#0'],
      ]);
    }
  });
});
