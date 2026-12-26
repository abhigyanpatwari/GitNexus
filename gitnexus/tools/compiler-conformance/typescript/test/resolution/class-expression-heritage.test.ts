import assert from 'node:assert/strict';
import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const extension of ['js', 'ts']) {
  it('keeps same-name class expressions on their own bases in .' + extension, async () => {
    const entry = 'entry.' + extension;
    const first = 'provider.' + extension;
    const second = 'decoy.' + extension;
    const base = 'export class Base { make() { return 0; } }';
    await assertCachedCalls(
      {
        [first]: base,
        [second]: base,
        [entry]: `import { Base } from './provider.js';
import { Base as Decoy } from './decoy.js';
export const First = class Same extends Base { run() { return super.make(); } };
export const Second = class Same extends Decoy { run() { return super.make(); } };
export const Unknown = class Same extends (Math.random() ? Decoy : Base) {
  run() { return super.make(); }
};`,
      },
      [
        `Method:${entry}:Same@2:21.run#0 -> Method:${first}:Base.make#0`,
        `Method:${entry}:Same@3:22.run#0 -> Method:${second}:Base.make#0`,
      ],
      ({ graph }) => {
        assert.deepEqual(
          Array.from(graph.iterRelationshipsByType('EXTENDS'), (edge) => edge.id).sort(),
          [
            `rel:EXTENDS:Class:${entry}:Same@2:21->Class:${first}:Base:3:40`,
            `rel:EXTENDS:Class:${entry}:Same@3:22->Class:${second}:Base:4:41`,
          ],
        );
      },
    );
  });
}

it('starts a new super binding inside a class expression passed to a decorator factory', async () => {
  const base =
    'export class Base { make(..._x: unknown[]) { return (..._args: unknown[]) => {}; } }';
  await assertCachedCalls(
    {
      'provider.ts': base,
      'decoy.ts': base,
      'entry.ts': `import { Base } from './provider.js';
import { Base as Decoy } from './decoy.js';
export class Host extends Base {
  build() {
    class Inner extends Base {
      @(super.make(class Other extends Decoy {
        run() { return super.make(); }
      }))
      read() {}
    }
    return Inner;
  }
}`,
    },
    [
      'Method:entry.ts:Host.build#0 -> Method:provider.ts:Base.make',
      'Method:entry.ts:Host.Inner.Other@5:19.run#0 -> Method:decoy.ts:Base.make',
    ],
    ({ graph }) => {
      assert.deepEqual(
        Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id).sort(),
        [
          'rel:CALLS:Method:entry.ts:Host.Inner.Other@5:19.run#0->Method:decoy.ts:Base.make:7:23:7:35',
          'rel:CALLS:Method:entry.ts:Host.build#0->Method:provider.ts:Base.make:6:8:8:8',
        ],
      );
    },
  );
});
