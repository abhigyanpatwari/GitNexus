import assert from 'node:assert/strict';
import { test } from 'node:test';
import { relationshipSite } from '../../../compare.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { javascriptReport } from '../../../javascript/compiler-report.mjs';
import { locatedCalls } from '../../../native/graph.mjs';
import { comparePublishedCalls } from '../../check.mjs';
import { compilerReport } from '../../compiler-report.mjs';

for (const file of ['app.js', 'app.ts']) {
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
