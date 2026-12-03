/**
 * The module a Rust item's visibility reaches, relative to its file's module
 * (`SymbolDefinition.restrictedVisibility`): a glob outside it skips the item.
 */
import { describe, it, expect } from 'vitest';
import { emitRustScopeCaptures } from '../../../../src/core/ingestion/languages/rust/index.js';

const SOURCE = `fn private() {}
pub fn public() {}
pub(crate) fn crate_wide() {}
pub(self) fn own() {}
pub(super) fn parent() {}
pub(in super::super) fn grandparent() {}
pub(in crate::a) fn absolute() {}
pub(in super::super::a) fn back_to_parent() {}
pub mod m {
    fn inner_private() {}
    pub fn inner_public() {}
    pub(super) fn inner_parent() {}
    pub mod n {
        pub(in super::super) fn two_up() {}
        pub(in super::super::super) fn three_up() {}
        pub(in super::super::m) fn back_to_m() {}
    }
}
pub mod supervisor {
    pub mod k {
        pub(in super::super::supervisor) fn back_to_supervisor() {}
    }
}
pub(in a) fn legacy_relative() {}
pub mod r#type {
    pub(in crate::a::b::r#type) fn raw_path() {}
    fn raw_private() {}
}
pub struct Widget;
impl Widget {
    fn method() {}
}
`;

describe('Rust restricted visibility', () => {
  const restriction = new Map(
    emitRustScopeCaptures(SOURCE, 'src/a/b.rs')
      .filter((match) => match['@declaration.name'] !== undefined)
      .map((match) => [
        match['@declaration.name']!.text,
        match['@declaration.restricted-visibility']?.text,
      ]),
  );

  it.each([
    ['private', 'self'],
    ['public', undefined],
    // `pub(crate)` stops at its crate: a glob in another crate skips it.
    ['crate_wide', 'crate'],
    ['own', 'self'],
    ['parent', 'super'],
    ['grandparent', 'super::super'],
    ['absolute', 'crate::a'],
    // A qualified path keeps the segments that lead back down to an ancestor.
    ['back_to_parent', 'super'],
    ['m', undefined],
    ['inner_private', 'self::m'],
    ['inner_public', undefined],
    ['inner_parent', 'self'],
    ['two_up', 'self'],
    ['three_up', 'super'],
    ['back_to_m', 'self::m'],
    ['back_to_supervisor', 'self::supervisor'],
    // Rust 2015 reads a bare path from the crate root (2018 rejects one).
    ['legacy_relative', 'crate::a'],
    // `r#type` is the module `type`, whose files live in `type/`.
    ['raw_path', 'crate::a::b::type'],
    ['raw_private', 'self::type'],
    ['Widget', undefined],
    // A method is no module item: impls decide where it is reachable.
    ['method', undefined],
  ])('%s is visible within %s', (name, expected) => {
    expect(restriction.has(name)).toBe(true);
    expect(restriction.get(name)).toBe(expected);
  });
});
