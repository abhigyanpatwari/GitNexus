import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

test('copies a constructor at its initializer, before a later write or a local shadow', async () => {
  await assertCachedCalls(
    {
      'app.js': `class Target {}
class Other {}
const Saved = Target;
const Copy = Saved;
Target = Other;
export function before() { return new Saved(); }
export function chained() { return new Copy(); }
export function nested(Target) { return new Copy(); }
export function opaque(Target) { const Local = Target; return new Local(); }
export function nestedWrite(Target) { Target = Other; return new Saved(); }`,
    },
    ['before', 'chained', 'nested', 'nestedWrite'].map(
      (name) => 'Function:app.js:' + name + ' -> Class:app.js:Target',
    ),
  );
});

test('does not reconstruct a class from a value that could already have changed', async () => {
  const writes = [
    'if (flag) Target = Other;',
    'if (flag) ({ Target } = { Target: Other });',
    'if (flag) [Target] = [Other];',
    'function swap() { Target = Other; }',
    'for (Target of options) {}',
  ];
  const files = Object.fromEntries(
    writes.map((write, i) => [
      'case' + i + '.js',
      `export function build(flag, options) {
  class Target {}
  class Other {}
  ${write}
  const Alias = Target;
  return new Alias();
}`,
    ]),
  );
  await assertCachedCalls(files, []);
});

test('a qualified alias in a reopened namespace cannot bind a private namesake', async () => {
  await assertCachedCalls(
    {
      'app.ts': `namespace Local {
  export function work() { return 1; }
}
namespace Local {
  const work = () => 3;
  export function inner() { const copy = Local.work; return copy(); }
}`,
    },
    ['Function:app.ts:Local.inner -> Function:app.ts:Local.work'],
  );
});

test('namespace calls ignore writes to other receivers with the same member name', async () => {
  await assertCachedCalls(
    {
      'app.ts': `namespace Tools { export const open = () => 1; }
namespace Other { export function open() { return 2; } }
namespace Changed { export let open = () => 3; }
function wrong() { return 4; }
const item = { open: () => 5 };
item.open = wrong;
export function stable() { return Tools.open(); }
export function member() { return Other.open(); }
export function uncertain(flag: boolean) {
  if (flag) Changed.open = wrong;
  return Changed.open();
}`,
    },
    [
      'Function:app.ts:stable -> Function:app.ts:Tools.open',
      'Function:app.ts:member -> Function:app.ts:Other.open',
    ],
  );
});

test('only an adjacent assignment to this namespace and key proves its new callable', async () => {
  await assertCachedCalls(
    {
      'app.ts': `namespace A { export let open = () => 1; export let close = () => 0; }
namespace B { export let open = () => 2; }
function one() { return 3; }
function two() { return 4; }
function wrong() { return 5; }
export const decoy = { open: wrong };
export function first() { A.open = one; return A.open(); }
export function second() { B.open = two; return B.open(); }
export function other() { A.open = wrong; return B.open(); }
export function another() { A.close = wrong; return A.open(); }
export function changed(flag: boolean) { if (flag) A.open = wrong; return A.open(); }`,
    },
    [
      'Function:app.ts:first -> Function:app.ts:one',
      'Function:app.ts:second -> Function:app.ts:two',
    ],
  );
});
