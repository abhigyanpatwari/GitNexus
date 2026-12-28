import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadParseCache, saveParseCache } from '../../../../../dist/storage/parse-cache.js';
import { runtimeParseIdentity } from '../../../bundled-worker.mjs';
import { compareProject } from '../../check.mjs';
import {
  describe,
  expect,
  it,
  getRelationships,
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

it('keeps local Symbol values from selecting a well-known method', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-symbol-shadow-'));
  const repo = path.join(root, 'repo');
  const storage = path.join(root, 'store');
  try {
    writeFixtureRepo(repo, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ESNext',
          module: 'Preserve',
          allowJs: true,
          checkJs: true,
          strict: true,
          types: [],
          noEmit: true,
        },
      }),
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
