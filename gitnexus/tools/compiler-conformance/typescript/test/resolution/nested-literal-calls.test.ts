import assert from 'node:assert/strict';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { it } from '../../../support/fixtures.js';

it('selects the nested object method without giving it to the outer literal', async () => {
  const source = `export function first() {
  const lib = { Tools: { open() {} }, Other: { open() {} }, open() {} };
  lib.Tools.open();
  lib.Other.open();
}
export function scoped() {
  const lib = { Tools: { open() {} } };
  { const lib = { Tools: { open() {} } }; lib.Tools.open(); }
  lib.Tools.open();
}
export function changed(flag = false) {
  const lib = { Tools: { open() {} } };
  if (flag) lib.Tools.open = () => {};
  lib.Tools.open();
}
export function replaced(flag = false) {
  const lib = { Tools: { open() {} } };
  if (flag) lib.Tools = { open() {} };
  lib.Tools.open();
}
export function saved(flag = false) {
  const lib = { Tools: { open() {} } };
  const alias = lib.Tools;
  if (flag) alias.open = () => {};
  lib.Tools.open();
}
export function computed(key = 'open') {
  const lib = { Tools: { open() {}, [key]() {} } };
  lib.Tools.open();
}
export function spread(extra = {}) {
  const lib = { Tools: { open() {}, ...extra } };
  lib.Tools.open();
}
export function shadowField() {
  const lib = { Tools: { open() {} }, open() {} };
  lib.Tools.open();
}`;
  const files = { 'app.ts': source, 'inner.js': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    const method = ' -> Method:' + file + ':';
    return [
      fn + 'first' + method + 'first.open@1:25#0',
      fn + 'first' + method + 'first.open@1:47#0',
      fn + 'scoped' + method + 'scoped.open@7:27#0',
      fn + 'scoped' + method + 'scoped.open@6:25#0',
      fn + 'shadowField' + method + 'shadowField.open@35:25#0',
    ];
  });
  const nested = new Set(expected.map((edge) => edge.split(' -> ')[1]));
  await assertCachedCalls(files, expected, ({ graph }) => {
    for (const edge of graph.iterRelationshipsByType('HAS_METHOD'))
      assert.equal(nested.has(edge.targetId), false);
  });
});

it('keeps declared TS and JSDoc receivers ahead of a nested literal initializer', async () => {
  await assertCachedCalls(
    {
      'app.ts': `interface Tools { open(): void }
interface Root { Tools: Tools }
export function typed() {
  const lib: Root = { Tools: { open() {} } };
  lib.Tools.open();
}
class Target { open() {} }
class Holder { Tools!: Target }
export function classField() {
  const lib: Holder = { Tools: { open() {} } };
  lib.Tools.open();
}`,
      'inner.js': `class Target { open() {} }
class Holder { Tools = new Target(); }
export function typed() {
  /** @type {Holder} */
  const lib = { Tools: { open() {} } };
  lib.Tools.open();
}`,
    },
    [
      'Function:app.ts:typed -> Method:app.ts:Tools.open#0',
      'Function:app.ts:classField -> Method:app.ts:Target.open#0',
      'Function:inner.js:typed -> Method:inner.js:Target.open#0',
      'Class:inner.js:Holder -> Class:inner.js:Target',
    ],
  );
});

it('stops copying the original callback after a method writes through this', async () => {
  const box = 'const box = { run: first, replace() { this.run = next; } };';
  const save = 'const saved = box.run; return saved();';
  const source = `function first() { return 1; }
function next() { return 2; }
function third() { return 3; }
export function changed() { ${box} box.replace(); ${save} }
export function earlier() { ${box} box.run = third; box.replace(); ${save} }
export function overwritten() { ${box} box.replace(); box.run = third; ${save} }
export function dynamic(flag = true) { const key = flag ? 'replace' : 'run'; ${box} box[key](); ${save} }
export function delegated() {
  const box = { run: first, replace() { this.run = next }, reset() { this.replace() } };
  box.reset(); ${save}
}
export function delegatedRead() {
  const box = { run: first, replace() { this.run = next }, read() { return this.run }, check() { this.read() } };
  box.check(); ${save}
}
export function grouped() { ${box} (box.replace)(); ${save} }
export function between() {
  ${box} box.replace(); box.run = third;
  const saved = box.run;
  box.replace();
  return saved();
}
export function bound() { ${box} box.replace(); const saved = box.run.bind(box); return saved(); }
export function unused() { ${box} ${save} }
export function future() {
  ${box} box.replace();
  const saved = box.run;
  box.run = third;
  return saved();
}
export function before() {
  ${box}
  const saved = box.run;
  box.replace();
  return saved();
}
export function separate() {
  ${box}
  const other = { run: first, replace() { this.run = next; } };
  other.replace();
  ${save}
}
export function independent() {
  const box = { run: first, value: 0, change() { this.value = 2; } };
  box.change();
  ${save}
}
export function hoisted() {
  function invoke() { box.replace() }
  ${box}
  invoke();
  ${save}
}
export function reassigned() {
  let f = next;
  const box = {run:first, replace(){this.run = f}};
  f = third;
  box.replace();
  ${save}
}`;
  const files = { 'one.ts': source, 'two.js': source };
  const expected = Object.keys(files).flatMap((file) => [
    ...['before', 'unused', 'separate', 'independent', 'delegatedRead'].map(
      (name) => 'Function:' + file + ':' + name + ' -> Function:' + file + ':first',
    ),
    `Method:${file}:delegated.reset@8:59#0 -> Method:${file}:delegated.replace@8:28#0`,
    `Method:${file}:delegatedRead.check@12:87#0 -> Method:${file}:delegatedRead.read@12:59#0`,
    `Function:${file}:hoisted -> Function:${file}:hoisted.invoke@48:2`,
    `Function:${file}:changed -> Method:${file}:changed.replace@3:54#0`,
    `Function:${file}:reassigned -> Method:${file}:reassigned.replace@55:26#0`,
    `Function:${file}:grouped -> Method:${file}:grouped.replace@15:54#0`,
    `Function:${file}:separate -> Method:${file}:separate.replace@38:30#0`,
    `Function:${file}:independent -> Method:${file}:independent.change@43:38#0`,
    `Function:${file}:changed -> Function:${file}:next`,
    `Function:${file}:grouped -> Function:${file}:next`,
    `Function:${file}:bound -> Function:${file}:next`,
    'Function:' + file + ':between -> Function:' + file + ':third',
    'Function:' + file + ':overwritten -> Function:' + file + ':third',
  ]);
  await assertCachedCalls(files, expected, ({ graph }) => {
    for (const file of Object.keys(files)) {
      for (const [caller, method, span] of [
        ['changed', 'replace@3:54#0', '4:88:4:101'],
        ['reassigned', 'replace@55:26#0', '58:2:58:15'],
        ['grouped', 'replace@15:54#0', '16:88:16:103'],
        ['separate', 'replace@38:30#0', '40:2:40:17'],
        ['independent', 'change@43:38#0', '45:2:45:14'],
      ]) {
        const id = `rel:CALLS:Function:${file}:${caller}->Method:${file}:${caller}.${method}:${span}`;
        assert.ok(graph.getRelationship(id), id);
      }
    }
  });
});
