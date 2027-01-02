import {
  createCallableFixtures,
  callableCallSiteLines,
  callableTargetIds,
} from '../../../../../test/helpers/callable-value-flow.js';
import { emitJsScopeCaptures } from '../../../../../dist/core/ingestion/languages/javascript/captures.js';
import { emitTsScopeCaptures } from '../../../../../dist/core/ingestion/languages/typescript/captures.js';
import { compilerReport } from '../../../typescript/compiler-report.mjs';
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
    it('maps destructured rest callbacks to their exact argument offsets in ' + file, async () => {
      const fn = (name: string) => 'Function:' + file + ':' + name;
      const typed = file.endsWith('.ts');
      const single = typed ? ': [() => number]' : '';
      const pair = typed ? ': [() => number, () => number]' : '';
      const source = `function primary() { return 1 }
function other() { return 2 }
function first(...[cb]${single}) { return cb() }
function pair(...[x, y]${pair}) { return x() + y() }
function skip(flag${typed ? ': boolean' : ''}, ...[, fn]${pair}) { return fn() }
function tail(...[, ...fns]${pair}) { return fns.length }
export function run() {
  first(primary)
  pair(primary, other)
  skip(false, primary, other)
  tail(primary, other)
}`;
      await assertCachedCalls(
        { [file]: source },
        [
          ...['first', 'pair', 'skip', 'tail'].map((name) => fn('run') + ' -> ' + fn(name)),
          fn('first') + ' -> ' + fn('primary'),
          fn('pair') + ' -> ' + fn('primary'),
          fn('pair') + ' -> ' + fn('other'),
          fn('skip') + ' -> ' + fn('other'),
        ],
        ({ repoPath, usedWorkerPool }) => {
          if (!usedWorkerPool) return;
          const emit = typed ? emitTsScopeCaptures : emitJsScopeCaptures;
          const formals = emit(source, file)
            .filter((match) => match['@callable-flow.formal'])
            .map(
              (match) =>
                match['@callable-flow.binding'].text +
                ':' +
                match['@callable-flow.parameter-index'].text,
            );
          expect(formals).toEqual(['cb:0', 'x:0', 'y:1', 'flag:0', 'fn:2']);
          if (!typed) return;
          // The compiler reports tuple signatures at the four indirect call sites.
          const { publishedCalls } = compilerReport(repoPath);
          expect(publishedCalls.map(({ start, target }) => start + ' -> ' + target)).toEqual([
            '3:49 -> choice.ts#3:25',
            '4:64 -> choice.ts#4:26',
            '4:70 -> choice.ts#4:40',
            '5:79 -> choice.ts#5:55',
            '8:2 -> choice.ts#3:0',
            '9:2 -> choice.ts#4:0',
            '10:2 -> choice.ts#5:0',
            '11:2 -> choice.ts#6:0',
          ]);
        },
      );
    });

    it('keeps the incoming parameter until a body initializer executes in ' + file, async () => {
      const fn = (name: string) => 'Function:' + file + ':' + name;
      const typed = file.endsWith('.ts');
      const callback = typed ? ': () => number' : '';
      const source = `function primary(){ return 1 }
function other(){ return 2 }
function stable(cb${callback} = primary) { var cb${callback}; return cb() }
function dead(cb${callback} = primary) { if (false) { var cb = other } return cb() }
function certain(cb${callback} = primary) { if (true) { var cb = other } return cb() }
function before(cb${callback} = primary, value = cb()) { var cb = other; return cb() + value }
function maybe(cb${callback} = primary, flag = false) { if (flag) { var cb = other } return cb() }
export function run(flag${typed ? ': boolean' : ''}) {
  stable(primary)
  dead(primary)
  certain(primary)
  before(primary)
  maybe(primary, flag)
}`;
      await assertCachedCalls(
        { [file]: source },
        [
          ...['stable', 'dead', 'certain', 'before', 'maybe'].map(
            (name) => fn('run') + ' -> ' + fn(name),
          ),
          fn('stable') + ' -> ' + fn('primary'),
          fn('dead') + ' -> ' + fn('primary'),
          fn('certain') + ' -> ' + fn('other'),
          fn('before') + ' -> ' + fn('primary'),
          fn('before') + ' -> ' + fn('other'),
        ],
        ({ repoPath, usedWorkerPool }) => {
          if (!typed || !usedWorkerPool) return;
          const { publishedCalls } = compilerReport(repoPath);
          expect(publishedCalls.map(({ start, target }) => start + ' -> ' + target)).toEqual([
            '9:2 -> choice.ts#3:0',
            '10:2 -> choice.ts#4:0',
            '11:2 -> choice.ts#5:0',
            '12:2 -> choice.ts#6:0',
            '13:2 -> choice.ts#7:0',
          ]);
        },
      );
    });

    it('keeps pattern keys and fields out of positional callable bindings in ' + file, async () => {
      const fn = (name: string) => 'Function:' + file + ':' + name;
      const typed = file.endsWith('.ts');
      const opaque = typed ? ': any' : '';
      const callback = typed ? ': () => number' : '';
      const source = `function selected() { return 1 }
function target() { return 2 }
function donor() { return 3 }
function project({ [selected()]: x }${opaque}, cb${callback}) { return cb() + x }
function shadow({ [selected()]: x }${opaque}) {
  function selected() { return 4 }
  return x;
}
function defaulted(cb${callback} = target) { return cb() }
function named({ cb }${opaque}) { return cb?.() }
function run({ key: h }${opaque} = {}, next${callback}) { return next() }
donor.cb = undefined;
export function invoke() { return project(donor, target) }
export function pass() { return defaulted(donor) }
export function member() { return named(donor) }
export function alias() { return run(donor, target) }
function rest(...values${opaque}) { return values.length }
export function spread() { return rest(donor) }`;
      await assertCachedCalls(
        { [file]: source },
        [
          fn('project') + ' -> ' + fn('selected'),
          fn('project') + ' -> ' + fn('target'),
          fn('shadow') + ' -> ' + fn('selected'),
          fn('defaulted') + ' -> ' + fn('donor'),
          fn('run') + ' -> ' + fn('target'),
          fn('invoke') + ' -> ' + fn('project'),
          fn('pass') + ' -> ' + fn('defaulted'),
          fn('member') + ' -> ' + fn('named'),
          fn('alias') + ' -> ' + fn('run'),
          fn('spread') + ' -> ' + fn('rest'),
        ],
        ({ repoPath, usedWorkerPool }) => {
          if (!usedWorkerPool) return;
          const emit = typed ? emitTsScopeCaptures : emitJsScopeCaptures;
          const formals = emit(source, file)
            .filter((match) => match['@callable-flow.formal'])
            .map((match) => {
              const owner = match['@callable-flow.owner'].text;
              const index = match['@callable-flow.parameter-index'].text;
              const { text, range } = match['@callable-flow.binding'];
              return `${owner}[${index}] ${text}@${range.startLine}:${range.startCol}`;
            });
          expect(formals).toEqual([
            'project[1] cb@4:' + (typed ? 43 : 38),
            'defaulted[0] cb@9:19',
            'run[1] next@11:' + (typed ? 35 : 30),
          ]);
          if (!typed) return;
          const { publishedCalls } = compilerReport(repoPath);
          expect(publishedCalls.map(({ start, target }) => start + ' -> ' + target)).toEqual([
            '4:20 -> choice.ts#1:0',
            '5:19 -> choice.ts#1:0',
            '13:34 -> choice.ts#4:0',
            '14:32 -> choice.ts#9:0',
            '15:34 -> choice.ts#10:0',
            '16:33 -> choice.ts#11:0',
            '18:34 -> choice.ts#17:0',
          ]);
        },
      );
    });

    it('keeps the parameter environment outside body declarations in ' + file, async () => {
      const fn = (name: string) => 'Function:' + file + ':' + name;
      const typed = file.endsWith('.ts');
      const callback = typed ? ': () => number' : '';
      const source = `function primary(){ return 1 }
function other(){ return 2 }
const empty = null;
function run(cb${callback}) { return cb() }
function param(value = (empty ?? other)()) {
  function empty(){ return 1 }
  return value;
}
function nested(value = run(empty ?? other)) {
  const empty = primary;
  return value;
}
function body(value = other()) {
  function other() { return 3 }
  return other() + value;
}
function pattern({ value = (empty ?? other)() } = {}) {
  function empty() { return 4 }
  return value;
}
function shadow(other${typed ? ': any' : ''}, value = (empty ?? other)()) {
  function empty() { return 5 }
  return value;
}
function variable(value = other()) {
  var other = primary;
  return other() + value;
}
function loop(value = (empty ?? other)()) {
  for (var empty of [1]) { if (empty) return value; }
  return value;
}
function redeclare(cb${callback} = primary, value = cb()) {
  var cb = other;
  return cb() + value;
}
function conditional(value = (empty ?? other)()) {
  if (value) { function empty() { return 1 } }
  return value;
}`;
      await assertCachedCalls(
        { [file]: source },
        [
          ...[
            'param',
            'run',
            'body',
            'pattern',
            'variable',
            'loop',
            'redeclare',
            'conditional',
          ].map((caller) => fn(caller) + ' -> ' + fn('other')),
          fn('body') + ' -> ' + fn('body.other@13:2'),
          fn('nested') + ' -> ' + fn('run'),
          fn('variable') + ' -> ' + fn('primary'),
        ],
        ({ repoPath, usedWorkerPool }) => {
          if (!typed || !usedWorkerPool) return;
          const { publishedCalls } = compilerReport(repoPath);
          expect(publishedCalls.map(({ start, target }) => start + ' -> ' + target)).toEqual([
            '5:23 -> choice.ts#2:0',
            '9:24 -> choice.ts#4:0',
            '13:22 -> choice.ts#2:0',
            '15:9 -> choice.ts#14:2',
            '17:27 -> choice.ts#2:0',
            '25:26 -> choice.ts#2:0',
            '27:9 -> choice.ts#1:0',
            '29:22 -> choice.ts#2:0',
            '37:29 -> choice.ts#2:0',
          ]);
        },
      );
    });

    it('retains the selected grouped callee, binding and argument sites in ' + file, async () => {
      const fn = (name: string) => 'Function:' + file + ':' + name;
      const typed = file.endsWith('.ts');
      const source = `function primary() { return 1 }
function other() { return 2 }
const active = true;
const empty = null;
const fixed = () => 3;
function run(cb${typed ? ': () => number' : ''}) { return cb() }
export function call() { return (primary ?? other)() }
export function fallback() { return (empty ?? other)() }
export function optional() { return (primary ?? other)?.() }
export function choose() { return (active ? primary : other)() }
export function grouped() { return ((fixed || other))() }
export function alias() { const first = primary; return (first ?? other)() }
export function passing() { return (run ?? other)(primary) }
export function shadow(primary${typed ? ': any' : ''}) { return (primary ?? other)() }
export function unknown(active${typed ? ': any' : ''}, primary${typed ? ': any' : ''}) { return (active ? primary : other)() }
export function mismatch() { return (primary ?? other)(45) }`;
      await assertCachedCalls(
        { [file]: source },
        [
          fn('call') + ' -> ' + fn('primary'),
          fn('fallback') + ' -> ' + fn('other'),
          fn('optional') + ' -> ' + fn('primary'),
          fn('choose') + ' -> ' + fn('primary'),
          fn('grouped') + ' -> ' + fn('fixed'),
          fn('alias') + ' -> ' + fn('primary'),
          fn('passing') + ' -> ' + fn('run'),
          fn('run') + ' -> ' + fn('primary'),
          ...(typed ? [] : [fn('mismatch') + ' -> ' + fn('primary')]),
        ],
        ({ repoPath, usedWorkerPool }) => {
          if (!usedWorkerPool) return;
          const emit = typed ? emitTsScopeCaptures : emitJsScopeCaptures;
          const names = emit(source, file)
            .filter((match) => match['@reference.call.free']?.text.startsWith('('))
            .map((match) => {
              const { text, range } = match['@reference.name'];
              return `${text}@${range.startLine}:${range.startCol}-${range.endCol}`;
            });
          expect(names).toEqual([
            'primary@7:33-40',
            'other@8:46-51',
            'primary@9:37-44',
            'primary@10:44-51',
            'fixed@11:37-42',
            'first@12:57-62',
            'run@13:36-39',
            'primary@16:37-44',
          ]);
          if (!typed) return;
          const { publishedCalls } = compilerReport(repoPath, ['choice.ts:16:55 TS2554']);
          expect(publishedCalls.map(({ start, target }) => start + ' -> ' + target)).toEqual([
            '7:32 -> choice.ts#1:0',
            '8:36 -> choice.ts#2:0',
            '9:36 -> choice.ts#1:0',
            '10:34 -> choice.ts#1:0',
            '11:35 -> choice.ts#5:14',
            '12:56 -> choice.ts#1:0',
            '13:35 -> choice.ts#6:0',
            '16:36 -> choice.ts#1:0',
          ]);
        },
      );
    });

    it(
      'selects stable lexical callables without crossing the temporal dead zone in ' + file,
      async () => {
        const fn = (name: string) => 'Function:' + file + ':' + name;
        const type = file.endsWith('.ts') ? ': () => number' : '';
        await assertCachedCalls(
          {
            [file]: `function primary() { return 1 }
function other() { return 2 }
const fixed = () => 3;
const active = true;
function run(cb${type}) { return cb() }
function blocked(cb${type}) { return cb() }
export function call() { const f = primary ?? other; return f() }
export function or() { const f = fixed || other; return f() }
export function alias() {
  const first = primary;
  { const primary = null; const f = first ?? other; return f() }
}
export function saved() { const f = active ? primary : other; return f() }
export function assign() { let f; f = primary ?? other; return f() }
export function pass() { return run(primary ?? other) }
export function forward() {
  const f = later ?? other;
  return f();
  function later() { return 4 }
}
export function early() {
  const result = blocked(fixed ?? other);
  const fixed = primary;
  return result
}`,
          },
          [
            fn('call') + ' -> ' + fn('primary'),
            fn('or') + ' -> ' + fn('fixed'),
            fn('alias') + ' -> ' + fn('primary'),
            fn('saved') + ' -> ' + fn('primary'),
            fn('assign') + ' -> ' + fn('primary'),
            fn('pass') + ' -> ' + fn('run'),
            fn('run') + ' -> ' + fn('primary'),
            fn('forward') + ' -> ' + fn('forward.later@18:2'),
            fn('early') + ' -> ' + fn('blocked'),
          ],
          ({ repoPath, usedWorkerPool }) => {
            if (!usedWorkerPool || !type) return;
            const { publishedCalls } = compilerReport(repoPath, [
              'choice.ts:22:25 TS2448',
              'choice.ts:22:25 TS2454',
            ]);
            expect(publishedCalls.map(({ start, target }) => start + ' -> ' + target)).toEqual([
              '7:60 -> choice.ts#1:0',
              '8:56 -> choice.ts#3:14',
              '11:59 -> choice.ts#1:0',
              '13:69 -> choice.ts#1:0',
              '14:63 -> choice.ts#1:0',
              '15:32 -> choice.ts#5:0',
              '18:9 -> choice.ts#19:2',
              '22:17 -> choice.ts#6:0',
            ]);
          },
        );
      },
    );

    it('distinguishes stable selectors from shadowed or mutable names in ' + file, async () => {
      const fn = (name: string) => 'Function:' + file + ':' + name;
      const type = file.endsWith('.ts') ? ': any' : '';
      await assertCachedCalls(
        {
          [file]: `function primary() { return 1 }
function other() { return 2 }
const active = true;
export function choose(active${type}) { const f = active ? primary : other; return f() }
export function shadow() { const active = false; const f = active ? primary : other; return f() }
export function chain() { const f = (active && primary) || other; return f() }
export function known(value${type}) { const f = value || primary || other; return f() }
export function possible(value${type}) { const f = (value && primary) || other; return f() }
export function mutable(value${type}) {
  let active = true;
  active = value;
  const f = active ? primary : other;
  return f()
}`,
        },
        [
          fn('choose') + ' -> ' + fn('primary'),
          fn('choose') + ' -> ' + fn('other'),
          fn('chain') + ' -> ' + fn('primary'),
          fn('known') + ' -> ' + fn('primary'),
          fn('possible') + ' -> ' + fn('primary'),
          fn('possible') + ' -> ' + fn('other'),
          fn('mutable') + ' -> ' + fn('primary'),
          fn('mutable') + ' -> ' + fn('other'),
          fn('shadow') + ' -> ' + fn('other'),
        ],
      );
    });

    it('omits unreachable nullish fallbacks and keeps evaluated operands in ' + file, async () => {
      const fn = (name: string) => 'Function:' + file + ':' + name;
      const arg = file.endsWith('.ts') ? ': any' : '';
      const annotation = arg ? ': unknown' : '';
      await assertCachedCalls(
        {
          [file]: `function fallback() {}
function read() { return 1; }
class Box {}
export function computed(x${arg}, y${arg}) {
  const compared${annotation} = (read() === x) ?? fallback;
  const arithmetic${annotation} = (x + y) ?? fallback;
  const unary${annotation} = (~x) ?? fallback;
  const updated${annotation} = x++ ?? fallback;
  const template${annotation} = \`key \${x}\` ?? fallback;
  const constructed${annotation} = new Box() ?? fallback;
  if (typeof compared === 'function') compared();
  if (typeof arithmetic === 'function') arithmetic();
  if (typeof unary === 'function') unary();
  if (typeof updated === 'function') updated();
  if (typeof template === 'function') template();
  if (typeof constructed === 'function') constructed();
}
export function possible(x${arg}) {
  const value = x?.run ?? fallback;
  value();
}
export function logical(x${arg}) {
  const value = (x && read) ?? fallback;
  if (typeof value === 'function') value();
}
export function falsy(x${arg}) {
  const value = (x === 0) || fallback;
  if (typeof value === 'function') value();
}
export function nested(x${arg}) {
  const both${annotation} = (x ? 0 : 1) ?? fallback;
  const binary${annotation} = (x || 0) ?? fallback;
  const safe${annotation} = (x ?? (x === 0)) ?? fallback;
  if (typeof both === 'function') both();
  if (typeof binary === 'function') binary();
  if (typeof safe === 'function') safe();
}
export function possibleArm(x${arg}) {
  const value = (x ? null : read) ?? fallback;
  value();
}`,
        },
        [
          fn('computed') + ' -> ' + fn('read'),
          fn('computed') + ' -> Class:' + file + ':Box',
          fn('possible') + ' -> ' + fn('fallback'),
          fn('logical') + ' -> ' + fn('read'),
          fn('logical') + ' -> ' + fn('fallback'),
          fn('possibleArm') + ' -> ' + fn('read'),
          fn('possibleArm') + ' -> ' + fn('fallback'),
          fn('falsy') + ' -> ' + fn('fallback'),
        ],
        ({ repoPath, usedWorkerPool }) => {
          if (!usedWorkerPool || !arg) return;
          const { publishedCalls } = compilerReport(repoPath, [
            'choice.ts:5:29 TS2869',
            'choice.ts:6:31 TS2869',
            'choice.ts:7:26 TS2869',
            'choice.ts:8:27 TS2869',
            'choice.ts:9:28 TS2869',
            'choice.ts:31:25 TS2869',
            'choice.ts:33:25 TS2869',
          ]);
          expect(publishedCalls.map(({ start, target }) => start + ' -> ' + target)).toEqual([
            '5:29 -> choice.ts#2:0',
            '10:31 -> choice.ts#3:0',
            '28:35 -> choice.ts#1:0',
            '40:2 -> choice.ts#1:0',
          ]);
        },
      );
    });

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

  it('does not treat a written or dynamically replaceable function as a stable selector', async () => {
    const pick = 'const f = test ? left : right; return f()';
    const variants = [
      `export function use(flag) { if (flag) test = null; ${pick} }`,
      `export function use(flag) { if (flag) eval("test = null"); ${pick} }`,
      `function use(flag) { if (flag) globalThis.test = null; ${pick} }`,
      `function use(obj) { with (obj) { ${pick} } }`,
    ];
    const files: Record<string, string> = {};
    const expected: string[] = [];
    for (const [i, variant] of variants.entries()) {
      const file = 'unstable' + i + '.js';
      const fn = (name: string) => 'Function:' + file + ':' + name;
      files[file] = 'function test() {}\nfunction left() {}\nfunction right() {}\n' + variant;
      expected.push(fn('use') + ' -> ' + fn('left'), fn('use') + ' -> ' + fn('right'));
    }
    await assertCachedCalls(files, expected);
  });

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
    it(
      'keeps a same-line alias separate from its enclosing or adjacent callable in ' + file,
      async () => {
        const fn = (name: string) => 'Function:' + file + ':' + name;
        const type = file.endsWith('.ts') ? ': number' : '';
        await assertCachedCalls(
          {
            [file]: `function target() { return 1 }
export function own() { const own = target; return own() }
export function copied() { const copied = target; const f = copied; return f() }
export function left() { const later = target; return later() } function later() { return 2 }
function before() { return 3 } export function right() { const before = target; return before() }
export function nested() { const nested = () => 4; return nested() }
export function recurse(n${type})${type} { return n ? recurse(n - 1) : 0 }`,
          },
          [
            fn('own') + ' -> ' + fn('target'),
            fn('copied') + ' -> ' + fn('target'),
            fn('left') + ' -> ' + fn('target'),
            fn('right') + ' -> ' + fn('target'),
            fn('nested') + ' -> ' + fn('nested.nested@5:27'),
            fn('recurse') + ' -> ' + fn('recurse'),
          ],
        );
      },
    );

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
