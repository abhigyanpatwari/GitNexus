import { describe, expect, it, getRelationships, useFixture } from '../../../support/fixtures.js';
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
