/**
 * The module a Rust item's visibility reaches, relative to its file's module
 * (`SymbolDefinition.restrictedVisibility`): a glob outside it skips the item.
 */
import { describe, it, expect } from 'vitest';
import type { ParsedFile, Scope, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import {
  emitRustScopeCaptures,
  rustVisibilityAdmits,
} from '../../../../src/core/ingestion/languages/rust/index.js';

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
pub(in crate) fn explicit_crate() {}
pub(in a::b) fn edition_2015() {}
#[macro_export]
macro_rules! exported_macro { () => {}; }
macro_rules! local_macro { () => {}; }
pub mod r#type {
    pub(in super::r#type) fn raw_scoped() {}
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
    ['crate_wide', 'crate'],
    ['explicit_crate', 'crate'],
    ['edition_2015', 'crate::a::b'],
    ['exported_macro', undefined],
    ['local_macro', 'self'],
    ['raw_scoped', 'self::type'],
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
    ['Widget', undefined],
    // A method is no module item: impls decide where it is reachable.
    ['method', undefined],
  ])('%s is visible within %s', (name, expected) => {
    expect(restriction.has(name)).toBe(true);
    expect(restriction.get(name)).toBe(expected);
  });
});

describe('Rust visibility admission', () => {
  const mkScope = (
    id: ScopeId,
    filePath: string,
    parent: ScopeId | null,
    kind: Scope['kind'],
    modName?: string,
  ): Scope => ({
    id,
    parent,
    kind,
    range: { startLine: 1, startCol: 0, endLine: 50, endCol: 0 },
    filePath,
    bindings: new Map(),
    ownedDefs:
      modName === undefined
        ? []
        : [{ nodeId: `Namespace:${id}`, filePath, type: 'Namespace', qualifiedName: modName }],
    imports: [],
    typeBindings: new Map(),
  });

  const defIn = (filePath: string, restrictedVisibility?: string): SymbolDefinition => ({
    nodeId: `Function:${filePath}:item`,
    filePath,
    type: 'Function',
    qualifiedName: 'item',
    ...(restrictedVisibility === undefined ? {} : { restrictedVisibility }),
  });

  it('enforces inline-module restrictions within the same physical file', () => {
    const file = 'src/a.rs';
    const fileScope = 's:file';
    const innerScope = 's:inner';
    const childScope = 's:child';
    const siblingScope = 's:sibling';
    const rawScope = 's:raw';
    const parsedFiles: ParsedFile[] = [
      {
        filePath: file,
        moduleScope: fileScope,
        scopes: [
          mkScope(fileScope, file, null, 'Module'),
          mkScope(innerScope, file, fileScope, 'Namespace', 'inner'),
          mkScope(childScope, file, innerScope, 'Namespace', 'inner.child'),
          mkScope(siblingScope, file, fileScope, 'Namespace', 'other'),
          mkScope(rawScope, file, fileScope, 'Namespace', 'r#type'),
        ],
        parsedImports: [],
        localDefs: [],
        referenceSites: [],
      },
    ];

    const hidden = defIn(file, 'self::inner');
    expect(rustVisibilityAdmits(hidden, file, fileScope, parsedFiles)).toBe(false);
    expect(rustVisibilityAdmits(hidden, file, siblingScope, parsedFiles)).toBe(false);
    expect(rustVisibilityAdmits(hidden, file, innerScope, parsedFiles)).toBe(true);
    expect(rustVisibilityAdmits(hidden, file, childScope, parsedFiles)).toBe(true);

    const rawRestricted = defIn(file, 'self::r#type');
    expect(rustVisibilityAdmits(rawRestricted, file, rawScope, parsedFiles)).toBe(true);
    expect(rustVisibilityAdmits(rawRestricted, file, siblingScope, parsedFiles)).toBe(false);
  });

  it('enforces pub(crate) and Rust 2015 crate::... boundaries', () => {
    const crateItem = defIn('crates/a/src/m.rs', 'crate');
    expect(rustVisibilityAdmits(crateItem, 'crates/a/src/lib.rs')).toBe(true);
    expect(rustVisibilityAdmits(crateItem, 'crates/b/src/lib.rs')).toBe(false);

    const subItem = defIn('src/a/b/c.rs', 'crate::a::b');
    expect(rustVisibilityAdmits(subItem, 'src/a/b/peer.rs')).toBe(true);
    expect(rustVisibilityAdmits(subItem, 'src/a/other.rs')).toBe(false);

    // `pub(in crate::inner)` declared inside crate root `src/lib.rs`:
    // `mod inner` inside `src/lib.rs` is admitted; `mod other` in `src/lib.rs` is denied.
    const lib = 'src/lib.rs';
    const libScope = 's:lib';
    const libInnerScope = 's:lib:inner';
    const libOtherScope = 's:lib:other';
    const libParsed: ParsedFile[] = [
      {
        filePath: lib,
        moduleScope: libScope,
        scopes: [
          mkScope(libScope, lib, null, 'Module'),
          mkScope(libInnerScope, lib, libScope, 'Namespace', 'inner'),
          mkScope(libOtherScope, lib, libScope, 'Namespace', 'other'),
        ],
        parsedImports: [],
        localDefs: [],
        referenceSites: [],
      },
    ];
    const crateInlineItem = defIn(lib, 'crate::inner');
    expect(rustVisibilityAdmits(crateInlineItem, lib, libInnerScope, libParsed)).toBe(true);
    expect(rustVisibilityAdmits(crateInlineItem, lib, libOtherScope, libParsed)).toBe(false);
    expect(rustVisibilityAdmits(crateInlineItem, lib, libScope, libParsed)).toBe(false);
  });
});
