import { expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';
const ordinary = `#![allow(dead_code,unused_variables)]
struct User; impl User{fn save(&self)->i32{1}}
struct Other; impl Other{fn save(&self)->i32{2}}
fn wrong_array(xs:[User;2])->i32{xs[0..1].save()}
fn wrong_boxed(xs:Box<[User;2]>)->i32{xs[0..1].save()}
fn wrong_text(xs:String)->i32{xs[0..1].save()}
fn wrong_deque(xs:std::collections::VecDeque<User>)->i32{xs[0..1].save()}
fn right_deque(xs:std::collections::VecDeque<User>)->i32{xs[0].save()}
fn right_entry(xs:[User;2])->i32{xs[0].save()}
fn right_nested(xs:[User;2])->i32{xs[0..1][0].save()}
`;
const traits = `#![allow(dead_code)]
struct Item; impl Item {fn save(&self)->i32{1}}
trait Save {fn save(&self)->i32;}
impl Save for [Item] {fn save(&self)->i32{2}}
impl Save for str {fn save(&self)->i32{3}}
fn on_slice(xs:[Item;2])->i32{xs[0..1].save()}
fn on_text(s:String)->i32{s[0..1].save()}
`;
const fixture = useFixture(
  'rust-index-range-members',
  { 'lib.rs': ordinary },
  { workerPoolSize: 1, skipGraphPhases: true },
);
const custom = useFixture(
  'rust-index-range-traits',
  { 'lib.rs': traits },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('keeps range projection reads separate from element methods', () => {
  const g = fixture();
  for (const kind of ['CALLS', 'ACCESSES'] as const) {
    const edges = getRelationships(g, kind).filter((e) => e.target === 'save');
    for (const name of ['wrong_array', 'wrong_boxed', 'wrong_text', 'wrong_deque'])
      expect(
        edges.some((e) => e.source === name),
        name,
      ).toBe(false);
  }
  const calls = getRelationships(g, 'CALLS');
  for (const name of ['right_entry', 'right_nested', 'right_deque'])
    expect(
      calls.some((e) => e.source === name && e.rel.targetId === 'Function:lib.rs:User.save#0'),
      name,
    ).toBe(true);
});
it('does not attribute slice and str trait overrides to the element’s inherent method', () => {
  for (const kind of ['CALLS', 'ACCESSES'] as const) {
    const edges = getRelationships(custom(), kind);
    for (const name of ['on_slice', 'on_text'])
      expect(
        edges.some((e) => e.source === name && e.rel.targetId === 'Function:lib.rs:Item.save#0'),
        name,
      ).toBe(false);
  }
});

const elementTrait = useFixture(
  'rust-index-trait-on-element',
  {
    'lib.rs': `#![allow(dead_code)]
struct Item;
trait Work { fn mark(&self)->i32 {1} }
impl Work for Item {}
fn wrong_slice(xs:[Item;2])->i32{xs[0..1].mark()}
fn good_item(xs:[Item;2])->i32{xs[0].mark()}
`,
  },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('keeps an element-only trait method off a range projection', () => {
  for (const kind of ['CALLS', 'ACCESSES'] as const)
    expect(
      getRelationships(elementTrait(), kind).some(
        (e) => e.source === 'wrong_slice' && e.target === 'mark',
      ),
    ).toBe(false);
  expect(
    getRelationships(elementTrait(), 'ACCESSES').some(
      (e) => e.source === 'good_item' && e.rel.targetId === 'Function:lib.rs:Work.mark#0',
    ),
  ).toBe(true);
});
