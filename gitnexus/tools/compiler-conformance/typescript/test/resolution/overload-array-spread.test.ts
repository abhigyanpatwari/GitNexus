import assert from 'node:assert/strict';
import { it } from 'node:test';
import { compilerReport } from '../../compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';

const classes = `export class Entry { read() { return 1 } }
export class Group { args(...xs: string[]): Entry { throw 1 } }`;

it('keeps typed array spreads in calls, inferred results and Vue scripts', async () => {
  const viaRest = 'export function viaRest(g: Group, xs: string[]) { return g.args(...xs).read() }';
  await assertCachedCalls(
    {
      'lib.ts': classes,
      'app.ts': `import { Group } from './lib.js';
${viaRest}
export function inline(g: Group) { return g.args(...['x']).read() }
export function readonlyList(g: Group, xs: readonly string[]) { return g.args(...xs).read() }
export function copy(g: Group, xs: Array<string>) { const v = g.args(...xs); return v.read() }
export function both(g: Group, xs: ReadonlyArray<string>) { return g.args('x', ...xs).read() }`,
      'component.vue': `<script lang="ts">
import { Group } from './lib.js';
${viaRest}
</script>`,
    },
    [
      'app.ts:viaRest',
      'app.ts:inline',
      'app.ts:readonlyList',
      'app.ts:copy',
      'app.ts:both',
      'component.vue:viaRest',
    ].flatMap((caller) => [
      'Function:' + caller + ' -> Method:lib.ts:Group.args',
      'Function:' + caller + ' -> Method:lib.ts:Entry.read#0',
    ]),
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const sites = compilerReport(repoPath).CALLS.sites;
      const read = 'lib.ts#1:21';
      const args = 'lib.ts#2:21';
      assert.deepEqual(
        sites.map(({ target }) => target),
        [read, args, read, args, read, args, args, read, read, args],
      );
    },
  );
});

it('matches spread element types to public overloads without filling required positions', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Entry { read() { return 1 } }
export class Other { read() { return 2 } }
export class Group {
  pick(x: string): Other;
  pick(...xs: string[]): Entry;
  pick(...xs: number[]): Other;
  pick(...xs: (number | string)[]): Entry | Other { throw 1 }
  head(first: number, ...xs: string[]): Entry { throw 1 }
  one(value: string): Entry { throw 1 }
  literal(...xs: 'x'[]): Entry { throw 1 }
}`,
      'app.ts': `import { Group } from './lib.js';
export function array(g: Group, xs: string[]) { return g.pick(...xs).read() }
export function literal(g: Group) { return g.pick(...['x']).read() }
export function numbers(g: Group, xs: number[]) { return g.pick(...xs).read() }
export function prefixed(g: Group, xs: string[]) { return g.head(1, ...xs).read() }
export function typed(g: Group, xs: 'x'[]) { return g.literal(...xs).read() }
export function narrowed(g: Group) { return g.literal(...['x'] as const).read() }
const saved = ['x'];
export function inferred(g: Group) { return g.pick(...saved).read() }
export function asserted(g: Group) { return g.pick(...['x'] as string[]).read() }
export function copied(g: Group) { const copy = saved; return g.pick(...copy).read() }
export function local(g: Group) { const saved = [1]; return g.pick(...saved).read() }`,
      'shadow.ts': `import { Group } from './lib.js';
type Array<T> = number[];
export function shadow(g: Group, xs: Array<string>) { return g.pick(...xs).read() }`,
      'invalid.ts': `import { Group } from './lib.js';
export function wrong(g: Group, xs: number[]) { return g.head(1, ...xs).read() }
export function missing(g: Group, xs: string[]) { return g.head(...xs).read() }
export function fixed(g: Group, xs: string[]) { return g.one(...xs).read() }
export function union(g: Group, xs: (string | number)[]) { return g.pick(...xs).read() }
export function wide(g: Group) { return g.literal(...['x']).read() }
const saved = ['x'];
export function fixedLocal(g: Group) { return g.one(...saved).read() }
export function fixedCast(g: Group) { return g.one(...['x'] as string[]).read() }
export function invalidCast(g: Group) { return g.pick(...[1] as string[]).read() }
export function widened(g: Group) { return g.literal(...saved).read() }
const mixed = ['x', 1];
const copy = mixed;
export function prime(g: Group) { return g.pick(...mixed).read() }
export function blocked(g: Group, mixed: string[]) { return g.pick(...copy).read() }`,
    },
    [
      ['app.ts:array', 'pick', 'Entry'],
      ['app.ts:literal', 'pick#1', 'Other'],
      ['app.ts:numbers', 'pick', 'Other'],
      ['app.ts:prefixed', 'head', 'Entry'],
      ['app.ts:typed', 'literal', 'Entry'],
      ['app.ts:narrowed', 'literal', 'Entry'],
      ['app.ts:inferred', 'pick', 'Entry'],
      ['app.ts:asserted', 'pick', 'Entry'],
      ['app.ts:copied', 'pick', 'Entry'],
      ['app.ts:local', 'pick', 'Other'],
      ['shadow.ts:shadow', 'pick', 'Other'],
    ].flatMap(([caller, method, owner]) => [
      'Function:' + caller + ' -> Method:lib.ts:Group.' + method,
      'Function:' + caller + ' -> Method:lib.ts:' + owner + '.read#0',
    ]),
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const sites = compilerReport(repoPath, [
        'invalid.ts:10:57 TS2352',
        'invalid.ts:11:53 TS2345',
        'invalid.ts:14:48 TS2769',
        'invalid.ts:15:67 TS2769',
        'invalid.ts:2:65 TS2345',
        'invalid.ts:3:64 TS2556',
        'invalid.ts:4:61 TS2556',
        'invalid.ts:5:73 TS2769',
        'invalid.ts:6:50 TS2345',
        'invalid.ts:8:52 TS2556',
        'invalid.ts:9:51 TS2556',
      ]).CALLS.sites;
      // The compiler also reports recovery targets for the rejected calls.
      assert.deepEqual(
        sites.filter(({ file }) => file !== 'invalid.ts').map(({ target }) => target),
        [
          'lib.ts#1:21',
          'lib.ts#5:2',
          'lib.ts#2:21',
          'lib.ts#4:2',
          'lib.ts#2:21',
          'lib.ts#6:2',
          'lib.ts#1:21',
          'lib.ts#8:2',
          'lib.ts#1:21',
          'lib.ts#10:2',
          'lib.ts#1:21',
          'lib.ts#10:2',
          'lib.ts#1:21',
          'lib.ts#5:2',
          'lib.ts#1:21',
          'lib.ts#5:2',
          'lib.ts#1:21',
          'lib.ts#5:2',
          'lib.ts#2:21',
          'lib.ts#6:2',
          'lib.ts#2:21',
          'lib.ts#6:2',
        ],
      );
    },
  );
});

it('preserves declared array shapes even when their elements cannot name receivers', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Entry { read() { return 1 } }
export class Other { read() { return 2 } }
export class Group {
  pick(...xs: never[]): Entry;
  pick(...xs: string[]): Other;
  pick(...xs: string[]): Entry | Other { throw 1 }
  done(...xs: void[]): Entry { throw 1 }
  all(...xs: unknown[]): Other { throw 1 }
}`,
      'app.ts': `import { Group } from './lib.js';
export function nothing(g: Group, xs: never[]) { return g.pick(...xs).read() }
export function dynamic(g: Group, xs: any[]) { return g.pick(...xs).read() }
export function declared(g: Group) { const xs: undefined[] = []; return g.done(...xs).read() }
export function generic(g: Group, xs: ReadonlyArray<undefined>) { return g.done(...xs).read() }
export function empty(g: Group, xs: readonly void[]) { return g.done(...xs).read() }
export function opaque(g: Group, xs: unknown[]) { return g.all(...xs).read() }`,
      'invalid.ts': `import { Group } from './lib.js';
export function wrong(g: Group, xs: unknown[]) { return g.done(...xs).read() }
export function absent(g: Group, xs?: undefined[]) { return g.done(...xs).read() }
export function nullable(g: Group, xs: null[]) { return g.done(...xs).read() }`,
    },
    [
      ['nothing', 'pick', 'Entry'],
      ['dynamic', 'pick', 'Other'],
      ['declared', 'done', 'Entry'],
      ['generic', 'done', 'Entry'],
      ['empty', 'done', 'Entry'],
      ['opaque', 'all', 'Other'],
    ].flatMap(([caller, method, owner]) => [
      `Function:app.ts:${caller} -> Method:lib.ts:Group.${method}`,
      `Function:app.ts:${caller} -> Method:lib.ts:${owner}.read#0`,
    ]),
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { sites } = compilerReport(repoPath, [
        'invalid.ts:2:63 TS2345',
        'invalid.ts:3:70 TS2488',
        'invalid.ts:4:63 TS2345',
      ]).CALLS;
      assert.deepEqual(
        sites.filter(({ file }) => file === 'app.ts').map(({ target }) => target),
        [
          'lib.ts#1:21',
          'lib.ts#4:2',
          'lib.ts#2:21',
          'lib.ts#5:2',
          'lib.ts#1:21',
          'lib.ts#7:2',
          'lib.ts#1:21',
          'lib.ts#7:2',
          'lib.ts#1:21',
          'lib.ts#7:2',
          'lib.ts#2:21',
          'lib.ts#8:2',
        ],
      );
    },
  );
});

it('checks open spreads at optional, tuple and void prefix positions', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Entry { read() { return 1 } }
export class Group {
  optional(x?: string, ...xs: boolean[]): Entry { throw 1 }
  tuple(...xs: [x?: string, ...tail: boolean[]]): Entry { throw 1 }
  union(x: string | void, ...xs: boolean[]): Entry { throw 1 }
  required(...xs: [x: string | undefined, ...tail: boolean[]]): Entry { throw 1 }
  done(x: void, ...xs: string[]): Entry { throw 1 }
  suffix(...xs: [...string[], boolean]): Entry { throw 1 }
}`,
      'app.ts': `import { Group } from './lib.js';
export function optional(g: Group, xs: string[]) { return g.optional(...xs).read() }
export function tuple(g: Group, xs: string[]) { return g.tuple(...xs).read() }
export function union(g: Group, xs: string[]) { return g.union(...xs).read() }
export function explicit(g: Group, xs: string[]) { return g.done(undefined, ...xs).read() }
export function required(g: Group, xs: string[]) { return g.required(...xs).read() }
export function wrong(g: Group, xs: string[]) { return g.done(...xs).read() }
export function missing(g: Group, xs: boolean[]) { return g.suffix('s', ...xs).read() }
export function absent(g: Group, xs?: string[]) { return g.optional(...xs).read() }`,
    },
    [
      ['optional', 'optional'],
      ['tuple', 'tuple'],
      ['union', 'union'],
      ['explicit', 'done'],
    ].flatMap(([caller, method]) => [
      'Function:app.ts:' + caller + ' -> Method:lib.ts:Group.' + method,
      'Function:app.ts:' + caller + ' -> Method:lib.ts:Entry.read#0',
    ]),
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:6:69 TS2556',
          'app.ts:7:62 TS2345',
          'app.ts:8:67 TS2345',
          'app.ts:9:71 TS2488',
        ]);
    },
  );
});

it('checks every declared position around an open spread and preserves overload ownership', async () => {
  const targets = [
    ['last', 'pick', 'Entry', 'lib.ts#4:2'],
    ['plain', 'pick', 'Other', 'lib.ts#5:2'],
    ['both', 'pick', 'Other', 'lib.ts#5:2'],
    ['tuple', 'pick', 'Entry', 'lib.ts#4:2'],
    ['first', 'send', 'Entry', 'lib.ts#7:2'],
    ['fixed', 'finish', 'Entry', 'lib.ts#8:2'],
    ['extra', 'choose#1', 'Entry', 'lib.ts#9:2'],
    ['late', 'choose', 'Other', 'lib.ts#10:2'],
    ['valid', 'pair', 'Entry', 'lib.ts#12:2'],
    ['conflict', 'pair', 'Other', 'lib.ts#13:2'],
    ['tail', 'head', 'Entry', 'lib.ts#15:2'],
    ['trailing', 'route', 'Entry', 'lib.ts#17:2'],
    ['fallback', 'route', 'Other', 'lib.ts#18:2'],
    ['inner', 'inner', 'Entry', 'lib.ts#20:2'],
    ['position', 'choose#1', 'Entry', 'lib.ts#9:2'],
    ['variable', 'head', 'Entry', 'lib.ts#15:2'],
    ['union', 'hard', 'Entry', 'lib.ts#21:2'],
    ['excess', 'choose', 'Other', 'lib.ts#10:2'],
    ['literal', 'tag#1', 'Entry', 'lib.ts#22:2'],
    ['mismatch', 'tag', 'Other', 'lib.ts#23:2'],
    ['broad', 'tag', 'Other', 'lib.ts#23:2'],
  ];
  await assertCachedCalls(
    {
      'lib.ts': `export class Entry { read() { return 1 } }
export class Other { read() { return 2 } }
export class Group {
  pick(...xs: [...string[], number]): Entry;
  pick(...xs: (string | number)[]): Other;
  pick(...xs: (string | number)[]): Entry | Other { throw 1 }
  send(x: string, ...rest: number[]): Entry { throw 1 }
  finish(...xs: [...string[], number]): Entry { throw 1 }
  choose(x?: string): Entry;
  choose(...xs: unknown[]): Other;
  choose(...xs: unknown[]): Entry | Other { throw 1 }
  pair(...xs: [x?: string, y?: number]): Entry;
  pair(...xs: unknown[]): Other;
  pair(...xs: unknown[]): Entry | Other { throw 1 }
  head(x?: string, ...tail: boolean[]): Entry { throw 1 }
  rest(...xs: [x?: string, ...tail: boolean[]]): Entry { throw 1 }
  route(x: string | void, ...tail: [...string[], number]): Entry;
  route(...xs: unknown[]): Other;
  route(...xs: unknown[]): Entry | Other { throw 1 }
  inner(...xs: [x: string | void, ...mid: string[], last: number]): Entry { throw 1 }
  hard(...xs: [x: string | undefined, ...mid: string[], last: number]): Entry { throw 1 }
  tag(x?: 'yes'): Entry;
  tag(...xs: unknown[]): Other;
  tag(...xs: unknown[]): Entry | Other { throw 1 }
}`,
      'app.ts': `import { Group } from './lib.js';
export function last(g: Group, xs: string[]) { return g.pick(...xs, 1).read() }
export function plain(g: Group, xs: string[]) { return g.pick(...xs).read() }
export function both(g: Group, xs: string[], ns: number[]) { return g.pick(...xs, ...ns).read() }
export function tuple(g: Group, xs: [...string[], number]) { return g.pick(...xs).read() }
export function first(g: Group, xs: readonly [x: string, ...rest: number[]]) { return g.send(...xs).read() }
export function fixed(g: Group, xs: string[], ns: [number]) { return g.finish(...xs, ...ns).read() }
export function extra(g: Group, xs: string[]) { return g.choose(...xs, true).read() }
export function late(g: Group, xs: string[]) { return g.choose('s', ...xs).read() }
export function valid(g: Group, xs: string[]) { return g.pair(...xs, 1, false).read() }
export function conflict(g: Group, xs: string[]) { return g.pair(...xs, true, 1).read() }
export function tail(g: Group, xs: string[]) { return g.head(...xs, false).read() }
export function trailing(g: Group, xs: string[]) { return g.route(...xs, 1).read() }
export function fallback(g: Group, xs: string[]) { return g.route(...xs).read() }
export function inner(g: Group, xs: string[]) { return g.inner(...xs, 1).read() }
export function position(g: Group, xs: readonly [x?: string]) { return g.choose(...xs).read() }
export function variable(g: Group, xs: [x?: string, ...tail: boolean[]]) { return g.head(...xs).read() }
export function union(g: Group, xs: [string?]) { return g.hard(...xs, 1).read() }
export function excess(g: Group, xs: [string?, number?]) { return g.choose(...xs).read() }
export function literal(g: Group, xs: [x?: 'yes']) { return g.tag(...xs).read() }
export function mismatch(g: Group, xs: ['no'?]) { return g.tag(...xs).read() }
export function broad(g: Group, xs: [x?: 'yes' | 'no']) { return g.tag(...xs).read() }`,
      'invalid.ts': `import { Group } from './lib.js';
export function short(g: Group, xs: string[], ns: number[]) { return g.finish(...xs, ...ns).read() }
export function missing(g: Group, xs: string[]) { return g.send(...xs).read() }
export function wrong(g: Group, xs: [string, ...string[]]) { return g.send(...xs).read() }
export function bad(g: Group, xs: string[]) { return g.head(...xs, 1).read() }
export function badTuple(g: Group, xs: string[]) { return g.rest(...xs, 1).read() }
export function noPrefix(g: Group, xs: string[]) { return g.hard(...xs, 1).read() }
export function wrongTail(g: Group, xs: [x?: string, ...tail: number[]]) { return g.head(...xs).read() }
export function optional(g: Group, xs: [string?]) { return g.send(...xs).read() }`,
    },
    targets.flatMap(([caller, method, owner]) => [
      'Function:app.ts:' + caller + ' -> Method:lib.ts:Group.' + method,
      'Function:app.ts:' + caller + ' -> Method:lib.ts:' + owner + '.read#0',
    ]),
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const sites = compilerReport(repoPath, [
        'invalid.ts:2:78 TS2345',
        'invalid.ts:3:64 TS2556',
        'invalid.ts:4:75 TS2345',
        'invalid.ts:5:67 TS2345',
        'invalid.ts:6:72 TS2345',
        'invalid.ts:7:65 TS2556',
        'invalid.ts:8:89 TS2345',
        'invalid.ts:9:66 TS2345',
      ]).CALLS.sites;
      assert.deepEqual(
        sites.filter(({ file }) => file === 'app.ts').map(({ target }) => target),
        targets.flatMap(([, , owner, signature]) => [
          owner === 'Entry' ? 'lib.ts#1:21' : 'lib.ts#2:21',
          signature,
        ]),
      );
    },
  );
});
