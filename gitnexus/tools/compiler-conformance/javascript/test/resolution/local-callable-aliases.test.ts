import assert from 'node:assert/strict';
import { it } from 'node:test';
import { assertCachedCalls, assertCallAt } from '../../../support/cached-calls.js';

for (const file of ['aliases.js', 'aliases.ts']) {
  const fn = (name: string) => 'Function:' + file + ':' + name;
  const calls = (from: string, to: string) => fn(from) + ' -> ' + fn(to);

  it('keeps a stored method separate from local functions and parameters in ' + file, async () => {
    await assertCachedCalls(
      {
        'handler.js': 'export function first() {} export function other() {}',
        [file]: `import {first, other} from './handler.js';
export function sameLocal() { let run = other; let box = {}; box.run = first; run(); }
export function sameModule() { let box = {}; box.run = first; run(); }
export function noLocal(callback) { let box = {}; box.callback = first; callback(); }
export function sameArg() { noLocal(other); }
export function assignThrough(box, target) { box.trigger = first; target.trigger(); }
export function write(box) { box.go = first; go(); }
export function read(box) { box.go = first; const copy = box.go;copy(); }
export function pass(box) { box.go = first; call(box.go); }
function call(callback) { callback(); }
export function run() {}
export function go() {}
export function cross(box) { box.go=first; { const cb=box.go; cb(); } }
export function store(box) { { box.go=first; } const cb=box.go; cb(); }
export function hidden(box) { box.go=first; { let box={}; const cb=box.go; cb(); } }
export function seeded(box) { function other(){} box.go=other; const cb=box.go; cb(); go(); }`,
      },
      [
        ...['call', 'cross', 'read', 'store'].map(
          (name) => fn(name) + ' -> Function:handler.js:first',
        ),
        ...['sameLocal', 'noLocal'].map((name) => fn(name) + ' -> Function:handler.js:other'),
        calls('pass', 'call'),
        calls('sameModule', 'run'),
        calls('sameArg', 'noLocal'),
        calls('write', 'go'),
        calls('seeded', 'go'),
        calls('seeded', 'seeded.other@15:30'),
      ],
    );
  });

  it('reads the nearest closure write through nested blocks in ' + file, async () => {
    await assertCachedCalls(
      {
        [file]: `function first() { return 1; }
function second() { return 2; }
let cb = first;
export function known() {
  cb = second;
  { const guard = true; if (guard) { const keep = 1; cb(); } }
  cb = first;
  { const keep = 2; cb(); }
}
export function shadow() {
  cb = second;
  { const cb = first; cb(); }
}
export function uncertain(flag${file.endsWith('.ts') ? ': boolean' : ''}) {
  cb = second;
  if (flag) cb = first;
  { const keep = 3; cb(); }
}
export function outer() {
  let current = first;
  function inner() {
    current = second;
    { const keep = 4; current(); }
    function deferred() {
      { const keep = 5; current(); }
    }
    return deferred;
  }
  return inner;
}
export function sibling() { cb(); }`,
        [file.endsWith('.ts') ? 'other.ts' : 'other.js']: 'export function second() { return 0; }',
      },
      [
        calls('known', 'second'),
        calls('known', 'first'),
        calls('shadow', 'first'),
        calls('outer.inner@20:2', 'second'),
      ],
      ({ graph }) => {
        const ids = Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id).sort();
        const at = (source: string, target: string, span: string) =>
          'rel:CALLS:' + fn(source) + '->' + fn(target) + ':' + span;
        assert.deepEqual(
          ids,
          [
            at('known', 'second', '6:53:6:57'),
            at('known', 'first', '8:20:8:24'),
            at('shadow', 'first', '12:22:12:26'),
            at('outer.inner@20:2', 'second', '23:22:23:31'),
          ].sort(),
        );
      },
    );
  });

  it('keeps callback writes local to their execution and argument in ' + file, async () => {
    await assertCachedCalls(
      {
        [file]: `function first() { return 1; }
function last() { return 2; }
let current = first;
let direct = () => 0;
export function swap(next) { current = next; current(); return current; }
export function set(next) { direct = next; direct(); return direct; }
export function later() { current(); direct(); }
export function shadow() { const current = first; current(); }
export function known() { current = last; current(); }
export function invoke(cb, next) {
  cb();
  cb = next;
  cb();
}
invoke(first, last);
export function conditional(flag, next) {
  current = last;
  if (flag) current = next;
  current();
}
export function guarded(cb, flag) {
  cb = first;
  if (flag) cb = last;
  cb();
}
export function early(next) { future = next; future(); return future; }
let future = () => 0;
export function laterRead() { future(); }`,
      },
      [
        calls('shadow', 'first'),
        calls('known', 'last'),
        calls('invoke', 'first'),
        calls('invoke', 'last'),
        'File:' + file + ' -> ' + fn('invoke'),
      ],
      ({ graph }) => {
        const callsAtInvoke = [...graph.iterRelationshipsByType('CALLS')]
          .filter((edge) => edge.sourceId === fn('invoke'))
          .map((edge) => edge.id)
          .sort();
        assert.deepEqual(callsAtInvoke, [
          `rel:CALLS:${fn('invoke')}->${fn('first')}:11:2:11:6`,
          `rel:CALLS:${fn('invoke')}->${fn('last')}:13:2:13:6`,
        ]);
        const reads = [...graph.iterRelationshipsByType('ACCESSES')]
          .filter((edge) => edge.sourceId === fn('swap') || edge.sourceId === fn('set'))
          .map((edge) => edge.targetId)
          .sort();
        assert.deepEqual(reads, [`Const:${file}:current`, fn('direct')]);
      },
    );
  });

  it('uses the last uninterrupted assignment for a captured alias in ' + file, async () => {
    await assertCachedCalls(
      {
        [file]: `function first() {}
function last() {}
let cb = first;
cb = last;
export function run() { cb(); }
export function capture() { let pick = first; pick = last; const read = () => pick(); return read; }
export function before() { function read() { pick(); } let pick = last; /* no call */ pick = first; return read; }
export function series() { let pick = first; pick = last; pick = first; function read() { pick(); } return read; }
export function saved() { let pick = first; pick = last; function read() { const copy = pick; copy(); } return read; }
export function delayed(signal) { let pick = first; signal(read); pick = last; function read() { pick(); } return read; }
export function getter(choices) { let pick = first; pick = choices.last; return () => pick(); }
export function compound(signal) { let pick = first, result = signal(read); pick = last; function read() { pick(); } return [read, result]; }
export function conditional(flag) { let pick = first; pick = last; if (flag) pick = first; return () => pick(); }`,
      },
      [
        calls('run', 'last'),
        calls('capture.read@5:59', 'last'),
        calls('before.read@6:27', 'first'),
        calls('series.read@7:72', 'first'),
        calls('saved.read@8:57', 'last'),
      ],
    );
  });

  it(
    'retains arguments and lexical shadowing when a computed value becomes a receiver in ' + file,
    async () => {
      await assertCachedCalls(
        {
          [file]: `function decoy() {}
function trace() { return 'unknown'; }
const registry = { run: decoy };
export function direct() { registry.run(); }
export function byKey(obj, key) { const p = obj[key]; p.run(trace()); }
export function byCopy(obj, key) { const p = obj[key]; const copy = p; copy.run(trace()); }
export function byCall(obj, key) { const p = obj[key](); p.run(trace()); }
export function byGrouping(obj, key) { const p = ((obj[key])); (p).run(trace()); }
export function byNested(obj, key) { const p = obj[key].nested; p.run(trace()); }
export function byDeep(obj, key) { const p = obj[key]; p.nested.run(trace()); }
export function byCallback(fn) { const p = fn(); p.run(trace()); }
export function byReflect(obj, key) { const p = (Reflect.get(obj, key)); p.run(trace()); }
export function byProxy(obj, handler) { const p = new Proxy(obj, handler); p.run(trace()); }
export function byEval(code) { const p = (eval(code)); p.run(trace()); }
export function byAssignment(obj, key) { let p; p = obj[key]; p.run(trace()); }
export function byAssignmentCopy(obj, key) { let p; p = obj[key]; const q = p; q.run(trace()); }
export function shadow(obj, key) {
  const p = obj[key];
  {
    const p = registry;
    p.run();
  }
}
export function sameName() { const p = registry; p.run(); }
export function withWrite(obj, key) { const p = obj[key]; p.run = trace; p.run(); }`,
        },
        [
          calls('direct', 'decoy'),
          fn('direct') + ' -> Property:' + file + ':registry.run',
          calls('byKey', 'trace'),
          calls('byCopy', 'trace'),
          calls('byCall', 'trace'),
          calls('byGrouping', 'trace'),
          calls('byNested', 'trace'),
          calls('byDeep', 'trace'),
          calls('byCallback', 'trace'),
          calls('byReflect', 'trace'),
          calls('byProxy', 'trace'),
          calls('byEval', 'trace'),
          calls('byAssignment', 'trace'),
          calls('byAssignmentCopy', 'trace'),
          calls('shadow', 'decoy'),
          calls('sameName', 'decoy'),
          calls('withWrite', 'trace'),
        ],
      );
    },
  );

  it(
    'carries a local callable through a property extraction or a single-receiver bind in ' + file,
    async () => {
      await assertCachedCalls(
        {
          [file]: `function selected() {}
function decoy() {}
const registry = { run: selected };
const other = { run: decoy };
function invoke(cb) { cb(); }
class Owner { act() {} }
class Other { act() {} }
export function alias() { const fn = registry.run; fn(); }
export function bracket() { const fn = registry['run']; fn(); }
export function copied() { const fn = registry.run; invoke(fn); }
export function shadow() { function selected() {} const fn = registry.run; fn(); }
export function bound() { const fn = selected.bind(undefined); fn(); }
export function method() { const owner = new Owner(); const fn = owner.act.bind(owner); fn(); }
export function property() { const fn = registry.run.bind(registry); fn(); }
export function dynamic(key) { const fn = registry[key]; fn(); }
export function masked(registry) { const fn = registry.run; fn(); }
export function custom(obj) { const fn = obj.bind(obj); fn(); }`,
        },
        [
          calls('alias', 'selected'),
          calls('bracket', 'selected'),
          calls('copied', 'invoke'),
          calls('invoke', 'selected'),
          calls('shadow', 'selected'),
          calls('bound', 'selected'),
          fn('method') + ' -> Class:' + file + ':Owner',
          fn('method') + ' -> Method:' + file + ':Owner.act#0',
          calls('property', 'selected'),
        ],
      );
    },
  );

  it(
    'excludes escaped, rewritten and overridden values while preserving a copied function in ' +
      file,
    async () => {
      await assertCachedCalls(
        {
          [file]: `function selected() {}
function decoy() {}
const stable = { run: selected };
const arrow = { run: () => 1 };
const local = { run: function () {} };
const computed = { ['run']() {} };
export function byArrow() { const f = arrow.run; f(); }
export function byExpression() { const f = local.run; f(); }
export function byMethod() { const f = computed['run']; f(); }
export function shadow(stable) { stable.run = decoy; }
export function intact() { const f = stable.run; f(); }
export function before() { const v = { run: selected }; const f = v.run; v.run = decoy; f(); }
export function after(flag) { const v = { run: selected }; if (flag) v.run = decoy; const f = v.run; f(); }
export function escaped(unknown) { const v = { run: selected }; unknown(v); const f = v.run; f(); }
export function spread(unknown) { const v = { run: selected, ...unknown }; const f = v.run; f(); }
function replaced() {}
export function override(unknown) { replaced.bind = unknown; const f = replaced.bind(undefined); f(); }
const wrapper = { run: replaced };
export function wrapped() { const f = wrapper.run.bind(wrapper); f(); }
class Service { static act() {} }
export function masked(Service) { const f = Service.act.bind(Service); f(); }`,
        },
        [
          calls('byArrow', 'arrow.run'),
          calls('byExpression', 'local.run'),
          fn('byMethod') + ' -> Method:' + file + ':computed.run#0',
          calls('intact', 'selected'),
          calls('before', 'selected'),
          // The read follows the conditional write. Both paths can reach this call.
          calls('after', 'selected'),
          calls('after', 'decoy'),
        ],
        ({ graph }) => {
          for (const target of ['selected', 'decoy'])
            assertCallAt(graph, fn('after'), fn(target), '13:101:13:104');
        },
      );
    },
  );

  it('forgets a later method copy after passing its object to bind in ' + file, async () => {
    await assertCachedCalls(
      {
        [file]: `function original() {}
export function receiver(mutate) {
  const api = { run: original };
  mutate.bind(api)();
  const f = api.run;
  f();
}
export function partial(mutate) {
  const api = { run: original };
  mutate.bind(undefined, api)();
  const f = api.run;
  f();
}
export function saved(mutate) {
  const api = { run: original, change: mutate };
  const apply = api.change.bind(api);
  apply();
  const f = api.run;
  f();
}
export function method() {
  const api = { run: original };
  const f = api.run.bind(api);
  f();
}
export function before(mutate) {
  const api = { run: original };
  const f = api.run;
  mutate.bind(api)();
  f();
}`,
      },
      [calls('method', 'original'), calls('before', 'original')],
    );
  });

  it('ends the initial callback at its direct reassignment in ' + file, async () => {
    const annotation = file.endsWith('.ts') ? ': number' : '';
    await assertCachedCalls(
      {
        [file]: `function replacement() { return 2; }
export function changed() {
  let task = ()${annotation} => 1;
  task = () => 2;
  return task();
}
export function grouped() { let task = (() => 1); task = () => 2; return task(); }
export function expression() { var task = function () { return 1; }; task = () => 2; return task(); }
export function named() {
  let task = () => 1;
  const first = task();
  task = replacement;
  return first + task();
}
export function repeated() {
  let task = () => 1;
  const first = task();
  task = () => 2;
  return first + task();
}
export function saved() {
  let task = () => 1;
  const copy = task;
  task = () => 2;
  return copy();
}
export function shadow() {
  let task = () => 1;
  { let task = () => 2; task = replacement; }
  return task();
}
export function captured() {
  let task = () => 1;
  function call() { return task(); }
  const first = call();
  task = () => 2;
  return first;
}
export function restored() {
  let task = () => 1;
  const pair = [task];
  [task] = pair;
  return task();
}`,
      },
      [
        calls('named', 'named.task@9:2'),
        calls('named', 'replacement'),
        calls('repeated', 'repeated.task@15:2'),
        calls('saved', 'saved.task@21:2'),
        calls('shadow', 'shadow.task@27:2'),
        calls('captured', 'captured.call@33:2'),
        calls('captured.call@33:2', 'captured.task@32:2'),
        calls('restored', 'restored.task@39:2'),
      ],
    );
  });

  it('snapshots mutable sources before later assignments in ' + file, async () => {
    await assertCachedCalls(
      {
        [file]: `function selected() {}
function decoy() {}
let current = selected;
const slots = { run: current };
current = decoy;
export function extracted() { const f = slots.run; f(); }
export function local(flag) {
  let value = selected;
  const box = { run: value };
  if (flag) value = decoy;
  const f = box.run;
  f();
}
export function bound() {
  let value = selected;
  const f = value.bind(undefined);
  value = decoy;
  f();
}
export function uncertain(flag) {
  let value = selected;
  if (flag) value = decoy;
  const f = value.bind(undefined);
  f();
}
function original() {}
const operations = { run: original };
export function overridden(replace) {
  const method = operations.run;
  method.bind = replace;
  const f = operations.run.bind(operations);
  f();
}`,
      },
      [calls('extracted', 'selected'), calls('local', 'selected'), calls('bound', 'selected')],
    );
  });
}
