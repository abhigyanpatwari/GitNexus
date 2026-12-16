import { describe, expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';

describe('Rust parameter shadowing across scopes (#4483)', () => {
  const result = useFixture('rust-parameter-scopes', {
    'src/lib.rs': `pub struct Address;
impl Address { pub fn before(&self) {} pub fn after(&self) {} pub fn save(&self) {} }
pub struct User;
impl User { pub fn new() -> User { User } pub fn before(&self) {} pub fn after(&self) {} pub fn save(&self) {} }
pub fn control(l: &Address) { l.save(); }
pub fn let_after(l: &Address) { let l = User::new(); l.save(); }
pub fn call_before(l: &Address) { l.before(); let l = User::new(); l.save(); }
pub fn for_loop(l: &Address, users: Vec<User>) { l.before(); for l in users { l.save(); } l.after(); }
pub fn partial(l: &Address, flag: bool) { l.before(); if flag { let l = User::new(); l.save(); } l.after(); }
`,
  });

  it.each([
    { caller: 'control', targets: ['Function:src/lib.rs:Address.save#0'] },
    {
      caller: 'let_after',
      targets: ['Function:src/lib.rs:User.new#0', 'Function:src/lib.rs:User.save#0'],
    },
    {
      caller: 'call_before',
      targets: [
        'Function:src/lib.rs:Address.before#0',
        'Function:src/lib.rs:User.new#0',
        'Function:src/lib.rs:User.save#0',
      ],
    },
    {
      caller: 'for_loop',
      targets: [
        'Function:src/lib.rs:Address.after#0',
        'Function:src/lib.rs:Address.before#0',
        'Function:src/lib.rs:User.save#0',
      ],
    },
    {
      caller: 'partial',
      targets: [
        'Function:src/lib.rs:Address.after#0',
        'Function:src/lib.rs:Address.before#0',
        'Function:src/lib.rs:User.new#0',
        'Function:src/lib.rs:User.save#0',
      ],
    },
  ])('resolves every call in $caller', ({ caller, targets }) => {
    const calls = getRelationships(result(), 'CALLS')
      .filter(({ rel }) => rel.sourceId === `Function:src/lib.rs:${caller}`)
      .map(({ rel }) => rel.targetId);
    expect([...new Set(calls)].sort()).toEqual(targets);
  });
});
