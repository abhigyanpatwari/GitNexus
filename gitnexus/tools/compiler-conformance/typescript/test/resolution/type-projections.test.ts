import assert from 'node:assert/strict';
import { assertTypeScriptRejections } from './invalid-syntax.js';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runtimeParseIdentity } from '../../../bundled-worker.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { writeFixtureRepo } from '../../../support/fixtures.js';
import { loadParseCache, saveParseCache } from '../../../../../dist/storage/parse-cache.js';
import { compareProject } from '../../check.mjs';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { emitJsScopeCaptures } from '../../../../../dist/core/ingestion/languages/javascript/captures.js';
import {
  collectCommonJsModuleKind,
  declarationScope,
} from '../../../../../dist/core/ingestion/languages/typescript/module-kind.js';
import { typescriptProvider } from '../../../../../dist/core/ingestion/languages/typescript.js';
import { emitTsScopeCaptures } from '../../../../../dist/core/ingestion/languages/typescript/captures.js';
import {
  interpretTsTypeBinding,
  nonNullableArms,
  stripNullableUnion,
} from '../../../../../dist/core/ingestion/languages/typescript/interpret.js';

test('normalizes generic property names while preserving literal escapes', () => {
  const source = String.raw`interface B\u006fx<T> {}
interface Table {
  one: B\u006fx<"\\u0061">;
  two: Box<"\u0061">;
  three: B\u006fx<B\u006fx<string>>;
}`;
  const fields = emitTsScopeCaptures(source, 'table.ts').flatMap((capture) => {
    const value = capture['@declaration.field-type'];
    return value ? [value.text] : [];
  });
  assert.deepEqual(fields, [
    String.raw`Box<"\\u0061">`,
    String.raw`Box<"\u0061">`,
    'Box<Box<string>>',
  ]);
});

test('union arms stay inside unparenthesized conditional types', () => {
  for (const conditional of [
    'T extends string ? A : B | null',
    'T extends string ? A | undefined : B',
    'T | U extends string ? A : B | null',
    '(T) extends (() => string) ? A : B | null',
    'T extends U ? A : U extends V ? B : C | null',
  ]) {
    assert.deepEqual(nonNullableArms(conditional), [conditional]);
    assert.equal(stripNullableUnion(conditional), conditional);
  }
  for (const nested of [
    '(T extends string ? A : B | null)',
    'Map<T extends string ? A : B | null, C>',
    '{ value?: A | B }',
    '[A, B?]',
    "'a?b:c'",
  ]) {
    assert.equal(stripNullableUnion(nested + ' | undefined'), nested);
  }
  for (const type of ['T extends string ? A : B | null', 'T extends string ? A : N.B[]']) {
    const captures = emitTsScopeCaptures(
      `class A {} class B {} namespace N { export class B {} }
function read<T>(value: ${type}, option?: ${type}): ${type} {
  const copy: ${type} = value;
  return copy;
}
class Holder<T> { field!: ${type} }`,
      'app.ts',
    );
    for (const name of ['value', 'option', 'read', 'copy', 'field']) {
      const match = captures.find(
        (entry) =>
          entry['@type-binding.name']?.text === name && entry['@type-binding.type']?.text === type,
      );
      assert.ok(match, name);
      assert.equal(interpretTsTypeBinding(match)?.rawTypeName, type, name);
    }
  }
});

test('a conditional branch never supplies a receiver for the whole type', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class A { save() {} }
namespace N { export class B { save() {} } }
class B { save() {} }
function uncertain<T>(value: T extends string ? A : N.B) { value.save(); }
function known(value: B | null) { value?.save(); }`,
    },
    ['Function:app.ts:known -> Method:app.ts:B.save#0'],
  );
});

test('nullable results stay inside function and constructor signatures', () => {
  for (const signature of [
    '() => User | null',
    'new () => User | undefined',
    '<T>(cb: () => T) => User | Other | null',
    'new (value: string) => () => User | null',
    '() /* signature */ => { read(): User } | null',
    '() /* signature */ => User | null',
    'new (x: number) /*ok*/ => User | undefined',
  ]) {
    assert.deepEqual(nonNullableArms(signature), [signature]);
    assert.equal(stripNullableUnion(signature), signature);
  }
  for (const nested of [
    '(() => User)',
    '(new () => User)',
    'Array<() => User>',
    '{ cb: () => User | null }',
    "'() => User'",
  ]) {
    assert.equal(stripNullableUnion(nested + ' | undefined'), nested);
  }

  const signature = 'new () => User | undefined';
  const captures = emitTsScopeCaptures(
    'class User {} function read(make: ' + signature + ') { return new make(); }',
    'app.ts',
  );
  const match = captures.find((entry) => entry['@type-binding.name']?.text === 'make');
  assert.ok(match);
  assert.equal(interpretTsTypeBinding(match)?.rawTypeName, signature);
});

test('projected receiver calls and type references match the compiler after cache replay', async (t) => {
  const root = path.resolve(
    import.meta.dirname,
    '../../../../../test/fixtures/compiler-conformance/typescript-type-projections',
  );
  const storage = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-projections-'));
  t.after(() => rmSync(storage, { recursive: true, force: true }));
  const identity = await runtimeParseIdentity();
  const cache = await loadParseCache(storage, identity, storage);
  const cold = await compareProject(root, { parseCache: cache, workerPoolSize: 1 });
  assert.equal(cold.pipeline.usedWorkerPool, true);
  await saveParseCache(storage, cache);
  const replay = await loadParseCache(storage, identity, storage);
  const warm = await compareProject(root, { parseCache: replay, workerPoolSize: 1 });
  assert.equal(warm.pipeline.usedWorkerPool, false);
  assert.equal(warm.pipeline.parseCacheHitFileCount, 2);
  assert.deepEqual(warm.counts, cold.counts);
});

test('projected owners require an exact key, declaration and non-overlapping field', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export {};
class Left { run() {} }
class Right { run() {} }
interface State { left: Left; right: Right }
type Selected = State['right'];
type Pick<T, K> = { other: T };
type CustomPick = Pick<State, 'right'>;
interface Optional { right?: Right }
type Changes<T> = { [P in keyof T]: Left | Right };
type Decide<T> = T extends number ? Left : Right;
function direct(v: Selected) { v.run(); }
function dynamic<K extends keyof State>(v: State[K]) { v.run(); }
function ambiguous(v: State['left' | 'right']) { v.run(); }
function generic<State>(v: State['right']) { v.run(); }
function shadowed<Selected>(v: Selected) { v.run(); }
function conflict(v: State & { right: Left }) { v.right.run(); }
function open(v: State & { [key: string]: Left }) { v.right.run(); }
function shadowedPick(v: Pick<State, 'right'>) { v.right.run(); }
function customPick(v: CustomPick) { v.right.run(); }
function optional(v: Optional['right']) { v.run(); }
function mapped(v: Changes<State>) { v.right.run(); }
function unknown<T>(v: Decide<T>) { v.run(); }`,
    },
    ['Function:app.ts:direct -> Method:app.ts:Right.run#0'],
  );
});

test('import types select only published declarations and introduce no local values', async () => {
  await assertCachedCalls(
    {
      'library.ts': `export class Item { payload: any; read() {} push() {} }
class Hidden { read() {} }`,
      'decoy.ts': 'export class Item { read() {} }',
      'barrel.ts': "export type { Item as Visible } from './library.js';",
      'ambiguous.ts': "export * from './library.js'; export * from './decoy.js';",
      'owners.ts': `export type Public = import('./barrel.js').Visible;
export type Other = import('./decoy.js').Item;
export type Missing = import('./missing.js').Item;
export type Private = import('./library.js').Hidden;
export type Ambiguous = import('./ambiguous.js').Item;`,
      'app.ts': `import type { Public, Other, Missing, Private, Ambiguous } from './owners.js';
type Field = import('./library.js').Item['payload'];
class Item { read() {} }
class Hidden { read() {} }
function selected(x: Public) { x.read(); }
function dynamic(x: Field) { x.read(); }
function other(x: Other) { x.read(); }
function local(x: Item) { x.read(); }
function shadowed<Public>(x: Public) { x.read(); }
function unknown(x: Missing) { x.read(); }
function hidden(x: Private) { x.read(); }
function ambiguous(x: Ambiguous) { x.read(); }
function direct(Item: import('./library.js').Item, other?: import('./decoy.js').Item) {
  Item.read();
  other?.read();
}
function masked(v: import('./library.js').Item, other: Item) {
  { const v = other; v.read(); }
  v.read();
}
function absent(x: import('./missing.js').Item) { x.read(); }
function privateType(x: import('./library.js').Hidden) { x.read(); }
function conflict(x: import('./ambiguous.js').Item) { x.read(); }
function indexed(x: import('./library.js').Item['payload']) { x.read(); }
function array(values: any) { const xs: import('./library.js').Item[] = values; xs.push(); }
function erased() { new Public().read(); }`,
    },
    [
      'Function:app.ts:selected -> Method:library.ts:Item.read#0',
      'Function:app.ts:other -> Method:decoy.ts:Item.read#0',
      'Function:app.ts:local -> Method:app.ts:Item.read#0',
      'Function:app.ts:direct -> Method:library.ts:Item.read#0',
      'Function:app.ts:direct -> Method:decoy.ts:Item.read#0',
      'Function:app.ts:masked -> Method:app.ts:Item.read#0',
      'Function:app.ts:masked -> Method:library.ts:Item.read#0',
    ],
  );
});

test('import type qualifiers never read same-name local values', async () => {
  await assertCachedCalls(
    {
      'model.ts': `export class Item { read() {} }
export namespace Box { export interface Value { size: number } }`,
      'app.ts': `class Item {}
class Box {}
class Value {}
type Nested = import('./model.js').Box.Value;
export function use(v: import /* type */ ('./model.js').Item) { v.read(); }`,
      'nested.ts': "type Bad = import(import('./key.js').LookAt).Value;",
      'key.ts': "export type LookAt = './model.js';",
      'lazy.ts': "export const load = () => import('./model.js');",
    },
    ['Function:app.ts:use -> Method:model.ts:Item.read#0'],
    ({ graph }) => {
      assert.deepEqual([...graph.iterRelationshipsByType('ACCESSES')], []);
      assert.deepEqual(
        Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
          edge.sourceId,
          edge.targetId,
          edge.reason,
        ]).sort(),
        [
          ['File:app.ts', 'File:model.ts', 'typescript-scope: import (type-only)'],
          ['File:lazy.ts', 'File:model.ts', 'typescript-scope: import (deferred)'],
          ['File:nested.ts', 'File:key.ts', 'typescript-scope: import (type-only)'],
        ],
      );
    },
  );
});

test('resolves direct methods through imported applications in each alias scope', async () => {
  const foreign = [
    'chosen',
    'forward',
    'nested',
    'relayed',
    'qualified',
    'rebound',
    'direct',
    'optional',
    'saved',
  ];
  await assertCachedCalls(
    {
      'actual.ts': `export class Factory<T> { check() {} }
export class Peer { check() {} }`,
      'owners.ts': `import type * as Model from './actual.js';
import type { Factory } from './actual.js';
export type Chosen = Factory<number>;
export type Forward<T> = Factory<T>;
export type Nested = Factory<Factory<string>>;
export type Relayed = Forward<boolean>;
export type Qualified = Model.Factory<{ check(): void }>;
export type Bare = Model.Peer;
export type Dynamic<T> = any;`,
      'app.ts': `import type { Chosen, Forward, Nested, Relayed, Qualified, Bare, Dynamic } from './owners.js';
class Factory<T> { check() {} }
class T { check() {} }
namespace Model { export class Factory<T> { check() {} } export class Peer { check() {} } }
type Here = Factory<number>;
type Alias<T> = Forward<T>;
export function chosen(x: Chosen) { x.check(); }
export function forward<T>(x: Forward<T>) { x.check(); }
export function nested(x: Nested) { x.check(); }
export function relayed(x: Relayed) { x.check(); }
export function qualified(x: Qualified) { x.check(); }
export function rebound(x: Alias<T>) { x.check(); }
export function direct(x: import('./actual.js').Factory<number>) { x.check(); }
export function optional(x?: import('./actual.js').Factory<string>) { x?.check(); }
export function saved(x: import('./actual.js').Factory<string>) {
  const value: import('./actual.js').Factory<string> = x;
  value.check();
}
export function constructorValue(x: typeof import('./actual.js').Factory<string>) { x.check(); }
export function bare(x: Bare) { x.check(); }
export function local(x: Here) { x.check(); }
export function dynamic(x: Dynamic<Here>) { x.check(); }`,
    },
    [
      ...foreign.map((name) => `Function:app.ts:${name} -> Method:actual.ts:Factory.check#0`),
      'Function:app.ts:bare -> Method:actual.ts:Peer.check#0',
      'Function:app.ts:local -> Method:app.ts:Factory.check#0',
    ],
  );
});

test('keeps the declared and narrowed owners distinct for applied aliases', async () => {
  const child = [
    'predicate',
    'saved',
    'twice',
    'rechecked',
    'copied',
    'qualified',
    'inferred',
    'declared',
    'preserved',
  ];
  const base = ['ordinary', 'shadowed', 'hoisted'];
  const predicates = ['predicate', 'twice', 'shadowed', 'copied', 'preserved'];
  await assertCachedCalls(
    {
      'actual.ts': `export class Base<T> { check() {} }
export class Child extends Base<number> { override check() {} extra = 1; }
export class Last extends Child { override check() {} more = 2; }
export function assertChild(x: Base<number>): asserts x is Child { if (!(x instanceof Child)) throw Error(); }
export function isChild(x: Base<number>): x is Child { return x instanceof Child; }
export function isLast(x: Base<number>): x is Last { return x instanceof Last; }
export function flag(x: Base<number>): boolean { return x instanceof Child; }
export function inferred(x: Base<number>) { return x instanceof Child; }`,
      'owners.ts': `import { Base } from './actual.js';
export type Chosen = Base<number>;
export type Forward<T> = Base<T>;
export const sample: Chosen = new Base<number>();`,
      'consumer.ts': `import { sample } from './owners.js';
import * as api from './actual.js';
export function asserted() { api.assertChild(sample); sample.check(); }
export function discarded() { api.isChild(sample); sample.check(); }`,
      'app.ts': `import type { Chosen } from './owners.js';
import { assertChild, isChild } from './actual.js';
export function asserted(x: Chosen) { assertChild(x); x.check(); }
export function discarded(x: Chosen) { isChild(x); x.check(); }
export function prior(x: Chosen) { const y=x; assertChild(x); y.check(); }`,
      'guards.ts': `import type { Chosen, Forward } from './owners.js';
import { Child, isChild, isLast, flag } from './actual.js';
import * as api from './actual.js';
class Base { check() {} }
const copy = isChild;
export function predicate(x: Forward<number>) { if (isChild(x)) x.check(); }
export function saved(x: Chosen) { if (x instanceof Child) { const y=x; y.check(); } }
export function twice(x: Chosen) { if (isChild(x)) { const y=x; const z=y; z.check(); } }
export function rechecked(x: Chosen) { if (x instanceof Child) { const y=x; if (flag(y)) y.check(); } }
export function refined(x: Chosen) { if (x instanceof Child) { const y=x; if (isLast(y)) y.check(); } }
export function ordinary(x: Chosen) { if (flag(x)) x.check(); }
export function shadowed(x: Chosen, y: Chosen) { if (isChild(x)) { const x=y; x.check(); } }
export function copied(x: Chosen) { if (copy(x)) x.check(); }
export function hoisted(x: Chosen) { if (copy(x)) x.check(); function copy(v: Chosen) { return false; } }
export function qualified(x: Chosen) { if (x instanceof api.Child) { let y=x; y!.check(); } }
export function inferred(x: Chosen) { if (api.inferred(x)) x!.check(); }
function belongs(x: Chosen): x is api.Child { return x instanceof api.Child; }
export function declared(x: Chosen) { if (belongs(x)) x.check(); }
export function preserved(x: Chosen, other: Chosen) { if (isChild(x)) { const y=x; x=other; y.check(); } }`,
    },
    [
      ...child.map((name) => `Function:guards.ts:${name} -> Method:actual.ts:Child.check#0`),
      ...base.map((name) => `Function:guards.ts:${name} -> Method:actual.ts:Base.check#0`),
      ...predicates.map((name) => `Function:guards.ts:${name} -> Function:actual.ts:isChild`),
      'File:owners.ts -> Class:actual.ts:Base',
      'Function:consumer.ts:asserted -> Function:actual.ts:assertChild',
      'Function:consumer.ts:asserted -> Method:actual.ts:Child.check#0',
      'Function:consumer.ts:discarded -> Function:actual.ts:isChild',
      'Function:consumer.ts:discarded -> Method:actual.ts:Base.check#0',
      'Function:app.ts:asserted -> Function:actual.ts:assertChild',
      'Function:app.ts:asserted -> Method:actual.ts:Child.check#0',
      'Function:app.ts:discarded -> Function:actual.ts:isChild',
      'Function:app.ts:discarded -> Method:actual.ts:Base.check#0',
      'Function:app.ts:prior -> Function:actual.ts:assertChild',
      'Function:app.ts:prior -> Method:actual.ts:Base.check#0',
      'Function:guards.ts:refined -> Method:actual.ts:Last.check#0',
      'Function:guards.ts:rechecked -> Function:actual.ts:flag',
      'Function:guards.ts:refined -> Function:actual.ts:isLast',
      'Function:guards.ts:ordinary -> Function:actual.ts:flag',
      'Function:guards.ts:hoisted -> Function:guards.ts:hoisted.copy@13:61',
      'Function:guards.ts:inferred -> Function:actual.ts:inferred',
      'Function:guards.ts:declared -> Function:guards.ts:belongs',
    ],
  );
});

test('keeps the compiler-selected alias owner across ordered constructor guards', async () => {
  const child = ['direct', 'parent', 'copied', 'alias', 'repeat', 'mixed', 'plain'];
  const last = ['nested', 'first', 'last', 'ordered'];
  const base = ['unrelated', 'different', 'renamed', 'reset', 'mismatch', 'optional'];
  await assertCachedCalls(
    {
      'actual.ts': `export class Base<T> { check() {} common = 0 }
export class Child extends Base<number> { override check() {} extra = 1 }
export class Last extends Child { override check() {} more = 2 }
export class Sibling extends Base<number> { override check() {} sibling = 3 }
export class Other { check() {} label = '' }
export class Compatible { check() {} common = 0 }
export class Conflict { check() {} common = '' }
export function isChild(x: Base<number>): x is Child { return x instanceof Child; }
export function isLast(x: Base<number>): x is Last { return x instanceof Last; }
export class Typed { constructor(public common: number) {} check() {} }
export class Mismatch { constructor(public common: string) {} check() {} }
export class Maybe { common?: number; check() {} }
export class DerivedProperty extends Other { constructor(public common: number) { super(); } override check() {} }`,
      'owners.ts': `import type { Base, Child, Sibling, Other } from './actual.js';
export type Chosen = Base<number>;
export type Extended = Child;
export type Second = Sibling;
export type Alternate = Other;`,
      'app.ts': `import type { Chosen, Extended, Second, Alternate } from './owners.js';
import { Typed, Mismatch, Maybe, DerivedProperty, Base, Child as C, Last, Sibling, Other, Compatible, Conflict, isChild, isLast } from './actual.js';
class Child { check() {} }
export function direct(x: Chosen) { if (x instanceof C) x.check(); }
export function parent(x: Extended) { if (x instanceof Base) (x).check(); }
export function copied(x: Extended) { const y=x; if (y instanceof Base) y.check(); }
export function alias(x: Extended) { const Parent=Base; if (x instanceof Parent) x.check(); }
export function repeat(x: Chosen) { if (x instanceof C && x instanceof Base) x.check(); }
export function nested(x: Chosen) { if (x instanceof Last) if (x instanceof C) x.check(); }
export function first(x: Chosen) { if (isLast(x) && x instanceof C) x.check(); }
export function last(x: Chosen) { if (x instanceof C && isLast(x)) x.check(); }
export function unrelated(x: Chosen) { if (x instanceof Other) x.check(); }
export function other(x: Alternate) { if (x instanceof C) x.check(); }
export function sibling(x: Second) { if (x instanceof C) x.check(); }
export function mixed(x: Chosen) { if (isChild(x) && x instanceof Sibling) x.check(); }
export function same(x: Chosen) { if (x instanceof Compatible) x.check(); }
export function different(x: Chosen) { if (x instanceof Conflict) x.check(); }
export function renamed(x: Chosen, y: Chosen) { if (x instanceof C) { const x=y; x.check(); } }
export function reset(x: Chosen) { if (x instanceof C) { x=new Base<number>(); x.check(); } }
export function typed(x: Chosen) { if (x instanceof Typed) x.check(); }
export function mismatch(x: Chosen) { if (x instanceof Mismatch) x.check(); }
export function optional(x: Chosen) { if (x instanceof Maybe) x.check(); }
export function property(x: Chosen) { if (x instanceof DerivedProperty) x.check(); }
export function plain(x: C) { if (x instanceof Base) x.check(); }
export function ordered(x: C) { if (x instanceof Last && x instanceof Base) x.check(); }`,
    },
    [
      ...child.map((name) => `Function:app.ts:${name} -> Method:actual.ts:Child.check#0`),
      ...last.map((name) => `Function:app.ts:${name} -> Method:actual.ts:Last.check#0`),
      ...base.map((name) => `Function:app.ts:${name} -> Method:actual.ts:Base.check#0`),
      'Function:app.ts:other -> Method:actual.ts:Other.check#0',
      'Function:app.ts:sibling -> Method:actual.ts:Sibling.check#0',
      'Function:app.ts:same -> Method:actual.ts:Compatible.check#0',
      'Function:app.ts:typed -> Method:actual.ts:Typed.check#0',
      'Function:app.ts:property -> Method:actual.ts:DerivedProperty.check#0',
      'Function:app.ts:first -> Function:actual.ts:isLast',
      'Function:app.ts:last -> Function:actual.ts:isLast',
      'Function:app.ts:mixed -> Function:actual.ts:isChild',
      'Function:app.ts:reset -> Class:actual.ts:Base',
    ],
  );
});

test('compares required instance keys from constructor parameters and inherited declarations', async () => {
  await assertCachedCalls(
    {
      'actual.ts': `export class Base<T> { check() {} common = 0 }
export class Derived extends Base<number> { override check() {} }
export class Plain { check() {} other = '' }
export class Ordinary { check() {} constructor(common: number) {} }
export class Optional { check() {} constructor(public common?: number) {} }
export class Numeric { check() {} constructor(readonly common: number) {} }
export class Text { check() {} constructor(readonly common: string) {} }
export class Inherited extends Text { override check() {} }
export class Other { check() {} constructor(public tag: number) {} }
export class Implicit { check() {} constructor(public common = 0) {} }
export class Incompatible { check() {} constructor(public common = 'wrong') {} }
export class Merged { check() {} }
export interface Merged { common: number }
export interface Reverse { common: number }
export class Reverse { check() {} }
export class Mismatch { check() {} }
export interface Mismatch { common: string }
export class Maybe { check() {} }
export interface Maybe { common?: number }
export class Static { check() {} }
export namespace Static { export const common = 0; }
export class Both { static common = 'x'; constructor(public common: number) {} check() {} }`,
      'owners.ts': `import type { Base, Derived, Numeric, Other } from './actual.js';
export type Root = Base<number>;
export type Child = Derived;
export type Declared = Numeric;
export type First = Other;`,
      'app.ts': `import type { Root, Child, Declared, First } from './owners.js';
import { Plain, Ordinary, Optional, Numeric as NumberField, Text, Inherited, Other, Implicit, Incompatible, Merged, Reverse, Mismatch, Maybe, Static, Both } from './actual.js';
class Numeric { check() {} }
export function plain(x: Root) { if (x instanceof Ordinary) x.check(); }
export function optional(x: Root) { if (x instanceof Optional) x.check(); }
export function same(x: Root) { if (x instanceof NumberField) x.check(); }
export function wrong(x: Root) { if (x instanceof Text) x.check(); }
export function inherited(x: Root) { if (x instanceof Inherited) x.check(); }
export function different(x: Root) { if (x instanceof Other) x.check(); }
export function initialized(x: Root) { if (x instanceof Implicit) x.check(); }
export function mismatched(x: Root) { if (x instanceof Incompatible) x.check(); }
export function prior(x: Child) { if (x instanceof Plain) x.check(); }
export function declared(x: Declared) { if (x instanceof Plain) x.check(); }
export function alternate(x: First) { if (x instanceof NumberField) x.check(); }
export function augmented(x: Root) { if (x instanceof Merged) x.check(); }
export function reverse(x: Root) { if (x instanceof Reverse) x.check(); }
export function conflict(x: Root) { if (x instanceof Mismatch) x.check(); }
export function maybe(x: Root) { if (x instanceof Maybe) x.check(); }
export function outside(x: Root) { if (x instanceof Static) x.check(); }
export function both(x: Root) { if (x instanceof Both) x.check(); }`,
    },
    [
      'Function:app.ts:plain -> Method:actual.ts:Base.check#0',
      'Function:app.ts:optional -> Method:actual.ts:Base.check#0',
      'Function:app.ts:wrong -> Method:actual.ts:Base.check#0',
      'Function:app.ts:inherited -> Method:actual.ts:Base.check#0',
      'Function:app.ts:different -> Method:actual.ts:Base.check#0',
      'Function:app.ts:mismatched -> Method:actual.ts:Base.check#0',
      'Function:app.ts:conflict -> Method:actual.ts:Base.check#0',
      'Function:app.ts:maybe -> Method:actual.ts:Base.check#0',
      'Function:app.ts:outside -> Method:actual.ts:Base.check#0',
      'Function:app.ts:same -> Method:actual.ts:Numeric.check#0',
      'Function:app.ts:declared -> Method:actual.ts:Numeric.check#0',
      'Function:app.ts:initialized -> Method:actual.ts:Implicit.check#0',
      'Function:app.ts:prior -> Method:actual.ts:Derived.check#0',
      'Function:app.ts:alternate -> Method:actual.ts:Other.check#0',
      'Function:app.ts:augmented -> Method:actual.ts:Merged.check#0',
      'Function:app.ts:reverse -> Method:actual.ts:Reverse.check#0',
      'Function:app.ts:both -> Method:actual.ts:Both.check#0',
    ],
  );
});

test('uses the selected guarded method for direct and saved receiver results', async () => {
  await assertCachedCalls(
    {
      'actual.ts': `export class Root { run() {} }
export class Branch extends Root { override run() {} extra = 1 }
export class Twig extends Branch { override run() {} more = 2 }
export class OtherRun { run() {} label = '' }
export class Base<T> { check(): Root { return new Root(); } common = 0 }
export class Child extends Base<number> { override check(): Branch { return new Branch(); } extra = 1 }
export class Last extends Child { override check(): Twig { return new Twig(); } more = 2 }
export class Other { check(): OtherRun { return new OtherRun(); } label = '' }
export function isLast(x: Base<number>): x is Last { return x instanceof Last; }
export class AsyncBase { async check(): Promise<Root> { return new Root(); } common = 0 }
export class AsyncChild extends AsyncBase { override async check(): Promise<Branch> { return new Branch(); } extra = 1 }`,
      'owners.ts': `import type { Base, Child, AsyncChild, Other } from './actual.js';
export type Chosen = Base<number>;
export type Extended = Child;
export type Future = AsyncChild;
export type Alternate = Other;`,
      'app.ts': `import type { Chosen, Extended, Future, Alternate } from './owners.js';
import { Child, Last, Base, Root, Other, isLast, AsyncBase, AsyncChild } from './actual.js';
class Decoy { check() {} run() {} }
export function direct(x: Chosen) { if(x instanceof Child) x.check().run(); }
export function parent(x: Extended) { if(x instanceof Base) x.check().run(); }
export function save(x: Extended) { if(x instanceof Base) { const y=x.check(); y.run(); } }
export function nested(x: Chosen) { if(x instanceof Last && x instanceof Base) x.check().run(); }
export function predicate(x: Chosen) { if(isLast(x) && x instanceof Base) x.check().run(); }
export function other(x: Chosen) { if(x instanceof Other) x.check().run(); }
export function flat(x: Chosen) { x.check().run(); }
export function plain(x: Child) { if(x instanceof Base) x.check().run(); }
export function shadow(x: Chosen, y: Chosen) { if(x instanceof Child) {const x=y; x.check().run();} }
export function typed(x: Extended) { if(x instanceof Base) { const y:Root=x.check(); y.run(); } }
export function reset(x: Chosen) { if(x instanceof Child) { x=new Base<number>(); x.check().run(); } }
export function primary(x: Extended, c:boolean) { if(x instanceof Base) { const y=c?x.check():null; if(y) y.run(); } }
export function alternate(x: Extended, c:boolean) { if(x instanceof Base) { const y=c?null:x.check(); if(y) y.run(); } }
export function clash(x: Extended, v: Root) { if(x instanceof Base) { const y=x.check(); {const y=v;y.run();} y.run(); } }
export async function projected(x:Future) {if(x instanceof AsyncBase) { const y=await x.check(); y.run(); }}
export async function staticType(x:Future) {if(x instanceof AsyncBase) { const y:Root=await x.check(); y.run(); }}
export function opposite(x: Alternate) { if(x instanceof Last) x.check().run(); }
export function nullable(x: Child | undefined) { if(x instanceof Base) {const y=x.check(); y.run();} }
export async function possible(x: AsyncChild | undefined) { if(x instanceof AsyncBase) {const y=await x.check(); y.run();} }`,
    },
    [
      'Method:actual.ts:Base.check#0 -> Class:actual.ts:Root',
      'Method:actual.ts:Child.check#0 -> Class:actual.ts:Branch',
      'Method:actual.ts:Last.check#0 -> Class:actual.ts:Twig',
      'Method:actual.ts:Other.check#0 -> Class:actual.ts:OtherRun',
      'Method:actual.ts:AsyncBase.check#0 -> Class:actual.ts:Root',
      'Method:actual.ts:AsyncChild.check#0 -> Class:actual.ts:Branch',
      ...[
        'direct',
        'parent',
        'save',
        'plain',
        'typed',
        'primary',
        'alternate',
        'clash',
        'nullable',
      ].map((name) => `Function:app.ts:${name} -> Method:actual.ts:Child.check#0`),
      'Function:app.ts:nested -> Method:actual.ts:Last.check#0',
      'Function:app.ts:predicate -> Method:actual.ts:Last.check#0',
      ...['other', 'flat', 'shadow', 'reset'].map(
        (name) => `Function:app.ts:${name} -> Method:actual.ts:Base.check#0`,
      ),
      ...[
        'direct',
        'parent',
        'save',
        'plain',
        'primary',
        'alternate',
        'projected',
        'clash',
        'nullable',
        'possible',
      ].map((name) => `Function:app.ts:${name} -> Method:actual.ts:Branch.run#0`),
      'Function:app.ts:nested -> Method:actual.ts:Twig.run#0',
      'Function:app.ts:predicate -> Method:actual.ts:Twig.run#0',
      ...['other', 'flat', 'shadow', 'typed', 'reset', 'staticType', 'clash'].map(
        (name) => `Function:app.ts:${name} -> Method:actual.ts:Root.run#0`,
      ),
      'Function:app.ts:predicate -> Function:actual.ts:isLast',
      'Function:app.ts:reset -> Class:actual.ts:Base',
      ...['projected', 'staticType', 'possible'].map(
        (name) => `Function:app.ts:${name} -> Method:actual.ts:AsyncChild.check#0`,
      ),
      'Function:app.ts:opposite -> Method:actual.ts:Other.check#0',
      'Function:app.ts:opposite -> Method:actual.ts:OtherRun.run#0',
    ],
  );
});

test('retains the first incompatible signature when testing classes without type aliases', async () => {
  await assertCachedCalls(
    {
      'actual.ts': `export class Root { run() {} }
export class Branch extends Root { override run() {} extra = 1 }
export class OtherRun { run() {} label = '' }
export class Base { check(): Root { return new Root(); } common = 0 }
export class Child extends Base { override check(): Branch { return new Branch(); } extra = 1 }
export class Sibling extends Base { override check(): Branch { return new Branch(); } label = '' }
export class Other { check(): OtherRun { return new OtherRun(); } label = '' }
export class Plain { check(): Root { return new Root(); } }
export class Bare { check(): Branch { return new Branch(); } }
export class Built { check() { return new Branch(); } }
export class Wide {
  ${Array.from({ length: 36 }, (_, i) => 'field' + i + '=0;').join(' ')}
  check(): Branch { return new Branch(); }
}`,
      'app.ts': `import { Child, Base, Other, Sibling, Plain, Bare, Built, Wide } from './actual.js';
class Decoy { check() {} run() {} }
export function direct(x:Child) { if (x instanceof Other) x.check().run(); }
export function saved(x:Child) { if (x instanceof Other) { const y=x.check(); y.run(); } }
export function reverse(x:Other) { if (x instanceof Child) x.check().run(); }
export function sibling(x:Child) { if (x instanceof Sibling) x.check().run(); }
export function ordered(x:Base) { if (x instanceof Child && x instanceof Other) x.check().run(); }
export function compatible(x:Plain) { if (x instanceof Bare) x.check().run(); }
export function incompatible(x:Bare) { if (x instanceof Plain) x.check().run(); }
export function mutable(x:Child) { if (x instanceof Other) { x=new Child(); x.check().run(); } }
export function nested(x:Child) { if (x instanceof Other) { const x=new Other(); x.check().run(); } }
export function inferred(x:Built) { if (x instanceof Plain) x.check().run(); }
export function wide(x:Plain) { if (x instanceof Wide) x.check().run(); }
export function wideConflict(x:Other) { if (x instanceof Wide && x) x.check().run(); }
export function widePrior(x:Wide) { if (x instanceof Other) x.check().run(); }
export function copied(x:Base) { if (x instanceof Child && x instanceof Base) { const a=x; const copy=a; x=new Base(); copy.check().run(); } }
export function restored(x:Base) { if (x instanceof Child && x instanceof Base) { x=new Base(); const copy=x; copy.check().run(); } }
export function annotated(x:Base) { if (x instanceof Child && x instanceof Base) { const copy:Base=x; copy.check().run(); } }
export function captured(x:Base) { if (x instanceof Child) { const copy=x; return () => copy.check().run(); } }`,
    },
    [
      'Method:actual.ts:Base.check#0 -> Class:actual.ts:Root',
      'Method:actual.ts:Child.check#0 -> Class:actual.ts:Branch',
      'Method:actual.ts:Sibling.check#0 -> Class:actual.ts:Branch',
      'Method:actual.ts:Other.check#0 -> Class:actual.ts:OtherRun',
      'Method:actual.ts:Plain.check#0 -> Class:actual.ts:Root',
      'Method:actual.ts:Bare.check#0 -> Class:actual.ts:Branch',
      'Method:actual.ts:Built.check#0 -> Class:actual.ts:Branch',
      'Method:actual.ts:Wide.check#0 -> Class:actual.ts:Branch',
      'Function:app.ts:captured.fn@18:82 -> Method:actual.ts:Child.check#0',
      'Function:app.ts:captured.fn@18:82 -> Method:actual.ts:Branch.run#0',
      ...['direct', 'saved', 'sibling', 'ordered', 'mutable', 'copied'].map(
        (name) => `Function:app.ts:${name} -> Method:actual.ts:Child.check#0`,
      ),
      ...['reverse', 'nested', 'wideConflict'].map(
        (name) => `Function:app.ts:${name} -> Method:actual.ts:Other.check#0`,
      ),
      'Function:app.ts:compatible -> Method:actual.ts:Bare.check#0',
      'Function:app.ts:incompatible -> Method:actual.ts:Bare.check#0',
      ...[
        'direct',
        'saved',
        'sibling',
        'ordered',
        'mutable',
        'compatible',
        'incompatible',
        'inferred',
        'wide',
        'widePrior',
        'copied',
      ].map((name) => `Function:app.ts:${name} -> Method:actual.ts:Branch.run#0`),
      ...['reverse', 'nested', 'wideConflict'].map(
        (name) => `Function:app.ts:${name} -> Method:actual.ts:OtherRun.run#0`,
      ),
      'Function:app.ts:mutable -> Class:actual.ts:Child',
      'Function:app.ts:nested -> Class:actual.ts:Other',
      'Function:app.ts:inferred -> Method:actual.ts:Built.check#0',
      'Function:app.ts:wide -> Method:actual.ts:Wide.check#0',
      'Function:app.ts:widePrior -> Method:actual.ts:Wide.check#0',
      'Function:app.ts:copied -> Class:actual.ts:Base',
      'Function:app.ts:restored -> Class:actual.ts:Base',
      'Function:app.ts:restored -> Method:actual.ts:Base.check#0',
      'Function:app.ts:annotated -> Method:actual.ts:Base.check#0',
      'Function:app.ts:restored -> Method:actual.ts:Root.run#0',
      'Function:app.ts:annotated -> Method:actual.ts:Root.run#0',
    ],
  );
});

test('keeps decorated methods on their declaring class after a guard', async () => {
  await assertCachedCalls(
    {
      'actual.ts': `function inspect<T>(value:T, _context:unknown):T { return value; }
export class A { run() {} extra = 1; }
export class B { run() {} other = true; }
@inspect
export class Decorated {
  @inspect
  check() { return new A(); }
}
export class Plain { check() { return new B(); } }`,
      'app.ts': `import { Decorated, Plain } from './actual.js';
export function method(x:Decorated) { if (x instanceof Plain) x.check().run(); }
export function opposite(x:Plain) { if (x instanceof Decorated) x.check().run(); }`,
    },
    [
      'Method:actual.ts:Decorated.check#0 -> Class:actual.ts:A',
      'Method:actual.ts:Plain.check#0 -> Class:actual.ts:B',
      'Function:app.ts:method -> Method:actual.ts:Decorated.check#0',
      'Function:app.ts:method -> Method:actual.ts:A.run#0',
      'Function:app.ts:opposite -> Method:actual.ts:Plain.check#0',
      'Function:app.ts:opposite -> Method:actual.ts:B.run#0',
    ],
  );
});

test('distinguishes primitive and constructed method results under structural guards', async () => {
  await assertCachedCalls(
    {
      'values.ts': `export class A { run() {} left = 1; }
export class B { run() {} right = ''; }`,
      'app.ts': `import { A, B } from './values.js';
class LocalA { check() { const value = new A(); return value; } }
class LocalB { check() { const value = new B(); return value; } }
class TaskA { async check() { return new A(); } }
class TaskB { async check() { return new B(); } }
class Numeric { check() { return 1; } }
class Same { check() { return 2; } }
class Textual { check() { return 'x'; } }
export function local(x:LocalB) { if (x instanceof LocalA) x.check().run(); }
export function task(x:TaskA) { if (x instanceof TaskB) x.check(); }
export function different(x:Numeric) { if (x instanceof Textual) x.check(); }
export function compatible(x:Numeric) { if (x instanceof Same) x.check(); }
class Defaulted { check(flag=true) { return 1; } }
class Optional { check(flag?:boolean) { return 1; } }
export function defaulted(x:Defaulted) { if (x instanceof Textual) x.check(); }
export function optional(x:Optional) { if (x instanceof Textual) x.check(); }`,
    },
    [
      'Method:app.ts:LocalA.check#0 -> Class:values.ts:A',
      'Method:app.ts:LocalB.check#0 -> Class:values.ts:B',
      'Method:app.ts:TaskA.check#0 -> Class:values.ts:A',
      'Method:app.ts:TaskB.check#0 -> Class:values.ts:B',
      'Function:app.ts:local -> Method:app.ts:LocalB.check#0',
      'Function:app.ts:local -> Method:values.ts:B.run#0',
      'Function:app.ts:task -> Method:app.ts:TaskA.check#0',
      'Function:app.ts:different -> Method:app.ts:Numeric.check#0',
      'Function:app.ts:compatible -> Method:app.ts:Same.check#0',
      'Function:app.ts:defaulted -> Method:app.ts:Defaulted.check#1',
      'Function:app.ts:optional -> Method:app.ts:Optional.check#1',
    ],
  );
});

const tupleImports = [
  "type Keys = { [K in keyof /* gap */ import('./model.js').Item]: import('./model.js').Item[K] };",
  "type Items = [import('./model.js').Item, ...import('./model.js').Item[]];",
  "type Wrapped = import('./model.js').Batch<import('./model.js').Item>;",
  "type Query = typeof import('./model.js').create;",
].join('\n');

test('retains type-only imports through mapped and rest types on cache replay', async () => {
  await assertCachedCalls(
    {
      'model.ts':
        'export class Item { field = 1 } export interface Batch<T> { value: T } export declare function create(): Item;',
      'types.ts': tupleImports,
      'types.d.mts': tupleImports,
      'runtime.ts': tupleImports + "\nexport const load = () => import('./model.js');",
    },
    [],
    ({ graph }) => {
      assert.deepEqual([...graph.iterRelationshipsByType('ACCESSES')], []);
      assert.deepEqual(
        Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
          edge.sourceId,
          edge.targetId,
          edge.reason,
        ]).sort(),
        [
          ['File:runtime.ts', 'File:model.ts', 'typescript-scope: import (deferred)'],
          ['File:types.d.mts', 'File:model.ts', 'typescript-scope: import (type-only)'],
          ['File:types.ts', 'File:model.ts', 'typescript-scope: import (type-only)'],
        ],
      );
    },
  );
});

test('preserves call targets after optional tuple spreads in rest parameters', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-tuple-spreads-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'api.ts': `export class First { read() { return 1; } }
export class Second { read() { return 2; } }
export function pick(value: void, ...args: [string, ...[number?]]): First { throw value; }
export type Options = [...[Second?]];`,
    'app.ts': `import * as api from './api.js';
class First { read() { return 3; } }
function pick(): First { throw 1; }
export function empty() { return api.pick(undefined, 'ok').read(); }
export function full() { return api.pick(undefined, 'ok', 5).read(); }
export function local() { return pick().read(); }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 6);
  assert.equal(counts.USES, 3);
  assert.equal(counts.IMPORTS, 1);
});

test('keeps adjacent rest signatures after an optional tuple spread', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-adjacent-tuples-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'lib.ts': `export class Group {
  first(...args: [void, ...[number?]]): number { throw 1; }
  second(...args: [string?, ...number[]]): number { throw 1; }
}`,
    'app.ts': `import { Group } from './lib.js';
export function both(g: Group) { return g.first(undefined, 1) + g.second('s', 1); }
export function empty(g: Group) { return g.first() + g.second(); }`,
  });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 4);
  assert.equal(counts.USES, 2);
});

for (const file of ['types.ts', 'types.tsx']) {
  test('retains spaced mapped modifiers and exact key spans in ' + file, async (t) => {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    const prefix = 'type 𝒯<K extends string> = { [P in K]';
    const parse = (source: string) => {
      const tree = parser.parse(source);
      return (typescriptProvider.recoverParseTree?.(tree, source) ?? tree).rootNode;
    };
    for (const [marker, token] of [
      ['? :', '?:'],
      ['+ ?:', '+?:'],
      ['- ? :', '-?:'],
      ['?/* note */:', '?:'],
      ['+/* note */?\r\n:', '+?:'],
      ['? // note\r\n:', '?:'],
    ]) {
      const source = prefix + marker + ' [string] };';
      const root = parse(source);
      assert.equal(root.hasError, false);
      const mark = root.descendantForIndex(prefix.length, prefix.length + 1);
      assert.ok(mark.parent);
      const parts = mark.parent.children.filter((n) => !n.isNamed);
      const colon = parts.at(-1);
      assert.ok(colon);
      assert.deepEqual(
        [
          parts.map((part) => part.type).join(''),
          mark.startIndex,
          colon.endIndex,
          source.slice(mark.startIndex, colon.endIndex),
        ],
        [token, prefix.length, prefix.length + marker.length, marker],
      );
      assert.equal(root.descendantsOfType('tuple_type')[0]?.text, '[string]');
    }
    for (const invalid of ['? ? :', '?? :', '+ :', '- :', '?+ :', '? user :', '? /* open :'])
      assert.ok(parse(prefix + invalid + ' [string] };').hasError);
    assert.ok(parse(prefix + '? : [string] }; const bad = ;').hasError);

    const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-mapped-modifiers-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFixtureRepo(root, {
      [file]: `class Item { run() {} }
type Opt<K extends string> = { [P in K]? : [Item] };
type Add<K extends string> = { [P in K]+ ?: [Item] };
type Clear<K extends string> = { [P in K]- ? : [Item] };
export function read(a: Opt<'x'>, b: Add<'x'>, c: Clear<'x'>) {
  a['x']?.[0].run();
  b['x']?.[0].run();
  c['x'][0].run();
}`,
    });
    const { counts } = await compareProject(root, { workerPoolSize: 1 });
    assert.equal(counts.CALLS, 3);
  });

  test('restores optional tuple spreads at their original spans in ' + file, async () => {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    const source = [
      'type 𝒯 = [string, ...[number?]];',
      'export type B = [...[𝒯? /* note */]];',
      'export function f(...args: [...["value"?]]): void {}',
    ].join('\r\n');
    const raw = parser.parse(source);
    const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
    assert.equal(tree.rootNode.hasError, false);
    assert.deepEqual(
      tree.rootNode
        .descendantsOfType('optional_type')
        .map((n) => [n.startIndex, n.endIndex, n.text]),
      ['number?', '𝒯?', '"value"?'].map((text) => {
        const start = source.indexOf(text);
        return [start, start + text.length, text];
      }),
    );
    assertTypeScriptRejections(parser, file, [
      ['type X = [...[number?];', 1005, true],
      ['type X = [...[number\n?]];', 1005, false],
      ['type X = [...[number /*\r\n*/ ?]];', 1005, false],
      ['type X = [...[T ? U]];', 1005, true],
      ['const x = [...[value?]];', 1109, true],
      ['type X = [...[T?]]; const x = ;', 1109, true],
    ]);
  });

  test('retains type-only imports inside wrapped type operators in ' + file, async () => {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    for (const [type, count] of [
      ["[...import('./model.js').Rows<import('./model.js').Item>]", 2],
      ["[...(import('./model.js').Item)[]]", 1],
      ["[...(import('./model.js').Item[])]", 1],
      ["[...typeof import('./model.js').Item[]]", 1],
      ["keyof readonly import('./model.js').Item[]", 1],
    ] as const) {
      const source = [
        'type Probe = ' + type + ';',
        "const kinds = [...typeof import('./model.js')];",
        "const letters = [...(import('./model.js').then.name)];",
      ].join('\n');
      const raw = parser.parse(source);
      const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
      assert.equal(tree.rootNode.hasError, false, type);
      const imports = (typescriptProvider.emitScopeCaptures?.(source, file, tree) ?? [])
        .filter((group) => group['@import.statement'])
        .map((group) => [group['@import.statement'].text, !!group['@import.type-only']]);
      assert.deepEqual(
        imports,
        [
          ...Array.from({ length: count }, () => ["import('./model.js')", true]),
          ["import('./model.js')", false],
          ["import('./model.js')", false],
        ],
        type,
      );
    }
  });

  test('retains type-only imports beside runtime spreads in ' + file, async () => {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    const source = [
      tupleImports,
      "type Mixed = keyof import('./model.js').Item | string;",
      "type Group = [... /* gap */ import('./model.js').Batch<number>[]];",
      "const letters = [...import('./model.js').then['name']];",
    ].join('\n');
    const raw = parser.parse(source);
    const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
    assert.equal(tree.rootNode.hasError, false);
    const imports = (typescriptProvider.emitScopeCaptures?.(source, file, tree) ?? [])
      .filter((group) => group['@import.statement'])
      .map((group) => [group['@import.statement'].range.startLine, !!group['@import.type-only']]);
    assert.deepEqual(imports, [
      [1, true],
      [1, true],
      [2, true],
      [2, true],
      [3, true],
      [3, true],
      [4, true],
      [5, true],
      [6, true],
      [7, false],
    ]);
    const mixed = tree.rootNode.namedChildren.find((node) => node.startPosition.row === 4);
    assert.equal(mixed?.childForFieldName('value')?.type, 'union_type');
  });

  test(
    'keeps import type suffixes and runtime import expressions distinct in ' + file,
    async () => {
      const parser = await createParserForLanguage(typescriptProvider.id, file);
      const source = [
        "let entries: import('fs').Dirent[];",
        "function f(items: readonly import('./m').Item<string>[], value: import('./m').Item['key']) {}",
        "type Options = import('./m', { with: { 'resolution-mode': 'require' } }).Item[];",
        "type Part = `${import('./m').Item['key']}`;",
        "void import('./m').then(mod => mod.Item);",
        "void import('./m').then['name'];",
        "type Factory = typeof import('./m').Item<string>;",
        // TS1141 rejects the nonliteral outer arguments. The inner type is still bound.
        "type Rejected = import(import('./keys').LookAt).Value;",
        "void import(import('./m').then.name);",
        'type Invalid = import({ x: 1 });',
      ].join('\n');
      const raw = parser.parse(source);
      const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
      // Nonliteral outer requests are rejected by both parsers. The inner
      // literal request on line 8 must still produce a type-only dependency.
      const lines = source.split('\n');
      assertTypeScriptRejections(parser, file, [
        [lines[7], 1141, true],
        [lines[9], 1141, true],
      ]);
      assert.deepEqual(
        [...new Set(tree.rootNode.descendantsOfType('ERROR').map((n) => n.startPosition.row + 1))],
        [8, 10],
      );
      assert.equal(
        parser.parse(lines.filter((_, i) => i !== 7 && i !== 9).join('\n')).rootNode.hasError,
        false,
      );
      const groups = typescriptProvider.emitScopeCaptures?.(source, file, tree) ?? [];
      assert.deepEqual(
        groups
          .filter((group) => group['@type-binding.type'])
          .map((group) => [group['@type-binding.name'].text, group['@type-binding.type'].text]),
        [
          ['entries', "import('fs').Dirent[]"],
          ['items', "readonly import('./m').Item<string>[]"],
          ['value', "import('./m').Item['key']"],
        ],
      );
      assert.deepEqual(
        groups
          .filter((group) => group['@import.statement'])
          .map((group) => [
            group['@import.statement'].range.startLine,
            !!group['@import.type-only'],
            group['@import.loader']?.text,
          ]),
        [
          [1, true, undefined],
          [2, true, undefined],
          [2, true, undefined],
          [3, true, 'require'],
          [4, true, undefined],
          [5, false, undefined],
          [6, false, undefined],
          [7, true, undefined],
          [8, true, undefined],
          [9, false, undefined],
          [9, false, undefined],
        ],
      );
      assertTypeScriptRejections(parser, file, [
        ["function f(items: import('./m').Item\n[]) {}", 1005, false],
        ["let value: import('./m', options).Item[];", 1005, true],
        ["let value: import('./m',).Item[];", 1005, true],
        ["let value: import('./m')?.Item[];", 1005, true],
        ["const value = import('./m').Item[];", 1011, true],
        ["type Broken = import('./m').Item<number> && Other;", 1005, false],
        ["const broken = value as import('./m').Item[].field;", 1005, false],
      ]);
    },
  );

  test('binds an imported array suffix before a union or intersection in ' + file, async () => {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    for (const [operator, type] of [
      ['|', 'union_type'],
      ['&', 'intersection_type'],
    ]) {
      const source = `type R𝒯 = Other ${operator} import('./m').Item /* comment */ [];`;
      const raw = parser.parse(source);
      const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
      assert.equal(tree.rootNode.hasError, false);
      const array = tree.rootNode.descendantsOfType('array_type')[0];
      assert.equal(array?.text, "import('./m').Item /* comment */ []");
      assert.equal(array?.parent?.type, type);
      assert.equal(array?.startIndex, source.indexOf('import('));
    }
    const cast = "const result = value as import('./m').Item['key'];";
    const rawCast = parser.parse(cast);
    const tree = typescriptProvider.recoverParseTree?.(rawCast, cast) ?? rawCast;
    assert.equal(tree.rootNode.hasError, false);
    const lookup = tree.rootNode.descendantsOfType('lookup_type')[0];
    assert.equal(lookup?.text, "import('./m').Item['key']");
    assert.equal(lookup?.parent?.type, 'as_expression');
  });

  test('preserves conditional infer boundaries in ' + file, async () => {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    const valid = [
      '(infer U extends string ? 1 : 0)',
      '{ [P in infer U extends keyof T ? 1 : 0]: T }',
      '{ [P in keyof T as infer U extends P ? 1 : 0]: T }',
      '[infer U extends string ? 1 : 0]',
      '{ value: infer U extends string ? 1 : 0 }',
      'Promise<infer U extends string ? 1 : 0>',
      '() => infer U extends string ? 1 : 0',
      'new () => (infer U extends string ? 1 : 0)',
      'new () => infer U extends string ? 1 : 0',
      '(new () => infer U extends string ? 1 : 0)',
      '((new () => infer U extends string ? 1 : 0))',
      'abstract new () => infer U extends string ? 1 : 0 /* gap */',
      'T[infer U extends string ? keyof T : never]',
      '((a: infer U extends string ? 1 : 0) => void)',
      'keyof infer U extends string',
      'infer U extends string',
    ];
    // The grammar accepts this index key. The checker rejects generic index keys (TS1337).
    const syntaxOnly = ['{ [key: infer U extends string ? string : number]: T }'];
    for (const operand of [...valid, ...syntaxOnly]) {
      const source = 'type Picked𝒯<T> = T extends ' + operand + ' ? U : never';
      const raw = parser.parse(source);
      const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
      assert.equal(tree.rootNode.hasError, false, operand);
      if (operand.includes('new () => infer U')) {
        const [signature] = tree.rootNode.descendantsOfType('constructor_type');
        assert.equal(
          signature?.childForFieldName('type')?.text,
          'infer U extends string ? 1 : 0',
          operand,
        );
      }
      const expected = operand.includes('?') ? 'infer U' : 'infer U extends string';
      assert.deepEqual(
        tree.rootNode.descendantsOfType('infer_type').map((node) => [node.startIndex, node.text]),
        [[source.indexOf('infer U'), expected]],
        operand,
      );
    }
    for (const result of [
      '(infer U)',
      '(infer U) extends string ? 1 : 0',
      '((infer U)) /* gap */ extends string ? 1 : 0',
      'new () => (infer U) extends string ? 1 : 0',
      '((infer U) extends string ? 1 : 0)',
    ]) {
      const source = 'type A<T> = T extends new () => ' + result + ' ? U : never';
      const raw = parser.parse(source);
      const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
      assert.equal(tree.rootNode.hasError, false, result);
      const [signature] = tree.rootNode.descendantsOfType('constructor_type');
      assert.equal(signature?.childForFieldName('type')?.text, result);
    }
    assertTypeScriptRejections(parser, file, [
      ['type A<T> = T extends (infer U\nextends string ? 1 : 0) ? U : never', 1005, false],
      [
        'type A<T> = T extends (a: infer U extends string ? 1 : 0) => void ? U : never',
        1005,
        false,
      ],
      ['type A<T> = T extends new () => infer U\nextends string ? 1 : 0 ? U : never', 1005, false],
      [
        'type A<T> = T extends new (a: infer U extends string ? 1 : 0) => void ? U : never',
        1005,
        false,
      ],
      ['type A<T> = T extends new () => (infer U) extends string ? 1 : ? U : never', 1005, true],
    ]);
  });
}

test('inline imports separate CommonJS object values from exported types', async () => {
  // TS2694 applies to each object property, including the one re-exported as Public.
  const item = 'class Item { x = 1; run() {} }';
  await assertCachedCalls(
    {
      'literal.js': item + '\nmodule.exports = { Item };',
      'runtime.js': `const { Item } = require('./literal.js');
function use() { const v = new Item(); v.run(); return v.x; }`,
      'named.js': item + '\nmodule.exports = { Item: Item };',
      'nested.js': 'module.exports = { Item: ' + item + ' };',
      'barrel.ts': "export { Item as Public } from './literal.js';",
      'direct.js': item + '\nmodule.exports.Item = Item;',
      'app.ts': `type Alias = import('./barrel.js').Public;
function check(a: import('./literal.js').Item, b: import('./named.js').Item,
               c: import('./nested.js').Item, d: Alias, p: import('./direct.js').Item) {
  a.run(); b.run(); c.run(); d.run(); p.run();
  return a.x + b.x + c.x + d.x + p.x;
}`,
    },
    [
      'Function:app.ts:check -> Method:direct.js:Item.run#0',
      'Function:runtime.js:use -> Class:literal.js:Item',
      'Function:runtime.js:use -> Method:literal.js:Item.run#0',
    ],
    ({ graph }) => {
      assert.deepEqual(
        Array.from(graph.iterRelationshipsByType('ACCESSES'), (edge) => [
          edge.sourceId,
          edge.targetId,
        ]).sort(),
        [
          ['File:direct.js', 'Class:direct.js:Item'],
          ['Function:app.ts:check', 'Property:direct.js:Item.x'],
          ['Function:runtime.js:use', 'Property:literal.js:Item.x'],
        ],
      );
    },
  );
});

test('private members of imported receivers require the declaring class scope', async () => {
  await assertCachedCalls(
    {
      'other.ts': 'export class Box { #key = 2; #read() {} value = 3; read() {} }',
      'app.ts': `type Other = import('./other.js').Box;
export class Box {
  #key = 1;
  #read() {}
  check(other: import('./other.js').Box, alias: Other, self: Box) {
    other.#read(); alias.#read(); self.#read(); other.read();
    return other.#key + alias.#key + self.#key + other.value;
  }
}`,
    },
    [
      'Method:app.ts:Box.check#3 -> Method:app.ts:Box.#read#0',
      'Method:app.ts:Box.check#3 -> Method:other.ts:Box.read#0',
    ],
    ({ graph }) => {
      assert.deepEqual(
        Array.from(graph.iterRelationshipsByType('ACCESSES'), (edge) => edge.targetId).sort(),
        ['Property:app.ts:Box.#key', 'Property:other.ts:Box.value'],
      );
    },
  );
});

test('derived private fields with the same spelling stay distinct across nested classes', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export class Base {
  #key = 1;
  #read() {}
  check(child: Child) {
    child.#read();
    class Other {
      #key = 3;
      #read() {}
      check() { child.#read(); return child.#key; }
    }
    return child.#key;
  }
}
class Child extends Base { #key = 2; #read() {} }`,
    },
    ['Method:app.ts:Base.check#1 -> Method:app.ts:Base.#read#0'],
    ({ graph }) => {
      assert.deepEqual(
        Array.from(graph.iterRelationshipsByType('ACCESSES'), (edge) => [
          edge.sourceId,
          edge.targetId,
        ]),
        [['Method:app.ts:Base.check#1', 'Property:app.ts:Base.#key']],
      );
    },
  );
});

test('only a whole CommonJS object assignment marks its named properties as values', () => {
  for (const operator of ['=', '==', '===', '+=', '&&=', '||=', '??=']) {
    const source = "require('first'); module.exports " + operator + ' { Item };';
    emitJsScopeCaptures(source, 'probe.js');
    const scope = declarationScope(collectCommonJsModuleKind('probe.js'));
    assert.equal(!!scope?.commonJsObjectExport, operator === '=', operator);
  }
});

test('a mixed CommonJS assignment keeps value and type publication separate through barrels', async () => {
  const declarations = 'class Extra { run() {} } class Item {}\n';
  await assertCachedCalls(
    {
      'replaced.js': declarations + 'module.exports = { Item }; module.exports.Extra = Extra;',
      'direct.js': declarations + 'module.exports.group = { Item }; module.exports.Extra = Extra;',
      'barrel.ts': `export { Extra as Invalid } from './replaced.js';
export { Extra as Valid } from './direct.js';`,
      'app.ts': `function direct(a: import('./replaced.js').Extra, b: import('./direct.js').Extra) {
  a.run(); b.run();
}
function viaBarrel(a: import('./barrel.js').Invalid, b: import('./barrel.js').Valid) {
  a.run(); b.run();
}`,
    },
    [
      'Function:app.ts:direct -> Method:direct.js:Extra.run#0',
      'Function:app.ts:viaBarrel -> Method:direct.js:Extra.run#0',
    ],
    ({ graph }) => {
      const dependencies = [...graph.iterRelationshipsByType('IMPORTS')].filter(
        (edge) => edge.sourceId === 'File:app.ts',
      );
      assert.deepEqual(dependencies.map((edge) => edge.targetId).sort(), [
        'File:barrel.ts',
        'File:direct.js',
        'File:replaced.js',
      ]);
      for (const edge of dependencies)
        assert.equal(edge.reason, 'typescript-scope: import (type-only)');
    },
  );
});

for (const file of ['app.ts', 'app.js']) {
  test('static private names and public string keys stay distinct in ' + file, async () => {
    await assertCachedCalls(
      {
        [file]: `class Owner {
  static #key = 1;
  static #read() {}
  static check() {
    Owner.#read(); Other.#read(); Other['#read']();
    return Owner.#key + Other.#key;
  }
}
class Other {
  static #key = 2;
  static #read() {}
  static ['#read']() {}
}`,
      },
      [
        `Method:${file}:Owner.check#0 -> Method:${file}:Owner.#read#0`,
        `Method:${file}:Owner.check#0 -> Method:${file}:Other.["#read"]#0`,
      ],
      ({ graph }) => {
        assert.deepEqual(
          Array.from(graph.iterRelationshipsByType('ACCESSES'), (edge) => edge.targetId),
          [`Property:${file}:Owner.#key`],
        );
      },
    );
  });
}
