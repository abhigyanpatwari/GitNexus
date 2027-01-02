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
        ['direct', 'fn@12:34', '13:34:13:66'],
        ['enclosed', 'choose@13:37', '14:37:14:75'],
        ['asyncCall', 'fn@14:37', '15:37:15:75'],
        ['lazy', 'choose@15:32', '16:32:16:70'],
        ['defaults', 'fn@16:33', '17:33:17:65'],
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
export function generator() { return (function* choose(){ yield goal(); })(); }
export function direct() { return function () { return goal(); }(); }
export function enclosed() { return (function choose() { return goal(); }()); }
export function asyncCall() { return async function () { return goal(); }(); }
export function lazy() { return function* choose() { yield goal(); }(); }
export function defaults(value = function () { return goal(); }()) { return value; }
export function nestedBody() { return function () { return function () { return goal(); }(); }(); }`,
        },
        [
          local + 'external -> ' + local + 'choose',
          local + 'nestedBody -> ' + local + 'nestedBody.fn@17:38',
          local + 'nestedBody.fn@17:38 -> ' + local + 'nestedBody.fn@17:38.fn@17:59',
          local + 'nestedBody.fn@17:38.fn@17:59 -> ' + local + 'goal',
          ...invocations.flatMap(([owner, target]) => [
            local + owner + ' -> ' + local + owner + '.' + target,
            local + owner + '.' + target + ' -> ' + local + 'goal',
          ]),
        ],
        ({ graph, repoPath, usedWorkerPool }) => {
          const calls = new Set([...graph.iterRelationshipsByType('CALLS')].map((edge) => edge.id));
          for (const [owner, target, span] of invocations) {
            const caller = local + owner;
            assert.ok(calls.has(`rel:CALLS:${caller}->${caller}.${target}:${span}`));
          }
          assert.ok(![...graph.iterNodes()].some((node) => node.id.startsWith(local + 'mapped.')));
          if (ext === 'ts' && usedWorkerPool) {
            const { publishedCalls } = compilerReport(repoPath);
            for (const [, target, span] of invocations) {
              const [line, col] = target.split('@')[1].split(':');
              const selected = publishedCalls.find(({ start, end }) => start + ':' + end === span);
              assert.equal(selected?.target, app + '#' + (Number(line) + 1) + ':' + col);
            }
          }
        },
      );
    },
  );

  test('keeps immediate private names distinct from the module binding in ' + ext, async () => {
    const app = 'app.' + ext;
    const local = 'Function:' + app + ':';
    const owner = 'Class:' + app + ':Holder';
    await assertCachedCalls(
      {
        [app]: `function choose() { return 0; }
function left() { return 1; }
function right() { return 2; }
(function choose(){ return left(); }()); (function choose(){ return right(); }());
export function outside() { return choose(); }
export class Holder {
  static a = function choose(){ return left(); }();
  static b = (function choose(){ return right(); })();
}`,
      },
      [
        'File:' + app + ' -> ' + local + 'choose@3:1',
        'File:' + app + ' -> ' + local + 'choose@3:42',
        local + 'choose@3:1 -> ' + local + 'left',
        local + 'choose@3:42 -> ' + local + 'right',
        owner + ' -> ' + local + 'Holder.choose@6:13',
        owner + ' -> ' + local + 'Holder.choose@7:14',
        local + 'Holder.choose@6:13 -> ' + local + 'left',
        local + 'Holder.choose@7:14 -> ' + local + 'right',
        local + 'outside -> ' + local + 'choose',
      ],
      ({ graph }) => {
        for (const col of [1, 42]) {
          const expression = graph.getNode(local + 'choose@3:' + col);
          assert.equal(expression?.properties.name, 'choose');
          assert.equal(expression?.properties.startColumn, col);
        }
      },
    );
  });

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
export function decoy() { return fn_3_42(); }
export function relay() { return function (cb) { return cb(); }(function () { return goal() }); }`,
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
          local + 'relay -> ' + local + 'relay.fn@14:33',
          local + 'relay.fn@14:33 -> ' + local + 'relay.fn@14:64',
          local + 'relay.fn@14:64 -> ' + local + 'goal',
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

for (const ext of ['js', 'ts']) {
  test('checks initialization across blocks but skips deferred callers in ' + ext, async () => {
    const app = 'app.' + ext;
    const fn = 'Function:' + app + ':';
    const from = (name: string) => fn + name + ' -> ' + fn;
    await assertCachedCalls(
      {
        [app]: `export function early(){
  { const saved=make(); saved() }
  const later=()=>1
  function make(){return later}
}
export function ready(){
  const later=()=>2
  { const later=()=>3; const saved=make(); saved() }
  function make(){return later}
}
export function deferred(){
  function run(){const saved=make(); return saved()}
  const later=()=>4
  function make(){return later}
  return run()
}`,
      },
      [
        from('early') + 'early.make@3:2',
        from('ready') + 'ready.make@8:2',
        from('ready') + 'ready.later@6:2',
        from('deferred') + 'deferred.run@11:2',
        from('deferred.run@11:2') + 'deferred.make@13:2',
        from('deferred.run@11:2') + 'deferred.later@12:2',
      ],
      ({ graph }) => {
        const edge = 'rel:CALLS:' + fn + 'ready->' + fn + 'ready.later@6:2:8:43:8:50';
        assert.equal(graph.getRelationship(edge)?.reason, 'returned-callable');
      },
    );
  });

  test('selects returned declarations across files and blocks stale values in ' + ext, async () => {
    const app = 'app.' + ext;
    const lib = 'src.' + ext;
    const other = 'other.' + ext;
    const use = 'Function:' + app + ':';
    const source = ' -> Function:' + lib + ':';
    const local = 'Function:' + other + ':';
    await assertCachedCalls(
      {
        [app]: `export function invoke() { return make()() + pick()()() }
import {make,pick,chosen} from './src.js'
export function saved(){const v=chosen();return v()}`,
        [lib]: `function target(){return 1}
export function make(){return target}
export function pick(){return make}
export const chosen=()=>target`,
        [other]: `function other(){return 1}
function first(){return 2}
let current = first
function pick(){return current}
export function write(){current=other}
export function read(){return pick()()}
export function early(){const result=factory();const later=()=>1;function factory(){return later}return result()}`,
      },
      [
        use + 'invoke' + source + 'pick',
        use + 'invoke' + source + 'make',
        use + 'invoke' + source + 'make',
        use + 'invoke' + source + 'target',
        use + 'invoke' + source + 'target',
        use + 'saved' + source + 'chosen',
        use + 'saved' + source + 'target',
        local + 'early -> ' + local + 'early.factory@6:65',
        local + 'read -> ' + local + 'pick',
      ],
      ({ graph }) => {
        for (const [caller, name, span] of [
          ['invoke', 'target', '1:34:1:42'],
          ['invoke', 'make', '1:45:1:53'],
          ['invoke', 'target', '1:45:1:55'],
          ['saved', 'target', '3:48:3:51'],
        ] as const) {
          const id = 'rel:CALLS:' + use + caller + '->Function:' + lib + ':' + name + ':' + span;
          assert.equal(graph.getRelationship(id)?.reason, 'returned-callable', id);
        }
      },
    );
  });
}

test('checks a returned signature before immediate and saved calls', async () => {
  const fn = 'Function:app.ts:';
  const from = (caller: string) => fn + caller + ' -> ' + fn;
  await assertCachedCalls(
    {
      'app.ts': `function run(){return 1}
function pick(): (v:number)=>number {return run}
export function good(){return pick()(1)}
export function bad(){return pick()()}
export function copy(){const saved=pick();return saved(2)}
export function stale(){const saved=pick();return saved()}`,
    },
    [
      from('good') + 'pick',
      from('good') + 'run',
      from('bad') + 'pick',
      from('copy') + 'pick',
      from('copy') + 'run',
      from('stale') + 'pick',
    ],
    ({ graph, repoPath, usedWorkerPool }) => {
      for (const [owner, span] of [
        ['good', '3:30:3:39'],
        ['copy', '5:49:5:57'],
      ] as const) {
        const id = 'rel:CALLS:' + fn + owner + '->' + fn + 'run:' + span;
        assert.equal(graph.getRelationship(id)?.reason, 'returned-callable', id);
      }
      if (usedWorkerPool) compilerReport(repoPath, ['app.ts:4:29 TS2554', 'app.ts:6:50 TS2554']);
    },
  );
});

test('checks nested returned signatures before immediate and saved calls', async () => {
  const fn = 'Function:app.ts:';
  const from = (caller: string) => fn + caller + ' -> ' + fn;
  await assertCachedCalls(
    {
      'app.ts': `function run(){return 1}
function make(){return run}
function base(): () => (value:number)=>number {return make}
export function direct(){return base()()(1)}
export function missing(){return base()()()}
export function saved(){const a=base();const b=a();return b(1)}
export function wrong(){const a=base();const b=a();return b('no')}
export function renamed(){const a:()=>(value:number,extra:number)=>number=base();return a()(1)}
export function exact(){const a:()=>(value:number,extra:number)=>number=base();return a()(1,2)}
function hidden(): () => void {return make}
export function wrongVoid(){return hidden()()()}
function erased(): () => unknown {return make}
export function wrongUnknown(){return erased()()()}
function mutable(): () => any {return make}
export function allowAny(){return mutable()()('ignored')}`,
    },
    [
      ...['direct', 'missing', 'saved', 'wrong', 'renamed', 'exact'].flatMap((caller) => [
        from(caller) + 'base',
        from(caller) + 'make',
      ]),
      from('direct') + 'run',
      from('saved') + 'run',
      from('exact') + 'run',
      from('wrongVoid') + 'hidden',
      from('wrongVoid') + 'make',
      from('wrongUnknown') + 'erased',
      from('wrongUnknown') + 'make',
      from('allowAny') + 'mutable',
      from('allowAny') + 'make',
      from('allowAny') + 'run',
    ],
    ({ graph, repoPath, usedWorkerPool }) => {
      const edge = 'rel:CALLS:' + fn + 'direct->' + fn + 'run:4:32:4:43';
      assert.equal(graph.getRelationship(edge)?.reason, 'returned-callable');
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:5:33 TS2554',
          'app.ts:7:60 TS2345',
          'app.ts:8:88 TS2554',
          'app.ts:11:35 TS2349',
          'app.ts:13:38 TS2571',
        ]);
    },
  );
});

test('rejects a returned overload even when its implementation accepts the argument', async () => {
  await assertCachedCalls(
    {
      'app.ts': `function read(v:string):string
function read(v:number):number
function read(v:unknown){return v}
function pick(){return read}
export function wrong(){return pick()(false)}
export function valid(){return pick()(42)}`,
    },
    [
      'Function:app.ts:wrong -> Function:app.ts:pick',
      'Function:app.ts:valid -> Function:app.ts:pick',
      'Function:app.ts:valid -> Function:app.ts:read',
    ],
    ({ graph, repoPath, usedWorkerPool }) => {
      const id = 'rel:CALLS:Function:app.ts:valid->Function:app.ts:read:6:31:6:41';
      assert.equal(graph.getRelationship(id)?.reason, 'returned-callable');
      if (usedWorkerPool) compilerReport(repoPath, ['app.ts:5:38 TS2769']);
    },
  );
});
