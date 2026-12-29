import { describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({ setup: undefined as (() => Promise<void>) | undefined }));
const cleanup = vi.fn(async () => {});

vi.mock('../../tools/compiler-conformance/support/fixtures.js', () => ({
  beforeAll: (setup: () => Promise<void>) => {
    hooks.setup = setup;
  },
}));
vi.mock('../../dist/core/ingestion/pipeline.js', () => ({
  runPipelineFromRepo: async () => ({ graph: {} }),
}));
vi.mock('../../dist/core/lbug/lbug-adapter.js', () => ({
  initLbug: async () => {},
  loadGraphToLbug: async () => {},
  executeQuery: async () => [],
  closeLbug: async () => {
    throw new Error('close failed');
  },
}));
vi.mock('../helpers/resolution-graph.js', () => ({ writeFixtureRepo: () => {} }));
vi.mock('../helpers/test-db.js', () => ({
  createTempDir: async () => ({ dbPath: '/fixture', cleanup }),
}));

describe('persisted method call fixtures', () => {
  it('remove their temporary directory even when closing the database rejects', async () => {
    const { usePersistedMethodCalls } =
      await import('../../tools/compiler-conformance/csharp/support/persisted-method-calls.js');
    usePersistedMethodCalls({});
    await expect(hooks.setup?.()).rejects.toThrow('close failed');
    expect(cleanup).toHaveBeenCalledOnce();
  });
});
