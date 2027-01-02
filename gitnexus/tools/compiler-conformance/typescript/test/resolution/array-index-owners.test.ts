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
import { compareProject, comparePublishedCalls, publishedPropertyAccess } from '../../check.mjs';
import { graphDeclaration } from '../../../gitnexus-report.mjs';
import { compareCodeUnits } from '../../../compare.mjs';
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

it('grouped and non-null member calls keep their field and result declarations', async () => {
  const service = `export class Item { save() {} }
class Wrong { save() {} }
export class Store {
  read?: (key: string) => Item[] = (): Wrong[] => [];
  plain: (key: string) => Item[] = () => [];
  static lookup?: (key: string) => Wrong[] = () => [];
  zero: () => Item[] = () => [];
  load?: (key: string) => Promise<Item> = async () => { throw 1; };
}
export class Child extends Store {}`;
  await assertCachedCalls(
    {
      'service.ts': service,
      'app.ts': `import { Store, Child } from './service.js';
class Item { save() {} }
export function checked(s: Store) { s.read!('a')[0].save() }
export function grouped(s: Store) { (s.read)?.('a')[0].save() }
export function nested(s: Child) { ((s.read!))('a')[0].save() }
export function after(s: Store) { (s.read)!('a')[0].save() }
export function guarded(s: Store) { if (s.read) (s.read)('a')[0].save() }
export function plain(s: Store) { (s.plain)('a')[0].save() }
export function lookup() { (Store.lookup)?.('a')[0].save() }
export async function load(s: Store) { (await s.load!('a')).save() }
export function saved(s: Store) { const x = (s.read)?.('a')[0]; x?.save() }
export function asserted(s: Store) { const x = s.read!('a')[0]; x.save() }
export function maybe(s: Store | undefined) { (s?.plain)?.('a')[0].save() }
export function narrowed(s: Store | undefined) { if (s) (s?.zero)()[0].save() }
export function whole(s: Store) { (s?.zero)()[0].save() }
export function optional(s: Store | undefined) { (s?.zero)?.()[0].save() }`,
    },
    [
      ...['checked', 'grouped', 'nested', 'after', 'guarded', 'saved', 'asserted'].flatMap(
        (name) => [
          'Function:app.ts:' + name + ' -> Method:service.ts:Store.read',
          'Function:app.ts:' + name + ' -> Method:service.ts:Item.save#0',
        ],
      ),
      'Function:app.ts:plain -> Method:service.ts:Store.plain',
      'Function:app.ts:plain -> Method:service.ts:Item.save#0',
      'Function:app.ts:lookup -> Method:service.ts:Store.lookup',
      'Function:app.ts:lookup -> Method:service.ts:Wrong.save#0',
      'Function:app.ts:load -> Method:service.ts:Store.load',
      'Function:app.ts:load -> Method:service.ts:Item.save#0',
      'Function:app.ts:maybe -> Method:service.ts:Store.plain',
      'Function:app.ts:maybe -> Method:service.ts:Item.save#0',
      ...['narrowed', 'whole', 'optional'].flatMap((name) => [
        'Function:app.ts:' + name + ' -> Method:service.ts:Store.zero',
        'Function:app.ts:' + name + ' -> Method:service.ts:Item.save#0',
      ]),
    ],
    (result) => {
      if (result.usedWorkerPool) assert.equal(verifyArrayCalls(result).length, 28);
    },
  );
  await assertCachedCalls(
    {
      'service.ts': service,
      'app.ts': `import { Store, Child } from './service.js';
class Item { save() {} }
export function bare(s: Store) { (s.read)('a')[0].save() }
export function wrong(s: Store) { s.read!(1)[0].save() }
export function unrelated(s: Store, t: Store) { if (s.read) (t.read)('a')[0].save() }
export function staticWrong() { (Store.lookup)?.(false)[0].save() }
export function replaced(s: Store) { delete s.read; (s.read)?.('a')[0].save() }
export function invalidCast(s: Store) {
  ((s.read as unknown) as (n: number) => Item[])(1)[0].save()
}
export async function awaitError(s: Store) { (await s.load!(1)).save() }
export async function awaitOptional(s: Store) { (await (s.load)?.(1))?.save() }
export function saved(s: Store) { const x = (s.read)?.(1)[0]; x?.save() }
export function asserted(s: Store) { const x = s.read!(true)[0]; x.save() }
export function receiver(s: Store | undefined) { (s?.plain)('a')[0].save() }
export function unrelatedGuard(s: Store | null | undefined) { if (s !== null) (s?.zero)()[0].save() }
export function broken(s?: Store) { (s?.zero)()[0].save() }`,
    },
    [],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { CALLS } = compilerReport(repoPath, [
        'app.ts:3:33 TS2722',
        'app.ts:4:42 TS2345',
        'app.ts:5:60 TS2722',
        'app.ts:6:49 TS2345',
        'app.ts:7:52 TS2349',
        'app.ts:11:60 TS2345',
        'app.ts:12:66 TS2345',
        'app.ts:13:55 TS2345',
        'app.ts:14:55 TS2345',
        'app.ts:15:49 TS2722',
        'app.ts:16:78 TS2722',
        'app.ts:17:36 TS2722',
      ]);
      // The cast supplies a different signature. It cannot identify the initializer.
      assert.equal(CALLS.sites.find((site) => site.end === '9:51')?.target, 'app.ts#9:26');
    },
  );
});

it('keeps alias properties and longer calls at the same start on worker and cache replay', async () => {
  await assertCachedCalls(
    {
      'model.ts': `import type { Admin } from './roles.js';
export type Context = { admin: Admin, other?: Admin };`,
      'roles.ts': `export class Admin { grant() { return true; } }`,
      'source.ts': `import type { Context } from './model.js';
class Admin { grant() { return false; } }
type Local = { admin: Admin };
export function member(ctx: Context) { return ctx.admin.grant(); }
export function read(ctx: Context) { return ctx.admin; }
export function many(list: Context[]) { return list[0].admin.grant(); }
export function entry(list: Context[], i: number) { return list[i].admin; }
export function local(ctx: Local) { return ctx.admin.grant(); }
export function set(ctx: Context, value: Context) { ctx.admin = value.admin; }
export function guarded(list: Context[]) { return list[0].other?.grant(); }`,
    },
    [
      'Function:source.ts:local -> Method:source.ts:Admin.grant#0',
      'Function:source.ts:guarded -> Method:roles.ts:Admin.grant#0',
      'Function:source.ts:many -> Method:roles.ts:Admin.grant#0',
      'Function:source.ts:member -> Method:roles.ts:Admin.grant#0',
    ],
    ({ graph, repoPath }) => {
      const report = compilerReport(repoPath, [], false, { propertyAccess: true });
      comparePublishedCalls(arrayCallSites(report), locatedCalls(graph), []);
      const expected = [];
      for (const { start, end, owner, target } of report.PROPERTY_READS.sites)
        expected.push([owner, target, 'read', start, end].join(' '));
      for (const { start, end, owner, target } of report.PROPERTY_WRITES.sites)
        expected.push([owner, target, 'write', start, end].join(' '));
      const actual = Array.from(graph.iterRelationshipsByType('ACCESSES'), (edge) => {
        const access = publishedPropertyAccess(edge);
        assert.ok(access);
        const owner = graphDeclaration(graph.getNode(edge.sourceId));
        const target = graphDeclaration(graph.getNode(edge.targetId));
        return [owner, target, access.kind, access.start, access.end].join(' ');
      });
      assert.equal(expected.length, 8);
      assert.deepEqual(actual.sort(compareCodeUnits), expected.sort(compareCodeUnits));
    },
  );
});

it('keeps alias reads off opaque array slots and unrelated callable fields', async () => {
  await assertCachedCalls(
    {
      'items.ts': `class Admin { grant() {} }
type Context = { admin: Admin, handle: () => boolean };
declare global { interface Array<T> { 0: any; 1: T } }
class Runner { handle = () => true; }
export function blocked(list: Context[]) { return list[0].admin.grant(); }
export function valid(list: Context[]) { return list[1].admin.grant(); }
export function opaque(ctx: Context) { return ctx.handle(); }
export function indexed(list: Context[]) { return list[1].handle(); }
export function direct(runner: Runner) { return runner.handle(); }`,
    },
    [
      'Function:items.ts:valid -> Method:items.ts:Admin.grant#0',
      'Function:items.ts:direct -> Method:items.ts:Runner.handle',
    ],
    ({ graph }) => {
      const accesses = Array.from(graph.iterRelationshipsByType('ACCESSES'), (edge) => edge.id);
      assert.deepEqual(accesses, [
        'rel:ACCESSES:Function:items.ts:valid->Property:items.ts:Context.admin:read:6:48:6:61',
      ]);
    },
  );
});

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

it('matches escaped identifiers in guards on optional tuple reads', async () => {
  await assertCachedCalls(
    {
      'app.ts': String.raw`class Item { run() {} }
class Other { run() {} }
type Items = [Item, Item?];
export function read(items: Items, i: number) { if (items[i]) items[\u0069].run() }
export function guard(items: Items, i: number) { if (items[\u{69}]) items[i].run() }
export function base(items: Items, i: number) { if (\u0069tems[i]) items[i].run() }
export function different(items: Items, i: number, j: number) { if (items[j]) items[\u0069].run() }
export function other(items: Items, xs: Items, i: number) { if (xs[i]) items[\u0069].run() }`,
    },
    ['base', 'guard', 'read'].map((name) => `Function:app.ts:${name} -> Method:app.ts:Item.run#0`),
  );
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

it('nullable index reads honor the current project without reparsing declarations', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-nullable-field-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = (strictNullChecks: boolean, exactOptionalPropertyTypes = false) =>
    JSON.stringify({
      compilerOptions: {
        strict: true,
        strictNullChecks,
        exactOptionalPropertyTypes,
        noEmit: true,
        target: 'ES2023',
        module: 'ESNext',
        types: [],
      },
    });
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': config(false),
      'models.ts': `class Target {read(){return 1}}
export interface Row {maybe?:Target|null; nullable:Target|null; absent:Target|undefined; normal: Target; plain?:Target; maybeUndefined?: Target|undefined}
export type Required<T> = {[K in keyof T]-?:T[K]};
export type Optional<T> = {[K in keyof T]+?:T[K]};
export type PrefixReq<T> = {[K in keyof T as \`pre\${Capitalize<string & K>}\`]-?:T[K]};
export type PrefixOpt<T> = {[K in keyof T as \`pre\${Capitalize<string & K>}\`]+?:T[K]};
export class ClassRow {maybe?:Target|null;maybeUndefined?:Target|undefined; plain?:Target; normal!:Target; nil!:Target|null}`,
      'app.ts': `import type {Row,Required,Optional,PrefixReq,PrefixOpt,ClassRow} from './models.js';
class Target { read(){return false} }
export function named(x:Row){return x['nullable']?.read()}
export function optional(x:Row){return x['maybe']?.read()}
export function alias(x:Required<Row>){return x['nullable']?.read()}
export function guard(x:Required<Row>){return x['maybe']?.read()}
export function remap(x:PrefixReq<Row>){return x['preMaybe']?.read()}
export function added(x:PrefixOpt<Row>){return x['preNormal']?.read()}
export function missing(x:Row){return x['nullable'].read()}
export function bare(x:Row){return x['maybe'].read()}
export function retained(x:Required<Row>){return x['nullable'].read()}
export function retainedOptional(x:Required<Row>){return x['maybe'].read()}
export function absent(x:Required<Row>){return x['absent'].read()}
export function explicit(x:Required<Row>){return x['maybeUndefined'].read()}
export function generated(x:PrefixReq<Row>){return x['preMaybeUndefined'].read()}
export function unguarded(x:PrefixOpt<Row>){return x['preNormal'].read()}
export function dot(x:Row){return x.nullable?.read()}
export function dotUnsafe(x:Row){return x.nullable.read()}
export function dotOptional(x:Row){return x.maybe?.read()}
export function dotUnchecked(x:Row){return x.maybe.read()}
export function directOptional(x:Optional<Row>){return x.normal.read()}
export function dotExplicit(x:Required<Row>){return x.maybeUndefined.read()}
export function dotGenerated(x:PrefixReq<Row>){return x.preMaybeUndefined.read()}
export function dotAddedUnchecked(x:PrefixOpt<Row>){return x.preNormal.read()}
export function dotAddedSafe(x:PrefixOpt<Row>){return x.preNormal?.read()}
export function saved(x:PrefixOpt<Row>){
  const a=x.preNormal
  a?.read()
  if(a!==undefined) a.read()
  if(a!==null) a.read()
  return a.read()
}
export function selected(x:Row){
  if(x.maybe!==null){
    const a=x.maybe
    if(a!==undefined) a.read()
    return a.read()
  }
}
export function exact(x:PrefixReq<Row>){
  const a=x.preMaybeUndefined
  a?.read()
  return a.read()
}
export function both(x:Optional<Row>){
  const a=x.nullable
  if(a!=null) a.read()
  if(a!==null) a.read()
  if(a!==undefined) a.read()
  return a.read()
}
export function guarded(x:Row){if(x.plain){const a=x.plain;return a.read()}}
export function after(x:Row){if(!x.nullable)return;const a=x.nullable;return a.read()}
export function shadow(x:Row,y:Row){if(x.nullable){const a=y.nullable;return a.read()}}
export function stale(x:Row,y:Row){if(x.nullable){x.nullable=y.nullable;const a=x.nullable;return a.read()}}
export function savedClass(x:ClassRow){
  const a=x.maybe
  a?.read()
  if(a!==null) a.read()
  return a.read()
}
export function requiredClass(x:Required<ClassRow>){
  const a=x.maybeUndefined
  a?.read()
  return a.read()
}
export function root(x:PrefixReq<ClassRow>|undefined){return x.preNormal.read()}
export function rootKey(x:PrefixReq<ClassRow>|null){return x['preNormal'].read()}
export function rootLeft(x:null|PrefixReq<ClassRow>){return x.preNormal.read()}
export function partial(x:PrefixOpt<ClassRow>){if(x.prePlain!==null)return x.prePlain.read()}
export function other(x:PrefixReq<ClassRow>){if(x.preNil!==undefined)return x.preNil.read()}
export function checkedKey(x:PrefixOpt<ClassRow>){if(x['prePlain']!==null)return x['prePlain'].read()}
export function saveRoot(x?:PrefixReq<ClassRow>){const a=x.preNormal;return a.read()}`,
    },
    bundledParseWorker,
  );
  const all = arrayCallSites(compilerReport(fixture.repo));
  assert.equal(all.length, 51);
  assert.ok(all.every((call) => call.target === 'models.ts#1:14'));
  comparePublishedCalls(all, locatedCalls((await fixture.run('cold')).graph), []);
  const diagnosticsFor = (exact = false) => [
    'app.ts:9:38 TS2531',
    'app.ts:10:35 TS2533',
    'app.ts:11:49 TS2531',
    'app.ts:12:57 TS2531',
    'app.ts:13:47 TS2532',
    ...(exact ? ['app.ts:14:49 TS2532', 'app.ts:15:51 TS2532'] : []),
    'app.ts:16:51 TS2532',
    'app.ts:18:40 TS18047',
    'app.ts:20:43 TS18049',
    'app.ts:21:55 TS18048',
    ...(exact ? ['app.ts:22:52 TS18048', 'app.ts:23:54 TS18048'] : []),
    'app.ts:24:59 TS18048',
    'app.ts:30:15 TS18048',
    'app.ts:31:9 TS18048',
    'app.ts:37:11 TS18048',
    ...(exact ? ['app.ts:43:9 TS18048'] : []),
    'app.ts:48:15 TS18048',
    'app.ts:49:20 TS18047',
    'app.ts:50:9 TS18049',
    'app.ts:54:77 TS18047',
    'app.ts:55:98 TS18047',
    'app.ts:59:15 TS18048',
    'app.ts:60:9 TS18049',
    ...(exact ? ['app.ts:65:9 TS18048'] : []),
    'app.ts:67:61 TS18048',
    'app.ts:68:59 TS18047',
    'app.ts:69:60 TS18047',
    'app.ts:70:75 TS18048',
    'app.ts:71:76 TS18047',
    'app.ts:72:81 TS2532',
    'app.ts:73:57 TS18048',
  ];
  for (const [options, diagnostics, size] of [
    [config(true), diagnosticsFor(), 24],
    [config(true, true), diagnosticsFor(true), 18],
    [config(false), [], 51],
  ] as const) {
    fs.writeFileSync(path.join(fixture.repo, 'tsconfig.json'), options);
    // A diagnostic does not stop the compiler from returning a method
    // signature. Each line contains one access, so exclude exactly those
    // invalid reads from the graph and check every other caller span.
    const rejected = new Set(diagnostics.map((d) => d.split(':')[1]));
    const checked = arrayCallSites(compilerReport(fixture.repo, [...diagnostics]));
    assert.deepEqual(checked, all);
    const valid = checked.filter(({ start }) => !rejected.has(start.split(':')[0]));
    assert.equal(valid.length, size);
    const replay = await fixture.run('reuse');
    assert.equal(replay.reparsedFileCount, 0);
    assert.equal(replay.parseCacheHitFileCount, 2);
    comparePublishedCalls(valid, locatedCalls(replay.graph), []);
    comparePublishedCalls(valid, locatedCalls((await fixture.run('cold')).graph), []);
  }
});

it('checks cleared fields under the call site null mode after cache replay', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-cleared-fields-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = (strictNullChecks: boolean, exactOptionalPropertyTypes = false) => {
    const compilerOptions = {
      strict: true,
      strictNullChecks,
      exactOptionalPropertyTypes,
      noEmit: true,
      target: 'ES2023',
      module: 'ESNext',
      types: [],
    };
    return JSON.stringify({ compilerOptions });
  };
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': config(false),
      'bare.ts': `import type { Row } from './models.js'
export function required(x:Row){delete x.optional;return x.optional.read()}
export function normal(x:Row){delete x.optional;return x.value.read()}`,
      'models.ts': `export class Base {read(){return 1}}
export class Child extends Base {override read(){return 2}}
export interface Row {field?:Base|undefined; nullable?:Base|null; value:Base; optional?: Base}
export type Pair = {field?:Base|undefined}
export class Store {field?:Base|undefined}
export class Accessor {get field():Base{throw 1} set field(x:Base|undefined){}}
export class Maybe {get field():Base|undefined{throw 1} set field(x:Base|null|undefined){}}
export class Nullable {get field():Base|null{throw 1} set field(x:Base|null|undefined){}}`,
      'app.ts': `import {Base, Child as Narrow, Row, Pair, Store, Accessor, Maybe, Nullable} from './models.js'
export function direct(x:Row){delete x.optional;return x.optional?.read()}
export function required(x:Row){delete x.optional;return x.optional.read()}
export function narrow(x:Row){if(x.optional instanceof Narrow){delete x.optional;return x.optional?.read()}}
export function ordered(x:Row){if(x.field instanceof Narrow){x.field=undefined;return x.field?.read()}}
export function stored(x:Store){if(x.field instanceof Narrow){delete x.field;return x.field?.read()}}
export function nil(x:Store){x.field=undefined;return x.field?.read()}
export function empty(x:Pair){x.field=undefined;return x.field?.read()}
export function literal(x:Row){x['field']=undefined;return x.field?.read()}
export function nullable(x:Row){x.nullable=null;return x.nullable?.read()}
export function voided(x:Row){x.field=void 0;return x.field?.read()}
export function getter(x:Accessor){x.field=undefined;return x.field.read()}
export function optionalGetter(x:Accessor){x.field=undefined;return x.field?.read()}
export function maybeSetter(x:Maybe){x.field=undefined;return x.field?.read()}
export function other(x:Row){delete x.optional;return x.value.read()}
export function separate(x:Row,y:Row){delete y.optional;return x.optional?.read()}
export function untouched(x:Row,y:Row){if(x.optional instanceof Narrow){delete y.optional;return x.optional.read()}}
export function defined(x:Row,b:Base){x.optional=b;return x.optional.read()}
export function reset(x:Row,b:Base){delete x.optional;x.optional=b;return x.optional.read()}
export function ordinary(x:Row){return x.optional?.read()}
export function shadow(x:Row,undefined:Base){x.optional=undefined;return x.optional.read()}
export function asserted(x:Row){x.field=undefined;return x.field!.read()}
export function bracket(x:Row){delete x['optional'];return x.optional?.read()}
export function repeated(x:Row){if(x.optional instanceof Narrow){x.optional.read();delete x.optional;return x.optional?.read()}}
export function delayed(x:Row){if(x.optional instanceof Narrow){delete x.optional;const marker=1;return x.optional?.read()}}
export function deferred(x:Row){if(x.optional instanceof Narrow){function later(){delete x.optional}return x.optional.read()}}
export function separateScope(x:Row,y:Row){if(x.optional instanceof Narrow){{const x=y;delete x.optional}return x.optional.read()}}
export function branch(x:Row,c:boolean){if(c){delete x.optional;return x.optional?.read()}return x.optional?.read()}
export function conditional(x:Row,c:boolean){if(c)x.optional=undefined;return x.optional?.read()}
export function maybeNull(x:Maybe){x.field=null;return x.field?.read()}
export function nullableUndefined(x:Nullable){x.field=undefined;return x.field?.read()}
export function nullableNull(x:Nullable){x.field=null;return x.field?.read()}
export function computed(x:Row){if(x.field instanceof Narrow){delete x['field'];return x.field?.read()}}
export function grouped(x:Row){if(x.field instanceof Narrow){delete (x.field);return x.field?.read()}}
export function partial(x:Row){if(x.field instanceof Narrow){delete x?.field;return x.field?.read()}}
export function unrelated(x:Row){if(x.field instanceof Narrow){delete x?.optional;return x.field.read()}}
export function literalWrite(x:Row,b:Base){if(x.field instanceof Narrow){x['field']=b;return x.field?.read()}}`,
      'branch.ts': `import {Base, Child as Narrow, Row, Pair, Store, Accessor, Maybe, Nullable} from './models.js'
class Child extends Base {override read(){return 77}}
interface Plain {field:Base|null}
export function assigned(x:Row,c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?.read()}}
export function removed(x:Row,c:boolean){if(x.optional instanceof Narrow){if(c)delete x.optional;return x.optional?.read()}}
export function optional(x:Row,c:boolean){if(x.field instanceof Narrow){if(!c)delete x?.field;return x.field?.read()}}
export function computed(x:Row,c:boolean){if(x.field instanceof Narrow){if(c)x['field']=undefined;return x.field?.read()}}
export function nullable(x:Row,c:boolean){if(x.nullable instanceof Narrow){if(c)x.nullable=null;return x.nullable?.read()}}
export function logged(x:Maybe,c:boolean){if(x.field instanceof Narrow){if(c)x.field=null;return x.field?.read()}}
export function other(x:Nullable,c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?.read()}}
export function setter(x:Accessor,c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?.read()}}
export function readable(x:Maybe,c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?.read()}}
export function stored(x:Store,c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?.read()}}
export function typed(x:Pair,c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?.read()}}
export function local(x:Row,c:boolean){if(x.field instanceof Child){if(c)x.field=undefined;return x.field?.read()}}
export function shadow(x:Row,c:boolean,undefined:Base){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?.read()}}
export function separate(x:Row,c:boolean,y:Row){if(x.field instanceof Narrow){if(c)y.field=undefined;return x.field?.read()}}
export function sibling(x:Row,c:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=b;else delete x.field;return x.field?.read()}}
export function later(x:Row,c:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=undefined;x.field=b;return x.field?.read()}}
export function repeated(x:Row,c:boolean){if(x.field instanceof Narrow){x.field.read();if(c)x.field=undefined;x.field?.read();return x.field?.read()}}
export function inactive(x:Row){if(x.field instanceof Narrow){if(false)x.field=undefined;return x.field?.read()}}
export function forced(x:Row){if(x.field instanceof Narrow){if(true)x.field=undefined;return x.field?.read()}}
export function ends(x:Row,c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;else return;return x.field?.read()}}
export function required(x:Plain,c:boolean){if(x.field instanceof Narrow){if(c)x.field=null;return x.field?.read()}}
export function clear(x:Plain){if(x.field instanceof Narrow){x.field=null;return x.field?.read()}}
export function rewritten(x:Row,c:boolean,b:Base){if(x.field instanceof Narrow){if(c){x.field=undefined;x.field=b};return x.field?.read()}}
export function normal(x:Row,c:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=b;return x.field?.read()}}
export function voided(x:Row,c:boolean){if(x.field instanceof Narrow){if(c)x.field=void 0;return x.field?.read()}}
export function switched(x:Row,c:boolean){if(x.field instanceof Narrow){if(!c){}else x.field=undefined;return x.field?.read()}}
export function crossed(x:Row,c:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=undefined;else x.field=b;return x.field?.read()}}
export function retained(x:Row,c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;if(x.field instanceof Base)return x.field?.read();return 0}}
export function tested(x:Row,c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;if(x.field instanceof Narrow)return x.field?.read();return 0}}
class Decoy extends Base {override read(){return 3}}
class Dual {static get field():Decoy{throw 1}get field():Base|undefined{throw 1}set field(v:Base|undefined){}}
class Reverse {get field():Base|undefined{throw 1}set field(v:Base|undefined){}static get field():Decoy{throw 1}}
export function staticFirst(x:Dual,c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?.read()}}
export function instanceFirst(x:Reverse,c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?.read()}}
export function direct(x:Maybe){if(x.field instanceof Narrow)return x.field?.read()}
export function returned(x:Row,c:boolean,d:boolean,b:Base){if(x.field instanceof Narrow){if(c){x.field=b;return}if(d){x.field=b;return};return x.field?.read()}}
export function twice(x:Row,c:boolean,d:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;if(d)x.field=undefined;return x.field?.read()}}
export function diff(x:Row,c:boolean,d:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;if(d)delete x.field;return x.field?.read()}}
export function terminate(x:Row,c:boolean,d:boolean,b:Base){if(x.field instanceof Narrow){if(c){x.field=b;return}if(d)x.field=undefined;return x.field?.read()}}
export function lastTerm(x:Row,c:boolean,d:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=undefined;if(d){x.field=b;return};return x.field?.read()}}
export function guarded(x:Row,c:boolean,d:boolean,b:Base){if(x.field instanceof Narrow){if(c){x.field=b;return}x.field.read();if(d)x.field=undefined;return x.field?.read()}}
export function mixedArms(x:Row,c:boolean,d:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=undefined;if(d)x.field=b;return x.field?.read()}}
export function newRoot(x:Row,y:Row,c:boolean,d:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;if(d)x=y;return x.field?.read()}}
export function changedRead(x:Row,c:boolean,d:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=undefined;if(d){x.field?.read();x.field=b};return x.field?.read()}}
export function repeatLast(x:Row,c:boolean,d:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;if(d)x.field=undefined;if(c)x.field=undefined;return x.field?.read()}}
export function intermediate(x:Row,c:boolean,d:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;x.field?.read();if(d)x.field=undefined;return x.field?.read()}}
export function earlyRead(x:Row,c:boolean,d:boolean,b:Base){if(x.field instanceof Narrow){if(c){x.field=b;return}if(d){x.field.read();x.field=b};return x.field?.read()}}
export function retTrue(x:Row,c:boolean,b:Base){if(x.field instanceof Narrow){if(c){x.field=b;return}if(true)x.field=undefined;return x.field?.read()}}
export function after(x:Row,c:boolean,b:Base){if(x.field instanceof Narrow){if(c){x.field=b;x.field=undefined};return x.field?.read()}}
export function afterOther(x:Row,y:Row,c:boolean,b:Base){if(x.field instanceof Narrow){if(c){y.field=b;x.field=undefined};return x.field?.read()}}
export function afterComment(x:Row,c:boolean){if(x.field instanceof Narrow){if(c){/* check */ x.field=undefined};return x.field?.read()}}
export function afterEnd(x:Row,c:boolean,b:Base){if(x.field instanceof Narrow){if(c){x.field=b;x.field=undefined;return};return x.field?.read()}}
export function before(x:Row,c:boolean,b:Base){if(x.field instanceof Narrow){if(c){x.field=undefined;x.field=b};return x.field?.read()}}
export function either(x:Row,c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;else delete x.field;return x.field?.read()}}
export function eitherGroup(x:Row,c:boolean){if(x.field instanceof Narrow){if(c){x.field=undefined}else{delete x.field};return x.field?.read()}}
export function fills(x:Row,c:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=undefined;else x.field=b;return x.field?.read()}}
export function fillsRev(x:Row,c:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=b;else x.field=undefined;return x.field?.read()}}
export function otherTerm(x:Row,c:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=undefined;else{x.field=b;return};return x.field?.read()}}
export function termOther(x:Row,c:boolean,b:Base){if(x.field instanceof Narrow){if(c){x.field=b;return}else x.field=undefined;return x.field?.read()}}
export function bothThen(x:Row,c:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=undefined;else delete x.field;x.field=b;return x.field?.read()}}
export function bothInside(x:Row,c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;else {x.field?.read();delete x.field};return x.field?.read()}}
export function bothAlias(x:Row,y:Row,c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;else {const x=y;delete x.field};return x.field?.read()}}
export function bothChange(x:Row,c:boolean,b:Base){if(x.field instanceof Narrow){if(c){x.field=undefined;x.field=b}else delete x.field;return x.field?.read()}}
export function constPositive(x:Row,b:Base){if(x.field instanceof Narrow){if(true)x.field=undefined;else x.field=b;return x.field?.read()}}
export function constNegative(x:Row,b:Base){if(x.field instanceof Narrow){if(false)x.field=b;else x.field=undefined;return x.field?.read()}}
export function constKnown(x:Row,b:Base){if(x.field instanceof Narrow){if(true)x.field=b;else x.field=undefined;return x.field?.read()}}
export function constChanged(x:Row,b:Base){if(x.field instanceof Narrow){if(false)x.field=undefined;else x.field=b;return x.field?.read()}}`,
    },
    bundledParseWorker,
  );
  const loose = arrayCallSites(compilerReport(fixture.repo));
  assert.equal(loose.length, 111);
  assert.equal(loose.filter((site) => site.file !== 'branch.ts').length, 40);
  comparePublishedCalls(loose, locatedCalls((await fixture.run('cold')).graph), []);
  const rejected = [
    'app.ts:2:67 TS2339',
    'app.ts:3:57 TS18048',
    'app.ts:4:100 TS2339',
    'app.ts:5:95 TS2339',
    'app.ts:6:93 TS2339',
    'app.ts:7:63 TS2339',
    'app.ts:8:64 TS2339',
    'app.ts:9:68 TS2339',
    'app.ts:10:67 TS2339',
    'app.ts:11:61 TS2339',
    'app.ts:14:71 TS2339',
    'app.ts:24:120 TS2339',
    'app.ts:25:116 TS2339',
    'app.ts:28:83 TS2339',
  ];
  const nullable = ['app.ts:32:70 TS2339', 'app.ts:35:93 TS2339'];
  const plain = 'bare.ts:2:57 TS18048';
  const determined = [
    'branch.ts:22:102 TS2339',
    'branch.ts:23:119 TS2339',
    'branch.ts:25:90 TS2339',
    'branch.ts:51:143 TS2339',
    'branch.ts:57:129 TS2339',
    'branch.ts:58:136 TS2339',
    'branch.ts:61:142 TS2339',
    'branch.ts:62:142 TS2339',
    'branch.ts:64:151 TS2339',
    'branch.ts:67:131 TS2339',
    'branch.ts:68:132 TS2339',
  ];
  for (const [project, diagnostics, count] of [
    [config(true), [...rejected, ...nullable, plain, ...determined], 83],
    [
      config(true, true),
      [...rejected, 'app.ts:29:50 TS2412', ...nullable, plain, ...determined],
      83,
    ],
    [config(false), [], 111],
  ] as const) {
    fs.writeFileSync(path.join(fixture.repo, 'tsconfig.json'), project);
    const calls = arrayCallSites(compilerReport(fixture.repo, [...diagnostics]));
    assert.equal(calls.length, count);
    assert.equal(
      calls.filter((site) => site.file !== 'branch.ts').length,
      diagnostics.length ? 23 : 40,
    );
    if (!diagnostics.length) assert.deepEqual(calls, loose);
    const replay = await fixture.run('reuse');
    assert.equal(replay.reparsedFileCount, 0);
    assert.equal(replay.parseCacheHitFileCount, 4);
    comparePublishedCalls(calls, locatedCalls(replay.graph), []);
    comparePublishedCalls(calls, locatedCalls((await fixture.run('cold')).graph), []);
  }
});

function fieldNullMode(mode: 'loose' | 'strict' | 'exact', checkJs = false) {
  return JSON.stringify({
    compilerOptions: {
      strict: true,
      ...(checkJs && { allowJs: true, checkJs }),
      strictNullChecks: mode !== 'loose',
      exactOptionalPropertyTypes: mode === 'exact',
      noEmit: true,
      target: 'ES2023',
      module: 'ESNext',
      types: [],
    },
  });
}

it('snapshots nullable fields at a saved read before later writes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-saved-field-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': fieldNullMode('strict', true),
      'model.ts': `export class Base {read(){return 1}}
export class Child extends Base {override read(){return 2}}
export type Entry = {field?:Base|undefined|null;other?:Base}
export class Leaf extends Child {override read(){return 7}}`,
      'app.ts': `import { Base, Child as Narrow, Entry, Leaf } from './model.js'
class Child extends Base {override read(){return 4}}

export function plain(x:Entry,z:Entry,b:Base,c:boolean){const y=x.field;return y?.read()}
export function inferred(x:Entry,z:Entry,b:Base,c:boolean){const y=x.field;if(y)return y.read()}
export function entered(x:Entry,z:Entry,b:Base,c:boolean){if(x.field instanceof Narrow){const y=x.field;return y.read()}}
export function removed(x:Entry,z:Entry,b:Base,c:boolean){delete x.field;const y=x.field;return y?.read()}
export function none(x:Entry,z:Entry,b:Base,c:boolean){x.field=undefined;const y=x.field;return y?.read()}
export function nil(x:Entry,z:Entry,b:Base,c:boolean){x.field=null;const y=x.field;return y?.read()}
export function quoted(x:Entry,z:Entry,b:Base,c:boolean){x["field"]=undefined;const y=x.field;return y?.read()}
export function optional(x:Entry,z:Entry,b:Base,c:boolean){x.field=undefined;const y=x?.field;return y?.read()}
export function conditional(x:Entry,z:Entry,b:Base,c:boolean){if(c)x.field=undefined;const y=x.field;return y?.read()}
export function joined(x:Entry,z:Entry,b:Base,c:boolean){if(c)x.field=undefined;else delete x.field;const y=x.field;return y?.read()}
export function mixed(x:Entry,z:Entry,b:Base,c:boolean){if(c)x.field=null;else delete x.field;const y=x.field;return y?.read()}
export function after(x:Entry,z:Entry,b:Base,c:boolean){const y=x.field;x.field=undefined;return y?.read()}
export function independent(x:Entry,z:Entry,b:Base,c:boolean){x.field=undefined;const y=z.field;return y?.read()}
export function other(x:Entry,z:Entry,b:Base,c:boolean){x.field=undefined;const y=x.other;return y?.read()}
export function restored(x:Entry,z:Entry,b:Base,c:boolean){x.field=undefined;x.field=b;const y=x.field;return y?.read()}
export function gap(x:Entry,z:Entry,b:Base,c:boolean){x.field=undefined;b.read();const y=x.field;return y?.read()}
export function immediate(x:Entry,z:Entry,b:Base,c:boolean){(()=>{x.field=undefined})();const y=x.field;return y?.read()}
export function saved(x:Entry,z:Entry,b:Base,c:boolean){x.field=undefined;const a=x.field,b1=z.field;return a?.read()}
export function lexical(x:Entry,z:Entry,b:Base,c:boolean){x.field=undefined;{const x=z;const y=x.field;return y?.read()}}
export function deferred(x:Entry,z:Entry,b:Base,c:boolean){const f=()=>{x.field=undefined};const y=x.field;return y?.read()}
export function afterCopy(x:Entry,z:Entry,b:Base,c:boolean){x.field=undefined;const y=x.field;x.field=b;return y?.read()}
export function guardedCopy(x:Entry,z:Entry,b:Base,c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;const y=x.field;return y?.read()}}
export function guardedOpposite(x:Entry,z:Entry,b:Base,c:boolean){if(x.field instanceof Narrow){if(c)x.field=null;const y=x.field;if(y)return y.read()}}
export function savedEarly(x:Entry,z:Entry,b:Base,c:boolean){if(x.field instanceof Narrow){const y=x.field;if(c)x.field=undefined;return y?.read()}}
export function savedTyped(x:Entry,z:Entry,b:Base,c:boolean){if(x.field instanceof Narrow){const y=x.field;return y?.read()}}
export function replacement(x:Entry,z:Entry,b:Base,c:boolean){if(x.field instanceof Narrow){x.field=b;const y=x.field;return y?.read()}}
export function sibling(x:Entry,z:Entry,b:Base,c:boolean){if(z.field instanceof Narrow){const y=x.field;return y?.read()}}
export function shadowed(x:Entry,z:Entry,b:Base,c:boolean){if(x.field instanceof Narrow){const x=z;const y=x.field;return y?.read()}}
export function checked(x:Entry){if(x.field instanceof Narrow){const y=x.field;x.field=undefined;return y.read()}}
export function copied(x:Entry){if(x.field instanceof Narrow){const y=x.field;{class Narrow extends Base{override read(){return 9}}return y?.read()}}}
export function nested(x:Entry,c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;if(x.field instanceof Narrow){const y=x.field;return y?.read()}}}
export function second(x:Entry,c:boolean){if(x.field instanceof Narrow){if(c)x.field=null;if(x.field instanceof Leaf){const y=x.field;return y?.read()}}}
export function local(x:Entry,c:boolean){class Narrow extends Base{override read(){return 8}}if(x.field instanceof Narrow){const y=x.field;return y.read()}}
export function opposite(x:Entry,c:boolean){if(!(x.field instanceof Narrow)){const y=x.field;return y?.read()}}
export function logical(x:Entry,c:boolean){if(x.field instanceof Narrow&&c){const y=x.field;return y?.read()}}
export function localLet(x:Entry){if(x.field instanceof Narrow){let y=x.field;return y?.read()}}
export function directLet(x:Entry){if(x.field instanceof Narrow){let y=x.field;return y.read()}}
export function clearedLet(x:Entry){x.field=undefined;let y=x.field;return y?.read()}
export function beforeCall(x:Entry,b:Base){if(x.field instanceof Narrow){b.read();const y=x.field;return y?.read()}}
export function later(x:Entry){if(x.field instanceof Narrow){const y=x.field;y.read();x.field=undefined;return y.read()}}`,
      'usage.js': `import { Base, Child as Narrow } from './model.js'
/** @typedef {{field?:Base|undefined|null}} Entry */
/** @param {Entry} x */
export function entered(x){if(x.field instanceof Narrow){const y=x.field;x.field=undefined;return y.read()}}
/** @param {Entry} x @param {boolean} c */
export function guarded(x,c){if(x.field instanceof Narrow){if(c)x.field=undefined;const y=x.field;return y?.read()}}
/** @param {Entry} x */
export function removed(x){delete x.field;const y=x.field;return y?.read()}
/** @param {Entry} x */
export function cleared(x){x.field=null;const y=x.field;return y?.read()}
/** @param {Entry} x */
export function before(x){const y=x.field;delete x.field;return y?.read()}`,
    },
    bundledParseWorker,
  );
  const cleared = [
    'app.ts:7:99 TS2339',
    'app.ts:8:99 TS2339',
    'app.ts:9:93 TS2339',
    'app.ts:10:104 TS2339',
    'app.ts:11:104 TS2339',
    'app.ts:13:126 TS2339',
    'app.ts:14:120 TS2339',
    'app.ts:19:107 TS2339',
    'app.ts:20:114 TS2339',
    'app.ts:21:111 TS2339',
    'app.ts:24:114 TS2339',
    'app.ts:41:78 TS2339',
    'usage.js:8:68 TS2339',
    'usage.js:10:66 TS2339',
  ];
  const strict = arrayCallSites(compilerReport(fixture.repo, cleared));
  assert.equal(strict.length, 35);
  assert.equal(strict.filter((site) => site.target === 'model.ts#2:33').length, 16);
  assert.equal(strict.filter((site) => site.file === 'usage.js').length, 3);
  assert.equal(strict.filter((site) => site.target === 'model.ts#4:33').length, 1);
  assert.equal(strict.filter((site) => site.target === 'app.ts#36:67').length, 1);
  comparePublishedCalls(strict, locatedCalls((await fixture.run('cold')).graph), []);
  for (const mode of ['loose', 'exact'] as const) {
    fs.writeFileSync(path.join(fixture.repo, 'tsconfig.json'), fieldNullMode(mode, true));
    const calls = arrayCallSites(compilerReport(fixture.repo, mode === 'loose' ? [] : cleared));
    if (mode === 'exact') assert.deepEqual(calls, strict);
    else {
      assert.equal(calls.length, 49);
      assert.equal(calls.filter((site) => site.target === 'model.ts#2:33').length, 13);
      assert.equal(calls.filter((site) => site.file === 'usage.js').length, 5);
    }
    const replay = await fixture.run('reuse');
    assert.equal(replay.reparsedFileCount, 0);
    assert.equal(replay.parseCacheHitFileCount, 3);
    comparePublishedCalls(calls, locatedCalls(replay.graph), []);
    comparePublishedCalls(calls, locatedCalls((await fixture.run('cold')).graph), []);
  }
});

it('rechecks guarded field reads after a conditional clear under each null mode', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-guarded-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': fieldNullMode('loose'),
      'models.ts': `export class Base {read(){return 1}}
export class Child extends Base {override read(){return 2}}
export interface Row {field?:Base|undefined|null;other?:Base}`,
      'app.ts': `import {Base, Child as Narrow, Row} from './models.js'
class Child extends Base {override read(){return 3}}
export function nested(x:Row,c:boolean,d:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=undefined;if(x.field)return x.field.read()}}
export function condition(x:Row,c:boolean,d:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field&&x.field.read()}}
export function alternate(x:Row,c:boolean,d:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?x.field.read():0}}
export function negative(x:Row,c:boolean,d:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=undefined;if(!x.field)return;return x.field.read()}}
export function optional(x:Row,c:boolean,d:boolean,b:Base){if(x.field instanceof Narrow){if(c)delete x.field;if(x.field!==undefined)return x.field.read()}}
export function nil(x:Row,c:boolean,d:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=null;if(x.field!==null)return x.field.read()}}
export function nullable(x:Row,c:boolean,d:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=null;if(x.field!=null)return x.field.read()}}
export function opposite(x:Row,c:boolean,d:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=undefined;if(d)x.field=b;else if(x.field)return x.field.read()}}
export function double(x:Row,c:boolean,d:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=undefined;if(d)x.field=undefined;if(x.field)return x.field.read()}}
export function assigned(x:Row,c:boolean,d:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=undefined;x.field=b;if(x.field)return x.field.read()}}
export function different(x:Row,c:boolean,d:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=b;if(x.field)return x.field.read()}}
export function direct(x:Row,c:boolean,d:boolean,b:Base){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?.read()}}`,
    },
    bundledParseWorker,
  );
  const loose = arrayCallSites(compilerReport(fixture.repo));
  assert.equal(loose.length, 12);
  assert.ok(loose.every((site) => site.target === 'models.ts#1:19'));
  comparePublishedCalls(loose, locatedCalls((await fixture.run('cold')).graph), []);
  for (const mode of ['strict', 'exact', 'loose'] as const) {
    fs.writeFileSync(path.join(fixture.repo, 'tsconfig.json'), fieldNullMode(mode));
    const calls = arrayCallSites(compilerReport(fixture.repo));
    assert.equal(calls.length, 12);
    if (mode === 'loose') assert.deepEqual(calls, loose);
    else assert.equal(calls.filter((site) => site.target === 'models.ts#2:33').length, 10);
    const replay = await fixture.run('reuse');
    assert.equal(replay.reparsedFileCount, 0);
    assert.equal(replay.parseCacheHitFileCount, 2);
    comparePublishedCalls(calls, locatedCalls(replay.graph), []);
    comparePublishedCalls(calls, locatedCalls((await fixture.run('cold')).graph), []);
  }
});

it('preserves earlier clears across calls and both continuing branches', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-prior-clear-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': fieldNullMode('strict'),
      'models.ts': `export class Base {read(){return 1}}
export class Child extends Base {override read(){return 2}}
export interface Row {field?:Base|undefined|null;other?:Base}`,
      'app.ts': `import {Base,Row} from './models.js'
export function twice(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;x.field?.read();return x.field?.read()}
export function logged(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;b.read();return x.field?.read()}
export function joined(x:Row,y:Row,b:Base,c:boolean){if(c)x.field=undefined;else x.field=undefined;return x.field?.read()}
export function braces(x:Row,y:Row,b:Base,c:boolean){if(c){x.field=undefined}else{delete x.field}return x.field?.read()}
export function deleted(x:Row,y:Row,b:Base,c:boolean){delete x.field;b.read();return x.field?.read()}
export function nulled(x:Row,y:Row,b:Base,c:boolean){x.field=null;b.read();return x.field?.read()}
export function bothNil(x:Row,y:Row,b:Base,c:boolean){if(c)x.field=null;else x.field=null;return x.field?.read()}
export function prior(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;const z=1;b.read();return x.field?.read()}
export function later(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;b.read();const z=2;return x.field?.read()}
export function shadow(x:Row,y:Row,b:Base,c:boolean){if(c)x.field=undefined;else{const x=y;x.field=undefined}return x.field?.read()}
export function possible(x:Row,y:Row,b:Base,c:boolean){if(c)x.field=undefined;else x.field=b;return x.field?.read()}
export function replacement(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;x.field=b;return x.field?.read()}
export function root(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;x=y;return x.field?.read()}
export function immediate(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;(()=>{x.field=b})();return x.field?.read()}
export function writer(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;(function(){x.field=b})() ;return x.field?.read()}
export function literal(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;x["field"]=b;return x.field?.read()}
export function namedUndefined(x:Row,y:Row,b:Base,c:boolean){x.field=b;b.read();return x.field?.read()}
export function changed(x:Row,y:Row,b:Base,c:boolean){if(c){x.field=undefined;x.field=b}else delete x.field;return x.field?.read()}
export function other(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;return y.field?.read()}
export function otherGuard(x:Row,y:Row,b:Base,c:boolean){if(c)x.field=undefined;else y.field=undefined;return x.field?.read()}
export function computed(x:Row,y:Row,b:Base,c:boolean){if(c)x.field=undefined;else delete x["field"];return x.field?.read()}
export function moved(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;let keep=x.field=b;return x.field?.read()}
export function between(x:Row,y:Row,b:Base,c:boolean){if(c)x.field=undefined;else x.field=b;b.read();return x.field?.read()}
export function oneSide(x:Row,y:Row,b:Base,c:boolean){if(c)x.field=undefined;b.read();return x.field?.read()}
export function anew(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;b.read();x.field=b;return x.field?.read()}`,
    },
    bundledParseWorker,
  );
  const rejected = [
    'app.ts:2:79 TS2339',
    'app.ts:2:102 TS2339',
    'app.ts:3:96 TS2339',
    'app.ts:4:115 TS2339',
    'app.ts:5:113 TS2339',
    'app.ts:6:94 TS2339',
    'app.ts:7:91 TS2339',
    'app.ts:8:106 TS2339',
    'app.ts:9:105 TS2339',
    'app.ts:10:105 TS2339',
  ];
  const strict = arrayCallSites(compilerReport(fixture.repo, rejected));
  assert.equal(strict.length, 27);
  comparePublishedCalls(strict, locatedCalls((await fixture.run('cold')).graph), []);
  for (const mode of ['loose', 'exact'] as const) {
    fs.writeFileSync(path.join(fixture.repo, 'tsconfig.json'), fieldNullMode(mode));
    const calls = arrayCallSites(compilerReport(fixture.repo, mode === 'loose' ? [] : rejected));
    if (mode === 'exact') assert.deepEqual(calls, strict);
    else assert.equal(calls.length, 37);
    const replay = await fixture.run('reuse');
    assert.equal(replay.reparsedFileCount, 0);
    assert.equal(replay.parseCacheHitFileCount, 2);
    comparePublishedCalls(calls, locatedCalls(replay.graph), []);
    comparePublishedCalls(calls, locatedCalls((await fixture.run('cold')).graph), []);
  }
});

it('mixed nullish clears must exclude both values in the declared read type', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-mixed-clear-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': fieldNullMode('loose'),
      'models.ts': `export class Base {read(){return 1}}
export class Child extends Base {override read(){return 2}}
export interface Row {field?:Base|undefined|null;other?:Base}
export class Nullable { get field(): Base|null { return null } set field(v:Base|null|undefined){} }
export class Optional { get field(): Base|undefined { return undefined } set field(v:Base|null|undefined){} }`,
      'app.ts': `import {Base,Child as Narrow,Row,Nullable,Optional} from './models.js'
export function mixed(x:Row,y:Row,b:Base,c:boolean){if(c)x.field=null;else x.field=undefined;return x.field?.read()}
export function reverse(x:Row,y:Row,b:Base,c:boolean){if(c)x.field=undefined;else x.field=null;return x.field?.read()}
export function removed(x:Row,y:Row,b:Base,c:boolean){if(c)delete x.field;else x.field=null;return x.field?.read()}
export function dropped(x:Row,y:Row,b:Base,c:boolean){if(c)x.field=null;else delete x.field;return x.field?.read()}
export function other(x:Row,y:Row,b:Base,c:boolean){if(c)x.field=null;else y.field=undefined;return x.field?.read()}
export function ordinary(x:Row,y:Row,b:Base,c:boolean){if(c)x.field=null;else x.field=b;return x.field?.read()}
export function earlier(x:Row,y:Row,b:Base,c:boolean){if(c)x.field=null;else x.field=undefined;b.read();return x.field?.read()}
export function one(x:Row,y:Row,b:Base,c:boolean){if(c)x.field=undefined;b.read();return x.field?.read()}
export function restore(x:Row,y:Row,b:Base,c:boolean){if(c)x.field=null;else x.field=undefined;x.field=b;return x.field?.read()}
export function opposite(x:Row,y:Row,b:Base,c:boolean){if(c)x.field=null;else x.field=b;b.read();return x.field?.read()}
export function guarded(x:Row,y:Row,b:Base,c:boolean){if(x.field instanceof Narrow){if(c)x.field=null;else x.field=undefined;return x.field?.read()}}
export function child(x:Row,y:Row,b:Base,c:boolean){if(x.field instanceof Narrow){if(c)x.field=null;b.read();return x.field?.read()}}
export function getterNull(x:Nullable,c:boolean){if(c)x.field=null;else x.field=undefined;return x.field?.read()}
export function getterUndefined(x:Optional,c:boolean){if(c)x.field=undefined;else x.field=null;return x.field?.read()}`,
    },
    bundledParseWorker,
  );
  const rejected = [
    'app.ts:2:109 TS2339',
    'app.ts:3:111 TS2339',
    'app.ts:4:108 TS2339',
    'app.ts:5:108 TS2339',
    'app.ts:8:120 TS2339',
    'app.ts:12:141 TS2339',
  ];
  const loose = arrayCallSites(compilerReport(fixture.repo));
  assert.equal(loose.length, 18);
  comparePublishedCalls(loose, locatedCalls((await fixture.run('cold')).graph), []);
  for (const mode of ['strict', 'exact'] as const) {
    fs.writeFileSync(path.join(fixture.repo, 'tsconfig.json'), fieldNullMode(mode));
    const calls = arrayCallSites(compilerReport(fixture.repo, rejected));
    assert.equal(calls.length, 12);
    assert.deepEqual(
      calls.filter((site) => site.target === 'models.ts#2:33').map((site) => site.caller),
      ['app.ts#13:7'],
    );
    const replay = await fixture.run('reuse');
    assert.equal(replay.reparsedFileCount, 0);
    assert.equal(replay.parseCacheHitFileCount, 2);
    comparePublishedCalls(calls, locatedCalls(replay.graph), []);
    comparePublishedCalls(calls, locatedCalls((await fixture.run('cold')).graph), []);
  }
});

for (const ext of ['ts', 'js']) {
  it(`invalidates a field clear when a called closure restores the saved value (${ext})`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-field-closure-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const typed = ext === 'ts';
    const cases = [
      ['restored', 'function restore(){box.item = item}', 'restore()'],
      ['arrow', 'const restore = () => {box.item = item}', 'restore()'],
      ['computed', 'function restore(){box["item"] = item}', 'restore()'],
      ['delegated', 'function write(){box.item = item} function restore(){write()}', 'restore()'],
      ['method', 'const ops = {restore(){box.item = item}}', 'ops.restore()'],
      ['alias', 'const target = box; function restore(){target.item = item}', 'restore()'],
      ['independent', 'const target = {item}; function log(){target.item = item}', 'log()'],
      ['quiet', 'const log = () => {}', 'log()'],
      ['other', 'function restore(){box.other = item}', 'restore()'],
      ['shadow', 'function restore(){const box = {item}; box.item = item}', 'restore()'],
      ['inactive', 'function restore(){box.item = item} function log(){}', 'log()'],
      ['late', 'function restore(){box.item = item}', '', 'restore()'],
    ];
    const source = [
      'class Item { run(){} } class Another { run(){} }',
      typed
        ? 'interface Box {item:Item|undefined;other?:Item}'
        : '/** @typedef {{item:Item|undefined,other?:Item}} Box */',
      ...cases.map(([name, fn, invoke, late = '']) => {
        const params = typed ? 'box: Box, item: Item' : 'box, item';
        const doc = typed ? '' : '/** @param {Box} box @param {Item} item */\n';
        return `${doc}export function ${name}(${params}) {
          ${fn};
          ${name === 'computed' ? "box[('item')]" : 'box.item'} = undefined;
          ${invoke && invoke + ';'}
          const saved = box.item;
          ${late && late + ';'}
          saved?.run();
        }`;
      }),
    ].join('\n');
    const file = 'app.' + ext;
    const fixture = await createFileResultsFixture(root, { [file]: source }, bundledParseWorker);
    for (const mode of ['cold', 'reuse'] as const) {
      const run = await fixture.run(mode);
      if (mode === 'reuse') assert.equal(run.parseCacheHitFileCount, 1);
      const edges = [...run.graph.iterRelationshipsByType('CALLS')].filter(({ targetId }) =>
        targetId.includes('.run#'),
      );
      assert.deepEqual(
        edges.map(({ sourceId, targetId }) => sourceId + ' -> ' + targetId).sort(compareCodeUnits),
        ['alias', 'arrow', 'computed', 'delegated', 'method', 'restored'].map(
          (name) => `Function:${file}:${name} -> Method:${file}:Item.run#0`,
        ),
      );
    }
  });
}

it('keeps an earlier clear across direct tests and literal calls', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-prior-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': fieldNullMode('strict'),
      'models.ts': `export class Base {read(){return 1} mark(value:unknown){return value}}
export class Child extends Base {override read(){return 2}}
export interface Row {field?:Base|undefined|null;other?:Base}`,
      'app.ts': `import {Base,Row} from './models.js'
export function tested(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;if(x.field)return x.field.read()}
export function nested(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;if(c)return x.field?.read()}
export function block(x:Row,y:Row,b:Base,c:boolean){delete x.field;if(c){return x.field?.read()}}
export function otherArm(x:Row,y:Row,b:Base,c:boolean){x.field=null;if(c)return;else return x.field?.read()}
export function literal(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;b.mark('x');return x.field?.read()}
export function again(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;b.mark(1);b.mark(2);return x.field?.read()}
export function replaced(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;b.mark(x.field=b);return x.field?.read()}
export function move(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;if(x=y)return x.field?.read()}
export function same(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;if(c){const x=y;return x.field?.read()}}
export function side(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;if(c){x.field=b;return x.field?.read()}}
export function different(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;b.mark('x');return y.field?.read()}
export function restored(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;b.mark('x');x.field=b;return x.field?.read()}
export function third(x:Row,y:Row,b:Base,c:boolean){if(c)x.field=null;b.mark(null);return x.field?.read()}
export function assignment(x:Row,y:Row,b:Base,c:boolean){x.field=undefined;if(x.field=b)return x.field?.read()}`,
    },
    bundledParseWorker,
  );
  const calls = arrayCallSites(
    compilerReport(fixture.repo, [
      'app.ts:2:97 TS2339',
      'app.ts:3:92 TS2339',
      'app.ts:4:89 TS2339',
      'app.ts:5:101 TS2339',
      'app.ts:6:100 TS2339',
      'app.ts:7:106 TS2339',
    ]),
  );
  assert.equal(calls.length, 15);
  comparePublishedCalls(calls, locatedCalls((await fixture.run('cold')).graph), []);
  fs.writeFileSync(path.join(fixture.repo, 'tsconfig.json'), fieldNullMode('loose'));
  const loose = arrayCallSites(compilerReport(fixture.repo));
  assert.equal(loose.length, 21);
  const replay = await fixture.run('reuse');
  assert.equal(replay.reparsedFileCount, 0);
  assert.equal(replay.parseCacheHitFileCount, 2);
  comparePublishedCalls(loose, locatedCalls(replay.graph), []);
  comparePublishedCalls(loose, locatedCalls((await fixture.run('cold')).graph), []);
});

it('replays JavaScript null modes after checked record declarations are cached', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-js-record-modes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': fieldNullMode('loose', true),
      'model.js': `export class Base { read() { return 1 } }
export class Child extends Base { read() { return 2 } }
export class Store {
  /** @type {Base | undefined} */
  field
}`,
      'app.js': `import { Base, Child as Narrow } from './model.js'
class Child extends Base { read(){ return 0 } }
/** @typedef {{field?:Base|null|undefined}} Box */
/** @typedef {{field?:Base[]}} List */
/** @typedef {{row:{field?:Base}}} Outer */
/** @param {Box} x */
export function direct(x){x.field=undefined;return x.field?.read()}
/** @param {Box} x @param {boolean} c */
export function conditional(x,c){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?.read()}}
/** @param {Box} x @param {boolean} c */
export function present(x,c){if(x.field instanceof Narrow){if(c)x.field=null;if(x.field)return x.field.read()}}
/** @param {Box} x */
export function removed(x){delete x.field;return x.field?.read()}
/** @param {List} x */
export function indexed(x){delete x.field;return x.field?.[0].read()}
/** @param {Outer} x */
export function nested(x){delete x.row.field;return x.row.field?.read()}
/** @param {Box} x */
export function normal(x){return x.field?.read()}
/** @param {Box} x @param {boolean} c */
export function mixed(x,c){if(c)x.field=null;else delete x.field;return x.field?.read()}
/** @param {Box} x */
export function changed(x){if(x.field instanceof Child)return x.field.read()}`,
    },
    bundledParseWorker,
  );
  const loose = arrayCallSites(compilerReport(fixture.repo));
  assert.equal(loose.length, 9);
  assert.equal(loose.filter((site) => site.target === 'model.js#1:20').length, 8);
  comparePublishedCalls(loose, locatedCalls((await fixture.run('cold')).graph), []);
  const rejected = [
    'app.js:7:60 TS2339',
    'app.js:13:58 TS2339',
    'app.js:15:62 TS2339',
    'app.js:17:65 TS2339',
    'app.js:21:81 TS2339',
  ];
  for (const mode of ['strict', 'exact', 'loose'] as const) {
    fs.writeFileSync(path.join(fixture.repo, 'tsconfig.json'), fieldNullMode(mode, true));
    const calls = arrayCallSites(compilerReport(fixture.repo, mode === 'loose' ? [] : rejected));
    if (mode === 'loose') assert.deepEqual(calls, loose);
    else {
      assert.equal(calls.length, 4);
      assert.equal(calls.filter((site) => site.target === 'model.js#2:34').length, 2);
    }
    const replay = await fixture.run('reuse');
    assert.equal(replay.reparsedFileCount, 0);
    assert.equal(replay.parseCacheHitFileCount, 2);
    comparePublishedCalls(calls, locatedCalls(replay.graph), []);
    comparePublishedCalls(calls, locatedCalls((await fixture.run('cold')).graph), []);
  }
});

it('preserves type arguments and nullable generic fields at the call site', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-generic-field-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': fieldNullMode('strict'),
      'models.ts': `export class Base {read(){return 1}}
export class Child extends Base {override read(){return 2}}
export type Row<T> = {field?:T|undefined|null;other?:T}
export type Plain<T> = {field:T;other?:T}
export type Optional<T> = {field?:T}
export type Mixed<T> = {field?:T|undefined|null; other:Base}
export type Fixed<T> = {field?:Base;other?:T}
export interface Handle<T>{field?:T|undefined|null;other?:T}
export class Generic<T>{field?:T|null|undefined}
export class Right {read(){return 9}}
export type Back<T> = {field?:null|undefined|T}
export type Cell<T> = {field:T}
export interface Input<T> {field:T}
export class Held<T> {field!:T}
export type MixedCell<T> = {field:T|undefined}`,
      'app.ts': `import { Base, Cell, Input, Held, MixedCell, Back, Child as Narrow, Row, Plain, Optional, Mixed, Fixed, Generic, Handle, Right } from './models.js'
class Child extends Base {override read(){return 3}}
class T { read(){return 6} }
export function direct(x:Plain<Base>){return x.field.read()}
export function opt(x:Optional<Base>){return x.field?.read()}
export function req(x:Mixed<Base>){return x.field?.read()}
export function other(x:Mixed<Right>){return x.other.read()}
export function generic(x:Generic<Base>){return x.field?.read()}
export function iface(x:Handle<Base>){return x.field?.read()}
export function fixed(x:Fixed<Right>){return x.field?.read()}
export function target(x:Fixed<Right>){return x.other?.read()}
export function shadow(x:Optional<Base>){class Base{read(){return 0}}return x.field?.read()}
export function explicit(x:Row<Base>){return x.field?.read()}
export function nested(x:Row<Base>){if(x.field instanceof Narrow)return x.field.read()}
export function cond(x:Row<Base>, c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?.read()}}
export function clear(x:Row<Base>){x.field=undefined;return x.field?.read()}
export function absent(x:Row<Base>){delete x.field;return x.field?.read()}
export function changed(x:Row<Base>, b:Base){if(x.field instanceof Narrow){x.field=b;return x.field?.read()}}
export function applied(x:Row<Base|undefined>){return x.field?.read()}
export function reversed(x:Back<Base>){return x.field?.read()}
export function narrowed(x:Handle<Base>){if(x.field instanceof Narrow)return x.field.read()}
export function assigned(x:Row<Base>,b:Base, c:boolean){if(x.field instanceof Narrow){if(c)x.field=b;return x.field?.read()}}
export function object(x:Optional<Right>){return x.field?.read()}
export function present(x:Row<Base>){if(!x.field)return;return x.field.read()}
export function stale(x:Row<Base>){x.field=undefined;const y=x.field;return y?.read()}
export function missing(x:Row<unknown>){return x.field?.read()}
export function primitive(x:Optional<number>){return x.field?.read()}
export function shadowType<Base>(x:Optional<Base>){return x.field?.read()}
export function otherArm(x:Optional<Base|number>){return x.field?.read()}
export function clearBranch(x:Row<Base>, c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;if(x.field)return x.field.read()}}
export function nullBranch(x:Row<Base>, c:boolean){if(x.field instanceof Narrow){if(c)x.field=null;if(x.field!==null)return x.field.read()}}
export function hold(x:Cell<Base|null>, c:boolean){if(x.field instanceof Narrow){if(c)x.field=null;return x.field?.read()}}
export function accept(x:Input<Base|undefined>, c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;return x.field?.read()}}
export function stored(x:Held<Base|null>, c:boolean){if(x.field instanceof Narrow){if(c)x.field=null;return x.field?.read()}}
export function optionalArgument(x:Optional<Base|null>, c:boolean){if(x.field instanceof Narrow){if(c)x.field=null;return x.field?.read()}}
export function directClear(x:Cell<Base|null>){x.field=null;return x.field?.read()}
export function inputClear(x:Input<Base|undefined>){x.field=undefined;return x.field?.read()}
export function storeClear(x:Held<Base|null>){x.field=null;return x.field?.read()}
export function mixedClear(x:MixedCell<Base|null>, c:boolean){if(c)x.field=null;else x.field=undefined;return x.field?.read()}
export function unionClear(x:Cell<Base|null|undefined>, c:boolean){if(c)x.field=null;else x.field=undefined;return x.field?.read()}
export function optionalClear(x:Optional<Base|null>, c:boolean){if(c)x.field=null;else delete x.field;return x.field?.read()}
export function saved(x:Row<Base>){const y=x.field;return y?.read()}
export function kept(x:Row<Base>){if(x.field instanceof Narrow){const y=x.field;return y.read()}}
export function snap(x:Handle<Base>){if(x.field instanceof Narrow){const y=x.field;x.field=undefined;return y?.read()}}
export function earlier(x:Generic<Base>){if(x.field instanceof Narrow){const y=x.field;return y?.read()}}
export function savedMember(x:MixedCell<Base|null>,c:boolean){if(x.field instanceof Narrow){if(c)x.field=null;const y=x.field;return y?.read()}}
export function savedType(x:Cell<Base|undefined>,c:boolean){if(x.field instanceof Narrow){if(c)x.field=undefined;const y=x.field;return y?.read()}}
export function savedControl(x:MixedCell<Base|null>){x.field=null;const y=x.field;return y?.read()}
export function savedAbsent(x:Optional<Base>){delete x.field;const y=x.field;return y?.read()}
export function savedInput(x:Input<Base|undefined>){x.field=undefined;const y=x.field;return y?.read()}
export function savedOther(x:Optional<Right>){const y=x.field;return y?.read()}
export function invalid(x:Row<unknown>){const y=x.field;return y?.read()}
export function ambiguous(x:Optional<Base|number>){const y=x.field;return y?.read()}`,
    },
    bundledParseWorker,
  );
  const rejected = [
    'app.ts:26:56 TS2339',
    'app.ts:27:62 TS2339',
    'app.ts:28:67 TS2339',
    'app.ts:29:66 TS2339',
    'app.ts:52:66 TS2339',
    'app.ts:53:77 TS2339',
  ];
  const cleared = [
    'app.ts:16:69 TS2339',
    'app.ts:17:67 TS2339',
    'app.ts:25:79 TS2339',
    ...rejected,
    'app.ts:36:76 TS2339',
    'app.ts:37:86 TS2339',
    'app.ts:38:75 TS2339',
    'app.ts:39:119 TS2339',
    'app.ts:40:124 TS2339',
    'app.ts:41:118 TS2339',
    'app.ts:48:92 TS2339',
    'app.ts:49:87 TS2339',
    'app.ts:50:96 TS2339',
  ];
  const strict = arrayCallSites(compilerReport(fixture.repo, cleared));
  assert.equal(strict.length, 32);
  assert.equal(strict.filter((site) => site.target === 'models.ts#2:33').length, 14);
  assert.equal(strict.filter((site) => site.target === 'models.ts#10:20').length, 3);
  comparePublishedCalls(strict, locatedCalls((await fixture.run('cold')).graph), []);
  for (const mode of ['loose', 'exact'] as const) {
    fs.writeFileSync(path.join(fixture.repo, 'tsconfig.json'), fieldNullMode(mode));
    const calls = arrayCallSites(
      compilerReport(fixture.repo, mode === 'loose' ? rejected : cleared),
    );
    if (mode === 'exact') assert.deepEqual(calls, strict);
    else {
      assert.equal(calls.length, 44);
      assert.equal(calls.filter((site) => site.target === 'models.ts#2:33').length, 5);
    }
    const replay = await fixture.run('reuse');
    assert.equal(replay.reparsedFileCount, 0);
    assert.equal(replay.parseCacheHitFileCount, 2);
    comparePublishedCalls(calls, locatedCalls(replay.graph), []);
    comparePublishedCalls(calls, locatedCalls((await fixture.run('cold')).graph), []);
  }
});

it('projects nested generic field arguments to the declared method owner', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-nested-fields-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': fieldNullMode('exact'),
      'models.ts': `export class Base {read(){return 1}}
export class Child extends Base {override read(){return 2}}
export class Service<T> {read(){return 3} get(value:T){return value}}
export class Other<T> {different(){return 4}}
export type Row<T> = {field?:T|undefined|null}
export interface Box<T> {field:T}
export class Fixed<T> {field!:T}
export type Pair<T> = {field?:T; backup?:T}
export interface Readable<T> {read():T}`,
      'app.ts': `import { Base, Child, Service as Container, Other, Row, Box, Fixed, Pair, Readable } from './models.js'
import * as Model from './models.js'
class Service<T> {read(){return 5}}
function read(){return 8}
export function simple(x:Row<Container<Child>>){return x.field?.read()}
export function saved(x:Row<Container<Child>>){const y=x.field;return y?.read()}
export function argument(x:Box<Container<Child>|undefined>){return x.field?.read()}
export function called(x:Box<Container<Child>|undefined>){const y=x.field;return y?.read()}
export function known(x:Fixed<Container<Child>|null>){return x.field?.read()}
export function snapshot(x:Fixed<Container<Child>|null>){const y=x.field;return y?.read()}
export function qualified(x:Row<Model.Service<Child>>){return x.field?.read()}
export function other(x:Pair<Model.Service<Child>>){const y=x.backup;return y?.read()}
export function shadow(x:Row<Service<Child>>){return x.field?.read()}
export function nested(x:Row<Container<Container<Child>>>){return x.field?.read()}
export function broad(x:Row<Container<unknown>>){return x.field?.read()}
export function direct(x:Row<Readable<Child>>){return x.field?.read()}
export function savedDirect(x:Row<Readable<Child>>){const y=x.field;return y?.read()}
export function ambiguous(x:Row<Container<Base>|Other<Base>>){return x.field?.read()}
export function ambiguousSaved(x:Row<Container<Base>|Other<Base>>){const y=x.field;return y?.read()}
export function unsupported(x:Row<Other<Child>>){return x.field?.read()}
export function array(x:Row<Container<Child>[]>){return x.field?.read()}
export function cleared(x:Box<Container<Child>|undefined>){x.field=undefined;return x.field?.read()}
export function captured(x:Box<Container<Child>|undefined>){const y=x.field;x.field=undefined;return y?.read()}
export class Primary { use(x:Row<Model.Service<Child>>){return x.field?.read()} }
export class Secondary { use(x:Row<Service<Child>>){const y=x.field;return y?.read()} }
export class WithBounds { use(x:Row<Model.Readable<Child>>){const y=x.field;return y?.read()} }
export class Decoy { read(){return 9} use(x:Row<Model.Service<Child>>){const y=x.field;return y?.read()} }
export function plainQualified(x:Box<Model.Service<Child>>){const y=x.field;return y.read()}
export function argumentName(x:Row<Container<Model.Child>>){const y=x.field;return y?.read()}
export function bothNames(x:Row<Model.Service<Model.Child>>){const y=x.field;return y?.read()}
export function localShadow(x:Row<Model.Service<Child>>){class Service<T>{read(){return 7}}const y=x.field;return y?.read()}
export function guarded(x:Row<Model.Service<Child>>){const y=x.field;if(y)return y.read()}
export function missing(x:Row<Model.Other<Child>>){const y=x.field;return y?.read()}
export namespace Local {export class Service<T> { read(){return 6} }}
export function namespaced(x:Row<Local.Service<Child>>){const y=x.field;return y?.read()}
export function localDirect(x:Row<Local.Service<Child>>){return x.field?.read()}
export function localDifferent(x:Row<Model.Service<Child>>){type Service<T>=Other<T>;const y=x.field;return y?.read()}
export function localValue(x:Row<Model.Service<Child>>){const Model={Service};const y=x.field;return y?.read()}
export function unknown(x:Row<Model.Missing<Child>>){const y=x.field;return y?.read()}`,
    },
    bundledParseWorker,
  );
  const rejected = [
    'app.ts:18:78 TS2339',
    'app.ts:19:93 TS2339',
    'app.ts:20:65 TS2339',
    'app.ts:21:65 TS2339',
    'app.ts:33:77 TS2339',
    'app.ts:39:36 TS2694',
  ];
  for (const mode of ['exact', 'loose'] as const) {
    const exact = mode === 'exact';
    if (!exact) fs.writeFileSync(path.join(fixture.repo, 'tsconfig.json'), fieldNullMode(mode));
    const { counts, pipeline } = await compareProject(
      fixture.repo,
      { workerPoolSize: 1 },
      exact ? [...rejected, 'app.ts:22:93 TS2339'] : rejected,
    );
    assert.equal(counts.CALLS, exact ? 27 : 28);
    assert.equal(counts.REJECTED_CALLS, exact ? 6 : 5);
    assert.equal(counts.TYPE_PARAMETER_USES, 8);
    const replay = await fixture.run(exact ? 'cold' : 'reuse');
    if (!exact) {
      assert.equal(replay.reparsedFileCount, 0);
      assert.equal(replay.parseCacheHitFileCount, 2);
    }
    comparePublishedCalls(locatedCalls(pipeline.graph), locatedCalls(replay.graph), []);
    assert.deepEqual(
      Array.from(replay.graph.iterRelationshipsByType('CALLS'))
        .filter((edge) => edge.sourceId.startsWith('Method:'))
        .map((edge) => edge.sourceId + ' -> ' + edge.targetId)
        .sort(),
      [
        'Method:app.ts:Decoy.use#1 -> Method:models.ts:Service.read#0',
        'Method:app.ts:Primary.use#1 -> Method:models.ts:Service.read#0',
        'Method:app.ts:Secondary.use#1 -> Method:app.ts:Service.read#0',
        'Method:app.ts:WithBounds.use#1 -> Method:models.ts:Readable.read#0',
      ],
    );
  }
});

it('tracks optional calls from saved fields independently of the returned member', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-saved-receiver-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': fieldNullMode('strict'),
      'models.ts': `export class Base { info(){return 1} }
export class Child extends Base { override info(){return 2} }
export class Other { info(){return 3} }
export class Result<T> { result!:T; read():T{return this.result} }
export interface Reader<T> {read():T}
export class Unrelated { value!:string }
export type Row<T> = {field?:T|undefined|null}
export class Holder { optional?:Result<Child> }`,
      'app.ts': `import { Base, Child as From, Other, Result, Reader, Unrelated } from './models.js'
import * as Model from './models.js'
class Child {info(){return 4}}
function info(){return 9}
import { Holder, Row } from './models.js'
export function saved(x:Row<Result<From>>){const y=x.field;return y?.read().info()}
export function held(x:Holder){const y=x.optional;return y?.read().info()}
export function qualified(x:Row<Model.Result<Model.Child>>){const y=x.field;return y?.read().info()}
export function local(x:Row<Result<Child>>){const y=x.field;return y?.read().info()}
export function contract(x:Row<Reader<From>>){const y=x.field;return y?.read().info()}
export function afterWrite(x:Row<Result<From>>){const y=x.field;x.field=null;return y?.read().info()}
export function bad(x:Row<Result<Unrelated>>){const y=x.field;return y?.read().info()}
export function both(x:Row<Result<From>>){const y=x.field;return y?.read()?.info()}
export function spaced(x:Row<Result<From>>){const y=x.field;return y /*a*/ ?. read () . info ()}
export function wrapped(x:Row<Result<From>>){const y=x.field;return (y)?.read().info()}
export function nonNull(x:Row<Result<From>>){const y=x.field;return y!.read().info()}
export class Caller { use(x:Row<Result<From>>){const y=x.field;return y?.read().info()} }
export class Consumer { use(x:Row<Result<Child>>){const y=x.field;return y?.read().info()} }
export function wrongPrimitive(x:Row<Result<string>>){const y=x.field;return y?.read().info()}
export function declared(x:Row<Model.Result<Child>>){const y=x.field;return y?.read().info()}
export function before(x:Row<Result<From>>){const y=x.field;const a=y?.read().info();return [a,y?.read().info()]}
export function split(x:Row<Result<From>>){const y=x.field;return y?.read()
  .info()}
export function argOptional(x:Row<Result<From>>){const y=x.field;return y?.read?.().info()}
export function grouped(x:Row<Result<From>>){const y=x.field;return (y?.read())?.info()}`,
    },
    bundledParseWorker,
  );
  const rejected = ['app.ts:12:79 TS2339', 'app.ts:19:87 TS2339'];
  for (const mode of ['strict', 'loose'] as const) {
    if (mode === 'loose')
      fs.writeFileSync(path.join(fixture.repo, 'tsconfig.json'), fieldNullMode(mode));
    const { counts, pipeline } = await compareProject(
      fixture.repo,
      { workerPoolSize: 1 },
      rejected,
    );
    assert.equal(counts.CALLS, 38);
    const pass = await fixture.run(mode === 'strict' ? 'cold' : 'reuse');
    if (mode === 'loose') {
      assert.equal(pass.parseCacheHitFileCount, 2);
      assert.equal(pass.reparsedFileCount, 0);
    }
    comparePublishedCalls(locatedCalls(pipeline.graph), locatedCalls(pass.graph), []);
  }
});

it('selects generic method returns after optional receiver checks', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-generic-receivers-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': fieldNullMode('strict'),
      'models.ts': `export class Base { info(){return 1} }
export class Child extends Base { override info(){return 2} }
export class Other { info(){return 3} }
export class Result<T> { result!:T; read():T{return this.result} }
export interface Reader<T> {read():T}
export class Unrelated { value!:string }`,
      'app.ts': `import { Base, Child as From, Other, Result, Reader, Unrelated } from './models.js'
import * as Model from './models.js'
class Child {info(){return 4}}
function info(){return 9}
export function plain(x:Result<From>){return x.read().info()}
export function nullable(x:Result<From>|undefined){return x?.read().info()}
export function nullOnly(x:Result<From>|null){return x?.read().info()}
export function both(x:Result<From>|undefined|null){return x?.read().info()}
export function qualified(x:Model.Result<Model.Child>|null){return x?.read().info()}
export function local(x:Model.Result<Child>|undefined){return x?.read().info()}
export function other(x:Result<Other>|undefined){return x?.read().info()}
export class Caller { use(x:Result<From>|undefined){return x?.read().info()} }
export class Consumer { use(x:Result<Child>|null){return x?.read().info()} }
export function contract(x:Reader<From>|null){return x?.read().info()}
export function member(x:Reader<Model.Child>|undefined){return x?.read().info()}
export function opposite(x:null|Result<Base>){return x?.read().info()}
export function wrong(x:Result<Unrelated>|null){return x?.read().info()}
export function primitive(x:Result<string>|null){return x?.read().info()}
export function reassigned(x:Result<From>|undefined){x=undefined;return x?.read().info()}`,
    },
    bundledParseWorker,
  );
  const rejected = ['app.ts:17:65 TS2339', 'app.ts:18:66 TS2339'];
  const { counts, pipeline } = await compareProject(fixture.repo, { workerPoolSize: 1 }, [
    ...rejected,
    'app.ts:19:75 TS2339',
  ]);
  assert.equal(counts.CALLS, 26);
  const cold = await fixture.run('cold');
  comparePublishedCalls(locatedCalls(pipeline.graph), locatedCalls(cold.graph), []);
  fs.writeFileSync(path.join(fixture.repo, 'tsconfig.json'), fieldNullMode('loose'));
  const loose = await compareProject(fixture.repo, { workerPoolSize: 1 }, rejected);
  assert.equal(loose.counts.CALLS, 28);
  const replay = await fixture.run('reuse');
  assert.equal(replay.parseCacheHitFileCount, 2);
  assert.equal(replay.reparsedFileCount, 0);
  comparePublishedCalls(locatedCalls(loose.pipeline.graph), locatedCalls(replay.graph), []);
});

it('rechecks optional mapped tuples when the caller changes strict null checks', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-mapped-slot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = (strictNullChecks: boolean) =>
    JSON.stringify({
      compilerOptions: {
        strict: true,
        strictNullChecks,
        noUncheckedIndexedAccess: true,
        types: [],
        noEmit: true,
      },
    });
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': config(false),
      'types.ts': `class Item { run() {} }
export type Maybe<K extends number> = { [P in K]+?: [Item] };
export type Guard<K extends string> = { [P in K]?: [Item] };
export type Named<K extends string> = { [P in K as 'alias']?: [Item] };`,
      'app.ts': `import type { Maybe, Guard, Named } from './types.js';
class Item { run() {} }
export function broad(t: Guard<string>) { t['x'][0].run() }
export function indexed(t: Maybe<1>) { t[1][0].run() }
export function named(t: Named<'x'>) { t['alias'][0].run() }
export function dotted(t: Named<'x'>) { t.alias[0].run() }
export function base(t?: Guard<'x'>) { t.x?.[0].run() }`,
    },
    bundledParseWorker,
  );
  const calls = arrayCallSites(compilerReport(fixture.repo));
  assert.equal(calls.length, 5);
  comparePublishedCalls(calls, locatedCalls((await fixture.run('cold')).graph), []);

  fs.writeFileSync(path.join(fixture.repo, 'tsconfig.json'), config(true));
  compilerReport(fixture.repo, [
    'app.ts:3:42 TS2532',
    'app.ts:4:39 TS2532',
    'app.ts:5:39 TS2532',
    'app.ts:6:40 TS18048',
    'app.ts:7:39 TS18048',
  ]);
  const replay = await fixture.run('reuse');
  assert.equal(replay.reparsedFileCount, 0);
  assert.equal(replay.parseCacheHitFileCount, 2);
  assert.deepEqual(locatedCalls(replay.graph), []);
  assert.deepEqual(locatedCalls((await fixture.run('cold')).graph), []);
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

it('selects the guarded array element at the saved read and on replay', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-guarded-array-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strict: true, types: [], noEmit: true },
      }),
      'app.ts': `class Item { draw() {} }
class Other { draw() {} }
class Box { slice(): Other[] { return [] } }
export function copied(xs: (Item[] | undefined)) {
  if (!xs) return;
  const current = xs.slice(0)[0];
  return current.draw();
}
export function direct(xs: (Item[]) | null) {
  if (xs !== null) { /* present */ } else { return; }
  const current = xs[0];
  return current.draw();
}
export function reversed(xs?: Item[]) {
  if (xs) {
    const current = xs.reverse()[0];
    return current.draw();
  }
}
export function readonlyList(xs: ReadonlyArray<Item> | undefined) {
  if (xs === undefined) return;
  const current = xs.slice()?.[0];
  return current.draw();
}
export function custom(xs: Box) {
  const current = xs.slice()[0];
  return current.draw();
}`,
    },
    bundledParseWorker,
  );
  const expected = arrayCallSites(compilerReport(fixture.repo));
  assert.equal(expected.length, 6);
  for (const phase of ['cold', 'reuse'] as const)
    comparePublishedCalls(expected, locatedCalls((await fixture.run(phase)).graph), []);
});

it('withholds the element when the native method is replaced or its argument is invalid', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Item { draw() {} }
class Other { draw() {} }
export function replaced(xs: Item[], other: Other) {
  xs.slice = () => [other];
  const current = xs.slice()[0];
  return current.draw();
}
export function maybe(xs: Item[], other: Other, flag: boolean) {
  if (flag) xs.reverse = () => [other];
  const current = xs.reverse()[0];
  return current.draw();
}
export function invalid(xs: Item[]) {
  const current = xs.slice('bad')[0];
  return current.draw();
}
export function incomplete(xs: Item[] | undefined | null) {
  if (xs === null) return;
  const current = xs[0];
  return current.draw();
}`,
    },
    [],
    ({ graph }) => {
      // Absence of a call is meaningful only if both candidate methods were indexed.
      for (const name of ['Item', 'Other'])
        assert.ok(graph.getNode('Method:app.ts:' + name + '.draw#0'));
      for (const name of ['replaced', 'maybe', 'invalid', 'incomplete'])
        assert.ok(graph.getNode('Function:app.ts:' + name));
    },
  );
});

it('saved indexed calls through optional parameters use the project null mode on replay', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-saved-index-mode-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = (strictNullChecks: boolean) =>
    JSON.stringify({
      compilerOptions: { strict: true, strictNullChecks, noEmit: true, types: [] },
      files: ['app.ts'],
    });
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': config(true),
      'app.ts': `class Item { run() {} }
class Service {
  get(): Item[] { return []; }
  maybe(): Item[] | undefined { return []; }
  self(): [this] { return [this]; }
  run() {}
}
class Generic<T> { pair(): [T] { throw new Error(); } }
export function optional(service?: Service) { const item = service.get()[0]; item.run() }
export function nullable(service: Service | null) { const item = service.get()[0]; item.run() }
export function generic(service?: Generic<Item>) { const item = service.pair()[0]; item.run() }
export function self(service?: Service) { const item = service.self()[0]; item.run() }
export function access(service?: Service) { const item = service.maybe()?.[0]; item?.run() }
export function guarded(service?: Service) { if (!service) return; const item = service.get()[0]; item.run() }
export function chain(service?: Service) { const item = service?.get()[0]; item?.run() }`,
    },
    bundledParseWorker,
  );

  const strict = arrayCallSites(
    compilerReport(fixture.repo, [
      'app.ts:9:59 TS18048',
      'app.ts:10:65 TS18047',
      'app.ts:11:64 TS18048',
      'app.ts:12:55 TS18048',
      'app.ts:13:57 TS18048',
    ]),
  );
  // TypeScript recovers the five downstream run() signatures even
  // after reporting the invalid receiver reads.
  const recovery = new Set(['9:77', '10:83', '11:83', '12:74', '13:79']);
  const safe = strict.filter(({ start }) => !recovery.has(start));
  assert.equal(strict.length - safe.length, recovery.size);
  comparePublishedCalls(safe, locatedCalls((await fixture.run('cold')).graph), []);

  const project = path.join(fixture.repo, 'tsconfig.json');
  for (const strictNullChecks of [false, true]) {
    fs.writeFileSync(project, config(strictNullChecks));
    const expected = strictNullChecks ? safe : arrayCallSites(compilerReport(fixture.repo));
    const replay = await fixture.run('reuse');
    assert.equal(replay.reparsedFileCount, 0);
    assert.equal(replay.parseCacheHitFileCount, 1);
    comparePublishedCalls(expected, locatedCalls(replay.graph), []);
  }

  // Another project admits the unchecked reads. Only the common targets are safe.
  const other = path.join(fixture.repo, 'loose');
  fs.mkdirSync(other);
  fs.writeFileSync(
    path.join(other, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { strictNullChecks: false, rootDir: '..' },
      files: ['../app.ts'],
    }),
  );
  const shared = await fixture.run('reuse');
  assert.equal(shared.parseCacheHitFileCount, 1);
  comparePublishedCalls(safe, locatedCalls(shared.graph), []);
});

it('saved indices use only the guard at the selected read or its use', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-saved-index-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createFileResultsFixture(
    root,
    {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strict: true, noUncheckedIndexedAccess: true, types: [], noEmit: true },
      }),
      'service.ts': `class Hidden { save() {} }
class Other { save() {} }
export class Store {
  list(key: string): Hidden[] { return []; }
  tuple(key: string): [Other, Hidden?] { throw new Error(); }
  matrix(key: string): Hidden[][] { return []; }
  maybe(key: string): undefined | Hidden[] { return []; }
}
export class Base {
  self(): [this] { return [this]; }
}
export class Generic<T> {
  items(): T[] { return []; }
  build<Value>(): Value[] { return []; }
  pair(): [T] { throw new Error(); }
}`,
      'app.ts': `import { Base, Generic, Store } from './service.js';
class Hidden { save() {} }
class Other { save() {} }
export function saved(s: Store, key: string) { const x = s.list(key)[0]; x?.save() }
export function ordinal(s: Store) { const x = s.tuple('k')[0]; x.save() }
export function final(s: Store) { const x = s.matrix('k')[0]?.[1]; x?.save() }
export function parameter(s: Store, i: number) { const x = s.list('k')[i]; if (x) x.save() }
export function mixed(s: Store) { const x = s.list('k')[0]; x?.save(); x.save() }
export function outer(s: Store) { const x = s.matrix('k')[0][1]; x?.save() }
export function inner(s: Store) { const x = s.matrix('k')[0]?.[1]; x.save() }
export function choice(s: Store) { const x = s.tuple('k')[1]; x?.save(); x.save() }
export function optional(s?: Store) { const x = s?.list('k')[0]; x?.save() }
export function grouped(s?: Store) { const x = (s?.list('k'))[0]; x?.save() }
export function unsafe(s?: Store) { const x = s.list('k')[0]; x?.save() }
export function maybe(s: Store) { const x = s.maybe('k')?.[0]; x?.save() }
export function blocked(s: Store) { const x = s.maybe('k')[0]; x?.save() }
export function nested(v?: { store: Store }) { const x = v?.store.list('k')[0]; x?.save() }
class Concrete extends Base { save() {} }
export function self(v?: Concrete) { const x=v?.self()[0]; x?.save(); x.save() }
export function pairRead(v?: Generic<Hidden>) { const x=v?.pair()[0]; x?.save(); x.save() }
export function fixed(v: Generic<Hidden>) { const x=v.pair()?.[0]; x.save() }
export function formal(v: Generic<Other>) { const x=v.items()[0]; x?.save(); x.save() }
export function supplied(v?: Generic<Other>) { const x=v?.build<Hidden>()[0]; x?.save(); x.save() }`,
    },
    bundledParseWorker,
  );
  const calls = arrayCallSites(
    compilerReport(fixture.repo, [
      'app.ts:8:71 TS18048',
      'app.ts:9:44 TS2532',
      'app.ts:10:67 TS18048',
      'app.ts:11:73 TS18048',
      'app.ts:13:47 TS2532',
      'app.ts:14:46 TS18048',
      'app.ts:16:46 TS2532',
      'app.ts:19:70 TS18048',
      'app.ts:20:81 TS18048',
      'app.ts:22:77 TS18048',
      'app.ts:23:89 TS18048',
    ]),
  );
  // TS returns recovery signatures for these unsafe dereferences.
  // Some saved values are guarded once and then used again without a guard.
  const unsafe = [
    '8:71',
    '9:65',
    '10:67',
    '11:73',
    '13:66',
    '14:62',
    '16:63',
    '19:70',
    '20:81',
    '22:77',
    '23:89',
  ];
  const safe = calls.filter(({ start }) => !unsafe.includes(start));
  assert.equal(calls.length, 44);
  assert.equal(safe.length, 33);
  for (const pass of ['cold', 'reuse'] as const) {
    const result = await fixture.run(pass);
    if (pass === 'reuse') assert.equal(result.parseCacheHitFileCount, 2);
    comparePublishedCalls(safe, locatedCalls(result.graph), []);
  }
});
