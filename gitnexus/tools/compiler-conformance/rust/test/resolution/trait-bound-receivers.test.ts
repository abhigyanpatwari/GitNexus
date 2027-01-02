import {
  describe,
  expect,
  getNodesByLabel,
  getRelationships,
  it,
  useFixture,
} from '../../../support/fixtures.js';

describe('Rust receivers typed by a trait bound', () => {
  const result = useFixture(
    'rust-trait-bound-receivers',
    {
      'Cargo.toml': '[package]\nname = "bounds"\nversion = "0.1.0"\nedition = "2021"\n',
      'src/traits.rs': `pub trait Loud { fn shout(&self); }
pub trait Calm { fn rest(&self); }
`,
      'src/lib.rs': `pub mod traits;
use traits::Calm;
pub trait Speaker { fn speak(&self); fn greet(&self) {} fn len(&self) -> usize { 0 } fn make() -> Self where Self: Sized; }
pub trait Rival { fn speak(&self); fn argue(&self); }
pub struct Loud;
impl Loud { pub fn shout(&self) {} }
pub struct Decoy;
impl Decoy { pub fn speak(&self) {} pub fn rest(&self) {} }
pub struct Dog;
impl Dog { pub fn bark(&self) {} pub fn take(self) {} }
impl Speaker for Dog { fn speak(&self) {} fn make() -> Self { Dog } }

pub fn inline_bound<T: Speaker>(t: T) { t.speak(); }
pub fn provided_method<T: Speaker>(t: T) { t.greet(); }
pub fn where_bound<T>(t: T) where T: Speaker { t.speak(); }
pub fn shared_ref<T: Speaker>(t: &T) { t.speak(); }
pub fn mutable_ref<T: Speaker>(t: &mut T) { t.speak(); }
pub fn boxed<T: Speaker>(t: Box<T>) { t.speak(); }
pub fn impl_trait(t: impl Speaker) { t.speak(); }
pub fn impl_trait_ref(t: &impl Speaker) { t.speak(); }
pub fn dyn_ref(t: &dyn Speaker) { t.speak(); }
pub fn dyn_box(t: Box<dyn Speaker>) { t.speak(); }
pub fn two_bounds<T: Speaker + Calm>(t: T) { t.speak(); t.rest(); }
pub fn two_clauses<T: Speaker>(t: T) where T: Calm { t.speak(); t.rest(); }
pub fn two_impl_bounds(t: impl Speaker + Calm) { t.speak(); t.rest(); }
pub fn two_impl_bounds_ref(t: &mut (impl Speaker + Calm)) { t.speak(); t.rest(); }
pub fn marker_bounds<T: Speaker + Send + ?Sized + 'static>(t: &T) { t.speak(); }
pub fn repeated_bound<T: Speaker>(t: T) where T: Speaker { t.speak(); }
pub fn path_bound<T: crate::traits::Loud>(t: T) { t.shout(); }
pub fn path_impl(t: impl traits::Loud + Send) { t.shout(); }
pub fn higher_ranked<T: for<'a> Calm>(t: T) { t.rest(); }
pub fn commented<T>(t: T) where T: /* first */ Calm
    + Send { t.rest(); }
pub fn moved<T: Speaker>(t: T) { let u = t; u.speak(); }
pub fn captured<T: Speaker>(t: T) { [1].iter().for_each(|_| t.speak()); }
pub fn elements<T: Speaker>(ts: Vec<T>) { for t in ts { t.speak(); } }
pub async fn asynchronous<T: Speaker>(t: T) { t.speak(); }
pub fn hides_struct<Dog: Calm>(d: Dog) { d.rest(); d.bark(); }

pub struct Holder<T> { inner: T }
impl<T: Speaker> Holder<T> {
    pub fn impl_bound(&self, t: T) { t.speak(); }
    pub fn method_clause(&self, t: T) where T: Calm { t.speak(); t.rest(); }
    pub fn own_parameter<U: Calm>(&self, u: U) { u.rest(); }
    pub fn into_inner(self) -> T { self.inner }
}
impl<T: Speaker> Calm for T { fn rest(&self) { self.speak(); } }

pub fn rival_bounds<T: Speaker + Rival>(t: T) { t.speak(); t.argue(); }
pub fn rival_clause<T: Speaker>(t: T) where T: Rival { t.speak(); }
pub fn rival_impl(t: impl Speaker + Rival) { t.speak(); }
pub fn unbounded<T>(t: T) { t.speak(); }
pub fn external_bound<T: Clone + std::fmt::Display>(t: T) { t.speak(); }
pub fn container<T: Speaker>(ts: Vec<T>) { ts.len(); }
pub fn optional<T: Speaker>(t: Option<T>) { t.speak(); }
pub fn shadowed<T: Speaker>(t: T) { let t = Dog; t.bark(); t.speak(); }
pub fn outer<T: Speaker>(t: T) {
    fn nested<T: Calm>(t: T) { t.rest(); t.speak(); }
    nested(t);
}
pub fn make<T: Speaker>() -> T { T::make() }
pub fn chosen_type() { let d = make(); d.speak(); Dog::take(d); }
pub fn chosen_owner(h: Holder<Dog>) { let d = h.into_inner(); d.speak(); }
`,
    },
    { skipGraphPhases: true },
  );

  const calls = (caller: string) => {
    expect([
      ...getNodesByLabel(result(), 'Function'),
      ...getNodesByLabel(result(), 'Method'),
    ]).toContain(caller);
    const targets = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.source === caller)
      .map((edge) => edge.rel.targetId.replace(/^\w+:src\//, '').replace(/#\d+$/, ''));
    return [...new Set(targets)].sort();
  };
  const SPEAK = 'lib.rs:Speaker.speak';
  const REST = 'traits.rs:Calm.rest';

  it.each([
    ['inline_bound', [SPEAK]],
    ['provided_method', ['lib.rs:Speaker.greet']],
    ['where_bound', [SPEAK]],
    ['shared_ref', [SPEAK]],
    ['mutable_ref', [SPEAK]],
    ['boxed', [SPEAK]],
    ['impl_trait', [SPEAK]],
    ['impl_trait_ref', [SPEAK]],
    ['dyn_ref', [SPEAK]],
    ['dyn_box', [SPEAK]],
    ['two_bounds', [SPEAK, REST]],
    ['two_clauses', [SPEAK, REST]],
    ['two_impl_bounds', [SPEAK, REST]],
    ['two_impl_bounds_ref', [SPEAK, REST]],
    ['marker_bounds', [SPEAK]],
    ['repeated_bound', [SPEAK]],
    ['path_bound', ['traits.rs:Loud.shout']],
    ['path_impl', ['traits.rs:Loud.shout']],
    ['higher_ranked', [REST]],
    ['commented', [REST]],
    ['moved', [SPEAK]],
    ['captured', [SPEAK]],
    ['elements', [SPEAK]],
    ['asynchronous', [SPEAK]],
    ['hides_struct', [REST]],
    ['impl_bound', [SPEAK]],
    ['method_clause', [SPEAK, REST]],
    ['own_parameter', [REST]],
  ] as const)('links the calls in %s to the trait', (caller, targets) => {
    expect(calls(caller)).toEqual([...targets]);
  });

  it('reads the bound of a blanket impl through self', () => {
    expect(calls('rest')).toEqual([SPEAK]);
  });

  it.each(['rival_clause', 'rival_impl', 'unbounded', 'external_bound', 'container', 'optional'])(
    'leaves the call in %s without a target',
    (caller) => {
      expect(calls(caller)).toEqual([]);
    },
  );

  it('links only the method that one of two rival bounds declares', () => {
    expect(calls('rival_bounds')).toEqual(['lib.rs:Rival.argue']);
  });

  it('follows a local that shadows the parameter', () => {
    expect(calls('shadowed')).toEqual(['lib.rs:Dog.bark', 'lib.rs:Dog.speak']);
  });

  it('reads a nested function from its own parameter list', () => {
    expect(calls('nested')).toEqual([REST]);
  });

  it('does not name the trait where the caller chose the type', () => {
    expect(calls('chosen_type')).toEqual(['lib.rs:Dog.take', 'lib.rs:make']);
    expect(calls('chosen_owner')).toEqual(['lib.rs:Holder.into_inner']);
  });

  it('does not make the bound of a blanket impl implement the other trait', () => {
    const heritage = getRelationships(result(), 'IMPLEMENTS').map(
      (edge) => `${edge.source} -> ${edge.target}`,
    );
    expect(heritage).toContain('Dog -> Speaker');
    expect(heritage).not.toContain('Speaker -> Calm');
  });
});
