import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { useFixture } from '../../../support/fixtures.js';

const contract = 'interface Out { callOut(): void; }';
const target = ' -> Method:helper.ts:Out.callOut#0';

it('requires a visible interface even if an unimported module has the only matching method', async () => {
  await assertCachedCalls(
    {
      'helper.ts': 'export ' + contract,
      'app/hidden.ts': 'export function hidden(a: Out) { a.callOut(); }',
      'app/visible.ts': `import type { Out } from '../helper';
import type * as API from '../helper';
export function use(a: Out) { a.callOut(); }
export function qualified(a: API.Out) { a.callOut(); }`,
    },
    ['Function:app/visible.ts:use' + target, 'Function:app/visible.ts:qualified' + target],
  );
});

for (const include of [true, false]) {
  describe((include ? 'included' : 'excluded') + ' script interface', () => {
    const result = useFixture(
      'script-interfaces',
      {
        'helper.ts': contract,
        'app/site.ts': 'export function use(a: Out) { a.callOut(); }',
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'esnext', moduleResolution: 'bundler', noEmit: true },
          include: [include ? '**/*.ts' : 'app/**/*.ts'],
        }),
      },
      { workerPoolSize: 1, skipDerivedGraphPhases: true },
    );
    it('uses the caller’s project membership for type annotations', () => {
      const calls = [...result().graph.iterRelationshipsByType('CALLS')];
      assert.deepEqual(
        calls.map((call) => call.sourceId + ' -> ' + call.targetId),
        include ? ['Function:app/site.ts:use' + target] : [],
      );
    });
  });
}

it('keeps an interface declared in a function local to that function', async () => {
  await assertCachedCalls(
    {
      'input.ts': `function outer() {
  interface Local { run(): void; }
  function inside(a: Local) { a.run(); }
}
function sibling(a: Local) { a.run(); }`,
    },
    ['Function:input.ts:outer.inside@2:2 -> Method:input.ts:Local.run#0'],
  );
});
