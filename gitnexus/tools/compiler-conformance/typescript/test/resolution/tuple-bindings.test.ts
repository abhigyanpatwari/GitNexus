import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { runtimeParseIdentity } from '../../../bundled-worker.mjs';
import { locatedCalls } from '../../../native/graph.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { runPipelineFromRepo, type PipelineResult } from '../../../support/fixtures.js';
import { emitTsScopeCaptures } from '../../../../../dist/core/ingestion/languages/typescript/captures.js';
import { tsElementType } from '../../../../../dist/core/ingestion/languages/typescript/index-operand.js';
import { indexAccessRoute } from '../../../../../dist/core/ingestion/scope-resolution/passes/index-access.js';
import { decodeReceiverChain } from '../../../../../dist/core/ingestion/utils/receiver-chain-codec.js';
import { loadParseCache, saveParseCache } from '../../../../../dist/storage/parse-cache.js';
import { compareProject, comparePublishedCalls } from '../../check.mjs';
import { compilerReport } from '../../compiler-report.mjs';

it('resolves array aliases in tuple rest positions using the declaration owner', async () => {
  await assertCachedCalls(
    {
      'alias.ts': `export class Item { save() { return 0 } }
export class Other { save() { return 1 } }
type Tail = Item[];
type Next = readonly Other[];
type List = ReadonlyArray<Item>;
type Rows = [Other, ...Tail];
export function direct(xs: [...Tail]) { return xs[0].save() }
export function prefix(xs: Rows) { return xs[2].save() }
export function nested(xs: [...Rows]) { return xs[1].save() }
export function ordinary(xs: [...Rows]) { return xs[0].save() }
export function immutable(xs: [...Next]) { return xs[1].save() }
export function generic(xs: [...List]) { return xs[1].save() }`,
    },
    [
      'Function:alias.ts:direct -> Method:alias.ts:Item.save#0',
      'Function:alias.ts:generic -> Method:alias.ts:Item.save#0',
      'Function:alias.ts:immutable -> Method:alias.ts:Other.save#0',
      'Function:alias.ts:nested -> Method:alias.ts:Item.save#0',
      'Function:alias.ts:ordinary -> Method:alias.ts:Other.save#0',
      'Function:alias.ts:prefix -> Method:alias.ts:Item.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        assert.deepEqual(
          compilerReport(repoPath).CALLS.sites.map(({ target }) => target),
          [
            'alias.ts#1:20',
            'alias.ts#1:20',
            'alias.ts#1:20',
            'alias.ts#2:21',
            'alias.ts#2:21',
            'alias.ts#1:20',
          ],
        );
    },
  );
});

for (const array of ['Array', 'ReadonlyArray']) {
  it('keeps tuple rest positions after unrelated ' + array + ' declarations', async () => {
    await assertCachedCalls(
      {
        'slots.ts': `export class Entry { save() { return 0 } }
declare global { interface ${array}<T> { helper(): void } }
type Tail = Entry[];
type Nested = [Entry, ...Entry[]];
export function alias(xs: [...Tail]) { return xs[42].save() }
export function applied(xs: [...Array<Entry>]) { return xs[42].save() }
export function nested(xs: readonly [...Nested]) { return xs[42].save() }
export function bounded<T extends readonly [...Tail]>(xs:T) { return xs[42].save() }`,
      },
      ['alias', 'applied', 'nested', 'bounded'].map(
        (name) => 'Function:slots.ts:' + name + ' -> Method:slots.ts:Entry.save#0',
      ),
      ({ repoPath, usedWorkerPool }) => {
        if (usedWorkerPool)
          assert.deepEqual(
            compilerReport(repoPath).CALLS.sites.map(({ target }) => target),
            Array(4).fill('slots.ts#1:21'),
          );
      },
    );
  });

  it('checks specialized ' + array + ' positions before repeating a tuple rest alias', async () => {
    const mutable = array === 'Array';
    await assertCachedCalls(
      {
        'slots.ts': `export class Entry { save(){ return 0 } }
class First extends Entry { save(){ return 1 } }
declare global { interface ${array}<T> { 42: First extends T ? First:T } }
type Tail=Entry[];
export function direct(xs:[...Tail]) { return xs[42].save() }
export function other(xs:[...Tail]) { return xs[3].save() }
export function readonly(xs:readonly [...Tail]) { return xs[42].save() }
export function prefixed(xs:[Entry,...Tail]) { return xs[42].save() }
type Named = readonly [...Tail];
export function named(xs: Named) { return xs[42].save() }
type Nested = [Entry, ...Entry[]];
type readonlyRows = [...Tail];
export function nested(xs:[...Nested]) { return xs[42].save() }
export function literal(xs:[...[Entry, ...Entry[]]]) { return xs[42].save() }
export function fixed(xs:[...Nested]) { return xs[0].save() }
export function misleading(xs:readonlyRows) { return xs[42].save() }
export function bounded<T extends readonly [...Tail]>(xs:T) { return xs[42].save() }
export function deep(xs:readonly [...Nested]) { return xs[42].save() }`,
      },
      [
        'Function:slots.ts:other -> Method:slots.ts:Entry.save#0',
        'Function:slots.ts:fixed -> Method:slots.ts:Entry.save#0',
        ...(mutable
          ? [
              'Function:slots.ts:readonly -> Method:slots.ts:Entry.save#0',
              'Function:slots.ts:named -> Method:slots.ts:Entry.save#0',
              'Function:slots.ts:bounded -> Method:slots.ts:Entry.save#0',
              'Function:slots.ts:deep -> Method:slots.ts:Entry.save#0',
            ]
          : [
              'Function:slots.ts:direct -> Method:slots.ts:Entry.save#0',
              'Function:slots.ts:prefixed -> Method:slots.ts:Entry.save#0',
              'Function:slots.ts:nested -> Method:slots.ts:Entry.save#0',
              'Function:slots.ts:literal -> Method:slots.ts:Entry.save#0',
              'Function:slots.ts:misleading -> Method:slots.ts:Entry.save#0',
            ]),
      ],
      ({ repoPath, usedWorkerPool }) => {
        // A conditional property can specialize T. Do not publish the
        // repeated base element for positions whose override is opaque.
        if (usedWorkerPool) {
          const base = 'slots.ts#1:21',
            specialized = 'slots.ts#2:28';
          assert.deepEqual(
            compilerReport(repoPath).CALLS.sites.map(({ target }) => target),
            mutable
              ? [
                  specialized,
                  base,
                  base,
                  specialized,
                  base,
                  specialized,
                  specialized,
                  base,
                  specialized,
                  base,
                  base,
                ]
              : [
                  base,
                  base,
                  specialized,
                  base,
                  specialized,
                  base,
                  base,
                  base,
                  base,
                  specialized,
                  specialized,
                ],
          );
        }
      },
    );
  });
}

it('checks every merged array declaration for a tuple rest override', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export class Item { save() {} }
interface Array<T> { 3: any }
declare global {
  interface Array<T> {}
  interface ReadonlyArray<T> { 3: any }
}
type Tail = Item[];
export function mutable(xs: [...Tail]) { xs[3].save() }
export function readonly(xs: readonly [...Tail]) { xs[42].save() }
export function blocked(xs: [...Tail]) { xs[42].save() }
export function opaque(xs: readonly [...Tail]) { xs[3].save() }
export function prefix(xs: [Item, ...Tail]) { xs[0].save() }`,
      'ext.d.ts': `export {};
declare global {
  interface Array<T> { helper(): void }
  interface Array<T> { 42: any }
  interface ReadonlyArray<T> {}
}`,
    },
    ['mutable', 'readonly', 'prefix'].map(
      (name) => 'Function:app.ts:' + name + ' -> Method:app.ts:Item.save#0',
    ),
    assertCompilerCallSites,
  );
});

it('retains tuple rest elements through verified empty array augmentations', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export class Item { save() {} }
declare global {
  interface Array<T> {}
  interface ReadonlyArray<T> { /* documentation */ }
}
type Tail = Item[];
export function mutable(xs: [...Item[]]) { xs[42].save() }
export function applied(xs: [...Array<Item>]) { xs[42].save() }
export function readonly(xs: readonly [...Tail]) { xs[42].save() }
export function bounded<T extends readonly [...Tail]>(xs: T) { xs[42].save() }`,
    },
    ['mutable', 'applied', 'readonly', 'bounded'].map(
      (name) => 'Function:app.ts:' + name + ' -> Method:app.ts:Item.save#0',
    ),
    assertCompilerCallSites,
  );
});

it('checks inherited numeric properties even when an array augmentation body is empty', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export class Item { save() {} }
interface Extra<T> { 42: any }
declare global { interface Array<T> extends Extra<T> {} }
export function opaque(xs: [...Item[]]) { xs[42].save() }
export function fixed(xs: [Item, ...Item[]]) { xs[0].save() }`,
    },
    ['Function:app.ts:fixed -> Method:app.ts:Item.save#0'],
  );
});

it('keeps a named ArrayConstructor property alongside the derived numeric index', async () => {
  await assertCachedCalls(
    {
      'statics.ts': `export class Entry { save() { return 0 } }
class First extends Entry { save() { return 1 } }
declare global { interface ArrayConstructor { special: First } }
class Rows extends Array<Entry> { static [n: number]: Entry }
export function other() { return Rows[1].save() }
export function named() { return Rows['special'].save() }`,
    },
    [
      'Function:statics.ts:named -> Method:statics.ts:First.save#0',
      'Function:statics.ts:other -> Method:statics.ts:Entry.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        assert.deepEqual(
          compilerReport(repoPath).CALLS.sites.map(({ target }) => target),
          ['statics.ts#1:21', 'statics.ts#2:28'],
        );
    },
  );
});

it('keeps the static numeric index when only Array instances are augmented', async () => {
  await assertCachedCalls(
    {
      'rows.ts': `export class Item { save(): number { return 1 } }
export class RecordValue { save(): string { return 'record' } }
declare global { interface Array<T> { tag: T } }
class Rows extends Array<Item> {
  0!: Item;
  static [n: number]: RecordValue;
}
export function staticRecord() { return Rows[1].save() }
export function instanceOnly(rows: Rows) { return rows[0].save() }`,
    },
    [
      'Function:rows.ts:instanceOnly -> Method:rows.ts:Item.save#0',
      'Function:rows.ts:staticRecord -> Method:rows.ts:RecordValue.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        assert.deepEqual(
          compilerReport(repoPath).CALLS.sites.map(({ target }) => target),
          ['rows.ts#2:27', 'rows.ts#1:20'],
        );
    },
  );
});

for (const augmentation of ['', 'interface Array<T> { tag: T }']) {
  it(
    'selects inherited static fields on ArrayConstructor with ' +
      (augmentation || 'no instance changes'),
    async () => {
      await assertCachedCalls(
        {
          'statics.ts': `export class Entry { save() { return 0 } }
class First extends Entry { save() { return 1 } }
declare global { ${augmentation} interface ArrayConstructor { 0: First; special: First } }
class Rows extends Array<Entry> { static [n: number]: Entry }
export function inherited() { return Rows[0].save() }
export function other() { return Rows[1].save() }
export function named() { return Rows['special'].save() }`,
        },
        [
          'Function:statics.ts:inherited -> Method:statics.ts:First.save#0',
          'Function:statics.ts:other -> Method:statics.ts:Entry.save#0',
          'Function:statics.ts:named -> Method:statics.ts:First.save#0',
        ],
        ({ repoPath, usedWorkerPool }) => {
          if (usedWorkerPool)
            assert.deepEqual(
              compilerReport(repoPath).CALLS.sites.map(({ target }) => target),
              ['statics.ts#2:28', 'statics.ts#1:21', 'statics.ts#2:28'],
            );
        },
      );
    },
  );
}

it('uses a declared literal or number alias before the initializer', async () => {
  await assertCachedCalls(
    {
      'slots.ts': `class Entry { save() { return 0 } }
class First extends Entry { save() { return 1 } }
class Table { static [slot: number]: Entry; static 0: First }
const exact: Choice = 0;
const wide: Wide = (0 as const);
const inclusive: 0 | number = 0;
type Choice = One;
type One = (0);
type Wide = number;
export function readOne() { return Table[exact].save() }
export function readWide() { return Table[wide].save() }
export function readBroad() { return Table[inclusive].save() }
export function local() { const key: 0 | 1 = 0; return Table[key].save() }`,
    },
    [
      'Function:slots.ts:readOne -> Method:slots.ts:First.save#0',
      'Function:slots.ts:readWide -> Method:slots.ts:Entry.save#0',
      'Function:slots.ts:readBroad -> Method:slots.ts:Entry.save#0',
      'Function:slots.ts:local -> Method:slots.ts:First.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        assert.deepEqual(
          compilerReport(repoPath).CALLS.sites.map(({ target }) => target),
          ['slots.ts#2:28', 'slots.ts#1:14', 'slots.ts#1:14', 'slots.ts#2:28'],
        );
    },
  );
});

it('uses the initializer at a computed class key before a captured read can widen it', async () => {
  await assertCachedCalls(
    {
      'decl.ts': `class Entry { save() { return 0 } }
class First extends Entry { save() { return 1 } }
type One = 0;
const named: One = 0;
const chosen: 0 | 1 = 0;
class Exact { static [n:number]: Entry; static [named]: First }
class Table { static [n:number]: Entry; static [chosen]: First }
export function readOne() { return Exact[0].save() }
export function readOther() { return Exact[1].save() }
export function readChoice() { return Table[0].save() }
export function readSecond() { return Table[1].save() }`,
    },
    [
      'Function:decl.ts:readOne -> Method:decl.ts:First.save#0',
      'Function:decl.ts:readOther -> Method:decl.ts:Entry.save#0',
      'Function:decl.ts:readChoice -> Method:decl.ts:First.save#0',
      'Function:decl.ts:readSecond -> Method:decl.ts:Entry.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        assert.deepEqual(
          compilerReport(repoPath).CALLS.sites.map(({ target }) => target),
          ['decl.ts#2:28', 'decl.ts#1:14', 'decl.ts#2:28', 'decl.ts#1:14'],
        );
    },
  );
});

it('selects the declared numeric domain before a narrower initializer', async () => {
  await assertCachedCalls(
    {
      'keys.ts': `class Entry { save() { return 0 } }
class First extends Entry { save() { return 1 } }
class Table { static [slot: number]: Entry; static 0: First }
const slot: number = (0 as const);
const scalar: number = 0;
const exact: 0 = (0 as const);
const inferred = (0 as const);
export function byNumber() { return Table[slot].save() }
export function byScalar() { return Table[scalar].save() }
export function byLiteral() { return Table[exact].save() }
export function byInferred() { return Table[inferred].save() }`,
    },
    [
      'Function:keys.ts:byNumber -> Method:keys.ts:Entry.save#0',
      'Function:keys.ts:byScalar -> Method:keys.ts:Entry.save#0',
      'Function:keys.ts:byLiteral -> Method:keys.ts:First.save#0',
      'Function:keys.ts:byInferred -> Method:keys.ts:First.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        assert.deepEqual(
          compilerReport(repoPath).CALLS.sites.map(({ target }) => target),
          ['keys.ts#1:14', 'keys.ts#1:14', 'keys.ts#2:28', 'keys.ts#2:28'],
        );
    },
  );
});

for (const [project, files, title, expectedCalls] of [
  [
    'typescript-tuple-bindings',
    3,
    'matches tuple receivers by caller, site, declaration and owner on cold and replayed graphs',
  ],
  [
    'typescript-indexed-field-guards',
    3,
    'preserves guarded generic field declarations and field visibility on disk replay',
    43,
  ],
  [
    'typescript-indexed-owners',
    6,
    'selects named fields and numeric and string indexes by declaration on cold and replayed graphs',
  ],
] as const) {
  it(title, async (t) => {
    const root = path.resolve(
      import.meta.dirname,
      '../../../../../test/fixtures/compiler-conformance',
      project,
    );
    const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-tuple-bindings-'));
    t.after(() => fs.rmSync(storage, { recursive: true, force: true }));
    const identity = await runtimeParseIdentity();
    const cache = await loadParseCache(storage, identity, storage);
    const cold = await compareProject(root, { parseCache: cache, workerPoolSize: 1 });
    assert.equal(cold.pipeline.usedWorkerPool, true);
    if (expectedCalls !== undefined) assert.equal(cold.counts.CALLS, expectedCalls);
    await saveParseCache(storage, cache);
    const replay = await loadParseCache(storage, identity, storage);
    const warm = await compareProject(root, { parseCache: replay, workerPoolSize: 1 });
    assert.equal(warm.pipeline.usedWorkerPool, false);
    assert.equal(warm.pipeline.parseCacheHitFileCount, files);
    assert.deepEqual(warm.counts, cold.counts);
  });
}

it('widens signed numeric identifiers while retaining literal index keys', async () => {
  // TypeScript retains the literal for -0 but widens -first and +(0) to number.
  const numeric = [
    'positive',
    'negative',
    'rawNegative',
    'under',
    'local',
    'number',
    'grouped',
    'localConst',
    'param',
    'same',
    'groupedNumber',
    'varLocal',
  ];
  const literal = ['direct', 'rawDirect', 'zero', 'posZero', 'localDirect'];
  await assertCachedCalls(
    {
      'app.ts': `class Entry { save(){} }
class Narrow extends Entry { override save(){} }
class Table {
 static [index:number]:Entry;
 static 0:Narrow;
}
const first=(0 as const);
const raw=0;
function positive(){Table[+first].save()}
function negative(){Table[-first].save()}
function rawNegative(){Table[-raw].save()}
function direct(){Table[first].save()}
function rawDirect(){Table[raw].save()}
function zero(){Table[-0].save()}
function posZero(){Table[+0].save()}
function under(){Table[-(first)].save()}
function local(){const n=0;Table[-n].save()}
function number(x:number){Table[-x].save()}
function grouped(){Table[+(first)].save()}
function localConst(){const n=(0 as const);Table[+n].save()}
function param(x:0){Table[-x].save()}
function same(first:number){Table[+first].save()}
function groupedNumber(){Table[+(0)].save()}
function localDirect(){const n=0 as const;Table[n].save()}
function varLocal(){let n=0;Table[-n].save()}`,
    },
    [
      ...numeric.map((name) => 'Function:app.ts:' + name + ' -> Method:app.ts:Entry.save#0'),
      ...literal.map((name) => 'Function:app.ts:' + name + ' -> Method:app.ts:Narrow.save#0'),
    ],
  );
});

it('selects a static string index for widened keys and exact properties for literals', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export class Entry { check() {} }
class Special extends Entry { check() {} }
class Catalog { static [key: string]: Entry; static slot: Special }
class Opaque { static [key: string]: Entry; static slot: any }
class Unknown { static [key: string]: any }
export function widened() { let key = 'slot'; Catalog[key].check() }
export function typed(key: string) { Catalog[key].check() }
export function exact() { const key = 'slot'; Catalog[key].check() }
export function direct() { Catalog['slot'].check() }
export function blocked() { Opaque['slot'].check() }
export function opaque() { let key = 'slot'; Unknown[key].check() }`,
    },
    [
      'Function:app.ts:widened -> Method:app.ts:Entry.check#0',
      'Function:app.ts:typed -> Method:app.ts:Entry.check#0',
      'Function:app.ts:exact -> Method:app.ts:Special.check#0',
      'Function:app.ts:direct -> Method:app.ts:Special.check#0',
    ],
    assertCompilerCallSites,
  );
});

it('keeps unproved instance and static keys out of wildcard dispatch on replay', async () => {
  await assertCachedCalls(
    {
      'rows.ts': `export {};
class Entry { save() {} }
class Known {
  [slot: number]: Entry;
  1!: any;
  static [slot: number]: Entry;
  static 2: any;
  clear() {}
}
function live(rows: Known) { rows[2].save(); }
function otherSide() { Known[1].save(); }
function opaque(rows: Known) { rows[1].save(); Known[2].save(); }
const computed = 3;
class Uncertain {
  [slot: number]: Entry;
  [computed]!: any;
}
function unproved(rows: Uncertain) { rows[3].save(); }
function shadow<Known>(rows: Known) { rows[2].save(); }
class Redirected {
  constructor(Entry: any, readonly nested = new Entry()) {}
}
function owner(rows: Redirected) { rows['nested'].save(); }
class Array<T> { [slot: number]: any }
class Local extends Array<Entry> {}
function implicit(rows: Local) { rows[1].save(); Local.prototype[1].save(); }`,
    },
    [
      'Function:rows.ts:live -> Method:rows.ts:Entry.save#0',
      'Function:rows.ts:otherSide -> Method:rows.ts:Entry.save#0',
    ],
  );
});

it('follows forwarded type parameters through inherited and static indexes', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Entry { save() {} }
export class Fine extends Entry { override save() {} }
export class Parent<T> { [key: string]: T; }
export class Middle<U> extends Parent<U> {}
export class Many<S, N extends S> { [key: string]: S; [n: number]: N; }
export class Rows<T> extends Array<T> {}
export class Table { static [key: string]: Entry; static [n: number]: Fine; }`,
      'app.ts': `import { Entry as Item, Fine, Middle, Many, Rows, Table } from './lib.js';
class Entry { save() {} }
class End extends Middle<Item> {}
class Mixed extends Many<Item, Fine> {}
class Data extends Rows<Fine> {}
class Child extends Table {}
function forwarded(row: End) { row['x'].save(); }
function text(row: Mixed, k: string) { row[k].save(); }
function numeric(row: Mixed, k: number) { row[k].save(); }
function repeated(rows: Data) { rows[0].save(); }
function staticText(k: string) { Table[k].save(); }
function staticNumber(k: number) { Table[k].save(); }
function staticOpaque(k: any) { Table[k].save(); }
function staticUnion(k: string | number) { Table[k].save(); }
function notInherited(k: string) { Child[k].save(); }
function unknown(row: Middle<any>) { row['x'].save(); }
function shadowed(Table: any, k: number) { Table[k].save(); }`,
    },
    [
      ...['forwarded', 'text', 'staticText'].map(
        (name) => 'Function:app.ts:' + name + ' -> Method:lib.ts:Entry.save#0',
      ),
      ...['numeric', 'repeated', 'staticNumber'].map(
        (name) => 'Function:app.ts:' + name + ' -> Method:lib.ts:Fine.save#0',
      ),
    ],
    ({ graph }) => {
      assert.ok(graph.getNode('Method:app.ts:Entry.save#0'));
    },
  );
});

it('keeps declared indexes when a local Array shadows the built-in', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export {};
class Item { save() {} }
class RecordValue { save() {} }
class Narrow extends Item { override save() {} }
class Special extends RecordValue { override save() {} }
class Array<T> { 0!: T; static 0: Special; }
class Rows extends Array<Narrow> {
  [n: number]: Item;
  static [n: number]: RecordValue;
}
function instance(rows: Rows) { rows[1].save(); }
function own() { Rows[1].save(); }
function inherited(rows: Rows) { rows[0].save(); }
function inheritedStatic() { Rows[0].save(); }
function prototype() { Rows.prototype[1].save(); }
class OnlyStatic extends Array<Item> { static [n: number]: RecordValue; }
function staticIndex() { OnlyStatic[1].save(); }
function noInstance(rows: OnlyStatic) { rows[1].save(); }
class Bare extends Array<Item> {}
function missing(rows: Bare) { rows[1].save(); Bare[1].save(); }
function invalid(rows: Rows) { rows['bad'].save(); Rows['bad'].save(); }`,
    },
    [
      'Function:app.ts:instance -> Method:app.ts:Item.save#0',
      'Function:app.ts:own -> Method:app.ts:RecordValue.save#0',
      'Function:app.ts:inherited -> Method:app.ts:Narrow.save#0',
      'Function:app.ts:inheritedStatic -> Method:app.ts:Special.save#0',
      'Function:app.ts:prototype -> Method:app.ts:Item.save#0',
      'Function:app.ts:staticIndex -> Method:app.ts:RecordValue.save#0',
    ],
  );
});

it('uses inherited instance indexes below exact keys and narrower index domains', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Entry { save() {} }
class Fine extends Entry { override save() {} }
export class Base { [key: string]: Entry; private value!: Fine; hidden!: any; }
export class Pair<T> { [key: string]: T; }
export class Numeric { [key: number]: Fine; static [key: number]: Entry; }`,
      'app.ts': `import { Base as Source, Numeric, Pair } from './lib.js';
class Entry { save() {} }
class Child extends Source {}
class Plain { [key: string]: Entry; }
class Derived extends Plain {}
class Labels { [key: symbol]: Entry; }
class Alias extends Labels {}
function directLabel(rows: Labels, key: symbol) { rows[key].save(); }
function inheritedLabel(rows: Alias, key: symbol) { rows[key].save(); }
function ownText(rows: Plain, key: string) { rows[key].save(); }
function inheritedText(rows: Derived, key: string) { rows[key].save(); }
function inherited(child: Child) { child['x'].save(); }
function exact(child: Child) { child['value'].save(); }
function opaque(child: Child) { child['hidden'].save(); }
function prototype() { Child.prototype['x'].save(); }
class Numbered extends Numeric {}
function numeric(child: Numbered) { child[1].save(); }
class Typed extends Pair<Entry> {}
function applied(child: Typed) { child['x'].save(); }
class Mixed extends Source { [key: number]: any; }
function text(child: Mixed) { child['x'].save(); }
function masked(child: Mixed) { child[1].save(); }`,
    },
    [
      'Function:app.ts:directLabel -> Method:app.ts:Entry.save#0',
      'Function:app.ts:inheritedLabel -> Method:app.ts:Entry.save#0',
      'Function:app.ts:ownText -> Method:app.ts:Entry.save#0',
      'Function:app.ts:inheritedText -> Method:app.ts:Entry.save#0',
      'Function:app.ts:inherited -> Method:lib.ts:Entry.save#0',
      'Function:app.ts:exact -> Method:lib.ts:Fine.save#0',
      'Function:app.ts:prototype -> Method:lib.ts:Entry.save#0',
      'Function:app.ts:numeric -> Method:lib.ts:Fine.save#0',
      'Function:app.ts:applied -> Method:app.ts:Entry.save#0',
      'Function:app.ts:text -> Method:lib.ts:Entry.save#0',
    ],
    ({ graph }) => {
      assert.ok(
        [...graph.iterRelationshipsByType('EXTENDS')].some(
          (edge) => edge.sourceId === 'Class:app.ts:Child' && edge.targetId === 'Class:lib.ts:Base',
        ),
      );
    },
  );
});

it('resolves derived class indexes after checking exact inherited keys on both sides', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Item { save() {} }
export class RecordValue { save() {} }
class Narrow extends Item { override save() {} }
class Special extends RecordValue { override save() {} }
export class Base {
  0!: Narrow;
  static 1: Special;
  2!: any;
  static 3: any;
}
export class Parent<T> { 0!: T; }
export class Empty {}`,
      'app.ts': `import { Base as Source, Empty, Item, RecordValue, Parent } from './lib.js';
class Narrow { save() {} }
class Special { save() {} }
class Store extends Source {
  static [n: number]: RecordValue;
  [n: number]: Item;
}
function own() { Store[0].save(); }
function ownInstance(rows: Store) { rows[1].save(); }
function inherited() { Store['1'].save(); }
function inheritedInstance(rows: Store) { rows[0].save(); }
function prototype() { Store.prototype[0].save(); }
function hidden(rows: Store) { rows[2].save(); Store[3].save(); }
function invalid(rows: Store) { rows['bad'].save(); Store['bad'].save(); }
class Unresolved<T> extends Missing { [n: number]: Item; }
function missing(rows: Unresolved<Narrow>) { rows[0].save(); }
class StaticOnly<T> { static [n: number]: Item; }
function wrongSide(rows: StaticOnly<Narrow>) { rows[0].save(); }
class Dictionary<T> extends Empty { [name: string]: T; }
function generic(rows: Dictionary<Narrow>) { rows['key'].save(); }
class Selected<T> extends Parent<Special> { [n: number]: Item; }
function selected(rows: Selected<Item>) { rows[0].save(); }
class Collection extends Array<Item> { [n: number]: Special; }
function narrowed(rows: Collection) { rows[0].save(); }
const key = 4;
class Hidden { [key]!: any; static [key]: any; }
class Opaque extends Hidden { [n: number]: Item; static [n: number]: RecordValue; }
function blocked(rows: Opaque) { rows[4].save(); Opaque[4].save(); }`,
    },
    [
      'Function:app.ts:own -> Method:lib.ts:RecordValue.save#0',
      'Function:app.ts:ownInstance -> Method:lib.ts:Item.save#0',
      'Function:app.ts:inherited -> Method:lib.ts:Special.save#0',
      'Function:app.ts:inheritedInstance -> Method:lib.ts:Narrow.save#0',
      'Function:app.ts:prototype -> Method:lib.ts:Narrow.save#0',
      'Function:app.ts:generic -> Method:app.ts:Narrow.save#0',
      'Function:app.ts:selected -> Method:app.ts:Special.save#0',
      'Function:app.ts:narrowed -> Method:app.ts:Special.save#0',
    ],
  );
});

it('respects inherited numeric indexes and blocks opaque or merged keys on replay', async () => {
  await assertCachedCalls(
    {
      'lib.ts': 'export class Remote {}',
      'app.ts': `import { Remote } from './lib.js';
declare module './lib.js' { interface Remote { 2: any; } }
class Entry { save() {} }
class Fine extends Entry { override save() {} }
declare const opaque: any;
class Base { 'long-key' = opaque; }
class Store extends Base { [name: string]: Entry; }
function blocked(rows: Store) { rows['long-key'].save(); }
function indexed(rows: Store) { rows['other'].save(); }
class Augmented extends Remote { [n: number]: Entry; }
function augmented(rows: Augmented) { rows[2].save(); }
class Merged {}
interface Merged { 0: any; }
class Instance extends Merged { [n: number]: Entry; }
function hidden(rows: Instance) { rows[0].save(); }
class Host {}
namespace Host { export const hidden = opaque; }
class Registry extends Host { static [name: string]: Entry; }
function hiddenStatic() { Registry['hidden'].save(); }
class Numeric { [n: number]: Fine; static [n: number]: Fine; }
class Strings extends Numeric { [k: string]: Entry; static [k: string]: Entry; }
function number(rows: Strings) { rows[1].save(); }
function numberStatic() { Strings[1].save(); }
function text(rows: Strings) { rows['text'].save(); }
class Decoy { save() {} }
class Union<T> extends Base { [n: number]: Entry | Fine; }
function ambiguous(rows: Union<Decoy>) { rows[0].save(); }
class Choice extends Base { [n: number]: Entry | Fine; 1!: Fine; }
function explicit(rows: Choice) { rows[1].save(); }`,
    },
    [
      'Function:app.ts:indexed -> Method:app.ts:Entry.save#0',
      'Function:app.ts:number -> Method:app.ts:Fine.save#0',
      'Function:app.ts:numberStatic -> Method:app.ts:Entry.save#0',
      'Function:app.ts:text -> Method:app.ts:Entry.save#0',
      'Function:app.ts:explicit -> Method:app.ts:Fine.save#0',
    ],
  );
});

it('rejects ambiguous generic class indexes even without other indexed declarations', async () => {
  const files = {
    'rows.ts': `export {};
class Left { save() {} }
class Right { save() {} }
class Decoy { save() {} }
class Base {}
class Derived<T> extends Base { [n: number]: Left | Right; }
class Plain<T> { [n: number]: Left | Right; }
function read(a: Derived<Decoy>, b: Plain<Decoy>) { a[1].save(); b[1].save(); }`,
  };
  await assertCachedCalls(files, []);
  await assertCachedCalls(
    { ...files, 'unrelated.ts': 'export class Values<T> { [n: number]: T; }' },
    [],
  );
});

it('preserves inherited fields through opaque indexes and fixed generic bases', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Entry { save() {} }
class Narrow extends Entry { override save() {} }
class Other extends Entry { override save() {} }
class Decoy { save() {} }
class Base { 0!: Narrow; static 0: Narrow; }
class Rows<T> extends Base {
  [n: number]: Narrow | Other;
  static [n: number]: Narrow | Other;
  1!: Other;
  static 1: Other;
}
function inherited(rows: Rows<Decoy>) { rows[0].save(); }
function inheritedStatic() { Rows[0].save(); }
function own(rows: Rows<Decoy>) { rows[1].save(); }
function ownStatic() { Rows[1].save(); }
function ambiguous(rows: Rows<Decoy>) { rows[2].save(); Rows[2].save(); }
class Hidden extends Base { [n: number]: Narrow | Other; override 0: any = undefined; }
function hidden(rows: Hidden) { rows[0].save(); }
class Bag<T> { 0!: T; }
class Fixed extends Bag<Narrow> {}
class Derived extends Fixed { [n: number]: Entry; }
function selected(rows: Derived) { rows[0].save(); }
function index(rows: Derived) { rows[1].save(); }
class Numeric<T> { [n: number]: T; }
class FixedIndex extends Numeric<Narrow> {}
class Words extends FixedIndex { [n: string]: Entry; }
function numeric(rows: Words) { rows[2].save(); }
function text(rows: Words) { rows['key'].save(); }`,
    },
    [
      'Function:app.ts:inherited -> Method:app.ts:Narrow.save#0',
      'Function:app.ts:inheritedStatic -> Method:app.ts:Narrow.save#0',
      'Function:app.ts:own -> Method:app.ts:Other.save#0',
      'Function:app.ts:ownStatic -> Method:app.ts:Other.save#0',
      'Function:app.ts:selected -> Method:app.ts:Narrow.save#0',
      'Function:app.ts:index -> Method:app.ts:Entry.save#0',
      'Function:app.ts:numeric -> Method:app.ts:Narrow.save#0',
      'Function:app.ts:text -> Method:app.ts:Entry.save#0',
    ],
  );
});

it('uses literal class keys only from the visible constant at the declaration', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Entry { save() {} }
class Narrow extends Entry { override save() {} }
class Fine extends Entry { override save() {} }
const key = 2;
class Base { [key]!: Narrow; static [key]: Fine; }
class Derived extends Base { [n: number]: Entry; static [n: number]: Entry; }
function read(rows: Derived) { rows[2].save(); }
function staticRead() { Derived[2].save(); }
function shadowed() {
  const key = 4;
  class Nested { [key]!: any }
  class Table extends Nested { [n: number]: Entry; }
  return (rows: Table) => rows[4].save();
}`,
    },
    [
      'Function:app.ts:read -> Method:app.ts:Narrow.save#0',
      'Function:app.ts:staticRead -> Method:app.ts:Fine.save#0',
    ],
  );
});

it('selects the exact merged declaration before a derived index', async () => {
  await assertCachedCalls(
    {
      'lib.ts': 'export class Remote {}',
      'app.ts': `import { Remote } from './lib.js';
class Entry { save() {} }
class Narrow extends Entry { override save() {} }
declare module './lib.js' { interface Remote { 1: Narrow; 2: any; } }
class StaticItem extends Entry { override save() {} }
class Local { static 1: StaticItem; }
interface Local { 1: Narrow; 2: any; }
class LocalRows extends Local { [n: number]: Entry; static [n: number]: Entry; }
class RemoteRows extends Remote { [n: number]: Entry; }
function local(rows: LocalRows) { rows[1].save(); }
function localStatic() { LocalRows[1].save(); }
function remote(rows: RemoteRows) { rows[1].save(); }
function other(rows: LocalRows) { rows[3].save(); }
function remoteIndex(rows: RemoteRows) { rows[3].save(); }
function blocked(l: LocalRows, r: RemoteRows) { l[2].save(); r[2].save(); }
declare const opaque: any;
class Base {}
namespace Base { export const selected: Narrow = new Narrow(); export const hidden = opaque; }
class Table extends Base { static [s: string]: Entry; }
declare const item: Narrow;
namespace Table { export const extra: Narrow = item; }
function localExport() { Table['extra'].save(); }
function selected() { Table['selected'].save(); }
function fallback() { Table['other'].save(); }
function hidden() { Table['hidden'].save(); }`,
    },
    [
      'Function:app.ts:local -> Method:app.ts:Narrow.save#0',
      'Function:app.ts:localStatic -> Method:app.ts:StaticItem.save#0',
      'Function:app.ts:remote -> Method:app.ts:Narrow.save#0',
      'Function:app.ts:other -> Method:app.ts:Entry.save#0',
      'Function:app.ts:remoteIndex -> Method:app.ts:Entry.save#0',
      'Function:app.ts:selected -> Method:app.ts:Narrow.save#0',
      'Function:app.ts:localExport -> Method:app.ts:Narrow.save#0',
      'Function:app.ts:fallback -> Method:app.ts:Entry.save#0',
      'File:app.ts -> Class:app.ts:Narrow',
    ],
  );
});

it('retains the fields of an anonymous class heritage expression', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Entry { save() {} }
class Narrow extends Entry { override save() {} }
class Store extends (class { 0!: Narrow; 1!: any; static 0: Narrow; }) {
  [n: number]: Entry;
  static [n: number]: Entry;
}
function exact(rows: Store) { rows[0].save(); }
function exactStatic() { Store[0].save(); }
function other(rows: Store) { rows[2].save(); }
function otherStatic() { Store[2].save(); }
function blocked(rows: Store) { rows[1].save(); }`,
    },
    [
      'Function:app.ts:exact -> Method:app.ts:Narrow.save#0',
      'Function:app.ts:exactStatic -> Method:app.ts:Narrow.save#0',
      'Function:app.ts:other -> Method:app.ts:Entry.save#0',
      'Function:app.ts:otherStatic -> Method:app.ts:Entry.save#0',
    ],
  );
});

it('hides only overridden static keys on an anonymous base', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Entry { save() {} }
class Narrow extends Entry { override save() {} }
class Exact extends Narrow { override save() {} }
class Child extends (class { static 0: Narrow; static 1: Narrow; 0!: Entry; }) {
  static override 0: Exact;
  static [n: number]: Entry;
}
function selected() { Child[0].save(); }
function present() { Child[1].save(); }
function fallback() { Child[2].save(); }
function instance(c: Child) { c[0].save(); }
class Masked extends (class { static 0: Narrow; static 1: Narrow; }) {
  static override 0: any;
  static [n: number]: Entry;
}
function hidden() { Masked[0].save(); }
function sibling() { Masked[1].save(); }
function wider() { Masked[2].save(); }`,
    },
    [
      'Function:app.ts:selected -> Method:app.ts:Exact.save#0',
      'Function:app.ts:present -> Method:app.ts:Narrow.save#0',
      'Function:app.ts:fallback -> Method:app.ts:Entry.save#0',
      'Function:app.ts:instance -> Method:app.ts:Entry.save#0',
      'Function:app.ts:sibling -> Method:app.ts:Narrow.save#0',
      'Function:app.ts:wider -> Method:app.ts:Entry.save#0',
    ],
    ({ graph }) => {
      assert.ok(graph.getNode('Function:app.ts:hidden'));
    },
  );
});

it('keeps an opaque instance override from exposing an anonymous base field', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Entry { save() {} }
class Narrow extends Entry { override save() {} }
class Other extends Entry { override save() {} }
class Store extends (class { 0!: Entry; 1!: Narrow; static 0: Other; }) {
  declare 0: Narrow | Other;
}
function ambiguous(store: Store) { store[0].save(); }
function inherited(store: Store) { store[1].save(); }
function opposite() { Store[0].save(); }
class Selected extends (class { 0!: Entry; 1!: Entry }) {
  declare 0: Narrow;
}
function refined(store: Selected) { store[0].save(); }
function sibling(store: Selected) { store[1].save(); }`,
    },
    [
      'Function:app.ts:inherited -> Method:app.ts:Narrow.save#0',
      'Function:app.ts:opposite -> Method:app.ts:Other.save#0',
      'Function:app.ts:refined -> Method:app.ts:Narrow.save#0',
      'Function:app.ts:sibling -> Method:app.ts:Entry.save#0',
    ],
    ({ graph }) => {
      assert.ok(graph.getNode('Function:app.ts:ambiguous'));
    },
  );
});

it('expands aliases in every numeric union arm before selecting a captured key', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Entry { save() {} }
class First extends Entry { override save() {} }
class Table { static [key: number]: Entry; static 0: First; }
type Zero = 0;
const key: Zero | 0 = 0;
const nested: (Same | Zero) | Same = 0;
const wide: Same | Broad = 0;
type Same = Zero | (0 | Zero);
type Broad = number;
function direct() { Table[key].save(); }
function repeated() { Table[nested].save(); }
function widened() { Table[wide].save(); }
function shadow(key: number) { Table[key].save(); }`,
    },
    [
      'Function:app.ts:direct -> Method:app.ts:First.save#0',
      'Function:app.ts:repeated -> Method:app.ts:First.save#0',
      'Function:app.ts:widened -> Method:app.ts:Entry.save#0',
      'Function:app.ts:shadow -> Method:app.ts:Entry.save#0',
    ],
    assertCompilerCallSites,
  );
});

it('leaves distinct and unknown captured key alternatives unresolved', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Entry { save() {} }
class First extends Entry { override save() {} }
class Last extends Entry { override save() {} }
class Table { static [key: number]: Entry; static 0: First; static 1: Last; }
type Zero = 0;
type One = 1;
type Cycle = Zero | Cycle;
const different: Zero | One = 0;
const recursive: Cycle | Zero = 0;
function ambiguous() { Table[different].save(); }
function cyclic() { Table[recursive].save(); }`,
    },
    [],
    ({ graph }) => {
      assert.ok(graph.getNode('Function:app.ts:ambiguous'));
      assert.ok(graph.getNode('Function:app.ts:cyclic'));
    },
  );
});

it('checks numeric keys through satisfies at declaration and read sites', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Entry { save() {} }
class First extends Entry { override save() {} }
class Last extends Entry { override save() {} }
const slot = 0 satisfies number;
const tail = ((-1 as const) satisfies number) satisfies -1 | 0;
const wide: number = 0 satisfies number;
class Table {
  static [key: number]: Entry;
  static [slot]: First;
  static [tail]: Last;
}
function direct() { Table[slot].save(); }
function literal() { Table[0].save(); }
function nested() { Table[tail].save(); }
function numeric() { Table[-1].save(); }
function other() { Table[2].save(); }
function shadow(slot: number) { Table[slot].save(); }
function widened() { Table[wide].save(); }`,
    },
    [
      'Function:app.ts:direct -> Method:app.ts:First.save#0',
      'Function:app.ts:literal -> Method:app.ts:First.save#0',
      'Function:app.ts:nested -> Method:app.ts:Last.save#0',
      'Function:app.ts:numeric -> Method:app.ts:Last.save#0',
      'Function:app.ts:other -> Method:app.ts:Entry.save#0',
      'Function:app.ts:shadow -> Method:app.ts:Entry.save#0',
      'Function:app.ts:widened -> Method:app.ts:Entry.save#0',
    ],
    assertCompilerCallSites,
  );
});

it('uses signed constants for computed class keys and preserves the numeric fallback', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Entry { save() {} }
class Minus extends Entry { override save() {} }
class Plus extends Entry { override save() {} }
const negative = - /* signed literal */ 1;
const positive = (+0x2 as const);
const named: -1 = -1;
const wide: number = -1;
class Table {
  static [index: number]: Entry;
  static [negative]: Minus;
  static [positive]: Plus;
}
function minus() { Table[negative].save(); }
function literal() { Table[-1].save(); }
function plus() { Table[positive].save(); }
function decimal() { Table[2].save(); }
function fallback() { Table[0].save(); }
function widened() { Table[-positive].save(); }
function shadowed(negative: number) { Table[negative].save(); }
function negativeAlias() { Table[named].save(); }
function declaredNumber() { Table[wide].save(); }
const grouped = -(1);
function groupedWidth() { Table[grouped].save(); }
const invalid = - -1;
function doubleWidth() { Table[invalid].save(); }`,
    },
    [
      'Function:app.ts:minus -> Method:app.ts:Minus.save#0',
      'Function:app.ts:literal -> Method:app.ts:Minus.save#0',
      'Function:app.ts:plus -> Method:app.ts:Plus.save#0',
      'Function:app.ts:decimal -> Method:app.ts:Plus.save#0',
      'Function:app.ts:fallback -> Method:app.ts:Entry.save#0',
      'Function:app.ts:widened -> Method:app.ts:Entry.save#0',
      'Function:app.ts:shadowed -> Method:app.ts:Entry.save#0',
      'Function:app.ts:negativeAlias -> Method:app.ts:Minus.save#0',
      'Function:app.ts:declaredNumber -> Method:app.ts:Entry.save#0',
      'Function:app.ts:groupedWidth -> Method:app.ts:Entry.save#0',
      'Function:app.ts:doubleWidth -> Method:app.ts:Entry.save#0',
    ],
    assertCompilerCallSites,
  );
});

it('keeps const-asserted numeric keys at their declaration and read sites', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Entry { save() {} }
class Narrow extends Entry { override save() {} }
class Other extends Entry { override save() {} }
const first = (0 as const);
const second = <const>1;
class Table {
  static [slot: number]: Entry;
  static [first]: Narrow;
  static [second]: Other;
}
function exact() { Table[first].save(); }
function alternate() { Table[1].save(); }
function fallback() { Table[2].save(); }
function shadowed(first: 0 | 1) { Table[first].save(); }
declare const key: number;
const unresolved = key as 0 | 1;
function ambiguous() { Table[unresolved].save(); }`,
    },
    [
      'Function:app.ts:exact -> Method:app.ts:Narrow.save#0',
      'Function:app.ts:alternate -> Method:app.ts:Other.save#0',
      'Function:app.ts:fallback -> Method:app.ts:Entry.save#0',
    ],
    ({ graph }) => {
      assert.ok(graph.getNode('Function:app.ts:ambiguous'));
      assert.ok(graph.getNode('Function:app.ts:shadowed'));
    },
  );
});

it('captures each typed local once without copying the whole annotation to every binding', () => {
  const names = Array.from({ length: 32 }, (_, i) => 'item' + i);
  const types = names.map((_, i) => (i % 2 ? 'Blue' : 'Red'));
  const source = 'const [' + names.join(',') + ']: [' + types.join(',') + '] = row;';
  const bindings = emitTsScopeCaptures(source, 'locals.ts').filter(
    (match) => match['@type-binding.annotation'] && match['@type-binding.name'],
  );
  assert.deepEqual(
    bindings.map((match) => match['@type-binding.name'].text),
    names,
  );
  assert.deepEqual(
    bindings.map((match) => match['@type-binding.type'].text.match(/\b(?:Red|Blue)\b/g)),
    types.map((type) => [type]),
  );
  const nested = emitTsScopeCaptures('const [[a], [, b]]: [Pair, Pair] = rows;', 'nested.ts');
  assert.deepEqual(
    nested
      .filter((match) => match['@type-binding.annotation'])
      .map((match) => match['@type-binding.type'].text.match(/\bPair\b/g)),
    [['Pair'], ['Pair']],
  );
});

it('walks deeply nested patterns and constructor literals without recursive stack growth', () => {
  const open = '['.repeat(3000);
  const close = ']'.repeat(3000);
  const source = 'const ' + open + 'leaf' + close + ' = ' + open + 'new Blue()' + close + ';';
  const captures = emitTsScopeCaptures(source, 'locals.ts');
  assert.deepEqual(
    captures
      .filter((match) => match['@type-binding.name']?.text === 'leaf')
      .map((match) => match['@type-binding.type'].text),
    ['Blue'],
  );
});

it('selects a constrained receiver from its declaration and keeps value lookups separate', async () => {
  await assertCachedCalls(
    {
      'decl.ts': `export class Item { save() {} }
export class Box<T> { items!: T; save() {} slice(i: number) {} }
export type Table<T> = { [n: number]: T };
export type Alias = Box<Item>['items'];`,
      'app.ts': `import type { Item, Box, Table, Alias } from './decl.js';
class T { save() {} slice(i: number) {} }
function direct<T extends Box<Item>>(v: T) { v.save(); }
function list<T extends Box<Item>[]>(v: T, xs: T[], t: Table<T>) {
  v.slice(1); xs[0].slice(1); t[0].slice(1);
}
function extract<T extends Box<Item>['items']>(v: T, xs: T[], t: Table<T>) {
  v.save(); xs[0].save(); t[0].save();
}
function element<T extends Box<Item>[][number]>(v: T) { v.save(); }
function alias<T extends Alias>(v: T) { v.save(); }
function concrete<T extends Item>() { new T().save(); }
type Pair<X> = [X, X];
function tuple<T extends Box<Item>['items']>(xs: Pair<T>) { xs[1].save(); }
function array<T extends Box<Item>[]>(xs: T) { xs[0].save(); }`,
    },
    [
      'Function:app.ts:direct -> Method:decl.ts:Box.save#0',
      'Function:app.ts:extract -> Method:decl.ts:Item.save#0',
      'Function:app.ts:extract -> Method:decl.ts:Item.save#0',
      'Function:app.ts:extract -> Method:decl.ts:Item.save#0',
      'Function:app.ts:element -> Method:decl.ts:Box.save#0',
      'Function:app.ts:alias -> Method:decl.ts:Item.save#0',
      'Function:app.ts:concrete -> Class:app.ts:T',
      'Function:app.ts:concrete -> Method:app.ts:T.save#0',
      'Function:app.ts:tuple -> Method:decl.ts:Item.save#0',
      'Function:app.ts:array -> Method:decl.ts:Box.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const item = 'decl.ts#1:20';
      const box = 'decl.ts#2:33';
      assert.deepEqual(
        compilerReport(repoPath).CALLS.sites.map(({ target }) => target),
        [box, item, item, item, box, item, 'app.ts#2:10', 'app.ts#2:0', item, box],
      );
    },
  );
});

it('keeps Vue runtime array keys and JSDoc element resolution separate', async () => {
  await assertCachedCalls(
    {
      'App.vue': `<script setup lang="ts">
class T { save() {} }
class Item { save() {} }
class Box<X> { items!: X; save() {} }
type Pair<U> = [U,U];
function direct<T extends Box<Item>['items']>(xs: Pair<T>) { xs[0].save() }
function array<T extends Box<Item>[]>(xs: T) { xs[0].save() }
function known(xs: Item[]) { xs[0].save() }
function broken(xs: Item[]) { xs[-1].save() }
</script>`,
      'app.js': `class Row { save() {} }
/** @param {Row[]} values */
function direct(values) { values[0].save() }`,
    },
    [
      'Function:App.vue:known -> Method:App.vue:Item.save',
      'Function:app.js:direct -> Method:app.js:Row.save#0',
    ],
  );
});

function assertCompilerCallSites(
  { graph, repoPath, usedWorkerPool }: PipelineResult,
  diagnostics: string[] = [],
) {
  if (!usedWorkerPool) return;
  // The published method identity groups overloads by owner and name. These
  // fixtures have one declaration per method, so compare its exact position.
  const { CALLS, publishedCalls } = compilerReport(repoPath, diagnostics);
  assert.equal(CALLS.sites.length, publishedCalls.length);
  const calls = publishedCalls.map(({ file, start, end, caller }, i) => {
    const site = CALLS.sites[i];
    assert.deepEqual([site.file, site.start, site.end], [file, start, end]);
    return { ...site, caller };
  });
  comparePublishedCalls(calls, locatedCalls(graph), []);
}

it('retains array and tuple owners through parentheses on index results and aliases', async () => {
  await assertCachedCalls(
    {
      'types.ts': `class Item { run() {} }
class Other { run() {} }
export interface Rows { [row: number]: ([Other, Item]) }
export interface Named { 0: (Item[]); 1: ([Other]); 2: (readonly [Item]) }
export type Pair = ((readonly [Item, Other]));
export type List = (Item[]);`,
      'app.ts': `import type { Rows, Named, Pair, List } from './types.js';
class Item { run() {} }
class Other { run() {} }
interface Table { [key: string]: (Item[]) }
interface Frozen { [key: string]: ((readonly [Item, Other])) }
class Dense { [row: number]: (/* result */ readonly Other[]) }
export function array(t: Table) { t['key'][0].run() }
export function tuple(t: Rows) { t[0][1].run() }
export function frozen(t: Frozen) { t['key'][1].run() }
export function member(t: Named) { t[0][1].run() }
export function saved(t: Named) { const row = t[1]; row[0].run() }
export function read(t: Named) { t[2][0].run() }
export function pair(t: Pair) { t[1].run() }
export function list(t: List) { t[0].run() }
export function dense(t: Dense) { t[1][0].run() }`,
    },
    [
      'Function:app.ts:array -> Method:app.ts:Item.run#0',
      'Function:app.ts:frozen -> Method:app.ts:Other.run#0',
      'Function:app.ts:dense -> Method:app.ts:Other.run#0',
      ...['tuple', 'member', 'read', 'list'].map(
        (name) => 'Function:app.ts:' + name + ' -> Method:types.ts:Item.run#0',
      ),
      ...['saved', 'pair'].map(
        (name) => 'Function:app.ts:' + name + ' -> Method:types.ts:Other.run#0',
      ),
    ],
    assertCompilerCallSites,
  );
  await assertCachedCalls(
    {
      'app.ts': `class Item { run() {} }
class Other { run() {} }
interface Rows { [row: number]: ([Other, Item]) }
interface Frozen { [key: string]: ((readonly [Item, Other])) }
interface Mixed { [key: number]: (Item[] | Other[]) }
interface Nullable { [key: number]: ([Item?]) }
interface Different { [key: string]: (string[]) }
type Pair = ([Other, Item]);
type PartialPair = ([Item?]);
export function outside(r: Rows) { r[1][2].run() }
export function invalid(r: Rows) { r['wrong'][1].run() }
export function wrong(t: Frozen) { t['x'][5].run() }
export function ambiguous(t: Mixed) { t[0][0].run() }
export function unchecked(t: Nullable) { t[0][0].run() }
export function scalar(t: Different) { t['x'][0].run() }
export function alias(t: Pair) { t[4].run() }
export function partial(t: PartialPair) { t[0].run() }`,
    },
    [],
    ({ graph, repoPath, usedWorkerPool }) => {
      assert.deepEqual(locatedCalls(graph, new Set(['run'])), []);
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:10:35 TS2532',
          'app.ts:10:40 TS2493',
          'app.ts:11:37 TS7015',
          'app.ts:12:35 TS2532',
          'app.ts:12:42 TS2493',
          'app.ts:14:41 TS2532',
          'app.ts:15:49 TS2339',
          'app.ts:16:33 TS2532',
          'app.ts:16:35 TS2493',
          'app.ts:17:42 TS2532',
        ]);
    },
  );
});

it('destructures indexed arrays without recursive pattern lookups', () => {
  const pattern = '['.repeat(4096) + 'item' + ']'.repeat(4096);
  const source = 'function read(rows: Rows, i: number) { const ' + pattern + ' = rows[i] }';
  const bindings = emitTsScopeCaptures(source, 'read.ts').filter(
    (match) => match['@type-binding.name']?.text === 'item',
  );
  assert.equal(bindings.length, 1);
  assert.ok(bindings[0]['@type-binding.destructured']);
});

it('destructures indexed arrays and tuples at the declaration that owns each slot', async () => {
  await assertCachedCalls(
    {
      'types.ts': `class Item { run() {} }
class Other { run() {} }
export interface Table { 0: Item[]; 1: [Other, Item]; 2: readonly [Item, Other]; 3: [[Item, Other]] }
export interface Rows { [key: number]: ([Item, Other]) }
export interface Matrix { 0: Table }`,
      'app.ts': `import type { Table, Rows, Matrix } from './types.js';
class Item { run() {} }
class Other { run() {} }
export function first(t: Table) { const [x] = t[0]; x.run() }
export function skip(t: Table) { const [, x] = t[1]; x.run() }
export function readonly(t: Table) { const [x, y] = t[2]; x.run(); y.run() }
export function nested(t: Table) { const [[, x]] = t[3]; x.run() }
export function matrix(t: Matrix) { const [x] = t[0][1]; x.run() }
export function many(t: Rows, i: number) { const [x, y] = t[i]; x.run(); y.run() }
export function indexed(t: Table) { const i = 1; const [x] = t[i]; x.run() }
export function inner(t: Table) { const i = 1; { const i = 0; const [x] = t[i]; x.run() } }
export function rest(t: Table) { const [, ...xs] = t[1]; xs[0].run() }`,
    },
    [
      ...['first', 'skip', 'readonly', 'many', 'rest', 'inner'].map(
        (name) => 'Function:app.ts:' + name + ' -> Method:types.ts:Item.run#0',
      ),
      ...['readonly', 'nested', 'matrix', 'many', 'indexed'].map(
        (name) => 'Function:app.ts:' + name + ' -> Method:types.ts:Other.run#0',
      ),
    ],
    assertCompilerCallSites,
  );
  await assertCachedCalls(
    {
      'app.ts': `class Item { run() {} }
class Other { run() {} }
interface Table { 0: Item[]; 1: [Other, Item]; 2: readonly [Item, Other]; 3: [[Item, Other], Item] }
interface Rows { [key:number]: [Item, Other] }
interface List { [key:number]: Item[] }
interface Matrix { 0: Table }
interface NonIterable { 0: { 0: Item } }
interface Bad { 0: [Item?]; 1?: [Other]; 2: [Item] | undefined }
export function object(t: NonIterable) { const [x] = t[0]; x.run() }
export function bad(t: Table) { const [x] = t[4]; x.run() }
export function short(t: Table) { const [,, x] = t[1]; x.run() }
export function optional(t: Bad) { const [x] = t[0]; x.run() }
export function optionalSource(t: Bad) { const [x] = t[1]; x.run() }
export function maybe(t: Bad) { const [x] = t[2]; x.run() }
export function masked(t: Rows, i: number) { { const [i] = t[i]; i.run() } }`,
    },
    [],
    ({ graph, repoPath, usedWorkerPool }) => {
      assert.deepEqual(locatedCalls(graph, new Set(['run'])), []);
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:9:47 TS2488',
          'app.ts:10:44 TS7053',
          'app.ts:11:44 TS2493',
          'app.ts:11:55 TS18048',
          'app.ts:12:53 TS18048',
          'app.ts:13:47 TS2488',
          'app.ts:14:38 TS2488',
          'app.ts:15:54 TS7022',
          'app.ts:15:61 TS2448',
        ]);
    },
  );
});

it('anchors string index results to private declarations at each subsequent slot', async () => {
  const types = `class Item { run() {} }
class Other { run() {} }
type Pair = [Other, Item];
export interface Table { [key: string]: (Item[]); special: [Other]; 'x-y': Other[]; opaque: any }
export interface Rows { [key: string]: Pair }
export interface Frozen { [key: string]: (readonly [Item, Other]) }
export interface Generic<T> { [key: string]: [T, Item] }
export interface Mixed { [key: string]: Item[]; [position: number]: Other[] }
export interface Outer { [key: string]: Table }`;
  const header = `import type { Table, Rows, Frozen, Generic, Mixed, Outer } from './types.js';
class Item { run() {} }
class Other { run() {} }`;
  await assertCachedCalls(
    {
      'types.ts': types,
      'app.ts':
        header +
        `
export function array(t: Table) { t['key'][0].run() }
export function frozen(t: Frozen) { t['key'][1].run() }
export function pair(t: Rows) { t['key'][0].run() }
export function special(t: Table) { t['special'][0].run() }
export function hashed(t: Table) { t['x-y'][0].run() }
export function typed(t: Generic<Other>) { t['key'][0].run() }
export function privateSlot(t: Generic<Other>) { t['key'][1].run() }
export function numeric(t: Mixed) { t['0'][0].run() }
export function key(t: Mixed) { t['key'][0].run() }
export function twice(t: Outer) { t['key']['special'][0].run() }`,
    },
    [
      'Function:app.ts:typed -> Method:app.ts:Other.run#0',
      ...['array', 'privateSlot', 'key'].map(
        (name) => 'Function:app.ts:' + name + ' -> Method:types.ts:Item.run#0',
      ),
      ...['frozen', 'pair', 'special', 'hashed', 'numeric', 'twice'].map(
        (name) => 'Function:app.ts:' + name + ' -> Method:types.ts:Other.run#0',
      ),
    ],
    assertCompilerCallSites,
  );
  await assertCachedCalls(
    {
      'types.ts': types,
      'app.ts':
        header +
        `
export function object(t: Table) { t['toString'][0].run() }
export function constructorKey(t: Table) { t['constructor'][0].run() }
export function opaque(t: Table) { t['opaque'][0].run() }
export function short(t: Table) { t['special'][1].run() }
export function outside(t: Frozen) { t['key'][2].run() }
export function hidden(t: Outer) { t['key']['opaque'][0].run() }`,
    },
    [],
    (result) =>
      assertCompilerCallSites(result, [
        'app.ts:4:35 TS7053',
        'app.ts:5:43 TS7053',
        'app.ts:7:34 TS2532',
        'app.ts:7:47 TS2493',
        'app.ts:8:37 TS2532',
        'app.ts:8:46 TS2493',
      ]),
  );
});

it('keeps indexed object aliases with unsafe property reads unresolved', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Service { ping() { return 1 } }
class Other { ping() { return 2 } }
type Optional<T> = { active?: T };
type Direct = { optional?: Other };
class Bad<T> { static active: Service }
function unsafe(x: Optional<Service>['active']) { return x.ping() }
function invalid(x: Direct['optional']) { return x.ping?.() }
function hidden<T extends { active?: Service }>(x: T['active']) { return x.ping() }
function invalidStatic(x: Bad<string>['active']) { return x?.ping() }
function separate(x: Optional<Service>['active'], y: Direct['optional']) {
  return x?.ping() + y.ping();
}`,
    },
    ['Function:app.ts:separate -> Method:app.ts:Service.ping#0'],
  );
});

it('preserves the exact optional field narrowed by a direct nullish guard', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Service { save() {} }
class Decoy { save() {} }
class Box<T> { item?: Service; value?: T; extra!: Service | undefined }
function direct(x: Box<Decoy>) { if (x.item !== undefined) x.item.save() }
function reversed(x: Box<Service>) { if (undefined !== x.value) x.value.save() }
function exits(x: Box<Service>) { if (x.value === undefined) return; x.value.save() }
function thrown(x: Box<Service | null>) { if (undefined == x.value) throw 0; x.value.save() }
function loose(x: Box<Service | null>) { if (x.value != undefined) x.value.save() }
function voided(x: Box<Decoy>) { if (x.item !== void 0) x.item.save() }
function typed(x: Box<Decoy>) { if (typeof x.item !== "undefined") x.item.save() }
function alternate(x: Box<Decoy>) { if (!x.item) return; else x.item.save() }
function branch(x: Box<Decoy>) { return x.item ? x.item.save() : 0 }
function otherwise(x: Box<Service>) { return !x.value ? 0 : x.value.save() }
function pair(x: Box<Service | null>) { if (x.value !== null && x.value !== undefined) x.value.save() }
function pairExit(x: Box<Service | null>) { if (x.value === null || x.value === undefined) return; x.value.save() }
function indexed(x: Box<Decoy>['item']) { if (x !== undefined) x.save() }
function alias(x: Box<Service | null>['value']) { if (x != undefined) x.save() }
function union(x: Box<Decoy>['extra']) { if (x !== undefined) x.save() }
function destructured({x}: {x: Service | undefined}) { if (x !== undefined) x.save() }
function tuple([x]: [Service?]) { if (x !== undefined) x.save() }`,
    },
    [
      'direct',
      'reversed',
      'exits',
      'thrown',
      'loose',
      'voided',
      'typed',
      'alternate',
      'branch',
      'otherwise',
      'pair',
      'pairExit',
      'indexed',
      'alias',
      'union',
      'destructured',
      'tuple',
    ].map((name) => 'Function:app.ts:' + name + ' -> Method:app.ts:Service.save#0'),
    assertCompilerCallSites,
  );
});

it('rejects partial nullish tests, shadowed undefined and writes that invalidate field guards', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Service { save() {} }
class Decoy { save() {} }
class Box<T> { item?: Service; value?: T; extra!: Service | undefined }
function nullable(x: Box<Service | null>) { if (x.value !== undefined) x.value.save() }
function strictNull(x: Box<Decoy>) { if (x.item !== null) x.item.save() }
function strictType(x: Box<Service | null>) { if (typeof x.value !== "undefined") x.value.save() }
function shadow(x: Box<Service>, undefined: Decoy) { if (x.value !== undefined) x.value.save() }
function shadowExit(x: Box<Decoy>, undefined: Decoy) { if (undefined == x.item) return; x.item.save() }
function sideEffect(x: Box<Decoy>) { if (x.item !== void (x.item = undefined)) x.item.save() }
function different(x: Box<Service | null>, y: Box<Service>) { if (x.value !== null && y.value !== undefined) x.value.save() }
function rewritten(x: Box<Decoy>) { if (x.extra === undefined) return; x.extra = undefined; x.extra.save() }
function changed(x: Box<Service>) { if (x.value !== undefined && (x.value = undefined)) x.value.save() }
function alternate(x: Box<Decoy>) { return x.item ? 0 : x.item.save() }
function indexed(x: Box<Service | null>['value']) { if (x !== undefined) x.save() }
function explicit(x: Box<Decoy>['extra']) { if (x !== null) x.save() }
function destructured({x}: {x: Service | null | undefined}) { if (x !== undefined) x.save() }`,
    },
    [],
  );
});

it('checks the instance declaration when a static field has the same name', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Red { save() {} }
class Green { save() {} }
class Base {
  static left: Red;
  left!: Green;
  right!: Green;
  private static right: Red;
  static maybe: Red;
  maybe?: Green;
}
function first(x: Base) { x.left.save() }
function last(x: Base) { x.right.save() }
function safe(x: Base) { x.maybe?.save() }`,
    },
    ['first', 'last', 'safe'].map(
      (name) => 'Function:app.ts:' + name + ' -> Method:app.ts:Green.save#0',
    ),
    assertCompilerCallSites,
  );
  await assertCachedCalls(
    {
      'app.ts': `class Red { save() {} }
class Green { save() {} }
class Base {
  static left: Red;
  private left!: Green;
  protected right!: Green;
  static right: Red;
  static maybe: Red;
  maybe?: Green;
}
function first(x: Base) { x.left.save() }
function last(x: Base) { x.right?.save() }
function unsafe(x: Base) { x.maybe.save() }`,
    },
    [],
  );
});

it('withholds calls through optional and restricted fields without an access proof', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Product { save() {} }
class Other { save() {} }
class Holder<T> {
  readonly item!: Product;
  protected hidden!: Product;
  private secret!: Product;
  static shared: Product;
  maybe?: T;
  optional?: Product;
  rest!: T;
}
class Child extends Holder<Other> {
  sub(base: Holder<Other>) { base.hidden.save() }
}
interface Entry<T> { optional?: T; fixed:Product; value:T }
function unknown(x: Holder<Other>['maybe']){ x.save() }
function maybe(x:Holder<Other>){ x.maybe.save() }
function fixed(x:Holder<Other>){ x.optional.save() }
function unguarded(x: Holder<Other>['optional']) { x.save() }
function hidden(x:Holder<Other>){ x.hidden.save() }
function secret(x:Holder<Other>){ x.secret.save() }
function shared(x:Holder<Other>){ x.shared.save() }
function staticKey(x:Holder<Other>['shared']) { x?.save() }
function noSignature(x:Entry<Other>) { x.optional.save() }
function mixed(x: Holder<Other | undefined>) { x.rest.save() }
function notSame(x:Holder<Other>, y:Holder<Other>) { if(x.maybe) y.maybe.save() }
function rebound(x:Holder<Other>) { if(x.optional) { x.optional = undefined; x.optional.save() } }`,
    },
    [],
  );
});

it('resolves array and tuple element aliases at their declarations on replay', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `class Hidden { save() {} }
export type Public = Hidden;
export type Pair = [Public];`,
      'app.ts': `import type { Public, Pair } from './lib.js';
class Hidden { save() {} }
class Other { save() {} }
type Local = Other;
type Second = Local;
function local(xs: [Second]) { xs[0].save(); }
function direct(xs: Local[]) { xs[0].save(); }
function imported(xs: Public[]) { xs[0].save(); }
function nested(xs: Pair) { xs[0].save(); }`,
    },
    [
      ...['local', 'direct'].map((name) => `Function:app.ts:${name} -> Method:app.ts:Other.save#0`),
      ...['imported', 'nested'].map(
        (name) => `Function:app.ts:${name} -> Method:lib.ts:Hidden.save#0`,
      ),
    ],
    (result) => {
      assert.ok(result.graph.getNode('Method:app.ts:Hidden.save#0'));
      assertCompilerCallSites(result);
    },
  );
});

it('rejects missing, wrapped and ambiguous indexed aliases on replay', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Item { save() {} }
type Local = Item;
type Mixed = Local | string;
function absent(xs: [Local?]) { xs[0].save(); }
function wrapped(xs: [[Local]]) { xs[0].save(); }
function ambiguous(xs: Mixed[]) { xs[0].save(); }`,
    },
    [],
    ({ graph, repoPath, usedWorkerPool }) => {
      assert.ok(graph.getNode('Method:app.ts:Item.save#0'));
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:4:32 TS2532',
          'app.ts:5:40 TS2339',
          'app.ts:6:40 TS2339',
        ]);
    },
  );
});

it('prefers a nearer type declaration to an outer parameter with the same name', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Item { save() {} }
class Other { save() {} }
class Box<V> { item!: V }
class T { save() {} }
function outer<T extends Box<Item>['item']>() {
  function local() {
    class T { save() {} }
    function read(v: T, xs: [T], ys: T[]) { v.save(); xs[0].save(); ys[0].save() }
  }
  function shadow() {
    type T = Other;
    function call(v: T, xs: [T], ys: T[]) { v.save(); xs[0].save(); ys[0].save() }
  }
  function original(v: T) { const T = 0; v.save() }
}
function nested<T extends Item[]>() {
  function local() {
    class T { [key: number]: Other }
    function read(xs: T) { xs[0].save() }
  }
  function shadow() {
    type T = Other[];
    function call(xs: T) { xs[0].save() }
  }
  function original(xs: T) { xs[0].save() }
}
function forward<T extends Item, U extends T>(xs: U[]) { xs[0].save() }`,
    },
    [
      ...Array(3).fill('Function:app.ts:outer.local@5:2.read@7:4 -> Method:app.ts:T@6:4.save#0'),
      ...Array(3).fill('Function:app.ts:outer.shadow@9:2.call@11:4 -> Method:app.ts:Other.save#0'),
      'Function:app.ts:outer.original@13:2 -> Method:app.ts:Item.save#0',
      'Function:app.ts:nested.local@16:2.read@18:4 -> Method:app.ts:Other.save#0',
      'Function:app.ts:nested.shadow@20:2.call@22:4 -> Method:app.ts:Other.save#0',
      'Function:app.ts:nested.original@24:2 -> Method:app.ts:Item.save#0',
      'Function:app.ts:forward -> Method:app.ts:Item.save#0',
    ],
    assertCompilerCallSites,
  );
});

it('distinguishes constrained array elements from named properties through key aliases', async () => {
  await assertCachedCalls(
    {
      'decl.ts': `export class Item { save() {} }
export class Box<V> { item!: V }
export type Length = 'length';
export type First = '0';`,
      'app.ts': `import type * as api from './decl.js';
import type { Length } from './decl.js';
class Item { save() {} toFixed(n: number) {} }
class T { save() {} }
type Len = Length;
type Key = keyof Pick<unknown[], 'length'>;
function array<T extends Item[]>(xs: T, a: Len, b: Key, c: api.First) {
  xs[a].toFixed(1); xs[b].toFixed(1); xs[c].toFixed(1);
}
function values<T extends Item>(xs: T[], k: Length) { xs[k].toFixed(1); xs[0].toFixed(1) }
function rebind<U extends Item, T extends U[]>(xs: T) { xs[0].save() }
function named<T extends Array<Item>>(xs: T) { xs[0].save() }
function direct<T extends api . Item>(v: T) { v.save() }
function qualified<T extends api.Box<api . Item>['item']>(v: T) { v.save() }
function readonlyArray<T extends ReadonlyArray<api . Item>>(xs: T) { xs[0].save() }`,
    },
    [
      'Function:app.ts:array -> Method:app.ts:Item.toFixed#1',
      'Function:app.ts:values -> Method:app.ts:Item.toFixed#1',
      'Function:app.ts:rebind -> Method:app.ts:Item.save#0',
      'Function:app.ts:named -> Method:app.ts:Item.save#0',
      'Function:app.ts:direct -> Method:decl.ts:Item.save#0',
      'Function:app.ts:qualified -> Method:decl.ts:Item.save#0',
      'Function:app.ts:readonlyArray -> Method:decl.ts:Item.save#0',
    ],
    assertCompilerCallSites,
  );
});

it('indexes applied tuple spreads in the scopes of their arguments and fixed slots', async () => {
  await assertCachedCalls(
    {
      'decl.ts': `class Hidden { save() {} }
class T { save() {} }
export type Duo<T> = [T, T];
export type Mixed<T> = [Hidden, ...Duo<T>];
export class Base { save() {} }`,
      'app.ts': `import type { Duo as Pair, Mixed, Base } from './decl.js';
class Red { save() {} }
class Blue { save() {} }
class Hidden { save() {} }
type Duo<T> = [Red, T];
type Extended<X> = [Red, ...Pair<X>];
function direct(xs: [Red, ...Pair<Blue>]) { xs[0].save(); xs[1].save(); xs[2].save(); }
function forwarded(xs: Extended<Blue>) { xs[2].save(); }
function nested(xs: readonly [Red, ...Mixed<Blue>]) { xs[1].save(); xs[2].save(); }
function local(xs: [Blue, ...Duo<Blue>]) { xs[1].save(); }
function constrained<Blue extends Red>(xs: [Red, ...Pair<Blue>]) { xs[1].save(); }
function outer<T extends Base>(xs: Extended<T>) {
  class Base { save() {} }
  xs[1].save();
  function inner<T extends Red>() { xs[2].save(); }
}`,
    },
    [
      'Function:app.ts:direct -> Method:app.ts:Red.save#0',
      'Function:app.ts:direct -> Method:app.ts:Blue.save#0',
      'Function:app.ts:direct -> Method:app.ts:Blue.save#0',
      'Function:app.ts:forwarded -> Method:app.ts:Blue.save#0',
      'Function:app.ts:nested -> Method:decl.ts:Hidden.save#0',
      'Function:app.ts:nested -> Method:app.ts:Blue.save#0',
      'Function:app.ts:local -> Method:app.ts:Red.save#0',
      'Function:app.ts:constrained -> Method:app.ts:Red.save#0',
      'Function:app.ts:outer -> Method:decl.ts:Base.save#0',
      'Function:app.ts:outer.inner@14:2 -> Method:decl.ts:Base.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const red = 'app.ts#2:12';
      const blue = 'app.ts#3:13';
      const base = 'decl.ts#5:20';
      assert.deepEqual(
        compilerReport(repoPath).CALLS.sites.map(({ target }) => target),
        [red, blue, blue, blue, 'decl.ts#1:15', blue, red, red, base, base],
      );
    },
  );
});

it('uses the applied arguments of tuple spreads and declines uncertain slots on replay', async () => {
  await assertCachedCalls(
    {
      'decl.ts': `class Hidden { save() {} }
export type Pair<T> = [T, T];
export type Maybe<T> = [T, T?];
export type Mixed<T> = [T, Hidden, T];`,
      'app.ts': `import type { Pair, Maybe, Mixed } from './decl.js';
class Blue { save() {} }
class Red { save() {} }
class Hidden { save() {} }
class T { save() {} }
type Loop<T> = [...Loop<T>];
function local(pair: Pair<Blue>) { const [, ...rest] = pair; rest[0].save(); }
function spread([, item]: [Red, ...Pair<Blue>]) { item.save(); }
function guarded([, ...tail]: Maybe<Red>) { tail[0]?.save(); }
function unsafe([, ...tail]: Maybe<Red>) { tail[0].save(); }
function outside([, ...tail]: Pair<Blue>) { tail[1].save(); }
function shadow<Blue>([, ...tail]: Pair<Blue>) { tail[0].save(); }
function union([, ...tail]: Pair<Blue | Red>) { tail[0].save(); }
function recursive([item]: [...Loop<Blue>]) { item.save(); }
function hidden([...rest]: Mixed<Blue>) { rest[1].save(); }
function visible([...rest]: Mixed<Blue>) { rest[2].save(); }
type Indexed<T> = { [n: number]: T };
function guardedIndex(xs: [Red, ...Maybe<Blue>]) { xs[2]?.save(); }
function unsafeIndex(xs: [Red, ...Maybe<Blue>]) { xs[2].save(); }
function outsideIndex(xs: [Red, ...Pair<Blue>]) { xs[3].save(); }
function shadowIndex<Blue>(xs: [Red, ...Pair<Blue>]) { xs[1].save(); }
function invalidIndex(xs: [Red, ...Pair<Blue, Red>]) { xs[1].save(); }
function numericIndex(xs: [Red, ...Indexed<Blue>]) { xs[1].save(); }
function cyclicIndex(xs: [Red, ...Loop<Blue>]) { xs[1].save(); }
class Box<T> { save() {} }
function uncertain<T extends Box<Blue> | Red>(xs: Pair<T>) { xs[0].save(); }
function composite<T extends Blue & Red>(xs: [T]) { xs[0].save(); }
function unconstrained<T>(v: T, xs: T[], d: Indexed<T>) { v.save(); xs[0].save(); d[0].save(); }
function arrayBound<T extends Box<Blue>[]>(v: T, xs: T[]) { v.save(); xs[0].save(); }
function unionBound<T extends Box<Blue> | Red>(v: T, xs: T[]) { v.save(); xs[0].save(); }`,
    },
    [
      'Function:app.ts:local -> Method:app.ts:Blue.save#0',
      'Function:app.ts:spread -> Method:app.ts:Blue.save#0',
      'Function:app.ts:guarded -> Method:app.ts:Red.save#0',
      'Function:app.ts:visible -> Method:app.ts:Blue.save#0',
      'Function:app.ts:guardedIndex -> Method:app.ts:Blue.save#0',
    ],
  );
});

it('keeps imported array rest bindings in their original scope', async () => {
  await assertCachedCalls(
    {
      'decl.ts': `class Item { save() {} }
class Decoy { save() {} }
type Alias = Decoy[];
export type Rows = Item[];
export type Frozen = readonly Item[];
export type Forward<T> = ReadonlyArray<T>;
export type Nested = [Rows];`,
      'app.ts': `import type { Rows as Alias, Frozen as Renamed, Forward, Nested } from './decl.js';
class Item { save() {} }
function typed(rows: Alias) { const [...rest]: Alias = rows; rest[0].save(); }
function inferred(rows: Alias) { const [, ...rest] = rows; rest[0].save(); }
function formal([...rest]: Renamed) { rest[0].save(); }
function spread([, ...rest]: [string, ...Alias]) { rest[0].save(); }
function nested([[...rest]]: Nested) { rest[0].save(); }
function applied([...rest]: Forward<Item>) { rest[0].save(); }`,
    },
    [
      ...['typed', 'inferred', 'formal', 'spread', 'nested'].map(
        (name) => 'Function:app.ts:' + name + ' -> Method:decl.ts:Item.save#0',
      ),
      'Function:app.ts:applied -> Method:app.ts:Item.save#0',
    ],
  );
});

it('projects built-in arrays in generic tuple slots without capturing shadowed names', async () => {
  await assertCachedCalls(
    {
      'decl.ts': `class Blue { save() {} }
class T { save() {} }
export type Matrix<T> = [Array<T>, ReadonlyArray<T>];
export type Table<T> = [Array<Array<T>>];`,
      'app.ts': `import type { Matrix, Table } from './decl.js';
class Blue { save() {} }
class Red { save() {} }
function mutable([row]: Matrix<Blue>) { row[0].save(); }
function immutable([, row]: Matrix<Red>) { row[0].save(); }
function first(rows: Matrix<Blue>) { const [row] = rows; row[0].save(); }
function local(rows: Matrix<Blue>) { const [, row] = rows; row[0].save(); }
function nested([row]: Table<Red>) { row[0][0].save(); }
function indirect(rows: Matrix<Blue>) { rows[0][0].save(); }
function shadow<Blue>([row]: Matrix<Blue>) { row[0].save(); }
function mixed([row]: Matrix<Blue | Red>) { row[0].save(); }`,
      'consumer.ts': `import type { Matrix } from './decl.js';
class Blue { save() {} }
class Decoy { save() {} }
type Array<T> = [Decoy];
type ReadonlyArray<T> = [Decoy];
function hidden([row]: Matrix<Blue>) { row[0].save(); }
function hiddenReadonly([, row]: Matrix<Blue>) { row[0].save(); }
type Own<T> = [Array<T>, ReadonlyArray<T>];
function own([row]: Own<Blue>) { row[0].save(); }
function ownReadonly([, row]: Own<Blue>) { row[0].save(); }`,
    },
    [
      'Function:app.ts:mutable -> Method:app.ts:Blue.save#0',
      'Function:app.ts:immutable -> Method:app.ts:Red.save#0',
      'Function:app.ts:first -> Method:app.ts:Blue.save#0',
      'Function:app.ts:local -> Method:app.ts:Blue.save#0',
      'Function:app.ts:nested -> Method:app.ts:Red.save#0',
      'Function:app.ts:indirect -> Method:app.ts:Blue.save#0',
      'Function:consumer.ts:hidden -> Method:consumer.ts:Blue.save#0',
      'Function:consumer.ts:hiddenReadonly -> Method:consumer.ts:Blue.save#0',
      'Function:consumer.ts:own -> Method:consumer.ts:Decoy.save#0',
      'Function:consumer.ts:ownReadonly -> Method:consumer.ts:Decoy.save#0',
    ],
  );
});

it('keeps a defaulted Map key in the first slot and its value in the second', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Key { save() {} }
class Value { save() {} }
class Decoy { save() {} }
export function defaults(entries: Map<Key, Value>) {
  for (const [key = new Key(), value,] of entries) {
    key.save();
    value.save();
  }
}
export function uncertain(entries: Map<Key | undefined, Value>) {
  for (const [key = new Decoy(), value] of entries) { key.save(); value.save(); }
}`,
    },
    [
      'Function:app.ts:defaults -> Class:app.ts:Key',
      'Function:app.ts:defaults -> Method:app.ts:Key.save#0',
      'Function:app.ts:defaults -> Method:app.ts:Value.save#0',
      'Function:app.ts:uncertain -> Class:app.ts:Decoy',
      'Function:app.ts:uncertain -> Method:app.ts:Value.save#0',
    ],
  );
});

it('retains the declared tuple receiver when its default constructs a subclass', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class A { save() {} }
export class B extends A { override save() {} }
export type Pair = [A];`,
      'app.ts': `import { A as Parent, B as Derived, type Pair } from './lib.js';
class A { save() {} }
class B extends A { override save() {} }
class Compatible { save() {} }
declare const saved: Compatible;
declare function make(): Compatible;
declare function fallback(): Compatible | undefined;
function guarded([x = fallback()]: [A | undefined]) { x?.save(); }
function annotated(pair: [A]) { const [x = make()]: [A] = pair; x.save(); }
function assigned(pair: [A | undefined]) {
  const [x = new Compatible()]: [A | undefined] = pair;
  x.save();
}
function competing([x = make()]: [A | B]) { x.save(); }
function structural([x = new Compatible()]: [A]) { x.save(); }
function instance([x = saved]: readonly [slot: A]) { x.save(); }
function factory([x = make()]: [A]) { x.save(); }
function undefinedSlot([x = new Compatible()]: [A | undefined]) { x.save(); }
function nullable([x = new Compatible()]: [A | null]) { x?.save(); }
function required([x = new B()]: [A]) { x.save(); }
function imported([x = new Derived()]: Pair) { x.save(); }
function optional([x = new Derived()]: [Parent?]) { x.save(); }
function maybe([x = new Derived()]: [Parent | undefined]) { x.save(); }
function local(pair: Pair) { const [x = new Derived()] = pair; x.save(); }
function unknown([x = new B()]: [any]) { x.save(); }`,
    },
    [
      'Function:app.ts:guarded -> Function:app.ts:fallback',
      'Function:app.ts:guarded -> Method:app.ts:A.save#0',
      'Function:app.ts:annotated -> Function:app.ts:make',
      'Function:app.ts:annotated -> Method:app.ts:A.save#0',
      'Function:app.ts:assigned -> Class:app.ts:Compatible',
      'Function:app.ts:assigned -> Method:app.ts:A.save#0',
      'Function:app.ts:competing -> Function:app.ts:make',
      'Function:app.ts:structural -> Class:app.ts:Compatible',
      'Function:app.ts:structural -> Method:app.ts:A.save#0',
      'Function:app.ts:instance -> Method:app.ts:A.save#0',
      'Function:app.ts:factory -> Function:app.ts:make',
      'Function:app.ts:factory -> Method:app.ts:A.save#0',
      'Function:app.ts:undefinedSlot -> Class:app.ts:Compatible',
      'Function:app.ts:undefinedSlot -> Method:app.ts:A.save#0',
      'Function:app.ts:nullable -> Class:app.ts:Compatible',
      'Function:app.ts:nullable -> Method:app.ts:A.save#0',
      'Function:app.ts:required -> Class:app.ts:B',
      'Function:app.ts:required -> Method:app.ts:A.save#0',
      'Function:app.ts:imported -> Class:lib.ts:B',
      'Function:app.ts:imported -> Method:lib.ts:A.save#0',
      'Function:app.ts:optional -> Class:lib.ts:B',
      'Function:app.ts:optional -> Method:lib.ts:A.save#0',
      'Function:app.ts:maybe -> Class:lib.ts:B',
      'Function:app.ts:maybe -> Method:lib.ts:A.save#0',
      'Function:app.ts:local -> Class:lib.ts:B',
      'Function:app.ts:local -> Method:lib.ts:A.save#0',
      'Function:app.ts:unknown -> Class:app.ts:B',
    ],
    ({ graph }) => {
      assert.deepEqual(
        [...graph.iterRelationshipsByType('EXTENDS')]
          .map(({ sourceId, targetId }) => sourceId + ' -> ' + targetId)
          .sort(),
        ['Class:app.ts:B -> Class:app.ts:A', 'Class:lib.ts:B -> Class:lib.ts:A'],
      );
    },
  );
});

it('keeps nullish tuple defaults tied to each guarded read', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class A { save() {} }
class B { save() {} }
declare function maybe(): B | undefined;
declare function absent(): undefined;
declare function empty(): null;
function explicit(pair: [A | undefined]) {
  const [x = maybe()]: [A | undefined] = pair;
  x?.save();
}
function guarded(pair: [A | null]) {
  const [x = new B()]: [A | null] = pair;
  if (x !== null) x.save();
}
function inferred(pair: [A | null]) { const [x = empty()] = pair; x?.save(); }
function missing(pair: [A | undefined]) { const [x = absent()] = pair; x?.save(); }
function literal(pair: [A | undefined]) { const [x = undefined] = pair; x?.save(); }
function unary(pair: [A | undefined]) { const [x = void 0] = pair; x?.save(); }
function optional(pair: [A?]) { const [x = undefined] = pair; x?.save(); }
function unguarded(pair: [A?]) { const [x = undefined] = pair; x.save(); }
function unchecked(pair: [A | undefined]) { const [x = absent()] = pair; x.save(); }
function ambiguous(pair: [A | undefined]) { const [x = maybe()] = pair; x?.save(); }
function shadowed(pair: [A | undefined], undefined: B) {
  const [x = undefined] = pair;
  x?.save();
}
function partial(pair: [A | null | undefined]) {
  const [x = maybe()]: [A | null | undefined] = pair;
  if (x !== null) x.save();
}`,
    },
    [
      'Function:app.ts:explicit -> Function:app.ts:maybe',
      'Function:app.ts:guarded -> Class:app.ts:B',
      'Function:app.ts:inferred -> Function:app.ts:empty',
      'Function:app.ts:missing -> Function:app.ts:absent',
      'Function:app.ts:unchecked -> Function:app.ts:absent',
      'Function:app.ts:ambiguous -> Function:app.ts:maybe',
      'Function:app.ts:partial -> Function:app.ts:maybe',
      ...['explicit', 'guarded', 'inferred', 'missing', 'literal', 'unary', 'optional'].map(
        (name) => 'Function:app.ts:' + name + ' -> Method:app.ts:A.save#0',
      ),
    ],
    ({ graph }) => {
      assert.ok(graph.getNode('Method:app.ts:B.save#0'));
    },
  );
});

it('checks tuple initializers at the declaration before removing undefined', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Box { save() {} }
export type Row = [Box];
export type Empty = Box | undefined;
export type Nullable = Box | null;`,
      'app.ts': `import { Box as Item, type Row, type Empty, type Nullable } from './lib.js';
class Box { save() {} }
class Other { save() {} }
class Mixed { save(id: string) {} }
declare const stored: Other;
declare function make(): Other;
declare function maybe(): Other | undefined;
function direct([x = make()]: [Item | undefined]) { x.save(); }
function assigned(row: [Item | undefined]) {
  const [x = stored]: [Item | undefined] = row;
  x.save();
}
function slot([x = make()]: [v?: Item]) { x.save(); }
function guarded([x = maybe()]: [Item?]) { x?.save(); }
function compatible([x = new Other()]: [Item?]) { x.save(); }
function repeated(...[x = new Other()]: Item[]) { x.save(); }
function alias([x = new Other()]: Row) { x.save(); }
function defined([x = new Other()]: [Empty]) { x.save(); }
function stillNull([x = new Other()]: [Nullable]) { x.save(); }
function wrong([x = new Mixed()]: [Item?]) { x.save(); }
function unchecked([x = maybe()]: [Item?]) { x.save(); }
function competing(row: [Item | undefined]) { const [x = make()] = row; x?.save(); }
function hidden(make: () => Other | undefined, [x = make()]: [Item | undefined]) { x.save(); }
function constrained<T extends Item>([x = stored as T]: [T]) { x.save(); }
function unbounded<Box>([x]: [Box]) { x.save(); }`,
    },
    [
      ...['direct', 'slot', 'competing'].map(
        (name) => 'Function:app.ts:' + name + ' -> Function:app.ts:make',
      ),
      ...['guarded', 'unchecked'].map(
        (name) => 'Function:app.ts:' + name + ' -> Function:app.ts:maybe',
      ),
      ...['compatible', 'repeated', 'alias', 'defined', 'stillNull'].map(
        (name) => 'Function:app.ts:' + name + ' -> Class:app.ts:Other',
      ),
      'Function:app.ts:wrong -> Class:app.ts:Mixed',
      ...[
        'direct',
        'assigned',
        'slot',
        'guarded',
        'compatible',
        'repeated',
        'alias',
        'defined',
        'constrained',
      ].map((name) => 'Function:app.ts:' + name + ' -> Method:lib.ts:Box.save#0'),
    ],
    ({ graph }) => {
      assert.ok(graph.getNode('Method:app.ts:Box.save#0'));
    },
  );
});

it('requires evidence for defaults and refuses optional paths through unresolved owners', async () => {
  await assertCachedCalls(
    {
      'owners.ts': 'export class Red { save() {} } export type Slot = [Red?];',
      'app.ts': `import type { Slot } from './owners.js';
class Red { red = true; save() {} }
class Blue { blue = true; save() {} }
type Pair = [Red, Blue];
declare function maybe(): Red | undefined;
function possiblyMissing(pair: [Red | undefined]) {
  const [r = maybe()]: [Red | undefined] = pair;
  r.save();
}
function possiblyNull(pair: [Red | null]) { const [r = new Red()]: [Red | null] = pair; r.save(); }
function defaultObject([r = {}]: [Red?]) { r.save(); }
function localDefaultObject(pair: [Red?]) { const [r = {}] = pair; r?.save(); }
function defaultOther([r = new Blue()]: [Red?]) { r.save(); }
function defaultIteration(rows: [Red?][]) { for (const [r = new Blue()] of rows) r?.save(); }
function defaultShadow([r = new Red()]: Slot) { r.save(); }
function typedDefaultOther(pair: [Red?]) { const [r = new Blue()]: [Red?] = pair; r.save(); }
function optionalConflict(pair: [Red?]) { const [r = new Blue()] = pair; r.save(); }
function optionalNested([[r]]: [Pair?]) { r.save(); }
function optionalParent(pair: [Pair?]) { const [[r]] = pair; r.save(); }`,
    },
    [
      'Function:app.ts:possiblyMissing -> Function:app.ts:maybe',
      'Function:app.ts:possiblyNull -> Class:app.ts:Red',
      'Function:app.ts:defaultOther -> Class:app.ts:Blue',
      'Function:app.ts:defaultIteration -> Class:app.ts:Blue',
      'Function:app.ts:defaultShadow -> Class:app.ts:Red',
      'Function:app.ts:typedDefaultOther -> Class:app.ts:Blue',
      'Function:app.ts:optionalConflict -> Class:app.ts:Blue',
    ],
  );
});

async function projectedIndexResults(root: string) {
  const projected: (string | undefined)[] = [];
  const result = await runPipelineFromRepo(root, () => {}, {
    workerPoolSize: 1,
    onScopeResolved({ parsedFiles, indexes }) {
      for (const site of parsedFiles[0].referenceSites) {
        if (site.kind !== 'call') continue;
        const step = decodeReceiverChain(site.receiverChain)?.steps[0];
        const pair = indexes.scopeTree.getScope(site.inScope)?.typeBindings.get('pair');
        assert.ok(step?.kind === 'index' && pair);
        const route = indexAccessRoute(step.operand, site, indexes, pair);
        projected.push(tsElementType(pair.declaredSpelling ?? pair.rawName, route));
      }
    },
  });
  return { projected, result };
}

it('refuses type parameters shadowing the only named class in optional tuple indices', async (t) => {
  const source = `class Red { save() {} }
type Optional<T> = [T?];
function optionalShadow<Red>(pair: [Red?]) { pair[0]?.save(); }
function optionalAliasShadow<Red>(pair: Optional<Red>) { pair[0]?.save(); }`;
  await assertCachedCalls({ 'app.ts': source }, []);
  // A later dispatch guard can mask a wrong type selected by the provider.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-tuple-shadow-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'app.ts'), source);
  const { projected } = await projectedIndexResults(root);
  assert.deepEqual(projected, [undefined, undefined]);
});

it('uses the declared enum slot only with the right guard and binding on cold and replayed graphs', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Service { save() {} }
class Decoy { save() {} }
enum Slot { First = 0, Last = 1, Missing = 3 }
type Selection = [Service, Decoy?];
function valid(pair: Selection) { pair[Slot.Last]?.save(); }
function unguarded(pair: Selection) { pair[Slot.Last].save(); }
function wrong(pair: Selection) { pair[Slot.Missing]?.save(); }
function dynamic(pair: Selection, key: 0 | 1) { pair[key]?.save(); }
function shadow(pair: Selection, Slot: { First: number }) { pair[Slot.First]?.save(); }
function nested(items: [[Service, Decoy]], key: 0 | 1) { items[0][key].save(); }`,
    },
    ['Function:app.ts:valid -> Method:app.ts:Decoy.save#0'],
  );
});

it('keeps optional guards, enum bindings and type arguments tied to their own scope', async () => {
  await assertCachedCalls(
    {
      'owners.ts': `class Hidden { save() {} }
class T { save() {} }
export type Rows = [[Hidden]?];
export type Piece<T> = [T];
export type Parts<T> = Array<Piece<T>>;
export type Mixed<T> = Array<[T[], Hidden]>;
export class Cell<T> { [index: number]: T; }
export type Cells<T> = Array<Cell<T>>;`,
      'app.ts': `import type { Rows, Parts, Piece, Mixed, Cells, Cell } from './owners.js';
class Hidden { save() {} }
class T { save() {} }
enum Slot { First = 0 }
function guarded(xs: Rows) { xs[Slot.First]?.[0].save(); }
function grouped(xs: Rows) { (xs[0]?.[Slot.First])?.save(); }
function unguarded(xs: Rows) { xs[Slot.First][0].save(); }
function brokenChain(xs: Rows) { (xs[0]?.[0]).save(); }
function shadowed(xs: Rows, Slot: { First: number }) { xs[Slot.First]?.[0].save(); }
function exact(xs: Parts<Hidden>) { const [piece] = xs; piece[0].save(); }
function direct([entry]: Piece<Hidden>) { entry.save(); }
function parameter<Hidden>([entry]: Piece<Hidden>) { entry.save(); }
function unknown<Hidden>(xs: Parts<Hidden>) { const [piece] = xs; piece[0].save(); }
function indirect<Hidden>(xs: Parts<Hidden>) { xs[0][0].save(); }
function mixed<Hidden>(xs: Mixed<Hidden>) { const [row] = xs; row[0][0].save(); }
function sibling<Hidden>(xs: Mixed<Hidden>) { const [row] = xs; row[1].save(); }
function cell<Hidden>(xs: Cells<Hidden>) { const [entry] = xs; entry[0].save(); xs[0][0].save(); }`,
    },
    [
      'Function:app.ts:guarded -> Method:owners.ts:Hidden.save#0',
      'Function:app.ts:grouped -> Method:owners.ts:Hidden.save#0',
      'Function:app.ts:exact -> Method:app.ts:Hidden.save#0',
      'Function:app.ts:direct -> Method:app.ts:Hidden.save#0',
      'Function:app.ts:sibling -> Method:owners.ts:Hidden.save#0',
    ],
  );
});

it('projects only the required public field of a proven generic receiver', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Product { save() {} }
class Other { save() {} }
class T { save() {} }
class Box<T> { value!: T; }
class Optional<T> { value?: T; }
class Readable<T> { readonly value!: T; }
class Secret<T> { private readonly value!: T; }
class Protected<T> { protected value!: T; }
class Mixed<T> { value!: T | Other; }
class Static<T> { static value: Other; }
type Boxes<T> = Array<Box<T>>;
function exact(box: Box<Product>) { box.value.save(); }
function readonlyField(box: Readable<Product>) { box.value.save(); }
function shadow<Product>(box: Box<Product>) { box.value.save(); }
function shadowSlot<Product>(boxes: Boxes<Product>) { const [box] = boxes; box.value.save(); }
function optional(box: Optional<Product>) { box.value.save(); }
function optionalSlot(xs: [Box<Product>?]) { const [box] = xs; box.value.save(); }
function secret(box: Secret<Product>) { box.value.save(); }
function protectedField(box: Protected<Product>) { box.value.save(); }
function fixedUnion(box: Mixed<Product>) { box.value.save(); }
function union(box: Box<Product | Other>) { box.value.save(); }
function wrongSide(box: Static<Product>) { box.value.save(); }
function rebound(box: Box<Product>, next: any) {
  let value = box.value;
  value = next;
  value.save();
}
function replaced(boxes: Boxes<Product>, next: any) {
  let [box] = boxes;
  box = next;
  box.value.save();
}`,
      'owner.ts': `class Product { save() {} }
class Packet<T> { value!: T; }
export type Packets = Array<Packet<Product>>;`,
      'consumer.ts': `import type { Packets } from './owner.js';
export function privateOwner(packets: Packets) {
  const [, packet] = packets;
  packet.value.save();
}`,
    },
    [
      'Function:app.ts:exact -> Method:app.ts:Product.save#0',
      'Function:app.ts:readonlyField -> Method:app.ts:Product.save#0',
      'Function:consumer.ts:privateOwner -> Method:owner.ts:Product.save#0',
    ],
  );
});

it('keeps a fixed prefix and refuses uncertain receivers after spreads or at dynamic indices', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Red { save() {} }
class Blue { save() {} }
type Pair = [Red, Blue];
function shadowedAlias<Pair extends readonly unknown[]>(tuple: Pair) { tuple[1].save(); }
function unsafeRest([, ...tail]: [Red, ...Blue[]]) { tail.save(); }
function unsafeIteration(rows: [Red, Blue?][]) { for (const [, b] of rows) b.save(); }
function openIteration(rows: [Red, ...Red[], [Blue]][]) { for (const [, [b]] of rows) b.save(); }
function unsafeTypedNull(pair: [Red | null]) { const [r]: [Red | null] = pair; r.save(); }
function named([first, , end]: [first: Red, ...middle: Red[], end: Blue]) {
  first.save(); end.save();
}
function elided([, end]: [...Red[], Blue]) { end.save(); }
function indexed(tuple: [Red, ...Red[], Blue], index: number) {
  tuple[0].save(); tuple[2].save(); tuple[index].save();
}
function local(tuple: [Red, ...Red[], Blue]) {
  const [first, , end] = tuple;
  first.save(); end.save();
}
function unsafe([, value]: [Red, Blue?]) { value.save(); }
function unsafeLocal(pair: [Red, Blue?]) { const [, b] = pair; b.save(); }
function unsafeIndex(pair: [Red, Blue?]) { pair[1].save(); }
function unsafeTyped(pair: [Red, Blue?]) { const [, b]: [Red, Blue?] = pair; b.save(); }
function nullable([value]: [Blue | null]) { value.save(); }
function outside(pair: [Blue]) { pair[1].save(); }
function nonIndex(pair: [Red]) { pair[-1].save(); pair['00'].save(); pair[1.5].save(); }
function singleDynamic(pair: [Blue], n: number) { pair[n + 1].save(); }
function unsafeBase(pair: [Red, Blue?]) { pair?.[1].save(); }
function genericTuple<Red>([value]: [Red, Blue]) { value.save(); }
function genericList<Blue>([value]: Blue[]) { value.save(); }
function mixed([value]: Array<Red | Blue>) { value.save(); }
function constrained<T extends Blue[]>([, end]: [...T, Red]) { end.save(); }
function afterLeading([a, b]: [...prefix: Red[], last: Blue]) { b.save(); }
function shadow<Array extends Iterable<unknown>>([value]: Array) { value.save(); }
type ReadonlyArray<T> = Iterable<unknown>;
function declared([value]: ReadonlyArray<Blue>) { value.save(); }`,
    },
    [
      'Function:app.ts:named -> Method:app.ts:Red.save#0',
      'Function:app.ts:indexed -> Method:app.ts:Red.save#0',
      'Function:app.ts:local -> Method:app.ts:Red.save#0',
    ],
  );
});

it('keeps indexed and saved elements anchored to their original declarations on replay', async () => {
  const root = path.resolve(
    import.meta.dirname,
    '../../../../../test/fixtures/compiler-conformance/typescript-indexed-owners',
  );
  const imported = ' -> Method:lib.ts:';
  const caller = 'Function:app.ts:';
  await assertCachedCalls(
    {
      'app.ts': fs.readFileSync(path.join(root, 'app.ts'), 'utf8'),
      'lib.ts': fs.readFileSync(path.join(root, 'lib.ts'), 'utf8'),
    },
    [
      ...['qualified', 'named', 'alias', 'imported', 'savedAlias', 'savedIndex'].map(
        (name) => caller + name + imported + 'Actual.check#0',
      ),
      ...['nested', 'namedArray', 'member', 'destructured'].map(
        (name) => caller + name + imported + 'Unit.check#0',
      ),
      caller + 'builtin -> Method:app.ts:Decoy.check#0',
      caller + 'local -> Method:app.ts:Actual.check#0',
    ],
  );
});

it('keeps constructor indexes separate from instance indexes and follows guarded fields on replay', async () => {
  const root = path.resolve(
    import.meta.dirname,
    '../../../../../test/fixtures/compiler-conformance/typescript-indexed-owners',
  );
  const consumer = 'Function:static-consumer.ts:';
  const local = 'Function:static-catalog.ts:';
  const catalog = ' -> Method:static-catalog.ts:';
  await assertCachedCalls(
    {
      'static-consumer.ts': fs.readFileSync(path.join(root, 'static-consumer.ts'), 'utf8'),
      'static-catalog.ts': fs.readFileSync(path.join(root, 'static-catalog.ts'), 'utf8'),
    },
    [
      'File:static-catalog.ts -> Class:static-catalog.ts:Selected',
      local + 'separateLine' + catalog + 'Entry.check#0',
      local + 'distinct' + catalog + 'T.check#0',
      ...['boundInstance', 'constrained', 'localMember'].map(
        (name) => local + name + catalog + 'Selected.check#0',
      ),
      consumer + 'decoy -> Method:static-consumer.ts:Entry.check#0',
      ...['instance', 'prototypeKey'].map((name) => consumer + name + catalog + 'Row.check#0'),
      ...[
        'byName',
        'byNumber',
        'ordinaryKey',
        'otherKey',
        'overwritten',
        'plainString',
        'later.fn@98:49',
      ].map((name) => consumer + name + catalog + 'Entry.check#0'),
      ...[
        'dotMember',
        'guardExits',
        'guarded',
        'importedMember',
        'inheritedIndex',
        'namedMember',
        'numberKey',
        'numericString',
        'viaAlias',
      ].map((name) => consumer + name + catalog + 'Selected.check#0'),
    ],
  );
});

it('declines hidden namespace members and ambiguous slot or field owners on replay', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `class Target { check() {} }
type Hidden<T> = Target[];
export type Published<T> = Target[];`,
      'app.ts': `import * as Lib from './lib.js';
class Decoy { check() {} }
class Other { check() {} }
type Slot = { item: Decoy | Other };
function hidden(xs: Lib.Hidden<Decoy>) { xs[0].check(); }
function absent(xs: Lib.Missing<Decoy>) { xs[0].check(); }
function visible(xs: Lib.Published<Decoy>) { xs[0].check(); }
function ambiguous(xs: [Decoy, Other], key: 0 | 1) { const item = xs[key]; item.check(); }
function owners(xs: (Decoy | Other)[]) { const item = xs[0]; item.check(); }
function named(row: Slot) { const { item } = row; item.check(); }
function dynamic(xs: any) { const item = xs[0]; item.check(); }
function property(xs: Decoy[]) { const item = xs['01']; item.check(); }
function mutable(xs: Decoy[], value: any) { let item = xs[0]; item = value; item.check(); }
function mismatch(xs: Decoy[]) { const item: Other = xs[0]; item.check(); }`,
    },
    [
      'Function:app.ts:visible -> Method:lib.ts:Target.check#0',
      'Function:app.ts:mismatch -> Method:app.ts:Other.check#0',
    ],
  );
});

it('an asserted optional tuple slot proves only the selected element', async () => {
  await assertCachedCalls(
    {
      'items.ts': `export class Saved { save() { return 1; } }
export class Other { save() { return 2; } }
export type Items = [value?: Saved];`,
      'cases.ts': `import type { Items } from './items.js'
class Other { save() {} }
export function asserted(items: Items) { items[0]!.save(); }
export function grouped(items: Items) { (items[0])!.save(); }
export function checked(items: Items) { items[0]?.save(); }
export function missing(items: Items) { items[0].save(); }
export function wrongIndex(items: Items) { items[1]!.save(); }
export function outer(items?: Items) { items![0].save(); }
export function nested(items: [Items?]) { items[0]![0]!.save(); }
export function noInner(items: [Items?]) { items[0]![0].save(); }
export function unsafe(items: [Items?]) { items[0][0]!.save(); }
export function mixed(items: [Items?]) { (items[0]?.[0])!.save(); }`,
    },
    ['asserted', 'grouped', 'checked', 'nested', 'mixed'].map(
      (caller) => 'Function:cases.ts:' + caller + ' -> Method:items.ts:Saved.save#0',
    ),
  );
});

it('validates indexes on both sides of a grouped call on replay', async () => {
  const valid = ['continuous', 'optionalIndex', 'required', 'groupedElement'];
  const invalid = ['broken', 'optionalCall', 'outside', 'unsafeElement'];
  await assertCachedCalls(
    {
      'app.ts': `class Item { save() {} }
class Getter { all(): [Item] { throw 0; } }
type Maybe = [Getter?];
function continuous(xs: Maybe) { xs[0]?.all()[0].save(); }
function optionalIndex(xs: Maybe) { (xs[0]?.all())?.[0].save(); }
function required(xs: [Getter]) { (xs[0]?.all())[0].save(); }
function broken(xs: Maybe) { (xs[0]?.all())[0].save(); }
function optionalCall(xs: Maybe) { (xs[0]?.all?.())[0].save(); }
function outside(xs: [Getter]) { (xs[0]?.all())[1].save(); }
function groupedElement(xs: Maybe) { (xs[0]?.all()[0])?.save(); }
function unsafeElement(xs: Maybe) { (xs[0]?.all()[0]).save(); }`,
    },
    [
      ...[...valid, ...invalid].map(
        (name) => `Function:app.ts:${name} -> Method:app.ts:Getter.all#0`,
      ),
      ...valid.map((name) => `Function:app.ts:${name} -> Method:app.ts:Item.save#0`),
    ],
    ({ graph, repoPath, usedWorkerPool }) => {
      const sites = locatedCalls(graph, new Set(['save'])).map(
        ({ start, end }) => start + '-' + end,
      );
      assert.deepEqual(
        new Set(sites),
        new Set(['4:33-4:55', '5:36-5:62', '6:34-6:58', '10:37-10:62']),
      );
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:7:29 TS2532',
          'app.ts:8:35 TS2532',
          'app.ts:9:33 TS2532',
          'app.ts:9:48 TS2493',
          'app.ts:11:36 TS2532',
        ]);
    },
  );
});

it('checks explicit undefined in a required tuple slot at the declared owner', async () => {
  const library = `class Hidden { save() {} }
export type Rows = [Hidden | undefined];
export type Named = [first: undefined | Hidden];`;
  await assertCachedCalls(
    {
      'lib.ts': library,
      'app.ts': `import type { Rows, Named } from './lib.js';
class Hidden { save() {} }
function direct(xs: Rows) { xs[0]?.save(); }
function checked(xs: Rows) { if (xs[0]) xs[0].save(); }
function named(xs: Named) { xs[0]!.save(); }
function shadow<Hidden>(xs: Rows) { if (xs[0] !== undefined) xs[0].save(); }
function alias(xs: Rows) { const item = xs[0]; item?.save(); }`,
    },
    ['direct', 'checked', 'named', 'shadow', 'alias'].map(
      (name) => `Function:app.ts:${name} -> Method:lib.ts:Hidden.save#0`,
    ),
    assertCompilerCallSites,
  );
  await assertCachedCalls(
    {
      'lib.ts': library,
      'app.ts': `import type { Rows, Named } from './lib.js';
class Hidden { save() {} }
class Other { save() {} }
function direct(xs: Rows) { xs[0].save(); }
function partial(xs: Named) { if (xs[0] !== null) xs[0].save(); }
function absent(xs: Rows) { if (!xs[0]) xs[0]?.save(); }
function cleared(xs: Rows) { xs[0] = undefined; xs[0]?.save(); }
function alias(xs: Rows) { const item = xs[0]; item.save(); }
function mixed(xs: [Hidden | Other | undefined]) { xs[0]?.save(); }
function nullable(xs: [Hidden | null | undefined]) { if (xs[0] !== undefined) xs[0].save(); }`,
    },
    [],
    ({ graph, repoPath, usedWorkerPool }) => {
      assert.deepEqual(locatedCalls(graph, new Set(['save'])), []);
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:4:28 TS2532',
          'app.ts:5:50 TS2532',
          'app.ts:6:47 TS2339',
          'app.ts:7:55 TS2339',
          'app.ts:8:47 TS18048',
          'app.ts:10:78 TS2531',
        ]);
    },
  );
});

it('does not call a cleared literal slot through an optional chain', async () => {
  const callers = ['other', 'separate', 'shadow', 'replaced', 'assigned', 'asserted'];
  await assertCachedCalls(
    {
      'app.ts': `class Item { save() {} }
class Getter { get(): Item { throw 0; } }
type Rows = [Getter?];
function cleared(xs: Rows) { xs[0] = undefined; xs[0]?.get().save(); }
function guarded(xs: Rows) { if (xs[0]) { xs[0] = undefined; (xs[0]?.get()).save(); } }
function voided(xs: Rows) { xs['0'] = void 0; xs[0]?.get?.().save(); }
function other(xs: Rows, ys: Rows) { ys[0] = undefined; xs[0]?.get().save(); }
function separate(xs: [Getter?, Getter?]) { xs[1] = undefined; xs[0]?.get().save(); }
function shadow(xs: Rows, undefined: Getter) { xs[0] = undefined; xs[0]?.get().save(); }
function replaced(xs: Rows, ys: Rows) { xs[0] = undefined; xs = ys; xs[0]?.get().save(); }
function assigned(xs: Rows, next: Getter) { xs[0] = next; xs[0]?.get().save(); }
function asserted(xs: Rows) { xs[0] = undefined; xs[0]!.get().save(); }`,
    },
    callers.flatMap((name) => [
      `Function:app.ts:${name} -> Method:app.ts:Getter.get#0`,
      `Function:app.ts:${name} -> Method:app.ts:Item.save#0`,
    ]),
    (result) => {
      assert.equal(locatedCalls(result.graph, new Set(['get'])).length, callers.length);
      assertCompilerCallSites(result, [
        'app.ts:4:55 TS2339',
        'app.ts:5:69 TS2339',
        'app.ts:6:53 TS2339',
      ]);
    },
  );
});

it('preserves a checked tuple slot across a grouped call', async () => {
  const callers = ['truth', 'direct', 'checked', 'early', 'alternate'];
  await assertCachedCalls(
    {
      'app.ts': `class Item { save() {} }
class Getter { get(): Item { throw 0; } }
type Maybe = [Getter?];
function truth(xs: Maybe) { if (xs[0]) (xs[0]?.get()).save(); }
function direct(xs: Maybe) { if (xs[0]) xs[0].get().save(); }
function checked(xs: Maybe) { if (xs[0] !== undefined) (xs[0]?.get()).save(); }
function early(xs: Maybe) { if (!xs[0]) return; (xs[0]?.get()).save(); }
function alternate(xs: Maybe) { return xs[0] ? (xs[0]?.get()).save() : null; }`,
    },
    callers.flatMap((name) => [
      `Function:app.ts:${name} -> Method:app.ts:Getter.get#0`,
      `Function:app.ts:${name} -> Method:app.ts:Item.save#0`,
    ]),
    (result) => {
      assert.equal(locatedCalls(result.graph, new Set(['save'])).length, callers.length);
      assertCompilerCallSites(result);
    },
  );
});

it('rejects unreachable slots and keeps guards local to the checked read', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Item { save() {} }
class Getter { get(): Item { throw 0; } }
type Maybe = [Getter?];
function negative(xs: Maybe) { if (!xs[0]) (xs[0]?.get()).save(); }
function absent(xs: Maybe) { if (xs[0]) return; (xs[0]?.get()).save(); }
function other(xs: Maybe, ys: Maybe) { if (ys[0]) (xs[0]?.get()).save(); }
function slot(xs: [Getter?, Getter?]) { if (xs[1]) (xs[0]?.get()).save(); }
function stale(xs: Maybe, ys: Maybe) { if (xs[0]) { xs = ys; (xs[0]?.get()).save(); } }
function nested(xs: Maybe, ys: Maybe) { if (xs[0]) { const xs = ys; (xs[0]?.get()).save(); } }
function shadow(xs: Maybe, undefined: Getter) { if (xs[0] !== undefined) (xs[0]?.get()).save(); }
function nullable(xs: Maybe) { if (xs[0] !== null) (xs[0]?.get()).save(); }`,
    },
    ['other', 'slot', 'stale', 'nested', 'shadow', 'nullable'].map(
      (name) => `Function:app.ts:${name} -> Method:app.ts:Getter.get#0`,
    ),
    ({ graph, repoPath, usedWorkerPool }) => {
      const sites = locatedCalls(graph, new Set(['get'])).map(
        ({ start, end }) => start + '-' + end,
      );
      assert.deepEqual(
        new Set(sites),
        new Set(['6:51-6:63', '7:52-7:64', '8:62-8:74', '9:69-9:81', '10:74-10:86', '11:52-11:64']),
      );
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:4:51 TS2339',
          'app.ts:5:56 TS2339',
          'app.ts:6:50 TS2532',
          'app.ts:7:51 TS2532',
          'app.ts:8:61 TS2532',
          'app.ts:9:68 TS2532',
          'app.ts:10:73 TS2532',
          'app.ts:11:51 TS2532',
        ]);
    },
  );
});

it('checks grouping after a call while keeping the guarded tuple method itself', async () => {
  const source = `class Item { save() {} }
class Getter { get(): Item { return new Item(); } }
type Items = [Getter?];
function continuous(xs: Items) { xs[0]?.get().save(); }
function broken(xs: Items) { (xs[0]?.get()).save(); }
function grouped(xs: Items) { ((xs[0]?.get()))?.save(); }
function nested(xs: Items) { ((xs[0]?.get())).save(); }
function forced(xs: Items) { (xs[0]?.get())!.save(); }
function required(xs: [Getter]) { (xs[0]?.get()).save(); }
function optionalCall(xs: Items) { xs[0]?.get?.().save(); }
function badCall(xs: Items) { (xs[0]?.get?.()).save(); }
function argument(xs: Items) { wrap(xs[0]?.get()).save(); }
declare function wrap(item: Item | undefined): Item;`;
  const guaranteed = ['continuous', 'grouped', 'forced', 'required', 'optionalCall', 'argument'];
  await assertCachedCalls(
    { 'app.ts': source },
    [
      'Method:app.ts:Getter.get#0 -> Class:app.ts:Item',
      'Function:app.ts:argument -> Function:app.ts:wrap',
      ...[...guaranteed, 'broken', 'nested', 'badCall'].map(
        (name) => `Function:app.ts:${name} -> Method:app.ts:Getter.get#0`,
      ),
      ...guaranteed.map((name) => `Function:app.ts:${name} -> Method:app.ts:Item.save#0`),
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:5:29 TS2532',
          'app.ts:7:29 TS2532',
          'app.ts:11:30 TS2532',
        ]);
    },
  );
});

it('preserves primitive arguments of generic index results through nested projections', async (t) => {
  const source = `class Box<T> { value!: T; read(): T { return this.value; } }
interface Text { [n: number]: Box<string> }
interface Numeric { [n: number]: Box<number> }
interface Nested { [n: number]: Box<Box<bigint>> }
interface Flags { [n: number]: Box<boolean[]> }
interface Opaque { [n: number]: Box<unknown> }
interface Generic<T> { [n: number]: Box<T> }
export function text(pair: Text): string { return pair[0].read() }
export function numeric(pair: Numeric): number { return pair[0].read() }
export function nested(pair: Nested): Box<bigint> { return pair[0].read() }
export function flags(pair: Flags): boolean[] { return pair[0].read() }
export function opaque(pair: Opaque): unknown { return pair[0].read() }
export function scalar(pair: Generic<symbol>): symbol { return pair[0].read() }`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-primitive-indices-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'app.ts'), source);
  const { projected, result } = await projectedIndexResults(root);
  assert.deepEqual(projected, [
    'Box<string>',
    'Box<number>',
    'Box<Box<bigint>>',
    'Box<boolean[]>',
    'Box<unknown>',
    'Box<symbol>',
  ]);
  const report = compilerReport(root);
  assert.equal(report.CALLS.sites.length, 6);
  comparePublishedCalls(
    report.CALLS.sites.map((site, i) => ({ ...site, caller: report.publishedCalls[i].caller })),
    locatedCalls(result.graph),
    [],
  );
});
