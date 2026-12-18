import type { Match, Operand } from './constructor-conversions.js';
import { isCsharpReservedTypeKeyword } from './identifiers.js';

// Only these framework declarations participate in the modeled array, collection and span conversions.
const array = 'System.Array';
const span = 'System.Span`1';
export const readSpan = 'System.ReadOnlySpan`1';

// A literal denotes the framework type even when a source declaration shadows its spelling.
export const utf8StringLiteral = 'utf8-string-literal';
const legacy = 'System.Collections.';
const enumerable = legacy + 'IEnumerable';
const collection = legacy + 'ICollection';
const list = legacy + 'IList';
const generic = legacy + 'Generic.';
const sequence = generic + 'IEnumerable`1';
const mutableCollection = generic + 'ICollection`1';
const mutableList = generic + 'IList`1';
const readCollection = generic + 'IReadOnlyCollection`1';
const readList = generic + 'IReadOnlyList`1';
export const concreteList = generic + 'List`1';
const genericInterfaces = new Set([
  sequence,
  mutableCollection,
  mutableList,
  readCollection,
  readList,
]);
const nongenericInterfaces = [enumerable, collection, list];
/** Every array rank inherits these interfaces from System.Array. */
export const arrayCollections: ReadonlySet<string> = new Set([
  ...nongenericInterfaces,
  'System.ICloneable',
  legacy + 'IStructuralComparable',
  legacy + 'IStructuralEquatable',
]);
const comparable = 'System.IComparable';
const convertible = 'System.IConvertible';
const comparableOf = 'System.IComparable`1';
const equatableOf = 'System.IEquatable`1';
// Metadata names are checked against source declarations before use. The
// value is the required type argument, or an empty string for a non-generic interface.
export const stringInterfaces: ReadonlyMap<string, string> = new Map([
  [comparable, ''],
  [convertible, ''],
  ['System.ICloneable', ''],
  [enumerable, ''],
  [comparableOf, 'string'],
  [equatableOf, 'string'],
  [sequence, 'char'],
]);
const collectionTypes = new Set([
  array,
  span,
  readSpan,
  concreteList,
  ...genericInterfaces,
  ...arrayCollections,
  ...stringInterfaces.keys(),
]);
const namespaces = new Set(['System', 'System.Collections', 'System.Collections.Generic']);
const covariant = new Set([sequence, readCollection, readList]);
const implemented: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [array, arrayCollections],
  [concreteList, new Set([...genericInterfaces, ...nongenericInterfaces])],
  [list, new Set([collection, enumerable])],
  [collection, new Set([enumerable])],
  [sequence, new Set([enumerable])],
  [mutableCollection, new Set([sequence, enumerable])],
  [mutableList, new Set([mutableCollection, sequence, enumerable])],
  [readCollection, new Set([sequence, enumerable])],
  [readList, new Set([readCollection, sequence, enumerable])],
]);

export function implementsCollection(from: string, to: string): boolean {
  return implemented.get(from)?.has(to) === true;
}

/** Use these public metadata names only after ordinary lexical lookup reaches their namespace. */
export function frameworkCollectionMember(path: string): 'type' | 'namespace' | undefined {
  if (collectionTypes.has(path)) return 'type';
  return namespaces.has(path) ? 'namespace' : undefined;
}

export interface CollectionType {
  readonly path: string;
  readonly item?: Operand;
}

export function isSpanType(operand: Operand): boolean {
  const path = operand.collection?.path;
  return path === span || path === readSpan;
}

export function collectionOperand(name: string, collection: CollectionType): Operand {
  const { path, item } = collection;
  if (item && !item.identity) return { name, category: 'unknown' };
  const category = path === span || path === readSpan ? 'ref-like' : 'reference';
  const identity = item ? item.identity && path + '<' + item.identity + '>' : path;
  return { name, category, identity, collection };
}

type Convert = (from: Operand, to: Operand) => Match;

/** Covariant element conversions require identity or an implicit reference conversion.
 * In particular, boxing an int as object never converts an int[] to IEnumerable<object>. */
function elementConversion(from: Operand, to: Operand, variance: boolean, convert: Convert): Match {
  if (from.identity !== undefined && from.identity === to.identity) return 'applicable';
  if (!from.identity || !to.identity) return 'unknown';
  if (!variance || from.category !== 'reference' || to.category !== 'reference')
    return 'inapplicable';
  return convert(from, to);
}

function spanConversion(from: Operand, target: CollectionType, convert: Convert): Match {
  const readonly = target.path === readSpan;
  if (!target.item) return 'unknown';
  if (from.name === 'string') {
    return readonly && target.item.identity === 'char' ? 'applicable' : 'inapplicable';
  }
  const source = from.collection;
  const item = from.element ?? source?.item;
  if (!item) return 'inapplicable';
  if (from.rank !== '[]' && !(readonly && (source?.path === span || source?.path === readSpan)))
    return 'inapplicable';
  return elementConversion(item, target.item, readonly, convert);
}

function arrayInterface(
  from: Operand,
  item: Operand,
  target: CollectionType,
  convert: Convert,
): Match {
  if (target.path === array || arrayCollections.has(target.path)) return 'applicable';
  if (from.rank !== '[]' || !genericInterfaces.has(target.path)) return 'inapplicable';
  // C# permits the vector conversion to IList<T> and its base interfaces
  // (including ICollection<T>). Ordinary collection conversions below still
  // require identity for those invariant interfaces.
  return target.item ? elementConversion(item, target.item, true, convert) : 'unknown';
}

function declaredCollection(from: CollectionType, to: CollectionType, convert: Convert): Match {
  if (from.path !== to.path && !implementsCollection(from.path, to.path)) return 'inapplicable';
  if (!to.item) return 'applicable';
  if (!from.item) return 'unknown';
  return elementConversion(from.item, to.item, covariant.has(to.path), convert);
}

function stringCollection(target: CollectionType): Match {
  const required = stringInterfaces.get(target.path);
  return required !== undefined && (required === '' || target.item?.identity === required)
    ? 'applicable'
    : 'inapplicable';
}

function declaredInterfaceConversion(
  bases: Iterable<CollectionType>,
  target: CollectionType,
  convert: Convert,
): Match {
  for (const base of bases) {
    if (declaredCollection(base, target, convert) === 'applicable') return 'applicable';
  }
  // Unindexed metadata can still supply an interface.
  return 'unknown';
}

/** The value operands known here are primitives, Guid, tuples and enums.
 * Enums implement only the non-generic comparison and conversion interfaces.
 * For a generic interface, boxing must preserve the exact type argument. */
function boxedFrameworkInterface(from: Operand, target: CollectionType): Match {
  if (from.category === 'ref-like') return 'inapplicable';
  const enumeration = from.parts?.[0]?.type === 'Enum';
  if (from.category !== 'value' || !from.identity) return 'inapplicable';
  if (target.path === comparable) return 'applicable';
  if (target.path === convertible)
    return enumeration || isCsharpReservedTypeKeyword(from.identity)
      ? 'applicable'
      : 'inapplicable';
  if (enumeration || (target.path !== comparableOf && target.path !== equatableOf))
    return 'inapplicable';
  return target.item?.identity === from.identity ? 'applicable' : 'inapplicable';
}

export function collectionConversion(
  from: Operand,
  to: Operand,
  convert: Convert,
  frameworkInterfaces: () => Iterable<CollectionType>,
): Match | undefined {
  const target = to.collection;
  if (!target) {
    // An array never implements an interface newly declared in the indexed program.
    if (from.element && to.parts?.[0]?.type === 'Interface') return 'inapplicable';
    return undefined;
  }
  if (target.path === span || target.path === readSpan)
    return spanConversion(from, target, convert);
  if (from.element) return arrayInterface(from, from.element, target, convert);
  if (from.collection) return declaredCollection(from.collection, target, convert);
  if (from.name === 'string') return stringCollection(target);
  if (from.underlying) return convert(from.underlying, to);
  if (from.parts && from.parts[0]?.type !== 'Enum' && from.category !== 'ref-like')
    return declaredInterfaceConversion(frameworkInterfaces(), target, convert);
  return boxedFrameworkInterface(from, target);
}

/** An array or string can prefer a span over an interface without a conversion
 * from the ref struct itself to that interface. Exact expression types win first. */
export function spanConversionPreference(
  actual: Operand,
  left: Operand,
  right: Operand,
): number | undefined {
  const leftSpan = isSpanType(left);
  const rightSpan = isSpanType(right);
  if (leftSpan && rightSpan) {
    if (left.collection?.path === right.collection?.path) return undefined;
    if (left.collection?.item?.identity !== right.collection?.item?.identity) return 0;
    return left.collection?.path === readSpan ? 1 : -1;
  }
  if (leftSpan === rightSpan || (!actual.element && actual.name !== 'string')) return undefined;
  const rival = leftSpan ? right : left;
  if (rival.category !== 'reference' || (!rival.collection && rival.name !== 'object'))
    return undefined;
  return leftSpan ? 1 : -1;
}
