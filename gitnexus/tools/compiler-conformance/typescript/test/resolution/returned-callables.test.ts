import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { compareProject } from '../../check.mjs';

test('generic factory calls and their returned closures have distinct exact spans', async () => {
  const root = path.resolve(
    import.meta.dirname,
    '../../../../../test/fixtures/compiler-conformance/typescript-returned-callables',
  );
  const result = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(result.counts.CALLS, 4);
});

for (const ext of ['js', 'ts']) {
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
