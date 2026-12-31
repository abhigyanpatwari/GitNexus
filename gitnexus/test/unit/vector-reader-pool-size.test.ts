import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  acquireVectorReader: vi.fn(),
  release: vi.fn(),
  executeParameterized: vi.fn(),
  ensureVectorExtension: vi.fn(),
  selectVectorGeneration: vi.fn(),
  assertOwnedVectorGeneration: vi.fn(),
  effectiveRamBytes: vi.fn(),
}));

vi.mock('../../src/core/lbug/pool-adapter.js', async (original) => ({
  ...(await original<typeof import('../../src/core/lbug/pool-adapter.js')>()),
  acquireVectorReader: mocks.acquireVectorReader,
  executeParameterized: mocks.executeParameterized,
  ensureVectorExtension: mocks.ensureVectorExtension,
}));

vi.mock('../../src/storage/vector-generation.js', async (original) => ({
  ...(await original<typeof import('../../src/storage/vector-generation.js')>()),
  selectVectorGeneration: mocks.selectVectorGeneration,
  assertOwnedVectorGeneration: mocks.assertOwnedVectorGeneration,
}));

vi.mock('../../src/core/ingestion/utils/effective-ram.js', async (original) => ({
  ...(await original<typeof import('../../src/core/ingestion/utils/effective-ram.js')>()),
  effectiveRamBytes: mocks.effectiveRamBytes,
}));

import {
  MIN_VECTOR_READER_POOL_BYTES,
  MAX_VECTOR_READER_POOL_BYTES,
  resolveVectorReaderPoolBytes,
  searchVectorGeneration,
} from '../../src/core/embeddings/vector-generation-search.js';
import { embeddingVectorIdentity } from '../../src/core/embeddings/embedding-job-identity.js';
import { _captureLogger } from '../../src/core/logger.js';
import { classifySemanticSearchError } from '../../src/core/search/search-errors.js';
import { VECTOR_STORE_SCHEMA } from '../../src/core/lbug/vector-store.js';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

describe('resolveVectorReaderPoolBytes (#4807)', () => {
  it('keeps the 64 MiB floor for small indexes', () => {
    expect(resolveVectorReaderPoolBytes(5_000, 384, 16 * GIB)).toBe(MIN_VECTOR_READER_POOL_BYTES);
  });

  it('scales above 512 MiB for a ~480k x 1024-d index when host RAM permits', () => {
    const bytes = resolveVectorReaderPoolBytes(479_364, 1024, 48 * GIB);
    expect(bytes).toBeGreaterThanOrEqual(512 * MIB);
    expect(bytes).toBeLessThanOrEqual(MAX_VECTOR_READER_POOL_BYTES);
    expect(bytes % MIB).toBe(0);
  });

  it('bounds growth by the aggregate 25%-of-RAM allowance divided across resident vector pools', () => {
    // Default maxResidentPools = 5 (from pool-adapter):
    // 16 GiB * 0.25 / 5 = 819 MiB per reader (5 * 819 MiB <= 25% of 16 GiB).
    expect(resolveVectorReaderPoolBytes(479_364, 1024, 16 * GIB)).toBe(819 * MIB);
    // 8 GiB * 0.25 / 5 = 409 MiB per reader.
    expect(resolveVectorReaderPoolBytes(479_364, 1024, 8 * GIB)).toBe(409 * MIB);
    // 2 GiB * 0.25 / 5 = 102 MiB per reader.
    expect(resolveVectorReaderPoolBytes(479_364, 1024, 2 * GIB)).toBe(102 * MIB);
  });

  it('caps at MAX_VECTOR_READER_POOL_BYTES even on large hosts', () => {
    expect(resolveVectorReaderPoolBytes(5_000_000, 1024, 128 * GIB)).toBe(
      MAX_VECTOR_READER_POOL_BYTES,
    );
  });

  it('falls back to the 64 MiB floor for non-positive or non-finite inputs', () => {
    expect(resolveVectorReaderPoolBytes(0, 1024, 16 * GIB)).toBe(MIN_VECTOR_READER_POOL_BYTES);
    expect(resolveVectorReaderPoolBytes(100_000, 0, 16 * GIB)).toBe(MIN_VECTOR_READER_POOL_BYTES);
    expect(resolveVectorReaderPoolBytes(Number.NaN, 1024, 16 * GIB)).toBe(
      MIN_VECTOR_READER_POOL_BYTES,
    );
    expect(resolveVectorReaderPoolBytes(479_364, 1024, 128 * MIB)).toBe(
      MIN_VECTOR_READER_POOL_BYTES,
    );
  });
});

describe('published vector reader (#4807)', () => {
  const identity = { provider: 'http:test', model: 'test-model', dimensions: 1024 };
  const artifactId = 'a'.repeat(64);
  const embed = vi.fn(async () => new Array(1024).fill(0.1));
  const search = () =>
    searchVectorGeneration(
      { metadataDirectory: '/tmp', metadata: null, graphPath: '/tmp/lbug' },
      embed,
      5,
      2,
      async () => identity,
    );

  beforeEach(() => {
    // Keep the large fixture above the exact fallback limit on every host.
    vi.stubEnv('GITNEXUS_SEMANTIC_EXACT_SCAN_LIMIT', '10000');
    vi.clearAllMocks();
    mocks.effectiveRamBytes.mockReturnValue(16 * GIB);
    mocks.acquireVectorReader.mockResolvedValue(mocks.release);
    mocks.assertOwnedVectorGeneration.mockResolvedValue('/tmp/vectors');
    mocks.ensureVectorExtension.mockResolvedValue(true);
    selectPublication(479_364);
    mocks.executeParameterized
      .mockReset()
      .mockResolvedValueOnce([
        {
          identity: artifactId,
          schema: VECTOR_STORE_SCHEMA,
          dimensions: 1024,
          complete: true,
          kind: 'hnsw',
        },
      ])
      .mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function selectPublication(chunks: number) {
    mocks.selectVectorGeneration.mockReturnValue({
      kind: 'ready',
      path: '/tmp/vectors',
      generation: {
        identity: artifactId,
        vectorIdentity: embeddingVectorIdentity(identity),
        dimensions: 1024,
        chunks,
        indexKind: 'hnsw',
      },
    });
  }

  it('requests a bounded pool and keeps successful zero-match queries quiet', async () => {
    await expect(search()).resolves.toEqual([]);
    expect(mocks.acquireVectorReader).toHaveBeenCalledWith('/tmp/vectors', {
      kind: 'vector',
      bufferPoolBytes: 819 * MIB,
      aggregateBudgetBytes: 4 * GIB,
      threads: 2,
    });
    expect(embed).toHaveBeenCalledOnce();
    expect(mocks.executeParameterized.mock.calls[1][1]).toContain('QUERY_VECTOR_INDEX');
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it('holds the reader during embedding and releases it on model failure', async () => {
    embed.mockImplementationOnce(async () => {
      expect(mocks.release).not.toHaveBeenCalled();
      throw new Error('Embedding failed');
    });
    await expect(search()).rejects.toThrow('Embedding failed');
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it('preserves a rejected checkout category without exposing its details', async () => {
    mocks.ensureVectorExtension.mockRejectedValueOnce(
      new Error('Connection pool exhausted: timed out at private-path', {
        cause: new Error('private-cause'),
      }),
    );
    const failure = await search().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(classifySemanticSearchError(failure)).toBe('timeout');
    expect((failure as Error).message).not.toContain('private-path');
    expect((failure as Error).cause).toBeUndefined();
    expect(embed).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it.each(['unavailable', 'rejected'])(
    'reports a VECTOR extension that is %s when exact scan is too large',
    async (state) => {
      if (state === 'unavailable') mocks.ensureVectorExtension.mockResolvedValueOnce(false);
      else mocks.ensureVectorExtension.mockRejectedValueOnce(new Error('load failed'));
      await expect(search()).rejects.toThrow('VECTOR extension');
      expect(embed).not.toHaveBeenCalled();
      expect(mocks.executeParameterized).toHaveBeenCalledOnce();
    },
  );

  it.each(['unavailable', 'rejected'])(
    'keeps the exact fallback for a small index when VECTOR is %s',
    async (state) => {
      selectPublication(1);
      if (state === 'unavailable') mocks.ensureVectorExtension.mockResolvedValueOnce(false);
      else mocks.ensureVectorExtension.mockRejectedValueOnce(new Error('private-load-error'));
      mocks.executeParameterized.mockResolvedValueOnce([
        {
          nodeId: 'Function:app.ts:main',
          chunkIndex: 0,
          startLine: 1,
          endLine: 2,
          embedding: new Array(1024).fill(0.1),
        },
      ]);
      const log = _captureLogger();
      try {
        await expect(search()).resolves.toMatchObject([{ nodeId: 'Function:app.ts:main' }]);
        const warnings = log.records().filter((r) => r.category === 'vector-extension-unavailable');
        expect(warnings).toHaveLength(state === 'rejected' ? 1 : 0);
        expect(log.text()).not.toContain('private-load-error');
      } finally {
        log.restore();
      }
    },
  );
});
