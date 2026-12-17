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
export const listType =
  /^(?:([$_\p{ID_Start}][$\p{ID_Continue}]*)\s*\.\s*)?List\s*<.+>(?:\s*\?)?$/su;

// Public dart:core and dart:async types. Null and void
// admit null. resolveDartIndexedType follows local aliases before lookup.
const nonNullableSdkTypes = new Set([
  'int',
  'String',
  'num',
  'double',
  'bool',
  'Object',
  'List',
  'Map',
  'Set',
  'Iterable',
  'Iterator',
  'Future',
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
  'ArgumentError',
  'AssertionError',
  'Comparable',
  'Comparator',
  'ConcurrentModificationError',
  'Deprecated',
  'Enum',
  'Error',
  'Exception',
  'Expando',
  'Finalizer',
  'FormatException',
  'IndexError',
  'IntegerDivisionByZeroException',
  'Invocation',
  'MapEntry',
  'Match',
  'NoSuchMethodError',
  'OutOfMemoryError',
  'Pattern',
  'RangeError',
  'RegExpMatch',
  'RuneIterator',
  'Runes',
  'Sink',
  'StackOverflowError',
  'StackTrace',
  'StateError',
  'Stopwatch',
  'StringBuffer',
  'StringSink',
  'TypeError',
  'UnimplementedError',
  'UnsupportedError',
  'UriData',
  'WeakReference',
  'pragma',
  // dart:async also exposes non-nullable callback typedefs.
  'AsyncError',
  'Completer',
  'ControllerCallback',
  'ControllerCancelCallback',
  'CreatePeriodicTimerHandler',
  'CreateTimerHandler',
  'DeferredLoadException',
  'ErrorCallbackHandler',
  'EventSink',
  'ForkHandler',
  'HandleUncaughtErrorHandler',
  'MultiStreamController',
  'ParallelWaitError',
  'PrintHandler',
  'RegisterBinaryCallbackHandler',
  'RegisterCallbackHandler',
  'RegisterUnaryCallbackHandler',
  'RunBinaryHandler',
  'RunHandler',
  'RunUnaryHandler',
  'ScheduleMicrotaskHandler',
  'StreamConsumer',
  'StreamController',
  'StreamIterator',
  'StreamSink',
  'StreamSubscription',
  'StreamTransformer',
  'StreamTransformerBase',
  'StreamView',
  'SynchronousStreamController',
  'TimeoutException',
  'Timer',
  'Zone',
  'ZoneBinaryCallback',
  'ZoneCallback',
  'ZoneDelegate',
  'ZoneSpecification',
  'ZoneUnaryCallback',
]);

// FutureOr<T> can accept null when T can. Null and void also admit null.
const nonIntegerIndexTypes = new Set(['Null', 'void', 'FutureOr']);

// resolveDartIndexedType has followed aliases and FutureOr and reduced
// ordinary SDK applications (e.g. List<int?>) to their outer name.
export function dartTypeExcludesNull(type: string): boolean {
  return type === 'Never' || type.endsWith(')') || nonNullableSdkTypes.has(type);
}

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
  const name = base.slice(base.lastIndexOf('.') + 1);
  return nonIntegerIndexTypes.has(name) || (name !== 'int' && nonNullableSdkTypes.has(name));
}
