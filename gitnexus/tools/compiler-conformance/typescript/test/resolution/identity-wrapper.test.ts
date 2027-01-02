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

test('validates the call to a saved closure against the nearest written signature', async () => {
  const fn = 'Function:app.ts:';
  await assertCachedCalls(
    {
      'app.ts': `function make() { return (x:number) => x }
const direct = make();
const copied = direct;
function flexible(){ return (...args:any[]) => args.length }
const narrow:(x:number)=>number = flexible();
export function valid(){direct(1); copied(2); narrow(3)}
export function invalid(){direct(); copied('x'); narrow()}`,
    },
    [
      'File:app.ts -> ' + fn + 'make',
      'File:app.ts -> ' + fn + 'flexible',
      fn + 'valid -> ' + fn + 'make.fn@0:25',
      fn + 'valid -> ' + fn + 'make.fn@0:25',
      fn + 'valid -> ' + fn + 'flexible.fn@3:28',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { CALLS } = compilerReport(repoPath, [
        'app.ts:7:26 TS2554',
        'app.ts:7:43 TS2345',
        'app.ts:7:49 TS2554',
      ]);
      assert.deepEqual(
        CALLS.sites
          .filter(({ start }) => start.startsWith('6:'))
          .map(({ start, end, target }) => [start, end, target]),
        [
          ['6:24', '6:33', 'app.ts#1:25'],
          ['6:35', '6:44', 'app.ts#1:25'],
          ['6:46', '6:55', 'app.ts#5:13'],
        ],
      );
    },
  );
});

test('uses the public overloads when a forwarded implementation accepts any value', async () => {
  const fn = 'Function:app.ts:';
  await assertCachedCalls(
    {
      'app.ts': `function convert(n:number):string;
function convert(s:string):number;
function convert(v:any):any { return typeof v==='string'?1:'x' }
function forward<T>(fn:T){return fn}
const copy = forward(convert);
export function valid(){copy(1);copy('s')}
export function invalid(){copy(true);copy()}`,
    },
    [
      'File:app.ts -> ' + fn + 'forward',
      fn + 'valid -> ' + fn + 'convert',
      fn + 'valid -> ' + fn + 'convert',
    ],
    ({ repoPath, usedWorkerPool, graph }) => {
      assert.equal(graphDeclaration(graph.getNode(fn + 'convert')), 'app.ts#3:0');
      if (!usedWorkerPool) return;
      const { CALLS } = compilerReport(repoPath, ['app.ts:7:31 TS2769', 'app.ts:7:37 TS2554']);
      assert.deepEqual(
        CALLS.sites
          .filter(({ start }) => start.startsWith('6:'))
          .map(({ start, end, target }) => [start, end, target]),
        [
          ['6:24', '6:31', 'app.ts#1:0'],
          ['6:32', '6:41', 'app.ts#2:0'],
        ],
      );
    },
  );
});

for (const file of ['app.js', 'app.ts']) {
  const fn = 'Function:' + file + ':';
  const moduleCall = 'File:' + file + ' -> ' + fn;
  const ts = file === 'app.ts';

  test(
    'keeps generator and reassigned callbacks separate from immediate closures in ' + file,
    async (t) => {
      const arg = ts ? ':()=>void' : '';
      const files = {
        [file]: `function one() {}
function two() {}
function defer(a${arg},b${arg}) { return function*(){ a(); b() } }
function stream(a${arg},b${arg}) { return async function*(){ a(); b() } }
function mutate(a${arg},b${arg}) { return (x = (a = b)) => { a(); b() } }
function both(a${arg},b${arg}) { return async () => { a(); b() } }
function delay(a${arg}) { return function*(){ a() } }
const lazy = defer(() => one(), () => two());
const values = stream(() => one(), () => two());
const replaced = mutate(() => one(), () => two());
const eager = both(() => one(), () => two());
const deferred = delay(() => one());
export function run() { lazy(); values(); replaced(); eager(); deferred() }`,
      };
      const fromRun = (name: string) => fn + 'run -> ' + fn + name;
      const out = (source: string, target: string) => fn + source + ' -> ' + fn + target;
      await assertCachedCalls(files, [
        ...['defer', 'stream', 'mutate', 'both', 'delay'].map((name) => moduleCall + name),
        fromRun(ts ? 'defer.fn@2:47' : 'defer.fn@2:29'),
        fromRun(ts ? 'stream.fn@3:48' : 'stream.fn@3:30'),
        fromRun(ts ? 'mutate.fn@4:48' : 'mutate.fn@4:30'),
        fromRun(ts ? 'both.fn@5:46' : 'both.fn@5:28'),
        fromRun(ts ? 'delay.fn@6:36' : 'delay.fn@6:27'),
        fromRun('eager'),
        out('fn@7:19', 'one'),
        out('fn@7:32', 'two'),
        out('fn@8:22', 'one'),
        out('fn@8:35', 'two'),
        out('fn@9:24', 'one'),
        out('fn@9:37', 'two'),
        out('eager', 'one'),
        out('eager', 'two'),
        out('fn@11:23', 'one'),
      ]);
      if (ts) assert.equal((await compareWrappers(t, files)).counts.CALLS, 19);
    },
  );
  test('binds saved closures through stable literal fields in ' + file, async (t) => {
    const arg = ts ? ':()=>void' : '';
    const files = {
      [file]: `function one() {}
function two() {}
function ordinary() { return () => one() }
function defer(a${arg},b${arg}) { return function*(){ a(); b() } }
function both(a${arg},b${arg}) { return () => { a(); b() } }
const obj = { ordinary, next: defer, both };
const simple = obj.ordinary();
const lazy = obj.next(() => one(), () => two());
const eager = obj.both(() => one(), () => two());
export function run() { simple(); lazy(); eager() }`,
    };
    await assertCachedCalls(files, [
      ...['ordinary', 'next', 'both'].map(
        (key) => 'File:' + file + ' -> Property:' + file + ':obj.' + key,
      ),
      ...['ordinary', 'defer', 'both'].map((name) => moduleCall + name),
      fn + 'ordinary.fn@2:29 -> ' + fn + 'one',
      fn + 'fn@7:22 -> ' + fn + 'one',
      fn + 'fn@7:35 -> ' + fn + 'two',
      fn + 'eager -> ' + fn + 'one',
      fn + 'eager -> ' + fn + 'two',
      fn + 'run -> ' + fn + 'eager',
      fn + 'run -> ' + fn + 'ordinary.fn@2:29',
      fn + 'run -> ' + fn + (ts ? 'defer.fn@3:47' : 'defer.fn@3:29'),
      fn + 'run -> ' + fn + (ts ? 'both.fn@4:46' : 'both.fn@4:28'),
    ]);
    if (ts) assert.equal((await compareWrappers(t, files)).counts.CALLS, 11);
  });

  test('withholds saved closures after possible field writes in ' + file, async (t) => {
    const property = 'File:' + file + ' -> Property:' + file + ':';
    const files = {
      [file]: `function make() { return () => 1 }
function alternate() { return () => 2 }
const changed = { make };
const exposed = { make };
if (Math.random()) {
 changed.make = alternate;
 const alias = exposed;
 alias.make = alternate;
}
const one = changed.make();
const two = exposed.make();
export function run(){ one(); two() }`,
    };
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-conditional-field-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const compilerOptions = {
      allowJs: true,
      checkJs: true,
      noEmit: true,
      target: 'ES2022',
      module: 'ESNext',
      strict: true,
      types: [],
    };
    writeFixtureRepo(root, { ...files, 'tsconfig.json': JSON.stringify({ compilerOptions }) });
    // The signature still points at the initializer. Either write can
    // replace the implementation, including the one through the alias.
    const { publishedCalls } = compilerReport(root);
    assert.deepEqual(
      publishedCalls.map(({ start, end, target }) => [start, end, target]),
      [
        ['10:12', '10:26', file + '#1:0'],
        ['11:12', '11:26', file + '#1:0'],
        ['12:23', '12:28', file + '#1:25'],
        ['12:30', '12:35', file + '#1:25'],
      ],
    );
    await assertCachedCalls(
      files,
      [
        property + 'changed.make',
        property + 'exposed.make',
        moduleCall + 'make',
        moduleCall + 'make',
        moduleCall + 'alternate',
        moduleCall + 'alternate',
      ],
      ({ graph }) => {
        assert.equal(graphDeclaration(graph.getNode(fn + 'make')), file + '#1:0');
        assert.equal(graphDeclaration(graph.getNode(fn + 'alternate')), file + '#2:0');
        for (const [line, owner] of [
          [10, 'changed'],
          [11, 'exposed'],
        ] as const) {
          const prefix = 'rel:CALLS:File:' + file + '->';
          const span = ':' + line + ':12:' + line + ':26';
          assert.ok(
            graph.getRelationship(prefix + 'Property:' + file + ':' + owner + '.make' + span),
          );
          for (const target of ['make', 'alternate'])
            assert.ok(graph.getRelationship(prefix + fn + target + span));
        }
      },
    );
  });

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

  test('forwards the exact local member input across wrapper siblings in ' + file, async (t) => {
    const params = ts ? '<A,B>(a:A,b:B)' : '(a,b)';
    const files = {
      [file]: `function good() { return 1 }
function decoy() { return 2 }
function pick${params} { return b }
const api = {pick};
const alias = {choose:pick};
const other = {pick${params} { return a }};
const one = api.pick(() => decoy(), () => good());
const two = alias.choose(() => decoy(), good);
const three = other.pick(good, decoy);
export function run() { return [one(), two(), three()] }`,
    };
    if (ts) {
      const { counts } = await compareWrappers(t, files);
      assert.equal(counts.CALLS, 9);
      assert.equal(counts.CALLABLE_PROPERTIES, 2);
    }
    const root = 'File:' + file + ' -> ';
    await assertCachedCalls(
      files,
      [
        root + 'Property:' + file + ':api.pick',
        root + 'Property:' + file + ':alias.choose',
        root + 'Method:' + file + ':other.pick#2',
        moduleCall + 'pick',
        moduleCall + 'pick',
        fn + 'fn@6:21 -> ' + fn + 'decoy',
        fn + 'one -> ' + fn + 'good',
        fn + 'fn@7:25 -> ' + fn + 'decoy',
        fn + 'run -> ' + fn + 'one',
        fn + 'run -> ' + fn + 'good',
        fn + 'run -> ' + fn + 'good',
      ],
      ({ graph }) => {
        assert.equal(graphDeclaration(graph.getNode(fn + 'one')), file + '#7:36');
        assert.equal(graphDeclaration(graph.getNode(fn + 'fn@6:21')), file + '#7:21');
        assert.equal(graphDeclaration(graph.getNode(fn + 'fn@7:25')), file + '#8:25');
      },
    );
  });

  test('withholds member results after writes and shadowing in ' + file, async () => {
    const pick = ts ? 'pick<T>(a:T,b:T) { return b }' : 'pick(a,b) { return b }';
    const method = 'File:' + file + ' -> Method:' + file + ':';
    await assertCachedCalls(
      {
        [file]: `function good() { return 1 }
function decoy() { return 2 }
const api = {${pick}};
const direct = {${pick}};
const escaped = {${pick}};
const indirect = {${pick}, edit() { this.pick = (a,b) => a }};
if (Math.random()) {
 direct.pick = (a,b) => a;
 const copy = escaped;
 copy.pick = (a,b) => a;
 indirect.edit();
}
const live = api.pick(decoy,good);
const fromWrite = direct.pick(decoy,good);
const fromAlias = escaped.pick(decoy,good);
const fromMethod = indirect.pick(decoy,good);
export function run() { return [live(),fromWrite(),fromAlias(),fromMethod()] }
export function shadow(api${ts ? ':typeof direct' : ''}) {
 const hidden = api.pick(decoy,good);
 return hidden();
}`,
      },
      [
        method + 'indirect.edit#0',
        method + 'api.pick#2',
        method + 'direct.pick#2',
        method + 'escaped.pick#2',
        method + 'indirect.pick#2',
        fn + 'run -> ' + fn + 'good',
      ],
    );
  });
}

test('retains a possible method declaration only outside the replacing branch', async () => {
  const source = `const flag=Math.random()>0.5
const direct={read(){return 1}}
const original={peek(){return 2}}
const prior=direct.read()
if(flag) {
 direct.read=()=>3
 const alias=original
 alias.peek=()=>4
 direct.read()
 original.peek()
}
const once=direct.read()+original.peek()
const definite={run(){return 5}}
definite.run=()=>6
const after=definite.run()
const changed={play(){return 7}}
if(flag) changed.play=()=>8
changed.play=()=>9
const later=changed.play()
const either={mark(){return 10}}
if(flag) either.mark=()=>11
else either.mark=()=>12
const both=either.mark()
export {prior,once,after,later,both}`;
  const decoy = `function foreign(){return 13} export const registry={read:foreign,peek:foreign,run:foreign,play:foreign,mark:foreign}`;
  const expected: string[] = [];
  for (const file of ['typed.ts', 'plain.js']) {
    const prefix = 'File:' + file + ' -> Method:' + file + ':';
    expected.push(prefix + 'direct.read#0', prefix + 'direct.read#0', prefix + 'original.peek#0');
  }
  await assertCachedCalls(
    { 'typed.ts': source, 'plain.js': source, 'decoy.ts': decoy, 'extra.js': decoy },
    expected,
    ({ graph }) => {
      for (const file of ['typed.ts', 'plain.js']) {
        const prefix = 'rel:CALLS:File:' + file + '->Method:' + file + ':';
        assert.ok(graph.getRelationship(prefix + 'direct.read#0:4:12:4:25'));
        assert.ok(graph.getRelationship(prefix + 'direct.read#0:12:11:12:24'));
        assert.ok(graph.getRelationship(prefix + 'original.peek#0:12:25:12:40'));
      }
    },
  );
});

test('checks the arguments of a literal member and of its saved closure separately', async () => {
  const fn = 'Function:app.ts:';
  const member = 'File:app.ts -> Property:app.ts:obj.make';
  const factory = 'File:app.ts -> ' + fn + 'make';
  await assertCachedCalls(
    {
      'app.ts': `function make(n:number){return (x:number)=>x+n}
const obj={make};
const selected=obj.make(1);
const wrong=obj.make('bad');
const missing=obj.make();
export function valid(){selected(2)}
export function invalid(){selected('bad');selected();wrong(1);missing(2)}`,
    },
    [member, member, member, factory, factory, factory, fn + 'valid -> ' + fn + 'make.fn@0:31'],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { CALLS } = compilerReport(repoPath, [
        'app.ts:4:21 TS2345',
        'app.ts:5:18 TS2554',
        'app.ts:7:35 TS2345',
        'app.ts:7:42 TS2554',
      ]);
      assert.deepEqual(
        CALLS.sites.filter(({ start }) => start === '6:24').map(({ end, target }) => [end, target]),
        [['6:35', 'app.ts#1:31']],
      );
    },
  );
});

test('retains a narrowed input signature through a local member result', async () => {
  await assertCachedCalls(
    {
      'app.ts': `function good() { return 1 }
function pick<T>(fn:T) { return fn }
const api = {pick};
const callback:(x:number)=>number = good;
const selected = api.pick(callback);
export function valid() { return selected(1) }
export function invalid() { return selected() }
const narrowed = {choose(input:(x:number)=>number) { return input }};
const through = narrowed.choose(good);
const signature:(fn:()=>number)=>(x:number)=>number = pick;
const alias = {choose:signature};
const alternate = alias.choose(good);
export function bad() { return [through(), alternate()] }`,
    },
    [
      'File:app.ts -> Property:app.ts:api.pick',
      'File:app.ts -> Method:app.ts:narrowed.choose#1',
      'File:app.ts -> Property:app.ts:alias.choose',
      'File:app.ts -> Function:app.ts:pick',
      'Function:app.ts:valid -> Function:app.ts:good',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:7:35 TS2554',
          'app.ts:13:32 TS2554',
          'app.ts:13:43 TS2554',
        ]);
    },
  );
});

test('preserves selected overload declarations on immediate result calls', async (t) => {
  const { counts } = await compareWrappers(t, {
    'app.ts': `function read(v:string):string
function read(v:number):number
function read(v:number|string){return v}
function pick(){return read}
export function run(){return [pick()(1), pick()("s")]}`,
  });
  assert.equal(counts.CALLS, 4);
});
