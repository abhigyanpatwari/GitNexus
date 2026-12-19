/**
 * U4: FTS-phase dirty flag, converged boundary checkpoint, and `--repair-fts`
 * admission. A true native abort kills the process before JS can write a skip
 * reason (KTD6); these tests induce the phase through saveMeta / in-run stamps
 * rather than killing analyze.
 */
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import fs from 'fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getStoragePaths,
  loadMeta,
  saveMeta,
  type RepoMeta,
} from '../../src/storage/repo-manager.js';
import { createTempDir } from '../helpers/test-db.js';
import { emptyProcessResult, processCoverageFor } from '../helpers/process-coverage.js';
import { computeFileHash } from '../../src/storage/file-hash.js';
import { ANALYSIS_FEATURES } from '../../src/core/analysis-feature-registry.js';
import { resolveAnalysisFeatureVersions } from '../../src/core/analysis-features.js';
import { createKnowledgeGraph } from '../../src/core/graph/graph.js';
import { resolveAnalyzerRunnerIdentity } from '../../src/core/analyzer-identity.js';
import { resolveParseCacheIdentity } from '../../src/core/parse-cache-identity.js';
import { EMBEDDING_DIMS, SCHEMA_FINGERPRINT } from '../../src/core/lbug/schema.js';
import {
  PROCESS_DETECTION_BUDGET_DEFAULTS,
  PROCESS_DETECTION_ENV,
  processDetectionCoverageStatus,
  resolveProcessDetectionBudget,
} from '../../src/core/ingestion/process-detection-budget.js';
import { getSearchFTSCjkSegmentation } from '../../src/core/search/cjk-segmentation.js';
import { RebuildReasonCollector } from '../../src/core/rebuild-reasons.js';
import { MAX_INCREMENTAL_WRITES } from '../../src/core/incremental/compaction-policy.js';
import {
  FTS_DIRTY_PHASE,
  allowsFtsCrashWalPark,
  buildFtsDirtyStamp,
  hasRecoveredInPlaceFtsAbort,
  inferNativeAbortSkip,
  isBoundaryCheckpointFatal,
  isFtsStagingDirty,
  isInPlaceFtsDirty,
  resolveFtsWritePlan,
  shouldRefuseFtsCrashWal,
  shouldRefuseRepairFtsWhileDirty,
  shouldStampFtsDirtyPhase,
} from '../../src/core/search/fts-crash-marker.js';

const RUN_ANALYZE_URL = new URL('../../src/core/run-analyze.ts', import.meta.url);
const RUN_ANALYZE_SRC = fileURLToPath(RUN_ANALYZE_URL);

const REL_FILE = 'src/a.ts';

const createPlaceholderGraphStore = async (lbugPath: string): Promise<void> => {
  await fs.writeFile(lbugPath, 'fixture');
};

const seedGitFile = async (repoPath: string): Promise<void> => {
  await fs.mkdir(path.join(repoPath, 'src'), { recursive: true });
  await fs.writeFile(path.join(repoPath, REL_FILE), 'export const a = 1;\n');
  execSync('git init', { cwd: repoPath, stdio: 'pipe' });
  execSync('git -c user.name=test -c user.email=t@t -c commit.gpgsign=false add -A', {
    cwd: repoPath,
    stdio: 'pipe',
  });
  execSync('git -c user.name=test -c user.email=t@t -c commit.gpgsign=false commit -q -m init', {
    cwd: repoPath,
    stdio: 'pipe',
  });
};

const incrementalMeta = (repoPath: string): RepoMeta => {
  const parser = resolveParseCacheIdentity(RUN_ANALYZE_URL.href);
  if (parser.ok === false)
    throw new Error(`Cannot verify fixture parser artifacts: ${parser.reason}`);
  return {
    repoPath,
    lastCommit: 'stale-not-head',
    indexedAt: new Date().toISOString(),
    stats: {},
    ...processCoverageFor(),
    graphCompaction: { version: 1, compactBytes: 7, incrementalWrites: 0 },
    fileHashes: { [REL_FILE]: 'stale-hash' },
    schemaFingerprint: SCHEMA_FINGERPRINT,
    analysisFeatures: resolveAnalysisFeatureVersions(ANALYSIS_FEATURES, [REL_FILE]),
    cjkSegmentation: getSearchFTSCjkSegmentation(),
    embeddingDims: EMBEDDING_DIMS,
    runnerIdentity: resolveAnalyzerRunnerIdentity(RUN_ANALYZE_URL.href),
    parseCacheIdentity: { base: parser.identity.base },
  };
};

const headCommit = (repoPath: string): string =>
  execSync('git rev-parse HEAD', { cwd: repoPath, encoding: 'utf8' }).trim();

const GRAPH_BYTES = 'QUERYABLE_GRAPH_BYTES_U5';
const WAL_PATTERN = Buffer.alloc(8192, 0xab);

const ftsInPlaceDirty = {
  startedAt: Date.now() - 60_000,
  toWriteCount: 0,
  phase: FTS_DIRTY_PHASE,
  writePlan: 'in-place' as const,
  checkpointSucceeded: true,
};

const fileGraph = () => {
  const graph = createKnowledgeGraph();
  graph.addNode({
    id: 'file:src/a.ts',
    label: 'File',
    properties: { name: REL_FILE, filePath: REL_FILE },
  });
  return graph;
};

const mockLbugAdapter = async () => {
  const actual = await vi.importActual<typeof import('../../src/core/lbug/lbug-adapter.js')>(
    '../../src/core/lbug/lbug-adapter.js',
  );
  return {
    ...actual,
    initLbug: vi.fn(async () => undefined),
    loadGraphToLbug: vi.fn(async () => undefined),
    getLbugStats: vi.fn(async () => ({ nodes: 1, edges: 0, communities: 0, processes: 0 })),
    executeQuery: vi.fn(async () => []),
    // The stored fixture contains one File node and no incident edges.
    executePrepared: vi.fn<typeof actual.executePrepared>(async (query) => {
      if (query.endsWith('WITH n LIMIT $limit RETURN count(*) AS rowCount')) {
        return [{ rowCount: 1 }];
      }
      if (query.endsWith('WITH r LIMIT $limit RETURN count(*) AS rowCount')) {
        return [{ rowCount: 0 }];
      }
      throw new Error(`Unexpected prepared query in FTS fixture: ${query}`);
    }),
    // The policy fixture has one stored File row. Publication now reconciles
    // that identity instead of trusting the synthetic node count alone.
    forEachQueryRow: vi.fn<typeof actual.forEachQueryRow>(async (query, onRow) => {
      if (query.startsWith('MATCH (n:`File`) RETURN n.id AS id')) {
        onRow({ id: 'file:src/a.ts', name: REL_FILE, filePath: REL_FILE });
      }
    }),
    executeWithReusedStatement: vi.fn(async () => []),
    closeLbug: vi.fn(async () => undefined),
    wipeLbugDbFiles: vi.fn(async () => undefined),
    tryFlushWAL: vi.fn(async () => true),
    loadCachedEmbeddings: vi.fn(async () => ({ embeddingNodeIds: new Set(), embeddings: [] })),
    deleteNodesForFile: vi.fn(async () => undefined),
    deleteNodesForFiles: vi.fn(async () => undefined),
    nodeTablesWithRowsForFiles: vi.fn(async () => []),
    snapshotDerivedRelsForFiles: vi.fn(async () => []),
    restoreDerivedRels: vi.fn(async () => undefined),
    deleteAllCommunitiesAndProcesses: vi.fn(async () => undefined),
    deleteAllInterprocTaintPaths: vi.fn(async () => undefined),
    deleteAllCallSummaries: vi.fn(async () => undefined),
    deleteGlobalResolutionEdges: vi.fn(async () => undefined),
    deleteAllDestinations: vi.fn(async () => undefined),
    deleteSpringAopEvidenceNodes: vi.fn(async () => undefined),
    deleteSpringAutoConfigurationDeclarations: vi.fn(async () => undefined),
    deleteSpringAutoConfigurationSyntheticClasses: vi.fn(async () => undefined),
    queryImporters: vi.fn(async () => []),
    queryImportersBatch: vi.fn(async () => []),
    loadFTSExtension: vi.fn(async () => true),
    readIndexCatalogSnapshot: vi.fn(async () => []),
    ensureEmbeddingRowDmlSafe: vi.fn(async () => true),
    ensureFtsRowDmlSafe: vi.fn(async () => true),
  };
};

describe('FTS crash-marker policy (characterization)', () => {
  it('stamps only the in-place write plan', () => {
    expect(resolveFtsWritePlan('/idx/lbug', '/idx/lbug')).toBe('in-place');
    expect(resolveFtsWritePlan('/idx/lbug.staging.abc', '/idx/lbug')).toBe('staging');
    expect(shouldStampFtsDirtyPhase('in-place')).toBe(true);
    expect(shouldStampFtsDirtyPhase('staging')).toBe(false);
  });

  it('mirrors staging-versus-in-place checkpoint fatality', () => {
    expect(isBoundaryCheckpointFatal('staging')).toBe(true);
    expect(isBoundaryCheckpointFatal('in-place')).toBe(false);
  });

  it('admits --repair-fts only for an FTS phase with a successful checkpoint', () => {
    expect(shouldRefuseRepairFtsWhileDirty(undefined)).toBe(false);
    expect(
      shouldRefuseRepairFtsWhileDirty({
        startedAt: 1,
        toWriteCount: 3,
        phase: 'load-graph',
      }),
    ).toBe(true);
    expect(
      shouldRefuseRepairFtsWhileDirty({
        startedAt: 1,
        toWriteCount: 0,
        phase: FTS_DIRTY_PHASE,
      }),
    ).toBe(true);
    expect(
      shouldRefuseRepairFtsWhileDirty({
        startedAt: 1,
        toWriteCount: 0,
        phase: FTS_DIRTY_PHASE,
        checkpointSucceeded: true,
      }),
    ).toBe(false);
    expect(inferNativeAbortSkip({ startedAt: 1, toWriteCount: 0, phase: 'full-rebuild' })).toBe(
      false,
    );
    expect(inferNativeAbortSkip({ startedAt: 1, toWriteCount: 0, phase: FTS_DIRTY_PHASE })).toBe(
      true,
    );
  });

  it('infers native-abort from a persisted skipReason after the dirty flag is gone', () => {
    expect(inferNativeAbortSkip(undefined, 'native-abort')).toBe(true);
    expect(inferNativeAbortSkip(undefined, 'tuple-missing')).toBe(false);
    expect(inferNativeAbortSkip(undefined, 'extension-unavailable')).toBe(false);
    expect(inferNativeAbortSkip(undefined, 'build-failed')).toBe(false);
    expect(inferNativeAbortSkip(undefined, 'disabled-by-flag')).toBe(false);
    expect(inferNativeAbortSkip(undefined)).toBe(false);
  });

  it('warrants a live WAL park only for in-place FTS after a successful checkpoint', () => {
    expect(
      allowsFtsCrashWalPark({
        startedAt: 1,
        toWriteCount: 0,
        phase: FTS_DIRTY_PHASE,
        writePlan: 'in-place',
        checkpointSucceeded: true,
      }),
    ).toBe(true);
    expect(
      allowsFtsCrashWalPark({
        startedAt: 1,
        toWriteCount: 0,
        phase: FTS_DIRTY_PHASE,
        writePlan: 'staging',
        checkpointSucceeded: true,
      }),
    ).toBe(false);
    expect(
      allowsFtsCrashWalPark({
        startedAt: 1,
        toWriteCount: 0,
        phase: FTS_DIRTY_PHASE,
        writePlan: 'in-place',
        checkpointSucceeded: false,
      }),
    ).toBe(false);
    expect(
      allowsFtsCrashWalPark({
        startedAt: 1,
        toWriteCount: 3,
        phase: 'load-graph',
        writePlan: 'in-place',
        checkpointSucceeded: true,
      }),
    ).toBe(false);
    expect(
      isInPlaceFtsDirty({
        startedAt: 1,
        toWriteCount: 0,
        phase: FTS_DIRTY_PHASE,
        writePlan: 'in-place',
        checkpointSucceeded: false,
      }),
    ).toBe(true);
    expect(
      shouldRefuseFtsCrashWal({
        startedAt: 1,
        toWriteCount: 0,
        phase: FTS_DIRTY_PHASE,
        writePlan: 'in-place',
        checkpointSucceeded: false,
      }),
    ).toBe(true);
    expect(hasRecoveredInPlaceFtsAbort({ skipReason: 'native-abort', writePlan: 'in-place' })).toBe(
      true,
    );
    expect(hasRecoveredInPlaceFtsAbort({ skipReason: 'native-abort', writePlan: 'staging' })).toBe(
      false,
    );
    expect(hasRecoveredInPlaceFtsAbort({ skipReason: 'native-abort' })).toBe(false);
    expect(
      shouldRefuseFtsCrashWal(undefined, { skipReason: 'native-abort', writePlan: 'in-place' }),
    ).toBe(true);
    expect(
      shouldRefuseFtsCrashWal(undefined, { skipReason: 'native-abort', writePlan: 'staging' }),
    ).toBe(false);
    expect(
      isFtsStagingDirty({
        startedAt: 1,
        toWriteCount: 0,
        phase: FTS_DIRTY_PHASE,
        writePlan: 'staging',
      }),
    ).toBe(true);
    expect(
      isFtsStagingDirty({
        startedAt: 1,
        toWriteCount: 0,
        phase: FTS_DIRTY_PHASE,
        writePlan: 'in-place',
      }),
    ).toBe(false);
  });

  it('lifts the prior-meta precondition on the in-place stamp', () => {
    const stamp = buildFtsDirtyStamp({
      writePlan: 'in-place',
      checkpointSucceeded: true,
      now: 42,
    });
    expect(stamp).toMatchObject({
      startedAt: 42,
      phase: FTS_DIRTY_PHASE,
      writePlan: 'in-place',
      checkpointSucceeded: true,
      toWriteCount: 0,
    });
  });

  it('carries the prior marker rebuild reasons through the FTS stamp', () => {
    const reasons = [{ key: 'schema-fingerprint', text: 'schema moved' }];
    const stamp = buildFtsDirtyStamp({
      prior: { startedAt: 7, toWriteCount: 0, phase: 'full-rebuild', reasons },
      writePlan: 'in-place',
      checkpointSucceeded: false,
      now: 42,
    });
    expect(stamp).toMatchObject({ startedAt: 7, phase: FTS_DIRTY_PHASE, reasons });
  });

  it('omits reasons from the FTS stamp when the prior marker has none', () => {
    const stamp = buildFtsDirtyStamp({
      prior: { startedAt: 7, toWriteCount: 0, phase: 'pre-write' },
      writePlan: 'in-place',
      checkpointSucceeded: true,
      now: 42,
    });
    expect(Object.keys(stamp)).not.toContain('reasons');
  });

  it('stamps after the escalation valve in source order', () => {
    const src = readFileSync(RUN_ANALYZE_SRC, 'utf8');
    const valve = src.indexOf("saveIncrementalDirtyState('escalated-full-write'");
    const stamp = src.indexOf('shouldStampFtsDirtyPhase(ftsWritePlan)');
    expect(valve).toBeGreaterThan(-1);
    expect(stamp).toBeGreaterThan(valve);
  });
});

describe('runFullAnalysis FTS crash marker', () => {
  beforeEach(() => {
    for (const key of Object.values(PROCESS_DETECTION_ENV)) {
      vi.stubEnv(key, undefined);
    }
  });
  afterEach(() => {
    vi.doUnmock('../../src/core/lbug/lbug-adapter.js');
    vi.doUnmock('../../src/core/search/fts-indexes.js');
    vi.doUnmock('../../src/core/ingestion/pipeline.js');
    vi.doUnmock('../../src/storage/repo-manager.js');
    vi.doUnmock('../../src/core/lbug/wal-checkpoint-driver.js');
    vi.restoreAllMocks();
    vi.resetModules();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it('stamps phase fts during an in-place incremental build and clears it after a clean run', async () => {
    const sequence: string[] = [];
    const checkpointOnce = vi.fn(async () => {
      sequence.push('checkpoint');
      return true;
    });
    let midBuild: RepoMeta | null = null;
    vi.doMock('../../src/core/lbug/wal-checkpoint-driver.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/lbug/wal-checkpoint-driver.js')>()),
      checkpointOnce,
    }));
    vi.doMock('../../src/core/lbug/lbug-adapter.js', mockLbugAdapter);
    vi.doMock('../../src/core/search/fts-indexes.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/search/fts-indexes.js')>()),
      initialiseSearchFTSStemmer: vi.fn(() => 'porter'),
      missingSearchFTSIndexTables: vi.fn(async () => []),
      dropSearchFTSIndexes: vi.fn(async () => undefined),
      buildSearchIndexesOrDegrade: vi.fn(async () => {
        sequence.push('build');
        return { ok: true };
      }),
    }));
    vi.doMock('../../src/core/ingestion/pipeline.js', () => ({
      runPipelineFromRepo: vi.fn(async (repoPath: string) => ({
        repoPath,
        graph: fileGraph(),
        processResult: emptyProcessResult(),
      })),
    }));
    vi.doMock('../../src/storage/repo-manager.js', async (importActual) => {
      const actual = await importActual<typeof import('../../src/storage/repo-manager.js')>();
      return {
        ...actual,
        saveMeta: async (...args: Parameters<typeof actual.saveMeta>) => {
          const result = await actual.saveMeta(...args);
          if (args[1].incrementalInProgress?.phase === FTS_DIRTY_PHASE) {
            sequence.push('stamp-fts');
            midBuild = args[1];
          }
          return result;
        },
      };
    });

    const tmpRepo = await createTempDir('gitnexus-fts-crash-inplace-');
    try {
      await seedGitFile(tmpRepo.dbPath);
      const { storagePath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, incrementalMeta(tmpRepo.dbPath));
      await createPlaceholderGraphStore(getStoragePaths(tmpRepo.dbPath).lbugPath);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const result = await runFullAnalysis(
        tmpRepo.dbPath,
        { skipAgentsMd: true, skipSkills: true },
        { onProgress: () => {}, onLog: () => {} },
      );

      expect(result.ftsSkipped).not.toBe(true);
      expect(midBuild?.incrementalInProgress).toMatchObject({
        phase: FTS_DIRTY_PHASE,
        writePlan: 'in-place',
        checkpointSucceeded: true,
      });
      expect(midBuild?.processDetection?.uncertified).toBeUndefined();
      expect(sequence.indexOf('checkpoint')).toBeLessThan(sequence.indexOf('stamp-fts'));
      expect(sequence.indexOf('stamp-fts')).toBeLessThan(sequence.indexOf('build'));
      expect(checkpointOnce).toHaveBeenCalled();

      const finalMeta = await loadMeta(storagePath);
      expect(finalMeta?.incrementalInProgress).toBeUndefined();
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('stamps processDetection.uncertified before in-place FTS when the budget mismatched', async () => {
    const sequence: string[] = [];
    let midBuild: RepoMeta | null = null;
    vi.doMock('../../src/core/lbug/wal-checkpoint-driver.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/lbug/wal-checkpoint-driver.js')>()),
      checkpointOnce: vi.fn(async () => true),
    }));
    vi.doMock('../../src/core/lbug/lbug-adapter.js', mockLbugAdapter);
    vi.doMock('../../src/core/search/fts-indexes.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/search/fts-indexes.js')>()),
      initialiseSearchFTSStemmer: vi.fn(() => 'porter'),
      missingSearchFTSIndexTables: vi.fn(async () => []),
      dropSearchFTSIndexes: vi.fn(async () => undefined),
      buildSearchIndexesOrDegrade: vi.fn(async () => {
        sequence.push('build');
        return { ok: true };
      }),
    }));
    vi.doMock('../../src/core/ingestion/pipeline.js', () => ({
      runPipelineFromRepo: vi.fn(async (repoPath: string) => ({
        repoPath,
        graph: fileGraph(),
        processResult: emptyProcessResult(resolveProcessDetectionBudget({ maxProcesses: 25 }, {})),
      })),
    }));
    vi.doMock('../../src/storage/repo-manager.js', async (importActual) => {
      const actual = await importActual<typeof import('../../src/storage/repo-manager.js')>();
      return {
        ...actual,
        saveMeta: async (...args: Parameters<typeof actual.saveMeta>) => {
          if (args[1].incrementalInProgress?.phase === FTS_DIRTY_PHASE) {
            sequence.push('stamp-fts');
            midBuild = args[1];
          }
          return actual.saveMeta(...args);
        },
      };
    });

    const tmpRepo = await createTempDir('gitnexus-fts-crash-uncertify-');
    try {
      await seedGitFile(tmpRepo.dbPath);
      const { storagePath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, incrementalMeta(tmpRepo.dbPath));
      await createPlaceholderGraphStore(getStoragePaths(tmpRepo.dbPath).lbugPath);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      await runFullAnalysis(
        tmpRepo.dbPath,
        { maxProcesses: 25, skipAgentsMd: true, skipSkills: true },
        { onProgress: () => {}, onLog: () => {} },
      );

      expect(midBuild?.processDetection).toMatchObject({
        uncertified: true,
        maxProcesses: null,
      });
      expect(sequence.indexOf('stamp-fts')).toBeGreaterThan(-1);
      expect(sequence.indexOf('build')).toBeGreaterThan(-1);
      expect(sequence.indexOf('stamp-fts')).toBeLessThan(sequence.indexOf('build'));
      const finalMeta = await loadMeta(storagePath);
      expect(finalMeta?.processDetection?.uncertified).toBeUndefined();
      expect(finalMeta?.processDetection?.maxProcesses).toBe(25);
      expect(processDetectionCoverageStatus(finalMeta ?? {}).status).toBe('complete');
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'does not stamp an FTS phase on a staging plan',
    async () => {
      const phases: Array<string | undefined> = [];
      vi.doMock('../../src/core/lbug/lbug-adapter.js', mockLbugAdapter);
      vi.doMock('../../src/core/search/fts-indexes.js', async (importActual) => ({
        ...(await importActual<typeof import('../../src/core/search/fts-indexes.js')>()),
        initialiseSearchFTSStemmer: vi.fn(() => 'porter'),
        buildSearchIndexesOrDegrade: vi.fn(async () => ({ ok: true })),
      }));
      vi.doMock('../../src/core/ingestion/pipeline.js', () => ({
        runPipelineFromRepo: vi.fn(async (repoPath: string) => ({
          repoPath,
          graph: { forEachNode: () => undefined },
        })),
      }));
      vi.doMock('../../src/storage/repo-manager.js', async (importActual) => {
        const actual = await importActual<typeof import('../../src/storage/repo-manager.js')>();
        return {
          ...actual,
          saveMeta: async (...args: Parameters<typeof actual.saveMeta>) => {
            phases.push(args[1].incrementalInProgress?.phase);
            return actual.saveMeta(...args);
          },
        };
      });

      const tmpRepo = await createTempDir('gitnexus-fts-crash-staging-');
      try {
        const { storagePath } = getStoragePaths(tmpRepo.dbPath);
        await fs.mkdir(storagePath, { recursive: true });
        await saveMeta(storagePath, {
          repoPath: tmpRepo.dbPath,
          lastCommit: '',
          indexedAt: new Date().toISOString(),
          stats: {},
        });

        const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
        await runFullAnalysis(
          tmpRepo.dbPath,
          { force: true, skipAgentsMd: true, skipSkills: true },
          { onProgress: () => {}, onLog: () => {} },
        );

        expect(phases).toContain('full-rebuild');
        expect(phases).not.toContain(FTS_DIRTY_PHASE);
      } finally {
        await tmpRepo.cleanup();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'does not persist live incrementalInProgress when atomic incremental dies during staging copy',
    async () => {
      vi.doMock('../../src/core/lbug/lbug-adapter.js', mockLbugAdapter);
      vi.doMock('../../src/core/search/fts-indexes.js', async (importActual) => ({
        ...(await importActual<typeof import('../../src/core/search/fts-indexes.js')>()),
        initialiseSearchFTSStemmer: vi.fn(() => 'porter'),
        missingSearchFTSIndexTables: vi.fn(async () => []),
        dropSearchFTSIndexes: vi.fn(async () => undefined),
        buildSearchIndexesOrDegrade: vi.fn(async () => ({ ok: true })),
      }));
      vi.doMock('../../src/core/ingestion/pipeline.js', () => ({
        runPipelineFromRepo: vi.fn(async (repoPath: string) => ({
          repoPath,
          graph: fileGraph(),
        })),
      }));

      const tmpRepo = await createTempDir('gitnexus-atomic-incr-copy-crash-');
      try {
        await seedGitFile(tmpRepo.dbPath);
        const { storagePath, lbugPath } = getStoragePaths(tmpRepo.dbPath);
        await fs.mkdir(storagePath, { recursive: true });
        const fileHash = await computeFileHash(path.join(tmpRepo.dbPath, REL_FILE));
        await saveMeta(storagePath, {
          ...incrementalMeta(tmpRepo.dbPath),
          lastCommit: headCommit(tmpRepo.dbPath),
          fileHashes: { [REL_FILE]: fileHash! },
          processDetection: {
            maxProcesses: 80,
            maxProcessBranching: 4,
            maxProcessTraceDepth: 10,
            maxEntryPointCandidates: 200,
          },
        });
        await createPlaceholderGraphStore(lbugPath);

        const originalCopyFile: typeof fs.copyFile = fs.copyFile.bind(fs);
        const copyFile = vi.spyOn(fs, 'copyFile').mockImplementation(async (src, dest, mode) => {
          if (String(dest).includes('.staging.')) {
            throw new Error('simulated staging copy crash');
          }
          return originalCopyFile(src, dest, mode);
        });

        const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
        await expect(
          runFullAnalysis(
            tmpRepo.dbPath,
            { atomicIncremental: true, maxProcesses: 25, skipAgentsMd: true, skipSkills: true },
            { onProgress: () => {}, onLog: () => {} },
          ),
        ).rejects.toThrow('simulated staging copy crash');
        expect(copyFile).toHaveBeenCalled();

        const liveMeta = await loadMeta(storagePath);
        expect(liveMeta?.incrementalInProgress).toBeUndefined();
        expect(liveMeta?.processDetection?.maxProcesses).toBe(80);
        expect(liveMeta?.processDetection?.uncertified).toBeUndefined();
      } finally {
        await tmpRepo.cleanup();
      }
    },
  );

  it('stamps phase pre-write on live meta before in-place incremental writeback', async () => {
    vi.doMock('../../src/core/lbug/lbug-adapter.js', mockLbugAdapter);
    vi.doMock('../../src/core/search/fts-indexes.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/search/fts-indexes.js')>()),
      initialiseSearchFTSStemmer: vi.fn(() => 'porter'),
      missingSearchFTSIndexTables: vi.fn(async () => []),
      dropSearchFTSIndexes: vi.fn(async () => undefined),
      buildSearchIndexesOrDegrade: vi.fn(async () => ({ ok: true })),
    }));
    vi.doMock('../../src/core/ingestion/pipeline.js', () => ({
      runPipelineFromRepo: vi.fn(async (repoPath: string) => ({
        repoPath,
        graph: fileGraph(),
      })),
    }));
    vi.doMock('../../src/storage/repo-manager.js', async (importActual) => {
      const actual = await importActual<typeof import('../../src/storage/repo-manager.js')>();
      return {
        ...actual,
        saveMeta: async (...args: Parameters<typeof actual.saveMeta>) => {
          const result = await actual.saveMeta(...args);
          if (args[1].incrementalInProgress?.phase === 'pre-write') {
            throw new Error('stop after in-place dirty stamp');
          }
          return result;
        },
      };
    });

    const tmpRepo = await createTempDir('gitnexus-inplace-pre-write-stamp-');
    try {
      await seedGitFile(tmpRepo.dbPath);
      const { storagePath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, incrementalMeta(tmpRepo.dbPath));
      await createPlaceholderGraphStore(getStoragePaths(tmpRepo.dbPath).lbugPath);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      await expect(
        runFullAnalysis(
          tmpRepo.dbPath,
          { skipAgentsMd: true, skipSkills: true },
          { onProgress: () => {}, onLog: () => {} },
        ),
      ).rejects.toThrow('stop after in-place dirty stamp');

      const liveMeta = await loadMeta(storagePath);
      expect(liveMeta?.incrementalInProgress).toMatchObject({ phase: 'pre-write' });
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('clears the FTS phase on the degrade path as well as on success', async () => {
    vi.doMock('../../src/core/lbug/lbug-adapter.js', mockLbugAdapter);
    vi.doMock('../../src/core/search/fts-indexes.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/search/fts-indexes.js')>()),
      initialiseSearchFTSStemmer: vi.fn(() => 'porter'),
      missingSearchFTSIndexTables: vi.fn(async () => []),
      dropSearchFTSIndexes: vi.fn(async () => undefined),
      buildSearchIndexesOrDegrade: vi.fn(async () => ({
        ok: false,
        error: 'tokenizer failed',
        failureClass: 'capability' as const,
      })),
    }));
    vi.doMock('../../src/core/ingestion/pipeline.js', () => ({
      runPipelineFromRepo: vi.fn(async (repoPath: string) => ({
        repoPath,
        graph: fileGraph(),
      })),
    }));

    const tmpRepo = await createTempDir('gitnexus-fts-crash-degrade-');
    try {
      await seedGitFile(tmpRepo.dbPath);
      const { storagePath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, incrementalMeta(tmpRepo.dbPath));
      await createPlaceholderGraphStore(getStoragePaths(tmpRepo.dbPath).lbugPath);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const result = await runFullAnalysis(
        tmpRepo.dbPath,
        { skipAgentsMd: true, skipSkills: true },
        { onProgress: () => {}, onLog: () => {} },
      );
      expect(result.ftsSkipped).toBe(true);
      expect(result.ftsSkipReason).toBe('build-failed');
      const finalMeta = await loadMeta(storagePath);
      expect(finalMeta?.incrementalInProgress).toBeUndefined();
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('lets --repair-fts run when the dirty flag is the FTS phase', async () => {
    const createSearchFTSIndexes = vi.fn(async () => []);
    vi.doMock('../../src/core/lbug/lbug-adapter.js', mockLbugAdapter);
    vi.doMock('../../src/core/search/fts-indexes.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/search/fts-indexes.js')>()),
      initialiseSearchFTSStemmer: vi.fn(() => 'porter'),
      createSearchFTSIndexes,
      verifySearchFTSIndexes: vi.fn(async () => []),
    }));
    vi.doMock('../../src/storage/repo-manager.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/storage/repo-manager.js')>()),
      ensureGitNexusIgnored: vi.fn(async () => undefined),
    }));

    const tmpRepo = await createTempDir('gitnexus-fts-crash-repair-admit-');
    try {
      const { storagePath, lbugPath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, {
        repoPath: tmpRepo.dbPath,
        lastCommit: 'abc',
        indexedAt: new Date().toISOString(),
        stats: {},
        incrementalInProgress: {
          startedAt: Date.now() - 60_000,
          toWriteCount: 0,
          phase: FTS_DIRTY_PHASE,
          writePlan: 'in-place',
          checkpointSucceeded: true,
        },
      });
      await createPlaceholderGraphStore(lbugPath);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const result = await runFullAnalysis(
        tmpRepo.dbPath,
        { repairFts: true },
        { onProgress: () => {} },
      );
      expect(result.ftsRepairedOnly).toBe(true);
      expect(createSearchFTSIndexes).toHaveBeenCalled();
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('refuses --repair-fts for an FTS-phase crash without a successful checkpoint', async () => {
    const initLbug = vi.fn(async () => undefined);
    vi.doMock('../../src/core/lbug/lbug-adapter.js', async () => ({
      ...(await mockLbugAdapter()),
      initLbug,
    }));

    const tmpRepo = await createTempDir('gitnexus-fts-crash-repair-refuse-nocheckpoint-');
    try {
      const { storagePath, lbugPath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, {
        repoPath: tmpRepo.dbPath,
        lastCommit: '',
        indexedAt: new Date().toISOString(),
        stats: {},
        incrementalInProgress: {
          startedAt: Date.now() - 60_000,
          toWriteCount: 0,
          phase: FTS_DIRTY_PHASE,
          writePlan: 'in-place',
          checkpointSucceeded: false,
        },
      });
      await createPlaceholderGraphStore(lbugPath);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      await expect(
        runFullAnalysis(tmpRepo.dbPath, { repairFts: true }, { onProgress: () => {} }),
      ).rejects.toThrow(/mid-incremental-recovery[\s\S]*gitnexus analyze/);
      expect(initLbug).not.toHaveBeenCalled();
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('still refuses --repair-fts for a half-written graph phase', async () => {
    const tmpRepo = await createTempDir('gitnexus-fts-crash-repair-refuse-');
    try {
      const { storagePath, lbugPath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, {
        repoPath: tmpRepo.dbPath,
        lastCommit: '',
        indexedAt: new Date().toISOString(),
        stats: {},
        incrementalInProgress: {
          startedAt: Date.now() - 60_000,
          toWriteCount: 12,
          phase: 'load-graph',
        },
      });
      await createPlaceholderGraphStore(lbugPath);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      await expect(
        runFullAnalysis(tmpRepo.dbPath, { repairFts: true }, { onProgress: () => {} }),
      ).rejects.toThrow(/mid-incremental-recovery[\s\S]*gitnexus analyze/);
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('infers native-abort and skips CREATE after an FTS-phase crash', async () => {
    const buildSearchIndexesOrDegrade = vi.fn(async () => ({ ok: true }));
    vi.doMock('../../src/core/lbug/lbug-adapter.js', mockLbugAdapter);
    vi.doMock('../../src/core/search/fts-indexes.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/search/fts-indexes.js')>()),
      initialiseSearchFTSStemmer: vi.fn(() => 'porter'),
      buildSearchIndexesOrDegrade,
    }));
    vi.doMock('../../src/core/ingestion/pipeline.js', () => ({
      runPipelineFromRepo: vi.fn(async (repoPath: string) => ({
        repoPath,
        graph: { forEachNode: () => undefined },
      })),
    }));

    const tmpRepo = await createTempDir('gitnexus-fts-crash-infer-skip-');
    try {
      const { storagePath, lbugPath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, {
        repoPath: tmpRepo.dbPath,
        lastCommit: '',
        indexedAt: new Date().toISOString(),
        stats: {},
        incrementalInProgress: {
          startedAt: Date.now() - 60_000,
          toWriteCount: 0,
          phase: FTS_DIRTY_PHASE,
          writePlan: 'in-place',
          checkpointSucceeded: true,
        },
      });
      await createPlaceholderGraphStore(lbugPath);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const result = await runFullAnalysis(
        tmpRepo.dbPath,
        { force: true, skipAgentsMd: true, skipSkills: true },
        { onProgress: () => {}, onLog: () => {} },
      );

      expect(buildSearchIndexesOrDegrade).not.toHaveBeenCalled();
      expect(result.ftsSkipped).toBe(true);
      expect(result.ftsSkipReason).toBe('native-abort');
      const finalMeta = await loadMeta(storagePath);
      expect(finalMeta?.incrementalInProgress).toBeUndefined();
      expect(finalMeta?.capabilities?.fts).toMatchObject({
        status: 'unavailable',
        skipReason: 'native-abort',
        writePlan: 'in-place',
      });
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('skips CREATE from a persisted native-abort skipReason after the dirty flag is gone', async () => {
    const buildSearchIndexesOrDegrade = vi.fn(async () => ({ ok: true }));
    vi.doMock('../../src/core/lbug/lbug-adapter.js', mockLbugAdapter);
    vi.doMock('../../src/core/search/fts-indexes.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/search/fts-indexes.js')>()),
      initialiseSearchFTSStemmer: vi.fn(() => 'porter'),
      buildSearchIndexesOrDegrade,
    }));
    vi.doMock('../../src/core/ingestion/pipeline.js', () => ({
      runPipelineFromRepo: vi.fn(async (repoPath: string) => ({
        repoPath,
        graph: { forEachNode: () => undefined },
      })),
    }));

    const tmpRepo = await createTempDir('gitnexus-fts-crash-skipreason-persist-');
    try {
      const { storagePath, lbugPath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, {
        repoPath: tmpRepo.dbPath,
        lastCommit: '',
        indexedAt: new Date().toISOString(),
        stats: {},
        capabilities: {
          graph: { provider: 'ladybugdb', status: 'available' },
          fts: { provider: 'ladybugdb-fts', status: 'unavailable', skipReason: 'native-abort' },
          vectorSearch: { provider: 'exact-scan', status: 'unavailable', exactScanLimit: 0 },
        },
      });
      await createPlaceholderGraphStore(lbugPath);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const result = await runFullAnalysis(
        tmpRepo.dbPath,
        { force: true, skipAgentsMd: true, skipSkills: true },
        { onProgress: () => {}, onLog: () => {} },
      );

      expect(buildSearchIndexesOrDegrade).not.toHaveBeenCalled();
      expect(result.ftsSkipped).toBe(true);
      expect(result.ftsSkipReason).toBe('native-abort');
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('still creates FTS indexes when --repair-fts is rewritten by a retention mismatch', async () => {
    const buildSearchIndexesOrDegrade = vi.fn(async () => ({ ok: true }));
    vi.doMock('../../src/core/lbug/lbug-adapter.js', mockLbugAdapter);
    vi.doMock('../../src/core/search/fts-indexes.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/search/fts-indexes.js')>()),
      initialiseSearchFTSStemmer: vi.fn(() => 'porter'),
      missingSearchFTSIndexTables: vi.fn(async () => []),
      dropSearchFTSIndexes: vi.fn(async () => undefined),
      buildSearchIndexesOrDegrade,
    }));
    vi.doMock('../../src/core/ingestion/pipeline.js', () => ({
      runPipelineFromRepo: vi.fn(async (repoPath: string) => ({
        repoPath,
        graph: { forEachNode: () => undefined },
      })),
    }));

    const tmpRepo = await createTempDir('gitnexus-fts-crash-repair-retention-');
    try {
      const { storagePath, lbugPath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, {
        repoPath: tmpRepo.dbPath,
        lastCommit: '',
        indexedAt: new Date().toISOString(),
        stats: {},
        contentRetention: 'symbol',
        capabilities: {
          graph: { provider: 'ladybugdb', status: 'available' },
          fts: { provider: 'ladybugdb-fts', status: 'unavailable', skipReason: 'native-abort' },
          vectorSearch: { provider: 'exact-scan', status: 'unavailable', exactScanLimit: 0 },
        },
      });
      await createPlaceholderGraphStore(lbugPath);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const result = await runFullAnalysis(
        tmpRepo.dbPath,
        { repairFts: true, skipAgentsMd: true, skipSkills: true },
        { onProgress: () => {}, onLog: () => {} },
      );

      expect(buildSearchIndexesOrDegrade).toHaveBeenCalled();
      expect(result.ftsSkipReason).not.toBe('native-abort');
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'treats a boundary checkpoint failure as fatal on staging',
    async () => {
      const checkpointError = new Error('checkpoint rename failed');
      const checkpointOnce = vi.fn(async () => {
        throw checkpointError;
      });
      const buildSearchIndexesOrDegrade = vi.fn(async () => ({ ok: true }));
      vi.doMock('../../src/core/lbug/wal-checkpoint-driver.js', async (importActual) => ({
        ...(await importActual<typeof import('../../src/core/lbug/wal-checkpoint-driver.js')>()),
        checkpointOnce,
      }));
      vi.doMock('../../src/core/lbug/lbug-adapter.js', mockLbugAdapter);
      vi.doMock('../../src/core/search/fts-indexes.js', async (importActual) => ({
        ...(await importActual<typeof import('../../src/core/search/fts-indexes.js')>()),
        initialiseSearchFTSStemmer: vi.fn(() => 'porter'),
        buildSearchIndexesOrDegrade,
      }));
      vi.doMock('../../src/core/ingestion/pipeline.js', () => ({
        runPipelineFromRepo: vi.fn(async (repoPath: string) => ({
          repoPath,
          graph: { forEachNode: () => undefined },
        })),
      }));

      const tmpRepo = await createTempDir('gitnexus-fts-crash-ckpt-staging-');
      try {
        const { storagePath } = getStoragePaths(tmpRepo.dbPath);
        await fs.mkdir(storagePath, { recursive: true });
        await saveMeta(storagePath, {
          repoPath: tmpRepo.dbPath,
          lastCommit: '',
          indexedAt: new Date().toISOString(),
          stats: {},
        });
        const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
        await expect(
          runFullAnalysis(
            tmpRepo.dbPath,
            { force: true, skipAgentsMd: true, skipSkills: true },
            { onProgress: () => {}, onLog: () => {} },
          ),
        ).rejects.toBe(checkpointError);
        expect(buildSearchIndexesOrDegrade).not.toHaveBeenCalled();
      } finally {
        await tmpRepo.cleanup();
      }
    },
  );

  it('treats a boundary checkpoint failure as best-effort on an in-place plan', async () => {
    // Only the earlier boundary is best-effort. Publication still requires
    // its own successful checkpoint through the same policy helper.
    const checkpointOnce = vi
      .fn<() => Promise<boolean>>()
      .mockRejectedValueOnce(new Error('checkpoint rename failed'))
      .mockResolvedValue(true);
    let stamped: RepoMeta['incrementalInProgress'];
    vi.doMock('../../src/core/lbug/wal-checkpoint-driver.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/lbug/wal-checkpoint-driver.js')>()),
      checkpointOnce,
    }));
    vi.doMock('../../src/core/lbug/lbug-adapter.js', mockLbugAdapter);
    vi.doMock('../../src/core/search/fts-indexes.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/search/fts-indexes.js')>()),
      initialiseSearchFTSStemmer: vi.fn(() => 'porter'),
      missingSearchFTSIndexTables: vi.fn(async () => []),
      dropSearchFTSIndexes: vi.fn(async () => undefined),
      buildSearchIndexesOrDegrade: vi.fn(async () => ({ ok: true })),
    }));
    vi.doMock('../../src/core/ingestion/pipeline.js', () => ({
      runPipelineFromRepo: vi.fn(async (repoPath: string) => ({
        repoPath,
        graph: fileGraph(),
      })),
    }));
    vi.doMock('../../src/storage/repo-manager.js', async (importActual) => {
      const actual = await importActual<typeof import('../../src/storage/repo-manager.js')>();
      return {
        ...actual,
        saveMeta: async (...args: Parameters<typeof actual.saveMeta>) => {
          if (args[1].incrementalInProgress?.phase === FTS_DIRTY_PHASE) {
            stamped = args[1].incrementalInProgress;
          }
          return actual.saveMeta(...args);
        },
      };
    });

    const tmpRepo = await createTempDir('gitnexus-fts-crash-ckpt-inplace-');
    try {
      await seedGitFile(tmpRepo.dbPath);
      const { storagePath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, incrementalMeta(tmpRepo.dbPath));
      await createPlaceholderGraphStore(getStoragePaths(tmpRepo.dbPath).lbugPath);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const result = await runFullAnalysis(
        tmpRepo.dbPath,
        { skipAgentsMd: true, skipSkills: true },
        { onProgress: () => {}, onLog: () => {} },
      );
      expect(result.ftsSkipped).not.toBe(true);
      expect(checkpointOnce).toHaveBeenCalledTimes(2);
      expect(stamped).toMatchObject({
        phase: FTS_DIRTY_PHASE,
        writePlan: 'in-place',
        checkpointSucceeded: false,
      });
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('parks an in-place FTS crash WAL and keeps the graph on the next analyze', async () => {
    const wipeLbugDbFiles = vi.fn(async () => undefined);
    const runPipelineFromRepo = vi.fn(async () => {
      throw new Error('pipeline must not run on FTS-park survivorship');
    });
    vi.doMock('../../src/core/lbug/lbug-adapter.js', async () => ({
      ...(await mockLbugAdapter()),
      wipeLbugDbFiles,
    }));
    vi.doMock('../../src/core/ingestion/pipeline.js', () => ({ runPipelineFromRepo }));

    const tmpRepo = await createTempDir('gitnexus-fts-crash-survivorship-');
    try {
      await seedGitFile(tmpRepo.dbPath);
      const { storagePath, lbugPath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, {
        ...incrementalMeta(tmpRepo.dbPath),
        lastCommit: headCommit(tmpRepo.dbPath),
        incrementalInProgress: ftsInPlaceDirty,
      });
      await fs.writeFile(lbugPath, GRAPH_BYTES);
      await fs.writeFile(`${lbugPath}.wal`, WAL_PATTERN);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const result = await runFullAnalysis(
        tmpRepo.dbPath,
        { skipAgentsMd: true, skipSkills: true },
        { onProgress: () => {}, onLog: () => {} },
      );

      expect(result.alreadyUpToDate).toBe(true);
      expect(result.ftsSkipped).toBe(true);
      expect(result.ftsSkipReason).toBe('native-abort');
      expect(wipeLbugDbFiles).not.toHaveBeenCalled();
      expect(runPipelineFromRepo).not.toHaveBeenCalled();
      expect(await fs.readFile(lbugPath, 'utf8')).toBe(GRAPH_BYTES);
      expect(Buffer.compare(await fs.readFile(`${lbugPath}.wal.dirty-recovery`), WAL_PATTERN)).toBe(
        0,
      );
      await expect(fs.stat(`${lbugPath}.wal`)).rejects.toMatchObject({ code: 'ENOENT' });
      const finalMeta = await loadMeta(storagePath);
      expect(finalMeta?.incrementalInProgress).toBeUndefined();
      expect(finalMeta?.capabilities?.fts).toMatchObject({
        status: 'unavailable',
        skipReason: 'native-abort',
        writePlan: 'in-place',
      });
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('re-detects flows after FTS park when processDetection is uncertified', async () => {
    const wipeLbugDbFiles = vi.fn(async () => undefined);
    let detected: ReturnType<typeof emptyProcessResult> | undefined;
    const runDeferredDerivedPhases = vi.fn(async () => {
      detected = emptyProcessResult();
    });
    const runPipelineFromRepo = vi.fn(async (repoPath: string) => ({
      repoPath,
      graph: fileGraph(),
      get processResult() {
        return detected;
      },
      runDeferredDerivedPhases,
    }));
    vi.doMock('../../src/core/lbug/lbug-adapter.js', async () => ({
      ...(await mockLbugAdapter()),
      wipeLbugDbFiles,
    }));
    vi.doMock('../../src/core/search/fts-indexes.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/search/fts-indexes.js')>()),
      initialiseSearchFTSStemmer: vi.fn(() => 'porter'),
      missingSearchFTSIndexTables: vi.fn(async () => []),
      dropSearchFTSIndexes: vi.fn(async () => undefined),
      buildSearchIndexesOrDegrade: vi.fn(async () => ({ ok: true })),
    }));
    vi.doMock('../../src/core/ingestion/pipeline.js', () => ({ runPipelineFromRepo }));

    const tmpRepo = await createTempDir('gitnexus-fts-crash-uncertified-park-');
    try {
      await seedGitFile(tmpRepo.dbPath);
      const { storagePath, lbugPath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, {
        ...incrementalMeta(tmpRepo.dbPath),
        lastCommit: headCommit(tmpRepo.dbPath),
        processDetection: {
          maxProcesses: null,
          maxProcessBranching: PROCESS_DETECTION_BUDGET_DEFAULTS.maxProcessBranching,
          maxProcessTraceDepth: PROCESS_DETECTION_BUDGET_DEFAULTS.maxProcessTraceDepth,
          maxEntryPointCandidates: PROCESS_DETECTION_BUDGET_DEFAULTS.maxEntryPointCandidates,
          uncertified: true,
        },
        incrementalInProgress: ftsInPlaceDirty,
      });
      await fs.writeFile(lbugPath, GRAPH_BYTES);
      await fs.writeFile(`${lbugPath}.wal`, WAL_PATTERN);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const result = await runFullAnalysis(
        tmpRepo.dbPath,
        { skipAgentsMd: true, skipSkills: true },
        { onProgress: () => {}, onLog: () => {} },
      );

      expect(result.alreadyUpToDate).not.toBe(true);
      expect(runPipelineFromRepo).toHaveBeenCalled();
      expect(runDeferredDerivedPhases).toHaveBeenCalled();
      expect(await runPipelineFromRepo.mock.results[0].value).toHaveProperty(
        'runDeferredDerivedPhases',
        undefined,
      );
      const finalMeta = await loadMeta(storagePath);
      expect(finalMeta?.processDetection?.uncertified).toBeUndefined();
      expect(processDetectionCoverageStatus(finalMeta ?? {}).status).toBe('complete');
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('releases deferred phases before compacting an unchanged snapshot', async () => {
    const runDeferredDerivedPhases = vi.fn(async () => undefined);
    const runPipelineFromRepo = vi.fn(async (repoPath: string) => ({
      repoPath,
      graph: fileGraph(),
      runDeferredDerivedPhases,
    }));
    const wipeLbugDbFiles = vi.fn(async () => {
      expect(runDeferredDerivedPhases).toHaveBeenCalledTimes(1);
      expect(await runPipelineFromRepo.mock.results[0].value).toHaveProperty(
        'runDeferredDerivedPhases',
        undefined,
      );
    });
    vi.doMock('../../src/core/lbug/lbug-adapter.js', async () => ({
      ...(await mockLbugAdapter()),
      wipeLbugDbFiles,
    }));
    vi.doMock('../../src/core/search/fts-indexes.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/search/fts-indexes.js')>()),
      initialiseSearchFTSStemmer: vi.fn(() => 'porter'),
      missingSearchFTSIndexTables: vi.fn(async () => []),
      dropSearchFTSIndexes: vi.fn(async () => undefined),
      buildSearchIndexesOrDegrade: vi.fn(async () => ({ ok: true })),
    }));
    vi.doMock('../../src/core/ingestion/pipeline.js', () => ({ runPipelineFromRepo }));

    const tmpRepo = await createTempDir('gitnexus-deferred-compaction-');
    try {
      await seedGitFile(tmpRepo.dbPath);
      const { storagePath, lbugPath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      const fileHash = await computeFileHash(path.join(tmpRepo.dbPath, REL_FILE));
      await saveMeta(storagePath, {
        ...incrementalMeta(tmpRepo.dbPath),
        lastCommit: headCommit(tmpRepo.dbPath),
        fileHashes: { [REL_FILE]: fileHash! },
        graphCompaction: { version: 1, compactBytes: 7, incrementalWrites: MAX_INCREMENTAL_WRITES },
        processDetection: {
          maxProcesses: null,
          maxProcessBranching: PROCESS_DETECTION_BUDGET_DEFAULTS.maxProcessBranching,
          maxProcessTraceDepth: PROCESS_DETECTION_BUDGET_DEFAULTS.maxProcessTraceDepth,
          maxEntryPointCandidates: PROCESS_DETECTION_BUDGET_DEFAULTS.maxEntryPointCandidates,
        },
      });
      await createPlaceholderGraphStore(lbugPath);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const result = await runFullAnalysis(
        tmpRepo.dbPath,
        { skipAgentsMd: true, skipSkills: true },
        { onProgress: () => {}, onLog: () => {} },
      );

      expect(result.alreadyUpToDate).not.toBe(true);
      expect(runPipelineFromRepo).toHaveBeenCalledWith(
        tmpRepo.dbPath,
        expect.any(Function),
        expect.objectContaining({ skipDerivedGraphPhases: true }),
      );
      expect(wipeLbugDbFiles).toHaveBeenCalledTimes(1);
      expect(runDeferredDerivedPhases).toHaveBeenCalledTimes(1);
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('does not keep the graph for a non-FTS dirty flag', async () => {
    const wipeLbugDbFiles = vi.fn(async () => undefined);
    vi.doMock('../../src/core/lbug/lbug-adapter.js', async () => ({
      ...(await mockLbugAdapter()),
      wipeLbugDbFiles,
    }));
    vi.doMock('../../src/core/search/fts-indexes.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/search/fts-indexes.js')>()),
      initialiseSearchFTSStemmer: vi.fn(() => 'porter'),
      buildSearchIndexesOrDegrade: vi.fn(async () => ({ ok: true })),
    }));
    vi.doMock('../../src/core/ingestion/pipeline.js', () => ({
      runPipelineFromRepo: vi.fn(async (repoPath: string) => ({
        repoPath,
        graph: fileGraph(),
      })),
    }));

    const tmpRepo = await createTempDir('gitnexus-fts-crash-nonfts-dirty-');
    try {
      await seedGitFile(tmpRepo.dbPath);
      const { storagePath, lbugPath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, {
        ...incrementalMeta(tmpRepo.dbPath),
        lastCommit: headCommit(tmpRepo.dbPath),
        incrementalInProgress: {
          startedAt: Date.now() - 60_000,
          toWriteCount: 12,
          phase: 'load-graph',
        },
      });
      await fs.writeFile(lbugPath, GRAPH_BYTES);
      await fs.writeFile(`${lbugPath}.wal`, WAL_PATTERN);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const result = await runFullAnalysis(
        tmpRepo.dbPath,
        { skipAgentsMd: true, skipSkills: true },
        { onProgress: () => {}, onLog: () => {} },
      );

      expect(result.alreadyUpToDate).not.toBe(true);
      expect(result.ftsSkipReason).not.toBe('native-abort');
      expect(wipeLbugDbFiles).toHaveBeenCalled();
      expect(Buffer.compare(await fs.readFile(`${lbugPath}.wal.dirty-recovery`), WAL_PATTERN)).toBe(
        0,
      );
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('leaves a staging FTS abort WAL on the live index', async () => {
    // Defensive: production never stamps phase=fts on a staging plan
    // (`shouldStampFtsDirtyPhase('staging')` is false). The park warrant
    // must still refuse this combination if it appears on disk.
    const wipeLbugDbFiles = vi.fn(async () => undefined);
    const runPipelineFromRepo = vi.fn(async () => {
      throw new Error('pipeline must not run on staging FTS recover');
    });
    vi.doMock('../../src/core/lbug/lbug-adapter.js', async () => ({
      ...(await mockLbugAdapter()),
      wipeLbugDbFiles,
    }));
    vi.doMock('../../src/core/ingestion/pipeline.js', () => ({ runPipelineFromRepo }));

    const tmpRepo = await createTempDir('gitnexus-fts-crash-staging-wal-');
    try {
      await seedGitFile(tmpRepo.dbPath);
      const { storagePath, lbugPath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, {
        ...incrementalMeta(tmpRepo.dbPath),
        lastCommit: headCommit(tmpRepo.dbPath),
        incrementalInProgress: {
          startedAt: Date.now() - 60_000,
          toWriteCount: 0,
          phase: FTS_DIRTY_PHASE,
          writePlan: 'staging',
          checkpointSucceeded: true,
        },
      });
      await fs.writeFile(lbugPath, GRAPH_BYTES);
      await fs.writeFile(`${lbugPath}.wal`, WAL_PATTERN);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const result = await runFullAnalysis(
        tmpRepo.dbPath,
        { skipAgentsMd: true, skipSkills: true },
        { onProgress: () => {}, onLog: () => {} },
      );

      expect(result.alreadyUpToDate).toBe(true);
      expect(result.ftsSkipReason).toBe('native-abort');
      expect(wipeLbugDbFiles).not.toHaveBeenCalled();
      expect(Buffer.compare(await fs.readFile(`${lbugPath}.wal`), WAL_PATTERN)).toBe(0);
      await expect(fs.stat(`${lbugPath}.wal.dirty-recovery`)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('parks a live WAL before --repair-fts opens the DB', async () => {
    const initLbug = vi.fn(async () => undefined);
    const createSearchFTSIndexes = vi.fn(async () => {
      const midMeta = await loadMeta(getStoragePaths(tmpRepo.dbPath).storagePath);
      expect(midMeta?.incrementalInProgress).toMatchObject({
        phase: FTS_DIRTY_PHASE,
        writePlan: 'in-place',
        checkpointSucceeded: true,
      });
      return [];
    });
    vi.doMock('../../src/core/lbug/lbug-adapter.js', async () => ({
      ...(await mockLbugAdapter()),
      initLbug,
    }));
    vi.doMock('../../src/core/search/fts-indexes.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/search/fts-indexes.js')>()),
      initialiseSearchFTSStemmer: vi.fn(() => 'porter'),
      createSearchFTSIndexes,
      verifySearchFTSIndexes: vi.fn(async () => []),
    }));
    vi.doMock('../../src/storage/repo-manager.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/storage/repo-manager.js')>()),
      ensureGitNexusIgnored: vi.fn(async () => undefined),
    }));

    const tmpRepo = await createTempDir('gitnexus-fts-crash-repair-park-');
    try {
      const { storagePath, lbugPath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, {
        repoPath: tmpRepo.dbPath,
        lastCommit: 'abc',
        indexedAt: new Date().toISOString(),
        stats: {},
        incrementalInProgress: ftsInPlaceDirty,
      });
      await createPlaceholderGraphStore(lbugPath);
      await fs.writeFile(`${lbugPath}.wal`, WAL_PATTERN);

      const renameSpy = vi.spyOn(fs, 'rename');
      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const result = await runFullAnalysis(
        tmpRepo.dbPath,
        { repairFts: true },
        { onProgress: () => {} },
      );
      expect(result.ftsRepairedOnly).toBe(true);
      expect(createSearchFTSIndexes).toHaveBeenCalled();
      expect(initLbug).toHaveBeenCalled();
      expect(Buffer.compare(await fs.readFile(`${lbugPath}.wal.dirty-recovery`), WAL_PATTERN)).toBe(
        0,
      );
      const initOrder = initLbug.mock.invocationCallOrder[0] ?? 0;
      expect(initOrder).toBeGreaterThan(0);
      const parkIdx = renameSpy.mock.calls.findIndex(([, to]) =>
        String(to).includes('.dirty-recovery'),
      );
      expect(parkIdx).toBeGreaterThanOrEqual(0);
      expect(renameSpy.mock.invocationCallOrder[parkIdx] ?? 0).toBeLessThan(initOrder);
      const finalMeta = await loadMeta(storagePath);
      expect(finalMeta?.incrementalInProgress).toBeUndefined();
      expect(finalMeta?.capabilities?.fts).toMatchObject({ status: 'available' });
    } finally {
      vi.restoreAllMocks();
      await tmpRepo.cleanup();
    }
  });

  it('parks a live WAL after persist cleared the dirty flag when writePlan is in-place', async () => {
    const initLbug = vi.fn(async () => undefined);
    const createSearchFTSIndexes = vi.fn(async () => []);
    vi.doMock('../../src/core/lbug/lbug-adapter.js', async () => ({
      ...(await mockLbugAdapter()),
      initLbug,
    }));
    vi.doMock('../../src/core/search/fts-indexes.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/search/fts-indexes.js')>()),
      initialiseSearchFTSStemmer: vi.fn(() => 'porter'),
      createSearchFTSIndexes,
      verifySearchFTSIndexes: vi.fn(async () => []),
    }));
    vi.doMock('../../src/storage/repo-manager.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/storage/repo-manager.js')>()),
      ensureGitNexusIgnored: vi.fn(async () => undefined),
    }));

    const tmpRepo = await createTempDir('gitnexus-fts-crash-repair-persisted-');
    try {
      const { storagePath, lbugPath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, {
        repoPath: tmpRepo.dbPath,
        lastCommit: 'abc',
        indexedAt: new Date().toISOString(),
        stats: {},
        capabilities: {
          graph: { provider: 'ladybugdb', status: 'available' },
          fts: {
            provider: 'ladybugdb-fts',
            status: 'unavailable',
            skipReason: 'native-abort',
            writePlan: 'in-place',
          },
          vectorSearch: { provider: 'exact-scan', status: 'unavailable', exactScanLimit: 0 },
        },
      });
      await createPlaceholderGraphStore(lbugPath);
      await fs.writeFile(`${lbugPath}.wal`, WAL_PATTERN);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const result = await runFullAnalysis(
        tmpRepo.dbPath,
        { repairFts: true },
        { onProgress: () => {} },
      );
      expect(result.ftsRepairedOnly).toBe(true);
      expect(createSearchFTSIndexes).toHaveBeenCalled();
      expect(initLbug).toHaveBeenCalled();
      expect(Buffer.compare(await fs.readFile(`${lbugPath}.wal.dirty-recovery`), WAL_PATTERN)).toBe(
        0,
      );
      await expect(fs.stat(`${lbugPath}.wal`)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      vi.restoreAllMocks();
      await tmpRepo.cleanup();
    }
  });

  it('refuses to open the DB when an FTS-phase park cannot move the WAL', async () => {
    const initLbug = vi.fn(async () => undefined);
    vi.doMock('../../src/core/lbug/lbug-adapter.js', async () => ({
      ...(await mockLbugAdapter()),
      initLbug,
    }));

    const tmpRepo = await createTempDir('gitnexus-fts-crash-park-fail-');
    try {
      await seedGitFile(tmpRepo.dbPath);
      const { storagePath, lbugPath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, {
        ...incrementalMeta(tmpRepo.dbPath),
        lastCommit: headCommit(tmpRepo.dbPath),
        incrementalInProgress: ftsInPlaceDirty,
      });
      await fs.writeFile(lbugPath, GRAPH_BYTES);
      await fs.writeFile(`${lbugPath}.wal`, WAL_PATTERN);

      const originalRename: typeof fs.rename = fs.rename;
      vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (String(to).includes('.dirty-recovery')) {
          const err = new Error('resource busy or locked') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        return originalRename(from, to);
      });
      const originalRm: typeof fs.rm = fs.rm;
      vi.spyOn(fs, 'rm').mockImplementation(async (p, opts) => {
        if (String(p) === `${lbugPath}.wal`) {
          const err = new Error('resource busy or locked') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        return originalRm(p, opts);
      });

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      await expect(
        runFullAnalysis(
          tmpRepo.dbPath,
          { skipAgentsMd: true, skipSkills: true },
          { onProgress: () => {} },
        ),
      ).rejects.toThrow(/gitnexus clean --lbug-sidecars/);
      expect(initLbug).not.toHaveBeenCalled();
      expect(await fs.readFile(lbugPath, 'utf8')).toBe(GRAPH_BYTES);
      expect(Buffer.compare(await fs.readFile(`${lbugPath}.wal`), WAL_PATTERN)).toBe(0);
    } finally {
      vi.restoreAllMocks();
      await tmpRepo.cleanup();
    }
  });
});

/**
 * #3137: the collected rebuild reasons ride on every
 * `incrementalInProgress` writer, so an interrupted rebuild can name its
 * causes, and every clearing path drops them with the marker.
 */
describe('runFullAnalysis rebuild reasons on the crash marker', () => {
  type MarkerWrite = { dir: string; marker: RepoMeta['incrementalInProgress'] };
  const FOREIGN_SCHEMA = 'b1c2d3e4f5a6';
  const BUMPED_SCHEMA = 'c2d3e4f5a6b7';

  beforeEach(() => {
    for (const key of Object.values(PROCESS_DETECTION_ENV)) {
      vi.stubEnv(key, undefined);
    }
    // FTS is mocked here, so the FTS phase (and its stamp) must run.
    vi.stubEnv('GITNEXUS_SKIP_FTS', undefined);
  });
  afterEach(() => {
    vi.doUnmock('../../src/core/lbug/lbug-adapter.js');
    vi.doUnmock('../../src/core/search/fts-indexes.js');
    vi.doUnmock('../../src/core/ingestion/pipeline.js');
    vi.doUnmock('../../src/storage/repo-manager.js');
    vi.doUnmock('../../src/core/incremental/escalation-gate.js');
    vi.restoreAllMocks();
    vi.resetModules();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  /** Mocks the storage and pipeline edges; records every marker write with its target dir. */
  const mockRun = ({
    buildSearchIndexes = vi.fn(async () => ({ ok: true })),
    inPlaceEscalation = false,
  } = {}) => {
    const writes: MarkerWrite[] = [];
    const wipeLbugDbFiles = vi.fn(async () => undefined);
    vi.doMock('../../src/core/lbug/wal-checkpoint-driver.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/lbug/wal-checkpoint-driver.js')>()),
      checkpointOnce: vi.fn(async () => true),
    }));
    vi.doMock('../../src/core/lbug/lbug-adapter.js', async () => {
      const adapter = await mockLbugAdapter();
      // An unreadable catalog keeps a size escalation in place (no staging
      // swap), which is the only POSIX route to an in-place FTS stamp that
      // carries a reason.
      const catalog = [[], adapter.INDEX_CATALOG_UNREADABLE][Number(inPlaceEscalation)];
      return {
        ...adapter,
        wipeLbugDbFiles,
        readIndexCatalogSnapshot: vi.fn(async () => catalog),
      };
    });
    vi.doMock('../../src/core/incremental/escalation-gate.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/incremental/escalation-gate.js')>()),
      shouldEscalateIncrementalWrite: () => inPlaceEscalation,
    }));
    vi.doMock('../../src/core/search/fts-indexes.js', async (importActual) => ({
      ...(await importActual<typeof import('../../src/core/search/fts-indexes.js')>()),
      initialiseSearchFTSStemmer: vi.fn(() => 'porter'),
      missingSearchFTSIndexTables: vi.fn(async () => []),
      dropSearchFTSIndexes: vi.fn(async () => undefined),
      buildSearchIndexesOrDegrade: buildSearchIndexes,
    }));
    vi.doMock('../../src/core/ingestion/pipeline.js', () => ({
      runPipelineFromRepo: vi.fn(async (repoPath: string) => ({ repoPath, graph: fileGraph() })),
    }));
    vi.doMock('../../src/storage/repo-manager.js', async (importActual) => {
      const actual = await importActual<typeof import('../../src/storage/repo-manager.js')>();
      return {
        ...actual,
        saveMeta: async (...args: Parameters<typeof actual.saveMeta>) => {
          writes.push({ dir: args[0], marker: args[1].incrementalInProgress });
          return actual.saveMeta(...args);
        },
      };
    });
    return { writes, wipeLbugDbFiles };
  };

  const markersInPhase = (writes: MarkerWrite[], phase: string) =>
    writes.filter((write) => write.marker?.phase === phase);

  /** A fully indexed meta at HEAD whose schema stamp is not this build's. */
  const schemaForeignMeta = (repoPath: string, schemaFingerprint: string): RepoMeta => ({
    ...incrementalMeta(repoPath),
    lastCommit: headCommit(repoPath),
    schemaFingerprint,
  });

  const summaryPrefix = (): string => {
    const shape = new RebuildReasonCollector();
    shape.add({ key: 'user-force', text: '' });
    return shape.formatSummary() ?? '';
  };

  const occurrences = (haystack: string, needle: string): number =>
    haystack.split(needle).length - 1;

  it('stores the schema reason on the full-rebuild stamp and clears it on success', async () => {
    const { writes } = mockRun();
    const tmpRepo = await createTempDir('gitnexus-reasons-full-stamp-');
    try {
      await seedGitFile(tmpRepo.dbPath);
      const { storagePath, lbugPath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, schemaForeignMeta(tmpRepo.dbPath, FOREIGN_SCHEMA));
      await createPlaceholderGraphStore(lbugPath);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const result = await runFullAnalysis(
        tmpRepo.dbPath,
        { skipAgentsMd: true, skipSkills: true },
        { onProgress: () => {}, onLog: () => {} },
      );

      expect(result.rebuildReasons).toEqual(['schema-fingerprint']);
      const stamps = markersInPhase(writes, 'full-rebuild');
      expect(stamps).toHaveLength(1);
      expect(stamps[0].marker?.reasons?.map((reason) => reason.key)).toEqual([
        'schema-fingerprint',
      ]);
      const finalMeta = await loadMeta(storagePath);
      expect(finalMeta?.incrementalInProgress).toBeUndefined();
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('a schema rebuild killed at the wipe names the interrupted rebuild and the schema change once', async () => {
    const { wipeLbugDbFiles } = mockRun();
    wipeLbugDbFiles.mockRejectedValueOnce(new Error('simulated kill at the wipe'));
    const tmpRepo = await createTempDir('gitnexus-reasons-ae5-');
    try {
      await seedGitFile(tmpRepo.dbPath);
      const { storagePath, lbugPath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, schemaForeignMeta(tmpRepo.dbPath, FOREIGN_SCHEMA));
      await createPlaceholderGraphStore(lbugPath);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      await expect(
        runFullAnalysis(
          tmpRepo.dbPath,
          { skipAgentsMd: true, skipSkills: true },
          { onProgress: () => {}, onLog: () => {} },
        ),
      ).rejects.toThrow('simulated kill at the wipe');
      const crashed = await loadMeta(storagePath);
      expect(crashed?.incrementalInProgress?.phase).toBe('full-rebuild');
      const stored = crashed?.incrementalInProgress?.reasons ?? [];
      expect(stored.map((reason) => reason.key)).toEqual(['schema-fingerprint']);

      const logs: string[] = [];
      const recovered = await runFullAnalysis(
        tmpRepo.dbPath,
        { skipAgentsMd: true, skipSkills: true },
        { onProgress: () => {}, onLog: (message) => logs.push(message) },
      );

      expect(recovered.rebuildReasons).toEqual(['interrupted-rebuild']);
      const summaries = logs.filter((message) => message.startsWith(summaryPrefix()));
      expect(summaries).toHaveLength(1);
      expect(occurrences(summaries[0], stored[0].text)).toBe(1);
      expect(occurrences(logs.join('\n'), stored[0].text)).toBe(1);
      const finalMeta = await loadMeta(storagePath);
      expect(finalMeta?.incrementalInProgress).toBeUndefined();
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('two consecutive crashes across a schema bump store flat reasons with no nested entry', async () => {
    const { wipeLbugDbFiles } = mockRun();
    wipeLbugDbFiles
      .mockRejectedValueOnce(new Error('first kill'))
      .mockRejectedValueOnce(new Error('second kill'));
    const tmpRepo = await createTempDir('gitnexus-reasons-double-crash-');
    try {
      await seedGitFile(tmpRepo.dbPath);
      const { storagePath, lbugPath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, schemaForeignMeta(tmpRepo.dbPath, FOREIGN_SCHEMA));
      await createPlaceholderGraphStore(lbugPath);
      const options = { skipAgentsMd: true, skipSkills: true };
      const callbacks = { onProgress: () => {}, onLog: () => {} };

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      await expect(runFullAnalysis(tmpRepo.dbPath, options, callbacks)).rejects.toThrow(
        'first kill',
      );
      const first = await loadMeta(storagePath);
      expect(first).toBeTruthy();
      await saveMeta(storagePath, { ...(first as RepoMeta), schemaFingerprint: BUMPED_SCHEMA });
      await expect(runFullAnalysis(tmpRepo.dbPath, options, callbacks)).rejects.toThrow(
        'second kill',
      );

      const second = await loadMeta(storagePath);
      const firstReasons = first?.incrementalInProgress?.reasons ?? [];
      const secondReasons = second?.incrementalInProgress?.reasons ?? [];
      expect(secondReasons.map((reason) => reason.key)).toEqual(['schema-fingerprint']);
      expect(secondReasons[0].text).toContain(BUMPED_SCHEMA);
      expect(secondReasons[0].text).not.toBe(firstReasons[0].text);

      const recovered = await runFullAnalysis(tmpRepo.dbPath, options, callbacks);
      expect(recovered.rebuildReasons).toEqual(['interrupted-rebuild']);
      expect((await loadMeta(storagePath))?.incrementalInProgress).toBeUndefined();
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('keeps the escalation reason on the escalated-full-write stamp and through the FTS stamp', async () => {
    const { writes, wipeLbugDbFiles } = mockRun({ inPlaceEscalation: true });
    wipeLbugDbFiles.mockRejectedValueOnce(new Error('simulated kill in the escalated wipe'));
    const tmpRepo = await createTempDir('gitnexus-reasons-escalated-');
    try {
      await seedGitFile(tmpRepo.dbPath);
      const { storagePath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, incrementalMeta(tmpRepo.dbPath));
      await createPlaceholderGraphStore(getStoragePaths(tmpRepo.dbPath).lbugPath);
      const options = { skipAgentsMd: true, skipSkills: true };
      const callbacks = { onProgress: () => {}, onLog: () => {} };

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      await expect(runFullAnalysis(tmpRepo.dbPath, options, callbacks)).rejects.toThrow(
        'simulated kill in the escalated wipe',
      );
      const crashed = await loadMeta(storagePath);
      expect(crashed?.incrementalInProgress?.phase).toBe('escalated-full-write');
      expect(crashed?.incrementalInProgress?.reasons?.map((reason) => reason.key)).toEqual([
        'escalated-full-write',
      ]);
      expect(markersInPhase(writes, 'pre-write')[0].marker?.reasons).toBeUndefined();

      // A clean rerun with a live escalation hands the reason to the FTS stamp.
      await saveMeta(storagePath, incrementalMeta(tmpRepo.dbPath));
      await createPlaceholderGraphStore(getStoragePaths(tmpRepo.dbPath).lbugPath);
      writes.length = 0;
      await runFullAnalysis(tmpRepo.dbPath, options, callbacks);
      const escalated = markersInPhase(writes, 'escalated-full-write');
      const ftsStamps = markersInPhase(writes, FTS_DIRTY_PHASE);
      expect(ftsStamps).toHaveLength(1);
      expect(ftsStamps[0].marker?.reasons).toEqual(escalated[0].marker?.reasons);
      expect((await loadMeta(storagePath))?.incrementalInProgress).toBeUndefined();
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('an FTS-phase crash keeps the reasons the escalated write stored', async () => {
    const buildSearchIndexes = vi.fn(async () => {
      throw new Error('simulated kill in CREATE_FTS_INDEX');
    });
    mockRun({ buildSearchIndexes, inPlaceEscalation: true });
    const tmpRepo = await createTempDir('gitnexus-reasons-fts-crash-');
    try {
      await seedGitFile(tmpRepo.dbPath);
      const { storagePath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, incrementalMeta(tmpRepo.dbPath));
      await createPlaceholderGraphStore(getStoragePaths(tmpRepo.dbPath).lbugPath);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      await expect(
        runFullAnalysis(
          tmpRepo.dbPath,
          { skipAgentsMd: true, skipSkills: true },
          { onProgress: () => {}, onLog: () => {} },
        ),
      ).rejects.toThrow('simulated kill in CREATE_FTS_INDEX');

      const crashed = await loadMeta(storagePath);
      expect(crashed?.incrementalInProgress?.phase).toBe(FTS_DIRTY_PHASE);
      expect(crashed?.incrementalInProgress?.reasons?.map((reason) => reason.key)).toEqual([
        'escalated-full-write',
      ]);
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('under --branch the reasons land only in the branch slot, and success clears them', async () => {
    const { writes } = mockRun();
    const tmpRepo = await createTempDir('gitnexus-reasons-branch-');
    try {
      await seedGitFile(tmpRepo.dbPath);
      const flat = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(flat.storagePath, { recursive: true });
      await saveMeta(flat.storagePath, {
        ...incrementalMeta(tmpRepo.dbPath),
        lastCommit: headCommit(tmpRepo.dbPath),
        branch: 'main-owner',
      });
      execSync('git checkout -q -b feature-x', { cwd: tmpRepo.dbPath, stdio: 'pipe' });
      const branchSlot = getStoragePaths(tmpRepo.dbPath, 'feature-x');
      const branchDir = path.dirname(branchSlot.metaPath);
      await fs.mkdir(branchDir, { recursive: true });
      await saveMeta(branchDir, {
        ...schemaForeignMeta(tmpRepo.dbPath, FOREIGN_SCHEMA),
        branch: 'feature-x',
      });
      writes.length = 0;

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const result = await runFullAnalysis(
        tmpRepo.dbPath,
        { branch: 'feature-x', skipAgentsMd: true, skipSkills: true },
        { onProgress: () => {}, onLog: () => {} },
      );

      expect(result.rebuildReasons).toEqual(['schema-fingerprint']);
      const withReasons = writes.filter((write) => (write.marker?.reasons ?? []).length > 0);
      expect(withReasons.length).toBeGreaterThan(0);
      expect(new Set(withReasons.map((write) => write.dir))).toEqual(new Set([branchDir]));
      expect((await loadMeta(branchDir))?.incrementalInProgress).toBeUndefined();
      expect((await loadMeta(flat.storagePath))?.incrementalInProgress).toBeUndefined();
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('an FTS-park recovery clears the marker and its reasons without forcing', async () => {
    const { wipeLbugDbFiles } = mockRun();
    const tmpRepo = await createTempDir('gitnexus-reasons-fts-park-');
    try {
      await seedGitFile(tmpRepo.dbPath);
      const { storagePath, lbugPath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, {
        ...incrementalMeta(tmpRepo.dbPath),
        lastCommit: headCommit(tmpRepo.dbPath),
        incrementalInProgress: {
          ...ftsInPlaceDirty,
          reasons: [{ key: 'escalated-full-write', text: 'stored escalation' }],
        },
      });
      await fs.writeFile(lbugPath, GRAPH_BYTES);
      await fs.writeFile(`${lbugPath}.wal`, WAL_PATTERN);

      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const result = await runFullAnalysis(
        tmpRepo.dbPath,
        { skipAgentsMd: true, skipSkills: true },
        { onProgress: () => {}, onLog: () => {} },
      );

      expect(result.alreadyUpToDate).toBe(true);
      expect(result.rebuildReasons).toEqual([]);
      expect(wipeLbugDbFiles).not.toHaveBeenCalled();
      expect((await loadMeta(storagePath))?.incrementalInProgress).toBeUndefined();
    } finally {
      await tmpRepo.cleanup();
    }
  });

  it('a legacy boolean marker recovers with no reasons recorded', async () => {
    mockRun();
    const tmpRepo = await createTempDir('gitnexus-reasons-legacy-marker-');
    try {
      await seedGitFile(tmpRepo.dbPath);
      const { storagePath, lbugPath, metaPath } = getStoragePaths(tmpRepo.dbPath);
      await fs.mkdir(storagePath, { recursive: true });
      await saveMeta(storagePath, {
        ...incrementalMeta(tmpRepo.dbPath),
        lastCommit: headCommit(tmpRepo.dbPath),
      });
      const raw = JSON.parse(await fs.readFile(metaPath, 'utf8')) as Record<string, unknown>;
      await fs.writeFile(metaPath, JSON.stringify({ ...raw, incrementalInProgress: true }));
      await createPlaceholderGraphStore(lbugPath);

      // The "no reasons recorded" tail, taken from the real collector: the part
      // of an empty recovery entry that differs from one carrying a reason.
      const entryText = (stored: { key: string; text: string }[]): string => {
        const shape = new RebuildReasonCollector();
        shape.recordInterruptedRebuild(stored);
        return shape.reasons()[0].text;
      };
      const empty = entryText([]);
      const withReason = entryText([{ key: 'k', text: 'K' }]);
      const shared = [...empty].findIndex((char, i) => char !== withReason[i]);
      const noReasonsTail = empty.slice(shared);

      const logs: string[] = [];
      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const result = await runFullAnalysis(
        tmpRepo.dbPath,
        { skipAgentsMd: true, skipSkills: true },
        { onProgress: () => {}, onLog: (message) => logs.push(message) },
      );

      expect(result.rebuildReasons).toEqual(['interrupted-rebuild']);
      const summaries = logs.filter((message) => message.startsWith(summaryPrefix()));
      expect(summaries).toHaveLength(1);
      expect(summaries[0].endsWith(noReasonsTail)).toBe(true);
      expect((await loadMeta(storagePath))?.incrementalInProgress).toBeUndefined();
    } finally {
      await tmpRepo.cleanup();
    }
  });
});
