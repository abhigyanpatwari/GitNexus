import { expect, it, getRelationships, useFixture } from '../../support/fixtures.js';
const source = `#![allow(dead_code, unused_variables)]
use std::ops::Index;
struct User; impl User { fn save(&self)->i32 {1} }
struct Other; impl Other { fn save(&self)->i32 {2} }
#[derive(Hash,Eq,PartialEq)] struct Key;
enum Mode { A }
struct HashMap<K,V>(K,V);
impl<K,V> Index<K> for HashMap<K,V> {
    type Output=V;
    fn index(&self,_:K)->&V {&self.1}
}
struct Bag<V>(V); impl<V> Index<bool> for Bag<V> { type Output=V; fn index(&self,_:bool)->&V {&self.0} }
struct Foo(User); impl Index<usize> for Foo { type Output=User; fn index(&self,_:usize)->&User {&self.0} }
struct Generic<K,V>(std::marker::PhantomData<K>,V); impl<K,V> Index<K> for Generic<K,V> {type Output=V;fn index(&self,_:K)->&V{&self.1}}
struct Special<V>(V); impl<V> Index<bool> for Special<V>{type Output=V;fn index(&self,_:bool)->&V{&self.0}}
impl<V> Index<char> for Special<V>{type Output=V;fn index(&self,_:char)->&V{&self.0}}
fn wrong_bag(xs:Bag<User>)->i32 {xs[1].save()}
fn wrong_concrete(xs:&Foo)->i32 {xs[false].save()}
fn wrong_generic<K>(xs:Generic<K,User>)->i32 {xs[false].save()}
fn wrong_map<K,L>(xs:HashMap<K,User>,k:L)->i32 {xs[k].save()}
fn wrong_trait(xs:&dyn Index<usize,Output=User>)->i32 {xs[true].save()}
fn wrong_unit(xs:Vec<User>)->i32 {xs[Key].save()}
fn wrong_enum(xs:Vec<User>)->i32 {xs[Mode::A].save()}
fn wrong_borrow(xs:std::collections::HashMap<Key,User>)->i32 {xs["key"].save()}
fn good_bag(xs:Bag<User>)->i32 {xs[true].save()}
fn good_concrete(xs:&Foo)->i32 {xs[0].save()}
fn good_generic<K>(xs:Generic<K,User>,k:K)->i32 {xs[k].save()}
fn good_map<K>(xs:HashMap<K,User>,k:K)->i32 {xs[k].save()}
fn good_trait(xs:&dyn Index<usize,Output=User>)->i32 {xs[0].save()}
fn good_overload(xs:Special<User>)->i32 {xs['c'].save()}
`;
const fixture = useFixture(
  'rust-declared-index-keys',
  { 'lib.rs': source },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('checks declared index types and preserves an applicable competing implementation', () => {
  const g = fixture();
  const saves = getRelationships(g, 'CALLS').filter((e) => e.target === 'save');
  for (const name of [
    'wrong_bag',
    'wrong_concrete',
    'wrong_generic',
    'wrong_map',
    'wrong_trait',
    'wrong_unit',
    'wrong_enum',
    'wrong_borrow',
  ]) {
    expect(
      saves.some((e) => e.source === name),
      name,
    ).toBe(false);
    const line = source.split('\n').findIndex((s) => s.includes('fn ' + name)) + 1;
    expect(
      g.resolutionOutcomes?.some(
        (o) => o.kind === 'suppressed' && o.name === 'save' && o.range.startLine === line,
      ),
      name,
    ).toBe(true);
  }
  for (const name of [
    'good_bag',
    'good_concrete',
    'good_generic',
    'good_map',
    'good_overload',
    'good_trait',
  ])
    expect(
      saves.some((e) => e.source === name),
      name,
    ).toBe(true);
});
const override = useFixture(
  'rust-local-index-on-vector',
  {
    'lib.rs': `use std::ops::Index;
pub struct Local;
pub struct Item; impl Item {pub fn save(&self)->i32{1}}
impl Index<Local> for Vec<Item>{type Output=Item; fn index(&self,_:Local)->&Item{&self[0]}}
pub fn actual(xs:Vec<Item>)->i32{xs[Local].save()}
`,
  },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('keeps an index implementation for a local key on a standard vector', () =>
  expect(
    getRelationships(override(), 'CALLS').some((e) => e.source === 'actual' && e.target === 'save'),
  ).toBe(true));
