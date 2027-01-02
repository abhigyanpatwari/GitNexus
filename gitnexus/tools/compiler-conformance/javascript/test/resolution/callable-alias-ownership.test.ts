import { it } from 'node:test';
import { assertCachedCalls, assertCallAt } from '../../../support/cached-calls.js';

for (const extension of ['js', 'ts']) {
  const app = 'app.' + extension;
  const provider = 'provider.' + extension;
  const call = (from: string, to: string, file = app) =>
    'Function:' + file + ':' + from + ' -> Function:' + file + ':' + to;

  it('selects the imported class before unrelated qualified methods in ' + app, async () => {
    const method = (caller: string, owner: string) =>
      'Function:' + app + ':' + caller + ' -> Method:' + provider + ':' + owner + '.act#0';
    await assertCachedCalls(
      {
        [provider]: `export class Store { static act() { return 1; } }
export class Exact { static act() { return 2; } }`,
        ['decoy.' + extension]: `export class Alias { static act() { return 3; } }
export class Exact { static act() { return 4; } }
export class Missing { static act() { return 5; } }`,
        [app]: `import { Store as Alias, Store as Plain, Exact } from './provider.js';
export function renamed() { const fn = Alias.act.bind(Alias); return fn(); }
export function control() { const fn = Plain.act.bind(Plain); return fn(); }
export function exact() { const fn = Exact.act.bind(Exact); return fn(); }
export function shadow(Alias) { const fn = Alias.act.bind(Alias); return fn(); }`,
        ['broken.' + extension]: `import { Store as Missing } from './missing.js';
export function unresolved() { const fn = Missing.act.bind(Missing); return fn(); }`,
        ['index.' + extension]: "export * from './left.js'; export * from './right.js';",
        ['left.' + extension]: 'export class Store { static act() {} }',
        ['right.' + extension]: 'export class Store { static act() {} }',
        ['ambiguous.' + extension]: `import { Store as Alias } from './index.js';
export function ambiguous() { const fn = Alias.act.bind(Alias); return fn(); }`,
        ...(extension === 'ts'
          ? {
              'type.ts': `import type { Store as Alias } from './provider.js';
export function typeOnly() { const fn = Alias.act.bind(Alias); return fn(); }`,
            }
          : {}),
      },
      [method('renamed', 'Store'), method('control', 'Store'), method('exact', 'Exact')],
    );
  });

  it(
    'preserves the class selected at each bind before and after an assignment in ' + app,
    async () => {
      const hint = extension === 'ts' ? ': typeof First | typeof Second' : '';
      const annotation = extension === 'js' ? '/** @type {typeof First | typeof Second} */' : '';
      await assertCachedCalls(
        {
          [provider]: `export class Base { static run() { return 1; } }
export class First extends Base { static first = 1; run() { return 2; } }
export class Second { static second = 1; static run() { return 3; } }`,
          [app]: `import { First, Second } from './provider.js';
const Copy = First;
export function copied() { const f = Copy.run.bind(Copy); return f(); }
export function stable() { let local = First; const f = local.run.bind(local); return f(); }
export function earlier() {
  ${annotation}
  let local${hint} = First;
  const f = local.run.bind(local);
  local = Second;
  return f();
}
export function later() {
  ${annotation}
  let local${hint} = First;
  local = Second;
  const f = local.run.bind(local);
  return f();
}
export function conditional(flag = false) {
  ${annotation}
  let local${hint} = First;
  if (flag) local = Second;
  const f = local.run.bind(local);
  return f();
}
export function instance() { const v = new First(); const c = v; const f = c.run.bind(c); return f(); }`,
        },
        [
          ...['copied', 'stable', 'earlier'].map(
            (name) => 'Function:' + app + ':' + name + ' -> Method:' + provider + ':Base.run#0',
          ),
          'Function:' + app + ':later -> Method:' + provider + ':Second.run#0',
          'Function:' + app + ':instance -> Class:' + provider + ':First',
          'Function:' + app + ':instance -> Method:' + provider + ':First.run#0',
        ],
      );
    },
  );

  it('keeps inherited static and instance targets distinct through bind in ' + app, async () => {
    const target = (caller: string, owner: string) =>
      'Function:' + app + ':' + caller + ' -> Method:' + provider + ':' + owner + '.run#0';
    await assertCachedCalls(
      {
        [provider]: `export class Base { static run() { return 1; } }
export class Child extends Base { run() { return 2; } }
export class Parent { run() { return 3; } }
export class Sub extends Parent { static run() { return 4; } }`,
        [app]: `import { Child as C, Sub } from './provider.js';
export function inheritedStatic() { const fn = C.run.bind(C); return fn(); }
export function inheritedInstance() { const c = new Sub(); const fn = c.run.bind(c); return fn(); }
export function directStatic() { const fn = Sub.run.bind(Sub); return fn(); }
export function directInstance() { const c = new C(); const fn = c.run.bind(c); return fn(); }`,
      },
      [
        target('inheritedStatic', 'Base'),
        target('inheritedInstance', 'Parent'),
        target('directStatic', 'Sub'),
        target('directInstance', 'Child'),
        'Function:' + app + ':inheritedInstance -> Class:' + provider + ':Sub',
        'Function:' + app + ':directInstance -> Class:' + provider + ':Child',
      ],
    );
  });

  it('invalidates only later extractions after a grouped or pattern write in ' + app, async () => {
    await assertCachedCalls(
      {
        [app]: `function first() { return 1; }
function second() { return 2; }
export function before() { const x = { run: first }; const f = x.run; (x.run) = second; return f(); }
export function afterGroup() { const x = { run: first }; (x.run) = second; const f = x.run; return f(); }
export function afterPattern() { const x = { run: first }; ({ newRun: x.run } = { newRun: second }); const f = x.run; return f(); }
export function afterDirect() { const x = { run: first }; x.run = second; const f = x.run; return f(); }
export function afterQuoted() { const x = { run: first }; (x['run']) = second; const f = x.run; return f(); }
export function reassigned(flag) { const x = { run: first }; x.run = second; if (flag) x.run = first; const f = x.run; return f(); }
export function otherField(key) { const x = { run: first }; (x[key]) = second; const f = x.run; return f(); }
export function escaped(unknown) { const x = { run: first }; (x.run) = second; unknown(x); const f = x.run; return f(); }
export function grouped(flag) { const x = { run: first }; if (flag) (x.run) = second; const f = x.run; return f(); }
export function object(flag) { const x = { run: first }; if (flag) ({ newRun: x.run } = { newRun: second }); const f = x.run; return f(); }
export function nested(flag) { const x = { run: first }; if (flag) ({ list: [x.run] } = { list: [second] }); const f = x.run; return f(); }
export function computed(flag) { const x = { run: first }; if (flag) (x['run']) = second; const f = x.run; return f(); }
export function fallback(flag) { const x = { run: first }; if (flag) ({ run: x.run = second } = {}); const f = x.run; return f(); }
export function read() { const x = { run: first }; let y; ({ y = x.run } = {}); const f = x.run; return f(); }`,
      },
      [
        call('before', 'first'),
        call('read', 'first'),
        call('afterGroup', 'second'),
        call('afterPattern', 'second'),
        call('afterDirect', 'second'),
        call('afterQuoted', 'second'),
        call('grouped', 'first'),
        call('grouped', 'second'),
        call('computed', 'first'),
        call('computed', 'second'),
      ],
      ({ graph }) => {
        // The branch either retains first or installs second before f is saved.
        for (const [name, span] of [
          ['grouped', '11:110:11:113'],
          ['computed', '14:114:14:117'],
        ] as const) {
          for (const target of ['first', 'second']) {
            assertCallAt(
              graph,
              'Function:' + app + ':' + name,
              'Function:' + app + ':' + target,
              span,
            );
          }
        }
      },
    );
  });

  it('keeps escaped shadows independent of unrelated writes in ' + app, async () => {
    const extra = 'other.' + extension;
    const source = String.raw`function decoy() { return 1; }
function real() { return 2; }
const p = { run: decoy };
export function inner() { const \u0070 = { run: real }; const f = p.run; return f(); }
export function outer() { const f = p.run; return f(); }`;
    await assertCachedCalls(
      { [app]: source, [extra]: source + '\nfunction unrelated(module) { module = 1; }' },
      [
        call('inner', 'real'),
        call('outer', 'decoy'),
        call('inner', 'real', extra),
        call('outer', 'decoy', extra),
      ],
    );
  });
}
