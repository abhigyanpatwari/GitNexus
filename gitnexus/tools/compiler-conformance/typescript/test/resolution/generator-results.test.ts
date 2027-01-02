import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { javascriptReport } from '../../../javascript/compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { writeFixtureRepo } from '../../../support/fixtures.js';
import { compareProject } from '../../check.mjs';
import { compilerReport } from '../../compiler-report.mjs';

it('rejects a recovered generator signature when the first step lacks a required argument', async () => {
  await assertCachedCalls(
    {
      'producer.ts': `class Entry { save() {} }
export function* needs(id:number) { yield new Entry(); }`,
      'app.ts': `import { needs } from './producer.js';
export function invalid() { needs().next().value?.save(); }`,
    },
    ['Function:producer.ts:needs -> Class:producer.ts:Entry'],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { CALLS } = compilerReport(repoPath, ['app.ts:2:28 TS2554']);
      assert.deepEqual(
        CALLS.sites
          .filter(({ file }) => file === 'app.ts')
          .map(({ start, end, target }) => [start, end, target]),
        [
          ['2:28', '2:56', 'producer.ts#1:14'],
          ['2:28', '2:35', 'producer.ts#2:7'],
        ],
      );
    },
  );
});

async function compareGeneratorCalls(t: TestContext, files: Record<string, string>) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-generator-result-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const compilerOptions = {
    allowJs: true,
    checkJs: true,
    strict: true,
    noEmit: true,
    target: 'ES2022',
    module: 'ESNext',
    types: [],
  };
  writeFixtureRepo(root, { ...files, 'tsconfig.json': JSON.stringify({ compilerOptions }) });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  return counts;
}

for (const ext of ['js', 'ts']) {
  const app = 'app.' + ext;
  const producer = 'producer.' + ext;
  const fn = 'Function:' + app + ':';
  const source = 'Function:' + producer + ':';
  const constructors = ['users', 'stream'].map(
    (name) => source + name + ' -> Class:' + producer + ':Entry',
  );
  const files = {
    [producer]: `class Entry { save() {} }
export function* users() { yield new Entry(); }
export async function* stream() { yield new Entry(); }`,
    [app]: `import { users as source, stream } from './producer.js';
class Entry { save() {} }
export function stored() { const list = source(); for (const item of list) item.save(); }
export async function savedAsync() { const list = stream(); for await (const item of list) item.save(); }
export async function adapted() { const list = source(); for await (const item of list) item.save(); }
export function shadowed() { const list = source(); { function* source() { yield new Entry(); } for (const item of list) item.save(); } }`,
  };

  it('preserves the generator declaration when iterating a saved result in ' + ext, async (t) => {
    const counts = await compareGeneratorCalls(t, files);
    assert.equal(counts.CALLS, 11);
    await assertCachedCalls(files, [
      ...constructors,
      fn + 'shadowed.source@5:54 -> Class:' + app + ':Entry',
      ...['stored', 'adapted', 'shadowed', 'savedAsync'].flatMap((name) => [
        fn + name + ' -> ' + source + (name === 'savedAsync' ? 'stream' : 'users'),
        fn + name + ' -> Method:' + producer + ':Entry.save#0',
      ]),
    ]);
  });

  it(
    'withholds a generator element after an escape, write or unknown shadow in ' + ext,
    async () => {
      const param = ext === 'ts' ? ':any' : '';
      const input = {
        [producer]: files[producer],
        [app]: `import { users as source } from './producer.js';
export function replaced(replace${param}) { const list = source(); list.next = replace; for (const x of list) x.save(); }
export function computed(k${param}, replace${param}) { const list=source(); list[k]=replace; for(const x of list)x.save(); }
export function copied(replace${param}) { const list = source(); const copy = list; copy[Symbol.iterator] = replace; for (const x of list) x.save(); }
export function escaped(change${param}) { const list = source(); change(list); for (const x of list) x.save(); }
export function bare() { const list = source; for (const x of list) x.save(); }
export function dynamic(source${param}) { const list = source(); for (const x of list) x.save(); }`,
      };
      await assertCachedCalls(
        input,
        [
          ...constructors,
          ...['replaced', 'computed', 'copied', 'escaped'].map(
            (name) => fn + name + ' -> ' + source + 'users',
          ),
        ],
        ({ graph }) => {
          assert.ok(
            [...graph.iterRelationshipsByType('CALLS')].every(
              (edge) => edge.targetId !== 'Method:' + producer + ':Entry.save#0',
            ),
          );
        },
      );
    },
  );
  it('resolves guarded and optional reads of the first generator value in ' + ext, async (t) => {
    const input = {
      [producer]: files[producer],
      [app]: `import { users as source, stream } from './producer.js';
class Entry { save() {} }
export function generated() { const result = source().next(); if (!result.done) result.value.save(); }
export async function generatedAsync() { const result = await stream().next(); if (!result.done) result.value.save(); }
export function immediate() { source().next().value?.save(); }
export async function immediateAsync() { (await stream().next()).value?.save(); }
export function guarded() { const step = source().next(); if (!step.done) { const n=1; step.value.save(); } }
export async function optional() { const step = await stream().next(); step.value?.save(); }
export function truthy() { const step = source().next(); if (step.value) step.value.save(); }
export function inverted() { const step = source().next(); if(step.done)return; step.value.save(); }
export function alternate() { const step = source().next(); if(step.done) return; else step.value.save(); }
export function indexed() { source()['next']()['value']?.save(); }
export function available() { const step=source().next(); if(step.value !== undefined) step.value.save(); }
export function running() { const step=source().next(); if(step.done === false) step.value.save(); }
export function masked() { const step = source().next(); { const source = () => 3; if (!step.done) step.value.save(); } }`,
    };
    const counts = await compareGeneratorCalls(t, input);
    assert.equal(counts.CALLS, 28);
    const reads = (from: string, names: string[]) =>
      names.flatMap((name) => [
        fn + name + ' -> ' + source + from,
        fn + name + ' -> Method:' + producer + ':Entry.save#0',
      ]);
    await assertCachedCalls(input, [
      ...constructors,
      ...reads('users', [
        'generated',
        'immediate',
        'guarded',
        'truthy',
        'inverted',
        'alternate',
        'indexed',
        'masked',
        'available',
        'running',
      ]),
      ...reads('stream', ['generatedAsync', 'immediateAsync', 'optional']),
    ]);
  });

  it('keeps unconsumed, replaced and completed iterator results opaque in ' + ext, async () => {
    const param = ext === 'ts' ? ':any' : '';
    const input = {
      [producer]: files[producer],
      [app]: `import { users as source, stream } from './producer.js';
class Entry { save() {} }
export function dynamic(source${param}) { source().next().value?.save(); }
export function modified(v${param}) { const step = source().next(); step.value = v; if(!step.done) step.value.save(); }
export function changed(v${param}) { const step = source().next(); const alias=step; alias.value = v; if(!step.done) step.value.save(); }
export function computed(k${param},v${param}) { const step=source().next(); step[k]=v; if(!step.done) step.value.save(); }
export function escaped(change${param}) { const step=source().next(); change(step); if(!step.done) step.value.save(); }
export function nested() { const step=source().next(); if(!step.done){ const step=source().next(); step.value.save(); } }
export function hidden(undefined${param}) { const step=source().next(); if(step.value !== undefined) step.value.save(); }
export function ending() { const step=source().next(); if(step.done === true) step.value?.save(); }
export function empty() { const step=source().next(); if(step.value === undefined) step.value?.save(); }
export function completed() { const step=source().next(); if(step.done) step.value?.save(); }
export function done() { const step = source().next(); if(step.done) step.value.save(); }
export function asyncResult() { stream().next().value?.save(); }
export function plain() { source().value?.save(); }
export function iterator() { source().next().save(); }
export function uncalled() { source.next().value?.save(); }
export function shadow(other${param}) { const step = source().next(); if(!step.done) {const step = other(); step.value.save();} }`,
    };
    const uses = [
      'modified',
      'changed',
      'done',
      'plain',
      'iterator',
      'shadow',
      'computed',
      'escaped',
      'nested',
      'completed',
      'hidden',
      'ending',
      'empty',
    ];
    await assertCachedCalls(
      input,
      [
        ...constructors,
        ...uses.map((name) => fn + name + ' -> ' + source + 'users'),
        fn + 'asyncResult -> ' + source + 'stream',
      ],
      ({ graph }) =>
        assert.equal(
          [...graph.iterRelationshipsByType('CALLS')].some((e) => e.targetId.endsWith('.save#0')),
          false,
        ),
    );
  });
  it('separates generated values, iterator objects and final returns in ' + ext, async (t) => {
    const model = 'model.' + ext;
    const input = {
      [model]: `export class Client { save() {} }`,
      [producer]: `import { Client } from './model.js';
class User { save() {} }
export function* imported() { yield new Client(); }
export function* repeated() { yield new User(); yield new User(); }
export function* complete() { yield new User(); return new User(); }
export const expr = function* () { yield new User(); };
export const exprAsync = async function* () { yield new User(); };
export async function* repeatedAsync() { yield new User(); yield new User(); }
export async function* importedAsync() { yield new Client(); }
export function* users() { yield new User(); }
export function* delegated() { yield* users(); }`,
      [app]: `import { imported, repeated, complete, expr, exprAsync, repeatedAsync, importedAsync, users, delegated } from './producer.js';
class User { save() {} }
class Client { save() {} }
export function external(){for(const x of imported()) x.save();}
export function savedExternal(){const xs=imported(); for(const x of xs)x.save();}
export function several(){for(const x of repeated()) x.save();}
export function ended(){for(const x of complete()) x.save();}
export function expression(){for(const x of expr()) x.save();}
export async function expressionAsync(){for await(const x of exprAsync()) x.save();}
export async function severalAsync(){for await(const x of repeatedAsync()) x.save();}
export async function externalAsync(){for await(const x of importedAsync()) x.save();}
export function optional(){imported().next().value?.save();}
export function nextComplete(){complete().next().value.save();}
export function guarded(){const t=repeated().next();if(!t.done)t.value.save();}
export function generatorExpr(){expr().next().value?.save();}
export function nested(){for(const x of delegated()) x.save();}
export function forwarded(){delegated().next().value?.save();}
export function sequence(){const it=users(); const r=it.next();if(!r.done)r.value.save();}
export async function sequenceAsync(){const it=importedAsync();const r=await it.next();if(!r.done)r.value.save();}`,
    };
    const counts = await compareGeneratorCalls(t, input);
    assert.equal(counts.CALLS, 44);
    const local = producer + ':User';
    const imported = model + ':Client';
    const reads = (name: string, owner: string, consumers: string[]) =>
      consumers.flatMap((c) => [
        fn + c + ' -> ' + source + name,
        fn + c + ' -> Method:' + owner + '.save#0',
      ]);
    await assertCachedCalls(input, [
      ...['users', 'repeated', 'complete', 'expr', 'exprAsync', 'repeatedAsync'].map(
        (name) => source + name + ' -> Class:' + local,
      ),
      ...['imported', 'importedAsync'].map((name) => source + name + ' -> Class:' + imported),
      source + 'delegated -> ' + source + 'users',
      ...reads('imported', imported, ['external', 'savedExternal', 'optional']),
      ...reads('importedAsync', imported, ['externalAsync', 'sequenceAsync']),
      ...reads('repeated', local, ['several', 'guarded']),
      ...reads('repeatedAsync', local, ['severalAsync']),
      ...reads('complete', local, ['ended', 'nextComplete']),
      ...reads('expr', local, ['expression', 'generatorExpr']),
      ...reads('exprAsync', local, ['expressionAsync']),
      ...reads('delegated', local, ['nested', 'forwarded']),
      ...reads('users', local, ['sequence']),
    ]);
  });
  it('rejects escaped, replaced and already advanced iterators in ' + ext, async () => {
    const param = ext === 'ts' ? ':any' : '';
    const input = {
      [producer]: files[producer],
      [app]: `import { users, stream } from './producer.js';
class Entry { save() {} }
export function called(){const it=users();it.next(); const r=it.next();if(!r.done) r.value.save();}
export function changed(replace${param}){const it=users();it.next=replace; it.next().value?.save();}
export function computed(k${param},v${param}){const it=users();it[k]=v; it.next().value?.save();}
export function copied(other${param}){const it=users(); const alias=it;alias.next=other; it.next().value?.save();}
export function escaped(change${param}){const it=users();change(it);it.next().value?.save();}
export function consumed(){const it=users();for(const x of it){};it.next().value?.save();}
export function wrong(){const it=stream(); it.next().value?.save();}
export function direct(){const it=users(); it.value?.save();}
export function bare(){const it=users; it.next().value?.save();}
export function shadow(change${param}){const it=users();{const it=change(); it.next().value?.save();}}
export function missing(){const it=users(); const r=it.next();if(r.done) r.value?.save();}`,
    };
    await assertCachedCalls(
      input,
      [
        ...constructors,
        ...[
          'called',
          'changed',
          'computed',
          'copied',
          'escaped',
          'consumed',
          'direct',
          'shadow',
          'missing',
        ].map((name) => fn + name + ' -> ' + source + 'users'),
        fn + 'wrong -> ' + source + 'stream',
      ],
      ({ graph }) => {
        assert.deepEqual(
          Array.from(graph.iterRelationshipsByType('ACCESSES'), (edge) => [
            edge.sourceId,
            edge.targetId,
          ]),
          [[fn + 'bare', source + 'users']],
        );
      },
    );
  });
  it('keeps generator mixtures and iterator objects separate in ' + ext, async () => {
    const model = 'model.' + ext;
    const input = {
      [model]: 'export class Client { save() {} }',
      [producer]: `import { Client } from './model.js';
class User { save() {} }
export function* mixed(){yield new User();yield new Client();}
export function* branch(){yield new User();if(true)yield new Client();}
export function* terminal(){yield new User();return new Client();}
export function* only(){return new User();}
export function* cycle(){yield* cycle();}
export function* imported(){yield new Client();}
export const expression=function*(){yield new User();};`,
      [app]: `import {mixed,branch,terminal,only,cycle,imported,expression} from './producer.js';
class Client { save() {} }
export function competing(){for(const item of mixed())item.save();}
export function conditional(){for(const item of branch())item.save();}
export function combined(){terminal().next().value.save();}
export function empty(){for(const item of only())item.save();}
export function recursive(){for(const item of cycle())item.save();}
export function direct(){imported().save();}
export function bare(){expression().save();}`,
    };
    await assertCachedCalls(
      input,
      [
        ...['mixed', 'branch', 'terminal', 'only', 'expression'].map(
          (name) => source + name + ' -> Class:' + producer + ':User',
        ),
        ...['mixed', 'branch', 'terminal', 'imported'].map(
          (name) => source + name + ' -> Class:' + model + ':Client',
        ),
        source + 'cycle -> ' + source + 'cycle',
        fn + 'competing -> ' + source + 'mixed',
        fn + 'conditional -> ' + source + 'branch',
        fn + 'combined -> ' + source + 'terminal',
        fn + 'empty -> ' + source + 'only',
        fn + 'recursive -> ' + source + 'cycle',
        fn + 'direct -> ' + source + 'imported',
        fn + 'bare -> ' + source + 'expression',
      ],
      ({ graph }) => {
        assert.equal(graph.getNode('Method:' + producer + ':User.save#0')?.properties.startLine, 1);
        assert.equal(graph.getNode('Method:' + model + ':Client.save#0')?.properties.startLine, 0);
        assert.equal(graph.getNode('Method:' + app + ':Client.save#0')?.properties.startLine, 1);
      },
    );
  });
  it(
    'uses the return arm only when an iterator result is known to be done in ' + ext,
    async (t) => {
      const input = {
        [producer]:
          ext === 'js'
            ? `class User { save() {} }
class Other { save() {} }
/** @returns {Generator<User,void,unknown>} */
export function* declared(){ yield new User(); }
/** @returns {AsyncGenerator<User,void,unknown>} */
export async function* stream(){ yield new User(); }
/** @returns {Generator<User,Other,unknown>} */
export function* mixed(){ yield new User(); return new Other(); }
/** @returns {Generator<User,User,unknown>} */
export function* uniform(){ yield new User(); return new User(); }`
            : `class User { save() {} }
class Other { save() {} }
export function* declared():Generator<User,void,unknown>{ yield new User(); }
export async function* stream():AsyncGenerator<User,void,unknown>{ yield new User(); }
export function* mixed():Generator<User,Other,unknown>{ yield new User(); return new Other(); }
export function* uniform():Generator<User,User,unknown>{ yield new User(); return new User(); }`,
        [app]: `import {declared,stream,mixed,uniform} from './producer.js';
class User { save() {} }
export function checked(){ const r=declared().next(); if(!r.done)r.value.save(); }
export function optional(){ declared().next().value?.save(); }
export async function asyncChecked(){const r=await stream().next(); if (!r.done) r.value.save(); }
export async function asyncOptional(){(await stream().next()).value?.save(); }
export function guarded(){const r=mixed().next(); if(!r.done)r.value.save();}
export function returned(){const r=mixed().next(); if(r.done)r.value.save();}
export function uniformNext(){uniform().next().value.save();}
export function loop(){for(const v of declared())v.save();}`,
      };
      const counts = await compareGeneratorCalls(t, input);
      assert.equal(counts.CALLS, 22);
      assert.equal(counts.USES, 6);
      const reads = (from: string, targets: string[]) =>
        targets.flatMap((name) => [
          fn + name + ' -> ' + source + from,
          fn +
            name +
            ' -> Method:' +
            producer +
            ':' +
            (name === 'returned' ? 'Other' : 'User') +
            '.save#0',
        ]);
      await assertCachedCalls(
        input,
        [
          ...['declared', 'stream', 'mixed', 'uniform'].map(
            (name) => source + name + ' -> Class:' + producer + ':User',
          ),
          source + 'mixed -> Class:' + producer + ':Other',
          ...reads('declared', ['checked', 'optional', 'loop']),
          ...reads('stream', ['asyncChecked', 'asyncOptional']),
          ...reads('mixed', ['guarded', 'returned']),
          ...reads('uniform', ['uniformNext']),
        ],
        ({ graph }) => {
          const uniform = Array.from(graph.iterRelationshipsByType('USES')).filter(
            (edge) => edge.sourceId === source + 'uniform',
          );
          const key = 'rel:USES:' + source + 'uniform->Class:' + producer + ':User:';
          const positions = ext === 'js' ? ['9:24:9:28', '9:29:9:33'] : ['6:37:6:41', '6:42:6:46'];
          assert.deepEqual(
            uniform.map((edge) => edge.id).sort(),
            positions.map((pos) => key + pos),
          );
        },
      );
    },
  );
  it('retains only proven iterator result owners in ' + ext, async (t) => {
    const mixed =
      ext === 'js'
        ? `/** @returns {Generator<User, Other, unknown>} */
export function* mix(){yield new User();return new Other();}
/** @returns {Generator<User, never, unknown>} */
export function* endless(){while(true)yield new User();}
/** @returns {Generator<never, User, unknown>} */
export function* empty(){return new User();}
/** @returns {Generator<undefined, User, unknown>} */
export function* reverse(){yield undefined;return new User();}`
        : `export function* mix():Generator<User, Other, unknown>{yield new User();return new Other();}
export function* endless():Generator<User, never, unknown>{while(true)yield new User();}
export function* empty():Generator<never, User, unknown>{return new User();}
export function* reverse():Generator<undefined, User, unknown>{yield undefined;return new User();}`;
    const input = {
      [producer]: `class User { save(){} }
class Other { save(){} }
${mixed}`,
      [app]: `import {mix,endless,empty,reverse} from './producer.js';
export function yes(){const s=mix().next(); if(s.done===true)s.value.save();}
export function no(){const s=mix().next(); if(s.done===false)s.value.save();}
export function notDone(){const s=mix().next(); if(s.done!==true)s.value.save();}
export function notYield(){const s=mix().next(); if(!s.done)return; s.value.save();}
export function running(){endless().next().value.save();}
export function finished(){empty().next().value.save();}
export function present(){reverse().next().value?.save();}`,
    };
    const counts = await compareGeneratorCalls(t, input);
    assert.equal(counts.CALLS, 19);
    const constructors = ['mix', 'endless', 'empty', 'reverse'].map(
      (name) => source + name + ' -> Class:' + producer + ':User',
    );
    constructors.push(source + 'mix -> Class:' + producer + ':Other');
    const owner = (caller: string, callee: string, target = 'User') => [
      fn + caller + ' -> ' + source + callee,
      fn + caller + ' -> Method:' + producer + ':' + target + '.save#0',
    ];
    await assertCachedCalls(input, [
      ...constructors,
      ...owner('yes', 'mix', 'Other'),
      ...owner('no', 'mix'),
      ...owner('notDone', 'mix'),
      ...owner('notYield', 'mix', 'Other'),
      ...owner('running', 'endless'),
      ...owner('finished', 'empty'),
      ...owner('present', 'reverse'),
    ]);
    // IteratorYieldResult.done is optional. Excluding false still admits undefined.
    await assertCachedCalls(
      {
        [producer]: input[producer],
        [app]: `import {mix} from './producer.js';
export function uncertain(){const s=mix().next(); if(s.done!==false)s.value.save();}
export function fallback(){const s=mix().next(); if(s.done===false)return; s.value.save();}`,
      },
      [
        ...constructors,
        fn + 'uncertain -> ' + source + 'mix',
        fn + 'fallback -> ' + source + 'mix',
      ],
    );
  });
  const reads = (from: string, owner: string, names: string[]) =>
    names.flatMap((name) => [
      fn + name + ' -> ' + source + from,
      fn + name + ' -> Method:' + owner + '.save#0',
    ]);
  it('distinguishes inferred yields from terminal values in ' + ext, async (t) => {
    const model = 'model.' + ext;
    const input = {
      [model]: 'export class Right { save(){} }',
      [producer]: `import {Right} from './model.js';
class Left {save(){}}
export function* seq(){yield new Left();return new Right();}
export function* all(){yield new Left();yield new Left();return new Right();}
export async function* stream(){yield new Left();return new Right();}
export function* same(){yield new Right();return new Right();}
export function* delegate(){yield* seq();}
export const expr=function*(){yield new Right();return new Left();};`,
      [app]: `import {seq,all,stream,same,delegate,expr} from './producer.js';
class Left {save(){}}
class Right {save(){}}
export function read(){const n=seq().next();if(n.done){n.value.save()}else{n.value.save()}}
export function byLoop(){for(const n of seq())n.save()}
export function repeated(){const n=all().next();if(!n.done)n.value.save();}
export function terminal(){const n=all().next();if(n.done)n.value.save();}
export function many(){for(const n of all())n.save();}
export async function run(){const n=await stream().next();if(!n.done)n.value.save();}
export async function done(){const n=await stream().next();if(n.done)n.value.save();}
export async function awaitLoop(){for await(const n of stream())n.save();}
export function forwarded(){const n=delegate().next();if(!n.done)n.value.save();}
export function exposed(){for(const n of delegate())n.save();}
export function expression(){const n=expr().next();if(!n.done)n.value.save();}
export function finished(){const n=expr().next();if(n.done)n.value.save();}
export function exprLoop(){for(const n of expr())n.save();}
export function unchanged(){same().next().value.save();}`,
    };
    const counts = await compareGeneratorCalls(t, input);
    assert.equal(counts.CALLS, 41);
    const left = producer + ':Left',
      right = model + ':Right';
    const constructed = (name: string, owner: string) => source + name + ' -> Class:' + owner;
    const declarations = [
      ...['seq', 'all', 'stream', 'expr'].flatMap((name) => [
        constructed(name, left),
        constructed(name, right),
      ]),
      constructed('same', right),
      source + 'delegate -> ' + source + 'seq',
    ];
    await assertCachedCalls(input, [
      ...declarations,
      ...reads('seq', left, ['read', 'byLoop']),
      fn + 'read -> Method:' + right + '.save#0',
      ...reads('all', left, ['repeated', 'many']),
      ...reads('all', right, ['terminal']),
      ...reads('stream', left, ['run', 'awaitLoop']),
      ...reads('stream', right, ['done']),
      ...reads('delegate', left, ['forwarded', 'exposed']),
      ...reads('expr', right, ['expression', 'exprLoop']),
      ...reads('expr', left, ['finished']),
      ...reads('same', right, ['unchanged']),
    ]);
    await assertCachedCalls(
      {
        ...input,
        [app]: `import {seq,delegate} from './producer.js';
export function unguarded(){seq().next().value?.save();}
export function delegated(){const s=delegate().next();if(s.done)s.value?.save();}`,
      },
      [
        ...declarations,
        fn + 'unguarded -> ' + source + 'seq',
        fn + 'delegated -> ' + source + 'delegate',
      ],
    );
  });
  it('follows saved generator functions at each immutable initializer in ' + ext, async (t) => {
    const input = {
      [producer]: `class Left{save(){}}
class Right{save(){}}
export function* seq(){yield new Left();return new Right();}
export function* same(){yield new Left();return new Left();}
export async function* stream(){yield new Right();}
${ext === 'js' ? '/** @returns {Generator<Left,Right,unknown>} */\n' : ''}export function* typed()${ext === 'ts' ? ':Generator<Left,Right,unknown>' : ''}{yield new Left();return new Right();}
export const copy=seq;`,
      [app]: `import {seq,same,stream,copy,typed} from './producer.js';
import * as api from './producer.js';
class Left{save(){}}
class Right{save(){}}
const original=seq;
export function alias(){const gen=seq;const n=gen().next();if(!n.done)n.value.save();}
export function returned(){const seq=same;const gen=original;const n=gen().next();if(n.done)n.value.save();}
export function loop(){const gen=seq;for(const n of gen())n.save();}
export function direct(){const gen=same;gen().next().value.save();}
export function saved(){const gen=same;const it=gen();const n=it.next();if(!n.done)n.value.save();}
export function shadow(){const seq=same;const gen=seq;const n=gen().next();if(n.done)n.value.save();}
export async function streaming(){const gen=stream;const n=await gen().next();if(!n.done)n.value.save();}
export function named(){const gen=api.copy;const n=gen().next();if(n.done)n.value.save();}
export function published(){const n=copy().next();if(!n.done)n.value.save();}
export function declared(){const gen=typed;const n=gen().next();if(n.done)n.value.save();}`,
    };
    const counts = await compareGeneratorCalls(t, input);
    assert.equal(counts.CALLS, 27);
    const left = producer + ':Left',
      right = producer + ':Right';
    const declarations = [
      ...['seq', 'same', 'typed'].map((name) => source + name + ' -> Class:' + left),
      ...['seq', 'stream', 'typed'].map((name) => source + name + ' -> Class:' + right),
    ];
    await assertCachedCalls(input, [
      ...declarations,
      ...reads('seq', left, ['alias', 'loop', 'published']),
      ...reads('seq', right, ['returned', 'named']),
      ...reads('same', left, ['direct', 'saved', 'shadow']),
      ...reads('stream', right, ['streaming']),
      ...reads('typed', right, ['declared']),
    ]);
    await assertCachedCalls(
      {
        [producer]:
          input[producer] +
          `\n${ext === 'js' ? '/** @type {any} */\n' : ''}export const erased${ext === 'ts' ? ':any' : ''}=typed;`,
        [app]: `import {seq,same,typed,erased} from './producer.js';
export function written(){
${ext === 'js' ? '/** @type {()=>any} */\n' : ''}const source${ext === 'ts' ? ':()=>any' : ''}=seq;const gen=source;const n=gen().next();if(n.done)n.value.save();}
export function external(){for(const n of erased())n.save();}
export function explicit(){
${ext === 'js' ? '/** @type {any} */\n' : ''}const gen${ext === 'ts' ? ':any' : ''}=typed;for(const n of gen())n.save();}
export function untyped(){
${ext === 'js' ? '/** @type {any} */\n' : ''}const source${ext === 'ts' ? ':any' : ''}=seq;const gen=source;const n=gen().next();if(n.done)n.value.save();}
${ext === 'js' ? '/** @param {boolean} flag */\n' : ''}export function changed(flag${ext === 'ts' ? ':boolean' : ''}){let gen=same;if(flag)gen=seq;const n=gen().next();if(n.done)n.value.save();}
${ext === 'js' ? '/** @param {any} seq */\n' : ''}export function hidden(seq${ext === 'ts' ? ':any' : ''}){const gen=seq;const n=gen().next();if(!n.done)n.value.save();}`,
      },
      [
        ...declarations,
        ...['written', 'untyped', 'changed'].map((name) => fn + name + ' -> ' + source + 'seq'),
        fn + 'changed -> ' + source + 'same',
        ...['external', 'explicit'].map((name) => fn + name + ' -> ' + source + 'typed'),
      ],
    );
  });

  it('keeps the producer return through a matching typeof copy in ' + ext, async (t) => {
    const query = (target: string, signature = target) =>
      ext === 'js'
        ? `/** @type {typeof\t ${signature}} */\nconst gen=${target};`
        : `const gen:typeof ${signature}=${target};`;
    const saved =
      ext === 'js'
        ? '/** @type {typeof typed} */\nexport const saved=typed;'
        : 'export const saved:typeof typed=typed;';
    const input = {
      [producer]: `class Left{save(){}}
class Right{save(){}}
export function* seq(){yield new Left();return new Right();}
export function* other(){yield new Right();return new Left();}
${ext === 'js' ? '/** @returns {Generator<Left,Right,unknown>} */\n' : ''}export function* typed()${ext === 'ts' ? ':Generator<Left,Right,unknown>' : ''}{yield new Left();return new Right();}
${saved}`,
      [app]: `import {seq,typed,saved} from './producer.js';
import * as api from './producer.js';
class Left{save(){}}
class Right{save(){}}
export function local(){
${query('seq')}const copy=gen;const n=copy().next();if(!n.done)n.value.save();}
export function namespaced(){
${query('api.seq', 'api . seq')}const n=gen().next();if(n.done)n.value.save();}
export function annotated(){
${query('typed')}const n=gen().next();if(n.done)n.value.save();}
export function published(){const n=saved().next();if(n.done)n.value.save();}
export function loop(){
${query('typed')}for(const n of gen())n.save();}
export function external(){for(const n of saved())n.save();}`,
    };
    const counts = await compareGeneratorCalls(t, input);
    assert.equal(counts.CALLS, 18);
    const left = producer + ':Left',
      right = producer + ':Right';
    const declarations = ['seq', 'typed', 'other'].flatMap((name) =>
      [left, right].map((owner) => source + name + ' -> Class:' + owner),
    );
    await assertCachedCalls(input, [
      ...declarations,
      ...reads('seq', left, ['local']),
      ...reads('seq', right, ['namespaced']),
      ...reads('typed', right, ['annotated', 'published']),
      ...reads('typed', left, ['loop', 'external']),
    ]);
    await assertCachedCalls(
      {
        [producer]: input[producer],
        [app]: `import {seq,other} from './producer.js';
export function mismatch(){
${query('other', 'seq')}const n=gen().next();if(n.done)n.value.save();}`,
      },
      [...declarations, fn + 'mismatch -> ' + source + 'other'],
    );
  });
}

for (const shape of ['Iterator', 'AsyncIterator', 'IteratorObject', 'AsyncIteratorObject']) {
  it('distinguishes yield and return in an explicit ' + shape, async (t) => {
    const async = shape.startsWith('Async');
    const prefix = async ? 'async ' : '';
    const step = (async ? 'await ' : '') + 'seq().next()';
    const files = {
      'producer.ts': `class Left { save(){} }
class Right { save(){} }
export ${prefix}function* seq():${shape}<Left,Right,unknown> { yield new Left(); return new Right() }`,
      'app.ts': `import { seq } from './producer.js';
export ${prefix}function read(){const s=${step}; if (true === s.done) {s.value.save()}else{s.value.save()}}
export ${prefix}function use(){const s=${step}; if (false === s.done)s.value.save()}`,
    };
    const counts = await compareGeneratorCalls(t, files);
    assert.equal(counts.CALLS, 7);
    await assertCachedCalls(files, [
      'Function:producer.ts:seq -> Class:producer.ts:Left',
      'Function:producer.ts:seq -> Class:producer.ts:Right',
      'Function:app.ts:read -> Function:producer.ts:seq',
      'Function:app.ts:read -> Method:producer.ts:Right.save#0',
      'Function:app.ts:read -> Method:producer.ts:Left.save#0',
      'Function:app.ts:use -> Function:producer.ts:seq',
      'Function:app.ts:use -> Method:producer.ts:Left.save#0',
    ]);
  });
}

it('keeps a user Iterator independent of the built-in result type', async (t) => {
  const files = {
    'app.ts': `class Decoy { toFixed() {} }
class Iterator<A, B> { next() { return { done: true, value: 1 }; } }
function source(): Iterator<Decoy,Decoy> { return new Iterator(); }
export function use() { const s = source().next(); if (s.done) s.value.toFixed(); }`,
  };
  const counts = await compareGeneratorCalls(t, files);
  assert.equal(counts.CALLS, 3);
  await assertCachedCalls(files, [
    'Function:app.ts:source -> Class:app.ts:Iterator',
    'Function:app.ts:use -> Function:app.ts:source',
    'Function:app.ts:use -> Method:app.ts:Iterator.next#0',
  ]);
});

it('checks each nullish guard against the actual iterator arm', async (t) => {
  const files = {
    'app.ts': `class Item { save(){} }
function* a():Generator<null, Item> { yield null; return new Item() }
function* b():Generator<Item, undefined> { yield new Item() }
export function exact(){const s=a().next();if(null!==s.value)s.value.save()}
export function defined(){const s=b().next();if(undefined===s.value)return;s.value.save()}
export function loose(){const s=a().next();if(s.value!=null)s.value.save()}
export function looseOther(){const s=b().next();if(s.value!=undefined)s.value.save()}
export function grouped(){const s=b().next();if(!(s.done))s.value.save()}`,
  };
  const counts = await compareGeneratorCalls(t, files);
  assert.equal(counts.CALLS, 12);
  const constructors = ['a', 'b'].map(
    (name) => 'Function:app.ts:' + name + ' -> Class:app.ts:Item',
  );
  await assertCachedCalls(files, [
    ...constructors,
    ...['exact', 'defined', 'loose', 'looseOther', 'grouped'].flatMap((name, i) => [
      'Function:app.ts:' + name + ' -> Function:app.ts:' + ([0, 2].includes(i) ? 'a' : 'b'),
      'Function:app.ts:' + name + ' -> Method:app.ts:Item.save#0',
    ]),
  ]);
});

const documentedCursor = `class Entry { save() {} }
class Step { done=false; value=new Entry(); }
export class Cursor {
  /** @returns {Step} */
  next(){return new Step();}
}
/** @returns {Cursor} */
export function seq(){return new Cursor();}`;
const cursorOwners = [
  'Class:producer.js:Step -> Class:producer.js:Entry',
  'Function:producer.js:seq -> Class:producer.js:Cursor',
  'Method:producer.js:Cursor.next#0 -> Class:producer.js:Step',
];

it('retains the declared result of next on a fresh JavaScript call receiver', async (t) => {
  const files = {
    'producer.js': documentedCursor,
    'app.js': `import {seq} from './producer.js';
class Entry { save() {} }
class Step {}
class Cursor { next(){} }
export function guarded(){const n=seq().next();if(!n.done)n.value.save();}
export function early(){const n=seq().next();if(n.done)return;n.value.save();}
export function shadow(){const n=seq().next();{const seq=0;n.value.save();}}
export function grouped(){const n=(seq()).next();n.value.save();}
export function checked(){const n=seq()?.next();if(n)n.value.save();}`,
  };
  assert.equal((await compareGeneratorCalls(t, files)).CALLS, 18);
  await assertCachedCalls(files, [
    ...cursorOwners,
    ...['guarded', 'early', 'shadow', 'grouped', 'checked'].flatMap((name) => [
      'Function:app.js:' + name + ' -> Function:producer.js:seq',
      'Function:app.js:' + name + ' -> Method:producer.js:Cursor.next#0',
      'Function:app.js:' + name + ' -> Method:producer.js:Entry.save#0',
    ]),
  ]);
});

it('discards the saved field owner after an escape, replacement or explicit erasure', async () => {
  await assertCachedCalls(
    {
      'producer.js': documentedCursor,
      'app.js': `import {seq} from './producer.js';
class Entry { save() {} }
class Step {}
class Cursor { next(){} }
class Other { save(){} }
export function overwritten(){const n=seq().next();n.value=new Other();n.value.save();}
export function escaped(){const n=seq().next();const a=n;a.value=new Other();n.value.save();}
/** @param {'value'} key */
export function computed(key){const n=seq().next();n[key]=new Other();n.value.save();}
export function annotated(){
  /** @type {any} */
  const n=seq().next();n.value.save();
}`,
    },
    [
      ...cursorOwners,
      ...['overwritten', 'escaped', 'computed', 'annotated'].flatMap((name) => [
        'Function:app.js:' + name + ' -> Function:producer.js:seq',
        'Function:app.js:' + name + ' -> Method:producer.js:Cursor.next#0',
      ]),
      ...['overwritten', 'escaped', 'computed'].map(
        (name) => 'Function:app.js:' + name + ' -> Class:app.js:Other',
      ),
    ],
    ({ graph }) => {
      // All competing methods are indexed even when the field no longer has a stable owner.
      for (const owner of ['producer.js:Entry', 'app.js:Entry', 'app.js:Other'])
        assert.ok(graph.getNode('Method:' + owner + '.save#0'));
    },
  );
});

it('rejects the compiler recovery result when a documented next parameter is missing', async () => {
  await assertCachedCalls(
    {
      'producer.js': `class Entry { save() {} }
class Step { done=false; value=new Entry(); }
export class Cursor {
  /** @param {number} id @returns {Step} */
  next(id){return new Step();}
}
/** @returns {Cursor} */
export function seq(){return new Cursor();}`,
      'app.js': `import {seq} from './producer.js';
class Entry { save() {} }
class Step {}
class Cursor { next(){} }
export function missing(){const n=seq().next();n.value.save();}`,
    },
    [
      'Class:producer.js:Step -> Class:producer.js:Entry',
      'Function:producer.js:seq -> Class:producer.js:Cursor',
      'Method:producer.js:Cursor.next#1 -> Class:producer.js:Step',
      'Function:app.js:missing -> Function:producer.js:seq',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const report = javascriptReport({
        root: repoPath,
        files: ['producer.js', 'app.js'],
        names: new Set(['next', 'save']),
      });
      assert.deepEqual(report.diagnostics, ['app.js:5:40 TS2554']);
      assert.deepEqual(
        report.sites.map(({ start, end, target }) => [start, end, target]),
        [
          ['5:34', '5:46', 'producer.js#5:2'],
          ['5:47', '5:61', 'producer.js#1:14'],
        ],
      );
    },
  );
});

it('does not discard a different nullish arm after a strict comparison', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Owner { save(){} }
function* a():Generator<null, Owner>{yield null;return new Owner()}
function* b():Generator<undefined, Owner>{yield undefined;return new Owner()}
export function unsafe(){const s=a().next();if(s.value!==undefined)s.value.save()}
export function missing(){const s=b().next();if(s.value!==null)s.value.save()}`,
    },
    [
      'Function:app.ts:a -> Class:app.ts:Owner',
      'Function:app.ts:b -> Class:app.ts:Owner',
      'Function:app.ts:unsafe -> Function:app.ts:a',
      'Function:app.ts:missing -> Function:app.ts:b',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const report = compilerReport(repoPath, ['app.ts:4:67 TS18047', 'app.ts:5:63 TS18048']);
      assert.equal(report.CALLS.sites.length, 6);
    },
  );
});
