import assert from 'node:assert/strict';
import { test } from 'node:test';
import { relationshipSite } from '../../../compare.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { javascriptReport } from '../../../javascript/compiler-report.mjs';
import { locatedCalls } from '../../../native/graph.mjs';
import { comparePublishedCalls } from '../../check.mjs';
import { compilerReport } from '../../compiler-report.mjs';

for (const file of ['app.js', 'app.ts']) {
  test('keeps parenthesized argument values private to their own callback in ' + file, async () => {
    const fn = 'Function:' + file + ':';
    await assertCachedCalls(
      {
        [file]: `function input(){return 1}
function invoke(o){return o.fn()}
function unrelated(o){return o.fn()}
function unknown(o){return o.fn()}
export function run(){return invoke({fn:((input))})}
export function shadow(input){return unknown({fn:(input)})}`,
      },
      [
        fn + 'run -> ' + fn + 'invoke',
        fn + 'shadow -> ' + fn + 'unknown',
        fn + 'invoke -> ' + fn + 'input',
      ],
      ({ graph }) => {
        const target = [...graph.iterRelationshipsByType('CALLS')].find(
          (e) => e.targetId === fn + 'input',
        );
        assert.ok(target);
        assert.deepEqual(relationshipSite('CALLS', target, file), {
          file,
          start: '2:26',
          end: '2:32',
        });
      },
    );
  });

  test('keeps object callbacks on their own parameter and caller in ' + file, async () => {
    const annotation = file.endsWith('.ts') ? ': { read: () => number }' : '';
    const library = file.replace('app', 'lib');
    const app = 'Function:' + file + ':';
    const lib = 'Function:' + library + ':';
    await assertCachedCalls(
      {
        [library]: `export function pick(o${annotation}) { return o.read() }
export const single = (o${annotation}) => o.read()
export function decoy(o${annotation}) { return o.read() }
export function other() { return 7 }
export function opaque(o${annotation}, next${annotation}) { o = next; return o.read() }`,
        [file]: `import { pick, single, other, opaque } from './lib.js'
function first() { return 1 }
function second() { return 2 }
function wrong() { return 3 }
export function alpha() { return pick({ read: () => first() }) }
export function beta() { return pick({ read: function () { return second() } }) }
export function gamma() { return single({ read: first }) }
export function bad(next${annotation}) { return opaque({ read: wrong }, next) }
export function called() { return other.call({ read: wrong }) }
export function applied() { return other.apply({ read: wrong }, []) }
export function inline() { return pick({ read() { return 4 } }) }
export function getter(x${annotation}) { return pick({ get read() { return x.read } }) }
const custom = { call(o${annotation.replace('read', 'load')}) { return o.load() } }
export function ownMethod() { return custom.call({ load: first }) }`,
      },
      [
        app + 'alpha -> ' + lib + 'pick',
        app + 'alpha.read@4:40 -> ' + app + 'first',
        app + 'beta -> ' + lib + 'pick',
        app + 'beta.read@5:39 -> ' + app + 'second',
        app + 'gamma -> ' + lib + 'single',
        app + 'bad -> ' + lib + 'opaque',
        app + 'inline -> ' + lib + 'pick',
        app + 'getter -> ' + lib + 'pick',
        app + 'ownMethod -> Method:' + file + ':custom.call#1',
        'Method:' + file + ':custom.call#1 -> ' + app + 'first',
        lib + 'pick -> Method:' + file + ':inline.read@10:41#0',
        lib + 'pick -> ' + app + 'alpha.read@4:40',
        lib + 'pick -> ' + app + 'beta.read@5:39',
        lib + 'single -> ' + app + 'first',
      ],
      ({ graph, repoPath, usedWorkerPool }) => {
        if (usedWorkerPool && annotation) {
          const reference = compilerReport(repoPath);
          const callbacks = reference.declaredCallbacks.filter((p) => p.property === 'read');
          assert.equal(callbacks.length, 4);
          const inputs = reference.callbackInputs.filter((i) => i.property === 'read');
          for (const input of inputs)
            assert.ok(
              callbacks.some(
                (p) =>
                  p.site.file === input.invocation.file &&
                  p.site.start === input.invocation.start &&
                  p.site.end === input.invocation.end,
              ),
            );
          assert.deepEqual(inputs.flatMap((i) => i.targets).sort(), [
            'app.ts#11:41',
            'app.ts#2:0',
            'app.ts#5:46',
            'app.ts#6:45',
          ]);
        }
        const targets = [...graph.iterRelationshipsByType('CALLS')].filter(
          (edge) => edge.sourceId === lib + 'pick',
        );
        assert.equal(targets.length, 3);
        for (const edge of targets) {
          assert.equal(edge.reason, 'callable-value-flow');
          assert.equal(edge.confidence, 0.7);
        }
      },
    );
  });

  test(
    'uses the exact parameter object and excludes unrelated registrations in ' + file,
    async () => {
      const annotation = file.endsWith('.ts') ? ': { read: () => number }' : '';
      const optional = annotation ? ': { read?: () => number }' : '';
      const fn = 'Function:' + file + ':';
      await assertCachedCalls(
        {
          [file]: `function hit() { return 1 }
function wrong() { return 2 }
export const unrelated = { read: wrong }
export function invoke(first${annotation}, second${annotation}) { second.read() }
export function direct() { invoke({ read: wrong }, { read: hit }) }
export function opaque(x${optional}) { invoke({ read: wrong }, { read: wrong, ...x }) }
export function single(o${annotation}) { return o.read() }
export function adjacent() { const obj = { read: hit }; return single(obj) }
export function retain(o${annotation}) { return o.read() }
export function disjoint() { return retain({ read: hit, ...{ extra: wrong } }) }
export function masked(o${annotation.replace('read', 'hidden')}) { return o.hidden() }
export function computed(key${annotation ? ': string' : ''}) { return masked({ hidden: wrong, [key]: hit }) }`,
        },
        [
          fn + 'direct -> ' + fn + 'invoke',
          fn + 'opaque -> ' + fn + 'invoke',
          fn + 'invoke -> ' + fn + 'hit',
          fn + 'adjacent -> ' + fn + 'single',
          fn + 'single -> ' + fn + 'hit',
          fn + 'disjoint -> ' + fn + 'retain',
          fn + 'retain -> ' + fn + 'hit',
          fn + 'computed -> ' + fn + 'masked',
        ],
        ({ graph }) => {
          const edges = [...graph.iterRelationshipsByType('CALLS')].filter(
            (e) => e.targetId === fn + 'hit',
          );
          for (const edge of edges) {
            assert.equal(edge.reason, 'callable-value-flow');
            assert.equal(edge.confidence, 0.8);
          }
          const sites = edges.map((e) => relationshipSite('CALLS', e, file)?.start).sort();
          assert.deepEqual(sites, annotation ? ['4:88', '7:59', '9:59'] : ['4:40', '7:35', '9:35']);
        },
      );
    },
  );

  test('keeps parameter object identity through a barrel and mixed inputs in ' + file, async () => {
    const param = (name: string) =>
      file.endsWith('.ts')
        ? name + ': { read: () => number }'
        : '/** @type {{ read: () => number }} */ ' + name;
    const library = file.replace('app', 'lib');
    const app = 'Function:' + file + ':';
    const lib = 'Function:' + library + ':';
    await assertCachedCalls(
      {
        [library]: `export function replace(${param('o')}, ${param('next')}) { o = next; return o.read() }
export function call(${param('o')}) { return o.read() }
export function decoy(${param('o')}) { return o.read() }`,
        [file.replace('app', 'api')]: "export { replace as pick, call } from './lib.js'",
        [file]: `import { pick, call } from './api.js'
function first() { return 1 }
function second() { return 2 }
function third() { return 3 }
function wrong() { return 4 }
const shared = { read: second }
export function change(${param('x')}) { const n = pick({ read: wrong }, { ...x, read: first }); return n }
export function one() { return call({ read: first }) }
export function two() { return call(shared) }
export function local() { const x = { read: third }; call(x); return call(x) }
export function opaque(${param('x')}) { return call(x) }`,
      },
      [
        app + 'change -> ' + lib + 'replace',
        app + 'one -> ' + lib + 'call',
        app + 'two -> ' + lib + 'call',
        // The graph aggregates repeated free calls by caller and target.
        app + 'local -> ' + lib + 'call',
        app + 'opaque -> ' + lib + 'call',
        lib + 'replace -> ' + app + 'first',
        lib + 'call -> ' + app + 'first',
        lib + 'call -> ' + app + 'second',
        lib + 'call -> ' + app + 'third',
      ],
      ({ graph, repoPath, usedWorkerPool }) => {
        const body = [...graph.iterRelationshipsByType('CALLS')].filter(
          (edge) => edge.sourceId === lib + 'call',
        );
        assert.equal(body.length, 3);
        assert.ok(body.every((edge) => edge.reason === 'callable-value-flow'));
        if (!usedWorkerPool) return;
        const report = javascriptReport({
          root: repoPath,
          files: [file, library, file.replace('app', 'api')],
          names: new Set(['call']),
        });
        assert.deepEqual(report.diagnostics, []);
        const repeated = report.publishedCalls.filter((c) => c.caller === file + '#10:7');
        assert.deepEqual(
          repeated.map((c) => c.start),
          ['10:53', '10:69'],
        );
        assert.ok(repeated.every((c) => c.target === library + '#2:7'));
      },
    );
  });

  test('forwards a nested callback through the selected parameter object in ' + file, async () => {
    const callback = file.endsWith('.ts') ? ': () => void' : '';
    const options = callback ? ': { run: (cb: () => void) => void }' : '';
    const fn = 'Function:' + file + ':';
    await assertCachedCalls(
      {
        [file]: `function execute(cb${callback}) { cb() }
function work() {}
function unrelated(cb${callback}) { cb() }
export const other = { run: unrelated }
export function invoke(opts${options}, cb${callback}) { opts.run(cb) }
export function run() { invoke({ run: execute }, work) }`,
      },
      [
        fn + 'run -> ' + fn + 'invoke',
        fn + 'invoke -> ' + fn + 'execute',
        fn + 'execute -> ' + fn + 'work',
      ],
      ({ graph }) => {
        const forwarded = [...graph.iterRelationshipsByType('CALLS')].filter(
          (e) => e.reason === 'callable-value-flow',
        );
        const sites = forwarded.map((e) => relationshipSite('CALLS', e, file)?.start).sort();
        assert.deepEqual(sites, callback ? ['1:35', '5:82'] : ['1:23', '5:35']);
      },
    );
  });

  test('preserves the parameter object returned by an identity wrapper in ' + file, async () => {
    const annotation = file.endsWith('.ts') ? ': { read: () => number }' : '';
    const fn = 'Function:' + file + ':';
    await assertCachedCalls(
      {
        [file]: `function hit() { return 1 }
export function identity(o${annotation}) { return o }
export function saved() { const out = identity({ read: hit }); return out.read() }`,
      },
      [fn + 'saved -> ' + fn + 'identity', fn + 'saved -> ' + fn + 'hit'],
      ({ graph }) => {
        const target = [...graph.iterRelationshipsByType('CALLS')].find(
          (e) => e.targetId === fn + 'hit',
        );
        assert.ok(target);
        assert.deepEqual(relationshipSite('CALLS', target, file), {
          file,
          start: '3:70',
          end: '3:80',
        });
      },
    );
  });

  test('binds immutable object aliases at their declaration in ' + file, async () => {
    const annotation = file.endsWith('.ts') ? ': Shape' : '';
    const jsdoc = annotation ? '' : '/** @type {Shape} */\n';
    const source = `function decoy() {}
export const unrelated = { save: decoy };
const library = { save() {} };
const copy = library;
export function hidden() { const library = { save() {} }; copy.save() }
export function shadowed() { const copy = { save() {} }; copy.save() }
export const exposed = { save() {} };
const alias = exposed;
export function forwarded() { alias.save() }
const owner = { save() {}, label: 'public' };
export const shared = owner;
export function published() { shared.save() }
export function local() {
  const original = { save() {} };
  const current = original;
  current.save();
}
export function invoke() { const save = copy.save; save() }
class Shape { save() {} }
const item = { save() {} };
${jsdoc}const reference${annotation} = item;
export function typedAlias() { const save = reference.save; save() }
${jsdoc}const value${annotation} = { save() {} };
const state = value;
export function typedSource() { const save = state.save; save() }
export function changeOriginal(flag = false) {
  const root = { start() {} };
  const copy = root;
  if (flag) root.start = () => {};
  copy.start();
}
export function changeCopy(flag = false) {
  const root = { stop() {} };
  const copy = root;
  if (flag) copy.stop = () => {};
  copy.stop();
}
export function uncertain(key = 'other') {
  const root = { poll() {}, [key]() {} };
  const copy = root;
  copy.poll();
}
export function spread(extra = {}) {
  const root = { test() {}, ...extra };
  const copy = root;
  copy.test();
}
export function escaped(extra = {}) {
  const root = { read() {} };
  const copy = root;
  Object.assign(copy, extra);
  copy.read();
}
import { save as initial } from './dep.js';
export function before() {
  const record = { run: initial, inspect() {} };
  const save = record.run;
  const alias = record;
  save();
}`;
    const call = (name: string, owner: string) =>
      'Function:' + file + ':' + name + ' -> Method:' + file + ':' + owner + '#0';
    const expected = [
      call('hidden', 'library.save'),
      call('shadowed', 'shadowed.save@5:44'),
      call('forwarded', 'exposed.save'),
      call('published', 'owner.save'),
      call('local', 'local.save@13:21'),
      call('invoke', 'library.save'),
      call('typedAlias', 'Shape.save'),
      call('typedSource', 'Shape.save'),
      'Function:' + file + ':before -> Function:dep.js:save',
    ];
    const files = { [file]: source, 'dep.js': 'export function save() {}' };
    await assertCachedCalls(files, expected, ({ graph, repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const report = javascriptReport({
        root: repoPath,
        files: Object.keys(files),
        names: new Set(['save']),
      });
      assert.deepEqual(report.diagnostics, []);
      assert.equal(report.publishedCalls.length, expected.length);
      comparePublishedCalls(report.publishedCalls, locatedCalls(graph), []);
    });
  });

  test('binds direct calls to the local object that owns the function in ' + file, async () => {
    const source = `function first() { return 1 }
function second() { return 2 }
export function pick() {
  const box = { queryFn: () => first() };
  {
    const box = { queryFn: function () { return second() } };
    box.queryFn();
  }
  return box.queryFn?.();
}
export function changed() {
  const box = { queryFn: () => first() };
  box.queryFn = second;
  return box.queryFn();
}
export function uncertain(key = 'other') {
  const box = { queryFn: () => first(), [key]: second };
  return box.queryFn();
}`;
    const prefix = 'Function:' + file + ':';
    const outer = prefix + 'pick.queryFn@3:16';
    const inner = prefix + 'pick.queryFn@5:18';
    await assertCachedCalls(
      { [file]: source },
      [
        prefix + 'pick -> ' + outer,
        prefix + 'pick -> ' + inner,
        outer + ' -> ' + prefix + 'first',
        inner + ' -> ' + prefix + 'second',
        prefix + 'changed.queryFn@11:16 -> ' + prefix + 'first',
        prefix + 'changed -> ' + prefix + 'second',
        prefix + 'uncertain.queryFn@16:16 -> ' + prefix + 'first',
      ],
      ({ graph, repoPath, usedWorkerPool }) => {
        if (usedWorkerPool && file === 'app.ts') compilerReport(repoPath);
        const calls = Array.from(graph.iterRelationshipsByType('CALLS'))
          .filter(
            (edge) => edge.sourceId === prefix + 'pick' || edge.sourceId === prefix + 'changed',
          )
          .map((edge) => {
            const site = relationshipSite('CALLS', edge, file);
            return [site?.start, site?.end, edge.targetId];
          });
        assert.deepEqual(calls.sort(), [
          ['14:9', '14:22', prefix + 'second'],
          ['7:4', '7:17', inner],
          ['9:9', '9:24', outer],
        ]);
      },
    );
  });
}

test('excludes bodyless signatures from parameter object inputs', async () => {
  await assertCachedCalls(
    {
      'app.ts': `declare function absent(): number;
export function invoke(o: { read: () => number }) { return o.read() }
export function caller() { return invoke({ read: absent }) }`,
    },
    ['Function:app.ts:caller -> Function:app.ts:invoke'],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) {
        const reference = compilerReport(repoPath);
        assert.equal(
          reference.publishedCalls.find((c) => c.start === '2:59').target,
          'app.ts#2:34',
        );
      }
    },
  );
});

test('checks the selected local function signature before publishing its call', async () => {
  const run = 'Function:app.ts:select.run@1:16';
  const plain = 'Function:app.ts:select.plain@1:45';
  await assertCachedCalls(
    {
      'app.ts': `export function select() {
  const box = { run: <T>(value: T) => value, plain: (n: number) => n };
  box.run<number>(1);
  box.run<string>(1);
  box.plain<number>(1);
  box.plain();
  box.plain('x');
  box.plain(1);
}`,
    },
    ['Function:app.ts:select -> ' + run, 'Function:app.ts:select -> ' + plain],
    ({ graph, repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:4:18 TS2345',
          'app.ts:5:12 TS2558',
          'app.ts:6:6 TS2554',
          'app.ts:7:12 TS2345',
        ]);
      const calls = Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => {
        const site = relationshipSite('CALLS', edge, 'app.ts');
        return [site?.start, site?.end, edge.targetId];
      });
      assert.deepEqual(calls.sort(), [
        ['3:2', '3:20', run],
        ['8:2', '8:14', plain],
      ]);
    },
  );
});
