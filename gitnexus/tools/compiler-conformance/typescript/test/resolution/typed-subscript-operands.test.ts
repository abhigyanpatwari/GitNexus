import { registerIndexOperands } from '../../../support/matrix.js';
import {
  describe,
  expect,
  it,
  getRelationships,
  runPipelineFromRepo,
  useFixture,
  writeFixtureRepo,
} from '../../../support/fixtures.js';
import { compareCodeUnits } from '../../../../../dist/lib/utils.js';
import {
  emptyParseCache,
  loadParseCache,
  saveParseCache,
  type ParseCache,
} from '../../../../../dist/storage/parse-cache.js';
import { mergeStagedDurableParsedFileStore } from '../../../../../dist/storage/parsedfile-store.js';
import { runtimeParseIdentity } from '../../../bundled-worker.mjs';
import { createTempDir } from '../../../../../test/helpers/test-db.js';
import { after } from 'node:test';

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

describe('Array shadowed by a local type (#4461)', () => {
  const result = useFixture('ts-shadow-array', {
    'shadow.ts': `export {};
class User{ save(){return 1;} }
class Address{ save(){return 2;} }
interface Array<T> { [key:number]: Address; }
function shadow(xs:Array<User>){return xs[0].save();}
function normal(xs:User[]){return xs[0].save();}`,
  });

  it('uses the declared index result and keeps the standard element type', () => {
    const calls = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.target === 'save')
      .map((edge) => [edge.source, edge.rel.targetId])
      .sort(([a], [b]) => compareCodeUnits(a, b));
    expect(calls).toEqual([
      ['normal', 'Method:shadow.ts:User.save#0'],
      ['shadow', 'Method:shadow.ts:Address.save#0'],
    ]);
  });
});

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

  it('replays the declared result type and key from the durable parse cache', async () => {
    const sourceDir = await createTempDir('ts-index-signature-');
    after(() => sourceDir.cleanup());
    const cacheDir = await createTempDir('ts-index-cache-');
    after(() => cacheDir.cleanup());
    const repo = sourceDir.dbPath;
    const storage = cacheDir.dbPath;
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

describe('TypeScript indices with the compiler defaults', () => {
  const result = useFixture('ts-index-default-options', {
    'main.ts': `class T { save() {} }
function present(v: T[]) { v[0].save() }
function missing(v: T[]) { v['missing'].save() }
`,
    'tsconfig.json': '{"compilerOptions":{}}',
  });
  it('rejects an implicit-any index when both options are omitted (TypeScript 7)', () => {
    const saves = getRelationships(result(), 'CALLS').filter(({ target }) => target === 'save');
    expect(saves.map(({ source }) => source)).toEqual(['present']);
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

describe.each([false, true])('Vue context files with noResolve=%s', (noResolve) => {
  const result = useFixture('vue-context-index-' + noResolve, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { strict: true, noImplicitAny: false, noResolve },
      files: ['App.vue'],
    }),
    'App.vue': `<script setup lang="ts">
import { byName } from './other'
</script>`,
    'other.ts': `export class User { marker = 1 }
export function byName(xs: User[], key: string) { return xs[key].marker }
export function byIndex(xs: User[]) { return xs[0].marker }`,
  });

  it('applies implicit indexing only to files included in the project', () => {
    const readers = getRelationships(result(), 'ACCESSES')
      .filter(({ rel }) => rel.targetId === 'Property:other.ts:User.marker')
      .map(({ source }) => source)
      .sort(compareCodeUnits);
    expect(readers).toEqual(noResolve ? ['byIndex'] : ['byIndex', 'byName']);
  });
});

describe.each(['App.vue', 'app.ts'])('value-only global Array in %s', (file) => {
  const source = `export {};
declare global { var Array: ArrayConstructor }
class User { marker = 1 }
function numeric(xs: User[]) { return xs[0].marker }
function missing(xs: User[], k: string) { return xs[k].marker }`;
  const result = useFixture('ts-array-value', {
    [file]: file.endsWith('.vue') ? `<script lang="ts">\n${source}\n</script>` : source,
    'tsconfig.json': '{"compilerOptions":{"strict":true}}',
  });
  it('keeps the built-in index signature when the global value is redeclared', () => {
    const reads = getRelationships(result(), 'ACCESSES').filter(
      ({ rel }) => rel.targetId === `Property:${file}:User.marker`,
    );
    expect(reads.map(({ source }) => source)).toEqual(['numeric']);
  });
});

describe.each(['App.vue', 'app.ts'])('global Array augmentation in %s', (file) => {
  const source = `export {};
declare global { interface Array<T> { entry: T } }
class User { marker = 1 }
function globalEntry(xs: User[]) { return xs['entry'].marker }`;
  const result = useFixture('ts-global-array', {
    [file]: file.endsWith('.vue') ? `<script lang="ts">\n${source}\n</script>` : source,
    'tsconfig.json': '{"compilerOptions":{"strict":true}}',
  });
  it('preserves the element reached through the global property', () => {
    expect(
      getRelationships(result(), 'ACCESSES').some(
        ({ source, rel }) =>
          source === 'globalEntry' && rel.targetId === `Property:${file}:User.marker`,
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
      ).toEqual(['Method:probe.ts:Methods.make#0', 'Method:probe.ts:User.save#0']);
      const users = ['concreteNumeric', 'longOK', 'namedMethod', 'quotedValid', 'tagOK'];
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

registerIndexOperands([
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
]);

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
