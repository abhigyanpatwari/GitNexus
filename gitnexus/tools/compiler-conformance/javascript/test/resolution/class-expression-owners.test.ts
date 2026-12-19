import { describe, it, expect } from '../../../support/fixtures.js';
import { parseFilesWithWorkers } from '../../../support/worker.js';
describe('named class-expression owners through the real parse worker', () => {
  it.each(['jsx', 'vue'])('preserves owners for the shared .%s provider', async (extension) => {
    const source = 'const X = class Named { status = 500; run() { return this.status; } };';
    const { graph } = await parseFilesWithWorkers([
      {
        path: `shared.${extension}`,
        content: extension === 'vue' ? `<script setup lang="ts">\n${source}\n</script>` : source,
      },
    ]);
    const owner = graph.nodes.find(
      (node) => node.label === 'Class' && node.properties.name === 'Named',
    );
    expect(owner).toBeDefined();
    const edges = graph.relationships.filter(
      (edge) =>
        edge.sourceId === owner!.id && (edge.type === 'HAS_METHOD' || edge.type === 'HAS_PROPERTY'),
    );
    expect(edges.map((edge) => graph.getNode(edge.targetId)?.properties.name).sort()).toEqual([
      'run',
      'status',
    ]);
  });

  it('keeps class expressions inside other default-export values on their original owners', async () => {
    const values = [
      ['comma', 'touch(), ((class { run() {} }))'],
      ['conditional', 'flag ? ((class { run() {} })) : ((class {}))'],
      ['assigned', 'slot = ((class { run() {} }))'],
      ['named', '((class Original { run() {} }))'],
    ];
    const { graph } = await parseFilesWithWorkers(
      values.map(([name, value]) => ({
        path: `${name}.mjs`,
        content: `let slot; const flag = true; function touch() {} export default (${value});`,
      })),
    );
    expect(
      graph.nodes.filter((node) => node.label === 'Class').map((node) => node.properties.name),
    ).toEqual(['Original']);
  });
});
