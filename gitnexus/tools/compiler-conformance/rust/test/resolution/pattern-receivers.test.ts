import {
  describe,
  expect,
  getNodesByLabel,
  getRelationships,
  it,
  useFixture,
} from '../../../support/fixtures.js';

describe('Rust receivers bound by Some, Ok and Err patterns', () => {
  const result = useFixture(
    'rust-pattern-receivers',
    {
      'Cargo.toml': '[package]\nname = "patterns"\nversion = "0.1.0"\nedition = "2021"\n',
      'src/lib.rs': `use std::io;
pub struct User;
pub struct Failure;
pub struct Decoy;
pub struct Repo { cached: Option<User> }
pub enum Mine { Some(Decoy), Nothing }
impl User { pub fn save(&self) {} pub fn parent(&self) -> Option<User> { None } }
impl Failure { pub fn save(&self) {} }
impl Decoy { pub fn save(&self) {} pub fn parent(&self) -> Option<Decoy> { None } }
impl Repo {
    fn find(&self) -> Result<User, Failure> { Err(Failure) }
    fn if_field(&self) { if let Some(u) = &self.cached { u.save(); } }
    fn match_method(&self) { match self.find() { Ok(u) => u.save(), Err(_) => {} } }
}
fn maybe() -> Option<User> { None }
fn find() -> Result<User, Failure> { Err(Failure) }
fn nested() -> Result<Option<User>, Failure> { Ok(None) }
fn from_io() -> io::Result<User> { todo!() }
fn mine() -> Mine { Mine::Nothing }
fn list() -> Option<Vec<User>> { None }
fn other() -> Option<Decoy> { None }
async fn later() -> Option<User> { None }

fn if_some() { if let Some(u) = maybe() { u.save(); } }
fn if_ok() { if let Ok(u) = find() { u.save(); } }
fn if_path() { if let Option::Some(u) = maybe() { u.save(); } }
fn if_mut() { if let Some(mut u) = maybe() { u.save(); } }
fn if_ref() { if let Some(ref u) = maybe() { u.save(); } }
fn if_io() { if let Ok(u) = from_io() { u.save(); } }
fn if_nested() { if let Ok(Some(u)) = nested() { u.save(); } }
fn if_else_if() { if let Some(_) = other() {} else if let Some(u) = maybe() { u.save(); } }
fn if_chain(on: bool) { if on && let Some(u) = maybe() { u.save(); } }
fn if_inner_block() { if let Some(u) = maybe() { if true { u.save(); } } }
fn while_some() { while let Some(u) = maybe() { u.save(); } }
fn let_else() { let Some(u) = maybe() else { return; }; u.save(); }
fn let_else_ok() { let Ok(u) = find() else { return; }; u.save(); }
fn match_some() { match maybe() { Some(u) => u.save(), None => {} } }
fn match_block() { match maybe() { None => {} Some(u) => { u.save(); } } }
fn match_guard(on: bool) { match maybe() { Some(u) if on => u.save(), _ => {} } }
fn match_nested() { match nested() { Ok(Some(u)) => u.save(), _ => {} } }
fn match_try() -> Result<(), Failure> { match nested()? { Some(u) => u.save(), None => {} } Ok(()) }
async fn match_await() { match later().await { Some(u) => u.save(), None => {} } }
fn shadows(u: Decoy) { if let Some(u) = maybe() { u.save(); } }
fn following() { if let Some(u) = maybe() { if let Some(v) = u.parent() { v.save(); } } }
fn variable() { let r = maybe(); if let Some(u) = r { u.save(); } }

fn if_err() { if let Err(e) = find() { e.save(); } }
fn err_variable() { let r = find(); if let Err(e) = r { e.save(); } }

fn after(u: Decoy) { if let Some(u) = maybe() {} u.save(); }
fn in_else(u: Decoy) { if let Some(u) = maybe() {} else { u.save(); } }
fn other_arm(u: Decoy) { match maybe() { Some(u) => {} None => u.save() } }
fn else_branch(u: Decoy) { let Some(u) = maybe() else { u.save(); return; }; }
fn rebound() { if let Some(u) = maybe() { let u = Decoy; u.save(); } }
fn rebound_else() { let Some(u) = maybe() else { return; }; let u = Decoy; u.save(); }

fn both_arms() { match find() { Ok(u) => u.save(), Err(u) => u.save() } }

fn after_none() { if let Some(u) = maybe() {} u.save(); }
fn own_enum() { if let Some(u) = mine() { u.save(); } }
fn a_list() { if let Some(u) = list() { u.save(); } }
fn wrong_variant() { if let Ok(u) = maybe() { u.save(); } }
fn either() { match find() { Ok(u) | Err(u) => u.save() } }
fn unknown() { if let Some(u) = missing() { u.save(); } }
fn chain_name(a: Decoy) { if let Some(a) = maybe() && let Some(b) = a.parent() { b.save(); } }
`,
    },
    { skipGraphPhases: true },
  );

  const calls = (caller: string) => {
    expect([
      ...getNodesByLabel(result(), 'Function'),
      ...getNodesByLabel(result(), 'Method'),
    ]).toContain(caller);
    return getRelationships(result(), 'CALLS')
      .filter((edge) => edge.source === caller && edge.target === 'save')
      .map((edge) => edge.rel.targetId.replace(/^\w+:src\/lib\.rs:/, '').replace(/#\d+$/, ''))
      .sort();
  };

  it.each([
    'if_some',
    'if_ok',
    'if_path',
    'if_mut',
    'if_ref',
    'if_io',
    'if_nested',
    'if_else_if',
    'if_chain',
    'if_inner_block',
    'if_field',
    'while_some',
    'let_else',
    'let_else_ok',
    'match_some',
    'match_block',
    'match_guard',
    'match_nested',
    'match_try',
    'match_await',
    'match_method',
    'shadows',
    'following',
    'variable',
  ])('links the call in %s to the value taken out', (caller) => {
    expect(calls(caller)).toEqual(['User.save']);
  });

  it.each(['if_err', 'err_variable'])('links the call in %s to the error type', (caller) => {
    expect(calls(caller)).toEqual(['Failure.save']);
  });

  it.each(['after', 'in_else', 'other_arm', 'else_branch', 'rebound', 'rebound_else'])(
    'does not type the name outside its block in %s',
    (caller) => {
      expect(calls(caller)).toEqual(['Decoy.save']);
    },
  );

  it('gives one name its own type in each arm', () => {
    expect(calls('both_arms')).toEqual(['Failure.save', 'User.save']);
  });

  it.each(['after_none', 'own_enum', 'a_list', 'wrong_variant', 'either', 'unknown', 'chain_name'])(
    'leaves the call in %s without a target',
    (caller) => {
      expect(calls(caller)).toEqual([]);
    },
  );
});
