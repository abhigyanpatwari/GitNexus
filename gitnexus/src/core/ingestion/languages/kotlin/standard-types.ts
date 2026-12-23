export const BASIC_TYPES: ReadonlySet<string> = new Set([
  'Byte',
  'Short',
  'Int',
  'Long',
  'Float',
  'Double',
  'Char',
  'Boolean',
  'String',
  'UByte',
  'UShort',
  'UInt',
  'ULong',
]);

// Standard library classes rarely have source declarations. Their generic
// arguments keep the same order along these inheritance paths.
const mutableCollectionParents = ['Collection', 'MutableIterable', 'Iterable'];
const mutableListParents = ['List', 'MutableCollection', ...mutableCollectionParents];
export const collectionParents = new Map<string, readonly string[]>([
  ['Iterable', []],
  ['MutableIterable', ['Iterable']],
  ['Collection', ['Iterable']],
  ['MutableCollection', mutableCollectionParents],
  ['List', ['Collection', 'Iterable']],
  ['MutableList', mutableListParents],
  ['ArrayList', ['MutableList', ...mutableListParents]],
  ['Set', ['Collection', 'Iterable']],
  ['MutableSet', ['Set', 'MutableCollection', ...mutableCollectionParents]],
  ['Map', []],
  ['MutableMap', ['Map']],
  ['HashMap', ['MutableMap', 'Map']],
  ['LinkedHashMap', ['HashMap', 'MutableMap', 'Map']],
  ['Map.Entry', []],
  ['MutableMap.MutableEntry', ['Map.Entry']],
  ['Array', []],
  ['Comparable', []],
  ['Sequence', []],
]);

// Kotlin's standard types are usually absent from the workspace MRO.
// Only the collections carry type arguments through these parent links.
export const builtInParents = new Map<string, readonly string[]>([
  ...collectionParents,
  ['CharSequence', []],
  ['String', ['CharSequence']],
  ['StringBuilder', ['CharSequence']],
  ['Number', []],
]);
// Unsigned primitives and Char do not extend kotlin.Number.
for (const type of ['Byte', 'Short', 'Int', 'Long', 'Float', 'Double'])
  builtInParents.set(type, ['Number']);

// Any supports extensions but belongs outside the conversion ranking's
// mutually incompatible basic types. Every non-null type is a subtype of Any.
export const EXTENSION_RECEIVERS = new Set([...BASIC_TYPES, 'Any', ...builtInParents.keys()]);
export const qualifiedBuiltIns = new Map<string, string>();
const packageOverrides = new Map([
  ['Array', 'kotlin.'],
  ['Comparable', 'kotlin.'],
  ['Sequence', 'kotlin.sequences.'],
  ['StringBuilder', 'kotlin.text.'],
]);
for (const name of EXTENSION_RECEIVERS) {
  const prefix =
    packageOverrides.get(name) ?? (collectionParents.has(name) ? 'kotlin.collections.' : 'kotlin.');
  qualifiedBuiltIns.set(prefix + name, name);
}

// The compiler gives core types such as String and Int priority over star
// imports. These default imports, including JVM type aliases, can be shadowed.
const shadowableByStar = new Set([
  'StringBuilder',
  'Sequence',
  'ArrayList',
  'HashMap',
  'LinkedHashMap',
  'UByte',
  'UShort',
  'UInt',
  'ULong',
]);

export function kotlinWildcardCanSupply(name: string): boolean {
  return !EXTENSION_RECEIVERS.has(name) || shadowableByStar.has(name);
}
