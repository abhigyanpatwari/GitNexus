import { beforeEach, describe, expect, it, vi } from 'vitest';

const { embedTextMock, isEmbedderReadyMock, loadVectorExtensionMock } = vi.hoisted(() => ({
  embedTextMock: vi.fn(),
  isEmbedderReadyMock: vi.fn(),
  loadVectorExtensionMock: vi.fn(async () => false),
}));

vi.mock('../../src/core/embeddings/embedder.js', () => ({
  initEmbedder: vi.fn(),
  embedBatch: vi.fn(),
  embedText: (...args: unknown[]) => embedTextMock(...args),
  embeddingToArray: (embedding: Float32Array) => Array.from(embedding),
  isEmbedderReady: () => isEmbedderReadyMock(),
}));

vi.mock('../../src/core/lbug/lbug-adapter.js', () => ({
  loadVectorExtension: loadVectorExtensionMock,
  createVectorIndex: vi.fn(),
}));

vi.mock('../../src/core/embeddings/embedding-identity.js', () => ({
  resolveEmbeddingIdentity: () => ({ provider: 'http:test', model: 'test', dimensions: 2 }),
}));

describe('semanticSearch ready-check (KTD11)', () => {
  beforeEach(() => {
    embedTextMock.mockReset();
    isEmbedderReadyMock.mockReset();
    loadVectorExtensionMock.mockReset().mockResolvedValue(false);
  });

  it('does not throw when the stack is resolvable and no in-process singleton exists', async () => {
    isEmbedderReadyMock.mockReturnValue(true);
    embedTextMock.mockResolvedValue(new Float32Array(384));
    const executeQuery = vi.fn(async (cypher: string) => {
      if (cypher.includes('RETURN 1 AS ok')) return [{ ok: 1 }];
      if (cypher.includes('count(e) AS cnt')) return [{ cnt: 2 }];
      return [];
    });

    const { semanticSearch } = await import('../../src/core/embeddings/embedding-pipeline.js');
    await expect(semanticSearch(executeQuery, 'find auth', 5)).resolves.toEqual([]);
    expect(embedTextMock).toHaveBeenCalledTimes(1);
    expect(embedTextMock.mock.calls[0]?.[0]).toBe('find auth');
  });

  it('does not request a query vector when the embedding table is empty', async () => {
    isEmbedderReadyMock.mockReturnValue(true);
    embedTextMock.mockResolvedValue(new Float32Array(384));
    const executeQuery = vi.fn(async (cypher: string) => {
      if (cypher.includes('RETURN 1 AS ok')) return [];
      if (cypher.includes('count(e) AS cnt')) return [{ cnt: 0 }];
      return [];
    });

    const { semanticSearch } = await import('../../src/core/embeddings/embedding-pipeline.js');
    await expect(semanticSearch(executeQuery, 'find auth', 5)).resolves.toEqual([]);
    expect(embedTextMock).not.toHaveBeenCalled();
    expect(loadVectorExtensionMock).not.toHaveBeenCalled();
  });

  it('keeps a missing optional legacy table quiet without starting the embedder', async () => {
    const executeQuery = vi
      .fn()
      .mockRejectedValue(new Error('Binder exception: Table CodeEmbedding does not exist.'));
    const { semanticSearch } = await import('../../src/core/embeddings/embedding-pipeline.js');
    await expect(semanticSearch(executeQuery, 'find auth')).resolves.toEqual([]);
    expect(embedTextMock).not.toHaveBeenCalled();
    expect(loadVectorExtensionMock).not.toHaveBeenCalled();
  });

  it.each(['missing', 'empty'])(
    'reports a mismatch when the recorded legacy table is %s',
    async (state) => {
      const executeQuery = vi.fn().mockResolvedValue([]);
      if (state === 'missing') {
        executeQuery.mockRejectedValue(
          new Error('Binder exception: Table CodeEmbedding does not exist.'),
        );
      }
      const { semanticSearch } = await import('../../src/core/embeddings/embedding-pipeline.js');
      const snapshot = {
        metadataDirectory: '/slot',
        graphPath: '/slot/lbug',
        metadata: {
          repoPath: '/repo',
          lastCommit: 'abc',
          indexedAt: 'now',
          graphGeneration: {
            version: 1 as const,
            id: 'a'.repeat(32),
            coveredContent: 'b'.repeat(64),
          },
          legacyVectorSource: 'c'.repeat(64),
          stats: { embeddings: 12 },
          embeddingDims: 2,
        },
      };
      await expect(semanticSearch(executeQuery, 'find auth', 5, 1, snapshot)).rejects.toThrow(
        'Legacy embedding coverage does not match the recorded count',
      );
      expect(executeQuery).toHaveBeenCalledOnce();
      expect(embedTextMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    'Table RequiredData does not exist during MATCH (e:CodeEmbedding)',
    'Table CodeEmbeddingBackup does not exist',
    'Property foo on Table CodeEmbedding does not exist',
    'CodeEmbedding query timed out',
  ])('does not hide an unexpected legacy probe failure: %s', async (message) => {
    const failure = new Error(message);
    const executeQuery = vi.fn().mockRejectedValue(failure);
    const { semanticSearch } = await import('../../src/core/embeddings/embedding-pipeline.js');
    await expect(semanticSearch(executeQuery, 'find auth')).rejects.toBe(failure);
  });

  it('reports a metadata timeout and returns matches from the other labels', async () => {
    loadVectorExtensionMock.mockResolvedValue(true);
    const executeQuery = vi
      .fn()
      .mockResolvedValueOnce([{ ok: 1 }])
      .mockResolvedValueOnce([
        { nodeId: 'Function:a.ts:run', distance: 0.1 },
        { nodeId: 'Class:b.ts:Auth', distance: 0.2 },
      ])
      .mockRejectedValueOnce(new Error('metadata lookup timed out at private-path'))
      .mockResolvedValueOnce([{ id: 'Class:b.ts:Auth', name: 'Auth', filePath: 'b.ts' }]);
    const { semanticSearch } = await import('../../src/core/embeddings/embedding-pipeline.js');
    const diagnostics = {};
    const results = await semanticSearch(
      executeQuery,
      'find auth',
      5,
      undefined,
      undefined,
      async () => [1, 0],
      diagnostics,
    );
    expect(results.map((r) => r.name)).toEqual(['Auth']);
    expect(diagnostics).toEqual({ metadataErrorCategory: 'timeout' });
  });
});
