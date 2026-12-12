import assert from 'node:assert/strict';
import { it } from 'node:test';
import { analyzeFixture } from '../fixture.js';

it('keeps identical method, field and callback names in their own Go package (#4027)', async () => {
  const { graph } = await analyzeFixture('compiler-conformance/go-callback-ownership');
  for (const [type, from, to] of [
    ['HAS_METHOD', 'Client', 'Run'],
    ['HAS_PROPERTY', 'Client', 'ID'],
    ['CALLS', 'Apply', 'Step'],
  ] as const) {
    const packages = new Set(['service000000', 'service000001']);
    for (const edge of graph.iterRelationshipsByType(type)) {
      const source = graph.getNode(edge.sourceId)?.properties;
      const target = graph.getNode(edge.targetId)?.properties;
      if (source?.name !== from || target?.name !== to) continue;
      if (type === 'CALLS') assert.equal(edge.reason, 'callable-value-flow');
      const dir = source.filePath.split('/')[0];
      assert.ok(packages.delete(dir), 'unexpected or duplicate owner: ' + dir);
      assert.equal(target.filePath, dir + '/client.go');
    }
    assert.equal(packages.size, 0, 'missing ' + type + ' edges');
  }
});
