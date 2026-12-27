import assert from 'node:assert/strict';
import { it } from 'node:test';
import { javascriptReport } from '../../compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const file of ['local.js', 'local.ts']) {
  const fn = (name: string) => 'Function:' + file + ':' + name;
  const call = (from: string, to: string) => fn(from) + ' -> ' + fn(to);

  it('keeps changed method aliases separate from unrelated registrations in ' + file, async () => {
    const other = file.endsWith('.js') ? 'other.js' : 'other.ts';
    const files = {
      [other]: 'function decoy() {}\nexport const unrelated = { save: decoy, run: decoy };',
      [file]: `function assigned() {}
export function copyWrite(flag = false) {
  const root = { save() {} };
  const copy = root;
  if (flag) copy.save = () => {};
  copy.save();
}
export function sourceWrite(flag = false) {
  const root = { save() {} };
  const copy = root;
  if (flag) { root.save = () => {}; }
  (copy.save)();
}
export function quoted(flag = false) {
  const root = { save() {} };
  const copy = root;
  if (flag) copy['save'] = () => {};
  copy['save']();
}
export function optional(flag = false) {
  const root = { save() {} };
  const copy = root;
  if (flag) copy.save = () => {};
  (copy)?.save?.();
}
export function known() {
  const root = { run() {} };
  const copy = root;
  copy.run = assigned;
  copy.run();
}
export function shadowed(flag = false) {
  const root = { run: () => {} };
  const copy = root;
  if (flag) copy.run = () => {};
  { const copy = { run: assigned }; copy.run(); }
  copy.run();
}
export function installed() {
  const root = { invoke() {} };
  const copy = root;
  Object.assign(copy, { invoke: assigned });
  copy.invoke();
}
export function registered() {
  const root = { request: assigned };
  const copy = root;
  copy.request();
}`,
    };
    await assertCachedCalls(
      files,
      ['known', 'shadowed', 'installed', 'registered'].map((name) => call(name, 'assigned')),
      ({ repoPath, usedWorkerPool }) => {
        if (!usedWorkerPool) return;
        const report = javascriptReport({
          root: repoPath,
          files: Object.keys(files),
          names: new Set(['save']),
        });
        assert.deepEqual(report.diagnostics, []);
        // A conditional write can replace the declared method. Its signature
        // still belongs to this lexical object, never to the other module.
        assert.deepEqual(
          report.publishedCalls.map((site) => site.target),
          [3, 9, 15, 21].map((line) => file + '#' + line + ':17'),
        );
      },
    );
  });

  it(
    'keeps the exact owner of same-key properties on nonescaping const literals in ' + file,
    async () => {
      const property = (from: string, key: string) => fn(from) + ' -> Property:' + file + ':' + key;

      await assertCachedCalls(
        {
          [file]: `function selected() {}
function other() {}
function decoy() {}
const one = { run: selected };
const two = { run: other };
export const shared = { run: decoy };
export function first() { one.run(); }
export function second() { two.run(); }
export function sameKey() { const one = { run: other }; one.run(); }
export function alias() { const f = one.run; f(); }
export function third() { shared.run(); }
function handle() {}
const table = { handle };
const alternate = { handle: decoy };
export function byShorthand() { table.handle(); }
export function byPair() { alternate.handle(); }`,
        },
        [
          call('first', 'selected'),
          property('first', 'one.run'),
          call('second', 'other'),
          property('second', 'two.run'),
          call('sameKey', 'other'),
          call('alias', 'selected'),
          call('third', 'decoy'),
          property('third', 'shared.run'),
          call('byShorthand', 'handle'),
          property('byShorthand', 'table.handle'),
          call('byPair', 'decoy'),
          property('byPair', 'alternate.handle'),
        ],
      );
    },
  );

  it('orders private property replacements without sharing their keys in ' + file, async () => {
    const typed = file.endsWith('.ts');
    const receiver = typed ? ': { cb: () => void }' : '';
    const replaceable = typed ? ': { run?: () => void }' : '';

    await assertCachedCalls(
      {
        [file]: `function first() {}
function next() {}
export function nested(obj${receiver}) {
  {
    const obj = { cb: first };
    obj.cb();
    ((obj)).cb = next;
    (obj).cb();
    obj.cb = first;
    obj.cb();
  }
  obj.cb();
}
export function inBlock() {
  const obj = { cb: first };
  { const guard = 0; obj.cb = next; }
  obj.cb();
}
export function replaced() {
  let obj${replaceable} = {};
  obj.run = first;
  obj.run();
  obj = {};
  obj.run?.();
  obj.run = next;
  obj.run();
}
function supply() {
  const obj = { invoke: first, value: 0 };
  obj.value = 1;
  return (obj);
}
export function consume() { const obj = supply(); obj.invoke(); }`,
        [typed ? 'other.ts' : 'other.js']: `export function outside(obj${receiver}) { obj.cb(); }`,
      },
      [
        call('nested', 'first'),
        call('nested', 'next'),
        call('nested', 'first'),
        call('inBlock', 'next'),
        call('replaced', 'first'),
        call('replaced', 'next'),
        call('consume', 'supply'),
        call('consume', 'first'),
      ],
      ({ graph }) => {
        const ordered = Array.from(graph.iterRelationshipsByType('CALLS'))
          .filter((edge) => edge.sourceId === fn('nested'))
          .map((edge) => edge.id)
          .sort();
        const target = (name: string, range: string) =>
          'rel:CALLS:' + fn('nested') + '->' + fn(name) + ':' + range;
        assert.deepEqual(
          ordered,
          [
            target('first', '6:4:6:12'),
            target('next', '8:4:8:14'),
            target('first', '10:4:10:12'),
          ].sort(),
        );
      },
    );
  });

  it('keeps unreferenced setters from publishing writes in ' + file, async () => {
    const receiver = file.endsWith('.ts') ? ': {cb?:()=>void}' : '';
    const callback = file.endsWith('.ts') ? ':()=>void' : '';
    const parameter = file.endsWith('.ts') ? 'parameter.ts' : 'parameter.js';
    await assertCachedCalls(
      {
        [file]: `function first() {}
function next() {}
export function uncalled() {
  const obj${receiver} = {};
  { const guard = 1; const set = () => { (obj).cb = next; }; }
  obj.cb?.();
}
export function original() {
  const obj = {cb:first};
  const set = () => { obj.cb = next; };
  obj.cb();
}
export function invoked() {
  const obj${receiver} = {};
  const set = () => { obj.cb = next; };
  set();
  obj.cb?.();
}
export function shadow() {
  const obj${receiver} = {};
  const set = () => { obj.cb = next; };
  { const set = () => {}; set(); }
  obj.cb?.();
}
function invoke(fn${callback}) { fn(); }
export function passed() {
  const obj${receiver} = {};
  const set = () => { obj.cb = next; };
  invoke(set);
  obj.cb?.();
}
export function earlier() {
  const obj${receiver} = {};
  function call() { set(); }
  const set = () => { obj.cb = next; };
  call();
  obj.cb?.();
}
export function inner() {
  const obj${receiver} = {};
  const set = () => { obj.cb = next; obj.cb(); };
}`,
        [parameter]: `function only() {}
export function unused(obj${receiver}) {
  const set = () => { obj.cb = only; };
  obj.cb?.();
}`,
      },
      [
        call('original', 'first'),
        call('invoked', 'invoked.set@14:2'),
        call('invoked', 'next'),
        call('shadow', 'shadow.set@21:4'),
        call('passed', 'invoke'),
        call('invoke', 'passed.set@27:2'),
        call('passed', 'next'),
        call('earlier', 'earlier.call@33:2'),
        call('earlier.call@33:2', 'earlier.set@34:2'),
        call('earlier', 'next'),
        call('inner.set@40:2', 'next'),
      ],
      ({ graph }) => {
        const uses = Array.from(graph.iterRelationshipsByType('USES'), (edge) => edge.id);
        assert.ok(
          uses.includes(
            'rel:USES:Function:' +
              parameter +
              ':unused.set@2:2->Function:' +
              parameter +
              ':only:3:31:3:35',
          ),
        );
        assert.ok(
          uses.includes('rel:USES:' + fn('uncalled.set@4:21') + '->' + fn('next') + ':5:52:5:56'),
        );
      },
    );
  });

  it('activates a replacement literal after its last initializer in ' + file, async () => {
    const typed = file.endsWith('.ts');
    const optional = typed ? ': { cb?: () => number }' : '';
    const added = typed ? ': { run?: () => number }' : '';
    const other = typed ? ': { cb: () => number }' : '';
    await assertCachedCalls(
      {
        [file]: `function first() { return 1; }
function next() { return 2; }
function decoy() { return 3; }
export const exposed = { run: decoy };
export function replace() {
  let obj = { cb: first, done: 0 };
  obj = { cb: next, done: obj.cb() };
  obj.cb();
}
export function stale() {
  let obj${optional} = { cb: first };
  obj = {};
  obj.cb?.();
}
export function fresh() {
  let obj${added} = {};
  obj = { run: first };
  obj.run?.();
}
export function repeated() {
  let obj = { cb: first };
  { const guard = 1; obj = { cb: next }; }
  obj.cb();
  obj = { cb: first };
  obj.cb();
}
function supply() { let obj = { invoke: first }; return obj; }
export function consume() { const obj = supply(); obj.invoke(); }`,
        [typed ? 'other.ts' : 'other.js']: `export function outside(obj${other}) { obj.cb(); }`,
      },
      [
        call('replace', 'first'),
        call('replace', 'next'),
        call('fresh', 'first'),
        call('repeated', 'next'),
        call('repeated', 'first'),
        call('consume', 'supply'),
        call('consume', 'first'),
      ],
      ({ graph }) => {
        const ids = new Set(Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id));
        const check = (from: string, to: string, range: string) =>
          assert.ok(ids.has('rel:CALLS:' + fn(from) + '->' + fn(to) + ':' + range));
        check('replace', 'first', '7:26:7:34');
        check('replace', 'next', '8:2:8:10');
        check('repeated', 'next', '23:2:23:10');
        check('repeated', 'first', '25:2:25:10');
        const uses = Array.from(graph.iterRelationshipsByType('USES'), (edge) => edge.id);
        assert.ok(uses.includes('rel:USES:' + fn('replace') + '->' + fn('next') + ':7:14:7:18'));
      },
    );
  });
}
