import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

const project = new URL(
  '../../../../../test/fixtures/compiler-conformance/typescript-ambient-namespace-merging/',
  import.meta.url,
);

test('reopened ambient declarations share an owner unless an export list makes it private', async () => {
  const files = Object.fromEntries(
    ['ambient.ts', 'registry.d.ts', 'use.ts'].map((file) => [
      file,
      readFileSync(new URL(file, project), 'utf8'),
    ]),
  );
  await assertCachedCalls(files, [], ({ graph }) => {
    const owners = [...graph.iterNodes()]
      .filter(({ label }) => label === 'Interface' || label === 'Enum')
      .map(({ id }) => id);
    assert.deepEqual(owners.sort(), [
      'Enum:ambient.ts:Host.Flags',
      'Interface:ambient.ts:Explicit.Item',
      'Interface:ambient.ts:Host.Item',
      'Interface:ambient.ts:Listed.Local@10:27',
      'Interface:ambient.ts:Listed.Local@9:27',
      'Interface:ambient.ts:Listed.Visible@10:62',
      'Interface:ambient.ts:Listed.Visible@9:61',
      'Interface:ambient.ts:Parent.Inner.Item',
      'Interface:ambient.ts:World',
      'Interface:registry.d.ts:Library.Child.Inner',
      'Interface:registry.d.ts:Library.Data',
    ]);
    const uses = [...graph.iterRelationshipsByType('USES')].map(
      ({ sourceId, targetId }) => sourceId + ' -> ' + targetId,
    );
    assert.deepEqual(uses.sort(), [
      'Function:ambient.ts:collect -> Enum:ambient.ts:Host.Flags',
      'Function:ambient.ts:collect -> Interface:ambient.ts:Host.Item',
      'Function:ambient.ts:control -> Interface:ambient.ts:Explicit.Item',
      'Function:ambient.ts:listed -> Interface:ambient.ts:Listed.Visible@10:62',
      'Function:ambient.ts:listed -> Interface:ambient.ts:Listed.Visible@9:61',
      'Function:ambient.ts:nested -> Interface:ambient.ts:Parent.Inner.Item',
      'Function:ambient.ts:world -> Interface:ambient.ts:World',
      'Function:use.ts:read -> Interface:registry.d.ts:Library.Child.Inner',
      'Function:use.ts:read -> Interface:registry.d.ts:Library.Data',
    ]);
    const properties = [...graph.iterRelationshipsByType('HAS_PROPERTY')];
    for (const [owner, names] of [
      ['Interface:ambient.ts:Host.Item', ['left', 'right']],
      ['Enum:ambient.ts:Host.Flags', ['First', 'Second']],
      ['Interface:registry.d.ts:Library.Child.Inner', ['first', 'last']],
    ] as const) {
      const owned = properties.filter((edge) => edge.sourceId === owner);
      assert.deepEqual(
        owned.map((edge) => edge.targetId).sort(),
        names.map((name) => 'Property:' + owner.slice(owner.indexOf(':') + 1) + '.' + name),
      );
    }
  });
});
