import { describe, expect, it, useFixture } from '../../../support/fixtures.js';

describe('TypeScript numeric property keys', () => {
  const result = useFixture(
    'ts-numeric-property-keys',
    {
      'typescript.cts': 'const ts = { [077]() {} };',
    },
    { skipDerivedGraphPhases: true, workerPoolSize: 1 },
  );

  it('excludes illegal legacy keys in a .cts file', () => {
    const { graph } = result();
    const invalidFiles = new Set(['typescript.cts']);
    expect(
      graph.nodes.filter(
        (node) => node.label === 'Method' && invalidFiles.has(node.properties.filePath),
      ),
    ).toEqual([]);
  });
});
