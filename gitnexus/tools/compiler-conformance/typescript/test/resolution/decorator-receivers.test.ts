import assert from 'node:assert/strict';
import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('evaluates decorator receivers outside the decorated class and keeps the caller of each arrow', async () => {
  const base =
    'export class Base { make(..._args: unknown[]) { return (..._args: unknown[]) => {}; } decorate(..._args: unknown[]) {} }';
  await assertCachedCalls(
    {
      'provider.ts': base,
      'decoy.ts': base,
      'entry.ts': `import { Base } from './provider.js';
import { Base as Decoy } from './decoy.js';
export class Host extends Base {
  local() { return (..._args: unknown[]) => {}; }
  build() {
    class Inner extends Decoy {
      @(super.make(() => {
        const runner = () => super.make();
        class Other extends Decoy { run() { return super.make(); } }
        return runner;
      }))
      read() { return super.make(); }
      @(super.decorate)
      write() {}
      @(this.local())
      check() {}
    }
    return Inner;
  }
}`,
    },
    [
      'Method:entry.ts:Host.build#0 -> Method:provider.ts:Base.make',
      'Function:entry.ts:fn@6:19.runner@7:8 -> Method:provider.ts:Base.make',
      'Method:entry.ts:Host.Inner.Other.run#0 -> Method:decoy.ts:Base.make',
      'Method:entry.ts:Host.Inner.read#0 -> Method:decoy.ts:Base.make',
      'Method:entry.ts:Host.build#0 -> Method:entry.ts:Host.local#0',
    ],
    ({ graph }) => {
      assert.deepEqual(
        Array.from(graph.iterRelationshipsByType('ACCESSES'), (edge) => edge.id).sort(),
        [
          'rel:ACCESSES:Method:entry.ts:Host.build#0->Class:entry.ts:Host.Inner:read:18:11:18:16',
          'rel:ACCESSES:Method:entry.ts:Host.build#0->Method:provider.ts:Base.decorate:read:13:8:13:22',
        ],
      );
    },
  );
});
