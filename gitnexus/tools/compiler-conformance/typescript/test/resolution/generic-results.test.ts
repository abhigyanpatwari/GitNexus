import { it } from 'node:test';
import { locatedCalls } from '../../../native/graph.mjs';
import { comparePublishedCalls } from '../../check.mjs';
import { compilerReport } from '../../compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import type { PipelineResult } from '../../../support/fixtures.js';

it('retains derived generic inputs when a guard tests their own base', async () => {
  const child = ['derived', 'alias', 'predicate', 'property', 'optional', 'staticKey'];
  // A required field on Peer preserves the first arm of the intersection.
  const intersections = ['intersection', 'snapshot', 'saved'];
  await assertCachedCalls(
    {
      'app.ts': `class Base { run() {} }
class Child extends Base { override run() {} key = 1; }
class Peer extends Base { override run() {} other = 1; }
class Optional { run() {} option?: string; }
class Static { run() {} static flag = true; }
function id<T>(value: T): T { return value; }
function isBase(x: Base): x is Base { return x instanceof Base; }
export function derived(x: Child) { if (x instanceof Base) id(x).run(); }
export function alias(x: Child) { const ok = x instanceof Base; if (ok) id(x).run(); }
export function predicate(x: Child) { if (isBase(x)) id(x).run(); }
export function property(x: { item: Child }) { if (x.item instanceof Base) id(x.item).run(); }
export function optional(x: Optional) { if (x instanceof Child) id(x).run(); }
export function staticKey(x: Static) { if (x instanceof Child) id(x).run(); }
export function intersection(x: Peer) { const ok = x instanceof Child; if (ok) id(x).run(); }
export function snapshot(x: Peer) { if (x instanceof Child) { const y = x; id(y).run(); } }
export function saved(x: Peer) { if (x instanceof Child) { const y = id(x); y.run(); } }`,
    },
    [
      ...[...child, ...intersections].map(
        (name) => `Function:app.ts:${name} -> Function:app.ts:id`,
      ),
      ...child.map((name) => `Function:app.ts:${name} -> Method:app.ts:Child.run#0`),
      ...intersections.map((name) => `Function:app.ts:${name} -> Method:app.ts:Peer.run#0`),
      'Function:app.ts:predicate -> Function:app.ts:isBase',
    ],
  );
});

it('uses the selected method signature on an intersected generic argument', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Common {}
class Numbers extends Common { run(n: number) {} }
class Texts extends Common { run(s: string) {} }
class First { run() {} own = 1; other(x: number) {} }
class Second { run() {} peer = 1; other(x: string) {} }
class Root { run() {} shared = 1; }
class Earlier extends Root { override run() {} override shared = 2; }
class Later extends Root { override run() {} other = 3; }
function id<T>(x: T): T { return x; }
export function numeric(x: Numbers) { if (x instanceof Texts) id(x).run(1); }
export function textual(x: Numbers) { if (x instanceof Texts) id(x).run('key'); }
export function separate(x: First) { if (x instanceof Second) id(x).run(); }
export function inherited(x: Earlier) { if (x instanceof Later) id(x).run(); }`,
    },
    [
      ...['numeric', 'textual', 'separate', 'inherited'].map(
        (name) => `Function:app.ts:${name} -> Function:app.ts:id`,
      ),
      'Function:app.ts:numeric -> Method:app.ts:Numbers.run#1',
      'Function:app.ts:textual -> Method:app.ts:Texts.run#1',
      'Function:app.ts:separate -> Method:app.ts:First.run#0',
      'Function:app.ts:inherited -> Method:app.ts:Later.run#0',
    ],
  );
});

it('distinguishes incompatible primitive properties on guarded class arguments', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Count { value = 1; run() {} }
class More { value = 2; run() {} }
class Label { value = 'a'; run() {} }
class Amount { value: number = 3; run() {} }
class Large { value = 42n; run() {} }
function id<T>(x: T): T { return x; }
export function conflict(x: Count) { if (x instanceof Label) id(x).run(); }
export function sameKind(x: Count) { if (x instanceof More) id(x).run(); }
export function annotated(x: Label) { if (x instanceof Amount) id(x).run(); }
export function bigint(x: Large) { if (x instanceof Count) id(x).run(); }`,
    },
    [
      ...['conflict', 'sameKind', 'annotated', 'bigint'].map(
        (name) => `Function:app.ts:${name} -> Function:app.ts:id`,
      ),
      'Function:app.ts:conflict -> Method:app.ts:Count.run#0',
      'Function:app.ts:sameKind -> Method:app.ts:More.run#0',
      'Function:app.ts:annotated -> Method:app.ts:Label.run#0',
      'Function:app.ts:bigint -> Method:app.ts:Large.run#0',
    ],
  );
});

function compareGuardedMethods({ graph, repoPath, usedWorkerPool }: PipelineResult) {
  if (!usedWorkerPool) return;
  const { CALLS, publishedCalls } = compilerReport(repoPath);
  const selected = CALLS.sites.flatMap((site, i) =>
    publishedCalls[i].member ? [{ ...site, caller: publishedCalls[i].caller }] : [],
  );
  comparePublishedCalls(selected, locatedCalls(graph, new Set(['run', 'own'])), []);
}

it('checks bigint properties inherited from merged interfaces on both typed grammars', async () => {
  const source = `const bigint = 0;
type BigInt = number;
class Count { value = 1; run() {} }
class Large { value = 2n; run() {} }
class BigBase {}
interface BigBase { value: bigint; }
class Wide extends BigBase { run() {} }
class NumBase {}
interface NumBase { value: number; }
class Plain extends NumBase { run() {} }
class OtherBase {}
interface OtherBase { value: BigInt; }
class Named extends OtherBase { run() {} }
class GroupBase {}
interface GroupBase { value: (bigint); }
class Grouped extends GroupBase { run() {} }
function id<T>(x: T): T { return x; }
export function conflict(x: Count) { if (x instanceof Wide) id(x).run(); }
export function matching(x: Large) { if (x instanceof Wide) id(x).run(); }
export function reverse(x: Large) { if (x instanceof Plain) id(x).run(); }
export function numeric(x: Count) { if (x instanceof Plain) id(x).run(); }
export function opaque(x: Count) { if (x instanceof Named) x.run(); }
export function grouped(x: Count) { if (x instanceof Grouped) x.run(); }
export function shadow(x: Count, bigint: number) { if (x instanceof Wide) x.run(); }`;
  const files = { 'app.ts': source, 'view.tsx': source };
  const methods = {
    conflict: 'Count',
    matching: 'Wide',
    reverse: 'Large',
    numeric: 'Plain',
    opaque: 'Named',
    grouped: 'Count',
    shadow: 'Count',
  };
  await assertCachedCalls(
    files,
    Object.keys(files).flatMap((file) => [
      ...['conflict', 'matching', 'reverse', 'numeric'].map(
        (name) => `Function:${file}:${name} -> Function:${file}:id`,
      ),
      ...Object.entries(methods).map(
        ([name, owner]) => `Function:${file}:${name} -> Method:${file}:${owner}.run#0`,
      ),
    ]),
    compareGuardedMethods,
  );
});

it('keeps an interface signature without dispatching to unrelated implementors after instanceof', async () => {
  const identity = [
    'clash',
    'same',
    'reverse',
    'child',
    'alias',
    'saved',
    'own',
    'first',
    'empty',
    'generic',
    'matching',
    'quantity',
  ];
  const methods = {
    clash: 'Big.run#0',
    direct: 'Big.run#0',
    same: 'Large.run#0',
    reverse: 'Num.run#0',
    reverseDirect: 'Num.run#0',
    number: 'Count.run#0',
    child: 'Big.run#0',
    inherited: 'Big.run#0',
    alias: 'Big.run#0',
    saved: 'Big.run#0',
    own: 'Count.own#0',
    first: 'First.run#1',
    second: 'Other.run#1',
    empty: 'Big.run#0',
    concrete: 'BigImpl.run#0',
    generic: 'Generic.run#0',
    genericDirect: 'Generic.run#0',
    matching: 'Count.run#0',
    quantity: 'Exact.run#0',
    equal: 'Large.run#0',
    lexical: 'Count.run#0',
  };
  await assertCachedCalls(
    {
      'model.ts': `export interface Big { value: bigint; run(): void; }
export interface Num { value: number; run(): void; }
export interface Generic<T> { value: T; run(): void; }
export interface Parent extends Big {}
export interface First { value: bigint; run(n: number): void; }
export type Alias = Big;
export class Count { value = 1; run() {} own() {} }
export class Large { value = 1n; run() {} }
export class Child extends Count {}
export class Other { value = 1; run(n: string) {} }
export class BigImpl implements Big { value = 2n; run() {} }
export class NumImpl implements Num { value = 2; run() {} }
export class Empty {}
export type Quantity = bigint;
export interface Exact { value: Quantity; run(): void; }`,
      'app.ts': `import { Big, Num, Exact, Generic, Parent, Alias, Count, Large, Child, Other, First, Empty, BigImpl } from './model.js';
function id<T>(x: T): T { return x; }
export function clash(x: Big) { if (x instanceof Count) id(x).run(); }
export function direct(x: Big) { if (x instanceof Count) x.run(); }
export function same(x: Big) { if (x instanceof Large) id(x).run(); }
export function reverse(x: Num) { if (x instanceof Large) id(x).run(); }
export function reverseDirect(x: Num) { if (x instanceof Large) x.run(); }
export function number(x: Num) { if (x instanceof Count) x.run(); }
export function child(x: Big) { if (x instanceof Child) id(x).run(); }
export function inherited(x: Parent) { if (x instanceof Count) x.run(); }
export function alias(x: Alias) { if (x instanceof Count) id(x).run(); }
export function saved(x: Big) { if (x instanceof Count) { const y = id(x); y.run(); } }
export function own(x: Big) { if (x instanceof Count) { const y = id(x); y.own(); } }
export function first(x: First) { if (x instanceof Other) id(x).run(1); }
export function second(x: First) { if (x instanceof Other) x.run("s"); }
export function empty(x: Big) { if (x instanceof Empty) id(x).run(); }
export function concrete(x: Big) { if (x instanceof BigImpl) x.run(); }
export function generic(x: Generic<bigint>) { if (x instanceof Count) id(x).run(); }
export function genericDirect(x: Generic<bigint>) { if (x instanceof Count) x.run(); }
export function matching(x: Generic<number>) { if (x instanceof Count) id(x).run(); }
export function quantity(x: Exact) { if (x instanceof Count) id(x).run(); }
export function equal(x: Exact) { if (x instanceof Large) x.run(); }
export function lexical(x: Big) { if (x instanceof Count) { const x = new Count(); x.run(); } }`,
      'decoy.ts': `export class Count { value = 3n; run() {} own() {} }
export interface Big { value: number; run(): void; }`,
    },
    [
      ...identity.map((name) => `Function:app.ts:${name} -> Function:app.ts:id`),
      ...Object.entries(methods).map(
        ([name, method]) => `Function:app.ts:${name} -> Method:model.ts:${method}`,
      ),
      'Function:app.ts:lexical -> Class:model.ts:Count',
    ],
    compareGuardedMethods,
  );
});

it('compares optional fields and method returns on guarded interface receivers', async () => {
  const cases = [
    ['conflict', 'Partial', 'Count', 'Partial'],
    ['matching', 'Partial', 'Large', 'Large'],
    ['option', 'Partial', 'OptionalCount', 'Partial'],
    ['both', 'Partial', 'OptionalLarge', 'OptionalLarge'],
    ['missing', 'Partial', 'Missing', 'Partial'],
    ['different', 'Partial', 'Extra', 'Extra'],
    ['method', 'Partial', 'ExtraMethod', 'ExtraMethod'],
    ['changed', 'Partial', 'Numeric', 'Numeric'],
    ['staticKey', 'Partial', 'Static', 'Partial'],
    ['parameter', 'Partial', 'Parameter', 'Partial'],
    ['parameterConflict', 'Partial', 'OptionalParameter', 'Partial'],
    ['parameterMatch', 'OptionalNumber', 'OptionalParameter', 'OptionalParameter'],
    ['optionalMethod', 'Reader', 'OptionalReader', 'OptionalReader'],
    ['derived', 'Inherited', 'Count', 'Partial'],
    ['alias', 'Named', 'Count', 'Named'],
    ['result', 'Numbered', 'TextResult', 'Numbered'],
    ['unknownResult', 'Numbered', 'Opaque', 'Numbered'],
    ['additional', 'Numbered', 'OpaqueTag', 'OpaqueTag'],
    ['equal', 'Numbered', 'Numeric', 'Numeric'],
    ['discard', 'Discard', 'Numeric', 'Numeric'],
    ['override', 'Override', 'Numeric', 'Override'],
    ['parent', 'Same', 'Numeric', 'Numeric'],
  ];
  const assertions = cases.map(
    ([name, type, tested]) =>
      `export function ${name}(x: ${type}) { if (x instanceof ${tested}) x.run(); }
export function ${name}ID(x: ${type}) { if (x instanceof ${tested}) id(x).run(); }`,
  );
  await assertCachedCalls(
    {
      'app.ts': `interface Partial { value?: bigint; run(): void; }
interface Inherited extends Partial {}
interface OptionalNumber { value?: number; run(): void; }
interface Reader { read?(): void; run(): void; }
type Quantity = bigint;
interface Named { value?: Quantity; run(): void; }
interface Numbered { run(): number; }
interface Discard { run(): void; }
class Count { value = 1; run() {} }
class Large { value = 1n; run() {} }
class OptionalCount { value?: number; run() {} }
class OptionalLarge { value?: bigint; run() {} }
class Missing { run() {} }
class Extra { tag = 1; run() {} }
class ExtraMethod { run() {} other() {} }
class Static { static value = 1; run() {} }
class Parameter { constructor(public value: number) {} run() {} }
class OptionalParameter { constructor(public value?: number) {} run() {} }
class OptionalReader { read?(): void; run() {} }
class Opaque { run(): any { return 1; } }
class OpaqueTag { tag = 1; run(): any { return 1; } }
class Numeric { run(): number { return 1; } }
class TextResult { run() { return "s"; } }
class Decoy implements Numbered { run() { return 2; } }
interface Override extends Numeric { run(): number; }
interface Same extends Numeric {}
function id<T>(x:T):T {return x;}
${assertions.join('\n')}`,
    },
    cases.flatMap(([name, , , target]) => [
      `Function:app.ts:${name} -> Method:app.ts:${target}.run#0`,
      `Function:app.ts:${name}ID -> Method:app.ts:${target}.run#0`,
      `Function:app.ts:${name}ID -> Function:app.ts:id`,
    ]),
    compareGuardedMethods,
  );
});

it('keeps aliased tests on readonly named fields and constructor properties', async () => {
  const base = ['writable', 'ordinary', 'pending', 'reassigned'];
  const child = ['field', 'parameter', 'predicate', 'nested', 'reverse', 'qualified'];
  await assertCachedCalls(
    {
      'owners.ts': `export class Base { run() {} }
export class Child extends Base { override run() {} key = 1; }
export class Mutable { item!: Base; constructor(item: Child) {} }
export class Frozen { readonly item!: Base; }
export class Locked { constructor(readonly item: Base) {} }
export function check(x: Base): x is Child { return x instanceof Child; }`,
      'app.ts': `import { Base as Root, Child as Actual, Mutable, Frozen, Locked, check } from './owners.js';
import * as Types from './owners.js';
class Qualified { readonly item!: Types.Base; }
class Base { run() {} }
class Child { run() {} }
function probe(x: Root): boolean { return x instanceof Actual; }
function id<T>(x: T): T { return x; }
export function writable(x: Mutable) { const ok = x.item instanceof Actual; if (ok) id(x.item).run(); }
export function field(x: Frozen) { const ok = x.item instanceof Actual; if (ok) id(x.item).run(); }
export function parameter(x: Locked) { const ok = x.item instanceof Actual; if (ok) id(x.item).run(); }
export function predicate(x: Locked) { const ok = check(x.item); if (ok) id(x.item).run(); }
export function ordinary(x: Mutable) { const ok = check(x.item); if (ok) id(x.item).run(); }
export function nested(x: Mutable) { if (x.item instanceof Actual) { const ok = x.item instanceof Root; if (ok) id(x.item).run(); } }
export function reverse(x: Frozen) { if (x.item instanceof Actual) { const ok = x.item instanceof Root; if (ok) id(x.item).run(); } }
export function qualified(x: Qualified) { const ok = x.item instanceof Actual; if (ok) id(x.item).run(); }
export function pending(x: Mutable) { const ok = x.item instanceof Actual; if (ok) { if (probe(x.item)) id(x.item).run(); } }
export function reassigned(x: Locked, next: Locked) { const ok = x.item instanceof Actual; x = next; if (ok) id(x.item).run(); }`,
    },
    [
      ...[...base, ...child].map((name) => `Function:app.ts:${name} -> Function:app.ts:id`),
      ...base.map((name) => `Function:app.ts:${name} -> Method:owners.ts:Base.run#0`),
      ...child.map((name) => `Function:app.ts:${name} -> Method:owners.ts:Child.run#0`),
      'Function:app.ts:predicate -> Function:owners.ts:check',
      'Function:app.ts:ordinary -> Function:owners.ts:check',
      'Function:app.ts:pending -> Function:app.ts:probe',
    ],
  );
});

it('resolves an aliased property test at its nearest unique declaration', async () => {
  const child = ['direct', 'extended', 'fixed', 'inherited', 'nested'];
  const base = ['mutable', 'own', 'write'];
  // Both overrides declare item as any. Neither can inherit a run target.
  const unknown = ['hidden', 'merged'];
  await assertCachedCalls(
    {
      'owners.ts': `export class Base { run() {} }
export class Child extends Base { override run() {} key = 1; }
export interface Locked { readonly item: Base; }
export interface Extended extends Locked {}
export type Fixed = { readonly item: Base };
export type Writable = { item: Base };
export class Holder { readonly item!: Base; }
export class Derived extends Holder { constructor() { super(); } }
export class Replacement extends Holder { declare item: Base; }
export class Hidden extends Holder { constructor(public override item = null as any) { super(); } }
export interface Merged extends Writable {}
export interface Merged { item: any; }`,
      'app.ts': `import { Base as Root, Child as Actual } from './owners.js';
import type { Locked as Config, Extended, Fixed, Writable, Derived, Replacement, Hidden, Merged } from './owners.js';
class Base { run() {} }
class Child { run() {} }
class Locked { item!: Base; }
function id<T>(x: T): T { return x; }
export function direct(x: Config) { const ok = x.item instanceof Actual; if (ok) id(x.item).run(); }
export function extended(x: Extended) { const ok = x.item instanceof Actual; if (ok) id(x.item).run(); }
export function fixed(x: Fixed) { const ok = x.item instanceof Actual; if (ok) id(x.item).run(); }
export function mutable(x: Writable) { const ok = x.item instanceof Actual; if (ok) id(x.item).run(); }
export function inherited(x: Derived) { const ok = x.item instanceof Actual; if (ok) id(x.item).run(); }
export function own(x: Replacement) { const ok = x.item instanceof Actual; if (ok) id(x.item).run(); }
export function write(x: Fixed, next: Fixed) { const ok = x.item instanceof Actual; x = next; if (ok) id(x.item).run(); }
export function nested(x: Config) { if (x.item instanceof Actual) { const ok = x.item instanceof Root; if (ok) id(x.item).run(); } }
export function hidden(x: Hidden) { const ok = x.item instanceof Actual; if (ok) id(x.item).run(); }
export function merged(x: Merged) { const ok = x.item instanceof Actual; if (ok) id(x.item).run(); }`,
    },
    [
      ...[...base, ...child, ...unknown].map(
        (name) => `Function:app.ts:${name} -> Function:app.ts:id`,
      ),
      ...base.map((name) => `Function:app.ts:${name} -> Method:owners.ts:Base.run#0`),
      ...child.map((name) => `Function:app.ts:${name} -> Method:owners.ts:Child.run#0`),
    ],
  );
});

it('uses a generic property argument at its narrowed receiver and declaration', async () => {
  const base = [
    'plain',
    'param',
    'discarded',
    'reset',
    'mutable',
    'staticFirst',
    'maybeMutable',
    'bound',
    'writable',
    'arrayReceiver',
    'userReadonly',
  ];
  const child = [
    'direct',
    'alias',
    'snapshot',
    'predicate',
    'asserted',
    'member',
    'readonly',
    'first',
    'inferred',
    'optional',
    'instanceFirst',
    'argument',
    'wider',
    'view',
    'listReceiver',
    'userAwaited',
  ];
  await assertCachedCalls(
    {
      'actual.ts': `class Piece { run() {} }
export class T { run() {} slice() {} readonly item!: Piece; }
export class List<T> { run() {} readonly item!: T; }
export class Source { run() {} then(done: (value: Piece) => void) {} }
export class Optional { run() {} then?(done: (value: Piece) => void): void; }
export class Static { run() {} static then(done: (value: Piece) => void) {} }
class Numeric { then(done: (value: number) => void) {} }
export class Inherited extends Numeric { toFixed() {} }
export class Producer { toFixed() {} constructor(public then: (done: (value: number) => void) => void) {} }`,
      'owners.ts': `import type * as Foreign from './actual.js';
export class Base { run() {} }
export class Child extends Base { override run() {} key = 1; }
export class Box { item!: Base; }
export class Locked { constructor(readonly item: Base) {} }
export class Other { readonly item!: Child; }
export class Peer extends Base { override run() {} other = 1; }
export class Grand extends Child { override run() {} extra = true; }
export class Maybe { readonly item?: Base; }
export class StaticFirst { static readonly item: Child; item!: Base; }
export class InstanceFirst { readonly item!: Child; static item: Base; }
export class Unknown { static readonly item: Child; item!: any; }
export class MaybeMutable { item?: Base; }
class Root { run() {} }
class T { run() {} }
class List<T> { run() {} }
class Array<T> { run() {} }
export class Collections<T> {
  readonly local!: List<Foreign.T>;
  readonly foreign!: Foreign.List<Foreign.T>;
  readonly array!: Array<T>;
  readonly items!: T[];
  readonly others!: Foreign.T[];
  readonly frozen!: Readonly<Foreign.T>;
  readonly settled!: Awaited<Foreign.T>;
  readonly delivery!: Awaited<Foreign.Source>;
  readonly optional!: Awaited<Foreign.Optional>;
  readonly staticMethod!: Awaited<Foreign.Static>;
  readonly inherited!: Awaited<Foreign.Inherited>;
  readonly producer!: Awaited<Foreign.Producer>;
}
export class Holder<T> { constructor(readonly item: T) {} }
export class Qualified<T> { readonly item!: Foreign.T; }
export interface QualifiedView<T> { readonly item: Foreign.T; }
export interface View<T> { readonly item: T; }
export type Writable<T> = { item: T };
export function check(x: Box): boolean { return x instanceof Other; }
export function isOther(x: Box): x is Other { return x instanceof Other; }
export function asOther(x: Box): asserts x is Other { if (!(x instanceof Other)) throw 0; }
export function asChild(x: Base): asserts x is Child { if (!(x instanceof Child)) throw 0; }`,
      'app.ts': `import { Base as Root, Child as Actual, Grand as Leaf, Maybe, Box, Locked, Other, Peer, check, isOther, asOther, asChild } from './owners.js';
import type { StaticFirst, InstanceFirst, Unknown, MaybeMutable, Holder as Param, View, Writable, Qualified, QualifiedView, Collections } from './owners.js';
import type * as Model from './actual.js';
class T { run() {} slice() {} }
class Array<T> { run() {} readonly item!: Root; }
class List<T> { run() {} readonly item!: Actual; }
class Readonly<T> { readonly item!: Root; }
class Awaited<T> { readonly item!: Actual; }
class Base { run() {} }
class Child { run() {} }
class Grand { run() {} }
function id<T>(x: T): T { return x; }
export function plain(x: Box) { id(x.item).run(); }
export function inferred() { const x = new Other(); id(x.item).run(); }
export function param(x: Locked) { const y = id(x.item); y.run(); }
export function direct(x: Box) { if (x instanceof Other && x.item instanceof Root) id(x.item).run(); }
export function alias(x: Box) { const ok = x instanceof Other; if (ok) id(x.item).run(); }
export function snapshot(x: Box) { if (x instanceof Other && check(x)) { const y = x; id(y.item).run(); } }
export function predicate(x: Box) { const y = x; if (isOther(y)) id(y.item).run(); }
export function discarded(x: Box) { isOther(x); id(x.item).run(); }
export function asserted(x: Box) { asOther(x); id(x.item).run(); }
export function member(x: Box) { asChild(x.item); id(x.item).run(); }
export function reset(x: Box, next: Box) { asOther(x); x = next; id(x.item).run(); }
export function first(x: Locked) { const ok = x.item instanceof Actual; if (ok && x.item instanceof Peer) id(x.item).run(); }
export function optional(x: Maybe) { const ok = x.item instanceof Actual; if (ok) id(x.item).run(); }
export function ancestor(x: Locked) { if (x.item instanceof Leaf && x.item instanceof Root) id(x.item).run(); }
export function staticFirst(x: StaticFirst) { const ok = x.item instanceof Actual; if (ok) id(x.item).run(); }
export function instanceFirst(x: InstanceFirst) { const ok = x.item instanceof Root; if (ok) id(x.item).run(); }
export function dynamic(x: Unknown) { id(x.item).run(); }
export function maybeMutable(x: MaybeMutable) { const ok = x.item instanceof Actual; if (ok) id(x.item)?.run(); }
export function argument(x: Param<Root>) { const ok = x.item instanceof Actual; if (ok) id(x.item).run(); }
export function wider(x: Param<Actual>) { const ok = x.item instanceof Root; if (ok) id(x.item).run(); }
export function bound<T extends Root>(x: Param<T>) { id(x.item).run(); }
export function view(x: View<Actual>) { id(x.item).run(); }
export function writable(x: Writable<Root>) { const ok = x.item instanceof Actual; if (ok) id(x.item).run(); }
export function qualified(x: Qualified<T>) { id(x.item).run(); }
export function signature(x: QualifiedView<T>) { id(x.item).run(); }
export function localList(x: Collections<T>) { id(x.local).run(); }
export function foreignList(x: Collections<T>) { id(x.foreign).run(); }
export function localArray(x: Collections<T>) { id(x.array).run(); }
export function element(x: Collections<T>) { id(x.items).slice(); }
export function foreignElement(x: Collections<T>) { id(x.others).slice(); }
export function listReceiver(x: List<Model.T>) { id(x.item).run(); }
export function arrayReceiver(x: Array<Model.T>) { id(x.item).run(); }
export function modelReceiver(x: Model.List<Model.T>) { id(x.item).run(); }
export function frozen(x: Collections<T>) { id(x.frozen).run(); }
export function settled(x: Collections<T>) { id(x.settled).run(); }
export function delivery(x: Collections<T>) { id(x.delivery).run(); }
export function optionalThen(x: Collections<T>) { id(x.optional).run(); }
export function staticThen(x: Collections<T>) { id(x.staticMethod).run(); }
export function inherited(x: Collections<T>) { id(x.inherited).toFixed(); }
export function producer(x: Collections<T>) { id(x.producer).toFixed(); }
export function userReadonly(x: Readonly<Model.T>) { id(x.item).run(); }
export function userAwaited(x: Awaited<Model.T>) { id(x.item).run(); }
export function opaque(x: Param<any>) { id(x.item).run(); }
export function readonly(x: Locked) { const a = x.item instanceof Actual; if (a) { const b = x.item instanceof Root; if (b) id(x.item).run(); } }
export function mutable(x: Box) { const a = x.item instanceof Actual; if (a) { const b = x.item instanceof Root; if (b) id(x.item).run(); } }`,
    },
    [
      ...[...base, ...child].map((name) => `Function:app.ts:${name} -> Function:app.ts:id`),
      ...base.map((name) => `Function:app.ts:${name} -> Method:owners.ts:Base.run#0`),
      ...child.map((name) => `Function:app.ts:${name} -> Method:owners.ts:Child.run#0`),
      'Function:app.ts:inferred -> Class:owners.ts:Other',
      'Function:app.ts:ancestor -> Function:app.ts:id',
      'Function:app.ts:ancestor -> Method:owners.ts:Grand.run#0',
      'Function:app.ts:dynamic -> Function:app.ts:id',
      'Function:app.ts:opaque -> Function:app.ts:id',
      'Function:app.ts:localList -> Function:app.ts:id',
      'Function:app.ts:localList -> Method:owners.ts:List.run#0',
      'Function:app.ts:foreignList -> Function:app.ts:id',
      'Function:app.ts:foreignList -> Method:actual.ts:List.run#0',
      'Function:app.ts:localArray -> Function:app.ts:id',
      'Function:app.ts:localArray -> Method:owners.ts:Array.run#0',
      'Function:app.ts:element -> Function:app.ts:id',
      'Function:app.ts:foreignElement -> Function:app.ts:id',
      'Function:app.ts:modelReceiver -> Function:app.ts:id',
      'Function:app.ts:modelReceiver -> Method:actual.ts:T.run#0',
      'Function:app.ts:frozen -> Function:app.ts:id',
      'Function:app.ts:frozen -> Method:actual.ts:T.run#0',
      'Function:app.ts:settled -> Function:app.ts:id',
      'Function:app.ts:settled -> Method:actual.ts:T.run#0',
      'Function:app.ts:delivery -> Function:app.ts:id',
      'Function:app.ts:delivery -> Method:actual.ts:Piece.run#0',
      'Function:app.ts:optionalThen -> Function:app.ts:id',
      'Function:app.ts:optionalThen -> Method:actual.ts:Optional.run#0',
      'Function:app.ts:staticThen -> Function:app.ts:id',
      'Function:app.ts:staticThen -> Method:actual.ts:Static.run#0',
      'Function:app.ts:inherited -> Function:app.ts:id',
      'Function:app.ts:producer -> Function:app.ts:id',
      'Function:app.ts:qualified -> Function:app.ts:id',
      'Function:app.ts:qualified -> Method:actual.ts:T.run#0',
      'Function:app.ts:signature -> Function:app.ts:id',
      'Function:app.ts:signature -> Method:actual.ts:T.run#0',
      'Function:app.ts:snapshot -> Function:owners.ts:check',
      'Function:app.ts:predicate -> Function:owners.ts:isOther',
      'Function:app.ts:discarded -> Function:owners.ts:isOther',
      'Function:app.ts:asserted -> Function:owners.ts:asOther',
      'Function:app.ts:member -> Function:owners.ts:asChild',
      'Function:app.ts:reset -> Function:owners.ts:asOther',
    ],
  );
});

it('keeps the declaring namespace on assigned generic property results', async () => {
  const targets = {
    literal: 'actual.ts:T',
    param: 'actual.ts:T',
    optional: 'actual.ts:T',
    wrapper: 'actual.ts:Generic',
    wrappedParam: 'actual.ts:Generic',
    frozen: 'actual.ts:T',
    settled: 'actual.ts:T',
    supplied: 'actual.ts:T',
    ordinary: 'app.ts:Decoy',
  };
  await assertCachedCalls(
    {
      'actual.ts': `export class T { run() {} }
export class Generic<U> { run() {} }`,
      'owners.ts': `import type * as Models from './actual.js';
class T { run() {} }
export type Literal<T> = { readonly item: Models.T };
export class Param<T> { constructor(readonly item: Models.T) {} }
export class Optional<T> { constructor(readonly item?: Models.T) {} }
export class Wrapped<T> { constructor(readonly item: Models.Generic<T>) {} }
export class Ordinary<T> { constructor(item: Models.T) {} readonly item!: T; }
export class Bucket<T> {
  readonly item!: T;
  readonly wrapper!: Models.Generic<T>;
  readonly frozen!: Readonly<Models.T>;
  readonly settled!: Awaited<Models.T>;
}`,
      'app.ts': `import type { Literal, Param, Optional, Wrapped, Ordinary, Bucket } from './owners.js';
import type * as Source from './actual.js';
class Decoy { run() {} }
namespace Models {
  export class T { run() {} }
  export class Generic<U> { run() {} }
}
function id<A>(x: A): A { return x; }
export function literal(x: Literal<Decoy>) { const out = id(x.item); out.run(); }
export function param(x: Param<Decoy>) { id(x.item).run(); }
export function optional(x: Optional<Decoy>) { id(x.item)?.run(); }
export function wrapper(x: Bucket<Decoy>) { const out = id(x.wrapper); out.run(); }
export function wrappedParam(x: Wrapped<Decoy>) { id(x.item).run(); }
export function frozen(x: Bucket<Decoy>) { const out = id(x.frozen); out.run(); }
export function settled(x: Bucket<Decoy>) { const out = id(x.settled); out.run(); }
export function supplied(x: Bucket<Source.T>) { const out = id(x.item); out.run(); }
export function ordinary(x: Ordinary<Decoy>) { id(x.item).run(); }`,
    },
    Object.entries(targets).flatMap(([name, owner]) => [
      `Function:app.ts:${name} -> Function:app.ts:id`,
      `Function:app.ts:${name} -> Method:${owner}.run#0`,
    ]),
  );
});

it('resolves forwarded and fixed property arguments in their own scopes', async () => {
  const targets = {
    powered: 'actual.ts:Payload',
    relay: 'actual.ts:Payload',
    fixed: 'owners.ts:Payload',
    qualified: 'actual.ts:Payload',
    local: 'actual.ts:Payload',
    nominal: 'owners.ts:Payload',
    renamed: 'actual.ts:Payload',
    caller: 'app.ts:Payload',
    bounded: 'actual.ts:Payload',
  };
  await assertCachedCalls(
    {
      'actual.ts': `export class Payload { run() {} }`,
      'owners.ts': `import type * as Model from './actual.js';
export class Payload { run() {} }
class Real { run() {} }
export class Holder<T> { constructor(readonly item: T) {} }
export type Powered<T> = Holder<T>;
export type Relay<U> = Powered<U>;
export type Fixed<T> = Relay<Payload>;
export type Qualified = Powered<Model.Payload>;
export type LocalPayload = Payload;
export type Renamed = Model.Payload;`,
      'app.ts': `import type { Powered as Public, Relay, Fixed, Qualified, LocalPayload, Renamed } from './owners.js';
import type { Payload as Real } from './actual.js';
class Payload { run() {} }
class Holder<T> { readonly item!: Payload; }
namespace Model { export class Payload { run() {} } }
type Forward<X> = Public<X>;
function id<U>(x: U): U { return x; }
export function powered(x: Public<Real>) { id(x.item).run(); }
export function relay(x: Relay<Real>) { const out = id(x.item); out.run(); }
export function fixed(x: Fixed<Real>) { const out = id(x.item); out.run(); }
export function qualified(x: Qualified) { const out = id(x.item); out.run(); }
export function local(x: Forward<Real>) { id(x.item).run(); }
export function nominal(x: Public<LocalPayload>) { id(x.item).run(); }
export function renamed(x: Public<Renamed>) { id(x.item).run(); }
export function caller(x: Relay<Payload>) { id(x.item).run(); }
export function bounded<X extends Real>(x: Public<X>) { id(x.item).run(); }
export function dynamic(x: Public<any>) { id(x.item).run(); }`,
    },
    [
      ...Object.entries(targets).flatMap(([name, owner]) => [
        `Function:app.ts:${name} -> Function:app.ts:id`,
        `Function:app.ts:${name} -> Method:${owner}.run#0`,
      ]),
      'Function:app.ts:dynamic -> Function:app.ts:id',
    ],
  );
});

it('infers a single instanceof predicate only for its unchanged parameter', async () => {
  const calls = [
    ['declaration', 'direct', 'Child'],
    ['expression', 'arrow', 'Child'],
    ['property', 'direct', 'Child'],
    ['saved', 'direct', 'Child'],
    ['annotation', 'typed', 'Base'],
    ['context', 'contextual', 'Base'],
    ['reassigned', 'changed', 'Base'],
    ['shadowed', 'nested', 'Base'],
    ['conjunction', 'both', 'Base'],
    ['otherValue', 'unrelated', 'Base'],
  ];
  await assertCachedCalls(
    {
      'owners.ts': `export class Base { run() {} }
export class Child extends Base { override run() {} enabled = true; }
export function direct(x: Base) { return x instanceof Child; }
export const arrow = (x: Base) => x instanceof Child;
export function typed(x: Base): boolean { return x instanceof Child; }
export const contextual: (x: Base) => boolean = (x: Base) => x instanceof Child;
const other: Base = { run() {} };
export function changed(x: Base) { x = other; return x instanceof Child; }
export function nested(x: Base) { return ((x: Base) => x instanceof Child)(other); }
export function both(x: Base) { return x instanceof Child && x.enabled; }
export function unrelated(x: Base) { return other instanceof Child; }`,
      'app.ts': `import { Base, direct as check, arrow, typed, contextual, changed, nested, both, unrelated } from './owners.js';
class Child { run() {} }
function id<T>(x: T): T { return x; }
export function declaration(x: Base) { if (check(x)) id(x).run(); }
export function expression(x: Base) { if (arrow(x)) id(x).run(); }
export function property(x: { item: Base }) { if (check(x.item)) id(x.item).run(); }
export function saved(x: Base) { const ok = check(x); if (ok) id(x).run(); }
export function annotation(x: Base) { if (typed(x)) id(x).run(); }
export function context(x: Base) { if (contextual(x)) id(x).run(); }
export function reassigned(x: Base) { if (changed(x)) id(x).run(); }
export function shadowed(x: Base) { if (nested(x)) id(x).run(); }
export function conjunction(x: Base) { if (both(x)) id(x).run(); }
export function otherValue(x: Base) { if (unrelated(x)) id(x).run(); }`,
    },
    [
      ...calls.flatMap(([caller, guard, owner]) => [
        `Function:app.ts:${caller} -> Function:owners.ts:${guard}`,
        `Function:app.ts:${caller} -> Function:app.ts:id`,
        `Function:app.ts:${caller} -> Method:owners.ts:${owner}.run#0`,
      ]),
      'Function:owners.ts:nested -> Function:owners.ts:nested.fn@8:42',
    ],
  );
});

it('keeps guarded generic inputs with their branch and declared owner across replay', async () => {
  const child = [
    'property',
    'saved',
    'local',
    'propertyPredicate',
    'after',
    'alias',
    'copied',
    'later',
    'stable',
    'loop',
    'matched',
  ];
  const base = ['mutable', 'fallthrough', 'changed', 'replaced', 'explicit', 'hidden'];
  await assertCachedCalls(
    {
      'owners.ts': `export class Base { run() {} }
export class Child extends Base { override run() {} tag = true; }
export class Decoy extends Base { override run() {} other = true; }
export function isChild(value: Base): value is Child { return value instanceof Child; }`,
      'app.ts': `import { Base, Child, isChild as check } from './owners.js';
function id<T>(value: T): T { return value; }
export function property(x: { item: Base }) { if (x.item instanceof Child) id(x.item).run(); }
export function saved(x: { item: Base }) {
  if (x.item instanceof Child) { const y = id(x.item); y.run(); }
}
export function local(x: Base) {
  const row: { item: Base } = { item: x };
  if (row.item instanceof Child) id(row.item).run();
}
export function propertyPredicate(x: { item: Base }) {
  if (check(x.item)) { class Child { run() {} } id(x.item).run(); }
}
export function after(x: { item: Base }) {
  if (!(x.item instanceof Child)) return;
  id(x.item).run();
}
export function alias(x: Base) {
  const ok = x instanceof Child;
  if (ok) { const y = id(x); y.run(); }
}
export function copied(x: Base, next: Base) {
  if (x instanceof Child) { const y = x; x = next; id(y).run(); }
}
export function later(x: Base) { if (!check(x)) return; id(x).run(); }
export function stable(x: { readonly item: Base }) {
  const ok = x.item instanceof Child;
  if (ok) id(x.item).run();
}
export function mutable(x: { item: Base }) {
  const ok = x.item instanceof Child;
  if (ok) id(x.item).run();
}
export function loop(x: Base) { while (x instanceof Child) { id(x).run(); break; } }
export function matched(x: Base) { switch (true) { case x instanceof Child: id(x).run(); break; } }
export function fallthrough(x: Base, flag: boolean) {
  switch (true) { case flag: case x instanceof Child: id(x).run(); break; }
}
export function changed(x: { item: Base }, next: Base) {
  if (x.item instanceof Child) { x['item'] = next; id(x.item).run(); }
}
export function replaced(x: { item: Base }, next: Base) {
  if (x.item instanceof Child) { [x.item] = [next]; id(x.item).run(); }
}
export function explicit(x: Base) { if (x instanceof Child) id<Base>(x).run(); }
export function hidden(x: { item: Base }, next: Base) {
  if (x.item instanceof Child) { const x: { item: Base } = { item: next }; id(x.item).run(); }
}`,
    },
    [
      ...[...child, ...base].map((name) => `Function:app.ts:${name} -> Function:app.ts:id`),
      ...child.map((name) => `Function:app.ts:${name} -> Method:owners.ts:Child.run#0`),
      ...base.map((name) => `Function:app.ts:${name} -> Method:owners.ts:Base.run#0`),
      'Function:app.ts:propertyPredicate -> Function:owners.ts:isChild',
      'Function:app.ts:later -> Function:owners.ts:isChild',
    ],
  );
});

it('keeps explicitly selected interface results in the caller scope across await', async () => {
  await assertCachedCalls(
    {
      'producer.ts': `export interface Base { id: string }
export interface Item extends Base { read(): number }
export interface Other extends Base { read(): number }
export function select<T extends Base>(key: string): T { throw key; }`,
      'app.ts': `import { Item as Imported, Other, Base, select } from './producer.js';
class Item { read() { return 3; } }
class T { read() { return 4; } }
interface Local extends Base { read(): number }
interface Task extends Base { read(): number; then(resolve: (x: Imported) => void): void }
export function plain() { const value = select<Imported>('a'); value.read(); }
export function direct() { select<Local>('a').read(); }
export async function saved() { const value = await select<Local>('a'); value.read(); }
export async function grouped() { const value = await (select<Imported>('a')); value.read(); }
export async function promoted() { const value = await select<Task>('a'); value.read(); }
export function union() { const value = select<Local | Imported>('a'); value.read(); }
export function annotated() { const value: Other = select<Local>('a'); value.read(); }`,
    },
    [
      ...['plain', 'direct', 'saved', 'grouped', 'promoted', 'union', 'annotated'].map(
        (name) => `Function:app.ts:${name} -> Function:producer.ts:select`,
      ),
      ...['plain', 'grouped', 'promoted'].map(
        (name) => `Function:app.ts:${name} -> Method:producer.ts:Item.read#0`,
      ),
      ...['direct', 'saved'].map((name) => `Function:app.ts:${name} -> Method:app.ts:Local.read#0`),
      'Function:app.ts:annotated -> Method:producer.ts:Other.read#0',
    ],
  );
});

it('keeps explicitly selected interface results for an instance method with no free function', async () => {
  await assertCachedCalls(
    {
      'service.ts': `export interface Item { read(): void }
export class Other { read() {} }
export class Service {
  select<T>(key: string): T { throw key; }
  choose<X, Y>(key: string): Y { throw key; }
  fixed<T>(key: string): Other { throw key; }
  static select<T>(key: string): Other { throw key; }
}`,
      'consumer.ts': `import { Item as Imported, Other, Service } from './service.js';
class Item { read() {} }
class T { read() {} }
class Promise { read() {} }
export function plain(s: Service) { const value = s.select<Imported>('a'); value.read(); }
export async function saved(s: Service) { const value = await s.select<Imported>('a'); value.read(); }
export async function made() { const s = new Service(); const value = await s.select<Imported>('a'); value.read(); }
export function alias() { const cls = Service; const value = cls.select<Imported>('a'); value.read(); }
export function second(s: Service) { const value = s.choose<Other, Imported>('a'); value.read(); }
export function fixed(s: Service) { const value = s.fixed<Imported>('a'); value.read(); }
export async function wrapped(s: Service) { const value = await s.select<Promise>('a'); value.read(); }`,
    },
    [
      ...['plain', 'saved', 'made', 'wrapped'].map(
        (name) => `Function:consumer.ts:${name} -> Method:service.ts:Service.select#1@4:2`,
      ),
      ...['plain', 'saved', 'made', 'second'].map(
        (name) => `Function:consumer.ts:${name} -> Method:service.ts:Item.read#0`,
      ),
      'Function:consumer.ts:made -> Class:service.ts:Service',
      'Function:consumer.ts:alias -> Method:service.ts:Service.select#1@7:2',
      'Function:consumer.ts:alias -> Method:service.ts:Other.read#0',
      'Function:consumer.ts:second -> Method:service.ts:Service.choose#1',
      'Function:consumer.ts:fixed -> Method:service.ts:Service.fixed#1',
      'Function:consumer.ts:fixed -> Method:service.ts:Other.read#0',
      'Function:consumer.ts:wrapped -> Method:consumer.ts:Promise.read#0',
    ],
  );
});

it('instantiates a generic result at the call, with the selected declaration intact on replay', async () => {
  await assertCachedCalls(
    {
      'factory.ts': `export function make<T>(Ctor: new () => T): T { return new Ctor(); }
export function identity<T>(value: T) { return value; }
export class Product { run() {} }`,
      'app.ts': `import { Product as Imported, identity, make } from './factory.js';
class Product { run() {} }
class T { run() {} }
export function local() {
  make(Product).run();
  identity(new Imported()).run();
}
export function stored() {
  const value = make(Imported);
  value.run();
  const other = identity<Product>(new Product());
  other.run();
}
export function guarded(item: Product) {
  if (item instanceof Imported) {
    identity(item).run();
    const result = identity(item);
    const copy = result;
    copy.run();
  }
}`,
    },
    [
      'Function:app.ts:local -> Function:factory.ts:make',
      'Function:app.ts:local -> Method:app.ts:Product.run#0',
      'Function:app.ts:local -> Function:factory.ts:identity',
      'Function:app.ts:local -> Class:factory.ts:Product',
      'Function:app.ts:local -> Method:factory.ts:Product.run#0',
      'Function:app.ts:stored -> Function:factory.ts:make',
      'Function:app.ts:stored -> Method:factory.ts:Product.run#0',
      'Function:app.ts:stored -> Function:factory.ts:identity',
      'Function:app.ts:stored -> Class:app.ts:Product',
      'Function:app.ts:stored -> Method:app.ts:Product.run#0',
      'Function:app.ts:guarded -> Function:factory.ts:identity',
      'Function:app.ts:guarded -> Method:factory.ts:Product.run#0',
      'Function:app.ts:guarded -> Method:factory.ts:Product.run#0',
    ],
  );
});

it('honors erased arguments, shadowed functions and competing signatures', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Left { run() {} }
class Right { run() {} }
class T { run() {} }
function choose<T>(x:T):T;
function choose(x:Left):Right;
function choose(x:any):any { return x; }
function identity<T>(x:T):T { return x; }
export function unknown(value: any) {
  choose(value).run();
  const x = choose(value);
  x.run();
}
export function erased() {
  const item: any = new Left();
  identity(item).run();
}
export function local(identity: any) {
  identity(new Left()).run();
}`,
    },
    [
      'Function:app.ts:unknown -> Function:app.ts:choose',
      'Function:app.ts:erased -> Class:app.ts:Left',
      'Function:app.ts:erased -> Function:app.ts:identity',
      'Function:app.ts:local -> Class:app.ts:Left',
    ],
  );
});

it('never treats a return type parameter as a same-named local class', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class T { run() {} }
class Left { run() {} }
class Right { run() {} }
function identity<T>(x: T): T { return x; }
declare function choose<T>(x: T, y: T): T;
declare function load<T>(): T;
function constructorItself<T>(Ctor: new () => T) { return Ctor; }
class Item { bind() {} }
export function dynamic(value: any) {
  identity(value).run();
  const unknown = identity(value);
  unknown.run();
}
export function ambiguous(left: Left, right: Right) {
  choose(left, right).run();
  load<Left | Right>().run();
  constructorItself(Item).bind(null);
}`,
    },
    [
      'Function:app.ts:dynamic -> Function:app.ts:identity',
      'Function:app.ts:ambiguous -> Function:app.ts:choose',
      'Function:app.ts:ambiguous -> Function:app.ts:load',
      'Function:app.ts:ambiguous -> Function:app.ts:constructorItself',
    ],
  );
});

it('activates a union result write only after it runs and until the next possible write', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class A { readonly tag = 'a'; run() {} }
class B { readonly tag = 'b'; run() {} }
class T { run() {} }
function id<T>(value: T): T { return value; }
export function after() {
  let item = id<A | B>(new A());
  item = new B();
  item.run();
}
export function before() {
  let item = id<A | B>(new A());
  const copy = item;
  item = new B();
  copy.run();
}
export function uncertain(flag: boolean) {
  let item = id<A | B>(new A());
  if (flag) item = new B();
  item.run();
}
export function replaced(next: A | B) {
  let item = id<A | B>(new A());
  item = new B();
  item = next;
  item.run();
}
export function conditional(flag: boolean) {
  let item = id<A | B>(new A());
  item = new B();
  if (flag) item = new A();
  item.run();
}
class Similar { run() {} }
class Same { run() {} }
export function overlapping() {
  let item = id<Similar | Same>(new Similar());
  item = new Same();
  const copy = item;
  item.run();
  copy.run();
}`,
    },
    [
      ...['after', 'before', 'uncertain', 'replaced', 'conditional'].flatMap((name) => [
        `Function:app.ts:${name} -> Function:app.ts:id`,
        `Function:app.ts:${name} -> Class:app.ts:A`,
        `Function:app.ts:${name} -> Class:app.ts:B`,
      ]),
      'Function:app.ts:after -> Method:app.ts:B.run#0',
      'Function:app.ts:overlapping -> Function:app.ts:id',
      'Function:app.ts:overlapping -> Class:app.ts:Similar',
      'Function:app.ts:overlapping -> Class:app.ts:Same',
    ],
  );
});

it('binds explicit generic receivers through grouped calls, projections and inherited thenables', async () => {
  const direct = ['chain', 'awaited', 'grouped', 'single', 'picked', 'promoted', 'ambiguous'];
  await assertCachedCalls(
    {
      'api.ts': `export interface View { read(): number }
export class Result { read() { return 1; } }
export class Service { load<T>(key: string): T { throw key; } }
export interface Thenable { read(): number; then(resolve: (v: Result) => void): void }`,
      'app.ts': `import { Service, View as Selected, Result, Thenable } from './api.js';
class View { read() { return 2; } }
class T { read() { return 3; } }
interface Derived extends Thenable { id: string }
export function chain(s: Service) { return s.load<Selected>('x').read(); }
export async function awaited(s: Service) { return (await s.load<Selected>('x')).read(); }
export async function grouped(s: Service) { const v = await ((s.load<Selected>('x'))); return v.read(); }
export async function single(s: Service) { let v = await s.load<Selected>('x'); return v.read(); }
export async function picked(s: Pick<Service, 'load'>) { const v = await s.load<Selected>('x'); return v.read(); }
export async function promoted(s: Service) { const v = await s.load<Derived>('x'); return v.read(); }
export async function ambiguous(s: Service) { const v = await s.load<Selected | Result>('x'); return v.read(); }`,
    },
    [
      ...direct.map((name) => `Function:app.ts:${name} -> Method:api.ts:Service.load#1`),
      ...['chain', 'awaited', 'grouped', 'single', 'picked'].map(
        (name) => `Function:app.ts:${name} -> Method:api.ts:View.read#0`,
      ),
      'Function:app.ts:promoted -> Method:api.ts:Result.read#0',
    ],
  );
});

it('uses the declared callback result, lexical alias and owner of the selected type argument', async () => {
  await assertCachedCalls(
    {
      'api.ts': `export class View { read() { return 1; } }
export class Result { read() { return 2; } }
export interface Base { id: string }
export function load<T>(key: string): T { throw key; }
export class Service { select<T>(key: string): T { throw key; } }`,
      'app.ts': `import { load, Service, View as Selected, Result, Base } from './api.js';
class T { read() { return 3; } }
class Promise<T> { read() { return 4; } }
export async function alias() { const obtain = load; const v = await obtain<Selected>('x'); return v.read(); }
export async function fixed(load: <T>(key: string) => Result) { const v = await load<Selected>('x'); return v.read(); }
export function inline(s: {select<T>(key: string): Result}) { const v = s.select<Selected>('x'); return v.read(); }
export function slot(s: {select<T>(key: string): T}) { const v = s.select<Selected>('x'); return v.read(); }
export async function shadow(s: Service) { const v = await s.select<Promise<Selected>>('x'); return v.read(); }
export function data() { return load<Selected & Base>('x').read(); }`,
    },
    [
      'Function:app.ts:alias -> Function:api.ts:load',
      'Function:app.ts:alias -> Method:api.ts:View.read#0',
      'Function:app.ts:fixed -> Method:api.ts:Result.read#0',
      'Function:app.ts:inline -> Method:app.ts:inline.select@5:27#1',
      'Function:app.ts:inline -> Method:api.ts:Result.read#0',
      'Function:app.ts:slot -> Method:app.ts:slot.select@6:25#1',
      'Function:app.ts:slot -> Method:api.ts:View.read#0',
      'Function:app.ts:shadow -> Method:api.ts:Service.select#1',
      'Function:app.ts:shadow -> Method:app.ts:Promise.read#0',
      'Function:app.ts:data -> Function:api.ts:load',
      'Function:app.ts:data -> Method:api.ts:View.read#0',
    ],
  );
});

it('selects methods on the exact inline parameter or return annotation', async () => {
  await assertCachedCalls(
    {
      'api.ts': `export class Service {
  load<T>(key: string): { read(): number } { throw key; }
  next(source: { read(): number }): { read(): number } { return source; }
}
export function read() { return 0; }`,
      'app.ts': `import { Service, read } from './api.js';
class Other { read() { return 4; } }
export function stored(s: Service) { const v = s.load<string>('a'); return v.read(); }
export function source(s: Service, x: { read(): number }) { const v = s.next(x); return v.read() + x.read() + read(); }
export function declared(s: Service) { const v: Other = s.load<string>('a'); return v.read(); }
export function optional(x?: { read(): number }) { return x?.read(); }
export function overload(x: { read(key: number): number; read(key: string): string }) { return x.read('x'); }
export function ambiguous(x: { read(): number } | Other) { return x.read(); }
export function initialized() { const x: { read(): number } = new Other(); const alias = x; return alias.read(); }
export function mutated(x: { read(): number }) { x = new Other(); return x.read(); }`,
    },
    [
      'Function:app.ts:stored -> Method:api.ts:Service.load#1',
      'Function:app.ts:stored -> Method:api.ts:Service.load.read@1:26#0',
      'Function:app.ts:source -> Method:api.ts:Service.next#1',
      'Function:app.ts:source -> Method:api.ts:Service.next.read@2:38#0',
      'Function:app.ts:source -> Method:app.ts:source.read@3:40#0',
      'Function:app.ts:source -> Function:api.ts:read',
      'Function:app.ts:declared -> Method:api.ts:Service.load#1',
      'Function:app.ts:declared -> Method:app.ts:Other.read#0',
      'Function:app.ts:optional -> Method:app.ts:optional.read@5:31#0',
      'Function:app.ts:overload -> Method:app.ts:overload.read@6:57#1',
      'Function:app.ts:initialized -> Class:app.ts:Other',
      'Function:app.ts:initialized -> Method:app.ts:initialized.read@8:43#0',
      'Function:app.ts:mutated -> Class:app.ts:Other',
      'Function:app.ts:mutated -> Method:app.ts:mutated.read@9:29#0',
    ],
  );
});

it('follows selected inline method returns through immediate calls and immutable copies', async () => {
  await assertCachedCalls(
    {
      'api.ts': `export class Service {
  pick(key: number): { read(): number };
  pick(key: string): { read(): string };
  pick(key: unknown): any { throw key; }
  chain(): { get(): { read(): number } } { throw 1; }
}
export function make(): { read(): number } { throw 1; }`,
      'app.ts': `import { Service, make } from './api.js';
class Other { read() { return 0; } }
export function direct(s: Service) { return s.pick(1).read(); }
export function text(s: Service) { return s.pick('x').read(); }
export function chain(s: Service) { return s.chain().get().read(); }
export function free() { return make().read(); }
export function saved(s: Service) { const item = s.pick(1); const a = item; const b = a; return b.read(); }
export function shadow(s: Service) { const item = s.pick(1); const a = item; return () => { const item = new Other(); return a.read() + item.read(); }; }
export function typed(s: Service) { const item = s.pick(1); const a: Other = item; return a.read(); }
export function nullable(x: null | { read(): number }) { return x?.read(); }
export function nested(s: { pick(): { read(): number } }) { return () => s.pick().read(); }
export function ambiguous(x: { read(): number } | Other) { return x.read(); }`,
    },
    [
      'Function:app.ts:direct -> Method:api.ts:Service.pick#1',
      'Function:app.ts:direct -> Method:api.ts:Service.read#0',
      'Function:app.ts:text -> Method:api.ts:Service.pick#1',
      'Function:app.ts:text -> Method:api.ts:Service.pick.read@2:23#0',
      'Function:app.ts:chain -> Method:api.ts:Service.chain#0',
      'Function:app.ts:chain -> Method:api.ts:Service.chain.get@4:13#0',
      'Function:app.ts:chain -> Method:api.ts:Service.chain.read@4:22#0',
      'Function:app.ts:free -> Function:api.ts:make',
      'Function:app.ts:free -> Method:api.ts:make.read@6:26#0',
      'Function:app.ts:saved -> Method:api.ts:Service.pick#1',
      'Function:app.ts:saved -> Method:api.ts:Service.read#0',
      'Function:app.ts:shadow -> Method:api.ts:Service.pick#1',
      'Function:app.ts:shadow.fn@7:84 -> Class:app.ts:Other',
      'Function:app.ts:shadow.fn@7:84 -> Method:api.ts:Service.read#0',
      'Function:app.ts:shadow.fn@7:84 -> Method:app.ts:Other.read#0',
      'Function:app.ts:typed -> Method:api.ts:Service.pick#1',
      'Function:app.ts:typed -> Method:app.ts:Other.read#0',
      'Function:app.ts:nullable -> Method:app.ts:nullable.read@9:37#0',
      'Function:app.ts:nested.fn@10:67 -> Method:app.ts:nested.pick@10:28#0',
      'Function:app.ts:nested.fn@10:67 -> Method:app.ts:nested.read@10:38#0',
    ],
  );
});

it('resolves fields of inline contracts in their own declaration scope', async () => {
  await assertCachedCalls(
    {
      'api.ts': `export class Item { read() { return 1; } }`,
      'app.ts': `import { Item as Child } from './api.js';
class Item { read() { return 2; } }
export function sibling(s: { read(): number; child: Child }) { return s.child.read() + s.read(); }
export function stored(s: { child: Child }) { const item = s.child; return item.read(); }
export function optional(s: { child?: Child }) { return s.child?.read(); }
export function local(s: { child: Item }) { return s.child.read(); }
export function ambiguous(s: { child: Child | Item }) { return s.child.read(); }`,
    },
    [
      'Function:app.ts:sibling -> Method:api.ts:Item.read#0',
      'Function:app.ts:sibling -> Method:app.ts:sibling.read@2:29#0',
      'Function:app.ts:stored -> Method:api.ts:Item.read#0',
      'Function:app.ts:optional -> Method:api.ts:Item.read#0',
      'Function:app.ts:local -> Method:app.ts:Item.read#0',
    ],
  );
});

it('keeps the inferred declaration through writes without losing an uninitialized local', async () => {
  await assertCachedCalls(
    {
      'api.ts': `export class First { read() { return 1; } }
export class Second { read() { return 2; } }`,
      'app.ts': `import { First, Second } from './api.js';
export function original() { let x = new First(); const copy = x; x = new Second(); return copy.read(); }
export function replaced(s: First) { let copy = s; copy = new Second(); return copy.read(); }
export function fresh() { let x; x = new Second(); return x.read(); }`,
    },
    [
      'Function:app.ts:original -> Class:api.ts:First',
      'Function:app.ts:original -> Class:api.ts:Second',
      'Function:app.ts:original -> Method:api.ts:First.read#0',
      'Function:app.ts:replaced -> Class:api.ts:Second',
      'Function:app.ts:replaced -> Method:api.ts:First.read#0',
      'Function:app.ts:fresh -> Class:api.ts:Second',
      'Function:app.ts:fresh -> Method:api.ts:Second.read#0',
    ],
  );
});

it('retains mutable literal method declarations across copies and structural writes', async () => {
  await assertCachedCalls(
    {
      'api.ts': `export class Other { read() { return 1; } }`,
      'app.ts': `import { Other } from './api.js';
export function assigned() { let x = { read() { return 0; } }; x = new Other(); return x.read(); }
export function saved() { let x = { read() { return 0; } }; const copy = x; x = new Other(); return copy.read(); }
export function shadow() { let x = { read() { return 0; } }; const copy = x; return () => { const x = new Other(); return copy.read() + x.read(); }; }
export function self() { let x = { read() { return 0; }, run() { return this.read(); } }; return x.run(); }
export function declared() { let x: Other = { read() { return 0; } }; return x.read(); }
export function accessor() { let x = { get read(): any { throw 1; } }; return x.read(); }
export function chained() { let x = { get(): Other { return new Other(); } }; return x.get().read(); }
export function stored() { let x = { get(): Other { return new Other(); } }; const y = x.get(); return y.read(); }`,
    },
    [
      'Function:app.ts:assigned -> Class:api.ts:Other',
      'Function:app.ts:assigned -> Method:app.ts:assigned.read@1:39#0',
      'Function:app.ts:saved -> Class:api.ts:Other',
      'Function:app.ts:saved -> Method:app.ts:saved.read@2:36#0',
      'Function:app.ts:shadow.fn@3:84 -> Class:api.ts:Other',
      'Function:app.ts:shadow.fn@3:84 -> Method:app.ts:shadow.read@3:37#0',
      'Function:app.ts:shadow.fn@3:84 -> Method:api.ts:Other.read#0',
      'Function:app.ts:self -> Method:app.ts:self.run@4:57#0',
      'Function:app.ts:declared -> Method:api.ts:Other.read#0',
      'Method:app.ts:self.run@4:57#0 -> Method:app.ts:self.read@4:35#0',
      'Function:app.ts:chained -> Method:app.ts:chained.get@7:38#0',
      'Method:app.ts:chained.get@7:38#0 -> Class:api.ts:Other',
      'Function:app.ts:chained -> Method:api.ts:Other.read#0',
      'Function:app.ts:stored -> Method:app.ts:stored.get@8:37#0',
      'Method:app.ts:stored.get@8:37#0 -> Class:api.ts:Other',
      'Function:app.ts:stored -> Method:api.ts:Other.read#0',
    ],
  );
});

it('checks inferred literal arguments and preserves ambiguity through accessors and spread', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export function valid() { let x = { read(i: number, ...s: string[]) { return i; } }; return x.read(1, 'a'); }
export function missing() { let x = { read(i: number, ...s: string[]) { return i; } }; return x.read(); }
export function extra() { let x = { read() { return 0; } }; return x.read(1); }
export function wrong() { let x = { read(i: number, ...s: string[]) { return i; } }; return x.read(2, 3); }
export function copied() { let x = { read(i: number) { return i; } }; const y = x; return y.read('x'); }
export function generic() { let x = { read<T extends string>(v: T) { return v; } }; return x.read(3); }
export function typed() { let x = { read<T extends string>(v: T) { return v; } }; return x.read('a'); }
export function getter() { let x = { get read(): any { throw 1; }, async run() { return this.read(); } }; return x.run(); }
export function nested() { let x = { read() { return 1; }, *run() { let x = { read() { return 2; } }; yield this.read() + x.read(); } }; return x.run(); }
export function spread(other: { read?(): number }) { let x = { read() { return 1; }, ...other }; return x.read(); }`,
    },
    [
      'Function:app.ts:valid -> Method:app.ts:valid.read@0:36',
      'Function:app.ts:typed -> Method:app.ts:typed.read@6:36#1',
      'Function:app.ts:getter -> Method:app.ts:getter.run@7:67#0',
      'Function:app.ts:nested -> Method:app.ts:nested.run@8:59#0',
      'Method:app.ts:nested.run@8:59#0 -> Method:app.ts:nested.read@8:37#0',
      'Method:app.ts:nested.run@8:59#0 -> Method:app.ts:nested.run@8:59.read@8:78#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:2:96 TS2555',
          'app.ts:3:74 TS2554',
          'app.ts:4:102 TS2345',
          'app.ts:5:97 TS2345',
          'app.ts:6:98 TS2345',
        ]);
    },
  );
});

it('uses the constructor visible at each copy and keeps conditional writes from taking over', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class First { read(){ return 1 } }
class Second { read(){ return 2 } }
class Third { read(){ return 3 } }
export function recent(){ let x = new First(); x = new Second(); const b=x; return b.read() }
export function before(){ let x=new First(); const a=x.read(); x=new Second(); return a }
export function branch(flag:boolean){ let x=new First(); if(flag) x=new Second(); return x.read() }
export function joined(flag:boolean){ let x=new First(); if(flag){ x=new Second(); } return x.read() }
export function overwritten(){let x = new First(); x = new Second(); const y=x; x=new Third(); return y.read() }
export function expression(flag: boolean) { let x = new First(); flag && (x = new Second()); return x.read() }`,
    },
    [
      'Function:app.ts:recent -> Class:app.ts:First',
      'Function:app.ts:recent -> Class:app.ts:Second',
      'Function:app.ts:recent -> Method:app.ts:Second.read#0',
      'Function:app.ts:before -> Class:app.ts:First',
      'Function:app.ts:before -> Class:app.ts:Second',
      'Function:app.ts:before -> Method:app.ts:First.read#0',
      'Function:app.ts:branch -> Class:app.ts:First',
      'Function:app.ts:branch -> Class:app.ts:Second',
      'Function:app.ts:branch -> Method:app.ts:First.read#0',
      'Function:app.ts:joined -> Class:app.ts:First',
      'Function:app.ts:joined -> Class:app.ts:Second',
      'Function:app.ts:joined -> Method:app.ts:First.read#0',
      'Function:app.ts:overwritten -> Class:app.ts:First',
      'Function:app.ts:overwritten -> Class:app.ts:Second',
      'Function:app.ts:overwritten -> Class:app.ts:Third',
      'Function:app.ts:overwritten -> Method:app.ts:Second.read#0',
      'Function:app.ts:expression -> Class:app.ts:First',
      'Function:app.ts:expression -> Class:app.ts:Second',
      'Function:app.ts:expression -> Method:app.ts:First.read#0',
    ],
  );
});

it('ends a concrete receiver at the next write and retains each earlier copy', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class A { read() { return 1; } }
class B { read() { return 2; } }
export function saved() { let x; x = new A(); const y = x; x = new B(); return y.read(); }
export function after() { let x; x = new A(); x = new B(); return x.read(); }
export function restored() { let x = new A(); const saved = x; x = new B(); x = saved; return x.read(); }
export function copied() { let x = new A(); const saved = x; x = new B(); x = saved; const y = x; return y.read(); }
export function guarded(flag: boolean) { let x = new A(); x = new B(); if (flag) x = new A(); return x.read(); }
export function parameter(a: A) { let x; x = a; const saved = x; x = new B(); return saved.read(); }
export function uncertain(flag: boolean) { let x; if (flag) x = new A(); else x = new B(); return x.read(); }`,
    },
    [
      ...['saved', 'after', 'restored', 'copied', 'guarded', 'uncertain'].flatMap((name) => [
        'Function:app.ts:' + name + ' -> Class:app.ts:A',
        'Function:app.ts:' + name + ' -> Class:app.ts:B',
      ]),
      'Function:app.ts:parameter -> Class:app.ts:B',
      'Function:app.ts:after -> Method:app.ts:B.read#0',
      ...['saved', 'restored', 'copied', 'guarded', 'parameter'].map(
        (name) => 'Function:app.ts:' + name + ' -> Method:app.ts:A.read#0',
      ),
    ],
  );
});

it('preserves type parameters on assigned callables and rejects invalid specializations', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export const arrow = <T>(v: T) => v;
const named = function <T>(v: T) { return v; };
var generator = function* <T>(v: T) { yield v; };
const plain = (x: number) => x;
const annotated: <T>(v: T) => T = v => v;
export function run() {
  annotated<number>(1);
  arrow<number>(1);
  named<string>('x');
  generator<boolean>(true);
  plain<string>(1);
}
export function bad() { arrow<number>('x'); }`,
    },
    [
      'Function:app.ts:run -> Function:app.ts:annotated',
      'Function:app.ts:run -> Function:app.ts:arrow',
      'Function:app.ts:run -> Function:app.ts:named',
      'Function:app.ts:run -> Function:app.ts:generator',
    ],
  );
});

it('uses the public callable type through parentheses, assertions and non-null wrappers', async () => {
  await assertCachedCalls(
    {
      'app.ts': `const typed: <T>(x:T)=>T = (v => v);
const cast = ((v:any) => v) as <T>(v:T)=>T;
const asserted = <(<T>(v:T)=>T)>((v:any) => v);
const certain: <T>(x:T)=>T = ((v) => v)!;
const override = (((v:any)=>v) as (x:any)=>any) as <T>(x:T)=>T;
const plain: (x:number)=>number = x => x;
const checked = ((x:any)=>x) satisfies <T>(x:T)=>T;
const erased = ((x:any)=>x) as any;
export function good() {
  typed<number>(1);
  cast<number>(2);
  asserted<string>('value');
  certain<string>('x');
  override<number>(3);
}
export function bad() {
  plain<number>(1);
  checked<number>(1);
  erased<number>(1);
  typed<number>('bad');
  cast<string>(1);
  certain<number, string>(0);
}`,
    },
    [
      'Function:app.ts:good -> Function:app.ts:typed',
      'Function:app.ts:good -> Function:app.ts:cast',
      'Function:app.ts:good -> Function:app.ts:asserted',
      'Function:app.ts:good -> Function:app.ts:certain',
      'Function:app.ts:good -> Function:app.ts:override',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:17:8 TS2558',
          'app.ts:18:10 TS2558',
          'app.ts:19:2 TS2347',
          'app.ts:20:16 TS2345',
          'app.ts:21:15 TS2345',
          'app.ts:22:10 TS2558',
        ]);
    },
  );
});

it('checks inferred bounds without rechecking explicitly erased argument types', async () => {
  await assertCachedCalls(
    {
      'app.ts': `type Dynamic = any;
function bound<T extends number>(x:T) { return x; }
export function direct() { return bound<any>('ok'); }
export function alias() { return bound<Dynamic>('ok'); }
export function inferred() { return bound(1); }
export function wrong() { return [bound('wrong'), bound<number>('wrong'), bound<string>('wrong')]; }`,
    },
    [
      'Function:app.ts:direct -> Function:app.ts:bound',
      'Function:app.ts:alias -> Function:app.ts:bound',
      'Function:app.ts:inferred -> Function:app.ts:bound',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:6:40 TS2345',
          'app.ts:6:64 TS2345',
          'app.ts:6:80 TS2344',
        ]);
    },
  );
});

it('checks generic optional slots and aliased suffixes of tuple rest parameters', async () => {
  await assertCachedCalls(
    {
      'app.ts': `type Count = number;
function maybe<T>(...args:[name?:T]) { return args.length; }
function mixed(...args:[...parts:string[],count:Count]) { return args.length; }
function prefix(...args:[ok:boolean,...parts:string[],count:Count]) { return args.length; }
export function valid() { return [maybe<number>(3), mixed('s', 1), prefix(true, 's', 1)]; }
export function omitted() { return maybe<number>(); }
export function undef() { return maybe<number>(undefined); }
export function wrong() { return [maybe<number>('s'), mixed('s'), prefix(true, 's')]; }`,
    },
    [
      'Function:app.ts:valid -> Function:app.ts:maybe',
      'Function:app.ts:valid -> Function:app.ts:mixed',
      'Function:app.ts:valid -> Function:app.ts:prefix',
      'Function:app.ts:omitted -> Function:app.ts:maybe',
      'Function:app.ts:undef -> Function:app.ts:maybe',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:8:48 TS2345',
          'app.ts:8:60 TS2345',
          'app.ts:8:79 TS2345',
        ]);
    },
  );
});

it('checks generic object properties only against the exact unannotated initializer', async () => {
  await assertCachedCalls(
    {
      'app.ts': `const obj = { apply: <T>(v:T) => v, plain: (x:number) => x };
const typed: { f:<T>(v:T)=>T } = { f: v=>v };
export function use() { return [obj.apply<number>(1),obj.plain(1),typed.f<number>(1)]; }
export function wrong() { return [obj.apply<number>('s'), obj.plain<number>(1)]; }`,
    },
    [
      'Function:app.ts:use -> Function:app.ts:obj.apply',
      'Function:app.ts:use -> Function:app.ts:obj.plain',
      'Function:app.ts:use -> Function:app.ts:typed.f',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) compilerReport(repoPath, ['app.ts:4:52 TS2345', 'app.ts:4:68 TS2558']);
    },
  );
});

it('checks ordinary calls against the declared callable instead of its implementation', async () => {
  await assertCachedCalls(
    {
      'app.ts': `const asserted = <(x:number,y:number)=>number>((x:any)=>x);
const stacked = (((n:any)=>n) as unknown) as (x:number,y:number)=>number;
const plain: (x:number, y:number) => number = x => x;
const erased = ((n:any)=>n) as any;
const text = (((n:any)=>n) as unknown) as string;
export function good() {
  return [asserted(1,2), stacked(1,2), plain(1,2), erased(1,2)];
}
export function bad() {
  asserted(1);
  stacked(1);
  plain(1);
  text(1);
  plain(1,'bad');
}`,
    },
    [
      'Function:app.ts:good -> Function:app.ts:asserted',
      'Function:app.ts:good -> Function:app.ts:stacked',
      'Function:app.ts:good -> Function:app.ts:plain',
      'Function:app.ts:good -> Function:app.ts:erased',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:10:2 TS2554',
          'app.ts:11:2 TS2554',
          'app.ts:12:2 TS2554',
          'app.ts:13:2 TS2349',
          'app.ts:14:10 TS2345',
        ]);
    },
  );
});

it('binds an asserted initializer across a type argument comment', async () => {
  await assertCachedCalls(
    {
      'app.ts': `const pick = <(<T>(v:T)=>T)> /* retain */ ((v:any) => v);
export function good() { return pick<number>(1); }
export function bad() { return pick<number>('bad'); }`,
    },
    ['Function:app.ts:good -> Function:app.ts:pick'],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) compilerReport(repoPath, ['app.ts:3:44 TS2345']);
    },
  );
});

it('resolves aliases in a tuple spread before checking the fixed suffix', async () => {
  await assertCachedCalls(
    {
      'app.ts': `type Count = number;
function suffix(...args:[...parts:Count[],end:string]) { return args.length; }
function list(...args:[...parts:Count[]]) { return args.length; }
export function good() { return [suffix(1,'ok'), list(1)]; }
export function bad() { return [suffix('bad','ok'), list('bad')]; }`,
    },
    [
      'Function:app.ts:good -> Function:app.ts:suffix',
      'Function:app.ts:good -> Function:app.ts:list',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) compilerReport(repoPath, ['app.ts:5:39 TS2345', 'app.ts:5:57 TS2345']);
    },
  );
});

it('checks tuple lengths even when an argument has an opaque result', async () => {
  await assertCachedCalls(
    {
      'app.ts': `declare function input(): any;
const pair = <(<T>(...args:[a:T,b:T])=>T)>((...args:any[])=>args[0]);
function tuple(...args:[x:number,y:number]) { return args.length; }
function edges(...args:[x:number,...parts:string[],end:string]) { return args.length; }
export function good() { return [pair<number>(input(),2), tuple(input(),2), edges(input(),'end')]; }
export function short() { return [pair<number>(input()), tuple(input()), edges(input())]; }
export function long() { return [pair<number>(input(),2,3), tuple(input(),2,3)]; }`,
    },
    [
      'Function:app.ts:good -> Function:app.ts:pair',
      'Function:app.ts:good -> Function:app.ts:tuple',
      'Function:app.ts:good -> Function:app.ts:edges',
      'Function:app.ts:good -> Function:app.ts:input',
      'Function:app.ts:short -> Function:app.ts:input',
      'Function:app.ts:long -> Function:app.ts:input',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:6:34 TS2554',
          'app.ts:6:57 TS2554',
          'app.ts:6:73 TS2345',
          'app.ts:7:56 TS2554',
          'app.ts:7:76 TS2554',
        ]);
    },
  );
});

it('checks all immutable copies at their original declarations', async () => {
  await assertCachedCalls(
    {
      'app.ts': `const fn = <(<T>(v:T)=>T)>((v:any)=>v);
const alias = fn;
const chain = alias;
const typed: (s:string) => string = fn;
const plain = (v:number)=>v;
const copy = plain;
export function good(){ return [alias<number>(1), chain<string>('x'), typed('x'), copy(2)]; }
export function bad(){ return [alias<number>('x'), chain<string>(1), typed<number>(1), copy<number>(1)]; }`,
    },
    [
      'Function:app.ts:good -> Function:app.ts:fn',
      'Function:app.ts:good -> Function:app.ts:fn',
      'Function:app.ts:good -> Function:app.ts:fn',
      'Function:app.ts:good -> Function:app.ts:plain',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:8:45 TS2345',
          'app.ts:8:65 TS2345',
          'app.ts:8:75 TS2558',
          'app.ts:8:92 TS2558',
        ]);
    },
  );
});

it('keeps inferred value constructors separate from declared result parameters', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Product { read() { return 1; } }
class Other { read() { return 2; } }
class Factory<Product> {
  make() { return new Product(); }
  bound<Other>() { return new Other(); }
}
class Derived extends Factory<Other> {}
class Typed<Product> { make(): Product { throw 1; } }
export function direct(v: Factory<Other>) { return v.make().read(); }
export function saved(v: Derived) { const x = v.make(); return x.read(); }
export function generic(v: Factory<Other>) { return v.bound<Product>().read(); }
export function declared(v: Typed<Other>) { return v.make().read(); }`,
    },
    [
      'Method:app.ts:Factory.make#0 -> Class:app.ts:Product',
      'Method:app.ts:Factory.bound#0 -> Class:app.ts:Other',
      ...['direct', 'saved'].flatMap((name) => [
        `Function:app.ts:${name} -> Method:app.ts:Factory.make#0`,
        `Function:app.ts:${name} -> Method:app.ts:Product.read#0`,
      ]),
      'Function:app.ts:generic -> Method:app.ts:Factory.bound#0',
      'Function:app.ts:generic -> Method:app.ts:Other.read#0',
      'Function:app.ts:declared -> Method:app.ts:Typed.make#0',
      'Function:app.ts:declared -> Method:app.ts:Other.read#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) compilerReport(repoPath, []);
    },
  );
});

const constrainedMethods = `export class Item { run() { return 1; } }
export type Text = string;
export type Count = number;
type Label = number;
export class Box<U> {
  get<K extends string>(): U { throw 0; }
  make<K extends string, V>(): V { throw 0; }
  pass<K extends string>(x: K): U { throw 0; }
  related<K extends string, V extends K>(): U { throw 0; }
  fixed<K extends string>(x: Item): U { throw 0; }
  retain<K extends string, V extends Item>(x: V): V { throw 0; }
  byKey<K extends string, V extends Item>(key: K): V { throw 0; }
  via<K extends Text>(): U { throw 0; }
  maybe<K extends string>(x?: K): U { throw 0; }
}
export class Child<U> extends Box<U> {}`;

it('checks scalar method arguments in the caller and retains nominal result arguments', async () => {
  const reads = [
    'local',
    'saved',
    'inherited',
    'bounded',
    'nearer',
    'nested',
    'union',
    'transitive',
    'letters',
  ];
  await assertCachedCalls(
    {
      'lib.ts': constrainedMethods,
      'app.ts': `import { Box, Child, Item as Value } from './lib.js';
import type { Text as Word, Count } from './lib.js';
import * as lib from './lib.js';
type Label = string;
class Item { run() { return 2; } }
export function local(v: Box<Value>) { return v.get<Label>().run(); }
export function saved(v: Box<Value>) { const x = v.get<Word>(); return x.run(); }
export function inherited(v: Child<Value>) { return v.get<lib.Text>().run(); }
export function bounded<T extends string>(v: Box<Value>) { return v.get<T>().run(); }
export function nearer<Count extends Word>(v: Box<Value>) { return v.get<Count>().run(); }
export function nested<T extends number>(v: Box<Value>) { { type T = string; return v.get<T>().run(); } }
export function union(v: Box<Value>) { return v.get<'a' | 'b'>().run(); }
type Through = Word;
type Letters = 'x' | 'y';
export function transitive(v: Box<Value>) { return v.get<Through>().run(); }
export function letters(v: Box<Value>) { return v.get<Letters>().run(); }
export function fixed(v: Box<Value>, x: Value) { return v.fixed<string>(x).run(); }
export function retain(v: Box<Item>, x: Value) { return v.retain<string, Value>(x).run(); }
export function byKey(v: Box<Item>) { return v.byKey<string, Value>('x').run(); }
export function bound(v: Box<Value>) { return v.via<Word>().run(); }
export function pair(v: Box<Value>) { return v.related<string, string>().run(); }
export function aliases(v: Box<Value>) { return v.related<Word, Label>().run(); }
export function narrow(v: Box<Value>) { return v.related<Letters, 'y'>().run(); }
export function literal(v: Box<Value>) { return v.pass<'x'>('x').run(); }
export function guarded<T extends string>(v: Box<Value>, s?: T) { if (s !== undefined) return v.pass<T>(s).run(); }
export function optional<T extends string>(v: Box<Value>, s?: T) { return v.maybe<T>(s).run(); }
export function known<T extends string>(v: Box<Value>, s: T) { const a: T = s; return v.pass<T>(a).run(); }
export function choice(v: Box<Value>) { return v.pass<Letters>('x').run(); }
export function inline(v: Box<Value>) { return v.pass<'x' | 'y'>('y').run(); }
export function same<T extends string>(v: Box<Value>) { return v.related<T, T>().run(); }
export function depends<T extends string, K extends T>(v: Box<Value>) { return v.related<T, K>().run(); }
export function exact(v: Box<Value>, s: Word) { return v.pass<Word>(s).run(); }
export function own(v: Box<Value>) { return v.make<Word, Item>().run(); }
export function copy(v: Box<Value>) { const x = v.make<Label, Item>(); return x.run(); }`,
    },
    [
      ...reads.map((name) => `Function:app.ts:${name} -> Method:lib.ts:Box.get#0`),
      'Function:app.ts:bound -> Method:lib.ts:Box.via#0',
      ...['pair', 'aliases', 'narrow', 'same', 'depends'].map(
        (name) => `Function:app.ts:${name} -> Method:lib.ts:Box.related#0`,
      ),
      'Function:app.ts:optional -> Method:lib.ts:Box.maybe#1',
      ...['exact', 'literal', 'guarded', 'known', 'choice', 'inline'].map(
        (name) => `Function:app.ts:${name} -> Method:lib.ts:Box.pass#1`,
      ),
      ...['fixed', 'retain', 'byKey'].map(
        (name) => `Function:app.ts:${name} -> Method:lib.ts:Box.${name}#1`,
      ),
      ...[
        ...reads,
        'exact',
        'fixed',
        'retain',
        'byKey',
        'bound',
        'pair',
        'aliases',
        'narrow',
        'literal',
        'guarded',
        'optional',
        'known',
        'choice',
        'inline',
        'same',
        'depends',
      ].map((name) => `Function:app.ts:${name} -> Method:lib.ts:Item.run#0`),
      ...['own', 'copy'].flatMap((name) => [
        `Function:app.ts:${name} -> Method:lib.ts:Box.make#0`,
        `Function:app.ts:${name} -> Method:app.ts:Item.run#0`,
      ]),
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) compilerReport(repoPath, []);
    },
  );
});

it('rejects incompatible scalar specializations before typing a later receiver', async () => {
  await assertCachedCalls(
    {
      'lib.ts': constrainedMethods,
      'app.ts': `import { Box, Child, Item as Value } from './lib.js';
import type { Text as Word, Count } from './lib.js';
import * as lib from './lib.js';
type Label = string;
class Item { run() { return 2; } }
export function incompatible(v: Box<Value>) { return v.get<Count>().run(); }
export function unbounded<Word>(v: Box<Value>) { return v.get<Word>().run(); }
export function shadow<Label extends number>(v: Box<Value>) { return v.get<Label>().run(); }
export function inner<T extends string>(v: Box<Value>) { { type T = number; return v.get<T>().run(); } }
export function object(v: Box<Value>) { return v.get<{}>().run(); }
export function union(v: Box<Value>) { return v.get<string | number>().run(); }
export function wrong(v: Box<Value>, n: Count) { return v.pass<Word>(n).run(); }
export function narrower<T extends string>(v: Box<Value>) { return v.pass<T>('x').run(); }
export function copy(v: Box<Value>) { const x = v.make<Count, Item>(); return x.run(); }
export function related(v: Box<Value>) { return v.related<Word, Count>().run(); }
export function keyword(v: Box<Value>, x: Value) { return v.fixed<number>(x).run(); }
export function pair(v: Box<Value>) { return v.related<string, number>().run(); }
export function bound(v: Box<Value>) { return v.via<Count>().run(); }
export function wrongPass(v: Box<Value>, n: number) { return v.pass<string>(n).run(); }
export function wrongFixed(v: Box<Value>, n: number) { return v.fixed<string>(n).run(); }
export function literal(v: Box<Value>) { return v.pass<'x'>('y').run(); }
export function narrow(v: Box<Value>) { return v.related<'x', 'y'>().run(); }
export function missing<T extends string>(v: Box<Value>, s?: T) { return v.pass<T>(s).run(); }
export function choice(v: Box<Value>) { return v.pass<'x' | 'y'>('z').run(); }
export function unrelated<T extends string, K extends string>(v: Box<Value>) { return v.related<T, K>().run(); }
export function reversed<T extends string, K extends T>(v: Box<Value>) { return v.related<K, T>().run(); }`,
    },
    [
      ...['incompatible', 'unbounded', 'shadow', 'inner', 'object', 'union'].map(
        (name) => `Function:app.ts:${name} -> Method:lib.ts:Box.get#0`,
      ),
      ...['wrong', 'narrower', 'wrongPass', 'literal', 'missing', 'choice'].map(
        (name) => `Function:app.ts:${name} -> Method:lib.ts:Box.pass#1`,
      ),
      'Function:app.ts:copy -> Method:lib.ts:Box.make#0',
      'Function:app.ts:bound -> Method:lib.ts:Box.via#0',
      ...['related', 'pair', 'narrow', 'unrelated', 'reversed'].map(
        (name) => `Function:app.ts:${name} -> Method:lib.ts:Box.related#0`,
      ),
      ...['keyword', 'wrongFixed'].map(
        (name) => `Function:app.ts:${name} -> Method:lib.ts:Box.fixed#1`,
      ),
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:10:53 TS2344',
          'app.ts:11:52 TS2344',
          'app.ts:12:69 TS2345',
          'app.ts:13:77 TS2345',
          'app.ts:14:55 TS2344',
          'app.ts:15:64 TS2344',
          'app.ts:16:66 TS2344',
          'app.ts:17:63 TS2344',
          'app.ts:18:52 TS2344',
          'app.ts:19:76 TS2345',
          'app.ts:20:78 TS2345',
          'app.ts:21:60 TS2345',
          'app.ts:22:62 TS2344',
          'app.ts:23:83 TS2345',
          'app.ts:24:65 TS2345',
          'app.ts:25:99 TS2344',
          'app.ts:26:93 TS2344',
          'app.ts:6:59 TS2344',
          'app.ts:7:62 TS2344',
          'app.ts:8:75 TS2344',
          'app.ts:9:89 TS2344',
        ]);
    },
  );
});

it('checks the whole value type before accepting a matching type parameter', async () => {
  await assertCachedCalls(
    {
      'lib.ts': constrainedMethods,
      'app.ts': `import { Box, Item } from './lib.js';
export function plain<T extends string>(v: Box<Item>, x: T) { return v.pass<T>(x).run(); }
export function guarded<T extends string>(v: Box<Item>, s?: T) { const x: T | undefined = s; if (x !== undefined) return v.pass<T>(x).run(); }
export function union<T extends string>(v: Box<Item>, s?: T) { const x: T | undefined = s; return v.pass<T>(x).run(); }
export function array<T extends string>(v: Box<Item>, x: T[]) { return v.pass<T>(x).run(); }
export function frozen<T extends string>(v: Box<Item>, x: readonly T[]) { return v.pass<T>(x).run(); }
export function nested<T extends string>(v: Box<Item>, x: Set<T>) { return v.pass<T>(x).run(); }`,
    },
    [
      ...['plain', 'guarded', 'union', 'array', 'frozen', 'nested'].map(
        (name) => `Function:app.ts:${name} -> Method:lib.ts:Box.pass#1`,
      ),
      'Function:app.ts:plain -> Method:lib.ts:Item.run#0',
      'Function:app.ts:guarded -> Method:lib.ts:Item.run#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:4:108 TS2345',
          'app.ts:5:81 TS2345',
          'app.ts:6:91 TS2345',
          'app.ts:7:85 TS2345',
        ]);
    },
  );
});

it('checks method bounds against the applied receiver before projecting a result', async () => {
  const valid = ['direct', 'base', 'fallback', 'inline', 'forward', 'opaque'];
  await assertCachedCalls(
    {
      'lib.ts': `type Word = string;
export class Item { run() { return 1; } }
export class Box<V, U = Word> {
  read<K extends U>(): V { throw 0; }
  pass<K extends U>(x: K): V { throw 0; }
}
export class Child<V> extends Box<V, Word> {}`,
      'app.ts': `import { Box, Child, Item as Value } from './lib.js';
type Word = number;
class Item { run() { return 2; } }
export function direct(v: Box<Value, string>) { return v.read<string>().run(); }
export function base(v: Child<Value>) { return v.read<string>().run(); }
export function fallback(v: Box<Value>) { return v.read<string>().run(); }
export function inline() { return new Box<Value, 'x'>().read<'x'>().run(); }
export function forward<T extends string, K extends T>(v: Box<Value, T>) { return v.read<K>().run(); }
export function opaque(v: Box<Value, unknown>) { return v.read<Item>().run(); }
export function valid(v: Box<Value, string>, s: string) { return v.pass<string>(s).run(); }
export function wrong(v: Box<Value, string>) { return v.read<number>().run(); }
export function shadow(v: Child<Value>) { return v.read<Word>().run(); }
export function missing(v: Box<Value>) { return v.read<number>().run(); }
export function mismatch() { return new Box<Value, 'x'>().read<'y'>().run(); }
export function unrelated<T extends string, K extends string>(v: Box<Value, T>) { return v.read<K>().run(); }
export function invalid(v: Box<Value, string>, n: number) { return v.pass<string>(n).run(); }`,
    },
    [
      ...[...valid, 'wrong', 'shadow', 'missing', 'mismatch', 'unrelated'].map(
        (name) => `Function:app.ts:${name} -> Method:lib.ts:Box.read#0`,
      ),
      ...['valid', 'invalid'].map((name) => `Function:app.ts:${name} -> Method:lib.ts:Box.pass#1`),
      ...['inline', 'mismatch'].map((name) => `Function:app.ts:${name} -> Class:lib.ts:Box`),
      ...[...valid, 'valid'].map((name) => `Function:app.ts:${name} -> Method:lib.ts:Item.run#0`),
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:11:61 TS2344',
          'app.ts:12:56 TS2344',
          'app.ts:13:55 TS2344',
          'app.ts:14:63 TS2344',
          'app.ts:15:96 TS2344',
          'app.ts:16:82 TS2345',
        ]);
    },
  );
});

it('checks never and any independently at the type argument and the operand', async () => {
  const reads = ['bottom', 'forward', 'wildcard'];
  const passes = ['unreachable', 'top', 'bottomAlias'];
  await assertCachedCalls(
    {
      'lib.ts': `export class Item { run() { return 1; } }
export class Box<V, U> {
  read<K extends U>(): V { throw 0; }
  pass<K extends U>(value: K): V { throw 0; }
}`,
      'app.ts': `import { Box, Item } from './lib.js';
type Empty = never;
type Wild = any;
export function bottom(x: Box<Item, Empty>) { return x.read<Empty>().run(); }
export function forward<T>(x: Box<Item, T>) { return x.read<never>().run(); }
export function wildcard(x: Box<Item, string>) { return x.read<Wild>().run(); }
export function unreachable(x: Box<Item, never>, v: never) { return x.pass<never>(v).run(); }
export function top(x: Box<Item, unknown>) { return x.pass<unknown>(1).run(); }
export function bottomAlias(x: Box<Item, Empty>, v: Empty) { return x.pass<Empty>(v).run(); }
export function wrong(x: Box<Item, never>) { return x.read<any>().run(); }
export function aliasWrong(x: Box<Item, Empty>) { return x.read<Wild>().run(); }
export function value(x: Box<Item, never>) { return x.pass<never>(1).run(); }
export function optional(x: Box<Item, never>, v?: never) { return x.pass<never>(v).run(); }
export function array(x: Box<Item, never>, v: never[]) { return x.pass<never>(v).run(); }`,
    },
    [
      ...[...reads, 'wrong', 'aliasWrong'].map(
        (name) => `Function:app.ts:${name} -> Method:lib.ts:Box.read#0`,
      ),
      ...[...passes, 'value', 'optional', 'array'].map(
        (name) => `Function:app.ts:${name} -> Method:lib.ts:Box.pass#1`,
      ),
      ...[...reads, ...passes].map((name) => `Function:app.ts:${name} -> Method:lib.ts:Item.run#0`),
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:10:59 TS2344',
          'app.ts:11:64 TS2344',
          'app.ts:12:66 TS2345',
          'app.ts:13:80 TS2345',
          'app.ts:14:78 TS2345',
        ]);
    },
  );
});

it('checks copied and destructured arguments against their original type parameters', async () => {
  const valid = [
    'copy',
    'constrained',
    'field',
    'slot',
    'nested',
    'tail',
    'indexed',
    'guarded',
    'alias',
  ];
  const rejected = ['optional', 'changed', 'absent', 'shadow.inner@15:81', 'wrapper'];
  await assertCachedCalls(
    {
      'lib.ts': `export class Item { run() { return 1; } }
export class Box<V> { pass<T extends string>(value: T): V { throw 0; } }`,
      'app.ts': `import { Box, Item as Value } from './lib.js';
class Item { run() { return 2; } }
type Args<S> = [S];
export function copy<T extends string>(b: Box<Value>, v: T) { let x: T | undefined = v; return b.pass<T>(x).run(); }
export function constrained<T extends string, K extends T>(b: Box<Value>, v: K) { const x: T | null = v; return b.pass<T>(x).run(); }
export function field<T extends string>(b: Box<Value>, a: { value: T }) { const { value: x } = a; return b.pass<T>(x).run(); }
export function slot<T extends string>(b: Box<Value>, a: [T]) { const [x] = a; return b.pass<T>(x).run(); }
export function nested<T extends string>(b: Box<Value>, a: [[T]]) { const [[x]] = a; return b.pass<T>(x).run(); }
export function tail<T extends string>(b: Box<Value>, ...a: T[]) { const [x] = a; return b.pass<T>(x).run(); }
export function indexed<T extends string>(b: Box<Value>, a: [T]) { const x = a[0]; return b.pass<T>(x).run(); }
export function guarded<T extends string>(b: Box<Value>, a: [T?]) { const [x] = a; if (x !== undefined) return b.pass<T>(x).run(); }
export function alias<T extends string>(b: Box<Value>, ...a: Args<T>) { const [x] = a; return b.pass<T>(x).run(); }
export function optional<T extends string>(b: Box<Value>, v?: T) { let x: T | undefined = v; return b.pass<T>(x).run(); }
export function changed<T extends string>(b: Box<Value>, v: T) { let x: T | undefined = v; x = undefined; return b.pass<T>(x).run(); }
export function absent<T extends string>(b: Box<Value>, a: { x?: T }) { const { x } = a; return b.pass<T>(x).run(); }
export function shadow<T extends string>(b: Box<Value>, a: [T]) { const [x] = a; function inner<T extends string>() { return b.pass<T>(x).run(); } }
export function wrapper<T extends string>(b: Box<Value>, a: [T[]]) { const [x] = a; return b.pass<T>(x).run(); }`,
    },
    [
      ...[...valid, ...rejected].map(
        (name) => `Function:app.ts:${name} -> Method:lib.ts:Box.pass#1`,
      ),
      ...valid.map((name) => `Function:app.ts:${name} -> Method:lib.ts:Item.run#0`),
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:13:110 TS2345',
          'app.ts:14:123 TS2345',
          'app.ts:15:106 TS2345',
          'app.ts:16:135 TS2345',
          'app.ts:17:101 TS2345',
        ]);
    },
  );
});

it('projects static generic calls from the caller’s exact type argument', async () => {
  const take = ['direct', 'saved', 'inherited', 'alias', 'namespace', 'iface', 'nested', 'unknown'];
  const local = ['direct', 'inherited', 'alias', 'namespace', 'typed', 'second', 'keep'];
  await assertCachedCalls(
    {
      'lib.ts': `export class First { read() {} }
export class Factory {
  static take<T>(): T { throw 0; }
  take<T>(): First { throw 0; }
  static pick<X, Y>(key: string): Y { throw 0; }
  static need<T>(...args: [number]): T { throw 0; }
  static keep<T>(value: T): T { return value; }
  static narrow<T extends number>(): T { throw 0; }
  private static hidden<T>(): T { throw 0; }
}
export class Child extends Factory {}`,
      'app.ts': `import { Factory, Child, First as Imported } from './lib.js';
import * as lib from './lib.js';
class First { read() {} }
interface Face { read(): void }
class T { read() {} }
export function direct() { Factory.take<First>().read(); }
export function saved() { const n = Factory.take<Imported>(); n.read(); }
export function inherited() { Child.take<First>().read(); }
export function alias() { const F = Factory; F.take<First>().read(); }
export function namespace() { lib.Factory.take<First>().read(); }
export function typed() { Factory.need<First>(1).read(); }
export function second() { Factory.pick<Imported, First>('a').read(); }
export function keep(v: First) { Factory.keep<First>(v).read(); }
export function iface() { Factory.take<Face>().read(); }
export function nested() { class First { read() {} } Factory.take<First>().read(); }
export function bad() { const n = Factory.need<First>('bad'); n.read(); }
export function missing() { Factory.need<First>().read(); }
export function hidden() { Factory.hidden<First>().read(); }
export function bound() { Factory.narrow<First>().read(); }
export function unknown() { Factory.take().read(); }
export function instance(Factory: {take<T>(): Imported}) { Factory.take<First>().read(); }`,
    },
    [
      ...take.map((name) => `Function:app.ts:${name} -> Method:lib.ts:Factory.take#0@3:2`),
      ...local.map((name) => `Function:app.ts:${name} -> Method:app.ts:First.read#0`),
      'Function:app.ts:saved -> Method:lib.ts:First.read#0',
      'Function:app.ts:typed -> Method:lib.ts:Factory.need',
      'Function:app.ts:second -> Method:lib.ts:Factory.pick#1',
      'Function:app.ts:keep -> Method:lib.ts:Factory.keep#1',
      'Function:app.ts:iface -> Method:app.ts:Face.read#0',
      'Function:app.ts:nested -> Method:app.ts:First@14:27.read#0',
      'Function:app.ts:bound -> Method:lib.ts:Factory.narrow#0',
      'Function:app.ts:instance -> Method:app.ts:instance.take@20:35#0',
      'Function:app.ts:instance -> Method:lib.ts:First.read#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:16:54 TS2345',
          'app.ts:17:36 TS2554',
          'app.ts:18:35 TS2341',
          'app.ts:19:41 TS2344',
          'app.ts:20:28 TS2571',
        ]);
    },
  );
});

it('checks local and imported replacements before projecting static generic calls', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Changed { static take<T>(): T { throw 0; } }
export class Namespaced { static take<T>(): T { throw 0; } }
export class Clean { static take<T>(): T { throw 0; } }`,
      'mutate.ts': `import { Changed } from './lib.js';
import * as lib from './lib.js';
function replacement<T>(): T { throw 1; }
Changed.take = replacement;
lib.Namespaced.take = replacement;`,
      'app.ts': `import './mutate.js';
import { Changed, Namespaced, Clean } from './lib.js';
class First { read() {} }
class Local { static take<T>(): T { throw 0; } }
class Indexed { static take<T>(): T { throw 0; } }
function replacement<T>(): T { throw 2; }
function decoy<T>(): T { throw 3; }
export const unrelated = { take: decoy };
Local.take = replacement;
const key = 'take';
Indexed[key] = replacement;
export function changed() { Changed.take<First>().read(); }
export function local() { Local.take<First>().read(); }
export function alias() { const F = Changed; F.take<First>().read(); }
export function named() { Namespaced.take<First>().read(); }
export function indexed() { const value = Indexed.take<First>(); value.read(); }
export function clean() { Clean.take<First>().read(); }`,
    },
    [
      'Function:app.ts:clean -> Method:lib.ts:Clean.take#0',
      'Function:app.ts:clean -> Method:app.ts:First.read#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) compilerReport(repoPath, []);
    },
  );
});

it('checks variadic generic results before direct and saved receiver dispatch', async () => {
  const factory = ['empty', 'ready', 'grouped', 'alias', 'need', 'spread'];
  const reads = [...factory, 'saved', 'named', 'face', 'ambient'];
  await assertCachedCalls(
    {
      'lib.ts': `type Done = void | string;
export class First { read() {} }
export class Factory {
  empty<T>(...args: []): T { throw 0; }
  ready<T>(done: void | string, ...args: []): T { throw 0; }
  grouped<T>(done: (void), ...args: string[]): T { throw 0; }
  alias<T>(done: Done, ...args: []): T { throw 0; }
  absent<T>(done: undefined, ...args: []): T { throw 0; }
  need<T>(...args: [number]): T { throw 0; }
  spread<T>(...args: number[]): T { throw 0; }
  same<T>(...args: [T]): T { throw 0; }
  fixed<T>(value: number): T { throw 0; }
  narrow<T extends number>(...args: []): T { throw 0; }
}
export interface Face { need<T>(...args: [number]): T }
export declare class Ambient { need<T>(...args: [number]): T }`,
      'app.ts': `import { Factory, Face, Ambient } from './lib.js';
class First { read() {} }
export function empty(x: Factory) { x.empty<First>().read(); }
export function ready(x: Factory) { x.ready<First>().read(); }
export function grouped(x: Factory) { x.grouped<First>().read(); }
export function alias(x: Factory) { x.alias<First>().read(); }
export function saved(x: Factory) { const n = x.alias<First>(); n.read(); }
export function need(x: Factory) { x.need<First>(1).read(); }
export function spread(x: Factory) { x.spread<First>(1, 2).read(); }
export function bad(x: Factory) { x.ready<First>(1).read(); }
export function absent(x: Factory) { x.absent<First>().read(); }
export function missing(x: Factory) { const n = x.need<First>(); n.read(); }
export function extra(x: Factory) { const n = x.need<First>(1, 2); n.read(); }
export function wrong(x: Factory) { const n = x.need<First>('x'); n.read(); }
export function bound(x: Factory) { x.narrow<First>().read(); }
export function array(x: Factory) { const n = x.spread<First>('x'); n.read(); }
export function named(x: Factory, t: First) { x.same<First>(t).read(); }
export function badNamed(x: Factory) { const n = x.same<First>(1); n.read(); }
export function fixed(x: Factory) { const n = x.fixed<First>('x'); n.read(); }
export function face(x: Face) { const n = x.need<First>(1); n.read(); }
export function ambient(x: Ambient) { x.need<First>(1).read(); }
export function badFace(x: Face) { const n = x.need<First>(); n.read(); }`,
    },
    [
      ...factory.map((name) => `Function:app.ts:${name} -> Method:lib.ts:Factory.${name}`),
      ...reads.map((name) => `Function:app.ts:${name} -> Method:app.ts:First.read#0`),
      'Function:app.ts:saved -> Method:lib.ts:Factory.alias',
      'Function:app.ts:named -> Method:lib.ts:Factory.same',
      'Function:app.ts:face -> Method:lib.ts:Face.need',
      'Function:app.ts:ambient -> Method:lib.ts:Ambient.need',
      // A directly bound generic method can still have a rejected result.
      'Function:app.ts:badNamed -> Method:lib.ts:Factory.same',
      'Function:app.ts:fixed -> Method:lib.ts:Factory.fixed#1',
      'Function:app.ts:badFace -> Method:lib.ts:Face.need',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:10:49 TS2345',
          'app.ts:11:39 TS2554',
          'app.ts:12:50 TS2554',
          'app.ts:13:63 TS2554',
          'app.ts:14:60 TS2345',
          'app.ts:15:45 TS2344',
          'app.ts:16:62 TS2345',
          'app.ts:18:63 TS2345',
          'app.ts:19:61 TS2345',
          'app.ts:22:47 TS2554',
        ]);
    },
  );
});

it('selects the element of a rest parameter without treating its array as the element', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Item { run() {} }
export function array(...args: Item[]) { const [item] = args; item.run(); }
export function tuple(...args: [Item]) { args[0].run(); }
export function wrong(...args: Item[]) { args.run(); }`,
    },
    ['array', 'tuple'].map((name) => `Function:app.ts:${name} -> Method:app.ts:Item.run#0`),
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) compilerReport(repoPath, ['app.ts:4:46 TS2339']);
    },
  );
});

it('checks nested method results against the selected function overload', async () => {
  const numeric = ['numeric', 'typed', 'saved'];
  const text = ['text', 'shadow'];
  await assertCachedCalls(
    {
      'target.ts': `export class TextResult { run() {} }
export class NumericResult { run() {} }
export class Box<T> {
  get(): T { throw 0; }
  shadow<T>(): T { throw 0; }
  private hidden(): T { throw 0; }
}
export interface Strings { [i: number]: Box<string> }
export interface Numbers { [i: number]: Box<number> }
export declare function pick(value: string): TextResult;
export declare function pick(value: number): NumericResult;`,
      'app.ts': `import { Box as Imported, Numbers, Strings, pick as choose } from './target';
class Box<T> { get(): string { throw 0; } }
class NumericResult { run() {} }
export function numeric(xs: Numbers) { choose(xs[0].get()).run(); }
export function text(xs: Strings) { choose(xs[0].get()).run(); }
export function typed(xs: Imported<number>) { choose(xs.get()).run(); }
export function saved(xs: Numbers) { const result = choose(xs[0].get()); result.run(); }
export function hidden(xs: Numbers) { choose(xs[0].hidden()).run(); }
export function wrong(xs: Numbers) { choose(xs[0].get(1)).run(); }
export function unknown(xs: Imported<unknown>) { choose(xs.get()).run(); }
export function shadow(xs: Numbers) { choose(xs[0].shadow<string>()).run(); }`,
    },
    [
      ...[...numeric, 'text', 'unknown'].map(
        (name) => `Function:app.ts:${name} -> Method:target.ts:Box.get#0`,
      ),
      'Function:app.ts:shadow -> Method:target.ts:Box.shadow#0',
      ...[...numeric, ...text].map((name) => `Function:app.ts:${name} -> Function:target.ts:pick`),
      ...numeric.map((name) => `Function:app.ts:${name} -> Method:target.ts:NumericResult.run#0`),
      ...text.map((name) => `Function:app.ts:${name} -> Method:target.ts:TextResult.run#0`),
    ],
  );
});

it('resolves methods returning a class type parameter at its application', async () => {
  const get = ['direct', 'saved', 'bound', 'alias', 'nested', 'typed', 'erased'];
  const pick = ['selected', 'copy', 'concrete', 'erasedCopy'];
  await assertCachedCalls(
    {
      'lib.ts': `export class First { read() { return 1; } }
export class Other { read() { return 2; } }
export class Group<T extends First> {
  get(): T { throw 1; }
  pick(x: string): Other;
  pick(x: number): T;
  pick(x: string | number): T | Other { throw 1; }
  shadow<T>(): T { throw 1; }
  private hidden(): T { throw 1; }
}
export type Fixed = Group<First>;
export type Lift<T extends First> = Group<T>;`,
      'app.ts': `import * as lib from './lib.js';
import { Group as Box } from './lib.js';
class First { read() { return 3; } }
class Other { read() { return 4; } }
export function direct(v: lib.Group<First>) { return v.get().read(); }
export function saved(v: Box<First>) { const x = v.get(); return x.read(); }
export function bound(v: lib.Fixed) { return v.get().read(); }
export function alias(v: lib.Lift<First>) { return v.get().read(); }
export function nested(v: lib.Group<First>) { class First { read() {} } return v.get().read(); }
export function selected(v: lib.Group<First>) { return v.pick(1).read(); }
export function copy(v: lib.Group<First>) { const x = v.pick(1); return x.read(); }
export function concrete(v: lib.Group<First>) { return v.pick('s').read(); }
export function shadow(v: lib.Group<First>) { return v.shadow<Other>().read(); }
export function wrong(v: lib.Group<First>) { return v.pick(false).read(); }
export function hidden(v: lib.Group<First>) { return v.hidden().read(); }
export function arity(v: lib.Group<First>) { return v.get(1).read(); }
interface Face { read(): number }
export function typed(v: lib.Group<Face>) { return v.get().read(); }
export function erased(v: lib.Group<any>) { return v.get().read(); }
export function erasedCopy(v: lib.Group<any>) { const x = v.pick(1); return x.read(); }`,
    },
    [
      ...get.map((name) => `Function:app.ts:${name} -> Method:lib.ts:Group.get#0`),
      ...pick.map((name) => `Function:app.ts:${name} -> Method:lib.ts:Group.pick#1`),
      ...['direct', 'saved', 'alias', 'nested', 'selected', 'copy'].map(
        (name) => `Function:app.ts:${name} -> Method:app.ts:First.read#0`,
      ),
      'Function:app.ts:typed -> Method:app.ts:Face.read#0',
      'Function:app.ts:bound -> Method:lib.ts:First.read#0',
      'Function:app.ts:concrete -> Method:lib.ts:Other.read#0',
      'Function:app.ts:shadow -> Method:lib.ts:Group.shadow#0',
      'Function:app.ts:shadow -> Method:app.ts:Other.read#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:14:59 TS2769',
          'app.ts:15:55 TS2341',
          'app.ts:16:58 TS2554',
        ]);
    },
  );
});

it('selects result type arguments by position through signatures and implementations', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Bound { read(){return 1;} }
export interface Contract<T extends Bound> { get():T; }
export abstract class Abstract<T extends Bound> { abstract get():T; }
export declare class Declared<T extends Bound> { get():T; }
export class Pair<A extends Bound, B extends Bound> {
  first(): A { throw 1; }
  last(): B { throw 1; }
  private hidden(): B { throw 1; }
}`,
      'app.ts': `import * as lib from './lib.js';
class One { read(){return 2;} }
class Two { read(){return 3;} }
export function left(v: lib.Pair<One,Two>) { return v.first().read(); }
export function right(v: lib.Pair<One,Two>) { const x = v.last(); return x.read(); }
export function flipped(v: lib.Pair<Two,One>) { return v.last().read(); }
export function contract(v: lib.Contract<One>) { return v.get().read(); }
export function abstracted(v: lib.Abstract<Two>) { const x = v.get(); return x.read(); }
export function declared(v: lib.Declared<One>) { return v.get().read(); }
export function hidden(v: lib.Pair<One,Two>) { return v.hidden().read(); }
export function erased(v: lib.Pair<One,any>) { return v.last().read(); }`,
    },
    [
      'Function:app.ts:left -> Method:lib.ts:Pair.first#0',
      ...['right', 'flipped', 'erased'].map(
        (name) => `Function:app.ts:${name} -> Method:lib.ts:Pair.last#0`,
      ),
      'Function:app.ts:contract -> Method:lib.ts:Contract.get#0',
      'Function:app.ts:abstracted -> Method:lib.ts:Abstract.get#0',
      'Function:app.ts:declared -> Method:lib.ts:Declared.get#0',
      ...['left', 'flipped', 'contract', 'declared'].map(
        (name) => `Function:app.ts:${name} -> Method:app.ts:One.read#0`,
      ),
      ...['right', 'abstracted'].map(
        (name) => `Function:app.ts:${name} -> Method:app.ts:Two.read#0`,
      ),
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) compilerReport(repoPath, ['app.ts:10:56 TS2341']);
    },
  );
});

it('rejects invalid calls and indices before inheriting the method result', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Bound { read() { return 1; } }
class Local { read() { return 2; } }
class Group<T extends Bound> {
  list(): T[] { throw 1; }
  future(): Promise<T> { throw 1; }
}
class Child extends Group<Local> {}
export function saved(v: Child) { const x = v.list()[0]; return x.read(); }
export async function direct(v: Child) { return (await v.future()).read(); }
export function wrong(v: Child) { return v.list(1)[0].read(); }
export function key(v: Child) { return v.list()['bad'].read(); }
export async function invalid(v: Child) { return (await v.future(1)).read(); }
export function erased(v: Group<any>) { return v.list()[0].read(); }
class Wrapper {
  constructor(public then: (cb: (v: any) => void) => void) {}
  self(): Promise<this> { throw 1; }
  read() { return 3; }
}
class Ordinary extends Group<Local> { constructor(list: Bound) { super(); } }
export async function hidden(v: Group<Wrapper>) { return (await v.future()).read(); }
export async function own(v: Wrapper) { const x = await v.self(); return x.read(); }
export function local(v: Ordinary) { return v.list()[0].read(); }`,
    },
    [
      'Function:app.ts:direct -> Method:app.ts:Group.future#0',
      'Function:app.ts:direct -> Method:app.ts:Local.read#0',
      'Function:app.ts:erased -> Method:app.ts:Group.list#0',
      'Function:app.ts:hidden -> Method:app.ts:Group.future#0',
      'Function:app.ts:local -> Method:app.ts:Group.list#0',
      'Function:app.ts:local -> Method:app.ts:Local.read#0',
      'Function:app.ts:own -> Method:app.ts:Wrapper.self#0',
      'Function:app.ts:key -> Method:app.ts:Group.list#0',
      'Function:app.ts:saved -> Method:app.ts:Group.list#0',
      'Function:app.ts:saved -> Method:app.ts:Local.read#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:10:48 TS2554',
          'app.ts:11:48 TS7015',
          'app.ts:12:65 TS2554',
        ]);
    },
  );
});

const genericFactory = `export declare function make<T>(Ctor:new()=>T):T;
export function keep<T>(value:T):T{return value}
export declare function load<T>():T;
export class First {run(){return 1}}
export class Derived extends First {override run(){return 2}}`;

it('selects generic results at the assignment seen by each receiver and saved copy', async () => {
  const first = 'Method:factory.ts:First.run#0',
    derived = 'Method:factory.ts:Derived.run#0';
  const make = 'Function:factory.ts:make',
    load = 'Function:factory.ts:load',
    keep = 'Function:factory.ts:keep';
  const base = 'Class:factory.ts:First',
    child = 'Class:factory.ts:Derived';
  const targets = {
    evolving: [keep, base, first, child, derived],
    otherWay: [child, derived, make, first],
    both: [make, first, derived],
    explicitSlot: [load, first, derived],
    copies: [keep, base, make, first, derived],
    fixedAnnotation: [make, first, load, first],
    erased: [make, derived],
    fixedCopy: [make, keep, child, first, first],
    unrelated: [],
    stale: [make, first],
  };
  await assertCachedCalls(
    {
      'factory.ts': genericFactory,
      'app.ts': `import {First,Derived,keep,make,load} from './factory';
export function evolving(){let x;x=keep(new First());x.run();x=new Derived();x.run()}
export function otherWay(){let x;x=new Derived();x.run();x=make(First);x.run()}
export function both(){let x;x=make(First);x.run();x=make(Derived);x.run()}
export function explicitSlot(){let x;x=load<First>();x.run();x=load<Derived>();x.run()}
export function copies(){let x;x=keep(new First()); const a=x;x=make(Derived);const b=x;a.run();b.run()}
export function fixedAnnotation(){let x:First;x=make(Derived);x.run();x=load<First>();x.run()}
export function erased(f:any){let x;x=make(Derived);x.run();x=f();x.run()}
export function fixedCopy(){let x=make(First);x=keep(new Derived());const b=x;b.run();x.run()}
export function unrelated(make:(arg:typeof First)=>any){let x;x=make(First);x.run()}
export function stale(reset:any){let x;x=make(First);const copy=x;x=reset();copy.run();x.run()}`,
    },
    Object.entries(targets).flatMap(([caller, methods]) =>
      methods.map((method) => 'Function:app.ts:' + caller + ' -> ' + method),
    ),
    compareGuardedMethods,
  );
});

it('keeps value and type lookups distinct for saved generic calls and aliases', async () => {
  const first = 'Method:factory.ts:First.run#0',
    derived = 'Method:factory.ts:Derived.run#0';
  const make = 'Function:factory.ts:make',
    load = 'Function:factory.ts:load',
    keep = 'Function:factory.ts:keep';
  const base = 'Class:factory.ts:First',
    child = 'Class:factory.ts:Derived';
  const targets = {
    shadow: [make, first, first],
    keepShadow: [keep, base, first, first],
    loadShadow: [load, derived, derived],
    initial: [make, first, first],
    initialKeep: [keep, base, first, first],
    initialLoad: [load, derived, derived],
    invert: [make, first, first],
    twice: [make, load, first, derived],
    mix: [keep, child, load, derived, first],
    aliasDirect: [load, derived],
    aliasInit: [load, derived],
    aliasBound: [load, derived, derived],
    peer: [load, first],
    erase: [load, derived],
  };
  await assertCachedCalls(
    {
      'factory.ts': genericFactory,
      'app.ts': `import {First,Derived,keep,make,load} from './factory';
export function shadow<First extends Derived>(){let x;x=make(First);const y=x;return x.run()+y.run()}
export function keepShadow<First extends Derived>(){let x;x=keep(new First());const y=x;return x.run()+y.run()}
export function loadShadow<First extends Derived>(){let x;x=load<First>();const y=x;return x.run()+y.run()}
export function initial<First extends Derived>(){let x=make(First);const y=x;return x.run()+y.run()}
export function initialKeep<First extends Derived>(){const x=keep(new First());const y=x;return x.run()+y.run()}
export function initialLoad<First extends Derived>(){const x=load<First>();const y=x;return x.run()+y.run()}
export function invert(){type First=Derived;let x;x=make(First);const y=x;return x.run()+y.run()}
export function twice(){type First=Derived;let x;x=make(First);const y=x;x=load<First>();return y.run()+x.run()}
export function mix<Derived extends First>(){let x;x=keep(new Derived());x.run();x=load<Derived>();x.run()}
export function aliasDirect(){type Alias = Derived;return load<Alias>().run()}
export function aliasInit(){type Alias = Derived;const x=load<Alias>();return x.run()}
export function aliasBound(){type Alias = Derived;type Peer=Alias;let x;x=load<Peer>();const y=x;return x.run()+y.run()}
export function peer<Alias extends First>(){type Link=Alias;let x;x=load<Link>();return x.run()}
export function erase(f:any){type First=Derived; let x;x=load<First>();const save=x;x=f();return x.run()+save.run()}`,
    },
    Object.entries(targets).flatMap(([caller, methods]) =>
      methods.map((method) => 'Function:app.ts:' + caller + ' -> ' + method),
    ),
    compareGuardedMethods,
  );
});

it('keeps concrete generic initializers on their declared result across writes and copies', async () => {
  const first = 'Method:factory.ts:First.run#0';
  const callers = ['factory', 'identity', 'explicit', 'copy', 'shadow'];
  await assertCachedCalls(
    {
      'factory.ts': genericFactory,
      'app.ts': `import {First,Derived,keep,make,load} from './factory';
export function factory(){let x=make(First); x.run(); x=new Derived(); x.run()}
export function identity(){let x=keep(new First()); x.run(); x=new Derived(); x.run()}
export function explicit(){let x=load<First>(); x.run(); x=new Derived(); x.run()}
export function copy(){let x=make(First); const a=x; x=new Derived();a.run();const b=x;b.run()}
export function shadow(){let x=make(First);{let x=make(Derived);x.run()}x=new Derived();x.run()}`,
    },
    callers.flatMap((name, i) => {
      const from = 'Function:app.ts:' + name + ' -> ';
      const producer = ['make', 'keep', 'load', 'make', 'make'][i];
      return [
        from + 'Function:factory.ts:' + producer,
        from + 'Class:factory.ts:Derived',
        ...(name === 'identity' ? [from + 'Class:factory.ts:First'] : []),
        from + (name === 'shadow' ? 'Method:factory.ts:Derived.run#0' : first),
        from + first,
      ];
    }),
    compareGuardedMethods,
  );
});
