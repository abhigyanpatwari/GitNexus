import { rustIndexValidationElementType } from '../../../src/core/ingestion/languages/rust/index-operand.js';
import { expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';
const source = `#![allow(dead_code,unused_variables)]
use std::ops::Index;
use std::collections::HashMap;
struct User; impl User{fn save(&self)->i32{1}}
struct Other; impl Other{fn save(&self)->i32{2}}
struct Unit;
enum Flag{A}
struct Generic<K,V>(std::marker::PhantomData<K>,V);
impl<K,V> Index<K> for Generic<K,V>{type Output=V;fn index(&self,_:K)->&V{&self.1}}
fn wrong_closure<K>(xs:Generic<K,User>)->i32{(||xs[false].save())()}
fn wrong_pointer(xs:HashMap<*const User,User>)->i32{xs["x"].save()}
fn wrong_boxed(xs:Box<[User;2]>)->i32{xs[Unit].save()}
fn wrong_variant(xs:Box<[User;2]>)->i32{xs[Flag::A].save()}
fn good_closure<K>(xs:Generic<K,User>,k:K)->i32{(||xs[k].save())()}
fn good_pointer(xs:HashMap<*const User,User>,p:*const User)->i32{xs[&p].save()}
fn good_boxed(xs:Box<[User;2]>)->i32{xs[0].save()}
mod unrelated {pub const A:i32=1;}
fn good_glob<K>(xs:Generic<K,User>,k:K)->i32{use unrelated::*;xs[k].save()}
`;
const fixture = useFixture(
  'rust-index-composite-keys',
  { 'lib.rs': source },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('retains the declaring closure context, pointee and boxed slice when checking an index', () => {
  const g = fixture();
  for (const kind of ['CALLS', 'ACCESSES'] as const) {
    const edges = getRelationships(g, kind).filter((e) => e.target === 'save');
    for (const name of ['wrong_closure', 'wrong_pointer', 'wrong_boxed', 'wrong_variant'])
      expect(
        edges.some((e) => e.source === name),
        name,
      ).toBe(false);
  }
  const calls = getRelationships(g, 'CALLS').filter((e) => e.target === 'save');
  for (const name of ['good_closure', 'good_pointer', 'good_boxed'])
    expect(
      calls.some((e) => e.source === name),
      name,
    ).toBe(true);
});

it('keeps both references when a glob precedes a generic parameter of the exact key type', () => {
  for (const kind of ['CALLS', 'ACCESSES'] as const)
    expect(
      getRelationships(fixture(), kind).some(
        (e) => e.source === 'good_glob' && e.target === 'save',
      ),
      kind,
    ).toBe(true);
});

const delimiters = useFixture(
  'rust-index-type-delimiters',
  {
    'lib.rs': `#![deny(unconditional_panic)]
struct Item<const N:usize>;
struct Mark<const CH:char>;
impl Item<1>{fn save(&self)->u32{1}}
impl Mark<';'>{fn save(&self)->u32{2}}
fn good_block(xs:[Item<{ let n=1; n }>; 2])->u32{xs[0].save()}
fn good_char(xs:[Mark<';'>; 2])->u32{xs[0].save()}
fn bad_block(xs:[Item<{ let n=1; n }>; 2])->u32{xs[2].save()}
fn bad_char(xs:[Mark<';'>; 2])->u32{xs[2].save()}
`,
  },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('reads array bounds after a complete const argument or quoted character', () => {
  for (const element of ['Item<{ let n=1; n }>', "Mark<';'>"]) {
    const array = '[' + element + '; 2]';
    expect(
      rustIndexValidationElementType(array, {
        kind: 'index',
        operand: { kind: 'literal', value: '<ordinal>.0' },
      }),
    ).toBe(element);
  }
  const calls = getRelationships(delimiters(), 'CALLS');
  for (const name of ['bad_char', 'bad_block'])
    expect(
      calls.some((e) => e.source === name && e.target === 'save'),
      name,
    ).toBe(false);
});
