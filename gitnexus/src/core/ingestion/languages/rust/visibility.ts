import type { SyntaxNode } from '../../utils/ast-helpers.js';

/** Strip Rust raw-identifier prefix (`r#type` → `type`). */
export function canonicalRustIdent(name: string): string {
  return name.startsWith('r#') ? name.slice(2) : name;
}

/** The inline modules (`mod a { mod b { … } }`) an item sits in; null if no module item. */
export function rustInlineModulePath(node: SyntaxNode): readonly string[] | null {
  const parent = node.parent;
  if (parent?.type === 'source_file') return [];
  const module = parent?.type === 'declaration_list' ? parent.parent : null;
  if (module?.type !== 'mod_item') return null;
  const outer = rustInlineModulePath(module);
  const name = module.childForFieldName('name')?.text;
  return outer === null || name === undefined ? null : [...outer, canonicalRustIdent(name)];
}

/** True when `#[macro_export]` immediately decorates `macro_definition`. */
function isMacroExported(node: SyntaxNode): boolean {
  let prev = node.previousNamedSibling;
  while (prev !== null) {
    if (prev.type === 'line_comment' || prev.type === 'block_comment') {
      prev = prev.previousNamedSibling;
      continue;
    }
    if (prev.type !== 'attribute_item') break;
    const attribute = prev.namedChildren[0];
    if (attribute?.type === 'attribute' && attribute.namedChildren[0]?.text === 'macro_export') {
      return true;
    }
    prev = prev.previousNamedSibling;
  }
  return false;
}

/**
 * `self`, `self::m…`, `super…`, `crate`, or `crate::…`: the module an item's
 * visibility reaches, relative to its file's module. Null when unrestricted
 * (`pub`, `#[macro_export]`).
 */
export function rustVisibilityRestriction(
  item: SyntaxNode,
  inline: readonly string[],
): string | null {
  if (item.type === 'macro_definition' && isMacroExported(item)) return null;
  const modifier = item.namedChildren.find((child) => child.type === 'visibility_modifier');
  const written = modifier?.text.replaceAll(/\s+/g, '');
  if (written === undefined || written === 'pub(self)') return relativeModule(['self'], inline);
  if (written === 'pub(super)') return relativeModule(['super'], inline);
  if (written === 'pub') return null;
  if (written === 'pub(crate)' || written === 'crate') return 'crate';
  if (written.startsWith('pub(in') && written.endsWith(')')) {
    const rawPath = written.slice('pub(in'.length, -1);
    const segments = rawPath.split('::').filter(Boolean).map(canonicalRustIdent);
    if (segments.length === 0) return null;
    if (segments[0] === 'crate') {
      return segments.length === 1 ? 'crate' : segments.join('::');
    }
    if (segments[0] === 'self' || segments[0] === 'super') {
      return relativeModule(segments, inline);
    }
    // Rust 2015 crate-relative `pub(in a::b)` (packages without edition default to 2015).
    return ['crate', ...segments].join('::');
  }
  return null;
}

/**
 * The module a `self`/`super` path names from inside the inline modules
 * `inline`, relative to the file's module. A path names an ancestor
 * (`pub(in super::super::m)`), so a name after `super` leads back down.
 */
function relativeModule(path: readonly string[], inline: readonly string[]): string {
  const module = [...inline];
  let ups = 0;
  for (const segment of path) {
    if (segment === 'super') {
      if (module.pop() === undefined) ups++;
    } else if (segment !== 'self') {
      if (ups > 0) ups--;
      else module.push(canonicalRustIdent(segment));
    }
  }
  if (ups > 0) return Array.from({ length: ups }, () => 'super').join('::');
  return ['self', ...module].join('::');
}
