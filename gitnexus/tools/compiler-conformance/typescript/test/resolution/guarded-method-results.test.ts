import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { compareProject } from '../../check.mjs';
import { writeFixtureRepo } from '../../../support/fixtures.js';

async function checkMethodCalls(
  t: TestContext,
  files: Record<string, string>,
  expected: number,
  target?: 'esnext',
  strictModes = [true, false],
) {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-guarded-methods-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, files);
  for (const strict of strictModes) {
    writeFixtureRepo(repo, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strict, types: [], target, noEmit: true },
      }),
    });
    const { counts } = await compareProject(repo, { workerPoolSize: 1 });
    t.assert.equal(counts.CALLS, expected);
  }
}

test('compares inferred and declared nullish promise results under each consuming project', (t) =>
  checkMethodCalls(
    t,
    {
      'values.ts': `export class Deferred { marker=async()=>null; save(){} }
export class Empty { async marker(){return undefined} save(){} }
export class Nullable { marker():Promise<number|null>{throw 1} save(){} }
export class OnlyNull { marker=async():Promise<null>=>null; save(){} }
export class Num { marker=async()=>1; save(){} }
export class Absent { marker():PromiseLike<undefined>{throw 1} save(){} }
export class Never { marker():Promise<never>{throw 1} save(){} }
export class Done { async marker(){} save(){} }`,
      'app.ts': `import { Deferred, Empty, Nullable, OnlyNull, Num, Absent, Never, Done } from './values.js'
type Promise<T> = { decoy: T };
const undefined = 1;
class Other {readonly extra=0; save(){}}
class Direct { marker():null{return null} save(){} }
class Nullish { marker:()=>undefined|null=()=>null; save(){} }
class Stream { *marker(){yield 1} save(){} }
class Immediate { marker():null|number{return 1} save(){} }
declare function stream(v:unknown):v is Stream;
declare function nil(v:unknown):v is OnlyNull;
declare function nullable(v:unknown):v is Nullable;
declare function done(v:unknown):v is Done;
declare function absent(v:unknown):v is Absent;
declare function never(v:unknown):v is Never;
export function explicit(v:Deferred|OnlyNull|Other){if(nil(v))v.save();else v.save()}
export function distinct(v:Empty|OnlyNull|Other){if(nil(v))v.save();else v.save()}
export function thenable(v:Empty|Absent|Other){if(absent(v))v.save();else v.save()}
export function discard(v:Empty|Done|Other){if(done(v))v.save();else v.save()}
export function missing(v:OnlyNull|Never|Other){if(never(v))v.save();else v.save()}
export function numeric(v:Num|Nullable|Other){if(nullable(v))v.save();else v.save()}
export function direct(v:Direct|Nullable|Other){if(nullable(v))v.save();else v.save()}
export function nullish(v:Nullish|Absent|Other){if(absent(v))v.save();else v.save()}
export function generator(v:Direct|Stream|Other){if(stream(v))v.save();else v.save()}
export function data(v:Immediate|Nullable|Other){if(nullable(v))v.save();else v.save()}
export function widened(v:Deferred|Nullable|Other){if(nullable(v))v.save();else v.save()}`,
    },
    33,
    'esnext',
  ));

test('compares promised method results in the declaring scope during predicate narrowing', (t) =>
  checkMethodCalls(
    t,
    {
      'values.ts': `export class Count { async marker(){return 1} save(){} }
export class Task { marker=async()=>1; save(){} }
export class Word { marker():Promise<string>{throw 1} save(){} }
export class Never { marker():Promise<never>{throw 1} save(){} }`,
      'app.ts': `import { Count, Task, Word, Never } from './values.js'
class Numeric { marker():Promise<number>{throw 1} save(){} }
class Empty { async marker(){} save(){} }
class Like { marker():PromiseLike<number>{throw 1} save(){} }
class Other { readonly other=0; save(){} }
declare function numberResult(v:unknown):v is Numeric;
declare function thenable(v:unknown):v is Like;
declare function empty(v:unknown):v is Empty;
export function same(v:Count|Numeric|Other){if(numberResult(v))v.save();else v.save()}
export function other(v:Word|Numeric|Other){if(numberResult(v))v.save();else v.save()}
export function arrow(v:Task|Numeric|Other){if(numberResult(v))v.save();else v.save()}
export function noResult(v:Count|Empty|Other){if(empty(v))v.save();else v.save()}
export function widen(v:Count|Like|Other){if(thenable(v))v.save();else v.save()}
export function narrow(v:Like|Numeric|Other){if(numberResult(v))v.save();else v.save()}
export function reject(v:Never|Numeric|Other){if(numberResult(v))v.save();else v.save()}`,
    },
    21,
    'esnext',
    [false, true],
  ));

test('checks a returned zero-argument callback before narrowing the method owner', (t) =>
  checkMethodCalls(
    t,
    {
      'lib.ts': `export class Thunk { marker(): () => number {return () => 1} save(){} }
export class Inferred { marker(){return function(){return 1}} save(){} }
export class Nil { marker(){return ()=>{}} save(){} }
export class Writer { marker():()=>void {return ()=>{}} save(){} }`,
      'app.ts': `import {Thunk, Inferred, Nil, Writer} from './lib.js'
class Field { marker=()=>()=>1; save(){} }
class Exactly { marker():()=>1{return ()=>1} save(){} }
class Text { marker():()=>string {return ()=>''} save(){} }
class Numeric {marker():number{return 1} save(){} }
class Other { extra=0;save(){} }
declare function thunk(v:unknown):v is Thunk;
declare function returnsVoid(v:unknown):v is Writer;
declare function exact(v:unknown):v is Exactly;
export function matching(v:Inferred|Thunk|Other){if(thunk(v))v.save();else v.save()}
export function field(v:Field|Thunk|Other){if(thunk(v))v.save();else v.save()}
export function empty(v:Nil|Thunk|Other){if(thunk(v))v.save();else v.save()}
export function discard(v:Thunk|Writer|Other){if(returnsVoid(v))v.save();else v.save()}
export function literal(v:Exactly|Thunk|Other){if(thunk(v))v.save();else v.save()}
export function wider(v:Thunk|Exactly|Other){if(exact(v))v.save();else v.save()}
export function peer(v:Text|Thunk|Other){if(thunk(v))v.save();else v.save()}
export function ordinary(v:Numeric|Thunk|Other){if(thunk(v))v.save();else v.save()}`,
    },
    24,
  ));

test('requires a receiver predicate when a boolean result alone cannot establish the owner', (t) =>
  checkMethodCalls(
    t,
    {
      'lib.ts': `export class Self { marker(): this is this {return true} save(){} }
export class Shape { marker(): this is object {return true} save(){} }
export class Bool { marker():boolean {return true} save(){} }`,
      'app.ts': `import {Self,Shape,Bool} from './lib.js'
class Same {marker(): this is this{return true} save(){} }
class Any {marker():any{return false} save(){} }
class Bottom {marker():never{throw 1} save(){} }
class Generic {marker<T>():T{throw 1} save(){} }
class Numeric {marker():number{return 1} save(){} }
class Other {extra=0; save(){} }
declare function self(v:unknown):v is Self;
declare function shape(v:unknown):v is Shape;
declare function bool(v:unknown):v is Bool;
declare function numeric(v:unknown):v is Numeric;
export function equal(v:Same|Self|Other){if(self(v))v.save();else v.save()}
export function wider(v:Shape|Self|Other){if(self(v))v.save();else v.save()}
export function narrower(v:Self|Shape|Other){if(shape(v))v.save();else v.save()}
export function plain(v:Bool|Self|Other){if(self(v))v.save();else v.save()}
export function flag(v:Self|Bool|Other){if(bool(v))v.save();else v.save()}
export function anything(v:Any|Self|Other){if(self(v))v.save();else v.save()}
export function never(v:Bottom|Self|Other){if(self(v))v.save();else v.save()}
export function generic(v:Generic|Self|Other){if(self(v))v.save();else v.save()}
export function other(v:Self|Numeric|Other){if(numeric(v))v.save();else v.save()}`,
    },
    27,
  ));

test('compares each generator yield and terminal result on the declaring method', (t) =>
  checkMethodCalls(
    t,
    {
      'lib.ts': `export class Feed { *marker(){yield 1;return true} save(){} }
export class Numeric { marker():Generator<number,void,unknown>{throw 1} save(){} }
export class Async { async *marker(){yield 1} save(){} }`,
      'app.ts': `import { Feed, Numeric, Async } from './lib.js'
class Inferred { *marker(){yield 1} save(){} }
class Absent { *marker(){} save(){} }
class Nothing { *marker(){return true} save(){} }
class Text { *marker(){yield 'a';return true} save(){} }
class Value { *marker(){yield 1;return 1} save(){} }
class Written { marker(): Generator<number,boolean,unknown>{throw 1} save(){} }
class Stream { marker(): AsyncGenerator<number,void,unknown>{throw 1} save(){} }
class Plain { marker():Promise<number>{throw 1} save(){} }
class NoEmpty { *marker(){yield 1} save(){void 0} }
class Other {extra=0; save(){}}
declare function feed(v:unknown): v is Feed;
declare function numeric(v:unknown): v is Numeric;
declare function asyncFeed(v:unknown): v is Async;
export function yields(v: Inferred | Numeric | Other) {if (numeric(v)) v.save(); else v.save()}
export function noYield(v: Nothing | Feed | Other) {if (feed(v)) v.save(); else v.save()}
export function empty(v: Absent | Numeric | Other) {if (numeric(v)) v.save(); else v.save()}
export function stringItem(v: Text | Feed | Other) {if (feed(v)) v.save(); else v.save()}
export function returnType(v: Value | Feed | Other) {if (feed(v)) v.save(); else v.save()}
export function both(v: Written | Feed | Other) {if (feed(v)) v.save(); else v.save()}
export function sync(v: Inferred | Async | Other) {if (asyncFeed(v)) v.save(); else v.save()}
export function asynchronous(v: Stream | Async | Other) {if (asyncFeed(v)) v.save(); else v.save()}
export function noEmpty(v: NoEmpty | Numeric | Other) {if (numeric(v)) v.save(); else v.save()}
export function unrelated(v: Plain | Async | Other) {if (asyncFeed(v)) v.save(); else v.save()}`,
    },
    30,
  ));

test('checks every overload in a narrowed receiver without using its implementation', (t) =>
  checkMethodCalls(
    t,
    {
      'lib.ts': `export class Both { marker():number; marker():boolean; marker():unknown{return true} save(){} }
export class Numeric { marker():number{return 1} save(){} }
export class Required { marker(n:number):number{return n} save(){} }
export class Generic { marker<T>():T{throw 1} save(){} }`,
      'app.ts': `import {Both,Numeric,Required,Generic} from './lib.js'
class Reversed { marker():boolean; marker():number; marker():unknown{return 1} save(){} }
class Duplicate { marker():number; marker():number; marker():unknown{return 1} save(){} }
class BooleanValue { marker():boolean{return false} save(){} }
class Bottom { marker():never{throw 1} save(){} }
class Other { readonly other=0; save(){} }
declare function both(v:unknown):v is Both
declare function numeric(v:unknown):v is Numeric
declare function required(v:unknown):v is Required
declare function generic(v:unknown):v is Generic
export function flips(v: Reversed | Both | Other) {if(both(v)) v.save(); else v.save()}
export function first(v: Numeric | Both | Other) {if(both(v)) v.save(); else v.save()}
export function last(v: BooleanValue | Both | Other) {if(both(v)) v.save(); else v.save()}
export function duplicated(v: Duplicate | Both | Other) {if(both(v)) v.save(); else v.save()}
export function twice(v: Duplicate | Numeric | Other) {if(numeric(v)) v.save(); else v.save()}
export function throws(v: Bottom | Both | Other) {if(both(v)) v.save(); else v.save()}
export function erased(v: Generic | Both | Other) {if(both(v)) v.save(); else v.save()}
export function formals(v: Both | Required | Other) {if(required(v)) v.save(); else v.save()}
export function anyResult(v: Both | Generic | Other) {if(generic(v)) v.save(); else v.save()}
export function missing(v: Required | Both | Other) {if(both(v)) v.save(); else v.save()}`,
    },
    30,
  ));

test('preserves generator input types and distinct literal yields when comparing methods', (t) =>
  checkMethodCalls(
    t,
    {
      'lib.ts': `export class Count { marker():Generator<number, void>{throw 1} save(){} }
export class PutNumber { marker():Generator<number,void,number>{throw 1} save(){} }
export class Pair { marker():Generator<1|'ok',void,unknown>{throw 1} save(){} }
export class Named { marker():Generator<unknown,void,unknown>{throw 1} save(){} }
export class Both { marker():Generator<1|2,void,unknown>{throw 1} save(){} }
export class Later { marker():AsyncGenerator<number,void>{throw 1} save(){} }`,
      'app.ts': `import { Count, PutNumber, Pair, Named, Both, Later } from './lib.js'
class Many { *marker(){yield 1; yield 'ok'} save(){} }
class Two { *marker(){yield 1;yield 2} save(){} }
class Same { *marker(){yield 1;yield 1} save(){} }
class Wrong { *marker(){yield 1;yield 'no'} save(){} }
class Delegated { *marker(){yield* [1,2]} save(){} }
class Repeated { async *marker(){yield* [1]} save(){} }
class Text { marker():Generator<number,void,string>{throw 1} save(){} }
class Wider { marker():Generator<number,void,number|string>{throw 1} save(){} }
class Untyped { marker():Generator<any,void,unknown>{throw 1} save(){} }
class Empty { *marker(){} save(){} }
class Other { readonly tag = true; save(){} }
declare function count(v:unknown):v is Count
declare function put(v:unknown):v is PutNumber
declare function pair(v:unknown):v is Pair
declare function named(v:unknown):v is Named
declare function both(v:unknown):v is Both
declare function later(v:unknown):v is Later
export function readManyAsPair(v: Many | Pair | Other){if(pair(v)) v.save(); else v.save()}
export function readWrongAsPair(v: Wrong | Pair | Other){if(pair(v)) v.save(); else v.save()}
export function readTwoAsBoth(v: Two | Both | Other){if(both(v)) v.save(); else v.save()}
export function readSameAsBoth(v: Same | Both | Other){if(both(v)) v.save(); else v.save()}
export function readDelegatedAsCount(v: Delegated | Count | Other){if(count(v)) v.save(); else v.save()}
export function readDelegatedAsBoth(v: Delegated | Both | Other){if(both(v)) v.save(); else v.save()}
export function readRepeatedAsLater(v: Repeated | Later | Other){if(later(v)) v.save(); else v.save()}
export function readTextAsPutNumber(v: Text | PutNumber | Other){if(put(v)) v.save(); else v.save()}
export function readWiderAsPutNumber(v: Wider | PutNumber | Other){if(put(v)) v.save(); else v.save()}
export function readPutNumberAsCount(v: PutNumber | Count | Other){if(count(v)) v.save(); else v.save()}
export function readUntypedAsNamed(v: Untyped | Named | Other){if(named(v)) v.save(); else v.save()}
export function readEmptyAsCount(v: Empty | Count | Other){if(count(v)) v.save(); else v.save()}
export function readManyAsCount(v: Many | Count | Other){if(count(v)) v.save(); else v.save()}
export function readRepeatedAsCount(v: Repeated | Count | Other){if(count(v)) v.save(); else v.save()}`,
    },
    42,
  ));

test('pairs each overloaded result with its own parameter types when narrowing', (t) =>
  checkMethodCalls(
    t,
    {
      'lib.ts': `export class Both { marker(x:number):number; marker(x:string):string; marker(x:unknown):unknown{return x} save(){} }
export class NumberArg { marker(x:number):number{return x} save(){} }
export class Empty { marker():number{return 1} save(){} }
export class StringFirst { marker(x:string):string; marker(x:number):number; marker(x:unknown):unknown{return x} save(){} }`,
      'app.ts': `import {Both,NumberArg,Empty,StringFirst} from './lib.js'
class Mixed { marker(x:string):number; marker(x:number):string; marker(x:unknown):unknown{throw x} save(){} }
class Some { marker(x:number):number; marker():boolean; marker(...args:unknown[]):unknown{throw args} save(){} }
class Maybe { marker(x?:number):number; marker():number; marker(x=0):number{return x} save(){} }
class Rest { marker(...xs:number[]):number; marker(x:number):number; marker(...xs:number[]):number{return xs.length} save(){} }
class More { marker(x:number,s:string):number; marker(s:string,x:number):string; marker(...args:unknown[]):unknown{throw args} save(){} }
class Option { marker(x?:string):string; marker(x?:number):number; marker(...args:unknown[]):unknown { throw args } save(){} }
class OptionalPair { marker(x?:number):number; marker(x?:boolean):boolean; marker(...args:unknown[]):unknown{throw args} save(){} }
class Pair { marker():number; marker():boolean; marker(...args:unknown[]):unknown{throw args} save(){} }
class Other { readonly other=0; save(){} }
declare function both(v:unknown):v is Both
declare function numeric(v:unknown):v is NumberArg
declare function empty(v:unknown):v is Empty
declare function maybe(v:unknown):v is Maybe
declare function rest(v:unknown):v is Rest
declare function some(v:unknown):v is Some
export function reversed(v:StringFirst|Both|Other){if(both(v)) v.save(); else v.save()}
export function wrongPair(v:Mixed|Both|Other){if(both(v)) v.save(); else v.save()}
export function absent(v:NumberArg|Both|Other){if(both(v)) v.save(); else v.save()}
export function firstOnly(v:Some|NumberArg|Other){if(numeric(v)) v.save(); else v.save()}
export function extra(v:More|Both|Other){if(both(v)) v.save(); else v.save()}
export function omitted(v:Maybe|Empty|Other){if(empty(v)) v.save(); else v.save()}
export function optional(v:Empty|Maybe|Other){if(maybe(v)) v.save(); else v.save()}
export function restOnly(v:NumberArg|Rest|Other){if(rest(v)) v.save(); else v.save()}
declare function pair(v:unknown):v is Pair
export function fromRest(v:Rest|Empty|Other){if(empty(v)) v.save(); else v.save()}
export function twoOptional(v:OptionalPair|Pair|Other){if(pair(v)) v.save(); else v.save()}
export function loose(v:Option|Both|Other){if(both(v)) v.save(); else v.save()}
export function multiple(v:Empty|Some|Other){if(some(v)) v.save(); else v.save()}`,
    },
    36,
  ));

test('erases generic overloads and separates rest elements from optional inputs', (t) =>
  checkMethodCalls(
    t,
    {
      'lib.ts': `export class GArg { marker<T>(x:T):number;marker(x:string):string;marker(...args:any[]):any{throw 1} save(){} }
export class Rest { marker(...args:number[]):number;marker(x:number):number;marker(...args:any[]):any{throw 1} save(){} }
export class Restpair { marker(...x:number[]):number;marker(...x:string[]):string;marker(...args:any[]):any{throw 1} save(){} }
export class Two { marker(x:number):number;marker(x:string):string;marker(...args:any[]):any{throw 1} save(){} }
export class Neverarg { marker(x:never):number;marker():boolean;marker(...args:any[]):any{throw 1} save(){} }
export class GBody { marker<T>(x:T):T;marker(x:string):string;marker(...args:any[]):any{throw 1} save(){} }
export class Restunk { marker(...x:unknown[]):number;marker():boolean;marker(...args:any[]):any{throw 1} save(){} }
export class Restany { marker(...x:any[]):any;marker():unknown;marker(...args:any[]):any{throw 1} save(){} }
export class Dual { marker():number;marker():boolean;marker():unknown{return 1;} save(){} }
export class Noreq { marker(x?:number):number;marker(x?:boolean):boolean;marker(...args:any[]):any{throw 1} save(){} }`,
      'app.ts': `import { GArg,Rest,Restpair,Two,Neverarg,GBody,Restunk,Restany,Dual,Noreq } from './lib.js'
class Other { readonly other=0; save(){} }
class Optany { marker(s?:any):string;marker(x?:any):number;marker(...args:any[]):any{throw 1} save(){} }
class PairAlways { marker(x:number|string):number;marker(x:string):string;marker(...args:any[]):any{throw 1} save(){} }
class Univ { marker(s?:string|number):string;marker(s:string):number;marker(...args:any[]):any{throw 1} save(){} }
class Any { marker():any{return 1;} save(){} }
declare function isGArg(v:unknown):v is GArg
declare function isRest(v:unknown):v is Rest
declare function isRestpair(v:unknown):v is Restpair
declare function isTwo(v:unknown):v is Two
declare function isNeverarg(v:unknown):v is Neverarg
declare function isGBody(v:unknown):v is GBody
declare function isRestunk(v:unknown):v is Restunk
declare function isRestany(v:unknown):v is Restany
declare function isDual(v:unknown):v is Dual
declare function isNoreq(v:unknown):v is Noreq
export function optanyAsGArg(v:Optany|GArg|Other){ if(isGArg(v)) v.save(); else v.save() }
export function pairAlwaysAsGArg(v:PairAlways|GArg|Other){ if(isGArg(v)) v.save(); else v.save() }
export function pairAlwaysAsRest(v:PairAlways|Rest|Other){ if(isRest(v)) v.save(); else v.save() }
export function pairAlwaysAsRestpair(v:PairAlways|Restpair|Other){ if(isRestpair(v)) v.save(); else v.save() }
export function twoAsGArg(v:Two|GArg|Other){ if(isGArg(v)) v.save(); else v.save() }
export function univAsGArg(v:Univ|GArg|Other){ if(isGArg(v)) v.save(); else v.save() }
export function gArgAsTwo(v:GArg|Two|Other){ if(isTwo(v)) v.save(); else v.save() }
export function gBodyAsNeverarg(v:GBody|Neverarg|Other){ if(isNeverarg(v)) v.save(); else v.save() }
export function neverargAsGBody(v:Neverarg|GBody|Other){ if(isGBody(v)) v.save(); else v.save() }
export function gBodyAsTwo(v:GBody|Two|Other){ if(isTwo(v)) v.save(); else v.save() }
export function twoAsGBody(v:Two|GBody|Other){ if(isGBody(v)) v.save(); else v.save() }
export function restanyAsRestunk(v:Restany|Restunk|Other){ if(isRestunk(v)) v.save(); else v.save() }
export function restunkAsRestany(v:Restunk|Restany|Other){ if(isRestany(v)) v.save(); else v.save() }
export function neverargAsDual(v:Neverarg|Dual|Other){ if(isDual(v)) v.save(); else v.save() }
export function dualAsNeverarg(v:Dual|Neverarg|Other){ if(isNeverarg(v)) v.save(); else v.save() }
export function anyAsRestany(v:Any|Restany|Other){ if(isRestany(v)) v.save(); else v.save() }
export function neverargAsNoreq(v:Neverarg|Noreq|Other){ if(isNoreq(v)) v.save(); else v.save() }`,
    },
    51,
  ));

test('checks the rest element type separately from argument omission', (t) =>
  checkMethodCalls(
    t,
    {
      'lib.ts': `export class Numbers { marker(...x:number[]):number{throw 1} save(){} }
export class Strings { marker(...x:string[]):number{throw 1} save(){} }
export class Mixed { marker(x:number|string):number{throw 1} save(){} }
export class Single { marker(x:number):number{throw 1} save(){} }
export class MayNever { marker(x?:never):number{throw 1} save(){} }
export class Both { marker(n:number,s:string):number{throw 1} save(){} }
export class HeadRest { marker(n:number,...xs:string[]):number{throw 1} save(){} }
export class Prefix { marker(n:number,s?:string):number{throw 1} save(){} }
export class ArrayRest { marker(...x:(string[])[]):number{throw 1} save(){} }
export class EitherRest { marker(...x:(number|string)[]):number{throw 1} save(){} }
export class Pair { marker(...x:[number,string]):number{throw 1} save(){} }
export class Nullable { marker(x:number|null):number{throw 1} save(){} }
export class Absent { marker(...x:(number|undefined)[]):number{throw 1} save(){} }`,
      'app.ts': `import { Numbers,Strings,Mixed,Single,MayNever,Both,HeadRest,Prefix,ArrayRest,EitherRest,Pair,Nullable,Absent } from './lib.js'
class Other { readonly other=0; save(){} }
class Optional { marker(x?:number):number{throw 1} save(){} }
class Never { marker(x:never):number{throw 1} save(){} }
class Unknowns { marker(...x:unknown[]):number{throw 1} save(){} }
class Nulls { marker(...x:(number|null)[]):number{throw 1} save(){} }
class Empty { marker():number{throw 1} save(){} }
class AnyRest { marker(...x:any[]):number{throw 1} save(){} }
class Defined { marker(x:number|undefined):number{throw 1} save(){} }
declare function isNumbers(v:unknown):v is Numbers
declare function isStrings(v:unknown):v is Strings
declare function isMixed(v:unknown):v is Mixed
declare function isSingle(v:unknown):v is Single
declare function isMayNever(v:unknown):v is MayNever
declare function isBoth(v:unknown):v is Both
declare function isHeadRest(v:unknown):v is HeadRest
declare function isPrefix(v:unknown):v is Prefix
declare function isArrayRest(v:unknown):v is ArrayRest
declare function isEitherRest(v:unknown):v is EitherRest
declare function isPair(v:unknown):v is Pair
declare function isNullable(v:unknown):v is Nullable
declare function isAbsent(v:unknown):v is Absent
export function fromMixedToNumbers(v:Mixed|Numbers|Other){ if(isNumbers(v)) v.save(); else v.save() }
export function fromMixedToStrings(v:Mixed|Strings|Other){ if(isStrings(v)) v.save(); else v.save() }
export function fromNullableToNumbers(v:Nullable|Numbers|Other){ if(isNumbers(v)) v.save(); else v.save() }
export function fromNumbersToMixed(v:Numbers|Mixed|Other){ if(isMixed(v)) v.save(); else v.save() }
export function fromOptionalToNumbers(v:Optional|Numbers|Other){ if(isNumbers(v)) v.save(); else v.save() }
export function fromNeverToSingle(v:Never|Single|Other){ if(isSingle(v)) v.save(); else v.save() }
export function fromMayNeverToSingle(v:MayNever|Single|Other){ if(isSingle(v)) v.save(); else v.save() }
export function fromSingleToMayNever(v:Single|MayNever|Other){ if(isMayNever(v)) v.save(); else v.save() }
export function fromHeadRestToBoth(v:HeadRest|Both|Other){ if(isBoth(v)) v.save(); else v.save() }
export function fromBothToHeadRest(v:Both|HeadRest|Other){ if(isHeadRest(v)) v.save(); else v.save() }
export function fromEmptyToHeadRest(v:Empty|HeadRest|Other){ if(isHeadRest(v)) v.save(); else v.save() }
export function fromHeadRestToPrefix(v:HeadRest|Prefix|Other){ if(isPrefix(v)) v.save(); else v.save() }
export function fromEmptyToArrayRest(v:Empty|ArrayRest|Other){ if(isArrayRest(v)) v.save(); else v.save() }
export function fromUnknownsToArrayRest(v:Unknowns|ArrayRest|Other){ if(isArrayRest(v)) v.save(); else v.save() }
export function fromAnyRestToEitherRest(v:AnyRest|EitherRest|Other){ if(isEitherRest(v)) v.save(); else v.save() }
export function fromEitherRestToPair(v:EitherRest|Pair|Other){ if(isPair(v)) v.save(); else v.save() }
export function fromNullsToNullable(v:Nulls|Nullable|Other){ if(isNullable(v)) v.save(); else v.save() }
export function fromDefinedToAbsent(v:Defined|Absent|Other){ if(isAbsent(v)) v.save(); else v.save() }`,
    },
    54,
  ));
