import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadParseCache, saveParseCache } from '../../../../../dist/storage/parse-cache.js';
import { runtimeParseIdentity } from '../../../bundled-worker.mjs';
import { locatedCalls } from '../../../native/graph.mjs';
import { compareProject, comparePublishedCalls } from '../../check.mjs';
import { compilerReport } from '../../compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import {
  describe,
  expect,
  it,
  getRelationships,
  runPipelineFromRepo,
  useFixture,
  writeFixtureRepo,
} from '../../../support/fixtures.js';
import { emitTsScopeCaptures } from '../../../../../dist/core/ingestion/languages/typescript/captures.js';

const owners = [
  'export class User { finish() {} }',
  'export class Other { finish() {} }',
  'export class Factory {',
  '  plain(): Other { return new Other(); }',
  String.raw`  'lo\u0061d'(): User { return new User(); }`,
  '  0x10(): User { return new User(); }',
  '  ["a.b"](): User { return new User(); }',
  '  [(`templ`)](): Other { return new Other(); }',
  '  [-1](): User { return new User(); }',
  '  [Symbol.iterator](): User { return new User(); }',
  '}',
  'export class Decoy { "load"(): Other { return new Other(); } }',
  'export interface Shape { ["read-item"](): User; }',
  'export abstract class Abstract { abstract "read-item"(): Other; }',
].join('\n');

describe('TypeScript literal method return types', () => {
  const result = useFixture(
    'ts-literal-method-returns',
    {
      'owners.ts': owners,
      'use.ts': [
        'import { Abstract, Decoy, Factory, Shape } from "./owners.js";',
        'export function plain(f: Factory) { f.plain().finish(); }',
        'export function dot(f: Factory) { f.load().finish(); }',
        'export function bracket(f: Factory) { f["load"]().finish(); }',
        'export function numeric(f: Factory) { f[16]().finish(); }',
        'export function dotted(f: Factory) { f["a.b"]().finish(); }',
        'export function template(f: Factory) { f.templ().finish(); }',
        'export function signed(f: Factory) { f[-1]().finish(); }',
        'export function symbolic(f: Factory) { f[Symbol.iterator]().finish(); }',
        'export function assigned(f: Factory) { const user = f.load(); user.finish(); }',
        'export function decoy(f: Decoy) { f.load().finish(); }',
        'export function declared(f: Shape) { f["read-item"]().finish(); }',
        'export function abstract(f: Abstract) { f["read-item"]().finish(); }',
        'export function dynamicKey(f: any, key: string) { f[key]().finish(); }',
      ].join('\n'),
    },
    { skipDerivedGraphPhases: true, workerPoolSize: 1 },
  );

  it('emits one return annotation per declaration with the canonical member name', () => {
    const bindings = emitTsScopeCaptures(owners, 'owners.ts')
      .filter((capture) => capture['@type-binding.return'])
      .map((capture) => [capture['@type-binding.name'].text, capture['@type-binding.type'].text]);
    expect(bindings).toEqual([
      ['plain', 'Other'],
      ['load', 'User'],
      ['16', 'User'],
      ['a.b', 'User'],
      ['templ', 'Other'],
      ['-1', 'User'],
      ['[Symbol.iterator]', 'User'],
      ['load', 'Other'],
      ['read-item', 'User'],
      ['read-item', 'Other'],
    ]);
  });

  it('does not treat a namespace or function expression named Symbol as the global', () => {
    for (const source of [
      'namespace Symbol { export const iterator = "custom"; } class Local { [Symbol.iterator]() {} }',
      'const f = function Symbol() { class Local { [Symbol.iterator]() {} } };',
    ]) {
      const names = emitTsScopeCaptures(source, 'shadow.ts')
        .filter((capture) => capture['@declaration.method'])
        .map((capture) => capture['@declaration.name'].text);
      expect(names).not.toContain('[Symbol.iterator]');
    }
  });

  it('distinguishes local Symbol values from erased namespaces across statement boundaries', () => {
    const method = 'class Bag { [Symbol.iterator]() {} }';
    for (const [prefix, global] of [
      ['namespace Symbol { export const iterator = "custom"; }\n', false],
      ['export declare namespace Symbol { const iterator: "custom"; }\n', false],
      ['declare const Symbol: { readonly iterator: "custom" };\n', false],
      ['declare function Symbol(): string;\n', false],
      ['namespace Symbol { export type Key = string; } ', true],
      ['export namespace Symbol { export namespace Keys { export interface Item {} } }\n', true],
      ['namespace Other { export var Symbol = { iterator: "other" }; }\n', true],
      ['namespace Other.Symbol { export const iterator = "other"; }\n', true],
    ] as const) {
      const names = emitTsScopeCaptures(prefix + method + '\nexport {};', 'bindings.ts')
        .filter((capture) => capture['@declaration.method'])
        .map((capture) => capture['@declaration.name'].text);
      expect(names.includes('[Symbol.iterator]'), prefix).toBe(global);
    }
  });

  it('selects both the producing member and its declared result across files', () => {
    const { graph } = result();
    const calls = [...graph.iterRelationshipsByType('CALLS')].filter((edge) =>
      edge.sourceId.startsWith('Function:use.ts:'),
    );
    for (const [caller, producer, resultOwner] of [
      ['plain', 'Factory.plain', 'Other'],
      ['dot', 'Factory.load', 'User'],
      ['bracket', 'Factory.load', 'User'],
      ['numeric', 'Factory.16', 'User'],
      ['dotted', 'Factory.a.b', 'User'],
      ['template', 'Factory.templ', 'Other'],
      ['signed', 'Factory.-1', 'User'],
      ['symbolic', 'Factory.[Symbol.iterator]', 'User'],
      ['assigned', 'Factory.load', 'User'],
      ['decoy', 'Decoy.load', 'Other'],
      ['declared', 'Shape.read-item', 'User'],
      ['abstract', 'Abstract.read-item', 'Other'],
    ]) {
      expect(
        calls
          .filter((edge) => edge.sourceId === `Function:use.ts:${caller}`)
          .map((edge) => edge.targetId)
          .sort(),
        caller,
      ).toEqual(
        [`Method:owners.ts:${producer}#0`, `Method:owners.ts:${resultOwner}.finish#0`].sort(),
      );
    }
    expect(calls.filter((edge) => edge.sourceId === 'Function:use.ts:dynamicKey')).toEqual([]);
  });
});

it('resolves typed symbol aliases separately from same-spelled string methods on replay', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-symbol-key-'));
  const repo = path.join(root, 'repo');
  const storage = path.join(root, 'store');
  try {
    writeFixtureRepo(repo, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          strict: true,
          target: 'ES2023',
          module: 'ESNext',
          types: [],
          noEmit: true,
        },
      }),
      'owners.ts': `export class User { save() {} }
const key: typeof Symbol.hasInstance = Symbol.hasInstance;
function isUser(x: unknown): x is User { return x instanceof User }
export class Opaque { static [key](x: unknown): x is User { return isUser(x) } }
export class Dual {
  static [key](x: unknown): x is User { return isUser(x) }
  static "[key]"(v: unknown) { return !!v }
}
export function byAlias(v: unknown) { return [Opaque[key](v), Dual[key](v)]; }
const iterator: typeof Symbol.iterator = Symbol.iterator;
export class Factory { [iterator](): User { return new User() } }
export function chain(f: Factory) { return f[iterator]().save() }
export function wide(f: Factory) { const k = Symbol.iterator; return f[k]() }
export function copied(f: Factory) { const k = iterator; return f[k]() }
export function exact(f: Factory) { const k: typeof Symbol.iterator = iterator; return f[k]() }
export function masked(f: Factory) {
  const Symbol = {iterator};
  const k: typeof Symbol.iterator = iterator;
  return f[k]();
}`,
      'app.ts': `import { Opaque, Dual, Factory } from "./owners.js";
export function direct(v: unknown) { return [Opaque[Symbol.hasInstance](v), Dual[Symbol.hasInstance](v), Dual["[key]"](v)]; }
export function shadow(v: unknown) { const key = "[key]"; return Dual[key](v) }
export function nested(f: Factory) { return f[Symbol.iterator]().save() }
export function unknown(v: unknown) { return Opaque["[key]"](v) }
export function masked(v: unknown) { const key = "[key]"; return Opaque[key](v) }`,
      'base.ts': `const key: typeof Symbol.iterator = Symbol.iterator;
const other: typeof Symbol.iterator = Symbol.iterator;
class Base { [key]() {} }
export class Quoted extends Base { "[key]"() {} }
export class Direct extends Base { [Symbol.iterator]() {} }
export class Alias extends Base { [other]() {} }
class Strings { "[key]"() {} "[Symbol.iterator]"() {} }
export class Separate extends Strings { [key]() {} }
export class Builtin extends Strings { [Symbol.iterator]() {} }
export class Sides { static [key]() {} [other]() {} }
export class Spelling { static [key]() {} "[key]"() {} }
export function use(a: Sides, b: Spelling) {
  a[key](); Sides[key](); b["[key]"](); Spelling[other]();
}
class Getter { get [key]() { return Math.random } }
class StaticGetter { static get [key]() { return Math.random } }
export function read(g: Getter) { g[key](); StaticGetter[key](); }`,
      'overloads.ts': `const key: typeof Symbol.iterator = Symbol.iterator;
const other: typeof Symbol.iterator = Symbol.iterator;
export interface Shape { [key](x: number): number }
export interface Shape { [other](x: string): string }
export class Provider implements Shape {
  [key](x: number): number;
  [key](x: string): string;
  [key](x: number | string) { return x }
}
export class Derived extends Provider implements Shape {
  [other](x: number): number;
  [other](x: string): string;
  [other](x: number | string) { return x }
}
export class Mixed {
  [key](x: number): number;
  [other](x: string): string;
  [Symbol.iterator](x: number | string) { return x }
}
export function calls(a: Shape, p: Provider, d: Derived, m: Mixed) {
  a[key](1); a[other]("s"); p[key](2); d[other]("t"); m[key](3); m[other]("u");
}`,
    });
    // The two string accesses are absent on Opaque. Neither an unannotated
    // copy nor a shadowed Symbol object preserves the unique symbol type.
    const diagnostics = [
      'app.ts:5:45 TS7053',
      'app.ts:6:65 TS7053',
      'owners.ts:13:69 TS7053',
      'owners.ts:14:64 TS7053',
      'owners.ts:19:9 TS7053',
    ];
    const identity = await runtimeParseIdentity();
    for (const replay of [false, true]) {
      const parseCache = await loadParseCache(storage, identity, storage);
      const { pipeline, counts } = await compareProject(
        repo,
        { parseCache, workerPoolSize: 1 },
        diagnostics,
      );
      expect(pipeline.usedWorkerPool).toBe(!replay);
      expect(counts.CALLS).toBe(24);
      expect(counts.USES).toBe(17);
      expect(counts.METHOD_OVERRIDES).toBe(5);
      expect(counts.METHOD_IMPLEMENTS).toBe(3);
      for (const [id, name] of [
        ['owners.ts:Dual.[Symbol.hasInstance]#1', '[key]'],
        ['base.ts:Spelling.[key]#0', '[key]'],
        ['base.ts:Spelling.[Symbol.iterator]#0', '[key]'],
        ['base.ts:Strings.["[Symbol.iterator]"]#0', '["[Symbol.iterator]"]'],
        ['base.ts:Sides.[Symbol.iterator]#0@10:21', '[key]'],
        ['base.ts:Sides.[Symbol.iterator]#0@10:39', '[other]'],
      ])
        expect(pipeline.graph.getNode('Method:' + id)?.properties.name, id).toBe(name);
      if (replay) expect(pipeline.parseCacheHitFileCount).toBe(4);
      else await saveParseCache(storage, parseCache);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const symbolProjectConfig = JSON.stringify({
  compilerOptions: {
    target: 'ESNext',
    module: 'Preserve',
    allowJs: true,
    checkJs: true,
    strict: true,
    types: [],
    noEmit: true,
  },
});

it('type literals distinguish computed overloads from literal strings with the same spelling', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-computed-signatures-'));
  try {
    writeFixtureRepo(root, {
      'tsconfig.json': symbolProjectConfig,
      'string.ts': `const key = "read"
export type Item = {[key](n:string):number;read(n:number):number;'[key]'(n:string):number}
export function use(x:Item){return x[key]('a')+x.read(1)+x['[key]']('s')}`,
      'symbol.ts': `const key: typeof Symbol.iterator = Symbol.iterator
export type Item = {[key](n:string):number;[Symbol.iterator](n:number):number;'[Symbol.iterator]'(n:string):number}
export function use(x:Item){return x[key]('a')+x[Symbol.iterator](1)+x['[Symbol.iterator]']('s')}`,
      'number.ts': `const key = 0
export type Item = {[key](v:string):number;0(v:number):number}
export function use(x:Item){return x[key]('a')+x[0](1)}`,
      'late.ts': `export type Item = {[key](v:string):number;read(v:number):number}
const key = "read"
export function use(x:Item){return x[key]('a')+x.read(1)}`,
      'contract.ts': `export interface Item {[key](v:string):number;[Symbol.iterator](v:number):number}
const key: typeof Symbol.iterator = Symbol.iterator
export function use(x:Item){return x[key]('a')+x[Symbol.iterator](1)}`,
      'opaque.ts': `declare const key:string
export type Item={'[key]'():number; '[Symbol.iterator]'():number}
export function dynamic(x:Item){return x[key]()+x[Symbol.iterator]()}
export function actual(x:Item){return x['[key]']()+x['[Symbol.iterator]']()}`,
    });
    const { pipeline, counts } = await compareProject(root, { workerPoolSize: 1 }, [
      'opaque.ts:3:39 TS7053',
      'opaque.ts:3:48 TS7053',
    ]);
    expect(counts.CALLS).toBe(14);
    for (const [id, label] of [
      ['string.ts:Item.read#1@2:20', '[key]'],
      ['string.ts:Item.[key]#1', '[key]'],
      ['symbol.ts:Item.[Symbol.iterator]#1@2:20', '[key]'],
      ['symbol.ts:Item.["[Symbol.iterator]"]#1', '["[Symbol.iterator]"]'],
      ['number.ts:Item.0#1@2:20', '[key]'],
      ['late.ts:Item.read#1@1:20', '[key]'],
      ['contract.ts:Item.[Symbol.iterator]#1@1:23', '[key]'],
    ])
      expect(pipeline.graph.getNode('Method:' + id)?.properties.name, id).toBe(label);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('keeps local Symbol values from selecting a well-known method', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-symbol-shadow-'));
  const repo = path.join(root, 'repo');
  const storage = path.join(root, 'store');
  try {
    writeFixtureRepo(repo, {
      'tsconfig.json': symbolProjectConfig,
      'keys.ts': `export class Keys { [Symbol.iterator](){} }
export function direct(v:Keys){v[Symbol.iterator]()}`,
      'mask.ts': 'export const iterator = "toString";',
      'loader.ts': `import {Keys} from "./keys";
import Symbol = require("./mask");
export function load(v:Keys){v[Symbol.iterator]()}`,
      'alias.ts': `import {Keys} from "./keys";
namespace Host { export const iterator = "toString" }
import Symbol = Host;
export function alias(v:Keys){v[Symbol.iterator]()}`,
      'resources.js': `class Receiver { [Symbol.iterator](){} }
class Resource {
  /** @type {"toString"} */ iterator="toString";
  [Symbol.dispose](){}
}
/** @param {Receiver} v @param {Resource} r */
export function block(v,r){ using Symbol=r;v[Symbol.iterator]() }
/** @param {Receiver} v @param {Resource} r */
export async function wait(v,r){ await using Symbol=r;v[Symbol.iterator]() }
/** @param {Receiver} v @param {Resource} r */
export function loop(v,r){ for(using Symbol of [r])v[Symbol.iterator]() }
/** @param {Receiver} v @param {Resource} r */
export async function loopAsync(v,r){ for(await using Symbol of [r])v[Symbol.iterator]() }
/** @param {Receiver} v */
export function outside(v){v[Symbol.iterator]()}`,
    });
    // Each shadow selects Object.toString from the host library. Only the
    // two unshadowed calls may reach an application method.
    const identity = await runtimeParseIdentity();
    for (const replay of [false, true]) {
      const parseCache = await loadParseCache(storage, identity, storage);
      const { counts, pipeline } = await compareProject(
        repo,
        { parseCache, workerPoolSize: 1 },
        [],
      );
      expect(counts.CALLS).toBe(2);
      expect(pipeline.usedWorkerPool).toBe(!replay);
      if (replay) expect(pipeline.parseCacheHitFileCount).toBe(5);
      else await saveParseCache(storage, parseCache);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('resolves literal symbol keys on receivers with identical method names', async () => {
  function source(js: boolean) {
    return [
      'const bag = { [Symbol.iterator](){}, [Symbol.asyncIterator](){} };',
      'const nested = { [Symbol["iterator"]](){}, [(Symbol).asyncIterator](){} };',
      'class Keys {',
      '  [Symbol.iterator](){}',
      '  static [Symbol.iterator](){}',
      '  [Symbol.asyncIterator](){}',
      '  static [Symbol.asyncIterator](){}',
      '  ["[Symbol.iterator]"](){}',
      '}',
      'export function use(){bag[Symbol.iterator](); bag[Symbol.asyncIterator]()}',
      'export function read(){nested[Symbol.iterator](); nested[Symbol.asyncIterator]()}',
      js ? '/** @param {Keys} v */' : '',
      'export function direct(v' + (js ? '' : ':Keys') + '){',
      '  v[Symbol["iter\\u0061tor"]](); Keys[(Symbol).iterator]();',
      '  v?.[Symbol[`asyncIterator`]](); Keys[Symbol?.["asyncIterator"]]?.();',
      '  v["[Symbol.iterator]"]();',
      '}',
      js ? '/** @param {Keys} v @param {{iterator:"toString"}} Symbol */' : '',
      'export function local(' +
        (js ? 'v, Symbol' : 'v:Keys, Symbol:{iterator:"toString"}') +
        '){v[Symbol["iterator"]]()}',
    ].join('\n');
  }
  const files = { 'app.js': source(true), 'typed.ts': source(false) };
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-symbol-keys-'));
  const repo = path.join(root, 'repo');
  const storage = path.join(root, 'store');
  try {
    writeFixtureRepo(repo, { 'tsconfig.json': symbolProjectConfig, ...files });
    // Compare by declaration position. The string and symbol deliberately
    // share a spelling, and static and instance methods share their names.
    const { CALLS, publishedCalls } = compilerReport(repo);
    const expected = CALLS.sites.map((site, i) => ({ ...site, caller: publishedCalls[i].caller }));
    expect(expected).toHaveLength(18);
    const identity = await runtimeParseIdentity();
    for (const replay of [false, true]) {
      const parseCache = await loadParseCache(storage, identity, storage);
      const pipeline = await runPipelineFromRepo(repo, () => {}, { parseCache, workerPoolSize: 1 });
      comparePublishedCalls(expected, locatedCalls(pipeline.graph), []);
      expect(pipeline.usedWorkerPool).toBe(!replay);
      if (replay) expect(pipeline.parseCacheHitFileCount).toBe(2);
      else await saveParseCache(storage, parseCache);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('resolves static keys on private and nested literal receivers', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-symbol-literals-'));
  function source(js: boolean) {
    return [
      'class Decoy { [Symbol.iterator](){} [Symbol.asyncIterator](){} ["a.b"](){} run(){} }',
      'export function direct(){',
      '  const local = { [Symbol.iterator](){}, [Symbol.asyncIterator](){}, ["a.b"](){}, run(){} };',
      '  local[Symbol.iterator](); local[Symbol.asyncIterator](); local["a.b"](); local.run();',
      '}',
      'export function nested(){',
      '  const box = {',
      '    part: { [Symbol.iterator](){}, [Symbol.asyncIterator](){}, run(){} },',
      '    other: { [Symbol.asyncIterator](){}, run(){} },',
      '  };',
      '  box.part[Symbol.iterator](); box["part"][Symbol.asyncIterator](); box["part"].run();',
      '  box["other"][Symbol.asyncIterator](); box.other.run();',
      '}',
      js ? '/** @param {any} key */' : '',
      'export function dynamic(' + (js ? 'key' : 'key: any') + '){',
      js ? '  /** @type {any} */' : '',
      '  const box' + (js ? '' : ': any') + ' = {part: { [Symbol.iterator](){}, run(){} }};',
      '  box[key][Symbol.iterator](); box["part"][key]();',
      '}',
      'export function masked(){',
      '  const bag = { [Symbol.iterator](){}, toString: Math.random };',
      '  {',
      js ? '    /** @type {{iterator:"toString"}} */' : '',
      '    const Symbol' + (js ? '' : ':{iterator:"toString"}') + ' = { iterator: "toString" };',
      '    bag[Symbol.iterator]();',
      '  }',
      '}',
    ].join('\n');
  }
  try {
    writeFixtureRepo(root, {
      'tsconfig.json': symbolProjectConfig,
      'app.js': source(true),
      'typed.ts': source(false),
    });
    const { counts } = await compareProject(root, { workerPoolSize: 1 });
    expect(counts.CALLS).toBe(18);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('preserves grouped calls on private object methods without calling getters', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-grouped-literals-'));
  const source = `class Decoy { [Symbol.iterator](){} run(){} }
export function direct(){
  const local = { [Symbol.iterator](){}, run(){} };
  (local[Symbol.iterator])(); (local.run)(); ((local[Symbol.iterator]))(); local.run();
}
export function nested(){
  const box = { part: { [Symbol.iterator](){}, run(){} } };
  (box.part[Symbol.iterator])(); (box.part.run)(); ((box["part"][Symbol.iterator]))(); box.part.run();
}
export function returned(){
  const x = { get [Symbol.iterator](){return Math.random}, get run(){return Math.random} };
  (x[Symbol.iterator])(); (x.run)();
}`;
  try {
    writeFixtureRepo(root, {
      'tsconfig.json': symbolProjectConfig,
      'app.js': source,
      'typed.ts': source,
    });
    const { counts } = await compareProject(root, { workerPoolSize: 1 });
    expect(counts.CALLS).toBe(16);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('resolves computed keys on callable data properties without conflating names', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-symbol-values-'));
  const source = (js: boolean) => `class Decoy { [Symbol.iterator](){} [Symbol.asyncIterator](){} }
export function direct(){
  const bag = {
    [Symbol.iterator]: () => 1,
    [Symbol.asyncIterator]: function () { return 2 },
    ["[Symbol.iterator]"]: () => 3,
  };
  bag[Symbol.iterator](); bag[Symbol.asyncIterator](); bag["[Symbol.iterator]"]();
}
export function second(){
  const bag = { [Symbol["iterator"]]: function next(){ return 4 }, ["x.y"]: () => 5 };
  bag[Symbol.iterator](); bag["x.y"]();
}
export function shadowed(){
  const bag = { [Symbol.iterator]: () => 6, toString: Math.random };
  {
    ${js ? '/** @type {{iterator:"toString"}} */' : ''}
    const Symbol${js ? '' : ':{iterator:"toString"}'} = { iterator: "toString" };
    bag[Symbol.iterator]();
  }
}`;
  try {
    writeFixtureRepo(root, {
      'tsconfig.json': symbolProjectConfig,
      'app.js':
        source(true) +
        `
export const left = { [Symbol.iterator]: () => 7, [Symbol.asyncIterator]: () => 8 };
export const right = { [Symbol.iterator]: () => 9, [Symbol.asyncIterator]: () => 10 };`,
      'typed.ts':
        source(false) +
        `
import { left, right as other } from "./app.js";
export function use(){
  left[Symbol.iterator](); other[Symbol.asyncIterator]();
  left[Symbol.asyncIterator](); other[Symbol.iterator]();
}`,
    });
    const { counts } = await compareProject(root, { workerPoolSize: 1 });
    expect(counts.CALLS).toBe(14);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('retains unaffected object calls across writes to computed and ordinary keys', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-symbol-write-'));
  const source = `const bag = { [Symbol.iterator]: () => 1, run: () => 2, keep: () => 3 };
bag[Symbol.iterator](); bag.run(); bag.keep();
bag[Symbol.iterator] = Math.random;
bag[Symbol.iterator](); bag.run(); bag.keep();
bag.run = Math.random;
export function after(){ bag[Symbol.iterator](); bag.run(); bag.keep() }
export function shadow(){ const bag = { [Symbol.iterator]: () => 4, run: () => 5, keep: () => 6 };
  bag[Symbol.iterator](); bag.run(); bag.keep() }
const first = { [Symbol.iterator]: () => 1, keep: () => 2 };
const copy = first;
copy[Symbol.iterator] = Math.random;
export function read(){ first[Symbol.iterator](); first.keep() }`;
  const files = { 'app.js': source, 'typed.ts': source };
  try {
    writeFixtureRepo(root, { 'tsconfig.json': symbolProjectConfig, ...files });
    // TS retains the original signatures after assignment. They no longer
    // identify an implementation for calls to the two replaced functions.
    const { CALLS } = compilerReport(root);
    expect(CALLS.sites).toHaveLength(28);
    const { graph } = await runPipelineFromRepo(root, () => {}, { workerPoolSize: 1 });
    const actual = locatedCalls(graph).map(({ file, start, target }) => [file, start, target]);
    const expected = Object.keys(files).flatMap((file) =>
      [
        ['2:0', '1:33'],
        ['2:24', '1:47'],
        ['2:35', '1:62'],
        ['4:24', '1:47'],
        ['4:35', '1:62'],
        ['6:60', '1:62'],
        ['8:2', '7:59'],
        ['8:26', '7:73'],
        ['8:37', '7:88'],
        ['12:50', '9:50'],
      ].map(([start, declaration]) => [file, start, file + '#' + declaration]),
    );
    expect(actual.sort()).toEqual(expected.sort());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('tracks replacements on the original exported object through named re-exports', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-exported-symbol-write-'));
  try {
    writeFixtureRepo(root, {
      'tsconfig.json': symbolProjectConfig,
      'lib.js': `export const bag={ [Symbol.iterator]:()=>1,run:()=>2, [Symbol.asyncIterator](){return 3} };
bag[Symbol.iterator]=Math.random; bag[Symbol.asyncIterator]=Math.random;
export const other={ [Symbol.iterator]:()=>1,run:()=>2, [Symbol.asyncIterator](){return 3} };
other.run=Math.random;`,
      'barrel.ts': 'export {bag as aliased,other as right} from "./lib.js";',
      'app.ts': `import {bag,other as left} from "./lib.js";
import {aliased as fromBarrel,right} from "./barrel.js";
export function use(){bag[Symbol.iterator]();bag.run();bag[Symbol.asyncIterator](); left[Symbol.iterator]();left.run();left[Symbol.asyncIterator]()}
export function barrel(){fromBarrel[Symbol.iterator]();fromBarrel.run();fromBarrel[Symbol.asyncIterator]();right[Symbol.iterator]();right.run();right[Symbol.asyncIterator]()}`,
    });
    const { CALLS } = compilerReport(root);
    expect(CALLS.sites).toHaveLength(12);
    const { graph } = await runPipelineFromRepo(root, () => {}, { workerPoolSize: 1 });
    const actual = locatedCalls(graph).map(({ start, target }) => [start, target]);
    expect(actual.sort()).toEqual([
      ['3:119', 'lib.js#3:56'],
      ['3:45', 'lib.js#1:47'],
      ['3:84', 'lib.js#3:39'],
      ['4:107', 'lib.js#3:39'],
      ['4:144', 'lib.js#3:56'],
      ['4:55', 'lib.js#1:47'],
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('keeps earlier and shadowed calls when an importer overwrites its receiver', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-imported-symbol-write-'));
  try {
    writeFixtureRepo(root, {
      'tsconfig.json': symbolProjectConfig,
      'lib.js': `export const bag={ [Symbol.iterator]:()=>1,run:()=>2 };
export const control={ [Symbol.iterator]:()=>3,run:()=>4 };`,
      'app.ts': `import {bag,control as other} from "./lib.js";
bag[Symbol.iterator](); bag.run();
bag[Symbol.iterator]=Math.random;
const copy=other; const alias=copy; alias.run=Math.random;
export function read(){bag[Symbol.iterator]();bag.run();other[Symbol.iterator]();other.run()}
export function shadow(){const bag={ [Symbol.iterator]:()=>5,run:()=>6 };bag[Symbol.iterator]();bag.run()}`,
    });
    const { CALLS } = compilerReport(root);
    expect(CALLS.sites).toHaveLength(8);
    const { graph } = await runPipelineFromRepo(root, () => {}, { workerPoolSize: 1 });
    const actual = locatedCalls(graph).map(({ start, target, caller }) => [start, target, caller]);
    expect(actual.sort()).toEqual([
      ['2:0', 'lib.js#1:37', 'app.ts'],
      ['2:24', 'lib.js#1:47', 'app.ts'],
      ['5:46', 'lib.js#1:47', 'app.ts#5:7'],
      ['5:56', 'lib.js#2:41', 'app.ts#5:7'],
      ['6:73', 'app.ts#6:55', 'app.ts#6:7'],
      ['6:96', 'app.ts#6:65', 'app.ts#6:7'],
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('keeps calls before an imported receiver is written through ordinary const copies', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-imported-copy-write-'));
  const source = `import {control as other} from "./lib.js";
other.run();
const copy=other; const alias=(copy); alias.run=Math.random;
export function read(){other.run();other.keep()}
export function shadow(){const other={run:()=>6};other.run()}`;
  const files = {
    'lib.js': 'export const control={run:()=>4,keep:()=>5};',
    'plain.js': source,
    'typed.ts': source.replace('(copy)', 'copy'),
  };
  try {
    writeFixtureRepo(root, { 'tsconfig.json': symbolProjectConfig, ...files });
    // The assigned Math.random still satisfies the original signature. Only
    // the preceding read calls that original implementation.
    const { CALLS } = compilerReport(root);
    const readers = ['plain.js', 'typed.ts'];
    expect(CALLS.sites.map(({ file, start, target }) => [file, start, target]).sort()).toEqual(
      readers
        .flatMap((file) => [
          [file, '2:0', 'lib.js#1:26'],
          [file, '4:23', 'lib.js#1:26'],
          [file, '4:35', 'lib.js#1:37'],
          [file, '5:49', file + '#5:42'],
        ])
        .sort(),
    );
    await assertCachedCalls(
      files,
      readers.flatMap((file) => [
        'File:' + file + ' -> Function:lib.js:control.run',
        'Function:' + file + ':read -> Function:lib.js:control.keep',
        'Function:' + file + ':shadow -> Function:' + file + ':shadow.run@4:38',
      ]),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('keeps const import copies in the scope that captured them', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-imported-copy-chain-'));
  const copies = 'const b=a,c=b,d=c,e=d,f=e,g=f,h=g,i=h,j=i;j.run=Math.random;';
  const source = `import {control as other} from "./lib.js";
const a=other;
{const other={run:()=>6};${copies}}
export function read(){return other.run()}`;
  const files = {
    'lib.js': 'export const control={run:()=>4};',
    'plain.js': source,
    'typed.ts': source.replace('{const other={run:()=>6};', '{const a={run:()=>6};'),
  };
  try {
    writeFixtureRepo(root, { 'tsconfig.json': symbolProjectConfig, ...files });
    const { CALLS } = compilerReport(root);
    expect(CALLS.sites.map(({ file, start, target }) => [file, start, target]).sort()).toEqual(
      ['plain.js', 'typed.ts'].map((file) => [file, '4:30', 'lib.js#1:26']),
    );
    await assertCachedCalls(files, ['Function:typed.ts:read -> Function:lib.js:control.run']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('selects a function stored at a computed key in its original lexical scope', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-symbol-assigned-'));
  const source = `import { actual as target, other, third } from "./library.js";
export function read(){
  const map={ [Symbol.iterator]:target, [Symbol.asyncIterator]:(other), ["[Symbol.iterator]"]:third };
  map[Symbol.iterator](); map[Symbol.asyncIterator](); map["[Symbol.iterator]"]();
}
export function own(){
  function target(){return 4}
  const map={ [Symbol.iterator]:target };
  map[Symbol.iterator]();
}
export function local(){
  const copy=target;
  const arrow=()=>4;
  const map={ [Symbol.iterator]:copy, [Symbol.asyncIterator]:arrow };
  map[Symbol.iterator]();map[Symbol.asyncIterator]();
}
const stored={ [Symbol.iterator]:other };
export function moduleCall(){stored[Symbol.iterator]()}
export function keys(){
  const map={ "run":target, 42:third };
  map.run();map[42]();
}
export function nested(){
  const map={ [Symbol.iterator]:target };
  { const target=Math.random; map[Symbol.iterator](); }
}
export function copied(){
  let saved=target;
  const map={ [Symbol.iterator]:saved };
  saved=other;
  map[Symbol.iterator]();
}
export function external(){
  const target=Math.random;
  const map={ [Symbol.iterator]:target };
  map[Symbol.iterator]();
}`;
  try {
    writeFixtureRepo(root, {
      'tsconfig.json': symbolProjectConfig,
      'library.js': `export function actual(){return 1}
export function other(){return 2}
export function third(){return 3}`,
      'app.js': source,
      'typed.ts': source,
    });
    const { counts } = await compareProject(root, { workerPoolSize: 1 });
    expect(counts.CALLS).toBe(22);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('resolves grouped function values at static keys under their original declarations', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-grouped-keys-'));
  const source = `function target(){ return 1 }
function other(){ return 2 }
export function quoted(){ const key={"go":(target)};key.go() }
export function grouped(){ const key={["go"]:(((target)))};key["go"]() }
export function number(){ const key={42:(target)};key[42]() }
export function iterator(){ const key={[Symbol.iterator]:(target)};key[Symbol.iterator]() }
export function plain(){ const key={go:(target)};key.go() }
export function copied(){ const save=other; const key={["go"]:(save)};{const save=target;key.go()} }
export function shadow(){ const key={["[Symbol.iterator]"]:(other)};key["[Symbol.iterator]"]() }`;
  try {
    writeFixtureRepo(root, {
      'tsconfig.json': symbolProjectConfig,
      'app.js': source,
      'typed.ts': source,
    });
    const { counts } = await compareProject(root, { workerPoolSize: 1 });
    expect(counts.CALLS).toBe(14);
    expect(counts.CALLABLE_PROPERTIES).toBe(12);
    // Each copy saves a variable. Only the six direct function reads
    // in each file are registrations on the implementation itself.
    expect(counts.FUNCTION_VALUES).toBe(12);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('rejects stale registrations for computed properties after receiver mutations', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-symbol-stored-'));
  const source = `function target(){return 1}
export function fresh(){
  const api = { [Symbol.iterator]:target };
  api[Symbol.iterator]();
}
export function direct(){
  const api = { [Symbol.iterator]:target };
  api[Symbol.iterator]=Math.random;
  api[Symbol.iterator]();
}
export function copied(){
  const api = { [Symbol.iterator]:target }; const alias=api;
  alias[Symbol.iterator]=Math.random;
  api[Symbol.iterator]();
}
export function replaced(){
  const api = { [Symbol.iterator]:target, update(){this[Symbol.iterator]=Math.random} };
  api.update(); api[Symbol.iterator]();
}`;
  const files = { 'app.js': source, 'typed.ts': source };
  try {
    writeFixtureRepo(root, { 'tsconfig.json': symbolProjectConfig, ...files });
    // Replacing a function with Math.random retains the structural signature.
    // Only the fresh call and the mutating method have live source targets.
    expect(compilerReport(root).CALLS.sites).toHaveLength(10);
    const { graph } = await runPipelineFromRepo(root, () => {}, { workerPoolSize: 1 });
    const actual = locatedCalls(graph).map(({ file, start, target }) => [file, start, target]);
    const expected = Object.keys(files).flatMap((file) => [
      [file, '4:2', file + '#1:0'],
      [file, '18:2', file + '#17:42'],
    ]);
    expect(actual.sort()).toEqual(expected.sort());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('preserves typed symbol reads through grouping and checks the immediate copy', async () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'gitnexus-symbol-alias-'));
  try {
    writeFixtureRepo(repo, {
      'tsconfig.json': symbolProjectConfig,
      'app.ts': `const stable: typeof Symbol.iterator = Symbol["iterator"];
const right: typeof Symbol.asyncIterator = (Symbol).asyncIterator;
class Bag { [stable](){} static [right](){} }
class Other { [Symbol.iterator](){} static [Symbol.asyncIterator](){} }
export function direct(v: Bag) {
  v[Symbol.iterator](); Bag[Symbol.asyncIterator](); v[stable](); Bag[right]();
}
export function local(v: Other) {
  const key: typeof Symbol.iterator = (Symbol["iterator"]);
  const copy: typeof Symbol.iterator = key;
  const group: typeof Symbol.iterator = ((Symbol.iterator));
  v[key](); v[copy](); v[group]();
}
export function wide(v: Other) { const k = Symbol["iterator"]; v[k](); }
export function widened(v: Other) { const k = stable; v[k](); }
export function shadow(v: Other) {
  const Symbol = { iterator: "toString" } as const;
  const k: typeof Symbol.iterator = Symbol["iterator"];
  v[k]();
}`,
    });
    // Both unannotated copies widen to symbol. The shadow selects Object.toString.
    const diagnostics = ['app.ts:14:63 TS7053', 'app.ts:15:54 TS7053'];
    const { counts } = await compareProject(repo, { workerPoolSize: 1 }, diagnostics);
    expect(counts.CALLS).toBe(7);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

it('keeps shadowed, late and opaque keys separate from proven symbol aliases', () => {
  const alias = 'const key: typeof Symbol.iterator = Symbol.iterator;';
  const method = 'class Bag { [key]() {} }';
  const names = (source: string) =>
    emitTsScopeCaptures(source, 'controls.ts')
      .filter((capture) => capture['@declaration.method'])
      .map((capture) => capture['@declaration.name'].text);
  const shadow = 'function local(Symbol: any) { class Local { [Symbol.iterator]() {} } }';
  expect(names(alias + method + shadow)).toEqual(['[Symbol.iterator]']);
  for (const source of [
    'const Symbol = {iterator: "run"} as const;' + alias + method,
    alias + 'function local(key: symbol) {' + method + '}',
    method + alias,
    'let key: typeof Symbol.iterator = Symbol.iterator;' + method,
    'const key: symbol = Symbol.iterator;' + method,
    'const key: typeof Symbol.iterator = Symbol.asyncIterator;' + method,
    'declare const key: typeof Symbol.iterator;' + method,
    'class Dynamic { [Symbol["iterator"]]() {} [(Symbol).asyncIterator]() {} }',
    'const dynamic = { [Symbol[key]]() {}, [Symbol[`iter${suffix}`]]() {} };',
    'function local(Symbol: any) { return { [Symbol["iterator"]]() {} } }',
  ])
    expect(names(source), source).toEqual([]);
});

describe('grouping parentheses around TypeScript member uses', () => {
  const source = [
    'class Service { field = 0; method(value: number) { return value; } }',
    'export function direct(s: Service) { return s["method"](1); }',
    'export function grouped(s: Service) { return (s["method"])(1); }',
    'export function nested(s: Service) { return (((/* receiver */ s[`method`])) )?.(2); }',
    'export function dot(s: Service) { return ((s.method))(3); }',
    'export function input(s: Service) { return s.method(((s["field"]))); }',
    'export function read(s: Service) { return (((s["field"]))); }',
    'export function assign(s: Service) { s["field"] = 4; }',
    'export function compound(s: Service) { (((s["field"]))) += 5; }',
    'export function increment(s: Service) { ++((s.field)); }',
    'export function dynamic(s: Service, key: "method") { return ((s[key]))(6); }',
  ].join('\n');
  const result = useFixture(
    'ts-grouped-member-uses',
    { 'use.ts': source },
    {
      skipDerivedGraphPhases: true,
      workerPoolSize: 1,
    },
  );

  it('keeps the call, read or write kind under any grouping depth', () => {
    const refs = emitTsScopeCaptures(source, 'use.ts').flatMap((m) => {
      const site =
        m['@reference.call.member'] ?? m['@reference.read.member'] ?? m['@reference.write.member'];
      return site
        ? [
            [
              site.range.startLine,
              site.name,
              m['@reference.name'].text,
              m['@reference.arity']?.text,
            ],
          ]
        : [];
    });
    expect(refs).toEqual([
      [2, '@reference.call.member', 'method', '1'],
      [3, '@reference.call.member', 'method', '1'],
      [4, '@reference.call.member', 'method', '1'],
      [5, '@reference.call.member', 'method', '1'],
      [6, '@reference.call.member', 'method', '1'],
      [6, '@reference.read.member', 'field', undefined],
      [7, '@reference.read.member', 'field', undefined],
      [8, '@reference.write.member', 'field', undefined],
      [9, '@reference.write.member', 'field', undefined],
      [10, '@reference.write.member', 'field', undefined],
    ]);
  });

  it('links each invoked method once without a property read and keeps value accesses', () => {
    const calls = getRelationships(result(), 'CALLS').filter((e) => e.target === 'method');
    expect(calls.map((e) => e.source).sort()).toEqual([
      'direct',
      'dot',
      'grouped',
      'input',
      'nested',
    ]);
    const accesses = getRelationships(result(), 'ACCESSES');
    expect(accesses.map((e) => [e.source, e.target]).sort()).toEqual([
      ['assign', 'field'],
      ['compound', 'field'],
      ['increment', 'field'],
      ['input', 'field'],
      ['read', 'field'],
    ]);
  });
});
