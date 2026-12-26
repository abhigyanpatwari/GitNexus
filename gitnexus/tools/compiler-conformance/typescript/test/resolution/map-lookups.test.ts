import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

test('a saved map lookup keeps the declared value even when imported and shadowed', async () => {
  const real = 'Method:lib.ts:Service.run#0';
  await assertCachedCalls(
    {
      'lib.ts': `class Service { run(){return 1} }
export type Private = Map<string, Service>;
export type Reverse<V, K> = ReadonlyMap<K, V>;
export class Bag { values!: Private }`,
      'use.ts': `import type { Private, Reverse, Bag } from './lib.js';
class Service { run(){return 2} }
export function saved(m:Private){const x=m.get("id");return x?.run()}
export function field(bag:Bag){return bag.values.get("id")?.run()}
export function inverted(m:Reverse<Service,string>){return m["get"]("id")?.run()}
export function shadow(m:Private){class Service{run(){return false}};return m.get("id")?.run()}
export function local(m:Map<number, Service>){return m.get(2)?.run()}
export function unknown(m:any){return m.get("id")?.run()}
export function typeParameter<Service>(m:Map<number,Service>){return (m.get(1) as any)?.run()}
export function mixed(m:Map<number,Service | Other>){return m.get(1)?.run()}
class Other {run(){return 3}}
export function mismatch(m:Map<number,Service>){return m.get("id")?.run()}
export function noKey(m:Map<number,Service>){return m.get()?.run()}
export function spread(m:Map<number,Service>,keys:number[]){return m.get(...keys)?.run()}`,
    },
    [
      ...['saved', 'field', 'shadow'].map((name) => 'Function:use.ts:' + name + ' -> ' + real),
      ...['inverted', 'local'].map(
        (name) => 'Function:use.ts:' + name + ' -> Method:use.ts:Service.run#0',
      ),
    ],
  );
});

test('an imported class named Map owns its method and may return an unrelated type', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Wrong {run(){}}
export class Result {run(){}}
export class Map<K,V> { get(key:K):Result {return new Result()} }`,
      'use.ts': `import {Map,Wrong} from './lib.js';
export function named(m:Map<string,Wrong>){return m.get("key").run()}
export function saved(m:Map<string,Wrong>){const x=m.get("key");return x.run()}`,
    },
    [
      'Method:lib.ts:Map.get#1 -> Class:lib.ts:Result',
      ...['named', 'saved'].flatMap((name) => [
        'Function:use.ts:' + name + ' -> Method:lib.ts:Map.get#1',
        'Function:use.ts:' + name + ' -> Method:lib.ts:Result.run#0',
      ]),
    ],
  );
});

test('map keys use the call argument binding and the exact tuple arity on replay', async () => {
  await assertCachedCalls(
    {
      'lookup.ts': `class Entry {read(){return true}}
export function known(m:Map<string,Entry>,keys:[string]){return m.get(...keys)?.read()}
export function literal(m:Map<string,Entry>){return m.get(...["key"] as const)?.read()}
export function saved(m:Map<number,Entry>){const v=m.get(...[2] as const);return v?.read()}
export function valid(m:Map<string,Entry>,id:string){return m.get(id)?.read()}
export function wrong(m:Map<string,Entry>,keys:[number]){return m.get(...keys)?.read()}
export function mismatch(m:Map<string,Entry>,id:number){return m.get(id)?.read()}
export function hole(m:Map<string,Entry>){return m.get(...[,] as const)?.read()}
export function extra(m:Map<string,Entry>){return m.get(...["x",true] as const)?.read()}
export function empty(m:Map<string,Entry>){return m.get(...[] as const)?.read()}
export function optional(m:Map<string,Entry>,keys:readonly [string?]){return m.get(...keys)?.read()}`,
    },
    ['known', 'literal', 'saved', 'valid'].map(
      (name) => 'Function:lookup.ts:' + name + ' -> Method:lookup.ts:Entry.read#0',
    ),
  );
});
