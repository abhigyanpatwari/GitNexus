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
export function narrowed(g: Group) { return g.literal(...['x'] as const).read() }`,
      'shadow.ts': `import { Group } from './lib.js';
type Array<T> = number[];
export function shadow(g: Group, xs: Array<string>) { return g.pick(...xs).read() }`,
      'invalid.ts': `import { Group } from './lib.js';
export function wrong(g: Group, xs: number[]) { return g.head(1, ...xs).read() }
export function missing(g: Group, xs: string[]) { return g.head(...xs).read() }
export function fixed(g: Group, xs: string[]) { return g.one(...xs).read() }
export function union(g: Group, xs: (string | number)[]) { return g.pick(...xs).read() }
export function wide(g: Group) { return g.literal(...['x']).read() }`,
    },
    [
      ['app.ts:array', 'pick', 'Entry'],
      ['app.ts:literal', 'pick#1', 'Other'],
      ['app.ts:numbers', 'pick', 'Other'],
      ['app.ts:prefixed', 'head', 'Entry'],
      ['app.ts:typed', 'literal', 'Entry'],
      ['app.ts:narrowed', 'literal', 'Entry'],
      ['shadow.ts:shadow', 'pick', 'Other'],
    ].flatMap(([caller, method, owner]) => [
      'Function:' + caller + ' -> Method:lib.ts:Group.' + method,
      'Function:' + caller + ' -> Method:lib.ts:' + owner + '.read#0',
    ]),
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const sites = compilerReport(repoPath, [
        'invalid.ts:2:65 TS2345',
        'invalid.ts:3:64 TS2556',
        'invalid.ts:4:61 TS2556',
        'invalid.ts:5:73 TS2769',
        'invalid.ts:6:50 TS2345',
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
          'lib.ts#2:21',
          'lib.ts#6:2',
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
