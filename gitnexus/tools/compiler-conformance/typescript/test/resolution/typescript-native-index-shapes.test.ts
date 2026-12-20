import { describe, expect, it, getRelationships, useFixture } from '../../../support/fixtures.js';

const source = `export class User { save() { return 1; } }
export class Other { save() { return 2; } }
interface Finite<T> { 0: User }
export function finite(xs: Finite<Other>) { return xs[0].save(); }
export function finiteMiss(xs: Finite<Other>) { return xs[1].save(); }
export function nativeMap(xs: Map<string,User>) { return xs['key'].save(); }
export function nativeReadonlyMap(xs: ReadonlyMap<string,User>) { return xs[0].save(); }
export function templated(xs: User[], k: number) { return xs[\`field\${k}\`].save(); }
export function numericTemplate(xs: User[], k: number) { return xs[\`\${k}\`].save(); }
export function undef(xs: User[]) { return xs[undefined].save(); }
export function shadow(xs: User[], undefined: number) { return xs[undefined].save(); }`;

const generic = `export class User { save() { return 1; } }
export class Other { save() { return 2; } }
export function genericKey<K extends PropertyKey>(xs: User[], k: K) { return xs[k].save(); }
export function numberKey<K extends number>(xs: User[], k: K) { return xs[k].save(); }
export function numericRecord<K extends PropertyKey>(xs: Record<PropertyKey,User>, k: K) { return xs[k].save(); }
export function numericNarrow<K extends PropertyKey>(xs: User[], k: K) { if (typeof k === "number") return xs[k].save(); }`;

describe('TypeScript indexed receivers on both sides of a call', () => {
  const result = useFixture(
    'typescript-indexed-producer',
    {
      'app.ts': `export class User { save() { return 1; } }
export class Other { save() { return 2; } }
export class Factory { make(): User[] { return []; } }
export function valid(items: Factory[], key: number) { return items[key].make()[0].save(); }
export function badFirst(items: Factory[], key: boolean) { return items[key].make()[0].save(); }
export function badLast(items: Factory[], key: boolean) { return items[0].make()[key].save(); }
export function badOnly(items: Factory[], key: boolean) { return items[key].make(); }`,
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
    },
    { workerPoolSize: 1, skipGraphPhases: true },
  );

  it('checks the index before the selected call as well as its result', () => {
    const calls = getRelationships(result(), 'CALLS');
    expect(
      calls
        .filter((edge) => edge.target === 'make')
        .map((edge) => edge.source)
        .sort(),
    ).toEqual(['badLast', 'valid']);
    expect(
      calls
        .filter((edge) => edge.target === 'save')
        .map((edge) => [edge.source, edge.rel.targetId]),
    ).toEqual([['valid', 'Method:app.ts:User.save#0']]);
  });

  const overloaded = useFixture(
    'typescript-overloaded-indexed-producer',
    {
      'app.ts': `export class User { save() { return 1; } }
export class Other { save() { return 2; } }
export class Factory { make(flag: number): User[]; make(flag: string): Other[]; make(flag: number | string): User[] | Other[] { return []; } }
export function valid(items: Factory[], key: number) { return items[key].make(1)[0].save(); }
export function badFirst(items: Factory[], key: boolean) { return items[key].make(1)[0].save(); }
export function badLast(items: Factory[], key: boolean) { return items[0].make(1)[key].save(); }
export function other(items: Factory[], key: number) { return items[0].make("s")[key].save(); }
export function named(items: Factory[], flag: number, key: number) { return items[0].make(flag)[key].save(); }
export function badNamed(items: Factory[], flag: number, key: boolean) { return items[0].make(flag)[key].save(); }`,
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
    },
    { workerPoolSize: 1, skipGraphPhases: true },
  );

  it('uses the selected overload for the trailing index without skipping either check', () => {
    const calls = getRelationships(overloaded(), 'CALLS');
    expect(
      calls
        .filter((edge) => edge.target === 'make')
        .map((edge) => edge.source)
        .sort(),
    ).toEqual(['badLast', 'badNamed', 'named', 'other', 'valid']);
    expect(
      calls
        .filter((edge) => edge.target === 'save')
        .map((edge) => [edge.source, edge.rel.targetId])
        .sort(),
    ).toEqual([
      ['named', 'Method:app.ts:User.save#0'],
      ['other', 'Method:app.ts:Other.save#0'],
      ['valid', 'Method:app.ts:User.save#0'],
    ]);
  });
});

describe('TypeScript native index shapes', () => {
  const result = useFixture(
    'typescript-native-index-shapes',
    {
      'app.ts': source,
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
    },
    { workerPoolSize: 1, skipGraphPhases: true },
  );
  it('keeps compiler-bound targets and records the rejected reads and calls', () => {
    const calls = getRelationships(result(), 'CALLS').filter((edge) => edge.target === 'save');
    const accepted = new Set(['finite', 'numericTemplate', 'shadow']);
    expect(calls.map((edge) => edge.source).sort((a, b) => a.localeCompare(b))).toEqual([
      ...accepted,
    ]);
    expect(new Set(calls.map((edge) => edge.rel.targetId))).toEqual(
      new Set(['Method:app.ts:User.save#0']),
    );
    expect(
      getRelationships(result(), 'ACCESSES').filter(
        (edge) => edge.target === 'save' && !accepted.has(edge.source),
      ),
    ).toEqual([]);
    const refusals = result().resolutionOutcomes?.flatMap((outcome) =>
      outcome.kind === 'suppressed' &&
      outcome.reason === 'receiver-unresolved' &&
      outcome.name === 'save'
        ? [outcome.range.startLine]
        : [],
    );
    expect(new Set(refusals)).toEqual(new Set([5, 6, 7, 8, 10]));
  });
});

describe.each(['ts', 'vue'] as const)('TypeScript property-key bounds in %s', (lang) => {
  const offset = lang === 'vue' ? 1 : 0;
  const snippet = lang === 'vue' ? '<script lang="ts">\n' + generic + '\n</script>' : generic;
  const result = useFixture(
    'ts-index-key-bound-' + lang,
    {
      ['app.' + lang]: snippet,
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
    },
    { workerPoolSize: 1, skipGraphPhases: true },
  );
  it('refuses a property-key parameter at an array index and preserves the numeric parameter', () => {
    const calls = getRelationships(result(), 'CALLS').filter((edge) => edge.target === 'save');
    expect(calls.map((edge) => edge.source)).not.toContain('genericKey');
    expect(calls.map((edge) => edge.source)).toContain('numberKey');
    expect(
      result().resolutionOutcomes?.some(
        (outcome) =>
          outcome.kind === 'suppressed' &&
          outcome.name === 'save' &&
          outcome.range.startLine === offset + 3,
      ),
    ).toBe(true);
  });
});

describe('TypeScript value declarations used at an index', () => {
  const result = useFixture(
    'ts-index-declared-values',
    {
      'app.ts': `export class User { save() { return 1; } }
export class Other { save() { return 2; } }
class Key { valueOf() { return 0; } }
const flag: boolean = true, sym = Symbol(), zero = 0;
function key() { return true; }
function validKey() { return 0; }
export function bool(xs: User[]) { return xs[flag].save(); }
export function object(xs: User[]) { return xs[new Key()].save(); }
export function fn(xs: User[]) { return xs[key].save(); }
export function returned(xs: User[]) { return xs[key()].save(); }
export function symbol(xs: User[]) { return xs[sym].save(); }
export function paid(xs: Record<symbol,User>) { return xs[sym].save(); }
export function genuine(xs: User[]) { return xs[validKey()].save(); }
export function literal(xs: User[]) { return xs[zero].save(); }
export function shadow(xs: User[], key: () => number) { return xs[key()].save(); }
export function shadowClass(xs: User[], Key: new () => number) { return xs[new Key()].save(); }`,
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
    },
    { workerPoolSize: 1, skipGraphPhases: true },
  );
  it('retains the declared positive and shadowed controls and records each invalid value', () => {
    const calls = getRelationships(result(), 'CALLS').filter((edge) => edge.target === 'save');
    expect(new Set(calls.map((edge) => edge.source))).toEqual(
      new Set(['paid', 'genuine', 'literal', 'shadow', 'shadowClass']),
    );
    expect(new Set(calls.map((edge) => edge.rel.targetId))).toEqual(
      new Set(['Method:app.ts:User.save#0']),
    );
    const refused = result().resolutionOutcomes?.flatMap((o) =>
      o.kind === 'suppressed' && o.name === 'save' ? [o.range.startLine] : [],
    );
    expect(new Set(refused)).toEqual(new Set([7, 8, 9, 10, 11]));
  });
});
