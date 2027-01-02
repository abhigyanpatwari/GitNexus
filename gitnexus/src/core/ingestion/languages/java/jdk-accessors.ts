import { ITERABLE_TYPES, MAP_TYPES } from './declared-type-captures.js';
import { UNKNOWN_JAVA_TYPE, type JavaReferenceType, type JavaType } from './overload-types.js';

/** What an accessor returns: a type argument of its receiver, or a JDK type of one. */
interface Accessor {
  /** Argument counts of the overloads that return it. Another count (the
   * `remove(Object)` of a collection, say) is a different method. */
  readonly arity: readonly number[];
  readonly argument: number;
  readonly wrapper?: string;
}
type Accessors = ReadonlyMap<string, Accessor>;

const ITERATOR = 'java.util.Iterator';
const LIST_ITERATOR = 'java.util.ListIterator';

const returning = (
  argument: number,
  methods: Readonly<Record<string, readonly number[]>>,
): [string, Accessor][] =>
  Object.entries(methods).map(([name, arity]) => [name, { arity, argument }]);

// The table does not repeat which collection declares which method: a call that
// compiles names a method its receiver has, and each name and argument count
// returns the same type argument in every JDK collection.
const COLLECTION: Accessors = new Map<string, Accessor>([
  ...returning(0, {
    get: [1],
    elementAt: [1],
    first: [0],
    last: [0],
    getFirst: [0],
    getLast: [0],
    firstElement: [0],
    lastElement: [0],
    element: [0],
    peek: [0],
    peekFirst: [0],
    peekLast: [0],
    poll: [0, 2],
    pollFirst: [0, 2],
    pollLast: [0, 2],
    pop: [0],
    take: [0],
    takeFirst: [0],
    takeLast: [0],
    remove: [0],
    removeFirst: [0],
    removeLast: [0],
  }),
  ['iterator', { arity: [0], argument: 0, wrapper: ITERATOR }],
  ['listIterator', { arity: [0, 1], argument: 0, wrapper: LIST_ITERATOR }],
]);
const MAP: Accessors = new Map<string, Accessor>([
  ...returning(0, { firstKey: [0], lastKey: [0] }),
  ...returning(1, { get: [1], getOrDefault: [2], remove: [1], computeIfAbsent: [2] }),
  ['keySet', { arity: [0], argument: 0, wrapper: 'java.util.Set' }],
  ['values', { arity: [0], argument: 1, wrapper: 'java.util.Collection' }],
]);

interface Family {
  readonly parameters: number;
  readonly accessors: Accessors;
}
const COLLECTION_FAMILY: Family = { parameters: 1, accessors: COLLECTION };
const MAP_FAMILY: Family = { parameters: 2, accessors: MAP };
const FAMILIES: ReadonlyMap<string, Family> = new Map<string, Family>([
  ...[...ITERABLE_TYPES].map((name): [string, Family] => [name, COLLECTION_FAMILY]),
  ...[...MAP_TYPES].map((name): [string, Family] => [name, MAP_FAMILY]),
  [ITERATOR, { parameters: 1, accessors: new Map(returning(0, { next: [0] })) }],
  [
    LIST_ITERATOR,
    { parameters: 1, accessors: new Map(returning(0, { next: [0], previous: [0] })) },
  ],
  [
    'java.util.Optional',
    {
      parameters: 1,
      accessors: new Map(
        returning(0, { get: [0], orElseThrow: [0, 1], orElse: [1], orElseGet: [1] }),
      ),
    },
  ],
]);
const ACCESSOR_NAMES: ReadonlySet<string> = new Set(
  [...FAMILIES.values()].flatMap(({ accessors }) => [...accessors.keys()]),
);

/** Whether a fully qualified name is a JDK type whose accessors are known here. */
export const isJdkContainer = (name: string): boolean => FAMILIES.has(name);

/** Whether any known accessor has this name; a cheap test before typing a receiver. */
export const isJdkAccessorName = (name: string): boolean => ACCESSOR_NAMES.has(name);

/** The type a JDK accessor call returns. A raw receiver, an unbounded or `super`
 * wildcard and any other method give no type. */
export function jdkAccessorResult(
  receiver: JavaReferenceType,
  method: string,
  argumentCount: number,
): JavaType {
  // A workspace type of the same qualified name declares its own methods.
  const family = receiver.sourceId === undefined ? FAMILIES.get(receiver.name) : undefined;
  const accessor = family?.accessors.get(method);
  if (
    accessor?.arity.includes(argumentCount) !== true ||
    receiver.arguments.length !== family?.parameters
  )
    return UNKNOWN_JAVA_TYPE;
  const argument = receiver.arguments[accessor.argument]!;
  if (accessor.wrapper !== undefined)
    return { kind: 'reference', name: accessor.wrapper, arguments: [argument] };
  // Reading through `? extends User` gives a `User` (JLS 5.1.10).
  return argument.kind === 'unknown' ? (argument.upperBound ?? argument) : argument;
}
