import assert from 'node:assert/strict';
import { test } from 'node:test';
import { relationshipSite } from '../../../compare.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { compilerReport } from '../../compiler-report.mjs';

for (const file of ['app.js', 'app.ts']) {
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
