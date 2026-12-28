import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compilerReport } from '../../compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const file of ['app.js', 'app.ts']) {
  test('orders local receiver and method writes independently in ' + file, async () => {
    const library = `export class User { save() {return 1} }
export function replacement() {return 2}
export function next() {return 3}`;
    const caller = 'Function:' + file + ':';
    const method = ' -> Method:user.js:User.save#0';
    await assertCachedCalls(
      {
        'user.js': library,
        'decoy.js': library,
        [file]: `import {User, replacement, next} from './user.js';
export function ordered() {
  const x = new User();
  const first = x.save;
  x.save = replacement;
  const kept = x.save;
  x.save = next;
  return first()+kept()+x.save();
}
export function reset() {
  let x = new User();
  x.save = replacement;
  x = new User();
  return x.save();
}
export function shadow() {
  const x = new User();
  { const x = new User(); x.save = next; }
  return x.save();
}
export function early() {
  const x = new User();
  const prior = x.save;
  const result = prior();
  x.save = replacement;
  return result;
}`,
      },
      [
        ...['ordered', 'reset', 'shadow', 'early'].map(
          (name) => caller + name + ' -> Class:user.js:User',
        ),
        caller + 'ordered' + method,
        caller + 'ordered' + method,
        caller + 'ordered' + method,
        caller + 'ordered -> Function:user.js:replacement',
        caller + 'ordered -> Function:user.js:next',
        caller + 'reset' + method,
        caller + 'shadow' + method,
        caller + 'early' + method,
      ],
      ({ graph }) => {
        const sites = Array.from(graph.iterRelationshipsByType('CALLS'))
          .filter((edge) => edge.targetId.startsWith('Function:'))
          .map((edge) => [
            edge.targetId,
            edge.id.slice(edge.id.lastIndexOf(edge.targetId) + edge.targetId.length),
          ])
          .sort();
        assert.deepEqual(sites, [
          ['Function:user.js:next', ':8:24:8:32'],
          ['Function:user.js:replacement', ':8:17:8:23'],
        ]);
      },
    );
  });
}

test('field assignments preserve the callable at each read and check the declared arguments', async () => {
  await assertCachedCalls(
    {
      'service.ts': `export class Item { save(){} }
export class Store {
  optional?: (key: string) => Item[] = () => [];
  plain: (key: string) => Item[] = () => [];
  ready?: () => Item[] = () => [];
}
export class Peer {
  optional: (key: string) => Item[] = () => [];
  number: (key: number) => Item[] = () => [];
  send: (key: string) => Item[] = () => [];
  ready: () => Item[] = () => [];
}`,
      'app.ts': `import {Store, Peer} from './service.js';
class Decoy {save(){}}
export function assigned(s:Store){s.optional=s.plain;return s.optional('a')[0].save()}
export function sameName(s:Store,p:Peer){s.optional=p.optional;return s.optional('a')[0].save()}
export function before(s:Store){const read=s.optional;s.optional=s.plain;return read?.('a')}
export function change(s:Store,p:Peer){s.optional=s.plain;s.optional=p.send;return s.optional('a')[0].save()}
export function after(s:Store,p:Peer){s.optional=s.plain;const read=s.optional;s.optional=p.send;return read('a')}
export function zero(s:Store,p:Peer){s.ready=p.ready;return s.ready()[0].save()}
export function shadow(s:Store,p:Peer){s.optional=s.plain;{const s=p;return s.optional('a')}}
export function reset(s:Store){s.optional=s.plain;s=new Store();return s.optional?.('a')[0].save()}
export function clear(s:Store){s.optional=s.plain;delete s.optional;return s.optional?.('a')[0].save()}
export function anonymous(s:Store){s.optional=()=>[];return s.optional('a')}
export function wrong(s:Store){s.optional=s.plain;return s.optional(1)[0].save()}
export function missing(s:Store,p:Peer){s.optional=p.send;return s.optional()[0].save()}
export function extra(s:Store,p:Peer){s.ready=p.ready;return s.ready('a')[0].save()}
export function ignores(s:Store,p:Peer){s.optional=p.ready;return s.optional('a')[0].save()}
export function incompatible(s:Store,p:Peer){s.optional=p.number;return s.optional?.('a')[0].save()}
export function earlier(s:Store,p:Peer,flag:boolean){
  s.optional=s.plain;
  const result=s.optional('a')[0].save();
  if(flag) s.optional=p.send;
  return result;
}
export function ambiguous(s:Store,p:Peer,flag:boolean){
  s.optional=s.plain;
  if(flag) s.optional=p.send;
  return s.optional('a')[0].save();
}
export function grouped(s:Store){s.optional=(()=>[]);const read=s.optional;return read('a')}
export function opaque(s:Store, fn=(key:string)=>[]){s.optional=fn;return s.optional('a')}
export function choice(s:Store,p:Peer,flag:boolean){
  s.optional=flag?s.plain:p.send;
  return s.optional('a');
}`,
    },
    [
      'Function:app.ts:assigned -> Method:service.ts:Store.plain',
      'Function:app.ts:assigned -> Method:service.ts:Item.save#0',
      'Function:app.ts:sameName -> Method:service.ts:Peer.optional',
      'Function:app.ts:sameName -> Method:service.ts:Item.save#0',
      'Function:app.ts:before -> Method:service.ts:Store.optional',
      'Function:app.ts:change -> Method:service.ts:Peer.send',
      'Function:app.ts:change -> Method:service.ts:Item.save#0',
      'Function:app.ts:after -> Method:service.ts:Store.plain',
      'Function:app.ts:zero -> Method:service.ts:Peer.ready',
      'Function:app.ts:zero -> Method:service.ts:Item.save#0',
      'Function:app.ts:shadow -> Method:service.ts:Peer.optional',
      'Function:app.ts:reset -> Method:service.ts:Store.optional',
      'Function:app.ts:reset -> Method:service.ts:Item.save#0',
      'Function:app.ts:reset -> Class:service.ts:Store',
      'Function:app.ts:ignores -> Method:service.ts:Peer.ready',
      'Function:app.ts:ignores -> Method:service.ts:Item.save#0',
      'Function:app.ts:earlier -> Method:service.ts:Store.plain',
      'Function:app.ts:earlier -> Method:service.ts:Item.save#0',
      'Function:app.ts:choice -> Method:service.ts:Store.plain',
      'Function:app.ts:choice -> Method:service.ts:Peer.send',
    ],
    ({ repoPath, graph, usedWorkerPool }) => {
      for (const edge of graph.iterRelationshipsByType('CALLS')) {
        if (edge.sourceId === 'Function:app.ts:choice')
          assert.equal(edge.reason, 'callable-value-flow');
      }
      if (!usedWorkerPool) return;
      const { CALLS } = compilerReport(repoPath, [
        'app.ts:11:77 TS2349',
        'app.ts:13:68 TS2345',
        'app.ts:14:67 TS2554',
        'app.ts:15:69 TS2554',
        'app.ts:17:45 TS2322',
      ]);
      // The compiler checks Store.optional's signature. The assignment
      // supplies the callable Store.plain at that same invocation.
      assert.equal(CALLS.sites.find((site) => site.end === '3:75')?.target, 'service.ts#3:39');
    },
  );
});

test('a property registration cannot restore a rejected named callback', async () => {
  await assertCachedCalls(
    {
      'service.ts': `export class Item { save(){} }
export class Other { save(){} }
export class Store {
  optional?: (key: string) => Item[] = () => [];
  plain: (key: string) => Item[] = () => [];
  other: (key: string) => Item[] = () => [];
  ready?: () => Item[] = () => [];
}
export class Peer {
  optional: (key: string) => Item[] = () => [];
  send: (key: string) => Item[] = () => [];
  ready: () => Item[] = () => [];
}
export function imported(key:string): Item[] { return [] }
export function invalid(key:number): Item[] { return [] }
export function missing(): Item[] { return [] }`,
      'app.ts': `import { Store, Item, Other, Peer, imported, invalid, missing } from './service.js';
class Decoy { save(){} }
export function named(key:string): Item[] { return [] }
export function wrong(key:number): Item[] { return [] }
export function direct(s:Store){s.optional=named;return s.optional('a')[0].save()}
export function remote(s:Store){s.optional=imported;return s.optional('a')[0].save()}
export function noArgs(s:Store){s.optional=missing;return s.optional('a')[0].save()}
export function bad(s:Store){s.optional=wrong;return s.optional('a')[0].save()}
export function badGuard(s:Store){s.optional=wrong;return s.optional?.('a')[0].save()}
export function badRemote(s:Store){s.optional=invalid;return s.optional?.('a')[0].save()}
export function badArity(s:Store){s.ready=named;return s.ready?.()[0].save()}
export function missingArg(s:Store){s.optional=named;return s.optional()[0].save()}
export function wrongArg(s:Store){s.optional=named;return s.optional(1)[0].save()}
export function extraArg(s:Store){s.optional=named;return s.optional('a','b')[0].save()}`,
    },
    [
      'Function:app.ts:direct -> Function:app.ts:named',
      'Function:app.ts:direct -> Method:service.ts:Item.save#0',
      'Function:app.ts:remote -> Function:service.ts:imported',
      'Function:app.ts:remote -> Method:service.ts:Item.save#0',
      'Function:app.ts:noArgs -> Function:service.ts:missing',
      'Function:app.ts:noArgs -> Method:service.ts:Item.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { CALLS } = compilerReport(repoPath, [
        'app.ts:8:29 TS2322',
        'app.ts:8:53 TS2722',
        'app.ts:9:34 TS2322',
        'app.ts:10:35 TS2322',
        'app.ts:11:34 TS2322',
        'app.ts:12:62 TS2554',
        'app.ts:13:69 TS2345',
        'app.ts:14:73 TS2554',
      ]);
      assert.equal(CALLS.sites.find((site) => site.end === '5:71')?.target, 'service.ts#4:39');
    },
  );
});
