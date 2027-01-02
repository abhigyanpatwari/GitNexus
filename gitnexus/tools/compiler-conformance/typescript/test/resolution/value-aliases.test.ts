import { test } from 'node:test';
import { compilerReport } from '../../compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';

test('uses exported copy signatures and withholds calls to reassigned live values', async () => {
  await assertCachedCalls(
    {
      'library.ts': `function normal(n:number) { return n; }
function other(n:number) { return -n; }
export const ordinary = normal;
export const wider: (n:number, flag:boolean) => number = normal;
export let current: (n:number) => number = normal;
export function setOther() { current = other; }`,
      'barrel.ts': "export type { wider } from './library.js';",
      'type-only.ts': `import type { ordinary } from './library.js';
import { wider } from './barrel.js';
import * as ns from './barrel.js';
export function only() { return ordinary(1); }
export function via() { return wider(1, true); }
export function viaNs() { return ns.wider(1, true); }`,
      'app.ts': `import { ordinary, wider, current } from './library.js';
import * as lib from './library.js';
const local: (n:number, flag:boolean) => number = ordinary;
const copied = local;
const fromNamespace: (n:number, flag:boolean) => number = lib.ordinary;
export function direct() { return wider(1, true); }
export function qualified() { return lib.wider(2, false); }
export function nested() { return local(3, false); }
export function saved() { return copied(4, true); }
export function savedQualified() { return fromNamespace(5, true); }
export function changing() { return current(6); }
export function changingQualified() { return lib.current(7); }
export function absent() { return wider(1); }
export function absentNs() { return lib.wider(2); }
export function absentCopy() { return local(3); }
export function wrong() { return wider(4, "invalid"); }
export function wrongNs() { return lib.wider(5, "invalid"); }`,
    },
    ['direct', 'qualified', 'nested', 'saved', 'savedQualified'].map(
      (name) => `Function:app.ts:${name} -> Function:library.ts:normal`,
    ),
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:13:34 TS2554',
          'app.ts:14:40 TS2554',
          'app.ts:15:38 TS2554',
          'app.ts:16:42 TS2345',
          'app.ts:17:48 TS2345',
          'type-only.ts:4:32 TS1361',
          'type-only.ts:5:31 TS1362',
          'type-only.ts:6:36 TS2339',
        ]);
    },
  );
});

test('preserves the original function through mixed JS and TS export copies', async () => {
  await assertCachedCalls(
    {
      'origin.js': `export function work(){return 1;}
export const chosen = work;`,
      'bridge.ts': `import { chosen } from './origin.js';
import * as lib from './origin.js';
export const direct = chosen;
export const qualified = lib.chosen;
export { chosen as option } from './origin.js';`,
      'app.js': `import { direct } from './bridge.js';
import * as ns from './bridge.js';
function work(){return 2;}
export function named(){return direct();}
export function qualified(){return ns.qualified();}
export function renamed(){const save = ns.option;return save();}
export function local(){const direct = work;return direct();}`,
      'typed.ts': `import { chosen } from './origin.js';
export function call(){const copy = chosen;return copy();}`,
    },
    [
      ...['named', 'qualified', 'renamed'].map(
        (name) => `Function:app.js:${name} -> Function:origin.js:work`,
      ),
      'Function:app.js:local -> Function:app.js:work',
      'Function:typed.ts:call -> Function:origin.js:work',
    ],
  );
});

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
