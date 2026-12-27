import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { compareProject } from '../../check.mjs';
import { compilerReport } from '../../compiler-report.mjs';

test('generic factory calls and their returned closures have distinct exact spans', async () => {
  const root = path.resolve(
    import.meta.dirname,
    '../../../../../test/fixtures/compiler-conformance/typescript-returned-callables',
  );
  const result = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(result.counts.CALLS, 10);
});

for (const ext of ['js', 'ts']) {
  test(
    'keeps grouped returned functions as distinct callers across imports in ' + ext,
    async () => {
      const app = 'app.' + ext;
      const factory = 'factory.' + ext;
      const local = 'Function:' + app + ':';
      const source = 'Function:' + factory + ':';
      const arrow = source + 'make.fn@2:47';
      const named = source + 'build.hidden@3:28';
      const iterator = source + 'iter.fn@5:33';
      await assertCachedCalls(
        {
          [factory]: `function goal() { return 1; }
function hidden() { return 2; }
export function make() { return ( /* inner */ (() => goal())); }
export const build = () => (function hidden() { return goal(); });
export function outside() { return hidden(); }
export function iter() { return (function* () { yield goal(); }); }`,
          [app]: `import { make, build, iter } from './factory.js';
export function invoke() { return make()(); }
export function save() { const fn = build(); return fn(); }
export function inspect() { return make(); }
export function discarded() { const fn = build(); return fn; }
export function next() { return iter()(); }`,
        },
        [
          arrow + ' -> ' + source + 'goal',
          named + ' -> ' + source + 'goal',
          iterator + ' -> ' + source + 'goal',
          source + 'outside -> ' + source + 'hidden',
          local + 'invoke -> ' + source + 'make',
          local + 'invoke -> ' + arrow,
          local + 'save -> ' + source + 'build',
          local + 'save -> ' + named,
          local + 'inspect -> ' + source + 'make',
          local + 'discarded -> ' + source + 'build',
          local + 'next -> ' + source + 'iter',
          local + 'next -> ' + iterator,
        ],
        ({ graph, repoPath, usedWorkerPool }) => {
          const calls = new Set(
            Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id),
          );
          assert.ok(calls.has('rel:CALLS:' + local + 'invoke->' + arrow + ':2:34:2:42'));
          assert.ok(calls.has('rel:CALLS:' + local + 'save->' + named + ':3:52:3:56'));
          assert.ok(calls.has('rel:CALLS:' + local + 'next->' + iterator + ':6:32:6:40'));
          if (ext !== 'ts' || !usedWorkerPool) return;
          const { publishedCalls } = compilerReport(repoPath);
          const expected = new Set(['factory.ts#3:47', 'factory.ts#4:28', 'factory.ts#6:33']);
          assert.deepEqual(
            publishedCalls
              .filter(({ target }) => expected.has(target))
              .map(({ start, end, target }) => [start, end, target]),
            [
              ['2:34', '2:42', 'factory.ts#3:47'],
              ['3:52', '3:56', 'factory.ts#4:28'],
              ['6:32', '6:40', 'factory.ts#6:33'],
            ],
          );
        },
      );
    },
  );

  test(
    'immediately invoked functions own their bodies and keep private names in ' + ext,
    async () => {
      const app = 'app.' + ext;
      const local = 'Function:' + app + ':';
      const invocations = [
        ['arrow', 'fn@2:34', '3:33:3:47'],
        ['anonymous', 'fn@3:38', '4:37:4:71'],
        ['named', 'choose@4:34', '5:33:5:73'],
        ['nested', 'fn@9:36', '10:34:10:52'],
        ['wrapped', 'fn@10:36', '11:35:11:53'],
        ['generator', 'choose@11:38', '12:37:12:76'],
      ];
      await assertCachedCalls(
        {
          [app]: `function goal() { return 1; }
function choose() { return 2; }
export function arrow() { return (()=>goal())(); }
export function anonymous() { return (function () { return goal(); })(); }
export function named() { return (function choose() { return goal(); })(); }
export function external() { return choose(); }
export function mapped() { return [1].map(()=>1); }
export function reference() { return (function choose() { return 4; }); }
export function unknown(flag${ext === 'ts' ? ': boolean' : ''}) { return (flag ? () => 5 : () => 6)(); }
export function nested() { return ((() => goal()))(); }
export function wrapped() { return (() => goal())?.(); }
export function generator() { return (function* choose(){ yield goal(); })(); }`,
        },
        [
          local + 'external -> ' + local + 'choose',
          ...invocations.flatMap(([owner, target]) => [
            local + owner + ' -> ' + local + owner + '.' + target,
            local + owner + '.' + target + ' -> ' + local + 'goal',
          ]),
        ],
        ({ graph }) => {
          const calls = new Set([...graph.iterRelationshipsByType('CALLS')].map((edge) => edge.id));
          for (const [owner, target, span] of invocations) {
            const caller = local + owner;
            assert.ok(calls.has(`rel:CALLS:${caller}->${caller}.${target}:${span}`));
          }
          assert.ok(![...graph.iterNodes()].some((node) => node.id.startsWith(local + 'mapped.')));
        },
      );
    },
  );

  test('keeps grouped callback arguments at their own positions in ' + ext, async () => {
    const app = 'app.' + ext;
    const local = 'Function:' + app + ':';
    await assertCachedCalls(
      {
        [app]: `function goal() { return 1; }
function alternate() { return 2; }
function register(callback) { return 3; }
export function setup() { register((function alternate() { return goal(); })); }
export function outer() { return alternate(); }
export function relay() { return ((cb) => cb())(( /* owner */ (() => goal()))); }
export function capture() { const values = [1].map((() => goal())); return values; }
export function unknown(fn) { return fn((() => 1)); }
export function group() { return [(() => goal()), ((function alternate() { return goal(); }))]; }
export function store() { let task = () => 1; task = (() => goal()); return task; }`,
      },
      [
        local + 'setup -> ' + local + 'register',
        local + 'setup.alternate@3:36 -> ' + local + 'goal',
        local + 'outer -> ' + local + 'alternate',
        local + 'relay -> ' + local + 'relay.fn@5:34',
        local + 'relay.fn@5:34 -> ' + local + 'relay.fn@5:63',
        local + 'relay.fn@5:63 -> ' + local + 'goal',
        local + 'capture -> ' + local + 'goal',
        local + 'group.fn@8:35 -> ' + local + 'goal',
        local + 'group.alternate@8:52 -> ' + local + 'goal',
        local + 'store.fn@9:54 -> ' + local + 'goal',
      ],
      ({ graph }) => {
        const callback =
          'rel:CALLS:' + local + 'relay.fn@5:34->' + local + 'relay.fn@5:63:6:42:6:46';
        assert.ok([...graph.iterRelationshipsByType('CALLS')].some((edge) => edge.id === callback));
        assert.ok(![...graph.iterNodes()].some((node) => node.id.startsWith(local + 'capture.')));
      },
    );
  });

  test(
    'follows a sole anonymous argument through an immediate parameter call in ' + ext,
    async () => {
      const app = 'app.' + ext;
      const local = 'Function:' + app + ':';
      const empty = ext === 'ts' ? '([] as const)' : '/** @type {const} */([])';
      await assertCachedCalls(
        {
          [app]: `function goal() { return 1; }
function alternate() { return 2; }
function cb() { return 3; }
export function direct() { ((cb) => cb())(() => goal()); }
export function delegated() { return (function (cb) { return cb(); })(function () { return goal(); }); }
export function twins() { return (cb => cb())(() => 1) + ((cb) => cb?.())(() => 2); }
export function ordinary(fn) { return fn(() => 1); }
export function conditional(flag) { return ((cb) => cb())(flag ? () => 1 : () => 2); }
export function swapped() { return ((cb) => { cb = alternate; return cb(); })(() => 1 + 2); }
export function spread() { return ((a, cb) => cb())(...${empty}, () => 1, () => 2); }
export function dynamic() { return ((cb) => { eval('cb = alternate'); return cb(); })(() => 1); }
export function other() { return cb(); }
function fn_3_42() { return 4; }
export function decoy() { return fn_3_42(); }`,
        },
        [
          local + 'direct -> ' + local + 'direct.fn@3:28',
          local + 'direct.fn@3:28 -> ' + local + 'direct.fn@3:42',
          local + 'direct.fn@3:42 -> ' + local + 'goal',
          local + 'delegated -> ' + local + 'delegated.fn@4:38',
          local + 'delegated.fn@4:38 -> ' + local + 'delegated.fn@4:70',
          local + 'delegated.fn@4:70 -> ' + local + 'goal',
          local + 'twins -> ' + local + 'twins.fn@5:34',
          local + 'twins.fn@5:34 -> ' + local + 'twins.fn@5:46',
          local + 'twins -> ' + local + 'twins.fn@5:58',
          local + 'twins.fn@5:58 -> ' + local + 'twins.fn@5:74',
          local + 'conditional -> ' + local + 'conditional.fn@7:44',
          local + 'swapped -> ' + local + 'swapped.fn@8:36',
          local + 'swapped.fn@8:36 -> ' + local + 'alternate',
          local + 'spread -> ' + local + 'spread.fn@9:35',
          local + 'dynamic -> ' + local + 'dynamic.fn@10:36',
          local + 'other -> ' + local + 'cb',
          local + 'decoy -> ' + local + 'fn_3_42',
        ],
      );
    },
  );

  test('directly invoked factory results survive replay in ' + ext, async () => {
    const app = 'app.' + ext;
    const factory = 'factory.' + ext;
    const local = 'Function:' + app + ':';
    const imported = 'Function:' + factory + ':create';
    await assertCachedCalls(
      {
        [factory]: 'export const create = function () { return function (x) { return x; }; };',
        [app]: `import { create as factory } from './factory.js';
const create = () => { return () => 0; };
const conditional = flag => { if (flag) return () => 1; return () => 2; };
const load = () => { return function task() {}; };
export function invoke() { return factory()(2); }
export function choose(flag) { return conditional(flag)(); }
export function shadow(factory) { return factory()(); }
export function inspect() { return load(); }
export function call() { return load()(); }`,
      },
      [
        local + 'invoke -> ' + imported,
        local + 'invoke -> ' + imported + '.fn@0:43',
        local + 'choose -> ' + local + 'conditional',
        local + 'inspect -> ' + local + 'load',
        local + 'call -> ' + local + 'load',
        local + 'call -> ' + local + 'load.task@3:28',
      ],
    );
  });

  test(
    'requires an exact namespace factory before invoking its returned function in ' + ext,
    async () => {
      const app = 'app.' + ext;
      const factory = 'factory.' + ext;
      const local = 'Function:' + app + ':';
      const create = ' -> Function:' + factory + ':create';
      const inner = create + '.inner@0:24';
      const erased =
        ext === 'ts'
          ? "import type * as types from './factory.js'; export function bad() { return types.create()(); }"
          : '';
      await assertCachedCalls(
        {
          [factory]: 'export const create=()=>function inner(){return 1;};',
          ['decoy.' + ext]: 'export const create=()=>function inner(){return 2;};',
          ['barrel.' + ext]: "export { create as run } from './factory.js';",
          ['clash.' + ext]: "export * from './factory.js'; export * from './decoy.js';",
          [app]: `import * as kit from './factory.js';
import * as b from './barrel.js';
import * as m from './clash.js';
export function direct() { return kit.create()(); }
export function saved() { const f = kit.create(); return f(); }
export function literal() { return kit['create']()(); }
export function renamed() { return b.run()(); }
export function hidden(kit) { return kit.create()(); }
export function computed(k) { return kit[k]()(); }
export function ambiguous() { return m.create()(); }
export function inspect() { const f = kit.create(); function shadow(f) { return f(); } return f; }
${erased}`,
        },
        [
          local + 'direct' + create,
          local + 'direct' + inner,
          local + 'saved' + create,
          local + 'saved' + inner,
          local + 'literal' + create,
          local + 'literal' + inner,
          local + 'renamed' + create,
          local + 'renamed' + inner,
          local + 'inspect' + create,
        ],
      );
    },
  );

  test('keeps returned names private to each arrow factory in ' + ext, async () => {
    const app = 'app.' + ext;
    const local = 'Function:' + app + ':';
    await assertCachedCalls(
      {
        [app]: `function x() { return 1; }
function y() { return 2; }
function inner() { return 3; }
export const a = () => function inner() { return x(); }; export const b = () => function inner() { return y(); };
export function other() { return inner(); }
export function first() { return a()(); }
export function second() { return b()(); }
export function shadow(a) { return a()(); }
export function inspect() { return a(); }`,
      },
      [
        local + 'a.inner@3:23 -> ' + local + 'x',
        local + 'b.inner@3:80 -> ' + local + 'y',
        local + 'other -> ' + local + 'inner',
        local + 'first -> ' + local + 'a',
        local + 'first -> ' + local + 'a.inner@3:23',
        local + 'second -> ' + local + 'b',
        local + 'second -> ' + local + 'b.inner@3:80',
        local + 'inspect -> ' + local + 'a',
      ],
    );
  });

  test('resolves saved factory results by declaration and call site in ' + ext, async () => {
    const app = 'app.' + ext;
    const factory = 'factory.' + ext;
    const local = 'Function:' + app + ':';
    const create = ' -> Function:' + factory + ':create';
    const alternate = ' -> Function:' + factory + ':alternate';
    const first = create + '.inner@0:28';
    const second = alternate + '.inner@1:31';
    await assertCachedCalls(
      {
        [factory]: `export const create = () => function inner() { return 1; };
export const alternate = () => function inner() { return 2; };`,
        [app]: `import { create as start, alternate } from './factory.js';
function one() { return 9; }
export function nested() {
  const one = start();
  return () => one();
}
export function scoped() {
  const one = (start());
  { const one = alternate(); one(); }
  return one?.();
}
export function twins() { const one = start(), other = alternate(); return one() + other(); }
export function copied() {
  const one = start(), second = one, third = second;
  { const one = alternate(); return third(); }
}
export function replaced() {
  const one = start();
  let next = one;
  next = alternate();
  return next();
}
export function shadow(start) { const one = start(); return one(); }
export function blocked() { const one = start(); return ((one) => one())(() => 5); }
export function mutable() { let one = start(); one = alternate(); return one(); }
export function inspect() { const one = start(); return one; }
export function outer() { return one(); }`,
      },
      [
        local + 'nested' + create,
        local + 'nested.fn@4:9' + first,
        local + 'scoped' + create,
        local + 'scoped' + alternate,
        local + 'scoped' + first,
        local + 'scoped' + second,
        local + 'twins' + create,
        local + 'twins' + alternate,
        local + 'twins' + first,
        local + 'twins' + second,
        local + 'copied' + create,
        local + 'copied' + first,
        local + 'copied' + alternate,
        local + 'replaced' + create,
        local + 'replaced' + alternate,
        local + 'blocked' + create,
        local + 'blocked -> ' + local + 'blocked.fn@23:57',
        local + 'blocked.fn@23:57 -> ' + local + 'blocked.fn@23:73',
        local + 'mutable' + create,
        local + 'mutable' + alternate,
        local + 'inspect' + create,
        local + 'outer -> ' + local + 'one',
      ],
      ({ graph }) => {
        // The immediate call targets the arrow. Its parameter hides the saved result.
        const caller = local + 'blocked';
        const calls = new Set([...graph.iterRelationshipsByType('CALLS')].map((edge) => edge.id));
        assert.ok(calls.has(`rel:CALLS:${caller}->${caller}.fn@23:57:24:56:24:81`));
        assert.ok(calls.has(`rel:CALLS:${caller}.fn@23:57->${caller}.fn@23:73:24:66:24:71`));
      },
    );
  });

  test('only follows an unchanged named factory in ' + ext, async () => {
    const file = 'factory.' + ext;
    const owner = 'Function:' + file + ':';
    await assertCachedCalls(
      {
        [file]: `function other() { return () => 9; }
function create() { return () => 2; }
function swap() { create = other; }
function changed() { return create()(); }
function choose(replace) {
  function create() { return () => 4; }
  if (replace) create = other;
  const value = create(); return value();
}
function stable() {
  function create() { return () => 1; }
  const value = create(); return value();
}`,
      },
      [
        owner + 'changed -> ' + owner + 'create',
        owner + 'choose -> ' + owner + 'choose.create@5:2',
        owner + 'choose -> ' + owner + 'other',
        owner + 'stable -> ' + owner + 'stable.create@10:2',
        owner + 'stable -> ' + owner + 'stable.create@10:2.fn@10:29',
      ],
    );
  });

  test('invalidates copied results at nested assignment targets in ' + ext, async () => {
    const asserted =
      ext === 'ts'
        ? `export function list() { const one = make(); let next = one; [next!] = [() => 2]; return next(); }
export function pair() { const one = make(); let next = one; ({ x: next! } = { x: () => 2 }); return next(); }`
        : '';
    const source = `const make = () => function first() { return 1; };
export function plain() { const one = make(); let next = one; [...[next]] = [() => 2]; return next(); }
export function gap() { const one = make(); let next = one; [... /* gap */ [next]] = [() => 2]; return next(); }
export function shadow() {
  const one = make(); let next = one;
  { let next = one; [... /* gap */ [next]] = [() => 2]; }
  return next();
}
${asserted}`;
    const files = { ['app.' + ext]: source, ['decoy.' + ext]: source + '\nvoid "bind";' };
    const names = ['plain', 'gap', 'shadow', ...(asserted ? ['list', 'pair'] : [])];
    await assertCachedCalls(
      files,
      Object.keys(files).flatMap((file) => {
        const local = 'Function:' + file + ':';
        return [
          ...names.map((name) => local + name + ' -> ' + local + 'make'),
          local + 'shadow -> ' + local + 'make.first@0:19',
        ];
      }),
    );
  });

  test('generators and closures keep the exact caller after replay in ' + ext, async () => {
    const app = 'app.' + ext;
    const owner = 'owner.' + ext;
    const local = 'Function:' + app + ':';
    const method = ' -> Method:' + owner + ':Owner.run#0';
    await assertCachedCalls(
      {
        [owner]: `export class Owner { run() { return 1; } }
export class Other { run() { return 2; } }
`,
        [app]: `import { Owner } from './owner.js';
export function callbacks() {
  const value = new Owner();
  return [
    () => value.run(),
    function () { value.run(); },
    () => value.run(),
  ];
}
export function nested() {
  const value = new Owner();
  return () => () => value.run();
}
export function assignment() {
  const value = new Owner();
  let get = () => 1;
  get = () => value.run();
  return get;
}
export function eager() {
  const value = new Owner();
  return [value.run()];
}
export function returnedGenerator() {
  const value = new Owner();
  return function* () { yield value.run(); };
}
export function namedGenerator() {
  const value = new Owner();
  return function* go() { yield value.run(); };
}
export function more() {
  const value = new Owner();
  return [function* () { yield value.run(); }];
}

function go() { return 0; }
export function outside() { return go(); }`,
      },
      [
        ...[
          'callbacks',
          'nested',
          'assignment',
          'eager',
          'returnedGenerator',
          'namedGenerator',
          'more',
        ].map((name) => local + name + ' -> Class:' + owner + ':Owner'),
        local + 'callbacks.fn@4:4' + method,
        local + 'callbacks.fn@5:4' + method,
        local + 'callbacks.fn@6:4' + method,
        local + 'nested.fn@11:9.fn@11:15' + method,
        local + 'assignment.fn@16:8' + method,
        local + 'eager' + method,
        local + 'returnedGenerator.fn@25:9' + method,
        local + 'namedGenerator.go@29:9' + method,
        local + 'more.fn@33:10' + method,
        local + 'outside -> ' + local + 'go',
      ],
    );
  });
}

test('stand-alone calls require lexical visibility through a dynamic environment', async () => {
  const f = 'Function:dynamic.js:';
  await assertCachedCalls(
    {
      'dynamic.js': `function run(){return 1;}
function plain(){return run();}
function indirect(){eval?.('');return run();}
function wrapped(){(0, eval)('');return run();}
function inside(table){with(table)return run();}
function direct(text){eval(text);return run();}
function before(text){run();eval(text);}
function scoped(table){with(table){function run(){return 2;}return run();}}
function strict(text){"use strict";eval(text);return run();}
function operand(){with(run()){}}
function step(text){for(let i=0;i<1;run(),i++) eval(text);}
function body(text){for(let i=0;i<2;i++){run();eval(text);}}
function nested(text){return eval((eval(text),run()));}
function invoke(){return eval(run());}
function mounted(table){with(table){var run=()=>2;return run();}}
function earlier(text){run();for(let i=0;i<2;i++){eval(text);}}
function block(text){if(text){run();}eval(text);}
function first(text){return eval((run(),eval(text)));}
function init(text){for(let i=run();i<2;i++){eval(text);}}
function late(text){for(let i=eval(text),j=run();false;){}}
function early(text){for(let i=run(),j=eval(text);false;){}}
function comma(text){for(eval(text),run();false;){}}
function captured(text){const task=()=>run();eval(text);return task;}
`,
    },
    [
      ...[
        'plain',
        'indirect',
        'wrapped',
        'before',
        'strict',
        'operand',
        'invoke',
        'earlier',
        'block',
        'first',
        'init',
        'early',
      ].map((fn) => f + fn + ' -> ' + f + 'run'),
      f + 'scoped -> ' + f + 'scoped.run@7:35',
    ],
  );
});

test('saved closures respect dynamic name lookup in sloppy scripts', async () => {
  const owner = 'Function:script.js:';
  const first = ' -> ' + owner + 'start.first@0:20';
  await assertCachedCalls(
    {
      'script.js': `const start = () => function first() { return 1; };
const saved = start();
function shadow() { with ({ saved: () => 2 }) return saved(); }
function captured() { with ({ saved: () => 2 }) { return () => saved(); } }
function direct() { (/* direct */ eval)('var saved = () => 2'); return saved(); }
function nested() { eval('var saved = () => 2'); return () => saved(); }
function copied() { const copy = saved; return () => { eval('var copy = () => 2'); return copy(); }; }
function assigned(values) { with (values) { const f = start(); return f(); } }
function immediate(values) { with (values) return start()(); }
function tagged(values) { with (values) return saved\`x\`; }
function early() { const answer = saved(); eval('var saved = () => 2'); return answer; }
function ordinary() { return saved(); }
function strict() { 'use strict'; eval('var saved = () => 2'); return saved(); }
function indirect() { (0, eval)('void 0'); return saved(); }
function optional() { eval?.('void 0'); return saved(); }
function number() { eval(42); return saved(); }
function lexical() { const f = start(); eval('var other = 0'); return f(); }
function nestedProducer(code) { function inner() { const f = start(); return f(); } eval(code); return inner(); }
function argument() { return eval(saved()); }
function fromWith(table) { with (table) { const a = saved, b = a; return b(); } }
function fromEval(src) { eval(src); const a = saved, b = a; return b(); }
function fromOrdinary() { const a = saved, b = a; return b(); }
function firstCopy(src) { const a = saved; eval(src); const b = a; return b(); }
function copiedInside() { const a = saved; return function inner(src) { eval(src); const b = a; return b(); }; }
function declared() { return () => 1; }
function ordinaryProducer() { return declared()(); }
function withProducer(values) { with (values) return declared()(); }
function evalProducer(code) { eval(code); return declared()(); }
function local(values) { with (values) { const start = () => () => 2; return start()(); } }
function lateInit(src) { for (let i = eval(src), j = saved(); false;) {} }
function earlyInit(src) { for (let i = saved(), j = eval(src); false;) {} }
function overwritten(src) { let go = saved; eval(src); return go(); }
function copiedFunction(src) { eval(src); const go = declared; return go(); }
function earlierFunction(src) { const go = declared; eval(src); return go(); }
function copiedProducer(src) { eval(src); const go = declared; return go()(); }
function maskedProducer(table) { with(table) { const go = declared; return go()(); } }
function maskedCopy(table) { with(table) { const go = declared; return go(); } }`,
      'esm.mjs': `const make = () => () => 1;
const saved = make();
function call() { eval('var saved = () => 2'); return saved(); }`,
    },
    [
      'File:script.js -> ' + owner + 'start',
      owner + 'early' + first,
      owner + 'earlyInit' + first,
      owner + 'earlierFunction -> ' + owner + 'declared',
      owner + 'ordinary' + first,
      owner + 'strict' + first,
      owner + 'indirect' + first,
      owner + 'optional' + first,
      owner + 'number' + first,
      owner + 'lexical -> ' + owner + 'start',
      owner + 'lexical' + first,
      owner + 'nestedProducer -> ' + owner + 'nestedProducer.inner@17:32',
      owner + 'argument' + first,
      owner + 'fromOrdinary' + first,
      owner + 'firstCopy' + first,
      owner + 'ordinaryProducer -> ' + owner + 'declared',
      owner + 'ordinaryProducer -> ' + owner + 'declared.fn@24:29',
      owner + 'local -> ' + owner + 'local.start@28:41',
      owner + 'local -> ' + owner + 'local.start@28:55.fn@28:61',
      'File:esm.mjs -> Function:esm.mjs:make',
      'Function:esm.mjs:call -> Function:esm.mjs:make.fn@0:19',
    ],
  );
});
