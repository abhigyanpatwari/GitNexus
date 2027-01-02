import {
  describe,
  expect,
  getNodesByLabel,
  getRelationships,
  it,
  useFixture,
} from '../../../support/fixtures.js';

describe('Rust receivers unwrapped by the ? operator', () => {
  const result = useFixture(
    'rust-try-receivers',
    {
      'Cargo.toml': '[package]\nname = "tries"\nversion = "0.1.0"\nedition = "2021"\n',
      'src/models.rs': `pub struct User { pub home: Address }
pub struct Address;
pub struct Failure;
pub struct Decoy;
pub struct Repo { pub cached: Option<User> }
impl User { pub fn save(&self) {} pub fn parent(&self) -> Option<User> { None } pub fn itself(&self) -> &User { self } }
impl Address { pub fn print(&self) {} }
impl Failure { pub fn save(&self) {} pub fn report(&self) {} }
impl Decoy { pub fn save(&self) {} pub fn print(&self) {} }
impl Repo {
    pub fn open() -> Result<Self, Failure> { Ok(Repo { cached: None }) }
    pub fn find(&self) -> Result<User, Failure> { Err(Failure) }
}
pub fn lookup() -> Option<User> { None }
`,
      'src/results.rs': `use crate::models::Failure;
pub type Result<T> = std::result::Result<T, Failure>;
pub type Swapped<E, T> = std::result::Result<T, E>;
pub type Fixed = std::result::Result<crate::models::User, Failure>;
`,
      'src/mine.rs': `pub enum Result<T, E> { Good(T), Bad(E) }
pub type Shelf<T> = Vec<T>;
`,
      'src/lib.rs': `pub mod models; pub mod results; pub mod mine;
use models::{Address, Decoy, Failure, Repo, User, lookup};
use results::{Fixed, Swapped};
use std::io;
pub struct Counter;
pub trait Source { fn next_user(&self) -> Option<User>; }

impl Counter { fn find(&self) -> Option<Decoy> { None } fn maybe() -> Option<Decoy> { None } }
fn find() -> Result<User, Failure> { Err(Failure) }
fn maybe() -> Option<User> { None }
fn nested() -> Result<Option<User>, Failure> { Ok(None) }
fn boxed() -> Result<Box<User>, Failure> { Err(Failure) }
fn borrowed(u: &User) -> Option<&User> { Some(u) }
fn from_io() -> io::Result<User> { todo!() }
fn from_std() -> std::result::Result<User, Failure> { Err(Failure) }
fn aliased() -> results::Result<User> { Err(Failure) }
fn swapped() -> Swapped<Failure, User> { Err(Failure) }
fn fixed() -> Fixed { Err(Failure) }
fn own_enum() -> mine::Result<User, Failure> { todo!() }
fn shelf() -> mine::Shelf<User> { todo!() }
fn list() -> Option<Vec<User>> { None }
fn generic<T>() -> Option<T> { None }
fn plain() -> User { todo!() }
fn other() -> Option<Decoy> { None }
async fn later() -> Result<User, Failure> { Err(Failure) }

fn let_result() -> Result<(), Failure> { let u = find()?; u.save(); Ok(()) }
fn let_option() -> Option<()> { let u = maybe()?; u.save(); None }
fn let_mut() -> Option<()> { let mut u = maybe()?; u.save(); None }
fn chain_result() -> Result<(), Failure> { find()?.save(); Ok(()) }
fn chain_option() -> Option<()> { maybe()?.save(); None }
fn chain_lines() -> Option<()> {
    maybe()
        ?
        .save();
    None
}
fn let_io() -> io::Result<()> { let u = from_io()?; u.save(); Ok(()) }
fn chain_io() -> io::Result<()> { from_io()?.save(); Ok(()) }
fn let_std() -> Result<(), Failure> { let u = from_std()?; u.save(); Ok(()) }
fn let_alias() -> Result<(), Failure> { let u = aliased()?; u.save(); Ok(()) }
fn chain_alias() -> Result<(), Failure> { aliased()?.save(); Ok(()) }
fn let_swapped() -> Result<(), Failure> { let u = swapped()?; u.save(); Ok(()) }
fn let_fixed() -> Result<(), Failure> { let u = fixed()?; u.save(); Ok(()) }
fn let_boxed() -> Result<(), Failure> { let u = boxed()?; u.save(); Ok(()) }
fn let_borrowed(x: &User) -> Option<()> { let u = borrowed(x)?; u.save(); None }
fn twice() -> Option<()> { let u = nested().ok()??; u.save(); None }
fn twice_result() -> Result<(), Failure> { nested()??.save(); Ok(()) }
async fn let_await() -> Result<(), Failure> { let u = later().await?; u.save(); Ok(()) }
async fn chain_await() -> Result<(), Failure> { later().await?.save(); Ok(()) }
fn let_method(r: Repo) -> Result<(), Failure> { let u = r.find()?; u.save(); Ok(()) }
fn chain_method(r: &Repo) -> Result<(), Failure> { r.find()?.save(); Ok(()) }
fn chain_field(r: Repo) -> Option<()> { r.cached?.save(); None }
fn by_path() -> Result<models::User, Failure> { Err(Failure) }
fn let_by_path() -> Result<(), Failure> { let u = by_path()?; u.save(); Ok(()) }
mod inner {
    pub struct User;
    impl User { pub fn save(&self) {} }
    pub fn outer() -> Option<crate::models::User> { None }
    pub fn own() -> Option<self::User> { None }
}
fn let_outer() -> Option<()> { let u = inner::outer()?; u.save(); None }
fn let_own() -> Option<()> { let u = inner::own()?; u.save(); None }
fn let_imported() -> Option<()> { let u = lookup()?; u.save(); None }
fn let_path() -> Option<()> { let u = models::lookup()?; u.save(); None }
fn let_parameter(r: Result<User, Failure>) -> Result<(), Failure> { let u = r?; u.save(); Ok(()) }
fn let_variable() -> Result<(), Failure> { let r = find(); let u = r?; u.save(); Ok(()) }
fn let_bound<S: Source>(s: S) -> Option<()> { let u = s.next_user()?; u.save(); None }
fn constructed() -> Result<(), Failure> { let r = Repo::open()?; r.find()?.save(); Ok(()) }
fn several() -> Option<()> { maybe()?.parent()?.parent()?.save(); None }
fn again() -> Option<()> { let u = maybe()?; let u = u.parent()?; u.save(); None }
fn through_field() -> Option<()> { maybe()?.home.print(); None }
fn run(f: impl Fn() -> Option<()>) {}
fn in_closure() { run(|| { let u = maybe()?; u.save(); None }); }
fn in_loop() -> Option<()> { loop { let u = maybe()?; u.save(); } }

fn shadowed(u: Decoy) -> Option<()> { { let u = maybe()?; u.save(); } None }
fn outside(u: Decoy) -> Option<()> { { let u = maybe()?; } u.save(); None }
fn rebound() -> Option<()> { let u = maybe()?; let u = other()?; u.save(); None }
fn between() -> Option<()> { let u = other()?; u.print(); let u = maybe()?; u.save(); None }
fn decoy() -> Decoy { Decoy }
fn replaced_by_call() -> Option<()> { let u = maybe()?; u.save(); let u = decoy(); u.print(); None }
fn replaces_call() -> Option<()> { let u = decoy(); u.print(); let u = maybe()?; u.save(); None }
fn replaced() -> Option<()> { let u = maybe()?; let u = Decoy; u.save(); None }
fn local_source() -> Option<()> { fn maybe() -> Option<Decoy> { None } maybe()?.save(); None }

fn own_type() { let u = own_enum()?; u.save(); }
fn own_alias() { let u = shelf()?; u.save(); }
fn a_list() -> Option<()> { let u = list()?; u.save(); None }
fn a_parameter() -> Option<()> { let u = generic::<User>()?; u.save(); None }
fn no_wrapper() { let u = plain()?; u.save(); }
fn unknown() -> Option<()> { let u = missing()?; u.save(); missing()?.save(); None }
fn annotated() -> Option<()> { let u: Decoy = maybe()?; u.save(); None }
`,
    },
    { skipGraphPhases: true },
  );

  const calls = (caller: string) => {
    expect(getNodesByLabel(result(), 'Function')).toContain(caller);
    const targets = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.source === caller)
      .map((edge) => edge.rel.targetId.replace(/^\w+:src\/\w+\.rs:/, '').replace(/#\d+$/, ''));
    return [...new Set(targets)].filter((target) => /\.(save|print)$/.test(target)).sort();
  };

  it.each([
    'let_result',
    'let_option',
    'let_mut',
    'chain_result',
    'chain_option',
    'chain_lines',
    'let_io',
    'chain_io',
    'let_std',
    'let_alias',
    'chain_alias',
    'let_swapped',
    'let_fixed',
    'let_boxed',
    'let_borrowed',
    'twice_result',
    'let_await',
    'chain_await',
    'let_method',
    'chain_method',
    'chain_field',
    'let_by_path',
    'let_outer',
    'let_imported',
    'let_path',
    'let_parameter',
    'let_variable',
    'let_bound',
    'constructed',
    'several',
    'again',
    'in_closure',
    'in_loop',
    'shadowed',
  ])('links the call in %s to the success type', (caller) => {
    expect(calls(caller)).toEqual(['User.save']);
  });

  it('keeps types with one name in two modules apart', () => {
    expect(calls('let_own')).toEqual(['inner.User.save']);
  });

  it('reads a field of the unwrapped value', () => {
    expect(calls('through_field')).toEqual(['Address.print']);
  });

  it.each(['outside', 'rebound', 'replaced', 'local_source', 'annotated'])(
    'follows the value that is in scope in %s',
    (caller) => {
      expect(calls(caller)).toEqual(['Decoy.save']);
    },
  );

  it.each(['between', 'replaced_by_call', 'replaces_call'])(
    'types each of two variables with one name in %s',
    (caller) => {
      expect(calls(caller)).toEqual(['Decoy.print', 'User.save']);
    },
  );

  it.each(['own_type', 'own_alias', 'a_list', 'a_parameter', 'no_wrapper', 'unknown', 'twice'])(
    'leaves the call in %s without a target',
    (caller) => {
      expect(calls(caller)).toEqual([]);
    },
  );
});

describe('a Rust Result alias that puts its argument in the error place', () => {
  const result = useFixture(
    'rust-try-error-alias',
    {
      'Cargo.toml': '[package]\nname = "errors"\nversion = "0.1.0"\nedition = "2021"\n',
      'src/lib.rs': 'pub mod errors; pub mod full; pub mod short;\n',
      'src/errors.rs': `pub struct Bad;
impl Bad { pub fn save(&self) {} }
pub type Result<T> = std::result::Result<Bad, T>;
`,
      'src/full.rs': `pub struct User;
impl User { pub fn save(&self) {} }
fn find() -> Result<User, ()> { Ok(User) }
fn maybe() -> Option<User> { None }
fn full() -> Result<(), ()> { find()?.save(); Ok(()) }
fn option() -> Option<()> { maybe()?.save(); None }
`,
      'src/short.rs': `use crate::errors::*;
pub struct User;
impl User { pub fn save(&self) {} }
fn find() -> Result<User> { Ok(Bad) }
fn short() { if let Ok(bad) = find() { bad.save(); } }
`,
    },
    { skipGraphPhases: true },
  );

  it.each([
    ['full', 'full.rs:User.save'],
    ['option', 'full.rs:User.save'],
    ['short', 'errors.rs:Bad.save'],
  ])('links the call in %s to %s', (caller, target) => {
    const targets = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.source === caller)
      .map((edge) => edge.rel.targetId.replace(/^\w+:src\//, '').replace(/#\d+$/, ''));
    expect(targets.filter((id) => id.endsWith('.save'))).toEqual([target]);
  });
});
