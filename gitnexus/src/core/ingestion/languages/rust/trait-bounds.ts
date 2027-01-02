/**
 * Type parameters with their trait bounds: `fn run<T: Speaker>(t: T)`, the same bound in
 * a `where` clause or on the impl, and `t: impl Speaker`, which declares a parameter that
 * has no name. Each item's list goes on its scope, where the shared type lookup reads it.
 */

import type { Capture } from 'gitnexus-shared';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { rustVisibilityTokens } from './visibility.js';

const GENERIC_ITEMS = new Set(['function_item', 'function_signature_item', 'impl_item']);

/** The path of the trait a bound names. Lifetimes, `?Sized` and `Fn(..)` name none here. */
function traitPath(bound: SyntaxNode): string | undefined {
  switch (bound.type) {
    case 'type_identifier':
      return bound.text;
    case 'scoped_type_identifier':
      return rustVisibilityTokens(bound);
    case 'generic_type':
    case 'higher_ranked_trait_bound': {
      const inner = bound.childForFieldName('type');
      return inner ? traitPath(inner) : undefined;
    }
    case 'tuple_type':
      return bound.namedChildCount === 1 ? traitPath(bound.namedChildren[0]) : undefined;
    default:
      return undefined;
  }
}

const boundPaths = (bounds: SyntaxNode | null): string[] =>
  bounds?.namedChildren.flatMap((bound) => traitPath(bound) ?? []) ?? [];

/** The bounds of `impl A + B`, or `undefined` for any other parameter type. */
function implTraitPaths(type: SyntaxNode): string[] | undefined {
  while (type.type === 'reference_type' || type.type === 'tuple_type') {
    const inner =
      type.type === 'reference_type'
        ? type.childForFieldName('type')
        : type.namedChildCount === 1
          ? type.namedChildren[0]
          : null;
    if (!inner) return undefined;
    type = inner;
  }
  const parts = type.type === 'bounded_type' ? type.namedChildren : [type];
  if (parts[0]?.type !== 'abstract_type') return undefined;
  const first = parts[0].childForFieldName('trait');
  return [...(first ? [first] : []), ...parts.slice(1)].flatMap((bound) => traitPath(bound) ?? []);
}

/** `$` cannot occur in a Rust name, so this meets nothing from the source. */
const implTraitName = ({ startPosition: { row, column } }: SyntaxNode): string =>
  `$impl${row}_${column}`;

function wherePredicates(item: SyntaxNode): { name: string; paths: string[] }[] {
  const clause = item.namedChildren.find((child) => child.type === 'where_clause');
  return (clause?.namedChildren ?? []).flatMap((predicate) => {
    const left = predicate.childForFieldName('left');
    if (predicate.type !== 'where_predicate' || left?.type !== 'type_identifier') return [];
    return [{ name: left.text, paths: boundPaths(predicate.childForFieldName('bounds')) }];
  });
}

function itemBounds(item: SyntaxNode): Map<string, string[]> {
  const bounds = new Map<string, string[]>();
  for (const parameter of item.childForFieldName('type_parameters')?.namedChildren ?? []) {
    const name = parameter.childForFieldName('name')?.text;
    if (parameter.type === 'type_parameter' && name)
      bounds.set(name, boundPaths(parameter.childForFieldName('bounds')));
  }
  let outer: Map<string, string[]> | undefined;
  for (const { name, paths } of wherePredicates(item)) {
    if (!bounds.has(name)) {
      // A method can add a bound to a parameter of its impl or trait.
      const owner = item.type === 'impl_item' ? null : (item.parent?.parent ?? null);
      outer ??= owner && /^(impl|trait)_item$/.test(owner.type) ? itemBounds(owner) : new Map();
      const inherited = outer.get(name);
      if (!inherited) continue;
      bounds.set(name, [...inherited]);
    }
    bounds.get(name)!.push(...paths);
  }
  for (const parameter of item.childForFieldName('parameters')?.namedChildren ?? []) {
    const type = parameter.childForFieldName('type');
    const paths = type && implTraitPaths(type);
    if (paths?.length) bounds.set(implTraitName(type!), paths);
  }
  return bounds;
}

/** The type parameters of a function or impl, as `<T: A + B, U>`, for its scope. */
export function rustScopeTypeParameters(item: SyntaxNode): Capture | undefined {
  if (!GENERIC_ITEMS.has(item.type)) return undefined;
  const bounds = itemBounds(item);
  if (bounds.size === 0) return undefined;
  const list = [...bounds].map(([name, paths]) =>
    paths.length ? `${name}: ${[...new Set(paths)].join(' + ')}` : name,
  );
  return syntheticCapture('@scope.type-parameters', item, `<${list.join(', ')}>`);
}

/** The type of a parameter declared `impl Trait`: the unnamed type parameter it stands for. */
export function rustImplTraitType(type: SyntaxNode): Capture | undefined {
  return implTraitPaths(type)?.length
    ? syntheticCapture('@type-binding.type', type, implTraitName(type))
    : undefined;
}
