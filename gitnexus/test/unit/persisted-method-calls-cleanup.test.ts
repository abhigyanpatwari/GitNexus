import { describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({ setup: undefined as (() => Promise<void>) | undefined }));
const cleanup = vi.fn(async () => {});

vi.mock('vitest', async (original) => ({
  ...(await original<typeof import('vitest')>()),
  beforeAll: (setup: () => Promise<void>) => {
    hooks.setup = setup;
  },
}));
vi.mock('../../src/core/ingestion/pipeline.js', () => ({
  runPipelineFromRepo: async () => ({ graph: {} }),
}));
vi.mock('../../src/core/lbug/lbug-adapter.js', () => ({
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
    const { usePersistedMethodCalls } = await import('../helpers/persisted-method-calls.js');
    usePersistedMethodCalls({});
    await expect(hooks.setup?.()).rejects.toThrow('close failed');
    expect(cleanup).toHaveBeenCalledOnce();
  });
});
