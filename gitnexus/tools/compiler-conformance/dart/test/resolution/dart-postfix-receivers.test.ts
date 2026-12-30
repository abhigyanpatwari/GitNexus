import { readFileSync } from 'node:fs';
import {
  describe,
  it,
  expect,
  getRelationships,
  getResolutionOutcomes,
  useFixture,
} from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { finalizeScopeModel } from '../../../../../dist/core/ingestion/finalize-orchestrator.js';
import { extractParsedFile } from '../../../../../dist/core/ingestion/scope-extractor-bridge.js';
import { emitDartScopeCaptures } from '../../../../../dist/core/ingestion/languages/dart/captures.js';
import {
  interpretDartTypeBinding,
  normalizeDartType,
} from '../../../../../dist/core/ingestion/languages/dart/interpret.js';
import { collectDartCaptureSideChannel } from '../../../../../dist/core/ingestion/languages/dart/language-version.js';
import { dartScopeResolver } from '../../../../../dist/core/ingestion/languages/dart/scope-resolver.js';

it('binds the indexed producer and guards by identifier when the site spans the call', () => {
  const file = 'guarded.dart';
  const content = 'void demo() { fetch()![0]!.save(); }';
  const parsed = extractParsedFile(dartScopeResolver.languageProvider, content, file)!;
  const captureSideChannel = collectDartCaptureSideChannel(file);
  const call = parsed.referenceSites.find((site) => site.name === 'save')!;
  const atRange = {
    ...call.atRange,
    startCol: content.indexOf('fetch'),
    endCol: content.lastIndexOf(')') + 1,
  };
  const wide = { ...call, atRange };
  const legacy = { ...call, nameRange: undefined };
  const files = [{ ...parsed, referenceSites: [wide, legacy], captureSideChannel }];
  dartScopeResolver.populateWorkspaceReferences!(files, {
    fileContents: new Map([[file, content]]),
  });
  const indexes = finalizeScopeModel(files);
  for (const site of [wide, legacy]) {
    expect(dartScopeResolver.receiverCallSite!(site, indexes)?.name).toBe('fetch');
    const element = dartScopeResolver.elementTypeOf!('List<User?>?', {
      kind: 'index',
      selectedMember: 'save',
      declarationContext: { scope: site.inScope, indexes, useSite: site },
    });
    expect(element).toBe('User');
  }
});

const source = `class User { void save() {} }
class Other { void save() {} }
class Repo {
  List<User> users = [];
  List<User> fetch() => users;
  User getTyped<T>(int v) => User();
  void inField() { this.users[0].save(); }
}
void argument(List<User> users) { users[0].save(); }
void nullable(List<User?>? users) { users![0]!.save(); }
void safe(List<User?> users) { users[0]?.save(); }
void unguarded(List<User?> users) { users[0].save(); }
void wrongAssertion(List<User?>? users) { users![0].save(); }
void uncheckedList(List<User>? users) { users[0].save(); }
void guardedList(List<User>? users) { users?[0].save(); }
void assertedList(List<User>? users) { users![0].save(); }
void wrongGuard(List<User?>? users) { users[0]!.save(); }
void uncheckedLocal(List<User>? value) { List<User>? users = value; users[0].save(); }
void guardedLocal(List<User>? value) { List<User>? users = value; users?[0].save(); }
void nestedNullable(List<List<User>?> groups) { groups[0][0].save(); }
void nestedGuarded(List<List<User>?> groups) { groups[0]![0].save(); }
void outerGuarded(List<List<User>>? groups) { groups![0][0].save(); }
void bothGuarded(List<List<User>?>? groups) { groups![0]?[0].save(); }
void missingOuter(List<List<User>?>? groups) { groups[0]![0].save(); }
void missingInner(List<List<User>?>? groups) { groups![0][0].save(); }
void nestedSafe(List<List<User?>> users) { users[0][1]!.save(); }
void nestedMissing(List<List<User?>> users) { users[0][1].save(); }
void wrapped(List<User?> users) { (users[0])!.save(); }
void byIndex(List<User> users, int i) { users[i].save(); }
typedef Index = int;
void aliasedIndex(List<User> users, Index key) { users[key].save(); }
void assertedIndex(List<User> users, int? key) { users[key!].save(); }
void assertedKeyAndElement(List<User?>? users, int? key) { users![key!]!.save(); }
void assertedString(List<User> users, String? key) { users[key!].save(); }
void assertedFuture(List<User> users, Future<int>? key) { users[key!].save(); }
void nullableIndex(List<User> users, int? key) { users[key].save(); }
void nullableLocal(List<User> users, int? i) { int? key = i; users[key].save(); }
void objectIndex(List<User> users, Object key) { users[key].save(); }
void promoted(List<User> users, int? key) { if (key != null) users[key].save(); }
void promotedNum(List<User> users, num key) { if (key is int) users[key].save(); }
void promotedLocal(List<User> users, num i) { num key = i; if (key is int) users[key].save(); }
void bounded(List<User> users, Object key) { if (key is int && key >= 0) users[key].save(); }
void nonInt(List<User> users, num key) { if (key is! int) users[key].save(); }
void disjunct(List<User> users, num key, bool ok) { if (key is int || ok) users[key].save(); }
void maybeInt(List<User> users, num? key) { if (key is int?) users[key].save(); }
void afterIs(List<User> users, num key) { if (key is int) {} users[key].save(); }
void replaced(List<User> users, num key) { if (key is int) { key = 1.5; users[key].save(); } }
void localInGuard(List<User> users, int? key) {
  if (key != null) { final size = users.length; users[key].save(); print(size); }
}
void unrelated(List<User> users, int? key) {
  if (key != null) {
    final size = users.length;
    if (size > key) users[key].save();
  }
}
void shadowed(List<User> users, int? key) {
  if (key != null) {
    final String key = "shadow";
    users[key].save();
  }
}
void checkedLocal(List<User> users, int? i) { int? key = i; if (key != null) { users[key].save(); } }
void inElse(List<User> users, int? key) { if (key != null) {} else { users[key].save(); } }
void afterCheck(List<User> users, int? key) { if (key != null) {} users[key].save(); }
void mutated(List<User> users, int? key) { if (key != null) { key = null; users[key].save(); } }
void checkedString(List<User> users, String? key) { if (key != null) users[key].save(); }
void stringKey(List<User> users, String? key) { users[key].save(); }
void localString(List<User> users, String? v) { String? key = v; users[key].save(); }
void localBool(List<User> users, bool v) { bool key = v; users[key].save(); }
void nullableDouble(List<User> users, double? key) { users[key].save(); }
void nullableDate(List<User> users, DateTime? key) { users[key].save(); }
void nullableList(List<User> users, List<int>? key) { users[key].save(); }
void rawList(List<User> users, List key) { users[key].save(); }
void localList(List<User> users, List v) { List key = v; users[key].save(); }
void rawMap(List<User> users, Map key) { users[key].save(); }
void typedMap(List<User> users, Map<String, int> key) { users[key].save(); }
void typedSet(List<User> users, Set<int> key) { users[key].save(); }
void localSet(List<User> users, Set<int> set) { Set<int> key = set; users[key].save(); }
void iteratorKey(List<User> users, Iterable<int> key) { users[key].save(); }
void futureKey(List<User> users, Future<User> key) { users[key].save(); }
void futureInt(List<User> users, Future<int> key) { users[key].save(); }
void futureLocal(List<User> users, Future<int> v) { Future<int> key = v; users[key].save(); }
void rawFuture(List<User> users, Future key) { users[key].save(); }
void voidParameter(List<User> users, void key) { users[key].save(); }
void voidLocal(List<User> users) { void key = 0; users[key].save(); }
void local() { final List<User> users = []; users[0].save(); }
void onReturn(Repo r) { r.fetch()[0].save(); }
void onGeneric(Repo r) { r.getTyped<Other>(42).save(); }
void cascade(List<User> users) { users[0]..save()..save(); }
void badString(List<User> users) { users["x"].save(); }
void badNumber(List<User> users) { users[1.5].save(); }
void badBool(List<User> users) { users[true].save(); }
void badNull(List<User> users) { users[null].save(); }
void nested(List<List<User>> users) { users[0][1].save(); }
void throughField(Holder h) { h.repo!.users[0].save(); }
class Holder { Repo? repo; }
void wrongType(List<User> users, String key) { users[key].save(); }
void numericIndex(List<User> users, num key) { users[key].save(); }
void noIndex(List<User> users) { users.save(); }
void unknown(List<dynamic> users) { users[0].save(); }
void rawContainer(List users) { users[0].save(); }
void wrongTypeArg(Repo r) { r.fetch().save(); }
void untyped(dynamic xs) { xs[0].save(); }
void custom(Box<User> box) { box[0].save(); }
class Box<T> { Other operator [](int i) => Other(); }
`;

describe('Dart typed postfix receivers', () => {
  const run = useFixture('dart-postfix', { 'app.dart': source });
  function saves(fn: string) {
    return getRelationships(run(), 'CALLS')
      .filter((e) => e.source === fn && e.target === 'save')
      .map((e) => e.rel.targetId);
  }

  it.each([
    'argument',
    'nullable',
    'guardedList',
    'assertedList',
    'guardedLocal',
    'nestedGuarded',
    'outerGuarded',
    'bothGuarded',
    'assertedKeyAndElement',
    'safe',
    'nestedSafe',
    'wrapped',
    'byIndex',
    'aliasedIndex',
    'assertedIndex',
    'promoted',
    'promotedNum',
    'promotedLocal',
    'bounded',
    'localInGuard',
    'unrelated',
    'checkedLocal',
    'local',
    'inField',
    'onReturn',
    'onGeneric',
    'nested',
    'throughField',
  ])('resolves %s to the declared User method', (fn) => {
    expect(saves(fn)).toEqual(['Method:app.dart:User.save#0']);
  });

  it('uses the operator result Other for Box<User>', () => {
    expect(saves('custom')).toEqual(['Method:app.dart:Other.save#0']);
  });

  it('keeps both cascade sections on the indexed element', () => {
    expect(saves('cascade')).toEqual([
      'Method:app.dart:User.save#0',
      'Method:app.dart:User.save#0',
    ]);
  });

  it.each([
    'badString',
    'badNumber',
    'unguarded',
    'wrongAssertion',
    'wrongGuard',
    'uncheckedList',
    'uncheckedLocal',
    'nestedNullable',
    'missingOuter',
    'missingInner',
    'assertedString',
    'assertedFuture',
    'nestedMissing',
    'badBool',
    'badNull',
    'wrongType',
    'numericIndex',
    'nonInt',
    'disjunct',
    'maybeInt',
    'afterIs',
    'replaced',
    'nullableIndex',
    'nullableLocal',
    'objectIndex',
    'inElse',
    'afterCheck',
    'mutated',
    'shadowed',
    'checkedString',
    'stringKey',
    'localString',
    'localBool',
    'nullableDouble',
    'nullableDate',
    'nullableList',
    'rawList',
    'localList',
    'rawMap',
    'typedMap',
    'typedSet',
    'localSet',
    'iteratorKey',
    'futureKey',
    'futureInt',
    'futureLocal',
    'rawFuture',
    'voidParameter',
    'voidLocal',
    'noIndex',
    'unknown',
    'rawContainer',
    'wrongTypeArg',
    'untyped',
  ])('does not claim a save method for %s', (fn) => {
    expect(saves(fn)).toEqual([]);
  });

  it('records a receiver diagnostic for an untyped index but none for a resolved index', () => {
    const lines = source.split('\n');
    const drops = getResolutionOutcomes(run()).flatMap((o) =>
      o.kind === 'suppressed' && o.name === 'save' ? [lines[o.range.startLine - 1]] : [],
    );
    expect(drops).toContainEqual(expect.stringContaining('void untyped('));
    expect(drops).not.toContainEqual(expect.stringContaining('void argument('));
  });

  it('counts value arguments separately from explicit type arguments', () => {
    const calls = emitDartScopeCaptures(source, 'app.dart').filter(
      (cm) => cm['@reference.name']?.text === 'getTyped',
    );
    expect(calls.map((cm) => cm['@reference.arity']?.text)).toEqual(['1']);
  });

  it('replays a prefixed element type without borrowing the local decoy', async () => {
    await assertCachedCalls(
      {
        'users.dart': 'class User { void save() {} }',
        'app.dart':
          "import 'users.dart' as data;\nclass User { void save() {} }\nvoid run(List<data.User> u) { u[0].save(); }",
      },
      ['Function:app.dart:run -> Method:users.dart:User.save#0'],
    );
  }, 120_000);
});

describe('a prefixed Dart List', () => {
  it('preserves List-returning callbacks in parameters, locals and return types', () => {
    const generic = 'sdk.List<model.User?> Function<T>(T value)?';
    expect(normalizeDartType('List<int> Function()')).toBe('List<int> Function()');
    expect(normalizeDartType(generic)).toBe(generic);
    const captures = emitDartScopeCaptures(
      `import 'dart:core';
import 'dart:core' as sdk;
import 'models.dart' as model;
List<int> Function() factory() => () => [];
void use(${generic} callback) { List<int> Function()? local = null; }
sdk.List<int>? items() => null;`,
      'callbacks.dart',
    );
    const bindings = new Map<string, string>();
    for (const capture of captures) {
      const binding = interpretDartTypeBinding(capture);
      if (binding) bindings.set(binding.boundName, binding.rawTypeName);
    }
    expect(bindings.get('factory')).toBe('List<int> Function()');
    expect(bindings.get('callback')).toBe(generic);
    expect(bindings.get('local')).toBe('List<int> Function()?');
    expect(bindings.get('items')).toBe('sdk.List<int>?');
    const lists = captures
      .filter((capture) => capture['@declaration.return-type'])
      .map((capture) => capture['@declaration.name']?.text);
    expect(lists).toEqual(['items']);
  });

  it('distinguishes a list from a List-returning callback on cache replay', async () => {
    await assertCachedCalls(
      {
        'writers.dart': `class Writer { void write() {} }
void invalid(List<Writer> Function() getWriters) { getWriters[0].write(); }
void valid(List<Writer> writers) { writers[0].write(); }`,
      },
      ['Function:writers.dart:valid -> Method:writers.dart:Writer.write#0'],
    );
  }, 120_000);

  it('preserves a nullable container and a qualified element when normalizing', () => {
    expect(normalizeDartType('core.List<User>?')).toBe('core.List<User>?');
    expect(normalizeDartType('core.List<data.User?>?')).toBe('core.List<data.User?>?');
  });

  const run = useFixture('dart-prefixed-list', {
    'types.dart': 'class User { void save() {} }',
    'other.dart': 'typedef String = int; class List<T> { int operator [](int i) => 0; }',
    'app.dart': `import 'dart:core' as sdk show List, int, String;
import 'dart:async' as jobs;
import 'dart:core' as filtered hide List;
import 'dart:core' as different show Map;
import 'types.dart' as data;
import 'other.dart' as other;
class User { void save() {} }
void qualified(sdk.List<data.User> users) { users[0].save(); }
void integerKey(sdk.List<data.User> users, sdk.int key) { users[key].save(); }
void projectAlias(sdk.List<data.User> users, other.String key) { users[key].save(); }
void guardedKey(sdk.List<data.User> users, sdk.int? key) { if (key != null) users[key].save(); }
void guardedLocal(sdk.List<data.User> users, sdk.int? input) {
  sdk.int? key = input;
  if (key != null) users[key].save();
}
void futureKey(sdk.List<data.User> users, jobs.Future<sdk.int> key) { users[key].save(); }
void stringKey(sdk.List<data.User> users, sdk.String key) { users[key].save(); }
void localKey(sdk.List<data.User> users) { sdk.String key = "a"; users[key].save(); }
void nullableKey(sdk.List<data.User> users, sdk.int? key) { users[key].save(); }
void assertedKey(sdk.List<data.User> users, sdk.int? key) { users[key!].save(); }
void nullableList(sdk.List<data.User>? users) { users[0].save(); }
void checkedList(sdk.List<data.User>? users) { users?[0].save(); }
void localList(sdk.List<data.User>? input) { sdk.List<data.User>? users = input; users[0].save(); }
void checkedLocal(sdk.List<data.User>? input) { sdk.List<data.User>? users = input; users![0].save(); }
void badKey(sdk.List<data.User> users, sdk.String? key) { users[key].save(); }
void rawListKey(sdk.List<data.User> users, sdk.List key) { users[key].save(); }
void custom(other.List<User> users) { users[0].save(); }
void hidden(filtered.List<User> users) { users[0].save(); }
void excluded(different.List<User> users) { users[0].save(); }
`,
  });

  it('requires a core library import and preserves the element qualifier', () => {
    const calls = getRelationships(run(), 'CALLS');
    expect(calls.map(({ source }) => source).sort()).toEqual([
      'assertedKey',
      'checkedList',
      'checkedLocal',
      'guardedKey',
      'guardedLocal',
      'integerKey',
      'projectAlias',
      'qualified',
    ]);
    for (const { rel } of calls) expect(rel.targetId).toBe('Method:types.dart:User.save#0');
  });
});

describe('indexing a returned Dart List', () => {
  it('keeps the nullable container and element guards separate on cache replay', async () => {
    await assertCachedCalls(
      {
        'app.dart': `class User { void save() {} }
List<User>? fetch() => null;
class Source { List<User>? read() => null; }
void unchecked() { fetch()[0].save(); }
void checked() { fetch()?[0].save(); }
void asserted() { fetch()![0].save(); }
void uncheckedMethod(Source src) { src.read()[0].save(); }
void checkedMethod(Source src) { src.read()![0].save(); }
`,
      },
      [
        'Function:app.dart:unchecked -> Function:app.dart:fetch',
        'Function:app.dart:checked -> Function:app.dart:fetch',
        'Function:app.dart:checked -> Method:app.dart:User.save#0',
        'Function:app.dart:asserted -> Function:app.dart:fetch',
        'Function:app.dart:asserted -> Method:app.dart:User.save#0',
        'Function:app.dart:uncheckedMethod -> Method:app.dart:Source.read#0',
        'Function:app.dart:checkedMethod -> Method:app.dart:Source.read#0',
        'Function:app.dart:checkedMethod -> Method:app.dart:User.save#0',
      ],
    );
  }, 120_000);

  it('preserves guards on nullable elements across cache replay', async () => {
    await assertCachedCalls(
      {
        'app.dart': `class User { void save() {} }
void guarded(List<User?> xs) { xs[0]?.save(); }
void asserted(List<User?> xs) { xs[0]!.save(); }
void invalid(List<User?> xs) { xs[0].save(); }
void onlyList(List<User?>? xs) { xs?[0].save(); }
void both(List<User?>? xs) { xs?[0]?.save(); }
void assertedAfterIndex(List<User?>? xs) { xs?[0]!.save(); }
`,
      },
      [
        'Function:app.dart:guarded -> Method:app.dart:User.save#0',
        'Function:app.dart:asserted -> Method:app.dart:User.save#0',
        'Function:app.dart:both -> Method:app.dart:User.save#0',
        'Function:app.dart:assertedAfterIndex -> Method:app.dart:User.save#0',
      ],
    );
  }, 120_000);

  it('skips comments on both sides of a non-null guard and still checks the operator', async () => {
    await assertCachedCalls(
      {
        'guard.dart': `class User { void save() {} }
void commented(List<User>? users, int? key) {
  if (users /* list */ != null && key != /* index */ null) {
    users[key].save();
  }
}
void plain(List<User>? users, int? key) {
  if (users != null && key != null) users[key].save();
}
void wrong(List<User> users, int? key) {
  if (key /* no */ == null) users[key].save();
}
`,
      },
      [
        'Function:guard.dart:commented -> Method:guard.dart:User.save#0',
        'Function:guard.dart:plain -> Method:guard.dart:User.save#0',
      ],
    );
  }, 120_000);

  it('recognizes raw core imports for indexed results and promoted keys on replay', async () => {
    await assertCachedCalls(
      {
        'users.dart': 'class User { void save() {} }',
        'app.dart': `import r'dart:core' as sdk;
import r"users.dart" as data;
sdk.List<data.User> fetch() => [];
void run() { fetch()[0].save(); }
void guarded(sdk.List<data.User> users, sdk.int? key) {
  if (key != null) users[key].save();
}
void unchecked(sdk.List<data.User> users, sdk.int? key) { users[key].save(); }
`,
      },
      [
        'Function:app.dart:run -> Function:app.dart:fetch',
        'Function:app.dart:run -> Method:users.dart:User.save#0',
        'Function:app.dart:guarded -> Method:users.dart:User.save#0',
      ],
    );
  }, 120_000);

  it('replays a prefixed core List and its selected call from the parse cache', async () => {
    await assertCachedCalls(
      {
        'users.dart': 'class User { void save() {} }',
        'app.dart': `import 'dart:core' as sdk show List;
import 'users.dart' as data;
class User { void save() {} }
sdk.List<data.User> fetch() => [];
void run() { fetch()[0].save(); }
`,
      },
      [
        'Function:app.dart:run -> Function:app.dart:fetch',
        'Function:app.dart:run -> Method:users.dart:User.save#0',
      ],
    );
  }, 120_000);

  const result = useFixture('dart-indexed-returns', {
    'other.dart': 'class List<T> { String operator [](int i) => ""; }',
    'app.dart': `import 'dart:core';
import 'dart:core' as sdk show List;
import 'other.dart' as other;
class User { void save() {} }
class Other { void save() {} }
class Repo {
  sdk.List<User> find() => [];
  void member() { find()[0].save(); }
}
sdk.List<User> fetch() => [];
other.List<User> custom() => other.List<User>();
void good(Repo repo) { repo.find()[0].save(); }
void shadow(List<Other> fetch) { fetch()[0].save(); }
void wrongKey() { fetch()['a'].save(); }
void functionValue() { fetch[0].save(); }
void notCore() { custom()[0].save(); }
void notVisible() { find()[0].save(); }
void local() {
  List<Other> fetch() => [];
  fetch()[0].save();
}
`,
  });
  it('distinguishes a selected callable from a value or unrelated method', () => {
    expect(
      getRelationships(result(), 'CALLS')
        .filter(({ rel }) => rel.targetId.includes('.save#'))
        .map(({ source, rel }) => source + ' -> ' + rel.targetId)
        .sort(),
    ).toEqual([
      'good -> Method:app.dart:User.save#0',
      'local -> Method:app.dart:Other.save#0',
      'member -> Method:app.dart:User.save#0',
    ]);
  });
});

describe('a Dart type alias that shadows a built-in name', () => {
  const run = useFixture('dart-index-alias', {
    'app.dart': `typedef String = int;
class User { void save() {} }
void parameter(List<User> users, String key) { users[key].save(); }
void local(List<User> users, String n) { String key = n; users[key].save(); }
void nullable(List<User> users, String? key) { users[key].save(); }
void literal(List<User> users) { users['x'].save(); }
`,
    'indirect.dart': `typedef Count = int;
typedef String = Count;
class User { void save() {} }
void indirect(List<User> users, String key) { users[key].save(); }
`,
  });

  it('respects the alias on declarations without retyping literals or nullable keys', () => {
    expect(
      getRelationships(run(), 'CALLS')
        .map(({ source, rel }) => source + ' -> ' + rel.targetId)
        .sort(),
    ).toEqual([
      'indirect -> Method:indirect.dart:User.save#0',
      'local -> Method:app.dart:User.save#0',
      'parameter -> Method:app.dart:User.save#0',
    ]);
  });
});

describe('a non-integer Dart type alias', () => {
  const run = useFixture('dart-index-double-alias', {
    'app.dart': `typedef String = double;
typedef Index = double;
class User { void save() {} }
void parameter(List<User> users, String key) { users[key].save(); }
void local(List<User> users, String n) { String key = n; users[key].save(); }
void ordinary(List<User> users, Index key) { users[key].save(); }
`,
    'nullable.dart': `typedef String = int?;
class User { void save() {} }
void nullable(List<User> users, String key) { users[key].save(); }
`,
    'shadow.dart': `typedef int = double;
typedef String = int;
class User { void save() {} }
void shadow(List<User> users, String key) { users[key].save(); }
`,
  });

  it('rejects an alias to double even when it shadows a built-in name', () => {
    expect(getRelationships(run(), 'CALLS')).toEqual([]);
  });
});

it('keeps SDK integer keys distinct from a local class across cache replay', async () => {
  await assertCachedCalls(
    {
      'keys.dart': `import 'dart:core' as sdk;
class User { void save() {} }
class int {}
typedef Alias = int;
void shadow(sdk.List<User> users, int key) { users[key].save(); }
void indirect(sdk.List<User> users, Alias key) { users[key].save(); }
void core(sdk.List<User> users, sdk.int key) { users[key].save(); }
void guarded(sdk.List<User> users, sdk.int? input) {
  sdk.int /* optional */ ? key = input;
  if (key != null) users[key].save();
}
void unguarded(sdk.List<User> users, sdk.int? input) {
  sdk.int /* optional */ ? key = input;
  users[key].save();
}
void unchecked(sdk.List<User>? input) {
  sdk.List<User> /* optional */ ? users = input;
  users[0].save();
}
void checked(sdk.List<User> /* optional */ ? users) {
  if (users != null) users[0].save();
}
void nullableElement(sdk.List<User?>? users) {
  if (users != null) users[0].save();
}
void outside(sdk.List<User>? users) {
  if (users != null) { return; }
  users[0].save();
}
`,
    },
    [
      'Function:keys.dart:checked -> Method:keys.dart:User.save#0',
      'Function:keys.dart:core -> Method:keys.dart:User.save#0',
      'Function:keys.dart:guarded -> Method:keys.dart:User.save#0',
    ],
  );
}, 120_000);

it('resolves generic aliases and requires integer evidence from an extension interface', async () => {
  await assertCachedCalls(
    {
      'key.dart': `import 'dart:core' as sdk;
typedef ListKey = sdk.List<sdk.int>;
typedef Index<T> = sdk.int;
typedef Good = Index<sdk.String>;
extension type Stamp(sdk.String value) implements sdk.Pattern {}
extension type Valid(sdk.int value) implements Good {}
`,
      'app.dart': `import 'key.dart';
class Item { void save() {} }
typedef Bad<T> = List<T>;
typedef Nullable = List<int>?;
void reject(List<Item> xs, Bad<int> key) { xs[key].save(); }
void checked(List<Item> xs, Nullable key) { xs[key!].save(); }
void prefixed(List<Item> xs, ListKey key) { xs[key].save(); }
void opaque(List<Item> xs, Stamp key) { xs[key].save(); }
void good(List<Item> xs, Good key) { xs[key].save(); }
void valid(List<Item> xs, Valid key) { xs[key].save(); }
`,
    },
    [
      'Function:app.dart:good -> Method:app.dart:Item.save#0',
      'Function:app.dart:valid -> Method:app.dart:Item.save#0',
    ],
  );
}, 120_000);

it('matches reordered and interleaved named literals to the declared parameters on replay', async () => {
  await assertCachedCalls(
    {
      'api.dart': `class Box {
  void save({required int id, required String label}) {}
  void mixed(int id, {String? tag, bool enabled = true}) {}
  void option({int? id, double ratio = 0.0}) {}
  void some(x, {y, required String text}) {}
  void loose(x, {required y}) {}
}`,
      'app.dart': `import 'api.dart';
void reversed(List<Box> xs) { xs[0].save(label: 'ok', id: 3); }
void wrongName(List<Box> xs) { xs[0].save(label: 1, id: 'bad'); }
void before(List<Box> xs) { xs[0].mixed(tag: 'x', 7); }
void after(List<Box> xs) { xs[0].mixed(7, enabled: false); }
void wrongPosition(List<Box> xs) { xs[0].mixed(tag: 'x', 'bad'); }
void wrongNamed(List<Box> xs) { xs[0].mixed(7, enabled: null); }
void omit(List<Box> xs) { xs[0].option(ratio: 2.5); }
void miss(List<Box> xs) { xs[0].option(ratio: true); }
void loose(List<Box> xs) { xs[0].loose(y: null, false); }
void comments(List<Box> xs) { xs[0].save(label /* key */: 'hi', id: /* value */ 8); }
void partial(List<Box> xs) { xs[0].some(y: 8, text: 'hey', false); }
void wrongPartial(List<Box> xs) { xs[0].some(y: false, text: 8, 'hi'); }`,
    },
    [
      'Function:app.dart:after -> Method:api.dart:Box.mixed#3',
      'Function:app.dart:before -> Method:api.dart:Box.mixed#3',
      'Function:app.dart:comments -> Method:api.dart:Box.save#2',
      'Function:app.dart:loose -> Method:api.dart:Box.loose#2',
      'Function:app.dart:omit -> Method:api.dart:Box.option#2',
      'Function:app.dart:partial -> Method:api.dart:Box.some#3',
      'Function:app.dart:reversed -> Method:api.dart:Box.save#2',
    ],
  );
}, 120_000);

it('checks the nullability of callbacks and records separately from their results on replay', async () => {
  await assertCachedCalls(
    {
      'api.dart': `class Box {
  void maybe(void Function()? f) {}
  void requiredFn(void Function() f) {}
  void result(int? Function() f) {}
  void nullable(int? Function()? f) {}
  void plain(Function? f) {}
  void actual(void f()) {}
  void implicit(int f()?) {}
  void trailing(void Function()? f, int n) {}
  void optional({void Function()? f}) {}
  void named({required void Function() f}) {}
  void strict(int? f()) {}
  void shorthand({required int start()?}) {}
  void requiredTuple((int, int?) x) {}
  void tuple((int, int)? x) {}
}`,
      'app.dart': `import 'api.dart';
void maybe(List<Box> xs) { xs[0].maybe(null); }
void requiredFn(List<Box> xs) { xs[0].requiredFn(null); }
void result(List<Box> xs) { xs[0].result(null); }
void nullable(List<Box> xs) { xs[0].nullable(null); }
void plain(List<Box> xs) { xs[0].plain(null); }
void actual(List<Box> xs) { xs[0].actual(null); }
void implicit(List<Box> xs) { xs[0].implicit(null); }
void trailing(List<Box> xs) { xs[0].trailing(null, 1); }
void optional(List<Box> xs) { xs[0].optional(f: null); }
void named(List<Box> xs) { xs[0].named(f: null); }
void tuple(List<Box> xs) { xs[0].tuple(null); }
void strict(List<Box> xs) { xs[0].strict(null); }
void shorthand(List<Box> xs) { xs[0].shorthand(start: null); }
void requiredTuple(List<Box> xs) { xs[0].requiredTuple(null); }`,
    },
    [
      'Function:app.dart:implicit -> Method:api.dart:Box.implicit#1',
      'Function:app.dart:maybe -> Method:api.dart:Box.maybe#1',
      'Function:app.dart:nullable -> Method:api.dart:Box.nullable#1',
      'Function:app.dart:optional -> Method:api.dart:Box.optional#1',
      'Function:app.dart:plain -> Method:api.dart:Box.plain#1',
      'Function:app.dart:shorthand -> Method:api.dart:Box.shorthand#1',
      'Function:app.dart:trailing -> Method:api.dart:Box.trailing#2',
      'Function:app.dart:tuple -> Method:api.dart:Box.tuple#1',
    ],
  );
}, 120_000);

it('retains dynamic slots for a method with only untyped parameters', () => {
  const source = 'class Box { void loose(x, {required y}) {} }';
  const file = extractParsedFile(dartScopeResolver.languageProvider, source, 'box.dart');
  const method = file?.localDefs.find((def) => def.nodeId.endsWith(':Method:loose'));
  expect(method?.parameterNames?.[1]).toBe('y');
  expect(method?.declaredParameterTypes).toEqual(['dynamic', 'dynamic']);
});

it('checks null against FutureOr arguments and aliases in the declaring library', async () => {
  await assertCachedCalls(
    {
      'user.dart': `import 'dart:async';
import 'dart:async' as a;
typedef Maybe = int?;
typedef Strict = a.FutureOr<int>;
typedef Loose = FutureOr<Maybe>;
class User {
  void save(FutureOr<int> x) {}
  void write(a.FutureOr<List<int>> x) {}
  void store(List<int?> x) {}
  void replace(a.FutureOr<Map<String, int?>> x) {}
  void maybe(a.FutureOr<Map<String, int>?> x) {}
  void allow(a.FutureOr<int?> x) {}
  void optional(FutureOr<int>? x) {}
  void strict(Strict x) {}
  void loose(Loose x) {}
  void generic<T>(FutureOr<T> x) {}
}`,
      'app.dart': `import 'user.dart';
void scalar(List<User> xs) { xs[0].save(null); }
void list(List<User> xs) { xs[0].write(null); }
void direct(List<User> xs) { xs[0].store(null); }
void mapValue(List<User> xs) { xs[0].replace(null); }
void nullableMap(List<User> xs) { xs[0].maybe(null); }
void inner(List<User> xs) { xs[0].allow(null); }
void outer(List<User> xs) { xs[0].optional(null); }
void strict(List<User> xs) { xs[0].strict(null); }
void loose(List<User> xs) { xs[0].loose(null); }
void inferred(List<User> xs) { xs[0].generic(null); }`,
    },
    [
      'Function:app.dart:inner -> Method:user.dart:User.allow#1',
      'Function:app.dart:nullableMap -> Method:user.dart:User.maybe#1',
      'Function:app.dart:outer -> Method:user.dart:User.optional#1',
      'Function:app.dart:loose -> Method:user.dart:User.loose#1',
      'Function:app.dart:inferred -> Method:user.dart:User.generic#1',
    ],
  );
}, 120_000);

it('requires an integer interface on a List extension type, including after replay', async () => {
  await assertCachedCalls(
    {
      'valid.dart': `import 'dart:core' as core;
extension type List<T>(core.int value) implements core.int {}
`,
      'opaque.dart': 'extension type List<T>(int value) {}',
      'use.dart': `import 'valid.dart' as valid;
import 'opaque.dart' as opaque;
class User { void save() {} }
void key(List<User> users, valid.List<User> index) { users[index].save(); }
void opaqueKey(List<User> users, opaque.List<User> index) { users[index].save(); }
void sdkKey(List<User> users, List<int> index) { users[index].save(); }
`,
    },
    ['Function:use.dart:key -> Method:use.dart:User.save#0'],
  );
}, 120_000);

it('checks a generic List key in the library that defines the alias on cold and warm runs', async () => {
  await assertCachedCalls(
    {
      'keys.dart': `typedef _Key = int;
typedef List<T> = _Key;
`,
      'bad.dart': 'typedef List<T> = double;',
      'use.dart': `import 'dart:core' hide List;
import 'dart:core' as sdk;
import 'keys.dart' as keys;
import 'bad.dart' as bad;
typedef List<T> = int;
typedef _Key = double;
class User { void save() {} }
void local(sdk.List<User> users, List<String> key) { users[key].save(); }
void imported(sdk.List<User> users, keys.List<String> key) { users[key].save(); }
void importedLocal(sdk.List<User> users) {
  keys.List<String> index = 0;
  users[index].save();
}
void importedNullable(sdk.List<User> users, keys.List<String>? key) { users[key].save(); }
void importedNullableLocal(sdk.List<User> users) {
  keys.List<String>? index;
  users[index].save();
}
void nonInteger(sdk.List<User> users, bad.List<int> key) { users[key].save(); }
void realList(sdk.List<User> users, sdk.List<int> key) { users[key].save(); }
void nullable(sdk.List<User> users, List<int>? key) { users[key].save(); }
`,
    },
    [
      'Function:use.dart:local -> Method:use.dart:User.save#0',
      'Function:use.dart:imported -> Method:use.dart:User.save#0',
      'Function:use.dart:importedLocal -> Method:use.dart:User.save#0',
    ],
  );
}, 120_000);

it('follows private alias targets in the defining library on cold and warm runs', async () => {
  await assertCachedCalls(
    {
      'keys.dart': `typedef _Count = int;
typedef String = _Count;
typedef Invalid = double;
`,
      'use.dart': `import 'keys.dart' show String, Invalid;
typedef _Count = double;
class User { void save() {} }
void allowed(List<User> users, String key) { users[key].save(); }
void rejected(List<User> users, Invalid key) { users[key].save(); }
`,
    },
    ['Function:use.dart:allowed -> Method:use.dart:User.save#0'],
  );
}, 120_000);

it('resolves qualified index aliases in their declaring library on replay', async () => {
  await assertCachedCalls(
    {
      'keys.dart': `import 'dart:core' as sdk;
typedef Good = sdk /* prefix */ . int;
typedef Bad = sdk.String;
typedef Maybe = sdk.int?;
typedef MaybeWrong = sdk.String?;
`,
      'app.dart': `import 'keys.dart';
class User { void save() {} }
void keep(List<User> xs, Good key) { xs[key].save(); }
void reject(List<User> xs, Bad key) { xs[key].save(); }
void nullable(List<User> xs, Maybe key) { xs[key].save(); }
void checked(List<User> xs, Maybe key) { xs[key!].save(); }
void wrong(List<User> xs, MaybeWrong key) { xs[key!].save(); }
void guarded(List<User> xs, Maybe key) {
  if (key != null) { xs[key].save(); }
}
void otherBranch(List<User> xs, Maybe key) {
  if (key != null) return; else xs[key].save();
}
void changed(List<User> xs, Maybe key) {
  if (key != null) { key = null; xs[key].save(); }
}
`,
    },
    [
      'Function:app.dart:keep -> Method:app.dart:User.save#0',
      'Function:app.dart:checked -> Method:app.dart:User.save#0',
      'Function:app.dart:guarded -> Method:app.dart:User.save#0',
    ],
  );
}, 120_000);

it('checks the list index and the selected method arguments independently on replay', async () => {
  const root = new URL('../../../../../test/fixtures/compiler-conformance/', import.meta.url);
  await assertCachedCalls(
    {
      'arguments.dart': readFileSync(new URL('dart-receivers/arguments.dart', root), 'utf8'),
      'formal_alias.dart': readFileSync(new URL('dart-receivers/formal_alias.dart', root), 'utf8'),
      'invalid.dart': readFileSync(new URL('dart-rejected/arguments.dart', root), 'utf8'),
      'shadow.dart': `
import 'arguments.dart' as keys;
class Box<int> { void save(int value) {} }
class Generic { void save<int>(int value) {} }
class Counted<T> { void save(int value) {} }
extension type Offset(int value) implements keys.IntegerKey {}
class Identifier {}
extension type TokenId(Identifier value) implements Identifier {}
void offset(List<Generic> items, Offset key) { items[key].save(1); }
void token(List<Generic> items, TokenId key) { items[key].save(1); }
void owner(List<Box<String>> items) { items[0].save('ok'); }
void method(List<Generic> items) { items[0].save('ok'); }
void unchecked(List<Box<String>?> items) { items[0].save('bad'); }
void checked(List<Box<String>?> items) { items[0]?.save('ok'); }
void concrete(List<Counted<String>> items) { items[0].save('bad'); }
`,
    },
    [
      'Function:arguments.dart:numberValue -> Method:arguments.dart:Total.save#1',
      'Function:arguments.dart:textValue -> Method:arguments.dart:Caption.save#1',
      'Function:arguments.dart:doubleContext -> Method:arguments.dart:Ratio.save#1',
      'Function:arguments.dart:generalType -> Method:arguments.dart:Payload.save#1',
      'Function:arguments.dart:implementedAlias -> Method:arguments.dart:Total.save#1',
      'Function:arguments.dart:groupedNested -> Method:arguments.dart:Total.save#1',
      'Function:arguments.dart:nullableValue -> Method:arguments.dart:OptionalTotal.save#1',
      'Function:formal_alias.dart:aliasArgument -> Method:formal_alias.dart:Tag.save#1',
      'Function:formal_alias.dart:aliasIndex -> Method:formal_alias.dart:Tag.save#1',
      'Function:shadow.dart:owner -> Method:shadow.dart:Box.save#1',
      'Function:shadow.dart:checked -> Method:shadow.dart:Box.save#1',
      'Function:shadow.dart:method -> Method:shadow.dart:Generic.save#1',
      'Function:shadow.dart:offset -> Method:shadow.dart:Generic.save#1',
    ],
  );
}, 120_000);

it('checks null against SDK prefixes, aliases and type parameters in the declaring file', async () => {
  await assertCachedCalls(
    {
      'user.dart': `import 'dart:core' as sdk;
typedef Count = sdk.int;
typedef Maybe = sdk.int?;
class User {
  void save(sdk.int x) {}
  void key(Count x) {}
  void nullable(Maybe x) {}
  void generic<T>(T x) {}
  void accept(sdk.int? x) {}
  void self(User x) {}
  void callback(sdk.int Function() f) {}
  void pair(x, sdk.String y) {}
}
`,
      'app.dart': `import 'user.dart';
void invalid(List<User> xs) { xs[0].save(null); }
void wrong(List<User> xs) { xs[0].accept('bad'); }
void alias(List<User> xs) { xs[0].key(null); }
void nullable(List<User> xs) { xs[0].nullable(null); }
void wrongAlias(List<User> xs) { xs[0].nullable('bad'); }
void inferred(List<User> xs) { xs[0].generic(null); }
void valid(List<User> xs) { xs[0].accept(null); }
void nominal(List<User> xs) { xs[0].self(null); }
void function(List<User> xs) { xs[0].callback(null); }
void untyped(List<User> xs) { xs[0].pair(null, 'ok'); }
void typed(List<User> xs) { xs[0].pair(null, null); }
`,
    },
    [
      'Function:app.dart:nullable -> Method:user.dart:User.nullable#1',
      'Function:app.dart:inferred -> Method:user.dart:User.generic#1',
      'Function:app.dart:valid -> Method:user.dart:User.accept#1',
      'Function:app.dart:untyped -> Method:user.dart:User.pair#2',
    ],
  );
}, 120_000);

it('allows null from legacy callers without ignoring other indexed arguments on replay', async () => {
  const calls = `import 'api.dart';
void custom(List<Api> xs) { xs[0].take(null); }
void literal(List<Api> xs) { xs[0].number(null); }
void named(List<Api> xs) { xs[0].tag(name: null); }
void wrong(List<Api> xs) { xs[0].pair(null, 'bad'); }
void valid(List<Api> xs) { xs[0].pair(1, true); }`;
  await assertCachedCalls(
    {
      'api.dart': `// @dart=2.12
class Arg {}
class Api {
  void take(Arg a) {}
  void number(int n) {}
  void tag({required String name}) {}
  void pair(int n, bool b) {}
}`,
      'legacy.dart': '// @dart=2.9\n' + calls,
      'strict.dart': '// @dart=2.19\n' + calls,
    },
    [
      'Function:legacy.dart:custom -> Method:api.dart:Api.take#1',
      'Function:legacy.dart:literal -> Method:api.dart:Api.number#1',
      'Function:legacy.dart:named -> Method:api.dart:Api.tag#1',
      'Function:legacy.dart:valid -> Method:api.dart:Api.pair#2',
      'Function:strict.dart:valid -> Method:api.dart:Api.pair#2',
    ],
  );
}, 120_000);

it('uses the declaring library version for null arguments on replay', async () => {
  await assertCachedCalls(
    {
      'legacy.dart': `// @dart=2.9
class OldArg {}
class Old { void take(OldArg arg) {} void number(int n) {} }`,
      'modern.dart': `// @dart=2.12
class Arg {}
class Modern { void take(Arg arg) {} void number(int n) {} void okay(Arg? arg) {} }`,
      'use.dart': `// @dart=2.19
import 'legacy.dart';
import 'modern.dart';
void old(List<Old> items) { items[0].take(null); items[0].number(null); }
void modern(List<Modern> items) { items[0].take(null); items[0].number(null); items[0].okay(null); }`,
    },
    [
      'Function:use.dart:old -> Method:legacy.dart:Old.take#1',
      'Function:use.dart:old -> Method:legacy.dart:Old.number#1',
      'Function:use.dart:modern -> Method:modern.dart:Modern.okay#1',
    ],
  );
}, 120_000);

it('promotes a key guarded by is int across a comment but excludes negated or nullable tests', async () => {
  await assertCachedCalls(
    {
      'use.dart': `class User { void save() {} }
void regular(List<User> users,Object? key) { if (key is int) users[key].save(); }
void commented(List<User> users,Object? key) { if (key is /* valid */ int) users[key].save(); }
void inverted(List<User> users,Object? key) { if (key is! int) users[key].save(); }
void nullable(List<User> users,Object? key) { if (key is int?) users[key].save(); }`,
    },
    [
      'Function:use.dart:regular -> Method:use.dart:User.save#0',
      'Function:use.dart:commented -> Method:use.dart:User.save#0',
    ],
  );
}, 120_000);

it('checks null against each positional formal without losing nullable or opaque slots', async () => {
  await assertCachedCalls(
    {
      'values.dart': `class User {
  void save(int? key, Object value, int Function() next) {}
  void loose(dynamic x, Object? y) {}
}
void valid(List<User> xs) { xs[0].save(null, 'ok', () => 1); }
void badNull(List<User> xs) { xs[0].save(null, null, () => 1); }
void badType(List<User> xs) { xs[0].save('bad', 'ok', () => 1); }
void dynamicValue(List<User> xs) { xs[0].loose(null, null); }
`,
    },
    [
      'Function:values.dart:valid -> Method:values.dart:User.save#3',
      'Function:values.dart:dynamicValue -> Method:values.dart:User.loose#2',
    ],
  );
}, 120_000);

it('checks literal arguments by position and keeps unknown arguments on indexed calls', async () => {
  await assertCachedCalls(
    {
      'mixed.dart': `
class Log {
  void save(num id, String label, bool ready, double ratio) {}
}
void allowed(List<Log> xs, String s) { xs[0].save(1.5, s, true, 2); }
void mixed(List<Log> xs) { xs[0].save(1, 'x', false, 0.5); }
void badNumber(List<Log> xs) { xs[0].save('one', 'x', true, 2); }
void badLabel(List<Log> xs, int n) { xs[0].save(n, 2, true, 0.5); }
void badFlag(List<Log> xs) { xs[0].save(1, 'x', 1, 0.5); }
void badRatio(List<Log> xs) { xs[0].save(1, 'x', true, 'two'); }
`,
    },
    [
      'Function:mixed.dart:allowed -> Method:mixed.dart:Log.save#4',
      'Function:mixed.dart:mixed -> Method:mixed.dart:Log.save#4',
    ],
  );
}, 120_000);

it('rejects function keys on replay without rejecting an integer alias with a callback type argument', async () => {
  const callbacks = new URL(
    '../../../../../test/fixtures/compiler-conformance/dart-rejected/callbacks.dart',
    import.meta.url,
  );
  await assertCachedCalls(
    {
      'callbacks.dart': readFileSync(callbacks, 'utf8'),
      'aliases.dart': `import 'dart:core' hide List;
import 'dart:core' as sdk show List;
import 'app.dart';
typedef List<T> = int;
void nested(sdk.List<Writer> writers, List<int Function()> key) { writers[key].write(); }`,
      'app.dart': `class Writer { void write() {} }
typedef Index<T> = int;
void valid(List<Writer> writers, Index<int Function()> key) { writers[key].write(); }`,
    },
    [
      'Function:app.dart:valid -> Method:app.dart:Writer.write#0',
      'Function:aliases.dart:nested -> Method:app.dart:Writer.write#0',
    ],
  );
}, 120_000);

it('resolves a qualified int key before accepting the subscript', async () => {
  await assertCachedCalls(
    {
      'custom.dart': `class int {}`,
      'alias.dart': `import 'dart:core' as sdk;
typedef int = sdk.int;`,
      'app.dart': `import 'dart:core';
import 'custom.dart' as other;
import 'alias.dart' as alias;
import 'dart:core' as sdk;
class Writer { void write() {} }
void shadow(List<Writer> xs, dynamic seed){ other.int k = seed; xs[k].write(); }
void argument(List<Writer> xs, other.int k){ xs[k].write(); }
void knownAlias(List<Writer> xs, dynamic seed){ alias.int k = seed; xs[k].write(); }
void knownCore(List<Writer> xs, dynamic seed){ sdk.int k = seed; xs[k].write(); }
void literal(List<Writer> xs){ xs[1].write(); }
void fraction(List<Writer> xs){ xs[1.5].write(); }
void exponent(List<Writer> xs){ xs[1e2].write(); }`,
    },
    [
      'Function:app.dart:knownAlias -> Method:app.dart:Writer.write#0',
      'Function:app.dart:knownCore -> Method:app.dart:Writer.write#0',
      'Function:app.dart:literal -> Method:app.dart:Writer.write#0',
    ],
  );
}, 120_000);

it('checks null against SDK types, aliases and prefixed declarations on replay', async () => {
  await assertCachedCalls(
    {
      'trace.dart': `import 'dart:core';
import 'dart:core' as sdk;
typedef Trace = StackTrace;
class Log {
  void record(StackTrace trace) {}
  void qualified(sdk.StackTrace trace) {}
  void aliased(Trace trace) {}
  void optional(StackTrace? trace) {}
  void errors(Error value) {}
  void match(Match value) {}
  void safe(Object? value) {}
}
void plain(List<Log> xs) { xs[0].record(null); }
void prefix(List<Log> xs) { xs[0].qualified(null); }
void alias(List<Log> xs) { xs[0].aliased(null); }
void nullable(List<Log> xs) { xs[0].optional(null); }
void error(List<Log> xs) { xs[0].errors(null); }
void matcher(List<Log> xs) { xs[0].match(null); }
void valid(List<Log> xs, StackTrace t) { xs[0].record(t); }
void safe(List<Log> xs) { xs[0].safe(null); }`,
    },
    [
      'Function:trace.dart:nullable -> Method:trace.dart:Log.optional#1',
      'Function:trace.dart:safe -> Method:trace.dart:Log.safe#1',
      'Function:trace.dart:valid -> Method:trace.dart:Log.record#1',
    ],
  );
}, 120_000);

it('rejects enum keys through aliases and prefixes but accepts their integer index', async () => {
  await assertCachedCalls(
    {
      'keys.dart': `enum Key { first, second }
typedef Alias = Key;`,
      'client.dart': `import 'keys.dart';
import 'keys.dart' as lib;
class Writer { void write() {} }
void direct(List<Writer> xs, Key k){ xs[k].write(); }
void alias(List<Writer> xs, Alias k){ xs[k].write(); }
void asserted(List<Writer> xs, Key? k){ xs[k!].write(); }
void prefixed(List<Writer> xs, lib.Key k){ xs[k].write(); }
void valid(List<Writer> xs, int k){ xs[k].write(); }
void byIndex(List<Writer> xs, Key k){ xs[k.index].write(); }`,
    },
    [
      'Function:client.dart:byIndex -> Method:client.dart:Writer.write#0',
      'Function:client.dart:valid -> Method:client.dart:Writer.write#0',
    ],
  );
}, 120_000);

it('resolves generic alias keys in the library that supplies each type argument', async () => {
  await assertCachedCalls(
    {
      'aliases.dart': `typedef Index<T> = T;
typedef Choice<X, Y> = X;
typedef Flip<V, W> = Choice<W, V>;
typedef NullableIndex<T> = T?;
typedef Nested<T> = Index<T>;
typedef Literal<T> = int;
typedef Bad<T> = List<T>;
`,
      'input.dart': `import 'aliases.dart';
import 'aliases.dart' as lib;
import 'dart:core' as sdk;
import 'dart:core';
class User { void save() {} }
typedef Integer = int;
typedef Text = String;
void invalid(List<User> xs, Index<String> key) { xs[key].save(); }
void valid(List<User> xs, Index<int> key) { xs[key].save(); }
void raw(List<User> xs, Index key) { xs[key].save(); }
void invalidBool(List<User> xs, Index<bool> key) { xs[key].save(); }
void imported(List<User> xs, lib.Index<sdk.String> key) { xs[key].save(); }
void local(List<User> xs, Index<Integer> key) { xs[key].save(); }
void localBad(List<User> xs, Index<Text> key) { xs[key].save(); }
void multi(List<User> xs, Flip<int, String> key) { xs[key].save(); }
void multiGood(List<User> xs, Flip<String, int> key) { xs[key].save(); }
void nested(List<User> xs, Nested<Index<List<int>>> key) { xs[key].save(); }
void nestedGood(List<User> xs, Index<Index<int>> key) { xs[key].save(); }
void nullable(List<User> xs, NullableIndex<int> key) { xs[key].save(); }
void assertion(List<User> xs, NullableIndex<int> key) { xs[key!].save(); }
void fixed(List<User> xs, Literal<String> key) { xs[key].save(); }
void localInt(List<User> xs) { Index<int> key = 0; xs[key].save(); }
void localString(List<User> xs) { lib.Index<String> key = 'a'; xs[key].save(); }
void denied(List<User> xs, Bad<int> key) { xs[key].save(); }`,
    },
    [
      'Function:input.dart:assertion -> Method:input.dart:User.save#0',
      'Function:input.dart:fixed -> Method:input.dart:User.save#0',
      'Function:input.dart:local -> Method:input.dart:User.save#0',
      'Function:input.dart:localInt -> Method:input.dart:User.save#0',
      'Function:input.dart:multiGood -> Method:input.dart:User.save#0',
      'Function:input.dart:nestedGood -> Method:input.dart:User.save#0',
      'Function:input.dart:raw -> Method:input.dart:User.save#0',
      'Function:input.dart:valid -> Method:input.dart:User.save#0',
    ],
  );
}, 120_000);

describe('a local class named List', () => {
  it('requires a guard on a nullable operator result, independently of the container and key', async () => {
    await assertCachedCalls(
      {
        'models.dart': 'class Address { void save() {} }',
        'data.dart': `import 'models.dart' as model;
part 'src/list.dart';`,
        'src/list.dart': `part of '../data.dart';
class List<T> { model.Address? operator [](String key) => throw 0; }`,
        'client.dart': `import 'data.dart' show List;
class User { void save() {} }
class Address { void save() {} }
void optional(List<User> xs) { xs['ok']?.save(); }
void asserted(List<User> xs) { xs['ok']!.save(); }
void bare(List<User> xs) { xs['ok'].save(); }
void container(List<User>? xs) { xs?['ok'].save(); }
void key(List<User> xs, String? name) { xs[name!].save(); }
void wrong(List<User> xs) { xs[0]?.save(); }`,
      },
      [
        'Function:client.dart:asserted -> Method:models.dart:Address.save#0',
        'Function:client.dart:optional -> Method:models.dart:Address.save#0',
      ],
    );
  }, 120_000);

  it('accepts a Null key or its alias only for a nullable index parameter', async () => {
    await assertCachedCalls(
      {
        'nullable.dart': `typedef Missing = Null;
class User { void save() {} }
class Address { void save() {} }
class List<T> { Address operator [](int? key) => Address(); }
void direct(List<User> users, Null key) { users[key].save(); }
void alias(List<User> users, Missing key) { users[key].save(); }
void unrelated(List<User> users, String key) { users[key].save(); }`,
        'strict.dart': `typedef Missing = Null;
class User { void save() {} }
class Address { void save() {} }
class List<T> { Address operator [](int key) => Address(); }
void rejected(List<User> users, Null key) { users[key].save(); }
void rejectedAlias(List<User> users, Missing key) { users[key].save(); }
void ordinary(List<User> users, int key) { users[key].save(); }`,
      },
      [
        'Function:nullable.dart:alias -> Method:nullable.dart:Address.save#0',
        'Function:nullable.dart:direct -> Method:nullable.dart:Address.save#0',
        'Function:strict.dart:ordinary -> Method:strict.dart:Address.save#0',
      ],
    );
  }, 120_000);

  it('checks Object and nominal supertypes without erasing nullable or generic keys on replay', async () => {
    await assertCachedCalls(
      {
        'keys.dart': `class Entry { void save() {} }
class Key {}
class Named implements Key {}
class Unrelated {}
class Box { Entry operator [](Object key) => Entry(); }
class Table { Entry operator [](Key key) => Entry(); }
class Parent<T> {}
class Child extends Parent<String> {}
class Generic { Entry operator [](Parent<int> key) => Entry(); }
void literal(Box b) { b['name'].save(); }
void value(Box b, Key key) { b[key].save(); }
void absent(Box b) { b[null].save(); }
void nullable(Box b, String? key) { b[key].save(); }
void subtype(Table t, Named key) { t[key].save(); }
void asserted(Table t, Named? key) { t[key!].save(); }
void unrelated(Table t, Unrelated key) { t[key].save(); }
void mismatch(Generic g, Child key) { g[key].save(); }`,
      },
      [
        'Function:keys.dart:asserted -> Method:keys.dart:Entry.save#0',
        'Function:keys.dart:literal -> Method:keys.dart:Entry.save#0',
        'Function:keys.dart:subtype -> Method:keys.dart:Entry.save#0',
        'Function:keys.dart:value -> Method:keys.dart:Entry.save#0',
      ],
    );
  }, 120_000);

  it('keeps nullability and every nominal key argument when replaying operator []', async () => {
    await assertCachedCalls(
      {
        'names.dart': `class Address { void save() {} }
class List<T> { Address operator [](String? key) => throw 0; }
void maybe(List<int> xs, String? key) { xs[key].save(); }
void absent(List<int> xs) { xs[null].save(); }
void missing(List<int> xs, Null key) { xs[key].save(); }
void wrong(List<int> xs, bool? key) { xs[key].save(); }`,
        'maps.dart': `class Entry { void save() {} }
class List<T> { Entry operator [](Map<String, int> key) => throw 0; }`,
        'app.dart': `import 'maps.dart';
import 'dart:core' hide List;
import 'dart:core' as sdk;
typedef Name = String;
void plain(List<int> xs, Map<String, int> key) { xs[key].save(); }
void alias(List<int> xs, sdk.Map<Name, sdk.int> key) { xs[key].save(); }
void checked(List<int> xs, Map<String, int>? key) { xs[key!].save(); }
void reversed(List<int> xs, Map<int, String> key) { xs[key].save(); }
void innerNull(List<int> xs, Map<String?, int> key) { xs[key].save(); }
void nullable(List<int> xs, Map<String, int>? key) { xs[key].save(); }
void literal(List<int> xs) { xs[null].save(); }
void standard(sdk.List<Entry> xs, Map<String, int> key) { xs[key].save(); }`,
        'shadow.dart': `import 'maps.dart' show List;
class String {}
void shadow(List<int> xs, Map<String, int> key) { xs[key].save(); }`,
      },
      [
        'Function:app.dart:alias -> Method:maps.dart:Entry.save#0',
        'Function:app.dart:checked -> Method:maps.dart:Entry.save#0',
        'Function:app.dart:plain -> Method:maps.dart:Entry.save#0',
        'Function:names.dart:absent -> Method:names.dart:Address.save#0',
        'Function:names.dart:maybe -> Method:names.dart:Address.save#0',
        'Function:names.dart:missing -> Method:names.dart:Address.save#0',
      ],
    );
  }, 120_000);

  it('matches declared subscript keys in their own libraries on replay', async () => {
    await assertCachedCalls(
      {
        'custom.dart': `typedef Name = String;
class Address { void save() {} }
class List<T> { Address operator [](Name key) => throw 0; }`,
        'app.dart': `import 'custom.dart';
import 'dart:core' as sdk;
import 'dart:core' hide List;
class User { void save() {} }
void literal(List<User> xs) { xs["key"].save(); }
void byName(List<User> xs, String key) { xs[key].save(); }
void checked(List<User> xs, String? key) { xs[key!].save(); }
void wrong(List<User> xs) { xs[0].save(); }
void wrongBinding(List<User> xs, bool key) { xs[key].save(); }
void nullable(List<User> xs, String? key) { xs[key].save(); }
void standard(sdk.List<User> xs) { xs["key"].save(); }`,
        'shadow.dart': `import 'custom.dart' show List;
class String {}
class User { void save() {} }
void shadow(List<User> xs, String key) { xs[key].save(); }`,
      },
      [
        'Function:app.dart:literal -> Method:custom.dart:Address.save#0',
        'Function:app.dart:byName -> Method:custom.dart:Address.save#0',
        'Function:app.dart:checked -> Method:custom.dart:Address.save#0',
      ],
    );
  }, 120_000);

  it('follows a generic key alias in its declaring library and stops on a recursive alias', async () => {
    await assertCachedCalls(
      {
        'types.dart': `class Key {}
class Location { void save() {} }
typedef Access<T> = Map<Key, T>;
typedef Ids = Access<Set<int>>;
class List<T> { Location operator [](Ids? key) => throw 0; }`,
        'app.dart': `import 'types.dart';
import 'dart:core' hide List;
void direct(List<int> xs, Map<Key, Set<int>> key) { xs[key].save(); }
void alias(List<int> xs, Access<Set<int>> key) { xs[key].save(); }
void different(List<int> xs, Map<Key, Set<String>> key) { xs[key].save(); }`,
        'cycle.dart': `typedef Bad = Map<Bad, Bad>;
class Address { void save() {} }
class List<T> { Address operator [](Bad key) => throw 0; }
void recursive(List<int> xs, Bad key) { xs[key].save(); }`,
      },
      [
        'Function:app.dart:alias -> Method:types.dart:Location.save#0',
        'Function:app.dart:direct -> Method:types.dart:Location.save#0',
      ],
    );
  }, 120_000);

  it('keeps an underscore prefix on dart:core through a cache replay', async () => {
    await assertCachedCalls(
      {
        'app.dart': `import 'dart:core' as _models;
class Item { void save() {} }
void prefixed(_models.List<Item> items) { items[0].save(); }`,
      },
      ['Function:app.dart:prefixed -> Method:app.dart:Item.save#0'],
    );
  }, 120_000);

  it('keeps a shadowing List operator on its class across replay (#4461)', async () => {
    await assertCachedCalls(
      {
        'app.dart': `import 'dart:core';
import 'dart:core' as sdk;
class User { void save() {} }
class Other { void save() {} }
class List<T> { Other operator [](int i) => throw 1; }
class Decoy { User operator [](int i) => throw 2; }
void run(List<User> xs) { xs[0].save(); }
void qualified(sdk.List<User> xs) { xs[0].save(); }
void badKey(List<User> xs) { xs["wrong"].save(); }
void nullAware(List<User>? xs) { xs?[0].save(); }
void checked(List<User>? xs) { if (xs != null) xs[0].save(); }
void badGuardedKey(List<User>? xs) { xs?["wrong"].save(); }
void nullable(List<User>? xs) { xs[0].save(); }`,
      },
      [
        'Function:app.dart:run -> Method:app.dart:Other.save#0',
        'Function:app.dart:nullAware -> Method:app.dart:Other.save#0',
        'Function:app.dart:checked -> Method:app.dart:Other.save#0',
        'Function:app.dart:qualified -> Method:app.dart:User.save#0',
      ],
    );
  }, 120_000);

  it('shares shadowing List declarations only between linked library parts on replay', async () => {
    await assertCachedCalls(
      {
        'app.dart': `part 'model.dart';
part 'src/caller.dart';
class User { void save() {} }
void direct(List<User> xs) { xs[0].save(); }`,
        'model.dart': `part of 'app.dart';
class Address { void save() {} }
class List<T> { Address operator [](int key) => throw 0; }`,
        'src/caller.dart': `part of '../app.dart';
void sibling(List<User> xs) { xs[0].save(); }`,
        'named.dart': `library sample.data;
part 'part.dart';
class Entry { void save() {} }
class List<T> { Entry operator [](int key) => throw 0; }`,
        'part.dart': `part of sample.data;
class Person { void save() {} }
void reverse(List<Person> xs) { xs[0].save(); }`,
        'elsewhere.dart': `class Local { void save() {} }
void sdk(List<Local> xs) { xs[0].save(); }`,
        'importer.dart': `import 'app.dart' show List, User;
void imported(List<User> xs) { xs[0].save(); }`,
      },
      [
        'Function:app.dart:direct -> Method:model.dart:Address.save#0',
        'Function:src/caller.dart:sibling -> Method:model.dart:Address.save#0',
        'Function:part.dart:reverse -> Method:named.dart:Entry.save#0',
        'Function:elsewhere.dart:sdk -> Method:elsewhere.dart:Local.save#0',
        'Function:importer.dart:imported -> Method:model.dart:Address.save#0',
      ],
    );
  }, 120_000);

  it('checks both part directives and resolves int in the combined library', async () => {
    await assertCachedCalls(
      {
        'app.dart': `part 'int.dart';
class Address { void save() {} }
class User { void save() {} }
class List<T> { Address operator [](int key) => throw 0; }
void invalid(List<User> xs) { xs[0].save(); }`,
        'int.dart': "part of 'app.dart'; class int {}",
        'other.dart': `part 'mismatch.dart';
class Person { void save() {} }
void ordinary(List<Person> xs) { xs[0].save(); }`,
        'mismatch.dart': `part of 'app.dart';
class List<T> { Address operator [](int key) => throw 0; }`,
      },
      ['Function:other.dart:ordinary -> Method:other.dart:Person.save#0'],
    );
  }, 120_000);

  it('resolves int in the library declaring the subscript on replay', async () => {
    await assertCachedCalls(
      {
        'custom.dart': `class int {}
class Address { void save() {} }
class List<T> { Address operator [](int key) => throw 0; }
void local(List<Address> xs) { xs[0].save(); }`,
        'caller.dart': `import 'custom.dart' show List;
class User { void save() {} }
void literal(List<User> xs) { xs[0].save(); }
void typed(List<User> xs, int key) { xs[key].save(); }`,
        'ordinary.dart': `class Address { void save() {} }
class List<T> { Address operator [](int key) => throw 0; }`,
        'shadow.dart': `import 'ordinary.dart' show List;
class int {}
class User { void save() {} }
void valid(List<User> xs) { xs[0].save(); }
void wrong(List<User> xs, int key) { xs[key].save(); }`,
      },
      ['Function:shadow.dart:valid -> Method:ordinary.dart:Address.save#0'],
    );
  }, 120_000);

  it('keeps the SDK prefix through a cache replay beside a shadowing class', async () => {
    await assertCachedCalls(
      {
        'types.dart': 'class User { void save() {} }',
        'app.dart': `import 'dart:core' as sdk show List;
import 'types.dart' as data;
class List<T> {}
void local(List<data.User> users) { users[0].save(); }
void qualified(sdk.List<data.User> users) { users[0].save(); }`,
      },
      ['Function:app.dart:qualified -> Method:types.dart:User.save#0'],
    );
  }, 120_000);
});

it('rejects null for dart:async types through prefixes and aliases on replay', async () => {
  await assertCachedCalls(
    {
      'send.dart': `import 'dart:async' as a;
import 'dart:async' show Timer;
typedef Subscription = a.StreamSubscription<String>;
typedef StreamSubscription = String?;
class User {
  void save(a.StreamSubscription<String> value) {}
  void consume(Subscription value) {}
  void timer(Timer value) {}
  void optional(a.StreamSubscription<String>? value) {}
  void local(StreamSubscription value) {}
}
void invalid(List<User> xs) { xs[0].save(null); }
void aliased(List<User> xs) { xs[0].consume(null); }
void bare(List<User> xs) { xs[0].timer(null); }
void yes(List<User> xs, Subscription s) { xs[0].save(s); }
void nullable(List<User> xs) { xs[0].optional(null); }
void shadow(List<User> xs) { xs[0].local(null); }`,
    },
    [
      'Function:send.dart:nullable -> Method:send.dart:User.optional#1',
      'Function:send.dart:shadow -> Method:send.dart:User.local#1',
      'Function:send.dart:yes -> Method:send.dart:User.save#1',
    ],
  );
}, 120_000);

it('promotes a nullable list or key when null is the left operand of inequality', async () => {
  await assertCachedCalls(
    {
      'guard.dart': `class User { void save() {} }
void reversed(List<User> users, int? key) { if (null != key) users[key].save(); }
void both(List<User>? users, int? key) { if (null /* left */ != /* right */ users && null != key) users[key].save(); }
void plain(List<User>? users, int? key) { if (users != null && key != null) users[key].save(); }
void wrong(List<User> users, int? key) { if (null == key) users[key].save(); }
void notKey(List<User> users, int? key) { if (null != key?.abs()) users[key].save(); }
void changed(List<User> users, int? key) { if (null != key) { key = null; users[key].save(); } }
void otherwise(List<User> users, int? key) { if (null != key) {} else { users[key].save(); } }`,
    },
    [
      'Function:guard.dart:both -> Method:guard.dart:User.save#0',
      'Function:guard.dart:plain -> Method:guard.dart:User.save#0',
      'Function:guard.dart:reversed -> Method:guard.dart:User.save#0',
    ],
  );
}, 120_000);

it('normalizes spaced List annotations without erasing nullability', () => {
  expect(normalizeDartType('List <int>')).toBe('List<int>');
  expect(normalizeDartType('List< int >')).toBe('List<int>');
  expect(normalizeDartType('sdk . List < data.Item? > ?')).toBe('sdk.List<data.Item?>?');
});

it('resolves indexed elements of spaced and multiline lists on cache replay', async () => {
  await assertCachedCalls(
    {
      'types.dart': 'class Item { void save() {} }',
      'app.dart': `import 'dart:core';
import 'dart:core' as sdk;
import 'types.dart' as data;
class Item { void save() {} }
void before(List <Item> items) { items[0].save(); }
void inside(List< Item > items) { items[0].save(); }
void qualified(sdk.List < data.Item > items) { items[0].save(); }
void nested(List <
  List < data.Item? >
> items) { items[0][0]?.save(); }
List < data.Item > load() => [];
void fromCall() { load()[0].save(); }`,
    },
    [
      'Function:app.dart:before -> Method:app.dart:Item.save#0',
      'Function:app.dart:inside -> Method:app.dart:Item.save#0',
      'Function:app.dart:qualified -> Method:types.dart:Item.save#0',
      'Function:app.dart:nested -> Method:types.dart:Item.save#0',
      'Function:app.dart:fromCall -> Function:app.dart:load',
      'Function:app.dart:fromCall -> Method:types.dart:Item.save#0',
    ],
  );
}, 120_000);
