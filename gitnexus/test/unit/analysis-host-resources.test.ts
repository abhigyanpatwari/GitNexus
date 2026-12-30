import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  analysisMayEmbed,
  analysisMayExportLegacyVectors,
  resolveHostAnalysisResources,
} from '../../src/core/analysis-host-resources.js';

const mocks = vi.hoisted(() => ({ loadMeta: vi.fn(), placement: vi.fn() }));
vi.mock('../../src/core/ingestion/utils/effective-ram.js', async (original) => ({
  ...(await original<typeof import('../../src/core/ingestion/utils/effective-ram.js')>()),
  effectiveRamBytes: () => 32768 * 1024 ** 2,
}));
vi.mock('node:os', () => ({ default: { availableParallelism: () => 16 } }));
vi.mock('../../src/storage/repo-manager.js', () => ({
  loadMeta: mocks.loadMeta,
  getStoragePaths: (repo: string, branch: string | null) => ({
    metaPath: `${repo}/index/${branch ?? 'workspace'}/gitnexus.json`,
  }),
}));
vi.mock('../../src/storage/branch-index.js', () => ({ resolveBranchPlacement: mocks.placement }));
// Whether this process's V8 flags let the lease enforce a worker cap.
const capEnforceable = vi.hoisted(() => ({ value: true }));
vi.mock('../../src/core/ingestion/workers/worker-heap-limit.js', () => ({
  workerHeapCapEnforceable: () => capEnforceable.value,
}));

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of [
    'GITNEXUS_EMBEDDING_URL',
    'GITNEXUS_EMBEDDING_MODEL',
    'GITNEXUS_WORKER_POOL_SIZE',
    'GITNEXUS_WORKER_HEAP_MB',
    'GITNEXUS_EMBEDDING_THREADS',
    'GITNEXUS_LBUG_BUFFER_POOL_SIZE',
  ])
    vi.stubEnv(key, undefined);
  mocks.loadMeta.mockResolvedValue(null);
  mocks.placement.mockResolvedValue({ branch: 'release' });
  capEnforceable.value = true;
});
afterEach(() => vi.unstubAllEnvs());

it('reserves local model capacity only for invocations that may embed', () => {
  const idle = resolveHostAnalysisResources({ includeEmbeddings: false });
  expect(idle.embedding.modelBytes).toBe(0);
  expect(idle.embedding.vectorPoolBytes).toBe(0);
  expect(idle.embedding.queueBytes).toBe(0);
  expect(idle.embedding.reservedBytes).toBe(0);
  const local = resolveHostAnalysisResources({ includeEmbeddings: true });
  expect(local.embedding.modelBytes).toBe(2048 * 1024 ** 2);
  expect(local.embedding.vectorPoolBytes).toBeGreaterThan(0);
  expect(local.embedding.reservedBytes).toBeGreaterThan(local.mainHeapMb * 1024 ** 2);
  vi.stubEnv('GITNEXUS_EMBEDDING_URL', 'http://localhost:1234/v1');
  vi.stubEnv('GITNEXUS_EMBEDDING_MODEL', 'remote');
  expect(resolveHostAnalysisResources({ includeEmbeddings: true }).embedding.modelBytes).toBe(0);
});

it('reserves native export capacity without model or queue for a deferred legacy graph', async () => {
  mocks.loadMeta.mockResolvedValue({ stats: { embeddings: 0 } });
  const includeEmbeddings = await analysisMayEmbed('/repo', { deferEmbeddings: true, force: true });
  const includeVectorExport = await analysisMayExportLegacyVectors('/repo', {});
  const budget = resolveHostAnalysisResources({
    includeEmbeddings,
    includeVectorExport,
  });
  expect(budget.embedding.vectorPoolBytes).toBeGreaterThan(0);
  expect(budget.embedding.modelBytes).toBe(0);
  expect(budget.embedding.queueBytes).toBe(0);
  expect(budget.embedding.reservedBytes).toBeGreaterThan(0);
  mocks.loadMeta.mockResolvedValue(null);
  const fresh = resolveHostAnalysisResources({
    includeEmbeddings: await analysisMayEmbed('/repo', { deferEmbeddings: true }),
    includeVectorExport: await analysisMayExportLegacyVectors('/repo', {}),
  });
  expect(fresh.embedding.vectorPoolBytes).toBe(0);
  expect(fresh.embedding.reservedBytes).toBe(0);
});

it('does not reserve legacy vector export pool when a separate legacy source already exists', async () => {
  mocks.loadMeta.mockResolvedValue({
    legacyVectorSource: { graphPath: '/repo/.gitnexus/lbug' },
    stats: { embeddings: 12 },
  });
  const includeEmbeddings = await analysisMayEmbed('/repo', { deferEmbeddings: true });
  const includeVectorExport = await analysisMayExportLegacyVectors('/repo', {});
  expect(includeEmbeddings).toBe(false);
  expect(includeVectorExport).toBe(false);
  const budget = resolveHostAnalysisResources({
    includeEmbeddings,
    includeVectorExport,
  });
  expect(budget.embedding.vectorPoolBytes).toBe(0);
  expect(budget.embedding.modelBytes).toBe(0);
  expect(budget.embedding.queueBytes).toBe(0);
});

it('ignores embedding thread configuration for a deferred legacy export', async () => {
  vi.stubEnv('GITNEXUS_EMBEDDING_THREADS', '2');
  mocks.loadMeta.mockResolvedValue({ stats: { embeddings: 1 } });
  const request = {
    includeEmbeddings: await analysisMayEmbed('/repo', { embeddings: true, deferEmbeddings: true }),
    includeVectorExport: await analysisMayExportLegacyVectors('/repo', {}),
  };
  const budget = resolveHostAnalysisResources(request);
  // Deferral does not read GITNEXUS_EMBEDDING_THREADS; native threads use the default cap.
  expect(budget.embedding.nativeThreads).toBe(4);
  expect(budget.embedding.vectorPoolBytes).toBeGreaterThan(0);
  expect(budget.embedding.modelBytes).toBe(0);
  // A malformed or over-limit thread value must not fail admission during deferral,
  // since no embedding generation runs.
  vi.stubEnv('GITNEXUS_EMBEDDING_THREADS', '17');
  expect(() => resolveHostAnalysisResources(request)).not.toThrow();
  vi.stubEnv('GITNEXUS_EMBEDDING_THREADS', 'not-a-number');
  expect(() => resolveHostAnalysisResources(request)).not.toThrow();
});

it("charges each worker the main heap when this process's flags leave its cap unenforced", () => {
  const request = { includeEmbeddings: false, mainHeapMb: 4096 };
  const capped = resolveHostAnalysisResources(request);
  expect(capped.parse.workerHeapMb).toBeLessThan(capped.mainHeapMb);

  capEnforceable.value = false;
  const inherited = resolveHostAnalysisResources(request);
  expect(inherited.parse.workerHeapMb).toBeGreaterThanOrEqual(inherited.mainHeapMb);
  // A caller that states the answer overrides this process's flags.
  expect(
    resolveHostAnalysisResources({ ...request, workerHeapCapEnforced: true }).parse.workerHeapMb,
  ).toBe(capped.parse.workerHeapMb);
});

it('divides the host allowance across concurrent analyses', () => {
  const one = resolveHostAnalysisResources({ includeEmbeddings: false });
  const four = resolveHostAnalysisResources({ includeEmbeddings: false, concurrency: 4 });
  expect(four.automatic).toBe(true);
  expect(four.totalBytes * 4).toBe(one.totalBytes);
  expect(four.parse.reservedBytes * 4).toBeLessThanOrEqual(one.totalBytes);
  expect(four.embedding.reservedBytes * 4).toBeLessThanOrEqual(one.totalBytes);
  expect(four.parse.nativeThreads * 4).toBe(one.parse.nativeThreads);
  expect(four.parse.workers).toBeLessThanOrEqual(3);
});

it('honors bounded worker, pool, and embedding-thread overrides', () => {
  vi.stubEnv('GITNEXUS_WORKER_POOL_SIZE', '8');
  vi.stubEnv('GITNEXUS_WORKER_HEAP_MB', '512');
  vi.stubEnv('GITNEXUS_LBUG_BUFFER_POOL_SIZE', String(256 * 1024 ** 2));
  vi.stubEnv('GITNEXUS_EMBEDDING_THREADS', '8');
  const budget = resolveHostAnalysisResources({ includeEmbeddings: true });
  expect(budget.parse.workers).toBe(8);
  expect(budget.parse.workerHeapMb).toBe(512);
  expect(budget.parse.reservedBytes).toBeLessThanOrEqual(budget.totalBytes);
  expect(budget.parse.graphPoolBytes).toBe(256 * 1024 ** 2);
  expect(budget.embedding.nativeThreads).toBe(8);
});

it('ignores embedding-only thread configuration for a graph-only invocation', () => {
  vi.stubEnv('GITNEXUS_EMBEDDING_THREADS', 'not-a-number');
  const budget = resolveHostAnalysisResources({ includeEmbeddings: false });
  expect(budget.parse.workers).toBeGreaterThan(0);
  expect(budget.parse.reservedBytes).toBeLessThanOrEqual(budget.totalBytes);
  expect(() => resolveHostAnalysisResources({ includeEmbeddings: true })).toThrow(
    'GITNEXUS_EMBEDDING_THREADS',
  );
});

it.each(['0', ' 0 ', '0.0'])(
  'explains why the native default pool %s cannot be reserved',
  (value) => {
    vi.stubEnv('GITNEXUS_LBUG_BUFFER_POOL_SIZE', value);
    expect(() => resolveHostAnalysisResources({ includeEmbeddings: false })).toThrow(
      'bounded analysis cannot reserve',
    );
    expect(() => resolveHostAnalysisResources({ includeEmbeddings: false })).toThrow(
      'Unset GITNEXUS_LBUG_BUFFER_POOL_SIZE',
    );
  },
);

it.each(['-1', '1.5', 'NaN'])(
  'rejects an unbounded or malformed native pool override %s',
  (value) => {
    vi.stubEnv('GITNEXUS_LBUG_BUFFER_POOL_SIZE', value);
    expect(() => resolveHostAnalysisResources({ includeEmbeddings: false })).toThrow(
      'positive safe integer',
    );
  },
);

it('rejects impossible heap-only requests with either automatic or explicit family ceilings', () => {
  expect(() =>
    resolveHostAnalysisResources({ includeEmbeddings: false, mainHeapMb: 40000 }),
  ).toThrow('cannot admit');
  expect(() =>
    resolveHostAnalysisResources({ includeEmbeddings: false, mainHeapMb: 40000, totalMb: 24576 }),
  ).toThrow('cannot admit');
});

it.each([
  ['pending job', { embeddingJob: {} }],
  ['pending checkpoint', { embeddingCheckpoint: {} }],
  ['preserved vectors', { stats: { embeddings: 1 } }],
])(
  'reserves retry/forced model work for %s from the exact branch metadata',
  async (_case, metadata) => {
    mocks.loadMeta.mockResolvedValue(metadata);
    expect(await analysisMayEmbed('/repo', { force: true, branch: 'release' })).toBe(true);
    expect(mocks.placement).toHaveBeenCalledWith('/repo', 'release');
    expect(mocks.loadMeta).toHaveBeenCalledWith('/repo/index/release');
  },
);

it('admits only the native export pool for a plain legacy refresh without embeddings', async () => {
  mocks.loadMeta.mockResolvedValue({ stats: { embeddings: 1 } });
  const includeEmbeddings = await analysisMayEmbed('/repo', {});
  expect(includeEmbeddings).toBe(false);
  const includeVectorExport = await analysisMayExportLegacyVectors('/repo', {});
  expect(includeVectorExport).toBe(true);
  vi.stubEnv('GITNEXUS_EMBEDDING_THREADS', 'not-a-number');
  const budget = resolveHostAnalysisResources({ includeEmbeddings, includeVectorExport });
  expect(budget.embedding.vectorPoolBytes).toBeGreaterThan(0);
  expect(budget.embedding.modelBytes).toBe(0);
  expect(budget.embedding.queueBytes).toBe(0);
  expect(budget.embedding.reservedBytes).toBeGreaterThan(0);

  mocks.loadMeta.mockResolvedValue({ graphGeneration: { id: 'a'.repeat(32) } });
  expect(await analysisMayExportLegacyVectors('/repo', {})).toBe(false);
  mocks.loadMeta.mockResolvedValue({
    stats: { embeddings: 1 },
    legacyVectorSource: { path: 'vectors' },
  });
  expect(await analysisMayExportLegacyVectors('/repo', {})).toBe(false);
  mocks.loadMeta.mockResolvedValue({ stats: { embeddings: 1 } });
  expect(await analysisMayExportLegacyVectors('/repo', { dropEmbeddings: true })).toBe(false);
  mocks.loadMeta.mockResolvedValue(null);
  expect(await analysisMayExportLegacyVectors('/repo', {})).toBe(false);
});

it('keeps a fresh watch heap admissible when a config reload sees the first graph', async () => {
  const options = { branch: 'release', watch: true };
  const request = { totalMb: 12288, workers: 1, includeEmbeddings: false };
  const initial = resolveHostAnalysisResources({
    ...request,
    includeVectorExport: await analysisMayExportLegacyVectors('/repo', options),
  });
  mocks.loadMeta.mockResolvedValue({ stats: { embeddings: 0 } });
  const reload = resolveHostAnalysisResources({
    ...request,
    mainHeapMb: initial.mainHeapMb,
    includeVectorExport: await analysisMayExportLegacyVectors('/repo', options),
  });
  expect(reload.embedding.vectorPoolBytes).toBeGreaterThan(0);
  expect(reload.embedding.modelBytes).toBe(0);
  expect(reload.embedding.queueBytes).toBe(0);

  mocks.loadMeta.mockResolvedValue({ graphGeneration: { id: 'a'.repeat(32) } });
  expect(await analysisMayExportLegacyVectors('/repo', options)).toBe(false);
});

it.each([false, true])(
  'reserves native export without model work for a zero-count legacy graph (force=%s)',
  async (force) => {
    mocks.loadMeta.mockResolvedValue({ stats: { embeddings: 0 } });
    vi.stubEnv('GITNEXUS_EMBEDDING_THREADS', 'not-a-number');
    const options = { force, branch: 'release' };
    const budget = resolveHostAnalysisResources({
      includeEmbeddings: await analysisMayEmbed('/repo', options),
      includeVectorExport: await analysisMayExportLegacyVectors('/repo', options),
    });
    expect(budget.embedding.vectorPoolBytes).toBeGreaterThan(0);
    expect(budget.embedding.modelBytes).toBe(0);
    expect(budget.embedding.queueBytes).toBe(0);
  },
);

it('keeps plain preservation free of model work and lets explicit drop abandon retries', async () => {
  mocks.loadMeta.mockResolvedValue({ stats: { embeddings: 100 } });
  expect(await analysisMayEmbed('/repo', {})).toBe(false);
  mocks.loadMeta.mockResolvedValue({ embeddingJob: {} });
  expect(await analysisMayEmbed('/repo', { dropEmbeddings: true })).toBe(false);
  expect(await analysisMayEmbed('/repo', { dropEmbeddings: true, embeddings: true })).toBe(true);
});

it.each([{}, { stats: { embeddings: 0 } }])(
  'admits the vector export pool for a deferred legacy rebuild with unverified counts: %o',
  async (meta) => {
    mocks.loadMeta.mockResolvedValue(meta);
    expect(await analysisMayEmbed('/repo', { force: true, deferEmbeddings: true })).toBe(false);
    expect(await analysisMayExportLegacyVectors('/repo')).toBe(true);
    mocks.loadMeta.mockResolvedValue({ ...meta, graphGeneration: { id: 'a'.repeat(32) } });
    expect(await analysisMayExportLegacyVectors('/repo')).toBe(false);
    mocks.loadMeta.mockResolvedValue(null);
    expect(await analysisMayExportLegacyVectors('/repo')).toBe(false);
  },
);
