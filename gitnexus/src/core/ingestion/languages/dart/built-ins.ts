/**
 * Dart built-in / framework names whose calls the legacy DAG suppresses
 * (Flutter / Dart-SDK members not part of the indexed workspace). The
 * registry-primary capture walk skips emitting call references for these so
 * its CALLS graph matches the legacy DAG — which suppresses built-in-named
 * calls via `isBuiltInName` BEFORE resolution, for both free and member calls.
 *
 * Leaf module: shared by the provider (`builtInNames`) and `captures.ts`
 * without an import cycle (`dart.ts` → `dart/index.ts` → `captures.ts`).
 */

export const DART_BUILT_INS: ReadonlySet<string> = new Set<string>([
  'setState',
  'mounted',
  'debugPrint',
  'runApp',
  'showDialog',
  'showModalBottomSheet',
  'Navigator',
  'push',
  'pushNamed',
  'pushReplacement',
  'pop',
  'maybePop',
  'ScaffoldMessenger',
  'showSnackBar',
  'deactivate',
  'reassemble',
  'debugDumpApp',
  'debugDumpRenderTree',
  'then',
  'catchError',
  'whenComplete',
  'listen',
]);

/** Keep the optional library prefix until the index step can check its import. */
export const listType = /^(?:([$_\p{ID_Start}][$\p{ID_Continue}]*)\.)?List</u;

const nonIntegerIndexTypes = new Set([
  'void',
  'String',
  'num',
  'double',
  'bool',
  'Null',
  'Object',
  'List',
  'Map',
  'Set',
  'Iterable',
  'Iterator',
  'Future',
  'FutureOr',
  'Stream',
  'Record',
  'BigInt',
  'DateTime',
  'Duration',
  'Uri',
  'RegExp',
  'Symbol',
  'Type',
  'Function',
]);

// A complete function or record type ends in its parameter or field list.
// The same syntax inside an integer alias's type arguments ends in '>'.
export function nonIntegerIndexShape(type: string): boolean {
  return type.endsWith('?') || type.endsWith(')');
}

/** A promoted int? arrives as int in its branch. Leave unknown names alone
 * because a type alias or a type parameter can denote int. */
export function invalidDartListIndex(type: string): boolean {
  if (nonIntegerIndexShape(type)) return true;
  const args = type.indexOf('<');
  const base = args < 0 ? type : type.slice(0, args);
  return nonIntegerIndexTypes.has(base.slice(base.lastIndexOf('.') + 1));
}
