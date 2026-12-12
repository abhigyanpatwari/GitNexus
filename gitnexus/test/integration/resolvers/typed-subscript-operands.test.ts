import { describe, expect, it } from 'vitest';
import { compareCodeUnits } from '../../../src/lib/utils.js';
import { getRelationships, runPipelineFromRepo, useFixture, writeFixtureRepo } from './helpers.js';
import {
  emptyParseCache,
  loadParseCache,
  saveParseCache,
  type ParseCache,
} from '../../../src/storage/parse-cache.js';
import { mergeStagedDurableParsedFileStore } from '../../../src/storage/parsedfile-store.js';
import { runtimeParseIdentity } from '../../helpers/runtime-parse-identity.js';
import { createTempDirPool } from '../../helpers/temp-dir-pool.js';

// The string and symbol index signatures and the C# bool indexer are real
// declarations. Their accepted keys differ from those of built-in arrays.
const ts = `class User { save() {} }
class Address { save() {} }
interface Box<T> { [k: number]: Address }
function overriddenElement(v: Box<User>) { v[0].save() }
interface Table<T> { [key: string]: T }
interface Symbols<T> { [key: symbol]: T }
interface Numbers<T> { [key: number]: T }
interface Merged<T> { [key: number]: T }
interface Merged<T> { label: T }
interface Named<T> { label: T }
interface Inherited<T> extends Named<T> { [key: number]: T }
const i = 0;
function arrayOK(v: User[], k: number) { v[k].save() }
function localBoolean(v: User[]) { const bad: boolean = true; v[bad].save() }
function localBroad(v: User[], supplied: string) { let key: string = supplied; v[key].save() }
function localGuarded(v: User[], supplied: string) { let key: string = supplied; if (key === '0') v[key].save() }
function localNumberKey(v: User[]) { const key: '0' = '0'; v[key].save() }
function numericKey(v: User[]) { v['0'].save() }
function expression(v: User[], k: number) { v[k + i].save() }
function narrowed(v: User[], k: string) { if (k === '0') v[k].save() }
function arrayBool(v: User[]) { v[true].save() }
function arrayBound(v: User[], k: boolean) { v[k].save() }
function arrayWord(v: User[]) { v['missing'].save() }
function arrayString(v: User[], k: string) { v[k].save() }
function genericArray(v: Array<User>) { v[false].save() }
function table(v: Table<User>) { v['words'].save() }
function record(v: Record<string, User>) { v['words'].save() }
function symbol(v: Symbols<User>, k: symbol) { v[k].save() }
function tableBool(v: Table<User>) { v[true].save() }
function numericSignature(v: Numbers<User>) { v['0'].save() }
function wrongSignature(v: Numbers<User>) { v['missing'].save() }
function wrongSymbol(v: Symbols<User>) { v[0].save() }
function merged(v: Merged<User>) { v['label'].save() }
function inherited(v: Inherited<User>) { v['label'].save() }
`;

const cs = `using System;
using System.Collections.Generic;
class User { internal void Save() {} }
class Table<T> { public T this[bool key] => default; }
struct Key { public static implicit operator int(Key k) => 0; }
namespace Custom { class Dictionary<K, V> { public V this[bool key] => default; } }
class App {
  internal void Valid(User[] v, uint k) { v[k].Save(); }
  internal void Expression(User[] v, int k) { v[k + 1].Save(); }
  internal void FromEnd(User[] v) { v[^1].Save(); }
  internal void Implicit(User[] v, Key k) { v[k].Save(); }
  internal void Literal(User[] v) { v[(true)].Save(); }
  internal void Bound(User[] v, bool k) { v[k].Save(); }
  internal void Conditional(User[] v, bool k) { v?[k]?.Save(); }
  internal void Floating(User[] v, float k) { v[k].Save(); }
  internal void StringKey(Dictionary<string, User> d) { d["s"].Save(); }
  internal void NamedArgument(Dictionary<string, User> d, bool key) { d[key: "s"].Save(); }
  internal void WrongNamedArgument(Dictionary<string, User> d, string key) { d[key: true].Save(); }
  internal void BoolKey(Dictionary<bool, User> d, bool k) { d[k].Save(); }
  internal void Custom(Table<User> t) { t[true].Save(); }
  internal void CustomDictionary(Custom.Dictionary<string, User> d) { d[true].Save(); }
  internal void WrongKey(global::System.Collections.Generic.Dictionary<string, User> d) { d[true].Save(); }
  internal void WrongImportedKey(Dictionary<string, User> d) { d[true].Save(); }
  internal void Nested(Dictionary<string, User[]> d) { d["s"][0].Save(); }
  internal void NestedInvalid(Dictionary<string, User[]> d, bool k) { d["s"][k].Save(); }
}
namespace Other {
  using Custom;
  class Consumer {
    internal void ImportedCustom(Dictionary<string, User> d) { d[true].Save(); }
  }
}
namespace Shadow.System.Collections.Generic { class Dictionary<K, V> { public V this[bool k] => default; } }
namespace Shadow { class Consumer { internal void RelativeCustom(System.Collections.Generic.Dictionary<string, User> d) { d[true].Save(); } } }`;

describe('TypeScript index operands', () => {
  const result = useFixture('ts-index-operands', { 'main.ts': ts });
  it('resolves only the supported element calls', () => {
    const callers = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.rel.targetId === 'Method:main.ts:User.save#0')
      .map((edge) => edge.source)
      .sort(compareCodeUnits);
    const addresses = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.rel.targetId === 'Method:main.ts:Address.save#0')
      .map((edge) => edge.source);
    expect(addresses).toEqual(['overriddenElement']);
    expect(callers).toEqual([
      'arrayOK',
      'expression',
      'inherited',
      'localGuarded',
      'localNumberKey',
      'merged',
      'narrowed',
      'numericKey',
      'numericSignature',
      'record',
      'symbol',
      'table',
    ]);
  });
});

describe('imported TypeScript index signatures', () => {
  const tagged = useFixture('ts-index-tagged', {
    'models.ts': `export class User { save(): number { return 1; } }
export class Address { save(): number { return 2; } }
export interface Box<T> { readonly tag?: T; [index: number]: Address }`,
    'main.ts': `import { User, Address, type Box } from './models';
function custom(values: Box<User>) { return values[0].save(); }
function named(values: Box<User>) { return values['tag']?.save(); }`,
  });
  it('distinguishes numeric indices from the named property of the same interface', () => {
    const calls = getRelationships(tagged(), 'CALLS').filter((edge) => edge.target === 'save');
    expect(
      calls
        .map(({ source, rel }) => [source, rel.targetId])
        .sort((left, right) => compareCodeUnits(left.join(), right.join())),
    ).toEqual([
      ['custom', 'Method:models.ts:Address.save#0'],
      ['named', 'Method:models.ts:User.save#0'],
    ]);
  });

  const aliasedResult = useFixture('ts-index-result-alias', {
    'models.ts': `export class Address { save() {} }
export interface Box<T> { [k: number]: Address }`,
    'main.ts': `import { Address as Resident, type Box as Imported } from './models';
export function retained(v: Imported<Resident>) { v[0].save(); }`,
  });
  it('keeps the existing target when the result type is in scope under an alias', () => {
    const calls = getRelationships(aliasedResult(), 'CALLS').filter(
      (edge) => edge.target === 'save',
    );
    expect(calls.map(({ rel }) => [rel.sourceId, rel.targetId])).toEqual([
      ['Function:main.ts:retained', 'Method:models.ts:Address.save#0'],
    ]);
  });

  const dirs = createTempDirPool('ts-index-signature-');
  it('replays the declared result type and key from the durable parse cache', async () => {
    const repo = dirs.dir();
    const storage = dirs.dir();
    writeFixtureRepo(repo, {
      'models.ts': `export class User { save() {} }
export class Address { save() {} }
export interface Box<T> { [k: number]: Address }`,
      'main.ts': `import { User, Address, type Box as Imported } from './models';
export function selected(v: Imported<User>) { v[0].save() }
export function invalid(v: Imported<User>) { v['missing'].save() }`,
    });
    const identity = await runtimeParseIdentity();
    const cache = emptyParseCache(identity, { storagePath: storage, writeStoragePath: storage });
    const run = (parseCache: ParseCache) =>
      runPipelineFromRepo(repo, () => {}, { skipGraphPhases: true, workerPoolSize: 1, parseCache });
    const cold = await run(cache);
    const keys = await saveParseCache(storage, cache);
    await mergeStagedDurableParsedFileStore(storage, storage, identity.base, new Set(keys));
    const warmCache = await loadParseCache(storage, identity, storage);
    expect(warmCache).toBeDefined();
    const warm = await run(warmCache);
    expect(warm.parseCacheHitFileCount).toBe(2);
    expect(warm.usedWorkerPool).toBe(false);
    for (const result of [cold, warm]) {
      const calls = getRelationships(result, 'CALLS').filter((edge) => edge.target === 'save');
      expect(calls.map(({ rel }) => [rel.sourceId, rel.targetId])).toEqual([
        ['Function:main.ts:selected', 'Method:models.ts:Address.save#0'],
      ]);
    }
  }, 120_000);
});

describe('TypeScript index signatures of same-named declarations', () => {
  // tsc: inA selects Address.save and inB Slot.save, as the two Box interfaces
  // live in different modules. inScript selects Cat.save: the global script
  // declarations of Shared merge, so its named property is the one that applies.
  const result = useFixture('ts-same-name-index-signatures', {
    'a.ts': `export class User { save(): number { return 1 } }
export class Address { save(): number { return 2 } }
export interface Box<T> { [k: number]: Address }
export function inA(v: Box<User>) { return v[0].save() }`,
    'b.ts': `export class Item { save(): number { return 3 } }
export class Slot { save(): number { return 4 } }
export interface Box<T> { [k: number]: Slot }
export function inB(v: Box<Item>) { return v[0].save() }`,
    'one.ts': `class Cat { save(): number { return 5 } }
class Dog { save(): number { return 6 } }
interface Shared<T> { [k: number]: Dog }`,
    'two.ts': `interface Shared<T> { tag: T }
function inScript(v: Shared<Cat>) { return v['tag'].save() }`,
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
  });
  it('keeps the signature of a type that no other declaration of its name can join', () => {
    const calls = getRelationships(result(), 'CALLS').filter(({ target }) => target === 'save');
    expect(
      calls
        .map(({ source, rel }) => [source, rel.targetId])
        .sort(([a], [b]) => compareCodeUnits(a, b)),
    ).toEqual([
      ['inA', 'Method:a.ts:Address.save#0'],
      ['inB', 'Method:b.ts:Slot.save#0'],
      ['inScript', 'Method:one.ts:Cat.save#0'],
    ]);
  });
});

describe('TypeScript indices with noImplicitAny disabled', () => {
  const result = useFixture('ts-loose-index-operands', {
    'main.ts': `class T { save() {} }
interface Named<E> { [k: number]: E; label: E }
function looseLiteral(v: T[]) { v['missing'].save() }
function looseString(v: T[], key: string) { v[key].save() }
function looseNumber(v: T[], key: number) { v[key].save() }
function looseSymbol(v: T[], key: symbol) { v[key].save() }
function looseNamed(v: Named<T>) { v['label'].save() }
function looseBoolean(v: T[]) { v[true].save() } // invalid
`,
    'tsconfig.json': '{"compilerOptions":{"strict":true,"noImplicitAny":false}}',
  });
  it('keeps permissive string and symbol lookups and rejects a boolean key', () => {
    const callers = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.rel.targetId === 'Method:main.ts:T.save#0')
      .map((edge) => edge.source)
      .sort(compareCodeUnits);
    expect(callers).toEqual([
      'looseLiteral',
      'looseNamed',
      'looseNumber',
      'looseString',
      'looseSymbol',
    ]);
  });
});

describe('C# index operands', () => {
  const result = useFixture('csharp-index-operands', { 'App.cs': cs });
  it('resolves integral, dictionary and overloaded indexers', () => {
    const callers = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.rel.targetId === 'Method:App.cs:User.Save#0')
      .map((edge) => edge.source)
      .sort(compareCodeUnits);
    expect(callers).toEqual([
      'BoolKey',
      'Custom',
      'CustomDictionary',
      'Expression',
      'FromEnd',
      'Implicit',
      'ImportedCustom',
      'NamedArgument',
      'Nested',
      'RelativeCustom',
      'StringKey',
      'Valid',
    ]);
  });
});

describe('C# numeric dictionary keys', () => {
  const result = useFixture('csharp-numeric-index-operands', {
    'App.cs': `using System.Collections.Generic;
class User { internal void Save() {} }
class ManualKey { public int Id; public string Other => ""; }
class KeyLimits { public const int Large = 300; public const int Small = 30; }
class App {
  internal void BadMutable(Dictionary<byte,User> d) { int k = GetIndex(); d[k].Save(); }
  static int GetIndex()=>1;
  internal void GoodMember(Dictionary<int,User> d, ManualKey h) { d[h.Id].Save(); }
  internal void BadMember(Dictionary<int,User> d, ManualKey h) { d[h.Other].Save(); }
  internal void BadFloat(Dictionary<int,User> d, float k) { d[k].Save(); }
  internal void BadLong(Dictionary<int,User> d, long k) { d[k].Save(); }
  internal void BadIntToByte(Dictionary<byte,User> d, int k) { d[k].Save(); }
  internal void BadFraction(Dictionary<int,User> d) { d[1.5].Save(); }
  internal void BadQualified(Dictionary<byte,User> d) { d[KeyLimits.Large].Save(); }
  internal void GoodQualified(Dictionary<byte,User> d) { d[KeyLimits.Small].Save(); }
  internal void BadLocal(Dictionary<byte,User> d) { const int k = 300; d[k].Save(); }
  internal void GoodWiden(Dictionary<long,User> d, int k) { d[k].Save(); }
  internal void GoodConstant(Dictionary<byte,User> d) { const int k = 1; d[k].Save(); }
  internal void GoodLiteral(Dictionary<byte,User> d) { d[1].Save(); }
  internal void GoodFloat(Dictionary<double,User> d, float k) { d[k].Save(); }
}`,
  });
  it('accepts implicit widening and representable constants', () => {
    const callers = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.rel.targetId === 'Method:App.cs:User.Save#0')
      .map((edge) => edge.source)
      .sort(compareCodeUnits);
    expect(callers).toEqual([
      'GoodConstant',
      'GoodFloat',
      'GoodLiteral',
      'GoodMember',
      'GoodQualified',
      'GoodWiden',
    ]);
  });
});

describe.each([
  {
    name: 'framework lists and interfaces',
    program: `using System;
using System.Collections.Generic;
class User { internal void Save() {} }
class Key { public static implicit operator int(Key k) => 0; }
class Test {
    void BadBool(List<User> v) { v[true].Save(); }
    void BadLong(IList<User> v, long k) { v[k].Save(); }
    void BadString(IReadOnlyList<User> v, string k) { v[k].Save(); }
    void BadNested(List<User[]> v) { v[true][0].Save(); }
    void BadQualified(System.Collections.Generic.List<User> v) { v["x"].Save(); }
    void BadMap(IDictionary<int, User> d) { d[true].Save(); }
    void BadReadMap(IReadOnlyDictionary<string, User> d) { d[true].Save(); }
    void GoodShort(List<User> v, short k) { v[k].Save(); }
    void GoodFromEnd(List<User> v, Index k) { v[k].Save(); }
    void GoodConversion(IList<User> v, Key k) { v[k].Save(); }
    void GoodMap(IReadOnlyDictionary<bool, User> d) { d[true].Save(); }
    void GoodCustom(Custom.List<User> v) { v[true].Save(); }
}
namespace Custom { class List<T> { public T this[bool k] => default; } }`,
    expected: ['GoodConversion', 'GoodCustom', 'GoodFromEnd', 'GoodMap', 'GoodShort'],
  },
  {
    name: 'same-named local and imported indexers',
    program: `using System.Collections.Generic;
class User { internal void Save() {} }
namespace Custom {
  public class List<T> { public T this[bool key] => default; }
  public interface IList<T> { T this[string key] { get; } }
}
namespace Consumer {
  using Custom;
  class App {
    void ImportedList(List<User> v) { v[true].Save(); }
    void ImportedInterface(IList<User> v) { v["x"].Save(); }
  }
}
namespace Local {
  class IReadOnlyList<T> { public T this[bool key] => default; }
  class App { void LocalList(IReadOnlyList<User> v) { v[true].Save(); } }
}`,
    expected: ['ImportedInterface', 'ImportedList', 'LocalList'],
  },
])('C# $name', ({ name, program, expected }) => {
  const result = useFixture('csharp-collection-index-' + name, { 'App.cs': program });
  it('resolves the compiler-accepted element calls', () => {
    const callers = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.rel.targetId === 'Method:App.cs:User.Save#0')
      .map((edge) => edge.source)
      .sort(compareCodeUnits);
    expect(callers).toEqual(expected);
  });
});

describe.each([true, false])('TypeScript property keys with noImplicitAny=%s', (noImplicitAny) => {
  const result = useFixture('ts-property-keys-' + noImplicitAny, {
    'probe.ts': `export {};
class User { save() {} }
interface Array<T> { [key: string]: T }
class Holder<T> { value!: T }
function arrayBoolean(v: User[]) { v[true].save() }
function arrayNumber(v: User[], k: number) { v[k].save() }
function genericBoolean(v: Holder<User>) { v[true].save() }
function genericNamed(v: Holder<User>) { v['value'].save() }
function anyKey(v: User[], k: any) { v[k].save() }
function neverKey(v: User[], k: never) { v[k].save() }
function narrow(v: User[], k: boolean | number) { if (typeof k === 'number') v[k].save() }
function anyReceiver(v: any) { v[true].save() }`,
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noImplicitAny } }),
  });
  it('keeps legal keys when Array is shadowed and refuses a boolean on both receivers', () => {
    const callers = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.rel.targetId === 'Method:probe.ts:User.save#0')
      .map((edge) => edge.source)
      .sort(compareCodeUnits);
    expect(callers).toEqual(['anyKey', 'arrayNumber', 'genericNamed', 'narrow', 'neverKey']);
  });
});

describe.each([true, false])(
  'TypeScript numeric signatures with named properties and noImplicitAny=%s',
  (noImplicitAny) => {
    const result = useFixture('ts-index-named-properties-' + noImplicitAny, {
      'probe.ts': `export {};
class User { save() {} }
class Address { save() {} }
interface Array<T> { [name: string]: T }
interface Box<T> { readonly tag?: T; [index: number]: Address }
function numeric(v: Box<User>) { v[0].save() }
function named(v: Box<User>) { v['tag']?.save() }
function namedVariable(v: Box<User>, k: 'tag') { v[k]?.save() }
function narrowed(v: Box<User>, k: string) { if (k === 'tag') v[k]?.save() }
function narrowUnion(v: Box<User>, k: 'missing' | 'tag') { if (k === 'tag') v[k]?.save() }
function missingLiteral(v: Box<User>) { v['missing'].save() }
function missingVariable(v: Box<User>, k: string) { v[k].save() }
function arrayNumber(v: User[], k: number) { v[k].save() }
function arrayMissing(v: User[]) { v['missing'].save() }
function arrayVariable(v: User[], k: string) { v[k].save() }
function localNamed(v: Array<User>) { v['missing'].save() }`,
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noImplicitAny } }),
    });
    it('distinguishes existing properties and numeric indices from missing or broad strings', () => {
      const calls = getRelationships(result(), 'CALLS').filter((edge) => edge.target === 'save');
      const users = [
        'arrayNumber',
        'localNamed',
        'named',
        'namedVariable',
        'narrowUnion',
        'narrowed',
      ];
      if (!noImplicitAny)
        users.push('arrayMissing', 'arrayVariable', 'missingLiteral', 'missingVariable');
      expect(
        calls
          .filter(({ rel }) => rel.targetId === 'Method:probe.ts:User.save#0')
          .map(({ source }) => source)
          .sort(compareCodeUnits),
      ).toEqual(users.sort(compareCodeUnits));
      expect(
        calls
          .filter(({ rel }) => rel.targetId === 'Method:probe.ts:Address.save#0')
          .map(({ source }) => source),
      ).toEqual(['numeric']);
    });
  },
);

describe.each([true, false])('TypeScript Array members with noImplicitAny=%s', (noImplicitAny) => {
  const result = useFixture('ts-array-members-' + noImplicitAny, {
    // The members are not elements: tsc types v['length'] as number and v['push'] as a function.
    'probe.ts': `export {};
class User { save() { return 1 } }
class Other { save() { return 2 } }
function element(v: User[]) { return v[0].save() }
function elementByName(v: User[]) { return v['0'].save() }
function arrayLength(v: User[]) { return v['length'].save() }
function arrayPush(v: User[]) { return v['push'].save() }
function objectMember(v: User[]) { return v['toString'].save() }
function readonlyLength(v: ReadonlyArray<User>) { return v['length'].save() }
function genericLength(v: Array<User>) { return v['length'].save() }
function recordMember(v: Record<string, User>) { return v['toString'].save() }`,
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noImplicitAny } }),
  });
  it('does not type an Array member as the element and keeps real element accesses', () => {
    const callers = getRelationships(result(), 'CALLS')
      .filter(({ rel }) => rel.targetId === 'Method:probe.ts:User.save#0')
      .map(({ source }) => source)
      .sort(compareCodeUnits);
    expect(callers).toEqual(['element', 'elementByName', 'recordMember']);
  });
});

describe('numeric property names', () => {
  const result = useFixture('ts-numeric-property', {
    'numeric.ts': `export {};
class Element { save() { return "Element" } }
class Special extends Element { save() { return "Special" } }
interface Box<T> { [key: symbol]: T; '0': Special }
interface Numeric<T extends Element> { [key: number]: Element; 0: Special }
interface Only<T> { '0': Special; other: T }
function byNumber(xs: Only<Element>) { return xs[0].save() }
function only(xs: Only<Element>) { return xs['0'].save() }
function quoted(xs: Box<Element>) { return xs['0'].save() }
function numeric(xs: Numeric<Element>) { return xs['0'].save() }
function other(xs: Numeric<Element>) { return xs['1'].save() }`,
  });
  it('uses the exact property before the index signature', () => {
    const calls = getRelationships(result(), 'CALLS').filter(({ target }) => target === 'save');
    expect(
      calls
        .map(({ source, rel }) => [source, rel.targetId])
        .sort((left, right) => compareCodeUnits(left.join(), right.join())),
    ).toEqual([
      ['byNumber', 'Method:numeric.ts:Special.save#0'],
      ['numeric', 'Method:numeric.ts:Special.save#0'],
      ['only', 'Method:numeric.ts:Special.save#0'],
      ['other', 'Method:numeric.ts:Element.save#0'],
      ['quoted', 'Method:numeric.ts:Special.save#0'],
    ]);
  });
});

describe.each([
  ['normal', '<script lang="ts">', 'export {};'],
  ['setup', '<script setup lang="ts">', ''],
])('module-local Array in a %s Vue script', (mode, open, moduleMarker) => {
  const result = useFixture('vue-local-array-' + mode, {
    'App.vue': `${open}
${moduleMarker}
interface Array<T> { [k: string]: T }
class User { marker = 1 }
function allowed(xs: User[]) { return xs[0].marker }
function missing(xs: User[], k: string) { return xs[k].marker }
</script>`,
    'tsconfig.json': '{"compilerOptions":{"strict":true}}',
  });
  it('keeps array shorthand subject to the built-in numeric index', () => {
    const reads = getRelationships(result(), 'ACCESSES').filter(
      ({ rel }) => rel.targetId === 'Property:App.vue:User.marker',
    );
    expect(reads.map(({ source }) => source)).toEqual(['allowed']);
  });
});

describe('value-only global Array in an embedded program', () => {
  const result = useFixture('vue-array-value', {
    'App.vue': `<script lang="ts">
export {};
declare global { var Array: ArrayConstructor }
class User { marker = 1 }
function numeric(xs: User[]) { return xs[0].marker }
function missing(xs: User[], k: string) { return xs[k].marker }
</script>`,
    'tsconfig.json': '{"compilerOptions":{"strict":true}}',
  });
  it('keeps the built-in index signature when the global value is redeclared', () => {
    const reads = getRelationships(result(), 'ACCESSES').filter(
      ({ rel }) => rel.targetId === 'Property:App.vue:User.marker',
    );
    expect(reads.map(({ source }) => source)).toEqual(['numeric']);
  });
});

describe('global Array augmentation in an embedded program', () => {
  const result = useFixture('vue-global-array', {
    'App.vue': `<script lang="ts">
export {};
declare global { interface Array<T> { entry: T } }
class User { marker = 1 }
function globalEntry(xs: User[]) { return xs['entry'].marker }
</script>`,
    'tsconfig.json': '{"compilerOptions":{"strict":true}}',
  });
  it('preserves the element reached through the global property', () => {
    expect(
      getRelationships(result(), 'ACCESSES').some(
        ({ source, rel }) =>
          source === 'globalEntry' && rel.targetId === 'Property:App.vue:User.marker',
      ),
    ).toBe(true);
  });
});

describe('TypeScript literal subscript spellings', () => {
  const name = 'longProperty' + 'x'.repeat(550);
  const result = useFixture('ts-index-property-spellings', {
    'probe.ts': String.raw`export {};
class User { save() {} }
class Address { save() {} }
interface Box<T> { readonly ${name}?: T; readonly tag?: T; [index: number]: Address }
interface Table<T> { [key: string]: T }
function longProperty(v: Box<User>) { v['${name}']?.save() }
function escaped(v: Box<User>) { v['\u0074ag']?.save() }
function delimiter(v: Table<User>) { v['left|~ right'].save() }`,
  });
  it('retains long and escaped declared members and delimiter-containing string keys', () => {
    const callers = getRelationships(result(), 'CALLS')
      .filter(({ rel }) => rel.targetId === 'Method:probe.ts:User.save#0')
      .map(({ source }) => source)
      .sort(compareCodeUnits);
    expect(callers).toEqual(['delimiter', 'escaped', 'longProperty']);
  });
});

describe.each([true, false])(
  'TypeScript exact declared keys with noImplicitAny=%s',
  (noImplicitAny) => {
    const long = 'a'.repeat(540);
    const result = useFixture('ts-index-exact-declared-properties-' + noImplicitAny, {
      'probe.ts': `export {};
class User { save() { return 1 } }
class Address { save() { return 2 } }
interface Box<T> { alphabet: T; ${long}: T; [n: number]: Address }
function tagOK(v: Box<User>) { return v["alphabet"].save() }
function prefixWrong(v: Box<User>) { return v["alphabogus"].save() }
function delimiterWrong(v: Box<User>) { return v["!|~"].save() }
function longOK(v: Box<User>) { return v["${long}"].save() }
function longWrong(v: Box<User>) { return v["${long}x"].save() }
function arrayLengthOnBox(v: Box<User>) { return v["length"].save() }
function arrayAtOnBox(v: Box<User>) { return v["at"].save() }
function numeric(v: Box<User>) { return v[0].save() }

interface Concrete<T> { owned: Address; [k: number]: T }
function namedOwner(v: Concrete<User>) { return v['owned'].save() }
function concreteNumeric(v: Concrete<User>) { return v[0].save() }
interface Quoted<T> { 'key|one': T; [n: number]: Address }
function quotedValid(v: Quoted<User>) { return v['key|one'].save() }
function quotedMissing(v: Quoted<User>) { return v['key|two'].save() }
function quotedNumeric(v: Quoted<User>) { return v[0].save() }

interface Methods<T> { make(): T; [n: number]: Address }
function namedMethod(v: Methods<User>) { return v['make']().save() }
function missingMember(v: Methods<User>) { return v['noSuchMember'].save() }
function methodNumeric(v: Methods<User>) { return v[0].save() }`,
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noImplicitAny } }),
    });
    it('resolves directly declared members and numeric elements to their written types', () => {
      const relationships = getRelationships(result(), 'CALLS');
      const calls = relationships.filter((edge) => edge.target === 'save');
      expect(
        relationships
          .filter(({ source }) => source === 'namedMethod')
          .map(({ rel }) => rel.targetId),
      ).toEqual(['Method:probe.ts:Methods.make#0']);
      const users = ['concreteNumeric', 'longOK', 'quotedValid', 'tagOK'];
      if (!noImplicitAny)
        users.push(
          'prefixWrong',
          'delimiterWrong',
          'longWrong',
          'arrayLengthOnBox',
          'arrayAtOnBox',
          'quotedMissing',
          'missingMember',
        );
      expect(
        calls
          .filter(({ rel }) => rel.targetId === 'Method:probe.ts:User.save#0')
          .map(({ source }) => source)
          .sort(compareCodeUnits),
      ).toEqual(users.sort(compareCodeUnits));
      expect(
        calls
          .filter(({ rel }) => rel.targetId === 'Method:probe.ts:Address.save#0')
          .map(({ source }) => source)
          .sort(compareCodeUnits),
      ).toEqual(['methodNumeric', 'namedOwner', 'numeric', 'quotedNumeric']);
    });
  },
);

const memberReadsTs = `class User { marker = 1; handler = () => this.marker; save() { return this.marker } }
class Gate { valid: User[] = [] }
function directMethod(v: User) { return v.save }
function directRead(v: User) { return v.marker }
function directCall(v: User) { return v.save() }
function validRead(v: User[], k: number) { return v[k].marker }
function validMethod(v: User[], k: number) { return v[k].save }
function validCall(v: User[]) { return v[0].handler() }
function invalidRead(v: User[]) { return v[true].marker }
function invalidMethod(v: User[]) { return v[true].save }
function invalidCall(v: User[]) { return v[true].handler() }
function invalidNested(v: User[][]) { return v[0][true].marker }
function invalidNamed(v: User[], k: boolean) { return v[k].marker }
function invalidString(v: User[], k: string) { return v[k].marker }
function wrongSibling(v: Gate) { return v.valid[true].marker }`;

const memberReadsCs = `using System;
class User { public int Marker = 1; public Func<int> Handler = () => 1; public int Save() => Marker; }
class Gate { public User[] Valid = Array.Empty<User>(); }
class App {
  static Func<int> directMethod(User v) => v.Save;
  static int directRead(User v) => v.Marker;
  static int directCall(User v) => v.Save();
  static int validRead(User[] v, int k) => v[k].Marker;
  static Func<int> validMethod(User[] v, int k) => v[k].Save;
  static int validCall(User[] v) => v[0].Handler();
  static int invalidRead(User[] v) => v[true].Marker;
  static Func<int> invalidMethod(User[] v) => v[true].Save;
  static int invalidCall(User[] v) => v[true].Handler();
  static int invalidNested(User[][] v) => v[0][true].Marker;
  static int invalidNamed(User[] v, bool k) => v[k].Marker;
  static int invalidString(User[] v, string k) => v[k].Marker;
  static int wrongSibling(Gate v) => v.Valid[true].Marker;
}`;

describe.each([
  { language: 'C#', file: 'App.cs', source: memberReadsCs, method: 'Save', field: 'Marker' },
  {
    language: 'TypeScript',
    file: 'probe.ts',
    source: memberReadsTs,
    method: 'save',
    field: 'marker',
  },
  {
    language: 'Vue',
    file: 'App.vue',
    source: `<script setup lang="ts">\n${memberReadsTs}\n</script>`,
    method: 'save',
    field: 'marker',
  },
])('$language indexed member reads', ({ language, file, source, method, field }) => {
  const result = useFixture('indexed-member-reads', {
    [file]: source,
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
  });

  it('retains accepted method groups, property reads, and calls', () => {
    const reads = getRelationships(result(), 'ACCESSES').map(({ source, target }) => [
      source,
      target,
    ]);
    const calls = getRelationships(result(), 'CALLS').map(({ source, target }) => [source, target]);
    expect(reads).toContainEqual(['directMethod', method]);
    expect(reads).toContainEqual(['directRead', field]);
    expect(reads).toContainEqual(['validRead', field]);
    expect(calls).toContainEqual(['directCall', method]);
    expect(reads).toContainEqual(['wrongSibling', language === 'C#' ? 'Valid' : 'valid']);
    if (language !== 'Vue') {
      expect(reads).toContainEqual(['validMethod', method]);
      expect(calls).toContainEqual(['validCall', language === 'C#' ? 'Handler' : 'handler']);
    }
  });

  it('omits terminal reads and calls whose receiver has a rejected index', () => {
    const edges = [
      ...getRelationships(result(), 'ACCESSES'),
      ...getRelationships(result(), 'CALLS'),
    ];
    expect(
      edges
        .filter(
          ({ source, target }) =>
            source.startsWith('invalid') || (source === 'wrongSibling' && target === field),
        )
        .map(({ source, rel }) => [source, rel.type, rel.targetId]),
    ).toEqual([]);
  });
});

describe.each(['', ' lang="js"'])('Vue JavaScript indexed member reads (%s)', (lang) => {
  const result = useFixture('vue-js-indexed-reads', {
    'App.vue': `<script setup${lang}>
class User { marker = 1 }
function coerced(v) { return v[true].marker }
coerced({true: new User()})
</script>`,
  });
  it('retains the existing read for a coerced JavaScript property key', () => {
    const reads = getRelationships(result(), 'ACCESSES').filter(
      ({ source }) => source === 'coerced',
    );
    expect(reads.map(({ rel }) => rel.targetId)).toEqual(['Property:App.vue:User.marker']);
  });
});

describe('Vue permissive indexed member reads', () => {
  const result = useFixture('vue-loose-indexed-reads', {
    'App.vue': `<script setup lang="ts">\n${memberReadsTs}\n</script>`,
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noImplicitAny: false } }),
  });
  it('retains reads with a string index accepted by the component project', () => {
    const reads = getRelationships(result(), 'ACCESSES').filter(
      ({ source }) => source === 'invalidString',
    );
    expect(reads.map(({ rel }) => rel.targetId)).toEqual(['Property:App.vue:User.marker']);
  });
});

describe.each([
  { key: 'bool', prefix: 'Valid', accepted: true },
  { key: 'int', prefix: 'Invalid', accepted: false },
])('C# custom indexer returning a $key-keyed dictionary', ({ key, prefix, accepted }) => {
  const result = useFixture('cs-custom-dictionary-result', {
    'App.cs': `class User { public int Marker = 1; public int Save() => Marker; }
namespace Custom {
  class Dictionary<K, V> { public System.Collections.Generic.Dictionary<${key}, User> this[int i] => default; }
}
class App {
  static int ${prefix}Nested(Custom.Dictionary<string, User[]> v) => v[0][true].Marker;
  static System.Func<int> ${prefix}NestedMethod(Custom.Dictionary<string, User[]> v) => v[0][true].Save;
  static int ${prefix}NestedCall(Custom.Dictionary<string, User[]> v) => v[0][true].Save();
}`,
  });
  it('uses the declared key for the terminal call, method group, and field read', () => {
    const edges = [
      ...getRelationships(result(), 'ACCESSES'),
      ...getRelationships(result(), 'CALLS'),
    ].filter(({ source }) => source.startsWith(prefix));
    expect(
      edges
        .map(({ source, rel }) => [source, rel.type, rel.targetId])
        .sort((left, right) => compareCodeUnits(left.join(), right.join())),
    ).toEqual(
      accepted
        ? [
            ['ValidNested', 'ACCESSES', 'Property:App.cs:User.Marker'],
            ['ValidNestedCall', 'CALLS', 'Method:App.cs:User.Save#0'],
            ['ValidNestedMethod', 'ACCESSES', 'Method:App.cs:User.Save#0'],
          ]
        : [],
    );
  });
});

const nestedSignatureResult = `class User { marker = 1; save() { return this.marker } }
interface Directory { [s: string]: User }
interface Box<T> { phantom?: T; [n: number]: Directory }
interface Inherited<T> extends Box<T> { note?: number }
function declared(v: Box<User[]>, k: string) { return v[0][k].marker }
function inherited(v: Inherited<User[]>, k: string) { return v[0][k].marker }
function named(v: Box<User[]>, k: string) { return v[0][k].save }`;

describe.each(['TypeScript', 'Vue'])('%s nested declared index results', (language) => {
  const embedded = language === 'Vue';
  const file = embedded ? 'App.vue' : 'probe.ts';
  const result = useFixture('ts-nested-signature-result', {
    [file]: embedded
      ? `<script setup lang="ts">\n${nestedSignatureResult}\n</script>`
      : nestedSignatureResult,
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
  });
  it('uses the written string-indexed result even when a generic argument is an array', () => {
    const reads = getRelationships(result(), 'ACCESSES').map(({ source, target }) => [
      source,
      target,
    ]);
    expect(reads).toContainEqual(['declared', 'marker']);
    if (embedded) expect(reads).toContainEqual(['inherited', 'marker']);
    else expect(reads).toContainEqual(['named', 'save']);
  });
});

describe('C# declared indexers across namespaces', () => {
  const result = useFixture('cs-declared-indexer-imports', {
    'Models.cs': `namespace Models {
  using System.Collections.Generic;
  public class User { public int Marker = 1; public int Save() => Marker; }
  public class Bag<K, V> { public Dictionary<K, V> this[int i] { get { return default; } } }
  public class ArrayBag<T> { public T[] this[int i] => default; }
  public class Scalar<T> { public T this[bool k] => default; }
  public class Overloaded<T> { public T this[bool k] => default; public T this[int k] => default; }
  public class Base<T> { public T this[bool k] => default; }
  public class Derived<T> : Base<T> { public T this[int k] => default; }
  public partial class Partial<T> { public T this[bool k] => default; }
  public partial class Partial<T> { public T this[int k] => default; }
  public class Pairs<T> { public T this[int a, int b] => default; }
}`,
    'App.cs': `using Models;
class App {
  static int Imported(Bag<bool, User> v) => v[0][true].Save();
  static System.Func<int> ImportedMethod(Bag<bool, User> v) => v[0][true].Save;
  static int ImportedBad(Bag<int, User> v) => v[0][true].Marker;
  static System.Func<int> ImportedBadMethod(Bag<int, User> v) => v[0][true].Save;
  static int Array(ArrayBag<User> v) => v[0][0].Save();
  static int ArrayBad(ArrayBag<User> v) => v[0][true].Marker;
  static int Scalar(Scalar<User> v) => v[true].Save();
  static int ScalarBad(Scalar<User> v) => v[0].Marker;
  static int Overload(Overloaded<User> v) => v[true].Save();
  static int OtherOverload(Overloaded<User> v) => v[0].Save();
  static int Inherited(Derived<User> v) => v[true].Save();
  static int Partial(Partial<User> v) => v[0].Save();
  static int Pair(Pairs<User> v) => v[0, 0].Save();
  static int Unknown(Scalar<User> v, dynamic k) => v[k].Save();
}`,
  });
  it('applies the declaration’s using directive and generic arguments while preserving open cases', () => {
    const reads = getRelationships(result(), 'ACCESSES').filter(
      ({ sourceFilePath }) => sourceFilePath === 'App.cs',
    );
    expect(reads.map(({ source, rel }) => [source, rel.targetId])).toEqual([
      ['ImportedMethod', 'Method:Models.cs:User.Save#0'],
    ]);
    const calls = getRelationships(result(), 'CALLS').filter(
      ({ rel }) => rel.targetId === 'Method:Models.cs:User.Save#0',
    );
    expect(calls.map(({ source }) => source).sort(compareCodeUnits)).toEqual([
      'Array',
      'Imported',
      'Inherited',
      'OtherOverload',
      'Overload',
      'Pair',
      'Partial',
      'Scalar',
      'Unknown',
    ]);
  });
});
