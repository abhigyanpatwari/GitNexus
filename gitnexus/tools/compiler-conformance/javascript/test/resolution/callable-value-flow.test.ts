import {
  createCallableFixtures,
  callableCallSiteLines,
  callableTargetIds,
} from '../../../../../test/helpers/callable-value-flow.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { registerCallableCases } from '../../../support/callable-value-flow.js';
import { describe, expect, it, runPipelineFromRepo } from '../../../support/fixtures.js';
import { SupportedLanguages } from 'gitnexus-shared';
const PROVIDER_FLOW_CASES = [
  {
    language: SupportedLanguages.JavaScript,
    extension: 'js',
    caller: 'invoke',
    target: 'target',
    source: `
function target() {}
function invoke(callback) { callback(); }
const first = target;
const second = first;
invoke(second);
`,
  },
] as const;

const { runSource } = createCallableFixtures(runPipelineFromRepo);

describe('callable value flow', () => {
  registerCallableCases(PROVIDER_FLOW_CASES);

  for (const file of ['choice.js', 'choice.ts']) {
    it(
      'preserves only reachable callbacks after literal choices and later writes in ' + file,
      async () => {
        const calls = (from: string, to: string) =>
          'Function:' + file + ':' + from + ' -> Function:' + file + ':' + to;
        await assertCachedCalls(
          {
            [file]: `function left() {}
function right() {}
function unused() {}
function consume(fn) { fn(); }
export function direct() { (true ? left : unused)(); }
export function pass() { consume(false ? unused : right); }
export function grouped() { (false || left)(); (true && right)(); }
export function nested() { ((false ? unused : (true && left)))(); }
export function nullish() { (null ?? right)(); }
export function negated() { (!false ? left : unused)(); }
export function number() { const f = -0 ? unused : right; f(); }
export function bigint() { const f = 0n ? unused : left; f(); }
export function empty() { const f = "" ? unused : right; f(); }
export function cooked() { const f = \`abc\` ? left : unused; f(); }
export function unit() { const f = void 0 ? unused : right; f(); }
export function both(flag) { const f = flag ? left : right; f(); }
export function shadow(undefined) { const f = undefined ? left : right; f(); }
export function argument(left) { (true ? left : unused)(); }
export function overwritten() { let f = true ? unused : right; f = left; f(); }
export function overwrittenChoice(flag) { let f = flag ? unused : left; f = right; f(); }
export function uncertain(flag) { let f = false ? unused : left; if (flag) f = right; f(); }
export function removed(callback) { let f = false ? left : unused; f = callback; f(); }
export function nestedTest() { ((false && unused) || left)(); }
export function selectedTest() { const f = (true ? 0 : 1) ? unused : right; f(); }
export function selectedNot() { const f = (true ? !false : false) ? left : unused; f(); }
export function logicalNot() { const f = (false || !false) ? left : unused; f(); }
export function nullishNot() { const f = (!true ?? true) ? unused : right; f(); }
export function opaqueNot(flag) { const f = (true ? !flag : false) ? left : right; f(); }
export function nonNullish(flag) {
  const a = false ?? unused, b = 0 ?? unused, c = '' ?? unused, d = !flag ?? unused;
  if (a) a(); if (b) b(); if (c) c(); if (typeof d === 'function') d();
}
export function evaluate() { const f = void left() ?? right; f(); }`,
          },
          [
            calls('direct', 'left'),
            calls('pass', 'consume'),
            calls('consume', 'right'),
            calls('grouped', 'left'),
            calls('grouped', 'right'),
            calls('nested', 'left'),
            calls('nullish', 'right'),
            calls('negated', 'left'),
            calls('number', 'right'),
            calls('bigint', 'left'),
            calls('empty', 'right'),
            calls('cooked', 'left'),
            calls('unit', 'right'),
            calls('both', 'left'),
            calls('both', 'right'),
            calls('shadow', 'left'),
            calls('shadow', 'right'),
            calls('overwritten', 'left'),
            calls('overwrittenChoice', 'right'),
            calls('uncertain', 'left'),
            calls('uncertain', 'right'),
            calls('nestedTest', 'left'),
            calls('selectedTest', 'right'),
            calls('selectedNot', 'left'),
            calls('logicalNot', 'left'),
            calls('nullishNot', 'right'),
            calls('opaqueNot', 'left'),
            calls('opaqueNot', 'right'),
            calls('evaluate', 'left'),
            calls('evaluate', 'right'),
          ],
        );
      },
    );
  }

  for (const file of ['object.js', 'object.ts']) {
    it('keeps a grouped member store on the lexical receiver in ' + file, async () => {
      const type = file.endsWith('.ts') ? ': { cb: () => void }' : '';
      const fn = (name: string) => 'Function:' + file + ':' + name;
      await assertCachedCalls(
        {
          [file]: `function target() {}
function other() {}
function plain(obj${type}) {
  { const guard = 1; obj.cb = target; }
  const alias = obj.cb; alias();
}
function grouped(obj${type}) {
  { const guard = 2; (obj).cb = target; }
  const alias = obj.cb; alias();
}
function spaced(obj${type}) {
  { const guard = 3; obj /* receiver */ .cb = target; }
  const alias = obj.cb; alias();
}
function hidden(obj${type}) {
  { const obj = { cb: other }; (obj).cb = target; }
  const alias = obj.cb; alias();
}`,
        },
        ['plain', 'grouped', 'spaced'].map((name) => fn(name) + ' -> ' + fn('target')),
      );
    });
  }

  it('keeps each unbraced conditional function in its own script block', async () => {
    const fn = 'Function:arms.cjs:';
    const edge = ' -> ' + fn;
    const branches = ['keep@2:42', 'stable@5:17', 'replace@8:10'];
    const recursive = ['choose@11:14', 'choose@11:50'];
    await assertCachedCalls(
      {
        'arms.cjs': `function original() {}
function local() {}
function keep() { original() } if (false) function keep() { local() }
keep()
function stable() {}
if (true) ; else function stable() { local() }
stable()
function replace() {}
if (true) function replace() { local() }
replace()
function choose() {}
if (choose()) function choose() { choose() } else function choose() { choose() }
if (false) function absent() { local() }
function invoke() { choose(); absent() }`,
      },
      [
        // Only the first choose() evaluates before either arm can replace it.
        // Do not link replace() to its stale declaration or publish absent().
        ...['keep', 'stable', 'choose'].map((name) => 'File:arms.cjs' + edge + name),
        fn + 'keep' + edge + 'original',
        ...[...branches, 'absent'].map((name) => fn + name + edge + 'local'),
        ...recursive.map((name) => fn + name + edge + name),
      ],
      ({ graph }) => {
        for (const name of [...branches, ...recursive]) {
          const [startLine, startColumn] = name.split('@')[1].split(':').map(Number);
          expect(graph.getNode(fn + name)?.properties).toMatchObject({ startLine, startColumn });
        }
      },
    );
  });

  for (const file of ['strict.cjs', 'module.mjs', 'typed.ts']) {
    it('separates colliding block functions by declaration in ' + file, async () => {
      const prologue = file.endsWith('.cjs') ? "'use strict';" : 'export {};';
      const fn = 'Function:' + file + ':';
      const edge = ' -> ' + fn;
      await assertCachedCalls(
        {
          [file]: `${prologue}
function root() {}
function local() {}
function pick() { root() }
if (true) { function pick() { local() } pick() }
pick();
{ function* pick() { local() } pick() }
{ function unique() { local() } unique() }
{ function last() { local() } last() }
const last = () => root();
last();`,
        },
        [
          ...['pick', 'pick@4:12', 'pick@6:2', 'unique', 'last@8:2', 'last'].map(
            (target) => 'File:' + file + edge + target,
          ),
          fn + 'pick' + edge + 'root',
          fn + 'last' + edge + 'root',
          ...['pick@4:12', 'pick@6:2', 'unique', 'last@8:2'].map(
            (caller) => fn + caller + edge + 'local',
          ),
        ],
      );
    });
  }

  it('invalidates block function writes in loop updates and later iterations', async () => {
    const source = `function wrap(x){return x}
function again(){return 1}
function step(){return 1}
function direct(){return 1}
function stable(){return 1}
function start(){return 1}
function unaffected(){return 1}
for (let i=0; i<2; i++) {
  if(i) {const saved=wrap(again);saved();direct()}
  {function again(){return 2} function direct(){return 2}}
  if(false) {function stable(){return 2}}
  stable()
}
for (let i=0; i<1; i++, step()) {function step(){return 2}}
for (let i=start();i<2;i++) { {function start(){return 2}} }
for (let i=0;i<2;i++) {
  function nested(){if(true){function unaffected(){return 2}}}
  unaffected()
}`;
    const files = {
      'loop.cjs': source,
      'strict.cjs': "'use strict';\n" + source,
      'loop.mjs': source,
    };
    const expected = Object.keys(files).flatMap((file) => {
      const targets = ['stable', 'start', 'unaffected', 'wrap'];
      // Only sloppy scripts can replace these bindings. The call above the
      // declaration runs on a later iteration, and the update follows the body.
      if (file !== 'loop.cjs') targets.push('again', 'direct', 'step');
      return targets.map((name) => 'File:' + file + ' -> Function:' + file + ':' + name);
    });
    await assertCachedCalls(files, expected);
  });

  it('keeps block functions in their script variable environment', async () => {
    const body = `function wrap(x){return x}
function a(){return 1}
function keep(){return 3}
const prior=wrap(a);
if(true){function a(){return 2}}
if(true){function prior(){return 2}}
if(false){function keep(){return 2}}
const later=wrap(a);
const safe=wrap(keep);
function before(){return prior()}
function after(){return later()}
function stable(){return safe()}
function hidden(){if(true){function prior(){return 2}}return prior()}
function strict(){'use strict';if(true){function prior(){return 2}}return prior()}
function choose(x){return x}
if(true){function choose(){return a}}
const replaced=choose(keep);
function changed(){return replaced()}
function path(){return 1}
try{throw 0}catch(path){if(true){function path(){return 2}}}
const caught=wrap(path);
function read(){return caught()}`;
    const files = {
      'script.cjs': body,
      'strict.cjs': "'use strict';\n" + body,
      'module.mjs': body,
    };
    const expected = Object.keys(files).flatMap((file) => {
      const fn = 'Function:' + file + ':';
      const edge = ' -> ' + fn;
      const common = [
        'File:' + file + edge + 'wrap',
        fn + 'before' + edge + 'a',
        fn + 'stable' + edge + 'keep',
        fn + 'strict' + edge + 'a',
      ];
      if (file === 'script.cjs') return common;
      return [
        ...common,
        'File:' + file + edge + 'choose',
        fn + 'after' + edge + 'a',
        fn + 'hidden' + edge + 'a',
        fn + 'changed' + edge + 'keep',
        fn + 'read' + edge + 'path',
      ];
    });
    await assertCachedCalls(files, expected);
  });

  it('keeps the declaration as a target when a function is reassigned through its own name and the RHS is unresolvable (#2522 review)', async () => {
    const result = await runSource(
      'js',
      `
import { fancyGreet } from 'external-pkg';
function greet() {}
function entry() {
  greet = fancyGreet;
  greet();
}
`,
    );

    expect(callableCallSiteLines(result, 'entry', 'greet')).toEqual([6]);
  }, 60_000);

  it('unions the declaration with a resolvable reassignment target (inclusion semantics)', async () => {
    const result = await runSource(
      'js',
      `
function greet() {}
function fancy() {}
function entry() {
  greet = fancy;
  greet();
}
`,
    );

    expect(callableCallSiteLines(result, 'entry', 'greet')).toEqual([6]);
    expect(callableCallSiteLines(result, 'entry', 'fancy')).toEqual([6]);
  }, 60_000);

  it('keeps the last of 33 sequential assignments as the only reaching target', async () => {
    const targets = Array.from({ length: 33 }, (_, index) => `target${index}`);
    const result = await runSource(
      'js',
      [
        ...targets.map((name) => `function ${name}() {}`),
        `let callback = ${targets[0]};`,
        ...targets.slice(1).map((name) => `callback = ${name};`),
        'callback();',
      ].join('\n'),
    );

    expect(callableTargetIds(result, 'main.js')).toEqual(['Function:main.js:target32']);
    expect(callableCallSiteLines(result, 'main.js', 'target32')).toEqual([67]);
  }, 60_000);

  for (const file of ['app.js', 'app.ts']) {
    it('preserves a copied callback and its argument after 33 writes in ' + file, async () => {
      const targets = Array.from({ length: 33 }, (_, i) => 'fn' + i);
      await assertCachedCalls(
        {
          [file]: [
            ...targets.map((name) => `function ${name}() {}`),
            'function take(callback) { callback(); }',
            'export function caller() {',
            '  let f = fn0;',
            ...targets.slice(1).map((name) => `  f = ${name};`),
            '  const saved = f; f = fn2;',
            '  take(saved);',
            '  saved();',
            '  f();',
            '}',
          ].join('\n'),
          'other.js': 'export function fn32() {}',
        },
        [
          `Function:${file}:caller -> Function:${file}:take`,
          `Function:${file}:caller -> Function:${file}:fn2`,
          `Function:${file}:caller -> Function:${file}:fn32`,
          `Function:${file}:take -> Function:${file}:fn32`,
        ],
        (result) => {
          expect(callableCallSiteLines(result, 'take', 'fn32')).toEqual([34]);
          expect(callableCallSiteLines(result, 'caller', 'fn32')).toEqual([71]);
          expect(callableCallSiteLines(result, 'caller', 'fn2')).toEqual([72]);
        },
      );
    });
  }

  it('suppresses rather than partially emitting an over-cap candidate set', async () => {
    const targets = Array.from({ length: 33 }, (_, index) => `target${index}`);
    const result = await runSource(
      'js',
      [
        ...targets.map((name) => `function ${name}() {}`),
        'function atLimit(cb) { cb(); }',
        'function overLimit(cb) { cb(); }',
        ...targets.slice(0, 32).map((name) => `atLimit(${name});`),
        ...targets.map((name) => `overLimit(${name});`),
      ].join('\n'),
    );

    // The limit applies to the number of possible targets at the same call.
    expect(callableTargetIds(result, 'atLimit')).toEqual(
      targets
        .slice(0, 32)
        .map((name) => 'Function:main.js:' + name)
        .sort(),
    );
    expect(callableTargetIds(result, 'overLimit')).toEqual([]);
    expect(callableTargetIds(result, 'main.js')).toEqual([]);
  }, 60_000);
});
