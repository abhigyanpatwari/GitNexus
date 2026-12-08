import type { TypeRef } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { goIteratorYieldTypes } from './range-iterator.js';
import { splitTopLevelGoList } from './generic-type-parameters.js';
import { canonicalGoTypeSpelling, normalizeGoReturnType } from './interpret.js';

export interface GoRangeType extends TypeRef {
  readonly rangeTypeArguments?: readonly GoRangeType[];
  readonly rangeVariables?: readonly (GoRangeType | null)[];
}

export interface GoRangeTemplate {
  readonly parameters: readonly string[];
  readonly underlying: SyntaxNode;
}

export function goRangeTypeParameters(list: SyntaxNode | null): string[] {
  return (
    list?.namedChildren.flatMap((declaration) =>
      declaration.childrenForFieldName('name').map((name) => name.text),
    ) ?? []
  );
}

export function goRangeTypeChild(node: SyntaxNode): SyntaxNode | null {
  return node.namedChildren.find((child) => child.type !== 'comment') ?? null;
}

function rangeTypeSpelling(type: TypeRef): string {
  return type.declaredSpelling ?? type.rawName;
}

export function rangeTypeAt(
  spelling: string,
  origin: TypeRef,
  rawName = normalizeGoReturnType(spelling),
): GoRangeType {
  return {
    rawName,
    declaredSpelling: spelling,
    declaredAtScope: origin.declaredAtScope,
    lookupPosition: origin.lookupPosition,
    source: 'annotation',
  };
}

export function rangeTypeApplication(spelling: string) {
  const open = spelling.indexOf('[');
  if (open < 1 || !spelling.endsWith(']')) return { name: spelling };
  return {
    name: spelling.slice(0, open),
    arguments: splitTopLevelGoList(spelling.slice(open + 1, -1)),
  };
}

type Substitution = ReadonlyMap<string, GoRangeType>;
type ResolvedChild = (node: SyntaxNode | null) => GoRangeType | undefined;

function substituteApplication(node: SyntaxNode, resolved: ResolvedChild, origin: TypeRef) {
  const name = node.childForFieldName('type')?.text;
  const list = node.childForFieldName('type_arguments');
  if (!name || !list) return undefined;
  const args: GoRangeType[] = [];
  for (const entry of list.namedChildren) {
    if (entry.type === 'comment') continue;
    const argument = resolved(goRangeTypeChild(entry));
    if (!argument) return undefined;
    args.push(argument);
  }
  const spelling = `${name}[${args.map(rangeTypeSpelling).join(',')}]`;
  return { ...rangeTypeAt(spelling, origin, name), rangeTypeArguments: args };
}

function substituteCollection(node: SyntaxNode, resolved: ResolvedChild, origin: TypeRef) {
  const element = node.childForFieldName('element') ?? node.childForFieldName('value');
  const value = resolved(element);
  if (!value) return undefined;
  const written = rangeTypeSpelling(value);
  if (node.type === 'map_type') {
    const key = resolved(node.childForFieldName('key'));
    if (!key) return undefined;
    return {
      ...rangeTypeAt(`map[${rangeTypeSpelling(key)}]${written}`, origin, value.rawName),
      rangeVariables: [key, value],
    };
  }
  const length = node.childForFieldName('length');
  if (node.type === 'channel_type') {
    const direction = node.children
      .filter((child) => !child.isNamed)
      .map((child) => child.type)
      .join('');
    return {
      ...rangeTypeAt(`${direction} ${written}`, origin, value.rawName),
      rangeVariables: direction === 'chan<-' ? [] : [value],
    };
  }
  return {
    ...rangeTypeAt(`[${length?.text ?? ''}]${written}`, origin, value.rawName),
    rangeVariables: [null, value],
  };
}

const COLLECTIONS = new Set(['map_type', 'slice_type', 'array_type', 'channel_type']);
const TYPE_ARGUMENT_LISTS = new Set(['type_arguments', 'type_elem']);
const NESTED_TYPES = new Set([
  ...COLLECTIONS,
  ...TYPE_ARGUMENT_LISTS,
  'generic_type',
  'parenthesized_type',
  'pointer_type',
]);

/** Each projected key or element stays anchored where that actual type was written.
 * Names in a package-qualified type never stand for a declaration parameter. */
function substituteRangeType(
  node: SyntaxNode,
  bindings: Substitution,
  origin: TypeRef,
  resolved: ResolvedChild,
): GoRangeType | undefined {
  if (TYPE_ARGUMENT_LISTS.has(node.type)) return undefined;
  if (node.type === 'type_identifier')
    return bindings.get(node.text) ?? rangeTypeAt(node.text, origin);
  if (node.type === 'parenthesized_type') return resolved(goRangeTypeChild(node));
  if (node.type === 'generic_type') return substituteApplication(node, resolved, origin);
  if (COLLECTIONS.has(node.type)) return substituteCollection(node, resolved, origin);
  if (node.type === 'pointer_type') return substitutePointer(node, resolved);
  if (
    node.type !== 'qualified_type' &&
    node
      .descendantsOfType('type_identifier')
      .some((part) => part.parent?.type !== 'qualified_type' && bindings.has(part.text))
  )
    return undefined;
  return rangeTypeAt(canonicalGoTypeSpelling(node.text), origin);
}

function substitutePointer(node: SyntaxNode, resolved: ResolvedChild) {
  const pointed = resolved(goRangeTypeChild(node));
  if (!pointed) return undefined;
  const spelling = rangeTypeSpelling(pointed);
  const pointer = rangeTypeAt(`*${spelling}`, pointed, pointed.rawName);
  if (spelling.startsWith('[') && !spelling.startsWith('[]'))
    return { ...pointer, rangeVariables: pointed.rangeVariables };
  return pointer;
}

export function instantiateGoRangeType(
  template: GoRangeTemplate,
  args: readonly GoRangeType[],
  origin: TypeRef,
) {
  const bindings = new Map<string, GoRangeType>();
  for (const [index, type] of args.entries()) {
    const name = template.parameters[index];
    if (name === undefined) return undefined;
    bindings.set(name, type);
  }
  const yielded = goIteratorYieldTypes(template.underlying);
  if (yielded) {
    if (bindings.has('bool')) return undefined;
    const variables: GoRangeType[] = [];
    for (const slot of yielded) {
      const type = instantiateRangeNode(slot, bindings, origin);
      if (!type) return undefined;
      variables.push(type);
    }
    return {
      ...rangeTypeAt(canonicalGoTypeSpelling(template.underlying.text), origin),
      rangeVariables: variables,
    };
  }
  return instantiateRangeNode(template.underlying, bindings, origin);
}

function instantiateRangeNode(underlying: SyntaxNode, bindings: Substitution, origin: TypeRef) {
  // Substitute children before their parent without recursing on source nesting.
  const nodes = [underlying];
  for (const node of nodes) {
    if (!NESTED_TYPES.has(node.type)) continue;
    for (const child of node.namedChildren) nodes.push(child);
  }
  const types = new Map<number, GoRangeType>();
  const resolved: ResolvedChild = (child) => (child === null ? undefined : types.get(child.id));
  for (const node of nodes.reverse()) {
    const type = substituteRangeType(node, bindings, origin, resolved);
    if (type) types.set(node.id, type);
  }
  return resolved(underlying);
}
