import assert from 'node:assert/strict';
import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('maps a TypeScript overload body through the Vue script offset before the graph join', async () => {
  await assertCachedCalls(
    {
      'Component.vue': `<template><p>Content</p></template>
<script lang="ts">
class Good {}
class Bad {}
class Decoy { run(x: number) { return new Bad(); } } class Box { run(x: number): Good;
  run(x: string): Good;
  run(x: string | number) { return new Good(); }
}
export function invoke(b: Box) { b.run(1); }
</script>`,
    },
    [
      'Function:Component.vue:invoke -> Method:Component.vue:Box.run',
      'Method:Component.vue:Decoy.run -> Class:Component.vue:Bad',
      'Method:Component.vue:Box.run -> Class:Component.vue:Good',
    ],
    ({ graph }) => {
      const body = graph.getNode('Method:Component.vue:Box.run')?.properties;
      assert.equal(body?.startLine, 6);
      assert.equal(body?.startColumn, 2);
    },
  );
});

it('preserves method identity and separates static helpers from instance contracts', async () => {
  await assertCachedCalls(
    {
      'Component.vue': `<template><p>Value</p></template>
<script lang="ts">
interface Contract { read(): number }
class Source { read(){return 1;} }
class Parent extends Source implements Contract {}
class Derived extends Parent { static read(){return 2;} }
class Final extends Derived {}
</script>`,
    },
    [],
    ({ graph }) => {
      const source = 'Method:Component.vue:Source.read';
      assert.equal(graph.getNode(source)?.properties.isStatic, false);
      assert.equal(graph.getNode('Method:Component.vue:Derived.read')?.properties.isStatic, true);
      assert.deepEqual([...graph.iterRelationshipsByType('METHOD_OVERRIDES')], []);
      assert.deepEqual(
        [...graph.iterRelationshipsByType('METHOD_IMPLEMENTS')].map(({ sourceId, targetId }) => [
          sourceId,
          targetId,
        ]),
        [[source, 'Method:Component.vue:Contract.read']],
      );
    },
  );
});
