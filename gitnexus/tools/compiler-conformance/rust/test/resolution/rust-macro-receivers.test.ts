import { expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';

const result = useFixture('rust-macro-receivers', {
  'Cargo.toml': `[package]
name = "macro-receivers"
version = "0.1.0"
edition = "2021"
`,
  'src/main.rs': `macro_rules! wrap { ($expr:expr) => { $expr } }
struct Outer;
impl Outer { fn process(&self) -> u8 { 9 } }
struct Local;
impl Local { fn process(&self) -> u8 { 3 } }
fn make() -> Local { Local }
fn inner(value: Outer) -> u8 {
    wrap!({ let value = make(); value.process() })
}
fn enclosing(value: Outer) -> u8 { wrap!(value.process()) }
fn both(value: Outer) -> u8 {
    wrap!({ let value = make(); value.process() }) + value.process()
}
fn blocked(value: Outer, make: fn() -> Local) -> u8 {
    wrap!({ let value = make(); value.process() })
}
fn outside() -> u8 {
    let value = make();
    wrap!({ value.process() })
}
fn other() -> Outer { Outer }
fn rebound() -> u8 {
    wrap!({ let value = other(); let value = make(); value.process() })
}
fn nested(value: Outer) -> u8 {
    wrap!(wrap!({ let value = make(); value.process() }))
}
fn raw_binding(value: Outer) -> u8 {
    wrap!({ let r#value = make(); value.process() })
}
fn raw_use(value: Outer) -> u8 {
    wrap!({ let value = r#make(); r#value.process() })
}
fn raw_factory() -> u8 {
    wrap!({ let r#make = || Outer; let value = make(); value.process() })
}
fn invoked() -> u8 { 9 }
fn r#named() -> u8 { 5 }
fn raw_item() -> u8 { wrap!(named()) }
fn raw_call() -> u8 { wrap!(r#invoked()) }
fn raw_local() -> u8 {
    let r#invoked = || 3;
    wrap!(invoked())
}
fn raw_rebound() -> u8 {
    let r#invoked = || 3;
    let invoked = || 4;
    wrap!(r#invoked())
}
fn raw_closure() -> u8 {
    wrap!({ let r#invoked = || 3; wrap!(invoked()) })
}
fn raw_pattern() -> bool {
    matches!(Some(|| 3), Some(r#invoked) if invoked() == 3)
}
struct Build {}
impl Build { fn revision() -> u8 { 8 } }
fn stamp() -> u8 { 3 }
fn qualified() -> u8 {
    wrap!({ let Build = 1; Build::revision() + Build })
}
fn nested_qualified() -> u8 {
    wrap!({ let r#Build = 2; wrap!(Build::revision()) + Build })
}
fn guard_qualified() -> bool {
    matches!(Some(8), Some(Build) if Build::revision() == Build)
}
fn type_and_value() -> u8 {
    wrap!({ type stamp = Build; wrap!(stamp()) })
}
fn receiver_and_type() -> u8 {
    wrap!({ let value = make(); type value = Outer; value.process() })
}
struct Alternate {}
impl Alternate { fn revision() -> u8 { 4 } }
fn type_only() -> u8 {
    wrap!({ type Build = Alternate; wrap!(Build::revision()) })
}
fn main() {
    assert_eq!(qualified(), 9);
    assert_eq!(nested_qualified(), 10);
    assert!(guard_qualified());
    assert_eq!(type_and_value(), 3);
    assert_eq!(receiver_and_type(), 3);
    assert_eq!(type_only(), 4);
    assert_eq!(raw_item(), 5);
    assert_eq!(raw_call(), 9);
    assert_eq!(raw_local(), 3);
    assert_eq!(raw_rebound(), 4);
    assert_eq!(raw_binding(Outer), 3);
    assert_eq!(raw_use(Outer), 3);
    assert_eq!(raw_factory(), 9);
    assert_eq!(raw_closure(), 3);
    assert!(raw_pattern());
    assert_eq!(invoked(), 9);
    assert_eq!(outside(), 3);
    assert_eq!(rebound(), 3);
    assert_eq!(nested(Outer), 3);
    assert_eq!(inner(Outer), 3);
    assert_eq!(enclosing(Outer), 9);
    assert_eq!(both(Outer), 12);
    assert_eq!(blocked(Outer, make), 3);
}
`,
});

it('keeps type paths separate from value calls across macro arguments and guards', () => {
  const calls = getRelationships(result(), 'CALLS');
  const targets = (caller: string) =>
    calls
      .filter((edge) => edge.source === caller && ['revision', 'stamp'].includes(edge.target))
      .map((edge) => edge.rel.targetId);
  for (const caller of ['qualified', 'nested_qualified', 'guard_qualified']) {
    expect(targets(caller)).toEqual(['Function:src/main.rs:Build.revision#0']);
  }
  expect(targets('type_and_value')).toEqual(['Function:src/main.rs:stamp']);
  // The macro-local type alias is invisible at the invocation site.
  expect(targets('type_only')).not.toContain('Function:src/main.rs:Build.revision#0');
});

it('keeps the factory receiver local to the evaluated macro argument', () => {
  const calls = getRelationships(result(), 'CALLS');
  const owners = (caller: string) =>
    calls
      .filter((edge) => edge.source === caller && edge.target === 'process')
      .map((edge) => edge.rel.targetId)
      .sort();
  expect(owners('enclosing')).toEqual(['Function:src/main.rs:Outer.process#0']);
  expect(owners('receiver_and_type')).toEqual(['Function:src/main.rs:Local.process#0']);
  for (const caller of ['inner', 'outside', 'rebound', 'nested', 'raw_binding', 'raw_use']) {
    expect(owners(caller)).toEqual(['Function:src/main.rs:Local.process#0']);
  }
  expect(owners('both')).toEqual([
    'Function:src/main.rs:Local.process#0',
    'Function:src/main.rs:Outer.process#0',
  ]);
  expect(owners('blocked')).toEqual([]);
});

it('treats raw and plain spellings as the same binding in a macro expression or guard', () => {
  const calls = getRelationships(result(), 'CALLS');
  const targets = (caller: string) =>
    calls.filter((edge) => edge.source === caller).map((edge) => edge.target);
  expect(targets('main')).toContain('invoked');
  expect(targets('raw_closure')).not.toContain('invoked');
  expect(targets('raw_pattern')).not.toContain('invoked');
  expect(targets('raw_factory')).not.toContain('make');
  expect(targets('raw_factory')).not.toContain('process');
});

it('looks up the nearest binding across raw spellings outside the macro too', () => {
  const calls = getRelationships(result(), 'CALLS');
  function target(caller: string) {
    const matches = calls.filter((edge) => edge.source === caller);
    expect(matches).toHaveLength(1);
    return matches[0].rel.targetId;
  }
  expect(target('raw_item')).toBe('Function:src/main.rs:r#named');
  expect(target('raw_call')).toBe('Function:src/main.rs:invoked');
  expect(target('raw_local')).toContain(':raw_local.r#invoked@');
  expect(target('raw_rebound')).toContain(':raw_rebound.invoked@');
});

const invalid = useFixture('rust-macro-receiver-missing-member', {
  'src/lib.rs': `macro_rules! wrap { ($expr:expr) => { $expr } }
struct Outer;
impl Outer { fn process(&self) {} }
struct Local;
fn make() -> Local { Local }
fn missing(value: Outer) {
    wrap!({ let value = make(); value.process() })
}`,
});

it('refuses a member missing from the selected return type even when an outer binding has it', () => {
  const calls = getRelationships(invalid(), 'CALLS').filter((edge) => edge.source === 'missing');
  expect(calls.map((edge) => edge.target)).toEqual(['make']);
});
