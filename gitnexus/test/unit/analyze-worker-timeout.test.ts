import '../helpers/mock-analysis-host.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runFullAnalysisMock = vi.fn();

vi.mock('../../src/core/run-analyze.js', () => ({
  runFullAnalysis: runFullAnalysisMock,
}));

vi.mock('../../src/core/lbug/lbug-adapter.js', () => ({
  closeLbug: vi.fn(async () => undefined),
  closeLbugBeforeExit: vi.fn(async () => undefined),
  isLbugReady: vi.fn(() => false),
}));

vi.mock('../../src/storage/repo-manager.js', () => ({
  loadMeta: vi.fn(async () => null),
  getStoragePaths: vi.fn(() => ({
    storagePath: '.gitnexus',
    lbugPath: '.gitnexus/lbug',
    metaPath: '.gitnexus/gitnexus.json',
  })),
  getGlobalRegistryPath: vi.fn(() => 'registry.json'),
  RegistryNameCollisionError: class RegistryNameCollisionError extends Error {},
  AnalysisNotFinalizedError: class AnalysisNotFinalizedError extends Error {},
  assertAnalysisFinalized: vi.fn(async () => undefined),
}));

vi.mock('../../src/storage/git.js', () => ({
  getGitRoot: vi.fn(() => '/repo'),
  hasGitDir: vi.fn(() => true),
}));

vi.mock('../../src/core/ingestion/utils/max-file-size.js', () => ({
  getMaxFileSizeBannerMessage: vi.fn(() => null),
}));

describe('analyzeCommand worker timeout validation', () => {
  // analyzeCommand now snapshot/restores GITNEXUS_* env vars, so the value
  // observed *after* the call is the pre-call baseline — not what the CLI
  // wrote. Tests that need to verify "the env was set for the downstream
  // call" must capture it inside the runFullAnalysisMock implementation.
  const ORIGINAL_TIMEOUT = process.env.GITNEXUS_WORKER_SUB_BATCH_TIMEOUT_MS;
  const ORIGINAL_NODE_OPTIONS = process.env.NODE_OPTIONS;

  beforeEach(() => {
    vi.resetModules();
    runFullAnalysisMock.mockReset();
    process.exitCode = undefined;
    process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --max-old-space-size=8192`.trim();
  });

  afterEach(() => {
    if (ORIGINAL_NODE_OPTIONS === undefined) {
      delete process.env.NODE_OPTIONS;
    } else {
      process.env.NODE_OPTIONS = ORIGINAL_NODE_OPTIONS;
    }
  });

  it.each(['0', 'abc', '-5', 'Infinity'])(
    'rejects invalid --worker-timeout value %s before analysis starts',
    async (workerTimeout) => {
      // Import _captureLogger from the SAME module instance analyze.js will
      // see — vi.resetModules() in beforeEach invalidates the singleton.
      const { _captureLogger } = await import('../../src/core/logger.js');
      const cap = _captureLogger();
      const { analyzeCommand } = await import('../../src/cli/analyze.js');

      await analyzeCommand(undefined, { workerTimeout });

      expect(process.exitCode).toBe(1);
      expect(
        cap.records().some((r) => r.msg === '  --worker-timeout must be at least 1 second.\n'),
      ).toBe(true);
      expect(runFullAnalysisMock).not.toHaveBeenCalled();
      cap.restore();
    },
  );

  it.each([
    ['2', 2000],
    ['1.5', 1500],
    ['1e308', 0x7fffffff],
  ] as const)(
    'sets the worker timeout for %s seconds during analysis and restores it after',
    async (seconds, expectedMs) => {
      const { resolveWorkerPoolOptions } =
        await import('../../src/core/ingestion/workers/worker-pool.js');
      const { analyzeCommand } = await import('../../src/cli/analyze.js');
      let timeoutAtCallTime: number | undefined;
      runFullAnalysisMock.mockImplementation(async () => {
        timeoutAtCallTime = resolveWorkerPoolOptions().subBatchIdleTimeoutMs;
        return {
          repoName: 'repo',
          repoPath: '/repo',
          stats: {},
          alreadyUpToDate: true,
        };
      });

      await analyzeCommand(undefined, { workerTimeout: seconds });

      // Downstream sees the parsed milliseconds value during the call.
      expect(timeoutAtCallTime).toBe(expectedMs);
      expect(runFullAnalysisMock).toHaveBeenCalled();
      // After the call, the snapshot/restore wrapper has reset the env so a
      // subsequent analyzeCommand invocation in the same host (or test
      // process) doesn't inherit the previous call's worker timeout. This
      // is the env-leak fix from PR #1693 review (B2).
      expect(process.env.GITNEXUS_WORKER_SUB_BATCH_TIMEOUT_MS).toBe(ORIGINAL_TIMEOUT);
    },
  );
});
