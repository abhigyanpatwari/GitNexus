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

describe('analyzeCommand --max-file-size validation', () => {
  const ORIGINAL_NODE_OPTIONS = process.env.NODE_OPTIONS;

  beforeEach(() => {
    vi.resetModules();
    runFullAnalysisMock.mockReset();
    process.exitCode = undefined;
    process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --max-old-space-size=8192`.trim();
  });

  afterEach(() => {
    if (ORIGINAL_NODE_OPTIONS === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = ORIGINAL_NODE_OPTIONS;
    process.exitCode = undefined;
  });

  it.each(['0', 'abc', '-5', '1.5', '2e3', 'Infinity'])(
    'rejects invalid --max-file-size value %s before analysis starts',
    async (maxFileSize) => {
      const { _captureLogger } = await import('../../src/core/logger.js');
      const cap = _captureLogger();
      const { analyzeCommand } = await import('../../src/cli/analyze.js');

      await analyzeCommand(undefined, { maxFileSize });

      expect(process.exitCode).toBe(1);
      expect(cap.records().some((r) => String(r.msg).includes('--max-file-size'))).toBe(true);
      expect(runFullAnalysisMock).not.toHaveBeenCalled();
      cap.restore();
    },
  );

  it('passes a valid --max-file-size to the analysis', async () => {
    const { analyzeCommand } = await import('../../src/cli/analyze.js');
    let envAtCallTime: string | undefined;
    runFullAnalysisMock.mockImplementation(async () => {
      envAtCallTime = process.env.GITNEXUS_MAX_FILE_SIZE;
      return { repoName: 'repo', repoPath: '/repo', stats: {}, alreadyUpToDate: true };
    });

    await analyzeCommand(undefined, { maxFileSize: '600' });

    expect(envAtCallTime).toBe('600');
    expect(runFullAnalysisMock).toHaveBeenCalled();
  });
});
