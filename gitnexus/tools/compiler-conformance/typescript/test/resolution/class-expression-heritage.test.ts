import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { useFixture } from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const extension of ['js', 'ts']) {
  describe('inheritance source ranges in .' + extension, () => {
    const entry = 'entry.' + extension;
    const provider = 'provider.' + extension;
    const decoy = 'decoy.' + extension;
    const typed = extension === 'ts';
    const sites: string[] = [];
    const result = useFixture(
      'heritage-binding',
      {
        [provider]:
          'export class Base { read(){ return 1 } }' +
          (typed ? '\nexport interface Contract { read(): number }' : ''),
        [decoy]: 'export class Base { read(){ return 2 } }',
        [entry]: `import { Base as Parent${typed ? ', Contract' : ''} } from './provider.js'
import * as other from './decoy.js'
export class Child extends Parent${typed ? ' implements Contract' : ''} { read(){ return super.read() } }
export class Second extends other.Base { read(){ return super.read() } }
export class Unknown extends (Math.random() ? other.Base : Parent) {}`,
      },
      {
        workerPoolSize: 1,
        skipDerivedGraphPhases: true,
        onScopeResolved({ parsedFiles, referenceBindings }) {
          for (const file of parsedFiles) {
            for (const site of file.referenceSites) {
              if (site.kind !== 'inherits') continue;
              const binding = referenceBindings.get(site);
              assert.ok(binding);
              assert.equal(binding.status, 'resolved');
              assert.equal(binding.basis, 'inheritance');
              const { startLine, startCol, endLine, endCol } = site.atRange;
              sites.push(
                `${file.filePath}:${startLine}:${startCol}-${endLine}:${endCol} ${site.name} -> ${binding.targetDefIds.join(',')}`,
              );
            }
          }
        },
      },
    );

    it('retains complete source bindings independently of graph edge IDs', () => {
      const { graph } = result();
      const expectedSites = [
        `${entry}:3:27-3:33 Parent -> def:${provider}#1:7:Class:Base`,
        `${entry}:4:28-4:38 other.Base -> def:${decoy}#1:7:Class:Base`,
      ];
      const expectedEdges = [
        `rel:EXTENDS:Class:${entry}:Child->Class:${provider}:Base:3:27`,
        `rel:EXTENDS:Class:${entry}:Second->Class:${decoy}:Base:4:28`,
        `rel:CALLS:Method:${entry}:Child.read#0->Method:${provider}:Base.read#0:${typed ? '3:71:3:83' : '3:51:3:63'}`,
        `rel:CALLS:Method:${entry}:Second.read#0->Method:${decoy}:Base.read#0:4:56:4:68`,
      ];
      if (typed) {
        expectedSites.push(`${entry}:3:45-3:53 Contract -> def:${provider}#2:7:Interface:Contract`);
        expectedEdges.push(
          `rel:IMPLEMENTS:Class:${entry}:Child->Interface:${provider}:Contract:3:45`,
        );
      }
      assert.deepEqual(sites.sort(), expectedSites.sort());
      const edges = (['EXTENDS', 'IMPLEMENTS', 'CALLS'] as const).flatMap((type) =>
        Array.from(graph.iterRelationshipsByType(type), (edge) => edge.id),
      );
      assert.deepEqual(edges.sort(), expectedEdges.sort());
    });
  });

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
