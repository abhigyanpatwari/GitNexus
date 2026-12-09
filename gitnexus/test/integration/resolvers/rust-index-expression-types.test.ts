import { expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';
const source = `#![allow(dead_code, unused_imports)]
use std::collections::HashMap;
struct User; impl User { fn save(&self) {} }
struct Other; impl Other { fn save(&self) {} }
const F: f64 = 0.5;
fn wrong_format(xs: Vec<User>) { xs[format!("{}", 1)].save(); }
fn wrong_none(xs: Vec<User>) { xs[None::<usize>].save(); }
fn wrong_ptr(xs: Vec<User>) { xs[std::ptr::null::<User>()].save(); }
fn wrong_negative(xs: Vec<User>) { xs[-F].save(); }
fn wrong_generic<K>(xs: Vec<User>, k:K) { xs[k].save(); }
fn wrong_map(xs: HashMap<String,User>) { xs[format!("{}", 1)].save(); }
fn good_borrow(xs: HashMap<String,User>) { xs[&format!("{}", 1)].save(); }
fn good_generic<K: std::slice::SliceIndex<[User], Output=User>>(xs: Vec<User>, k:K) { xs[k].save(); }
mod local { use super::*; macro_rules! format { ($x:expr) => {0usize} } pub fn good_macro(xs:Vec<User>) { xs[format!(0)].save(); } }
`;
const result = useFixture(
  'rust-index-expression-types',
  { 'lib.rs': source },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('distinguishes standard return types and unbounded keys from custom macros and slice-index bounds', () => {
  const graph = result();
  const calls = getRelationships(graph, 'CALLS').filter((e) => e.target === 'save');
  for (const name of [
    'wrong_format',
    'wrong_none',
    'wrong_ptr',
    'wrong_negative',
    'wrong_generic',
    'wrong_map',
  ]) {
    expect(
      calls.some((e) => e.source === name),
      name,
    ).toBe(false);
    const line =
      source
        .split('\n')
        .findIndex((l) => l.startsWith('fn ' + name + '(') || l.startsWith('fn ' + name + '<')) + 1;
    expect(
      graph.resolutionOutcomes?.some(
        (o) => o.kind === 'suppressed' && o.name === 'save' && o.range.startLine === line,
      ),
      name,
    ).toBe(true);
  }
  for (const name of ['good_borrow', 'good_generic', 'good_macro'])
    expect(
      calls.some((e) => e.source === name),
      name,
    ).toBe(true);
});
