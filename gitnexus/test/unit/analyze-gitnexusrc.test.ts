import '../helpers/mock-analysis-host.js';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';

/**
 * End-to-end wiring tests for project-local `.gitnexusrc` (#243).
 *
 * Unlike analyze-config.test.ts (which unit-tests the pure config module), these
 * drive the REAL `analyzeCommand` with a REAL `.gitnexusrc` on disk and a real
 * `analyze-config` module — only the heavy pipeline (`runFullAnalysis`,
 * `generateAIContextFiles`, skill-gen, LadybugDB) and git are mocked. They fail
 * if config is parsed but not threaded into the analyze/context path.
 */

const {
  runFullAnalysisMock,
  generateAIContextFilesMock,
  refreshBaseRefLineMock,
  refreshStatsLineMock,
  generateSkillFilesMock,
  cliErrorMock,
  getDefaultBranchMock,
} = vi.hoisted(() => ({
  runFullAnalysisMock: vi.fn(),
  generateAIContextFilesMock: vi.fn<
    typeof import('../../src/cli/ai-context.js').generateAIContextFiles
  >(async () => ({ files: [] as string[] })),
  refreshBaseRefLineMock: vi.fn<typeof import('../../src/cli/ai-context.js').refreshBaseRefLine>(
    async () => ({ files: [] as string[] }),
  ),
  refreshStatsLineMock: vi.fn(async () => ({ files: [] as string[] })),
  generateSkillFilesMock: vi.fn(async () => ({
    skills: [{ name: 'c', label: 'Community', symbolCount: 1, fileCount: 1 }],
    outputPath: '/repo/.claude/skills',
  })),
  cliErrorMock: vi.fn(),
  getDefaultBranchMock: vi.fn<(p: string) => string | null>(() => null),
}));

vi.mock('../../src/core/run-analyze.js', () => ({ runFullAnalysis: runFullAnalysisMock }));
vi.mock('../../src/cli/ai-context.js', () => ({
  generateAIContextFiles: generateAIContextFilesMock,
  refreshBaseRefLine: refreshBaseRefLineMock,
  refreshStatsLine: refreshStatsLineMock,
}));
vi.mock('../../src/cli/skill-gen.js', () => ({ generateSkillFiles: generateSkillFilesMock }));
vi.mock('../../src/cli/cli-message.js', () => ({ cliError: cliErrorMock }));
vi.mock('../../src/core/lbug/lbug-adapter.js', () => ({
  closeLbug: vi.fn(async () => undefined),
  closeLbugBeforeExit: vi.fn(async () => undefined),
  isLbugReady: vi.fn(() => false),
}));

vi.mock('../../src/storage/repo-manager.js', () => ({
  loadMeta: vi.fn(async () => null),
  getStoragePaths: vi.fn((repoPath: string) => ({
    storagePath: path.join(repoPath, '.gitnexus'),
    lbugPath: path.join(repoPath, '.gitnexus', 'lbug'),
    metaPath: path.join(repoPath, '.gitnexus', 'gitnexus.json'),
  })),
  getGlobalRegistryPath: vi.fn(() => 'registry.json'),
  RegistryNameCollisionError: class RegistryNameCollisionError extends Error {},
  AnalysisNotFinalizedError: class AnalysisNotFinalizedError extends Error {},
  assertAnalysisFinalized: vi.fn(async () => undefined),
}));

// hasGitDir true; getGitRoot is unused because tests pass an explicit path.
vi.mock('../../src/storage/git.js', () => ({
  getGitRoot: vi.fn((p: string) => p),
  hasGitDir: vi.fn(() => true),
  getDefaultBranch: getDefaultBranchMock,
  linkedAnalysisSource: vi.fn((_repo: string, source: string) => source),
}));

vi.mock('../../src/core/ingestion/utils/max-file-size.js', () => ({
  getMaxFileSizeBannerMessage: vi.fn(() => null),
}));

const upToDate = {
  repoName: 'repo',
  repoPath: '/repo',
  stats: {},
  alreadyUpToDate: true,
};

describe('analyzeCommand .gitnexusrc wiring (#243)', () => {
  let dir: string;

  beforeEach(async () => {
    vi.resetModules();
    runFullAnalysisMock.mockReset();
    runFullAnalysisMock.mockResolvedValue(upToDate);
    generateAIContextFilesMock.mockReset();
    generateAIContextFilesMock.mockResolvedValue({ files: [] });
    refreshBaseRefLineMock.mockReset();
    refreshBaseRefLineMock.mockResolvedValue({ files: [] });
    refreshStatsLineMock.mockReset();
    refreshStatsLineMock.mockResolvedValue({ files: [] });
    generateSkillFilesMock.mockReset();
    generateSkillFilesMock.mockResolvedValue({
      skills: [{ name: 'c', label: 'Community', symbolCount: 1, fileCount: 1 }],
      outputPath: '/repo/.claude/skills',
    });
    cliErrorMock.mockReset();
    getDefaultBranchMock.mockReset();
    getDefaultBranchMock.mockReturnValue(null);
    process.exitCode = undefined;
    process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --max-old-space-size=8192`.trim();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-rc-wire-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const writeRc = (obj: unknown) =>
    fs.writeFile(path.join(dir, '.gitnexusrc'), JSON.stringify(obj));

  it('maps .gitnexusrc skipContextFiles to skipAgentsMd without implying skipSkills', async () => {
    await writeRc({ skipContextFiles: true });
    const { analyzeCommand } = await import('../../src/cli/analyze.js');

    await analyzeCommand(dir, {});

    expect(runFullAnalysisMock).toHaveBeenCalledTimes(1);
    const opts = runFullAnalysisMock.mock.calls[0][1];
    expect(opts.skipAgentsMd).toBe(true);
    expect(opts.skipSkills).toBeFalsy();
  });

  it('indexOnly from config remains stronger than context/skills options', async () => {
    await writeRc({ indexOnly: true });
    const { analyzeCommand } = await import('../../src/cli/analyze.js');

    await analyzeCommand(dir, {});

    const opts = runFullAnalysisMock.mock.calls[0][1];
    expect(opts.skipAgentsMd).toBe(true);
    expect(opts.skipSkills).toBe(true);
  });

  it('uses .gitnexusrc defaultBranch for generated context', async () => {
    await writeRc({ defaultBranch: 'develop' });
    const { analyzeCommand } = await import('../../src/cli/analyze.js');

    await analyzeCommand(dir, {});

    const opts = runFullAnalysisMock.mock.calls[0][1];
    expect(opts.defaultBranch).toBe('develop');
    // A configured branch must short-circuit auto-detection.
    expect(getDefaultBranchMock).not.toHaveBeenCalled();
  });

  it('lets --default-branch override .gitnexusrc defaultBranch', async () => {
    await writeRc({ defaultBranch: 'develop' });
    const { analyzeCommand } = await import('../../src/cli/analyze.js');

    await analyzeCommand(dir, { defaultBranch: 'cli-branch' });

    const opts = runFullAnalysisMock.mock.calls[0][1];
    expect(opts.defaultBranch).toBe('cli-branch');
  });

  it('passes the normalized explicit default branch to the primary slot reservation', async () => {
    const { analyzeCommand } = await import('../../src/cli/analyze.js');
    await analyzeCommand(dir, { indexOnly: true, defaultBranch: ' main ' });

    expect(runFullAnalysisMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ defaultBranch: 'main', primaryWorktreeBranch: 'main' }),
      expect.any(Object),
    );
  });

  it('uses the auto-detected default for index-only primary slot reservation', async () => {
    getDefaultBranchMock.mockReturnValue('trunk');
    const { analyzeCommand } = await import('../../src/cli/analyze.js');
    await analyzeCommand(dir, { indexOnly: true, branch: 'feature' });

    expect(getDefaultBranchMock).toHaveBeenCalledWith(dir);
    expect(runFullAnalysisMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ primaryWorktreeBranch: 'trunk' }),
      expect.any(Object),
    );
  });

  it('uses the configured default for index-only primary slot reservation', async () => {
    await writeRc({ defaultBranch: 'develop', indexOnly: true });
    const { analyzeCommand } = await import('../../src/cli/analyze.js');
    await analyzeCommand(dir, { branch: 'feature' });

    expect(getDefaultBranchMock).not.toHaveBeenCalled();
    expect(runFullAnalysisMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ primaryWorktreeBranch: 'develop' }),
      expect.any(Object),
    );
  });

  it('uses the linked source worktree for both preflight and analysis', async () => {
    const sourceWorktree = path.join(dir, 'worktree');
    const { analyzeCommand } = await import('../../src/cli/analyze.js');
    const { preflightAnalyzeStorage } = await import('../../src/core/analyze-write-preflight.js');
    await analyzeCommand(dir, { indexOnly: true, branch: 'feature', sourceWorktree });

    expect(preflightAnalyzeStorage).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ branch: 'feature', sourceWorktree }),
      expect.any(Object),
    );
    expect(runFullAnalysisMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ sourceWorktree }),
      expect.any(Object),
    );
  });

  it.each([{}, { indexOnly: true, branch: 'feature' }])(
    'rejects an explicitly empty source worktree (%o)',
    async (options) => {
      const { analyzeCommand } = await import('../../src/cli/analyze.js');
      const { preflightAnalyzeStorage } = await import('../../src/core/analyze-write-preflight.js');
      vi.mocked(preflightAnalyzeStorage).mockClear();
      await analyzeCommand(dir, { ...options, sourceWorktree: '' });
      expect(process.exitCode).toBe(1);
      expect(cliErrorMock).toHaveBeenCalledWith(expect.stringMatching(/--source-worktree.*empty/));
      expect(preflightAnalyzeStorage).not.toHaveBeenCalled();
      expect(runFullAnalysisMock).not.toHaveBeenCalled();
    },
  );

  it('reports an invalid source worktree as a flag error', async () => {
    const { analyzeCommand } = await import('../../src/cli/analyze.js');
    const { linkedAnalysisSource } = await import('../../src/storage/git.js');
    vi.mocked(linkedAnalysisSource).mockImplementationOnce(() => {
      throw new Error('Expected a linked source worktree of the destination repository');
    });
    await analyzeCommand(dir, { indexOnly: true, branch: 'feature', sourceWorktree: 'unrelated' });
    expect(process.exitCode).toBe(1);
    expect(cliErrorMock).toHaveBeenCalledWith(expect.stringMatching(/Invalid --source-worktree/));
    expect(runFullAnalysisMock).not.toHaveBeenCalled();
  });

  it('passes the deferred legacy vector-only budget to core analysis', async () => {
    const { analyzeCommand } = await import('../../src/cli/analyze.js');
    const host = await import('../../src/core/analysis-host-resources.js');
    const mayEmbed = vi.spyOn(host, 'analysisMayEmbed').mockResolvedValueOnce(true);
    const mayExport = vi.spyOn(host, 'analysisMayExportLegacyVectors').mockResolvedValueOnce(true);
    try {
      await analyzeCommand(dir, { indexOnly: true, deferEmbeddings: true, force: true });
      expect(runFullAnalysisMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          resources: expect.objectContaining({
            embedding: expect.objectContaining({
              vectorPoolBytes: expect.any(Number),
              modelBytes: 0,
              queueBytes: 0,
            }),
          }),
        }),
        expect.any(Object),
      );
      expect(
        runFullAnalysisMock.mock.calls[0][1].resources.embedding.vectorPoolBytes,
      ).toBeGreaterThan(0);
    } finally {
      mayEmbed.mockRestore();
      mayExport.mockRestore();
    }
  });

  it('auto-detects the default branch when neither CLI nor config set it', async () => {
    // No .gitnexusrc on disk.
    getDefaultBranchMock.mockReturnValue('trunk');
    const { analyzeCommand } = await import('../../src/cli/analyze.js');

    await analyzeCommand(dir, {});

    const opts = runFullAnalysisMock.mock.calls[0][1];
    expect(getDefaultBranchMock).toHaveBeenCalledTimes(1);
    expect(opts.defaultBranch).toBe('trunk');
  });

  it('fails before analysis on an invalid .gitnexusrc, with an actionable error', async () => {
    await fs.writeFile(path.join(dir, '.gitnexusrc'), '{ broken json ');
    const { analyzeCommand } = await import('../../src/cli/analyze.js');

    await analyzeCommand(dir, {});

    expect(process.exitCode).toBe(1);
    expect(runFullAnalysisMock).not.toHaveBeenCalled();
    expect(cliErrorMock).toHaveBeenCalledWith(
      expect.stringMatching(/\.gitnexusrc/),
      expect.objectContaining({ recoveryHint: 'gitnexusrc-invalid' }),
    );
  });

  it('threads the resolved branch into the --skills re-generation (does not revert to main)', async () => {
    await writeRc({ defaultBranch: 'develop' });
    runFullAnalysisMock.mockResolvedValueOnce({
      repoName: 'repo',
      repoPath: dir,
      stats: { files: 1, nodes: 10, edges: 20, communities: 0, processes: 5 },
      alreadyUpToDate: false,
      pipelineResult: { communityResult: undefined },
    });

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      const { analyzeCommand } = await import('../../src/cli/analyze.js');

      await analyzeCommand(dir, { skills: true });

      expect(generateSkillFilesMock).toHaveBeenCalledTimes(1);
      expect(generateAIContextFilesMock).toHaveBeenCalledTimes(1);
      const aiCtxOpts = generateAIContextFilesMock.mock.calls[0]![5];
      expect(aiCtxOpts).toMatchObject({ defaultBranch: 'develop' });
    } finally {
      exitSpy.mockRestore();
    }
  });

  // ── #1996 tri-review hardening ─────────────────────────────────────

  it('rejects an invalid --default-branch up front with a CLI-specific hint (#1996)', async () => {
    const { analyzeCommand } = await import('../../src/cli/analyze.js');

    await analyzeCommand(dir, { defaultBranch: 'bad branch' });

    expect(process.exitCode).toBe(1);
    expect(runFullAnalysisMock).not.toHaveBeenCalled();
    expect(cliErrorMock).toHaveBeenCalledWith(
      expect.stringMatching(/--default-branch/),
      expect.objectContaining({ recoveryHint: 'default-branch-invalid' }),
    );
  });

  // ── a blank --name ─────────────────────────────────────────────────
  //
  // The flag reached the registry as is. A blank name there makes the strict
  // reader refuse the whole registry, so the next analyze of any repo fails.

  it.each(['', ' ', '\t', ' \r\n '])('rejects a blank --name %j before analysis', async (name) => {
    const { analyzeCommand } = await import('../../src/cli/analyze.js');

    await analyzeCommand(dir, { name });

    expect(process.exitCode).toBe(1);
    expect(runFullAnalysisMock).not.toHaveBeenCalled();
    expect(cliErrorMock).toHaveBeenCalledTimes(1);
    expect(cliErrorMock).toHaveBeenCalledWith('  --name must not be empty.\n');
  });

  it('rejects a blank --name even when .gitnexusrc holds a usable name', async () => {
    // The flag wins over the config, so the config's name is not what would be written.
    await writeRc({ name: 'from-config' });
    const { analyzeCommand } = await import('../../src/cli/analyze.js');

    await analyzeCommand(dir, { name: '' });

    expect(process.exitCode).toBe(1);
    expect(runFullAnalysisMock).not.toHaveBeenCalled();
    expect(cliErrorMock).toHaveBeenCalledWith('  --name must not be empty.\n');
  });

  it('hands a usable --name to the analysis as it was typed', async () => {
    const { analyzeCommand } = await import('../../src/cli/analyze.js');

    await analyzeCommand(dir, { name: 'api' });

    expect(process.exitCode).not.toBe(1);
    expect(cliErrorMock).not.toHaveBeenCalled();
    expect(runFullAnalysisMock).toHaveBeenCalledTimes(1);
    expect(runFullAnalysisMock.mock.calls[0]?.[1]).toMatchObject({ registryName: 'api' });
  });

  it('does not auto-detect the branch when config skips context generation (#1996)', async () => {
    await writeRc({ skipAgentsMd: true });
    const { analyzeCommand } = await import('../../src/cli/analyze.js');

    await analyzeCommand(dir, {});

    // willGenerateContext=false ⇒ no git call for the (unused) branch.
    expect(getDefaultBranchMock).not.toHaveBeenCalled();
    expect(runFullAnalysisMock.mock.calls[0][1].skipAgentsMd).toBe(true);
  });

  it('refreshes base_ref in place on the alreadyUpToDate fast path (#1996 P2)', async () => {
    await writeRc({ defaultBranch: 'develop' });
    // Default mock returns alreadyUpToDate:true.
    const { analyzeCommand } = await import('../../src/cli/analyze.js');

    await analyzeCommand(dir, {});

    expect(refreshBaseRefLineMock).toHaveBeenCalledTimes(1);
    expect(refreshBaseRefLineMock).toHaveBeenCalledWith(dir, 'develop', expect.any(Object));
  });

  it('threads .gitnexusrc process-detection knobs and lets CLI win (AE3)', async () => {
    await writeRc({ maxProcesses: '40', maxEntryPointCandidates: 300 });
    const { analyzeCommand } = await import('../../src/cli/analyze.js');

    await analyzeCommand(dir, { maxProcesses: '25' });

    expect(runFullAnalysisMock.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        maxProcesses: 25,
        maxEntryPointCandidates: 300,
      }),
    );
  });
});
