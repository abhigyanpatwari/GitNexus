import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveAnalysisResourceBudget } from '../../src/core/analysis-resource-budget.js';

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  save: vi.fn(),
  prepared: vi.fn(),
  run: vi.fn(),
  identity: vi.fn(),
  exportLegacy: vi.fn(),
}));
vi.mock('../../src/storage/repo-manager.js', () => ({
  loadMeta: mocks.load,
  saveMeta: mocks.save,
}));
vi.mock('../../src/core/analysis-publication.js', () => ({
  readPreparedAnalysis: mocks.prepared,
  beginInPlaceAnalysis: vi.fn(),
  prepareAnalysisPublication: vi.fn(),
  publishPreparedAnalysis: vi.fn(),
}));
vi.mock('../../src/core/embeddings/embedding-job.js', () => ({
  runPublishedEmbeddingJob: mocks.run,
}));
vi.mock('../../src/core/embeddings/http-client.js', () => ({ isHttpMode: () => true }));
vi.mock('../../src/core/embeddings/embedding-identity.js', () => ({
  resolveEmbeddingIdentity: mocks.identity,
}));
vi.mock('../../src/core/embeddings/embedding-sidecar-client.js', () => ({
  drainEmbeddingSidecarForAnalysis: vi.fn(),
}));
vi.mock('../../src/core/lbug/lbug-adapter.js', () => ({ drainAnalysisNativeResources: vi.fn() }));
vi.mock('../../src/core/lbug/publication.js', () => ({ assertLbugPublicationReady: vi.fn() }));
vi.mock('../../src/core/lbug/lbug-config.js', () => ({
  openLbugConnection: vi.fn(async () => ({ conn: {} })),
  closeLbugConnection: vi.fn(),
}));
vi.mock('../../src/core/lbug/legacy-vector-export.js', () => ({
  exportLegacyVectors: mocks.exportLegacy,
}));
import {
  promoteLegacyGraph,
  runAnalysisEmbeddingPhase,
} from '../../src/core/analysis-embedding-phase.js';
import { SCHEMA_FINGERPRINT } from '../../src/core/lbug/schema.js';
import { ANALYZER_RUNNER_IDENTITY_SCHEMA_VERSION } from '../../src/core/analyzer-identity.js';
import type { RepoMeta } from '../../src/storage/repo-meta.js';

const resources = resolveAnalysisResourceBudget({
  effectiveMemoryBytes: 2048 * 1024 ** 2,
  availableCpus: 2,
  modelMemoryMb: 0,
});
const metadata = {
  repoPath: '/repo',
  lastCommit: 'a'.repeat(40),
  indexedAt: '',
  stats: { nodes: 3, embeddings: 1 },
  graphGeneration: { id: 'b'.repeat(32) },
  embeddingJob: { identity: 'retained' },
};
const options = () => ({
  metadataDirectory: '/repo/.gitnexus',
  graphPath: '/repo/.gitnexus/graph.lbug',
  resources,
  callbacks: { onProgress: vi.fn(), onGraphPublished: vi.fn(async () => {}) },
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.load.mockResolvedValue(metadata);
  mocks.prepared.mockResolvedValue(undefined);
  mocks.run.mockResolvedValue({ phase: 'ready', metadata });
  mocks.identity.mockReturnValue({ provider: 'http:test', model: 'fixture', dimensions: 4 });
});

const localCheckpoint = (kind: string, runtimeVersion?: string) => ({
  provider: 'local',
  model: 'fixture',
  dimensions: 4,
  ...(runtimeVersion ? { runtimeVersion } : {}),
  kind,
  at: '',
  nodesProcessed: 1,
  totalNodes: 3,
  chunksProcessed: 1,
  pendingNodeIds: kind === 'partial' ? ['n2'] : [],
});

describe('shared embedding phase publication contract', () => {
  it('awaits reader refresh before admitting provider work', async () => {
    const input = options();
    let visible!: () => void;
    input.callbacks.onGraphPublished.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          visible = resolve;
        }),
    );
    const pending = runAnalysisEmbeddingPhase(input);
    await vi.waitFor(() => expect(input.callbacks.onGraphPublished).toHaveBeenCalledOnce());
    expect(mocks.run).not.toHaveBeenCalled();
    visible();
    await expect(pending).resolves.toBe(metadata);
    expect(mocks.run).toHaveBeenCalledOnce();
  });

  it('does not report incomplete vector work as complete or clear its durable metadata', async () => {
    mocks.run.mockResolvedValue({ phase: 'embedding', metadata });
    const input = options();
    await expect(runAnalysisEmbeddingPhase(input)).rejects.toThrow('work remains incomplete');
    expect(mocks.save).not.toHaveBeenCalled();
    expect(input.callbacks.onProgress).toHaveBeenLastCalledWith(
      'embeddings',
      98,
      expect.any(String),
      expect.objectContaining({ graphPhase: 'ready', embeddingProgress: { phase: 'failed' } }),
    );
  });

  it('keeps the last measured count and pending work when provider or final verification fails', async () => {
    mocks.run.mockRejectedValue(new Error('Could not verify persisted embedding count'));
    await expect(runAnalysisEmbeddingPhase(options())).rejects.toThrow(
      'Could not verify persisted embedding count',
    );
    expect(mocks.save).not.toHaveBeenCalled();
    expect(metadata.stats.embeddings).toBe(1);
    expect(metadata.embeddingJob.identity).toBe('retained');
  });

  it('rejects a superseded graph before reader refresh or paid work', async () => {
    const input = options();
    await expect(
      runAnalysisEmbeddingPhase({ ...input, expectedGeneration: 'c'.repeat(32) }),
    ).rejects.toThrow('Graph generation changed');
    expect(mocks.run).not.toHaveBeenCalled();
    expect(input.callbacks.onGraphPublished).not.toHaveBeenCalled();
  });

  it.each(['partial', 'unverified-count'])(
    'rejects a foreign %s checkpoint before provider work',
    async (kind) => {
      mocks.load.mockResolvedValue({
        ...metadata,
        embeddingCheckpoint: {
          provider: 'http:other',
          model: 'other',
          dimensions: 4,
          kind,
          at: '',
          nodesProcessed: 1,
          totalNodes: 3,
          chunksProcessed: 1,
          pendingNodeIds: ['n2'],
        },
      });
      await expect(runAnalysisEmbeddingPhase(options())).rejects.toThrow(
        /different provider|Cannot resume/,
      );
      expect(mocks.run).not.toHaveBeenCalled();
      expect(mocks.save).not.toHaveBeenCalled();
    },
  );

  it.each(['partial', 'unverified-count'])(
    'rejects a %s checkpoint from another local runtime validation before provider work',
    async (kind) => {
      mocks.identity.mockReturnValue({
        provider: 'local',
        model: 'fixture',
        dimensions: 4,
        runtimeVersion: 'validated',
      });
      mocks.load.mockResolvedValue({ ...metadata, embeddingCheckpoint: localCheckpoint(kind) });
      await expect(runAnalysisEmbeddingPhase(options())).rejects.toThrow(
        'local runtime validation',
      );
      expect(mocks.run).not.toHaveBeenCalled();
      mocks.load.mockResolvedValue({
        ...metadata,
        embeddingCheckpoint: localCheckpoint(kind, 'validated'),
      });
      await expect(runAnalysisEmbeddingPhase(options())).resolves.toBe(metadata);
      expect(mocks.run).toHaveBeenCalledOnce();
    },
  );

  // A checkpoint names the run that wrote it, not the cached rows that run
  // reused, so its runtime must not vouch for exported legacy vectors.
  it('does not record a checkpoint runtime as legacy vector provenance', async () => {
    mocks.exportLegacy.mockRejectedValue(new Error('export observed'));
    const legacy = {
      repoPath: '/repo',
      lastCommit: 'a'.repeat(40),
      indexedAt: '',
      schemaFingerprint: SCHEMA_FINGERPRINT,
      runnerIdentity: { schemaVersion: ANALYZER_RUNNER_IDENTITY_SCHEMA_VERSION },
      parseCacheIdentity: {},
      fileHashes: {},
      embeddingCheckpoint: localCheckpoint('unverified-count', 'validated'),
    } as unknown as RepoMeta;
    await expect(
      promoteLegacyGraph('/repo/.gitnexus', '/repo/.gitnexus/lbug', legacy, resources),
    ).rejects.toThrow('export observed');
    expect(mocks.exportLegacy).toHaveBeenCalledWith(
      expect.objectContaining({
        provenance: {
          schemaFingerprint: SCHEMA_FINGERPRINT,
          recordedIdentity: { provider: 'local', model: 'fixture', dimensions: 4 },
        },
      }),
    );
  });

  it('refuses prepared or malformed graph receipts without touching embeddings', async () => {
    mocks.prepared.mockResolvedValue({ id: 'a'.repeat(32) });
    await expect(runAnalysisEmbeddingPhase(options())).rejects.toThrow('awaits publication');
    mocks.prepared.mockRejectedValue(new Error('Malformed publication receipt'));
    await expect(runAnalysisEmbeddingPhase(options())).rejects.toThrow('Malformed');
    expect(mocks.run).not.toHaveBeenCalled();
  });
});
