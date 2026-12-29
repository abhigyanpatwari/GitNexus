import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  initLbug: vi.fn(),
  executeParameterized: vi.fn(),
  ensureVectorExtension: vi.fn(),
  selectVectorGeneration: vi.fn(),
  assertOwnedVectorGeneration: vi.fn(),
  effectiveRamBytes: vi.fn(),
  poolCloseListeners: new Set<(repoId: string) => void>(),
}));

vi.mock('../../src/core/lbug/pool-adapter.js', async (original) => ({
  ...(await original<typeof import('../../src/core/lbug/pool-adapter.js')>()),
  initLbug: mocks.initLbug,
  pinRepo: () => () => {},
  executeParameterized: mocks.executeParameterized,
  ensureVectorExtension: mocks.ensureVectorExtension,
  addPoolCloseListener: (listener: (repoId: string) => void) => {
    mocks.poolCloseListeners.add(listener);
    return () => {
      mocks.poolCloseListeners.delete(listener);
    };
  },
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
import { VECTOR_STORE_SCHEMA } from '../../src/core/lbug/vector-store.js';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

describe('resolveVectorReaderPoolBytes (#4807)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.effectiveRamBytes.mockReturnValue(48 * GIB);
    mocks.initLbug.mockResolvedValue(true);
    mocks.assertOwnedVectorGeneration.mockResolvedValue('/tmp/vectors');
    mocks.ensureVectorExtension.mockResolvedValue(true);
  });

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

  it('passes dynamically sized bufferPoolBytes bounded by effectiveRamBytes into initLbug', async () => {
    const identity = {
      provider: 'http:test',
      model: 'test-model',
      dimensions: 1024,
    };
    const artifactId = 'a'.repeat(64);
    mocks.effectiveRamBytes.mockReturnValue(16 * GIB);
    mocks.selectVectorGeneration.mockReturnValue({
      kind: 'ready',
      path: '/tmp/vectors',
      generation: {
        version: 1,
        identity: artifactId,
        graphGeneration: 'g'.repeat(32),
        vectorIdentity: embeddingVectorIdentity(identity),
        inputIdentity: 'i'.repeat(64),
        dimensions: 1024,
        nodes: 479_364,
        chunks: 479_364,
        indexKind: 'hnsw',
      },
    });
    mocks.executeParameterized
      .mockResolvedValueOnce([
        {
          identity: artifactId,
          schema: VECTOR_STORE_SCHEMA,
          dimensions: 1024,
          complete: true,
          kind: 'hnsw',
        },
      ])
      .mockResolvedValueOnce([]);

    const result = await searchVectorGeneration(
      { metadataDirectory: '/tmp', metadata: null, graphPath: '/tmp/lbug' },
      async () => new Array(1024).fill(0.1),
      5,
      2,
      async () => identity,
    );

    expect(result).toEqual([]);
    expect(mocks.initLbug).toHaveBeenCalledWith('/tmp/vectors', '/tmp/vectors', {
      kind: 'vector',
      bufferPoolBytes: 819 * MIB,
      threads: 2,
    });
    for (const listener of mocks.poolCloseListeners) listener('/tmp/vectors');
  });

  it('keeps the vector pool reservation stable across memory-limit increases until the handle closes', async () => {
    const identity = {
      provider: 'http:test',
      model: 'test-model',
      dimensions: 1024,
    };
    const artifactId = 'b'.repeat(64);
    const dbPath = '/tmp/vectors-stable';
    const openReservations = new Map<string, number>();

    mocks.initLbug.mockImplementation(
      async (repoId: string, _dbPath: string, opts?: { bufferPoolBytes: number }) => {
        const existing = openReservations.get(repoId);
        if (existing !== undefined && existing !== opts?.bufferPoolBytes) {
          throw new Error('An open database has a different resource reservation');
        }
        if (opts) openReservations.set(repoId, opts.bufferPoolBytes);
        return existing === undefined;
      },
    );
    mocks.selectVectorGeneration.mockReturnValue({
      kind: 'ready',
      path: dbPath,
      generation: {
        version: 1,
        identity: artifactId,
        graphGeneration: 'g'.repeat(32),
        vectorIdentity: embeddingVectorIdentity(identity),
        inputIdentity: 'i'.repeat(64),
        dimensions: 1024,
        nodes: 479_364,
        chunks: 479_364,
        indexKind: 'hnsw',
      },
    });
    mocks.executeParameterized.mockImplementation(async (_path: string, query: string) => {
      if (query.includes('EmbeddingArtifact')) {
        return [
          {
            identity: artifactId,
            schema: VECTOR_STORE_SCHEMA,
            dimensions: 1024,
            complete: true,
            kind: 'hnsw',
          },
        ];
      }
      return [];
    });

    const runSearch = () =>
      searchVectorGeneration(
        { metadataDirectory: '/tmp', metadata: null, graphPath: '/tmp/lbug' },
        async () => new Array(1024).fill(0.1),
        5,
        2,
        async () => identity,
      );

    // 1. Open at 2 GiB -> 102 MiB reservation.
    mocks.effectiveRamBytes.mockReturnValue(2 * GIB);
    await expect(runSearch()).resolves.toEqual([]);
    expect(mocks.initLbug).toHaveBeenNthCalledWith(1, dbPath, dbPath, {
      kind: 'vector',
      bufferPoolBytes: 102 * MIB,
      threads: 2,
    });

    // 2. Increase memory limit to 4 GiB while handle stays open: next two calls
    //    must reuse 102 MiB instead of failing with a reservation mismatch.
    mocks.effectiveRamBytes.mockReturnValue(4 * GIB);
    await expect(runSearch()).resolves.toEqual([]);
    await expect(runSearch()).resolves.toEqual([]);
    expect(mocks.initLbug).toHaveBeenNthCalledWith(2, dbPath, dbPath, {
      kind: 'vector',
      bufferPoolBytes: 102 * MIB,
      threads: 2,
    });
    expect(mocks.initLbug).toHaveBeenNthCalledWith(3, dbPath, dbPath, {
      kind: 'vector',
      bufferPoolBytes: 102 * MIB,
      threads: 2,
    });

    // 3. Once the pool closes the handle, the next open picks up the 4 GiB (204 MiB) limit.
    openReservations.delete(dbPath);
    for (const listener of mocks.poolCloseListeners) listener(dbPath);
    await expect(runSearch()).resolves.toEqual([]);
    expect(mocks.initLbug).toHaveBeenNthCalledWith(4, dbPath, dbPath, {
      kind: 'vector',
      bufferPoolBytes: 204 * MIB,
      threads: 2,
    });

    // Cleanup listener state for subsequent tests.
    for (const listener of mocks.poolCloseListeners) listener(dbPath);
  });
});
