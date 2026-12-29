import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  embeddingJobIdentity,
  embeddingVectorIdentity,
  LOCAL_EMBEDDING_VALIDATION_VERSION,
} from '../../src/core/embeddings/embedding-job-identity.js';
import type { EmbeddingIdentity } from '../../src/core/embeddings/embedding-identity.js';
import type { VectorSearchSnapshot } from '../../src/core/embeddings/vector-generation-search.js';

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  owned: vi.fn(),
  init: vi.fn(),
  query: vi.fn(),
  release: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('../../src/storage/vector-generation.js', () => ({
  selectVectorGeneration: mocks.select,
  assertOwnedVectorGeneration: mocks.owned,
}));
vi.mock('../../src/core/lbug/pool-adapter.js', () => ({
  pinRepo: () => mocks.release,
  initLbug: mocks.init,
  executeParameterized: mocks.query,
  ensureVectorExtension: vi.fn().mockResolvedValue(false),
  getMaxResidentRepos: () => 5,
  addPoolCloseListener: () => () => {},
}));
vi.mock('../../src/core/lbug/vector-store.js', () => ({ VECTOR_STORE_SCHEMA: 'test-vectors' }));
vi.mock('../../src/core/platform/capabilities.js', () => ({ getExactScanLimit: () => 100 }));
vi.mock('../../src/core/logger.js', () => ({ logger: { warn: mocks.warn } }));
vi.mock('../../src/core/embeddings/embedder.js', () => ({ getEmbeddingDimensions: () => 3 }));
vi.mock('../../src/core/embeddings/config.js', () => ({
  resolveEmbeddingConfig: () => ({ modelId: 'model' }),
  resolveLocalEmbeddingModelId: () => 'model',
}));
vi.mock('../../src/core/embeddings/http-client.js', () => ({
  isHttpMode: () => false,
  safeUrl: (url: string) => url,
}));

import { searchVectorGeneration } from '../../src/core/embeddings/vector-generation-search.js';

const local: EmbeddingIdentity = { provider: 'local', model: 'model', dimensions: 3 };
const validated = { ...local, runtimeVersion: LOCAL_EMBEDDING_VALIDATION_VERSION };
const historicalDigest = (identity: EmbeddingIdentity) =>
  createHash('sha256')
    .update(JSON.stringify([identity.provider, identity.model, identity.dimensions]))
    .digest('hex');
const snapshot: VectorSearchSnapshot = {
  metadataDirectory: '/slot',
  graphPath: '/slot/lbug',
  metadata: { repoPath: '/repo', lastCommit: 'abc', indexedAt: 'now' },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.owned.mockResolvedValue(undefined);
  mocks.init.mockResolvedValue(undefined);
  mocks.query.mockReset();
});

describe('validated local vector space', () => {
  it('records the validation boundary in the production local identity', async () => {
    const { resolveEmbeddingIdentity } =
      await import('../../src/core/embeddings/embedding-identity.js');
    expect(resolveEmbeddingIdentity()).toEqual(validated);
  });
  it('keeps HTTP fingerprints unchanged and separates pre-validation local vectors', () => {
    const http = { ...local, provider: `http:${'a'.repeat(64)}` };
    expect(embeddingVectorIdentity(http)).toBe(historicalDigest(http));
    expect(embeddingVectorIdentity(local)).toBe(historicalDigest(local));
    expect(embeddingVectorIdentity(validated)).not.toBe(historicalDigest(local));
    expect(embeddingVectorIdentity({ ...validated, runtimeVersion: 'next-version' })).not.toBe(
      embeddingVectorIdentity(validated),
    );
  });

  it('creates a separate artifact/job for unchanged inputs from an old local space', () => {
    const graph = {
      generation: 'g',
      coveredContent: 'c',
      revision: 'r',
      analyzer: 'a',
      parser: 'p',
      schema: 's',
      vectorSchema: 'v',
    };
    const config = {
      chunkSize: 100,
      overlap: 10,
      maxSnippetLength: 100,
      maxDescriptionLength: 20,
      maxInputChars: 1000,
    };
    const old = embeddingJobIdentity(graph, local, 'text', config);
    const current = embeddingJobIdentity(graph, validated, 'text', config);
    expect(current.inputIdentity).toBe(old.inputIdentity);
    expect(current.sourceIdentity).toBe(old.sourceIdentity);
    expect(current.vectorIdentity).not.toBe(old.vectorIdentity);
    expect(current.identity).not.toBe(old.identity);
    expect(embeddingJobIdentity(graph, validated, 'text', config)).toEqual(current);
  });

  it('does not query or embed against an old publication after selecting the validated CPU-compatible space', async () => {
    mocks.select.mockReturnValue({
      kind: 'ready',
      path: '/slot/vectors',
      generation: {
        identity: 'a'.repeat(64),
        vectorIdentity: historicalDigest(local),
        dimensions: 3,
        chunks: 1,
        indexKind: 'exact',
      },
    });
    const embed = vi.fn();
    await expect(
      searchVectorGeneration(snapshot, embed, 5, 0.5, async () => validated),
    ).resolves.toEqual([]);
    expect(embed).not.toHaveBeenCalled();
    expect(mocks.init).not.toHaveBeenCalled();
    expect(mocks.owned).not.toHaveBeenCalled();
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(
      expect.stringContaining('Existing vectors are retained'),
    );
  });

  // An unverified-count marker records the run that wrote it, not the legacy
  // rows that run reused by content hash, so its runtime proves nothing.
  it.each([undefined, 'unverified-count'] as const)(
    'does not fall through to unchecked legacy local vectors with checkpoint %s',
    async (kind) => {
      mocks.select.mockReturnValue({ kind: 'legacy' });
      const embed = vi.fn();
      const legacy: VectorSearchSnapshot = {
        ...snapshot,
        metadata: {
          repoPath: '/repo',
          lastCommit: 'abc',
          indexedAt: 'now',
          ...(kind
            ? {
                embeddingCheckpoint: {
                  at: 'now',
                  nodesProcessed: 1,
                  totalNodes: 1,
                  chunksProcessed: 1,
                  ...validated,
                  kind,
                  pendingNodeIds: [],
                },
              }
            : {}),
        },
      };
      await expect(
        searchVectorGeneration(legacy, embed, 5, 0.5, async () => validated),
      ).resolves.toEqual([]);
      expect(embed).not.toHaveBeenCalled();
      expect(mocks.query).not.toHaveBeenCalled();
    },
  );

  it('preserves the HTTP legacy reader without starting a local model', async () => {
    mocks.select.mockReturnValue({ kind: 'legacy' });
    const embed = vi.fn();
    await expect(
      searchVectorGeneration(snapshot, embed, 5, 0.5, async () => ({
        ...local,
        provider: `http:${'a'.repeat(64)}`,
      })),
    ).resolves.toBeNull();
    expect(embed).not.toHaveBeenCalled();
  });

  it('serves a complete publication rebuilt in the validated space', async () => {
    const artifactIdentity = 'a'.repeat(64);
    mocks.select.mockReturnValue({
      kind: 'ready',
      path: '/slot/vectors',
      generation: {
        identity: artifactIdentity,
        vectorIdentity: embeddingVectorIdentity(validated),
        dimensions: 3,
        chunks: 1,
        indexKind: 'exact',
      },
    });
    mocks.query
      .mockResolvedValueOnce([
        {
          identity: artifactIdentity,
          schema: 'test-vectors',
          dimensions: 3,
          complete: true,
          kind: 'exact',
        },
      ])
      .mockResolvedValueOnce([
        {
          nodeId: 'Function:file.ts:fn',
          chunkIndex: 0,
          startLine: 1,
          endLine: 2,
          embedding: [1, 0, 0],
        },
      ]);
    const embed = vi.fn().mockResolvedValue([1, 0, 0]);
    const rows = await searchVectorGeneration(snapshot, embed, 5, 0.5, async () => validated);
    expect(rows).toHaveLength(1);
    expect(rows?.[0].nodeId).toBe('Function:file.ts:fn');
    expect(embed).toHaveBeenCalledOnce();
    expect(mocks.release).toHaveBeenCalledOnce();
  });
});
