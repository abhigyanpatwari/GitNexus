import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createFileResultsFixture } from '../../../../../test/helpers/file-results-fixture.js';
import { readJsResolutionInputs } from '../../../../../dist/core/ingestion/languages/typescript/resolution-config-files.js';
import { bundledParseWorker } from '../../../bundled-worker.mjs';
import { locatedCalls } from '../../../native/graph.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { writeFixtureRepo, type PipelineResult } from '../../../support/fixtures.js';
import { compareProject, comparePublishedCalls } from '../../check.mjs';
import { emitTsScopeCaptures } from '../../../../../dist/core/ingestion/languages/typescript/captures.js';
import { decodeReceiverChain } from '../../../../../dist/core/ingestion/utils/receiver-chain-codec.js';
import { compilerReport } from '../../compiler-report.mjs';

// Every target here has a single method declaration. Check its exact span
// together with the compiler's caller before checking the same graph on replay.
function arrayCallSites({ CALLS, publishedCalls }: ReturnType<typeof compilerReport>) {
  assert.equal(CALLS.sites.length, publishedCalls.length);
  return CALLS.sites.map((site, i) => ({ ...site, caller: publishedCalls[i].caller }));
}

function verifyArrayCalls({ graph, repoPath }: PipelineResult) {
  const calls = arrayCallSites(compilerReport(repoPath));
  comparePublishedCalls(calls, locatedCalls(graph), []);
  return calls.map(({ target }) => target);
}

it('respects the inner tuple alias when mutable and readonly arrays override different slots', async () => {
  await assertCachedCalls(
    {
      'slots.ts': `export class Entry { save() {} }
declare global {
  interface Array<T> { 42: any }
  interface ReadonlyArray<T> { 3: any }
}
type Inner = readonly [...Entry[]];
type Outer = [Inner];
type Mutable = [...Entry[]];
type Inside = [readonly [...Entry[]]];
type Outside = readonly [[...Entry[]]];
interface Table { [n: number]: readonly [...Entry[]] }
export function nested(xs: [Inner]) { xs[0][42].save() }
export function hidden(xs: [Inner]) { xs[0][3].save() }
export function named(xs: Outer) { xs[0][42].save() }
export function namedHidden(xs: Outer) { xs[0][3].save() }
export function mutable(xs: readonly [Mutable]) { xs[0][3].save() }
export function blocked(xs: readonly [Mutable]) { xs[0][42].save() }
export function inline(xs: Inside) { xs[0][42].save() }
export function inlineHidden(xs: Inside) { xs[0][3].save() }
export function outside(xs: Outside) { xs[0][3].save() }
export function outsideHidden(xs: Outside) { xs[0][42].save() }
export function indexed(xs: Table) { xs[0][42].save() }
export function indexedHidden(xs: Table) { xs[0][3].save() }
export function ordinary(xs: [Inner]) { xs[0][7].save() }
type Tail<T> = readonly [...T[]];
export function stored(xs: [Inner]) { const item=xs[0][42]; item.save() }
export function storedHidden(xs: [Inner]) { const item=xs[0][3]; item.save() }
export function storedGeneric(xs: Tail<Entry>) { const item=xs[42]; item.save() }
export function genericHidden(xs: Tail<Entry>) { const item=xs[3]; item.save() }
export function destructured([,,,item]: Mutable) { item.save() }
export function destructuredHidden([,,,item]: Inner) { item.save() }`,
    },
    [
      'nested',
      'named',
      'mutable',
      'inline',
      'outside',
      'indexed',
      'ordinary',
      'stored',
      'storedGeneric',
      'destructured',
    ].map((name) => 'Function:slots.ts:' + name + ' -> Method:slots.ts:Entry.save#0'),
    (result) => {
      if (result.usedWorkerPool)
        assert.deepEqual(verifyArrayCalls(result), Array(10).fill('slots.ts#1:21'));
    },
  );
});

it('uses the declaring scope of a closed alias when a local type shadows Array', async () => {
  await assertCachedCalls(
    {
      'api.ts': `export class Entry { save() {} }
declare global {
  interface Array<T> { 0: any }
  interface ReadonlyArray<T> { 1: any }
}`,
      'lists.ts': `import { Entry } from './api';
class Other { save() {} }
class Array<T> { [n: number]: Other }
interface ReadonlyArray<T> { [n: number]: T }
export type Fixed = Array<Entry>;
export type Selected = ReadonlyArray<Entry>;
export type Forward<T> = Array<T>;
export type Native = Entry[];
export type NativeRead = readonly Entry[];`,
      'app.ts': `import { Fixed, Selected, Forward, Native, NativeRead } from './lists';
class Entry { save() {} }
class Other { save() {} }
export function fixed(xs: Fixed) { xs[0].save() }
export function selected(xs: Selected) { xs[1].save() }
export function forwarded(xs: Forward<Entry>) { xs[1].save() }
export function stored(xs: Fixed) { const row = xs[1]; row.save() }
export function saved(xs: Selected) { const row = xs[1]; row.save() }
export function native(xs: Native) { xs[1].save() }
export function nativeRead(xs: NativeRead) { xs[0].save() }
export function blocked(xs: Native) { xs[0].save() }
export function hidden(xs: NativeRead) { xs[1].save() }`,
      'masked.ts': `import { Entry } from './api';
class Array<T> { [n: number]: any }
class ReadonlyArray<T> { 1!: any; [n: number]: T }
type Opaque = Array<Entry>;
type Explicit = ReadonlyArray<Entry>;
export function unknown(xs: Opaque) { xs[1].save() }
export function masked(xs: Explicit) { xs[1].save() }
export function visible(xs: Explicit) { xs[0].save() }`,
    },
    [
      ...['fixed', 'forwarded', 'stored'].map(
        (name) => 'Function:app.ts:' + name + ' -> Method:lists.ts:Other.save#0',
      ),
      ...['selected', 'saved', 'native', 'nativeRead'].map(
        (name) => 'Function:app.ts:' + name + ' -> Method:api.ts:Entry.save#0',
      ),
      'Function:masked.ts:visible -> Method:api.ts:Entry.save#0',
    ],
    (result) => {
      if (result.usedWorkerPool) assert.equal(verifyArrayCalls(result).length, 8);
    },
  );
});

it('retains guarded optional tuple elements at their qualified declarations', async () => {
  const models = `export class Row<T> { save() {} }
export class Plain { save() {} }
export namespace inner { export class Row<T> { save() {} } }`;
  const pair = `import * as models from './models';
export type Pair = [models.Row<boolean>, models.Row<number>?, models.Plain?, models.inner.Row<boolean>?];
export class Row<T> { save() {} }`;
  await assertCachedCalls(
    {
      'models.ts': models,
      'pair.ts': pair,
      'app.ts': `import { Pair } from './pair';
namespace models { export class Row<T> { save() {} } }
export class Row { save() {} }
export function optional(xs: Pair) { const row = xs[1]; row?.save() }
export function guarded(xs: Pair) { const row = xs[1]; if (row) row.save() }
export function asserted(xs: Pair) { const row = xs[1]; row!.save() }
export function plain(xs: Pair) { const row = xs[2]; row?.save() }
export function nested(xs: Pair) { const row = xs[3]; row?.save() }
export function destructured(xs: Pair) { const [, row] = xs; row?.save() }
export function param([, row]: Pair) { row?.save() }`,
    },
    [
      ...['optional', 'guarded', 'asserted', 'destructured', 'param'].map(
        (name) => 'Function:app.ts:' + name + ' -> Method:models.ts:Row.save#0',
      ),
      'Function:app.ts:plain -> Method:models.ts:Plain.save#0',
      'Function:app.ts:nested -> Method:models.ts:inner.Row.save#0',
    ],
    (result) => {
      if (result.usedWorkerPool) assert.equal(verifyArrayCalls(result).length, 7);
    },
  );
  await assertCachedCalls(
    {
      'models.ts': models,
      'pair.ts': pair,
      'app.ts': `import { Pair } from './pair';
class Row { save() {} }
export function unsafe(xs: Pair) { const row = xs[1]; row.save() }
export function plain(xs: Pair) { const row = xs[2]; row.save() }
export function nested(xs: Pair) { const row = xs[3]; row.save() }
export function method(xs: Pair) { const row = xs[1]; row.save?.() }
export function param([,row]: Pair) { row.save() }`,
    },
    [],
  );
});

it('looks up a qualified Array element in the class declaration scope', async () => {
  await assertCachedCalls(
    {
      'api.ts': `export class Entry { save() {} }
export class First extends Entry { save() {} }`,
      'rows.ts': `import * as models from './api';
export class Rows extends Array<models.Entry> {}
export class Narrow extends Array<(models . Entry)> { 0!: models.First }
export class Opaque extends Array<models.Entry> { 0!: any }`,
      'app.ts': `import { Rows, Narrow, Opaque } from './rows';
namespace models { export class Entry { save() {} } }
export function read(xs: Rows) { xs[0].save() }
export function narrow(xs: Narrow) { xs[0].save() }
export function rest(xs: Narrow) { xs[1].save() }
export function hidden(xs: Opaque) { xs[0].save() }
export function stored(xs: Narrow) { const item=xs[0]; item.save() }
export function storedHidden(xs: Opaque) { const item=xs[0]; item.save() }
export function destructured([item]: Narrow) { item.save() }
export function destructuredHidden([item]: Opaque) { item.save() }`,
      'shadow.ts': `import * as models from './api';
class Array<T> { [index: number]: any }
class Local extends Array<models.Entry> {}
export function shadow(xs: Local) { xs[0].save() }`,
    },
    [
      'Function:app.ts:read -> Method:api.ts:Entry.save#0',
      'Function:app.ts:narrow -> Method:api.ts:First.save#0',
      'Function:app.ts:rest -> Method:api.ts:Entry.save#0',
      'Function:app.ts:stored -> Method:api.ts:First.save#0',
      'Function:app.ts:destructured -> Method:api.ts:First.save#0',
    ],
    (result) => {
      if (result.usedWorkerPool)
        assert.deepEqual(verifyArrayCalls(result), [
          'api.ts#1:21',
          'api.ts#2:35',
          'api.ts#1:21',
          'api.ts#2:35',
          'api.ts#2:35',
        ]);
    },
  );
});

it('selects a common tuple owner for numeric operands and preserves fixed positions', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Item { run() {} }
class Other { run() {} }
type Pair = [Item, Item];
export function single(xs: [Item], i: number) { xs[i].run(); }
export function labels(xs: readonly [first: Item, second: Item], i: number) { xs[i].run(); }
export function alias(xs: Pair, i: number) { xs[i].run(); }
export function fixed(xs: [Item, Other]) { xs[1].run(); }
export function rest(xs: [Item, ...Item[]], i: number) { xs[i].run(); }`,
    },
    [
      ...['single', 'labels', 'alias', 'rest'].map(
        (name) => 'Function:app.ts:' + name + ' -> Method:app.ts:Item.run#0',
      ),
      'Function:app.ts:fixed -> Method:app.ts:Other.run#0',
    ],
    (result) => {
      if (result.usedWorkerPool) assert.equal(verifyArrayCalls(result).length, 5);
    },
  );
});

it('keeps uncertain tuple positions and invalid keys off unrelated methods', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Item { run() {} }
class Other { run() {} }
export function mixed(xs: [Item, Other], i: number) { xs[i].run(); }
export function outside(xs: [Item]) { xs[2].run(); }
export function wrong(xs: [Item], i: string) { xs[i].run(); }
export function dynamic(xs: any, i: number) { xs[i].run(); }
export function suffix(xs: [Item, ...Other[]], i: number) { xs[i].run(); }
export function union(xs: [Item | Other], i: number) { xs[i].run(); }
export function exact(xs: [Item, Other]) { xs[0].run(); }`,
    },
    ['Function:app.ts:exact -> Method:app.ts:Item.run#0'],
  );
});

it('resolves saved numeric tuple reads and guarded optional slots through aliases', async (t) => {
  const files = {
    'lib.ts': `class Item { run() {} }
export type Pair = readonly [first: Item, second: Item];
export type Maybe = readonly [first: Item, second?: Item];
export type Box<T> = [T, T?];
export type Shadow<T> = [Item, Item];`,
    'app.ts': `import type { Pair, Maybe, Box, Shadow } from './lib';
class Item { run() {} }
class Other { run() {} }
export function stored(xs: Pair, i: number) { const x = xs[i]; x.run() }
export function guarded(xs: Maybe, i: number) { xs[i]?.run() }
export function checked(xs: Maybe, i: number) { const x = xs[i]; if (x) x.run() }
export function shadow(xs: Shadow<Other>, i: number) { const x = xs[i]; x.run() }
export function generic(xs: Box<Other>, i: number) { const x = xs[i]; x?.run() }
export function local(xs: Box<Item>, i: number) { xs[i]?.run() }
export function fixed(xs: [Item, Other], i: 1) { const x = xs[i]; x.run() }
export function narrowed(xs: [Other, Item], i: number) { if (i === 1) { const x = xs[i]; x.run() } }`,
  };
  await assertCachedCalls(files, [
    ...['stored', 'guarded', 'checked', 'shadow'].map(
      (name) => 'Function:app.ts:' + name + ' -> Method:lib.ts:Item.run#0',
    ),
    ...['generic', 'fixed'].map(
      (name) => 'Function:app.ts:' + name + ' -> Method:app.ts:Other.run#0',
    ),
    ...['local', 'narrowed'].map(
      (name) => 'Function:app.ts:' + name + ' -> Method:app.ts:Item.run#0',
    ),
  ]);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-numeric-tuple-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, files);
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 8);
});

it('keeps private indexed owners separate from imports named like type keywords', async () => {
  await assertCachedCalls(
    {
      'alias.ts': `class Public { run() {} }
export class Alias { static 0: Public; run() {} }`,
      'decl.ts': `import { Alias as any } from './alias.js';
class Item { run() {} }
export type One = readonly [first: Item, second?: Item];
export type Nested = readonly [first: [Item]];
export type Opaque = readonly [first: [any]];
export type Dictionary = { [slot: number]: any };`,
      'consumer.ts': `import type { Dictionary } from './decl.js';
export function indexed(xs: Dictionary) { xs[0].run() }`,
      'app.ts': `import { Alias as unknown, Alias as any } from './alias.js';
import type { One, Nested, Opaque } from './decl.js';
class Item { run() {} }
export function direct(xs: One, i: number) { xs[i]?.run() }
export function nested(xs: Nested) { xs[0][0].run() }
export function opaque(xs: Opaque) { xs[0][0].run() }
export function inline(xs: [any]) { xs[0].run() }
export function value() { unknown[0].run() }`,
    },
    [
      'Function:app.ts:direct -> Method:decl.ts:Item.run#0',
      'Function:app.ts:nested -> Method:decl.ts:Item.run#0',
      'Function:app.ts:value -> Method:alias.ts:Public.run#0',
    ],
    verifyArrayCalls,
  );
});

it('rejects genuine unknown slots even with a visible value alias', async () => {
  await assertCachedCalls(
    {
      'alias.ts': `export class Alias { run() {} }`,
      'app.ts': `import { Alias as unknown } from './alias.js';
export function unknownInline(xs: [unknown]) { xs[0].run() }
export function unknownNested(xs: [[unknown]]) { xs[0][0].run() }
export function unknownArray(xs: unknown[]) { xs[0].run() }`,
    },
    [],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:2:47 TS2571',
          'app.ts:3:49 TS2571',
          'app.ts:4:46 TS2571',
        ]);
    },
  );
});

it('applies numeric tuple evidence to the exact guarded access or immutable binding', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Item { run() {} }
class Other { run() {} }
class Indexed { static [key: number]: Item }
export function signature(i: number) { Indexed[i].run() }
export function signatureGuard(i: number) { Indexed[i]?.run() }
export function saved(xs: [Item], i: number) { const x = xs[i]; x.run() }
export function stored(xs: [Item, Item?], i: number) { const x = xs[i]; x?.run() }
export function optional(xs: [Item, Item?], i: number) { xs[i]?.run() }
export function asserted(xs: [Item?], i: number) { xs[i]!.run() }
export function rest(xs: [Item, ...Item[]], i: number) { const x = xs[i]; x.run() }
export function copied(xs: [Item], i: number) { const j = i; const x = xs[j]; x.run() }
export function nested(xs: [[Item], [Item]], i: number) { const x = xs[i][0]; x.run() }
export function explicit(xs: [Item, undefined], i: number) { xs[i]?.run() }
export function union(xs: [Item | undefined], i: number) { const x = xs[i]; x?.run() }
export function exact(xs: [Item, Other], i: 0 | 1) { if (i !== 0) { const x = xs[i]; x.run() } }`,
    },
    [
      ...[
        'signature',
        'signatureGuard',
        'saved',
        'stored',
        'optional',
        'asserted',
        'rest',
        'copied',
        'nested',
        'explicit',
        'union',
      ].map((name) => 'Function:app.ts:' + name + ' -> Method:app.ts:Item.run#0'),
      'Function:app.ts:exact -> Method:app.ts:Other.run#0',
    ],
    (result) => {
      if (result.usedWorkerPool) assert.equal(verifyArrayCalls(result).length, 12);
    },
  );
});

it('withholds numeric tuple calls without a valid key, guard or single owner', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Item { run() {} }
class Other { run() {} }
export function before(xs: [Item], i: number) { const j = i; i = 2; const x = xs[j]; x.run() }
export function after(xs: [Item], i: number) { i = 2; const x = xs[i]; x.run() }
export function mutable(xs: [Item], i: number) { let x = xs[i]; x = new Other(); x.run() }
export function shadow(xs: [Item], i: number) { function read(i: string) { const x = xs[i]; x.run() } }
export function outside(xs: [Item], i: number) { if (i === 2) { const x = xs[i]; x.run() } }
export function empty(xs: [], i: number) { const x = xs[i]; x.run() }
export function mixed(xs: [Item, Other], i: number) { const x = xs[i]; x.run() }
export function suffix(xs: [Item, ...Other[]], i: number) { const x = xs[i]; x.run() }
export function ambiguous(xs: [Item, Other?], i: number) { xs[i]?.run() }
export function unsafe(xs: [Item, Item?], i: number) { const x = xs[i]; x.run() }
export function method(xs: [Item, Item?], i: number) { xs[i].run?.() }
export function absent(xs: [Item | undefined], i: number) { const x = xs[i]; x.run() }
export function nullish(xs: [Item | null], i: number) { const x = xs[i]; if (x !== undefined) x.run() }`,
    },
    [
      'Function:app.ts:before -> Method:app.ts:Item.run#0',
      'Function:app.ts:mutable -> Class:app.ts:Other',
      'Function:app.ts:mutable -> Method:app.ts:Other.run#0',
    ],
  );
});

it('selects numeric read overloads under inherited and overridden project checks on replay', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-checked-index-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = (compilerOptions?: Record<string, boolean>) =>
    JSON.stringify({ extends: './defaults.json', files: ['app.ts'], compilerOptions });
  const fixture = await createFileResultsFixture(
    root,
    {
      'defaults.json': JSON.stringify({
        compilerOptions: { strict: true, noUncheckedIndexedAccess: true, noEmit: true, types: [] },
      }),
      'tsconfig.json': config(),
      'app.ts': `class Certain { run() {} }
class Maybe { run() {} }
interface Resolver {
  lookup(value: string): Certain;
  lookup(value: string | undefined): Maybe;
}
interface Dictionary { [key: number]: string }
type List = string[];
export function stored(p: Resolver, xs: [string], i: number) { const x = xs[i]; p.lookup(x).run() }
export function fixed(p: Resolver, xs: [string]) { const x = xs[0]; p.lookup(x).run() }
export function guarded(p: Resolver, xs: [string], i: number) { const x = xs[i]; if (x !== undefined) p.lookup(x).run() }
export function required(p: Resolver, xs: [string, ...string[]]) { const x = xs[0]; p.lookup(x).run() }
export function repeated(p: Resolver, xs: [string, ...string[]]) { const x = xs[2]; p.lookup(x).run() }
export function array(p: Resolver, xs: string[]) { const x = xs[0]; p.lookup(x).run() }
export function dynamic(p: Resolver, xs: string[], i: number) { const x = xs[i]; p.lookup(x).run() }
export function alias(p: Resolver, xs: List) { const x = xs[0]; p.lookup(x).run() }
export function index(p: Resolver, xs: Dictionary) { const x = xs[0]; p.lookup(x).run() }
export function optional(p: Resolver, xs: [string?]) { const x = xs[0]; p.lookup(x).run() }
export function unpack(p: Resolver, xs: string[]) { const [x] = xs; p.lookup(x).run() }
export function param(p: Resolver, [x]: string[]) { p.lookup(x).run() }`,
    },
    bundledParseWorker,
  );
  const settings = async () => Array.from((await readJsResolutionInputs(fixture.repo)).settings);
  const check = async (overrides?: Record<string, boolean>) => {
    if (overrides) {
      const previous = await settings();
      fs.writeFileSync(path.join(fixture.repo, 'tsconfig.json'), config(overrides));
      assert.notDeepEqual(await settings(), previous);
    }
    const { counts, pipeline } = await compareProject(fixture.repo, { workerPoolSize: 1 });
    assert.equal(counts.CALLS, 24);
    const expected = locatedCalls(pipeline.graph);
    const replay = await fixture.run(overrides ? 'reuse' : 'cold');
    assert.deepEqual(locatedCalls(replay.graph), expected);
    if (overrides) {
      assert.equal(replay.reparsedFileCount, 0);
      assert.equal(replay.parseCacheHitFileCount, 1);
    }
    return expected;
  };
  const checked = await check();
  const ordinary = await check({ noUncheckedIndexedAccess: false });
  await check({ strictNullChecks: false });

  // Both strict programs include app.ts. Only calls with the same site and
  // target in both compiler-verified graphs have an unambiguous owner.
  const stable = checked.filter((a) => ordinary.some((b) => isDeepStrictEqual(a, b)));
  assert.equal(stable.length, 8);
  fs.writeFileSync(
    path.join(fixture.repo, 'tsconfig.json'),
    config({ noUncheckedIndexedAccess: false }),
  );
  const other = path.join(fixture.repo, 'checked');
  fs.mkdirSync(other);
  fs.writeFileSync(
    path.join(other, 'tsconfig.json'),
    JSON.stringify({
      extends: '../defaults.json',
      compilerOptions: { rootDir: '..' },
      files: ['../app.ts'],
    }),
  );
  const shared = await fixture.run('reuse');
  assert.equal(shared.reparsedFileCount, 0);
  assert.equal(shared.parseCacheHitFileCount, 1);
  assert.deepEqual(locatedCalls(shared.graph), stable);
  assert.deepEqual(locatedCalls((await fixture.run('cold')).graph), stable);
});

it('uses the caller strict null checks for optional slots on cache replay', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-optional-index-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = (options: Record<string, boolean>) =>
    JSON.stringify({
      compilerOptions: { types: [], noEmit: true, ...options },
    });
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': config({
        strict: true,
        strictNullChecks: false,
        noUncheckedIndexedAccess: true,
      }),
      'service.ts': `class Item { run() {} }
class Other { run() {} }
export interface Table { optional?: Item; fixed: Other; [field: string]: Item | undefined }
export type Pair = [Item?];
export class Named { instance?: Item; static optional?: Item; static fixed: Other; static [key:string]: Item | undefined }`,
      'app.ts': `import { Table, Pair, Named } from './service.js';
class Item { run() {} }
export function tuple(xs: [Item?]) { xs[0].run() }
export function alias(xs: Pair) { xs[0].run() }
export function field(t: Table) { t['optional'].run() }
export function staticField() { Named['optional'].run() }
export function guarded(xs: Pair, t: Table) { xs[0]?.run(); t['optional']?.run(); Named['optional']?.run() }
export function exact(t: Table) { t['fixed'].run(); Named['fixed'].run() }
export function dynamic(xs: Item[]) { xs[0].run() }
export function viaPrototype() { Named.prototype['instance'].run() }
export function numeric(xs: [Item?], i: number) { xs[i].run() }
export function saved(xs: [Item?]) { const x=xs[0]; x.run() }
export function guardedLocal(xs: Pair) { const x=xs[0]; x?.run() }`,
    },
    bundledParseWorker,
  );
  const all = arrayCallSites(compilerReport(fixture.repo, []));
  assert.equal(all.length, 14);
  comparePublishedCalls(all, locatedCalls((await fixture.run('cold')).graph), []);
  const errors = [
    'app.ts:3:37 TS2532',
    'app.ts:4:34 TS2532',
    'app.ts:5:34 TS2532',
    'app.ts:6:32 TS2532',
    'app.ts:10:33 TS2532',
    'app.ts:11:50 TS2532',
    'app.ts:12:52 TS18048',
  ];
  for (const checked of [false, true]) {
    const options = checked
      ? { strict: false, strictNullChecks: true, noUncheckedIndexedAccess: true }
      : {};
    fs.writeFileSync(path.join(fixture.repo, 'tsconfig.json'), config(options));
    const strict = arrayCallSites(
      compilerReport(
        fixture.repo,
        checked ? [...errors.slice(0, 4), 'app.ts:9:38 TS2532', ...errors.slice(4)] : errors,
      ),
    );
    assert.equal(strict.length, 14);
    const safe = strict.filter(({ start }) => {
      const line = Number(start.split(':')[0]);
      return line === 7 || line === 8 || line === 13 || (!checked && line === 9);
    });
    assert.equal(safe.length, checked ? 6 : 7);
    const replay = await fixture.run('reuse');
    assert.equal(replay.reparsedFileCount, 0);
    assert.equal(replay.parseCacheHitFileCount, 2);
    comparePublishedCalls(safe, locatedCalls(replay.graph), []);
  }
});

it('requires the same receiver and key at an indexed read and its guard', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-index-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strict: true, noUncheckedIndexedAccess: true, types: [], noEmit: true },
      }),
      'app.ts': `class Item { run() {} }
class Known extends Item { run() {} }
interface Table { [key: string]: Item; ready: Known }
class Indexed { static [i: number]: Item; static 0: Known }
export function text(t: Table, key: string) { if (t[key]) t[key].run() }
export function defined(t: Table, key: string) { if (t[key] !== undefined) t[key].run() }
export function early(t: Table, key: string) { if (!t[key]) return; t[key].run() }
export function staticKey(i: number) { if (Indexed[i]) Indexed[i].run() }
export function staticExit(i: number) { if (!Indexed[i]) return; Indexed[i].run() }
export function branch(t: Table, key: string) { if (t[key] != null) { t[key].run() } }
export function fixed(t: Table) { const k = 'ready'; if (t[k]) t[k].run() }
export function changed(t: Table, k: string, other: string) { if (t[k]) t[other].run() }
export function written(t: Table, k: string) { if (!t[k]) return; k = 'missing'; t[k].run() }
export function mutation(a: Table, b: Table, k: string) { if (a[k]) (a = b, a[k].run()) }
export function partial(i: number) { if (Indexed[i] !== null) Indexed[i].run() }
export function shadow(t: Table, k: string, undefined: Item) { if (t[k] !== undefined) t[k].run() }`,
    },
    bundledParseWorker,
  );
  const calls = arrayCallSites(
    compilerReport(fixture.repo, [
      'app.ts:12:72 TS2532',
      'app.ts:13:81 TS2532',
      'app.ts:14:76 TS2532',
      'app.ts:15:62 TS2532',
      'app.ts:16:87 TS2532',
    ]),
  );
  assert.equal(calls.length, 12);
  const guarded = calls.filter(({ start }) => Number(start.split(':')[0]) < 12);
  assert.equal(guarded.length, 7);
  for (const pass of ['cold', 'reuse'] as const) {
    const result = await fixture.run(pass);
    if (pass === 'reuse') assert.equal(result.parseCacheHitFileCount, 1);
    comparePublishedCalls(guarded, locatedCalls(result.graph), []);
  }
});

it('checks each subscript before selecting a private element on replay', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-private-index-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strict: true, noUncheckedIndexedAccess: true, types: [], noEmit: true },
      }),
      'types.ts': `class Item { run() {} }
class Other { run() {} }
export interface Matrix { [name: string]: Item[]; fixed: [Other] }
export interface Rows { [name: string]: readonly [Other, Item] }`,
      'app.ts': `import type { Matrix, Rows } from './types.js';
class Item { run() {} }
class Other { run() {} }
export function checked(t: Matrix) { t['row']?.[0]?.run() }
export function pair(t: Rows) { t['row']?.[1].run() }
export function exact(t: Matrix) { t['fixed'][0].run() }
export function branch(t: Rows) { if (t['row']) t['row'][0].run() }
export function unguarded(t: Matrix) { t['row'][0].run() }
export function partial(t: Matrix) { t['row']?.[0].run() }
export function absent(t: Rows) { t['row'][0].run() }
export function other(t: Rows) { if (t['else']) t['row'][1].run() }`,
    },
    bundledParseWorker,
  );
  const calls = arrayCallSites(
    compilerReport(fixture.repo, [
      'app.ts:8:39 TS2532',
      'app.ts:8:39 TS2532',
      'app.ts:9:37 TS2532',
      'app.ts:10:34 TS2532',
      'app.ts:11:48 TS2532',
    ]),
  );
  // The compiler also selects a recovery signature after each TS2532.
  assert.equal(calls.length, 8);
  const safe = calls.filter(({ start }) => Number(start.split(':')[0]) < 8);
  assert.equal(safe.length, 4);
  for (const pass of ['cold', 'reuse'] as const) {
    const result = await fixture.run(pass);
    if (pass === 'reuse') assert.equal(result.parseCacheHitFileCount, 2);
    comparePublishedCalls(safe, locatedCalls(result.graph), []);
  }
});

it('requires guards on open instance and static index signatures on replay', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-open-index-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = (noUncheckedIndexedAccess: boolean) =>
    JSON.stringify({
      compilerOptions: { strict: true, noUncheckedIndexedAccess, types: [], noEmit: true },
    });
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': config(true),
      'app.ts': `class Item { run() {} }
class Ready extends Item { run() {} }
interface Table { [key: string]: Item; ready: Ready }
class Indexed { static [key: number]: Item; static 0: Ready }
class Bank { static [k: string]: Item; static ready: Ready }
class Ledger { [key: string]: Item; ready!: Ready }
interface Symbols { [k: symbol]: Item }
export function missing(table: Table) { table['missing'].run() }
export function dynamic(table: Table, key: string) { table[key].run() }
export function unsafe(i: number) { Indexed[i].run() }
export function outside() { Indexed[2].run() }
export function text(k: string) { Bank[k].run() }
export function prototype() { Ledger.prototype['missing'].run() }
export function record(t: Record<string, Item>) { t['missing'].run() }
export function computed(t: Symbols, s: symbol) { t[s].run() }
export function partial(table: Table) { table['missing'].run?.() }
export function wrong(table: Table) { if (table['ready']) table['missing'].run() }
export function known(table: Table) { table['ready'].run() }
export function guarded(table: Table) { table['missing']?.run() }
export function asserted(table: Table, key: string) { table[key]!.run() }
export function checked(table: Table) { if (table['missing']) table['missing'].run() }
export function slot() { Indexed[0].run() }
export function maybe(i: number) { Indexed[i]?.run() }
export function certain() { Indexed[2]!.run() }
export function named() { Bank['ready'].run() }
export function string(k: string) { Bank[k]?.run() }
export function field() { Ledger.prototype['ready'].run() }
export function safe() { Ledger.prototype['missing']?.run() }
export function mapped(t: Record<string, Item>) { t['x']?.run() }
export function finite(t: Record<'ok', Item>) { t['ok'].run() }
export function symbol(t: Symbols, s: symbol) { t[s]?.run() }
export function generic<K extends string>(t: Table, k: K) { t[k]?.run() }
export function typed(t: Table) { const k: string = 'missing'; t[k]?.run() }
export function literal(t: Table) { const k: 'ready' = 'ready'; t[k]?.run() }
export function genericUnsafe<K extends string>(t: Table, k: K) { t[k].run() }`,
    },
    bundledParseWorker,
  );
  // The compiler can still select a method on a possibly undefined receiver.
  // Check all declarations, then exclude only the diagnosed reads.
  const diagnostics = [
    'app.ts:8:40 TS2532',
    'app.ts:9:53 TS2532',
    'app.ts:10:36 TS2532',
    'app.ts:11:28 TS2532',
    'app.ts:12:34 TS2532',
    'app.ts:13:30 TS2532',
    'app.ts:14:50 TS2532',
    'app.ts:15:50 TS2532',
    'app.ts:16:40 TS2532',
    'app.ts:17:58 TS2532',
    'app.ts:35:66 TS2532',
  ];
  const calls = arrayCallSites(compilerReport(fixture.repo, diagnostics));
  assert.equal(calls.length, 28);
  const unsafe = new Set(diagnostics.map((diagnostic) => diagnostic.split(' ', 1)[0]));
  const checked = calls.filter(({ file, start }) => !unsafe.has(file + ':' + start));
  assert.equal(checked.length, 17);
  for (const pass of ['cold', 'reuse'] as const) {
    const result = await fixture.run(pass);
    if (pass === 'reuse') assert.equal(result.parseCacheHitFileCount, 1);
    comparePublishedCalls(checked, locatedCalls(result.graph), []);
  }
  fs.writeFileSync(path.join(fixture.repo, 'tsconfig.json'), config(false));
  const replay = await fixture.run('reuse');
  assert.equal(replay.parseCacheHitFileCount, 1);
  assert.deepEqual(arrayCallSites(compilerReport(fixture.repo)), calls);
  comparePublishedCalls(calls, locatedCalls(replay.graph), []);
});

it('preserves optional static declarations before open or inherited indexes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-optional-static-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          strict: true,
          exactOptionalPropertyTypes: true,
          types: [],
          noEmit: true,
        },
      }),
      'app.ts': `class Item { run() {} }
class Ready extends Item { run() {} }
class Catalog { static [k: string]: Item; static ready?: Ready }
class Indexed { static [n: number]: Item; static 0?: Ready }
class Plain { static maybe?: Ready }
class Derived extends Plain {}
declare global { interface ArrayConstructor { maybe?: Ready; 42?: Ready } }
class Rows extends Array<Item> {}
export function text() { Catalog['ready']?.run() }
export function numeric() { Indexed[0]!.run() }
export function direct() { Plain['maybe']?.run() }
export function inherited() { Derived['maybe']?.run() }
export function unsafeText() { Catalog['ready'].run() }
export function unsafeNumber() { Indexed[0].run() }
export function unsafeDirect() { Plain['maybe'].run() }
export function unsafeInherited() { Derived['maybe'].run() }
export function arrayText() { Rows['maybe']?.run() }
export function arrayKnown() { Rows[42]?.run() }
export function arrayBadText() { Rows['maybe'].run() }
export function arrayBadNumber() { Rows[42].run() }`,
    },
    bundledParseWorker,
  );
  const calls = arrayCallSites(
    compilerReport(fixture.repo, [
      'app.ts:13:31 TS2532',
      'app.ts:14:33 TS2532',
      'app.ts:15:33 TS2532',
      'app.ts:16:36 TS2532',
      'app.ts:19:33 TS2532',
      'app.ts:20:35 TS2532',
    ]),
  );
  assert.equal(calls.length, 12);
  const guarded = calls.filter(({ start }) =>
    [9, 10, 11, 12, 17, 18].includes(Number(start.split(':')[0])),
  );
  assert.equal(guarded.length, 6);
  for (const pass of ['cold', 'reuse'] as const) {
    const result = await fixture.run(pass);
    if (pass === 'reuse') assert.equal(result.parseCacheHitFileCount, 1);
    comparePublishedCalls(guarded, locatedCalls(result.graph), []);
  }
});

it('selects exact declared numeric slots before checked index signatures on replay', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-named-index-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          strict: true,
          exactOptionalPropertyTypes: true,
          noUncheckedIndexedAccess: true,
          noEmit: true,
          types: [],
        },
      }),
      'decl.ts': `class Entry { run() { return 0 } }
class Narrow extends Entry { run() { return 1 } }
export interface Named { 0: Narrow; [n: number]: Entry }
export interface Optional { 0?: Narrow; [n: number]: Entry }
export interface Opaque { 0: any; [n: number]: Entry }
export interface Typed<Kind extends Entry> { 0: Kind; [n: number]: Entry }
export class Base { 0!: Narrow; [n: number]: Entry }
export class Derived extends Base { [n: number]: Entry }`,
      'app.ts': `import type { Named, Optional, Opaque, Typed, Derived } from './decl.js';
class Entry { run() { return 2 } }
class Narrow { run() { return 3 } }
export function exact(xs: Named) { const x = xs[0]; x.run() }
export function other(xs: Named) { const x = xs[1]; x?.run() }
export function opaque(xs: Opaque) { const x = xs[0]; x.run() }
export function opaqueOther(xs: Opaque) { const x = xs[1]; x?.run() }
export function optional(xs: Optional) { const x = xs[0]; x?.run() }
export function dynamic(xs: Named, i: number) { const x = xs[i]; x?.run() }
export function typed(xs: Typed<Narrow>) { const x = xs[0]; x.run() }
export function derived(xs: Derived) { const x = xs[0]; x.run() }
interface Resolver {
  lookup(value: string): Entry;
  lookup(value: string | undefined): Narrow;
}
interface Inputs { 0: string; [n: number]: string }
export function fixed(p: Resolver, xs: Inputs) { const x = xs[0]; p.lookup(x).run() }
export function fallback(p: Resolver, xs: Inputs) { const x = xs[1]; p.lookup(x).run() }`,
    },
    bundledParseWorker,
  );
  const { counts, pipeline } = await compareProject(fixture.repo, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 11);
  for (const mode of ['cold', 'reuse'] as const) {
    const replay = await fixture.run(mode);
    assert.deepEqual(locatedCalls(replay.graph), locatedCalls(pipeline.graph));
    if (mode === 'reuse') assert.equal(replay.parseCacheHitFileCount, 2);
  }
});

it('requires a guard on an optional numeric property even without an index signature', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Entry { run() {} }
interface Props { 0?: Entry }
export function safe(xs: Props) { xs[0]?.run() }
export function asserted(xs: Props) { xs[0]!.run() }
export function quoted(xs: Props) { xs['0']?.run() }
export function checked(xs: Props) { const x = xs[0]; if (x) x.run() }
export function unguarded(xs: Props) { xs[0].run() }
export function unsafe(xs: Props) { const x = xs[0]; x.run() }`,
    },
    ['safe', 'asserted', 'quoted', 'checked'].map(
      (name) => 'Function:app.ts:' + name + ' -> Method:app.ts:Entry.run#0',
    ),
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) compilerReport(repoPath, ['app.ts:7:39 TS2532', 'app.ts:8:53 TS18048']);
    },
  );
});

it('guards only potentially absent numeric reads under noUncheckedIndexedAccess', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-checked-slot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strict: true, noUncheckedIndexedAccess: true, noEmit: true, types: [] },
      }),
      'app.ts': `class Item { run() {} }
interface Table { [key: number]: Item }
export function fixed(xs: [Item]) { xs[0].run() }
export function unsafe(xs: [Item], i: number) { xs[i].run() }
export function guarded(xs: [Item], i: number) { xs[i]?.run() }
export function saved(xs: [Item], i: number) { const x = xs[i]; x.run() }
export function checked(xs: [Item], i: number) { const x = xs[i]; if (x) x.run() }
export function tail(xs: [Item, ...Item[]]) { xs[1].run() }
export function safeTail(xs: [Item, ...Item[]]) { xs[1]?.run() }
export function array(xs: Item[]) { xs[0].run() }
export function safeArray(xs: Item[]) { xs[0]?.run() }
export function numeric(xs: Table) { xs[0].run() }
export function safeNumeric(xs: Table) { xs[0]?.run() }`,
    },
    bundledParseWorker,
  );
  compilerReport(fixture.repo, [
    'app.ts:10:36 TS2532',
    'app.ts:12:37 TS2532',
    'app.ts:4:48 TS2532',
    'app.ts:6:64 TS18048',
    'app.ts:8:46 TS2532',
  ]);
  const { graph } = await fixture.run('cold');
  assert.deepEqual(
    [...graph.iterRelationshipsByType('CALLS')]
      .map(({ sourceId, targetId }) => sourceId + ' -> ' + targetId)
      .sort(),
    ['checked', 'fixed', 'guarded', 'safeArray', 'safeNumeric', 'safeTail'].map(
      (name) => 'Function:app.ts:' + name + ' -> Method:app.ts:Item.run#0',
    ),
  );
});

it('retains widened numeric consts through ordinary calls without assuming literal keys', async (t) => {
  const files = {
    'app.ts': `class Entry { save() {} }
class Narrow extends Entry { override save() {} }
class Table { static [index: number]: Entry; static 0: Narrow; }
const key = +(0);
const exact = +0;
function log() {}
export function grouped() { log(); return Table[key].save(); }
export function direct() { log(); return Table[exact].save(); }
export function before() { return Table[key].save(); }
export function shadow(key: 0) { log(); return Table[key].save(); }`,
  };
  await assertCachedCalls(files, [
    ...['grouped', 'direct', 'shadow'].map(
      (name) => 'Function:app.ts:' + name + ' -> Function:app.ts:log',
    ),
    'Function:app.ts:grouped -> Method:app.ts:Entry.save#0',
    'Function:app.ts:before -> Method:app.ts:Entry.save#0',
    'Function:app.ts:direct -> Method:app.ts:Narrow.save#0',
    'Function:app.ts:shadow -> Method:app.ts:Narrow.save#0',
  ]);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-widened-index-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, files);
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 7);
});

it('keeps bigint operands outside a numeric index signature before and after calls', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Entry { save() {} }
class Table { static [index: number]: Entry; }
const key = 0n;
const position = +(0);
function log() {}
function select() { return 0n; }
export function direct() { return Table[key].save(); }
export function after() { log(); return Table[key].save(); }
export function invoked() { return Table[select()].save(); }
export function valid() { log(); return Table[position].save(); }`,
    },
    [
      'Function:app.ts:after -> Function:app.ts:log',
      'Function:app.ts:invoked -> Function:app.ts:select',
      'Function:app.ts:valid -> Function:app.ts:log',
      'Function:app.ts:valid -> Method:app.ts:Entry.save#0',
    ],
  );
});

it('retains immutable signed subscript keys beside ordinary calls and returns', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export class Entry { save() {} }
class First { save() {} }
type Pair = [Entry, First];
const zero = -0, one = +1;
export function pair(xs: Pair) { xs[zero].save(); xs[one].save() }
export function alias(xs: Pair) { const one = 0; xs[zero].save(); xs[one].save() }
export function shadow(xs: Pair, zero: 1) { xs[zero].save(); xs[one].save() }
export function returned(xs: Pair) { xs[one].save(); return xs[zero].save() }
export function dynamic(xs: any) { xs[zero].save(); xs[one].save() }`,
    },
    [
      'Function:app.ts:pair -> Method:app.ts:Entry.save#0',
      'Function:app.ts:pair -> Method:app.ts:First.save#0',
      'Function:app.ts:alias -> Method:app.ts:Entry.save#0',
      'Function:app.ts:alias -> Method:app.ts:Entry.save#0',
      'Function:app.ts:shadow -> Method:app.ts:First.save#0',
      'Function:app.ts:shadow -> Method:app.ts:First.save#0',
      'Function:app.ts:returned -> Method:app.ts:First.save#0',
      'Function:app.ts:returned -> Method:app.ts:Entry.save#0',
    ],
    (result) => {
      if (result.usedWorkerPool)
        assert.deepEqual(verifyArrayCalls(result), [
          'app.ts#1:21',
          'app.ts#2:14',
          'app.ts#1:21',
          'app.ts#1:21',
          'app.ts#2:14',
          'app.ts#2:14',
          'app.ts#2:14',
          'app.ts#1:21',
        ]);
    },
  );
});

it('withholds module key evidence across writes, declarations and direct eval', () => {
  for (const statement of [
    'eval("var zero = 1")',
    'read(zero = 1)',
    'zero++',
    'const { zero } = source',
    'if (flag) { var zero = 1 }',
  ]) {
    const source = `const zero = -0; function read(xs: Pair) { ${statement}; xs[zero].save() }`;
    const captures = emitTsScopeCaptures(source, 'app.ts');
    const call = captures.find((match) => match['@reference.call.member']);
    const step = decodeReceiverChain(call?.['@reference.receiver-chain']?.text)?.steps[0];
    assert.ok(step?.kind === 'index', statement);
    assert.equal(step.operand, undefined, statement);
  }
});

it('retains the applied owner of qualified generic Array elements', async () => {
  await assertCachedCalls(
    {
      'models.ts': `export class Row<T> { save() {} }
export namespace domain { export class Row<T> { save() {} } }
export class List<T> { save() {} }`,
      'rows.ts': `import * as models from './models';
export class Direct extends Array<models.Row<number>> {}
export class Nested extends Array<(models /* namespace */ . domain.Row<boolean>)> {}
export class Generic<T> extends Array<models.Row<T>> {}
export class Override extends Array<models.Row<boolean>> { 0!: any }
export class Plain<T> { save() {} }
export class Native extends Array<Plain<unknown>> {}
class List<T> { save() {} }
export class Lists extends Array<models.List<number>> { 0!: models.Row<number> }`,
      'app.ts': `import { Direct, Nested, Generic, Override, Native, Lists } from './rows';
namespace models { export class Row<T> { save() {} } }
export function direct(xs: Direct) { xs[1].save() }
export function nested(xs: Nested) { xs[1].save() }
export function generic(xs: Generic<string>) { xs[1].save() }
export function masked(xs: Override) { xs[0].save() }
export function known(xs: Override) { xs[1].save() }
export function plain(xs: Native) { xs[1].save() }
export function stored(xs: Nested) { const item=xs[1]; item.save() }
export function storedHidden(xs: Override) { const item=xs[0]; item.save() }
export function storedKnown(xs: Lists) { const item=xs[0]; item.save() }
export function storedList(xs: Lists) { const item=xs[1]; item.save() }`,
      'shadow.ts': `import * as models from './models';
class Array<T> { [n: number]: any }
class Local extends Array<models.Row<string>> {}
export function shadow(xs: Local) { xs[0].save() }`,
    },
    [
      'Function:app.ts:direct -> Method:models.ts:Row.save#0',
      'Function:app.ts:nested -> Method:models.ts:domain.Row.save#0',
      'Function:app.ts:generic -> Method:models.ts:Row.save#0',
      'Function:app.ts:known -> Method:models.ts:Row.save#0',
      'Function:app.ts:plain -> Method:rows.ts:Plain.save#0',
      'Function:app.ts:stored -> Method:models.ts:domain.Row.save#0',
      'Function:app.ts:storedKnown -> Method:models.ts:Row.save#0',
      'Function:app.ts:storedList -> Method:models.ts:List.save#0',
    ],
    (result) => {
      if (result.usedWorkerPool)
        assert.deepEqual(verifyArrayCalls(result), [
          'models.ts#1:22',
          'models.ts#2:48',
          'models.ts#1:22',
          'models.ts#1:22',
          'rows.ts#6:24',
          'models.ts#2:48',
          'models.ts#1:22',
          'models.ts#3:23',
        ]);
    },
  );
});

it('checks the exact global Array or ReadonlyArray position for direct, saved and destructured elements', async () => {
  await assertCachedCalls(
    {
      'slots.ts': `export class Entry { save() {} }
declare global {
  interface Array<T> { 0: any; 2: T }
  interface ReadonlyArray<T> { 1: any }
}
type Mutable = Entry[];
type Frozen = readonly Entry[];
type Named = Array<Entry>;
type Forward<T> = ReadonlyArray<T>;
class Rows extends Array<Entry> { 1!: Entry }
class Redeclared extends Array<Entry> { 0!: Entry }
const zero = -0;
const one = +1;
export function direct(xs: Entry[]) { xs[-0].save(); xs[+1].save() }
export function read(xs: readonly Entry[]) { xs['0'].save(); xs['1'].save() }
export function mutable(xs: Mutable) { xs[zero].save(); xs[one].save() }
export function frozen(xs: Frozen) { xs[zero].save(); xs[one].save() }
export function named(xs: Named) { xs[0].save(); xs[1].save() }
export function forward(xs: Forward<Entry>) { xs[0].save(); xs[1].save() }
export function list(xs: Array<Entry>) { xs[0].save(); xs[1].save() }
export function readonlyList(xs: ReadonlyArray<Entry>) { xs[0].save(); xs[1].save() }
export function stored(xs: Mutable) { const a=xs[0], b=xs[1]; a.save(); b.save() }
export function storedRead(xs: ReadonlyArray<Entry>) { const a=xs[0], b=xs[1]; a.save(); b.save() }
export function destructured([a,b]: Entry[]) { a.save(); b.save() }
export function spread([a,b]: readonly [...Entry[]]) { a.save(); b.save() }
export function subclass(xs: Rows) { xs[0].save(); xs[2].save() }
export function declared(xs: Redeclared) { xs[0].save() }`,
      'more.d.ts': `export {};
declare global {
 interface Array<T> { helper(): void }
 interface ReadonlyArray<T> { 2: T }
}`,
      'local.ts': `import { Entry } from './slots';
class Other { save() {} }
class Array<T> { [n:number]: Other }
interface ReadonlyArray<T> { [n:number]: Other }
export function local(xs:Array<Entry>) { xs[0].save() }
export function localRead(xs:ReadonlyArray<Entry>) { xs[1].save() }
export function shorthand(xs:Entry[]) { xs[0].save(); xs[1].save() }`,
    },
    [
      ...[
        'direct',
        'read',
        'mutable',
        'frozen',
        'named',
        'forward',
        'list',
        'readonlyList',
        'stored',
        'storedRead',
        'destructured',
        'spread',
        'subclass',
        'declared',
      ].map((name) => 'Function:slots.ts:' + name + ' -> Method:slots.ts:Entry.save#0'),
      'Function:local.ts:local -> Method:local.ts:Other.save#0',
      'Function:local.ts:localRead -> Method:local.ts:Other.save#0',
      'Function:local.ts:shorthand -> Method:slots.ts:Entry.save#0',
    ],
    (result) => {
      if (result.usedWorkerPool)
        assert.deepEqual(verifyArrayCalls(result), [
          ...Array(14).fill('slots.ts#1:21'),
          'local.ts#2:14',
          'local.ts#2:14',
          'slots.ts#1:21',
        ]);
    },
  );
});

it('distinguishes a readonly modifier from an identifier prefix through nested array results', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export class readonlyEntry { save() {} }
export class Entry { save() {} }
declare global {
  interface Array<T> { 0: any }
  interface ReadonlyArray<T> { 1: any }
}
type Outer<T> = [readonly T[]];
type Group = readonly[...Entry[]];
interface Table { [key:number]:readonly Entry[] }
export function ordinary(xs: readonlyEntry[]) { xs[-0].save(); xs[1].save() }
export function local(xs: readonlyEntry[]) { const a=xs[0], b=xs[1]; a.save(); b.save() }
export function spaced(xs: readonly   Entry[]) { xs[-0].save(); xs[1].save() }
export function commented(xs: readonly /* comment */ Entry[]) { xs[-0].save(); xs[1].save() }
export function applied(xs: ReadonlyArray /* comment */ <Entry>) {
  const a=xs[0], b=xs[1]; a.save(); b.save()
}
export function nested(xs: Outer<Entry>) { xs[0][0].save(); xs[0][1].save() }
export function saved(xs: Outer<Entry>) { const a=xs[0][0], b=xs[0][1]; a.save(); b.save() }
export function indexed(xs: Table) { xs[0][0].save(); xs[0][1].save() }
export function compact(xs: Group) { xs[0].save(); xs[1].save() }`,
    },
    [
      'Function:app.ts:ordinary -> Method:app.ts:readonlyEntry.save#0',
      'Function:app.ts:local -> Method:app.ts:readonlyEntry.save#0',
      ...['spaced', 'commented', 'applied', 'nested', 'saved', 'indexed', 'compact'].map(
        (name) => 'Function:app.ts:' + name + ' -> Method:app.ts:Entry.save#0',
      ),
    ],
    (result) => {
      if (result.usedWorkerPool)
        assert.deepEqual(verifyArrayCalls(result), [
          'app.ts#1:29',
          'app.ts#1:29',
          ...Array(7).fill('app.ts#2:21'),
        ]);
    },
  );
});

it('keeps each nested readonly array modifier on its declared dimension', async () => {
  await assertCachedCalls(
    {
      'levels.ts': `export class Entry { save() {} }
declare global {
  interface Array<T> { 42: any }
  interface ReadonlyArray<T> { 3: any }
}
type Rows<T> = [T[]];
type Frozen<T> = [readonly T[]];
type Inline<T> = [(readonly T[])[]];
type Nested<T> = [Array<ReadonlyArray<T>>];
export function exact(xs: Rows<readonly Entry[]>) { xs[0][3][42].save() }
export function wrong(xs: Rows<readonly Entry[]>) { xs[0][42][3].save() }
export function inside(xs: Inline<Entry>) { xs[0][3][42].save() }
export function array(xs: Nested<Entry>) { xs[0][3][42].save() }
export function stored([row]: Rows<readonly Entry[]>) { row[3][42].save() }
export function hidden([row]: Rows<readonly Entry[]>) { row[42][3].save() }
export function frozen([row]: Frozen<readonly Entry[]>) { row[42][42].save() }
export function rejected([row]: Frozen<readonly Entry[]>) { row[42][3].save() }`,
    },
    ['exact', 'inside', 'array', 'stored', 'frozen'].map(
      (name) => 'Function:levels.ts:' + name + ' -> Method:levels.ts:Entry.save#0',
    ),
    (result) => {
      if (result.usedWorkerPool)
        assert.deepEqual(verifyArrayCalls(result), Array(5).fill('levels.ts#1:21'));
    },
  );
});

it('projects nested tuple slot arguments through their enclosing applications', async () => {
  await assertCachedCalls(
    {
      'decl.ts': `class Foo { save() {} }
export interface Box<V> { [key: number]: V }
type Inner<U> = [Box<U>];
export type Outer<T> = [...Inner<T>];
export type Reverse<T,U> = [...Outer<U>];
export type Nested<X> = [...Inner<Box<X>>];
export type Alias<T> = [...Outer<T>];`,
      'box.ts': `import type { Box, Outer, Nested, Reverse, Alias } from './decl.js';
export class Foo { save() {} }
export class Other { save() {} }
export class T { save() {} }
export class U { save() {} }
export function first(xs: Outer<Foo>) { xs[0][0].save() }
export function saved(xs: Alias<Foo>) { const box = xs[0]; box[0].save() }
export function nested(xs: Nested<Foo>) { xs[0][0][0].save() }
export function projected(xs: Reverse<Foo,Other>) { const item = xs[0][0]; item.save() }
export function destructured([box]: Reverse<Other,Foo>) { box[0].save() }`,
    },
    [
      'Function:box.ts:first -> Method:box.ts:Foo.save#0',
      'Function:box.ts:saved -> Method:box.ts:Foo.save#0',
      'Function:box.ts:nested -> Method:box.ts:Foo.save#0',
      'Function:box.ts:projected -> Method:box.ts:Other.save#0',
      'Function:box.ts:destructured -> Method:box.ts:Foo.save#0',
    ],
    (result) => {
      if (result.usedWorkerPool)
        assert.deepEqual(verifyArrayCalls(result), [
          'box.ts#2:19',
          'box.ts#2:19',
          'box.ts#2:19',
          'box.ts#3:21',
          'box.ts#2:19',
        ]);
    },
  );
});

it('resolves private tuple elements in their declaration scope and drops opaque bindings', async () => {
  await assertCachedCalls(
    {
      'decl.ts': `class Foo { save() {} }
class Fixed { save() {} }
interface Box<V> { [key: number]: V }
type Entry<U> = [U[]];
type Inner<U> = [Box<Fixed>];
export type Stored<T> = [...Inner<T>];
export type Named<T> = [...Entry<Foo>];
export type Unknown<T> = [any | Box<T>];`,
      'consumer.ts': `import type { Stored, Named, Unknown } from './decl.js';
class Foo { save() {} }
class Fixed { save() {} }
export function named([items]: Named<Foo>) { items[0].save() }
export function fixed([items]: Stored<Foo>) { items[0].save() }
export function unknown([items]: Unknown<Foo>) { items[0].save() }`,
    },
    [
      'Function:consumer.ts:named -> Method:decl.ts:Foo.save#0',
      'Function:consumer.ts:fixed -> Method:decl.ts:Fixed.save#0',
    ],
    (result) => {
      if (result.usedWorkerPool)
        assert.deepEqual(verifyArrayCalls(result), ['decl.ts#1:12', 'decl.ts#2:14']);
    },
  );
});

it('checks exact numeric property keys beyond the array index range', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export class Entry { save() {} }
declare global { interface Array<T> { '-1': any; '2.5': any; 4294967295: any } }
type Alias = Entry[];
export function ordinary(xs: Entry[]) {
  xs[-1].save(); xs[2.5].save(); xs[4294967295].save(); xs[42].save()
}
export function named(xs: Array<Entry>) {
  xs[-1].save(); xs[2.5].save(); xs[4294967295].save(); xs[42].save()
}
export function alias(xs: Alias) {
  xs['-1'].save(); xs['2.5'].save(); xs['4294967295'].save(); xs[42].save()
}
export function independent(xs: readonly Entry[]) { xs[-1].save() }`,
    },
    ['ordinary', 'named', 'alias', 'independent'].map(
      (name) => 'Function:app.ts:' + name + ' -> Method:app.ts:Entry.save#0',
    ),
    (result) => {
      if (result.usedWorkerPool)
        assert.deepEqual(verifyArrayCalls(result), Array(4).fill('app.ts#1:21'));
    },
  );
});

it('uses assertion declarations before selecting a widened numeric key', async (t) => {
  const files = {
    'guards.ts': `export function zero(n: number): asserts n is 0 { if (n !== 0) throw 1; }
export function only(n: number): asserts n is 0;
export function only(n: number) { if (n !== 0) throw 1; }
export function log(n: number) {}`,
    'app.ts': `import { zero as check, only as selected, log } from './guards.js';
import * as guards from './guards.js';
class Entry { save() {} }
class Narrow extends Entry { override save() {} }
class Table { static [index: number]: Entry; static 0: Narrow; }
const key = +(0);
const typed: number = 0;
const other = -(-0);
class Cells { [index: number]: Entry; 0!: Narrow; }
function local(n: number): asserts n is 0 { if (n !== 0) throw 1; }
export function asserted() { local(key); return Table[key].save(); }
export function signed() { local(key); return Table[+key].save(); }
export function typedKey() { local(typed); return Table[typed].save(); }
export function imported() { check(other); return Table[other].save(); }
export function overloaded() { selected(key); return Table[key].save(); }
export function namespace() { guards.zero(key); return Table[key].save(); }
export function ordinary() { log(key); return Table[key].save(); }
export function independent() { check(other); return Table[key].save(); }
export function instance(c: Cells) { check(key); return c[key].save(); }
export function tuple(c: [Narrow, Entry]) { check(key); return c[key].save(); }
export function sequence() { log(key); check(key); log(key); return Table[key].save(); }`,
  };
  await assertCachedCalls(files, [
    'Function:app.ts:overloaded -> Function:guards.ts:only',
    ...['asserted', 'typedKey', 'signed'].map(
      (name) => 'Function:app.ts:' + name + ' -> Function:app.ts:local',
    ),
    ...['imported', 'namespace', 'independent', 'instance', 'tuple', 'sequence'].map(
      (name) => 'Function:app.ts:' + name + ' -> Function:guards.ts:zero',
    ),
    ...['ordinary', 'sequence'].map(
      (name) => 'Function:app.ts:' + name + ' -> Function:guards.ts:log',
    ),
    ...[
      'asserted',
      'typedKey',
      'imported',
      'overloaded',
      'namespace',
      'instance',
      'tuple',
      'sequence',
    ].map((name) => 'Function:app.ts:' + name + ' -> Method:app.ts:Narrow.save#0'),
    ...['ordinary', 'independent', 'signed'].map(
      (name) => 'Function:app.ts:' + name + ' -> Method:app.ts:Entry.save#0',
    ),
  ]);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-asserted-index-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, files);
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 24);
});

it('uses the written assertion on a typed arrow or alias before its implementation', async () => {
  await assertCachedCalls(
    {
      'main.ts': `class Entry { save() {} }
class Narrow extends Entry { override save() {} }
class Table { static [index: number]: Entry; static 0: Narrow; }
const key = +(0);
const inline: (n: number) => asserts n is 0 = (x) => { if (x !== 0) throw 1; };
export function annotated() { inline(key); return Table[key].save(); }
const plain: (n: number) => void = (x): asserts x is 0 => { if (x !== 0) throw 1; };
export function masked() { plain(key); return Table[key].save(); }
function log(n: number) {}
const copy: (n: number) => asserts n is 0 = log;
export function copied() { copy(key); return Table[key].save(); }`,
    },
    [
      'Function:main.ts:annotated -> Function:main.ts:inline',
      'Function:main.ts:annotated -> Method:main.ts:Narrow.save#0',
      'Function:main.ts:masked -> Function:main.ts:plain',
      'Function:main.ts:masked -> Method:main.ts:Entry.save#0',
      'Function:main.ts:copied -> Function:main.ts:log',
      'Function:main.ts:copied -> Method:main.ts:Narrow.save#0',
    ],
    ({ usedWorkerPool, graph, repoPath }) => {
      if (!usedWorkerPool) return;
      // The checker selects the written signature and the graph links to
      // its implementation. Both must select the same method declaration.
      const { CALLS } = compilerReport(repoPath);
      assert.deepEqual(
        CALLS.sites.map(({ start, end, target }) => [start, end, target]),
        [
          ['6:30', '6:41', 'main.ts#5:14'],
          ['6:50', '6:67', 'main.ts#2:29'],
          ['8:27', '8:37', 'main.ts#7:13'],
          ['8:46', '8:63', 'main.ts#1:14'],
          ['11:27', '11:36', 'main.ts#10:12'],
          ['11:45', '11:62', 'main.ts#2:29'],
        ],
      );
      assert.deepEqual(
        locatedCalls(graph)
          .map(({ start, end, caller, target }) => [start, end, caller, target])
          .sort(),
        [
          ['6:30', '6:41', 'main.ts#6:7', 'main.ts#5:46'],
          ['6:50', '6:67', 'main.ts#6:7', 'main.ts#2:29'],
          ['8:27', '8:37', 'main.ts#8:7', 'main.ts#7:35'],
          ['8:46', '8:63', 'main.ts#8:7', 'main.ts#1:14'],
          ['11:27', '11:36', 'main.ts#11:7', 'main.ts#9:0'],
          ['11:45', '11:62', 'main.ts#11:7', 'main.ts#2:29'],
        ].sort(),
      );
    },
  );
});

it('keeps preceding assertions from both blocks when an inner call uses the same key', async (t) => {
  const files = {
    'guards.ts': `export function zero(n: number): asserts n is 0 { if (n !== 0) throw 1; }
export function log(n: number) {}`,
    'app.ts': `import { zero as check, log } from './guards.js';
class Entry { save() {} }
class Narrow extends Entry { override save() {} }
class Table { static [index: number]: Entry; static 0: Narrow; }
const key = +(0);
export function inner() { log(key); { check(key); return Table[key].save(); } }
export function outer() { check(key); { log(key); return Table[key].save(); } }
export function later() { log(key); { log(key); return Table[key].save(); } check(key); }
export function both() { log(key); { check(key); return Table[key].save(); } log(key); }`,
  };
  await assertCachedCalls(files, [
    ...['inner', 'outer', 'later', 'both'].map(
      (name) => 'Function:app.ts:' + name + ' -> Function:guards.ts:log',
    ),
    ...['inner', 'outer', 'later', 'both'].map(
      (name) => 'Function:app.ts:' + name + ' -> Function:guards.ts:zero',
    ),
    ...['inner', 'outer', 'both'].map(
      (name) => 'Function:app.ts:' + name + ' -> Method:app.ts:Narrow.save#0',
    ),
    'Function:app.ts:later -> Method:app.ts:Entry.save#0',
  ]);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-key-guards-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, files);
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 14);
});

it('retains the guard on named parameter properties and widened numeric reads on replay', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-optional-index-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strict: true, noUncheckedIndexedAccess: true, types: [], noEmit: true },
      }),
      'app.ts': `class Item { run() {} }
interface Bag { [n: number]: Item; foo?: Item; bar: Item; "odd-key"?: Item }
class Row { [n: number]: Item; constructor(public item?: Item) {} }
export function missing(b: Bag) { b['foo'].run() }
export function guarded(b: Bag) { b['foo']?.run() }
export function present(b: Bag) { b['bar'].run() }
export function parameter(r: Row) { r['item'].run() }
export function checked(r: Row) { r['item']?.run() }
export function wide(xs: Item[]) { let i = 0; xs[i].run() }
export function wideSafe(xs: Item[]) { let i = 0; xs[i]?.run() }
export function slot(t: [Item]) { t[0].run() }
export function hashed(b: Bag) { b['odd-key']?.run() }
export function asserted(r: Row) { r['item']!.run() }
export function indirect(b: Bag) { const key = 'foo'; b[key]?.run() }
export function narrow(xs: [Item, Item]) { let i = 0; xs[i]?.run() }
export function unsafe(xs: [Item, Item]) { let i = 0; xs[i].run() }
export function copy(xs: [Item, Item], i: number) { const k=i; const row=xs[k]; row.run() }
export function safeCopy(xs: [Item, Item], i: number) { const k=i; const row=xs[k]; row?.run() }
export function safeLocal(xs: [Item, Item]) { let k=0; const row=xs[k]; row?.run() }
export function local(xs: [Item, Item]) { let k=0; const row=xs[k]; row.run() }`,
    },
    bundledParseWorker,
  );
  // TypeScript still selects the method at an unsafe read. Require a
  // diagnostic at exactly those six receivers and no graph edge for them.
  const calls = arrayCallSites(
    compilerReport(fixture.repo, [
      'app.ts:4:34 TS2532',
      'app.ts:7:36 TS2532',
      'app.ts:9:46 TS2532',
      'app.ts:16:54 TS2532',
      'app.ts:17:80 TS18048',
      'app.ts:20:68 TS18048',
    ]),
  );
  assert.equal(calls.length, 17);
  const expected = calls.filter(({ start }) =>
    [5, 6, 8, 10, 11, 12, 13, 14, 15, 18, 19].includes(Number(start.split(':')[0])),
  );
  assert.equal(expected.length, 11);
  for (const pass of ['cold', 'reuse'] as const) {
    const result = await fixture.run(pass);
    if (pass === 'reuse') {
      assert.equal(result.reparsedFileCount, 0);
      assert.equal(result.parseCacheHitFileCount, 1);
    }
    comparePublishedCalls(expected, locatedCalls(result.graph), []);
  }
});

it('retains the numeric domain of a copied parameter independently of later guards', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Entry { save() {} }
class Selected extends Entry { override save() {} }
class Rows { [n: number]: Entry; [0]!: Selected }
export function after(rows: Rows, index: number) {
  if (index === 0) { const key = index; return rows[key].save() }
  const key = index;
  return rows[key].save();
}
export function before(rows: Rows, index: number) {
  const key = index;
  if (index === 0) return rows[key].save();
  return rows[key].save();
}
export function tuple(rows: [Entry, Entry], index: number) {
  const key = index;
  return rows[key].save();
}
export function wide(rows: [Entry, Entry]) {
  let key = 0;
  const row = rows[key];
  return row.save();
}
export function captured(rows: [Entry, Entry], index: number) {
  const key = index;
  const row = rows[key];
  return row.save();
}`,
    },
    [
      'Function:app.ts:after -> Method:app.ts:Selected.save#0',
      ...['after', 'before', 'before', 'tuple', 'captured', 'wide'].map(
        (name) => 'Function:app.ts:' + name + ' -> Method:app.ts:Entry.save#0',
      ),
    ],
    (result) => {
      if (result.usedWorkerPool) assert.equal(verifyArrayCalls(result).length, 7);
    },
  );
});

it('keeps a widened numeric key in its domain and rejects known invalid tuple positions', async () => {
  const files = {
    'app.ts': `class Entry { save() {} }
class Other { save() {} }
export function valid(xs: [Entry]) { let i: number = 0; const row = xs[i]; row.save() }
export function copied(xs: [Entry]) { let i = 0; const k = i; i = 2; xs[k]?.save() }
export function indirect(xs: [Entry]) { const i = 0; let k = i; const row = xs[k]; row.save() }
export function assigned(xs: [Entry], i: number) { i = 0; xs[i].save() }
export function restored(xs: [Entry]) { let i = 2; i = 0; const row = xs[i]; row.save() }
export function broad(xs: [Entry, Other]) { let i = 0; xs[i].save() }
export function outside(xs: [Entry]) { let i: number = 1; xs[i].save() }
export function negative(xs: [Entry]) { let i = -1; xs[i].save() }
export function fractional(xs: [Entry]) { let i = 0.5; const row = xs[i]; row.save() }
export function stale(xs: [Entry], i: number) { i = 2; const row = xs[i]; row?.save() }
export function reassigned(xs: [Entry]) { let i = 0; i = 1; const k = i; xs[k]?.save() }
export function widened(xs: [Entry]) { const i = 1; let k = i; xs[k]?.save() }
export function asserted(xs: [Entry]) { const i = 2 as number; xs[i]?.save() }`,
  };
  await assertCachedCalls(
    files,
    ['valid', 'copied', 'indirect', 'assigned', 'restored'].map(
      (name) => 'Function:app.ts:' + name + ' -> Method:app.ts:Entry.save#0',
    ),
    ({ graph, repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      // The checker accepts all these number indexes. Only the first five
      // have one declared method and no evidence of an absent position.
      const calls = arrayCallSites(compilerReport(repoPath));
      assert.equal(calls.length, 13);
      const valid = calls.filter(({ start }) => Number(start.split(':')[0]) <= 7);
      assert.equal(valid.length, 5);
      comparePublishedCalls(valid, locatedCalls(graph), []);
    },
  );
});
