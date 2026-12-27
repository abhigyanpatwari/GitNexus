import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { graphDeclaration } from '../../../gitnexus-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { writeFixtureRepo } from '../../../support/fixtures.js';
import { compareProject } from '../../check.mjs';
import { compilerReport } from '../../compiler-report.mjs';

async function compareWrappers(t: TestContext, files: Record<string, string>) {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-returned-input-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  writeFixtureRepo(root, files);
  return compareProject(root, { workerPoolSize: 1 });
}

test('selects the returned argument across inline and named callbacks', async (t) => {
  const { counts } = await compareWrappers(t, {
    'app.ts': `function good() { return 1 }
function decoy() { return 2 }
function pick<A,B>(a:A,b:B) { return b }
const chosen = pick(() => decoy(), () => good());
const named = pick(() => decoy(), good);
const inline = pick(decoy, () => good());
export function selected() { return chosen() }
export function direct() { return named() }
export function alternate() { return inline() }`,
  });
  assert.equal(counts.CALLS, 10);
});

test('selects an exported callback through an overloaded wrapper and an import alias', async (t) => {
  const { counts } = await compareWrappers(t, {
    'lib.ts': `function good() { return 1 }
function decoy() { return 2 }
function pick<A,B>(a:A,b:B):B;
function pick<A,B>(a:A,b:B) { return b }
export const chosen = pick(() => decoy(), () => good());`,
    'entry.ts': `import { chosen as execute } from './lib.js';
function chosen() { return 4 }
export function start() { return execute() }`,
  });
  assert.equal(counts.CALLS, 4);
  assert.equal(counts.IMPORTS, 1);
});

test('uses only the forwarded rest argument for the saved callable', async (t) => {
  const { counts } = await compareWrappers(t, {
    'app.ts': `function good() { return 1 }
function decoy() { return 2 }
function trailing<A,B>(a:A, b:B, ...unused:unknown[]) { return b }
function pair<A,B>(...args:[A,B]) { return args[1] }
function skip<A,B,C>(head:A, ...args:[B,C]) { return args["1"] }
const viaArrow = <A,B>(...args:[A,B]) => args[1];
const a = trailing(() => decoy(), () => good());
const b = pair(() => decoy(), good);
const c = skip(() => decoy(), () => decoy(), () => good());
const d = viaArrow(() => decoy(), good);
export function first() { return a() }
export function second() { return b() }
export function third() { return c() }
export function fourth() { return d() }`,
  });
  assert.equal(counts.CALLS, 15);
});

test('resolves aliases where each value was copied, across same-name shadows', async (t) => {
  const { counts } = await compareWrappers(t, {
    'app.ts': `function good() { return 1 }
function decoy() { return 2 }
function pick<A,B>(a:A,b:B) { return b }
const use = pick, take = use;
const target = good;
const selected = take(() => decoy(), target);
export function run() { return selected() }
export function shadow() {
 const pick = <A,B>(a:A,b:B) => a;
 function good() { return 3 }
 const saved = use(() => decoy(), good);
 return saved();
}
export function outer() {
 const use = <A,B>(a:A,b:B) => a;
 const saved = use(decoy, () => good());
 return saved();
}
const typed:typeof pick = pick;
const wrapped = typed(decoy, good);
export function bound() { return wrapped() }`,
  });
  assert.equal(counts.CALLS, 11);
});

test('checks the nearest written signature before calling a forwarded function', async () => {
  const fn = 'Function:app.ts:';
  const pick = 'File:app.ts -> ' + fn + 'pick';
  await assertCachedCalls(
    {
      'app.ts': `function good(...args:any[]) { return 1 }
function decoy() { return 2 }
function pick<A,B>(a:A,b:B) { return b }
const use = pick;
const typed:(x:number)=>number = good;
const copied = typed;
const selected = use(decoy,copied);
const after:(x:number)=>number = pick(decoy,good);
const contract:(a:()=>number,b:typeof good)=>(x:number)=>number = pick;
const narrowed = contract(decoy,good);
const raw = pick(decoy,good);
const saved:(x:number)=>number = raw;
export function fromInput() { return selected(1) }
export function fromOutput() { return after(2) }
export function fromAlias() { return saved(3) }
export function invalid() { return [selected(),after(),saved(),narrowed()] }
type Narrow = (x:number)=>number;
const callback:Narrow = good;
const indirect = pick(decoy,callback);
export function missing() { return indirect() }`,
    },
    [
      // The direct calls share an edge. Both copies retain their own call spans.
      pick,
      pick,
      pick,
      fn + 'fromInput -> ' + fn + 'good',
      fn + 'fromOutput -> ' + fn + 'good',
      fn + 'fromAlias -> ' + fn + 'good',
    ],
    ({ repoPath, usedWorkerPool, graph }) => {
      assert.equal(graphDeclaration(graph.getNode(fn + 'good')), 'app.ts#1:0');
      if (!usedWorkerPool) return;
      // TypeScript selects the public function types. The graph keeps the implementation.
      const { publishedCalls } = compilerReport(repoPath, [
        'app.ts:16:36 TS2554',
        'app.ts:16:47 TS2554',
        'app.ts:16:55 TS2554',
        'app.ts:16:63 TS2554',
        'app.ts:20:35 TS2554',
      ]);
      assert.deepEqual(
        publishedCalls
          .filter(({ caller }) => caller !== 'app.ts')
          .map(({ start, end, target }) => [start, end, target]),
        [
          ['13:37', '13:48', 'app.ts#5:12'],
          ['14:38', '14:46', 'app.ts#8:12'],
          ['15:37', '15:45', 'app.ts#12:12'],
          ['16:36', '16:46', 'app.ts#5:12'],
          ['16:47', '16:54', 'app.ts#8:12'],
          ['16:55', '16:62', 'app.ts#12:12'],
          ['16:63', '16:73', 'app.ts#9:45'],
          ['20:35', '20:45', 'app.ts#17:14'],
        ],
      );
    },
  );
});

for (const file of ['app.js', 'app.ts']) {
  const fn = 'Function:' + file + ':';
  const moduleCall = 'File:' + file + ' -> ' + fn;
  const ts = file === 'app.ts';

  test('keeps both callback bodies when only the second is returned in ' + file, async () => {
    const invoke = ts ? '<A extends ()=>number,B extends ()=>number>(a:A,b:B)' : '(a,b)';
    await assertCachedCalls(
      {
        [file]: `function good() { return 1 }
function decoy() { return 2 }
function visible() { return 3 }
function invoke${invoke} { a(); b(); return b }
const chosen = invoke(function visible() { return decoy() }, () => good());
const named = invoke(() => decoy(), good);
export function selected() { return chosen() }
export function direct() { return named() }
export function outside() { return visible() }`,
      },
      [
        moduleCall + 'invoke',
        fn + 'visible@4:22 -> ' + fn + 'decoy',
        fn + 'chosen -> ' + fn + 'good',
        fn + 'fn@5:21 -> ' + fn + 'decoy',
        fn + 'selected -> ' + fn + 'chosen',
        fn + 'outside -> ' + fn + 'visible',
        fn + 'invoke -> ' + fn + 'good',
        fn + 'direct -> ' + fn + 'good',
      ],
      ({ graph, repoPath, usedWorkerPool }) => {
        assert.equal(graphDeclaration(graph.getNode(fn + 'chosen')), file + '#5:61');
        assert.equal(graphDeclaration(graph.getNode(fn + 'visible@4:22')), file + '#5:22');
        assert.equal(graphDeclaration(graph.getNode(fn + 'visible')), file + '#3:0');
        if (!ts || !usedWorkerPool) return;
        const { publishedCalls } = compilerReport(repoPath);
        assert.deepEqual(
          publishedCalls
            .filter(
              ({ caller }) =>
                caller === 'app.ts#7:7' || caller === 'app.ts#8:7' || caller === 'app.ts#9:7',
            )
            .map(({ start, end, target }) => [start, end, target]),
          [
            ['7:36', '7:44', 'app.ts#5:61'],
            ['8:34', '8:41', 'app.ts#1:0'],
            ['9:35', '9:44', 'app.ts#3:0'],
          ],
        );
      },
    );
  });

  test('respects shadowed wrappers returning opposite inputs in ' + file, async () => {
    const params = ts ? '<A,B>(a:A,b:B)' : '(a,b)';
    await assertCachedCalls(
      {
        [file]: `function good() { return 1 }
function decoy() { return 2 }
const pick = ${params} => b;
{
 const chosen = pick(() => decoy(), () => good());
 chosen();
}
{
 const pick = ${params} => a;
 const chosen = pick(function () { return good() }, () => decoy());
 chosen();
}`,
      },
      [
        moduleCall + 'pick',
        moduleCall + 'pick@8:14',
        moduleCall + 'chosen@4:36',
        moduleCall + 'chosen@9:21',
        fn + 'fn@4:21 -> ' + fn + 'decoy',
        fn + 'chosen@4:36 -> ' + fn + 'good',
        fn + 'chosen@9:21 -> ' + fn + 'good',
        fn + 'fn@9:52 -> ' + fn + 'decoy',
      ],
    );
  });
  test(
    'resolves literal rest slots without guessing mutable or dynamic slots in ' + file,
    async () => {
      const pair = ts ? '<A,B>(...args:[A,B])' : '(...args)';
      const offset = ts ? '<A,B,C>(head:A,...items:[B,C])' : '(head,...items)';
      const destructured = ts ? '<A,B>(...[, value]:[A,B])' : '(...[, value])';
      const number = ts ? ':number' : '';
      const callbacks = ts ? ':Array<()=>number>' : '';
      await assertCachedCalls(
        {
          [file]: `function good() { return 1 }
function decoy() { return 2 }
function choose${pair} { return args[1] }
function skip${offset} { return items[1] }
function bind${destructured} { return value }
const plain = choose(() => decoy(), () => good());
const result = skip(decoy, decoy, good);
const selected = bind(decoy, good);
export function first() { return plain() }
export function second() { return result() }
export function third() { return selected() }
function dynamic(key${number},...items${callbacks}) { return items[key] }
function replaced(...items${callbacks}) { if (Math.random()) items[1] = items[0]; return items[1] }
function different(other${callbacks},...items${callbacks}) { return other[1] }
function array(...items${callbacks}) { return items }
export function run(key${number},options${callbacks}) {
 const one = dynamic(key,decoy,good);
 const two = replaced(decoy,good);
 const three = different(options,decoy,good);
 const four = array(decoy,good);
 return [one(),two(),three(),four[key]()];
}`,
        },
        [
          moduleCall + 'choose',
          moduleCall + 'skip',
          moduleCall + 'bind',
          fn + 'fn@5:21 -> ' + fn + 'decoy',
          fn + 'plain -> ' + fn + 'good',
          fn + 'first -> ' + fn + 'plain',
          fn + 'second -> ' + fn + 'good',
          fn + 'third -> ' + fn + 'good',
          fn + 'run -> ' + fn + 'dynamic',
          fn + 'run -> ' + fn + 'replaced',
          fn + 'run -> ' + fn + 'different',
          fn + 'run -> ' + fn + 'array',
        ],
        ({ graph }) => assert.equal(graphDeclaration(graph.getNode(fn + 'plain')), file + '#6:36'),
      );
    },
  );

  test('checks rest wrapper aliases, nearer parameters and writes in ' + file, async () => {
    const pair = ts ? '<A,B>(...items:[A,B])' : '(...items)';
    const result = ts ? ':()=>number' : '';
    const signature = ts ? ':(a:()=>number,b:()=>number)=>()=>number' : '';
    await assertCachedCalls(
      {
        [file]: `function good() { return 1 }
function decoy() { return 2 }
function rest${pair} { return items[1] }
const select = rest;
const chosen = select(decoy,good);
export function read() { return chosen() }
export function shadow(chosen${result}) { return chosen() }
export function hidden(select${signature}) {
 const value = select(decoy,good);
 return value()
}
export function change(source${signature}) {
 let alias${signature} = select;
 alias = source;
 const result = alias(decoy,good);
 return result();
}`,
      },
      [moduleCall + 'rest', fn + 'read -> ' + fn + 'good'],
    );
  });
}
