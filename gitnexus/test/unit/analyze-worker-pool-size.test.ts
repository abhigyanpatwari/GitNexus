import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runFullAnalysisMock = vi.fn();

vi.mock('../../src/core/analyze-write-preflight.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/analyze-write-preflight.js')>()),
  preflightAnalyzeStorage: vi.fn(async () => undefined),
}));
vi.mock('node:v8', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:v8')>();
  const mocked = {
    ...actual,
    getHeapStatistics: () => ({ ...actual.getHeapStatistics(), heap_size_limit: 1024 ** 3 }),
  };
  return { ...mocked, default: mocked };
});

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const mocked = { ...actual, availableParallelism: () => 4 };
  return { ...mocked, default: mocked };
});

// This suite checks option forwarding, not the host's capacity to run 12
// workers. Resource admission has its own constrained-host tests.
vi.mock('../../src/core/ingestion/utils/effective-ram.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/ingestion/utils/effective-ram.js')>()),
  effectiveRamBytes: () => 32 * 1024 ** 3,
}));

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

describe('analyzeCommand --workers validation', () => {
  // Capture the host's NODE_OPTIONS once so afterEach can restore it cleanly,
  // and the env-leak regression test below has a stable baseline. Without
  // afterEach, beforeEach's `process.env.NODE_OPTIONS = ...` accumulated
  // `--max-old-space-size=8192` tokens across runs (L4 from PR #1693 review).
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

  it.each(['abc', '-5', '1.5', 'Infinity', 'NaN'])(
    'rejects invalid --workers value %s before analysis starts',
    async (workers) => {
      const { _captureLogger } = await import('../../src/core/logger.js');
      const cap = _captureLogger();
      const { analyzeCommand } = await import('../../src/cli/analyze.js');

      await analyzeCommand(undefined, { workers });

      expect(process.exitCode).toBe(1);
      expect(
        cap
          .records()
          .some((r) => String(r.msg ?? '').startsWith('  --workers must be a positive integer')),
      ).toBe(true);
      expect(runFullAnalysisMock).not.toHaveBeenCalled();
      cap.restore();
    },
  );

  it('threads --workers through runFullAnalysis options as workerPoolSize', async () => {
    const { analyzeCommand } = await import('../../src/cli/analyze.js');
    runFullAnalysisMock.mockResolvedValue({
      repoName: 'repo',
      repoPath: '/repo',
      stats: {},
      alreadyUpToDate: true,
    });

    await analyzeCommand(undefined, { workers: '12' });

    expect(runFullAnalysisMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ workerPoolSize: 12 }),
      expect.any(Object),
    );
  });

  it('threads --spring-actuator through to the core pipeline', async () => {
    const { analyzeCommand } = await import('../../src/cli/analyze.js');
    runFullAnalysisMock.mockResolvedValue({
      repoName: 'repo',
      repoPath: '/repo',
      stats: {},
      alreadyUpToDate: true,
    });

    await analyzeCommand(undefined, { springActuator: 'snapshots/actuator' });

    expect(runFullAnalysisMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ springActuatorPath: 'snapshots/actuator' }),
      expect.any(Object),
    );
  });

  it('threads --asyncapi-spec through to the core pipeline', async () => {
    // Without this the whole flag is inert-but-green: the option parses, the
    // phase reads a property nobody sets, and every test still passes because
    // the phase tests hand-build their own context.
    const { analyzeCommand } = await import('../../src/cli/analyze.js');
    runFullAnalysisMock.mockResolvedValue({
      repoName: 'repo',
      repoPath: '/repo',
      stats: {},
      alreadyUpToDate: true,
    });

    await analyzeCommand(undefined, { asyncapiSpec: 'docs/asyncapi' });

    expect(runFullAnalysisMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ asyncApiSpecPath: 'docs/asyncapi' }),
      expect.any(Object),
    );
  });

  it('rejects --workers 0 with a CLI error (sequential parsing was removed)', async () => {
    const { analyzeCommand } = await import('../../src/cli/analyze.js');
    runFullAnalysisMock.mockResolvedValue({
      repoName: 'repo',
      repoPath: '/repo',
      stats: {},
      alreadyUpToDate: true,
    });

    await analyzeCommand(undefined, { workers: '0' });

    // 0 is no longer a "disable the pool" signal — it must error out before the
    // pipeline runs, not thread workerPoolSize: 0.
    expect(runFullAnalysisMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined; // reset the global so sibling tests aren't affected
  });

  it('does not mutate GITNEXUS_WORKER_POOL_SIZE in process.env', async () => {
    const { analyzeCommand } = await import('../../src/cli/analyze.js');
    runFullAnalysisMock.mockResolvedValue({
      repoName: 'repo',
      repoPath: '/repo',
      stats: {},
      alreadyUpToDate: true,
    });

    const before = process.env.GITNEXUS_WORKER_POOL_SIZE;
    await analyzeCommand(undefined, { workers: '7' });
    expect(process.env.GITNEXUS_WORKER_POOL_SIZE).toBe(before);
  });

  it('restores snapshotted env vars after returning (no cross-invocation leak)', async () => {
    const { analyzeCommand } = await import('../../src/cli/analyze.js');
    runFullAnalysisMock.mockResolvedValue({
      repoName: 'repo',
      repoPath: '/repo',
      stats: {},
      alreadyUpToDate: true,
    });

    const originalVerbose = process.env.GITNEXUS_VERBOSE;
    const originalMaxFileSize = process.env.GITNEXUS_MAX_FILE_SIZE;
    await analyzeCommand(undefined, { verbose: true, maxFileSize: '1024' });
    expect(process.env.GITNEXUS_VERBOSE).toBe(originalVerbose);
    expect(process.env.GITNEXUS_MAX_FILE_SIZE).toBe(originalMaxFileSize);
  });
});
