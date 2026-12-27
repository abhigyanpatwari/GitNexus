import assert from 'node:assert/strict';
import { compilerReport } from '../../compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { it } from '../../../support/fixtures.js';

it.each(['ts', 'tsx'])('keeps asserted and constructed owners distinct in app.%s', async (ext) => {
  const app = 'app.' + ext;
  const cases = [
    ['grouped', 'new User() as (Repo)'],
    ['stacked', '(new User() as unknown as (/* type */ (Repo)))!'],
    ['nullable', 'new User() as unknown as Repo | undefined'],
    ['nested', '(new User() as (null | (Repo)))'],
    ['generic', 'new User() as (Readonly<Repo>)'],
    ['intersection', 'new User() as Repo & {}'],
    ['declared', 'new User() as User', ': (Repo)'],
    ['annotated', 'new User() as (User)', ': Repo'],
  ];
  // In TSX, an angle bracket starts a JSX element.
  if (ext === 'ts')
    cases.push(['angle', '<Repo>new User()'], ['doubleAngle', '<Repo><unknown>new User()']);
  const calls = cases.map(
    ([name, value, type = '']) => `function ${name}() { const x${type} = ${value}; x?.save(); }`,
  );
  const constructed = (name: string) => `Function:${app}:${name} -> Class:user.ts:User`;
  await assertCachedCalls(
    {
      'user.ts': 'export class User { save() { return 1; } }',
      'repo.ts': `export class Repo { save() { return 2; } }
export class Remote { save() { return 3; } }`,
      [app]: `import { User } from './user.js';
import { Repo } from './repo.js';
import * as models from './repo.js';
class Remote { save() { return 4; } }
${calls.join('\n')}
function opaque() { const x = (new User() as any); x.save(); }
function qualified() { const x = new User() as (models.Remote | null); x?.save(); }
function ambiguous() { const x = new User() as User | Repo; x.save(); }
function ambiguousQualified() { const x = new User() as User | models.Remote; x.save(); }`,
    },
    [
      ...cases.flatMap(([name]) => [
        constructed(name),
        `Function:${app}:${name} -> Method:repo.ts:Repo.save#0`,
      ]),
      constructed('opaque'),
      `Function:${app}:opaque -> Method:user.ts:User.save#0`,
      constructed('qualified'),
      `Function:${app}:qualified -> Method:repo.ts:Remote.save#0`,
      // A cross-file union has no provable declaration order.
      constructed('ambiguous'),
      constructed('ambiguousQualified'),
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) compilerReport(repoPath);
    },
  );
});

it('keeps Array.find separate from the asserted element and Readonly value methods', async () => {
  const containers = [
    ['direct', 'Array<Repo>'],
    ['grouped', '(Array<Repo>)'],
    ['readonlyArray', 'ReadonlyArray<Repo>'],
    ['suffix', 'Repo[]'],
    ['nullable', '(Repo[] | undefined)'],
  ];
  const uses = containers.map(
    ([name, type]) =>
      `function ${name}() { const x = new User() as unknown as ${type}; x?.find(() => true); }`,
  );
  const constructed = (name: string) => `Function:app.ts:${name} -> Class:app.ts:User`;
  await assertCachedCalls(
    {
      'app.ts': `class User { find(ok: () => boolean) { return 1; } }
class Repo { find(ok: () => boolean) { return 2; } }
${uses.join('\n')}
function annotated() { const x: Array<Repo> = new User() as any; x.find(() => true); }
function element() { const x = new User() as unknown as (Array<Repo>); x[0].find(() => true); }
function indexed() { const x = new User() as unknown as (Repo[]); x[0].find(() => true); }
function mapped() { const x = new User() as (Readonly<Repo>); x.find(() => true); }`,
    },
    [
      ...containers.map(([name]) => constructed(name)),
      constructed('annotated'),
      ...['element', 'indexed', 'mapped'].flatMap((name) => [
        constructed(name),
        `Function:app.ts:${name} -> Method:app.ts:Repo.find#1`,
      ]),
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) compilerReport(repoPath);
    },
  );
});

function selectedCallTargets(repoPath: string) {
  const sites: readonly { start: string; target: string }[] = compilerReport(repoPath).CALLS.sites;
  return sites.map(({ start, target }) => [start, target]);
}

// Keep the files separate. An assignment anywhere in a file used to change
// whether the extractor considered identifier writes in every other function.
it.each(['alone', 'with an unrelated constructor'])(
  'preserves let receiver ownership %s',
  async (mode) => {
    const extra =
      mode === 'alone' ? '' : 'function unrelated() { let y: Second; y = new Second(); }';
    await assertCachedCalls(
      {
        'app.ts': `class First { save() { return 1; } }
class Second { save() { return 2; } }
function copied(a: First, b: Second) { let x = a; x.save(); x = b; x.save(); }
function conditional(a: First, b: Second, flag: boolean) { let x = a; if (flag) x = b; x.save(); }
function initialized(b: Second) { let x = new First(); x = b; x.save(); }
function evolving(a: First, b: Second) { let x; x = a; x.save(); x = b; x.save(); }
function unknown(a: any, b: any) { let x = a; x = b; x.save(); }
${extra}`,
      },
      [
        'Function:app.ts:copied -> Method:app.ts:First.save#0',
        'Function:app.ts:copied -> Method:app.ts:First.save#0',
        'Function:app.ts:conditional -> Method:app.ts:First.save#0',
        'Function:app.ts:initialized -> Class:app.ts:First',
        'Function:app.ts:initialized -> Method:app.ts:First.save#0',
        'Function:app.ts:evolving -> Method:app.ts:First.save#0',
        'Function:app.ts:evolving -> Method:app.ts:Second.save#0',
        ...(extra ? ['Function:app.ts:unrelated -> Class:app.ts:Second'] : []),
      ],
      ({ repoPath, usedWorkerPool }) => {
        if (usedWorkerPool) return;
        assert.deepEqual(selectedCallTargets(repoPath), [
          ['3:50', 'app.ts#1:14'],
          ['3:67', 'app.ts#1:14'],
          ['4:87', 'app.ts#1:14'],
          ['5:42', 'app.ts#1:0'],
          ['5:62', 'app.ts#1:14'],
          ['6:55', 'app.ts#1:14'],
          ['6:72', 'app.ts#2:15'],
          ...(extra ? [['8:42', 'app.ts#2:0']] : []),
        ]);
      },
    );
  },
);

it('narrows an inferred union at its own write and discards an erased stale receiver', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Left { left = true; save() { return 1; } }
class Right { right = true; save() { return 2; } }
function selected(a: Left | Right, b: Right) { let x = a; x.save(); x = b; x.save(); }
function constructed(a: Left | Right) { let x = a; x.save(); x = new Right(); x.save(); }
function erased(b: any) { let x = new Left() as any; x = b; x.save(); }
class Local { tag = true; toString() { return 'left'; } }
function shadow(a: Local | Error) {
  class Error { name = ''; message = ''; toString() { return 'wrong'; } }
  function nested(b: Error) { let x = a; x = b; x.toString(); }
}`,
    },
    [
      'Function:app.ts:selected -> Method:app.ts:Left.save#0',
      'Function:app.ts:selected -> Method:app.ts:Right.save#0',
      'Function:app.ts:constructed -> Method:app.ts:Left.save#0',
      'Function:app.ts:constructed -> Class:app.ts:Right',
      'Function:app.ts:constructed -> Method:app.ts:Right.save#0',
      'Function:app.ts:erased -> Class:app.ts:Left',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) return;
      assert.deepEqual(selectedCallTargets(repoPath), [
        ['3:58', 'app.ts#1:26'],
        ['3:75', 'app.ts#2:28'],
        ['4:51', 'app.ts#1:26'],
        ['4:65', 'app.ts#2:0'],
        ['4:78', 'app.ts#2:28'],
        ['5:34', 'app.ts#1:0'],
      ]);
    },
  );
});

it.each(['alone', 'with an unrelated assignment'])(
  'preserves JavaScript receiver writes %s',
  async (mode) => {
    const extra =
      mode === 'alone' ? '' : '\nfunction unrelated(){ let value; value=Math.random(); }';
    await assertCachedCalls(
      {
        'app.js': `class A { save() {} }
function direct(flag=false) { let x; x=new A(); if(flag) x=new A(); x.save(); }
function arms(flag=false) { let x; if(flag) x=new A(); else x=new A(); x.save(); }${extra}`,
      },
      ['direct', 'arms'].flatMap((name) => [
        'Function:app.js:' + name + ' -> Class:app.js:A',
        'Function:app.js:' + name + ' -> Method:app.js:A.save#0',
      ]),
      ({ graph }) => {
        const sites = Array.from(graph.iterRelationshipsByType('CALLS'))
          .filter((edge) => edge.targetId === 'Method:app.js:A.save#0')
          .map((edge) => edge.id.slice(edge.id.lastIndexOf(edge.targetId) + edge.targetId.length))
          .sort();
        assert.deepEqual(sites, [':2:68:2:76', ':3:71:3:79']);
      },
    );
  },
);

it('keeps earlier union assignments when a later write has no proven receiver', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class First { first = true; save() { return 1; } }
class Second { second = true; save() { return 2; } }
type Either = First | Second;
function makeSecond() { return new Second(); }
function alias(a: Either) { let x = a; x = new Second(); x.save(); }
function mixed(a: First | Second, b: Second) { let x = a; x = b; x.save(); x = makeSecond(); x.save(); }
function opaque(a: Either, b: Second, c: any) { let x = a; x = b; x.save(); x = c; }`,
    },
    [
      'Function:app.ts:makeSecond -> Class:app.ts:Second',
      'Function:app.ts:alias -> Class:app.ts:Second',
      'Function:app.ts:alias -> Method:app.ts:Second.save#0',
      'Function:app.ts:mixed -> Method:app.ts:Second.save#0',
      'Function:app.ts:mixed -> Function:app.ts:makeSecond',
      'Function:app.ts:mixed -> Method:app.ts:Second.save#0',
      'Function:app.ts:opaque -> Method:app.ts:Second.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) return;
      assert.deepEqual(selectedCallTargets(repoPath), [
        ['4:31', 'app.ts#2:0'],
        ['5:43', 'app.ts#2:0'],
        ['5:57', 'app.ts#2:30'],
        ['6:65', 'app.ts#2:30'],
        ['6:79', 'app.ts#4:0'],
        ['6:93', 'app.ts#2:30'],
        ['7:66', 'app.ts#2:30'],
      ]);
    },
  );
});
